import { memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, RefreshCw } from "lucide-react";
import "../styles/views-v2.css";
import "../styles/split-view-v2.css";
import { useResolvedLinkContext } from "../lib/link-policy.js";
import { macDragRegionProps } from "../lib/platform.js";
import { getInspectorPaneSurfaces, useHubPlugins } from "../lib/plugin-store.js";
import { ErrorBoundary } from "./ErrorBoundary.js";
import { decodeWebPreviewDispatch } from "./MarkdownRenderer.js";
import { PluginCanvasHost } from "./PluginCanvasHost.js";
import { RightInspectorHeader } from "./inspector/RightInspectorHeader.js";
import {
  extractDelegatedChildIdsFromEvents,
  makeInspectorPluginTabId,
  normalizeRepoRelPath,
  parseInspectorPluginTabId,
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
import { useRightInspectorPanePrefs } from "./inspector/useRightInspectorPanePrefs.js";

export {
  extractDelegatedChildIdsFromEvents,
  makeInspectorPluginTabId,
  normalizeRepoRelPath,
  parseInspectorPluginTabId,
  resolveTraceAbortRecovery,
  type InspectorDiffMode,
  type InspectorTab,
  type RightInspectorProps,
  type TraceAbortRecoveryInput,
  type TraceAbortRecoveryResult,
};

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
  reconnectTick = 0,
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
  pluginsOverride,
  onNavigateNeedsYou,
  onRefreshWorkstreams,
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
  const currentSessionId = session?.id ?? null;

  const [pendingOpenFilePath, setPendingOpenFilePath] = useState<string | null>(null);
  const [pendingWebPreviewUrl, setPendingWebPreviewUrl] = useState<string | null>(null);
  const lastConsumedInitialFilePathRef = useRef<string | null>(null);
  const lastConsumedInitialWebUrlRef = useRef<string | null>(null);
  const incomingWebDispatch = decodeWebPreviewDispatch(initialFilePath);
  const effectiveActiveTab: InspectorTab = incomingWebDispatch ? "web" : activeTab;

  const {
    setLastPreviewSubTab,
    visitedDiff,
    visitedFiles,
    visitedSidechat,
    visitedDeliverables,
  } = useRightInspectorPanePrefs(currentSessionId, normalizedPropTab, effectiveActiveTab);
  const sidechatMeta = useSidechatTabSummary(currentSessionId);
  const deliverablesCount = useSessionDeliverables(currentSessionId, hubUrl).length;
  const pluginStore = useHubPlugins(hubUrl, pluginsOverride);
  const inspectorPluginSurfaces = useMemo(
    () => getInspectorPaneSurfaces(pluginStore.plugins),
    [pluginStore.plugins],
  );
  const parsedPluginTab = parseInspectorPluginTabId(effectiveActiveTab);
  const activePluginEntry = useMemo(() => {
    if (!parsedPluginTab) return null;
    return (
      inspectorPluginSurfaces.find(
        (entry) =>
          entry.plugin.id === parsedPluginTab.pluginId &&
          entry.surface.id === parsedPluginTab.surfaceId,
      ) ?? null
    );
  }, [inspectorPluginSurfaces, parsedPluginTab]);

  const handleSelectTab = useCallback(
    (nextTab: InspectorTab) => {
      const safeTab = normalizeInspectorTab(nextTab);
      if (safeTab === "files" || safeTab === "web") setLastPreviewSubTab(safeTab);
      setTabSync({ propTab: normalizedPropTab, localTab: safeTab });
      onChangeTab(safeTab);
    },
    [normalizedPropTab, onChangeTab, setLastPreviewSubTab],
  );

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

  const pendingWakeupsCount = session?.pendingWakeupsCount ?? 0;
  const compactCollabCount = collab.liveTrace
    ? collab.liveTrace.summary.sessionCount + (collab.externalDelegations?.length ?? 0)
    : typeof collab.childTabBadge === "number"
      ? collab.childTabBadge
      : 0;

  return (
    <aside className="v2-inspector-shell">
      <RightInspectorHeader
        effectiveActiveTab={effectiveActiveTab}
        topBarLeftInset={topBarLeftInset}
        dragRegionProps={dragRegionProps}
        maximized={maximized}
        onToggleMaximize={onToggleMaximize}
        onClose={onClose}
        onSelectTab={handleSelectTab}
        sidechatOpenCount={sidechatMeta.openCount}
        sidechatStreamingCount={sidechatMeta.streamingCount}
        deliverablesCount={deliverablesCount}
        compactCollabCount={compactCollabCount}
        pendingWakeupsCount={pendingWakeupsCount}
        pluginTabs={inspectorPluginSurfaces}
      />

      {splitPaneIndicator && <InspectorSplitPanePill {...splitPaneIndicator} />}

      <div className="v2-inspector-body">
        <ErrorBoundary
          key={effectiveActiveTab}
          scope="panel"
          testId="inspector-pane-error-boundary-fallback"
          title="检视器面板渲染异常"
          resetKeys={[effectiveActiveTab, currentSessionId]}
          onClose={onClose}
        >
        {(visitedSidechat || activeTab === "sidechat") && (
          <Suspense fallback={<InspectorLazySkeleton />}>
            <LazyInspectorSidechatPane
              active={activeTab === "sidechat"} hubUrl={hubUrl} theme={theme} session={session}
              bot={bot} node={resolvedNode} nodes={nodes} bots={_bots} reconnectTick={reconnectTick} linkContext={inspectorLinkContext}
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

        {activePluginEntry && (
          <div
            data-testid="inspector-plugin-pane-stage"
            style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}
          >
            <PluginCanvasHost
              key={`${activePluginEntry.plugin.id}:${activePluginEntry.surface.id}`}
              hubUrl={hubUrl}
              pluginId={activePluginEntry.plugin.id}
              surfaceId={activePluginEntry.surface.id}
              slot="inspector.pane"
              compactChrome
              workstreamId={session?.workstreamId ?? null}
              pluginsOverride={pluginsOverride}
              onOpenWorkstream={onOpenWorkstream}
              onOpenSession={onPromoteChildToMain}
              onNavigateNeedsYou={onNavigateNeedsYou}
              onRefreshWorkstreams={onRefreshWorkstreams}
              onRefreshSessions={onRefresh}
            />
          </div>
        )}
        </ErrorBoundary>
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
