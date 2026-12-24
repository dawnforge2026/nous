import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { Group, Panel, Separator } from "react-resizable-panels";
import { Toaster, toast } from "sonner";
import {
  Activity,
  AlertTriangle,
  Archive,
  Bookmark,
  Check,
  ChevronDown,
  ChevronRight,
  FolderGit2,
  GitBranch,
  Globe,
  Inbox,
  Layers,
  LogOut,
  Menu,
  MessageSquare,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Search,
  Server,
  Settings,
  Sun,
  Trash2,
  Wifi,
  X,
} from "lucide-react";
import {
  authenticateHubSession,
  createDebouncedScheduler,
  defaultHubBaseUrl,
  deriveHubDisplayName,
  formatPlatformShort,
  getHubApiToken,
  getSessionDisplayTitle,
  HubApiError,
  hubFetch,
  isCrossOriginHub,
  loadPanelSizePrefs,
  loadPersistedHubUrl,
  loadPersistedThemePreference,
  loadSavedHubs,
  logoutHubSession,
  removeSavedHub,
  resolveEffectiveTheme,
  savePanelSizePrefs,
  savePersistedHubUrl,
  savePersistedThemePreference,
  saveSavedHub,
  setHubApiToken,
  toWsUrl,
  type BotSummary,
  type CronJobRecord,
  type HubFetchInit,
  type InboxPayload,
  type NodeSummary,
  type ObservatoryOverview,
  type ProjectSummary,
  type ResolvedTheme,
  type SavedHubBookmark,
  type SessionSummary,
  type SkillDraftRecord,
  type ThemePreference,
  type WorkstreamRecord,
  type WorkstreamSummary,
} from "./lib/api.js";
import { createRafDeltaBatcher } from "./lib/chat-stream.js";
import {
  classifyHubNetwork,
  formatShortcut,
  inspectorShortcutLabel,
  isInspectorShortcutEvent,
} from "./lib/platform.js";
import {
  getDesktopRuntimeInfo,
  getLocalProfileCredentials,
  isTauriDesktop,
  loadHubCredential,
  saveHubCredential,
  sendNativeNotification,
  setBadgeCount,
  setWindowTheme,
  setWindowTitle,
  subscribeNativeAction,
  subscribeNativeProfileSwitch,
  syncTrayStatus,
  type DesktopRuntimeInfo,
  type LocalProfileSummary,
} from "./lib/tauri-bridge.js";
import { CommandPalette } from "./components/CommandPalette.js";
import { ConfirmProvider, useConfirm } from "./components/ConfirmDialog.js";
import { ConnectHubScreen } from "./components/ConnectHubScreen.js";
import { ConversationStage } from "./components/ConversationStage.js";
import {
  CreateBotDialog,
  CreateProjectDialog,
  CreateWorkstreamDialog,
} from "./components/CreateEntityModals.js";
import { RightInspector, type InspectorTab } from "./components/RightInspector.js";
import { UpdateBanner } from "./components/UpdateBanner.js";
import { BotHubView, type BotHubSubTab } from "./views/BotHubView.js";
import { BrowserTakeoverView } from "./views/BrowserTakeoverView.js";
import { NeedsYouView } from "./views/NeedsYouView.js";
import { NodesView } from "./views/NodesView.js";
import { ObservatoryView } from "./views/ObservatoryView.js";
import { ProjectView } from "./views/ProjectView.js";
import { SettingsView } from "./views/SettingsView.js";
import { WorkstreamView } from "./views/WorkstreamView.js";

type MainRoute =
  | { kind: "inbox" }
  | { kind: "workstream"; workstreamId: string }
  | { kind: "session"; sessionId: string }
  | { kind: "bot"; botId: string; subTab?: BotHubSubTab }
  | { kind: "project"; projectId: string }
  | { kind: "nodes" }
  | { kind: "browser" }
  | { kind: "observatory" }
  | { kind: "settings" };

type ConnectionState = "booting" | "connected" | "auth_required" | "connection_error";

export interface InspectorOpenContext {
  fromRef?: string;
  toRef?: string;
  turnIndex?: number;
  childSessionId?: string;
  nodeId?: string;
  worktreePath?: string;
  diffMode?: "working_tree" | "staged" | "vs_base" | "checkpoint";
}

export function App() {
  return (
    <ConfirmProvider>
      <AppShell />
    </ConfirmProvider>
  );
}

function AppShell() {
  const confirm = useConfirm();

  // Theme preference ("light" | "dark" | "system") + live resolved effective theme
  const [themePref, setThemePref] = useState<ThemePreference>(loadPersistedThemePreference);
  const [resolvedTheme, setResolvedTheme] = useState<ResolvedTheme>(() =>
    resolveEffectiveTheme(loadPersistedThemePreference()),
  );

  // Hub connection & desktop profile state
  const [hubUrl, setHubUrl] = useState<string>(defaultHubBaseUrl);
  const [activeProfile, setActiveProfile] = useState<string>("work");
  const [desktopInfo, setDesktopInfo] = useState<DesktopRuntimeInfo | null>(null);
  const [localProfiles, setLocalProfiles] = useState<LocalProfileSummary[]>([]);
  const [savedHubs, setSavedHubs] = useState<SavedHubBookmark[]>(loadSavedHubs);
  const [isFirstTimeSetup, setIsFirstTimeSetup] = useState(false);

  const [connState, setConnState] = useState<ConnectionState>("booting");
  const [connError, setConnError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);
  const [authEpoch, setAuthEpoch] = useState(0);
  const [httpWarningDismissedFor, setHttpWarningDismissedFor] = useState<string | null>(null);

  // Core domain state
  const [nodes, setNodes] = useState<NodeSummary[]>([]);
  const [bots, setBots] = useState<BotSummary[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [workstreams, setWorkstreams] = useState<WorkstreamSummary[]>([]);
  const [inbox, setInbox] = useState<InboxPayload | null>(null);
  const [overview, setOverview] = useState<ObservatoryOverview | null>(null);
  const [drafts, setDrafts] = useState<SkillDraftRecord[]>([]);
  const [cronJobs, setCronJobs] = useState<CronJobRecord[]>([]);

  // Live streaming deltas (coalesced at 60fps)
  const [liveTextBySession, setLiveTextBySession] = useState<Record<string, string>>({});
  const [liveThinkingBySession, setLiveThinkingBySession] = useState<Record<string, string>>({});
  const [eventTick, setEventTick] = useState(0);
  const [sessionCheckpointTickBySession, setSessionCheckpointTickBySession] = useState<
    Record<string, number>
  >({});
  const [updateCheckTick, setUpdateCheckTick] = useState(0);

  // Navigation, Sidebar trees & Workbench layout
  const [route, setRoute] = useState<MainRoute>({ kind: "inbox" });
  const [lastBotSubTab, setLastBotSubTab] = useState<BotHubSubTab>("chats");
  const [highlightTurnIndex, setHighlightTurnIndex] = useState<number | null>(null);

  const [workstreamsExpanded, setWorkstreamsExpanded] = useState(true);
  const [showArchivedWorkstreams, setShowArchivedWorkstreams] = useState(false);
  const [recentExpanded, setRecentExpanded] = useState(true);
  const [botsExpanded, setBotsExpanded] = useState(true);
  const [projectsExpanded, setProjectsExpanded] = useState(true);
  const [expandedWorkstreamIds, setExpandedWorkstreamIds] = useState<Record<string, boolean>>({});
  const [expandedBotIds, setExpandedBotIds] = useState<Record<string, boolean>>({});
  const [expandedProjectIds, setExpandedProjectIds] = useState<Record<string, boolean>>({});
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");

  const [sidebarHidden, setSidebarHidden] = useState(false);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [hubSwitcherOpen, setHubSwitcherOpen] = useState(false);
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth : 1440,
  );
  const savedPanelSizes = useMemo(() => loadPanelSizePrefs(), []);

  const isMobileViewport = viewportWidth < 900;
  const isNarrowDesktop = !isMobileViewport && viewportWidth < 1160;
  const isMacOverlay = Boolean(desktopInfo?.overlayTitlebar);

  // Right Inspector drawer
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorMaximized, setInspectorMaximized] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("info");
  const [inspectorDiffRange, setInspectorDiffRange] = useState<{
    fromRef?: string;
    toRef?: string;
    turnIndex?: number;
  } | null>(null);
  const [inspectorWorktreePath, setInspectorWorktreePath] = useState<string | null>(null);
  const [inspectorDiffMode, setInspectorDiffMode] = useState<
    "working_tree" | "staged" | "vs_base" | "checkpoint" | undefined
  >(undefined);
  const [inspectorChildSessionId, setInspectorChildSessionId] = useState<string | null>(null);
  const [inspectorTerminalNodeId, setInspectorTerminalNodeId] = useState<string | undefined>(undefined);

  // Modals & Command Palette
  const [cmdkOpen, setCmdkOpen] = useState(false);
  const [createBotOpen, setCreateBotOpen] = useState(false);
  const [createProjectOpen, setCreateProjectOpen] = useState(false);
  const [createWorkstreamOpen, setCreateWorkstreamOpen] = useState(false);
  const [promoteSessionDraft, setPromoteSessionDraft] = useState<SessionSummary | null>(null);

  const hasInitialRoutedRef = useRef(false);
  const connStateRef = useRef(connState);
  connStateRef.current = connState;
  const hubUrlRef = useRef(hubUrl);
  hubUrlRef.current = hubUrl;
  const knowledgeDirtyRef = useRef(false);
  const workstreamDirtyRef = useRef(false);
  const routeRef = useRef(route);
  routeRef.current = route;

  const hasUnsavedDrafts = useCallback(
    () => knowledgeDirtyRef.current || workstreamDirtyRef.current,
    [],
  );

  const handleKnowledgeDirtyChange = useCallback((dirty: boolean) => {
    knowledgeDirtyRef.current = dirty;
  }, []);

  const handleWorkstreamDirtyChange = useCallback((dirty: boolean) => {
    workstreamDirtyRef.current = dirty;
  }, []);

  const confirmLeaveUnsavedDrafts = useCallback(
    async (next?: MainRoute): Promise<boolean> => {
      const cur = routeRef.current;
      const isSameKnowledgeContext =
        next !== undefined &&
        ((cur.kind === "bot" &&
          next.kind === "bot" &&
          cur.botId === next.botId &&
          (next.subTab ?? cur.subTab) === "knowledge") ||
          (cur.kind === "settings" && next.kind === "settings"));
      const isSameWorkstreamContext =
        next !== undefined &&
        cur.kind === "workstream" &&
        next.kind === "workstream" &&
        cur.workstreamId === next.workstreamId;

      const blockedByKnowledge = knowledgeDirtyRef.current && !isSameKnowledgeContext;
      const blockedByWorkstream = workstreamDirtyRef.current && !isSameWorkstreamContext;
      if (!blockedByKnowledge && !blockedByWorkstream) return true;

      const title =
        blockedByKnowledge && blockedByWorkstream
          ? "放弃当前未保存的编辑？"
          : blockedByWorkstream
            ? "放弃未保存的事项契约 / 文档修改？"
            : "放弃未保存的知识库修改？";
      const description = blockedByWorkstream
        ? "当前事项的共享契约或按需文档仍有未提交的编辑，离开页面或切换事项后这些修改将被清空。"
        : "知识库编辑器中仍有未提交的编辑，切换页面或切换 Bot 后这些修改将被清空。";
      const ok = await confirm({
        title,
        description,
        confirmLabel: "放弃并切换",
        cancelLabel: "留在当前页面",
        variant: "danger",
      });
      if (!ok) return false;
      if (blockedByKnowledge) knowledgeDirtyRef.current = false;
      if (blockedByWorkstream) workstreamDirtyRef.current = false;
      return true;
    },
    [confirm],
  );

  const navigateGuarded = useCallback(
    async (next: MainRoute, opts?: { highlightTurnIndex?: number | null }): Promise<boolean> => {
      const ok = await confirmLeaveUnsavedDrafts(next);
      if (!ok) return false;
      if (opts && "highlightTurnIndex" in opts) {
        setHighlightTurnIndex(opts.highlightTurnIndex ?? null);
      } else if (next.kind !== "session") {
        setHighlightTurnIndex(null);
      }
      setRoute(next);
      setMobileDrawerOpen(false);
      return true;
    },
    [confirmLeaveUnsavedDrafts],
  );

  const navigateGuardedRef = useRef(navigateGuarded);
  navigateGuardedRef.current = navigateGuarded;

  // Guard browser tab / desktop window reload or close while unsaved drafts exist
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!hasUnsavedDrafts()) return;
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [hasUnsavedDrafts]);

  // Resolve & apply light/dark/system theme + sync OS window titlebar theme (P1-01, P1-05)
  useEffect(() => {
    const sync = () => {
      const next = resolveEffectiveTheme(themePref);
      setResolvedTheme(next);
      document.documentElement.setAttribute("data-theme", next);
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute("content", next === "dark" ? "#0B0D10" : "#F8FAFC");
    };
    sync();
    savePersistedThemePreference(themePref);
    void setWindowTheme(themePref);

    if (themePref !== "system" || typeof window.matchMedia !== "function") return undefined;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => sync();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [themePref]);

  const toggleLightDarkTheme = useCallback(() => {
    setThemePref((prev) => {
      const effective = resolveEffectiveTheme(prev);
      return effective === "light" ? "dark" : "light";
    });
  }, []);

  // Responsive viewport listener
  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Domain-scoped refresh helpers (P2-5: avoid hammering all 8 endpoints on single-entity mutations)
  const refreshSessions = useCallback(
    async (targetUrl?: string) => {
      const base = (targetUrl ?? hubUrl).replace(/\/$/, "");
      try {
        const res = await hubFetch<{ sessions: SessionSummary[] }>(base, "/api/v1/sessions");
        setSessions(res.sessions);
      } catch {
        // ignore transient refresh failure
      }
    },
    [hubUrl],
  );

  const refreshInbox = useCallback(
    async (targetUrl?: string) => {
      const base = (targetUrl ?? hubUrl).replace(/\/$/, "");
      try {
        const res = await hubFetch<InboxPayload>(base, "/api/v1/inbox");
        setInbox(res);
      } catch {
        // ignore
      }
    },
    [hubUrl],
  );

  const refreshNodes = useCallback(
    async (targetUrl?: string) => {
      const base = (targetUrl ?? hubUrl).replace(/\/$/, "");
      try {
        const res = await hubFetch<{ nodes: NodeSummary[] }>(base, "/api/v1/nodes");
        setNodes(res.nodes);
      } catch {
        // ignore
      }
    },
    [hubUrl],
  );

  const refreshBots = useCallback(
    async (targetUrl?: string) => {
      const base = (targetUrl ?? hubUrl).replace(/\/$/, "");
      try {
        const res = await hubFetch<{ bots: BotSummary[] }>(base, "/api/v1/bots");
        setBots(res.bots);
      } catch {
        // ignore
      }
    },
    [hubUrl],
  );

  const refreshProjects = useCallback(
    async (targetUrl?: string) => {
      const base = (targetUrl ?? hubUrl).replace(/\/$/, "");
      try {
        const res = await hubFetch<{ projects: ProjectSummary[] }>(base, "/api/v1/projects");
        setProjects(res.projects);
      } catch {
        // ignore
      }
    },
    [hubUrl],
  );

  const refreshWorkstreams = useCallback(
    async (targetUrl?: string) => {
      const base = (targetUrl ?? hubUrl).replace(/\/$/, "");
      try {
        const res = await hubFetch<{ workstreams: WorkstreamSummary[] }>(
          base,
          "/api/v1/workstreams?status=all",
        );
        setWorkstreams(res.workstreams ?? []);
      } catch {
        // ignore transient refresh failure or older Hub without workstreams
      }
    },
    [hubUrl],
  );

  const refreshObservatory = useCallback(
    async (targetUrl?: string) => {
      const base = (targetUrl ?? hubUrl).replace(/\/$/, "");
      try {
        const [oRes, dRes, cRes] = await Promise.all([
          hubFetch<ObservatoryOverview>(base, "/api/v1/observatory"),
          hubFetch<{ drafts: SkillDraftRecord[] }>(base, "/api/v1/drafts"),
          hubFetch<{ jobs: CronJobRecord[] }>(base, "/api/v1/cron"),
        ]);
        setOverview(oRes);
        setDrafts(dRes.drafts);
        setCronJobs(cRes.jobs);
      } catch {
        // ignore
      }
    },
    [hubUrl],
  );

  const refreshAll = useCallback(
    async (
      targetUrl?: string,
      opts?: {
        explicitToken?: string | null;
        commitStateOnError?: boolean;
        onSuccessBeforeCommit?: () => void;
      },
    ): Promise<"connected" | "auth_required" | "connection_error"> => {
      const base = (targetUrl ?? hubUrl).replace(/\/$/, "");
      const commitStateOnError = opts?.commitStateOnError ?? true;
      const fetchInit: HubFetchInit | undefined =
        opts && "explicitToken" in opts ? { explicitToken: opts.explicitToken } : undefined;
      try {
        if (connStateRef.current !== "connected") {
          await hubFetch<{ authenticated: boolean }>(base, "/api/v1/auth/status", fetchInit);
        }
        const [nRes, bRes, sRes, pRes, wRes, iRes, oRes, dRes, cRes] = await Promise.all([
          hubFetch<{ nodes: NodeSummary[] }>(base, "/api/v1/nodes", fetchInit),
          hubFetch<{ bots: BotSummary[] }>(base, "/api/v1/bots", fetchInit),
          hubFetch<{ sessions: SessionSummary[] }>(base, "/api/v1/sessions", fetchInit),
          hubFetch<{ projects: ProjectSummary[] }>(base, "/api/v1/projects", fetchInit),
          hubFetch<{ workstreams: WorkstreamSummary[] }>(
            base,
            "/api/v1/workstreams?status=all",
            fetchInit,
          ).catch(() => ({ workstreams: [] as WorkstreamSummary[] })),
          hubFetch<InboxPayload>(base, "/api/v1/inbox", fetchInit),
          hubFetch<ObservatoryOverview>(base, "/api/v1/observatory", fetchInit),
          hubFetch<{ drafts: SkillDraftRecord[] }>(base, "/api/v1/drafts", fetchInit),
          hubFetch<{ jobs: CronJobRecord[] }>(base, "/api/v1/cron", fetchInit),
        ]);

        // Commit token/URL switch atomically ONLY after every target probe succeeds
        opts?.onSuccessBeforeCommit?.();
        setNodes(nRes.nodes);
        setBots(bRes.bots);
        setSessions(sRes.sessions);
        setProjects(pRes.projects);
        setWorkstreams(wRes.workstreams ?? []);
        setInbox(iRes);
        setOverview(oRes);
        setDrafts(dRes.drafts);
        setCronJobs(cRes.jobs);
        setConnState("connected");
        setConnError(null);
        setIsFirstTimeSetup(false);

        if (!hasInitialRoutedRef.current) {
          hasInitialRoutedRef.current = true;
          const activeNonArchived = sRes.sessions.filter((s) => !s.archived && s.status !== "closed");
          if (iRes.pendingApprovals.length + iRes.pendingDrafts.length > 0) {
            setRoute({ kind: "inbox" });
          } else if (activeNonArchived[0]) {
            setRoute({ kind: "session", sessionId: activeNonArchived[0].id });
          } else if (bRes.bots[0]) {
            setRoute({ kind: "bot", botId: bRes.bots[0].id, subTab: "chats" });
          } else {
            setRoute({ kind: "inbox" });
          }
        }
        return "connected";
      } catch (err) {
        if (err instanceof HubApiError && err.status === 401) {
          if (commitStateOnError) {
            setConnState("auth_required");
            setConnError(err.message);
          }
          return "auth_required";
        }
        const detail =
          err instanceof HubApiError
            ? `Hub 返回 HTTP ${err.status}: ${err.message}`
            : err instanceof Error
              ? `${err.message}（目标地址：${base}）`
              : `无法连接到 ${base}`;
        if (commitStateOnError) {
          setConnState("connection_error");
          setConnError(detail);
        }
        return "connection_error";
      }
    },
    [hubUrl],
  );

  // Zero-config Tauri cold-start auto-discovery + OS Keychain auto-auth (P0-04, P1-03)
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
        const existingBookmarks = loadSavedHubs();
        const resolvedUrl = savedCustomUrl || info.hubUrl;
        if (resolvedUrl && resolvedUrl !== hubUrl) {
          setHubUrl(resolvedUrl);
        }

        const firstRun =
          discovered.length === 0 && existingBookmarks.length === 0 && !savedCustomUrl;

        // First probe Hub directly
        const firstStatus = await refreshAll(resolvedUrl);
        if (cancelled || firstStatus === "connected") return;

        if (firstStatus === "connection_error" && firstRun) {
          setIsFirstTimeSetup(true);
          return;
        }

        // If 401: try OS Keychain / Credential Manager FIRST (P0-04), then local credentials.env profile!
        if (firstStatus === "auth_required") {
          const keychainToken = await loadHubCredential(resolvedUrl);
          if (!cancelled && keychainToken) {
            try {
              await authenticateHubSession(resolvedUrl, keychainToken);
              setAuthEpoch((n) => n + 1);
              const afterKeychain = await refreshAll(resolvedUrl);
              if (afterKeychain === "connected") return;
            } catch {
              // Saved credential may be stale; fall through cleanly
            }
          }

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

  // Native Tauri Tray profile switching — isolated token probe + preserve current connection on failure
  useEffect(() => {
    return subscribeNativeProfileSwitch(({ profile, hubUrl: nextHub }) => {
      void (async () => {
        const targetUrl = nextHub.trim().replace(/\/$/, "");
        const wasConnected = connStateRef.current === "connected";
        const isSameHub = targetUrl === hubUrlRef.current.replace(/\/$/, "");
        let candidateToken: string | null = null;
        const creds = await getLocalProfileCredentials(profile);
        const token = creds?.apiToken ?? (await loadHubCredential(targetUrl));
        if (token) {
          try {
            candidateToken = await authenticateHubSession(targetUrl, token, { persistToken: false });
          } catch {
            // proceed with null token so Hub A's token is never sent to Hub B
            candidateToken = null;
          }
        }
        const probeToken = candidateToken ?? (wasConnected && isSameHub ? getHubApiToken() : null);
        const status = await refreshAll(targetUrl, {
          explicitToken: probeToken,
          commitStateOnError: !wasConnected,
          onSuccessBeforeCommit: () => {
            setHubApiToken(probeToken);
            setActiveProfile(profile);
            setHubUrl(targetUrl);
            savePersistedHubUrl(targetUrl);
            setAuthEpoch((n) => n + 1);
          },
        });
        if (status === "connected") {
          toast.success(`已切换到 ${profile} Profile`);
        } else {
          toast.error(`无法切换到 ${profile} Profile（${targetUrl} 不可达或需认证），已保留原连接`);
        }
      })();
    });
  }, [refreshAll]);

  // Derived active context
  const activeSession = useMemo(
    () => (route.kind === "session" ? sessions.find((s) => s.id === route.sessionId) ?? null : null),
    [route, sessions],
  );
  const activeWorkstream = useMemo(
    () =>
      route.kind === "workstream"
        ? workstreams.find((w) => w.id === route.workstreamId) ?? null
        : null,
    [route, workstreams],
  );
  const activeWorkstreams = useMemo(
    () =>
      workstreams
        .filter((w) => w.status === "active")
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [workstreams],
  );
  const archivedWorkstreams = useMemo(
    () =>
      workstreams
        .filter((w) => w.status === "archived")
        .sort((a, b) => (b.archivedAt ?? b.updatedAt) - (a.archivedAt ?? a.updatedAt)),
    [workstreams],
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
  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const inboxBadgeCount = inbox?.totalCount ?? 0;

  // Dynamic OS Window Title synced to active route (P1-01)
  useEffect(() => {
    if (connState !== "connected") {
      void setWindowTitle("连接到 Hub — Nous");
      return;
    }
    let pageTitle = "Nous";
    if (route.kind === "inbox") {
      pageTitle = inboxBadgeCount > 0 ? `待你处理 (${inboxBadgeCount}) — Nous` : "待你处理 — Nous";
    } else if (route.kind === "workstream" && activeWorkstream) {
      pageTitle = `${activeWorkstream.title} — Nous`;
    } else if (route.kind === "session" && activeSession) {
      const botName = botById.get(activeSession.botId)?.name;
      pageTitle = `${getSessionDisplayTitle(activeSession, botName)} — Nous`;
    } else if (route.kind === "bot" && activeBot) {
      pageTitle = `${activeBot.name} — Nous`;
    } else if (route.kind === "project" && activeProject) {
      pageTitle = `${activeProject.name} — Nous`;
    } else if (route.kind === "nodes") {
      pageTitle = "主机与节点 — Nous";
    } else if (route.kind === "browser") {
      pageTitle = "浏览器接管 — Nous";
    } else if (route.kind === "observatory") {
      pageTitle = "运行观测与定时任务 — Nous";
    } else if (route.kind === "settings") {
      pageTitle = "系统设置 — Nous";
    }
    void setWindowTitle(pageTitle);
  }, [
    connState,
    route,
    inboxBadgeCount,
    activeWorkstream,
    activeSession,
    activeBot,
    activeProject,
    botById,
  ]);

  // Sync macOS Dock / Windows Taskbar badge count (P1-05)
  useEffect(() => {
    void setBadgeCount(connState === "connected" && inboxBadgeCount > 0 ? inboxBadgeCount : null);
  }, [connState, inboxBadgeCount]);

  // Create new session helper (guarded so unsaved drafts are never lost or orphaned sessions created)
  const handleCreateSessionForBot = useCallback(
    async (botId: string) => {
      const ok = await confirmLeaveUnsavedDrafts();
      if (!ok) return;
      try {
        const res = await hubFetch<{ session: SessionSummary }>(hubUrl, "/api/v1/sessions", {
          method: "POST",
          body: JSON.stringify({
            botId,
            source: isTauriDesktop() ? "desktop" : "web",
          }),
        });
        setHighlightTurnIndex(null);
        setRoute({ kind: "session", sessionId: res.session.id });
        setMobileDrawerOpen(false);
        await refreshSessions();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "创建会话失败");
      }
    },
    [confirmLeaveUnsavedDrafts, hubUrl, refreshSessions],
  );

  // Smart Inspector toggle: choose useful default tab based on active view (P1-06)
  const toggleInspectorSmart = useCallback(() => {
    setInspectorOpen((prev) => {
      if (prev) {
        setInspectorMaximized(false);
        return false;
      }
      if (route.kind === "project") {
        setInspectorTab("diff");
        setInspectorDiffMode("working_tree");
        setInspectorWorktreePath(activeProject?.repoPath ?? null);
      } else if (route.kind === "session") {
        if (activeSession?.worktreePath) {
          setInspectorTab("diff");
        } else {
          setInspectorTab("info");
        }
      } else {
        setInspectorTab("info");
      }
      return true;
    });
  }, [route.kind, activeProject, activeSession]);

  // Native menu bar action handler (`nous:native-action`, P1-03)
  useEffect(() => {
    return subscribeNativeAction((action) => {
      if (action === "open-command-palette") {
        setCmdkOpen((v) => !v);
      } else if (action === "open-settings") {
        void navigateGuarded({ kind: "settings" });
      } else if (action === "toggle-sidebar") {
        if (isMobileViewport) {
          setMobileDrawerOpen((v) => !v);
        } else {
          setSidebarHidden((v) => !v);
        }
      } else if (action === "toggle-inspector") {
        toggleInspectorSmart();
      } else if (action === "new-session") {
        const targetBotId = activeBot?.id ?? bots[0]?.id;
        if (targetBotId) {
          void handleCreateSessionForBot(targetBotId);
        } else {
          setCreateBotOpen(true);
        }
      } else if (action === "reload-data") {
        void refreshAll().then((st) => {
          if (st === "connected") toast.success("已同步最新数据");
        });
      }
    });
  }, [
    isMobileViewport,
    toggleInspectorSmart,
    activeBot,
    bots,
    handleCreateSessionForBot,
    navigateGuarded,
    refreshAll,
  ]);

  // Global Platform Keyboard Shortcuts (P1-02):
  // Cmd/Ctrl+K (Palette), Cmd/Ctrl+B (Sidebar), Cmd+. (Mac) / Ctrl+\ or Ctrl+Shift+I (Win/Linux) (Inspector),
  // Cmd/Ctrl+, (Settings), Cmd/Ctrl+N (New Session), Cmd/Ctrl+R (Desktop soft sync), Escape (close overlay Inspector)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && isNarrowDesktop && inspectorOpen) {
        e.preventDefault();
        setInspectorOpen(false);
        setInspectorMaximized(false);
        return;
      }

      if (isInspectorShortcutEvent(e)) {
        e.preventDefault();
        toggleInspectorSmart();
        return;
      }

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
      } else if (e.key === ",") {
        e.preventDefault();
        void navigateGuarded({ kind: "settings" });
      } else if (key === "n" && !e.shiftKey) {
        const tag = (document.activeElement?.tagName ?? "").toLowerCase();
        if (tag === "input" || tag === "textarea") return;
        e.preventDefault();
        const targetBotId = activeBot?.id ?? bots[0]?.id;
        if (targetBotId) {
          void handleCreateSessionForBot(targetBotId);
        } else {
          setCreateBotOpen(true);
        }
      } else if (isTauriDesktop() && key === "r") {
        e.preventDefault();
        void refreshAll().then((st) => {
          if (st === "connected") toast.success("已同步最新数据");
        });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    refreshAll,
    isMobileViewport,
    isNarrowDesktop,
    inspectorOpen,
    toggleInspectorSmart,
    activeBot,
    bots,
    handleCreateSessionForBot,
    navigateGuarded,
  ]);

  // Live Hub /ws/ui subscription with 60fps rAF delta coalescing & domain-scoped durable refresh (P2-5)
  useEffect(() => {
    if (connState !== "connected") return;
    let closed = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;

    const pendingScopes = new Set<"sessions" | "workstreams" | "inbox" | "nodes" | "observatory" | "all">();
    const durableRefresh = createDebouncedScheduler(() => {
      if (closed) return;
      setEventTick((t) => t + 1);
      const scopes = new Set(pendingScopes);
      pendingScopes.clear();

      if (scopes.has("all")) {
        void refreshAll();
        return;
      }
      if (scopes.has("sessions")) void refreshSessions();
      if (scopes.has("workstreams")) void refreshWorkstreams();
      if (scopes.has("inbox")) void refreshInbox();
      if (scopes.has("nodes")) void refreshNodes();
      if (scopes.has("observatory")) void refreshObservatory();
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
              payload?: { state?: string; toolName?: string; summary?: string };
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
              const summary = parsed.event.payload?.summary || parsed.event.payload?.toolName || "高危操作";
              toast.warning("有新的 L2 操作等待你的审批", {
                description: String(summary).slice(0, 90),
                action: {
                  label: "立即查看",
                  onClick: () =>
                    void navigateGuardedRef.current(
                      sid ? { kind: "session", sessionId: sid } : { kind: "inbox" },
                    ),
                },
              });
              // Native OS notification when running in desktop or backgrounded tab (P1-05)
              if (isTauriDesktop() || document.hidden) {
                void sendNativeNotification("Nous · 待你审批 (L2)", String(summary).slice(0, 120));
              }
              pendingScopes.add("inbox");
              pendingScopes.add("sessions");
            } else if (kind === "approval_res") {
              pendingScopes.add("inbox");
              pendingScopes.add("sessions");
            } else if (kind === "assistant_final" || kind === "error" || isTerminalCancel) {
              pendingScopes.add("sessions");
              pendingScopes.add("workstreams");
              pendingScopes.add("inbox");
              pendingScopes.add("observatory");
            } else if (kind === "tool_call" || kind === "tool_result" || kind === "checkpoint" || kind === "user_msg" || kind === "steer" || kind === "rollback" || kind === "child_report") {
              if (sid && (kind === "checkpoint" || kind === "rollback")) {
                setSessionCheckpointTickBySession((prev) => ({
                  ...prev,
                  [sid]: (prev[sid] ?? 0) + 1,
                }));
              }
              pendingScopes.add("sessions");
            } else {
              pendingScopes.add("sessions");
              pendingScopes.add("inbox");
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
  }, [
    hubUrl,
    connState,
    authEpoch,
    refreshAll,
    refreshSessions,
    refreshWorkstreams,
    refreshInbox,
    refreshNodes,
    refreshObservatory,
  ]);

  // Sync Tauri tray lamp
  const onlineNodes = nodes.filter((n) => n.status === "online").length;
  useEffect(() => {
    const status = !wsConnected ? "offline" : onlineNodes > 0 ? "online" : "degraded";
    const tooltip = `Nous (${activeProfile}) · ${wsConnected ? "Hub 在线" : "重连中"} · ${onlineNodes}/${nodes.length} 节点在线`;
    void syncTrayStatus(status, tooltip);
  }, [wsConnected, onlineNodes, nodes.length, activeProfile]);

  // Auth & Hub Switcher handlers
  async function handleSubmitAuth(
    targetUrl: string,
    token: string,
    opts: { rememberCredential: boolean; label?: string },
  ) {
    setConnecting(true);
    setConnError(null);
    try {
      await authenticateHubSession(targetUrl, token);
      const status = await refreshAll(targetUrl);
      if (status === "connected") {
        savePersistedHubUrl(targetUrl);
        setHubUrl(targetUrl);
        setAuthEpoch((n) => n + 1);
        const updated = saveSavedHub({
          name: opts.label || deriveHubDisplayName(targetUrl),
          hubUrl: targetUrl,
        });
        setSavedHubs(updated);
        if (isTauriDesktop() && opts.rememberCredential) {
          const credRes = await saveHubCredential(targetUrl, token);
          if (!credRes.ok) {
            toast.error(
              `已连接 Hub，但保存凭据到系统钥匙串失败：${credRes.error ?? "请检查系统凭据权限或解锁钥匙串"}`,
            );
          }
        }
      }
    } catch (err) {
      setConnError(err instanceof Error ? err.message : "认证失败");
    } finally {
      setConnecting(false);
    }
  }

  async function handleRetryConnection(targetUrl: string, opts?: { label?: string }) {
    setConnecting(true);
    setConnError(null);
    setIsFirstTimeSetup(false);
    try {
      // Also check OS keychain before probing if desktop
      let candidateToken: string | null = null;
      if (isTauriDesktop()) {
        const savedToken = await loadHubCredential(targetUrl);
        if (savedToken) {
          try {
            candidateToken = await authenticateHubSession(targetUrl, savedToken, {
              persistToken: false,
            });
          } catch {
            // fall through with null token
            candidateToken = null;
          }
        }
      }
      const status = await refreshAll(targetUrl, {
        explicitToken: candidateToken,
        commitStateOnError: true,
        onSuccessBeforeCommit: () => {
          setHubApiToken(candidateToken);
          savePersistedHubUrl(targetUrl);
          setHubUrl(targetUrl);
          setAuthEpoch((n) => n + 1);
        },
      });
      if (status === "connected") {
        const updated = saveSavedHub({
          name: opts?.label || deriveHubDisplayName(targetUrl),
          hubUrl: targetUrl,
        });
        setSavedHubs(updated);
      }
    } finally {
      setConnecting(false);
    }
  }

  async function handleConnectLocalProfile(profileSummary: LocalProfileSummary) {
    const targetUrl = profileSummary.hubUrl.trim().replace(/\/$/, "");
    const wasConnected = connStateRef.current === "connected";
    const isSameHub = targetUrl === hubUrlRef.current.replace(/\/$/, "");
    setConnecting(true);
    if (!wasConnected) setConnError(null);
    try {
      let candidateToken: string | null = null;
      const creds = await getLocalProfileCredentials(profileSummary.profile);
      const rawToken = creds?.apiToken ?? (await loadHubCredential(targetUrl));
      if (rawToken) {
        candidateToken = await authenticateHubSession(targetUrl, rawToken, {
          persistToken: false,
        });
      }
      const probeToken = candidateToken ?? (wasConnected && isSameHub ? getHubApiToken() : null);
      const status = await refreshAll(targetUrl, {
        explicitToken: probeToken,
        commitStateOnError: !wasConnected,
        onSuccessBeforeCommit: () => {
          setHubApiToken(probeToken);
          setActiveProfile(profileSummary.profile);
          savePersistedHubUrl(targetUrl);
          setHubUrl(targetUrl);
          setAuthEpoch((n) => n + 1);
        },
      });
      if (status === "connected") {
        setHubSwitcherOpen(false);
        toast.success(`已切换到本机 ${profileSummary.profile} Profile`);
      } else {
        toast.error(
          wasConnected
            ? `切换 ${profileSummary.profile} 失败，已保留原 Hub 连接`
            : `切换 ${profileSummary.profile} 失败，请检查该 Profile 的 Hub 状态`,
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "连接本机 Profile 失败";
      if (!wasConnected) {
        setConnError(msg);
      }
      toast.error(wasConnected ? `${msg}，已保留原 Hub 连接` : msg);
    } finally {
      setConnecting(false);
    }
  }

  async function handleConnectSavedHub(bookmark: SavedHubBookmark) {
    const targetUrl = bookmark.hubUrl.trim().replace(/\/$/, "");
    const wasConnected = connStateRef.current === "connected";
    const isSameHub = targetUrl === hubUrlRef.current.replace(/\/$/, "");
    setConnecting(true);
    if (!wasConnected) setConnError(null);
    setHubSwitcherOpen(false);
    try {
      let candidateToken: string | null = null;
      if (isTauriDesktop()) {
        const savedToken = await loadHubCredential(targetUrl);
        if (savedToken) {
          try {
            candidateToken = await authenticateHubSession(targetUrl, savedToken, {
              persistToken: false,
            });
          } catch {
            // token may have rotated — never fall back to the active Hub's token
            candidateToken = null;
          }
        }
      }
      const probeToken = candidateToken ?? (wasConnected && isSameHub ? getHubApiToken() : null);

      // Probe connectivity & auth with target's own explicitToken BEFORE touching active token/URL/state
      try {
        await hubFetch<{ authenticated: boolean }>(targetUrl, "/api/v1/auth/status", {
          explicitToken: probeToken,
        });
      } catch (err) {
        if (err instanceof HubApiError && err.status === 401) {
          const msg = `${bookmark.name} 需要重新认证，请先断开连接或输入新的 API Token`;
          if (!wasConnected) {
            setConnState("auth_required");
            setConnError(err.message || msg);
          }
          toast.error(msg);
          return;
        }
        const detail =
          err instanceof HubApiError
            ? `Hub 返回 HTTP ${err.status}: ${err.message}`
            : err instanceof Error
              ? err.message
              : `无法访问 ${targetUrl}`;
        if (!wasConnected) {
          setConnState("connection_error");
          setConnError(`${detail}（目标地址：${targetUrl}）`);
        }
        toast.error(`无法连接到 ${bookmark.name}：${detail}`);
        return;
      }

      const status = await refreshAll(targetUrl, {
        explicitToken: probeToken,
        commitStateOnError: !wasConnected,
        onSuccessBeforeCommit: () => {
          setHubApiToken(probeToken);
          savePersistedHubUrl(targetUrl);
          setHubUrl(targetUrl);
          setAuthEpoch((n) => n + 1);
        },
      });
      if (status === "connected") {
        setSavedHubs(saveSavedHub({ ...bookmark, hubUrl: targetUrl, lastConnectedAt: Date.now() }));
        if (bookmark.profile) setActiveProfile(bookmark.profile);
        toast.success(`已切换到 ${bookmark.name}`);
      } else {
        toast.error(
          wasConnected
            ? `切换到 ${bookmark.name} 失败，已保留原 Hub 连接`
            : `切换到 ${bookmark.name} 失败，请检查目标 Hub 状态`,
        );
      }
    } finally {
      setConnecting(false);
    }
  }

  async function handleDisconnect() {
    setHubSwitcherOpen(false);
    const ok = await confirmLeaveUnsavedDrafts();
    if (!ok) return;
    await logoutHubSession(hubUrl);
    setConnState("auth_required");
    setConnError("已主动断开连接，可切换 Hub 地址或重新登录。");
  }

  // Sidebar Session quick-action mutations (P0-10)
  async function handleTogglePinSession(sess: SessionSummary) {
    try {
      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(sess.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ pinned: !sess.pinned }),
      });
      await refreshSessions();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "更新置顶状态失败");
    }
  }

  async function handleArchiveSession(sess: SessionSummary) {
    try {
      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(sess.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ archived: !sess.archived }),
      });
      toast.success(sess.archived ? "已取消归档" : "已归档会话");
      if (!sess.archived && route.kind === "session" && route.sessionId === sess.id) {
        void navigateGuarded({ kind: "inbox" });
      }
      await refreshSessions();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "归档会话失败");
    }
  }

  async function handleCommitRenameSession(sess: SessionSummary) {
    const nextTitle = renameDraft.trim();
    setRenamingSessionId(null);
    if (!nextTitle || nextTitle === (sess.title ?? "")) return;
    try {
      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(sess.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ title: nextTitle }),
      });
      await refreshSessions();
      toast.success("已重命名会话");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "重命名失败");
    }
  }

  async function handleDeleteSession(sess: SessionSummary) {
    const botName = botById.get(sess.botId)?.name;
    const title = getSessionDisplayTitle(sess, botName);
    const ok = await confirm({
      title: `永久删除会话「${title}」？`,
      description: "删除后将清除该会话及其历史消息记录，操作不可恢复。",
      confirmLabel: "永久删除",
      variant: "danger",
    });
    if (!ok) return;
    try {
      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(sess.id)}`, {
        method: "DELETE",
      });
      toast.success("已删除会话");
      if (route.kind === "session" && route.sessionId === sess.id) {
        void navigateGuarded({ kind: "inbox" });
      }
      await refreshSessions();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "删除会话失败");
    }
  }

  function openInspector(tab: InspectorTab, ctx?: InspectorOpenContext) {
    setInspectorTab(tab);
    if (ctx?.fromRef || ctx?.toRef) {
      setInspectorDiffRange({ fromRef: ctx.fromRef, toRef: ctx.toRef, turnIndex: ctx.turnIndex });
    }
    if (ctx?.worktreePath !== undefined) {
      setInspectorWorktreePath(ctx.worktreePath);
    }
    if (ctx?.diffMode !== undefined) {
      setInspectorDiffMode(ctx.diffMode);
    }
    if (ctx?.childSessionId) {
      setInspectorChildSessionId(ctx.childSessionId);
    }
    if (ctx?.nodeId) {
      setInspectorTerminalNodeId(ctx.nodeId);
    }
    setInspectorOpen(true);
  }

  // Recent & active non-archived sessions sorted with pinned first
  const visibleSessions = useMemo(
    () =>
      sessions
        .filter((s) => !s.archived && s.status !== "closed")
        .sort(
          (a, b) =>
            Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt - a.updatedAt,
        ),
    [sessions],
  );

  // Booting splash
  if (connState === "booting") {
    return (
      <div
        data-tauri-drag-region={isMacOverlay ? "" : undefined}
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

  // Clean Connect / Auth Onboarding Screen
  if (connState === "auth_required" || connState === "connection_error") {
    return (
      <>
        <Toaster position="bottom-right" theme={resolvedTheme} richColors />
        <ConnectHubScreen
          hubUrl={hubUrl}
          mode={connState}
          errorDetail={connError}
          connecting={connecting}
          theme={resolvedTheme}
          isDesktop={isTauriDesktop()}
          isFirstTimeSetup={isFirstTimeSetup}
          localProfiles={localProfiles}
          savedHubs={savedHubs}
          onToggleTheme={toggleLightDarkTheme}
          onChangeHubUrl={(u) => {
            savePersistedHubUrl(u);
            setHubUrl(u);
          }}
          onSubmitAuth={handleSubmitAuth}
          onRetryConnection={handleRetryConnection}
          onConnectLocalProfile={handleConnectLocalProfile}
          onConnectSavedHub={handleConnectSavedHub}
          onRemoveSavedHub={(id) => setSavedHubs(removeSavedHub(id))}
        />
      </>
    );
  }

  const navigateAndCloseDrawer = (next: MainRoute) => {
    void navigateGuarded(next);
  };

  const renderSessionRow = (sess: SessionSummary, opts?: { showBotBadge?: boolean; indent?: number }) => {
    const active = route.kind === "session" && route.sessionId === sess.id;
    const botName = botById.get(sess.botId)?.name;
    const title = getSessionDisplayTitle(sess, botName);
    const isRenaming = renamingSessionId === sess.id;
    const dotClass =
      sess.status === "awaiting_approval"
        ? "warn"
        : sess.status === "running"
          ? "running"
          : sess.status === "failed" || sess.status === "error"
            ? "danger"
            : "offline";

    return (
      <div
        key={sess.id}
        className="sidebar-session-row"
        data-active={active}
        style={{ paddingLeft: opts?.indent ?? 0 }}
      >
        {isRenaming ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleCommitRenameSession(sess);
            }}
            style={{ flex: 1, padding: "2px 4px", display: "flex", gap: 4 }}
          >
            <input
              autoFocus
              className="ui-input"
              style={{ height: 24, padding: "2px 6px", fontSize: 12 }}
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              onBlur={() => void handleCommitRenameSession(sess)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.stopPropagation();
                  setRenamingSessionId(null);
                }
              }}
            />
          </form>
        ) : (
          <>
            <button
              type="button"
              onClick={() => navigateAndCloseDrawer({ kind: "session", sessionId: sess.id })}
              style={{
                flex: 1,
                minWidth: 0,
                border: "none",
                background: "transparent",
                padding: "5px 6px 5px 8px",
                color: active ? "var(--accent-primary)" : "var(--text-secondary)",
                fontWeight: active ? 600 : 450,
                display: "flex",
                alignItems: "center",
                gap: 6,
                fontSize: 12,
                cursor: "pointer",
                textAlign: "left",
              }}
              title={title}
            >
              {sess.pinned ? (
                <Pin size={11} style={{ flexShrink: 0, color: "var(--accent-primary)" }} />
              ) : sess.status === "running" || sess.status === "awaiting_approval" ? (
                <span className={`status-dot ${dotClass}`} />
              ) : (
                <MessageSquare size={11} style={{ flexShrink: 0, opacity: 0.7 }} />
              )}
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1 }}>
                {title}
              </span>
              {opts?.showBotBadge && botName && (
                <span style={{ fontSize: 10.5, color: "var(--text-faint)", flexShrink: 0 }}>
                  {botName}
                </span>
              )}
            </button>

            <div className="sidebar-row-actions">
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                style={{ height: 20, width: 20, padding: 0 }}
                title="重命名"
                aria-label="重命名会话"
                onClick={(e) => {
                  e.stopPropagation();
                  setRenamingSessionId(sess.id);
                  setRenameDraft(sess.title || sess.firstUserPreview || "");
                }}
              >
                <Pencil size={11} />
              </button>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                style={{ height: 20, width: 20, padding: 0 }}
                title={sess.pinned ? "取消置顶" : "置顶"}
                aria-label={sess.pinned ? "取消置顶" : "置顶会话"}
                onClick={(e) => {
                  e.stopPropagation();
                  void handleTogglePinSession(sess);
                }}
              >
                {sess.pinned ? <PinOff size={11} /> : <Pin size={11} />}
              </button>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                style={{ height: 20, width: 20, padding: 0 }}
                title="归档"
                aria-label="归档会话"
                onClick={(e) => {
                  e.stopPropagation();
                  void handleArchiveSession(sess);
                }}
              >
                <Archive size={11} />
              </button>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                style={{ height: 20, width: 20, padding: 0, color: "var(--status-danger)" }}
                title="删除"
                aria-label="删除会话"
                onClick={(e) => {
                  e.stopPropagation();
                  void handleDeleteSession(sess);
                }}
              >
                <Trash2 size={11} />
              </button>
            </div>
          </>
        )}
      </div>
    );
  };

  const hubNetworkKind = classifyHubNetwork(hubUrl);
  const showPublicHttpWarning =
    hubNetworkKind === "public_http" && httpWarningDismissedFor !== hubUrl;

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
      {/* Top 48px Brand + Multi-Hub Switcher Popover + Theme/Collapse controls (P1-01, P1-03) */}
      <div
        className="nous-topbar"
        data-tauri-drag-region={isMacOverlay ? "" : undefined}
        style={{
          paddingLeft: isMacOverlay ? 74 : 10,
          paddingRight: 8,
          gap: 4,
        }}
      >
        <Popover.Root open={hubSwitcherOpen} onOpenChange={setHubSwitcherOpen}>
          <Popover.Trigger asChild>
            <button
              type="button"
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                minWidth: 0,
                border: "none",
                background: "transparent",
                padding: "3px 4px",
                borderRadius: 7,
                cursor: "pointer",
                color: "var(--text-primary)",
              }}
              title={`当前 Hub：${hubUrl}（点击切换环境）`}
            >
              <div
                style={{
                  width: 22,
                  height: 22,
                  borderRadius: 6,
                  background: "var(--accent-btn-bg)",
                  color: "var(--accent-btn-fg)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  fontWeight: 700,
                  fontSize: 12,
                  flexShrink: 0,
                }}
              >
                N
              </div>
              <span style={{ fontWeight: 700, fontSize: 14, letterSpacing: "-0.02em", flexShrink: 0 }}>
                Nous
              </span>
              <span
                className="ui-badge mono"
                style={{
                  fontSize: 10.5,
                  flexShrink: 0,
                  maxWidth: 76,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                {activeProfile}
              </span>
              <ChevronDown size={12} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
            </button>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content
              className="radix-menu"
              sideOffset={6}
              align="start"
              style={{ width: 272, padding: 8, display: "flex", flexDirection: "column", gap: 8 }}
            >
              <div style={{ padding: "4px 6px", borderBottom: "1px solid var(--border-hairline)" }}>
                <div style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-secondary)", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                  <span>当前连接的 Hub</span>
                  {hubNetworkKind === "private_lan" && (
                    <span className="ui-badge" style={{ fontSize: 10 }}>
                      <Wifi size={10} style={{ color: "var(--accent-teal)" }} /> 局域网直连
                    </span>
                  )}
                </div>
                <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 2, wordBreak: "break-all" }}>
                  {hubUrl}
                </div>
              </div>

              {isTauriDesktop() && localProfiles.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                  <div style={{ fontSize: 10.5, fontWeight: 600, color: "var(--text-muted)", padding: "0 6px" }}>
                    本机 Profile
                  </div>
                  {localProfiles.map((prof) => {
                    const isCurrent = prof.profile === activeProfile && prof.hubUrl === hubUrl;
                    return (
                      <button
                        key={prof.profile}
                        type="button"
                        className="radix-menu-item"
                        style={{ border: "none", background: isCurrent ? "var(--bg-active)" : "transparent", width: "100%", textAlign: "left" }}
                        onClick={() => void handleConnectLocalProfile(prof)}
                      >
                        <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          <strong>{prof.profile}</strong>{" "}
                          <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                            {prof.hubUrl}
                          </span>
                        </span>
                        {isCurrent && <Check size={12} color="var(--accent-primary)" />}
                      </button>
                    );
                  })}
                </div>
              )}

              {savedHubs.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                  <div style={{ fontSize: 10.5, fontWeight: 600, color: "var(--text-muted)", padding: "0 6px" }}>
                    已保存 Hub 环境
                  </div>
                  {savedHubs.map((bm) => {
                    const isCurrent = bm.hubUrl === hubUrl;
                    return (
                      <button
                        key={bm.id}
                        type="button"
                        className="radix-menu-item"
                        style={{ border: "none", background: isCurrent ? "var(--bg-active)" : "transparent", width: "100%", textAlign: "left" }}
                        onClick={() => void handleConnectSavedHub(bm)}
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                          <Bookmark size={11} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {bm.name}
                          </span>
                        </span>
                        {isCurrent && <Check size={12} color="var(--accent-primary)" />}
                      </button>
                    );
                  })}
                </div>
              )}

              <div style={{ borderTop: "1px solid var(--border-hairline)", paddingTop: 6, display: "flex", flexDirection: "column", gap: 2 }}>
                <button
                  type="button"
                  className="radix-menu-item"
                  style={{ border: "none", background: "transparent", width: "100%" }}
                  onClick={() => {
                    setHubSwitcherOpen(false);
                    navigateAndCloseDrawer({ kind: "settings" });
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <Settings size={12} /> 管理 Hub 环境与设置
                  </span>
                </button>
                <button
                  type="button"
                  className="radix-menu-item"
                  style={{ border: "none", background: "transparent", width: "100%", color: "var(--status-danger)" }}
                  onClick={() => void handleDisconnect()}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <LogOut size={12} /> 断开连接 / 切换账号
                  </span>
                </button>
              </div>
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>

        <div style={{ display: "flex", alignItems: "center", gap: 2 }}>
          {/* Hide duplicate theme button inside mobile drawer (already in mobile top header, P2-4) */}
          {!isMobileViewport && (
            <>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                onClick={toggleLightDarkTheme}
                title="切换浅色 / 深色主题"
              >
                {resolvedTheme === "light" ? <Moon size={14} /> : <Sun size={14} />}
              </button>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                onClick={() => setSidebarHidden(true)}
                title={`折叠侧边栏 (${formatShortcut("B")})`}
                aria-label="折叠侧边栏"
              >
                <PanelLeftClose size={14} />
              </button>
            </>
          )}
          {isMobileViewport && (
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              onClick={() => setMobileDrawerOpen(false)}
              aria-label="关闭菜单"
            >
              <X size={15} />
            </button>
          )}
        </div>
      </div>

      {/* Platform-Aware Search Trigger (hide shortcut badge on mobile, P1-02, P2-4) */}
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
          {!isMobileViewport && (
            <kbd className="mono" style={{ fontSize: 10.5, opacity: 0.75 }}>
              {formatShortcut("K")}
            </kbd>
          )}
        </button>
      </div>

      {/* Scrollable Navigation Tree */}
      <div style={{ flex: 1, overflowY: "auto", padding: "4px 8px 10px", display: "flex", flexDirection: "column", gap: 12 }}>
        {/* Needs You Unified Inbox */}
        <button
          id="nav-inbox"
          type="button"
          className="sidebar-nav-item"
          data-active={route.kind === "inbox"}
          style={{ padding: "7px 10px" }}
          onClick={() => navigateAndCloseDrawer({ kind: "inbox" })}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <Inbox size={15} />
            <span>待你处理</span>
          </span>
          {inboxBadgeCount > 0 && <span className="ui-badge ui-badge-danger">{inboxBadgeCount}</span>}
        </button>

        {/* 工作流 / 事项 (WORKSTREAMS) Section — active by default + lightweight archived toggle */}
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
              onClick={() => setWorkstreamsExpanded((v) => !v)}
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
              {workstreamsExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <span>工作流 / 事项 ({activeWorkstreams.length})</span>
            </button>
            <button
              id="sidebar-create-workstream-btn"
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              style={{ height: 20, padding: "0 4px" }}
              onClick={() => {
                setPromoteSessionDraft(null);
                setCreateWorkstreamOpen(true);
              }}
              title="新建工作流 / 事项"
              aria-label="新建工作流 / 事项"
            >
              <Plus size={12} />
            </button>
          </div>

          {workstreamsExpanded && (
            <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              {activeWorkstreams.map((ws) => {
                const wsSess = visibleSessions.filter((s) => s.workstreamId === ws.id);
                const isWsActive = route.kind === "workstream" && route.workstreamId === ws.id;
                const isActiveSessionWs = route.kind === "session" && activeSession?.workstreamId === ws.id;
                const isExpanded = expandedWorkstreamIds[ws.id] ?? isActiveSessionWs;
                const sessionCount = wsSess.length || ws.activeSessionCount;

                return (
                  <div key={ws.id}>
                    <div
                      className="sidebar-session-row"
                      data-active={isWsActive}
                      style={{ alignItems: "center" }}
                    >
                      {wsSess.length > 0 ? (
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedWorkstreamIds((prev) => ({ ...prev, [ws.id]: !isExpanded }))
                          }
                          aria-label={isExpanded ? `收起 ${ws.title} 阶段会话` : `展开 ${ws.title} 阶段会话`}
                          style={{
                            border: "none",
                            background: "transparent",
                            padding: "6px 2px 6px 5px",
                            cursor: "pointer",
                            color: "var(--text-faint)",
                            display: "inline-flex",
                            flexShrink: 0,
                          }}
                        >
                          {isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                        </button>
                      ) : (
                        <span style={{ width: 14, flexShrink: 0 }} />
                      )}
                      <button
                        type="button"
                        onClick={() => navigateAndCloseDrawer({ kind: "workstream", workstreamId: ws.id })}
                        title={ws.title}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          border: "none",
                          background: "transparent",
                          padding: "6px 8px 6px 3px",
                          color: isWsActive || isActiveSessionWs ? "var(--accent-primary)" : "var(--text-primary)",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 6,
                          fontSize: 13,
                          fontWeight: isWsActive ? 600 : isActiveSessionWs ? 550 : 450,
                          cursor: "pointer",
                          textAlign: "left",
                        }}
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                          <Layers
                            size={13}
                            color={isWsActive || isActiveSessionWs ? "var(--accent-primary)" : "var(--text-muted)"}
                            style={{ flexShrink: 0 }}
                          />
                          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {ws.title}
                          </span>
                        </span>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                          {sessionCount > 0 && (
                            <span className="ui-badge" style={{ padding: "0 5px", fontSize: 10.5 }}>
                              {sessionCount}
                            </span>
                          )}
                        </span>
                      </button>
                    </div>

                    {isExpanded && wsSess.length > 0 && (
                      <div style={{ paddingLeft: 18, display: "flex", flexDirection: "column", gap: 1, marginTop: 1 }}>
                        {wsSess.slice(0, 8).map((ss) => {
                          const active = route.kind === "session" && route.sessionId === ss.id;
                          const dotClass =
                            ss.status === "awaiting_approval"
                              ? "warn"
                              : ss.status === "running"
                                ? "running"
                                : ss.status === "failed" || ss.status === "error"
                                  ? "danger"
                                  : "offline";
                          const botName = botById.get(ss.botId)?.name;
                          return (
                            <button
                              key={ss.id}
                              type="button"
                              className="sidebar-nav-item"
                              data-active={active}
                              style={{ padding: "5px 8px", fontSize: 12, justifyContent: "space-between", gap: 6 }}
                              onClick={() => navigateAndCloseDrawer({ kind: "session", sessionId: ss.id })}
                              title={getSessionDisplayTitle(ss, botName)}
                            >
                              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                                <span className={`status-dot ${dotClass}`} style={{ flexShrink: 0 }} />
                                {ss.stageTag && (
                                  <span
                                    className="ui-badge"
                                    style={{ padding: "0 4px", fontSize: 10, flexShrink: 0 }}
                                  >
                                    {ss.stageTag}
                                  </span>
                                )}
                                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                  {getSessionDisplayTitle(ss, botName)}
                                </span>
                              </span>
                            </button>
                          );
                        })}
                        {wsSess.length > 8 && (
                          <button
                            type="button"
                            className="ui-btn ui-btn-ghost ui-btn-xs"
                            style={{ justifyContent: "flex-start", fontSize: 11, color: "var(--text-muted)" }}
                            onClick={() => navigateAndCloseDrawer({ kind: "workstream", workstreamId: ws.id })}
                          >
                            查看全部 {wsSess.length} 个阶段会话…
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}

              {activeWorkstreams.length === 0 && (
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  style={{ justifyContent: "flex-start" }}
                  onClick={() => {
                    setPromoteSessionDraft(null);
                    setCreateWorkstreamOpen(true);
                  }}
                >
                  <Plus size={12} /> 新建第一个事项
                </button>
              )}

              {archivedWorkstreams.length > 0 && (
                <div style={{ marginTop: 2 }}>
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    style={{
                      width: "100%",
                      justifyContent: "space-between",
                      fontSize: 11,
                      color: "var(--text-muted)",
                      padding: "0 8px",
                    }}
                    onClick={() => setShowArchivedWorkstreams((v) => !v)}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                      <Archive size={11} />
                      <span>已归档 ({archivedWorkstreams.length})</span>
                    </span>
                    {showArchivedWorkstreams ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                  </button>
                  {showArchivedWorkstreams && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 1, marginTop: 2, paddingLeft: 6 }}>
                      {archivedWorkstreams.map((ws) => {
                        const isWsActive = route.kind === "workstream" && route.workstreamId === ws.id;
                        return (
                          <button
                            key={ws.id}
                            type="button"
                            className="sidebar-nav-item"
                            data-active={isWsActive}
                            style={{ padding: "5px 8px", fontSize: 12, opacity: isWsActive ? 1 : 0.72 }}
                            onClick={() => navigateAndCloseDrawer({ kind: "workstream", workstreamId: ws.id })}
                            title={ws.title}
                          >
                            <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                              <Archive size={11} style={{ flexShrink: 0 }} />
                              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                {ws.title}
                              </span>
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Collapsible 最近会话 Section (P0-10) */}
        {visibleSessions.length > 0 && (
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
                onClick={() => setRecentExpanded((v) => !v)}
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
                {recentExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                <span>最近会话 ({Math.min(visibleSessions.length, 6)})</span>
              </button>
            </div>
            {recentExpanded && (
              <div style={{ display: "flex", flexDirection: "column", gap: 1 }}>
                {visibleSessions.slice(0, 6).map((sess) => renderSessionRow(sess, { showBotBadge: true }))}
              </div>
            )}
          </div>
        )}

        {/* BOTS 军团 Section with expandable per-Bot top-5 sessions (P0-10, P1-09, P1-15) */}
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
                const botSess = visibleSessions.filter((s) => s.botId === bot.id);
                const runningCount = botSess.filter((s) => s.status === "running").length;
                const waitingCount = botSess.filter((s) => s.status === "awaiting_approval").length;
                const isBotRoute = route.kind === "bot" && route.botId === bot.id;
                const isActiveSessionBot = route.kind === "session" && activeSession?.botId === bot.id;
                const isExpanded = expandedBotIds[bot.id] ?? isActiveSessionBot;
                const dotClass =
                  waitingCount > 0
                    ? "warn"
                    : runningCount > 0
                      ? "running"
                      : bNode?.status === "online"
                        ? "online"
                        : "offline";

                return (
                  <div key={bot.id}>
                    <div
                      className="sidebar-session-row"
                      data-active={isBotRoute}
                      style={{ alignItems: "center" }}
                    >
                      {botSess.length > 0 ? (
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedBotIds((prev) => ({ ...prev, [bot.id]: !isExpanded }))
                          }
                          aria-label={isExpanded ? `收起 ${bot.name} 会话` : `展开 ${bot.name} 会话`}
                          style={{
                            border: "none",
                            background: "transparent",
                            padding: "6px 2px 6px 5px",
                            cursor: "pointer",
                            color: "var(--text-faint)",
                            display: "inline-flex",
                            flexShrink: 0,
                          }}
                        >
                          {isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                        </button>
                      ) : (
                        <span style={{ width: 14, flexShrink: 0 }} />
                      )}

                      <button
                        type="button"
                        onClick={() => {
                          // Preserve current subTab when switching between Bots inside BotHub (P1-09)
                          const nextSubTab = route.kind === "bot" ? lastBotSubTab : "chats";
                          navigateAndCloseDrawer({ kind: "bot", botId: bot.id, subTab: nextSubTab });
                        }}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          border: "none",
                          background: "transparent",
                          padding: "6px 6px 6px 3px",
                          color: isBotRoute || isActiveSessionBot ? "var(--accent-primary)" : "var(--text-primary)",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 6,
                          fontSize: 13,
                          fontWeight: isBotRoute ? 600 : isActiveSessionBot ? 550 : 450,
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
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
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

                      <div className="sidebar-row-actions">
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          style={{ height: 20, width: 20, padding: 0 }}
                          title={`与 ${bot.name} 新建对话`}
                          aria-label={`与 ${bot.name} 新建对话`}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleCreateSessionForBot(bot.id);
                          }}
                        >
                          <Plus size={12} />
                        </button>
                      </div>
                    </div>

                    {isExpanded && botSess.length > 0 && (
                      <div style={{ paddingLeft: 14, display: "flex", flexDirection: "column", gap: 1, marginTop: 1 }}>
                        {botSess.slice(0, 5).map((bs) => renderSessionRow(bs))}
                      </div>
                    )}
                  </div>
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

        {/* PROJECTS 项目 Section (P1-15: no dead chevron on empty projects, show nodeOnline & session count) */}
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
                const projSess = visibleSessions.filter((s) => s.projectId === proj.id);
                const isProjActive = route.kind === "project" && route.projectId === proj.id;
                const isExpanded = expandedProjectIds[proj.id] ?? false;
                const pNode = nodeById.get(proj.nodeId);
                const nodeOnline = proj.nodeOnline ?? pNode?.status === "online";
                const sessionCount = proj.activeSessionCount ?? projSess.length;

                return (
                  <div key={proj.id}>
                    <div
                      className="sidebar-session-row"
                      data-active={isProjActive}
                      style={{ alignItems: "center" }}
                    >
                      {projSess.length > 0 ? (
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedProjectIds((prev) => ({ ...prev, [proj.id]: !isExpanded }))
                          }
                          style={{
                            border: "none",
                            background: "transparent",
                            padding: "6px 2px 6px 5px",
                            cursor: "pointer",
                            color: "var(--text-faint)",
                            display: "inline-flex",
                            flexShrink: 0,
                          }}
                        >
                          {isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                        </button>
                      ) : (
                        <span style={{ width: 14, flexShrink: 0 }} />
                      )}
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
                          <FolderGit2
                            size={13}
                            color={nodeOnline ? "var(--accent-teal)" : "var(--text-faint)"}
                            style={{ flexShrink: 0 }}
                          />
                          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {proj.name}
                          </span>
                        </span>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                          {pNode && (
                            <span style={{ fontSize: 10.5, color: "var(--text-faint)" }}>
                              {formatPlatformShort(pNode.platform)}
                            </span>
                          )}
                          {sessionCount > 0 && (
                            <span className="ui-badge" style={{ padding: "0 5px", fontSize: 10.5 }}>
                              {sessionCount}
                            </span>
                          )}
                        </span>
                      </button>
                    </div>

                    {isExpanded && projSess.length > 0 && (
                      <div style={{ paddingLeft: 18, display: "flex", flexDirection: "column", gap: 1, marginTop: 1 }}>
                        {projSess.slice(0, 6).map((ps) => {
                          const active = route.kind === "session" && route.sessionId === ps.id;
                          return (
                            <button
                              key={ps.id}
                              type="button"
                              className="sidebar-nav-item"
                              data-active={active}
                              style={{ padding: "5px 8px", fontSize: 12, justifyContent: "flex-start" }}
                              onClick={() => navigateAndCloseDrawer({ kind: "session", sessionId: ps.id })}
                            >
                              <GitBranch size={11} style={{ flexShrink: 0 }} />
                              <span
                                className="mono"
                                style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                              >
                                {ps.branchName || getSessionDisplayTitle(ps)}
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
        {/* P1-04: Dismissible warning ONLY for public_http — ZERO permanent orange bar for RFC1918 LAN / Tailscale */}
        {showPublicHttpWarning && (
          <div
            style={{
              padding: "4px 6px 4px 8px",
              borderRadius: 7,
              background: "var(--status-warn-bg)",
              color: "var(--status-warn)",
              fontSize: 11,
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 5,
            }}
            title="当前为公网明文 HTTP 连接；建议启用 HTTPS 反代或 Tailscale"
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5, minWidth: 0 }}>
              <AlertTriangle size={11} style={{ flexShrink: 0 }} />
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                公网明文 HTTP
              </span>
            </span>
            <button
              type="button"
              aria-label="关闭明文警告"
              onClick={() => setHttpWarningDismissedFor(hubUrl)}
              style={{
                border: "none",
                background: "transparent",
                color: "inherit",
                cursor: "pointer",
                padding: 1,
                display: "inline-flex",
              }}
            >
              <X size={11} />
            </button>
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
            title={
              hubNetworkKind === "private_lan"
                ? `局域网直连 · ${hubUrl}`
                : `Hub 地址 · ${hubUrl}`
            }
            onClick={() => navigateAndCloseDrawer({ kind: "nodes" })}
          >
            <span
              className={`status-dot ${wsConnected && onlineNodes > 0 ? "online" : wsConnected ? "warn" : "danger"}`}
            />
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
            title={`系统设置与全局规则 (${formatShortcut(",")})`}
          >
            <Settings size={13} />
          </button>
        </div>
      </div>
    </div>
  );

  // Center Stage renderer
  const centerStage = (
    <main
      style={{
        height: "100%",
        width: "100%",
        display: "flex",
        flexDirection: "column",
        minWidth: 0,
        overflow: "hidden",
        background: "var(--bg-canvas)",
      }}
    >
      {/* Mobile Header Bar (48px unified height) */}
      {isMobileViewport && (
        <div
          className="nous-topbar"
          data-tauri-drag-region={isMacOverlay ? "" : undefined}
          style={{
            background: "var(--bg-sidebar)",
            paddingLeft: isMacOverlay ? 76 : undefined,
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
          <div data-tauri-drag-region={isMacOverlay ? "" : undefined} style={{ flex: 1, alignSelf: "stretch" }} />
          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              onClick={() => setCmdkOpen(true)}
              aria-label="搜索"
            >
              <Search size={14} />
            </button>
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              onClick={toggleLightDarkTheme}
              aria-label="切换主题"
            >
              {resolvedTheme === "light" ? <Moon size={14} /> : <Sun size={14} />}
            </button>
          </div>
        </div>
      )}

      {/* macOS Overlay in-flow top drag strip for the 7 views without a dedicated .nous-topbar */}
      {isMacOverlay &&
        !isMobileViewport &&
        route.kind !== "workstream" &&
        !(route.kind === "session" && activeSession) && (
          <div
            data-tauri-drag-region=""
            style={{
              height: 24,
              flexShrink: 0,
              width: "100%",
              background: "var(--bg-canvas)",
            }}
          />
        )}

      {/* Active Route View */}
      <div style={{ flex: 1, minHeight: 0, overflow: "hidden" }}>
        {route.kind === "inbox" && (
          <NeedsYouView
            hubUrl={hubUrl}
            inbox={inbox}
            bots={bots}
            sessions={visibleSessions}
            theme={resolvedTheme}
            onOpenSession={(sid) =>
              void navigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null })
            }
            onOpenNodes={() => void navigateGuarded({ kind: "nodes" })}
            onOpenObservatory={() => void navigateGuarded({ kind: "observatory" })}
            onCreateNewChat={
              bots[0] ? () => void handleCreateSessionForBot(bots[0]!.id) : undefined
            }
            onRefresh={() => {
              void refreshInbox();
              void refreshSessions();
            }}
          />
        )}

        {route.kind === "workstream" && (
          <WorkstreamView
            key={route.workstreamId}
            hubUrl={hubUrl}
            workstreamId={route.workstreamId}
            workstreamSummary={activeWorkstream}
            bots={bots}
            nodes={nodes}
            projects={projects}
            theme={resolvedTheme}
            topBarLeftInset={0}
            onDirtyChange={handleWorkstreamDirtyChange}
            onOpenSession={(sid: string) =>
              void navigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null })
            }
            onOpenBot={(bid: string) => {
              void navigateGuarded({ kind: "bot", botId: bid, subTab: "chats" }).then((ok) => {
                if (ok) setLastBotSubTab("chats");
              });
            }}
            onOpenProject={(pid: string) => navigateAndCloseDrawer({ kind: "project", projectId: pid })}
            onOpenInspector={(tab: InspectorTab, ctx?: InspectorOpenContext) => openInspector(tab, ctx)}
            onDeleted={() => {
              workstreamDirtyRef.current = false;
              setRoute({ kind: "inbox" });
              void refreshWorkstreams();
              void refreshSessions();
            }}
            onRefresh={() => {
              void refreshWorkstreams();
              void refreshSessions();
              void refreshProjects();
            }}
          />
        )}

        {route.kind === "session" && activeSession && (
          <ConversationStage
            key={activeSession.id}
            hubUrl={hubUrl}
            theme={resolvedTheme}
            session={activeSession}
            bot={activeBot}
            node={nodeById.get(activeSession.nodeId) ?? null}
            project={activeProject}
            bots={bots}
            nodes={nodes}
            workstreams={workstreams}
            childSessions={childSessionsForActive}
            liveText={liveTextBySession[activeSession.id] ?? ""}
            liveThinking={liveThinkingBySession[activeSession.id] ?? ""}
            eventTick={eventTick}
            highlightTurnIndex={highlightTurnIndex}
            topBarLeftInset={0}
            onClearHighlightTurn={() => setHighlightTurnIndex(null)}
            onOpenBot={(bid: string, subTab?: BotHubSubTab) => {
              const targetTab = subTab ?? "chats";
              void navigateGuarded({ kind: "bot", botId: bid, subTab: targetTab }).then((ok) => {
                if (ok) setLastBotSubTab(targetTab);
              });
            }}
            onOpenSession={(sid: string) =>
              void navigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null })
            }
            onOpenWorkstream={(wid: string) =>
              void navigateGuarded({ kind: "workstream", workstreamId: wid }, { highlightTurnIndex: null })
            }
            onPromoteToWorkstream={(sess: SessionSummary) => {
              setPromoteSessionDraft(sess);
              setCreateWorkstreamOpen(true);
            }}
            onRefresh={() => {
              void refreshSessions();
              void refreshWorkstreams();
              void refreshInbox();
            }}
            onOpenInspector={(tab: InspectorTab, ctx?: InspectorOpenContext) => openInspector(tab, ctx)}
            onCreateNewSessionForBot={(bid: string) => void handleCreateSessionForBot(bid)}
          />
        )}

        {route.kind === "session" && !activeSession && (
          <div
            style={{
              height: "100%",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: 10,
              color: "var(--text-muted)",
            }}
          >
            <div>该会话已删除或已归档</div>
            <button
              type="button"
              className="ui-btn ui-btn-sm"
              onClick={() => void navigateGuarded({ kind: "inbox" })}
            >
              返回待你处理
            </button>
          </div>
        )}

        {route.kind === "bot" && activeBot && (
          <BotHubView
            hubUrl={hubUrl}
            bot={activeBot}
            nodes={nodes}
            projects={projects}
            sessions={sessions}
            cronJobs={cronJobs}
            theme={resolvedTheme}
            initialTab={route.subTab ?? lastBotSubTab}
            onSubTabChange={(nextTab: BotHubSubTab) => {
              setLastBotSubTab(nextTab);
              setRoute((prev) =>
                prev.kind === "bot" ? { ...prev, subTab: nextTab } : prev,
              );
            }}
            onKnowledgeDirtyChange={handleKnowledgeDirtyChange}
            onBotDeleted={() => {
              knowledgeDirtyRef.current = false;
              setRoute({ kind: "inbox" });
              void refreshAll();
            }}
            onOpenSession={(sid: string) =>
              void navigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null })
            }
            onCreateSession={handleCreateSessionForBot}
            onRefresh={() => {
              void refreshBots();
              void refreshSessions();
              void refreshWorkstreams();
              void refreshObservatory();
            }}
          />
        )}

        {route.kind === "project" && activeProject && (
          <ProjectView
            key={activeProject.id}
            hubUrl={hubUrl}
            theme={resolvedTheme}
            project={activeProject}
            nodes={nodes}
            bots={bots}
            sessions={sessions}
            onOpenSession={(sid: string) =>
              void navigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null })
            }
            onOpenInspector={(tab: InspectorTab, ctx?: InspectorOpenContext) => openInspector(tab, ctx)}
            onProjectDeleted={() => {
              setRoute({ kind: "inbox" });
              void refreshProjects();
            }}
            onRefresh={() => {
              void refreshProjects();
              void refreshSessions();
            }}
          />
        )}

        {route.kind === "nodes" && (
          <NodesView
            hubUrl={hubUrl}
            nodes={nodes}
            projects={projects}
            onOpenTerminalForNode={(nid) => openInspector("terminal", { nodeId: nid })}
            onOpenProject={(pid) => navigateAndCloseDrawer({ kind: "project", projectId: pid })}
            onRefreshNodes={() => void refreshNodes()}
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
            onRefresh={() => {
              void refreshObservatory();
              void refreshInbox();
            }}
          />
        )}

        {route.kind === "settings" && (
          <SettingsView
            hubUrl={hubUrl}
            activeProfile={activeProfile}
            themePreference={themePref}
            resolvedTheme={resolvedTheme}
            isDesktop={isTauriDesktop()}
            localProfiles={localProfiles}
            savedHubs={savedHubs}
            onChangeThemePreference={setThemePref}
            onUpdateHubUrl={(u) => {
              const target = u.trim().replace(/\/$/, "");
              const isDifferentHub = target !== hubUrl.replace(/\/$/, "");
              if (isDifferentHub) {
                setHubApiToken(null);
              }
              savePersistedHubUrl(target);
              setHubUrl(target);
              setSavedHubs(saveSavedHub({ name: deriveHubDisplayName(target), hubUrl: target }));
              void refreshAll(target, isDifferentHub ? { explicitToken: null } : undefined);
            }}
            onConnectLocalProfile={handleConnectLocalProfile}
            onConnectSavedHub={handleConnectSavedHub}
            onSaveHubBookmark={(name, url) => setSavedHubs(saveSavedHub({ name, hubUrl: url }))}
            onRemoveHubBookmark={(id) => setSavedHubs(removeSavedHub(id))}
            onDisconnect={handleDisconnect}
            onCheckUpdates={() => setUpdateCheckTick((t) => t + 1)}
            onKnowledgeDirtyChange={handleKnowledgeDirtyChange}
          />
        )}
      </div>
    </main>
  );

  const rightInspectorEl = (
    <RightInspector
      hubUrl={hubUrl}
      theme={resolvedTheme}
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
      project={activeProject}
      nodes={nodes}
      bots={bots}
      eventTick={eventTick}
      sessionCheckpointTick={
        activeSession ? (sessionCheckpointTickBySession[activeSession.id] ?? 0) : 0
      }
      topBarLeftInset={isMacOverlay && (inspectorMaximized || isMobileViewport) ? 76 : 0}
      childSessions={childSessionsForActive}
      activeChildSessionId={inspectorChildSessionId}
      onSelectChildSession={setInspectorChildSessionId}
      onPromoteChildToMain={(sid) => {
        void navigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null }).then(
          (ok) => {
            if (ok) setInspectorOpen(false);
          },
        );
      }}
      initialDiffRange={inspectorDiffRange}
      initialWorktreePath={inspectorWorktreePath}
      initialDiffMode={inspectorDiffMode}
      onEditBotKnowledge={(bid) => {
        void navigateGuarded({ kind: "bot", botId: bid, subTab: "knowledge" }).then((ok) => {
          if (ok) {
            setLastBotSubTab("knowledge");
            setInspectorOpen(false);
          }
        });
      }}
      onRefresh={() => {
        void refreshSessions();
        void refreshInbox();
      }}
    />
  );

  // Persistent slim left rail when desktop sidebar is hidden via Cmd/Ctrl+B (P1-02, FE-P0-6: 76px on macOS Overlay clears traffic lights)
  const collapsedSidebarRail = !isMobileViewport && sidebarHidden && !inspectorMaximized && (
    <div
      data-tauri-drag-region={isMacOverlay ? "" : undefined}
      style={{
        width: isMacOverlay ? 76 : 44,
        flexShrink: 0,
        height: "100%",
        background: "var(--bg-sidebar)",
        borderRight: "1px solid var(--border-hairline)",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "space-between",
        paddingTop: isMacOverlay ? 0 : 10,
        paddingBottom: 10,
        gap: 8,
      }}
    >
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 6, width: "100%" }}>
        {isMacOverlay && (
          <div data-tauri-drag-region="" style={{ height: 42, width: "100%", flexShrink: 0 }} />
        )}
        <button
          id="sidebar-expand-btn"
          type="button"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          style={{ width: 30, height: 30, padding: 0 }}
          onClick={() => setSidebarHidden(false)}
          title={`展开侧边栏 (${formatShortcut("B")})`}
          aria-label="展开侧边栏"
        >
          <PanelLeftOpen size={15} />
        </button>
        <button
          type="button"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          style={{ width: 30, height: 30, padding: 0 }}
          onClick={() => setCmdkOpen(true)}
          title={`搜索 / 快捷命令 (${formatShortcut("K")})`}
          aria-label="搜索"
        >
          <Search size={14} />
        </button>
        <button
          type="button"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          style={{
            width: 30,
            height: 30,
            padding: 0,
            position: "relative",
            background: route.kind === "inbox" ? "var(--bg-active)" : undefined,
            color: route.kind === "inbox" ? "var(--accent-primary)" : undefined,
          }}
          onClick={() => navigateAndCloseDrawer({ kind: "inbox" })}
          title="待你处理"
          aria-label="待你处理"
        >
          <Inbox size={14} />
          {inboxBadgeCount > 0 && (
            <span
              style={{
                position: "absolute",
                top: 4,
                right: 4,
                width: 6,
                height: 6,
                borderRadius: 999,
                background: "var(--status-danger)",
              }}
            />
          )}
        </button>
      </div>

      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 6 }}>
        <button
          type="button"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          style={{ width: 30, height: 30, padding: 0 }}
          onClick={toggleInspectorSmart}
          title={`检查器 (${inspectorShortcutLabel()})`}
          aria-label="切换右侧检查器"
        >
          <GitBranch size={14} />
        </button>
        <button
          type="button"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          style={{ width: 30, height: 30, padding: 0 }}
          onClick={() => navigateAndCloseDrawer({ kind: "settings" })}
          title={`系统设置 (${formatShortcut(",")})`}
          aria-label="系统设置"
        >
          <Settings size={14} />
        </button>
      </div>
    </div>
  );

  return (
    <div
      style={{
        height: "100%",
        width: "100%",
        overflow: "hidden",
        position: "relative",
        display: "flex",
        flexDirection: "column",
      }}
    >
      <Toaster position="bottom-right" theme={resolvedTheme} richColors />

      {/* Hoisted UpdateBanner OUTSIDE responsive branch so resizing NEVER remounts it (P0-15, FE-P0-6 leftInset clearance) */}
      <UpdateBanner
        checkRequestTick={updateCheckTick}
        hubUrl={hubUrl}
        currentVersion={desktopInfo?.tauriVersion}
        updaterEndpoint={desktopInfo?.updaterEndpoint}
        leftInset={isMacOverlay ? 76 : 0}
      />

      {/* Main Workbench Area */}
      <div style={{ flex: 1, minHeight: 0, width: "100%", display: "flex", overflow: "hidden", position: "relative" }}>
        {isMobileViewport ? (
          <div style={{ height: "100%", width: "100%", display: "flex", flexDirection: "column" }}>
            {inspectorOpen ? rightInspectorEl : centerStage}
            {mobileDrawerOpen && (
              <div
                style={{
                  position: "fixed",
                  inset: 0,
                  zIndex: 50,
                  background: "rgba(15, 23, 42, 0.42)",
                  display: "flex",
                }}
                onClick={(e) => {
                  if (e.target === e.currentTarget) setMobileDrawerOpen(false);
                }}
              >
                <div style={{ width: "min(288px, 84vw)", height: "100%", boxShadow: "var(--shadow-md)" }}>
                  {sidebarContent}
                </div>
              </div>
            )}
          </div>
        ) : (
          <>
            {collapsedSidebarRail}
            <Group orientation="horizontal" style={{ height: "100%", flex: 1, minWidth: 0 }}>
              {!sidebarHidden && !inspectorMaximized && (
                <>
                  <Panel
                    id="sidebar"
                    defaultSize={Math.max(isMacOverlay ? 248 : 228, savedPanelSizes.sidebarPx ?? 256)}
                    minSize={isMacOverlay ? 248 : 228}
                    maxSize={360}
                    onResize={(s) => {
                      if (s.inPixels >= 224) {
                        savePanelSizePrefs({ sidebarPx: Math.round(s.inPixels) });
                      }
                    }}
                  >
                    {sidebarContent}
                  </Panel>
                  <Separator className="cockpit-separator" />
                </>
              )}

              {!inspectorMaximized && (
                <Panel id="center" minSize={isNarrowDesktop ? 360 : 480}>
                  {centerStage}
                </Panel>
              )}

              {/* Wide desktop (>= 1160px) docked Inspector panel */}
              {inspectorOpen && (!isNarrowDesktop || inspectorMaximized) && (
                <>
                  {!inspectorMaximized && <Separator className="cockpit-separator" />}
                  <Panel
                    id="inspector"
                    defaultSize={inspectorMaximized ? "100%" : (savedPanelSizes.inspectorPx ?? 460)}
                    minSize={320}
                    maxSize={inspectorMaximized ? "100%" : "62%"}
                    onResize={(s) => {
                      if (!inspectorMaximized && s.inPixels >= 320) {
                        savePanelSizePrefs({ inspectorPx: Math.round(s.inPixels) });
                      }
                    }}
                  >
                    {rightInspectorEl}
                  </Panel>
                </>
              )}
            </Group>

            {/* Narrow desktop (900px..1159px, e.g. 920×620 macOS min window) overlay Inspector drawer (P0-05) */}
            {inspectorOpen && isNarrowDesktop && !inspectorMaximized && (
              <>
                <div
                  className="nous-inspector-backdrop"
                  onClick={() => {
                    setInspectorOpen(false);
                    setInspectorMaximized(false);
                  }}
                />
                <div className="nous-inspector-overlay" role="dialog" aria-label="右侧检查器">
                  {rightInspectorEl}
                </div>
              </>
            )}
          </>
        )}
      </div>

      {/* Global Command Palette */}
      <CommandPalette
        open={cmdkOpen}
        onOpenChange={setCmdkOpen}
        hubUrl={hubUrl}
        bots={bots}
        projects={projects}
        sessions={sessions}
        workstreams={workstreams}
        theme={resolvedTheme}
        inboxCount={inboxBadgeCount}
        onSelectSession={(sid, turnIndex) =>
          void navigateGuarded(
            { kind: "session", sessionId: sid },
            { highlightTurnIndex: typeof turnIndex === "number" ? turnIndex : null },
          )
        }
        onSelectBot={(bid) =>
          navigateAndCloseDrawer({
            kind: "bot",
            botId: bid,
            subTab: route.kind === "bot" ? lastBotSubTab : "chats",
          })
        }
        onSelectProject={(pid) => navigateAndCloseDrawer({ kind: "project", projectId: pid })}
        onSelectWorkstream={(wid) => navigateAndCloseDrawer({ kind: "workstream", workstreamId: wid })}
        onCreateWorkstream={() => {
          setPromoteSessionDraft(null);
          setCreateWorkstreamOpen(true);
        }}
        onNavigate={(view) => navigateAndCloseDrawer({ kind: view })}
        onToggleTheme={toggleLightDarkTheme}
      />

      {/* Creation Modals */}
      <CreateBotDialog
        open={createBotOpen}
        onOpenChange={setCreateBotOpen}
        hubUrl={hubUrl}
        nodes={nodes}
        projects={projects}
        onCreated={(bot) => {
          void refreshBots();
          void navigateGuarded({ kind: "bot", botId: bot.id, subTab: "chats" }).then((ok) => {
            if (ok) setLastBotSubTab("chats");
          });
        }}
      />
      <CreateProjectDialog
        open={createProjectOpen}
        onOpenChange={setCreateProjectOpen}
        hubUrl={hubUrl}
        nodes={nodes}
        bots={bots}
        onCreated={(proj) => {
          void refreshProjects();
          void navigateGuarded({ kind: "project", projectId: proj.id });
        }}
      />
      <CreateWorkstreamDialog
        open={createWorkstreamOpen}
        onOpenChange={(nextOpen) => {
          setCreateWorkstreamOpen(nextOpen);
          if (!nextOpen) setPromoteSessionDraft(null);
        }}
        hubUrl={hubUrl}
        bots={bots}
        initialTitle={
          promoteSessionDraft
            ? getSessionDisplayTitle(
                promoteSessionDraft,
                botById.get(promoteSessionDraft.botId)?.name,
              )
            : ""
        }
        initialCoordinatorBotId={promoteSessionDraft?.botId ?? ""}
        onCreated={(ws: WorkstreamRecord) => {
          const promoted = promoteSessionDraft;
          setPromoteSessionDraft(null);
          if (promoted) {
            void hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(promoted.id)}`, {
              method: "PATCH",
              body: JSON.stringify({ workstreamId: ws.id }),
            })
              .then(() => {
                toast.success(`已将当前会话归入新事项「${ws.title}」`);
                void refreshSessions();
                void refreshWorkstreams();
              })
              .catch((err) => {
                toast.error(err instanceof Error ? err.message : "自动绑定会话到新事项失败");
                void refreshWorkstreams();
              });
            return;
          }
          void refreshWorkstreams();
          void navigateGuarded({ kind: "workstream", workstreamId: ws.id });
        }}
      />
    </div>
  );
}
