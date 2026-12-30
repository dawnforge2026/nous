import { lazy, memo, Suspense, useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { toast } from "sonner";
import {
  bindSessionToWorkstream,
  buildWorkstreamPrefillFromSession,
  type BotSummary,
  type NodeSummary,
  type ProjectSummary,
  type ResolvedTheme,
  type SessionSummary,
  type WorkstreamRecord,
  type WorkstreamSummary,
} from "../../lib/api.js";
import type { MainRoute, SidebarSection } from "../../lib/app-routing.js";
import { dispatchOpenSplitSession } from "../../hooks/useCockpitNavigation.js";
import { inferIsLocalNode, setActiveLinkContext } from "../../lib/link-policy.js";
import {
  getDesktopRuntimeInfo,
  isTauriDesktop,
  type DesktopRuntimeInfo,
} from "../../lib/tauri-bridge.js";
import {
  OPEN_TEMPLATE_MANAGER_EVENT,
  type OpenTemplateManagerDetail,
} from "../../lib/prompt-templates.js";
import {
  OPEN_BROADCAST_MODAL_EVENT,
  type OpenBroadcastModalOptions,
} from "../../lib/broadcast-modal-events.js";
import type { BotHubSubTab } from "../../views/BotHubView.js";
import { ErrorBoundary } from "../ErrorBoundary.js";

const CommandPalette = lazy(() =>
  import("../CommandPalette.js").then((m) => ({ default: m.CommandPalette })),
);
const GlobalSearchModal = lazy(() =>
  import("../GlobalSearchModal.js").then((m) => ({ default: m.GlobalSearchModal })),
);
const PromptTemplateManagerModal = lazy(() =>
  import("../PromptTemplateManagerModal.js").then((m) => ({
    default: m.PromptTemplateManagerModal,
  })),
);
const CreateBotDialog = lazy(() =>
  import("../CreateEntityModals.js").then((m) => ({ default: m.CreateBotDialog })),
);
const CreateProjectDialog = lazy(() =>
  import("../CreateEntityModals.js").then((m) => ({ default: m.CreateProjectDialog })),
);
const CreateWorkstreamDialog = lazy(() =>
  import("../CreateEntityModals.js").then((m) => ({ default: m.CreateWorkstreamDialog })),
);
const MultiBotBroadcastModal = lazy(() =>
  import("../MultiBotBroadcastModal.js").then((m) => ({ default: m.MultiBotBroadcastModal })),
);

export interface CockpitModalsProps {
  hubUrl: string;
  resolvedTheme: ResolvedTheme;
  route: MainRoute;
  lastBotSubTab: BotHubSubTab;
  setLastBotSubTab: Dispatch<SetStateAction<BotHubSubTab>>;
  nodes: NodeSummary[];
  bots: BotSummary[];
  projects: ProjectSummary[];
  sessions: SessionSummary[];
  workstreams: WorkstreamSummary[];
  botById: Map<string, BotSummary>;
  inboxBadgeCount: number;
  pendingTakeoverCount: number;
  cmdkOpen: boolean;
  setCmdkOpen: Dispatch<SetStateAction<boolean>>;
  globalSearchOpen?: boolean;
  setGlobalSearchOpen?: Dispatch<SetStateAction<boolean>>;
  /** Optional opt-in to render standalone legacy GlobalSearchModal instead of unified Omni-Search. */
  useLegacyGlobalSearch?: boolean;
  createBotOpen: boolean;
  setCreateBotOpen: Dispatch<SetStateAction<boolean>>;
  createProjectOpen: boolean;
  setCreateProjectOpen: Dispatch<SetStateAction<boolean>>;
  createWorkstreamOpen: boolean;
  setCreateWorkstreamOpen: Dispatch<SetStateAction<boolean>>;
  promoteSessionDraft: SessionSummary | null;
  setPromoteSessionDraft: Dispatch<SetStateAction<SessionSummary | null>>;
  onNavigateGuarded: (
    next: MainRoute,
    opts?: { highlightTurnIndex?: number | null; sidebarSection?: SidebarSection | null },
  ) => Promise<boolean>;
  onNavigateAndCloseDrawer: (next: MainRoute) => void;
  onToggleTheme: () => void;
  onRefreshBots: () => Promise<void>;
  onRefreshProjects: () => Promise<void>;
  onRefreshSessions: () => Promise<void>;
  onRefreshWorkstreams: () => Promise<void>;
}

function CockpitModalsInner({
  hubUrl,
  resolvedTheme,
  route,
  lastBotSubTab,
  setLastBotSubTab,
  nodes,
  bots,
  projects,
  sessions,
  workstreams,
  botById,
  inboxBadgeCount,
  pendingTakeoverCount,
  cmdkOpen,
  setCmdkOpen,
  globalSearchOpen = false,
  setGlobalSearchOpen,
  useLegacyGlobalSearch = false,
  createBotOpen,
  setCreateBotOpen,
  createProjectOpen,
  setCreateProjectOpen,
  createWorkstreamOpen,
  setCreateWorkstreamOpen,
  promoteSessionDraft,
  setPromoteSessionDraft,
  onNavigateGuarded,
  onNavigateAndCloseDrawer,
  onToggleTheme,
  onRefreshBots,
  onRefreshProjects,
  onRefreshSessions,
  onRefreshWorkstreams,
}: CockpitModalsProps) {
  const [desktopInfo, setDesktopInfo] = useState<DesktopRuntimeInfo | null>(null);
  const [broadcastOpen, setBroadcastOpen] = useState(false);
  const [broadcastInitOpts, setBroadcastInitOpts] = useState<OpenBroadcastModalOptions | null>(null);
  const [cmdkMounted, setCmdkMounted] = useState(false);
  const [globalSearchMounted, setGlobalSearchMounted] = useState(false);
  const [templateManagerMounted, setTemplateManagerMounted] = useState(false);
  const [templateManagerInitDetail, setTemplateManagerInitDetail] =
    useState<OpenTemplateManagerDetail | null>(null);

  const omniOpen = cmdkOpen || (!useLegacyGlobalSearch && globalSearchOpen);

  useEffect(() => {
    if (omniOpen) setCmdkMounted(true);
  }, [omniOpen]);
  useEffect(() => {
    if (useLegacyGlobalSearch && globalSearchOpen) setGlobalSearchMounted(true);
  }, [useLegacyGlobalSearch, globalSearchOpen]);

  useEffect(() => {
    if (typeof window === "undefined" || templateManagerMounted) return undefined;
    const onOpenTemplateManager = (evt: Event) => {
      const detail = (evt as CustomEvent<OpenTemplateManagerDetail | undefined>).detail;
      setTemplateManagerInitDetail(detail ?? {});
      setTemplateManagerMounted(true);
    };
    window.addEventListener(OPEN_TEMPLATE_MANAGER_EVENT, onOpenTemplateManager);
    return () => window.removeEventListener(OPEN_TEMPLATE_MANAGER_EVENT, onOpenTemplateManager);
  }, [templateManagerMounted]);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onOpenBroadcast = (evt: Event) => {
      const custom = evt as CustomEvent<OpenBroadcastModalOptions | undefined>;
      setBroadcastInitOpts(custom.detail ?? null);
      setBroadcastOpen(true);
    };
    window.addEventListener(OPEN_BROADCAST_MODAL_EVENT, onOpenBroadcast);
    return () => window.removeEventListener(OPEN_BROADCAST_MODAL_EVENT, onOpenBroadcast);
  }, []);

  useEffect(() => {
    if (!isTauriDesktop()) return;
    let cancelled = false;
    void getDesktopRuntimeInfo().then((info) => {
      if (!cancelled) setDesktopInfo(info);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Keep reactive cloud-agent link context synchronized across the entire app (MarkdownRenderer, Inspector)
  useEffect(() => {
    let activeNodeId: string | null = null;
    if (route.kind === "session") {
      const sess = sessions.find((s) => s.id === route.sessionId);
      activeNodeId = sess?.nodeId ?? (sess ? botById.get(sess.botId)?.defaultNodeId ?? null : null);
    } else if (route.kind === "bot") {
      activeNodeId = botById.get(route.botId)?.defaultNodeId ?? null;
    } else if (route.kind === "project") {
      activeNodeId = projects.find((p) => p.id === route.projectId)?.nodeId ?? null;
    } else if (route.kind === "workstream") {
      const wsSession = sessions.find((s) => s.workstreamId === route.workstreamId);
      activeNodeId =
        wsSession?.nodeId ??
        (wsSession ? botById.get(wsSession.botId)?.defaultNodeId ?? null : null);
    }
    const activeNode = activeNodeId ? (nodes.find((n) => n.id === activeNodeId) ?? null) : null;
    setActiveLinkContext({
      hubUrl,
      activeNodeId: activeNode?.id ?? activeNodeId,
      activeNodeName: activeNode?.name ?? activeNodeId,
      isLocalNode: inferIsLocalNode(activeNode, { desktopInfo, hubUrl }),
    });
  }, [route, sessions, botById, projects, workstreams, nodes, hubUrl, desktopInfo]);

  return (
    <>
      {/* Unified ⌘K / ⌘⇧F Omni-Command & Instant Search Modal */}
      {(cmdkMounted || omniOpen) && (
        <ErrorBoundary
          scope="modal"
          title="命令面板渲染异常"
          testId="cmdk-error-boundary-fallback"
          resetKeys={[omniOpen, globalSearchOpen]}
          onClose={() => {
            setCmdkOpen(false);
            setGlobalSearchOpen?.(false);
          }}
        >
          <Suspense fallback={null}>
            <CommandPalette
              open={omniOpen}
              onOpenChange={(nextOpen) => {
                if (!nextOpen) {
                  setCmdkOpen(false);
                  setGlobalSearchOpen?.(false);
                } else {
                  setCmdkOpen(true);
                }
              }}
              initialMode={globalSearchOpen && !cmdkOpen ? "search" : "omni"}
              hubUrl={hubUrl}
              bots={bots}
              projects={projects}
              sessions={sessions}
              workstreams={workstreams}
              theme={resolvedTheme}
              inboxCount={inboxBadgeCount}
              pendingTakeoverCount={pendingTakeoverCount}
              onSelectSession={(sid, turnIndex) =>
                void onNavigateGuarded(
                  { kind: "session", sessionId: sid },
                  { highlightTurnIndex: typeof turnIndex === "number" ? turnIndex : null },
                )
              }
              onOpenSessionInSplit={(sid) => {
                if (route.kind === "session" && route.sessionId !== sid) {
                  dispatchOpenSplitSession(sid);
                } else {
                  void onNavigateGuarded({ kind: "session", sessionId: sid }, { highlightTurnIndex: null });
                }
              }}
              onSelectBot={(bid) =>
                onNavigateAndCloseDrawer({
                  kind: "bot",
                  botId: bid,
                  subTab: route.kind === "bot" ? lastBotSubTab : "chats",
                })
              }
              onSelectProject={(pid) => onNavigateAndCloseDrawer({ kind: "project", projectId: pid })}
              onSelectWorkstream={(wid) => onNavigateAndCloseDrawer({ kind: "workstream", workstreamId: wid })}
              onSelectKnowledgeOrMemory={(hit) => {
                if (hit.botId) {
                  onNavigateAndCloseDrawer({
                    kind: "bot",
                    botId: hit.botId,
                    subTab: "knowledge",
                  });
                } else {
                  onNavigateAndCloseDrawer({ kind: "settings" });
                }
              }}
              onCreateWorkstream={() => {
                setPromoteSessionDraft(null);
                setCreateWorkstreamOpen(true);
              }}
              onOpenGlobalSearch={setGlobalSearchOpen ? () => {
                setCmdkOpen(false);
                setGlobalSearchOpen(true);
              } : undefined}
              onNavigate={(view) => onNavigateAndCloseDrawer({ kind: view })}
              onToggleTheme={onToggleTheme}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {/* Optional standalone GlobalSearchModal fallback */}
      {useLegacyGlobalSearch && setGlobalSearchOpen && (globalSearchMounted || globalSearchOpen) && (
        <ErrorBoundary
          scope="modal"
          title="全局搜索渲染异常"
          testId="global-search-error-boundary-fallback"
          resetKeys={[globalSearchOpen]}
          onClose={() => setGlobalSearchOpen(false)}
        >
          <Suspense fallback={null}>
            <GlobalSearchModal
              open={globalSearchOpen}
              onOpenChange={setGlobalSearchOpen}
              hubUrl={hubUrl}
              sessions={sessions}
              bots={bots}
              workstreams={workstreams}
              onSelectSession={(sid, turnIndex) =>
                void onNavigateGuarded(
                  { kind: "session", sessionId: sid },
                  { highlightTurnIndex: typeof turnIndex === "number" ? turnIndex : null },
                )
              }
              onSelectWorkstream={(wid) => onNavigateAndCloseDrawer({ kind: "workstream", workstreamId: wid })}
              onSelectBot={(bid) =>
                onNavigateAndCloseDrawer({
                  kind: "bot",
                  botId: bid,
                  subTab: route.kind === "bot" ? lastBotSubTab : "chats",
                })
              }
              onSelectKnowledgeOrMemory={(hit) => {
                if (hit.botId) {
                  onNavigateAndCloseDrawer({
                    kind: "bot",
                    botId: hit.botId,
                    subTab: "knowledge",
                  });
                } else {
                  onNavigateAndCloseDrawer({ kind: "settings" });
                }
              }}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {/* Git-Backed Prompt Template Manager Modal (triggered via nous:open-template-manager) */}
      {templateManagerMounted && (
        <ErrorBoundary scope="modal" title="模板管理弹窗异常">
          <Suspense fallback={null}>
            <PromptTemplateManagerModal
              hubUrl={hubUrl}
              bots={bots}
              initialOpenDetail={templateManagerInitDetail}
              activeBotId={
                route.kind === "bot"
                  ? route.botId
                  : route.kind === "session"
                    ? (sessions.find((s) => s.id === route.sessionId)?.botId ?? null)
                    : null
              }
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {/* Creation Modals */}
      {(createBotOpen || createProjectOpen || createWorkstreamOpen) && (
        <ErrorBoundary
          scope="modal"
          title="新建弹窗异常"
          resetKeys={[createBotOpen, createProjectOpen, createWorkstreamOpen]}
          onClose={() => {
            setCreateBotOpen(false);
            setCreateProjectOpen(false);
            setCreateWorkstreamOpen(false);
            setPromoteSessionDraft(null);
          }}
        >
          <Suspense fallback={null}>
            {createBotOpen && (
              <CreateBotDialog
                open={createBotOpen}
                onOpenChange={setCreateBotOpen}
                hubUrl={hubUrl}
                nodes={nodes}
                projects={projects}
                onCreated={(bot) => {
                  void onRefreshBots();
                  void onNavigateGuarded({ kind: "bot", botId: bot.id, subTab: "chats" }).then((ok) => {
                    if (ok) setLastBotSubTab("chats");
                  });
                }}
              />
            )}
            {createProjectOpen && (
              <CreateProjectDialog
                open={createProjectOpen}
                onOpenChange={setCreateProjectOpen}
                hubUrl={hubUrl}
                nodes={nodes}
                bots={bots}
                onCreated={(proj) => {
                  void onRefreshProjects();
                  void onNavigateGuarded({ kind: "project", projectId: proj.id });
                }}
              />
            )}
            {createWorkstreamOpen && (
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
                    ? buildWorkstreamPrefillFromSession(
                        promoteSessionDraft,
                        botById.get(promoteSessionDraft.botId)?.name,
                      ).title
                    : ""
                }
                initialBriefMd={
                  promoteSessionDraft
                    ? buildWorkstreamPrefillFromSession(
                        promoteSessionDraft,
                        botById.get(promoteSessionDraft.botId)?.name,
                      ).briefMd
                    : ""
                }
                initialCoordinatorBotId={promoteSessionDraft?.botId ?? ""}
                onCreated={(ws: WorkstreamRecord) => {
                  const promoted = promoteSessionDraft;
                  setPromoteSessionDraft(null);
                  if (promoted) {
                    void bindSessionToWorkstream(hubUrl, ws.id, promoted.id, true)
                      .then(() => {
                        toast.success(`已将当前会话及关联工作区归入新需求「${ws.title}」`);
                        void onRefreshSessions();
                        void onRefreshWorkstreams();
                      })
                      .catch((err) => {
                        toast.error(err instanceof Error ? err.message : "自动绑定会话到新需求失败");
                        void onRefreshWorkstreams();
                      });
                    return;
                  }
                  void onRefreshWorkstreams();
                  void onNavigateGuarded({ kind: "workstream", workstreamId: ws.id });
                }}
              />
            )}
          </Suspense>
        </ErrorBoundary>
      )}
      {broadcastOpen && (
        <ErrorBoundary
          scope="modal"
          title="多 Bot 并发派发弹窗异常"
          resetKeys={[broadcastOpen]}
          onClose={() => {
            setBroadcastOpen(false);
            setBroadcastInitOpts(null);
          }}
        >
          <Suspense fallback={null}>
            <MultiBotBroadcastModal
              open={broadcastOpen}
              onOpenChange={(next) => {
                setBroadcastOpen(next);
                if (!next) setBroadcastInitOpts(null);
              }}
              hubUrl={hubUrl}
              bots={bots}
              nodes={nodes}
              projects={projects}
              workstreams={workstreams}
              initialOptions={broadcastInitOpts}
              onNavigateGuarded={onNavigateGuarded}
              onRefreshSessions={onRefreshSessions}
              onRefreshWorkstreams={onRefreshWorkstreams}
            />
          </Suspense>
        </ErrorBoundary>
      )}
    </>
  );
}

export const CockpitModals = memo(CockpitModalsInner);
