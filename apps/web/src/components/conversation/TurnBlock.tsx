import { useMemo, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FolderGit2,
  GitCompare,
  GitFork,
  Loader2,
  MessageSquareShare,
  OctagonX,
  Paperclip,
  Pencil,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Zap,
} from "lucide-react";
import {
  formatCompactNumber,
  formatNodeDisplay,
  getSessionDisplayTitle,
  type BotSummary,
  type BrowserTakeoverRecord,
  type DecisionRequestRecord,
  type DurableEventRecord,
  type NodeSummary,
  type SessionSummary,
  type UploadedArtifactRef,
} from "../../lib/api.js";
import type { BrowserTakeoverRouteParams } from "../../lib/browser-takeover-ux.js";
import {
  computeCacheHitPercent,
  extractQuickReplyOptions,
  formatDurationHuman,
  getSessionStatusMeta,
  parseChannelMessage,
  parseChildReport,
  type CheckpointSummary,
  type ConversationTurn,
} from "../../lib/chat-stream.js";
import { DecisionCard } from "../DecisionCard.js";
import { MarkdownRenderer } from "../MarkdownRenderer.js";
import { canForkSessionAtTurn } from "../../lib/rollback-ux.js";
import type { InspectorTab } from "../RightInspector.js";
import { BrowserTakeoverCard } from "./BrowserTakeoverCard.js";
import { ChildReportCard } from "./ChildReportCard.js";
import {
  buildChronologicalWorkBlocks,
  classifyUserBubbleSource,
  formatClockTime,
  groupChildReportsForTurn,
  type GroupedChildReport,
  type InspectorOpenContext,
} from "./helpers.js";
import { StructuredApprovalCard } from "./StructuredApprovalCard.js";
import {
  AcpExtensionChipList,
  ProviderFailoverBanner,
  ThinkingBlock,
  ToolTimelineGroup,
} from "./ToolTimelineGroup.js";

export function CollapsibleUserMessageBody({
  body,
  eventId,
  theme,
  renderAsMarkdown,
  defaultCollapsedIfLong,
  onOpenFile,
}: {
  body: string;
  eventId: string;
  theme: "light" | "dark";
  renderAsMarkdown: boolean;
  defaultCollapsedIfLong: boolean;
  onOpenFile?: (filePath: string) => void;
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
            />
          </div>
        ) : (
          <div style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", fontSize: 14, lineHeight: 1.65 }}>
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
  activeStreamSessionId: string;
  flashedTurn: number | null;
  editingTurn: { turnIndex: number; text: string } | null;
  setEditingTurn: (next: { turnIndex: number; text: string } | null) => void;
  liveAttachesToLastTurn: boolean;
  lastTurnIndex: number | null;
  latestFinalTurnIndex: number | null;
  isRunning: boolean;
  sending: boolean;
  rollingBackTurn: number | null;
  forking?: boolean;
  runningElapsedMs: number;
  liveText: string;
  liveThinking: string;
  copiedKey: string | null;
  cancellingTakeoverId: string | null;
  busyDecisionId: string | null;
  liveTakeoverStatusById: Map<string, BrowserTakeoverRecord["status"]>;
  liveDecisionById: Map<string, DecisionRequestRecord>;
  resolveBotIdForChildReport: (rep: GroupedChildReport) => string | undefined;
  onOpenInspector: (tab: InspectorTab, ctx?: InspectorOpenContext) => void;
  onOpenFile: (filePath: string) => void;
  onOpenBrowserTakeover?: (params: BrowserTakeoverRouteParams) => void;
  onCopyText: (key: string, text: string) => Promise<void>;
  onQuickReply: (optionText: string) => Promise<void>;
  onResolveApproval: (
    approvalId: string,
    decision: "allow_once" | "allow_session" | "reject",
  ) => Promise<void>;
  onCancelTakeover: (takeoverId: string) => Promise<void>;
  onAnswerDecision: (
    decisionId: string,
    payload: { selectedOptionIds?: string[]; customText?: string },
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

export function ConversationTurnBlock({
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
  activeStreamSessionId,
  flashedTurn,
  editingTurn,
  setEditingTurn,
  liveAttachesToLastTurn,
  lastTurnIndex,
  latestFinalTurnIndex,
  isRunning,
  sending,
  rollingBackTurn,
  forking = false,
  runningElapsedMs,
  liveText,
  liveThinking,
  copiedKey,
  cancellingTakeoverId,
  busyDecisionId,
  liveTakeoverStatusById,
  liveDecisionById,
  resolveBotIdForChildReport,
  onOpenInspector,
  onOpenFile,
  onOpenBrowserTakeover,
  onCopyText,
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
  const legacyChildReport = turn.userEvent ? parseChildReport(userRawText) : null;
  const parsedChannel =
    turn.userEvent && !legacyChildReport?.isChildReport
      ? parseChannelMessage(userRawText)
      : null;
  const bubbleSource =
    turn.userEvent && parsedChannel
      ? classifyUserBubbleSource(userRawText, parsedChannel, session, bots, turn.turnIndex)
      : null;

  const groupedChildReports = groupChildReportsForTurn([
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
  ]);

  const turnDurationMs =
    turn.userEvent && turn.assistantFinal
      ? Math.max(0, turn.assistantFinal.createdAt - turn.userEvent.createdAt)
      : 0;
  const cacheHitPct = turn.usage
    ? computeCacheHitPercent(turn.usage.inputTokens, turn.usage.cachedTokens)
    : 0;
  const isHighlighted = isCurrentSegment && flashedTurn === turn.turnIndex;
  const isEditingThisTurn =
    isCurrentSegment && !readOnly && editingTurn?.turnIndex === turn.turnIndex;
  const isStreamingThisTurn =
    isCurrentSegment && liveAttachesToLastTurn && turn.turnIndex === lastTurnIndex;

  const chronologicalBlocks = buildChronologicalWorkBlocks(turn, turnEvents);
  const extractedFinal = turn.assistantFinal
    ? extractQuickReplyOptions(turn.assistantFinal.finalText)
    : null;
  const showQuickReplies = Boolean(
    isCurrentSegment &&
      !readOnly &&
      extractedFinal &&
      extractedFinal.options.length > 0 &&
      turn.turnIndex === latestFinalTurnIndex &&
      !isRunning,
  );

  const hasAssistantShell = Boolean(
    turn.thinkingText ||
      turn.tools.length > 0 ||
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

  return (
    <div
      data-turn-index={isCurrentSegment ? turn.turnIndex : undefined}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 10,
        borderRadius: 12,
        padding: isHighlighted ? 8 : 0,
        background: isHighlighted ? "var(--accent-soft)" : undefined,
        transition: "background-color 300ms ease",
      }}
    >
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
          />
        );
      })}

      {/* Human / Delegation / Channel-Bridge User Bubble (PR-B-3 #2) */}
      {turn.userEvent && parsedChannel && !legacyChildReport?.isChildReport ? (
        <div
          data-testid="user-message-bubble"
          data-source-kind={bubbleSource?.kind ?? "human"}
          style={{
            alignSelf: "flex-end",
            maxWidth: "88%",
            minWidth: isEditingThisTurn ? "min(520px, 88%)" : undefined,
            background: "var(--bg-user-bubble)",
            border: "1px solid var(--border-hairline)",
            borderRadius: "14px 14px 4px 14px",
            padding: "10px 14px",
          }}
        >
          {bubbleSource?.badgeLabel && (
            <div style={{ marginBottom: 6, display: "flex", alignItems: "center", gap: 6 }}>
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
            </div>
          )}

          {isEditingThisTurn && editingTurn ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <textarea
                className="ui-textarea"
                rows={3}
                value={editingTurn.text}
                onChange={(e) =>
                  setEditingTurn({ turnIndex: turn.turnIndex, text: e.target.value })
                }
                autoFocus
              />
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                <button
                  type="button"
                  className="ui-btn ui-btn-xs"
                  onClick={() => setEditingTurn(null)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="ui-btn ui-btn-primary ui-btn-xs"
                  disabled={!editingTurn.text.trim() || sending || isRunning || rollingBackTurn !== null}
                  onClick={() =>
                    void onRollbackAndResend(
                      turn.turnIndex,
                      editingTurn.text,
                      "编辑重发",
                      turn.userEvent?.artifacts,
                    )
                  }
                >
                  回退并重发
                </button>
              </div>
            </div>
          ) : (
            <>
              <CollapsibleUserMessageBody
                body={parsedChannel.body}
                eventId={turn.userEvent.eventId}
                theme={theme}
                renderAsMarkdown={shouldRenderUserAsMarkdown}
                defaultCollapsedIfLong={shouldCollapseUserBubble}
                onOpenFile={onOpenFile}
              />
              {parsedChannel.bridgeContext && (
                <ChannelBridgeContextToggle context={parsedChannel.bridgeContext} />
              )}
            </>
          )}

          {turn.userEvent.artifacts.length > 0 && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
              {turn.userEvent.artifacts.map((art) => (
                <span key={art.artifactId} className="ui-badge">
                  <Paperclip size={11} />
                  {art.filename || art.mime}
                </span>
              ))}
            </div>
          )}

          <div
            style={{
              marginTop: 6,
              display: "flex",
              alignItems: "center",
              justifyContent: "flex-end",
              gap: 8,
              fontSize: 11,
              color: "var(--text-faint)",
              flexWrap: "wrap",
            }}
          >
            <span>第 {turn.turnIndex} 轮</span>
            <span className="mono">{turn.userEvent.permissionLevel}</span>
            {turn.userEvent.createdAt > 0 && (
              <span className="mono">{formatClockTime(turn.userEvent.createdAt)}</span>
            )}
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
            {!readOnly && !isRunning && !isEditingThisTurn && (
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                disabled={sending || rollingBackTurn !== null}
                style={{ height: 20, padding: "0 5px", fontSize: 11 }}
                onClick={() =>
                  setEditingTurn({ turnIndex: turn.turnIndex, text: parsedChannel.body })
                }
                title="从此轮编辑并重发 (Edit from Here — 将回滚后续对话)"
              >
                <Pencil size={11} />
                <span>编辑重发</span>
              </button>
            )}
            {isCurrentSegment &&
              onForkFromTurn &&
              canForkSessionAtTurn({ session, turnIndex: turn.turnIndex }) && (
                <button
                  type="button"
                  data-testid="fork-from-turn-btn"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  disabled={forking}
                  style={{ height: 20, padding: "0 5px", fontSize: 11, color: "#7c3aed" }}
                  onClick={() => onForkFromTurn(turn.turnIndex)}
                  title="从此轮无损分叉新会话 (Fork from here — 保留当前会话不变)"
                >
                  <GitFork size={11} />
                  <span>从此分叉</span>
                </button>
              )}
          </div>
        </div>
      ) : null}

      {/* Live Steer Interjections */}
      {turn.steers.map((st) => (
        <div
          key={st.eventId}
          style={{
            alignSelf: "flex-end",
            maxWidth: "80%",
            padding: "6px 11px",
            borderRadius: 10,
            background: "var(--accent-soft)",
            color: "var(--accent-primary)",
            fontSize: 12.5,
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
          }}
        >
          <Zap size={12} style={{ flexShrink: 0 }} />
          <span>中途纠偏：{st.text}</span>
        </div>
      ))}

      {/* Unified Assistant Message Shell: Header FIRST, then chronological Thinking -> Tools/Approvals -> Delegations -> Text (PR-B-3 #1) */}
      {hasAssistantShell && (
        <div
          data-testid="assistant-turn-shell"
          data-streaming={isStreamingThisTurn ? "true" : "false"}
          style={{ display: "flex", flexDirection: "column", gap: 9 }}
        >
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
              <span
                data-testid="single-live-stopwatch"
                className="mono"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 5,
                  fontSize: 11,
                  color: "var(--accent-primary)",
                  fontVariantNumeric: "tabular-nums",
                }}
              >
                <Loader2 size={12} className="animate-spin" style={{ flexShrink: 0 }} />
                <span>
                  {runningElapsedMs > 0 ? formatDurationHuman(runningElapsedMs) : "执行中…"}
                </span>
              </span>
            ) : turnDurationMs > 0 ? (
              <span className="mono" style={{ fontSize: 11, fontVariantNumeric: "tabular-nums" }}>
                · 耗时 {formatDurationHuman(turnDurationMs)}
              </span>
            ) : null}
          </div>

          {/* 1. Thinking Block (live or persisted) */}
          {isStreamingThisTurn && liveThinking ? (
            <ThinkingBlock text={liveThinking} live={true} />
          ) : turn.thinkingText ? (
            <ThinkingBlock text={turn.thinkingText} durationMs={turn.thinkingDurationMs} />
          ) : null}

          {/* 1b. Provider Auto-Failover Banners & ACP Extension Chips (v0.9.0 Wave 2A) */}
          {turn.failovers && turn.failovers.length > 0 && (
            <ProviderFailoverBanner items={turn.failovers} />
          )}
          {turn.acpExtensions && turn.acpExtensions.length > 0 && (
            <AcpExtensionChipList items={turn.acpExtensions} />
          )}

          {/* 2. Chronologically Interleaved Tool Groups, L2 Approval Cards & Browser Takeover Cards */}
          {chronologicalBlocks.map((block) =>
            block.kind === "tools" ? (
              <ToolTimelineGroup key={block.key} tools={block.tools} />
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
              />
            ) : block.kind === "takeover" ? (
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
            ) : (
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
                  status: liveDecisionById.get(block.decision.decisionId)?.status ?? block.decision.status,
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
            ),
          )}

          {/* 3. Inline Cross-Bot Delegation Sub-Cards (opens RightInspector 委派协作 focused on Bot + session) */}
          {turn.delegations.map((child) => {
            const childBot = botById.get(child.botId);
            const childNode = nodeById.get(child.nodeId);
            const childMeta = getSessionStatusMeta(child.status);
            return (
              <div
                key={child.id}
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: 10,
                  padding: "10px 13px",
                  background: "var(--bg-surface)",
                  boxShadow: "var(--shadow-xs)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                  flexWrap: "wrap",
                }}
              >
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 7,
                      fontSize: 13,
                      fontWeight: 600,
                      flexWrap: "wrap",
                    }}
                  >
                    <span className={`status-dot ${childMeta.dotClass}`} />
                    <Sparkles size={13} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
                    <span style={{ whiteSpace: "nowrap" }}>
                      跨机委派 · {childBot?.name ?? child.botId}
                    </span>
                    <span className={`ui-badge ${childMeta.badgeClass}`}>
                      {childMeta.shortLabel}
                    </span>
                    <span className="ui-badge">
                      {childNode ? formatNodeDisplay(childNode) : child.nodeId}
                    </span>
                  </div>
                  <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 3 }}>
                    {getSessionDisplayTitle(child, childBot?.name)} · {child.turnCount} 轮 ·{" "}
                    {formatCompactNumber(child.totalInputTokens + child.totalOutputTokens)} tokens
                  </div>
                </div>
                <button
                  type="button"
                  className="ui-btn ui-btn-xs"
                  style={{ flexShrink: 0 }}
                  onClick={() =>
                    onOpenInspector("child", {
                      childSessionId: child.id,
                      focusBotId: child.botId,
                    })
                  }
                >
                  查看子会话全文
                </button>
              </div>
            );
          })}

          {/* 4. Assistant Text (live streaming OR persisted final Markdown with Quick Reply pills) */}
          {isStreamingThisTurn ? (
            liveText ? (
              <MarkdownRenderer
                content={liveText}
                eventId={`live_${activeStreamSessionId}`}
                streaming={true}
                theme={theme}
                onFileClick={onOpenFile}
              />
            ) : (
              !liveThinking &&
              chronologicalBlocks.length === 0 && (
                <div style={{ color: "var(--text-muted)", fontSize: 13 }}>
                  {bot?.name ?? "Agent"} 正在处理任务…
                </div>
              )
            )
          ) : turn.assistantFinal && extractedFinal ? (
            <>
              <MarkdownRenderer
                content={extractedFinal.cleanedMarkdown}
                eventId={turn.assistantFinal.eventId}
                theme={theme}
                onFileClick={onOpenFile}
              />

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

              {/* Subtle Turn Telemetry, Copy & Retry Bar */}
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  fontSize: 11.5,
                  color: "var(--text-faint)",
                  flexWrap: "wrap",
                }}
              >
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
                    <button
                      type="button"
                      data-testid="assistant-fork-from-turn-btn"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      disabled={forking}
                      style={{ color: "#7c3aed" }}
                      onClick={() => onForkFromTurn(turn.turnIndex)}
                      title="从此轮无损分叉新会话 (Fork from here — 保留原会话不受影响)"
                    >
                      <GitFork size={11} />
                      <span>从此分叉</span>
                    </button>
                  )}

                {turn.usage && (
                  <span className="mono" data-testid="turn-usage-telemetry">
                    {formatCompactNumber(turn.usage.inputTokens)} in ·{" "}
                    {formatCompactNumber(turn.usage.outputTokens)} out
                    {cacheHitPct > 0 ? ` · 缓存 ${cacheHitPct}%` : ""}
                  </span>
                )}
              </div>
            </>
          ) : null}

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

          {/* Turn Error */}
          {turn.error && (
            <div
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
    </div>
  );
}
