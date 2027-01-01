import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Camera,
  CheckCircle2,
  Eye,
  EyeOff,
  Home,
  Layers,
  Loader2,
  Lock,
  MousePointerClick,
  Play,
  Radio,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Square,
  Terminal,
  Type,
  Workflow,
  XCircle,
} from "lucide-react";
import "../../styles/studios-craft3.css";
import { HubApiError, type NodeSummary } from "../../lib/api.js";
import {
  buildMobileStreamWsUrl,
  captureNodeMobileScreenshot,
  captureNodeMobileSnapshot,
  computeOverlayLabelTypography,
  fetchMobileFlows,
  fetchNodeMobileCapabilities,
  fetchNodeMobileDevices,
  flattenMobileA11yTree,
  formatMobileNodeLabel,
  resolveSafeMobileScreenshotUrl,
  runNodeMobileAction,
  runNodeMobileFlow,
  type MobileCuaActionName,
  type MobileCuaActionRequest,
  type MobileCuaCapabilities,
  type MobileCuaDeviceInfo,
  type MobileCuaElementNode,
  type MobileCuaFlowRunResult,
  type MobileCuaFlowSummary,
  type MobileCuaMaterializedScreenshot,
  type MobileCuaPlatform,
  type MobileCuaSnapshotResult,
  type MobileCuaStreamServerMessage,
} from "../../lib/mobile-cua-api.js";
import { useImeCompositionGuard } from "../../lib/ime.js";
import { copyTextToClipboard } from "../../lib/platform.js";

export interface MobileAuditEntry {
  id: string;
  timestamp: number;
  action: string;
  target: string;
  latencyMs: number;
  ok: boolean;
  code?: string;
  detail?: string;
}

export interface MobileCuaDeckProps {
  hubUrl: string;
  nodeId: string;
  selectedNode?: NodeSummary | null;
  /** Optional deterministic fixtures for SSR and unit tests. */
  initialCapabilities?: MobileCuaCapabilities | null;
  initialDevices?: MobileCuaDeviceInfo[];
  initialSelectedDeviceId?: string;
  initialSnapshot?: MobileCuaSnapshotResult | null;
  initialScreenshot?: MobileCuaMaterializedScreenshot | null;
  initialFlows?: MobileCuaFlowSummary[];
  initialErrorCode?: string | null;
  initialErrorMessage?: string | null;
  /** Optional WebSocket factory override for deterministic unit testing. */
  webSocketFactory?: (url: string) => WebSocket;
}

const MOBILE_PLATFORM_LABELS: Record<MobileCuaPlatform, string> = {
  android: "Android",
  ios: "iOS",
  harmony: "HarmonyOS",
};

function formatMobilePlatformLabel(platform: MobileCuaPlatform): string {
  return MOBILE_PLATFORM_LABELS[platform] ?? platform;
}

function extractMobileError(err: unknown): { code: string; message: string } {
  if (err instanceof HubApiError) {
    return { code: err.code ?? `HTTP_${err.status}`, message: err.message };
  }
  if (err instanceof Error) {
    const match = /^\[?([A-Z0-9_]{3,})\]?[:\s]+([\s\S]*)$/.exec(err.message.trim());
    if (match?.[1]) {
      return { code: match[1], message: match[2]?.trim() || err.message };
    }
    return { code: "MOBILE_CUA_ERROR", message: err.message };
  }
  return { code: "MOBILE_CUA_ERROR", message: String(err) };
}

export interface MobileFrameDecodeImage {
  onload: HTMLImageElement["onload"] | (() => void) | null;
  onerror: HTMLImageElement["onerror"] | (() => void) | null;
  src: string;
  naturalWidth?: number;
  naturalHeight?: number;
}

/**
 * Decodes a mobile live-stream frame onto `<canvas>`, enforcing the strict real-`ack` invariant:
 * - Sends real frame acknowledgement ONLY after `ctx.drawImage(...)` completes.
 * - Cleans up `onload`/`onerror` references in both success and failure paths.
 * - On corrupt/undecodable frames (`img.onerror`), releases state and surfaces an error cleanly
 *   without fabricating a synthetic `ack` or stalling subsequent frames.
 */
export function decodeMobileStreamFrame(params: {
  msg: {
    seq: number;
    mimeType?: string;
    dataBase64: string;
    width?: number;
    height?: number;
  };
  ws: Pick<WebSocket, "readyState" | "send">;
  isCurrentSocket: () => boolean;
  getCanvas: () => HTMLCanvasElement | null;
  onFrameRendered: (dims: { width: number; height: number }) => void;
  onFrameDecodeError: (message: string) => void;
  createImage?: () => MobileFrameDecodeImage;
}): MobileFrameDecodeImage {
  const {
    msg,
    ws,
    isCurrentSocket,
    getCanvas,
    onFrameRendered,
    onFrameDecodeError,
    createImage = () => new Image(),
  } = params;

  const img = createImage();
  const seq = msg.seq;

  const cleanup = () => {
    img.onload = null;
    img.onerror = null;
  };

  img.onload = () => {
    cleanup();
    if (!isCurrentSocket()) return;
    const canvas = getCanvas();
    if (!canvas) return;
    const w = msg.width || img.naturalWidth || 720;
    const h = msg.height || img.naturalHeight || 1280;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(img as CanvasImageSource, 0, 0, w, h);
    onFrameRendered({ width: w, height: h });
    // Strict real-ack invariant: send ack ONLY after drawImage() completes!
    const wsOpen = typeof WebSocket !== "undefined" ? WebSocket.OPEN : 1;
    if (isCurrentSocket() && ws.readyState === wsOpen) {
      ws.send(JSON.stringify({ type: "ack", seq }));
    }
  };

  img.onerror = () => {
    cleanup();
    if (!isCurrentSocket()) return;
    // Never fabricate a real ack on corrupt/undecodable frames; release handlers and surface error cleanly
    onFrameDecodeError("移动端画面帧解码异常，正在等待下一帧或可重新开启实时画面。");
  };

  img.src = `data:${msg.mimeType || "image/jpeg"};base64,${msg.dataBase64}`;
  return img;
}

export function MobileCuaDeck({
  hubUrl,
  nodeId,
  selectedNode = null,
  initialCapabilities,
  initialDevices,
  initialSelectedDeviceId,
  initialSnapshot,
  initialScreenshot,
  initialFlows,
  initialErrorCode = null,
  initialErrorMessage = null,
  webSocketFactory,
}: MobileCuaDeckProps) {
  const hasFixtures =
    initialCapabilities !== undefined ||
    initialDevices !== undefined ||
    initialSnapshot !== undefined ||
    initialScreenshot !== undefined ||
    initialFlows !== undefined ||
    initialErrorCode !== null;

  const [capabilities, setCapabilities] = useState<MobileCuaCapabilities | null>(
    () => initialCapabilities ?? selectedNode?.capabilities.mobileCua ?? null,
  );
  const [devices, setDevices] = useState<MobileCuaDeviceInfo[]>(() => initialDevices ?? []);
  const [platformFilter, setPlatformFilter] = useState<"all" | MobileCuaPlatform>("all");
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>(
    () => initialSelectedDeviceId ?? initialDevices?.[0]?.deviceId ?? "",
  );
  const [snapshot, setSnapshot] = useState<MobileCuaSnapshotResult | null>(() => initialSnapshot ?? null);
  const [screenshot, setScreenshot] = useState<MobileCuaMaterializedScreenshot | null>(
    () => initialScreenshot ?? null,
  );
  const [flows, setFlows] = useState<MobileCuaFlowSummary[]>(() => initialFlows ?? []);

  const [loadingDeck, setLoadingDeck] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [runningFlowSlug, setRunningFlowSlug] = useState<string | null>(null);
  const [flowInputsBySlug, setFlowInputsBySlug] = useState<Record<string, Record<string, string>>>({});
  const [lastFlowResult, setLastFlowResult] = useState<MobileCuaFlowRunResult | null>(null);

  const [showOverlay, setShowOverlay] = useState(true);
  const [selectedRef, setSelectedRef] = useState<string | null>(null);
  const [hoveredRef, setHoveredRef] = useState<string | null>(null);
  const [nodeSearch, setNodeSearch] = useState("");
  const [typeTextDraft, setTypeTextDraft] = useState("");
  const [errorCode, setErrorCode] = useState<string | null>(initialErrorCode);
  const [errorMessage, setErrorMessage] = useState<string | null>(initialErrorMessage);
  const [auditLogs, setAuditLogs] = useState<MobileAuditEntry[]>([]);

  // Live stream state (strict real-ack ONLY after canvas drawImage completes)
  const [streamStatus, setStreamStatus] = useState<"idle" | "connecting" | "live" | "error">("idle");
  const [streamError, setStreamError] = useState<string | null>(null);
  const [frameSize, setFrameSize] = useState<{ width: number; height: number } | null>(null);
  const [frameCount, setFrameCount] = useState(0);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const activeFrameImgRef = useRef<MobileFrameDecodeImage | null>(null);
  const deckAbortRef = useRef<AbortController | null>(null);
  const deckSeqRef = useRef(0);
  const selectedDeviceIdRef = useRef(selectedDeviceId);
  selectedDeviceIdRef.current = selectedDeviceId;

  const textIme = useImeCompositionGuard();

  const appendAudit = useCallback((entry: Omit<MobileAuditEntry, "id" | "timestamp">) => {
    setAuditLogs((prev) => [
      {
        ...entry,
        id: `mcua_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        timestamp: Date.now(),
      },
      ...prev.slice(0, 39),
    ]);
  }, []);

  const stopLiveStream = useCallback(() => {
    const pendingImg = activeFrameImgRef.current;
    activeFrameImgRef.current = null;
    if (pendingImg) {
      pendingImg.onload = null;
      pendingImg.onerror = null;
    }
    const activeWs = wsRef.current;
    wsRef.current = null;
    if (activeWs) {
      try {
        activeWs.close(1000, "viewer_stopped");
      } catch {
        // ignore close errors
      }
    }
    setStreamStatus("idle");
    setStreamError(null);
  }, []);

  useEffect(() => () => stopLiveStream(), [stopLiveStream]);

  const startLiveStream = useCallback(
    (targetDeviceId: string) => {
      if (!hubUrl || !nodeId || !targetDeviceId) return;
      stopLiveStream();
      setStreamStatus("connecting");
      setStreamError(null);
      setFrameCount(0);

      const wsUrl = buildMobileStreamWsUrl(hubUrl, nodeId, targetDeviceId, {
        maxFps: 5,
        quality: 72,
        maxWidth: 720,
        format: "jpeg",
      });
      const ws = webSocketFactory ? webSocketFactory(wsUrl) : new WebSocket(wsUrl);
      wsRef.current = ws;

      // Attach onmessage immediately before open to avoid immediate-frame race
      ws.onmessage = (event: MessageEvent) => {
        if (wsRef.current !== ws) return;
        let msg: MobileCuaStreamServerMessage;
        try {
          msg = JSON.parse(String(event.data)) as MobileCuaStreamServerMessage;
        } catch {
          return;
        }

        if (msg.type === "hello") {
          setStreamStatus("live");
          setStreamError(null);
          return;
        }

        if (msg.type === "error") {
          setStreamStatus("error");
          setStreamError(msg.message || msg.code || "Mobile stream error");
          return;
        }

        if (msg.type === "closed") {
          if (wsRef.current === ws) {
            wsRef.current = null;
            setStreamStatus("idle");
          }
          return;
        }

        if (msg.type === "frame") {
          const prevImg = activeFrameImgRef.current;
          if (prevImg) {
            prevImg.onload = null;
            prevImg.onerror = null;
          }
          const img = decodeMobileStreamFrame({
            msg,
            ws,
            isCurrentSocket: () => wsRef.current === ws,
            getCanvas: () => canvasRef.current,
            onFrameRendered: (dims) => {
              if (activeFrameImgRef.current === img) {
                activeFrameImgRef.current = null;
              }
              setFrameSize(dims);
              setFrameCount((n) => n + 1);
              setStreamStatus("live");
              setStreamError(null);
            },
            onFrameDecodeError: (errorText) => {
              if (activeFrameImgRef.current === img) {
                activeFrameImgRef.current = null;
              }
              setStreamError(errorText);
            },
          });
          activeFrameImgRef.current = img;
        }
      };

      ws.onerror = () => {
        if (wsRef.current !== ws) return;
        setStreamStatus("error");
        setStreamError("移动端实时画面连接中断");
      };

      ws.onclose = () => {
        if (wsRef.current !== ws) return;
        wsRef.current = null;
        setStreamStatus((prev) => (prev === "error" ? "error" : "idle"));
      };
    },
    [hubUrl, nodeId, stopLiveStream, webSocketFactory],
  );

  const captureDeviceState = useCallback(
    async (targetDeviceId: string, opts?: { silent?: boolean }) => {
      if (!hubUrl || !nodeId || !targetDeviceId) return;
      setCapturing(true);
      const started = performance.now();
      try {
        const [snapRes, shotRes] = await Promise.allSettled([
          captureNodeMobileSnapshot(hubUrl, nodeId, {
            deviceId: targetDeviceId,
            maxDepth: 12,
            interactiveOnly: true,
          }),
          captureNodeMobileScreenshot(hubUrl, nodeId, {
            deviceId: targetDeviceId,
            format: "jpeg",
            quality: 80,
            maxWidth: 1080,
          }),
        ]);
        const latencyMs = Math.round(performance.now() - started);

        if (snapRes.status === "fulfilled") {
          setSnapshot(snapRes.value);
          appendAudit({
            action: "snapshot",
            target: targetDeviceId,
            latencyMs,
            ok: true,
            detail: `${snapRes.value.nodeCount} AX nodes`,
          });
        } else {
          const info = extractMobileError(snapRes.reason);
          appendAudit({
            action: "snapshot",
            target: targetDeviceId,
            latencyMs,
            ok: false,
            code: info.code,
            detail: info.message,
          });
          if (!opts?.silent) toast.error(`${info.code}: ${info.message}`);
        }

        if (shotRes.status === "fulfilled") {
          setScreenshot(shotRes.value);
          appendAudit({
            action: "screenshot",
            target: targetDeviceId,
            latencyMs,
            ok: true,
            detail: shotRes.value.imageSizePx
              ? `${shotRes.value.imageSizePx.width}x${shotRes.value.imageSizePx.height}`
              : `${shotRes.value.byteSize} B`,
          });
        } else {
          const info = extractMobileError(shotRes.reason);
          appendAudit({
            action: "screenshot",
            target: targetDeviceId,
            latencyMs,
            ok: false,
            code: info.code,
            detail: info.message,
          });
          if (!opts?.silent && snapRes.status === "fulfilled") {
            toast.warning(`${info.code}: ${info.message}`);
          }
        }
      } finally {
        setCapturing(false);
      }
    },
    [hubUrl, nodeId, appendAudit],
  );

  const loadMobileDeck = useCallback(
    async (opts?: { refreshCaps?: boolean }) => {
      if (!hubUrl || !nodeId) return;
      deckAbortRef.current?.abort();
      const ctrl = new AbortController();
      deckAbortRef.current = ctrl;
      const seq = ++deckSeqRef.current;

      setLoadingDeck(true);
      setErrorCode(null);
      setErrorMessage(null);
      try {
        const [caps, flowsRes] = await Promise.all([
          fetchNodeMobileCapabilities(hubUrl, nodeId, {
            refresh: opts?.refreshCaps,
            signal: ctrl.signal,
          }),
          fetchMobileFlows(hubUrl, ctrl.signal).catch(() => ({ flows: [] })),
        ]);
        if (seq !== deckSeqRef.current) return;
        setCapabilities(caps);
        setFlows(flowsRes.flows);

        if (!caps.available) {
          setDevices([]);
          setSelectedDeviceId("");
          setSnapshot(null);
          setScreenshot(null);
          return;
        }

        const devRes = await fetchNodeMobileDevices(hubUrl, nodeId, {
          includeOffline: true,
          signal: ctrl.signal,
        });
        if (seq !== deckSeqRef.current) return;
        setDevices(devRes.devices);

        const stillExists = devRes.devices.find((d) => d.deviceId === selectedDeviceIdRef.current);
        const preferred =
          stillExists ??
          devRes.devices.find((d) => d.state === "online" || d.state === "booted") ??
          devRes.devices[0] ??
          null;

        if (preferred) {
          setSelectedDeviceId(preferred.deviceId);
          if (preferred.state === "online" || preferred.state === "booted") {
            await captureDeviceState(preferred.deviceId, { silent: true });
          }
        } else {
          setSelectedDeviceId("");
          setSnapshot(null);
          setScreenshot(null);
        }
      } catch (err) {
        if (ctrl.signal.aborted || seq !== deckSeqRef.current) return;
        const info = extractMobileError(err);
        setErrorCode(info.code);
        setErrorMessage(info.message);
      } finally {
        if (seq === deckSeqRef.current) {
          setLoadingDeck(false);
        }
      }
    },
    [hubUrl, nodeId, captureDeviceState],
  );

  useEffect(() => {
    if (hasFixtures) return;
    stopLiveStream();
    setSelectedRef(null);
    setHoveredRef(null);
    void loadMobileDeck();
    return () => {
      deckAbortRef.current?.abort();
    };
  }, [hasFixtures, nodeId, hubUrl, loadMobileDeck, stopLiveStream]);

  const visibleDevices = useMemo(
    () => (platformFilter === "all" ? devices : devices.filter((d) => d.platform === platformFilter)),
    [devices, platformFilter],
  );

  const selectedDevice = useMemo(
    () => devices.find((d) => d.deviceId === selectedDeviceId) ?? null,
    [devices, selectedDeviceId],
  );

  const deviceOnline =
    selectedDevice !== null && (selectedDevice.state === "online" || selectedDevice.state === "booted");

  const flattenedNodes = useMemo(
    () => (snapshot ? flattenMobileA11yTree(snapshot.tree) : []),
    [snapshot],
  );

  const nodeByRef = useMemo(() => {
    const map = new Map<string, MobileCuaElementNode>();
    for (const item of flattenedNodes) {
      map.set(item.node.ref, item.node);
    }
    return map;
  }, [flattenedNodes]);

  const filteredNodes = useMemo(() => {
    const q = nodeSearch.trim().toLowerCase();
    if (!q) return flattenedNodes;
    return flattenedNodes.filter(({ node }) => {
      const hay = `${node.ref} ${node.role} ${node.text ?? ""} ${node.contentDesc ?? ""} ${node.resourceId ?? ""} ${node.accessibilityId ?? ""}`.toLowerCase();
      return hay.includes(q);
    });
  }, [flattenedNodes, nodeSearch]);

  const selectedElement = selectedRef ? (nodeByRef.get(selectedRef) ?? null) : null;
  const selectedIsPassword = Boolean(selectedElement?.isPassword);

  const safeScreenshotUrl = useMemo(
    () => resolveSafeMobileScreenshotUrl(hubUrl, screenshot?.downloadUrl),
    [hubUrl, screenshot?.downloadUrl],
  );

  const stageSize = useMemo(() => {
    if (snapshot?.screenSize?.width && snapshot?.screenSize?.height) {
      return { width: snapshot.screenSize.width, height: snapshot.screenSize.height };
    }
    if (selectedDevice?.screenSize?.width && selectedDevice?.screenSize?.height) {
      return { width: selectedDevice.screenSize.width, height: selectedDevice.screenSize.height };
    }
    if (frameSize) return frameSize;
    if (screenshot?.imageSizePx) return screenshot.imageSizePx;
    return { width: 1080, height: 1920 };
  }, [snapshot, selectedDevice, frameSize, screenshot]);

  const overlayTypography = useMemo(
    () => computeOverlayLabelTypography(stageSize.width),
    [stageSize.width],
  );

  const overlayNodes = useMemo(
    () =>
      flattenedNodes
        .map((item) => item.node)
        .filter((node) => node.bounds && node.bounds.width > 0 && node.bounds.height > 0)
        .slice(0, 80),
    [flattenedNodes],
  );

  const executeMobileAction = useCallback(
    async (
      req: Omit<MobileCuaActionRequest, "deviceId">,
      opts?: { targetLabel?: string },
    ) => {
      if (!hubUrl || !nodeId || !selectedDeviceId) return;
      const busyKey = `${req.action}:${opts?.targetLabel ?? req.target ?? ""}`;
      setActionBusy(busyKey);
      const started = performance.now();
      const targetLabel = opts?.targetLabel ?? req.target ?? req.key ?? req.direction ?? selectedDeviceId;
      try {
        const res = await runNodeMobileAction(hubUrl, nodeId, {
          ...req,
          deviceId: selectedDeviceId,
          finalObserve: streamStatus === "live" ? "delta_snapshot" : "snapshot",
        });
        const latencyMs = Math.round(performance.now() - started);
        const safeDetail =
          req.action === "type_text"
            ? `[redacted text, ${(req.text ?? "").length} chars]`
            : res.detail;
        appendAudit({
          action: req.action,
          target: targetLabel,
          latencyMs,
          ok: res.ok,
          detail: safeDetail,
        });
        if (res.finalSnapshot) {
          setSnapshot(res.finalSnapshot);
        }
        if (res.finalScreenshot) {
          setScreenshot(res.finalScreenshot);
        }
        if (res.ok) {
          toast.success(`已执行 ${req.action} (${targetLabel})`);
        } else {
          toast.warning(`${req.action} 返回未完成`);
        }
      } catch (err) {
        const latencyMs = Math.round(performance.now() - started);
        const info = extractMobileError(err);
        appendAudit({
          action: req.action,
          target: targetLabel,
          latencyMs,
          ok: false,
          code: info.code,
          detail: info.message,
        });
        toast.error(`${info.code}: ${info.message}`);
      } finally {
        setActionBusy(null);
      }
    },
    [hubUrl, nodeId, selectedDeviceId, streamStatus, appendAudit],
  );

  const handleSurfaceClick = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      if (!deviceOnline || actionBusy !== null) return;
      const rect = e.currentTarget.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
      void executeMobileAction(
        {
          action: "tap",
          point: {
            x: Number(nx.toFixed(4)),
            y: Number(ny.toFixed(4)),
            space: "screen_norm",
          },
        },
        { targetLabel: `(${Math.round(nx * 100)}%, ${Math.round(ny * 100)}%)` },
      );
    },
    [deviceOnline, actionBusy, executeMobileAction],
  );

  const handleTypeTextSubmit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (selectedIsPassword || !deviceOnline || !typeTextDraft || actionBusy !== null) return;
      const payload = typeTextDraft;
      setTypeTextDraft("");
      await executeMobileAction(
        {
          action: "type_text",
          ...(selectedElement ? { target: selectedElement.ref } : {}),
          ...(snapshot?.snapshotId ? { snapshotId: snapshot.snapshotId } : {}),
          text: payload,
        },
        { targetLabel: selectedElement?.ref ?? "focused" },
      );
    },
    [selectedIsPassword, deviceOnline, typeTextDraft, actionBusy, executeMobileAction, selectedElement, snapshot],
  );

  const handleRunFlow = useCallback(
    async (flow: MobileCuaFlowSummary) => {
      if (!hubUrl || !nodeId || !selectedDeviceId || runningFlowSlug) return;
      setRunningFlowSlug(flow.slug);
      const started = performance.now();
      const rawInputs = flowInputsBySlug[flow.slug] ?? {};
      const parsedInputs: Record<string, string | number | boolean> = {};
      for (const field of flow.inputs ?? []) {
        const val = rawInputs[field.key] ?? (field.defaultValue !== undefined ? String(field.defaultValue) : "");
        if (val === "") continue;
        if (field.type === "number") {
          const num = Number(val);
          if (Number.isFinite(num)) parsedInputs[field.key] = num;
        } else if (field.type === "boolean") {
          parsedInputs[field.key] = val === "true";
        } else {
          parsedInputs[field.key] = val;
        }
      }

      try {
        const res = await runNodeMobileFlow(hubUrl, nodeId, flow.slug, {
          deviceId: selectedDeviceId,
          ...(Object.keys(parsedInputs).length > 0 ? { inputs: parsedInputs } : {}),
          finalObserve: "snapshot",
        });
        const latencyMs = Math.round(performance.now() - started);
        setLastFlowResult(res);
        if (res.finalSnapshot) setSnapshot(res.finalSnapshot);
        if (res.finalScreenshot) setScreenshot(res.finalScreenshot);
        appendAudit({
          action: `flow:${flow.slug}`,
          target: selectedDeviceId,
          latencyMs,
          ok: res.status === "completed",
          detail: `${res.stepsExecuted}/${res.totalSteps} 步 · 断言 ${res.assertionsPassed}/${res.totalAssertions}`,
        });
        if (res.status === "completed") {
          toast.success(`流程「${flow.title}」执行完成 (${res.durationMs}ms)`);
        } else {
          toast.warning(`流程「${flow.title}」需要修复：${res.healContext?.error ?? "步骤未匹配"}`);
        }
      } catch (err) {
        const latencyMs = Math.round(performance.now() - started);
        const info = extractMobileError(err);
        appendAudit({
          action: `flow:${flow.slug}`,
          target: selectedDeviceId,
          latencyMs,
          ok: false,
          code: info.code,
          detail: info.message,
        });
        toast.error(`${info.code}: ${info.message}`);
      } finally {
        setRunningFlowSlug(null);
      }
    },
    [hubUrl, nodeId, selectedDeviceId, runningFlowSlug, flowInputsBySlug, appendAudit],
  );

  const compatibleFlows = useMemo(() => {
    if (!selectedDevice) return flows;
    return flows.filter((f) => f.platform === "any" || f.platform === selectedDevice.platform);
  }, [flows, selectedDevice]);

  const showEmptyOrUnavailable =
    !loadingDeck &&
    (!nodeId ||
      (selectedNode && selectedNode.status !== "online") ||
      (capabilities && !capabilities.available) ||
      devices.length === 0);

  return (
    <div data-testid="mobile-cua-deck" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      {/* Error / Security Notice Banner */}
      {errorCode && (
        <section
          role="status"
          data-testid="mobile-cua-error-banner"
          style={{
            borderRadius: "var(--radius-md)",
            border: "1px solid color-mix(in srgb, var(--status-danger) 40%, transparent)",
            background: "var(--status-danger-bg)",
            padding: "10px 14px",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
            <AlertTriangle size={15} color="var(--status-danger)" style={{ flexShrink: 0 }} />
            <span style={{ fontSize: 12.5, color: "var(--text-primary)" }}>
              {errorMessage || "移动端控制接口返回异常"}
            </span>
          </div>
          <span className="ui-badge ui-badge-danger mono">{errorCode}</span>
        </section>
      )}

      {/* Capability Status Bar */}
      <section className="nous-studio-card" data-testid="mobile-cua-capability-bar" style={{ padding: "10px 14px" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <Smartphone size={14} color="var(--accent-primary)" />
            <strong style={{ fontSize: 13 }}>移动设备控制桥接</strong>
            {capabilities ? (
              <>
                <span className={`ui-badge ${capabilities.androidAvailable ? "ui-badge-ok" : ""}`}>
                  Android {capabilities.adbWireAvailable ? "ADB Wire" : capabilities.androidAvailable ? "就绪" : "不可用"}
                </span>
                <span className={`ui-badge ${capabilities.iosAvailable ? "ui-badge-ok" : ""}`}>
                  iOS {capabilities.simctlAvailable ? "simctl" : capabilities.idbAvailable ? "idb" : capabilities.iosAvailable ? "就绪" : "不可用"}
                </span>
                <span
                  className={`ui-badge ${capabilities.harmonyAvailable ? "ui-badge-ok" : ""}`}
                  data-testid="mobile-cap-harmony"
                >
                  HarmonyOS {capabilities.hdcAvailable ? "HDC" : capabilities.harmonyAvailable ? "就绪" : "不可用"}
                </span>
              </>
            ) : (
              <span className="ui-badge">尚未探测能力</span>
            )}
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button
              type="button"
              className="ui-btn ui-btn-subtle ui-btn-xs"
              data-testid="mobile-cua-refresh-btn"
              disabled={loadingDeck || !nodeId}
              onClick={() => void loadMobileDeck({ refreshCaps: true })}
            >
              {loadingDeck ? <Loader2 size={12} className="nous-spin" /> : <RefreshCw size={12} />}
              <span>重新扫描设备</span>
            </button>
          </div>
        </div>
      </section>

      {/* Graceful Empty / Capability-Missing State */}
      {showEmptyOrUnavailable ? (
        <section
          className="nous-studio-card"
          data-testid="mobile-cua-empty-state"
          style={{
            alignItems: "center",
            textAlign: "center",
            padding: "32px 20px",
          }}
        >
          <Smartphone size={28} color="var(--text-muted)" />
          <div style={{ fontSize: 14, fontWeight: 650, color: "var(--text-primary)" }}>
            {!nodeId
              ? "请先在顶部选择一个在线节点"
              : selectedNode && selectedNode.status !== "online"
                ? `节点 ${selectedNode.name} 当前离线`
                : capabilities && !capabilities.available
                  ? "当前节点未启用移动设备桥接 (Mobile CUA)"
                  : "未发现已连接的 Android / iOS / HarmonyOS 设备"}
          </div>
          <p style={{ margin: 0, maxWidth: 460, fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.55 }}>
            {capabilities?.unavailableReason
              ? `节点返回状态码 ${capabilities.unavailableReason}。请确认节点已启用 Mobile CUA 策略，并连接了 Android ADB、iOS Simulator 或 HarmonyOS HDC 设备。`
              : "连接 Android ADB 设备、HarmonyOS HDC 模拟器/真机，或在 macOS 节点启动 iOS Simulator 后点击下方重新扫描即可开始实时投屏与操控。"}
          </p>
          <button
            type="button"
            className="ui-btn ui-btn-subtle ui-btn-sm"
            disabled={loadingDeck || !nodeId}
            onClick={() => void loadMobileDeck({ refreshCaps: true })}
          >
            <RefreshCw size={13} />
            <span>重新探测设备与桥接</span>
          </button>
        </section>
      ) : (
        <div className="nous-mobile-cua-deck">
          {/* Left Pane: Devices & Saved Mobile Flows */}
          <aside style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }}>
            <section className="nous-studio-card" data-testid="mobile-cua-devices-panel">
              <div className="nous-studio-section-head">
                <span className="nous-studio-section-title">
                  <Smartphone size={14} color="var(--accent-primary)" />
                  <span>设备列表</span>
                  <span className="ui-badge mono">{visibleDevices.length}</span>
                </span>
              </div>

              <div
                data-testid="mobile-platform-filter"
                style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}
              >
                {(["all", "android", "ios", "harmony"] as const).map((plat) => {
                  const active = platformFilter === plat;
                  const label = plat === "all" ? "全部" : formatMobilePlatformLabel(plat);
                  return (
                    <button
                      key={plat}
                      type="button"
                      className={`ui-btn ui-btn-xs ${active ? "ui-btn-selected" : "ui-btn-subtle"}`}
                      data-testid={`mobile-platform-filter-${plat}`}
                      aria-pressed={active}
                      onClick={() => setPlatformFilter(plat)}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 240, overflow: "auto" }}>
                {visibleDevices.map((dev) => {
                  const isSel = dev.deviceId === selectedDeviceId;
                  const isReady = dev.state === "online" || dev.state === "booted";
                  return (
                    <button
                      key={dev.deviceId}
                      type="button"
                      className="nous-mobile-cua-device-card"
                      data-testid={`mobile-device-item-${dev.deviceId}`}
                      data-platform={dev.platform}
                      data-selected={isSel ? "true" : "false"}
                      onClick={() => {
                        if (dev.deviceId === selectedDeviceId) return;
                        stopLiveStream();
                        setSelectedDeviceId(dev.deviceId);
                        setSelectedRef(null);
                        setSnapshot(null);
                        setScreenshot(null);
                        if (isReady) {
                          void captureDeviceState(dev.deviceId, { silent: true });
                        }
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                        <strong style={{ fontSize: 12.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {dev.name}
                        </strong>
                        <span className={`ui-badge ${isReady ? "ui-badge-ok" : "ui-badge-warn"}`} style={{ fontSize: 10 }}>
                          {dev.state}
                        </span>
                      </div>
                      <div className="mono" style={{ fontSize: 10.5, color: "var(--text-muted)", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 4, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          <span
                            className="ui-badge"
                            data-testid={`mobile-device-platform-badge-${dev.deviceId}`}
                            style={{ fontSize: 9.5, padding: "0 5px" }}
                          >
                            {formatMobilePlatformLabel(dev.platform)}
                          </span>
                          <span>{dev.kind}</span>
                        </span>
                        <span>{dev.driver}</span>
                      </div>
                      {dev.foregroundApp && (
                        <div className="mono" style={{ fontSize: 10.5, color: "var(--text-secondary)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {dev.foregroundApp}
                        </div>
                      )}
                      {dev.kind === "real" && (
                        <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 4 }}>
                          <span
                            role="button"
                            tabIndex={0}
                            className="ui-btn ui-btn-subtle ui-btn-xs"
                            data-testid={`mobile-protect-device-btn-${dev.deviceId}`}
                            style={{ fontSize: 10.5, padding: "2px 7px", gap: 4 }}
                            title="复制该真机的 protectedDevices 保护配置（所有读写操作均需 Owner 单次确认）"
                            onClick={(e) => {
                              e.stopPropagation();
                              const snippet = JSON.stringify(
                                {
                                  deviceId: dev.deviceId,
                                  label: dev.name,
                                  action: "confirm",
                                },
                                null,
                                2,
                              );
                              void copyTextToClipboard(snippet).then((ok) => {
                                if (ok) {
                                  toast.success(
                                    `已复制「${dev.name}」的 protectedDevices 保护配置，可粘贴至 profile.json 的 node.mobileCua.protectedDevices`,
                                  );
                                } else {
                                  toast.error("复制保护配置失败");
                                }
                              });
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                e.stopPropagation();
                                const snippet = JSON.stringify(
                                  {
                                    deviceId: dev.deviceId,
                                    label: dev.name,
                                    action: "confirm",
                                  },
                                  null,
                                  2,
                                );
                                void copyTextToClipboard(snippet).then((ok) => {
                                  if (ok) {
                                    toast.success(
                                      `已复制「${dev.name}」的 protectedDevices 保护配置，可粘贴至 profile.json 的 node.mobileCua.protectedDevices`,
                                    );
                                  }
                                });
                              }
                            }}
                          >
                            <ShieldCheck size={11} />
                            <span>保护个人设备</span>
                          </span>
                        </div>
                      )}
                    </button>
                  );
                })}
              </div>
            </section>

            {/* Saved Mobile Flows Runner */}
            <section className="nous-studio-card" data-testid="mobile-cua-flows-panel">
              <div className="nous-studio-section-head">
                <span className="nous-studio-section-title">
                  <Workflow size={14} color="var(--accent-primary)" />
                  <span>已编译移动流程</span>
                  <span className="ui-badge mono">{compatibleFlows.length}</span>
                </span>
              </div>

              {compatibleFlows.length === 0 ? (
                <div className="nous-field-hint">
                  暂无适用于当前设备的 0-LLM 移动流程。通过 Agent 录制或编译流程后即可在此一键重放。
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 300, overflow: "auto" }}>
                  {compatibleFlows.map((flow) => {
                    const isRunning = runningFlowSlug === flow.slug;
                    const draftInputs = flowInputsBySlug[flow.slug] ?? {};
                    return (
                      <div
                        key={flow.slug}
                        data-testid={`mobile-flow-card-${flow.slug}`}
                        style={{
                          padding: "8px 10px",
                          borderRadius: "var(--radius-sm)",
                          border: "1px solid var(--border-hairline)",
                          background: "var(--bg-canvas)",
                          display: "flex",
                          flexDirection: "column",
                          gap: 6,
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                          <strong style={{ fontSize: 12 }}>{flow.title}</strong>
                          <span className="ui-badge mono" style={{ fontSize: 10 }}>
                            {flow.stepCount} 步
                          </span>
                        </div>
                        {flow.description && (
                          <div className="nous-field-hint">{flow.description}</div>
                        )}
                        {(flow.inputs?.length ?? 0) > 0 && (
                          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                            {flow.inputs!.map((field) => (
                              <input
                                key={field.key}
                                type={field.sensitive ? "password" : "text"}
                                className="ui-input"
                                style={{ height: 24, fontSize: 11 }}
                                placeholder={field.label ?? field.key}
                                value={
                                  draftInputs[field.key] ??
                                  (field.defaultValue !== undefined ? String(field.defaultValue) : "")
                                }
                                onChange={(e) => {
                                  const nextVal = e.target.value;
                                  setFlowInputsBySlug((prev) => ({
                                    ...prev,
                                    [flow.slug]: {
                                      ...(prev[flow.slug] ?? {}),
                                      [field.key]: nextVal,
                                    },
                                  }));
                                }}
                              />
                            ))}
                          </div>
                        )}
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                          <span className="nous-field-tech-tag">{flow.slug}</span>
                          <button
                            type="button"
                            className="ui-btn ui-btn-primary ui-btn-xs"
                            data-testid={`mobile-flow-run-btn-${flow.slug}`}
                            disabled={!deviceOnline || runningFlowSlug !== null}
                            onClick={() => void handleRunFlow(flow)}
                          >
                            {isRunning ? <Loader2 size={11} className="nous-spin" /> : <Play size={11} />}
                            <span>运行流程</span>
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {lastFlowResult && (
                <div
                  data-testid="mobile-flow-last-result"
                  style={{
                    padding: "7px 9px",
                    borderRadius: "var(--radius-sm)",
                    background:
                      lastFlowResult.status === "completed"
                        ? "var(--status-ok-bg)"
                        : "var(--status-warn-bg)",
                    fontSize: 11.5,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 6,
                  }}
                >
                  <span>
                    {lastFlowResult.slug}: {lastFlowResult.stepsExecuted}/{lastFlowResult.totalSteps} 步
                  </span>
                  <span className="mono">{lastFlowResult.durationMs}ms</span>
                </div>
              )}
            </section>
          </aside>

          {/* Center Stage: Live Phone <canvas> Stream + @mN AX Overlay + Hardware Controls */}
          <section className="nous-mobile-cua-stage" data-testid="mobile-cua-stage">
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <strong style={{ fontSize: 13 }}>
                  {selectedDevice ? selectedDevice.name : "未选择设备"}
                </strong>
                <span
                  className={`ui-badge ${
                    streamStatus === "live"
                      ? "ui-badge-ok"
                      : streamStatus === "error"
                        ? "ui-badge-danger"
                        : ""
                  }`}
                  data-testid="mobile-stream-status-badge"
                >
                  {streamStatus === "live"
                    ? `实时画面 · ${frameCount} 帧`
                    : streamStatus === "connecting"
                      ? "连接中..."
                      : streamStatus === "error"
                        ? "流异常"
                        : "静态快照模式"}
                </span>
                {snapshot && snapshot.redactedPasswordCount > 0 && (
                  <span className="ui-badge ui-badge-warn" data-testid="mobile-redacted-password-badge">
                    <Lock size={10} />
                    <span>{snapshot.redactedPasswordCount} 处密码框已脱敏</span>
                  </span>
                )}
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className={`ui-btn ui-btn-xs ${showOverlay ? "ui-btn-selected" : "ui-btn-subtle"}`}
                  data-testid="mobile-toggle-overlay-btn"
                  aria-pressed={showOverlay}
                  onClick={() => setShowOverlay((v) => !v)}
                >
                  {showOverlay ? <Eye size={12} /> : <EyeOff size={12} />}
                  <span>@mN 叠加层 ({overlayNodes.length})</span>
                </button>
                <button
                  type="button"
                  className="ui-btn ui-btn-subtle ui-btn-xs"
                  data-testid="mobile-capture-btn"
                  disabled={!deviceOnline || capturing}
                  onClick={() => {
                    if (selectedDeviceId) void captureDeviceState(selectedDeviceId);
                  }}
                >
                  {capturing ? <Loader2 size={12} className="nous-spin" /> : <Camera size={12} />}
                  <span>抓取截图 / AX</span>
                </button>
                {streamStatus === "live" || streamStatus === "connecting" ? (
                  <button
                    type="button"
                    className="ui-btn ui-btn-danger ui-btn-xs"
                    data-testid="mobile-stream-stop-btn"
                    onClick={stopLiveStream}
                  >
                    <Square size={11} />
                    <span>停止实时流</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="ui-btn ui-btn-primary ui-btn-xs"
                    data-testid="mobile-stream-start-btn"
                    disabled={!deviceOnline}
                    onClick={() => {
                      if (selectedDeviceId) startLiveStream(selectedDeviceId);
                    }}
                  >
                    <Radio size={12} />
                    <span>开启实时画面</span>
                  </button>
                )}
              </div>
            </div>

            {streamError && (
              <div
                data-testid="mobile-stream-error"
                style={{
                  fontSize: 12,
                  color: "var(--status-danger)",
                  background: "var(--status-danger-bg)",
                  padding: "6px 10px",
                  borderRadius: "var(--radius-sm)",
                }}
              >
                {streamError}
              </div>
            )}

            {/* Phone Viewport: Canvas (live real-ack stream) or TTL Screenshot + SVG @mN Overlay */}
            <div className="nous-mobile-cua-viewport" data-testid="mobile-cua-viewport">
              <div className="nous-mobile-cua-phone-frame">
                <canvas
                  ref={canvasRef}
                  data-testid="mobile-cua-canvas"
                  className="nous-mobile-cua-canvas"
                  style={{
                    display: streamStatus === "live" || frameCount > 0 ? "block" : "none",
                  }}
                  onClick={handleSurfaceClick}
                />
                {streamStatus !== "live" && frameCount === 0 && (
                  safeScreenshotUrl ? (
                    <img
                      src={safeScreenshotUrl}
                      alt={selectedDevice ? `Mobile screen of ${selectedDevice.name}` : "Mobile screen"}
                      data-testid="mobile-cua-screenshot-img"
                      className="nous-mobile-cua-canvas"
                      onClick={handleSurfaceClick}
                    />
                  ) : (
                    <div
                      style={{
                        width: 280,
                        minHeight: 420,
                        display: "flex",
                        flexDirection: "column",
                        alignItems: "center",
                        justifyContent: "center",
                        gap: 10,
                        padding: 20,
                        textAlign: "center",
                        lineHeight: 1.5,
                        color: "var(--text-muted)",
                        fontSize: 12,
                      }}
                    >
                      <Smartphone size={26} />
                      <span>点击「开启实时画面」或「抓取截图 / AX」查看手机屏幕并交互操控。</span>
                    </div>
                  )
                )}

                {showOverlay && overlayNodes.length > 0 && (
                  <svg
                    data-testid="mobile-cua-ax-overlay"
                    viewBox={`0 0 ${stageSize.width} ${stageSize.height}`}
                    preserveAspectRatio="none"
                    style={{
                      position: "absolute",
                      inset: 0,
                      width: "100%",
                      height: "100%",
                      pointerEvents: "none",
                    }}
                  >
                    {overlayNodes.map((node) => {
                      const b = node.bounds!;
                      const isSel = selectedRef === node.ref;
                      const isHov = hoveredRef === node.ref;
                      const isPwd = Boolean(node.isPassword);
                      const stroke = isPwd
                        ? "#f59e0b"
                        : isSel
                          ? "#2563eb"
                          : isHov
                            ? "#0ea5e9"
                            : "#10b981";
                      const fill = isPwd
                        ? "rgba(245, 158, 11, 0.18)"
                        : isSel
                          ? "rgba(37, 99, 235, 0.22)"
                          : isHov
                            ? "rgba(14, 165, 233, 0.16)"
                            : "rgba(16, 185, 129, 0.08)";
                      const label = `${node.ref}`.slice(0, 14);
                      const labelW = Math.min(
                        Math.max(0, stageSize.width - b.x),
                        Math.max(overlayTypography.charWidth * 3 + overlayTypography.padX * 2, label.length * overlayTypography.charWidth + overlayTypography.padX * 2),
                      );
                      const labelY = Math.max(0, b.y - overlayTypography.labelHeight - 2);
                      return (
                        <g
                          key={node.ref}
                          data-testid={`mobile-ax-box-${node.ref}`}
                          style={{ pointerEvents: "auto", cursor: "pointer" }}
                          onMouseEnter={() => setHoveredRef(node.ref)}
                          onMouseLeave={() => setHoveredRef((prev) => (prev === node.ref ? null : prev))}
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedRef(node.ref);
                          }}
                        >
                          <rect
                            x={b.x}
                            y={b.y}
                            width={b.width}
                            height={b.height}
                            fill={fill}
                            stroke={stroke}
                            strokeWidth={overlayTypography.strokeWidth}
                            rx={overlayTypography.radius}
                          />
                          {(isSel || isHov || overlayNodes.length <= 20) && (
                            <g>
                              <rect
                                x={b.x}
                                y={labelY}
                                width={labelW}
                                height={overlayTypography.labelHeight}
                                fill={stroke}
                                rx={overlayTypography.radius}
                              />
                              <text
                                x={b.x + overlayTypography.padX}
                                y={labelY + overlayTypography.fontSize + overlayTypography.padY - 1}
                                fill="#ffffff"
                                fontSize={overlayTypography.fontSize}
                                fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                                fontWeight={600}
                              >
                                {label}
                              </text>
                            </g>
                          )}
                        </g>
                      );
                    })}
                  </svg>
                )}
              </div>
            </div>

            {/* Hardware Actions & Scroll Bar */}
            <div className="nous-mobile-cua-hw-bar" data-testid="mobile-cua-hw-bar">
              <button
                type="button"
                className="ui-btn ui-btn-subtle ui-btn-xs"
                data-testid="mobile-hw-back-btn"
                disabled={!deviceOnline || actionBusy !== null}
                onClick={() => void executeMobileAction({ action: "back" }, { targetLabel: "Back" })}
              >
                <ArrowLeft size={12} />
                <span>返回 (Back)</span>
              </button>
              <button
                type="button"
                className="ui-btn ui-btn-subtle ui-btn-xs"
                data-testid="mobile-hw-home-btn"
                disabled={!deviceOnline || actionBusy !== null}
                onClick={() => void executeMobileAction({ action: "home" }, { targetLabel: "Home" })}
              >
                <Home size={12} />
                <span>主页 (Home)</span>
              </button>
              <button
                type="button"
                className="ui-btn ui-btn-subtle ui-btn-xs"
                data-testid="mobile-hw-appswitch-btn"
                disabled={!deviceOnline || actionBusy !== null}
                onClick={() =>
                  void executeMobileAction(
                    { action: "press_key", key: "APP_SWITCH" },
                    { targetLabel: "App Switch" },
                  )
                }
              >
                <Layers size={12} />
                <span>多任务</span>
              </button>
              <button
                type="button"
                className="ui-btn ui-btn-subtle ui-btn-xs"
                data-testid="mobile-hw-scroll-up-btn"
                disabled={!deviceOnline || actionBusy !== null}
                onClick={() =>
                  void executeMobileAction({ action: "swipe", direction: "up" }, { targetLabel: "Swipe Up" })
                }
              >
                <ArrowUp size={12} />
                <span>上滑</span>
              </button>
              <button
                type="button"
                className="ui-btn ui-btn-subtle ui-btn-xs"
                data-testid="mobile-hw-scroll-down-btn"
                disabled={!deviceOnline || actionBusy !== null}
                onClick={() =>
                  void executeMobileAction({ action: "swipe", direction: "down" }, { targetLabel: "Swipe Down" })
                }
              >
                <ArrowDown size={12} />
                <span>下滑</span>
              </button>
            </div>

            {/* Selected Element Actions + CJK IME-Safe Text Input */}
            <div
              data-testid="mobile-selected-action-bar"
              style={{
                padding: 10,
                borderRadius: "var(--radius-sm)",
                border: "1px solid var(--border-hairline)",
                background: "var(--bg-canvas)",
                display: "flex",
                flexDirection: "column",
                gap: 8,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <span style={{ fontSize: 12, fontWeight: 600 }}>元素交互</span>
                {selectedElement ? (
                  <>
                    <code className="ui-badge ui-badge-accent mono" data-testid="mobile-selected-ref">
                      {selectedElement.ref}
                    </code>
                    <span className="ui-badge mono">{selectedElement.role}</span>
                    <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                      {formatMobileNodeLabel(selectedElement)}
                    </span>
                  </>
                ) : (
                  <span className="nous-field-hint">点击屏幕坐标直接点按，或选择右侧 @mN 元素精准交互</span>
                )}
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="ui-btn ui-btn-primary ui-btn-xs"
                  data-testid="mobile-action-tap-btn"
                  disabled={!deviceOnline || !selectedElement || actionBusy !== null}
                  onClick={() => {
                    if (!selectedElement) return;
                    void executeMobileAction({
                      action: "tap",
                      target: selectedElement.ref,
                      ...(snapshot?.snapshotId ? { snapshotId: snapshot.snapshotId } : {}),
                    });
                  }}
                >
                  <MousePointerClick size={12} />
                  <span>Tap</span>
                </button>
                <button
                  type="button"
                  className="ui-btn ui-btn-subtle ui-btn-xs"
                  data-testid="mobile-action-longpress-btn"
                  disabled={!deviceOnline || !selectedElement || actionBusy !== null}
                  onClick={() => {
                    if (!selectedElement) return;
                    void executeMobileAction({
                      action: "long_press",
                      target: selectedElement.ref,
                      ...(snapshot?.snapshotId ? { snapshotId: snapshot.snapshotId } : {}),
                    });
                  }}
                >
                  <span>长按</span>
                </button>

                <form
                  onSubmit={(e) => void handleTypeTextSubmit(e)}
                  style={{ display: "inline-flex", alignItems: "center", gap: 4, flex: 1, minWidth: 200 }}
                >
                  <input
                    type="text"
                    className="ui-input"
                    data-testid="mobile-action-type-input"
                    disabled={!deviceOnline || selectedIsPassword || actionBusy !== null}
                    placeholder={
                      selectedIsPassword
                        ? "密码框已保护 ([REDACTED_PASSWORD])"
                        : "输入文本（支持中文 IME，提交不回显）"
                    }
                    style={{ height: 26, fontSize: 12, flex: 1 }}
                    value={selectedIsPassword ? "" : typeTextDraft}
                    onChange={(e) => {
                      if (!selectedIsPassword) setTypeTextDraft(e.target.value);
                    }}
                    {...textIme.compositionProps}
                    onKeyDown={(e) => {
                      if (textIme.isImeEnterOrComposing(e)) return;
                    }}
                  />
                  <button
                    type="submit"
                    className="ui-btn ui-btn-subtle ui-btn-xs"
                    data-testid="mobile-action-type-btn"
                    disabled={!deviceOnline || selectedIsPassword || !typeTextDraft || actionBusy !== null}
                  >
                    <Type size={12} />
                    <span>输入</span>
                  </button>
                </form>
              </div>
            </div>
          </section>

          {/* Right Pane: Interactive @mN Accessibility Tree List */}
          <aside className="nous-studio-card" data-testid="mobile-cua-ax-list-panel">
            <div className="nous-studio-section-head">
              <span className="nous-studio-section-title">
                <Layers size={14} color="var(--accent-primary)" />
                <span>@mN 控件树</span>
                <span className="ui-badge mono">{filteredNodes.length}</span>
              </span>
            </div>

            <input
              type="text"
              className="ui-input"
              data-testid="mobile-ax-search-input"
              placeholder="筛选 @mN / 文本 / resourceId..."
              style={{ height: 28, fontSize: 12 }}
              value={nodeSearch}
              onChange={(e) => setNodeSearch(e.target.value)}
            />

            {filteredNodes.length === 0 ? (
              <div className="nous-field-hint" style={{ padding: "8px 2px" }}>
                {snapshot ? "无匹配的控件节点" : "尚未抓取 @mN 控件树"}
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 4, maxHeight: 520, overflow: "auto" }}>
                {filteredNodes.slice(0, 120).map(({ node, depth }) => {
                  const isSel = selectedRef === node.ref;
                  return (
                    <button
                      key={node.ref}
                      type="button"
                      className="nous-mobile-cua-node-row"
                      data-testid={`mobile-ax-row-${node.ref}`}
                      data-selected={isSel ? "true" : "false"}
                      style={{ paddingLeft: 8 + Math.min(depth, 5) * 10 }}
                      onMouseEnter={() => setHoveredRef(node.ref)}
                      onMouseLeave={() => setHoveredRef((prev) => (prev === node.ref ? null : prev))}
                      onClick={() => setSelectedRef(node.ref)}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 5, minWidth: 0, overflow: "hidden" }}>
                        {node.isPassword && <Lock size={10} color="var(--status-warn)" style={{ flexShrink: 0 }} />}
                        <code className="mono" style={{ fontWeight: 600, flexShrink: 0 }}>
                          {node.ref}
                        </code>
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {formatMobileNodeLabel(node)}
                        </span>
                      </span>
                      <span className="nous-field-tech-tag" style={{ flexShrink: 0 }}>
                        {node.role}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </aside>
        </div>
      )}

      {/* Footer Audit Strip */}
      <section className="nous-studio-card" data-testid="mobile-cua-audit-strip" style={{ padding: 12 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 650, fontSize: 12.5 }}>
            <Terminal size={13} color="var(--accent-primary)" />
            <span>移动端操控审计日志</span>
            <span className="ui-badge mono">{auditLogs.length}</span>
          </div>
          <span className="ui-badge ui-badge-ok" style={{ fontSize: 10.5 }}>
            <ShieldCheck size={11} />
            <span>Strict Real-Ack 流控 · 密码脱敏</span>
          </span>
        </div>
        {auditLogs.length === 0 ? (
          <div className="nous-field-hint">尚未执行手动移动端操作。</div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 4, maxHeight: 140, overflow: "auto" }}>
            {auditLogs.map((log) => (
              <div
                key={log.id}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  padding: "5px 8px",
                  borderRadius: "var(--radius-sm)",
                  background: "var(--bg-subtle)",
                  fontSize: 11.5,
                  flexWrap: "wrap",
                }}
              >
                <div style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                  {log.ok ? (
                    <CheckCircle2 size={12} color="var(--status-ok)" />
                  ) : (
                    <XCircle size={12} color="var(--status-danger)" />
                  )}
                  <code className="ui-badge mono">{log.action}</code>
                  <code className="mono">{log.target}</code>
                  {log.detail && <span style={{ color: "var(--text-muted)" }}>{log.detail}</span>}
                </div>
                <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                  {log.latencyMs}ms
                </span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
