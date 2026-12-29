import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { useImeCompositionGuard } from "../lib/ime.js";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Bot,
  Check,
  CheckCircle2,
  ClipboardPaste,
  Copy,
  Eye,
  EyeOff,
  Globe,
  Hand,
  Loader2,
  Lock,
  MonitorPlay,
  PanelLeft,
  Plus,
  RefreshCw,
  RotateCw,
  Send,
  ShieldCheck,
  Square,
  Terminal,
  Type,
  User,
  Wrench,
  X,
  XCircle,
} from "lucide-react";
import {
  cancelBrowserTakeover,
  claimBrowserTakeover,
  closeNodeBrowserTab,
  completeBrowserTakeover,
  createBrowserTakeover,
  fetchBrowserTakeovers,
  fetchNodeBrowserProfiles,
  fetchNodeBrowserTabs,
  focusNodeBrowserTab,
  formatNodeDisplay,
  formatRelativeTime,
  getHubApiToken,
  hubFetch,
  isCrossOriginHub,
  navigateNodeBrowser,
  scaleCanvasPoint,
  syncNodeDoctor,
  toWsUrl,
  upsertNodeBrowserProfileMeta,
  type BotSummary,
  type BrowserProfileSummary,
  type BrowserSsoHealth,
  type BrowserStreamEvent,
  type BrowserStreamMode,
  type BrowserTabInfo,
  type BrowserTakeoverRecord,
  type NodeDoctorSyncResult,
  type NodeSummary,
  type SessionSummary,
} from "../lib/api.js";
import {
  computeCdpModifiers,
  detectLocalBrowserPlatform,
  getBrowserInstallCliCommand,
  getTakeoverStatusMeta,
  mapRemoteKeyboardEvent,
  normalizeBrowserNavigateUrl,
  resolveDefaultStreamModeForTab,
  resolveInboundDeepLinkLeaseOwnership,
  shouldReleaseLeaseOnUnmount,
  type ActiveBrowserLeaseRef,
  type BrowserLeaseOwnership,
  type BrowserOsPlatform,
  type BrowserTakeoverRouteParams,
} from "../lib/browser-takeover-ux.js";
import { macDragRegionProps } from "../lib/platform.js";
import "../styles/views-v2.css";
import { readDesktopClipboardText } from "../lib/tauri-bridge.js";
import { useConfirm } from "../components/ConfirmDialog.js";

export interface BrowserTakeoverViewProps {
  hubUrl: string;
  nodes: NodeSummary[];
  bots?: BotSummary[];
  sessions?: SessionSummary[];
  pendingTakeovers?: BrowserTakeoverRecord[];
  routeParams?: BrowserTakeoverRouteParams;
  takeoverEventTick?: number;
  /** True only on macOS Overlay titlebar; Windows/Linux never attach in-page drag regions. */
  isMacOverlay?: boolean;
  /** Optional left clearance (px) for macOS Overlay traffic lights when sidebar is collapsed. */
  topBarLeftInset?: number;
  onUpdateRoute?: (params: BrowserTakeoverRouteParams) => void;
  onOpenSession?: (sessionId: string) => void;
  onRefreshInbox?: () => void;
  onRefreshNodes?: () => void;
  onRefreshSessions?: () => void;
}

function isBrowserReadyNode(node: NodeSummary | null | undefined): boolean {
  return Boolean(node && node.status === "online" && node.capabilities?.agentBrowser);
}

function normalizeRemotePlatform(raw: string | undefined): BrowserOsPlatform {
  if (raw === "darwin") return "darwin";
  if (raw === "win32") return "win32";
  return "linux";
}

function releaseLeaseKeepalive(active: ActiveBrowserLeaseRef): void {
  if (!shouldReleaseLeaseOnUnmount(active.ownership)) return;
  const token = getHubApiToken();
  const headers: Record<string, string> = {};
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }
  const base = active.hubUrl.replace(/\/$/, "");
  void fetch(
    `${base}/api/v1/nodes/${encodeURIComponent(active.nodeId)}/browser/lease/${encodeURIComponent(active.leaseId)}`,
    {
      method: "DELETE",
      keepalive: true,
      credentials: "include",
      headers,
    },
  ).catch(() => undefined);
}

function isSafeHttpUrl(raw: string | null | undefined): raw is string {
  if (!raw) return false;
  return /^https?:\/\//i.test(raw.trim());
}

function formatTabTitle(tab: BrowserTabInfo): string {
  if (tab.title && tab.title.trim()) return tab.title.trim();
  if (tab.url && tab.url !== "about:blank") {
    try {
      const parsed = new URL(tab.url);
      return parsed.hostname || tab.url;
    } catch {
      return tab.url;
    }
  }
  return tab.label || tab.tabId || "新标签页";
}

function unwrapSsoHealthResult(raw: unknown): BrowserSsoHealth | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const candidate =
    obj.health && typeof obj.health === "object"
      ? (obj.health as Record<string, unknown>)
      : obj;
  if (
    typeof candidate.status === "string" &&
    (candidate.status === "healthy" ||
      candidate.status === "expired" ||
      candidate.status === "error")
  ) {
    return {
      profileId: typeof candidate.profileId === "string" ? candidate.profileId : "",
      status: candidate.status,
      ...(typeof candidate.currentUrl === "string" ? { currentUrl: candidate.currentUrl } : {}),
      checkedAt: typeof candidate.checkedAt === "number" ? candidate.checkedAt : Date.now(),
      ...(typeof candidate.detail === "string" ? { detail: candidate.detail } : {}),
    };
  }
  return null;
}

export function BrowserTakeoverView({
  hubUrl,
  nodes,
  bots = [],
  sessions = [],
  pendingTakeovers = [],
  routeParams,
  takeoverEventTick = 0,
  isMacOverlay = false,
  topBarLeftInset = 0,
  onUpdateRoute,
  onOpenSession,
  onRefreshInbox,
  onRefreshNodes,
  onRefreshSessions,
}: BrowserTakeoverViewProps) {
  const confirm = useConfirm();
  const dragProps = macDragRegionProps(Boolean(isMacOverlay));
  const localPlatform = useMemo(() => detectLocalBrowserPlatform(), []);

  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const sessionById = useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions]);

  const defaultReadyNode =
    (routeParams?.nodeId ? nodes.find((n) => n.id === routeParams.nodeId) : undefined) ??
    (pendingTakeovers[0]?.nodeId
      ? nodes.find((n) => n.id === pendingTakeovers[0]!.nodeId)
      : undefined) ??
    nodes.find((n) => isBrowserReadyNode(n)) ??
    nodes[0];

  const [nodeId, setNodeId] = useState(routeParams?.nodeId ?? defaultReadyNode?.id ?? "");
  const [profileId, setProfileId] = useState(
    routeParams?.profileId ?? pendingTakeovers[0]?.profileId ?? "work-sso",
  );
  const [leaseId, setLeaseId] = useState<string | null>(routeParams?.leaseId ?? null);
  const [activeTakeoverId, setActiveTakeoverId] = useState<string | null>(
    routeParams?.takeoverId ?? null,
  );
  const [streamMode, setStreamMode] = useState<BrowserStreamMode>(
    routeParams?.mode ?? "interactive",
  );
  const [remotePlatform, setRemotePlatform] = useState<BrowserOsPlatform>(() =>
    normalizeRemotePlatform(defaultReadyNode?.platform),
  );

  // Left rail data & UI
  const [railOpen, setRailOpen] = useState(false);
  const [openTakeovers, setOpenTakeovers] = useState<BrowserTakeoverRecord[]>(pendingTakeovers);
  const [profiles, setProfiles] = useState<BrowserProfileSummary[]>([]);
  const [profilesLoading, setProfilesLoading] = useState(false);
  const [probingProfileId, setProbingProfileId] = useState<string | null>(null);
  const [showCreateProfile, setShowCreateProfile] = useState(false);
  const [newProfileId, setNewProfileId] = useState("");
  const [newCheckUrl, setNewCheckUrl] = useState("");
  const [newInitialUrl, setNewInitialUrl] = useState("");
  const [creatingProfile, setCreatingProfile] = useState(false);

  // Tabs & Navigation
  const [tabs, setTabs] = useState<BrowserTabInfo[]>([]);
  const [tabsBusy, setTabsBusy] = useState(false);
  const [currentUrl, setCurrentUrl] = useState("https://example.com");
  const [urlInput, setUrlInput] = useState("https://example.com");
  const [urlError, setUrlError] = useState<string | null>(null);
  const [navBusy, setNavBusy] = useState(false);

  // Live stream metrics & state
  const [connecting, setConnecting] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [fps, setFps] = useState(0);
  const [latencyMs, setLatencyMs] = useState(0);
  const [resolution, setResolution] = useState<{ w: number; h: number }>({ w: 1280, h: 720 });
  const [pausedBotCount, setPausedBotCount] = useState(0);
  const [interactiveLockedByOther, setInteractiveLockedByOther] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [ssoHealth, setSsoHealth] = useState<BrowserSsoHealth | null>(null);

  // Takeover action state
  const [runSsoProbeOnComplete, setRunSsoProbeOnComplete] = useState(false);
  const [resolvingTakeover, setResolvingTakeover] = useState<"complete" | "cancel" | null>(null);
  const [interruptingBot, setInterruptingBot] = useState(false);

  // Bottom IME/OTP/Password helper bar
  const [pasteText, setPasteText] = useState("");
  const [maskPasteInput, setMaskPasteInput] = useState(false);

  // Hidden IME anchor position inside canvas wrap
  const [imeAnchorPos, setImeAnchorPos] = useState<{ left: number; top: number }>({
    left: 16,
    top: 16,
  });

  // Node unready doctor sync state
  const [syncingDoctor, setSyncingDoctor] = useState(false);
  const [doctorReport, setDoctorReport] = useState<NodeDoctorSyncResult | null>(null);
  const [copiedCli, setCopiedCli] = useState(false);

  // Refs
  const canvasWrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imeInputRef = useRef<HTMLInputElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const activeLeaseRef = useRef<ActiveBrowserLeaseRef | null>(null);
  const userSelectedNodeRef = useRef(Boolean(routeParams?.nodeId));
  const urlEditingRef = useRef(false);
  const isComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);
  const pasteIme = useImeCompositionGuard();
  const lastMouseMoveAtRef = useRef(0);
  const deviceSizeRef = useRef<{ w: number; h: number }>({ w: 1280, h: 720 });
  const fpsCounterRef = useRef<{ count: number; windowStart: number }>({
    count: 0,
    windowStart: Date.now(),
  });
  const streamModeRef = useRef<BrowserStreamMode>(streamMode);
  streamModeRef.current = streamMode;
  const remotePlatformRef = useRef<BrowserOsPlatform>(remotePlatform);
  remotePlatformRef.current = remotePlatform;
  const lastAppliedRouteSigRef = useRef<string>("");

  const formatRouteSig = (p?: BrowserTakeoverRouteParams): string =>
    [
      p?.nodeId ?? "",
      p?.profileId ?? "",
      p?.leaseId ?? "",
      p?.takeoverId ?? "",
      p?.mode ?? "",
    ].join("|");

  const syncRouteParams = useCallback(
    (nextParams: BrowserTakeoverRouteParams) => {
      lastAppliedRouteSigRef.current = formatRouteSig(nextParams);
      onUpdateRoute?.(nextParams);
    },
    [onUpdateRoute],
  );

  const selectedNode = nodes.find((n) => n.id === nodeId) ?? null;
  const nodeOnline = selectedNode?.status === "online";
  const browserCapable = Boolean(selectedNode?.capabilities?.agentBrowser);
  const chromiumAvailable = Boolean(
    selectedNode?.capabilities?.chromiumAvailable ?? selectedNode?.capabilities?.agentBrowser,
  );
  const canStartTakeover = Boolean(
    nodeId && profileId.trim() && nodeOnline && browserCapable && !connecting,
  );

  // Keep openTakeovers in sync with inbox prop while also polling GET /api/v1/browser/takeovers?status=open
  useEffect(() => {
    setOpenTakeovers((prev) => {
      if (pendingTakeovers.length === 0 && prev.length === 0) return prev;
      return pendingTakeovers;
    });
  }, [pendingTakeovers]);

  const refreshTakeovers = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const res = await fetchBrowserTakeovers(hubUrl, { status: "open", signal });
        setOpenTakeovers(res.takeovers ?? []);
      } catch {
        // Keep last known takeovers on transient abort/network error
      }
    },
    [hubUrl],
  );

  useEffect(() => {
    const ac = new AbortController();
    void refreshTakeovers(ac.signal);
    return () => ac.abort();
  }, [refreshTakeovers, takeoverEventTick]);

  // Sync remote platform when selectedNode changes
  useEffect(() => {
    if (selectedNode?.platform) {
      setRemotePlatform(normalizeRemotePlatform(selectedNode.platform));
    }
  }, [selectedNode?.platform]);

  // Fetch saved browser profiles for the selected node
  const refreshProfiles = useCallback(
    async (targetNodeId: string, signal?: AbortSignal) => {
      const targetNode = nodeById.get(targetNodeId);
      if (!targetNodeId || targetNode?.status !== "online" || !targetNode.capabilities?.agentBrowser) {
        setProfiles([]);
        return;
      }
      setProfilesLoading(true);
      try {
        const res = await fetchNodeBrowserProfiles(hubUrl, targetNodeId, { signal });
        setProfiles(res.profiles ?? []);
      } catch {
        // Non-fatal
      } finally {
        setProfilesLoading(false);
      }
    },
    [hubUrl, nodeById],
  );

  useEffect(() => {
    const ac = new AbortController();
    if (nodeId && nodeOnline && browserCapable) {
      void refreshProfiles(nodeId, ac.signal);
    } else {
      setProfiles([]);
    }
    return () => ac.abort();
  }, [nodeId, nodeOnline, browserCapable, takeoverEventTick, refreshProfiles]);

  // Fetch tabs for active (nodeId, profileId)
  const refreshTabs = useCallback(
    async (targetNodeId: string, targetProfileId: string, signal?: AbortSignal) => {
      const targetNode = nodeById.get(targetNodeId);
      if (
        !targetNodeId ||
        !targetProfileId.trim() ||
        targetNode?.status !== "online" ||
        !targetNode.capabilities?.agentBrowser
      ) {
        setTabs([]);
        return;
      }
      try {
        const res = await fetchNodeBrowserTabs(hubUrl, targetNodeId, targetProfileId.trim(), {
          signal,
        });
        const nextTabs = res.tabs ?? [];
        setTabs(nextTabs);
        const active = nextTabs.find((t) => t.active) ?? nextTabs[0];
        if (active?.url && isSafeHttpUrl(active.url)) {
          setCurrentUrl(active.url);
          if (!urlEditingRef.current) {
            setUrlInput(active.url);
          }
        }
      } catch {
        // Non-fatal when daemon hasn't launched yet
      }
    },
    [hubUrl, nodeById],
  );

  useEffect(() => {
    const ac = new AbortController();
    if (nodeId && profileId.trim() && nodeOnline && browserCapable) {
      void refreshTabs(nodeId, profileId, ac.signal);
    } else {
      setTabs([]);
    }
    return () => ac.abort();
  }, [nodeId, profileId, nodeOnline, browserCapable, takeoverEventTick, refreshTabs]);

  // Default-select the first ready node unless user manually chose one or deep-link specified one
  useEffect(() => {
    if (nodes.length === 0 || streaming || leaseId) return;
    const firstReady = nodes.find((n) => isBrowserReadyNode(n));
    const current = nodes.find((n) => n.id === nodeId);
    if (!userSelectedNodeRef.current) {
      if (firstReady && (!current || !isBrowserReadyNode(current))) {
        setNodeId(firstReady.id);
        return;
      }
      if (!current) {
        setNodeId((firstReady ?? nodes[0]!).id);
      }
    } else if (!current && nodes[0]) {
      setNodeId((firstReady ?? nodes[0]).id);
    }
  }, [nodes, nodeId, streaming, leaseId]);

  // Derived active takeover, profile summary, and active tab
  const selectedProfile = useMemo(
    () => profiles.find((p) => p.profileId === profileId.trim()) ?? null,
    [profiles, profileId],
  );

  const activeTakeover = useMemo(() => {
    if (activeTakeoverId) {
      const exact = openTakeovers.find((t) => t.id === activeTakeoverId);
      if (exact) return exact;
    }
    if (leaseId) {
      const byLease = openTakeovers.find(
        (t) =>
          t.nodeId === nodeId &&
          t.profileId === profileId.trim() &&
          t.leaseId === leaseId &&
          (t.status === "waiting_human" || t.status === "in_progress"),
      );
      if (byLease) return byLease;
    }
    return (
      openTakeovers.find(
        (t) =>
          t.nodeId === nodeId &&
          t.profileId === profileId.trim() &&
          (t.status === "waiting_human" || t.status === "in_progress"),
      ) ?? null
    );
  }, [activeTakeoverId, openTakeovers, leaseId, nodeId, profileId]);

  // Default the runSsoProbe checkbox on when a checkUrl is configured for this takeover/profile
  useEffect(() => {
    const hasCheckUrl = Boolean(activeTakeover?.checkUrl || selectedProfile?.meta?.checkUrl);
    setRunSsoProbeOnComplete(hasCheckUrl);
  }, [activeTakeover?.id, activeTakeover?.checkUrl, selectedProfile?.meta?.checkUrl]);

  const activeTab = useMemo(
    () => tabs.find((t) => t.active) ?? tabs[0] ?? null,
    [tabs],
  );

  const activeBotLease = useMemo(() => {
    if (activeTab?.owner === "bot" && activeTab.sessionId) {
      return {
        leaseId: activeTab.leaseId ?? undefined,
        sessionId: activeTab.sessionId,
        paused: Boolean(activeTab.paused),
      };
    }
    const lease = selectedProfile?.leases?.find(
      (l) => l.owner === "bot" || (l.sessionId && l.sessionId !== "web-takeover"),
    );
    if (lease) {
      return {
        leaseId: lease.leaseId,
        sessionId: lease.sessionId,
        paused: Boolean(lease.paused),
      };
    }
    return null;
  }, [activeTab, selectedProfile]);

  const closedManuallyRef = useRef(false);
  const lastStreamOptsRef = useRef<{
    nodeId: string;
    profileId: string;
    mode: BrowserStreamMode;
    leaseId?: string | null;
    takeoverId?: string | null;
  } | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const reconnectAttemptRef = useRef(0);

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const stopStream = useCallback(
    (opts?: { preserveLastOpts?: boolean }) => {
      closedManuallyRef.current = true;
      clearReconnectTimer();
      const prev = wsRef.current;
      wsRef.current = null;
      if (prev) {
        prev.close();
      }
      if (!opts?.preserveLastOpts) {
        lastStreamOptsRef.current = null;
        reconnectAttemptRef.current = 0;
      }
      setStreaming(false);
      setConnecting(false);
    },
    [clearReconnectTimer],
  );

  // Blur hidden IME trap immediately whenever leaving interactive streaming so Cmd/Ctrl+K and keyboard focus never get trapped
  useEffect(() => {
    if ((!streaming || streamMode !== "interactive") && document.activeElement === imeInputRef.current) {
      imeInputRef.current?.blur();
    }
  }, [streaming, streamMode]);

  const releaseOwnedLeaseIfNeeded = useCallback((useKeepalive: boolean) => {
    const active = activeLeaseRef.current;
    activeLeaseRef.current = null;
    if (!active) return;
    if (!shouldReleaseLeaseOnUnmount(active.ownership)) {
      // NEVER release bot_takeover or bot_spectate leases on unmount or switch!
      return;
    }
    if (useKeepalive) {
      releaseLeaseKeepalive(active);
    } else {
      void hubFetch(
        active.hubUrl,
        `/api/v1/nodes/${encodeURIComponent(active.nodeId)}/browser/lease/${encodeURIComponent(active.leaseId)}`,
        { method: "DELETE" },
      ).catch(() => undefined);
    }
  }, []);

  // Unmount cleanup: ALWAYS close WS, cancel pending reconnects, and release ONLY human_ad_hoc leases with keepalive: true
  useEffect(() => {
    return () => {
      closedManuallyRef.current = true;
      clearReconnectTimer();
      lastStreamOptsRef.current = null;
      const prev = wsRef.current;
      wsRef.current = null;
      prev?.close();
      const active = activeLeaseRef.current;
      activeLeaseRef.current = null;
      if (active && shouldReleaseLeaseOnUnmount(active.ownership)) {
        releaseLeaseKeepalive(active);
      }
    };
  }, [clearReconnectTimer]);

  const focusCanvasImeTrap = useCallback(() => {
    if (isComposingRef.current) return;
    if (streamModeRef.current !== "interactive") return;
    imeInputRef.current?.focus({ preventScroll: true });
  }, []);

  const sendSetMode = useCallback(
    (
      mode: BrowserStreamMode,
      opts?: { leaseId?: string | null; takeoverId?: string | null },
    ) => {
      setStreamMode(mode);
      streamModeRef.current = mode;
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      ws.send(
        JSON.stringify({
          type: "set_mode",
          mode,
          ...(opts?.leaseId ? { leaseId: opts.leaseId } : {}),
          ...(opts?.takeoverId ? { takeoverId: opts.takeoverId } : {}),
        }),
      );
    },
    [],
  );

  const startStream = useCallback(
    (
      opts: {
        nodeId: string;
        profileId: string;
        mode: BrowserStreamMode;
        leaseId?: string | null;
        takeoverId?: string | null;
      },
      internal?: { isAutoReconnect?: boolean },
    ) => {
      const cleanProfile = opts.profileId.trim();
      if (!opts.nodeId || !cleanProfile) return;

      stopStream({ preserveLastOpts: true });
      closedManuallyRef.current = false;
      lastStreamOptsRef.current = {
        nodeId: opts.nodeId,
        profileId: cleanProfile,
        mode: opts.mode,
        leaseId: opts.leaseId ?? null,
        takeoverId: opts.takeoverId ?? null,
      };
      if (!internal?.isAutoReconnect) {
        reconnectAttemptRef.current = 0;
      }
      setConnecting(true);
      setStreamMode(opts.mode);
      streamModeRef.current = opts.mode;
      setInteractiveLockedByOther(false);

      const qs = new URLSearchParams();
      qs.set("maxFps", "15");
      qs.set("mode", opts.mode);
      if (opts.leaseId) qs.set("lease", opts.leaseId);
      if (opts.takeoverId) qs.set("takeover", opts.takeoverId);

      const wsToken = isCrossOriginHub(hubUrl) ? getHubApiToken() : null;
      const url = toWsUrl(
        hubUrl,
        `/ws/browser/${encodeURIComponent(opts.nodeId)}/${encodeURIComponent(cleanProfile)}?${qs.toString()}`,
        wsToken,
      );
      const ws = new WebSocket(url);
      wsRef.current = ws;

      ws.onopen = () => {
        if (wsRef.current !== ws) return;
        reconnectAttemptRef.current = 0;
        setStreaming(true);
        setConnecting(false);
        setStatusMsg((prev) =>
          prev && (prev.includes("意外断开") || prev.includes("正在重连") || prev.includes("重连当前画面"))
            ? null
            : prev,
        );
        fpsCounterRef.current = { count: 0, windowStart: Date.now() };
      };

      ws.onmessage = (evt) => {
        if (wsRef.current !== ws) return;
        let msg: BrowserStreamEvent;
        try {
          msg = JSON.parse(String(evt.data)) as BrowserStreamEvent;
        } catch {
          return;
        }

        if (msg.type === "stream_ready") {
          setStreaming(true);
          setConnecting(false);
          if (msg.mode === "spectate" || msg.mode === "interactive") {
            setStreamMode(msg.mode);
            streamModeRef.current = msg.mode;
          }
          if (msg.nodePlatform) {
            setRemotePlatform(normalizeRemotePlatform(msg.nodePlatform));
          }
          if (typeof msg.pausedBotCount === "number") {
            setPausedBotCount(msg.pausedBotCount);
          }
          return;
        }

        if (msg.type === "status") {
          if (msg.mode === "spectate" || msg.mode === "interactive") {
            setStreamMode(msg.mode);
            streamModeRef.current = msg.mode;
          }
          if (typeof msg.interactiveLockedByOther === "boolean") {
            setInteractiveLockedByOther(msg.interactiveLockedByOther);
          }
          if (typeof msg.pausedBotCount === "number") {
            setPausedBotCount(msg.pausedBotCount);
          }
          if (
            typeof msg.viewportWidth === "number" &&
            typeof msg.viewportHeight === "number" &&
            msg.viewportWidth > 0 &&
            msg.viewportHeight > 0
          ) {
            deviceSizeRef.current = { w: msg.viewportWidth, h: msg.viewportHeight };
            setResolution({ w: msg.viewportWidth, h: msg.viewportHeight });
          }
          return;
        }

        if (msg.type === "tabs") {
          const nextTabs = msg.tabs ?? [];
          setTabs(nextTabs);
          const active = nextTabs.find((t) => t.active) ?? nextTabs[0];
          if (active?.url && isSafeHttpUrl(active.url)) {
            setCurrentUrl(active.url);
            if (!urlEditingRef.current) {
              setUrlInput(active.url);
            }
          }
          return;
        }

        if (msg.type === "url") {
          if (typeof msg.url === "string" && msg.url.trim()) {
            setCurrentUrl(msg.url);
            if (!urlEditingRef.current) {
              setUrlInput(msg.url);
            }
          }
          return;
        }

        if (msg.type === "frame_clear") {
          const canvas = canvasRef.current;
          const ctx = canvas?.getContext("2d");
          if (canvas && ctx) {
            ctx.clearRect(0, 0, canvas.width, canvas.height);
          }
          return;
        }

        if (msg.type === "stream_closed") {
          closedManuallyRef.current = true;
          clearReconnectTimer();
          setStreaming(false);
          setConnecting(false);
          setStatusMsg(msg.reason ? `远程画面已关闭（${msg.reason}）` : "远程画面流已关闭");
          return;
        }

        if (msg.type === "error") {
          if (msg.code === "READ_ONLY_SPECTATE") {
            setStatusMsg("当前为只读旁观模式，点击上方「暂停 Bot 并接管」即可开始交互操作。");
            return;
          }
          setStatusMsg(msg.message || "远程浏览器画面连接异常");
          setConnecting(false);
          return;
        }

        if (msg.type === "frame" && typeof msg.seq === "number" && typeof msg.data === "string") {
          const seq = msg.seq;
          const dw = msg.metadata?.deviceWidth ?? 1280;
          const dh = msg.metadata?.deviceHeight ?? 720;
          deviceSizeRef.current = { w: dw, h: dh };
          setResolution({ w: dw, h: dh });

          const img = new Image();
          img.onload = () => {
            if (wsRef.current !== ws) return;
            const canvas = canvasRef.current;
            if (canvas) {
              if (canvas.width !== dw || canvas.height !== dh) {
                canvas.width = dw;
                canvas.height = dh;
              }
              const ctx = canvas.getContext("2d");
              ctx?.drawImage(img, 0, 0, dw, dh);
            }

            // CRITICAL END-TO-END REAL ACK: sent ONLY after JPEG is painted onto <canvas>!
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: "ack", seq }));
            }

            const captureTs =
              msg.captureTimestampMs ??
              msg.metadata?.captureTimestampMs ??
              msg.metadata?.timestampMs;
            if (typeof captureTs === "number" && captureTs > 0) {
              setLatencyMs(Math.max(1, Date.now() - captureTs));
            }
            fpsCounterRef.current.count += 1;
            const elapsed = Date.now() - fpsCounterRef.current.windowStart;
            if (elapsed >= 1000) {
              setFps(Math.round((fpsCounterRef.current.count * 1000) / elapsed));
              fpsCounterRef.current = { count: 0, windowStart: Date.now() };
            }
          };
          img.onerror = () => {
            if (wsRef.current !== ws) return;
            // Never acknowledge failed frames; surface status cleanly
            setStatusMsg("远程画面帧解码异常，正在等待下一帧或可点击重新连接。");
          };
          img.src = `data:${msg.mimeType || "image/jpeg"};base64,${msg.data}`;
        }
      };

      ws.onerror = () => {
        if (wsRef.current !== ws) return;
        setConnecting(false);
      };

      ws.onclose = () => {
        if (wsRef.current !== ws) return;
        setStreaming(false);
        setConnecting(false);
        if (!closedManuallyRef.current && lastStreamOptsRef.current) {
          const attempt = reconnectAttemptRef.current;
          const maxAttempts = 4;
          if (attempt < maxAttempts) {
            const delayMs = Math.min(8000, 1000 * 2 ** attempt);
            reconnectAttemptRef.current = attempt + 1;
            setStatusMsg(
              `远程画面连接意外断开，正在自动重连当前会话 (${attempt + 1}/${maxAttempts})...`,
            );
            clearReconnectTimer();
            reconnectTimerRef.current = window.setTimeout(() => {
              reconnectTimerRef.current = null;
              if (!closedManuallyRef.current && lastStreamOptsRef.current) {
                startStream(lastStreamOptsRef.current, { isAutoReconnect: true });
              }
            }, delayMs);
          } else {
            setStatusMsg("远程画面连接已断开，请点击「重连当前画面」恢复（不会关闭已有标签页）。");
          }
        }
      };
    },
    [hubUrl, stopStream, clearReconnectTimer],
  );

  // Focus & claim a specific pending takeover card (used both by rail click and route deep-link)
  const activateTakeover = useCallback(
    async (
      target: {
        takeoverId: string;
        nodeId: string;
        profileId: string;
        leaseId?: string | null;
        tabLabel?: string | null;
        hintUrl?: string | null;
        status?: BrowserTakeoverRecord["status"];
      },
      opts?: { syncRoute?: boolean },
    ) => {
      userSelectedNodeRef.current = true;
      setRailOpen(false);
      stopStream();
      releaseOwnedLeaseIfNeeded(true);

      setNodeId(target.nodeId);
      setProfileId(target.profileId);
      setLeaseId(target.leaseId ?? null);
      setActiveTakeoverId(target.takeoverId);
      setStreamMode("interactive");
      setUrlError(null);
      setStatusMsg(null);
      if (isSafeHttpUrl(target.hintUrl)) {
        setCurrentUrl(target.hintUrl);
        if (!urlEditingRef.current) setUrlInput(target.hintUrl);
      }

      if (target.leaseId) {
        activeLeaseRef.current = {
          hubUrl,
          nodeId: target.nodeId,
          profileId: target.profileId,
          leaseId: target.leaseId,
          ownership: "bot_takeover",
        };
      }

      if (opts?.syncRoute !== false) {
        syncRouteParams({
          nodeId: target.nodeId,
          profileId: target.profileId,
          ...(target.leaseId ? { leaseId: target.leaseId } : {}),
          takeoverId: target.takeoverId,
          mode: "interactive",
        });
      }

      // Claim if waiting_human (idempotent / safe if already in_progress)
      if (!target.status || target.status === "waiting_human") {
        try {
          await claimBrowserTakeover(hubUrl, target.takeoverId);
          void refreshTakeovers();
          onRefreshInbox?.();
        } catch {
          // May already be claimed in_progress
        }
      }

      // Best-effort focus the Bot's tab before streaming
      if (target.tabLabel) {
        try {
          await focusNodeBrowserTab(hubUrl, target.nodeId, {
            profileId: target.profileId,
            target: target.tabLabel,
          });
        } catch {
          // Non-fatal
        }
      }

      startStream({
        nodeId: target.nodeId,
        profileId: target.profileId,
        mode: "interactive",
        leaseId: target.leaseId ?? null,
        takeoverId: target.takeoverId,
      });
    },
    [hubUrl, onRefreshInbox, syncRouteParams, refreshTakeovers, releaseOwnedLeaseIfNeeded, startStream, stopStream],
  );

  // Sync incoming deep-link routeParams (`#/browser?node=...&profile=...&lease=...&takeover=...&mode=...`)
  useEffect(() => {
    const sig = formatRouteSig(routeParams);
    if (!sig.replace(/\|/g, "") || sig === lastAppliedRouteSigRef.current) return;

    const targetNodeId = routeParams?.nodeId ?? nodeId;
    const targetProfileId = routeParams?.profileId ?? profileId;
    const targetTakeoverId = routeParams?.takeoverId;
    const targetLeaseId = routeParams?.leaseId ?? null;
    const targetMode: BrowserStreamMode =
      routeParams?.mode ?? (targetTakeoverId ? "interactive" : "spectate");

    if (targetTakeoverId && targetNodeId && targetProfileId) {
      lastAppliedRouteSigRef.current = sig;
      const known =
        openTakeovers.find((t) => t.id === targetTakeoverId) ??
        pendingTakeovers.find((t) => t.id === targetTakeoverId);
      void activateTakeover(
        {
          takeoverId: targetTakeoverId,
          nodeId: targetNodeId,
          profileId: targetProfileId,
          leaseId: targetLeaseId ?? known?.leaseId ?? null,
          tabLabel: known?.tabLabel ?? null,
          hintUrl: known?.hintUrl ?? null,
          status: known?.status,
        },
        { syncRoute: false },
      );
      return;
    }

    if (targetNodeId && targetProfileId) {
      const targetNode = nodeById.get(targetNodeId);
      if (!targetNode) {
        // Cold deep-link before nodes hydrate: sync target state but do NOT commit lastAppliedRouteSigRef
        // so once `nodes` arrives this effect re-runs and starts the stream cleanly.
        userSelectedNodeRef.current = true;
        setNodeId(targetNodeId);
        setProfileId(targetProfileId);
        setLeaseId(targetLeaseId);
        setActiveTakeoverId(null);
        setStreamMode(targetMode);
        return;
      }
      lastAppliedRouteSigRef.current = sig;
      userSelectedNodeRef.current = true;
      stopStream();
      releaseOwnedLeaseIfNeeded(true);
      setNodeId(targetNodeId);
      setProfileId(targetProfileId);
      setLeaseId(targetLeaseId);
      setActiveTakeoverId(null);
      setStreamMode(targetMode);
      if (targetLeaseId) {
        activeLeaseRef.current = {
          hubUrl,
          nodeId: targetNodeId,
          profileId: targetProfileId,
          leaseId: targetLeaseId,
          ownership: resolveInboundDeepLinkLeaseOwnership(targetMode),
        };
      }
      if (targetNode.status === "online" && targetNode.capabilities?.agentBrowser) {
        startStream({
          nodeId: targetNodeId,
          profileId: targetProfileId,
          mode: targetMode,
          leaseId: targetLeaseId,
        });
      }
    }
  }, [
    routeParams?.nodeId,
    routeParams?.profileId,
    routeParams?.leaseId,
    routeParams?.takeoverId,
    routeParams?.mode,
    hubUrl,
    nodeId,
    profileId,
    openTakeovers,
    pendingTakeovers,
    nodeById,
    activateTakeover,
    releaseOwnedLeaseIfNeeded,
    startStream,
    stopStream,
  ]);

  // Open an ad-hoc human browser tab on the chosen profile & start interactive stream
  async function handleOpenProfile(
    targetProfileId: string,
    opts?: { initialUrl?: string; attachExistingOnly?: boolean },
  ) {
    const cleanProfile = targetProfileId.trim();
    if (!nodeId || !cleanProfile || !nodeOnline || !browserCapable) return;
    setRailOpen(false);
    stopStream();
    releaseOwnedLeaseIfNeeded(true);
    setProfileId(cleanProfile);
    setActiveTakeoverId(null);
    setUrlError(null);
    setStatusMsg(null);

    // Check if this profile already has an open takeover
    const existingTakeover = openTakeovers.find(
      (t) =>
        t.nodeId === nodeId &&
        t.profileId === cleanProfile &&
        (t.status === "waiting_human" || t.status === "in_progress"),
    );
    if (existingTakeover) {
      await activateTakeover({
        takeoverId: existingTakeover.id,
        nodeId: existingTakeover.nodeId,
        profileId: existingTakeover.profileId,
        leaseId: existingTakeover.leaseId,
        tabLabel: existingTakeover.tabLabel,
        hintUrl: existingTakeover.hintUrl,
        status: existingTakeover.status,
      });
      return;
    }

    // Check if a Bot is actively running on this profile -> default to safe read-only spectate!
    const profileSummary = profiles.find((p) => p.profileId === cleanProfile);
    const activeBot = profileSummary?.leases?.find(
      (l) => l.owner === "bot" || (l.sessionId && l.sessionId !== "web-takeover"),
    );
    if (activeBot && !opts?.initialUrl) {
      const nextMode: BrowserStreamMode = activeBot.paused ? "interactive" : "spectate";
      const ownership: BrowserLeaseOwnership = activeBot.paused ? "bot_takeover" : "bot_spectate";
      activeLeaseRef.current = {
        hubUrl,
        nodeId,
        profileId: cleanProfile,
        leaseId: activeBot.leaseId,
        ownership,
      };
      setLeaseId(activeBot.leaseId);
      setStreamMode(nextMode);
      if (isSafeHttpUrl(activeBot.url)) {
        setCurrentUrl(activeBot.url);
        if (!urlEditingRef.current) setUrlInput(activeBot.url);
      }
      syncRouteParams({
        nodeId,
        profileId: cleanProfile,
        leaseId: activeBot.leaseId,
        mode: nextMode,
      });
      startStream({
        nodeId,
        profileId: cleanProfile,
        mode: nextMode,
        leaseId: activeBot.leaseId,
      });
      return;
    }

    // Open fresh ad-hoc human lease
    let startUrl = opts?.initialUrl ?? profileSummary?.meta?.checkUrl ?? urlInput;
    if (startUrl && startUrl.trim()) {
      const normalized = normalizeBrowserNavigateUrl(startUrl);
      if (!normalized.ok) {
        setUrlError(normalized.error);
        toast.error(normalized.error);
        return;
      }
      startUrl = normalized.url;
    } else {
      startUrl = "https://example.com";
    }

    setConnecting(true);
    try {
      const res = await hubFetch<{ lease: { leaseId: string; url?: string } }>(
        hubUrl,
        `/api/v1/nodes/${encodeURIComponent(nodeId)}/browser/lease`,
        {
          method: "POST",
          body: JSON.stringify({
            profileId: cleanProfile,
            sessionId: "web-takeover",
            initialUrl: startUrl,
          }),
        },
      );
      const nextLeaseId = res.lease.leaseId;
      activeLeaseRef.current = {
        hubUrl,
        nodeId,
        profileId: cleanProfile,
        leaseId: nextLeaseId,
        ownership: "human_ad_hoc",
      };
      setLeaseId(nextLeaseId);
      setCurrentUrl(startUrl);
      if (!urlEditingRef.current) setUrlInput(startUrl);
      setStatusMsg(`已打开档案「${cleanProfile}」并建立远程交互画面。`);
      syncRouteParams({
        nodeId,
        profileId: cleanProfile,
        leaseId: nextLeaseId,
        mode: "interactive",
      });
      startStream({
        nodeId,
        profileId: cleanProfile,
        mode: "interactive",
        leaseId: nextLeaseId,
      });
      void refreshProfiles(nodeId);
      void refreshTabs(nodeId, cleanProfile);
    } catch (err) {
      setConnecting(false);
      const msg = err instanceof Error ? err.message : String(err);
      setStatusMsg(msg);
      toast.error(msg);
    }
  }

  async function handleStopConnection() {
    stopStream();
    const active = activeLeaseRef.current;
    activeLeaseRef.current = null;
    if (active && shouldReleaseLeaseOnUnmount(active.ownership)) {
      try {
        await hubFetch(
          hubUrl,
          `/api/v1/nodes/${encodeURIComponent(active.nodeId)}/browser/lease/${encodeURIComponent(active.leaseId)}`,
          { method: "DELETE" },
        );
        setLeaseId(null);
        setStatusMsg("已断开连接并释放临时标签页（登录态 Cookie 继续保存在档案中）。");
        void refreshProfiles(active.nodeId);
        void refreshTabs(active.nodeId, active.profileId);
      } catch (err) {
        setLeaseId(null);
        setStatusMsg(err instanceof Error ? err.message : String(err));
      }
      return;
    }
    setStatusMsg("已断开远程画面查看（Bot 标签页与会话保持不变）。");
  }

  // Complete active takeover -> hand back to Bot
  async function handleCompleteTakeover() {
    if (!activeTakeover || resolvingTakeover) return;
    setResolvingTakeover("complete");
    setStatusMsg(null);
    try {
      const effectiveCheckUrl =
        activeTakeover.checkUrl ??
        selectedProfile?.meta?.checkUrl ??
        (isSafeHttpUrl(currentUrl) ? currentUrl : undefined);
      const effectiveLoginPattern =
        activeTakeover.loginUrlPattern ?? selectedProfile?.meta?.loginUrlPattern ?? undefined;

      const res = await completeBrowserTakeover(hubUrl, activeTakeover.id, {
        runSsoProbe: runSsoProbeOnComplete && Boolean(effectiveCheckUrl),
        ...(runSsoProbeOnComplete && effectiveCheckUrl ? { checkUrl: effectiveCheckUrl } : {}),
        ...(runSsoProbeOnComplete && effectiveLoginPattern
          ? { loginUrlPattern: effectiveLoginPattern }
          : {}),
      });

      if (res.sso) {
        setSsoHealth(res.sso);
      }

      const ssoSummary = res.sso
        ? `（登录态：${res.sso.status === "healthy" ? "正常" : res.sso.status}）`
        : "";
      toast.success(
        res.resumed
          ? `已交还给 Bot 继续执行${ssoSummary}`
          : `已完成接管${ssoSummary}`,
      );

      setActiveTakeoverId(null);
      if (activeLeaseRef.current) {
        activeLeaseRef.current = {
          ...activeLeaseRef.current,
          ownership: "bot_spectate",
        };
      }
      if (streaming) {
        sendSetMode("spectate", { leaseId: activeTakeover.leaseId ?? leaseId });
      }
      syncRouteParams({
        nodeId,
        profileId,
        ...(activeTakeover.leaseId ? { leaseId: activeTakeover.leaseId } : {}),
        mode: "spectate",
      });
      void refreshTakeovers();
      void refreshProfiles(nodeId);
      onRefreshInbox?.();
      onRefreshSessions?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "交还 Bot 失败");
    } finally {
      setResolvingTakeover(null);
    }
  }

  // Cancel active takeover
  async function handleCancelTakeover() {
    if (!activeTakeover || resolvingTakeover) return;
    setResolvingTakeover("cancel");
    try {
      await cancelBrowserTakeover(hubUrl, activeTakeover.id, {
        reason: "user_cancelled_in_takeover_center",
      });
      toast.info("已取消本次浏览器接管");
      setActiveTakeoverId(null);
      if (activeLeaseRef.current) {
        activeLeaseRef.current = {
          ...activeLeaseRef.current,
          ownership: "bot_spectate",
        };
      }
      if (streaming) {
        sendSetMode("spectate", { leaseId: activeTakeover.leaseId ?? leaseId });
      }
      syncRouteParams({
        nodeId,
        profileId,
        ...(activeTakeover.leaseId ? { leaseId: activeTakeover.leaseId } : {}),
        mode: "spectate",
      });
      void refreshTakeovers();
      void refreshProfiles(nodeId);
      onRefreshInbox?.();
      onRefreshSessions?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "取消接管失败");
    } finally {
      setResolvingTakeover(null);
    }
  }

  // Mid-run human interrupt: pause Bot & upgrade stream to interactive
  async function handleInterruptBotAndTakeover() {
    if (!nodeId || !profileId.trim() || interruptingBot) return;
    const botTarget = activeBotLease;
    if (!botTarget) {
      // No active Bot session bound — directly upgrade local stream to interactive
      sendSetMode("interactive", { leaseId });
      focusCanvasImeTrap();
      toast.success("已切换为交互操作模式");
      return;
    }

    setInterruptingBot(true);
    try {
      const res = await createBrowserTakeover(hubUrl, {
        sessionId: botTarget.sessionId,
        nodeId,
        profileId: profileId.trim(),
        ...(botTarget.leaseId ? { leaseId: botTarget.leaseId } : {}),
        origin: "human_interrupt",
        reason: "用户主动暂停 Bot 并接管当前页面",
        ...(isSafeHttpUrl(currentUrl) ? { hintUrl: currentUrl } : {}),
      });
      const created = res.takeover;
      setActiveTakeoverId(created.id);
      if (created.leaseId) {
        setLeaseId(created.leaseId);
        activeLeaseRef.current = {
          hubUrl,
          nodeId,
          profileId: profileId.trim(),
          leaseId: created.leaseId,
          ownership: "bot_takeover",
        };
      }
      if (streaming) {
        sendSetMode("interactive", {
          leaseId: created.leaseId ?? botTarget.leaseId,
          takeoverId: created.id,
        });
      } else {
        startStream({
          nodeId,
          profileId: profileId.trim(),
          mode: "interactive",
          leaseId: created.leaseId ?? botTarget.leaseId ?? null,
          takeoverId: created.id,
        });
      }
      syncRouteParams({
        nodeId,
        profileId: profileId.trim(),
        ...(created.leaseId ? { leaseId: created.leaseId } : {}),
        takeoverId: created.id,
        mode: "interactive",
      });
      toast.success("已暂停 Bot 浏览器写入并切入人工接管模式");
      void refreshTakeovers();
      void refreshProfiles(nodeId);
      onRefreshInbox?.();
      onRefreshSessions?.();
      window.setTimeout(focusCanvasImeTrap, 60);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "暂停 Bot 并接管失败");
    } finally {
      setInterruptingBot(false);
    }
  }

  // Saved profile SSO health check
  async function handleSsoProbeProfile(targetProfile: BrowserProfileSummary) {
    if (!nodeId || !nodeOnline || !browserCapable) return;
    const candidateCheckUrl =
      targetProfile.meta?.checkUrl ||
      (targetProfile.profileId === profileId.trim() && isSafeHttpUrl(currentUrl)
        ? currentUrl
        : isSafeHttpUrl(urlInput)
          ? urlInput
          : null);
    if (!candidateCheckUrl) {
      toast.warning(
        `档案「${targetProfile.profileId}」未设置检查网址，请先打开页面或在新建/编辑中配置检查网址`,
      );
      return;
    }

    setProbingProfileId(targetProfile.profileId);
    setStatusMsg(null);
    try {
      const raw = await hubFetch<unknown>(
        hubUrl,
        `/api/v1/nodes/${encodeURIComponent(nodeId)}/browser/sso-probe`,
        {
          method: "POST",
          body: JSON.stringify({
            profileId: targetProfile.profileId,
            checkUrl: candidateCheckUrl,
            loginUrlPattern: targetProfile.meta?.loginUrlPattern || "login",
          }),
        },
      );
      const health = unwrapSsoHealthResult(raw);
      if (health) {
        setSsoHealth(health);
        toast[health.status === "healthy" ? "success" : "warning"](
          `档案「${targetProfile.profileId}」登录态：${health.status === "healthy" ? "正常有效" : health.status === "expired" ? "已过期，需重新登录" : "检查异常"}`,
        );
      }
      void refreshProfiles(nodeId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "登录态检查失败");
    } finally {
      setProbingProfileId(null);
    }
  }

  // Inline create new saved profile (persists meta via PUT .../meta & optionally opens)
  async function handleCreateProfile(e: React.FormEvent) {
    e.preventDefault();
    if (!nodeId || !nodeOnline || !browserCapable || creatingProfile) return;
    const cleanId = newProfileId.trim();
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(cleanId)) {
      toast.error("档案名称仅支持字母、数字、点、下划线和连字符（1~64 位）");
      return;
    }

    let normalizedCheckUrl: string | undefined;
    if (newCheckUrl.trim()) {
      const checkRes = normalizeBrowserNavigateUrl(newCheckUrl);
      if (!checkRes.ok) {
        toast.error(`检查网址无效：${checkRes.error}`);
        return;
      }
      normalizedCheckUrl = checkRes.url;
    }

    let normalizedInitialUrl: string | undefined;
    if (newInitialUrl.trim()) {
      const initRes = normalizeBrowserNavigateUrl(newInitialUrl);
      if (!initRes.ok) {
        toast.error(`初始网址无效：${initRes.error}`);
        return;
      }
      normalizedInitialUrl = initRes.url;
    }

    setCreatingProfile(true);
    try {
      await upsertNodeBrowserProfileMeta(hubUrl, nodeId, cleanId, {
        ...(normalizedCheckUrl ? { checkUrl: normalizedCheckUrl } : {}),
      });
      toast.success(`已创建登录态档案「${cleanId}」`);
      setShowCreateProfile(false);
      setNewProfileId("");
      setNewCheckUrl("");
      setNewInitialUrl("");
      await refreshProfiles(nodeId);
      if (normalizedInitialUrl || normalizedCheckUrl) {
        await handleOpenProfile(cleanId, {
          initialUrl: normalizedInitialUrl ?? normalizedCheckUrl,
        });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "创建登录态档案失败");
    } finally {
      setCreatingProfile(false);
    }
  }

  // Navigation bar actions (back / forward / reload / open URL)
  async function handleNavigateAction(action: "back" | "forward" | "reload") {
    if (!nodeId || !profileId.trim() || !streaming || streamMode === "spectate" || navBusy) return;
    setNavBusy(true);
    setUrlError(null);
    try {
      await navigateNodeBrowser(hubUrl, nodeId, {
        profileId: profileId.trim(),
        ...(leaseId ? { leaseId } : {}),
        action,
      });
      focusCanvasImeTrap();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "页面导航失败");
    } finally {
      setNavBusy(false);
    }
  }

  async function handleUrlSubmit(e: React.FormEvent) {
    e.preventDefault();
    const res = normalizeBrowserNavigateUrl(urlInput);
    if (!res.ok) {
      setUrlError(res.error);
      toast.error(res.error);
      return;
    }
    setUrlError(null);
    urlEditingRef.current = false;

    if (!streaming) {
      await handleOpenProfile(profileId, { initialUrl: res.url });
      return;
    }
    if (streamMode === "spectate") {
      toast.warning("旁观模式下禁止修改网址，请先点击「暂停 Bot 并接管」");
      return;
    }

    setNavBusy(true);
    try {
      await navigateNodeBrowser(hubUrl, nodeId, {
        profileId: profileId.trim(),
        ...(leaseId ? { leaseId } : {}),
        action: "open",
        url: res.url,
      });
      setCurrentUrl(res.url);
      setUrlInput(res.url);
      focusCanvasImeTrap();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "打开目标网址失败");
    } finally {
      setNavBusy(false);
    }
  }

  // Tab strip actions (focus, new tab, close tab)
  async function handleFocusTab(tab: BrowserTabInfo) {
    if (!nodeId || !profileId.trim() || tabsBusy) return;
    setTabsBusy(true);
    try {
      const target = tab.label || tab.tabId;
      await focusNodeBrowserTab(hubUrl, nodeId, { profileId: profileId.trim(), target });
      const nextMode = resolveDefaultStreamModeForTab(tab, activeTakeover?.leaseId);
      const prevActiveLease = activeLeaseRef.current;
      const nextOwnership: BrowserLeaseOwnership =
        tab.owner === "bot"
          ? nextMode === "interactive"
            ? "bot_takeover"
            : "bot_spectate"
          : prevActiveLease && prevActiveLease.leaseId === tab.leaseId
            ? prevActiveLease.ownership
            : "bot_spectate";

      if (tab.leaseId) {
        setLeaseId(tab.leaseId);
        activeLeaseRef.current = {
          hubUrl,
          nodeId,
          profileId: profileId.trim(),
          leaseId: tab.leaseId,
          ownership: nextOwnership,
        };
      }
      if (isSafeHttpUrl(tab.url)) {
        setCurrentUrl(tab.url);
        if (!urlEditingRef.current) setUrlInput(tab.url);
      }
      if (streaming) {
        sendSetMode(nextMode, {
          leaseId: tab.leaseId ?? undefined,
          takeoverId: activeTakeover?.id,
        });
      } else {
        startStream({
          nodeId,
          profileId: profileId.trim(),
          mode: nextMode,
          leaseId: tab.leaseId ?? null,
          takeoverId: activeTakeover?.id ?? null,
        });
      }
      void refreshTabs(nodeId, profileId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "切换标签页失败");
    } finally {
      setTabsBusy(false);
    }
  }

  async function handleNewTab() {
    if (!nodeId || !profileId.trim() || !nodeOnline || !browserCapable || tabsBusy) return;
    setTabsBusy(true);
    try {
      const res = await hubFetch<{ lease: { leaseId: string } }>(
        hubUrl,
        `/api/v1/nodes/${encodeURIComponent(nodeId)}/browser/lease`,
        {
          method: "POST",
          body: JSON.stringify({
            profileId: profileId.trim(),
            sessionId: "web-takeover",
            initialUrl: "about:blank",
          }),
        },
      );
      const nextLeaseId = res.lease.leaseId;
      // Preserve any previous non-human lease; only replace ref if none or human
      if (!activeLeaseRef.current || activeLeaseRef.current.ownership === "human_ad_hoc") {
        activeLeaseRef.current = {
          hubUrl,
          nodeId,
          profileId: profileId.trim(),
          leaseId: nextLeaseId,
          ownership: "human_ad_hoc",
        };
      }
      setLeaseId(nextLeaseId);
      if (streaming) {
        sendSetMode("interactive", { leaseId: nextLeaseId });
      } else {
        startStream({
          nodeId,
          profileId: profileId.trim(),
          mode: "interactive",
          leaseId: nextLeaseId,
        });
      }
      void refreshTabs(nodeId, profileId);
      void refreshProfiles(nodeId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "新建标签页失败");
    } finally {
      setTabsBusy(false);
    }
  }

  async function handleCloseTab(e: React.MouseEvent, tab: BrowserTabInfo) {
    e.stopPropagation();
    if (!nodeId || !profileId.trim() || tabsBusy) return;
    if (tab.owner === "bot") {
      const ok = await confirm({
        title: "关闭 Bot 正在使用的标签页？",
        description: "该标签页归属于 Bot 会话，关闭后可能需要 Bot 重新打开页面。",
        confirmLabel: "确认关闭",
        cancelLabel: "取消",
        variant: "danger",
      });
      if (!ok) return;
    }
    setTabsBusy(true);
    try {
      const target = tab.label || tab.tabId;
      await closeNodeBrowserTab(hubUrl, nodeId, { profileId: profileId.trim(), target });
      if (activeLeaseRef.current?.leaseId && activeLeaseRef.current.leaseId === tab.leaseId) {
        activeLeaseRef.current = null;
        setLeaseId(null);
      }
      void refreshTabs(nodeId, profileId);
      void refreshProfiles(nodeId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "关闭标签页失败");
    } finally {
      setTabsBusy(false);
    }
  }

  // Owner-confirmed one-click browser engine sync on unready node
  async function handleSyncBrowserEngine() {
    if (!selectedNode || !nodeOnline || syncingDoctor) return;
    const ok = await confirm({
      title: `一键同步节点「${formatNodeDisplay(selectedNode)}」浏览器引擎？`,
      description:
        "将在目标节点执行受控依赖同步（安装/更新清单校验的 agent-browser 与浏览器组件），完成后自动刷新节点能力状态。",
      detail: `POST /api/v1/nodes/${selectedNode.id}/doctor/sync { "scope": "browser", "dryRun": false }`,
      confirmLabel: "确认开始同步",
      cancelLabel: "取消",
    });
    if (!ok) return;

    setSyncingDoctor(true);
    setDoctorReport(null);
    try {
      const res = await syncNodeDoctor(hubUrl, selectedNode.id, {
        scope: "browser",
        dryRun: false,
      });
      setDoctorReport(res.report);
      onRefreshNodes?.();
      if (res.capabilities?.agentBrowser || res.report?.allSynced) {
        toast.success(`节点「${formatNodeDisplay(selectedNode)}」浏览器引擎已就绪`);
      } else {
        toast.warning("同步已执行，但部分浏览器组件仍需手动安装（请参考下方命令）");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "同步浏览器引擎失败");
    } finally {
      setSyncingDoctor(false);
    }
  }

  async function handleCopyCliCommand(cmd: string) {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCli(true);
      toast.success("已复制安装命令");
      window.setTimeout(() => setCopiedCli(false), 1800);
    } catch {
      toast.error("复制失败，请手动选中命令复制");
    }
  }

  // Pointer, Touch, Keyboard, IME & Paste forwarding
  function sendInsertText(text: string) {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || !text) return;
    if (streamModeRef.current === "spectate") {
      setStatusMsg("当前为只读旁观模式，请点击上方「暂停 Bot 并接管」后再输入内容。");
      return;
    }
    ws.send(JSON.stringify({ type: "insert_text", text }));
  }

  function sendMouse(
    eventType: "mousePressed" | "mouseReleased" | "mouseMoved" | "mouseWheel",
    e: React.MouseEvent<HTMLCanvasElement> | React.WheelEvent<HTMLCanvasElement>,
  ) {
    const ws = wsRef.current;
    const canvas = canvasRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || !canvas) return;
    if (streamModeRef.current === "spectate") {
      if (eventType === "mousePressed") {
        setStatusMsg("当前为只读旁观模式，请点击上方「暂停 Bot 并接管」后再操作页面。");
      }
      return;
    }

    const rect = canvas.getBoundingClientRect();
    const { x, y } = scaleCanvasPoint({
      clientX: e.clientX,
      clientY: e.clientY,
      rectLeft: rect.left,
      rectTop: rect.top,
      rectWidth: rect.width,
      rectHeight: rect.height,
      deviceWidth: deviceSizeRef.current.w,
      deviceHeight: deviceSizeRef.current.h,
    });

    const button = e.button === 2 ? "right" : e.button === 1 ? "middle" : "left";
    const modifiers = computeCdpModifiers(e);
    const wheel = "deltaY" in e ? { deltaX: e.deltaX, deltaY: e.deltaY } : {};
    ws.send(
      JSON.stringify({
        type: "input_mouse",
        eventType,
        x,
        y,
        button: eventType === "mouseMoved" ? "none" : button,
        buttons: e.buttons,
        clickCount: eventType === "mousePressed" ? Math.max(1, e.detail || 1) : 0,
        modifiers,
        ...wheel,
      }),
    );
  }

  function handleCanvasMouseDown(e: React.MouseEvent<HTMLCanvasElement>) {
    e.preventDefault();
    const wrap = canvasWrapRef.current;
    if (wrap) {
      const wrapRect = wrap.getBoundingClientRect();
      const left = Math.max(4, Math.min(wrapRect.width - 8, e.clientX - wrapRect.left));
      const top = Math.max(4, Math.min(wrapRect.height - 8, e.clientY - wrapRect.top));
      setImeAnchorPos({ left: Math.round(left), top: Math.round(top) });
    }
    focusCanvasImeTrap();
    sendMouse("mousePressed", e);
  }

  function handleCanvasMouseUp(e: React.MouseEvent<HTMLCanvasElement>) {
    // Do NOT refocus hidden input in onMouseUp so CJK IME candidate sessions stay undisturbed
    sendMouse("mouseReleased", e);
  }

  // Throttled (~50ms) mouseMove forwarding so hover menus & tooltips work on remote Chrome (PR-A-P0-8)
  function handleCanvasMouseMove(e: React.MouseEvent<HTMLCanvasElement>) {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (streamModeRef.current === "spectate") return;
    const now = Date.now();
    if (now - lastMouseMoveAtRef.current < 50) return;
    lastMouseMoveAtRef.current = now;
    sendMouse("mouseMoved", e);
  }

  function sendTouch(
    eventType: "touchStart" | "touchMove" | "touchEnd",
    e: React.TouchEvent<HTMLCanvasElement>,
  ) {
    const ws = wsRef.current;
    const canvas = canvasRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || !canvas) return;
    if (streamModeRef.current === "spectate") {
      if (eventType === "touchStart") {
        setStatusMsg("当前为只读旁观模式，请点击上方「暂停 Bot 并接管」后再触控操作。");
      }
      return;
    }
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const sourceTouches = eventType === "touchEnd" ? e.changedTouches : e.touches;
    const touchPoints: Array<{ x: number; y: number }> = [];
    for (let i = 0; i < sourceTouches.length; i += 1) {
      const t = sourceTouches.item(i);
      if (!t) continue;
      touchPoints.push(
        scaleCanvasPoint({
          clientX: t.clientX,
          clientY: t.clientY,
          rectLeft: rect.left,
          rectTop: rect.top,
          rectWidth: rect.width,
          rectHeight: rect.height,
          deviceWidth: deviceSizeRef.current.w,
          deviceHeight: deviceSizeRef.current.h,
        }),
      );
    }
    if (eventType === "touchStart" && sourceTouches.length > 0) {
      const first = sourceTouches.item(0);
      const wrap = canvasWrapRef.current;
      if (first && wrap) {
        const wrapRect = wrap.getBoundingClientRect();
        setImeAnchorPos({
          left: Math.round(Math.max(4, Math.min(wrapRect.width - 8, first.clientX - wrapRect.left))),
          top: Math.round(Math.max(4, Math.min(wrapRect.height - 8, first.clientY - wrapRect.top))),
        });
      }
      focusCanvasImeTrap();
    }
    ws.send(
      JSON.stringify({
        type: "input_touch",
        eventType,
        touchPoints,
        modifiers: 0,
      }),
    );
  }

  function handleHiddenImeKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    // Local WCAG 2.1.2 escape chord: Shift+Escape releases keyboard capture from remote canvas
    // without disconnecting or destroying the active browser session.
    if (e.key === "Escape" && e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.blur();
      const targetEl =
        document.getElementById("browser-url-input") ??
        document.getElementById("browser-paste-input");
      targetEl?.focus();
      setStatusMsg("已退出远程画布键盘捕获（点击画面可重新进入交互输入）");
      return;
    }

    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (streamModeRef.current === "spectate") return;

    const mapped = mapRemoteKeyboardEvent(
      {
        key: e.key,
        code: e.code,
        altKey: e.altKey,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        shiftKey: e.shiftKey,
        keyCode: e.keyCode,
        isComposing: isComposingRef.current || e.nativeEvent.isComposing,
      },
      {
        localPlatform,
        remotePlatform: remotePlatformRef.current,
        msSinceCompositionEnd: Date.now() - lastCompositionEndAtRef.current,
      },
    );

    if (mapped.action === "ignore" || mapped.action === "allow_native_paste") {
      // Critically do NOT preventDefault() on allow_native_paste so onPaste receives clipboardData!
      return;
    }

    e.preventDefault();
    if (mapped.action === "insert_text") {
      sendInsertText(mapped.text);
      e.currentTarget.value = "";
      return;
    }

    for (const keyEvt of mapped.events) {
      ws.send(JSON.stringify(keyEvt));
    }
    e.currentTarget.value = "";
  }

  // Uses native Tauri desktop clipboard bridge when available, with Web fallback
  async function handlePasteClipboard() {
    if (pasteText) {
      sendInsertText(pasteText);
      setPasteText("");
      return;
    }
    const clip = await readDesktopClipboardText();
    if (clip) {
      sendInsertText(clip);
    } else {
      setStatusMsg("未能读取剪贴板（请在下方输入框粘贴文本后点击发送，或在画面中直接 Cmd/Ctrl+V 粘贴）。");
    }
  }

  // Diagnostic CLI fallback command for unready node
  const cliFallback = useMemo(
    () => getBrowserInstallCliCommand(selectedNode?.platform),
    [selectedNode?.platform],
  );

  // Friendly labels for active takeover / spectated bot
  const activeTakeoverBotName = activeTakeover
    ? activeTakeover.botName ||
      (activeTakeover.botId ? botById.get(activeTakeover.botId)?.name : undefined) ||
      activeTakeover.botId ||
      "Bot"
    : null;

  const spectatedSession = activeBotLease ? sessionById.get(activeBotLease.sessionId) : undefined;
  const spectatedBotName = spectatedSession
    ? botById.get(spectatedSession.botId)?.name ?? spectatedSession.botId
    : null;

  return (
    <div className="browser-takeover-root">
      {/* Unified 48px .nous-topbar */}
      <header
        className="nous-topbar"
        {...dragProps}
        style={{
          padding: `0 14px 0 ${Math.max(14, topBarLeftInset)}px`,
          background: "var(--bg-canvas)",
          flexWrap: "nowrap",
        }}
      >
        <div {...dragProps} className="nous-topbar-title-block" style={{ gap: 8 }}>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs browser-rail-toggle-btn"
            onClick={() => setRailOpen((v) => !v)}
            aria-label="展开或收起档案与待接管列表"
          >
            <PanelLeft size={15} />
            {openTakeovers.length > 0 && (
              <span className="ui-badge ui-badge-warn" style={{ padding: "0 5px" }}>
                {openTakeovers.length}
              </span>
            )}
          </button>
          <Globe size={17} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
          <h1
            {...dragProps}
            className="nous-topbar-title"
            style={{ fontSize: "var(--font-size-md)", fontWeight: 650 }}
          >
            浏览器接管
          </h1>
          <select
            id="browser-node-select"
            className="ui-select"
            aria-label="选择远端节点"
            style={{
              height: 28,
              minWidth: 160,
              maxWidth: 260,
              width: "auto",
              fontSize: 12,
              padding: "0 26px 0 8px",
            }}
            value={nodeId}
            onChange={(e) => {
              userSelectedNodeRef.current = true;
              stopStream();
              releaseOwnedLeaseIfNeeded(true);
              setLeaseId(null);
              setActiveTakeoverId(null);
              setTabs([]);
              setDoctorReport(null);
              setStatusMsg(null);
              setNodeId(e.target.value);
            }}
          >
            {nodes.map((n) => (
              <option key={n.id} value={n.id}>
                {formatNodeDisplay(n)}
                {n.status !== "online" ? " · 离线" : n.capabilities?.agentBrowser ? "" : " · 未就绪"}
              </option>
            ))}
          </select>
          <div {...dragProps} className="nous-topbar-drag-spacer" />
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          <span
            className={`ui-badge ${
              streaming
                ? streamMode === "spectate"
                  ? "ui-badge-accent"
                  : "ui-badge-ok"
                : ""
            } nous-topbar-secondary-badge`}
          >
            {streaming
              ? `${streamMode === "spectate" ? "旁观" : "交互"} · ${fps} FPS · ${latencyMs}ms`
              : connecting
                ? "连接中..."
                : "未连接"}
          </span>
          {streaming && (
            <span
              className="mono nous-topbar-secondary-badge"
              style={{ fontSize: 11.5, color: "var(--text-muted)" }}
            >
              {resolution.w}×{resolution.h}
            </span>
          )}
        </div>
      </header>

      {/* Mobile-only compact meta strip */}
      <div className="nous-mobile-meta-strip">
        <span className={`ui-badge ${streaming ? "ui-badge-ok" : ""}`}>
          {streaming
            ? `${streamMode === "spectate" ? "旁观" : "交互"} · ${fps} FPS · ${latencyMs}ms`
            : connecting
              ? "连接中..."
              : "未连接"}
        </span>
        {streaming && (
          <span className="ui-badge mono">
            {resolution.w}×{resolution.h}
          </span>
        )}
        <span className="ui-badge mono">{profileId}</span>
      </div>

      {/* Main 2-Pane Responsive Layout */}
      <div className="browser-takeover-body">
        <div
          className="browser-rail-backdrop"
          data-open={railOpen}
          onClick={() => setRailOpen(false)}
        />

        {/* Left Rail (248px desktop, slide-over drawer <= 1024px) */}
        <aside className="browser-rail" data-open={railOpen} aria-label="待接管与登录态档案">
          {/* Section 1: Pending Human Takeovers */}
          <section className="browser-rail-section" data-testid="browser-rail-takeovers">
            <div className="browser-rail-heading">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                <Hand size={12} color={openTakeovers.length > 0 ? "var(--status-warn)" : undefined} />
                <span>待你接管 ({openTakeovers.length})</span>
              </span>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                style={{ height: 20, padding: "0 4px" }}
                onClick={() => void refreshTakeovers()}
                title="刷新待接管列表"
              >
                <RefreshCw size={11} />
              </button>
            </div>

            {openTakeovers.length === 0 ? (
              <div
                style={{
                  fontSize: 11.5,
                  color: "var(--text-muted)",
                  padding: "8px 10px",
                  borderRadius: "var(--radius-sm)",
                  background: "var(--bg-surface)",
                  border: "1px dashed var(--border-hairline)",
                }}
              >
                暂无待接管的 Bot 浏览器请求
              </div>
            ) : (
              openTakeovers.map((tk) => {
                const meta = getTakeoverStatusMeta(tk.status);
                const tkBot =
                  tk.botName ||
                  (tk.botId ? botById.get(tk.botId)?.name : undefined) ||
                  tk.botId ||
                  "Bot";
                const tkNode = nodeById.get(tk.nodeId);
                const tkNodeLabel = tk.nodeName || (tkNode ? formatNodeDisplay(tkNode) : tk.nodeId);
                const isActive = activeTakeover?.id === tk.id;

                return (
                  <button
                    key={tk.id}
                    type="button"
                    className="browser-takeover-card"
                    data-urgent={tk.status === "waiting_human"}
                    data-active={isActive}
                    onClick={() =>
                      void activateTakeover({
                        takeoverId: tk.id,
                        nodeId: tk.nodeId,
                        profileId: tk.profileId,
                        leaseId: tk.leaseId,
                        tabLabel: tk.tabLabel,
                        hintUrl: tk.hintUrl,
                        status: tk.status,
                      })
                    }
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 6,
                      }}
                    >
                      <span
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 4,
                          fontSize: 12,
                          fontWeight: 600,
                          minWidth: 0,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        <Bot size={12} style={{ flexShrink: 0 }} />
                        <span>{tkBot}</span>
                      </span>
                      <span className={`ui-badge ${meta.badgeClass}`.trim()}>{meta.label}</span>
                    </div>
                    <div
                      style={{
                        fontSize: 12,
                        color: "var(--text-secondary)",
                        display: "-webkit-box",
                        WebkitLineClamp: 2,
                        WebkitBoxOrient: "vertical",
                        overflow: "hidden",
                        lineHeight: 1.4,
                      }}
                    >
                      {tk.reason}
                    </div>
                    <div
                      className="mono"
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 6,
                        fontSize: 10.5,
                        color: "var(--text-muted)",
                      }}
                    >
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {tk.profileId} · {tkNodeLabel}
                      </span>
                      <span style={{ flexShrink: 0 }}>{formatRelativeTime(tk.createdAt)}</span>
                    </div>
                  </button>
                );
              })
            )}
          </section>

          {/* Section 2: Saved Login-State Profiles */}
          <section className="browser-rail-section" data-testid="browser-rail-profiles">
            <div className="browser-rail-heading">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                <ShieldCheck size={12} />
                <span>已保存登录态档案 ({profiles.length})</span>
              </span>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                style={{ height: 20, padding: "0 4px" }}
                onClick={() => void refreshProfiles(nodeId)}
                disabled={!nodeOnline || !browserCapable || profilesLoading}
                title="刷新档案列表"
              >
                <RefreshCw size={11} className={profilesLoading ? "animate-spin" : undefined} />
              </button>
            </div>

            {profiles.length === 0 && !profilesLoading && (
              <div
                style={{
                  fontSize: 11.5,
                  color: "var(--text-muted)",
                  padding: "8px 10px",
                  borderRadius: "var(--radius-sm)",
                  background: "var(--bg-surface)",
                  border: "1px dashed var(--border-hairline)",
                }}
              >
                {nodeOnline && browserCapable
                  ? "当前节点尚无保存档案，可点击下方按钮创建 work-sso 等档案。"
                  : "选择已就绪的在线节点查看登录态档案。"}
              </div>
            )}

            {profiles.map((p) => {
              const ssoStatus = p.lastSsoHealth?.status ?? p.meta?.lastSsoStatus ?? null;
              const checkedAt = p.lastSsoHealth?.checkedAt ?? p.meta?.lastCheckedAt ?? null;
              const isSelected = p.profileId === profileId.trim();
              const statusBadge =
                ssoStatus === "healthy"
                  ? { label: "正常", cls: "ui-badge-ok" }
                  : ssoStatus === "expired"
                    ? { label: "过期", cls: "ui-badge-warn" }
                    : ssoStatus === "error"
                      ? { label: "异常", cls: "ui-badge-danger" }
                      : { label: "未检查", cls: "" };

              return (
                <div
                  key={p.profileId}
                  className="browser-profile-card"
                  data-active={isSelected}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                    }}
                  >
                    <span
                      className="mono"
                      style={{
                        fontSize: 12,
                        fontWeight: 600,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                      title={p.profileId}
                    >
                      {p.profileId}
                    </span>
                    <span className={`ui-badge ${statusBadge.cls}`.trim()}>
                      {statusBadge.label}
                    </span>
                  </div>

                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                      fontSize: 11,
                      color: "var(--text-muted)",
                    }}
                  >
                    <span>
                      {p.activeLeaseCount > 0 ? `${p.activeLeaseCount} 个活动标签` : "空闲"}
                    </span>
                    <span>{checkedAt ? formatRelativeTime(checkedAt) : "从未检查"}</span>
                  </div>

                  {p.meta?.checkUrl && (
                    <div
                      className="mono"
                      style={{
                        fontSize: 10.5,
                        color: "var(--text-faint)",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                      title={p.meta.checkUrl}
                    >
                      {p.meta.checkUrl}
                    </div>
                  )}

                  <div style={{ display: "flex", gap: 6 }}>
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      style={{ flex: 1 }}
                      disabled={!nodeOnline || !browserCapable || probingProfileId === p.profileId}
                      onClick={() => void handleSsoProbeProfile(p)}
                    >
                      {probingProfileId === p.profileId ? (
                        <Loader2 size={11} className="animate-spin" />
                      ) : (
                        <ShieldCheck size={11} />
                      )}
                      <span>检查</span>
                    </button>
                    <button
                      type="button"
                      className="ui-btn ui-btn-primary ui-btn-xs"
                      style={{ flex: 1 }}
                      disabled={!nodeOnline || !browserCapable || connecting}
                      onClick={() => void handleOpenProfile(p.profileId)}
                    >
                      <MonitorPlay size={11} />
                      <span>打开</span>
                    </button>
                  </div>
                </div>
              );
            })}

            {/* Inline [+ 新建登录态档案] Creator */}
            {!showCreateProfile ? (
              <button
                id="browser-new-profile-toggle"
                type="button"
                className="ui-btn ui-btn-sm"
                style={{ width: "100%", justifyContent: "center" }}
                disabled={!nodeOnline || !browserCapable}
                onClick={() => {
                  setNewProfileId(profiles.some((p) => p.profileId === "work-sso") ? "" : "work-sso");
                  setShowCreateProfile(true);
                }}
              >
                <Plus size={13} />
                <span>新建登录态档案</span>
              </button>
            ) : (
              <form
                onSubmit={(e) => void handleCreateProfile(e)}
                style={{
                  border: "1px solid var(--border-strong)",
                  borderRadius: "var(--radius-md)",
                  padding: 10,
                  background: "var(--bg-surface)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 7,
                }}
              >
                <div style={{ fontSize: 12, fontWeight: 600 }}>新建登录态档案</div>
                <input
                  id="browser-new-profile-id"
                  className="ui-input mono"
                  placeholder="档案名 (如 work-sso)"
                  value={newProfileId}
                  onChange={(e) => setNewProfileId(e.target.value)}
                  required
                />
                <input
                  id="browser-new-profile-check-url"
                  className="ui-input mono"
                  placeholder="登录态检查 URL (可选)"
                  value={newCheckUrl}
                  onChange={(e) => setNewCheckUrl(e.target.value)}
                />
                <input
                  id="browser-new-profile-init-url"
                  className="ui-input mono"
                  placeholder="初始打开网址 (可选)"
                  value={newInitialUrl}
                  onChange={(e) => setNewInitialUrl(e.target.value)}
                />
                <div style={{ display: "flex", gap: 6 }}>
                  <button
                    type="submit"
                    className="ui-btn ui-btn-primary ui-btn-xs"
                    style={{ flex: 1 }}
                    disabled={creatingProfile}
                  >
                    {creatingProfile ? <Loader2 size={11} className="animate-spin" /> : <Check size={11} />}
                    <span>保存</span>
                  </button>
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    onClick={() => setShowCreateProfile(false)}
                  >
                    取消
                  </button>
                </div>
              </form>
            )}
          </section>
        </aside>

        {/* Right Stage */}
        <section className="browser-stage">
          {/* Unready / Offline Node Diagnostic Empty State */}
          {selectedNode && (!nodeOnline || !browserCapable) ? (
            <div
              style={{
                maxWidth: 780,
                width: "100%",
                margin: "12px auto",
                display: "flex",
                flexDirection: "column",
                gap: 14,
              }}
            >
              {!nodeOnline ? (
                <div
                  style={{
                    border: "1px solid var(--status-warn)",
                    borderRadius: "var(--radius-md)",
                    padding: 18,
                    background: "var(--status-warn-bg)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 10,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 650 }}>
                    <AlertTriangle size={17} color="var(--status-warn)" />
                    <span>节点「{formatNodeDisplay(selectedNode)}」当前离线</span>
                  </div>
                  <p style={{ margin: 0, fontSize: 13, color: "var(--text-secondary)" }}>
                    请确认目标节点上的 <span className="mono">nous-node-agent</span> 正在运行，或从顶部切换到其他已就绪的在线节点。
                  </p>
                  <div>
                    <button
                      type="button"
                      className="ui-btn ui-btn-sm"
                      onClick={() => onRefreshNodes?.()}
                    >
                      <RefreshCw size={13} />
                      <span>刷新节点状态</span>
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  {/* Split Diagnostic Card */}
                  <div
                    data-testid="browser-unready-diagnostic"
                    style={{
                      border: "1px solid var(--border-hairline)",
                      borderRadius: "var(--radius-md)",
                      padding: 18,
                      background: "var(--bg-surface)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 14,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
                      <Wrench size={18} color="var(--status-warn)" />
                      <div>
                        <div style={{ fontSize: 14.5, fontWeight: 650 }}>
                          节点「{formatNodeDisplay(selectedNode)}」尚未就绪远程浏览器引擎
                        </div>
                        <div style={{ fontSize: 12.5, color: "var(--text-muted)", marginTop: 2 }}>
                          完成浏览器引擎同步后，即可在此保存持久登录态并接管 Bot 页面。
                        </div>
                      </div>
                    </div>

                    <div className="browser-diagnostic-grid">
                      <div
                        style={{
                          border: "1px solid var(--border-hairline)",
                          borderRadius: "var(--radius-sm)",
                          padding: "11px 12px",
                          background: "var(--bg-subtle)",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                        }}
                      >
                        <div>
                          <div style={{ fontSize: 12.5, fontWeight: 600 }}>Chrome / Edge 浏览器</div>
                          <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 2 }}>
                            本地无头 / 可视化内核
                          </div>
                        </div>
                        <span
                          className={`ui-badge ${chromiumAvailable ? "ui-badge-ok" : "ui-badge-danger"}`}
                        >
                          {chromiumAvailable ? (
                            <>
                              <CheckCircle2 size={11} /> 已就绪
                            </>
                          ) : (
                            <>
                              <XCircle size={11} /> 未检测到
                            </>
                          )}
                        </span>
                      </div>

                      <div
                        style={{
                          border: "1px solid var(--border-hairline)",
                          borderRadius: "var(--radius-sm)",
                          padding: "11px 12px",
                          background: "var(--bg-subtle)",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                        }}
                      >
                        <div>
                          <div style={{ fontSize: 12.5, fontWeight: 600 }}>agent-browser 驱动</div>
                          <div className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 2 }}>
                            {selectedNode.capabilities?.agentBrowserVersion
                              ? `v${selectedNode.capabilities.agentBrowserVersion}`
                              : "未安装或未入 PATH"}
                          </div>
                        </div>
                        <span
                          className={`ui-badge ${browserCapable ? "ui-badge-ok" : "ui-badge-danger"}`}
                        >
                          {browserCapable ? (
                            <>
                              <CheckCircle2 size={11} /> 已就绪
                            </>
                          ) : (
                            <>
                              <XCircle size={11} /> 未就绪
                            </>
                          )}
                        </span>
                      </div>
                    </div>

                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                      <button
                        id="browser-doctor-sync-btn"
                        type="button"
                        className="ui-btn ui-btn-primary ui-btn-sm"
                        disabled={syncingDoctor}
                        onClick={() => void handleSyncBrowserEngine()}
                      >
                        {syncingDoctor ? (
                          <Loader2 size={13} className="animate-spin" />
                        ) : (
                          <Wrench size={13} />
                        )}
                        <span>{syncingDoctor ? "正在同步浏览器引擎..." : "一键同步浏览器引擎"}</span>
                      </button>
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-sm"
                        onClick={() => onRefreshNodes?.()}
                      >
                        <RefreshCw size={13} />
                        <span>重新检测</span>
                      </button>
                    </div>

                    {doctorReport && (
                      <div
                        style={{
                          borderRadius: "var(--radius-sm)",
                          padding: "10px 12px",
                          background: "var(--bg-subtle)",
                          border: "1px solid var(--border-hairline)",
                          fontSize: 12,
                          display: "flex",
                          flexDirection: "column",
                          gap: 6,
                        }}
                      >
                        <div style={{ fontWeight: 600 }}>
                          同步结果：{doctorReport.allSynced ? "全部完成" : "部分步骤需手动处理"}
                        </div>
                        {doctorReport.actions.map((act) => (
                          <div
                            key={`${act.kind}:${act.name}`}
                            className="mono"
                            style={{
                              display: "flex",
                              justifyContent: "space-between",
                              gap: 8,
                              fontSize: 11.5,
                              color: "var(--text-secondary)",
                            }}
                          >
                            <span>
                              {act.name}@{act.version}
                            </span>
                            <span>
                              {act.status}
                              {act.note ? ` · ${act.note}` : ""}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Copyable OS-specific CLI fallback */}
                    <div
                      style={{
                        borderTop: "1px solid var(--border-hairline)",
                        paddingTop: 12,
                        display: "flex",
                        flexDirection: "column",
                        gap: 6,
                      }}
                    >
                      <div
                        style={{
                          fontSize: 12,
                          color: "var(--text-muted)",
                          display: "flex",
                          alignItems: "center",
                          gap: 6,
                        }}
                      >
                        <Terminal size={13} />
                        <span>离线或受限网络环境可在目标节点手动执行（{cliFallback.label}）：</span>
                      </div>
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 8,
                          padding: "8px 10px",
                          borderRadius: "var(--radius-sm)",
                          background: "var(--bg-code)",
                          border: "1px solid var(--border-hairline)",
                        }}
                      >
                        <code
                          className="mono"
                          style={{
                            flex: 1,
                            fontSize: 12,
                            overflowX: "auto",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {cliFallback.command}
                        </code>
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          onClick={() => void handleCopyCliCommand(cliFallback.command)}
                        >
                          {copiedCli ? <Check size={12} /> : <Copy size={12} />}
                          <span>{copiedCli ? "已复制" : "复制"}</span>
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* First-run work-sso Preset Guide Card */}
                  <div
                    style={{
                      border: "1px solid var(--border-hairline)",
                      borderRadius: "var(--radius-md)",
                      padding: 16,
                      background: "var(--bg-surface)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 8,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 13.5, fontWeight: 650 }}>
                      <ShieldCheck size={15} color="var(--accent-primary)" />
                      <span>首次使用指引：建立「work-sso」持久登录态档案</span>
                    </div>
                    <p style={{ margin: 0, fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.6 }}>
                      1. 浏览器引擎就绪后，在左侧档案区打开预设档案 <code className="mono">work-sso</code>，完成一次企业 SSO / MFA 登录。<br />
                      2. Cookie 与本地存储将安全保留在该节点的隔离目录中，不会进入对话日志或环境变量。<br />
                      3. 后续 Bot 执行巡检或网页操作遇到重新验证时，会通过「待你接管」通知你一键接管并无缝续跑。
                    </p>
                  </div>
                </>
              )}
            </div>
          ) : (
            <>
              {/* Context Banner: Active Takeover OR Spectate Bot */}
              {activeTakeover ? (
                <div
                  className="browser-context-banner"
                  data-variant="takeover"
                  data-testid="browser-takeover-banner"
                >
                  <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0, flex: 1 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                      <span className="ui-badge ui-badge-warn">待你接管</span>
                      <span className="ui-badge">
                        <Bot size={11} />
                        <span>{activeTakeoverBotName}</span>
                      </span>
                      <span className="ui-badge mono">{activeTakeover.profileId}</span>
                      {onOpenSession && (
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          onClick={() => onOpenSession(activeTakeover.sessionId)}
                        >
                          <span>进入会话</span>
                          <ArrowUpRight size={11} />
                        </button>
                      )}
                    </div>
                    <div style={{ fontSize: 12.5, color: "var(--text-primary)", lineHeight: 1.45 }}>
                      请求人工登录：{activeTakeover.reason}
                    </div>
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <label
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 5,
                        fontSize: 12,
                        color: "var(--text-secondary)",
                        cursor: "pointer",
                        userSelect: "none",
                      }}
                      title="交还前自动探测一次当前登录态是否有效"
                    >
                      <input
                        type="checkbox"
                        checked={runSsoProbeOnComplete}
                        onChange={(e) => setRunSsoProbeOnComplete(e.target.checked)}
                      />
                      <span>交还前校验登录态</span>
                    </label>
                    <button
                      id="browser-takeover-complete-btn"
                      type="button"
                      className="ui-btn ui-btn-primary ui-btn-sm"
                      disabled={resolvingTakeover !== null}
                      onClick={() => void handleCompleteTakeover()}
                    >
                      {resolvingTakeover === "complete" ? (
                        <Loader2 size={13} className="animate-spin" />
                      ) : (
                        <CheckCircle2 size={13} />
                      )}
                      <span>✅ 我已完成，交还 Bot 继续</span>
                    </button>
                    <button
                      id="browser-takeover-cancel-btn"
                      type="button"
                      className="ui-btn ui-btn-danger-ghost ui-btn-sm"
                      disabled={resolvingTakeover !== null}
                      onClick={() => void handleCancelTakeover()}
                    >
                      <span>{resolvingTakeover === "cancel" ? "取消中..." : "取消接管"}</span>
                    </button>
                  </div>
                </div>
              ) : streamMode === "spectate" || (activeBotLease && !activeBotLease.paused) ? (
                <div
                  className="browser-context-banner"
                  data-variant="spectate"
                  data-testid="browser-spectate-banner"
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span className="ui-badge ui-badge-accent">
                      <Eye size={11} />
                      <span>👁 旁观 Bot 操作中</span>
                    </span>
                    {spectatedBotName && (
                      <span className="ui-badge">
                        <Bot size={11} />
                        <span>{spectatedBotName}</span>
                      </span>
                    )}
                    <span style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
                      当前画面为只读模式，防止误触打断 Bot 操作。
                    </span>
                    {interactiveLockedByOther && (
                      <span className="ui-badge ui-badge-warn">
                        <Lock size={11} /> 另一位查看者正在交互接管
                      </span>
                    )}
                  </div>
                  <button
                    id="browser-interrupt-takeover-btn"
                    type="button"
                    className="ui-btn ui-btn-primary ui-btn-sm"
                    disabled={interruptingBot}
                    onClick={() => void handleInterruptBotAndTakeover()}
                  >
                    {interruptingBot ? (
                      <Loader2 size={13} className="animate-spin" />
                    ) : (
                      <Hand size={13} />
                    )}
                    <span>✋ 暂停 Bot 并接管</span>
                  </button>
                </div>
              ) : null}

              {/* Status / Feedback Strip */}
              {(statusMsg || ssoHealth || pausedBotCount > 0) && (
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
                  {pausedBotCount > 0 && (
                    <span className="ui-badge ui-badge-warn">
                      <Lock size={11} /> 已保护性暂停 {pausedBotCount} 个同档案 Bot 写入
                    </span>
                  )}
                  {statusMsg && <span className="ui-badge">{statusMsg}</span>}
                  {ssoHealth && (
                    <span
                      className={`ui-badge ${
                        ssoHealth.status === "healthy" ? "ui-badge-ok" : "ui-badge-warn"
                      }`}
                    >
                      登录态：{ssoHealth.status === "healthy" ? "正常有效" : ssoHealth.status}
                      {ssoHealth.detail ? ` — ${ssoHealth.detail}` : ""}
                    </span>
                  )}
                </div>
              )}

              {/* Browser Chrome Shell: Tab Strip + Nav Bar + Canvas + Bottom IME/OTP Bar */}
              <div className="browser-chrome-shell">
                {/* Tab Strip */}
                <div className="browser-tab-strip" role="tablist" aria-label="远端浏览器标签页">
                  {tabs.length === 0 ? (
                    <span style={{ fontSize: 11.5, color: "var(--text-muted)", padding: "0 6px" }}>
                      档案 <span className="mono">{profileId}</span> 暂无打开的标签页
                    </span>
                  ) : (
                    tabs.map((tab) => {
                      const isBot = tab.owner === "bot";
                      return (
                        <div
                          key={tab.tabId}
                          role="tab"
                          aria-selected={tab.active}
                          tabIndex={0}
                          className="browser-tab-pill"
                          data-active={tab.active}
                          onClick={() => void handleFocusTab(tab)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              void handleFocusTab(tab);
                            }
                          }}
                          title={tab.url || tab.title || tab.tabId}
                        >
                          <span
                            className={`ui-badge ${isBot ? "ui-badge-accent" : ""}`}
                            style={{ padding: "0 4px", height: 16, fontSize: 10, flexShrink: 0 }}
                          >
                            {isBot ? <Bot size={9} /> : <User size={9} />}
                            <span>{isBot ? "Bot" : "人工"}</span>
                          </span>
                          {tab.paused && (
                            <span
                              className="ui-badge ui-badge-warn"
                              style={{ padding: "0 4px", height: 16, fontSize: 10, flexShrink: 0 }}
                            >
                              暂停
                            </span>
                          )}
                          <span
                            style={{
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                              flex: 1,
                              minWidth: 0,
                            }}
                          >
                            {formatTabTitle(tab)}
                          </span>
                          <button
                            type="button"
                            aria-label={`关闭标签页 ${formatTabTitle(tab)}`}
                            onClick={(e) => void handleCloseTab(e, tab)}
                            style={{
                              border: "none",
                              background: "transparent",
                              color: "var(--text-muted)",
                              cursor: "pointer",
                              padding: 2,
                              display: "inline-flex",
                              borderRadius: 4,
                              flexShrink: 0,
                            }}
                          >
                            <X size={11} />
                          </button>
                        </div>
                      );
                    })
                  )}
                  <button
                    id="browser-new-tab-btn"
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    style={{ width: 24, height: 24, padding: 0, flexShrink: 0 }}
                    disabled={!nodeOnline || !browserCapable || tabsBusy}
                    onClick={() => void handleNewTab()}
                    title="新建标签页"
                    aria-label="新建标签页"
                  >
                    <Plus size={13} />
                  </button>
                </div>

                {/* Navigation Bar */}
                <form className="browser-nav-bar" onSubmit={(e) => void handleUrlSubmit(e)}>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      style={{ width: 26, height: 26, padding: 0 }}
                      disabled={!streaming || streamMode === "spectate" || navBusy}
                      onClick={() => void handleNavigateAction("back")}
                      title="后退"
                      aria-label="后退"
                    >
                      <ArrowLeft size={13} />
                    </button>
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      style={{ width: 26, height: 26, padding: 0 }}
                      disabled={!streaming || streamMode === "spectate" || navBusy}
                      onClick={() => void handleNavigateAction("forward")}
                      title="前进"
                      aria-label="前进"
                    >
                      <ArrowRight size={13} />
                    </button>
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      style={{ width: 26, height: 26, padding: 0 }}
                      disabled={!streaming || streamMode === "spectate" || navBusy}
                      onClick={() => void handleNavigateAction("reload")}
                      title="刷新页面"
                      aria-label="刷新页面"
                    >
                      <RotateCw size={13} className={navBusy ? "animate-spin" : undefined} />
                    </button>
                  </div>

                  <input
                    id="browser-url-input"
                    className="ui-input mono"
                    style={{
                      flex: 1,
                      minWidth: 160,
                      height: 28,
                      fontSize: 12,
                      borderColor: urlError ? "var(--status-danger)" : undefined,
                    }}
                    placeholder="输入目标网址 (https://...)"
                    value={urlInput}
                    readOnly={streaming && streamMode === "spectate"}
                    onFocus={() => {
                      urlEditingRef.current = true;
                    }}
                    onBlur={() => {
                      urlEditingRef.current = false;
                    }}
                    onChange={(e) => {
                      urlEditingRef.current = true;
                      setUrlInput(e.target.value);
                      if (urlError) setUrlError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.preventDefault();
                        urlEditingRef.current = false;
                        setUrlError(null);
                        setUrlInput(currentUrl);
                        e.currentTarget.blur();
                        focusCanvasImeTrap();
                      }
                    }}
                  />

                  {!streaming ? (
                    <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                      {(leaseId || activeTakeoverId || activeLeaseRef.current) && (
                        <button
                          id="browser-takeover-reconnect-btn"
                          data-testid="browser-takeover-reconnect-btn"
                          type="button"
                          className="ui-btn ui-btn-primary ui-btn-sm"
                          disabled={!canStartTakeover}
                          onClick={() => {
                            const activeLease = leaseId ?? activeLeaseRef.current?.leaseId ?? null;
                            setStatusMsg("正在重连当前浏览器画面...");
                            startStream({
                              nodeId,
                              profileId,
                              mode: streamMode,
                              leaseId: activeLease,
                              takeoverId: activeTakeoverId,
                            });
                          }}
                          title="复用现有租约与标签页重新连接画面流，不关闭登录/MFA 页面"
                        >
                          {connecting ? (
                            <Loader2 size={13} className="animate-spin" />
                          ) : (
                            <RotateCw size={13} />
                          )}
                          <span>{connecting ? "正在重连..." : "重连当前画面"}</span>
                        </button>
                      )}
                      <button
                        id="browser-takeover-start-btn"
                        type="button"
                        className={`ui-btn ${
                          leaseId || activeTakeoverId || activeLeaseRef.current
                            ? "ui-btn-ghost"
                            : "ui-btn-primary"
                        } ui-btn-sm`}
                        disabled={!canStartTakeover}
                        onClick={() => void handleOpenProfile(profileId, { initialUrl: urlInput })}
                      >
                        {connecting ? (
                          <Loader2 size={13} className="animate-spin" />
                        ) : (
                          <MonitorPlay size={13} />
                        )}
                        <span>{connecting ? "正在打开..." : "打开页面并开始接管"}</span>
                      </button>
                    </div>
                  ) : (
                    <button
                      id="browser-takeover-stop-btn"
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-sm"
                      onClick={() => void handleStopConnection()}
                      title={
                        activeLeaseRef.current?.ownership === "human_ad_hoc"
                          ? "断开连接并释放此临时标签页"
                          : "仅断开当前画面流（不释放 Bot 标签页）"
                      }
                    >
                      <Square size={12} />
                      <span>断开画面</span>
                    </button>
                  )}
                </form>

                {urlError && (
                  <div
                    style={{
                      padding: "4px 10px",
                      fontSize: 11.5,
                      color: "var(--status-danger)",
                      background: "var(--status-danger-bg)",
                      borderBottom: "1px solid var(--border-hairline)",
                    }}
                  >
                    {urlError}
                  </div>
                )}

                {/* Live Canvas Stage with Theme-Aware Calm Empty State (dark theater backdrop ONLY while streaming) */}
                <div
                  ref={canvasWrapRef}
                  className="browser-canvas-wrap v2-browser-canvas-wrap"
                  data-streaming={streaming ? "true" : "false"}
                  data-testid="browser-canvas-stage"
                >
                  <input
                    ref={imeInputRef}
                    data-browser-takeover-input={
                      streaming && streamMode === "interactive" ? "true" : undefined
                    }
                    tabIndex={-1}
                    disabled={!streaming || streamMode !== "interactive"}
                    type="text"
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    aria-label="Hidden Chinese IME and clipboard bridge"
                    style={{
                      position: "absolute",
                      left: imeAnchorPos.left,
                      top: imeAnchorPos.top,
                      opacity: 0,
                      width: 1,
                      height: 1,
                      padding: 0,
                      border: 0,
                      pointerEvents: "none",
                    }}
                    onCompositionStart={() => {
                      isComposingRef.current = true;
                    }}
                    onCompositionEnd={(e) => {
                      isComposingRef.current = false;
                      lastCompositionEndAtRef.current = Date.now();
                      const committed = e.currentTarget.value || e.data;
                      if (committed) {
                        sendInsertText(committed);
                      }
                      e.currentTarget.value = "";
                    }}
                    onInput={(e) => {
                      if (isComposingRef.current) return;
                      const val = e.currentTarget.value;
                      if (val) {
                        sendInsertText(val);
                        e.currentTarget.value = "";
                      }
                    }}
                    onPaste={(e) => {
                      e.preventDefault();
                      const text = e.clipboardData?.getData("text/plain");
                      if (text) {
                        sendInsertText(text);
                      }
                      e.currentTarget.value = "";
                    }}
                    onKeyDown={handleHiddenImeKeyDown}
                  />

                  <canvas
                    ref={canvasRef}
                    id="browser-takeover-canvas"
                    className="browser-canvas"
                    data-mode={streamMode}
                    onMouseDown={handleCanvasMouseDown}
                    onMouseUp={handleCanvasMouseUp}
                    onMouseMove={handleCanvasMouseMove}
                    onWheel={(e) => sendMouse("mouseWheel", e)}
                    onTouchStart={(e) => sendTouch("touchStart", e)}
                    onTouchMove={(e) => sendTouch("touchMove", e)}
                    onTouchEnd={(e) => sendTouch("touchEnd", e)}
                    onContextMenu={(e) => e.preventDefault()}
                  />

                  {!streaming && (
                    <div className="v2-browser-empty-card" data-testid="browser-calm-empty-state">
                      <div className="v2-browser-empty-icon">
                        {connecting ? (
                          <Loader2 size={20} className="animate-spin" />
                        ) : (
                          <Globe size={20} />
                        )}
                      </div>
                      <div style={{ fontWeight: 650, fontSize: 14.5 }}>
                        {connecting ? "正在连接远端浏览器画面..." : "远端浏览器画面未开启"}
                      </div>
                      <p style={{ margin: 0, fontSize: 12.5, color: "var(--text-muted)", lineHeight: 1.6 }}>
                        点击左侧「待你接管」卡片或已保存登录态档案，或直接快速启动当前档案
                        <code className="mono" style={{ marginLeft: 4 }}>
                          {profileId || "work-sso"}
                        </code>
                        。
                      </p>
                      {canStartTakeover && (
                        <button
                          type="button"
                          data-testid="browser-empty-quick-launch-btn"
                          className="ui-btn ui-btn-primary ui-btn-sm"
                          style={{ marginTop: 4 }}
                          onClick={() => void handleOpenProfile(profileId, { initialUrl: urlInput })}
                        >
                          <MonitorPlay size={13} />
                          <span>快速启动 {profileId || "work-sso"} 并接管</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {/* Bottom IME / OTP / Password Helper Bar */}
                <div className="ime-helper-bar">
                  <Type size={14} color="var(--text-muted)" style={{ flexShrink: 0 }} />
                  <input
                    id="browser-paste-input"
                    type={maskPasteInput ? "password" : "text"}
                    className="ui-input"
                    style={{ flex: 1, minWidth: 160, height: 30 }}
                    placeholder="输入或粘贴中文、密码、短信验证码，回车发送到远端焦点处..."
                    value={pasteText}
                    disabled={!streaming || streamMode === "spectate"}
                    onChange={(e) => setPasteText(e.target.value)}
                    {...pasteIme.compositionProps}
                    onKeyDown={(e) => {
                      if (pasteIme.isImeEnterOrComposing(e)) return;
                      if (e.key === "Enter" && pasteText) {
                        e.preventDefault();
                        sendInsertText(pasteText);
                        setPasteText("");
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    style={{ height: 30, width: 30, padding: 0 }}
                    onClick={() => setMaskPasteInput((v) => !v)}
                    title={maskPasteInput ? "显示明文" : "隐藏为密码掩码"}
                    aria-label={maskPasteInput ? "显示明文" : "隐藏为密码掩码"}
                  >
                    {maskPasteInput ? <EyeOff size={13} /> : <Eye size={13} />}
                  </button>
                  {pasteText && (
                    <button
                      id="browser-send-inline-btn"
                      type="button"
                      className="ui-btn ui-btn-primary ui-btn-sm"
                      disabled={!streaming || streamMode === "spectate"}
                      onClick={() => {
                        sendInsertText(pasteText);
                        setPasteText("");
                      }}
                    >
                      <Send size={12} />
                      <span>发送</span>
                    </button>
                  )}
                  <button
                    id="browser-send-text-btn"
                    type="button"
                    className="ui-btn ui-btn-sm"
                    disabled={!streaming || streamMode === "spectate"}
                    onClick={() => void handlePasteClipboard()}
                    title="从剪贴板读取并直传到远端浏览器焦点处"
                  >
                    <ClipboardPaste size={13} />
                    <span>粘贴剪贴板</span>
                  </button>
                </div>
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
