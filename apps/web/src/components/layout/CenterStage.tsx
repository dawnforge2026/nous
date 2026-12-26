import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { Menu, Moon, RefreshCw, Search, Sun, WifiOff } from "lucide-react";
import {
  removeSavedHub,
  saveSavedHub,
  type BotSummary,
  type CronJobRecord,
  type InboxPayload,
  type LiveStepUsage,
  type NodeSummary,
  type ObservatoryOverview,
  type ProjectSummary,
  type ResolvedTheme,
  type SavedHubBookmark,
  type SessionSummary,
  type SkillDraftRecord,
  type ThemePreference,
  type WorkstreamSummary,
} from "../../lib/api.js";
import {
  routesEqual,
  type LiveRolloverEvent,
  type MainRoute,
  type SidebarSection,
} from "../../lib/app-routing.js";
import { macDragRegionProps } from "../../lib/platform.js";
import {
  isTauriDesktop,
  type DesktopRuntimeInfo,
  type LocalProfileSummary,
  type WebBundleStatus,
} from "../../lib/tauri-bridge.js";
import { BotHubView, type BotHubSubTab } from "../../views/BotHubView.js";
import { BrowserTakeoverView } from "../../views/BrowserTakeoverView.js";
import { NeedsYouView } from "../../views/NeedsYouView.js";
import { NodesView } from "../../views/NodesView.js";
import { ObservatoryView } from "../../views/ObservatoryView.js";
import { ProjectView } from "../../views/ProjectView.js";
import { SettingsView } from "../../views/SettingsView.js";
import { WorkstreamListView, WorkstreamView } from "../../views/WorkstreamView.js";
import { ConversationStage, type InspectorOpenContext } from "../ConversationStage.js";
import type { InspectorTab } from "../RightInspector.js";
import { UpdateBanner } from "../UpdateBanner.js";

export interface CenterStageProps {
  hubUrl: string;
  activeProfile: string;
  themePref: ThemePreference;
  resolvedTheme: ResolvedTheme;
  isMacOverlay: boolean;
  isMobileViewport: boolean;
  desktopInfo: DesktopRuntimeInfo | null;
  localProfiles: LocalProfileSummary[];
  savedHubs: SavedHubBookmark[];
  webBundleStatus: WebBundleStatus | null;
  updateCheckTick: number;
  showWsReconnectBanner: boolean;
  onManualWsReconnect: () => void;
  route: MainRoute;
  setRoute: Dispatch<SetStateAction<MainRoute>>;
  lastBotSubTab: BotHubSubTab;
  setLastBotSubTab: Dispatch<SetStateAction<BotHubSubTab>>;
  highlightTurnIndex: number | null;
  setHighlightTurnIndex: Dispatch<SetStateAction<number | null>>;
  inspectorOpen: boolean;
  nodes: NodeSummary[];
  bots: BotSummary[];
  sessions: SessionSummary[];
  visibleSessions: SessionSummary[];
  projects: ProjectSummary[];
  workstreams: WorkstreamSummary[];
  inbox: InboxPayload | null;
  overview: ObservatoryOverview | null;
  drafts: SkillDraftRecord[];
  cronJobs: CronJobRecord[];
  nodeById: Map<string, NodeSummary>;
  activeSession: SessionSummary | null;
  activeWorkstream: WorkstreamSummary | null;
  activeBot: BotSummary | null;
  activeProject: ProjectSummary | null;
  activeLogicalLaneKey: string;
  activeRolloverSegments: SessionSummary[] | undefined;
  childSessionsForActive: SessionSummary[];
  liveTextBySession: Record<string, string>;
  liveThinkingBySession: Record<string, string>;
  liveStepUsageBySession: Record<string, LiveStepUsage>;
  liveRolloverEvent: LiveRolloverEvent | null;
  eventTick: number;
  takeoverEventTick: number;
  lastEventSessionId: string | null;
  workstreamEventTick: number;
  lastEventWorkstreamId: string | null;
  reconnectTick: number;
  knowledgeDirtyRef: MutableRefObject<boolean>;
  workstreamDirtyRef: MutableRefObject<boolean>;
  onOpenMobileDrawer: () => void;
  onOpenCmdk: () => void;
  onToggleTheme: () => void;
  onChangeThemePreference: Dispatch<SetStateAction<ThemePreference>>;
  onNavigateGuarded: (
    next: MainRoute,
    opts?: { highlightTurnIndex?: number | null; sidebarSection?: SidebarSection | null },
  ) => Promise<boolean>;
  onNavigateAndCloseDrawer: (
    next: MainRoute,
    opts?: { sidebarSection?: SidebarSection | null },
  ) => void;
  onCreateSessionForBot: (botId: string) => Promise<void>;
  onOpenCreateBot: () => void;
  onOpenCreateWorkstream: (promoteSession?: SessionSummary | null) => void;
  onOpenInspector: (tab: InspectorTab, ctx?: InspectorOpenContext) => void;
  onOpenInspectorFile: (filePath: string) => void;
  onOpenSessionWithTrace: (sessionId: string) => void;
  onConsumeLiveRollover: () => void;
  onSeamlessSessionRollover: (
    nextSessionId: string,
    prevSessionId: string,
    meta?: {
      rolloverReason?: string | null;
      continuityBrief?: string | null;
      logicalLaneId?: string;
    },
  ) => void;
  onKnowledgeDirtyChange: (dirty: boolean) => void;
  onWorkstreamDirtyChange: (dirty: boolean) => void;
  onRefreshAll: () => Promise<unknown>;
  onRefreshInbox: () => Promise<void>;
  onRefreshSessions: () => Promise<void>;
  onRefreshWorkstreams: () => Promise<void>;
  onRefreshBots: () => Promise<void>;
  onRefreshProjects: () => Promise<void>;
  onRefreshNodes: () => void;
  onRefreshObservatory: () => Promise<void>;
  onUpdateHubUrl: (url: string) => Promise<boolean>;
  onConnectLocalProfile: (profile: LocalProfileSummary) => Promise<void>;
  onConnectSavedHub: (bookmark: SavedHubBookmark) => Promise<void>;
  onSetSavedHubs: Dispatch<SetStateAction<SavedHubBookmark[]>>;
  onDisconnect: () => Promise<void>;
  onCheckUpdates: () => void;
  onWebBundleStatusChange: Dispatch<SetStateAction<WebBundleStatus | null>>;
}

export function CenterStage({
  hubUrl,
  activeProfile,
  themePref,
  resolvedTheme,
  isMacOverlay,
  isMobileViewport,
  desktopInfo,
  localProfiles,
  savedHubs,
  webBundleStatus,
  updateCheckTick,
  showWsReconnectBanner,
  onManualWsReconnect,
  route,
  setRoute,
  lastBotSubTab,
  setLastBotSubTab,
  highlightTurnIndex,
  setHighlightTurnIndex,
  inspectorOpen,
  nodes,
  bots,
  sessions,
  visibleSessions,
  projects,
  workstreams,
  inbox,
  overview,
  drafts,
  cronJobs,
  nodeById,
  activeSession,
  activeWorkstream,
  activeBot,
  activeProject,
  activeLogicalLaneKey,
  activeRolloverSegments,
  childSessionsForActive,
  liveTextBySession,
  liveThinkingBySession,
  liveStepUsageBySession,
  liveRolloverEvent,
  eventTick,
  takeoverEventTick,
  lastEventSessionId,
  workstreamEventTick,
  lastEventWorkstreamId,
  reconnectTick,
  knowledgeDirtyRef,
  workstreamDirtyRef,
  onOpenMobileDrawer,
  onOpenCmdk,
  onToggleTheme,
  onChangeThemePreference,
  onNavigateGuarded,
  onNavigateAndCloseDrawer,
  onCreateSessionForBot,
  onOpenCreateBot,
  onOpenCreateWorkstream,
  onOpenInspector,
  onOpenInspectorFile,
  onOpenSessionWithTrace,
  onConsumeLiveRollover,
  onSeamlessSessionRollover,
  onKnowledgeDirtyChange,
  onWorkstreamDirtyChange,
  onRefreshAll,
  onRefreshInbox,
  onRefreshSessions,
  onRefreshWorkstreams,
  onRefreshBots,
  onRefreshProjects,
  onRefreshNodes,
  onRefreshObservatory,
  onUpdateHubUrl,
  onConnectLocalProfile,
  onConnectSavedHub,
  onSetSavedHubs,
  onDisconnect,
  onCheckUpdates,
  onWebBundleStatusChange,
}: CenterStageProps) {
  const centerTopBarLeftInset = 0;

  return (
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
            onClick={onOpenMobileDrawer}
          >
            <Menu size={16} />
            <span style={{ fontWeight: 650 }}>Nous</span>
          </button>
          <div {...macDragRegionProps(isMacOverlay)} style={{ flex: 1, alignSelf: "stretch" }} />
          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              onClick={onOpenCmdk}
              aria-label="搜索"
            >
              <Search size={14} />
            </button>
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              onClick={onToggleTheme}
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
            onClick={onManualWsReconnect}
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
              void onNavigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null })
            }
            onOpenBrowserTakeover={(params) => onNavigateAndCloseDrawer({ kind: "browser", ...params })}
            onOpenTerminal={(target) =>
              onOpenInspector("terminal", {
                nodeId: target.nodeId,
                terminalName: target.terminalName,
                ...(target.cwd ? { worktreePath: target.cwd } : {}),
              })
            }
            onOpenNodes={() => void onNavigateGuarded({ kind: "nodes" })}
            onOpenObservatory={() => void onNavigateGuarded({ kind: "observatory" })}
            onCreateNewChat={
              bots[0] ? () => void onCreateSessionForBot(bots[0]!.id) : undefined
            }
            onCreateBot={onOpenCreateBot}
            onRefreshInbox={() => void onRefreshInbox()}
            onRefresh={() => {
              void onRefreshInbox();
              void onRefreshSessions();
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
              onNavigateAndCloseDrawer({ kind: "workstream", workstreamId: wid })
            }
            onCreateWorkstream={() => onOpenCreateWorkstream(null)}
            onNavigateNeedsYou={() => onNavigateAndCloseDrawer({ kind: "inbox" })}
            onRefresh={() => {
              void onRefreshWorkstreams();
              void onRefreshSessions();
              void onRefreshInbox();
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
            onNavigateNeedsYou={() => onNavigateAndCloseDrawer({ kind: "inbox" })}
            onBackToList={() => onNavigateAndCloseDrawer({ kind: "workstreams" })}
            onDirtyChange={onWorkstreamDirtyChange}
            onOpenSession={(sid: string) =>
              void onNavigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null })
            }
            onOpenBot={(bid: string) => {
              void onNavigateGuarded({ kind: "bot", botId: bid, subTab: "chats" }).then((ok) => {
                if (ok) setLastBotSubTab("chats");
              });
            }}
            onOpenProject={(pid: string) => onNavigateAndCloseDrawer({ kind: "project", projectId: pid })}
            onOpenInspector={(tab: InspectorTab, ctx?: InspectorOpenContext) => onOpenInspector(tab, ctx)}
            onDeleted={() => {
              workstreamDirtyRef.current = false;
              setRoute({ kind: "workstreams" });
              void onRefreshWorkstreams();
              void onRefreshSessions();
            }}
            onRefresh={() => {
              void onRefreshWorkstreams();
              void onRefreshSessions();
              void onRefreshProjects();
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
            onConsumeLiveRollover={onConsumeLiveRollover}
            eventTick={eventTick}
            lastEventSessionId={lastEventSessionId}
            reconnectTick={reconnectTick}
            highlightTurnIndex={highlightTurnIndex}
            topBarLeftInset={centerTopBarLeftInset}
            isMacOverlay={isMacOverlay}
            inspectorOpen={inspectorOpen}
            rolloverSegments={activeRolloverSegments}
            pendingApprovals={inbox?.pendingApprovals ?? []}
            pendingTakeovers={inbox?.pendingTakeovers ?? []}
            pendingDecisions={inbox?.pendingDecisions ?? []}
            pendingDrafts={inbox?.pendingDrafts ?? []}
            allSessions={sessions}
            onOpenFile={onOpenInspectorFile}
            onClearHighlightTurn={() => setHighlightTurnIndex(null)}
            onSeamlessSessionRollover={onSeamlessSessionRollover}
            onOpenBot={(bid: string, subTab?: BotHubSubTab) => {
              const targetTab = subTab ?? "chats";
              void onNavigateGuarded({ kind: "bot", botId: bid, subTab: targetTab }).then((ok) => {
                if (ok) setLastBotSubTab(targetTab);
              });
            }}
            onOpenSession={(sid: string) =>
              void onNavigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null })
            }
            onOpenWorkstream={(wid: string) =>
              void onNavigateGuarded({ kind: "workstream", workstreamId: wid }, { highlightTurnIndex: null })
            }
            onPromoteToWorkstream={(sess: SessionSummary) => onOpenCreateWorkstream(sess)}
            onOpenBrowserTakeover={(params) => onNavigateAndCloseDrawer({ kind: "browser", ...params })}
            onRefresh={() => {
              void onRefreshSessions();
              void onRefreshWorkstreams();
              void onRefreshInbox();
            }}
            onOpenInspector={(tab: InspectorTab, ctx?: InspectorOpenContext) => onOpenInspector(tab, ctx)}
            onCreateNewSessionForBot={(bid: string) => void onCreateSessionForBot(bid)}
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
              onClick={() => void onNavigateGuarded({ kind: "inbox" })}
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
            onKnowledgeDirtyChange={onKnowledgeDirtyChange}
            onDirtyChange={onKnowledgeDirtyChange}
            onBotDeleted={() => {
              knowledgeDirtyRef.current = false;
              setRoute({ kind: "inbox" });
              void onRefreshAll();
            }}
            onOpenSession={(sid: string) =>
              void onNavigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null })
            }
            onCreateSession={onCreateSessionForBot}
            onRefresh={() => {
              void onRefreshBots();
              void onRefreshSessions();
              void onRefreshWorkstreams();
              void onRefreshObservatory();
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
              onClick={() => void onNavigateGuarded({ kind: "inbox" })}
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
              void onNavigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null })
            }
            onOpenInspector={(tab: InspectorTab, ctx?: InspectorOpenContext) => onOpenInspector(tab, ctx)}
            onProjectDeleted={() => {
              setRoute({ kind: "inbox" });
              void onRefreshProjects();
            }}
            onRefresh={() => {
              void onRefreshProjects();
              void onRefreshSessions();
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
              onClick={() => void onNavigateGuarded({ kind: "inbox" })}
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
            onOpenTerminalForNode={(nid) => onOpenInspector("terminal", { nodeId: nid })}
            onOpenProject={(pid) => onNavigateAndCloseDrawer({ kind: "project", projectId: pid })}
            onRefreshNodes={onRefreshNodes}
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
              void onNavigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null })
            }
            onRefreshInbox={() => void onRefreshInbox()}
            onRefreshNodes={onRefreshNodes}
            onRefreshSessions={() => void onRefreshSessions()}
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
              void onNavigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null })
            }
            onOpenSessionWithTrace={onOpenSessionWithTrace}
            onRefresh={() => {
              void onRefreshObservatory();
              void onRefreshInbox();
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
            onRefreshNodes={onRefreshNodes}
            onChangeThemePreference={onChangeThemePreference}
            onUpdateHubUrl={onUpdateHubUrl}
            onConnectLocalProfile={onConnectLocalProfile}
            onConnectSavedHub={onConnectSavedHub}
            onSaveHubBookmark={(name, url) => onSetSavedHubs(saveSavedHub({ name, hubUrl: url }))}
            onRemoveHubBookmark={(id) => onSetSavedHubs(removeSavedHub(id))}
            onDisconnect={onDisconnect}
            onCheckUpdates={onCheckUpdates}
            onKnowledgeDirtyChange={onKnowledgeDirtyChange}
            webBundleStatus={webBundleStatus}
            onWebBundleStatusChange={onWebBundleStatusChange}
          />
        )}
      </div>
    </main>
  );
}
