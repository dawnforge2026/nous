import { useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { Play, RefreshCw, Send, Square, Terminal as TerminalIcon } from "lucide-react";
import { hubFetch, type NodeSummary } from "../lib/api.js";

interface PtyInfo {
  name: string;
  address: string;
  pid?: number;
  status?: string;
}

interface TerminalViewProps {
  hubUrl: string;
  nodes: NodeSummary[];
  defaultNodeId?: string;
  defaultCwd?: string;
  compact?: boolean;
}

export function TerminalView({
  hubUrl,
  nodes,
  defaultNodeId,
  defaultCwd,
  compact = false,
}: TerminalViewProps) {
  const [nodeId, setNodeId] = useState(defaultNodeId || nodes[0]?.id || "");
  const [terminals, setTerminals] = useState<PtyInfo[]>([]);
  const [activeName, setActiveName] = useState("");
  const [available, setAvailable] = useState(true);
  const [newName, setNewName] = useState("dev-shell");
  const [newCwd, setNewCwd] = useState(defaultCwd || "/tmp");
  const [newCmd, setNewCmd] = useState("sh");
  const [cmdInput, setCmdInput] = useState("");
  const [notice, setNotice] = useState<string | null>(null);

  const termContainerRef = useRef<HTMLDivElement | null>(null);
  const xtermRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const lastRenderedRef = useRef<string>("");

  useEffect(() => {
    if (defaultNodeId) {
      setNodeId(defaultNodeId);
    } else if (!nodeId && nodes[0]) {
      setNodeId(nodes[0].id);
    }
  }, [defaultNodeId, nodes, nodeId]);

  useEffect(() => {
    if (defaultCwd) setNewCwd(defaultCwd);
  }, [defaultCwd]);

  useEffect(() => {
    const el = termContainerRef.current;
    if (!el) return;
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: '"JetBrains Mono", ui-monospace, monospace',
      fontSize: compact ? 12 : 13,
      lineHeight: 1.35,
      theme: {
        background: "#0b0d10",
        foreground: "#e4e4e7",
        cursor: "#4f8cff",
        selectionBackground: "rgba(79, 140, 255, 0.3)",
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    fit.fit();
    term.writeln("\x1b[90mNous 持久终端 · 已桥接节点 herdr-core (hc)\x1b[0m");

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
      ro.disconnect();
      term.dispose();
      xtermRef.current = null;
      fitRef.current = null;
    };
  }, [compact]);

  async function refreshList() {
    if (!nodeId) return;
    setNotice(null);
    try {
      const res = await hubFetch<{ available: boolean; terminals: PtyInfo[] }>(
        hubUrl,
        `/api/v1/nodes/${encodeURIComponent(nodeId)}/pty`,
      );
      setAvailable(res.available);
      setTerminals(res.terminals);
      if (!activeName && res.terminals[0]) {
        setActiveName(res.terminals[0].name);
      }
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    }
  }

  async function pullOutput(name: string) {
    if (!nodeId || !name) return;
    try {
      const res = await hubFetch<{ output: string }>(
        hubUrl,
        `/api/v1/nodes/${encodeURIComponent(nodeId)}/pty/${encodeURIComponent(name)}/read?lines=200`,
      );
      if (res.output !== lastRenderedRef.current && xtermRef.current) {
        lastRenderedRef.current = res.output;
        xtermRef.current.reset();
        xtermRef.current.write(res.output.replace(/\r?\n/g, "\r\n"));
      }
    } catch {
      // ignore transient poll errors
    }
  }

  useEffect(() => {
    void refreshList();
  }, [hubUrl, nodeId]);

  useEffect(() => {
    if (!activeName || !nodeId) return;
    lastRenderedRef.current = "";
    void pullOutput(activeName);
    const timer = window.setInterval(() => {
      void pullOutput(activeName);
    }, 1200);
    return () => window.clearInterval(timer);
  }, [hubUrl, nodeId, activeName]);

  async function handleSpawn() {
    if (!nodeId || !newName.trim() || !newCmd.trim()) return;
    setNotice(null);
    try {
      await hubFetch(hubUrl, `/api/v1/nodes/${encodeURIComponent(nodeId)}/pty/run`, {
        method: "POST",
        body: JSON.stringify({
          name: newName.trim(),
          cwd: newCwd.trim() || "/tmp",
          command: newCmd.trim().split(/\s+/),
        }),
      });
      setActiveName(newName.trim());
      await refreshList();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleWrite() {
    if (!nodeId || !activeName || !cmdInput) return;
    try {
      await hubFetch(
        hubUrl,
        `/api/v1/nodes/${encodeURIComponent(nodeId)}/pty/${encodeURIComponent(activeName)}/write`,
        {
          method: "POST",
          body: JSON.stringify({ text: cmdInput, enter: true }),
        },
      );
      setCmdInput("");
      setTimeout(() => void pullOutput(activeName), 200);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleKill(name: string) {
    if (!nodeId || !name) return;
    await hubFetch(
      hubUrl,
      `/api/v1/nodes/${encodeURIComponent(nodeId)}/pty/${encodeURIComponent(name)}`,
      { method: "DELETE" },
    );
    if (activeName === name) setActiveName("");
    await refreshList();
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10, height: "100%" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <TerminalIcon size={14} />
          <strong style={{ fontSize: 13 }}>节点持久终端</strong>
          <span className={`ui-badge ${available ? "ui-badge-ok" : "ui-badge-warn"}`}>
            {available ? "hc 就绪" : "未安装 hc"}
          </span>
        </div>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <select
            id="pty-node-select"
            className="ui-select"
            style={{ width: 150, padding: "4px 8px", fontSize: 12 }}
            value={nodeId}
            onChange={(e) => setNodeId(e.target.value)}
          >
            {nodes.map((n) => (
              <option key={n.id} value={n.id}>
                {n.name} ({n.platform})
              </option>
            ))}
          </select>
          <button type="button" className="ui-btn ui-btn-xs" onClick={() => void refreshList()}>
            <RefreshCw size={12} />
          </button>
        </div>
      </div>

      {/* Spawn Row */}
      <div style={{ display: "grid", gridTemplateColumns: compact ? "1fr 1fr" : "130px 1fr 1fr auto", gap: 6 }}>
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
          placeholder="工作目录 cwd"
          value={newCwd}
          onChange={(e) => setNewCwd(e.target.value)}
        />
        <input
          className="ui-input mono"
          style={{ fontSize: 12, padding: "5px 8px" }}
          placeholder="启动命令 (如 sh)"
          value={newCmd}
          onChange={(e) => setNewCmd(e.target.value)}
        />
        <button
          id="pty-spawn-btn"
          type="button"
          className="ui-btn ui-btn-primary ui-btn-sm"
          onClick={() => void handleSpawn()}
          disabled={!nodeId}
        >
          <Play size={12} />
          <span>启动 PTY</span>
        </button>
      </div>

      {notice && <div className="ui-badge ui-badge-warn">{notice}</div>}

      {terminals.length > 0 && (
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
                className="ui-btn ui-btn-danger ui-btn-xs"
                aria-label={`停止 ${t.name}`}
                onClick={() => void handleKill(t.name)}
              >
                <Square size={10} />
              </button>
            </div>
          ))}
        </div>
      )}

      <div ref={termContainerRef} className="xterm-container" style={{ flex: 1, minHeight: compact ? 280 : 360 }} />

      <div style={{ display: "flex", gap: 6 }}>
        <input
          id="pty-stdin-input"
          className="ui-input mono"
          style={{ flex: 1, fontSize: 12 }}
          placeholder={activeName ? `向 ${activeName} 发送命令...` : "先选择或启动一个终端"}
          value={cmdInput}
          onChange={(e) => setCmdInput(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && void handleWrite()}
          disabled={!activeName}
        />
        <button
          type="button"
          className="ui-btn ui-btn-primary ui-btn-sm"
          onClick={() => void handleWrite()}
          disabled={!activeName}
        >
          <Send size={12} />
          <span>发送</span>
        </button>
      </div>
    </div>
  );
}
