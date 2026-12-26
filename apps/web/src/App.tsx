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
  Loader2,
  LogOut,
  Menu,
  MessageSquare,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRight,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Search,
  Server,
  Settings,
  ShieldAlert,
  Sun,
  Trash2,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import {
  authenticateHubSession,
  createDebouncedScheduler,
  defaultHubBaseUrl,
  deriveHubDisplayName,
  fetchHubBootstrap,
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
  type LiveStepUsage,
  type NodeSummary,
  type ObservatoryOverview,
  type ProjectSummary,
  type ResolvedTheme,
  type SavedHubBookmark,
  type SessionPlanSnapshot,
  type SessionSummary,
  type SkillDraftRecord,
  type ThemePreference,
  type WorkstreamRecord,
  type WorkstreamSummary,
} from "./lib/api.js";
import { createRafDeltaBatcher } from "./lib/chat-stream.js";
import {
  HubSnapshotCache,
  isAbortError,
  normalizeHubCacheKey,
  resolveSafeHubRoute,
  SwitchSequenceGuard,
} from "./lib/hub-switch-cache.js";
import {
  classifyHubNetwork,
  credentialStoreName,
  formatShortcut,
  inspectorShortcutLabel,
  isInspectorShortcutEvent,
  macDragRegionProps,
} from "./lib/platform.js";
import {
  filterActiveFoldedChains,
  foldRolloverChains,
  formatRolloverBadge,
  getSessionStatusMeta,
  type FoldedSessionChain,
} from "./lib/rollover-chains.js";
import { isSessionTurnActive } from "./lib/rollback-ux.js";
import {
  createWsHeartbeatWatchdog,
  detectSessionReconciliationChange,
  evaluateForegroundCatchUp,
  pruneInactiveLiveSessionMap,
  RUNNING_SESSION_RECONCILE_INTERVAL_MS,
  shouldReconcileStaleRunningSessions,
  type WsHeartbeatWatchdog,
} from "./lib/ws-self-heal.js";
import {
  confirmAppQuit,
  confirmQuitAck,
  confirmWebBundleBoot,
  getDesktopRuntimeInfo,
  getLocalProfileCredentials,
  getWebBundleStatus,
  isTauriDesktop,
  loadHubCredential,
  saveHubCredential,
  sendNativeNotification,
  setBadgeCount,
  setWindowTheme,
  setWindowThemeChrome,
  setWindowTitle,
  subscribeNativeAction,
  subscribeNativeProfileSwitch,
  syncHubWebBundle,
  syncTrayStatus,
  type DesktopRuntimeInfo,
  type LocalProfileSummary,
  type WebBundleStatus,
} from "./lib/tauri-bridge.js";
import {
  shouldBypassGlobalShortcutForBrowserTakeover,
  shouldBypassNativeMenuActionForBrowserTakeover,
  type BrowserTakeoverRouteParams,
} from "./lib/browser-takeover-ux.js";
import { CommandPalette } from "./components/CommandPalette.js";
import { ConfirmProvider, useConfirm } from "./components/ConfirmDialog.js";
import { ConnectHubScreen } from "./components/ConnectHubScreen.js";
import { NousBrandMark } from "./components/NousBrandMark.js";
import { ConversationStage, type InspectorOpenContext } from "./components/ConversationStage.js";
import {
  CreateBotDialog,
  CreateProjectDialog,
  CreateWorkstreamDialog,
} from "./components/CreateEntityModals.js";
import { RightInspector, type InspectorTab } from "./components/RightInspector.js";
import { summarizeSessionPlan } from "./components/SessionPlanBar.js";
import { UpdateBanner } from "./components/UpdateBanner.js";
import { BotHubView, type BotHubSubTab } from "./views/BotHubView.js";
import { BrowserTakeoverView } from "./views/BrowserTakeoverView.js";
import { NeedsYouView } from "./views/NeedsYouView.js";
import { NodesView } from "./views/NodesView.js";
import { ObservatoryView } from "./views/ObservatoryView.js";
import { ProjectView } from "./views/ProjectView.js";
import { SettingsView } from "./views/SettingsView.js";
import { WorkstreamListView, WorkstreamView } from "./views/WorkstreamView.js";

export type { InspectorOpenContext } from "./components/ConversationStage.js";

export type MainRoute =
  | { kind: "inbox" }
  | { kind: "workstreams" }
  | { kind: "workstream"; workstreamId: string }
  | { kind: "session"; sessionId: string }
  | { kind: "bot"; botId: string; subTab?: BotHubSubTab }
  | { kind: "project"; projectId: string }
  | { kind: "nodes" }
  | ({ kind: "browser" } & BrowserTakeoverRouteParams)
  | { kind: "observatory" }
  | { kind: "settings" };

export type Route = MainRoute;

type SidebarSection = "workstream" | "temp" | "bot" | "project";
type ConnectionState = "booting" | "connected" | "auth_required" | "connection_error";

const VALID_BOT_SUBTABS = new Set<BotHubSubTab>(["chats", "knowledge", "cron", "settings"]);

/**
 * Serializes a cockpit `Route` into a deterministic URL hash (`#/needs-you`, `#/workstreams`,
 * `#/workstreams/<id>`, `#/session/<id>`, `#/bot/<id>`, `#/project/<id>`, `#/nodes`,
 * `#/browser[?node=...&profile=...&lease=...&takeover=...&mode=...]`, `#/observatory`, `#/settings`)
 * for Web reload persistence & browser history navigation (PR-C-1 / PR-2).
 */
export function routeToHash(route: MainRoute): string {
  switch (route.kind) {
    case "inbox":
      return "#/needs-you";
    case "workstreams":
      return "#/workstreams";
    case "workstream":
      return `#/workstreams/${encodeURIComponent(route.workstreamId)}`;
    case "session":
      return `#/session/${encodeURIComponent(route.sessionId)}`;
    case "bot": {
      const base = `#/bot/${encodeURIComponent(route.botId)}`;
      if (route.subTab && route.subTab !== "chats" && VALID_BOT_SUBTABS.has(route.subTab)) {
        return `${base}?tab=${encodeURIComponent(route.subTab)}`;
      }
      return base;
    }
    case "project":
      return `#/project/${encodeURIComponent(route.projectId)}`;
    case "nodes":
      return "#/nodes";
    case "browser": {
      const qs = new URLSearchParams();
      if (route.nodeId?.trim()) qs.set("node", route.nodeId.trim());
      if (route.profileId?.trim()) qs.set("profile", route.profileId.trim());
      if (route.leaseId?.trim()) qs.set("lease", route.leaseId.trim());
      if (route.takeoverId?.trim()) qs.set("takeover", route.takeoverId.trim());
      if (route.mode === "spectate" || route.mode === "interactive") {
        qs.set("mode", route.mode);
      }
      const query = qs.toString();
      return query ? `#/browser?${query}` : "#/browser";
    }
    case "observatory":
      return "#/observatory";
    case "settings":
      return "#/settings";
  }
}

/**
 * Parses a URL hash back into a valid cockpit `Route`, or returns `null` for empty/unknown/malformed hashes.
 */
export function hashToRoute(hash: string): MainRoute | null {
  if (!hash) return null;
  const trimmed = hash.trim();
  const withoutHash = trimmed.startsWith("#") ? trimmed.slice(1) : trimmed;
  if (!withoutHash.startsWith("/")) return null;

  const qIdx = withoutHash.indexOf("?");
  const rawPath = qIdx >= 0 ? withoutHash.slice(0, qIdx) : withoutHash;
  const rawQuery = qIdx >= 0 ? withoutHash.slice(qIdx + 1) : "";
  const normalizedPath = rawPath.replace(/\/+$/, "") || "/";
  const parts = normalizedPath.slice(1).split("/").filter(Boolean);
  if (parts.length === 0) return null;

  const decodePart = (segment: string | undefined): string | null => {
    if (!segment) return null;
    try {
      const decoded = decodeURIComponent(segment).trim();
      return decoded.length > 0 ? decoded : null;
    } catch {
      return null;
    }
  };

  const head = parts[0];
  if (parts.length === 1) {
    if (head === "needs-you" || head === "inbox") return { kind: "inbox" };
    if (head === "workstreams") return { kind: "workstreams" };
    if (head === "nodes") return { kind: "nodes" };
    if (head === "browser") {
      if (!rawQuery) return { kind: "browser" };
      const params = new URLSearchParams(rawQuery);
      const nodeId = params.get("node")?.trim() || undefined;
      const profileId = params.get("profile")?.trim() || undefined;
      const leaseId = params.get("lease")?.trim() || undefined;
      const takeoverId = params.get("takeover")?.trim() || undefined;
      const rawMode = params.get("mode")?.trim();
      const mode =
        rawMode === "spectate" || rawMode === "interactive" ? rawMode : undefined;
      return {
        kind: "browser",
        ...(nodeId ? { nodeId } : {}),
        ...(profileId ? { profileId } : {}),
        ...(leaseId ? { leaseId } : {}),
        ...(takeoverId ? { takeoverId } : {}),
        ...(mode ? { mode } : {}),
      };
    }
    if (head === "observatory") return { kind: "observatory" };
    if (head === "settings") return { kind: "settings" };
    return null;
  }

  if (parts.length === 2) {
    const id = decodePart(parts[1]);
    if (!id) return null;
    if (head === "workstreams" || head === "workstream") {
      return { kind: "workstream", workstreamId: id };
    }
    if (head === "session") {
      return { kind: "session", sessionId: id };
    }
    if (head === "project") {
      return { kind: "project", projectId: id };
    }
    if (head === "bot") {
      if (rawQuery) {
        const params = new URLSearchParams(rawQuery);
        const tab = params.get("tab") as BotHubSubTab | null;
        if (tab && VALID_BOT_SUBTABS.has(tab)) {
          return { kind: "bot", botId: id, subTab: tab };
        }
      }
      return { kind: "bot", botId: id };
    }
    return null;
  }

  return null;
}

export function routesEqual(a: MainRoute, b: MainRoute): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "workstream":
      return b.kind === "workstream" && a.workstreamId === b.workstreamId;
    case "session":
      return b.kind === "session" && a.sessionId === b.sessionId;
    case "bot":
      return (
        b.kind === "bot" &&
        a.botId === b.botId &&
        (a.subTab ?? "chats") === (b.subTab ?? "chats")
      );
    case "project":
      return b.kind === "project" && a.projectId === b.projectId;
    case "browser":
      return (
        b.kind === "browser" &&
        (a.nodeId ?? "") === (b.nodeId ?? "") &&
        (a.profileId ?? "") === (b.profileId ?? "") &&
        (a.leaseId ?? "") === (b.leaseId ?? "") &&
        (a.takeoverId ?? "") === (b.takeoverId ?? "") &&
        (a.mode ?? "") === (b.mode ?? "")
      );
    default:
      return true;
  }
}

export const WS_BACKOFF_BASE_MS = 1000;
export const WS_BACKOFF_MAX_MS = 15000;

/**
 * Computes capped exponential reconnect backoff for `/ws/ui`:
 * `1000 -> 2000 -> 4000 -> 8000 -> 15000ms` (PR-A-P0-8).
 */
export function nextWsReconnectDelayMs(attempt: number): number {
  const safeAttempt = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  return Math.min(WS_BACKOFF_BASE_MS * 2 ** safeAttempt, WS_BACKOFF_MAX_MS);
}

/**
 * Detects whether a DOM element is an editable field, CodeMirror editor, or xterm terminal
 * where global `Esc` or `Cmd/Ctrl+N` shortcuts must not hijack user input (PR-A-P0-4 / PR-A-P0-7).
 */
export function isEditableOrTerminalElement(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
  const ce = el.getAttribute("contenteditable");
  if (ce !== null && ce !== "false") return true;
  if (
    typeof el.closest === "function" &&
    Boolean(el.closest('[contenteditable="true"], [contenteditable=""], .cm-editor, .xterm'))
  ) {
    return true;
  }
  return false;
}

export interface LiveRolloverEvent {
  fromSessionId: string;
  toSessionId: string;
  logicalLaneId?: string;
  generationIndex?: number;
  rolloverReason?: string | null;
  continuityBrief?: string | null;
  rolloverCount?: number;
  timestamp?: number;
}

/**
 * Pure route-transition retention policy for `liveRolloverEvent` (FE-R2-P1-1).
 * Only retains a pending live rollover event when navigating to its destination `toSessionId`;
 * navigating back to `fromSessionId` (e.g. inspecting Gen#1 via「历史前序」) or any other route
 * ALWAYS clears the event so it can never re-trigger and bounce the user forward.
 */
export function retainLiveRolloverOnRouteChange(
  prevEv: LiveRolloverEvent | null,
  routeKind: MainRoute["kind"],
  routeSessionId: string | null,
): LiveRolloverEvent | null {
  if (!prevEv || routeKind !== "session" || !routeSessionId) return null;
  return prevEv.toSessionId === routeSessionId ? prevEv : null;
}

/**
 * Resolves the stable React key for a session's logical rollover lane so `<ConversationStage>`
 * NEVER unmounts or flashes blank when a session rolls over from Gen#N to Gen#(N+1) (§4.3).
 */
export function resolveLogicalLaneKey(
  session: Pick<SessionSummary, "id" | "logicalLaneId"> | null | undefined,
  chain?: Pick<FoldedSessionChain<SessionSummary>, "logicalLaneId" | "rootId"> | null,
): string {
  if (!session) return "";
  const explicit = session.logicalLaneId?.trim();
  if (explicit) return explicit;
  const chainLane = chain?.logicalLaneId?.trim();
  if (chainLane) return chainLane;
  return chain?.rootId || session.id;
}

export type UiWsRefreshScope =
  | "sessions"
  | "workstreams"
  | "inbox"
  | "nodes"
  | "projects"
  | "observatory"
  | "all";

export interface UiWsDurableEventClassification {
  scopes: UiWsRefreshScope[];
  incrementEventTick: boolean;
  incrementWorkstreamEventTick: boolean;
  workstreamId: string | null;
}

/**
 * Classifies durable `/ws/ui` frames so node heartbeats (`node_status` / `node_heartbeat` /
 * `node_deleted`) NEVER pollute session-level `eventTick` or trigger idle 10s polling storms,
 * while workstream events route cleanly to `workstreamEventTick` + `lastEventWorkstreamId` (FE-P1-1).
 */
export function classifyDurableWsEvent(event: {
  kind?: string;
  sessionId?: string;
  workstreamId?: string | null;
  payload?: {
    state?: string;
    workstreamId?: string | null;
  };
}): UiWsDurableEventClassification {
  const kind = event.kind;
  const rawWsId = event.workstreamId ?? event.payload?.workstreamId ?? null;
  const explicitWsId = typeof rawWsId === "string" && rawWsId.trim().length > 0 ? rawWsId.trim() : null;
  const hasExplicitWsField =
    event.workstreamId !== undefined || event.payload?.workstreamId !== undefined;
  const isTerminalCancel =
    kind === "cancelled" || (kind === "job_state" && event.payload?.state === "cancelled");

  if (kind === "node_status" || kind === "node_heartbeat") {
    return {
      scopes: ["nodes"],
      incrementEventTick: false,
      incrementWorkstreamEventTick: false,
      workstreamId: null,
    };
  }
  if (kind === "nodes_updated") {
    return {
      scopes: ["nodes", "inbox"],
      incrementEventTick: false,
      incrementWorkstreamEventTick: false,
      workstreamId: null,
    };
  }
  if (kind === "node_deleted") {
    return {
      scopes: ["nodes", "projects", "sessions", "inbox"],
      incrementEventTick: false,
      incrementWorkstreamEventTick: false,
      workstreamId: null,
    };
  }
  if (kind === "workstream_updated") {
    return {
      scopes: ["workstreams", "sessions"],
      incrementEventTick: false,
      incrementWorkstreamEventTick: true,
      workstreamId: explicitWsId,
    };
  }
  if (kind === "plan_update") {
    return {
      scopes: hasExplicitWsField ? ["sessions", "workstreams"] : ["sessions"],
      incrementEventTick: true,
      incrementWorkstreamEventTick: hasExplicitWsField,
      workstreamId: explicitWsId,
    };
  }
  if (kind === "session_rolled_over") {
    return {
      scopes: ["sessions", "workstreams", "observatory"],
      incrementEventTick: true,
      incrementWorkstreamEventTick: hasExplicitWsField,
      workstreamId: explicitWsId,
    };
  }
  if (kind === "session_deleted") {
    return {
      scopes: ["sessions", "inbox", "workstreams"],
      incrementEventTick: true,
      incrementWorkstreamEventTick: hasExplicitWsField,
      workstreamId: explicitWsId,
    };
  }
  if (
    kind === "approvals_updated" ||
    kind === "approval_req" ||
    kind === "approval_res" ||
    kind === "decision_requested" ||
    kind === "decision_answered" ||
    kind === "decision_dismissed" ||
    kind === "decisions_updated" ||
    kind === "browser_takeover_req" ||
    kind === "browser_takeover_res" ||
    kind === "browser_takeovers_updated"
  ) {
    return {
      scopes: ["inbox", "sessions"],
      incrementEventTick: true,
      incrementWorkstreamEventTick: false,
      workstreamId: null,
    };
  }
  if (kind === "jobs_updated" || kind === "draft_proposed") {
    return {
      scopes: ["inbox", "sessions", "observatory"],
      incrementEventTick: Boolean(event.sessionId),
      incrementWorkstreamEventTick: false,
      workstreamId: null,
    };
  }
  if (kind === "assistant_final" || kind === "error" || isTerminalCancel) {
    return {
      scopes: ["sessions", "workstreams", "inbox", "observatory"],
      incrementEventTick: true,
      incrementWorkstreamEventTick: hasExplicitWsField,
      workstreamId: explicitWsId,
    };
  }
  if (kind === "usage") {
    return {
      scopes: hasExplicitWsField
        ? ["sessions", "workstreams", "observatory"]
        : ["sessions", "observatory"],
      incrementEventTick: true,
      incrementWorkstreamEventTick: hasExplicitWsField,
      workstreamId: explicitWsId,
    };
  }
  if (
    kind === "tool_call" ||
    kind === "tool_result" ||
    kind === "checkpoint" ||
    kind === "user_msg" ||
    kind === "steer" ||
    kind === "rollback" ||
    kind === "child_report" ||
    kind === "turn_done"
  ) {
    return {
      scopes: ["sessions"],
      incrementEventTick: true,
      incrementWorkstreamEventTick: false,
      workstreamId: null,
    };
  }
  if (hasExplicitWsField) {
    return {
      scopes: ["sessions", "workstreams", "inbox"],
      incrementEventTick: Boolean(event.sessionId),
      incrementWorkstreamEventTick: true,
      workstreamId: explicitWsId,
    };
  }
  return {
    scopes: ["sessions", "inbox"],
    incrementEventTick: Boolean(event.sessionId),
    incrementWorkstreamEventTick: false,
    workstreamId: null,
  };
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
  const [wsDisconnectedSince, setWsDisconnectedSince] = useState<number | null>(null);
  const [showWsReconnectBanner, setShowWsReconnectBanner] = useState(false);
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

  // Live streaming deltas (coalesced at 60fps) & mid-turn step_usage / rollover push state (§6.4)
  const [liveTextBySession, setLiveTextBySession] = useState<Record<string, string>>({});
  const [liveThinkingBySession, setLiveThinkingBySession] = useState<Record<string, string>>({});
  const [liveStepUsageBySession, setLiveStepUsageBySession] = useState<Record<string, LiveStepUsage>>({});
  const [liveRolloverEvent, setLiveRolloverEvent] = useState<LiveRolloverEvent | null>(null);
  const [eventTick, setEventTick] = useState(0);
  const [takeoverEventTick, setTakeoverEventTick] = useState(0);
  const [lastEventSessionId, setLastEventSessionId] = useState<string | null>(null);
  const [workstreamEventTick, setWorkstreamEventTick] = useState(0);
  const [lastEventWorkstreamId, setLastEventWorkstreamId] = useState<string | null>(null);
  const [reconnectTick, setReconnectTick] = useState(0);
  const [sessionCheckpointTickBySession, setSessionCheckpointTickBySession] = useState<
    Record<string, number>
  >({});
  const [updateCheckTick, setUpdateCheckTick] = useState(0);
  const [webBundleStatus, setWebBundleStatus] = useState<WebBundleStatus | null>(null);
  const webBundleRollbackToastedRef = useRef(false);
  const webBundleAutoCheckKeyRef = useRef<string | null>(null);

  // Navigation (URL Hash synchronized, PR-C-1), Sidebar trees & Workbench layout
  const initialHashRouteRef = useRef<MainRoute | null | undefined>(undefined);
  if (initialHashRouteRef.current === undefined) {
    initialHashRouteRef.current =
      typeof window !== "undefined" ? hashToRoute(window.location.hash) : null;
  }
  const [route, setRoute] = useState<MainRoute>(
    () => initialHashRouteRef.current ?? { kind: "inbox" },
  );
  const [lastBotSubTab, setLastBotSubTab] = useState<BotHubSubTab>(() =>
    initialHashRouteRef.current?.kind === "bot" && initialHashRouteRef.current.subTab
      ? initialHashRouteRef.current.subTab
      : "chats",
  );
  const [highlightTurnIndex, setHighlightTurnIndex] = useState<number | null>(null);

  const [workstreamsExpanded, setWorkstreamsExpanded] = useState(true);
  const [showArchivedWorkstreams, setShowArchivedWorkstreams] = useState(false);
  const [recentExpanded, setRecentExpanded] = useState(true);
  const [showAllTempSessions, setShowAllTempSessions] = useState(false);
  const [botsExpanded, setBotsExpanded] = useState(true);
  const [projectsExpanded, setProjectsExpanded] = useState(true);
  const [expandedWorkstreamIds, setExpandedWorkstreamIds] = useState<Record<string, boolean>>({});
  const [expandedBotIds, setExpandedBotIds] = useState<Record<string, boolean>>({});
  const [expandedAllBotSessionIds, setExpandedAllBotSessionIds] = useState<Record<string, boolean>>(
    {},
  );
  const [expandedProjectIds, setExpandedProjectIds] = useState<Record<string, boolean>>({});
  const [clickedSessionSection, setClickedSessionSection] = useState<{
    sessionId: string;
    section: SidebarSection;
  } | null>(null);
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");

  const [sidebarHidden, setSidebarHidden] = useState(false);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [hubSwitcherOpen, setHubSwitcherOpen] = useState(false);
  const [switchingHub, setSwitchingHub] = useState(false);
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
  const [inspectorFocusBotId, setInspectorFocusBotId] = useState<string | null>(null);
  const [inspectorTerminalNodeId, setInspectorTerminalNodeId] = useState<string | undefined>(undefined);
  const [inspectorFilePath, setInspectorFilePath] = useState<string | null>(null);

  // Modals & Command Palette
  const [cmdkOpen, setCmdkOpen] = useState(false);
  const [createBotOpen, setCreateBotOpen] = useState(false);
  const [createProjectOpen, setCreateProjectOpen] = useState(false);
  const [createWorkstreamOpen, setCreateWorkstreamOpen] = useState(false);
  const [promoteSessionDraft, setPromoteSessionDraft] = useState<SessionSummary | null>(null);

  const hasInitialRoutedRef = useRef(Boolean(initialHashRouteRef.current));
  const hubCacheRef = useRef<HubSnapshotCache<MainRoute>>(new HubSnapshotCache<MainRoute>(12));
  const switchGuardRef = useRef<SwitchSequenceGuard>(new SwitchSequenceGuard());
  const connStateRef = useRef(connState);
  connStateRef.current = connState;
  const hubUrlRef = useRef(hubUrl);
  hubUrlRef.current = hubUrl;
  const stateSnapshotRef = useRef({
    nodes,
    bots,
    sessions,
    projects,
    workstreams,
    inbox,
    overview,
    drafts,
    cronJobs,
    activeProfile,
  });
  stateSnapshotRef.current = {
    nodes,
    bots,
    sessions,
    projects,
    workstreams,
    inbox,
    overview,
    drafts,
    cronJobs,
    activeProfile,
  };
  const knowledgeDirtyRef = useRef(false);
  const workstreamDirtyRef = useRef(false);
  const routeRef = useRef(route);
  routeRef.current = route;
  const sessionInspectorOpenPrefRef = useRef(false);
  const inspectorOpenRef = useRef(inspectorOpen);
  inspectorOpenRef.current = inspectorOpen;
  const inspectorChildSessionIdRef = useRef(inspectorChildSessionId);
  inspectorChildSessionIdRef.current = inspectorChildSessionId;
  const manualWsReconnectRef = useRef<(() => void) | null>(null);
  const wsHealthActionRef = useRef<{ pingOrReconnect: () => void } | null>(null);
  const wsConnectedRef = useRef(wsConnected);
  wsConnectedRef.current = wsConnected;
  const lastSessionWsFrameAtRef = useRef<Map<string, number>>(new Map());
  const hiddenSinceRef = useRef<number | null>(null);
  const lastFocusCatchUpAtRef = useRef<number | null>(null);
  const quitConfirmingRef = useRef(false);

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
          (next.subTab ?? cur.subTab) === cur.subTab) ||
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
            : "放弃未保存的知识库或配置修改？";
      const description = blockedByWorkstream
        ? "当前事项的共享契约或按需文档仍有未提交的编辑，离开页面或切换事项后这些修改将被清空。"
        : "编辑器中仍有未提交的编辑，切换页面或切换 Bot 后这些修改将被清空。";
      const ok = await confirm({
        title,
        description,
        confirmLabel: "放弃修改并切换",
        cancelLabel: "留在当前页",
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
    async (
      next: MainRoute,
      opts?: { highlightTurnIndex?: number | null; sidebarSection?: SidebarSection | null },
    ): Promise<boolean> => {
      const ok = await confirmLeaveUnsavedDrafts(next);
      if (!ok) return false;
      if (opts && "highlightTurnIndex" in opts) {
        setHighlightTurnIndex(opts.highlightTurnIndex ?? null);
      } else if (next.kind !== "session") {
        setHighlightTurnIndex(null);
      }
      if (next.kind === "session") {
        if (opts && "sidebarSection" in opts) {
          setClickedSessionSection(
            opts.sidebarSection
              ? { sessionId: next.sessionId, section: opts.sidebarSection }
              : null,
          );
        } else {
          setClickedSessionSection((prev) =>
            prev?.sessionId === next.sessionId ? prev : null,
          );
        }
      } else {
        setClickedSessionSection(null);
      }
      setRoute(next);
      setMobileDrawerOpen(false);
      return true;
    },
    [confirmLeaveUnsavedDrafts],
  );

  const navigateGuardedRef = useRef(navigateGuarded);
  navigateGuardedRef.current = navigateGuarded;

  // Sync active route -> URL hash without infinite loops once connected (PR-C-1)
  useEffect(() => {
    if (typeof window === "undefined" || connState !== "connected") return;
    const targetHash = routeToHash(route);
    if (window.location.hash === targetHash) return;
    if (!window.location.hash || window.location.hash === "#") {
      try {
        window.history.replaceState(null, "", targetHash);
      } catch {
        window.location.hash = targetHash;
      }
    } else {
      window.location.hash = targetHash;
    }
  }, [route, connState]);

  // Listen to browser Back/Forward hashchange and route through navigateGuarded (PR-C-1)
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onHashChange = () => {
      const parsed = hashToRoute(window.location.hash);
      if (!parsed) return;
      if (routesEqual(parsed, routeRef.current)) return;
      void navigateGuardedRef.current(parsed).then((ok) => {
        if (!ok) {
          const restoreHash = routeToHash(routeRef.current);
          if (window.location.hash !== restoreHash) {
            try {
              window.history.replaceState(null, "", restoreHash);
            } catch {
              window.location.hash = restoreHash;
            }
          }
        }
      });
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  // RightInspector state hygiene & non-session auto-collapse / session restore (PR-A-P0-4, PR-C-2)
  const routeSessionId = route.kind === "session" ? route.sessionId : null;
  const routeProjectId = route.kind === "project" ? route.projectId : null;
  const prevInspectorContextRef = useRef<{
    kind: MainRoute["kind"];
    sessionId: string | null;
    projectId: string | null;
  }>({
    kind: route.kind,
    sessionId: routeSessionId,
    projectId: routeProjectId,
  });

  useEffect(() => {
    const prev = prevInspectorContextRef.current;
    const changed =
      prev.kind !== route.kind ||
      prev.sessionId !== routeSessionId ||
      prev.projectId !== routeProjectId;
    if (!changed) return;

    prevInspectorContextRef.current = {
      kind: route.kind,
      sessionId: routeSessionId,
      projectId: routeProjectId,
    };

    // Always clear context-bound overrides on session/project/route switch so stale paths/nodes never leak
    setInspectorWorktreePath(null);
    setInspectorTerminalNodeId(undefined);
    setInspectorFilePath(null);
    setInspectorDiffRange(null);
    setInspectorDiffMode(undefined);
    setInspectorChildSessionId(null);
    setLiveRolloverEvent((prevEv) =>
      retainLiveRolloverOnRouteChange(prevEv, route.kind, routeSessionId),
    );

    if (route.kind !== "session") {
      setInspectorFocusBotId(null);
      setInspectorOpen(false);
      setInspectorMaximized(false);
    } else if (prev.kind !== "session") {
      if (sessionInspectorOpenPrefRef.current && typeof window !== "undefined" && window.innerWidth >= 900) {
        if (window.innerWidth < 1320) {
          setSidebarHidden(true);
        }
        setInspectorOpen(true);
      }
    }
  }, [route.kind, routeSessionId, routeProjectId]);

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

  // Sync Windows 11 DWM caption chrome whenever resolved theme changes (PR-C-7)
  useEffect(() => {
    void setWindowThemeChrome(resolvedTheme === "dark");
  }, [resolvedTheme]);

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

  // Authoritative session commit: updates sessions, prunes stale live streaming state for any
  // non-active session, and triggers ConversationStage reload if the active route session finished
  // (or changed during a stale-WS fallback poll).
  const reconcileFreshSessions = useCallback(
    (
      nextSessions: SessionSummary[],
      opts?: {
        prevSessionsOverride?: SessionSummary[];
        reloadOnAnyActiveSessionChange?: boolean;
      },
    ) => {
      const prevSessions = opts?.prevSessionsOverride ?? stateSnapshotRef.current.sessions;
      setSessions(nextSessions);
      setLiveTextBySession((prev) => pruneInactiveLiveSessionMap(prev, nextSessions));
      setLiveThinkingBySession((prev) => pruneInactiveLiveSessionMap(prev, nextSessions));
      setLiveStepUsageBySession((prev) => pruneInactiveLiveSessionMap(prev, nextSessions));

      const activeRouteSessionId =
        routeRef.current.kind === "session" ? routeRef.current.sessionId : null;
      const reconciliation = detectSessionReconciliationChange({
        prevSessions,
        nextSessions,
        activeRouteSessionId,
        reloadOnAnyActiveSessionChange: opts?.reloadOnAnyActiveSessionChange,
      });
      if (reconciliation.reloadSessionId) {
        setLastEventSessionId(reconciliation.reloadSessionId);
        setEventTick((t) => t + 1);
      }
    },
    [],
  );

  // Domain-scoped refresh helpers (P2-5: avoid hammering all 8 endpoints on single-entity mutations)
  const refreshSessions = useCallback(
    async (
      targetUrl?: string,
      opts?: { reloadOnAnyActiveSessionChange?: boolean },
    ) => {
      const base = (targetUrl ?? hubUrl).replace(/\/$/, "");
      try {
        const res = await hubFetch<{ sessions: SessionSummary[] }>(base, "/api/v1/sessions");
        reconcileFreshSessions(res.sessions, {
          reloadOnAnyActiveSessionChange: opts?.reloadOnAnyActiveSessionChange,
        });
      } catch {
        // ignore transient refresh failure
      }
    },
    [hubUrl, reconcileFreshSessions],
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

  const saveCurrentHubToCache = useCallback(() => {
    if (connStateRef.current !== "connected") return;
    const base = normalizeHubCacheKey(hubUrlRef.current);
    if (!base) return;
    const snap = stateSnapshotRef.current;
    hubCacheRef.current.set(base, {
      profile: snap.activeProfile,
      nodes: snap.nodes,
      bots: snap.bots,
      sessions: snap.sessions,
      projects: snap.projects,
      workstreams: snap.workstreams,
      inbox: snap.inbox,
      overview: snap.overview,
      drafts: snap.drafts,
      cronJobs: snap.cronJobs,
      lastRoute: routeRef.current,
      cachedToken: getHubApiToken(),
      updatedAt: Date.now(),
    });
  }, []);

  // Keep current Hub's lastRoute up-to-date in the per-Hub cache as the user navigates
  useEffect(() => {
    if (connState === "connected") {
      hubCacheRef.current.saveRoute(hubUrl, route);
    }
  }, [connState, hubUrl, route]);

  const refreshSecondaryAsync = useCallback(
    async (
      base: string,
      opts?: {
        explicitToken?: string | null;
        signal?: AbortSignal;
        switchSeq?: number;
      },
    ) => {
      const fetchInit: HubFetchInit = {
        ...(opts && "explicitToken" in opts ? { explicitToken: opts.explicitToken } : {}),
        ...(opts?.signal ? { signal: opts.signal } : {}),
      };
      try {
        const [oRes, dRes, cRes] = await Promise.all([
          hubFetch<ObservatoryOverview>(base, "/api/v1/observatory", fetchInit),
          hubFetch<{ drafts: SkillDraftRecord[] }>(base, "/api/v1/drafts", fetchInit),
          hubFetch<{ jobs: CronJobRecord[] }>(base, "/api/v1/cron", fetchInit),
        ]);
        if (opts?.switchSeq !== undefined && !switchGuardRef.current.isCurrent(opts.switchSeq)) {
          return;
        }
        if (normalizeHubCacheKey(hubUrlRef.current) !== normalizeHubCacheKey(base)) {
          return;
        }
        setOverview(oRes);
        setDrafts(dRes.drafts);
        setCronJobs(cRes.jobs);
        hubCacheRef.current.updateSecondary(base, {
          overview: oRes,
          drafts: dRes.drafts,
          cronJobs: cRes.jobs,
        });
      } catch {
        // Non-blocking secondary refresh errors must never disrupt primary Hub state
      }
    },
    [],
  );

  const refreshAll = useCallback(
    async (
      targetUrl?: string,
      opts?: {
        explicitToken?: string | null;
        signal?: AbortSignal;
        switchSeq?: number;
        commitStateOnError?: boolean;
        restoreRouteForHub?: boolean;
        preferredRoute?: MainRoute | null;
        profileLabel?: string;
        tokenToCache?: string | null;
        onSuccessBeforeCommit?: () => void;
      },
    ): Promise<"connected" | "auth_required" | "connection_error" | "aborted"> => {
      const base = normalizeHubCacheKey(targetUrl ?? hubUrlRef.current);
      const commitStateOnError = opts?.commitStateOnError ?? true;
      const fetchInit: HubFetchInit | undefined =
        opts && ("explicitToken" in opts || opts.signal)
          ? {
              ...("explicitToken" in opts ? { explicitToken: opts.explicitToken } : {}),
              ...(opts.signal ? { signal: opts.signal } : {}),
            }
          : undefined;
      try {
        // Single-RTT compressed `/api/v1/bootstrap` fetches all primary views + verifies auth
        const bootRes = await fetchHubBootstrap(base, fetchInit);

        if (opts?.switchSeq !== undefined && !switchGuardRef.current.isCurrent(opts.switchSeq)) {
          return "aborted";
        }
        if (opts?.signal?.aborted) {
          return "aborted";
        }

        // Commit token/URL switch atomically ONLY after target bootstrap succeeds
        opts?.onSuccessBeforeCommit?.();
        const prevCached = hubCacheRef.current.get(base);
        const nextNodes = bootRes.nodes ?? [];
        const nextBots = bootRes.bots ?? [];
        const nextSessions = bootRes.sessions ?? [];
        const nextProjects = bootRes.projects ?? [];
        const nextWorkstreams = bootRes.workstreams ?? [];
        const nextInbox = bootRes.inbox;

        setNodes(nextNodes);
        setBots(nextBots);
        reconcileFreshSessions(nextSessions, {
          ...(opts?.restoreRouteForHub ? { prevSessionsOverride: [] } : {}),
        });
        setProjects(nextProjects);
        setWorkstreams(nextWorkstreams);
        setInbox(nextInbox);
        setConnState("connected");
        setConnError(null);
        setIsFirstTimeSetup(false);

        let committedRoute: MainRoute = routeRef.current;
        if (opts?.restoreRouteForHub) {
          hasInitialRoutedRef.current = true;
          const desired = opts.preferredRoute ?? prevCached?.lastRoute ?? null;
          committedRoute = resolveSafeHubRoute<MainRoute>(desired, {
            sessions: nextSessions,
            bots: nextBots,
            projects: nextProjects,
            workstreams: nextWorkstreams,
            inbox: nextInbox,
          });
          setRoute(committedRoute);
        } else if (!hasInitialRoutedRef.current) {
          hasInitialRoutedRef.current = true;
          committedRoute = resolveSafeHubRoute<MainRoute>(null, {
            sessions: nextSessions,
            bots: nextBots,
            projects: nextProjects,
            workstreams: nextWorkstreams,
            inbox: nextInbox,
          });
          setRoute(committedRoute);
        }

        hubCacheRef.current.set(base, {
          profile: opts?.profileLabel ?? prevCached?.profile ?? stateSnapshotRef.current.activeProfile,
          nodes: nextNodes,
          bots: nextBots,
          sessions: nextSessions,
          projects: nextProjects,
          workstreams: nextWorkstreams,
          inbox: nextInbox,
          overview: prevCached?.overview ?? null,
          drafts: prevCached?.drafts ?? [],
          cronJobs: prevCached?.cronJobs ?? [],
          lastRoute: committedRoute,
          cachedToken:
            opts && "tokenToCache" in opts
              ? (opts.tokenToCache ?? null)
              : opts && "explicitToken" in opts
                ? (opts.explicitToken ?? null)
                : getHubApiToken(),
          updatedAt: Date.now(),
        });

        // Decouple heavy secondary endpoints (observatory/drafts/cron) from the blocking switch path
        void refreshSecondaryAsync(base, {
          ...(opts && "explicitToken" in opts ? { explicitToken: opts.explicitToken } : {}),
          ...(opts?.signal ? { signal: opts.signal } : {}),
          ...(opts?.switchSeq !== undefined ? { switchSeq: opts.switchSeq } : {}),
        });

        return "connected";
      } catch (err) {
        if (
          isAbortError(err) ||
          opts?.signal?.aborted ||
          (opts?.switchSeq !== undefined && !switchGuardRef.current.isCurrent(opts.switchSeq))
        ) {
          return "aborted";
        }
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
    [reconcileFreshSessions, refreshSecondaryAsync],
  );

  // Resolves a Bearer/cookie auth token for a target Hub:
  // - Cross-origin desktop clients authenticate directly via `Authorization: Bearer <token>` on
  //   `GET /api/v1/bootstrap` without redundant serial `POST /api/v1/auth/session` + `GET /api/v1/auth/status` RTTs!
  // - Same-origin browser clients exchange via `POST /api/v1/auth/session` to set the HttpOnly cookie.
  const resolveHubSwitchToken = useCallback(
    async (targetUrl: string, rawToken: string | null): Promise<string | null> => {
      const clean = rawToken?.trim() || null;
      if (!clean) return null;
      if (isCrossOriginHub(targetUrl)) {
        return clean;
      }
      return await authenticateHubSession(targetUrl, clean, { persistToken: false });
    },
    [],
  );

  const performHubSwitch = useCallback(
    async (params: {
      targetUrl: string;
      profileLabel?: string;
      resolveRawToken: () => Promise<string | null>;
      onColdSuccessExtra?: () => void;
      onWarmRevalidateSuccessExtra?: () => void;
      successToast: string;
      authRequiredToast: string;
      failureToast: string;
      closeSwitcher?: boolean;
    }): Promise<boolean> => {
      const targetUrl = normalizeHubCacheKey(params.targetUrl);
      if (!targetUrl) return false;
      if (params.closeSwitcher !== false) {
        setHubSwitcherOpen(false);
      }

      const wasConnected = connStateRef.current === "connected";
      const isSameHub = targetUrl === normalizeHubCacheKey(hubUrlRef.current);

      // Save outgoing Hub snapshot + lastRoute before mutating active Hub state
      saveCurrentHubToCache();

      const { seq, signal } = switchGuardRef.current.begin();
      const cached = hubCacheRef.current.get(targetUrl);

      // Fast path (Stale-While-Revalidate): warm Hub snapshot commits in 0ms!
      if (cached && !isSameHub) {
        const restoredRoute = resolveSafeHubRoute<MainRoute>(cached.lastRoute, {
          sessions: cached.sessions,
          bots: cached.bots,
          projects: cached.projects,
          workstreams: cached.workstreams,
          inbox: cached.inbox,
        });
        setHubApiToken(cached.cachedToken);
        if (params.profileLabel ?? cached.profile) {
          setActiveProfile(params.profileLabel ?? cached.profile!);
        }
        savePersistedHubUrl(targetUrl);
        setHubUrl(targetUrl);
        hubUrlRef.current = targetUrl;
        setNodes(cached.nodes);
        setBots(cached.bots);
        setSessions(cached.sessions);
        setProjects(cached.projects);
        setWorkstreams(cached.workstreams);
        setInbox(cached.inbox);
        setOverview(cached.overview);
        setDrafts(cached.drafts);
        setCronJobs(cached.cronJobs);
        setLiveTextBySession({});
        setLiveThinkingBySession({});
        setLiveStepUsageBySession({});
        lastSessionWsFrameAtRef.current.clear();
        setRoute(restoredRoute);
        hasInitialRoutedRef.current = true;
        setConnState("connected");
        setConnError(null);
        setIsFirstTimeSetup(false);
        setAuthEpoch((n) => n + 1);
        setSwitchingHub(true);

        try {
          let probeToken: string | null = cached.cachedToken;
          try {
            const freshRaw = await params.resolveRawToken();
            if (!switchGuardRef.current.isCurrent(seq)) return false;
            if (freshRaw) {
              probeToken = await resolveHubSwitchToken(targetUrl, freshRaw);
            }
          } catch {
            // Keep cachedToken if credential lookup fails
          }
          if (!switchGuardRef.current.isCurrent(seq)) return false;

          const status = await refreshAll(targetUrl, {
            explicitToken: probeToken,
            signal,
            switchSeq: seq,
            restoreRouteForHub: true,
            preferredRoute: routeRef.current,
            profileLabel: params.profileLabel ?? cached.profile,
            tokenToCache: probeToken,
            commitStateOnError: false,
            onSuccessBeforeCommit: () => {
              if (probeToken !== cached.cachedToken) {
                setHubApiToken(probeToken);
                setAuthEpoch((n) => n + 1);
              }
            },
          });
          if (status === "aborted" || !switchGuardRef.current.isCurrent(seq)) return false;
          if (status === "connected") {
            params.onWarmRevalidateSuccessExtra?.();
            return true;
          }
          if (status === "auth_required") {
            hubCacheRef.current.delete(targetUrl);
            setConnState("auth_required");
            setConnError(params.authRequiredToast);
            toast.error(params.authRequiredToast);
            return false;
          }
          toast.warning(`已显示缓存视图，但刷新 ${targetUrl} 失败（目标 Hub 可能离线）`);
          return false;
        } finally {
          if (switchGuardRef.current.isCurrent(seq)) {
            setSwitchingHub(false);
          }
        }
      }

      // Cold path: single-RTT compressed `/api/v1/bootstrap` with immediate loading indicator
      setSwitchingHub(true);
      setConnecting(true);
      if (!wasConnected) setConnError(null);
      try {
        let candidateToken: string | null = null;
        try {
          const rawToken = await params.resolveRawToken();
          if (!switchGuardRef.current.isCurrent(seq)) return false;
          if (rawToken) {
            candidateToken = await resolveHubSwitchToken(targetUrl, rawToken);
          }
        } catch {
          candidateToken = null;
        }
        if (!switchGuardRef.current.isCurrent(seq)) return false;

        const probeToken =
          candidateToken ?? (wasConnected && isSameHub ? getHubApiToken() : null);
        const status = await refreshAll(targetUrl, {
          explicitToken: probeToken,
          signal,
          switchSeq: seq,
          restoreRouteForHub: !isSameHub,
          profileLabel: params.profileLabel,
          tokenToCache: probeToken,
          commitStateOnError: !wasConnected,
          onSuccessBeforeCommit: () => {
            setHubApiToken(probeToken);
            if (params.profileLabel) {
              setActiveProfile(params.profileLabel);
            }
            savePersistedHubUrl(targetUrl);
            setHubUrl(targetUrl);
            hubUrlRef.current = targetUrl;
            setLiveTextBySession({});
            setLiveThinkingBySession({});
            setLiveStepUsageBySession({});
            lastSessionWsFrameAtRef.current.clear();
            setAuthEpoch((n) => n + 1);
          },
        });
        if (status === "aborted" || !switchGuardRef.current.isCurrent(seq)) return false;
        if (status === "connected") {
          params.onColdSuccessExtra?.();
          toast.success(params.successToast);
          return true;
        }
        if (status === "auth_required") {
          toast.error(params.authRequiredToast);
        } else {
          toast.error(params.failureToast);
        }
        return false;
      } catch (err) {
        if (isAbortError(err) || !switchGuardRef.current.isCurrent(seq)) return false;
        const msg = err instanceof Error ? err.message : params.failureToast;
        if (!wasConnected) {
          setConnError(msg);
        }
        toast.error(wasConnected ? `${msg}，已保留原 Hub 连接` : msg);
        return false;
      } finally {
        if (switchGuardRef.current.isCurrent(seq)) {
          setSwitchingHub(false);
          setConnecting(false);
        }
      }
    },
    [refreshAll, resolveHubSwitchToken, saveCurrentHubToCache],
  );

  // Stabilized node refresh callback so NodesView's 15s polling interval is NEVER starved by 60fps streaming (PR-A-P0-8)
  const handleRefreshNodes = useCallback(() => {
    void refreshNodes();
  }, [refreshNodes]);

  // Atomic Hub URL update handler for SettingsView: probes with isolated explicitToken BEFORE committing (PR-A-P0-8, FE-P1-6)
  const handleUpdateHubUrl = useCallback(
    async (u: string): Promise<boolean> => {
      const target = normalizeHubCacheKey(u);
      if (!target) return false;
      return await performHubSwitch({
        targetUrl: target,
        resolveRawToken: async () => (isTauriDesktop() ? await loadHubCredential(target) : null),
        onColdSuccessExtra: () => {
          setSavedHubs(saveSavedHub({ name: deriveHubDisplayName(target), hubUrl: target }));
        },
        onWarmRevalidateSuccessExtra: () => {
          setSavedHubs(saveSavedHub({ name: deriveHubDisplayName(target), hubUrl: target }));
        },
        successToast: `已切换到 ${deriveHubDisplayName(target)}`,
        authRequiredToast: `目标 Hub (${target}) 需要新的 API Token，已保留当前在线连接；如需切换请先断开连接后重新登录`,
        failureToast: `无法连接到 ${target}，已保留当前 Hub 连接与登录态`,
        closeSwitcher: false,
      });
    },
    [performHubSwitch],
  );

  // Zero-config Tauri cold-start auto-discovery + OS credential store auto-auth (P0-04, P1-03)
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
        const resolvedUrl = normalizeHubCacheKey(savedCustomUrl || info.hubUrl);
        if (resolvedUrl && resolvedUrl !== normalizeHubCacheKey(hubUrl)) {
          setHubUrl(resolvedUrl);
          hubUrlRef.current = resolvedUrl;
        }

        const firstRun =
          discovered.length === 0 && existingBookmarks.length === 0 && !savedCustomUrl;

        // First try OS credential / local profile token directly on cross-origin desktop to avoid an extra 401 RTT
        let bootToken: string | null = getHubApiToken();
        if (!bootToken && isCrossOriginHub(resolvedUrl)) {
          const keychainToken = await loadHubCredential(resolvedUrl);
          if (!cancelled && keychainToken) {
            bootToken = keychainToken;
          } else if (!cancelled) {
            const matchingProf =
              discovered.find((p) => normalizeHubCacheKey(p.hubUrl) === resolvedUrl && p.hasToken) ??
              discovered.find((p) => p.profile === info.profile && p.hasToken) ??
              discovered.find((p) => p.hasToken);
            if (matchingProf) {
              const creds = await getLocalProfileCredentials(matchingProf.profile);
              if (!cancelled && creds?.apiToken) {
                bootToken = creds.apiToken;
              }
            }
          }
        }
        if (cancelled) return;

        const firstStatus = await refreshAll(resolvedUrl, {
          ...(bootToken ? { explicitToken: bootToken, tokenToCache: bootToken } : {}),
          profileLabel: info.profile,
          onSuccessBeforeCommit: bootToken
            ? () => {
                setHubApiToken(bootToken);
                setAuthEpoch((n) => n + 1);
              }
            : undefined,
        });
        if (cancelled || firstStatus === "connected") return;

        if (firstStatus === "connection_error" && firstRun) {
          setIsFirstTimeSetup(true);
          return;
        }

        // If 401: fall back through keychain -> local profile credentials (handles stale keychain token)
        if (firstStatus === "auth_required") {
          const keychainToken = await loadHubCredential(resolvedUrl);
          if (!cancelled && keychainToken && keychainToken !== bootToken) {
            try {
              const resolvedTok = await resolveHubSwitchToken(resolvedUrl, keychainToken);
              const afterKeychain = await refreshAll(resolvedUrl, {
                explicitToken: resolvedTok,
                tokenToCache: resolvedTok,
                profileLabel: info.profile,
                onSuccessBeforeCommit: () => {
                  setHubApiToken(resolvedTok);
                  setAuthEpoch((n) => n + 1);
                },
              });
              if (afterKeychain === "connected") return;
            } catch {
              // Saved credential may be stale; fall through cleanly
            }
          }

          const matchingProf =
            discovered.find((p) => normalizeHubCacheKey(p.hubUrl) === resolvedUrl && p.hasToken) ??
            discovered.find((p) => p.profile === info.profile && p.hasToken) ??
            discovered.find((p) => p.hasToken);
          if (matchingProf) {
            const creds = await getLocalProfileCredentials(matchingProf.profile);
            if (!cancelled && creds?.apiToken && creds.apiToken !== bootToken) {
              try {
                const resolvedTok = await resolveHubSwitchToken(resolvedUrl, creds.apiToken);
                await refreshAll(resolvedUrl, {
                  explicitToken: resolvedTok,
                  tokenToCache: resolvedTok,
                  profileLabel: matchingProf.profile,
                  onSuccessBeforeCommit: () => {
                    setHubApiToken(resolvedTok);
                    setActiveProfile(matchingProf.profile);
                    setAuthEpoch((n) => n + 1);
                  },
                });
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

  // Confirm healthy React boot to disarm the 10s desktop hot-reload watchdog & load bundle status.
  useEffect(() => {
    if (!isTauriDesktop()) return;
    let cancelled = false;
    void (async () => {
      const confirmed = (await confirmWebBundleBoot()) ?? (await getWebBundleStatus());
      if (cancelled || !confirmed) return;
      setWebBundleStatus(confirmed);
      if (confirmed.lastRollbackReason && !webBundleRollbackToastedRef.current) {
        webBundleRollbackToastedRef.current = true;
        toast.warning(confirmed.lastRollbackReason, { duration: 8_000 });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Auto-follow connected Hub Web bundle when user opted in (`followHub === true`).
  useEffect(() => {
    if (!isTauriDesktop()) return;
    if (connState !== "connected" || !webBundleStatus?.followHub) return;
    const normalizedHub = normalizeHubCacheKey(hubUrl);
    if (!normalizedHub) return;
    const checkKey = `${normalizedHub}::${webBundleStatus.activeBundleId ?? "builtin"}`;
    if (webBundleAutoCheckKeyRef.current === checkKey) return;
    webBundleAutoCheckKeyRef.current = checkKey;

    let cancelled = false;
    void syncHubWebBundle(normalizedHub, getHubApiToken(), false)
      .then((res) => {
        if (cancelled) return;
        if (res.bundleStatus) {
          setWebBundleStatus(res.bundleStatus);
        }
        if (res.reloaded) {
          toast.info(res.message);
        }
      })
      .catch(() => {
        // Silent degradation if target Hub does not expose /api/v1/web-bundle/* or is temporarily unreachable
      });
    return () => {
      cancelled = true;
    };
  }, [connState, hubUrl, webBundleStatus?.followHub, webBundleStatus?.activeBundleId]);

  // Native Tauri Tray profile switching — instant cached switch + race-safe revalidation
  useEffect(() => {
    return subscribeNativeProfileSwitch(({ profile, hubUrl: nextHub }) => {
      const targetUrl = normalizeHubCacheKey(nextHub);
      void performHubSwitch({
        targetUrl,
        profileLabel: profile,
        resolveRawToken: async () => {
          const creds = await getLocalProfileCredentials(profile);
          return creds?.apiToken ?? (await loadHubCredential(targetUrl));
        },
        successToast: `已切换到 ${profile} Profile`,
        authRequiredToast: `无法切换到 ${profile} Profile（${targetUrl} 需要认证），已保留原连接`,
        failureToast: `无法切换到 ${profile} Profile（${targetUrl} 不可达），已保留原连接`,
      });
    });
  }, [performHubSwitch]);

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

  // Rollover chain folding across all sessions for ConversationStage predecessor switcher, cascading archive/delete & RightInspector child union (PR-A-P0-3, PR-C-4, FE-P1-5)
  const allFoldedChains = useMemo(() => foldRolloverChains(sessions), [sessions]);
  const fullChainIdsBySessionId = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const chain of allFoldedChains) {
      for (const id of chain.allIds) {
        map.set(id, chain.allIds);
      }
    }
    return map;
  }, [allFoldedChains]);
  const activeRolloverChain = useMemo(() => {
    if (!activeSession) return null;
    return allFoldedChains.find((c) => c.allIds.includes(activeSession.id)) ?? null;
  }, [activeSession, allFoldedChains]);
  const activeLogicalLaneKey = useMemo(
    () => resolveLogicalLaneKey(activeSession, activeRolloverChain),
    [activeSession, activeRolloverChain],
  );
  const activeRolloverSegments = useMemo(
    () => activeRolloverChain?.segments ?? (activeSession ? [activeSession] : undefined),
    [activeRolloverChain, activeSession],
  );
  const activeRolloverChainIds = useMemo(
    () => activeRolloverChain?.allIds ?? (activeSession ? [activeSession.id] : undefined),
    [activeRolloverChain, activeSession],
  );

  const childSessionsForActive = useMemo(() => {
    if (!activeSession) return [];
    const chainIdSet = new Set(activeRolloverChainIds ?? [activeSession.id]);
    const directNext = activeSession.rolledOverTo?.trim();
    if (directNext) chainIdSet.add(directNext);
    const activeLaneId = activeSession.logicalLaneId?.trim() || null;
    return sessions.filter((s) => {
      if (!s.parentSessionId || !chainIdSet.has(s.parentSessionId)) return false;
      if (chainIdSet.has(s.id)) return false;
      if (s.edgeKind === "rollover") return false;
      if (activeLaneId && s.logicalLaneId?.trim() === activeLaneId) return false;
      return true;
    });
  }, [activeSession, activeRolloverChainIds, sessions]);

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const pendingTakeoverCount = inbox?.pendingTakeovers?.length ?? 0;
  const inboxBadgeCount = inbox
    ? Math.max(
        inbox.totalCount ?? 0,
        (inbox.pendingApprovals?.length ?? 0) +
          (inbox.pendingDecisions?.length ?? 0) +
          pendingTakeoverCount +
          (inbox.pendingDrafts?.length ?? 0) +
          (inbox.offlineNodes?.length ?? 0) +
          (inbox.failedJobs?.length ?? 0),
      )
    : 0;

  // Map pending L2 approvals to sessions & workstreams for amber jump badges in Sidebar (PR-B-2, PR-C-3)
  const { pendingApprovalsByWorkstreamId, pendingApprovalSessionIds, totalWorkstreamPendingApprovals } =
    useMemo(() => {
      const wsCountMap = new Map<string, number>();
      const sessIdSet = new Set<string>();
      const sessionWsMap = new Map<string, string>();
      for (const s of sessions) {
        if (s.workstreamId) sessionWsMap.set(s.id, s.workstreamId);
      }
      for (const appr of inbox?.pendingApprovals ?? []) {
        sessIdSet.add(appr.sessionId);
        const wsId = sessionWsMap.get(appr.sessionId);
        if (wsId) {
          wsCountMap.set(wsId, (wsCountMap.get(wsId) ?? 0) + 1);
        }
      }
      let total = 0;
      for (const ws of activeWorkstreams) {
        total += wsCountMap.get(ws.id) ?? 0;
      }
      return {
        pendingApprovalsByWorkstreamId: wsCountMap,
        pendingApprovalSessionIds: sessIdSet,
        totalWorkstreamPendingApprovals: total,
      };
    }, [inbox?.pendingApprovals, sessions, activeWorkstreams]);

  // Dynamic OS Window Title synced to active route (P1-01, PR-B-2)
  useEffect(() => {
    if (connState !== "connected") {
      void setWindowTitle("连接到 Hub — Nous");
      return;
    }
    let pageTitle = "Nous";
    if (route.kind === "inbox") {
      pageTitle = inboxBadgeCount > 0 ? `待你处理 (${inboxBadgeCount}) — Nous` : "待你处理 — Nous";
    } else if (route.kind === "workstreams") {
      pageTitle = "需求与事项 — Nous";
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
      pageTitle =
        pendingTakeoverCount > 0 ? `浏览器接管 (${pendingTakeoverCount}) — Nous` : "浏览器接管 — Nous";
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
    pendingTakeoverCount,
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
        await navigateGuardedRef.current(
          { kind: "session", sessionId: res.session.id },
          { highlightTurnIndex: null },
        );
        await refreshSessions();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "创建会话失败");
      }
    },
    [confirmLeaveUnsavedDrafts, hubUrl, refreshSessions],
  );

  // Unified RightInspector open/close helpers preserving session open preference & <1320px sidebar auto-collapse (PR-A-P0-4, PR-C-2)
  const openInspectorPanel = useCallback(() => {
    if (routeRef.current.kind === "session") {
      sessionInspectorOpenPrefRef.current = true;
    }
    if (typeof window !== "undefined" && window.innerWidth >= 900 && window.innerWidth < 1320) {
      setSidebarHidden(true);
    }
    setInspectorOpen(true);
  }, []);

  const closeInspectorPanel = useCallback(() => {
    if (routeRef.current.kind === "session") {
      sessionInspectorOpenPrefRef.current = false;
    }
    setInspectorOpen(false);
    setInspectorMaximized(false);
  }, []);

  const handleOpenInspectorFile = useCallback(
    (filePath: string) => {
      setInspectorFilePath(filePath);
      setInspectorTab("files");
      openInspectorPanel();
    },
    [openInspectorPanel],
  );

  const handleClearInitialFilePath = useCallback(() => {
    setInspectorFilePath(null);
  }, []);

  const handleClearInitialFocusBotId = useCallback(() => {
    setInspectorFocusBotId(null);
  }, []);

  const handleConsumeLiveRollover = useCallback(() => {
    setLiveRolloverEvent(null);
  }, []);

  /**
   * Seamless in-place session rollover handoff (§4.3):
   * Synchronously patches `sessions` (so `activeSession` never flashes null and `activeLogicalLaneKey`
   * remains identical across Gen#N -> Gen#(N+1)), updates route + URL hash via replaceState,
   * clears stale predecessor live step usage, and triggers background session/workstream sync.
   */
  const handleSeamlessSessionRollover = useCallback(
    (
      nextSessionId: string,
      prevSessionId: string,
      meta?: {
        rolloverReason?: string | null;
        continuityBrief?: string | null;
        logicalLaneId?: string;
      },
    ) => {
      if (!nextSessionId || nextSessionId === prevSessionId) return;
      const now = Date.now();
      setSessions((prev) => {
        const prevSess = prev.find((s) => s.id === prevSessionId);
        const resolvedLaneId =
          meta?.logicalLaneId?.trim() || prevSess?.logicalLaneId?.trim() || prevSessionId;
        let hasNext = false;
        const updated = prev.map((s) => {
          if (s.id === prevSessionId) {
            return {
              ...s,
              status: "closed",
              rolledOverTo: nextSessionId,
              logicalLaneId: resolvedLaneId,
              updatedAt: now,
            };
          }
          if (s.id === nextSessionId) {
            hasNext = true;
            return {
              ...s,
              logicalLaneId: s.logicalLaneId?.trim() || resolvedLaneId,
            };
          }
          return s;
        });

        if (!hasNext && prevSess) {
          const optimisticNext: SessionSummary = {
            ...prevSess,
            id: nextSessionId,
            parentSessionId: prevSessionId,
            rootSessionId: prevSess.rootSessionId ?? prevSessionId,
            edgeKind: "rollover",
            logicalLaneId: resolvedLaneId,
            status: "running",
            turnCount: 0,
            peakContextTokens: 0,
            lastTurnContextTokens: 0,
            lastTurnInputTokens: 0,
            totalInputTokens: 0,
            totalCachedTokens: 0,
            totalOutputTokens: 0,
            rolledOverTo: null,
            latestPlan: null,
            createdAt: now,
            updatedAt: now,
          };
          return [optimisticNext, ...updated];
        }
        return updated;
      });

      setLiveStepUsageBySession((prev) => {
        if (!(prevSessionId in prev)) return prev;
        const next = { ...prev };
        delete next[prevSessionId];
        return next;
      });

      setClickedSessionSection((prev) =>
        prev?.sessionId === prevSessionId
          ? { sessionId: nextSessionId, section: prev.section }
          : prev,
      );
      setLiveRolloverEvent((prevEv) =>
        prevEv && (prevEv.toSessionId === nextSessionId || prevEv.fromSessionId === prevSessionId)
          ? null
          : prevEv,
      );

      const nextRoute: MainRoute = { kind: "session", sessionId: nextSessionId };
      setRoute(nextRoute);
      if (typeof window !== "undefined") {
        const targetHash = routeToHash(nextRoute);
        if (window.location.hash !== targetHash) {
          try {
            window.history.replaceState(null, "", targetHash);
          } catch {
            window.location.hash = targetHash;
          }
        }
      }
      void refreshSessions();
      void refreshWorkstreams();
    },
    [refreshSessions, refreshWorkstreams],
  );

  // Smart Inspector toggle: choose useful default tab based on active view (P1-06)
  const toggleInspectorSmart = useCallback(() => {
    if (inspectorOpen) {
      closeInspectorPanel();
      return;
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
    openInspectorPanel();
  }, [
    inspectorOpen,
    closeInspectorPanel,
    openInspectorPanel,
    route.kind,
    activeProject,
    activeSession,
  ]);

  // Native menu bar & tray action handler (`nous:native-action`, P1-03, PR-A-P0-7, PR-2)
  useEffect(() => {
    return subscribeNativeAction((action) => {
      if (shouldBypassNativeMenuActionForBrowserTakeover(action, document.activeElement)) {
        return;
      }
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
        // Avoid hijacking input/editor/xterm editing when triggered via CmdOrCtrl+N (PR-A-P0-7)
        if (isEditableOrTerminalElement(document.activeElement)) return;
        const targetBotId = activeBot?.id ?? bots[0]?.id;
        if (targetBotId) {
          void handleCreateSessionForBot(targetBotId);
        } else {
          void confirmLeaveUnsavedDrafts().then((ok) => {
            if (ok) setCreateBotOpen(true);
          });
        }
      } else if (action === "reload-data") {
        void refreshAll().then((st) => {
          if (st === "connected") toast.success("已同步最新数据");
        });
      } else if (action === "quit-requested") {
        // Immediately ACK receipt so Rust's 1500ms fail-safe watchdog stands down while user decides (DESKTOP-P1-1)
        void confirmQuitAck();
        if (quitConfirmingRef.current) return;
        if (!hasUnsavedDrafts()) {
          void confirmAppQuit();
          return;
        }
        quitConfirmingRef.current = true;
        void confirm({
          title: "有未保存的草稿，确定要退出 Nous 吗？",
          description: "当前编辑器仍有未保存的修改，直接退出将丢失这些更改。",
          confirmLabel: "放弃并退出",
          cancelLabel: "留在当前页",
          variant: "danger",
        })
          .then((ok) => {
            if (ok) {
              knowledgeDirtyRef.current = false;
              workstreamDirtyRef.current = false;
              void confirmAppQuit();
            }
          })
          .finally(() => {
            quitConfirmingRef.current = false;
          });
      }
    });
  }, [
    isMobileViewport,
    toggleInspectorSmart,
    activeBot,
    bots,
    handleCreateSessionForBot,
    confirmLeaveUnsavedDrafts,
    navigateGuarded,
    refreshAll,
    hasUnsavedDrafts,
    confirm,
  ]);

  // Global Platform Keyboard Shortcuts (P1-02, PR-A-P0-4, PR-A-P0-7, PR-2):
  // Cmd/Ctrl+K (Palette), Cmd/Ctrl+B (Sidebar), Cmd+. (Mac) / Ctrl+\ or Ctrl+Shift+I (Win/Linux) (Inspector),
  // Cmd/Ctrl+, (Settings), Cmd/Ctrl+N (New Session), Cmd/Ctrl+R (Desktop soft sync), Escape (close Inspector)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const targetElForGuard = e.target instanceof Element ? e.target : null;
      if (
        shouldBypassGlobalShortcutForBrowserTakeover(document.activeElement) ||
        shouldBypassGlobalShortcutForBrowserTakeover(targetElForGuard)
      ) {
        return;
      }
      if (e.key === "Escape" && inspectorOpen && !e.defaultPrevented) {
        const hasModalOpen =
          cmdkOpen ||
          createBotOpen ||
          createProjectOpen ||
          createWorkstreamOpen ||
          Boolean(
            document.querySelector(
              '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], .radix-content',
            ),
          );
        const activeEl = document.activeElement;
        const targetEl = e.target instanceof Element ? e.target : null;
        if (
          !hasModalOpen &&
          !isEditableOrTerminalElement(activeEl) &&
          !isEditableOrTerminalElement(targetEl)
        ) {
          e.preventDefault();
          closeInspectorPanel();
          return;
        }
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
        if (isEditableOrTerminalElement(document.activeElement)) return;
        e.preventDefault();
        const targetBotId = activeBot?.id ?? bots[0]?.id;
        if (targetBotId) {
          void handleCreateSessionForBot(targetBotId);
        } else {
          void confirmLeaveUnsavedDrafts().then((ok) => {
            if (ok) setCreateBotOpen(true);
          });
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
    inspectorOpen,
    cmdkOpen,
    createBotOpen,
    createProjectOpen,
    createWorkstreamOpen,
    closeInspectorPanel,
    toggleInspectorSmart,
    activeBot,
    bots,
    handleCreateSessionForBot,
    confirmLeaveUnsavedDrafts,
    navigateGuarded,
  ]);

  // Show gentle reconnect banner only when WS remains disconnected > 3000ms (PR-A-P0-8)
  useEffect(() => {
    if (connState !== "connected" || wsConnected || wsDisconnectedSince === null) {
      setShowWsReconnectBanner(false);
      return;
    }
    const elapsed = Date.now() - wsDisconnectedSince;
    if (elapsed >= 3000) {
      setShowWsReconnectBanner(true);
      return;
    }
    const timer = window.setTimeout(() => setShowWsReconnectBanner(true), 3000 - elapsed);
    return () => window.clearTimeout(timer);
  }, [connState, wsConnected, wsDisconnectedSince]);

  // Live Hub /ws/ui subscription with 60fps rAF delta coalescing, immediate plan_update in-place sync,
  // scoped durable refreshes, exponential backoff & reconnect catch-up (P2-5, PR-A-P0-8, PR-B-1)
  useEffect(() => {
    if (connState !== "connected") return;
    let closed = false;
    let ws: WebSocket | null = null;
    let activeWatchdog: WsHeartbeatWatchdog | null = null;
    let reconnectTimer: number | null = null;
    let hasOpenedOnce = false;
    let reconnectAttempt = 0;

    const pendingScopes = new Set<UiWsRefreshScope>();
    const pendingEventSessionIds = new Set<string>();
    let latestEventSessionIdInBatch: string | null = null;
    let hasSessionEventTickInBatch = false;

    const pendingEventWorkstreamIds = new Set<string>();
    let latestEventWorkstreamIdInBatch: string | null = null;
    let hasWorkstreamEventTickInBatch = false;
    let hasWildcardWorkstreamInBatch = false;

    const durableRefresh = createDebouncedScheduler(() => {
      if (closed) return;

      if (hasSessionEventTickInBatch) {
        const activeInspectedChildId = inspectorOpenRef.current
          ? inspectorChildSessionIdRef.current
          : null;
        const currentRouteSessionId =
          routeRef.current.kind === "session" ? routeRef.current.sessionId : null;
        const routeHit = Boolean(
          currentRouteSessionId && pendingEventSessionIds.has(currentRouteSessionId),
        );
        const childHit = Boolean(
          activeInspectedChildId &&
            activeInspectedChildId !== currentRouteSessionId &&
            pendingEventSessionIds.has(activeInspectedChildId),
        );
        const resolvedEventSid = routeHit
          ? currentRouteSessionId
          : childHit
            ? activeInspectedChildId
            : latestEventSessionIdInBatch;
        pendingEventSessionIds.clear();
        latestEventSessionIdInBatch = null;
        hasSessionEventTickInBatch = false;

        if (routeHit && childHit && activeInspectedChildId) {
          pendingEventSessionIds.add(activeInspectedChildId);
          latestEventSessionIdInBatch = activeInspectedChildId;
          hasSessionEventTickInBatch = true;
          durableRefresh.schedule();
        }

        setLastEventSessionId(resolvedEventSid);
        setEventTick((t) => t + 1);
      } else {
        pendingEventSessionIds.clear();
        latestEventSessionIdInBatch = null;
      }

      if (hasWorkstreamEventTickInBatch) {
        const currentRouteWorkstreamId =
          routeRef.current.kind === "workstream" ? routeRef.current.workstreamId : null;
        const resolvedWsId = hasWildcardWorkstreamInBatch
          ? null
          : currentRouteWorkstreamId && pendingEventWorkstreamIds.has(currentRouteWorkstreamId)
            ? currentRouteWorkstreamId
            : latestEventWorkstreamIdInBatch;
        pendingEventWorkstreamIds.clear();
        latestEventWorkstreamIdInBatch = null;
        hasWorkstreamEventTickInBatch = false;
        hasWildcardWorkstreamInBatch = false;

        setLastEventWorkstreamId(resolvedWsId);
        setWorkstreamEventTick((t) => t + 1);
      } else {
        pendingEventWorkstreamIds.clear();
        latestEventWorkstreamIdInBatch = null;
        hasWildcardWorkstreamInBatch = false;
      }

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
      if (scopes.has("projects")) void refreshProjects();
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

    const stepUsageBatcher = createRafDeltaBatcher<LiveStepUsage>((batch) => {
      if (closed || batch.length === 0) return;
      const latestBySession: Record<string, LiveStepUsage> = {};
      for (const item of batch) {
        latestBySession[item.sessionId] = item;
      }
      setLiveStepUsageBySession((prev) => ({ ...prev, ...latestBySession }));
    });

    const clearSessionLiveStepUsage = (sid: string) => {
      stepUsageBatcher.flushNow();
      setLiveStepUsageBySession((prev) => {
        if (!(sid in prev)) return prev;
        const next = { ...prev };
        delete next[sid];
        return next;
      });
    };

    const handleDisconnect = (disconnectedSocket: WebSocket) => {
      if (ws !== disconnectedSocket) return;
      ws = null;
      activeWatchdog?.stop();
      activeWatchdog = null;
      setWsConnected(false);
      if (!closed) {
        setWsDisconnectedSince((prev) => prev ?? Date.now());
        const delay = nextWsReconnectDelayMs(reconnectAttempt);
        reconnectAttempt += 1;
        reconnectTimer = window.setTimeout(connect, delay);
      }
    };

    const connect = () => {
      if (closed) return;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      activeWatchdog?.stop();
      activeWatchdog = null;
      const wsToken = isCrossOriginHub(hubUrl) ? getHubApiToken() : null;
      const socket = new WebSocket(toWsUrl(hubUrl, "/ws/ui", wsToken));
      ws = socket;
      const watchdog = createWsHeartbeatWatchdog({
        ws: socket,
        onTimeoutClose: () => {
          handleDisconnect(socket);
        },
      });
      activeWatchdog = watchdog;
      socket.onopen = () => {
        if (closed || ws !== socket) return;
        const wasReconnect = hasOpenedOnce;
        hasOpenedOnce = true;
        reconnectAttempt = 0;
        setWsConnected(true);
        setWsDisconnectedSince(null);
        setShowWsReconnectBanner(false);
        watchdog.start();
        if (wasReconnect) {
          deltaBatcher.cancel();
          stepUsageBatcher.cancel();
          setLiveTextBySession({});
          setLiveThinkingBySession({});
          setLiveStepUsageBySession({});
          setReconnectTick((t) => t + 1);
          void refreshAll();
        }
      };
      socket.onclose = () => {
        handleDisconnect(socket);
      };
      socket.onmessage = (msg) => {
        if (closed || ws !== socket) return;
        try {
          type EphemeralInner = {
            type?: string;
            text?: string;
            inputTokens?: number;
            cachedTokens?: number;
            uncachedInputTokens?: number;
            outputTokens?: number;
            currentContextTokens?: number;
            turnIndex?: number;
            stepIndex?: number;
          };
          const parsed = JSON.parse(String(msg.data)) as {
            type?: string;
            scope?: string;
            event?: {
              type?: string;
              supportsPing?: boolean;
              sessionId?: string;
              workstreamId?: string | null;
              rootSessionId?: string;
              turnIndex?: number;
              createdAt?: number;
              timestamp?: number;
              kind?: string;
              payload?: {
                state?: string;
                workstreamId?: string | null;
                toolName?: string;
                summary?: string;
                removed?: boolean;
                snapshot?: SessionPlanSnapshot | null;
                entries?: SessionPlanSnapshot["entries"];
                planId?: string;
                markdown?: string;
                source?: SessionPlanSnapshot["source"];
                fromSessionId?: string;
                toSessionId?: string;
                successorSessionId?: string;
                logicalLaneId?: string;
                generationIndex?: number;
                rolloverReason?: string | null;
                reason?: string | null;
                continuityBrief?: string | null;
                rolloverCount?: number;
                rootSessionId?: string;
                takeoverId?: string;
                decisionId?: string;
                title?: string;
                question?: string;
                id?: string;
                nodeId?: string;
                profileId?: string;
                leaseId?: string;
                origin?: string;
                status?: string;
                hintUrl?: string;
                botName?: string;
              };
              delta?: EphemeralInner;
              event?: EphemeralInner;
            };
          };
          if (watchdog.noteFrame(parsed)) {
            return;
          }
          if (parsed.scope === "system") {
            return;
          }
          if (parsed.event?.sessionId) {
            lastSessionWsFrameAtRef.current.set(parsed.event.sessionId, Date.now());
          }
          if (parsed.scope === "ephemeral" && parsed.event?.sessionId) {
            const sid = parsed.event.sessionId;
            const inner = parsed.event.delta ?? parsed.event.event;
            if (inner?.type === "text_delta" && inner.text) {
              deltaBatcher.push({ sessionId: sid, kind: "text", text: inner.text });
            } else if (inner?.type === "thinking_delta" && inner.text) {
              deltaBatcher.push({ sessionId: sid, kind: "thinking", text: inner.text });
            } else if (inner?.type === "step_usage") {
              const inputTokens = Number.isFinite(inner.inputTokens) ? Number(inner.inputTokens) : 0;
              const cachedTokens = Number.isFinite(inner.cachedTokens) ? Number(inner.cachedTokens) : 0;
              const uncachedInputTokens = Number.isFinite(inner.uncachedInputTokens)
                ? Number(inner.uncachedInputTokens)
                : Math.max(0, inputTokens - cachedTokens);
              const outputTokens = Number.isFinite(inner.outputTokens) ? Number(inner.outputTokens) : 0;
              const currentContextTokens = Number.isFinite(inner.currentContextTokens)
                ? Number(inner.currentContextTokens)
                : 0;
              stepUsageBatcher.push({
                sessionId: sid,
                ...(parsed.event.rootSessionId ? { rootSessionId: parsed.event.rootSessionId } : {}),
                inputTokens,
                cachedTokens,
                uncachedInputTokens,
                outputTokens,
                currentContextTokens,
                ...(typeof inner.turnIndex === "number" ? { turnIndex: inner.turnIndex } : {}),
                ...(typeof inner.stepIndex === "number" ? { stepIndex: inner.stepIndex } : {}),
                updatedAt:
                  typeof parsed.event.timestamp === "number" ? parsed.event.timestamp : Date.now(),
              });
            }
          } else if (parsed.scope === "durable") {
            const sid = parsed.event?.sessionId;
            const kind = parsed.event?.kind;
            const classification = classifyDurableWsEvent(parsed.event ?? {});

            for (const scope of classification.scopes) {
              pendingScopes.add(scope);
            }
            if (classification.incrementEventTick) {
              hasSessionEventTickInBatch = true;
              if (sid) {
                pendingEventSessionIds.add(sid);
                latestEventSessionIdInBatch = sid;
              }
            }
            if (classification.incrementWorkstreamEventTick) {
              hasWorkstreamEventTickInBatch = true;
              if (classification.workstreamId) {
                pendingEventWorkstreamIds.add(classification.workstreamId);
                latestEventWorkstreamIdInBatch = classification.workstreamId;
              } else {
                hasWildcardWorkstreamInBatch = true;
              }
            }

            // Immediate zero-debounce in-place update for live Plan Bar & sidebar progress (PR-B-1)
            if (kind === "plan_update" && sid) {
              const rawPayload = parsed.event?.payload;
              const nextSnapshot: SessionPlanSnapshot | null =
                rawPayload?.removed === true
                  ? null
                  : rawPayload?.snapshot !== undefined
                    ? rawPayload.snapshot
                    : Array.isArray(rawPayload?.entries) && rawPayload.entries.length > 0
                      ? {
                          ...(rawPayload.planId ? { planId: rawPayload.planId } : {}),
                          entries: rawPayload.entries,
                          ...(rawPayload.markdown ? { markdown: rawPayload.markdown } : {}),
                          source: rawPayload.source ?? "acp",
                          turnIndex: parsed.event?.turnIndex ?? 0,
                          updatedAt: parsed.event?.createdAt ?? Date.now(),
                        }
                      : null;
              setSessions((prev) => {
                let changed = false;
                const next = prev.map((s) => {
                  if (s.id !== sid) return s;
                  changed = true;
                  return { ...s, latestPlan: nextSnapshot };
                });
                return changed ? next : prev;
              });
              durableRefresh.schedule();
              return;
            }

            const isTerminalCancel =
              kind === "cancelled" ||
              (kind === "job_state" && parsed.event?.payload?.state === "cancelled");
            if (
              sid &&
              (kind === "usage" ||
                kind === "turn_done" ||
                kind === "assistant_final" ||
                kind === "error" ||
                isTerminalCancel ||
                kind === "session_deleted" ||
                kind === "session_rolled_over")
            ) {
              clearSessionLiveStepUsage(sid);
            }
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

            if (kind === "session_rolled_over") {
              const rawPayload = parsed.event?.payload;
              const fromSessionId = rawPayload?.fromSessionId || sid || "";
              const toSessionId =
                rawPayload?.toSessionId || rawPayload?.successorSessionId || "";
              const activeRouteSessionId =
                routeRef.current.kind === "session" ? routeRef.current.sessionId : null;
              if (
                toSessionId &&
                activeRouteSessionId &&
                (sid === activeRouteSessionId || fromSessionId === activeRouteSessionId)
              ) {
                setLiveRolloverEvent({
                  fromSessionId: fromSessionId || activeRouteSessionId,
                  toSessionId,
                  ...(rawPayload?.logicalLaneId ? { logicalLaneId: rawPayload.logicalLaneId } : {}),
                  ...(typeof rawPayload?.generationIndex === "number"
                    ? { generationIndex: rawPayload.generationIndex }
                    : {}),
                  rolloverReason: rawPayload?.rolloverReason ?? rawPayload?.reason ?? null,
                  continuityBrief: rawPayload?.continuityBrief ?? null,
                  ...(typeof rawPayload?.rolloverCount === "number"
                    ? { rolloverCount: rawPayload.rolloverCount }
                    : {}),
                  timestamp: parsed.event?.createdAt ?? Date.now(),
                });
              }
              durableRefresh.schedule();
              return;
            }

            if (kind === "approval_req") {
              const summary = parsed.event?.payload?.summary || parsed.event?.payload?.toolName || "高危操作";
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
            } else if (kind === "decision_requested") {
              const payload = parsed.event?.payload;
              const titleText = String(payload?.title || "Bot 需要你做决策");
              const questionText = String(payload?.question || titleText);
              toast.info("Bot 发起结构化决策请求", {
                description: questionText.slice(0, 110),
                action: {
                  label: "立即查看",
                  onClick: () =>
                    void navigateGuardedRef.current(
                      sid ? { kind: "session", sessionId: sid } : { kind: "inbox" },
                    ),
                },
              });
              if (isTauriDesktop() || document.hidden) {
                void sendNativeNotification("Nous · 待你决策", questionText.slice(0, 120));
              }
            } else if (kind === "browser_takeover_req") {
              setTakeoverEventTick((t) => t + 1);
              const payload = parsed.event?.payload;
              const takeoverId =
                typeof payload?.takeoverId === "string"
                  ? payload.takeoverId
                  : typeof payload?.id === "string"
                    ? payload.id
                    : undefined;
              const targetNodeId = typeof payload?.nodeId === "string" ? payload.nodeId : undefined;
              const targetProfileId =
                typeof payload?.profileId === "string" ? payload.profileId : undefined;
              const targetLeaseId = typeof payload?.leaseId === "string" ? payload.leaseId : undefined;
              const reasonText = String(payload?.reason || "Bot 请求你接管浏览器完成登录或验证");
              if (payload?.origin !== "human_interrupt") {
                toast.warning("Bot 请求你接管浏览器", {
                  description: `${targetProfileId ? `[${targetProfileId}] ` : ""}${reasonText}`.slice(
                    0,
                    110,
                  ),
                  action: {
                    label: "立即接管",
                    onClick: () =>
                      void navigateGuardedRef.current({
                        kind: "browser",
                        ...(targetNodeId ? { nodeId: targetNodeId } : {}),
                        ...(targetProfileId ? { profileId: targetProfileId } : {}),
                        ...(targetLeaseId ? { leaseId: targetLeaseId } : {}),
                        ...(takeoverId ? { takeoverId } : {}),
                        mode: "interactive",
                      }),
                  },
                });
                if (isTauriDesktop() || document.hidden) {
                  void sendNativeNotification(
                    "Nous · 浏览器待你接管",
                    `${targetProfileId ? `[${targetProfileId}] ` : ""}${reasonText}`.slice(0, 120),
                  );
                }
              }
            } else if (kind === "browser_takeover_res" || kind === "browser_takeovers_updated") {
              setTakeoverEventTick((t) => t + 1);
            } else if (sid && (kind === "checkpoint" || kind === "rollback")) {
              setSessionCheckpointTickBySession((prev) => ({
                ...prev,
                [sid]: (prev[sid] ?? 0) + 1,
              }));
            }
            durableRefresh.schedule();
          }
        } catch {
          watchdog.noteFrame(null);
        }
      };
    };

    manualWsReconnectRef.current = () => {
      if (closed) return;
      reconnectAttempt = 0;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      activeWatchdog?.stop();
      activeWatchdog = null;
      const prevSocket = ws;
      ws = null;
      prevSocket?.close();
      connect();
    };

    wsHealthActionRef.current = {
      pingOrReconnect: () => {
        if (closed) return;
        if (ws && ws.readyState === WebSocket.OPEN && activeWatchdog) {
          activeWatchdog.sendPingNow();
          return;
        }
        if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
          manualWsReconnectRef.current?.();
        }
      },
    };

    connect();
    return () => {
      closed = true;
      manualWsReconnectRef.current = null;
      wsHealthActionRef.current = null;
      activeWatchdog?.stop();
      activeWatchdog = null;
      durableRefresh.cancel();
      deltaBatcher.cancel();
      stepUsageBatcher.cancel();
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
    refreshProjects,
    refreshObservatory,
  ]);

  // Foreground catch-up (`visibilitychange`, `focus`, `online`): probe/reconnect `/ws/ui` and
  // reconcile session state after backgrounding (>5s) or while any session appears running.
  useEffect(() => {
    if (connState !== "connected") return;

    const runCatchUp = (trigger: "visible" | "focus" | "online") => {
      const now = Date.now();
      const hasActive = stateSnapshotRef.current.sessions.some((s) =>
        isSessionTurnActive(s.status),
      );
      const decision = evaluateForegroundCatchUp({
        trigger,
        now,
        hiddenSince: hiddenSinceRef.current,
        lastFocusCatchUpAt: lastFocusCatchUpAtRef.current,
        hasActiveSession: hasActive,
        wsConnected: wsConnectedRef.current,
      });
      if (trigger === "visible") {
        hiddenSinceRef.current = null;
      }
      lastFocusCatchUpAtRef.current = decision.nextLastFocusAt;
      if (decision.shouldPingOrReconnect) {
        wsHealthActionRef.current?.pingOrReconnect();
      }
      if (decision.shouldRefreshAll) {
        void refreshAll();
      } else if (decision.shouldRefreshSessions) {
        void refreshSessions(undefined, { reloadOnAnyActiveSessionChange: true });
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        hiddenSinceRef.current = hiddenSinceRef.current ?? Date.now();
        return;
      }
      if (document.visibilityState === "visible") {
        runCatchUp("visible");
      }
    };
    const onFocus = () => runCatchUp("focus");
    const onOnline = () => runCatchUp("online");

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("focus", onFocus);
    window.addEventListener("online", onOnline);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("online", onOnline);
    };
  }, [connState, refreshAll, refreshSessions]);

  // Low-frequency fallback reconciliation while any session is active (`running` / `checkpointing`
  // / `awaiting_approval`): heals UI even if `/ws/ui` goes silently half-open without firing `onclose`.
  const hasAnyActiveSession = useMemo(
    () => sessions.some((s) => isSessionTurnActive(s.status)),
    [sessions],
  );
  useEffect(() => {
    if (connState !== "connected" || !hasAnyActiveSession) return;
    const timer = window.setInterval(() => {
      const activeRouteSessionId =
        routeRef.current.kind === "session" ? routeRef.current.sessionId : null;
      if (
        shouldReconcileStaleRunningSessions({
          sessions: stateSnapshotRef.current.sessions,
          activeRouteSessionId,
          lastWsFrameAtBySession: lastSessionWsFrameAtRef.current,
          now: Date.now(),
        })
      ) {
        void refreshSessions(undefined, { reloadOnAnyActiveSessionChange: true });
      }
    }, RUNNING_SESSION_RECONCILE_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [connState, hasAnyActiveSession, refreshSessions]);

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
            const storeName = credentialStoreName();
            toast.error(
              `已连接 Hub，但保存凭据到${storeName}失败：${credRes.error ?? `请检查系统凭据权限或解锁${storeName}`}`,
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
      // Also check OS credential store before probing if desktop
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
    const targetUrl = normalizeHubCacheKey(profileSummary.hubUrl);
    const wasConnected = connStateRef.current === "connected";
    await performHubSwitch({
      targetUrl,
      profileLabel: profileSummary.profile,
      resolveRawToken: async () => {
        const creds = await getLocalProfileCredentials(profileSummary.profile);
        return creds?.apiToken ?? (await loadHubCredential(targetUrl));
      },
      successToast: `已切换到本机 ${profileSummary.profile} Profile`,
      authRequiredToast: wasConnected
        ? `切换 ${profileSummary.profile} 需要重新认证，已保留原 Hub 连接`
        : `切换 ${profileSummary.profile} 需要认证，请检查该 Profile 的 Token`,
      failureToast: wasConnected
        ? `切换 ${profileSummary.profile} 失败，已保留原 Hub 连接`
        : `切换 ${profileSummary.profile} 失败，请检查该 Profile 的 Hub 状态`,
    });
  }

  async function handleConnectSavedHub(bookmark: SavedHubBookmark) {
    const targetUrl = normalizeHubCacheKey(bookmark.hubUrl);
    const wasConnected = connStateRef.current === "connected";
    await performHubSwitch({
      targetUrl,
      profileLabel: bookmark.profile,
      resolveRawToken: async () => (isTauriDesktop() ? await loadHubCredential(targetUrl) : null),
      onColdSuccessExtra: () => {
        setSavedHubs(saveSavedHub({ ...bookmark, hubUrl: targetUrl, lastConnectedAt: Date.now() }));
      },
      onWarmRevalidateSuccessExtra: () => {
        setSavedHubs(saveSavedHub({ ...bookmark, hubUrl: targetUrl, lastConnectedAt: Date.now() }));
      },
      successToast: `已切换到 ${bookmark.name}`,
      authRequiredToast: `${bookmark.name} 需要重新认证，请先断开连接或输入新的 API Token`,
      failureToast: wasConnected
        ? `切换到 ${bookmark.name} 失败，已保留原 Hub 连接`
        : `切换到 ${bookmark.name} 失败，请检查目标 Hub 状态`,
    });
  }

  async function handleDisconnect() {
    setHubSwitcherOpen(false);
    const ok = await confirmLeaveUnsavedDrafts();
    if (!ok) return;
    switchGuardRef.current.cancel();
    hubCacheRef.current.delete(hubUrl);
    setSwitchingHub(false);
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

  async function handleArchiveSession(sess: SessionSummary, chainAllIds?: readonly string[]) {
    const nextArchived = !sess.archived;
    const rawIds = fullChainIdsBySessionId.get(sess.id) ?? chainAllIds ?? [sess.id];
    const targetIds = [...new Set(rawIds.length > 0 ? rawIds : [sess.id])];
    try {
      const results = await Promise.allSettled(
        targetIds.map((id) =>
          hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(id)}`, {
            method: "PATCH",
            body: JSON.stringify({ archived: nextArchived }),
          }),
        ),
      );
      const failures = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      if (failures.length === targetIds.length) {
        throw failures[0]!.reason;
      }
      if (failures.length > 0) {
        toast.warning(
          nextArchived
            ? `已归档 ${targetIds.length - failures.length}/${targetIds.length} 段会话`
            : `已取消归档 ${targetIds.length - failures.length}/${targetIds.length} 段会话`,
        );
      } else {
        const suffix = targetIds.length > 1 ? `（共 ${targetIds.length} 段滚新历史）` : "";
        toast.success(nextArchived ? `已归档会话${suffix}` : `已取消归档${suffix}`);
      }
      if (nextArchived && route.kind === "session" && targetIds.includes(route.sessionId)) {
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

  async function handleDeleteSession(sess: SessionSummary, chainAllIds?: readonly string[]) {
    const botName = botById.get(sess.botId)?.name;
    const title = getSessionDisplayTitle(sess, botName);
    const rawIds = fullChainIdsBySessionId.get(sess.id) ?? chainAllIds ?? [sess.id];
    const targetIds = [...new Set(rawIds.length > 0 ? rawIds : [sess.id])];
    const ok = await confirm({
      title:
        targetIds.length > 1
          ? `永久删除会话「${title}」（含 ${targetIds.length} 段滚新历史）？`
          : `永久删除会话「${title}」？`,
      description:
        targetIds.length > 1
          ? `删除后将一并清除该滚新链的全部 ${targetIds.length} 段历史消息记录，操作不可恢复。`
          : "删除后将清除该会话及其历史消息记录，操作不可恢复。",
      confirmLabel: "永久删除",
      variant: "danger",
    });
    if (!ok) return;
    try {
      // Delete tail-to-root so successor pointers clear cleanly without resurrecting prior segments (FE-P1-5)
      let deletedCount = 0;
      let lastError: unknown = null;
      for (const id of [...targetIds].reverse()) {
        try {
          await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(id)}`, {
            method: "DELETE",
          });
          deletedCount += 1;
        } catch (err) {
          lastError = err;
        }
      }
      if (deletedCount === 0 && lastError) {
        throw lastError;
      }
      if (deletedCount < targetIds.length) {
        toast.warning(`已删除 ${deletedCount}/${targetIds.length} 段会话`);
      } else {
        toast.success(
          targetIds.length > 1 ? `已删除会话（共 ${targetIds.length} 段滚新历史）` : "已删除会话",
        );
      }
      if (route.kind === "session" && targetIds.includes(route.sessionId)) {
        void navigateGuarded({ kind: "inbox" });
      }
      await refreshSessions();
      await refreshInbox();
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
    if (ctx?.focusBotId !== undefined) {
      setInspectorFocusBotId(ctx.focusBotId ?? null);
    }
    if (ctx?.nodeId) {
      setInspectorTerminalNodeId(ctx.nodeId);
    }
    if (ctx?.filePath !== undefined) {
      setInspectorFilePath(ctx.filePath);
    }
    openInspectorPanel();
  }

  // Non-archived sessions folded along `rolledOverTo` chains (matching BotHub's session count 100%, PR-A-P0-3, PR-C-3, FE-P1-5)
  const nonArchivedSessions = useMemo(
    () =>
      sessions
        .filter((s) => !s.archived)
        .sort(
          (a, b) =>
            Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt - a.updatedAt,
        ),
    [sessions],
  );
  const foldedNonArchivedChains = useMemo(
    () => filterActiveFoldedChains(foldRolloverChains(nonArchivedSessions)),
    [nonArchivedSessions],
  );
  // Unbound ("临时对话") chains: strictly `workstreamId == null` and non-closed tail
  const tempSessionChains = useMemo(
    () =>
      foldedNonArchivedChains.filter(
        (c) => !c.latest.workstreamId && c.latest.status !== "closed",
      ),
    [foldedNonArchivedChains],
  );
  // Active non-archived sessions (passed to NeedsYouView)
  const visibleSessions = useMemo(
    () => nonArchivedSessions.filter((s) => s.status !== "closed"),
    [nonArchivedSessions],
  );

  // Determine the single owning sidebar section for the currently active session so a session is NEVER double-highlighted (PR-C-3)
  const effectiveHighlightedSection = useMemo<SidebarSection | null>(() => {
    if (route.kind !== "session" || !activeSession) return null;
    if (clickedSessionSection && clickedSessionSection.sessionId === activeSession.id) {
      return clickedSessionSection.section;
    }
    if (
      activeSession.workstreamId &&
      activeWorkstreams.some((w) => w.id === activeSession.workstreamId)
    ) {
      return "workstream";
    }
    if (
      !activeSession.workstreamId &&
      tempSessionChains.some((c) => c.allIds.includes(activeSession.id))
    ) {
      return "temp";
    }
    return "bot";
  }, [route.kind, activeSession, clickedSessionSection, activeWorkstreams, tempSessionChains]);

  // Booting splash
  if (connState === "booting") {
    return (
      <div
        {...macDragRegionProps(isMacOverlay)}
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
        <Toaster
          position="top-right"
          offset={{ top: 56, right: 16 }}
          theme={resolvedTheme}
          richColors
        />
        <ConnectHubScreen
          hubUrl={hubUrl}
          mode={connState}
          errorDetail={connError}
          connecting={connecting}
          theme={resolvedTheme}
          isDesktop={isTauriDesktop()}
          isMacOverlay={isMacOverlay}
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

  const navigateAndCloseDrawer = (
    next: MainRoute,
    opts?: { sidebarSection?: SidebarSection | null },
  ) => {
    void navigateGuarded(next, opts);
  };

  const renderPlanMiniBadge = (sess: SessionSummary) => {
    if (
      sess.status !== "running" &&
      sess.status !== "checkpointing" &&
      sess.status !== "awaiting_approval"
    ) {
      return null;
    }
    const planSummary = summarizeSessionPlan(sess.latestPlan, sess.status);
    if (!planSummary || planSummary.allCompleted) return null;
    return (
      <span
        className="ui-badge ui-badge-accent mono"
        style={{
          padding: "0 4px",
          fontSize: 10,
          flexShrink: 0,
          fontVariantNumeric: "tabular-nums",
        }}
        title={
          planSummary.currentEntry
            ? `任务进度 ${planSummary.badgeText} · ${planSummary.currentEntry.activeForm || planSummary.currentEntry.content}`
            : `任务进度 ${planSummary.badgeText}`
        }
      >
        {planSummary.badgeText}
      </span>
    );
  };

  const renderSessionChainRow = (
    chain: FoldedSessionChain<SessionSummary>,
    opts: { section: SidebarSection; showBotBadge?: boolean; indent?: number },
  ) => {
    const sess = chain.latest;
    const active =
      route.kind === "session" &&
      effectiveHighlightedSection === opts.section &&
      chain.allIds.includes(route.sessionId);
    const botName = botById.get(sess.botId)?.name;
    const title = getSessionDisplayTitle(sess, botName);
    const isRenaming = renamingSessionId === sess.id;
    const statusMeta = getSessionStatusMeta(sess.status);
    const showStatusDot =
      sess.status === "running" ||
      sess.status === "awaiting_approval" ||
      sess.status === "checkpointing" ||
      sess.status === "paused" ||
      sess.status === "interrupted_unknown" ||
      sess.status === "closed";

    const rolloverBadge = formatRolloverBadge(chain.rolloverCount);

    return (
      <div
        key={`${opts.section}-${chain.logicalLaneId}`}
        className="sidebar-session-row"
        data-active={active}
        style={{ paddingLeft: opts.indent ?? 0 }}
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
              onClick={() =>
                navigateAndCloseDrawer(
                  { kind: "session", sessionId: sess.id },
                  { sidebarSection: opts.section },
                )
              }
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
              title={
                chain.rolloverCount > 0
                  ? `${title} · ${statusMeta.label} · Gen#${chain.generationIndex} (${rolloverBadge})`
                  : `${title} · ${statusMeta.label}`
              }
            >
              {sess.pinned ? (
                <Pin size={11} style={{ flexShrink: 0, color: "var(--accent-primary)" }} />
              ) : showStatusDot ? (
                <span
                  className={`status-dot ${statusMeta.dotClass}`}
                  style={{ flexShrink: 0 }}
                  title={statusMeta.label}
                />
              ) : (
                <MessageSquare size={11} style={{ flexShrink: 0, opacity: 0.7 }} />
              )}
              {sess.pinned && showStatusDot && sess.status !== "closed" && (
                <span
                  className={`status-dot ${statusMeta.dotClass}`}
                  style={{ flexShrink: 0 }}
                  title={statusMeta.label}
                />
              )}
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1 }}>
                {title}
              </span>
              {renderPlanMiniBadge(sess)}
              {chain.rolloverCount > 0 && (
                <span
                  className="ui-badge mono"
                  style={{ padding: "0 4px", fontSize: 10, flexShrink: 0 }}
                  title={`同 Bot 上下文滚新 ${chain.rolloverCount} 次 · 当前 Gen#${chain.generationIndex}（共 ${chain.segmentCount} 代会话）`}
                >
                  {rolloverBadge}
                </span>
              )}
              {opts.showBotBadge && botName && (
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
                  void handleArchiveSession(sess, chain.allIds);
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
                  void handleDeleteSession(sess, chain.allIds);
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
  const centerTopBarLeftInset = 0;
  const visibleTempChains = showAllTempSessions
    ? tempSessionChains
    : tempSessionChains.slice(0, 6);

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
      {/* Top 48px Brand + Multi-Hub Switcher Popover + Theme/Collapse controls (P1-01, P1-03, PR-C-2) */}
      <div
        className="nous-topbar"
        {...macDragRegionProps(isMacOverlay)}
        style={{
          paddingLeft: isMacOverlay ? 78 : 10,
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
              <NousBrandMark size={22} title="Nous" />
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
              {switchingHub ? (
                <Loader2
                  size={12}
                  className="nous-spin"
                  style={{ color: "var(--accent-primary)", flexShrink: 0 }}
                  aria-label="正在切换 Hub"
                />
              ) : (
                <ChevronDown size={12} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
              )}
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

      {/* Top Pinned Non-Scrolling Navigation (Search, 待你处理, 需求 / Workstreams) (PR-C-3) */}
      <div
        style={{
          padding: "8px 8px 8px",
          flexShrink: 0,
          display: "flex",
          flexDirection: "column",
          gap: 4,
          borderBottom: "1px solid var(--border-hairline)",
        }}
      >
        <button
          id="cmdk-trigger-btn"
          type="button"
          onClick={() => setCmdkOpen(true)}
          style={{
            width: "100%",
            height: 32,
            padding: "0 10px",
            borderRadius: "var(--radius-sm)",
            border: "1px solid var(--border-hairline)",
            background: "var(--bg-surface)",
            color: "var(--text-muted)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            fontSize: 12.5,
            cursor: "pointer",
            marginBottom: 2,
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

        {/* 待你处理 (Needs You Unified Inbox) */}
        <button
          id="nav-inbox"
          type="button"
          className="sidebar-nav-item"
          data-active={route.kind === "inbox"}
          style={{ padding: "6px 10px" }}
          onClick={() => navigateAndCloseDrawer({ kind: "inbox" })}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <Inbox size={15} />
            <span>待你处理</span>
          </span>
          {inboxBadgeCount > 0 && <span className="ui-badge ui-badge-danger">{inboxBadgeCount}</span>}
        </button>

        {/* 需求 / Workstreams (Overview & Archive Library) */}
        <button
          id="nav-workstreams"
          type="button"
          className="sidebar-nav-item"
          data-active={route.kind === "workstreams"}
          style={{ padding: "6px 10px" }}
          onClick={() => navigateAndCloseDrawer({ kind: "workstreams" })}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
            <Layers size={15} style={{ flexShrink: 0 }} />
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              需求 / Workstreams
            </span>
          </span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
            {totalWorkstreamPendingApprovals > 0 && (
              <span
                className="ui-badge ui-badge-warn"
                style={{ padding: "0 5px", fontSize: 10.5, display: "inline-flex", alignItems: "center", gap: 2 }}
                title={`${totalWorkstreamPendingApprovals} 条需求相关待审批`}
              >
                <ShieldAlert size={10} />
                {totalWorkstreamPendingApprovals}
              </span>
            )}
            <span className="ui-badge" style={{ padding: "0 5px", fontSize: 10.5 }}>
              {activeWorkstreams.length}
            </span>
          </span>
        </button>
      </div>

      {/* Scrollable Navigation Tree with subtle bottom fade mask (PR-C-3) */}
      <div
        className="nous-sidebar-scroll-fade"
        style={{
          flex: 1,
          overflowY: "auto",
          padding: "8px 8px 20px",
          display: "flex",
          flexDirection: "column",
          gap: 12,
        }}
      >
        {/* 1. 进行中需求 (Active Workstreams with folded logical task chains & micro Plan progress) */}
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
              <span>进行中需求 ({activeWorkstreams.length})</span>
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
              title="新建需求 / Workstream"
              aria-label="新建需求 / Workstream"
            >
              <Plus size={12} />
            </button>
          </div>

          {workstreamsExpanded && (
            <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              {activeWorkstreams.map((ws) => {
                const wsRawSessions = nonArchivedSessions.filter((s) => s.workstreamId === ws.id);
                const wsChains = filterActiveFoldedChains(foldRolloverChains(wsRawSessions));
                const wsPendingApprovals = pendingApprovalsByWorkstreamId.get(ws.id) ?? 0;
                const isWsActive = route.kind === "workstream" && route.workstreamId === ws.id;
                const isActiveSessionWs =
                  route.kind === "session" &&
                  activeSession?.workstreamId === ws.id &&
                  effectiveHighlightedSection === "workstream";
                const isExpanded = expandedWorkstreamIds[ws.id] ?? isActiveSessionWs;
                const activeLogicalCount =
                  wsChains.filter((c) => c.latest.status !== "closed").length ||
                  wsChains.length ||
                  ws.activeSessionCount;

                return (
                  <div key={ws.id}>
                    <div
                      className="sidebar-session-row"
                      data-active={isWsActive}
                      style={{ alignItems: "center" }}
                    >
                      {wsChains.length > 0 ? (
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedWorkstreamIds((prev) => ({ ...prev, [ws.id]: !isExpanded }))
                          }
                          aria-label={isExpanded ? `收起 ${ws.title} 阶段会话` : `展开 ${ws.title} 阶段会话`}
                          style={{
                            border: "none",
                            background: "transparent",
                            width: 19,
                            height: 24,
                            padding: 0,
                            cursor: "pointer",
                            color: "var(--text-faint)",
                            display: "inline-flex",
                            alignItems: "center",
                            justifyContent: "center",
                            flexShrink: 0,
                          }}
                        >
                          {isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                        </button>
                      ) : (
                        <span style={{ width: 19, flexShrink: 0 }} />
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
                          {wsPendingApprovals > 0 && (
                            <span
                              className="ui-badge ui-badge-warn"
                              style={{ padding: "0 4px", fontSize: 10, display: "inline-flex", alignItems: "center", gap: 2 }}
                              title={`${wsPendingApprovals} 条待审批`}
                            >
                              <span className="status-dot warn" style={{ width: 5, height: 5 }} />
                              {wsPendingApprovals}
                            </span>
                          )}
                          {activeLogicalCount > 0 && (
                            <span className="ui-badge" style={{ padding: "0 5px", fontSize: 10.5 }}>
                              {activeLogicalCount}
                            </span>
                          )}
                        </span>
                      </button>
                    </div>

                    {isExpanded && wsChains.length > 0 && (
                      <div style={{ paddingLeft: 18, display: "flex", flexDirection: "column", gap: 1, marginTop: 1 }}>
                        {wsChains.slice(0, 8).map((chain) => {
                          const ss = chain.latest;
                          const active =
                            route.kind === "session" &&
                            effectiveHighlightedSection === "workstream" &&
                            chain.allIds.includes(route.sessionId);
                          const statusMeta = getSessionStatusMeta(ss.status);
                          const botName = botById.get(ss.botId)?.name;
                          const hasChainApproval = chain.allIds.some((id) =>
                            pendingApprovalSessionIds.has(id),
                          );
                          const rolloverBadge = formatRolloverBadge(chain.rolloverCount);
                          const wsSessTitle = getSessionDisplayTitle(ss, botName);
                          return (
                            <button
                              key={`${ws.id}-${chain.logicalLaneId}`}
                              type="button"
                              className="sidebar-nav-item"
                              data-active={active}
                              style={{ padding: "5px 8px", fontSize: 12, justifyContent: "space-between", gap: 6 }}
                              onClick={() =>
                                navigateAndCloseDrawer(
                                  { kind: "session", sessionId: ss.id },
                                  { sidebarSection: "workstream" },
                                )
                              }
                              title={
                                chain.rolloverCount > 0
                                  ? `${wsSessTitle} · ${statusMeta.label} · Gen#${chain.generationIndex} (${rolloverBadge})`
                                  : `${wsSessTitle} · ${statusMeta.label}`
                              }
                            >
                              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1 }}>
                                <span
                                  className={`status-dot ${statusMeta.dotClass}`}
                                  style={{ flexShrink: 0 }}
                                  title={statusMeta.label}
                                />
                                {ss.stageTag && (
                                  <span
                                    className="ui-badge"
                                    style={{ padding: "0 4px", fontSize: 10, flexShrink: 0 }}
                                  >
                                    {ss.stageTag}
                                  </span>
                                )}
                                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                  {wsSessTitle}
                                </span>
                              </span>
                              <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                                {hasChainApproval && (
                                  <span
                                    className="ui-badge ui-badge-warn"
                                    style={{ padding: "0 4px", fontSize: 10 }}
                                    title="存在待审批操作"
                                  >
                                    待审
                                  </span>
                                )}
                                {renderPlanMiniBadge(ss)}
                                {chain.rolloverCount > 0 && (
                                  <span
                                    className="ui-badge mono"
                                    style={{ padding: "0 4px", fontSize: 10 }}
                                    title={`同 Bot 上下文滚新 ${chain.rolloverCount} 次 · 当前 Gen#${chain.generationIndex}（共 ${chain.segmentCount} 代会话）`}
                                  >
                                    {rolloverBadge}
                                  </span>
                                )}
                              </span>
                            </button>
                          );
                        })}
                        {wsChains.length > 8 && (
                          <button
                            type="button"
                            className="ui-btn ui-btn-ghost ui-btn-xs"
                            style={{ justifyContent: "flex-start", fontSize: 11, color: "var(--text-muted)" }}
                            onClick={() => navigateAndCloseDrawer({ kind: "workstream", workstreamId: ws.id })}
                          >
                            查看全部 {wsChains.length} 条任务链…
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
                  <Plus size={12} /> 新建第一个需求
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

        {/* 2. 临时对话 Section — ONLY unbound (`workstreamId == null`) folded chains (PR-C-3) */}
        {tempSessionChains.length > 0 && (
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
                <span>临时对话 ({tempSessionChains.length})</span>
              </button>
            </div>
            {recentExpanded && (
              <div style={{ display: "flex", flexDirection: "column", gap: 1 }}>
                {visibleTempChains.map((chain) =>
                  renderSessionChainRow(chain, { section: "temp", showBotBadge: true }),
                )}
                {tempSessionChains.length > 6 && (
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    style={{ justifyContent: "flex-start", fontSize: 11, color: "var(--text-muted)", paddingLeft: 8 }}
                    onClick={() => setShowAllTempSessions((v) => !v)}
                  >
                    {showAllTempSessions
                      ? "收起临时对话"
                      : `展开剩余 ${tempSessionChains.length - 6} 条`}
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {/* 3. BOTS 军团 Section — folded chains matching BotHub count + expandable overflow (PR-A-P0-3, PR-C-3) */}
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
                const botChains = foldedNonArchivedChains.filter((c) => c.latest.botId === bot.id);
                const runningCount = botChains.filter(
                  (c) => c.latest.status === "running" || c.latest.status === "checkpointing",
                ).length;
                const waitingCount = botChains.filter(
                  (c) => c.latest.status === "awaiting_approval",
                ).length;
                const interruptedCount = botChains.filter(
                  (c) => c.latest.status === "interrupted_unknown",
                ).length;
                const isBotRoute = route.kind === "bot" && route.botId === bot.id;
                const isActiveSessionBot =
                  route.kind === "session" &&
                  activeSession?.botId === bot.id &&
                  effectiveHighlightedSection === "bot";
                const isExpanded = expandedBotIds[bot.id] ?? isActiveSessionBot;
                const showAllForBot = Boolean(expandedAllBotSessionIds[bot.id]);
                const displayedBotChains = showAllForBot ? botChains : botChains.slice(0, 5);
                const dotClass =
                  waitingCount > 0
                    ? "warn"
                    : interruptedCount > 0
                      ? "danger"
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
                      {botChains.length > 0 ? (
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedBotIds((prev) => ({ ...prev, [bot.id]: !isExpanded }))
                          }
                          aria-label={isExpanded ? `收起 ${bot.name} 会话` : `展开 ${bot.name} 会话`}
                          style={{
                            border: "none",
                            background: "transparent",
                            width: 19,
                            height: 24,
                            padding: 0,
                            cursor: "pointer",
                            color: "var(--text-faint)",
                            display: "inline-flex",
                            alignItems: "center",
                            justifyContent: "center",
                            flexShrink: 0,
                          }}
                        >
                          {isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                        </button>
                      ) : (
                        <span style={{ width: 19, flexShrink: 0 }} />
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
                          {botChains.length > 0 && (
                            <span
                              className={`ui-badge ${waitingCount > 0 ? "ui-badge-warn" : runningCount > 0 ? "ui-badge-accent" : ""}`}
                              style={{ padding: "0 5px", fontSize: 10.5 }}
                            >
                              {botChains.length}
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

                    {isExpanded && botChains.length > 0 && (
                      <div style={{ paddingLeft: 14, display: "flex", flexDirection: "column", gap: 1, marginTop: 1 }}>
                        {displayedBotChains.map((chain) =>
                          renderSessionChainRow(chain, { section: "bot" }),
                        )}
                        {botChains.length > 5 && (
                          <button
                            type="button"
                            className="ui-btn ui-btn-ghost ui-btn-xs"
                            style={{ justifyContent: "flex-start", fontSize: 11, color: "var(--text-muted)", paddingLeft: 8 }}
                            onClick={() =>
                              setExpandedAllBotSessionIds((prev) => ({
                                ...prev,
                                [bot.id]: !showAllForBot,
                              }))
                            }
                          >
                            {showAllForBot ? "收起多余会话" : `展开剩余 ${botChains.length - 5} 条`}
                          </button>
                        )}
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

        {/* 4. PROJECTS 项目 Section (equal-width chevron spacer for vertical title alignment, folded sessions) */}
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
                const projChains = filterActiveFoldedChains(
                  foldRolloverChains(nonArchivedSessions.filter((s) => s.projectId === proj.id)),
                );
                const isProjActive = route.kind === "project" && route.projectId === proj.id;
                const isExpanded = expandedProjectIds[proj.id] ?? false;
                const pNode = nodeById.get(proj.nodeId);
                const nodeOnline = proj.nodeOnline ?? pNode?.status === "online";
                const sessionCount = projChains.length || (proj.activeSessionCount ?? 0);

                return (
                  <div key={proj.id}>
                    <div
                      className="sidebar-session-row"
                      data-active={isProjActive}
                      style={{ alignItems: "center" }}
                    >
                      {projChains.length > 0 ? (
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedProjectIds((prev) => ({ ...prev, [proj.id]: !isExpanded }))
                          }
                          aria-label={isExpanded ? `收起 ${proj.name} 会话` : `展开 ${proj.name} 会话`}
                          style={{
                            border: "none",
                            background: "transparent",
                            width: 19,
                            height: 24,
                            padding: 0,
                            cursor: "pointer",
                            color: "var(--text-faint)",
                            display: "inline-flex",
                            alignItems: "center",
                            justifyContent: "center",
                            flexShrink: 0,
                          }}
                        >
                          {isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                        </button>
                      ) : (
                        <span style={{ width: 19, flexShrink: 0 }} />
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

                    {isExpanded && projChains.length > 0 && (
                      <div style={{ paddingLeft: 18, display: "flex", flexDirection: "column", gap: 1, marginTop: 1 }}>
                        {projChains.slice(0, 6).map((chain) => {
                          const ps = chain.latest;
                          const active =
                            route.kind === "session" &&
                            effectiveHighlightedSection === "project" &&
                            chain.allIds.includes(route.sessionId);
                          const statusMeta = getSessionStatusMeta(ps.status);
                          const rolloverBadge = formatRolloverBadge(chain.rolloverCount);
                          const projSessLabel = ps.branchName || getSessionDisplayTitle(ps);
                          return (
                            <button
                              key={`${proj.id}-${chain.logicalLaneId}`}
                              type="button"
                              className="sidebar-nav-item"
                              data-active={active}
                              style={{ padding: "5px 8px", fontSize: 12, justifyContent: "space-between", gap: 6 }}
                              onClick={() =>
                                navigateAndCloseDrawer(
                                  { kind: "session", sessionId: ps.id },
                                  { sidebarSection: "project" },
                                )
                              }
                              title={
                                chain.rolloverCount > 0
                                  ? `${projSessLabel} · ${statusMeta.label} · Gen#${chain.generationIndex} (${rolloverBadge})`
                                  : `${projSessLabel} · ${statusMeta.label}`
                              }
                            >
                              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                                <span
                                  className={`status-dot ${statusMeta.dotClass}`}
                                  style={{ flexShrink: 0 }}
                                  title={statusMeta.label}
                                />
                                <GitBranch size={11} style={{ flexShrink: 0 }} />
                                <span
                                  className="mono"
                                  style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                                >
                                  {projSessLabel}
                                </span>
                              </span>
                              <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                                {renderPlanMiniBadge(ps)}
                                {chain.rolloverCount > 0 && (
                                  <span
                                    className="ui-badge mono"
                                    style={{ padding: "0 4px", fontSize: 10 }}
                                    title={`同 Bot 上下文滚新 ${chain.rolloverCount} 次 · 当前 Gen#${chain.generationIndex}（共 ${chain.segmentCount} 代会话）`}
                                  >
                                    {rolloverBadge}
                                  </span>
                                )}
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

      {/* Bottom Utility Dock (Browser, Observatory, Nodes Status, Settings — all with active highlight styling) */}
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

        <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.35fr) minmax(0, 0.8fr)", gap: 4 }}>
          <button
            id="nav-browser"
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            data-active={route.kind === "browser"}
            title="查看远端节点浏览器登录态，或接管 Bot 正在操作的页面完成登录/验证"
            style={{
              justifyContent: "flex-start",
              minWidth: 0,
              background: route.kind === "browser" ? "var(--bg-active)" : undefined,
              color: route.kind === "browser" ? "var(--accent-primary)" : undefined,
              fontWeight: route.kind === "browser" ? 600 : undefined,
            }}
            onClick={() => navigateAndCloseDrawer({ kind: "browser" })}
          >
            <Globe size={13} style={{ flexShrink: 0 }} />
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              浏览器接管
            </span>
            {pendingTakeoverCount > 0 && (
              <span
                className="ui-badge ui-badge-warn"
                style={{ marginLeft: "auto", padding: "0 5px", minWidth: 16, textAlign: "center", flexShrink: 0 }}
              >
                {pendingTakeoverCount}
              </span>
            )}
          </button>
          <button
            id="nav-observatory"
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            data-active={route.kind === "observatory"}
            style={{
              justifyContent: "flex-start",
              minWidth: 0,
              background: route.kind === "observatory" ? "var(--bg-active)" : undefined,
              color: route.kind === "observatory" ? "var(--accent-primary)" : undefined,
              fontWeight: route.kind === "observatory" ? 600 : undefined,
            }}
            onClick={() => navigateAndCloseDrawer({ kind: "observatory" })}
          >
            <Activity size={13} style={{ flexShrink: 0 }} />
            <span>观测</span>
          </button>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
          <button
            id="nav-nodes-pill"
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            data-active={route.kind === "nodes"}
            style={{
              flex: 1,
              justifyContent: "flex-start",
              background: route.kind === "nodes" ? "var(--bg-active)" : undefined,
              color: route.kind === "nodes" ? "var(--accent-primary)" : undefined,
              fontWeight: route.kind === "nodes" ? 600 : undefined,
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
            data-active={route.kind === "settings"}
            style={{
              background: route.kind === "settings" ? "var(--bg-active)" : undefined,
              color: route.kind === "settings" ? "var(--accent-primary)" : undefined,
              fontWeight: route.kind === "settings" ? 600 : undefined,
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
          {...macDragRegionProps(isMacOverlay)}
          style={{
            background: "var(--bg-sidebar)",
            paddingLeft: isMacOverlay ? 78 : undefined,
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
          <div {...macDragRegionProps(isMacOverlay)} style={{ flex: 1, alignSelf: "stretch" }} />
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

      {/* UpdateBanner placed INSIDE main content column (right of sidebar / macOS traffic lights, PR-C-2) */}
      <UpdateBanner
        checkRequestTick={updateCheckTick}
        hubUrl={hubUrl}
        currentVersion={desktopInfo?.tauriVersion}
        updaterEndpoint={desktopInfo?.updaterEndpoint}
        leftInset={0}
      />

      {/* Slim WS Reconnect Banner when disconnected > 3000ms (PR-A-P0-8) */}
      {showWsReconnectBanner && (
        <div
          role="status"
          style={{
            flexShrink: 0,
            padding: "5px 12px",
            background: "var(--status-warn-bg)",
            borderBottom: "1px solid var(--border-hairline)",
            color: "var(--status-warn)",
            fontSize: 12,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <WifiOff size={13} style={{ flexShrink: 0 }} />
            <span>连接已断开，正在重连...</span>
          </span>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            style={{ color: "inherit", height: 22, padding: "0 8px", fontSize: 11.5 }}
            onClick={() => manualWsReconnectRef.current?.()}
          >
            <RefreshCw size={11} />
            <span>立即重试</span>
          </button>
        </div>
      )}

      {/* Active Route View */}
      <div style={{ flex: 1, minHeight: 0, overflow: "hidden" }}>
        {route.kind === "inbox" && (
          <NeedsYouView
            hubUrl={hubUrl}
            inbox={inbox}
            bots={bots}
            botsCount={bots.length}
            nodes={nodes}
            sessions={visibleSessions}
            theme={resolvedTheme}
            isMacOverlay={isMacOverlay}
            topBarLeftInset={centerTopBarLeftInset}
            onOpenSession={(sid) =>
              void navigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null })
            }
            onOpenBrowserTakeover={(params) => navigateAndCloseDrawer({ kind: "browser", ...params })}
            onOpenNodes={() => void navigateGuarded({ kind: "nodes" })}
            onOpenObservatory={() => void navigateGuarded({ kind: "observatory" })}
            onCreateNewChat={
              bots[0] ? () => void handleCreateSessionForBot(bots[0]!.id) : undefined
            }
            onCreateBot={() => setCreateBotOpen(true)}
            onRefreshInbox={() => void refreshInbox()}
            onRefresh={() => {
              void refreshInbox();
              void refreshSessions();
            }}
          />
        )}

        {route.kind === "workstreams" && (
          <WorkstreamListView
            workstreams={workstreams}
            sessions={sessions}
            bots={bots}
            pendingApprovals={inbox?.pendingApprovals}
            topBarLeftInset={centerTopBarLeftInset}
            isMacOverlay={isMacOverlay}
            onOpenWorkstream={(wid) =>
              navigateAndCloseDrawer({ kind: "workstream", workstreamId: wid })
            }
            onCreateWorkstream={() => {
              setPromoteSessionDraft(null);
              setCreateWorkstreamOpen(true);
            }}
            onNavigateNeedsYou={() => navigateAndCloseDrawer({ kind: "inbox" })}
            onRefresh={() => {
              void refreshWorkstreams();
              void refreshSessions();
              void refreshInbox();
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
            topBarLeftInset={centerTopBarLeftInset}
            eventTick={eventTick}
            workstreamEventTick={workstreamEventTick}
            lastEventWorkstreamId={lastEventWorkstreamId}
            reconnectTick={reconnectTick}
            isMacOverlay={isMacOverlay}
            pendingApprovals={inbox?.pendingApprovals}
            onNavigateNeedsYou={() => navigateAndCloseDrawer({ kind: "inbox" })}
            onBackToList={() => navigateAndCloseDrawer({ kind: "workstreams" })}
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
              setRoute({ kind: "workstreams" });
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
            key={activeLogicalLaneKey}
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
            liveStepUsage={activeSession ? liveStepUsageBySession[activeSession.id] ?? null : null}
            liveRolloverEvent={liveRolloverEvent}
            onConsumeLiveRollover={handleConsumeLiveRollover}
            eventTick={eventTick}
            lastEventSessionId={lastEventSessionId}
            reconnectTick={reconnectTick}
            highlightTurnIndex={highlightTurnIndex}
            topBarLeftInset={centerTopBarLeftInset}
            isMacOverlay={isMacOverlay}
            inspectorOpen={inspectorOpen}
            rolloverSegments={activeRolloverSegments}
            pendingTakeovers={inbox?.pendingTakeovers ?? []}
            pendingDecisions={inbox?.pendingDecisions ?? []}
            onOpenFile={handleOpenInspectorFile}
            onClearHighlightTurn={() => setHighlightTurnIndex(null)}
            onSeamlessSessionRollover={handleSeamlessSessionRollover}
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
            onOpenBrowserTakeover={(params) => navigateAndCloseDrawer({ kind: "browser", ...params })}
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
            allBots={bots}
            sessions={sessions}
            cronJobs={cronJobs}
            theme={resolvedTheme}
            isMacOverlay={isMacOverlay}
            topBarLeftInset={centerTopBarLeftInset}
            initialTab={route.subTab ?? lastBotSubTab}
            onSubTabChange={(nextTab: BotHubSubTab) => {
              setLastBotSubTab(nextTab);
              setRoute((prev) =>
                prev.kind === "bot" ? { ...prev, subTab: nextTab } : prev,
              );
            }}
            onKnowledgeDirtyChange={handleKnowledgeDirtyChange}
            onDirtyChange={handleKnowledgeDirtyChange}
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

        {route.kind === "bot" && !activeBot && (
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
            <div>未找到该 Bot</div>
            <button
              type="button"
              className="ui-btn ui-btn-sm"
              onClick={() => void navigateGuarded({ kind: "inbox" })}
            >
              返回待你处理
            </button>
          </div>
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
            workstreams={workstreams}
            isMacOverlay={isMacOverlay}
            topBarLeftInset={centerTopBarLeftInset}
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

        {route.kind === "project" && !activeProject && (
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
            <div>未找到该项目仓库</div>
            <button
              type="button"
              className="ui-btn ui-btn-sm"
              onClick={() => void navigateGuarded({ kind: "inbox" })}
            >
              返回待你处理
            </button>
          </div>
        )}

        {route.kind === "nodes" && (
          <NodesView
            hubUrl={hubUrl}
            nodes={nodes}
            projects={projects}
            isMacOverlay={isMacOverlay}
            topBarLeftInset={centerTopBarLeftInset}
            onOpenTerminalForNode={(nid) => openInspector("terminal", { nodeId: nid })}
            onOpenProject={(pid) => navigateAndCloseDrawer({ kind: "project", projectId: pid })}
            onRefreshNodes={handleRefreshNodes}
          />
        )}

        {route.kind === "browser" && (
          <BrowserTakeoverView
            hubUrl={hubUrl}
            nodes={nodes}
            bots={bots}
            sessions={sessions}
            pendingTakeovers={inbox?.pendingTakeovers ?? []}
            routeParams={{
              nodeId: route.nodeId,
              profileId: route.profileId,
              leaseId: route.leaseId,
              takeoverId: route.takeoverId,
              mode: route.mode,
            }}
            takeoverEventTick={takeoverEventTick}
            isMacOverlay={isMacOverlay}
            topBarLeftInset={centerTopBarLeftInset}
            onUpdateRoute={(nextParams) =>
              setRoute((prev) => {
                if (prev.kind !== "browser") return prev;
                const next: MainRoute = { kind: "browser", ...nextParams };
                return routesEqual(prev, next) ? prev : next;
              })
            }
            onOpenSession={(sid) =>
              void navigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null })
            }
            onRefreshInbox={() => void refreshInbox()}
            onRefreshNodes={() => void refreshNodes()}
            onRefreshSessions={() => void refreshSessions()}
          />
        )}

        {route.kind === "observatory" && (
          <ObservatoryView
            hubUrl={hubUrl}
            overview={overview}
            drafts={drafts}
            cronJobs={cronJobs}
            bots={bots}
            sessions={sessions}
            theme={resolvedTheme}
            isMacOverlay={isMacOverlay}
            topBarLeftInset={centerTopBarLeftInset}
            onOpenSession={(sid) =>
              void navigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null })
            }
            onOpenSessionWithTrace={(sessionId) => {
              void navigateGuarded(
                { kind: "session", sessionId },
                { highlightTurnIndex: null },
              ).then((ok) => {
                if (!ok) return;
                sessionInspectorOpenPrefRef.current = true;
                setInspectorTab("child");
                setInspectorChildSessionId(null);
                setInspectorFocusBotId(null);
                openInspectorPanel();
              });
            }}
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
            isMacOverlay={isMacOverlay}
            topBarLeftInset={centerTopBarLeftInset}
            localProfiles={localProfiles}
            savedHubs={savedHubs}
            nodes={nodes}
            onRefreshNodes={handleRefreshNodes}
            onChangeThemePreference={setThemePref}
            onUpdateHubUrl={handleUpdateHubUrl}
            onConnectLocalProfile={handleConnectLocalProfile}
            onConnectSavedHub={handleConnectSavedHub}
            onSaveHubBookmark={(name, url) => setSavedHubs(saveSavedHub({ name, hubUrl: url }))}
            onRemoveHubBookmark={(id) => setSavedHubs(removeSavedHub(id))}
            onDisconnect={handleDisconnect}
            onCheckUpdates={() => setUpdateCheckTick((t) => t + 1)}
            onKnowledgeDirtyChange={handleKnowledgeDirtyChange}
            webBundleStatus={webBundleStatus}
            onWebBundleStatusChange={setWebBundleStatus}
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
      onClose={closeInspectorPanel}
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
      topBarLeftInset={isMacOverlay && (inspectorMaximized || isMobileViewport) ? 78 : 0}
      isMacOverlay={isMacOverlay}
      childSessions={childSessionsForActive}
      activeChildSessionId={inspectorChildSessionId}
      onSelectChildSession={setInspectorChildSessionId}
      onPromoteChildToMain={(sid) => {
        void navigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null }).then(
          (ok) => {
            if (!ok) return;
            setInspectorMaximized(false);
            if (isMobileViewport) {
              closeInspectorPanel();
            }
          },
        );
      }}
      initialDiffRange={inspectorDiffRange}
      initialWorktreePath={inspectorWorktreePath}
      initialDiffMode={inspectorDiffMode}
      rolloverChainSessionIds={activeRolloverChainIds}
      allSessions={sessions}
      liveStepUsageBySession={liveStepUsageBySession}
      initialFocusBotId={inspectorFocusBotId}
      onClearInitialFocusBotId={handleClearInitialFocusBotId}
      initialFilePath={inspectorFilePath}
      onClearInitialFilePath={handleClearInitialFilePath}
      lastEventSessionId={lastEventSessionId}
      onOpenFile={handleOpenInspectorFile}
      onEditBotKnowledge={(bid) => {
        void navigateGuarded({ kind: "bot", botId: bid, subTab: "knowledge" }).then((ok) => {
          if (ok) setLastBotSubTab("knowledge");
        });
      }}
      onRefresh={() => {
        void refreshSessions();
        void refreshInbox();
      }}
    />
  );

  // Persistent slim left rail when desktop sidebar is hidden via Cmd/Ctrl+B (PR-C-2: >= 78px on macOS Overlay clears traffic lights)
  const collapsedSidebarRail = !isMobileViewport && sidebarHidden && !inspectorMaximized && (
    <div
      {...macDragRegionProps(isMacOverlay)}
      style={{
        width: isMacOverlay ? 78 : 44,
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
          <div {...macDragRegionProps(isMacOverlay)} style={{ height: 48, width: "100%", flexShrink: 0 }} />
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
          data-active={route.kind === "inbox"}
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
        <button
          type="button"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          data-active={route.kind === "workstreams" || route.kind === "workstream"}
          style={{
            width: 30,
            height: 30,
            padding: 0,
            position: "relative",
            background:
              route.kind === "workstreams" || route.kind === "workstream"
                ? "var(--bg-active)"
                : undefined,
            color:
              route.kind === "workstreams" || route.kind === "workstream"
                ? "var(--accent-primary)"
                : undefined,
          }}
          onClick={() => navigateAndCloseDrawer({ kind: "workstreams" })}
          title="需求 / Workstreams"
          aria-label="需求"
        >
          <Layers size={14} />
          {totalWorkstreamPendingApprovals > 0 && (
            <span
              style={{
                position: "absolute",
                top: 4,
                right: 4,
                width: 6,
                height: 6,
                borderRadius: 999,
                background: "var(--status-warn)",
              }}
            />
          )}
        </button>
        <button
          type="button"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          data-active={route.kind === "browser"}
          style={{
            width: 30,
            height: 30,
            padding: 0,
            position: "relative",
            background: route.kind === "browser" ? "var(--bg-active)" : undefined,
            color: route.kind === "browser" ? "var(--accent-primary)" : undefined,
          }}
          onClick={() => navigateAndCloseDrawer({ kind: "browser" })}
          title="浏览器接管 — 查看远端节点浏览器登录态，或接管 Bot 正在操作的页面完成登录/验证"
          aria-label="浏览器接管"
        >
          <Globe size={14} />
          {pendingTakeoverCount > 0 && (
            <span
              style={{
                position: "absolute",
                top: 1,
                right: 1,
                minWidth: 14,
                height: 14,
                padding: "0 3px",
                borderRadius: 999,
                background: "var(--status-warn)",
                color: "#ffffff",
                fontSize: 9.5,
                fontWeight: 700,
                lineHeight: "14px",
                textAlign: "center",
              }}
            >
              {pendingTakeoverCount > 9 ? "9+" : pendingTakeoverCount}
            </span>
          )}
        </button>
        <button
          type="button"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          data-active={route.kind === "observatory"}
          style={{
            width: 30,
            height: 30,
            padding: 0,
            background: route.kind === "observatory" ? "var(--bg-active)" : undefined,
            color: route.kind === "observatory" ? "var(--accent-primary)" : undefined,
          }}
          onClick={() => navigateAndCloseDrawer({ kind: "observatory" })}
          title="运行观测"
          aria-label="观测"
        >
          <Activity size={14} />
        </button>
        <button
          type="button"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          data-active={route.kind === "nodes"}
          style={{
            width: 30,
            height: 30,
            padding: 0,
            position: "relative",
            background: route.kind === "nodes" ? "var(--bg-active)" : undefined,
            color: route.kind === "nodes" ? "var(--accent-primary)" : undefined,
          }}
          onClick={() => navigateAndCloseDrawer({ kind: "nodes" })}
          title={`主机与节点 (${onlineNodes}/${nodes.length} 在线)`}
          aria-label="节点"
        >
          <Server size={14} />
          <span
            className={`status-dot ${wsConnected && onlineNodes > 0 ? "online" : wsConnected ? "warn" : "danger"}`}
            style={{ position: "absolute", top: 4, right: 4, width: 6, height: 6 }}
          />
        </button>
      </div>

      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 6 }}>
        <button
          type="button"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          data-active={inspectorOpen}
          style={{
            width: 30,
            height: 30,
            padding: 0,
            background: inspectorOpen ? "var(--bg-active)" : undefined,
            color: inspectorOpen ? "var(--accent-primary)" : undefined,
          }}
          onClick={toggleInspectorSmart}
          title={`右侧检查器 (${inspectorShortcutLabel()})`}
          aria-label="切换右侧检查器"
        >
          <PanelRight size={14} />
        </button>
        <button
          type="button"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          data-active={route.kind === "settings"}
          style={{
            width: 30,
            height: 30,
            padding: 0,
            background: route.kind === "settings" ? "var(--bg-active)" : undefined,
            color: route.kind === "settings" ? "var(--accent-primary)" : undefined,
          }}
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
      {switchingHub && (
        <div className="nous-hub-switch-bar" role="progressbar" aria-label="正在切换 Hub" />
      )}
      <Toaster
        position="top-right"
        offset={{ top: 56, right: 16 }}
        theme={resolvedTheme}
        richColors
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
                  onClick={closeInspectorPanel}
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
        pendingTakeoverCount={pendingTakeoverCount}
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
