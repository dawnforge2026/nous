import type { Dispatch, SetStateAction } from "react";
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
import type { BotHubSubTab } from "../../views/BotHubView.js";
import { CommandPalette } from "../CommandPalette.js";
import {
  CreateBotDialog,
  CreateProjectDialog,
  CreateWorkstreamDialog,
} from "../CreateEntityModals.js";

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

export function CockpitModals({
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
  return (
    <>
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
          void onNavigateGuarded(
            { kind: "session", sessionId: sid },
            { highlightTurnIndex: typeof turnIndex === "number" ? turnIndex : null },
          )
        }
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
        onNavigate={(view) => onNavigateAndCloseDrawer({ kind: view })}
        onToggleTheme={onToggleTheme}
      />

      {/* Creation Modals */}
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
    </>
  );
}
