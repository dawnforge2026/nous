import { useEffect, useState } from "react";
import { toast } from "sonner";
import { GitBranch, Layers, Plus } from "lucide-react";
import {
  bindSessionToWorkstream,
  formatCompactNumber,
  formatNodeDisplay,
  hubFetch,
  type BotSummary,
  type NodeSummary,
  type ProjectSummary,
  type SessionSummary,
  type WorkstreamSummary,
} from "../../lib/api.js";
import { getSessionDerivedStateMeta } from "../../lib/rollover-chains.js";
import { MarkdownRenderer } from "../MarkdownRenderer.js";

export interface InspectorInfoPaneProps {
  active: boolean;
  hubUrl: string;
  theme: "light" | "dark";
  session: SessionSummary | null;
  bot: BotSummary | null;
  node: NodeSummary | null;
  project: ProjectSummary | null;
  workstreams?: WorkstreamSummary[];
  onOpenWorkstream?: (workstreamId: string) => void;
  onPromoteToWorkstream?: (session: SessionSummary) => void;
  onRefresh?: () => void;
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
  workstreams = [],
  onOpenWorkstream,
  onPromoteToWorkstream,
  onRefresh,
  onOpenFile,
  onEditBotKnowledge,
}: InspectorInfoPaneProps) {
  const [soulPreview, setSoulPreview] = useState<string>("");
  const [invariantsPreview, setInvariantsPreview] = useState<string>("");
  const [showQuickBind, setShowQuickBind] = useState(false);
  const [selectedWsId, setSelectedWsId] = useState("");
  const [bindingWs, setBindingWs] = useState(false);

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

  const activeSessionMeta = session ? getSessionDerivedStateMeta(session) : null;
  const linkedWorkstream = session?.workstreamId
    ? workstreams.find((w) => w.id === session.workstreamId) ?? null
    : null;
  const activeWorkstreams = workstreams.filter((w) => w.status === "active");

  async function handleQuickBindWorkstream() {
    if (!session || !selectedWsId || bindingWs) return;
    setBindingWs(true);
    try {
      await bindSessionToWorkstream(hubUrl, selectedWsId, session.id, true);
      toast.success("已关联会话到需求");
      setShowQuickBind(false);
      setSelectedWsId("");
      onRefresh?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "关联需求失败");
    } finally {
      setBindingWs(false);
    }
  }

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

          <div
            style={{
              marginTop: 4,
              paddingTop: 8,
              borderTop: "1px solid var(--border-hairline)",
              display: "flex",
              flexDirection: "column",
              gap: 6,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
              <span style={{ color: "var(--text-muted)", display: "inline-flex", alignItems: "center", gap: 4 }}>
                <Layers size={12} /> 所属需求
              </span>
              {session.workstreamId ? (
                <button
                  type="button"
                  className="ui-badge ui-badge-accent"
                  style={{ border: "none", cursor: onOpenWorkstream ? "pointer" : "default", maxWidth: 180, overflow: "hidden" }}
                  onClick={() => onOpenWorkstream?.(session.workstreamId!)}
                >
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {linkedWorkstream?.title ?? session.workstreamId}
                  </span>
                </button>
              ) : (
                <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  {activeWorkstreams.length > 0 && (
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      onClick={() => setShowQuickBind((v) => !v)}
                    >
                      关联已有
                    </button>
                  )}
                  {onPromoteToWorkstream && (
                    <button
                      type="button"
                      data-testid="inspector-promote-workstream-btn"
                      className="ui-btn ui-btn-xs"
                      onClick={() => onPromoteToWorkstream(session)}
                    >
                      <Plus size={11} />
                      <span>关联 / 升级为需求</span>
                    </button>
                  )}
                </div>
              )}
            </div>
            {!session.workstreamId && showQuickBind && activeWorkstreams.length > 0 && (
              <div style={{ display: "flex", gap: 6 }}>
                <select
                  className="ui-select"
                  style={{ height: 28, fontSize: 12, flex: 1 }}
                  value={selectedWsId}
                  onChange={(e) => setSelectedWsId(e.target.value)}
                >
                  <option value="">选择已有需求...</option>
                  {activeWorkstreams.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.title}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="ui-btn ui-btn-primary ui-btn-xs"
                  disabled={!selectedWsId || bindingWs}
                  onClick={() => void handleQuickBindWorkstream()}
                >
                  {bindingWs ? "绑定中..." : "关联"}
                </button>
              </div>
            )}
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
