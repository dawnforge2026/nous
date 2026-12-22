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
}

export function TerminalView({ hubUrl, nodes }: TerminalViewProps) {
  const [nodeId, setNodeId] = useState(nodes[0]?.id ?? "");
  const [terminals, setTerminals] = useState<PtyInfo[]>([]);
  const [activeName, setActiveName] = useState("");
  const [available, setAvailable] = useState(true);
  const [newName, setNewName] = useState("dev-shell");
  const [newCwd, setNewCwd] = useState("/tmp");
  const [newCmd, setNewCmd] = useState("sh");
  const [cmdInput, setCmdInput] = useState("");
  const [notice, setNotice] = useState<string | null>(null);

  const termContainerRef = useRef<HTMLDivElement | null>(null);
  const xtermRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const lastRenderedRef = useRef<string>("");

  useEffect(() => {
    if (!nodeId && nodes[0]) setNodeId(nodes[0].id);
  }, [nodes, nodeId]);

  useEffect(() => {
    const el = termContainerRef.current;
    if (!el) return;
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: '"JetBrains Mono", ui-monospace, monospace',
      fontSize: 13,
      lineHeight: 1.35,
      theme: {
        background: "#0d0e11",
        foreground: "#e4e4e7",
        cursor: "#3b82f6",
        selectionBackground: "rgba(59,130,246,0.3)",
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    fit.fit();
    term.writeln("\x1b[90mNous Live Terminal · Connected to herdr-core (hc) bridge\x1b[0m");

    xtermRef.current = term;
    fitRef.current = fit;

    const onResize = () => fit.fit();
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      term.dispose();
      xtermRef.current = null;
      fitRef.current = null;
    };
  }, []);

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
      // ignore transient read errors while polling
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
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div className="panel">
        <div className="panel-header">
          <div className="row-flex">
            <TerminalIcon size={15} />
            <h2 className="panel-title">Live Terminal · herdr-core (hc) Persistent PTY</h2>
            <span className={`tag ${available ? "ok" : "warn"}`}>
              {available ? "hc ready" : "hc not installed on node"}
            </span>
          </div>
          <div className="row-flex">
            <select
              id="pty-node-select"
              className="select"
              style={{ width: 200 }}
              value={nodeId}
              onChange={(e) => setNodeId(e.target.value)}
            >
              {nodes.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.name} ({n.platform})
                </option>
              ))}
            </select>
            <button className="btn btn-sm" onClick={() => void refreshList()}>
              <RefreshCw size={13} /> Refresh
            </button>
          </div>
        </div>
        <div className="panel-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div className="row-flex">
            <input
              className="input mono"
              style={{ width: 150 }}
              placeholder="session name"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
            />
            <input
              className="input mono"
              style={{ flex: 1 }}
              placeholder="cwd"
              value={newCwd}
              onChange={(e) => setNewCwd(e.target.value)}
            />
            <input
              className="input mono"
              style={{ flex: 1 }}
              placeholder="command (e.g. sh -c 'pnpm dev')"
              value={newCmd}
              onChange={(e) => setNewCmd(e.target.value)}
            />
            <button id="pty-spawn-btn" className="btn btn-primary btn-sm" onClick={() => void handleSpawn()} disabled={!nodeId}>
              <Play size={13} /> Launch PTY
            </button>
          </div>

          {notice && <div className="tag warn">{notice}</div>}

          <div className="row-flex">
            {terminals.map((t) => (
              <div key={t.name} className="row-flex" style={{ gap: 4 }}>
                <button
                  className={`btn btn-sm ${t.name === activeName ? "btn-primary" : ""}`}
                  onClick={() => setActiveName(t.name)}
                >
                  <span className="mono">{t.name}</span>
                  {t.status && <span style={{ opacity: 0.8 }}>({t.status})</span>}
                </button>
                <button
                  className="btn btn-danger btn-sm"
                  aria-label={`Kill ${t.name}`}
                  onClick={() => void handleKill(t.name)}
                >
                  <Square size={11} />
                </button>
              </div>
            ))}
          </div>

          <div ref={termContainerRef} className="xterm-shell" />

          <div className="row-flex">
            <input
              id="pty-stdin-input"
              className="input mono"
              style={{ flex: 1 }}
              placeholder={activeName ? `Send command to ${activeName}...` : "Select or launch a terminal first"}
              value={cmdInput}
              onChange={(e) => setCmdInput(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && void handleWrite()}
              disabled={!activeName}
            />
            <button className="btn btn-primary btn-sm" onClick={() => void handleWrite()} disabled={!activeName}>
              <Send size={13} /> Send
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
