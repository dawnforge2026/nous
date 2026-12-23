import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import {
  ArrowUpRight,
  GitBranch,
  GitCompare,
  Info,
  Maximize2,
  Minimize2,
  RefreshCw,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import {
  formatCompactNumber,
  formatPlatformShort,
  hubFetch,
  type BotSummary,
  type DurableEventRecord,
  type NodeSummary,
  type SessionSummary,
} from "../lib/api.js";
import { buildConversationTimeline } from "../lib/chat-stream.js";
import { TerminalView } from "../views/TerminalView.js";
import { DiffViewerPanel } from "./DiffViewerPanel.js";
import { MarkdownRenderer } from "./MarkdownRenderer.js";

export type InspectorTab = "diff" | "child" | "terminal" | "info";

interface CheckpointItem {
  turnIndex: number;
  refName: string;
  commitOid: string;
}

interface RightInspectorProps {
  hubUrl: string;
  theme: "light" | "dark";
  tab: InspectorTab;
  onChangeTab: (tab: InspectorTab) => void;
  maximized: boolean;
  onToggleMaximize: () => void;
  onClose: () => void;
  session: SessionSummary | null;
  bot: BotSummary | null;
  node: NodeSummary | null;
  nodes: NodeSummary[];
  bots: BotSummary[];
  childSessions: SessionSummary[];
  activeChildSessionId: string | null;
  onSelectChildSession: (id: string) => void;
  onPromoteChildToMain: (id: string) => void;
  initialDiffRange?: { fromRef?: string; toRef?: string; turnIndex?: number } | null;
  onEditBotKnowledge: (botId: string) => void;
  onRefresh: () => void;
}

export function RightInspector({
  hubUrl,
  theme,
  tab,
  onChangeTab,
  maximized,
  onToggleMaximize,
  onClose,
  session,
  bot,
  node,
  nodes,
  bots,
  childSessions,
  activeChildSessionId,
  onSelectChildSession,
  onPromoteChildToMain,
  initialDiffRange,
  onEditBotKnowledge,
  onRefresh,
}: RightInspectorProps) {
  // Diff tab state
  const [checkpoints, setCheckpoints] = useState<CheckpointItem[]>([]);
  const [fromRef, setFromRef] = useState<string>("HEAD");
  const [toRef, setToRef] = useState<string>("");
  const [rawDiff, setRawDiff] = useState<string>("");
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [rollingBack, setRollingBack] = useState(false);

  // Child session state
  const [childEvents, setChildEvents] = useState<DurableEventRecord[]>([]);
  const [childLoading, setChildLoading] = useState(false);

  // Info tab knowledge preview
  const [soulPreview, setSoulPreview] = useState<string>("");
  const [invariantsPreview, setInvariantsPreview] = useState<string>("");

  const loadDiff = useCallback(
    async (sessionId: string, from: string, to: string, worktreePath?: string | null) => {
      if (!from || !to) return;
      setDiffLoading(true);
      setDiffError(null);
      try {
        const wtParam = worktreePath ? `&worktreePath=${encodeURIComponent(worktreePath)}` : "";
        const res = await hubFetch<{ diff: string }>(
          hubUrl,
          `/api/v1/sessions/${encodeURIComponent(sessionId)}/diff?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}${wtParam}`,
        );
        setRawDiff(res.diff ?? "");
      } catch (err) {
        setDiffError(err instanceof Error ? err.message : "读取 Diff 失败");
      } finally {
        setDiffLoading(false);
      }
    },
    [hubUrl],
  );

  // Load checkpoints when Diff tab is active
  useEffect(() => {
    if (tab !== "diff" || !session) return;
    let cancelled = false;
    void hubFetch<{ checkpoints: CheckpointItem[] }>(
      hubUrl,
      `/api/v1/sessions/${encodeURIComponent(session.id)}/checkpoints`,
    )
      .then((res) => {
        if (cancelled) return;
        const list = (res.checkpoints ?? []).filter((c) => Boolean(c.refName));
        setCheckpoints(list);
        const targetTo = initialDiffRange?.toRef || list[list.length - 1]?.refName || "";
        const targetFrom =
          initialDiffRange?.fromRef ||
          (list.length >= 2 ? list[list.length - 2]!.refName : "HEAD");
        setFromRef(targetFrom);
        setToRef(targetTo);
        if (targetFrom && targetTo && session.worktreePath) {
          void loadDiff(session.id, targetFrom, targetTo, session.worktreePath);
        }
      })
      .catch((err) => {
        if (!cancelled) setDiffError(err instanceof Error ? err.message : "读取 Checkpoint 列表失败");
      });
    return () => {
      cancelled = true;
    };
  }, [tab, session?.id, session?.worktreePath, hubUrl, initialDiffRange, loadDiff]);

  // Load child session events
  const effectiveChildId = activeChildSessionId || childSessions[0]?.id || null;
  useEffect(() => {
    if (tab !== "child" || !effectiveChildId) {
      setChildEvents([]);
      return;
    }
    let cancelled = false;
    setChildLoading(true);
    void hubFetch<{ events: DurableEventRecord[] }>(
      hubUrl,
      `/api/v1/sessions/${encodeURIComponent(effectiveChildId)}/events?tail=150`,
    )
      .then((res) => {
        if (!cancelled) setChildEvents(res.events ?? []);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setChildLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tab, effectiveChildId, hubUrl]);

  // Load Bot knowledge quick overview
  useEffect(() => {
    if (tab !== "info" || !bot) return;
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
  }, [tab, bot?.id, hubUrl]);

  async function handleRollbackToRef() {
    if (!session || !toRef) return;
    const cp = checkpoints.find((c) => c.refName === toRef);
    const turnIdx = cp?.turnIndex ?? initialDiffRange?.turnIndex ?? session.turnCount;
    setRollingBack(true);
    try {
      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(session.id)}/rollback`, {
        method: "POST",
        body: JSON.stringify({
          targetTurnIndex: turnIdx,
          refName: toRef,
          ...(session.worktreePath ? { worktreePath: session.worktreePath } : {}),
        }),
      });
      toast.success(`工作区已回滚到第 ${turnIdx} 轮快照`);
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "回滚失败");
    } finally {
      setRollingBack(false);
    }
  }

  const activeChild = childSessions.find((c) => c.id === effectiveChildId) ?? null;
  const childTurns = buildConversationTimeline(childEvents);
  const botById = new Map(bots.map((b) => [b.id, b]));

  const tabs: Array<{ id: InspectorTab; label: string; icon: typeof GitCompare; badge?: number }> = [
    { id: "diff", label: "Diff", icon: GitCompare },
    { id: "child", label: "委派", icon: Sparkles, badge: childSessions.length || undefined },
    { id: "terminal", label: "终端", icon: Terminal },
    { id: "info", label: "速览", icon: Info },
  ];

  return (
    <aside
      style={{
        height: "100%",
        width: "100%",
        display: "flex",
        flexDirection: "column",
        background: "var(--bg-surface)",
        minWidth: 0,
      }}
    >
      {/* Inspector Tab Header */}
      <div
        style={{
          height: 52,
          padding: "0 10px",
          borderBottom: "1px solid var(--border-hairline)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          flexShrink: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 3 }}>
          {tabs.map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onChangeTab(item.id)}
                className="ui-btn ui-btn-ghost ui-btn-xs"
                style={{
                  background: active ? "var(--bg-active)" : "transparent",
                  color: active ? "var(--accent-primary)" : "var(--text-secondary)",
                  fontWeight: active ? 600 : 500,
                }}
              >
                <Icon size={13} />
                <span>{item.label}</span>
                {item.badge ? <span className="ui-badge ui-badge-accent">{item.badge}</span> : null}
              </button>
            );
          })}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 2 }}>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            onClick={onToggleMaximize}
            title={maximized ? "还原右侧抽屉宽度" : "全屏展开"}
          >
            {maximized ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </button>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            onClick={onClose}
            title="收起右侧抽屉"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {/* Tab Body */}
      <div style={{ flex: 1, minHeight: 0, overflow: "hidden", display: "flex", flexDirection: "column" }}>
        {tab === "diff" && (
          <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
            {!session ? (
              <div style={{ padding: 20, fontSize: 13, color: "var(--text-muted)" }}>
                请先打开一个会话以查看代码 Diff。
              </div>
            ) : !session.worktreePath ? (
              <div style={{ padding: 20, fontSize: 13, color: "var(--text-muted)", lineHeight: 1.7 }}>
                当前会话未绑定 Git Worktree 仓库。请在左侧 <strong>Projects 项目</strong> 中一键创建 Worktree 会话，即可自动捕获每轮 Hidden Git Ref 快照并审阅 Diff / 一键回滚。
              </div>
            ) : (
              <>
                <div
                  style={{
                    padding: "8px 12px",
                    borderBottom: "1px solid var(--border-hairline)",
                    background: "var(--bg-sidebar)",
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    flexWrap: "wrap",
                    fontSize: 12,
                  }}
                >
                  <select
                    className="ui-select mono"
                    style={{ width: "auto", flex: 1, minWidth: 110, padding: "4px 7px", fontSize: 11.5 }}
                    value={fromRef}
                    onChange={(e) => {
                      setFromRef(e.target.value);
                      if (toRef) void loadDiff(session.id, e.target.value, toRef, session.worktreePath);
                    }}
                  >
                    <option value="HEAD">HEAD (基准)</option>
                    {checkpoints.map((cp) => (
                      <option key={cp.refName} value={cp.refName}>
                        Turn {cp.turnIndex} ({cp.commitOid.slice(0, 7)})
                      </option>
                    ))}
                  </select>
                  <span style={{ color: "var(--text-faint)" }}>→</span>
                  <select
                    className="ui-select mono"
                    style={{ width: "auto", flex: 1, minWidth: 110, padding: "4px 7px", fontSize: 11.5 }}
                    value={toRef}
                    onChange={(e) => {
                      setToRef(e.target.value);
                      if (fromRef) void loadDiff(session.id, fromRef, e.target.value, session.worktreePath);
                    }}
                  >
                    {checkpoints.length === 0 && <option value="">暂无快照</option>}
                    {checkpoints.map((cp) => (
                      <option key={cp.refName} value={cp.refName}>
                        Turn {cp.turnIndex} ({cp.commitOid.slice(0, 7)})
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="ui-btn ui-btn-xs"
                    onClick={() => toRef && void loadDiff(session.id, fromRef, toRef, session.worktreePath)}
                    title="刷新 Diff"
                  >
                    <RefreshCw size={12} />
                  </button>
                </div>

                <div style={{ flex: 1, minHeight: 0 }}>
                  <DiffViewerPanel
                    rawDiff={rawDiff}
                    theme={theme}
                    loading={diffLoading}
                    error={diffError}
                    targetTurnIndex={
                      checkpoints.find((c) => c.refName === toRef)?.turnIndex ?? initialDiffRange?.turnIndex ?? null
                    }
                    targetRefName={toRef || null}
                    onRollback={toRef ? handleRollbackToRef : undefined}
                    rollingBack={rollingBack}
                  />
                </div>
              </>
            )}
          </div>
        )}

        {tab === "child" && (
          <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
            {childSessions.length === 0 ? (
              <div style={{ padding: 20, fontSize: 13, color: "var(--text-muted)" }}>
                当前会话暂无跨 Bot 委派子任务。
              </div>
            ) : (
              <>
                <div
                  style={{
                    padding: "8px 12px",
                    borderBottom: "1px solid var(--border-hairline)",
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    flexWrap: "wrap",
                  }}
                >
                  <select
                    className="ui-select"
                    style={{ flex: 1, padding: "5px 8px", fontSize: 12 }}
                    value={effectiveChildId ?? ""}
                    onChange={(e) => onSelectChildSession(e.target.value)}
                  >
                    {childSessions.map((cs) => (
                      <option key={cs.id} value={cs.id}>
                        {botById.get(cs.botId)?.name ?? cs.botId} · {cs.title || cs.id.slice(0, 10)} ({cs.status})
                      </option>
                    ))}
                  </select>
                  {activeChild && (
                    <button
                      type="button"
                      className="ui-btn ui-btn-xs"
                      onClick={() => onPromoteChildToMain(activeChild.id)}
                      title="切换为主对话视图"
                    >
                      <ArrowUpRight size={12} />
                      <span>切为主会话</span>
                    </button>
                  )}
                </div>

                <div style={{ flex: 1, overflowY: "auto", padding: 14, display: "flex", flexDirection: "column", gap: 14 }}>
                  {childLoading ? (
                    <div style={{ fontSize: 13, color: "var(--text-muted)" }}>加载子会话事件流...</div>
                  ) : (
                    childTurns.map((t) => (
                      <div key={t.turnIndex} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                        {t.userEvent && (
                          <div
                            style={{
                              padding: "8px 11px",
                              borderRadius: 9,
                              background: "var(--bg-subtle)",
                              fontSize: 12.5,
                              whiteSpace: "pre-wrap",
                            }}
                          >
                            {t.userEvent.text}
                          </div>
                        )}
                        {t.assistantFinal && (
                          <MarkdownRenderer
                            content={t.assistantFinal.finalText}
                            eventId={`child_${t.assistantFinal.eventId}`}
                          />
                        )}
                      </div>
                    ))
                  )}
                </div>
              </>
            )}
          </div>
        )}

        {tab === "terminal" && (
          <div style={{ flex: 1, minHeight: 0, overflow: "auto", padding: 10 }}>
            <TerminalView
              hubUrl={hubUrl}
              nodes={nodes}
              defaultNodeId={session?.nodeId ?? bot?.defaultNodeId}
              defaultCwd={session?.worktreePath ?? bot?.homeDir}
              compact={true}
            />
          </div>
        )}

        {tab === "info" && (
          <div style={{ flex: 1, overflowY: "auto", padding: 14, display: "flex", flexDirection: "column", gap: 14 }}>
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
                <div style={{ fontWeight: 600 }}>会话上下文</div>
                <div style={{ display: "flex", justifyContent: "space-between" }}>
                  <span style={{ color: "var(--text-muted)" }}>会话 ID</span>
                  <span className="mono">{session.id}</span>
                </div>
                <div style={{ display: "flex", justifyContent: "space-between" }}>
                  <span style={{ color: "var(--text-muted)" }}>执行节点</span>
                  <span>
                    {node?.name ?? session.nodeId} {node ? `(${formatPlatformShort(node.platform)})` : ""}
                  </span>
                </div>
                <div style={{ display: "flex", justifyContent: "space-between" }}>
                  <span style={{ color: "var(--text-muted)" }}>模型 / Effort</span>
                  <span className="mono">
                    {session.model} · {session.effort}
                  </span>
                </div>
                {session.branchName && (
                  <div style={{ display: "flex", justifyContent: "space-between" }}>
                    <span style={{ color: "var(--text-muted)" }}>分支</span>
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
                <div style={{ display: "flex", justifyContent: "space-between" }}>
                  <span style={{ color: "var(--text-muted)" }}>累计 Token</span>
                  <span className="mono">
                    {formatCompactNumber(session.totalInputTokens)} in / {formatCompactNumber(session.totalOutputTokens)} out
                  </span>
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
                  <MarkdownRenderer content={soulPreview || "_暂无 SOUL.md_"} eventId={`soul_${bot.id}`} />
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
                      <MarkdownRenderer content={invariantsPreview} eventId={`inv_${bot.id}`} />
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
