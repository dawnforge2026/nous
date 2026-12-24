import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Tabs from "@radix-ui/react-tabs";
import {
  AlertTriangle, Archive, ArchiveRestore, Bot, FileText, GitBranch, Layers, MessageSquare, Plus, RefreshCw,
} from "lucide-react";
import type {
  BotSummary, NodeSummary, ProjectSummary, WorkstreamRecord, WorkstreamSummary, WorktreeRecord,
} from "../lib/api.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import type { InspectorOpenContext } from "../components/ConversationStage.js";
import type { InspectorTab } from "../components/RightInspector.js";
import {
  selectBotForWorktreeReuse, type WorkstreamReuseWorktreeIntent, type WorkstreamSubTab,
} from "./workstream/helpers.js";
import { useWorkstreamData } from "./workstream/useWorkstreamData.js";
import { WorkstreamBriefTab } from "./workstream/WorkstreamBriefTab.js";
import { WorkstreamDocsPanel } from "./workstream/WorkstreamDocsPanel.js";
import { WorkstreamSessionsTab } from "./workstream/WorkstreamSessionsTab.js";
import { WorkstreamWorktreesTab } from "./workstream/WorkstreamWorktreesTab.js";
import { WorkstreamArchiveTab } from "./workstream/WorkstreamArchiveTab.js";

export type { WorkstreamSubTab } from "./workstream/helpers.js";

export interface WorkstreamViewProps {
  hubUrl: string;
  workstreamId: string;
  workstreamSummary?: WorkstreamSummary | null;
  bots: BotSummary[];
  nodes: NodeSummary[];
  projects: ProjectSummary[];
  theme: "light" | "dark";
  /** Optional left clearance (px) for macOS Overlay traffic lights when sidebar is collapsed. */
  topBarLeftInset?: number;
  onDirtyChange?: (dirty: boolean) => void;
  onOpenSession: (sessionId: string) => void;
  onOpenBot: (botId: string) => void;
  onOpenProject: (projectId: string) => void;
  onOpenInspector?: (tab: InspectorTab, ctx?: InspectorOpenContext) => void;
  onDeleted: () => void;
  onRefresh: () => void;
}

export function WorkstreamView({
  hubUrl, workstreamId, workstreamSummary, bots, nodes, projects, theme,
  topBarLeftInset = 0, onDirtyChange, onOpenSession, onOpenBot, onOpenProject,
  onOpenInspector, onDeleted, onRefresh,
}: WorkstreamViewProps) {
  const confirm = useConfirm();
  const [subTab, setSubTab] = useState<WorkstreamSubTab>("brief");
  const [pendingOpenComposer, setPendingOpenComposer] = useState(false);
  const [pendingReuseIntent, setPendingReuseIntent] = useState<WorkstreamReuseWorktreeIntent | null>(null);
  const [briefDirty, setBriefDirty] = useState(false);
  const [docDirty, setDocDirty] = useState(false);

  const reuseNonceRef = useRef(0);
  const briefDirtyRef = useRef(false);
  const docDirtyRef = useRef(false);
  briefDirtyRef.current = briefDirty;
  docDirtyRef.current = docDirty;
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;

  useEffect(() => {
    onDirtyChangeRef.current?.(briefDirty || docDirty);
  }, [briefDirty, docDirty]);
  useEffect(() => () => { onDirtyChangeRef.current?.(false); }, []);

  const handleWorkstreamReset = useCallback(() => {
    briefDirtyRef.current = false;
    docDirtyRef.current = false;
    setBriefDirty(false);
    setDocDirty(false);
    setSubTab("brief");
    setPendingOpenComposer(false);
    setPendingReuseIntent(null);
  }, []);

  const data = useWorkstreamData({
    hubUrl, workstreamId, workstreamStatusFallback: workstreamSummary?.status,
    subTab, confirm, onRefresh, onWorkstreamReset: handleWorkstreamReset,
  });

  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const projectById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);

  const ws: WorkstreamRecord | null = data.detail?.workstream ?? workstreamSummary ?? null;
  const isArchived = ws?.status === "archived";
  const coordinatorBot = ws?.coordinatorBotId ? botById.get(ws.coordinatorBotId) ?? null : null;
  const docs = data.detail?.docs ?? [];
  const sessions = data.detail?.sessions ?? [];
  const worktrees = data.detail?.worktrees ?? [];

  const handleBriefDirtyChange = useCallback((dirty: boolean) => { briefDirtyRef.current = dirty; setBriefDirty(dirty); }, []);
  const handleDocDirtyChange = useCallback((dirty: boolean) => { docDirtyRef.current = dirty; setDocDirty(dirty); }, []);
  const handleConsumeOpenComposer = useCallback(() => setPendingOpenComposer(false), []);
  const handleConsumeReuseIntent = useCallback(() => setPendingReuseIntent(null), []);
  const handleRefreshPreview = useCallback(() => void data.loadArchivePreview(), [data.loadArchivePreview]);
  const handleReopen = useCallback(
    (restoreSessions: boolean) => data.handleReopenWorkstream(ws, restoreSessions),
    [data.handleReopenWorkstream, ws],
  );

  const requestSubTabChange = useCallback(
    async (nextTab: WorkstreamSubTab): Promise<boolean> => {
      if (nextTab === subTab) return true;
      if (subTab === "brief" && (docDirtyRef.current || briefDirtyRef.current)) {
        const title =
          docDirtyRef.current && briefDirtyRef.current
            ? "当前共享契约与按需文档有未保存修改"
            : docDirtyRef.current
              ? "当前按需文档有未保存修改"
              : "当前共享契约有未保存修改";
        const ok = await confirm({
          title,
          description: "切换标签页将放弃未保存的编辑内容，确认离开当前标签页吗？",
          confirmLabel: "放弃修改并切换",
          cancelLabel: "留在当前页",
          variant: "danger",
        });
        if (!ok) return false;
        briefDirtyRef.current = false;
        docDirtyRef.current = false;
        setBriefDirty(false);
        setDocDirty(false);
      }
      setSubTab(nextTab);
      return true;
    },
    [subTab, confirm],
  );

  const handleReuseWorktree = useCallback(
    (wt: WorktreeRecord) => {
      const matchedProj =
        (wt.projectId ? projectById.get(wt.projectId) : null) ??
        projects.find((p) => p.repoPath === wt.repoPath && p.nodeId === wt.nodeId) ??
        null;
      const botId = selectBotForWorktreeReuse({
        worktree: wt,
        matchedProject: matchedProj,
        bots,
        coordinatorBotId: ws?.coordinatorBotId ?? null,
      });
      setPendingReuseIntent({ nonce: ++reuseNonceRef.current, worktree: wt, projectId: matchedProj?.id ?? "", botId });
      setSubTab("sessions");
    },
    [projectById, projects, bots, ws?.coordinatorBotId],
  );

  if (data.loadingDetail && !ws) {
    return (
      <div style={{ height: "100%", padding: 24, display: "flex", flexDirection: "column", gap: 14 }}>
        <div className="nous-skeleton" style={{ height: 32, width: "42%" }} />
        <div className="nous-skeleton" style={{ height: 140, width: "100%" }} />
        <div className="nous-skeleton" style={{ height: 220, width: "100%" }} />
      </div>
    );
  }

  if (data.detailError && !ws) {
    return (
      <div
        style={{
          height: "100%", display: "flex", flexDirection: "column", alignItems: "center",
          justifyContent: "center", gap: 10, color: "var(--text-muted)", padding: 24,
        }}
      >
        <AlertTriangle size={24} color="var(--status-danger)" />
        <div style={{ fontSize: 14, color: "var(--text-primary)", fontWeight: 600 }}>无法加载事项详情</div>
        <div style={{ fontSize: 12.5 }}>{data.detailError}</div>
        <button type="button" className="ui-btn ui-btn-sm" onClick={() => void data.loadDetail({ preserveBriefDraft: false })}>
          <RefreshCw size={13} /> 重试
        </button>
      </div>
    );
  }

  if (!ws) return null;

  const subTabs = [
    { id: "brief", label: `契约与文档 (${docs.length})`, icon: FileText },
    { id: "sessions", label: `阶段会话 (${sessions.length})`, icon: MessageSquare },
    { id: "worktrees", label: `跨仓 Worktrees (${worktrees.length})`, icon: GitBranch },
    { id: "archive", label: isArchived ? "归档快照与恢复" : "结项归档", icon: Archive },
  ] as const;

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", minWidth: 0 }}>
      {/* Unified 48px .nous-topbar with macOS Overlay traffic-light clearance & drag region */}
      <header
        className="nous-topbar"
        data-tauri-drag-region=""
        style={{ padding: `0 16px 0 ${Math.max(16, topBarLeftInset)}px`, background: "var(--bg-canvas)" }}
      >
        <div
          data-tauri-drag-region=""
          style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1, height: "100%" }}
        >
          <Layers size={16} color={isArchived ? "var(--text-muted)" : "var(--accent-primary)"} style={{ flexShrink: 0 }} />
          <h1
            data-tauri-drag-region=""
            title={ws.title}
            style={{
              margin: 0, fontSize: 14.5, fontWeight: 650,
              overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0,
            }}
          >
            {ws.title}
          </h1>
          <span className={`ui-badge ${isArchived ? "" : "ui-badge-ok"}`} style={{ flexShrink: 0 }}>
            {isArchived ? "已归档" : "进行中"}
          </span>
          {coordinatorBot && (
            <button
              type="button"
              className="ui-badge ui-badge-accent"
              style={{ border: "none", cursor: "pointer", flexShrink: 0 }}
              title={`主控 Bot：${coordinatorBot.name}（点击查看 Bot）`}
              onClick={() => onOpenBot(coordinatorBot.id)}
            >
              <Bot size={11} />
              <span>主控 · {coordinatorBot.name}</span>
            </button>
          )}
          <div data-tauri-drag-region="" style={{ flex: "1 1 0px", alignSelf: "stretch" }} />
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          {!isArchived && (
            <button
              type="button"
              className="ui-btn ui-btn-primary ui-btn-sm"
              onClick={() => void requestSubTabChange("sessions").then((ok) => ok && setPendingOpenComposer(true))}
            >
              <Plus size={14} /><span>新建阶段会话</span>
            </button>
          )}
          {!isArchived ? (
            <button
              type="button"
              className="ui-btn ui-btn-sm"
              onClick={() => {
                const alreadyArchive = subTab === "archive";
                void requestSubTabChange("archive").then((ok) => {
                  if (ok && (alreadyArchive || data.previewError) && !data.loadingPreview) void data.loadArchivePreview();
                });
              }}
            >
              <Archive size={13} /><span>归档</span>
            </button>
          ) : (
            <button
              type="button"
              className="ui-btn ui-btn-primary ui-btn-sm"
              disabled={data.reopening}
              onClick={() => void handleReopen(true)}
            >
              <ArchiveRestore size={13} /><span>{data.reopening ? "激活中..." : "重新打开"}</span>
            </button>
          )}
        </div>
      </header>

      {/* Sub-tabs bar */}
      <div style={{ padding: "0 16px", borderBottom: "1px solid var(--border-hairline)", background: "var(--bg-canvas)", flexShrink: 0 }}>
        <Tabs.Root value={subTab} onValueChange={(v) => void requestSubTabChange(v as WorkstreamSubTab)}>
          <Tabs.List style={{ display: "flex", gap: 4, overflowX: "auto" }}>
            {subTabs.map((item) => {
              const Icon = item.icon;
              const active = subTab === item.id;
              return (
                <Tabs.Trigger
                  key={item.id}
                  value={item.id}
                  style={{
                    border: "none", borderBottom: `2px solid ${active ? "var(--accent-primary)" : "transparent"}`,
                    background: "transparent", padding: "9px 12px 10px", display: "inline-flex", alignItems: "center",
                    gap: 6, fontSize: 13, fontWeight: active ? 600 : 500,
                    color: active ? "var(--accent-primary)" : "var(--text-secondary)",
                    cursor: "pointer", whiteSpace: "nowrap", flexShrink: 0,
                  }}
                >
                  <Icon size={14} />
                  <span>{item.label}</span>
                </Tabs.Trigger>
              );
            })}
          </Tabs.List>
        </Tabs.Root>
      </div>

      {/* Sub-tab Body */}
      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "18px 20px 28px" }}>
        {subTab === "brief" && (
          <div
            style={{
              maxWidth: 1120, margin: "0 auto", display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 340px), 1fr))",
              gap: 16, alignItems: "start",
            }}
          >
            <WorkstreamBriefTab
              key={ws.id}
              hubUrl={hubUrl}
              workstream={ws}
              bots={bots}
              theme={theme}
              forceResetSeq={data.briefForceResetSeq}
              onWorkstreamSaved={data.handleWorkstreamSaved}
              onBriefDirtyChange={handleBriefDirtyChange}
            />
            <WorkstreamDocsPanel
              key={ws.id}
              hubUrl={hubUrl}
              workstreamId={ws.id}
              docs={docs}
              isArchived={isArchived}
              theme={theme}
              onDocSaved={data.handleDocSaved}
              onDocDeleted={data.handleDocDeleted}
              onDocDirtyChange={handleDocDirtyChange}
            />
          </div>
        )}

        {subTab === "sessions" && (
          <WorkstreamSessionsTab
            key={ws.id}
            hubUrl={hubUrl}
            workstreamId={ws.id}
            coordinatorBotId={ws.coordinatorBotId}
            isArchived={isArchived}
            sessions={sessions}
            worktrees={worktrees}
            bots={bots}
            nodes={nodes}
            projects={projects}
            pendingOpenComposer={pendingOpenComposer}
            onConsumeOpenComposer={handleConsumeOpenComposer}
            pendingReuseIntent={pendingReuseIntent}
            onConsumeReuseIntent={handleConsumeReuseIntent}
            onOpenSession={onOpenSession}
            onRefresh={onRefresh}
          />
        )}

        {subTab === "worktrees" && (
          <WorkstreamWorktreesTab
            worktrees={worktrees}
            projects={projects}
            nodes={nodes}
            isArchived={isArchived}
            archivePreview={data.archivePreview}
            loadingPreview={data.loadingPreview}
            previewError={data.previewError}
            onRefreshHealth={handleRefreshPreview}
            onReuseWorktree={handleReuseWorktree}
            onOpenProject={onOpenProject}
            onOpenInspector={onOpenInspector}
          />
        )}

        {subTab === "archive" && (
          <WorkstreamArchiveTab
            key={ws.id}
            hubUrl={hubUrl}
            workstream={ws}
            worktrees={worktrees}
            nodes={nodes}
            theme={theme}
            archivePreview={data.archivePreview}
            loadingPreview={data.loadingPreview}
            previewError={data.previewError}
            selectedRemoveIds={data.cleanupSelection.selected}
            confirmedForceIds={data.cleanupSelection.confirmedForce}
            reopening={data.reopening}
            onToggleRemoveWorktree={data.handleToggleRemoveWorktree}
            onSelectAllSafeWorktrees={data.handleSelectAllSafeWorktrees}
            onRefreshPreview={handleRefreshPreview}
            onReopen={handleReopen}
            onArchived={data.handleArchived}
            onDeleted={onDeleted}
            onRefresh={onRefresh}
          />
        )}
      </div>
    </div>
  );
}
