import { useEffect, useRef, useState } from "react";
import {
  ClipboardPaste,
  Globe,
  MonitorPlay,
  ShieldCheck,
  Square,
  Type,
} from "lucide-react";
import {
  getHubApiToken,
  hubFetch,
  isCrossOriginHub,
  scaleCanvasPoint,
  toWsUrl,
  type NodeSummary,
} from "../lib/api.js";

interface BrowserTakeoverViewProps {
  hubUrl: string;
  nodes: NodeSummary[];
}

export function BrowserTakeoverView({ hubUrl, nodes }: BrowserTakeoverViewProps) {
  const [nodeId, setNodeId] = useState(nodes[0]?.id ?? "");
  const [profileId, setProfileId] = useState("work-sso");
  const [targetUrl, setTargetUrl] = useState("https://example.com");
  const [leaseId, setLeaseId] = useState<string | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [fps, setFps] = useState(0);
  const [latencyMs, setLatencyMs] = useState(0);
  const [frameSeq, setFrameSeq] = useState(0);
  const [resolution, setResolution] = useState<{ w: number; h: number }>({ w: 1280, h: 720 });
  const [pasteText, setPasteText] = useState("");
  const [ssoHealth, setSsoHealth] = useState<{ status: string; detail?: string; currentUrl?: string } | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imeInputRef = useRef<HTMLInputElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const deviceSizeRef = useRef<{ w: number; h: number }>({ w: 1280, h: 720 });
  const fpsCounterRef = useRef<{ count: number; windowStart: number }>({
    count: 0,
    windowStart: Date.now(),
  });

  useEffect(() => {
    if (!nodeId && nodes[0]) setNodeId(nodes[0].id);
  }, [nodes, nodeId]);

  useEffect(() => {
    return () => {
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, []);

  async function handleAcquireAndOpen() {
    if (!nodeId || !profileId.trim()) return;
    setStatusMsg(null);
    try {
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
      setLeaseId(res.lease.leaseId);
      setStatusMsg(`Tab lease acquired (${res.lease.leaseId}) on shared profile "${profileId}".`);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleReleaseLease() {
    if (!nodeId || !leaseId) return;
    await hubFetch(
      hubUrl,
      `/api/v1/nodes/${encodeURIComponent(nodeId)}/browser/lease/${encodeURIComponent(leaseId)}`,
      { method: "DELETE" },
    );
    setLeaseId(null);
    setStatusMsg("Tab lease released (host Chrome kept alive for sibling leases).");
  }

  async function handleSsoProbe() {
    if (!nodeId || !profileId.trim() || !targetUrl.trim()) return;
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

  function startStream() {
    if (!nodeId || !profileId.trim()) return;
    stopStream();
    setStatusMsg(null);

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
        setStatusMsg(msg.message ?? "Browser stream error");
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

          setFrameSeq(seq);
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

    ws.onclose = () => {
      setStreaming(false);
    };
  }

  function stopStream() {
    if (wsRef.current) {
      wsRef.current.close();
      wsRef.current = null;
    }
    setStreaming(false);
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

  function sendInsertText(text: string) {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || !text) return;
    ws.send(JSON.stringify({ type: "insert_text", text }));
  }

  async function handlePasteClipboard() {
    if (pasteText) {
      sendInsertText(pasteText);
      setPasteText("");
      return;
    }
    try {
      const clip = await navigator.clipboard.readText();
      if (clip) sendInsertText(clip);
    } catch {
      setStatusMsg("请在下方输入框粘贴文本后点击发送（浏览器剪贴板权限未开启）。");
    }
  }

  return (
    <div style={{ height: "100%", overflowY: "auto", padding: "22px 26px" }}>
      <div style={{ maxWidth: 1040, margin: "0 auto", display: "flex", flexDirection: "column", gap: 14 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 10 }}>
          <div>
            <h1 style={{ margin: 0, fontSize: 19, fontWeight: 650, display: "flex", alignItems: "center", gap: 8 }}>
              <Globe size={19} color="var(--accent-primary)" />
              <span>浏览器实时接管 (Browser Takeover)</span>
              <span className={`ui-badge ${streaming ? "ui-badge-ok" : ""}`}>
                {streaming ? `LIVE · ${fps} FPS · ${latencyMs}ms` : "空闲"}
              </span>
            </h1>
            <p style={{ margin: "3px 0 0", fontSize: 12.5, color: "var(--text-muted)" }}>
              单 Profile 多 Tab 租约 · 真 Ack 背压实时画布 · 原生中文 IME 与验证码一键注入。
            </p>
          </div>
          <span className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
            {resolution.w}×{resolution.h} · seq #{frameSeq}
          </span>
        </div>

        <div
          style={{
            border: "1px solid var(--border-hairline)",
            borderRadius: 12,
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
              style={{ width: 185 }}
              value={nodeId}
              onChange={(e) => setNodeId(e.target.value)}
            >
              {nodes.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.name} ({n.platform})
                </option>
              ))}
            </select>
            <input
              id="browser-profile-input"
              className="ui-input mono"
              style={{ width: 140 }}
              placeholder="Profile ID"
              value={profileId}
              onChange={(e) => setProfileId(e.target.value)}
            />
            <input
              id="browser-url-input"
              className="ui-input mono"
              style={{ flex: 1, minWidth: 200 }}
              placeholder="https://..."
              value={targetUrl}
              onChange={(e) => setTargetUrl(e.target.value)}
            />
            <button id="browser-lease-btn" type="button" className="ui-btn ui-btn-sm" onClick={() => void handleAcquireAndOpen()} disabled={!nodeId}>
              打开 Tab 租约
            </button>
            {leaseId && (
              <button type="button" className="ui-btn ui-btn-sm" onClick={() => void handleReleaseLease()}>
                释放租约
              </button>
            )}
            <button id="browser-sso-probe-btn" type="button" className="ui-btn ui-btn-sm" onClick={() => void handleSsoProbe()} disabled={!nodeId}>
              <ShieldCheck size={13} /> SSO 探活
            </button>
            {!streaming ? (
              <button id="browser-takeover-start-btn" type="button" className="ui-btn ui-btn-primary ui-btn-sm" onClick={startStream} disabled={!nodeId}>
                <MonitorPlay size={13} /> 开始接管
              </button>
            ) : (
              <button id="browser-takeover-stop-btn" type="button" className="ui-btn ui-btn-danger ui-btn-sm" onClick={stopStream}>
                <Square size={13} /> 停止推流
              </button>
            )}
          </div>

          {(statusMsg || ssoHealth) && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              {statusMsg && <span className="ui-badge">{statusMsg}</span>}
              {ssoHealth && (
                <span className={`ui-badge ${ssoHealth.status === "healthy" ? "ui-badge-ok" : "ui-badge-warn"}`}>
                  SSO: {ssoHealth.status} {ssoHealth.detail ? `— ${ssoHealth.detail}` : ""}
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
              placeholder="输入或粘贴中文、密码、短信验证码，一键通过 insertText 注入远端 Chrome..."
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
              <ClipboardPaste size={13} /> {pasteText ? "发送文本 (IME)" : "粘贴剪贴板"}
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
                } else if (["Enter", "Backspace", "Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.key)) {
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
              onWheel={(e) => sendMouse("mouseWheel", e)}
              onContextMenu={(e) => e.preventDefault()}
            />
            {!streaming && (
              <div style={{ position: "absolute", color: "#a1a1aa", textAlign: "center", padding: 24 }}>
                <p style={{ margin: "0 0 6px", fontWeight: 500 }}>远端浏览器画面未启动</p>
                <p style={{ margin: 0, fontSize: 12 }}>
                  先点击「打开 Tab 租约」打开目标页面，再点击「开始接管」建立真 Ack 背压实时画布。
                </p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
