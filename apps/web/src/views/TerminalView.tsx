import { useCallback, useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useImeCompositionGuard } from "../lib/ime.js";
import {
  ChevronDown,
  ChevronUp,
  FolderOpen,
  Play,
  Plus,
  RefreshCw,
  Send,
  Settings2,
  Square,
  Terminal as TerminalIcon,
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
} from "../lib/api.js";
import { macDragRegionProps } from "../lib/platform.js";

export interface TerminalViewProps {
  hubUrl: string;
  nodes: NodeSummary[];
  /** Preferred node ID passed from RightInspector or NodesView */
  initialNodeId?: string;
  /** Alias preserved for backward compatibility */
  defaultNodeId?: string;
  defaultCwd?: string;
  compact?: boolean;
  /** True only on macOS Overlay titlebar; Windows/Linux never attach in-page drag regions. */
  isMacOverlay?: boolean;
}

function defaultShellForPlatform(platform?: string): string {
  if (platform === "win32") return "pwsh";
  if (platform === "darwin") return "zsh";
  return "bash";
}

export function TerminalView({
  hubUrl,
  nodes,
  initialNodeId,
  defaultNodeId,
  defaultCwd,
  compact = false,
  isMacOverlay = false,
}: TerminalViewProps) {
  // macDragRegionProps attaches data-tauri-drag-region ONLY on macOS Overlay titlebar (never on Windows).
  const dragProps = compact ? {} : macDragRegionProps(Boolean(isMacOverlay));

  const requestedNodeId = initialNodeId || defaultNodeId || "";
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
  const [cmdInput, setCmdInput] = useState("");
  const stdinIme = useImeCompositionGuard();
  const [notice, setNotice] = useState<string | null>(null);
  const [spawning, setSpawning] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [spawnDrawerOpen, setSpawnDrawerOpen] = useState(false);

  const termContainerRef = useRef<HTMLDivElement | null>(null);
  const xtermRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const cwdDirtyRef = useRef(Boolean(defaultCwd));
  const cmdDirtyRef = useRef(false);
  const listReqSeqRef = useRef(0);

  const selectedNode = nodes.find((n) => n.id === nodeId) ?? null;

  // Reactively adopt initialNodeId / defaultNodeId when caller explicitly switches target node (P0-13)
  useEffect(() => {
    if (requestedNodeId) {
      setNodeId(requestedNodeId);
    }
  }, [requestedNodeId]);

  // Fallback to first node only when nothing is selected yet
  useEffect(() => {
    if (!nodeId && nodes[0]) {
      setNodeId(nodes[0].id);
    }
  }, [nodes, nodeId]);

  // Sync defaultCwd from active session / worktree
  useEffect(() => {
    if (defaultCwd) {
      setNewCwd(defaultCwd);
      cwdDirtyRef.current = true;
    }
  }, [defaultCwd]);

  // Reset per-node transient state ONLY when nodeId actually changes
  useEffect(() => {
    setActiveName("");
    setTerminals([]);
    setAvailable(null);
    setBackend(null);
    setHerdrAvailable(null);
    setNotice(null);
    setWsConnected(false);
    setSpawnDrawerOpen(false);
  }, [nodeId]);

  useEffect(() => {
    if (!cmdDirtyRef.current) {
      setNewCmd(defaultShellForPlatform(selectedNode?.platform));
    }
  }, [nodeId, selectedNode?.platform]);

  // Initialize xterm.js with cross-platform font stack & interactive onData / onResize wiring
  useEffect(() => {
    const el = termContainerRef.current;
    if (!el) return;
    const term = new Terminal({
      cursorBlink: true,
      fontFamily:
        '"Cascadia Mono", "JetBrains Mono", "SF Mono", Menlo, Consolas, "Microsoft YaHei UI", "PingFang SC", ui-monospace, monospace',
      fontSize: compact ? 12 : 13,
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
    try {
      fit.fit();
    } catch {
      // ignore initial layout race
    }
    // Use \u2060 word joiners around Ctrl+C so the shortcut never breaks mid-token in narrow drawers (PR-C-4)
    term.writeln(
      "\x1b[90mNous 交互式终端 · 直接键盘输入 (支持 Ctrl\u2060+\u2060C / Tab / 窗口自适应)\x1b[0m",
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
      try {
        fit.fit();
      } catch {
        // ignore layout resize race
      }
    });
    ro.observe(el);
    return () => {
      dataDisposable.dispose();
      resizeDisposable.dispose();
      ro.disconnect();
      term.dispose();
      xtermRef.current = null;
      fitRef.current = null;
    };
  }, [compact]);

  // Refit xterm cleanly when transitioning from launch empty state to active terminal
  useEffect(() => {
    if (!activeName) return;
    const raf = window.requestAnimationFrame(() => {
      try {
        fitRef.current?.fit();
      } catch {
        // ignore layout race
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [activeName]);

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
      const list = res.terminals ?? [];
      setTerminals(list);
      setActiveName((prev) => {
        if (prev && list.some((t) => t.name === prev)) return prev;
        return list[0]?.name ?? "";
      });
    } catch (err) {
      if (seq !== listReqSeqRef.current) return;
      setAvailable(false);
      setNotice(err instanceof Error ? err.message : String(err));
    }
  }, [hubUrl, nodeId, defaultCwd]);

  useEffect(() => {
    void refreshList();
  }, [refreshList]);

  // Bidirectional interactive WebSocket PTY stream (/ws/pty/:nodeId/:name) — zero 1.2s term.reset() polling!
  useEffect(() => {
    if (wsRef.current) {
      wsRef.current.close();
      wsRef.current = null;
    }
    setWsConnected(false);
    if (!activeName || !nodeId || available === false) return;

    const term = xtermRef.current;
    const cols = term?.cols || 80;
    const rows = term?.rows || 24;
    const wsToken = isCrossOriginHub(hubUrl) ? getHubApiToken() : null;
    const qs = new URLSearchParams({
      cols: String(cols),
      rows: String(rows),
      autoStart: "1",
    });
    const cwdToSend = newCwd.trim() || defaultCwd || "";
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
    let closedByCleanup = false;

    ws.onmessage = (evt) => {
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
        setWsConnected(false);
        xtermRef.current?.writeln(
          `\r\n\x1b[90m[终端进程已退出 · exitCode=${msg.exitCode ?? 0}]\x1b[0m`,
        );
        void refreshList();
      } else if (msg.type === "error") {
        setNotice(msg.message ?? "终端通道异常");
        xtermRef.current?.writeln(`\r\n\x1b[31m[错误] ${msg.message ?? "终端连接失败"}\x1b[0m`);
      }
    };

    ws.onopen = () => {
      pingTimer = window.setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "ping" }));
        }
      }, 25_000);
    };

    ws.onerror = () => {
      if (!closedByCleanup) {
        setWsConnected(false);
      }
    };

    ws.onclose = () => {
      if (pingTimer !== null) {
        window.clearInterval(pingTimer);
        pingTimer = null;
      }
      if (!closedByCleanup) {
        setWsConnected(false);
      }
    };

    return () => {
      closedByCleanup = true;
      if (pingTimer !== null) window.clearInterval(pingTimer);
      if (wsRef.current === ws) {
        wsRef.current = null;
      }
      ws.close();
    };
  }, [hubUrl, nodeId, activeName, available]);

  async function handleSpawn() {
    if (!nodeId || !newName.trim() || available === false || spawning) return;
    setSpawning(true);
    setNotice(null);
    try {
      const cmdParts = newCmd
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      const term = xtermRef.current;
      await hubFetch(hubUrl, `/api/v1/nodes/${encodeURIComponent(nodeId)}/pty/run`, {
        method: "POST",
        body: JSON.stringify({
          name: newName.trim(),
          ...(newCwd.trim() ? { cwd: newCwd.trim() } : {}),
          ...(cmdParts.length > 0 ? { command: cmdParts } : {}),
          ...(term ? { cols: term.cols, rows: term.rows } : {}),
        }),
      });
      const targetName = newName.trim();
      setSpawnDrawerOpen(false);
      setAdvancedOpen(false);
      await refreshList();
      setActiveName(targetName);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setSpawning(false);
    }
  }

  async function handleWrite() {
    if (!nodeId || !activeName || !cmdInput) return;
    const text = cmdInput;
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "input", data: `${text}\r` }));
      setCmdInput("");
      xtermRef.current?.focus();
      return;
    }
    try {
      await hubFetch(
        hubUrl,
        `/api/v1/nodes/${encodeURIComponent(nodeId)}/pty/${encodeURIComponent(activeName)}/write`,
        {
          method: "POST",
          body: JSON.stringify({ text, enter: true }),
        },
      );
      setCmdInput("");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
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
  const canSpawn = Boolean(nodeId && newName.trim() && available === true && !nodeOffline && !spawning);
  const displayTargetCwd = newCwd.trim() || defaultCwd || defaultNodeCwd || "";

  const statusBadge =
    nodeOffline ? (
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

  const renderAdvancedFields = () => (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: compact ? "1fr" : "140px 1fr 1fr",
        gap: 6,
        width: "100%",
      }}
    >
      <input
        className="ui-input mono"
        style={{ fontSize: 12, padding: "5px 8px" }}
        placeholder="终端名"
        value={newName}
        onChange={(e) => setNewName(e.target.value)}
      />
      <input
        className="ui-input mono"
        style={{ fontSize: 12, padding: "5px 8px" }}
        placeholder={defaultNodeCwd ? `目录 (默认 ${defaultNodeCwd})` : "工作目录 (留空使用主目录)"}
        value={newCwd}
        onChange={(e) => {
          cwdDirtyRef.current = true;
          setNewCwd(e.target.value);
        }}
      />
      <input
        className="ui-input mono"
        style={{ fontSize: 12, padding: "5px 8px" }}
        placeholder={`Shell (如 ${defaultShellForPlatform(selectedNode?.platform)})`}
        value={newCmd}
        onChange={(e) => {
          cmdDirtyRef.current = true;
          setNewCmd(e.target.value);
        }}
      />
    </div>
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, height: "100%", minHeight: 0 }}>
      {/* Header Controls */}
      <div
        {...dragProps}
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
          flexShrink: 0,
        }}
      >
        <div {...dragProps} style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <TerminalIcon size={14} />
          <strong style={{ fontSize: 13 }}>节点交互终端</strong>
          {statusBadge}
          {activeName && (
            <span
              className={`ui-badge ${wsConnected ? "ui-badge-accent" : ""}`}
              title={wsConnected ? "WebSocket 双向交互已连接，可直接点击终端画布输入" : "未连接实时流"}
            >
              {wsConnected ? <Wifi size={10} /> : <WifiOff size={10} />}
              <span>{wsConnected ? "实时交互" : "离线"}</span>
            </span>
          )}
        </div>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <select
            id="pty-node-select"
            className="ui-select"
            style={{ width: 175, padding: "4px 24px 4px 8px", fontSize: 12 }}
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
          <button
            type="button"
            className="ui-btn ui-btn-xs"
            onClick={() => void refreshList()}
            title="重新探测节点终端状态"
          >
            <RefreshCw size={12} />
          </button>
        </div>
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
            flexShrink: 0,
          }}
        >
          当前节点暂不可用交互终端。请确认目标节点在线且已安装 <code className="mono">hc</code>（或 Unix{" "}
          <code className="mono">python3</code> / Windows <code className="mono">pwsh</code>）。
          {notice ? `（详情：${notice}）` : ""}
        </div>
      )}

      {notice && available !== false && (
        <div className="ui-badge ui-badge-warn" style={{ alignSelf: "flex-start", flexShrink: 0 }}>
          {notice}
        </div>
      )}

      {/* Active Terminals Strip + Collapsible New Terminal Form */}
      {activeName && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6, flexShrink: 0 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {terminals.map((t) => (
                <div key={t.name} style={{ display: "inline-flex", gap: 3 }}>
                  <button
                    type="button"
                    className={`ui-btn ui-btn-xs ${t.name === activeName ? "ui-btn-primary" : ""}`}
                    onClick={() => setActiveName(t.name)}
                  >
                    <span className="mono">{t.name}</span>
                  </button>
                  <button
                    type="button"
                    className="ui-btn ui-btn-danger-ghost ui-btn-xs"
                    aria-label={`停止 ${t.name}`}
                    onClick={() => void handleKill(t.name)}
                  >
                    <Square size={10} />
                  </button>
                </div>
              ))}
            </div>
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              onClick={() => setSpawnDrawerOpen((v) => !v)}
            >
              <Plus size={12} />
              <span>{spawnDrawerOpen ? "收起新建" : "新建终端"}</span>
            </button>
          </div>

          {spawnDrawerOpen && (
            <div
              style={{
                padding: 8,
                borderRadius: "var(--radius-sm)",
                border: "1px solid var(--border-hairline)",
                background: "var(--bg-subtle)",
                display: "flex",
                flexDirection: "column",
                gap: 6,
              }}
            >
              {renderAdvancedFields()}
              <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <button
                  id="pty-spawn-btn"
                  type="button"
                  className="ui-btn ui-btn-primary ui-btn-xs"
                  onClick={() => void handleSpawn()}
                  disabled={!canSpawn}
                >
                  <Play size={11} />
                  <span>{spawning ? "启动中..." : "启动终端"}</span>
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Centered Empty Launch Card when no terminal is active — eliminates 70% pure black void & permanent form (PR-C-4) */}
      {!activeName && (
        <div
          style={{
            flex: 1,
            minHeight: 200,
            border: "1px dashed var(--border-strong)",
            borderRadius: "var(--radius-md)",
            background: "var(--bg-subtle)",
            padding: 20,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: 12,
            textAlign: "center",
          }}
        >
          <div
            style={{
              width: 38,
              height: 38,
              borderRadius: "var(--radius-md)",
              background: "var(--accent-soft)",
              color: "var(--accent-primary)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <TerminalIcon size={18} />
          </div>
          <div style={{ maxWidth: 420 }}>
            <div style={{ fontSize: 14, fontWeight: 650 }}>
              {displayTargetCwd ? "一键在当前工作目录启动交互终端" : "启动远端节点交互终端"}
            </div>
            {displayTargetCwd && (
              <div
                className="mono"
                title={displayTargetCwd}
                style={{
                  fontSize: 11.5,
                  color: "var(--text-muted)",
                  marginTop: 4,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 5,
                  maxWidth: "100%",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                <FolderOpen size={12} style={{ flexShrink: 0 }} />
                <span>{displayTargetCwd}</span>
              </div>
            )}
            <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 4 }}>
              支持键盘直连交互（Ctrl{"\u2060"}+{"\u2060"}C / Tab / 窗口自适应），无需额外命令输入框。
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", justifyContent: "center" }}>
            <button
              id="pty-spawn-btn"
              type="button"
              className="ui-btn ui-btn-primary ui-btn-sm"
              onClick={() => void handleSpawn()}
              disabled={!canSpawn}
            >
              <Play size={13} />
              <span>
                {spawning
                  ? "启动中..."
                  : displayTargetCwd
                    ? "一键在当前 Worktree 启动终端"
                    : "启动交互终端"}
              </span>
            </button>
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-sm"
              onClick={() => setAdvancedOpen((v) => !v)}
            >
              <Settings2 size={13} />
              <span>高级参数</span>
              {advancedOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            </button>
          </div>

          {advancedOpen && (
            <div style={{ width: "100%", maxWidth: 480, textAlign: "left", marginTop: 4 }}>
              {renderAdvancedFields()}
            </div>
          )}
        </div>
      )}

      {/* xterm Container — hidden until active so zero black void appears before launch */}
      <div
        ref={termContainerRef}
        className="xterm-container"
        style={{
          display: activeName ? "block" : "none",
          flex: 1,
          minHeight: compact ? 240 : 340,
        }}
        onClick={() => xtermRef.current?.focus()}
      />

      {/* Fallback HTTP Stdin Bar — hidden once interactive xterm WebSocket is ready (PR-C-4) */}
      {activeName && !wsConnected && (
        <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
          <input
            id="pty-stdin-input"
            className="ui-input mono"
            style={{ flex: 1, fontSize: 12 }}
            placeholder={`实时流未就绪，可通过 HTTP 补发命令到 ${activeName}...`}
            value={cmdInput}
            onChange={(e) => setCmdInput(e.target.value)}
            {...stdinIme.compositionProps}
            onKeyDown={(e) => {
              if (stdinIme.isImeEnterOrComposing(e)) return;
              if (e.key === "Enter") void handleWrite();
            }}
          />
          <button
            type="button"
            className="ui-btn ui-btn-primary ui-btn-sm"
            onClick={() => void handleWrite()}
            disabled={!cmdInput}
          >
            <Send size={12} />
            <span>发送</span>
          </button>
        </div>
      )}
    </div>
  );
}
