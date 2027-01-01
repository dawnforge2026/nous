import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import "@git-diff-view/react/styles/diff-view-pure.css";
import "../styles/diff-studio.css";
import * as Popover from "@radix-ui/react-popover";
import { useImeCompositionGuard } from "../lib/ime.js";
import {
  DiffModeEnum,
  DiffView,
  DiffViewWithMultiSelect,
  SplitSide,
  type DiffViewWithMultiSelectProps,
  type DiffViewWithMultiSelectRef,
  type MultiSelectResult,
} from "@git-diff-view/react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Columns2,
  FileCode2,
  Folder,
  FolderOpen,
  GitCommitHorizontal,
  Info,
  List,
  ListTree,
  Loader2,
  MessageSquarePlus,
  MessageSquareText,
  Minus,
  Pencil,
  Plus,
  RotateCcw,
  Rows2,
  Search,
  Send,
  Sparkles,
  Trash2,
  Undo2,
  WrapText,
  X,
} from "lucide-react";
import { splitUnifiedDiffByFile, type UnifiedDiffFile } from "../lib/chat-stream.js";
import {
  buildExtendDataForFile,
  clearDiffReviewComments,
  extractDiffCodeSnippet,
  formatDiffLineRange,
  formatDiffReviewPrompt,
  loadDiffReviewComments,
  saveDiffReviewComments,
  type DiffReviewComment,
  type DiffReviewDispatchMode,
  type DiffReviewSide,
} from "../lib/diff-review.js";
import { useConfirm } from "./ConfirmDialog.js";
import {
  buildDiffFileTree,
  filterDiffFileEntries,
  getDiffPathBaseName,
  resolveDiffFileStatus,
  type DiffFileTreeEntry,
  type DiffFileTreeNode,
} from "./inspector/diff-file-tree.js";

const AUTO_COLLAPSE_LINE_THRESHOLD = 400;
export const LARGE_DIFF_FILE_COUNT_THRESHOLD = 20;
export const LARGE_DIFF_TOTAL_LINES_THRESHOLD = 1500;
export const LARGE_DIFF_FIRST_FILE_MAX_LINES = 500;
export const LARGE_DIFF_SINGLE_FILE_HIGHLIGHT_LIMIT = 1000;
export const EXPAND_ALL_CONFIRM_FILE_THRESHOLD = 30;

const LOCKFILE_RE =
  /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.lock|poetry\.lock|composer\.lock|Gemfile\.lock|Podfile\.lock|go\.sum)$|\.(?:min\.js|min\.css|map)$/i;

type DiffWidgetHook = Parameters<
  NonNullable<DiffViewWithMultiSelectProps<DiffReviewComment[]>["onCreateUseWidgetHook"]>
>[0];

export function shouldAutoCollapseDiffFile(file: UnifiedDiffFile): boolean {
  if (file.isBinary) return false;
  if (LOCKFILE_RE.test(file.fileName)) return true;
  const lines = file.lineCount ?? file.additions + file.deletions;
  return lines > AUTO_COLLAPSE_LINE_THRESHOLD;
}

/**
 * Returns true when a diff exceeds OOM-safe auto-mount thresholds
 * (`files.length > 20 || totalChangedLines > 1500`).
 */
export function isLargeDiff(files: readonly UnifiedDiffFile[]): boolean {
  if (files.length > LARGE_DIFF_FILE_COUNT_THRESHOLD) return true;
  let totalChangedLines = 0;
  for (const f of files) {
    totalChangedLines += f.additions + f.deletions;
    if (totalChangedLines > LARGE_DIFF_TOTAL_LINES_THRESHOLD) return true;
  }
  return false;
}

/**
 * Computes stable per-file React/state keys (`file.fileName` for first occurrence,
 * `${file.fileName}#${occurrence}` only when duplicate filenames appear) so silent diff
 * refreshes that insert or remove earlier files never shift indices or unmount open composers.
 */
export function computeStableDiffFileKeys(
  files: readonly Pick<UnifiedDiffFile, "fileName">[],
): string[] {
  const seenCounts = new Map<string, number>();
  return files.map((file) => {
    const count = seenCounts.get(file.fileName) ?? 0;
    seenCounts.set(file.fileName, count + 1);
    return count === 0 ? file.fileName : `${file.fileName}#${count}`;
  });
}

/**
 * Removes only `idsToRemove` from persisted `sessionStorage` review comments for
 * `(hubUrl, sessionId)`, preserving any comments added while an async send/clear was in-flight.
 */
export function removeDiffReviewCommentIdsFromStorage(
  hubUrl: string | undefined,
  sessionId: string,
  idsToRemove: ReadonlySet<string>,
): DiffReviewComment[] {
  const stored = loadDiffReviewComments(hubUrl, sessionId);
  const remaining = stored.filter((c) => !idsToRemove.has(c.id));
  if (remaining.length === 0) {
    clearDiffReviewComments(hubUrl, sessionId);
  } else {
    saveDiffReviewComments(hubUrl, sessionId, remaining);
  }
  return remaining;
}

/**
 * Computes default expanded file keys using `computeStableDiffFileKeys(files)`:
 * - For large diffs (`files.length > 20 || totalChangedLines > 1500`), collapses ALL files by default
 *   except optionally the first file if it has `< 500` lines and is not a binary/lockfile,
 *   ensuring `<DiffView>` mounts strictly on demand (PR-A-P0-1).
 * - For normal diffs, expands every file that is not auto-collapsed by lockfile/single-file line rules.
 */
export function computeDefaultExpandedFileKeys(files: readonly UnifiedDiffFile[]): Set<string> {
  const expanded = new Set<string>();
  if (files.length === 0) return expanded;

  const stableKeys = computeStableDiffFileKeys(files);

  if (isLargeDiff(files)) {
    const first = files[0]!;
    const firstLines = Math.max(first.additions + first.deletions, first.lineCount ?? 0);
    if (
      !first.isBinary &&
      !LOCKFILE_RE.test(first.fileName) &&
      firstLines < LARGE_DIFF_FIRST_FILE_MAX_LINES
    ) {
      expanded.add(stableKeys[0]!);
    }
    return expanded;
  }

  for (let idx = 0; idx < files.length; idx++) {
    const f = files[idx]!;
    if (!shouldAutoCollapseDiffFile(f)) {
      expanded.add(stableKeys[idx]!);
    }
  }
  return expanded;
}

/**
 * Disables expensive syntax highlighting by default when a single file exceeds 1000 changed lines;
 * users can explicitly enable highlighting via the file header toggle (PR-A-P0-1).
 */
export function shouldDisableSyntaxHighlightByDefault(file: UnifiedDiffFile): boolean {
  if (file.isBinary) return false;
  const changedLines = file.additions + file.deletions;
  return changedLines > LARGE_DIFF_SINGLE_FILE_HIGHLIGHT_LIMIT;
}

/**
 * Formats an accurate large-diff guard banner message depending on whether file #1
 * was auto-expanded (`defaultExpandedCount > 0`) or all files were collapsed (`0`).
 */
export function formatLargeDiffBannerText(fileCount: number, defaultExpandedCount: number): string {
  if (defaultExpandedCount > 0) {
    return `大变更性能保护已启用：默认仅展开首个文件，其余按需点击渲染（共 ${fileCount} 个文件）。`;
  }
  return `大变更性能保护已启用：默认全部折叠，点击文件名按需渲染（共 ${fileCount} 个文件）。`;
}

interface InlineReviewComposerProps {
  filePath: string;
  side: DiffReviewSide;
  startLine: number;
  endLine: number;
  onSubmit: (body: string) => void;
  onCancel: () => void;
}

function InlineReviewComposer({
  filePath,
  side,
  startLine,
  endLine,
  onSubmit,
  onCancel,
}: InlineReviewComposerProps) {
  const [draft, setDraft] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const draftIme = useImeCompositionGuard();

  useEffect(() => {
    textareaRef.current?.focus();
  }, []);

  const rangeLabel = formatDiffLineRange(startLine, endLine, side);
  const canSubmit = draft.trim().length > 0;

  const commit = () => {
    const clean = draft.trim();
    if (!clean) return;
    onSubmit(clean);
  };

  return (
    <div
      className="nous-diff-review-composer"
      data-testid="diff-review-inline-composer"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="nous-diff-review-header">
        <span className="nous-diff-review-range-pill mono">
          <MessageSquarePlus size={11} />
          <span>{rangeLabel}</span>
        </span>
        <span className="nous-diff-review-file-hint mono" title={filePath}>
          {filePath}
        </span>
      </div>
      <textarea
        ref={textareaRef}
        className="ui-textarea nous-diff-review-textarea"
        rows={3}
        value={draft}
        placeholder="输入代码 Review 批注或修改要求… (⌘/Ctrl+Enter 添加，Esc 取消)"
        onChange={(e) => setDraft(e.target.value)}
        {...draftIme.compositionProps}
        onKeyDown={(e) => {
          if (draftIme.isImeEnterOrComposing(e)) return;
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
            e.preventDefault();
            e.stopPropagation();
            commit();
            return;
          }
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onCancel();
          }
        }}
      />
      <div className="nous-diff-review-actions">
        <span className="nous-diff-review-shortcut">⌘/Ctrl+Enter 保存 · Esc 取消</span>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <button type="button" className="ui-btn ui-btn-ghost ui-btn-xs" onClick={onCancel}>
            取消
          </button>
          <button
            type="button"
            className="ui-btn ui-btn-primary ui-btn-xs"
            disabled={!canSubmit}
            onClick={commit}
          >
            <Check size={12} />
            <span>添加批注</span>
          </button>
        </div>
      </div>
    </div>
  );
}

interface InlineReviewCommentListProps {
  comments: readonly DiffReviewComment[];
  onEdit: (commentId: string, nextBody: string) => void;
  onDelete: (commentId: string) => void;
}

function InlineReviewCommentList({
  comments,
  onEdit,
  onDelete,
}: InlineReviewCommentListProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const editIme = useImeCompositionGuard();

  if (comments.length === 0) return null;

  return (
    <div className="nous-diff-review-list" onClick={(e) => e.stopPropagation()}>
      {comments.map((comment) => {
        const isEditing = editingId === comment.id;
        const rangeLabel = formatDiffLineRange(comment.startLine, comment.endLine, comment.side);

        return (
          <div key={comment.id} className="nous-diff-review-card" data-testid="diff-review-comment-card">
            <div className="nous-diff-review-card-top">
              <span className="nous-diff-review-range-pill mono">
                <MessageSquareText size={11} />
                <span>{rangeLabel}</span>
              </span>
              {!isEditing && (
                <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    title="编辑批注"
                    onClick={() => {
                      setEditingId(comment.id);
                      setEditDraft(comment.body);
                    }}
                  >
                    <Pencil size={11} />
                    <span>编辑</span>
                  </button>
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    title="删除批注"
                    aria-label="删除批注"
                    style={{ color: "var(--status-danger)" }}
                    onClick={() => onDelete(comment.id)}
                  >
                    <Trash2 size={11} />
                  </button>
                </div>
              )}
            </div>

            {isEditing ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 6 }}>
                <textarea
                  className="ui-textarea nous-diff-review-textarea"
                  rows={3}
                  autoFocus
                  value={editDraft}
                  onChange={(e) => setEditDraft(e.target.value)}
                  {...editIme.compositionProps}
                  onKeyDown={(e) => {
                    if (editIme.isImeEnterOrComposing(e)) return;
                    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                      e.preventDefault();
                      e.stopPropagation();
                      const clean = editDraft.trim();
                      if (clean) {
                        onEdit(comment.id, clean);
                        setEditingId(null);
                      }
                      return;
                    }
                    if (e.key === "Escape") {
                      e.preventDefault();
                      e.stopPropagation();
                      setEditingId(null);
                    }
                  }}
                />
                <div className="nous-diff-review-actions">
                  <span className="nous-diff-review-shortcut">⌘/Ctrl+Enter 保存 · Esc 取消</span>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      onClick={() => setEditingId(null)}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="ui-btn ui-btn-primary ui-btn-xs"
                      disabled={!editDraft.trim()}
                      onClick={() => {
                        const clean = editDraft.trim();
                        if (!clean) return;
                        onEdit(comment.id, clean);
                        setEditingId(null);
                      }}
                    >
                      <Check size={12} />
                      <span>保存</span>
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <div className="nous-diff-review-card-body">{comment.body}</div>
            )}
          </div>
        );
      })}
    </div>
  );
}

interface ReviewableDiffFileBodyProps {
  file: UnifiedDiffFile;
  theme: "light" | "dark";
  splitMode: boolean;
  highlightEnabled: boolean;
  wrapLines: boolean;
  reviewEnabled: boolean;
  fileComments: readonly DiffReviewComment[];
  onAddComment: (input: {
    file: UnifiedDiffFile;
    side: DiffReviewSide;
    startLine: number;
    endLine: number;
    body: string;
  }) => void;
  onEditComment: (commentId: string, nextBody: string) => void;
  onDeleteComment: (commentId: string) => void;
}

const ReviewableDiffFileBody = memo(function ReviewableDiffFileBody({
  file,
  theme,
  splitMode,
  highlightEnabled,
  wrapLines,
  reviewEnabled,
  fileComments,
  onAddComment,
  onEditComment,
  onDeleteComment,
}: ReviewableDiffFileBodyProps) {
  const multiSelectRef = useRef<DiffViewWithMultiSelectRef | null>(null);
  const widgetHookRef = useRef<DiffWidgetHook | null>(null);

  const diffData = useMemo(
    () => ({
      oldFile: {
        fileName: file.oldFileName || file.fileName,
        fileLang: file.fileLang,
      },
      newFile: { fileName: file.fileName, fileLang: file.fileLang },
      hunks: file.hunks,
    }),
    [file],
  );

  // CRITICAL `@git-diff-view/react@0.1.8` invariant:
  // ALWAYS return `{ oldFile: {}, newFile: {} }` (never `undefined`) so deleting the last comment
  // cleanly clears the library's internal reactivity store.
  const extendData = useMemo(
    () => buildExtendDataForFile(fileComments, file.fileName),
    [fileComments, file.fileName],
  );

  const clearMultiSelection = useCallback(() => {
    multiSelectRef.current?.clearSelection();
    multiSelectRef.current?.setPreselectedLines({ old: [], new: [] });
  }, []);

  const handleCreateUseWidgetHook = useCallback((hook: DiffWidgetHook) => {
    widgetHookRef.current = hook;
  }, []);

  const handleMultiSelectComplete = useCallback((result: MultiSelectResult) => {
    if (result.range.endLineNumber <= result.range.startLineNumber) return;
    const targetSide = result.range.side === "old" ? SplitSide.old : SplitSide.new;
    const anchorLine = result.range.endLineNumber;
    // Defer via queueMicrotask because DiffViewWithMultiSelect calls onMultiSelectComplete
    // right BEFORE updating its internal multiResultRef with the final selected range.
    queueMicrotask(() => {
      widgetHookRef.current?.getReadonlyState().setWidget({
        side: targetSide,
        lineNumber: anchorLine,
      });
    });
  }, []);

  const renderWidgetLine = useCallback(
    ({
      lineNumber,
      fromLineNumber,
      side,
      onClose,
    }: {
      lineNumber: number;
      fromLineNumber: number;
      side: SplitSide;
      onClose: () => void;
    }) => {
      const reviewSide: DiffReviewSide = side === SplitSide.old ? "old" : "new";
      const safeEnd =
        Number.isFinite(lineNumber) && lineNumber >= 1 ? Math.floor(lineNumber) : 1;
      const safeStart =
        Number.isFinite(fromLineNumber) && fromLineNumber >= 1
          ? Math.floor(fromLineNumber)
          : safeEnd;
      const startLine = Math.min(safeStart, safeEnd);
      const endLine = Math.max(safeStart, safeEnd);

      const handleClose = () => {
        onClose();
        clearMultiSelection();
      };

      return (
        <InlineReviewComposer
          filePath={file.fileName}
          side={reviewSide}
          startLine={startLine}
          endLine={endLine}
          onSubmit={(body) => {
            onAddComment({
              file,
              side: reviewSide,
              startLine,
              endLine,
              body,
            });
            handleClose();
          }}
          onCancel={handleClose}
        />
      );
    },
    [file, onAddComment, clearMultiSelection],
  );

  const renderExtendLine = useCallback(
    ({ data }: { data: DiffReviewComment[] }) => {
      if (!Array.isArray(data) || data.length === 0) return null;
      return (
        <InlineReviewCommentList
          comments={data}
          onEdit={onEditComment}
          onDelete={onDeleteComment}
        />
      );
    },
    [onEditComment, onDeleteComment],
  );

  if (!reviewEnabled) {
    return (
      <DiffView
        data={diffData}
        diffViewTheme={theme}
        diffViewMode={splitMode ? DiffModeEnum.Split : DiffModeEnum.Unified}
        diffViewHighlight={highlightEnabled}
        diffViewFontSize={12}
        diffViewWrap={wrapLines}
      />
    );
  }

  return (
    <DiffViewWithMultiSelect<DiffReviewComment[]>
      ref={multiSelectRef}
      data={diffData}
      diffViewTheme={theme}
      diffViewMode={splitMode ? DiffModeEnum.Split : DiffModeEnum.Unified}
      diffViewHighlight={highlightEnabled}
      diffViewFontSize={12}
      diffViewWrap={wrapLines}
      enableMultiSelect={true}
      diffViewAddWidget={true}
      extendData={extendData}
      onCreateUseWidgetHook={handleCreateUseWidgetHook}
      onMultiSelectComplete={handleMultiSelectComplete}
      renderWidgetLine={renderWidgetLine}
      renderExtendLine={renderExtendLine}
    />
  );
});

export interface DiffViewerPanelProps {
  rawDiff: string;
  theme: "light" | "dark";
  loading?: boolean;
  /** True during silent background refreshes: keeps current diff & scroll intact and shows a subtle inline spinner. */
  refreshing?: boolean;
  error?: string | null;
  emptyMessage?: string;
  /** Optional merge-base commit OID returned for `vs_base` diffs (PR-A-P0-1). */
  mergeBaseOid?: string | null;
  /** Optional active base ref label shown alongside `mergeBaseOid` (e.g. `origin/release/v22.3.0`). */
  baseRefLabel?: string | null;
  /** Optional authoritative Git numstat totals (guarantees exact parity with Turn checkpoint cards even if diff bytes are truncated). */
  authoritativeStats?: {
    filesChanged: number;
    additions: number;
    deletions: number;
  } | null;
  /** True when backend truncated the diff body at its byte limit. */
  truncated?: boolean;
  targetTurnIndex?: number | null;
  targetRefName?: string | null;
  onRollback?: () => Promise<void>;
  rollingBack?: boolean;
  /** Active session ID enabling inline Diff review comments (P0-2). Omit for read-only Diff viewers. */
  reviewSessionId?: string | null;
  /** Current Hub URL used to namespace sessionStorage drafts cleanly across Hubs. */
  reviewHubUrl?: string;
  /** True when the active session has an in-flight turn (offers mid-run Steer vs new Turn dispatch). */
  reviewSessionRunning?: boolean;
  /** Human-readable diff scope label included in the formatted review prompt. */
  reviewContextLabel?: string;
  /** Optional git branch name included in the formatted review prompt. */
  reviewBranchName?: string | null;
  /** Optional per-file Stage/Unstage actions shown in working_tree / staged modes. */
  fileStageAction?: {
    resolveActionForFile: (filePath: string) => "stage" | "unstage" | null;
    busyPaths?: ReadonlySet<string>;
    onToggleFile: (filePath: string, action: "stage" | "unstage") => Promise<void> | void;
  } | null;
  /** Optional per-file safe Discard action (captures recoverable safety checkpoint first). */
  fileDiscardAction?: {
    canDiscardFile: (filePath: string) => boolean;
    isUntrackedFile?: (filePath: string) => boolean;
    busyPaths?: ReadonlySet<string>;
    onDiscardFile: (filePath: string, opts: { isUntracked: boolean }) => Promise<void> | void;
  } | null;
  /** Dispatches formatted Markdown review comments to the active Agent session; resolves `true` on success. */
  onSendReviewComments?: (payload: {
    markdown: string;
    commentCount: number;
    mode: DiffReviewDispatchMode;
  }) => Promise<boolean>;
}

const EMPTY_COMMENT_LIST: readonly DiffReviewComment[] = [];

export function DiffViewerPanel({
  rawDiff,
  theme,
  loading = false,
  refreshing = false,
  error = null,
  emptyMessage,
  mergeBaseOid = null,
  baseRefLabel = null,
  authoritativeStats = null,
  truncated = false,
  targetTurnIndex = null,
  targetRefName = null,
  onRollback,
  rollingBack = false,
  reviewSessionId = null,
  reviewHubUrl,
  reviewSessionRunning = false,
  reviewContextLabel,
  reviewBranchName = null,
  fileStageAction = null,
  fileDiscardAction = null,
  onSendReviewComments,
}: DiffViewerPanelProps) {
  const confirm = useConfirm();
  const [splitMode, setSplitMode] = useState(false);
  const [wrapLines, setWrapLines] = useState(true);
  const [fileListOpen, setFileListOpen] = useState(true);
  const [fileViewMode, setFileViewMode] = useState<"tree" | "flat">("tree");
  const [fileFilterQuery, setFileFilterQuery] = useState("");
  const [collapsedFolders, setCollapsedFolders] = useState<Record<string, boolean>>({});
  const [activeFileKey, setActiveFileKey] = useState<string | null>(null);
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({});
  const [highlightOverrides, setHighlightOverrides] = useState<Record<string, boolean>>({});
  const cardRefs = useRef<Record<string, HTMLDivElement | null>>({});

  // Inline review comments state (P0-2)
  const reviewEnabled = Boolean(reviewSessionId && onSendReviewComments);
  const [reviewComments, setReviewComments] = useState<DiffReviewComment[]>(() =>
    reviewSessionId ? loadDiffReviewComments(reviewHubUrl, reviewSessionId) : [],
  );
  const [dispatchMode, setDispatchMode] = useState<DiffReviewDispatchMode>(() =>
    reviewSessionRunning ? "steer" : "turn",
  );
  const [sendingReview, setSendingReview] = useState(false);
  const [reviewPopoverOpen, setReviewPopoverOpen] = useState(false);

  const activeReviewKey = `${reviewHubUrl ?? ""}::${reviewSessionId ?? ""}`;
  const activeKeyRef = useRef(activeReviewKey);
  activeKeyRef.current = activeReviewKey;

  // Reload sessionStorage drafts cleanly whenever session or Hub changes
  useEffect(() => {
    setSendingReview(false);
    if (!reviewSessionId) {
      setReviewComments([]);
      setReviewPopoverOpen(false);
      return;
    }
    setReviewComments(loadDiffReviewComments(reviewHubUrl, reviewSessionId));
    setReviewPopoverOpen(false);
  }, [reviewHubUrl, reviewSessionId]);

  // Default to mid-run Steer when session transitions to running, and back to Turn when idle
  useEffect(() => {
    setDispatchMode(reviewSessionRunning ? "steer" : "turn");
  }, [reviewSessionRunning]);

  const files = useMemo(() => splitUnifiedDiffByFile(rawDiff), [rawDiff]);
  const fileKeys = useMemo(() => computeStableDiffFileKeys(files), [files]);
  const totals = useMemo(
    () =>
      files.reduce(
        (acc, f) => ({ additions: acc.additions + f.additions, deletions: acc.deletions + f.deletions }),
        { additions: 0, deletions: 0 },
      ),
    [files],
  );
  const displayFilesCount = authoritativeStats?.filesChanged ?? files.length;
  const displayAdditions = authoritativeStats?.additions ?? totals.additions;
  const displayDeletions = authoritativeStats?.deletions ?? totals.deletions;

  const largeDiffMode = useMemo(() => isLargeDiff(files), [files]);
  const defaultExpandedKeys = useMemo(() => computeDefaultExpandedFileKeys(files), [files]);

  const commentsByFile = useMemo(() => {
    const map = new Map<string, DiffReviewComment[]>();
    for (const c of reviewComments) {
      const list = map.get(c.filePath);
      if (list) list.push(c);
      else map.set(c.filePath, [c]);
    }
    return map;
  }, [reviewComments]);

  const fileKeyByPath = useMemo(() => {
    const map = new Map<string, string>();
    files.forEach((f, idx) => {
      if (!map.has(f.fileName)) {
        map.set(f.fileName, fileKeys[idx]!);
      }
    });
    return map;
  }, [files, fileKeys]);

  // Prune stale collapse/highlight overrides when files are removed/cleared, preserving user state across silent updates
  useEffect(() => {
    if (files.length === 0) {
      setExpandedOverrides((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      setHighlightOverrides((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      return;
    }
    const validKeys = new Set(fileKeys);
    setExpandedOverrides((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((k) => validKeys.has(k))) return prev;
      const next: Record<string, boolean> = {};
      for (const k of keys) {
        if (validKeys.has(k)) next[k] = prev[k]!;
      }
      return next;
    });
    setHighlightOverrides((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((k) => validKeys.has(k))) return prev;
      const next: Record<string, boolean> = {};
      for (const k of keys) {
        if (validKeys.has(k)) next[k] = prev[k]!;
      }
      return next;
    });
  }, [files.length, fileKeys]);

  const isFileExpanded = (key: string): boolean => {
    if (key in expandedOverrides) return Boolean(expandedOverrides[key]);
    return defaultExpandedKeys.has(key);
  };

  const isFileHighlightEnabled = (file: UnifiedDiffFile, key: string): boolean => {
    if (key in highlightOverrides) return Boolean(highlightOverrides[key]);
    return !shouldDisableSyntaxHighlightByDefault(file);
  };

  const toggleFile = (key: string) => {
    setExpandedOverrides((prev) => ({
      ...prev,
      [key]: !isFileExpanded(key),
    }));
  };

  const toggleFileHighlight = (file: UnifiedDiffFile, key: string) => {
    setHighlightOverrides((prev) => ({
      ...prev,
      [key]: !isFileHighlightEnabled(file, key),
    }));
  };

  const handleExpandAll = async (expand: boolean) => {
    if (expand && files.length > EXPAND_ALL_CONFIRM_FILE_THRESHOLD) {
      const ok = await confirm({
        title: `确认全部展开 ${files.length} 个文件？`,
        description: `当前 Diff 包含 ${displayFilesCount} 个变更文件（+${displayAdditions} / -${displayDeletions} 行）。一次性渲染全部文件可能显著增加内存占用并造成页面短暂卡顿，建议按需点击单个文件展开查看。`,
        confirmLabel: "仍要全部展开",
        cancelLabel: "保持折叠",
      });
      if (!ok) return;
    }
    const next: Record<string, boolean> = {};
    fileKeys.forEach((key) => {
      next[key] = expand;
    });
    setExpandedOverrides(next);
  };

  const scrollToFile = useCallback((key: string) => {
    setActiveFileKey(key);
    setExpandedOverrides((prev) => ({ ...prev, [key]: true }));
    window.requestAnimationFrame(() => {
      cardRefs.current[key]?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }, []);

  const fileTreeEntries = useMemo<DiffFileTreeEntry[]>(
    () =>
      files.map((file, idx) => {
        const key = fileKeys[idx]!;
        return {
          key,
          fileName: file.fileName,
          ...(file.oldFileName ? { oldFileName: file.oldFileName } : {}),
          baseName: getDiffPathBaseName(file.fileName),
          status: resolveDiffFileStatus(file),
          additions: file.additions,
          deletions: file.deletions,
          ...(file.isBinary ? { isBinary: true } : {}),
          commentCount: reviewEnabled ? (commentsByFile.get(file.fileName)?.length ?? 0) : 0,
        };
      }),
    [files, fileKeys, reviewEnabled, commentsByFile],
  );

  const filteredFileEntries = useMemo(
    () => (files.length >= 6 ? filterDiffFileEntries(fileTreeEntries, fileFilterQuery) : fileTreeEntries),
    [files.length, fileTreeEntries, fileFilterQuery],
  );

  const fileTreeNodes = useMemo(
    () => buildDiffFileTree(filteredFileEntries),
    [filteredFileEntries],
  );

  const toggleDiffTreeFolder = useCallback((folderId: string) => {
    setCollapsedFolders((prev) => ({ ...prev, [folderId]: !prev[folderId] }));
  }, []);

  const handleAddReviewComment = useCallback(
    (input: {
      file: UnifiedDiffFile;
      side: DiffReviewSide;
      startLine: number;
      endLine: number;
      body: string;
    }) => {
      if (!reviewSessionId) return;
      const cleanBody = input.body.trim();
      if (!cleanBody) return;
      const now = Date.now();
      const lo = Math.max(1, Math.min(input.startLine, input.endLine));
      const hi = Math.max(lo, Math.max(input.startLine, input.endLine));
      const snippet = extractDiffCodeSnippet(input.file.hunks, input.side, lo, hi);
      const nextComment: DiffReviewComment = {
        id: `drc_${now}_${Math.random().toString(36).slice(2, 7)}`,
        sessionId: reviewSessionId,
        filePath: input.file.fileName,
        ...(input.file.oldFileName && input.file.oldFileName !== input.file.fileName
          ? { oldFilePath: input.file.oldFileName }
          : {}),
        fileLang: input.file.fileLang || "plaintext",
        side: input.side,
        startLine: lo,
        endLine: hi,
        codeSnippet: snippet,
        body: cleanBody,
        createdAt: now,
        updatedAt: now,
      };
      setReviewComments((prev) => {
        const next = [...prev, nextComment];
        saveDiffReviewComments(reviewHubUrl, reviewSessionId, next);
        return next;
      });
    },
    [reviewHubUrl, reviewSessionId],
  );

  const handleEditReviewComment = useCallback(
    (commentId: string, nextBody: string) => {
      if (!reviewSessionId) return;
      const cleanBody = nextBody.trim();
      if (!cleanBody) return;
      const now = Date.now();
      setReviewComments((prev) => {
        const next = prev.map((c) =>
          c.id === commentId ? { ...c, body: cleanBody, updatedAt: now } : c,
        );
        saveDiffReviewComments(reviewHubUrl, reviewSessionId, next);
        return next;
      });
    },
    [reviewHubUrl, reviewSessionId],
  );

  const handleDeleteReviewComment = useCallback(
    (commentId: string) => {
      if (!reviewSessionId) return;
      setReviewComments((prev) => {
        const next = prev.filter((c) => c.id !== commentId);
        saveDiffReviewComments(reviewHubUrl, reviewSessionId, next);
        return next;
      });
    },
    [reviewHubUrl, reviewSessionId],
  );

  const handleClearAllReviewComments = useCallback(async () => {
    if (!reviewSessionId || reviewComments.length === 0) return;
    const capturedHubUrl = reviewHubUrl;
    const capturedSessionId = reviewSessionId;
    const capturedKey = activeReviewKey;
    const capturedIds = new Set(reviewComments.map((c) => c.id));
    const ok = await confirm({
      title: `清空全部 ${capturedIds.size} 条 Review 批注？`,
      description: "清空后将移除当前会话尚未发送的所有行内 Diff 批注草稿，此操作不可撤销。",
      confirmLabel: "清空全部",
      variant: "danger",
    });
    if (!ok) return;
    const remaining = removeDiffReviewCommentIdsFromStorage(
      capturedHubUrl,
      capturedSessionId,
      capturedIds,
    );
    if (activeKeyRef.current === capturedKey) {
      setReviewComments((prev) => prev.filter((c) => !capturedIds.has(c.id)));
      if (remaining.length === 0) {
        setReviewPopoverOpen(false);
      }
    }
  }, [activeReviewKey, confirm, reviewComments, reviewHubUrl, reviewSessionId]);

  const handleSendReviewComments = useCallback(async () => {
    if (!reviewEnabled || !reviewSessionId || !onSendReviewComments) return;
    if (reviewComments.length === 0 || sendingReview) return;

    const capturedHubUrl = reviewHubUrl;
    const capturedSessionId = reviewSessionId;
    const capturedKey = activeReviewKey;
    const commentsSnapshot = [...reviewComments];
    const sentIds = new Set(commentsSnapshot.map((c) => c.id));

    const markdown = formatDiffReviewPrompt({
      comments: commentsSnapshot,
      diffContextLabel: reviewContextLabel,
      branchName: reviewBranchName,
      mergeBaseOid,
    });
    if (!markdown) return;

    const mode: DiffReviewDispatchMode = reviewSessionRunning ? dispatchMode : "turn";
    setSendingReview(true);
    try {
      const ok = await onSendReviewComments({
        markdown,
        commentCount: commentsSnapshot.length,
        mode,
      });
      // Clear-on-success invariant: remove ONLY sentIds from storage & active session state
      if (ok) {
        const remaining = removeDiffReviewCommentIdsFromStorage(
          capturedHubUrl,
          capturedSessionId,
          sentIds,
        );
        if (activeKeyRef.current === capturedKey) {
          setReviewComments((prev) => prev.filter((c) => !sentIds.has(c.id)));
          if (remaining.length === 0) {
            setReviewPopoverOpen(false);
          }
        }
      }
    } catch {
      // Preserve all drafts on unexpected error; caller surfaces toast error
    } finally {
      if (activeKeyRef.current === capturedKey) {
        setSendingReview(false);
      }
    }
  }, [
    activeReviewKey,
    reviewEnabled,
    reviewSessionId,
    onSendReviewComments,
    reviewComments,
    sendingReview,
    reviewContextLabel,
    reviewBranchName,
    mergeBaseOid,
    reviewSessionRunning,
    dispatchMode,
    reviewHubUrl,
  ]);

  async function handleConfirmRollback() {
    if (!onRollback || targetTurnIndex === null || !targetRefName) return;
    const targetLabel = targetTurnIndex === 0 ? "初始 HEAD 基线" : `第 ${targetTurnIndex} 轮快照`;
    const ok = await confirm({
      title: `回滚工作区到${targetLabel}？`,
      description: `该操作将原子恢复工作区文件（当前 Diff 涉及 ${displayFilesCount} 个文件，+${displayAdditions} / -${displayDeletions}），并移除该轮之后新增的未跟踪文件。`,
      detail: `${targetLabel} · ${targetRefName}`,
      confirmLabel: "确认回滚",
      variant: "danger",
    });
    if (!ok) return;
    await onRollback();
  }

  const reviewActionBar =
    reviewEnabled && reviewComments.length > 0 ? (
    <div
      className="nous-diff-review-toolbar"
      data-testid="diff-review-toolbar"
    >
      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", minWidth: 0 }}>
        <Popover.Root open={reviewPopoverOpen} onOpenChange={setReviewPopoverOpen}>
          <Popover.Trigger asChild>
            <button
              type="button"
              className={`ui-btn ui-btn-xs ${reviewComments.length > 0 ? "ui-btn-ok" : ""}`}
              title={
                reviewComments.length > 0
                  ? `查看或管理 ${reviewComments.length} 条待发送 Review 批注`
                  : "悬停代码行点击 + 或拖动行号添加行内 Review 批注"
              }
            >
              <MessageSquareText size={12} />
              <span>待发批注</span>
              <span
                className={`ui-badge mono ${reviewComments.length > 0 ? "ui-badge-accent" : ""}`}
                style={{ fontSize: 10.5 }}
              >
                {reviewComments.length}
              </span>
            </button>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content
              className="radix-menu"
              sideOffset={6}
              align="start"
              style={{
                width: 340,
                maxWidth: "calc(100vw - 24px)",
                padding: 8,
                display: "flex",
                flexDirection: "column",
                gap: 6,
                zIndex: 70,
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  padding: "2px 4px 6px",
                  borderBottom: "1px solid var(--border-hairline)",
                }}
              >
                <span style={{ fontSize: 12, fontWeight: 600, color: "var(--text-primary)" }}>
                  待发送 Review 批注 ({reviewComments.length})
                </span>
                {reviewComments.length > 0 && (
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    style={{ color: "var(--status-danger)" }}
                    onClick={() => void handleClearAllReviewComments()}
                  >
                    <Trash2 size={11} />
                    <span>清空全部</span>
                  </button>
                )}
              </div>

              {reviewComments.length === 0 ? (
                <div style={{ padding: "10px 6px", fontSize: 12, color: "var(--text-muted)", lineHeight: 1.55 }}>
                  暂无批注。悬停任意代码行点击左侧 <strong>+</strong>，或按住行号拖选多行即可添加行内 Review 批注。
                </div>
              ) : (
                <div
                  style={{
                    maxHeight: 280,
                    overflowY: "auto",
                    display: "flex",
                    flexDirection: "column",
                    gap: 4,
                  }}
                >
                  {reviewComments.map((c) => {
                    const targetKey = fileKeyByPath.get(c.filePath);
                    return (
                      <div
                        key={c.id}
                        style={{
                          display: "flex",
                          alignItems: "flex-start",
                          justifyContent: "space-between",
                          gap: 6,
                          padding: "6px 8px",
                          borderRadius: "var(--radius-sm)",
                          border: "1px solid var(--border-hairline)",
                          background: "var(--bg-subtle)",
                        }}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            if (targetKey) {
                              scrollToFile(targetKey);
                              setReviewPopoverOpen(false);
                            }
                          }}
                          disabled={!targetKey}
                          title={targetKey ? `跳转到 ${c.filePath}` : `${c.filePath}（不在当前 Diff 视图中）`}
                          style={{
                            flex: 1,
                            minWidth: 0,
                            border: "none",
                            background: "transparent",
                            padding: 0,
                            textAlign: "left",
                            cursor: targetKey ? "pointer" : "default",
                            display: "flex",
                            flexDirection: "column",
                            gap: 3,
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                            <span
                              className="mono"
                              style={{
                                fontSize: 11,
                                fontWeight: 600,
                                color: "var(--text-primary)",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {c.filePath}
                            </span>
                            <span className="ui-badge ui-badge-accent mono" style={{ fontSize: 10, flexShrink: 0 }}>
                              {formatDiffLineRange(c.startLine, c.endLine, c.side)}
                            </span>
                          </div>
                          <div
                            style={{
                              fontSize: 11.5,
                              color: "var(--text-secondary)",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              display: "-webkit-box",
                              WebkitLineClamp: 2,
                              WebkitBoxOrient: "vertical",
                              lineHeight: 1.45,
                            }}
                          >
                            {c.body}
                          </div>
                        </button>
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          title="删除此批注"
                          aria-label="删除此批注"
                          style={{ color: "var(--status-danger)", flexShrink: 0 }}
                          onClick={() => handleDeleteReviewComment(c.id)}
                        >
                          <X size={12} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>

        {reviewComments.length === 0 && (
          <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
            悬停行号点击 + 或拖动多行添加 Review 批注
          </span>
        )}
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", flexShrink: 0 }}>
        {reviewSessionRunning && reviewComments.length > 0 && (
          <div className="nous-segmented" style={{ display: "inline-flex", gap: 2 }}>
            <button
              type="button"
              className="nous-segmented-item"
              data-active={dispatchMode === "steer" ? "true" : "false"}
              style={{ fontSize: 11, padding: "2px 7px" }}
              onClick={() => setDispatchMode("steer")}
              title="将批注作为运行中实时纠偏指令发给正在执行的 Agent（若已结束则自动回退为新一轮）"
            >
              实时纠偏
            </button>
            <button
              type="button"
              className="nous-segmented-item"
              data-active={dispatchMode === "turn" ? "true" : "false"}
              style={{ fontSize: 11, padding: "2px 7px" }}
              onClick={() => setDispatchMode("turn")}
              title="作为新对话轮次发送给 Agent"
            >
              新开一轮
            </button>
          </div>
        )}

        <button
          type="button"
          className="ui-btn ui-btn-primary ui-btn-xs"
          data-testid="diff-review-send-btn"
          disabled={reviewComments.length === 0 || sendingReview}
          onClick={() => void handleSendReviewComments()}
          title={
            reviewComments.length === 0
              ? "先在代码行上添加至少一条批注"
              : reviewSessionRunning && dispatchMode === "steer"
                ? `通过实时纠偏发送 ${reviewComments.length} 条 Review 批注给 Agent`
                : `一键将 ${reviewComments.length} 条 Review 批注发送给当前 Agent`
          }
        >
          {sendingReview ? <Loader2 size={12} className="animate-spin" /> : <Send size={12} />}
          <span>
            {sendingReview
              ? "发送中..."
              : reviewComments.length === 0
                ? "发送批注给 Agent"
                : reviewSessionRunning && dispatchMode === "steer"
                  ? `发送 ${reviewComments.length} 条批注 (纠偏)`
                  : `发送 ${reviewComments.length} 条批注给 Agent`}
          </span>
        </button>
      </div>
    </div>
  ) : null;

  // Only show full skeleton on initial load when no diff content is currently displayed
  if (loading && !rawDiff) {
    return (
      <div style={{ padding: 16, display: "flex", flexDirection: "column", gap: 10 }}>
        <div className="nous-skeleton" style={{ height: 22, width: "45%" }} />
        <div className="nous-skeleton" style={{ height: 110, width: "100%" }} />
        <div className="nous-skeleton" style={{ height: 90, width: "100%" }} />
      </div>
    );
  }

  if (error && files.length === 0) {
    return (
      <div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0 }}>
        {reviewComments.length > 0 && reviewActionBar}
        <div
          style={{
            margin: 14,
            padding: 12,
            borderRadius: "var(--radius-md)",
            background: "var(--status-danger-bg)",
            color: "var(--status-danger)",
            fontSize: 12,
          }}
        >
          {error}
        </div>
      </div>
    );
  }

  if (files.length === 0) {
    return (
      <div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0 }}>
        {reviewComments.length > 0 && reviewActionBar}
        <div style={{ padding: 24, textAlign: "center", color: "var(--text-muted)", fontSize: 13 }}>
          {emptyMessage ?? "当前对比区间内无文件变更。"}
        </div>
      </div>
    );
  }

  const allExpanded = fileKeys.every((key) => isFileExpanded(key));
  const showInlineRefreshSpinner = refreshing || (loading && Boolean(rawDiff));
  const shortMergeBase = mergeBaseOid?.trim() ? mergeBaseOid.trim().slice(0, 7) : null;

  return (
    <div className="nous-diff-studio-root">
      {/* Subtle inline warning when a silent background refresh fails while existing Diff stays rendered */}
      {error && (
        <div
          role="status"
          style={{
            padding: "6px 12px",
            borderBottom: "1px solid var(--border-hairline)",
            background: "var(--status-warn-bg)",
            color: "var(--status-warn)",
            fontSize: 12,
            display: "flex",
            alignItems: "center",
            gap: 6,
            flexShrink: 0,
          }}
        >
          <AlertTriangle size={13} style={{ flexShrink: 0 }} />
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            后台刷新失败（已保留上次 Diff）：{error}
          </span>
        </div>
      )}

      {/* Toolbar (Row B: 36px single-line Craft 3.0) */}
      <div
        data-testid="diff-viewer-toolbar"
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          height: "var(--inspector-diff-row-b-height, 36px)",
          minHeight: "var(--inspector-diff-row-b-height, 36px)",
          padding: "0 var(--inspector-bar-pad-x, 10px)",
          borderBottom: "1px solid var(--border-hairline)",
          background: "var(--bg-surface)",
          flexWrap: "nowrap",
          overflow: "hidden",
          flexShrink: 0,
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            fontSize: 11.5,
            minWidth: 0,
            overflow: "hidden",
            whiteSpace: "nowrap",
          }}
        >
          <span data-testid="diff-summary-files" style={{ fontWeight: 600, flexShrink: 0 }}>
            {displayFilesCount} 文件
          </span>
          <span
            data-testid="diff-summary-additions"
            className="mono"
            style={{ color: "var(--status-ok)", fontWeight: 600, flexShrink: 0 }}
          >
            +{displayAdditions}
          </span>
          <span
            data-testid="diff-summary-deletions"
            className="mono"
            style={{ color: "var(--status-danger)", fontWeight: 600, flexShrink: 0 }}
          >
            -{displayDeletions}
          </span>
          {(shortMergeBase || baseRefLabel) && (
            <span
              data-testid="diff-active-base-ref-badge"
              data-base-ref={baseRefLabel ?? ""}
              className="ui-badge mono"
              title={
                shortMergeBase
                  ? `三点对比基准${baseRefLabel ? ` (${baseRefLabel})` : ""} merge-base: ${mergeBaseOid}`
                  : `对比基准: ${baseRefLabel}`
              }
              style={{
                fontSize: 10.5,
                maxWidth: 150,
                overflow: "hidden",
                textOverflow: "ellipsis",
                flexShrink: 1,
              }}
            >
              <GitCommitHorizontal size={10.5} style={{ flexShrink: 0 }} />
              <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                {baseRefLabel && shortMergeBase
                  ? `${baseRefLabel} · ${shortMergeBase}`
                  : baseRefLabel
                    ? baseRefLabel
                    : `base ${shortMergeBase}`}
              </span>
            </span>
          )}
          {showInlineRefreshSpinner && (
            <Loader2
              size={12}
              className="animate-spin"
              style={{ color: "var(--text-muted)", flexShrink: 0 }}
              aria-label="后台刷新 Diff 中"
            />
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 3, flexShrink: 0, flexWrap: "nowrap" }}>
          {files.length > 1 && (
            <>
              <button
                type="button"
                data-testid="diff-toggle-filelist-btn"
                className={`ui-btn ui-btn-xs ${fileListOpen ? "ui-btn-selected" : "ui-btn-ghost"}`}
                onClick={() => setFileListOpen((v) => !v)}
                title="展开或收起变更文件目录"
                aria-label="文件列表"
              >
                <ListTree size={12} />
                <span>列表</span>
              </button>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                onClick={() => void handleExpandAll(!allExpanded)}
                title={allExpanded ? "全部折叠" : "全部展开"}
              >
                {allExpanded ? "折叠" : "展开"}
              </button>
            </>
          )}

          <button
            type="button"
            data-testid="diff-toggle-wrap-btn"
            className={`ui-btn ui-btn-xs ${wrapLines ? "ui-btn-selected" : "ui-btn-ghost"}`}
            onClick={() => setWrapLines((v) => !v)}
            title={wrapLines ? "关闭 Diff 自动换行" : "开启 Diff 自动换行"}
            aria-label="换行"
          >
            <WrapText size={12} />
            <span>换行</span>
          </button>

          <button
            type="button"
            data-testid="diff-toggle-split-btn"
            className={`ui-btn ui-btn-xs ${splitMode ? "ui-btn-selected" : "ui-btn-ghost"}`}
            onClick={() => setSplitMode((v) => !v)}
            title="切换并排 / 统一视图"
            aria-label={splitMode ? "统一视图" : "并排视图"}
          >
            {splitMode ? <Rows2 size={12} /> : <Columns2 size={12} />}
            <span>{splitMode ? "并排" : "统一"}</span>
          </button>

          {onRollback && targetTurnIndex !== null && targetRefName && (
            <button
              type="button"
              className="ui-btn ui-btn-danger ui-btn-xs"
              disabled={rollingBack}
              onClick={() => void handleConfirmRollback()}
              title="原子恢复工作区到此快照 (Edit from Here)"
            >
              <RotateCcw size={12} />
              <span>
                {rollingBack
                  ? "回滚中..."
                  : targetTurnIndex === 0
                    ? "回滚 HEAD"
                    : "回滚"}
              </span>
            </button>
          )}
        </div>
      </div>

      {/* Inline Review Comments Action Strip (P0-2) */}
      {reviewActionBar}

      {/* Left-Right Split Diff Studio Body (auto-stacks cleanly < 520px container width) */}
      <div
        className="nous-diff-split-body"
        data-testid="diff-split-layout"
        data-filelist-open={fileListOpen && files.length > 1 ? "true" : "false"}
      >
        {/* LEFT: Collapsible Hierarchical Directory Tree / Flat Changed-Files Explorer */}
        {fileListOpen && files.length > 1 && (
          <aside
            className="nous-diff-file-sidebar"
            data-testid="diff-file-sidebar"
            data-view-mode={fileViewMode}
            aria-label="变更文件导航"
          >
            <div className="nous-diff-file-sidebar-header">
              <span className="nous-diff-file-sidebar-title">
                变更文件 ({filteredFileEntries.length}
                {filteredFileEntries.length !== files.length ? `/${files.length}` : ""})
              </span>
              <button
                type="button"
                data-testid="diff-file-view-mode-toggle"
                data-view-mode={fileViewMode}
                className="nous-diff-file-view-toggle"
                onClick={() => setFileViewMode((m) => (m === "tree" ? "flat" : "tree"))}
                title={fileViewMode === "tree" ? "切换为平铺列表视图" : "切换为目录树视图"}
                aria-label={fileViewMode === "tree" ? "切换为平铺列表" : "切换为目录树"}
              >
                {fileViewMode === "tree" ? <ListTree size={11} /> : <List size={11} />}
                <span>{fileViewMode === "tree" ? "目录树" : "平铺"}</span>
              </button>
            </div>

            {files.length >= 6 && (
              <div className="nous-diff-file-filter-wrap">
                <Search size={11.5} className="nous-diff-file-filter-icon" />
                <input
                  type="text"
                  data-testid="diff-file-filter-input"
                  className="nous-diff-file-filter-input"
                  value={fileFilterQuery}
                  onChange={(e) => setFileFilterQuery(e.target.value)}
                  placeholder="筛选文件名或路径..."
                  aria-label="筛选变更文件"
                />
                {fileFilterQuery && (
                  <button
                    type="button"
                    className="nous-diff-file-filter-clear"
                    aria-label="清空文件筛选"
                    onClick={() => setFileFilterQuery("")}
                  >
                    <X size={10.5} />
                  </button>
                )}
              </div>
            )}

            <div className="nous-diff-file-sidebar-list" role="tree" aria-label="变更文件树">
              {filteredFileEntries.length === 0 ? (
                <div
                  style={{
                    padding: "14px 8px",
                    textAlign: "center",
                    fontSize: 11.5,
                    color: "var(--text-muted)",
                  }}
                >
                  无匹配文件
                </div>
              ) : fileViewMode === "tree" ? (
                (() => {
                  const renderNodes = (nodes: readonly DiffFileTreeNode[], depth: number): ReactNode =>
                    nodes.map((node) => {
                      const padLeft = 6 + depth * 12;
                      if (node.kind === "folder") {
                        const isCollapsed = Boolean(collapsedFolders[node.id]);
                        return (
                          <div key={node.id} role="treeitem" aria-expanded={!isCollapsed}>
                            <button
                              type="button"
                              data-testid="diff-tree-folder"
                              data-folder-path={node.fullPath}
                              data-collapsed={isCollapsed ? "true" : "false"}
                              className="nous-diff-tree-folder-row"
                              style={{ paddingLeft: padLeft }}
                              title={`${node.fullPath} (${node.fileCount} 个文件)`}
                              onClick={() => toggleDiffTreeFolder(node.id)}
                            >
                              <span className="nous-diff-tree-row-main">
                                {isCollapsed ? (
                                  <ChevronRight size={11.5} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                                ) : (
                                  <ChevronDown size={11.5} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                                )}
                                {isCollapsed ? (
                                  <Folder size={12} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                                ) : (
                                  <FolderOpen size={12} style={{ flexShrink: 0, color: "var(--accent-primary)" }} />
                                )}
                                <span className="nous-diff-tree-folder-name mono">{node.name}</span>
                              </span>
                              <span className="nous-diff-tree-folder-count">{node.fileCount}</span>
                            </button>
                            {!isCollapsed && node.children.length > 0 && (
                              <div role="group">{renderNodes(node.children, depth + 1)}</div>
                            )}
                          </div>
                        );
                      }

                      const entry = node.entry;
                      const isSelected = activeFileKey === entry.key;
                      return (
                        <button
                          key={node.id}
                          type="button"
                          role="treeitem"
                          aria-selected={isSelected}
                          data-testid="diff-tree-file"
                          data-file-path={entry.fileName}
                          data-file-status={entry.status}
                          data-active={isSelected ? "true" : "false"}
                          className="nous-diff-tree-file-row"
                          style={{ paddingLeft: padLeft + 10 }}
                          title={
                            entry.oldFileName && entry.oldFileName !== entry.fileName
                              ? `${entry.oldFileName} → ${entry.fileName}`
                              : entry.fileName
                          }
                          onClick={() => scrollToFile(entry.key)}
                        >
                          <span className="nous-diff-tree-row-main">
                            <span
                              className={`nous-diff-status-badge nous-diff-status-badge--${entry.status} mono`}
                              aria-label={`状态 ${entry.status}`}
                            >
                              {entry.status}
                            </span>
                            <span className="nous-diff-tree-file-name mono">{entry.baseName}</span>
                          </span>
                          <span className="nous-diff-tree-file-meta mono">
                            {(entry.commentCount ?? 0) > 0 && (
                              <span className="ui-badge ui-badge-accent" style={{ fontSize: 9.5, padding: "0 4px" }}>
                                {entry.commentCount}
                              </span>
                            )}
                            {entry.isBinary ? (
                              <span style={{ color: "var(--text-muted)" }}>Bin</span>
                            ) : (
                              <>
                                {entry.additions > 0 && (
                                  <span style={{ color: "var(--status-ok)" }}>+{entry.additions}</span>
                                )}
                                {entry.deletions > 0 && (
                                  <span style={{ color: "var(--status-danger)" }}>-{entry.deletions}</span>
                                )}
                              </>
                            )}
                          </span>
                        </button>
                      );
                    });
                  return renderNodes(fileTreeNodes, 0);
                })()
              ) : (
                filteredFileEntries.map((entry) => {
                  const isSelected = activeFileKey === entry.key;
                  return (
                    <button
                      key={entry.key}
                      type="button"
                      role="treeitem"
                      aria-selected={isSelected}
                      data-testid="diff-flat-file"
                      data-file-path={entry.fileName}
                      data-file-status={entry.status}
                      data-active={isSelected ? "true" : "false"}
                      className="nous-diff-tree-file-row"
                      style={{ paddingLeft: 7 }}
                      title={
                        entry.oldFileName && entry.oldFileName !== entry.fileName
                          ? `${entry.oldFileName} → ${entry.fileName}`
                          : entry.fileName
                      }
                      onClick={() => scrollToFile(entry.key)}
                    >
                      <span className="nous-diff-tree-row-main">
                        <span
                          className={`nous-diff-status-badge nous-diff-status-badge--${entry.status} mono`}
                          aria-label={`状态 ${entry.status}`}
                        >
                          {entry.status}
                        </span>
                        <span className="nous-diff-tree-file-name mono">{entry.fileName}</span>
                      </span>
                      <span className="nous-diff-tree-file-meta mono">
                        {(entry.commentCount ?? 0) > 0 && (
                          <span className="ui-badge ui-badge-accent" style={{ fontSize: 9.5, padding: "0 4px" }}>
                            {entry.commentCount}
                          </span>
                        )}
                        {entry.isBinary ? (
                          <span style={{ color: "var(--text-muted)" }}>Bin</span>
                        ) : (
                          <>
                            {entry.additions > 0 && (
                              <span style={{ color: "var(--status-ok)" }}>+{entry.additions}</span>
                            )}
                            {entry.deletions > 0 && (
                              <span style={{ color: "var(--status-danger)" }}>-{entry.deletions}</span>
                            )}
                          </>
                        )}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </aside>
        )}

        {/* RIGHT: 100% Full Vertical Height Code Diff Canvas */}
        <div className="nous-diff-canvas" data-testid="diff-canvas">
          {/* Compact subtle inline strip for backend byte-cap truncation */}
          {truncated && (
            <div
              role="status"
              data-testid="diff-truncated-banner"
              className="nous-diff-large-strip"
              title={`补丁内容超过传输上限已截断（已展示前 ${files.length}/${displayFilesCount} 个文件，上方汇总为完整 Git 精确统计）。`}
            >
              <AlertTriangle size={11.5} style={{ flexShrink: 0, color: "var(--status-warn)" }} />
              <span className="nous-diff-large-strip-text">
                {`补丁超过大小上限已截断（已加载 ${files.length}/${displayFilesCount} 个文件，上方汇总为完整 Git 精确统计）。`}
              </span>
            </div>
          )}

          {/* Compact subtle inline strip for large-diff OOM protection */}
          {largeDiffMode && (
            <div
              role="status"
              data-testid="large-diff-guard-banner"
              className="nous-diff-large-strip"
              title={formatLargeDiffBannerText(files.length, defaultExpandedKeys.size)}
            >
              <Info size={11.5} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
              <span className="nous-diff-large-strip-text">
                {formatLargeDiffBannerText(files.length, defaultExpandedKeys.size)}
              </span>
            </div>
          )}

          {/* File patches — EVERY patch card MUST keep flexShrink: 0 to prevent flex compression clipping (P0-08) */}
          <div
            className={`nous-diff-canvas-scroll${largeDiffMode ? " nous-diff-canvas-scroll--compact" : ""}`}
          >
        {files.map((file, idx) => {
          const key = fileKeys[idx]!;
          const expanded = isFileExpanded(key);
          const autoCollapsed = shouldAutoCollapseDiffFile(file);
          const totalLines = file.lineCount ?? file.additions + file.deletions;
          const isHugeHighlightFile = shouldDisableSyntaxHighlightByDefault(file);
          const highlightEnabled = isFileHighlightEnabled(file, key);
          const fileComments = reviewEnabled
            ? (commentsByFile.get(file.fileName) ?? EMPTY_COMMENT_LIST)
            : EMPTY_COMMENT_LIST;

          return (
            <div
              key={key}
              ref={(el) => {
                cardRefs.current[key] = el;
              }}
              data-testid="diff-file-card"
              style={{
                flexShrink: 0,
                border: "1px solid var(--border-hairline)",
                borderRadius: largeDiffMode && !expanded ? "var(--radius-sm)" : "var(--radius-md)",
                overflow: "hidden",
                background: "var(--bg-surface)",
              }}
            >
              <div
                style={{
                  width: "100%",
                  borderBottom: expanded ? "1px solid var(--border-hairline)" : "none",
                  background: "var(--bg-subtle)",
                  padding: "6px 10px",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  fontSize: 12,
                  color: "var(--text-primary)",
                }}
              >
                <button
                  type="button"
                  onClick={() => toggleFile(key)}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    border: "none",
                    background: "transparent",
                    padding: 0,
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    fontSize: 12,
                    color: "var(--text-primary)",
                    cursor: "pointer",
                    textAlign: "left",
                  }}
                >
                  {expanded ? (
                    <ChevronDown size={13} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                  ) : (
                    <ChevronRight size={13} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                  )}
                  <FileCode2 size={13} color="var(--text-muted)" style={{ flexShrink: 0 }} />
                  <span
                    className="mono"
                    title={file.isRenamed && file.oldFileName ? `${file.oldFileName} → ${file.fileName}` : file.fileName}
                    style={{
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      fontWeight: 500,
                    }}
                  >
                    {file.isRenamed && file.oldFileName
                      ? `${file.oldFileName} → ${file.fileName}`
                      : file.fileName}
                  </span>
                  {file.isRenamed && (
                    <span className="ui-badge ui-badge-accent" style={{ flexShrink: 0 }}>
                      重命名
                    </span>
                  )}
                </button>

                <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                  {fileComments.length > 0 && (
                    <span
                      className="ui-badge ui-badge-accent mono"
                      title={`该文件有 ${fileComments.length} 条待发送 Review 批注`}
                      style={{ fontSize: 10.5 }}
                    >
                      <MessageSquareText size={10} />
                      <span>{fileComments.length}</span>
                    </span>
                  )}

                  {expanded && isHugeHighlightFile && !file.isBinary && file.hunks.length > 0 && (
                    <button
                      type="button"
                      className={`ui-btn ui-btn-xs ${highlightEnabled ? "ui-btn-selected" : ""}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleFileHighlight(file, key);
                      }}
                      title={
                        highlightEnabled
                          ? "关闭大文件语法高亮以节省内存"
                          : `单文件变更超过 ${LARGE_DIFF_SINGLE_FILE_HIGHLIGHT_LIMIT} 行，已默认关闭高亮；点击按需启用`
                      }
                    >
                      <Sparkles size={11} />
                      <span>{highlightEnabled ? "关闭语法高亮" : "启用语法高亮"}</span>
                    </button>
                  )}

                  {(() => {
                    const stageAction = fileStageAction?.resolveActionForFile(file.fileName) ?? null;
                    if (!fileStageAction || !stageAction) return null;
                    const stageBusy = Boolean(fileStageAction.busyPaths?.has(file.fileName));
                    return (
                      <button
                        type="button"
                        data-testid="diff-stage-file-btn"
                        data-stage-action={stageAction}
                        data-file-path={file.fileName}
                        className="ui-btn ui-btn-xs"
                        disabled={stageBusy}
                        title={
                          stageAction === "stage"
                            ? `暂存 ${file.fileName}`
                            : `取消暂存 ${file.fileName}`
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          void fileStageAction.onToggleFile(file.fileName, stageAction);
                        }}
                      >
                        {stageBusy ? (
                          <Loader2 size={11} className="animate-spin" />
                        ) : stageAction === "stage" ? (
                          <Plus size={11} />
                        ) : (
                          <Minus size={11} />
                        )}
                        <span>{stageAction === "stage" ? "暂存" : "取消暂存"}</span>
                      </button>
                    );
                  })()}

                  {(() => {
                    if (!fileDiscardAction || !fileDiscardAction.canDiscardFile(file.fileName)) {
                      return null;
                    }
                    const discardBusy = Boolean(fileDiscardAction.busyPaths?.has(file.fileName));
                    const isUntracked = Boolean(fileDiscardAction.isUntrackedFile?.(file.fileName));
                    return (
                      <button
                        type="button"
                        data-testid="diff-discard-file-btn"
                        data-file-path={file.fileName}
                        className="ui-btn ui-btn-ghost ui-btn-xs"
                        disabled={discardBusy}
                        aria-label={`放弃修改 ${file.fileName}`}
                        title={`放弃修改 ${file.fileName}（放弃前自动保存可恢复安全快照）`}
                        style={{ color: "var(--status-danger)", padding: "0 5px" }}
                        onClick={async (e) => {
                          e.stopPropagation();
                          const ok = await confirm({
                            title: `放弃 ${file.fileName} 的修改？`,
                            description: isUntracked
                              ? `将移除未跟踪文件 ${file.fileName}。系统会先自动保存一条可恢复的 Hidden Git Ref 安全快照，确认后再执行删除。`
                              : `将丢弃 ${file.fileName} 在工作区与暂存区的全部未提交修改。系统会先自动保存一条可恢复的 Hidden Git Ref 安全快照，确认后再恢复到 HEAD。`,
                            detail: file.fileName,
                            confirmLabel: "确认放弃",
                            cancelLabel: "取消",
                            variant: "danger",
                          });
                          if (!ok) return;
                          await fileDiscardAction.onDiscardFile(file.fileName, { isUntracked });
                        }}
                      >
                        {discardBusy ? (
                          <Loader2 size={11} className="animate-spin" />
                        ) : (
                          <Undo2 size={11} />
                        )}
                      </button>
                    );
                  })()}

                  <span className="mono" style={{ fontSize: 11, display: "inline-flex", alignItems: "center", gap: 6 }}>
                    {file.isBinary ? (
                      <span className="ui-badge">Binary</span>
                    ) : (
                      <>
                        <span style={{ color: "var(--status-ok)" }}>+{file.additions}</span>
                        <span style={{ color: "var(--status-danger)" }}>-{file.deletions}</span>
                      </>
                    )}
                  </span>
                </div>
              </div>

              {expanded ? (
                file.isBinary || file.hunks.length === 0 ? (
                  <div style={{ padding: "10px 12px", fontSize: 12, color: "var(--text-muted)" }}>
                    {file.isBinary
                      ? "二进制文件变更（不支持文本行级 Diff 渲染）。"
                      : "模式变更或空文件变更（无文本 hunk）。"}
                  </div>
                ) : (
                  <div style={{ overflowX: "auto" }}>
                    <ReviewableDiffFileBody
                      file={file}
                      theme={theme}
                      splitMode={splitMode}
                      highlightEnabled={highlightEnabled}
                      wrapLines={wrapLines}
                      reviewEnabled={reviewEnabled}
                      fileComments={fileComments}
                      onAddComment={handleAddReviewComment}
                      onEditComment={handleEditReviewComment}
                      onDeleteComment={handleDeleteReviewComment}
                    />
                  </div>
                )
              ) : (
                !largeDiffMode &&
                autoCollapsed && (
                  <div
                    style={{
                      padding: "8px 12px",
                      fontSize: 12,
                      color: "var(--text-muted)",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                    }}
                  >
                    <span>
                      {LOCKFILE_RE.test(file.fileName)
                        ? `锁文件 / 构建产物已自动折叠（约 ${totalLines} 行）`
                        : `大文件补丁已自动折叠（共 ${totalLines} 行）`}
                    </span>
                    <button
                      type="button"
                      className="ui-btn ui-btn-xs"
                      onClick={() => toggleFile(key)}
                    >
                      展开查看
                    </button>
                  </div>
                )
              )}
            </div>
          );
        })}
          </div>
        </div>
      </div>
    </div>
  );
}
