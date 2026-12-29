import { useCallback, useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal as XTermTerminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import {
  ChevronDown,
  ChevronRight,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  SlidersHorizontal,
  Square,
  Terminal,
  Wifi,
  WifiOff,
} from "lucide-react";
import {
  formatNodeDisplay,
  getHubApiToken,
  hubFetch,
  isCrossOriginHub,
  toWsUrl,
  type NodeSummary,
  type PtyListResponse,
  type PtyTerminalSummary,
} from "../../lib/api.js";
import { defaultShellForPlatform, getTerminalStateBadgeMeta } from "./helpers.js";

export { getTerminalStateBadgeMeta };

export interface InspectorTerminalPaneProps {
  hubUrl: string;
  nodes: NodeSummary[];
  initialNodeId?: string;
  initialTerminalName?: string | null;
  onClearInitialTerminalName?: () => void;
  defaultCwd?: string;
}

export function InspectorTerminalPane({
  hubUrl,
  nodes,
  initialNodeId,
  initialTerminalName = null,
  onClearInitialTerminalName,
  defaultCwd,
}: InspectorTerminalPaneProps) {
  const requestedNodeId = initialNodeId || "";
  const [nodeId, setNodeId] = useState(requestedNodeId || nodes[0]?.id || "");
  const [terminals, setTerminals] = useState<PtyTerminalSummary[]>([]);
  const [activeName, setActiveName] = useState("");
  const [available, setAvailable] = useState<boolean | null>(null);
  const [backend, setBackend] = useState<"herdr" | "builtin" | null>(null);
  const [herdrAvailable, setHerdrAvailable] = useState<boolean | null>(null);
  const [defaultNodeCwd, setDefaultNodeCwd] = useState("");
  const [newName, setNewName] = useState("dev-shell");
  const [newCwd, setNewCwd] = useState(defaultCwd || "");
  const [newCmd, setNewCmd] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [spawning, setSpawning] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);
  const [reconnectNonce, setReconnectNonce] = useState(0);

  const termContainerRef = useRef<HTMLDivElement | null>(null);
  const xtermRef = useRef<XTermTerminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const cwdDirtyRef = useRef(Boolean(defaultCwd));
  const cmdDirtyRef = useRef(false);
  const nameDirtyRef = useRef(false);
  const prevDefaultCwdRef = useRef(defaultCwd);
  const listReqSeqRef = useRef(0);
  const reconnectAttemptRef = useRef(0);
  const pendingAutoAttachRef = useRef<string | null>(initialTerminalName?.trim() || null);

  const selectedNode = nodes.find((n) => n.id === nodeId) ?? null;
  const activeTerminal = terminals.find((t) => t.name === activeName || t.address === activeName) ?? null;
  const isAttached = Boolean(activeName);

  // Track requested initialTerminalName so jump-to-terminal survives nodeId switch
  useEffect(() => {
    const clean = initialTerminalName?.trim() || null;
    if (clean) {
      pendingAutoAttachRef.current = clean;
    }
  }, [initialTerminalName]);

  // Reactively adopt initialNodeId when caller switches target node
  useEffect(() => {
    if (requestedNodeId) {
      setNodeId(requestedNodeId);
    }
  }, [requestedNodeId]);

  useEffect(() => {
    if (!nodeId && nodes[0]) {
      setNodeId(nodes[0].id);
    }
  }, [nodes, nodeId]);

  // Sync defaultCwd when session/worktree changes
  useEffect(() => {
    if (defaultCwd !== prevDefaultCwdRef.current) {
      prevDefaultCwdRef.current = defaultCwd;
      if (defaultCwd) {
        setNewCwd(defaultCwd);
        cwdDirtyRef.current = true;
      } else {
        cwdDirtyRef.current = false;
        setNewCwd(defaultNodeCwd || "");
      }
    }
  }, [defaultCwd, defaultNodeCwd]);

  // Reset per-node transient state when nodeId changes (including stale defaultNodeCwd)
  useEffect(() => {
    if (!pendingAutoAttachRef.current) {
      setActiveName("");
    }
    reconnectAttemptRef.current = 0;
    setTerminals([]);
    setAvailable(null);
    setBackend(null);
    setHerdrAvailable(null);
    setDefaultNodeCwd("");
    if (!cwdDirtyRef.current && !defaultCwd) {
      setNewCwd("");
    }
    setNotice(null);
    setWsConnected(false);
  }, [nodeId, defaultCwd]);

  // Reset reconnect attempt counter when switching target terminal
  useEffect(() => {
    reconnectAttemptRef.current = 0;
  }, [activeName]);

  // Auto-attach requested terminal once target nodeId is active
  useEffect(() => {
    const pending = pendingAutoAttachRef.current;
    if (!pending || !nodeId) return;
    if (requestedNodeId && nodeId !== requestedNodeId) return;
    pendingAutoAttachRef.current = null;
    setActiveName(pending);
    onClearInitialTerminalName?.();
  }, [nodeId, requestedNodeId, initialTerminalName, onClearInitialTerminalName]);

  useEffect(() => {
    if (!cmdDirtyRef.current) {
      setNewCmd(defaultShellForPlatform(selectedNode?.platform));
    }
  }, [nodeId, selectedNode?.platform]);

  const refreshList = useCallback(async () => {
    if (!nodeId) return;
    const seq = ++listReqSeqRef.current;
    setNotice(null);
    try {
      const res = await hubFetch<PtyListResponse>(
        hubUrl,
        `/api/v1/nodes/${encodeURIComponent(nodeId)}/pty`,
      );
      if (seq !== listReqSeqRef.current) return;
      setAvailable(Boolean(res.available));
      setBackend(res.backend ?? null);
      setHerdrAvailable(typeof res.herdrAvailable === "boolean" ? res.herdrAvailable : null);
      if (res.defaultCwd) {
        setDefaultNodeCwd(res.defaultCwd);
        if (!cwdDirtyRef.current && !defaultCwd) {
          setNewCwd(res.defaultCwd);
        }
      }
      if (Array.isArray(res.defaultShell) && res.defaultShell.length > 0 && !cmdDirtyRef.current) {
        setNewCmd(res.defaultShell.join(" "));
      }
      setTerminals(res.terminals ?? []);
    } catch (err) {
      if (seq !== listReqSeqRef.current) return;
      setAvailable(false);
      setNotice(err instanceof Error ? err.message : String(err));
    }
  }, [hubUrl, nodeId, defaultCwd]);

  useEffect(() => {
    void refreshList();
  }, [refreshList]);

  // Effect 1: Mount xterm ONLY when a PTY session is active (eliminates 70% black void when idle)
  useEffect(() => {
    if (!isAttached) return;
    const el = termContainerRef.current;
    if (!el) return;

    const term = new XTermTerminal({
      cursorBlink: true,
      fontFamily:
        '"Cascadia Mono", "JetBrains Mono", "SF Mono", Menlo, Consolas, "Microsoft YaHei UI", "PingFang SC", ui-monospace, monospace',
      fontSize: 12,
      lineHeight: 1.35,
      scrollback: 5000,
      theme: {
        background: "#0b0d10",
        foreground: "#e4e4e7",
        cursor: "#60a5fa",
        selectionBackground: "rgba(96, 165, 250, 0.3)",
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);

    const safeFit = () => {
      if (el.clientWidth > 0 && el.clientHeight > 0) {
        try {
          fit.fit();
        } catch {
          // ignore layout race
        }
      }
    };
    safeFit();
    const rafId = window.requestAnimationFrame(safeFit);

    // Use U+2060 word joiners around '+' so Ctrl+C never breaks across lines
    term.writeln(
      "\x1b[90mNous 交互式终端 · 已接入实时 PTY，可直接键盘输入（支持 Ctrl\u2060+\u2060C / Tab / 窗口自适应）\x1b[0m",
    );

    const dataDisposable = term.onData((data) => {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "input", data }));
      }
    });

    const resizeDisposable = term.onResize(({ cols, rows }) => {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "resize", cols, rows }));
      }
    });

    xtermRef.current = term;
    fitRef.current = fit;

    const ro = new ResizeObserver(() => {
      safeFit();
    });
    ro.observe(el);

    return () => {
      window.cancelAnimationFrame(rafId);
      dataDisposable.dispose();
      resizeDisposable.dispose();
      ro.disconnect();
      term.dispose();
      xtermRef.current = null;
      fitRef.current = null;
    };
  }, [isAttached]);

  const refreshListRef = useRef(refreshList);
  refreshListRef.current = refreshList;
  const cwdForWsRef = useRef("");
  cwdForWsRef.current = newCwd.trim() || defaultCwd || "";

  const unavailable = available === false;

  // Effect 2: Bidirectional interactive WebSocket PTY stream (/ws/pty/:nodeId/:name)
  useEffect(() => {
    if (wsRef.current) {
      wsRef.current.close();
      wsRef.current = null;
    }
    setWsConnected(false);
    if (!activeName || !nodeId || unavailable) return;

    const term = xtermRef.current;
    const cols = term?.cols || 80;
    const rows = term?.rows || 24;
    const wsToken = isCrossOriginHub(hubUrl) ? getHubApiToken() : null;
    const qs = new URLSearchParams({
      cols: String(cols),
      rows: String(rows),
      autoStart: "1",
    });
    const cwdToSend = cwdForWsRef.current;
    if (cwdToSend) {
      qs.set("cwd", cwdToSend);
    }

    const wsUrl = toWsUrl(
      hubUrl,
      `/ws/pty/${encodeURIComponent(nodeId)}/${encodeURIComponent(activeName)}?${qs.toString()}`,
      wsToken,
    );
    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    let pingTimer: number | null = null;
    let reconnectTimer: number | null = null;
    let closedByCleanup = false;
    let exitedNormally = false;

    ws.onmessage = (evt) => {
      if (closedByCleanup || wsRef.current !== ws) return;
      let msg: {
        type?: string;
        data?: string;
        history?: string;
        backend?: "herdr" | "builtin";
        exitCode?: number | null;
        message?: string;
      };
      try {
        msg = JSON.parse(String(evt.data));
      } catch {
        return;
      }

      if (msg.type === "ready") {
        reconnectAttemptRef.current = 0;
        setWsConnected(true);
        setNotice(null);
        if (msg.backend) setBackend(msg.backend);
        if (xtermRef.current) {
          xtermRef.current.reset();
          if (msg.history) {
            xtermRef.current.write(msg.history);
          }
          try {
            fitRef.current?.fit();
            ws.send(
              JSON.stringify({
                type: "resize",
                cols: xtermRef.current.cols,
                rows: xtermRef.current.rows,
              }),
            );
          } catch {
            // ignore fit race
          }
          xtermRef.current.focus();
        }
      } else if (msg.type === "output" && typeof msg.data === "string") {
        xtermRef.current?.write(msg.data);
      } else if (msg.type === "exit") {
        exitedNormally = true;
        setWsConnected(false);
        xtermRef.current?.writeln(
          `\r\n\x1b[90m[终端进程已退出 · exitCode=${msg.exitCode ?? 0}]\x1b[0m`,
        );
        void refreshListRef.current();
      } else if (msg.type === "error") {
        setNotice(msg.message ?? "终端通道异常");
        xtermRef.current?.writeln(`\r\n\x1b[31m[错误] ${msg.message ?? "终端连接失败"}\x1b[0m`);
      }
    };

    ws.onopen = () => {
      if (closedByCleanup || wsRef.current !== ws) return;
      pingTimer = window.setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "ping" }));
        }
      }, 25_000);
    };

    ws.onerror = () => {
      if (!closedByCleanup && wsRef.current === ws) {
        setWsConnected(false);
      }
    };

    ws.onclose = () => {
      if (pingTimer !== null) {
        window.clearInterval(pingTimer);
        pingTimer = null;
      }
      if (closedByCleanup || wsRef.current !== ws) return;
      setWsConnected(false);
      if (!exitedNormally) {
        const attempt = reconnectAttemptRef.current;
        const maxAttempts = 4;
        if (attempt < maxAttempts) {
          const delayMs = Math.min(8000, 1000 * 2 ** attempt);
          reconnectAttemptRef.current = attempt + 1;
          setNotice(`连接已断开，正在重连 (${attempt + 1}/${maxAttempts})...`);
          xtermRef.current?.writeln(
            `\r\n\x1b[33m[连接已断开，正在重连 (${attempt + 1}/${maxAttempts})...]\x1b[0m`,
          );
          reconnectTimer = window.setTimeout(() => {
            reconnectTimer = null;
            if (!closedByCleanup) {
              setReconnectNonce((n) => n + 1);
            }
          }, delayMs);
        } else {
          setNotice("连接已断开，请点击右上角「重连」恢复终端连接。");
          xtermRef.current?.writeln(
            "\r\n\x1b[31m[连接已断开，自动重连失败，请点击右上角「重连」]\x1b[0m",
          );
        }
      }
    };

    return () => {
      closedByCleanup = true;
      if (pingTimer !== null) window.clearInterval(pingTimer);
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (wsRef.current === ws) {
        wsRef.current = null;
      }
      ws.close();
    };
  }, [hubUrl, nodeId, activeName, unavailable, reconnectNonce]);

  async function handleSpawn() {
    if (!nodeId || available === false || spawning) return;
    let targetName = newName.trim() || "dev-shell";
    if (!nameDirtyRef.current && terminals.some((t) => t.name === targetName)) {
      let idx = 2;
      while (terminals.some((t) => t.name === `${targetName}-${idx}`)) {
        idx += 1;
      }
      targetName = `${targetName}-${idx}`;
    }

    setSpawning(true);
    setNotice(null);
    try {
      const cmdParts = newCmd
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      const effectiveCwd = newCwd.trim() || defaultCwd || "";
      const term = xtermRef.current;
      await hubFetch(hubUrl, `/api/v1/nodes/${encodeURIComponent(nodeId)}/pty/run`, {
        method: "POST",
        body: JSON.stringify({
          name: targetName,
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
          ...(cmdParts.length > 0 ? { command: cmdParts } : {}),
          ...(term ? { cols: term.cols, rows: term.rows } : {}),
        }),
      });
      await refreshList();
      setActiveName(targetName);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setSpawning(false);
    }
  }

  async function handleKill(name: string) {
    if (!nodeId || !name) return;
    try {
      await hubFetch(
        hubUrl,
        `/api/v1/nodes/${encodeURIComponent(nodeId)}/pty/${encodeURIComponent(name)}`,
        { method: "DELETE" },
      );
      if (activeName === name) {
        setActiveName("");
        setWsConnected(false);
      }
      await refreshList();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    }
  }

  const nodeOffline = selectedNode ? selectedNode.status !== "online" : false;
  const canSpawn = Boolean(nodeId && available === true && !nodeOffline && !spawning);
  const displayCwd = newCwd.trim() || defaultCwd || defaultNodeCwd || "";

  const statusBadge = nodeOffline ? (
    <span className="ui-badge ui-badge-danger">节点离线</span>
  ) : available === null ? (
    <span className="ui-badge">检测中...</span>
  ) : available === false ? (
    <span className="ui-badge ui-badge-warn">终端不可用</span>
  ) : backend === "herdr" ? (
    <span className="ui-badge ui-badge-ok" title="使用 herdr-core (hc) 持久终端">
      hc 就绪
    </span>
  ) : (
    <span
      className="ui-badge ui-badge-ok"
      title={
        herdrAvailable === false
          ? "节点未安装 hc，已自动启用内置交互式 PTY 引擎"
          : "内置交互式 PTY 就绪"
      }
    >
      内置 PTY 就绪
    </span>
  );

  // Idle / Launch Card State (no black xterm void, no permanent 130px form)
  if (!isAttached) {
    return (
      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          padding: 18,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <div
          style={{
            width: "100%",
            maxWidth: 390,
            border: "1px solid var(--border-hairline)",
            borderRadius: "var(--radius-lg)",
            background: "var(--bg-sidebar)",
            padding: 18,
            display: "flex",
            flexDirection: "column",
            gap: 14,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
              <div
                style={{
                  width: 30,
                  height: 30,
                  borderRadius: "var(--radius-sm)",
                  background: "var(--accent-soft)",
                  color: "var(--accent-primary)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                }}
              >
                <Terminal size={15} />
              </div>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 13.5, fontWeight: 600, color: "var(--text-primary)" }}>
                  交互式终端
                </div>
                <div style={{ fontSize: 11.5, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {selectedNode ? formatNodeDisplay(selectedNode) : nodeId || "未选择节点"}
                </div>
              </div>
            </div>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
              {statusBadge}
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                onClick={() => void refreshList()}
                title="重新探测节点终端状态"
              >
                <RefreshCw size={12} />
              </button>
            </div>
          </div>

          {/* Worktree / CWD Preview */}
          <div
            style={{
              padding: "8px 10px",
              borderRadius: "var(--radius-sm)",
              background: "var(--bg-surface)",
              border: "1px solid var(--border-hairline)",
              display: "flex",
              flexDirection: "column",
              gap: 3,
            }}
          >
            <span style={{ fontSize: 11, color: "var(--text-muted)" }}>目标工作目录</span>
            <span
              className="mono"
              title={displayCwd || "节点默认主目录"}
              style={{
                fontSize: 11.5,
                color: displayCwd ? "var(--text-primary)" : "var(--text-faint)",
                wordBreak: "break-all",
                lineHeight: 1.45,
              }}
            >
              {displayCwd || "节点默认主目录"}
            </span>
          </div>

          {available === false && (
            <div
              style={{
                padding: "8px 10px",
                borderRadius: "var(--radius-sm)",
                background: "var(--status-warn-bg)",
                color: "var(--status-warn)",
                fontSize: 12,
                lineHeight: 1.55,
              }}
            >
              当前节点暂不可用交互终端。请确认目标节点在线且已安装 <code className="mono">hc</code>（或 Unix{" "}
              <code className="mono">python3</code> / Windows <code className="mono">pwsh</code>）。
              {notice ? `（详情：${notice}）` : ""}
            </div>
          )}

          {notice && available !== false && (
            <div
              style={{
                padding: "7px 10px",
                borderRadius: "var(--radius-sm)",
                background: "var(--status-warn-bg)",
                color: "var(--status-warn)",
                fontSize: 11.5,
              }}
            >
              {notice}
            </div>
          )}

          {/* Primary One-Click CTA */}
          <button
            type="button"
            className="ui-btn ui-btn-primary"
            style={{ width: "100%", height: 34, fontWeight: 600 }}
            onClick={() => void handleSpawn()}
            disabled={!canSpawn}
          >
            {spawning ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />}
            <span>
              {spawning
                ? "正在启动终端..."
                : displayCwd
                  ? "一键在当前 Worktree 启动终端"
                  : "一键启动终端"}
            </span>
          </button>

          {/* Quick-attach buttons for already running PTYs on this node */}
          {terminals.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <div style={{ fontSize: 11.5, color: "var(--text-muted)", fontWeight: 500 }}>
                已有运行中终端 ({terminals.length}) · 点击快速接入
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {terminals.map((t) => {
                  const stateMeta = t.state ? getTerminalStateBadgeMeta(t.state) : null;
                  return (
                    <div
                      key={t.address || t.name}
                      data-testid="inspector-terminal-entry"
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        borderRadius: "var(--radius-sm)",
                        border: "1px solid var(--border-hairline)",
                        background: "var(--bg-surface)",
                        overflow: "hidden",
                      }}
                    >
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-xs mono"
                        style={{
                          borderRadius: 0,
                          padding: "0 8px",
                          color: "var(--text-primary)",
                          gap: 5,
                        }}
                        onClick={() => setActiveName(t.name)}
                        title={t.cwd ? `接入 ${t.name} (${t.cwd})` : `接入 ${t.name}`}
                      >
                        <span className={`status-dot ${stateMeta?.dotClass ?? "online"}`} />
                        <span>{t.name}</span>
                        {t.agent && (
                          <span
                            className="ui-badge ui-badge-accent mono"
                            data-testid="inspector-terminal-agent-badge"
                            style={{ fontSize: 10, padding: "0 4px", lineHeight: 1.4 }}
                          >
                            {t.agent}
                          </span>
                        )}
                        {stateMeta && (
                          <span
                            className={`ui-badge ${stateMeta.badgeClass}`.trim()}
                            data-testid="inspector-terminal-state-badge"
                            style={{ fontSize: 10, padding: "0 4px", lineHeight: 1.4 }}
                          >
                            {stateMeta.label}
                          </span>
                        )}
                        {typeof t.turn === "number" && (
                          <span
                            className="ui-badge mono"
                            data-testid="inspector-terminal-turn-badge"
                            style={{ fontSize: 10, padding: "0 4px", lineHeight: 1.4 }}
                          >
                            T{t.turn}
                          </span>
                        )}
                      </button>
                      <button
                        type="button"
                        className="ui-btn ui-btn-danger-ghost ui-btn-xs"
                        style={{
                          borderRadius: 0,
                          borderLeft: "1px solid var(--border-hairline)",
                          padding: "0 6px",
                        }}
                        aria-label={`停止 ${t.name}`}
                        title={`停止 ${t.name}`}
                        onClick={() => void handleKill(t.name)}
                      >
                        <Square size={10} />
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Collapsible Advanced Parameters Disclosure */}
          <div style={{ borderTop: "1px solid var(--border-hairline)", paddingTop: 10 }}>
            <button
              type="button"
              onClick={() => setAdvancedOpen((v) => !v)}
              style={{
                width: "100%",
                border: "none",
                background: "transparent",
                padding: "2px 0",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                fontSize: 12,
                color: "var(--text-secondary)",
                cursor: "pointer",
              }}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                <SlidersHorizontal size={12} />
                <span>高级参数</span>
              </span>
              {advancedOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            </button>

            {advancedOpen && (
              <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
                <label style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 11.5, color: "var(--text-muted)" }}>
                  <span>执行节点</span>
                  <select
                    className="ui-select"
                    style={{ fontSize: 12, padding: "5px 28px 5px 8px" }}
                    value={nodeId}
                    onChange={(e) => {
                      cwdDirtyRef.current = false;
                      cmdDirtyRef.current = false;
                      setNodeId(e.target.value);
                    }}
                  >
                    {nodes.map((n) => (
                      <option key={n.id} value={n.id}>
                        {formatNodeDisplay(n)}
                      </option>
                    ))}
                  </select>
                </label>

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
                  <label style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 11.5, color: "var(--text-muted)" }}>
                    <span>终端名</span>
                    <input
                      className="ui-input mono"
                      style={{ fontSize: 12, padding: "5px 8px" }}
                      placeholder="dev-shell"
                      value={newName}
                      onChange={(e) => {
                        nameDirtyRef.current = true;
                        setNewName(e.target.value);
                      }}
                    />
                  </label>
                  <label style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 11.5, color: "var(--text-muted)" }}>
                    <span>Shell 命令</span>
                    <input
                      className="ui-input mono"
                      style={{ fontSize: 12, padding: "5px 8px" }}
                      placeholder={defaultShellForPlatform(selectedNode?.platform)}
                      value={newCmd}
                      onChange={(e) => {
                        cmdDirtyRef.current = true;
                        setNewCmd(e.target.value);
                      }}
                    />
                  </label>
                </div>

                <label style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 11.5, color: "var(--text-muted)" }}>
                  <span>自定义工作目录</span>
                  <input
                    className="ui-input mono"
                    style={{ fontSize: 12, padding: "5px 8px" }}
                    placeholder={defaultNodeCwd || "留空使用节点默认主目录"}
                    value={newCwd}
                    onChange={(e) => {
                      cwdDirtyRef.current = true;
                      setNewCwd(e.target.value);
                    }}
                  />
                </label>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  // Active Attached Terminal State (full-height xterm, compact top bar, NO bottom text-send bar)
  return (
    <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", overflow: "hidden" }}>
      <div
        style={{
          padding: "6px 10px",
          borderBottom: "1px solid var(--border-hairline)",
          background: "var(--bg-sidebar)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          flexWrap: "wrap",
          flexShrink: 0,
        }}
      >
        <div style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1 }}>
          {terminals.length > 1 ? (
            <select
              className="ui-select mono"
              style={{
                width: "auto",
                minWidth: 108,
                maxWidth: 168,
                minHeight: 24,
                height: 24,
                padding: "2px 24px 2px 7px",
                fontSize: 11.5,
              }}
              value={activeName}
              onChange={(e) => setActiveName(e.target.value)}
            >
              {!terminals.some((t) => t.name === activeName) && (
                <option value={activeName}>{activeName}</option>
              )}
              {terminals.map((t) => (
                <option key={t.name} value={t.name}>
                  {t.name}
                </option>
              ))}
            </select>
          ) : (
            <span
              className="mono"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                fontSize: 12,
                fontWeight: 600,
                color: "var(--text-primary)",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              <Terminal size={12} style={{ color: "var(--accent-primary)", flexShrink: 0 }} />
              <span>{activeName}</span>
            </span>
          )}

          <span
            className={`ui-badge ${wsConnected ? "ui-badge-ok" : "ui-badge-warn"}`}
            title={wsConnected ? "WebSocket 双向交互已连接，可直接点击终端画布输入" : "未连接实时流"}
          >
            {wsConnected ? <Wifi size={10} /> : <WifiOff size={10} />}
            <span>{wsConnected ? "实时交互" : "未连接"}</span>
          </span>
          {backend && (
            <span className="ui-badge mono" style={{ fontSize: 10.5 }}>
              {backend === "herdr" ? "hc" : "PTY"}
            </span>
          )}
          {activeTerminal?.agent && (
            <span className="ui-badge ui-badge-accent mono" style={{ fontSize: 10.5 }}>
              {activeTerminal.agent}
            </span>
          )}
          {activeTerminal?.state && (
            <span
              className={`ui-badge ${getTerminalStateBadgeMeta(activeTerminal.state).badgeClass}`.trim()}
              style={{ fontSize: 10.5 }}
            >
              {getTerminalStateBadgeMeta(activeTerminal.state).label}
            </span>
          )}
          {typeof activeTerminal?.turn === "number" && (
            <span className="ui-badge mono" style={{ fontSize: 10.5 }}>
              T{activeTerminal.turn}
            </span>
          )}
        </div>

        <div style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            onClick={() => {
              reconnectAttemptRef.current = 0;
              setReconnectNonce((n) => n + 1);
            }}
            title="重新连接终端流"
          >
            <RotateCw size={12} />
            <span>重连</span>
          </button>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            onClick={() => {
              setActiveName("");
              setWsConnected(false);
              void refreshList();
            }}
            title="新建或切换终端（不停止当前后台终端）"
          >
            <Plus size={12} />
            <span>新建</span>
          </button>
          <button
            type="button"
            className="ui-btn ui-btn-danger-ghost ui-btn-xs"
            onClick={() => void handleKill(activeName)}
            title={`停止并关闭终端 ${activeName}`}
          >
            <Square size={11} />
            <span>停止</span>
          </button>
        </div>
      </div>

      {notice && (
        <div
          style={{
            padding: "5px 10px",
            borderBottom: "1px solid var(--border-hairline)",
            background: "var(--status-warn-bg)",
            color: "var(--status-warn)",
            fontSize: 11.5,
            flexShrink: 0,
          }}
        >
          {notice}
        </div>
      )}

      <div
        ref={termContainerRef}
        className="xterm-container"
        style={{
          flex: 1,
          minHeight: 0,
          borderRadius: 0,
          padding: "8px 10px",
        }}
        onClick={() => xtermRef.current?.focus()}
      />
    </div>
  );
}
