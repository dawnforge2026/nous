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
  type BotSummary,
  type GlobalSearchHitUnified,
  type SessionSearchHit,
  type SessionSummary,
  type WorkstreamSearchHit,
  type WorkstreamSummary,
} from "../lib/api.js";
import { useImeCompositionGuard } from "../lib/ime.js";
import {
  buildLocalGlobalSearchItems,
  cleanSnippetMarkdownPreservingMarks,
  clearRecentGlobalSearches,
  getFocusableElements,
  GLOBAL_SEARCH_TABS,
  mergeGlobalSearchItems,
  parseHighlightedSnippetSegments,
  readRecentGlobalSearches,
  RECENT_GLOBAL_SEARCHES_KEY,
  saveRecentGlobalSearch,
  type GlobalSearchCategory,
  type GlobalSearchResultItem,
} from "./omni-search/helpers.js";
import "../styles/shell-craft3.css";

export {
  buildLocalGlobalSearchItems,
  clearRecentGlobalSearches,
  GLOBAL_SEARCH_TABS,
  mergeGlobalSearchItems,
  readRecentGlobalSearches,
  RECENT_GLOBAL_SEARCHES_KEY,
  saveRecentGlobalSearch,
  type GlobalSearchCategory,
  type GlobalSearchResultItem,
};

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

/**
 * Backward-compatible Global Search surface powered by the unified `omni-search` engine
 * (`GET /api/v1/search/global` + 0ms local fuzzy matching). In the live cockpit, both
 * ⌘K and ⌘⇧F route into the unified Omni-Command & Instant Search modal.
 */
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
          if (e.isComposing || e.keyCode === 229 || ime.isComposingRef.current) return;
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
  }, [open, onOpenChange, ime.isComposingRef]);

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
        <div className="cmdk-input-wrap">
          {searching ? (
            <Loader2 size={16} className="nous-spin" color="var(--accent-primary)" />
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

        <div
          role="tablist"
          aria-label="全局搜索分类筛选"
          className="nous-omni-scope-bar"
        >
          <div className="nous-omni-scope-chips">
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
                  className={`ui-btn ui-btn-xs nous-omni-scope-chip ${selected ? "ui-btn-selected" : "ui-btn-ghost"}`}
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
              {recentQueries.length > 0 && (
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
                      <Clock size={12} /> 最近搜索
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
              )}
              <div style={{ padding: "18px 12px", textAlign: "center", fontSize: 12.5, color: "var(--text-muted)" }}>
                输入关键词立即检索所有历史消息、知识约束、记忆卡片、回合书签与需求文档
              </div>
            </div>
          ) : visibleItems.length === 0 ? (
            <div
              data-testid="global-search-empty"
              style={{ padding: "28px 12px", textAlign: "center", fontSize: 12.5, color: "var(--text-muted)" }}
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
                      <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600 }}>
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
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {renderSnippet(item.title, query)}
                        </span>
                        {item.subtitle && (
                          <span className="ui-badge" style={{ fontSize: 10.5, flexShrink: 0 }}>
                            {item.subtitle}
                          </span>
                        )}
                        {item.badge && (
                          <span className="ui-badge ui-badge-accent mono" style={{ fontSize: 10, flexShrink: 0 }}>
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
                      <span style={{ fontSize: 11, color: "var(--text-faint)", flexShrink: 0, marginTop: 2 }}>
                        {formatRelativeTime(item.updatedAt)}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>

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
