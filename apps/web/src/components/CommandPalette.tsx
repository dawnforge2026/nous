import { useEffect, useState } from "react";
import { Command } from "cmdk";
import {
  Activity,
  Bot,
  FolderGit2,
  Globe,
  Inbox,
  MessageSquare,
  Moon,
  Search,
  Server,
  Settings,
  Sun,
} from "lucide-react";
import {
  hubFetch,
  type BotSummary,
  type ProjectSummary,
  type SessionSummary,
} from "../lib/api.js";

interface SearchHit {
  sessionId: string;
  botId?: string;
  turnIndex?: number;
  role: string;
  content: string;
}

interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hubUrl: string;
  bots: BotSummary[];
  projects: ProjectSummary[];
  sessions: SessionSummary[];
  theme: "light" | "dark";
  inboxCount: number;
  onSelectSession: (sessionId: string) => void;
  onSelectBot: (botId: string) => void;
  onSelectProject: (projectId: string) => void;
  onNavigate: (view: "inbox" | "nodes" | "browser" | "observatory" | "settings") => void;
  onToggleTheme: () => void;
}

export function CommandPalette({
  open,
  onOpenChange,
  hubUrl,
  bots,
  projects,
  sessions,
  theme,
  inboxCount,
  onSelectSession,
  onSelectBot,
  onSelectProject,
  onNavigate,
  onToggleTheme,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [ftsHits, setFtsHits] = useState<SearchHit[]>([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setFtsHits([]);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onOpenChange(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onOpenChange]);

  // Live debounced Hub FTS5 Chinese / code full-text search
  useEffect(() => {
    const trimmed = query.trim();
    if (!open || trimmed.length < 2) {
      setFtsHits([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    const timer = window.setTimeout(() => {
      void hubFetch<{ hits: SearchHit[] }>(
        hubUrl,
        `/api/v1/search?q=${encodeURIComponent(trimmed)}&limit=8`,
      )
        .then((res) => setFtsHits(res.hits ?? []))
        .catch(() => setFtsHits([]))
        .finally(() => setSearching(false));
    }, 220);
    return () => window.clearTimeout(timer);
  }, [open, query, hubUrl]);

  if (!open) return null;

  const botNameById = new Map(bots.map((b) => [b.id, b.name]));
  const closeAfter = (fn: () => void) => {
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
          <Search size={16} color="var(--text-muted)" />
          <Command.Input
            className="cmdk-input"
            value={query}
            onValueChange={setQuery}
            placeholder="跳转 Bot、项目、会话，或输入关键词进行 FTS5 中文/代码全文检索..."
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
          <Command.Empty>{searching ? "正在检索历史会话..." : "未找到匹配项"}</Command.Empty>

          <Command.Group heading="快捷导航">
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
            </Command.Item>
            <Command.Item onSelect={() => closeAfter(onToggleTheme)}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                {theme === "light" ? <Moon size={15} /> : <Sun size={15} />}
                切换到{theme === "light" ? "深色" : "浅色"}主题
              </span>
            </Command.Item>
          </Command.Group>

          {bots.length > 0 && (
            <Command.Group heading="Bots 军团">
              {bots.map((bot) => (
                <Command.Item
                  key={bot.id}
                  value={`bot ${bot.name} ${bot.defaultModel} ${bot.defaultNodeId}`}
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

          {sessions.length > 0 && (
            <Command.Group heading="最近会话">
              {sessions.slice(0, 12).map((sess) => (
                <Command.Item
                  key={sess.id}
                  value={`session ${sess.title ?? ""} ${sess.id} ${botNameById.get(sess.botId) ?? ""} ${sess.branchName ?? ""}`}
                  onSelect={() => closeAfter(() => onSelectSession(sess.id))}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                    <MessageSquare size={14} style={{ flexShrink: 0 }} />
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {sess.title || `${botNameById.get(sess.botId) ?? "Bot"} · ${sess.id.slice(0, 10)}`}
                    </span>
                  </span>
                  <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)", flexShrink: 0 }}>
                    {botNameById.get(sess.botId) ?? sess.botId}
                  </span>
                </Command.Item>
              ))}
            </Command.Group>
          )}

          {ftsHits.length > 0 && (
            <Command.Group heading="FTS5 历史全文检索命中">
              {ftsHits.map((hit, idx) => (
                <Command.Item
                  key={`${hit.sessionId}_${idx}`}
                  value={`fts ${query} ${hit.content.slice(0, 80)} ${idx}`}
                  onSelect={() => closeAfter(() => onSelectSession(hit.sessionId))}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-secondary)" }}>
                      {hit.role} · <span className="mono">{hit.sessionId}</span>
                    </div>
                    <div
                      style={{
                        fontSize: 12,
                        color: "var(--text-muted)",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {hit.content.slice(0, 140)}
                    </div>
                  </div>
                </Command.Item>
              ))}
            </Command.Group>
          )}
        </Command.List>
      </Command>
    </div>
  );
}
