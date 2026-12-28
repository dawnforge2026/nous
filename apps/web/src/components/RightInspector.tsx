import { memo, Suspense, useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle, Clock, FolderOpen, GitCompare, Globe, Info,
  Maximize2, MessagesSquare, Minimize2, Package, RefreshCw, Sparkles, X,
} from "lucide-react";
import "../styles/views-v2.css";
import "../styles/split-view-v2.css";
import { useResolvedLinkContext } from "../lib/link-policy.js";
import { macDragRegionProps } from "../lib/platform.js";
import { getInspectorPaneState, patchInspectorPaneState } from "../lib/ui-prefs.js";
import { ErrorBoundary } from "./ErrorBoundary.js";
import { decodeWebPreviewDispatch } from "./MarkdownRenderer.js";
import {
  extractDelegatedChildIdsFromEvents,
  normalizeRepoRelPath,
  resolveTraceAbortRecovery,
  type InspectorDiffMode,
  type InspectorTab,
  type RightInspectorProps,
  type TraceAbortRecoveryInput,
  type TraceAbortRecoveryResult,
} from "./inspector/helpers.js";
import { useSessionDeliverables } from "./inspector/deliverables-extractor.js";
import { InspectorInfoPane } from "./inspector/InspectorInfoPane.js";
import { InspectorSchedulePane } from "./inspector/InspectorSchedulePane.js";
import { InspectorWebPreviewPane } from "./inspector/InspectorWebPreviewPane.js";
import {
  InspectorLazySkeleton,
  InspectorSplitPanePill,
  LazyInspectorCollaborationPanel,
  LazyInspectorDeliverablesPane,
  LazyInspectorDiffPane,
  LazyInspectorFilesPane,
  LazyInspectorSidechatPane,
} from "./inspector/lazy-panes.js";
import { useSidechatTabSummary } from "./inspector/sidechat-helpers.js";
import { useInspectorCollaboration } from "./inspector/useInspectorCollaboration.js";

export {
  extractDelegatedChildIdsFromEvents,
  normalizeRepoRelPath,
  resolveTraceAbortRecovery,
  type InspectorDiffMode,
  type InspectorTab,
  type RightInspectorProps,
  type TraceAbortRecoveryInput,
  type TraceAbortRecoveryResult,
};

type PrimaryInspectorTab = "sidechat" | "deliverables" | "diff" | "child" | "preview" | "schedule";
type PreviewSubTab = "files" | "web";

function normalizeInspectorTab(tab: InspectorTab): Exclude<InspectorTab, "terminal"> {
  return tab === "terminal" ? "info" : tab;
}

function RightInspectorInner({
  hubUrl,
  theme,
  tab,
  onChangeTab,
  maximized,
  onToggleMaximize,
  onClose,
  session,
  bot,
  node,
  project = null,
  splitPaneIndicator = null,
  nodes,
  bots: _bots,
  workstreams = [],
  childSessions,
  activeChildSessionId,
  onSelectChildSession,
  onPromoteChildToMain,
  onOpenWorkstream,
  onPromoteToWorkstream,
  initialDiffRange,
  initialWorktreePath = null,
  initialDiffMode,
  eventTick = 0,
  cronEventTick = 0,
  sessionCheckpointTick = 0,
  topBarLeftInset = 0,
  isMacOverlay = false,
  rolloverChainSessionIds,
  allSessions,
  initialFilePath = null,
  onClearInitialFilePath,
  initialWebUrl = null,
  onClearInitialWebUrl,
  initialTerminalName: _initialTerminalName = null,
  onClearInitialTerminalName: _onClearInitialTerminalName,
  liveStepUsageBySession,
  initialFocusBotId = null,
  onClearInitialFocusBotId,
  lastEventSessionId,
  onOpenFile,
  onSendReviewComments,
  onEditBotKnowledge,
  onRefresh,
}: RightInspectorProps) {
  const normalizedPropTab = normalizeInspectorTab(tab);
  const [tabSync, setTabSync] = useState<{
    propTab: Exclude<InspectorTab, "terminal">;
    localTab: Exclude<InspectorTab, "terminal">;
  }>({
    propTab: normalizedPropTab,
    localTab: normalizedPropTab,
  });
  if (tabSync.propTab !== normalizedPropTab) {
    setTabSync({ propTab: normalizedPropTab, localTab: normalizedPropTab });
  }
  const activeTab: Exclude<InspectorTab, "terminal"> =
    tabSync.propTab === normalizedPropTab ? tabSync.localTab : normalizedPropTab;
  const savedPaneState = getInspectorPaneState(session?.id);
  const [lastPreviewSubTab, setLastPreviewSubTab] = useState<PreviewSubTab>(() =>
    normalizedPropTab === "web" ? "web" : (savedPaneState?.lastPreviewSubTab ?? "files"),
  );

  const handleSelectTab = useCallback(
    (nextTab: InspectorTab) => {
      const safeTab = normalizeInspectorTab(nextTab);
      if (safeTab === "files" || safeTab === "web") setLastPreviewSubTab(safeTab);
      setTabSync({ propTab: normalizedPropTab, localTab: safeTab });
      onChangeTab(safeTab);
    },
    [normalizedPropTab, onChangeTab],
  );

  const [pendingOpenFilePath, setPendingOpenFilePath] = useState<string | null>(null);
  const [pendingWebPreviewUrl, setPendingWebPreviewUrl] = useState<string | null>(null);
  const lastConsumedInitialFilePathRef = useRef<string | null>(null);
  const lastConsumedInitialWebUrlRef = useRef<string | null>(null);
  const incomingWebDispatch = decodeWebPreviewDispatch(initialFilePath);
  const effectiveActiveTab: InspectorTab = incomingWebDispatch ? "web" : activeTab;

  const [visitedDiff, setVisitedDiff] = useState(() => effectiveActiveTab === "diff" || Boolean(savedPaneState?.visitedDiff));
  const [visitedFiles, setVisitedFiles] = useState(() => effectiveActiveTab === "files" || Boolean(savedPaneState?.visitedFiles));
  const [visitedSidechat, setVisitedSidechat] = useState(() => effectiveActiveTab === "sidechat" || Boolean(savedPaneState?.visitedSidechat));
  const [visitedDeliverables, setVisitedDeliverables] = useState(() => effectiveActiveTab === "deliverables" || Boolean(savedPaneState?.visitedDeliverables));
  const sidechatMeta = useSidechatTabSummary(session?.id);
  const deliverablesCount = useSessionDeliverables(session?.id, hubUrl).length;

  useEffect(() => {
    if (effectiveActiveTab === "diff") setVisitedDiff(true);
    if (effectiveActiveTab === "sidechat") setVisitedSidechat(true);
    if (effectiveActiveTab === "deliverables") setVisitedDeliverables(true);
    if (effectiveActiveTab === "files" || effectiveActiveTab === "web") {
      setLastPreviewSubTab(effectiveActiveTab);
      if (effectiveActiveTab === "files") setVisitedFiles(true);
    }
  }, [effectiveActiveTab]);

  useEffect(() => {
    patchInspectorPaneState(session?.id, { lastPreviewSubTab, visitedDiff, visitedFiles, visitedSidechat, visitedDeliverables });
  }, [session?.id, lastPreviewSubTab, visitedDiff, visitedFiles, visitedSidechat, visitedDeliverables]);

  useEffect(() => {
    const raw = initialFilePath?.trim() ?? "";
    if (!raw) {
      lastConsumedInitialFilePathRef.current = null;
      return;
    }
    if (raw === lastConsumedInitialFilePathRef.current) return;
    lastConsumedInitialFilePathRef.current = raw;
    const webUrl = decodeWebPreviewDispatch(raw);
    if (webUrl) {
      setPendingWebPreviewUrl(webUrl);
      handleSelectTab("web");
    } else {
      setPendingOpenFilePath(raw);
      handleSelectTab("files");
    }
    onClearInitialFilePath?.();
  }, [initialFilePath, handleSelectTab, onClearInitialFilePath]);

  useEffect(() => {
    const raw = initialWebUrl?.trim() ?? "";
    if (!raw) {
      lastConsumedInitialWebUrlRef.current = null;
      return;
    }
    if (raw === lastConsumedInitialWebUrlRef.current) return;
    lastConsumedInitialWebUrlRef.current = raw;
    setPendingWebPreviewUrl(raw);
    handleSelectTab("web");
    onClearInitialWebUrl?.();
  }, [initialWebUrl, handleSelectTab, onClearInitialWebUrl]);

  const handleOpenWebPreview = useCallback(
    (url: string) => {
      setPendingWebPreviewUrl(url);
      handleSelectTab("web");
    },
    [handleSelectTab],
  );

  const handleOpenFileFromMarkdown = useCallback(
    (filePath: string) => {
      const webUrl = decodeWebPreviewDispatch(filePath);
      if (webUrl) {
        handleOpenWebPreview(webUrl);
        return;
      }
      const trimmed = filePath.trim();
      if (!trimmed) return;
      setPendingOpenFilePath(trimmed);
      handleSelectTab("files");
      onOpenFile?.(trimmed);
    },
    [handleOpenWebPreview, handleSelectTab, onOpenFile],
  );

  const effectiveWorktreePath = initialWorktreePath || session?.worktreePath || project?.repoPath || null;
  const effectiveNodeId = initialWorktreePath
    ? (node?.id ?? project?.nodeId ?? session?.nodeId ?? null)
    : session?.worktreePath
      ? (session.nodeId ?? node?.id ?? project?.nodeId ?? null)
      : project?.repoPath
        ? (project.nodeId ?? node?.id ?? session?.nodeId ?? null)
        : (node?.id ?? session?.nodeId ?? project?.nodeId ?? null);
  const effectiveBaseRef = project?.defaultBranch || "HEAD";
  const resolvedNodeId = effectiveNodeId ?? bot?.defaultNodeId ?? nodes[0]?.id ?? null;
  const resolvedNode =
    node ?? (resolvedNodeId ? (nodes.find((n) => n.id === resolvedNodeId) ?? null) : null);
  const inspectorLinkContext = useResolvedLinkContext(hubUrl, resolvedNode, resolvedNodeId);
  const resolvedIsLocalNode = inspectorLinkContext.isLocalNode;
  const dragRegionProps = macDragRegionProps(Boolean(isMacOverlay));

  const collab = useInspectorCollaboration({
    hubUrl, activeTab, session, childSessions, activeChildSessionId, onSelectChildSession,
    eventTick, rolloverChainSessionIds, allSessions, liveStepUsageBySession,
    initialFocusBotId, onClearInitialFocusBotId, lastEventSessionId,
  });
  const collabNodeId = collab.selectedTraceSession?.nodeId ?? resolvedNodeId;
  const collabNode =
    (collabNodeId ? nodes.find((n) => n.id === collabNodeId) : null) ?? resolvedNode;
  const collabLinkContext = useResolvedLinkContext(hubUrl, collabNode, collabNodeId);

  const isPreviewActive = effectiveActiveTab === "files" || effectiveActiveTab === "web";
  const pendingWakeupsCount = session?.pendingWakeupsCount ?? 0;
  const compactCollabCount = collab.liveTrace
    ? collab.liveTrace.summary.sessionCount + (collab.externalDelegations?.length ?? 0)
    : typeof collab.childTabBadge === "number"
      ? collab.childTabBadge
      : 0;

  const primaryTabs: Array<{
    id: PrimaryInspectorTab; label: string; icon: typeof GitCompare;
    active: boolean; badgeCount?: number; hasDot?: boolean; onClick: () => void;
  }> = [
    { id: "sidechat", label: "旁聊", icon: MessagesSquare, active: effectiveActiveTab === "sidechat", badgeCount: sidechatMeta.openCount > 0 ? sidechatMeta.openCount : undefined, hasDot: sidechatMeta.streamingCount > 0, onClick: () => handleSelectTab("sidechat") },
    { id: "deliverables", label: "产物", icon: Package, active: effectiveActiveTab === "deliverables", badgeCount: deliverablesCount > 0 ? deliverablesCount : undefined, onClick: () => handleSelectTab("deliverables") },
    { id: "diff", label: "变更", icon: GitCompare, active: effectiveActiveTab === "diff", onClick: () => handleSelectTab("diff") },
    { id: "child", label: "协作", icon: Sparkles, active: effectiveActiveTab === "child", badgeCount: compactCollabCount > 0 ? compactCollabCount : undefined, onClick: () => handleSelectTab("child") },
    { id: "preview", label: "预览", icon: effectiveActiveTab === "web" ? Globe : FolderOpen, active: isPreviewActive, onClick: () => handleSelectTab(lastPreviewSubTab) },
    { id: "schedule", label: "定时", icon: Clock, active: effectiveActiveTab === "schedule", badgeCount: pendingWakeupsCount > 0 ? pendingWakeupsCount : undefined, hasDot: pendingWakeupsCount > 0, onClick: () => handleSelectTab("schedule") },
  ];

  return (
    <aside className="v2-inspector-shell">
      <div
        className="nous-topbar v2-inspector-header v2-inspector-header-fit"
        {...dragRegionProps}
        style={{ paddingLeft: Math.max(6, topBarLeftInset) }}
      >
        <div
          role="tablist"
          aria-label="右侧检视器标签页"
          data-testid="inspector-tablist"
          className="v2-inspector-tablist v2-inspector-tablist-fit"
        >
          {primaryTabs.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                data-testid={`inspector-tab-${item.id}`}
                aria-selected={item.active}
                data-active={item.active ? "true" : "false"}
                className="v2-inspector-tab v2-inspector-tab-fit"
                onClick={(e) => {
                  if (e.detail > 0) e.currentTarget.blur();
                  item.onClick();
                }}
              >
                <Icon size={12} style={{ flexShrink: 0 }} />
                <span className="v2-inspector-tab-label">{item.label}</span>
                {item.badgeCount !== undefined ? (
                  <span className="v2-inspector-tab-badge">{item.badgeCount}</span>
                ) : item.hasDot ? (
                  <span className="v2-inspector-tab-dot" aria-hidden="true" />
                ) : null}
              </button>
            );
          })}
        </div>

        <div className="v2-inspector-actions v2-inspector-actions-fit">
          <button
            type="button"
            data-testid="inspector-info-toggle"
            className={`ui-btn ui-btn-ghost ui-btn-xs ${effectiveActiveTab === "info" ? "ui-btn-primary" : ""}`}
            aria-pressed={effectiveActiveTab === "info"}
            onClick={() => handleSelectTab(effectiveActiveTab === "info" ? "diff" : "info")}
            title="会话上下文速览"
            aria-label="会话上下文速览"
          >
            <Info size={13} />
          </button>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            onClick={onToggleMaximize}
            title={maximized ? "还原右侧抽屉宽度" : "全屏展开"}
          >
            {maximized ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </button>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            onClick={onClose}
            aria-label="收起右侧抽屉"
            title="收起右侧抽屉"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {splitPaneIndicator && <InspectorSplitPanePill {...splitPaneIndicator} />}

      <div className="v2-inspector-body">
        {(visitedSidechat || activeTab === "sidechat") && (
          <Suspense fallback={<InspectorLazySkeleton />}>
            <LazyInspectorSidechatPane
              active={activeTab === "sidechat"} hubUrl={hubUrl} theme={theme} session={session}
              bot={bot} node={resolvedNode} bots={_bots} linkContext={inspectorLinkContext}
              onOpenFile={handleOpenFileFromMarkdown} onOpenWebPreview={handleOpenWebPreview} onRefresh={onRefresh}
            />
          </Suspense>
        )}

        {(visitedDeliverables || activeTab === "deliverables") && (
          <Suspense fallback={<InspectorLazySkeleton />}>
            <LazyInspectorDeliverablesPane
              active={activeTab === "deliverables"} hubUrl={hubUrl} theme={theme} session={session}
              workstreams={workstreams} onOpenFile={handleOpenFileFromMarkdown} onRefresh={onRefresh}
            />
          </Suspense>
        )}

        {(visitedDiff || activeTab === "diff") && (
          <Suspense fallback={<InspectorLazySkeleton />}>
            <LazyInspectorDiffPane
              active={activeTab === "diff"} hubUrl={hubUrl} theme={theme} session={session}
              effectiveNodeId={effectiveNodeId} effectiveWorktreePath={effectiveWorktreePath}
              effectiveBaseRef={effectiveBaseRef} initialDiffRange={initialDiffRange}
              initialWorktreePath={initialWorktreePath} initialDiffMode={initialDiffMode}
              sessionCheckpointTick={sessionCheckpointTick}
              onSendReviewComments={onSendReviewComments} onRefresh={onRefresh}
            />
          </Suspense>
        )}

        {activeTab === "child" && (
          <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
            {!session ? (
              <div style={{ padding: 20, fontSize: 13, color: "var(--text-muted)", lineHeight: 1.65 }}>
                请先打开一个会话，以查看该任务树的跨机委派拓扑与 Token 成本流向。
              </div>
            ) : collab.traceLoading && !collab.liveTrace ? (
              <InspectorLazySkeleton />
            ) : collab.traceError && !collab.liveTrace ? (
              <div style={{ padding: 20, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 10, color: "var(--text-muted)", textAlign: "center" }}>
                <AlertTriangle size={20} color="var(--status-danger)" />
                <div style={{ fontSize: 13, color: "var(--text-primary)", fontWeight: 600 }}>加载任务协作拓扑失败</div>
                <div style={{ fontSize: 12 }}>{collab.traceError}</div>
                <button type="button" className="ui-btn ui-btn-xs" onClick={collab.refreshTrace}>
                  <RefreshCw size={12} />
                  <span>重试</span>
                </button>
              </div>
            ) : collab.liveTrace ? (
              <Suspense fallback={<InspectorLazySkeleton />}>
                <LazyInspectorCollaborationPanel
                  hubUrl={hubUrl}
                  trace={collab.liveTrace} maximized={maximized} theme={theme} activeSessionId={session.id}
                  metric={collab.traceMetric} onChangeMetric={collab.setTraceMetric}
                  selectedBot={collab.selectedTraceBot} selectedBotIndex={collab.selectedTraceBotIndex}
                  selectedSession={collab.selectedTraceSession} onSelectBot={collab.handleSelectTraceBot}
                  onSelectSession={collab.handleSelectTraceSession} onOpenSessionInMain={onPromoteChildToMain}
                  onRefreshTrace={collab.refreshTrace} traceRefreshing={collab.traceRefreshing}
                  delegationBatches={collab.delegationBatches} busyBatchId={collab.busyBatchId}
                  onFlushDelegationBatch={collab.handleFlushDelegationBatch}
                  onCancelDelegationBatch={collab.handleCancelDelegationBatch}
                  childTurns={collab.childTurns} childLoading={collab.childLoading}
                  onRefreshChildEvents={collab.refreshChildEvents} onOpenFile={handleOpenFileFromMarkdown}
                  onOpenWebPreview={handleOpenWebPreview} linkContext={collabLinkContext}
                />
              </Suspense>
            ) : (
              <div style={{ padding: 20, fontSize: 13, color: "var(--text-muted)", lineHeight: 1.65 }}>
                当前会话暂无可展示的任务协作记录。
              </div>
            )}
          </div>
        )}

        <InspectorSchedulePane
          active={activeTab === "schedule"}
          hubUrl={hubUrl}
          session={session}
          cronEventTick={cronEventTick}
          onRefresh={onRefresh}
        />

        {isPreviewActive && (
          <div className="v2-inspector-preview-bar" data-testid="inspector-preview-subbar">
            <div className="nous-segmented" role="tablist" aria-label="预览模式切换">
              <button
                type="button"
                role="tab"
                data-testid="inspector-preview-sub-files"
                aria-selected={effectiveActiveTab === "files"}
                className="nous-segmented-item"
                data-active={effectiveActiveTab === "files" ? "true" : "false"}
                onClick={() => handleSelectTab("files")}
              >
                <FolderOpen size={12} />
                <span>文件</span>
              </button>
              <button
                type="button"
                role="tab"
                data-testid="inspector-preview-sub-web"
                aria-selected={effectiveActiveTab === "web"}
                className="nous-segmented-item"
                data-active={effectiveActiveTab === "web" ? "true" : "false"}
                onClick={() => handleSelectTab("web")}
              >
                <Globe size={12} />
                <span>网页</span>
              </button>
            </div>
            <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
              {effectiveActiveTab === "files" ? "工作区文件浏览" : "网页预览"}
            </span>
          </div>
        )}

        {(visitedFiles || effectiveActiveTab === "files") && (
          <Suspense fallback={<InspectorLazySkeleton />}>
            <LazyInspectorFilesPane
              hubUrl={hubUrl} theme={theme} sessionId={session?.id ?? null} nodeId={resolvedNodeId}
              node={resolvedNode} isLocalNode={resolvedIsLocalNode} cwd={effectiveWorktreePath}
              maximized={maximized} onToggleMaximize={onToggleMaximize} active={effectiveActiveTab === "files"}
              requestedFilePath={pendingOpenFilePath} onConsumedRequestedFilePath={() => setPendingOpenFilePath(null)}
              onOpenFile={handleOpenFileFromMarkdown} onOpenWebPreview={handleOpenWebPreview}
            />
          </Suspense>
        )}

        <InspectorWebPreviewPane
          active={effectiveActiveTab === "web"} sessionId={session?.id ?? null}
          requestedUrl={pendingWebPreviewUrl} onConsumedRequestedUrl={() => setPendingWebPreviewUrl(null)}
          hubUrl={hubUrl} node={resolvedNode} nodes={nodes} isLocalNode={resolvedIsLocalNode}
        />

        <InspectorInfoPane
          active={activeTab === "info"} hubUrl={hubUrl} theme={theme} session={session} bot={bot}
          node={node} project={project} workstreams={workstreams} linkContext={inspectorLinkContext}
          onOpenWorkstream={onOpenWorkstream} onPromoteToWorkstream={onPromoteToWorkstream} onRefresh={onRefresh}
          onOpenFile={handleOpenFileFromMarkdown} onOpenWebPreview={handleOpenWebPreview} onEditBotKnowledge={onEditBotKnowledge}
        />
      </div>
    </aside>
  );
}

export const RightInspector = memo(function RightInspectorWithBoundary(props: RightInspectorProps) {
  return (
    <ErrorBoundary
      scope="panel"
      testId="inspector-error-boundary-fallback"
      title="右侧检查器渲染异常"
      resetKeys={[props.tab, props.session?.id ?? null]}
      onClose={props.onClose}
    >
      <RightInspectorInner {...props} />
    </ErrorBoundary>
  );
});
