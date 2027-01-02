import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { Group, Panel, Separator } from "react-resizable-panels";
import { Toaster } from "sonner";
import { RefreshCw } from "lucide-react";
import "./styles/desktop-chrome-v2.css";
import {
  loadPanelSizePrefs,
  removeSavedHub,
  savePanelSizePrefs,
  savePersistedHubUrl,
  type SessionSummary,
} from "./lib/api.js";
import {
  classifyDurableWsEvent,
  hashToRoute,
  isEditableOrTerminalElement,
  nextWsReconnectDelayMs,
  resolveLogicalLaneKey,
  retainLiveRolloverOnRouteChange,
  routesEqual,
  routeToHash,
  WS_BACKOFF_BASE_MS,
  WS_BACKOFF_MAX_MS,
  type LiveRolloverEvent,
  type MainRoute,
  type Route,
  type UiWsDurableEventClassification,
  type UiWsRefreshScope,
} from "./lib/app-routing.js";
import { macDragRegionProps } from "./lib/platform.js";
import { isTauriDesktop, shouldSuppressPrimaryDesktopEffects } from "./lib/tauri-bridge.js";
import { readSavedSidebarHidden, saveSidebarHidden } from "./lib/ui-prefs.js";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import { NousTooltipProvider } from "./components/ui/Tooltip.js";
import { FindInPageBar } from "./components/FindInPageBar.js";
import { CenterStage } from "./components/layout/CenterStage.js";
import { CockpitModals } from "./components/layout/CockpitModals.js";
import { CockpitSidebar, CollapsedSidebarRail } from "./components/layout/CockpitSidebar.js";
import { computeToastTopOffset, DesktopChromeFrame } from "./components/layout/WindowControls.js";

const ConnectHubScreen = lazy(() => import("./components/ConnectHubScreen.js").then((m) => ({ default: m.ConnectHubScreen })));
const RightInspector = lazy(() => import("./components/RightInspector.js").then((m) => ({ default: m.RightInspector })));
const SpotlightHudView = lazy(() => import("./views/SpotlightHudView.js").then((m) => ({ default: m.SpotlightHudView })));
const NeedsYouDrawer = lazy(() => import("./components/layout/NeedsYouDrawer.js").then((m) => ({ default: m.NeedsYouDrawer })));
import { useAppShellEvents } from "./hooks/useAppShellEvents.js";
import { useCockpitNavigation } from "./hooks/useCockpitNavigation.js";
import { useCockpitSessions } from "./hooks/useCockpitSessions.js";
import { useCockpitShortcuts } from "./hooks/useCockpitShortcuts.js";
import { useHubConnection } from "./hooks/useHubConnection.js";
import { resolveUiWsSubscription, useHubWebSocket } from "./hooks/useHubWebSocket.js";
import { useMacFullscreen, useThemeAndViewport } from "./hooks/useThemeAndViewport.js";

export type { InspectorOpenContext } from "./components/ConversationStage.js";
export {
  classifyDurableWsEvent, hashToRoute, isEditableOrTerminalElement, nextWsReconnectDelayMs,
  resolveLogicalLaneKey, retainLiveRolloverOnRouteChange, routesEqual, routeToHash,
  WS_BACKOFF_BASE_MS, WS_BACKOFF_MAX_MS,
  type LiveRolloverEvent, type MainRoute, type Route,
  type UiWsDurableEventClassification, type UiWsRefreshScope,
};

export function App() {
  return (
    <NousTooltipProvider delayDuration={220}>
      <ConfirmProvider>
        <AppShell />
      </ConfirmProvider>
    </NousTooltipProvider>
  );
}

function AppShell() {
  const {
    themePref,
    setThemePref,
    resolvedTheme,
    toggleLightDarkTheme,
    isMobileViewport,
    isPhoneViewport,
    isNarrowDesktop,
  } = useThemeAndViewport();

  const [sidebarHidden, setSidebarHidden] = useState<boolean>(() => readSavedSidebarHidden());
  useEffect(() => { saveSidebarHidden(sidebarHidden); }, [sidebarHidden]);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [needsYouDrawerOpen, setNeedsYouDrawerOpen] = useState(false);
  const [needsYouDrawerMounted, setNeedsYouDrawerMounted] = useState(false);
  useEffect(() => { if (needsYouDrawerOpen) setNeedsYouDrawerMounted(true); }, [needsYouDrawerOpen]);
  const [hubSwitcherOpen, setHubSwitcherOpen] = useState(false);
  const [updateCheckTick, setUpdateCheckTick] = useState(0);
  const savedPanelSizes = useMemo(() => loadPanelSizePrefs(), []);

  // Modals & Command Palette
  const [cmdkOpen, setCmdkOpen] = useState(false);
  const [globalSearchOpen, setGlobalSearchOpen] = useState(false);
  const [createBotOpen, setCreateBotOpen] = useState(false);
  const [createProjectOpen, setCreateProjectOpen] = useState(false);
  const [createWorkstreamOpen, setCreateWorkstreamOpen] = useState(false);
  const [promoteSessionDraft, setPromoteSessionDraft] = useState<SessionSummary | null>(null);

  const nav = useCockpitNavigation({ setSidebarHidden, setMobileDrawerOpen });

  // Ref bridges from useHubConnection -> useHubWebSocket
  const onPruneLiveForSessionsRef = useRef<(nextSessions: SessionSummary[]) => void>(() => undefined);
  const onTriggerSessionReloadRef = useRef<(sessionId: string) => void>(() => undefined);
  const onClearLiveOnHubSwitchRef = useRef<() => void>(() => undefined);

  const conn = useHubConnection({
    route: nav.route,
    routeRef: nav.routeRef,
    setRoute: nav.setRoute,
    hasInitialRoutedRef: nav.hasInitialRoutedRef,
    setHubSwitcherOpen,
    confirmLeaveUnsavedDrafts: nav.confirmLeaveUnsavedDrafts,
    hasUnsavedDrafts: nav.hasUnsavedDrafts,
    onPruneLiveForSessionsRef,
    onTriggerSessionReloadRef,
    onClearLiveOnHubSwitchRef,
  });

  const isSecondaryWindow = shouldSuppressPrimaryDesktopEffects(conn.desktopInfo);

  const wsSub = resolveUiWsSubscription({
    route: nav.route, splitSessionId: nav.splitSessionId,
    inspectorOpen: nav.inspectorOpen, inspectorTab: nav.inspectorTab, sessions: conn.sessions,
  });
  const ws = useHubWebSocket({
    hubUrl: conn.hubUrl, connState: conn.connState, authEpoch: conn.authEpoch,
    activeProfile: conn.activeProfile, isSecondaryWindow, nodes: conn.nodes,
    sessions: conn.sessions, setSessions: conn.setSessions,
    stateSnapshotRef: conn.stateSnapshotRef, routeRef: nav.routeRef,
    inspectorOpenRef: nav.inspectorOpenRef, inspectorChildSessionIdRef: nav.inspectorChildSessionIdRef,
    navigateGuardedRef: nav.navigateGuardedRef, refreshAll: conn.refreshAll,
    refreshSessions: conn.refreshSessions, refreshWorkstreams: conn.refreshWorkstreams,
    refreshInbox: conn.refreshInbox, refreshNodes: conn.refreshNodes,
    refreshProjects: conn.refreshProjects, refreshObservatory: conn.refreshObservatory,
    checkHubWebBundleUpdate: conn.checkHubWebBundleUpdate,
    activeSessionId: wsSub.activeSessionId, ephemeralMode: wsSub.ephemeralMode,
    noteSyncSeq: conn.noteSyncSeq, applySyncDelta: conn.applySyncDelta,
  });

  onPruneLiveForSessionsRef.current = ws.pruneLiveStateForSessions;
  onTriggerSessionReloadRef.current = ws.triggerSessionReload;
  onClearLiveOnHubSwitchRef.current = ws.clearLiveStateForHubSwitch;

  const cockpit = useCockpitSessions({
    hubUrl: conn.hubUrl,
    connState: conn.connState,
    activeProfile: conn.activeProfile,
    wsConnected: ws.wsConnected,
    onlineNodes: ws.onlineNodes,
    isSecondaryWindow,
    route: nav.route,
    setRoute: nav.setRoute,
    nodes: conn.nodes,
    bots: conn.bots,
    sessions: conn.sessions,
    setSessions: conn.setSessions,
    projects: conn.projects,
    workstreams: conn.workstreams,
    inbox: conn.inbox,
    clickedSessionSection: nav.clickedSessionSection,
    setClickedSessionSection: nav.setClickedSessionSection,
    inspectorOpen: nav.inspectorOpen,
    setInspectorOpen: nav.setInspectorOpen,
    setInspectorMaximized: nav.setInspectorMaximized,
    setInspectorTab: nav.setInspectorTab,
    setInspectorDiffRange: nav.setInspectorDiffRange,
    setInspectorWorktreePath: nav.setInspectorWorktreePath,
    setInspectorDiffMode: nav.setInspectorDiffMode,
    setInspectorChildSessionId: nav.setInspectorChildSessionId,
    setInspectorFocusBotId: nav.setInspectorFocusBotId,
    inspectorTerminalNodeId: nav.inspectorTerminalNodeId,
    setInspectorTerminalNodeId: nav.setInspectorTerminalNodeId,
    setInspectorTerminalName: nav.setInspectorTerminalName,
    setInspectorFilePath: nav.setInspectorFilePath,
    setSidebarHidden,
    sessionInspectorOpenPrefRef: nav.sessionInspectorOpenPrefRef,
    splitSessionId: nav.splitSessionId,
    inspectedSessionId: nav.inspectedSessionId,
    setInspectedSessionId: nav.setInspectedSessionId,
    setLiveRolloverEvent: ws.setLiveRolloverEvent,
    clearLiveStepUsage: ws.clearLiveStepUsage,
    confirmLeaveUnsavedDrafts: nav.confirmLeaveUnsavedDrafts,
    navigateGuarded: nav.navigateGuarded,
    navigateGuardedRef: nav.navigateGuardedRef,
    openInspectorPanel: nav.openInspectorPanel,
    closeInspectorPanel: nav.closeInspectorPanel,
    refreshSessions: conn.refreshSessions,
    refreshWorkstreams: conn.refreshWorkstreams,
    refreshInbox: conn.refreshInbox,
  });

  useCockpitShortcuts({
    disabled: nav.route.kind === "spotlight",
    isMobileViewport,
    inspectorOpen: nav.inspectorOpen,
    cmdkOpen,
    globalSearchOpen,
    createBotOpen,
    createProjectOpen,
    createWorkstreamOpen,
    activeBot: cockpit.activeBot,
    bots: conn.bots,
    setCmdkOpen,
    setGlobalSearchOpen,
    setMobileDrawerOpen,
    setSidebarHidden,
    setCreateBotOpen,
    closeInspectorPanel: nav.closeInspectorPanel,
    toggleInspectorSmart: cockpit.toggleInspectorSmart,
    handleCreateSessionForBot: cockpit.handleCreateSessionForBot,
    confirmLeaveUnsavedDrafts: nav.confirmLeaveUnsavedDrafts,
    navigateGuarded: nav.navigateGuarded,
    refreshAll: conn.refreshAll,
    hasUnsavedDrafts: nav.hasUnsavedDrafts,
    knowledgeDirtyRef: nav.knowledgeDirtyRef,
    workstreamDirtyRef: nav.workstreamDirtyRef,
  });

  useAppShellEvents({ inspectorOpen: nav.inspectorOpen, inspectorTab: nav.inspectorTab, inspectedSessionId: cockpit.inspectedSession?.id ?? nav.inspectedSessionId, openInspector: nav.openInspector, closeInspectorPanel: nav.closeInspectorPanel, routeRef: nav.routeRef, navigateGuardedRef: nav.navigateGuardedRef, activeSessionNodeId: cockpit.activeSession?.nodeId, setNeedsYouDrawerOpen });

  const isMacOverlay = Boolean(conn.desktopInfo?.overlayTitlebar);
  const isMacFullscreen = useMacFullscreen(isMacOverlay, conn.desktopInfo?.isFullscreen);
  const hasCustomTitlebar = Boolean(conn.desktopInfo?.customTitlebar);
  const hasMacVibrancy = Boolean(conn.desktopInfo?.macVibrancy);
  const toastTopOffset = computeToastTopOffset(hasCustomTitlebar);

  // Dedicated chromeless Spotlight Quick-Dispatch HUD route (`#/spotlight`)
  if (nav.route.kind === "spotlight" && conn.connState !== "auth_required" && conn.connState !== "connection_error") {
    return (
      <>
        <Toaster position="top-right" offset={{ top: 12, right: 12 }} theme={resolvedTheme} richColors />
        <Suspense fallback={null}>
          <SpotlightHudView
            hubUrl={conn.hubUrl} booting={conn.connState === "booting"} theme={resolvedTheme}
            bots={conn.bots} nodes={conn.nodes} inbox={conn.inbox}
            onRefreshInbox={() => void conn.refreshInbox()} onRefreshSessions={() => void conn.refreshSessions()}
          />
        </Suspense>
      </>
    );
  }

  // Booting splash
  if (conn.connState === "booting") {
    return (
      <DesktopChromeFrame customTitlebar={hasCustomTitlebar} macVibrancy={hasMacVibrancy} opaqueBackground>
        <div
          {...macDragRegionProps(isMacOverlay)}
          style={{ flex: 1, minHeight: 0, width: "100%", display: "flex", alignItems: "center", justifyContent: "center", gap: 10, background: "var(--bg-canvas)", color: "var(--text-muted)", fontSize: 13.5 }}
        >
          <RefreshCw size={16} className="nous-spin" color="var(--accent-primary)" />
          <span>正在连接 Nous Hub ({conn.hubUrl})...</span>
        </div>
      </DesktopChromeFrame>
    );
  }

  // Clean Connect / Auth Onboarding Screen
  if (conn.connState === "auth_required" || conn.connState === "connection_error") {
    return (
      <DesktopChromeFrame customTitlebar={hasCustomTitlebar} macVibrancy={hasMacVibrancy} opaqueBackground>
        <Toaster position="top-right" offset={{ top: toastTopOffset, right: 16 }} theme={resolvedTheme} richColors />
        <div style={{ flex: 1, minHeight: 0, width: "100%", overflow: "auto" }}>
          <Suspense fallback={null}>
            <ConnectHubScreen
              hubUrl={conn.hubUrl} mode={conn.connState} errorDetail={conn.connError} connecting={conn.connecting}
              theme={resolvedTheme} isDesktop={isTauriDesktop()} isMacOverlay={isMacOverlay}
              isFirstTimeSetup={conn.isFirstTimeSetup} localProfiles={conn.localProfiles} savedHubs={conn.savedHubs}
              onToggleTheme={toggleLightDarkTheme} onChangeHubUrl={(u) => { savePersistedHubUrl(u); conn.setHubUrl(u); }}
              onSubmitAuth={conn.handleSubmitAuth} onRetryConnection={conn.handleRetryConnection}
              onConnectLocalProfile={conn.handleConnectLocalProfile} onConnectSavedHub={conn.handleConnectSavedHub}
              onRemoveSavedHub={(id) => conn.setSavedHubs(removeSavedHub(id))}
            />
          </Suspense>
        </div>
      </DesktopChromeFrame>
    );
  }

  const sidebarContent = (
    <CockpitSidebar
      hubUrl={conn.hubUrl} activeProfile={conn.activeProfile} switchingHub={conn.switchingHub}
      hubTransport={conn.hubTransport} reprobingLan={conn.reprobingLan} canReprobeLan={conn.canReprobeLan} onReprobeLan={conn.handleReprobeLan}
      hubSwitcherOpen={hubSwitcherOpen} onHubSwitcherOpenChange={setHubSwitcherOpen}
      localProfiles={conn.localProfiles} savedHubs={conn.savedHubs}
      isMacOverlay={isMacOverlay} isMobileViewport={isMobileViewport} resolvedTheme={resolvedTheme}
      route={nav.route} lastBotSubTab={nav.lastBotSubTab} activeSession={cockpit.activeSession}
      effectiveHighlightedSection={cockpit.effectiveHighlightedSection}
      activeWorkstreams={cockpit.activeWorkstreams} archivedWorkstreams={cockpit.archivedWorkstreams}
      nonArchivedSessions={cockpit.nonArchivedSessions}
      foldedNonArchivedChains={cockpit.foldedNonArchivedChains} tempSessionChains={cockpit.tempSessionChains}
      bots={conn.bots} projects={conn.projects} nodes={conn.nodes}
      nodeById={cockpit.nodeById} botById={cockpit.botById}
      inboxBadgeCount={cockpit.inboxBadgeCount} pendingTakeoverCount={cockpit.pendingTakeoverCount}
      attentionBySessionId={cockpit.attentionBySessionId} attentionByWorkstreamId={cockpit.attentionByWorkstreamId}
      totalWorkstreamAttention={cockpit.totalWorkstreamAttention}
      pendingApprovalsByWorkstreamId={cockpit.pendingApprovalsByWorkstreamId}
      pendingApprovalSessionIds={cockpit.pendingApprovalSessionIds}
      totalWorkstreamPendingApprovals={cockpit.totalWorkstreamPendingApprovals}
      needsYouDrawerOpen={needsYouDrawerOpen && nav.route.kind !== "inbox"}
      onOpenNeedsYouDrawer={() => setNeedsYouDrawerOpen((v) => !v)}
      wsConnected={ws.wsConnected} onlineNodes={ws.onlineNodes}
      renamingSessionId={cockpit.renamingSessionId} renameDraft={cockpit.renameDraft}
      onChangeRenameDraft={cockpit.setRenameDraft}
      onStartRename={(sess) => { cockpit.setRenamingSessionId(sess.id); cockpit.setRenameDraft(sess.title || sess.firstUserPreview || ""); }}
      onCancelRename={() => cockpit.setRenamingSessionId(null)}
      onCommitRename={cockpit.handleCommitRenameSession}
      onTogglePinSession={cockpit.handleTogglePinSession}
      onArchiveSession={cockpit.handleArchiveSession}
      onDeleteSession={cockpit.handleDeleteSession}
      onNavigate={nav.navigateAndCloseDrawer}
      onToggleTheme={toggleLightDarkTheme}
      onHideSidebar={() => setSidebarHidden(true)}
      onCloseMobileDrawer={() => setMobileDrawerOpen(false)}
      onOpenCmdk={() => setCmdkOpen(true)}
      onOpenGlobalSearch={() => setGlobalSearchOpen(true)}
      onOpenCreateWorkstream={() => { setPromoteSessionDraft(null); setCreateWorkstreamOpen(true); }}
      onOpenCreateBot={() => setCreateBotOpen(true)}
      onOpenCreateProject={() => setCreateProjectOpen(true)}
      onCreateSessionForBot={cockpit.handleCreateSessionForBot}
      onConnectLocalProfile={conn.handleConnectLocalProfile}
      onConnectSavedHub={conn.handleConnectSavedHub}
      onDisconnect={conn.handleDisconnect}
      onRefreshSessions={conn.refreshSessions}
    />
  );

  const centerStage = (
    <CenterStage
      hubUrl={conn.hubUrl} activeProfile={conn.activeProfile} hubTransport={conn.hubTransport}
      reprobingLan={conn.reprobingLan} canReprobeLan={conn.canReprobeLan} onReprobeLan={conn.handleReprobeLan}
      themePref={themePref}
      resolvedTheme={resolvedTheme}
      isMacOverlay={isMacOverlay}
      isMacFullscreen={isMacFullscreen}
      isMobileViewport={isMobileViewport}
      isPhoneViewport={isPhoneViewport}
      wsConnected={ws.wsConnected}
      inboxBadgeCount={cockpit.inboxBadgeCount}
      totalWorkstreamAttention={cockpit.totalWorkstreamAttention}
      desktopInfo={conn.desktopInfo}
      localProfiles={conn.localProfiles}
      savedHubs={conn.savedHubs}
      webBundleStatus={conn.webBundleStatus}
      updateCheckTick={updateCheckTick}
      showWsReconnectBanner={ws.showWsReconnectBanner}
      onManualWsReconnect={() => ws.manualWsReconnectRef.current?.()}
      route={nav.route}
      setRoute={nav.setRoute}
      lastBotSubTab={nav.lastBotSubTab}
      setLastBotSubTab={nav.setLastBotSubTab}
      highlightTurnIndex={nav.highlightTurnIndex}
      setHighlightTurnIndex={nav.setHighlightTurnIndex}
      inspectorOpen={nav.inspectorOpen}
      nodes={conn.nodes}
      bots={conn.bots}
      sessions={conn.sessions}
      visibleSessions={cockpit.visibleSessions}
      projects={conn.projects}
      workstreams={conn.workstreams}
      inbox={conn.inbox}
      overview={conn.overview}
      drafts={conn.drafts}
      cronJobs={conn.cronJobs}
      nodeById={cockpit.nodeById}
      activeSession={cockpit.activeSession}
      activeWorkstream={cockpit.activeWorkstream}
      activeBot={cockpit.activeBot}
      activeProject={cockpit.activeProject}
      activeLogicalLaneKey={cockpit.activeLogicalLaneKey}
      activeRolloverSegments={cockpit.activeRolloverSegments}
      childSessionsForActive={cockpit.childSessionsForActive}
      liveRolloverEvent={ws.liveRolloverEvent}
      splitSessionId={nav.splitSessionId}
      onOpenSplitSession={nav.openSplitSession}
      onCloseSplitSession={nav.closeSplitSession}
      eventTick={ws.eventTick}
      takeoverEventTick={ws.takeoverEventTick}
      lastEventSessionId={ws.lastEventSessionId}
      workstreamEventTick={ws.workstreamEventTick}
      lastEventWorkstreamId={ws.lastEventWorkstreamId}
      reconnectTick={ws.reconnectTick} cronEventTick={ws.cronEventTick}
      knowledgeDirtyRef={nav.knowledgeDirtyRef}
      workstreamDirtyRef={nav.workstreamDirtyRef}
      onOpenMobileDrawer={() => setMobileDrawerOpen(true)}
      onOpenCmdk={() => setCmdkOpen(true)}
      onToggleTheme={toggleLightDarkTheme}
      onChangeThemePreference={setThemePref}
      onNavigateGuarded={nav.navigateGuarded}
      onNavigateAndCloseDrawer={nav.navigateAndCloseDrawer}
      onCreateSessionForBot={cockpit.handleCreateSessionForBot}
      onOpenCreateBot={() => setCreateBotOpen(true)}
      onOpenCreateWorkstream={(promoteSess) => {
        setPromoteSessionDraft(promoteSess ?? null);
        setCreateWorkstreamOpen(true);
      }}
      onOpenInspector={nav.openInspector}
      onToggleInspector={cockpit.toggleInspectorSmart}
      onOpenInspectorFile={nav.handleOpenInspectorFile}
      onOpenSessionWithTrace={(sessionId) => {
        void nav
          .navigateGuarded({ kind: "session", sessionId }, { highlightTurnIndex: null })
          .then((ok) => {
            if (!ok) return;
            nav.sessionInspectorOpenPrefRef.current = true;
            nav.setInspectorTab("child");
            nav.setInspectorChildSessionId(null);
            nav.setInspectorFocusBotId(null);
            nav.openInspectorPanel();
          });
      }}
      onConsumeLiveRollover={cockpit.handleConsumeLiveRollover}
      onSeamlessSessionRollover={cockpit.handleSeamlessSessionRollover}
      onKnowledgeDirtyChange={(dirty) => {
        nav.handleKnowledgeDirtyChange(dirty);
        if (!dirty && !nav.hasUnsavedDrafts()) {
          conn.flushDeferredWebBundleUpdate();
        }
      }}
      onWorkstreamDirtyChange={(dirty) => {
        nav.handleWorkstreamDirtyChange(dirty);
        if (!dirty && !nav.hasUnsavedDrafts()) {
          conn.flushDeferredWebBundleUpdate();
        }
      }}
      onRefreshAll={conn.refreshAll}
      onRefreshInbox={conn.refreshInbox}
      onRefreshSessions={conn.refreshSessions}
      onRefreshWorkstreams={conn.refreshWorkstreams}
      onRefreshBots={conn.refreshBots}
      onRefreshProjects={conn.refreshProjects}
      onRefreshNodes={conn.handleRefreshNodes}
      onRefreshObservatory={conn.refreshObservatory}
      onUpdateHubUrl={conn.handleUpdateHubUrl}
      onConnectLocalProfile={conn.handleConnectLocalProfile}
      onConnectSavedHub={conn.handleConnectSavedHub}
      onSetSavedHubs={conn.setSavedHubs}
      onDisconnect={conn.handleDisconnect}
      onCheckUpdates={() => setUpdateCheckTick((t) => t + 1)}
      onWebBundleStatusChange={conn.setWebBundleStatus}
    />
  );

  const rightInspectorEl = (
    <Suspense fallback={null}>
      <RightInspector
      hubUrl={conn.hubUrl}
      theme={resolvedTheme}
      tab={nav.inspectorTab}
      onChangeTab={nav.setInspectorTab}
      maximized={nav.inspectorMaximized}
      onToggleMaximize={() => nav.setInspectorMaximized((v) => !v)}
      onClose={nav.closeInspectorPanel}
      session={cockpit.inspectedSession}
      bot={cockpit.inspectedBot}
      node={cockpit.inspectedNode}
      project={cockpit.inspectedProject}
      splitPaneIndicator={cockpit.inspectorSplitPaneIndicator}
      nodes={conn.nodes}
      bots={conn.bots}
      workstreams={conn.workstreams}
      eventTick={ws.eventTick} reconnectTick={ws.reconnectTick} cronEventTick={ws.cronEventTick}
      sessionCheckpointTick={
        cockpit.inspectedSession ? (ws.sessionCheckpointTickBySession[cockpit.inspectedSession.id] ?? 0) : 0
      }
      topBarLeftInset={
        isMacOverlay && !isMacFullscreen && (nav.inspectorMaximized || isMobileViewport) ? 78 : 0
      }
      isMacOverlay={isMacOverlay}
      childSessions={cockpit.inspectedChildSessions}
      activeChildSessionId={nav.inspectorChildSessionId}
      onSelectChildSession={nav.setInspectorChildSessionId}
      onPromoteChildToMain={(sid) => {
        void nav
          .navigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null })
          .then((ok) => {
            if (!ok) return;
            nav.setInspectorMaximized(false);
            if (isMobileViewport) {
              nav.closeInspectorPanel();
            }
          });
      }}
      initialDiffRange={nav.inspectorDiffRange}
      initialWorktreePath={nav.inspectorWorktreePath}
      initialDiffMode={nav.inspectorDiffMode}
      rolloverChainSessionIds={cockpit.inspectedRolloverChainIds}
      allSessions={conn.sessions}
      initialFocusBotId={nav.inspectorFocusBotId}
      onClearInitialFocusBotId={nav.handleClearInitialFocusBotId}
      initialFilePath={nav.inspectorFilePath}
      onClearInitialFilePath={nav.handleClearInitialFilePath}
      initialTerminalName={nav.inspectorTerminalName}
      onClearInitialTerminalName={nav.handleClearInitialTerminalName}
      lastEventSessionId={ws.lastEventSessionId}
      onOpenFile={nav.handleOpenInspectorFile}
      onOpenWorkstream={(wid) =>
        void nav.navigateGuarded({ kind: "workstream", workstreamId: wid }, { highlightTurnIndex: null })
      }
      onPromoteToWorkstream={(sess) => {
        setPromoteSessionDraft(sess);
        setCreateWorkstreamOpen(true);
      }}
      onSendReviewComments={cockpit.handleSendDiffReviewComments}
      onEditBotKnowledge={(bid) => {
        void nav.navigateGuarded({ kind: "bot", botId: bid, subTab: "knowledge" }).then((ok) => {
          if (ok) nav.setLastBotSubTab("knowledge");
        });
      }}
      onNavigateNeedsYou={() => nav.navigateAndCloseDrawer({ kind: "inbox" })}
      onRefreshWorkstreams={conn.refreshWorkstreams}
      onRefresh={() => {
        void conn.refreshSessions();
        void conn.refreshInbox();
      }}
      />
    </Suspense>
  );

  const collapsedSidebarRail = !isMobileViewport && sidebarHidden && !nav.inspectorMaximized && (
    <div className="nous-vibrancy-sidebar-host" style={{ height: "100%", flexShrink: 0, display: "flex" }}>
      <CollapsedSidebarRail
        hubUrl={conn.hubUrl}
        isMacOverlay={isMacOverlay}
        route={nav.route}
        inboxBadgeCount={cockpit.inboxBadgeCount}
        totalWorkstreamAttention={cockpit.totalWorkstreamAttention}
        totalWorkstreamPendingApprovals={cockpit.totalWorkstreamPendingApprovals}
        pendingTakeoverCount={cockpit.pendingTakeoverCount}
        wsConnected={ws.wsConnected}
        onlineNodes={ws.onlineNodes}
        totalNodes={conn.nodes.length}
        inspectorOpen={nav.inspectorOpen}
        needsYouDrawerOpen={needsYouDrawerOpen && nav.route.kind !== "inbox"}
        onOpenNeedsYouDrawer={() => setNeedsYouDrawerOpen((v) => !v)}
        onExpandSidebar={() => setSidebarHidden(false)}
        onOpenCmdk={() => setCmdkOpen(true)}
        onNavigate={nav.navigateAndCloseDrawer}
        onToggleInspector={cockpit.toggleInspectorSmart}
      />
    </div>
  );

  return (
    <DesktopChromeFrame customTitlebar={hasCustomTitlebar} macVibrancy={hasMacVibrancy}>
      {conn.switchingHub && (
        <div className="nous-hub-switch-bar" role="progressbar" aria-label="正在切换 Hub" />
      )}
      <Toaster position="top-right" offset={{ top: toastTopOffset, right: 16 }} theme={resolvedTheme} richColors />

      {/* Main Workbench Area */}
      <div style={{ flex: 1, minHeight: 0, width: "100%", display: "flex", overflow: "hidden", position: "relative" }}>
        {isMobileViewport ? (
          <div className="nous-vibrancy-canvas-host nous-win-rightmost-topbar" style={{ height: "100%", width: "100%", display: "flex", flexDirection: "column", position: "relative" }}>
            <div
              aria-hidden={nav.inspectorOpen || undefined}
              style={{ height: "100%", width: "100%", display: "flex", flexDirection: "column", visibility: nav.inspectorOpen ? "hidden" : "visible", pointerEvents: nav.inspectorOpen ? "none" : "auto" }}
            >
              {centerStage}
            </div>
            {nav.inspectorOpen && (
              <div className="nous-mobile-inspector-layer" style={{ position: "absolute", inset: 0, zIndex: 20, background: "var(--bg-canvas)", display: "flex", flexDirection: "column" }}>
                {rightInspectorEl}
              </div>
            )}
            {mobileDrawerOpen && (
              <div
                className="nous-mobile-drawer-backdrop"
                style={{ position: "fixed", inset: 0, zIndex: 50, background: "rgba(15, 23, 42, 0.42)", display: "flex" }}
                onClick={(e) => { if (e.target === e.currentTarget) setMobileDrawerOpen(false); }}
              >
                <div style={{ width: "min(288px, 84vw)", height: "100%", boxShadow: "var(--shadow-md)" }}>
                  {sidebarContent}
                </div>
              </div>
            )}
          </div>
        ) : (
          <>
            {/* Keep sidebar + CenterStage permanently mounted beneath maximized Inspector (zero DOM/scroll/blob reset) */}
            <div
              aria-hidden={nav.inspectorMaximized || undefined}
              style={{ display: "flex", flex: 1, minWidth: 0, height: "100%", visibility: nav.inspectorMaximized ? "hidden" : "visible", pointerEvents: nav.inspectorMaximized ? "none" : "auto" }}
            >
              {collapsedSidebarRail}
              <Group orientation="horizontal" style={{ height: "100%", flex: 1, minWidth: 0 }}>
                {!sidebarHidden && (
                  <>
                    <Panel
                      id="sidebar"
                      defaultSize={Math.max(isMacOverlay ? 248 : 228, savedPanelSizes.sidebarPx ?? 256)}
                      minSize={isMacOverlay ? 248 : 228}
                      maxSize={360}
                      onResize={(s) => { if (s.inPixels >= 224) savePanelSizePrefs({ sidebarPx: Math.round(s.inPixels) }); }}
                    >
                      <div className="nous-vibrancy-sidebar-host" style={{ height: "100%", width: "100%" }}>
                        {sidebarContent}
                      </div>
                    </Panel>
                    <Separator className="cockpit-separator" />
                  </>
                )}

                <Panel id="center" minSize={isNarrowDesktop ? 360 : 480}>
                  <div
                    className={`nous-vibrancy-canvas-host${!(nav.inspectorOpen && !isNarrowDesktop && !nav.inspectorMaximized) ? " nous-win-rightmost-topbar" : ""}`}
                    style={{ height: "100%", width: "100%" }}
                  >
                    {centerStage}
                  </div>
                </Panel>

                {/* Wide desktop (>= 1160px) docked Inspector panel */}
                {nav.inspectorOpen && !isNarrowDesktop && !nav.inspectorMaximized && (
                  <>
                    <Separator className="cockpit-separator" />
                    <Panel
                      id="inspector"
                      defaultSize={savedPanelSizes.inspectorPx ?? 460}
                      minSize={320}
                      maxSize="62%"
                      onResize={(s) => { if (s.inPixels >= 320) savePanelSizePrefs({ inspectorPx: Math.round(s.inPixels) }); }}
                    >
                      <div className="nous-vibrancy-canvas-host nous-win-rightmost-topbar" style={{ height: "100%", width: "100%" }}>
                        {rightInspectorEl}
                      </div>
                    </Panel>
                  </>
                )}
              </Group>
            </div>

            {nav.inspectorOpen && nav.inspectorMaximized && (
              <div
                data-testid="inspector-maximized-layer"
                className="nous-vibrancy-canvas-host"
                style={{ position: "absolute", inset: 0, zIndex: 30, background: "var(--bg-canvas)", display: "flex", flexDirection: "column" }}
              >
                {rightInspectorEl}
              </div>
            )}

            {/* Narrow desktop (900px..1159px) overlay Inspector drawer */}
            {nav.inspectorOpen && isNarrowDesktop && !nav.inspectorMaximized && (
              <>
                <div className="nous-inspector-backdrop" onClick={nav.closeInspectorPanel} />
                <div className="nous-inspector-overlay" role="dialog" aria-label="右侧检查器">
                  {rightInspectorEl}
                </div>
              </>
            )}
          </>
        )}
      </div>

      {(needsYouDrawerMounted || needsYouDrawerOpen) && (
        <Suspense fallback={null}>
          <NeedsYouDrawer
            open={needsYouDrawerOpen && nav.route.kind !== "inbox"}
            onClose={() => setNeedsYouDrawerOpen(false)}
            onExpandFullView={() => { setNeedsYouDrawerOpen(false); nav.navigateAndCloseDrawer({ kind: "inbox" }); }}
            hubUrl={conn.hubUrl} inbox={conn.inbox} bots={conn.bots} nodes={conn.nodes} theme={resolvedTheme}
            onOpenSession={(sid) => { setNeedsYouDrawerOpen(false); void nav.navigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null }); }}
            onOpenBrowserTakeover={(params) => { setNeedsYouDrawerOpen(false); nav.navigateAndCloseDrawer({ kind: "browser", ...params }); }}
            onOpenTerminal={(target) => { setNeedsYouDrawerOpen(false); nav.openInspector("info", { nodeId: target.nodeId, terminalName: target.terminalName, worktreePath: target.cwd ?? undefined }); }}
            onOpenNodes={() => { setNeedsYouDrawerOpen(false); void nav.navigateGuarded({ kind: "nodes" }); }}
            onRefresh={() => { void conn.refreshInbox(); void conn.refreshSessions(); }}
          />
        </Suspense>
      )}

      <CockpitModals
        hubUrl={conn.hubUrl} resolvedTheme={resolvedTheme} route={nav.route}
        lastBotSubTab={nav.lastBotSubTab} setLastBotSubTab={nav.setLastBotSubTab}
        nodes={conn.nodes} bots={conn.bots} projects={conn.projects} sessions={conn.sessions} workstreams={conn.workstreams}
        botById={cockpit.botById} inboxBadgeCount={cockpit.inboxBadgeCount} pendingTakeoverCount={cockpit.pendingTakeoverCount}
        cmdkOpen={cmdkOpen} setCmdkOpen={setCmdkOpen}
        globalSearchOpen={globalSearchOpen} setGlobalSearchOpen={setGlobalSearchOpen}
        createBotOpen={createBotOpen} setCreateBotOpen={setCreateBotOpen}
        createProjectOpen={createProjectOpen} setCreateProjectOpen={setCreateProjectOpen}
        createWorkstreamOpen={createWorkstreamOpen} setCreateWorkstreamOpen={setCreateWorkstreamOpen}
        promoteSessionDraft={promoteSessionDraft} setPromoteSessionDraft={setPromoteSessionDraft}
        onNavigateGuarded={nav.navigateGuarded} onNavigateAndCloseDrawer={nav.navigateAndCloseDrawer}
        onToggleTheme={toggleLightDarkTheme}
        onRefreshBots={conn.refreshBots} onRefreshProjects={conn.refreshProjects}
        onRefreshSessions={conn.refreshSessions} onRefreshWorkstreams={conn.refreshWorkstreams}
      />

      <FindInPageBar routeKind={nav.route.kind} />
    </DesktopChromeFrame>
  );
}
