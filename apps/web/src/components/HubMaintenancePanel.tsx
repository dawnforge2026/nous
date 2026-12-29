import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  ArrowUpCircle,
  CheckCircle2,
  ExternalLink,
  Loader2,
  PauseCircle,
  PlayCircle,
  RefreshCw,
  RotateCw,
  ServerCog,
  X,
} from "lucide-react";
import {
  enterHubDrainMode,
  exitHubDrainMode,
  extractActiveSessionsConflict,
  fetchHubDrainStatus,
  fetchLifecycleStatus,
  HubApiError,
  triggerHubRestart,
  triggerHubUpgrade,
  type ActiveBlockingSessionInfo,
  type LifecycleDrainStatusResponse,
  type LifecycleOperationEntry,
  type LifecycleStatusResponse,
} from "../lib/api.js";
import { useConfirm } from "./ConfirmDialog.js";
import { dispatchHubDrainChanged } from "./HubDrainRibbon.js";

export interface HubMaintenancePanelProps {
  hubUrl: string;
  onOpenSession?: (sessionId: string) => void;
  /** Optional initial snapshots for deterministic SSR / unit tests. */
  initialDrainStatus?: LifecycleDrainStatusResponse | null;
  initialLifecycleStatus?: LifecycleStatusResponse | null;
  initialConflict?: {
    action: "restart" | "upgrade";
    message: string;
    activeSessions: ActiveBlockingSessionInfo[];
    upgradeRelease?: string;
  } | null;
}

const PHASE_LABELS: Record<string, string> = {
  preparing: "准备中",
  backing_up: "SQLite 在线备份中",
  installing: "安装新版本",
  restarting: "正在重启服务",
  verifying: "健康检查校验中",
  succeeded: "已完成",
  rolled_back: "已自动回滚",
  failed: "执行失败",
  pending: "进行中",
  consumed: "已完成",
};

function isTerminalPhase(phase?: string | null): boolean {
  return phase === "succeeded" || phase === "rolled_back" || phase === "failed" || phase === "consumed";
}

export function HubMaintenancePanel({
  hubUrl,
  onOpenSession,
  initialDrainStatus,
  initialLifecycleStatus,
  initialConflict = null,
}: HubMaintenancePanelProps) {
  const confirm = useConfirm();
  const [drainStatus, setDrainStatus] = useState<LifecycleDrainStatusResponse | null>(
    () => initialDrainStatus ?? null,
  );
  const [lifecycleStatus, setLifecycleStatus] = useState<LifecycleStatusResponse | null>(
    () => initialLifecycleStatus ?? null,
  );
  const [unsupported, setUnsupported] = useState(false);
  const [loading, setLoading] = useState(false);
  const [drainReason, setDrainReason] = useState("");
  const [drainBusy, setDrainBusy] = useState(false);

  const [upgradeReleaseDraft, setUpgradeReleaseDraft] = useState("");
  const [actionBusy, setActionBusy] = useState<"restart" | "upgrade" | null>(null);
  const [conflict, setConflict] = useState<{
    action: "restart" | "upgrade";
    message: string;
    activeSessions: ActiveBlockingSessionInfo[];
    upgradeRelease?: string;
  } | null>(initialConflict);

  // Active tracked lifecycle operation + reconnect recovery banner
  const [trackedOpId, setTrackedOpId] = useState<string | null>(null);
  const [trackedOpPhase, setTrackedOpPhase] = useState<string | null>(null);
  const [reconnectingHub, setReconnectingHub] = useState(false);
  const pollTimerRef = useRef<number | null>(null);

  const refreshAll = useCallback(
    async (signal?: AbortSignal) => {
      if (!hubUrl) return;
      setLoading(true);
      try {
        const [drainRes, statusRes] = await Promise.all([
          fetchHubDrainStatus(hubUrl, { signal }),
          fetchLifecycleStatus(hubUrl, { limit: 10, signal }),
        ]);
        if (!signal?.aborted) {
          const normalizedDrain: LifecycleDrainStatusResponse = {
            ok: true,
            draining: Boolean(drainRes?.draining),
            drained: Boolean(drainRes?.drained),
            reason: drainRes?.reason ?? null,
            startedAt: drainRes?.startedAt ?? null,
            autoUndrainAt: drainRes?.autoUndrainAt ?? null,
            activeJobs: Array.isArray(drainRes?.activeJobs) ? drainRes.activeJobs : [],
            queuedTurns: typeof drainRes?.queuedTurns === "number" ? drainRes.queuedTurns : 0,
          };
          setUnsupported(false);
          setDrainStatus(normalizedDrain);
          setLifecycleStatus(statusRes ?? null);
          dispatchHubDrainChanged(normalizedDrain);
        }
      } catch (err) {
        if (signal?.aborted) return;
        if (err instanceof HubApiError && err.status === 404) {
          setUnsupported(true);
        }
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [hubUrl],
  );

  useEffect(() => {
    setUnsupported(false);
    if (initialDrainStatus !== undefined || initialLifecycleStatus !== undefined) return;
    setDrainStatus(null);
    setLifecycleStatus(null);
    setConflict(null);
    setTrackedOpId(null);
    setTrackedOpPhase(null);
    setReconnectingHub(false);
    const ctrl = new AbortController();
    void refreshAll(ctrl.signal);
    return () => ctrl.abort();
  }, [hubUrl, initialDrainStatus, initialLifecycleStatus, refreshAll]);

  // Poll active operation progress + auto-reconnect recovery if Hub restarts
  useEffect(() => {
    if (!trackedOpId || !hubUrl) return undefined;
    let cancelled = false;

    const pollOp = async () => {
      if (cancelled) return;
      try {
        const res = await fetchLifecycleStatus(hubUrl, { operationId: trackedOpId });
        if (cancelled) return;
        if (reconnectingHub) {
          setReconnectingHub(false);
          toast.success("Hub 已重启并恢复在线连接");
        }
        const phase = res.statusFile?.phase ?? res.operation?.status ?? "pending";
        setTrackedOpPhase(phase);
        if (isTerminalPhase(phase)) {
          if (pollTimerRef.current !== null) {
            window.clearInterval(pollTimerRef.current);
            pollTimerRef.current = null;
          }
          void refreshAll();
        }
      } catch {
        if (cancelled) return;
        // Network error during restart -> show automatic reconnect recovery banner!
        setReconnectingHub(true);
      }
    };

    void pollOp();
    pollTimerRef.current = window.setInterval(() => {
      void pollOp();
    }, 2_000);

    return () => {
      cancelled = true;
      if (pollTimerRef.current !== null) {
        window.clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [trackedOpId, hubUrl, reconnectingHub, refreshAll]);

  async function handleToggleDrain() {
    if (!hubUrl || drainBusy) return;
    setDrainBusy(true);
    try {
      if (drainStatus?.draining) {
        const res = await exitHubDrainMode(hubUrl);
        const next: LifecycleDrainStatusResponse = {
          ok: true,
          draining: false,
          drained: true,
          reason: null,
          startedAt: null,
          autoUndrainAt: null,
          activeJobs: [],
          queuedTurns: 0,
        };
        setDrainStatus(next);
        dispatchHubDrainChanged(next);
        toast.success(
          res.resumedQueuedTurns > 0
            ? `已退出排空模式，正在恢复 ${res.resumedQueuedTurns} 个排队回合`
            : "已退出排空模式，Hub 恢复正常调度",
        );
      } else {
        const next = await enterHubDrainMode(hubUrl, {
          reason: drainReason.trim() || "manual-maintenance",
          waitMs: 0,
        });
        setDrainStatus(next);
        dispatchHubDrainChanged(next);
        toast.success("Hub 已进入排空维护模式（新回合将暂缓派发）");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "切换排空模式失败");
    } finally {
      setDrainBusy(false);
    }
  }

  async function executeRestart(opts: { force?: boolean; drainWaitMs?: number } = {}) {
    setActionBusy("restart");
    try {
      const receipt = await triggerHubRestart(hubUrl, {
        target: "all",
        detached: true,
        force: Boolean(opts.force),
        ...(opts.drainWaitMs !== undefined ? { drainWaitMs: opts.drainWaitMs } : {}),
      });
      setConflict(null);
      setTrackedOpId(receipt.operationId);
      setTrackedOpPhase(receipt.phase ?? "preparing");
      toast.success(`已发起 Hub 安全重启 (${receipt.operationId})`);
    } catch (err) {
      const parsedConflict = extractActiveSessionsConflict(err);
      if (parsedConflict) {
        setConflict({
          action: "restart",
          message: parsedConflict.message,
          activeSessions: parsedConflict.activeSessions,
        });
        return;
      }
      toast.error(err instanceof Error ? err.message : "发起 Hub 重启失败");
    } finally {
      setActionBusy(null);
    }
  }

  async function executeUpgrade(
    releaseRef: string,
    opts: { force?: boolean; drainWaitMs?: number } = {},
  ) {
    const cleanRef = releaseRef.trim();
    if (!cleanRef) {
      toast.error("请输入目标 Release 版本号（例如 v0.9.1）");
      return;
    }
    setActionBusy("upgrade");
    try {
      const receipt = await triggerHubUpgrade(hubUrl, {
        fromRelease: cleanRef,
        target: "all",
        detached: true,
        force: Boolean(opts.force),
        ...(opts.drainWaitMs !== undefined ? { drainWaitMs: opts.drainWaitMs } : {}),
      });
      setConflict(null);
      setTrackedOpId(receipt.operationId);
      setTrackedOpPhase(receipt.phase ?? "preparing");
      toast.success(`已发起 Hub 排空安全升级至 ${cleanRef} (${receipt.operationId})`);
    } catch (err) {
      const parsedConflict = extractActiveSessionsConflict(err);
      if (parsedConflict) {
        setConflict({
          action: "upgrade",
          message: parsedConflict.message,
          activeSessions: parsedConflict.activeSessions,
          upgradeRelease: cleanRef,
        });
        return;
      }
      toast.error(err instanceof Error ? err.message : "发起 Hub 升级失败");
    } finally {
      setActionBusy(null);
    }
  }

  async function handleClickSafeRestart() {
    const ok = await confirm({
      title: "安全重启 Hub？",
      description:
        "将以独立后台进程重启 Hub 并自动校验健康状态；若存在运行中会话，将先提示处理方案而不会强制中断。",
      confirmLabel: "确认安全重启",
    });
    if (!ok) return;
    await executeRestart({ force: false });
  }

  async function handleClickSafeUpgrade() {
    const cleanRef = upgradeReleaseDraft.trim();
    if (!cleanRef) {
      toast.error("请输入要升级的目标版本（例如 v0.9.1）");
      return;
    }
    const ok = await confirm({
      title: `排空并安全升级 Hub 至 ${cleanRef}？`,
      description:
        "升级前会自动执行 SQLite 在线备份与 SHA-256 校验，若 30 秒内健康检查失败将自动回滚至当前版本。",
      confirmLabel: "确认排空并升级",
    });
    if (!ok) return;
    await executeUpgrade(cleanRef, { force: false });
  }

  async function handleConflictDrainAndWait() {
    if (!conflict) return;
    setDrainBusy(true);
    try {
      const next = await enterHubDrainMode(hubUrl, {
        reason: `lifecycle:${conflict.action}`,
        waitMs: 0,
      });
      setDrainStatus(next);
      dispatchHubDrainChanged(next);
      toast.success("Hub 已进入排空等待模式，待运行中会话结束后即可安全执行操作");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "进入排空模式失败");
    } finally {
      setDrainBusy(false);
    }
  }

  async function handleConflictForce() {
    if (!conflict) return;
    const ok = await confirm({
      title: `强制执行 Hub ${conflict.action === "upgrade" ? "升级" : "重启"}？`,
      description: `当前仍有 ${conflict.activeSessions.length} 个运行中会话，强制执行会立即重启 Hub 进程。`,
      confirmLabel: "确认强制执行",
      variant: "danger",
    });
    if (!ok) return;
    if (conflict.action === "upgrade" && conflict.upgradeRelease) {
      await executeUpgrade(conflict.upgradeRelease, { force: true });
    } else {
      await executeRestart({ force: true });
    }
  }

  if (unsupported) {
    return (
      <section data-testid="hub-maintenance-panel" className="v2-settings-card">
        <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 650, fontSize: 14 }}>
          <ServerCog size={15} color="var(--accent-primary)" />
          <span>Hub 维护与排空控制</span>
        </div>
        <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
          当前连接的 Hub 版本暂不支持生命周期排空与在线维护接口。
        </div>
      </section>
    );
  }

  const operations: LifecycleOperationEntry[] = lifecycleStatus?.operations ?? [];
  const isDraining = Boolean(drainStatus?.draining);

  return (
    <section
      data-testid="hub-maintenance-panel"
      className="v2-settings-card"
      style={{ display: "flex", flexDirection: "column", gap: 12 }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 650, fontSize: 14, flexWrap: "wrap" }}>
          <ServerCog size={15} color="var(--accent-primary)" />
          <span>Hub 维护与排空模式</span>
          <span
            data-testid="hub-drain-status-badge"
            className={`ui-badge ${isDraining ? "ui-badge-warn" : "ui-badge-ok"}`}
          >
            {isDraining ? "排空维护中" : "正常运行"}
          </span>
          {lifecycleStatus?.currentVersion && (
            <span className="ui-badge mono">v{lifecycleStatus.currentVersion}</span>
          )}
        </div>
        <button
          type="button"
          data-testid="hub-maintenance-refresh-btn"
          className="ui-btn ui-btn-xs"
          disabled={loading}
          onClick={() => void refreshAll()}
        >
          {loading ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
          <span>刷新状态</span>
        </button>
      </div>

      {/* Automatic Reconnect Recovery Banner */}
      {reconnectingHub && (
        <div
          role="status"
          data-testid="hub-maintenance-reconnect-banner"
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "9px 12px",
            borderRadius: "var(--radius-sm)",
            background: "var(--accent-soft)",
            color: "var(--text-primary)",
            fontSize: 12,
          }}
        >
          <Loader2 size={13} className="animate-spin" style={{ color: "var(--accent-primary)", flexShrink: 0 }} />
          <span>Hub 正在重启，正在自动轮询健康状态并恢复连接…</span>
        </div>
      )}

      {/* Active Tracked Lifecycle Progress Banner */}
      {trackedOpId && (
        <div
          data-testid="hub-lifecycle-progress-tracker"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            padding: "9px 12px",
            borderRadius: "var(--radius-sm)",
            border: "1px solid var(--border-strong)",
            background: "var(--bg-subtle)",
            fontSize: 12,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            {isTerminalPhase(trackedOpPhase) ? (
              <CheckCircle2 size={14} style={{ color: "var(--status-ok)", flexShrink: 0 }} />
            ) : (
              <Loader2 size={14} className="animate-spin" style={{ color: "var(--accent-primary)", flexShrink: 0 }} />
            )}
            <span>
              操作 <code className="mono">{trackedOpId}</code> · 当前阶段：
              <strong>{PHASE_LABELS[trackedOpPhase ?? ""] ?? trackedOpPhase ?? "准备中"}</strong>
            </span>
          </div>
          {isTerminalPhase(trackedOpPhase) && (
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              aria-label="关闭进度条"
              onClick={() => {
                setTrackedOpId(null);
                setTrackedOpPhase(null);
              }}
            >
              <X size={12} />
            </button>
          )}
        </div>
      )}

      {/* 409 ACTIVE_SESSIONS_RUNNING Conflict Resolution Box */}
      {conflict && (
        <div
          role="alert"
          data-testid="hub-maintenance-conflict-banner"
          style={{
            padding: "10px 12px",
            borderRadius: "var(--radius-sm)",
            border: "1px solid color-mix(in srgb, var(--status-warn) 45%, transparent)",
            background: "var(--status-warn-bg)",
            display: "flex",
            flexDirection: "column",
            gap: 8,
            fontSize: 12,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 650, color: "var(--status-warn)" }}>
              <AlertTriangle size={14} />
              <span>检测到 {conflict.activeSessions.length} 个运行中会话，已中止直接操作</span>
            </span>
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              aria-label="关闭冲突提示"
              onClick={() => setConflict(null)}
            >
              <X size={12} />
            </button>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            {conflict.activeSessions.map((sess) => (
              <div
                key={sess.id}
                data-testid={`conflict-blocking-session-${sess.id}`}
                style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}
              >
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  <strong>{sess.title || sess.id}</strong>{" "}
                  <code className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                    ({sess.status})
                  </code>
                </span>
                {onOpenSession && (
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    onClick={() => onOpenSession(sess.id)}
                  >
                    <span>打开会话</span>
                    <ExternalLink size={11} />
                  </button>
                )}
              </div>
            ))}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <button
              type="button"
              data-testid="conflict-enter-drain-btn"
              className="ui-btn ui-btn-primary ui-btn-xs"
              disabled={drainBusy}
              onClick={() => void handleConflictDrainAndWait()}
            >
              <PauseCircle size={12} />
              <span>进入排空等待</span>
            </button>
            <button
              type="button"
              data-testid="conflict-force-btn"
              className="ui-btn ui-btn-danger-ghost ui-btn-xs"
              disabled={actionBusy !== null}
              onClick={() => void handleConflictForce()}
            >
              <span>强制执行</span>
            </button>
          </div>
        </div>
      )}

      {/* Live Drain Mode Toggle Row */}
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 8,
          padding: "10px 12px",
          borderRadius: "var(--radius-sm)",
          border: "1px solid var(--border-hairline)",
          background: "var(--bg-subtle)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
          <div>
            <div style={{ fontSize: 12.5, fontWeight: 600 }}>实时排空模式 (Drain Mode)</div>
            <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
              暂停派发新回合（不丢失排队任务），等待在途会话平滑完成后即可零中断维护。
            </div>
          </div>
          <button
            type="button"
            data-testid="hub-drain-toggle-btn"
            className={`ui-btn ui-btn-sm ${isDraining ? "ui-btn-primary" : ""}`}
            disabled={drainBusy}
            onClick={() => void handleToggleDrain()}
          >
            {drainBusy ? (
              <Loader2 size={13} className="animate-spin" />
            ) : isDraining ? (
              <PlayCircle size={13} />
            ) : (
              <PauseCircle size={13} />
            )}
            <span>{isDraining ? "取消排空" : "进入排空模式"}</span>
          </button>
        </div>

        {!isDraining && (
          <input
            type="text"
            data-testid="hub-drain-reason-input"
            className="ui-input"
            style={{ height: 28, fontSize: 12 }}
            placeholder="可选维护原因（如 upgrade-to-v0.9.1）"
            value={drainReason}
            onChange={(e) => setDrainReason(e.target.value)}
          />
        )}

        {drainStatus && ((drainStatus.activeJobs?.length ?? 0) > 0 || (drainStatus.queuedTurns ?? 0) > 0) && (
          <div style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
            <div style={{ color: "var(--text-secondary)" }}>
              在途运行作业：{drainStatus.activeJobs?.length ?? 0} · 排队回合：{drainStatus.queuedTurns ?? 0}
            </div>
            {(drainStatus.activeJobs ?? []).map((job) => (
              <div
                key={job.jobId}
                data-testid={`drain-active-job-${job.sessionId}`}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  padding: "4px 8px",
                  borderRadius: "var(--radius-sm)",
                  border: "1px solid var(--border-hairline)",
                  background: "var(--bg-surface)",
                }}
              >
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  <strong>{job.sessionTitle || job.sessionId}</strong>{" "}
                  <code className="mono" style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                    [{job.state}]
                  </code>
                </span>
                {onOpenSession && (
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    onClick={() => onOpenSession(job.sessionId)}
                  >
                    <span>查看</span>
                    <ExternalLink size={11} />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Safe Restart & Safe Upgrade Actions */}
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <button
          type="button"
          data-testid="hub-safe-restart-btn"
          className="ui-btn ui-btn-sm"
          disabled={actionBusy !== null}
          onClick={() => void handleClickSafeRestart()}
        >
          {actionBusy === "restart" ? (
            <Loader2 size={13} className="animate-spin" />
          ) : (
            <RotateCw size={13} />
          )}
          <span>安全重启 Hub</span>
        </button>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flex: "1 1 240px" }}>
          <input
            type="text"
            data-testid="hub-upgrade-release-input"
            className="ui-input mono"
            style={{ height: 30, fontSize: 12, flex: 1, minWidth: 130 }}
            placeholder="目标 Release，如 v0.9.1"
            value={upgradeReleaseDraft}
            onChange={(e) => setUpgradeReleaseDraft(e.target.value)}
          />
          <button
            type="button"
            data-testid="hub-safe-upgrade-btn"
            className="ui-btn ui-btn-primary ui-btn-sm"
            disabled={actionBusy !== null || !upgradeReleaseDraft.trim()}
            onClick={() => void handleClickSafeUpgrade()}
          >
            {actionBusy === "upgrade" ? (
              <Loader2 size={13} className="animate-spin" />
            ) : (
              <ArrowUpCircle size={13} />
            )}
            <span>排空并安全升级 Hub</span>
          </button>
        </div>
      </div>

      {/* Recent Lifecycle Operations */}
      {operations.length > 0 && (
        <div
          data-testid="hub-lifecycle-operations-list"
          style={{
            borderTop: "1px solid var(--border-hairline)",
            paddingTop: 10,
            display: "flex",
            flexDirection: "column",
            gap: 6,
          }}
        >
          <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-secondary)" }}>
            近期生命周期操作 ({operations.length})
          </div>
          {operations.slice(0, 5).map((entry) => {
            const action = entry.statusFile?.action ?? entry.report?.action ?? "restart";
            const phase = entry.statusFile?.phase ?? entry.report?.status ?? "pending";
            const targetRef = entry.statusFile?.targetRef ?? entry.report?.targetRef ?? "";
            const ts = entry.statusFile?.startedAt ?? entry.report?.createdAt;
            return (
              <div
                key={entry.operationId}
                data-testid={`lifecycle-op-row-${entry.operationId}`}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  padding: "6px 8px",
                  borderRadius: "var(--radius-sm)",
                  border: "1px solid var(--border-hairline)",
                  fontSize: 11.5,
                  flexWrap: "wrap",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <code className="mono">{entry.operationId}</code>
                  <span className="ui-badge mono">{action}</span>
                  <span
                    className={`ui-badge ${
                      phase === "succeeded" || phase === "consumed"
                        ? "ui-badge-ok"
                        : phase === "failed" || phase === "rolled_back"
                          ? "ui-badge-danger"
                          : "ui-badge-warn"
                    }`}
                  >
                    {PHASE_LABELS[phase] ?? phase}
                  </span>
                  {targetRef && (
                    <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                      {targetRef}
                    </span>
                  )}
                </div>
                {ts && (
                  <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                    {new Date(ts).toLocaleString()}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
