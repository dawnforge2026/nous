import {
  AlertTriangle,
  CheckCircle2,
  Columns2,
  Crown,
  EyeOff,
  FileDiff,
  GitBranch,
  Loader2,
  ShieldCheck,
  Swords,
  XCircle,
} from "lucide-react";
import type { SessionRaceRecord } from "../../lib/api.js";
import { sanitizeInternalIds } from "../conversation/SubagentSwimlanes.js";
import {
  dispatchOpenRaceArena,
  formatRaceCompactTokens,
  formatRaceElapsed,
  getRaceLaneDisplayName,
  isRaceBlindHidden,
  stripLegacyRaceTitlePrefix,
} from "./race-events.js";

export interface RaceSwimlaneCardProps {
  race: SessionRaceRecord;
  onOpenSession?: (sessionId: string) => void;
  onOpenArena?: (opts: {
    raceId: string;
    primarySessionId: string;
    splitSessionId?: string | null;
    viewMode?: "live" | "overview";
  }) => void;
}

function getLaneDotColor(status: string, sessionStatus?: string): string {
  if (status === "winner") return "var(--status-ok)";
  if (status === "eliminated") return "var(--text-faint)";
  if (status === "failed") return "var(--status-danger)";
  if (sessionStatus === "awaiting_approval") return "var(--status-warn)";
  if (sessionStatus === "running" || sessionStatus === "checkpointing") return "var(--accent-primary)";
  return "var(--status-ok)";
}

export function RaceSwimlaneCard({ race, onOpenSession, onOpenArena }: RaceSwimlaneCardProps) {
  const blindHidden = isRaceBlindHidden(race);
  const completedCount = race.lanes.filter(
    (l) =>
      l.status === "winner" ||
      l.status === "eliminated" ||
      l.status === "failed" ||
      (l.sessionStatus !== "running" &&
        l.sessionStatus !== "awaiting_approval" &&
        l.sessionStatus !== "checkpointing"),
  ).length;
  const totalApprovals = race.lanes.reduce((acc, l) => acc + (l.pendingApprovalsCount ?? 0), 0);
  const activeLanes = race.lanes.filter((l) => l.status !== "eliminated");
  const primaryLane =
    race.lanes.find((l) => l.laneId === race.winnerLaneId) ?? activeLanes[0] ?? race.lanes[0];
  const secondaryLane =
    activeLanes.find((l) => l.laneId !== primaryLane?.laneId) ??
    race.lanes.find((l) => l.laneId !== primaryLane?.laneId) ??
    null;

  const openArena = (viewMode: "live" | "overview") => {
    if (!primaryLane) return;
    if (onOpenArena) {
      onOpenArena({
        raceId: race.id,
        primarySessionId: primaryLane.sessionId,
        splitSessionId: secondaryLane?.sessionId ?? null,
        viewMode,
      });
    } else {
      dispatchOpenRaceArena({
        raceId: race.id,
        primarySessionId: primaryLane.sessionId,
        splitSessionId: secondaryLane?.sessionId ?? null,
        viewMode,
      });
      if (onOpenSession) {
        onOpenSession(primaryLane.sessionId);
      }
    }
  };

  const cleanTitle = sanitizeInternalIds(stripLegacyRaceTitlePrefix(race.title)) || "多路赛马";

  return (
    <div
      data-testid={`race-swimlane-card-${race.id}`}
      data-race-status={race.status}
      style={{
        borderRadius: "var(--radius-md)",
        border: "1px solid color-mix(in srgb, var(--accent-primary) 26%, var(--border-hairline))",
        background: "color-mix(in srgb, var(--accent-primary) 3%, var(--bg-surface))",
        padding: "10px 12px",
        display: "flex",
        flexDirection: "column",
        gap: 8,
      }}
    >
      {/* Card Header */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 }}>
          <Swords size={14} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
          <span
            style={{
              fontSize: 13,
              fontWeight: 650,
              color: "var(--text-primary)",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {cleanTitle}
          </span>
          <span className="ui-badge" style={{ fontSize: 10.5 }}>
            {race.lanes.length} 赛道 · {completedCount}/{race.lanes.length}
          </span>
          <span
            className="ui-badge"
            style={{
              fontSize: 10,
              display: "inline-flex",
              alignItems: "center",
              gap: 3,
              color:
                race.isolationMode === "shared_readonly"
                  ? "var(--status-warn)"
                  : "var(--status-ok)",
            }}
          >
            <ShieldCheck size={10} />
            <span>
              {race.isolationMode === "shared_readonly" ? "只读 L0" : "Worktree 隔离"}
            </span>
          </span>
          {blindHidden && (
            <span
              className="ui-badge"
              style={{ fontSize: 10, display: "inline-flex", alignItems: "center", gap: 3 }}
            >
              <EyeOff size={10} />
              <span>盲测中</span>
            </span>
          )}
          {totalApprovals > 0 && (
            <span
              data-testid="race-card-approval-badge"
              className="ui-badge"
              style={{
                fontSize: 10,
                background: "color-mix(in srgb, var(--status-warn) 16%, transparent)",
                color: "var(--status-warn)",
                display: "inline-flex",
                alignItems: "center",
                gap: 3,
              }}
            >
              <AlertTriangle size={10} />
              <span>{totalApprovals} 待审批</span>
            </span>
          )}
        </div>

        <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            data-testid={`race-card-open-diffs-${race.id}`}
            onClick={() => openArena("overview")}
          >
            <FileDiff size={11} />
            <span>Diff 与总览</span>
          </button>
          <button
            type="button"
            className="ui-btn ui-btn-primary ui-btn-xs"
            data-testid={`race-card-open-arena-${race.id}`}
            onClick={() => openArena("live")}
          >
            <Columns2 size={11} />
            <span>{race.winnerLaneId ? "查看结果" : "进入竞技场 / 选胜者"}</span>
          </button>
        </div>
      </div>

      {/* Compact Per-Lane Rows */}
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        {race.lanes.map((lane) => {
          const displayName = sanitizeInternalIds(getRaceLaneDisplayName(race, lane)) || lane.blindAlias;
          const isRunning =
            lane.status === "active" &&
            (lane.sessionStatus === "running" || lane.sessionStatus === "checkpointing");
          const isEliminated = lane.status === "eliminated";
          const isWinner = lane.status === "winner" || race.winnerLaneId === lane.laneId;
          const totalTokens = (lane.totalInputTokens ?? 0) + (lane.totalOutputTokens ?? 0);
          const preview = sanitizeInternalIds(
            lane.latestStepPreview ?? lane.finalResponsePreview ?? "",
          );

          return (
            <button
              key={lane.laneId}
              type="button"
              data-testid={`race-card-lane-${lane.laneId}`}
              disabled={!onOpenSession}
              onClick={() => onOpenSession?.(lane.sessionId)}
              style={{
                width: "100%",
                textAlign: "left",
                color: "inherit",
                fontFamily: "inherit",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                padding: "5px 8px",
                borderRadius: "var(--radius-sm)",
                background: isWinner
                  ? "color-mix(in srgb, var(--status-ok) 8%, var(--bg-surface))"
                  : "var(--bg-surface)",
                border: isWinner
                  ? "1px solid color-mix(in srgb, var(--status-ok) 35%, transparent)"
                  : "1px solid var(--border-hairline)",
                cursor: onOpenSession ? "pointer" : "default",
                opacity: isEliminated ? 0.55 : 1,
                fontSize: 12,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1 }}>
                {isRunning ? (
                  <Loader2 size={12} className="animate-spin" color="var(--accent-primary)" style={{ flexShrink: 0 }} />
                ) : isWinner ? (
                  <Crown size={12} color="var(--status-ok)" style={{ flexShrink: 0 }} />
                ) : isEliminated ? (
                  <XCircle size={12} color="var(--text-faint)" style={{ flexShrink: 0 }} />
                ) : (
                  <CheckCircle2
                    size={12}
                    color={getLaneDotColor(lane.status, lane.sessionStatus)}
                    style={{ flexShrink: 0 }}
                  />
                )}
                <span
                  style={{
                    fontWeight: 600,
                    textDecoration: isEliminated ? "line-through" : "none",
                    whiteSpace: "nowrap",
                    flexShrink: 0,
                  }}
                >
                  {displayName}
                </span>
                {(lane.pendingApprovalsCount ?? 0) > 0 && (
                  <span
                    className="ui-badge"
                    style={{
                      fontSize: 10,
                      padding: "0 5px",
                      color: "var(--status-warn)",
                      background: "color-mix(in srgb, var(--status-warn) 14%, transparent)",
                      flexShrink: 0,
                    }}
                  >
                    待审批 ({lane.pendingApprovalsCount})
                  </span>
                )}
                {preview && (
                  <span
                    style={{
                      color: "var(--text-muted)",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      fontSize: 11.5,
                    }}
                  >
                    {preview}
                  </span>
                )}
              </div>

              <div
                className="mono"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 8,
                  fontSize: 11,
                  color: "var(--text-muted)",
                  flexShrink: 0,
                }}
              >
                {!blindHidden && lane.branchName && (
                  <span
                    title={lane.branchName}
                    style={{ display: "inline-flex", alignItems: "center", gap: 3, maxWidth: 110, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                  >
                    <GitBranch size={10} />
                    <span>{lane.branchName.split("/").pop()}</span>
                  </span>
                )}
                {typeof lane.filesChanged === "number" && lane.filesChanged > 0 && (
                  <span>
                    {lane.filesChanged}f
                    {typeof lane.additions === "number" ? ` +${lane.additions}` : ""}
                    {typeof lane.deletions === "number" ? `/-${lane.deletions}` : ""}
                  </span>
                )}
                <span>{formatRaceElapsed(lane.elapsedMs)}</span>
                {totalTokens > 0 && <span>{formatRaceCompactTokens(totalTokens)} tok</span>}
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}
