import { useEffect, useState } from "react";
import { GitBranch } from "lucide-react";
import {
  formatCompactNumber,
  formatNodeDisplay,
  hubFetch,
  type BotSummary,
  type NodeSummary,
  type ProjectSummary,
  type SessionSummary,
} from "../../lib/api.js";
import { getSessionStatusMeta } from "../../lib/rollover-chains.js";
import { MarkdownRenderer } from "../MarkdownRenderer.js";

export interface InspectorInfoPaneProps {
  active: boolean;
  hubUrl: string;
  theme: "light" | "dark";
  session: SessionSummary | null;
  bot: BotSummary | null;
  node: NodeSummary | null;
  project: ProjectSummary | null;
  onOpenFile: (filePath: string) => void;
  onEditBotKnowledge: (botId: string) => void;
}

export function InspectorInfoPane({
  active,
  hubUrl,
  theme,
  session,
  bot,
  node,
  project,
  onOpenFile,
  onEditBotKnowledge,
}: InspectorInfoPaneProps) {
  const [soulPreview, setSoulPreview] = useState<string>("");
  const [invariantsPreview, setInvariantsPreview] = useState<string>("");

  useEffect(() => {
    if (!active || !bot) return;
    let cancelled = false;
    void hubFetch<{ soulMd?: string; invariantsMd?: string }>(
      hubUrl,
      `/api/v1/knowledge/context?botId=${encodeURIComponent(bot.id)}`,
    )
      .then((res) => {
        if (!cancelled) {
          setSoulPreview(res.soulMd ?? "");
          setInvariantsPreview(res.invariantsMd ?? "");
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [active, bot?.id, hubUrl]);

  if (!active) return null;

  const activeSessionMeta = session ? getSessionStatusMeta(session.status) : null;

  return (
    <div
      style={{
        flex: 1,
        minHeight: 0,
        overflowY: "auto",
        padding: 14,
        display: "flex",
        flexDirection: "column",
        gap: 14,
      }}
    >
      {session && (
        <div
          style={{
            border: "1px solid var(--border-hairline)",
            borderRadius: 10,
            padding: 12,
            background: "var(--bg-sidebar)",
            display: "flex",
            flexDirection: "column",
            gap: 6,
            fontSize: 12.5,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <span style={{ fontWeight: 600 }}>会话上下文</span>
            {activeSessionMeta && (
              <span className={`ui-badge ${activeSessionMeta.badgeClass}`}>
                <span className={`status-dot ${activeSessionMeta.dotClass}`} />
                <span>{activeSessionMeta.label}</span>
              </span>
            )}
          </div>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
            <span style={{ color: "var(--text-muted)", flexShrink: 0 }}>会话 ID</span>
            <span className="mono" style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
              {session.id}
            </span>
          </div>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
            <span style={{ color: "var(--text-muted)", flexShrink: 0 }}>执行节点</span>
            <span>{node ? formatNodeDisplay(node) : session.nodeId}</span>
          </div>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
            <span style={{ color: "var(--text-muted)", flexShrink: 0 }}>模型 / Effort</span>
            <span className="mono">
              {session.model} · {session.effort}
            </span>
          </div>
          {session.branchName && (
            <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
              <span style={{ color: "var(--text-muted)", flexShrink: 0 }}>分支</span>
              <span className="mono" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                <GitBranch size={12} /> {session.branchName}
              </span>
            </div>
          )}
          {session.worktreePath && (
            <div>
              <div style={{ color: "var(--text-muted)", marginBottom: 2 }}>Worktree 目录</div>
              <div className="mono" style={{ fontSize: 11.5, wordBreak: "break-all" }}>
                {session.worktreePath}
              </div>
            </div>
          )}
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
            <span style={{ color: "var(--text-muted)", flexShrink: 0 }}>累计 Token</span>
            <span className="mono">
              {formatCompactNumber(session.totalInputTokens)} in /{" "}
              {formatCompactNumber(session.totalOutputTokens)} out
            </span>
          </div>
        </div>
      )}

      {project && !session && (
        <div
          style={{
            border: "1px solid var(--border-hairline)",
            borderRadius: 10,
            padding: 12,
            background: "var(--bg-sidebar)",
            display: "flex",
            flexDirection: "column",
            gap: 6,
            fontSize: 12.5,
          }}
        >
          <div style={{ fontWeight: 600 }}>项目概览</div>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
            <span style={{ color: "var(--text-muted)" }}>名称</span>
            <strong>{project.name}</strong>
          </div>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
            <span style={{ color: "var(--text-muted)" }}>默认分支</span>
            <span className="mono">{project.defaultBranch}</span>
          </div>
          <div>
            <div style={{ color: "var(--text-muted)", marginBottom: 2 }}>仓库路径</div>
            <div className="mono" style={{ fontSize: 11.5, wordBreak: "break-all" }}>
              {project.repoPath}
            </div>
          </div>
        </div>
      )}

      {bot && (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <strong style={{ fontSize: 13 }}>{bot.name} · SOUL 速览</strong>
            <button
              type="button"
              className="ui-btn ui-btn-xs"
              onClick={() => onEditBotKnowledge(bot.id)}
            >
              在线编辑知识库
            </button>
          </div>
          <div
            style={{
              border: "1px solid var(--border-hairline)",
              borderRadius: 10,
              padding: 12,
              fontSize: 12.5,
              maxHeight: 260,
              overflowY: "auto",
            }}
          >
            <MarkdownRenderer
              content={soulPreview || "_暂无 SOUL.md_"}
              eventId={`soul_${bot.id}`}
              theme={theme}
              onFileClick={onOpenFile}
            />
          </div>

          {invariantsPreview && (
            <>
              <strong style={{ fontSize: 13 }}>生效的硬约束 (INVARIANTS)</strong>
              <div
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: 10,
                  padding: 12,
                  fontSize: 12,
                  maxHeight: 220,
                  overflowY: "auto",
                }}
              >
                <MarkdownRenderer
                  content={invariantsPreview}
                  eventId={`inv_${bot.id}`}
                  theme={theme}
                  onFileClick={onOpenFile}
                />
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
