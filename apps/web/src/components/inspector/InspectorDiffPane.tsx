import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { RefreshCw } from "lucide-react";
import {
  hubFetch,
  type SessionSummary,
  type WorktreeLiveDiffResponse,
} from "../../lib/api.js";
import { resolveCheckpointDiffRefs } from "../../lib/chat-stream.js";
import type { DiffReviewDispatchMode } from "../../lib/diff-review.js";
import { isSessionTurnActive } from "../../lib/rollback-ux.js";
import { DiffViewerPanel } from "../DiffViewerPanel.js";
import type { CheckpointItem, InspectorDiffMode } from "./helpers.js";

export interface InspectorDiffPaneProps {
  active: boolean;
  hubUrl: string;
  theme: "light" | "dark";
  session: SessionSummary | null;
  effectiveNodeId: string | null;
  effectiveWorktreePath: string | null;
  effectiveBaseRef: string;
  initialDiffRange?: { fromRef?: string; toRef?: string; turnIndex?: number } | null;
  initialWorktreePath?: string | null;
  initialDiffMode?: InspectorDiffMode;
  sessionCheckpointTick: number;
  onSendReviewComments?: (payload: {
    markdown: string;
    commentCount: number;
    mode: DiffReviewDispatchMode;
  }) => Promise<boolean>;
  onRefresh: () => void;
}

export function InspectorDiffPane({
  active,
  hubUrl,
  theme,
  session,
  effectiveNodeId,
  effectiveWorktreePath,
  effectiveBaseRef,
  initialDiffRange,
  initialWorktreePath = null,
  initialDiffMode,
  sessionCheckpointTick,
  onSendReviewComments,
  onRefresh,
}: InspectorDiffPaneProps) {
  const hasSessionCheckpointsSupport = Boolean(session && session.worktreePath && !initialWorktreePath);
  const [diffMode, setDiffMode] = useState<InspectorDiffMode>(() => {
    if (initialDiffMode && (hasSessionCheckpointsSupport || initialDiffMode !== "checkpoint")) {
      return initialDiffMode;
    }
    if (initialDiffRange?.toRef && hasSessionCheckpointsSupport) {
      return "checkpoint";
    }
    return "working_tree";
  });
  const [checkpoints, setCheckpoints] = useState<CheckpointItem[]>([]);
  const [fromRef, setFromRef] = useState<string>("HEAD");
  const [toRef, setToRef] = useState<string>("");
  const [rawDiff, setRawDiff] = useState<string>("");
  const [liveDiffMergeBaseOid, setLiveDiffMergeBaseOid] = useState<string | null>(null);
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

  // Sync diff mode cleanly when caller updates initialDiffMode / initialDiffRange / initialWorktreePath
  useEffect(() => {
    if (!hasSessionCheckpointsSupport) {
      if (initialDiffMode && initialDiffMode !== "checkpoint") {
        setDiffMode(initialDiffMode);
      } else {
        setDiffMode((prev) => (prev === "checkpoint" ? "working_tree" : prev));
      }
      return;
    }
    if (initialDiffMode) {
      setDiffMode(initialDiffMode);
    } else if (initialDiffRange?.toRef) {
      setDiffMode("checkpoint");
    }
  }, [initialDiffMode, initialDiffRange?.toRef, hasSessionCheckpointsSupport]);

  // Clear stale diff, mergeBaseOid, & checkpoints immediately whenever active session or worktree changes
  useEffect(() => {
    loadedDiffTargetRef.current = "";
    setRawDiff("");
    setLiveDiffMergeBaseOid(null);
    setCheckpoints([]);
    setDiffError(null);
    setFromRef("HEAD");
    setToRef("");
  }, [session?.id, effectiveWorktreePath]);

  // Clear cached mergeBaseOid when leaving vs_base mode
  useEffect(() => {
    if (diffMode !== "vs_base") {
      setLiveDiffMergeBaseOid(null);
    }
  }, [diffMode]);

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
      setLiveDiffMergeBaseOid(null);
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
        setLiveDiffMergeBaseOid(mode === "vs_base" ? (res.mergeBaseOid ?? null) : null);
      } catch (err) {
        if (seq !== diffReqSeqRef.current) return;
        if (!silent) {
          setRawDiff("");
          setLiveDiffMergeBaseOid(null);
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
    if (!active) return;
    if (!effectiveWorktreePath || !effectiveNodeId) {
      loadedDiffTargetRef.current = "";
      setRawDiff("");
      setLiveDiffMergeBaseOid(null);
      setCheckpoints([]);
      setDiffError(null);
      return;
    }

    let cancelled = false;
    const effectiveMode: InspectorDiffMode =
      diffMode === "checkpoint" && !hasSessionCheckpointsSupport ? "working_tree" : diffMode;
    const targetKey = `${session?.id ?? ""}|${effectiveNodeId}|${effectiveWorktreePath}|${effectiveMode}`;
    const silent = loadedDiffTargetRef.current === targetKey;
    loadedDiffTargetRef.current = targetKey;

    if (effectiveMode !== "checkpoint") {
      void loadLiveWorktreeDiff(effectiveNodeId, effectiveWorktreePath, effectiveMode, effectiveBaseRef, {
        silent,
      });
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
    active,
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
    if (diffMode === "checkpoint" && hasSessionCheckpointsSupport) {
      if (session && fromRef && toRef) {
        void loadCheckpointDiff(session.id, fromRef, toRef, session.worktreePath, { silent });
      }
    } else {
      const liveMode = diffMode === "checkpoint" ? "working_tree" : diffMode;
      void loadLiveWorktreeDiff(effectiveNodeId, effectiveWorktreePath, liveMode, effectiveBaseRef, {
        silent,
      });
    }
  }

  if (!active) return null;

  const canRollbackCurrent =
    diffMode === "checkpoint" &&
    hasSessionCheckpointsSupport &&
    Boolean(session && toRef && toRef !== "WORKING_TREE");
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

  const reviewSessionId =
    session && session.status !== "closed" && !session.rolledOverTo ? session.id : null;
  const reviewSessionRunning = Boolean(reviewSessionId && session && isSessionTurnActive(session.status));
  const reviewContextLabel =
    diffMode === "working_tree"
      ? "工作区实时"
      : diffMode === "staged"
        ? "已暂存 (Staged)"
        : diffMode === "vs_base"
          ? `相对 ${effectiveBaseRef}`
          : fromRef && toRef
            ? `快照 ${fromRef} → ${toRef}`
            : "快照对比";

  return (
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
            {diffMode === "checkpoint" && hasSessionCheckpointsSupport && session && (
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
                  style={{ width: "auto", flex: 1, minWidth: 110, padding: "4px 26px 4px 7px", fontSize: 11.5 }}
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
                  style={{ width: "auto", flex: 1, minWidth: 110, padding: "4px 26px 4px 7px", fontSize: 11.5 }}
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
              mergeBaseOid={diffMode === "vs_base" ? liveDiffMergeBaseOid : null}
              targetTurnIndex={canRollbackCurrent ? rollbackTargetTurnIndex : null}
              targetRefName={canRollbackCurrent ? toRef : null}
              onRollback={canRollbackCurrent ? handleRollbackToRef : undefined}
              rollingBack={rollingBack}
              reviewSessionId={reviewSessionId}
              reviewHubUrl={hubUrl}
              reviewSessionRunning={reviewSessionRunning}
              reviewContextLabel={reviewContextLabel}
              reviewBranchName={session?.branchName ?? null}
              onSendReviewComments={reviewSessionId ? onSendReviewComments : undefined}
            />
          </div>
        </>
      )}
    </div>
  );
}
