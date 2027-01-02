import {
  ChannelAdapterStatusSummarySchema,
  ChannelCapabilitiesSchema,
  InboundEnvelopeSchema,
  OutboundResponseSchema,
  type ApprovalDecision,
  type ApprovalRequest,
  type ChannelAdapterStatusSummary,
  type ChannelConfigPatch,
  type ChannelConfigState,
  type DecisionOption,
  type DecisionRequestRecord,
  type InboundAttachment,
  type InboundEnvelope,
  type OutboundAction,
  type OutboundResponse,
  type PermissionLevel,
  type SkillDraft,
} from "@nous/protocol";
import { adaptOutboundForCapabilities } from "./degradation.js";
import type {
  ChannelAdapter,
  ChannelTestMessageParams,
  ChannelTestMessageResult,
} from "./types.js";

export type NonOwnerPolicyMode = "ignore" | "read_only" | "read_only_l0";

export interface BrowserTakeoverCardInput {
  id: string;
  reason: string;
  nodeId: string;
  profileId: string;
  botName?: string;
  hintUrl?: string | null;
}

export interface BrowserTakeoverCardOptions {
  takeoverUrl?: string;
  threadKey?: string;
  artifactIds?: string[];
  channelMeta?: Record<string, unknown>;
}

export interface BrowserTakeoverChannelCommand {
  takeoverId: string;
  decision: "complete" | "cancel";
  note?: string;
}

export interface DecisionCardMeta {
  decisionId: string;
  title: string;
  contextMd?: string | null;
  question: string;
  options: DecisionOption[];
  multiSelect: boolean;
  allowCustomText: boolean;
}

export interface DecisionCardOptions {
  threadKey?: string;
  channelMeta?: Record<string, unknown>;
}

export type ResolvedApprovalOutcome = ApprovalDecision | "timeout";

export interface ResolvedApprovalCardInput {
  approvalId: string;
  decision: ResolvedApprovalOutcome;
  resolvedBy?: string;
  reason?: string;
  toolName?: string;
  summary?: string;
}

export interface ResolvedDecisionCardInput {
  decisionId: string;
  status: "answered" | "dismissed" | "superseded";
  title?: string;
  question?: string;
  selectedOptionIds?: string[] | null;
  selectedLabels?: string[];
  customText?: string | null;
  answeredBy?: string | null;
  reason?: string | null;
}

export interface TrackedInteractiveCard {
  kind: "approval" | "decision";
  entityId: string;
  channelId: string;
  conversationKey: string;
  threadKey?: string;
  externalMessageId: string;
  channelMeta?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  trackedAt: number;
}

export interface ChannelGatewayHandlers {
  /**
   * Returns `true` if `(channelId, idempotencyKey)` was already processed (duplicate),
   * or atomically records it and returns `false` if this is the first delivery.
   */
  claimIdempotency(channelId: string, idempotencyKey: string): boolean;
  /**
   * Optional rollback hook invoked when a retryable turn submission fails (e.g. `SESSION_BUSY`,
   * budget limit, or transient error) so the same `idempotencyKey` is not permanently burned.
   */
  releaseIdempotency?(channelId: string, idempotencyKey: string): void | Promise<void>;
  resolveOrCreateSession(params: {
    channelId: string;
    externalKey: string;
    conversationKey: string;
    threadKey?: string;
    envelope: InboundEnvelope;
  }): Promise<{ sessionId: string; cwd: string }>;
  submitTurn(params: {
    callerId: string;
    requestId: string;
    sessionId: string;
    cwd: string;
    userPrompt: string;
    attachments: InboundAttachment[];
    permissionLevel: PermissionLevel;
  }): Promise<void>;
  resolveApproval(params: {
    approvalId: string;
    sessionId: string;
    decision: ApprovalDecision;
    resolvedBy: string;
  }): Promise<void>;
  reviewSkillDraft(params: {
    draftId: string;
    approve: boolean;
    reviewedBy: string;
  }): Promise<{ status: string; commitOid?: string; error?: string }>;
  resolveBrowserTakeover?(params: {
    takeoverId: string;
    decision: "complete" | "cancel";
    note?: string;
    resolvedBy: string;
    envelope: InboundEnvelope;
  }): Promise<{ status?: string; message?: string; error?: string } | void>;
  resolveDecision?(params: {
    decisionId: string;
    action: "answer" | "dismiss";
    selectedOptionIds?: string[];
    customText?: string;
    reason?: string;
    resolvedBy: string;
    envelope: InboundEnvelope;
  }): Promise<{ status?: string; message?: string; error?: string } | void>;
  cancelSession(sessionId: string, reason: string): Promise<void>;
}

export interface InboundHandlingOutcome {
  status:
    | "duplicate_ignored"
    | "non_owner_ignored"
    | "non_owner_action_blocked"
    | "action_handled"
    | "turn_submitted";
  sessionId?: string;
  permissionLevel?: PermissionLevel;
}

export function buildExternalSessionKey(conversationKey: string, threadKey?: string): string {
  return threadKey ? `${conversationKey}::${threadKey}` : conversationKey;
}

export function buildGuestExternalSessionKey(
  conversationKey: string,
  senderId: string,
  threadKey?: string,
): string {
  return `${buildExternalSessionKey(conversationKey, threadKey)}::guest:${senderId}`;
}

function classifyTurnSubmissionFeedback(err: unknown): string | null {
  const code =
    err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
      ? (err as { code: string }).code
      : "";
  const message = err instanceof Error ? err.message : String(err ?? "");

  if (
    code === "SESSION_BUSY" ||
    /\bSESSION_BUSY\b|already has an active run|session is busy/i.test(message)
  ) {
    return "This session is currently busy processing another request. Please wait a moment and try again, or send `/cancel` to stop the current run.";
  }

  if (
    /BUDGET/i.test(code) ||
    /\bBUDGET_EXCEEDED\b|budget.*exceeded|budget.*limit/i.test(message)
  ) {
    return "Unable to start this request because the configured budget limit has been exceeded.";
  }

  return null;
}

export function buildApprovalCard(
  conversationKey: string,
  req: ApprovalRequest,
  threadKey?: string,
): OutboundResponse {
  const preview = req.commandPreview ? `\n\`\`\`\n${req.commandPreview}\n\`\`\`` : "";
  const isHardL2 = Boolean(req.denyAllowSession || req.riskTier === "hard_l2");
  const tierLabel = isHardL2 ? "Hard L2 (Must Confirm Each Time)" : "Soft L2";
  const actions: NonNullable<OutboundResponse["actions"]> = [
    {
      id: `approve_once:${req.approvalId}`,
      label: "Allow Once",
      style: "primary",
      payload: {
        kind: "approval",
        approvalId: req.approvalId,
        sessionId: req.sessionId,
        decision: "allow_once",
      },
    },
  ];
  if (!isHardL2) {
    actions.push(
      {
        id: `approve_session:${req.approvalId}`,
        label: "Allow Session",
        style: "default",
        payload: {
          kind: "approval",
          approvalId: req.approvalId,
          sessionId: req.sessionId,
          decision: "allow_session",
        },
      },
      {
        id: `approve_tree:${req.approvalId}`,
        label: "Allow Tree",
        style: "default",
        payload: {
          kind: "approval",
          approvalId: req.approvalId,
          sessionId: req.sessionId,
          decision: "allow_tree",
        },
      },
    );
  }
  actions.push({
    id: `reject:${req.approvalId}`,
    label: "Reject",
    style: "danger",
    payload: {
      kind: "approval",
      approvalId: req.approvalId,
      sessionId: req.sessionId,
      decision: "reject",
    },
  });

  return {
    conversationKey,
    threadKey,
    markdown: [
      `### L2 Approval Required · \`${req.toolName}\``,
      `- **Session**: \`${req.sessionId}\``,
      `- **Tier**: \`${tierLabel}\``,
      `- **Source**: \`${req.source}\``,
      ...(req.grantScopeHint ? [`- **Scope**: \`${req.grantScopeHint}\``] : []),
      `- **Summary**: ${req.summary}`,
      preview,
    ]
      .filter(Boolean)
      .join("\n"),
    actions,
  };
}

export function resolveEffectiveApprovalOutcome(
  decision: ResolvedApprovalOutcome,
  reason?: string,
  resolvedBy?: string,
): ResolvedApprovalOutcome {
  if (
    decision === "timeout" ||
    reason?.trim().toLowerCase() === "timeout" ||
    resolvedBy?.trim() === "system:timeout"
  ) {
    return "timeout";
  }
  return decision;
}

/**
 * Builds an in-place resolved approval card (no active buttons) displaying the final outcome
 * (`allow_once`, `allow_session`, `allow_tree`, `reject`, or `timeout`).
 */
export function buildResolvedApprovalCard(
  conversationKey: string,
  input: ResolvedApprovalCardInput,
  opts: {
    threadKey?: string;
    editMessageId?: string;
    channelMeta?: Record<string, unknown>;
  } = {},
): OutboundResponse {
  const outcome = resolveEffectiveApprovalOutcome(input.decision, input.reason, input.resolvedBy);
  let headerTitle: string;
  let headerTemplate: "green" | "red" | "grey";
  let outcomeDisplay: string;

  switch (outcome) {
    case "allow_once":
      headerTitle = "Approval Resolved · Allow Once";
      headerTemplate = "green";
      outcomeDisplay = "✅ Approved (`allow_once`)";
      break;
    case "allow_session":
      headerTitle = "Approval Resolved · Allow Session";
      headerTemplate = "green";
      outcomeDisplay = "✅ Approved (`allow_session`)";
      break;
    case "allow_tree":
      headerTitle = "Approval Resolved · Allow Tree";
      headerTemplate = "green";
      outcomeDisplay = "✅ Approved (`allow_tree`)";
      break;
    case "timeout":
      headerTitle = "Approval Timed Out";
      headerTemplate = "grey";
      outcomeDisplay = "⏱️ Timed Out (`timeout`)";
      break;
    case "reject":
    default:
      headerTitle = "Approval Rejected";
      headerTemplate = "red";
      outcomeDisplay = "❌ Rejected (`reject`)";
      break;
  }

  const lines: string[] = [
    input.toolName
      ? `### L2 Approval Resolved · \`${input.toolName}\``
      : "### L2 Approval Resolved",
    `- **Approval ID**: \`${input.approvalId}\``,
    `- **Outcome**: ${outcomeDisplay}`,
  ];
  if (input.resolvedBy) {
    lines.push(`- **Resolved By**: \`${input.resolvedBy}\``);
  }
  if (input.reason && input.reason.trim() && input.reason.trim().toLowerCase() !== "timeout") {
    lines.push(`- **Reason**: ${input.reason.trim()}`);
  }
  if (input.summary && input.summary.trim()) {
    lines.push(`- **Summary**: ${input.summary.trim()}`);
  }

  const baseMeta = opts.channelMeta ? { ...opts.channelMeta } : {};
  delete baseMeta.approvalCard;
  delete baseMeta.decisionCard;

  return {
    conversationKey,
    ...(opts.threadKey ? { threadKey: opts.threadKey } : {}),
    ...(opts.editMessageId ? { editMessageId: opts.editMessageId } : {}),
    isFinal: true,
    markdown: lines.join("\n"),
    channelMeta: {
      ...baseMeta,
      cardHeader: {
        title: headerTitle,
        template: headerTemplate,
      },
    },
  };
}

/**
 * Builds an interactive decision request card (`nous_ask_decision`) with structured
 * `channelMeta.decisionCard` metadata for rich adapters (e.g. Feishu Card 2.0 forms/inputs)
 * plus universal Markdown & button actions for generic/degraded adapters.
 */
export function buildDecisionCard(
  conversationKey: string,
  decision: Pick<
    DecisionRequestRecord,
    "id" | "title" | "contextMd" | "question" | "options" | "multiSelect" | "allowCustomText"
  >,
  opts: DecisionCardOptions = {},
): OutboundResponse {
  const optionLines = decision.options.map((opt, idx) => {
    const recTag = opt.recommended ? " *(Recommended)*" : "";
    const desc = opt.description?.trim() ? ` — ${opt.description.trim()}` : "";
    return `${idx + 1}. **${opt.label}** (\`${opt.id}\`)${recTag}${desc}`;
  });

  const mdParts: string[] = [`### Decision Required · ${decision.title}`];
  if (decision.contextMd?.trim()) {
    mdParts.push(decision.contextMd.trim().slice(0, 4_000));
  }
  mdParts.push(`**Question**: ${decision.question}`);
  if (optionLines.length > 0) {
    mdParts.push(optionLines.join("\n"));
  }
  const hints: string[] = [];
  if (decision.multiSelect) hints.push("Multi-select enabled");
  if (decision.allowCustomText) hints.push("Custom text response allowed");
  if (hints.length > 0) {
    mdParts.push(`*${hints.join(" · ")}*`);
  }

  const actions: OutboundAction[] = decision.options.map((opt) => ({
    id: `decision_select:${decision.id}:${opt.id}`,
    label: opt.recommended ? `${opt.label} (Recommended)` : opt.label,
    style: opt.recommended ? "primary" : "default",
    payload: {
      kind: "decision",
      action: "answer",
      decisionId: decision.id,
      selectedOptionIds: [opt.id],
    },
  }));
  actions.push({
    id: `decision_dismiss:${decision.id}`,
    label: "Dismiss",
    style: "danger",
    payload: {
      kind: "decision",
      action: "dismiss",
      decisionId: decision.id,
    },
  });

  const decisionCard: DecisionCardMeta = {
    decisionId: decision.id,
    title: decision.title,
    contextMd: decision.contextMd ?? null,
    question: decision.question,
    options: decision.options,
    multiSelect: Boolean(decision.multiSelect),
    allowCustomText: Boolean(decision.allowCustomText),
  };

  return {
    conversationKey,
    ...(opts.threadKey ? { threadKey: opts.threadKey } : {}),
    markdown: mdParts.join("\n\n"),
    actions,
    channelMeta: {
      ...(opts.channelMeta ?? {}),
      decisionCard,
    },
  };
}

/**
 * Builds an in-place resolved decision card (no active buttons/forms) showing the final answer
 * or dismissal state, whether resolved from IM or externally from Web/Desktop/iOS.
 */
export function buildResolvedDecisionCard(
  conversationKey: string,
  input: ResolvedDecisionCardInput,
  opts: {
    threadKey?: string;
    editMessageId?: string;
    channelMeta?: Record<string, unknown>;
  } = {},
): OutboundResponse {
  const isAnswered = input.status === "answered";
  const isDismissed = input.status === "dismissed";
  const headerTitle = isAnswered
    ? `Decision Answered${input.title ? ` · ${input.title}` : ""}`
    : isDismissed
      ? `Decision Dismissed${input.title ? ` · ${input.title}` : ""}`
      : `Decision Superseded${input.title ? ` · ${input.title}` : ""}`;
  const headerTemplate: "green" | "grey" = isAnswered ? "green" : "grey";
  const badge = isAnswered
    ? "✅ Answered"
    : isDismissed
      ? "🚫 Dismissed"
      : "⏭️ Superseded";

  const lines: string[] = [
    input.title ? `### ${badge} · ${input.title}` : `### ${badge}`,
    `- **Decision ID**: \`${input.decisionId}\``,
  ];
  if (input.question?.trim()) {
    lines.push(`- **Question**: ${input.question.trim()}`);
  }
  const labels =
    input.selectedLabels && input.selectedLabels.length > 0
      ? input.selectedLabels
      : (input.selectedOptionIds ?? []);
  if (labels.length > 0) {
    lines.push(`- **Selection**: ${labels.map((l) => `\`${l}\``).join(", ")}`);
  }
  if (input.customText?.trim()) {
    lines.push(`- **Custom Response**: ${input.customText.trim()}`);
  }
  if (input.answeredBy?.trim()) {
    lines.push(
      `- **${isDismissed ? "Dismissed By" : "Answered By"}**: \`${input.answeredBy.trim()}\``,
    );
  }
  if (input.reason?.trim()) {
    lines.push(`- **Reason**: ${input.reason.trim()}`);
  }

  const baseMeta = opts.channelMeta ? { ...opts.channelMeta } : {};
  delete baseMeta.decisionCard;
  delete baseMeta.approvalCard;

  return {
    conversationKey,
    ...(opts.threadKey ? { threadKey: opts.threadKey } : {}),
    ...(opts.editMessageId ? { editMessageId: opts.editMessageId } : {}),
    isFinal: true,
    markdown: lines.join("\n"),
    channelMeta: {
      ...baseMeta,
      cardHeader: {
        title: headerTitle.slice(0, 120),
        template: headerTemplate,
      },
    },
  };
}

export function buildSkillDraftCard(
  conversationKey: string,
  draft: SkillDraft,
  threadKey?: string,
): OutboundResponse {
  return {
    conversationKey,
    threadKey,
    markdown: [
      `### Knowledge Proposal (\`${draft.kind}\`) · \`${draft.title}\``,
      `- **Draft ID**: \`${draft.id}\``,
      `- **Source Session**: \`${draft.sourceSession}\``,
      "",
      "```markdown",
      draft.contentMd.trim().slice(0, 1500),
      "```",
    ].join("\n"),
    actions: [
      {
        id: `draft_approve:${draft.id}`,
        label: "Approve & Commit",
        style: "primary",
        payload: {
          kind: "skill_draft",
          action: "approve",
          draftId: draft.id,
        },
      },
      {
        id: `draft_reject:${draft.id}`,
        label: "Reject",
        style: "danger",
        payload: {
          kind: "skill_draft",
          action: "reject",
          draftId: draft.id,
        },
      },
    ],
  };
}

function isSensitiveUrlParamKey(key: string): boolean {
  const compact = key.toLowerCase().replace(/[-_]/g, "");
  return (
    compact === "token" ||
    compact.endsWith("token") ||
    compact === "apikey" ||
    compact === "secret" ||
    compact.endsWith("secret") ||
    compact === "password" ||
    compact === "passwd" ||
    compact === "pwd" ||
    compact === "auth" ||
    compact === "authorization" ||
    compact === "bearer" ||
    compact === "jwt" ||
    compact === "credential" ||
    compact === "credentials"
  );
}

/**
 * Defensively strips embedded credentials and sensitive query parameters (`token`, `api_token`,
 * `apiToken`, `access_token`, `secret`, `password`, etc.) from both the URL query string and
 * hash-route query parameters (e.g. `#/browser?...`), and allows only `http:` / `https:` URLs.
 */
export function sanitizeTakeoverUrl(rawUrl: string | null | undefined): string | undefined {
  if (typeof rawUrl !== "string") return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return undefined;
  }

  if (parsed.username || parsed.password) {
    parsed.username = "";
    parsed.password = "";
  }

  for (const key of [...parsed.searchParams.keys()]) {
    if (isSensitiveUrlParamKey(key)) {
      parsed.searchParams.delete(key);
    }
  }

  if (parsed.hash.includes("?")) {
    const qIdx = parsed.hash.indexOf("?");
    const hashPath = parsed.hash.slice(0, qIdx);
    const hashQuery = parsed.hash.slice(qIdx + 1);
    const hashParams = new URLSearchParams(hashQuery);
    let mutated = false;
    for (const key of [...hashParams.keys()]) {
      if (isSensitiveUrlParamKey(key)) {
        hashParams.delete(key);
        mutated = true;
      }
    }
    if (mutated) {
      const cleaned = hashParams.toString();
      parsed.hash = cleaned ? `${hashPath}?${cleaned}` : hashPath;
    }
  } else if (parsed.hash.startsWith("#") && !parsed.hash.startsWith("#/") && parsed.hash.includes("=")) {
    const hashParams = new URLSearchParams(parsed.hash.slice(1));
    let mutated = false;
    for (const key of [...hashParams.keys()]) {
      if (isSensitiveUrlParamKey(key)) {
        hashParams.delete(key);
        mutated = true;
      }
    }
    if (mutated) {
      const cleaned = hashParams.toString();
      parsed.hash = cleaned ? `#${cleaned}` : "";
    }
  }

  return parsed.toString();
}

/**
 * Builds a platform-agnostic browser takeover card with optional deep-link URL action,
 * complete/cancel interactive callbacks, and optional redacted screenshot artifact IDs.
 * Defensively strips any credentials or token query parameters from URLs.
 */
export function buildBrowserTakeoverCard(
  conversationKey: string,
  takeover: BrowserTakeoverCardInput,
  opts: BrowserTakeoverCardOptions = {},
): OutboundResponse {
  const safeTakeoverUrl = sanitizeTakeoverUrl(opts.takeoverUrl);
  const safeHintUrl = sanitizeTakeoverUrl(takeover.hintUrl);

  const actions: OutboundAction[] = [];
  if (safeTakeoverUrl) {
    actions.push({
      id: "open_takeover",
      label: "立即接管登录",
      style: "primary",
      url: safeTakeoverUrl,
      payload: {},
    });
  }
  actions.push(
    {
      id: "complete_takeover",
      label: "我已完成，交还 Bot 继续",
      style: "primary",
      payload: {
        kind: "browser_takeover",
        decision: "complete",
        takeoverId: takeover.id,
      },
    },
    {
      id: "cancel_takeover",
      label: "取消接管",
      style: "danger",
      payload: {
        kind: "browser_takeover",
        decision: "cancel",
        takeoverId: takeover.id,
      },
    },
  );

  const markdown = [
    `### 浏览器人工接管请求 · \`${takeover.profileId}\``,
    takeover.botName ? `- **Bot**: \`${takeover.botName}\`` : "",
    `- **Takeover ID**: \`${takeover.id}\``,
    `- **Node / Profile**: \`${takeover.nodeId}\` / \`${takeover.profileId}\``,
    `- **原因**: ${takeover.reason}`,
    safeHintUrl ? `- **当前页面**: ${safeHintUrl}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const artifactIds =
    opts.artifactIds && opts.artifactIds.length > 0 ? [...opts.artifactIds] : undefined;

  return {
    conversationKey,
    ...(opts.threadKey ? { threadKey: opts.threadKey } : {}),
    markdown,
    ...(artifactIds ? { artifactIds } : {}),
    actions,
    ...(opts.channelMeta ? { channelMeta: opts.channelMeta } : {}),
  };
}

/**
 * Strict owner authorization check for channel envelopes.
 * Hub and channel handlers MUST enforce this before completing/cancelling browser takeovers,
 * resolving L2 approvals, or reviewing skill drafts.
 */
export function isAuthorizedOwner(env: Pick<InboundEnvelope, "sender">): boolean {
  return env.sender?.isOwner === true;
}

function parseTakeoverPayload(
  payload: Record<string, unknown>,
): BrowserTakeoverChannelCommand | null {
  if (payload.kind !== "browser_takeover") return null;
  const decision = payload.decision;
  if (decision !== "complete" && decision !== "cancel") return null;
  if (typeof payload.takeoverId !== "string") return null;
  const takeoverId = payload.takeoverId.trim();
  if (!takeoverId || /\s/.test(takeoverId)) return null;

  const rawNote =
    typeof payload.note === "string"
      ? payload.note.trim()
      : decision === "cancel" && typeof payload.reason === "string"
        ? payload.reason.trim()
        : "";
  return {
    takeoverId,
    decision,
    ...(rawNote ? { note: rawNote } : {}),
  };
}

function parseTakeoverSlashText(text: string): BrowserTakeoverChannelCommand | null {
  const trimmed = text.trim();
  const match = /^\/takeover(?:@[A-Za-z0-9_]+)?\s+(complete|cancel)\s+(\S+)(?:\s+([\s\S]+))?$/i.exec(
    trimmed,
  );
  if (!match) return null;
  const decision = match[1]!.toLowerCase() as "complete" | "cancel";
  const takeoverId = match[2]!.trim();
  if (!takeoverId) return null;
  const note = match[3]?.trim();
  return {
    takeoverId,
    decision,
    ...(note ? { note } : {}),
  };
}

/**
 * Parses a browser takeover channel command from EITHER an interactive callback payload
 * (`kind: "browser_takeover"`) OR a text slash command (`/takeover complete <id> [note]`,
 * `/takeover cancel <id> [reason]`).
 *
 * Enforces strict owner guard (`isAuthorizedOwner(env)`) by default (`requireOwner: true`)
 * so non-owner attempts return `null` unless a caller explicitly inspects with `{ requireOwner: false }`
 * to emit an audit/block response.
 */
export function parseBrowserTakeoverChannelCommand(
  env: Pick<InboundEnvelope, "sender" | "text" | "actionCallback">,
  opts: { requireOwner?: boolean } = {},
): BrowserTakeoverChannelCommand | null {
  const requireOwner = opts.requireOwner ?? true;
  if (requireOwner && !isAuthorizedOwner(env)) {
    return null;
  }

  if (env.actionCallback) {
    return parseTakeoverPayload(env.actionCallback.payload);
  }

  return parseTakeoverSlashText(env.text);
}

const MAX_TRACKED_INTERACTIVE_CARDS = 2_000;
const MAX_RECENTLY_RESOLVED_CARDS = 500;
const RECENTLY_RESOLVED_CARD_TTL_MS = 60_000;

interface PendingCardResolution {
  resolvedAt: number;
  buildCard: (
    conversationKey: string,
    opts: { threadKey?: string; editMessageId?: string; channelMeta?: Record<string, unknown> },
    metadata?: Record<string, unknown>,
  ) => OutboundResponse;
}

function extractTrackedCardIdentity(response: OutboundResponse): {
  kind: "approval" | "decision";
  entityId: string;
  metadata?: Record<string, unknown>;
} | null {
  const cm = response.channelMeta;
  if (cm && typeof cm.decisionCard === "object" && cm.decisionCard !== null) {
    const dc = cm.decisionCard as Record<string, unknown>;
    if (typeof dc.decisionId === "string" && dc.decisionId.trim()) {
      return {
        kind: "decision",
        entityId: dc.decisionId.trim(),
        metadata: {
          title: typeof dc.title === "string" ? dc.title : undefined,
          question: typeof dc.question === "string" ? dc.question : undefined,
          options: Array.isArray(dc.options) ? dc.options : undefined,
        },
      };
    }
  }
  if (cm && typeof cm.approvalCard === "object" && cm.approvalCard !== null) {
    const ac = cm.approvalCard as Record<string, unknown>;
    if (typeof ac.approvalId === "string" && ac.approvalId.trim()) {
      return {
        kind: "approval",
        entityId: ac.approvalId.trim(),
        metadata: {
          toolName: typeof ac.toolName === "string" ? ac.toolName : undefined,
          summary: typeof ac.summary === "string" ? ac.summary : undefined,
        },
      };
    }
  }
  if (response.actions && response.actions.length > 0) {
    for (const act of response.actions) {
      const p = act.payload;
      if (p.kind === "approval" && typeof p.approvalId === "string" && p.approvalId.trim()) {
        return {
          kind: "approval",
          entityId: p.approvalId.trim(),
        };
      }
      if (p.kind === "decision" && typeof p.decisionId === "string" && p.decisionId.trim()) {
        return {
          kind: "decision",
          entityId: p.decisionId.trim(),
        };
      }
    }
  }
  return null;
}

function normalizeSelectedOptionIds(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return [
      ...new Set(
        raw
          .filter((x): x is string => typeof x === "string")
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ];
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    return [
      ...new Set(
        trimmed
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ];
  }
  return [];
}

/**
 * Platform-agnostic Channel Gateway:
 * - Zero `if (platform === ...)` branching anywhere in core!
 * - Enforces hard `isOwner` security boundary (non-owner locked to L0 or ignored, never allowed actions)
 * - Deduplicates inbound `idempotencyKey` (`message_id`) via Hub receipts
 * - Negotiates outbound capabilities (lossless code-block splitting + button degradation)
 */
export class ChannelGateway {
  public static readonly buildBrowserTakeoverCard = buildBrowserTakeoverCard;
  public static readonly buildDecisionCard = buildDecisionCard;
  public static readonly buildResolvedDecisionCard = buildResolvedDecisionCard;
  public static readonly buildResolvedApprovalCard = buildResolvedApprovalCard;

  private readonly adapters = new Map<string, ChannelAdapter>();
  private readonly startedAdapters = new Set<string>();
  private readonly trackedInteractiveCards = new Map<string, TrackedInteractiveCard[]>();
  private readonly recentlyResolvedCards = new Map<string, PendingCardResolution>();
  private readonly adapterTelemetry = new Map<
    string,
    {
      lastInboundAt: number | null;
      lastOutboundAt: number | null;
      lastError: string | null;
    }
  >();
  private nonOwnerMode: NonOwnerPolicyMode;
  private defaultBotId: string | null;

  constructor(
    private readonly handlers: ChannelGatewayHandlers,
    opts: { nonOwnerMode?: NonOwnerPolicyMode; defaultBotId?: string | null } = {},
  ) {
    this.nonOwnerMode = opts.nonOwnerMode ?? "ignore";
    this.defaultBotId = opts.defaultBotId?.trim() || null;
  }

  public getNonOwnerMode(): NonOwnerPolicyMode {
    return this.nonOwnerMode;
  }

  public setNonOwnerMode(mode: NonOwnerPolicyMode): NonOwnerPolicyMode {
    this.nonOwnerMode = mode;
    return this.nonOwnerMode;
  }

  public getDefaultBotId(): string | null {
    return this.defaultBotId;
  }

  public setDefaultBotId(botId: string | null): string | null {
    this.defaultBotId = botId && botId.trim().length > 0 ? botId.trim() : null;
    return this.defaultBotId;
  }

  public getConfig(): ChannelConfigState {
    return {
      nonOwnerMode: this.nonOwnerMode,
      defaultBotId: this.defaultBotId,
    };
  }

  public updateConfig(patch: ChannelConfigPatch): ChannelConfigState {
    if (patch.nonOwnerMode !== undefined) {
      this.nonOwnerMode = patch.nonOwnerMode;
    }
    if (patch.defaultBotId !== undefined) {
      this.defaultBotId =
        patch.defaultBotId && patch.defaultBotId.trim().length > 0
          ? patch.defaultBotId.trim()
          : null;
    }
    return this.getConfig();
  }

  private getOrInitTelemetry(channelId: string) {
    let entry = this.adapterTelemetry.get(channelId);
    if (!entry) {
      entry = { lastInboundAt: null, lastOutboundAt: null, lastError: null };
      this.adapterTelemetry.set(channelId, entry);
    }
    return entry;
  }

  private resolveAdapterPlatform(adapter: ChannelAdapter): string {
    const explicit = adapter.platform?.trim();
    if (explicit) return explicit;
    const prefix = adapter.id.split(/[:_-]/)[0]?.trim().toLowerCase();
    return prefix || "generic";
  }

  public getAdapterStatuses(
    bindingCounts?: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
  ): ChannelAdapterStatusSummary[] {
    const readCount = (channelId: string): number => {
      if (!bindingCounts) return 0;
      if (bindingCounts instanceof Map) return bindingCounts.get(channelId) ?? 0;
      const raw = (bindingCounts as Readonly<Record<string, number>>)[channelId];
      return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : 0;
    };

    const statuses: ChannelAdapterStatusSummary[] = [];
    for (const adapter of this.adapters.values()) {
      const snap = adapter.getHealthSnapshot?.();
      const telemetry = this.adapterTelemetry.get(adapter.id);
      const platform =
        (snap?.platform && snap.platform.trim()) || this.resolveAdapterPlatform(adapter);
      const connected =
        snap?.connected !== undefined ? Boolean(snap.connected) : this.startedAdapters.has(adapter.id);
      const lastInboundAt = snap?.lastInboundAt ?? telemetry?.lastInboundAt ?? null;
      const lastOutboundAt = snap?.lastOutboundAt ?? telemetry?.lastOutboundAt ?? null;
      const lastError = snap?.lastError ?? telemetry?.lastError ?? null;
      const configuredAuth =
        snap?.configuredAuth !== undefined ? Boolean(snap.configuredAuth) : true;
      statuses.push(
        ChannelAdapterStatusSummarySchema.parse({
          id: adapter.id,
          platform,
          connected,
          lastInboundAt,
          lastOutboundAt,
          lastError,
          bindingCount: readCount(adapter.id),
          configuredAuth,
        }),
      );
    }
    return statuses;
  }

  public async sendTestMessage(
    channelId: string,
    params: ChannelTestMessageParams = {},
  ): Promise<{ supported: false } | ({ supported: true } & ChannelTestMessageResult)> {
    const adapter = this.adapters.get(channelId);
    if (!adapter) {
      throw new Error(`Channel adapter "${channelId}" is not registered`);
    }
    if (!adapter.sendTestMessage) {
      return { supported: false };
    }
    const telemetry = this.getOrInitTelemetry(channelId);
    try {
      const result = await adapter.sendTestMessage(params);
      if (result.ok) {
        telemetry.lastOutboundAt = Date.now();
        telemetry.lastError = null;
      } else if (result.message) {
        telemetry.lastError = result.message;
      }
      return { supported: true, ...result };
    } catch (err) {
      telemetry.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }

  public buildBrowserTakeoverCard(
    conversationKey: string,
    takeover: BrowserTakeoverCardInput,
    opts: BrowserTakeoverCardOptions = {},
  ): OutboundResponse {
    return buildBrowserTakeoverCard(conversationKey, takeover, opts);
  }

  public register(adapter: ChannelAdapter): void {
    ChannelCapabilitiesSchema.parse(adapter.capabilities);
    this.adapters.set(adapter.id, adapter);
  }

  public getAdapter(channelId: string): ChannelAdapter | undefined {
    return this.adapters.get(channelId);
  }

  public listAdapters(): ChannelAdapter[] {
    return [...this.adapters.values()];
  }

  public async startAll(): Promise<void> {
    for (const adapter of this.adapters.values()) {
      const telemetry = this.getOrInitTelemetry(adapter.id);
      try {
        await adapter.start(async (env) => {
          return (await this.handleInbound(env)) as unknown as void;
        });
        this.startedAdapters.add(adapter.id);
        telemetry.lastError = null;
      } catch (err) {
        this.startedAdapters.delete(adapter.id);
        telemetry.lastError = err instanceof Error ? err.message : String(err);
        throw err;
      }
    }
  }

  public async stopAll(): Promise<void> {
    for (const adapter of this.adapters.values()) {
      await adapter.stop();
      this.startedAdapters.delete(adapter.id);
    }
  }

  public async handleInbound(rawEnv: InboundEnvelope): Promise<InboundHandlingOutcome> {
    const env = InboundEnvelopeSchema.parse(rawEnv);
    this.getOrInitTelemetry(env.channelId).lastInboundAt = Date.now();

    // 1. Strict idempotency dedupe by platform message_id / callback_id
    if (this.handlers.claimIdempotency(env.channelId, env.idempotencyKey)) {
      return { status: "duplicate_ignored" };
    }

    const externalKey = buildExternalSessionKey(env.conversationKey, env.threadKey);

    // 2. Hard isOwner security gate for interactive callbacks & privileged slash commands
    if (env.actionCallback) {
      if (!isAuthorizedOwner(env)) {
        return { status: "non_owner_action_blocked" };
      }
      await this.dispatchAction(env, env.actionCallback.payload);
      return { status: "action_handled" };
    }

    const parsedCmd = this.parseTextSlashCommand(env.text);
    if (parsedCmd) {
      if (!isAuthorizedOwner(env)) {
        return { status: "non_owner_action_blocked" };
      }
      if (parsedCmd.kind === "cancel") {
        const { sessionId } = await this.handlers.resolveOrCreateSession({
          channelId: env.channelId,
          externalKey,
          conversationKey: env.conversationKey,
          threadKey: env.threadKey,
          envelope: env,
        });
        await this.handlers.cancelSession(sessionId, `cancelled_by_${env.sender.id}`);
        return { status: "action_handled", sessionId };
      }
      await this.dispatchAction(env, parsedCmd);
      return { status: "action_handled" };
    }

    // 3. Hard isOwner gate for normal conversational messages
    if (!isAuthorizedOwner(env)) {
      if (this.nonOwnerMode === "ignore") {
        return { status: "non_owner_ignored" };
      }
      // nonOwnerMode === 'read_only' | 'read_only_l0': strictly locked to read-only (L0) context
      // Isolate non-owner traffic into a dedicated guest binding key so group guests never
      // share the owner's private session history or taint it with hasNonOwnerTraffic.
      const guestExternalKey = buildGuestExternalSessionKey(
        env.conversationKey,
        env.sender.id,
        env.threadKey,
      );
      return await this.submitTurnWithRecovery(env, guestExternalKey, "L0", true);
    }

    // 4. Owner message -> isolate per (conversationKey, threadKey) session at L1 default
    return await this.submitTurnWithRecovery(env, externalKey, "L1", false);
  }

  private async submitTurnWithRecovery(
    env: InboundEnvelope,
    externalKey: string,
    permissionLevel: PermissionLevel,
    readOnlyNonOwner: boolean,
  ): Promise<InboundHandlingOutcome> {
    try {
      const { sessionId, cwd } = await this.handlers.resolveOrCreateSession({
        channelId: env.channelId,
        externalKey,
        conversationKey: env.conversationKey,
        threadKey: env.threadKey,
        envelope: env,
      });

      await this.handlers.submitTurn({
        callerId: `channel:${env.channelId}`,
        requestId: env.idempotencyKey,
        sessionId,
        cwd,
        userPrompt: this.formatInboundPrompt(env, readOnlyNonOwner),
        attachments: env.attachments,
        permissionLevel,
      });
      return { status: "turn_submitted", sessionId, permissionLevel };
    } catch (err) {
      await Promise.resolve(
        this.handlers.releaseIdempotency?.(env.channelId, env.idempotencyKey),
      ).catch(() => undefined);

      const feedback = classifyTurnSubmissionFeedback(err);
      if (feedback && this.adapters.has(env.channelId)) {
        await this.send(env.channelId, {
          conversationKey: env.conversationKey,
          threadKey: env.threadKey,
          markdown: feedback,
          ...(env.channelMeta ? { channelMeta: env.channelMeta } : {}),
        }).catch(() => undefined);
      }
      throw err;
    }
  }

  private trackedCardKey(kind: "approval" | "decision", entityId: string): string {
    return `${kind}:${entityId}`;
  }

  private pruneExpiredResolvedCards(now = Date.now()): void {
    for (const [key, entry] of this.recentlyResolvedCards.entries()) {
      if (now - entry.resolvedAt > RECENTLY_RESOLVED_CARD_TTL_MS) {
        this.recentlyResolvedCards.delete(key);
      }
    }
  }

  private rememberRecentCardResolution(
    kind: "approval" | "decision",
    entityId: string,
    buildCard: PendingCardResolution["buildCard"],
  ): void {
    const now = Date.now();
    this.pruneExpiredResolvedCards(now);
    const key = this.trackedCardKey(kind, entityId);
    if (this.recentlyResolvedCards.has(key)) {
      this.recentlyResolvedCards.delete(key);
    }
    while (this.recentlyResolvedCards.size >= MAX_RECENTLY_RESOLVED_CARDS) {
      const oldest = this.recentlyResolvedCards.keys().next().value;
      if (oldest === undefined) break;
      this.recentlyResolvedCards.delete(oldest);
    }
    this.recentlyResolvedCards.set(key, { resolvedAt: now, buildCard });
  }

  public trackInteractiveCard(entry: Omit<TrackedInteractiveCard, "trackedAt">): void {
    if (!entry.entityId || !entry.externalMessageId || entry.externalMessageId === "suppressed_no_reply") {
      return;
    }
    const key = this.trackedCardKey(entry.kind, entry.entityId);
    const existing = this.trackedInteractiveCards.get(key) ?? [];
    const deduped = existing.filter(
      (c) =>
        !(c.channelId === entry.channelId && c.externalMessageId === entry.externalMessageId),
    );
    deduped.push({ ...entry, trackedAt: Date.now() });
    if (this.trackedInteractiveCards.has(key)) {
      this.trackedInteractiveCards.delete(key);
    }
    while (this.trackedInteractiveCards.size >= MAX_TRACKED_INTERACTIVE_CARDS) {
      const oldest = this.trackedInteractiveCards.keys().next().value;
      if (oldest === undefined) break;
      this.trackedInteractiveCards.delete(oldest);
    }
    this.trackedInteractiveCards.set(key, deduped);
  }

  public getTrackedInteractiveCards(
    kind: "approval" | "decision",
    entityId: string,
  ): TrackedInteractiveCard[] {
    const entries = this.trackedInteractiveCards.get(this.trackedCardKey(kind, entityId));
    return entries ? entries.map((e) => ({ ...e })) : [];
  }

  /**
   * Patches all tracked channel approval cards for `approvalId` in-place to a resolved state
   * (without active buttons) on local or external (Web/Desktop/iOS/timeout) resolution.
   */
  public async patchApprovalCardResolved(input: ResolvedApprovalCardInput): Promise<number> {
    const key = this.trackedCardKey("approval", input.approvalId);
    const buildCard: PendingCardResolution["buildCard"] = (conversationKey, opts, metadata) =>
      buildResolvedApprovalCard(
        conversationKey,
        {
          ...input,
          toolName:
            input.toolName ??
            (typeof metadata?.toolName === "string" ? metadata.toolName : undefined),
          summary:
            input.summary ??
            (typeof metadata?.summary === "string" ? metadata.summary : undefined),
        },
        opts,
      );
    this.rememberRecentCardResolution("approval", input.approvalId, buildCard);

    const cards = this.trackedInteractiveCards.get(key);
    if (!cards || cards.length === 0) {
      return 0;
    }
    this.trackedInteractiveCards.delete(key);

    let patched = 0;
    for (const card of cards) {
      const adapter = this.adapters.get(card.channelId);
      if (!adapter || !adapter.capabilities.streamingEdit) continue;
      const resolvedCard = buildCard(
        card.conversationKey,
        {
          threadKey: card.threadKey,
          editMessageId: card.externalMessageId,
          channelMeta: card.channelMeta,
        },
        card.metadata,
      );
      try {
        await this.send(card.channelId, resolvedCard);
        patched += 1;
      } catch {
        // Best-effort per tracked card: never fail sibling channels on a single patch error
      }
    }
    return patched;
  }

  /**
   * Patches all tracked channel decision cards for `decisionId` in-place to a resolved state
   * (without active buttons/forms) whether answered/dismissed from IM or externally.
   */
  public async patchDecisionCardResolved(input: ResolvedDecisionCardInput): Promise<number> {
    const key = this.trackedCardKey("decision", input.decisionId);
    const buildCard: PendingCardResolution["buildCard"] = (conversationKey, opts, metadata) => {
      let selectedLabels = input.selectedLabels;
      if (
        (!selectedLabels || selectedLabels.length === 0) &&
        input.selectedOptionIds &&
        input.selectedOptionIds.length > 0 &&
        Array.isArray(metadata?.options)
      ) {
        const optionMap = new Map<string, string>();
        for (const rawOpt of metadata.options as Array<Record<string, unknown>>) {
          if (typeof rawOpt?.id === "string" && typeof rawOpt?.label === "string") {
            optionMap.set(rawOpt.id, rawOpt.label);
          }
        }
        selectedLabels = input.selectedOptionIds.map((id) => optionMap.get(id) ?? id);
      }
      return buildResolvedDecisionCard(
        conversationKey,
        {
          ...input,
          title:
            input.title ?? (typeof metadata?.title === "string" ? metadata.title : undefined),
          question:
            input.question ??
            (typeof metadata?.question === "string" ? metadata.question : undefined),
          ...(selectedLabels && selectedLabels.length > 0 ? { selectedLabels } : {}),
        },
        opts,
      );
    };
    this.rememberRecentCardResolution("decision", input.decisionId, buildCard);

    const cards = this.trackedInteractiveCards.get(key);
    if (!cards || cards.length === 0) {
      return 0;
    }
    this.trackedInteractiveCards.delete(key);

    let patched = 0;
    for (const card of cards) {
      const adapter = this.adapters.get(card.channelId);
      if (!adapter || !adapter.capabilities.streamingEdit) continue;
      const resolvedCard = buildCard(
        card.conversationKey,
        {
          threadKey: card.threadKey,
          editMessageId: card.externalMessageId,
          channelMeta: card.channelMeta,
        },
        card.metadata,
      );
      try {
        await this.send(card.channelId, resolvedCard);
        patched += 1;
      } catch {
        // Best-effort per tracked card
      }
    }
    return patched;
  }

  /**
   * Sends an outbound response through the registered channel adapter with automatic
   * capability negotiation (code-block-aware lossless chunking + button degradation).
   */
  public async send(
    channelId: string,
    rawResponse: OutboundResponse,
  ): Promise<Array<{ externalMessageId: string }>> {
    const adapter = this.adapters.get(channelId);
    if (!adapter) {
      throw new Error(`Channel adapter "${channelId}" is not registered`);
    }
    let response = OutboundResponseSchema.parse(rawResponse);
    const trackedIdentity = !response.editMessageId ? extractTrackedCardIdentity(response) : null;
    let alreadyResolved = false;
    if (trackedIdentity) {
      this.pruneExpiredResolvedCards();
      const recent = this.recentlyResolvedCards.get(
        this.trackedCardKey(trackedIdentity.kind, trackedIdentity.entityId),
      );
      if (recent) {
        alreadyResolved = true;
        response = OutboundResponseSchema.parse(
          recent.buildCard(
            response.conversationKey,
            {
              threadKey: response.threadKey,
              channelMeta: response.channelMeta,
            },
            trackedIdentity.metadata,
          ),
        );
      }
    }

    const chunks = adaptOutboundForCapabilities(response, adapter.capabilities);
    const sent: Array<{ externalMessageId: string }> = [];
    const telemetry = this.getOrInitTelemetry(channelId);
    try {
      for (const chunk of chunks) {
        sent.push(await adapter.send(chunk));
      }
      telemetry.lastOutboundAt = Date.now();
      telemetry.lastError = null;
      if (trackedIdentity && !alreadyResolved && sent.length > 0) {
        const lastMessageId = sent[sent.length - 1]?.externalMessageId;
        if (lastMessageId && lastMessageId !== "suppressed_no_reply") {
          this.trackInteractiveCard({
            kind: trackedIdentity.kind,
            entityId: trackedIdentity.entityId,
            channelId,
            conversationKey: response.conversationKey,
            threadKey: response.threadKey,
            externalMessageId: lastMessageId,
            ...(response.channelMeta ? { channelMeta: response.channelMeta } : {}),
            ...(trackedIdentity.metadata ? { metadata: trackedIdentity.metadata } : {}),
          });
        }
      }
      return sent;
    } catch (err) {
      telemetry.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }

  public async recall(channelId: string, externalMessageId: string): Promise<boolean> {
    const adapter = this.adapters.get(channelId);
    if (!adapter || !adapter.capabilities.recall || !adapter.recall) {
      return false;
    }
    await adapter.recall(externalMessageId);
    return true;
  }

  private formatInboundPrompt(env: InboundEnvelope, readOnlyNonOwner: boolean): string {
    const parts: string[] = [];
    if (readOnlyNonOwner) {
      parts.push(`[NON-OWNER READ-ONLY L0 CONTEXT from ${env.sender.name}]`);
    }
    if (env.quotedMessage) {
      parts.push(`> Quoted (${env.quotedMessage.senderName ?? "unknown"}): ${env.quotedMessage.text}`);
    }
    parts.push(env.text);
    if (env.attachments.length > 0) {
      const list = env.attachments
        .map((a) => `- [${a.kind}] artifactId=${a.artifactId} mime=${a.mime}${a.filename ? ` file=${a.filename}` : ""}`)
        .join("\n");
      parts.push(`\nAttachments (stored in Hub Artifact Store):\n${list}`);
    }
    return parts.join("\n");
  }

  private parseTextSlashCommand(text: string): Record<string, unknown> | null {
    const trimmed = text.trim();
    const approveMatch =
      /^\/approve(?:@[A-Za-z0-9_]+)?\s+(\S+)(?:\s+(allow_once|allow_session|allow_tree))?(?:\s+(\S+))?$/i.exec(
        trimmed,
      );
    if (approveMatch) {
      return {
        kind: "approval",
        approvalId: approveMatch[1],
        decision: (approveMatch[2] ?? "allow_once") as ApprovalDecision,
        sessionId: approveMatch[3],
      };
    }
    const rejectMatch =
      /^\/reject(?:@[A-Za-z0-9_]+)?\s+(\S+)(?:\s+(\S+))?$/i.exec(trimmed);
    if (rejectMatch) {
      return {
        kind: "approval",
        approvalId: rejectMatch[1],
        decision: "reject" as ApprovalDecision,
        sessionId: rejectMatch[2],
      };
    }
    const draftMatch =
      /^\/draft(?:@[A-Za-z0-9_]+)?\s+(approve|reject)\s+(\S+)$/i.exec(trimmed);
    if (draftMatch) {
      return {
        kind: "skill_draft",
        action: draftMatch[1]!.toLowerCase(),
        draftId: draftMatch[2],
      };
    }
    const decisionDismissMatch =
      /^\/decision(?:@[A-Za-z0-9_]+)?\s+dismiss\s+(\S+)(?:\s+([\s\S]+))?$/i.exec(trimmed);
    if (decisionDismissMatch) {
      const reason = decisionDismissMatch[2]?.trim();
      return {
        kind: "decision",
        action: "dismiss",
        decisionId: decisionDismissMatch[1],
        ...(reason ? { reason } : {}),
      };
    }
    const decisionAnswerMatch =
      /^\/decision(?:@[A-Za-z0-9_]+)?\s+answer\s+(\S+)\s+([\s\S]+)$/i.exec(trimmed);
    if (decisionAnswerMatch) {
      const decisionId = decisionAnswerMatch[1]!;
      const rest = decisionAnswerMatch[2]!.trim();
      const textFlagMatch = /^--text\s+([\s\S]+)$/i.exec(rest);
      if (textFlagMatch) {
        return {
          kind: "decision",
          action: "answer",
          decisionId,
          customText: textFlagMatch[1]!.trim(),
        };
      }
      return {
        kind: "decision",
        action: "answer",
        decisionId,
        selectedOptionIds: normalizeSelectedOptionIds(rest),
      };
    }
    const takeoverCmd = parseTakeoverSlashText(trimmed);
    if (takeoverCmd) {
      return {
        kind: "browser_takeover",
        decision: takeoverCmd.decision,
        takeoverId: takeoverCmd.takeoverId,
        ...(takeoverCmd.note ? { note: takeoverCmd.note } : {}),
      };
    }
    if (/^\/cancel(?:@[A-Za-z0-9_]+)?(?:\s|$)/i.test(trimmed)) {
      return { kind: "cancel" };
    }
    return null;
  }

  private async dispatchAction(
    env: InboundEnvelope,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (payload.kind === "approval" && typeof payload.approvalId === "string") {
      let sessionId = typeof payload.sessionId === "string" ? payload.sessionId : undefined;
      if (!sessionId) {
        const bound = await this.handlers.resolveOrCreateSession({
          channelId: env.channelId,
          externalKey: buildExternalSessionKey(env.conversationKey, env.threadKey),
          conversationKey: env.conversationKey,
          threadKey: env.threadKey,
          envelope: env,
        });
        sessionId = bound.sessionId;
      }
      const decision = (payload.decision as ApprovalDecision | undefined) ?? "reject";
      await this.handlers.resolveApproval({
        approvalId: payload.approvalId,
        sessionId,
        decision,
        resolvedBy: `${env.channelId}:${env.sender.id}`,
      });
      return;
    }

    if (payload.kind === "skill_draft" && typeof payload.draftId === "string") {
      const approve = payload.action === "approve";
      const res = await this.handlers.reviewSkillDraft({
        draftId: payload.draftId,
        approve,
        reviewedBy: `${env.channelId}:${env.sender.id}`,
      });

      if (this.adapters.has(env.channelId)) {
        const msg = approve
          ? res.error
            ? `Draft \`${payload.draftId}\` rejected by validator: ${res.error}`
            : `Draft \`${payload.draftId}\` approved & committed (\`${res.commitOid ?? "ok"}\`).`
          : `Draft \`${payload.draftId}\` rejected.`;
        await this.send(env.channelId, {
          conversationKey: env.conversationKey,
          threadKey: env.threadKey,
          markdown: msg,
          ...(env.channelMeta ? { channelMeta: env.channelMeta } : {}),
        });
      }
      return;
    }

    if (payload.kind === "decision" && typeof payload.decisionId === "string" && this.handlers.resolveDecision) {
      const decisionId = payload.decisionId.trim();
      if (!decisionId) return;
      const action = payload.action === "dismiss" ? "dismiss" : "answer";
      const formValue =
        payload.formValue && typeof payload.formValue === "object" && !Array.isArray(payload.formValue)
          ? (payload.formValue as Record<string, unknown>)
          : undefined;

      const selectedOptionIds = normalizeSelectedOptionIds(
        payload.selectedOptionIds ??
          payload.selected_options ??
          formValue?.selected_options ??
          formValue?.selectedOptionIds,
      );
      const rawCustomText =
        typeof payload.customText === "string"
          ? payload.customText
          : typeof payload.custom_text === "string"
            ? payload.custom_text
            : typeof formValue?.custom_text === "string"
              ? formValue.custom_text
              : typeof formValue?.customText === "string"
                ? formValue.customText
                : "";
      const customText = rawCustomText.trim() || undefined;
      const reason = typeof payload.reason === "string" && payload.reason.trim() ? payload.reason.trim() : undefined;

      if (action === "answer" && selectedOptionIds.length === 0 && !customText) {
        if (this.adapters.has(env.channelId)) {
          await this.send(env.channelId, {
            conversationKey: env.conversationKey,
            threadKey: env.threadKey,
            markdown: "Please select at least one option or enter a custom response before submitting.",
            ...(env.channelMeta ? { channelMeta: env.channelMeta } : {}),
          });
        }
        return;
      }

      const res = await this.handlers.resolveDecision({
        decisionId,
        action,
        ...(selectedOptionIds.length > 0 ? { selectedOptionIds } : {}),
        ...(customText ? { customText } : {}),
        ...(reason ? { reason } : {}),
        resolvedBy: `${env.channelId}:${env.sender.id}`,
        envelope: env,
      });
      const feedback = res?.error ?? res?.message;
      if (feedback && this.adapters.has(env.channelId)) {
        await this.send(env.channelId, {
          conversationKey: env.conversationKey,
          threadKey: env.threadKey,
          markdown: feedback,
          ...(env.channelMeta ? { channelMeta: env.channelMeta } : {}),
        });
      }
      return;
    }

    const takeoverCmd = parseTakeoverPayload(payload);
    if (takeoverCmd && this.handlers.resolveBrowserTakeover) {
      const res = await this.handlers.resolveBrowserTakeover({
        takeoverId: takeoverCmd.takeoverId,
        decision: takeoverCmd.decision,
        ...(takeoverCmd.note ? { note: takeoverCmd.note } : {}),
        resolvedBy: `${env.channelId}:${env.sender.id}`,
        envelope: env,
      });
      const feedback = res?.error ?? res?.message;
      if (feedback && this.adapters.has(env.channelId)) {
        await this.send(env.channelId, {
          conversationKey: env.conversationKey,
          threadKey: env.threadKey,
          markdown: feedback,
          ...(env.channelMeta ? { channelMeta: env.channelMeta } : {}),
        });
      }
    }
  }
}
