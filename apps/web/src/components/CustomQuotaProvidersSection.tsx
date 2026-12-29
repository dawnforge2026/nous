import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  CheckCircle2,
  FlaskConical,
  Gauge,
  Globe,
  Loader2,
  Pencil,
  Plus,
  Save,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import {
  deleteCustomQuotaProvider,
  fetchCustomQuotaProviders,
  testCustomQuotaProvider,
  upsertCustomQuotaProvider,
  type CustomQuotaFieldMap,
  type CustomQuotaProviderUpsertInput,
  type CustomQuotaProviderView,
  type CustomQuotaScope,
  type NodeSummary,
  type ProviderQuotaReading,
} from "../lib/api.js";
import { useConfirm } from "./ConfirmDialog.js";
import {
  formatQuotaExtraUsage,
  formatQuotaMonetaryRange,
  formatQuotaSourcePill,
} from "./ProviderQuotaPopover.js";

export interface CustomQuotaProvidersSectionProps {
  hubUrl: string;
  nodes: readonly NodeSummary[];
  /** Optional initial providers for deterministic SSR/unit testing. */
  initialProviders?: CustomQuotaProviderView[];
}

interface CustomQuotaDraft {
  editingExisting: boolean;
  id: string;
  displayName: string;
  enabled: boolean;
  scope: CustomQuotaScope;
  nodeId: string;
  kind: "http_json" | "command";
  timeoutMs: string;
  // http_json fields
  url: string;
  method: "GET" | "POST";
  headersText: string;
  body: string;
  authType: "none" | "bearer_file" | "header_file";
  authHeaderName: string;
  tokenFilePath: string;
  tokenFilePathMaskedHint: string;
  responseFormat: "nous_v1" | "mapped";
  fieldMap: {
    windowLabel: string;
    windowsPath: string;
    remainingAmount: string;
    usedAmount: string;
    limitAmount: string;
    remainingPercent: string;
    usedPercent: string;
    resetsAt: string;
    currency: string;
    defaultCurrency: string;
    planType: string;
    extraUsageBalance: string;
    extraUsageLimit: string;
  };
  // command fields
  command: string;
  argsText: string;
}

function createEmptyDraft(defaultNodeId = ""): CustomQuotaDraft {
  return {
    editingExisting: false,
    id: "",
    displayName: "",
    enabled: true,
    scope: "hub",
    nodeId: defaultNodeId,
    kind: "http_json",
    timeoutMs: "15000",
    url: "",
    method: "GET",
    headersText: "",
    body: "",
    authType: "none",
    authHeaderName: "X-API-Key",
    tokenFilePath: "",
    tokenFilePathMaskedHint: "",
    responseFormat: "nous_v1",
    fieldMap: {
      windowLabel: "",
      windowsPath: "",
      remainingAmount: "",
      usedAmount: "",
      limitAmount: "",
      remainingPercent: "",
      usedPercent: "",
      resetsAt: "",
      currency: "",
      defaultCurrency: "USD",
      planType: "",
      extraUsageBalance: "",
      extraUsageLimit: "",
    },
    command: "",
    argsText: "",
  };
}

function draftFromView(view: CustomQuotaProviderView, defaultNodeId = ""): CustomQuotaDraft {
  const base = createEmptyDraft(defaultNodeId);
  base.editingExisting = true;
  base.id = view.id;
  base.displayName = view.displayName;
  base.enabled = view.enabled;
  base.scope = view.scope;
  base.nodeId = view.nodeId ?? defaultNodeId;
  base.kind = view.kind;
  base.timeoutMs = String(view.timeoutMs);

  if (view.kind === "http_json") {
    base.url = view.url;
    base.method = view.method;
    base.body = view.body ?? "";
    base.headersText = view.headers
      ? Object.entries(view.headers)
          .map(([k, v]) => `${k}: ${v}`)
          .join("\n")
      : "";
    base.authType = view.auth?.type ?? "none";
    base.authHeaderName = view.auth?.headerName ?? "X-API-Key";
    base.tokenFilePath = ""; // Never pre-fill plaintext secret path
    base.tokenFilePathMaskedHint = view.auth?.tokenFilePathMasked ?? "";
    base.responseFormat = view.responseFormat;
    base.fieldMap = {
      windowLabel: view.fieldMap?.windowLabel ?? "",
      windowsPath: view.fieldMap?.windowsPath ?? "",
      remainingAmount: view.fieldMap?.remainingAmount ?? "",
      usedAmount: view.fieldMap?.usedAmount ?? "",
      limitAmount: view.fieldMap?.limitAmount ?? "",
      remainingPercent: view.fieldMap?.remainingPercent ?? "",
      usedPercent: view.fieldMap?.usedPercent ?? "",
      resetsAt: view.fieldMap?.resetsAt ?? "",
      currency: view.fieldMap?.currency ?? "",
      defaultCurrency: view.fieldMap?.defaultCurrency ?? "",
      planType: view.fieldMap?.planType ?? "",
      extraUsageBalance: view.fieldMap?.extraUsageBalance ?? "",
      extraUsageLimit: view.fieldMap?.extraUsageLimit ?? "",
    };
  } else {
    base.command = view.command;
    base.argsText = view.args.join("\n");
  }
  return base;
}

function parseHeadersText(raw: string): Record<string, string> | undefined {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const line of lines) {
    const colon = line.indexOf(":");
    const eq = line.indexOf("=");
    const sep = colon > 0 && (eq < 0 || colon < eq) ? colon : eq;
    if (sep <= 0) {
      throw new Error(`Header 格式无效："${line}"（请使用 Key: Value）`);
    }
    const key = line.slice(0, sep).trim();
    const val = line.slice(sep + 1).trim();
    if (!key) throw new Error(`Header 名称不能为空："${line}"`);
    out[key] = val;
  }
  return out;
}

function buildUpsertPayload(draft: CustomQuotaDraft): CustomQuotaProviderUpsertInput {
  const id = draft.id.trim().toLowerCase();
  const displayName = draft.displayName.trim();
  const timeoutMs = Number.parseInt(draft.timeoutMs.trim() || "15000", 10);
  if (!id) throw new Error("请填写 Provider ID（小写字母、数字、- 或 _）");
  if (!displayName) throw new Error("请填写显示名称");
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 60_000) {
    throw new Error("超时时间需在 1000 ~ 60000 ms 之间");
  }
  if (draft.scope === "node" && !draft.nodeId.trim()) {
    throw new Error("节点作用域必须选择目标节点");
  }

  if (draft.kind === "command") {
    const command = draft.command.trim();
    if (!command) throw new Error("请填写命令可执行文件名或路径");
    const args = draft.argsText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    return {
      id,
      displayName,
      enabled: draft.enabled,
      scope: draft.scope,
      ...(draft.scope === "node" ? { nodeId: draft.nodeId.trim() } : {}),
      kind: "command",
      command,
      args,
      timeoutMs,
    };
  }

  const url = draft.url.trim();
  if (!url) throw new Error("请填写 HTTP(S) 接口 URL");
  const headers = parseHeadersText(draft.headersText);

  const auth =
    draft.authType === "none"
      ? { type: "none" as const }
      : {
          type: draft.authType,
          ...(draft.authType === "header_file"
            ? { headerName: draft.authHeaderName.trim() }
            : {}),
          ...(draft.tokenFilePath.trim()
            ? { tokenFilePath: draft.tokenFilePath.trim() }
            : {}),
        };

  let fieldMap: CustomQuotaFieldMap | undefined;
  if (draft.responseFormat === "mapped") {
    const fm: CustomQuotaFieldMap = {};
    const entries = Object.entries(draft.fieldMap) as Array<[keyof CustomQuotaFieldMap, string]>;
    for (const [k, v] of entries) {
      const trimmed = v.trim();
      if (trimmed) fm[k] = trimmed;
    }
    if (Object.keys(fm).length === 0) {
      throw new Error("Mapped 格式至少需要配置一个 JSON 字段映射路径");
    }
    fieldMap = fm;
  }

  return {
    id,
    displayName,
    enabled: draft.enabled,
    scope: draft.scope,
    ...(draft.scope === "node" ? { nodeId: draft.nodeId.trim() } : {}),
    kind: "http_json",
    url,
    method: draft.method,
    ...(headers ? { headers } : {}),
    ...(draft.method === "POST" && draft.body.trim() ? { body: draft.body } : {}),
    auth,
    timeoutMs,
    responseFormat: draft.responseFormat,
    ...(fieldMap ? { fieldMap } : {}),
  };
}

function summarizeTestReading(reading: ProviderQuotaReading): string {
  const parts: string[] = [];
  if (reading.planType) parts.push(reading.planType);
  for (const w of reading.windows.slice(0, 2)) {
    const money = formatQuotaMonetaryRange(w.remainingAmount, w.limitAmount, w.unit);
    if (money) parts.push(`${w.label}: ${money}`);
    else if (typeof w.remainingPercent === "number") parts.push(`${w.label}: 剩余 ${w.remainingPercent}%`);
  }
  if (reading.extraUsage?.available) {
    parts.push(`额外额度: ${formatQuotaExtraUsage(reading.extraUsage)}`);
  }
  if (parts.length === 0) {
    return reading.lastError || reading.reason || reading.status;
  }
  return parts.join(" · ");
}

export function CustomQuotaProvidersSection({
  hubUrl,
  nodes,
  initialProviders,
}: CustomQuotaProvidersSectionProps) {
  const confirm = useConfirm();
  const [providers, setProviders] = useState<CustomQuotaProviderView[]>(initialProviders ?? []);
  const [loading, setLoading] = useState(!initialProviders);
  const [saving, setSaving] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const [draft, setDraft] = useState<CustomQuotaDraft>(() => createEmptyDraft(nodes[0]?.id ?? ""));
  const [testingId, setTestingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [togglingIds, setTogglingIds] = useState<Set<string>>(() => new Set());
  const [testResults, setTestResults] = useState<
    Record<string, { ok: boolean; reading: ProviderQuotaReading }>
  >({});

  const hubUrlRef = useRef(hubUrl);
  hubUrlRef.current = hubUrl;
  const prevHubUrlRef = useRef(hubUrl);
  const loadSeqRef = useRef(0);
  const draftRef = useRef(draft);
  draftRef.current = draft;

  // Clear Hub-scoped providers, test results, and open edit form immediately on hubUrl change
  useEffect(() => {
    if (prevHubUrlRef.current === hubUrl) return;
    prevHubUrlRef.current = hubUrl;
    loadSeqRef.current += 1;
    setProviders(initialProviders ?? []);
    setTestResults({});
    setFormOpen(false);
    setDraft(createEmptyDraft(nodes[0]?.id ?? ""));
    setTestingId(null);
    setDeletingId(null);
    setTogglingIds(new Set());
    setSaving(false);
  }, [hubUrl, initialProviders]);

  const loadProviders = useCallback(
    async (signal?: AbortSignal) => {
      const targetHubUrl = hubUrl;
      if (!targetHubUrl) return;
      const seq = ++loadSeqRef.current;
      setLoading(true);
      try {
        const res = await fetchCustomQuotaProviders(targetHubUrl, signal);
        if (!signal?.aborted && seq === loadSeqRef.current && hubUrlRef.current === targetHubUrl) {
          setProviders(res.providers ?? []);
        }
      } catch {
        // Non-blocking fallback
      } finally {
        if (!signal?.aborted && seq === loadSeqRef.current && hubUrlRef.current === targetHubUrl) {
          setLoading(false);
        }
      }
    },
    [hubUrl],
  );

  useEffect(() => {
    if (initialProviders) return;
    const ctrl = new AbortController();
    void loadProviders(ctrl.signal);
    return () => ctrl.abort();
  }, [loadProviders, initialProviders]);

  const nodeNameById = new Map(nodes.map((n) => [n.id, n.name || n.id]));

  const handleOpenCreate = () => {
    setDraft(createEmptyDraft(nodes[0]?.id ?? ""));
    setFormOpen(true);
  };

  const handleOpenEdit = (view: CustomQuotaProviderView) => {
    setDraft(draftFromView(view, nodes[0]?.id ?? ""));
    setFormOpen(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const targetHubUrl = hubUrl;
    let payload: CustomQuotaProviderUpsertInput;
    try {
      payload = buildUpsertPayload(draft);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "配置校验失败");
      return;
    }

    setSaving(true);
    try {
      const res = await upsertCustomQuotaProvider(targetHubUrl, payload);
      if (hubUrlRef.current !== targetHubUrl) return;
      setProviders((prev) => {
        const idx = prev.findIndex((p) => p.id === res.provider.id);
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = res.provider;
          return next;
        }
        return [...prev, res.provider];
      });
      setFormOpen(false);
      toast.success(`已保存自定义配额源「${res.provider.displayName}」`);
    } catch (err) {
      if (hubUrlRef.current !== targetHubUrl) return;
      toast.error(err instanceof Error ? err.message : "保存自定义配额源失败");
    } finally {
      if (hubUrlRef.current === targetHubUrl) {
        setSaving(false);
      }
    }
  };

  const handleDelete = async (view: CustomQuotaProviderView) => {
    const targetHubUrl = hubUrl;
    const ok = await confirm({
      title: `删除自定义配额源「${view.displayName}」？`,
      description: "删除后将永久移除服务端保存的脱敏认证配置与字段映射，无法撤销。",
      detail: `${view.id} · ${view.kind === "http_json" ? `${view.method} ${view.url}` : view.command}`,
      confirmLabel: "确认删除",
      variant: "danger",
    });
    if (!ok || hubUrlRef.current !== targetHubUrl) return;

    setDeletingId(view.id);
    try {
      await deleteCustomQuotaProvider(targetHubUrl, view.id);
      if (hubUrlRef.current !== targetHubUrl) return;
      setProviders((prev) => prev.filter((p) => p.id !== view.id));
      setTestResults((prev) => {
        const { [view.id]: _, ...rest } = prev;
        return rest;
      });
      if (draftRef.current.editingExisting && draftRef.current.id === view.id) {
        setFormOpen(false);
      }
      toast.success(`已删除自定义配额源「${view.displayName}」`);
    } catch (err) {
      if (hubUrlRef.current !== targetHubUrl) return;
      toast.error(err instanceof Error ? err.message : "删除失败");
    } finally {
      if (hubUrlRef.current === targetHubUrl) {
        setDeletingId((prev) => (prev === view.id ? null : prev));
      }
    }
  };

  const handleTest = async (view: CustomQuotaProviderView) => {
    const targetHubUrl = hubUrl;
    setTestingId(view.id);
    try {
      const res = await testCustomQuotaProvider(targetHubUrl, view.id);
      if (hubUrlRef.current !== targetHubUrl) return;
      setTestResults((prev) => ({ ...prev, [view.id]: res }));
      if (res.ok) {
        toast.success(`测试成功：${summarizeTestReading(res.reading)}`);
      } else {
        toast.warning(`探测返回 ${res.reading.status}：${res.reading.lastError || res.reading.reason || "无数据"}`);
      }
    } catch (err) {
      if (hubUrlRef.current !== targetHubUrl) return;
      toast.error(err instanceof Error ? err.message : "测试探测失败");
    } finally {
      if (hubUrlRef.current === targetHubUrl) {
        setTestingId((prev) => (prev === view.id ? null : prev));
      }
    }
  };

  const handleToggleEnabled = async (view: CustomQuotaProviderView) => {
    if (togglingIds.has(view.id)) return;
    const targetHubUrl = hubUrl;
    const nextEnabled = !view.enabled;
    const payload: CustomQuotaProviderUpsertInput =
      view.kind === "http_json"
        ? {
            id: view.id,
            displayName: view.displayName,
            enabled: nextEnabled,
            scope: view.scope,
            ...(view.scope === "node" && view.nodeId ? { nodeId: view.nodeId } : {}),
            kind: "http_json",
            url: view.url,
            method: view.method,
            ...(view.headers ? { headers: view.headers } : {}),
            ...(view.body !== undefined ? { body: view.body } : {}),
            ...(view.auth
              ? {
                  auth: {
                    type: view.auth.type,
                    ...(view.auth.headerName ? { headerName: view.auth.headerName } : {}),
                  },
                }
              : {}),
            timeoutMs: view.timeoutMs,
            responseFormat: view.responseFormat,
            ...(view.fieldMap ? { fieldMap: view.fieldMap } : {}),
          }
        : {
            id: view.id,
            displayName: view.displayName,
            enabled: nextEnabled,
            scope: view.scope,
            ...(view.scope === "node" && view.nodeId ? { nodeId: view.nodeId } : {}),
            kind: "command",
            command: view.command,
            args: view.args,
            timeoutMs: view.timeoutMs,
          };

    setTogglingIds((prev) => {
      const next = new Set(prev);
      next.add(view.id);
      return next;
    });
    try {
      const res = await upsertCustomQuotaProvider(targetHubUrl, payload);
      if (hubUrlRef.current !== targetHubUrl) return;
      setProviders((prev) => prev.map((p) => (p.id === res.provider.id ? res.provider : p)));
      toast.success(nextEnabled ? `已启用「${view.displayName}」` : `已停用「${view.displayName}」`);
    } catch (err) {
      if (hubUrlRef.current !== targetHubUrl) return;
      toast.error(err instanceof Error ? err.message : "切换启用状态失败");
    } finally {
      if (hubUrlRef.current === targetHubUrl) {
        setTogglingIds((prev) => {
          if (!prev.has(view.id)) return prev;
          const next = new Set(prev);
          next.delete(view.id);
          return next;
        });
      }
    }
  };

  return (
    <section className="v2-settings-card" data-testid="settings-custom-quota-providers-card">
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 650, fontSize: 14 }}>
          <Gauge size={15} color="var(--accent-primary)" />
          <span>自定义配额源（Custom Quota Providers）</span>
          <span className="ui-badge mono" style={{ fontSize: 10 }}>
            {providers.length} 项
          </span>
        </div>
        <button
          type="button"
          className="ui-btn ui-btn-primary ui-btn-xs"
          data-testid="custom-quota-add-btn"
          onClick={handleOpenCreate}
        >
          <Plus size={12} />
          <span>新增配额源</span>
        </button>
      </div>

      <div className="v2-settings-row-desc" style={{ marginTop: 2 }}>
        连接任意 OpenAI / Anthropic 兼容网关、自托管路由池或本地只读脚本（支持 <code className="mono">nous_v1</code> 标准 JSON 或声明式点路径映射），在左下角配额面板实时展示余额与重置倒计时。认证 Token 文件仅在执行主机内存中读取，敏感 Header 与凭据路径在接口中全程脱敏，绝不落盘事件日志或回传明文。
      </div>

      {loading ? (
        <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--text-muted)" }}>
          <Loader2 size={13} className="nous-spin" />
          <span>正在加载自定义配额源...</span>
        </div>
      ) : providers.length === 0 && !formOpen ? (
        <div
          data-testid="custom-quota-empty-state"
          style={{
            padding: "10px 12px",
            borderRadius: "var(--radius-sm)",
            background: "var(--bg-subtle)",
            border: "1px dashed var(--border-hairline)",
            fontSize: 12,
            color: "var(--text-muted)",
          }}
        >
          暂未配置自定义配额源。点击右上角「新增配额源」接入任意 HTTP JSON 余额接口或本地只读命令。
        </div>
      ) : (
        <div
          data-testid="custom-quota-providers-list"
          style={{ display: "flex", flexDirection: "column", gap: 8 }}
        >
          {providers.map((p) => {
            const testRes = testResults[p.id];
            const sourcePill = formatQuotaSourcePill(
              p.kind === "http_json" ? "custom_api" : "custom_command",
            );
            return (
              <div
                key={p.id}
                data-testid={`custom-quota-item-${p.id}`}
                style={{
                  padding: "10px 12px",
                  borderRadius: "var(--radius-sm)",
                  background: "var(--bg-subtle)",
                  border: "1px solid var(--border-hairline)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                }}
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
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    {p.kind === "http_json" ? (
                      <Globe size={13} color="var(--accent-primary)" />
                    ) : (
                      <Terminal size={13} color="var(--accent-teal)" />
                    )}
                    <strong style={{ fontSize: 13 }}>{p.displayName}</strong>
                    <code className="ui-badge mono" style={{ fontSize: 10 }}>
                      {p.id}
                    </code>
                    <span className={`ui-badge ${sourcePill.badgeClass}`} style={{ fontSize: 10 }}>
                      {sourcePill.label}
                    </span>
                    <span className="ui-badge" style={{ fontSize: 10 }}>
                      {p.scope === "hub"
                        ? "Hub 共享"
                        : `节点: ${nodeNameById.get(p.nodeId ?? "") ?? p.nodeId ?? "unknown"}`}
                    </span>
                    {!p.enabled && (
                      <span className="ui-badge ui-badge-warn" style={{ fontSize: 10 }}>
                        已停用
                      </span>
                    )}
                  </div>

                  <div style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                    <button
                      type="button"
                      className="ui-btn ui-btn-xs"
                      data-testid={`custom-quota-test-btn-${p.id}`}
                      disabled={testingId === p.id}
                      onClick={() => void handleTest(p)}
                    >
                      {testingId === p.id ? (
                        <Loader2 size={11} className="nous-spin" />
                      ) : (
                        <FlaskConical size={11} />
                      )}
                      <span>测试</span>
                    </button>
                    <button
                      type="button"
                      className="ui-btn ui-btn-xs"
                      data-testid={`custom-quota-toggle-btn-${p.id}`}
                      disabled={togglingIds.has(p.id) || deletingId === p.id}
                      onClick={() => void handleToggleEnabled(p)}
                    >
                      {togglingIds.has(p.id) ? (
                        <Loader2 size={11} className="nous-spin" />
                      ) : null}
                      <span>{p.enabled ? "停用" : "启用"}</span>
                    </button>
                    <button
                      type="button"
                      className="ui-btn ui-btn-xs"
                      data-testid={`custom-quota-edit-btn-${p.id}`}
                      onClick={() => handleOpenEdit(p)}
                    >
                      <Pencil size={11} />
                      <span>编辑</span>
                    </button>
                    <button
                      type="button"
                      className="ui-btn ui-btn-xs"
                      data-testid={`custom-quota-delete-btn-${p.id}`}
                      disabled={deletingId === p.id}
                      onClick={() => void handleDelete(p)}
                      style={{ color: "var(--status-danger)" }}
                    >
                      {deletingId === p.id ? (
                        <Loader2 size={11} className="nous-spin" />
                      ) : (
                        <Trash2 size={11} />
                      )}
                      <span>删除</span>
                    </button>
                  </div>
                </div>

                <div
                  className="mono"
                  style={{
                    fontSize: 11,
                    color: "var(--text-muted)",
                    display: "flex",
                    flexWrap: "wrap",
                    gap: "4px 12px",
                  }}
                >
                  {p.kind === "http_json" ? (
                    <>
                      <span>
                        {p.method} {p.url}
                      </span>
                      <span>格式: {p.responseFormat}</span>
                      {p.auth && p.auth.type !== "none" && (
                        <span data-testid={`custom-quota-auth-masked-${p.id}`}>
                          认证: {p.auth.type}
                          {p.auth.headerName ? ` (${p.auth.headerName})` : ""}
                          {p.auth.tokenFilePathMasked ? ` · ${p.auth.tokenFilePathMasked}` : ""}
                        </span>
                      )}
                      {p.redactedHeaderNames.length > 0 && (
                        <span data-testid={`custom-quota-redacted-headers-${p.id}`}>
                          已脱敏 Header: {p.redactedHeaderNames.join(", ")} ([REDACTED])
                        </span>
                      )}
                    </>
                  ) : (
                    <span>
                      命令: {p.command} {p.args.join(" ")}
                    </span>
                  )}
                </div>

                {testRes && (
                  <div
                    data-testid={`custom-quota-test-result-${p.id}`}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      fontSize: 11.5,
                      padding: "5px 8px",
                      borderRadius: "var(--radius-sm)",
                      background: testRes.ok ? "var(--bg-elevated)" : "var(--status-warn-bg)",
                      color: testRes.ok ? "var(--status-ok)" : "var(--status-warn)",
                    }}
                  >
                    {testRes.ok ? (
                      <CheckCircle2 size={12} style={{ flexShrink: 0 }} />
                    ) : (
                      <AlertTriangle size={12} style={{ flexShrink: 0 }} />
                    )}
                    <span className="mono">{summarizeTestReading(testRes.reading)}</span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {formOpen && (
        <form
          onSubmit={handleSave}
          data-testid="custom-quota-provider-form"
          style={{
            marginTop: 4,
            padding: 12,
            borderRadius: "var(--radius-sm)",
            background: "var(--bg-subtle)",
            border: "1px solid var(--border-hairline)",
            display: "flex",
            flexDirection: "column",
            gap: 10,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <strong style={{ fontSize: 13 }}>
              {draft.editingExisting ? `编辑配额源：${draft.id}` : "新增自定义配额源"}
            </strong>
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              aria-label="关闭自定义配额源表单"
              onClick={() => setFormOpen(false)}
            >
              <X size={12} />
            </button>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 8 }}>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
              <span>Provider ID (slug)</span>
              <input
                className="ui-input mono"
                data-testid="custom-quota-input-id"
                disabled={draft.editingExisting}
                placeholder="gateway-credits"
                value={draft.id}
                onChange={(e) => setDraft((d) => ({ ...d, id: e.target.value }))}
                required
              />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
              <span>显示名称</span>
              <input
                className="ui-input"
                data-testid="custom-quota-input-name"
                placeholder="API Gateway Credits"
                value={draft.displayName}
                onChange={(e) => setDraft((d) => ({ ...d, displayName: e.target.value }))}
                required
              />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
              <span>适配器类型</span>
              <select
                className="ui-select"
                data-testid="custom-quota-select-kind"
                value={draft.kind}
                onChange={(e) =>
                  setDraft((d) => ({
                    ...d,
                    kind: e.target.value === "command" ? "command" : "http_json",
                  }))
                }
              >
                <option value="http_json">HTTP JSON (http_json)</option>
                <option value="command">本地命令 (command)</option>
              </select>
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
              <span>执行作用域</span>
              <select
                className="ui-select"
                data-testid="custom-quota-select-scope"
                value={draft.scope}
                onChange={(e) =>
                  setDraft((d) => ({
                    ...d,
                    scope: e.target.value === "node" ? "node" : "hub",
                  }))
                }
              >
                <option value="hub">Hub 共享（所有节点可见）</option>
                <option value="node">指定执行节点</option>
              </select>
            </label>
            {draft.scope === "node" && (
              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
                <span>目标节点</span>
                <select
                  className="ui-select"
                  data-testid="custom-quota-select-node"
                  value={draft.nodeId}
                  onChange={(e) => setDraft((d) => ({ ...d, nodeId: e.target.value }))}
                  required
                >
                  <option value="">请选择节点</option>
                  {nodes.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.name || n.id} ({n.id})
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
              <span>超时时间 (ms)</span>
              <input
                className="ui-input mono"
                type="number"
                min={1000}
                max={60000}
                value={draft.timeoutMs}
                onChange={(e) => setDraft((d) => ({ ...d, timeoutMs: e.target.value }))}
              />
            </label>
          </div>

          {draft.kind === "http_json" ? (
            <>
              <div style={{ display: "grid", gridTemplateColumns: "110px 1fr", gap: 8 }}>
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
                  <span>Method</span>
                  <select
                    className="ui-select mono"
                    value={draft.method}
                    onChange={(e) =>
                      setDraft((d) => ({
                        ...d,
                        method: e.target.value === "POST" ? "POST" : "GET",
                      }))
                    }
                  >
                    <option value="GET">GET</option>
                    <option value="POST">POST</option>
                  </select>
                </label>
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
                  <span>Endpoint URL (仅支持 http/https)</span>
                  <input
                    className="ui-input mono"
                    data-testid="custom-quota-input-url"
                    placeholder="https://router.example.com/api/v1/credits"
                    value={draft.url}
                    onChange={(e) => setDraft((d) => ({ ...d, url: e.target.value }))}
                    required
                  />
                </label>
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 8 }}>
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
                  <span>认证方式</span>
                  <select
                    className="ui-select"
                    data-testid="custom-quota-select-auth-type"
                    value={draft.authType}
                    onChange={(e) =>
                      setDraft((d) => ({
                        ...d,
                        authType:
                          e.target.value === "bearer_file" || e.target.value === "header_file"
                            ? e.target.value
                            : "none",
                      }))
                    }
                  >
                    <option value="none">无认证 (none)</option>
                    <option value="bearer_file">Bearer Token 文件 (bearer_file)</option>
                    <option value="header_file">自定义 Header 文件 (header_file)</option>
                  </select>
                </label>

                {draft.authType === "header_file" && (
                  <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
                    <span>Header 名称</span>
                    <input
                      className="ui-input mono"
                      placeholder="X-API-Key"
                      value={draft.authHeaderName}
                      onChange={(e) => setDraft((d) => ({ ...d, authHeaderName: e.target.value }))}
                    />
                  </label>
                )}

                {draft.authType !== "none" && (
                  <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
                    <span>Token 文件路径（执行主机本地文件）</span>
                    <input
                      className="ui-input mono"
                      data-testid="custom-quota-input-token-file"
                      placeholder={
                        draft.tokenFilePathMaskedHint
                          ? `已配置（${draft.tokenFilePathMaskedHint}），留空保持不变`
                          : "/path/to/secret-token.txt"
                      }
                      value={draft.tokenFilePath}
                      onChange={(e) => setDraft((d) => ({ ...d, tokenFilePath: e.target.value }))}
                    />
                  </label>
                )}

                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
                  <span>响应解析格式</span>
                  <select
                    className="ui-select"
                    data-testid="custom-quota-select-format"
                    value={draft.responseFormat}
                    onChange={(e) =>
                      setDraft((d) => ({
                        ...d,
                        responseFormat: e.target.value === "mapped" ? "mapped" : "nous_v1",
                      }))
                    }
                  >
                    <option value="nous_v1">标准 nous_v1 JSON</option>
                    <option value="mapped">声明式字段映射 (mapped)</option>
                  </select>
                </label>
              </div>

              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
                <span>附加 HTTP Headers（每行一条 Key: Value；敏感 Header 自动脱敏）</span>
                <textarea
                  className="ui-input mono"
                  rows={2}
                  placeholder={"X-Tenant: team-a"}
                  value={draft.headersText}
                  onChange={(e) => setDraft((d) => ({ ...d, headersText: e.target.value }))}
                />
              </label>

              {draft.method === "POST" && (
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
                  <span>POST Request Body (可选 JSON)</span>
                  <textarea
                    className="ui-input mono"
                    rows={2}
                    placeholder='{"includeDetails": true}'
                    value={draft.body}
                    onChange={(e) => setDraft((d) => ({ ...d, body: e.target.value }))}
                  />
                </label>
              )}

              {draft.responseFormat === "mapped" && (
                <div
                  data-testid="custom-quota-fieldmap-section"
                  style={{
                    padding: 8,
                    borderRadius: "var(--radius-sm)",
                    background: "var(--bg-elevated)",
                    border: "1px solid var(--border-hairline)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 8,
                  }}
                >
                  <div style={{ fontSize: 11.5, fontWeight: 600 }}>
                    JSON 点路径映射（支持如 <code className="mono">data.total_credits</code> 或 <code className="mono">windows[0].remaining</code>）
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 6 }}>
                    {(
                      [
                        ["windowLabel", "窗口名称（静态）", "Gateway Credits"],
                        ["remainingAmount", "剩余金额路径", "data.remaining"],
                        ["usedAmount", "已用金额路径", "data.total_usage"],
                        ["limitAmount", "总额度路径", "data.total_credits"],
                        ["remainingPercent", "剩余百分比路径", "data.remaining_pct"],
                        ["usedPercent", "已用百分比路径", "data.used_pct"],
                        ["currency", "币种路径", "data.currency"],
                        ["defaultCurrency", "默认币种（静态）", "USD"],
                        ["resetsAt", "重置时间路径", "data.resets_at"],
                        ["planType", "套餐类型路径", "data.plan"],
                        ["extraUsageBalance", "额外余额路径", "data.extra.balance"],
                        ["extraUsageLimit", "额外上限路径", "data.extra.limit"],
                      ] as const
                    ).map(([fieldKey, label, placeholder]) => (
                      <label key={fieldKey} style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 11 }}>
                        <span style={{ color: "var(--text-secondary)" }}>{label}</span>
                        <input
                          className="ui-input mono"
                          placeholder={placeholder}
                          value={draft.fieldMap[fieldKey]}
                          onChange={(e) =>
                            setDraft((d) => ({
                              ...d,
                              fieldMap: { ...d.fieldMap, [fieldKey]: e.target.value },
                            }))
                          }
                        />
                      </label>
                    ))}
                  </div>
                </div>
              )}
            </>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
                <span>可执行命令（shell: false，stdout 需输出 nous_v1 JSON）</span>
                <input
                  className="ui-input mono"
                  data-testid="custom-quota-input-command"
                  placeholder="/usr/local/bin/quota-check"
                  value={draft.command}
                  onChange={(e) => setDraft((d) => ({ ...d, command: e.target.value }))}
                  required
                />
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
                <span>参数列表（每行一个参数；严禁在参数中传递密钥）</span>
                <textarea
                  className="ui-input mono"
                  rows={2}
                  placeholder={"--format\nnous_v1"}
                  value={draft.argsText}
                  onChange={(e) => setDraft((d) => ({ ...d, argsText: e.target.value }))}
                />
              </label>
            </div>
          )}

          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={draft.enabled}
                onChange={(e) => setDraft((d) => ({ ...d, enabled: e.target.checked }))}
              />
              <span>启用并显示在配额面板</span>
            </label>

            <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-sm"
                onClick={() => setFormOpen(false)}
              >
                取消
              </button>
              <button
                type="submit"
                className="ui-btn ui-btn-primary ui-btn-sm"
                data-testid="custom-quota-save-btn"
                disabled={saving}
              >
                {saving ? <Loader2 size={12} className="nous-spin" /> : <Save size={12} />}
                <span>保存配置</span>
              </button>
            </div>
          </div>
        </form>
      )}
    </section>
  );
}
