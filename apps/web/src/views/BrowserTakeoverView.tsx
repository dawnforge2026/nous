import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { useImeCompositionGuard } from "../lib/ime.js";
import {
  ClipboardPaste,
  Eye,
  EyeOff,
  Globe,
  Loader2,
  MonitorPlay,
  RotateCw,
  Send,
  Square,
  Type,
} from "lucide-react";
import {
  claimBrowserTakeover,
  focusNodeBrowserTab,
  getHubApiToken,
  hubFetch,
  isCrossOriginHub,
  toWsUrl,
  type BotSummary,
  type BrowserLaunchMode,
  type BrowserProfileSummary,
  type BrowserSsoHealth,
  type BrowserStreamEvent,
  type BrowserStreamMode,
  type BrowserTabInfo,
  type BrowserTakeoverRecord,
  type NodeSummary,
  type SessionSummary,
} from "../lib/api.js";
import {
  detectLocalBrowserPlatform,
  mapRemoteKeyboardEvent,
  normalizeBrowserNavigateUrl,
  resolveInboundDeepLinkLeaseOwnership,
  shouldForwardThrottledMouseMove,
  shouldReleaseLeaseOnUnmount,
  type ActiveBrowserLeaseRef,
  type BrowserLeaseOwnership,
  type BrowserOsPlatform,
  type BrowserTakeoverRouteParams,
} from "../lib/browser-takeover-ux.js";
import { macDragRegionProps } from "../lib/platform.js";
import "../styles/views-v2.css";
import "../styles/studios-craft3.css";
import { readDesktopClipboardText } from "../lib/tauri-bridge.js";
import {
  buildMouseInputPayload,
  buildTouchInputPayload,
  formatRouteSig,
  isBrowserReadyNode,
  isSafeHttpUrl,
  normalizeRemotePlatform,
  type ActiveBotLeaseInfo,
} from "./browser-takeover/helpers.js";
import { BrowserSidebarPanel } from "./browser-takeover/BrowserSidebarPanel.js";
import {
  BrowserChromeToolbar,
  BrowserTopbar,
} from "./browser-takeover/BrowserToolbarAndTabs.js";
import {
  BrowserContextBanners,
  BrowserUnreadyDiagnostic,
} from "./browser-takeover/BrowserModalsAndBanners.js";
import { useBrowserActions } from "./browser-takeover/useBrowserActions.js";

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

/**
 * Paints a decoded browser frame onto `<canvas>` and sends the real end-to-end `ack` ONLY after
 * `ctx.drawImage(...)` actually executes. Returns `false` (and sends NO `ack`) if the canvas or
 * 2D rendering context is unavailable.
 */
export function drawBrowserFrameToCanvas(params: {
  canvas: HTMLCanvasElement | null;
  img: CanvasImageSource;
  width: number;
  height: number;
  ws: Pick<WebSocket, "readyState" | "send">;
  seq: number;
}): boolean {
  const { canvas, img, width, height, ws, seq } = params;
  if (!canvas) return false;
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return false;
  ctx.drawImage(img, 0, 0, width, height);

  // CRITICAL END-TO-END REAL ACK: sent ONLY after JPEG is painted onto <canvas>!
  const wsOpen = typeof WebSocket !== "undefined" ? WebSocket.OPEN : 1;
  if (ws.readyState === wsOpen) {
    ws.send(JSON.stringify({ type: "ack", seq }));
  }
  return true;
}

export const NON_RETRYABLE_BROWSER_WS_CLOSE_CODES = new Set<number>([1008, 4001, 4003, 4404]);

export function isNonRetryableBrowserWsClose(code: number, reason?: string): boolean {
  if (NON_RETRYABLE_BROWSER_WS_CLOSE_CODES.has(code)) {
    return true;
  }
  const normalizedReason = (reason ?? "").trim().toUpperCase();
  return (
    normalizedReason === "UNSUPPORTED_VIRTUAL_WS_PATH" ||
    normalizedReason === "INVALID_BROWSER_WS_PATH" ||
    normalizedReason === "DEVICE_REVOKED" ||
    normalizedReason === "PEER_REVOKED" ||
    normalizedReason === "FORBIDDEN_SCOPE"
  );
}

export function formatNonRetryableBrowserWsCloseMessage(code: number, reason?: string): string {
  const cleanReason = (reason ?? "").trim();
  const upperReason = cleanReason.toUpperCase();
  if (code === 4001 || upperReason === "DEVICE_REVOKED" || upperReason === "PEER_REVOKED") {
    return `远程画面连接已被拒绝或设备授权已吊销（code ${code}${cleanReason ? `: ${cleanReason}` : ""}），已停止自动重连，请重新配对或检查访问凭据。`;
  }
  if (code === 4003 || upperReason === "FORBIDDEN_SCOPE") {
    return `当前设备无权建立浏览器画面流（code ${code}${cleanReason ? `: ${cleanReason}` : ""}），已停止自动重连，请联系管理员检查权限范围。`;
  }
  if (
    code === 4404 ||
    upperReason === "UNSUPPORTED_VIRTUAL_WS_PATH" ||
    upperReason === "INVALID_BROWSER_WS_PATH"
  ) {
    return `远程 Hub 或中继代理不支持当前浏览器画面通道（code ${code}${cleanReason ? `: ${cleanReason}` : ""}），已停止自动重连，请检查服务版本或节点档案参数。`;
  }
  return `远程画面连接因策略或协议限制已关闭（code ${code}${cleanReason ? `: ${cleanReason}` : ""}），已停止自动重连，请检查权限或节点状态后手动重试。`;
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

  // Rail & profiles state
  const [railOpen, setRailOpen] = useState(false);
  const [openTakeovers, setOpenTakeovers] = useState<BrowserTakeoverRecord[]>(pendingTakeovers);
  const [profiles, setProfiles] = useState<BrowserProfileSummary[]>([]);
  const [profilesLoading, setProfilesLoading] = useState(false);

  // Tabs & Navigation
  const [tabs, setTabs] = useState<BrowserTabInfo[]>([]);
  const [currentUrl, setCurrentUrl] = useState("https://example.com");
  const [urlInput, setUrlInput] = useState("https://example.com");
  const [urlError, setUrlError] = useState<string | null>(null);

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
  const [runSsoProbeOnComplete, setRunSsoProbeOnComplete] = useState(false);
  const [launchModeOverride, setLaunchModeOverride] = useState<BrowserLaunchMode | null>(null);

  // Bottom IME/OTP/Password helper bar & hidden IME anchor
  const [pasteText, setPasteText] = useState("");
  const [maskPasteInput, setMaskPasteInput] = useState(false);
  const [imeAnchorPos, setImeAnchorPos] = useState<{ left: number; top: number }>({
    left: 16,
    top: 16,
  });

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

  const activeTab = useMemo(() => tabs.find((t) => t.active) ?? tabs[0] ?? null, [tabs]);

  const activeLaunchMode = useMemo<BrowserLaunchMode | null>(() => {
    if (launchModeOverride) return launchModeOverride;
    if (leaseId) {
      const leaseMatch = selectedProfile?.leases?.find((l) => l.leaseId === leaseId);
      if (leaseMatch?.launchMode) return leaseMatch.launchMode;
    }
    if (selectedProfile?.launchMode) return selectedProfile.launchMode;
    if (activeTakeover?.launchMode) return activeTakeover.launchMode;
    const anyLeaseMode = selectedProfile?.leases?.find((l) => l.launchMode)?.launchMode;
    return anyLeaseMode ?? null;
  }, [launchModeOverride, leaseId, selectedProfile, activeTakeover]);

  const activeBotLease = useMemo<ActiveBotLeaseInfo | null>(() => {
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
          prev &&
          (prev.includes("意外断开") ||
            prev.includes("正在重连") ||
            prev.includes("重连当前画面") ||
            prev.includes("已停止自动重连"))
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
            img.onload = null;
            img.onerror = null;
            if (wsRef.current !== ws) return;
            const painted = drawBrowserFrameToCanvas({
              canvas: canvasRef.current,
              img,
              width: dw,
              height: dh,
              ws,
              seq,
            });
            if (!painted) return;

            setStatusMsg((prev) => (prev && prev.includes("解码异常") ? null : prev));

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
            img.onload = null;
            img.onerror = null;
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

      ws.onclose = (ev) => {
        if (wsRef.current !== ws) return;
        setStreaming(false);
        setConnecting(false);
        if (!closedManuallyRef.current && lastStreamOptsRef.current) {
          const closeCode = typeof ev?.code === "number" ? ev.code : 1006;
          const closeReason = typeof ev?.reason === "string" ? ev.reason : "";
          if (isNonRetryableBrowserWsClose(closeCode, closeReason)) {
            clearReconnectTimer();
            reconnectAttemptRef.current = 0;
            setStatusMsg(formatNonRetryableBrowserWsCloseMessage(closeCode, closeReason));
            return;
          }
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

  const actions = useBrowserActions({
    hubUrl,
    nodeId,
    profileId,
    leaseId,
    streaming,
    streamMode,
    currentUrl,
    urlInput,
    runSsoProbeOnComplete,
    activeTakeover,
    selectedProfile,
    activeBotLease,
    nodeById,
    activeLeaseRef,
    urlEditingRef,
    setOpenTakeovers,
    setProfiles,
    setProfilesLoading,
    setTabs,
    setCurrentUrl,
    setUrlInput,
    setUrlError,
    setLeaseId,
    setActiveTakeoverId,
    setStatusMsg,
    setSsoHealth,
    syncRouteParams,
    sendSetMode,
    startStream,
    focusCanvasImeTrap,
    handleOpenProfile: (target, opts) => handleOpenProfile(target, opts),
    onRefreshInbox,
    onRefreshSessions,
    onLaunchModeChanged: (nextMode) => setLaunchModeOverride(nextMode),
  });

  const { refreshTakeovers, refreshProfiles, refreshTabs, tabsBusy, setTabsBusy } = actions;

  // Keep openTakeovers synced with inbox prop + poll open takeovers
  useEffect(() => {
    setOpenTakeovers((prev) => {
      if (pendingTakeovers.length === 0 && prev.length === 0) return prev;
      return pendingTakeovers;
    });
  }, [pendingTakeovers]);

  useEffect(() => {
    const ac = new AbortController();
    void refreshTakeovers(ac.signal);
    return () => ac.abort();
  }, [refreshTakeovers, takeoverEventTick]);

  useEffect(() => {
    if (selectedNode?.platform) {
      setRemotePlatform(normalizeRemotePlatform(selectedNode.platform));
    }
  }, [selectedNode?.platform]);

  useEffect(() => {
    const ac = new AbortController();
    if (nodeId && nodeOnline && browserCapable) {
      void refreshProfiles(nodeId, ac.signal);
    } else {
      setProfiles([]);
    }
    return () => ac.abort();
  }, [nodeId, nodeOnline, browserCapable, takeoverEventTick, refreshProfiles]);

  useEffect(() => {
    const ac = new AbortController();
    if (nodeId && profileId.trim() && nodeOnline && browserCapable) {
      void refreshTabs(nodeId, profileId, ac.signal);
    } else {
      setTabs([]);
    }
    return () => ac.abort();
  }, [nodeId, profileId, nodeOnline, browserCapable, takeoverEventTick, refreshTabs]);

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

  useEffect(() => {
    setLaunchModeOverride(null);
  }, [nodeId, profileId]);

  useEffect(() => {
    const hasCheckUrl = Boolean(activeTakeover?.checkUrl || selectedProfile?.meta?.checkUrl);
    setRunSsoProbeOnComplete(hasCheckUrl);
  }, [activeTakeover?.id, activeTakeover?.checkUrl, selectedProfile?.meta?.checkUrl]);

  // Blur hidden IME trap immediately whenever leaving interactive streaming so Cmd/Ctrl+K never traps focus
  useEffect(() => {
    if ((!streaming || streamMode !== "interactive") && document.activeElement === imeInputRef.current) {
      imeInputRef.current?.blur();
    }
  }, [streaming, streamMode]);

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

      if (!target.status || target.status === "waiting_human") {
        try {
          await claimBrowserTakeover(hubUrl, target.takeoverId);
          void refreshTakeovers();
          onRefreshInbox?.();
        } catch {
          // May already be claimed in_progress
        }
      }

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

  // Ad-hoc lease creation site #1: open profile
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

  // Ad-hoc lease creation site #2: new tab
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
    const payload = buildMouseInputPayload(
      eventType,
      e,
      canvas.getBoundingClientRect(),
      deviceSizeRef.current,
    );
    ws.send(JSON.stringify(payload));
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
    sendMouse("mouseReleased", e);
  }

  // Throttled (16ms, ~60Hz) mouseMove forwarding so hover menus & slider drags feel fluid on remote Chrome
  function handleCanvasMouseMove(e: React.MouseEvent<HTMLCanvasElement>) {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (streamModeRef.current === "spectate") return;
    const now = Date.now();
    if (!shouldForwardThrottledMouseMove(lastMouseMoveAtRef.current, now)) return;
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
    const sourceTouches = eventType === "touchEnd" ? e.changedTouches : e.touches;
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
    const payload = buildTouchInputPayload(
      eventType,
      sourceTouches,
      canvas.getBoundingClientRect(),
      deviceSizeRef.current,
    );
    ws.send(JSON.stringify(payload));
  }

  function handleHiddenImeKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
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

  const hasReconnectableLease = Boolean(leaseId || activeTakeoverId || activeLeaseRef.current);

  return (
    <div className="browser-takeover-root">
      <BrowserTopbar
        dragProps={dragProps}
        topBarLeftInset={topBarLeftInset}
        openTakeoverCount={openTakeovers.length}
        onToggleRail={() => setRailOpen((v) => !v)}
        nodes={nodes}
        nodeId={nodeId}
        onSelectNode={(nextNodeId) => {
          userSelectedNodeRef.current = true;
          stopStream();
          releaseOwnedLeaseIfNeeded(true);
          setLeaseId(null);
          setActiveTakeoverId(null);
          setTabs([]);
          setStatusMsg(null);
          setNodeId(nextNodeId);
        }}
        streaming={streaming}
        connecting={connecting}
        streamMode={streamMode}
        fps={fps}
        latencyMs={latencyMs}
        resolution={resolution}
        profileId={profileId}
      />

      <div className="browser-takeover-body">
        <BrowserSidebarPanel
          hubUrl={hubUrl}
          nodeId={nodeId}
          nodeOnline={Boolean(nodeOnline)}
          browserCapable={browserCapable}
          connecting={connecting}
          railOpen={railOpen}
          onCloseRail={() => setRailOpen(false)}
          openTakeovers={openTakeovers}
          activeTakeoverId={activeTakeover?.id ?? null}
          botById={botById}
          nodeById={nodeById}
          onRefreshTakeovers={() => refreshTakeovers()}
          onActivateTakeover={(target) => activateTakeover(target)}
          profiles={profiles}
          profilesLoading={profilesLoading}
          profileId={profileId}
          currentUrl={currentUrl}
          urlInput={urlInput}
          onRefreshProfiles={(targetNodeId) => refreshProfiles(targetNodeId)}
          onOpenProfile={(targetProfileId, opts) => handleOpenProfile(targetProfileId, opts)}
          onSsoHealth={setSsoHealth}
          onStatusMsg={setStatusMsg}
        />

        <section className="browser-stage">
          {selectedNode && (!nodeOnline || !browserCapable) ? (
            <BrowserUnreadyDiagnostic
              hubUrl={hubUrl}
              selectedNode={selectedNode}
              nodeOnline={Boolean(nodeOnline)}
              browserCapable={browserCapable}
              chromiumAvailable={chromiumAvailable}
              onRefreshNodes={onRefreshNodes}
            />
          ) : (
            <>
              <BrowserContextBanners
                activeTakeover={activeTakeover}
                activeTakeoverBotName={activeTakeoverBotName}
                onOpenSession={onOpenSession}
                runSsoProbeOnComplete={runSsoProbeOnComplete}
                onChangeRunSsoProbe={setRunSsoProbeOnComplete}
                resolvingTakeover={actions.resolvingTakeover}
                onCompleteTakeover={actions.handleCompleteTakeover}
                onCancelTakeover={actions.handleCancelTakeover}
                streamMode={streamMode}
                activeBotLease={activeBotLease}
                spectatedBotName={spectatedBotName}
                interactiveLockedByOther={interactiveLockedByOther}
                interruptingBot={actions.interruptingBot}
                onInterruptBotAndTakeover={actions.handleInterruptBotAndTakeover}
                pausedBotCount={pausedBotCount}
                statusMsg={statusMsg}
                ssoHealth={ssoHealth}
              />

              <div className="browser-chrome-shell">
                <BrowserChromeToolbar
                  profileId={profileId}
                  tabs={tabs}
                  tabsBusy={tabsBusy}
                  nodeOnline={Boolean(nodeOnline)}
                  browserCapable={browserCapable}
                  streaming={streaming}
                  streamMode={streamMode}
                  navBusy={actions.navBusy}
                  urlInput={urlInput}
                  currentUrl={currentUrl}
                  urlError={urlError}
                  onFocusTab={actions.handleFocusTab}
                  onCloseTab={actions.handleCloseTab}
                  onNewTab={handleNewTab}
                  onNavigateAction={actions.handleNavigateAction}
                  onUrlSubmit={actions.handleUrlSubmit}
                  onUrlFocus={() => {
                    urlEditingRef.current = true;
                  }}
                  onUrlBlur={() => {
                    urlEditingRef.current = false;
                  }}
                  onUrlChange={(value) => {
                    urlEditingRef.current = true;
                    setUrlInput(value);
                    if (urlError) setUrlError(null);
                  }}
                  onUrlEscape={() => {
                    urlEditingRef.current = false;
                    setUrlError(null);
                    setUrlInput(currentUrl);
                    focusCanvasImeTrap();
                  }}
                  launchMode={activeLaunchMode}
                  hasGraphicalDesktop={selectedProfile?.hasGraphicalDesktop}
                  modeActionBusy={actions.modeActionBusy}
                  onFocusWindow={actions.handleFocusBrowserWindow}
                  onEscalateHeaded={actions.handleEscalateHeadedMode}
                  connectionControls={
                    !streaming ? (
                      <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                        {hasReconnectableLease && (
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
                              <Loader2 size={13} className="nous-spin" />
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
                            hasReconnectableLease ? "ui-btn-subtle" : "ui-btn-primary"
                          } ui-btn-sm`}
                          disabled={!canStartTakeover}
                          onClick={() => void handleOpenProfile(profileId, { initialUrl: urlInput })}
                        >
                          {connecting ? (
                            <Loader2 size={13} className="nous-spin" />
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
                        className="ui-btn ui-btn-subtle ui-btn-sm"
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
                    )
                  }
                />

                {/* Live Canvas Stage with Theme-Aware Calm Empty State */}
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
                          <Loader2 size={20} className="nous-spin" />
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
                      className="ui-btn ui-btn-selected ui-btn-sm"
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
                    className="ui-btn ui-btn-subtle ui-btn-sm"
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
