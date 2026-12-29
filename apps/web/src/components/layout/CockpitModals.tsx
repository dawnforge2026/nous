import { memo, useEffect, useState, type Dispatch, type SetStateAction } from "react";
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
import type { BotHubSubTab } from "../../views/BotHubView.js";
import { CommandPalette } from "../CommandPalette.js";
import { ErrorBoundary } from "../ErrorBoundary.js";
import { GlobalSearchModal } from "../GlobalSearchModal.js";
import { PromptTemplateManagerModal } from "../PromptTemplateManagerModal.js";
import {
  CreateBotDialog,
  CreateProjectDialog,
  CreateWorkstreamDialog,
} from "../CreateEntityModals.js";
import {
  MultiBotBroadcastModal,
  OPEN_BROADCAST_MODAL_EVENT,
  type OpenBroadcastModalOptions,
} from "../MultiBotBroadcastModal.js";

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
      {/* Global Command Palette */}
      <ErrorBoundary
        scope="modal"
        title="命令面板渲染异常"
        testId="cmdk-error-boundary-fallback"
        resetKeys={[cmdkOpen]}
        onClose={() => setCmdkOpen(false)}
      >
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
          onCreateWorkstream={() => {
            setPromoteSessionDraft(null);
            setCreateWorkstreamOpen(true);
          }}
          onOpenGlobalSearch={setGlobalSearchOpen ? () => setGlobalSearchOpen(true) : undefined}
          onNavigate={(view) => onNavigateAndCloseDrawer({ kind: view })}
          onToggleTheme={onToggleTheme}
        />
      </ErrorBoundary>

      {/* Global Full-Text Search Modal (Cmd/Ctrl+Shift+F) */}
      {setGlobalSearchOpen && (
        <ErrorBoundary
          scope="modal"
          title="全局搜索渲染异常"
          testId="global-search-error-boundary-fallback"
          resetKeys={[globalSearchOpen]}
          onClose={() => setGlobalSearchOpen(false)}
        >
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
        </ErrorBoundary>
      )}

      {/* Git-Backed Prompt Template Manager Modal (triggered via nous:open-template-manager) */}
      <ErrorBoundary scope="modal" title="模板管理弹窗异常">
        <PromptTemplateManagerModal
          hubUrl={hubUrl}
          bots={bots}
          activeBotId={
            route.kind === "bot"
              ? route.botId
              : route.kind === "session"
                ? (sessions.find((s) => s.id === route.sessionId)?.botId ?? null)
                : null
          }
        />
      </ErrorBoundary>

      {/* Creation Modals */}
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
      </ErrorBoundary>
      <ErrorBoundary
        scope="modal"
        title="多 Bot 并发派发弹窗异常"
        resetKeys={[broadcastOpen]}
        onClose={() => {
          setBroadcastOpen(false);
          setBroadcastInitOpts(null);
        }}
      >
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
      </ErrorBoundary>
    </>
  );
}

export const CockpitModals = memo(CockpitModalsInner);
