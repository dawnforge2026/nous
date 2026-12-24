import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  ArrowUpRight,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  GitBranch,
  GitCompare,
  Info,
  Loader2,
  Maximize2,
  Minimize2,
  OctagonX,
  RefreshCw,
  Sparkles,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import {
  formatCompactNumber,
  formatNodeDisplay,
  getSessionDisplayTitle,
  hubFetch,
  type BotSummary,
  type DurableEventRecord,
  type NodeSummary,
  type ProjectSummary,
  type SessionSummary,
  type WorktreeLiveDiffResponse,
} from "../lib/api.js";
import {
  buildConversationTimeline,
  formatToolPayload,
  parseChannelMessage,
  resolveCheckpointDiffRefs,
  type ToolExecutionStep,
} from "../lib/chat-stream.js";
import { TerminalView } from "../views/TerminalView.js";
import { DiffViewerPanel } from "./DiffViewerPanel.js";
import { MarkdownRenderer } from "./MarkdownRenderer.js";

export type InspectorTab = "diff" | "child" | "terminal" | "info";
export type InspectorDiffMode = "working_tree" | "staged" | "vs_base" | "checkpoint";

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
  project?: ProjectSummary | null;
  nodes: NodeSummary[];
  bots: BotSummary[];
  childSessions: SessionSummary[];
  activeChildSessionId: string | null;
  onSelectChildSession: (id: string) => void;
  onPromoteChildToMain: (id: string) => void;
  initialDiffRange?: { fromRef?: string; toRef?: string; turnIndex?: number } | null;
  initialWorktreePath?: string | null;
  initialDiffMode?: InspectorDiffMode;
  eventTick?: number;
  /** Per-session checkpoint/rollback tick so Diff refreshes ONLY for this session without global eventTick flicker. */
  sessionCheckpointTick?: number;
  /** Optional left clearance (px) for macOS Overlay traffic lights when inspector is maximized. */
  topBarLeftInset?: number;
  onEditBotKnowledge: (botId: string) => void;
  onRefresh: () => void;
}

function ChildTurnToolsCompact({ tools }: { tools: ToolExecutionStep[] }) {
  const [open, setOpen] = useState(false);
  const [stepOpen, setStepOpen] = useState<Record<string, boolean>>({});
  if (tools.length === 0) return null;

  const running = tools.find((t) => t.status === "running");
  const cancelled = !running && tools.some((t) => t.status === "cancelled");
  const errCount = tools.filter((t) => t.status === "error").length;
  const totalMs = tools.reduce((acc, t) => acc + (t.durationMs ?? 0), 0);

  return (
    <div
      style={{
        border: "1px solid var(--border-hairline)",
        borderRadius: 8,
        background: "var(--bg-subtle)",
        overflow: "hidden",
      }}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        style={{
          width: "100%",
          border: "none",
          background: "transparent",
          padding: "5px 9px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          fontSize: 11.5,
          color: "var(--text-secondary)",
          cursor: "pointer",
          textAlign: "left",
        }}
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
          {running ? (
            <Loader2 size={12} className="animate-spin" color="var(--accent-primary)" style={{ flexShrink: 0 }} />
          ) : cancelled ? (
            <OctagonX size={12} color="var(--text-muted)" style={{ flexShrink: 0 }} />
          ) : (
            <Check size={12} color={errCount > 0 ? "var(--status-warn)" : "var(--status-ok)"} style={{ flexShrink: 0 }} />
          )}
          <span style={{ fontWeight: 500, whiteSpace: "nowrap", flexShrink: 0 }}>
            {running
              ? `执行中 · ${running.label}`
              : cancelled
                ? `已中止 (${tools.length} 步工具)`
                : `工具调用 ${tools.length} 步${totalMs > 0 ? ` · ${(totalMs / 1000).toFixed(1)}s` : ""}`}
          </span>
          {errCount > 0 && (
            <span className="ui-badge ui-badge-danger" style={{ flexShrink: 0 }}>
              {errCount} 错
            </span>
          )}
        </span>
        {open ? <ChevronDown size={12} style={{ flexShrink: 0 }} /> : <ChevronRight size={12} style={{ flexShrink: 0 }} />}
      </button>

      {open && (
        <div style={{ borderTop: "1px solid var(--border-hairline)", background: "var(--bg-surface)" }}>
          {tools.map((step) => {
            const expanded = Boolean(stepOpen[step.id]);
            return (
              <div key={step.id} style={{ borderBottom: "1px solid var(--border-hairline)" }}>
                <button
                  type="button"
                  onClick={() => setStepOpen((prev) => ({ ...prev, [step.id]: !prev[step.id] }))}
                  style={{
                    width: "100%",
                    border: "none",
                    background: "transparent",
                    padding: "5px 9px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 6,
                    fontSize: 11.5,
                    color: step.status === "cancelled" ? "var(--text-muted)" : "var(--text-primary)",
                    cursor: "pointer",
                    textAlign: "left",
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                    <Wrench size={11} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                    <span style={{ fontWeight: 500, whiteSpace: "nowrap", flexShrink: 0 }}>{step.label}</span>
                    {step.detail && (
                      <span
                        className="mono"
                        style={{
                          fontSize: 10.5,
                          color: "var(--text-muted)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {step.detail}
                      </span>
                    )}
                  </span>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                    {step.status === "cancelled" && <span className="ui-badge">已中止</span>}
                    {step.durationMs !== undefined && (
                      <span className="mono" style={{ fontSize: 10.5, color: "var(--text-faint)" }}>
                        {step.durationMs}ms
                      </span>
                    )}
                    {expanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                  </span>
                </button>
                {expanded && (
                  <div style={{ padding: "0 9px 8px", display: "flex", flexDirection: "column", gap: 6 }}>
                    {step.input !== undefined && (
                      <pre
                        className="mono"
                        style={{
                          margin: 0,
                          padding: 6,
                          borderRadius: 6,
                          background: "var(--bg-code)",
                          fontSize: 11,
                          overflowX: "auto",
                          maxHeight: 140,
                          whiteSpace: "pre-wrap",
                          wordBreak: "break-word",
                        }}
                      >
                        {formatToolPayload(step.input).slice(0, 1500)}
                      </pre>
                    )}
                    {step.output !== undefined && (
                      <pre
                        className="mono"
                        style={{
                          margin: 0,
                          padding: 6,
                          borderRadius: 6,
                          background: step.isError ? "var(--status-danger-bg)" : "var(--bg-code)",
                          color: step.isError ? "var(--status-danger)" : "var(--text-primary)",
                          fontSize: 11,
                          overflowX: "auto",
                          maxHeight: 160,
                          whiteSpace: "pre-wrap",
                          wordBreak: "break-word",
                        }}
                      >
                        {formatToolPayload(step.output).slice(0, 2000)}
                      </pre>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function ChildThinkingCompact({ text, durationMs }: { text: string; durationMs?: number }) {
  const [open, setOpen] = useState(false);
  return (
    <div
      style={{
        border: "1px solid var(--border-hairline)",
        borderRadius: 8,
        background: "var(--bg-subtle)",
        overflow: "hidden",
      }}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        style={{
          width: "100%",
          border: "none",
          background: "transparent",
          padding: "5px 9px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          fontSize: 11.5,
          color: "var(--text-muted)",
          cursor: "pointer",
        }}
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
          <Brain size={12} />
          <span>思考过程{durationMs ? ` · ${(durationMs / 1000).toFixed(1)}s` : ""}</span>
        </span>
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
      </button>
      {open && (
        <div
          style={{
            padding: "6px 9px 8px",
            borderTop: "1px solid var(--border-hairline)",
            fontSize: 11.5,
            lineHeight: 1.55,
            color: "var(--text-secondary)",
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
            maxHeight: 180,
            overflowY: "auto",
          }}
        >
          {text}
        </div>
      )}
    </div>
  );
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
  project = null,
  nodes,
  bots,
  childSessions,
  activeChildSessionId,
  onSelectChildSession,
  onPromoteChildToMain,
  initialDiffRange,
  initialWorktreePath = null,
  initialDiffMode,
  eventTick = 0,
  sessionCheckpointTick = 0,
  topBarLeftInset = 0,
  onEditBotKnowledge,
  onRefresh,
}: RightInspectorProps) {
  // Diff tab state
  const [diffMode, setDiffMode] = useState<InspectorDiffMode>(
    initialDiffMode ?? (initialDiffRange?.toRef ? "checkpoint" : "working_tree"),
  );
  const [checkpoints, setCheckpoints] = useState<CheckpointItem[]>([]);
  const [fromRef, setFromRef] = useState<string>("HEAD");
  const [toRef, setToRef] = useState<string>("");
  const [rawDiff, setRawDiff] = useState<string>("");
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffRefreshing, setDiffRefreshing] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [rollingBack, setRollingBack] = useState(false);
  const diffReqSeqRef = useRef(0);
  const loadedDiffTargetRef = useRef<string>("");
  const fromRefRef = useRef(fromRef);
  fromRefRef.current = fromRef;
  const toRefRef = useRef(toRef);
  toRefRef.current = toRef;
  const prevInitialDiffRangeRef = useRef(initialDiffRange);

  // Child session state
  const [childEvents, setChildEvents] = useState<DurableEventRecord[]>([]);
  const [childLoading, setChildLoading] = useState(false);

  // Info tab knowledge preview
  const [soulPreview, setSoulPreview] = useState<string>("");
  const [invariantsPreview, setInvariantsPreview] = useState<string>("");

  const effectiveNodeId = session?.nodeId ?? project?.nodeId ?? node?.id ?? null;
  const effectiveWorktreePath = initialWorktreePath || session?.worktreePath || project?.repoPath || null;
  const effectiveBaseRef = project?.defaultBranch || "HEAD";
  const hasSessionCheckpointsSupport = Boolean(session && session.worktreePath && !initialWorktreePath);

  // Sync mode when caller opens Diff with explicit mode or explicit checkpoint range
  useEffect(() => {
    if (initialDiffMode) {
      setDiffMode(initialDiffMode);
    } else if (initialDiffRange?.toRef) {
      setDiffMode("checkpoint");
    } else if (!hasSessionCheckpointsSupport) {
      setDiffMode("working_tree");
    }
  }, [initialDiffMode, initialDiffRange?.toRef, hasSessionCheckpointsSupport]);

  // Clear stale diff & checkpoints immediately whenever active session or worktree changes (P1-12)
  useEffect(() => {
    loadedDiffTargetRef.current = "";
    setRawDiff("");
    setCheckpoints([]);
    setDiffError(null);
    setFromRef("HEAD");
    setToRef("");
  }, [session?.id, effectiveWorktreePath]);

  const loadCheckpointDiff = useCallback(
    async (
      sessionId: string,
      from: string,
      to: string,
      worktreePath?: string | null,
      opts?: { silent?: boolean },
    ) => {
      if (!from || !to) return;
      const silent = Boolean(opts?.silent);
      const seq = ++diffReqSeqRef.current;
      if (silent) {
        setDiffRefreshing(true);
      } else {
        setDiffLoading(true);
      }
      setDiffError(null);
      try {
        const wtParam = worktreePath ? `&worktreePath=${encodeURIComponent(worktreePath)}` : "";
        const res = await hubFetch<{ diff: string }>(
          hubUrl,
          `/api/v1/sessions/${encodeURIComponent(sessionId)}/diff?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}${wtParam}`,
        );
        if (seq !== diffReqSeqRef.current) return;
        const nextDiff = res.diff ?? "";
        setRawDiff((prev) => (prev === nextDiff ? prev : nextDiff));
      } catch (err) {
        if (seq !== diffReqSeqRef.current) return;
        if (!silent) {
          setRawDiff("");
        }
        setDiffError(err instanceof Error ? err.message : "读取 Diff 失败");
      } finally {
        if (seq === diffReqSeqRef.current) {
          setDiffLoading(false);
          setDiffRefreshing(false);
        }
      }
    },
    [hubUrl],
  );

  const loadLiveWorktreeDiff = useCallback(
    async (
      targetNodeId: string,
      worktreePath: string,
      mode: "working_tree" | "staged" | "vs_base",
      baseRef?: string,
      opts?: { silent?: boolean },
    ) => {
      const silent = Boolean(opts?.silent);
      const seq = ++diffReqSeqRef.current;
      if (silent) {
        setDiffRefreshing(true);
      } else {
        setDiffLoading(true);
      }
      setDiffError(null);
      try {
        const qs = new URLSearchParams({ worktreePath, mode });
        if (mode === "vs_base" && baseRef) {
          qs.set("base", baseRef);
        }
        const res = await hubFetch<WorktreeLiveDiffResponse>(
          hubUrl,
          `/api/v1/nodes/${encodeURIComponent(targetNodeId)}/worktrees/live-diff?${qs.toString()}`,
        );
        if (seq !== diffReqSeqRef.current) return;
        const nextDiff = res.diff ?? "";
        setRawDiff((prev) => (prev === nextDiff ? prev : nextDiff));
      } catch (err) {
        if (seq !== diffReqSeqRef.current) return;
        if (!silent) {
          setRawDiff("");
        }
        setDiffError(err instanceof Error ? err.message : "读取工作区实时 Diff 失败");
      } finally {
        if (seq === diffReqSeqRef.current) {
          setDiffLoading(false);
          setDiffRefreshing(false);
        }
      }
    },
    [hubUrl],
  );

  // Auto-load & silent background refresh ONLY when active session/worktree/mode/turnCount/checkpoint changes
  // (NEVER subscribes to global eventTick so activity on other bots/sessions cannot flicker this Diff drawer)
  useEffect(() => {
    if (tab !== "diff") return;
    if (!effectiveWorktreePath || !effectiveNodeId) {
      loadedDiffTargetRef.current = "";
      setRawDiff("");
      setCheckpoints([]);
      setDiffError(null);
      return;
    }

    let cancelled = false;
    const targetKey = `${session?.id ?? ""}|${effectiveNodeId}|${effectiveWorktreePath}|${diffMode}`;
    const silent = loadedDiffTargetRef.current === targetKey;
    loadedDiffTargetRef.current = targetKey;

    if (diffMode !== "checkpoint") {
      void loadLiveWorktreeDiff(effectiveNodeId, effectiveWorktreePath, diffMode, effectiveBaseRef, {
        silent,
      });
      // Still fetch checkpoints in background if we're in a session so user sees count
      if (hasSessionCheckpointsSupport && session) {
        void hubFetch<{ checkpoints: CheckpointItem[] }>(
          hubUrl,
          `/api/v1/sessions/${encodeURIComponent(session.id)}/checkpoints`,
        )
          .then((res) => {
            if (!cancelled) {
              setCheckpoints((res.checkpoints ?? []).filter((c) => Boolean(c.refName)));
            }
          })
          .catch(() => undefined);
      }
      return () => {
        cancelled = true;
      };
    }

    if (!session) {
      setDiffMode("working_tree");
      return;
    }

    const initialRangeChanged = prevInitialDiffRangeRef.current !== initialDiffRange;
    prevInitialDiffRangeRef.current = initialDiffRange;

    void hubFetch<{ checkpoints: CheckpointItem[] }>(
      hubUrl,
      `/api/v1/sessions/${encodeURIComponent(session.id)}/checkpoints`,
    )
      .then((res) => {
        if (cancelled) return;
        const list = (res.checkpoints ?? []).filter((c) => Boolean(c.refName));
        setCheckpoints(list);
        const { fromRef: targetFrom, toRef: targetTo } = resolveCheckpointDiffRefs({
          checkpoints: list,
          silent,
          currentFromRef: fromRefRef.current,
          currentToRef: toRefRef.current,
          initialDiffRange,
          initialRangeChanged,
        });
        setFromRef((prev) => (prev === targetFrom ? prev : targetFrom));
        setToRef((prev) => (prev === targetTo ? prev : targetTo));
        if (targetFrom && targetTo && session.worktreePath) {
          void loadCheckpointDiff(session.id, targetFrom, targetTo, session.worktreePath, { silent });
        } else {
          setRawDiff("");
        }
      })
      .catch((err) => {
        if (!cancelled) {
          if (!silent) setRawDiff("");
          setDiffError(err instanceof Error ? err.message : "读取 Checkpoint 列表失败");
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    tab,
    diffMode,
    session?.id,
    session?.worktreePath,
    session?.turnCount,
    sessionCheckpointTick,
    effectiveNodeId,
    effectiveWorktreePath,
    effectiveBaseRef,
    hasSessionCheckpointsSupport,
    hubUrl,
    initialDiffRange,
    loadCheckpointDiff,
    loadLiveWorktreeDiff,
  ]);

  // Load child session events (also refreshed on eventTick)
  const effectiveChildId = activeChildSessionId || childSessions[0]?.id || null;
  useEffect(() => {
    if (tab !== "child" || !effectiveChildId) {
      setChildEvents([]);
      return;
    }
    let cancelled = false;
    setChildLoading((prev) => prev || childEvents.length === 0);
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
  }, [tab, effectiveChildId, hubUrl, eventTick]);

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
    if (!session || !toRef || toRef === "WORKING_TREE") return;
    const isHead = toRef === "HEAD";
    const cp = checkpoints.find((c) => c.refName === toRef);
    const turnIdx = isHead ? 0 : cp?.turnIndex ?? initialDiffRange?.turnIndex ?? session.turnCount;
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
      toast.success(turnIdx === 0 ? "工作区已回滚到初始 HEAD 基线" : `工作区已回滚到第 ${turnIdx} 轮快照`);
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "回滚失败");
    } finally {
      setRollingBack(false);
    }
  }

  function handleManualRefreshDiff() {
    if (!effectiveWorktreePath || !effectiveNodeId) return;
    const silent = loadedDiffTargetRef.current !== "";
    if (diffMode === "checkpoint") {
      if (session && fromRef && toRef) {
        void loadCheckpointDiff(session.id, fromRef, toRef, session.worktreePath, { silent });
      }
    } else {
      void loadLiveWorktreeDiff(effectiveNodeId, effectiveWorktreePath, diffMode, effectiveBaseRef, {
        silent,
      });
    }
  }

  const activeChild = childSessions.find((c) => c.id === effectiveChildId) ?? null;
  const childTurns = buildConversationTimeline(childEvents);
  const botById = new Map(bots.map((b) => [b.id, b]));
  const effectiveTerminalNodeId = node?.id ?? session?.nodeId ?? project?.nodeId ?? bot?.defaultNodeId;
  const effectiveTerminalCwd = initialWorktreePath ?? session?.worktreePath ?? project?.repoPath ?? bot?.homeDir;

  const tabs: Array<{ id: InspectorTab; label: string; icon: typeof GitCompare; badge?: number }> = [
    { id: "diff", label: "Diff", icon: GitCompare },
    { id: "child", label: "委派", icon: Sparkles, badge: childSessions.length || undefined },
    { id: "terminal", label: "终端", icon: Terminal },
    { id: "info", label: "速览", icon: Info },
  ];

  const canRollbackCurrent =
    diffMode === "checkpoint" && Boolean(session && toRef && toRef !== "WORKING_TREE");
  const rollbackTargetTurnIndex =
    toRef === "HEAD"
      ? 0
      : checkpoints.find((c) => c.refName === toRef)?.turnIndex ?? initialDiffRange?.turnIndex ?? null;

  const emptyDiffMessage =
    diffMode === "working_tree"
      ? "工作区干净，暂无未提交改动。"
      : diffMode === "staged"
        ? "暂存区 (Staged) 暂无已暂存改动。"
        : diffMode === "vs_base"
          ? `当前分支相对 ${effectiveBaseRef} 暂无差异。`
          : "当前两个快照之间无文件变更。";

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
      {/* Unified 48px Inspector Tab Header (P1-01, FE-P0-6 drag region + macOS Overlay clearance) */}
      <div
        className="nous-topbar"
        data-tauri-drag-region=""
        style={{
          height: "var(--topbar-height, 48px)",
          minHeight: "var(--topbar-height, 48px)",
          paddingTop: 0,
          paddingBottom: 0,
          paddingRight: 10,
          paddingLeft: Math.max(10, topBarLeftInset),
          borderBottom: "1px solid var(--border-hairline)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          flexShrink: 0,
        }}
      >
        <div
          data-tauri-drag-region=""
          style={{ display: "flex", alignItems: "center", gap: 3, minWidth: 0, overflowX: "auto" }}
        >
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

        <div data-tauri-drag-region="" style={{ flex: "1 1 0px", minWidth: 8, alignSelf: "stretch" }} />

        <div style={{ display: "flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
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
            aria-label="收起右侧抽屉"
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
            {!effectiveWorktreePath || !effectiveNodeId ? (
              <div style={{ padding: 20, fontSize: 13, color: "var(--text-muted)", lineHeight: 1.7 }}>
                当前视图未关联 Git 工作目录。请打开一个绑定了项目的会话，或进入左侧 <strong>Projects 项目</strong> 选择任意 Worktree 查看实时 Diff 与时光机回滚。
              </div>
            ) : (
              <>
                {/* Mode selector & target path bar */}
                <div
                  style={{
                    padding: "8px 12px",
                    borderBottom: "1px solid var(--border-hairline)",
                    background: "var(--bg-sidebar)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                    flexShrink: 0,
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                      flexWrap: "wrap",
                    }}
                  >
                    <div className="nous-segmented" style={{ display: "inline-flex", flexWrap: "wrap", gap: 2 }}>
                      {(
                        [
                          { id: "working_tree", label: "工作区实时" },
                          { id: "staged", label: "已暂存" },
                          { id: "vs_base", label: `相对 ${effectiveBaseRef}` },
                          ...(hasSessionCheckpointsSupport
                            ? [{ id: "checkpoint" as const, label: `快照 (${checkpoints.length})` }]
                            : []),
                        ] as Array<{ id: InspectorDiffMode; label: string }>
                      ).map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          className="nous-segmented-item"
                          data-active={diffMode === m.id ? "true" : "false"}
                          style={{ fontSize: 11.5, padding: "3px 8px" }}
                          onClick={() => setDiffMode(m.id)}
                        >
                          {m.label}
                        </button>
                      ))}
                    </div>

                    <button
                      type="button"
                      className="ui-btn ui-btn-xs"
                      onClick={handleManualRefreshDiff}
                      title="刷新 Diff"
                    >
                      <RefreshCw size={12} className={diffLoading || diffRefreshing ? "animate-spin" : ""} />
                    </button>
                  </div>

                  {/* Worktree path breadcrumb (when inspecting project/custom worktree) */}
                  {(initialWorktreePath || !session) && (
                    <div
                      className="mono"
                      title={effectiveWorktreePath}
                      style={{
                        fontSize: 11,
                        color: "var(--text-muted)",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      目录：{effectiveWorktreePath}
                    </div>
                  )}

                  {/* Checkpoint range pickers when in checkpoint mode */}
                  {diffMode === "checkpoint" && session && (
                    <div
                      style={{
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
                          const nextFrom = e.target.value;
                          setFromRef(nextFrom);
                          if (toRef) void loadCheckpointDiff(session.id, nextFrom, toRef, session.worktreePath);
                        }}
                      >
                        <option value="HEAD">HEAD (初始基线)</option>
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
                          const nextTo = e.target.value;
                          setToRef(nextTo);
                          if (fromRef && nextTo) {
                            void loadCheckpointDiff(session.id, fromRef, nextTo, session.worktreePath);
                          }
                        }}
                      >
                        <option value="WORKING_TREE">工作区实时改动</option>
                        <option value="HEAD">HEAD (初始基线)</option>
                        {checkpoints.map((cp) => (
                          <option key={cp.refName} value={cp.refName}>
                            Turn {cp.turnIndex} ({cp.commitOid.slice(0, 7)})
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>

                <div style={{ flex: 1, minHeight: 0 }}>
                  <DiffViewerPanel
                    rawDiff={rawDiff}
                    theme={theme}
                    loading={diffLoading}
                    refreshing={diffRefreshing}
                    error={diffError}
                    emptyMessage={emptyDiffMessage}
                    targetTurnIndex={canRollbackCurrent ? rollbackTargetTurnIndex : null}
                    targetRefName={canRollbackCurrent ? toRef : null}
                    onRollback={canRollbackCurrent ? handleRollbackToRef : undefined}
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
                    flexShrink: 0,
                  }}
                >
                  <select
                    className="ui-select"
                    style={{ flex: 1, minWidth: 0, padding: "5px 8px", fontSize: 12 }}
                    value={effectiveChildId ?? ""}
                    onChange={(e) => onSelectChildSession(e.target.value)}
                  >
                    {childSessions.map((cs) => (
                      <option key={cs.id} value={cs.id}>
                        {botById.get(cs.botId)?.name ?? cs.botId} ·{" "}
                        {getSessionDisplayTitle(cs)} ({cs.status})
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
                  {childLoading ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      <div className="nous-skeleton" style={{ height: 34, width: "80%" }} />
                      <div className="nous-skeleton" style={{ height: 22, width: "60%" }} />
                      <div className="nous-skeleton" style={{ height: 64, width: "100%" }} />
                    </div>
                  ) : childTurns.length === 0 ? (
                    <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                      该子会话尚无持久化事件记录。
                    </div>
                  ) : (
                    childTurns.map((t) => {
                      const parsedUser = t.userEvent ? parseChannelMessage(t.userEvent.text) : null;
                      return (
                        <div
                          key={`${effectiveChildId}:${t.turnIndex}`}
                          style={{ display: "flex", flexDirection: "column", gap: 8 }}
                        >
                          {parsedUser && (
                            <div
                              style={{
                                padding: "8px 11px",
                                borderRadius: 9,
                                background: "var(--bg-subtle)",
                                fontSize: 12.5,
                                whiteSpace: "pre-wrap",
                                wordBreak: "break-word",
                              }}
                            >
                              {parsedUser.body}
                            </div>
                          )}
                          {t.thinkingText && (
                            <ChildThinkingCompact
                              text={t.thinkingText}
                              durationMs={t.thinkingDurationMs}
                            />
                          )}
                          <ChildTurnToolsCompact tools={t.tools} />
                          {t.assistantFinal && (
                            <MarkdownRenderer
                              content={t.assistantFinal.finalText}
                              eventId={`child_${t.assistantFinal.eventId}`}
                              theme={theme}
                            />
                          )}
                          {t.error && (
                            <div
                              style={{
                                padding: "7px 10px",
                                borderRadius: 8,
                                background: "var(--status-danger-bg)",
                                color: "var(--status-danger)",
                                fontSize: 12,
                              }}
                            >
                              <strong>{t.error.code}：</strong>
                              {t.error.message}
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </>
            )}
          </div>
        )}

        {tab === "terminal" && (
          <div style={{ flex: 1, minHeight: 0, overflow: "hidden", padding: 10 }}>
            <TerminalView
              hubUrl={hubUrl}
              nodes={nodes}
              initialNodeId={effectiveTerminalNodeId}
              defaultCwd={effectiveTerminalCwd}
              compact={true}
            />
          </div>
        )}

        {tab === "info" && (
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
                <div style={{ fontWeight: 600 }}>会话上下文</div>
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
                      />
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
