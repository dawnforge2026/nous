import { useCallback, useEffect, useState } from "react";
import {
  Activity,
  Download,
  Globe,
  History,
  MessageSquare,
  Moon,
  RefreshCw,
  Sun,
  Terminal,
} from "lucide-react";
import {
  authenticateHubSession,
  createDebouncedScheduler,
  defaultHubBaseUrl,
  getHubApiToken,
  HubApiError,
  hubFetch,
  isCrossOriginHub,
  toWsUrl,
  type BotSummary,
  type NodeSummary,
  type ObservatoryOverview,
  type SessionSummary,
  type SkillDraftRecord,
} from "./lib/api.js";
import {
  getDesktopRuntimeInfo,
  isTauriDesktop,
  subscribeNativeProfileSwitch,
  syncTrayStatus,
  type DesktopRuntimeInfo,
} from "./lib/tauri-bridge.js";
import { UpdateBanner, WEB_APP_VERSION } from "./components/UpdateBanner.js";
import { BrowserTakeoverView } from "./views/BrowserTakeoverView.js";
import { ObservatoryView } from "./views/ObservatoryView.js";
import { SessionsView } from "./views/SessionsView.js";
import { TerminalView } from "./views/TerminalView.js";
import { TimeMachineView } from "./views/TimeMachineView.js";

type NavTab = "sessions" | "timemachine" | "terminal" | "browser" | "observatory";
const NAV_ORDER: NavTab[] = ["sessions", "timemachine", "terminal", "browser", "observatory"];

const TAB_META: Record<NavTab, { label: string; title: string; subtitle: string }> = {
  sessions: {
    label: "Sessions",
    title: "Sessions · Live Conversation & L2 Approvals",
    subtitle: "实时流式对话、模型热切、内联沙箱视觉卡片与 L2 同步审批",
  },
  timemachine: {
    label: "Time Machine",
    title: "Turn Diff & Edit from Here",
    subtitle: "独立临时索引 Hidden Git Refs 按轮对比与工作区原子回滚",
  },
  terminal: {
    label: "Live Terminal",
    title: "Live Terminal · herdr-core Persistent PTY",
    subtitle: "跨机挂载各节点 herdr-core (hc) 持久终端与构建进程",
  },
  browser: {
    label: "Browser Takeover",
    title: "Browser Takeover · agent-browser Live Stream",
    subtitle: "单 Profile 多 Tab 租约、真 Ack 背压实时画布、中文 IME 与验证码一键粘贴",
  },
  observatory: {
    label: "Observatory",
    title: "Native Observatory & Knowledge Queue",
    subtitle: "直读 Hub SQLite 事件表 · 零外部爬虫 · 三端节点能力矩阵与知识自进化审批",
  },
};

export function App() {
  const [tab, setTab] = useState<NavTab>("sessions");
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [hubUrl, setHubUrl] = useState<string>(defaultHubBaseUrl);
  const [activeProfile, setActiveProfile] = useState<string>("default");
  const [desktopInfo, setDesktopInfo] = useState<DesktopRuntimeInfo | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [authRequired, setAuthRequired] = useState(false);
  const [tokenInput, setTokenInput] = useState("");
  const [authError, setAuthError] = useState<string | null>(null);
  const [authEpoch, setAuthEpoch] = useState(0);

  const [nodes, setNodes] = useState<NodeSummary[]>([]);
  const [bots, setBots] = useState<BotSummary[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [overview, setOverview] = useState<ObservatoryOverview | null>(null);
  const [drafts, setDrafts] = useState<SkillDraftRecord[]>([]);

  const [liveTextBySession, setLiveTextBySession] = useState<Record<string, string>>({});
  const [liveThinkingBySession, setLiveThinkingBySession] = useState<Record<string, string>>({});
  const [eventTick, setEventTick] = useState(0);
  const [updateCheckTick, setUpdateCheckTick] = useState(0);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  // Detect Tauri v2 desktop thin shell and subscribe to native tray profile switching
  useEffect(() => {
    void getDesktopRuntimeInfo().then((info) => {
      if (info) {
        setDesktopInfo(info);
        setActiveProfile(info.profile);
        if (info.hubUrl) setHubUrl(info.hubUrl);
      }
    });
    return subscribeNativeProfileSwitch(({ profile, hubUrl: nextHub }) => {
      setActiveProfile(profile);
      setHubUrl(nextHub);
    });
  }, []);

  const refreshAll = useCallback(async () => {
    try {
      const [nRes, bRes, sRes, oRes, dRes] = await Promise.all([
        hubFetch<{ nodes: NodeSummary[] }>(hubUrl, "/api/v1/nodes"),
        hubFetch<{ bots: BotSummary[] }>(hubUrl, "/api/v1/bots"),
        hubFetch<{ sessions: SessionSummary[] }>(hubUrl, "/api/v1/sessions"),
        hubFetch<ObservatoryOverview>(hubUrl, "/api/v1/observatory"),
        hubFetch<{ drafts: SkillDraftRecord[] }>(hubUrl, "/api/v1/drafts"),
      ]);
      setAuthRequired(false);
      setAuthError(null);
      setNodes(nRes.nodes);
      setBots(bRes.bots);
      setSessions(sRes.sessions);
      setOverview(oRes);
      setDrafts(dRes.drafts);
      setSelectedSessionId((prev) => prev ?? sRes.sessions[0]?.id ?? null);
    } catch (err) {
      if (err instanceof HubApiError && err.status === 401) {
        setAuthRequired(true);
      }
    }
  }, [hubUrl]);

  async function handleAuthSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!tokenInput.trim()) return;
    setAuthError(null);
    try {
      await authenticateHubSession(hubUrl, tokenInput);
      setTokenInput("");
      setAuthRequired(false);
      setAuthEpoch((n) => n + 1);
      await refreshAll();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : "Authentication failed");
    }
  }

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  // Non-stealing desktop shortcuts: Cmd/Ctrl+1..5 switches views, Cmd/Ctrl+R in Tauri soft-syncs Hub
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      const idx = Number(e.key) - 1;
      if (idx >= 0 && idx < NAV_ORDER.length) {
        e.preventDefault();
        setTab(NAV_ORDER[idx]!);
      } else if (isTauriDesktop() && e.key.toLowerCase() === "r") {
        e.preventDefault();
        void refreshAll();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [refreshAll]);

  // Live Hub /ws/ui subscription for hot ephemeral deltas & durable state transitions
  useEffect(() => {
    if (authRequired) return;
    let closed = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    const durableRefresh = createDebouncedScheduler(() => {
      if (closed) return;
      setEventTick((t) => t + 1);
      void refreshAll();
    }, 250);

    const connect = () => {
      if (closed) return;
      const wsToken = isCrossOriginHub(hubUrl) ? getHubApiToken() : null;
      ws = new WebSocket(toWsUrl(hubUrl, "/ws/ui", wsToken));
      ws.onopen = () => setWsConnected(true);
      ws.onclose = () => {
        setWsConnected(false);
        if (!closed) {
          reconnectTimer = window.setTimeout(connect, 2000);
        }
      };
      ws.onmessage = (msg) => {
        try {
          const parsed = JSON.parse(String(msg.data)) as {
            scope: string;
            event: {
              sessionId?: string;
              kind?: string;
              payload?: { state?: string };
              delta?: { type?: string; text?: string };
              event?: { type?: string; text?: string };
            };
          };
          if (parsed.scope === "ephemeral" && parsed.event?.sessionId) {
            const sid = parsed.event.sessionId;
            const inner = parsed.event.delta ?? parsed.event.event;
            if (inner?.type === "text_delta" && inner.text) {
              setLiveTextBySession((prev) => ({ ...prev, [sid]: (prev[sid] ?? "") + inner.text }));
            } else if (inner?.type === "thinking_delta" && inner.text) {
              setLiveThinkingBySession((prev) => ({
                ...prev,
                [sid]: (prev[sid] ?? "") + inner.text,
              }));
            }
          } else if (parsed.scope === "durable") {
            const sid = parsed.event?.sessionId;
            const isTerminalCancel =
              parsed.event.kind === "cancelled" ||
              (parsed.event.kind === "job_state" && parsed.event.payload?.state === "cancelled");
            if (
              sid &&
              (parsed.event.kind === "assistant_final" ||
                parsed.event.kind === "error" ||
                isTerminalCancel)
            ) {
              setLiveTextBySession((prev) => {
                const next = { ...prev };
                delete next[sid];
                return next;
              });
              setLiveThinkingBySession((prev) => {
                const next = { ...prev };
                delete next[sid];
                return next;
              });
            }
            durableRefresh.schedule();
          }
        } catch {
          // ignore non-JSON frame
        }
      };
    };

    connect();
    return () => {
      closed = true;
      durableRefresh.cancel();
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, [hubUrl, refreshAll, authRequired, authEpoch]);

  const awaitingCount = sessions.filter((s) => s.status === "awaiting_approval").length;
  const proposedDrafts = drafts.filter((d) => d.status === "proposed").length;
  const onlineNodes = nodes.filter((n) => n.status === "online").length;

  useEffect(() => {
    const lamp = !wsConnected ? "offline" : onlineNodes > 0 ? "online" : "degraded";
    void syncTrayStatus(
      lamp,
      `Nous (${activeProfile}) · ${wsConnected ? "Hub Live" : "Offline"} · ${onlineNodes}/${nodes.length} nodes`,
    );
  }, [wsConnected, onlineNodes, nodes.length, activeProfile]);

  const meta = TAB_META[tab];

  return (
    <div className="app-shell">
      <aside className="nav-rail" aria-label="Primary navigation">
        <div className="brand-header">
          <div className="brand-mark">
            <div className="brand-glyph">N</div>
            <div>
              <div className="brand-title">Nous</div>
              <span className="brand-sub">
                {desktopInfo
                  ? `Desktop · ${activeProfile} · v${desktopInfo.tauriVersion}`
                  : `Agent OS v${WEB_APP_VERSION}`}
              </span>
            </div>
          </div>
          <button
            id="theme-toggle-btn"
            className="btn btn-sm"
            aria-label="Toggle light/dark theme"
            onClick={() => setTheme((t) => (t === "light" ? "dark" : "light"))}
          >
            {theme === "light" ? <Moon size={14} /> : <Sun size={14} />}
          </button>
        </div>

        <nav className="nav-list">
          <button
            id="nav-sessions"
            className={`nav-item ${tab === "sessions" ? "active" : ""}`}
            onClick={() => setTab("sessions")}
          >
            <span className="nav-item-left">
              <MessageSquare size={15} /> {TAB_META.sessions.label}
            </span>
            {awaitingCount > 0 && <span className="nav-badge">{awaitingCount}</span>}
          </button>
          <button
            id="nav-timemachine"
            className={`nav-item ${tab === "timemachine" ? "active" : ""}`}
            onClick={() => setTab("timemachine")}
          >
            <span className="nav-item-left">
              <History size={15} /> {TAB_META.timemachine.label}
            </span>
          </button>
          <button
            id="nav-terminal"
            className={`nav-item ${tab === "terminal" ? "active" : ""}`}
            onClick={() => setTab("terminal")}
          >
            <span className="nav-item-left">
              <Terminal size={15} /> {TAB_META.terminal.label}
            </span>
          </button>
          <button
            id="nav-browser"
            className={`nav-item ${tab === "browser" ? "active" : ""}`}
            onClick={() => setTab("browser")}
          >
            <span className="nav-item-left">
              <Globe size={15} /> {TAB_META.browser.label}
            </span>
          </button>
          <button
            id="nav-observatory"
            className={`nav-item ${tab === "observatory" ? "active" : ""}`}
            onClick={() => setTab("observatory")}
          >
            <span className="nav-item-left">
              <Activity size={15} /> {TAB_META.observatory.label}
            </span>
            {proposedDrafts > 0 && <span className="nav-badge">{proposedDrafts}</span>}
          </button>
        </nav>

        <div className="rail-footer">
          <div className="connection-pill">
            <span className={`dot ${wsConnected ? "ok" : "warn"}`} />
            <span>
              Hub {wsConnected ? "Live" : "Reconnecting"} · {onlineNodes}/{nodes.length} nodes
            </span>
          </div>
          <input
            id="hub-url-input"
            aria-label="Hub base URL"
            className="input mono"
            style={{ fontSize: 11.5 }}
            value={hubUrl}
            onChange={(e) => setHubUrl(e.target.value)}
          />
        </div>
      </aside>

      <main className="workspace">
        <header className="topbar">
          <div className="topbar-title-group">
            <h1 className="topbar-title">{meta.title}</h1>
            <p className="topbar-subtitle">{meta.subtitle}</p>
          </div>
          <div className="topbar-actions" style={{ display: "flex", gap: 8 }}>
            <button
              id="check-updates-btn"
              className="btn btn-sm"
              title="Check for Nous updates"
              onClick={() => setUpdateCheckTick((n) => n + 1)}
            >
              <Download size={13} /> Updates
            </button>
            <button id="global-refresh-btn" className="btn btn-sm" onClick={() => void refreshAll()}>
              <RefreshCw size={13} /> Sync
            </button>
          </div>
        </header>

        <UpdateBanner
          checkRequestTick={updateCheckTick}
          currentVersion={desktopInfo?.tauriVersion ?? WEB_APP_VERSION}
          updaterEndpoint={desktopInfo?.updaterEndpoint}
        />

        {authRequired && (
          <form
            id="hub-auth-form"
            onSubmit={(e) => void handleAuthSubmit(e)}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              padding: "10px 20px",
              borderBottom: "1px solid var(--border)",
              background: "var(--bg-subtle)",
            }}
          >
            <span style={{ fontSize: 12.5, fontWeight: 600 }}>Hub Auth Required:</span>
            <input
              id="hub-token-input"
              type="password"
              className="input mono"
              placeholder="Paste NOUS_API_TOKEN (exchanged for HttpOnly session cookie)"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              style={{ flex: 1, maxWidth: 420, fontSize: 12 }}
            />
            <button id="hub-token-submit" type="submit" className="btn btn-primary btn-sm">
              Sign In
            </button>
            {authError && (
              <span style={{ color: "var(--danger)", fontSize: 12 }}>{authError}</span>
            )}
          </form>
        )}

        <section className="view-scroll">
          {tab === "sessions" && (
            <SessionsView
              hubUrl={hubUrl}
              bots={bots}
              sessions={sessions}
              selectedSessionId={selectedSessionId}
              onSelectSession={setSelectedSessionId}
              onRefresh={() => void refreshAll()}
              liveTextBySession={liveTextBySession}
              liveThinkingBySession={liveThinkingBySession}
              eventTick={eventTick}
            />
          )}
          {tab === "timemachine" && (
            <TimeMachineView
              hubUrl={hubUrl}
              sessions={sessions}
              selectedSessionId={selectedSessionId}
            />
          )}
          {tab === "terminal" && <TerminalView hubUrl={hubUrl} nodes={nodes} />}
          {tab === "browser" && <BrowserTakeoverView hubUrl={hubUrl} nodes={nodes} />}
          {tab === "observatory" && (
            <ObservatoryView
              hubUrl={hubUrl}
              overview={overview}
              drafts={drafts}
              onRefresh={() => void refreshAll()}
            />
          )}
        </section>
      </main>
    </div>
  );
}
