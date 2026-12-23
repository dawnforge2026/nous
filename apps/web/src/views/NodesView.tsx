import { useState } from "react";
import { toast } from "sonner";
import {
  Check,
  Copy,
  FolderGit2,
  KeyRound,
  Server,
  Shield,
  Terminal,
} from "lucide-react";
import {
  formatPlatformShort,
  formatRelativeTime,
  hubFetch,
  type NodeSummary,
  type ProjectSummary,
} from "../lib/api.js";

interface NodesViewProps {
  hubUrl: string;
  nodes: NodeSummary[];
  projects: ProjectSummary[];
  onOpenTerminalForNode: (nodeId: string) => void;
}

export function NodesView({ hubUrl, nodes, projects, onOpenTerminalForNode }: NodesViewProps) {
  const [minting, setMinting] = useState(false);
  const [enrollData, setEnrollData] = useState<{ token: string; expiresAt: number; wsNodeUrl: string } | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);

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

  const enrollCmd = enrollData
    ? `nous node pair --hub ${enrollData.wsNodeUrl} --enroll-token ${enrollData.token}`
    : "";

  async function handleCopyCmd() {
    if (!enrollCmd) return;
    try {
      await navigator.clipboard.writeText(enrollCmd);
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 1600);
    } catch {
      toast.error("复制失败");
    }
  }

  const onlineCount = nodes.filter((n) => n.status === "online").length;

  return (
    <div style={{ height: "100%", overflowY: "auto", padding: "24px 28px" }}>
      <div style={{ maxWidth: 920, margin: "0 auto", display: "flex", flexDirection: "column", gap: 20 }}>
        {/* Header */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
          <div>
            <h1 style={{ margin: 0, fontSize: 20, fontWeight: 650, display: "flex", alignItems: "center", gap: 9 }}>
              <Server size={20} color="var(--accent-primary)" />
              <span>主机与执行节点 ({onlineCount}/{nodes.length} 在线)</span>
            </h1>
            <p style={{ margin: "4px 0 0", fontSize: 13, color: "var(--text-muted)" }}>
              实时查看跨平台 Mac / Ubuntu / Windows 节点能力矩阵、允许目录与已挂载仓库。
            </p>
          </div>
          <button
            type="button"
            className="ui-btn ui-btn-primary ui-btn-sm"
            disabled={minting}
            onClick={() => void handleMintEnrollToken()}
          >
            <KeyRound size={14} />
            <span>{minting ? "生成中..." : "生成新节点配对 Token"}</span>
          </button>
        </div>

        {/* Enroll Command Box */}
        {enrollData && (
          <div
            style={{
              border: "1px solid var(--accent-primary)",
              borderRadius: 12,
              padding: 14,
              background: "var(--accent-soft)",
              display: "flex",
              flexDirection: "column",
              gap: 8,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 12.5 }}>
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
                borderRadius: 8,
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

        {/* Node Cards Grid */}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(380px, 1fr))", gap: 14 }}>
          {nodes.map((node) => {
            const nodeProjects = projects.filter((p) => p.nodeId === node.id);
            const online = node.status === "online";
            return (
              <div
                key={node.id}
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: 13,
                  padding: 16,
                  background: "var(--bg-surface)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 12,
                }}
              >
                <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10 }}>
                  <div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <span className={`status-dot ${online ? "online" : "offline"}`} />
                      <strong style={{ fontSize: 15 }}>{node.name}</strong>
                      <span className="ui-badge mono">
                        {formatPlatformShort(node.platform)} · {node.arch}
                      </span>
                    </div>
                    <div className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 3 }}>
                      {node.id} · 心跳 {formatRelativeTime(node.lastHeartbeat)}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="ui-btn ui-btn-xs"
                    disabled={!online}
                    onClick={() => onOpenTerminalForNode(node.id)}
                  >
                    <Terminal size={12} />
                    <span>终端</span>
                  </button>
                </div>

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
                  {node.capabilities.herdrCore && <span className="ui-badge ui-badge-ok">PTY 就绪</span>}
                  {node.capabilities.agentBrowser && <span className="ui-badge ui-badge-ok">Browser 就绪</span>}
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
                          style={{
                            fontSize: 11.5,
                            padding: "4px 8px",
                            borderRadius: 6,
                            background: "var(--bg-subtle)",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                          }}
                        >
                          {root}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Registered Projects on this node */}
                {nodeProjects.length > 0 && (
                  <div>
                    <div style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-muted)", marginBottom: 4 }}>
                      已登记项目 ({nodeProjects.length})
                    </div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                      {nodeProjects.map((proj) => (
                        <span key={proj.id} className="ui-badge">
                          <FolderGit2 size={11} /> {proj.name}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
