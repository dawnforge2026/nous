import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Command } from "cmdk";
import { useImeCompositionGuard } from "../lib/ime.js";
import {
  Activity,
  Archive,
  ArrowLeft,
  ArrowRight,
  Bookmark,
  Bot,
  Columns2,
  FolderGit2,
  Globe,
  Inbox,
  Keyboard,
  Layers,
  Loader2,
  MessageSquare,
  MessagesSquare,
  Monitor,
  Moon,
  PanelLeft,
  PanelRight,
  Pin,
  Plus,
  Search,
  Server,
  Settings,
  Sun,
} from "lucide-react";
import {
  formatRelativeTime,
  getSessionDisplayTitle,
  hubFetch,
  type BotSummary,
  type ProjectSummary,
  type SessionSearchHit,
  type SessionSummary,
  type WorkstreamSearchHit,
  type WorkstreamSearchMatchSource,
  type WorkstreamSummary,
} from "../lib/api.js";
import { formatShortcut, inspectorShortcutLabel, isMacOS, sidechatShortcutLabel } from "../lib/platform.js";
import { dispatchOpenSplitSession } from "../hooks/useCockpitNavigation.js";
import { foldRolloverChains, stripMarkdownSummary } from "../lib/rollover-chains.js";
import { isTauriDesktop, toggleWindowAlwaysOnTop } from "../lib/tauri-bridge.js";
import {
  ShortcutCheatSheetModal,
  TOGGLE_SHORTCUT_CHEATSHEET_EVENT,
} from "./ui/ShortcutCheatSheetModal.js";
import { dispatchOpenTemplateManager } from "../lib/prompt-templates.js";
import { dispatchOpenBroadcastModal } from "./MultiBotBroadcastModal.js";

export type CommandPaletteScope = "all" | "commands" | "bots" | "workstreams_projects";

export interface ParsedCommandPaletteQuery {
  scope: CommandPaletteScope;
  prefix: ">" | "@" | "#" | null;
  cleanQuery: string;
}

/**
 * Parses smart prefix scoping (`>` system commands, `@` bots, `#` workstreams/projects)
 * from the CommandPalette input query.
 */
export function parseCommandPaletteScope(rawQuery: string): ParsedCommandPaletteQuery {
  const leadingTrimmed = rawQuery.trimStart();
  if (leadingTrimmed.startsWith(">")) {
    return {
      scope: "commands",
      prefix: ">",
      cleanQuery: leadingTrimmed.slice(1).trimStart(),
    };
  }
  if (leadingTrimmed.startsWith("@")) {
    return {
      scope: "bots",
      prefix: "@",
      cleanQuery: leadingTrimmed.slice(1).trimStart(),
    };
  }
  if (leadingTrimmed.startsWith("#")) {
    return {
      scope: "workstreams_projects",
      prefix: "#",
      cleanQuery: leadingTrimmed.slice(1).trimStart(),
    };
  }
  return {
    scope: "all",
    prefix: null,
    cleanQuery: leadingTrimmed,
  };
}

export const FTS_ITEM_VALUE_PREFIX = "__nous_fts__";

/**
 * Builds a stable, query-independent `cmdk` item `value` for Workstream FTS5 hits.
 * Avoiding query interpolation prevents `cmdk@1.1.1`'s `sort()` from crashing when
 * conditional `<Command.Group>` unmounts during query shortening / IME cancel.
 */
export function buildWorkstreamFtsItemValue(
  hit: Pick<WorkstreamSearchHit, "workstreamId" | "title" | "matchDocTitle" | "matchDocSlug">,
): string {
  return `${FTS_ITEM_VALUE_PREFIX} wsfts ${hit.title} ${hit.matchDocTitle ?? ""} ${hit.matchDocSlug ?? ""} ${hit.workstreamId}`
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Builds a stable, query-independent `cmdk` item `value` for Session FTS5 hits.
 */
export function buildSessionFtsItemValue(
  hit: Pick<SessionSearchHit, "sessionId" | "turnIndex">,
  title: string,
): string {
  return `${FTS_ITEM_VALUE_PREFIX} fts ${title} ${hit.sessionId} ${hit.turnIndex ?? 0}`
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Custom cmdk filter that strips leading `>` / `@` / `#` scope prefixes so typing bare
 * prefixes lists every item in the active scope immediately and scoped terms match cleanly.
 * Backend FTS5 hits carry `FTS_ITEM_VALUE_PREFIX` and pass through cleanly for >=2-char queries
 * without requiring unstable query interpolation into `<Command.Item value=...>`.
 */
export function commandPaletteFilter(value: string, search: string): number {
  const { cleanQuery } = parseCommandPaletteScope(search);
  const needle = cleanQuery.trim().toLowerCase();
  if (value.startsWith(FTS_ITEM_VALUE_PREFIX)) {
    return needle.length >= 2 ? 0.95 : 0;
  }
  if (!needle) return 1;
  const hay = value.toLowerCase();
  if (hay.includes(needle)) {
    return hay.startsWith(needle) ? 1 : 0.85;
  }
  const tokens = needle.split(/\s+/).filter(Boolean);
  if (tokens.length > 1 && tokens.every((t) => hay.includes(t))) {
    return 0.7;
  }
  // Ordered subsequence fuzzy fallback
  let idx = 0;
  for (let i = 0; i < hay.length && idx < needle.length; i++) {
    if (hay[i] === needle[idx]) idx++;
  }
  return idx === needle.length ? 0.4 : 0;
}

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hubUrl: string;
  bots: BotSummary[];
  projects: ProjectSummary[];
  sessions: SessionSummary[];
  workstreams?: WorkstreamSummary[];
  theme: "light" | "dark";
  inboxCount: number;
  pendingTakeoverCount?: number;
  onSelectSession: (sessionId: string, turnIndex?: number) => void;
  /** Optional handler to open a session in Dual-Pane Split View (Alt+Enter or split button). */
  onOpenSessionInSplit?: (sessionId: string) => void;
  onSelectBot: (botId: string) => void;
  onSelectProject: (projectId: string) => void;
  onSelectWorkstream?: (workstreamId: string) => void;
  onCreateWorkstream?: () => void;
  onOpenGlobalSearch?: () => void;
  onNavigate: (view: "inbox" | "nodes" | "cua" | "browser" | "observatory" | "settings") => void;
  onToggleTheme: () => void;
}

export interface SnippetSegment {
  text: string;
  marked: boolean;
}

const MATCH_SOURCE_LABELS: Record<WorkstreamSearchMatchSource, string> = {
  title: "标题",
  brief: "共享契约",
  doc: "文档",
  closure: "结项总结",
};

/**
 * Formats Workstream FTS5 hit provenance (`标题 / 共享契约 / 文档 / 结项总结`).
 */
export function formatWorkstreamMatchSource(
  source?: WorkstreamSearchMatchSource,
  docTitle?: string,
  docSlug?: string,
): string | null {
  if (!source) return null;
  if (source === "doc") {
    const label = docTitle?.trim() || docSlug?.trim();
    return label ? `文档 · ${label}` : "文档";
  }
  return MATCH_SOURCE_LABELS[source] ?? null;
}

/**
 * Strips raw Markdown syntax from FTS snippet previews while preserving `<mark>...</mark>`
 * tags and code identifiers like `snake_case_id` (PR-C-6).
 */
export function cleanSnippetMarkdownPreservingMarks(raw: string): string {
  if (!raw) return "";
  const preservedMarks: string[] = [];
  const tokenized = raw.replace(/<mark>([\s\S]*?)<\/mark>/gi, (_full, inner: string) => {
    const idx = preservedMarks.length;
    preservedMarks.push(stripMarkdownSummary(inner) || inner.trim());
    return `NOUSMARKSTART${idx}END`;
  });
  let cleaned = stripMarkdownSummary(tokenized);
  for (let i = 0; i < preservedMarks.length; i++) {
    const token = `NOUSMARKSTART${i}END`;
    const inner = preservedMarks[i]!;
    cleaned = cleaned.split(token).join(inner ? `<mark>${inner}</mark>` : "");
  }
  return cleaned.trim();
}

/**
 * Splits backend FTS5 `<mark>...</mark>` snippets (or plain text with a fallback
 * query string / multi-term query) into safe plain/highlighted segments without `dangerouslySetInnerHTML`.
 */
export function parseHighlightedSnippetSegments(
  snippet: string,
  fallbackQuery: string,
): SnippetSegment[] {
  if (/<mark>[\s\S]*?<\/mark>/i.test(snippet)) {
    const parts = snippet.split(/(<mark>[\s\S]*?<\/mark>)/gi);
    const segments: SnippetSegment[] = [];
    for (const part of parts) {
      if (!part) continue;
      const m = /^<mark>([\s\S]*?)<\/mark>$/i.exec(part);
      if (m) {
        segments.push({ text: m[1]!, marked: true });
      } else {
        segments.push({ text: part, marked: false });
      }
    }
    return segments;
  }

  const trimmed = fallbackQuery.trim();
  if (!trimmed) return snippet ? [{ text: snippet, marked: false }] : [];

  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  if (snippet.toLowerCase().includes(trimmed.toLowerCase())) {
    const re = new RegExp(`(${escapeRe(trimmed)})`, "gi");
    const parts = snippet.split(re);
    const segments: SnippetSegment[] = [];
    for (const part of parts) {
      if (!part) continue;
      segments.push({
        text: part,
        marked: part.toLowerCase() === trimmed.toLowerCase(),
      });
    }
    return segments;
  }

  const terms = [...new Set(trimmed.split(/\s+/).filter((t) => t.length > 0))].sort(
    (a, b) => b.length - a.length,
  );
  if (terms.length === 0) return snippet ? [{ text: snippet, marked: false }] : [];
  const lowerTerms = new Set(terms.map((t) => t.toLowerCase()));
  const re = new RegExp(`(${terms.map(escapeRe).join("|")})`, "gi");
  const parts = snippet.split(re);
  const segments: SnippetSegment[] = [];
  for (const part of parts) {
    if (!part) continue;
    segments.push({
      text: part,
      marked: lowerTerms.has(part.toLowerCase()),
    });
  }
  return segments;
}

/**
 * Safely renders backend FTS5 `<mark>...</mark>` snippets (with Markdown syntax stripped
 * and all match terms highlighted) without `dangerouslySetInnerHTML`.
 */
function renderHighlightedSnippet(snippet: string, fallbackQuery: string): ReactNode {
  const cleaned = cleanSnippetMarkdownPreservingMarks(snippet);
  return parseHighlightedSnippetSegments(cleaned, fallbackQuery).map((seg, idx) =>
    seg.marked ? (
      <mark key={idx} className="nous-mark">
        {seg.text}
      </mark>
    ) : (
      <span key={idx}>{seg.text}</span>
    ),
  );
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const selectors = [
    'input:not([disabled]):not([tabindex="-1"])',
    'button:not([disabled]):not([tabindex="-1"])',
    'a[href]:not([tabindex="-1"])',
    '[tabindex]:not([tabindex="-1"])',
  ].join(",");
  return [...container.querySelectorAll<HTMLElement>(selectors)].filter(
    (el) => el.offsetParent !== null,
  );
}

const SCOPE_LABELS: Record<Exclude<CommandPaletteScope, "all">, string> = {
  commands: "系统命令 >",
  bots: "Bot 军团 @",
  workstreams_projects: "需求 / 项目 #",
};

export function CommandPalette({
  open,
  onOpenChange,
  hubUrl,
  bots,
  projects,
  sessions,
  workstreams = [],
  theme,
  inboxCount,
  pendingTakeoverCount = 0,
  onSelectSession,
  onOpenSessionInSplit,
  onSelectBot,
  onSelectProject,
  onSelectWorkstream,
  onCreateWorkstream,
  onOpenGlobalSearch,
  onNavigate,
  onToggleTheme,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [selectedValue, setSelectedValue] = useState("");
  const [ftsHits, setFtsHits] = useState<SessionSearchHit[]>([]);
  const [wsHits, setWsHits] = useState<WorkstreamSearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [isComposing, setIsComposing] = useState(false);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const closedBySelectionRef = useRef(false);
  const userNavigatedRef = useRef(false);
  const paletteIme = useImeCompositionGuard();

  const parsedQuery = useMemo(() => parseCommandPaletteScope(query), [query]);
  const { scope, cleanQuery } = parsedQuery;

  // Capture focus on open, pull focus into input via rAF, and restore previous focus cleanly on Esc
  useEffect(() => {
    if (open) {
      closedBySelectionRef.current = false;
      userNavigatedRef.current = false;
      previousFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;

      const rafId = window.requestAnimationFrame(() => {
        inputRef.current?.focus();
      });

      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          if (e.isComposing || e.keyCode === 229 || paletteIme.isComposingRef.current) {
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          onOpenChange(false);
        }
      };
      window.addEventListener("keydown", onKeyDown, true);
      return () => {
        window.cancelAnimationFrame(rafId);
        window.removeEventListener("keydown", onKeyDown, true);
      };
    }

    setQuery("");
    setSelectedValue("");
    setFtsHits([]);
    setWsHits([]);
    setSearching(false);
    setSearchError(null);
    setIsComposing(false);
    userNavigatedRef.current = false;
    if (!closedBySelectionRef.current && previousFocusRef.current) {
      const el = previousFocusRef.current;
      previousFocusRef.current = null;
      window.requestAnimationFrame(() => {
        if (el.isConnected) el.focus();
      });
    }
    return undefined;
  }, [open, onOpenChange]);

  useEffect(() => {
    userNavigatedRef.current = false;
  }, [query]);

  // Live debounced Hub FTS5 search scoped cleanly to active prefix (waits for IME compositionend)
  useEffect(() => {
    const trimmed = cleanQuery.trim();
    const shouldFetchSessions = scope === "all";
    const shouldFetchWorkstreams = scope === "all" || scope === "workstreams_projects";
    if (!open || trimmed.length < 2 || (!shouldFetchSessions && !shouldFetchWorkstreams)) {
      setFtsHits([]);
      setWsHits([]);
      setSearching(false);
      setSearchError(null);
      return;
    }
    if (isComposing) {
      setSearching(false);
      return;
    }

    const controller = new AbortController();
    setSearching(true);
    setSearchError(null);

    const timer = window.setTimeout(() => {
      const errors: string[] = [];
      const captureErr = (err: unknown) => {
        if (controller.signal.aborted) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        const msg = err instanceof Error ? err.message : String(err);
        if (msg) errors.push(msg);
      };

      void Promise.all([
        shouldFetchSessions
          ? hubFetch<{ hits: SessionSearchHit[] }>(
              hubUrl,
              `/api/v1/search?q=${encodeURIComponent(trimmed)}&limit=12`,
              { signal: controller.signal },
            ).catch((err) => {
              captureErr(err);
              return { hits: [] as SessionSearchHit[] };
            })
          : Promise.resolve({ hits: [] as SessionSearchHit[] }),
        shouldFetchWorkstreams
          ? hubFetch<{ hits: WorkstreamSearchHit[] }>(
              hubUrl,
              `/api/v1/workstreams/search?q=${encodeURIComponent(trimmed)}&limit=8&status=all`,
              { signal: controller.signal },
            ).catch((err) => {
              captureErr(err);
              return { hits: [] as WorkstreamSearchHit[] };
            })
          : Promise.resolve({ hits: [] as WorkstreamSearchHit[] }),
      ])
        .then(([sessRes, wsRes]) => {
          if (controller.signal.aborted) return;

          const seenSess = new Set<string>();
          const dedupedSess: SessionSearchHit[] = [];
          for (const hit of sessRes.hits ?? []) {
            if (!hit.sessionId || seenSess.has(hit.sessionId)) continue;
            seenSess.add(hit.sessionId);
            dedupedSess.push(hit);
          }

          const seenWs = new Set<string>();
          const dedupedWs: WorkstreamSearchHit[] = [];
          for (const hit of wsRes.hits ?? []) {
            if (!hit.workstreamId || seenWs.has(hit.workstreamId)) continue;
            seenWs.add(hit.workstreamId);
            dedupedWs.push(hit);
          }

          setWsHits(dedupedWs);
          setFtsHits(dedupedSess);
          setSearchError(errors[0] ?? null);
        })
        .finally(() => {
          if (!controller.signal.aborted) setSearching(false);
        });
    }, 200);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, cleanQuery, scope, hubUrl, isComposing]);

  const botNameById = useMemo(() => new Map(bots.map((b) => [b.id, b.name])), [bots]);
  const sessionById = useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions]);

  const recentSessions = useMemo(() => {
    const folded = foldRolloverChains(sessions.filter((s) => !s.archived));
    return folded
      .filter((c) => c.latest.status !== "closed")
      .sort(
        (a, b) =>
          Number(Boolean(b.latest.pinned)) - Number(Boolean(a.latest.pinned)) ||
          b.latest.updatedAt - a.latest.updatedAt,
      )
      .slice(0, 10);
  }, [sessions]);

  const showWorkstreamsAndProjects = scope === "all" || scope === "workstreams_projects";
  const showSessions = scope === "all";
  const showBots = scope === "all" || scope === "bots";
  const showCommands = scope === "all" || scope === "commands";

  // Synchronously gate FTS hits by current query length & scope during render so shortening
  // (e.g. "5h" -> "5" or IME cancel) never renders stale FTS groups for even one frame.
  const ftsQueryEligible = cleanQuery.trim().length >= 2;
  const visibleWsHits = showWorkstreamsAndProjects && ftsQueryEligible ? wsHits : [];
  const visibleFtsHits = showSessions && ftsQueryEligible ? ftsHits : [];

  const wsHitIds = useMemo(() => new Set(visibleWsHits.map((h) => h.workstreamId)), [visibleWsHits]);
  const sortedWorkstreams = useMemo(
    () =>
      [...workstreams]
        .filter((ws) => !wsHitIds.has(ws.id))
        .sort((a, b) => {
          if (a.status !== b.status) return a.status === "active" ? -1 : 1;
          return b.updatedAt - a.updatedAt;
        }),
    [workstreams, wsHitIds],
  );

  const wsItemValue = (hit: WorkstreamSearchHit) => buildWorkstreamFtsItemValue(hit);

  const ftsItemValue = (hit: SessionSearchHit) => {
    const matchedSess = sessionById.get(hit.sessionId);
    const botName = hit.botId
      ? botNameById.get(hit.botId)
      : matchedSess
        ? botNameById.get(matchedSess.botId)
        : undefined;
    const title =
      hit.sessionTitle ||
      (matchedSess ? getSessionDisplayTitle(matchedSess, botName) : hit.sessionId);
    return buildSessionFtsItemValue(hit, title);
  };

  useEffect(() => {
    if (!open || userNavigatedRef.current) return undefined;
    const rafId = window.requestAnimationFrame(() => {
      if (userNavigatedRef.current) return;
      const firstItem = dialogRef.current?.querySelector<HTMLElement>(
        '[cmdk-item]:not([aria-disabled="true"])',
      );
      const firstVal = firstItem?.getAttribute("data-value");
      if (firstVal) {
        setSelectedValue(firstVal);
        firstItem?.scrollIntoView({ block: "nearest" });
      } else if (visibleWsHits.length > 0 && onSelectWorkstream) {
        setSelectedValue(wsItemValue(visibleWsHits[0]!));
      } else if (visibleFtsHits.length > 0) {
        setSelectedValue(ftsItemValue(visibleFtsHits[0]!));
      }
    });
    return () => window.cancelAnimationFrame(rafId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, query, visibleWsHits, visibleFtsHits, onSelectWorkstream]);

  const closeAfter = (fn: () => void) => {
    closedBySelectionRef.current = true;
    inputRef.current?.blur();
    onOpenChange(false);
    fn();
  };

  const openInSplit = (sessionId: string) => {
    closeAfter(() => {
      if (onOpenSessionInSplit) {
        onOpenSessionInSplit(sessionId);
      } else {
        dispatchOpenSplitSession(sessionId);
      }
    });
  };

  const applyScopePrefix = (prefix: ">" | "@" | "#") => {
    const next = `${prefix} ${cleanQuery}`.trimStart();
    const nextParsed = parseCommandPaletteScope(next);
    if (nextParsed.cleanQuery.trim().length < 2) {
      setFtsHits([]);
      setWsHits([]);
      setSearching(false);
    } else {
      if (nextParsed.scope !== "all") setFtsHits([]);
      if (nextParsed.scope !== "all" && nextParsed.scope !== "workstreams_projects") setWsHits([]);
    }
    setQuery(next);
    window.requestAnimationFrame(() => inputRef.current?.focus());
  };

  const handleDialogKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End") {
      userNavigatedRef.current = true;
      return;
    }
    if (e.key === "Enter" && e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
      const selectedItem = dialogRef.current?.querySelector<HTMLElement>(
        '[cmdk-item][aria-selected="true"]',
      );
      const splitSid = selectedItem?.getAttribute("data-session-id")?.trim();
      if (splitSid) {
        e.preventDefault();
        e.stopPropagation();
        openInSplit(splitSid);
        return;
      }
    }
    if (e.key === "Tab" && dialogRef.current) {
      const focusables = getFocusableElements(dialogRef.current);
      if (focusables.length === 0) {
        e.preventDefault();
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement;
      if (e.shiftKey) {
        if (active === first || !dialogRef.current.contains(active)) {
          e.preventDefault();
          last.focus();
        }
      } else if (active === last || !dialogRef.current.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    }
  };

  return (
    <>
      {open && (
        <div
          className="cmdk-overlay"
          onClick={(e) => {
            if (e.target === e.currentTarget) onOpenChange(false);
          }}
        >
          <div
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            data-state="open"
            aria-label="全局命令与检索"
            onKeyDown={handleDialogKeyDown}
            style={{ width: "100%", maxWidth: 620 }}
          >
            <Command
              className="cmdk-dialog"
              label="全局命令与检索"
              filter={commandPaletteFilter}
              value={selectedValue}
              onValueChange={setSelectedValue}
            >
              <div className="cmdk-input-wrap">
                {searching ? (
                  <Loader2 size={16} className="animate-spin" color="var(--accent-primary)" />
                ) : (
                  <Search size={16} color="var(--text-muted)" />
                )}
                {scope !== "all" && (
                  <span
                    data-testid="cmdk-scope-pill"
                    className="ui-badge ui-badge-accent"
                    style={{ flexShrink: 0 }}
                  >
                    {SCOPE_LABELS[scope]}
                  </span>
                )}
                <Command.Input
                  ref={inputRef}
                  className="cmdk-input"
                  value={query}
                  onValueChange={(next) => {
                    userNavigatedRef.current = false;
                    const nextParsed = parseCommandPaletteScope(next);
                    if (nextParsed.cleanQuery.trim().length < 2) {
                      setFtsHits([]);
                      setWsHits([]);
                      setSearching(false);
                    } else {
                      if (nextParsed.scope !== "all") setFtsHits([]);
                      if (
                        nextParsed.scope !== "all" &&
                        nextParsed.scope !== "workstreams_projects"
                      ) {
                        setWsHits([]);
                      }
                    }
                    setQuery(next);
                  }}
                  onCompositionStart={() => {
                    paletteIme.compositionProps.onCompositionStart();
                    setIsComposing(true);
                  }}
                  onCompositionEnd={() => {
                    paletteIme.compositionProps.onCompositionEnd();
                    setIsComposing(false);
                  }}
                  onKeyDownCapture={(e) => {
                    if (e.key === "Enter" && paletteIme.isImeEnterOrComposing(e)) {
                      e.stopPropagation();
                    }
                  }}
                  placeholder="搜索会话、需求，或输入 > 命令 · @ Bot · # 需求/项目..."
                  autoFocus
                />
                <button
                  type="button"
                  className="cmdk-esc-btn mono"
                  onClick={() => onOpenChange(false)}
                  aria-label="关闭命令面板"
                  title="按 Esc 或点击关闭"
                >
                  ESC
                </button>
              </div>

              <Command.List className="cmdk-list">
                {searchError && ftsQueryEligible && (
                  <div
                    role="alert"
                    data-testid="cmdk-search-error"
                    style={{
                      margin: "6px 10px 4px",
                      padding: "6px 10px",
                      borderRadius: "var(--radius-sm)",
                      background: "var(--status-danger-bg)",
                      color: "var(--status-danger)",
                      fontSize: 11.5,
                      lineHeight: 1.45,
                    }}
                  >
                    全文检索请求失败：{searchError}（仍可从本地列表中选择匹配项）
                  </div>
                )}
                <Command.Empty>
                  {searching ? "正在检索需求与历史会话..." : "未找到匹配项"}
                </Command.Empty>

                {/* 0. Workstream FTS5 Cold/Active Search Hits */}
                {showWorkstreamsAndProjects && visibleWsHits.length > 0 && onSelectWorkstream && (
                  <Command.Group
                    value="cmdk-group-ws-fts"
                    heading={`需求全文命中 (${visibleWsHits.length})`}
                  >
                    {visibleWsHits.map((hit) => {
                      const preview =
                        hit.snippet ||
                        (hit.closureSummary || hit.briefMd || "").replace(/\s+/g, " ").slice(0, 140);
                      const sourceLabel = formatWorkstreamMatchSource(
                        hit.matchSource,
                        hit.matchDocTitle,
                        hit.matchDocSlug,
                      );
                      const shortId = hit.workstreamId.slice(0, 10);
                      return (
                        <Command.Item
                          key={`ws_fts_${hit.workstreamId}`}
                          value={wsItemValue(hit)}
                          onSelect={() => closeAfter(() => onSelectWorkstream(hit.workstreamId))}
                        >
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 600 }}>
                              {hit.status === "archived" ? (
                                <Archive size={13} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                              ) : (
                                <Layers size={13} style={{ flexShrink: 0, color: "var(--accent-primary)" }} />
                              )}
                              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                {hit.title}
                              </span>
                              <span className={`ui-badge ${hit.status === "active" ? "ui-badge-ok" : ""}`}>
                                {hit.status === "active" ? "进行中" : "已归档"}
                              </span>
                              {sourceLabel && (
                                <span
                                  className="ui-badge ui-badge-accent"
                                  style={{ maxWidth: 140, overflow: "hidden", textOverflow: "ellipsis" }}
                                >
                                  {sourceLabel}
                                </span>
                              )}
                            </div>
                            {preview && (
                              <div
                                style={{
                                  fontSize: 12,
                                  color: "var(--text-muted)",
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                  whiteSpace: "nowrap",
                                  marginTop: 2,
                                }}
                              >
                                {renderHighlightedSnippet(preview, cleanQuery)}
                              </div>
                            )}
                          </div>
                          <div
                            style={{
                              display: "flex",
                              flexDirection: "column",
                              alignItems: "flex-end",
                              gap: 2,
                              flexShrink: 0,
                              fontSize: 11,
                              color: "var(--text-muted)",
                            }}
                          >
                            <span>{formatRelativeTime(hit.updatedAt)}</span>
                            <span className="mono" style={{ opacity: 0.78 }}>{shortId}</span>
                          </div>
                        </Command.Item>
                      );
                    })}
                  </Command.Group>
                )}

                {/* 1. FTS5 Full-Text Hits */}
                {showSessions && visibleFtsHits.length > 0 && (
                  <Command.Group
                    value="cmdk-group-sess-fts"
                    heading={`历史消息全文命中 (${visibleFtsHits.length})`}
                  >
                    {visibleFtsHits.map((hit, idx) => {
                      const matchedSess = sessionById.get(hit.sessionId);
                      const botName = hit.botId
                        ? botNameById.get(hit.botId)
                        : matchedSess
                          ? botNameById.get(matchedSess.botId)
                          : undefined;
                      const title =
                        hit.sessionTitle ||
                        (matchedSess ? getSessionDisplayTitle(matchedSess, botName) : hit.sessionId);
                      const previewText = hit.snippet || hit.content.slice(0, 160);
                      const shortId = hit.sessionId.slice(0, 10);
                      return (
                        <Command.Item
                          key={`${hit.sessionId}_${hit.turnIndex ?? idx}`}
                          value={ftsItemValue(hit)}
                          data-session-id={hit.sessionId}
                          onSelect={() => closeAfter(() => onSelectSession(hit.sessionId, hit.turnIndex))}
                        >
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div
                              style={{
                                display: "flex",
                                alignItems: "center",
                                gap: 6,
                                fontSize: 12,
                                fontWeight: 600,
                                color: "var(--text-primary)",
                              }}
                            >
                              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                {title}
                              </span>
                              {botName && <span className="ui-badge">{botName}</span>}
                              {typeof hit.turnIndex === "number" && hit.turnIndex > 0 && (
                                <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)", flexShrink: 0 }}>
                                  Turn #{hit.turnIndex}
                                </span>
                              )}
                            </div>
                            <div
                              style={{
                                fontSize: 12,
                                color: "var(--text-muted)",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                                marginTop: 2,
                              }}
                            >
                              {renderHighlightedSnippet(previewText, cleanQuery)}
                            </div>
                          </div>
                          <div
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 6,
                              flexShrink: 0,
                              fontSize: 11,
                              color: "var(--text-muted)",
                            }}
                          >
                            <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 2 }}>
                              {matchedSess && <span>{formatRelativeTime(matchedSess.updatedAt)}</span>}
                              <span className="mono" style={{ opacity: 0.78 }}>{shortId}</span>
                            </div>
                            <button
                              type="button"
                              data-testid={`cmdk-split-fts-${hit.sessionId}`}
                              className="ui-btn ui-btn-ghost ui-btn-xs"
                              style={{ width: 22, height: 22, padding: 0 }}
                              title="在分屏对比中打开 (Alt+Enter)"
                              aria-label={`在分屏中打开 ${title}`}
                              onClick={(ev) => {
                                ev.preventDefault();
                                ev.stopPropagation();
                                openInSplit(hit.sessionId);
                              }}
                            >
                              <Columns2 size={12} />
                            </button>
                          </div>
                        </Command.Item>
                      );
                    })}
                  </Command.Group>
                )}

                {/* 2. Workstreams */}
                {showWorkstreamsAndProjects && sortedWorkstreams.length > 0 && onSelectWorkstream && (
                  <Command.Group value="cmdk-group-workstreams" heading="需求 / 工作流 (Workstreams)">
                    {sortedWorkstreams.slice(0, 12).map((ws) => (
                      <Command.Item
                        key={ws.id}
                        value={`workstream 需求 事项 ${ws.title} ${(ws.tags ?? []).join(" ")} ${ws.status} ${ws.id}`}
                        onSelect={() => closeAfter(() => onSelectWorkstream(ws.id))}
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                          {ws.status === "archived" ? (
                            <Archive size={14} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                          ) : (
                            <Layers size={14} style={{ flexShrink: 0, color: "var(--accent-primary)" }} />
                          )}
                          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {ws.title}
                          </span>
                        </span>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                          {ws.status === "archived" ? (
                            <span className="ui-badge">已归档</span>
                          ) : (
                            <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                              {ws.activeSessionCount} 会话
                            </span>
                          )}
                          <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                            {formatRelativeTime(ws.updatedAt)}
                          </span>
                        </span>
                      </Command.Item>
                    ))}
                  </Command.Group>
                )}

                {/* 3. Recent Sessions */}
                {showSessions && recentSessions.length > 0 && (
                  <Command.Group value="cmdk-group-recent-sessions" heading="最近会话">
                    {recentSessions.map((chain) => {
                      const sess = chain.latest;
                      const botName = botNameById.get(sess.botId);
                      const title = getSessionDisplayTitle(sess, botName);
                      return (
                        <Command.Item
                          key={sess.id}
                          value={`session ${title} ${sess.firstUserPreview ?? ""} ${sess.id} ${botName ?? ""} ${sess.branchName ?? ""}`}
                          data-session-id={sess.id}
                          onSelect={() => closeAfter(() => onSelectSession(sess.id))}
                        >
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                            {sess.pinned ? (
                              <Pin size={13} style={{ flexShrink: 0, color: "var(--accent-primary)" }} />
                            ) : (
                              <MessageSquare size={14} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                            )}
                            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {title}
                            </span>
                            {chain.segmentCount > 1 && (
                              <span className="ui-badge" style={{ flexShrink: 0 }}>
                                {chain.segmentCount} 段
                              </span>
                            )}
                          </span>
                          <span
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 6,
                              flexShrink: 0,
                              fontSize: 11,
                              color: "var(--text-muted)",
                            }}
                          >
                            <span className="mono">{botName ?? sess.botId}</span>
                            <span>{formatRelativeTime(sess.updatedAt)}</span>
                            <button
                              type="button"
                              data-testid={`cmdk-split-session-${sess.id}`}
                              className="ui-btn ui-btn-ghost ui-btn-xs"
                              style={{ width: 22, height: 22, padding: 0 }}
                              title="在分屏对比中打开 (Alt+Enter)"
                              aria-label={`在分屏中打开 ${title}`}
                              onClick={(ev) => {
                                ev.preventDefault();
                                ev.stopPropagation();
                                openInSplit(sess.id);
                              }}
                            >
                              <Columns2 size={12} />
                            </button>
                          </span>
                        </Command.Item>
                      );
                    })}
                  </Command.Group>
                )}

                {/* 4. Bots */}
                {showBots && bots.length > 0 && (
                  <Command.Group value="cmdk-group-bots" heading="Bots 军团">
                    {bots.map((bot) => (
                      <Command.Item
                        key={bot.id}
                        value={`bot ${bot.name} ${bot.description ?? ""} ${bot.defaultModel} ${bot.defaultNodeId}`}
                        onSelect={() => closeAfter(() => onSelectBot(bot.id))}
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                          <Bot size={15} style={{ color: "var(--text-muted)" }} />
                          <span>{bot.name}</span>
                        </span>
                        <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          {bot.defaultModel}
                        </span>
                      </Command.Item>
                    ))}
                  </Command.Group>
                )}

                {/* 5. Projects */}
                {showWorkstreamsAndProjects && projects.length > 0 && (
                  <Command.Group value="cmdk-group-projects" heading="Projects 项目仓库">
                    {projects.map((proj) => (
                      <Command.Item
                        key={proj.id}
                        value={`project ${proj.name} ${proj.repoPath} ${proj.nodeId}`}
                        onSelect={() => closeAfter(() => onSelectProject(proj.id))}
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                          <FolderGit2 size={15} style={{ color: "var(--text-muted)" }} />
                          <span>{proj.name}</span>
                        </span>
                        <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          {proj.defaultBranch} · {proj.nodeId}
                        </span>
                      </Command.Item>
                    ))}
                  </Command.Group>
                )}

                {/* 6. Built-in Quick Actions with right-aligned <kbd> shortcut hints */}
                {showCommands && (
                  <Command.Group value="cmdk-group-commands" heading="系统命令">
                    <Command.Item
                      value="action new chat session 新建对话 开始新会话"
                      onSelect={() =>
                        closeAfter(() => {
                          window.dispatchEvent(
                            new CustomEvent("nous:native-action", {
                              detail: { action: "new-session", source: "command-palette" },
                            }),
                          );
                        })
                      }
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                        <Plus size={15} /> 新建对话
                      </span>
                      <kbd className="nous-kbd">{formatShortcut("N")}</kbd>
                    </Command.Item>
                    {onOpenGlobalSearch && (
                      <Command.Item
                        value="action global search 全局搜索 全文检索 消息 需求 文档"
                        onSelect={() => closeAfter(onOpenGlobalSearch)}
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                          <Search size={15} /> 全局全文搜索 (会话 · 需求 · 文档)
                        </span>
                        <kbd className="nous-kbd">{formatShortcut("F", { shift: true })}</kbd>
                      </Command.Item>
                    )}
                    <Command.Item
                      value="action prompt templates slash 提示词模板 管理模板 斜杠模板"
                      onSelect={() => closeAfter(() => dispatchOpenTemplateManager())}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                        <Bookmark size={15} /> 管理提示词模板 (/ 模板库)
                      </span>
                    </Command.Item>
                    <Command.Item
                      value="action multi bot broadcast compare ab 多 Bot 并发派发 A-B 对比 分屏对比"
                      onSelect={() => closeAfter(() => dispatchOpenBroadcastModal())}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                        <Columns2 size={15} color="var(--accent-primary)" /> 多 Bot 并发派发 / A-B 对比
                      </span>
                    </Command.Item>
                    <Command.Item
                      value="action toggle theme 切换主题 深色 浅色 dark light"
                      onSelect={() => closeAfter(onToggleTheme)}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                        {theme === "light" ? <Moon size={15} /> : <Sun size={15} />}
                        切换到{theme === "light" ? "深色" : "浅色"}主题
                      </span>
                    </Command.Item>
                    {isTauriDesktop() && (
                      <Command.Item
                        data-testid="cmdk-toggle-always-on-top"
                        value="action always on top pin window 切换窗口置顶 窗口置顶 置顶"
                        onSelect={() =>
                          closeAfter(() => {
                            void toggleWindowAlwaysOnTop();
                          })
                        }
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                          <Pin size={15} /> 切换窗口置顶
                        </span>
                      </Command.Item>
                    )}
                    {onCreateWorkstream && (
                      <Command.Item
                        value="action create new workstream 新建需求 工作流 事项"
                        onSelect={() => closeAfter(onCreateWorkstream)}
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                          <Plus size={15} color="var(--accent-primary)" /> 新建需求 / 工作流
                        </span>
                      </Command.Item>
                    )}
                    <Command.Item
                      value="action toggle sidebar 折叠 展开 侧边栏"
                      onSelect={() =>
                        closeAfter(() => {
                          window.dispatchEvent(
                            new CustomEvent("nous:native-action", { detail: { action: "toggle-sidebar" } }),
                          );
                        })
                      }
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                        <PanelLeft size={15} /> 折叠 / 展开侧边栏
                      </span>
                      <kbd className="nous-kbd">{formatShortcut("B")}</kbd>
                    </Command.Item>
                    <Command.Item
                      data-testid="cmdk-open-sidechat"
                      value="action side chat sidechat btw aside 旁聊 侧边提问"
                      onSelect={() =>
                        closeAfter(() => {
                          window.dispatchEvent(
                            new CustomEvent("nous:open-inspector-tab", {
                              cancelable: true,
                              detail: { tab: "sidechat", toggle: true },
                            }),
                          );
                        })
                      }
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                        <MessagesSquare size={15} color="var(--accent-primary)" /> 旁聊 / Side Chat
                      </span>
                      <kbd className="nous-kbd">{sidechatShortcutLabel()}</kbd>
                    </Command.Item>
                    <Command.Item
                      value="action toggle inspector 切换右侧检查器 工作区"
                      onSelect={() =>
                        closeAfter(() => {
                          window.dispatchEvent(
                            new CustomEvent("nous:native-action", { detail: { action: "toggle-inspector" } }),
                          );
                        })
                      }
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                        <PanelRight size={15} /> 切换右侧工作区 / 检查器
                      </span>
                      <kbd className="nous-kbd">{inspectorShortcutLabel()}</kbd>
                    </Command.Item>
                    <Command.Item
                      value="action goto inbox needs you 待你处理 审批"
                      onSelect={() => closeAfter(() => onNavigate("inbox"))}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                        <Inbox size={15} /> 待你处理 (Needs You)
                      </span>
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                        {inboxCount > 0 && <span className="ui-badge ui-badge-danger">{inboxCount}</span>}
                        <kbd className="nous-kbd">{formatShortcut("I", { shift: true })}</kbd>
                      </span>
                    </Command.Item>
                    <Command.Item
                      value="action history back 后退 上一个会话"
                      onSelect={() => closeAfter(() => window.history.back())}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                        <ArrowLeft size={15} /> 返回上一会话 / 页面
                      </span>
                      <kbd className="nous-kbd">{formatShortcut("[")}</kbd>
                    </Command.Item>
                    <Command.Item
                      value="action history forward 前进 下一个会话"
                      onSelect={() => closeAfter(() => window.history.forward())}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                        <ArrowRight size={15} /> 前进至下一会话 / 页面
                      </span>
                      <kbd className="nous-kbd">{formatShortcut("]")}</kbd>
                    </Command.Item>
                    <Command.Item
                      value="action goto observatory 跳转观测 观测统计 定时任务"
                      onSelect={() => closeAfter(() => onNavigate("observatory"))}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                        <Activity size={15} /> 观测统计与定时任务
                      </span>
                    </Command.Item>
                    <Command.Item
                      value="action goto nodes 跳转节点 主机 节点管理"
                      onSelect={() => closeAfter(() => onNavigate("nodes"))}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                        <Server size={15} /> 主机与节点管理
                      </span>
                    </Command.Item>
                    <Command.Item
                      data-testid="cmdk-open-cua"
                      value="action goto cua desktop computer use 打开桌面 CUA 控制台 远程桌面 窗口控制"
                      onSelect={() => closeAfter(() => onNavigate("cua"))}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                        <Monitor size={15} color="var(--accent-primary)" /> 打开桌面 CUA 控制台
                      </span>
                    </Command.Item>
                    <Command.Item
                      value="action goto browser 浏览器 浏览器接管 登录态 实时接管"
                      onSelect={() => closeAfter(() => onNavigate("browser"))}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                        <Globe size={15} /> 浏览器接管
                      </span>
                      {pendingTakeoverCount > 0 && (
                        <span className="ui-badge ui-badge-warn">{pendingTakeoverCount}</span>
                      )}
                    </Command.Item>
                    <Command.Item
                      value="action goto settings 跳转设置 系统设置 全局规则"
                      onSelect={() => closeAfter(() => onNavigate("settings"))}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                        <Settings size={15} /> 系统设置与全局规则
                      </span>
                      <kbd className="nous-kbd">{formatShortcut(",")}</kbd>
                    </Command.Item>
                    <Command.Item
                      value="action shortcuts cheatsheet 快捷键一览 键盘帮助"
                      onSelect={() =>
                        closeAfter(() => {
                          window.dispatchEvent(new CustomEvent(TOGGLE_SHORTCUT_CHEATSHEET_EVENT));
                        })
                      }
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                        <Keyboard size={15} /> 查看键盘快捷键一览
                      </span>
                      <kbd className="nous-kbd">?</kbd>
                    </Command.Item>
                  </Command.Group>
                )}
              </Command.List>

              <div className="cmdk-footer" data-testid="cmdk-scope-hints">
                <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    style={{ height: 20, padding: "0 4px", gap: 4, color: "var(--text-muted)" }}
                    onClick={() => applyScopePrefix(">")}
                  >
                    <kbd className="nous-kbd" style={{ height: 17, minWidth: 17 }}>&gt;</kbd>
                    <span>系统命令</span>
                  </button>
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    style={{ height: 20, padding: "0 4px", gap: 4, color: "var(--text-muted)" }}
                    onClick={() => applyScopePrefix("@")}
                  >
                    <kbd className="nous-kbd" style={{ height: 17, minWidth: 17 }}>@</kbd>
                    <span>Bot 军团</span>
                  </button>
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    style={{ height: 20, padding: "0 4px", gap: 4, color: "var(--text-muted)" }}
                    onClick={() => applyScopePrefix("#")}
                  >
                    <kbd className="nous-kbd" style={{ height: 17, minWidth: 17 }}>#</kbd>
                    <span>需求/项目</span>
                  </button>
                </div>
                <span className="mono" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <span>↑↓ 选择 · ↵ 打开 · {isMacOS() ? "⌥↵" : "Alt+↵"} 分屏</span>
                  <span>·</span>
                  <span>? 快捷键</span>
                </span>
              </div>
            </Command>
          </div>
        </div>
      )}

      {/* Global Keyboard Shortcut Cheat-Sheet Modal (listens to '?' / nous:toggle-shortcut-cheatsheet) */}
      <ShortcutCheatSheetModal />
    </>
  );
}
