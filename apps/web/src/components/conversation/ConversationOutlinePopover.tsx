import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowUpToLine,
  FolderGit2,
  ListTree,
  Search,
  Star,
  Wrench,
  X,
} from "lucide-react";
import {
  formatRelativeTime,
  isNoticeOnlyTurn,
  parseChannelMessage,
  parseChildReport,
  type ConversationTurn,
} from "../../lib/chat-stream.js";
import { useImeCompositionGuard } from "../../lib/ime.js";
import { formatShortcut } from "../../lib/platform.js";
import { parseSystemTurnEnvelope } from "../../lib/system-turn-envelopes.js";
import { AnchoredPopover } from "../ui/AnchoredPopover.js";
import { formatClockTime } from "./helpers.js";

export type OutlineFilterMode = "all" | "starred" | "errors" | "tools";
export type OutlineTurnStatus = "running" | "error" | "ok" | "cancelled";

export interface OutlineTurnEntry {
  turnIndex: number;
  promptPreview: string;
  searchText: string;
  createdAt: number;
  status: OutlineTurnStatus;
  toolCount: number;
  hasCheckpoint: boolean;
  checkpointFilesChanged?: number;
  isBookmarked: boolean;
}

export interface OutlineSummaryCounts {
  total: number;
  starred: number;
  errors: number;
  withTools: number;
  latestErrorTurnIndex: number | null;
  firstTurnIndex: number | null;
  lastTurnIndex: number | null;
}

export interface OutlineShortcutKeyEventLike {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  defaultPrevented?: boolean;
}

export interface OutlineShortcutContext {
  paneFocused: boolean;
  hasBlockingModal?: boolean;
}

/**
 * Detects whether a genuine blocking modal dialog (excluding the Outline popover itself) is open.
 * Radix Popover renders `<Popover.Content role="dialog" data-state="open">`, so we MUST exclude
 * `.nous-outline-popover` / `[data-testid="conversation-outline-popover"]` or Cmd/Ctrl+Shift+O
 * can open the outline but never toggle it closed.
 */
export function hasBlockingModalForOutline(
  doc: Pick<Document, "querySelectorAll"> | null | undefined,
): boolean {
  if (!doc) return false;
  const openDialogs = Array.from(
    doc.querySelectorAll(
      '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]',
    ),
  );
  return openDialogs.some((el) => {
    if (el.classList?.contains("nous-outline-popover")) return false;
    if (
      typeof el.querySelector === "function" &&
      el.querySelector('[data-testid="conversation-outline-popover"]')
    ) {
      return false;
    }
    return true;
  });
}

/**
 * Pure guard for `Cmd/Ctrl+Shift+O` Conversation Turn Outline toggle.
 * Scoped strictly to the focused pane in Split View and guarded against IME composition.
 */
export function shouldToggleOutlineShortcut(
  e: OutlineShortcutKeyEventLike,
  ctx: OutlineShortcutContext,
): boolean {
  if (!ctx.paneFocused || ctx.hasBlockingModal) return false;
  if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return false;
  if (!(e.metaKey || e.ctrlKey) || !e.shiftKey || e.altKey) return false;
  return e.key.toLowerCase() === "o";
}

function collapseSingleLine(raw: string, maxLen: number = 96): string {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

export function extractOutlinePromptPreview(turn: ConversationTurn): string {
  const userText = turn.userEvent?.text ?? "";
  if (userText.trim()) {
    const childReport = parseChildReport(userText);
    if (childReport.isChildReport) {
      const first = childReport.reports[0];
      const label = first?.botName
        ? `子代理回报 · ${first.botName}`
        : "子代理协作回报";
      return collapseSingleLine(label);
    }
    const sysEnv = parseSystemTurnEnvelope(userText);
    if (sysEnv) {
      let label = `系统事件 #${turn.turnIndex}`;
      if (sysEnv.kind === "scheduled_wakeup" || sysEnv.kind === "decision_answered") {
        label = sysEnv.title || label;
      } else if (sysEnv.kind === "lifecycle_report") {
        label = `系统生命周期 · ${sysEnv.action} (${sysEnv.status})`;
      } else if (sysEnv.kind === "browser_takeover") {
        label = `浏览器接管 · ${sysEnv.outcome === "completed" ? "已完成" : "已取消"}`;
      } else if (sysEnv.kind === "external_delegation_update") {
        const firstEntry = sysEnv.parsed.entries[0];
        label = firstEntry?.title
          ? `外部委派更新 · ${firstEntry.title}`
          : firstEntry?.targetBotName
            ? `外部委派更新 · ${firstEntry.targetBotName}`
            : firstEntry?.summary || "外部委派更新";
      } else if (sysEnv.body.trim()) {
        label = sysEnv.body;
      }
      return collapseSingleLine(label);
    }
    const channel = parseChannelMessage(userText);
    const bodyPreview = collapseSingleLine(channel.body);
    if (bodyPreview) return bodyPreview;
  }
  const assistantPreview = collapseSingleLine(turn.assistantFinal?.finalText ?? "");
  if (assistantPreview) return assistantPreview;
  if (turn.error?.message) return collapseSingleLine(turn.error.message);
  return `第 ${turn.turnIndex} 轮`;
}

export function classifyOutlineTurnStatus(
  turn: ConversationTurn,
  runningTurnIndex: number | null = null,
): OutlineTurnStatus {
  if (runningTurnIndex !== null && turn.turnIndex === runningTurnIndex) {
    return "running";
  }
  const hasPolicyRejection = (turn.assistantFinal?.policyRejections?.length ?? 0) > 0;
  const hasUnrecoveredToolError =
    turn.tools.some((t) => Boolean(t.isError)) && !turn.assistantFinal;
  if (turn.error || hasPolicyRejection || hasUnrecoveredToolError) {
    return "error";
  }
  if (turn.cancelled && !turn.assistantFinal) {
    return "cancelled";
  }
  return "ok";
}

/**
 * Projects raw `ConversationTurn[]` + bookmark set into chronological outline entries.
 */
export function buildOutlineTurnEntries(
  turns: readonly ConversationTurn[],
  bookmarkedTurns: ReadonlySet<number>,
  runningTurnIndex: number | null = null,
): OutlineTurnEntry[] {
  return turns
    .filter((turn) => !isNoticeOnlyTurn(turn))
    .map((turn) => {
    const promptPreview = extractOutlinePromptPreview(turn);
    const status = classifyOutlineTurnStatus(turn, runningTurnIndex);
    const createdAt =
      turn.userEvent?.createdAt ??
      turn.assistantFinal?.createdAt ??
      0;

    const searchParts = [
      `#${turn.turnIndex}`,
      promptPreview,
      turn.userEvent?.text ?? "",
      turn.assistantFinal?.finalText ?? "",
      turn.error?.message ?? "",
      ...turn.tools.map((t) => `${t.label} ${t.detail ?? ""}`),
    ];

    return {
      turnIndex: turn.turnIndex,
      promptPreview,
      searchText: searchParts.join("\n").toLowerCase(),
      createdAt,
      status,
      toolCount: turn.tools.length,
      hasCheckpoint: Boolean(turn.checkpoint),
      checkpointFilesChanged: turn.checkpoint?.filesChanged,
      isBookmarked: bookmarkedTurns.has(turn.turnIndex),
    };
  });
}

export function computeOutlineCounts(entries: readonly OutlineTurnEntry[]): OutlineSummaryCounts {
  let starred = 0;
  let errors = 0;
  let withTools = 0;
  let latestErrorTurnIndex: number | null = null;
  for (const e of entries) {
    if (e.isBookmarked) starred += 1;
    if (e.status === "error") {
      errors += 1;
      latestErrorTurnIndex = e.turnIndex;
    }
    if (e.toolCount > 0) withTools += 1;
  }
  return {
    total: entries.length,
    starred,
    errors,
    withTools,
    latestErrorTurnIndex,
    firstTurnIndex: entries.length > 0 ? entries[0]!.turnIndex : null,
    lastTurnIndex: entries.length > 0 ? entries[entries.length - 1]!.turnIndex : null,
  };
}

export function filterOutlineTurnEntries(
  entries: readonly OutlineTurnEntry[],
  filterMode: OutlineFilterMode,
  searchQuery: string,
): OutlineTurnEntry[] {
  const query = searchQuery.trim().toLowerCase();
  return entries.filter((entry) => {
    if (filterMode === "starred" && !entry.isBookmarked) return false;
    if (filterMode === "errors" && entry.status !== "error") return false;
    if (filterMode === "tools" && entry.toolCount <= 0) return false;
    if (query && !entry.searchText.includes(query)) return false;
    return true;
  });
}

export interface ConversationOutlineQuickJumpBarProps {
  counts: OutlineSummaryCounts;
  onJumpToTurn: (turnIndex: number) => void;
  onJumpToEdge: (edge: "top" | "bottom") => void;
}

export function ConversationOutlineQuickJumpBar({
  counts,
  onJumpToTurn,
  onJumpToEdge,
}: ConversationOutlineQuickJumpBarProps) {
  if (counts.total <= 0) return null;
  return (
    <div className="nous-outline-jump-bar">
      {counts.errors > 0 && counts.latestErrorTurnIndex !== null && (
        <button
          type="button"
          data-testid="outline-jump-latest-error"
          className="nous-outline-jump-btn nous-outline-jump-btn-danger"
          onClick={() => onJumpToTurn(counts.latestErrorTurnIndex!)}
          title={`跳转到最新异常轮次 (#${counts.latestErrorTurnIndex})`}
        >
          <AlertTriangle size={11.5} />
          <span>跳至最新异常</span>
        </button>
      )}
      <div style={{ display: "inline-flex", alignItems: "center", gap: 4, marginLeft: "auto" }}>
        <button
          type="button"
          data-testid="outline-jump-top"
          className="nous-outline-jump-btn"
          onClick={() => onJumpToEdge("top")}
          title="跳至顶部"
        >
          <ArrowUpToLine size={11.5} />
          <span>跳至顶部</span>
        </button>
        <button
          type="button"
          data-testid="outline-jump-bottom"
          className="nous-outline-jump-btn"
          onClick={() => onJumpToEdge("bottom")}
          title="跳至底部"
        >
          <ArrowDownToLine size={11.5} />
          <span>跳至底部</span>
        </button>
      </div>
    </div>
  );
}

export interface ConversationOutlineTurnRowProps {
  entry: OutlineTurnEntry;
  onJump: (turnIndex: number) => void;
  onToggleBookmark: (turnIndex: number) => void;
}

export function ConversationOutlineTurnRow({
  entry,
  onJump,
  onToggleBookmark,
}: ConversationOutlineTurnRowProps) {
  return (
    <div
      className="nous-outline-row"
      data-testid={`outline-turn-row-${entry.turnIndex}`}
      data-turn-index={entry.turnIndex}
      data-status={entry.status}
      data-bookmarked={entry.isBookmarked ? "true" : "false"}
    >
      <button
        type="button"
        data-testid={`outline-turn-jump-btn-${entry.turnIndex}`}
        className="nous-outline-row-main"
        onClick={() => onJump(entry.turnIndex)}
        title={`跳转到第 ${entry.turnIndex} 轮：${entry.promptPreview}`}
      >
        <div className="nous-outline-row-top">
          <span
            className={`nous-outline-status-dot nous-outline-status-${entry.status}`}
            aria-hidden="true"
          />
          <span className="nous-outline-turn-badge mono">#{entry.turnIndex}</span>
          <span className="nous-outline-prompt">{entry.promptPreview}</span>
        </div>
        <div className="nous-outline-row-meta">
          {entry.createdAt > 0 && (
            <span
              className="mono"
              title={formatRelativeTime(entry.createdAt)}
              style={{ color: "var(--text-faint)" }}
            >
              {formatClockTime(entry.createdAt)}
            </span>
          )}
          {entry.toolCount > 0 && (
            <span
              className="nous-outline-chip"
              data-testid={`outline-turn-tools-${entry.turnIndex}`}
            >
              <Wrench size={10} />
              <span>{entry.toolCount} 工具</span>
            </span>
          )}
          {entry.hasCheckpoint && (
            <span
              className="nous-outline-chip nous-outline-chip-checkpoint"
              data-testid={`outline-turn-checkpoint-${entry.turnIndex}`}
            >
              <FolderGit2 size={10} />
              <span>
                {typeof entry.checkpointFilesChanged === "number" &&
                entry.checkpointFilesChanged > 0
                  ? `快照 ${entry.checkpointFilesChanged}`
                  : "快照"}
              </span>
            </span>
          )}
        </div>
      </button>
      <button
        type="button"
        data-testid={`outline-turn-star-btn-${entry.turnIndex}`}
        data-bookmarked={entry.isBookmarked ? "true" : "false"}
        aria-pressed={entry.isBookmarked}
        aria-label={
          entry.isBookmarked
            ? `取消第 ${entry.turnIndex} 轮星标`
            : `星标第 ${entry.turnIndex} 轮`
        }
        title={entry.isBookmarked ? "取消星标" : "星标此轮"}
        className="nous-outline-star-btn"
        onClick={(e) => {
          e.stopPropagation();
          onToggleBookmark(entry.turnIndex);
        }}
      >
        <Star
          size={13}
          fill={entry.isBookmarked ? "currentColor" : "none"}
          strokeWidth={entry.isBookmarked ? 2 : 1.75}
        />
      </button>
    </div>
  );
}

export interface ConversationOutlinePanelProps {
  entries: readonly OutlineTurnEntry[];
  counts: OutlineSummaryCounts;
  filterMode: OutlineFilterMode;
  onChangeFilterMode: (mode: OutlineFilterMode) => void;
  searchQuery: string;
  onChangeSearchQuery: (q: string) => void;
  shortcutLabel: string;
  onJumpToTurn: (turnIndex: number) => void;
  onJumpToEdge?: (edge: "top" | "bottom") => void;
  onToggleBookmark: (turnIndex: number) => void;
  onClose: () => void;
  searchInputRef?: React.RefObject<HTMLInputElement | null>;
}

export const ConversationOutlinePanel = memo(function ConversationOutlinePanel({
  entries,
  counts,
  filterMode,
  onChangeFilterMode,
  searchQuery,
  onChangeSearchQuery,
  shortcutLabel,
  onJumpToTurn,
  onJumpToEdge,
  onToggleBookmark,
  onClose,
  searchInputRef,
}: ConversationOutlinePanelProps) {
  const searchIme = useImeCompositionGuard();
  const filtered = useMemo(
    () => filterOutlineTurnEntries(entries, filterMode, searchQuery),
    [entries, filterMode, searchQuery],
  );

  const handleJumpRow = useCallback(
    (turnIndex: number) => {
      onJumpToTurn(turnIndex);
      onClose();
    },
    [onJumpToTurn, onClose],
  );

  const handleJumpEdge = useCallback(
    (edge: "top" | "bottom") => {
      if (onJumpToEdge) {
        onJumpToEdge(edge);
      } else if (edge === "top" && counts.firstTurnIndex !== null) {
        onJumpToTurn(counts.firstTurnIndex);
      } else if (edge === "bottom" && counts.lastTurnIndex !== null) {
        onJumpToTurn(counts.lastTurnIndex);
      }
      onClose();
    },
    [onJumpToEdge, onJumpToTurn, counts.firstTurnIndex, counts.lastTurnIndex, onClose],
  );

  return (
    <div
      className="nous-outline-popover-body"
      data-testid="conversation-outline-popover"
      role="region"
      aria-label="对话轮次大纲"
    >
      {/* Header */}
      <div className="nous-outline-header">
        <div style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
          <ListTree size={14} style={{ color: "var(--text-secondary)", flexShrink: 0 }} />
          <span style={{ fontSize: 12.5, fontWeight: 600, color: "var(--text-primary)" }}>
            轮次大纲
          </span>
          <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
            {counts.total} 轮
          </span>
        </div>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <kbd className="nous-kbd" style={{ fontSize: 10 }}>
            {shortcutLabel}
          </kbd>
          <button
            type="button"
            data-testid="conversation-outline-close-btn"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            style={{ width: 22, height: 22, padding: 0 }}
            onClick={onClose}
            aria-label="关闭轮次大纲"
            title="关闭 (Esc)"
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {/* Filter Input (CJK IME safe) */}
      <div className="nous-outline-search-wrap">
        <Search size={13} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
        <input
          ref={searchInputRef}
          type="text"
          data-testid="conversation-outline-search"
          className="nous-outline-search-input"
          value={searchQuery}
          onChange={(e) => onChangeSearchQuery(e.target.value)}
          placeholder="筛选轮次内容..."
          aria-label="筛选轮次内容"
          {...searchIme.compositionProps}
          onKeyDown={(e) => {
            if (searchIme.isImeEnterOrComposing(e)) return;
            if (e.key === "Escape") {
              e.preventDefault();
              if (searchQuery) {
                onChangeSearchQuery("");
              } else {
                onClose();
              }
              return;
            }
            if (e.key === "Enter" && filtered.length > 0) {
              e.preventDefault();
              handleJumpRow(filtered[0]!.turnIndex);
            }
          }}
        />
        {searchQuery && (
          <button
            type="button"
            data-testid="conversation-outline-search-clear"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            style={{ width: 20, height: 20, padding: 0 }}
            onClick={() => onChangeSearchQuery("")}
            aria-label="清空筛选"
          >
            <X size={11.5} />
          </button>
        )}
      </div>

      {/* Quick Filter Pills */}
      <div className="nous-outline-filter-bar" role="tablist" aria-label="轮次筛选">
        <button
          type="button"
          role="tab"
          aria-selected={filterMode === "all"}
          data-testid="outline-filter-all"
          data-active={filterMode === "all" ? "true" : "false"}
          className="nous-outline-filter-pill"
          onClick={() => onChangeFilterMode("all")}
        >
          <span>全部轮次 ({counts.total})</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={filterMode === "starred"}
          data-testid="outline-filter-starred"
          data-active={filterMode === "starred" ? "true" : "false"}
          className="nous-outline-filter-pill"
          onClick={() => onChangeFilterMode("starred")}
        >
          <span style={{ color: filterMode === "starred" ? "inherit" : "var(--status-warn)" }}>★</span>
          <span>星标 ({counts.starred})</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={filterMode === "errors"}
          data-testid="outline-filter-errors"
          data-active={filterMode === "errors" ? "true" : "false"}
          className="nous-outline-filter-pill"
          onClick={() => onChangeFilterMode("errors")}
        >
          <span>异常 ({counts.errors})</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={filterMode === "tools"}
          data-testid="outline-filter-tools"
          data-active={filterMode === "tools" ? "true" : "false"}
          className="nous-outline-filter-pill"
          onClick={() => onChangeFilterMode("tools")}
        >
          <span>含工具 ({counts.withTools})</span>
        </button>
      </div>

      {/* Quick Jump Bar */}
      <ConversationOutlineQuickJumpBar
        counts={counts}
        onJumpToTurn={handleJumpRow}
        onJumpToEdge={handleJumpEdge}
      />

      {/* Chronological Turn Index */}
      <div className="nous-outline-list" data-testid="conversation-outline-list">
        {filtered.length === 0 ? (
          <div className="nous-outline-empty" data-testid="conversation-outline-empty">
            {counts.total === 0
              ? "当前会话暂无对话轮次"
              : filterMode === "starred" && counts.starred === 0
                ? "暂无星标轮次，点击任意轮次的 ★ 即可收藏"
                : filterMode === "errors" && counts.errors === 0
                  ? "当前会话暂无异常轮次"
                  : "没有匹配的对话轮次"}
          </div>
        ) : (
          filtered.map((entry) => (
            <ConversationOutlineTurnRow
              key={entry.turnIndex}
              entry={entry}
              onJump={handleJumpRow}
              onToggleBookmark={onToggleBookmark}
            />
          ))
        )}
      </div>
    </div>
  );
});

export interface ConversationOutlinePopoverProps {
  turns: readonly ConversationTurn[];
  bookmarkedTurns: ReadonlySet<number>;
  runningTurnIndex?: number | null;
  paneFocused?: boolean;
  onJumpToTurn: (turnIndex: number) => void;
  onJumpToEdge?: (edge: "top" | "bottom") => void;
  onToggleBookmark: (turnIndex: number) => void;
  /** Optional controlled open state (useful for tests). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Optional initial filter mode (useful for tests). */
  initialFilterMode?: OutlineFilterMode;
  /** Optional initial search query (useful for tests). */
  initialSearchQuery?: string;
  /** Render panel inline without Radix Portal (only for SSR/static unit tests). */
  renderInlineForTest?: boolean;
}

export const ConversationOutlinePopover = memo(function ConversationOutlinePopover({
  turns,
  bookmarkedTurns,
  runningTurnIndex = null,
  paneFocused = true,
  onJumpToTurn,
  onJumpToEdge,
  onToggleBookmark,
  open: controlledOpen,
  onOpenChange,
  initialFilterMode = "all",
  initialSearchQuery = "",
  renderInlineForTest = false,
}: ConversationOutlinePopoverProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const [filterMode, setFilterMode] = useState<OutlineFilterMode>(initialFilterMode);
  const [searchQuery, setSearchQuery] = useState(initialSearchQuery);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const isControlled = typeof controlledOpen === "boolean";
  const open = isControlled ? controlledOpen : internalOpen;

  const setOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      if (isControlled) {
        const resolved = typeof next === "function" ? next(controlledOpen) : next;
        onOpenChange?.(resolved);
      } else {
        setInternalOpen((prev) => {
          const resolved = typeof next === "function" ? next(prev) : next;
          onOpenChange?.(resolved);
          return resolved;
        });
      }
    },
    [isControlled, controlledOpen, onOpenChange],
  );

  const entries = useMemo(
    () => buildOutlineTurnEntries(turns, bookmarkedTurns, runningTurnIndex),
    [turns, bookmarkedTurns, runningTurnIndex],
  );
  const counts = useMemo(() => computeOutlineCounts(entries), [entries]);
  const shortcutLabel = useMemo(() => formatShortcut("O", { shift: true }), []);

  // Scoped Cmd/Ctrl+Shift+O keyboard shortcut (fires only in the focused Split View pane)
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      const hasBlockingModal = hasBlockingModalForOutline(
        typeof document !== "undefined" ? document : null,
      );
      if (!shouldToggleOutlineShortcut(e, { paneFocused, hasBlockingModal })) {
        return;
      }
      e.preventDefault();
      setOpen((prev) => !prev);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [paneFocused, setOpen]);

  // Auto-focus search input when opening
  useEffect(() => {
    if (!open || typeof window === "undefined") return undefined;
    const raf = window.requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open]);

  const handleClose = useCallback(() => {
    setOpen(false);
  }, [setOpen]);

  const panelNode = (
    <ConversationOutlinePanel
      entries={entries}
      counts={counts}
      filterMode={filterMode}
      onChangeFilterMode={setFilterMode}
      searchQuery={searchQuery}
      onChangeSearchQuery={setSearchQuery}
      shortcutLabel={shortcutLabel}
      onJumpToTurn={onJumpToTurn}
      onJumpToEdge={onJumpToEdge}
      onToggleBookmark={onToggleBookmark}
      onClose={handleClose}
      searchInputRef={searchInputRef}
    />
  );

  const triggerBtn = (
    <button
      type="button"
      data-testid="conversation-outline-btn"
      data-open={open ? "true" : "false"}
      data-turn-count={counts.total}
      data-starred-count={counts.starred}
      className="nous-outline-trigger nous-touch-target"
      aria-label={`对话轮次大纲，共 ${counts.total} 轮${counts.starred > 0 ? `，已星标 ${counts.starred} 轮` : ""}`}
      title={`大纲 / 轮次导航 (${shortcutLabel})`}
    >
      <ListTree size={13.5} style={{ flexShrink: 0 }} />
      <span className="nous-chat-topbar-btn-label">大纲</span>
      <span className="mono nous-outline-trigger-count">{counts.total}</span>
      {counts.starred > 0 && (
        <span
          className="nous-outline-trigger-star mono"
          data-testid="conversation-outline-starred-badge"
        >
          ★{counts.starred}
        </span>
      )}
    </button>
  );

  if (renderInlineForTest) {
    return (
      <div style={{ position: "relative", display: "inline-flex" }}>
        {triggerBtn}
        {open && <div className="nous-popover nous-outline-popover">{panelNode}</div>}
      </div>
    );
  }

  return (
    <AnchoredPopover
      open={open}
      onOpenChange={(next) => setOpen(next)}
      trigger={triggerBtn}
      contentClassName="nous-popover nous-outline-popover"
      side="bottom"
      align="end"
      sideOffset={6}
      collisionPadding={12}
    >
      {panelNode}
    </AnchoredPopover>
  );
});
