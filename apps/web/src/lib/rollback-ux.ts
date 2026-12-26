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

// =========================================================================
// Wave B3: Composer Rollback-Edit Mode (Draft Stash + Full Attachments)
// & Rollback-Only Backfill Helpers
// =========================================================================

export interface StashedComposerAttachment {
  id: string;
  kind: "artifact" | "local_path";
  label: string;
  previewUrl?: string;
  artifact?: UploadedArtifactRef;
  localPath?: string;
}

export interface ComposerDraftSnapshot<TAttachment = StashedComposerAttachment> {
  text: string;
  attachments: TAttachment[];
}

export interface RollbackEditSession<TAttachment = StashedComposerAttachment> {
  turnIndex: number;
  /** Number of subsequent turns strictly after `turnIndex` that will be rolled back on submit. */
  subsequentTurnCount: number;
  /** Original prompt text loaded from the target turn. */
  originalPrompt: string;
  /** Unsent composer draft stashed before entering rollback-edit mode (restored verbatim on cancel). */
  stashedDraft: ComposerDraftSnapshot<TAttachment>;
}

export type TurnRollbackPreviewState = "none" | "editing_target" | "will_rollback";

const RASTER_PREVIEW_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "image/avif",
  "image/bmp",
]);
const RASTER_PREVIEW_EXT_RE = /\.(?:png|jpe?g|webp|gif|avif|bmp)$/i;

function resolvePreviewUrlForArtifact(art: UploadedArtifactRef, hubUrl?: string): string | undefined {
  const baseMime = (art.mime || "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (baseMime === "image/svg+xml" || /\.svg$/i.test(art.filename || "")) return undefined;
  const isRaster =
    RASTER_PREVIEW_MIMES.has(baseMime) ||
    ((!baseMime || baseMime === "application/octet-stream") &&
      RASTER_PREVIEW_EXT_RE.test(art.filename || ""));
  if (!isRaster) return undefined;
  const raw = art.downloadUrl?.trim();
  if (!raw) return undefined;
  if (/^(?:https?:|blob:|data:)/i.test(raw)) return raw;
  if (raw.startsWith("/") && hubUrl?.trim()) {
    return `${hubUrl.trim().replace(/\/+$/, "")}${raw}`;
  }
  return raw;
}

/**
 * Converts persisted turn `UploadedArtifactRef[]` into editable attachment chips for
 * `<ConversationComposer>`, preserving full `UploadedArtifactRef` payloads and image previews.
 */
export function artifactsToComposerAttachments(
  artifacts: readonly UploadedArtifactRef[],
  hubUrl?: string,
  idPrefix = "edit_art",
): StashedComposerAttachment[] {
  const seen = new Set<string>();
  const list: StashedComposerAttachment[] = [];
  for (let i = 0; i < artifacts.length; i++) {
    const art = artifacts[i]!;
    if (!art.artifactId || seen.has(art.artifactId)) continue;
    seen.add(art.artifactId);
    const previewUrl = resolvePreviewUrlForArtifact(art, hubUrl);
    list.push({
      id: `${idPrefix}_${art.artifactId}_${i}`,
      kind: "artifact",
      label: art.filename || art.mime || art.artifactId,
      ...(previewUrl ? { previewUrl } : {}),
      artifact: { ...art },
    });
  }
  return list;
}

/**
 * Enters Composer Rollback-Edit Mode for `targetTurnIndex`:
 * - Stashes the user's current unsent draft (text + attachments) so Cancel restores it verbatim.
 * - If already editing another turn, preserves the original `existingEdit.stashedDraft`.
 * - Backfills the target turn's prompt text and editable attachment chips.
 */
export function enterRollbackEditMode<
  TAttachment extends StashedComposerAttachment = StashedComposerAttachment,
>(opts: {
  currentDraft: ComposerDraftSnapshot<TAttachment>;
  existingEdit?: RollbackEditSession<TAttachment> | null;
  targetTurnIndex: number;
  targetPrompt: string;
  targetArtifacts?: readonly UploadedArtifactRef[];
  allTurnIndices: readonly number[];
  hubUrl?: string;
}): {
  editSession: RollbackEditSession<TAttachment>;
  nextPrompt: string;
  nextAttachments: TAttachment[];
} {
  const stashedDraft: ComposerDraftSnapshot<TAttachment> = opts.existingEdit
    ? opts.existingEdit.stashedDraft
    : {
        text: opts.currentDraft.text,
        attachments: [...opts.currentDraft.attachments],
      };

  const subsequentTurnCount = opts.allTurnIndices.filter(
    (idx) => idx > opts.targetTurnIndex,
  ).length;

  const nextAttachments = artifactsToComposerAttachments(
    opts.targetArtifacts ?? [],
    opts.hubUrl,
    `edit_t${opts.targetTurnIndex}`,
  ) as TAttachment[];

  return {
    editSession: {
      turnIndex: opts.targetTurnIndex,
      subsequentTurnCount,
      originalPrompt: opts.targetPrompt,
      stashedDraft,
    },
    nextPrompt: opts.targetPrompt,
    nextAttachments,
  };
}

/**
 * Cancels Composer Rollback-Edit Mode and returns the exact stashed draft snapshot to restore.
 */
export function cancelRollbackEditMode<TAttachment = StashedComposerAttachment>(
  editSession: RollbackEditSession<TAttachment>,
): ComposerDraftSnapshot<TAttachment> {
  return {
    text: editSession.stashedDraft.text,
    attachments: [...editSession.stashedDraft.attachments],
  };
}

/**
 * Formats the primary composer rollback-edit banner copy:
 * `"正在编辑第 N 轮 · 发送后将回退其后 M 轮对话"`.
 */
export function formatRollbackEditBannerText(
  editSession: Pick<RollbackEditSession, "turnIndex" | "subsequentTurnCount">,
): string {
  return `正在编辑第 ${editSession.turnIndex} 轮 · 发送后将回退其后 ${editSession.subsequentTurnCount} 轮对话`;
}

/**
 * Classifies how each timeline turn should render while Composer Rollback-Edit Mode is active:
 * - `"editing_target"`: target turn's user bubble stays highlighted, while its response is dimmed.
 * - `"will_rollback"`: subsequent turns (`turnIndex > editTargetTurn`) are dimmed with badge.
 */
export function getTurnRollbackPreviewState(
  turnIndex: number,
  rollbackEditTurnIndex: number | null | undefined,
  isCurrentSegment: boolean,
): TurnRollbackPreviewState {
  if (!isCurrentSegment || rollbackEditTurnIndex === null || rollbackEditTurnIndex === undefined) {
    return "none";
  }
  if (turnIndex === rollbackEditTurnIndex) return "editing_target";
  if (turnIndex > rollbackEditTurnIndex) return "will_rollback";
  return "none";
}

export interface RecalledTurnMessage {
  turnIndex: number;
  text: string;
  artifacts: UploadedArtifactRef[];
}

/**
 * Resolves the first user turn that will be recalled when rolling back to `targetTurnIndex`
 * (keeping turns `<= targetTurnIndex` and reverting turns `> targetTurnIndex`).
 */
export function resolveRecalledTurnForRollback(
  turns: ReadonlyArray<{
    turnIndex: number;
    userEvent?: { text: string; artifacts: UploadedArtifactRef[] };
  }>,
  targetTurnIndex: number,
  extractCleanBody?: (rawText: string) => string,
): RecalledTurnMessage | null {
  const recalled = turns
    .filter((t) => t.turnIndex > targetTurnIndex && Boolean(t.userEvent))
    .sort((a, b) => a.turnIndex - b.turnIndex)[0];
  if (!recalled?.userEvent) return null;
  const raw = recalled.userEvent.text ?? "";
  const text = (extractCleanBody ? extractCleanBody(raw) : raw).trim();
  const artifacts = recalled.userEvent.artifacts ?? [];
  if (!text && artifacts.length === 0) return null;
  return {
    turnIndex: recalled.turnIndex,
    text,
    artifacts: artifacts.map((a) => ({ ...a })),
  };
}

export interface RollbackOnlyPlan {
  mode: RollbackConfirmMode;
  hasWorktree: boolean;
  targetTurnIndex: number;
  targetRefName?: string;
  payload: RollbackSessionPayload;
  recalledTurn: RecalledTurnMessage | null;
  confirm: {
    title: string;
    description: string;
    detail?: string;
    confirmLabel: string;
    variant: "danger";
  };
}

/**
 * Builds the worktree-aware `/rollback` payload and confirmation copy for Rollback-Only
 * actions ("从此轮回滚" on a checkpoint bar or "仅回退" on any turn), with optional
 * recalled-message backfill metadata.
 */
export function buildRollbackOnlyPlan(opts: {
  targetTurnIndex: number;
  worktreePath?: string | null;
  checkpoint?: {
    turnIndex: number;
    refName: string;
    commitOid: string;
    filesChanged?: number;
  } | null;
  targetCheckpointRefName?: string | null;
  recalledTurn?: RecalledTurnMessage | null;
  sessionStatus?: string;
}): RollbackOnlyPlan {
  const targetTurnIndex = Math.max(0, Math.floor(opts.targetTurnIndex));
  const trimmedWorktreePath = opts.worktreePath?.trim() || "";
  const hasWorktree = Boolean(trimmedWorktreePath);
  const explicitRef =
    opts.checkpoint?.refName?.trim() || opts.targetCheckpointRefName?.trim() || undefined;
  const targetRefName = hasWorktree
    ? explicitRef ?? (targetTurnIndex === 0 ? "HEAD" : undefined)
    : explicitRef;

  const payload: RollbackSessionPayload = hasWorktree
    ? {
        targetTurnIndex,
        ...(targetRefName ? { refName: targetRefName } : {}),
        worktreePath: trimmedWorktreePath,
      }
    : {
        targetTurnIndex,
        ...(opts.checkpoint?.refName?.trim() ? { refName: opts.checkpoint.refName.trim() } : {}),
      };

  let mode: RollbackConfirmMode;
  let title: string;
  let description: string;
  let detail: string | undefined;

  if (opts.checkpoint) {
    mode = hasWorktree || Boolean(targetRefName) ? "worktree_with_checkpoint" : "chat_only";
    const filesHint =
      opts.checkpoint.filesChanged !== undefined
        ? `（本轮快照记录变更 ${opts.checkpoint.filesChanged} 个文件）`
        : "";
    title = `回滚工作区到第 ${opts.checkpoint.turnIndex} 轮快照？`;
    description = `将使用 Git 时光机原子恢复工作区到此轮结束时的状态${filesHint}，后续轮次的对话与代码变更将被回退。`;
    detail = `Turn ${opts.checkpoint.turnIndex} · ${opts.checkpoint.commitOid.slice(0, 7)} (${opts.checkpoint.refName})`;
  } else if (!hasWorktree) {
    mode = "chat_only";
    const targetDesc =
      targetTurnIndex === 0
        ? "会话初始状态（将撤回第 1 轮起的对话记录）"
        : `第 ${targetTurnIndex} 轮结束状态（将撤回其后的对话记录）`;
    title = targetTurnIndex === 0 ? "回退到会话初始状态？" : `仅回退至第 ${targetTurnIndex} 轮？`;
    description = `系统将回滚会话对话记录至${targetDesc}，不会自动重新发送。`;
  } else if (targetRefName) {
    mode = "worktree_with_checkpoint";
    const targetDesc =
      targetTurnIndex === 0
        ? "初始 HEAD 基线（将撤销第 1 轮起的代码与对话变更）"
        : `第 ${targetTurnIndex} 轮结束状态（将撤销其后的代码与对话变更）`;
    title = targetTurnIndex === 0 ? "回退至初始 HEAD 基线？" : `回退至第 ${targetTurnIndex} 轮？`;
    description = `系统将原子回滚会话状态与 Git 工作区至${targetDesc}，不会自动重新发送。`;
    detail = `Turn ${targetTurnIndex} · ${targetRefName}`;
  } else {
    mode = "worktree_missing_checkpoint";
    title = `仅回退对话至第 ${targetTurnIndex} 轮？`;
    description = `第 ${targetTurnIndex} 轮无代码快照，本次仅回滚对话至第 ${targetTurnIndex} 轮结束状态、工作区文件保持不变，不会自动重新发送。`;
  }

  if (opts.sessionStatus === "awaiting_approval") {
    description += "（当前待处理的高危操作审批将被自动取消。）";
  }

  if (!detail && opts.recalledTurn?.text) {
    const clean = opts.recalledTurn.text.trim();
    detail = clean.length > 120 ? `${clean.slice(0, 120)}…` : clean;
  }

  return {
    mode,
    hasWorktree,
    targetTurnIndex,
    ...(targetRefName ? { targetRefName } : {}),
    payload,
    recalledTurn: opts.recalledTurn ?? null,
    confirm: {
      title,
      description,
      ...(detail ? { detail } : {}),
      confirmLabel: "确认回滚",
      variant: "danger",
    },
  };
}

export function formatRollbackOnlySuccessToast(
  targetTurnIndex: number,
  opts: {
    restored?: RollbackRestoreSummary;
    backfilled: boolean;
    hasCheckpoint?: boolean;
  },
): string {
  const backfillSuffix = opts.backfilled ? "，并将撤回消息回填至输入框" : "";
  if (opts.restored?.reason === "no_checkpoint_for_turn") {
    return `已回滚对话至第 ${targetTurnIndex} 轮${backfillSuffix}（该轮无代码快照，工作区文件保持不变）`;
  }
  if (opts.hasCheckpoint) {
    return `工作区已原子恢复到第 ${targetTurnIndex} 轮快照${backfillSuffix}`;
  }
  return `已回退至第 ${targetTurnIndex} 轮${backfillSuffix}`;
}

export async function executeRollbackOnly(opts: {
  targetTurnIndex: number;
  backfillToComposer: boolean;
  recalledTurn: RecalledTurnMessage | null;
  hasCheckpoint?: boolean;
  performRollback: () => Promise<RollbackSessionResponse | void>;
  onRollbackSucceeded: () => void;
  onBackfillComposer: (recalled: RecalledTurnMessage) => void;
  onSuccessToast: (message: string) => void;
  onErrorToast: (message: string) => void;
}): Promise<{ rolledBack: boolean; backfilled: boolean }> {
  try {
    const res = await opts.performRollback();
    opts.onRollbackSucceeded();
    const shouldBackfill = Boolean(opts.backfillToComposer && opts.recalledTurn);
    if (shouldBackfill && opts.recalledTurn) {
      opts.onBackfillComposer(opts.recalledTurn);
    }
    opts.onSuccessToast(
      formatRollbackOnlySuccessToast(opts.targetTurnIndex, {
        restored: res && typeof res === "object" ? res.restored : undefined,
        backfilled: shouldBackfill,
        hasCheckpoint: opts.hasCheckpoint,
      }),
    );
    return { rolledBack: true, backfilled: shouldBackfill };
  } catch (err) {
    opts.onErrorToast(err instanceof Error ? err.message : "回滚失败");
    return { rolledBack: false, backfilled: false };
  }
}
