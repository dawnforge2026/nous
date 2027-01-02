import { useState } from "react";
import {
  Bot,
  Inbox,
  Plus,
  RefreshCw,
} from "lucide-react";
import {
  type BotSummary,
  type InboxPayload,
  type NodeSummary,
  type PluginSummaryItem,
  type SessionSummary,
} from "../lib/api.js";
import { PluginHomeWidgetsSection } from "../components/PluginHomeWidgetsSection.js";
import type { BrowserTakeoverRouteParams } from "../lib/browser-takeover-ux.js";
import { macDragRegionProps } from "../lib/platform.js";
import {
  QuickKnowledgeCaptureModal,
  type QuickKnowledgeCapturePrefill,
} from "../components/QuickKnowledgeCaptureModal.js";
import {
  buildVisibleNeedsYouFilterTabs,
  getTerminalAttentionStateMeta,
  NEEDS_YOU_FILTER_TAXONOMY,
  resolveEffectiveNeedsYouFilter,
  type NeedsYouFilterId,
  type TerminalAttentionTarget,
} from "../components/needs-you/helpers.js";
import { NeedsYouEmptyState } from "../components/needs-you/NeedsYouEmptyState.js";
import { NeedsYouTriageEngine } from "../components/needs-you/NeedsYouTriageEngine.js";
import "../styles/views-v2.css";
import "../styles/shell-craft3.css";

export {
  buildVisibleNeedsYouFilterTabs,
  getTerminalAttentionStateMeta,
  NEEDS_YOU_FILTER_TAXONOMY,
  resolveEffectiveNeedsYouFilter,
  type NeedsYouFilterId,
  type TerminalAttentionTarget,
};

export interface NeedsYouViewProps {
  hubUrl: string;
  inbox: InboxPayload | null;
  bots: BotSummary[];
  /** Optional explicit bot count override (defaults to `bots.length`). */
  botsCount?: number;
  nodes?: NodeSummary[];
  sessions?: SessionSummary[];
  theme?: "light" | "dark";
  /** True only on macOS Overlay titlebar; Windows/Linux never attach in-page drag regions. */
  isMacOverlay?: boolean;
  /** Optional left clearance (px) for macOS Overlay traffic lights when sidebar is collapsed. */
  topBarLeftInset?: number;
  onOpenSession: (sessionId: string) => void;
  onOpenBrowserTakeover?: (params: BrowserTakeoverRouteParams) => void;
  onOpenTerminal?: (target: TerminalAttentionTarget) => void;
  onOpenNodes: () => void;
  onOpenObservatory?: () => void;
  onCreateNewChat?: () => void;
  /** Optional primary CTA handler when 0 Bots exist. */
  onCreateBot?: () => void;
  /** Optional inbox-specific refresh callback (falls back to `onRefresh`). */
  onRefreshInbox?: () => void;
  onRefresh: () => void;
  /** Optional deterministic plugins list override (for tests). */
  pluginsOverride?: readonly PluginSummaryItem[];
  onOpenWorkstream?: (workstreamId: string) => void;
  onOpenPluginSurface?: (pluginId: string, surfaceId: string, slot?: string) => void;
}

/**
 * Full-route Needs You view (`#/inbox`) powered by the shared `NeedsYouTriageEngine`.
 */
export function NeedsYouView({
  hubUrl,
  inbox,
  bots,
  botsCount,
  nodes = [],
  sessions = [],
  theme,
  isMacOverlay = false,
  topBarLeftInset = 0,
  onOpenSession,
  onOpenBrowserTakeover,
  onOpenTerminal,
  onOpenNodes,
  onOpenObservatory,
  onCreateNewChat,
  onCreateBot,
  onRefreshInbox,
  onRefresh,
  pluginsOverride,
  onOpenWorkstream,
  onOpenPluginSurface,
}: NeedsYouViewProps) {
  const dragProps = macDragRegionProps(Boolean(isMacOverlay));
  const [capturePrefill, setCapturePrefill] = useState<QuickKnowledgeCapturePrefill | null>(null);

  const effectiveBotsCount = botsCount ?? bots.length;
  const triggerInboxRefresh = () => {
    if (onRefreshInbox) {
      onRefreshInbox();
    } else {
      onRefresh();
    }
  };

  const pendingDecisionsCount = inbox?.pendingDecisions?.length ?? 0;
  const effectiveTotalCount = Math.max(
    inbox?.totalCount ?? 0,
    pendingDecisionsCount +
      (inbox?.pendingTakeovers?.length ?? 0) +
      (inbox?.pendingTerminalAttention?.length ?? 0) +
      (inbox?.pendingApprovals?.length ?? 0) +
      (inbox?.pendingDrafts?.length ?? 0) +
      (inbox?.offlineNodes?.length ?? 0) +
      (inbox?.failedJobs?.length ?? 0),
  );
  const allClear = effectiveTotalCount === 0;

  const emptyStateSlot = (
    <NeedsYouEmptyState
      effectiveBotsCount={effectiveBotsCount}
      bots={bots}
      sessions={sessions}
      onOpenSession={onOpenSession}
      onOpenNodes={onOpenNodes}
      onOpenObservatory={onOpenObservatory}
      onCreateNewChat={onCreateNewChat}
      onCreateBot={onCreateBot}
    />
  );

  const zeroBotBanner =
    !allClear && effectiveBotsCount === 0 ? (
      <div
        className="nous-triage-card nous-triage-rail-accent"
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <Bot size={18} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
          <div>
            <div style={{ fontSize: 13.5, fontWeight: 650 }}>尚未配置任何 Bot</div>
            <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
              创建你的第一个 Bot 后，即可分配执行节点、管理知识库并开启多机协作对话。
            </div>
          </div>
        </div>
        {onCreateBot && (
          <button type="button" className="ui-btn ui-btn-primary ui-btn-sm" onClick={onCreateBot}>
            <Plus size={14} />
            <span>创建第一个 Bot</span>
          </button>
        )}
      </div>
    ) : null;

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", minWidth: 0 }}>
      {/* Unified 48px .nous-topbar aligned with sidebar 48px divider */}
      <header
        className="nous-topbar"
        {...dragProps}
        style={{
          padding: `0 16px 0 ${Math.max(16, topBarLeftInset)}px`,
          background: "var(--bg-canvas)",
          flexWrap: "nowrap",
        }}
      >
        <div {...dragProps} className="nous-topbar-title-block">
          <Inbox size={17} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
          <h1
            {...dragProps}
            className="nous-topbar-title"
            style={{
              fontSize: "var(--font-size-md)",
              fontWeight: 650,
              letterSpacing: "-0.015em",
            }}
          >
            待你处理 (Needs You)
          </h1>
          <span
            className={`ui-badge ${effectiveTotalCount > 0 ? "ui-badge-warn" : "ui-badge-ok"} nous-topbar-secondary-badge`}
            style={{ flexShrink: 0 }}
          >
            {effectiveTotalCount > 0 ? `${effectiveTotalCount} 项待处理` : "全部已清空"}
          </span>
          <div {...dragProps} className="nous-topbar-drag-spacer" />
        </div>

        <div className="nous-topbar-actions">
          {effectiveBotsCount === 0 && onCreateBot && (
            <button
              type="button"
              className="ui-btn ui-btn-primary ui-btn-sm"
              onClick={onCreateBot}
              title="创建第一个 Bot"
              aria-label="创建第一个 Bot"
            >
              <Plus size={14} />
              <span className="nous-topbar-btn-label">创建第一个 Bot</span>
            </button>
          )}
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-sm"
            onClick={triggerInboxRefresh}
            title="刷新待办收件箱"
            aria-label="刷新待办收件箱"
          >
            <RefreshCw size={13} />
            <span className="nous-topbar-btn-label">刷新</span>
          </button>
        </div>
      </header>

      <div className="nous-mobile-meta-strip">
        <span className={`ui-badge ${effectiveTotalCount > 0 ? "ui-badge-warn" : "ui-badge-ok"}`}>
          {effectiveTotalCount > 0 ? `${effectiveTotalCount} 项待处理` : "全部已清空"}
        </span>
      </div>

      {/* Shared canonical NeedsYouTriageEngine (renders needs-you-decisions-section & approval-quick-capture-btn) */}
      <NeedsYouTriageEngine
        mode="full"
        hubUrl={hubUrl}
        inbox={inbox}
        bots={bots}
        nodes={nodes}
        theme={theme}
        modalOpen={Boolean(capturePrefill)}
        onOpenSession={onOpenSession}
        onOpenBrowserTakeover={onOpenBrowserTakeover}
        onOpenTerminal={onOpenTerminal}
        onOpenNodes={onOpenNodes}
        onRefresh={triggerInboxRefresh}
        onQuickCapture={setCapturePrefill}
        emptyStateSlot={emptyStateSlot}
        topBannerSlot={zeroBotBanner}
        widgetsSlot={
          <PluginHomeWidgetsSection
            hubUrl={hubUrl}
            pluginsOverride={pluginsOverride}
            onOpenWorkstream={onOpenWorkstream}
            onOpenSession={onOpenSession}
            onOpenPluginSurface={onOpenPluginSurface}
            onRefreshSessions={triggerInboxRefresh}
          />
        }
      />

      <QuickKnowledgeCaptureModal
        open={Boolean(capturePrefill)}
        hubUrl={hubUrl}
        prefill={capturePrefill}
        bots={bots}
        onClose={() => setCapturePrefill(null)}
        onSaved={triggerInboxRefresh}
      />
    </div>
  );
}
