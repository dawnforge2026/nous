import { useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { toast } from "sonner";
import { X } from "lucide-react";
import {
  formatPlatformShort,
  hubFetch,
  type BotSummary,
  type NodeSummary,
  type ProjectSummary,
} from "../lib/api.js";

interface CreateBotDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hubUrl: string;
  nodes: NodeSummary[];
  onCreated: (bot: BotSummary) => void;
}

export function CreateBotDialog({
  open,
  onOpenChange,
  hubUrl,
  nodes,
  onCreated,
}: CreateBotDialogProps) {
  const [name, setName] = useState("");
  const [nodeId, setNodeId] = useState(nodes[0]?.id ?? "");
  const [provider, setProvider] = useState("agy-acp");
  const [model, setModel] = useState("gemini-2.5-pro");
  const [effort, setEffort] = useState<"low" | "medium" | "high" | "xhigh">("medium");
  const [permissionPolicy, setPermissionPolicy] = useState<"L0" | "L1" | "L2">("L1");
  const [homeDir, setHomeDir] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const effectiveNodeId = nodeId || nodes[0]?.id || "";
  const selectedNode = nodes.find((n) => n.id === effectiveNodeId);
  const suggestedRoot = selectedNode?.allowedRoots?.[0] || "/tmp";

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim() || !effectiveNodeId) {
      toast.error("请填写 Bot 名称并选择执行节点");
      return;
    }
    setSubmitting(true);
    try {
      const res = await hubFetch<{ bot: BotSummary }>(hubUrl, "/api/v1/bots", {
        method: "POST",
        body: JSON.stringify({
          name: name.trim(),
          defaultNodeId: effectiveNodeId,
          defaultProvider: provider.trim(),
          defaultModel: model.trim(),
          defaultEffort: effort,
          permissionPolicy,
          homeDir: homeDir.trim() || suggestedRoot,
        }),
      });
      toast.success(`已创建 Bot "${res.bot.name}"`);
      setName("");
      setHomeDir("");
      onOpenChange(false);
      onCreated(res.bot);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "创建 Bot 失败");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="radix-overlay" />
        <Dialog.Content className="radix-content">
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
            <Dialog.Title style={{ margin: 0, fontSize: 16, fontWeight: 650 }}>新建 Bot 角色</Dialog.Title>
            <Dialog.Close asChild>
              <button type="button" className="ui-btn ui-btn-ghost ui-btn-xs">
                <X size={15} />
              </button>
            </Dialog.Close>
          </div>
          <form onSubmit={(e) => void handleSubmit(e)} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div>
              <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>名称</label>
              <input
                className="ui-input"
                placeholder="例如：架构师 / 前端助手 / QA 巡检"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
              />
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
              <div>
                <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>默认执行节点</label>
                <select className="ui-select" value={effectiveNodeId} onChange={(e) => setNodeId(e.target.value)}>
                  {nodes.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.name} ({formatPlatformShort(n.platform)})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>Provider</label>
                <input
                  className="ui-input mono"
                  value={provider}
                  onChange={(e) => setProvider(e.target.value)}
                  placeholder="agy-acp / claude-acp / codex-acp"
                />
              </div>
              <div>
                <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>默认 Model</label>
                <input className="ui-input mono" value={model} onChange={(e) => setModel(e.target.value)} />
              </div>
              <div>
                <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>Effort / 权限</label>
                <div style={{ display: "flex", gap: 6 }}>
                  <select
                    className="ui-select mono"
                    value={effort}
                    onChange={(e) => setEffort(e.target.value as "low" | "medium" | "high" | "xhigh")}
                  >
                    <option value="low">low</option>
                    <option value="medium">medium</option>
                    <option value="high">high</option>
                    <option value="xhigh">xhigh</option>
                  </select>
                  <select
                    className="ui-select mono"
                    value={permissionPolicy}
                    onChange={(e) => setPermissionPolicy(e.target.value as "L0" | "L1" | "L2")}
                  >
                    <option value="L0">L0</option>
                    <option value="L1">L1</option>
                    <option value="L2">L2</option>
                  </select>
                </div>
              </div>
            </div>
            <div>
              <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                默认工作目录 (homeDir)
              </label>
              <input
                className="ui-input mono"
                value={homeDir}
                onChange={(e) => setHomeDir(e.target.value)}
                placeholder={suggestedRoot}
              />
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 6 }}>
              <Dialog.Close asChild>
                <button type="button" className="ui-btn ui-btn-sm">
                  取消
                </button>
              </Dialog.Close>
              <button type="submit" className="ui-btn ui-btn-primary ui-btn-sm" disabled={submitting}>
                {submitting ? "创建中..." : "创建 Bot"}
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

interface CreateProjectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hubUrl: string;
  nodes: NodeSummary[];
  bots: BotSummary[];
  onCreated: (project: ProjectSummary) => void;
}

export function CreateProjectDialog({
  open,
  onOpenChange,
  hubUrl,
  nodes,
  bots,
  onCreated,
}: CreateProjectDialogProps) {
  const [name, setName] = useState("");
  const [nodeId, setNodeId] = useState(nodes[0]?.id ?? "");
  const [repoPath, setRepoPath] = useState("");
  const [defaultBranch, setDefaultBranch] = useState("main");
  const [defaultBotId, setDefaultBotId] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const effectiveNodeId = nodeId || nodes[0]?.id || "";
  const selectedNode = nodes.find((n) => n.id === effectiveNodeId);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim() || !effectiveNodeId || !repoPath.trim()) {
      toast.error("请填写项目名称、所属节点与 Git 仓库路径");
      return;
    }
    setSubmitting(true);
    try {
      const res = await hubFetch<{ project: ProjectSummary }>(hubUrl, "/api/v1/projects", {
        method: "POST",
        body: JSON.stringify({
          name: name.trim(),
          nodeId: effectiveNodeId,
          repoPath: repoPath.trim(),
          defaultBranch: defaultBranch.trim() || "main",
          defaultBotId: defaultBotId || null,
        }),
      });
      toast.success(`已登记项目 "${res.project.name}"`);
      setName("");
      setRepoPath("");
      onOpenChange(false);
      onCreated(res.project);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "添加项目失败");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="radix-overlay" />
        <Dialog.Content className="radix-content">
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
            <Dialog.Title style={{ margin: 0, fontSize: 16, fontWeight: 650 }}>添加 Git 项目仓库</Dialog.Title>
            <Dialog.Close asChild>
              <button type="button" className="ui-btn ui-btn-ghost ui-btn-xs">
                <X size={15} />
              </button>
            </Dialog.Close>
          </div>
          <form onSubmit={(e) => void handleSubmit(e)} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div>
              <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>项目名称</label>
              <input
                className="ui-input"
                placeholder="例如：my-service / mobile-app"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
              />
            </div>
            <div>
              <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>所在主机节点</label>
              <select className="ui-select" value={effectiveNodeId} onChange={(e) => setNodeId(e.target.value)}>
                {nodes.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.name} ({formatPlatformShort(n.platform)} · {n.status})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                节点本地 Git 仓库绝对路径
              </label>
              <input
                className="ui-input mono"
                placeholder={selectedNode?.allowedRoots?.[0] ? `${selectedNode.allowedRoots[0]}/my-repo` : "/path/to/repo"}
                value={repoPath}
                onChange={(e) => setRepoPath(e.target.value)}
                required
              />
              {selectedNode?.allowedRoots && selectedNode.allowedRoots.length > 0 && (
                <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 4 }}>
                  须位于 allowedRoots 内：<span className="mono">{selectedNode.allowedRoots.join(", ")}</span>
                </div>
              )}
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
              <div>
                <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>默认基线分支</label>
                <input
                  className="ui-input mono"
                  value={defaultBranch}
                  onChange={(e) => setDefaultBranch(e.target.value)}
                />
              </div>
              <div>
                <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>默认负责 Bot</label>
                <select className="ui-select" value={defaultBotId} onChange={(e) => setDefaultBotId(e.target.value)}>
                  <option value="">自动匹配节点 Bot</option>
                  {bots.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 6 }}>
              <Dialog.Close asChild>
                <button type="button" className="ui-btn ui-btn-sm">
                  取消
                </button>
              </Dialog.Close>
              <button type="submit" className="ui-btn ui-btn-primary ui-btn-sm" disabled={submitting}>
                {submitting ? "校验并添加中..." : "添加项目"}
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
