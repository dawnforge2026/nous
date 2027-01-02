import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  ArrowDown,
  ArrowUpRight,
  Bot,
  CheckCheck,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Globe,
  HelpCircle,
  ShieldAlert,
  Sparkles,
  XCircle,
} from "lucide-react";
import "../../styles/stage-composer-craft3.css";
import {
  answerDecision,
  cancelBrowserTakeover,
  dismissDecision,
  formatDraftReviewFeedback,
  formatNodeDisplay,
  formatRelativeTime,
  HubApiError,
  hubFetch,
  type ApprovalDecision,
  type BotSummary,
  type BrowserTakeoverRecord,
  type DecisionRequestRecord,
  type DraftReviewResponse,
  type NodeSummary,
  type PendingApprovalRecord,
  type SessionSummary,
  type SkillDraftRecord,
} from "../../lib/api.js";
import type { BrowserTakeoverRouteParams } from "../../lib/browser-takeover-ux.js";
import type { ConversationTurn, TurnApprovalItem, TurnTakeoverItem } from "../../lib/chat-stream.js";
import { DecisionCard } from "../DecisionCard.js";
import { MarkdownRenderer } from "../MarkdownRenderer.js";
import {
  buildQuickCapturePrefillFromApproval,
  QuickKnowledgeCaptureModal,
  type QuickKnowledgeCapturePrefill,
} from "../QuickKnowledgeCaptureModal.js";
import { BrowserTakeoverCard } from "./BrowserTakeoverCard.js";
import { StructuredApprovalCard } from "./StructuredApprovalCard.js";
import { SessionSwarmRoomBanner } from "../collab/SessionSwarmRoomBanner.js";
import { dispatchOpenCollabRoom } from "../../lib/collab-room-store.js";

export interface DockItemProvenance {
  isChildSession: boolean;
  sessionId: string;
  botId?: string;
  botName: string;
  sessionTitle?: string | null;
}

export type SessionDockItem =
  | {
      key: string;
      kind: "approval";
      label: string;
      createdAt: number;
      provenance: DockItemProvenance;
      approval: PendingApprovalRecord;
    }
  | {
      key: string;
      kind: "takeover";
      label: string;
      createdAt: number;
      provenance: DockItemProvenance;
      takeover: BrowserTakeoverRecord;
    }
  | {
      key: string;
      kind: "decision";
      label: string;
      createdAt: number;
      provenance: DockItemProvenance;
      decision: DecisionRequestRecord;
    }
  | {
      key: string;
      kind: "draft";
      label: string;
      createdAt: number;
      provenance: DockItemProvenance;
      draft: SkillDraftRecord;
    };

const KIND_PRIORITY: Record<SessionDockItem["kind"], number> = {
  approval: 0,
  takeover: 1,
  decision: 2,
  draft: 3,
};

export interface CollectSessionDockItemsParams {
  session: SessionSummary;
  activeStreamSessionId?: string;
  rolloverSegments?: readonly Pick<SessionSummary, "id">[];
  rolloverChainIds?: readonly string[];
  childSessions?: readonly SessionSummary[];
  allSessions?: readonly SessionSummary[];
  bots?: readonly BotSummary[];
  pendingApprovals?: readonly PendingApprovalRecord[];
  pendingDecisions?: readonly DecisionRequestRecord[];
  pendingTakeovers?: readonly BrowserTakeoverRecord[];
  pendingDrafts?: readonly SkillDraftRecord[];
  /**
   * Optional set of dock item keys (`approval:<id>`, `decision:<id>`, `takeover:<id>`)
   * already rendered inline in the active conversation stream (`TurnBlock`).
   * When provided, direct current-session/rollover-chain `approval`, `decision`, and `takeover`
   * cards matching these keys are omitted from the expanded dock to prevent duplicate cards,
   * while delegated child-session items and knowledge drafts are always preserved.
   */
  excludeInlineKeys?: ReadonlySet<string>;
}

/**
 * Pure helper extracting dock item keys (`approval:<id>`, `decision:<id>`, `takeover:<id>`)
 * for cards already rendered inline inside the active conversation turns (and any loaded
 * prior rollover segment timelines).
 */
export function collectInlineRenderedDockKeys(
  turns: readonly Pick<ConversationTurn, "approvals" | "decisions" | "takeovers">[],
  priorSegmentTimelines?: readonly {
    turns: readonly Pick<ConversationTurn, "approvals" | "decisions" | "takeovers">[];
  }[],
): ReadonlySet<string> {
  const keys = new Set<string>();
  const addFromTurns = (
    list: readonly Pick<ConversationTurn, "approvals" | "decisions" | "takeovers">[],
  ) => {
    for (const turn of list) {
      for (const appr of turn.approvals) {
        if (appr.approvalId) keys.add(`approval:${appr.approvalId}`);
      }
      for (const dec of turn.decisions ?? []) {
        if (dec.decisionId) keys.add(`decision:${dec.decisionId}`);
      }
      for (const tk of turn.takeovers ?? []) {
        if (tk.takeoverId) keys.add(`takeover:${tk.takeoverId}`);
      }
    }
  };
  if (priorSegmentTimelines) {
    for (const seg of priorSegmentTimelines) {
      addFromTurns(seg.turns);
    }
  }
  addFromTurns(turns);
  return keys;
}

/**
 * Scrolls the conversation stream container smoothly to the inline card corresponding to
 * `item` (`approval`, `decision`, or `takeover`), falling back to `fallbackScrollToBottom`
 * if the card is not currently mounted in the DOM (e.g. collapsed inside earlier turn window).
 */
export function scrollToInlineDockCard(
  container: HTMLElement | null,
  item: SessionDockItem,
  fallbackScrollToBottom: (behavior?: ScrollBehavior) => void,
): boolean {
  if (container) {
    const target =
      item.kind === "approval"
        ? { testid: '[data-testid="approval-card"]', attr: "data-approval-id", id: item.approval.approvalId }
        : item.kind === "decision"
          ? { testid: '[data-testid="decision-card"]', attr: "data-decision-id", id: item.decision.id }
          : item.kind === "takeover"
            ? { testid: '[data-testid="browser-takeover-card"]', attr: "data-takeover-id", id: item.takeover.id }
            : null;
    if (target) {
      const cards = container.querySelectorAll<HTMLElement>(target.testid);
      for (const el of Array.from(cards)) {
        if (el.getAttribute(target.attr) === target.id) {
          el.scrollIntoView({ behavior: "smooth", block: "center" });
          return true;
        }
      }
    }
  }
  fallbackScrollToBottom("smooth");
  return false;
}

/**
 * Pure selector collecting all pending approvals, decisions, browser takeovers, and
 * knowledge evolution drafts belonging to the current session, its rollover chain,
 * or any of its delegated child/descendant sessions (excluding independent forks).
 *
 * When `excludeInlineKeys` is passed, direct (non-child) `approval` / `decision` / `takeover`
 * items already rendered inline in `TurnBlock` are excluded so `SessionActionDock` never
 * stacks a duplicate card on top of the active inline card.
 */
export function collectSessionDockItems(
  params: CollectSessionDockItemsParams,
): SessionDockItem[] {
  const {
    session,
    activeStreamSessionId,
    rolloverSegments = [],
    rolloverChainIds = [],
    childSessions = [],
    allSessions = [],
    bots = [],
    pendingApprovals = [],
    pendingDecisions = [],
    pendingTakeovers = [],
    pendingDrafts = [],
    excludeInlineKeys,
  } = params;

  const botById = new Map<string, BotSummary>(bots.map((b) => [b.id, b]));
  const currentChainIdSet = new Set<string>([session.id]);
  if (activeStreamSessionId) currentChainIdSet.add(activeStreamSessionId);
  for (const seg of rolloverSegments) {
    if (seg.id) currentChainIdSet.add(seg.id);
  }
  for (const id of rolloverChainIds) {
    if (id) currentChainIdSet.add(id);
  }
  if (session.rolledOverTo?.trim()) {
    currentChainIdSet.add(session.rolledOverTo.trim());
  }

  const sessionById = new Map<string, SessionSummary>();
  sessionById.set(session.id, session);
  for (const s of childSessions) {
    if (!sessionById.has(s.id)) sessionById.set(s.id, s);
  }
  for (const s of allSessions) {
    if (!sessionById.has(s.id)) sessionById.set(s.id, s);
  }

  // Discover all delegated child / descendant sessions (including rolled-over child segments),
  // strictly excluding independent forked branches (`edgeKind === "fork"`).
  const delegatedChildIdSet = new Set<string>();
  const activeLaneId = session.logicalLaneId?.trim() || null;

  for (const cs of childSessions) {
    if (currentChainIdSet.has(cs.id)) continue;
    if (cs.edgeKind === "fork" || cs.edgeKind === "rollover") continue;
    if (activeLaneId && cs.logicalLaneId?.trim() === activeLaneId) continue;
    delegatedChildIdSet.add(cs.id);
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const s of sessionById.values()) {
      if (currentChainIdSet.has(s.id) || delegatedChildIdSet.has(s.id)) continue;
      if (s.edgeKind === "fork") continue;
      if (activeLaneId && s.logicalLaneId?.trim() === activeLaneId) continue;

      const parentId = s.parentSessionId?.trim();
      const rootId = s.rootSessionId?.trim();
      const isDirectChildOfChain =
        Boolean(parentId && currentChainIdSet.has(parentId)) && s.edgeKind !== "rollover";
      const isDescendantOfChild = Boolean(parentId && delegatedChildIdSet.has(parentId));
      const isRootedInChain =
        Boolean(rootId && currentChainIdSet.has(rootId)) && s.edgeKind !== "rollover";

      if (isDirectChildOfChain || isDescendantOfChild || isRootedInChain) {
        delegatedChildIdSet.add(s.id);
        changed = true;
      }
    }
  }

  const resolveProvenance = (
    targetSessionId: string | undefined | null,
    fallbackBotId?: string | null,
    fallbackBotName?: string | null,
    fallbackSessionTitle?: string | null,
  ): DockItemProvenance | null => {
    const sid = targetSessionId?.trim();
    if (!sid) return null;
    const isDirect = currentChainIdSet.has(sid);
    const isChild = !isDirect && delegatedChildIdSet.has(sid);
    if (!isDirect && !isChild) return null;

    const targetSess = sessionById.get(sid);
    const botId = targetSess?.botId ?? fallbackBotId?.trim() ?? undefined;
    const botName =
      fallbackBotName?.trim() ||
      (botId ? botById.get(botId)?.name : undefined) ||
      botId ||
      "Bot";
    const sessionTitle =
      fallbackSessionTitle ?? targetSess?.title ?? targetSess?.firstUserPreview ?? null;
    return {
      isChildSession: isChild,
      sessionId: sid,
      ...(botId ? { botId } : {}),
      botName,
      sessionTitle,
    };
  };

  const items: SessionDockItem[] = [];
  const seenKeys = new Set<string>();

  const isExcludedInlineDirect = (
    kind: SessionDockItem["kind"],
    key: string,
    prov: DockItemProvenance,
  ): boolean => {
    if (!excludeInlineKeys || excludeInlineKeys.size === 0) return false;
    if (prov.isChildSession || kind === "draft") return false;
    return excludeInlineKeys.has(key);
  };

  for (const appr of pendingApprovals) {
    const key = `approval:${appr.approvalId}`;
    if (seenKeys.has(key)) continue;
    const prov = resolveProvenance(appr.sessionId, appr.botId, undefined, appr.sessionTitle);
    if (!prov) continue;
    seenKeys.add(key);
    if (isExcludedInlineDirect("approval", key, prov)) continue;
    items.push({
      key,
      kind: "approval",
      label: appr.toolName || "L2 审批",
      createdAt: appr.createdAt,
      provenance: prov,
      approval: appr,
    });
  }

  for (const tk of pendingTakeovers) {
    if (tk.status && tk.status !== "waiting_human" && tk.status !== "in_progress") continue;
    const key = `takeover:${tk.id}`;
    if (seenKeys.has(key)) continue;
    const prov = resolveProvenance(tk.sessionId, tk.botId, tk.botName, tk.sessionTitle);
    if (!prov) continue;
    seenKeys.add(key);
    if (isExcludedInlineDirect("takeover", key, prov)) continue;
    items.push({
      key,
      kind: "takeover",
      label: tk.profileId || "浏览器接管",
      createdAt: tk.createdAt,
      provenance: prov,
      takeover: tk,
    });
  }

  for (const dec of pendingDecisions) {
    if (dec.status && dec.status !== "pending") continue;
    const key = `decision:${dec.id}`;
    if (seenKeys.has(key)) continue;
    const prov = resolveProvenance(dec.sessionId, dec.botId, dec.botName, dec.sessionTitle);
    if (!prov) continue;
    seenKeys.add(key);
    if (isExcludedInlineDirect("decision", key, prov)) continue;
    items.push({
      key,
      kind: "decision",
      label: dec.title || "待你决策",
      createdAt: dec.createdAt,
      provenance: prov,
      decision: dec,
    });
  }

  for (const draft of pendingDrafts) {
    if (draft.status && draft.status !== "proposed") continue;
    const key = `draft:${draft.id}`;
    if (seenKeys.has(key)) continue;
    const draftSessionId =
      draft.sourceSession?.trim() || (draft as { sessionId?: string }).sessionId?.trim();
    const prov = resolveProvenance(
      draftSessionId,
      draft.sourceBotId,
      draft.sourceBotName || draft.sourceBotSlug,
      null,
    );
    if (!prov) continue;
    seenKeys.add(key);
    items.push({
      key,
      kind: "draft",
      label: draft.title || "知识提案",
      createdAt: draft.createdAt,
      provenance: prov,
      draft,
    });
  }

  items.sort(
    (a, b) =>
      KIND_PRIORITY[a.kind] - KIND_PRIORITY[b.kind] ||
      Number(a.provenance.isChildSession) - Number(b.provenance.isChildSession) ||
      a.createdAt - b.createdAt,
  );

  return items;
}

function toTurnApprovalItem(appr: PendingApprovalRecord): TurnApprovalItem {
  return {
    approvalId: appr.approvalId,
    toolName: appr.toolName,
    summary: appr.summary,
    ...(appr.commandPreview ? { commandPreview: appr.commandPreview } : {}),
    ...(appr.matchedRule ? { matchedRule: appr.matchedRule } : {}),
    ...(appr.matchedSnippet ? { matchedSnippet: appr.matchedSnippet } : {}),
    ...(appr.denyAllowSession !== undefined ? { denyAllowSession: appr.denyAllowSession } : {}),
    level: appr.level || "L2",
    createdAt: appr.createdAt,
  };
}

function toTurnTakeoverItem(tk: BrowserTakeoverRecord): TurnTakeoverItem {
  return {
    takeoverId: tk.id,
    nodeId: tk.nodeId,
    profileId: tk.profileId,
    ...(tk.leaseId ? { leaseId: tk.leaseId } : {}),
    ...(tk.tabLabel ? { tabLabel: tk.tabLabel } : {}),
    origin: tk.origin,
    status: tk.status,
    reason: tk.reason,
    ...(tk.hintUrl ? { hintUrl: tk.hintUrl } : {}),
    ...(tk.checkUrl ? { checkUrl: tk.checkUrl } : {}),
    ...(tk.loginUrlPattern ? { loginUrlPattern: tk.loginUrlPattern } : {}),
    ...(tk.screenshotArtifactId ? { screenshotArtifactId: tk.screenshotArtifactId } : {}),
    ...(tk.screenshotUrl ? { screenshotUrl: tk.screenshotUrl } : {}),
    ...(tk.handoffKind ? { handoffKind: tk.handoffKind } : {}),
    ...(tk.launchMode ? { launchMode: tk.launchMode } : {}),
    ...(tk.autoResumeOnClear !== undefined ? { autoResumeOnClear: tk.autoResumeOnClear } : {}),
    createdAt: tk.createdAt,
  };
}

export interface DockResolveApprovalArgs {
  hubUrl: string;
  approvalId: string;
  sessionId: string;
  decision: ApprovalDecision;
  onResolveApproval?: (
    approvalId: string,
    sessionId: string,
    decision: ApprovalDecision,
  ) => void | Promise<void>;
  onRefresh?: () => void;
}

export async function dispatchDockResolveApproval({
  hubUrl,
  approvalId,
  sessionId,
  decision,
  onResolveApproval,
  onRefresh,
}: DockResolveApprovalArgs): Promise<void> {
  if (onResolveApproval) {
    await onResolveApproval(approvalId, sessionId, decision);
    return;
  }
  try {
    await hubFetch(hubUrl, `/api/v1/approvals/${encodeURIComponent(approvalId)}/resolve`, {
      method: "POST",
      body: JSON.stringify({
        sessionId,
        decision,
        resolvedBy: "owner-cockpit-dock",
      }),
    });
    toast.success(
      decision === "reject"
        ? "已拒绝该操作"
        : decision === "allow_session"
          ? "已批准（本会话生效）"
          : "已批准（仅本次）",
    );
    onRefresh?.();
  } catch (err) {
    const isSessionMissing =
      (err instanceof HubApiError && (err.status === 404 || err.code === "SESSION_NOT_FOUND")) ||
      (err instanceof Error && /SESSION_NOT_FOUND|Unknown session|\b404\b/i.test(err.message));
    if (isSessionMissing) {
      toast.info("该会话已删除，已自动刷新待处理列表");
      onRefresh?.();
    } else {
      toast.error(err instanceof Error ? err.message : "审批处理失败");
    }
  }
}

export async function dispatchDockAnswerDecision(args: {
  hubUrl: string;
  decisionId: string;
  payload: { selectedOptionIds?: string[]; customText?: string; skipGrantBundle?: boolean };
  onAnswerDecision?: (
    decisionId: string,
    payload: { selectedOptionIds?: string[]; customText?: string; skipGrantBundle?: boolean },
  ) => void | Promise<void>;
  onRefresh?: () => void;
}): Promise<void> {
  if (args.onAnswerDecision) {
    await args.onAnswerDecision(args.decisionId, args.payload);
    return;
  }
  try {
    const res = await answerDecision(args.hubUrl, args.decisionId, {
      ...args.payload,
      answeredBy: "owner-cockpit-dock",
    });
    toast.success(res.resumed ? "已提交决策，Bot 正在恢复执行" : "已提交决策");
    args.onRefresh?.();
  } catch (err) {
    toast.error(err instanceof Error ? err.message : "提交决策失败");
  }
}

export async function dispatchDockDismissDecision(args: {
  hubUrl: string;
  decisionId: string;
  onDismissDecision?: (decisionId: string) => void | Promise<void>;
  onRefresh?: () => void;
}): Promise<void> {
  if (args.onDismissDecision) {
    await args.onDismissDecision(args.decisionId);
    return;
  }
  try {
    await dismissDecision(args.hubUrl, args.decisionId, { dismissedBy: "owner-cockpit-dock" });
    toast.info("已忽略此决策卡片");
    args.onRefresh?.();
  } catch (err) {
    toast.error(err instanceof Error ? err.message : "忽略决策失败");
  }
}

export async function dispatchDockCancelTakeover(args: {
  hubUrl: string;
  takeoverId: string;
  onCancelTakeover?: (takeoverId: string) => void | Promise<void>;
  onRefresh?: () => void;
}): Promise<void> {
  if (args.onCancelTakeover) {
    await args.onCancelTakeover(args.takeoverId);
    return;
  }
  try {
    await cancelBrowserTakeover(args.hubUrl, args.takeoverId, {
      reason: "cockpit_dock_cancelled",
    });
    toast.info("已取消浏览器人工接管请求");
    args.onRefresh?.();
  } catch (err) {
    toast.error(err instanceof Error ? err.message : "取消接管失败");
  }
}

export async function dispatchDockReviewDraft(args: {
  hubUrl: string;
  draftId: string;
  approve: boolean;
  scope?: "bot" | "global";
  onReviewDraft?: (
    draftId: string,
    approve: boolean,
    scope?: "bot" | "global",
  ) => void | Promise<void>;
  onRefresh?: () => void;
}): Promise<void> {
  if (args.onReviewDraft) {
    await args.onReviewDraft(args.draftId, args.approve, args.scope);
    return;
  }
  try {
    const res = await hubFetch<DraftReviewResponse>(
      args.hubUrl,
      `/api/v1/drafts/${encodeURIComponent(args.draftId)}/review`,
      {
        method: "POST",
        body: JSON.stringify({ approve: args.approve, ...(args.scope ? { scope: args.scope } : {}) }),
      },
    );
    const feedback = formatDraftReviewFeedback({
      approve: args.approve,
      requestedScope: args.scope,
      res,
    });
    if (feedback.variant === "warning") {
      toast.warning(feedback.message);
    } else {
      toast.success(feedback.message);
    }
    args.onRefresh?.();
  } catch (err) {
    toast.error(err instanceof Error ? err.message : "审核知识提案失败");
  }
}

/**
 * HARD SECURITY INVARIANT:
 * Filters pending dock items to ONLY cacheable approvals eligible for 1-click batch approval.
 * Strictly excludes ALL non-cacheable Hub redline approvals (`denyAllowSession === true`),
 * which MUST ALWAYS require individual explicit confirmation.
 */
export function filterBatchApprovableSoftL2(
  items: readonly SessionDockItem[],
): Array<Extract<SessionDockItem, { kind: "approval" }>> {
  return items.filter(
    (item): item is Extract<SessionDockItem, { kind: "approval" }> =>
      item.kind === "approval" && item.approval.denyAllowSession !== true,
  );
}

export type CommanderHitlShortcutAction =
  | { kind: "approve_once" }
  | { kind: "approve_session" }
  | { kind: "blocked_hard_l2_always" }
  | { kind: "reject" }
  | { kind: "select_option"; optionIndex: number }
  | { kind: "cycle_prev" }
  | { kind: "cycle_next" };

/**
 * Pure classifier for Commander HITL keyboard triage shortcuts (`Y`, `A`, `N`, `1`-`9`, `[`, `]`).
 * Strictly ignores events when typing in editable controls, holding modifier keys, composing IME,
 * or while a modal dialog is open. Enforces Hard L2 safety by NEVER returning `approve_session`
 * for Hard L2 approvals.
 */
export function classifyCommanderHitlShortcut(
  e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "isComposing" | "keyCode">,
  ctx: {
    activeItem: SessionDockItem | null;
    totalItems: number;
    isEditableTarget: boolean;
    hasModalOpen?: boolean;
  },
): CommanderHitlShortcutAction | null {
  if (!ctx.activeItem || ctx.isEditableTarget || ctx.hasModalOpen) return null;
  if (e.isComposing || e.keyCode === 229) return null;
  if (e.metaKey || e.ctrlKey || e.altKey) return null;

  const key = e.key;
  if (key === "[" && ctx.totalItems > 1) return { kind: "cycle_prev" };
  if (key === "]" && ctx.totalItems > 1) return { kind: "cycle_next" };

  const lower = key.toLowerCase();
  if (ctx.activeItem.kind === "approval") {
    if (lower === "y") return { kind: "approve_once" };
    if (lower === "n") return { kind: "reject" };
    if (lower === "a") {
      const isNonCacheable = ctx.activeItem.approval.denyAllowSession === true;
      return isNonCacheable ? { kind: "blocked_hard_l2_always" } : { kind: "approve_session" };
    }
  }

  if (ctx.activeItem.kind === "decision" && /^[1-9]$/.test(key)) {
    const optionIndex = Number(key) - 1;
    if (optionIndex >= 0 && optionIndex < ctx.activeItem.decision.options.length) {
      return { kind: "select_option", optionIndex };
    }
  }

  return null;
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as HTMLElement;
  const tag = el.tagName?.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
  if (el.isContentEditable) return true;
  if (typeof el.closest === "function" && el.closest('[contenteditable="true"]')) return true;
  return false;
}

export interface SessionActionDockProps {
  hubUrl: string;
  theme?: "light" | "dark";
  session: SessionSummary;
  activeStreamSessionId?: string;
  rolloverSegments?: readonly Pick<SessionSummary, "id">[];
  rolloverChainIds?: readonly string[];
  childSessions?: readonly SessionSummary[];
  allSessions?: readonly SessionSummary[];
  bots?: readonly BotSummary[];
  nodes?: readonly NodeSummary[];
  pendingApprovals?: readonly PendingApprovalRecord[];
  pendingDecisions?: readonly DecisionRequestRecord[];
  pendingTakeovers?: readonly BrowserTakeoverRecord[];
  pendingDrafts?: readonly SkillDraftRecord[];
  /**
   * Keys (`approval:<id>`, `decision:<id>`, `takeover:<id>`) already rendered inline in
   * `TurnBlock` for the active conversation stream. Direct items in this set are never
   * duplicated as full cards inside the dock.
   */
  excludeInlineKeys?: ReadonlySet<string>;
  /**
   * When true (e.g. user scrolled up away from the bottom of the stream) and there are
   * pending direct inline cards excluded from the dock, render a compact 1-line jump bar
   * instead of returning `null`.
   */
  showInlineJumpBar?: boolean;
  /** Callback invoked when clicking the compact 1-line jump bar to scroll to the inline card. */
  onJumpToInlineCard?: (item: SessionDockItem) => void;
  defaultCollapsed?: boolean;
  initialActiveKey?: string | null;
  onInspectChildSession?: (childSessionId: string, focusBotId?: string) => void;
  isFocusedPane?: boolean;
  onOpenSession?: (sessionId: string) => void;
  onOpenBrowserTakeover?: (params: BrowserTakeoverRouteParams) => void;
  onResolveApproval?: (
    approvalId: string,
    sessionId: string,
    decision: ApprovalDecision,
  ) => void | Promise<void>;
  onAnswerDecision?: (
    decisionId: string,
    payload: { selectedOptionIds?: string[]; customText?: string; skipGrantBundle?: boolean },
  ) => void | Promise<void>;
  onDismissDecision?: (decisionId: string) => void | Promise<void>;
  onCancelTakeover?: (takeoverId: string) => void | Promise<void>;
  onReviewDraft?: (
    draftId: string,
    approve: boolean,
    scope?: "bot" | "global",
  ) => void | Promise<void>;
  onRefresh?: () => void;
}

/**
 * Sticky collapsible Action Dock pinned directly above the bottom composer inside ConversationStage.
 * Surfaces pending Decisions, 4-tier L2 Approvals, Browser Takeovers, and Knowledge Drafts for the
 * current session, its rollover chain, and delegated child sessions so the owner can resolve them in place.
 */
export const SessionActionDock = memo(function SessionActionDock({
  hubUrl,
  theme = "light",
  session,
  activeStreamSessionId,
  rolloverSegments,
  rolloverChainIds,
  childSessions = [],
  allSessions = [],
  bots = [],
  nodes = [],
  pendingApprovals = [],
  pendingDecisions = [],
  pendingTakeovers = [],
  pendingDrafts = [],
  excludeInlineKeys,
  showInlineJumpBar = false,
  onJumpToInlineCard,
  defaultCollapsed = false,
  initialActiveKey = null,
  onInspectChildSession,
  isFocusedPane = true,
  onOpenSession,
  onOpenBrowserTakeover,
  onResolveApproval,
  onAnswerDecision,
  onDismissDecision,
  onCancelTakeover,
  onReviewDraft,
  onRefresh,
}: SessionActionDockProps) {
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [activeKey, setActiveKey] = useState<string | null>(initialActiveKey);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [batchApproving, setBatchApproving] = useState(false);
  const [capturePrefill, setCapturePrefill] = useState<QuickKnowledgeCapturePrefill | null>(null);

  const { items, inlinePendingItems } = useMemo(() => {
    const allCollected = collectSessionDockItems({
      session,
      activeStreamSessionId,
      rolloverSegments,
      rolloverChainIds,
      childSessions,
      allSessions,
      bots,
      pendingApprovals,
      pendingDecisions,
      pendingTakeovers,
      pendingDrafts,
    });
    if (!excludeInlineKeys || excludeInlineKeys.size === 0) {
      return { items: allCollected, inlinePendingItems: [] as SessionDockItem[] };
    }
    const dockOnly: SessionDockItem[] = [];
    const inlineOnly: SessionDockItem[] = [];
    for (const item of allCollected) {
      if (
        !item.provenance.isChildSession &&
        item.kind !== "draft" &&
        excludeInlineKeys.has(item.key)
      ) {
        inlineOnly.push(item);
      } else {
        dockOnly.push(item);
      }
    }
    return { items: dockOnly, inlinePendingItems: inlineOnly };
  }, [
    session,
    activeStreamSessionId,
    rolloverSegments,
    rolloverChainIds,
    childSessions,
    allSessions,
    bots,
    pendingApprovals,
    pendingDecisions,
    pendingTakeovers,
    pendingDrafts,
    excludeInlineKeys,
  ]);

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const allActionableItems = useMemo(
    () => (items.length > 0 ? items : inlinePendingItems),
    [items, inlinePendingItems],
  );
  const batchableSoftL2Items = useMemo(
    () => filterBatchApprovableSoftL2(items),
    [items],
  );
  const hardL2DockCount = useMemo(
    () =>
      items.filter(
        (i) => i.kind === "approval" && i.approval.denyAllowSession === true,
      ).length,
    [items],
  );

  useEffect(() => {
    if (items.length === 0) {
      setActiveKey(null);
      return;
    }
    if (!activeKey || !items.some((item) => item.key === activeKey)) {
      setActiveKey(items[0]!.key);
    }
  }, [items, activeKey]);

  const handleResolveApproval = useCallback(
    async (
      itemKey: string,
      approvalId: string,
      targetSessionId: string,
      decision: ApprovalDecision,
      approvalRecord?: PendingApprovalRecord,
    ) => {
      setBusyKey(itemKey);
      try {
        await dispatchDockResolveApproval({
          hubUrl,
          approvalId,
          sessionId: targetSessionId,
          decision,
          onResolveApproval,
          onRefresh,
        });
        if (decision === "reject" && approvalRecord) {
          const prefill = buildQuickCapturePrefillFromApproval(approvalRecord, {
            rejected: true,
            projectId: session.projectId,
          });
          toast.info("可将此次拒绝沉淀为永久记忆或硬红线", {
            action: {
              label: "沉淀规则 / 记忆",
              onClick: () => setCapturePrefill(prefill),
            },
          });
        }
      } finally {
        setBusyKey(null);
      }
    },
    [hubUrl, onResolveApproval, onRefresh, session.projectId],
  );

  const handleBatchApproveSoftL2 = useCallback(async () => {
    const safeSoftItems = filterBatchApprovableSoftL2(items);
    if (safeSoftItems.length < 2 || batchApproving) return;
    setBatchApproving(true);
    let approvedCount = 0;
    try {
      for (const item of safeSoftItems) {
        // Double-check non-cacheable redline security invariant right before each dispatch
        if (item.approval.denyAllowSession === true) {
          continue;
        }
        await dispatchDockResolveApproval({
          hubUrl,
          approvalId: item.approval.approvalId,
          sessionId: item.approval.sessionId,
          decision: "allow_once",
          onResolveApproval,
          onRefresh: undefined,
        });
        approvedCount += 1;
      }
      if (approvedCount > 0) {
        toast.success(`已批量批准 ${approvedCount} 项常规审批（Soft L2）`);
        onRefresh?.();
      }
    } finally {
      setBatchApproving(false);
    }
  }, [batchApproving, hubUrl, items, onRefresh, onResolveApproval]);

  const handleAnswerDecision = useCallback(
    async (
      itemKey: string,
      decisionId: string,
      payload: { selectedOptionIds?: string[]; customText?: string; skipGrantBundle?: boolean },
    ) => {
      setBusyKey(itemKey);
      try {
        await dispatchDockAnswerDecision({
          hubUrl,
          decisionId,
          payload,
          onAnswerDecision,
          onRefresh,
        });
      } finally {
        setBusyKey(null);
      }
    },
    [hubUrl, onAnswerDecision, onRefresh],
  );

  const commanderStateRef = useRef({
    allActionableItems,
    activeKey,
    busyKey,
    batchApproving,
    collapsed,
    items,
  });
  commanderStateRef.current = {
    allActionableItems,
    activeKey,
    busyKey,
    batchApproving,
    collapsed,
    items,
  };

  // Commander Keyboard Triage Shortcuts: Y (Approve Once), A (Approve Session Soft L2 only), N (Deny), 1-9 (Decision option), [ / ] (Cycle items)
  useEffect(() => {
    if (typeof window === "undefined" || !isFocusedPane || allActionableItems.length === 0) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      const state = commanderStateRef.current;
      if (state.busyKey !== null || state.batchApproving) return;
      const list = state.allActionableItems;
      if (list.length === 0) return;
      const currentIdx = Math.max(
        0,
        list.findIndex((item) => item.key === state.activeKey),
      );
      const targetItem = list[currentIdx] ?? list[0] ?? null;
      const hasModalOpen = Boolean(
        typeof document !== "undefined" &&
          document.querySelector(
            '[role="dialog"][aria-modal="true"], [role="alertdialog"][data-state="open"]',
          ),
      );
      const action = classifyCommanderHitlShortcut(e, {
        activeItem: targetItem,
        totalItems: list.length,
        isEditableTarget: isEditableKeyboardTarget(e.target),
        hasModalOpen,
      });
      if (!action || !targetItem) return;

      e.preventDefault();
      if (action.kind === "cycle_prev") {
        const nextIdx = (currentIdx - 1 + list.length) % list.length;
        setActiveKey(list[nextIdx]!.key);
        return;
      }
      if (action.kind === "cycle_next") {
        const nextIdx = (currentIdx + 1) % list.length;
        setActiveKey(list[nextIdx]!.key);
        return;
      }
      if (targetItem.kind === "approval") {
        if (action.kind === "blocked_hard_l2_always") {
          toast.warning("高危必审操作不可批量/会话授权，请核对后按 Y 单次确认或 N 拒绝");
          return;
        }
        if (action.kind === "approve_once") {
          void handleResolveApproval(
            targetItem.key,
            targetItem.approval.approvalId,
            targetItem.approval.sessionId,
            "allow_once",
            targetItem.approval,
          );
          return;
        }
        if (action.kind === "approve_session") {
          void handleResolveApproval(
            targetItem.key,
            targetItem.approval.approvalId,
            targetItem.approval.sessionId,
            "allow_session",
            targetItem.approval,
          );
          return;
        }
        if (action.kind === "reject") {
          void handleResolveApproval(
            targetItem.key,
            targetItem.approval.approvalId,
            targetItem.approval.sessionId,
            "reject",
            targetItem.approval,
          );
          return;
        }
      }
      if (targetItem.kind === "decision" && action.kind === "select_option") {
        const chosenOpt = targetItem.decision.options[action.optionIndex];
        if (!chosenOpt) return;
        void handleAnswerDecision(targetItem.key, targetItem.decision.id, {
          selectedOptionIds: [chosenOpt.id],
        });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isFocusedPane, allActionableItems.length, handleResolveApproval, handleAnswerDecision]);

  if (items.length === 0) {
    if (showInlineJumpBar && inlinePendingItems.length > 0) {
      const targetItem = inlinePendingItems[0]!;
      const hasUrgentInline = inlinePendingItems.some(
        (i) => i.kind === "approval" || i.kind === "takeover",
      );
      const distinctKinds = new Set(inlinePendingItems.map((i) => i.kind));
      const jumpLabel =
        distinctKinds.size === 1
          ? targetItem.kind === "approval"
            ? "跳转至审批卡"
            : targetItem.kind === "decision"
              ? "跳转至决策卡"
              : "跳转至接管卡"
          : "跳转至待处理卡片";
      const jumpAccent = hasUrgentInline ? "var(--status-warn)" : "var(--accent-primary)";
      const jumpTint = hasUrgentInline
        ? "color-mix(in srgb, var(--status-warn-bg) 75%, var(--bg-subtle))"
        : "color-mix(in srgb, var(--accent-soft) 72%, var(--bg-subtle))";

      return (
        <>
          <SessionSwarmRoomBanner
            hubUrl={hubUrl}
            sessionId={session.id}
            onOpenRoom={dispatchOpenCollabRoom}
          />
          <section
            data-testid="session-action-dock-jump-bar"
            data-inline-pending-count={inlinePendingItems.length}
            aria-label="跳转至会话内待处理卡片"
            style={{
              flexShrink: 0,
              borderTop: `1px solid ${jumpAccent}`,
              borderBottom: "1px solid var(--border-hairline)",
              background: jumpTint,
              padding: "4px 14px",
              minHeight: 30,
              display: "flex",
              alignItems: "center",
            }}
          >
            <div
              style={{
                maxWidth: 780,
                width: "100%",
                margin: "0 auto",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              <span
                className={`ui-badge ${hasUrgentInline ? "ui-badge-warn" : "ui-badge-accent"}`}
                data-testid="action-dock-jump-badge"
                style={{ fontWeight: 650 }}
              >
                {hasUrgentInline ? <ShieldAlert size={11} /> : <HelpCircle size={11} />}
                <span>待你处理 ({inlinePendingItems.length})</span>
              </span>
              <button
                type="button"
                data-testid="action-dock-jump-btn"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                onClick={() => onJumpToInlineCard?.(targetItem)}
                style={{
                  height: 22,
                  padding: "0 8px",
                  fontSize: 11.5,
                  fontWeight: 600,
                  color: jumpAccent,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                }}
              >
                <span>{jumpLabel}</span>
                <ArrowDown size={12} />
              </button>
            </div>
          </section>
          <QuickKnowledgeCaptureModal
            open={Boolean(capturePrefill)}
            hubUrl={hubUrl}
            prefill={capturePrefill}
            bots={bots}
            onClose={() => setCapturePrefill(null)}
            onSaved={() => onRefresh?.()}
          />
        </>
      );
    }
    return (
      <>
        <SessionSwarmRoomBanner
          hubUrl={hubUrl}
          sessionId={session.id}
          onOpenRoom={dispatchOpenCollabRoom}
        />
        {capturePrefill ? (
          <QuickKnowledgeCaptureModal
            open={true}
            hubUrl={hubUrl}
            prefill={capturePrefill}
            bots={bots}
            onClose={() => setCapturePrefill(null)}
            onSaved={() => onRefresh?.()}
          />
        ) : null}
      </>
    );
  }

  const activeItem = items.find((item) => item.key === activeKey) ?? items[0]!;
  const childItemCount = items.filter((item) => item.provenance.isChildSession).length;

  const countByKind = {
    approval: items.filter((i) => i.kind === "approval").length,
    takeover: items.filter((i) => i.kind === "takeover").length,
    decision: items.filter((i) => i.kind === "decision").length,
    draft: items.filter((i) => i.kind === "draft").length,
  };
  const summaryParts: string[] = [];
  if (countByKind.decision > 0) summaryParts.push(`${countByKind.decision} 决策`);
  if (countByKind.approval > 0) summaryParts.push(`${countByKind.approval} 审批`);
  if (countByKind.takeover > 0) summaryParts.push(`${countByKind.takeover} 接管`);
  if (countByKind.draft > 0) summaryParts.push(`${countByKind.draft} 提案`);
  const summaryText = summaryParts.join(" · ");

  const hasUrgentWarn = countByKind.approval > 0 || countByKind.takeover > 0;
  const accentColor = hasUrgentWarn ? "var(--status-warn)" : "var(--accent-primary)";
  const headerTint = hasUrgentWarn
    ? "color-mix(in srgb, var(--status-warn-bg) 75%, var(--bg-subtle))"
    : "color-mix(in srgb, var(--accent-soft) 72%, var(--bg-subtle))";

  async function handleDismissDecision(itemKey: string, decisionId: string) {
    setBusyKey(itemKey);
    try {
      await dispatchDockDismissDecision({
        hubUrl,
        decisionId,
        onDismissDecision,
        onRefresh,
      });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleCancelTakeover(itemKey: string, takeoverId: string) {
    setBusyKey(itemKey);
    try {
      await dispatchDockCancelTakeover({
        hubUrl,
        takeoverId,
        onCancelTakeover,
        onRefresh,
      });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleReviewDraft(
    itemKey: string,
    draftId: string,
    approve: boolean,
    scope?: "bot" | "global",
  ) {
    setBusyKey(itemKey);
    try {
      await dispatchDockReviewDraft({
        hubUrl,
        draftId,
        approve,
        scope,
        onReviewDraft,
        onRefresh,
      });
    } finally {
      setBusyKey(null);
    }
  }

  const renderItemKindIcon = (kind: SessionDockItem["kind"], size = 12) => {
    if (kind === "approval") return <ShieldAlert size={size} style={{ flexShrink: 0 }} />;
    if (kind === "takeover") return <Globe size={size} style={{ flexShrink: 0 }} />;
    if (kind === "decision") return <HelpCircle size={size} style={{ flexShrink: 0 }} />;
    return <Sparkles size={size} style={{ flexShrink: 0 }} />;
  };

  return (
    <>
    <SessionSwarmRoomBanner
      hubUrl={hubUrl}
      sessionId={session.id}
      onOpenRoom={dispatchOpenCollabRoom}
    />
    <section
      data-testid="session-action-dock"
      data-item-count={items.length}
      data-collapsed={collapsed ? "true" : "false"}
      aria-label="会话待你处理操作坞"
      style={{
        flexShrink: 0,
        borderTop: `1px solid ${accentColor}`,
        borderBottom: "1px solid var(--border-hairline)",
        background: "var(--bg-surface)",
        boxShadow: "0 -2px 10px rgba(15, 23, 42, 0.04)",
      }}
    >
      {/* Compact Header Bar */}
      <div
        style={{
          background: headerTint,
          padding: "5px 14px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          minHeight: 34,
        }}
      >
        <div
          style={{
            maxWidth: 780,
            width: "100%",
            margin: "0 auto",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            minWidth: 0,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0, flexWrap: "wrap" }}>
            <span
              className={`ui-badge ${hasUrgentWarn ? "ui-badge-warn" : "ui-badge-accent"}`}
              data-testid="action-dock-count-badge"
              style={{ fontWeight: 650 }}
            >
              {hasUrgentWarn ? <ShieldAlert size={11} /> : <HelpCircle size={11} />}
              <span>待你处理 ({items.length})</span>
            </span>
            {summaryText && (
              <span
                data-testid="action-dock-summary"
                style={{ fontSize: 11.5, color: "var(--text-secondary)", fontWeight: 500 }}
              >
                {summaryText}
              </span>
            )}
            {childItemCount > 0 && (
              <span
                className="ui-badge ui-badge-delegation"
                data-testid="action-dock-child-summary-badge"
                style={{ fontSize: 10.5 }}
              >
                含 {childItemCount} 项子会话待处理
              </span>
            )}
          </div>

          <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
            {batchableSoftL2Items.length >= 2 && (
              <button
                type="button"
                data-testid="action-dock-batch-approve-soft-l2-btn"
                className="ui-btn ui-btn-primary ui-btn-xs"
                disabled={batchApproving || busyKey !== null}
                title={
                  hardL2DockCount > 0
                    ? `一键批准 ${batchableSoftL2Items.length} 项常规审批（已自动排除 ${hardL2DockCount} 项高危必审）`
                    : `一键批准全部 ${batchableSoftL2Items.length} 项常规审批（Soft L2）`
                }
                onClick={() => void handleBatchApproveSoftL2()}
                style={{ height: 22, padding: "0 8px", fontSize: 11 }}
              >
                <CheckCheck size={12} />
                <span>
                  {batchApproving
                    ? "批量批准中..."
                    : `一键批准 ${batchableSoftL2Items.length} 项常规审批`}
                  {hardL2DockCount > 0 ? `（不含 ${hardL2DockCount} 项高危）` : ""}
                </span>
              </button>
            )}
            <span
              className="mono"
              data-testid="action-dock-commander-hint"
              title="Commander 键盘速审：Y 单次允许 / A 会话允许(仅常规) / N 拒绝 / 1-9 决策选项 / [ ] 切换"
              style={{
                fontSize: 10,
                color: "var(--text-muted)",
                display: "inline-flex",
                alignItems: "center",
                gap: 3,
              }}
            >
              <kbd className="nous-hitl-kbd">Y</kbd>
              <kbd className="nous-hitl-kbd">N</kbd>
              {items.length > 1 && <kbd className="nous-hitl-kbd">[ ]</kbd>}
            </span>
            <button
              type="button"
              data-testid="action-dock-toggle-btn"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              aria-expanded={!collapsed}
              onClick={() => setCollapsed((v) => !v)}
              style={{ height: 22, padding: "0 7px", fontSize: 11.5, flexShrink: 0 }}
            >
              <span>{collapsed ? "展开处理" : "收起"}</span>
              {collapsed ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            </button>
          </div>
        </div>
      </div>

      {/* Expandable Dock Content */}
      {!collapsed && (
        <div
          style={{
            maxWidth: 780,
            margin: "0 auto",
            padding: "8px 14px 10px",
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          {/* Stacked Pill Switcher when multiple pending items exist */}
          {items.length > 1 && (
            <div
              data-testid="action-dock-switcher"
              role="tablist"
              aria-label="切换待处理事项"
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                overflowX: "auto",
                paddingBottom: 2,
              }}
            >
              {items.map((item, idx) => {
                const isSelected = item.key === activeItem.key;
                const isWarnKind = item.kind === "approval" || item.kind === "takeover";
                return (
                  <button
                    key={item.key}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    data-testid="action-dock-pill"
                    data-dock-item-key={item.key}
                    data-active={isSelected ? "true" : "false"}
                    onClick={() => setActiveKey(item.key)}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 5,
                      padding: "4px 9px",
                      borderRadius: 999,
                      border: `1px solid ${
                        isSelected
                          ? isWarnKind
                            ? "var(--status-warn)"
                            : "var(--accent-primary)"
                          : "var(--border-hairline)"
                      }`,
                      background: isSelected
                        ? isWarnKind
                          ? "var(--status-warn-bg)"
                          : "var(--accent-soft)"
                        : "var(--bg-subtle)",
                      color: isSelected
                        ? isWarnKind
                          ? "var(--status-warn)"
                          : "var(--accent-primary)"
                        : "var(--text-secondary)",
                      fontSize: 11.5,
                      fontWeight: isSelected ? 650 : 500,
                      cursor: "pointer",
                      whiteSpace: "nowrap",
                      flexShrink: 0,
                      maxWidth: 240,
                    }}
                    title={
                      item.provenance.isChildSession
                        ? `来自委派子会话 · ${item.provenance.botName} · ${item.label}`
                        : item.label
                    }
                  >
                    <span className="mono" style={{ opacity: 0.72, fontSize: 10.5 }}>
                      {idx + 1}
                    </span>
                    {renderItemKindIcon(item.kind, 11)}
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                      {item.label}
                    </span>
                    {item.provenance.isChildSession && (
                      <span
                        className="ui-badge ui-badge-delegation"
                        style={{ padding: "0 4px", fontSize: 9.5, lineHeight: "14px" }}
                      >
                        {item.provenance.botName}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}

          {/* Active Card Viewport (bounded so it never overwhelms conversation viewport) */}
          <div
            data-testid="action-dock-active-panel"
            style={{
              maxHeight: "42vh",
              overflowY: "auto",
              display: "flex",
              flexDirection: "column",
              gap: 6,
            }}
          >
            {/* Child-Session Provenance Banner */}
            {activeItem.provenance.isChildSession && (
              <div
                data-testid="action-dock-child-banner"
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  flexWrap: "wrap",
                  padding: "6px 10px",
                  borderRadius: "var(--radius-sm)",
                  background: "color-mix(in srgb, #8b5cf6 10%, var(--bg-subtle))",
                  border: "1px solid color-mix(in srgb, #8b5cf6 28%, var(--border-hairline))",
                  fontSize: 12,
                }}
              >
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    minWidth: 0,
                    flexWrap: "wrap",
                  }}
                >
                  <span className="ui-badge ui-badge-delegation" style={{ fontWeight: 600 }}>
                    <Bot size={11} />
                    <span>来自委派子会话 · {activeItem.provenance.botName}</span>
                  </span>
                  {activeItem.provenance.sessionTitle && (
                    <span
                      style={{
                        color: "var(--text-secondary)",
                        fontSize: 11.5,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        maxWidth: 260,
                      }}
                    >
                      {activeItem.provenance.sessionTitle}
                    </span>
                  )}
                  <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                    可在此直接处理，无需切走当前会话
                  </span>
                </span>

                {(onInspectChildSession || onOpenSession) && (
                  <button
                    type="button"
                    data-testid="action-dock-inspect-child-btn"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    style={{ height: 22, padding: "0 7px", fontSize: 11 }}
                    onClick={() => {
                      if (onInspectChildSession) {
                        onInspectChildSession(
                          activeItem.provenance.sessionId,
                          activeItem.provenance.botId,
                        );
                      } else if (onOpenSession) {
                        onOpenSession(activeItem.provenance.sessionId);
                      }
                    }}
                  >
                    <span>查看子会话</span>
                    <ArrowUpRight size={11} />
                  </button>
                )}
              </div>
            )}

            {/* Render Active Card */}
            {activeItem.kind === "decision" && (
              <DecisionCard
                key={activeItem.key}
                theme={theme}
                busy={busyKey === activeItem.key}
                decision={{
                  id: activeItem.decision.id,
                  sessionId: activeItem.decision.sessionId,
                  botLabel: activeItem.provenance.isChildSession
                    ? activeItem.provenance.botName
                    : undefined,
                  title: activeItem.decision.title,
                  contextMd: activeItem.decision.contextMd,
                  question: activeItem.decision.question,
                  options: activeItem.decision.options,
                  multiSelect: activeItem.decision.multiSelect,
                  allowCustomText: activeItem.decision.allowCustomText,
                  status: activeItem.decision.status,
                  selectedOptionIds: activeItem.decision.selectedOptionIds,
                  customText: activeItem.decision.customText,
                  answeredBy: activeItem.decision.answeredBy,
                  createdAt: activeItem.decision.createdAt,
                  answeredAt: activeItem.decision.answeredAt,
                }}
                onAnswer={(id, payload) => void handleAnswerDecision(activeItem.key, id, payload)}
                onDismiss={(id) => void handleDismissDecision(activeItem.key, id)}
              />
            )}

            {activeItem.kind === "approval" && (
              <StructuredApprovalCard
                key={activeItem.key}
                approval={toTurnApprovalItem(activeItem.approval)}
                isCancelled={false}
                onResolve={(id, decision) =>
                  void handleResolveApproval(
                    activeItem.key,
                    id,
                    activeItem.approval.sessionId,
                    decision,
                    activeItem.approval,
                  )
                }
                onQuickCapture={(_appr, opts) =>
                  setCapturePrefill(
                    buildQuickCapturePrefillFromApproval(activeItem.approval, {
                      rejected: opts?.rejected,
                      projectId: session.projectId,
                    }),
                  )
                }
              />
            )}

            {activeItem.kind === "takeover" && (
              <BrowserTakeoverCard
                key={activeItem.key}
                hubUrl={hubUrl}
                takeover={toTurnTakeoverItem(activeItem.takeover)}
                liveTakeover={activeItem.takeover}
                nodeLabel={(() => {
                  const targetNode = nodeById.get(activeItem.takeover.nodeId);
                  return (
                    activeItem.takeover.nodeName ||
                    (targetNode ? formatNodeDisplay(targetNode) : activeItem.takeover.nodeId)
                  );
                })()}
                cancelling={busyKey === activeItem.key}
                onTakeover={onOpenBrowserTakeover}
                onCancel={(id) => void handleCancelTakeover(activeItem.key, id)}
              />
            )}

            {activeItem.kind === "draft" && (
              <div
                key={activeItem.key}
                data-testid="action-dock-draft-card"
                data-draft-id={activeItem.draft.id}
                style={{
                  border: "1px solid var(--accent-primary)",
                  borderRadius: "var(--radius-md)",
                  padding: "11px 14px",
                  background: "var(--bg-surface)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 9,
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    flexWrap: "wrap",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                    <Sparkles size={14} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
                    <span className="ui-badge ui-badge-accent">{activeItem.draft.kind}</span>
                    <strong style={{ fontSize: 13 }}>{activeItem.draft.title}</strong>
                    <span className="ui-badge">
                      <Bot size={11} />
                      <span>{activeItem.provenance.botName}</span>
                    </span>
                  </div>
                  <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                    {formatRelativeTime(activeItem.draft.createdAt)}
                  </span>
                </div>

                {(activeItem.draft.qualityReport || activeItem.draft.draftMode === "patch") && (
                  <div
                    data-testid="draft-quality-report"
                    style={{
                      padding: "6px 9px",
                      borderRadius: "var(--radius-sm)",
                      background: "var(--bg-canvas)",
                      border: "1px solid var(--border-hairline)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 5,
                      fontSize: 11.5,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      {activeItem.draft.qualityReport && (
                        <span
                          className={`ui-badge ${
                            activeItem.draft.qualityReport.passed ? "ui-badge-ok" : "ui-badge-danger"
                          }`}
                        >
                          {activeItem.draft.qualityReport.passed ? "6-Gate Passed" : "Gate Rejected"}
                        </span>
                      )}
                      {activeItem.draft.draftMode === "patch" && (
                        <span className="ui-badge ui-badge-warn">
                          Patch{activeItem.draft.targetSkillName ? `: ${activeItem.draft.targetSkillName}` : ""}
                        </span>
                      )}
                      {activeItem.draft.qualityReport?.shadowReplay && (
                        <span className="ui-badge mono">
                          TP {Math.round(activeItem.draft.qualityReport.shadowReplay.tpRecall * 100)}% · FP{" "}
                          {Math.round(activeItem.draft.qualityReport.shadowReplay.fpRate * 100)}%
                        </span>
                      )}
                    </div>
                    {activeItem.draft.qualityReport?.unifiedDiff && (
                      <pre
                        className="mono"
                        style={{
                          margin: 0,
                          maxHeight: 100,
                          overflow: "auto",
                          fontSize: 11,
                          padding: 6,
                          borderRadius: "var(--radius-sm)",
                          background: "var(--bg-subtle)",
                          whiteSpace: "pre-wrap",
                        }}
                      >
                        {activeItem.draft.qualityReport.unifiedDiff}
                      </pre>
                    )}
                  </div>
                )}

                <div
                  style={{
                    maxHeight: 160,
                    overflowY: "auto",
                    padding: "8px 10px",
                    borderRadius: "var(--radius-sm)",
                    background: "var(--bg-subtle)",
                    border: "1px solid var(--border-hairline)",
                    fontSize: 12.5,
                  }}
                >
                  <MarkdownRenderer
                    content={activeItem.draft.contentMd}
                    eventId={`dock_draft_${activeItem.draft.id}`}
                    theme={theme}
                  />
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  {activeItem.draft.kind === "skill" || activeItem.draft.kind === "invariant" ? (
                    <>
                      <button
                        type="button"
                        data-testid="dock-draft-approve-bot-btn"
                        className="ui-btn ui-btn-primary ui-btn-sm"
                        disabled={busyKey === activeItem.key}
                        onClick={() =>
                          void handleReviewDraft(activeItem.key, activeItem.draft.id, true, "bot")
                        }
                      >
                        <CheckCircle2 size={13} />
                        <span>批准归入该 Bot 私有库</span>
                      </button>
                      <button
                        type="button"
                        data-testid="dock-draft-approve-global-btn"
                        className="ui-btn ui-btn-sm"
                        disabled={busyKey === activeItem.key}
                        onClick={() =>
                          void handleReviewDraft(
                            activeItem.key,
                            activeItem.draft.id,
                            true,
                            "global",
                          )
                        }
                      >
                        <Globe size={13} />
                        <span>提升为全局</span>
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      data-testid="dock-draft-approve-btn"
                      className="ui-btn ui-btn-primary ui-btn-sm"
                      disabled={busyKey === activeItem.key}
                      onClick={() =>
                        void handleReviewDraft(activeItem.key, activeItem.draft.id, true)
                      }
                    >
                      <CheckCircle2 size={13} />
                      <span>批准并提交 Git</span>
                    </button>
                  )}
                  <button
                    type="button"
                    data-testid="dock-draft-reject-btn"
                    className="ui-btn ui-btn-danger-ghost ui-btn-sm"
                    disabled={busyKey === activeItem.key}
                    onClick={() =>
                      void handleReviewDraft(activeItem.key, activeItem.draft.id, false)
                    }
                  >
                    <XCircle size={13} />
                    <span>驳回</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
      <QuickKnowledgeCaptureModal
        open={Boolean(capturePrefill)}
        hubUrl={hubUrl}
        prefill={capturePrefill}
        bots={bots}
        onClose={() => setCapturePrefill(null)}
        onSaved={() => onRefresh?.()}
      />
    </section>
    </>
  );
});
