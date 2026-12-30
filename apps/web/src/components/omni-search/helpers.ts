import {
  getSessionDisplayTitle,
  type BotSummary,
  type GlobalSearchHitUnified,
  type SessionSearchHit,
  type SessionSummary,
  type WorkstreamSearchHit,
  type WorkstreamSearchMatchSource,
  type WorkstreamSummary,
} from "../../lib/api.js";
import { stripMarkdownSummary } from "../../lib/rollover-chains.js";

export type CommandPaletteScope =
  | "all"
  | "commands"
  | "bots"
  | "workstreams_projects"
  | "messages"
  | "knowledge_memory";

export type OmniSearchMode = "omni" | "search";

export interface ParsedCommandPaletteQuery {
  scope: CommandPaletteScope;
  prefix: ">" | "@" | "#" | null;
  cleanQuery: string;
}

/**
 * Parses smart prefix scoping (`>` system commands, `@` bots, `#` workstreams/projects)
 * from the Omni-Search / CommandPalette input query.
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
 * Builds a stable, query-independent `cmdk` item `value` for Unified Global Search hits
 * (knowledge, memory, bookmarks, docs).
 */
export function buildUnifiedFtsItemValue(kind: string, id: string, title: string): string {
  return `${FTS_ITEM_VALUE_PREFIX} ${kind} ${title} ${id}`.replace(/\s+/g, " ").trim();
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

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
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
