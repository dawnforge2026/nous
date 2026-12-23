import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Group, Panel, Separator } from "react-resizable-panels";
import { Toaster, toast } from "sonner";
import {
  Activity,
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  FolderGit2,
  GitBranch,
  Globe,
  Inbox,
  Menu,
  Moon,
  Plus,
  RefreshCw,
  Search,
  Server,
  Settings,
  Sun,
  X,
} from "lucide-react";
import {
  authenticateHubSession,
  createDebouncedScheduler,
  defaultHubBaseUrl,
  formatPlatformShort,
  getHubApiToken,
  HubApiError,
  hubFetch,
  isCrossOriginHub,
  isInsecureRemoteHttp,
  loadPersistedHubUrl,
  loadPersistedTheme,
  logoutHubSession,
  savePersistedHubUrl,
  savePersistedTheme,
  toWsUrl,
  type BotSummary,
  type CronJobRecord,
  type InboxPayload,
  type NodeSummary,
  type ObservatoryOverview,
  type ProjectSummary,
  type SessionSummary,
  type SkillDraftRecord,
} from "./lib/api.js";
import { createRafDeltaBatcher } from "./lib/chat-stream.js";
import {
  getDesktopRuntimeInfo,
  getLocalProfileCredentials,
  isTauriDesktop,
  subscribeNativeProfileSwitch,
  syncTrayStatus,
  type DesktopRuntimeInfo,
  type LocalProfileSummary,
} from "./lib/tauri-bridge.js";
import { CommandPalette } from "./components/CommandPalette.js";
import { ConnectHubScreen } from "./components/ConnectHubScreen.js";
import { ConversationStage } from "./components/ConversationStage.js";
import { CreateBotDialog, CreateProjectDialog } from "./components/CreateEntityModals.js";
import { RightInspector, type InspectorTab } from "./components/RightInspector.js";
import { UpdateBanner } from "./components/UpdateBanner.js";
import { BotHubView, type BotHubSubTab } from "./views/BotHubView.js";
import { BrowserTakeoverView } from "./views/BrowserTakeoverView.js";
import { NeedsYouView } from "./views/NeedsYouView.js";
import { NodesView } from "./views/NodesView.js";
import { ObservatoryView } from "./views/ObservatoryView.js";
import { ProjectView } from "./views/ProjectView.js";
import { SettingsView } from "./views/SettingsView.js";

type MainRoute =
  | { kind: "inbox" }
  | { kind: "session"; sessionId: string }
  | { kind: "bot"; botId: string; subTab?: BotHubSubTab }
  | { kind: "project"; projectId: string }
  | { kind: "nodes" }
  | { kind: "browser" }
  | { kind: "observatory" }
  | { kind: "settings" };

type ConnectionState = "booting" | "connected" | "auth_required" | "connection_error";

export function App() {
  const [theme, setTheme] = useState<"light" | "dark">(loadPersistedTheme);
  const [hubUrl, setHubUrl] = useState<string>(defaultHubBaseUrl);
  const [activeProfile, setActiveProfile] = useState<string>("work");
  const [desktopInfo, setDesktopInfo] = useState<DesktopRuntimeInfo | null>(null);
  const [localProfiles, setLocalProfiles] = useState<LocalProfileSummary[]>([]);

  const [connState, setConnState] = useState<ConnectionState>("booting");
  const [connError, setConnError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);
  const [authEpoch, setAuthEpoch] = useState(0);

  // Core domain state
  const [nodes, setNodes] = useState<NodeSummary[]>([]);
  const [bots, setBots] = useState<BotSummary[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [inbox, setInbox] = useState<InboxPayload | null>(null);
  const [overview, setOverview] = useState<ObservatoryOverview | null>(null);
  const [drafts, setDrafts] = useState<SkillDraftRecord[]>([]);
  const [cronJobs, setCronJobs] = useState<CronJobRecord[]>([]);

  // Live streaming deltas (coalesced at 60fps)
  const [liveTextBySession, setLiveTextBySession] = useState<Record<string, string>>({});
  const [liveThinkingBySession, setLiveThinkingBySession] = useState<Record<string, string>>({});
  const [eventTick, setEventTick] = useState(0);
  const [updateCheckTick, setUpdateCheckTick] = useState(0);

  // Navigation & Workbench layout
  const [route, setRoute] = useState<MainRoute>({ kind: "inbox" });
  const [botsExpanded, setBotsExpanded] = useState(true);
  const [projectsExpanded, setProjectsExpanded] = useState(true);
  const [expandedProjectIds, setExpandedProjectIds] = useState<Record<string, boolean>>({});
  const [sidebarHidden, setSidebarHidden] = useState(false);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [isMobileViewport, setIsMobileViewport] = useState(
    () => typeof window !== "undefined" && window.innerWidth < 900,
  );

  // Right Inspector drawer
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorMaximized, setInspectorMaximized] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("diff");
  const [inspectorDiffRange, setInspectorDiffRange] = useState<{
    fromRef?: string;
    toRef?: string;
    turnIndex?: number;
  } | null>(null);
  const [inspectorChildSessionId, setInspectorChildSessionId] = useState<string | null>(null);
  const [inspectorTerminalNodeId, setInspectorTerminalNodeId] = useState<string | undefined>(undefined);

  // Modals & Command Palette
  const [cmdkOpen, setCmdkOpen] = useState(false);
  const [createBotOpen, setCreateBotOpen] = useState(false);
  const [createProjectOpen, setCreateProjectOpen] = useState(false);

  const hasInitialRoutedRef = useRef(false);
  const connStateRef = useRef(connState);
  connStateRef.current = connState;

  // Apply & persist Light (default) / Dark theme
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    savePersistedTheme(theme);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", theme === "dark" ? "#0B0D10" : "#FFFFFF");
  }, [theme]);

  // Responsive mobile viewport listener
  useEffect(() => {
    const onResize = () => setIsMobileViewport(window.innerWidth < 900);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const refreshAll = useCallback(
    async (targetUrl?: string): Promise<"connected" | "auth_required" | "connection_error"> => {
      const base = (targetUrl ?? hubUrl).replace(/\/$/, "");
      try {
        if (connStateRef.current !== "connected") {
          await hubFetch<{ authenticated: boolean }>(base, "/api/v1/auth/status");
        }
        const [nRes, bRes, sRes, pRes, iRes, oRes, dRes, cRes] = await Promise.all([
          hubFetch<{ nodes: NodeSummary[] }>(base, "/api/v1/nodes"),
          hubFetch<{ bots: BotSummary[] }>(base, "/api/v1/bots"),
          hubFetch<{ sessions: SessionSummary[] }>(base, "/api/v1/sessions"),
          hubFetch<{ projects: ProjectSummary[] }>(base, "/api/v1/projects"),
          hubFetch<InboxPayload>(base, "/api/v1/inbox"),
          hubFetch<ObservatoryOverview>(base, "/api/v1/observatory"),
          hubFetch<{ drafts: SkillDraftRecord[] }>(base, "/api/v1/drafts"),
          hubFetch<{ jobs: CronJobRecord[] }>(base, "/api/v1/cron"),
        ]);

        setNodes(nRes.nodes);
        setBots(bRes.bots);
        setSessions(sRes.sessions);
        setProjects(pRes.projects);
        setInbox(iRes);
        setOverview(oRes);
        setDrafts(dRes.drafts);
        setCronJobs(cRes.jobs);
        setConnState("connected");
        setConnError(null);

        // On first successful load, land intelligently: Needs You if pending items > 0, else latest session, else first Bot
        if (!hasInitialRoutedRef.current) {
          hasInitialRoutedRef.current = true;
          if ((iRes.pendingApprovals.length + iRes.pendingDrafts.length) > 0) {
            setRoute({ kind: "inbox" });
          } else if (sRes.sessions[0]) {
            setRoute({ kind: "session", sessionId: sRes.sessions[0].id });
          } else if (bRes.bots[0]) {
            setRoute({ kind: "bot", botId: bRes.bots[0].id, subTab: "chats" });
          } else {
            setRoute({ kind: "inbox" });
          }
        }
        return "connected";
      } catch (err) {
        if (err instanceof HubApiError && err.status === 401) {
          setConnState("auth_required");
          setConnError(err.message);
          return "auth_required";
        }
        const detail =
          err instanceof HubApiError
            ? `Hub 返回 HTTP ${err.status}: ${err.message}`
            : err instanceof Error
              ? `${err.message}（目标地址：${base}）`
              : `无法连接到 ${base}`;
        setConnState("connection_error");
        setConnError(detail);
        return "connection_error";
      }
    },
    [hubUrl],
  );

  // Zero-config Tauri cold-start auto-discovery & automatic local profile auth
  useEffect(() => {
    let cancelled = false;
    async function boot() {
      const info = await getDesktopRuntimeInfo();
      if (cancelled) return;

      if (info) {
        setDesktopInfo(info);
        setActiveProfile(info.profile);
        const discovered = info.availableProfiles ?? [];
        setLocalProfiles(discovered);

        const savedCustomUrl = loadPersistedHubUrl();
        const resolvedUrl = savedCustomUrl || info.hubUrl;
        if (resolvedUrl && resolvedUrl !== hubUrl) {
          setHubUrl(resolvedUrl);
        }

        // First probe Hub directly (works if Hub has no auth or cookie is already valid)
        const firstStatus = await refreshAll(resolvedUrl);
        if (cancelled || firstStatus === "connected") return;

        // If 401 and local credentials.env exists for active (or matching) profile, auto-authenticate silently!
        if (firstStatus === "auth_required") {
          const matchingProf =
            discovered.find((p) => p.hubUrl === resolvedUrl && p.hasToken) ??
            discovered.find((p) => p.profile === info.profile && p.hasToken) ??
            discovered.find((p) => p.hasToken);
          if (matchingProf) {
            const creds = await getLocalProfileCredentials(matchingProf.profile);
            if (!cancelled && creds?.apiToken) {
              try {
                await authenticateHubSession(resolvedUrl, creds.apiToken);
                setAuthEpoch((n) => n + 1);
                await refreshAll(resolvedUrl);
                return;
              } catch {
                // Fall back to ConnectHubScreen cleanly
              }
            }
          }
        }
        return;
      }

      await refreshAll();
    }
    void boot();
    return () => {
      cancelled = true;
    };
  }, []);

  // Native Tauri Tray profile switching
  useEffect(() => {
    return subscribeNativeProfileSwitch(({ profile, hubUrl: nextHub }) => {
      setActiveProfile(profile);
      setHubUrl(nextHub);
      savePersistedHubUrl(nextHub);
      void (async () => {
        const creds = await getLocalProfileCredentials(profile);
        if (creds?.apiToken) {
          try {
            await authenticateHubSession(nextHub, creds.apiToken);
          } catch {
            // ignore
          }
        }
        setAuthEpoch((n) => n + 1);
        await refreshAll(nextHub);
      })();
    });
  }, [refreshAll]);

  // Global Keyboard Shortcuts: Cmd+K (Command Palette), Cmd+B (Sidebar), Cmd+. (Inspector), Cmd+R (Soft sync)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      const key = e.key.toLowerCase();
      if (key === "k") {
        e.preventDefault();
        setCmdkOpen((v) => !v);
      } else if (key === "b") {
        e.preventDefault();
        if (isMobileViewport) {
          setMobileDrawerOpen((v) => !v);
        } else {
          setSidebarHidden((v) => !v);
        }
      } else if (e.key === ".") {
        e.preventDefault();
        setInspectorOpen((v) => !v);
      } else if (isTauriDesktop() && key === "r") {
        e.preventDefault();
        void refreshAll();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [refreshAll, isMobileViewport]);

  // Live Hub /ws/ui subscription with 60fps rAF delta coalescing & 250ms debounced durable refresh
  useEffect(() => {
    if (connState !== "connected") return;
    let closed = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;

    const durableRefresh = createDebouncedScheduler(() => {
      if (closed) return;
      setEventTick((t) => t + 1);
      void refreshAll();
    }, 250);

    const deltaBatcher = createRafDeltaBatcher<{ sessionId: string; kind: "text" | "thinking"; text: string }>(
      (batch) => {
        if (closed) return;
        const textAgg: Record<string, string> = {};
        const thinkAgg: Record<string, string> = {};
        for (const item of batch) {
          if (item.kind === "text") {
            textAgg[item.sessionId] = (textAgg[item.sessionId] ?? "") + item.text;
          } else {
            thinkAgg[item.sessionId] = (thinkAgg[item.sessionId] ?? "") + item.text;
          }
        }
        if (Object.keys(textAgg).length > 0) {
          setLiveTextBySession((prev) => {
            const next = { ...prev };
            for (const [sid, chunk] of Object.entries(textAgg)) {
              next[sid] = (next[sid] ?? "") + chunk;
            }
            return next;
          });
        }
        if (Object.keys(thinkAgg).length > 0) {
          setLiveThinkingBySession((prev) => {
            const next = { ...prev };
            for (const [sid, chunk] of Object.entries(thinkAgg)) {
              next[sid] = (next[sid] ?? "") + chunk;
            }
            return next;
          });
        }
      },
    );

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
              payload?: { state?: string; toolName?: string };
              delta?: { type?: string; text?: string };
              event?: { type?: string; text?: string };
            };
          };
          if (parsed.scope === "ephemeral" && parsed.event?.sessionId) {
            const sid = parsed.event.sessionId;
            const inner = parsed.event.delta ?? parsed.event.event;
            if (inner?.type === "text_delta" && inner.text) {
              deltaBatcher.push({ sessionId: sid, kind: "text", text: inner.text });
            } else if (inner?.type === "thinking_delta" && inner.text) {
              deltaBatcher.push({ sessionId: sid, kind: "thinking", text: inner.text });
            }
          } else if (parsed.scope === "durable") {
            const sid = parsed.event?.sessionId;
            const kind = parsed.event?.kind;
            const isTerminalCancel =
              kind === "cancelled" ||
              (kind === "job_state" && parsed.event.payload?.state === "cancelled");
            if (sid && (kind === "assistant_final" || kind === "error" || isTerminalCancel)) {
              deltaBatcher.flushNow();
              setLiveTextBySession((prev) => {
                if (!(sid in prev)) return prev;
                const next = { ...prev };
                delete next[sid];
                return next;
              });
              setLiveThinkingBySession((prev) => {
                if (!(sid in prev)) return prev;
                const next = { ...prev };
                delete next[sid];
                return next;
              });
            }
            if (kind === "approval_req") {
              toast.warning("有新的 L2 操作等待你的审批", {
                action: {
                  label: "立即查看",
                  onClick: () => setRoute(sid ? { kind: "session", sessionId: sid } : { kind: "inbox" }),
                },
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
      deltaBatcher.cancel();
      if (reconnectTimer !== null) clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, [hubUrl, connState, authEpoch, refreshAll]);

  // Sync Tauri tray lamp
  const onlineNodes = nodes.filter((n) => n.status === "online").length;
  useEffect(() => {
    const status = !wsConnected ? "offline" : onlineNodes > 0 ? "online" : "degraded";
    const tooltip = `Nous (${activeProfile}) · ${wsConnected ? "Hub 在线" : "重连中"} · ${onlineNodes}/${nodes.length} 节点在线`;
    void syncTrayStatus(status, tooltip);
  }, [wsConnected, onlineNodes, nodes.length, activeProfile]);

  // Handlers for ConnectHubScreen & Settings
  async function handleSubmitAuth(targetUrl: string, token: string) {
    setConnecting(true);
    setConnError(null);
    try {
      savePersistedHubUrl(targetUrl);
      setHubUrl(targetUrl);
      await authenticateHubSession(targetUrl, token);
      setAuthEpoch((n) => n + 1);
      await refreshAll(targetUrl);
    } catch (err) {
      setConnError(err instanceof Error ? err.message : "认证失败");
    } finally {
      setConnecting(false);
    }
  }

  async function handleRetryConnection(targetUrl: string) {
    setConnecting(true);
    setConnError(null);
    savePersistedHubUrl(targetUrl);
    setHubUrl(targetUrl);
    try {
      await refreshAll(targetUrl);
    } finally {
      setConnecting(false);
    }
  }

  async function handleConnectLocalProfile(profileSummary: LocalProfileSummary) {
    setConnecting(true);
    setConnError(null);
    try {
      setActiveProfile(profileSummary.profile);
      savePersistedHubUrl(profileSummary.hubUrl);
      setHubUrl(profileSummary.hubUrl);
      const creds = await getLocalProfileCredentials(profileSummary.profile);
      if (creds?.apiToken) {
        await authenticateHubSession(profileSummary.hubUrl, creds.apiToken);
        setAuthEpoch((n) => n + 1);
      }
      await refreshAll(profileSummary.hubUrl);
      toast.success(`已切换到本机 ${profileSummary.profile} Profile`);
    } catch (err) {
      setConnError(err instanceof Error ? err.message : "连接本机 Profile 失败");
    } finally {
      setConnecting(false);
    }
  }

  async function handleDisconnect() {
    await logoutHubSession(hubUrl);
    setConnState("auth_required");
    setConnError("已主动断开连接，可切换 Hub 地址或重新登录。");
  }

  async function handleCreateSessionForBot(botId: string) {
    try {
      const res = await hubFetch<{ session: SessionSummary }>(hubUrl, "/api/v1/sessions", {
        method: "POST",
        body: JSON.stringify({
          botId,
          source: isTauriDesktop() ? "desktop" : "web",
        }),
      });
      setRoute({ kind: "session", sessionId: res.session.id });
      setMobileDrawerOpen(false);
      await refreshAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "创建会话失败");
    }
  }

  // Derived active context
  const activeSession = useMemo(
    () => (route.kind === "session" ? sessions.find((s) => s.id === route.sessionId) ?? null : null),
    [route, sessions],
  );
  const activeBot = useMemo(() => {
    if (route.kind === "bot") return bots.find((b) => b.id === route.botId) ?? null;
    if (activeSession) return bots.find((b) => b.id === activeSession.botId) ?? null;
    return null;
  }, [route, bots, activeSession]);
  const activeNode = useMemo(() => {
    const nid = inspectorTerminalNodeId ?? activeSession?.nodeId ?? activeBot?.defaultNodeId;
    return nid ? nodes.find((n) => n.id === nid) ?? null : null;
  }, [inspectorTerminalNodeId, activeSession, activeBot, nodes]);
  const activeProject = useMemo(() => {
    if (route.kind === "project") return projects.find((p) => p.id === route.projectId) ?? null;
    if (activeSession?.projectId) return projects.find((p) => p.id === activeSession.projectId) ?? null;
    return null;
  }, [route, projects, activeSession]);

  const childSessionsForActive = useMemo(
    () => (activeSession ? sessions.filter((s) => s.parentSessionId === activeSession.id) : []),
    [activeSession, sessions],
  );

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const inboxBadgeCount = inbox?.totalCount ?? 0;

  function openInspector(
    tab: InspectorTab,
    ctx?: { fromRef?: string; toRef?: string; turnIndex?: number; childSessionId?: string; nodeId?: string },
  ) {
    setInspectorTab(tab);
    if (ctx?.fromRef || ctx?.toRef) {
      setInspectorDiffRange({ fromRef: ctx.fromRef, toRef: ctx.toRef, turnIndex: ctx.turnIndex });
    }
    if (ctx?.childSessionId) {
      setInspectorChildSessionId(ctx.childSessionId);
    }
    if (ctx?.nodeId) {
      setInspectorTerminalNodeId(ctx.nodeId);
    }
    setInspectorOpen(true);
  }

  // Booting splash
  if (connState === "booting") {
    return (
      <div
        style={{
          height: "100%",
          width: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          gap: 10,
          background: "var(--bg-canvas)",
          color: "var(--text-muted)",
          fontSize: 13.5,
        }}
      >
        <RefreshCw size={16} className="animate-spin" color="var(--accent-primary)" />
        <span>正在连接 Nous Hub ({hubUrl})...</span>
      </div>
    );
  }

  // Clean Connect / Auth Onboarding Screen (NEVER falsely shows 0/0 nodes or empty bots!)
  if (connState === "auth_required" || connState === "connection_error") {
    return (
      <>
        <Toaster position="bottom-right" theme={theme} richColors />
        <ConnectHubScreen
          hubUrl={hubUrl}
          mode={connState}
          errorDetail={connError}
          connecting={connecting}
          theme={theme}
          isDesktop={isTauriDesktop()}
          localProfiles={localProfiles}
          onToggleTheme={() => setTheme((t) => (t === "light" ? "dark" : "light"))}
          onChangeHubUrl={(u) => {
            savePersistedHubUrl(u);
            setHubUrl(u);
          }}
          onSubmitAuth={handleSubmitAuth}
          onRetryConnection={handleRetryConnection}
          onConnectLocalProfile={handleConnectLocalProfile}
        />
      </>
    );
  }

  const navigateAndCloseDrawer = (next: MainRoute) => {
    setRoute(next);
    setMobileDrawerOpen(false);
  };

  // Reusable Left Sidebar content (used in desktop Resizable Panel AND mobile drawer)
  const sidebarContent = (
    <div
      style={{
        height: "100%",
        width: "100%",
        background: "var(--bg-sidebar)",
        display: "flex",
        flexDirection: "column",
        minWidth: 0,
      }}
    >
      {/* Top Brand + Theme Toggle */}
      <div
        style={{
          height: 52,
          padding: "0 12px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          borderBottom: "1px solid var(--border-hairline)",
          flexShrink: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          <div
            style={{
              width: 24,
              height: 24,
              borderRadius: 7,
              background: "var(--accent-primary)",
              color: "#fff",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              fontWeight: 700,
              fontSize: 13,
              flexShrink: 0,
            }}
          >
            N
          </div>
          <span style={{ fontWeight: 700, fontSize: 14.5, letterSpacing: "-0.02em" }}>Nous</span>
          <span className="ui-badge mono" style={{ fontSize: 10.5 }}>
            {activeProfile}
          </span>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 2 }}>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            onClick={() => setTheme((t) => (t === "light" ? "dark" : "light"))}
            title="切换浅色 / 深色主题"
          >
            {theme === "light" ? <Moon size={14} /> : <Sun size={14} />}
          </button>
          {isMobileViewport && (
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              onClick={() => setMobileDrawerOpen(false)}
            >
              <X size={15} />
            </button>
          )}
        </div>
      </div>

      {/* Cmd+K Search Trigger */}
      <div style={{ padding: "10px 10px 6px", flexShrink: 0 }}>
        <button
          id="cmdk-trigger-btn"
          type="button"
          onClick={() => setCmdkOpen(true)}
          style={{
            width: "100%",
            height: 32,
            padding: "0 10px",
            borderRadius: 8,
            border: "1px solid var(--border-hairline)",
            background: "var(--bg-surface)",
            color: "var(--text-muted)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            fontSize: 12.5,
            cursor: "pointer",
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
            <Search size={13} />
            <span>搜索 / 快捷命令...</span>
          </span>
          <kbd className="mono" style={{ fontSize: 10.5, opacity: 0.75 }}>
            ⌘K
          </kbd>
        </button>
      </div>

      {/* Scrollable Navigation Tree */}
      <div style={{ flex: 1, overflowY: "auto", padding: "4px 8px 10px", display: "flex", flexDirection: "column", gap: 12 }}>
        {/* Needs You Unified Inbox */}
        <button
          id="nav-inbox"
          type="button"
          onClick={() => navigateAndCloseDrawer({ kind: "inbox" })}
          style={{
            width: "100%",
            border: "none",
            borderRadius: 8,
            padding: "7px 10px",
            background: route.kind === "inbox" ? "var(--bg-active)" : "transparent",
            color: route.kind === "inbox" ? "var(--accent-primary)" : "var(--text-primary)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            fontSize: 13,
            fontWeight: route.kind === "inbox" ? 600 : 500,
            cursor: "pointer",
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <Inbox size={15} />
            <span>待你处理</span>
          </span>
          {inboxBadgeCount > 0 && <span className="ui-badge ui-badge-danger">{inboxBadgeCount}</span>}
        </button>

        {/* BOTS 军团 Section */}
        <div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              padding: "2px 6px 4px",
              fontSize: 11,
              fontWeight: 650,
              color: "var(--text-muted)",
              letterSpacing: "0.03em",
            }}
          >
            <button
              type="button"
              onClick={() => setBotsExpanded((v) => !v)}
              style={{
                border: "none",
                background: "transparent",
                padding: 0,
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                color: "inherit",
                fontWeight: "inherit",
                fontSize: "inherit",
                cursor: "pointer",
              }}
            >
              {botsExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <span>BOTS 军团 ({bots.length})</span>
            </button>
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              style={{ height: 20, padding: "0 4px" }}
              onClick={() => setCreateBotOpen(true)}
              title="新建 Bot"
            >
              <Plus size={12} />
            </button>
          </div>

          {botsExpanded && (
            <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              {bots.map((bot) => {
                const bNode = nodeById.get(bot.defaultNodeId);
                const botSess = sessions.filter((s) => s.botId === bot.id && s.status !== "closed");
                const runningCount = botSess.filter((s) => s.status === "running").length;
                const waitingCount = botSess.filter((s) => s.status === "awaiting_approval").length;
                const isSelected =
                  (route.kind === "bot" && route.botId === bot.id) ||
                  (route.kind === "session" && activeSession?.botId === bot.id);
                const dotClass =
                  waitingCount > 0
                    ? "warn"
                    : runningCount > 0
                      ? "running"
                      : bNode?.status === "online"
                        ? "online"
                        : "offline";

                return (
                  <button
                    key={bot.id}
                    type="button"
                    onClick={() => navigateAndCloseDrawer({ kind: "bot", botId: bot.id, subTab: "chats" })}
                    style={{
                      width: "100%",
                      border: "none",
                      borderRadius: 8,
                      padding: "6px 9px",
                      background: isSelected ? "var(--bg-active)" : "transparent",
                      color: isSelected ? "var(--accent-primary)" : "var(--text-primary)",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                      fontSize: 13,
                      fontWeight: isSelected ? 600 : 450,
                      cursor: "pointer",
                      textAlign: "left",
                    }}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                      <span className={`status-dot ${dotClass}`} />
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {bot.name}
                      </span>
                    </span>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                      {bNode && (
                        <span style={{ fontSize: 10.5, color: "var(--text-faint)" }}>
                          {formatPlatformShort(bNode.platform)}
                        </span>
                      )}
                      {botSess.length > 0 && (
                        <span
                          className={`ui-badge ${waitingCount > 0 ? "ui-badge-warn" : runningCount > 0 ? "ui-badge-accent" : ""}`}
                          style={{ padding: "0 5px", fontSize: 10.5 }}
                        >
                          {botSess.length}
                        </span>
                      )}
                    </span>
                  </button>
                );
              })}

              {bots.length === 0 && (
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  style={{ justifyContent: "flex-start" }}
                  onClick={() => setCreateBotOpen(true)}
                >
                  <Plus size={12} /> 新建第一个 Bot
                </button>
              )}
            </div>
          )}
        </div>

        {/* PROJECTS 项目 Section */}
        <div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              padding: "2px 6px 4px",
              fontSize: 11,
              fontWeight: 650,
              color: "var(--text-muted)",
              letterSpacing: "0.03em",
            }}
          >
            <button
              type="button"
              onClick={() => setProjectsExpanded((v) => !v)}
              style={{
                border: "none",
                background: "transparent",
                padding: 0,
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                color: "inherit",
                fontWeight: "inherit",
                fontSize: "inherit",
                cursor: "pointer",
              }}
            >
              {projectsExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <span>PROJECTS 项目 ({projects.length})</span>
            </button>
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              style={{ height: 20, padding: "0 4px" }}
              onClick={() => setCreateProjectOpen(true)}
              title="添加 Git 项目仓库"
            >
              <Plus size={12} />
            </button>
          </div>

          {projectsExpanded && (
            <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              {projects.map((proj) => {
                const projSess = sessions.filter((s) => s.projectId === proj.id && s.status !== "closed");
                const isProjActive = route.kind === "project" && route.projectId === proj.id;
                const isExpanded = expandedProjectIds[proj.id] ?? projSess.length > 0;
                const pNode = nodeById.get(proj.nodeId);

                return (
                  <div key={proj.id}>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        borderRadius: 8,
                        background: isProjActive ? "var(--bg-active)" : "transparent",
                      }}
                    >
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedProjectIds((prev) => ({ ...prev, [proj.id]: !isExpanded }))
                        }
                        style={{
                          border: "none",
                          background: "transparent",
                          padding: "6px 2px 6px 6px",
                          cursor: "pointer",
                          color: "var(--text-faint)",
                          display: "inline-flex",
                        }}
                      >
                        {isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                      </button>
                      <button
                        type="button"
                        onClick={() => navigateAndCloseDrawer({ kind: "project", projectId: proj.id })}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          border: "none",
                          background: "transparent",
                          padding: "6px 8px 6px 3px",
                          color: isProjActive ? "var(--accent-primary)" : "var(--text-primary)",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 6,
                          fontSize: 13,
                          fontWeight: isProjActive ? 600 : 450,
                          cursor: "pointer",
                          textAlign: "left",
                        }}
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                          <FolderGit2 size={13} color="var(--accent-teal)" style={{ flexShrink: 0 }} />
                          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {proj.name}
                          </span>
                        </span>
                        {pNode && (
                          <span style={{ fontSize: 10.5, color: "var(--text-faint)", flexShrink: 0 }}>
                            {formatPlatformShort(pNode.platform)}
                          </span>
                        )}
                      </button>
                    </div>

                    {isExpanded && projSess.length > 0 && (
                      <div style={{ paddingLeft: 20, display: "flex", flexDirection: "column", gap: 1, marginTop: 1 }}>
                        {projSess.slice(0, 6).map((ps) => {
                          const active = route.kind === "session" && route.sessionId === ps.id;
                          return (
                            <button
                              key={ps.id}
                              type="button"
                              onClick={() => navigateAndCloseDrawer({ kind: "session", sessionId: ps.id })}
                              style={{
                                width: "100%",
                                border: "none",
                                borderRadius: 7,
                                padding: "5px 8px",
                                background: active ? "var(--bg-active)" : "transparent",
                                color: active ? "var(--accent-primary)" : "var(--text-secondary)",
                                display: "flex",
                                alignItems: "center",
                                gap: 6,
                                fontSize: 12,
                                cursor: "pointer",
                                textAlign: "left",
                              }}
                            >
                              <GitBranch size={11} style={{ flexShrink: 0 }} />
                              <span
                                className="mono"
                                style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                              >
                                {ps.branchName || ps.title || ps.id.slice(0, 8)}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}

              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                style={{ justifyContent: "flex-start", marginTop: 2 }}
                onClick={() => setCreateProjectOpen(true)}
              >
                <Plus size={12} /> 添加项目 / 仓库
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Bottom Utility Dock (Browser, Observatory, Nodes Status, Settings) */}
      <div
        style={{
          borderTop: "1px solid var(--border-hairline)",
          padding: "8px 8px 10px",
          display: "flex",
          flexDirection: "column",
          gap: 4,
          flexShrink: 0,
        }}
      >
        {isInsecureRemoteHttp(hubUrl) && (
          <div
            style={{
              padding: "4px 8px",
              borderRadius: 7,
              background: "var(--status-warn-bg)",
              color: "var(--status-warn)",
              fontSize: 11,
              display: "flex",
              alignItems: "center",
              gap: 5,
            }}
            title="当前为远端明文 HTTP 连接；跨公网建议启用 Tailscale 或 HTTPS 反代"
          >
            <AlertTriangle size={11} style={{ flexShrink: 0 }} />
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              明文 HTTP 连接
            </span>
          </div>
        )}

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 4 }}>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            style={{
              justifyContent: "flex-start",
              background: route.kind === "browser" ? "var(--bg-active)" : undefined,
              color: route.kind === "browser" ? "var(--accent-primary)" : undefined,
            }}
            onClick={() => navigateAndCloseDrawer({ kind: "browser" })}
          >
            <Globe size={13} />
            <span>浏览器</span>
          </button>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            style={{
              justifyContent: "flex-start",
              background: route.kind === "observatory" ? "var(--bg-active)" : undefined,
              color: route.kind === "observatory" ? "var(--accent-primary)" : undefined,
            }}
            onClick={() => navigateAndCloseDrawer({ kind: "observatory" })}
          >
            <Activity size={13} />
            <span>观测</span>
          </button>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
          <button
            id="nav-nodes-pill"
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            style={{
              flex: 1,
              justifyContent: "flex-start",
              background: route.kind === "nodes" ? "var(--bg-active)" : undefined,
              color: route.kind === "nodes" ? "var(--accent-primary)" : undefined,
            }}
            onClick={() => navigateAndCloseDrawer({ kind: "nodes" })}
          >
            <span className={`status-dot ${wsConnected && onlineNodes > 0 ? "online" : wsConnected ? "warn" : "danger"}`} />
            <Server size={12} />
            <span>
              {onlineNodes}/{nodes.length} 节点在线
            </span>
          </button>

          <button
            id="nav-settings"
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            style={{
              background: route.kind === "settings" ? "var(--bg-active)" : undefined,
              color: route.kind === "settings" ? "var(--accent-primary)" : undefined,
            }}
            onClick={() => navigateAndCloseDrawer({ kind: "settings" })}
            title="系统设置与全局规则"
          >
            <Settings size={13} />
          </button>
        </div>
      </div>
    </div>
  );

  // Center Stage renderer
  const centerStage = (
    <main style={{ height: "100%", width: "100%", display: "flex", flexDirection: "column", minWidth: 0, overflow: "hidden" }}>
      {/* Mobile Header Bar */}
      {isMobileViewport && (
        <div
          style={{
            height: 46,
            padding: "0 12px",
            borderBottom: "1px solid var(--border-hairline)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            background: "var(--bg-sidebar)",
            flexShrink: 0,
          }}
        >
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            onClick={() => setMobileDrawerOpen(true)}
          >
            <Menu size={16} />
            <span style={{ fontWeight: 650 }}>Nous</span>
          </button>
          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
            <button type="button" className="ui-btn ui-btn-ghost ui-btn-xs" onClick={() => setCmdkOpen(true)}>
              <Search size={14} />
            </button>
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              onClick={() => setTheme((t) => (t === "light" ? "dark" : "light"))}
            >
              {theme === "light" ? <Moon size={14} /> : <Sun size={14} />}
            </button>
          </div>
        </div>
      )}

      {/* Optional Auto-Update Banner */}
      <UpdateBanner
        checkRequestTick={updateCheckTick}
        currentVersion={desktopInfo?.tauriVersion}
        updaterEndpoint={desktopInfo?.updaterEndpoint}
      />

      {/* Active Route View */}
      <div style={{ flex: 1, minHeight: 0, overflow: "hidden" }}>
        {route.kind === "inbox" && (
          <NeedsYouView
            hubUrl={hubUrl}
            inbox={inbox}
            bots={bots}
            onOpenSession={(sid) => setRoute({ kind: "session", sessionId: sid })}
            onOpenNodes={() => setRoute({ kind: "nodes" })}
            onRefresh={() => void refreshAll()}
          />
        )}

        {route.kind === "session" && activeSession && (
          <ConversationStage
            hubUrl={hubUrl}
            session={activeSession}
            bot={activeBot}
            node={nodeById.get(activeSession.nodeId) ?? null}
            project={activeProject}
            bots={bots}
            nodes={nodes}
            childSessions={childSessionsForActive}
            liveText={liveTextBySession[activeSession.id] ?? ""}
            liveThinking={liveThinkingBySession[activeSession.id] ?? ""}
            eventTick={eventTick}
            onRefresh={() => void refreshAll()}
            onOpenInspector={(tab, ctx) => openInspector(tab, ctx)}
            onCreateNewSessionForBot={(bid) => void handleCreateSessionForBot(bid)}
          />
        )}

        {route.kind === "bot" && activeBot && (
          <BotHubView
            hubUrl={hubUrl}
            bot={activeBot}
            nodes={nodes}
            sessions={sessions}
            cronJobs={cronJobs}
            theme={theme}
            initialTab={route.subTab}
            onOpenSession={(sid) => setRoute({ kind: "session", sessionId: sid })}
            onCreateSession={handleCreateSessionForBot}
            onRefresh={() => void refreshAll()}
          />
        )}

        {route.kind === "project" && activeProject && (
          <ProjectView
            hubUrl={hubUrl}
            project={activeProject}
            nodes={nodes}
            bots={bots}
            sessions={sessions}
            onOpenSession={(sid) => setRoute({ kind: "session", sessionId: sid })}
            onProjectDeleted={() => setRoute({ kind: "inbox" })}
            onRefresh={() => void refreshAll()}
          />
        )}

        {route.kind === "nodes" && (
          <NodesView
            hubUrl={hubUrl}
            nodes={nodes}
            projects={projects}
            onOpenTerminalForNode={(nid) => openInspector("terminal", { nodeId: nid })}
          />
        )}

        {route.kind === "browser" && <BrowserTakeoverView hubUrl={hubUrl} nodes={nodes} />}

        {route.kind === "observatory" && (
          <ObservatoryView
            hubUrl={hubUrl}
            overview={overview}
            drafts={drafts}
            cronJobs={cronJobs}
            bots={bots}
            onRefresh={() => void refreshAll()}
          />
        )}

        {route.kind === "settings" && (
          <SettingsView
            hubUrl={hubUrl}
            activeProfile={activeProfile}
            theme={theme}
            isDesktop={isTauriDesktop()}
            localProfiles={localProfiles}
            onChangeTheme={setTheme}
            onUpdateHubUrl={(u) => {
              savePersistedHubUrl(u);
              setHubUrl(u);
              void refreshAll(u);
            }}
            onConnectLocalProfile={handleConnectLocalProfile}
            onDisconnect={handleDisconnect}
            onCheckUpdates={() => setUpdateCheckTick((t) => t + 1)}
          />
        )}
      </div>
    </main>
  );

  const rightInspectorEl = (
    <RightInspector
      hubUrl={hubUrl}
      theme={theme}
      tab={inspectorTab}
      onChangeTab={setInspectorTab}
      maximized={inspectorMaximized}
      onToggleMaximize={() => setInspectorMaximized((v) => !v)}
      onClose={() => {
        setInspectorOpen(false);
        setInspectorMaximized(false);
      }}
      session={activeSession}
      bot={activeBot}
      node={activeNode}
      nodes={nodes}
      bots={bots}
      childSessions={childSessionsForActive}
      activeChildSessionId={inspectorChildSessionId}
      onSelectChildSession={setInspectorChildSessionId}
      onPromoteChildToMain={(sid) => {
        setRoute({ kind: "session", sessionId: sid });
        setInspectorOpen(false);
      }}
      initialDiffRange={inspectorDiffRange}
      onEditBotKnowledge={(bid) => {
        setRoute({ kind: "bot", botId: bid, subTab: "knowledge" });
        setInspectorOpen(false);
      }}
      onRefresh={() => void refreshAll()}
    />
  );

  return (
    <div style={{ height: "100%", width: "100%", overflow: "hidden", position: "relative" }}>
      <Toaster position="bottom-right" theme={theme} richColors />

      {/* Desktop 3-Pane Resizable Workbench vs Mobile Drawer Layout */}
      {isMobileViewport ? (
        <div style={{ height: "100%", width: "100%", display: "flex", flexDirection: "column" }}>
          {inspectorOpen ? rightInspectorEl : centerStage}
          {mobileDrawerOpen && (
            <div
              style={{
                position: "fixed",
                inset: 0,
                zIndex: 50,
                background: "rgba(15, 23, 42, 0.4)",
                display: "flex",
              }}
              onClick={(e) => {
                if (e.target === e.currentTarget) setMobileDrawerOpen(false);
              }}
            >
              <div style={{ width: "min(280px, 84vw)", height: "100%", boxShadow: "var(--shadow-md)" }}>
                {sidebarContent}
              </div>
            </div>
          )}
        </div>
      ) : (
        <Group orientation="horizontal" style={{ height: "100%", width: "100%" }}>
          {!sidebarHidden && !inspectorMaximized && (
            <>
              <Panel id="sidebar" defaultSize={256} minSize={205} maxSize={360}>
                {sidebarContent}
              </Panel>
              <Separator className="cockpit-separator" />
            </>
          )}

          {!inspectorMaximized && (
            <Panel id="center" minSize={380}>
              {centerStage}
            </Panel>
          )}

          {inspectorOpen && (
            <>
              {!inspectorMaximized && <Separator className="cockpit-separator" />}
              <Panel
                id="inspector"
                defaultSize={inspectorMaximized ? "100%" : 460}
                minSize={320}
                maxSize={inspectorMaximized ? "100%" : "68%"}
              >
                {rightInspectorEl}
              </Panel>
            </>
          )}
        </Group>
      )}

      {/* Cmd+K Global Command Palette */}
      <CommandPalette
        open={cmdkOpen}
        onOpenChange={setCmdkOpen}
        hubUrl={hubUrl}
        bots={bots}
        projects={projects}
        sessions={sessions}
        theme={theme}
        inboxCount={inboxBadgeCount}
        onSelectSession={(sid) => navigateAndCloseDrawer({ kind: "session", sessionId: sid })}
        onSelectBot={(bid) => navigateAndCloseDrawer({ kind: "bot", botId: bid, subTab: "chats" })}
        onSelectProject={(pid) => navigateAndCloseDrawer({ kind: "project", projectId: pid })}
        onNavigate={(view) => navigateAndCloseDrawer({ kind: view })}
        onToggleTheme={() => setTheme((t) => (t === "light" ? "dark" : "light"))}
      />

      {/* Creation Modals */}
      <CreateBotDialog
        open={createBotOpen}
        onOpenChange={setCreateBotOpen}
        hubUrl={hubUrl}
        nodes={nodes}
        onCreated={(bot) => {
          void refreshAll();
          setRoute({ kind: "bot", botId: bot.id, subTab: "chats" });
        }}
      />
      <CreateProjectDialog
        open={createProjectOpen}
        onOpenChange={setCreateProjectOpen}
        hubUrl={hubUrl}
        nodes={nodes}
        bots={bots}
        onCreated={(proj) => {
          void refreshAll();
          setRoute({ kind: "project", projectId: proj.id });
        }}
      />
    </div>
  );
}
