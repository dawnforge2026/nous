import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Clock,
  FolderOpen,
  GitCompare,
  Globe,
  Info,
  Maximize2,
  Minimize2,
  RefreshCw,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import { macDragRegionProps } from "../lib/platform.js";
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
import { InspectorCollaborationPanel } from "./inspector/InspectorCollaborationPanel.js";
import { InspectorDiffPane } from "./inspector/InspectorDiffPane.js";
import { InspectorFilesPane } from "./inspector/InspectorFilesPane.js";
import { InspectorInfoPane } from "./inspector/InspectorInfoPane.js";
import { InspectorSchedulePane } from "./inspector/InspectorSchedulePane.js";
import { InspectorTerminalPane } from "./inspector/InspectorTerminalPane.js";
import { InspectorWebPreviewPane } from "./inspector/InspectorWebPreviewPane.js";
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

export function RightInspector({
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
  sessionCheckpointTick = 0,
  topBarLeftInset = 0,
  isMacOverlay = false,
  rolloverChainSessionIds,
  allSessions,
  initialFilePath = null,
  onClearInitialFilePath,
  initialWebUrl = null,
  onClearInitialWebUrl,
  initialTerminalName = null,
  onClearInitialTerminalName,
  liveStepUsageBySession,
  initialFocusBotId = null,
  onClearInitialFocusBotId,
  lastEventSessionId,
  onOpenFile,
  onSendReviewComments,
  onEditBotKnowledge,
  onRefresh,
}: RightInspectorProps) {
  // Optimistic prop-synced active tab state eliminating active highlight lag (PR-C-4)
  const [tabSync, setTabSync] = useState<{ propTab: InspectorTab; localTab: InspectorTab }>({
    propTab: tab,
    localTab: tab,
  });
  if (tabSync.propTab !== tab) {
    setTabSync({ propTab: tab, localTab: tab });
  }
  const activeTab: InspectorTab = tabSync.propTab === tab ? tabSync.localTab : tab;
  const [hoveredTab, setHoveredTab] = useState<InspectorTab | null>(null);

  const handleSelectTab = useCallback(
    (nextTab: InspectorTab) => {
      setHoveredTab((prev) => (prev === nextTab ? null : prev));
      setTabSync({ propTab: tab, localTab: nextTab });
      onChangeTab(nextTab);
    },
    [tab, onChangeTab],
  );

  // Pending file or webpage URL to open in Files / Web Preview tabs (from initial props or Markdown clicks)
  const [pendingOpenFilePath, setPendingOpenFilePath] = useState<string | null>(null);
  const [pendingWebPreviewUrl, setPendingWebPreviewUrl] = useState<string | null>(null);
  const lastConsumedInitialFilePathRef = useRef<string | null>(null);
  const lastConsumedInitialWebUrlRef = useRef<string | null>(null);
  const incomingWebDispatch = decodeWebPreviewDispatch(initialFilePath);
  const effectiveActiveTab: InspectorTab = incomingWebDispatch ? "web" : activeTab;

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

  // Effective target resolution (PR-A-P0-4: cleanly switches back to session worktree when initialWorktreePath clears)
  const effectiveWorktreePath = initialWorktreePath || session?.worktreePath || project?.repoPath || null;
  const effectiveNodeId = initialWorktreePath
    ? (node?.id ?? project?.nodeId ?? session?.nodeId ?? null)
    : session?.worktreePath
      ? (session.nodeId ?? node?.id ?? project?.nodeId ?? null)
      : project?.repoPath
        ? (project.nodeId ?? node?.id ?? session?.nodeId ?? null)
        : (node?.id ?? session?.nodeId ?? project?.nodeId ?? null);
  const effectiveBaseRef = project?.defaultBranch || "HEAD";
  const effectiveTerminalNodeId = node?.id ?? session?.nodeId ?? project?.nodeId ?? bot?.defaultNodeId;
  const effectiveTerminalCwd = initialWorktreePath ?? session?.worktreePath ?? project?.repoPath ?? bot?.homeDir;
  const dragRegionProps = macDragRegionProps(Boolean(isMacOverlay));

  const collab = useInspectorCollaboration({
    hubUrl,
    activeTab,
    session,
    childSessions,
    activeChildSessionId,
    onSelectChildSession,
    eventTick,
    rolloverChainSessionIds,
    allSessions,
    liveStepUsageBySession,
    initialFocusBotId,
    onClearInitialFocusBotId,
    lastEventSessionId,
  });

  const tabs: Array<{ id: InspectorTab; label: string; icon: typeof GitCompare; badge?: string | number }> = [
    { id: "diff", label: "Diff", icon: GitCompare },
    { id: "child", label: "委派协作", icon: Sparkles, badge: collab.childTabBadge },
    {
      id: "schedule",
      label: "定时 / 唤醒",
      icon: Clock,
      badge: session?.pendingWakeupsCount ? session.pendingWakeupsCount : undefined,
    },
    { id: "terminal", label: "终端", icon: Terminal },
    { id: "files", label: "文件", icon: FolderOpen },
    { id: "web", label: "网页预览", icon: Globe },
    { id: "info", label: "速览", icon: Info },
  ];

  return (
    <aside
      style={{
        height: "100%",
        width: "100%",
        display: "flex",
        flexDirection: "column",
        background: "var(--bg-surface)",
        minWidth: 0,
      }}
    >
      {/* Unified 48px Inspector Tab Header (PR-A-P0-6 macOS-only drag region + PR-C-4 instant active tab highlight) */}
      <div
        className="nous-topbar"
        {...dragRegionProps}
        style={{
          height: "var(--topbar-height, 48px)",
          minHeight: "var(--topbar-height, 48px)",
          paddingTop: 0,
          paddingBottom: 0,
          paddingRight: 10,
          paddingLeft: Math.max(10, topBarLeftInset),
          borderBottom: "1px solid var(--border-hairline)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          flexShrink: 0,
        }}
      >
        <div
          role="tablist"
          aria-label="右侧检视器标签页"
          style={{
            display: "flex",
            alignItems: "center",
            gap: 2,
            minWidth: 0,
            overflowX: "auto",
            scrollbarWidth: "none",
          }}
        >
          {tabs.map((item) => {
            const Icon = item.icon;
            const active = effectiveActiveTab === item.id;
            const hovered = !active && hoveredTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-active={active ? "true" : "false"}
                onMouseEnter={() => setHoveredTab(item.id)}
                onMouseLeave={() => setHoveredTab((prev) => (prev === item.id ? null : prev))}
                onClick={(e) => {
                  if (e.detail > 0) {
                    e.currentTarget.blur();
                  }
                  handleSelectTab(item.id);
                }}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 4,
                  height: 26,
                  padding: "0 7px",
                  borderRadius: "var(--radius-sm)",
                  border: active
                    ? "1px solid color-mix(in srgb, var(--accent-primary) 28%, transparent)"
                    : "1px solid transparent",
                  backgroundColor: active
                    ? "var(--accent-soft)"
                    : hovered
                      ? "var(--bg-hover)"
                      : "transparent",
                  color: active
                    ? "var(--accent-primary)"
                    : hovered
                      ? "var(--text-primary)"
                      : "var(--text-secondary)",
                  fontSize: "var(--font-size-xs)",
                  fontWeight: active ? 600 : 500,
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                  flexShrink: 0,
                }}
              >
                <Icon size={13} style={{ flexShrink: 0 }} />
                <span>{item.label}</span>
                {item.badge ? <span className="ui-badge ui-badge-accent mono">{item.badge}</span> : null}
              </button>
            );
          })}
        </div>

        <div {...dragRegionProps} style={{ flex: "1 1 0px", minWidth: 8, alignSelf: "stretch" }} />

        <div style={{ display: "flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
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

      {/* Tab Body */}
      <div style={{ flex: 1, minHeight: 0, overflow: "hidden", display: "flex", flexDirection: "column" }}>
        <InspectorDiffPane
          active={activeTab === "diff"}
          hubUrl={hubUrl}
          theme={theme}
          session={session}
          effectiveNodeId={effectiveNodeId}
          effectiveWorktreePath={effectiveWorktreePath}
          effectiveBaseRef={effectiveBaseRef}
          initialDiffRange={initialDiffRange}
          initialWorktreePath={initialWorktreePath}
          initialDiffMode={initialDiffMode}
          sessionCheckpointTick={sessionCheckpointTick}
          onSendReviewComments={onSendReviewComments}
          onRefresh={onRefresh}
        />

        {activeTab === "child" && (
          <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
            {!session ? (
              <div style={{ padding: 20, fontSize: 13, color: "var(--text-muted)", lineHeight: 1.65 }}>
                请先打开一个会话，以查看该任务树的跨机委派拓扑与 Token 成本流向。
              </div>
            ) : collab.traceLoading && !collab.liveTrace ? (
              <div style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10 }}>
                <div className="nous-skeleton" style={{ height: 32, width: "100%" }} />
                <div className="nous-skeleton" style={{ height: 148, width: "100%" }} />
                <div className="nous-skeleton" style={{ height: 54, width: "100%" }} />
              </div>
            ) : collab.traceError && !collab.liveTrace ? (
              <div
                style={{
                  padding: 20,
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 10,
                  color: "var(--text-muted)",
                  textAlign: "center",
                }}
              >
                <AlertTriangle size={20} color="var(--status-danger)" />
                <div style={{ fontSize: 13, color: "var(--text-primary)", fontWeight: 600 }}>
                  加载任务协作拓扑失败
                </div>
                <div style={{ fontSize: 12 }}>{collab.traceError}</div>
                <button
                  type="button"
                  className="ui-btn ui-btn-xs"
                  onClick={collab.refreshTrace}
                >
                  <RefreshCw size={12} />
                  <span>重试</span>
                </button>
              </div>
            ) : collab.liveTrace ? (
              <InspectorCollaborationPanel
                trace={collab.liveTrace}
                maximized={maximized}
                theme={theme}
                activeSessionId={session.id}
                metric={collab.traceMetric}
                onChangeMetric={collab.setTraceMetric}
                selectedBot={collab.selectedTraceBot}
                selectedBotIndex={collab.selectedTraceBotIndex}
                selectedSession={collab.selectedTraceSession}
                onSelectBot={collab.handleSelectTraceBot}
                onSelectSession={collab.handleSelectTraceSession}
                onOpenSessionInMain={onPromoteChildToMain}
                onRefreshTrace={collab.refreshTrace}
                traceRefreshing={collab.traceRefreshing}
                childTurns={collab.childTurns}
                childLoading={collab.childLoading}
                onRefreshChildEvents={collab.refreshChildEvents}
                onOpenFile={handleOpenFileFromMarkdown}
              />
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
          eventTick={eventTick}
          onRefresh={onRefresh}
        />

        {activeTab === "terminal" && (
          <InspectorTerminalPane
            hubUrl={hubUrl}
            nodes={nodes}
            initialNodeId={effectiveTerminalNodeId}
            initialTerminalName={initialTerminalName}
            onClearInitialTerminalName={onClearInitialTerminalName}
            defaultCwd={effectiveTerminalCwd}
          />
        )}

        <InspectorFilesPane
          hubUrl={hubUrl}
          theme={theme}
          sessionId={session?.id ?? null}
          nodeId={effectiveNodeId ?? bot?.defaultNodeId ?? nodes[0]?.id ?? null}
          node={node ?? nodes.find((n) => n.id === (effectiveNodeId ?? bot?.defaultNodeId ?? nodes[0]?.id)) ?? null}
          cwd={effectiveWorktreePath}
          maximized={maximized}
          active={effectiveActiveTab === "files"}
          requestedFilePath={pendingOpenFilePath}
          onConsumedRequestedFilePath={() => setPendingOpenFilePath(null)}
          onOpenFile={handleOpenFileFromMarkdown}
          onOpenWebPreview={handleOpenWebPreview}
        />

        <InspectorWebPreviewPane
          active={effectiveActiveTab === "web"}
          requestedUrl={pendingWebPreviewUrl}
          onConsumedRequestedUrl={() => setPendingWebPreviewUrl(null)}
        />

        <InspectorInfoPane
          active={activeTab === "info"}
          hubUrl={hubUrl}
          theme={theme}
          session={session}
          bot={bot}
          node={node}
          project={project}
          workstreams={workstreams}
          onOpenWorkstream={onOpenWorkstream}
          onPromoteToWorkstream={onPromoteToWorkstream}
          onRefresh={onRefresh}
          onOpenFile={handleOpenFileFromMarkdown}
          onEditBotKnowledge={onEditBotKnowledge}
        />
      </div>
    </aside>
  );
}
