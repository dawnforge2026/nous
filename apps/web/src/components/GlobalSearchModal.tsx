import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Archive,
  Bookmark,
  BookOpen,
  Bot,
  Brain,
  Clock,
  FileText,
  Layers,
  Loader2,
  MessageSquare,
  Search,
  Trash2,
  X,
} from "lucide-react";
import {
  fetchGlobalSearchUnified,
  formatRelativeTime,
  getSessionDisplayTitle,
  type BotSummary,
  type GlobalSearchHitUnified,
  type SessionSearchHit,
  type SessionSummary,
  type WorkstreamSearchHit,
  type WorkstreamSummary,
} from "../lib/api.js";
import { useImeCompositionGuard } from "../lib/ime.js";
import {
  cleanSnippetMarkdownPreservingMarks,
  formatWorkstreamMatchSource,
  parseHighlightedSnippetSegments,
} from "./CommandPalette.js";

export type GlobalSearchCategory =
  | "all"
  | "messages"
  | "workstreams"
  | "docs"
  | "knowledge_memory"
  | "bookmarks";

export const GLOBAL_SEARCH_TABS: ReadonlyArray<{ id: GlobalSearchCategory; label: string }> = [
  { id: "all", label: "全部" },
  { id: "messages", label: "会话与消息" },
  { id: "workstreams", label: "需求" },
  { id: "docs", label: "文档" },
  { id: "knowledge_memory", label: "知识与记忆" },
  { id: "bookmarks", label: "书签" },
];

export const RECENT_GLOBAL_SEARCHES_KEY = "nous.globalSearch.recentQueries";
const MAX_RECENT_SEARCHES = 8;

export function readRecentGlobalSearches(): string[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(RECENT_GLOBAL_SEARCHES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      .slice(0, MAX_RECENT_SEARCHES);
  } catch {
    return [];
  }
}

export function saveRecentGlobalSearch(query: string): string[] {
  const clean = query.trim();
  if (!clean) return readRecentGlobalSearches();
  const prev = readRecentGlobalSearches();
  const next = [clean, ...prev.filter((q) => q.toLowerCase() !== clean.toLowerCase())].slice(
    0,
    MAX_RECENT_SEARCHES,
  );
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(RECENT_GLOBAL_SEARCHES_KEY, JSON.stringify(next));
    } catch {
      // ignore storage quota errors
    }
  }
  return next;
}

export function clearRecentGlobalSearches(): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(RECENT_GLOBAL_SEARCHES_KEY);
  } catch {
    // ignore storage errors
  }
}

export interface GlobalSearchResultItem {
  id: string;
  category: Exclude<GlobalSearchCategory, "all">;
  kind:
    | "session_hit"
    | "session_local"
    | "bot_local"
    | "workstream"
    | "doc"
    | "knowledge"
    | "memory"
    | "bookmark";
  title: string;
  snippet: string;
  subtitle?: string;
  badge?: string;
  updatedAt?: number;
  sessionId?: string;
  turnIndex?: number;
  workstreamId?: string;
  docSlug?: string;
  botId?: string;
  archived?: boolean;
  path?: string;
  knowledgeKind?: "skill" | "invariant" | "soul";
  memoryCategory?: string;
  memoryKey?: string;
  scope?: string;
}

/**
 * 0ms instant local fuzzy match against already-loaded sessions, bots, and workstreams
 * so users see immediate feedback while remote FTS5 queries are debouncing.
 */
export function buildLocalGlobalSearchItems(params: {
  query: string;
  sessions: readonly SessionSummary[];
  bots: readonly BotSummary[];
  workstreams: readonly WorkstreamSummary[];
}): GlobalSearchResultItem[] {
  const q = params.query.trim().toLowerCase();
  if (!q) return [];
  const botById = new Map(params.bots.map((b) => [b.id, b]));
  const items: GlobalSearchResultItem[] = [];

  for (const sess of params.sessions) {
    const botName = botById.get(sess.botId)?.name;
    const title = getSessionDisplayTitle(sess, botName);
    const hay = `${title} ${sess.firstUserPreview ?? ""} ${sess.branchName ?? ""} ${botName ?? ""}`.toLowerCase();
    if (hay.includes(q)) {
      items.push({
        id: `local_sess:${sess.id}`,
        category: "messages",
        kind: "session_local",
        title,
        snippet: sess.firstUserPreview || sess.branchName || "",
        subtitle: botName,
        badge: sess.archived ? "已归档" : "会话",
        updatedAt: sess.updatedAt,
        sessionId: sess.id,
        archived: Boolean(sess.archived),
      });
    }
    if (items.length >= 8) break;
  }

  for (const ws of params.workstreams) {
    const hay = `${ws.title} ${(ws.tags ?? []).join(" ")} ${ws.briefMd ?? ""}`.toLowerCase();
    if (hay.includes(q)) {
      items.push({
        id: `local_ws:${ws.id}`,
        category: "workstreams",
        kind: "workstream",
        title: ws.title,
        snippet: (ws.briefMd || "").replace(/\s+/g, " ").slice(0, 140),
        badge: ws.status === "archived" ? "已归档" : "需求",
        updatedAt: ws.updatedAt,
        workstreamId: ws.id,
        archived: ws.status === "archived",
      });
    }
  }

  for (const bot of params.bots) {
    const hay = `${bot.name} ${bot.slug ?? ""} ${bot.description ?? ""} ${bot.defaultModel}`.toLowerCase();
    if (hay.includes(q)) {
      items.push({
        id: `local_bot:${bot.id}`,
        category: "messages",
        kind: "bot_local",
        title: bot.name,
        snippet: bot.description || `${bot.defaultProvider} · ${bot.defaultModel}`,
        badge: "Bot",
        botId: bot.id,
      });
    }
  }

  return items;
}

/**
 * Merges instant local matches with unified `/api/v1/search/global` hits (plus legacy
 * sessionHits / workstreamHits for backward-compatible callers/tests), deduplicating by
 * entity and filtering cleanly by selected category tab.
 */
export function mergeGlobalSearchItems(params: {
  localItems: readonly GlobalSearchResultItem[];
  unifiedHits?: readonly GlobalSearchHitUnified[];
  sessionHits?: readonly SessionSearchHit[];
  workstreamHits?: readonly WorkstreamSearchHit[];
  category: GlobalSearchCategory;
  sessions: readonly SessionSummary[];
  bots: readonly BotSummary[];
}): GlobalSearchResultItem[] {
  const sessionById = new Map(params.sessions.map((s) => [s.id, s]));
  const botNameById = new Map(params.bots.map((b) => [b.id, b.name]));

  const merged: GlobalSearchResultItem[] = [];
  const seenSessionKeys = new Set<string>();
  const seenRemoteSessionIds = new Set<string>();
  const seenWorkstreamIds = new Set<string>();
  const seenDocKeys = new Set<string>();
  const seenKnowledgeIds = new Set<string>();
  const seenBookmarkKeys = new Set<string>();

  // 0. Unified cross-corpus hits from GET /api/v1/search/global
  for (const hit of params.unifiedHits ?? []) {
    if (hit.type === "message" || hit.type === "session") {
      const sid = hit.sessionId || hit.id;
      if (!sid) continue;
      const key = `${sid}:${hit.turnIndex ?? -1}`;
      if (seenSessionKeys.has(key)) continue;
      seenSessionKeys.add(key);
      seenRemoteSessionIds.add(sid);
      const matchedSess = sessionById.get(sid);
      const botName = hit.botId
        ? botNameById.get(hit.botId)
        : matchedSess
          ? botNameById.get(matchedSess.botId)
          : undefined;
      const title =
        hit.title || (matchedSess ? getSessionDisplayTitle(matchedSess, botName) : sid);
      merged.push({
        id: `unified_${hit.type}:${hit.id}`,
        category: "messages",
        kind: "session_hit",
        title,
        snippet: hit.snippet,
        subtitle: botName,
        badge:
          hit.type === "message" && typeof hit.turnIndex === "number" && hit.turnIndex >= 0
            ? `Turn #${hit.turnIndex}`
            : matchedSess?.archived
              ? "已归档"
              : "会话",
        updatedAt: hit.updatedAt || matchedSess?.updatedAt,
        sessionId: sid,
        turnIndex: hit.turnIndex,
        archived: Boolean(matchedSess?.archived),
      });
    } else if (hit.type === "workstream") {
      const wid = hit.workstreamId || hit.id;
      if (!wid || seenWorkstreamIds.has(wid)) continue;
      seenWorkstreamIds.add(wid);
      merged.push({
        id: `unified_ws:${wid}`,
        category: "workstreams",
        kind: "workstream",
        title: hit.title,
        snippet: hit.snippet,
        badge: "需求",
        updatedAt: hit.updatedAt,
        workstreamId: wid,
      });
    } else if (hit.type === "doc") {
      const wid = hit.workstreamId;
      const docKey = `${wid ?? ""}:${hit.slug ?? hit.id}`;
      if (seenDocKeys.has(docKey)) continue;
      seenDocKeys.add(docKey);
      merged.push({
        id: `unified_doc:${docKey}`,
        category: "docs",
        kind: "doc",
        title: hit.title,
        snippet: hit.snippet,
        badge: hit.slug ? `文档 · ${hit.slug}` : "文档",
        updatedAt: hit.updatedAt,
        workstreamId: wid,
        docSlug: hit.slug,
      });
    } else if (hit.type === "knowledge") {
      if (seenKnowledgeIds.has(hit.id)) continue;
      seenKnowledgeIds.add(hit.id);
      const botName = hit.botId ? botNameById.get(hit.botId) : undefined;
      const kindBadge =
        hit.knowledgeKind === "invariant"
          ? "硬约束"
          : hit.knowledgeKind === "soul"
            ? "SOUL"
            : "Skill";
      merged.push({
        id: `unified_k:${hit.id}`,
        category: "knowledge_memory",
        kind: "knowledge",
        title: hit.title,
        snippet: hit.snippet,
        subtitle: botName ?? (hit.source === "global" ? "全局知识" : undefined),
        badge: kindBadge,
        updatedAt: hit.updatedAt,
        botId: hit.botId,
        path: hit.path,
        knowledgeKind: hit.knowledgeKind,
        scope: hit.source,
      });
    } else if (hit.type === "memory") {
      if (seenKnowledgeIds.has(hit.id)) continue;
      seenKnowledgeIds.add(hit.id);
      const botName = hit.botId ? botNameById.get(hit.botId) : undefined;
      merged.push({
        id: `unified_m:${hit.id}`,
        category: "knowledge_memory",
        kind: "memory",
        title: hit.title,
        snippet: hit.snippet,
        subtitle: botName ?? (hit.scope === "global" ? "全局记忆" : hit.scope),
        badge: hit.category ? `记忆 · ${hit.category}` : "记忆卡片",
        updatedAt: hit.updatedAt,
        botId: hit.botId,
        path: hit.path,
        memoryCategory: hit.category,
        memoryKey: hit.memoryKey,
        scope: hit.scope,
      });
    } else if (hit.type === "bookmark") {
      const sid = hit.sessionId;
      const bKey = `${sid ?? hit.id}:${hit.turnIndex ?? 0}`;
      if (seenBookmarkKeys.has(bKey)) continue;
      seenBookmarkKeys.add(bKey);
      const matchedSess = sid ? sessionById.get(sid) : undefined;
      const botName = hit.botId
        ? botNameById.get(hit.botId)
        : matchedSess
          ? botNameById.get(matchedSess.botId)
          : undefined;
      merged.push({
        id: `unified_bmk:${bKey}`,
        category: "bookmarks",
        kind: "bookmark",
        title: hit.title,
        snippet: hit.snippet || hit.note || "",
        subtitle: botName,
        badge: typeof hit.turnIndex === "number" ? `书签 · Turn #${hit.turnIndex}` : "书签",
        updatedAt: hit.updatedAt,
        sessionId: sid,
        turnIndex: hit.turnIndex,
        botId: hit.botId,
      });
    }
  }

  // 1. Legacy remote message FTS5 hits (backward compatibility for callers/tests)
  for (const hit of params.sessionHits ?? []) {
    if (!hit.sessionId) continue;
    const key = `${hit.sessionId}:${hit.turnIndex ?? 0}`;
    if (seenSessionKeys.has(key)) continue;
    seenSessionKeys.add(key);
    seenRemoteSessionIds.add(hit.sessionId);
    const matchedSess = sessionById.get(hit.sessionId);
    const botName = hit.botId
      ? botNameById.get(hit.botId)
      : matchedSess
        ? botNameById.get(matchedSess.botId)
        : undefined;
    const title =
      hit.sessionTitle ||
      (matchedSess ? getSessionDisplayTitle(matchedSess, botName) : hit.sessionId);
    merged.push({
      id: `fts_sess:${key}`,
      category: "messages",
      kind: "session_hit",
      title,
      snippet: hit.snippet || hit.content.slice(0, 180),
      subtitle: botName,
      badge: typeof hit.turnIndex === "number" && hit.turnIndex > 0 ? `Turn #${hit.turnIndex}` : "消息命中",
      updatedAt: matchedSess?.updatedAt,
      sessionId: hit.sessionId,
      turnIndex: hit.turnIndex,
      archived: Boolean(matchedSess?.archived),
    });
  }

  // 2. Legacy remote workstream + workstream-doc FTS5 hits
  for (const hit of params.workstreamHits ?? []) {
    if (!hit.workstreamId) continue;
    const isDoc = hit.matchSource === "doc";
    if (isDoc) {
      const docKey = `${hit.workstreamId}:${hit.matchDocSlug ?? hit.matchDocTitle ?? "doc"}`;
      if (seenDocKeys.has(docKey)) continue;
      seenDocKeys.add(docKey);
      merged.push({
        id: `fts_doc:${docKey}`,
        category: "docs",
        kind: "doc",
        title: hit.matchDocTitle?.trim() || hit.matchDocSlug?.trim() || `${hit.title} · 文档`,
        snippet: hit.snippet || (hit.briefMd || "").replace(/\s+/g, " ").slice(0, 160),
        subtitle: hit.title,
        badge: formatWorkstreamMatchSource(hit.matchSource, hit.matchDocTitle, hit.matchDocSlug) || "文档",
        updatedAt: hit.updatedAt,
        workstreamId: hit.workstreamId,
        docSlug: hit.matchDocSlug,
        archived: hit.status === "archived",
      });
    } else {
      if (seenWorkstreamIds.has(hit.workstreamId)) continue;
      seenWorkstreamIds.add(hit.workstreamId);
      merged.push({
        id: `fts_ws:${hit.workstreamId}`,
        category: "workstreams",
        kind: "workstream",
        title: hit.title,
        snippet: hit.snippet || (hit.closureSummary || hit.briefMd || "").replace(/\s+/g, " ").slice(0, 160),
        badge: formatWorkstreamMatchSource(hit.matchSource) || (hit.status === "archived" ? "已归档" : "需求"),
        updatedAt: hit.updatedAt,
        workstreamId: hit.workstreamId,
        archived: hit.status === "archived",
      });
    }
  }

  // 3. Append instant local fuzzy hits not already covered by remote hits
  for (const item of params.localItems) {
    if (item.kind === "session_local" && item.sessionId && seenRemoteSessionIds.has(item.sessionId)) {
      continue;
    }
    if (item.kind === "workstream" && item.workstreamId && seenWorkstreamIds.has(item.workstreamId)) {
      continue;
    }
    merged.push(item);
  }

  if (params.category === "all") return merged;
  return merged.filter((item) => item.category === params.category);
}

function renderSnippet(snippet: string, query: string): ReactNode {
  const cleaned = cleanSnippetMarkdownPreservingMarks(snippet);
  return parseHighlightedSnippetSegments(cleaned, query).map((seg, idx) =>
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

export interface GlobalSearchModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hubUrl: string;
  sessions: SessionSummary[];
  bots: BotSummary[];
  workstreams: WorkstreamSummary[];
  onSelectSession: (sessionId: string, turnIndex?: number) => void;
  onSelectWorkstream: (workstreamId: string) => void;
  onSelectBot?: (botId: string) => void;
  onSelectKnowledgeOrMemory?: (item: {
    kind: "knowledge" | "memory";
    botId?: string;
    path?: string;
    category?: string;
    memoryKey?: string;
    scope?: string;
  }) => void;
  /** Optional initial query / category / hits for deterministic tests. */
  initialQuery?: string;
  initialCategory?: GlobalSearchCategory;
  initialUnifiedHits?: GlobalSearchHitUnified[];
  initialSessionHits?: SessionSearchHit[];
  initialWorkstreamHits?: WorkstreamSearchHit[];
}

export function GlobalSearchModal({
  open,
  onOpenChange,
  hubUrl,
  sessions,
  bots,
  workstreams,
  onSelectSession,
  onSelectWorkstream,
  onSelectBot,
  onSelectKnowledgeOrMemory,
  initialQuery = "",
  initialCategory = "all",
  initialUnifiedHits,
  initialSessionHits,
  initialWorkstreamHits,
}: GlobalSearchModalProps) {
  const [query, setQuery] = useState(initialQuery);
  const [category, setCategory] = useState<GlobalSearchCategory>(initialCategory);
  const [unifiedHits, setUnifiedHits] = useState<GlobalSearchHitUnified[]>(
    initialUnifiedHits ?? [],
  );
  const [sessionHits, setSessionHits] = useState<SessionSearchHit[]>(initialSessionHits ?? []);
  const [workstreamHits, setWorkstreamHits] = useState<WorkstreamSearchHit[]>(
    initialWorkstreamHits ?? [],
  );
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchRetrySeq, setSearchRetrySeq] = useState(0);
  const [activeIdx, setActiveIdx] = useState(0);
  const [recentQueries, setRecentQueries] = useState<string[]>(() => readRecentGlobalSearches());

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const resultsListRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const closedBySelectionRef = useRef(false);
  const ime = useImeCompositionGuard();

  // Focus management: focus input on open, restore previous focus on Esc / close
  useEffect(() => {
    if (open) {
      closedBySelectionRef.current = false;
      setRecentQueries(readRecentGlobalSearches());
      previousFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;

      const rafId = window.requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });

      const onWindowKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          e.preventDefault();
          onOpenChange(false);
        }
      };
      window.addEventListener("keydown", onWindowKeyDown);
      return () => {
        window.cancelAnimationFrame(rafId);
        window.removeEventListener("keydown", onWindowKeyDown);
      };
    }

    if (!closedBySelectionRef.current && previousFocusRef.current) {
      const el = previousFocusRef.current;
      previousFocusRef.current = null;
      window.requestAnimationFrame(() => {
        if (el.isConnected) el.focus();
      });
    }
    return undefined;
  }, [open, onOpenChange]);

  // 250ms debounced unified cross-corpus search via GET /api/v1/search/global
  useEffect(() => {
    const trimmed = query.trim();
    if (!open || trimmed.length < 1 || !hubUrl) {
      if (!initialUnifiedHits) setUnifiedHits([]);
      if (!initialSessionHits) setSessionHits([]);
      if (!initialWorkstreamHits) setWorkstreamHits([]);
      setSearchError(null);
      setSearching(false);
      return;
    }

    const controller = new AbortController();
    setSearching(true);
    setSearchError(null);

    const timer = window.setTimeout(() => {
      void fetchGlobalSearchUnified(hubUrl, {
        q: trimmed,
        limit: 40,
        signal: controller.signal,
      })
        .then((res) => {
          if (controller.signal.aborted) return;
          setUnifiedHits(res.hits ?? []);
          setSearchError(null);
        })
        .catch((err: unknown) => {
          if (!controller.signal.aborted) {
            setUnifiedHits([]);
            if (!(err instanceof DOMException && err.name === "AbortError")) {
              setSearchError(err instanceof Error ? err.message : "全局搜索失败");
            }
          }
        })
        .finally(() => {
          if (!controller.signal.aborted) setSearching(false);
        });
    }, 250);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, query, hubUrl, initialUnifiedHits, initialSessionHits, initialWorkstreamHits, searchRetrySeq]);

  const localItems = useMemo(
    () => buildLocalGlobalSearchItems({ query, sessions, bots, workstreams }),
    [query, sessions, bots, workstreams],
  );

  const allCategoryItems = useMemo(
    () =>
      mergeGlobalSearchItems({
        localItems,
        unifiedHits,
        sessionHits,
        workstreamHits,
        category: "all",
        sessions,
        bots,
      }),
    [localItems, unifiedHits, sessionHits, workstreamHits, sessions, bots],
  );

  const visibleItems = useMemo(
    () =>
      category === "all"
        ? allCategoryItems
        : allCategoryItems.filter((item) => item.category === category),
    [allCategoryItems, category],
  );

  const countsByCategory = useMemo(() => {
    const counts: Record<GlobalSearchCategory, number> = {
      all: allCategoryItems.length,
      messages: 0,
      workstreams: 0,
      docs: 0,
      knowledge_memory: 0,
      bookmarks: 0,
    };
    for (const item of allCategoryItems) {
      counts[item.category] += 1;
    }
    return counts;
  }, [allCategoryItems]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query, category, visibleItems.length]);

  useEffect(() => {
    if (!open || visibleItems.length === 0) return;
    const container = resultsListRef.current;
    if (!container) return;
    const selectedEl = container.querySelector<HTMLElement>(
      '[data-testid="global-search-result-item"][aria-selected="true"]',
    );
    if (selectedEl && typeof selectedEl.scrollIntoView === "function") {
      selectedEl.scrollIntoView({ block: "nearest" });
    }
  }, [activeIdx, open, visibleItems.length]);

  const handleActivateItem = useCallback(
    (item: GlobalSearchResultItem) => {
      const trimmed = query.trim();
      if (trimmed) {
        setRecentQueries(saveRecentGlobalSearch(trimmed));
      }
      closedBySelectionRef.current = true;
      onOpenChange(false);
      if (item.kind === "knowledge" || item.kind === "memory") {
        if (onSelectKnowledgeOrMemory) {
          onSelectKnowledgeOrMemory({
            kind: item.kind,
            botId: item.botId,
            path: item.path,
            category: item.memoryCategory,
            memoryKey: item.memoryKey,
            scope: item.scope,
          });
        } else if (item.botId && onSelectBot) {
          onSelectBot(item.botId);
        }
        return;
      }
      if (item.sessionId) {
        onSelectSession(item.sessionId, item.turnIndex);
      } else if (item.workstreamId) {
        onSelectWorkstream(item.workstreamId);
      } else if (item.botId && onSelectBot) {
        onSelectBot(item.botId);
      }
    },
    [query, onOpenChange, onSelectKnowledgeOrMemory, onSelectSession, onSelectWorkstream, onSelectBot],
  );

  const handleDialogKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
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

  if (!open) return null;

  return (
    <div
      className="cmdk-overlay"
      data-testid="global-search-overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget) onOpenChange(false);
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="全局全文搜索"
        data-testid="global-search-modal"
        className="cmdk-dialog"
        onKeyDown={handleDialogKeyDown}
        style={{
          width: "100%",
          maxWidth: 680,
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
        }}
      >
        {/* Search Input Row */}
        <div className="cmdk-input-wrap">
          {searching ? (
            <Loader2 size={16} className="animate-spin" color="var(--accent-primary)" />
          ) : (
            <Search size={16} color="var(--text-muted)" />
          )}
          <input
            ref={inputRef}
            type="text"
            className="cmdk-input"
            data-testid="global-search-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="全局搜索会话消息、知识、记忆、书签、需求与文档..."
            aria-label="全局搜索关键词"
            {...ime.compositionProps}
            onKeyDown={(e) => {
              if (ime.isImeEnterOrComposing(e)) return;
              if (e.key === "ArrowDown" && visibleItems.length > 0) {
                e.preventDefault();
                setActiveIdx((i) => (i + 1) % visibleItems.length);
              } else if (e.key === "ArrowUp" && visibleItems.length > 0) {
                e.preventDefault();
                setActiveIdx((i) => (i - 1 + visibleItems.length) % visibleItems.length);
              } else if (e.key === "Enter" && visibleItems.length > 0) {
                e.preventDefault();
                const picked = visibleItems[activeIdx] ?? visibleItems[0];
                if (picked) handleActivateItem(picked);
              }
            }}
            autoFocus
          />
          {query && (
            <button
              type="button"
              className="nous-icon-btn"
              style={{ width: 22, height: 22, minWidth: 22, minHeight: 22 }}
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
              aria-label="清空搜索词"
            >
              <X size={13} />
            </button>
          )}
          <button
            type="button"
            className="cmdk-esc-btn mono"
            onClick={() => onOpenChange(false)}
            aria-label="关闭全局搜索"
          >
            ESC
          </button>
        </div>

        {/* Category Filter Tabs */}
        <div
          role="tablist"
          aria-label="全局搜索分类筛选"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            padding: "7px 14px",
            borderBottom: "1px solid var(--border-hairline)",
            background: "var(--bg-subtle)",
          }}
        >
          <div style={{ display: "inline-flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
            {GLOBAL_SEARCH_TABS.map((tab) => {
              const selected = category === tab.id;
              const count = countsByCategory[tab.id];
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  data-testid={`global-search-tab-${tab.id}`}
                  className={`ui-btn ui-btn-xs ${selected ? "ui-btn-primary" : "ui-btn-ghost"}`}
                  style={{ height: 24, padding: "0 9px", fontSize: 11.5, gap: 5 }}
                  onClick={() => setCategory(tab.id)}
                >
                  <span>{tab.label}</span>
                  {query.trim().length > 0 && count > 0 && (
                    <span className="mono" style={{ fontSize: 10.5, opacity: 0.85 }}>
                      {count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          {searching && (
            <span style={{ fontSize: 11, color: "var(--text-muted)" }}>正在检索全文...</span>
          )}
        </div>

        {/* Results / Recent Searches Area */}
        <div
          ref={resultsListRef}
          className="cmdk-list"
          role="listbox"
          aria-label="搜索结果"
          style={{ maxHeight: 420, overflowY: "auto", padding: 8 }}
        >
          {searchError && query.trim().length > 0 && (
            <div
              role="alert"
              data-testid="global-search-error"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                padding: "8px 10px",
                marginBottom: 8,
                borderRadius: "var(--radius-sm)",
                background: "var(--status-danger-bg)",
                color: "var(--status-danger)",
                fontSize: 12,
              }}
            >
              <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>
                远程全文检索异常：{searchError}
              </span>
              <button
                type="button"
                data-testid="global-search-retry-btn"
                className="ui-btn ui-btn-xs"
                onClick={() => setSearchRetrySeq((n) => n + 1)}
              >
                重试
              </button>
            </div>
          )}
          {!query.trim() ? (
            <div style={{ padding: "12px 8px", display: "flex", flexDirection: "column", gap: 12 }}>
              {recentQueries.length > 0 ? (
                <div data-testid="global-search-recent-section">
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      marginBottom: 8,
                      fontSize: 11.5,
                      fontWeight: 600,
                      color: "var(--text-muted)",
                    }}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                      <Clock size={12} />
                      最近搜索
                    </span>
                    <button
                      type="button"
                      data-testid="global-search-clear-recent"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      style={{ height: 20, padding: "0 6px", fontSize: 11, gap: 3 }}
                      onClick={() => {
                        clearRecentGlobalSearches();
                        setRecentQueries([]);
                      }}
                    >
                      <Trash2 size={11} />
                      <span>清空</span>
                    </button>
                  </div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                    {recentQueries.map((recent) => (
                      <button
                        key={recent}
                        type="button"
                        data-testid="global-search-recent-chip"
                        className="ui-btn ui-btn-xs"
                        style={{ borderRadius: 999 }}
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
              ) : null}

              <div
                style={{
                  padding: "18px 12px",
                  textAlign: "center",
                  fontSize: 12.5,
                  color: "var(--text-muted)",
                }}
              >
                输入关键词立即检索所有历史消息、知识约束、记忆卡片、回合书签与需求文档
              </div>
            </div>
          ) : visibleItems.length === 0 ? (
            <div
              data-testid="global-search-empty"
              style={{
                padding: "28px 12px",
                textAlign: "center",
                fontSize: 12.5,
                color: "var(--text-muted)",
              }}
            >
              {searching
                ? "正在检索中..."
                : searchError
                  ? "远程全文检索暂不可用，请点击上方「重试」或调整搜索词"
                  : `在「${GLOBAL_SEARCH_TABS.find((t) => t.id === category)?.label}」下未找到「${query.trim()}」相关结果`}
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
              {visibleItems.map((item, idx) => {
                const selected = idx === activeIdx;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    data-testid="global-search-result-item"
                    data-result-kind={item.kind}
                    style={{
                      width: "100%",
                      border: "none",
                      borderRadius: "var(--radius-sm)",
                      background: selected ? "var(--bg-active)" : "transparent",
                      color: "var(--text-primary)",
                      padding: "8px 10px",
                      display: "flex",
                      alignItems: "flex-start",
                      justifyContent: "space-between",
                      gap: 10,
                      textAlign: "left",
                      cursor: "pointer",
                    }}
                    onMouseEnter={() => setActiveIdx(idx)}
                    onClick={() => handleActivateItem(item)}
                  >
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 6,
                          fontSize: 12.5,
                          fontWeight: 600,
                        }}
                      >
                        {item.kind === "doc" ? (
                          <FileText size={13.5} style={{ flexShrink: 0, color: "var(--accent-teal)" }} />
                        ) : item.kind === "knowledge" ? (
                          <BookOpen size={13.5} style={{ flexShrink: 0, color: "var(--accent-primary)" }} />
                        ) : item.kind === "memory" ? (
                          <Brain size={13.5} style={{ flexShrink: 0, color: "var(--accent-teal)" }} />
                        ) : item.kind === "bookmark" ? (
                          <Bookmark size={13.5} style={{ flexShrink: 0, color: "var(--status-warn)" }} />
                        ) : item.kind === "workstream" ? (
                          item.archived ? (
                            <Archive size={13.5} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                          ) : (
                            <Layers size={13.5} style={{ flexShrink: 0, color: "var(--accent-primary)" }} />
                          )
                        ) : item.kind === "bot_local" ? (
                          <Bot size={13.5} style={{ flexShrink: 0, color: "var(--accent-primary)" }} />
                        ) : (
                          <MessageSquare size={13.5} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                        )}
                        <span
                          style={{
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {renderSnippet(item.title, query)}
                        </span>
                        {item.subtitle && (
                          <span className="ui-badge" style={{ fontSize: 10.5, flexShrink: 0 }}>
                            {item.subtitle}
                          </span>
                        )}
                        {item.badge && (
                          <span
                            className="ui-badge ui-badge-accent mono"
                            style={{ fontSize: 10, flexShrink: 0 }}
                          >
                            {item.badge}
                          </span>
                        )}
                      </div>
                      {item.snippet && (
                        <div
                          style={{
                            fontSize: 12,
                            color: "var(--text-muted)",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                            marginTop: 3,
                            paddingLeft: 19,
                          }}
                        >
                          {renderSnippet(item.snippet, query)}
                        </div>
                      )}
                    </div>
                    {typeof item.updatedAt === "number" && item.updatedAt > 0 && (
                      <span
                        style={{
                          fontSize: 11,
                          color: "var(--text-faint)",
                          flexShrink: 0,
                          marginTop: 2,
                        }}
                      >
                        {formatRelativeTime(item.updatedAt)}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="cmdk-footer">
          <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
            支持会话消息、知识约束、记忆卡片、回合书签与需求文档全文检索
          </span>
          <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
            ↑↓ 导航 · ↵ 跳转 · Esc 关闭
          </span>
        </div>
      </div>
    </div>
  );
}
