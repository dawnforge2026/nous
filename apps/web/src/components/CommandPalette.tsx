import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Command } from "cmdk";
import { toast } from "sonner";
import { useImeCompositionGuard } from "../lib/ime.js";
import {
  Activity,
  Archive,
  ArrowLeft,
  ArrowRight,
  Bookmark,
  BookOpen,
  Bot,
  Brain,
  Clock,
  Columns2,
  FileText,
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
  SlidersHorizontal,
  Sun,
  Trash2,
  Workflow,
} from "lucide-react";
import {
  fetchGlobalSearchUnified,
  formatRelativeTime,
  getSessionDisplayTitle,
  HubApiError,
  hubFetch,
  type BotSummary,
  type GlobalSearchHitUnified,
  type ProjectSummary,
  type SessionSearchHit,
  type SessionSummary,
  type WorkstreamSearchHit,
  type WorkstreamSummary,
} from "../lib/api.js";
import { formatShortcut, inspectorShortcutLabel, isMacOS, sidechatShortcutLabel } from "../lib/platform.js";
import { dispatchOpenSplitSession } from "../hooks/useCockpitNavigation.js";
import { loadUiDensity, saveUiDensity } from "../hooks/useThemeAndViewport.js";
import { foldRolloverChains } from "../lib/rollover-chains.js";
import { isTauriDesktop, toggleWindowAlwaysOnTop } from "../lib/tauri-bridge.js";
import {
  ShortcutCheatSheetModal,
  TOGGLE_SHORTCUT_CHEATSHEET_EVENT,
} from "./ui/ShortcutCheatSheetModal.js";
import { dispatchOpenTemplateManager } from "../lib/prompt-templates.js";
import { dispatchOpenBroadcastModal } from "./MultiBotBroadcastModal.js";
import { dispatchOpenWorkstreamsRecipes } from "../views/workstream/helpers.js";
import {
  buildSessionFtsItemValue,
  buildUnifiedFtsItemValue,
  buildWorkstreamFtsItemValue,
  cleanSnippetMarkdownPreservingMarks,
  clearRecentGlobalSearches,
  commandPaletteFilter,
  formatWorkstreamMatchSource,
  FTS_ITEM_VALUE_PREFIX,
  getFocusableElements,
  parseCommandPaletteScope,
  parseHighlightedSnippetSegments,
  readRecentGlobalSearches,
  saveRecentGlobalSearch,
  type CommandPaletteScope,
  type OmniSearchMode,
  type ParsedCommandPaletteQuery,
  type SnippetSegment,
} from "./omni-search/helpers.js";
import "../styles/shell-craft3.css";

export {
  buildSessionFtsItemValue,
  buildUnifiedFtsItemValue,
  buildWorkstreamFtsItemValue,
  cleanSnippetMarkdownPreservingMarks,
  commandPaletteFilter,
  formatWorkstreamMatchSource,
  FTS_ITEM_VALUE_PREFIX,
  parseCommandPaletteScope,
  parseHighlightedSnippetSegments,
  type CommandPaletteScope,
  type OmniSearchMode,
  type ParsedCommandPaletteQuery,
  type SnippetSegment,
};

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
  /** `"omni"` for ⌘K unified commands + instant search; `"search"` for ⌘⇧F deep content search. */
  initialMode?: OmniSearchMode;
  onSelectSession: (sessionId: string, turnIndex?: number) => void;
  /** Optional handler to open a session in Dual-Pane Split View (Alt+Enter or split button). */
  onOpenSessionInSplit?: (sessionId: string) => void;
  onSelectBot: (botId: string) => void;
  onSelectProject: (projectId: string) => void;
  onSelectWorkstream?: (workstreamId: string) => void;
  onSelectKnowledgeOrMemory?: (item: {
    kind: "knowledge" | "memory";
    botId?: string;
    path?: string;
    category?: string;
    memoryKey?: string;
    scope?: string;
  }) => void;
  onCreateWorkstream?: () => void;
  onOpenGlobalSearch?: () => void;
  onNavigate: (view: "inbox" | "workstreams" | "nodes" | "cua" | "browser" | "observatory" | "settings") => void;
  onToggleTheme: () => void;
  /** Optional initial query / unified hits for deterministic tests. */
  initialQuery?: string;
  initialUnifiedHits?: GlobalSearchHitUnified[];
}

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

const SCOPE_LABELS: Record<Exclude<CommandPaletteScope, "all">, string> = {
  commands: "系统命令 >",
  bots: "Bot 军团 @",
  workstreams_projects: "需求 / 项目 #",
  messages: "消息全文",
  knowledge_memory: "知识与记忆",
};

const OMNI_SCOPE_CHIPS: ReadonlyArray<{ id: CommandPaletteScope; label: string }> = [
  { id: "all", label: "全部" },
  { id: "messages", label: "消息" },
  { id: "workstreams_projects", label: "需求/文档" },
  { id: "knowledge_memory", label: "知识与记忆" },
  { id: "bots", label: "Bot" },
  { id: "commands", label: "命令" },
];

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
  initialMode = "omni",
  onSelectSession,
  onOpenSessionInSplit,
  onSelectBot,
  onSelectProject,
  onSelectWorkstream,
  onSelectKnowledgeOrMemory,
  onCreateWorkstream,
  onOpenGlobalSearch,
  onNavigate,
  onToggleTheme,
  initialQuery = "",
  initialUnifiedHits,
}: CommandPaletteProps) {
  const [query, setQuery] = useState(initialQuery);
  const [chipScope, setChipScope] = useState<CommandPaletteScope>(() =>
    initialMode === "search" ? "messages" : "all",
  );
  const [selectedValue, setSelectedValue] = useState("");
  const [unifiedHits, setUnifiedHits] = useState<GlobalSearchHitUnified[]>(
    () => initialUnifiedHits ?? [],
  );
  const [legacyFtsHits, setLegacyFtsHits] = useState<SessionSearchHit[]>([]);
  const [legacyWsHits, setLegacyWsHits] = useState<WorkstreamSearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [isComposing, setIsComposing] = useState(false);
  const [recentQueries, setRecentQueries] = useState<string[]>(() => readRecentGlobalSearches());
  const [uiDensity, setUiDensity] = useState(() => loadUiDensity());

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const closedBySelectionRef = useRef(false);
  const userNavigatedRef = useRef(false);
  const paletteIme = useImeCompositionGuard();

  const parsedQuery = useMemo(() => parseCommandPaletteScope(query), [query]);
  const effectiveScope: CommandPaletteScope = parsedQuery.prefix
    ? parsedQuery.scope
    : chipScope;
  const cleanQuery = parsedQuery.cleanQuery;

  // Sync mode when reopening between ⌘K ("omni") and ⌘⇧F ("search")
  useEffect(() => {
    if (open) {
      setChipScope(initialMode === "search" ? "messages" : "all");
      setRecentQueries(readRecentGlobalSearches());
      setUiDensity(loadUiDensity());
    }
  }, [open, initialMode]);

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

    setQuery(initialQuery);
    setSelectedValue("");
    if (!initialUnifiedHits) setUnifiedHits([]);
    setLegacyFtsHits([]);
    setLegacyWsHits([]);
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
  }, [open, onOpenChange, initialQuery, initialUnifiedHits]);

  useEffect(() => {
    userNavigatedRef.current = false;
  }, [query, chipScope]);

  // Live debounced unified cross-corpus search via Wave 1A's cached GET /api/v1/search/global
  // with graceful fallback to legacy /api/v1/search + /api/v1/workstreams/search on 404.
  useEffect(() => {
    const trimmed = cleanQuery.trim();
    const shouldFetchRemote =
      effectiveScope === "all" ||
      effectiveScope === "messages" ||
      effectiveScope === "workstreams_projects" ||
      effectiveScope === "knowledge_memory";

    if (!open || trimmed.length < 2 || !shouldFetchRemote || !hubUrl) {
      if (!initialUnifiedHits) setUnifiedHits([]);
      setLegacyFtsHits([]);
      setLegacyWsHits([]);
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
      void fetchGlobalSearchUnified(hubUrl, {
        q: trimmed,
        limit: 30,
        signal: controller.signal,
      })
        .then(async (res) => {
          if (controller.signal.aborted) return;
          if (!Array.isArray(res?.hits)) {
            await runLegacySearchFallback();
            return;
          }
          setUnifiedHits(res.hits);
          setLegacyFtsHits([]);
          setLegacyWsHits([]);
          setSearchError(null);
        })
        .catch(async (err: unknown) => {
          if (controller.signal.aborted) return;
          if (err instanceof DOMException && err.name === "AbortError") return;

          const is404 =
            (err instanceof HubApiError && err.status === 404) ||
            (err instanceof Error && /\b404\b|not found/i.test(err.message));

          if (is404) {
            await runLegacySearchFallback();
            return;
          }

          setUnifiedHits([]);
          setSearchError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          if (!controller.signal.aborted) setSearching(false);
        });
    }, 180);

    async function runLegacySearchFallback() {
      const errors: string[] = [];
      const captureErr = (e: unknown) => {
        if (controller.signal.aborted) return;
        if (e instanceof DOMException && e.name === "AbortError") return;
        const msg = e instanceof Error ? e.message : String(e);
        if (msg) errors.push(msg);
      };
      const [sessRes, wsRes] = await Promise.all([
        effectiveScope === "all" || effectiveScope === "messages"
          ? hubFetch<{ hits: SessionSearchHit[] }>(
              hubUrl,
              `/api/v1/search?q=${encodeURIComponent(trimmed)}&limit=12`,
              { signal: controller.signal },
            ).catch((e) => {
              captureErr(e);
              return { hits: [] as SessionSearchHit[] };
            })
          : Promise.resolve({ hits: [] as SessionSearchHit[] }),
        effectiveScope === "all" || effectiveScope === "workstreams_projects"
          ? hubFetch<{ hits: WorkstreamSearchHit[] }>(
              hubUrl,
              `/api/v1/workstreams/search?q=${encodeURIComponent(trimmed)}&limit=8&status=all`,
              { signal: controller.signal },
            ).catch((e) => {
              captureErr(e);
              return { hits: [] as WorkstreamSearchHit[] };
            })
          : Promise.resolve({ hits: [] as WorkstreamSearchHit[] }),
      ]);
      if (controller.signal.aborted) return;
      setUnifiedHits([]);
      setLegacyFtsHits(sessRes.hits ?? []);
      setLegacyWsHits(wsRes.hits ?? []);
      setSearchError(errors[0] ?? null);
    }

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, cleanQuery, effectiveScope, hubUrl, isComposing, initialUnifiedHits]);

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

  const showWorkstreamsAndProjects =
    effectiveScope === "all" || effectiveScope === "workstreams_projects";
  const showSessions = effectiveScope === "all" || effectiveScope === "messages";
  const showKnowledgeMemory = effectiveScope === "all" || effectiveScope === "knowledge_memory";
  const showBots = effectiveScope === "all" || effectiveScope === "bots";
  const showCommands = effectiveScope === "all" || effectiveScope === "commands";

  // Synchronously gate FTS hits by current query length & scope during render so shortening
  // (e.g. "5h" -> "5" or IME cancel) never renders stale FTS groups for even one frame.
  const ftsQueryEligible = cleanQuery.trim().length >= 2 || Boolean(initialUnifiedHits?.length);

  const visibleFtsHits = useMemo<SessionSearchHit[]>(() => {
    if (!showSessions || !ftsQueryEligible) return [];
    const seen = new Set<string>();
    const out: SessionSearchHit[] = [];
    for (const h of unifiedHits) {
      if (h.type !== "message" && h.type !== "session" && h.type !== "bookmark") continue;
      const sid = h.sessionId || h.id;
      if (!sid) continue;
      const key = `${sid}:${h.turnIndex ?? -1}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        sessionId: sid,
        sessionTitle: h.title,
        botId: h.botId,
        role: h.role ?? "assistant",
        turnIndex: h.turnIndex,
        snippet: h.snippet || h.note || "",
        content: h.snippet || h.title,
      });
    }
    for (const h of legacyFtsHits) {
      if (!h.sessionId) continue;
      const key = `${h.sessionId}:${h.turnIndex ?? -1}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(h);
    }
    return out.slice(0, 14);
  }, [showSessions, ftsQueryEligible, unifiedHits, legacyFtsHits]);

  const visibleWsHits = useMemo<WorkstreamSearchHit[]>(() => {
    if (!showWorkstreamsAndProjects || !ftsQueryEligible) return [];
    const seen = new Set<string>();
    const out: WorkstreamSearchHit[] = [];
    for (const h of unifiedHits) {
      if (h.type !== "workstream" && h.type !== "doc") continue;
      const wid = h.workstreamId || h.id;
      const key = h.type === "doc" ? `doc:${wid}:${h.slug ?? h.id}` : `ws:${wid}`;
      if (!wid || seen.has(key)) continue;
      seen.add(key);
      out.push({
        workstreamId: wid,
        title: h.title,
        status: "active",
        briefMd: h.snippet ?? "",
        snippet: h.snippet,
        updatedAt: h.updatedAt ?? Date.now(),
        matchSource: h.type === "doc" ? "doc" : "title",
        matchDocSlug: h.slug,
        matchDocTitle: h.type === "doc" ? h.title : undefined,
      });
    }
    for (const h of legacyWsHits) {
      if (!h.workstreamId) continue;
      const key = `ws:${h.workstreamId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(h);
    }
    return out.slice(0, 10);
  }, [showWorkstreamsAndProjects, ftsQueryEligible, unifiedHits, legacyWsHits]);

  const visibleKnowledgeHits = useMemo(() => {
    if (!showKnowledgeMemory || !ftsQueryEligible) return [];
    return unifiedHits.filter((h) => h.type === "knowledge" || h.type === "memory").slice(0, 10);
  }, [showKnowledgeMemory, ftsQueryEligible, unifiedHits]);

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
  }, [open, query, chipScope, visibleWsHits, visibleFtsHits, visibleKnowledgeHits, onSelectWorkstream]);

  const closeAfter = (fn: () => void, recordSearch = false) => {
    if (recordSearch && cleanQuery.trim().length >= 2) {
      setRecentQueries(saveRecentGlobalSearch(cleanQuery.trim()));
    }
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
    }, true);
  };

  const applyScopePrefix = (prefix: ">" | "@" | "#") => {
    const next = `${prefix} ${cleanQuery}`.trimStart();
    const nextParsed = parseCommandPaletteScope(next);
    if (nextParsed.cleanQuery.trim().length < 2) {
      if (!initialUnifiedHits) setUnifiedHits([]);
      setLegacyFtsHits([]);
      setLegacyWsHits([]);
      setSearching(false);
    }
    setChipScope("all");
    setQuery(next);
    window.requestAnimationFrame(() => inputRef.current?.focus());
  };

  const handleSelectScopeChip = (nextScope: CommandPaletteScope) => {
    setChipScope(nextScope);
    if (parsedQuery.prefix) {
      setQuery(cleanQuery);
    }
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
          data-testid="omni-search-overlay"
          onClick={(e) => {
            if (e.target === e.currentTarget) onOpenChange(false);
          }}
        >
          <div
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            data-state="open"
            data-testid="omni-search-modal"
            data-omni-mode={initialMode}
            data-omni-scope={effectiveScope}
            aria-label="统一命令与全局检索"
            onKeyDown={handleDialogKeyDown}
            style={{ width: "100%", maxWidth: 660 }}
          >
            <Command
              className="cmdk-dialog"
              label="统一命令与全局检索"
              filter={commandPaletteFilter}
              value={selectedValue}
              onValueChange={setSelectedValue}
            >
              <div className="cmdk-input-wrap">
                {searching ? (
                  <Loader2 size={16} className="nous-spin" color="var(--accent-primary)" />
                ) : (
                  <Search size={16} color="var(--text-muted)" />
                )}
                {effectiveScope !== "all" && (
                  <span
                    data-testid="cmdk-scope-pill"
                    className="ui-badge ui-badge-accent"
                    style={{ flexShrink: 0 }}
                  >
                    {SCOPE_LABELS[effectiveScope]}
                  </span>
                )}
                <Command.Input
                  ref={inputRef}
                  className="cmdk-input"
                  data-testid="omni-search-input"
                  value={query}
                  onValueChange={(next) => {
                    userNavigatedRef.current = false;
                    const nextParsed = parseCommandPaletteScope(next);
                    if (nextParsed.cleanQuery.trim().length < 2) {
                      if (!initialUnifiedHits) setUnifiedHits([]);
                      setLegacyFtsHits([]);
                      setLegacyWsHits([]);
                      setSearching(false);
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
                  placeholder={
                    initialMode === "search"
                      ? "深度检索历史消息、知识约束、记忆与文档，或切换范围..."
                      : "搜索会话、消息、知识、需求，或输入 > 命令 · @ Bot · # 需求/项目..."
                  }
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

              {/* Unified Scope Filter Chips (Craft 3.0 .ui-btn-selected — zero solid-black primary bricks) */}
              <div className="nous-omni-scope-bar" data-testid="omni-scope-chips">
                <div className="nous-omni-scope-chips" role="tablist" aria-label="检索范围筛选">
                  {OMNI_SCOPE_CHIPS.map((chip) => {
                    const active = effectiveScope === chip.id;
                    return (
                      <button
                        key={chip.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        data-testid={`omni-scope-chip-${chip.id}`}
                        className={`ui-btn ui-btn-xs nous-omni-scope-chip ${active ? "ui-btn-selected" : "ui-btn-ghost"}`}
                        onClick={() => handleSelectScopeChip(chip.id)}
                      >
                        {chip.label}
                      </button>
                    );
                  })}
                </div>
                {searching && (
                  <span style={{ fontSize: 11, color: "var(--text-muted)" }}>检索中...</span>
                )}
              </div>

              <Command.List className="cmdk-list">
                {/* Recent search chips when in deep search scope with empty query */}
                {!cleanQuery.trim() && recentQueries.length > 0 && (initialMode === "search" || effectiveScope === "messages") && (
                  <div
                    data-testid="omni-recent-searches"
                    style={{
                      padding: "6px 10px 8px",
                      borderBottom: "1px solid var(--border-hairline)",
                      marginBottom: 4,
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        fontSize: 11,
                        fontWeight: 600,
                        color: "var(--text-muted)",
                        marginBottom: 5,
                      }}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                        <Clock size={11} /> 最近搜索
                      </span>
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-xs"
                        style={{ height: 18, padding: "0 5px", fontSize: 10.5 }}
                        onClick={() => {
                          clearRecentGlobalSearches();
                          setRecentQueries([]);
                        }}
                      >
                        <Trash2 size={10} /> 清空
                      </button>
                    </div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
                      {recentQueries.map((recent) => (
                        <button
                          key={recent}
                          type="button"
                          className="ui-btn ui-btn-xs"
                          style={{ borderRadius: 999, height: 22 }}
                          onClick={() => {
                            setQuery(recent);
                            inputRef.current?.focus();
                          }}
                        >
                          {recent}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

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
                  {searching ? "正在检索需求、知识与历史会话..." : "未找到匹配项"}
                </Command.Empty>

                {/* 0. Workstream & Doc FTS5 Search Hits */}
                {showWorkstreamsAndProjects && visibleWsHits.length > 0 && onSelectWorkstream && (
                  <Command.Group
                    value="cmdk-group-ws-fts"
                    heading={`需求全文命中 (${visibleWsHits.length})`}
                  >
                    {visibleWsHits.map((hit, idx) => {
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
                          key={`ws_fts_${hit.workstreamId}_${hit.matchDocSlug ?? idx}`}
                          value={wsItemValue(hit)}
                          onSelect={() => closeAfter(() => onSelectWorkstream(hit.workstreamId), true)}
                        >
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 600 }}>
                              {hit.matchSource === "doc" ? (
                                <FileText size={13} style={{ flexShrink: 0, color: "var(--accent-teal)" }} />
                              ) : hit.status === "archived" ? (
                                <Archive size={13} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                              ) : (
                                <Layers size={13} style={{ flexShrink: 0, color: "var(--accent-primary)" }} />
                              )}
                              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                {hit.title}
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

                {/* 1. FTS5 Full-Text Session & Message Hits */}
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
                          onSelect={() => closeAfter(() => onSelectSession(hit.sessionId, hit.turnIndex), true)}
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

                {/* 1b. Knowledge & Memory Unified Hits (Wave 1A cached GET /api/v1/search/global) */}
                {showKnowledgeMemory && visibleKnowledgeHits.length > 0 && (
                  <Command.Group
                    value="cmdk-group-knowledge-fts"
                    heading={`知识与记忆命中 (${visibleKnowledgeHits.length})`}
                  >
                    {visibleKnowledgeHits.map((hit) => {
                      const isMem = hit.type === "memory";
                      const botName = hit.botId ? botNameById.get(hit.botId) : undefined;
                      const badge = isMem
                        ? hit.category
                          ? `记忆 · ${hit.category}`
                          : "记忆卡片"
                        : hit.knowledgeKind === "invariant"
                          ? "硬约束"
                          : hit.knowledgeKind === "soul"
                            ? "SOUL"
                            : "Skill";
                      return (
                        <Command.Item
                          key={`km_${hit.id}`}
                          value={buildUnifiedFtsItemValue(hit.type, hit.id, hit.title)}
                          data-testid="omni-knowledge-hit"
                          onSelect={() =>
                            closeAfter(() => {
                              if (onSelectKnowledgeOrMemory) {
                                onSelectKnowledgeOrMemory({
                                  kind: isMem ? "memory" : "knowledge",
                                  botId: hit.botId,
                                  path: hit.path,
                                  category: hit.category,
                                  memoryKey: hit.memoryKey,
                                  scope: hit.scope ?? hit.source,
                                });
                              } else if (hit.botId) {
                                onSelectBot(hit.botId);
                              } else {
                                onNavigate("settings");
                              }
                            }, true)
                          }
                        >
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 600 }}>
                              {isMem ? (
                                <Brain size={13} style={{ flexShrink: 0, color: "var(--accent-teal)" }} />
                              ) : (
                                <BookOpen size={13} style={{ flexShrink: 0, color: "var(--accent-primary)" }} />
                              )}
                              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                {hit.title}
                              </span>
                              {botName && <span className="ui-badge">{botName}</span>}
                              <span className="ui-badge ui-badge-accent">{badge}</span>
                            </div>
                            {hit.snippet && (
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
                                {renderHighlightedSnippet(hit.snippet, cleanQuery)}
                              </div>
                            )}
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
                    <Command.Item
                      value="action global search 全局搜索 全文检索 消息 需求 文档"
                      onSelect={() => {
                        if (onOpenGlobalSearch && initialMode !== "search") {
                          setChipScope("messages");
                          window.requestAnimationFrame(() => inputRef.current?.focus());
                        } else {
                          setChipScope("messages");
                          window.requestAnimationFrame(() => inputRef.current?.focus());
                        }
                      }}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                        <Search size={15} /> 深度全文检索 (消息 · 知识 · 需求 · 文档)
                      </span>
                      <kbd className="nous-kbd">{formatShortcut("F", { shift: true })}</kbd>
                    </Command.Item>
                    <Command.Item
                      value="action prompt templates slash 提示词模板 管理模板 斜杠模板"
                      onSelect={() => closeAfter(() => dispatchOpenTemplateManager())}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                        <Bookmark size={15} /> 管理提示词模板 (/ 模板库)
                      </span>
                    </Command.Item>
                    <Command.Item
                      value="action multi bot broadcast compare ab 多 Bot 并发派发 多路赛马 A-B 对比 分屏对比"
                      onSelect={() => closeAfter(() => dispatchOpenBroadcastModal())}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                        <Columns2 size={15} color="var(--accent-primary)" /> 多 Bot 并发派发 / A-B 对比
                      </span>
                    </Command.Item>
                    <Command.Item
                      data-testid="cmdk-open-automations"
                      value="action automations recipes workflow cron hooks 自动化 配方 定时任务 钩子"
                      onSelect={() =>
                        closeAfter(() => {
                          dispatchOpenWorkstreamsRecipes();
                          onNavigate("workstreams");
                        })
                      }
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                        <Workflow size={15} color="var(--accent-primary)" /> 自动化配方 (Recipes / Cron / Hooks)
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
                    <Command.Item
                      data-testid="cmdk-toggle-density"
                      value="action toggle density 切换密度 紧凑 舒适 compact comfortable"
                      onSelect={() =>
                        closeAfter(() => {
                          const next = uiDensity === "compact" ? "comfortable" : "compact";
                          saveUiDensity(next);
                          setUiDensity(next);
                          toast.success(next === "compact" ? "已切换为紧凑密度" : "已切换为舒适密度");
                        })
                      }
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                        <SlidersHorizontal size={15} />
                        切换界面密度（当前：{uiDensity === "compact" ? "紧凑" : "舒适"}）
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
                      value="action goto inbox needs you 待你处理 收件箱 审批"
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
                      value="action goto nodes 跳转节点 主机 节点管理 设备"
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
