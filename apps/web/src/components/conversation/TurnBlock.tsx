import { memo, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  BellOff,
  BookmarkPlus,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  FolderGit2,
  GitCompare,
  GitFork,
  Info,
  Loader2,
  MessageSquareShare,
  OctagonX,
  Pencil,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Star,
  Swords,
  Zap,
} from "lucide-react";
import {
  formatCompactNumber,
  formatNodeDisplay,
  getSessionDisplayTitle,
  type ApprovalDecision,
  type BotSummary,
  type BrowserTakeoverRecord,
  type DecisionRequestRecord,
  type DurableEventRecord,
  type NodeSummary,
  type SessionSummary,
  type UploadedArtifactRef,
} from "../../lib/api.js";
import {
  areStreamRateSnapshotsEqual,
  computePureGenerationRate,
  formatGenerationRate,
  formatTurnSpeedTooltip,
  type LiveStreamRateSnapshot,
} from "../../lib/stream-rate.js";
import type { BrowserTakeoverRouteParams } from "../../lib/browser-takeover-ux.js";
import {
  buildPhasedChronologicalBlocks,
  computeCacheHitPercent,
  extractQuickReplyOptions,
  formatDurationHuman,
  formatPolicyRejectionLabel,
  getSessionStatusMeta,
  groupSubagentToolSteps,
  isNoticeOnlyTurn,
  parseChannelMessage,
  parseChildReport,
  type CheckpointSummary,
  type ConversationTurn,
  type ParsedQuotedChannelMessage,
} from "../../lib/chat-stream.js";
import { parseSystemTurnEnvelope } from "../../lib/system-turn-envelopes.js";
import { DecisionCard } from "../DecisionCard.js";
import type { ActiveLinkContext } from "../../lib/link-policy.js";
import { areActiveLinkContextsEqual, MarkdownRenderer } from "../MarkdownRenderer.js";
import {
  canForkSessionAtTurn,
  getTurnRollbackPreviewState,
} from "../../lib/rollback-ux.js";
import type { InspectorTab } from "../RightInspector.js";
import {
  ActiveLiveBodySlot,
  ActiveLiveStopwatch,
  ActiveLiveThinkingSlot,
} from "./ActiveLiveTurnSlot.js";
import { ArtifactGallery } from "./ArtifactGallery.js";
import { BrowserTakeoverCard } from "./BrowserTakeoverCard.js";
import { ChildReportCard } from "./ChildReportCard.js";
import {
  classifyUserBubbleSource,
  formatClockTime,
  groupChildReportsForTurn,
  type GroupedChildReport,
  type InspectorOpenContext,
} from "./helpers.js";
import { StructuredApprovalCard } from "./StructuredApprovalCard.js";
import {
  buildQuickCapturePrefillFromApproval,
  buildQuickCapturePrefillFromChatMessage,
  type QuickKnowledgeCapturePrefill,
} from "../QuickKnowledgeCaptureModal.js";
import { SystemEventCard } from "./SystemEventCard.js";
import {
  AcpExtensionChipList,
  ProviderFailoverBanner,
  ThinkingBlock,
  ToolTimelineGroup,
} from "./ToolTimelineGroup.js";
import { sanitizeInternalIds, SubagentSwimlanes } from "./SubagentSwimlanes.js";
import { RaceSwimlaneCard } from "../race/RaceSwimlaneCard.js";
import { dispatchOpenBroadcastModal } from "../../lib/broadcast-modal-events.js";
import type { SessionRaceRecord } from "../../lib/api.js";
import "../../styles/stage-composer-craft3.css";

export function CollapsibleUserMessageBody({
  body,
  eventId,
  theme,
  renderAsMarkdown,
  defaultCollapsedIfLong,
  onOpenFile,
  linkContext,
}: {
  body: string;
  eventId: string;
  theme: "light" | "dark";
  renderAsMarkdown: boolean;
  defaultCollapsedIfLong: boolean;
  onOpenFile?: (filePath: string) => void;
  linkContext?: ActiveLinkContext;
}) {
  const lineCount = useMemo(() => {
    const lines = body.replace(/\r\n/g, "\n").split("\n");
    let visualLines = 0;
    for (const line of lines) {
      visualLines += Math.max(1, Math.ceil(line.length / 72));
    }
    return visualLines;
  }, [body]);

  const isLong = lineCount > 8;
  const [expanded, setExpanded] = useState(!defaultCollapsedIfLong || !isLong);

  const shouldCollapse = defaultCollapsedIfLong && isLong && !expanded;

  return (
    <div>
      <div
        style={
          shouldCollapse
            ? {
                position: "relative",
                maxHeight: 204,
                overflow: "hidden",
              }
            : undefined
        }
      >
        {renderAsMarkdown ? (
          <div style={{ fontSize: 13.5 }}>
            <MarkdownRenderer
              content={body}
              eventId={`u_md_${eventId}`}
              theme={theme}
              onFileClick={onOpenFile}
              linkContext={linkContext}
            />
          </div>
        ) : (
          <div style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", fontSize: 14, lineHeight: 1.6 }}>
            {body}
          </div>
        )}
        {shouldCollapse && (
          <div
            aria-hidden="true"
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              bottom: 0,
              height: 48,
              background: "linear-gradient(to top, var(--bg-user-bubble) 22%, transparent)",
              pointerEvents: "none",
            }}
          />
        )}
      </div>
      {defaultCollapsedIfLong && isLong && (
        <button
          type="button"
          data-testid="expand-user-instruction-btn"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          style={{ marginTop: 6, paddingLeft: 4, paddingRight: 8 }}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <span>{expanded ? "收起完整指令" : "展开完整指令"}</span>
        </button>
      )}
    </div>
  );
}

export function QuotedChannelMessageBlock({
  quoted,
}: {
  quoted: ParsedQuotedChannelMessage;
}) {
  const lineCount = useMemo(() => {
    const lines = quoted.body.replace(/\r\n/g, "\n").split("\n");
    let count = 0;
    for (const line of lines) {
      count += Math.max(1, Math.ceil(line.length / 64));
    }
    return count;
  }, [quoted.body]);

  const isLong = lineCount > 3;
  const [expanded, setExpanded] = useState(!isLong);
  const label = quoted.header || "引用上一条消息";

  return (
    <div
      className="nous-quoted-reply-box"
      data-testid="channel-quoted-message"
      data-expanded={expanded ? "true" : "false"}
    >
      <button
        type="button"
        data-testid="channel-quoted-toggle"
        onClick={() => setExpanded((v) => !v)}
        style={{
          width: "100%",
          border: "none",
          background: "transparent",
          padding: "5px 9px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          cursor: "pointer",
          fontSize: 11.5,
          color: "var(--text-muted)",
          textAlign: "left",
        }}
      >
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 5,
            minWidth: 0,
            flex: 1,
            overflow: "hidden",
          }}
        >
          <span style={{ fontWeight: 550, flexShrink: 0 }}>{label}</span>
          {quoted.title && (
            <span
              style={{
                color: "var(--text-secondary)",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
              title={quoted.title}
            >
              · {quoted.title}
            </span>
          )}
          {quoted.subtitle && (
            <span
              className="mono"
              style={{
                fontSize: 10.5,
                color: "var(--text-faint)",
                flexShrink: 0,
              }}
            >
              ({quoted.subtitle})
            </span>
          )}
        </span>
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 2,
            fontSize: 11,
            flexShrink: 0,
          }}
        >
          {isLong && <span>{expanded ? "收起" : "展开"}</span>}
          {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        </span>
      </button>
      {expanded && (
        <div
          style={{
            borderTop: "1px solid var(--border-hairline)",
            padding: "6px 9px 7px",
            fontSize: 12,
            lineHeight: 1.55,
            color: "var(--text-secondary)",
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
            maxHeight: 200,
            overflowY: "auto",
          }}
        >
          {quoted.body}
        </div>
      )}
    </div>
  );
}

export function ChannelBridgeContextToggle({ context }: { context: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div style={{ marginTop: 6 }}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        style={{
          border: "none",
          background: "transparent",
          padding: 0,
          cursor: "pointer",
          fontSize: 11,
          color: "var(--text-muted)",
          display: "inline-flex",
          alignItems: "center",
          gap: 4,
        }}
      >
        {open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
        <span>{open ? "收起桥接上下文" : "查看桥接上下文"}</span>
      </button>
      {open && (
        <pre
          className="mono"
          style={{
            margin: "5px 0 0",
            padding: "7px 9px",
            borderRadius: 7,
            background: "var(--bg-surface)",
            border: "1px solid var(--border-hairline)",
            fontSize: 11,
            color: "var(--text-muted)",
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
            maxHeight: 160,
            overflowY: "auto",
          }}
        >
          {context}
        </pre>
      )}
    </div>
  );
}

export interface ConversationTurnBlockProps {
  turn: ConversationTurn;
  turnEvents: DurableEventRecord[];
  segmentSessionId: string;
  readOnly: boolean;
  isCurrentSegment: boolean;
  hubUrl: string;
  theme: "light" | "dark";
  session: SessionSummary;
  bot: BotSummary | null;
  bots: BotSummary[];
  botById: Map<string, BotSummary>;
  nodeById: Map<string, NodeSummary>;
  childSessionById: Map<string, SessionSummary>;
  parentRaces?: SessionRaceRecord[];
  activeStreamSessionId: string;
  flashedTurn: number | null;
  outlineFlashedTurn?: number | null;
  isBookmarked?: boolean;
  onToggleBookmark?: (turnIndex: number) => void;
  editingTurn?: { turnIndex: number; text: string } | null;
  setEditingTurn?: (next: { turnIndex: number; text: string } | null) => void;
  rollbackEditTurnIndex?: number | null;
  onStartRollbackEdit?: (target: {
    turnIndex: number;
    text: string;
    artifacts: UploadedArtifactRef[];
  }) => void;
  onRollbackOnlyTurn?: (turnIndex: number) => void;
  liveAttachesToLastTurn: boolean;
  lastTurnIndex: number | null;
  latestFinalTurnIndex: number | null;
  isRunning: boolean;
  sending: boolean;
  rollingBackTurn: number | null;
  forking?: boolean;
  runningElapsedMs: number;
  anchoredTurnStartMs?: number | null;
  replayedLiveThinking?: string;
  useLiveStore?: boolean;
  onLiveStreamFrame?: () => void;
  liveText: string;
  liveThinking: string;
  liveStreamRate?: LiveStreamRateSnapshot | null;
  copiedKey: string | null;
  cancellingTakeoverId: string | null;
  busyDecisionId: string | null;
  liveTakeoverStatusById: Map<string, BrowserTakeoverRecord["status"]>;
  liveDecisionById: Map<string, DecisionRequestRecord>;
  resolveBotIdForChildReport: (rep: GroupedChildReport) => string | undefined;
  onOpenInspector: (tab: InspectorTab, ctx?: InspectorOpenContext) => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenFile: (filePath: string) => void;
  linkContext?: ActiveLinkContext;
  onOpenBrowserTakeover?: (params: BrowserTakeoverRouteParams) => void;
  onCopyText: (key: string, text: string) => Promise<void>;
  onSaveAsTemplate?: (text: string) => void;
  onQuickCapture?: (prefill: QuickKnowledgeCapturePrefill) => void;
  onQuickReply: (optionText: string) => Promise<void>;
  onResolveApproval: (
    approvalId: string,
    decision: ApprovalDecision,
  ) => Promise<void>;
  onCancelTakeover: (takeoverId: string) => Promise<void>;
  onAnswerDecision: (
    decisionId: string,
    payload: { selectedOptionIds?: string[]; customText?: string; skipGrantBundle?: boolean },
  ) => Promise<void>;
  onDismissDecision: (decisionId: string) => Promise<void>;
  onInlineRollback: (cp: CheckpointSummary) => Promise<void>;
  onForkFromTurn?: (turnIndex: number) => void;
  onRollbackAndResend: (
    turnIndex: number,
    nextPrompt: string,
    actionLabel: string,
    artifacts?: UploadedArtifactRef[],
  ) => Promise<void>;
}

const RACE_ID_SCAN_RE = /\brace_[a-zA-Z0-9_-]{6,32}\b/g;

function collectRaceIdsFromValue(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 6 || value === null || value === undefined) return;
  if (typeof value === "string") {
    if (!value.includes("race_")) return;
    RACE_ID_SCAN_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = RACE_ID_SCAN_RE.exec(value)) !== null) {
      out.add(m[0]);
    }
    return;
  }
  if (typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      collectRaceIdsFromValue(value[i], out, depth + 1);
    }
    return;
  }
  const rec = value as Record<string, unknown>;
  for (const key in rec) {
    if (Object.prototype.hasOwnProperty.call(rec, key)) {
      collectRaceIdsFromValue(rec[key], out, depth + 1);
    }
  }
}

/**
 * Compares strictly the `SessionSummary` fields actually read inside `ConversationTurnBlock`
 * (and its helpers `classifyUserBubbleSource` / `canForkSessionAtTurn`) so high-frequency
 * telemetry updates (`totalInputTokens`, `peakContextTokens`, `stepCount`, `updatedAt`, etc.)
 * never force historical turns to re-render.
 */
function areTurnSessionPropsEqual(
  prev: SessionSummary,
  next: SessionSummary,
  turnIndex: number,
): boolean {
  if (prev === next) return true;
  if (
    prev.id !== next.id ||
    prev.botId !== next.botId ||
    prev.projectId !== next.projectId ||
    prev.workstreamId !== next.workstreamId ||
    prev.worktreePath !== next.worktreePath ||
    prev.provider !== next.provider ||
    prev.model !== next.model ||
    prev.effort !== next.effort ||
    prev.title !== next.title ||
    prev.source !== next.source
  ) {
    return false;
  }
  const prevCheckpointing = prev.status === "checkpointing";
  const nextCheckpointing = next.status === "checkpointing";
  if (prevCheckpointing !== nextCheckpointing) return false;
  const prevForkable = turnIndex >= 0 && turnIndex <= prev.turnCount;
  const nextForkable = turnIndex >= 0 && turnIndex <= next.turnCount;
  if (prevForkable !== nextForkable) return false;
  return true;
}

export function areConversationTurnBlockPropsEqual(
  prev: ConversationTurnBlockProps,
  next: ConversationTurnBlockProps,
): boolean {
  if (
    prev.turn !== next.turn ||
    prev.turnEvents !== next.turnEvents ||
    prev.segmentSessionId !== next.segmentSessionId ||
    prev.readOnly !== next.readOnly ||
    prev.isCurrentSegment !== next.isCurrentSegment ||
    prev.hubUrl !== next.hubUrl ||
    prev.theme !== next.theme ||
    !areTurnSessionPropsEqual(prev.session, next.session, prev.turn.turnIndex) ||
    prev.bot !== next.bot ||
    prev.bots !== next.bots ||
    prev.botById !== next.botById ||
    prev.childSessionById !== next.childSessionById ||
    prev.parentRaces !== next.parentRaces ||
    prev.activeStreamSessionId !== next.activeStreamSessionId ||
    prev.editingTurn !== next.editingTurn ||
    prev.rollbackEditTurnIndex !== next.rollbackEditTurnIndex ||
    prev.liveAttachesToLastTurn !== next.liveAttachesToLastTurn ||
    prev.lastTurnIndex !== next.lastTurnIndex ||
    prev.latestFinalTurnIndex !== next.latestFinalTurnIndex ||
    prev.isRunning !== next.isRunning ||
    prev.sending !== next.sending ||
    prev.rollingBackTurn !== next.rollingBackTurn ||
    prev.forking !== next.forking ||
    prev.runningElapsedMs !== next.runningElapsedMs ||
    prev.anchoredTurnStartMs !== next.anchoredTurnStartMs ||
    prev.replayedLiveThinking !== next.replayedLiveThinking ||
    Boolean(prev.useLiveStore) !== Boolean(next.useLiveStore) ||
    prev.onLiveStreamFrame !== next.onLiveStreamFrame ||
    prev.liveText !== next.liveText ||
    prev.liveThinking !== next.liveThinking ||
    !areStreamRateSnapshotsEqual(prev.liveStreamRate ?? undefined, next.liveStreamRate ?? undefined) ||
    !areActiveLinkContextsEqual(prev.linkContext, next.linkContext) ||
    prev.setEditingTurn !== next.setEditingTurn ||
    prev.onStartRollbackEdit !== next.onStartRollbackEdit ||
    prev.onRollbackOnlyTurn !== next.onRollbackOnlyTurn ||
    prev.resolveBotIdForChildReport !== next.resolveBotIdForChildReport ||
    prev.onOpenInspector !== next.onOpenInspector ||
    prev.onOpenSession !== next.onOpenSession ||
    prev.onOpenFile !== next.onOpenFile ||
    prev.onOpenBrowserTakeover !== next.onOpenBrowserTakeover ||
    prev.onCopyText !== next.onCopyText ||
    prev.onSaveAsTemplate !== next.onSaveAsTemplate ||
    prev.onQuickCapture !== next.onQuickCapture ||
    prev.onQuickReply !== next.onQuickReply ||
    prev.onResolveApproval !== next.onResolveApproval ||
    prev.onCancelTakeover !== next.onCancelTakeover ||
    prev.onAnswerDecision !== next.onAnswerDecision ||
    prev.onDismissDecision !== next.onDismissDecision ||
    prev.onInlineRollback !== next.onInlineRollback ||
    prev.onForkFromTurn !== next.onForkFromTurn ||
    prev.onRollbackAndResend !== next.onRollbackAndResend ||
    Boolean(prev.isBookmarked) !== Boolean(next.isBookmarked) ||
    prev.onToggleBookmark !== next.onToggleBookmark
  ) {
    return false;
  }

  const prevFlashed = prev.isCurrentSegment && prev.flashedTurn === prev.turn.turnIndex;
  const nextFlashed = next.isCurrentSegment && next.flashedTurn === next.turn.turnIndex;
  if (prevFlashed !== nextFlashed) return false;

  const prevOutlineFlashed =
    prev.isCurrentSegment && prev.outlineFlashedTurn === prev.turn.turnIndex;
  const nextOutlineFlashed =
    next.isCurrentSegment && next.outlineFlashedTurn === next.turn.turnIndex;
  if (prevOutlineFlashed !== nextOutlineFlashed) return false;

  const userCopyKey = `${prev.segmentSessionId}_u_${prev.turn.turnIndex}`;
  const assistantCopyKey = `${prev.segmentSessionId}_a_${prev.turn.turnIndex}`;
  const prevCopied =
    prev.copiedKey === userCopyKey || prev.copiedKey === assistantCopyKey ? prev.copiedKey : null;
  const nextCopied =
    next.copiedKey === userCopyKey || next.copiedKey === assistantCopyKey ? next.copiedKey : null;
  if (prevCopied !== nextCopied) return false;

  const hasNodeRefs =
    prev.turn.delegations.length > 0 || (prev.turn.takeovers?.length ?? 0) > 0;
  if (hasNodeRefs && prev.nodeById !== next.nodeById) {
    return false;
  }

  if ((prev.turn.takeovers?.length ?? 0) > 0) {
    if (
      prev.cancellingTakeoverId !== next.cancellingTakeoverId ||
      prev.liveTakeoverStatusById !== next.liveTakeoverStatusById
    ) {
      return false;
    }
  }

  if ((prev.turn.decisions?.length ?? 0) > 0) {
    if (
      prev.busyDecisionId !== next.busyDecisionId ||
      prev.liveDecisionById !== next.liveDecisionById
    ) {
      return false;
    }
  }

  return true;
}

function ConversationTurnBlockInner({
  turn,
  turnEvents,
  segmentSessionId,
  readOnly,
  isCurrentSegment,
  hubUrl,
  theme,
  session,
  bot,
  bots,
  botById,
  nodeById,
  childSessionById,
  parentRaces = [],
  activeStreamSessionId,
  flashedTurn,
  outlineFlashedTurn = null,
  isBookmarked = false,
  onToggleBookmark,
  editingTurn = null,
  setEditingTurn,
  rollbackEditTurnIndex = null,
  onStartRollbackEdit,
  onRollbackOnlyTurn,
  liveAttachesToLastTurn,
  lastTurnIndex,
  latestFinalTurnIndex,
  isRunning,
  sending,
  rollingBackTurn,
  forking = false,
  runningElapsedMs,
  anchoredTurnStartMs = null,
  replayedLiveThinking = "",
  useLiveStore = false,
  onLiveStreamFrame,
  liveText,
  liveThinking,
  liveStreamRate = null,
  copiedKey,
  cancellingTakeoverId,
  busyDecisionId,
  liveTakeoverStatusById,
  liveDecisionById,
  resolveBotIdForChildReport,
  onOpenInspector,
  onOpenSession,
  onOpenFile,
  linkContext,
  onOpenBrowserTakeover,
  onCopyText,
  onSaveAsTemplate,
  onQuickCapture,
  onQuickReply,
  onResolveApproval,
  onCancelTakeover,
  onAnswerDecision,
  onDismissDecision,
  onInlineRollback,
  onForkFromTurn,
  onRollbackAndResend,
}: ConversationTurnBlockProps) {
  const userRawText = turn.userEvent?.text ?? "";
  const hasUserEvent = Boolean(turn.userEvent);
  const legacyChildReport = useMemo(
    () => (hasUserEvent ? parseChildReport(userRawText) : null),
    [hasUserEvent, userRawText],
  );
  const isLegacyChildReport = Boolean(legacyChildReport?.isChildReport);
  const systemEnvelope = useMemo(
    () => (hasUserEvent && !isLegacyChildReport ? parseSystemTurnEnvelope(userRawText) : null),
    [hasUserEvent, isLegacyChildReport, userRawText],
  );
  const parsedChannel = useMemo(
    () =>
      hasUserEvent && !isLegacyChildReport && !systemEnvelope
        ? parseChannelMessage(userRawText)
        : null,
    [hasUserEvent, isLegacyChildReport, systemEnvelope, userRawText],
  );
  const bubbleSource = useMemo(
    () =>
      hasUserEvent && parsedChannel
        ? classifyUserBubbleSource(userRawText, parsedChannel, session, bots, turn.turnIndex)
        : null,
    [hasUserEvent, parsedChannel, userRawText, session.source, bots, turn.turnIndex],
  );

  const groupedChildReports = useMemo(
    () =>
      groupChildReportsForTurn([
        ...turn.childReports,
        ...(turn.userEvent && legacyChildReport?.isChildReport
          ? legacyChildReport.reports.map((rep, idx) => ({
              eventId: `${turn.userEvent!.eventId}_legacy_${idx}`,
              botName: rep.botName,
              childSessionId: rep.childSessionId,
              status: rep.status,
              body: rep.body,
              createdAt: turn.userEvent!.createdAt,
            }))
          : []),
      ]),
    [turn.childReports, turn.userEvent, legacyChildReport],
  );

  const turnDurationMs =
    turn.userEvent && turn.assistantFinal
      ? Math.max(0, turn.assistantFinal.createdAt - turn.userEvent.createdAt)
      : 0;
  const cacheHitPct = turn.usage
    ? computeCacheHitPercent(turn.usage.inputTokens, turn.usage.cachedTokens)
    : 0;
  const isHighlighted = isCurrentSegment && flashedTurn === turn.turnIndex;
  const isOutlineFlashed = isCurrentSegment && outlineFlashedTurn === turn.turnIndex;
  const hasUserBubble = Boolean(
    turn.userEvent && parsedChannel && !legacyChildReport?.isChildReport && !systemEnvelope,
  );
  const effectiveRollbackEditTurnIndex = rollbackEditTurnIndex ?? editingTurn?.turnIndex ?? null;
  const rollbackPreviewState = getTurnRollbackPreviewState(
    turn.turnIndex,
    effectiveRollbackEditTurnIndex,
    isCurrentSegment && !readOnly,
  );
  const isEditingThisTurn = rollbackPreviewState === "editing_target";
  const isQueuedForRollback = rollbackPreviewState === "will_rollback";
  const isStreamingThisTurn =
    isCurrentSegment && liveAttachesToLastTurn && turn.turnIndex === lastTurnIndex;

  const isStreamingLiveTextNow = Boolean(isStreamingThisTurn && liveText.trim().length > 0);
  const effectiveStreamingElapsedMs = isStreamingThisTurn ? runningElapsedMs : 0;
  const phasedTimeline = useMemo(
    () =>
      buildPhasedChronologicalBlocks(turn, turnEvents, {
        isStreamingLiveText: isStreamingLiveTextNow,
        streamingElapsedMs: effectiveStreamingElapsedMs,
      }),
    [turn, turnEvents, isStreamingLiveTextNow, effectiveStreamingElapsedMs],
  );
  const chronologicalBlocks = phasedTimeline.blocks;
  const { inlineChronologicalBlocks, postSummaryDecisionBlocks } = useMemo(() => {
    const inline: Exclude<(typeof chronologicalBlocks)[number], { kind: "decision" }>[] = [];
    const post: Extract<(typeof chronologicalBlocks)[number], { kind: "decision" }>[] = [];
    for (let i = 0; i < chronologicalBlocks.length; i++) {
      const block = chronologicalBlocks[i]!;
      if (block.kind === "decision") post.push(block);
      else inline.push(block);
    }
    return { inlineChronologicalBlocks: inline, postSummaryDecisionBlocks: post };
  }, [chronologicalBlocks]);
  const extractedFinal = useMemo(
    () => (turn.assistantFinal ? extractQuickReplyOptions(turn.assistantFinal.finalText) : null),
    [turn.assistantFinal],
  );
  const hasSettledFinalText = Boolean(
    turn.assistantFinal && extractedFinal && extractedFinal.cleanedMarkdown.trim().length > 0,
  );
  const hasSettledFinalArtifacts = Boolean(
    turn.assistantFinal?.artifacts && turn.assistantFinal.artifacts.length > 0,
  );
  const isEmptySettledFinal = Boolean(
    !isStreamingThisTurn &&
      turn.assistantFinal &&
      !hasSettledFinalText &&
      !hasSettledFinalArtifacts &&
      !turn.error &&
      !turn.cancelled,
  );
  const policyRejections = turn.assistantFinal?.policyRejections ?? [];
  const hasErroredTools = turn.tools.some((t) => Boolean(t.isError));
  const emptyDiagnosticKind: "policy_rejection" | "tool_error" | "empty" =
    policyRejections.length > 0
      ? "policy_rejection"
      : hasErroredTools
        ? "tool_error"
        : "empty";
  const showQuickReplies = Boolean(
    isCurrentSegment &&
      !readOnly &&
      extractedFinal &&
      extractedFinal.options.length > 0 &&
      turn.turnIndex === latestFinalTurnIndex &&
      !isRunning,
  );

  const turnSubagentLanes = useMemo(
    () => groupSubagentToolSteps(turn.tools, turn.subagents).lanes,
    [turn.tools, turn.subagents],
  );

  const matchedRaces = useMemo(() => {
    if (!isCurrentSegment || parentRaces.length === 0) return [];
    const turnRaceIds = new Set<string>();
    for (let i = 0; i < turnEvents.length; i++) {
      collectRaceIdsFromValue(turnEvents[i]!.payload, turnRaceIds);
    }
    const isLatestTurn = lastTurnIndex !== null && turn.turnIndex === lastTurnIndex;
    const turnStartMs = turn.userEvent?.createdAt ?? 0;
    return parentRaces.filter((r) => {
      if (turnRaceIds.has(r.id)) return true;
      if (isLatestTurn && r.createdAt >= turnStartMs - 5_000) {
        return true;
      }
      return false;
    });
  }, [isCurrentSegment, parentRaces, turnEvents, lastTurnIndex, turn.turnIndex, turn.userEvent?.createdAt]);

  const hasAssistantShell = Boolean(
    turn.thinkingText ||
      turn.tools.length > 0 ||
      turnSubagentLanes.length > 0 ||
      (turn.narrationSegments?.length ?? 0) > 0 ||
      (turn.failovers?.length ?? 0) > 0 ||
      (turn.acpExtensions?.length ?? 0) > 0 ||
      turn.delegations.length > 0 ||
      turn.approvals.length > 0 ||
      (turn.takeovers?.length ?? 0) > 0 ||
      (turn.decisions?.length ?? 0) > 0 ||
      turn.assistantFinal ||
      turn.error ||
      turn.cancelled ||
      isStreamingThisTurn,
  );

  const assistantHeaderTime =
    turn.assistantFinal?.createdAt ??
    turnEvents.find((e) => e.kind !== "user_msg" && e.kind !== "child_report")?.createdAt;

  const shouldRenderUserAsMarkdown = Boolean(
    bubbleSource &&
      (bubbleSource.kind === "delegation" ||
        bubbleSource.kind === "channel" ||
        (parsedChannel &&
          /(?:^|\n)(?:#{1,6}\s+|```|[-*]\s+|\d+\.\s+)|\*\*[^*]+\*\*/.test(parsedChannel.body))),
  );
  const shouldCollapseUserBubble = Boolean(
    bubbleSource && (bubbleSource.kind === "delegation" || bubbleSource.kind === "channel"),
  );

  const copyPrefix = `${segmentSessionId}_`;
  const noticeOnly = isNoticeOnlyTurn(turn);

  return (
    <div
      data-turn-index={isCurrentSegment && !noticeOnly ? turn.turnIndex : undefined}
      data-rollback-preview={rollbackPreviewState}
      data-outline-flash={isOutlineFlashed ? "true" : undefined}
      className={isOutlineFlashed ? "nous-turn-outline-flash" : undefined}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 10,
        borderRadius: 12,
        padding: isHighlighted ? 8 : 0,
        background: isHighlighted ? "var(--accent-soft)" : undefined,
        opacity: isQueuedForRollback ? 0.44 : 1,
        filter: isQueuedForRollback ? "saturate(0.6)" : undefined,
        transition: "background-color 300ms ease, opacity 180ms ease, filter 180ms ease",
      }}
    >
      {isQueuedForRollback && (
        <div
          data-testid="turn-rollback-preview-badge"
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 5,
            alignSelf: "flex-start",
            padding: "2px 8px",
            borderRadius: 999,
            border: "1px dashed var(--status-warn)",
            background: "color-mix(in srgb, var(--status-warn) 10%, var(--bg-subtle))",
            color: "var(--status-warn)",
            fontSize: 11,
            fontWeight: 600,
          }}
        >
          <RotateCcw size={11} />
          <span>第 {turn.turnIndex} 轮 · 发送后将被回退</span>
        </div>
      )}

      {/* Grouped Child Report Cards (final summary + collapsible heartbeats + safe Markdown truncation — PR-B-3 #3) */}
      {groupedChildReports.map((rep) => {
        const focusBotId = resolveBotIdForChildReport(rep);
        return (
          <ChildReportCard
            key={rep.key}
            report={rep}
            childSession={rep.childSessionId ? childSessionById.get(rep.childSessionId) : undefined}
            theme={theme}
            onOpenChildSession={(cid) =>
              onOpenInspector("child", {
                childSessionId: cid,
                ...(focusBotId ? { focusBotId } : {}),
              })
            }
            onOpenFile={onOpenFile}
            linkContext={linkContext}
          />
        );
      })}

      {/* Built-In Synthetic System Turn Card (full-rail calm card, never a right-aligned human bubble) */}
      {turn.userEvent && systemEnvelope ? (
        <SystemEventCard
          envelope={systemEnvelope}
          turnIndex={turn.turnIndex}
          createdAt={turn.userEvent.createdAt}
          eventId={turn.userEvent.eventId}
          theme={theme}
          copyKey={`${copyPrefix}u_${turn.turnIndex}`}
          copiedKey={copiedKey}
          onCopyText={onCopyText}
          onOpenFile={onOpenFile}
          linkContext={linkContext}
        />
      ) : null}

      {/* Human / Delegation / Channel-Bridge User Bubble (PR-B-3 #2) */}
      {turn.userEvent && parsedChannel && !legacyChildReport?.isChildReport && !systemEnvelope ? (
        <div className="nous-user-turn-group" data-testid="user-turn-group">
          <div
            data-testid="user-message-bubble"
            data-source-kind={bubbleSource?.kind ?? "human"}
            data-editing-in-composer={isEditingThisTurn ? "true" : undefined}
            style={{
              maxWidth: "88%",
              background: "var(--bg-user-bubble)",
              border: isEditingThisTurn
                ? "1.5px solid var(--status-warn)"
                : "1px solid var(--border-hairline)",
              borderRadius: "14px 14px 4px 14px",
              padding: "10px 14px",
              boxShadow: isEditingThisTurn
                ? "0 0 0 2px color-mix(in srgb, var(--status-warn) 18%, transparent)"
                : undefined,
            }}
          >
            {(bubbleSource?.badgeLabel || isEditingThisTurn) && (
              <div style={{ marginBottom: 6, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                {bubbleSource?.badgeLabel && (
                  <span
                    className={`ui-badge ${bubbleSource.kind === "delegation" ? "ui-badge-accent" : ""}`}
                    style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
                  >
                    {bubbleSource.kind === "delegation" ? (
                      <Sparkles size={11} />
                    ) : (
                      <MessageSquareShare size={11} />
                    )}
                    <span>{bubbleSource.badgeLabel}</span>
                  </span>
                )}
                {isEditingThisTurn && (
                  <span
                    data-testid="turn-editing-in-composer-badge"
                    className="ui-badge ui-badge-warn"
                    style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
                  >
                    <Pencil size={10} />
                    <span>正在底部输入框编辑</span>
                  </span>
                )}
              </div>
            )}

            <CollapsibleUserMessageBody
              body={parsedChannel.body}
              eventId={turn.userEvent.eventId}
              theme={theme}
              renderAsMarkdown={shouldRenderUserAsMarkdown}
              defaultCollapsedIfLong={shouldCollapseUserBubble}
              onOpenFile={onOpenFile}
              linkContext={linkContext}
            />
            {parsedChannel.quotedMessage && (
              <QuotedChannelMessageBlock quoted={parsedChannel.quotedMessage} />
            )}
            {parsedChannel.bridgeContext && (
              <ChannelBridgeContextToggle context={parsedChannel.bridgeContext} />
            )}

            {turn.userEvent.artifacts.length > 0 && (
              <ArtifactGallery
                artifacts={turn.userEvent.artifacts}
                hubUrl={hubUrl}
                align="start"
              />
            )}
          </div>

          <div
            className="nous-turn-footer-row nous-user-turn-footer"
            data-testid="user-turn-footer"
          >
            <span
              className="nous-turn-micro-actions"
              data-testid="user-turn-micro-actions"
              data-force-visible={
                isBookmarked || copiedKey === `${copyPrefix}u_${turn.turnIndex}` ? "true" : undefined
              }
            >
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                style={{ height: 20, padding: "0 5px", fontSize: 11 }}
                onClick={() =>
                  void onCopyText(`${copyPrefix}u_${turn.turnIndex}`, parsedChannel.body)
                }
                title="复制提问"
              >
                {copiedKey === `${copyPrefix}u_${turn.turnIndex}` ? (
                  <Check size={11} />
                ) : (
                  <Copy size={11} />
                )}
              </button>
              {onSaveAsTemplate && parsedChannel.body.trim().length > 0 && (
                <button
                  type="button"
                  data-testid="save-as-template-btn"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  style={{ height: 20, padding: "0 5px", fontSize: 11 }}
                  onClick={() => onSaveAsTemplate(parsedChannel.body)}
                  title="将此消息存为可复用提示词模板"
                >
                  <BookmarkPlus size={11} />
                  <span>存为模板</span>
                </button>
              )}
              {onQuickCapture && parsedChannel.body.trim() && (
                <button
                  type="button"
                  data-testid="user-quick-capture-btn"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  style={{ height: 20, padding: "0 5px", fontSize: 11 }}
                  onClick={() =>
                    onQuickCapture(
                      buildQuickCapturePrefillFromChatMessage({
                        text: parsedChannel.body,
                        role: "user",
                        sessionId: segmentSessionId,
                        botId: session.botId,
                        projectId: session.projectId,
                      }),
                    )
                  }
                  title="一键沉淀为 L4 现态记忆或 L2 硬红线提案"
                >
                  <Brain size={11} />
                  <span>记住 / 提红线</span>
                </button>
              )}
              {isCurrentSegment && onToggleBookmark && (
                <button
                  type="button"
                  data-testid={`turn-bookmark-btn-${turn.turnIndex}`}
                  data-bookmarked={isBookmarked ? "true" : "false"}
                  aria-pressed={isBookmarked}
                  aria-label={
                    isBookmarked ? `取消第 ${turn.turnIndex} 轮星标` : `星标第 ${turn.turnIndex} 轮`
                  }
                  className="ui-btn ui-btn-ghost ui-btn-xs nous-turn-bookmark-btn"
                  onClick={() => onToggleBookmark(turn.turnIndex)}
                  title={isBookmarked ? "取消星标此轮" : "星标收藏此轮"}
                >
                  <Star
                    size={11.5}
                    fill={isBookmarked ? "currentColor" : "none"}
                    strokeWidth={isBookmarked ? 2 : 1.75}
                  />
                </button>
              )}
              {!readOnly && !isRunning && !isEditingThisTurn && (
                <button
                  type="button"
                  data-testid="edit-resend-turn-btn"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  disabled={sending || rollingBackTurn !== null}
                  style={{ height: 20, padding: "0 5px", fontSize: 11 }}
                  onClick={() => {
                    if (onStartRollbackEdit) {
                      onStartRollbackEdit({
                        turnIndex: turn.turnIndex,
                        text: parsedChannel.body,
                        artifacts: turn.userEvent?.artifacts ?? [],
                      });
                    } else {
                      setEditingTurn?.({ turnIndex: turn.turnIndex, text: parsedChannel.body });
                    }
                  }}
                  title="回填至底部主输入框编辑并重发（完整支持附件、模型与快捷键）"
                >
                  <Pencil size={11} />
                  <span>编辑重发</span>
                </button>
              )}
              {!readOnly && !isRunning && onRollbackOnlyTurn && (
                <button
                  type="button"
                  data-testid="rollback-only-turn-btn"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  disabled={sending || rollingBackTurn !== null}
                  style={{ height: 20, padding: "0 5px", fontSize: 11 }}
                  onClick={() => onRollbackOnlyTurn(turn.turnIndex)}
                  title="仅回退此轮及后续对话（可选将撤回消息回填至输入框）"
                >
                  <RotateCcw size={11} />
                  <span>仅回退</span>
                </button>
              )}
              {isCurrentSegment &&
                onForkFromTurn &&
                canForkSessionAtTurn({ session, turnIndex: turn.turnIndex }) && (
                  <>
                    <button
                      type="button"
                      data-testid="fork-from-turn-btn"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      disabled={forking}
                      style={{ height: 20, padding: "0 5px", fontSize: 11, color: "var(--accent-delegation)" }}
                      onClick={() => onForkFromTurn(turn.turnIndex)}
                      title="从此轮无损分叉新会话 (Fork from here — 保留当前会话不变)"
                    >
                      <GitFork size={11} />
                      <span>从此分叉</span>
                    </button>
                    <button
                      type="button"
                      data-testid="fork-to-race-turn-btn"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      disabled={forking}
                      style={{ height: 20, padding: "0 5px", fontSize: 11, color: "var(--accent-primary)" }}
                      onClick={() =>
                        dispatchOpenBroadcastModal({
                          mode: "same_bot",
                          forkSource: {
                            sessionId: session.id,
                            atTurn: turn.turnIndex,
                            title: session.title,
                            botId: session.botId,
                            projectId: session.projectId,
                            workstreamId: session.workstreamId,
                            hasGitWorkspace: Boolean(session.worktreePath || session.projectId),
                            provider: session.provider,
                            model: session.model,
                            effort: session.effort,
                          },
                        })
                      }
                      title="从此轮分叉为多路独立 Worktree 并发赛马 (Fork-to-Race)"
                    >
                      <Swords size={11} />
                      <span>分叉赛马</span>
                    </button>
                  </>
                )}
            </span>
            <span className="nous-user-turn-meta" data-testid="user-turn-meta">
              <span>第 {turn.turnIndex} 轮</span>
              <span className="mono">{turn.userEvent.permissionLevel}</span>
              {turn.userEvent.createdAt > 0 && (
                <span className="mono">{formatClockTime(turn.userEvent.createdAt)}</span>
              )}
            </span>
          </div>
        </div>
      ) : null}

      {/* Live Steer Interjections */}
      {turn.steers.map((st) => {
        const isRecovered = st.status === "recovered";
        const isQueued = st.status === "queued";
        const statusLabel = isRecovered
          ? "中断后已自动补发"
          : isQueued
            ? "排队中"
            : "已送达";
        return (
          <div
            key={st.eventId}
            data-testid="turn-steer-pill"
            data-steer-status={st.status}
            style={{
              alignSelf: "flex-end",
              maxWidth: "80%",
              padding: "6px 11px",
              borderRadius: 10,
              background: isRecovered
                ? "color-mix(in srgb, var(--status-warn) 12%, var(--bg-subtle))"
                : "var(--accent-soft)",
              border: isRecovered
                ? "1px solid color-mix(in srgb, var(--status-warn) 34%, transparent)"
                : "1px solid transparent",
              color: isRecovered ? "var(--status-warn)" : "var(--accent-primary)",
              fontSize: 12.5,
              display: "flex",
              flexDirection: "column",
              gap: 4,
            }}
          >
            <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <Zap size={12} style={{ flexShrink: 0 }} />
              <span>中途纠偏：{st.text}</span>
              <span
                data-testid="turn-steer-status-badge"
                className={`ui-badge ${isRecovered ? "ui-badge-warn" : isQueued ? "ui-badge-info" : ""}`}
                style={{ fontSize: 10, flexShrink: 0 }}
              >
                {statusLabel}
              </span>
            </div>
            {st.artifacts && st.artifacts.length > 0 && (
              <ArtifactGallery
                artifacts={st.artifacts}
                hubUrl={hubUrl}
                align="start"
                compact={true}
              />
            )}
          </div>
        );
      })}

      {/* Unified Assistant Message Shell: Header FIRST, then chronological Thinking -> Tools/Narrations/Approvals -> Delegations -> Text (PR-B-3 #1) */}
      {hasAssistantShell && (
        <div
          data-testid="assistant-turn-shell"
          data-streaming={isStreamingThisTurn ? "true" : "false"}
          data-rollback-preview={isEditingThisTurn ? "response" : undefined}
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 9,
            opacity: isEditingThisTurn ? 0.44 : 1,
            filter: isEditingThisTurn ? "saturate(0.6)" : undefined,
            transition: "opacity 180ms ease, filter 180ms ease",
          }}
        >
          {isEditingThisTurn && (
            <div
              data-testid="turn-rollback-preview-badge"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                alignSelf: "flex-start",
                padding: "2px 8px",
                borderRadius: 999,
                border: "1px dashed var(--status-warn)",
                background: "color-mix(in srgb, var(--status-warn) 10%, var(--bg-subtle))",
                color: "var(--status-warn)",
                fontSize: 11,
                fontWeight: 600,
              }}
            >
              <RotateCcw size={11} />
              <span>发送后将被回退</span>
            </div>
          )}
          {/* Fixed Top Shell Header with SINGLE live indicator & SINGLE stopwatch */}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 7,
              fontSize: 12,
              color: "var(--text-muted)",
            }}
          >
            <span
              style={{
                width: 20,
                height: 20,
                borderRadius: 6,
                background: "var(--accent-soft)",
                color: "var(--accent-primary)",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                fontSize: 11,
                fontWeight: 700,
                flexShrink: 0,
              }}
            >
              {(bot?.name ?? "N").slice(0, 1).toUpperCase()}
            </span>
            <span style={{ fontWeight: 600, color: "var(--text-primary)" }}>
              {bot?.name ?? session.botId}
            </span>
            {assistantHeaderTime && assistantHeaderTime > 0 && (
              <span className="mono" style={{ fontSize: 11 }}>
                {formatClockTime(assistantHeaderTime)}
              </span>
            )}
            {isStreamingThisTurn ? (
              <ActiveLiveStopwatch
                sessionId={activeStreamSessionId}
                useLiveStore={useLiveStore}
                isRunning={isRunning}
                anchoredTurnStartMs={anchoredTurnStartMs}
                explicitElapsedMs={runningElapsedMs}
                liveStreamRateOverride={liveStreamRate}
              />
            ) : turnDurationMs > 0 ? (
              <span className="mono" style={{ fontSize: 11, fontVariantNumeric: "tabular-nums" }}>
                · 耗时 {formatDurationHuman(turnDurationMs)}
              </span>
            ) : null}
            {!hasUserBubble && isCurrentSegment && onToggleBookmark && (
              <button
                type="button"
                data-testid={`turn-bookmark-btn-${turn.turnIndex}`}
                data-bookmarked={isBookmarked ? "true" : "false"}
                aria-pressed={isBookmarked}
                aria-label={
                  isBookmarked ? `取消第 ${turn.turnIndex} 轮星标` : `星标第 ${turn.turnIndex} 轮`
                }
                className="ui-btn ui-btn-ghost ui-btn-xs nous-turn-bookmark-btn"
                onClick={() => onToggleBookmark(turn.turnIndex)}
                title={isBookmarked ? "取消星标此轮" : "星标收藏此轮"}
              >
                <Star
                  size={11.5}
                  fill={isBookmarked ? "currentColor" : "none"}
                  strokeWidth={isBookmarked ? 2 : 1.75}
                />
              </button>
            )}
          </div>

          {/* 1. Thinking Block (leaf-isolated during active streaming to avoid 60fps parent re-renders) */}
          {isStreamingThisTurn ? (
            <ActiveLiveThinkingSlot
              sessionId={activeStreamSessionId}
              useLiveStore={useLiveStore}
              isRunning={isRunning}
              turn={turn}
              replayedLiveThinking={replayedLiveThinking}
              liveThinkingOverride={liveThinking}
              onLiveStreamFrame={onLiveStreamFrame}
            />
          ) : turn.thinkingText ? (
            <ThinkingBlock
              key="turn-thinking"
              text={turn.thinkingText}
              durationMs={turn.thinkingDurationMs}
              live={false}
            />
          ) : null}

          {/* 1b. Provider Auto-Failover Banners & ACP Extension Chips (v0.9.0 Wave 2A) */}
          {turn.failovers && turn.failovers.length > 0 && (
            <ProviderFailoverBanner items={turn.failovers} />
          )}
          {turn.acpExtensions && turn.acpExtensions.length > 0 && (
            <AcpExtensionChipList items={turn.acpExtensions} />
          )}

          {/* 2. Chronologically Interleaved Tool Groups, Phased Narration Segments, L2 Approval Cards & Browser Takeover Cards */}
          {inlineChronologicalBlocks.map((block) =>
            block.kind === "tools" ? (
              <ToolTimelineGroup
                key={block.key}
                tools={block.tools}
                suppressInlineSubagents={true}
              />
            ) : block.kind === "narration" ? (
              <div
                key={block.key}
                data-testid="phased-narration-segment"
                data-phase-index={block.phaseIndex}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                }}
              >
                <div
                  data-testid="phased-narration-anchor"
                  data-phase-kind="narration"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    fontSize: 11,
                    color: "var(--text-muted)",
                  }}
                >
                  <span
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 5,
                      padding: "2px 8px",
                      borderRadius: 999,
                      border: "1px solid var(--border-hairline)",
                      background: "var(--bg-subtle)",
                      fontWeight: 500,
                      whiteSpace: "nowrap",
                    }}
                  >
                    <Clock size={10} style={{ flexShrink: 0, color: "var(--accent-primary)" }} />
                    <span>{block.segment.phaseLabel || `阶段 ${block.phaseIndex}`}</span>
                    {block.anchor.combined && (
                      <span className="mono" style={{ fontSize: 10.5, color: "var(--text-faint)" }}>
                        · {block.anchor.combined}
                      </span>
                    )}
                  </span>
                  <span
                    aria-hidden="true"
                    style={{ flex: 1, height: 1, background: "var(--border-hairline)" }}
                  />
                </div>
                <div className="nous-assistant-body">
                  <MarkdownRenderer
                    content={block.segment.text}
                    eventId={`narr_${block.segment.id}`}
                    theme={theme}
                    onFileClick={onOpenFile}
                    linkContext={linkContext}
                  />
                </div>
              </div>
            ) : block.kind === "approval" ? (
              <StructuredApprovalCard
                key={block.key}
                approval={block.approval}
                isCancelled={Boolean(
                  block.approval.cancelled ||
                    block.approval.resolvedDecision === "cancelled" ||
                    turn.cancelled,
                )}
                onResolve={(id, decision) => void onResolveApproval(id, decision)}
                onViewActiveGrants={() => onOpenInspector("info")}
                onQuickCapture={
                  onQuickCapture
                    ? (appr, opts) =>
                        onQuickCapture(
                          buildQuickCapturePrefillFromApproval(
                            {
                              ...appr,
                              sessionId: segmentSessionId,
                              botId: session.botId,
                            },
                            { rejected: opts?.rejected, projectId: session.projectId },
                          ),
                        )
                    : undefined
                }
              />
            ) : (
              <BrowserTakeoverCard
                key={block.key}
                hubUrl={hubUrl}
                takeover={block.takeover}
                liveOverrideStatus={liveTakeoverStatusById.get(block.takeover.takeoverId)}
                nodeLabel={
                  block.takeover.nodeId
                    ? (() => {
                        const targetNode = nodeById.get(block.takeover.nodeId);
                        return targetNode ? formatNodeDisplay(targetNode) : block.takeover.nodeId;
                      })()
                    : undefined
                }
                cancelling={cancellingTakeoverId === block.takeover.takeoverId}
                onTakeover={onOpenBrowserTakeover}
                onCancel={(id) => void onCancelTakeover(id)}
              />
            ),
          )}

          {/* 2b. First-Class Turn-Level Concurrent Subagent Orchestration Block */}
          {turnSubagentLanes.length > 0 && (
            <SubagentSwimlanes
              lanes={turnSubagentLanes}
              sessionId={segmentSessionId}
              hubUrl={hubUrl}
              theme={theme}
              onOpenFile={onOpenFile}
              linkContext={linkContext}
            />
          )}

          {/* 2c. Inline Live Multi-Lane Race Cards triggered by this turn (MCP or CLI --parent-session) */}
          {matchedRaces.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {matchedRaces.map((race) => (
                <RaceSwimlaneCard
                  key={race.id}
                  race={race}
                  onOpenSession={onOpenSession}
                />
              ))}
            </div>
          )}

          {/* 3. Compact 2-Column Delegation Cards (hides raw internal IDs & 0 tokens) */}
          {turn.delegations.length > 0 && (
            <div
              className="nous-delegation-grid"
              data-testid="delegation-cards-grid"
              data-multi={turn.delegations.length >= 2 ? "true" : "false"}
            >
              {turn.delegations.map((child) => {
                const childBot = botById.get(child.botId);
                const childNode = nodeById.get(child.nodeId);
                const childMeta = getSessionStatusMeta(child.status);
                const botDisplayName =
                  childBot?.name || sanitizeInternalIds(child.botId) || "协作成员";
                const rawTitle = getSessionDisplayTitle(child, childBot?.name);
                const cleanTitle = sanitizeInternalIds(rawTitle) || `${botDisplayName} 子任务`;
                const totalTokens = child.totalInputTokens + child.totalOutputTokens;
                const elapsedMs =
                  child.updatedAt > child.createdAt ? child.updatedAt - child.createdAt : 0;
                const stepCount = child.stepCount ?? 0;
                const metaParts: string[] = [];
                if (stepCount > 0) {
                  metaParts.push(`${stepCount} 步`);
                } else if (child.turnCount > 0) {
                  metaParts.push(`${child.turnCount} 轮`);
                }
                if (elapsedMs > 0) {
                  metaParts.push(formatDurationHuman(elapsedMs));
                }
                if (totalTokens > 0) {
                  metaParts.push(`${formatCompactNumber(totalTokens)} tokens`);
                }
                const nodeDisplay = childNode ? formatNodeDisplay(childNode) : "";

                return (
                  <div
                    key={child.id}
                    className="nous-delegation-card"
                    data-testid="delegation-sub-card"
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        minWidth: 0,
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 6,
                          fontSize: 12.5,
                          fontWeight: 600,
                          minWidth: 0,
                          flex: 1,
                        }}
                      >
                        <span className={`status-dot ${childMeta.dotClass}`} />
                        <Sparkles size={12.5} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
                        <span
                          style={{
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                          title={botDisplayName}
                        >
                          {botDisplayName}
                        </span>
                      </div>
                      <span
                        className={`ui-badge ${childMeta.badgeClass}`}
                        style={{ fontSize: 10.5, flexShrink: 0 }}
                      >
                        {childMeta.shortLabel}
                      </span>
                    </div>

                    <div
                      style={{
                        fontSize: 12.5,
                        color: "var(--text-primary)",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                      title={cleanTitle}
                    >
                      {cleanTitle}
                    </div>

                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        fontSize: 11,
                        color: "var(--text-muted)",
                      }}
                    >
                      <span
                        className="mono"
                        style={{
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                          minWidth: 0,
                          fontVariantNumeric: "tabular-nums",
                        }}
                      >
                        {[...metaParts, nodeDisplay].filter(Boolean).join(" · ") || "已派发"}
                      </span>
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-xs"
                        style={{ flexShrink: 0, height: 22, padding: "0 7px" }}
                        onClick={() =>
                          onOpenInspector("child", {
                            childSessionId: child.id,
                            focusBotId: child.botId,
                          })
                        }
                      >
                        查看详情
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* 4. Assistant Text (stable in-place Markdown handoff from live streaming -> persisted final) */}
          {phasedTimeline.shouldShowFinalPhaseAnchor &&
            ((isStreamingThisTurn && liveText.trim().length > 0) ||
              (!isStreamingThisTurn &&
                Boolean(turn.assistantFinal) &&
                (hasSettledFinalText || hasSettledFinalArtifacts))) && (
              <div
                key="turn-final-phase-anchor"
                data-testid="phased-narration-anchor"
                data-phase-kind={isStreamingThisTurn ? "streaming" : "final"}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  height: 24,
                  minHeight: 24,
                  fontSize: 11,
                  lineHeight: "16px",
                  color: "var(--text-muted)",
                }}
              >
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                    height: 24,
                    padding: "0 8px",
                    borderRadius: 999,
                    border: "1px solid var(--border-hairline)",
                    background: "var(--bg-subtle)",
                    fontWeight: 500,
                    whiteSpace: "nowrap",
                    boxSizing: "border-box",
                  }}
                >
                  <Clock size={10} style={{ flexShrink: 0, color: "var(--accent-primary)" }} />
                  <span>
                    {isStreamingThisTurn
                      ? "正在回复"
                      : phasedTimeline.narrationCount > 0
                        ? "最终答复"
                        : "阶段回复"}
                  </span>
                  {!isStreamingThisTurn && phasedTimeline.finalPhaseAnchor?.combined && (
                    <span className="mono" style={{ fontSize: 10.5, color: "var(--text-faint)" }}>
                      · {phasedTimeline.finalPhaseAnchor.combined}
                    </span>
                  )}
                  {phasedTimeline.toolBurstCount >= 2 && (
                    <span className="mono" style={{ fontSize: 10.5, color: "var(--text-faint)" }}>
                      · {phasedTimeline.toolBurstCount} 组工具后
                    </span>
                  )}
                </span>
                <span
                  aria-hidden="true"
                  style={{ flex: 1, height: 1, background: "var(--border-hairline)" }}
                />
              </div>
            )}

          {isStreamingThisTurn ? (
            <ActiveLiveBodySlot
              sessionId={activeStreamSessionId}
              segmentSessionId={segmentSessionId}
              useLiveStore={useLiveStore}
              isRunning={isRunning}
              turn={turn}
              botName={bot?.name ?? "Agent"}
              hasChronologicalBlocks={chronologicalBlocks.length > 0}
              theme={theme}
              onOpenFile={onOpenFile}
              linkContext={linkContext}
              replayedLiveThinking={replayedLiveThinking}
              liveTextOverride={liveText}
              liveThinkingOverride={liveThinking}
              onLiveStreamFrame={onLiveStreamFrame}
            />
          ) : !isStreamingThisTurn && turn.assistantFinal && extractedFinal && hasSettledFinalText ? (
            <div key="turn-assistant-body" className="nous-assistant-body">
              <MarkdownRenderer
                content={extractedFinal.cleanedMarkdown}
                eventId={`turn_${segmentSessionId}_${turn.turnIndex}`}
                theme={theme}
                onFileClick={onOpenFile}
                linkContext={linkContext}
              />
            </div>
          ) : isEmptySettledFinal ? (
            <div
              key="turn-empty-diagnostic"
              data-testid="empty-turn-diagnostic-card"
              data-diagnostic-kind={emptyDiagnosticKind}
              style={{
                display: "flex",
                flexDirection: "column",
                gap: 7,
                padding: "10px 13px",
                borderRadius: 10,
                border:
                  emptyDiagnosticKind === "empty"
                    ? "1px solid var(--border-hairline)"
                    : "1px solid color-mix(in srgb, var(--status-warn) 34%, var(--border-hairline))",
                background:
                  emptyDiagnosticKind === "empty"
                    ? "var(--bg-subtle)"
                    : "color-mix(in srgb, var(--status-warn) 7%, var(--bg-subtle))",
                color: "var(--text-secondary)",
                fontSize: 12.5,
                lineHeight: 1.55,
              }}
            >
              {emptyDiagnosticKind === "policy_rejection" ? (
                <>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 7,
                      color: "var(--status-warn)",
                      fontWeight: 600,
                    }}
                  >
                    <ShieldAlert size={14} style={{ flexShrink: 0 }} />
                    <span>触发安全策略拦截，本轮提前结束且未返回正文回复</span>
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    {policyRejections.map((rej, idx) => (
                      <div
                        key={`${rej.reason}_${rej.timestamp ?? idx}_${idx}`}
                        data-testid="empty-turn-policy-rejection-item"
                        style={{
                          display: "flex",
                          flexDirection: "column",
                          gap: 3,
                          padding: "6px 9px",
                          borderRadius: 8,
                          background: "var(--bg-surface)",
                          border: "1px solid var(--border-hairline)",
                          fontSize: 12,
                        }}
                      >
                        <div
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 6,
                            flexWrap: "wrap",
                          }}
                        >
                          <span style={{ fontWeight: 600, color: "var(--text-primary)" }}>
                            {formatPolicyRejectionLabel(rej.reason)}
                          </span>
                          <span
                            className="mono"
                            style={{
                              fontSize: 10.5,
                              padding: "1px 6px",
                              borderRadius: 999,
                              background: "var(--bg-subtle)",
                              border: "1px solid var(--border-hairline)",
                              color: "var(--text-muted)",
                            }}
                          >
                            {rej.reason}
                          </span>
                          {rej.toolName && (
                            <span
                              className="mono"
                              style={{ fontSize: 10.5, color: "var(--text-faint)" }}
                            >
                              · {rej.toolName}
                            </span>
                          )}
                        </div>
                        {rej.summary && (
                          <div
                            className="mono"
                            style={{
                              fontSize: 11.5,
                              color: "var(--text-secondary)",
                              wordBreak: "break-word",
                            }}
                          >
                            {rej.summary}
                          </div>
                        )}
                        {rej.matchedPath && (
                          <div
                            className="mono"
                            style={{
                              fontSize: 11,
                              color: "var(--text-muted)",
                              wordBreak: "break-all",
                            }}
                          >
                            受保护路径：{rej.matchedPath}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                  <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                    你可以展开上方工具执行记录排查详情，或在调整指令与目录权限后点击下方「重试」。
                  </div>
                </>
              ) : emptyDiagnosticKind === "tool_error" ? (
                <>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 7,
                      color: "var(--status-warn)",
                      fontWeight: 600,
                    }}
                  >
                    <AlertTriangle size={14} style={{ flexShrink: 0 }} />
                    <span>本轮因工具执行报错提前结束，未返回正文回复</span>
                  </div>
                  <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                    你可以展开上方工具详情查看报错输出，或点击下方「重试」重新执行。
                  </div>
                </>
              ) : (
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 7,
                    color: "var(--text-muted)",
                    flexWrap: "wrap",
                  }}
                >
                  <Info size={14} style={{ flexShrink: 0 }} />
                  <span>本轮执行已结束，未返回正文内容</span>
                  {turn.assistantFinal?.stopReason && (
                    <span
                      className="mono"
                      style={{
                        fontSize: 10.5,
                        padding: "1px 6px",
                        borderRadius: 999,
                        background: "var(--bg-surface)",
                        border: "1px solid var(--border-hairline)",
                        color: "var(--text-faint)",
                      }}
                    >
                      {turn.assistantFinal.stopReason}
                    </span>
                  )}
                </div>
              )}
            </div>
          ) : null}

          {!isStreamingThisTurn && turn.assistantFinal && extractedFinal ? (
            <>
              {turn.assistantFinal.artifacts && turn.assistantFinal.artifacts.length > 0 && (
                <ArtifactGallery
                  artifacts={turn.assistantFinal.artifacts}
                  hubUrl={hubUrl}
                  align="start"
                />
              )}

              {/* Native Quick Reply Pills stripped from trailing `[OPTIONS: A | B | C]` (PR-B-3 #4) */}
              {showQuickReplies && (
                <div className="nous-quick-reply-bar" data-testid="quick-reply-bar">
                  {extractedFinal.options.map((opt) => (
                    <button
                      key={opt}
                      type="button"
                      data-testid="quick-reply-pill"
                      className="nous-quick-reply-pill"
                      disabled={sending || isRunning}
                      onClick={() => void onQuickReply(opt)}
                    >
                      <span>{opt}</span>
                    </button>
                  ))}
                </div>
              )}

              {/* Inline Per-Turn Diff Bar (Codex / T3 Code style) */}
              {turn.checkpoint && (
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 10,
                    flexWrap: "wrap",
                    padding: "7px 12px",
                    borderRadius: 10,
                    border: "1px solid var(--border-hairline)",
                    background: "var(--bg-subtle)",
                    fontSize: 12,
                  }}
                >
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <FolderGit2 size={14} color="var(--accent-teal)" style={{ flexShrink: 0 }} />
                    {turn.checkpoint.skippedUnchanged || turn.checkpoint.filesChanged === 0 ? (
                      <span style={{ color: "var(--text-secondary)" }}>
                        第 {turn.checkpoint.turnIndex} 轮快照已保存（无代码变动）
                      </span>
                    ) : (
                      <>
                        <span style={{ fontWeight: 500 }}>
                          {turn.checkpoint.filesChanged !== undefined
                            ? `变更 ${turn.checkpoint.filesChanged} 个文件`
                            : `第 ${turn.checkpoint.turnIndex} 轮代码快照`}
                        </span>
                        {turn.checkpoint.additions !== undefined && (
                          <span className="mono" style={{ color: "var(--status-ok)", fontWeight: 600 }}>
                            +{turn.checkpoint.additions}
                          </span>
                        )}
                        {turn.checkpoint.deletions !== undefined && (
                          <span className="mono" style={{ color: "var(--status-danger)", fontWeight: 600 }}>
                            -{turn.checkpoint.deletions}
                          </span>
                        )}
                      </>
                    )}
                    <span className="mono" style={{ fontSize: 11, color: "var(--text-faint)" }}>
                      {turn.checkpoint.commitOid.slice(0, 7)}
                    </span>
                  </div>

                  <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <button
                      type="button"
                      className="ui-btn ui-btn-xs"
                      onClick={() =>
                        onOpenInspector("diff", {
                          fromRef: turn.checkpoint!.prevRefName ?? "HEAD",
                          toRef: turn.checkpoint!.refName,
                          turnIndex: turn.checkpoint!.turnIndex,
                          diffMode: "checkpoint",
                        })
                      }
                    >
                      <GitCompare size={12} />
                      <span>查看 Diff</span>
                    </button>
                    {!readOnly && (
                      <button
                        type="button"
                        className="ui-btn ui-btn-xs"
                        disabled={rollingBackTurn !== null || isRunning || sending}
                        onClick={() => void onInlineRollback(turn.checkpoint!)}
                      >
                        <RotateCcw size={12} />
                        <span>
                          {rollingBackTurn === turn.checkpoint.turnIndex ? "回滚中..." : "从此轮回滚"}
                        </span>
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* Subtle Turn Telemetry & Hover / Focus-Within Micro-Toolbar */}
              <div
                className="nous-turn-footer-row"
                data-testid="assistant-turn-footer"
                style={{
                  fontSize: 11.5,
                  color: "var(--text-faint)",
                }}
              >
                {turn.usage && (() => {
                  const outputRate = computePureGenerationRate(
                    turn.usage.outputTokens,
                    turn.usage.generationMs,
                  );
                  const speedTooltip = formatTurnSpeedTooltip({
                    ttftMs: turn.usage.ttftMs,
                    generationMs: turn.usage.generationMs,
                    totalDurationMs: turnDurationMs > 0 ? turnDurationMs : undefined,
                  });
                  return (
                    <span
                      className="mono"
                      data-testid="turn-usage-telemetry"
                      title={speedTooltip}
                      style={{ fontVariantNumeric: "tabular-nums" }}
                    >
                      {formatCompactNumber(turn.usage.inputTokens)} in ·{" "}
                      {formatCompactNumber(turn.usage.outputTokens)} out
                      {cacheHitPct > 0 ? ` · 缓存 ${cacheHitPct}%` : ""}
                      {outputRate !== null && (
                        <span data-testid="turn-output-rate">
                          {" "}· {formatGenerationRate(outputRate)}
                        </span>
                      )}
                    </span>
                  );
                })()}

                <span
                  className="nous-turn-micro-actions"
                  data-testid="assistant-turn-micro-actions"
                  data-force-visible={
                    copiedKey === `${copyPrefix}a_${turn.turnIndex}` ? "true" : undefined
                  }
                >
                  {hasSettledFinalText && (
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      onClick={() =>
                        void onCopyText(
                          `${copyPrefix}a_${turn.turnIndex}`,
                          extractedFinal.cleanedMarkdown,
                        )
                      }
                    >
                      {copiedKey === `${copyPrefix}a_${turn.turnIndex}` ? (
                        <Check size={12} />
                      ) : (
                        <Copy size={12} />
                      )}
                      <span>
                        {copiedKey === `${copyPrefix}a_${turn.turnIndex}` ? "已复制" : "复制"}
                      </span>
                    </button>
                  )}

                  {hasSettledFinalText && onQuickCapture && (
                    <button
                      type="button"
                      data-testid="assistant-quick-capture-btn"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      onClick={() =>
                        onQuickCapture(
                          buildQuickCapturePrefillFromChatMessage({
                            text: extractedFinal.cleanedMarkdown,
                            role: "assistant",
                            sessionId: segmentSessionId,
                            botId: session.botId,
                            projectId: session.projectId,
                          }),
                        )
                      }
                      title="将此回复要点一键沉淀为 L4 现态记忆或 L2 硬红线提案"
                    >
                      <Brain size={11} />
                      <span>记住 / 提红线</span>
                    </button>
                  )}

                  {!readOnly && !isRunning && parsedChannel && (
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      disabled={sending || rollingBackTurn !== null}
                      onClick={() =>
                        void onRollbackAndResend(
                          turn.turnIndex,
                          parsedChannel.body,
                          "重试",
                          turn.userEvent?.artifacts,
                        )
                      }
                      title="回退本轮并重新生成回复"
                    >
                      <RefreshCw size={11} />
                      <span>重试</span>
                    </button>
                  )}

                  {isCurrentSegment &&
                    onForkFromTurn &&
                    canForkSessionAtTurn({ session, turnIndex: turn.turnIndex }) && (
                      <>
                        <button
                          type="button"
                          data-testid="assistant-fork-from-turn-btn"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          disabled={forking}
                          style={{ color: "var(--accent-delegation)" }}
                          onClick={() => onForkFromTurn(turn.turnIndex)}
                          title="从此轮无损分叉新会话 (Fork from here — 保留原会话不受影响)"
                        >
                          <GitFork size={11} />
                          <span>从此分叉</span>
                        </button>
                        <button
                          type="button"
                          data-testid="assistant-fork-to-race-turn-btn"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          disabled={forking}
                          style={{ color: "var(--accent-primary)" }}
                          onClick={() =>
                            dispatchOpenBroadcastModal({
                              mode: "same_bot",
                              forkSource: {
                                sessionId: session.id,
                                atTurn: turn.turnIndex,
                                title: session.title,
                                botId: session.botId,
                                projectId: session.projectId,
                                workstreamId: session.workstreamId,
                                hasGitWorkspace: Boolean(session.worktreePath || session.projectId),
                                provider: session.provider,
                                model: session.model,
                                effort: session.effort,
                              },
                            })
                          }
                          title="从此轮分叉为多路赛马 (Fork-to-Race)"
                        >
                          <Swords size={11} />
                          <span>分叉赛马</span>
                        </button>
                      </>
                    )}
                </span>
              </div>
            </>
          ) : null}

          {/* 5. Post-Summary Decision Cards rendered BELOW assistant_final so long summaries never push pending cards above the fold */}
          {postSummaryDecisionBlocks.length > 0 && (
            <div
              data-testid="turn-post-summary-decisions"
              style={{ display: "flex", flexDirection: "column", gap: 9 }}
            >
              {postSummaryDecisionBlocks.map((block) => (
                <DecisionCard
                  key={block.key}
                  theme={theme}
                  busy={busyDecisionId === block.decision.decisionId}
                  decision={{
                    id: block.decision.decisionId,
                    sessionId: segmentSessionId,
                    title: block.decision.title,
                    contextMd: block.decision.contextMd,
                    question: block.decision.question,
                    options: block.decision.options,
                    multiSelect: block.decision.multiSelect,
                    allowCustomText: block.decision.allowCustomText,
                    status:
                      liveDecisionById.get(block.decision.decisionId)?.status ??
                      block.decision.status,
                    selectedOptionIds: block.decision.selectedOptionIds,
                    selectedLabels: block.decision.selectedLabels,
                    customText: block.decision.customText,
                    answeredBy: block.decision.answeredBy,
                    createdAt: block.decision.createdAt,
                    answeredAt: block.decision.answeredAt,
                  }}
                  onAnswer={(id, payload) => void onAnswerDecision(id, payload)}
                  onDismiss={(id) => void onDismissDecision(id)}
                />
              ))}
            </div>
          )}

          {/* Cancelled Turn Notice (when no final text & no error) */}
          {turn.cancelled && !turn.assistantFinal && !turn.error && (
            <div
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 8,
                padding: "7px 11px",
                borderRadius: 10,
                background: "var(--bg-subtle)",
                border: "1px solid var(--border-hairline)",
                color: "var(--text-muted)",
                fontSize: 12.5,
                alignSelf: "flex-start",
              }}
            >
              <OctagonX size={13} />
              <span>本轮执行已中止</span>
              {!readOnly && !isRunning && parsedChannel && (
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  disabled={sending || rollingBackTurn !== null}
                  onClick={() =>
                    void onRollbackAndResend(
                      turn.turnIndex,
                      parsedChannel.body,
                      "重试",
                      turn.userEvent?.artifacts,
                    )
                  }
                >
                  <RefreshCw size={11} />
                  <span>重新执行</span>
                </button>
              )}
            </div>
          )}

          {/* Preserved Partial Output Streamed Before Error */}
          {!isStreamingThisTurn &&
            !turn.assistantFinal &&
            turn.error?.partialText &&
            turn.error.partialText.trim().length > 0 && (
              <div
                data-testid="turn-error-partial-text"
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                  padding: "10px 13px",
                  borderRadius: 10,
                  border:
                    "1px solid color-mix(in srgb, var(--status-warn) 30%, var(--border-hairline))",
                  background: "color-mix(in srgb, var(--status-warn) 5%, var(--bg-subtle))",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    flexWrap: "wrap",
                  }}
                >
                  <span
                    data-testid="turn-error-partial-badge"
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 5,
                      fontSize: 11.5,
                      fontWeight: 600,
                      color: "var(--status-warn)",
                    }}
                  >
                    <AlertTriangle size={12} style={{ flexShrink: 0 }} />
                    <span>异常中断前已输出内容（部分回复）</span>
                  </span>
                  <button
                    type="button"
                    data-testid="copy-partial-text-btn"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    onClick={() =>
                      void onCopyText(
                        `${copyPrefix}a_${turn.turnIndex}`,
                        turn.error!.partialText!,
                      )
                    }
                  >
                    {copiedKey === `${copyPrefix}a_${turn.turnIndex}` ? (
                      <Check size={12} />
                    ) : (
                      <Copy size={12} />
                    )}
                    <span>
                      {copiedKey === `${copyPrefix}a_${turn.turnIndex}` ? "已复制" : "复制"}
                    </span>
                  </button>
                </div>
                <div className="nous-assistant-body">
                  <MarkdownRenderer
                    content={turn.error.partialText}
                    eventId={`turn_partial_${segmentSessionId}_${turn.turnIndex}`}
                    theme={theme}
                    onFileClick={onOpenFile}
                    linkContext={linkContext}
                  />
                </div>
              </div>
            )}

          {/* Turn Error */}
          {turn.error && (
            <div
              data-testid="turn-error-banner"
              style={{
                padding: "10px 13px",
                borderRadius: 10,
                background: "var(--status-danger-bg)",
                color: "var(--status-danger)",
                fontSize: 12.5,
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
                flexWrap: "wrap",
              }}
            >
              <span>
                <strong>执行异常 ({turn.error.code})：</strong>
                {turn.error.message}
              </span>
              {!readOnly && !isRunning && parsedChannel && (
                <button
                  type="button"
                  className="ui-btn ui-btn-xs"
                  disabled={sending || rollingBackTurn !== null}
                  onClick={() =>
                    void onRollbackAndResend(
                      turn.turnIndex,
                      parsedChannel.body,
                      "重试",
                      turn.userEvent?.artifacts,
                    )
                  }
                >
                  <RefreshCw size={11} />
                  <span>重试</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Read-Only Cross-Session / External Wakeup Cancelled Notices (Zero Turn Overhead) */}
      {(turn.wakeupNotices?.length ?? 0) > 0 && (
        <div
          data-testid="wakeup-cancelled-notice-list"
          style={{ display: "flex", flexDirection: "column", gap: 6 }}
        >
          {turn.wakeupNotices!.map((notice) => {
            const sourceLabel =
              notice.cancelledBySessionTitle?.trim() ||
              (notice.cancelledBySessionId
                ? `${notice.cancelledBySessionId.slice(0, 14)}${notice.cancelledBySessionId.length > 14 ? "…" : ""}`
                : null);
            const showWakeupIdBadge =
              Boolean(notice.wakeupId) && notice.wakeupId !== notice.wakeupName;
            return (
              <div
                key={notice.eventId}
                data-testid="wakeup-cancelled-notice"
                data-wakeup-id={notice.wakeupId}
                role="note"
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 4,
                  padding: "8px 12px",
                  borderRadius: 10,
                  border: "1px dashed var(--border-hairline)",
                  background: "var(--bg-subtle)",
                  color: "var(--text-muted)",
                  fontSize: 12,
                  lineHeight: 1.5,
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    flexWrap: "wrap",
                  }}
                >
                  <BellOff
                    size={13}
                    style={{ flexShrink: 0, color: "var(--text-muted)" }}
                  />
                  <span style={{ fontWeight: 600, color: "var(--text-secondary)" }}>
                    定时唤醒已取消
                  </span>
                  <span
                    style={{
                      color: "var(--text-primary)",
                      fontWeight: 500,
                      wordBreak: "break-word",
                    }}
                  >
                    {notice.wakeupName}
                  </span>
                  {showWakeupIdBadge && (
                    <span
                      className="mono"
                      style={{
                        fontSize: 10.5,
                        padding: "1px 6px",
                        borderRadius: 999,
                        background: "var(--bg-surface)",
                        border: "1px solid var(--border-hairline)",
                        color: "var(--text-faint)",
                      }}
                    >
                      {notice.wakeupId}
                    </span>
                  )}
                  <span style={{ color: "var(--text-faint)" }}>·</span>
                  {notice.cancelledBySessionId ? (
                    onOpenSession ? (
                      <button
                        type="button"
                        data-testid="wakeup-cancelled-source-session"
                        className="ui-btn ui-btn-ghost ui-btn-xs"
                        style={{
                          height: 20,
                          padding: "0 6px",
                          fontSize: 11.5,
                          color: "var(--text-secondary)",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 3,
                        }}
                        onClick={() => onOpenSession(notice.cancelledBySessionId!)}
                        title={`跳转到取消来源会话 (${notice.cancelledBySessionId})`}
                      >
                        <span>由 {sourceLabel} 取消</span>
                        <ArrowUpRight size={11} />
                      </button>
                    ) : (
                      <span
                        data-testid="wakeup-cancelled-source-session"
                        style={{ color: "var(--text-secondary)" }}
                      >
                        由 {sourceLabel} 取消
                      </span>
                    )
                  ) : (
                    <span
                      data-testid="wakeup-cancelled-source-session"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      由外部操作取消
                    </span>
                  )}
                  {notice.cancelledAt > 0 && (
                    <span
                      className="mono"
                      style={{
                        marginLeft: "auto",
                        fontSize: 11,
                        color: "var(--text-faint)",
                        fontVariantNumeric: "tabular-nums",
                      }}
                    >
                      {formatClockTime(notice.cancelledAt)}
                    </span>
                  )}
                </div>
                {notice.reason && (
                  <div
                    data-testid="wakeup-cancelled-reason"
                    style={{
                      paddingLeft: 19,
                      fontSize: 11.5,
                      color: "var(--text-secondary)",
                      wordBreak: "break-word",
                    }}
                  >
                    原因：{notice.reason}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export const ConversationTurnBlock = memo(
  ConversationTurnBlockInner,
  areConversationTurnBlockPropsEqual,
);
