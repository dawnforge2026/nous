import { useEffect, useState } from "react";
import { toast } from "sonner";
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  GitBranch,
  Layers,
  Plus,
  Radio,
  Shield,
  Unlink,
} from "lucide-react";
import "../../styles/views-v2.css";
import {
  bindSessionToWorkstream,
  fetchSessionChannelBindings,
  formatCompactNumber,
  formatNodeDisplay,
  hubFetch,
  unbindChannelConversation,
  type BotSummary,
  type ChannelBindingSummary,
  type NodeSummary,
  type ProjectSummary,
  type SessionSummary,
  type WorkstreamSummary,
} from "../../lib/api.js";
import { getSessionDerivedStateMeta } from "../../lib/rollover-chains.js";
import type { ActiveLinkContext } from "../../lib/link-policy.js";
import { useOptionalConfirm } from "../ConfirmDialog.js";
import { MarkdownRenderer } from "../MarkdownRenderer.js";
import { ActiveApprovalGrantsCard } from "./ActiveApprovalGrantsCard.js";

export interface InspectorInfoPaneProps {
  active: boolean;
  hubUrl: string;
  theme: "light" | "dark";
  session: SessionSummary | null;
  bot: BotSummary | null;
  node: NodeSummary | null;
  project: ProjectSummary | null;
  workstreams?: WorkstreamSummary[];
  linkContext?: ActiveLinkContext;
  onOpenWorkstream?: (workstreamId: string) => void;
  onPromoteToWorkstream?: (session: SessionSummary) => void;
  onRefresh?: () => void;
  onOpenFile: (filePath: string) => void;
  onOpenWebPreview?: (url: string) => void;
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
  linkContext,
  onOpenWorkstream,
  onPromoteToWorkstream,
  onRefresh,
  onOpenFile,
  onOpenWebPreview,
  onEditBotKnowledge,
}: InspectorInfoPaneProps) {
  const confirm = useOptionalConfirm();
  const [soulExpanded, setSoulExpanded] = useState(false);
  const [invariantsExpanded, setInvariantsExpanded] = useState(false);
  const [soulPreview, setSoulPreview] = useState<string>("");
  const [invariantsPreview, setInvariantsPreview] = useState<string>("");
  const [knowledgeLoadedForBot, setKnowledgeLoadedForBot] = useState<string | null>(null);
  const [showQuickBind, setShowQuickBind] = useState(false);
  const [selectedWsId, setSelectedWsId] = useState("");
  const [bindingWs, setBindingWs] = useState(false);
  const [channelBindings, setChannelBindings] = useState<ChannelBindingSummary[]>([]);
  const [unbindingChannelKey, setUnbindingChannelKey] = useState<string | null>(null);

  useEffect(() => {
    if (!active || !hubUrl || !session?.id) {
      setChannelBindings([]);
      return;
    }
    const ctrl = new AbortController();
    void fetchSessionChannelBindings(hubUrl, session.id, ctrl.signal)
      .then((res) => {
        if (!ctrl.signal.aborted) {
          setChannelBindings(res.bindings);
        }
      })
      .catch(() => {
        if (!ctrl.signal.aborted) {
          setChannelBindings([]);
        }
      });
    return () => ctrl.abort();
  }, [active, hubUrl, session?.id]);

  // Lazy-fetch raw SOUL.md / INVARIANTS.md ONLY when user expands an accordion
  useEffect(() => {
    if (!active || !bot || (!soulExpanded && !invariantsExpanded)) return;
    if (knowledgeLoadedForBot === bot.id) return;
    let cancelled = false;
    void hubFetch<{ soulMd?: string; invariantsMd?: string }>(
      hubUrl,
      `/api/v1/knowledge/context?botId=${encodeURIComponent(bot.id)}`,
    )
      .then((res) => {
        if (!cancelled) {
          setSoulPreview(res.soulMd ?? "");
          setInvariantsPreview(res.invariantsMd ?? "");
          setKnowledgeLoadedForBot(bot.id);
        }
      })
      .catch(() => undefined);
    async function handleUnbindChannel(binding: ChannelBindingSummary) {
    if (confirm) {
      const ok = await confirm({
        title: `解绑 IM 通道「${binding.channelId} / ${binding.conversationKey}」？`,
        description: "解绑后该外部会话的下一条消息将创建全新 Nous 会话，不影响当前会话历史。",
        confirmLabel: "确认解绑",
        variant: "danger",
      });
      if (!ok) return;
    }
    const key = `${binding.channelId}::${binding.conversationKey}`;
    setUnbindingChannelKey(key);
    try {
      await unbindChannelConversation(hubUrl, binding.channelId, binding.conversationKey);
      setChannelBindings((prev) =>
        prev.filter(
          (item) =>
            !(
              item.channelId === binding.channelId &&
              item.conversationKey === binding.conversationKey
            ),
        ),
      );
      toast.success(`已解绑 ${binding.channelId} / ${binding.conversationKey}`);
      onRefresh?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "解绑 IM 通道失败");
    } finally {
      setUnbindingChannelKey(null);
    }
  }

  return () => {
      cancelled = true;
    };
  }, [active, bot?.id, hubUrl, soulExpanded, invariantsExpanded, knowledgeLoadedForBot]);

  useEffect(() => {
    setSoulExpanded(false);
    setInvariantsExpanded(false);
  }, [bot?.id]);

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

  async function handleUnbindChannel(binding: ChannelBindingSummary) {
    if (confirm) {
      const ok = await confirm({
        title: `解绑 IM 通道「${binding.channelId} / ${binding.conversationKey}」？`,
        description: "解绑后该外部会话的下一条消息将创建全新 Nous 会话，不影响当前会话历史。",
        confirmLabel: "确认解绑",
        variant: "danger",
      });
      if (!ok) return;
    }
    const key = `${binding.channelId}::${binding.conversationKey}`;
    setUnbindingChannelKey(key);
    try {
      await unbindChannelConversation(hubUrl, binding.channelId, binding.conversationKey);
      setChannelBindings((prev) =>
        prev.filter(
          (item) =>
            !(
              item.channelId === binding.channelId &&
              item.conversationKey === binding.conversationKey
            ),
        ),
      );
      toast.success(`已解绑 ${binding.channelId} / ${binding.conversationKey}`);
      onRefresh?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "解绑 IM 通道失败");
    } finally {
      setUnbindingChannelKey(null);
    }
  }

  return (
    <div className="v2-info-scroll" data-testid="inspector-info-pane">
      {session && (
        <div className="v2-info-card" data-testid="inspector-session-context-card">
          <div className="v2-info-row">
            <span style={{ fontWeight: 650, color: "var(--text-primary)" }}>会话上下文</span>
            {activeSessionMeta && (
              <span className={`ui-badge ${activeSessionMeta.badgeClass}`}>
                <span className={`status-dot ${activeSessionMeta.dotClass}`} />
                <span>{activeSessionMeta.label}</span>
              </span>
            )}
          </div>
          <div className="v2-info-row">
            <span className="v2-info-label">会话 ID</span>
            <span className="v2-info-val mono" title={session.id}>
              {session.id}
            </span>
          </div>
          <div className="v2-info-row">
            <span className="v2-info-label">执行节点</span>
            <span className="v2-info-val">{node ? formatNodeDisplay(node) : session.nodeId}</span>
          </div>
          <div className="v2-info-row">
            <span className="v2-info-label">模型 / Effort</span>
            <span className="v2-info-val mono">
              {session.model} · {session.effort}
            </span>
          </div>
          {session.branchName && (
            <div className="v2-info-row">
              <span className="v2-info-label">分支</span>
              <span className="v2-info-val mono" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                <GitBranch size={12} /> {session.branchName}
              </span>
            </div>
          )}
          {session.worktreePath && (
            <div>
              <div className="v2-info-label" style={{ marginBottom: 2, fontSize: 12 }}>
                Worktree 目录
              </div>
              <div className="mono" style={{ fontSize: 11.5, wordBreak: "break-all", color: "var(--text-secondary)" }}>
                {session.worktreePath}
              </div>
            </div>
          )}
          <div className="v2-info-row">
            <span className="v2-info-label">累计 Token</span>
            <span className="v2-info-val mono">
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
            <div className="v2-info-row">
              <span className="v2-info-label" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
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

          {channelBindings.length > 0 && (
            <div
              data-testid="inspector-channel-bindings"
              style={{
                marginTop: 4,
                paddingTop: 8,
                borderTop: "1px solid var(--border-hairline)",
                display: "flex",
                flexDirection: "column",
                gap: 6,
              }}
            >
              <div className="v2-info-row">
                <span className="v2-info-label" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  <Radio size={12} color="var(--accent-primary)" /> 已绑定 IM 通道 ({channelBindings.length})
                </span>
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                {channelBindings.map((b) => {
                  const key = `${b.channelId}::${b.conversationKey}`;
                  return (
                    <div
                      key={key}
                      data-testid={`inspector-channel-pill-${b.channelId}-${b.conversationKey}`}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 6,
                        padding: "4px 8px",
                        borderRadius: "var(--radius-sm)",
                        background: "var(--bg-subtle)",
                        border: "1px solid var(--border-hairline)",
                        fontSize: 11.5,
                      }}
                    >
                      <div style={{ display: "inline-flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                        <span className="ui-badge mono" style={{ fontSize: 10 }}>
                          {b.channelId}
                        </span>
                        <code
                          className="mono"
                          title={b.conversationKey}
                          style={{
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                            color: "var(--text-secondary)",
                          }}
                        >
                          {b.conversationKey}
                        </code>
                      </div>
                      <button
                        type="button"
                        className="ui-btn ui-btn-danger-ghost ui-btn-xs"
                        data-testid={`inspector-unbind-channel-btn-${b.channelId}-${b.conversationKey}`}
                        style={{ height: 20, padding: "0 6px", fontSize: 10.5, flexShrink: 0 }}
                        disabled={unbindingChannelKey === key}
                        onClick={() => void handleUnbindChannel(b)}
                      >
                        <Unlink size={10} />
                        <span>解绑</span>
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {session && (
        <ActiveApprovalGrantsCard
          active={active}
          hubUrl={hubUrl}
          sessionId={session.id}
        />
      )}

      {project && !session && (
        <div className="v2-info-card">
          <div style={{ fontWeight: 650 }}>项目概览</div>
          <div className="v2-info-row">
            <span className="v2-info-label">名称</span>
            <strong>{project.name}</strong>
          </div>
          <div className="v2-info-row">
            <span className="v2-info-label">默认分支</span>
            <span className="mono">{project.defaultBranch}</span>
          </div>
          <div>
            <div className="v2-info-label" style={{ marginBottom: 2 }}>仓库路径</div>
            <div className="mono" style={{ fontSize: 11.5, wordBreak: "break-all" }}>
              {project.repoPath}
            </div>
          </div>
        </div>
      )}

      {bot && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <button
            type="button"
            data-testid="inspector-edit-bot-knowledge-btn"
            className="ui-btn ui-btn-sm"
            style={{ width: "100%", justifyContent: "center" }}
            onClick={() => onEditBotKnowledge(bot.id)}
          >
            <BookOpen size={13} />
            <span>编辑 Bot 知识库 (SOUL)</span>
          </button>

          {/* Optional Collapsed Accordions — never dumps raw SOUL/INVARIANTS prose by default */}
          <div className="v2-info-accordion" data-testid="inspector-soul-accordion">
            <button
              type="button"
              className="v2-info-accordion-trigger"
              aria-expanded={soulExpanded}
              onClick={() => setSoulExpanded((v) => !v)}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <BookOpen size={13} color="var(--text-muted)" />
                <span>{bot.name} · SOUL 设定</span>
              </span>
              {soulExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            </button>
            {soulExpanded && (
              <div className="v2-info-accordion-body">
                <MarkdownRenderer
                  content={soulPreview || "_暂无 SOUL.md_"}
                  eventId={`soul_${bot.id}`}
                  theme={theme}
                  onFileClick={onOpenFile}
                  onWebPreviewClick={onOpenWebPreview}
                  linkContext={linkContext}
                />
              </div>
            )}
          </div>

          <div className="v2-info-accordion" data-testid="inspector-invariants-accordion">
            <button
              type="button"
              className="v2-info-accordion-trigger"
              aria-expanded={invariantsExpanded}
              onClick={() => setInvariantsExpanded((v) => !v)}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <Shield size={13} color="var(--text-muted)" />
                <span>生效硬约束 (INVARIANTS)</span>
              </span>
              {invariantsExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            </button>
            {invariantsExpanded && (
              <div className="v2-info-accordion-body">
                <MarkdownRenderer
                  content={invariantsPreview || "_暂无自定义硬约束_"}
                  eventId={`inv_${bot.id}`}
                  theme={theme}
                  onFileClick={onOpenFile}
                  onWebPreviewClick={onOpenWebPreview}
                  linkContext={linkContext}
                />
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
