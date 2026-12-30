import { useMemo } from "react";
import {
  Activity,
  Bot,
  CheckCircle2,
  Layers,
  MessageSquare,
  Plus,
  Server,
} from "lucide-react";
import {
  formatRelativeTime,
  getSessionDisplayTitle,
  type BotSummary,
  type SessionSummary,
} from "../../lib/api.js";
import { foldRolloverChains } from "../../lib/rollover-chains.js";

export interface NeedsYouEmptyStateProps {
  effectiveBotsCount: number;
  bots: BotSummary[];
  sessions: SessionSummary[];
  onOpenSession: (sessionId: string) => void;
  onOpenNodes: () => void;
  onOpenObservatory?: () => void;
  onCreateNewChat?: () => void;
  onCreateBot?: () => void;
}

export function NeedsYouEmptyState({
  effectiveBotsCount,
  bots,
  sessions,
  onOpenSession,
  onOpenNodes,
  onOpenObservatory,
  onCreateNewChat,
  onCreateBot,
}: NeedsYouEmptyStateProps) {
  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const recentSessionChains = useMemo(
    () =>
      foldRolloverChains(
        sessions
          .filter((s) => !s.archived && s.status !== "closed")
          .sort((a, b) => b.updatedAt - a.updatedAt),
      ).slice(0, 5),
    [sessions],
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div
        style={{
          padding: "40px 24px",
          borderRadius: "var(--radius-lg)",
          border: "1px solid var(--border-hairline)",
          background: "var(--bg-surface)",
          boxShadow: "var(--shadow-xs)",
          textAlign: "center",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: 10,
        }}
      >
        {effectiveBotsCount === 0 ? (
          <Bot size={32} color="var(--accent-primary)" />
        ) : (
          <CheckCircle2 size={32} color="var(--status-ok)" />
        )}
        <div style={{ fontSize: 15.5, fontWeight: 650 }}>
          {effectiveBotsCount === 0
            ? "欢迎来到 Nous，先创建你的第一个 Bot"
            : "当前没有需要你介入的事项"}
        </div>
        <div style={{ fontSize: 13, color: "var(--text-muted)", maxWidth: 460 }}>
          {effectiveBotsCount === 0
            ? "还没有配置任何智能体 Bot。创建一个 Bot 绑定执行节点与模型后，即可开始对话、代码协作与自动化任务。"
            : "所有在线节点运行正常，无待接管浏览器、L2 审批或知识进化提案。你可以发起新对话或查看节点与运行观测。"}
        </div>
        <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap", justifyContent: "center" }}>
          {effectiveBotsCount === 0 && onCreateBot && (
            <button type="button" className="ui-btn ui-btn-primary ui-btn-sm" onClick={onCreateBot}>
              <Plus size={14} />
              <span>创建第一个 Bot</span>
            </button>
          )}
          {onCreateNewChat && effectiveBotsCount > 0 && (
            <button type="button" className="ui-btn ui-btn-primary ui-btn-sm" onClick={onCreateNewChat}>
              <Plus size={14} />
              <span>发起新对话</span>
            </button>
          )}
          <button type="button" className="ui-btn ui-btn-sm" onClick={onOpenNodes}>
            <Server size={14} />
            <span>查看主机节点</span>
          </button>
          {onOpenObservatory && (
            <button type="button" className="ui-btn ui-btn-sm" onClick={onOpenObservatory}>
              <Activity size={14} />
              <span>运行观测与定时任务</span>
            </button>
          )}
        </div>
      </div>

      {recentSessionChains.length > 0 && (
        <div
          style={{
            border: "1px solid var(--border-hairline)",
            borderRadius: "var(--radius-md)",
            background: "var(--bg-surface)",
            boxShadow: "var(--shadow-xs)",
            padding: 14,
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <div style={{ fontSize: 12.5, fontWeight: 650, color: "var(--text-secondary)" }}>
            继续最近对话
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            {recentSessionChains.map((chain) => {
              const sess = chain.latest;
              const botName = botById.get(sess.botId)?.name;
              return (
                <button
                  key={sess.id}
                  type="button"
                  className="sidebar-nav-item"
                  style={{ padding: "8px 10px" }}
                  onClick={() => onOpenSession(sess.id)}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                    <MessageSquare size={14} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {getSessionDisplayTitle(sess, botName)}
                    </span>
                    {chain.segmentCount > 1 && (
                      <span className="ui-badge mono" style={{ flexShrink: 0 }}>
                        <Layers size={10} /> {chain.segmentCount} 段
                      </span>
                    )}
                  </span>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 8, flexShrink: 0, fontSize: 11.5, color: "var(--text-muted)" }}>
                    {botName && <span className="ui-badge">{botName}</span>}
                    <span>{formatRelativeTime(sess.updatedAt)}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
