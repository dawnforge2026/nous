import type { RefObject } from "react";
import { ArrowDown, History, Loader2 } from "lucide-react";
import {
  formatNodeDisplay,
  type BotSummary,
  type DurableEventRecord,
  type NodeSummary,
  type ProjectSummary,
  type RolloverChainGeneration,
  type SessionSummary,
  type TokenQuadrant,
} from "../../lib/api.js";
import { formatDurationHuman, type ConversationTurn } from "../../lib/chat-stream.js";
import { MarkdownRenderer } from "../MarkdownRenderer.js";
import type { LoadedPriorSegment } from "./helpers.js";
import {
  RolloverChapterDivider,
  type RolloverDelegationSummary,
  type RolloverPlanProgressSummary,
  type RolloverPriorMetrics,
} from "./RolloverChapterDivider.js";
import { ThinkingBlock } from "./ToolTimelineGroup.js";
import { ConversationTurnBlock, type ConversationTurnBlockProps } from "./TurnBlock.js";

export type SharedTurnBlockProps = Omit<
  ConversationTurnBlockProps,
  "turn" | "turnEvents" | "segmentSessionId" | "readOnly" | "isCurrentSegment"
>;

export interface PriorSegmentTimelineItem {
  seg: LoadedPriorSegment;
  turns: ConversationTurn[];
  eventsByTurn: Map<number, DurableEventRecord[]>;
}

export interface RolloverDividerMeta {
  fromSessionId: string;
  toSessionId: string;
  toGenerationIndex: number;
  timestamp?: number | null;
  isJustNow: boolean;
  rolloverReason: string | null;
  continuityBrief: string | null;
  priorMetrics?: RolloverPriorMetrics | null;
  priorPlanProgress?: RolloverPlanProgressSummary | null;
  priorDelegations?: RolloverDelegationSummary[];
  onOpenChildSession?: (childSessionId: string, focusBotId?: string) => void;
}

export interface ConversationStreamListProps {
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  onContainerScroll: () => void;
  showScrollBottomBtn: boolean;
  onScrollToBottom: (behavior?: ScrollBehavior) => void;
  theme: "light" | "dark";
  session: SessionSummary;
  bot: BotSummary | null;
  node: NodeSummary | null;
  project: ProjectSummary | null;
  effectiveCwd: string;
  pasteShortcutLabel: string;
  activeStreamSessionId: string;
  isViewingOlderSegment: boolean;
  unloadedPriorGenerationsCount: number;
  loadingPriorGen: boolean;
  unloadedPriorAnchorLabel: string;
  onLoadPriorGeneration: () => Promise<void>;
  priorSegmentTimelines: PriorSegmentTimelineItem[];
  priorChainGenerations: RolloverChainGeneration[];
  currentChainGen: RolloverChainGeneration | null;
  resolveRolloverDividerMeta: (
    fromGen: RolloverChainGeneration,
    toSessionId: string,
    toGenIndex: number,
    toGen?: RolloverChainGeneration | null,
  ) => RolloverDividerMeta;
  hasMoreEvents: boolean;
  loadingEvents: boolean;
  loadingEarlierEvents: boolean;
  onLoadEarlierEvents: () => Promise<void>;
  eventsLength: number;
  loadedPriorSegmentsLength: number;
  turns: ConversationTurn[];
  eventsByTurn: Map<number, DurableEventRecord[]>;
  optimisticMsg: { text: string; createdAt: number } | null;
  hasLiveStream: boolean;
  liveAttachesToLastTurn: boolean;
  liveText: string;
  liveThinking: string;
  runningElapsedMs: number;
  onOpenFile: (filePath: string) => void;
  sharedTurnProps: SharedTurnBlockProps;
}

export function ConversationStreamList({
  scrollContainerRef,
  onContainerScroll,
  showScrollBottomBtn,
  onScrollToBottom,
  theme,
  session,
  bot,
  node,
  project,
  effectiveCwd,
  pasteShortcutLabel,
  activeStreamSessionId,
  isViewingOlderSegment,
  unloadedPriorGenerationsCount,
  loadingPriorGen,
  unloadedPriorAnchorLabel,
  onLoadPriorGeneration,
  priorSegmentTimelines,
  priorChainGenerations,
  currentChainGen,
  resolveRolloverDividerMeta,
  hasMoreEvents,
  loadingEvents,
  loadingEarlierEvents,
  onLoadEarlierEvents,
  eventsLength,
  loadedPriorSegmentsLength,
  turns,
  eventsByTurn,
  optimisticMsg,
  hasLiveStream,
  liveAttachesToLastTurn,
  liveText,
  liveThinking,
  runningElapsedMs,
  onOpenFile,
  sharedTurnProps,
}: ConversationStreamListProps) {
  return (
    <div style={{ flex: 1, minHeight: 0, position: "relative" }}>
      <div
        ref={scrollContainerRef}
        onScroll={onContainerScroll}
        style={{ height: "100%", overflowY: "auto", padding: "22px 16px 32px" }}
      >
        <div style={{ maxWidth: 780, margin: "0 auto", display: "flex", flexDirection: "column", gap: 22 }}>
          {/* Top Lazy-Load Anchor for Earlier Rollover Chapters (§4.2 #1) */}
          {unloadedPriorGenerationsCount > 0 && (
            <div style={{ display: "flex", justifyContent: "center" }}>
              <button
                type="button"
                data-testid="load-prior-rollover-gen-btn"
                className="ui-btn ui-btn-sm"
                disabled={loadingPriorGen}
                onClick={() => void onLoadPriorGeneration()}
                style={{ borderRadius: 999 }}
              >
                {loadingPriorGen ? (
                  <Loader2 size={13} className="animate-spin" />
                ) : (
                  <History size={13} />
                )}
                <span>
                  {loadingPriorGen ? "正在加载更早的历史章节..." : unloadedPriorAnchorLabel}
                </span>
              </button>
            </div>
          )}

          {/* When prior generations exist on the chain but haven't been expanded yet, still show the divider for the current generation */}
          {priorSegmentTimelines.length === 0 &&
            priorChainGenerations.length > 0 &&
            (() => {
              const immediatePrev = priorChainGenerations[priorChainGenerations.length - 1]!;
              const dividerProps = resolveRolloverDividerMeta(
                immediatePrev,
                activeStreamSessionId,
                currentChainGen?.generationIndex ?? immediatePrev.generationIndex + 1,
                currentChainGen,
              );
              return (
                <RolloverChapterDivider
                  key={`div:${dividerProps.fromSessionId}->${dividerProps.toSessionId}`}
                  {...dividerProps}
                  theme={theme}
                  onOpenFile={onOpenFile}
                />
              );
            })()}

          {/* Stitched Prior Rollover Chapters + Inline Chapter Dividers (§4.2 #1, #2 & §4.3) */}
          {priorSegmentTimelines.map((item, idx) => {
            const nextSeg = priorSegmentTimelines[idx + 1]?.seg ?? null;
            const nextSessionId = nextSeg ? nextSeg.sessionId : activeStreamSessionId;
            const nextGen = nextSeg ? nextSeg.generation : currentChainGen;
            const nextGenIndex = nextSeg
              ? nextSeg.generationIndex
              : (currentChainGen?.generationIndex ?? item.seg.generationIndex + 1);
            const dividerProps = resolveRolloverDividerMeta(
              item.seg.generation,
              nextSessionId,
              nextGenIndex,
              nextGen,
            );
            return (
              <div
                key={`prior_seg:${item.seg.sessionId}`}
                data-testid="prior-rollover-segment"
                data-generation-index={item.seg.generationIndex}
                style={{ display: "flex", flexDirection: "column", gap: 22 }}
              >
                {item.turns.map((t) => (
                  <ConversationTurnBlock
                    key={`${item.seg.sessionId}:${t.turnIndex}`}
                    {...sharedTurnProps}
                    turn={t}
                    turnEvents={item.eventsByTurn.get(t.turnIndex) ?? []}
                    segmentSessionId={item.seg.sessionId}
                    readOnly={true}
                    isCurrentSegment={false}
                  />
                ))}
                <RolloverChapterDivider
                  key={`div:${dividerProps.fromSessionId}->${dividerProps.toSessionId}`}
                  {...dividerProps}
                  theme={theme}
                  onOpenFile={onOpenFile}
                />
              </div>
            );
          })}

          {/* Intra-Session Upward Pagination Trigger when active generation exceeds initial tail window (PR-B-3 #7) */}
          {hasMoreEvents && !loadingEvents && (
            <div style={{ display: "flex", justifyContent: "center" }}>
              <button
                type="button"
                data-testid="load-earlier-events-btn"
                className="ui-btn ui-btn-sm"
                disabled={loadingEarlierEvents}
                onClick={() => void onLoadEarlierEvents()}
                style={{ borderRadius: 999 }}
              >
                {loadingEarlierEvents ? (
                  <Loader2 size={13} className="animate-spin" />
                ) : (
                  <History size={13} />
                )}
                <span>{loadingEarlierEvents ? "正在加载更早消息..." : "加载更早消息"}</span>
              </button>
            </div>
          )}

          {/* Loading Skeleton (prevents welcome screen flash — P2-5; skipped if prior segments already stitched!) */}
          {loadingEvents && eventsLength === 0 && loadedPriorSegmentsLength === 0 ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 16, paddingTop: 12 }}>
              <div style={{ alignSelf: "flex-end", width: "58%" }}>
                <div className="nous-skeleton" style={{ height: 48, borderRadius: 12 }} />
              </div>
              <div style={{ width: "82%", display: "flex", flexDirection: "column", gap: 8 }}>
                <div className="nous-skeleton" style={{ height: 28, width: "44%" }} />
                <div className="nous-skeleton" style={{ height: 16, width: "100%" }} />
                <div className="nous-skeleton" style={{ height: 16, width: "90%" }} />
                <div className="nous-skeleton" style={{ height: 16, width: "70%" }} />
              </div>
            </div>
          ) : turns.length === 0 &&
            loadedPriorSegmentsLength === 0 &&
            !optimisticMsg &&
            !liveText &&
            !liveThinking ? (
            <div
              style={{
                padding: "48px 20px 24px",
                textAlign: "center",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: 10,
              }}
            >
              <div
                style={{
                  width: 44,
                  height: 44,
                  borderRadius: 12,
                  background: "var(--accent-soft)",
                  color: "var(--accent-primary)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  fontSize: 18,
                  fontWeight: 700,
                }}
              >
                {(bot?.name ?? "N").slice(0, 1).toUpperCase()}
              </div>
              <h2 style={{ margin: 0, fontSize: 17, fontWeight: 650 }}>
                开始与 {bot?.name ?? "Bot"} 对话
              </h2>
              <p style={{ margin: 0, fontSize: 13, color: "var(--text-muted)", maxWidth: 460 }}>
                运行于 <strong>{node ? formatNodeDisplay(node) : session.nodeId}</strong>
                {project ? ` · 项目 ${project.name}` : ""}
                {session.branchName ? ` (${session.branchName})` : ""}
                。支持 {pasteShortcutLabel} 粘贴截图、拖拽文件、运行中插话纠偏与每轮代码 Diff 回滚。
              </p>
              {effectiveCwd && (
                <div
                  className="mono"
                  style={{
                    fontSize: 11.5,
                    color: "var(--text-muted)",
                    background: "var(--bg-subtle)",
                    padding: "4px 10px",
                    borderRadius: 999,
                    border: "1px solid var(--border-hairline)",
                    maxWidth: "100%",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  工作目录：{effectiveCwd}
                </div>
              )}
            </div>
          ) : null}

          {/* Active Generation Structured Turns (key isolated by activeStreamSessionId + turnIndex — P1-06) */}
          {turns.map((turn: ConversationTurn) => (
            <ConversationTurnBlock
              key={`${activeStreamSessionId}:${turn.turnIndex}`}
              {...sharedTurnProps}
              turn={turn}
              turnEvents={eventsByTurn.get(turn.turnIndex) ?? []}
              segmentSessionId={activeStreamSessionId}
              readOnly={isViewingOlderSegment}
              isCurrentSegment={true}
            />
          ))}

          {/* Optimistic User Bubble */}
          {optimisticMsg && (
            <div
              style={{
                alignSelf: "flex-end",
                maxWidth: "88%",
                background: "var(--bg-user-bubble)",
                border: "1px solid var(--border-hairline)",
                borderRadius: "14px 14px 4px 14px",
                padding: "10px 14px",
                opacity: 0.88,
              }}
            >
              <div style={{ whiteSpace: "pre-wrap", fontSize: 14, lineHeight: 1.6 }}>
                {optimisticMsg.text}
              </div>
              <div style={{ marginTop: 4, fontSize: 11, color: "var(--text-muted)", textAlign: "right" }}>
                已发送…
              </div>
            </div>
          )}

          {/* Standalone Live Streaming Shell ONLY when live turn isn't yet persisted in `turns` (zero duplicate shell!) */}
          {hasLiveStream && !liveAttachesToLastTurn && (
            <div
              data-testid="assistant-turn-shell"
              data-streaming="true"
              style={{ display: "flex", flexDirection: "column", gap: 9 }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 12, color: "var(--text-muted)" }}>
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
                  {bot?.name ?? "Agent"}
                </span>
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
              </div>
              {liveThinking && <ThinkingBlock text={liveThinking} live={true} />}
              {liveText ? (
                <MarkdownRenderer
                  content={liveText}
                  eventId={`live_${activeStreamSessionId}`}
                  streaming={true}
                  theme={theme}
                  onFileClick={onOpenFile}
                />
              ) : (
                !liveThinking && (
                  <div style={{ color: "var(--text-muted)", fontSize: 13 }}>
                    {bot?.name ?? "Agent"} 正在处理任务…
                  </div>
                )
              )}
            </div>
          )}
        </div>
      </div>

      {/* Floating Scroll-to-Bottom Button with soft frosted bottom gradient fade (PR-B-3 #6) */}
      {showScrollBottomBtn && (
        <div
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: 0,
            padding: "28px 0 12px",
            display: "flex",
            justifyContent: "center",
            background:
              "linear-gradient(to top, var(--bg-canvas) 48%, color-mix(in srgb, var(--bg-canvas) 75%, transparent) 78%, transparent)",
            pointerEvents: "none",
            zIndex: 10,
          }}
        >
          <button
            type="button"
            className="ui-btn ui-btn-sm"
            onClick={() => onScrollToBottom("smooth")}
            style={{
              pointerEvents: "auto",
              boxShadow: "var(--shadow-sm)",
              borderRadius: 999,
            }}
          >
            <ArrowDown size={13} />
            <span>回到底部</span>
          </button>
        </div>
      )}
    </div>
  );
}
