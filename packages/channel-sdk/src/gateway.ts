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

/**
 * Platform-agnostic Channel Gateway:
 * - Zero `if (platform === ...)` branching anywhere in core!
 * - Enforces hard `isOwner` security boundary (non-owner locked to L0 or ignored, never allowed actions)
 * - Deduplicates inbound `idempotencyKey` (`message_id`) via Hub receipts
 * - Negotiates outbound capabilities (lossless code-block splitting + button degradation)
 */
export class ChannelGateway {
  public static readonly buildBrowserTakeoverCard = buildBrowserTakeoverCard;

  private readonly adapters = new Map<string, ChannelAdapter>();
  private readonly startedAdapters = new Set<string>();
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
    const response = OutboundResponseSchema.parse(rawResponse);
    const chunks = adaptOutboundForCapabilities(response, adapter.capabilities);
    const sent: Array<{ externalMessageId: string }> = [];
    const telemetry = this.getOrInitTelemetry(channelId);
    try {
      for (const chunk of chunks) {
        sent.push(await adapter.send(chunk));
      }
      telemetry.lastOutboundAt = Date.now();
      telemetry.lastError = null;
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
