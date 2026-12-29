import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  Bookmark,
  Check,
  ChevronDown,
  Copy,
  Download,
  KeyRound,
  Keyboard,
  Layers,
  Link2,
  Loader2,
  Lock,
  LogOut,
  Minus,
  Monitor,
  Moon,
  Palette,
  Plus,
  Power,
  QrCode,
  Radio,
  RefreshCw,
  RotateCcw,
  Save,
  Server,
  Settings,
  Shield,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  Sun,
  Trash2,
  Wifi,
  Wrench,
  X,
  ZoomIn,
} from "lucide-react";
import "../styles/views-v2.css";
import {
  createDevicePairingTicket,
  deriveHubDisplayName,
  encodePairingUri,
  fetchClientDevices,
  fetchHubHookRuns,
  fetchHubHooks,
  fetchProviderQuotaPolicy,
  fetchRelayPeers,
  fetchRelayStatus,
  getHubApiToken,
  pairRelayPeer,
  revokeClientDevice,
  revokeRelayPeer,
  updateProviderQuotaPolicy,
  type BotSummary,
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
import {
  formatSendShortcutLabels,
  loadComposerSendShortcut,
  saveComposerSendShortcut,
  type ComposerSendShortcut,
} from "../lib/ime.js";
import {
  classifyHubNetwork,
  copyTextToClipboard,
  isMacOS,
  macDragRegionProps,
} from "../lib/platform.js";
import {
  collectDesktopDiagnostics,
  getAutostartEnabled,
  getConfiguredUpdaterEndpoint,
  getDesktopGlobalShortcut,
  getWebBundleStatus,
  loadUiZoomFactor,
  resetWebBundleToBuiltin,
  setAutostartEnabled,
  setConfiguredUpdaterEndpoint,
  setDesktopGlobalShortcut,
  setDesktopWebviewZoom,
  setWebBundleFollowHub,
  stepUiZoomFactor,
  subscribeDesktopZoomChanged,
  syncHubWebBundle,
  toggleDesktopSpotlightHud,
  UI_ZOOM_DEFAULT,
  UI_ZOOM_MAX,
  UI_ZOOM_MIN,
  UI_ZOOM_STEP,
  type GlobalShortcutStatus,
  type LocalProfileSummary,
  type WebBundleStatus,
} from "../lib/tauri-bridge.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import { dispatchOpenTemplateManager } from "../lib/prompt-templates.js";
import { FederationDashboardPanel } from "../components/FederationDashboardPanel.js";
import { CustomQuotaProvidersSection } from "../components/CustomQuotaProvidersSection.js";
import { HubMaintenancePanel } from "../components/HubMaintenancePanel.js";
import { ImChannelsConsoleCard } from "../components/ImChannelsConsoleCard.js";
import { LifecycleHooksStudio } from "../components/LifecycleHooksStudio.js";
import { LinkAndPreviewPrefsCard } from "../components/LinkAndPreviewPrefsCard.js";
import { MacOsCuaPermissionPanel } from "../components/MacOsCuaPermissionPanel.js";
import { QrCodeSvg } from "../components/QrCodeSvg.js";
import { SecurityGovernancePanel } from "../components/SecurityGovernancePanel.js";
import { WEB_APP_VERSION } from "../components/UpdateBanner.js";

const LazyBotKnowledgeEditor = lazy(() =>
  import("../components/BotKnowledgeEditor.js").then((m) => ({ default: m.BotKnowledgeEditor })),
);

function KnowledgeEditorSkeleton() {
  return (
    <div style={{ padding: 16, display: "flex", flexDirection: "column", gap: 10 }}>
      <div className="nous-skeleton" style={{ height: 28, width: "48%" }} />
      <div className="nous-skeleton" style={{ height: 260, width: "100%" }} />
    </div>
  );
}
import {
  loadUiDensity,
  saveUiDensity,
  UI_DENSITY_STORAGE_KEY,
  type UiDensityPreference,
} from "../hooks/useThemeAndViewport.js";

export type SettingsSectionId = "appearance" | "hub" | "channels" | "nodes" | "invariants" | "advanced";
export { loadUiDensity, saveUiDensity, UI_DENSITY_STORAGE_KEY, type UiDensityPreference };

export const MOBILE_PAIRING_POLL_INTERVAL_MS = 2_000;

/**
 * Pure section-scoped lazy-fetch policy for SettingsView:
 * - `"hub"` fetches paired mobile client devices only
 * - `"advanced"` fetches Hub lifecycle hooks & E2EE relay state only
 * - `"appearance"`, `"nodes"`, `"invariants"` trigger 0 unnecessary Settings API fetches
 */
export function shouldFetchSettingsSectionData(section: SettingsSectionId): {
  fetchClientDevices: boolean;
  fetchHooksAndRelay: boolean;
} {
  return {
    fetchClientDevices: section === "hub",
    fetchHooksAndRelay: section === "advanced",
  };
}

/**
 * Detects a newly paired active mobile device compared against the baseline device IDs
 * captured when the current QR pairing ticket was issued.
 */
export function detectNewlyPairedDevice(
  baselineDeviceIds: ReadonlySet<string>,
  nextDevices: readonly ClientDeviceRecord[],
): ClientDeviceRecord | null {
  for (const dev of nextDevices) {
    if (dev.status === "active" && !baselineDeviceIds.has(dev.deviceId)) {
      return dev;
    }
  }
  return null;
}

const SPOTLIGHT_SHORTCUT_PRESETS: readonly string[] = [
  "CmdOrCtrl+Shift+Space",
  "Alt+Space",
];

/**
 * Formats a DOM keyboard event into a canonical Tauri global shortcut accelerator string
 * (e.g. `"CmdOrCtrl+Shift+Space"`, `"Alt+K"`), returning `null` if no modifier or valid key is pressed.
 */
export function formatKeyboardEventToShortcutSpec(e: {
  key: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}): string | null {
  const mods: string[] = [];
  if (e.metaKey || e.ctrlKey) mods.push("CmdOrCtrl");
  if (e.altKey) mods.push("Alt");
  if (e.shiftKey) mods.push("Shift");
  if (mods.length === 0) return null;

  const rawKey = e.key;
  if (
    rawKey === "Control" ||
    rawKey === "Meta" ||
    rawKey === "Alt" ||
    rawKey === "Shift" ||
    rawKey === "Dead" ||
    rawKey === "Process"
  ) {
    return null;
  }

  let mainKey: string | null = null;
  if (e.code === "Space" || rawKey === " ") {
    mainKey = "Space";
  } else if (e.code && /^Key([A-Z])$/.test(e.code)) {
    mainKey = e.code.slice(3);
  } else if (e.code && /^Digit([0-9])$/.test(e.code)) {
    mainKey = e.code.slice(5);
  } else if (/^[a-zA-Z]$/.test(rawKey)) {
    mainKey = rawKey.toUpperCase();
  } else if (/^[0-9]$/.test(rawKey)) {
    mainKey = rawKey;
  } else if (/^F([1-9]|1[0-9]|2[0-4])$/i.test(rawKey)) {
    mainKey = rawKey.toUpperCase();
  }

  if (!mainKey) return null;
  return `${mods.join("+")}+${mainKey}`;
}

export function formatGlobalShortcutLabel(spec: string | null, mac = isMacOS()): string {
  if (!spec) return "已禁用";
  if (!mac) return spec.replace(/CmdOrCtrl/g, "Ctrl");
  return spec
    .replace(/CmdOrCtrl/g, "⌘")
    .replace(/Shift/g, "⇧")
    .replace(/Alt/g, "⌥")
    .replace(/Ctrl/g, "⌃")
    .replace(/\+/g, "");
}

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
  bots?: BotSummary[];
  onRefreshNodes?: () => void;
  onChangeThemePreference: (pref: ThemePreference) => void;
  onUpdateHubUrl?: (url: string) => void | boolean | Promise<void | boolean>;
  onConnectLocalProfile: (profile: LocalProfileSummary) => Promise<void>;
  onConnectSavedHub: (bookmark: SavedHubBookmark) => Promise<void>;
  onSaveHubBookmark: (name: string, hubUrl: string) => void;
  onRemoveHubBookmark: (idOrUrl: string) => void;
  onDisconnect: () => Promise<void>;
  onCheckUpdates: () => void;
  onOpenSession?: (sessionId: string) => void;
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

export const SETTINGS_NAV_SECTIONS: ReadonlyArray<{
  id: SettingsSectionId;
  label: string;
  icon: typeof Palette;
}> = [
  { id: "appearance", label: "外观与交互", icon: Palette },
  { id: "hub", label: "Hub 与连接", icon: Server },
  { id: "channels", label: "通道桥接 (IM Channels)", icon: Radio },
  { id: "nodes", label: "节点与桌面权限", icon: SlidersHorizontal },
  { id: "invariants", label: "全局硬约束 (INVARIANTS.md)", icon: Shield },
  { id: "advanced", label: "高级与开发者", icon: Wrench },
];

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
  const [uiDensity, setUiDensity] = useState<UiDensityPreference>(() => loadUiDensity());
  const [uiZoomFactor, setUiZoomFactor] = useState<number>(() => loadUiZoomFactor());
  const [diagnosticsBusy, setDiagnosticsBusy] = useState(false);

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

  // Desktop Global Spotlight HUD Shortcut state
  const [globalShortcutStatus, setGlobalShortcutStatus] = useState<GlobalShortcutStatus>({
    shortcut: null,
    active: false,
    error: null,
  });
  const [globalShortcutBusy, setGlobalShortcutBusy] = useState(false);
  const [recordingGlobalShortcut, setRecordingGlobalShortcut] = useState(false);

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

  // Account-safe Provider Plan Quota policy state (default OFF)
  const [claudeOAuthManualCheckEnabled, setClaudeOAuthManualCheckEnabled] = useState(false);
  const [quotaPolicyLoading, setQuotaPolicyLoading] = useState(false);
  const [quotaPolicySaving, setQuotaPolicySaving] = useState(false);

  // Wave 3B: Layer 4 Hard Isolation — Optional Self-Hosted E2EE Relay state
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
  const pairingBaselineDeviceIdsRef = useRef<Set<string>>(new Set());
  const clientDevicesRef = useRef<ClientDeviceRecord[]>(clientDevices);
  clientDevicesRef.current = clientDevices;

  // Cross-Hub isolation & per-section AbortController + monotonic sequence fencing
  const hubUrlRef = useRef(hubUrl);
  hubUrlRef.current = hubUrl;
  const prevHubUrlRef = useRef(hubUrl);
  const hooksCtrlRef = useRef<AbortController | null>(null);
  const hooksSeqRef = useRef(0);
  const relayCtrlRef = useRef<AbortController | null>(null);
  const relaySeqRef = useRef(0);
  const devicesCtrlRef = useRef<AbortController | null>(null);
  const devicesSeqRef = useRef(0);
  const quotaPolicyCtrlRef = useRef<AbortController | null>(null);
  const quotaPolicySeqRef = useRef(0);
  const pairingTicketSeqRef = useRef(0);

  useEffect(() => {
    setUrlDraft(hubUrl);
  }, [hubUrl]);

  // Immediately wipe all Hub-scoped state & abort in-flight requests when switching Hub URLs
  // (prevents Layer-4 E2EE relay leaks and cross-Hub mobile pairing QR / baseline toast bugs).
  useEffect(() => {
    if (prevHubUrlRef.current === hubUrl) return;
    prevHubUrlRef.current = hubUrl;

    hooksCtrlRef.current?.abort();
    hooksCtrlRef.current = null;
    hooksSeqRef.current += 1;

    relayCtrlRef.current?.abort();
    relayCtrlRef.current = null;
    relaySeqRef.current += 1;

    devicesCtrlRef.current?.abort();
    devicesCtrlRef.current = null;
    devicesSeqRef.current += 1;

    quotaPolicyCtrlRef.current?.abort();
    quotaPolicyCtrlRef.current = null;
    quotaPolicySeqRef.current += 1;

    pairingTicketSeqRef.current += 1;

    setPairingTicket(null);
    setPairingSecondsLeft(0);
    setPairingUriCopied(false);
    setPairingTicketBusy(false);
    pairingBaselineDeviceIdsRef.current = new Set();

    setClientDevices([]);
    setDevicesLoading(false);
    setDeviceRevokingId(null);

    setHooksList([]);
    setHookRuns([]);
    setHooksLoading(false);

    setRelayStatus(null);
    setRelayPeers([]);
    setRelayLoading(false);
    setRelayRevokingId(null);
    setShowPairPeerForm(false);
    setPairLabelDraft("");
    setPairKeyDraft("");

    setClaudeOAuthManualCheckEnabled(false);
    setQuotaPolicyLoading(false);
    setQuotaPolicySaving(false);
  }, [hubUrl]);

  // Abort any in-flight manual or section fetches on unmount
  useEffect(() => {
    return () => {
      hooksCtrlRef.current?.abort();
      relayCtrlRef.current?.abort();
      devicesCtrlRef.current?.abort();
      quotaPolicyCtrlRef.current?.abort();
    };
  }, []);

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
    void getDesktopGlobalShortcut()
      .then((status) => {
        if (!cancelled && status) {
          setGlobalShortcutStatus(status);
        }
      })
      .catch(() => undefined);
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

  async function refreshHooksAndAudit(externalSignal?: AbortSignal) {
    const targetHubUrl = hubUrl;
    if (!targetHubUrl) return;
    hooksCtrlRef.current?.abort();
    const ctrl = new AbortController();
    hooksCtrlRef.current = ctrl;
    const onExternalAbort = () => ctrl.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        ctrl.abort();
        return;
      }
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const seq = ++hooksSeqRef.current;
    setHooksLoading(true);
    try {
      const [hooksRes, runsRes] = await Promise.all([
        fetchHubHooks(targetHubUrl, ctrl.signal),
        fetchHubHookRuns(targetHubUrl, { limit: 50, signal: ctrl.signal }),
      ]);
      if (ctrl.signal.aborted || seq !== hooksSeqRef.current || hubUrlRef.current !== targetHubUrl) {
        return;
      }
      setHooksList(hooksRes.hooks ?? []);
      setHookRuns(runsRes.runs ?? []);
    } catch {
      // Ignore transient fetch errors during hub switch
    } finally {
      externalSignal?.removeEventListener("abort", onExternalAbort);
      if (!ctrl.signal.aborted && seq === hooksSeqRef.current && hubUrlRef.current === targetHubUrl) {
        setHooksLoading(false);
      }
    }
  }

  async function refreshRelayState(externalSignal?: AbortSignal) {
    const targetHubUrl = hubUrl;
    if (!targetHubUrl) return;
    relayCtrlRef.current?.abort();
    const ctrl = new AbortController();
    relayCtrlRef.current = ctrl;
    const onExternalAbort = () => ctrl.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        ctrl.abort();
        return;
      }
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const seq = ++relaySeqRef.current;
    setRelayLoading(true);
    try {
      const status = await fetchRelayStatus(targetHubUrl, ctrl.signal);
      if (ctrl.signal.aborted || seq !== relaySeqRef.current || hubUrlRef.current !== targetHubUrl) {
        return;
      }
      setRelayStatus(status);
      if (status.allowed === true) {
        const peersRes = await fetchRelayPeers(targetHubUrl, ctrl.signal);
        if (!ctrl.signal.aborted && seq === relaySeqRef.current && hubUrlRef.current === targetHubUrl) {
          setRelayPeers(peersRes.peers ?? []);
        }
      } else {
        setRelayPeers([]);
      }
    } catch {
      if (!ctrl.signal.aborted && seq === relaySeqRef.current && hubUrlRef.current === targetHubUrl) {
        setRelayStatus(null);
        setRelayPeers([]);
      }
    } finally {
      externalSignal?.removeEventListener("abort", onExternalAbort);
      if (!ctrl.signal.aborted && seq === relaySeqRef.current && hubUrlRef.current === targetHubUrl) {
        setRelayLoading(false);
      }
    }
  }

  async function refreshClientDevices(externalSignal?: AbortSignal) {
    const targetHubUrl = hubUrl;
    if (!targetHubUrl) return;
    devicesCtrlRef.current?.abort();
    const ctrl = new AbortController();
    devicesCtrlRef.current = ctrl;
    const onExternalAbort = () => ctrl.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        ctrl.abort();
        return;
      }
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const seq = ++devicesSeqRef.current;
    setDevicesLoading(true);
    try {
      const res = await fetchClientDevices(targetHubUrl, ctrl.signal);
      if (!ctrl.signal.aborted && seq === devicesSeqRef.current && hubUrlRef.current === targetHubUrl) {
        setClientDevices(res.devices ?? []);
      }
    } catch {
      // Ignore transient fetch errors during hub switch
    } finally {
      externalSignal?.removeEventListener("abort", onExternalAbort);
      if (!ctrl.signal.aborted && seq === devicesSeqRef.current && hubUrlRef.current === targetHubUrl) {
        setDevicesLoading(false);
      }
    }
  }

  useEffect(() => {
    const targetHubUrl = hubUrl;
    if (!targetHubUrl) return;
    const policy = shouldFetchSettingsSectionData(activeSection);
    if (!policy.fetchClientDevices && !policy.fetchHooksAndRelay) {
      return;
    }
    const ctrl = new AbortController();
    if (policy.fetchClientDevices) {
      void refreshClientDevices(ctrl.signal);
    }
    if (policy.fetchHooksAndRelay) {
      void refreshHooksAndAudit(ctrl.signal);
      void refreshRelayState(ctrl.signal);
      quotaPolicyCtrlRef.current?.abort();
      const quotaCtrl = new AbortController();
      quotaPolicyCtrlRef.current = quotaCtrl;
      const quotaSeq = ++quotaPolicySeqRef.current;
      ctrl.signal.addEventListener("abort", () => quotaCtrl.abort(), { once: true });
      setQuotaPolicyLoading(true);
      void fetchProviderQuotaPolicy(targetHubUrl, quotaCtrl.signal)
        .then((res) => {
          if (
            !quotaCtrl.signal.aborted &&
            quotaSeq === quotaPolicySeqRef.current &&
            hubUrlRef.current === targetHubUrl
          ) {
            setClaudeOAuthManualCheckEnabled(Boolean(res.policy.claudeOAuthManualCheckEnabled));
          }
        })
        .catch(() => {
          // Non-blocking fallback
        })
        .finally(() => {
          if (
            !quotaCtrl.signal.aborted &&
            quotaSeq === quotaPolicySeqRef.current &&
            hubUrlRef.current === targetHubUrl
          ) {
            setQuotaPolicyLoading(false);
          }
        });
    }
    return () => {
      ctrl.abort();
    };
  }, [hubUrl, activeSection]);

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

  // Poll paired devices every 2s while an unexpired pairing QR is visible; auto-close on match!
  useEffect(() => {
    const targetHubUrl = hubUrl;
    if (!targetHubUrl || !pairingTicket || pairingSecondsLeft <= 0 || activeSection !== "hub") {
      return;
    }
    let cancelled = false;
    let activeCtrl: AbortController | null = null;
    const poll = async () => {
      if (cancelled || Date.now() >= pairingTicket.expiresAt || hubUrlRef.current !== targetHubUrl) return;
      activeCtrl?.abort();
      const ctrl = new AbortController();
      activeCtrl = ctrl;
      try {
        const res = await fetchClientDevices(targetHubUrl, ctrl.signal);
        if (cancelled || ctrl.signal.aborted || hubUrlRef.current !== targetHubUrl) return;
        const nextList = res.devices ?? [];
        setClientDevices(nextList);
        const newlyPaired = detectNewlyPairedDevice(pairingBaselineDeviceIdsRef.current, nextList);
        if (newlyPaired) {
          setPairingTicket(null);
          toast.success(`移动端设备「${newlyPaired.label}」配对成功`);
        }
      } catch {
        // Ignore transient polling errors
      }
    };
    const timer = window.setInterval(() => {
      void poll();
    }, MOBILE_PAIRING_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      activeCtrl?.abort();
    };
  }, [hubUrl, pairingTicket, pairingSecondsLeft > 0, activeSection]);

  async function handleGeneratePairingTicket() {
    const targetHubUrl = hubUrl;
    if (!targetHubUrl) return;
    const seq = ++pairingTicketSeqRef.current;
    setPairingTicketBusy(true);
    setPairingUriCopied(false);
    try {
      const baseline = new Set(
        clientDevicesRef.current.filter((d) => d.status === "active").map((d) => d.deviceId),
      );
      const ticketRes = await createDevicePairingTicket(targetHubUrl, {
        ttlSec: 60,
      });
      if (seq !== pairingTicketSeqRef.current || hubUrlRef.current !== targetHubUrl) return;
      pairingBaselineDeviceIdsRef.current = baseline;
      setPairingTicket(ticketRes);
    } catch (err) {
      if (seq !== pairingTicketSeqRef.current || hubUrlRef.current !== targetHubUrl) return;
      toast.error(err instanceof Error ? err.message : "生成移动端配对二维码失败");
    } finally {
      if (seq === pairingTicketSeqRef.current && hubUrlRef.current === targetHubUrl) {
        setPairingTicketBusy(false);
      }
    }
  }

  async function handleCopyPairingUri(uri: string) {
    const ok = await copyTextToClipboard(uri);
    if (ok) {
      setPairingUriCopied(true);
      toast.success("已复制配对 URI");
      window.setTimeout(() => setPairingUriCopied(false), 2000);
    } else {
      toast.error("复制配对 URI 失败，请手动选中复制");
    }
  }

  async function handleRevokeClientDevice(device: ClientDeviceRecord) {
    const targetHubUrl = hubUrl;
    const ok = await confirm({
      title: `吊销移动端设备「${device.label}」？`,
      description:
        "吊销后将立即断开该设备的 /ws/ui 实时会话与 E2EE 中继隧道，并停用推送通知。",
      detail: `${device.deviceId} · ${device.platform} · ${device.fingerprint}`,
      confirmLabel: "确认吊销设备",
      variant: "danger",
    });
    if (!ok || hubUrlRef.current !== targetHubUrl) return;
    setDeviceRevokingId(device.deviceId);
    try {
      await revokeClientDevice(targetHubUrl, device.deviceId);
      if (hubUrlRef.current !== targetHubUrl) return;
      toast.success(`已吊销设备「${device.label}」`);
      await Promise.all([refreshClientDevices(), refreshRelayState()]);
    } catch (err) {
      if (hubUrlRef.current !== targetHubUrl) return;
      toast.error(err instanceof Error ? err.message : "吊销移动端设备失败");
    } finally {
      if (hubUrlRef.current === targetHubUrl) {
        setDeviceRevokingId(null);
      }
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
        webBundleSource: bundleStatus?.source ?? "builtin",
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

  async function handlePairRelayPeer(e: React.FormEvent) {
    e.preventDefault();
    const targetHubUrl = hubUrl;
    const label = pairLabelDraft.trim();
    const publicKeyPem = pairKeyDraft.trim();
    if (!label || !publicKeyPem) {
      toast.error("请输入设备名称和 Ed25519 公钥 PEM");
      return;
    }
    setPairingPeer(true);
    try {
      const res = await pairRelayPeer(targetHubUrl, { label, publicKeyPem });
      if (hubUrlRef.current !== targetHubUrl) return;
      toast.success(`已配对远端设备 "${res.peer.label}" (${res.fingerprint.slice(0, 12)}…)`);
      setPairLabelDraft("");
      setPairKeyDraft("");
      setShowPairPeerForm(false);
      await refreshRelayState();
    } catch (err) {
      if (hubUrlRef.current !== targetHubUrl) return;
      toast.error(err instanceof Error ? err.message : "配对远端设备失败");
    } finally {
      if (hubUrlRef.current === targetHubUrl) {
        setPairingPeer(false);
      }
    }
  }

  async function handleRevokeRelayPeer(peer: RelayPeerRecord) {
    const targetHubUrl = hubUrl;
    const ok = await confirm({
      title: `吊销远端设备「${peer.label}」？`,
      description: "吊销后将立即断开其加密隧道并拒绝后续重连。",
      detail: `${peer.peerId} · ${peer.fingerprint}`,
      confirmLabel: "确认吊销 (Revoke)",
      variant: "danger",
    });
    if (!ok || hubUrlRef.current !== targetHubUrl) return;
    setRelayRevokingId(peer.peerId);
    try {
      await revokeRelayPeer(targetHubUrl, peer.peerId);
      if (hubUrlRef.current !== targetHubUrl) return;
      toast.success(`已吊销设备 "${peer.label}"`);
      await refreshRelayState();
    } catch (err) {
      if (hubUrlRef.current !== targetHubUrl) return;
      toast.error(err instanceof Error ? err.message : "吊销设备失败");
    } finally {
      if (hubUrlRef.current === targetHubUrl) {
        setRelayRevokingId(null);
      }
    }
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

  async function handleApplyGlobalShortcut(nextShortcut: string | null) {
    setRecordingGlobalShortcut(false);
    if (!isDesktop) {
      setGlobalShortcutStatus({
        shortcut: nextShortcut,
        active: false,
        error: null,
      });
      toast.info("全局系统级快捷键仅在 Nous 桌面端生效，可点击下方按钮预览 Spotlight HUD");
      return;
    }
    setGlobalShortcutBusy(true);
    try {
      const res = await setDesktopGlobalShortcut(nextShortcut);
      if (res) {
        setGlobalShortcutStatus(res);
        if (res.error) {
          toast.error(res.error);
        } else if (res.shortcut) {
          toast.success(`已启用全局快捷键 ${formatGlobalShortcutLabel(res.shortcut)}`);
        } else {
          toast.success("已禁用全局 Spotlight 快捷键");
        }
      }
    } finally {
      setGlobalShortcutBusy(false);
    }
  }

  useEffect(() => {
    if (!recordingGlobalShortcut) return;
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        setRecordingGlobalShortcut(false);
        return;
      }
      const spec = formatKeyboardEventToShortcutSpec(e);
      if (spec) {
        void handleApplyGlobalShortcut(spec);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [recordingGlobalShortcut, isDesktop]);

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

        {/* Section 1: 外观与交互 (Default First Screen!) */}
        {activeSection === "appearance" && (
          <div className="v2-settings-content" data-testid="settings-section-appearance">
            <div className="v2-settings-stack">
              <div>
                <h2 style={{ margin: 0, fontSize: 16, fontWeight: 650 }}>外观与交互</h2>
                <p style={{ margin: "4px 0 0", fontSize: 12.5, color: "var(--text-muted)" }}>
                  自定义主题外观、对话发送快捷键与信息密度偏好。
                </p>
              </div>

              <section className="v2-settings-card">
                {/* Theme Selector */}
                <div className="v2-settings-row">
                  <div>
                    <div className="v2-settings-row-title">界面外观主题</div>
                    <div className="v2-settings-row-desc">
                      支持浅色、深色或自动跟随操作系统外观（当前生效：{resolvedTheme === "dark" ? "深色" : "浅色"}）。
                    </div>
                  </div>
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

                {/* Composer Send Shortcut Preference */}
                <div className="v2-settings-row" data-testid="settings-send-shortcut-row">
                  <div style={{ flex: "1 1 240px" }}>
                    <div className="v2-settings-row-title" style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <Keyboard size={14} color="var(--accent-primary)" />
                      <span>对话发送快捷键</span>
                    </div>
                    <div className="v2-settings-row-desc">
                      切换输入框发送与换行手势，实时同步至对话输入栏（已内置中文输入法选词保护）。
                    </div>
                  </div>
                  <div className="nous-segmented" role="radiogroup" aria-label="对话发送快捷键">
                    <button
                      type="button"
                      role="radio"
                      data-testid="settings-shortcut-enter"
                      aria-checked={sendShortcut === "enter"}
                      className="nous-segmented-item"
                      data-active={sendShortcut === "enter"}
                      onClick={() => handleChangeSendShortcut("enter")}
                    >
                      {shortcutLabels.enterOptionLabel}
                    </button>
                    <button
                      type="button"
                      role="radio"
                      data-testid="settings-shortcut-mod-enter"
                      aria-checked={sendShortcut === "mod_enter"}
                      className="nous-segmented-item"
                      data-active={sendShortcut === "mod_enter"}
                      onClick={() => handleChangeSendShortcut("mod_enter")}
                    >
                      {shortcutLabels.modEnterOptionLabel}
                    </button>
                  </div>
                </div>

                {/* UI Density Preference */}
                <div className="v2-settings-row" data-testid="settings-density-row">
                  <div>
                    <div className="v2-settings-row-title">界面信息密度</div>
                    <div className="v2-settings-row-desc">
                      选择适合当前屏幕尺寸的卡片留白与列表间距。
                    </div>
                  </div>
                  <div className="nous-segmented" role="radiogroup" aria-label="界面信息密度">
                    <button
                      type="button"
                      role="radio"
                      data-testid="settings-density-comfortable"
                      aria-checked={uiDensity === "comfortable"}
                      className="nous-segmented-item"
                      data-active={uiDensity === "comfortable"}
                      onClick={() => handleChangeUiDensity("comfortable")}
                    >
                      舒适
                    </button>
                    <button
                      type="button"
                      role="radio"
                      data-testid="settings-density-compact"
                      aria-checked={uiDensity === "compact"}
                      className="nous-segmented-item"
                      data-active={uiDensity === "compact"}
                      onClick={() => handleChangeUiDensity("compact")}
                    >
                      紧凑
                    </button>
                  </div>
                </div>

                {/* UI Zoom Control (0.75..=1.75, Cmd/Ctrl + = / - / 0) */}
                <div className="v2-settings-row" data-testid="settings-zoom-row">
                  <div>
                    <div className="v2-settings-row-title" style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <ZoomIn size={14} color="var(--accent-primary)" />
                      <span>界面缩放比例</span>
                    </div>
                    <div className="v2-settings-row-desc">
                      支持 75% – 175% 缩放（快捷键 <code className="mono">{runningOnMac ? "⌘" : "Ctrl"}+=</code> / <code className="mono">-</code> / <code className="mono">0</code>），自动持久化保存。
                    </div>
                  </div>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <button
                      type="button"
                      data-testid="settings-zoom-out-btn"
                      className="ui-btn ui-btn-xs"
                      aria-label="缩小界面"
                      disabled={uiZoomFactor <= UI_ZOOM_MIN + 0.001}
                      onClick={() => void handleChangeUiZoom(stepUiZoomFactor(uiZoomFactor, -UI_ZOOM_STEP))}
                    >
                      <Minus size={12} />
                    </button>
                    <span
                      data-testid="settings-zoom-value"
                      className="ui-badge mono"
                      style={{ minWidth: 52, justifyContent: "center" }}
                    >
                      {Math.round(uiZoomFactor * 100)}%
                    </span>
                    <button
                      type="button"
                      data-testid="settings-zoom-in-btn"
                      className="ui-btn ui-btn-xs"
                      aria-label="放大界面"
                      disabled={uiZoomFactor >= UI_ZOOM_MAX - 0.001}
                      onClick={() => void handleChangeUiZoom(stepUiZoomFactor(uiZoomFactor, UI_ZOOM_STEP))}
                    >
                      <Plus size={12} />
                    </button>
                    <button
                      type="button"
                      data-testid="settings-zoom-reset-btn"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      disabled={Math.abs(uiZoomFactor - UI_ZOOM_DEFAULT) < 0.001}
                      onClick={() => void handleChangeUiZoom(UI_ZOOM_DEFAULT)}
                    >
                      <RotateCcw size={11} />
                      <span>重置</span>
                    </button>
                  </div>
                </div>

                {/* Desktop Autostart */}
                {isDesktop && (
                  <div className="v2-settings-row">
                    <div>
                      <div className="v2-settings-row-title" style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <Power size={14} color="var(--accent-primary)" />
                        <span>开机自动启动 Nous 桌面端</span>
                      </div>
                      <div className="v2-settings-row-desc">
                        登录操作系统后在后台静默就绪，随时接收 L2 审批通知与快速唤出。
                      </div>
                    </div>
                    <div style={{ display: "inline-flex", alignItems: "center", gap: 9 }}>
                      <span style={{ fontSize: 12, color: "var(--text-muted)", minWidth: 44, textAlign: "right" }}>
                        {autostart === null ? "检测中..." : autostart ? "已开启" : "已关闭"}
                      </span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={Boolean(autostart)}
                        aria-label="开机自动启动 Nous 桌面端"
                        className="v2-settings-toggle"
                        disabled={autostart === null || autostartBusy}
                        onClick={() => void handleToggleAutostart()}
                      >
                        <span aria-hidden="true" className="v2-settings-toggle-knob" />
                      </button>
                    </div>
                  </div>
                )}
              </section>

              {/* Global Spotlight Quick-Dispatch HUD Card */}
              <section className="v2-settings-card" data-testid="settings-spotlight-card">
                <div className="v2-settings-row">
                  <div style={{ flex: "1 1 260px" }}>
                    <div
                      className="v2-settings-row-title"
                      style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}
                    >
                      <Sparkles size={14} color="var(--accent-primary)" />
                      <span>全局快捷派单 (Spotlight HUD)</span>
                      <span
                        data-testid="settings-spotlight-status-badge"
                        className={`ui-badge ${
                          globalShortcutStatus.error
                            ? "ui-badge-danger"
                            : globalShortcutStatus.active
                              ? "ui-badge-ok"
                              : ""
                        }`}
                        style={{ fontSize: 11 }}
                      >
                        {globalShortcutStatus.error
                          ? "快捷键冲突"
                          : globalShortcutStatus.active && globalShortcutStatus.shortcut
                            ? `已激活 · ${formatGlobalShortcutLabel(globalShortcutStatus.shortcut)}`
                            : globalShortcutStatus.shortcut
                              ? formatGlobalShortcutLabel(globalShortcutStatus.shortcut)
                              : "未启用"}
                      </span>
                    </div>
                    <div className="v2-settings-row-desc">
                      在任意桌面应用中一键唤出悬浮输入栏，支持 @bot 极速派单、/template 模板与 Soft L2 一键放行（高危 Hard L2 仍需主窗口审查）。
                    </div>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <button
                      type="button"
                      data-testid="settings-spotlight-preview-btn"
                      className="ui-btn ui-btn-ghost ui-btn-sm"
                      onClick={() => void handlePreviewSpotlightHud()}
                    >
                      <Sparkles size={13} />
                      <span>{isDesktop ? "唤出测试" : "预览 Spotlight HUD"}</span>
                    </button>
                  </div>
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <div className="nous-segmented" role="radiogroup" aria-label="全局 Spotlight 快捷键">
                    {SPOTLIGHT_SHORTCUT_PRESETS.map((preset) => {
                      const selected = globalShortcutStatus.shortcut === preset;
                      return (
                        <button
                          key={preset}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          data-active={selected}
                          data-testid={`settings-spotlight-preset-${preset}`}
                          className="nous-segmented-item"
                          disabled={globalShortcutBusy}
                          onClick={() => void handleApplyGlobalShortcut(preset)}
                        >
                          {formatGlobalShortcutLabel(preset)}
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      role="radio"
                      aria-checked={!globalShortcutStatus.shortcut}
                      data-active={!globalShortcutStatus.shortcut}
                      data-testid="settings-spotlight-disable-btn"
                      className="nous-segmented-item"
                      disabled={globalShortcutBusy}
                      onClick={() => void handleApplyGlobalShortcut(null)}
                    >
                      禁用
                    </button>
                  </div>

                  <button
                    type="button"
                    data-testid="settings-spotlight-record-btn"
                    className={`ui-btn ui-btn-sm ${recordingGlobalShortcut ? "ui-btn-primary" : "ui-btn-ghost"}`}
                    disabled={globalShortcutBusy}
                    onClick={() => setRecordingGlobalShortcut((v) => !v)}
                  >
                    <Keyboard size={13} />
                    <span>{recordingGlobalShortcut ? "请按下组合键… (Esc 取消)" : "录制自定义快捷键"}</span>
                  </button>
                </div>

                {globalShortcutStatus.error && (
                  <div
                    data-testid="settings-spotlight-conflict"
                    role="alert"
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 8,
                      padding: "8px 12px",
                      borderRadius: "var(--radius-sm)",
                      border: "1px solid var(--status-danger)",
                      background: "var(--status-danger-bg)",
                      color: "var(--status-danger)",
                      fontSize: 12.5,
                    }}
                  >
                    <AlertTriangle size={14} style={{ flexShrink: 0 }} />
                    <span>{globalShortcutStatus.error}</span>
                  </div>
                )}

                {!isDesktop && (
                  <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                    当前为浏览器模式；系统级全局热键仅在 Nous 桌面客户端生效，你仍可点击「预览 Spotlight HUD」直接体验界面。
                  </div>
                )}
              </section>

              {/* Link Opening Policy & Per-Node VS Code Remote-SSH Host Aliases */}
              <LinkAndPreviewPrefsCard nodes={nodes} />
            </div>
          </div>
        )}

        {/* Section 2: Hub 与连接 */}
        {activeSection === "hub" && (
          <div className="v2-settings-content" data-testid="settings-section-hub">
            <div className="v2-settings-stack">
              <div>
                <h2 style={{ margin: 0, fontSize: 16, fontWeight: 650 }}>Hub 与连接</h2>
                <p style={{ margin: "4px 0 0", fontSize: 12.5, color: "var(--text-muted)" }}>
                  管理当前连接的 Nous Hub 地址、移动端扫码配对、本机多实例 Profile 与多环境快捷书签。
                </p>
              </div>

              <section className="v2-settings-card">
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 650, fontSize: 14 }}>
                    <Server size={15} color="var(--accent-primary)" />
                    <span>当前 Hub 连接</span>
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

                {isDesktop && localProfiles.length > 0 && (
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", paddingTop: 6, borderTop: "1px solid var(--border-hairline)" }}>
                    <span style={{ fontSize: 12, color: "var(--text-muted)" }}>本机 Profile：</span>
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

                <div style={{ borderTop: "1px solid var(--border-hairline)", paddingTop: 12, display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600, color: "var(--text-secondary)" }}>
                      <Bookmark size={13} />
                      <span>已保存 Hub 书签 ({savedHubs.length})</span>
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
                      className="nous-form-grid-bookmark"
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

              {/* Mobile Devices & QR Pairing (UI v2 Calm Precision card) */}
              <section data-testid="mobile-devices-panel" className="v2-settings-card">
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
                    <span>移动端设备与扫码配对</span>
                    <span className="ui-badge mono">
                      {clientDevices.filter((d) => d.status === "active").length} 台已配对
                    </span>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <button
                      type="button"
                      data-testid="pair-mobile-device-btn"
                      className="ui-btn ui-btn-primary ui-btn-xs"
                      disabled={pairingTicketBusy || !hubUrl}
                      onClick={() => void handleGeneratePairingTicket()}
                    >
                      {pairingTicketBusy ? (
                        <Loader2 size={12} className="animate-spin" />
                      ) : (
                        <QrCode size={12} />
                      )}
                      <span>配对移动端设备</span>
                    </button>
                    <button
                      type="button"
                      data-testid="refresh-mobile-devices-btn"
                      className="ui-btn ui-btn-xs"
                      disabled={devicesLoading || !hubUrl}
                      onClick={() => void refreshClientDevices()}
                    >
                      {devicesLoading ? (
                        <Loader2 size={12} className="animate-spin" />
                      ) : (
                        <RefreshCw size={12} />
                      )}
                      <span>刷新</span>
                    </button>
                  </div>
                </div>

                <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
                  通过 60 秒一次性 Ed25519 二维码凭据配对原生移动端客户端。每台设备拥有独立作用域凭据，支持随时即时吊销。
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
                        background: "var(--bg-subtle)",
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
                          <strong style={{ fontSize: 13 }}>使用 Nous 移动端扫码配对</strong>
                          <span
                            data-testid="mobile-pairing-mode-badge"
                            data-mode={hasRelay ? "relay" : "direct"}
                            className={`ui-badge mono ${hasRelay ? "ui-badge-ok" : ""}`}
                          >
                            {hasRelay ? "直连 + 中继" : "仅局域网直连"}
                          </span>
                          <span
                            data-testid="mobile-pairing-countdown"
                            className="ui-badge mono"
                            style={{
                              color: expired ? "var(--status-danger)" : undefined,
                            }}
                          >
                            {expired ? "已过期" : `有效期剩余 ${pairingSecondsLeft}s`}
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
                            <span>重新生成</span>
                          </button>
                          <button
                            type="button"
                            aria-label="关闭配对二维码"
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
                          <QrCodeSvg value={pairingUri} sizePx={248} />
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
                            <span style={{ color: "var(--text-muted)" }}>实例 / 网络边界：</span>
                            <code className="mono">
                              {pairingTicket.qrPayload.profile} ({pairingTicket.qrPayload.networkBoundary})
                            </code>
                          </div>
                          <div>
                            <span style={{ color: "var(--text-muted)" }}>直连地址：</span>
                            <code className="mono" style={{ wordBreak: "break-all" }}>
                              {pairingTicket.qrPayload.directUrls.join(", ") || hubUrl}
                            </code>
                          </div>
                          <div>
                            <span style={{ color: "var(--text-muted)" }}>中继通道：</span>
                            <code className="mono" style={{ wordBreak: "break-all" }}>
                              {pairingTicket.qrPayload.relay
                                ? pairingTicket.qrPayload.relay.url
                                : "未启用（仅局域网直连）"}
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
                              <span>{pairingUriCopied ? "已复制" : "复制 URI"}</span>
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
                    暂未配对任何移动端设备。点击「配对移动端设备」生成配对二维码。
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
                              data-testid={`mobile-device-status-${dev.deviceId}`}
                              data-status={dev.status}
                              className={`ui-badge mono ${dev.status === "active" ? "ui-badge-ok" : ""}`}
                            >
                              {dev.status === "active" ? "活跃" : "已吊销"}
                            </span>
                            <code className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                              {dev.deviceId}
                            </code>
                          </div>
                          <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                            最近活跃：
                            {dev.lastSeenAt
                              ? new Date(dev.lastSeenAt).toLocaleString()
                              : "从未上线"}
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
                              <Loader2 size={12} className="animate-spin" />
                            ) : (
                              <Trash2 size={12} />
                            )}
                            <span>吊销</span>
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* Hub Maintenance & Live Drain Mode Deck */}
              <HubMaintenancePanel hubUrl={hubUrl} onOpenSession={onOpenSession} />

              {/* Cross-Hub Federation Observability Dashboard */}
              <FederationDashboardPanel
                hubUrl={hubUrl}
                onOpenSession={onOpenSession}
                variant="settings"
              />
            </div>
          </div>
        )}

        {/* Section 2B: 通道桥接 (IM Channels) */}
        {activeSection === "channels" && (
          <div className="v2-settings-content" data-testid="settings-section-channels">
            <div className="v2-settings-stack">
              <div>
                <h2 style={{ margin: 0, fontSize: 16, fontWeight: 650 }}>通道桥接 (IM Channels)</h2>
                <p style={{ margin: "4px 0 0", fontSize: 12.5, color: "var(--text-muted)" }}>
                  管理飞书、Telegram、Webhook 等 IM 通道的实时连接状态、非主人安全策略与外部会话绑定。
                </p>
              </div>
              <ImChannelsConsoleCard
                hubUrl={hubUrl}
                bots={bots}
                onOpenSession={onOpenSession}
              />
            </div>
          </div>
        )}

        {/* Section 3: 节点与桌面权限 (OS-Aware!) */}
        {activeSection === "nodes" && (
          <div className="v2-settings-content" data-testid="settings-section-nodes">
            <div className="v2-settings-stack">
              <div>
                <h2 style={{ margin: 0, fontSize: 16, fontWeight: 650 }}>节点与桌面权限</h2>
                <p style={{ margin: "4px 0 0", fontSize: 12.5, color: "var(--text-muted)" }}>
                  查看跨平台节点连接状态及桌面自动化 (Desktop CUA) 系统授权指引。
                </p>
              </div>

              <section className="v2-settings-card">
                <div className="v2-settings-row">
                  <div>
                    <div className="v2-settings-row-title">已接入执行节点概览</div>
                    <div className="v2-settings-row-desc">
                      当前共有 {nodes.length} 台节点注册，其中 {onlineNodeCount} 台在线。
                    </div>
                  </div>
                  {onRefreshNodes && (
                    <button type="button" className="ui-btn ui-btn-xs" onClick={onRefreshNodes}>
                      <RefreshCw size={12} />
                      <span>刷新节点</span>
                    </button>
                  )}
                </div>

                {/* Redacted Desktop Diagnostics Export (secret-free JSON snapshot) */}
                <div className="v2-settings-row" data-testid="settings-desktop-diagnostics-row">
                  <div>
                    <div className="v2-settings-row-title">桌面诊断快照（已脱敏）</div>
                    <div className="v2-settings-row-desc">
                      一键复制不含任何 Token、密钥或凭据路径的系统版本、热载前端与显示器诊断 JSON，便于排查问题。
                    </div>
                  </div>
                  <button
                    type="button"
                    data-testid="copy-desktop-diagnostics-btn"
                    className="ui-btn ui-btn-xs"
                    disabled={diagnosticsBusy}
                    onClick={() => void handleCopyDesktopDiagnostics()}
                  >
                    {diagnosticsBusy ? <Loader2 size={12} className="animate-spin" /> : <Copy size={12} />}
                    <span>复制桌面诊断快照</span>
                  </button>
                </div>
              </section>

              {/* OS-aware macOS TCC Display: prominent ONLY on macOS; tucked into collapsible section on Linux/Windows/Web */}
              {runningOnMac ? (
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
              ) : macNodes.length > 0 ? (
                <details className="v2-settings-expandable" data-testid="settings-macos-nodes-accordion">
                  <summary className="v2-settings-expandable-summary">
                    <span>查看已接入 macOS 节点的桌面控制权限 ({macNodes.length} 台)</span>
                    <ChevronDown size={14} color="var(--text-muted)" />
                  </summary>
                  <div className="v2-settings-expandable-body">
                    {macNodes.map((macNode) => (
                      <MacOsCuaPermissionPanel
                        key={macNode.id}
                        hubUrl={hubUrl}
                        node={macNode}
                        compact
                        onRefreshNodes={onRefreshNodes}
                      />
                    ))}
                  </div>
                </details>
              ) : (
                <section className="v2-settings-card">
                  <div className="v2-settings-row-title">当前系统无需额外桌面 TCC 授权</div>
                  <div className="v2-settings-row-desc">
                    Linux / Windows 节点无需配置 macOS 辅助功能与屏幕录制权限；接入 macOS 节点后可在此按需展开查看授权状态。
                  </div>
                </section>
              )}
            </div>
          </div>
        )}

        {/* Section 4: 全局硬约束 (INVARIANTS.md) — Full-Height Editor */}
        {activeSection === "invariants" && (
          <div className="v2-settings-content-full" data-testid="settings-section-invariants">
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap", flexShrink: 0 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Shield size={15} color="var(--status-warn)" />
                <strong style={{ fontSize: 13.5 }}>
                  全局硬约束与共享技能（<code className="mono" style={{ fontSize: 12.5 }}>global/INVARIANTS.md</code>）
                </strong>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  规则将注入全体 Bot 系统提示词，保存需勾选二次确认并通过 Secret Guard 与容量校验。
                </span>
                <button
                  type="button"
                  data-testid="settings-templates-btn"
                  className="ui-btn ui-btn-xs"
                  onClick={() => dispatchOpenTemplateManager({ botId: null })}
                >
                  <span>管理提示词模板</span>
                </button>
              </div>
            </div>
            <div style={{ flex: 1, minHeight: 0 }}>
              <Suspense fallback={<KnowledgeEditorSkeleton />}>
                <LazyBotKnowledgeEditor
                  hubUrl={hubUrl}
                  botId={null}
                  theme={resolvedTheme}
                  onDirtyChange={(dirty) => {
                    knowledgeDirtyRef.current = dirty;
                    onKnowledgeDirtyChange?.(dirty);
                  }}
                />
              </Suspense>
            </div>
          </div>
        )}

        {/* Section 5: 高级与开发者 */}
        {activeSection === "advanced" && (
          <div className="v2-settings-content" data-testid="settings-section-advanced">
            <div className="v2-settings-stack">
              <div>
                <h2 style={{ margin: 0, fontSize: 16, fontWeight: 650 }}>高级与开发者</h2>
                <p style={{ margin: "4px 0 0", fontSize: 12.5, color: "var(--text-muted)" }}>
                  Provider 配额账号安全策略、内网更新镜像源、桌面端 Web Bundle 热载与 Hub 生命周期 Hooks 审计。
                </p>
              </div>

              {/* Account-Safe Provider Quota Policy (Claude Opt-In Manual OAuth Check — Default OFF) */}
              <section className="v2-settings-card" data-testid="settings-claude-oauth-quota-card">
                <div className="v2-settings-row">
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div
                      className="v2-settings-row-title"
                      style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}
                    >
                      <Shield size={14} color="var(--accent-primary)" />
                      <span>Claude Manual OAuth Quota Check（手动 OAuth 配额查询）</span>
                      <span
                        className={`ui-badge ${claudeOAuthManualCheckEnabled ? "ui-badge-warn" : "ui-badge-ok"}`}
                        style={{ fontSize: 10 }}
                      >
                        {claudeOAuthManualCheckEnabled ? "已开启 · 仅手动点击触发" : "默认关闭 · 零额外请求"}
                      </span>
                    </div>
                    <div className="v2-settings-row-desc" style={{ marginTop: 4 }}>
                      默认使用<strong>被动会话模式（Passive Session）</strong>：仅从 Claude ACP 会话事件自动采集配额读数，不发起任何额外 HTTP 请求。开启后仅在您手动点击配额面板中的「手动检查」时查询一次（内置 60 秒最小间隔、HTTP 429 指数退避 5m→15m→30m→60m 与 401/403 凭证变更前熔断）；<strong>永不后台轮询，也绝不执行直连 cloudcode-pa 或 wham/usage 抓取</strong>。
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={claudeOAuthManualCheckEnabled}
                    aria-label="Claude Manual OAuth Quota Check"
                    data-testid="settings-claude-oauth-toggle"
                    disabled={quotaPolicyLoading || quotaPolicySaving}
                    className="v2-settings-toggle"
                    data-checked={claudeOAuthManualCheckEnabled ? "true" : "false"}
                    onClick={async () => {
                      const targetHubUrl = hubUrl;
                      const nextValue = !claudeOAuthManualCheckEnabled;
                      const seq = ++quotaPolicySeqRef.current;
                      setQuotaPolicySaving(true);
                      try {
                        const res = await updateProviderQuotaPolicy(targetHubUrl, {
                          claudeOAuthManualCheckEnabled: nextValue,
                        });
                        if (seq !== quotaPolicySeqRef.current || hubUrlRef.current !== targetHubUrl) {
                          return;
                        }
                        setClaudeOAuthManualCheckEnabled(Boolean(res.policy.claudeOAuthManualCheckEnabled));
                        toast.success(
                          nextValue
                            ? "已开启 Claude 手动 OAuth 配额查询（仅手动点击触发，永不后台轮询）"
                            : "已关闭 Claude 手动 OAuth 配额查询，恢复纯被动会话模式",
                        );
                      } catch (err) {
                        if (seq !== quotaPolicySeqRef.current || hubUrlRef.current !== targetHubUrl) {
                          return;
                        }
                        toast.error(err instanceof Error ? err.message : "保存配额安全策略失败");
                      } finally {
                        if (seq === quotaPolicySeqRef.current && hubUrlRef.current === targetHubUrl) {
                          setQuotaPolicySaving(false);
                        }
                      }
                    }}
                  >
                    <span aria-hidden="true" className="v2-settings-toggle-knob" />
                  </button>
                </div>
              </section>

              <CustomQuotaProvidersSection hubUrl={hubUrl} nodes={nodes} />

              {/* Intranet / Custom Update Feed Endpoint (`nous.updaterEndpoint`) */}
              <section className="v2-settings-card">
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
                    style={{ flex: 1, minWidth: 240 }}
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
                  <code className="mono">nous.updaterEndpoint</code>。
                </div>
              </section>

              {/* Desktop Web-Bundle Hot-Reload from Hub (desktop-only) */}
              {isDesktop && (
                <section data-testid="web-bundle-hot-reload-card" className="v2-settings-card">
                  <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 650, fontSize: 14, flexWrap: "wrap" }}>
                    <Layers size={15} color="var(--accent-primary)" />
                    <span>前端热载（跟随 Hub 最新界面）</span>
                    {bundleStatus?.source === "hub" && bundleStatus.activeShortId ? (
                      <span className="ui-badge ui-badge-ok mono" title={bundleStatus.activeHubUrl ?? undefined}>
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

                  {bundleStatus?.lastRollbackReason && (
                    <div
                      role="alert"
                      style={{
                        display: "flex",
                        alignItems: "flex-start",
                        gap: 8,
                        padding: "10px 12px",
                        borderRadius: "var(--radius-sm)",
                        background: "var(--status-warn-bg)",
                        border: "1px solid color-mix(in srgb, var(--status-warn) 35%, transparent)",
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

                  <div className="v2-settings-row">
                    <div style={{ flex: 1, minWidth: 220 }}>
                      <div className="v2-settings-row-title">跟随当前 Hub 自动热载最新前端</div>
                      <div className="v2-settings-row-desc">
                        开启后将在启动或切换 Hub 时自动校验 SHA-256 并通过 <code className="mono">nous-app</code> 热切界面（含 10 秒看门狗自动回滚）。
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
                        className="v2-settings-toggle"
                        disabled={bundleFollowBusy || bundleSyncBusy || bundleResetBusy}
                        onClick={() => void handleToggleWebBundleFollow()}
                      >
                        <span aria-hidden="true" className="v2-settings-toggle-knob" />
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
                      {bundleSyncBusy ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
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

              {/* L2 Security Center: Global Active Approval Grants Manager & Live Policy Simulator */}
              <SecurityGovernancePanel hubUrl={hubUrl} bots={bots} />

              {/* Hub Lifecycle Hooks Studio (Create/Edit/Delete + Dry-Run Tester + Filterable Audit Explorer) */}
              <LifecycleHooksStudio
                hubUrl={hubUrl}
                hooks={hooksList}
                runs={hookRuns}
                loading={hooksLoading}
                onRefresh={() => refreshHooksAndAudit()}
                onHooksMutated={() => refreshHooksAndAudit()}
              />

              {/* Layer 4 Hard Isolation: Optional Self-Hosted E2EE Relay (STRICTLY HIDDEN on work / intranet_only Hubs) */}
              {relayStatus?.allowed === true && (
                <section data-testid="e2ee-relay-panel" className="v2-settings-card">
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
                        {relayLoading ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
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
                        <button type="submit" className="ui-btn ui-btn-primary ui-btn-sm" disabled={pairingPeer}>
                          {pairingPeer ? <Loader2 size={13} className="animate-spin" /> : <KeyRound size={13} />}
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
                                <Loader2 size={12} className="animate-spin" />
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
            </div>
          </div>
        )}
        </div>
      </div>
    </div>
  );
}
