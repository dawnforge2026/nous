import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  Activity,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  FolderGit2,
  Globe,
  HardDrive,
  KeyRound,
  Lock,
  Monitor,
  Package,
  RefreshCw,
  Server,
  Shield,
  Stethoscope,
  Tag,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import "../styles/views-v2.css";
import "../styles/studios-craft3.css";
import {
  checkNodeCliVersions,
  deleteNode,
  fetchFleetCliVersions,
  formatNodeDisplay,
  formatRelativeTime,
  HubApiError,
  hubFetch,
  type NodeCliVersionsReport,
  type NodeSummary,
  type ProjectSummary,
  type SessionSummary,
} from "../lib/api.js";
import { sanitizeSessionTitle } from "../lib/rollover-chains.js";
import { copyTextToClipboard, macDragRegionProps } from "../lib/platform.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import { MacOsCuaPermissionPanel } from "../components/MacOsCuaPermissionPanel.js";
import { NodeCliVersionsSection } from "../components/NodeCliVersionsSection.js";
import { NodeDoctorModal } from "../components/NodeDoctorModal.js";

export interface NodesViewProps {
  hubUrl: string;
  nodes: NodeSummary[];
  projects: ProjectSummary[];
  /** Optional loaded sessions for per-node active workload breakdown & 1-click jump. */
  sessions?: SessionSummary[];
  /** True only on macOS Overlay titlebar; Windows/Linux never attach in-page drag regions. */
  isMacOverlay?: boolean;
  /** Optional left clearance (px) for macOS Overlay traffic lights when sidebar is collapsed. */
  topBarLeftInset?: number;
  onOpenCuaForNode?: (nodeId: string) => void;
  onOpenTerminalForNode?: (nodeId: string) => void;
  onOpenProject?: (projectId: string) => void;
  onOpenSession?: (sessionId: string) => void;
  onRefreshNodes?: () => void;
}

export function formatMemoryMb(mb: number): string {
  if (!Number.isFinite(mb) || mb < 0) return "0 MB";
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${Math.round(mb)} MB`;
}

export function formatEnrollCountdown(remainingSeconds: number): string {
  if (!Number.isFinite(remainingSeconds) || remainingSeconds <= 0) {
    return "已过期";
  }
  const total = Math.ceil(remainingSeconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  if (mins > 0) {
    return `剩余 ${mins}分${String(secs).padStart(2, "0")}秒`;
  }
  return `剩余 ${secs}秒`;
}

export interface NodeMemoryMetricSummary {
  hasTotal: boolean;
  pct: number | null;
  level: "normal" | "warn" | "danger";
  label: string;
  tooltip: string;
}

/**
 * Computes real memory utilization against reported `memoryTotalMb` without ever assuming
 * a hardcoded 16 GB ceiling. Older nodes that omit `memoryTotalMb` render clean used-MB/GB
 * telemetry with `hasTotal: false` so no misleading 100% progress bar is drawn.
 */
export function formatNodeMemoryMetric(
  memoryUsedMb: number,
  memoryTotalMb?: number | null,
): NodeMemoryMetricSummary {
  const safeUsed = Number.isFinite(memoryUsedMb) && memoryUsedMb >= 0 ? memoryUsedMb : 0;
  const hasTotal =
    typeof memoryTotalMb === "number" && Number.isFinite(memoryTotalMb) && memoryTotalMb > 0;
  if (!hasTotal) {
    return {
      hasTotal: false,
      pct: null,
      level: "normal",
      label: formatMemoryMb(safeUsed),
      tooltip: `内存占用 ${Math.round(safeUsed)} MB（该节点未上报物理总内存）`,
    };
  }
  const pct = Math.max(0, Math.min(100, Math.round((safeUsed / memoryTotalMb) * 100)));
  const level = pct >= 90 ? "danger" : pct >= 75 ? "warn" : "normal";
  return {
    hasTotal: true,
    pct,
    level,
    label: `${formatMemoryMb(safeUsed)} / ${formatMemoryMb(memoryTotalMb)} (${pct}%)`,
    tooltip: `内存占用 ${Math.round(safeUsed)} MB / ${Math.round(memoryTotalMb)} MB (${pct}%)`,
  };
}

/**
 * Selects active running or attention-needing sessions currently executing on `nodeId`.
 */
export function selectActiveNodeSessions(
  sessions: readonly SessionSummary[] | undefined,
  nodeId: string,
): SessionSummary[] {
  if (!sessions || sessions.length === 0) return [];
  return sessions
    .filter((s) => {
      if (s.nodeId !== nodeId || s.archived || s.status === "closed") return false;
      return (
        s.status === "running" ||
        s.status === "awaiting_approval" ||
        s.status === "checkpointing" ||
        s.derivedState === "running" ||
        s.derivedState === "needs_you"
      );
    })
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

export interface MacOsCuaBadgeSummary {
  status: "ready" | "needs_grant" | "pending";
  label: "权限已就绪" | "需授权" | "待检查";
  badgeClass: "ui-badge-ok" | "ui-badge-warn";
}

/**
 * Resolves the collapsed macOS Desktop CUA permission badge strictly from live node
 * heartbeat `capabilities.desktopCua.permissions` so non-macOS clients (Linux/Windows/Web)
 * display consistent green "权限已就绪" status whenever both TCC grants are present.
 */
export function resolveMacOsCuaPermissionBadge(
  desktopCua: NodeSummary["capabilities"]["desktopCua"] | null | undefined,
): MacOsCuaBadgeSummary {
  const perms = desktopCua?.permissions;
  const ax = perms?.accessibility as string | undefined;
  const sr = perms?.screenRecording as string | undefined;

  if (ax === "granted" && sr === "granted") {
    return {
      status: "ready",
      label: "权限已就绪",
      badgeClass: "ui-badge-ok",
    };
  }

  if (
    ax === "denied" ||
    ax === "not_determined" ||
    sr === "denied" ||
    sr === "not_determined"
  ) {
    return {
      status: "needs_grant",
      label: "需授权",
      badgeClass: "ui-badge-warn",
    };
  }

  return {
    status: "pending",
    label: "待检查",
    badgeClass: "ui-badge-warn",
  };
}

export function NodesView({
  hubUrl,
  nodes,
  projects,
  sessions,
  isMacOverlay = false,
  topBarLeftInset = 0,
  onOpenCuaForNode,
  onOpenTerminalForNode,
  onOpenProject,
  onOpenSession,
  onRefreshNodes,
}: NodesViewProps) {
  const confirm = useConfirm();
  const dragProps = macDragRegionProps(Boolean(isMacOverlay));

  const [minting, setMinting] = useState(false);
  const [deletingNodeId, setDeletingNodeId] = useState<string | null>(null);
  const [enrollData, setEnrollData] = useState<{ token: string; expiresAt: number; wsNodeUrl: string } | null>(null);
  const [enrollSecondsLeft, setEnrollSecondsLeft] = useState<number>(0);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [expandedCuaNodeIds, setExpandedCuaNodeIds] = useState<Record<string, boolean>>({});
  const [doctorModalNodeId, setDoctorModalNodeId] = useState<string | null>(null);
  const [cliReportsByNode, setCliReportsByNode] = useState<Record<string, NodeCliVersionsReport>>({});
  const [cliFleetLoading, setCliFleetLoading] = useState(false);
  const [cliNodeLoadingId, setCliNodeLoadingId] = useState<string | null>(null);
  const [, setHeartbeatTick] = useState(0);

  // Ref-stabilized callback ensures 60fps streaming re-renders NEVER reset or starve the 15s polling timer (PR-A-P0-8)
  const onRefreshNodesRef = useRef(onRefreshNodes);
  onRefreshNodesRef.current = onRefreshNodes;

  // Cross-Hub isolation & monotonic sequence fencing
  const hubUrlRef = useRef(hubUrl);
  hubUrlRef.current = hubUrl;
  const prevHubUrlRef = useRef(hubUrl);
  const enrollSeqRef = useRef(0);
  const fleetCliSeqRef = useRef(0);
  const fleetCliCtrlRef = useRef<AbortController | null>(null);
  const singleNodeCliSeqRef = useRef<Map<string, number>>(new Map());

  // Immediately clear Hub-scoped enroll tokens, CLI reports, and doctor modal when switching Hub URLs
  useEffect(() => {
    if (prevHubUrlRef.current === hubUrl) return;
    prevHubUrlRef.current = hubUrl;
    fleetCliCtrlRef.current?.abort();
    fleetCliCtrlRef.current = null;
    enrollSeqRef.current += 1;
    fleetCliSeqRef.current += 1;
    singleNodeCliSeqRef.current.clear();
    setEnrollData(null);
    setEnrollSecondsLeft(0);
    setCopiedCmd(false);
    setMinting(false);
    setCliReportsByNode({});
    setCliFleetLoading(false);
    setCliNodeLoadingId(null);
    setDoctorModalNodeId(null);
  }, [hubUrl]);

  // Live expiry countdown for minted enroll token
  useEffect(() => {
    if (!enrollData) {
      setEnrollSecondsLeft(0);
      return;
    }
    const updateRemaining = () => {
      const secs = Math.max(0, Math.ceil((enrollData.expiresAt - Date.now()) / 1000));
      setEnrollSecondsLeft(secs);
    };
    updateRemaining();
    const timer = window.setInterval(updateRemaining, 500);
    return () => window.clearInterval(timer);
  }, [enrollData]);

  useEffect(() => {
    const targetHubUrl = hubUrl;
    if (!targetHubUrl) return;
    fleetCliCtrlRef.current?.abort();
    const ctrl = new AbortController();
    fleetCliCtrlRef.current = ctrl;
    const seq = ++fleetCliSeqRef.current;
    setCliFleetLoading(true);
    void fetchFleetCliVersions(targetHubUrl, { signal: ctrl.signal })
      .then((res) => {
        if (ctrl.signal.aborted || seq !== fleetCliSeqRef.current || hubUrlRef.current !== targetHubUrl) {
          return;
        }
        const map: Record<string, NodeCliVersionsReport> = {};
        for (const r of res.nodes) {
          if (r.nodeId) map[r.nodeId] = r;
        }
        setCliReportsByNode(map);
      })
      .catch(() => {
        // Non-blocking: node list remains fully usable even if CLI audit fails
      })
      .finally(() => {
        if (!ctrl.signal.aborted && seq === fleetCliSeqRef.current && hubUrlRef.current === targetHubUrl) {
          setCliFleetLoading(false);
        }
      });
    return () => ctrl.abort();
  }, [hubUrl]);

  async function handleRefreshFleetCliVersions() {
    const targetHubUrl = hubUrl;
    if (!targetHubUrl) return;
    fleetCliCtrlRef.current?.abort();
    const ctrl = new AbortController();
    fleetCliCtrlRef.current = ctrl;
    const seq = ++fleetCliSeqRef.current;
    setCliFleetLoading(true);
    try {
      const res = await fetchFleetCliVersions(targetHubUrl, { refresh: true, signal: ctrl.signal });
      if (ctrl.signal.aborted || seq !== fleetCliSeqRef.current || hubUrlRef.current !== targetHubUrl) {
        return;
      }
      const map: Record<string, NodeCliVersionsReport> = {};
      for (const r of res.nodes) {
        if (r.nodeId) map[r.nodeId] = r;
      }
      setCliReportsByNode(map);
      if (res.totalOutdated > 0) {
        toast.info(`CLI 巡检完成：发现 ${res.totalOutdated} 项可更新`);
      } else {
        toast.success("CLI 巡检完成：已检测的 Agent CLI 均为最新");
      }
    } catch (err) {
      if (ctrl.signal.aborted || seq !== fleetCliSeqRef.current || hubUrlRef.current !== targetHubUrl) {
        return;
      }
      toast.error(err instanceof Error ? err.message : "检查 CLI 更新失败");
    } finally {
      if (!ctrl.signal.aborted && seq === fleetCliSeqRef.current && hubUrlRef.current === targetHubUrl) {
        setCliFleetLoading(false);
      }
    }
  }

  async function handleRefreshSingleNodeCliVersions(targetNodeId: string) {
    const targetHubUrl = hubUrl;
    if (!targetHubUrl) return;
    const seq = (singleNodeCliSeqRef.current.get(targetNodeId) ?? 0) + 1;
    singleNodeCliSeqRef.current.set(targetNodeId, seq);
    setCliNodeLoadingId(targetNodeId);
    try {
      const report = await checkNodeCliVersions(targetHubUrl, targetNodeId, { force: true });
      if (
        singleNodeCliSeqRef.current.get(targetNodeId) !== seq ||
        hubUrlRef.current !== targetHubUrl
      ) {
        return;
      }
      setCliReportsByNode((prev) => ({
        ...prev,
        [targetNodeId]: { ...report, nodeId: targetNodeId },
      }));
    } catch (err) {
      if (
        singleNodeCliSeqRef.current.get(targetNodeId) !== seq ||
        hubUrlRef.current !== targetHubUrl
      ) {
        return;
      }
      toast.error(err instanceof Error ? err.message : "节点 CLI 检测失败");
    } finally {
      if (
        singleNodeCliSeqRef.current.get(targetNodeId) === seq &&
        hubUrlRef.current === targetHubUrl
      ) {
        setCliNodeLoadingId((prev) => (prev === targetNodeId ? null : prev));
      }
    }
  }

  useEffect(() => {
    const timer = window.setInterval(() => {
      setHeartbeatTick((t) => t + 1);
      onRefreshNodesRef.current?.();
    }, 15_000);
    return () => window.clearInterval(timer);
  }, []);

  async function handleMintEnrollToken() {
    const targetHubUrl = hubUrl;
    if (!targetHubUrl) return;
    const seq = ++enrollSeqRef.current;
    setMinting(true);
    try {
      const res = await hubFetch<{ token: string; expiresAt: number; wsNodeUrl: string }>(
        targetHubUrl,
        "/api/v1/nodes/enroll-token",
        {
          method: "POST",
          body: JSON.stringify({ ttlSeconds: 600 }),
        },
      );
      if (seq !== enrollSeqRef.current || hubUrlRef.current !== targetHubUrl) return;
      setCopiedCmd(false);
      setEnrollData(res);
      toast.success("已生成 10 分钟有效的新节点配对凭证");
    } catch (err) {
      if (seq !== enrollSeqRef.current || hubUrlRef.current !== targetHubUrl) return;
      toast.error(err instanceof Error ? err.message : "生成配对凭证失败");
    } finally {
      if (seq === enrollSeqRef.current && hubUrlRef.current === targetHubUrl) {
        setMinting(false);
      }
    }
  }

  async function handleDeleteOfflineNode(node: NodeSummary) {
    const ok = await confirm({
      title: `删除离线节点「${formatNodeDisplay(node)}」？`,
      description:
        "将从 Hub 移除该离线节点的注册记录与告警（若该机器日后再次上线，可使用配对凭证或已有密钥重新接入）。",
      detail: `${node.id} · 最后心跳 ${formatRelativeTime(node.lastHeartbeat)}`,
      confirmLabel: "删除离线节点",
      variant: "danger",
    });
    if (!ok) return;

    setDeletingNodeId(node.id);
    try {
      try {
        await deleteNode(hubUrl, node.id);
      } catch (err) {
        if (err instanceof HubApiError && err.status === 409 && err.code === "NODE_IN_USE") {
          const forceOk = await confirm({
            title: `节点「${formatNodeDisplay(node)}」仍有关联配置`,
            description:
              "该离线节点仍被历史 Bot、项目或会话引用。确认强制删除该离线节点记录吗？",
            detail: err.message,
            confirmLabel: "强制删除离线节点",
            variant: "danger",
          });
          if (!forceOk) return;
          await deleteNode(hubUrl, node.id, true);
        } else {
          throw err;
        }
      }
      toast.success(`已删除离线节点：${formatNodeDisplay(node)}`);
      onRefreshNodesRef.current?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "删除离线节点失败");
    } finally {
      setDeletingNodeId(null);
    }
  }

  const enrollCmd = enrollData
    ? `nous node pair --hub ${enrollData.wsNodeUrl} --enroll-token ${enrollData.token}`
    : "";

  async function handleCopyCmd() {
    if (!enrollCmd) return;
    const ok = await copyTextToClipboard(enrollCmd);
    if (ok) {
      setCopiedCmd(true);
      toast.success("已复制配对命令");
      window.setTimeout(() => setCopiedCmd(false), 1600);
    } else {
      toast.error("复制失败，请手动选中复制");
    }
  }

  const onlineCount = nodes.filter((n) => n.status === "online").length;
  const totalOutdatedClis = Object.values(cliReportsByNode).reduce(
    (sum, r) => sum + (r.outdatedCount ?? 0),
    0,
  );
  const doctorModalNode = doctorModalNodeId
    ? (nodes.find((n) => n.id === doctorModalNodeId) ?? null)
    : null;

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", minWidth: 0 }}>
      {/* Unified 48px .nous-topbar aligned with sidebar 48px divider (PR-C-1, PR-A-P0-6, FE-P1-3) */}
      <header
        className="nous-topbar"
        {...dragProps}
        style={{
          padding: `0 16px 0 ${Math.max(16, topBarLeftInset)}px`,
          background: "var(--bg-canvas)",
          flexWrap: "nowrap",
        }}
      >
        <div {...dragProps} className="nous-topbar-title-block">
          <Server size={17} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
          <h1
            {...dragProps}
            className="nous-topbar-title"
            style={{ fontSize: "var(--font-size-md)", fontWeight: 650 }}
          >
            主机与执行节点
          </h1>
          <span
            className={`ui-badge ${onlineCount > 0 ? "ui-badge-ok" : ""} nous-topbar-secondary-badge`}
            style={{ flexShrink: 0 }}
          >
            {onlineCount}/{nodes.length} 在线
          </span>
          <div {...dragProps} className="nous-topbar-drag-spacer" />
        </div>

        <div className="nous-topbar-actions">
          <button
            type="button"
            className="ui-btn ui-btn-sm"
            data-testid="nodes-check-cli-updates-btn"
            disabled={cliFleetLoading}
            title="跨节点检查 Agent CLI 版本与最新官方发布"
            aria-label="检查 CLI 更新"
            onClick={() => void handleRefreshFleetCliVersions()}
          >
            <Package size={13} />
            <span className="nous-topbar-btn-label">
              {cliFleetLoading
                ? "检查中..."
                : totalOutdatedClis > 0
                  ? `检查 CLI 更新 (${totalOutdatedClis})`
                  : "检查 CLI 更新"}
            </span>
          </button>
          {onRefreshNodes && (
            <button
              type="button"
              className="ui-btn ui-btn-sm"
              title="刷新节点状态"
              aria-label="刷新节点状态"
              onClick={() => {
                onRefreshNodes();
                toast.success("已刷新节点状态");
              }}
            >
              <RefreshCw size={13} />
              <span className="nous-topbar-btn-label">刷新</span>
            </button>
          )}
          <button
            type="button"
            className="ui-btn ui-btn-primary ui-btn-sm"
            disabled={minting}
            title="生成新节点配对 Token"
            aria-label="生成新节点配对 Token"
            onClick={() => void handleMintEnrollToken()}
          >
            <KeyRound size={14} />
            <span className="nous-topbar-btn-label">{minting ? "生成中..." : "生成新节点配对 Token"}</span>
          </button>
        </div>
      </header>

      {/* Mobile-only compact meta strip (<= 640px) */}
      <div className="nous-mobile-meta-strip">
        <span className={`ui-badge ${onlineCount > 0 ? "ui-badge-ok" : ""}`}>
          {onlineCount}/{nodes.length} 在线
        </span>
      </div>

      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "18px 24px 28px" }}>
        <div style={{ maxWidth: 960, margin: "0 auto", display: "flex", flexDirection: "column", gap: 18 }}>
          <p style={{ margin: 0, fontSize: 13, color: "var(--text-muted)" }}>
            实时查看跨平台 macOS / Linux / Windows 节点能力矩阵、系统负载、允许目录与已挂载仓库（每 15 秒自动刷新心跳）。
          </p>

          {/* Enroll Command Box */}
          {enrollData && (() => {
            const enrollExpired = enrollSecondsLeft <= 0;
            return (
              <div
                data-testid="node-enroll-box"
                style={{
                  border: `1px solid ${enrollExpired ? "var(--status-danger)" : "var(--accent-primary)"}`,
                  borderRadius: "var(--radius-md)",
                  padding: 14,
                  background: enrollExpired ? "var(--status-danger-bg)" : "var(--accent-soft)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 12.5, gap: 8, flexWrap: "wrap" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <strong>
                      {enrollExpired
                        ? "该节点配对凭证已过期，请重新生成"
                        : "在新机器上运行以下命令接入当前 Hub（10 分钟内单次有效）"}
                    </strong>
                    <span
                      data-testid="node-enroll-countdown"
                      data-expired={enrollExpired ? "true" : "false"}
                      className={`ui-badge mono ${enrollExpired ? "ui-badge-danger" : "ui-badge-ok"}`}
                    >
                      {formatEnrollCountdown(enrollSecondsLeft)}
                    </span>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    {enrollExpired ? (
                      <button
                        type="button"
                        className="ui-btn ui-btn-primary ui-btn-xs"
                        disabled={minting}
                        onClick={() => void handleMintEnrollToken()}
                      >
                        <KeyRound size={12} />
                        <span>{minting ? "生成中..." : "重新生成"}</span>
                      </button>
                    ) : (
                      <button type="button" className="ui-btn ui-btn-xs" onClick={() => void handleCopyCmd()}>
                        {copiedCmd ? <Check size={12} /> : <Copy size={12} />}
                        <span>{copiedCmd ? "已复制" : "复制命令"}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      data-testid="node-enroll-dismiss-btn"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      aria-label="关闭配对命令"
                      title="关闭配对命令"
                      onClick={() => {
                        setEnrollData(null);
                        setCopiedCmd(false);
                      }}
                    >
                      <X size={13} />
                    </button>
                  </div>
                </div>
                <pre
                  className="mono"
                  style={{
                    margin: 0,
                    padding: "8px 10px",
                    borderRadius: "var(--radius-sm)",
                    background: "var(--bg-surface)",
                    border: "1px solid var(--border-hairline)",
                    fontSize: 12,
                    overflowX: "auto",
                    opacity: enrollExpired ? 0.55 : 1,
                    textDecoration: enrollExpired ? "line-through" : "none",
                  }}
                >
                  {enrollCmd}
                </pre>
              </div>
            );
          })()}

          {/* Equal-height balanced responsive Node Cards Grid or Empty State */}
          {nodes.length === 0 ? (
            <div
              className="nous-card"
              data-testid="nodes-empty-state"
              style={{
                padding: "36px 24px",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                textAlign: "center",
                gap: 10,
              }}
            >
              <div
                style={{
                  width: 44,
                  height: 44,
                  borderRadius: "var(--radius-md)",
                  background: "var(--accent-soft)",
                  color: "var(--accent-primary)",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Server size={20} />
              </div>
              <div style={{ fontSize: 14.5, fontWeight: 650, color: "var(--text-primary)" }}>
                尚未接入任何执行节点
              </div>
              <div style={{ fontSize: 12.5, color: "var(--text-muted)", maxWidth: 460, lineHeight: 1.6 }}>
                在任意 macOS、Linux 或 Windows 主机上运行一次性配对命令，即可将该机器注册为 Nous 执行节点，用于代码执行、Worktree 隔离与浏览器接管。
              </div>
              <button
                type="button"
                className="ui-btn ui-btn-primary ui-btn-sm"
                data-testid="nodes-empty-enroll-btn"
                disabled={minting}
                onClick={() => void handleMintEnrollToken()}
                style={{ marginTop: 4 }}
              >
                <KeyRound size={14} />
                <span>{minting ? "生成中..." : "生成新节点配对 Token"}</span>
              </button>
            </div>
          ) : (
            <div className="v2-nodes-grid" data-testid="nodes-grid">
            {nodes.map((node) => {
              const nodeProjects = projects.filter((p) => p.nodeId === node.id);
              const activeNodeSessions = selectActiveNodeSessions(sessions, node.id);
              const online = node.status === "online";
              const hasCpu = typeof node.cpuLoadPct === "number" && Number.isFinite(node.cpuLoadPct);
              const hasMem = typeof node.memoryUsedMb === "number" && Number.isFinite(node.memoryUsedMb);
              const cpuPct = hasCpu ? Math.max(0, Math.min(100, Math.round(node.cpuLoadPct!))) : 0;
              const cpuLevel = cpuPct >= 90 ? "danger" : cpuPct >= 75 ? "warn" : "normal";
              const memMetric = hasMem
                ? formatNodeMemoryMetric(node.memoryUsedMb!, node.memoryTotalMb)
                : null;
              const cleanVersion = node.agentVersion?.trim();
              const cuaExpanded = Boolean(expandedCuaNodeIds[node.id]);
              const cuaBadge = resolveMacOsCuaPermissionBadge(node.capabilities.desktopCua);

              return (
                <div key={node.id} className="v2-node-card" data-testid={`node-card-${node.id}`}>
                  <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10 }}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div
                        data-testid={`node-card-title-row-${node.id}`}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 8,
                          flexWrap: "nowrap",
                          minWidth: 0,
                        }}
                      >
                        <span
                          className={`status-dot ${online ? "online" : "offline"}`}
                          style={{ flexShrink: 0 }}
                        />
                        <strong
                          title={formatNodeDisplay(node)}
                          style={{
                            fontSize: 14.5,
                            minWidth: 0,
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {formatNodeDisplay(node)}
                        </strong>
                      </div>
                      <div
                        data-testid={`node-card-meta-row-${node.id}`}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 6,
                          flexWrap: "wrap",
                          marginTop: 4,
                        }}
                      >
                        <span className="ui-badge mono">{node.arch}</span>
                        {cleanVersion && (
                          <span className="ui-badge mono" title={`Node Agent 版本 ${cleanVersion}`}>
                            <Tag size={10} />
                            <span>{cleanVersion.startsWith("v") ? cleanVersion : `v${cleanVersion}`}</span>
                          </span>
                        )}
                        <span className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                          {node.id} · 心跳 {formatRelativeTime(node.lastHeartbeat)}
                        </span>
                      </div>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0, flexWrap: "wrap", justifyContent: "flex-end" }}>
                      {onOpenCuaForNode && (
                        <button
                          type="button"
                          className="ui-btn ui-btn-selected ui-btn-xs"
                          data-testid={`node-open-cua-btn-${node.id}`}
                          disabled={!online}
                          onClick={() => onOpenCuaForNode(node.id)}
                          title={online ? "打开该节点的远程桌面 / 移动设备 CUA 控制台" : "节点离线，无法打开 CUA 控制台"}
                          style={{ whiteSpace: "nowrap" }}
                        >
                          <Monitor size={12} />
                          <span>远程桌面 CUA</span>
                        </button>
                      )}
                      {online && (
                        <button
                          type="button"
                          className="ui-btn ui-btn-xs"
                          data-testid={`node-doctor-btn-${node.id}`}
                          onClick={() => setDoctorModalNodeId(node.id)}
                          title="运行远程节点诊断 (Doctor)"
                          style={{ whiteSpace: "nowrap" }}
                        >
                          <Stethoscope size={12} />
                          <span>节点体检 (Doctor)</span>
                        </button>
                      )}
                      {onOpenTerminalForNode && (
                        <button
                          type="button"
                          className="ui-btn ui-btn-xs"
                          disabled={!online}
                          onClick={() => onOpenTerminalForNode(node.id)}
                        >
                          <Terminal size={12} />
                          <span>终端</span>
                        </button>
                      )}
                      {!online && (
                        <button
                          type="button"
                          className="ui-btn ui-btn-danger-ghost ui-btn-xs"
                          disabled={deletingNodeId === node.id}
                          onClick={() => void handleDeleteOfflineNode(node)}
                          title="删除废弃离线节点"
                        >
                          <Trash2 size={12} />
                          <span>{deletingNodeId === node.id ? "删除中..." : "删除离线节点"}</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Crisp CPU / Memory Thin Progress Bars */}
                  {(hasCpu || memMetric) && (
                    <div className="v2-node-metrics" data-testid={`node-metrics-${node.id}`}>
                      {hasCpu && (
                        <div className="v2-node-metric-item" title={`CPU 负载 ${node.cpuLoadPct!.toFixed(1)}%`}>
                          <div className="v2-node-metric-head">
                            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                              <Cpu size={11} /> CPU
                            </span>
                            <span className="mono" style={{ fontWeight: 600, color: "var(--text-primary)" }}>
                              {cpuPct}%
                            </span>
                          </div>
                          <div className="v2-progress-track">
                            <div
                              className="v2-progress-fill"
                              data-level={cpuLevel}
                              style={{ width: `${cpuPct}%` }}
                            />
                          </div>
                        </div>
                      )}
                      {memMetric && (
                        <div className="v2-node-metric-item" title={memMetric.tooltip}>
                          <div className="v2-node-metric-head">
                            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                              <HardDrive size={11} /> 内存
                            </span>
                            <span
                              className="mono"
                              data-testid={`node-memory-value-${node.id}`}
                              style={{ fontWeight: 600, color: "var(--text-primary)", whiteSpace: "nowrap" }}
                            >
                              {memMetric.label}
                            </span>
                          </div>
                          {memMetric.hasTotal && memMetric.pct !== null && (
                            <div className="v2-progress-track">
                              <div
                                className="v2-progress-fill"
                                data-testid={`node-memory-bar-${node.id}`}
                                data-memory-pct={memMetric.pct}
                                data-level={memMetric.level}
                                style={{
                                  width: `${memMetric.pct}%`,
                                  ...(memMetric.level === "normal"
                                    ? { background: "var(--accent-teal)" }
                                    : {}),
                                }}
                              />
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Compact Capability Icon Row */}
                  <div className="v2-node-cap-row">
                    {node.capabilities.acpProviders.map((p) => (
                      <span key={p} className="ui-badge ui-badge-accent mono">
                        {p}
                      </span>
                    ))}
                    <span className="ui-badge" title={`OS 沙箱: ${node.capabilities.osSandbox} · CoW: ${node.capabilities.cow}`}>
                      <Shield size={11} /> {node.capabilities.osSandbox}
                    </span>
                    <span className={`ui-badge ${node.capabilities.herdrCore ? "ui-badge-ok" : ""}`} title="终端 PTY 能力">
                      <Terminal size={11} /> {node.capabilities.herdrCore ? "PTY (hc)" : "PTY"}
                    </span>
                    {node.capabilities.agentBrowser && (
                      <span className="ui-badge ui-badge-ok" title="远程浏览器接管就绪">
                        <Globe size={11} /> Browser
                      </span>
                    )}
                    {node.capabilities.desktopCua?.available && (
                      <span className="ui-badge ui-badge-ok" title="桌面自动化 CUA 就绪">
                        <Monitor size={11} /> CUA
                      </span>
                    )}
                  </div>

                  {/* Allowed roots */}
                  {node.allowedRoots && node.allowedRoots.length > 0 && (
                    <div>
                      <div style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-muted)", marginBottom: 4 }}>
                        允许访问根目录 (allowedRoots)
                      </div>
                      <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                        {node.allowedRoots.map((root) => (
                          <div
                            key={root}
                            className="mono"
                            title={root}
                            style={{
                              fontSize: 11.5,
                              padding: "4px 8px",
                              borderRadius: "var(--radius-sm)",
                              background: "var(--bg-subtle)",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {root}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Read-only protected roots */}
                  {node.readOnlyRoots && node.readOnlyRoots.length > 0 && (
                    <div data-testid={`node-readonly-roots-${node.id}`}>
                      <div
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 4,
                          fontSize: 11.5,
                          fontWeight: 600,
                          color: "var(--text-muted)",
                          marginBottom: 4,
                        }}
                      >
                        <Lock size={11} color="var(--status-warn)" />
                        <span>只读保护路径 (readOnlyRoots)</span>
                      </div>
                      <div className="v2-node-ro-list">
                        {node.readOnlyRoots.map((root) => (
                          <div key={root} className="v2-node-ro-pill mono" title={`只读保护路径：${root}`}>
                            <span className="v2-node-ro-pill-path">
                              <Shield size={11} color="var(--status-warn)" style={{ flexShrink: 0 }} />
                              <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{root}</span>
                            </span>
                            <span className="v2-node-ro-tag">只读</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Active running sessions on this node — 1-click jump */}
                  {activeNodeSessions.length > 0 && (
                    <div data-testid={`node-active-sessions-${node.id}`}>
                      <div
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 4,
                          fontSize: 11.5,
                          fontWeight: 600,
                          color: "var(--text-muted)",
                          marginBottom: 5,
                        }}
                      >
                        <Activity size={11} color="var(--accent-primary)" />
                        <span>活跃会话 ({activeNodeSessions.length})</span>
                      </div>
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                        {activeNodeSessions.slice(0, 6).map((sess) => {
                          const label = sanitizeSessionTitle(sess.title ?? "") || sess.id;
                          const needsAttention =
                            sess.status === "awaiting_approval" || sess.derivedState === "needs_you";
                          return onOpenSession ? (
                            <button
                              key={sess.id}
                              type="button"
                              className="v2-node-session-chip"
                              data-testid={`node-session-chip-${sess.id}`}
                              title={`跳转到会话：${label} (${sess.id})`}
                              onClick={() => onOpenSession(sess.id)}
                            >
                              <span
                                style={{
                                  width: 6,
                                  height: 6,
                                  borderRadius: 999,
                                  flexShrink: 0,
                                  background: needsAttention
                                    ? "var(--status-warn)"
                                    : "var(--status-ok)",
                                }}
                              />
                              <span className="v2-node-session-chip-label">{label}</span>
                            </button>
                          ) : (
                            <span
                              key={sess.id}
                              className="ui-badge"
                              data-testid={`node-session-chip-${sess.id}`}
                            >
                              {label}
                            </span>
                          );
                        })}
                        {activeNodeSessions.length > 6 && (
                          <span className="ui-badge mono">+{activeNodeSessions.length - 6}</span>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Registered Projects on this node — clickable project chips */}
                  {nodeProjects.length > 0 && (
                    <div>
                      <div style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-muted)", marginBottom: 5 }}>
                        已登记项目 ({nodeProjects.length})
                      </div>
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                        {nodeProjects.map((proj) =>
                          onOpenProject ? (
                            <button
                              key={proj.id}
                              type="button"
                              className="ui-btn ui-btn-xs"
                              style={{ borderRadius: 999, height: 22, padding: "0 8px", fontSize: 11.5 }}
                              onClick={() => onOpenProject(proj.id)}
                            >
                              <FolderGit2 size={11} style={{ color: "var(--accent-teal)" }} />
                              <span>{proj.name}</span>
                            </button>
                          ) : (
                            <span key={proj.id} className="ui-badge">
                              <FolderGit2 size={11} /> {proj.name}
                            </span>
                          ),
                        )}
                      </div>
                    </div>
                  )}

                  {/* Collapsible Agent CLI Versions & Safe Update Guidance */}
                  <NodeCliVersionsSection
                    hubUrl={hubUrl}
                    nodeId={node.id}
                    nodeDisplayName={formatNodeDisplay(node)}
                    online={online}
                    report={cliReportsByNode[node.id]}
                    loading={cliFleetLoading || cliNodeLoadingId === node.id}
                    onRefreshNode={handleRefreshSingleNodeCliVersions}
                  />

                  {/* Collapsible macOS Desktop CUA Permission Drawer — keeps all OS node cards aligned in height */}
                  {node.platform === "darwin" && (
                    <div
                      className="v2-node-cua-accordion"
                      style={{ marginTop: "auto" }}
                      data-testid={`node-macos-cua-accordion-${node.id}`}
                    >
                      <button
                        type="button"
                        className="v2-node-cua-trigger"
                        aria-expanded={cuaExpanded}
                        onClick={() =>
                          setExpandedCuaNodeIds((prev) => ({ ...prev, [node.id]: !prev[node.id] }))
                        }
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                          <Monitor size={12} color="var(--accent-primary)" />
                          <span>macOS 桌面控制权限</span>
                          <span
                            data-testid={`node-macos-cua-badge-${node.id}`}
                            data-cua-status={cuaBadge.status}
                            className={`ui-badge ${cuaBadge.badgeClass}`}
                            style={{ fontSize: 10 }}
                          >
                            {cuaBadge.label}
                          </span>
                        </span>
                        {cuaExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                      </button>
                      {cuaExpanded && (
                        <div style={{ padding: 10, borderTop: "1px solid var(--border-hairline)", background: "var(--bg-surface)" }}>
                          <MacOsCuaPermissionPanel
                            hubUrl={hubUrl}
                            node={node}
                            compact
                            onRefreshNodes={onRefreshNodes}
                          />
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
            </div>
          )}
        </div>
      </div>

      <NodeDoctorModal
        open={Boolean(doctorModalNode)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setDoctorModalNodeId(null);
        }}
        hubUrl={hubUrl}
        node={doctorModalNode}
        onRefreshNodes={onRefreshNodes}
      />
    </div>
  );
}
