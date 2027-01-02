import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Download, LogOut, Settings } from "lucide-react";
import "../styles/views-v2.css";
import "../styles/studios-craft3.css";
import {
  deriveHubDisplayName,
  type BotSummary,
  type ClientDeviceRecord,
  type HubHookRecord,
  type HubHookRunRecord,
  type NodeSummary,
  type RelayPeerRecord,
  type RelayStatusResponse,
  type ResolvedTheme,
  type SavedHubBookmark,
  type ThemePreference,
} from "../lib/api.js";
import type { HubTransportKind } from "../lib/hub-endpoint-resolver.js";
import {
  formatSendShortcutLabels,
  loadComposerSendShortcut,
  saveComposerSendShortcut,
  type ComposerSendShortcut,
} from "../lib/ime.js";
import {
  useComposerBusySendMode,
  type ComposerBusySendMode,
} from "../components/conversation/useSessionQueue.js";
import {
  classifyHubNetwork,
  copyTextToClipboard,
  isMacOS,
  macDragRegionProps,
} from "../lib/platform.js";
import {
  collectDesktopDiagnostics,
  getConfiguredUpdaterEndpoint,
  loadUiZoomFactor,
  setConfiguredUpdaterEndpoint,
  setDesktopWebviewZoom,
  subscribeDesktopZoomChanged,
  toggleDesktopSpotlightHud,
  type LocalProfileSummary,
  type WebBundleStatus,
} from "../lib/tauri-bridge.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import { WEB_APP_VERSION } from "../components/UpdateBanner.js";
import {
  loadUiDensity,
  saveUiDensity,
  UI_DENSITY_STORAGE_KEY,
  type UiDensityPreference,
} from "../hooks/useThemeAndViewport.js";
import {
  detectNewlyPairedDevice,
  formatGlobalShortcutLabel,
  formatKeyboardEventToShortcutSpec,
  MOBILE_PAIRING_POLL_INTERVAL_MS,
  SETTINGS_NAV_SECTIONS,
  shouldFetchSettingsSectionData,
  type SettingsSectionId,
} from "./settings/helpers.js";
import { useSettingsHubData } from "./settings/useSettingsHubData.js";
import { AppearanceSettingsSection } from "./settings/AppearanceSettingsSection.js";
import { HubAndFederationSettingsSection } from "./settings/HubAndFederationSettingsSection.js";
import {
  ChannelsSettingsSection,
  NodesSettingsSection,
} from "./settings/ChannelsAndNodesSettingsSection.js";
import { PluginsSettingsSection } from "./settings/PluginsSettingsSection.js";
import {
  AdvancedSettingsSection,
  InvariantsSettingsSection,
} from "./settings/SecurityAndAdvancedSettingsSection.js";

export {
  detectNewlyPairedDevice,
  formatGlobalShortcutLabel,
  formatKeyboardEventToShortcutSpec,
  loadUiDensity,
  MOBILE_PAIRING_POLL_INTERVAL_MS,
  saveUiDensity,
  SETTINGS_NAV_SECTIONS,
  shouldFetchSettingsSectionData,
  UI_DENSITY_STORAGE_KEY,
  type SettingsSectionId,
  type UiDensityPreference,
};

export interface SettingsViewProps {
  hubUrl: string;
  activeProfile: string;
  hubTransport?: HubTransportKind | null;
  reprobingLan?: boolean;
  canReprobeLan?: boolean;
  onReprobeLan?: () => Promise<unknown> | void;
  themePreference: ThemePreference;
  resolvedTheme: ResolvedTheme;
  isDesktop: boolean;
  /** True only on macOS Overlay titlebar; Windows/Linux never attach in-page drag regions. */
  isMacOverlay?: boolean;
  /** Optional left clearance (px) for macOS Overlay traffic lights when sidebar is collapsed. */
  topBarLeftInset?: number;
  localProfiles: LocalProfileSummary[];
  savedHubs: SavedHubBookmark[];
  nodes?: NodeSummary[];
  bots?: BotSummary[];
  onRefreshNodes?: () => void;
  onChangeThemePreference: (pref: ThemePreference) => void;
  onUpdateHubUrl?: (url: string) => void | boolean | Promise<void | boolean>;
  onConnectLocalProfile: (profile: LocalProfileSummary) => Promise<void>;
  onConnectSavedHub: (bookmark: SavedHubBookmark) => Promise<void>;
  onSaveHubBookmark: (
    name: string,
    hubUrl: string,
    extra?: { lanUrl?: string; fallbackUrl?: string },
  ) => void;
  onRemoveHubBookmark: (idOrUrl: string) => void;
  onDisconnect: () => Promise<void>;
  onCheckUpdates: () => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenPluginSurface?: (pluginId: string, surfaceId: string, slot?: string) => void;
  onKnowledgeDirtyChange?: (dirty: boolean) => void;
  webBundleStatus?: WebBundleStatus | null;
  onWebBundleStatusChange?: (status: WebBundleStatus | null) => void;
  /** Optional initial section (defaults to "appearance"; auto-selects "advanced" when SSR audit props are passed). */
  initialSection?: SettingsSectionId;
  /** Optional initial snapshots (used by SSR tests and immediate hydration). */
  initialHooksData?: { hooks: HubHookRecord[]; runs: HubHookRunRecord[] };
  initialRelayStatus?: RelayStatusResponse | null;
  initialRelayPeers?: RelayPeerRecord[];
  initialClientDevices?: ClientDeviceRecord[];
}

export function SettingsView({
  hubUrl,
  activeProfile,
  hubTransport = null,
  reprobingLan = false,
  canReprobeLan = false,
  onReprobeLan,
  themePreference,
  resolvedTheme,
  isDesktop,
  isMacOverlay = false,
  topBarLeftInset = 0,
  localProfiles,
  savedHubs,
  nodes = [],
  bots = [],
  onRefreshNodes,
  onChangeThemePreference,
  onUpdateHubUrl,
  onConnectLocalProfile,
  onConnectSavedHub,
  onSaveHubBookmark,
  onRemoveHubBookmark,
  onDisconnect,
  onCheckUpdates,
  onOpenSession,
  onOpenPluginSurface,
  onKnowledgeDirtyChange,
  webBundleStatus: webBundleStatusProp,
  onWebBundleStatusChange,
  initialSection,
  initialHooksData,
  initialRelayStatus,
  initialRelayPeers,
  initialClientDevices,
}: SettingsViewProps) {
  const confirm = useConfirm();
  const dragProps = macDragRegionProps(Boolean(isMacOverlay));

  const knowledgeDirtyRef = useRef(false);
  const confirmingRef = useRef(false);

  const defaultSection: SettingsSectionId =
    initialSection ??
    (initialHooksData !== undefined || initialRelayStatus !== undefined
      ? "advanced"
      : initialClientDevices !== undefined
        ? "hub"
        : "appearance");

  const [activeSection, setActiveSection] = useState<SettingsSectionId>(defaultSection);

  // Appearance & Interaction preferences
  const [sendShortcut, setSendShortcut] = useState<ComposerSendShortcut>(() =>
    loadComposerSendShortcut(),
  );
  const [busySendMode, setBusySendMode] = useComposerBusySendMode();
  const [uiDensity, setUiDensity] = useState<UiDensityPreference>(() => loadUiDensity());
  const [uiZoomFactor, setUiZoomFactor] = useState<number>(() => loadUiZoomFactor());
  const [diagnosticsBusy, setDiagnosticsBusy] = useState(false);

  const [urlDraft, setUrlDraft] = useState(hubUrl);
  const [probingHubUrl, setProbingHubUrl] = useState(false);
  const [bookmarkNameDraft, setBookmarkNameDraft] = useState("");
  const [bookmarkUrlDraft, setBookmarkUrlDraft] = useState("");
  const [bookmarkLanUrlDraft, setBookmarkLanUrlDraft] = useState("");
  const [bookmarkFallbackUrlDraft, setBookmarkFallbackUrlDraft] = useState("");
  const [addingBookmark, setAddingBookmark] = useState(false);

  // Intranet / mirror updater endpoint (`nous.updaterEndpoint`)
  const [savedUpdaterEndpoint, setSavedUpdaterEndpoint] = useState<string>(
    () => getConfiguredUpdaterEndpoint() ?? "",
  );
  const [updaterEndpointDraft, setUpdaterEndpointDraft] = useState<string>(
    () => getConfiguredUpdaterEndpoint() ?? "",
  );

  const hubData = useSettingsHubData({
    hubUrl,
    activeSection,
    isDesktop,
    pollingIntervalMs: MOBILE_PAIRING_POLL_INTERVAL_MS,
    webBundleStatusProp,
    onWebBundleStatusChange,
    initialHooksData,
    initialRelayStatus,
    initialRelayPeers,
    initialClientDevices,
  });

  useEffect(() => {
    setUrlDraft(hubUrl);
  }, [hubUrl]);

  // Apply persisted UI density on mount & keep send-shortcut synced with composer pill
  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.dataset.density = uiDensity;
    }
  }, [uiDensity]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const unsubZoom = subscribeDesktopZoomChanged((factor) => {
      setUiZoomFactor(factor);
    });
    const onShortcutChanged = (evt: Event) => {
      const detail = (evt as CustomEvent<ComposerSendShortcut>).detail;
      if (detail === "enter" || detail === "mod_enter") {
        setSendShortcut(detail);
      } else {
        setSendShortcut(loadComposerSendShortcut());
      }
    };
    window.addEventListener("nous:send-shortcut-changed", onShortcutChanged);
    return () => {
      unsubZoom();
      window.removeEventListener("nous:send-shortcut-changed", onShortcutChanged);
    };
  }, []);

  async function handleCopyPairingUri(uri: string) {
    const ok = await copyTextToClipboard(uri);
    if (ok) {
      hubData.setPairingUriCopied(true);
      toast.success("已复制配对 URI");
      window.setTimeout(() => hubData.setPairingUriCopied(false), 2000);
    } else {
      toast.error("复制配对 URI 失败，请手动选中复制");
    }
  }

  function handleChangeSendShortcut(next: ComposerSendShortcut) {
    setSendShortcut(next);
    saveComposerSendShortcut(next);
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("nous:send-shortcut-changed", { detail: next }));
    }
    const labels = formatSendShortcutLabels(next);
    toast.success(`发送快捷键已切换为 ${labels.compactPillLabel}`);
  }

  function handleChangeUiDensity(next: UiDensityPreference) {
    setUiDensity(next);
    saveUiDensity(next);
    toast.success(next === "compact" ? "界面密度已切换为紧凑模式" : "界面密度已切换为舒适模式");
  }

  async function handleChangeUiZoom(nextFactor: number) {
    const applied = await setDesktopWebviewZoom(nextFactor);
    setUiZoomFactor(applied);
  }

  async function handleCopyDesktopDiagnostics() {
    if (diagnosticsBusy) return;
    setDiagnosticsBusy(true);
    try {
      const nativeSnap = await collectDesktopDiagnostics();
      let safeHubHost: string | null = null;
      try {
        const parsed = new URL(hubUrl);
        safeHubHost = `${parsed.protocol}//${parsed.host}`;
      } catch {
        safeHubHost = null;
      }
      const payload = nativeSnap ?? {
        kind: "web_fallback",
        appVersion: WEB_APP_VERSION,
        activeProfile,
        hubHost: safeHubHost,
        isDesktop,
        userAgent: typeof navigator !== "undefined" ? navigator.userAgent : null,
        uiDensity,
        uiZoomFactor,
        webBundleSource: hubData.bundleStatus?.source ?? "builtin",
        onlineNodesCount: nodes.filter((n) => n.status === "online").length,
        totalNodesCount: nodes.length,
        capturedAt: new Date().toISOString(),
      };
      const ok = await copyTextToClipboard(JSON.stringify(payload, null, 2));
      if (ok) {
        toast.success("已复制脱敏桌面诊断快照 (JSON) 到剪贴板");
      } else {
        toast.error("复制到剪贴板失败，请检查系统剪贴板权限");
      }
    } finally {
      setDiagnosticsBusy(false);
    }
  }

  async function handleSelectSection(next: SettingsSectionId) {
    if (next === activeSection || confirmingRef.current) return;
    if (activeSection === "invariants" && knowledgeDirtyRef.current) {
      confirmingRef.current = true;
      try {
        const ok = await confirm({
          title: "放弃未保存的全局硬约束修改？",
          description: "全局 INVARIANTS.md 仍有未提交的修改，切换分类后这些编辑将被清空。",
          confirmLabel: "放弃修改并切换",
          cancelLabel: "留在当前页",
          variant: "danger",
        });
        if (!ok) return;
        knowledgeDirtyRef.current = false;
        onKnowledgeDirtyChange?.(false);
      } finally {
        confirmingRef.current = false;
      }
    }
    setActiveSection(next);
  }

  const networkKind = classifyHubNetwork(hubUrl);
  const normalizedCurrentHub = hubUrl.trim().replace(/\/$/, "");
  const updaterDirty = updaterEndpointDraft.trim() !== savedUpdaterEndpoint.trim();
  const runningOnMac = isMacOS();
  const macNodes = nodes.filter((n) => n.platform === "darwin");
  const onlineNodeCount = nodes.filter((n) => n.status === "online").length;
  const shortcutLabels = formatSendShortcutLabels(sendShortcut);

  async function handleSaveUrl(e: React.FormEvent) {
    e.preventDefault();
    const clean = urlDraft.trim().replace(/\/$/, "");
    if (!clean.startsWith("http://") && !clean.startsWith("https://")) {
      toast.error("Hub 地址必须以 http:// 或 https:// 开头");
      return;
    }
    if (clean === normalizedCurrentHub) {
      toast.info("当前已连接到该 Hub 地址");
      return;
    }

    setProbingHubUrl(true);
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => ctrl.abort(), 5_000);
    try {
      const res = await fetch(`${clean}/health`, { method: "GET", signal: ctrl.signal });
      if (!res.ok) {
        toast.error(`目标 Hub 探测失败 (HTTP ${res.status})，已保留当前在线连接`);
        return;
      }
    } catch {
      toast.error(`无法连接到 ${clean}，已保留当前 Hub 连接与登录态`);
      return;
    } finally {
      window.clearTimeout(timer);
      setProbingHubUrl(false);
    }

    if (!onUpdateHubUrl) return;
    try {
      const updated = await onUpdateHubUrl(clean);
      if (updated !== false) {
        toast.success("已验证并切换 Hub 连接地址");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "切换 Hub 连接地址失败");
    }
  }

  function handleSaveUpdaterEndpoint(e: React.FormEvent) {
    e.preventDefault();
    const clean = updaterEndpointDraft.trim();
    if (clean && !clean.startsWith("http://") && !clean.startsWith("https://")) {
      toast.error("更新源地址必须以 http:// 或 https:// 开头（或留空恢复默认）");
      return;
    }
    setConfiguredUpdaterEndpoint(clean || null);
    setSavedUpdaterEndpoint(clean);
    setUpdaterEndpointDraft(clean);
    toast.success(clean ? "已保存自定义更新源地址" : "已恢复默认官方更新源");
  }

  function handleResetUpdaterEndpoint() {
    setConfiguredUpdaterEndpoint(null);
    setSavedUpdaterEndpoint("");
    setUpdaterEndpointDraft("");
    toast.success("已清除自定义更新源，恢复默认官方更新源");
  }

  function handleAddBookmark(e: React.FormEvent) {
    e.preventDefault();
    const cleanUrl = bookmarkUrlDraft.trim().replace(/\/$/, "");
    if (!cleanUrl.startsWith("http://") && !cleanUrl.startsWith("https://")) {
      toast.error("请输入以 http:// 或 https:// 开头的 Hub 地址");
      return;
    }
    const cleanLanUrl = bookmarkLanUrlDraft.trim().replace(/\/$/, "");
    if (cleanLanUrl && !cleanLanUrl.startsWith("http://") && !cleanLanUrl.startsWith("https://")) {
      toast.error("LAN 直连地址必须以 http:// 或 https:// 开头");
      return;
    }
    const cleanFallbackUrl = bookmarkFallbackUrlDraft.trim().replace(/\/$/, "");
    if (
      cleanFallbackUrl &&
      !cleanFallbackUrl.startsWith("http://") &&
      !cleanFallbackUrl.startsWith("https://")
    ) {
      toast.error("Relay / 备用地址必须以 http:// 或 https:// 开头");
      return;
    }
    const label = bookmarkNameDraft.trim() || deriveHubDisplayName(cleanUrl);
    const extra =
      cleanLanUrl || cleanFallbackUrl
        ? {
            ...(cleanLanUrl ? { lanUrl: cleanLanUrl } : {}),
            ...(cleanFallbackUrl ? { fallbackUrl: cleanFallbackUrl } : {}),
          }
        : undefined;
    if (extra) {
      onSaveHubBookmark(label, cleanUrl, extra);
    } else {
      onSaveHubBookmark(label, cleanUrl);
    }
    setBookmarkNameDraft("");
    setBookmarkUrlDraft("");
    setBookmarkLanUrlDraft("");
    setBookmarkFallbackUrlDraft("");
    setAddingBookmark(false);
    toast.success(`已保存 Hub 书签 "${label}"`);
  }

  async function handleRemoveBookmark(bm: SavedHubBookmark) {
    const ok = await confirm({
      title: `移除 Hub 书签「${bm.name}」？`,
      description: "将从快捷切换列表中移除该环境记录（不会影响远端 Hub 数据）。",
      detail: bm.hubUrl,
      confirmLabel: "确认移除",
      variant: "danger",
    });
    if (!ok) return;
    onRemoveHubBookmark(bm.id);
    toast.success(`已移除书签 "${bm.name}"`);
  }

  async function handlePreviewSpotlightHud() {
    if (isDesktop) {
      const opened = await toggleDesktopSpotlightHud();
      if (!opened) {
        toast.info("已切换 Spotlight 悬浮派单窗口");
      }
      return;
    }
    if (typeof window !== "undefined") {
      window.location.hash = "#/spotlight";
    }
  }

  const bookmarkFormSlot = (
    <form onSubmit={handleAddBookmark} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div className="nous-form-grid-bookmark">
        <input
          className="ui-input"
          placeholder="环境名称（如 研发机 Hub）"
          value={bookmarkNameDraft}
          onChange={(e) => setBookmarkNameDraft(e.target.value)}
        />
        <input
          className="ui-input mono"
          placeholder="主 Hub 地址（http://127.0.0.1:8787）"
          value={bookmarkUrlDraft}
          onChange={(e) => setBookmarkUrlDraft(e.target.value)}
        />
        <button type="submit" className="ui-btn ui-btn-primary ui-btn-sm">
          保存
        </button>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
        <input
          data-testid="settings-bookmark-lan-url"
          className="ui-input mono"
          placeholder="可选：LAN Direct URL（http://192.168.x.x:8787）"
          value={bookmarkLanUrlDraft}
          onChange={(e) => setBookmarkLanUrlDraft(e.target.value)}
        />
        <input
          data-testid="settings-bookmark-fallback-url"
          className="ui-input mono"
          placeholder="可选：Relay / Fallback URL（http://127.0.0.1:18787）"
          value={bookmarkFallbackUrlDraft}
          onChange={(e) => setBookmarkFallbackUrlDraft(e.target.value)}
        />
      </div>
    </form>
  );

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", minWidth: 0 }}>
      {/* Unified 48px .nous-topbar */}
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
          <Settings size={17} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
          <h1
            {...dragProps}
            className="nous-topbar-title"
            style={{ fontSize: "var(--font-size-md)", fontWeight: 650 }}
          >
            系统设置与全局规则
          </h1>
          <span className="ui-badge mono nous-topbar-secondary-badge" style={{ flexShrink: 0 }}>
            {activeProfile}
          </span>
          <div {...dragProps} className="nous-topbar-drag-spacer" />
        </div>

        <div className="nous-topbar-actions">
          <button
            type="button"
            className="ui-btn ui-btn-subtle ui-btn-xs"
            onClick={onCheckUpdates}
            title={`检查更新 (v${WEB_APP_VERSION})`}
            aria-label={`检查更新 (v${WEB_APP_VERSION})`}
          >
            <Download size={12} />
            <span className="nous-topbar-btn-label">检查更新 (v{WEB_APP_VERSION})</span>
          </button>
          <button
            type="button"
            className="ui-btn ui-btn-danger-ghost ui-btn-xs"
            style={{ color: "var(--status-danger)" }}
            onClick={() => void onDisconnect()}
            title="断开 / 重新登录"
            aria-label="断开 / 重新登录"
          >
            <LogOut size={12} />
            <span className="nous-topbar-btn-label">断开 / 重新登录</span>
          </button>
        </div>
      </header>

      {/* Mobile-only compact meta strip (<= 640px) */}
      <div className="nous-mobile-meta-strip">
        <span className="ui-badge mono">{activeProfile}</span>
        <span className="ui-badge mono">v{WEB_APP_VERSION}</span>
      </div>

      {/* Modern 2-Column Settings Shell (unified centered frame across wide monitors) */}
      <div className="v2-settings-shell" data-testid="settings-2col-shell">
        <div className="v2-settings-frame" data-testid="settings-centered-frame">
          <nav className="v2-settings-nav" aria-label="设置分类导航" data-testid="settings-left-nav">
            {SETTINGS_NAV_SECTIONS.map((sec) => {
              const Icon = sec.icon;
              const active = activeSection === sec.id;
              return (
                <button
                  key={sec.id}
                  type="button"
                  data-testid={`settings-nav-${sec.id}`}
                  data-active={active ? "true" : "false"}
                  aria-current={active ? "page" : undefined}
                  className="v2-settings-nav-item"
                  onClick={() => void handleSelectSection(sec.id)}
                >
                  <Icon size={14} style={{ flexShrink: 0 }} />
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {sec.label}
                  </span>
                </button>
              );
            })}
          </nav>

          {activeSection === "appearance" && (
            <AppearanceSettingsSection
              themePreference={themePreference}
              resolvedTheme={resolvedTheme}
              sendShortcut={sendShortcut}
              busySendMode={busySendMode}
              shortcutLabels={shortcutLabels}
              uiDensity={uiDensity}
              uiZoomFactor={uiZoomFactor}
              runningOnMac={runningOnMac}
              isDesktop={isDesktop}
              autostart={hubData.autostart}
              autostartBusy={hubData.autostartBusy}
              globalShortcutStatus={hubData.globalShortcutStatus}
              globalShortcutBusy={hubData.globalShortcutBusy}
              recordingGlobalShortcut={hubData.recordingGlobalShortcut}
              nodes={nodes}
              onChangeThemePreference={onChangeThemePreference}
              onChangeSendShortcut={handleChangeSendShortcut}
              onChangeBusySendMode={(next: ComposerBusySendMode) => {
                setBusySendMode(next);
                toast.success(
                  next === "queue"
                    ? "运行中默认发送已设为：加入待发队列"
                    : "运行中默认发送已设为：立即插话",
                );
              }}
              onChangeUiDensity={handleChangeUiDensity}
              onChangeUiZoom={handleChangeUiZoom}
              onToggleAutostart={hubData.handleToggleAutostart}
              onApplyGlobalShortcut={hubData.handleApplyGlobalShortcut}
              onToggleRecordingGlobalShortcut={() =>
                hubData.setRecordingGlobalShortcut((v) => !v)
              }
              onPreviewSpotlightHud={handlePreviewSpotlightHud}
            />
          )}

          {activeSection === "hub" && (
            <HubAndFederationSettingsSection
              hubUrl={hubUrl}
              activeProfile={activeProfile}
              hubTransport={hubTransport}
              reprobingLan={reprobingLan}
              canReprobeLan={canReprobeLan}
              onReprobeLan={onReprobeLan}
              networkKind={networkKind}
              urlDraft={urlDraft}
              normalizedCurrentHub={normalizedCurrentHub}
              probingHubUrl={probingHubUrl}
              isDesktop={isDesktop}
              localProfiles={localProfiles}
              savedHubs={savedHubs}
              addingBookmark={addingBookmark}
              bookmarkFormSlot={bookmarkFormSlot}
              clientDevices={hubData.clientDevices}
              devicesLoading={hubData.devicesLoading}
              deviceRevokingId={hubData.deviceRevokingId}
              deviceUpdatingAdminId={hubData.deviceUpdatingAdminId}
              pairingGrantAdmin={hubData.pairingGrantAdmin}
              pairingTicket={hubData.pairingTicket}
              pairingTicketBusy={hubData.pairingTicketBusy}
              pairingSecondsLeft={hubData.pairingSecondsLeft}
              pairingUriCopied={hubData.pairingUriCopied}
              onChangeUrlDraft={setUrlDraft}
              onSaveUrl={handleSaveUrl}
              onConnectLocalProfile={onConnectLocalProfile}
              onToggleAddBookmark={() => {
                setBookmarkUrlDraft(hubUrl);
                setBookmarkNameDraft(deriveHubDisplayName(hubUrl));
                setAddingBookmark((v) => !v);
              }}
              onConnectSavedHub={onConnectSavedHub}
              onRemoveBookmark={handleRemoveBookmark}
              onChangePairingGrantAdmin={hubData.setPairingGrantAdmin}
              onGeneratePairingTicket={hubData.handleGeneratePairingTicket}
              onRefreshClientDevices={() => hubData.refreshClientDevices()}
              onClosePairingTicket={() => hubData.setPairingTicket(null)}
              onCopyPairingUri={handleCopyPairingUri}
              onToggleClientDeviceAdmin={hubData.handleToggleClientDeviceAdmin}
              onRevokeClientDevice={hubData.handleRevokeClientDevice}
              onOpenSession={onOpenSession}
            />
          )}

          {activeSection === "channels" && (
            <ChannelsSettingsSection
              hubUrl={hubUrl}
              bots={bots}
              onOpenSession={onOpenSession}
            />
          )}

          {activeSection === "nodes" && (
            <NodesSettingsSection
              hubUrl={hubUrl}
              nodes={nodes}
              macNodes={macNodes}
              onlineNodeCount={onlineNodeCount}
              runningOnMac={runningOnMac}
              diagnosticsBusy={diagnosticsBusy}
              onRefreshNodes={onRefreshNodes}
              onCopyDesktopDiagnostics={handleCopyDesktopDiagnostics}
            />
          )}

          {activeSection === "plugins" && (
            <PluginsSettingsSection
              hubUrl={hubUrl}
              onOpenPluginSurface={onOpenPluginSurface}
            />
          )}

          {activeSection === "invariants" && (
            <InvariantsSettingsSection
              hubUrl={hubUrl}
              resolvedTheme={resolvedTheme}
              onDirtyChange={(dirty) => {
                knowledgeDirtyRef.current = dirty;
                onKnowledgeDirtyChange?.(dirty);
              }}
            />
          )}

          {activeSection === "advanced" && (
            <AdvancedSettingsSection
              hubUrl={hubUrl}
              isDesktop={isDesktop}
              nodes={nodes}
              bots={bots}
              claudeOAuthManualCheckEnabled={hubData.claudeOAuthManualCheckEnabled}
              quotaPolicyLoading={hubData.quotaPolicyLoading}
              quotaPolicySaving={hubData.quotaPolicySaving}
              onToggleClaudeOAuthManualCheck={hubData.handleToggleClaudeOAuthManualCheck}
              savedUpdaterEndpoint={savedUpdaterEndpoint}
              updaterEndpointDraft={updaterEndpointDraft}
              updaterDirty={updaterDirty}
              onChangeUpdaterEndpointDraft={setUpdaterEndpointDraft}
              onSaveUpdaterEndpoint={handleSaveUpdaterEndpoint}
              onResetUpdaterEndpoint={handleResetUpdaterEndpoint}
              onCheckUpdates={onCheckUpdates}
              bundleStatus={hubData.bundleStatus}
              bundleFollowBusy={hubData.bundleFollowBusy}
              bundleSyncBusy={hubData.bundleSyncBusy}
              bundleResetBusy={hubData.bundleResetBusy}
              onToggleWebBundleFollow={hubData.handleToggleWebBundleFollow}
              onSyncHubWebBundle={hubData.handleSyncHubWebBundle}
              onResetWebBundle={hubData.handleResetWebBundle}
              hooksList={hubData.hooksList}
              hookRuns={hubData.hookRuns}
              hooksLoading={hubData.hooksLoading}
              onRefreshHooks={() => hubData.refreshHooksAndAudit()}
              relayStatus={hubData.relayStatus}
              relayPeers={hubData.relayPeers}
              relayLoading={hubData.relayLoading}
              relayRevokingId={hubData.relayRevokingId}
              relayUpdatingAdminId={hubData.relayUpdatingAdminId}
              showPairPeerForm={hubData.showPairPeerForm}
              pairLabelDraft={hubData.pairLabelDraft}
              pairKeyDraft={hubData.pairKeyDraft}
              pairingPeer={hubData.pairingPeer}
              onTogglePairPeerForm={() => hubData.setShowPairPeerForm((v) => !v)}
              onClosePairPeerForm={() => hubData.setShowPairPeerForm(false)}
              onChangePairLabelDraft={hubData.setPairLabelDraft}
              onChangePairKeyDraft={hubData.setPairKeyDraft}
              onPairRelayPeer={hubData.handlePairRelayPeer}
              onRefreshRelay={() => hubData.refreshRelayState()}
              onToggleRelayPeerAdmin={hubData.handleToggleRelayPeerAdmin}
              onRevokeRelayPeer={hubData.handleRevokeRelayPeer}
            />
          )}
        </div>
      </div>
    </div>
  );
}
