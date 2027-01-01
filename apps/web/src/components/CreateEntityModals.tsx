import { useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { toast } from "sonner";
import { FolderSearch, Layers, Loader2, X } from "lucide-react";
import {
  fetchWorkstreamBlueprints,
  formatByteSize,
  formatNodeDisplay,
  hubFetch,
  SESSION_PERMISSION_MODE_META,
  SESSION_PERMISSION_MODES,
  utf8ByteLength,
  WORKSTREAM_BRIEF_MAX_BYTES,
  WORKSTREAM_PHASE_LABELS,
  type BotSummary,
  type EffortLevel,
  type GitRepoCandidate,
  type NodeSummary,
  type ProjectSummary,
  type ProviderCatalogEntry,
  type SessionPermissionMode,
  type WorkstreamBlueprint,
  type WorkstreamCreateResponse,
  type WorkstreamPhase,
  type WorkstreamRecord,
} from "../lib/api.js";
import { useImeCompositionGuard } from "../lib/ime.js";
import {
  WorkstreamBlueprintPicker,
  applyWorkstreamBlueprintSelection,
  buildCreateWorkstreamRequestBody,
} from "../views/workstream/WorkstreamBlueprintPicker.js";

const FALLBACK_DEFAULT_MODEL_BY_PROVIDER: Record<string, string> = {
  "claude-acp": "claude-sonnet-4-5",
  "codex-acp": "gpt-5.3-codex",
  "agy-acp": "claude-sonnet-4-5",
  "opencode-acp": "claude-sonnet-4-5",
};

interface CreateBotDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hubUrl: string;
  nodes: NodeSummary[];
  projects?: ProjectSummary[];
  onCreated: (bot: BotSummary) => void;
}

export function CreateBotDialog({
  open,
  onOpenChange,
  hubUrl,
  nodes,
  projects = [],
  onCreated,
}: CreateBotDialogProps) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [defaultProjectId, setDefaultProjectId] = useState("");
  const [nodeId, setNodeId] = useState(nodes[0]?.id ?? "");
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState<EffortLevel>("medium");
  const [permissionMode, setPermissionMode] = useState<SessionPermissionMode>("full_access");
  const [allowLifecycleTools, setAllowLifecycleTools] = useState(false);
  const [homeDir, setHomeDir] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [catalog, setCatalog] = useState<ProviderCatalogEntry[]>([]);
  const userEditedModelRef = useRef(false);
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const botIme = useImeCompositionGuard();

  const effectiveNodeId = nodeId || nodes[0]?.id || "";
  const selectedNode = useMemo(
    () => nodes.find((n) => n.id === effectiveNodeId) ?? null,
    [nodes, effectiveNodeId],
  );

  const nodeProviders = useMemo(() => {
    const listed = selectedNode?.capabilities.acpProviders ?? [];
    if (listed.length > 0) return listed;
    if (catalog.length > 0) return catalog.map((c) => c.id);
    return ["claude-acp", "codex-acp", "agy-acp", "pi-acp"];
  }, [selectedNode, catalog]);

  const activeCatalogEntry = useMemo(
    () => catalog.find((c) => c.id === provider) ?? null,
    [catalog, provider],
  );

  // Reset form cleanly ONLY when dialog closes/opens (background node updates must not wipe user input)
  useEffect(() => {
    if (!open) {
      setName("");
      setDescription("");
      setDefaultProjectId("");
      setNodeId(nodesRef.current[0]?.id ?? "");
      setProvider("");
      setModel("");
      setEffort("medium");
      setPermissionMode("full_access");
      setAllowLifecycleTools(false);
      setHomeDir("");
      userEditedModelRef.current = false;
    }
  }, [open]);

  // Fetch provider model catalog once per dialog open (decoupled from node heartbeats)
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void hubFetch<{ providers: ProviderCatalogEntry[] }>(hubUrl, "/api/v1/providers/models")
      .then((res) => {
        if (!cancelled) setCatalog(res.providers ?? []);
      })
      .catch(() => {
        if (!cancelled) setCatalog([]);
      });
    return () => {
      cancelled = true;
    };
  }, [open, hubUrl]);

  // Keep provider & model aligned with node capabilities / loaded catalog unless user manually edited model
  useEffect(() => {
    if (!open) return;
    if (!provider || !nodeProviders.includes(provider)) {
      const nextProv = nodeProviders[0] ?? "claude-acp";
      setProvider(nextProv);
      userEditedModelRef.current = false;
      const entry = catalog.find((c) => c.id === nextProv);
      const catalogDefault =
        entry?.defaultModel && entry.defaultModel !== "default"
          ? entry.defaultModel
          : entry?.models[0]?.id;
      setModel(
        catalogDefault ||
          FALLBACK_DEFAULT_MODEL_BY_PROVIDER[nextProv] ||
          (nextProv === "pi-acp" ? "" : "claude-sonnet-4-5"),
      );
      return;
    }
    const activeDefault =
      activeCatalogEntry?.defaultModel && activeCatalogEntry.defaultModel !== "default"
        ? activeCatalogEntry.defaultModel
        : activeCatalogEntry?.models[0]?.id;
    if (!userEditedModelRef.current && activeDefault && model !== activeDefault) {
      setModel(activeDefault);
    }
  }, [open, nodeProviders, provider, catalog, activeCatalogEntry, model]);

  const suggestedHomeDir = useMemo(() => {
    const root = selectedNode?.allowedRoots?.[0];
    if (root) {
      const sep = selectedNode?.platform === "win32" ? "\\" : "/";
      return `${root.replace(/[\\/]+$/, "")}${sep}workspace`;
    }
    return selectedNode?.platform === "win32" ? "C:\\Users\\you\\workspace" : "~/workspace";
  }, [selectedNode]);

  function handleProviderChange(nextProv: string) {
    setProvider(nextProv);
    userEditedModelRef.current = false;
    const entry = catalog.find((c) => c.id === nextProv);
    const catalogDefault =
      entry?.defaultModel && entry.defaultModel !== "default"
        ? entry.defaultModel
        : entry?.models[0]?.id;
    if (catalogDefault) {
      setModel(catalogDefault);
    } else if (FALLBACK_DEFAULT_MODEL_BY_PROVIDER[nextProv]) {
      setModel(FALLBACK_DEFAULT_MODEL_BY_PROVIDER[nextProv]!);
    } else {
      setModel("");
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting || botIme.isRecentlyComposing()) return;
    if (!name.trim() || !effectiveNodeId) {
      toast.error("请填写 Bot 名称并选择执行节点");
      return;
    }
    const resolvedProvider = provider.trim() || nodeProviders[0] || "claude-acp";
    const resolvedModel =
      model.trim() ||
      (activeCatalogEntry?.defaultModel && activeCatalogEntry.defaultModel !== "default"
        ? activeCatalogEntry.defaultModel
        : activeCatalogEntry?.models[0]?.id) ||
      FALLBACK_DEFAULT_MODEL_BY_PROVIDER[resolvedProvider] ||
      (resolvedProvider === "pi-acp" ? "default" : "claude-sonnet-4-5");
    const resolvedHomeDir = homeDir.trim() || suggestedHomeDir;

    setSubmitting(true);
    try {
      const res = await hubFetch<{ bot: BotSummary }>(hubUrl, "/api/v1/bots", {
        method: "POST",
        body: JSON.stringify({
          name: name.trim(),
          ...(description.trim() ? { description: description.trim() } : {}),
          ...(defaultProjectId ? { defaultProjectId } : {}),
          defaultNodeId: effectiveNodeId,
          defaultProvider: resolvedProvider,
          defaultModel: resolvedModel,
          defaultEffort: effort,
          permissionMode,
          allowLifecycleTools,
          homeDir: resolvedHomeDir,
        }),
      });
      toast.success(`已创建 Bot "${res.bot.name}"`);
      onOpenChange(false);
      onCreated(res.bot);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "创建 Bot 失败");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && submitting) return;
        onOpenChange(next);
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="radix-overlay" />
        <Dialog.Content className="radix-content">
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
            <Dialog.Title style={{ margin: 0, fontSize: 16, fontWeight: 650 }}>新建 Bot 角色</Dialog.Title>
            <Dialog.Close asChild>
              <button type="button" className="ui-btn ui-btn-ghost ui-btn-xs" aria-label="关闭" disabled={submitting}>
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
                {...botIme.compositionProps}
                onKeyDown={(e) => botIme.blockPostCompositionFormEnter(e)}
                onChange={(e) => setName(e.target.value)}
                required
              />
            </div>

            <div>
              <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                职责描述（可选）
              </label>
              <input
                className="ui-input"
                placeholder="供多 Bot 委派发现的简短说明，例如：专注代码审阅与架构把关"
                value={description}
                {...botIme.compositionProps}
                onKeyDown={(e) => botIme.blockPostCompositionFormEnter(e)}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
              <div>
                <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>默认执行节点</label>
                <select className="ui-select" value={effectiveNodeId} onChange={(e) => setNodeId(e.target.value)}>
                  {nodes.length === 0 && <option value="">暂无可用节点</option>}
                  {nodes.map((n) => (
                    <option key={n.id} value={n.id}>
                      {formatNodeDisplay(n)}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>Provider</label>
                <select
                  className="ui-select mono"
                  data-testid="create-bot-provider-select"
                  value={provider}
                  onChange={(e) => handleProviderChange(e.target.value)}
                >
                  {nodeProviders.map((p) => {
                    const entry = catalog.find((c) => c.id === p);
                    return (
                      <option key={p} value={p}>
                        {entry ? `${entry.label} (${p})` : p}
                      </option>
                    );
                  })}
                </select>
              </div>

              <div>
                <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>默认 Model</label>
                <input
                  className="ui-input mono"
                  data-testid="create-bot-model-input"
                  list="create-bot-model-suggestions"
                  value={model}
                  {...botIme.compositionProps}
                  onKeyDown={(e) => botIme.blockPostCompositionFormEnter(e)}
                  onChange={(e) => {
                    userEditedModelRef.current = true;
                    setModel(e.target.value);
                  }}
                  placeholder={
                    (activeCatalogEntry?.defaultModel && activeCatalogEntry.defaultModel !== "default"
                      ? activeCatalogEntry.defaultModel
                      : activeCatalogEntry?.models[0]?.id) ||
                    (provider === "pi-acp" ? "provider/model-id (from models.json)" : "选择或输入模型 ID")
                  }
                />
                {activeCatalogEntry && activeCatalogEntry.models.length > 0 && (
                  <datalist id="create-bot-model-suggestions">
                    {activeCatalogEntry.models.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label}
                      </option>
                    ))}
                  </datalist>
                )}
              </div>

              <div>
                <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>思考强度</label>
                <select
                  className="ui-select mono"
                  value={effort}
                  onChange={(e) => setEffort(e.target.value as EffortLevel)}
                >
                  <option value="off">off</option>
                  <option value="minimal">minimal</option>
                  <option value="low">low</option>
                  <option value="medium">medium</option>
                  <option value="high">high</option>
                  <option value="xhigh">xhigh</option>
                  <option value="max">max</option>
                </select>
              </div>
            </div>

            <div>
              <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                默认会话权限模式 (permissionMode)
              </label>
              <select
                data-testid="create-bot-permission-mode-select"
                className="ui-select"
                value={permissionMode}
                onChange={(e) => setPermissionMode(e.target.value as SessionPermissionMode)}
              >
                {SESSION_PERMISSION_MODES.map((mode) => (
                  <option key={mode} value={mode}>
                    {SESSION_PERMISSION_MODE_META[mode].label}
                    {mode === "full_access" ? "（默认）" : ""}
                  </option>
                ))}
              </select>
              <div className="nous-field-hint" style={{ marginTop: 4 }}>
                {SESSION_PERMISSION_MODE_META[permissionMode].description}
              </div>
            </div>

            <label
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                fontSize: 12,
                cursor: "pointer",
              }}
            >
              <input
                type="checkbox"
                data-testid="create-bot-allow-lifecycle-toggle"
                checked={allowLifecycleTools}
                onChange={(e) => setAllowLifecycleTools(e.target.checked)}
              />
              <span>
                允许生命周期管理工具 (<code className="mono">nous_lifecycle_manage</code>，默认关闭)
              </span>
            </label>

            {projects.length > 0 && (
              <div>
                <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                  默认关联代码项目（可选）
                </label>
                <select
                  className="ui-select"
                  value={defaultProjectId}
                  onChange={(e) => setDefaultProjectId(e.target.value)}
                >
                  <option value="">不绑定默认项目</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.defaultBranch} · {p.nodeId})
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div>
              <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                默认工作目录 (homeDir)
              </label>
              <input
                className="ui-input mono"
                value={homeDir}
                {...botIme.compositionProps}
                onKeyDown={(e) => botIme.blockPostCompositionFormEnter(e)}
                onChange={(e) => setHomeDir(e.target.value)}
                placeholder={suggestedHomeDir}
              />
              <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 4 }}>
                建议为该 Bot 指定独立子目录，避免直接挂载整个用户主目录。
              </div>
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 6 }}>
              <Dialog.Close asChild>
                <button type="button" className="ui-btn ui-btn-sm" disabled={submitting}>
                  取消
                </button>
              </Dialog.Close>
              <button
                type="submit"
                className="ui-btn ui-btn-primary ui-btn-sm"
                disabled={submitting || !effectiveNodeId}
              >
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

  const [scanningRepos, setScanningRepos] = useState(false);
  const [discoveredRepos, setDiscoveredRepos] = useState<GitRepoCandidate[] | null>(null);
  const scanAbortRef = useRef<AbortController | null>(null);
  const scanSeqRef = useRef(0);
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const projectIme = useImeCompositionGuard();

  const effectiveNodeId = nodeId || nodes[0]?.id || "";
  const selectedNode = useMemo(
    () => nodes.find((n) => n.id === effectiveNodeId) ?? null,
    [nodes, effectiveNodeId],
  );

  // Reset form state cleanly on close & abort any in-flight repo scan (P1-13)
  useEffect(() => {
    if (!open) {
      scanAbortRef.current?.abort();
      scanAbortRef.current = null;
      scanSeqRef.current += 1;
      setName("");
      setNodeId(nodesRef.current[0]?.id ?? "");
      setRepoPath("");
      setDefaultBranch("main");
      setDefaultBotId("");
      setDiscoveredRepos(null);
      setScanningRepos(false);
    }
  }, [open]);

  // Abort in-flight scan & clear discovered repo list when switching target node
  useEffect(() => {
    scanAbortRef.current?.abort();
    scanAbortRef.current = null;
    scanSeqRef.current += 1;
    setScanningRepos(false);
    setDiscoveredRepos(null);
  }, [effectiveNodeId]);

  // Abort scan on unmount
  useEffect(() => {
    return () => {
      scanAbortRef.current?.abort();
    };
  }, []);

  // Group Bots by their defaultNodeId, putting the currently selected project node first (P1-13)
  const groupedBots = useMemo(() => {
    const groups = new Map<string, { label: string; isTargetNode: boolean; bots: BotSummary[] }>();
    for (const bot of bots) {
      const n = nodes.find((node) => node.id === bot.defaultNodeId);
      const key = bot.defaultNodeId || "__other__";
      let grp = groups.get(key);
      if (!grp) {
        grp = {
          label: n ? formatNodeDisplay(n) : bot.defaultNodeId || "其他节点",
          isTargetNode: bot.defaultNodeId === effectiveNodeId,
          bots: [],
        };
        groups.set(key, grp);
      }
      grp.bots.push(bot);
    }
    return [...groups.values()].sort((a, b) => Number(b.isTargetNode) - Number(a.isTargetNode));
  }, [bots, nodes, effectiveNodeId]);

  async function handleScanNodeRepos() {
    if (!effectiveNodeId) return;
    scanAbortRef.current?.abort();
    const ctrl = new AbortController();
    scanAbortRef.current = ctrl;
    const seq = ++scanSeqRef.current;
    setScanningRepos(true);
    try {
      const res = await hubFetch<{ repos: GitRepoCandidate[] }>(
        hubUrl,
        `/api/v1/nodes/${encodeURIComponent(effectiveNodeId)}/git-repos`,
        { signal: ctrl.signal },
      );
      if (seq !== scanSeqRef.current || ctrl.signal.aborted) return;
      setDiscoveredRepos(res.repos ?? []);
      if ((res.repos ?? []).length === 0) {
        toast.info("在当前节点 allowedRoots 下未扫描到 Git 仓库");
      }
    } catch (err) {
      if (seq !== scanSeqRef.current || ctrl.signal.aborted) return;
      toast.error(err instanceof Error ? err.message : "扫描节点 Git 仓库失败");
      setDiscoveredRepos([]);
    } finally {
      if (seq === scanSeqRef.current) {
        setScanningRepos(false);
        if (scanAbortRef.current === ctrl) {
          scanAbortRef.current = null;
        }
      }
    }
  }

  function handleSelectCandidate(candidate: GitRepoCandidate) {
    setName(candidate.name);
    setRepoPath(candidate.repoPath);
    if (candidate.defaultBranch) {
      setDefaultBranch(candidate.defaultBranch);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting || projectIme.isRecentlyComposing()) return;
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
      onOpenChange(false);
      onCreated(res.project);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "添加项目失败");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && submitting) return;
        onOpenChange(next);
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="radix-overlay" />
        <Dialog.Content className="radix-content">
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
            <Dialog.Title style={{ margin: 0, fontSize: 16, fontWeight: 650 }}>添加 Git 项目仓库</Dialog.Title>
            <Dialog.Close asChild>
              <button type="button" className="ui-btn ui-btn-ghost ui-btn-xs" aria-label="关闭" disabled={submitting}>
                <X size={15} />
              </button>
            </Dialog.Close>
          </div>
          <form onSubmit={(e) => void handleSubmit(e)} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 4 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>所在主机节点</label>
                <button
                  type="button"
                  className="ui-btn ui-btn-xs"
                  disabled={!selectedNode || selectedNode.status !== "online" || scanningRepos}
                  onClick={() => void handleScanNodeRepos()}
                >
                  {scanningRepos ? <Loader2 size={12} className="animate-spin" /> : <FolderSearch size={12} />}
                  <span>{scanningRepos ? "扫描中..." : "扫描节点目录导入仓库"}</span>
                </button>
              </div>
              <select className="ui-select" value={effectiveNodeId} onChange={(e) => setNodeId(e.target.value)}>
                {nodes.length === 0 && <option value="">暂无可用节点</option>}
                {nodes.map((n) => (
                  <option key={n.id} value={n.id}>
                    {formatNodeDisplay(n)} ({n.status === "online" ? "在线" : "离线"})
                  </option>
                ))}
              </select>
            </div>

            {discoveredRepos !== null && (
              <div
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: 9,
                  background: "var(--bg-subtle)",
                  padding: 8,
                  maxHeight: 150,
                  overflowY: "auto",
                  display: "flex",
                  flexDirection: "column",
                  gap: 4,
                }}
              >
                {discoveredRepos.length === 0 ? (
                  <div style={{ fontSize: 12, color: "var(--text-muted)", padding: "4px 6px" }}>
                    未在 allowedRoots 中发现 Git 仓库，可手动输入绝对路径。
                  </div>
                ) : (
                  discoveredRepos.map((cand) => {
                    const selected = repoPath === cand.repoPath;
                    return (
                      <button
                        key={cand.repoPath}
                        type="button"
                        onClick={() => handleSelectCandidate(cand)}
                        style={{
                          width: "100%",
                          border: "1px solid",
                          borderColor: selected ? "var(--accent-primary)" : "transparent",
                          borderRadius: 7,
                          padding: "6px 8px",
                          background: selected ? "var(--bg-active)" : "var(--bg-surface)",
                          color: "var(--text-primary)",
                          textAlign: "left",
                          cursor: "pointer",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                        }}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: 12.5, fontWeight: 600 }}>{cand.name}</div>
                          <div
                            className="mono"
                            style={{
                              fontSize: 11,
                              color: "var(--text-muted)",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {cand.repoPath}
                          </div>
                        </div>
                        <span className="ui-badge mono" style={{ flexShrink: 0 }}>
                          {cand.defaultBranch}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            )}

            <div>
              <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>项目名称</label>
              <input
                className="ui-input"
                placeholder="例如：my-service / mobile-app"
                value={name}
                {...projectIme.compositionProps}
                onKeyDown={(e) => projectIme.blockPostCompositionFormEnter(e)}
                onChange={(e) => setName(e.target.value)}
                required
              />
            </div>

            <div>
              <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                节点本地 Git 仓库绝对路径
              </label>
              <input
                className="ui-input mono"
                placeholder={selectedNode?.allowedRoots?.[0] ? `${selectedNode.allowedRoots[0]}/my-repo` : "/path/to/repo"}
                value={repoPath}
                {...projectIme.compositionProps}
                onKeyDown={(e) => projectIme.blockPostCompositionFormEnter(e)}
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
                  {...projectIme.compositionProps}
                  onKeyDown={(e) => projectIme.blockPostCompositionFormEnter(e)}
                  onChange={(e) => setDefaultBranch(e.target.value)}
                />
              </div>
              <div>
                <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>默认负责 Bot</label>
                <select className="ui-select" value={defaultBotId} onChange={(e) => setDefaultBotId(e.target.value)}>
                  <option value="">自动匹配节点 Bot</option>
                  {groupedBots.map((grp) => (
                    <optgroup key={grp.label} label={grp.isTargetNode ? `${grp.label}（当前节点）` : grp.label}>
                      {grp.bots.map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.name}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              </div>
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 6 }}>
              <Dialog.Close asChild>
                <button type="button" className="ui-btn ui-btn-sm" disabled={submitting}>
                  取消
                </button>
              </Dialog.Close>
              <button
                type="submit"
                className="ui-btn ui-btn-primary ui-btn-sm"
                disabled={submitting || !effectiveNodeId}
              >
                {submitting ? "校验并添加中..." : "添加项目"}
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

interface CreateWorkstreamDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hubUrl: string;
  bots: BotSummary[];
  initialTitle?: string;
  initialCoordinatorBotId?: string | null;
  initialBriefMd?: string;
  initialPhase?: WorkstreamPhase;
  /** Optional preloaded blueprints (for deterministic tests or instant hydration). */
  initialBlueprints?: WorkstreamBlueprint[];
  onCreated: (workstream: WorkstreamRecord) => void;
}

const PHASE_OPTIONS: WorkstreamPhase[] = [
  "planning",
  "in_progress",
  "verifying",
  "ready_to_archive",
];

export function CreateWorkstreamDialog({
  open,
  onOpenChange,
  hubUrl,
  bots,
  initialTitle = "",
  initialCoordinatorBotId = "",
  initialBriefMd = "",
  initialPhase = "in_progress",
  initialBlueprints,
  onCreated,
}: CreateWorkstreamDialogProps) {
  const [title, setTitle] = useState(initialTitle);
  const [coordinatorBotId, setCoordinatorBotId] = useState(initialCoordinatorBotId ?? "");
  const [phase, setPhase] = useState<WorkstreamPhase>(initialPhase);
  const [briefMd, setBriefMd] = useState(initialBriefMd);
  const [tagsText, setTagsText] = useState("");
  const [selectedBlueprintId, setSelectedBlueprintId] = useState<string | null>(null);
  const [autoFilledBriefMd, setAutoFilledBriefMd] = useState<string | null>(null);
  const [autoFilledTagsText, setAutoFilledTagsText] = useState<string | null>(null);
  const [blueprints, setBlueprints] = useState<WorkstreamBlueprint[]>(
    () => initialBlueprints ?? [],
  );
  const [loadingBlueprints, setLoadingBlueprints] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const wsIme = useImeCompositionGuard();

  const briefBytes = useMemo(() => utf8ByteLength(briefMd), [briefMd]);
  const showCapacityHint = briefBytes > WORKSTREAM_BRIEF_MAX_BYTES * 0.75;

  useEffect(() => {
    if (initialBlueprints !== undefined) {
      setBlueprints(initialBlueprints);
    }
  }, [initialBlueprints]);

  useEffect(() => {
    if (open) {
      setTitle(initialTitle);
      setCoordinatorBotId(initialCoordinatorBotId ?? "");
      setPhase(initialPhase);
      setBriefMd(initialBriefMd);
      setTagsText("");
      setSelectedBlueprintId(null);
      setAutoFilledBriefMd(null);
      setAutoFilledTagsText(null);
    } else {
      setTitle("");
      setCoordinatorBotId("");
      setPhase("in_progress");
      setBriefMd("");
      setTagsText("");
      setSelectedBlueprintId(null);
      setAutoFilledBriefMd(null);
      setAutoFilledTagsText(null);
    }
  }, [open, initialTitle, initialCoordinatorBotId, initialBriefMd, initialPhase]);

  useEffect(() => {
    if (!open || !hubUrl || initialBlueprints !== undefined) return;
    const ctrl = new AbortController();
    setLoadingBlueprints(true);
    void fetchWorkstreamBlueprints(hubUrl, ctrl.signal)
      .then((res) => {
        if (!ctrl.signal.aborted && Array.isArray(res.blueprints)) {
          setBlueprints(res.blueprints);
        }
      })
      .catch(() => {
        // Non-blocking: blank workstream creation remains available even if blueprint fetch fails
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoadingBlueprints(false);
      });
    return () => ctrl.abort();
  }, [open, hubUrl, initialBlueprints]);

  function handleSelectBlueprint(nextBlueprint: WorkstreamBlueprint | null) {
    const nextState = applyWorkstreamBlueprintSelection(
      {
        selectedBlueprintId,
        phase,
        briefMd,
        tagsText,
        autoFilledBriefMd,
        autoFilledTagsText,
      },
      nextBlueprint,
      initialPhase,
    );
    setSelectedBlueprintId(nextState.selectedBlueprintId);
    setPhase(nextState.phase);
    setBriefMd(nextState.briefMd);
    setTagsText(nextState.tagsText);
    setAutoFilledBriefMd(nextState.autoFilledBriefMd);
    setAutoFilledTagsText(nextState.autoFilledTagsText);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting || wsIme.isRecentlyComposing()) return;
    if (!title.trim()) {
      toast.error("请填写需求名称");
      return;
    }
    if (briefBytes > WORKSTREAM_BRIEF_MAX_BYTES) {
      toast.error(`共享背景内容超出 ${formatByteSize(WORKSTREAM_BRIEF_MAX_BYTES)} 上限，长文档请在创建后放入「按需文档」`);
      return;
    }

    setSubmitting(true);
    try {
      const payload = buildCreateWorkstreamRequestBody({
        title,
        phase,
        coordinatorBotId,
        briefMd,
        tagsText,
        blueprintId: selectedBlueprintId,
      });
      const res = await hubFetch<WorkstreamCreateResponse>(hubUrl, "/api/v1/workstreams", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      const seededCount = res.seededDocs?.length ?? 0;
      toast.success(
        seededCount > 0
          ? `已创建需求 "${res.workstream.title}"，并预置 ${seededCount} 份模板文档`
          : `已创建需求 "${res.workstream.title}"`,
      );
      onCreated(res.workstream);
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "创建需求失败");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && submitting) return;
        onOpenChange(next);
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="radix-overlay" />
        <Dialog.Content
          className="radix-content"
          style={{ maxWidth: 640, maxHeight: "88vh", overflowY: "auto" }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
            <Dialog.Title
              style={{
                margin: 0,
                fontSize: 15,
                fontWeight: 650,
                display: "flex",
                alignItems: "center",
                gap: 7,
              }}
            >
              <Layers size={17} color="var(--accent-primary)" />
              <span>新建需求 / 工作流</span>
            </Dialog.Title>
            <Dialog.Close asChild>
              <button type="button" className="ui-btn ui-btn-ghost ui-btn-xs" aria-label="关闭" disabled={submitting}>
                <X size={15} />
              </button>
            </Dialog.Close>
          </div>
          <form onSubmit={(e) => void handleSubmit(e)} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <WorkstreamBlueprintPicker
              blueprints={blueprints}
              selectedBlueprintId={selectedBlueprintId}
              loading={loadingBlueprints}
              onSelect={handleSelectBlueprint}
            />

            <div>
              <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>需求名称</label>
              <input
                autoFocus
                className="ui-input"
                placeholder="例如：多端同步重构 / API 性能优化 / 版本发布准备"
                value={title}
                {...wsIme.compositionProps}
                onKeyDown={(e) => wsIme.blockPostCompositionFormEnter(e)}
                onChange={(e) => setTitle(e.target.value)}
                required
              />
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
              <div>
                <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                  负责人 Bot（可选）
                </label>
                <select
                  className="ui-select"
                  value={coordinatorBotId}
                  onChange={(e) => setCoordinatorBotId(e.target.value)}
                >
                  <option value="">暂不指定（参与 Bot 均可协同）</option>
                  {bots.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                  当前阶段（可选）
                </label>
                <select
                  className="ui-select"
                  value={phase}
                  onChange={(e) => setPhase(e.target.value as WorkstreamPhase)}
                >
                  {PHASE_OPTIONS.map((opt) => (
                    <option key={opt} value={opt}>
                      {WORKSTREAM_PHASE_LABELS[opt]}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                标签（逗号分隔，可选）
              </label>
              <input
                className="ui-input"
                placeholder="例如：release, backend, mobile"
                value={tagsText}
                {...wsIme.compositionProps}
                onKeyDown={(e) => wsIme.blockPostCompositionFormEnter(e)}
                onChange={(e) => setTagsText(e.target.value)}
              />
            </div>

            <div>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 4 }}>
                <label style={{ fontSize: 12, fontWeight: 600 }}>需求共享背景与约束（可选）</label>
                {showCapacityHint && (
                  <span
                    className="mono"
                    style={{
                      fontSize: 11,
                      color:
                        briefBytes > WORKSTREAM_BRIEF_MAX_BYTES
                          ? "var(--status-danger)"
                          : "var(--status-warn)",
                    }}
                  >
                    {briefBytes > WORKSTREAM_BRIEF_MAX_BYTES
                      ? `已超上限（${formatByteSize(briefBytes)} / ${formatByteSize(WORKSTREAM_BRIEF_MAX_BYTES)}）`
                      : `已用 ${formatByteSize(briefBytes)} / ${formatByteSize(WORKSTREAM_BRIEF_MAX_BYTES)}`}
                  </span>
                )}
              </div>
              <textarea
                className="ui-textarea"
                rows={5}
                placeholder="简要写下目标、范围边界或关键接口约定，让参与本需求的各端 Bot 共享同一份事实；详细方案可在创建后放入「按需文档」..."
                value={briefMd}
                onChange={(e) => setBriefMd(e.target.value)}
                style={{ fontSize: 13, lineHeight: 1.55 }}
              />
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
              <Dialog.Close asChild>
                <button type="button" className="ui-btn ui-btn-sm" disabled={submitting}>
                  取消
                </button>
              </Dialog.Close>
              <button
                type="submit"
                className="ui-btn ui-btn-primary ui-btn-sm"
                disabled={submitting || briefBytes > WORKSTREAM_BRIEF_MAX_BYTES}
              >
                {submitting ? "创建中..." : "创建需求"}
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

