import { useEffect, useRef, useState } from "react";
import * as Tabs from "@radix-ui/react-tabs";
import { toast } from "sonner";
import {
  Activity,
  AlertTriangle,
  Bookmark,
  Check,
  Copy,
  Download,
  KeyRound,
  Layers,
  Link2,
  Loader2,
  Lock,
  LogOut,
  Monitor,
  Moon,
  Plus,
  Power,
  QrCode,
  RefreshCw,
  RotateCcw,
  Save,
  Server,
  Settings,
  Shield,
  SlidersHorizontal,
  Smartphone,
  Sun,
  Trash2,
  Wifi,
  X,
} from "lucide-react";
import {
  createDevicePairingTicket,
  deriveHubDisplayName,
  encodePairingUri,
  fetchClientDevices,
  fetchHubHookRuns,
  fetchHubHooks,
  fetchRelayPeers,
  fetchRelayStatus,
  getHubApiToken,
  pairRelayPeer,
  revokeClientDevice,
  revokeRelayPeer,
  type ClientDeviceRecord,
  type HubHookRecord,
  type HubHookRunRecord,
  type NodeSummary,
  type PairingTicketResponse,
  type RelayPeerRecord,
  type RelayStatusResponse,
  type ResolvedTheme,
  type SavedHubBookmark,
  type ThemePreference,
} from "../lib/api.js";
import { classifyHubNetwork, isMacOS, macDragRegionProps } from "../lib/platform.js";
import {
  getAutostartEnabled,
  getConfiguredUpdaterEndpoint,
  getWebBundleStatus,
  resetWebBundleToBuiltin,
  setAutostartEnabled,
  setConfiguredUpdaterEndpoint,
  setWebBundleFollowHub,
  syncHubWebBundle,
  type LocalProfileSummary,
  type WebBundleStatus,
} from "../lib/tauri-bridge.js";
import { BotKnowledgeEditor } from "../components/BotKnowledgeEditor.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import { MacOsCuaPermissionPanel } from "../components/MacOsCuaPermissionPanel.js";
import { QrCodeSvg } from "../components/QrCodeSvg.js";
import { WEB_APP_VERSION } from "../components/UpdateBanner.js";

type SettingsSubTab = "general" | "invariants";

export interface SettingsViewProps {
  hubUrl: string;
  activeProfile: string;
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
  onRefreshNodes?: () => void;
  onChangeThemePreference: (pref: ThemePreference) => void;
  onUpdateHubUrl?: (url: string) => void | boolean | Promise<void | boolean>;
  onConnectLocalProfile: (profile: LocalProfileSummary) => Promise<void>;
  onConnectSavedHub: (bookmark: SavedHubBookmark) => Promise<void>;
  onSaveHubBookmark: (name: string, hubUrl: string) => void;
  onRemoveHubBookmark: (idOrUrl: string) => void;
  onDisconnect: () => Promise<void>;
  onCheckUpdates: () => void;
  onKnowledgeDirtyChange?: (dirty: boolean) => void;
  webBundleStatus?: WebBundleStatus | null;
  onWebBundleStatusChange?: (status: WebBundleStatus | null) => void;
  /** Optional initial snapshots (used by SSR tests and immediate hydration). */
  initialHooksData?: { hooks: HubHookRecord[]; runs: HubHookRunRecord[] };
  initialRelayStatus?: RelayStatusResponse | null;
  initialRelayPeers?: RelayPeerRecord[];
  initialClientDevices?: ClientDeviceRecord[];
}

export function SettingsView({
  hubUrl,
  activeProfile,
  themePreference,
  resolvedTheme,
  isDesktop,
  isMacOverlay = false,
  topBarLeftInset = 0,
  localProfiles,
  savedHubs,
  nodes = [],
  onRefreshNodes,
  onChangeThemePreference,
  onUpdateHubUrl,
  onConnectLocalProfile,
  onConnectSavedHub,
  onSaveHubBookmark,
  onRemoveHubBookmark,
  onDisconnect,
  onCheckUpdates,
  onKnowledgeDirtyChange,
  webBundleStatus: webBundleStatusProp,
  onWebBundleStatusChange,
  initialHooksData,
  initialRelayStatus,
  initialRelayPeers,
  initialClientDevices,
}: SettingsViewProps) {
  const confirm = useConfirm();
  const dragProps = macDragRegionProps(Boolean(isMacOverlay));

  const knowledgeDirtyRef = useRef(false);
  const confirmingRef = useRef(false);

  const [subTab, setSubTab] = useState<SettingsSubTab>("general");
  const [urlDraft, setUrlDraft] = useState(hubUrl);
  const [probingHubUrl, setProbingHubUrl] = useState(false);
  const [bookmarkNameDraft, setBookmarkNameDraft] = useState("");
  const [bookmarkUrlDraft, setBookmarkUrlDraft] = useState("");
  const [addingBookmark, setAddingBookmark] = useState(false);

  // Intranet / mirror updater endpoint (`nous.updaterEndpoint`)
  const [savedUpdaterEndpoint, setSavedUpdaterEndpoint] = useState<string>(
    () => getConfiguredUpdaterEndpoint() ?? "",
  );
  const [updaterEndpointDraft, setUpdaterEndpointDraft] = useState<string>(
    () => getConfiguredUpdaterEndpoint() ?? "",
  );

  const [autostart, setAutostart] = useState<boolean | null>(null);
  const [autostartBusy, setAutostartBusy] = useState(false);

  // Desktop Web-Bundle hot-reload state (only shown inside Tauri desktop shell)
  const [bundleStatus, setBundleStatus] = useState<WebBundleStatus | null>(
    () => webBundleStatusProp ?? null,
  );
  const [bundleSyncBusy, setBundleSyncBusy] = useState(false);
  const [bundleFollowBusy, setBundleFollowBusy] = useState(false);
  const [bundleResetBusy, setBundleResetBusy] = useState(false);

  // Wave 3B: Hub Lifecycle Hooks audit state
  const [hooksList, setHooksList] = useState<HubHookRecord[]>(() => initialHooksData?.hooks ?? []);
  const [hookRuns, setHookRuns] = useState<HubHookRunRecord[]>(() => initialHooksData?.runs ?? []);
  const [hooksLoading, setHooksLoading] = useState(false);

  // Wave 3B: Layer 4 Hard Isolation — Optional Self-Hosted E2EE Relay state
  // Strictly hidden whenever `relayStatus === null` or `relayStatus.allowed === false` (work / intranet_only).
  const [relayStatus, setRelayStatus] = useState<RelayStatusResponse | null>(
    () => initialRelayStatus ?? null,
  );
  const [relayPeers, setRelayPeers] = useState<RelayPeerRecord[]>(() => initialRelayPeers ?? []);
  const [relayLoading, setRelayLoading] = useState(false);
  const [relayRevokingId, setRelayRevokingId] = useState<string | null>(null);
  const [showPairPeerForm, setShowPairPeerForm] = useState(false);
  const [pairLabelDraft, setPairLabelDraft] = useState("");
  const [pairKeyDraft, setPairKeyDraft] = useState("");
  const [pairingPeer, setPairingPeer] = useState(false);

  // Mobile Client Foundation: Per-device QR Pairing & Paired Devices state
  const [clientDevices, setClientDevices] = useState<ClientDeviceRecord[]>(
    () => initialClientDevices ?? [],
  );
  const [devicesLoading, setDevicesLoading] = useState(false);
  const [deviceRevokingId, setDeviceRevokingId] = useState<string | null>(null);
  const [pairingTicket, setPairingTicket] = useState<PairingTicketResponse | null>(null);
  const [pairingTicketBusy, setPairingTicketBusy] = useState(false);
  const [pairingSecondsLeft, setPairingSecondsLeft] = useState<number>(0);
  const [pairingUriCopied, setPairingUriCopied] = useState(false);

  useEffect(() => {
    setUrlDraft(hubUrl);
  }, [hubUrl]);

  useEffect(() => {
    if (webBundleStatusProp !== undefined) {
      setBundleStatus(webBundleStatusProp);
    }
  }, [webBundleStatusProp]);

  useEffect(() => {
    if (!isDesktop) return;
    let cancelled = false;
    void getAutostartEnabled()
      .then((enabled) => {
        if (!cancelled) setAutostart(enabled);
      })
      .catch(() => {
        if (!cancelled) setAutostart(false);
      });
    void getWebBundleStatus()
      .then((status) => {
        if (!cancelled && status) {
          setBundleStatus(status);
          onWebBundleStatusChange?.(status);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [isDesktop, onWebBundleStatusChange]);

  async function refreshHooksAndAudit(signal?: AbortSignal) {
    if (!hubUrl) return;
    setHooksLoading(true);
    try {
      const [hooksRes, runsRes] = await Promise.all([
        fetchHubHooks(hubUrl, signal),
        fetchHubHookRuns(hubUrl, { limit: 20, signal }),
      ]);
      if (signal?.aborted) return;
      setHooksList(hooksRes.hooks ?? []);
      setHookRuns(runsRes.runs ?? []);
    } catch {
      // Ignore transient fetch errors during hub switch
    } finally {
      if (!signal?.aborted) setHooksLoading(false);
    }
  }

  async function refreshRelayState(signal?: AbortSignal) {
    if (!hubUrl) return;
    setRelayLoading(true);
    try {
      const status = await fetchRelayStatus(hubUrl, signal);
      if (signal?.aborted) return;
      setRelayStatus(status);
      if (status.allowed === true) {
        const peersRes = await fetchRelayPeers(hubUrl, signal);
        if (!signal?.aborted) {
          setRelayPeers(peersRes.peers ?? []);
        }
      } else {
        setRelayPeers([]);
      }
    } catch {
      if (!signal?.aborted) {
        setRelayStatus(null);
        setRelayPeers([]);
      }
    } finally {
      if (!signal?.aborted) setRelayLoading(false);
    }
  }

  async function refreshClientDevices(signal?: AbortSignal) {
    if (!hubUrl) return;
    setDevicesLoading(true);
    try {
      const res = await fetchClientDevices(hubUrl, signal);
      if (!signal?.aborted) {
        setClientDevices(res.devices ?? []);
      }
    } catch {
      // Ignore transient fetch errors during hub switch
    } finally {
      if (!signal?.aborted) setDevicesLoading(false);
    }
  }

  useEffect(() => {
    if (!hubUrl) return;
    const ctrl = new AbortController();
    void refreshHooksAndAudit(ctrl.signal);
    void refreshRelayState(ctrl.signal);
    void refreshClientDevices(ctrl.signal);
    return () => {
      ctrl.abort();
    };
  }, [hubUrl]);

  useEffect(() => {
    if (!pairingTicket) {
      setPairingSecondsLeft(0);
      return;
    }
    const updateRemaining = () => {
      const secs = Math.max(0, Math.ceil((pairingTicket.expiresAt - Date.now()) / 1000));
      setPairingSecondsLeft(secs);
    };
    updateRemaining();
    const timer = window.setInterval(updateRemaining, 500);
    return () => {
      window.clearInterval(timer);
    };
  }, [pairingTicket]);

  async function handleGeneratePairingTicket() {
    if (!hubUrl) return;
    setPairingTicketBusy(true);
    setPairingUriCopied(false);
    try {
      const ticketRes = await createDevicePairingTicket(hubUrl, {
        ttlSec: 60,
        hubName: deriveHubDisplayName(hubUrl),
      });
      setPairingTicket(ticketRes);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to create mobile pairing ticket");
    } finally {
      setPairingTicketBusy(false);
    }
  }

  async function handleCopyPairingUri(uri: string) {
    try {
      await navigator.clipboard.writeText(uri);
      setPairingUriCopied(true);
      toast.success("Pairing URI copied");
      window.setTimeout(() => setPairingUriCopied(false), 2000);
    } catch {
      toast.error("Clipboard copy unavailable");
    }
  }

  async function handleRevokeClientDevice(device: ClientDeviceRecord) {
    const ok = await confirm({
      title: `Revoke device "${device.label}"?`,
      description:
        "Revoking immediately disconnects active /ws/ui sessions, E2EE relay tunnels, and disables push notifications for this device.",
      detail: `${device.deviceId} · ${device.platform} · ${device.fingerprint}`,
      confirmLabel: "Revoke Device",
      variant: "danger",
    });
    if (!ok) return;
    setDeviceRevokingId(device.deviceId);
    try {
      await revokeClientDevice(hubUrl, device.deviceId);
      toast.success(`Revoked device "${device.label}"`);
      await Promise.all([refreshClientDevices(), refreshRelayState()]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to revoke device");
    } finally {
      setDeviceRevokingId(null);
    }
  }

  async function handlePairRelayPeer(e: React.FormEvent) {
    e.preventDefault();
    const label = pairLabelDraft.trim();
    const publicKeyPem = pairKeyDraft.trim();
    if (!label || !publicKeyPem) {
      toast.error("请输入设备名称和 Ed25519 公钥 PEM");
      return;
    }
    setPairingPeer(true);
    try {
      const res = await pairRelayPeer(hubUrl, { label, publicKeyPem });
      toast.success(`已配对远端设备 "${res.peer.label}" (${res.fingerprint.slice(0, 12)}…)`);
      setPairLabelDraft("");
      setPairKeyDraft("");
      setShowPairPeerForm(false);
      await refreshRelayState();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "配对远端设备失败");
    } finally {
      setPairingPeer(false);
    }
  }

  async function handleRevokeRelayPeer(peer: RelayPeerRecord) {
    const ok = await confirm({
      title: `吊销远端设备「${peer.label}」？`,
      description: "吊销后将立即断开其加密隧道并拒绝后续重连。",
      detail: `${peer.peerId} · ${peer.fingerprint}`,
      confirmLabel: "确认吊销 (Revoke)",
      variant: "danger",
    });
    if (!ok) return;
    setRelayRevokingId(peer.peerId);
    try {
      await revokeRelayPeer(hubUrl, peer.peerId);
      toast.success(`已吊销设备 "${peer.label}"`);
      await refreshRelayState();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "吊销设备失败");
    } finally {
      setRelayRevokingId(null);
    }
  }

  const networkKind = classifyHubNetwork(hubUrl);
  const normalizedCurrentHub = hubUrl.trim().replace(/\/$/, "");
  const updaterDirty = updaterEndpointDraft.trim() !== savedUpdaterEndpoint.trim();
  const macNodes = nodes.filter((n) => n.platform === "darwin");
  const showMacCuaGuide = (isDesktop && isMacOS()) || macNodes.length > 0;

  async function handleChangeSubTab(next: SettingsSubTab) {
    if (next === subTab || confirmingRef.current) return;
    if (subTab === "invariants" && knowledgeDirtyRef.current) {
      confirmingRef.current = true;
      try {
        const ok = await confirm({
          title: "放弃未保存的全局硬约束修改？",
          description: "全局 INVARIANTS.md 仍有未提交的修改，切换标签页后这些编辑将被清空。",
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
    setSubTab(next);
  }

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

    // Probe candidate Hub BEFORE switching so a typo/unreachable URL never clears active token or kills online session (PR-A-P0-8)
    setProbingHubUrl(true);
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => ctrl.abort(), 5_000);
    try {
      const res = await fetch(`${clean}/health`, {
        method: "GET",
        signal: ctrl.signal,
      });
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
    const label = bookmarkNameDraft.trim() || deriveHubDisplayName(cleanUrl);
    onSaveHubBookmark(label, cleanUrl);
    setBookmarkNameDraft("");
    setBookmarkUrlDraft("");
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

  async function handleToggleAutostart() {
    if (autostart === null) return;
    setAutostartBusy(true);
    try {
      const next = !autostart;
      const res = await setAutostartEnabled(next);
      if (res.ok && res.enabled === next) {
        setAutostart(res.enabled);
        toast.success(next ? "已开启开机自启动" : "已关闭开机自启动");
      } else {
        if (res.ok) {
          setAutostart(res.enabled);
        }
        toast.error(res.error || "无法更改开机自启设置，请检查系统权限");
      }
    } finally {
      setAutostartBusy(false);
    }
  }

  async function handleToggleWebBundleFollow() {
    if (bundleFollowBusy) return;
    setBundleFollowBusy(true);
    try {
      const next = !Boolean(bundleStatus?.followHub);
      const updated = await setWebBundleFollowHub(next);
      if (updated) {
        setBundleStatus(updated);
        onWebBundleStatusChange?.(updated);
        toast.success(
          next
            ? "已开启跟随 Hub 自动热载，启动或切换 Hub 时将自动同步最新前端"
            : "已关闭跟随 Hub 自动热载",
        );
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "更改前端自动热载开关失败");
    } finally {
      setBundleFollowBusy(false);
    }
  }

  async function handleSyncHubWebBundle() {
    if (bundleSyncBusy) return;
    setBundleSyncBusy(true);
    try {
      const res = await syncHubWebBundle(hubUrl, getHubApiToken(), true);
      if (res.bundleStatus) {
        setBundleStatus(res.bundleStatus);
        onWebBundleStatusChange?.(res.bundleStatus);
      }
      if (res.status === "unavailable") {
        toast.info(res.message);
      } else if (res.status === "up_to_date") {
        toast.success(res.message);
      } else {
        toast.success(res.message);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "同步 Hub 前端失败");
    } finally {
      setBundleSyncBusy(false);
    }
  }

  async function handleResetWebBundle() {
    if (bundleResetBusy) return;
    setBundleResetBusy(true);
    try {
      const updated = await resetWebBundleToBuiltin();
      if (updated) {
        setBundleStatus(updated);
        onWebBundleStatusChange?.(updated);
      }
      toast.success("正在恢复内置前端界面...");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "回退内置前端失败");
    } finally {
      setBundleResetBusy(false);
    }
  }

  function formatBundleBuiltAt(iso?: string | null): string | null {
    if (!iso) return null;
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) return iso;
    try {
      return new Date(ts).toLocaleString();
    } catch {
      return iso;
    }
  }

  const isHotReloadActive =
    bundleStatus?.source === "hub" || Boolean(bundleStatus?.activeBundleId);
  const formattedBundleBuiltAt = formatBundleBuiltAt(bundleStatus?.activeBuiltAt);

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
            className="ui-btn ui-btn-xs"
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

      {/* 2 Sub-Tabs: 连接与外观 / 全局硬约束 (INVARIANTS.md) — eliminates 480px nested scroll trap (PR-C-6) */}
      <div
        style={{
          padding: "0 16px",
          borderBottom: "1px solid var(--border-hairline)",
          background: "var(--bg-canvas)",
          flexShrink: 0,
        }}
      >
        <Tabs.Root
          value={subTab}
          activationMode="manual"
          onValueChange={(v) => void handleChangeSubTab(v as SettingsSubTab)}
        >
          <div className="nous-scroll-tabs-wrap">
            <Tabs.List className="nous-scroll-tabs">
              {(
                [
                  { id: "general", label: "连接与外观", icon: SlidersHorizontal },
                  { id: "invariants", label: "全局硬约束 (INVARIANTS.md)", icon: Shield },
                ] as const
              ).map((item) => {
                const Icon = item.icon;
                const active = subTab === item.id;
                return (
                  <Tabs.Trigger
                    key={item.id}
                    value={item.id}
                    className="nous-touch-target"
                    style={{
                      border: "none",
                      borderBottom: `2px solid ${active ? "var(--accent-primary)" : "transparent"}`,
                      background: "transparent",
                      padding: "8px 12px 9px",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      fontSize: 13,
                      fontWeight: active ? 600 : 500,
                      color: active ? "var(--accent-primary)" : "var(--text-secondary)",
                      cursor: "pointer",
                      whiteSpace: "nowrap",
                      flexShrink: 0,
                    }}
                  >
                    <Icon size={14} />
                    <span>{item.label}</span>
                  </Tabs.Trigger>
                );
              })}
            </Tabs.List>
          </div>
        </Tabs.Root>
      </div>

      {/* Sub-Tab 1: General (Connection, Bookmarks, Updater Endpoint, Theme, Autostart) */}
      {subTab === "general" && (
        <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "20px 24px 28px" }}>
          <div style={{ maxWidth: 920, margin: "0 auto", display: "flex", flexDirection: "column", gap: 18 }}>
            {/* Connection & Multi-Hub Manager */}
            <section
              style={{
                border: "1px solid var(--border-hairline)",
                borderRadius: "var(--radius-md)",
                padding: 18,
                background: "var(--bg-surface)",
                boxShadow: "var(--shadow-xs)",
                display: "flex",
                flexDirection: "column",
                gap: 14,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 650, fontSize: 14 }}>
                  <Server size={16} color="var(--accent-primary)" />
                  <span>Hub 连接配置</span>
                  <span className="ui-badge mono">{activeProfile}</span>
                  {networkKind === "private_lan" && (
                    <span className="ui-badge" title="RFC1918 局域网 / Tailscale 私有网络直连">
                      <Wifi size={11} style={{ color: "var(--accent-teal)" }} /> 局域网直连
                    </span>
                  )}
                </div>
              </div>

              <form onSubmit={(e) => void handleSaveUrl(e)} style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <input
                  className="ui-input mono"
                  style={{ flex: 1, minWidth: 240 }}
                  value={urlDraft}
                  onChange={(e) => setUrlDraft(e.target.value)}
                />
                <button
                  type="submit"
                  className="ui-btn ui-btn-primary ui-btn-sm"
                  disabled={probingHubUrl || urlDraft.trim().replace(/\/$/, "") === normalizedCurrentHub}
                >
                  {probingHubUrl ? "探测连接中..." : "探测并切换"}
                </button>
              </form>

              <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                切换前会先静默探测目标 Hub 连通性，地址不可达时自动保留当前在线连接与认证 Token。
              </div>

              {networkKind === "public_http" && (
                <div
                  style={{
                    fontSize: 12,
                    color: "var(--status-warn)",
                    display: "flex",
                    alignItems: "flex-start",
                    gap: 6,
                  }}
                >
                  <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
                  <span>当前使用公网明文 HTTP 连接远端 Hub，建议启用 HTTPS 反向代理或通过 Tailscale 隧道访问。</span>
                </div>
              )}

              {/* Local Profiles */}
              {isDesktop && localProfiles.length > 0 && (
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <span style={{ fontSize: 12, color: "var(--text-muted)" }}>切换本机 Profile：</span>
                  {localProfiles.map((p) => {
                    const isActive = p.profile === activeProfile && p.hubUrl === hubUrl;
                    return (
                      <button
                        key={p.profile}
                        type="button"
                        className={`ui-btn ui-btn-xs ${isActive ? "ui-btn-primary" : ""}`}
                        onClick={() => void onConnectLocalProfile(p)}
                      >
                        {p.profile} ({p.hubUrl})
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Multi-Hub Bookmarks (P1-03) */}
              <div style={{ borderTop: "1px solid var(--border-hairline)", paddingTop: 12, display: "flex", flexDirection: "column", gap: 8 }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600, color: "var(--text-secondary)" }}>
                    <Bookmark size={13} />
                    <span>多 Hub 环境书签 ({savedHubs.length})</span>
                  </div>
                  <button
                    type="button"
                    className="ui-btn ui-btn-xs"
                    onClick={() => {
                      setBookmarkUrlDraft(hubUrl);
                      setBookmarkNameDraft(deriveHubDisplayName(hubUrl));
                      setAddingBookmark((v) => !v);
                    }}
                  >
                    <Plus size={12} />
                    <span>{addingBookmark ? "收起" : "新增书签"}</span>
                  </button>
                </div>

                {addingBookmark && (
                  <form
                    onSubmit={handleAddBookmark}
                    style={{
                      display: "grid",
                      gridTemplateColumns: "minmax(140px, 1fr) minmax(200px, 1.5fr) auto",
                      gap: 8,
                      alignItems: "center",
                    }}
                  >
                    <input
                      className="ui-input"
                      placeholder="环境名称（如 研发机 Hub）"
                      value={bookmarkNameDraft}
                      onChange={(e) => setBookmarkNameDraft(e.target.value)}
                    />
                    <input
                      className="ui-input mono"
                      placeholder="http://127.0.0.1:8787"
                      value={bookmarkUrlDraft}
                      onChange={(e) => setBookmarkUrlDraft(e.target.value)}
                    />
                    <button type="submit" className="ui-btn ui-btn-primary ui-btn-sm">
                      保存
                    </button>
                  </form>
                )}

                {savedHubs.length > 0 && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    {savedHubs.map((bm) => {
                      const isCurrent = bm.hubUrl === hubUrl;
                      return (
                        <div
                          key={bm.id}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 10,
                            padding: "8px 10px",
                            borderRadius: "var(--radius-sm)",
                            background: isCurrent ? "var(--bg-active)" : "var(--bg-subtle)",
                            border: "1px solid var(--border-hairline)",
                          }}
                        >
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: 12.5, fontWeight: 600, display: "flex", alignItems: "center", gap: 6 }}>
                              <span>{bm.name}</span>
                              {isCurrent && <span className="ui-badge ui-badge-ok">当前连接</span>}
                            </div>
                            <div className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {bm.hubUrl}
                            </div>
                          </div>
                          <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                            {!isCurrent && (
                              <button
                                type="button"
                                className="ui-btn ui-btn-xs"
                                onClick={() => void onConnectSavedHub(bm)}
                              >
                                切换
                              </button>
                            )}
                            <button
                              type="button"
                              className="ui-btn ui-btn-danger-ghost ui-btn-xs"
                              aria-label={`删除书签 ${bm.name}`}
                              onClick={() => void handleRemoveBookmark(bm)}
                            >
                              <Trash2 size={12} />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </section>

            {/* Intranet / Custom Update Feed Endpoint (`nous.updaterEndpoint`) */}
            <section
              style={{
                border: "1px solid var(--border-hairline)",
                borderRadius: "var(--radius-md)",
                padding: 18,
                background: "var(--bg-surface)",
                boxShadow: "var(--shadow-xs)",
                display: "flex",
                flexDirection: "column",
                gap: 10,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 650, fontSize: 14 }}>
                  <Link2 size={15} color="var(--accent-primary)" />
                  <span>内网更新源地址</span>
                  <code className="ui-badge mono">nous.updaterEndpoint</code>
                </div>
                <button type="button" className="ui-btn ui-btn-xs" onClick={onCheckUpdates}>
                  <Download size={12} />
                  <span>立即检查更新</span>
                </button>
              </div>
              <form onSubmit={handleSaveUpdaterEndpoint} style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <input
                  id="settings-updater-endpoint-input"
                  aria-label="内网更新源地址 (nous.updaterEndpoint)"
                  className="ui-input mono"
                  style={{ flex: 1, minWidth: 260 }}
                  placeholder="留空使用默认官方源，例如 https://mirror.internal/nous/latest.json"
                  value={updaterEndpointDraft}
                  onChange={(e) => setUpdaterEndpointDraft(e.target.value)}
                />
                <button
                  type="submit"
                  className="ui-btn ui-btn-primary ui-btn-sm"
                  disabled={!updaterDirty}
                >
                  <Save size={13} />
                  <span>保存</span>
                </button>
                {(savedUpdaterEndpoint || updaterEndpointDraft) && (
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-sm"
                    onClick={handleResetUpdaterEndpoint}
                    title="恢复默认更新源"
                  >
                    <RotateCcw size={13} />
                    <span>恢复默认</span>
                  </button>
                )}
              </form>
              <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
                适用于内网隔离或自托管镜像环境：填入指向 Tauri <code className="mono">latest.json</code> 的 HTTP/HTTPS 地址并持久化到本地{" "}
                <code className="mono">nous.updaterEndpoint</code>，桌面端和 Web 控制台更新检查将优先使用此源。
              </div>
            </section>

            {/* Desktop Web-Bundle Hot-Reload from Hub (desktop-only, never shown in Web browsers) */}
            {isDesktop && (
              <section
                data-testid="web-bundle-hot-reload-card"
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: "var(--radius-md)",
                  padding: 18,
                  background: "var(--bg-surface)",
                  boxShadow: "var(--shadow-xs)",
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
                    gap: 8,
                    flexWrap: "wrap",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 650, fontSize: 14, flexWrap: "wrap" }}>
                    <Layers size={15} color="var(--accent-primary)" />
                    <span>前端热载（跟随 Hub 最新界面）</span>
                    {bundleStatus?.source === "hub" && bundleStatus.activeShortId ? (
                      <span
                        className="ui-badge ui-badge-ok mono"
                        title={bundleStatus.activeHubUrl ?? undefined}
                      >
                        热载 Hub #{bundleStatus.activeShortId}
                      </span>
                    ) : (
                      <span className="ui-badge mono">
                        内置 v{bundleStatus?.builtinVersion || WEB_APP_VERSION}
                      </span>
                    )}
                    {bundleStatus?.source === "hub" && formattedBundleBuiltAt && (
                      <span style={{ fontSize: 11.5, color: "var(--text-muted)", fontWeight: 400 }}>
                        构建于 {formattedBundleBuiltAt}
                      </span>
                    )}
                  </div>
                </div>

                {bundleStatus?.lastRollbackReason && (
                  <div
                    role="alert"
                    style={{
                      display: "flex",
                      alignItems: "flex-start",
                      gap: 8,
                      padding: "10px 12px",
                      borderRadius: "var(--radius-sm)",
                      background: "rgba(245, 158, 11, 0.1)",
                      border: "1px solid rgba(245, 158, 11, 0.35)",
                      color: "var(--status-warn)",
                      fontSize: 12,
                      lineHeight: 1.5,
                    }}
                  >
                    <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
                    <div>
                      <div style={{ fontWeight: 600 }}>已触发自动回滚保护</div>
                      <div>{bundleStatus.lastRollbackReason}</div>
                    </div>
                  </div>
                )}

                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 12,
                    flexWrap: "wrap",
                  }}
                >
                  <div style={{ flex: 1, minWidth: 220 }}>
                    <div style={{ fontWeight: 600, fontSize: 13 }}>跟随当前 Hub 自动热载最新前端</div>
                    <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2, lineHeight: 1.5 }}>
                      默认关闭以保障稳定体验。开启后将在启动或切换 Hub 时自动比对清单、校验全量 SHA-256 并通过本地隔离协议 <code className="mono">nous-app</code> 热切界面（含 10 秒启动看门狗自动回滚）。
                    </div>
                  </div>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 9 }}>
                    <span style={{ fontSize: 12, color: "var(--text-muted)", minWidth: 44, textAlign: "right" }}>
                      {bundleStatus?.followHub ? "已开启" : "已关闭"}
                    </span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={Boolean(bundleStatus?.followHub)}
                      aria-label="跟随当前 Hub 自动热载最新前端"
                      disabled={bundleFollowBusy || bundleSyncBusy || bundleResetBusy}
                      onClick={() => void handleToggleWebBundleFollow()}
                      style={{
                        position: "relative",
                        width: 42,
                        height: 24,
                        padding: 0,
                        borderRadius: 999,
                        border: "1px solid transparent",
                        background: bundleStatus?.followHub ? "var(--accent-btn-bg)" : "var(--border-strong)",
                        opacity: bundleFollowBusy || bundleSyncBusy || bundleResetBusy ? 0.55 : 1,
                        cursor:
                          bundleFollowBusy || bundleSyncBusy || bundleResetBusy
                            ? "not-allowed"
                            : "pointer",
                        transition: "background-color 160ms ease",
                        flexShrink: 0,
                      }}
                    >
                      <span
                        aria-hidden="true"
                        style={{
                          position: "absolute",
                          top: 2,
                          left: 2,
                          width: 18,
                          height: 18,
                          borderRadius: 999,
                          background: "#ffffff",
                          boxShadow: "0 1px 3px rgba(0, 0, 0, 0.25)",
                          transform: bundleStatus?.followHub ? "translateX(18px)" : "translateX(0)",
                          transition: "transform 160ms ease",
                        }}
                      />
                    </button>
                  </div>
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="ui-btn ui-btn-primary ui-btn-sm"
                    disabled={bundleSyncBusy || bundleResetBusy || !hubUrl}
                    onClick={() => void handleSyncHubWebBundle()}
                  >
                    {bundleSyncBusy ? (
                      <Loader2 size={13} className="spin" />
                    ) : (
                      <RefreshCw size={13} />
                    )}
                    <span>{bundleSyncBusy ? "同步校验中..." : "立即同步 Hub 前端"}</span>
                  </button>
                  {isHotReloadActive && (
                    <button
                      type="button"
                      className="ui-btn ui-btn-sm"
                      disabled={bundleResetBusy || bundleSyncBusy}
                      onClick={() => void handleResetWebBundle()}
                    >
                      <RotateCcw size={13} />
                      <span>{bundleResetBusy ? "回退中..." : "回退内置前端"}</span>
                    </button>
                  )}
                </div>
              </section>
            )}

            {/* macOS Desktop CUA Permission Guide (hidden on Windows/Linux when no macOS nodes) */}
            {showMacCuaGuide && (
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                {macNodes.length > 0 ? (
                  macNodes.map((macNode) => (
                    <MacOsCuaPermissionPanel
                      key={macNode.id}
                      hubUrl={hubUrl}
                      node={macNode}
                      onRefreshNodes={onRefreshNodes}
                    />
                  ))
                ) : (
                  <MacOsCuaPermissionPanel
                    hubUrl={hubUrl}
                    node={null}
                    onRefreshNodes={onRefreshNodes}
                  />
                )}
              </div>
            )}

            {/* Wave 3B: Hub Lifecycle Hooks (Guard + Observer) Read & Audit Card */}
            <section
              data-testid="hub-hooks-panel"
              style={{
                border: "1px solid var(--border-hairline)",
                borderRadius: "var(--radius-md)",
                padding: 18,
                background: "var(--bg-surface)",
                boxShadow: "var(--shadow-xs)",
                display: "flex",
                flexDirection: "column",
                gap: 12,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 650, fontSize: 14 }}>
                  <Activity size={15} color="var(--accent-primary)" />
                  <span>Hub Lifecycle Hooks</span>
                  <span className="ui-badge mono">{hooksList.length} hooks</span>
                  <span className="ui-badge mono">{hookRuns.length} recent runs</span>
                </div>
                <button
                  type="button"
                  className="ui-btn ui-btn-xs"
                  disabled={hooksLoading || !hubUrl}
                  onClick={() => void refreshHooksAndAudit()}
                >
                  {hooksLoading ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
                  <span>刷新审计</span>
                </button>
              </div>
              <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
                Guard Hook 在工具调用与回合提交前同步执行（仅支持单调收紧，不可降级 L2 或绕过 L0）；Observer Hook 异步旁路记录审计，绝不阻塞主链路。
              </div>

              {hooksList.length === 0 ? (
                <div
                  style={{
                    fontSize: 12,
                    color: "var(--text-muted)",
                    padding: "10px 12px",
                    borderRadius: "var(--radius-sm)",
                    border: "1px dashed var(--border-hairline)",
                  }}
                >
                  当前未注册运行时 Lifecycle Hooks（可通过 <code className="mono">POST /api/v1/hooks</code> 或 CLI <code className="mono">nous hooks list</code> 查看管理）。
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {hooksList.map((hook) => (
                    <div
                      key={hook.id}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        padding: "8px 10px",
                        borderRadius: "var(--radius-sm)",
                        border: "1px solid var(--border-hairline)",
                        fontSize: 12,
                        flexWrap: "wrap",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <span className="ui-badge mono">{hook.kind}</span>
                        <strong className="mono">{hook.name || hook.id}</strong>
                        <span style={{ color: "var(--text-muted)" }}>{hook.events.join(", ")}</span>
                        {hook.toolPattern && (
                          <code className="ui-badge mono">tool: {hook.toolPattern}</code>
                        )}
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <span className="ui-badge mono">{hook.timeoutMs}ms</span>
                        <span className="ui-badge mono">{hook.failPolicy}</span>
                        <span className={`ui-badge ${hook.enabled ? "ui-badge-ok" : ""}`}>
                          {hook.enabled ? "enabled" : "disabled"}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {hookRuns.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  <div style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-muted)" }}>
                    最近执行审计（hub_hook_runs）
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 4, maxHeight: 200, overflowY: "auto" }}>
                    {hookRuns.slice(0, 12).map((run) => (
                      <div
                        key={run.id}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          padding: "6px 10px",
                          borderRadius: "var(--radius-sm)",
                          background: "var(--bg-muted, rgba(127, 127, 127, 0.06))",
                          fontSize: 11.5,
                          flexWrap: "wrap",
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <span className="ui-badge mono">{run.outcome}</span>
                          <code className="mono">{run.eventName}</code>
                          <span className="mono" style={{ fontWeight: 600 }}>{run.hookId}</span>
                          {run.toolName && <code className="mono" style={{ color: "var(--text-muted)" }}>{run.toolName}</code>}
                          {run.reason && <span style={{ color: "var(--text-muted)" }}>· {run.reason}</span>}
                        </div>
                        <span className="mono" style={{ color: "var(--text-muted)" }}>{run.durationMs}ms</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </section>

            {/* Mobile Devices & QR Pairing */}
            <section
              data-testid="mobile-devices-panel"
              style={{
                border: "1px solid var(--border-hairline)",
                borderRadius: "var(--radius-md)",
                padding: 18,
                background: "var(--bg-surface)",
                boxShadow: "var(--shadow-xs)",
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
                  gap: 8,
                  flexWrap: "wrap",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    fontWeight: 650,
                    fontSize: 14,
                    flexWrap: "wrap",
                  }}
                >
                  <Smartphone size={15} color="var(--accent-primary)" />
                  <span>Mobile Devices &amp; Pairing</span>
                  <span className="ui-badge mono">
                    {clientDevices.filter((d) => d.status === "active").length} active
                  </span>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <button
                    type="button"
                    data-testid="pair-mobile-device-btn"
                    className="ui-btn ui-btn-primary ui-btn-xs"
                    disabled={pairingTicketBusy}
                    onClick={() => void handleGeneratePairingTicket()}
                  >
                    {pairingTicketBusy ? (
                      <Loader2 size={12} className="spin" />
                    ) : (
                      <QrCode size={12} />
                    )}
                    <span>Pair Mobile Device</span>
                  </button>
                  <button
                    type="button"
                    className="ui-btn ui-btn-xs"
                    disabled={devicesLoading}
                    onClick={() => void refreshClientDevices()}
                  >
                    {devicesLoading ? (
                      <Loader2 size={12} className="spin" />
                    ) : (
                      <RefreshCw size={12} />
                    )}
                    <span>Refresh</span>
                  </button>
                </div>
              </div>

              <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
                Pair native mobile clients with a 60-second single-use Ed25519 QR ticket. Each
                device receives its own scoped credential and can be revoked instantaneously.
              </div>

              {pairingTicket && (() => {
                const pairingUri = encodePairingUri(pairingTicket.qrPayload);
                const hasRelay = Boolean(pairingTicket.qrPayload.relay);
                const expired = pairingSecondsLeft <= 0;
                return (
                  <div
                    data-testid="mobile-pairing-modal"
                    style={{
                      border: "1px solid var(--border-strong)",
                      borderRadius: "var(--radius-md)",
                      padding: 16,
                      background: "var(--bg-muted, rgba(127, 127, 127, 0.05))",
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
                        gap: 8,
                        flexWrap: "wrap",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <strong style={{ fontSize: 13 }}>Scan with Nous Mobile</strong>
                        <span
                          data-testid="mobile-pairing-mode-badge"
                          className={`ui-badge mono ${hasRelay ? "ui-badge-ok" : ""}`}
                        >
                          {hasRelay ? "Direct + Relay" : "Direct Only"}
                        </span>
                        <span
                          data-testid="mobile-pairing-countdown"
                          className="ui-badge mono"
                          style={{
                            color: expired ? "var(--status-error)" : undefined,
                          }}
                        >
                          {expired ? "Expired" : `Expires in ${pairingSecondsLeft}s`}
                        </span>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <button
                          type="button"
                          className="ui-btn ui-btn-xs"
                          disabled={pairingTicketBusy}
                          onClick={() => void handleGeneratePairingTicket()}
                        >
                          <RefreshCw size={12} />
                          <span>Regenerate</span>
                        </button>
                        <button
                          type="button"
                          aria-label="Close pairing QR"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          onClick={() => setPairingTicket(null)}
                        >
                          <X size={13} />
                        </button>
                      </div>
                    </div>

                    <div
                      style={{
                        display: "flex",
                        gap: 16,
                        alignItems: "center",
                        flexWrap: "wrap",
                      }}
                    >
                      <div style={{ opacity: expired ? 0.35 : 1, flexShrink: 0 }}>
                        <QrCodeSvg value={pairingUri} sizePx={200} />
                      </div>
                      <div
                        style={{
                          flex: "1 1 240px",
                          minWidth: 0,
                          display: "flex",
                          flexDirection: "column",
                          gap: 8,
                          fontSize: 12,
                        }}
                      >
                        <div>
                          <span style={{ color: "var(--text-muted)" }}>Profile / Boundary: </span>
                          <code className="mono">
                            {pairingTicket.qrPayload.profile} ({pairingTicket.qrPayload.networkBoundary})
                          </code>
                        </div>
                        <div>
                          <span style={{ color: "var(--text-muted)" }}>Direct URLs: </span>
                          <code className="mono" style={{ wordBreak: "break-all" }}>
                            {pairingTicket.qrPayload.directUrls.join(", ") || hubUrl}
                          </code>
                        </div>
                        <div>
                          <span style={{ color: "var(--text-muted)" }}>Relay Transport: </span>
                          <code className="mono" style={{ wordBreak: "break-all" }}>
                            {pairingTicket.qrPayload.relay
                              ? pairingTicket.qrPayload.relay.url
                              : "Disabled (Direct LAN Only)"}
                          </code>
                        </div>
                        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                          <input
                            data-testid="mobile-pairing-uri-input"
                            readOnly
                            className="ui-input mono"
                            style={{ fontSize: 11, flex: 1, minWidth: 0 }}
                            value={pairingUri}
                            onFocus={(e) => e.currentTarget.select()}
                          />
                          <button
                            type="button"
                            data-testid="mobile-pairing-copy-btn"
                            className="ui-btn ui-btn-xs"
                            onClick={() => void handleCopyPairingUri(pairingUri)}
                          >
                            {pairingUriCopied ? <Check size={12} /> : <Copy size={12} />}
                            <span>{pairingUriCopied ? "Copied" : "Copy URI"}</span>
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })()}

              {clientDevices.length === 0 ? (
                <div
                  data-testid="mobile-devices-empty"
                  style={{
                    fontSize: 12,
                    color: "var(--text-muted)",
                    padding: "10px 12px",
                    borderRadius: "var(--radius-sm)",
                    border: "1px dashed var(--border-hairline)",
                  }}
                >
                  No paired mobile devices yet. Click "Pair Mobile Device" to generate a QR code.
                </div>
              ) : (
                <div
                  data-testid="mobile-devices-list"
                  style={{ display: "flex", flexDirection: "column", gap: 6 }}
                >
                  {clientDevices.map((dev) => (
                    <div
                      key={dev.deviceId}
                      data-testid={`mobile-device-row-${dev.deviceId}`}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        padding: "8px 10px",
                        borderRadius: "var(--radius-sm)",
                        border: "1px solid var(--border-hairline)",
                        fontSize: 12,
                        flexWrap: "wrap",
                      }}
                    >
                      <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <strong>{dev.label}</strong>
                          <span className="ui-badge mono">{dev.platform}</span>
                          <span
                            className={`ui-badge mono ${dev.status === "active" ? "ui-badge-ok" : ""}`}
                          >
                            {dev.status}
                          </span>
                          <code className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                            {dev.deviceId}
                          </code>
                        </div>
                        <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          Last seen:{" "}
                          {dev.lastSeenAt
                            ? new Date(dev.lastSeenAt).toLocaleString()
                            : "Never"}
                        </div>
                      </div>
                      {dev.status === "active" && (
                        <button
                          type="button"
                          data-testid={`revoke-device-btn-${dev.deviceId}`}
                          className="ui-btn ui-btn-xs"
                          disabled={deviceRevokingId === dev.deviceId}
                          onClick={() => void handleRevokeClientDevice(dev)}
                        >
                          {deviceRevokingId === dev.deviceId ? (
                            <Loader2 size={12} className="spin" />
                          ) : (
                            <Trash2 size={12} />
                          )}
                          <span>Revoke</span>
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* Wave 3B Layer 4 Hard Isolation: Optional Self-Hosted E2EE Relay (STRICTLY HIDDEN on work / intranet_only Hubs) */}
            {relayStatus?.allowed === true && (
              <section
                data-testid="e2ee-relay-panel"
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: "var(--radius-md)",
                  padding: 18,
                  background: "var(--bg-surface)",
                  boxShadow: "var(--shadow-xs)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 12,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 650, fontSize: 14, flexWrap: "wrap" }}>
                    <Lock size={15} color="var(--accent-primary)" />
                    <span>Optional Self-Hosted E2EE Relay</span>
                    <span className={`ui-badge mono ${relayStatus.state === "connected" ? "ui-badge-ok" : ""}`}>
                      {relayStatus.enabled ? relayStatus.state : "disabled"}
                    </span>
                    <span className="ui-badge mono">{relayStatus.portKind}</span>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <button
                      type="button"
                      className="ui-btn ui-btn-xs"
                      onClick={() => setShowPairPeerForm((v) => !v)}
                    >
                      <Plus size={12} />
                      <span>配对设备</span>
                    </button>
                    <button
                      type="button"
                      className="ui-btn ui-btn-xs"
                      disabled={relayLoading}
                      onClick={() => void refreshRelayState()}
                    >
                      {relayLoading ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
                      <span>刷新</span>
                    </button>
                  </div>
                </div>

                <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
                  仅限非工作域（<code className="mono">home</code>）使用的零知识端到端加密中继（Ed25519 + X25519 + AES-256-GCM）。盲中继仅转发密文帧，无法解密任何会话数据。
                </div>

                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 4,
                    padding: "10px 12px",
                    borderRadius: "var(--radius-sm)",
                    border: "1px solid var(--border-hairline)",
                    fontSize: 12,
                  }}
                >
                  <div>
                    <span style={{ color: "var(--text-muted)" }}>Relay URL: </span>
                    <code className="mono">{relayStatus.relayUrl || "未配置 (NullCloudPort)"}</code>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <KeyRound size={12} color="var(--text-muted)" />
                    <span style={{ color: "var(--text-muted)" }}>Hub Ed25519 Fingerprint: </span>
                    <code className="mono" style={{ wordBreak: "break-all" }}>
                      {relayStatus.hubFingerprint || "未启用中继密钥"}
                    </code>
                  </div>
                </div>

                {showPairPeerForm && (
                  <form
                    onSubmit={(e) => void handlePairRelayPeer(e)}
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: 8,
                      padding: 12,
                      borderRadius: "var(--radius-sm)",
                      border: "1px solid var(--border-hairline)",
                    }}
                  >
                    <input
                      className="ui-input"
                      placeholder="设备名称（例如 Personal Laptop）"
                      value={pairLabelDraft}
                      onChange={(e) => setPairLabelDraft(e.target.value)}
                    />
                    <textarea
                      className="ui-input mono"
                      rows={3}
                      placeholder="-----BEGIN PUBLIC KEY-----&#10;...&#10;-----END PUBLIC KEY-----"
                      value={pairKeyDraft}
                      onChange={(e) => setPairKeyDraft(e.target.value)}
                    />
                    <div style={{ display: "flex", gap: 8 }}>
                      <button
                        type="submit"
                        className="ui-btn ui-btn-primary ui-btn-sm"
                        disabled={pairingPeer}
                      >
                        {pairingPeer ? <Loader2 size={13} className="spin" /> : <KeyRound size={13} />}
                        <span>保存配对公钥</span>
                      </button>
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-sm"
                        onClick={() => setShowPairPeerForm(false)}
                      >
                        取消
                      </button>
                    </div>
                  </form>
                )}

                {relayPeers.length === 0 ? (
                  <div
                    style={{
                      fontSize: 12,
                      color: "var(--text-muted)",
                      padding: "10px 12px",
                      borderRadius: "var(--radius-sm)",
                      border: "1px dashed var(--border-hairline)",
                    }}
                  >
                    暂无已配对远端设备。
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    {relayPeers.map((peer) => (
                      <div
                        key={peer.peerId}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          padding: "8px 10px",
                          borderRadius: "var(--radius-sm)",
                          border: "1px solid var(--border-hairline)",
                          fontSize: 12,
                          flexWrap: "wrap",
                        }}
                      >
                        <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <strong>{peer.label}</strong>
                            <code className="ui-badge mono">{peer.peerId}</code>
                            <span className={`ui-badge mono ${peer.status === "active" ? "ui-badge-ok" : ""}`}>
                              {peer.status}
                            </span>
                          </div>
                          <code className="mono" style={{ fontSize: 11, color: "var(--text-muted)", wordBreak: "break-all" }}>
                            {peer.fingerprint}
                          </code>
                        </div>
                        {peer.status === "active" && (
                          <button
                            type="button"
                            className="ui-btn ui-btn-xs"
                            disabled={relayRevokingId === peer.peerId}
                            onClick={() => void handleRevokeRelayPeer(peer)}
                          >
                            {relayRevokingId === peer.peerId ? (
                              <Loader2 size={12} className="spin" />
                            ) : (
                              <Trash2 size={12} />
                            )}
                            <span>Revoke</span>
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}

            {/* Appearance & Desktop Preferences */}
            <section
              style={{
                border: "1px solid var(--border-hairline)",
                borderRadius: "var(--radius-md)",
                padding: 18,
                background: "var(--bg-surface)",
                boxShadow: "var(--shadow-xs)",
                display: "flex",
                flexDirection: "column",
                gap: 16,
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                  flexWrap: "wrap",
                }}
              >
                <div>
                  <div style={{ fontWeight: 650, fontSize: 14 }}>界面外观主题</div>
                  <div style={{ fontSize: 12.5, color: "var(--text-muted)", marginTop: 2 }}>
                    支持浅色、深色或自动跟随操作系统外观（当前生效：{resolvedTheme === "dark" ? "深色" : "浅色"}）。
                  </div>
                </div>
                {/* Segmented Control (P1-16) */}
                <div className="nous-segmented" role="radiogroup" aria-label="界面外观主题">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={themePreference === "light"}
                    className="nous-segmented-item"
                    data-active={themePreference === "light"}
                    onClick={() => onChangeThemePreference("light")}
                  >
                    <Sun size={13} />
                    <span>浅色</span>
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={themePreference === "dark"}
                    className="nous-segmented-item"
                    data-active={themePreference === "dark"}
                    onClick={() => onChangeThemePreference("dark")}
                  >
                    <Moon size={13} />
                    <span>深色</span>
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={themePreference === "system"}
                    className="nous-segmented-item"
                    data-active={themePreference === "system"}
                    onClick={() => onChangeThemePreference("system")}
                  >
                    <Monitor size={13} />
                    <span>跟随系统</span>
                  </button>
                </div>
              </div>

              {isDesktop && (
                <div
                  style={{
                    borderTop: "1px solid var(--border-hairline)",
                    paddingTop: 14,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 12,
                    flexWrap: "wrap",
                  }}
                >
                  <div>
                    <div style={{ fontWeight: 650, fontSize: 14, display: "flex", alignItems: "center", gap: 7 }}>
                      <Power size={15} color="var(--accent-primary)" />
                      <span>开机自动启动 Nous 桌面端</span>
                    </div>
                    <div style={{ fontSize: 12.5, color: "var(--text-muted)", marginTop: 2 }}>
                      登录操作系统后在后台静默就绪，随时接收 L2 审批通知与快速唤出。
                    </div>
                  </div>
                  {/* Standard accessible Toggle Switch (PR-C-6) */}
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 9 }}>
                    <span style={{ fontSize: 12, color: "var(--text-muted)", minWidth: 44, textAlign: "right" }}>
                      {autostart === null ? "检测中..." : autostart ? "已开启" : "已关闭"}
                    </span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={Boolean(autostart)}
                      aria-label="开机自动启动 Nous 桌面端"
                      disabled={autostart === null || autostartBusy}
                      onClick={() => void handleToggleAutostart()}
                      style={{
                        position: "relative",
                        width: 42,
                        height: 24,
                        padding: 0,
                        borderRadius: 999,
                        border: "1px solid transparent",
                        background: autostart ? "var(--accent-btn-bg)" : "var(--border-strong)",
                        opacity: autostart === null || autostartBusy ? 0.55 : 1,
                        cursor: autostart === null || autostartBusy ? "not-allowed" : "pointer",
                        transition: "background-color 160ms ease",
                        flexShrink: 0,
                      }}
                    >
                      <span
                        aria-hidden="true"
                        style={{
                          position: "absolute",
                          top: 2,
                          left: 2,
                          width: 18,
                          height: 18,
                          borderRadius: 999,
                          background: "#ffffff",
                          boxShadow: "0 1px 3px rgba(0, 0, 0, 0.25)",
                          transform: autostart ? "translateX(18px)" : "translateX(0)",
                          transition: "transform 160ms ease",
                        }}
                      />
                    </button>
                  </div>
                </div>
              )}
            </section>
          </div>
        </div>
      )}

      {/* Sub-Tab 2: Full-Height Global INVARIANTS.md Editor — ZERO 480px nested scroll trap (PR-C-6) */}
      {subTab === "invariants" && (
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflow: "hidden",
            display: "flex",
            flexDirection: "column",
            gap: 10,
            padding: "14px 18px",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap", flexShrink: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Shield size={15} color="var(--status-warn)" />
              <strong style={{ fontSize: 13.5 }}>
                全局硬约束与共享技能（<code className="mono" style={{ fontSize: 12.5 }}>global/INVARIANTS.md</code>）
              </strong>
            </div>
            <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
              规则将注入全体 Bot 系统提示词，保存需勾选二次确认并通过 Secret Guard 与容量校验。
            </span>
          </div>
          <div style={{ flex: 1, minHeight: 0 }}>
            <BotKnowledgeEditor
              hubUrl={hubUrl}
              botId={null}
              theme={resolvedTheme}
              onDirtyChange={(dirty) => {
                knowledgeDirtyRef.current = dirty;
                onKnowledgeDirtyChange?.(dirty);
              }}
            />
          </div>
        </div>
      )}
    </div>
  );
}
