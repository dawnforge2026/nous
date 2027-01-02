import { useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { toast } from "sonner";
import {
  AlertTriangle,
  Ban,
  Columns2,
  Crown,
  Eye,
  EyeOff,
  LayoutGrid,
  Loader2,
  Scale,
  ShieldCheck,
  Swords,
} from "lucide-react";
import { useOptionalConfirm } from "../ConfirmDialog.js";
import {
  eliminateRaceLane,
  revealRaceBlindMode,
  selectRaceWinner,
  type SessionRaceRecord,
} from "../../lib/api.js";
import { promoteRaceToCouncilRoom } from "../../lib/collab-room-api.js";
import { dispatchOpenCollabRoom } from "../../lib/collab-room-store.js";
import {
  formatRaceCompactTokens,
  formatRaceElapsed,
  getRaceLaneDisplayName,
  isRaceBlindHidden,
  stripLegacyRaceTitlePrefix,
} from "./race-events.js";

export type RaceArenaViewMode = "live" | "overview";

export interface RaceStageBarProps {
  hubUrl: string;
  race: SessionRaceRecord;
  primarySessionId: string;
  splitSessionId: string | null;
  viewMode: RaceArenaViewMode;
  onChangeViewMode: (next: RaceArenaViewMode) => void;
  onSelectPrimarySession: (sessionId: string) => void;
  onSelectSplitSession: (sessionId: string) => void;
  onRefreshRace: () => Promise<void>;
  onRefreshSessions: () => Promise<void>;
  topBarLeftInset?: number;
}

export function RaceStageBar({
  hubUrl,
  race,
  primarySessionId,
  splitSessionId,
  viewMode,
  onChangeViewMode,
  onSelectPrimarySession,
  onSelectSplitSession,
  onRefreshRace,
  onRefreshSessions,
  topBarLeftInset = 0,
}: RaceStageBarProps) {
  const confirm = useOptionalConfirm();
  const blindHidden = isRaceBlindHidden(race);
  const cleanTitle = stripLegacyRaceTitlePrefix(race.title) || "多路赛马";
  const [busyLaneId, setBusyLaneId] = useState<string | null>(null);
  const [revealing, setRevealing] = useState(false);
  const [promotingCouncil, setPromotingCouncil] = useState(false);
  const [winnerPopoverOpen, setWinnerPopoverOpen] = useState(false);
  const [winnerLaneIdDraft, setWinnerLaneIdDraft] = useState<string>("");
  const [archiveLosers, setArchiveLosers] = useState(true);
  const [cleanupLoserWorktrees, setCleanupLoserWorktrees] = useState(true);
  const [pickingWinner, setPickingWinner] = useState(false);

  const activeLanes = race.lanes.filter((l) => l.status !== "eliminated");
  const totalApprovals = race.lanes.reduce((acc, l) => acc + (l.pendingApprovalsCount ?? 0), 0);

  async function handleEliminate(laneId: string, laneDisplayName: string) {
    if (confirm) {
      const confirmed = await confirm({
        title: "淘汰并中止赛道？",
        description: `确定要淘汰「${laneDisplayName}」吗？该赛道正在运行的回合将被中止，且后续多路广播将自动跳过此赛道。`,
        confirmLabel: "确认淘汰",
        cancelLabel: "取消",
        variant: "danger",
      });
      if (!confirmed) return;
    }
    setBusyLaneId(laneId);
    try {
      await eliminateRaceLane(hubUrl, race.id, laneId, {
        reason: "eliminated_from_arena",
        cleanupWorktree: false,
      });
      toast.success("已淘汰并中止该赛道");
      await onRefreshRace();
      await onRefreshSessions();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "淘汰赛道失败");
    } finally {
      setBusyLaneId(null);
    }
  }

  async function handlePromoteToCouncil() {
    if (promotingCouncil) return;
    setPromotingCouncil(true);
    try {
      const res = await promoteRaceToCouncilRoom(hubUrl, race.id, {
        title: `Council: ${cleanTitle}`,
        includeDiffs: true,
      });
      toast.success(`已升级为圆桌协作室「${res.room.title}」`);
      dispatchOpenCollabRoom(res.room.id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "升级为 Council 失败");
    } finally {
      setPromotingCouncil(false);
    }
  }

  async function handleRevealBlind() {
    setRevealing(true);
    try {
      await revealRaceBlindMode(hubUrl, race.id);
      toast.success("已揭晓所有赛道真实模型与配置");
      await onRefreshRace();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "揭晓盲测失败");
    } finally {
      setRevealing(false);
    }
  }

  async function handleConfirmWinner() {
    const targetLane =
      winnerLaneIdDraft ||
      race.lanes.find((l) => l.sessionId === primarySessionId)?.laneId ||
      activeLanes[0]?.laneId;
    if (!targetLane) return;
    setPickingWinner(true);
    try {
      const res = await selectRaceWinner(hubUrl, race.id, {
        laneId: targetLane,
        archiveLosers,
        cleanupLoserWorktrees,
        revealBlind: true,
      });
      toast.success("已选定胜出方案", {
        description: `归档 ${res.archivedSessionIds.length} 个落选会话，清理 ${res.cleanedWorktreeIds.length} 个临时 Worktree`,
      });
      setWinnerPopoverOpen(false);
      await onRefreshRace();
      await onRefreshSessions();
      const winLane = res.race.lanes.find((l) => l.laneId === targetLane);
      if (winLane) {
        onSelectPrimarySession(winLane.sessionId);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "选定胜出方案失败");
    } finally {
      setPickingWinner(false);
    }
  }

  return (
    <div
      data-testid="race-stage-bar"
      data-race-id={race.id}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 6,
        paddingTop: 7,
        paddingBottom: 7,
        paddingRight: 14,
        paddingLeft: Math.max(14, topBarLeftInset),
        boxSizing: "border-box",
        borderBottom: "1px solid var(--border-hairline)",
        background: "color-mix(in srgb, var(--accent-primary) 4%, var(--bg-surface))",
        flexShrink: 0,
        position: "relative",
      }}
    >
      {/* Top row: Race Title + Isolation + View Mode Toggle + Blind Reveal + Pick Winner */}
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
              fontSize: 12.5,
              fontWeight: 650,
              color: "var(--text-primary)",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              maxWidth: 260,
            }}
            title={cleanTitle}
          >
            {cleanTitle}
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
              {race.isolationMode === "shared_readonly" ? "只读 L0" : "独立 Worktree"}
            </span>
          </span>
          {totalApprovals > 0 && (
            <span
              data-testid="race-stage-approval-badge"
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

        <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          {/* View A / View B Switcher */}
          <div
            style={{
              display: "inline-flex",
              padding: 2,
              borderRadius: "var(--radius-sm)",
              background: "var(--bg-subtle)",
              border: "1px solid var(--border-hairline)",
              gap: 2,
            }}
          >
            <button
              type="button"
              data-testid="race-view-live-btn"
              className={`ui-btn ui-btn-xs ${viewMode === "live" ? "ui-btn-primary" : "ui-btn-ghost"}`}
              onClick={() => onChangeViewMode("live")}
            >
              <Columns2 size={11} />
              <span>双栏实时流</span>
            </button>
            <button
              type="button"
              data-testid="race-view-overview-btn"
              className={`ui-btn ui-btn-xs ${viewMode === "overview" ? "ui-btn-primary" : "ui-btn-ghost"}`}
              onClick={() => onChangeViewMode("overview")}
            >
              <LayoutGrid size={11} />
              <span>总览矩阵与 Diff</span>
            </button>
          </div>

          {blindHidden && (
            <button
              type="button"
              data-testid="race-reveal-blind-btn"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              disabled={revealing}
              onClick={() => void handleRevealBlind()}
              title="揭晓所有赛道的真实模型与 CLI 身份"
            >
              {revealing ? <Loader2 size={11} className="animate-spin" /> : <Eye size={11} />}
              <span>揭晓盲测</span>
            </button>
          )}
          {race.blindMode && !blindHidden && (
            <span className="ui-badge" style={{ fontSize: 10 }}>
              <EyeOff size={10} style={{ marginRight: 3 }} />
              盲测已揭晓
            </span>
          )}

          <button
            type="button"
            data-testid="race-promote-to-council-btn"
            className="ui-btn ui-btn-subtle ui-btn-xs"
            disabled={promotingCouncil}
            onClick={() => void handlePromoteToCouncil()}
            title="将多路赛马方案升级为 Council 圆桌交叉评审与共识综合"
          >
            {promotingCouncil ? <Loader2 size={11} className="nous-spin" /> : <Scale size={11} />}
            <span>Promote to Council</span>
          </button>

          <Popover.Root
            open={winnerPopoverOpen}
            onOpenChange={(nextOpen) => {
              if (nextOpen) {
                const defaultId =
                  race.winnerLaneId ??
                  race.lanes.find((l) => l.sessionId === primarySessionId)?.laneId ??
                  activeLanes[0]?.laneId ??
                  "";
                setWinnerLaneIdDraft(defaultId);
              }
              setWinnerPopoverOpen(nextOpen);
            }}
          >
            <Popover.Trigger asChild>
              <button
                type="button"
                data-testid="race-select-winner-btn"
                className="ui-btn ui-btn-primary ui-btn-xs"
              >
                <Crown size={11} />
                <span>{race.winnerLaneId ? "变更胜者" : "选定胜者"}</span>
              </button>
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Content
                data-testid="race-winner-popover"
                className="radix-menu nous-popover"
                align="end"
                sideOffset={6}
                collisionPadding={{ top: 42, right: 12, bottom: 12, left: 12 }}
                style={{
                  width: "min(320px, calc(100vw - 24px))",
                  padding: 12,
                  display: "flex",
                  flexDirection: "column",
                  gap: 10,
                }}
              >
                <div style={{ fontSize: 13, fontWeight: 650, display: "flex", alignItems: "center", gap: 6 }}>
                  <Crown size={14} color="var(--status-ok)" />
                  <span>确认选定胜出方案</span>
                </div>
                <select
                  className="ui-select"
                  aria-label="选择胜出赛道"
                  data-testid="race-winner-lane-select"
                  value={winnerLaneIdDraft}
                  onChange={(e) => setWinnerLaneIdDraft(e.target.value)}
                >
                  {race.lanes.map((l) => (
                    <option key={l.laneId} value={l.laneId}>
                      {getRaceLaneDisplayName(race, l)}
                      {l.status === "eliminated" ? " (已淘汰)" : ""}
                    </option>
                  ))}
                </select>
                <label style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 12, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    data-testid="race-winner-archive-losers"
                    checked={archiveLosers}
                    onChange={(e) => setArchiveLosers(e.target.checked)}
                  />
                  <span>自动归档其余落选赛道会话</span>
                </label>
                <label style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 12, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    data-testid="race-winner-cleanup-worktrees"
                    checked={cleanupLoserWorktrees}
                    onChange={(e) => setCleanupLoserWorktrees(e.target.checked)}
                  />
                  <span>自动清理落选赛道的临时 Worktree</span>
                </label>
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    onClick={() => setWinnerPopoverOpen(false)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    data-testid="race-winner-confirm-btn"
                    className="ui-btn ui-btn-primary ui-btn-xs"
                    disabled={pickingWinner || !winnerLaneIdDraft}
                    onClick={() => void handleConfirmWinner()}
                  >
                    {pickingWinner ? <Loader2 size={11} className="nous-spin" /> : <Crown size={11} />}
                    <span>确认胜者</span>
                  </button>
                </div>
              </Popover.Content>
            </Popover.Portal>
          </Popover.Root>
        </div>
      </div>

      {/* Lane Strip Pills (click to swap L/R panes, eliminate running lane) */}
      <div
        data-testid="race-stage-lanes-strip"
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
          overflowX: "auto",
          paddingBottom: 2,
        }}
      >
        {race.lanes.map((lane) => {
          const isLeft = lane.sessionId === primarySessionId;
          const isRight = Boolean(splitSessionId && lane.sessionId === splitSessionId);
          const isEliminated = lane.status === "eliminated";
          const isWinner = lane.status === "winner" || race.winnerLaneId === lane.laneId;
          const isRunning =
            lane.status === "active" &&
            (lane.sessionStatus === "running" || lane.sessionStatus === "checkpointing");
          const displayName = getRaceLaneDisplayName(race, lane);
          const totalTokens = (lane.totalInputTokens ?? 0) + (lane.totalOutputTokens ?? 0);

          return (
            <div
              key={lane.laneId}
              data-testid={`race-stage-lane-pill-${lane.laneId}`}
              data-lane-status={lane.status}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                padding: "3px 7px",
                borderRadius: "var(--radius-sm)",
                border: isWinner
                  ? "1.5px solid var(--status-ok)"
                  : isLeft || isRight
                    ? "1.5px solid var(--accent-primary)"
                    : "1px solid var(--border-hairline)",
                background: isLeft || isRight
                  ? "color-mix(in srgb, var(--accent-primary) 9%, var(--bg-surface))"
                  : "var(--bg-surface)",
                opacity: isEliminated ? 0.55 : 1,
                flexShrink: 0,
                fontSize: 11.5,
              }}
            >
              <button
                type="button"
                onClick={() => {
                  onSelectPrimarySession(lane.sessionId);
                  if (viewMode === "overview") onChangeViewMode("live");
                }}
                style={{
                  all: "unset",
                  cursor: "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 5,
                }}
                title="点击切入左侧主窗格"
              >
                {isRunning ? (
                  <Loader2 size={11} className="animate-spin" color="var(--accent-primary)" />
                ) : isWinner ? (
                  <Crown size={11} color="var(--status-ok)" />
                ) : (
                  <span
                    className={`status-dot ${isEliminated ? "offline" : "online"}`}
                    style={{ width: 6, height: 6 }}
                  />
                )}
                <span
                  style={{
                    fontWeight: 600,
                    textDecoration: isEliminated ? "line-through" : "none",
                    maxWidth: 160,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {displayName}
                </span>
              </button>

              {(lane.pendingApprovalsCount ?? 0) > 0 && (
                <span
                  data-testid={`race-lane-approval-badge-${lane.laneId}`}
                  style={{
                    fontSize: 10,
                    fontWeight: 600,
                    color: "var(--status-warn)",
                    padding: "0 4px",
                    borderRadius: 4,
                    background: "color-mix(in srgb, var(--status-warn) 16%, transparent)",
                  }}
                >
                  审批 {lane.pendingApprovalsCount}
                </span>
              )}

              <span className="mono" style={{ fontSize: 10.5, color: "var(--text-faint)" }}>
                {formatRaceElapsed(lane.elapsedMs)}
                {totalTokens > 0 ? ` · ${formatRaceCompactTokens(totalTokens)}` : ""}
                {typeof lane.filesChanged === "number" && lane.filesChanged > 0
                  ? ` · ${lane.filesChanged}f`
                  : ""}
              </span>

              {/* L / R Quick Pane Buttons */}
              <div style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                <button
                  type="button"
                  data-testid={`race-lane-set-left-${lane.laneId}`}
                  className={`ui-btn ui-btn-xs ${isLeft ? "ui-btn-primary" : "ui-btn-ghost"}`}
                  style={{ minWidth: 24, height: 24, padding: "0 5px", fontSize: 10.5 }}
                  onClick={() => {
                    onSelectPrimarySession(lane.sessionId);
                    if (viewMode === "overview") onChangeViewMode("live");
                  }}
                  title="放入左栏 (L)"
                  aria-label={`将 ${displayName} 放入左栏`}
                >
                  L
                </button>
                <button
                  type="button"
                  data-testid={`race-lane-set-right-${lane.laneId}`}
                  className={`ui-btn ui-btn-xs ${isRight ? "ui-btn-primary" : "ui-btn-ghost"}`}
                  style={{ minWidth: 24, height: 24, padding: "0 5px", fontSize: 10.5 }}
                  onClick={() => {
                    onSelectSplitSession(lane.sessionId);
                    if (viewMode === "overview") onChangeViewMode("live");
                  }}
                  title="放入右栏分屏 (R)"
                  aria-label={`将 ${displayName} 放入右栏分屏`}
                >
                  R
                </button>
              </div>

              {!isEliminated && !isWinner && (
                <>
                  <span
                    aria-hidden="true"
                    style={{
                      width: 1,
                      height: 14,
                      background: "var(--border-hairline)",
                      margin: "0 2px",
                      flexShrink: 0,
                    }}
                  />
                  <button
                    type="button"
                    data-testid={`race-eliminate-lane-${lane.laneId}`}
                    className="ui-btn ui-btn-danger-ghost ui-btn-xs"
                    disabled={busyLaneId === lane.laneId}
                    style={{ minWidth: 24, height: 24, padding: "0 5px", color: "var(--status-danger)" }}
                    onClick={() => void handleEliminate(lane.laneId, displayName)}
                    title="淘汰并中止此赛道（后续广播将自动跳过）"
                    aria-label={`淘汰并中止赛道 ${displayName}`}
                  >
                    {busyLaneId === lane.laneId ? (
                      <Loader2 size={11} className="nous-spin" />
                    ) : (
                      <Ban size={11} />
                    )}
                  </button>
                </>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
