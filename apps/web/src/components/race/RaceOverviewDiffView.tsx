import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  Ban,
  Columns2,
  Crown,
  FileDiff,
  GitBranch,
  Loader2,
  RefreshCw,
} from "lucide-react";
import {
  eliminateRaceLane,
  fetchRaceDiffs,
  selectRaceWinner,
  type SessionRaceDiffsResponse,
  type SessionRaceRecord,
} from "../../lib/api.js";
import { sanitizeInternalIds } from "../conversation/SubagentSwimlanes.js";
import {
  formatRaceCompactTokens,
  formatRaceElapsed,
  getRaceLaneDisplayName,
  isRaceBlindHidden,
} from "./race-events.js";

export interface RaceOverviewDiffViewProps {
  hubUrl: string;
  race: SessionRaceRecord;
  onOpenLaneLive: (sessionId: string) => void;
  onRefreshRace: () => Promise<void>;
  onRefreshSessions: () => Promise<void>;
}

function MetricBar({
  label,
  valueText,
  pct,
  color = "var(--accent-primary)",
}: {
  label: string;
  valueText: string;
  pct: number;
  color?: string;
}) {
  const clamped = Math.max(4, Math.min(100, Math.round(pct)));
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          fontSize: 11,
          color: "var(--text-muted)",
        }}
      >
        <span>{label}</span>
        <span className="mono" style={{ color: "var(--text-primary)" }}>
          {valueText}
        </span>
      </div>
      <div
        style={{
          height: 5,
          borderRadius: 99,
          background: "var(--bg-subtle)",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            height: "100%",
            width: `${clamped}%`,
            background: color,
            borderRadius: 99,
          }}
        />
      </div>
    </div>
  );
}

export function RaceOverviewDiffView({
  hubUrl,
  race,
  onOpenLaneLive,
  onRefreshRace,
  onRefreshSessions,
}: RaceOverviewDiffViewProps) {
  const [diffs, setDiffs] = useState<SessionRaceDiffsResponse | null>(null);
  const [loadingDiffs, setLoadingDiffs] = useState(false);
  const [selectedFile, setSelectedFile] = useState<string>("__all__");
  const [busyAction, setBusyAction] = useState<string | null>(null);

  async function loadDiffs(signal?: AbortSignal) {
    setLoadingDiffs(true);
    try {
      const res = await fetchRaceDiffs(hubUrl, race.id, { signal });
      if (!signal?.aborted) setDiffs(res);
    } catch {
      // ignore transient error
    } finally {
      if (!signal?.aborted) setLoadingDiffs(false);
    }
  }

  useEffect(() => {
    const ctrl = new AbortController();
    void loadDiffs(ctrl.signal);
    return () => ctrl.abort();
  }, [hubUrl, race.id, race.updatedAt]);

  const maxMetrics = useMemo(() => {
    let maxMs = 1;
    let maxTok = 1;
    let maxFiles = 1;
    for (const lane of race.lanes) {
      maxMs = Math.max(maxMs, lane.elapsedMs ?? 0);
      maxTok = Math.max(maxTok, (lane.totalInputTokens ?? 0) + (lane.totalOutputTokens ?? 0));
      const diffLane = diffs?.lanes.find((d) => d.laneId === lane.laneId);
      maxFiles = Math.max(maxFiles, diffLane?.filesChanged ?? lane.filesChanged ?? 0);
    }
    return { maxMs, maxTok, maxFiles };
  }, [race.lanes, diffs]);

  const allChangedFiles = useMemo(() => {
    const fileMap = new Map<string, { path: string; lanesCount: number }>();
    for (const laneDiff of diffs?.lanes ?? []) {
      for (const f of laneDiff.files) {
        const prev = fileMap.get(f.path);
        fileMap.set(f.path, {
          path: f.path,
          lanesCount: (prev?.lanesCount ?? 0) + 1,
        });
      }
    }
    return [...fileMap.values()].sort((a, b) => b.lanesCount - a.lanesCount || a.path.localeCompare(b.path));
  }, [diffs]);

  async function handleQuickWinner(laneId: string) {
    setBusyAction(`win:${laneId}`);
    try {
      await selectRaceWinner(hubUrl, race.id, {
        laneId,
        archiveLosers: true,
        cleanupLoserWorktrees: true,
        revealBlind: true,
      });
      toast.success("已选定胜出方案并清理落选 Worktree");
      await onRefreshRace();
      await onRefreshSessions();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "选定胜者失败");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleQuickEliminate(laneId: string) {
    setBusyAction(`elim:${laneId}`);
    try {
      await eliminateRaceLane(hubUrl, race.id, laneId, { reason: "eliminated_from_overview" });
      toast.success("已淘汰该赛道");
      await onRefreshRace();
      await onRefreshSessions();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "淘汰赛道失败");
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <div
      data-testid="race-overview-diff-view"
      style={{
        flex: 1,
        minHeight: 0,
        overflowY: "auto",
        padding: "14px 16px 24px",
        display: "flex",
        flexDirection: "column",
        gap: 16,
      }}
    >
      {/* Section 1: Side-by-Side Overview Matrix */}
      <div>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            marginBottom: 10,
          }}
        >
          <span style={{ fontSize: 13.5, fontWeight: 650 }}>赛道对比总览矩阵</span>
          <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
            横向对比耗时、Token、缓存命中率、错误数与代码改动量
          </span>
        </div>

        <div
          data-testid="race-overview-matrix"
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
            gap: 12,
          }}
        >
          {race.lanes.map((lane) => {
            const displayName = getRaceLaneDisplayName(race, lane);
            const isWinner = lane.status === "winner" || race.winnerLaneId === lane.laneId;
            const isEliminated = lane.status === "eliminated";
            const totalTok = (lane.totalInputTokens ?? 0) + (lane.totalOutputTokens ?? 0);
            const cachePct =
              (lane.totalInputTokens ?? 0) > 0
                ? Math.round(((lane.totalCachedTokens ?? 0) / (lane.totalInputTokens ?? 1)) * 100)
                : 0;
            const laneDiff = diffs?.lanes.find((d) => d.laneId === lane.laneId);
            const filesCount = laneDiff?.filesChanged ?? lane.filesChanged ?? 0;
            const addCount = laneDiff?.additions ?? lane.additions ?? 0;
            const delCount = laneDiff?.deletions ?? lane.deletions ?? 0;
            const preview = sanitizeInternalIds(
              lane.finalResponsePreview ?? lane.latestStepPreview ?? "暂无回复摘要",
            );

            return (
              <div
                key={lane.laneId}
                data-testid={`race-overview-card-${lane.laneId}`}
                style={{
                  borderRadius: "var(--radius-md)",
                  border: isWinner
                    ? "1.5px solid var(--status-ok)"
                    : "1px solid var(--border-hairline)",
                  background: "var(--bg-surface)",
                  padding: 12,
                  display: "flex",
                  flexDirection: "column",
                  gap: 10,
                  opacity: isEliminated ? 0.6 : 1,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                    {isWinner && <Crown size={14} color="var(--status-ok)" />}
                    <span
                      style={{
                        fontSize: 13,
                        fontWeight: 650,
                        textDecoration: isEliminated ? "line-through" : "none",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {displayName}
                    </span>
                  </div>
                  <span className="ui-badge" style={{ fontSize: 10 }}>
                    {isWinner
                      ? "胜出"
                      : isEliminated
                        ? "已淘汰"
                        : lane.sessionStatus ?? lane.status}
                  </span>
                </div>

                {!isRaceBlindHidden(race) && lane.branchName && (
                  <div
                    className="mono"
                    style={{
                      fontSize: 11,
                      color: "var(--text-muted)",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 4,
                    }}
                  >
                    <GitBranch size={11} />
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {lane.branchName}
                    </span>
                  </div>
                )}

                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <MetricBar
                    label="耗时"
                    valueText={formatRaceElapsed(lane.elapsedMs)}
                    pct={((lane.elapsedMs ?? 0) / maxMetrics.maxMs) * 100}
                  />
                  <MetricBar
                    label="总 Token"
                    valueText={`${formatRaceCompactTokens(totalTok)} · 缓存 ${cachePct}%`}
                    pct={(totalTok / maxMetrics.maxTok) * 100}
                    color="#7c3aed"
                  />
                  <MetricBar
                    label="代码改动"
                    valueText={`${filesCount} 文件 (+${addCount}/-${delCount})`}
                    pct={(filesCount / maxMetrics.maxFiles) * 100}
                    color="var(--status-ok)"
                  />
                  {(lane.errorCount ?? 0) > 0 && (
                    <div
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 4,
                        fontSize: 11,
                        color: "var(--status-danger)",
                      }}
                    >
                      <AlertTriangle size={11} />
                      <span>错误 {lane.errorCount} 次</span>
                    </div>
                  )}
                </div>

                <div
                  style={{
                    fontSize: 12,
                    color: "var(--text-secondary)",
                    background: "var(--bg-subtle)",
                    borderRadius: "var(--radius-sm)",
                    padding: "8px 9px",
                    maxHeight: 110,
                    overflowY: "auto",
                    whiteSpace: "pre-wrap",
                    lineHeight: 1.45,
                  }}
                >
                  {preview}
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: "auto" }}>
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    onClick={() => onOpenLaneLive(lane.sessionId)}
                  >
                    <Columns2 size={11} />
                    <span>实时对话</span>
                  </button>
                  {!isEliminated && !isWinner && (
                    <>
                      <button
                        type="button"
                        className="ui-btn ui-btn-primary ui-btn-xs"
                        disabled={busyAction !== null}
                        onClick={() => void handleQuickWinner(lane.laneId)}
                      >
                        <Crown size={11} />
                        <span>选为胜者</span>
                      </button>
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-xs"
                        style={{ color: "var(--status-danger)", marginLeft: "auto" }}
                        disabled={busyAction !== null}
                        onClick={() => void handleQuickEliminate(lane.laneId)}
                      >
                        <Ban size={11} />
                        <span>淘汰</span>
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Section 2: File-Grouped Cross-Lane Diff Compare */}
      <div
        data-testid="race-diff-compare"
        style={{
          borderRadius: "var(--radius-md)",
          border: "1px solid var(--border-hairline)",
          background: "var(--bg-surface)",
          padding: 12,
          display: "flex",
          flexDirection: "column",
          gap: 10,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <FileDiff size={14} color="var(--accent-primary)" />
            <span style={{ fontSize: 13.5, fontWeight: 650 }}>跨赛道代码 Diff 对比</span>
            {diffs?.baseRef && (
              <span className="ui-badge mono" style={{ fontSize: 10.5 }}>
                base: {diffs.baseRef}
              </span>
            )}
          </div>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            disabled={loadingDiffs}
            onClick={() => void loadDiffs()}
          >
            {loadingDiffs ? <Loader2 size={11} className="animate-spin" /> : <RefreshCw size={11} />}
            <span>刷新 Diff</span>
          </button>
        </div>

        {/* File Filter Pills */}
        {allChangedFiles.length > 0 && (
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <button
              type="button"
              className={`ui-btn ui-btn-xs ${selectedFile === "__all__" ? "ui-btn-primary" : "ui-btn-ghost"}`}
              onClick={() => setSelectedFile("__all__")}
            >
              全部改动文件 ({allChangedFiles.length})
            </button>
            {allChangedFiles.map((f) => (
              <button
                key={f.path}
                type="button"
                className={`ui-btn ui-btn-xs mono ${selectedFile === f.path ? "ui-btn-primary" : "ui-btn-ghost"}`}
                onClick={() => setSelectedFile(f.path)}
              >
                {f.path} ({f.lanesCount})
              </button>
            ))}
          </div>
        )}

        {/* Per-Lane Diff Columns */}
        {loadingDiffs && !diffs ? (
          <div style={{ padding: 20, textAlign: "center", color: "var(--text-muted)", fontSize: 12 }}>
            正在聚合各隔离 Worktree 实时 Diff...
          </div>
        ) : (
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))",
              gap: 10,
            }}
          >
            {(diffs?.lanes ?? []).map((laneDiff) => {
              const matchedLane = race.lanes.find((l) => l.laneId === laneDiff.laneId);
              const displayName = matchedLane
                ? getRaceLaneDisplayName(race, matchedLane)
                : laneDiff.label;
              const filteredDiffText =
                selectedFile === "__all__"
                  ? laneDiff.diff
                  : laneDiff.files.find((f) => f.path === selectedFile)?.diff ?? "";

              return (
                <div
                  key={laneDiff.laneId}
                  data-testid={`race-diff-lane-${laneDiff.laneId}`}
                  style={{
                    borderRadius: "var(--radius-sm)",
                    border: "1px solid var(--border-hairline)",
                    background: "var(--bg-subtle)",
                    display: "flex",
                    flexDirection: "column",
                    overflow: "hidden",
                  }}
                >
                  <div
                    style={{
                      padding: "6px 9px",
                      borderBottom: "1px solid var(--border-hairline)",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      fontSize: 12,
                      fontWeight: 600,
                      background: "var(--bg-surface)",
                    }}
                  >
                    <span>{displayName}</span>
                    <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                      {laneDiff.filesChanged}f ·{" "}
                      <span style={{ color: "var(--status-ok)" }}>+{laneDiff.additions}</span>{" "}
                      <span style={{ color: "var(--status-danger)" }}>-{laneDiff.deletions}</span>
                    </span>
                  </div>
                  {laneDiff.error ? (
                    <div style={{ padding: 10, fontSize: 11.5, color: "var(--status-warn)" }}>
                      {laneDiff.error}
                    </div>
                  ) : !filteredDiffText.trim() ? (
                    <div style={{ padding: 10, fontSize: 11.5, color: "var(--text-faint)" }}>
                      {laneDiff.worktreePath
                        ? "当前筛选范围内无改动"
                        : "未绑定独立代码 Worktree"}
                    </div>
                  ) : (
                    <pre
                      className="mono"
                      data-testid={`race-diff-code-${laneDiff.laneId}`}
                      style={{
                        margin: 0,
                        padding: "6px 0",
                        fontSize: 11,
                        lineHeight: 1.5,
                        maxHeight: 300,
                        overflow: "auto",
                        whiteSpace: "pre",
                      }}
                    >
                      {filteredDiffText.split("\n").map((line, lineIdx) => {
                        const isFileHeader =
                          line.startsWith("diff --git ") ||
                          line.startsWith("index ") ||
                          line.startsWith("--- ") ||
                          line.startsWith("+++ ");
                        const isHunk = line.startsWith("@@");
                        const isAdd = !isFileHeader && line.startsWith("+");
                        const isDel = !isFileHeader && line.startsWith("-");
                        const kind = isFileHeader
                          ? "header"
                          : isHunk
                            ? "hunk"
                            : isAdd
                              ? "add"
                              : isDel
                                ? "del"
                                : "ctx";
                        return (
                          <div
                            key={lineIdx}
                            data-diff-line-kind={kind}
                            style={{
                              padding: "0 10px",
                              minHeight: "1.5em",
                              ...(kind === "header"
                                ? {
                                    fontWeight: 650,
                                    color: "var(--text-primary)",
                                    background: "var(--bg-surface)",
                                    borderTop:
                                      line.startsWith("diff --git ") && lineIdx > 0
                                        ? "1px solid var(--border-hairline)"
                                        : undefined,
                                  }
                                : kind === "hunk"
                                  ? {
                                      color: "var(--accent-info)",
                                      background:
                                        "color-mix(in srgb, var(--accent-info) 10%, transparent)",
                                    }
                                  : kind === "add"
                                    ? {
                                        color: "var(--hljs-addition-fg)",
                                        background: "var(--hljs-addition-bg)",
                                      }
                                    : kind === "del"
                                      ? {
                                          color: "var(--hljs-deletion-fg)",
                                          background: "var(--hljs-deletion-bg)",
                                        }
                                      : {
                                          color: "var(--text-secondary)",
                                        }),
                            }}
                          >
                            {line || " "}
                          </div>
                        );
                      })}
                    </pre>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
