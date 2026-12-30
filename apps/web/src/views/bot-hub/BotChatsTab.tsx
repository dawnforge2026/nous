import type React from "react";
import {
  Archive,
  ArchiveRestore,
  GitBranch,
  Layers,
  Pin,
  PinOff,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react";
import {
  formatCompactNumber,
  formatRelativeTime,
  getSessionDisplayTitle,
  type BotSummary,
  type SessionSummary,
} from "../../lib/api.js";
import {
  getSessionStatusMeta,
  stripMarkdownSummary,
  type FoldedSessionChain,
} from "../../lib/rollover-chains.js";
import { sourceBadgeLabel } from "./helpers.js";

export interface BotChatsTabProps {
  bot: BotSummary;
  visibleChains: FoldedSessionChain<SessionSummary>[];
  archivedCount: number;
  showArchived: boolean;
  onToggleShowArchived: () => void;
  chatSearchQuery: string;
  onChatSearchChange: (next: string) => void;
  chatSearchCompositionProps: {
    onCompositionStart: () => void;
    onCompositionEnd: () => void;
  };
  creatingSession: boolean;
  busySessionChainIds: Set<string>;
  onStartChat: () => void;
  onOpenSession: (sessionId: string) => void;
  onTogglePinSession: (e: React.MouseEvent, chain: FoldedSessionChain<SessionSummary>) => void;
  onToggleArchiveSession: (e: React.MouseEvent, chain: FoldedSessionChain<SessionSummary>) => void;
  onDeleteSession: (e: React.MouseEvent, chain: FoldedSessionChain<SessionSummary>) => void;
}

export function BotChatsTab({
  bot,
  visibleChains,
  archivedCount,
  showArchived,
  onToggleShowArchived,
  chatSearchQuery,
  onChatSearchChange,
  chatSearchCompositionProps,
  creatingSession,
  busySessionChainIds,
  onStartChat,
  onOpenSession,
  onTogglePinSession,
  onToggleArchiveSession,
  onDeleteSession,
}: BotChatsTabProps) {
  return (
    <div style={{ maxWidth: 840, width: "100%", margin: "0 auto", display: "flex", flexDirection: "column", gap: 10 }}>
      {/* Inline Quick-Start & Session Search Bar */}
      <div className="v2-bothub-chats-bar" data-testid="bothub-chats-toolbar">
        <div className="v2-bothub-search-wrap">
          <Search
            size={13}
            style={{
              position: "absolute",
              left: 9,
              top: "50%",
              transform: "translateY(-50%)",
              color: "var(--text-muted)",
              pointerEvents: "none",
            }}
          />
          <input
            type="search"
            data-testid="bothub-chats-search-input"
            aria-label={`搜索 ${bot.name} 的会话`}
            className="ui-input"
            style={{ paddingLeft: 29, paddingRight: chatSearchQuery ? 26 : 10, height: 30, fontSize: 12.5 }}
            placeholder={`搜索 ${bot.name} 的历史会话标题、摘要或分支…`}
            value={chatSearchQuery}
            onChange={(e) => onChatSearchChange(e.target.value)}
            {...chatSearchCompositionProps}
          />
          {chatSearchQuery && (
            <button
              type="button"
              aria-label="清空会话搜索"
              onClick={() => onChatSearchChange("")}
              style={{
                position: "absolute",
                right: 5,
                top: "50%",
                transform: "translateY(-50%)",
                border: "none",
                background: "transparent",
                color: "var(--text-muted)",
                cursor: "pointer",
                display: "inline-flex",
                padding: 2,
              }}
            >
              <X size={12} />
            </button>
          )}
        </div>

        {archivedCount > 0 && (
          <button
            type="button"
            className={`ui-btn ui-btn-xs ${showArchived ? "ui-btn-selected" : "ui-btn-subtle"}`}
            onClick={onToggleShowArchived}
          >
            <Archive size={12} />
            <span>
              {showArchived
                ? `隐藏已归档 (${archivedCount})`
                : `已归档 (${archivedCount})`}
            </span>
          </button>
        )}

        <button
          type="button"
          data-testid="bothub-quick-start-btn"
          className="ui-btn ui-btn-primary ui-btn-xs"
          style={{ height: 30, padding: "0 11px" }}
          disabled={creatingSession}
          onClick={onStartChat}
        >
          <Plus size={13} />
          <span>{creatingSession ? "创建中..." : "发起新对话"}</span>
        </button>
      </div>

      {visibleChains.length === 0 ? (
        <div
          style={{
            padding: "44px 20px",
            borderRadius: "var(--radius-md)",
            border: "1px dashed var(--border-strong)",
            textAlign: "center",
            color: "var(--text-muted)",
          }}
        >
          <p style={{ margin: "0 0 12px" }}>
            {chatSearchQuery.trim()
              ? `未找到匹配「${chatSearchQuery.trim()}」的会话。`
              : `还没有与 ${bot.name} 的活跃历史会话。`}
          </p>
          {chatSearchQuery.trim() ? (
            <button
              type="button"
              className="ui-btn ui-btn-subtle ui-btn-sm"
              onClick={() => onChatSearchChange("")}
            >
              清空搜索词
            </button>
          ) : (
            <button
              type="button"
              className="ui-btn ui-btn-primary ui-btn-sm"
              onClick={onStartChat}
            >
              <Plus size={14} /> 立即开始第一个对话
            </button>
          )}
        </div>
      ) : (
        visibleChains.map((chain) => {
          const sess = chain.latest;
          const statusInfo = getSessionStatusMeta(sess.status);
          const titleText = getSessionDisplayTitle(sess, bot.name);
          const rawPreview =
            sess.lastMessagePreview?.trim() ||
            (sess.firstUserPreview?.trim() && sess.firstUserPreview.trim() !== titleText
              ? sess.firstUserPreview.trim()
              : "");
          const previewText = rawPreview ? stripMarkdownSummary(rawPreview, 160) : "";

          return (
            <div
              key={sess.id}
              style={{
                width: "100%",
                border: "1px solid var(--border-hairline)",
                borderRadius: "var(--radius-md)",
                background: "var(--bg-surface)",
                opacity: sess.archived ? 0.65 : 1,
                padding: "12px 14px",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                color: "var(--text-primary)",
              }}
            >
              <button
                type="button"
                onClick={() => onOpenSession(sess.id)}
                style={{
                  border: "none",
                  background: "transparent",
                  padding: 0,
                  margin: 0,
                  minWidth: 0,
                  flex: 1,
                  cursor: "pointer",
                  textAlign: "left",
                  color: "inherit",
                  fontFamily: "inherit",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                  <span className={`status-dot ${statusInfo.dotClass}`} title={statusInfo.label} />
                  {sess.pinned && <Pin size={12} color="var(--accent-primary)" style={{ flexShrink: 0 }} />}
                  <span
                    style={{
                      fontWeight: 600,
                      fontSize: 13.5,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      maxWidth: "100%",
                    }}
                  >
                    {titleText}
                  </span>
                  {statusInfo.status !== "idle" && (
                    <span className={`ui-badge ${statusInfo.badgeClass}`}>
                      {statusInfo.label}
                    </span>
                  )}
                  {chain.segmentCount > 1 && (
                    <span
                      className="ui-badge mono"
                      title={`已自动折叠 ${chain.segmentCount} 段滚新会话`}
                    >
                      <Layers size={10} />
                      <span>{chain.segmentCount} 段</span>
                    </span>
                  )}
                  {sess.archived && <span className="ui-badge">已归档</span>}
                  <span className="ui-badge">{sourceBadgeLabel(sess.source)}</span>
                  {sess.branchName && (
                    <span className="ui-badge mono">
                      <GitBranch size={10} /> {sess.branchName}
                    </span>
                  )}
                </div>

                {previewText && (
                  <div
                    style={{
                      fontSize: 12.5,
                      color: "var(--text-secondary)",
                      marginTop: 4,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {previewText}
                  </div>
                )}

                <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 4 }}>
                  {sess.turnCount} 轮 ·{" "}
                  {formatCompactNumber(sess.totalInputTokens + sess.totalOutputTokens)} tokens ·{" "}
                  <span className="mono">{sess.model}</span> · {formatRelativeTime(sess.updatedAt)}
                </div>
              </button>

              <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  disabled={busySessionChainIds.has(chain.rootId)}
                  onClick={(e) => onTogglePinSession(e, chain)}
                  title={sess.pinned ? "取消置顶" : "置顶会话"}
                  aria-label={sess.pinned ? "取消置顶" : "置顶会话"}
                >
                  {sess.pinned ? <PinOff size={12} /> : <Pin size={12} />}
                </button>
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  disabled={busySessionChainIds.has(chain.rootId)}
                  onClick={(e) => onToggleArchiveSession(e, chain)}
                  title={sess.archived ? "恢复归档会话" : "归档会话"}
                  aria-label={sess.archived ? "恢复归档会话" : "归档会话"}
                >
                  {sess.archived ? <ArchiveRestore size={12} /> : <Archive size={12} />}
                </button>
                <button
                  type="button"
                  className="ui-btn ui-btn-danger-ghost ui-btn-xs"
                  disabled={busySessionChainIds.has(chain.rootId)}
                  onClick={(e) => onDeleteSession(e, chain)}
                  title="删除会话"
                  aria-label="删除会话"
                >
                  <Trash2 size={12} />
                </button>
              </div>
            </div>
          );
        })
      )}
    </div>
  );
}
