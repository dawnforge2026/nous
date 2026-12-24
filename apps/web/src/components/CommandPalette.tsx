import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Command } from "cmdk";
import {
  Activity,
  Archive,
  Bot,
  FolderGit2,
  Globe,
  Inbox,
  Layers,
  Loader2,
  MessageSquare,
  Moon,
  Pin,
  Plus,
  Search,
  Server,
  Settings,
  Sun,
} from "lucide-react";
import {
  getSessionDisplayTitle,
  hubFetch,
  type BotSummary,
  type ProjectSummary,
  type SessionSearchHit,
  type SessionSummary,
  type WorkstreamSearchHit,
  type WorkstreamSummary,
} from "../lib/api.js";
import { formatShortcut, inspectorShortcutLabel } from "../lib/platform.js";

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
  onSelectSession: (sessionId: string, turnIndex?: number) => void;
  onSelectBot: (botId: string) => void;
  onSelectProject: (projectId: string) => void;
  onSelectWorkstream?: (workstreamId: string) => void;
  onCreateWorkstream?: () => void;
  onNavigate: (view: "inbox" | "nodes" | "browser" | "observatory" | "settings") => void;
  onToggleTheme: () => void;
}

export interface SnippetSegment {
  text: string;
  marked: boolean;
}

/**
 * Splits backend FTS5 `<mark>...</mark>` snippets (or plain text with a fallback
 * query string) into safe plain/highlighted segments without `dangerouslySetInnerHTML`.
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
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(${escaped})`, "gi");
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

/**
 * Safely renders backend FTS5 `<mark>...</mark>` snippets (or falls back to highlighting
 * matched query substrings) without `dangerouslySetInnerHTML`.
 */
function renderHighlightedSnippet(snippet: string, fallbackQuery: string): ReactNode {
  return parseHighlightedSnippetSegments(snippet, fallbackQuery).map((seg, idx) =>
    seg.marked ? (
      <mark key={idx} className="nous-mark">
        {seg.text}
      </mark>
    ) : (
      <span key={idx}>{seg.text}</span>
    ),
  );
}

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
  onSelectSession,
  onSelectBot,
  onSelectProject,
  onSelectWorkstream,
  onCreateWorkstream,
  onNavigate,
  onToggleTheme,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [ftsHits, setFtsHits] = useState<SessionSearchHit[]>([]);
  const [wsHits, setWsHits] = useState<WorkstreamSearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const closedBySelectionRef = useRef(false);

  // Capture focus on open and restore it cleanly on Esc / backdrop dismissal (P1-14)
  useEffect(() => {
    if (open) {
      closedBySelectionRef.current = false;
      previousFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          e.preventDefault();
          onOpenChange(false);
        }
      };
      window.addEventListener("keydown", onKeyDown);
      return () => window.removeEventListener("keydown", onKeyDown);
    }

    setQuery("");
    setFtsHits([]);
    setWsHits([]);
    setSearching(false);
    if (!closedBySelectionRef.current && previousFocusRef.current) {
      const el = previousFocusRef.current;
      previousFocusRef.current = null;
      window.requestAnimationFrame(() => {
        if (el.isConnected) el.focus();
      });
    }
    return undefined;
  }, [open, onOpenChange]);

  // Live debounced Hub FTS5 Chinese / code full-text search across sessions AND workstreams (two-hop cold search)
  useEffect(() => {
    const trimmed = query.trim();
    if (!open || trimmed.length < 2) {
      setFtsHits([]);
      setWsHits([]);
      setSearching(false);
      return;
    }

    const controller = new AbortController();
    setSearching(true);

    const timer = window.setTimeout(() => {
      void Promise.all([
        hubFetch<{ hits: SessionSearchHit[] }>(
          hubUrl,
          `/api/v1/search?q=${encodeURIComponent(trimmed)}&limit=12`,
          { signal: controller.signal },
        ).catch(() => ({ hits: [] as SessionSearchHit[] })),
        hubFetch<{ hits: WorkstreamSearchHit[] }>(
          hubUrl,
          `/api/v1/workstreams/search?q=${encodeURIComponent(trimmed)}&limit=6&status=all`,
          { signal: controller.signal },
        ).catch(() => ({ hits: [] as WorkstreamSearchHit[] })),
      ])
        .then(([sessRes, wsRes]) => {
          if (controller.signal.aborted) return;
          const seen = new Set<string>();
          const deduped: SessionSearchHit[] = [];
          for (const hit of sessRes.hits ?? []) {
            if (!hit.sessionId || seen.has(hit.sessionId)) continue;
            seen.add(hit.sessionId);
            deduped.push(hit);
          }
          setFtsHits(deduped);
          setWsHits(wsRes.hits ?? []);
        })
        .finally(() => {
          if (!controller.signal.aborted) setSearching(false);
        });
    }, 200);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, query, hubUrl]);

  const botNameById = useMemo(() => new Map(bots.map((b) => [b.id, b.name])), [bots]);
  const sessionById = useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions]);
  const recentSessions = useMemo(
    () =>
      sessions
        .filter((s) => !s.archived && s.status !== "closed")
        .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt - a.updatedAt)
        .slice(0, 10),
    [sessions],
  );
  const sortedWorkstreams = useMemo(
    () =>
      [...workstreams].sort((a, b) => {
        if (a.status !== b.status) return a.status === "active" ? -1 : 1;
        return b.updatedAt - a.updatedAt;
      }),
    [workstreams],
  );

  if (!open) return null;

  const closeAfter = (fn: () => void) => {
    closedBySelectionRef.current = true;
    onOpenChange(false);
    fn();
  };

  return (
    <div
      className="cmdk-overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget) onOpenChange(false);
      }}
    >
      <Command className="cmdk-dialog" label="全局命令与检索">
        <div className="cmdk-input-wrap">
          {searching ? (
            <Loader2 size={16} className="animate-spin" color="var(--accent-primary)" />
          ) : (
            <Search size={16} color="var(--text-muted)" />
          )}
          <Command.Input
            className="cmdk-input"
            value={query}
            onValueChange={setQuery}
            placeholder="跳转事项、会话、Bot、项目，或输入关键词全文检索..."
            autoFocus
          />
          <kbd
            className="mono"
            style={{
              fontSize: 11,
              padding: "2px 6px",
              borderRadius: 5,
              border: "1px solid var(--border-hairline)",
              color: "var(--text-muted)",
            }}
          >
            ESC
          </kbd>
        </div>

        <Command.List className="cmdk-list">
          <Command.Empty>{searching ? "正在检索事项与历史会话..." : "未找到匹配项"}</Command.Empty>

          {/* 0. Workstream FTS5 Cold/Active Search Hits */}
          {wsHits.length > 0 && onSelectWorkstream && (
            <Command.Group heading={`事项全文命中 (${wsHits.length})`}>
              {wsHits.map((hit) => {
                const preview =
                  hit.snippet || (hit.closureSummary || hit.briefMd || "").replace(/\s+/g, " ").slice(0, 140);
                return (
                  <Command.Item
                    key={`ws_fts_${hit.workstreamId}`}
                    value={`wsfts ${query} ${hit.title} ${hit.workstreamId}`}
                    onSelect={() => closeAfter(() => onSelectWorkstream(hit.workstreamId))}
                  >
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600 }}>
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
                          {renderHighlightedSnippet(preview, query)}
                        </div>
                      )}
                    </div>
                  </Command.Item>
                );
              })}
            </Command.Group>
          )}

          {/* 1. FTS5 Full-Text Hits (prioritized immediately when typing) */}
          {ftsHits.length > 0 && (
            <Command.Group heading={`历史消息全文命中 (${ftsHits.length})`}>
              {ftsHits.map((hit, idx) => {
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
                return (
                  <Command.Item
                    key={`${hit.sessionId}_${hit.turnIndex ?? idx}`}
                    value={`fts ${query} ${title} ${hit.sessionId} ${idx}`}
                    onSelect={() => closeAfter(() => onSelectSession(hit.sessionId, hit.turnIndex))}
                  >
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 6,
                          fontSize: 12.5,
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
                        {renderHighlightedSnippet(previewText, query)}
                      </div>
                    </div>
                  </Command.Item>
                );
              })}
            </Command.Group>
          )}

          {/* 2. Workstreams */}
          {sortedWorkstreams.length > 0 && onSelectWorkstream && (
            <Command.Group heading="工作流 / 事项 (Workstreams)">
              {sortedWorkstreams.slice(0, 12).map((ws) => (
                <Command.Item
                  key={ws.id}
                  value={`workstream 事项 ${ws.title} ${(ws.tags ?? []).join(" ")} ${ws.status} ${ws.id}`}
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
                  </span>
                </Command.Item>
              ))}
            </Command.Group>
          )}

          {/* 3. Recent Sessions */}
          {recentSessions.length > 0 && (
            <Command.Group heading="最近会话">
              {recentSessions.map((sess) => {
                const botName = botNameById.get(sess.botId);
                const title = getSessionDisplayTitle(sess, botName);
                return (
                  <Command.Item
                    key={sess.id}
                    value={`session ${title} ${sess.firstUserPreview ?? ""} ${sess.id} ${botName ?? ""} ${sess.branchName ?? ""}`}
                    onSelect={() => closeAfter(() => onSelectSession(sess.id))}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                      {sess.pinned ? (
                        <Pin size={13} style={{ flexShrink: 0, color: "var(--accent-primary)" }} />
                      ) : (
                        <MessageSquare size={14} style={{ flexShrink: 0 }} />
                      )}
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {title}
                      </span>
                    </span>
                    <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)", flexShrink: 0 }}>
                      {botName ?? sess.botId}
                    </span>
                  </Command.Item>
                );
              })}
            </Command.Group>
          )}

          {/* 4. Bots */}
          {bots.length > 0 && (
            <Command.Group heading="Bots 军团">
              {bots.map((bot) => (
                <Command.Item
                  key={bot.id}
                  value={`bot ${bot.name} ${bot.description ?? ""} ${bot.defaultModel} ${bot.defaultNodeId}`}
                  onSelect={() => closeAfter(() => onSelectBot(bot.id))}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                    <Bot size={15} />
                    <span>{bot.name}</span>
                  </span>
                  <span className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                    {bot.defaultModel}
                  </span>
                </Command.Item>
              ))}
            </Command.Group>
          )}

          {/* 5. Projects */}
          {projects.length > 0 && (
            <Command.Group heading="Projects 项目仓库">
              {projects.map((proj) => (
                <Command.Item
                  key={proj.id}
                  value={`project ${proj.name} ${proj.repoPath} ${proj.nodeId}`}
                  onSelect={() => closeAfter(() => onSelectProject(proj.id))}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                    <FolderGit2 size={15} />
                    <span>{proj.name}</span>
                  </span>
                  <span className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                    {proj.defaultBranch} · {proj.nodeId}
                  </span>
                </Command.Item>
              ))}
            </Command.Group>
          )}

          {/* 6. Quick Navigation */}
          <Command.Group heading="快捷导航">
            {onCreateWorkstream && (
              <Command.Item
                value="create new workstream 新建工作流 事项"
                onSelect={() => closeAfter(onCreateWorkstream)}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                  <Plus size={15} color="var(--accent-primary)" /> 新建工作流 / 事项
                </span>
              </Command.Item>
            )}
            <Command.Item onSelect={() => closeAfter(() => onNavigate("inbox"))}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                <Inbox size={15} /> 待你处理 (Needs You)
              </span>
              {inboxCount > 0 && <span className="ui-badge ui-badge-danger">{inboxCount}</span>}
            </Command.Item>
            <Command.Item onSelect={() => closeAfter(() => onNavigate("nodes"))}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                <Server size={15} /> 主机与节点管理
              </span>
            </Command.Item>
            <Command.Item onSelect={() => closeAfter(() => onNavigate("browser"))}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                <Globe size={15} /> 浏览器实时接管
              </span>
            </Command.Item>
            <Command.Item onSelect={() => closeAfter(() => onNavigate("observatory"))}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                <Activity size={15} /> 观测统计与定时任务
              </span>
            </Command.Item>
            <Command.Item onSelect={() => closeAfter(() => onNavigate("settings"))}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                <Settings size={15} /> 系统设置与全局规则
              </span>
              <kbd className="mono" style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                {formatShortcut(",")}
              </kbd>
            </Command.Item>
            <Command.Item onSelect={() => closeAfter(onToggleTheme)}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                {theme === "light" ? <Moon size={15} /> : <Sun size={15} />}
                切换到{theme === "light" ? "深色" : "浅色"}主题
              </span>
            </Command.Item>
          </Command.Group>
        </Command.List>

        <div className="cmdk-footer">
          <span>↑↓ 选择 · Enter 打开 · Esc 关闭</span>
          <span className="mono">
            {formatShortcut("K")} 搜索 · {formatShortcut("B")} 侧栏 · {inspectorShortcutLabel()} 检查器
          </span>
        </div>
      </Command>
    </div>
  );
}
