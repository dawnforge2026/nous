import { useCallback, useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  Check,
  Copy,
  ExternalLink,
  FolderOpen,
  Power,
  Puzzle,
  RotateCw,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import {
  approvePlugin,
  HubApiError,
  patchPluginState,
  type PluginSummaryItem,
} from "../../lib/api.js";
import {
  reloadHubPlugins,
  upsertPluginInStore,
  useHubPlugins,
} from "../../lib/plugin-store.js";
import { copyTextToClipboard } from "../../lib/platform.js";
import "../../styles/plugins-craft3.css";

export interface PluginsSettingsSectionProps {
  hubUrl: string;
  pluginsOverride?: readonly PluginSummaryItem[];
  onOpenPluginSurface?: (pluginId: string, surfaceId: string, slot?: string) => void;
}

export function PluginsSettingsSection({
  hubUrl,
  pluginsOverride,
  onOpenPluginSurface,
}: PluginsSettingsSectionProps) {
  const store = useHubPlugins(hubUrl, pluginsOverride);
  const [reloading, setReloading] = useState(false);
  const [busyPluginId, setBusyPluginId] = useState<string | null>(null);
  const [copiedDir, setCopiedDir] = useState(false);

  const handleReloadAll = useCallback(async () => {
    if (reloading) return;
    setReloading(true);
    try {
      await reloadHubPlugins(hubUrl);
      toast.success("已重新扫描并重载插件目录");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "重新加载插件失败");
    } finally {
      setReloading(false);
    }
  }, [hubUrl, reloading]);

  const handleApprove = useCallback(
    async (plugin: PluginSummaryItem) => {
      if (busyPluginId) return;
      setBusyPluginId(plugin.id);
      try {
        const res = await approvePlugin(hubUrl, plugin.id, {
          enable: true,
          ...(plugin.permissionsHash ? { permissionsHash: plugin.permissionsHash } : {}),
        });
        upsertPluginInStore(res.plugin);
        toast.success(`已审批并启用插件「${plugin.name}」`);
      } catch (err) {
        if (err instanceof HubApiError && err.status === 409) {
          toast.warning("插件权限哈希已变更，已自动重载最新清单");
          await reloadHubPlugins(hubUrl).catch(() => undefined);
        } else {
          toast.error(err instanceof Error ? err.message : "审批失败");
        }
      } finally {
        setBusyPluginId(null);
      }
    },
    [busyPluginId, hubUrl],
  );

  const handleToggleEnabled = useCallback(
    async (plugin: PluginSummaryItem) => {
      if (busyPluginId) return;
      setBusyPluginId(plugin.id);
      try {
        const nextEnabled = !plugin.enabled;
        const res = await patchPluginState(hubUrl, plugin.id, { enabled: nextEnabled });
        upsertPluginInStore(res.plugin);
        toast.success(nextEnabled ? `已启用「${plugin.name}」` : `已禁用「${plugin.name}」`);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "切换插件状态失败");
      } finally {
        setBusyPluginId(null);
      }
    },
    [busyPluginId, hubUrl],
  );

  const handleCopyPluginsDir = useCallback(async () => {
    if (!store.pluginsDir) return;
    const ok = await copyTextToClipboard(store.pluginsDir);
    if (ok) {
      setCopiedDir(true);
      toast.success("已复制插件目录路径");
      window.setTimeout(() => setCopiedDir(false), 1600);
    } else {
      toast.error("复制失败");
    }
  }, [store.pluginsDir]);

  const statusBadge = (plugin: PluginSummaryItem) => {
    if (plugin.status === "enabled") {
      return <span className="ui-badge ui-badge-ok">enabled</span>;
    }
    if (plugin.status === "pending_approval") {
      return <span className="ui-badge ui-badge-warn">pending_approval</span>;
    }
    if (plugin.status === "invalid") {
      return <span className="ui-badge ui-badge-danger">invalid</span>;
    }
    return <span className="ui-badge">disabled</span>;
  };

  return (
    <section className="v2-section" data-testid="settings-plugins-section">
      <div className="v2-section-header">
        <div>
          <h2 className="v2-section-title" style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Puzzle size={16} color="var(--accent-primary)" />
            <span>插件与自定义视图 (Plugins)</span>
            <span className="ui-badge" style={{ fontVariantNumeric: "tabular-nums" }}>
              {store.plugins.length}
            </span>
          </h2>
          <p className="v2-section-desc">
            管理本地发现的 Nous 插件。所有插件画布均运行在零网络沙箱（sandbox="allow-scripts"）内，首次启用或权限变更时需人工审批。
          </p>
        </div>

        <button
          type="button"
          className="ui-btn ui-btn-sm"
          data-testid="settings-plugins-reload-btn"
          disabled={reloading}
          onClick={() => void handleReloadAll()}
        >
          <RotateCw size={13} className={reloading ? "nous-spin" : undefined} />
          <span>{reloading ? "重载中…" : "重新扫描全部"}</span>
        </button>
      </div>

      {/* Plugins directory row */}
      <div
        className="v2-card"
        style={{
          padding: "10px 12px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1 }}>
          <FolderOpen size={14} color="var(--text-muted)" style={{ flexShrink: 0 }} />
          <span style={{ fontSize: 12, color: "var(--text-muted)", flexShrink: 0 }}>插件目录：</span>
          <code
            className="mono"
            data-testid="settings-plugins-dir"
            style={{
              fontSize: 12,
              color: "var(--text-primary)",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
            title={store.pluginsDir || undefined}
          >
            {store.pluginsDir || "(未加载)"}
          </code>
        </div>
        {store.pluginsDir && (
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            onClick={() => void handleCopyPluginsDir()}
          >
            {copiedDir ? <Check size={12} /> : <Copy size={12} />}
            <span>{copiedDir ? "已复制" : "复制路径"}</span>
          </button>
        )}
      </div>

      {/* Discovered plugin cards */}
      {store.plugins.length === 0 ? (
        <div
          className="v2-card"
          data-testid="settings-plugins-empty"
          style={{
            padding: "24px 16px",
            textAlign: "center",
            color: "var(--text-muted)",
            fontSize: 13,
          }}
        >
          {store.loading
            ? "正在加载插件列表…"
            : "当前插件目录下未发现插件。将包含 nous-plugin.json 的目录放入上方路径后点击「重新扫描全部」。"}
        </div>
      ) : (
        <div className="nous-settings-plugin-list">
          {store.plugins.map((plugin) => {
            const isBusy = busyPluginId === plugin.id;
            return (
              <article
                key={plugin.id}
                className="nous-settings-plugin-card"
                data-testid={`settings-plugin-card-${plugin.id}`}
                data-status={plugin.status}
              >
                <div className="nous-settings-plugin-head">
                  <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      {plugin.status === "invalid" ? (
                        <AlertTriangle size={14} color="var(--status-danger)" />
                      ) : plugin.status === "pending_approval" ? (
                        <ShieldAlert size={14} color="var(--status-warn)" />
                      ) : (
                        <ShieldCheck size={14} color="var(--status-ok)" />
                      )}
                      <strong style={{ fontSize: 13.5, color: "var(--text-primary)" }}>
                        {plugin.name}
                      </strong>
                      <code className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                        {plugin.id}
                      </code>
                      {plugin.version && <span className="ui-badge">v{plugin.version}</span>}
                      {statusBadge(plugin)}
                    </div>
                    {plugin.description && (
                      <div style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
                        {plugin.description}
                      </div>
                    )}
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <span className="ui-badge" style={{ fontSize: 11 }}>
                        视图 {plugin.surfaces.length}
                      </span>
                      <span className="ui-badge" style={{ fontSize: 11 }}>
                        数据源 {plugin.dataSources.length}
                      </span>
                      {plugin.permissions && (
                        <span className="ui-badge" style={{ fontSize: 11 }}>
                          Host Actions {plugin.permissions.hostActions.length}
                        </span>
                      )}
                      {plugin.summaryBadges.map((b, idx) => (
                        <span
                          key={`${b.label}-${idx}`}
                          className="nous-ws-slot-tab-badge"
                          data-tone={b.tone ?? "neutral"}
                        >
                          {b.label}
                          {b.count !== undefined ? ` ${b.count}` : ""}
                        </span>
                      ))}
                    </div>
                  </div>

                  <div className="nous-settings-plugin-actions">
                    {plugin.status === "pending_approval" && (
                      <button
                        type="button"
                        className="ui-btn ui-btn-primary ui-btn-xs"
                        data-testid={`settings-plugin-approve-${plugin.id}`}
                        disabled={isBusy}
                        onClick={() => void handleApprove(plugin)}
                      >
                        <ShieldCheck size={12} />
                        <span>{isBusy ? "审批中…" : "审批并启用"}</span>
                      </button>
                    )}

                    {(plugin.status === "enabled" || plugin.status === "disabled") && (
                      <button
                        type="button"
                        className={`ui-btn ui-btn-xs ${plugin.enabled ? "ui-btn-subtle" : ""}`}
                        data-testid={`settings-plugin-toggle-${plugin.id}`}
                        disabled={isBusy}
                        onClick={() => void handleToggleEnabled(plugin)}
                      >
                        <Power size={12} />
                        <span>{plugin.enabled ? "禁用" : "启用"}</span>
                      </button>
                    )}

                    {plugin.surfaces.map((surf) => (
                      <button
                        key={surf.id}
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-xs"
                        data-testid={`settings-plugin-open-${plugin.id}-${surf.id}`}
                        onClick={() => onOpenPluginSurface?.(plugin.id, surf.id, surf.slot)}
                      >
                        <ExternalLink size={12} />
                        <span>打开 {surf.title}</span>
                      </button>
                    ))}
                  </div>
                </div>

                {plugin.status === "invalid" && plugin.error && (
                  <div className="nous-settings-plugin-error">{plugin.error}</div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
