import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  AppWindow,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Camera,
  CheckCircle2,
  Crosshair,
  Eye,
  EyeOff,
  Keyboard,
  Layers,
  Loader2,
  Lock,
  Monitor,
  MousePointerClick,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Terminal,
  Type,
  XCircle,
} from "lucide-react";
import "../styles/views-v2.css";
import "../styles/studios-craft3.css";
import { computeOverlayLabelTypography } from "../lib/mobile-cua-api.js";

const LazyMobileCuaDeck = lazy(() =>
  import("./cua/MobileCuaDeck.js").then((m) => ({ default: m.MobileCuaDeck })),
);

export type CuaControlMode = "desktop" | "mobile";
export { computeOverlayLabelTypography };
import {
  captureNodeComputerScreenshot,
  captureNodeComputerSnapshot,
  fetchNodeComputerApps,
  fetchNodeComputerCapabilities,
  fetchNodeComputerWindows,
  formatNodeDisplay,
  HubApiError,
  runNodeComputerAction,
  type DesktopCuaA11yNode,
  type DesktopCuaActionName,
  type DesktopCuaActionRequest,
  type DesktopCuaAppInfo,
  type DesktopCuaCapabilitiesSummary,
  type DesktopCuaMaterializedScreenshot,
  type DesktopCuaSnapshotResult,
  type DesktopCuaWindowInfo,
  type NodeSummary,
} from "../lib/api.js";
import {
  classifyDesktopCuaAppPolicy,
  classifyDesktopCuaBanner,
  computeDesktopCuaOverlayMetrics,
  DESKTOP_CUA_PASSWORD_REDACTED,
  flattenDesktopCuaA11yTree,
  isDesktopCuaPasswordNode,
  projectA11yBoundsToSvgBox,
  resolveSafeDesktopCuaScreenshotUrl,
} from "../lib/desktop-cua-geometry.js";
import { macDragRegionProps } from "../lib/platform.js";
import { MacOsCuaPermissionPanel } from "../components/MacOsCuaPermissionPanel.js";

export interface CuaAuditLogEntry {
  id: string;
  timestamp: number;
  action: DesktopCuaActionName | "snapshot" | "screenshot";
  target: string;
  latencyMs: number;
  ok: boolean;
  code?: string;
  detail?: string;
}

export interface DesktopCuaViewProps {
  hubUrl: string;
  nodes: NodeSummary[];
  initialNodeId?: string;
  initialMode?: CuaControlMode;
  isMacOverlay?: boolean;
  topBarLeftInset?: number;
  onSelectNode?: (nodeId: string) => void;
  onBackToNodes?: () => void;
  onRefreshNodes?: () => void;
  /** Optional initial snapshots for deterministic SSR/unit tests without network calls. */
  initialCapabilities?: DesktopCuaCapabilitiesSummary | null;
  initialApps?: DesktopCuaAppInfo[];
  initialWindows?: DesktopCuaWindowInfo[];
  initialSnapshot?: DesktopCuaSnapshotResult | null;
  initialScreenshot?: DesktopCuaMaterializedScreenshot | null;
  initialSelectedRef?: string | null;
  initialErrorCode?: string | null;
  initialErrorMessage?: string | null;
}

function extractRestError(err: unknown): { code: string; message: string } {
  if (err instanceof HubApiError) {
    return { code: err.code ?? `HTTP_${err.status}`, message: err.message };
  }
  if (err instanceof Error) {
    const match = /^\[?([A-Z0-9_]{3,})\]?[:\s]+([\s\S]*)$/.exec(err.message.trim());
    if (match?.[1]) {
      return { code: match[1], message: match[2]?.trim() || err.message };
    }
    return { code: "DESKTOP_CUA_ERROR", message: err.message };
  }
  return { code: "DESKTOP_CUA_ERROR", message: String(err) };
}

export function DesktopCuaView({
  hubUrl,
  nodes,
  initialNodeId,
  initialMode = "desktop",
  isMacOverlay = false,
  topBarLeftInset = 0,
  onSelectNode,
  onBackToNodes,
  onRefreshNodes,
  initialCapabilities,
  initialApps,
  initialWindows,
  initialSnapshot,
  initialScreenshot,
  initialSelectedRef,
  initialErrorCode = null,
  initialErrorMessage = null,
}: DesktopCuaViewProps) {
  const dragProps = macDragRegionProps(Boolean(isMacOverlay));
  const [cuaMode, setCuaMode] = useState<CuaControlMode>(initialMode);

  const defaultNodeId = useMemo(() => {
    if (initialNodeId && nodes.some((n) => n.id === initialNodeId)) return initialNodeId;
    if (initialNodeId) return initialNodeId;
    const onlineCua = nodes.find((n) => n.status === "online" && n.capabilities.desktopCua?.available);
    if (onlineCua) return onlineCua.id;
    const online = nodes.find((n) => n.status === "online");
    return online?.id ?? nodes[0]?.id ?? "";
  }, [initialNodeId, nodes]);

  const [selectedNodeId, setSelectedNodeId] = useState<string>(defaultNodeId);
  useEffect(() => {
    if (initialNodeId && initialNodeId !== selectedNodeId) {
      setSelectedNodeId(initialNodeId);
    } else if (!selectedNodeId && defaultNodeId) {
      setSelectedNodeId(defaultNodeId);
    }
  }, [initialNodeId, defaultNodeId, selectedNodeId]);

  const selectedNode = useMemo(
    () => nodes.find((n) => n.id === selectedNodeId) ?? null,
    [nodes, selectedNodeId],
  );

  const hasInitialFixtures =
    initialCapabilities !== undefined ||
    initialApps !== undefined ||
    initialWindows !== undefined ||
    initialSnapshot !== undefined ||
    initialScreenshot !== undefined ||
    initialErrorCode !== null;

  const [capabilities, setCapabilities] = useState<DesktopCuaCapabilitiesSummary | null>(
    () => initialCapabilities ?? selectedNode?.capabilities.desktopCua ?? null,
  );
  const [apps, setApps] = useState<DesktopCuaAppInfo[]>(() => initialApps ?? []);
  const [windows, setWindows] = useState<DesktopCuaWindowInfo[]>(() => initialWindows ?? []);
  const [selectedAppFilter, setSelectedAppFilter] = useState<string>("");
  const [selectedWindowId, setSelectedWindowId] = useState<string>(
    () => initialScreenshot?.windowId ?? initialSnapshot?.windowId ?? initialWindows?.[0]?.windowId ?? "",
  );
  const [snapshot, setSnapshot] = useState<DesktopCuaSnapshotResult | null>(() => initialSnapshot ?? null);
  const [screenshot, setScreenshot] = useState<DesktopCuaMaterializedScreenshot | null>(
    () => initialScreenshot ?? null,
  );
  const [showOverlay, setShowOverlay] = useState(true);
  const [hoveredRef, setHoveredRef] = useState<string | null>(null);
  const [selectedRef, setSelectedRef] = useState<string | null>(() => initialSelectedRef ?? null);

  const [launchAppDraft, setLaunchAppDraft] = useState("");
  const [typeTextDraft, setTypeTextDraft] = useState("");
  const [pressKeyDraft, setPressKeyDraft] = useState("Enter");

  const [loadingDeck, setLoadingDeck] = useState(false);
  const [capturingView, setCapturingView] = useState(false);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(initialErrorCode);
  const [errorMessage, setErrorMessage] = useState<string | null>(initialErrorMessage);
  const [auditLogs, setAuditLogs] = useState<CuaAuditLogEntry[]>([]);

  const selectedWindowIdRef = useRef(selectedWindowId);
  selectedWindowIdRef.current = selectedWindowId;

  const appendAudit = useCallback((entry: Omit<CuaAuditLogEntry, "id" | "timestamp">) => {
    setAuditLogs((prev) => [
      {
        ...entry,
        id: `cua_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        timestamp: Date.now(),
      },
      ...prev.slice(0, 49),
    ]);
  }, []);

  const captureWindowState = useCallback(
    async (nodeId: string, windowId: string, opts?: { silent?: boolean }) => {
      if (!hubUrl || !nodeId || !windowId) return;
      setCapturingView(true);
      const started = performance.now();
      try {
        const [shotRes, snapRes] = await Promise.allSettled([
          captureNodeComputerScreenshot(hubUrl, nodeId, {
            windowId,
            annotated: false,
            format: "jpeg",
            quality: 82,
          }),
          captureNodeComputerSnapshot(hubUrl, nodeId, {
            windowId,
            maxDepth: 6,
            interactiveOnly: true,
          }),
        ]);

        const elapsed = Math.round(performance.now() - started);
        if (shotRes.status === "fulfilled") {
          setScreenshot(shotRes.value);
          appendAudit({
            action: "screenshot",
            target: windowId,
            latencyMs: elapsed,
            ok: true,
            detail: `${shotRes.value.imageSizePx.width}x${shotRes.value.imageSizePx.height}`,
          });
        } else {
          const errInfo = extractRestError(shotRes.reason);
          setErrorCode(errInfo.code);
          setErrorMessage(errInfo.message);
          appendAudit({
            action: "screenshot",
            target: windowId,
            latencyMs: elapsed,
            ok: false,
            code: errInfo.code,
            detail: errInfo.message,
          });
          if (!opts?.silent) toast.error(errInfo.message);
        }

        if (snapRes.status === "fulfilled") {
          setSnapshot(snapRes.value);
          appendAudit({
            action: "snapshot",
            target: windowId,
            latencyMs: elapsed,
            ok: true,
            detail: `${snapRes.value.nodeCount} AX nodes`,
          });
        } else {
          const errInfo = extractRestError(snapRes.reason);
          appendAudit({
            action: "snapshot",
            target: windowId,
            latencyMs: elapsed,
            ok: false,
            code: errInfo.code,
            detail: errInfo.message,
          });
        }
      } finally {
        setCapturingView(false);
      }
    },
    [hubUrl, appendAudit],
  );

  const loadNodeDeck = useCallback(
    async (nodeId: string, opts?: { refreshCaps?: boolean }) => {
      if (!hubUrl || !nodeId) return;
      setLoadingDeck(true);
      setErrorCode(null);
      setErrorMessage(null);
      try {
        const caps = await fetchNodeComputerCapabilities(hubUrl, nodeId, {
          refresh: opts?.refreshCaps,
        });
        setCapabilities(caps);
        if (!caps.available) {
          setApps([]);
          setWindows([]);
          setSnapshot(null);
          setScreenshot(null);
          return;
        }
        const [appsRes, winRes] = await Promise.all([
          fetchNodeComputerApps(hubUrl, nodeId),
          fetchNodeComputerWindows(hubUrl, nodeId, { includeMinimized: true }),
        ]);
        setApps(appsRes.apps);
        setWindows(winRes.windows);

        const currentWinStillPresent = winRes.windows.some(
          (w) => w.windowId === selectedWindowIdRef.current,
        );
        const nextWin =
          (currentWinStillPresent
            ? winRes.windows.find((w) => w.windowId === selectedWindowIdRef.current)
            : null) ??
          winRes.windows.find((w) => w.focused && !w.minimized) ??
          winRes.windows.find((w) => !w.minimized) ??
          winRes.windows[0] ??
          null;
        if (nextWin) {
          setSelectedWindowId(nextWin.windowId);
          await captureWindowState(nodeId, nextWin.windowId, { silent: true });
        } else {
          setSelectedWindowId("");
          setSnapshot(null);
          setScreenshot(null);
        }
      } catch (err) {
        const errInfo = extractRestError(err);
        setErrorCode(errInfo.code);
        setErrorMessage(errInfo.message);
      } finally {
        setLoadingDeck(false);
      }
    },
    [hubUrl, captureWindowState],
  );

  useEffect(() => {
    if (hasInitialFixtures) return;
    if (!hubUrl || !selectedNodeId) return;
    setSelectedRef(null);
    setHoveredRef(null);
    setSelectedAppFilter("");
    void loadNodeDeck(selectedNodeId);
  }, [hubUrl, selectedNodeId, hasInitialFixtures, loadNodeDeck]);

  const selectedWindow = useMemo(
    () => windows.find((w) => w.windowId === selectedWindowId) ?? null,
    [windows, selectedWindowId],
  );

  const visibleWindows = useMemo(() => {
    if (!selectedAppFilter) return windows;
    return windows.filter((w) => w.app.appId === selectedAppFilter);
  }, [windows, selectedAppFilter]);

  const flattenedNodes = useMemo(
    () => (snapshot ? flattenDesktopCuaA11yTree(snapshot.tree) : []),
    [snapshot],
  );

  const nodeByRef = useMemo(() => {
    const map = new Map<string, DesktopCuaA11yNode>();
    for (const item of flattenedNodes) {
      map.set(item.node.ref, item.node);
    }
    return map;
  }, [flattenedNodes]);

  const selectedElement = selectedRef ? (nodeByRef.get(selectedRef) ?? null) : null;
  const selectedWindowPolicy = classifyDesktopCuaAppPolicy(
    selectedWindow?.app ?? snapshot?.app ?? screenshot?.app,
  );
  const selectedElementIsPassword = isDesktopCuaPasswordNode(selectedElement);
  const writeBlockedByDenylist = selectedWindowPolicy.blocked;
  const typeTextDisabled = writeBlockedByDenylist || selectedElementIsPassword;

  const logicalBounds = screenshot?.windowBoundsLogical ?? snapshot?.bounds ?? selectedWindow?.bounds ?? null;
  const overlayMetrics = useMemo(() => {
    if (!logicalBounds) return null;
    return computeDesktopCuaOverlayMetrics(
      logicalBounds,
      screenshot?.imageSizePx ?? null,
      screenshot?.dpiScale ?? snapshot?.dpiScale ?? selectedWindow?.dpiScale ?? 1,
    );
  }, [logicalBounds, screenshot, snapshot, selectedWindow]);

  const overlayTypography = useMemo(
    () => computeOverlayLabelTypography(overlayMetrics?.viewBoxWidth ?? 1280),
    [overlayMetrics?.viewBoxWidth],
  );

  const projectedBoxes = useMemo(() => {
    if (!logicalBounds || flattenedNodes.length === 0) return [];
    const out: Array<{
      ref: string;
      x: number;
      y: number;
      width: number;
      height: number;
      clipped: boolean;
      node: DesktopCuaA11yNode;
    }> = [];
    for (const { node } of flattenedNodes) {
      const box = projectA11yBoundsToSvgBox(
        node.ref,
        node.bounds,
        logicalBounds,
        screenshot?.imageSizePx ?? null,
        screenshot?.dpiScale ?? snapshot?.dpiScale ?? 1,
      );
      if (box) {
        out.push({ ...box, node });
      }
    }
    return out;
  }, [logicalBounds, flattenedNodes, screenshot, snapshot]);

  const safeScreenshotUrl = useMemo(
    () => resolveSafeDesktopCuaScreenshotUrl(hubUrl, screenshot?.downloadUrl),
    [hubUrl, screenshot?.downloadUrl],
  );

  const banner = useMemo(
    () =>
      classifyDesktopCuaBanner({
        capabilities,
        errorCode,
        errorMessage,
        nodePlatform: selectedNode?.platform ?? null,
        nodeOnline: selectedNode ? selectedNode.status === "online" : true,
      }),
    [capabilities, errorCode, errorMessage, selectedNode],
  );

  const executeCuaAction = useCallback(
    async (
      req: DesktopCuaActionRequest,
      opts?: { targetLabel?: string; refreshAfter?: boolean },
    ) => {
      if (!hubUrl || !selectedNodeId) return;
      const busyKey = `${req.action}:${opts?.targetLabel ?? req.target ?? req.windowId ?? ""}`;
      setActionBusy(busyKey);
      const started = performance.now();
      const targetLabel =
        opts?.targetLabel ?? req.target ?? req.appId ?? req.windowId ?? "desktop";
      try {
        const res = await runNodeComputerAction(hubUrl, selectedNodeId, req);
        const latencyMs = Math.round(performance.now() - started);
        // Never echo raw typed text in audit logs
        const safeDetail =
          req.action === "type_text" || req.action === "set_value"
            ? `[redacted text, ${(req.text ?? "").length} chars]`
            : res.detail ?? (res.tierUsed ? `tier: ${res.tierUsed}` : undefined);
        appendAudit({
          action: req.action,
          target: targetLabel,
          latencyMs,
          ok: res.ok,
          detail: safeDetail,
        });
        if (res.ok) {
          toast.success(`已执行 ${req.action} (${targetLabel})`);
        } else {
          toast.warning(`${req.action} 返回未完成`);
        }
        if (opts?.refreshAfter !== false && selectedWindowIdRef.current) {
          await captureWindowState(selectedNodeId, selectedWindowIdRef.current, { silent: true });
        }
      } catch (err) {
        const latencyMs = Math.round(performance.now() - started);
        const errInfo = extractRestError(err);
        appendAudit({
          action: req.action,
          target: targetLabel,
          latencyMs,
          ok: false,
          code: errInfo.code,
          detail: errInfo.message,
        });
        toast.error(`${errInfo.code}: ${errInfo.message}`);
      } finally {
        setActionBusy(null);
      }
    },
    [hubUrl, selectedNodeId, appendAudit, captureWindowState],
  );

  async function handleLaunchApp(e: React.FormEvent) {
    e.preventDefault();
    const appId = launchAppDraft.trim();
    if (!appId) return;
    await executeCuaAction(
      { action: "launch_app", appId },
      { targetLabel: appId, refreshAfter: false },
    );
    setLaunchAppDraft("");
    await loadNodeDeck(selectedNodeId);
  }

  async function handleTypeText(e: React.FormEvent) {
    e.preventDefault();
    if (typeTextDisabled || !selectedWindowId || !typeTextDraft) return;
    const textToSend = typeTextDraft;
    setTypeTextDraft("");
    await executeCuaAction({
      action: "type_text",
      windowId: selectedWindowId,
      ...(selectedElement ? { target: selectedElement.ref } : {}),
      ...(snapshot?.snapshotId ? { snapshotId: snapshot.snapshotId } : {}),
      text: textToSend,
    });
  }

  async function handlePressKey(e: React.FormEvent) {
    e.preventDefault();
    const keys = pressKeyDraft
      .split("+")
      .map((k) => k.trim())
      .filter(Boolean);
    if (writeBlockedByDenylist || !selectedWindowId || keys.length === 0) return;
    await executeCuaAction({
      action: "press_key",
      windowId: selectedWindowId,
      ...(selectedElement ? { target: selectedElement.ref } : {}),
      ...(snapshot?.snapshotId ? { snapshotId: snapshot.snapshotId } : {}),
      keys,
    });
  }

  return (
    <div
      className="v2-cua-root"
      data-testid="desktop-cua-view"
    >
      {/* Top Bar */}
      <header
        className="nous-topbar"
        {...dragProps}
        style={{
          paddingLeft: topBarLeftInset > 0 ? topBarLeftInset : undefined,
          borderBottom: "1px solid var(--border-hairline)",
          background: "var(--bg-surface)",
          gap: 10,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          {onBackToNodes && (
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              data-testid="cua-back-nodes-btn"
              onClick={onBackToNodes}
            >
              <ArrowLeft size={13} />
              <span>节点</span>
            </button>
          )}
          {cuaMode === "desktop" ? (
            <Monitor size={15} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
          ) : (
            <Smartphone size={15} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
          )}
          <strong style={{ fontSize: 13.5, whiteSpace: "nowrap" }}>
            {cuaMode === "desktop" ? "远程桌面 CUA 控制台" : "移动设备 CUA 控制台"}
          </strong>
          <div
            className="nous-segmented"
            role="tablist"
            aria-label="CUA 控制模式切换"
            data-testid="cua-mode-switcher"
          >
            <button
              type="button"
              role="tab"
              aria-selected={cuaMode === "desktop"}
              data-active={cuaMode === "desktop" ? "true" : "false"}
              data-testid="cua-mode-desktop-btn"
              className="nous-segmented-btn"
              onClick={() => setCuaMode("desktop")}
            >
              <Monitor size={12} />
              <span>Desktop CUA</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={cuaMode === "mobile"}
              data-active={cuaMode === "mobile" ? "true" : "false"}
              data-testid="cua-mode-mobile-btn"
              className="nous-segmented-btn"
              onClick={() => setCuaMode("mobile")}
            >
              <Smartphone size={12} />
              <span>Mobile CUA</span>
            </button>
          </div>
          {cuaMode === "desktop" && capabilities && (
            <span
              className={`ui-badge mono ${capabilities.available ? "ui-badge-ok" : "ui-badge-warn"}`}
              data-testid="cua-provider-badge"
            >
              {capabilities.provider}
              {capabilities.helperVersion ? ` v${capabilities.helperVersion}` : ""}
            </span>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8, marginLeft: "auto", flexWrap: "nowrap", flexShrink: 0 }}>
          <select
            aria-label="选择目标节点"
            data-testid="cua-node-selector"
            className="ui-select"
            style={{ width: "auto", height: 28, fontSize: 12, minWidth: 160, maxWidth: 240, flexShrink: 0 }}
            value={selectedNodeId}
            onChange={(e) => {
              const nextId = e.target.value;
              setSelectedNodeId(nextId);
              onSelectNode?.(nextId);
            }}
          >
            {nodes.length === 0 && <option value="">暂无可用节点</option>}
            {nodes.map((n) => (
              <option key={n.id} value={n.id}>
                {formatNodeDisplay(n)} ({n.status === "online" ? "在线" : "离线"})
              </option>
            ))}
          </select>

          <button
            type="button"
            className="ui-btn ui-btn-subtle ui-btn-xs"
            data-testid="cua-refresh-all-btn"
            style={{ flexShrink: 0, whiteSpace: "nowrap" }}
            disabled={loadingDeck || !selectedNodeId}
            onClick={() => void loadNodeDeck(selectedNodeId, { refreshCaps: true })}
          >
            {loadingDeck ? <Loader2 size={12} className="nous-spin" /> : <RefreshCw size={12} />}
            <span>刷新节点状态</span>
          </button>
        </div>
      </header>

      {/* Main Scrollable Deck Body */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflow: "auto",
          padding: 16,
          display: "flex",
          flexDirection: "column",
          gap: 14,
        }}
      >
        {cuaMode === "mobile" ? (
          <Suspense
            fallback={
              <div
                className="nous-studio-card"
                style={{ padding: 28, alignItems: "center", justifyContent: "center", color: "var(--text-muted)" }}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 12.5 }}>
                  <Loader2 size={14} className="nous-spin" />
                  <span>正在加载移动设备 CUA 控制台...</span>
                </span>
              </div>
            }
          >
            <LazyMobileCuaDeck
              hubUrl={hubUrl}
              nodeId={selectedNodeId}
              selectedNode={selectedNode}
            />
          </Suspense>
        ) : (
          <>
        {/* Graceful Capability / OS / Security Banner */}
        {banner && (
          <section
            role="status"
            data-testid="cua-capability-banner"
            data-banner-kind={banner.kind}
            data-error-code={banner.code}
            style={{
              borderRadius: "var(--radius-md)",
              border:
                banner.kind === "insecure_transport" || banner.kind === "error"
                  ? "1px solid color-mix(in srgb, var(--status-danger) 40%, transparent)"
                  : "1px solid color-mix(in srgb, var(--status-warn) 40%, transparent)",
              background:
                banner.kind === "insecure_transport" || banner.kind === "error"
                  ? "var(--status-danger-bg)"
                  : "var(--status-warn-bg)",
              padding: "12px 14px",
              display: "flex",
              flexDirection: "column",
              gap: 10,
            }}
          >
            <div style={{ display: "flex", alignItems: "flex-start", gap: 10 }}>
              {banner.kind === "insecure_transport" ? (
                <ShieldAlert size={16} color="var(--status-danger)" style={{ flexShrink: 0, marginTop: 2 }} />
              ) : (
                <AlertTriangle size={16} color="var(--status-warn)" style={{ flexShrink: 0, marginTop: 2 }} />
              )}
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ fontWeight: 650, fontSize: 13.5, color: "var(--text-primary)" }}>
                  {banner.title}
                </div>
                <div style={{ fontSize: 12.5, color: "var(--text-secondary)", marginTop: 3, lineHeight: 1.5 }}>
                  {banner.description}
                </div>
              </div>
              <span className="ui-badge mono" style={{ flexShrink: 0 }}>
                {banner.code}
              </span>
            </div>

            {banner.showMacPermissionPanel && (
              <MacOsCuaPermissionPanel
                hubUrl={hubUrl}
                node={selectedNode}
                compact
                onRefreshNodes={() => {
                  onRefreshNodes?.();
                  if (selectedNodeId) void loadNodeDeck(selectedNodeId, { refreshCaps: true });
                }}
              />
            )}
          </section>
        )}

        {/* 2-Column Responsive Control Deck Layout (stacks cleanly to 1 column <= 960px) */}
        <div
          className="v2-cua-deck"
          data-testid="desktop-cua-control-deck"
        >
          {/* Region 1: Left Pane — Apps & Windows Tree */}
          <aside
            data-testid="cua-left-pane"
            style={{
              background: "var(--bg-surface)",
              border: "1px solid var(--border-hairline)",
              borderRadius: "var(--radius-md)",
              padding: 12,
              display: "flex",
              flexDirection: "column",
              gap: 12,
              minWidth: 0,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <div style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 650, fontSize: 13 }}>
                <AppWindow size={14} color="var(--accent-primary)" />
                <span>应用与窗口树</span>
                <span className="ui-badge mono">{windows.length}</span>
              </div>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                data-testid="cua-refresh-tree-btn"
                disabled={loadingDeck || !selectedNodeId}
                onClick={() => void loadNodeDeck(selectedNodeId)}
              >
                <RefreshCw size={11} />
                <span>刷新</span>
              </button>
            </div>

            {/* Launch App Form */}
            <form onSubmit={(e) => void handleLaunchApp(e)} style={{ display: "flex", gap: 6 }}>
              <input
                type="text"
                className="ui-input mono"
                data-testid="cua-launch-app-input"
                placeholder="启动应用 ID（如 com.apple.TextEdit）"
                style={{ flex: 1, height: 28, fontSize: 11.5 }}
                value={launchAppDraft}
                onChange={(e) => setLaunchAppDraft(e.target.value)}
              />
              <button
                type="submit"
                className="ui-btn ui-btn-xs"
                data-testid="cua-launch-app-btn"
                disabled={!launchAppDraft.trim() || actionBusy !== null || !capabilities?.available}
              >
                <Play size={11} />
                <span>启动</span>
              </button>
            </form>

            {/* Running Apps Filter Chips */}
            <div data-testid="cua-apps-list" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <div style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-muted)" }}>
                运行中应用 ({apps.length})
              </div>
              {apps.length === 0 ? (
                <div style={{ fontSize: 12, color: "var(--text-muted)", padding: "6px 8px", borderRadius: "var(--radius-sm)", border: "1px dashed var(--border-hairline)" }}>
                  暂无可列举的应用
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 4, maxHeight: 170, overflow: "auto" }}>
                  {apps.map((appInfo) => {
                    const policy = classifyDesktopCuaAppPolicy(appInfo.app);
                    const activeFilter = selectedAppFilter === appInfo.app.appId;
                    return (
                      <button
                        key={`${appInfo.app.appId}-${appInfo.app.pid}`}
                        type="button"
                        data-testid={`cua-app-item-${appInfo.app.appId}`}
                        onClick={() =>
                          setSelectedAppFilter((prev) =>
                            prev === appInfo.app.appId ? "" : appInfo.app.appId,
                          )
                        }
                        style={{
                          textAlign: "left",
                          padding: "6px 8px",
                          borderRadius: "var(--radius-sm)",
                          border: activeFilter
                            ? "1px solid var(--accent-primary)"
                            : "1px solid var(--border-hairline)",
                          background: activeFilter ? "var(--bg-active)" : "var(--bg-subtle)",
                          cursor: "pointer",
                          display: "flex",
                          flexDirection: "column",
                          gap: 3,
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                          <span style={{ fontWeight: 600, fontSize: 12, color: "var(--text-primary)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {appInfo.name}
                          </span>
                          <span className={`ui-badge ${policy.badgeClass}`} style={{ fontSize: 10 }}>
                            {policy.label}
                          </span>
                        </div>
                        <div className="mono" style={{ fontSize: 10.5, color: "var(--text-muted)", display: "flex", justifyContent: "space-between", gap: 6 }}>
                          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {appInfo.app.appId}
                          </span>
                          <span style={{ flexShrink: 0 }}>{appInfo.windowCount} 窗口</span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Open Windows Tree */}
            <div data-testid="cua-windows-list" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-muted)" }}>
                  打开的窗口 ({visibleWindows.length})
                </span>
                {selectedAppFilter && (
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    style={{ height: 20, fontSize: 11 }}
                    onClick={() => setSelectedAppFilter("")}
                  >
                    显示全部
                  </button>
                )}
              </div>
              {visibleWindows.length === 0 ? (
                <div style={{ fontSize: 12, color: "var(--text-muted)", padding: "8px 10px", borderRadius: "var(--radius-sm)", border: "1px dashed var(--border-hairline)" }}>
                  暂无可见窗口
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 340, overflow: "auto" }}>
                  {visibleWindows.map((win) => {
                    const isSelected = win.windowId === selectedWindowId;
                    const policy = classifyDesktopCuaAppPolicy(win.app);
                    return (
                      <div
                        key={win.windowId}
                        data-testid={`cua-window-item-${win.windowId}`}
                        data-selected={isSelected ? "true" : "false"}
                        data-policy-level={policy.level}
                        onClick={() => {
                          setSelectedWindowId(win.windowId);
                          setSelectedRef(null);
                          void captureWindowState(selectedNodeId, win.windowId);
                        }}
                        style={{
                          padding: "8px 10px",
                          borderRadius: "var(--radius-sm)",
                          border: isSelected
                            ? "1px solid var(--accent-primary)"
                            : "1px solid var(--border-hairline)",
                          background: isSelected ? "var(--bg-active)" : "var(--bg-canvas)",
                          cursor: "pointer",
                          display: "flex",
                          flexDirection: "column",
                          gap: 5,
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                          <span
                            style={{
                              fontWeight: 600,
                              fontSize: 12.5,
                              color: "var(--text-primary)",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                            title={win.title}
                          >
                            {win.title || win.windowId}
                          </span>
                          <span className={`ui-badge ${policy.badgeClass}`} style={{ fontSize: 10, flexShrink: 0 }}>
                            {policy.label}
                          </span>
                        </div>
                        <div
                          className="mono"
                          style={{
                            fontSize: 10.5,
                            color: "var(--text-muted)",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 6,
                          }}
                        >
                          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {win.app.appId}
                          </span>
                          <span style={{ flexShrink: 0 }}>
                            {Math.round(win.bounds.width)}×{Math.round(win.bounds.height)} @{win.dpiScale}x
                          </span>
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <button
                            type="button"
                            className="ui-btn ui-btn-xs"
                            data-testid={`cua-window-focus-btn-${win.windowId}`}
                            disabled={policy.blocked || actionBusy !== null}
                            onClick={(e) => {
                              e.stopPropagation();
                              void executeCuaAction(
                                { action: "focus", windowId: win.windowId },
                                { targetLabel: win.windowId },
                              );
                            }}
                          >
                            <Crosshair size={11} />
                            <span>置顶聚焦</span>
                          </button>
                          {win.minimized && <span className="ui-badge">已最小化</span>}
                          {win.focused && <span className="ui-badge ui-badge-accent">当前焦点</span>}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </aside>

          {/* Region 2: Center Stage — Interactive TTL Screenshot + AX Bounding-Box Overlay */}
          <section
            data-testid="cua-center-stage"
            style={{
              background: "var(--bg-surface)",
              border: "1px solid var(--border-hairline)",
              borderRadius: "var(--radius-md)",
              padding: 14,
              display: "flex",
              flexDirection: "column",
              gap: 12,
              minWidth: 0,
            }}
          >
            {/* Stage Toolbar */}
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", minWidth: 0 }}>
                <Layers size={14} color="var(--accent-primary)" />
                <strong style={{ fontSize: 13 }}>
                  {selectedWindow ? selectedWindow.title : "请选择左侧窗口"}
                </strong>
                {selectedWindow && (
                  <span className={`ui-badge ${selectedWindowPolicy.badgeClass}`} data-testid="cua-active-window-policy-badge">
                    {selectedWindowPolicy.label}
                  </span>
                )}
                {snapshot && snapshot.redactedPasswordCount > 0 && (
                  <span
                    className="ui-badge ui-badge-warn"
                    data-testid="cua-redacted-password-count"
                    title="密码框内容与像素已在节点侧脱敏屏蔽"
                  >
                    <Lock size={10} />
                    <span>{snapshot.redactedPasswordCount} 处密码域已脱敏</span>
                  </span>
                )}
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className={`ui-btn ui-btn-xs ${showOverlay ? "ui-btn-selected" : "ui-btn-subtle"}`}
                  data-testid="cua-toggle-overlay-btn"
                  aria-pressed={showOverlay}
                  onClick={() => setShowOverlay((v) => !v)}
                >
                  {showOverlay ? <Eye size={12} /> : <EyeOff size={12} />}
                  <span>AX 叠加层 ({projectedBoxes.length})</span>
                </button>
                <button
                  type="button"
                  className="ui-btn ui-btn-xs"
                  data-testid="cua-refresh-screenshot-btn"
                  disabled={!selectedWindowId || capturingView}
                  onClick={() => {
                    if (selectedNodeId && selectedWindowId) {
                      void captureWindowState(selectedNodeId, selectedWindowId);
                    }
                  }}
                >
                  {capturingView ? <Loader2 size={12} className="nous-spin" /> : <Camera size={12} />}
                  <span>刷新截图 / AX 树</span>
                </button>
              </div>
            </div>

            {/* Interactive Screenshot Canvas + SVG AX Overlay */}
            <div
              data-testid="cua-screenshot-stage"
              style={{
                position: "relative",
                width: "100%",
                minHeight: 280,
                maxHeight: 540,
                borderRadius: "var(--radius-sm)",
                border: "1px solid var(--border-hairline)",
                background: "var(--bg-subtle)",
                overflow: "auto",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                padding: 8,
              }}
            >
              {safeScreenshotUrl && overlayMetrics ? (
                <div
                  style={{
                    position: "relative",
                    display: "inline-block",
                    maxWidth: "100%",
                    lineHeight: 0,
                  }}
                >
                  <img
                    src={safeScreenshotUrl}
                    alt={selectedWindow ? `Desktop screenshot of ${selectedWindow.title}` : "Desktop CUA screenshot"}
                    data-testid="cua-screenshot-img"
                    style={{
                      display: "block",
                      maxWidth: "100%",
                      maxHeight: 510,
                      width: "auto",
                      height: "auto",
                      borderRadius: 4,
                      userSelect: "none",
                    }}
                  />
                  {showOverlay && (
                    <svg
                      data-testid="cua-ax-overlay-svg"
                      viewBox={`0 0 ${overlayMetrics.viewBoxWidth} ${overlayMetrics.viewBoxHeight}`}
                      preserveAspectRatio="none"
                      style={{
                        position: "absolute",
                        inset: 0,
                        width: "100%",
                        height: "100%",
                        pointerEvents: "auto",
                      }}
                    >
                      {projectedBoxes.map((box) => {
                        const isSelected = selectedRef === box.ref;
                        const isHovered = hoveredRef === box.ref;
                        const isPwd = isDesktopCuaPasswordNode(box.node);
                        const stroke = isPwd
                          ? "#f59e0b"
                          : isSelected
                            ? "#2563eb"
                            : isHovered
                              ? "#0ea5e9"
                              : "#10b981";
                        const fill = isPwd
                          ? "rgba(245, 158, 11, 0.18)"
                          : isSelected
                            ? "rgba(37, 99, 235, 0.2)"
                            : isHovered
                              ? "rgba(14, 165, 233, 0.16)"
                              : "rgba(16, 185, 129, 0.08)";
                        const labelText = `${box.ref}${box.node.name ? ` ${box.node.name}` : ""}`.slice(0, 28);
                        return (
                          <g
                            key={box.ref}
                            data-testid={`cua-ax-box-${box.ref}`}
                            data-selected={isSelected ? "true" : "false"}
                            style={{ cursor: "pointer" }}
                            onMouseEnter={() => setHoveredRef(box.ref)}
                            onMouseLeave={() => setHoveredRef((prev) => (prev === box.ref ? null : prev))}
                            onClick={() => setSelectedRef(box.ref)}
                          >
                            <rect
                              x={box.x}
                              y={box.y}
                              width={box.width}
                              height={box.height}
                              fill={fill}
                              stroke={stroke}
                              strokeWidth={Math.max(
                                overlayTypography.strokeWidth,
                                Math.round(overlayMetrics.effectiveDpr * 1.5),
                              )}
                              rx={overlayTypography.radius}
                            />
                            {(isSelected || isHovered || projectedBoxes.length <= 24) && (() => {
                              const labelW = Math.min(
                                Math.max(0, overlayMetrics.viewBoxWidth - box.x),
                                Math.max(
                                  overlayTypography.charWidth * 4 + overlayTypography.padX * 2,
                                  labelText.length * overlayTypography.charWidth + overlayTypography.padX * 2,
                                ),
                              );
                              const labelY = Math.max(0, box.y - overlayTypography.labelHeight - 2);
                              return (
                                <g>
                                  <rect
                                    x={box.x}
                                    y={labelY}
                                    width={labelW}
                                    height={overlayTypography.labelHeight}
                                    fill={stroke}
                                    rx={overlayTypography.radius}
                                  />
                                  <text
                                    x={box.x + overlayTypography.padX}
                                    y={labelY + overlayTypography.fontSize + overlayTypography.padY - 1}
                                    fill="#ffffff"
                                    fontSize={overlayTypography.fontSize}
                                    fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                                    fontWeight={600}
                                  >
                                    {labelText}
                                  </text>
                                </g>
                              );
                            })()}
                          </g>
                        );
                      })}
                    </svg>
                  )}
                </div>
              ) : (
                <div style={{ textAlign: "center", padding: 28, color: "var(--text-muted)", fontSize: 12.5 }}>
                  {capturingView ? (
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                      <Loader2 size={14} className="nous-spin" />
                      <span>正在通过签发 TTL Artifact 抓取窗口画面与 AX 树...</span>
                    </span>
                  ) : (
                    <span>请选择左侧窗口并点击「刷新截图 / AX 树」以查看实时画面（全程仅使用签名 TTL Artifact URL，绝不输出 raw base64）。</span>
                  )}
                </div>
              )}
            </div>

            {/* Compact Clickable AX Node Strip (allows selecting password/boundless AX nodes too) */}
            {flattenedNodes.length > 0 && (
              <div
                data-testid="cua-ax-node-strip"
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  flexWrap: "wrap",
                  maxHeight: 96,
                  overflow: "auto",
                  padding: "6px 8px",
                  borderRadius: "var(--radius-sm)",
                  background: "var(--bg-subtle)",
                  border: "1px solid var(--border-hairline)",
                }}
              >
                <span style={{ fontSize: 11, fontWeight: 600, color: "var(--text-muted)" }}>AX 元素:</span>
                {flattenedNodes.slice(0, 40).map(({ node }) => {
                  const isPwd = isDesktopCuaPasswordNode(node);
                  const isSel = selectedRef === node.ref;
                  return (
                    <button
                      key={node.ref}
                      type="button"
                      data-testid={`cua-ax-chip-${node.ref}`}
                      className={`ui-btn ui-btn-xs ${isSel ? "ui-btn-selected" : "ui-btn-subtle"}`}
                      style={{ height: 22, fontSize: 11, gap: 4 }}
                      onClick={() => setSelectedRef(node.ref)}
                    >
                      {isPwd && <Lock size={10} />}
                      <span className="mono">{node.ref}</span>
                      <span>{node.name || node.role}</span>
                    </button>
                  );
                })}
              </div>
            )}

            {/* Selected Element Action Bar */}
            <div
              data-testid="cua-selected-element-bar"
              style={{
                borderRadius: "var(--radius-sm)",
                border: "1px solid var(--border-hairline)",
                background: "var(--bg-canvas)",
                padding: 12,
                display: "flex",
                flexDirection: "column",
                gap: 10,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <span style={{ fontWeight: 650, fontSize: 12.5 }}>选中元素操控栏</span>
                  {selectedElement ? (
                    <>
                      <code className="ui-badge ui-badge-accent mono" data-testid="cua-selected-ref">
                        {selectedElement.ref}
                      </code>
                      <span className="ui-badge mono" data-testid="cua-selected-role">
                        {selectedElement.role}
                      </span>
                      {selectedElement.name && (
                        <span style={{ fontSize: 12, color: "var(--text-primary)", fontWeight: 500 }}>
                          {selectedElement.name}
                        </span>
                      )}
                      {selectedElementIsPassword ? (
                        <span
                          className="ui-badge ui-badge-warn"
                          data-testid="cua-password-lock-badge"
                        >
                          <Lock size={11} />
                          <span>{DESKTOP_CUA_PASSWORD_REDACTED} · 禁止输入</span>
                        </span>
                      ) : selectedElement.value ? (
                        <code className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          value: {selectedElement.value}
                        </code>
                      ) : null}
                    </>
                  ) : (
                    <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                      点击画布中的 AX 边框或上方元素标签以选中目标（未选中时仍可对窗口执行按键与滚动）
                    </span>
                  )}
                </div>

                {writeBlockedByDenylist && (
                  <span className="ui-badge ui-badge-danger" data-testid="cua-denylist-lock-badge">
                    <ShieldAlert size={11} />
                    <span>APP_DENYLISTED · 硬黑名单已锁定所有写入操作</span>
                  </span>
                )}
              </div>

              {/* Action Controls Row */}
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="ui-btn ui-btn-primary ui-btn-xs"
                  data-testid="cua-action-click-btn"
                  disabled={!selectedWindowId || !selectedElement || writeBlockedByDenylist || actionBusy !== null}
                  onClick={() => {
                    if (!selectedWindowId || !selectedElement) return;
                    void executeCuaAction({
                      action: "click",
                      windowId: selectedWindowId,
                      target: selectedElement.ref,
                      ...(snapshot?.snapshotId ? { snapshotId: snapshot.snapshotId } : {}),
                    });
                  }}
                >
                  <MousePointerClick size={12} />
                  <span>Click</span>
                </button>

                {/* Type Text (disabled & blocked on password fields and denylisted apps) */}
                <form
                  onSubmit={(e) => void handleTypeText(e)}
                  style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
                >
                  <input
                    type="text"
                    className="ui-input"
                    data-testid="cua-action-type-input"
                    disabled={typeTextDisabled || !selectedWindowId || actionBusy !== null}
                    placeholder={
                      selectedElementIsPassword
                        ? "密码框已锁 ([REDACTED_PASSWORD])"
                        : writeBlockedByDenylist
                          ? "黑名单应用已禁用输入"
                          : "输入文本（提交后不回显原文）"
                    }
                    style={{ height: 26, fontSize: 12, width: 210 }}
                    value={typeTextDisabled ? "" : typeTextDraft}
                    onChange={(e) => {
                      if (!typeTextDisabled) setTypeTextDraft(e.target.value);
                    }}
                  />
                  <button
                    type="submit"
                    className="ui-btn ui-btn-xs"
                    data-testid="cua-action-type-btn"
                    disabled={typeTextDisabled || !selectedWindowId || !typeTextDraft || actionBusy !== null}
                  >
                    <Type size={12} />
                    <span>Type Text</span>
                  </button>
                </form>

                {/* Press Key */}
                <form
                  onSubmit={(e) => void handlePressKey(e)}
                  style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
                >
                  <input
                    type="text"
                    className="ui-input mono"
                    data-testid="cua-action-key-input"
                    disabled={writeBlockedByDenylist || !selectedWindowId || actionBusy !== null}
                    placeholder="Enter / Cmd+S"
                    style={{ height: 26, fontSize: 11.5, width: 110 }}
                    value={pressKeyDraft}
                    onChange={(e) => setPressKeyDraft(e.target.value)}
                  />
                  <button
                    type="submit"
                    className="ui-btn ui-btn-xs"
                    data-testid="cua-action-key-btn"
                    disabled={writeBlockedByDenylist || !selectedWindowId || !pressKeyDraft.trim() || actionBusy !== null}
                  >
                    <Keyboard size={12} />
                    <span>Press Key</span>
                  </button>
                </form>

                {/* Scroll Up / Down */}
                <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  <button
                    type="button"
                    className="ui-btn ui-btn-xs"
                    data-testid="cua-action-scroll-up-btn"
                    disabled={writeBlockedByDenylist || !selectedWindowId || actionBusy !== null}
                    onClick={() => {
                      if (!selectedWindowId) return;
                      void executeCuaAction({
                        action: "scroll",
                        windowId: selectedWindowId,
                        ...(selectedElement ? { target: selectedElement.ref } : {}),
                        ...(snapshot?.snapshotId ? { snapshotId: snapshot.snapshotId } : {}),
                        direction: "up",
                        amount: 320,
                      });
                    }}
                  >
                    <ArrowUp size={12} />
                    <span>上滚</span>
                  </button>
                  <button
                    type="button"
                    className="ui-btn ui-btn-xs"
                    data-testid="cua-action-scroll-down-btn"
                    disabled={writeBlockedByDenylist || !selectedWindowId || actionBusy !== null}
                    onClick={() => {
                      if (!selectedWindowId) return;
                      void executeCuaAction({
                        action: "scroll",
                        windowId: selectedWindowId,
                        ...(selectedElement ? { target: selectedElement.ref } : {}),
                        ...(snapshot?.snapshotId ? { snapshotId: snapshot.snapshotId } : {}),
                        direction: "down",
                        amount: 320,
                      });
                    }}
                  >
                    <ArrowDown size={12} />
                    <span>下滚</span>
                  </button>
                </div>
              </div>
            </div>
          </section>
        </div>

        {/* Region 3: Footer Audit Strip */}
        <section
          data-testid="cua-audit-strip"
          style={{
            background: "var(--bg-surface)",
            border: "1px solid var(--border-hairline)",
            borderRadius: "var(--radius-md)",
            padding: 12,
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 650, fontSize: 12.5 }}>
              <Terminal size={13} color="var(--accent-primary)" />
              <span>本次会话 CUA 操作审计日志</span>
              <span className="ui-badge mono">{auditLogs.length}</span>
            </div>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <span className="ui-badge ui-badge-ok" style={{ fontSize: 10.5 }}>
                <ShieldCheck size={11} />
                <span>TTL Artifact · 密码脱敏保护</span>
              </span>
              {auditLogs.length > 0 && (
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  onClick={() => setAuditLogs([])}
                >
                  清空日志
                </button>
              )}
            </div>
          </div>

          {auditLogs.length === 0 ? (
            <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
              尚未执行手动 CUA 操作。所有动作、目标引用、耗时与状态码将在此实时记录。
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 4, maxHeight: 160, overflow: "auto" }}>
              {auditLogs.map((log) => (
                <div
                  key={log.id}
                  data-testid="cua-audit-log-row"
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
                    <code className="mono" style={{ color: "var(--text-primary)" }}>
                      {log.target}
                    </code>
                    {log.detail && (
                      <span style={{ color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {log.detail}
                      </span>
                    )}
                  </div>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                    <span className={`ui-badge mono ${log.ok ? "ui-badge-ok" : "ui-badge-danger"}`}>
                      {log.ok ? "OK" : log.code ?? "FAIL"}
                    </span>
                    <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                      {log.latencyMs}ms
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
          </>
        )}
      </div>
    </div>
  );
}
