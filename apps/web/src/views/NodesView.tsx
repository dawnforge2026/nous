import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  Check,
  Copy,
  Cpu,
  FolderGit2,
  HardDrive,
  KeyRound,
  RefreshCw,
  Server,
  Shield,
  Tag,
  Terminal,
  Trash2,
} from "lucide-react";
import {
  deleteNode,
  formatNodeDisplay,
  formatRelativeTime,
  HubApiError,
  hubFetch,
  type NodeSummary,
  type ProjectSummary,
} from "../lib/api.js";
import { copyTextToClipboard, macDragRegionProps } from "../lib/platform.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import { MacOsCuaPermissionPanel } from "../components/MacOsCuaPermissionPanel.js";

export interface NodesViewProps {
  hubUrl: string;
  nodes: NodeSummary[];
  projects: ProjectSummary[];
  /** True only on macOS Overlay titlebar; Windows/Linux never attach in-page drag regions. */
  isMacOverlay?: boolean;
  /** Optional left clearance (px) for macOS Overlay traffic lights when sidebar is collapsed. */
  topBarLeftInset?: number;
  onOpenTerminalForNode: (nodeId: string) => void;
  onOpenProject?: (projectId: string) => void;
  onRefreshNodes?: () => void;
}

function formatMemoryMb(mb: number): string {
  if (!Number.isFinite(mb) || mb < 0) return "0 MB";
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${Math.round(mb)} MB`;
}

export function NodesView({
  hubUrl,
  nodes,
  projects,
  isMacOverlay = false,
  topBarLeftInset = 0,
  onOpenTerminalForNode,
  onOpenProject,
  onRefreshNodes,
}: NodesViewProps) {
  const confirm = useConfirm();
  const dragProps = macDragRegionProps(Boolean(isMacOverlay));

  const [minting, setMinting] = useState(false);
  const [deletingNodeId, setDeletingNodeId] = useState<string | null>(null);
  const [enrollData, setEnrollData] = useState<{ token: string; expiresAt: number; wsNodeUrl: string } | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [, setHeartbeatTick] = useState(0);

  // Ref-stabilized callback ensures 60fps streaming re-renders NEVER reset or starve the 15s polling timer (PR-A-P0-8)
  const onRefreshNodesRef = useRef(onRefreshNodes);
  onRefreshNodesRef.current = onRefreshNodes;

  useEffect(() => {
    const timer = window.setInterval(() => {
      setHeartbeatTick((t) => t + 1);
      onRefreshNodesRef.current?.();
    }, 15_000);
    return () => window.clearInterval(timer);
  }, []);

  async function handleMintEnrollToken() {
    setMinting(true);
    try {
      const res = await hubFetch<{ token: string; expiresAt: number; wsNodeUrl: string }>(
        hubUrl,
        "/api/v1/nodes/enroll-token",
        {
          method: "POST",
          body: JSON.stringify({ ttlSeconds: 600 }),
        },
      );
      setEnrollData(res);
      toast.success("已生成 10 分钟有效的新节点配对凭证");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "生成配对凭证失败");
    } finally {
      setMinting(false);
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
          {enrollData && (
            <div
              style={{
                border: "1px solid var(--accent-primary)",
                borderRadius: "var(--radius-md)",
                padding: 14,
                background: "var(--accent-soft)",
                display: "flex",
                flexDirection: "column",
                gap: 8,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 12.5, gap: 8, flexWrap: "wrap" }}>
                <strong>在新机器上运行以下命令接入当前 Hub（10 分钟内单次有效）</strong>
                <button type="button" className="ui-btn ui-btn-xs" onClick={() => void handleCopyCmd()}>
                  {copiedCmd ? <Check size={12} /> : <Copy size={12} />}
                  <span>{copiedCmd ? "已复制" : "复制命令"}</span>
                </button>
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
                }}
              >
                {enrollCmd}
              </pre>
            </div>
          )}

          {/* Node Cards Grid — responsive minmax(min(100%, 340px), 1fr) eliminates 960px clipping (P1-15) */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 340px), 1fr))",
              gap: 14,
            }}
          >
            {nodes.map((node) => {
              const nodeProjects = projects.filter((p) => p.nodeId === node.id);
              const online = node.status === "online";
              const hasCpu = typeof node.cpuLoadPct === "number" && Number.isFinite(node.cpuLoadPct);
              const hasMem = typeof node.memoryUsedMb === "number" && Number.isFinite(node.memoryUsedMb);
              const cleanVersion = node.agentVersion?.trim();
              const cpuBadgeClass =
                hasCpu && node.cpuLoadPct! >= 95
                  ? "ui-badge-danger"
                  : hasCpu && node.cpuLoadPct! >= 80
                    ? "ui-badge-warn"
                    : "";

              return (
                <div
                  key={node.id}
                  style={{
                    border: "1px solid var(--border-hairline)",
                    borderRadius: "var(--radius-md)",
                    padding: 16,
                    background: "var(--bg-surface)",
                    boxShadow: "var(--shadow-xs)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 12,
                    minWidth: 0,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10 }}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <span className={`status-dot ${online ? "online" : "offline"}`} />
                        <strong style={{ fontSize: 14.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {formatNodeDisplay(node)}
                        </strong>
                        <span className="ui-badge mono">{node.arch}</span>
                        {cleanVersion && (
                          <span className="ui-badge mono" title={`Node Agent 版本 ${cleanVersion}`}>
                            <Tag size={10} />
                            <span>{cleanVersion.startsWith("v") ? cleanVersion : `v${cleanVersion}`}</span>
                          </span>
                        )}
                      </div>
                      <div className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 3 }}>
                        {node.id} · 心跳 {formatRelativeTime(node.lastHeartbeat)}
                      </div>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                      <button
                        type="button"
                        className="ui-btn ui-btn-xs"
                        disabled={!online}
                        onClick={() => onOpenTerminalForNode(node.id)}
                      >
                        <Terminal size={12} />
                        <span>终端</span>
                      </button>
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

                  {/* Runtime Telemetry Badges: CPU Load & Memory Usage (PR-C-6) */}
                  {(hasCpu || hasMem) && (
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                      {hasCpu && (
                        <span
                          className={`ui-badge mono ${cpuBadgeClass}`}
                          title={`CPU 负载 ${node.cpuLoadPct!.toFixed(1)}%`}
                        >
                          <Cpu size={11} />
                          <span>CPU {Math.round(node.cpuLoadPct!)}%</span>
                        </span>
                      )}
                      {hasMem && (
                        <span
                          className="ui-badge mono"
                          title={`内存占用 ${Math.round(node.memoryUsedMb!)} MB`}
                        >
                          <HardDrive size={11} />
                          <span>内存 {formatMemoryMb(node.memoryUsedMb!)}</span>
                        </span>
                      )}
                    </div>
                  )}

                  {/* Capabilities */}
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                    {node.capabilities.acpProviders.map((p) => (
                      <span key={p} className="ui-badge ui-badge-accent mono">
                        {p}
                      </span>
                    ))}
                    <span className="ui-badge">
                      <Shield size={11} /> 沙箱: {node.capabilities.osSandbox}
                    </span>
                    <span className="ui-badge">CoW: {node.capabilities.cow}</span>
                    <span className={`ui-badge ${node.capabilities.herdrCore ? "ui-badge-ok" : ""}`}>
                      {node.capabilities.herdrCore ? "PTY (hc) 就绪" : "PTY (内置) 就绪"}
                    </span>
                    {node.capabilities.agentBrowser && <span className="ui-badge ui-badge-ok">Browser 就绪</span>}
                    {node.capabilities.desktopCua?.available && (
                      <span className="ui-badge ui-badge-ok">Desktop CUA 就绪</span>
                    )}
                  </div>

                  {/* macOS Desktop CUA Permission Status & One-Click Guide (hidden on Windows/Linux nodes) */}
                  {node.platform === "darwin" && (
                    <MacOsCuaPermissionPanel
                      hubUrl={hubUrl}
                      node={node}
                      compact
                      onRefreshNodes={onRefreshNodes}
                    />
                  )}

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

                  {/* Registered Projects on this node — clickable project chips (P1-15) */}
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
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
