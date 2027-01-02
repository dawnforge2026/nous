import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Tabs from "@radix-ui/react-tabs";
import {
  AlertTriangle, Archive, ArchiveRestore, ArrowLeft, Bot, FileText, GitBranch, Layers,
  MessageSquare, Plus, RefreshCw, ShieldAlert, Sparkles, Workflow,
} from "lucide-react";
import {
  WORKSTREAM_PHASE_LABELS,
  type BotSummary, type NodeSummary, type PendingApprovalRecord, type ProjectSummary,
  type WorkstreamPhase, type WorkstreamRecord, type WorkstreamSummary, type WorktreeRecord,
} from "../lib/api.js";
import { macDragRegionProps } from "../lib/platform.js";
import { foldRolloverChains } from "../lib/rollover-chains.js";
import {
  readSavedWorkstreamSubTab, resolveWorkstreamSubTabForSwitch, saveWorkstreamSubTab,
} from "../lib/ui-prefs.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import type { InspectorOpenContext } from "../components/ConversationStage.js";
import type { InspectorTab } from "../components/RightInspector.js";
import {
  collectWorkstreamPendingApprovals, selectBotForWorktreeReuse, WORKSTREAM_PHASE_ORDER,
  workstreamPhaseBadgeClass, type WorkstreamReuseWorktreeIntent, type WorkstreamSubTab,
} from "./workstream/helpers.js";
import { useWorkstreamData } from "./workstream/useWorkstreamData.js";
import { WorkstreamBriefTab } from "./workstream/WorkstreamBriefTab.js";
import { WorkstreamDocsPanel } from "./workstream/WorkstreamDocsPanel.js";
import { WorkstreamSessionsTab } from "./workstream/WorkstreamSessionsTab.js";
import { WorkstreamTraceTab } from "./workstream/WorkstreamTraceTab.js";
import { WorkstreamWorktreesTab } from "./workstream/WorkstreamWorktreesTab.js";
import { WorkstreamArchiveTab } from "./workstream/WorkstreamArchiveTab.js";
import { WorkstreamAnchorStrip } from "./workstream/WorkstreamAnchorStrip.js";
import { WorkflowRecipesPanel } from "../components/WorkflowRecipesPanel.js";

export type { WorkstreamSubTab } from "./workstream/helpers.js";
export { WorkstreamListView, type WorkstreamListViewProps } from "./workstream/WorkstreamListView.js";
export {
  WorkstreamBlueprintPicker, applyWorkstreamBlueprintSelection, buildCreateWorkstreamRequestBody,
  type CreateWorkstreamSubmissionInput, type WorkstreamBlueprintPickerProps, type WorkstreamDraftFormState,
} from "./workstream/WorkstreamBlueprintPicker.js";

export interface WorkstreamViewProps {
  hubUrl: string; workstreamId: string; workstreamSummary?: WorkstreamSummary | null;
  bots: BotSummary[]; nodes: NodeSummary[]; projects: ProjectSummary[]; theme: "light" | "dark";
  topBarLeftInset?: number; eventTick?: number; workstreamEventTick?: number;
  lastEventWorkstreamId?: string | null; reconnectTick?: number; isMacOverlay?: boolean;
  pendingApprovals?: PendingApprovalRecord[];
  onNavigateNeedsYou?: () => void; onBackToList?: () => void; onDirtyChange?: (dirty: boolean) => void;
  onOpenSession: (sessionId: string) => void; onOpenBot: (botId: string) => void;
  onOpenProject: (projectId: string) => void;
  onOpenInspector?: (tab: InspectorTab, ctx?: InspectorOpenContext) => void;
  onDeleted: () => void; onRefresh: () => void;
}

export function WorkstreamView({
  hubUrl, workstreamId, workstreamSummary, bots, nodes, projects, theme,
  topBarLeftInset = 0, eventTick, workstreamEventTick, lastEventWorkstreamId, reconnectTick,
  isMacOverlay = false, pendingApprovals, onNavigateNeedsYou, onBackToList, onDirtyChange,
  onOpenSession, onOpenBot, onOpenProject, onOpenInspector, onDeleted, onRefresh,
}: WorkstreamViewProps) {
  const confirm = useConfirm();
  const [subTab, setSubTab] = useState<WorkstreamSubTab>(() =>
    resolveWorkstreamSubTabForSwitch(readSavedWorkstreamSubTab(), workstreamSummary?.status),
  );
  const userExplicitlySelectedTabRef = useRef(false);
  const [pendingOpenComposer, setPendingOpenComposer] = useState(false);
  const [pendingReuseIntent, setPendingReuseIntent] = useState<WorkstreamReuseWorktreeIntent | null>(null);
  const [briefDirty, setBriefDirty] = useState(false);
  const [docDirty, setDocDirty] = useState(false);
  const [archiveDirty, setArchiveDirty] = useState(false);

  const reuseNonceRef = useRef(0);
  const confirmingRef = useRef(false);
  const briefDirtyRef = useRef(false);
  const docDirtyRef = useRef(false);
  const archiveDirtyRef = useRef(false);
  briefDirtyRef.current = briefDirty;
  docDirtyRef.current = docDirty;
  archiveDirtyRef.current = archiveDirty;
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  const workstreamStatusRef = useRef(workstreamSummary?.status);
  workstreamStatusRef.current = workstreamSummary?.status;

  useEffect(() => { onDirtyChangeRef.current?.(briefDirty || docDirty || archiveDirty); }, [briefDirty, docDirty, archiveDirty]);
  useEffect(() => () => { onDirtyChangeRef.current?.(false); }, []);

  const handleWorkstreamReset = useCallback(() => {
    briefDirtyRef.current = docDirtyRef.current = archiveDirtyRef.current = false;
    setBriefDirty(false); setDocDirty(false); setArchiveDirty(false);
    userExplicitlySelectedTabRef.current = false;
    setSubTab(resolveWorkstreamSubTabForSwitch(readSavedWorkstreamSubTab(), workstreamStatusRef.current));
    setPendingOpenComposer(false);
    setPendingReuseIntent(null);
  }, []);

  const data = useWorkstreamData({
    hubUrl, workstreamId, workstreamStatusFallback: workstreamSummary?.status, subTab,
    eventTick, workstreamEventTick, lastEventWorkstreamId, reconnectTick,
    confirm, onRefresh, onWorkstreamReset: handleWorkstreamReset,
  });

  const dragProps = macDragRegionProps(Boolean(isMacOverlay));
  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const projectById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);

  const ws: WorkstreamRecord | null = data.detail?.workstream ?? workstreamSummary ?? null;
  const isArchived = ws?.status === "archived";
  useEffect(() => {
    if (!ws || userExplicitlySelectedTabRef.current) return;
    if (subTab === "archive" && ws.status !== "archived") setSubTab("brief");
  }, [ws?.id, ws?.status, subTab]);
  const currentPhase: WorkstreamPhase = ws?.phase ?? "in_progress";
  const coordinatorBot = ws?.coordinatorBotId ? botById.get(ws.coordinatorBotId) ?? null : null;
  const docs = data.detail?.docs ?? [];
  const sessions = data.detail?.sessions ?? [];
  const worktrees = data.detail?.worktrees ?? [];

  const logicalSessionCount = useMemo(() => foldRolloverChains(sessions).length, [sessions]);
  const workstreamPendingApprovals = useMemo(
    () => collectWorkstreamPendingApprovals(sessions, pendingApprovals),
    [sessions, pendingApprovals],
  );

  const handleBriefDirtyChange = useCallback((dirty: boolean) => { briefDirtyRef.current = dirty; setBriefDirty(dirty); }, []);
  const handleDocDirtyChange = useCallback((dirty: boolean) => { docDirtyRef.current = dirty; setDocDirty(dirty); }, []);
  const handleArchiveDirtyChange = useCallback((dirty: boolean) => { archiveDirtyRef.current = dirty; setArchiveDirty(dirty); }, []);
  const handleConsumeOpenComposer = useCallback(() => setPendingOpenComposer(false), []);
  const handleConsumeReuseIntent = useCallback(() => setPendingReuseIntent(null), []);
  const handleRefreshPreview = useCallback(() => void data.loadArchivePreview(), [data.loadArchivePreview]);
  const handleReopen = useCallback(
    (restoreSessions: boolean) => data.handleReopenWorkstream(ws, restoreSessions),
    [data.handleReopenWorkstream, ws],
  );

  // Re-entrancy guarded tab transition preventing Radix Tabs triple-popup loop (PR-A-P0-2)
  const handleTabChange = useCallback(
    async (nextTab: WorkstreamSubTab): Promise<boolean> => {
      if (nextTab === subTab) return true;
      if (confirmingRef.current) return false;
      const leavingBrief = subTab === "brief" && (docDirtyRef.current || briefDirtyRef.current);
      const leavingArchive = subTab === "archive" && archiveDirtyRef.current;
      if (leavingBrief || leavingArchive) {
        const title = leavingArchive
          ? "当前结项归档有未保存的摘要或提案"
          : docDirtyRef.current && briefDirtyRef.current
            ? "当前共享背景与按需文档有未保存修改"
            : docDirtyRef.current ? "当前按需文档有未保存修改" : "当前需求共享背景有未保存修改";
        confirmingRef.current = true;
        try {
          const ok = await confirm({
            title,
            description: leavingArchive
              ? "切换标签页将放弃已编辑或生成的结项摘要与未提交的知识提案，确认离开当前标签页吗？"
              : "切换标签页将放弃未保存的编辑内容，确认离开当前标签页吗？",
            confirmLabel: "放弃修改并切换",
            cancelLabel: "留在当前页",
            variant: "danger",
          });
          if (!ok) return false;
          if (leavingBrief) { briefDirtyRef.current = docDirtyRef.current = false; setBriefDirty(false); setDocDirty(false); }
          if (leavingArchive) { archiveDirtyRef.current = false; setArchiveDirty(false); }
        } finally {
          confirmingRef.current = false;
        }
      }
      userExplicitlySelectedTabRef.current = true;
      setSubTab(nextTab);
      saveWorkstreamSubTab(nextTab);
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
      const botId = selectBotForWorktreeReuse({ worktree: wt, matchedProject: matchedProj, bots, coordinatorBotId: ws?.coordinatorBotId ?? null });
      setPendingReuseIntent({ nonce: ++reuseNonceRef.current, worktree: wt, projectId: matchedProj?.id ?? "", botId });
      userExplicitlySelectedTabRef.current = true;
      setSubTab("sessions");
      saveWorkstreamSubTab("sessions");
    },
    [projectById, projects, bots, ws?.coordinatorBotId],
  );

  const handleJumpPendingApprovals = useCallback(() => {
    if (onNavigateNeedsYou) onNavigateNeedsYou();
    else if (workstreamPendingApprovals[0]) onOpenSession(workstreamPendingApprovals[0].sessionId);
  }, [onNavigateNeedsYou, workstreamPendingApprovals, onOpenSession]);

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
      <div style={{ height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 10, color: "var(--text-muted)", padding: 24 }}>
        <AlertTriangle size={24} color="var(--status-danger)" />
        <div style={{ fontSize: 14, color: "var(--text-primary)", fontWeight: 600 }}>无法加载需求详情</div>
        <div style={{ fontSize: 12.5 }}>{data.detailError}</div>
        <button type="button" className="ui-btn ui-btn-sm" onClick={() => void data.loadDetail({ preserveBriefDraft: false })}>
          <RefreshCw size={13} /> 重试
        </button>
      </div>
    );
  }

  if (!ws) return null;

  const subTabs = [
    { id: "brief", label: `背景与文档 (${docs.length})`, icon: FileText },
    { id: "sessions", label: `阶段会话 (${logicalSessionCount})`, icon: MessageSquare },
    { id: "recipes", label: "自动化配方 (Recipes)", icon: Workflow },
    { id: "trace", label: "协作与成本", icon: Sparkles },
    { id: "worktrees", label: `跨仓 Worktrees (${worktrees.length})`, icon: GitBranch },
    { id: "archive", label: isArchived ? "归档快照与恢复" : "结项归档", icon: Archive },
  ] as const;

  const renderMetaBadges = (secondaryClass: string) => (
    <>
      <span className={`ui-badge ${isArchived ? "" : "ui-badge-ok"} ${secondaryClass}`} style={{ flexShrink: 0 }}>
        {isArchived ? "已归档" : "进行中"}
      </span>
      {!isArchived ? (
        <select aria-label="需求推进阶段" className={`ui-select ${secondaryClass}`} value={currentPhase} disabled={data.updatingPhase} onChange={(e) => void data.handleUpdatePhase(e.target.value as WorkstreamPhase)} style={{ width: "auto", height: 24, padding: "0 24px 0 8px", fontSize: 11.5, fontWeight: 550, borderRadius: 999, flexShrink: 0 }}>
          {WORKSTREAM_PHASE_ORDER.map((phaseKey) => (
            <option key={phaseKey} value={phaseKey}>{WORKSTREAM_PHASE_LABELS[phaseKey]}</option>
          ))}
        </select>
      ) : (
        <span className={`ui-badge ${workstreamPhaseBadgeClass(currentPhase)} ${secondaryClass}`} style={{ flexShrink: 0 }}>
          {WORKSTREAM_PHASE_LABELS[currentPhase]}
        </span>
      )}
      {coordinatorBot && (
        <button type="button" className={`ui-badge ui-badge-accent ${secondaryClass}`} style={{ border: "none", cursor: "pointer", flexShrink: 0 }} title={`负责人 Bot：${coordinatorBot.name}（点击查看 Bot）`} onClick={() => onOpenBot(coordinatorBot.id)}>
          <Bot size={11} /><span>负责人 · {coordinatorBot.name}</span>
        </button>
      )}
      {workstreamPendingApprovals.length > 0 && (
        <button type="button" className={`ui-badge ui-badge-warn ${secondaryClass}`} style={{ border: "none", cursor: "pointer", flexShrink: 0, fontVariantNumeric: "tabular-nums" }} onClick={handleJumpPendingApprovals} title="本需求存在待你处理的 L2 高危审批，点击跳转">
          <ShieldAlert size={11} /><span>待你审批 ({workstreamPendingApprovals.length})</span>
        </button>
      )}
    </>
  );

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", minWidth: 0 }}>
      {/* Unified 48px .nous-topbar with macOS-only drag region (PR-A-P0-6 / FE-P1-3) */}
      <header className="nous-topbar" {...dragProps} style={{ padding: `0 16px 0 ${Math.max(16, topBarLeftInset)}px`, background: "var(--bg-canvas)" }}>
        <div {...dragProps} className="nous-topbar-title-block">
          {onBackToList && (
            <button type="button" className="ui-btn ui-btn-ghost ui-btn-xs" onClick={onBackToList} style={{ flexShrink: 0, gap: 4 }} title="返回需求总览与归档库" aria-label="返回需求列表">
              <ArrowLeft size={13} /><span className="nous-topbar-btn-label">需求列表</span>
            </button>
          )}
          <Layers size={16} color={isArchived ? "var(--text-muted)" : "var(--accent-primary)"} style={{ flexShrink: 0 }} />
          <h1 {...dragProps} className="nous-topbar-title" title={ws.title} style={{ fontSize: 14.5, fontWeight: 650 }}>
            {ws.title}
          </h1>
          {renderMetaBadges("nous-topbar-secondary-badge")}
          <div {...dragProps} className="nous-topbar-drag-spacer" />
        </div>

        <div className="nous-topbar-actions">
          {!isArchived && (
            <button type="button" className="ui-btn ui-btn-primary ui-btn-sm" title="新建阶段会话" aria-label="新建阶段会话" onClick={() => void handleTabChange("sessions").then((ok) => ok && setPendingOpenComposer(true))}>
              <Plus size={14} /><span className="nous-topbar-btn-label">新建阶段会话</span>
            </button>
          )}
          {!isArchived ? (
            <button
              type="button"
              className="ui-btn ui-btn-sm"
              title="结项归档"
              aria-label="结项归档"
              onClick={() => {
                const alreadyArchive = subTab === "archive";
                void handleTabChange("archive").then((ok) => {
                  if (ok && (alreadyArchive || data.previewError) && !data.loadingPreview) void data.loadArchivePreview();
                });
              }}
            >
              <Archive size={13} /><span className="nous-topbar-btn-label">归档</span>
            </button>
          ) : (
            <button type="button" className="ui-btn ui-btn-primary ui-btn-sm" disabled={data.reopening} title="重新打开" aria-label="重新打开" onClick={() => void handleReopen(true)}>
              <ArchiveRestore size={13} /><span className="nous-topbar-btn-label">{data.reopening ? "激活中..." : "重新打开"}</span>
            </button>
          )}
        </div>
      </header>

      {/* Mobile-only compact meta strip (<= 640px) */}
      <div className="nous-mobile-meta-strip">{renderMetaBadges("")}</div>

      {/* Persistent compact Anchor Strip beneath topbar (above 6 Radix sub-tabs) */}
      <WorkstreamAnchorStrip workstream={ws} sessionCount={logicalSessionCount} docCount={docs.length} worktreeCount={worktrees.length} />

      {/* Sub-tabs bar: manual activation prevents Radix triple-popup; scrollable on mobile (PR-A-P0-2 / PR-C-2) */}
      <div className="nous-scroll-tabs-wrap" style={{ padding: "0 16px", borderBottom: "1px solid var(--border-hairline)", background: "var(--bg-canvas)", flexShrink: 0 }}>
        <Tabs.Root value={subTab} activationMode="manual" onValueChange={(v) => void handleTabChange(v as WorkstreamSubTab)}>
          <Tabs.List className="nous-scroll-tabs">
            {subTabs.map((item) => {
              const Icon = item.icon;
              const active = subTab === item.id;
              return (
                <Tabs.Trigger
                  key={item.id}
                  value={item.id}
                  className="nous-touch-target"
                  style={{
                    border: "none", borderBottom: `2px solid ${active ? "var(--accent-primary)" : "transparent"}`,
                    background: "transparent", padding: "9px 12px 10px", display: "inline-flex", alignItems: "center",
                    gap: 6, fontSize: 13, fontWeight: active ? 600 : 500,
                    color: active ? "var(--accent-primary)" : "var(--text-secondary)",
                    cursor: "pointer", whiteSpace: "nowrap", flexShrink: 0,
                  }}
                >
                  <Icon size={14} /><span>{item.label}</span>
                </Tabs.Trigger>
              );
            })}
          </Tabs.List>
        </Tabs.Root>
      </div>

      {/* Sub-tab Body */}
      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "18px 20px 28px" }}>
        {subTab === "brief" && (
          <div style={{ maxWidth: 1120, margin: "0 auto", display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 340px), 1fr))", gap: 16, alignItems: "start" }}>
            <WorkstreamBriefTab
              key={ws.id} hubUrl={hubUrl} workstream={ws} bots={bots} theme={theme}
              forceResetSeq={data.briefForceResetSeq} onWorkstreamSaved={data.handleWorkstreamSaved} onBriefDirtyChange={handleBriefDirtyChange}
            />
            <WorkstreamDocsPanel
              key={ws.id} hubUrl={hubUrl} workstreamId={ws.id} docs={docs} bots={bots} isArchived={isArchived} theme={theme}
              onDocSaved={data.handleDocSaved} onDocDeleted={data.handleDocDeleted} onDocDirtyChange={handleDocDirtyChange}
            />
          </div>
        )}

        {subTab === "sessions" && (
          <WorkstreamSessionsTab
            key={ws.id} hubUrl={hubUrl} workstreamId={ws.id} coordinatorBotId={ws.coordinatorBotId} isArchived={isArchived}
            sessions={sessions} worktrees={worktrees} bots={bots} nodes={nodes} projects={projects}
            pendingApprovals={pendingApprovals} onNavigateNeedsYou={onNavigateNeedsYou}
            pendingOpenComposer={pendingOpenComposer} onConsumeOpenComposer={handleConsumeOpenComposer}
            pendingReuseIntent={pendingReuseIntent} onConsumeReuseIntent={handleConsumeReuseIntent}
            onOpenSession={onOpenSession} onRefresh={onRefresh}
          />
        )}

        {subTab === "recipes" && (
          <WorkflowRecipesPanel key={ws.id} hubUrl={hubUrl} workstreamId={ws.id} bots={bots} eventTick={eventTick} workstreamEventTick={workstreamEventTick} onOpenSession={onOpenSession} onRefreshWorkstreams={onRefresh} />
        )}
        {subTab === "trace" && (
          <div style={{ maxWidth: 1200, margin: "0 auto" }}>
            <WorkstreamTraceTab key={ws.id} hubUrl={hubUrl} workstreamId={ws.id} eventTick={eventTick} workstreamEventTick={workstreamEventTick} lastEventWorkstreamId={lastEventWorkstreamId} reconnectTick={reconnectTick} onOpenSession={onOpenSession} />
          </div>
        )}
        {subTab === "worktrees" && (
          <WorkstreamWorktreesTab
            worktrees={worktrees} projects={projects} nodes={nodes} isArchived={isArchived}
            archivePreview={data.archivePreview} loadingPreview={data.loadingPreview} previewError={data.previewError}
            onRefreshHealth={handleRefreshPreview} onReuseWorktree={handleReuseWorktree}
            onOpenProject={onOpenProject} onOpenInspector={onOpenInspector}
          />
        )}
        {subTab === "archive" && (
          <WorkstreamArchiveTab
            key={ws.id} hubUrl={hubUrl} workstream={ws} worktrees={worktrees} nodes={nodes} theme={theme}
            docCount={docs.length} sessions={sessions}
            archivePreview={data.archivePreview} loadingPreview={data.loadingPreview} previewError={data.previewError}
            selectedRemoveIds={data.cleanupSelection.selected} confirmedForceIds={data.cleanupSelection.confirmedForce}
            reopening={data.reopening} onToggleRemoveWorktree={data.handleToggleRemoveWorktree}
            onSelectAllSafeWorktrees={data.handleSelectAllSafeWorktrees} onRefreshPreview={handleRefreshPreview}
            onReopen={handleReopen} onArchived={data.handleArchived} onDeleted={onDeleted} onRefresh={onRefresh}
            onArchiveDirtyChange={handleArchiveDirtyChange}
          />
        )}
      </div>
    </div>
  );
}
