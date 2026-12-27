import { useState } from "react";
import { Check, ExternalLink, Globe, Laptop, Server } from "lucide-react";
import { toast } from "sonner";
import type { NodeSummary } from "../lib/api.js";
import {
  saveLinkOpenPolicy,
  saveNodeSshHostAlias,
  useLinkOpenPolicy,
  useNodeSshHostAliases,
  type LinkOpenPolicy,
} from "../lib/link-policy.js";

export interface LinkAndPreviewPrefsCardProps {
  nodes?: NodeSummary[];
}

export function LinkAndPreviewPrefsCard({ nodes = [] }: LinkAndPreviewPrefsCardProps) {
  const policy = useLinkOpenPolicy();
  const sshAliases = useNodeSshHostAliases();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [savedNodeId, setSavedNodeId] = useState<string | null>(null);

  function handleSelectPolicy(next: LinkOpenPolicy) {
    saveLinkOpenPolicy(next);
    toast.success(
      next === "system_browser"
        ? "已切换：所有链接默认在系统浏览器打开"
        : "已切换：本地/远端开发预览用右侧内置预览，外部链接用系统浏览器",
    );
  }

  function handleSaveAlias(nodeId: string) {
    const value = (drafts[nodeId] ?? sshAliases[nodeId] ?? "").trim();
    if (value && /[\s\x00-\x1f\x7f]/.test(value)) {
      toast.error("SSH Host 别名不能包含空格或控制字符");
      return;
    }
    saveNodeSshHostAlias(nodeId, value);
    setDrafts((prev) => {
      const next = { ...prev };
      delete next[nodeId];
      return next;
    });
    setSavedNodeId(nodeId);
    toast.success(value ? `已保存节点 SSH 别名：${value}` : "已清除节点 SSH 别名");
    window.setTimeout(() => {
      setSavedNodeId((prev) => (prev === nodeId ? null : prev));
    }, 1600);
  }

  return (
    <section
      className="v2-settings-card nous-card"
      data-testid="link-and-preview-prefs-card"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 14,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <Globe size={16} color="var(--accent-primary)" />
        <div>
          <h3 style={{ margin: 0, fontSize: 14, fontWeight: 650 }}>链接打开与远端预览</h3>
          <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
            控制对话中网页链接的默认打开方式，以及远端节点文件在 VS Code Remote-SSH 中的主机映射。
          </div>
        </div>
      </div>

      {/* Link Open Policy Selector */}
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <div style={{ fontSize: 12.5, fontWeight: 600 }}>链接默认打开策略</div>
        <div style={{ display: "grid", gap: 8, gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))" }}>
          <button
            type="button"
            data-testid="link-policy-system-browser"
            aria-pressed={policy === "system_browser"}
            onClick={() => handleSelectPolicy("system_browser")}
            style={{
              textAlign: "left",
              padding: "10px 12px",
              borderRadius: "var(--radius-md)",
              border:
                policy === "system_browser"
                  ? "1.5px solid var(--accent-primary)"
                  : "1px solid var(--border-hairline)",
              background:
                policy === "system_browser" ? "var(--accent-soft)" : "var(--bg-subtle)",
              cursor: "pointer",
              display: "flex",
              flexDirection: "column",
              gap: 4,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 650 }}>
              <ExternalLink size={13} color="var(--accent-primary)" />
              <span>系统浏览器打开</span>
              <span className="ui-badge ui-badge-ok" style={{ fontSize: 10 }}>
                推荐
              </span>
            </div>
            <div style={{ fontSize: 11.5, color: "var(--text-muted)", lineHeight: 1.5 }}>
              所有 http(s) 链接在系统默认浏览器打开，完整复用登录态、SSO 与扩展；远端节点的 localhost 服务自动经由 Hub 安全代理访问。
            </div>
          </button>

          <button
            type="button"
            data-testid="link-policy-builtin-dev-preview"
            aria-pressed={policy === "builtin_for_dev_preview"}
            onClick={() => handleSelectPolicy("builtin_for_dev_preview")}
            style={{
              textAlign: "left",
              padding: "10px 12px",
              borderRadius: "var(--radius-md)",
              border:
                policy === "builtin_for_dev_preview"
                  ? "1.5px solid var(--accent-primary)"
                  : "1px solid var(--border-hairline)",
              background:
                policy === "builtin_for_dev_preview" ? "var(--accent-soft)" : "var(--bg-subtle)",
              cursor: "pointer",
              display: "flex",
              flexDirection: "column",
              gap: 4,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 650 }}>
              <Laptop size={13} color="var(--accent-primary)" />
              <span>开发预览使用右侧内置预览</span>
            </div>
            <div style={{ fontSize: 11.5, color: "var(--text-muted)", lineHeight: 1.5 }}>
              外部网址仍在系统浏览器打开，localhost / 127.0.0.1 开发服务优先在右侧「预览 → 网页」标签页打开（远端节点自动走 Hub 代理）。
            </div>
          </button>
        </div>
      </div>

      {/* Per-Node SSH Host Aliases for VS Code Remote-SSH */}
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <div style={{ fontSize: 12.5, fontWeight: 600 }}>
            节点 SSH Host 别名（用于 VS Code Remote-SSH）
          </div>
          <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
            对应 <code className="mono">~/.ssh/config</code> 中的 Host 名称
          </span>
        </div>

        {nodes.length === 0 ? (
          <div
            style={{
              padding: "10px 12px",
              borderRadius: "var(--radius-sm)",
              border: "1px solid var(--border-hairline)",
              background: "var(--bg-subtle)",
              fontSize: 12,
              color: "var(--text-muted)",
            }}
          >
            暂无已连接的集群节点。节点上线后可在此为远端主机配置 SSH Host 别名，实现文件预览一键直达 VS Code Remote-SSH。
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {nodes.map((node) => {
              const currentSaved = sshAliases[node.id] ?? "";
              const value = drafts[node.id] !== undefined ? drafts[node.id]! : currentSaved;
              const dirty = value.trim() !== currentSaved;
              return (
                <div
                  key={node.id}
                  data-testid={`node-ssh-alias-row-${node.id}`}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    flexWrap: "wrap",
                    padding: "8px 10px",
                    borderRadius: "var(--radius-sm)",
                    border: "1px solid var(--border-hairline)",
                    background: "var(--bg-subtle)",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 140, flex: "0 1 180px" }}>
                    <Server size={13} color="var(--text-muted)" style={{ flexShrink: 0 }} />
                    <span style={{ fontSize: 12.5, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {node.name || node.id}
                    </span>
                    <span className="ui-badge mono" style={{ fontSize: 10 }}>
                      {node.platform}
                    </span>
                  </div>
                  <input
                    type="text"
                    className="ui-input mono"
                    aria-label={`${node.name || node.id} SSH Host 别名`}
                    placeholder="例如 dev-linux-01 或 user@10.0.0.12"
                    value={value}
                    onChange={(e) =>
                      setDrafts((prev) => ({ ...prev, [node.id]: e.target.value }))
                    }
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        handleSaveAlias(node.id);
                      }
                    }}
                    style={{ flex: "1 1 200px", height: 28, padding: "0 8px", fontSize: 12 }}
                  />
                  <button
                    type="button"
                    className={`ui-btn ui-btn-xs ${dirty ? "ui-btn-primary" : ""}`}
                    onClick={() => handleSaveAlias(node.id)}
                    style={{ height: 28, flexShrink: 0 }}
                  >
                    {savedNodeId === node.id ? <Check size={12} /> : null}
                    <span>{savedNodeId === node.id ? "已保存" : "保存"}</span>
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
