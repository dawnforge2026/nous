import { useEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { toast } from "sonner";
import {
  Activity,
  CheckCircle2,
  Eye,
  EyeOff,
  Lock,
  Pencil,
  Plug,
  Plus,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import {
  hubFetch,
  probeBotMcpServer,
  type BotSummary,
  type McpKeyValueEntry,
  type McpServerConfigItem,
  type McpServerProbeResult,
} from "../lib/api.js";
import { useImeCompositionGuard } from "../lib/ime.js";
import { useConfirm } from "./ConfirmDialog.js";

export type McpTransportType = "http" | "sse" | "stdio";

export const MASKED_SECRET_PLACEHOLDER = "••••••••";

export interface McpEditorDraft {
  type: McpTransportType;
  name: string;
  url: string;
  headers: McpKeyValueEntry[];
  command: string;
  argsText: string;
  env: McpKeyValueEntry[];
}

export interface BotMcpServersCardProps {
  hubUrl: string;
  bot: BotSummary;
  onRefresh: () => void;
  /** Optional initial modal state for deterministic component testing. */
  initialModalOpen?: boolean;
  /** Optional initial probe results keyed by server name. */
  initialProbeResults?: Record<string, McpServerProbeResult>;
}

const BLOCKED_METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
  "instance-data.ec2.internal",
  "metadata.azure.internal",
  "metadata.tencentyun.com",
  "100.100.100.200",
]);

const UNSAFE_CMD_REGEX = /[;&|`$()<>\r\n\0]/;

export function parseArgsInput(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.includes("\n")) {
    return trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  }
  return trimmed.split(/\s+/).filter(Boolean);
}

export function formatMcpTargetSummary(server: McpServerConfigItem): string {
  if (server.type === "http" || server.type === "sse") {
    return server.url;
  }
  return [server.command, ...(server.args ?? [])].join(" ");
}

export function getMcpTransportLabel(type: McpTransportType): string {
  if (type === "http") return "HTTP";
  if (type === "sse") return "SSE";
  return "Stdio";
}

export function isSensitiveFieldName(name: string): boolean {
  return /token|secret|api[-_]?key|access[-_]?key|private[-_]?key|auth|password|passwd|cookie|credential|bearer|signing/i.test(
    name.trim(),
  );
}

const RESERVED_HUB_MCP_NAME_RE = /^nous[-_]hub(?:[-_].+)?$/i;

export function isReservedHubMcpServerName(name: string): boolean {
  return RESERVED_HUB_MCP_NAME_RE.test(name.trim());
}

export function validateMcpEditorDraft(
  draft: McpEditorDraft,
  existingServers: readonly McpServerConfigItem[],
  editingOriginalName: string | null,
): string | null {
  const cleanName = draft.name.trim();
  if (!cleanName) {
    return "请输入 MCP 服务名称";
  }
  if (isReservedHubMcpServerName(cleanName)) {
    return `名称 "${cleanName}" 属于系统内置保留命名空间（nous-hub / nous-hub-* / nous-hub_*），请更换其他名称`;
  }
  const origLower = editingOriginalName?.trim().toLowerCase() ?? null;
  const hasDuplicate = existingServers.some((srv) => {
    const lower = srv.name.trim().toLowerCase();
    return lower === cleanName.toLowerCase() && lower !== origLower;
  });
  if (hasDuplicate) {
    return `已存在同名 MCP 服务 "${cleanName}"`;
  }

  if (draft.type === "http" || draft.type === "sse") {
    const rawUrl = draft.url.trim();
    if (!rawUrl) {
      return "请输入 HTTP / SSE 端点 URL";
    }
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return "端点 URL 格式无效，请输入完整的 http:// 或 https:// 地址";
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "仅支持 http:// 或 https:// 协议";
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (
      BLOCKED_METADATA_HOSTS.has(host) ||
      host.endsWith(".metadata.google.internal") ||
      host.startsWith("169.254.") ||
      host === "0.0.0.0" ||
      /^fe[89ab][0-9a-f]:/i.test(host) ||
      host === "fd00:ec2::254" ||
      /^::ffff:(169\.254\.|a9fe:)/i.test(host)
    ) {
      return `已拦截不安全的云元数据或链路本地地址 "${host}"`;
    }
    return null;
  }

  const cmd = draft.command.trim();
  if (!cmd) {
    return "请输入 Stdio 可执行命令（例如 npx、node、uvx）";
  }
  if (UNSAFE_CMD_REGEX.test(cmd) || /\s/.test(cmd) || cmd.startsWith("-")) {
    return "命令必须是单个可执行文件名或路径，禁止包含空格或 Shell 元字符（参数请填在 Args 栏）";
  }
  return null;
}

export function buildMcpServerFromDraft(draft: McpEditorDraft): McpServerConfigItem {
  const cleanName = draft.name.trim();
  if (draft.type === "http" || draft.type === "sse") {
    const headers = draft.headers
      .map((h) => ({ name: h.name.trim(), value: h.value }))
      .filter((h) => h.name.length > 0);
    return {
      type: draft.type,
      name: cleanName,
      url: draft.url.trim(),
      headers,
    };
  }
  const env = draft.env
    .map((e) => ({ name: e.name.trim(), value: e.value }))
    .filter((e) => e.name.length > 0);
  return {
    type: "stdio",
    name: cleanName,
    command: draft.command.trim(),
    args: parseArgsInput(draft.argsText),
    env,
  };
}

export function buildNextMcpServersList(
  existingServers: readonly McpServerConfigItem[],
  nextServer: McpServerConfigItem,
  editingOriginalName: string | null,
): McpServerConfigItem[] {
  const targetOrig = editingOriginalName?.trim().toLowerCase() ?? null;
  const filtered = existingServers.filter((srv) => {
    const lower = srv.name.trim().toLowerCase();
    if (targetOrig && lower === targetOrig) return false;
    if (lower === nextServer.name.trim().toLowerCase()) return false;
    return true;
  });
  return [...filtered, nextServer];
}

function createEmptyDraft(): McpEditorDraft {
  return {
    type: "http",
    name: "",
    url: "",
    headers: [],
    command: "",
    argsText: "",
    env: [],
  };
}

function createDraftFromServer(server: McpServerConfigItem): McpEditorDraft {
  if (server.type === "http" || server.type === "sse") {
    return {
      type: server.type,
      name: server.name,
      url: server.url,
      headers: (server.headers ?? []).map((h) => ({ ...h })),
      command: "",
      argsText: "",
      env: [],
    };
  }
  return {
    type: "stdio",
    name: server.name,
    url: "",
    headers: [],
    command: server.command,
    argsText: (server.args ?? []).join(" "),
    env: (server.env ?? []).map((e) => ({ ...e })),
  };
}

export function BotMcpServersCard({
  hubUrl,
  bot,
  onRefresh,
  initialModalOpen = false,
  initialProbeResults,
}: BotMcpServersCardProps) {
  const confirm = useConfirm();
  const nameIme = useImeCompositionGuard();

  const servers: McpServerConfigItem[] = bot.mcpServers ?? [];

  const [modalOpen, setModalOpen] = useState(initialModalOpen);
  const [editingOriginalName, setEditingOriginalName] = useState<string | null>(null);
  const [draft, setDraft] = useState<McpEditorDraft>(createEmptyDraft);
  const [saving, setSaving] = useState(false);
  const [probingNames, setProbingNames] = useState<Record<string, boolean>>({});
  const [probeResults, setProbeResults] = useState<Record<string, McpServerProbeResult>>(
    () => initialProbeResults ?? {},
  );
  const [revealedKeys, setRevealedKeys] = useState<Record<string, boolean>>({});

  const activeBotIdRef = useRef(bot.id);
  const prevBotIdRef = useRef(bot.id);
  activeBotIdRef.current = bot.id;

  // Reset modal, draft, and probe caches whenever the active Bot switches (even if unkeyed)
  useEffect(() => {
    if (prevBotIdRef.current === bot.id) return;
    prevBotIdRef.current = bot.id;
    setModalOpen(false);
    setEditingOriginalName(null);
    setDraft(createEmptyDraft());
    setSaving(false);
    setProbingNames({});
    setProbeResults({});
    setRevealedKeys({});
  }, [bot.id]);

  const validationError = validateMcpEditorDraft(draft, servers, editingOriginalName);

  function openAddModal() {
    setEditingOriginalName(null);
    setDraft(createEmptyDraft());
    setRevealedKeys({});
    setModalOpen(true);
  }

  function openEditModal(server: McpServerConfigItem) {
    setEditingOriginalName(server.name);
    setDraft(createDraftFromServer(server));
    setRevealedKeys({});
    setModalOpen(true);
  }

  async function persistServers(nextServers: McpServerConfigItem[]): Promise<void> {
    await hubFetch(hubUrl, `/api/v1/bots/${encodeURIComponent(bot.id)}`, {
      method: "PATCH",
      body: JSON.stringify({ mcpServers: nextServers }),
    });
  }

  async function handleProbeExisting(serverName: string) {
    const capturedBotId = bot.id;
    setProbingNames((prev) => ({ ...prev, [serverName]: true }));
    try {
      const res = await probeBotMcpServer(hubUrl, capturedBotId, { serverName });
      if (activeBotIdRef.current !== capturedBotId) return;
      setProbeResults((prev) => ({ ...prev, [serverName]: res }));
      if (res.ok) {
        toast.success(`MCP 服务 "${serverName}" 探测通过 (${res.latencyMs}ms)`);
      } else {
        toast.warning(`MCP 服务 "${serverName}" 探测未通过：${res.message}`);
      }
    } catch (err) {
      if (activeBotIdRef.current !== capturedBotId) return;
      const msg = err instanceof Error ? err.message : "探测失败";
      setProbeResults((prev) => ({
        ...prev,
        [serverName]: {
          ok: false,
          type: "http",
          name: serverName,
          latencyMs: 0,
          message: msg,
        },
      }));
      toast.error(msg);
    } finally {
      if (activeBotIdRef.current === capturedBotId) {
        setProbingNames((prev) => ({ ...prev, [serverName]: false }));
      }
    }
  }

  async function handleSave(andProbe: boolean) {
    if (validationError) {
      toast.error(validationError);
      return;
    }
    setSaving(true);
    try {
      const nextServer = buildMcpServerFromDraft(draft);
      const nextList = buildNextMcpServersList(servers, nextServer, editingOriginalName);
      await persistServers(nextList);
      setModalOpen(false);
      onRefresh();

      if (andProbe) {
        toast.success(`已保存 MCP 服务 "${nextServer.name}"，正在执行连通性探测...`);
        await handleProbeExisting(nextServer.name);
      } else {
        toast.success(
          editingOriginalName
            ? `已更新外部 MCP 服务 "${nextServer.name}"`
            : `已添加外部 MCP 服务 "${nextServer.name}"`,
        );
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "保存外部 MCP 服务失败");
    } finally {
      setSaving(false);
    }
  }

  async function handleRemove(server: McpServerConfigItem) {
    const ok = await confirm({
      title: `移除外部 MCP 服务 "${server.name}"？`,
      description: "移除后，新创建的会话将不再挂载该外部 MCP 工具服务（不影响内置 nous-hub）。",
      detail: `${getMcpTransportLabel(server.type)} · ${formatMcpTargetSummary(server)}`,
      confirmLabel: "确认移除",
      variant: "danger",
    });
    if (!ok) return;
    try {
      const nextList = servers.filter(
        (s) => s.name.trim().toLowerCase() !== server.name.trim().toLowerCase(),
      );
      await persistServers(nextList);
      setProbeResults((prev) => {
        const copy = { ...prev };
        delete copy[server.name];
        return copy;
      });
      toast.success(`已移除外部 MCP 服务 "${server.name}"`);
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "移除失败");
    }
  }

  function updateKvRow(
    field: "headers" | "env",
    index: number,
    patch: Partial<McpKeyValueEntry>,
  ) {
    setDraft((prev) => {
      const list = prev[field].map((item, idx) => (idx === index ? { ...item, ...patch } : item));
      return { ...prev, [field]: list };
    });
  }

  function addKvRow(field: "headers" | "env") {
    setDraft((prev) => ({
      ...prev,
      [field]: [...prev[field], { name: "", value: "" }],
    }));
  }

  function removeKvRow(field: "headers" | "env", index: number) {
    setDraft((prev) => ({
      ...prev,
      [field]: prev[field].filter((_, idx) => idx !== index),
    }));
  }

  return (
    <section
      data-testid="bot-mcp-servers-card"
      style={{
        border: "1px solid var(--border-hairline)",
        borderRadius: "var(--radius-md)",
        padding: 16,
        background: "var(--bg-surface)",
        display: "flex",
        flexDirection: "column",
        gap: 12,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          flexWrap: "wrap",
        }}
      >
        <div>
          <div
            style={{
              fontSize: 13.5,
              fontWeight: 650,
              display: "flex",
              alignItems: "center",
              gap: 6,
            }}
          >
            <Plug size={14} color="var(--accent-primary)" />
            <span>外部 MCP 工具服务</span>
            <span className="ui-badge mono">{servers.length}</span>
          </div>
          <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 2 }}>
            为该 Bot 挂载自定义 HTTP / SSE / Stdio MCP 服务器；敏感请求头与环境变量在读取时自动脱敏，禁止覆盖内置{" "}
            <code className="mono">nous-hub</code> / <code className="mono">nous-hub_*</code>。
          </div>
        </div>

        <button
          type="button"
          className="ui-btn ui-btn-primary ui-btn-xs"
          data-testid="bot-mcp-add-btn"
          onClick={openAddModal}
        >
          <Plus size={12} />
          <span>添加 MCP 服务</span>
        </button>
      </div>

      {servers.length === 0 ? (
        <div
          style={{
            padding: "14px 12px",
            borderRadius: "var(--radius-sm)",
            border: "1px dashed var(--border-hairline)",
            background: "var(--bg-subtle)",
            fontSize: 12,
            color: "var(--text-muted)",
          }}
        >
          尚未配置外部 MCP 工具服务。点击右上角「+ 添加 MCP 服务」接入 HTTP、SSE 或本地 Stdio MCP 工具，并支持一键连通性探测。
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {servers.map((srv) => {
            const isHttpLike = srv.type === "http" || srv.type === "sse";
            const kvCount =
              srv.type === "stdio" ? (srv.env?.length ?? 0) : (srv.headers?.length ?? 0);
            const maskedCount =
              srv.type === "stdio"
                ? (srv.maskedEnvKeys?.length ?? 0)
                : (srv.maskedHeaderKeys?.length ?? 0);
            const probing = Boolean(probingNames[srv.name]);
            const probe = probeResults[srv.name];

            return (
              <div
                key={srv.name}
                data-testid="bot-mcp-server-row"
                data-mcp-server-name={srv.name}
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: "var(--radius-sm)",
                  padding: "10px 12px",
                  background: "var(--bg-canvas)",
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
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 7,
                      flexWrap: "wrap",
                      minWidth: 0,
                      flex: "1 1 240px",
                    }}
                  >
                    <strong className="mono" style={{ fontSize: 12.5 }}>
                      {srv.name}
                    </strong>
                    <span className="ui-badge ui-badge-accent mono">
                      {getMcpTransportLabel(srv.type)}
                    </span>
                    {kvCount > 0 && (
                      <span
                        className="ui-badge mono"
                        title={
                          maskedCount > 0
                            ? `包含 ${maskedCount} 项已脱敏敏感键值`
                            : undefined
                        }
                      >
                        {maskedCount > 0 && <Lock size={10} />}
                        <span>
                          {isHttpLike ? `Headers: ${kvCount}` : `Env: ${kvCount}`}
                          {maskedCount > 0 ? ` (${maskedCount} 脱敏)` : ""}
                        </span>
                      </span>
                    )}
                    {probe && (
                      <span
                        data-testid={`bot-mcp-probe-badge-${srv.name}`}
                        className={`ui-badge mono ${probe.ok ? "ui-badge-ok" : "ui-badge-danger"}`}
                        title={probe.message}
                      >
                        {probe.ok ? <CheckCircle2 size={11} /> : <XCircle size={11} />}
                        <span>
                          {probe.ok
                            ? `OK · ${probe.latencyMs}ms${probe.statusCode ? ` · ${probe.statusCode}` : ""}`
                            : `失败 · ${probe.message.slice(0, 48)}`}
                        </span>
                      </span>
                    )}
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                    <button
                      type="button"
                      className="ui-btn ui-btn-xs"
                      data-testid={`bot-mcp-probe-btn-${srv.name}`}
                      disabled={probing}
                      onClick={() => void handleProbeExisting(srv.name)}
                    >
                      <Activity size={11} />
                      <span>{probing ? "探测中..." : "探测"}</span>
                    </button>
                    <button
                      type="button"
                      className="ui-btn ui-btn-xs"
                      data-testid={`bot-mcp-edit-btn-${srv.name}`}
                      onClick={() => openEditModal(srv)}
                    >
                      <Pencil size={11} />
                      <span>编辑</span>
                    </button>
                    <button
                      type="button"
                      className="ui-btn ui-btn-danger-ghost ui-btn-xs"
                      data-testid={`bot-mcp-remove-btn-${srv.name}`}
                      onClick={() => void handleRemove(srv)}
                    >
                      <Trash2 size={11} />
                      <span>移除</span>
                    </button>
                  </div>
                </div>

                <div
                  className="mono"
                  style={{
                    fontSize: 11.5,
                    color: "var(--text-muted)",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                  title={formatMcpTargetSummary(srv)}
                >
                  {formatMcpTargetSummary(srv)}
                </div>

                {probe && probe.resolvedPath && (
                  <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                    已解析可执行路径：{probe.resolvedPath}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Add / Edit External MCP Server Modal */}
      <Dialog.Root open={modalOpen} onOpenChange={setModalOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="radix-overlay" />
          <Dialog.Content
            data-testid="bot-mcp-editor-modal"
            className="radix-content"
            style={{
              width: "min(620px, calc(100vw - 24px))",
              maxHeight: "calc(100vh - 48px)",
              display: "flex",
              flexDirection: "column",
              gap: 14,
              overflowY: "auto",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
              <div>
                <Dialog.Title style={{ margin: 0, fontSize: 16, fontWeight: 650 }}>
                  {editingOriginalName ? `编辑外部 MCP 服务 · ${editingOriginalName}` : "添加外部 MCP 服务"}
                </Dialog.Title>
                <Dialog.Description style={{ margin: "3px 0 0", fontSize: 12, color: "var(--text-muted)" }}>
                  支持 HTTP、SSE 与本地 Stdio 传输；敏感密钥仅保存在 Hub 端并在读取时脱敏。
                </Dialog.Description>
              </div>
              <Dialog.Close asChild>
                <button type="button" className="ui-btn ui-btn-ghost ui-btn-xs" aria-label="关闭">
                  <X size={14} />
                </button>
              </Dialog.Close>
            </div>

            {/* Transport selector */}
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <label style={{ fontSize: 12, fontWeight: 600 }}>传输协议 (Transport)</label>
              <div className="nous-segmented" role="radiogroup" aria-label="MCP 传输协议">
                {(["http", "sse", "stdio"] as const).map((t) => (
                  <button
                    key={t}
                    type="button"
                    data-testid={`bot-mcp-type-${t}`}
                    className="nous-segmented-item"
                    data-active={draft.type === t}
                    onClick={() => setDraft((prev) => ({ ...prev, type: t }))}
                  >
                    {getMcpTransportLabel(t)}
                  </button>
                ))}
              </div>
            </div>

            {/* Server Name */}
            <div>
              <label
                htmlFor="bot-mcp-name-input"
                style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}
              >
                服务名称 (Name)
              </label>
              <input
                id="bot-mcp-name-input"
                data-testid="bot-mcp-name-input"
                className="ui-input mono"
                placeholder="例如 docs-mcp、linear-mcp（禁止使用 nous-hub / nous-hub-* / nous-hub_*）"
                value={draft.name}
                onChange={(e) => setDraft((prev) => ({ ...prev, name: e.target.value }))}
                {...nameIme.compositionProps}
              />
            </div>

            {draft.type === "http" || draft.type === "sse" ? (
              <>
                <div>
                  <label
                    htmlFor="bot-mcp-url-input"
                    style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}
                  >
                    端点 URL ({draft.type.toUpperCase()})
                  </label>
                  <input
                    id="bot-mcp-url-input"
                    data-testid="bot-mcp-url-input"
                    className="ui-input mono"
                    placeholder="https://mcp.example.com/mcp"
                    value={draft.url}
                    onChange={(e) => setDraft((prev) => ({ ...prev, url: e.target.value }))}
                  />
                </div>

                {/* Optional Headers */}
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                    <label style={{ fontSize: 12, fontWeight: 600 }}>自定义请求头 (Headers，可选)</label>
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      data-testid="bot-mcp-add-header-btn"
                      onClick={() => addKvRow("headers")}
                    >
                      <Plus size={11} />
                      <span>添加请求头</span>
                    </button>
                  </div>
                  {draft.headers.map((entry, idx) => {
                    const rowKey = `header-${idx}`;
                    const sensitive = isSensitiveFieldName(entry.name) || entry.value === MASKED_SECRET_PLACEHOLDER;
                    const revealed = Boolean(revealedKeys[rowKey]);
                    return (
                      <div key={rowKey} className="nous-form-grid-kv">
                        <input
                          className="ui-input mono"
                          placeholder="Header 名称 (如 Authorization)"
                          value={entry.name}
                          onChange={(e) => updateKvRow("headers", idx, { name: e.target.value })}
                        />
                        <input
                          type={sensitive && !revealed ? "password" : "text"}
                          className="ui-input mono"
                          placeholder={
                            entry.value === MASKED_SECRET_PLACEHOLDER
                              ? "••••••••（保持原值）"
                              : "值"
                          }
                          value={entry.value}
                          onChange={(e) => updateKvRow("headers", idx, { value: e.target.value })}
                        />
                        {sensitive ? (
                          <button
                            type="button"
                            className="ui-btn ui-btn-ghost ui-btn-xs"
                            style={{ height: 32 }}
                            title={revealed ? "隐藏" : "显示"}
                            aria-label={revealed ? "隐藏请求头值" : "显示请求头值"}
                            onClick={() =>
                              setRevealedKeys((prev) => ({ ...prev, [rowKey]: !prev[rowKey] }))
                            }
                          >
                            {revealed ? <EyeOff size={12} /> : <Eye size={12} />}
                          </button>
                        ) : (
                          <span />
                        )}
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          style={{ height: 32 }}
                          aria-label="删除请求头"
                          onClick={() => removeKvRow("headers", idx)}
                        >
                          <X size={12} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </>
            ) : (
              <>
                <div className="nous-form-grid-2">
                  <div>
                    <label
                      htmlFor="bot-mcp-command-input"
                      style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}
                    >
                      可执行命令 (Command)
                    </label>
                    <input
                      id="bot-mcp-command-input"
                      data-testid="bot-mcp-command-input"
                      className="ui-input mono"
                      placeholder="例如 npx、node、uvx"
                      value={draft.command}
                      onChange={(e) => setDraft((prev) => ({ ...prev, command: e.target.value }))}
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="bot-mcp-args-input"
                      style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}
                    >
                      命令参数 (Args，空格或换行分隔)
                    </label>
                    <input
                      id="bot-mcp-args-input"
                      data-testid="bot-mcp-args-input"
                      className="ui-input mono"
                      placeholder="-y @modelcontextprotocol/server-filesystem /workspace"
                      value={draft.argsText}
                      onChange={(e) => setDraft((prev) => ({ ...prev, argsText: e.target.value }))}
                    />
                  </div>
                </div>

                {/* Optional Env Variables */}
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                    <label style={{ fontSize: 12, fontWeight: 600 }}>环境变量 (Env，可选)</label>
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      data-testid="bot-mcp-add-env-btn"
                      onClick={() => addKvRow("env")}
                    >
                      <Plus size={11} />
                      <span>添加环境变量</span>
                    </button>
                  </div>
                  {draft.env.map((entry, idx) => {
                    const rowKey = `env-${idx}`;
                    const revealed = Boolean(revealedKeys[rowKey]);
                    return (
                      <div key={rowKey} className="nous-form-grid-kv">
                        <input
                          className="ui-input mono"
                          placeholder="变量名 (如 API_KEY)"
                          value={entry.name}
                          onChange={(e) => updateKvRow("env", idx, { name: e.target.value })}
                        />
                        <input
                          type={revealed ? "text" : "password"}
                          className="ui-input mono"
                          placeholder={
                            entry.value === MASKED_SECRET_PLACEHOLDER
                              ? "••••••••（保持原密钥）"
                              : "变量值（默认掩码）"
                          }
                          value={entry.value}
                          onChange={(e) => updateKvRow("env", idx, { value: e.target.value })}
                        />
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          style={{ height: 32 }}
                          title={revealed ? "隐藏" : "显示"}
                          aria-label={revealed ? "隐藏环境变量值" : "显示环境变量值"}
                          onClick={() =>
                            setRevealedKeys((prev) => ({ ...prev, [rowKey]: !prev[rowKey] }))
                          }
                        >
                          {revealed ? <EyeOff size={12} /> : <Eye size={12} />}
                        </button>
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          style={{ height: 32 }}
                          aria-label="删除环境变量"
                          onClick={() => removeKvRow("env", idx)}
                        >
                          <X size={12} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </>
            )}

            {/* Inline validation message */}
            {validationError && (draft.name.length > 0 || draft.url.length > 0 || draft.command.length > 0) && (
              <div
                data-testid="bot-mcp-validation-error"
                style={{
                  padding: "8px 10px",
                  borderRadius: "var(--radius-sm)",
                  background: "var(--status-danger-bg, rgba(220, 38, 38, 0.08))",
                  border: "1px solid var(--status-danger)",
                  color: "var(--status-danger)",
                  fontSize: 12,
                }}
              >
                {validationError}
              </div>
            )}

            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "flex-end",
                gap: 8,
                paddingTop: 4,
                borderTop: "1px solid var(--border-hairline)",
              }}
            >
              <Dialog.Close asChild>
                <button type="button" className="ui-btn ui-btn-ghost ui-btn-sm" disabled={saving}>
                  取消
                </button>
              </Dialog.Close>
              <button
                type="button"
                className="ui-btn ui-btn-sm"
                data-testid="bot-mcp-save-btn"
                disabled={saving || Boolean(validationError)}
                onClick={() => void handleSave(false)}
              >
                仅保存
              </button>
              <button
                type="button"
                className="ui-btn ui-btn-primary ui-btn-sm"
                data-testid="bot-mcp-save-probe-btn"
                disabled={saving || Boolean(validationError)}
                onClick={() => void handleSave(true)}
              >
                <Activity size={13} />
                <span>{saving ? "保存中..." : "保存并探测"}</span>
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </section>
  );
}
