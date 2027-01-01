import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  ExternalLink,
  Loader2,
  MessageSquare,
  Radio,
  RefreshCw,
  Search,
  Send,
  Shield,
  Unlink,
} from "lucide-react";
import {
  fetchChannelBindings,
  fetchChannels,
  formatRelativeTime,
  HubApiError,
  sendChannelTestPing,
  unbindChannelConversation,
  updateChannelsConfig,
  type BotSummary,
  type ChannelAdapterStatusSummary,
  type ChannelBindingSummary,
  type ChannelConfigState,
  type ChannelNonOwnerMode,
} from "../lib/api.js";
import { useConfirm } from "./ConfirmDialog.js";

export interface ImChannelsConsoleCardProps {
  hubUrl: string;
  bots?: BotSummary[];
  onOpenSession?: (sessionId: string) => void;
  /** Optional initial snapshots for deterministic SSR/unit tests without network calls. */
  initialChannels?: ChannelAdapterStatusSummary[];
  initialConfig?: ChannelConfigState;
  initialBindings?: ChannelBindingSummary[];
}

export function ImChannelsConsoleCard({
  hubUrl,
  bots = [],
  onOpenSession,
  initialChannels,
  initialConfig,
  initialBindings,
}: ImChannelsConsoleCardProps) {
  const confirm = useConfirm();
  const hasInitialData =
    initialChannels !== undefined || initialConfig !== undefined || initialBindings !== undefined;

  const [channels, setChannels] = useState<ChannelAdapterStatusSummary[]>(
    () => initialChannels ?? [],
  );
  const [config, setConfig] = useState<ChannelConfigState>(
    () => initialConfig ?? { nonOwnerMode: "ignore", defaultBotId: null },
  );
  const [bindings, setBindings] = useState<ChannelBindingSummary[]>(() => initialBindings ?? []);
  const [loading, setLoading] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [pingingId, setPingingId] = useState<string | null>(null);
  const [unbindingKey, setUnbindingKey] = useState<string | null>(null);
  const [pingChatByChannel, setPingChatByChannel] = useState<Record<string, string>>({});

  const [filterChannelId, setFilterChannelId] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState<string>("");

  const refreshAll = useCallback(async () => {
    if (!hubUrl) return;
    setLoading(true);
    try {
      const listRes = await fetchChannels(hubUrl);
      setChannels(listRes.channels);
      setConfig(listRes.config);

      const bindingResults = await Promise.allSettled(
        listRes.channels.map((ch) => fetchChannelBindings(hubUrl, ch.id)),
      );
      const merged: ChannelBindingSummary[] = [];
      for (const r of bindingResults) {
        if (r.status === "fulfilled") {
          merged.push(...r.value.bindings);
        }
      }
      merged.sort((a, b) => b.updatedAt - a.updatedAt);
      setBindings(merged);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "加载 IM 通道状态失败");
    } finally {
      setLoading(false);
    }
  }, [hubUrl]);

  useEffect(() => {
    if (hasInitialData) return;
    void refreshAll();
  }, [hasInitialData, refreshAll]);

  const botNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const b of bots) map.set(b.id, b.name);
    return map;
  }, [bots]);

  const filteredBindings = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return bindings.filter((b) => {
      if (filterChannelId !== "all" && b.channelId !== filterChannelId) return false;
      if (!q) return true;
      return (
        b.channelId.toLowerCase().includes(q) ||
        b.conversationKey.toLowerCase().includes(q) ||
        b.sessionId.toLowerCase().includes(q) ||
        (b.botId && b.botId.toLowerCase().includes(q))
      );
    });
  }, [bindings, filterChannelId, searchQuery]);

  async function handleChangeNonOwnerMode(nextMode: ChannelNonOwnerMode) {
    if (nextMode === config.nonOwnerMode || savingConfig) return;
    setSavingConfig(true);
    try {
      const res = await updateChannelsConfig(hubUrl, { nonOwnerMode: nextMode });
      setConfig(res.config);
      toast.success(
        nextMode === "read_only_l0" || nextMode === "read_only"
          ? "已实时切换非主人消息策略为 L0 只读"
          : "已实时切换非主人消息策略为忽略非主人消息",
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "更新非主人消息策略失败");
    } finally {
      setSavingConfig(false);
    }
  }

  async function handleChangeDefaultBot(nextBotId: string) {
    const resolved = nextBotId.trim() || null;
    if (resolved === config.defaultBotId || savingConfig) return;
    setSavingConfig(true);
    try {
      const res = await updateChannelsConfig(hubUrl, { defaultBotId: resolved });
      setConfig(res.config);
      toast.success("已实时更新 IM 通道默认路由 Bot");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "更新默认路由 Bot 失败");
    } finally {
      setSavingConfig(false);
    }
  }

  async function handleSendTestPing(channelId: string) {
    setPingingId(channelId);
    try {
      const targetChatId = pingChatByChannel[channelId]?.trim() || undefined;
      const res = await sendChannelTestPing(hubUrl, channelId, {
        ...(targetChatId ? { targetChatId } : {}),
        text: "Nous Channel Bridge Connectivity Ping",
      });
      if (res.ok) {
        toast.success(`通道「${channelId}」测试 Ping 发送成功`);
      } else {
        toast.warning(res.message || `通道「${channelId}」测试 Ping 未成功`);
      }
      if (!hasInitialData) {
        void refreshAll();
      }
    } catch (err) {
      if (err instanceof HubApiError && (err.status === 501 || err.code === "NOT_SUPPORTED")) {
        toast.info(`通道「${channelId}」适配器暂未实现主动测试 Ping (501 NOT_SUPPORTED)`);
      } else {
        toast.error(err instanceof Error ? err.message : `通道「${channelId}」测试 Ping 失败`);
      }
    } finally {
      setPingingId(null);
    }
  }

  async function handleUnbind(binding: ChannelBindingSummary) {
    const ok = await confirm({
      title: `解绑外部会话「${binding.conversationKey}」？`,
      description:
        "解绑后不会删除原有 Nous 会话记录；该外部群聊/私聊的下一条入站消息将自动创建全新会话。",
      detail: `${binding.channelId} → ${binding.sessionId}`,
      confirmLabel: "确认解绑",
      variant: "danger",
    });
    if (!ok) return;

    const key = `${binding.channelId}::${binding.conversationKey}`;
    setUnbindingKey(key);
    try {
      await unbindChannelConversation(hubUrl, binding.channelId, binding.conversationKey);
      setBindings((prev) =>
        prev.filter(
          (item) =>
            !(
              item.channelId === binding.channelId &&
              item.conversationKey === binding.conversationKey
            ),
        ),
      );
      setChannels((prev) =>
        prev.map((ch) =>
          ch.id === binding.channelId
            ? { ...ch, bindingCount: Math.max(0, ch.bindingCount - 1) }
            : ch,
        ),
      );
      toast.success(`已解绑 ${binding.channelId} / ${binding.conversationKey}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "解绑外部会话失败");
    } finally {
      setUnbindingKey(null);
    }
  }

  return (
    <div
      data-testid="im-channels-console-card"
      style={{ display: "flex", flexDirection: "column", gap: 14 }}
    >
      {/* 1. Registered Adapters Status Card */}
      <section className="v2-settings-card" data-testid="im-channels-adapter-list">
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8, fontWeight: 650, fontSize: 14 }}>
            <Radio size={15} color="var(--accent-primary)" />
            <span>已注册 IM 通道适配器</span>
            <span className="ui-badge mono">{channels.length}</span>
          </div>
          <button
            type="button"
            className="ui-btn ui-btn-xs"
            data-testid="im-channels-refresh-btn"
            disabled={loading}
            onClick={() => void refreshAll()}
          >
            {loading ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
            <span>刷新状态</span>
          </button>
        </div>

        {channels.length === 0 ? (
          <div
            data-testid="im-channels-empty-state"
            style={{
              fontSize: 12.5,
              color: "var(--text-muted)",
              padding: "14px 12px",
              borderRadius: "var(--radius-sm)",
              border: "1px dashed var(--border-hairline)",
              lineHeight: 1.55,
            }}
          >
            当前 Hub 尚未挂载任何 IM 通道适配器（Feishu / Telegram / Webhook）。在 Profile 配置并启动通道后，可在此查看实时在线状态、发送测试 Ping 与管理外部会话绑定（页面绝不展示任何密钥或 Token）。
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {channels.map((ch) => (
              <div
                key={ch.id}
                data-testid={`im-channel-card-${ch.id}`}
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: "var(--radius-sm)",
                  padding: "10px 12px",
                  background: "var(--bg-subtle)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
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
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span
                      className={`status-dot ${ch.connected ? "online" : "offline"}`}
                      data-testid={`im-channel-lamp-${ch.id}`}
                      data-connected={ch.connected ? "true" : "false"}
                    />
                    <strong style={{ fontSize: 13 }}>{ch.id}</strong>
                    <span className="ui-badge mono">{ch.platform}</span>
                    <span className={`ui-badge ${ch.connected ? "ui-badge-ok" : "ui-badge-warn"}`}>
                      {ch.connected ? "在线" : "离线"}
                    </span>
                    <span className="ui-badge mono">{ch.bindingCount} 绑定</span>
                    <span className={`ui-badge ${ch.configuredAuth ? "ui-badge-ok" : ""}`}>
                      {ch.configuredAuth ? "凭据已配置" : "未配置凭据"}
                    </span>
                  </div>

                  <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <input
                      type="text"
                      className="ui-input mono"
                      data-testid={`im-channel-ping-chat-${ch.id}`}
                      placeholder="可选 targetChatId"
                      style={{ height: 24, fontSize: 11, width: 136 }}
                      value={pingChatByChannel[ch.id] ?? ""}
                      onChange={(e) =>
                        setPingChatByChannel((prev) => ({ ...prev, [ch.id]: e.target.value }))
                      }
                    />
                    <button
                      type="button"
                      className="ui-btn ui-btn-xs"
                      data-testid={`im-channel-test-ping-btn-${ch.id}`}
                      disabled={pingingId === ch.id}
                      onClick={() => void handleSendTestPing(ch.id)}
                    >
                      {pingingId === ch.id ? (
                        <Loader2 size={11} className="animate-spin" />
                      ) : (
                        <Send size={11} />
                      )}
                      <span>发送测试 Ping</span>
                    </button>
                  </div>
                </div>

                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 14,
                    flexWrap: "wrap",
                    fontSize: 11.5,
                    color: "var(--text-muted)",
                  }}
                >
                  <span>
                    最近入站：{ch.lastInboundAt ? formatRelativeTime(ch.lastInboundAt) : "暂无"}
                  </span>
                  <span>
                    最近出站：{ch.lastOutboundAt ? formatRelativeTime(ch.lastOutboundAt) : "暂无"}
                  </span>
                </div>

                {ch.lastError && (
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      fontSize: 11.5,
                      color: "var(--status-danger)",
                    }}
                  >
                    <AlertTriangle size={12} style={{ flexShrink: 0 }} />
                    <span>{ch.lastError}</span>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 2. Live Non-Owner Security Policy & Default Bot Routing */}
      <section className="v2-settings-card" data-testid="im-channels-config-card">
        <div className="v2-settings-row">
          <div style={{ flex: "1 1 240px" }}>
            <div
              className="v2-settings-row-title"
              style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
            >
              <Shield size={14} color="var(--accent-primary)" />
              <span>非主人入站消息安全策略 (nonOwnerMode)</span>
            </div>
            <div className="v2-settings-row-desc">
              无需重启 Hub 即时生效。非主人用户永远无法触发 L2 审批、技能入库或写入工具。
            </div>
          </div>

          <div className="nous-segmented" role="radiogroup" aria-label="非主人消息策略">
            <button
              type="button"
              role="radio"
              data-testid="im-channels-non-owner-read_only_l0"
              aria-checked={config.nonOwnerMode === "read_only_l0" || config.nonOwnerMode === "read_only"}
              data-active={config.nonOwnerMode === "read_only_l0" || config.nonOwnerMode === "read_only"}
              className="nous-segmented-item"
              disabled={savingConfig}
              onClick={() => void handleChangeNonOwnerMode("read_only_l0")}
            >
              L0 只读
            </button>
            <button
              type="button"
              role="radio"
              data-testid="im-channels-non-owner-ignore"
              aria-checked={config.nonOwnerMode === "ignore"}
              data-active={config.nonOwnerMode === "ignore"}
              className="nous-segmented-item"
              disabled={savingConfig}
              onClick={() => void handleChangeNonOwnerMode("ignore")}
            >
              忽略非主人消息
            </button>
          </div>
        </div>

        <div className="v2-settings-row">
          <div style={{ flex: "1 1 220px" }}>
            <div className="v2-settings-row-title">默认路由 Bot</div>
            <div className="v2-settings-row-desc">
              未命中显式通道规则或 @提及 时的默认承接 Bot。
            </div>
          </div>
          <select
            aria-label="IM 通道默认路由 Bot"
            data-testid="im-channels-default-bot-select"
            className="ui-select"
            style={{ height: 30, fontSize: 12, minWidth: 180 }}
            disabled={savingConfig}
            value={config.defaultBotId ?? ""}
            onChange={(e) => void handleChangeDefaultBot(e.target.value)}
          >
            <option value="">自动选择首个可用 Bot</option>
            {bots.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name} ({b.id})
              </option>
            ))}
            {config.defaultBotId && !bots.some((b) => b.id === config.defaultBotId) && (
              <option value={config.defaultBotId}>{config.defaultBotId}</option>
            )}
          </select>
        </div>
      </section>

      {/* 3. Filterable External Conversation Bindings Table */}
      <section className="v2-settings-card" data-testid="im-channels-bindings-card">
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8, fontWeight: 650, fontSize: 14 }}>
            <MessageSquare size={15} color="var(--accent-primary)" />
            <span>外部会话绑定表</span>
            <span className="ui-badge mono">{filteredBindings.length}</span>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <select
              aria-label="按通道筛选绑定"
              data-testid="im-channels-bindings-filter"
              className="ui-select"
              style={{ height: 28, fontSize: 12 }}
              value={filterChannelId}
              onChange={(e) => setFilterChannelId(e.target.value)}
            >
              <option value="all">全部通道</option>
              {channels.map((ch) => (
                <option key={ch.id} value={ch.id}>
                  {ch.id} ({ch.platform})
                </option>
              ))}
            </select>

            <div style={{ position: "relative", display: "inline-flex", alignItems: "center" }}>
              <Search
                size={12}
                color="var(--text-muted)"
                style={{ position: "absolute", left: 8, pointerEvents: "none" }}
              />
              <input
                type="text"
                className="ui-input"
                data-testid="im-channels-bindings-search"
                placeholder="筛选会话 / conversationKey..."
                style={{ height: 28, fontSize: 12, paddingLeft: 26, width: 200 }}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </div>
          </div>
        </div>

        {filteredBindings.length === 0 ? (
          <div
            style={{
              fontSize: 12,
              color: "var(--text-muted)",
              padding: "12px",
              borderRadius: "var(--radius-sm)",
              border: "1px dashed var(--border-hairline)",
            }}
          >
            暂无匹配的外部会话绑定。
          </div>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table
              data-testid="im-channels-bindings-table"
              style={{
                width: "100%",
                borderCollapse: "collapse",
                fontSize: 12,
              }}
            >
              <thead>
                <tr
                  style={{
                    borderBottom: "1px solid var(--border-hairline)",
                    color: "var(--text-muted)",
                    textAlign: "left",
                  }}
                >
                  <th style={{ padding: "6px 8px", fontWeight: 600 }}>通道</th>
                  <th style={{ padding: "6px 8px", fontWeight: 600 }}>外部会话 Key</th>
                  <th style={{ padding: "6px 8px", fontWeight: 600 }}>关联 Nous 会话</th>
                  <th style={{ padding: "6px 8px", fontWeight: 600 }}>更新时间</th>
                  <th style={{ padding: "6px 8px", fontWeight: 600, textAlign: "right" }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {filteredBindings.map((b) => {
                  const rowKey = `${b.channelId}::${b.conversationKey}`;
                  const botLabel = b.botId ? botNameById.get(b.botId) ?? b.botId : null;
                  return (
                    <tr
                      key={rowKey}
                      data-testid={`im-channel-binding-row-${b.channelId}-${b.conversationKey}`}
                      style={{ borderBottom: "1px solid var(--border-hairline)" }}
                    >
                      <td style={{ padding: "8px" }}>
                        <span className="ui-badge mono">{b.channelId}</span>
                      </td>
                      <td style={{ padding: "8px" }}>
                        <code className="mono" style={{ fontSize: 11.5 }}>
                          {b.conversationKey}
                        </code>
                      </td>
                      <td style={{ padding: "8px" }}>
                        <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          {onOpenSession ? (
                            <button
                              type="button"
                              className="ui-btn ui-btn-ghost ui-btn-xs mono"
                              data-testid={`im-channel-jump-session-${b.sessionId}`}
                              onClick={() => onOpenSession(b.sessionId)}
                              title={`跳转到会话 ${b.sessionId}`}
                            >
                              <span>{b.sessionId}</span>
                              <ExternalLink size={11} />
                            </button>
                          ) : (
                            <code className="mono">{b.sessionId}</code>
                          )}
                          {botLabel && <span className="ui-badge">{botLabel}</span>}
                        </div>
                      </td>
                      <td style={{ padding: "8px", color: "var(--text-muted)", whiteSpace: "nowrap" }}>
                        {formatRelativeTime(b.updatedAt)}
                      </td>
                      <td style={{ padding: "8px", textAlign: "right" }}>
                        <button
                          type="button"
                          className="ui-btn ui-btn-danger-ghost ui-btn-xs"
                          data-testid={`im-channel-unbind-btn-${b.channelId}-${b.conversationKey}`}
                          disabled={unbindingKey === rowKey}
                          onClick={() => void handleUnbind(b)}
                        >
                          {unbindingKey === rowKey ? (
                            <Loader2 size={11} className="animate-spin" />
                          ) : (
                            <Unlink size={11} />
                          )}
                          <span>解绑</span>
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
