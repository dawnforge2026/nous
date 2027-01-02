import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  Activity,
  AlertTriangle,
  Archive,
  Bot,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Columns2,
  FolderGit2,
  GitBranch,
  Globe,
  Inbox,
  Layers,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRight,
  Plus,
  Puzzle,
  Search,
  Server,
  Settings,
  ShieldAlert,
  Sun,
  Tag,
  Users,
  Workflow,
  X,
} from "lucide-react";
import { toast } from "sonner";
import {
  formatPlatformShort,
  getSessionDisplayTitle,
  updateSessionApi,
  type BotSummary,
  type NodeSummary,
  type PluginSummaryItem,
  type ProjectSummary,
  type ResolvedTheme,
  type SavedHubBookmark,
  type SessionSummary,
  type WorkstreamSummary,
} from "../../lib/api.js";
import { useImeCompositionGuard } from "../../lib/ime.js";
import type { MainRoute, SidebarSection } from "../../lib/app-routing.js";
import {
  classifyHubNetwork,
  formatShortcut,
  inspectorShortcutLabel,
  macDragRegionProps,
} from "../../lib/platform.js";
import { dispatchOpenSplitSession } from "../../hooks/useCockpitNavigation.js";
import {
  resolveChainAttention,
  type SessionAttentionSummary,
  type WorkstreamAttentionSummary,
} from "../../hooks/useCockpitSessions.js";
import {
  filterActiveFoldedChains,
  foldRolloverChains,
  formatRelativeTime,
  formatRolloverBadge,
  getSessionDerivedStateMeta,
  getSessionStatusMeta,
  resolveEffectiveDerivedState,
  type FoldedSessionChain,
} from "../../lib/rollover-chains.js";
import type { LocalProfileSummary } from "../../lib/tauri-bridge.js";
import {
  getSavedSidebarScrollTop,
  readSavedExpandedBotIds,
  readSavedExpandedProjectIds,
  readSavedExpandedWorkstreamIds,
  readSavedWorkstreamsExpanded,
  saveExpandedBotIds,
  saveExpandedProjectIds,
  saveExpandedWorkstreamIds,
  saveSidebarScrollTop,
  saveWorkstreamsExpanded,
} from "../../lib/ui-prefs.js";
import "../../styles/desktop-chrome-v2.css";
import "../../styles/shell-craft3.css";
import type { BotHubSubTab } from "../../views/BotHubView.js";
import type { HubTransportKind } from "../../lib/hub-endpoint-resolver.js";
import { HubSwitcherPopover } from "./HubSwitcherPopover.js";
import { ProviderQuotaPopover } from "../ProviderQuotaPopover.js";
import {
  PlanMiniBadge,
  SidebarAttentionBadge,
  SidebarSessionRow,
  SidebarSidechatRunningBadge,
} from "./SidebarSessionRow.js";
import { SessionBulkActionBar } from "./SessionBulkActionBar.js";
import { dispatchOpenBroadcastModal } from "../MultiBotBroadcastModal.js";
import { SidebarRaceGroup } from "../race/SidebarRaceGroup.js";
import { useRacesById } from "../race/race-events.js";
import {
  formatCollabKindLabel,
  useCollabRoomsList,
} from "../../lib/collab-room-store.js";
import { formatProviderShortBadge } from "../conversation/useSessionNativeCapabilities.js";
import {
  dispatchOpenWorkstreamsRecipes,
  isAutomatedRecipeWorkstream,
} from "../../views/workstream/helpers.js";
import {
  getSidebarNavSurfaces,
  getWorkstreamsTabSurfaces,
  resolveWorkstreamsNavRoute,
  useHubPlugins,
} from "../../lib/plugin-store.js";
import "../../styles/plugins-craft3.css";

export type SidebarTabId = "recent" | "workstreams" | "bots" | "projects";

export const SIDEBAR_TABS: readonly { id: SidebarTabId; label: string }[] = [
  { id: "recent", label: "最近" },
  { id: "workstreams", label: "需求" },
  { id: "bots", label: "军团" },
  { id: "projects", label: "项目" },
];

const SIDEBAR_TAB_STORAGE_KEY = "nous.sidebar.activeTab";

export function readSavedSidebarTab(): SidebarTabId {
  if (typeof localStorage === "undefined") return "recent";
  try {
    const raw = localStorage.getItem(SIDEBAR_TAB_STORAGE_KEY);
    if (raw === "recent" || raw === "workstreams" || raw === "bots" || raw === "projects") {
      return raw;
    }
  } catch {
    // Ignore restricted storage environments
  }
  return "recent";
}

export function saveSidebarTab(tab: SidebarTabId): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(SIDEBAR_TAB_STORAGE_KEY, tab);
  } catch {
    // Ignore restricted storage environments
  }
}

/**
 * Pure smart-default expansion resolver for Bot groups in the "军团" sidebar tab.
 * Respects any explicit saved user toggle first; otherwise defaults to expanded when
 * the bot owns the active session (regardless of `effectiveHighlightedSection`), matches
 * `route.kind === "bot"`, or has running / needs-you sessions.
 */
export function resolveBotGroupExpanded(params: {
  botId: string;
  savedExpanded?: boolean;
  route: MainRoute;
  activeSession: Pick<SessionSummary, "botId"> | null;
  runningCount: number;
  waitingCount: number;
}): boolean {
  if (typeof params.savedExpanded === "boolean") {
    return params.savedExpanded;
  }
  if (params.route.kind === "bot" && params.route.botId === params.botId) {
    return true;
  }
  if (params.route.kind === "session" && params.activeSession?.botId === params.botId) {
    return true;
  }
  if (params.runningCount > 0 || params.waitingCount > 0) {
    return true;
  }
  return false;
}

/**
 * Slices a sidebar session chain list while guaranteeing that the currently active session's
 * chain is always revealed even when it sits past the default collapsed cap.
 */
export function sliceChainsRevealingActive(
  chains: readonly FoldedSessionChain<SessionSummary>[],
  defaultCap: number,
  showAll: boolean,
  activeSessionId: string | null | undefined,
): FoldedSessionChain<SessionSummary>[] {
  if (showAll || chains.length <= defaultCap) {
    return [...chains];
  }
  if (activeSessionId) {
    const activeIdx = chains.findIndex((c) => c.allIds.includes(activeSessionId));
    if (activeIdx >= defaultCap) {
      return chains.slice(0, activeIdx + 1);
    }
  }
  return chains.slice(0, defaultCap);
}

/**
 * Computes deduplicated recent session chains for the "最近" sidebar tab so no logical
 * lane appears twice when an active workstream is expanded above.
 */
export function computeRecentSidebarChains(params: {
  foldedNonArchivedChains: readonly FoldedSessionChain<SessionSummary>[];
  tempSessionChains: readonly FoldedSessionChain<SessionSummary>[];
  excludedLogicalLaneIds?: ReadonlySet<string>;
}): FoldedSessionChain<SessionSummary>[] {
  const seen = new Set<string>(params.excludedLogicalLaneIds ?? []);
  const combined: FoldedSessionChain<SessionSummary>[] = [];
  const source =
    params.foldedNonArchivedChains.length > 0
      ? params.foldedNonArchivedChains
      : params.tempSessionChains;
  for (const chain of source) {
    if (seen.has(chain.logicalLaneId)) continue;
    seen.add(chain.logicalLaneId);
    combined.push(chain);
  }
  return combined.sort(
    (a, b) =>
      Number(Boolean(b.latest.pinned)) - Number(Boolean(a.latest.pinned)) ||
      b.latest.updatedAt - a.latest.updatedAt,
  );
}

/**
 * Pure navigation-mode resolver for the top-left "待你处理" entry:
 * When the user is inside any non-inbox route (e.g. an active conversation), clicking
 * opens the non-disruptive slide-over Drawer WITHOUT changing the active route or
 * unmounting ConversationStage.
 */
export function resolveSidebarInboxClick(params: {
  routeKind: MainRoute["kind"];
  isMobileViewport?: boolean;
  onOpenNeedsYouDrawer?: () => void;
  onCloseMobileDrawer?: () => void;
  onNavigate: (next: MainRoute) => void;
}): "drawer" | "navigate" {
  if (params.onOpenNeedsYouDrawer && params.routeKind !== "inbox") {
    params.onOpenNeedsYouDrawer();
    if (params.isMobileViewport) params.onCloseMobileDrawer?.();
    return "drawer";
  }
  params.onNavigate({ kind: "inbox" });
  return "navigate";
}

export interface CockpitSidebarProps {
  hubUrl: string;
  activeProfile: string;
  switchingHub: boolean;
  hubTransport?: HubTransportKind | null;
  reprobingLan?: boolean;
  canReprobeLan?: boolean;
  onReprobeLan?: () => Promise<unknown> | void;
  hubSwitcherOpen: boolean;
  onHubSwitcherOpenChange: (open: boolean) => void;
  localProfiles: LocalProfileSummary[];
  savedHubs: SavedHubBookmark[];
  isMacOverlay: boolean;
  isMobileViewport: boolean;
  resolvedTheme: ResolvedTheme;
  route: MainRoute;
  lastBotSubTab: BotHubSubTab;
  activeSession: SessionSummary | null;
  effectiveHighlightedSection: SidebarSection | null;
  activeWorkstreams: WorkstreamSummary[];
  archivedWorkstreams: WorkstreamSummary[];
  nonArchivedSessions: SessionSummary[];
  foldedNonArchivedChains: FoldedSessionChain<SessionSummary>[];
  tempSessionChains: FoldedSessionChain<SessionSummary>[];
  bots: BotSummary[];
  projects: ProjectSummary[];
  nodes: NodeSummary[];
  nodeById: Map<string, NodeSummary>;
  botById: Map<string, BotSummary>;
  inboxBadgeCount: number;
  pendingTakeoverCount: number;
  attentionBySessionId?: Map<string, SessionAttentionSummary>;
  attentionByWorkstreamId?: Map<string, WorkstreamAttentionSummary>;
  totalWorkstreamAttention?: number;
  pendingApprovalsByWorkstreamId: Map<string, number>;
  pendingApprovalSessionIds: Set<string>;
  totalWorkstreamPendingApprovals: number;
  needsYouDrawerOpen?: boolean;
  onOpenNeedsYouDrawer?: () => void;
  wsConnected: boolean;
  onlineNodes: number;
  renamingSessionId: string | null;
  renameDraft: string;
  onChangeRenameDraft: (val: string) => void;
  onStartRename: (sess: SessionSummary) => void;
  onCancelRename: () => void;
  onCommitRename: (sess: SessionSummary) => Promise<void>;
  onTogglePinSession: (sess: SessionSummary) => Promise<void>;
  onArchiveSession: (sess: SessionSummary, chainAllIds?: readonly string[]) => Promise<void>;
  onDeleteSession: (sess: SessionSummary, chainAllIds?: readonly string[]) => Promise<void>;
  onNavigate: (next: MainRoute, opts?: { sidebarSection?: SidebarSection | null }) => void;
  onToggleTheme: () => void;
  onHideSidebar: () => void;
  onCloseMobileDrawer: () => void;
  onOpenCmdk: () => void;
  onOpenGlobalSearch?: () => void;
  onOpenCreateWorkstream: () => void;
  onOpenCreateBot: () => void;
  onOpenCreateProject: () => void;
  onCreateSessionForBot: (botId: string) => Promise<void>;
  onConnectLocalProfile: (profile: LocalProfileSummary) => Promise<void>;
  onConnectSavedHub: (bookmark: SavedHubBookmark) => Promise<void>;
  onDisconnect: () => Promise<void>;
  onRefreshSessions?: () => Promise<void>;
  /** Optional override for initial segmented tab (useful for deterministic rendering & tests). */
  initialTab?: SidebarTabId;
  /** Optional deterministic plugins list override for tests. */
  pluginsOverride?: readonly PluginSummaryItem[];
}

function CockpitSidebarInner({
  hubUrl,
  activeProfile,
  switchingHub,
  hubTransport = null,
  reprobingLan = false,
  canReprobeLan = false,
  onReprobeLan,
  hubSwitcherOpen,
  onHubSwitcherOpenChange,
  localProfiles,
  savedHubs,
  isMacOverlay,
  isMobileViewport,
  resolvedTheme,
  route,
  lastBotSubTab,
  activeSession,
  effectiveHighlightedSection,
  activeWorkstreams,
  archivedWorkstreams,
  nonArchivedSessions,
  foldedNonArchivedChains,
  tempSessionChains,
  bots,
  projects,
  nodes,
  nodeById,
  botById,
  inboxBadgeCount,
  pendingTakeoverCount,
  attentionBySessionId,
  attentionByWorkstreamId,
  totalWorkstreamAttention,
  pendingApprovalsByWorkstreamId,
  pendingApprovalSessionIds,
  totalWorkstreamPendingApprovals,
  needsYouDrawerOpen = false,
  onOpenNeedsYouDrawer,
  wsConnected,
  onlineNodes,
  renamingSessionId,
  renameDraft,
  onChangeRenameDraft,
  onStartRename,
  onCancelRename,
  onCommitRename,
  onTogglePinSession,
  onArchiveSession,
  onDeleteSession,
  onNavigate,
  onToggleTheme,
  onHideSidebar,
  onCloseMobileDrawer,
  onOpenCmdk,
  onOpenGlobalSearch: _onOpenGlobalSearch,
  onOpenCreateWorkstream,
  onOpenCreateBot,
  onOpenCreateProject,
  onCreateSessionForBot,
  onConnectLocalProfile,
  onConnectSavedHub,
  onDisconnect,
  onRefreshSessions,
  initialTab,
  pluginsOverride,
}: CockpitSidebarProps) {
  const pluginStore = useHubPlugins(hubUrl, pluginsOverride);
  const workstreamsTabSurfaces = useMemo(
    () => getWorkstreamsTabSurfaces(pluginStore.plugins),
    [pluginStore.plugins],
  );
  const sidebarNavSurfaces = useMemo(
    () => getSidebarNavSurfaces(pluginStore.plugins),
    [pluginStore.plugins],
  );
  const defaultWorkstreamsRoute = useMemo(
    () => resolveWorkstreamsNavRoute(pluginStore.plugins),
    [pluginStore.plugins],
  );
  const [activeTab, setActiveTab] = useState<SidebarTabId>(
    () => initialTab ?? readSavedSidebarTab(),
  );
  const [workstreamsExpanded, setWorkstreamsExpanded] = useState<boolean>(() =>
    readSavedWorkstreamsExpanded(),
  );
  const [showArchivedWorkstreams, setShowArchivedWorkstreams] = useState(false);
  const [showAllRecentSessions, setShowAllRecentSessions] = useState(false);
  const [expandedWorkstreamIds, setExpandedWorkstreamIds] = useState<Record<string, boolean>>(() =>
    readSavedExpandedWorkstreamIds(),
  );
  const [expandedBotIds, setExpandedBotIds] = useState<Record<string, boolean>>(() =>
    readSavedExpandedBotIds(),
  );
  const [expandedAllBotSessionIds, setExpandedAllBotSessionIds] = useState<Record<string, boolean>>(
    {},
  );
  const [expandedProjectIds, setExpandedProjectIds] = useState<Record<string, boolean>>(() =>
    readSavedExpandedProjectIds(),
  );
  const [httpWarningDismissedFor, setHttpWarningDismissedFor] = useState<string | null>(null);
  const [selectedTagFilter, setSelectedTagFilter] = useState<string | null>(null);
  const [bulkMode, setBulkMode] = useState(false);
  const [bulkSelectedIds, setBulkSelectedIds] = useState<Set<string>>(() => new Set());
  const [editingTagsSession, setEditingTagsSession] = useState<SessionSummary | null>(null);
  const [editingTagsList, setEditingTagsList] = useState<string[]>([]);
  const [tagDraftInput, setTagDraftInput] = useState("");
  const [savingTags, setSavingTags] = useState(false);
  const tagEditorIme = useImeCompositionGuard();
  const sidebarScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    saveWorkstreamsExpanded(workstreamsExpanded);
  }, [workstreamsExpanded]);

  useEffect(() => {
    saveExpandedWorkstreamIds(expandedWorkstreamIds);
  }, [expandedWorkstreamIds]);

  useEffect(() => {
    saveExpandedBotIds(expandedBotIds);
  }, [expandedBotIds]);

  useEffect(() => {
    saveExpandedProjectIds(expandedProjectIds);
  }, [expandedProjectIds]);

  // Preserve & restore sidebar scroll position across Cmd+B toggle and tab switches
  useLayoutEffect(() => {
    const el = sidebarScrollRef.current;
    if (!el) return;
    const savedTop = getSavedSidebarScrollTop(activeTab);
    if (savedTop > 0) {
      el.scrollTop = savedTop;
    }
    const tabKey = activeTab;
    return () => {
      if (el) {
        saveSidebarScrollTop(tabKey, el.scrollTop);
      }
    };
  }, [activeTab]);

  // Auto-scroll active session row into view when navigating via Cmd+K, Needs You, workstreams, or history
  const activeRouteSessionId = route.kind === "session" ? route.sessionId : null;
  useEffect(() => {
    if (!activeRouteSessionId || typeof window === "undefined") return;
    const rafId = window.requestAnimationFrame(() => {
      const container = sidebarScrollRef.current;
      if (!container) return;
      const activeRow =
        container.querySelector<HTMLElement>('[data-session-id][data-active="true"]') ??
        container.querySelector<HTMLElement>('[data-testid="sidebar-session-row"][data-active="true"]');
      if (activeRow && typeof activeRow.scrollIntoView === "function") {
        activeRow.scrollIntoView({ block: "nearest" });
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [activeRouteSessionId, activeTab]);

  const raceIdsSignature = useMemo(() => {
    const ids = new Set<string>();
    for (const s of nonArchivedSessions) {
      if (s.raceId?.trim()) ids.add(s.raceId.trim());
    }
    return [...ids].sort().join(",");
  }, [nonArchivedSessions]);
  const racesById = useRacesById(hubUrl, raceIdsSignature);
  const { rooms: activeCollabRooms } = useCollabRoomsList(hubUrl);
  const workstreamById = useMemo(
    () => new Map([...activeWorkstreams, ...archivedWorkstreams].map((w) => [w.id, w])),
    [activeWorkstreams, archivedWorkstreams],
  );
  const resolveSessionRaceInfo = (sess: SessionSummary) => {
    const rid = sess.raceId?.trim();
    if (!rid) return null;
    const race = racesById.get(rid);
    if (!race) return null;
    const lane = race.lanes.find((l) => l.sessionId === sess.id);
    return lane ? { race, lane } : null;
  };

  const handleSelectTab = (tab: SidebarTabId) => {
    if (sidebarScrollRef.current) {
      saveSidebarScrollTop(activeTab, sidebarScrollRef.current.scrollTop);
    }
    setActiveTab(tab);
    saveSidebarTab(tab);
  };

  const hubNetworkKind = classifyHubNetwork(hubUrl);
  const showPublicHttpWarning =
    hubNetworkKind === "public_http" && httpWarningDismissedFor !== hubUrl;

  const primaryNewChatBotId = useMemo(() => {
    if (route.kind === "bot" && bots.some((b) => b.id === route.botId)) {
      return route.botId;
    }
    if (activeSession?.botId && bots.some((b) => b.id === activeSession.botId)) {
      return activeSession.botId;
    }
    return bots[0]?.id ?? null;
  }, [route, activeSession, bots]);

  const primaryNewChatBot = primaryNewChatBotId ? botById.get(primaryNewChatBotId) ?? null : null;

  // Aggregate Bot attention so the "军团" tab pill surfaces pending attention even on "最近"
  const aggregateBotsAttention = useMemo(() => {
    const allBotSessionIds = foldedNonArchivedChains.flatMap((c) => c.allIds);
    return resolveChainAttention(allBotSessionIds, attentionBySessionId);
  }, [foldedNonArchivedChains, attentionBySessionId]);

  // Collect all unique session tags across active sessions for the tag filter pill strip
  const allSessionTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of nonArchivedSessions) {
      for (const rawTag of s.tags ?? []) {
        const clean = rawTag.trim();
        if (!clean) continue;
        counts.set(clean, (counts.get(clean) ?? 0) + 1);
      }
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([tag, count]) => ({ tag, count }));
  }, [nonArchivedSessions]);

  // Clear tag filter automatically if the selected tag no longer exists on any session
  useEffect(() => {
    if (selectedTagFilter && !allSessionTags.some((t) => t.tag === selectedTagFilter)) {
      setSelectedTagFilter(null);
    }
  }, [selectedTagFilter, allSessionTags]);

  const matchesTagFilter = (sess: SessionSummary): boolean => {
    if (!selectedTagFilter) return true;
    return Array.isArray(sess.tags) && sess.tags.includes(selectedTagFilter);
  };

  // Exclude automated Recipe tracking workstreams from default sidebar active/archived business lists
  const visibleActiveWorkstreams = useMemo(
    () => activeWorkstreams.filter((ws) => !isAutomatedRecipeWorkstream(ws)),
    [activeWorkstreams],
  );
  const visibleArchivedWorkstreams = useMemo(
    () => archivedWorkstreams.filter((ws) => !isAutomatedRecipeWorkstream(ws)),
    [archivedWorkstreams],
  );

  // Precompute folded chains per active workstream for zero-duplication calculation
  const workstreamChainsById = useMemo(() => {
    const map = new Map<string, FoldedSessionChain<SessionSummary>[]>();
    for (const ws of visibleActiveWorkstreams) {
      const wsRawSessions = nonArchivedSessions.filter(
        (s) => s.workstreamId === ws.id && matchesTagFilter(s),
      );
      map.set(ws.id, filterActiveFoldedChains(foldRolloverChains(wsRawSessions)));
    }
    return map;
  }, [visibleActiveWorkstreams, nonArchivedSessions, selectedTagFilter]);

  const expandedWorkstreamLaneIds = useMemo(() => {
    const set = new Set<string>();
    if (!workstreamsExpanded) return set;
    for (const ws of visibleActiveWorkstreams) {
      const isActiveSessionWs =
        route.kind === "session" && activeSession?.workstreamId === ws.id;
      const isExpanded = expandedWorkstreamIds[ws.id] ?? isActiveSessionWs;
      if (isExpanded) {
        for (const chain of workstreamChainsById.get(ws.id) ?? []) {
          set.add(chain.logicalLaneId);
        }
      }
    }
    return set;
  }, [
    workstreamsExpanded,
    visibleActiveWorkstreams,
    route.kind,
    activeSession?.workstreamId,
    expandedWorkstreamIds,
    workstreamChainsById,
  ]);

  const recentChains = useMemo(() => {
    const all = computeRecentSidebarChains({
      foldedNonArchivedChains,
      tempSessionChains,
      excludedLogicalLaneIds: expandedWorkstreamLaneIds,
    });
    if (!selectedTagFilter) return all;
    return all.filter((c) => matchesTagFilter(c.latest));
  }, [foldedNonArchivedChains, tempSessionChains, expandedWorkstreamLaneIds, selectedTagFilter]);

  const visibleRecentChains = useMemo(
    () => sliceChainsRevealingActive(recentChains, 12, showAllRecentSessions, activeRouteSessionId),
    [recentChains, showAllRecentSessions, activeRouteSessionId],
  );

  // Prune bulk selection if sessions were archived/deleted externally
  const selectableSessionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const c of foldedNonArchivedChains) {
      if (matchesTagFilter(c.latest)) ids.add(c.latest.id);
    }
    for (const c of tempSessionChains) {
      if (matchesTagFilter(c.latest)) ids.add(c.latest.id);
    }
    return [...ids];
  }, [foldedNonArchivedChains, tempSessionChains, selectedTagFilter]);

  useEffect(() => {
    if (bulkSelectedIds.size === 0) return;
    const valid = new Set(selectableSessionIds);
    let changed = false;
    const next = new Set<string>();
    for (const id of bulkSelectedIds) {
      if (valid.has(id)) next.add(id);
      else changed = true;
    }
    if (changed) setBulkSelectedIds(next);
  }, [selectableSessionIds, bulkSelectedIds]);

  const handleToggleBulkSelect = (sessionId: string) => {
    setBulkSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
  };

  const handleOpenEditTags = (sess: SessionSummary) => {
    setEditingTagsSession(sess);
    setEditingTagsList([...(sess.tags ?? [])]);
    setTagDraftInput("");
  };

  const handleAddDraftTagsToList = (rawText: string) => {
    const parts = rawText
      .split(/[,，\n]+/)
      .map((s) => s.trim().replace(/\s+/g, "-").toLowerCase().slice(0, 32))
      .filter(Boolean);
    if (parts.length === 0) return;
    setEditingTagsList((prev) => {
      const seen = new Set(prev);
      const next = [...prev];
      for (const p of parts) {
        if (!seen.has(p) && next.length < 16) {
          seen.add(p);
          next.push(p);
        }
      }
      return next;
    });
    setTagDraftInput("");
  };

  const handleSaveSessionTags = async () => {
    if (!editingTagsSession || savingTags) return;
    const finalTags = [...editingTagsList];
    const extraParts = tagDraftInput
      .split(/[,，\n]+/)
      .map((s) => s.trim().replace(/\s+/g, "-").toLowerCase().slice(0, 32))
      .filter(Boolean);
    for (const p of extraParts) {
      if (!finalTags.includes(p) && finalTags.length < 16) {
        finalTags.push(p);
      }
    }
    setSavingTags(true);
    try {
      await updateSessionApi(hubUrl, editingTagsSession.id, { tags: finalTags });
      toast.success("已更新会话标签");
      setEditingTagsSession(null);
      setTagDraftInput("");
      await onRefreshSessions?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "更新会话标签失败");
    } finally {
      setSavingTags(false);
    }
  };
  const workstreamBadgeCount = totalWorkstreamAttention ?? totalWorkstreamPendingApprovals;

  const renderWorkstreamItem = (ws: WorkstreamSummary) => {
    const wsChains = workstreamChainsById.get(ws.id) ?? [];
    const wsAttention = attentionByWorkstreamId?.get(ws.id) ?? null;
    const wsPendingApprovals = pendingApprovalsByWorkstreamId.get(ws.id) ?? 0;
    const isWsActive = route.kind === "workstream" && route.workstreamId === ws.id;
    const isActiveSessionWs =
      route.kind === "session" && activeSession?.workstreamId === ws.id;
    const isExpanded = expandedWorkstreamIds[ws.id] ?? isActiveSessionWs;
    const displayedWsChains = sliceChainsRevealingActive(wsChains, 8, false, activeRouteSessionId);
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
                width: 20,
                height: 26,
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
            <span style={{ width: 20, flexShrink: 0 }} />
          )}
          <button
            type="button"
            onClick={() => onNavigate({ kind: "workstream", workstreamId: ws.id })}
            title={
              wsAttention && wsAttention.total > 0
                ? `${ws.title} · ${wsAttention.breakdownText}`
                : ws.title
            }
            style={{
              flex: 1,
              minWidth: 0,
              border: "none",
              background: "transparent",
              padding: "6px 8px 6px 2px",
              color:
                isWsActive || isActiveSessionWs ? "var(--text-primary)" : "var(--text-primary)",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 6,
              fontSize: "var(--font-size-base)",
              fontWeight: isWsActive ? 600 : isActiveSessionWs ? 550 : 460,
              cursor: "pointer",
              textAlign: "left",
            }}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 }}>
              <Layers
                size={13}
                color={
                  isWsActive || isActiveSessionWs ? "var(--accent-primary)" : "var(--text-muted)"
                }
                style={{ flexShrink: 0 }}
              />
              <span
                style={{
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {ws.title}
              </span>
            </span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
              {wsAttention && wsAttention.total > 0 ? (
                <SidebarAttentionBadge
                  attention={wsAttention}
                  compact={true}
                  testId="sidebar-workstream-attention-badge"
                />
              ) : wsPendingApprovals > 0 ? (
                <span
                  className="ui-badge ui-badge-warn"
                  style={{
                    padding: "0 4px",
                    fontSize: 10,
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 2,
                  }}
                  title={`${wsPendingApprovals} 条待审批`}
                >
                  <span className="status-dot warn" style={{ width: 5, height: 5 }} />
                  {wsPendingApprovals}
                </span>
              ) : null}
              {activeLogicalCount > 0 && (
                <span className="ui-badge" style={{ padding: "0 5px", fontSize: 10.5 }}>
                  {activeLogicalCount}
                </span>
              )}
            </span>
          </button>
        </div>

        {isExpanded && wsChains.length > 0 && (
          <div
            style={{
              paddingLeft: 14,
              display: "flex",
              flexDirection: "column",
              gap: 1,
              marginTop: 1,
            }}
          >
            {displayedWsChains.map((chain) => {
              const ss = chain.latest;
              const active =
                route.kind === "session" &&
                (effectiveHighlightedSection === "workstream" || activeTab === "workstreams") &&
                chain.allIds.includes(route.sessionId);
              const chainAttention = resolveChainAttention(chain.allIds, attentionBySessionId);
              const hasChainAttention = Boolean(chainAttention && chainAttention.total > 0);
              const baseDerived = resolveEffectiveDerivedState(ss);
              const effectiveDerived =
                hasChainAttention && baseDerived !== "closed" ? "needs_you" : baseDerived;
              const derivedMeta = getSessionDerivedStateMeta(effectiveDerived);
              const botName = botById.get(ss.botId)?.name;
              const hasChainApproval = chain.allIds.some((id) =>
                pendingApprovalSessionIds.has(id),
              );
              const activeSidechatsCount =
                typeof ss.activeSidechatsCount === "number" && ss.activeSidechatsCount > 0
                  ? Math.trunc(ss.activeSidechatsCount)
                  : 0;
              const showSidechatIdleRunning =
                effectiveDerived === "idle" && activeSidechatsCount > 0;
              const wsRowDotClass = showSidechatIdleRunning ? "running" : derivedMeta.dotClass;
              const rolloverBadge = formatRolloverBadge(chain.rolloverCount);
              const wsSessTitle = getSessionDisplayTitle(ss, botName);
              const statusLabel =
                hasChainAttention && chainAttention
                  ? `${derivedMeta.label} (${chainAttention.breakdownText})`
                  : effectiveDerived === "closed"
                    ? getSessionStatusMeta(ss.status).label
                    : showSidechatIdleRunning
                      ? activeSidechatsCount === 1
                        ? "有 1 个旁聊正在后台运行"
                        : `有 ${activeSidechatsCount} 个旁聊正在后台运行`
                      : derivedMeta.label;
              const metaParts = [ss.stageTag, botName, formatRelativeTime(ss.updatedAt)].filter(
                (v): v is string => Boolean(v),
              );

              return (
                <button
                  key={`${ws.id}-${chain.logicalLaneId}`}
                  type="button"
                  className="sidebar-nav-item"
                  data-active={active}
                  data-session-id={ss.id}
                  style={{
                    padding: "5px 8px",
                    flexDirection: "column",
                    alignItems: "stretch",
                    gap: 2,
                  }}
                  onClick={(e) => {
                    if (
                      (e.metaKey || e.ctrlKey || e.altKey) &&
                      route.kind === "session" &&
                      activeSession
                    ) {
                      e.preventDefault();
                      if (!chain.allIds.includes(activeSession.id) && ss.id !== activeSession.id) {
                        dispatchOpenSplitSession(ss.id);
                      }
                      return;
                    }
                    onNavigate(
                      { kind: "session", sessionId: ss.id },
                      { sidebarSection: "workstream" },
                    );
                  }}
                  title={
                    chain.rolloverCount > 0
                      ? `${wsSessTitle} · ${statusLabel} · Gen#${chain.generationIndex} (${rolloverBadge})`
                      : `${wsSessTitle} · ${statusLabel}`
                  }
                >
                  <span
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 7,
                      minWidth: 0,
                      width: "100%",
                    }}
                  >
                    <span
                      className={`status-dot ${wsRowDotClass}`}
                      style={{ width: 6, height: 6, flexShrink: 0 }}
                      title={statusLabel}
                    />
                    <span
                      style={{
                        flex: 1,
                        minWidth: 0,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        fontSize: "var(--font-size-sm)",
                        fontWeight: active ? 600 : 480,
                      }}
                    >
                      {wsSessTitle}
                    </span>
                  </span>
                  <span
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 4,
                      paddingLeft: 13,
                      minWidth: 0,
                    }}
                  >
                    <span
                      style={{
                        flex: 1,
                        minWidth: 0,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        fontSize: "var(--font-size-xs)",
                        color: "var(--text-muted)",
                      }}
                    >
                      {metaParts.join(" · ")}
                    </span>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                      {hasChainAttention && chainAttention ? (
                        <SidebarAttentionBadge
                          attention={chainAttention}
                          derivedStateAttr={effectiveDerived}
                        />
                      ) : hasChainApproval ? (
                        <span
                          className="ui-badge ui-badge-warn"
                          style={{ padding: "0 4px", fontSize: 10 }}
                          title="存在待审批操作"
                        >
                          待审
                        </span>
                      ) : derivedMeta.showPillInSidebar ? (
                        <span
                          className={`ui-badge ${derivedMeta.badgeClass}`}
                          style={{ padding: "0 4px", fontSize: 10 }}
                          title={statusLabel}
                        >
                          {derivedMeta.shortLabel}
                        </span>
                      ) : null}
                      <SidebarSidechatRunningBadge count={activeSidechatsCount} />
                      <PlanMiniBadge sess={ss} />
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
                  </span>
                </button>
              );
            })}
            {wsChains.length > displayedWsChains.length && (
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                style={{ justifyContent: "flex-start", fontSize: 11, color: "var(--text-muted)" }}
                onClick={() => onNavigate({ kind: "workstream", workstreamId: ws.id })}
              >
                查看全部 {wsChains.length} 条任务链…
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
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
      {/* Top 48px Brand + Multi-Hub Switcher Popover + Theme/Collapse controls */}
      <div
        className="nous-topbar nous-sidebar-topbar"
        data-testid="sidebar-topbar"
        data-mac-overlay={isMacOverlay ? "true" : "false"}
        {...macDragRegionProps(isMacOverlay)}
      >
        <HubSwitcherPopover
          open={hubSwitcherOpen}
          onOpenChange={onHubSwitcherOpenChange}
          hubUrl={hubUrl}
          activeProfile={activeProfile}
          switchingHub={switchingHub}
          hubNetworkKind={hubNetworkKind}
          hubTransport={hubTransport}
          reprobingLan={reprobingLan}
          canReprobeLan={canReprobeLan}
          onReprobeLan={onReprobeLan}
          localProfiles={localProfiles}
          savedHubs={savedHubs}
          onConnectLocalProfile={onConnectLocalProfile}
          onConnectSavedHub={onConnectSavedHub}
          onOpenSettings={() => onNavigate({ kind: "settings" })}
          onDisconnect={onDisconnect}
        />

        <div style={{ display: "flex", alignItems: "center", gap: 2 }}>
          {!isMobileViewport && (
            <>
              <button
                type="button"
                className="nous-icon-btn"
                onClick={onToggleTheme}
                title="切换浅色 / 深色主题"
                aria-label="切换浅色或深色主题"
              >
                {resolvedTheme === "light" ? <Moon size={14} /> : <Sun size={14} />}
              </button>
              <button
                type="button"
                className="nous-icon-btn"
                onClick={onHideSidebar}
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
              className="nous-icon-btn"
              onClick={onCloseMobileDrawer}
              aria-label="关闭菜单"
            >
              <X size={15} />
            </button>
          )}
        </div>
      </div>

      {/* Slimmed Top Pinned Chrome (~66px below 48px topbar = ~114px total) */}
      <div className="nous-sidebar-top-chrome" data-testid="sidebar-top-chrome">
        {/* Row 1: Primary + 新建对话 ▾ split button (Race & New Workstream folded into chevron) + compact ⌘K Omni-Search trigger */}
        <div className="nous-sidebar-action-row">
          <div className="nous-new-chat-split" data-testid="sidebar-new-chat-group" style={{ flex: 1, minWidth: 0 }}>
            <button
              id="sidebar-new-chat-btn"
              type="button"
              className="nous-new-chat-main"
              onClick={() => {
                if (primaryNewChatBotId) {
                  void onCreateSessionForBot(primaryNewChatBotId);
                } else {
                  onOpenCreateBot();
                }
              }}
              title={
                primaryNewChatBot
                  ? `与 ${primaryNewChatBot.name} 新建对话 (${formatShortcut("N")})`
                  : "新建 Bot 并开始对话"
              }
            >
              <Plus size={13.5} style={{ flexShrink: 0 }} />
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                新建对话
              </span>
            </button>
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  data-testid="sidebar-new-chat-dropdown-trigger"
                  className="nous-new-chat-caret"
                  aria-label="更多新建选项（选择 Bot / 多路赛马 / 新建需求）"
                  title="选择指定 Bot、发起多路赛马或新建需求"
                >
                  <ChevronDown size={12} />
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  className="radix-menu nous-new-chat-menu"
                  data-testid="sidebar-new-chat-menu"
                  side="bottom"
                  align="end"
                  sideOffset={6}
                >
                  {/* Top compact quick-create actions (always reachable, never buried below long bot lists) */}
                  <div data-testid="sidebar-new-chat-quick-actions">
                    <DropdownMenu.Item
                      data-testid="open-create-room-modal-btn"
                      className="radix-menu-item"
                      onSelect={() => dispatchOpenBroadcastModal({ intent: "collab_room" })}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                        <Users size={12.5} color="var(--accent-primary)" />
                        <span>新建协作室 / 群聊 (CollabRoom)</span>
                      </span>
                    </DropdownMenu.Item>
                    <DropdownMenu.Item
                      data-testid="open-broadcast-modal-btn"
                      className="radix-menu-item"
                      onSelect={() => dispatchOpenBroadcastModal()}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                        <Columns2 size={12.5} color="var(--accent-primary)" />
                        <span>多路赛马 / A-B 对比</span>
                      </span>
                    </DropdownMenu.Item>
                    <DropdownMenu.Item
                      data-testid="sidebar-dropdown-create-workstream"
                      className="radix-menu-item"
                      onSelect={onOpenCreateWorkstream}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                        <Layers size={12.5} color="var(--accent-primary)" />
                        <span>新建需求</span>
                      </span>
                    </DropdownMenu.Item>
                    <DropdownMenu.Item
                      data-testid="sidebar-dropdown-create-bot"
                      className="radix-menu-item"
                      onSelect={onOpenCreateBot}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                        <Bot size={12.5} color="var(--text-muted)" />
                        <span>新建 Bot</span>
                      </span>
                    </DropdownMenu.Item>
                  </div>

                  <DropdownMenu.Separator
                    style={{ height: 1, background: "var(--border-hairline)", margin: "4px 0" }}
                  />

                  <div
                    style={{
                      padding: "3px 8px 4px",
                      fontSize: 10.5,
                      fontWeight: 600,
                      color: "var(--text-muted)",
                    }}
                  >
                    选择 Bot 开始对话
                  </div>
                  <div
                    data-testid="sidebar-new-chat-bot-list"
                    style={{ maxHeight: 236, overflowY: "auto" }}
                  >
                    {bots.map((b) => {
                      const bNode = nodeById.get(b.defaultNodeId);
                      const providerBadge = formatProviderShortBadge(b.defaultProvider);
                      return (
                        <DropdownMenu.Item
                          key={b.id}
                          className="radix-menu-item nous-new-chat-bot-item"
                          onSelect={() => void onCreateSessionForBot(b.id)}
                        >
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0, flex: 1 }}>
                            <span
                              className={`status-dot ${bNode?.status === "online" ? "online" : "offline"}`}
                              style={{ width: 6, height: 6, flexShrink: 0 }}
                            />
                            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {b.name}
                            </span>
                          </span>
                          {providerBadge && (
                            <span
                              className="ui-badge"
                              style={{
                                fontSize: 10,
                                padding: "0 5px",
                                height: 17,
                                flexShrink: 0,
                                color: "var(--text-muted)",
                              }}
                            >
                              {providerBadge}
                            </span>
                          )}
                        </DropdownMenu.Item>
                      );
                    })}
                    {bots.length === 0 && (
                      <div style={{ padding: "6px 10px", fontSize: 12, color: "var(--text-muted)" }}>
                        暂无可用 Bot
                      </div>
                    )}
                  </div>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          </div>

          <button
            id="cmdk-trigger-btn"
            type="button"
            className="nous-sidebar-cmdk-btn"
            onClick={onOpenCmdk}
            title={`统一搜索与命令 (${formatShortcut("K")}) · 全文检索 (${formatShortcut("F", { shift: true })})`}
            aria-label={`搜索或命令 (${formatShortcut("K")})`}
          >
            <Search size={12.5} style={{ flexShrink: 0 }} />
            {!isMobileViewport ? (
              <kbd className="nous-kbd" style={{ height: 17, fontSize: 10 }}>
                {formatShortcut("K")}
              </kbd>
            ) : (
              <span>搜索</span>
            )}
          </button>
        </div>

        {/* Row 2: Scheme A Minimalist Top Quick-Nav — ONLY 收件箱 (zero overlap with the 4 bottom tabs) */}
        <nav className="nous-sidebar-primary-nav" aria-label="主导航" data-testid="sidebar-primary-nav">
          <button
            id="nav-inbox"
            type="button"
            data-testid="sidebar-nav-inbox"
            className="nous-sidebar-nav-pill nous-sidebar-nav-pill--single"
            data-active={route.kind === "inbox" || Boolean(needsYouDrawerOpen)}
            title="收件箱 / 待你处理 (Needs You)"
            onClick={() =>
              resolveSidebarInboxClick({
                routeKind: route.kind,
                isMobileViewport,
                onOpenNeedsYouDrawer,
                onCloseMobileDrawer,
                onNavigate,
              })
            }
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 }}>
              <Inbox size={13} style={{ flexShrink: 0 }} />
              <span className="nous-sidebar-nav-pill-label">收件箱</span>
            </span>
            {inboxBadgeCount > 0 && (
              <span
                className="ui-badge ui-badge-danger"
                style={{ padding: "0 5px", fontSize: 10, minWidth: 16, fontVariantNumeric: "tabular-nums" }}
              >
                {inboxBadgeCount}
              </span>
            )}
          </button>
        </nav>
      </div>

      {/* Scrollable Tab Content Area (Sessions own the viewport starting at ~114px) */}
      <div
        ref={sidebarScrollRef}
        className="nous-sidebar-scroll-fade"
        onScroll={(e) => saveSidebarScrollTop(activeTab, e.currentTarget.scrollTop)}
        style={{
          flex: 1,
          overflowY: "auto",
          padding: "6px 8px 20px",
          display: "flex",
          flexDirection: "column",
          gap: 10,
        }}
      >
        {/* Compact inline view switcher + bulk-select icon toggle inside sessions header */}
        <div className="nous-sidebar-sessions-toolbar" data-testid="sidebar-sessions-header">
          <div
            className="nous-sidebar-inline-tabs"
            role="tablist"
            aria-label="侧边栏视图切换"
            data-testid="sidebar-view-tabs"
          >
            {SIDEBAR_TABS.map((tab) => {
              const isSelected = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  data-testid={`sidebar-tab-${tab.id}`}
                  className="nous-sidebar-inline-tab"
                  data-active={isSelected}
                  onClick={() => handleSelectTab(tab.id)}
                >
                  <span>{tab.label}</span>
                  {tab.id === "workstreams" && workstreamBadgeCount > 0 && (
                    <span
                      className="status-dot warn"
                      style={{ width: 5, height: 5 }}
                      title={`${workstreamBadgeCount} 条需求待处理`}
                    />
                  )}
                  {tab.id === "bots" &&
                    activeTab !== "bots" &&
                    aggregateBotsAttention &&
                    aggregateBotsAttention.total > 0 && (
                      <SidebarAttentionBadge
                        attention={aggregateBotsAttention}
                        compact={true}
                        testId="sidebar-bot-attention-badge"
                      />
                    )}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            data-testid="sidebar-bulk-manage-btn"
            data-active={bulkMode ? "true" : "false"}
            className={`ui-btn ui-btn-xs nous-sidebar-bulk-icon-btn ${bulkMode ? "ui-btn-selected" : "ui-btn-ghost"}`}
            onClick={() => {
              setBulkMode((prev) => {
                if (prev) setBulkSelectedIds(new Set());
                return !prev;
              });
            }}
            title={bulkMode ? "退出多选管理模式" : "多选批量管理会话（加标签 / 归档 / 删除）"}
            aria-label={bulkMode ? "退出多选管理" : "多选管理"}
            aria-pressed={bulkMode}
          >
            <CheckSquare size={12.5} />
          </button>
        </div>

        {/* Compact Tag Filter Pill Strip (only shown when any session has tags; Craft 3.0 .ui-btn-selected) */}
        {allSessionTags.length > 0 && (
          <div
            data-testid="sidebar-tag-filter-strip"
            style={{
              display: "flex",
              alignItems: "center",
              gap: 4,
              flexWrap: "wrap",
            }}
          >
            <button
              type="button"
              data-testid="sidebar-tag-pill-all"
              className={`ui-btn ui-btn-xs ${selectedTagFilter === null ? "ui-btn-selected" : "ui-btn-ghost"}`}
              style={{ height: 21, padding: "0 7px", fontSize: 10.5, borderRadius: 999 }}
              onClick={() => setSelectedTagFilter(null)}
            >
              全部
            </button>
            {allSessionTags.map(({ tag, count }) => {
              const activeTag = selectedTagFilter === tag;
              return (
                <button
                  key={tag}
                  type="button"
                  data-testid="sidebar-tag-pill"
                  data-tag={tag}
                  data-active={activeTag ? "true" : "false"}
                  className={`ui-btn ui-btn-xs ${activeTag ? "ui-btn-selected" : "ui-btn-ghost"}`}
                  style={{
                    height: 21,
                    padding: "0 7px",
                    fontSize: 10.5,
                    borderRadius: 999,
                    gap: 3,
                    border: activeTag ? undefined : "1px solid var(--border-hairline)",
                  }}
                  onClick={() => setSelectedTagFilter((prev) => (prev === tag ? null : tag))}
                >
                  <Tag size={9.5} />
                  <span>{tag}</span>
                  <span className="mono" style={{ fontSize: 9.5, opacity: 0.75 }}>
                    {count}
                  </span>
                </button>
              );
            })}
          </div>
        )}
        {/* TAB 1: 最近 (Active Workstreams compactly + Deduplicated Recent Folded Chains) */}
        {activeTab === "recent" && (
          <>
            {visibleActiveWorkstreams.length > 0 && (
              <div data-testid="sidebar-recent-workstreams">
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    padding: "2px 6px 4px",
                    fontSize: "var(--font-size-xs)",
                    fontWeight: 600,
                    color: "var(--text-muted)",
                    letterSpacing: "0.02em",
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
                    <span>进行中需求 ({visibleActiveWorkstreams.length})</span>
                  </button>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 2 }}>
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      style={{ height: 20, padding: "0 5px", fontSize: 10.5 }}
                      onClick={() => onNavigate(defaultWorkstreamsRoute)}
                      title="查看全部需求总览"
                    >
                      总览
                    </button>
                    <button
                      id="sidebar-create-workstream-btn"
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      style={{ height: 20, width: 20, padding: 0 }}
                      onClick={onOpenCreateWorkstream}
                      title="新建需求 / Workstream"
                      aria-label="新建需求 / Workstream"
                    >
                      <Plus size={12} />
                    </button>
                  </div>
                </div>

                {workstreamsExpanded && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                    {workstreamsTabSurfaces.map((entry) => {
                      const isSurfActive =
                        route.kind === "plugin" &&
                        route.pluginId === entry.plugin.id &&
                        route.surfaceId === entry.surface.id;
                      const topBadge = entry.isEnabled ? entry.plugin.summaryBadges[0] : undefined;
                      return (
                        <button
                          key={`recent-plugin-${entry.plugin.id}:${entry.surface.id}`}
                          type="button"
                          className="sidebar-nav-item"
                          data-testid={`sidebar-recent-plugin-surface-${entry.plugin.id}-${entry.surface.id}`}
                          data-active={isSurfActive}
                          style={{ padding: "5px 8px", fontSize: "var(--font-size-sm)" }}
                          onClick={() =>
                            onNavigate({
                              kind: "plugin",
                              pluginId: entry.plugin.id,
                              surfaceId: entry.surface.id,
                              slot: "workstreams.tab",
                            })
                          }
                          title={`${entry.plugin.name} · ${entry.surface.title}`}
                        >
                          <span
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 6,
                              minWidth: 0,
                              overflow: "hidden",
                            }}
                          >
                            {entry.isPendingApproval ? (
                              <ShieldAlert size={12.5} color="var(--status-warn)" style={{ flexShrink: 0 }} />
                            ) : (
                              <Puzzle size={12.5} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
                            )}
                            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {entry.surface.title}
                            </span>
                          </span>
                          <span className="nous-sidebar-plugin-badges">
                            {entry.isPendingApproval && (
                              <span className="nous-ws-slot-tab-badge" data-tone="warn">
                                待审批
                              </span>
                            )}
                            {topBadge && (
                              <span
                                className="nous-ws-slot-tab-badge"
                                data-tone={topBadge.tone ?? "neutral"}
                              >
                                {topBadge.count !== undefined ? topBadge.count : topBadge.label}
                              </span>
                            )}
                          </span>
                        </button>
                      );
                    })}
                    {visibleActiveWorkstreams.map(renderWorkstreamItem)}
                  </div>
                )}
              </div>
            )}

            <div data-testid="sidebar-recent-sessions">
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  padding: "2px 6px 4px",
                  fontSize: "var(--font-size-xs)",
                  fontWeight: 600,
                  color: "var(--text-muted)",
                  letterSpacing: "0.02em",
                }}
              >
                <span>最近对话 ({recentChains.length + activeCollabRooms.length})</span>
                <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  <button
                    type="button"
                    data-testid="sidebar-quick-new-room-btn"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    style={{ height: 20, padding: "0 5px", fontSize: 10.5 }}
                    onClick={() => dispatchOpenBroadcastModal({ intent: "collab_room" })}
                    title="新建多智能体协作室 / 群聊"
                    aria-label="新建协作室"
                  >
                    <Users size={11} /> 建群
                  </button>
                  {visibleActiveWorkstreams.length === 0 && (
                    <button
                      id="sidebar-create-workstream-btn"
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      style={{ height: 20, padding: "0 5px", fontSize: 10.5 }}
                      onClick={onOpenCreateWorkstream}
                      title="新建需求 / Workstream"
                      aria-label="新建需求 / Workstream"
                    >
                      <Plus size={11} /> 需求
                    </button>
                  )}
                </div>
              </div>

              {activeCollabRooms.length > 0 && (
                <div
                  data-testid="sidebar-collab-rooms-list"
                  style={{ display: "flex", flexDirection: "column", gap: 2, marginBottom: 4 }}
                >
                  {activeCollabRooms.map((room) => {
                    const isRoomActive = route.kind === "room" && route.roomId === room.id;
                    const linkedWs = room.workstreamId
                      ? workstreamById.get(room.workstreamId)
                      : undefined;
                    const roomDotClass =
                      room.status === "active"
                        ? "running"
                        : room.status === "paused" || room.status === "review"
                          ? "warn"
                          : "online";
                    return (
                      <button
                        key={room.id}
                        type="button"
                        className="sidebar-nav-item"
                        data-testid={`sidebar-collab-room-row-${room.id}`}
                        data-room-id={room.id}
                        data-active={isRoomActive}
                        style={{
                          padding: "6px 8px",
                          flexDirection: "column",
                          alignItems: "stretch",
                          gap: 3,
                        }}
                        onClick={() => onNavigate({ kind: "room", roomId: room.id })}
                        title={`${room.title} · ${formatCollabKindLabel(room.kind)} · ${room.memberCount} 成员`}
                      >
                        <span
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 6,
                            width: "100%",
                            minWidth: 0,
                          }}
                        >
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                            <span
                              className={`status-dot ${roomDotClass}`}
                              style={{ width: 6, height: 6, flexShrink: 0 }}
                            />
                            <Users size={12} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
                            <span
                              style={{
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                                fontSize: "var(--font-size-sm)",
                                fontWeight: isRoomActive ? 650 : 520,
                              }}
                            >
                              {room.title}
                            </span>
                          </span>
                          <span
                            className="ui-badge"
                            style={{ fontSize: 9.5, padding: "0 5px", flexShrink: 0 }}
                          >
                            {room.memberCount}
                          </span>
                        </span>
                        <span
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 4,
                            paddingLeft: 12,
                            fontSize: 10.5,
                            color: "var(--text-muted)",
                          }}
                        >
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 4, minWidth: 0, overflow: "hidden" }}>
                            <span className="ui-badge" style={{ fontSize: 9.5, padding: "0 4px" }}>
                              {formatCollabKindLabel(room.kind)}
                            </span>
                            {linkedWs && (
                              <span
                                style={{
                                  color: "var(--accent-primary)",
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                  whiteSpace: "nowrap",
                                  maxWidth: 96,
                                }}
                              >
                                {linkedWs.title}
                              </span>
                            )}
                          </span>
                          <span style={{ flexShrink: 0 }}>{formatRelativeTime(room.updatedAt)}</span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              {visibleRecentChains.length > 0 ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                  {(() => {
                    // Group sessions sharing the same raceId (>=2 chains) into collapsible SidebarRaceGroups
                    const chainsByRaceId = new Map<string, FoldedSessionChain<SessionSummary>[]>();
                    for (const ch of visibleRecentChains) {
                      const rid = ch.latest.raceId?.trim();
                      if (rid) {
                        const arr = chainsByRaceId.get(rid) ?? [];
                        arr.push(ch);
                        chainsByRaceId.set(rid, arr);
                      }
                    }
                    const renderedRaceIds = new Set<string>();
                    return visibleRecentChains.map((chain) => {
                      const sess = chain.latest;
                      const rid = sess.raceId?.trim();
                      const raceGroup = rid ? chainsByRaceId.get(rid) : undefined;
                      if (rid && raceGroup && raceGroup.length >= 2) {
                        if (renderedRaceIds.has(rid)) return null;
                        renderedRaceIds.add(rid);
                        const escalatedApprovals = raceGroup.reduce((acc, member) => {
                          const att = resolveChainAttention(member.allIds, attentionBySessionId);
                          return acc + (att?.approvals ?? 0);
                        }, 0);
                        return (
                          <SidebarRaceGroup
                            key={`race-group-${rid}`}
                            raceId={rid}
                            race={racesById.get(rid) ?? null}
                            sessions={raceGroup.map((m) => m.latest)}
                            activeSessionId={route.kind === "session" ? route.sessionId : null}
                            escalatedApprovalsCount={escalatedApprovals}
                            onNavigateSession={(sid) =>
                              onNavigate({ kind: "session", sessionId: sid }, { sidebarSection: "temp" })
                            }
                          >
                            {raceGroup.map((member) => {
                              const ms = member.latest;
                              return (
                                <SidebarSessionRow
                                  key={`recent-${member.logicalLaneId}`}
                                  chain={member}
                                  section={ms.workstreamId ? "workstream" : "temp"}
                                  showBotBadge={true}
                                  active={
                                    route.kind === "session" && member.allIds.includes(route.sessionId)
                                  }
                                  activePrimarySessionId={activeSession?.id ?? null}
                                  isSessionRoute={route.kind === "session"}
                                  botName={botById.get(ms.botId)?.name}
                                  raceInfo={resolveSessionRaceInfo(ms)}
                                  attention={resolveChainAttention(member.allIds, attentionBySessionId)}
                                  isRenaming={renamingSessionId === ms.id}
                                  renameDraft={renameDraft}
                                  onChangeRenameDraft={onChangeRenameDraft}
                                  onStartRename={onStartRename}
                                  onCancelRename={onCancelRename}
                                  onCommitRename={onCommitRename}
                                  onNavigate={onNavigate}
                                  onTogglePin={onTogglePinSession}
                                  onArchive={onArchiveSession}
                                  onDelete={onDeleteSession}
                                  bulkMode={bulkMode}
                                  bulkSelected={bulkSelectedIds.has(ms.id)}
                                  onToggleBulkSelect={handleToggleBulkSelect}
                                  onEditTags={handleOpenEditTags}
                                />
                              );
                            })}
                          </SidebarRaceGroup>
                        );
                      }
                      return (
                        <SidebarSessionRow
                          key={`recent-${chain.logicalLaneId}`}
                          chain={chain}
                          section={sess.workstreamId ? "workstream" : "temp"}
                          showBotBadge={true}
                          active={
                            route.kind === "session" && chain.allIds.includes(route.sessionId)
                          }
                          activePrimarySessionId={activeSession?.id ?? null}
                          isSessionRoute={route.kind === "session"}
                          botName={botById.get(sess.botId)?.name}
                          raceInfo={resolveSessionRaceInfo(sess)}
                          attention={resolveChainAttention(chain.allIds, attentionBySessionId)}
                          isRenaming={renamingSessionId === sess.id}
                          renameDraft={renameDraft}
                          onChangeRenameDraft={onChangeRenameDraft}
                          onStartRename={onStartRename}
                          onCancelRename={onCancelRename}
                          onCommitRename={onCommitRename}
                          onNavigate={onNavigate}
                          onTogglePin={onTogglePinSession}
                          onArchive={onArchiveSession}
                          onDelete={onDeleteSession}
                          bulkMode={bulkMode}
                          bulkSelected={bulkSelectedIds.has(sess.id)}
                          onToggleBulkSelect={handleToggleBulkSelect}
                          onEditTags={handleOpenEditTags}
                        />
                      );
                    });
                  })()}
                  {recentChains.length > 12 && (
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      style={{
                        justifyContent: "flex-start",
                        fontSize: 11,
                        color: "var(--text-muted)",
                        paddingLeft: 8,
                        marginTop: 2,
                      }}
                      onClick={() => setShowAllRecentSessions((v) => !v)}
                    >
                      {showAllRecentSessions
                        ? "收起较早对话"
                        : `展开剩余 ${recentChains.length - 12} 条`}
                    </button>
                  )}
                </div>
              ) : (
                <div
                  style={{
                    padding: "16px 10px",
                    textAlign: "center",
                    fontSize: "var(--font-size-sm)",
                    color: "var(--text-muted)",
                  }}
                >
                  暂无最近对话，点击上方「新建对话」开始
                </div>
              )}
            </div>
          </>
        )}

        {/* TAB 2: 需求 (Active + Archived Workstreams + Overview Link) */}
        {activeTab === "workstreams" && (
          <div data-testid="sidebar-workstreams-panel" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
              <button
                type="button"
                className="sidebar-nav-item"
                data-testid="sidebar-workstreams-overview-btn"
                data-active={
                  route.kind === "workstreams" ||
                  (route.kind === "plugin" && route.slot === "workstreams.tab")
                }
                style={{ flex: 1, padding: "6px 9px", fontSize: "var(--font-size-sm)" }}
                onClick={() => onNavigate(defaultWorkstreamsRoute)}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                  <Layers size={13} />
                  <span>查看需求总览</span>
                </span>
                <span className="ui-badge" style={{ padding: "0 5px", fontSize: 10.5 }}>
                  {visibleActiveWorkstreams.length}
                </span>
              </button>
              <button
                id="sidebar-create-workstream-btn"
                type="button"
                className="nous-icon-btn"
                onClick={onOpenCreateWorkstream}
                title="新建需求 / Workstream"
                aria-label="新建需求 / Workstream"
              >
                <Plus size={14} />
              </button>
            </div>

            {workstreamsTabSurfaces.length > 0 && (
              <div
                className="nous-sidebar-plugin-section"
                data-testid="sidebar-workstreams-plugin-surfaces"
              >
                <div className="nous-sidebar-plugin-label">自定义视图</div>
                {workstreamsTabSurfaces.map((entry) => {
                  const isSurfActive =
                    route.kind === "plugin" &&
                    route.pluginId === entry.plugin.id &&
                    route.surfaceId === entry.surface.id;
                  return (
                    <button
                      key={`ws-plugin-${entry.plugin.id}:${entry.surface.id}`}
                      type="button"
                      className="sidebar-nav-item"
                      data-testid={`sidebar-plugin-surface-${entry.plugin.id}-${entry.surface.id}`}
                      data-active={isSurfActive}
                      style={{ padding: "6px 9px", fontSize: "var(--font-size-sm)" }}
                      onClick={() =>
                        onNavigate({
                          kind: "plugin",
                          pluginId: entry.plugin.id,
                          surfaceId: entry.surface.id,
                          slot: "workstreams.tab",
                        })
                      }
                      title={`${entry.plugin.name} · ${entry.surface.title}`}
                    >
                      <span
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 6,
                          minWidth: 0,
                          overflow: "hidden",
                        }}
                      >
                        {entry.isPendingApproval ? (
                          <ShieldAlert size={13} color="var(--status-warn)" style={{ flexShrink: 0 }} />
                        ) : (
                          <Puzzle size={13} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
                        )}
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {entry.surface.title}
                        </span>
                      </span>
                      <span className="nous-sidebar-plugin-badges">
                        {entry.isPendingApproval && (
                          <span className="nous-ws-slot-tab-badge" data-tone="warn">
                            待审批
                          </span>
                        )}
                        {entry.isDisabled && (
                          <span className="nous-ws-slot-tab-badge" data-tone="neutral">
                            已禁用
                          </span>
                        )}
                        {entry.isEnabled &&
                          entry.plugin.summaryBadges.slice(0, 2).map((badge, idx) => (
                            <span
                              key={`${badge.label}-${idx}`}
                              className="nous-ws-slot-tab-badge"
                              data-tone={badge.tone ?? "neutral"}
                            >
                              {badge.count !== undefined ? badge.count : badge.label}
                            </span>
                          ))}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              {visibleActiveWorkstreams.map(renderWorkstreamItem)}

              {visibleActiveWorkstreams.length === 0 && (
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-sm"
                  style={{ justifyContent: "flex-start" }}
                  onClick={onOpenCreateWorkstream}
                >
                  <Plus size={13} /> 新建第一个需求
                </button>
              )}

              {visibleArchivedWorkstreams.length > 0 && (
                <div style={{ marginTop: 6 }}>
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
                      <span>已归档 ({visibleArchivedWorkstreams.length})</span>
                    </span>
                    {showArchivedWorkstreams ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                  </button>
                  {showArchivedWorkstreams && (
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: 1,
                        marginTop: 2,
                        paddingLeft: 6,
                      }}
                    >
                      {visibleArchivedWorkstreams.map((ws) => {
                        const isWsActive =
                          route.kind === "workstream" && route.workstreamId === ws.id;
                        return (
                          <button
                            key={ws.id}
                            type="button"
                            className="sidebar-nav-item"
                            data-active={isWsActive}
                            style={{
                              padding: "5px 8px",
                              fontSize: 12,
                              opacity: isWsActive ? 1 : 0.72,
                            }}
                            onClick={() => onNavigate({ kind: "workstream", workstreamId: ws.id })}
                            title={ws.title}
                          >
                            <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                              <Archive size={11} style={{ flexShrink: 0 }} />
                              <span
                                style={{
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                  whiteSpace: "nowrap",
                                }}
                              >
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
          </div>
        )}

        {/* TAB 3: 军团 (Bots List + Quick New Chat + Expandable Bot Sessions) */}
        {activeTab === "bots" && (() => {
          const botEntries = bots.map((bot) => {
            const botChains = foldedNonArchivedChains.filter(
              (c) => c.latest.botId === bot.id && matchesTagFilter(c.latest),
            );
            const runningCount = botChains.filter(
              (c) =>
                c.latest.status === "running" ||
                c.latest.status === "checkpointing" ||
                (c.latest.activeSidechatsCount ?? 0) > 0,
            ).length;
            let waitingCount = 0;
            for (const chain of botChains) {
              const chainAttn = resolveChainAttention(chain.allIds, attentionBySessionId);
              if (
                (chainAttn && chainAttn.total > 0) ||
                resolveEffectiveDerivedState(chain.latest) === "needs_you"
              ) {
                waitingCount += 1;
              }
            }
            const isExpanded = resolveBotGroupExpanded({
              botId: bot.id,
              savedExpanded: expandedBotIds[bot.id],
              route,
              activeSession,
              runningCount,
              waitingCount,
            });
            return { bot, botChains, runningCount, waitingCount, isExpanded };
          });
          const expandableBotEntries = botEntries.filter((e) => e.botChains.length > 0);
          const allBotsExpanded =
            expandableBotEntries.length > 0 && expandableBotEntries.every((e) => e.isExpanded);

          return (
          <div data-testid="sidebar-bots-panel" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                padding: "2px 6px 2px",
                fontSize: "var(--font-size-xs)",
                fontWeight: 600,
                color: "var(--text-muted)",
              }}
            >
              <span>BOTS 军团 ({bots.length})</span>
              <div style={{ display: "inline-flex", alignItems: "center", gap: 2 }}>
                {expandableBotEntries.length > 0 && (
                  <button
                    type="button"
                    data-testid="sidebar-bots-toggle-all-btn"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    style={{ height: 22, padding: "0 5px", fontSize: 10.5, color: "var(--text-muted)" }}
                    onClick={() => {
                      const nextExpanded = !allBotsExpanded;
                      setExpandedBotIds((prev) => {
                        const next = { ...prev };
                        for (const entry of expandableBotEntries) {
                          next[entry.bot.id] = nextExpanded;
                        }
                        return next;
                      });
                    }}
                    title={allBotsExpanded ? "折叠全部 Bot 会话列表" : "展开全部 Bot 会话列表"}
                  >
                    {allBotsExpanded ? "全部折叠" : "全部展开"}
                  </button>
                )}
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  style={{ height: 22, padding: "0 5px", fontSize: 11 }}
                  onClick={onOpenCreateBot}
                  title="新建 Bot"
                >
                  <Plus size={12} /> 新建
                </button>
              </div>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              {botEntries.map(({ bot, botChains, runningCount, waitingCount, isExpanded }) => {
                const bNode = nodeById.get(bot.defaultNodeId);
                const botAllIds = botChains.flatMap((c) => c.allIds);
                const botAttention = resolveChainAttention(botAllIds, attentionBySessionId);
                const interruptedCount = botChains.filter(
                  (c) => c.latest.status === "interrupted_unknown",
                ).length;
                const isBotRoute = route.kind === "bot" && route.botId === bot.id;
                const isActiveSessionBot =
                  route.kind === "session" && activeSession?.botId === bot.id;
                const showAllForBot = Boolean(expandedAllBotSessionIds[bot.id]);
                const displayedBotChains = sliceChainsRevealingActive(
                  botChains,
                  6,
                  showAllForBot,
                  activeRouteSessionId,
                );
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
                  <div key={bot.id} data-testid={`sidebar-bot-group-${bot.id}`} data-expanded={isExpanded ? "true" : "false"}>
                    <div
                      className="sidebar-session-row"
                      data-active={isBotRoute}
                      style={{ alignItems: "center" }}
                    >
                      {botChains.length > 0 ? (
                        <button
                          type="button"
                          data-testid={`sidebar-bot-toggle-${bot.id}`}
                          onClick={() =>
                            setExpandedBotIds((prev) => ({ ...prev, [bot.id]: !isExpanded }))
                          }
                          aria-label={isExpanded ? `收起 ${bot.name} 会话` : `展开 ${bot.name} 会话`}
                          style={{
                            border: "none",
                            background: "transparent",
                            width: 20,
                            height: 26,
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
                        <span style={{ width: 20, flexShrink: 0 }} />
                      )}

                      <button
                        type="button"
                        onClick={() => {
                          const nextSubTab = route.kind === "bot" ? lastBotSubTab : "chats";
                          onNavigate({ kind: "bot", botId: bot.id, subTab: nextSubTab });
                        }}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          border: "none",
                          background: "transparent",
                          padding: "6px 6px 6px 2px",
                          color: "var(--text-primary)",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 6,
                          fontSize: "var(--font-size-base)",
                          fontWeight: isBotRoute ? 600 : isActiveSessionBot ? 550 : 460,
                          cursor: "pointer",
                          textAlign: "left",
                        }}
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                          <span className={`status-dot ${dotClass}`} style={{ width: 6, height: 6 }} />
                          <span
                            style={{
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {bot.name}
                          </span>
                        </span>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
                          {botAttention && botAttention.total > 0 && (
                            <SidebarAttentionBadge
                              attention={botAttention}
                              compact={true}
                              testId="sidebar-bot-attention-badge"
                            />
                          )}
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
                          style={{ height: 24, width: 24, padding: 0 }}
                          title={`与 ${bot.name} 新建对话`}
                          aria-label={`与 ${bot.name} 新建对话`}
                          onClick={(e) => {
                            e.stopPropagation();
                            void onCreateSessionForBot(bot.id);
                          }}
                        >
                          <Plus size={12} />
                        </button>
                      </div>
                    </div>

                    {isExpanded && botChains.length > 0 && (
                      <div
                        style={{
                          paddingLeft: 12,
                          display: "flex",
                          flexDirection: "column",
                          gap: 2,
                          marginTop: 2,
                        }}
                      >
                        {displayedBotChains.map((chain) => {
                          const sess = chain.latest;
                          return (
                            <SidebarSessionRow
                              key={`bot-${chain.logicalLaneId}`}
                              chain={chain}
                              section="bot"
                              active={
                                route.kind === "session" &&
                                chain.allIds.includes(route.sessionId)
                              }
                              activePrimarySessionId={activeSession?.id ?? null}
                              isSessionRoute={route.kind === "session"}
                              botName={botById.get(sess.botId)?.name}
                              raceInfo={resolveSessionRaceInfo(sess)}
                              attention={resolveChainAttention(chain.allIds, attentionBySessionId)}
                              isRenaming={renamingSessionId === sess.id}
                              renameDraft={renameDraft}
                              onChangeRenameDraft={onChangeRenameDraft}
                              onStartRename={onStartRename}
                              onCancelRename={onCancelRename}
                              onCommitRename={onCommitRename}
                              onNavigate={onNavigate}
                              onTogglePin={onTogglePinSession}
                              onArchive={onArchiveSession}
                              onDelete={onDeleteSession}
                              bulkMode={bulkMode}
                              bulkSelected={bulkSelectedIds.has(sess.id)}
                              onToggleBulkSelect={handleToggleBulkSelect}
                              onEditTags={handleOpenEditTags}
                            />
                          );
                        })}
                        {botChains.length > 6 && (
                          <button
                            type="button"
                            className="ui-btn ui-btn-ghost ui-btn-xs"
                            style={{
                              justifyContent: "flex-start",
                              fontSize: 11,
                              color: "var(--text-muted)",
                              paddingLeft: 8,
                            }}
                            onClick={() =>
                              setExpandedAllBotSessionIds((prev) => ({
                                ...prev,
                                [bot.id]: !showAllForBot,
                              }))
                            }
                          >
                            {showAllForBot
                              ? "收起多余会话"
                              : `展开剩余 ${botChains.length - 6} 条`}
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
                  className="ui-btn ui-btn-ghost ui-btn-sm"
                  style={{ justifyContent: "flex-start" }}
                  onClick={onOpenCreateBot}
                >
                  <Plus size={13} /> 新建第一个 Bot
                </button>
              )}
            </div>
          </div>
          );
        })()}

        {/* TAB 4: 项目 (Git Repositories + Expandable Project Sessions) */}
        {activeTab === "projects" && (
          <div data-testid="sidebar-projects-panel" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                padding: "2px 6px 2px",
                fontSize: "var(--font-size-xs)",
                fontWeight: 600,
                color: "var(--text-muted)",
              }}
            >
              <span>项目仓库 ({projects.length})</span>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                style={{ height: 22, padding: "0 5px", fontSize: 11 }}
                onClick={onOpenCreateProject}
                title="添加 Git 项目仓库"
              >
                <Plus size={12} /> 添加
              </button>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              {projects.map((proj) => {
                const projChains = filterActiveFoldedChains(
                  foldRolloverChains(nonArchivedSessions.filter((s) => s.projectId === proj.id)),
                );
                const projAttention = resolveChainAttention(
                  projChains.flatMap((c) => c.allIds),
                  attentionBySessionId,
                );
                const isProjActive = route.kind === "project" && route.projectId === proj.id;
                const isActiveSessionProj =
                  route.kind === "session" && activeSession?.projectId === proj.id;
                const isExpanded = expandedProjectIds[proj.id] ?? isActiveSessionProj;
                const displayedProjChains = sliceChainsRevealingActive(
                  projChains,
                  6,
                  false,
                  activeRouteSessionId,
                );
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
                            width: 20,
                            height: 26,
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
                        <span style={{ width: 20, flexShrink: 0 }} />
                      )}
                      <button
                        type="button"
                        onClick={() => onNavigate({ kind: "project", projectId: proj.id })}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          border: "none",
                          background: "transparent",
                          padding: "6px 8px 6px 2px",
                          color: "var(--text-primary)",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 6,
                          fontSize: "var(--font-size-base)",
                          fontWeight: isProjActive ? 600 : 460,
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
                          <span
                            style={{
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {proj.name}
                          </span>
                        </span>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                          {projAttention && projAttention.total > 0 && (
                            <SidebarAttentionBadge
                              attention={projAttention}
                              compact={true}
                              testId="sidebar-project-attention-badge"
                            />
                          )}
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
                      <div
                        style={{
                          paddingLeft: 14,
                          display: "flex",
                          flexDirection: "column",
                          gap: 1,
                          marginTop: 1,
                        }}
                      >
                        {displayedProjChains.map((chain) => {
                          const ps = chain.latest;
                          const active =
                            route.kind === "session" &&
                            chain.allIds.includes(route.sessionId);
                          const chainAttention = resolveChainAttention(
                            chain.allIds,
                            attentionBySessionId,
                          );
                          const hasChainAttention = Boolean(
                            chainAttention && chainAttention.total > 0,
                          );
                          const baseDerived = resolveEffectiveDerivedState(ps);
                          const effectiveDerived =
                            hasChainAttention && baseDerived !== "closed"
                              ? "needs_you"
                              : baseDerived;
                          const derivedMeta = getSessionDerivedStateMeta(effectiveDerived);
                          const activeSidechatsCount =
                            typeof ps.activeSidechatsCount === "number" &&
                            ps.activeSidechatsCount > 0
                              ? Math.trunc(ps.activeSidechatsCount)
                              : 0;
                          const showSidechatIdleRunning =
                            effectiveDerived === "idle" && activeSidechatsCount > 0;
                          const projRowDotClass = showSidechatIdleRunning
                            ? "running"
                            : derivedMeta.dotClass;
                          const rolloverBadge = formatRolloverBadge(chain.rolloverCount);
                          const projSessLabel = ps.branchName || getSessionDisplayTitle(ps);
                          const statusLabel =
                            hasChainAttention && chainAttention
                              ? `${derivedMeta.label} (${chainAttention.breakdownText})`
                              : effectiveDerived === "closed"
                                ? getSessionStatusMeta(ps.status).label
                                : showSidechatIdleRunning
                                  ? activeSidechatsCount === 1
                                    ? "有 1 个旁聊正在后台运行"
                                    : `有 ${activeSidechatsCount} 个旁聊正在后台运行`
                                  : derivedMeta.label;
                          return (
                            <button
                              key={`${proj.id}-${chain.logicalLaneId}`}
                              type="button"
                              className="sidebar-nav-item"
                              data-active={active}
                              data-session-id={ps.id}
                              style={{
                                padding: "5px 8px",
                                fontSize: 12,
                                justifyContent: "space-between",
                                gap: 6,
                              }}
                              onClick={(e) => {
                                if (
                                  (e.metaKey || e.ctrlKey || e.altKey) &&
                                  route.kind === "session" &&
                                  activeSession
                                ) {
                                  e.preventDefault();
                                  if (
                                    !chain.allIds.includes(activeSession.id) &&
                                    ps.id !== activeSession.id
                                  ) {
                                    dispatchOpenSplitSession(ps.id);
                                  }
                                  return;
                                }
                                onNavigate(
                                  { kind: "session", sessionId: ps.id },
                                  { sidebarSection: "project" },
                                );
                              }}
                              title={
                                chain.rolloverCount > 0
                                  ? `${projSessLabel} · ${statusLabel} · Gen#${chain.generationIndex} (${rolloverBadge})`
                                  : `${projSessLabel} · ${statusLabel}`
                              }
                            >
                              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                                <span
                                  className={`status-dot ${projRowDotClass}`}
                                  style={{ width: 6, height: 6, flexShrink: 0 }}
                                  title={statusLabel}
                                />
                                <GitBranch size={11} style={{ flexShrink: 0 }} />
                                <span
                                  className="mono"
                                  style={{
                                    overflow: "hidden",
                                    textOverflow: "ellipsis",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  {projSessLabel}
                                </span>
                              </span>
                              <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                                {hasChainAttention && chainAttention && (
                                  <SidebarAttentionBadge
                                    attention={chainAttention}
                                    derivedStateAttr={effectiveDerived}
                                  />
                                )}
                                <SidebarSidechatRunningBadge count={activeSidechatsCount} />
                                <PlanMiniBadge sess={ps} />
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
                className="ui-btn ui-btn-ghost ui-btn-sm"
                style={{ justifyContent: "flex-start", marginTop: 2 }}
                onClick={onOpenCreateProject}
              >
                <Plus size={13} /> 添加项目 / 仓库
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Dedicated Compact `sidebar.nav` Plugin Extension Slot Section */}
      {sidebarNavSurfaces.length > 0 && (
        <nav
          className="nous-sidebar-nav-plugins-section"
          aria-label="插件导航视图"
          data-testid="sidebar-nav-plugins-section"
        >
          <div className="nous-sidebar-nav-plugins-heading">
            <span>插件视图</span>
          </div>
          {sidebarNavSurfaces.map((entry) => {
            const isSurfActive =
              route.kind === "plugin" &&
              route.pluginId === entry.plugin.id &&
              route.surfaceId === entry.surface.id;
            return (
              <button
                key={`sidebar-nav-plugin-${entry.plugin.id}:${entry.surface.id}`}
                type="button"
                className="sidebar-nav-item nous-sidebar-nav-plugin-item"
                data-testid={`sidebar-nav-plugin-${entry.plugin.id}-${entry.surface.id}`}
                data-plugin-status={entry.plugin.status}
                data-active={isSurfActive}
                title={`${entry.plugin.name} · ${entry.surface.title}`}
                onClick={() =>
                  onNavigate({
                    kind: "plugin",
                    pluginId: entry.plugin.id,
                    surfaceId: entry.surface.id,
                    slot: "sidebar.nav",
                  })
                }
              >
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    minWidth: 0,
                    overflow: "hidden",
                  }}
                >
                  {entry.isPendingApproval ? (
                    <ShieldAlert size={13} color="var(--status-warn)" style={{ flexShrink: 0 }} />
                  ) : (
                    <Puzzle size={13} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
                  )}
                  <span
                    style={{
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {entry.surface.title}
                  </span>
                </span>
                <span className="nous-sidebar-plugin-badges">
                  {entry.isPendingApproval && (
                    <span
                      className="nous-ws-slot-tab-badge"
                      data-testid={`sidebar-nav-plugin-pending-${entry.plugin.id}-${entry.surface.id}`}
                      data-tone="warn"
                    >
                      待审批
                    </span>
                  )}
                  {entry.isEnabled &&
                    entry.plugin.summaryBadges.slice(0, 2).map((badge, idx) => (
                      <span
                        key={`${badge.label}-${idx}`}
                        className="nous-ws-slot-tab-badge"
                        data-testid={`sidebar-nav-plugin-badge-${entry.plugin.id}-${idx}`}
                        data-tone={badge.tone ?? "neutral"}
                        title={badge.label}
                      >
                        {badge.count !== undefined ? badge.count : badge.label}
                      </span>
                    ))}
                </span>
              </button>
            );
          })}
        </nav>
      )}

      {/* Contextual Alerts Above Footer (Public HTTP warning, Browser Takeover ONLY when pendingTakeoverCount > 0) */}
      {(showPublicHttpWarning || pendingTakeoverCount > 0) && (
        <div
          style={{
            padding: "6px 8px 4px",
            display: "flex",
            flexDirection: "column",
            gap: 4,
            flexShrink: 0,
            borderTop: "1px solid var(--border-hairline)",
          }}
        >
          {showPublicHttpWarning && (
            <div
              style={{
                padding: "4px 6px 4px 8px",
                borderRadius: "var(--radius-sm)",
                background: "var(--status-warn-bg)",
                color: "var(--status-warn)",
                fontSize: "var(--font-size-xs)",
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

          {pendingTakeoverCount > 0 && (
            <button
              id="nav-browser"
              type="button"
              data-testid="sidebar-browser-takeover-alert"
              data-active={route.kind === "browser"}
              onClick={() => onNavigate({ kind: "browser" })}
              title="存在等待人工接管的远端浏览器页面，点击前往处理"
              style={{
                width: "100%",
                height: 28,
                padding: "0 9px",
                borderRadius: "var(--radius-sm)",
                border: "1px solid color-mix(in srgb, var(--status-warn) 32%, transparent)",
                background: "var(--status-warn-bg)",
                color: "var(--status-warn)",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 6,
                fontSize: "var(--font-size-xs)",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                <Globe size={12} style={{ flexShrink: 0 }} />
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  浏览器待接管
                </span>
              </span>
              <span
                className="ui-badge ui-badge-warn"
                style={{ padding: "0 5px", minWidth: 16, textAlign: "center", flexShrink: 0 }}
              >
                {pendingTakeoverCount}
              </span>
            </button>
          )}
        </div>
      )}

      {/* Floating Bottom Bulk Operations Bar when Bulk Manage mode is active */}
      {bulkMode && (
        <SessionBulkActionBar
          hubUrl={hubUrl}
          selectedIds={[...bulkSelectedIds]}
          totalSelectableCount={selectableSessionIds.length}
          onSelectAll={() => setBulkSelectedIds(new Set(selectableSessionIds))}
          onClearSelection={() => setBulkSelectedIds(new Set())}
          onExitBulkMode={() => {
            setBulkMode(false);
            setBulkSelectedIds(new Set());
          }}
          onCompleted={async (res) => {
            if (res.action === "archive" || res.action === "delete") {
              setBulkSelectedIds((prev) => {
                const next = new Set(prev);
                for (const id of res.succeededIds) next.delete(id);
                return next;
              });
              if (
                route.kind === "session" &&
                res.succeededIds.includes(route.sessionId)
              ) {
                onNavigate({ kind: "inbox" });
              }
            }
            await onRefreshSessions?.();
          }}
        />
      )}

      {/* Session Tags Editor Dialog */}
      <Dialog.Root
        open={Boolean(editingTagsSession)}
        onOpenChange={(open) => {
          if (!open) {
            setEditingTagsSession(null);
            setTagDraftInput("");
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="radix-overlay" />
          <Dialog.Content
            className="radix-content"
            data-testid="session-tags-editor-dialog"
            style={{ maxWidth: 400, padding: 18 }}
          >
            <Dialog.Title style={{ fontSize: 15, fontWeight: 600, marginBottom: 4 }}>
              编辑会话标签
            </Dialog.Title>
            <Dialog.Description style={{ fontSize: 12, color: "var(--text-muted)", marginBottom: 12 }}>
              {editingTagsSession
                ? getSessionDisplayTitle(editingTagsSession, botById.get(editingTagsSession.botId)?.name)
                : ""}
            </Dialog.Description>

            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 10 }}>
              {editingTagsList.length === 0 ? (
                <span style={{ fontSize: 12, color: "var(--text-faint)" }}>暂无标签</span>
              ) : (
                editingTagsList.map((tag) => (
                  <span
                    key={tag}
                    className="ui-badge ui-badge-accent"
                    style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "2px 7px" }}
                  >
                    <span>#{tag}</span>
                    <button
                      type="button"
                      data-testid="session-tag-chip-remove"
                      aria-label={`移除标签 ${tag}`}
                      onClick={() =>
                        setEditingTagsList((prev) => prev.filter((t) => t !== tag))
                      }
                      style={{
                        border: "none",
                        background: "transparent",
                        color: "inherit",
                        padding: 0,
                        cursor: "pointer",
                        display: "inline-flex",
                      }}
                    >
                      <X size={11} />
                    </button>
                  </span>
                ))
              )}
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (tagEditorIme.isRecentlyComposing()) return;
                handleAddDraftTagsToList(tagDraftInput);
              }}
              style={{ display: "flex", gap: 6, marginBottom: 10 }}
            >
              <input
                type="text"
                autoFocus
                data-testid="session-tags-input"
                className="ui-input"
                placeholder="输入标签后按回车（支持逗号分隔，最多 16 个）"
                value={tagDraftInput}
                onChange={(e) => setTagDraftInput(e.target.value)}
                {...tagEditorIme.compositionProps}
                onKeyDown={(e) => {
                  if (tagEditorIme.blockPostCompositionFormEnter(e)) return;
                }}
                style={{ flex: 1, height: 32, fontSize: 12.5 }}
              />
              <button
                type="submit"
                data-testid="session-tags-add-btn"
                className="ui-btn ui-btn-ghost ui-btn-sm"
                disabled={!tagDraftInput.trim()}
              >
                添加
              </button>
            </form>

            {allSessionTags.length > 0 && (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginBottom: 12 }}>
                {allSessionTags
                  .filter((t) => !editingTagsList.includes(t.tag))
                  .slice(0, 8)
                  .map(({ tag }) => (
                    <button
                      key={tag}
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      style={{ borderRadius: 999, border: "1px solid var(--border-hairline)" }}
                      onClick={() => handleAddDraftTagsToList(tag)}
                    >
                      + {tag}
                    </button>
                  ))}
              </div>
            )}

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-sm"
                onClick={() => {
                  setEditingTagsSession(null);
                  setTagDraftInput("");
                }}
              >
                取消
              </button>
              <button
                type="button"
                data-testid="session-tags-save-btn"
                className="ui-btn ui-btn-primary ui-btn-sm"
                disabled={savingTags}
                onClick={() => void handleSaveSessionTags()}
              >
                {savingTags ? "保存中..." : "保存标签"}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Compact Single-Row 36px Footer: [● 设备·接管] + [配额 · 观测] + [设置] */}
      <div
        data-testid="sidebar-footer-strip"
        style={{
          height: 36,
          minHeight: 36,
          borderTop: "1px solid var(--border-hairline)",
          padding: "0 6px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 4,
          flexShrink: 0,
        }}
      >
        <button
          id="nav-nodes-pill"
          type="button"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          data-active={route.kind === "nodes" || route.kind === "cua" || route.kind === "browser"}
          style={{
            height: 28,
            padding: "0 7px",
            minWidth: 0,
            justifyContent: "flex-start",
            background:
              route.kind === "nodes" || route.kind === "cua" || route.kind === "browser"
                ? "var(--bg-active)"
                : undefined,
            color:
              route.kind === "nodes" || route.kind === "cua" || route.kind === "browser"
                ? "var(--text-primary)"
                : "var(--text-secondary)",
            fontWeight:
              route.kind === "nodes" || route.kind === "cua" || route.kind === "browser" ? 600 : 500,
          }}
          title={
            hubNetworkKind === "private_lan"
              ? `设备·接管 · 局域网直连 · ${hubUrl}`
              : `设备·接管 · Hub 地址 · ${hubUrl}`
          }
          onClick={() => onNavigate({ kind: "nodes" })}
        >
          <span
            className={`status-dot ${wsConnected && onlineNodes > 0 ? "online" : wsConnected ? "warn" : "danger"}`}
            style={{ width: 6, height: 6 }}
          />
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {onlineNodes}/{nodes.length} 设备
          </span>
        </button>

        <div style={{ display: "inline-flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
          <ProviderQuotaPopover
            hubUrl={hubUrl}
            onNavigateNodes={() => onNavigate({ kind: "nodes" })}
            onNavigateSettings={() => onNavigate({ kind: "settings" })}
          />
          <button
            type="button"
            data-testid="sidebar-footer-automations-btn"
            className="nous-icon-btn"
            onClick={() => {
              dispatchOpenWorkstreamsRecipes();
              onNavigate({ kind: "workstreams" });
            }}
            title="自动化配方、定时任务与钩子 (Recipes / Cron / Hooks)"
            aria-label="自动化 (Recipes / Cron / Hooks)"
          >
            <Workflow size={13.5} />
          </button>
          <button
            type="button"
            data-testid="sidebar-footer-race-btn"
            className="nous-icon-btn"
            onClick={() => dispatchOpenBroadcastModal()}
            title="多路赛马 / A-B 对比"
            aria-label="多路赛马 / A-B 对比"
          >
            <Columns2 size={13.5} />
          </button>
          <button
            id="nav-observatory"
            type="button"
            className="nous-icon-btn"
            data-active={route.kind === "observatory"}
            onClick={() => onNavigate({ kind: "observatory" })}
            title="运行观测与定时任务"
            aria-label="运行观测"
          >
            <Activity size={13.5} />
          </button>

          <button
            id="nav-settings"
            type="button"
            className="nous-icon-btn"
            data-active={route.kind === "settings"}
            onClick={() => onNavigate({ kind: "settings" })}
            title={`系统设置与全局规则 (${formatShortcut(",")})`}
            aria-label="系统设置"
          >
            <Settings size={14} />
          </button>
        </div>
      </div>
    </div>
  );
}

export const CockpitSidebar = memo(CockpitSidebarInner);

export interface CollapsedSidebarRailProps {
  hubUrl?: string;
  isMacOverlay: boolean;
  route: MainRoute;
  inboxBadgeCount: number;
  totalWorkstreamAttention?: number;
  totalWorkstreamPendingApprovals: number;
  pendingTakeoverCount: number;
  wsConnected: boolean;
  onlineNodes: number;
  totalNodes: number;
  inspectorOpen: boolean;
  needsYouDrawerOpen?: boolean;
  onOpenNeedsYouDrawer?: () => void;
  onExpandSidebar: () => void;
  onOpenCmdk: () => void;
  onNavigate: (next: MainRoute) => void;
  onToggleInspector: () => void;
}

/**
 * Persistent slim left rail when desktop sidebar is hidden via Cmd/Ctrl+B
 * (PR-C-2: >= 78px on macOS Overlay clears traffic lights).
 */
export function CollapsedSidebarRail({
  hubUrl,
  isMacOverlay,
  route,
  inboxBadgeCount,
  totalWorkstreamAttention,
  totalWorkstreamPendingApprovals,
  pendingTakeoverCount,
  wsConnected,
  onlineNodes,
  totalNodes,
  inspectorOpen,
  needsYouDrawerOpen = false,
  onOpenNeedsYouDrawer,
  onExpandSidebar,
  onOpenCmdk,
  onNavigate,
  onToggleInspector,
}: CollapsedSidebarRailProps) {
  const railPlugins = useHubPlugins(hubUrl);
  const railWorkstreamsRoute = useMemo(
    () => resolveWorkstreamsNavRoute(railPlugins.plugins),
    [railPlugins.plugins],
  );
  const railSidebarNavSurfaces = useMemo(
    () => getSidebarNavSurfaces(railPlugins.plugins),
    [railPlugins.plugins],
  );
  return (
    <div
      className="nous-collapsed-rail"
      data-testid="collapsed-sidebar-rail"
      data-mac-overlay={isMacOverlay ? "true" : "false"}
      {...macDragRegionProps(isMacOverlay)}
      style={{
        flexShrink: 0,
        height: "100%",
        background: "var(--bg-sidebar)",
        borderRight: "1px solid var(--border-hairline)",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "space-between",
        paddingBottom: 10,
        gap: 8,
      }}
    >
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 6, width: "100%" }}>
        {isMacOverlay && (
          <div
            className="nous-collapsed-rail-mac-spacer"
            {...macDragRegionProps(isMacOverlay)}
            style={{ height: 48, width: "100%", flexShrink: 0 }}
          />
        )}
        <button
          id="sidebar-expand-btn"
          type="button"
          className="nous-icon-btn"
          style={{ width: 30, height: 30 }}
          onClick={onExpandSidebar}
          title={`展开侧边栏 (${formatShortcut("B")})`}
          aria-label="展开侧边栏"
        >
          <PanelLeftOpen size={15} />
        </button>
        <button
          type="button"
          className="nous-icon-btn"
          style={{ width: 30, height: 30 }}
          onClick={onOpenCmdk}
          title={`搜索 / 快捷命令 (${formatShortcut("K")})`}
          aria-label="搜索"
        >
          <Search size={14} />
        </button>
        <button
          type="button"
          className="nous-icon-btn"
          data-active={route.kind === "inbox" || Boolean(needsYouDrawerOpen)}
          style={{ width: 30, height: 30, position: "relative" }}
          onClick={() =>
            resolveSidebarInboxClick({
              routeKind: route.kind,
              onOpenNeedsYouDrawer,
              onNavigate,
            })
          }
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
          className="nous-icon-btn"
          data-active={
            route.kind === "workstreams" ||
            route.kind === "workstream" ||
            (route.kind === "plugin" && route.slot === "workstreams.tab")
          }
          style={{ width: 30, height: 30, position: "relative" }}
          onClick={() => onNavigate(railWorkstreamsRoute)}
          title="需求 / Workstreams"
          aria-label="需求"
        >
          <Layers size={14} />
          {(totalWorkstreamAttention ?? totalWorkstreamPendingApprovals) > 0 && (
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
        {pendingTakeoverCount > 0 && (
          <button
            type="button"
            className="nous-icon-btn"
            data-active={route.kind === "browser"}
            style={{ width: 30, height: 30, position: "relative" }}
            onClick={() => onNavigate({ kind: "browser" })}
            title="浏览器接管 — 查看远端节点浏览器登录态，或接管 Bot 正在操作的页面完成登录/验证"
            aria-label="浏览器接管"
          >
            <Globe size={14} />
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
                color: "var(--status-warn-fg)",
                fontSize: 9.5,
                fontWeight: 700,
                lineHeight: "14px",
                textAlign: "center",
              }}
            >
              {pendingTakeoverCount > 9 ? "9+" : pendingTakeoverCount}
            </span>
          </button>
        )}
        {railSidebarNavSurfaces.map((entry) => {
          const active =
            route.kind === "plugin" &&
            route.pluginId === entry.plugin.id &&
            route.surfaceId === entry.surface.id;
          return (
            <button
              key={`rail-plugin-${entry.plugin.id}:${entry.surface.id}`}
              type="button"
              className="nous-icon-btn"
              data-testid={`collapsed-rail-plugin-${entry.plugin.id}-${entry.surface.id}`}
              data-active={active}
              style={{ width: 30, height: 30, position: "relative" }}
              onClick={() =>
                onNavigate({
                  kind: "plugin",
                  pluginId: entry.plugin.id,
                  surfaceId: entry.surface.id,
                  slot: "sidebar.nav",
                })
              }
              title={`${entry.plugin.name} · ${entry.surface.title}`}
              aria-label={entry.surface.title}
            >
              {entry.isPendingApproval ? <ShieldAlert size={14} color="var(--status-warn)" /> : <Puzzle size={14} />}
              {entry.isPendingApproval && (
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
          );
        })}
        <button
          type="button"
          className="nous-icon-btn"
          style={{ width: 30, height: 30 }}
          onClick={() => {
            dispatchOpenWorkstreamsRecipes();
            onNavigate({ kind: "workstreams" });
          }}
          title="自动化配方 (Recipes / Cron / Hooks)"
          aria-label="自动化配方"
        >
          <Workflow size={14} />
        </button>
        <button
          type="button"
          className="nous-icon-btn"
          style={{ width: 30, height: 30 }}
          onClick={() => dispatchOpenBroadcastModal()}
          title="多路赛马 / A-B 对比"
          aria-label="多路赛马 / A-B 对比"
        >
          <Columns2 size={14} />
        </button>
        <button
          type="button"
          className="nous-icon-btn"
          data-active={route.kind === "observatory"}
          style={{ width: 30, height: 30 }}
          onClick={() => onNavigate({ kind: "observatory" })}
          title="运行观测"
          aria-label="观测"
        >
          <Activity size={14} />
        </button>
        <button
          type="button"
          className="nous-icon-btn"
          data-active={route.kind === "nodes"}
          style={{ width: 30, height: 30, position: "relative" }}
          onClick={() => onNavigate({ kind: "nodes" })}
          title={`主机与节点 (${onlineNodes}/${totalNodes} 在线)`}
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
        {hubUrl && (
          <ProviderQuotaPopover
            hubUrl={hubUrl}
            compact
            onNavigateNodes={() => onNavigate({ kind: "nodes" })}
            onNavigateSettings={() => onNavigate({ kind: "settings" })}
          />
        )}
        <button
          type="button"
          className="nous-icon-btn"
          data-active={inspectorOpen}
          style={{ width: 30, height: 30 }}
          onClick={onToggleInspector}
          title={`右侧检查器 (${inspectorShortcutLabel()})`}
          aria-label="切换右侧检查器"
        >
          <PanelRight size={14} />
        </button>
        <button
          type="button"
          className="nous-icon-btn"
          data-active={route.kind === "settings"}
          style={{ width: 30, height: 30 }}
          onClick={() => onNavigate({ kind: "settings" })}
          title={`系统设置 (${formatShortcut(",")})`}
          aria-label="系统设置"
        >
          <Settings size={14} />
        </button>
      </div>
    </div>
  );
}
