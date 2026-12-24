import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ClipboardPaste,
  Globe,
  Loader2,
  MonitorPlay,
  ShieldCheck,
  Square,
  Type,
} from "lucide-react";
import {
  formatNodeDisplay,
  getHubApiToken,
  hubFetch,
  isCrossOriginHub,
  scaleCanvasPoint,
  toWsUrl,
  type NodeSummary,
} from "../lib/api.js";
import { macDragRegionProps } from "../lib/platform.js";
import { readDesktopClipboardText } from "../lib/tauri-bridge.js";

export interface BrowserTakeoverViewProps {
  hubUrl: string;
  nodes: NodeSummary[];
  /** True only on macOS Overlay titlebar; Windows/Linux never attach in-page drag regions. */
  isMacOverlay?: boolean;
  /** Optional left clearance (px) for macOS Overlay traffic lights when sidebar is collapsed. */
  topBarLeftInset?: number;
}

function isBrowserReadyNode(node: NodeSummary | null | undefined): boolean {
  return Boolean(node && node.status === "online" && node.capabilities?.agentBrowser);
}

function releaseLeaseKeepalive(active: { hubUrl: string; nodeId: string; leaseId: string }): void {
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

export function BrowserTakeoverView({
  hubUrl,
  nodes,
  isMacOverlay = false,
  topBarLeftInset = 0,
}: BrowserTakeoverViewProps) {
  const dragProps = macDragRegionProps(Boolean(isMacOverlay));

  const defaultReadyNode = nodes.find((n) => isBrowserReadyNode(n)) ?? nodes[0];
  const [nodeId, setNodeId] = useState(defaultReadyNode?.id ?? "");
  const [profileId, setProfileId] = useState("work-sso");
  const [targetUrl, setTargetUrl] = useState("https://example.com");
  const [leaseId, setLeaseId] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [fps, setFps] = useState(0);
  const [latencyMs, setLatencyMs] = useState(0);
  const [resolution, setResolution] = useState<{ w: number; h: number }>({ w: 1280, h: 720 });
  const [pasteText, setPasteText] = useState("");
  const [ssoHealth, setSsoHealth] = useState<{ status: string; detail?: string; currentUrl?: string } | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imeInputRef = useRef<HTMLInputElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const activeLeaseRef = useRef<{ hubUrl: string; nodeId: string; leaseId: string } | null>(null);
  const userSelectedNodeRef = useRef(false);
  const lastMouseMoveAtRef = useRef(0);
  const deviceSizeRef = useRef<{ w: number; h: number }>({ w: 1280, h: 720 });
  const fpsCounterRef = useRef<{ count: number; windowStart: number }>({
    count: 0,
    windowStart: Date.now(),
  });

  const selectedNode = nodes.find((n) => n.id === nodeId) ?? null;
  const nodeOnline = selectedNode?.status === "online";
  const browserCapable = Boolean(selectedNode?.capabilities?.agentBrowser);
  const canStartTakeover = Boolean(nodeId && profileId.trim() && nodeOnline && browserCapable && !connecting);

  // Default-select the first ready node (online + agentBrowser) unless the user manually chose a node (PR-C-6)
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

  // Unmount cleanup: close WS & release any active browser lease with `keepalive: true` so route switches never leak leases (PR-A-P0-8)
  useEffect(() => {
    return () => {
      wsRef.current?.close();
      wsRef.current = null;
      const active = activeLeaseRef.current;
      if (active) {
        activeLeaseRef.current = null;
        releaseLeaseKeepalive(active);
      }
    };
  }, []);

  function startStream() {
    if (!nodeId || !profileId.trim()) return;
    stopStream();

    const wsToken = isCrossOriginHub(hubUrl) ? getHubApiToken() : null;
    const url = toWsUrl(
      hubUrl,
      `/ws/browser/${encodeURIComponent(nodeId)}/${encodeURIComponent(profileId.trim())}?maxFps=15`,
      wsToken,
    );
    const ws = new WebSocket(url);
    wsRef.current = ws;

    ws.onopen = () => {
      setStreaming(true);
      setConnecting(false);
      fpsCounterRef.current = { count: 0, windowStart: Date.now() };
    };

    ws.onmessage = (evt) => {
      let msg: {
        type: string;
        seq?: number;
        data?: string;
        metadata?: { deviceWidth?: number; deviceHeight?: number; timestampMs?: number };
        message?: string;
      };
      try {
        msg = JSON.parse(String(evt.data));
      } catch {
        return;
      }

      if (msg.type === "error") {
        setStatusMsg(msg.message ?? "远程浏览器画面连接异常");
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

          if (msg.metadata?.timestampMs) {
            setLatencyMs(Math.max(1, Date.now() - msg.metadata.timestampMs));
          }
          fpsCounterRef.current.count += 1;
          const elapsed = Date.now() - fpsCounterRef.current.windowStart;
          if (elapsed >= 1000) {
            setFps(Math.round((fpsCounterRef.current.count * 1000) / elapsed));
            fpsCounterRef.current = { count: 0, windowStart: Date.now() };
          }
        };
        img.src = `data:image/jpeg;base64,${msg.data}`;
      }
    };

    ws.onerror = () => {
      setConnecting(false);
    };

    ws.onclose = () => {
      setStreaming(false);
      setConnecting(false);
    };
  }

  function stopStream() {
    if (wsRef.current) {
      wsRef.current.close();
      wsRef.current = null;
    }
    setStreaming(false);
    setConnecting(false);
  }

  // Merged 1-click primary CTA: release any residual lease, open target URL on node browser profile & start live takeover stream (P1-16 / P2)
  async function handleStartTakeover() {
    if (!canStartTakeover) return;
    stopStream();
    setConnecting(true);
    setStatusMsg(null);
    try {
      const residual =
        activeLeaseRef.current ??
        (leaseId && nodeId ? { hubUrl, nodeId, leaseId } : null);
      if (residual) {
        activeLeaseRef.current = null;
        setLeaseId(null);
        try {
          await hubFetch(
            residual.hubUrl,
            `/api/v1/nodes/${encodeURIComponent(residual.nodeId)}/browser/lease/${encodeURIComponent(residual.leaseId)}`,
            { method: "DELETE" },
          );
        } catch {
          // Best-effort cleanup of stale/expired lease before opening a fresh lease
        }
      }

      const res = await hubFetch<{ lease: { leaseId: string } }>(
        hubUrl,
        `/api/v1/nodes/${encodeURIComponent(nodeId)}/browser/lease`,
        {
          method: "POST",
          body: JSON.stringify({
            profileId: profileId.trim(),
            sessionId: "web-takeover",
            initialUrl: targetUrl.trim() || "about:blank",
          }),
        },
      );
      activeLeaseRef.current = { hubUrl, nodeId, leaseId: res.lease.leaseId };
      setLeaseId(res.lease.leaseId);
      setStatusMsg(`已打开页面并建立远程画面连接（档案：${profileId.trim()}）。`);
      startStream();
    } catch (err) {
      setConnecting(false);
      setStatusMsg(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleStopAndRelease() {
    stopStream();
    const targetLeaseId = leaseId ?? activeLeaseRef.current?.leaseId ?? null;
    const targetNodeId = activeLeaseRef.current?.nodeId ?? nodeId;
    activeLeaseRef.current = null;
    if (!targetNodeId || !targetLeaseId) {
      setLeaseId(null);
      return;
    }
    try {
      await hubFetch(
        hubUrl,
        `/api/v1/nodes/${encodeURIComponent(targetNodeId)}/browser/lease/${encodeURIComponent(targetLeaseId)}`,
        { method: "DELETE" },
      );
      setLeaseId(null);
      setStatusMsg("已断开远程接管并释放页面标签（浏览器登录状态继续保留）。");
    } catch (err) {
      setLeaseId(null);
      setStatusMsg(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSsoProbe() {
    if (!nodeId || !profileId.trim() || !targetUrl.trim() || !browserCapable) return;
    setStatusMsg(null);
    try {
      const res = await hubFetch<{ health: { status: string; detail?: string; currentUrl?: string } }>(
        hubUrl,
        `/api/v1/nodes/${encodeURIComponent(nodeId)}/browser/sso-probe`,
        {
          method: "POST",
          body: JSON.stringify({
            profileId: profileId.trim(),
            checkUrl: targetUrl.trim(),
            loginUrlPattern: "login",
          }),
        },
      );
      setSsoHealth(res.health);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    }
  }

  function sendMouse(
    eventType: "mousePressed" | "mouseReleased" | "mouseMoved" | "mouseWheel",
    e: React.MouseEvent<HTMLCanvasElement> | React.WheelEvent<HTMLCanvasElement>,
  ) {
    const ws = wsRef.current;
    const canvas = canvasRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || !canvas) return;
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

    if (eventType === "mousePressed") {
      // Focus hidden IME trap so Chinese/CJK composition works directly after clicking an input!
      imeInputRef.current?.focus();
    }

    const button = e.button === 2 ? "right" : e.button === 1 ? "middle" : "left";
    const wheel = "deltaY" in e ? { deltaX: e.deltaX, deltaY: e.deltaY } : {};
    ws.send(
      JSON.stringify({
        type: "input_mouse",
        eventType,
        x,
        y,
        button: eventType === "mouseMoved" ? "none" : button,
        clickCount: eventType === "mousePressed" ? 1 : 0,
        ...wheel,
      }),
    );
  }

  // Throttled (~50ms) mouseMove forwarding so hover menus & tooltips work on remote Chrome (PR-A-P0-8)
  function handleCanvasMouseMove(e: React.MouseEvent<HTMLCanvasElement>) {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const now = Date.now();
    if (now - lastMouseMoveAtRef.current < 50) return;
    lastMouseMoveAtRef.current = now;
    sendMouse("mouseMoved", e);
  }

  function sendInsertText(text: string) {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || !text) return;
    ws.send(JSON.stringify({ type: "insert_text", text }));
  }

  // Uses native Tauri desktop clipboard bridge when available, with Web fallback (P2-7)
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
      setStatusMsg("未能读取剪贴板（请在下方输入框粘贴文本后点击发送）。");
    }
  }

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
          <Globe size={17} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
          <h1
            {...dragProps}
            className="nous-topbar-title"
            style={{ fontSize: "var(--font-size-md)", fontWeight: 650 }}
          >
            远程浏览器接管
          </h1>
          <span
            className={`ui-badge ${streaming ? "ui-badge-ok" : ""} nous-topbar-secondary-badge`}
            style={{ flexShrink: 0 }}
          >
            {streaming
              ? `实时画面 · ${fps} FPS · ${latencyMs}ms`
              : connecting
                ? "连接中..."
                : "未连接"}
          </span>
          <div {...dragProps} className="nous-topbar-drag-spacer" />
        </div>

        {streaming && (
          <span
            className="mono nous-topbar-secondary-badge"
            style={{ fontSize: 11.5, color: "var(--text-muted)", flexShrink: 0 }}
          >
            {resolution.w}×{resolution.h}
          </span>
        )}
      </header>

      {/* Mobile-only compact meta strip (<= 640px) */}
      <div className="nous-mobile-meta-strip">
        <span className={`ui-badge ${streaming ? "ui-badge-ok" : ""}`}>
          {streaming
            ? `实时画面 · ${fps} FPS · ${latencyMs}ms`
            : connecting
              ? "连接中..."
              : "未连接"}
        </span>
        {streaming && (
          <span className="ui-badge mono">
            {resolution.w}×{resolution.h}
          </span>
        )}
      </div>

      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "18px 24px 28px" }}>
        <div style={{ maxWidth: 1040, margin: "0 auto", display: "flex", flexDirection: "column", gap: 14 }}>
          <p style={{ margin: 0, fontSize: 12.5, color: "var(--text-muted)" }}>
            直接操作远端节点的浏览器画面，快速完成企业 SSO 登录、二次验证或短信验证码输入（支持悬停菜单、中文输入法与剪贴板直传）。
          </p>

          {/* Node browser capability readiness warning (P1-16) */}
          {selectedNode && (!nodeOnline || !browserCapable) && (
            <div
              style={{
                padding: "10px 14px",
                borderRadius: "var(--radius-md)",
                background: "var(--status-warn-bg)",
                color: "var(--status-warn)",
                fontSize: 12.5,
                display: "flex",
                alignItems: "center",
                gap: 8,
              }}
            >
              <AlertTriangle size={15} style={{ flexShrink: 0 }} />
              <span>
                {!nodeOnline
                  ? `节点「${formatNodeDisplay(selectedNode)}」当前离线，无法启动远程浏览器。`
                  : `节点「${formatNodeDisplay(selectedNode)}」尚未就绪远程浏览器引擎（agent-browser 未检测到），请切换其他就绪节点或在目标节点检查环境。`}
              </span>
            </div>
          )}

          <div
            style={{
              border: "1px solid var(--border-hairline)",
              borderRadius: "var(--radius-md)",
              padding: 14,
              background: "var(--bg-surface)",
              display: "flex",
              flexDirection: "column",
              gap: 12,
            }}
          >
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
              <select
                id="browser-node-select"
                className="ui-select"
                style={{ minWidth: 240, width: "auto", maxWidth: "100%" }}
                value={nodeId}
                onChange={(e) => {
                  userSelectedNodeRef.current = true;
                  stopStream();
                  const prevLease = activeLeaseRef.current;
                  if (prevLease) {
                    activeLeaseRef.current = null;
                    releaseLeaseKeepalive(prevLease);
                  }
                  setLeaseId(null);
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
              <input
                id="browser-profile-input"
                className="ui-input mono"
                style={{ width: 140 }}
                placeholder="浏览器档案名"
                title="同一档案共享登录态与 Cookie"
                value={profileId}
                onChange={(e) => setProfileId(e.target.value)}
              />
              <input
                id="browser-url-input"
                className="ui-input mono"
                style={{ flex: 1, minWidth: 200 }}
                placeholder="输入目标网址 (https://...)"
                value={targetUrl}
                onChange={(e) => setTargetUrl(e.target.value)}
              />
              <button
                id="browser-sso-probe-btn"
                type="button"
                className="ui-btn ui-btn-sm"
                onClick={() => void handleSsoProbe()}
                disabled={!nodeId || !nodeOnline || !browserCapable}
                title="检查该档案是否保持有效登录态"
              >
                <ShieldCheck size={13} /> 检查登录态
              </button>

              {!streaming ? (
                <button
                  id="browser-takeover-start-btn"
                  type="button"
                  className="ui-btn ui-btn-primary ui-btn-sm"
                  onClick={() => void handleStartTakeover()}
                  disabled={!canStartTakeover}
                >
                  {connecting ? <Loader2 size={13} className="animate-spin" /> : <MonitorPlay size={13} />}
                  <span>{connecting ? "正在打开..." : "打开页面并开始接管"}</span>
                </button>
              ) : (
                <button
                  id="browser-takeover-stop-btn"
                  type="button"
                  className="ui-btn ui-btn-danger ui-btn-sm"
                  onClick={() => void handleStopAndRelease()}
                >
                  <Square size={13} /> 结束接管
                </button>
              )}
            </div>

            {(statusMsg || ssoHealth) && (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                {statusMsg && <span className="ui-badge">{statusMsg}</span>}
                {ssoHealth && (
                  <span className={`ui-badge ${ssoHealth.status === "healthy" ? "ui-badge-ok" : "ui-badge-warn"}`}>
                    登录态：{ssoHealth.status === "healthy" ? "正常有效" : ssoHealth.status}
                    {ssoHealth.detail ? ` — ${ssoHealth.detail}` : ""}
                  </span>
                )}
              </div>
            )}

            {/* Chinese IME & One-Click Clipboard / OTP Paste Bar */}
            <div className="ime-helper-bar">
              <Type size={14} color="var(--text-muted)" />
              <input
                id="browser-paste-input"
                className="ui-input"
                style={{ flex: 1, minWidth: 200 }}
                placeholder="输入或粘贴中文、密码、短信验证码，回车一键输入到远端网页焦点处..."
                value={pasteText}
                onChange={(e) => setPasteText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && pasteText) {
                    sendInsertText(pasteText);
                    setPasteText("");
                  }
                }}
              />
              <button
                id="browser-send-text-btn"
                type="button"
                className="ui-btn ui-btn-primary ui-btn-sm"
                onClick={() => void handlePasteClipboard()}
                disabled={!streaming}
              >
                <ClipboardPaste size={13} /> {pasteText ? "发送文本" : "粘贴剪贴板"}
              </button>
            </div>

            {/* Live Canvas Stage with Hidden Chinese IME Trap */}
            <div className="browser-canvas-wrap">
              <input
                ref={imeInputRef}
                aria-label="Hidden Chinese IME bridge"
                style={{ position: "absolute", opacity: 0, width: 1, height: 1, pointerEvents: "none" }}
                onCompositionEnd={(e) => {
                  const text = e.currentTarget.value;
                  if (text) sendInsertText(text);
                  e.currentTarget.value = "";
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  const ws = wsRef.current;
                  if (!ws || ws.readyState !== WebSocket.OPEN) return;
                  if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
                    sendInsertText(e.key);
                    e.currentTarget.value = "";
                    e.preventDefault();
                  } else if (
                    [
                      "Enter",
                      "Backspace",
                      "Tab",
                      "Escape",
                      "ArrowUp",
                      "ArrowDown",
                      "ArrowLeft",
                      "ArrowRight",
                    ].includes(e.key)
                  ) {
                    ws.send(JSON.stringify({ type: "input_keyboard", eventType: "keyDown", key: e.key, code: e.code }));
                    ws.send(JSON.stringify({ type: "input_keyboard", eventType: "keyUp", key: e.key, code: e.code }));
                    e.preventDefault();
                  }
                }}
              />
              <canvas
                ref={canvasRef}
                id="browser-takeover-canvas"
                className="browser-canvas"
                onMouseDown={(e) => sendMouse("mousePressed", e)}
                onMouseUp={(e) => sendMouse("mouseReleased", e)}
                onMouseMove={handleCanvasMouseMove}
                onWheel={(e) => sendMouse("mouseWheel", e)}
                onContextMenu={(e) => e.preventDefault()}
              />
              {!streaming && (
                <div style={{ position: "absolute", color: "#a1a1aa", textAlign: "center", padding: 24 }}>
                  <p style={{ margin: "0 0 6px", fontWeight: 500 }}>远端浏览器画面未开启</p>
                  <p style={{ margin: 0, fontSize: 12 }}>
                    选择就绪节点并输入目标网址，点击「打开页面并开始接管」即可直接操作远端浏览器。
                  </p>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
