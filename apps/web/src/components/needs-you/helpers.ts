import { toast } from "sonner";
import {
  answerDecision,
  formatDraftReviewFeedback,
  HubApiError,
  hubFetch,
  type ApprovalDecision,
  type BrowserTakeoverRecord,
  type DecisionRequestRecord,
  type DraftReviewResponse,
  type PendingApprovalRecord,
  type TerminalAgentState,
} from "../../lib/api.js";
import { isEditableOrTerminalElement } from "../../lib/app-routing.js";
import type { TurnApprovalItem, TurnTakeoverItem } from "../../lib/chat-stream.js";

export type NeedsYouFilterId =
  | "all"
  | "decisions"
  | "approvals"
  | "takeovers"
  | "drafts"
  | "terminals"
  | "nodes"
  | "failed";

export type NeedsYouDrawerFilter = NeedsYouFilterId | "alerts";

/**
 * Unified filter taxonomy shared across NeedsYouView (Full View) and NeedsYouDrawer (Slide-Over).
 */
export const NEEDS_YOU_FILTER_TAXONOMY: ReadonlyArray<{
  id: NeedsYouFilterId;
  label: string;
}> = [
  { id: "all", label: "全部" },
  { id: "decisions", label: "待决策" },
  { id: "approvals", label: "高危审批" },
  { id: "takeovers", label: "浏览器接管" },
  { id: "drafts", label: "知识提案" },
  { id: "terminals", label: "终端待回复" },
  { id: "nodes", label: "离线节点" },
  { id: "failed", label: "异常任务" },
];

export interface NeedsYouFilterCounts {
  total: number;
  decisions: number;
  approvals: number;
  takeovers: number;
  drafts: number;
  terminals: number;
  nodes: number;
  failed: number;
}

export function buildVisibleNeedsYouFilterTabs(
  counts: NeedsYouFilterCounts,
): Array<{ id: NeedsYouFilterId; label: string; count: number }> {
  if (counts.total <= 0) return [];
  const countMap: Record<NeedsYouFilterId, number> = {
    all: counts.total,
    decisions: counts.decisions,
    approvals: counts.approvals,
    takeovers: counts.takeovers,
    drafts: counts.drafts,
    terminals: counts.terminals,
    nodes: counts.nodes,
    failed: counts.failed,
  };
  return NEEDS_YOU_FILTER_TAXONOMY.filter(
    (item) => item.id === "all" || countMap[item.id] > 0,
  ).map((item) => ({
    id: item.id,
    label: `${item.label} (${countMap[item.id]})`,
    count: countMap[item.id],
  }));
}

/**
 * Automatically resets an active category filter back to `"all"` whenever its count drops to `0`
 * while other pending items still remain (`total > 0`), preventing empty dead-ends after resolving
 * the last item in a filtered category.
 */
export function resolveEffectiveNeedsYouFilter<T extends NeedsYouFilterId | "alerts">(
  filter: T,
  counts: NeedsYouFilterCounts,
): T | "all" {
  if (filter === "all" || counts.total <= 0) return filter;
  const activeCount =
    filter === "alerts"
      ? counts.nodes + counts.failed
      : counts[filter as Exclude<NeedsYouFilterId, "all">];
  return activeCount <= 0 ? "all" : filter;
}

export interface TerminalAttentionTarget {
  nodeId: string;
  terminalName: string;
  terminalAddress: string;
  cwd?: string | null;
}

export function getTerminalAttentionStateMeta(state: TerminalAgentState | string): {
  label: string;
  badgeClass: string;
} {
  switch (state) {
    case "waiting_input":
      return { label: "等待输入", badgeClass: "ui-badge-warn" };
    case "needs_approval":
      return { label: "待审批", badgeClass: "ui-badge-danger" };
    case "errored":
      return { label: "异常", badgeClass: "ui-badge-danger" };
    case "running":
      return { label: "运行中", badgeClass: "ui-badge-ok" };
    case "idle":
      return { label: "空闲", badgeClass: "" };
    case "exited":
      return { label: "已退出", badgeClass: "" };
    default:
      return { label: state || "未知", badgeClass: "" };
  }
}

// ---------------------------------------------------------------------------
// Security Invariant: Hard L2 Classification & Soft L2 Batch Filtering
// ---------------------------------------------------------------------------

const DESTRUCTIVE_RULE_RE =
  /\b(rm|rmdir|drop|truncate|delete|destroy|force[-_ ]?push|reset[-_ ]?hard|format|mkfs|dd|shutdown|reboot|kill(?:\s+-|[-_ ]?)9|chmod(?:\s+-R)?[-_ ]?777|sudo|su|eval|curl.*\|\s*(?:ba)?sh)\b|\bgit\s+push\b[^\n]*(?:\s--force(?:-with-lease)?\b|\s-f\b)|\bgit\s+reset\b[^\n]*\s--hard\b|\bgit\s+clean\b[^\n]*\s-[a-z]*f/i;

/**
 * Classifies whether a pending approval is Hard L2 (destructive / non-session-grantable).
 * HARD SECURITY INVARIANT: Hard L2 items MUST NEVER be included in Soft L2 batch approve
 * and MUST NEVER accept `allow_session` / `A` keyboard shortcut.
 */
export function isHardL2ApprovalItem(
  item: Pick<PendingApprovalRecord, "denyAllowSession" | "riskTier" | "matchedRule" | "commandPreview">,
): boolean {
  if (item.denyAllowSession === true) return true;
  if (item.riskTier === "hard_l2") return true;
  if (item.matchedRule && /hard_l2|destructive|irreversible|credential|secret/i.test(item.matchedRule)) {
    return true;
  }
  if (item.commandPreview && DESTRUCTIVE_RULE_RE.test(item.commandPreview)) {
    return true;
  }
  return false;
}

/**
 * Filters a list of pending approvals strictly down to Soft L2 items eligible for 1-click
 * batch approval, guaranteeing ALL Hard L2 / destructive items are excluded.
 */
export function filterSoftL2BatchApprovals(
  approvals: readonly PendingApprovalRecord[],
): PendingApprovalRecord[] {
  return approvals.filter((item) => !isHardL2ApprovalItem(item));
}

export function partitionSoftAndHardL2Approvals(approvals: readonly PendingApprovalRecord[]): {
  softApprovals: PendingApprovalRecord[];
  hardApprovals: PendingApprovalRecord[];
} {
  const softApprovals: PendingApprovalRecord[] = [];
  const hardApprovals: PendingApprovalRecord[] = [];
  for (const item of approvals) {
    if (isHardL2ApprovalItem(item)) {
      hardApprovals.push(item);
    } else {
      softApprovals.push(item);
    }
  }
  return { softApprovals, hardApprovals };
}

/**
 * Generates a concise human-readable risk summary explaining why confirmation is needed.
 */
export function describeApprovalRiskSummary(item: PendingApprovalRecord): {
  isHardL2: boolean;
  tierLabel: string;
  explanation: string;
} {
  const isHardL2 = isHardL2ApprovalItem(item);
  if (isHardL2) {
    const rulePart = item.matchedRule ? `触发高危规则「${item.matchedRule}」，` : "";
    return {
      isHardL2: true,
      tierLabel: "高危必审 (Hard L2)",
      explanation: `${rulePart}可能产生不可逆变更或影响关键环境，必须逐项人工确认（禁止批量或本会话放行）。`,
    };
  }
  const rulePart = item.matchedRule ? `命中常规策略「${item.matchedRule}」，` : "";
  return {
    isHardL2: false,
    tierLabel: "常规审批 (Soft L2)",
    explanation: `${rulePart}属于可审查的常规写入或命令操作，支持单次放行、本会话同类放行或一键批量放行。`,
  };
}

// ---------------------------------------------------------------------------
// Unified Triage Card Descriptor & Keyboard Triage Engine
// ---------------------------------------------------------------------------

export type NeedsYouTriageCardEntry =
  | { kind: "decision"; key: string; sessionId?: string; decision: DecisionRequestRecord }
  | { kind: "approval"; key: string; sessionId: string; approval: PendingApprovalRecord }
  | { kind: "takeover"; key: string; sessionId: string; takeoverId: string }
  | { kind: "draft"; key: string; sessionId?: string; draftId: string }
  | { kind: "terminal"; key: string; terminalId: string }
  | { kind: "node"; key: string; nodeId: string }
  | { kind: "job"; key: string; sessionId?: string; jobId: string };

export type NeedsYouTriageKeyAction =
  | { type: "step"; direction: "next" | "prev" }
  | { type: "open_session" }
  | { type: "approve_once"; approval: PendingApprovalRecord }
  | { type: "approve_session"; approval: PendingApprovalRecord }
  | { type: "deny_approval"; approval: PendingApprovalRecord }
  | { type: "pick_decision_option"; decision: DecisionRequestRecord; optionId: string; optionIndex: number };

/**
 * Steps the keyboard-focused triage card index on `J`/`]` (+1) or `K`/`[` (-1) with wrap-around.
 */
export function stepNeedsYouTriageIndex(
  currentIndex: number,
  total: number,
  direction: "j" | "k" | "next" | "prev",
): number {
  if (total <= 0) return -1;
  const forward = direction === "j" || direction === "next";
  if (currentIndex < 0 || currentIndex >= total) {
    return forward ? 0 : total - 1;
  }
  const delta = forward ? 1 : -1;
  return (currentIndex + delta + total) % total;
}

/**
 * Pure keyboard triage resolver shared by BOTH `NeedsYouView` and `NeedsYouDrawer`:
 * - `[` / `]` (and `K` / `J`): navigate triage items
 * - `Y`: approve once (`allow_once`) on focused approval
 * - `A`: approve session (`allow_session`) on focused Soft L2 approval ONLY (blocked on Hard L2!)
 * - `N`: deny (`reject`) on focused approval
 * - `1`–`9`: pick decision option on focused pending decision
 * - `O`: open focused item's session
 *
 * Strictly returns `null` when focus is inside an input/textarea/editable/terminal, during
 * IME composition, when modifiers are held, or when no actionable card matches.
 */
export function resolveNeedsYouTriageShortcut(
  e: {
    key: string;
    metaKey?: boolean;
    ctrlKey?: boolean;
    altKey?: boolean;
    isComposing?: boolean;
    defaultPrevented?: boolean;
    target?: EventTarget | null;
  },
  ctx: {
    cards: readonly NeedsYouTriageCardEntry[];
    focusedIndex: number;
    activeElement?: Element | null;
  },
): NeedsYouTriageKeyAction | null {
  if (e.isComposing || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) {
    return null;
  }
  const targetEl =
    e.target && typeof (e.target as Element).closest === "function"
      ? (e.target as Element)
      : null;
  if (isEditableOrTerminalElement(targetEl) || isEditableOrTerminalElement(ctx.activeElement ?? null)) {
    return null;
  }
  if (ctx.cards.length === 0) return null;

  const key = e.key;
  const lower = key.toLowerCase();

  if (key === "]" || lower === "j") {
    return { type: "step", direction: "next" };
  }
  if (key === "[" || lower === "k") {
    return { type: "step", direction: "prev" };
  }
  if (lower === "o") {
    return { type: "open_session" };
  }

  const effectiveIdx =
    ctx.focusedIndex >= 0 && ctx.focusedIndex < ctx.cards.length ? ctx.focusedIndex : 0;
  const activeCard = ctx.cards[effectiveIdx];
  if (!activeCard) return null;

  if (activeCard.kind === "approval") {
    if (lower === "y") {
      return { type: "approve_once", approval: activeCard.approval };
    }
    if (lower === "a") {
      // HARD SECURITY INVARIANT: `A` (allow_session) is strictly forbidden for Hard L2!
      if (isHardL2ApprovalItem(activeCard.approval)) {
        return null;
      }
      return { type: "approve_session", approval: activeCard.approval };
    }
    if (lower === "n") {
      return { type: "deny_approval", approval: activeCard.approval };
    }
  }

  if (activeCard.kind === "decision" && /^[1-9]$/.test(key)) {
    const optIdx = Number(key) - 1;
    const option = activeCard.decision.options?.[optIdx];
    if (option && activeCard.decision.status === "pending") {
      return {
        type: "pick_decision_option",
        decision: activeCard.decision,
        optionId: option.id,
        optionIndex: optIdx,
      };
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Drawer Focus-Trap, Modal-Yield & Dispatch Helpers (Backward Compatible)
// ---------------------------------------------------------------------------

export function getDrawerFocusableElements(container: HTMLElement | null): HTMLElement[] {
  if (!container || typeof container.querySelectorAll !== "function") return [];
  const selectors = [
    'button:not([disabled]):not([tabindex="-1"])',
    'input:not([disabled]):not([tabindex="-1"])',
    'textarea:not([disabled]):not([tabindex="-1"])',
    'select:not([disabled]):not([tabindex="-1"])',
    'a[href]:not([tabindex="-1"])',
    '[tabindex]:not([tabindex="-1"])',
  ].join(",");
  return [...container.querySelectorAll<HTMLElement>(selectors)].filter((el) => {
    if (el.getAttribute("aria-hidden") === "true" || el.hidden) return false;
    return el.style?.display !== "none" && el.style?.visibility !== "hidden";
  });
}

export function hasExternalModalOverDrawer(
  drawerEl: HTMLElement | null,
  hasCaptureModalOpen: boolean,
  rootDoc: Pick<Document, "querySelectorAll"> | null = typeof document !== "undefined" ? document : null,
): boolean {
  if (hasCaptureModalOpen) return true;
  if (!rootDoc) return false;
  const overlays = rootDoc.querySelectorAll(
    '.radix-content, .cmdk-overlay, [role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]',
  );
  for (const el of Array.from(overlays)) {
    if (el !== drawerEl && !(drawerEl && el.contains(drawerEl))) {
      return true;
    }
  }
  return false;
}

export interface NeedsYouDrawerKeyDownOptions {
  container?: HTMLElement | null;
  activeElement?: Element | null;
  onStepCard?: (direction: "j" | "k") => void;
  onOpenFocusedSession?: () => boolean;
}

export function handleNeedsYouDrawerKeyDown(
  e: {
    key: string;
    shiftKey?: boolean;
    metaKey?: boolean;
    ctrlKey?: boolean;
    altKey?: boolean;
    isComposing?: boolean;
    defaultPrevented?: boolean;
    target?: EventTarget | null;
    preventDefault: () => void;
    stopPropagation?: () => void;
  },
  onClose: () => void,
  opts?: NeedsYouDrawerKeyDownOptions,
): boolean {
  if (e.isComposing || e.defaultPrevented) {
    return false;
  }
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation?.();
    onClose();
    return true;
  }
  if (e.key === "Tab" && opts?.container) {
    const focusables = getDrawerFocusableElements(opts.container);
    if (focusables.length === 0) {
      e.preventDefault();
      opts.container.focus();
      return true;
    }
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    const active = opts.activeElement ?? (typeof document !== "undefined" ? document.activeElement : null);
    if (e.shiftKey) {
      if (active === first || !opts.container.contains(active)) {
        e.preventDefault();
        last.focus();
        return true;
      }
    } else if (active === last || !opts.container.contains(active)) {
      e.preventDefault();
      first.focus();
      return true;
    }
    return false;
  }
  if (e.metaKey || e.ctrlKey || e.altKey) {
    return false;
  }
  const targetEl =
    e.target && typeof (e.target as Element).closest === "function"
      ? (e.target as Element)
      : null;
  if (isEditableOrTerminalElement(targetEl)) {
    return false;
  }
  const lower = e.key.toLowerCase();
  if ((lower === "j" || lower === "k" || e.key === "]" || e.key === "[") && opts?.onStepCard) {
    e.preventDefault();
    opts.onStepCard(lower === "j" || e.key === "]" ? "j" : "k");
    return true;
  }
  if (lower === "o" && opts?.onOpenFocusedSession) {
    if (opts.onOpenFocusedSession()) {
      e.preventDefault();
      return true;
    }
  }
  return false;
}

export async function dispatchDrawerApprovalResolve(args: {
  hubUrl: string;
  approvalId: string;
  sessionId: string;
  decision: ApprovalDecision;
  resolvedBy?: string;
  onResolveApproval?: (
    approvalId: string,
    sessionId: string,
    decision: ApprovalDecision,
  ) => void | Promise<void>;
  onRefresh?: () => void;
}): Promise<void> {
  if (args.onResolveApproval) {
    await args.onResolveApproval(args.approvalId, args.sessionId, args.decision);
    return;
  }
  try {
    await hubFetch(args.hubUrl, `/api/v1/approvals/${encodeURIComponent(args.approvalId)}/resolve`, {
      method: "POST",
      body: JSON.stringify({
        sessionId: args.sessionId,
        decision: args.decision,
        resolvedBy: args.resolvedBy ?? "owner-drawer",
      }),
    });
    toast.success(
      args.decision === "reject"
        ? "已拒绝操作"
        : args.decision === "allow_tree"
          ? "已批准操作（本任务树生效）"
          : args.decision === "allow_session"
            ? "已批准操作（本会话生效）"
            : "已批准操作",
    );
    args.onRefresh?.();
  } catch (err) {
    const isSessionMissing =
      (err instanceof HubApiError && (err.status === 404 || err.code === "SESSION_NOT_FOUND")) ||
      (err instanceof Error && /SESSION_NOT_FOUND|Unknown session|\b404\b/i.test(err.message));
    if (isSessionMissing) {
      toast.info("该会话已删除，已自动刷新待办列表");
      args.onRefresh?.();
    } else {
      toast.error(err instanceof Error ? err.message : "审批处理失败");
    }
  }
}

export async function dispatchDrawerDecisionAnswer(args: {
  hubUrl: string;
  decisionId: string;
  payload: { selectedOptionIds?: string[]; customText?: string; skipGrantBundle?: boolean };
  answeredBy?: string;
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
      answeredBy: args.answeredBy ?? "owner-drawer",
    });
    toast.success(res.resumed ? "已答复决策，Bot 已自动恢复执行" : "已答复决策");
    args.onRefresh?.();
  } catch (err) {
    toast.error(err instanceof Error ? err.message : "提交决策失败");
  }
}

export async function dispatchDrawerDraftReview(args: {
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
    toast.error(err instanceof Error ? err.message : "审核提案失败");
  }
}

export function toApprovalCardItem(appr: PendingApprovalRecord): TurnApprovalItem {
  return {
    approvalId: appr.approvalId,
    toolName: appr.toolName,
    summary: appr.summary,
    ...(appr.commandPreview ? { commandPreview: appr.commandPreview } : {}),
    ...(appr.matchedRule ? { matchedRule: appr.matchedRule } : {}),
    ...(appr.matchedSnippet ? { matchedSnippet: appr.matchedSnippet } : {}),
    ...(appr.denyAllowSession !== undefined ? { denyAllowSession: appr.denyAllowSession } : {}),
    ...(appr.riskTier ? { riskTier: appr.riskTier } : {}),
    ...(appr.grantScopeHint ? { grantScopeHint: appr.grantScopeHint } : {}),
    level: appr.level || "L2",
    createdAt: appr.createdAt,
  };
}

export function toTakeoverCardItem(tk: BrowserTakeoverRecord): TurnTakeoverItem {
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
    createdAt: tk.createdAt,
  };
}
