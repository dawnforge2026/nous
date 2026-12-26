import type { DurableEventRecord, SessionSummary, UploadedArtifactRef } from "./api.js";

/**
 * Mirrors `RollbackSkipReason` in `@nous/protocol` (`packages/protocol/src/common.ts`).
 */
export type RollbackSkipReason = "no_worktree" | "chat_only" | "no_checkpoint_for_turn";

/**
 * Mirrors `RollbackSessionRequest` in `@nous/protocol`.
 */
export interface RollbackSessionPayload {
  targetTurnIndex: number;
  refName?: string;
  worktreePath?: string;
  chatOnly?: boolean;
  supportsNativeRollback?: boolean;
}

/**
 * Mirrors `RollbackRestoreSummary` in `@nous/protocol`.
 */
export interface RollbackRestoreSummary {
  skipped?: boolean;
  reason?: RollbackSkipReason;
  restoredFiles?: number;
  removedExtraFiles?: string[];
  prunedCheckpoints?: number;
}

/**
 * Mirrors `RollbackSessionResponse` in `@nous/protocol`.
 */
export interface RollbackSessionResponse {
  ok: true;
  restored?: RollbackRestoreSummary;
  rollback?: SessionSummary;
}

export type RollbackConfirmMode =
  | "chat_only"
  | "worktree_with_checkpoint"
  | "worktree_missing_checkpoint";

export interface RollbackResendPlan {
  mode: RollbackConfirmMode;
  hasWorktree: boolean;
  targetTurnIndex: number;
  targetRefName?: string;
  payload: RollbackSessionPayload;
  confirm: {
    title: string;
    description: string;
    detail: string;
    confirmLabel: string;
    variant: "danger";
  };
}

/**
 * Returns true whenever a session has an active turn or pending L2 approval that must
 * guard destructive rollback / retry / edit actions and allow Stop / Live Steer.
 */
export function isSessionTurnActive(status: string): boolean {
  return status === "running" || status === "checkpointing" || status === "awaiting_approval";
}

/**
 * Builds the worktree-aware `/rollback` request payload and 3-way confirmation dialog copy
 * for Retry and Edit-from-Here actions in `<ConversationStage>`.
 *
 * Three confirmation modes:
 * 1. `chat_only` (`!hasWorktree`): sends `{ targetTurnIndex }` only (never `refName`/`worktreePath`),
 *    with pure conversation-only copy (no mention of HEAD or code changes).
 * 2. `worktree_with_checkpoint` (`hasWorktree && targetRefName`): sends `targetTurnIndex`, `refName`,
 *    and `worktreePath`, with Git + conversation rollback copy.
 * 3. `worktree_missing_checkpoint` (`hasWorktree && targetTurnIndex > 0 && !targetRefName`): sends
 *    `targetTurnIndex` and `worktreePath` (without `refName`), explicitly warning that workspace files
 *    will remain unchanged because the target turn has no Git checkpoint snapshot.
 */
export function buildRollbackResendPlan(opts: {
  turnIndex: number;
  nextPrompt: string;
  actionLabel: string;
  worktreePath?: string | null;
  prevTurnCheckpointRefName?: string | null;
  sessionStatus?: string;
}): RollbackResendPlan {
  const cleanPrompt = opts.nextPrompt.trim();
  const targetTurnIndex = Math.max(0, Math.floor(opts.turnIndex) - 1);
  const trimmedWorktreePath = opts.worktreePath?.trim() || "";
  const hasWorktree = Boolean(trimmedWorktreePath);
  const trimmedPrevRef = opts.prevTurnCheckpointRefName?.trim() || undefined;
  const targetRefName = hasWorktree
    ? targetTurnIndex === 0
      ? "HEAD"
      : trimmedPrevRef
    : undefined;

  const payload: RollbackSessionPayload = hasWorktree
    ? {
        targetTurnIndex,
        ...(targetRefName ? { refName: targetRefName } : {}),
        worktreePath: trimmedWorktreePath,
      }
    : {
        targetTurnIndex,
      };

  let mode: RollbackConfirmMode;
  let description: string;

  if (!hasWorktree) {
    mode = "chat_only";
    const targetDesc =
      targetTurnIndex === 0
        ? "会话初始状态（将撤销第 1 轮起的对话记录）"
        : `第 ${targetTurnIndex} 轮结束状态（将撤销第 ${opts.turnIndex} 轮及之后的对话）`;
    description = `系统将先回滚会话对话记录至${targetDesc}，然后立即发送新指令。`;
  } else if (targetRefName) {
    mode = "worktree_with_checkpoint";
    const targetDesc =
      targetTurnIndex === 0
        ? "初始 HEAD 基线（将撤销第 1 轮起的代码与对话变更）"
        : `第 ${targetTurnIndex} 轮结束状态（将撤销第 ${opts.turnIndex} 轮及之后的变更）`;
    description = `系统将先回滚会话状态与 Git 工作区至${targetDesc}，然后立即发送新指令。`;
  } else {
    mode = "worktree_missing_checkpoint";
    const targetDesc = `第 ${targetTurnIndex} 轮结束状态（将撤销第 ${opts.turnIndex} 轮及之后的对话）`;
    description = `第 ${targetTurnIndex} 轮无代码快照，本次仅回滚对话至${targetDesc}、工作区文件保持不变，随后立即发送新指令。`;
  }

  if (opts.sessionStatus === "awaiting_approval") {
    description += "（当前待处理的高危操作审批将被自动取消。）";
  }

  return {
    mode,
    hasWorktree,
    targetTurnIndex,
    ...(targetRefName ? { targetRefName } : {}),
    payload,
    confirm: {
      title: `${opts.actionLabel}（从第 ${opts.turnIndex} 轮重新开始）？`,
      description,
      detail: cleanPrompt.length > 120 ? `${cleanPrompt.slice(0, 120)}…` : cleanPrompt,
      confirmLabel: `确认${opts.actionLabel}`,
      variant: "danger",
    },
  };
}

export function formatRollbackResendSuccessToast(
  targetTurnIndex: number,
  restored?: RollbackRestoreSummary,
): string {
  if (restored?.reason === "no_checkpoint_for_turn") {
    return `已回退对话至第 ${targetTurnIndex} 轮并重新执行（该轮无代码快照，工作区文件保持不变）`;
  }
  return `已回退至第 ${targetTurnIndex} 轮并重新执行`;
}

export function formatRollbackPartialFailureToast(
  targetTurnIndex: number,
  err: unknown,
): string {
  const detail = err instanceof Error && err.message.trim() ? `：${err.message.trim()}` : "";
  return `已回退至第 ${targetTurnIndex} 轮，但重发失败，内容已保留在输入框${detail}`;
}

export interface ExecuteRollbackAndResendResult {
  rolledBack: boolean;
  resent: boolean;
}

/**
 * Coordinates the two-phase `/rollback` -> `/turns` sequence with strict partial-failure recovery:
 * - If `/rollback` fails: keeps inline edit state intact (`onRollbackSucceeded` is NOT called).
 * - Once `/rollback` succeeds: commits UI state transition (`onRollbackSucceeded`) before resending.
 * - If `sendPrompt` fails after `/rollback`: triggers `onResendFailedAfterRollback` so the caller
 *   clears `optimisticMsg`, resets pagination state, refreshes from Hub, and restores the prompt draft.
 */
export async function executeRollbackAndResend(opts: {
  targetTurnIndex: number;
  cleanPrompt: string;
  actionLabel: string;
  artifacts?: UploadedArtifactRef[];
  performRollback: () => Promise<RollbackSessionResponse | void>;
  sendPrompt: (promptText: string, artifacts: UploadedArtifactRef[]) => Promise<void>;
  onRollbackSucceeded: () => void;
  onResendFailedAfterRollback: (cleanPrompt: string, artifacts: UploadedArtifactRef[]) => void;
  onSuccessToast: (message: string) => void;
  onErrorToast: (message: string) => void;
}): Promise<ExecuteRollbackAndResendResult> {
  const forwardedArtifacts = opts.artifacts ?? [];
  let rolledBack = false;
  try {
    const rollbackRes = await opts.performRollback();
    rolledBack = true;
    opts.onRollbackSucceeded();
    await opts.sendPrompt(opts.cleanPrompt, forwardedArtifacts);
    opts.onSuccessToast(
      formatRollbackResendSuccessToast(
        opts.targetTurnIndex,
        rollbackRes && typeof rollbackRes === "object" ? rollbackRes.restored : undefined,
      ),
    );
    return { rolledBack: true, resent: true };
  } catch (err) {
    if (rolledBack) {
      opts.onResendFailedAfterRollback(opts.cleanPrompt, forwardedArtifacts);
      opts.onErrorToast(formatRollbackPartialFailureToast(opts.targetTurnIndex, err));
    } else {
      opts.onErrorToast(err instanceof Error ? err.message : `${opts.actionLabel}失败`);
    }
    return { rolledBack, resent: false };
  }
}

export interface MergeReloadedEventsResult {
  events: DurableEventRecord[];
  resetLoadedEarlier: boolean;
}

/**
 * Merges freshly fetched `tail=300` events with locally paginated older events while preventing
 * stale superseded turns from being stitched back in when a newer `rollback` event arrives.
 */
export function mergeReloadedSessionEvents(
  prev: readonly DurableEventRecord[],
  incoming: readonly DurableEventRecord[],
  loadedEarlier: boolean,
): MergeReloadedEventsResult {
  const incomingList = [...incoming];
  if (!loadedEarlier || prev.length === 0) {
    return { events: incomingList, resetLoadedEarlier: false };
  }
  if (incomingList.length === 0) {
    return { events: incomingList, resetLoadedEarlier: true };
  }

  let prevMaxRollbackSeq = -1;
  for (const e of prev) {
    if (e.kind === "rollback" && e.seq > prevMaxRollbackSeq) {
      prevMaxRollbackSeq = e.seq;
    }
  }
  let incomingMaxRollbackSeq = -1;
  for (const e of incomingList) {
    if (e.kind === "rollback" && e.seq > incomingMaxRollbackSeq) {
      incomingMaxRollbackSeq = e.seq;
    }
  }

  if (incomingMaxRollbackSeq > prevMaxRollbackSeq) {
    return { events: incomingList, resetLoadedEarlier: true };
  }

  const incomingMinSeq = incomingList.reduce(
    (min, e) => (e.seq < min ? e.seq : min),
    incomingList[0]!.seq,
  );
  const preservedOlder = prev.filter((e) => e.seq < incomingMinSeq);
  if (preservedOlder.length === 0) {
    return { events: incomingList, resetLoadedEarlier: false };
  }
  const bySeq = new Map<number, DurableEventRecord>();
  for (const e of preservedOlder) bySeq.set(e.seq, e);
  for (const e of incomingList) bySeq.set(e.seq, e);
  return {
    events: [...bySeq.values()].sort((a, b) => a.seq - b.seq),
    resetLoadedEarlier: false,
  };
}

export interface SessionForkPayload {
  atTurn?: number;
  title?: string;
  cloneWorktree?: boolean;
  newBranch?: string;
  targetWorktreePath?: string;
  includeUncommitted?: boolean;
  provider?: string;
  model?: string;
}

/**
 * Pure guard determining whether a session can be non-destructively forked at `turnIndex`.
 * Unlike destructive rollback, forking is allowed on closed/historical sessions and any valid
 * turn `0 <= turnIndex <= session.turnCount`, only blocking while a checkpoint barrier is active.
 */
export function canForkSessionAtTurn(opts: {
  session?: Pick<SessionSummary, "status" | "turnCount"> | null;
  turnIndex?: number;
}): boolean {
  const { session, turnIndex } = opts;
  if (!session) return false;
  if (session.status === "checkpointing") return false;
  if (turnIndex === undefined) return true;
  return Number.isInteger(turnIndex) && turnIndex >= 0 && turnIndex <= session.turnCount;
}

/**
 * Builds a clean, normalized `POST /api/v1/sessions/:id/fork` request payload.
 */
export function buildForkRequest(opts: {
  atTurn?: number;
  title?: string;
  cloneWorktree?: boolean;
  newBranch?: string;
  targetWorktreePath?: string;
  includeUncommitted?: boolean;
  provider?: string;
  model?: string;
} = {}): SessionForkPayload {
  const payload: SessionForkPayload = {};
  if (typeof opts.atTurn === "number" && Number.isInteger(opts.atTurn) && opts.atTurn >= 0) {
    payload.atTurn = opts.atTurn;
  }
  const title = opts.title?.trim();
  if (title) payload.title = title;
  if (opts.cloneWorktree === true) {
    payload.cloneWorktree = true;
    const branch = opts.newBranch?.trim();
    if (branch) payload.newBranch = branch;
    const targetPath = opts.targetWorktreePath?.trim();
    if (targetPath) payload.targetWorktreePath = targetPath;
    if (opts.includeUncommitted !== undefined) {
      payload.includeUncommitted = opts.includeUncommitted;
    }
  }
  const provider = opts.provider?.trim();
  if (provider) payload.provider = provider;
  const model = opts.model?.trim();
  if (model) payload.model = model;
  return payload;
}
