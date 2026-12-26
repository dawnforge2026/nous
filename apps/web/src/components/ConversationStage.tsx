import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import hljs from "highlight.js/lib/core";
import hljsBash from "highlight.js/lib/languages/bash";
import hljsJavascript from "highlight.js/lib/languages/javascript";
import hljsJson from "highlight.js/lib/languages/json";
import hljsPowershell from "highlight.js/lib/languages/powershell";
import hljsPython from "highlight.js/lib/languages/python";
import hljsSql from "highlight.js/lib/languages/sql";
import hljsTypescript from "highlight.js/lib/languages/typescript";
import { toast } from "sonner";
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  BookOpen,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  FileText,
  FolderGit2,
  GitBranch,
  GitCompare,
  Globe,
  History,
  Info,
  Layers,
  Loader2,
  MessageSquareShare,
  MoreHorizontal,
  OctagonX,
  Paperclip,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Settings,
  ShieldAlert,
  Sparkles,
  Terminal,
  Upload,
  Wrench,
  X,
  Zap,
} from "lucide-react";
import {
  answerDecision,
  bindSessionToWorkstream,
  cancelBrowserTakeover,
  dismissDecision,
  fetchSessionEvents,
  fetchSessionRolloverChain,
  formatCompactNumber,
  formatNodeDisplay,
  formatPermissionBadge,
  getSessionDisplayTitle,
  hubFetch,
  isCrossOriginHub,
  normalizePermissionCapability,
  uploadArtifact,
  WORKSTREAM_STAGE_PRESETS,
  type BotSummary,
  type BrowserTakeoverRecord,
  type DecisionRequestRecord,
  type DurableEventRecord,
  type LiveStepUsage,
  type NodeSummary,
  type PermissionCapability,
  type ProjectSummary,
  type ProviderCatalogEntry,
  type RolloverChainGeneration,
  type RolloverChainResponse,
  type SessionContextMode,
  type SessionSummary,
  type TokenQuadrant,
  type UploadedArtifactRef,
  type WorkstreamSummary,
} from "../lib/api.js";
import {
  getTakeoverStatusMeta,
  resolveTakeoverThumbnailUrl,
  type BrowserTakeoverRouteParams,
} from "../lib/browser-takeover-ux.js";
import {
  buildConversationTimeline,
  computeCacheHitPercent,
  extractQuickReplyOptions,
  formatDurationHuman,
  formatRelativeTime,
  formatToolPayload,
  getSessionStatusMeta,
  parseChannelMessage,
  parseChildReport,
  type CheckpointSummary,
  type ConversationTurn,
  type ParsedChannelMessage,
  type ToolExecutionStep,
  type TurnApprovalItem,
  type TurnChildReportItem,
  type TurnDecisionItem,
  type TurnTakeoverItem,
} from "../lib/chat-stream.js";
import { DecisionCard } from "./DecisionCard.js";
import {
  computeContextWaterLevel,
  formatRolloverBadge,
  formatTokenCompact,
} from "../lib/rollover-chains.js";
import {
  buildRollbackResendPlan,
  executeRollbackAndResend,
  formatRollbackPartialFailureToast,
  formatRollbackResendSuccessToast,
  isSessionTurnActive,
  mergeReloadedSessionEvents,
  type ExecuteRollbackAndResendResult,
  type MergeReloadedEventsResult,
  type RollbackConfirmMode,
  type RollbackResendPlan,
  type RollbackRestoreSummary,
  type RollbackSessionPayload,
  type RollbackSessionResponse,
  type RollbackSkipReason,
} from "../lib/rollback-ux.js";
import { copyTextToClipboard, formatShortcut, macDragRegionProps } from "../lib/platform.js";
import {
  getDesktopRuntimeInfo,
  readDroppedFileBase64,
  subscribeNativeDragHover,
  subscribeNativeFileDrop,
} from "../lib/tauri-bridge.js";
import type { BotHubSubTab } from "../views/BotHubView.js";
import { useConfirm } from "./ConfirmDialog.js";
import { MarkdownRenderer } from "./MarkdownRenderer.js";
import type { InspectorDiffMode, InspectorTab } from "./RightInspector.js";
import { SessionPlanBar } from "./SessionPlanBar.js";

export {
  buildRollbackResendPlan,
  executeRollbackAndResend,
  formatRollbackPartialFailureToast,
  formatRollbackResendSuccessToast,
  isSessionTurnActive,
  mergeReloadedSessionEvents,
  type ExecuteRollbackAndResendResult,
  type MergeReloadedEventsResult,
  type RollbackConfirmMode,
  type RollbackResendPlan,
  type RollbackRestoreSummary,
  type RollbackSessionPayload,
  type RollbackSessionResponse,
  type RollbackSkipReason,
};

hljs.registerLanguage("bash", hljsBash);
hljs.registerLanguage("json", hljsJson);
hljs.registerLanguage("powershell", hljsPowershell);
hljs.registerLanguage("sql", hljsSql);
hljs.registerLanguage("python", hljsPython);
hljs.registerLanguage("javascript", hljsJavascript);
hljs.registerLanguage("typescript", hljsTypescript);

export interface InspectorOpenContext {
  fromRef?: string;
  toRef?: string;
  turnIndex?: number;
  childSessionId?: string;
  focusBotId?: string;
  nodeId?: string;
  worktreePath?: string;
  diffMode?: InspectorDiffMode;
  filePath?: string;
}

export interface LiveRolloverEvent {
  fromSessionId: string;
  toSessionId: string;
  logicalLaneId?: string;
  generationIndex?: number;
  rolloverReason?: string | null;
  continuityBrief?: string | null;
  rolloverCount?: number;
  timestamp?: number;
}

export interface ConversationStageProps {
  hubUrl: string;
  theme?: "light" | "dark";
  session: SessionSummary;
  bot: BotSummary | null;
  node: NodeSummary | null;
  project: ProjectSummary | null;
  bots: BotSummary[];
  nodes: NodeSummary[];
  workstreams?: WorkstreamSummary[];
  childSessions: SessionSummary[];
  liveText: string;
  liveThinking: string;
  eventTick: number;
  /** Session ID associated with the latest durable WS `eventTick` (isolates reloads to active session — FE-P1-1). */
  lastEventSessionId?: string | null;
  /** Incremented ONLY when `/ws/ui` reconnects after a disconnect (FE-P1-1). */
  reconnectTick?: number;
  highlightTurnIndex?: number | null;
  /** Optional left clearance (px) for macOS Overlay traffic lights when sidebar is collapsed. */
  topBarLeftInset?: number;
  /** Optional macOS Overlay titlebar flag controlling `data-tauri-drag-region` (never attached on Windows). */
  isMacOverlay?: boolean;
  /** Optional RightInspector open flag; hides duplicate Diff/终端/速览 buttons in middle topbar when true. */
  inspectorOpen?: boolean;
  /** Optional ordered rollover chain segments `[S1 ... Sk]` for predecessor dropdown & read-only banner. */
  rolloverSegments?: SessionSummary[];
  /** Optional live WS `step_usage` for this session driving real-time topbar context water-level bar. */
  liveStepUsage?: LiveStepUsage | null;
  /** Optional live WS `session_rolled_over` frame triggering seamless in-place rollover handoff. */
  liveRolloverEvent?: LiveRolloverEvent | null;
  /** Optional callback invoked immediately once `liveRolloverEvent` is consumed so it cannot re-fire on back-navigation. */
  onConsumeLiveRollover?: () => void;
  /** Optional callback invoked on seamless in-place rollover without unmounting or wiping history. */
  onSeamlessSessionRollover?: (
    nextSessionId: string,
    prevSessionId: string,
    meta?: {
      rolloverReason?: string | null;
      continuityBrief?: string | null;
      logicalLaneId?: string;
    },
  ) => void;
  /** Optional handler invoked when clicking a repository file path inside Markdown content. */
  onOpenFile?: (filePath: string) => void;
  onClearHighlightTurn?: () => void;
  onOpenBot?: (botId: string, subTab?: BotHubSubTab) => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenWorkstream?: (workstreamId: string) => void;
  onPromoteToWorkstream?: (session: SessionSummary) => void;
  /** Optional live open browser takeovers from inbox for instant waiting_human -> in_progress status sync. */
  pendingTakeovers?: BrowserTakeoverRecord[];
  /** Optional live pending decision cards from inbox for instant status sync. */
  pendingDecisions?: DecisionRequestRecord[];
  /** Optional handler to deep-link into BrowserTakeoverView for a specific takeover/profile. */
  onOpenBrowserTakeover?: (params: BrowserTakeoverRouteParams) => void;
  onRefresh: () => void;
  onOpenInspector: (tab: InspectorTab, ctx?: InspectorOpenContext) => void;
  onCreateNewSessionForBot: (botId: string) => void;
}

export type SessionPropSyncAction = "preserve_stitched" | "clean_reset";

/**
 * Pure decision helper for syncing `session.id` prop changes in `<ConversationStage>` (FE-R2-P1-1).
 * In-place seamless rollover handoff is strictly driven by `sendTurnPrompt` receipt or an unconsumed
 * `liveRolloverEvent`; manual `session.id` navigation (including jumping `Gen#1 -> Gen#3` via「回到最新段」)
 * MUST ALWAYS perform a clean reset and load the true `rolloverChain` instead of fabricating a fake
 * rollover divider skipping intermediate generations.
 */
export function resolveSessionPropSyncAction(
  incomingSessionId: string,
  activeStreamSessionId: string,
): SessionPropSyncAction {
  return incomingSessionId === activeStreamSessionId ? "preserve_stitched" : "clean_reset";
}

export type LiveRolloverConsumptionDecision =
  | { action: "ignore" }
  | { action: "consume_only" }
  | { action: "handoff_and_consume"; key: string };

/**
 * Pure decision helper for consuming `liveRolloverEvent` inside `<ConversationStage>` (FE-R2-P1-1).
 * Ensures every matching or already-applied rollover event is cleared via `onConsumeLiveRollover` so
 * navigating back to `Gen#1` right after live rollover never bounces the user forward again.
 */
export function evaluateLiveRolloverEvent(params: {
  event: LiveRolloverEvent | null;
  activeStreamSessionId: string;
  lastProcessedKey: string;
}): LiveRolloverConsumptionDecision {
  const { event, activeStreamSessionId, lastProcessedKey } = params;
  if (!event || !event.fromSessionId || !event.toSessionId) {
    return { action: "ignore" };
  }
  const key = `${event.fromSessionId}->${event.toSessionId}`;
  if (lastProcessedKey === key || event.toSessionId === activeStreamSessionId) {
    return { action: "consume_only" };
  }
  if (event.fromSessionId !== activeStreamSessionId) {
    return { action: "ignore" };
  }
  return { action: "handoff_and_consume", key };
}

/**
 * Pure decision helper determining whether `<ConversationStage>` should issue
 * `GET /api/v1/sessions/:id/events?tail=300` (FE-P1-1).
 * Eliminates idle 10s polling storms when only node heartbeats or other sessions fire.
 */
export function shouldReloadConversationEvents(opts: {
  targetChanged: boolean;
  eventTickChanged: boolean;
  reconnectTickChanged: boolean;
  activeStreamSessionId: string;
  lastEventSessionId?: string | null;
}): boolean {
  if (opts.targetChanged) return true;
  if (opts.reconnectTickChanged) return true;
  if (!opts.eventTickChanged) return false;
  if (opts.lastEventSessionId !== undefined) {
    return opts.lastEventSessionId === opts.activeStreamSessionId;
  }
  return true;
}

/**
 * Filters `childSessions` for inline「跨机委派」cards so rollover successors belonging to the
 * SAME rollover chain (`rolledOverTo`, `rolloverSegments`, `chainGenerationIds`, `edgeKind === "rollover"`,
 * or shared `logicalLaneId`) are NEVER mislabelled as cross-machine delegations (FE-P1-5).
 */
export function filterDelegationChildSessions(
  childSessions: readonly SessionSummary[],
  opts: {
    session: Pick<SessionSummary, "id" | "rolledOverTo" | "logicalLaneId">;
    activeStreamSessionId?: string;
    rolloverSegments?: readonly Pick<SessionSummary, "id" | "rolledOverTo" | "logicalLaneId">[];
    chainGenerationIds?: readonly string[];
  },
): SessionSummary[] {
  const excludedIds = new Set<string>([opts.session.id]);
  if (opts.activeStreamSessionId) excludedIds.add(opts.activeStreamSessionId);
  const directNext = opts.session.rolledOverTo?.trim();
  if (directNext) excludedIds.add(directNext);

  const laneIds = new Set<string>();
  const primaryLane = opts.session.logicalLaneId?.trim();
  if (primaryLane) laneIds.add(primaryLane);

  for (const seg of opts.rolloverSegments ?? []) {
    if (seg.id) excludedIds.add(seg.id);
    const segNext = seg.rolledOverTo?.trim();
    if (segNext) excludedIds.add(segNext);
    const segLane = seg.logicalLaneId?.trim();
    if (segLane) laneIds.add(segLane);
  }
  for (const gid of opts.chainGenerationIds ?? []) {
    if (gid) excludedIds.add(gid);
  }

  return childSessions.filter((child) => {
    if (excludedIds.has(child.id)) return false;
    if (child.edgeKind === "rollover") return false;
    const childLane = child.logicalLaneId?.trim();
    if (childLane && laneIds.has(childLane)) return false;
    return true;
  });
}

interface PendingAttachment {
  id: string;
  kind: "artifact" | "local_path";
  label: string;
  previewUrl?: string;
  artifact?: UploadedArtifactRef;
  localPath?: string;
}

function revokeAttachmentPreviewUrl(url?: string): void {
  if (url && url.startsWith("blob:") && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore already-revoked blob URLs
    }
  }
}

const PERMISSION_RANK: Record<PermissionCapability, number> = { L0: 0, L1: 1 };
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|svg|ico|heic|avif)$/i;

const SLASH_COMMANDS = [
  { cmd: "/new", desc: "为当前 Bot 开启新会话" },
  { cmd: "/diff", desc: "在右侧打开代码 Diff 抽屉" },
  { cmd: "/files", desc: "在右侧打开仓库文件浏览器" },
  { cmd: "/terminal", desc: "在右侧打开节点交互终端" },
  { cmd: "/info", desc: "查看 Bot 知识速览与会话信息" },
] as const;

function base64ToBlob(base64: string, mimeType: string): Blob {
  const binary = window.atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType || "application/octet-stream" });
}

function formatClockTime(ts?: number): string {
  if (!ts || !Number.isFinite(ts)) return "";
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

/**
 * Cleans relative traversal paths (`../../../.nous-profiles/.../foo.ts`) and long deep absolute paths
 * into friendly short basenames for tool cards while preserving full text in tooltips (PR-B-3 #6).
 */
function cleanToolDisplayPath(text: string): string {
  if (!text) return "";
  let cleaned = text.replace(/(?:\.\.[\\/]){1,}[^\s"'`,;)\]}]+/g, (match) => {
    const parts = match.replace(/\\/g, "/").split("/").filter((seg) => seg && seg !== "." && seg !== "..");
    if (parts.length === 0) return match;
    return parts.length >= 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : parts[parts.length - 1]!;
  });
  cleaned = cleaned.replace(/(?:\/[^\s"'`,;)\]}]+){4,}/g, (match) => {
    const parts = match.split("/").filter(Boolean);
    if (parts.length < 4) return match;
    if (parts.some((p) => p.startsWith(".nous-") || p === "worktrees" || p === "Users" || p === "home")) {
      return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
    }
    return match;
  });
  return cleaned;
}

/**
 * Aggregates tool steps into concise category counts, e.g. `Read ×4 · Shell ×6 · MCP ×3` (PR-B-3 #6).
 */
function summarizeToolsByCategory(tools: ToolExecutionStep[]): string {
  const counts = new Map<string, number>();
  for (const step of tools) {
    let bucket: string;
    switch (step.category) {
      case "read":
        bucket = "Read";
        break;
      case "edit":
        bucket = "Edit";
        break;
      case "exec":
        bucket = "Shell";
        break;
      case "delegate":
        bucket = "Delegate";
        break;
      case "browser":
        bucket = "Browser";
        break;
      case "knowledge":
        bucket = "Knowledge";
        break;
      default: {
        const lower = step.name.toLowerCase();
        bucket = lower.startsWith("mcp") || lower.startsWith("nous_") || lower.includes("__") ? "MCP" : "Tool";
        break;
      }
    }
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  }
  return [...counts.entries()].map(([cat, count]) => `${cat} ×${count}`).join(" · ");
}

function ToolCategoryIcon({ category }: { category: ToolExecutionStep["category"] }) {
  switch (category) {
    case "read":
    case "edit":
      return <FileText size={13} style={{ flexShrink: 0 }} />;
    case "exec":
      return <Terminal size={13} style={{ flexShrink: 0 }} />;
    case "delegate":
      return <Sparkles size={13} style={{ flexShrink: 0 }} />;
    case "browser":
      return <Globe size={13} style={{ flexShrink: 0 }} />;
    case "knowledge":
      return <Brain size={13} style={{ flexShrink: 0 }} />;
    default:
      return <Wrench size={13} style={{ flexShrink: 0 }} />;
  }
}

function ToolTimelineGroup({ tools }: { tools: ToolExecutionStep[] }) {
  const [groupOpen, setGroupOpen] = useState(false);
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>({});

  if (tools.length === 0) return null;

  const totalMs = tools.reduce((acc, t) => acc + (t.durationMs ?? 0), 0);
  const runningStep = tools.find((t) => t.status === "running");
  const cancelledCount = tools.filter((t) => t.status === "cancelled").length;
  const errorCount = tools.filter((t) => t.status === "error").length;
  const categorySummary = summarizeToolsByCategory(tools);

  return (
    <div
      style={{
        border: "1px solid var(--border-hairline)",
        borderRadius: 10,
        background: "var(--bg-subtle)",
        overflow: "hidden",
      }}
    >
      <button
        type="button"
        data-testid="tool-group-toggle"
        onClick={() => setGroupOpen((v) => !v)}
        style={{
          width: "100%",
          border: "none",
          background: "transparent",
          padding: "7px 11px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          cursor: "pointer",
          color: "var(--text-secondary)",
          fontSize: 12.5,
          textAlign: "left",
        }}
      >
        <span
          style={{
            display: "flex",
            alignItems: "center",
            gap: 7,
            minWidth: 0,
            flex: 1,
            overflow: "hidden",
          }}
        >
          {runningStep ? (
            <span className="status-dot running" style={{ flexShrink: 0 }} />
          ) : cancelledCount > 0 ? (
            <OctagonX size={13} color="var(--text-muted)" style={{ flexShrink: 0 }} />
          ) : (
            <Check
              size={13}
              color={errorCount > 0 ? "var(--status-warn)" : "var(--status-ok)"}
              style={{ flexShrink: 0 }}
            />
          )}
          <span
            style={{
              fontWeight: 500,
              color: cancelledCount > 0 && !runningStep ? "var(--text-muted)" : "var(--text-primary)",
              whiteSpace: "nowrap",
              flexShrink: 0,
            }}
          >
            {runningStep
              ? `执行中 · ${cleanToolDisplayPath(runningStep.label)}`
              : cancelledCount > 0
                ? `已中止 (${tools.length} 步)`
                : `${tools.length} 步工具${totalMs > 0 ? ` · ${formatDurationHuman(totalMs)}` : ""}`}
          </span>
          <span
            className="mono"
            style={{
              fontSize: 11,
              color: "var(--text-muted)",
              flex: 1,
              minWidth: 0,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
            title={categorySummary}
          >
            {categorySummary}
          </span>
          {errorCount > 0 && (
            <span className="ui-badge ui-badge-danger" style={{ flexShrink: 0, whiteSpace: "nowrap" }}>
              {errorCount} 报错
            </span>
          )}
          {cancelledCount > 0 && !runningStep && (
            <span className="ui-badge" style={{ flexShrink: 0, whiteSpace: "nowrap" }}>
              已中止
            </span>
          )}
        </span>
        {groupOpen ? (
          <ChevronDown size={14} style={{ flexShrink: 0 }} />
        ) : (
          <ChevronRight size={14} style={{ flexShrink: 0 }} />
        )}
      </button>

      {groupOpen && (
        <div
          style={{
            borderTop: "1px solid var(--border-hairline)",
            background: "var(--bg-surface)",
            display: "flex",
            flexDirection: "column",
          }}
        >
          {tools.map((step) => {
            const open = Boolean(expandedSteps[step.id]);
            const isCancelled = step.status === "cancelled";
            const formattedInput = step.input !== undefined ? formatToolPayload(step.input) : "";
            const formattedOutput = step.output !== undefined ? formatToolPayload(step.output) : "";
            const cleanDetail = step.detail ? cleanToolDisplayPath(step.detail) : "";
            return (
              <div
                key={step.id}
                style={{
                  borderBottom: "1px solid var(--border-hairline)",
                  opacity: isCancelled ? 0.72 : 1,
                }}
              >
                <button
                  type="button"
                  onClick={() =>
                    setExpandedSteps((prev) => ({ ...prev, [step.id]: !prev[step.id] }))
                  }
                  style={{
                    width: "100%",
                    border: "none",
                    background: "transparent",
                    padding: "7px 12px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    cursor: "pointer",
                    fontSize: 12,
                    color: isCancelled ? "var(--text-muted)" : "var(--text-primary)",
                    textAlign: "left",
                  }}
                >
                  <span
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 7,
                      minWidth: 0,
                      flex: 1,
                      overflow: "hidden",
                    }}
                  >
                    <ToolCategoryIcon category={step.category} />
                    <span style={{ fontWeight: 500, flexShrink: 0, whiteSpace: "nowrap" }}>
                      {cleanToolDisplayPath(step.label)}
                    </span>
                    {cleanDetail && (
                      <span
                        className="mono"
                        title={step.detail}
                        style={{
                          fontSize: 11,
                          color: "var(--text-muted)",
                          flex: 1,
                          minWidth: 0,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {cleanDetail}
                      </span>
                    )}
                  </span>
                  <span
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      flexShrink: 0,
                      whiteSpace: "nowrap",
                    }}
                  >
                    {step.durationMs !== undefined && step.durationMs > 0 && (
                      <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                        {formatDurationHuman(step.durationMs)}
                      </span>
                    )}
                    {step.status === "running" && <span className="status-dot running" />}
                    {isCancelled && <span className="ui-badge">已中止</span>}
                    {step.isError && <span className="ui-badge ui-badge-danger">error</span>}
                    {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  </span>
                </button>
                {open && (
                  <div style={{ padding: "0 12px 10px", display: "flex", flexDirection: "column", gap: 8 }}>
                    {formattedInput && (
                      <div>
                        <div style={{ fontSize: 11, color: "var(--text-muted)", marginBottom: 3 }}>入参</div>
                        <pre
                          className="mono"
                          style={{
                            margin: 0,
                            padding: 8,
                            borderRadius: 7,
                            background: "var(--bg-code)",
                            fontSize: 11.5,
                            overflowX: "auto",
                            maxHeight: 220,
                            whiteSpace: "pre-wrap",
                            wordBreak: "break-word",
                          }}
                        >
                          {formattedInput.length > 4000
                            ? `${formattedInput.slice(0, 4000)}\n…(已截断)`
                            : formattedInput}
                        </pre>
                      </div>
                    )}
                    {formattedOutput && (
                      <div>
                        <div style={{ fontSize: 11, color: "var(--text-muted)", marginBottom: 3 }}>输出</div>
                        <pre
                          className="mono"
                          style={{
                            margin: 0,
                            padding: 8,
                            borderRadius: 7,
                            background: step.isError ? "var(--status-danger-bg)" : "var(--bg-code)",
                            color: step.isError ? "var(--status-danger)" : "var(--text-primary)",
                            fontSize: 11.5,
                            overflowX: "auto",
                            maxHeight: 260,
                            whiteSpace: "pre-wrap",
                            wordBreak: "break-word",
                          }}
                        >
                          {formattedOutput.length > 4000
                            ? `${formattedOutput.slice(0, 4000)}\n…(已截断)`
                            : formattedOutput}
                        </pre>
                      </div>
                    )}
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

function ThinkingBlock({
  text,
  durationMs,
  live = false,
}: {
  text: string;
  durationMs?: number;
  live?: boolean;
}) {
  const [open, setOpen] = useState(live);
  useEffect(() => {
    if (live) setOpen(true);
  }, [live]);

  // Single stopwatch lives in the Assistant Turn Shell header; avoid duplicate live timers here (PR-B-3 #1)
  const label = live
    ? "正在深度思考…"
    : `思考过程${durationMs && durationMs > 0 ? ` · ${formatDurationHuman(durationMs)}` : ""}`;

  return (
    <div
      style={{
        border: "1px solid var(--border-hairline)",
        borderRadius: 10,
        background: "var(--bg-subtle)",
        overflow: "hidden",
      }}
    >
      <button
        type="button"
        data-testid="thinking-toggle"
        onClick={() => setOpen((v) => !v)}
        style={{
          width: "100%",
          border: "none",
          background: "transparent",
          padding: "6px 11px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          cursor: "pointer",
          fontSize: 12,
          color: "var(--text-muted)",
        }}
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, whiteSpace: "nowrap" }}>
          <Brain size={13} color={live ? "var(--accent-primary)" : "var(--text-muted)"} style={{ flexShrink: 0 }} />
          <span style={{ fontWeight: 500 }}>{label}</span>
        </span>
        {open ? <ChevronDown size={13} style={{ flexShrink: 0 }} /> : <ChevronRight size={13} style={{ flexShrink: 0 }} />}
      </button>
      {open && (
        <div
          style={{
            padding: "8px 12px 10px",
            borderTop: "1px solid var(--border-hairline)",
            fontSize: 12.5,
            lineHeight: 1.6,
            color: "var(--text-secondary)",
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
            maxHeight: 280,
            overflowY: "auto",
          }}
        >
          {text}
        </div>
      )}
    </div>
  );
}

/**
 * Safely truncates Markdown preview without leaving unclosed triple-backtick fences,
 * broken inline backticks, or mid-sentence hard cuts (PR-B-3 #3).
 */
function truncateMarkdownSafely(
  md: string,
  maxChars = 640,
  maxLines = 12,
): { preview: string; truncated: boolean } {
  const normalized = md.replace(/\r\n/g, "\n").trim();
  if (!normalized) return { preview: "", truncated: false };
  const allLines = normalized.split("\n");
  if (normalized.length <= maxChars && allLines.length <= maxLines) {
    return { preview: normalized, truncated: false };
  }

  const kept: string[] = [];
  let charCount = 0;
  let openFenceMarker: string | null = null;

  for (let i = 0; i < allLines.length; i++) {
    const line = allLines[i]!;
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);

    if (kept.length >= maxLines || (charCount > 0 && charCount + line.length + 1 > maxChars)) {
      if (kept.length === 0) {
        // First line alone exceeds maxChars: break at sentence or word boundary
        let slice = line.slice(0, maxChars);
        const punctIdx = Math.max(
          slice.lastIndexOf("。"),
          slice.lastIndexOf("！"),
          slice.lastIndexOf("？"),
          slice.lastIndexOf("；"),
          slice.lastIndexOf(". "),
          slice.lastIndexOf("\n"),
        );
        if (punctIdx >= Math.floor(maxChars * 0.45)) {
          slice = slice.slice(0, punctIdx + 1);
        } else {
          const spaceIdx = slice.lastIndexOf(" ");
          if (spaceIdx >= Math.floor(maxChars * 0.6)) {
            slice = slice.slice(0, spaceIdx);
          }
        }
        // Avoid dangling unclosed inline backtick
        const tickCount = (slice.match(/`/g) ?? []).length;
        if (tickCount % 2 === 1) {
          const lastTick = slice.lastIndexOf("`");
          if (lastTick >= 0) slice = slice.slice(0, lastTick);
        }
        kept.push(slice.trimEnd());
      }
      break;
    }

    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!.repeat(fenceMatch[1]!.length);
      if (openFenceMarker === null) {
        openFenceMarker = marker;
      } else if (line.trim().startsWith(openFenceMarker[0]!.repeat(3))) {
        openFenceMarker = null;
      }
    }

    kept.push(line);
    charCount += line.length + 1;
  }

  // Trim trailing empty lines or bare heading/fence opener left dangling at the cut edge
  while (kept.length > 1) {
    const last = kept[kept.length - 1]!.trim();
    if (!last || /^#{1,6}\s*$/.test(last)) {
      kept.pop();
    } else if (/^(`{3,}|~{3,})/.test(last) && openFenceMarker !== null) {
      kept.pop();
      openFenceMarker = null;
    } else {
      break;
    }
  }

  let preview = kept.join("\n").trimEnd();
  if (openFenceMarker !== null) {
    preview = `${preview}\n${openFenceMarker}`;
  } else {
    // Ensure last prose line doesn't end with an unclosed inline backtick
    const lastNl = preview.lastIndexOf("\n");
    const tailLine = preview.slice(lastNl + 1);
    if ((tailLine.match(/`/g) ?? []).length % 2 === 1) {
      const idx = preview.lastIndexOf("`");
      if (idx > lastNl) preview = preview.slice(0, idx).trimEnd();
    }
  }

  return { preview, truncated: true };
}

const HEARTBEAT_STATUS_RE = /^(?:progress|heartbeat|running|working|status_update|pending|in_progress)$/i;
const HEARTBEAT_LINE_RE =
  /^(?:[-*]\s*)?(?:\[(?:进度|心跳|progress|heartbeat|状态更新|中间汇报)\]|\[\d{2}:\d{2}(?::\d{2})?\]\s*(?:进度|心跳|状态|正在|已耗时)|(?:进度更新|过程心跳|心跳日志)\s*[:：]|(?:⏱|⏳)\s*)/i;
const CHINESE_PROGRESS_LINE_RE =
  /^\s*(?:[-*]\s*)?(?:正在|已开始|等待|拉取中|编译中|执行中|排查中|同步中|检查中)/;
const CHINESE_PROGRESS_MAX_LEN = 120;

function isChineseProgressLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length >= CHINESE_PROGRESS_MAX_LEN) return false;
  return CHINESE_PROGRESS_LINE_RE.test(line);
}

export interface GroupedChildReport {
  key: string;
  eventId: string;
  botName: string;
  childSessionId?: string;
  status?: string;
  finalBody: string;
  heartbeats: string[];
  createdAt?: number;
}

interface ParsedBodyBlock {
  lines: string[];
  isCodeFence: boolean;
  isHeading: boolean;
}

export function extractBodyHeartbeats(body: string): { finalBody: string; heartbeats: string[] } {
  const normalized = body.replace(/\r\n/g, "\n").trim();
  if (!normalized) return { finalBody: "", heartbeats: [] };

  // Pass 1: Extract explicit heartbeat sections & tagged progress lines (fence-aware)
  const rawLines = normalized.split("\n");
  const heartbeats: string[] = [];
  const pass1Lines: string[] = [];
  let inCodeFence = false;
  let openFenceChar: "`" | "~" | null = null;
  let openFenceLen = 0;
  let inHeartbeatSection = false;

  for (const line of rawLines) {
    const trimmed = line.trim();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const ch = marker[0] as "`" | "~";
      if (!inCodeFence) {
        inCodeFence = true;
        openFenceChar = ch;
        openFenceLen = marker.length;
      } else if (ch === openFenceChar && marker.length >= openFenceLen && trimmed === marker) {
        inCodeFence = false;
        openFenceChar = null;
        openFenceLen = 0;
      }
    }
    if (!inCodeFence) {
      if (/^#{1,4}\s*(?:过程心跳|心跳日志|过程日志|中间进度|progress\s+log)/i.test(trimmed)) {
        inHeartbeatSection = true;
        continue;
      }
      if (inHeartbeatSection && /^#{1,4}\s+/.test(trimmed)) {
        inHeartbeatSection = false;
      }
      if (inHeartbeatSection) {
        if (trimmed) heartbeats.push(trimmed);
        continue;
      }
      if (HEARTBEAT_LINE_RE.test(trimmed)) {
        heartbeats.push(trimmed);
        continue;
      }
    }
    pass1Lines.push(line);
  }

  // Pass 2: Partition remaining content into fence-aware blocks and fold Chinese progress lines / blocks
  // when followed by subsequent paragraphs or conclusions (FE-P1-5).
  const blocks: ParsedBodyBlock[] = [];
  let currLines: string[] = [];
  let currIsCode = false;
  let blockFenceChar: "`" | "~" | null = null;
  let blockFenceLen = 0;

  const flushBlock = () => {
    if (currLines.length === 0) return;
    const firstNonEmpty = currLines.find((l) => l.trim().length > 0)?.trim() ?? "";
    blocks.push({
      lines: currLines,
      isCodeFence: currIsCode,
      isHeading: !currIsCode && /^#{1,6}\s+/.test(firstNonEmpty),
    });
    currLines = [];
    currIsCode = false;
  };

  for (const line of pass1Lines) {
    const trimmed = line.trim();
    if (blockFenceChar !== null) {
      currLines.push(line);
      const closeMatch = /^(`{3,}|~{3,})$/.exec(trimmed);
      if (closeMatch && closeMatch[1]![0] === blockFenceChar && closeMatch[1]!.length >= blockFenceLen) {
        blockFenceChar = null;
        blockFenceLen = 0;
        flushBlock();
      }
      continue;
    }

    const openMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (openMatch) {
      flushBlock();
      currIsCode = true;
      blockFenceChar = openMatch[1]![0] as "`" | "~";
      blockFenceLen = openMatch[1]!.length;
      currLines.push(line);
      continue;
    }

    if (!trimmed || /^[-*_]{3,}$/.test(trimmed)) {
      flushBlock();
      continue;
    }

    if (/^#{1,6}\s+/.test(trimmed)) {
      flushBlock();
      currLines.push(line);
      continue;
    }

    currLines.push(line);
  }
  flushBlock();

  const keptBlocks: ParsedBodyBlock[] = [];
  let seenHeading = false;

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    const hasFollowingBlock = i < blocks.length - 1;
    const nonEmptyLines = block.lines.filter((l) => l.trim().length > 0);

    if (!block.isCodeFence && !block.isHeading && !seenHeading && nonEmptyLines.length > 0) {
      const allLinesAreChineseProgress = nonEmptyLines.every((l) => isChineseProgressLine(l));

      if (allLinesAreChineseProgress) {
        if (hasFollowingBlock) {
          for (const l of nonEmptyLines) {
            heartbeats.push(l.trim());
          }
          continue;
        }
        // Sole/final block consisting purely of multiple Chinese progress lines: keep last as preview
        if (nonEmptyLines.length > 1) {
          for (let j = 0; j < nonEmptyLines.length - 1; j++) {
            heartbeats.push(nonEmptyLines[j]!.trim());
          }
          keptBlocks.push({
            lines: [nonEmptyLines[nonEmptyLines.length - 1]!],
            isCodeFence: false,
            isHeading: false,
          });
          continue;
        }
      } else if (
        hasFollowingBlock &&
        nonEmptyLines.length <= 3 &&
        isChineseProgressLine(nonEmptyLines[0]!) &&
        nonEmptyLines.every((l) => l.trim().length < CHINESE_PROGRESS_MAX_LEN)
      ) {
        // Short multi-line progress update block preceding a later block/conclusion
        heartbeats.push(nonEmptyLines.map((l) => l.trim()).join(" "));
        continue;
      } else {
        // Leading contiguous Chinese progress lines directly followed by conclusion lines in the same block
        let leadCount = 0;
        while (leadCount < block.lines.length && isChineseProgressLine(block.lines[leadCount]!)) {
          leadCount += 1;
        }
        if (leadCount > 0 && leadCount < block.lines.length) {
          for (let j = 0; j < leadCount; j++) {
            heartbeats.push(block.lines[j]!.trim());
          }
          const tailLines = block.lines.slice(leadCount);
          const firstTail = tailLines.find((l) => l.trim().length > 0)?.trim() ?? "";
          const tailIsHeading = /^#{1,6}\s+/.test(firstTail);
          if (tailIsHeading) seenHeading = true;
          keptBlocks.push({
            lines: tailLines,
            isCodeFence: false,
            isHeading: tailIsHeading,
          });
          continue;
        }
      }
    }

    if (block.isHeading) {
      seenHeading = true;
    }
    keptBlocks.push(block);
  }

  const finalBody = keptBlocks
    .map((b) => b.lines.join("\n"))
    .join("\n\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  // Never drop everything if the entire body consisted only of heartbeat lines
  if (!finalBody && heartbeats.length > 0) {
    return { finalBody: heartbeats[heartbeats.length - 1]!, heartbeats: heartbeats.slice(0, -1) };
  }
  return { finalBody, heartbeats };
}

export function groupChildReportsForTurn(
  reports: Array<Pick<TurnChildReportItem, "botName" | "childSessionId" | "status" | "body" | "eventId"> & { createdAt?: number }>,
): GroupedChildReport[] {
  const groups = new Map<string, GroupedChildReport & { hasFinal: boolean }>();
  const order: string[] = [];

  for (let i = 0; i < reports.length; i++) {
    const rep = reports[i]!;
    const key = rep.childSessionId ? `sess:${rep.childSessionId}` : `bot:${rep.botName}`;
    const isHeartbeatStatus = Boolean(rep.status && HEARTBEAT_STATUS_RE.test(rep.status.trim()));
    const extracted = extractBodyHeartbeats(rep.body || "");

    const existing = groups.get(key);
    if (!existing) {
      order.push(key);
      groups.set(key, {
        key,
        eventId: rep.eventId,
        botName: rep.botName,
        childSessionId: rep.childSessionId,
        status: rep.status,
        finalBody: isHeartbeatStatus ? "" : extracted.finalBody,
        hasFinal: !isHeartbeatStatus && Boolean(extracted.finalBody),
        heartbeats: isHeartbeatStatus
          ? [...extracted.heartbeats, ...(extracted.finalBody ? [extracted.finalBody] : [])]
          : extracted.heartbeats,
        createdAt: rep.createdAt,
      });
    } else if (!isHeartbeatStatus) {
      if (existing.hasFinal && existing.finalBody) {
        existing.heartbeats.push(existing.finalBody);
      }
      existing.finalBody = extracted.finalBody;
      existing.hasFinal = Boolean(extracted.finalBody);
      existing.heartbeats.push(...extracted.heartbeats);
      existing.status = rep.status ?? existing.status;
      existing.eventId = rep.eventId;
      existing.createdAt = rep.createdAt ?? existing.createdAt;
    } else {
      existing.heartbeats.push(...extracted.heartbeats);
      if (extracted.finalBody) existing.heartbeats.push(extracted.finalBody);
      if (!existing.status && rep.status) existing.status = rep.status;
    }
  }

  return order.map((k) => {
    const { hasFinal: _hasFinal, ...group } = groups.get(k)!;
    if (!group.finalBody && group.heartbeats.length > 0) {
      return {
        ...group,
        finalBody: group.heartbeats[group.heartbeats.length - 1]!,
        heartbeats: group.heartbeats.slice(0, -1),
      };
    }
    return group;
  });
}

function getChildReportStatusDisplay(status?: string): { label: string; badgeClass: string } | null {
  const raw = status?.trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (lower === "succeeded" || lower === "completed" || lower === "ok" || lower === "success" || lower === "done") {
    return { label: "已完成", badgeClass: "ui-badge-ok" };
  }
  if (lower === "failed" || lower === "error" || lower === "timeout") {
    return { label: "执行失败", badgeClass: "ui-badge-danger" };
  }
  if (lower === "cancelled" || lower === "canceled") {
    return { label: "已中止", badgeClass: "" };
  }
  if (HEARTBEAT_STATUS_RE.test(lower)) {
    return { label: "执行中", badgeClass: "ui-badge-accent" };
  }
  return { label: raw, badgeClass: "" };
}

function ChildReportCard({
  report,
  childSession,
  theme,
  onOpenChildSession,
  onOpenFile,
}: {
  report: GroupedChildReport;
  childSession?: SessionSummary;
  theme: "light" | "dark";
  onOpenChildSession?: (childSessionId: string) => void;
  onOpenFile?: (filePath: string) => void;
}) {
  const [heartbeatsOpen, setHeartbeatsOpen] = useState(false);
  const [expandedInline, setExpandedInline] = useState(false);

  const statusDisplay = getChildReportStatusDisplay(report.status);
  const durationMs = useMemo(() => {
    if (!childSession) return 0;
    const endTs = Math.max(childSession.updatedAt || 0, report.createdAt || 0);
    return endTs > childSession.createdAt ? endTs - childSession.createdAt : 0;
  }, [childSession, report.createdAt]);

  const { preview, truncated } = useMemo(
    () => truncateMarkdownSafely(report.finalBody || "_（无正文内容）_"),
    [report.finalBody],
  );

  const renderedMarkdown = expandedInline ? report.finalBody || "_（无正文内容）_" : preview;
  const showFade = truncated && !expandedInline;

  return (
    <div
      data-testid="child-report-card"
      data-status={report.status ?? ""}
      style={{
        border: "1px solid var(--border-hairline)",
        borderLeft: "3px solid var(--accent-teal)",
        borderRadius: 10,
        padding: "10px 14px",
        background: "var(--bg-surface)",
        boxShadow: "var(--shadow-xs)",
        display: "flex",
        flexDirection: "column",
        gap: 8,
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
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600, flexWrap: "wrap" }}>
          <MessageSquareShare size={14} color="var(--accent-teal)" style={{ flexShrink: 0 }} />
          <span>子 Bot 协作回报 · {report.botName}</span>
          {statusDisplay && (
            <span className={`ui-badge ${statusDisplay.badgeClass}`} title={report.status}>
              {statusDisplay.label}
            </span>
          )}
          {durationMs > 0 && (
            <span className="mono" style={{ fontSize: 11, fontWeight: 400, color: "var(--text-muted)" }}>
              · {formatDurationHuman(durationMs)}
            </span>
          )}
        </span>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          {report.childSessionId && onOpenChildSession && (
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              onClick={() => onOpenChildSession(report.childSessionId!)}
            >
              查看子会话全文
            </button>
          )}
        </div>
      </div>

      {report.heartbeats.length > 0 && (
        <div
          style={{
            border: "1px solid var(--border-hairline)",
            borderRadius: 8,
            background: "var(--bg-subtle)",
            overflow: "hidden",
          }}
        >
          <button
            type="button"
            data-testid="child-report-heartbeats-toggle"
            onClick={() => setHeartbeatsOpen((v) => !v)}
            style={{
              width: "100%",
              border: "none",
              background: "transparent",
              padding: "5px 10px",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 6,
              cursor: "pointer",
              fontSize: 11.5,
              color: "var(--text-muted)",
            }}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
              <Clock size={11} />
              <span>过程心跳日志 ({report.heartbeats.length} 条)</span>
            </span>
            {heartbeatsOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          </button>
          {heartbeatsOpen && (
            <div
              style={{
                borderTop: "1px solid var(--border-hairline)",
                padding: "7px 10px",
                maxHeight: 200,
                overflowY: "auto",
                display: "flex",
                flexDirection: "column",
                gap: 4,
                fontSize: 11.5,
                color: "var(--text-secondary)",
              }}
            >
              {report.heartbeats.map((hb, idx) => (
                <div key={idx} className="mono" style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                  {hb}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div style={{ position: "relative", fontSize: 13 }}>
        <MarkdownRenderer
          content={renderedMarkdown}
          eventId={`cr_${report.eventId}_${report.botName}`}
          theme={theme}
          onFileClick={onOpenFile}
        />
        {showFade && (
          <div
            aria-hidden="true"
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              bottom: 0,
              height: 44,
              background: "linear-gradient(to top, var(--bg-surface) 18%, transparent)",
              pointerEvents: "none",
            }}
          />
        )}
      </div>

      {truncated && (
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          {report.childSessionId && onOpenChildSession && (
            <button
              type="button"
              className="ui-btn ui-btn-xs"
              onClick={() => onOpenChildSession(report.childSessionId!)}
            >
              查看子会话全文
            </button>
          )}
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            onClick={() => setExpandedInline((v) => !v)}
          >
            {expandedInline ? "收起摘要" : "在此展开完整回报"}
          </button>
        </div>
      )}
    </div>
  );
}

interface UserBubbleClassification {
  kind: "delegation" | "channel" | "human";
  badgeLabel?: string;
}

/**
 * Accurately distinguishes Bot delegations (`来自 <BotName> 的委派`) from IM channel bridges
 * (`飞书通道桥接`, `Telegram 通道桥接`, `Webhook 通道桥接`), preventing false channel-bridge labels (PR-B-3 #2).
 */
function classifyUserBubbleSource(
  rawText: string,
  parsedChannel: ParsedChannelMessage,
  session: SessionSummary,
  bots: BotSummary[],
  turnIndex: number,
): UserBubbleClassification {
  const headerInfo = parsedChannel.senderInfo ?? "";
  const combinedHead = `${headerInfo}\n${rawText.slice(0, 320)}`;
  const sourceLower = (session.source ?? "").trim().toLowerCase();

  const isExplicitFeishu =
    /飞书/i.test(headerInfo) ||
    /^【[^】]*飞书[^】]*】/.test(rawText.trim()) ||
    sourceLower.includes("feishu") ||
    sourceLower.includes("lark");
  const isExplicitTelegram =
    /telegram/i.test(headerInfo) ||
    /^【[^】]*telegram[^】]*】/i.test(rawText.trim()) ||
    sourceLower.includes("telegram");
  const isExplicitWebhook =
    /webhook/i.test(headerInfo) ||
    /^【[^】]*webhook[^】]*】/i.test(rawText.trim()) ||
    sourceLower.includes("webhook");

  if (isExplicitFeishu) {
    return { kind: "channel", badgeLabel: "飞书通道桥接" };
  }
  if (isExplicitTelegram) {
    return { kind: "channel", badgeLabel: "Telegram 通道桥接" };
  }
  if (isExplicitWebhook) {
    return { kind: "channel", badgeLabel: "Webhook 通道桥接" };
  }

  // Detect explicit Bot delegation headers or known Bot names in senderInfo
  const delegatePrefixMatch =
    /(?:【来自\s*(?:Bot\s*)?([^】·•（(\n]+?)\s*(?:[·•]\s*)?(?:的委派|委派|转交|（Bot）|\(Bot\)|】)|\[DELEGAT(?:ED|ION)\s+(?:from|by)\s+([^\]]+)\]|\[From\s+Bot\s+([^\]]+)\])/i.exec(
      combinedHead,
    );
  if (delegatePrefixMatch) {
    const rawFrom = (delegatePrefixMatch[1] ?? delegatePrefixMatch[2] ?? delegatePrefixMatch[3] ?? "").trim();
    const cleanName = rawFrom.replace(/^(?:Bot|机器人)\s*/i, "").replace(/的委派$/, "").trim();
    if (cleanName && !/主人|用户|owner/i.test(cleanName)) {
      return { kind: "delegation", badgeLabel: `来自 ${cleanName} 的委派` };
    }
  }

  if (headerInfo) {
    const matchedBot = bots.find(
      (b) =>
        (b.name && headerInfo.includes(b.name)) ||
        (b.slug && headerInfo.toLowerCase().includes(b.slug.toLowerCase())) ||
        headerInfo.includes(b.id),
    );
    if (matchedBot) {
      return { kind: "delegation", badgeLabel: `来自 ${matchedBot.name} 的委派` };
    }
  }

  // Child delegation sessions (parentSessionId set) or delegation source
  const isDelegationSession =
    Boolean(session.parentSessionId) ||
    sourceLower === "delegation" ||
    sourceLower === "bot_delegation" ||
    sourceLower === "subagent" ||
    sourceLower.startsWith("delegate");
  if (isDelegationSession && (turnIndex <= 1 || parsedChannel.isWrapped)) {
    const fallbackSender = headerInfo
      .replace(/^来自\s*/, "")
      .replace(/\s*(?:的委派|委派|转交).*$/, "")
      .trim();
    const botLabel =
      fallbackSender && !/主人|用户|通道/i.test(fallbackSender) ? fallbackSender : "主控 Bot";
    return { kind: "delegation", badgeLabel: `来自 ${botLabel} 的委派` };
  }

  if (parsedChannel.isWrapped && parsedChannel.channelLabel && parsedChannel.channelLabel !== "通道桥接") {
    return { kind: "channel", badgeLabel: parsedChannel.channelLabel };
  }

  return { kind: "human" };
}

function CollapsibleUserMessageBody({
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

export interface HighlightedCodeToken {
  text: string;
  className?: string;
}

function decodeHljsHtmlEntities(text: string): string {
  return text.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos));/g, (m, hex, dec, named) => {
    if (hex) return String.fromCodePoint(parseInt(hex, 16));
    if (dec) return String.fromCodePoint(parseInt(dec, 10));
    if (named === "amp") return "&";
    if (named === "lt") return "<";
    if (named === "gt") return ">";
    if (named === "quot") return '"';
    if (named === "apos") return "'";
    return m;
  });
}

function inferApprovalCommandLanguage(rawCmd: string, toolName?: string): string {
  const trimmed = rawCmd.trim();
  const lowerTool = (toolName ?? "").toLowerCase();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return "json";
  }
  if (
    /powershell|pwsh/i.test(lowerTool) ||
    /(?:^|\s)(?:pwsh|powershell(?:\.exe)?|Get-|Set-|Remove-Item|Invoke-)/m.test(trimmed)
  ) {
    return "powershell";
  }
  if (/^\s*(?:SELECT|INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|WITH)\b/i.test(trimmed)) {
    return "sql";
  }
  if (
    /^\s*(?:#!.*python|import\s+\w+|from\s+\w+\s+import|def\s+\w+\s*\()/m.test(trimmed)
  ) {
    return "python";
  }
  if (/^\s*(?:const|let|var|function|import\s+.*from|export\s+)/m.test(trimmed)) {
    return "typescript";
  }
  return "bash";
}

/**
 * Syntax-highlights an L2 approval command block via `highlight.js` and converts the HTML output
 * into per-line React token arrays (ZERO `dangerouslySetInnerHTML`, strict line-count parity).
 */
export function highlightApprovalCommandLines(
  rawCmd: string,
  toolName?: string,
): HighlightedCodeToken[][] {
  if (!rawCmd) return [];
  const rawLines = rawCmd.split("\n");
  const plainFallback = (): HighlightedCodeToken[][] =>
    rawLines.map((line) => (line ? [{ text: line }] : []));

  if (rawCmd.length > 20_000 || rawLines.length > 400) {
    return plainFallback();
  }

  try {
    const language = inferApprovalCommandLanguage(rawCmd, toolName);
    const highlightedHtml = hljs.highlight(rawCmd, { language, ignoreIllegals: true }).value;
    const tokenRe = /<span\s+class="([^"]*)">|<\/span>|([^<]+)/g;
    const classStack: string[] = [];
    const lines: HighlightedCodeToken[][] = [[]];
    let match: RegExpExecArray | null;

    while ((match = tokenRe.exec(highlightedHtml)) !== null) {
      if (match[1] !== undefined) {
        const safeClass = match[1].replace(/[^a-zA-Z0-9 _-]/g, "").trim();
        classStack.push(safeClass);
      } else if (match[0] === "</span>") {
        classStack.pop();
      } else if (match[2] !== undefined) {
        const decoded = decodeHljsHtmlEntities(match[2]);
        const activeClass = classStack.length > 0 ? classStack[classStack.length - 1] : "";
        const parts = decoded.split("\n");
        for (let i = 0; i < parts.length; i++) {
          if (i > 0) lines.push([]);
          const part = parts[i]!;
          if (part.length > 0) {
            lines[lines.length - 1]!.push(
              activeClass ? { text: part, className: activeClass } : { text: part },
            );
          }
        }
      }
    }

    return lines.length === rawLines.length ? lines : plainFallback();
  } catch {
    return plainFallback();
  }
}

/**
 * Structured L2 Approval Card (PR-B-3 #5, P2):
 * - Clear Chinese summary + `matchedRule` badge
 * - Syntax-highlighted monospace command viewer (collapsible > 10 lines) highlighting `matchedSnippet` line with `▶`
 * - Zero duplicate bottom `commandPreview`
 */
function StructuredApprovalCard({
  approval,
  isCancelled,
  onResolve,
}: {
  approval: TurnApprovalItem;
  isCancelled: boolean;
  onResolve: (approvalId: string, decision: "allow_once" | "allow_session" | "reject") => void;
}) {
  const isPending = !approval.resolvedDecision && !isCancelled;
  const decisionLabel = isCancelled
    ? "已中止（失效）"
    : approval.resolvedDecision === "allow_once"
      ? "已允许（本次）"
      : approval.resolvedDecision === "allow_session"
        ? "已允许（本会话）"
        : approval.resolvedDecision === "reject"
          ? "已拒绝"
          : approval.resolvedDecision;

  const { summaryText, commandLines, highlightedLines, matchedLineSet, firstMatchedIdx } = useMemo(() => {
    const rawCmd = (approval.commandPreview ?? approval.matchedSnippet ?? "").replace(/\r\n/g, "\n").trim();
    let cleanSummary = (approval.summary ?? "").replace(/\r\n/g, "\n").trim();

    // Remove duplicate command content embedded in summary so command is shown strictly once
    if (rawCmd && cleanSummary) {
      if (cleanSummary === rawCmd) {
        cleanSummary = `请求执行高危操作（${approval.toolName}），请确认后放行。`;
      } else if (cleanSummary.includes(rawCmd)) {
        const stripped = cleanSummary.replace(rawCmd, "").replace(/[:：\-\s]+$/g, "").trim();
        cleanSummary = stripped || `请求执行高危操作（${approval.toolName}），请确认后放行。`;
      } else {
        const firstCmdLine = rawCmd.split("\n")[0]?.trim() ?? "";
        if (firstCmdLine.length >= 16 && cleanSummary.includes(firstCmdLine)) {
          const idx = cleanSummary.indexOf(firstCmdLine);
          const before = cleanSummary.slice(0, idx).replace(/[:：\-\s]+$/g, "").trim();
          cleanSummary = before || `请求执行高危操作（${approval.toolName}），请确认后放行。`;
        }
      }
    }

    const lines = rawCmd ? rawCmd.split("\n") : [];
    const highlighted = rawCmd ? highlightApprovalCommandLines(rawCmd, approval.toolName) : [];
    const snippet = (approval.matchedSnippet ?? "").trim();
    const matched = new Set<number>();
    if (snippet && lines.length > 0) {
      const snippetLines = snippet.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const lowerSnippet = snippet.toLowerCase();
      lines.forEach((line, idx) => {
        const lowerLine = line.toLowerCase();
        if (
          lowerLine.includes(lowerSnippet) ||
          snippetLines.some((sl) => sl.length >= 3 && lowerLine.includes(sl.toLowerCase()))
        ) {
          matched.add(idx);
        }
      });
    }
    const firstMatched = matched.size > 0 ? Math.min(...matched) : -1;
    return {
      summaryText: cleanSummary,
      commandLines: lines,
      highlightedLines: highlighted,
      matchedLineSet: matched,
      firstMatchedIdx: firstMatched,
    };
  }, [approval.commandPreview, approval.summary, approval.matchedSnippet, approval.toolName]);

  const isLongCommand = commandLines.length > 10;
  const [cmdExpanded, setCmdExpanded] = useState(!isLongCommand);

  const visibleRange = useMemo(() => {
    if (cmdExpanded || !isLongCommand) {
      return { start: 0, end: commandLines.length };
    }
    // When collapsed, center window around matchedSnippet line so culprit line is immediately visible
    if (firstMatchedIdx >= 0) {
      const start = Math.max(0, firstMatchedIdx - 3);
      const end = Math.min(commandLines.length, start + 8);
      return { start, end };
    }
    return { start: 0, end: 8 };
  }, [cmdExpanded, isLongCommand, commandLines.length, firstMatchedIdx]);

  return (
    <div
      data-testid="approval-card"
      data-cancelled={isCancelled ? "true" : "false"}
      style={{
        border: `1px solid ${isPending ? "var(--status-warn)" : "var(--border-hairline)"}`,
        borderRadius: 10,
        padding: "11px 14px",
        background: isPending ? "var(--status-warn-bg)" : "var(--bg-subtle)",
        opacity: isCancelled ? 0.72 : 1,
        display: "flex",
        flexDirection: "column",
        gap: 8,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 7, fontWeight: 600, fontSize: 13, flexWrap: "wrap" }}>
          <ShieldAlert
            size={15}
            color={isPending ? "var(--status-warn)" : "var(--text-muted)"}
            style={{ flexShrink: 0 }}
          />
          <span>L2 人工审批 · {approval.toolName}</span>
          {approval.matchedRule && (
            <span className="ui-badge ui-badge-warn mono" title="命中的高危拦截规则">
              {approval.matchedRule}
            </span>
          )}
        </span>
        {isPending ? (
          <span className="ui-badge ui-badge-warn">等待确认</span>
        ) : (
          <span className="ui-badge">{decisionLabel}</span>
        )}
      </div>

      {summaryText && (
        <div
          style={{
            fontSize: 12.5,
            lineHeight: 1.55,
            color: isCancelled ? "var(--text-muted)" : "var(--text-primary)",
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
          }}
        >
          {summaryText}
        </div>
      )}

      {commandLines.length > 0 && (
        <div
          style={{
            borderRadius: 8,
            background: "var(--bg-surface)",
            border: "1px solid var(--border-hairline)",
            overflow: "hidden",
          }}
        >
          {visibleRange.start > 0 && (
            <div
              className="mono"
              style={{
                padding: "3px 10px",
                fontSize: 11,
                color: "var(--text-faint)",
                borderBottom: "1px solid var(--border-hairline)",
                background: "var(--bg-subtle)",
              }}
            >
              … 已折叠前 {visibleRange.start} 行 …
            </div>
          )}
          <div
            className="mono hljs"
            style={{
              padding: "6px 0",
              fontSize: 12,
              lineHeight: 1.55,
              overflowX: "auto",
              background: "transparent",
            }}
          >
            {commandLines.slice(visibleRange.start, visibleRange.end).map((line, offset) => {
              const lineIdx = visibleRange.start + offset;
              const isHit = matchedLineSet.has(lineIdx);
              const tokens = highlightedLines[lineIdx];
              return (
                <div
                  key={lineIdx}
                  data-matched-snippet={isHit ? "true" : undefined}
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    padding: "1px 10px",
                    background: isHit ? "color-mix(in srgb, var(--status-danger) 14%, transparent)" : undefined,
                    borderLeft: isHit ? "3px solid var(--status-danger)" : "3px solid transparent",
                  }}
                >
                  <span
                    style={{
                      width: 16,
                      flexShrink: 0,
                      color: isHit ? "var(--status-danger)" : "transparent",
                      fontWeight: 700,
                      userSelect: "none",
                    }}
                  >
                    {isHit ? "▶" : " "}
                  </span>
                  <span
                    style={{
                      width: 28,
                      flexShrink: 0,
                      color: isHit ? "var(--status-danger)" : "var(--text-faint)",
                      fontSize: 11,
                      textAlign: "right",
                      paddingRight: 10,
                      userSelect: "none",
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    {lineIdx + 1}
                  </span>
                  <span
                    style={{
                      whiteSpace: "pre-wrap",
                      wordBreak: "break-all",
                      color: isHit ? "var(--text-primary)" : "var(--hljs-text, var(--text-secondary))",
                      fontWeight: isHit ? 600 : 400,
                      flex: 1,
                    }}
                  >
                    {tokens && tokens.length > 0
                      ? tokens.map((tok, tokIdx) =>
                          tok.className ? (
                            <span key={tokIdx} className={tok.className}>
                              {tok.text}
                            </span>
                          ) : (
                            tok.text
                          ),
                        )
                      : line || " "}
                  </span>
                </div>
              );
            })}
          </div>
          {isLongCommand && (
            <button
              type="button"
              onClick={() => setCmdExpanded((v) => !v)}
              style={{
                width: "100%",
                border: "none",
                borderTop: "1px solid var(--border-hairline)",
                background: "var(--bg-subtle)",
                padding: "5px 10px",
                cursor: "pointer",
                fontSize: 11.5,
                color: "var(--text-secondary)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                gap: 5,
              }}
            >
              {cmdExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <span>{cmdExpanded ? "收起命令" : `展开完整命令 (共 ${commandLines.length} 行)`}</span>
            </button>
          )}
        </div>
      )}

      {isPending && (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button
            type="button"
            className="ui-btn ui-btn-primary ui-btn-sm"
            onClick={() => onResolve(approval.approvalId, "allow_once")}
          >
            仅本次允许
          </button>
          <button
            type="button"
            className="ui-btn ui-btn-sm"
            onClick={() => onResolve(approval.approvalId, "allow_session")}
          >
            本会话允许
          </button>
          <button
            type="button"
            className="ui-btn ui-btn-danger ui-btn-sm"
            onClick={() => onResolve(approval.approvalId, "reject")}
          >
            拒绝
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * Inline Browser Takeover Card rendered chronologically in ConversationStage alongside
 * StructuredApprovalCard for `browser_takeover_req` / `browser_takeover_res` durable events.
 */
function BrowserTakeoverCard({
  hubUrl,
  takeover,
  liveOverrideStatus,
  nodeLabel,
  cancelling,
  onTakeover,
  onCancel,
}: {
  hubUrl: string;
  takeover: TurnTakeoverItem;
  liveOverrideStatus?: BrowserTakeoverRecord["status"];
  nodeLabel?: string;
  cancelling: boolean;
  onTakeover?: (params: BrowserTakeoverRouteParams) => void;
  onCancel: (takeoverId: string) => void;
}) {
  const [thumbFailed, setThumbFailed] = useState(false);
  const effectiveStatus = liveOverrideStatus ?? takeover.status;
  const statusMeta = getTakeoverStatusMeta(effectiveStatus);
  const thumbUrl = resolveTakeoverThumbnailUrl(
    hubUrl,
    takeover.screenshotArtifactId,
    takeover.screenshotUrl,
  );

  return (
    <div
      data-testid="browser-takeover-card"
      data-takeover-id={takeover.takeoverId}
      data-status={effectiveStatus}
      style={{
        border: `1px solid ${statusMeta.isOpen ? "var(--status-warn)" : "var(--border-hairline)"}`,
        borderRadius: 10,
        padding: "11px 14px",
        background: statusMeta.isOpen ? "var(--status-warn-bg)" : "var(--bg-subtle)",
        opacity: effectiveStatus === "cancelled" || effectiveStatus === "superseded" ? 0.78 : 1,
        display: "flex",
        flexDirection: "column",
        gap: 8,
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
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 7,
            fontWeight: 600,
            fontSize: 13,
            flexWrap: "wrap",
          }}
        >
          <Globe
            size={15}
            color={statusMeta.isOpen ? "var(--status-warn)" : "var(--text-muted)"}
            style={{ flexShrink: 0 }}
          />
          <span>浏览器人工接管</span>
          {takeover.profileId && (
            <span className="ui-badge mono" title="浏览器登录态档案">
              {takeover.profileId}
            </span>
          )}
          {(nodeLabel || takeover.nodeId) && (
            <span className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)", fontWeight: 400 }}>
              {nodeLabel || takeover.nodeId}
            </span>
          )}
        </span>
        <span className={`ui-badge ${statusMeta.badgeClass}`.trim()}>{statusMeta.label}</span>
      </div>

      {takeover.reason && (
        <div
          style={{
            fontSize: 12.5,
            lineHeight: 1.55,
            color: "var(--text-primary)",
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
          }}
        >
          {takeover.reason}
        </div>
      )}

      {takeover.hintUrl && (
        <div
          className="mono"
          style={{
            fontSize: 11.5,
            color: "var(--text-muted)",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
          title={takeover.hintUrl}
        >
          页面：{takeover.hintUrl}
        </div>
      )}

      {thumbUrl && !thumbFailed && (
        <div
          style={{
            borderRadius: 8,
            overflow: "hidden",
            border: "1px solid var(--border-hairline)",
            background: "var(--bg-surface)",
            maxWidth: 320,
          }}
        >
          <img
            src={thumbUrl}
            alt="待接管浏览器页面缩略图"
            loading="lazy"
            onError={() => setThumbFailed(true)}
            style={{
              display: "block",
              width: "100%",
              maxHeight: 160,
              objectFit: "cover",
            }}
          />
        </div>
      )}

      {!statusMeta.isOpen && (takeover.resolutionNote || takeover.ssoStatus || takeover.resolvedUrl) && (
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: 6,
            alignItems: "center",
            fontSize: 11.5,
            color: "var(--text-secondary)",
          }}
        >
          {takeover.ssoStatus && (
            <span
              className={`ui-badge ${takeover.ssoStatus === "healthy" ? "ui-badge-ok" : "ui-badge-warn"}`}
            >
              登录态：{takeover.ssoStatus === "healthy" ? "正常" : takeover.ssoStatus === "expired" ? "过期" : "异常"}
            </span>
          )}
          {takeover.resolutionNote && <span>{takeover.resolutionNote}</span>}
          {takeover.resolvedUrl && (
            <span className="mono" style={{ color: "var(--text-muted)" }}>
              {takeover.resolvedUrl}
            </span>
          )}
        </div>
      )}

      {statusMeta.isOpen && (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <button
            type="button"
            className="ui-btn ui-btn-primary ui-btn-sm"
            onClick={() =>
              onTakeover?.({
                nodeId: takeover.nodeId || undefined,
                profileId: takeover.profileId || undefined,
                leaseId: takeover.leaseId || undefined,
                takeoverId: takeover.takeoverId,
                mode: "interactive",
              })
            }
          >
            <Globe size={13} />
            <span>立即接管登录</span>
          </button>
          <button
            type="button"
            className="ui-btn ui-btn-danger-ghost ui-btn-sm"
            disabled={cancelling}
            onClick={() => onCancel(takeover.takeoverId)}
          >
            <span>{cancelling ? "取消中..." : "取消"}</span>
          </button>
        </div>
      )}
    </div>
  );
}

type TurnChronologicalBlock =
  | { kind: "tools"; key: string; tools: ToolExecutionStep[] }
  | { kind: "approval"; key: string; approval: TurnApprovalItem }
  | { kind: "takeover"; key: string; takeover: TurnTakeoverItem }
  | { kind: "decision"; key: string; decision: TurnDecisionItem };

/**
 * Interleaves tool execution batches, L2 approval cards, browser takeover cards, and
 * structured decision cards in real chronological `seq` order within a turn's unified Assistant Message Shell.
 */
function buildChronologicalWorkBlocks(
  turn: ConversationTurn,
  turnEvents: DurableEventRecord[],
): TurnChronologicalBlock[] {
  const takeovers = turn.takeovers ?? [];
  const decisions = turn.decisions ?? [];
  if (
    turn.tools.length === 0 &&
    turn.approvals.length === 0 &&
    takeovers.length === 0 &&
    decisions.length === 0
  ) {
    return [];
  }
  if (turn.approvals.length === 0 && takeovers.length === 0 && decisions.length === 0) {
    return [{ kind: "tools", key: `tools_${turn.turnIndex}_0`, tools: turn.tools }];
  }

  const seqByEventId = new Map<string, number>();
  const seqByApprovalId = new Map<string, number>();
  const seqByTakeoverId = new Map<string, number>();
  const seqByDecisionId = new Map<string, number>();
  for (const evt of turnEvents) {
    seqByEventId.set(evt.eventId, evt.seq);
    if (evt.kind === "approval_req") {
      const aid = String(evt.payload?.approvalId ?? "");
      if (aid && !seqByApprovalId.has(aid)) seqByApprovalId.set(aid, evt.seq);
    } else if (evt.kind === "browser_takeover_req") {
      const tid = String(evt.payload?.takeoverId ?? evt.payload?.id ?? "");
      if (tid && !seqByTakeoverId.has(tid)) seqByTakeoverId.set(tid, evt.seq);
    } else if (evt.kind === "decision_requested") {
      const did = String(evt.payload?.decisionId ?? evt.payload?.id ?? "");
      if (did && !seqByDecisionId.has(did)) seqByDecisionId.set(did, evt.seq);
    }
  }

  type TaggedItem =
    | { kind: "tool"; seq: number; order: number; step: ToolExecutionStep }
    | { kind: "approval"; seq: number; order: number; approval: TurnApprovalItem }
    | { kind: "takeover"; seq: number; order: number; takeover: TurnTakeoverItem }
    | { kind: "decision"; seq: number; order: number; decision: TurnDecisionItem };

  const items: TaggedItem[] = [];
  turn.tools.forEach((step, idx) => {
    items.push({
      kind: "tool",
      seq: seqByEventId.get(step.id) ?? idx,
      order: idx,
      step,
    });
  });
  turn.approvals.forEach((approval, idx) => {
    items.push({
      kind: "approval",
      seq: seqByApprovalId.get(approval.approvalId) ?? (turn.tools.length + idx),
      order: turn.tools.length + idx,
      approval,
    });
  });
  takeovers.forEach((takeover, idx) => {
    items.push({
      kind: "takeover",
      seq: seqByTakeoverId.get(takeover.takeoverId) ?? (turn.tools.length + turn.approvals.length + idx),
      order: turn.tools.length + turn.approvals.length + idx,
      takeover,
    });
  });
  decisions.forEach((decision, idx) => {
    const base = turn.tools.length + turn.approvals.length + takeovers.length + idx;
    items.push({
      kind: "decision",
      seq: seqByDecisionId.get(decision.decisionId) ?? base,
      order: base,
      decision,
    });
  });

  items.sort((a, b) => a.seq - b.seq || a.order - b.order);

  const blocks: TurnChronologicalBlock[] = [];
  let pendingTools: ToolExecutionStep[] = [];

  const flushTools = () => {
    if (pendingTools.length > 0) {
      blocks.push({
        kind: "tools",
        key: `tools_${turn.turnIndex}_${blocks.length}`,
        tools: pendingTools,
      });
      pendingTools = [];
    }
  };

  for (const item of items) {
    if (item.kind === "tool") {
      pendingTools.push(item.step);
    } else if (item.kind === "approval") {
      flushTools();
      blocks.push({
        kind: "approval",
        key: `appr_${item.approval.approvalId}`,
        approval: item.approval,
      });
    } else if (item.kind === "takeover") {
      flushTools();
      blocks.push({
        kind: "takeover",
        key: `takeover_${item.takeover.takeoverId}`,
        takeover: item.takeover,
      });
    } else {
      flushTools();
      blocks.push({
        kind: "decision",
        key: `decision_${item.decision.decisionId}`,
        decision: item.decision,
      });
    }
  }
  flushTools();
  return blocks;
}

function ChannelBridgeContextToggle({ context }: { context: string }) {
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

function formatShortHM(ts?: number | null): string {
  if (!ts || !Number.isFinite(ts)) return "";
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function shortSessionTag(sessionId: string): string {
  const clean = sessionId.trim();
  if (clean.length <= 10) return clean;
  return clean.slice(0, 9);
}

interface LoadedPriorSegment {
  sessionId: string;
  generationIndex: number;
  events: DurableEventRecord[];
  generation: RolloverChainGeneration;
}

interface InPlaceRolloverTransition {
  fromSessionId: string;
  toSessionId: string;
  toGenerationIndex: number;
  rolloverReason: string | null;
  continuityBrief: string | null;
  timestamp: number;
  isJustNow: boolean;
  priorMetrics?: {
    turnCount: number;
    stepCount: number;
    tokens: TokenQuadrant;
  };
}

function RolloverChapterDivider({
  fromSessionId,
  toSessionId,
  toGenerationIndex,
  timestamp,
  isJustNow = false,
  rolloverReason,
  continuityBrief,
  priorMetrics,
  theme,
  onOpenFile,
}: {
  fromSessionId: string;
  toSessionId: string;
  toGenerationIndex: number;
  timestamp?: number | null;
  isJustNow?: boolean;
  rolloverReason?: string | null;
  continuityBrief?: string | null;
  priorMetrics?: {
    turnCount?: number;
    stepCount?: number;
    tokens?: TokenQuadrant;
  } | null;
  theme: "light" | "dark";
  onOpenFile?: (filePath: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const clockLabel = formatShortHM(timestamp);
  const fromShort = shortSessionTag(fromSessionId);
  const toShort = shortSessionTag(toSessionId);
  const cacheHitPct = priorMetrics?.tokens
    ? computeCacheHitPercent(priorMetrics.tokens.grossInput, priorMetrics.tokens.cachedInput)
    : 0;

  return (
    <div style={{ width: "100%" }} data-testid="rollover-chapter-divider">
      <div className="nous-rollover-divider">
        <button
          type="button"
          className="nous-rollover-divider-btn"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          title={`滚新交接 (${fromSessionId} → ${toSessionId}) · 点击展开/收起交接简报`}
        >
          <Zap size={12} style={{ color: "var(--status-warn)", flexShrink: 0 }} />
          <span>
            {isJustNow
              ? `刚刚 · 已自动滚新开启 Gen#${toGenerationIndex}`
              : `${clockLabel ? `${clockLabel} ` : ""}已滚新至 Gen#${toGenerationIndex}`}
          </span>
          <span className="mono" style={{ opacity: 0.78 }}>
            ({fromShort} → {toShort})
          </span>
          <span style={{ color: "var(--accent-primary)", fontWeight: 600 }}>
            · {open ? "收起交接简报 ▲" : "查看交接简报 ▼"}
          </span>
        </button>
      </div>

      {open && (
        <div className="nous-rollover-brief-card" data-testid="rollover-brief-card">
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
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                fontWeight: 600,
                fontSize: 12,
                color: "var(--text-primary)",
              }}
            >
              <Zap size={12} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
              <span>滚新交接简报 (Continuity Brief)</span>
            </span>
            {rolloverReason && (
              <span className="ui-badge ui-badge-warn" title={rolloverReason}>
                {rolloverReason}
              </span>
            )}
          </div>

          {priorMetrics && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                flexWrap: "wrap",
                fontSize: 11.5,
                color: "var(--text-secondary)",
              }}
            >
              <span className="ui-badge">前代结算</span>
              {typeof priorMetrics.stepCount === "number" && priorMetrics.stepCount > 0 && (
                <span className="mono">{priorMetrics.stepCount} 步</span>
              )}
              {typeof priorMetrics.turnCount === "number" && (
                <span className="mono">{priorMetrics.turnCount} 轮</span>
              )}
              {priorMetrics.tokens && (
                <>
                  <span className="mono">毛输入 {formatTokenCompact(priorMetrics.tokens.grossInput)}</span>
                  <span className="mono">净新增 {formatTokenCompact(priorMetrics.tokens.uncachedInput)}</span>
                  <span className="mono">缓存命中 {cacheHitPct}%</span>
                </>
              )}
            </div>
          )}

          <div style={{ borderTop: "1px solid var(--border-hairline)", paddingTop: 8, fontSize: 12.5 }}>
            {continuityBrief && continuityBrief.trim() ? (
              <MarkdownRenderer
                content={continuityBrief}
                eventId={`rollover_brief_${fromSessionId}_${toSessionId}`}
                theme={theme}
                onFileClick={onOpenFile}
              />
            ) : (
              <div style={{ color: "var(--text-muted)", fontSize: 12 }}>
                该次滚新未记录结构化交接简报正文。
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function ConversationStage({
  hubUrl,
  theme = "light",
  session,
  bot,
  node,
  project,
  bots,
  nodes,
  workstreams = [],
  childSessions,
  liveText,
  liveThinking,
  eventTick,
  lastEventSessionId,
  reconnectTick,
  highlightTurnIndex = null,
  topBarLeftInset = 0,
  isMacOverlay = false,
  inspectorOpen = false,
  rolloverSegments,
  liveStepUsage = null,
  liveRolloverEvent = null,
  onConsumeLiveRollover,
  onSeamlessSessionRollover,
  onOpenFile,
  onClearHighlightTurn,
  onOpenBot,
  onOpenSession,
  onOpenWorkstream,
  onPromoteToWorkstream,
  pendingTakeovers = [],
  pendingDecisions = [],
  onOpenBrowserTakeover,
  onRefresh,
  onOpenInspector,
  onCreateNewSessionForBot,
}: ConversationStageProps) {
  const confirm = useConfirm();
  const [cancellingTakeoverId, setCancellingTakeoverId] = useState<string | null>(null);
  const [busyDecisionId, setBusyDecisionId] = useState<string | null>(null);
  const liveTakeoverStatusById = useMemo(
    () => new Map(pendingTakeovers.map((tk) => [tk.id, tk.status])),
    [pendingTakeovers],
  );
  const liveDecisionById = useMemo(
    () => new Map(pendingDecisions.map((d) => [d.id, d])),
    [pendingDecisions],
  );

  // Seamless continuous rollover stream identity & multi-generation stitching (§4.2, §4.3)
  const [activeStreamSessionId, setActiveStreamSessionId] = useState<string>(session.id);
  const activeStreamSessionIdRef = useRef<string>(session.id);
  const streamLaneIdRef = useRef<string>(session.logicalLaneId?.trim() || session.id);
  const [rolloverChain, setRolloverChain] = useState<RolloverChainResponse | null>(null);
  const rolloverChainRef = useRef<RolloverChainResponse | null>(null);
  rolloverChainRef.current = rolloverChain;

  const [loadedPriorSegments, setLoadedPriorSegments] = useState<LoadedPriorSegment[]>([]);
  const loadedPriorSegmentsRef = useRef<LoadedPriorSegment[]>([]);
  loadedPriorSegmentsRef.current = loadedPriorSegments;

  const [inPlaceTransitions, setInPlaceTransitions] = useState<
    Record<string, InPlaceRolloverTransition>
  >({});
  const [loadingPriorGen, setLoadingPriorGen] = useState(false);
  const loadingPriorGenRef = useRef(false);
  const autoPreloadedForSessionRef = useRef<string | null>(null);
  const autoTopLoadCooldownAtRef = useRef<number>(0);
  const lastProcessedLiveRolloverKeyRef = useRef<string>("");

  const [events, setEvents] = useState<DurableEventRecord[]>([]);
  const eventsRef = useRef<DurableEventRecord[]>(events);
  eventsRef.current = events;
  const [loadingEvents, setLoadingEvents] = useState(true);
  const [hasMoreEvents, setHasMoreEvents] = useState(false);
  const [loadingEarlierEvents, setLoadingEarlierEvents] = useState(false);
  const loadedEarlierRef = useRef(false);
  const prependAnchorRef = useRef<{
    prevScrollHeight: number;
    prevScrollTop: number;
    stickToBottom?: boolean;
  } | null>(null);

  const [prompt, setPromptState] = useState("");
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const activeBlobUrlsRef = useRef<Set<string>>(new Set());

  const clearAllAttachments = useCallback(() => {
    setAttachments((prev) => {
      for (const att of prev) {
        if (att.previewUrl) {
          activeBlobUrlsRef.current.delete(att.previewUrl);
          revokeAttachmentPreviewUrl(att.previewUrl);
        }
      }
      return [];
    });
  }, []);

  const removeAttachmentById = useCallback((id: string) => {
    setAttachments((prev) => {
      const target = prev.find((x) => x.id === id);
      if (target?.previewUrl) {
        activeBlobUrlsRef.current.delete(target.previewUrl);
        revokeAttachmentPreviewUrl(target.previewUrl);
      }
      return prev.filter((x) => x.id !== id);
    });
  }, []);

  useEffect(() => {
    const urls = activeBlobUrlsRef.current;
    return () => {
      for (const url of urls) {
        revokeAttachmentPreviewUrl(url);
      }
      urls.clear();
    };
  }, []);
  const [permissionLevel, setPermissionLevel] = useState<PermissionCapability>(() =>
    normalizePermissionCapability(bot?.permissionPolicy),
  );
  const [optimisticMsg, setOptimisticMsg] = useState<{ text: string; createdAt: number } | null>(null);
  const [sending, setSending] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(session.title ?? "");
  const [customModelInput, setCustomModelInput] = useState(session.model);
  const [providerCatalog, setProviderCatalog] = useState<ProviderCatalogEntry[]>([]);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [runningElapsedMs, setRunningElapsedMs] = useState<number>(0);
  const [rollingBackTurn, setRollingBackTurn] = useState<number | null>(null);
  const [dragHoverActive, setDragHoverActive] = useState(false);
  const [slashActiveIdx, setSlashActiveIdx] = useState(0);
  const [flashedTurn, setFlashedTurn] = useState<number | null>(null);

  // Workstream attachment dialog state (controlled Radix Dialog working cleanly on desktop & 390x844 mobile — FE-P1-2)
  const [workstreamModalOpen, setWorkstreamModalOpen] = useState(false);
  const [wsDraftId, setWsDraftId] = useState(session.workstreamId ?? "");
  const [wsDraftStageTag, setWsDraftStageTag] = useState(session.stageTag ?? "");
  const [wsDraftContextMode, setWsDraftContextMode] = useState<SessionContextMode>(
    session.contextMode ?? "standard",
  );
  const [wsIncludeSubtree, setWsIncludeSubtree] = useState(true);
  const [savingWsLink, setSavingWsLink] = useState(false);

  const openWorkstreamModal = useCallback(() => {
    setWsDraftId(session.workstreamId ?? "");
    setWsDraftStageTag(session.stageTag ?? "");
    setWsDraftContextMode(session.contextMode ?? "standard");
    setWsIncludeSubtree(true);
    setWorkstreamModalOpen(true);
  }, [session.workstreamId, session.stageTag, session.contextMode]);

  // Inline Edit-from-Here state
  const [editingTurn, setEditingTurn] = useState<{ turnIndex: number; text: string } | null>(null);

  // Smart scroll controller state (fixes StickToBottom hijack on expand — P0-12)
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const userAtBottomRef = useRef(true);
  const initialScrollDoneRef = useRef(false);
  const [showScrollBottomBtn, setShowScrollBottomBtn] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const runningStartRef = useRef<number | null>(null);
  const desktopPlatformRef = useRef<string | null>(null);

  const isRunning =
    isSessionTurnActive(session.status) ||
    (activeStreamSessionId !== session.id && Boolean(optimisticMsg || liveText || liveThinking));
  const effectiveCwd = session.worktreePath || project?.repoPath || bot?.homeDir || "";
  const dragProps = useMemo(() => macDragRegionProps(Boolean(isMacOverlay)), [isMacOverlay]);
  const sessionStatusMeta = useMemo(() => getSessionStatusMeta(session.status), [session.status]);

  const handleOpenFile = useCallback(
    (filePath: string) => {
      if (onOpenFile) {
        onOpenFile(filePath);
      } else {
        onOpenInspector("files", { filePath });
      }
    },
    [onOpenFile, onOpenInspector],
  );

  // Rollover segment awareness for predecessor dropdown & read-only banner (PR-A-P0-3)
  const rolloverChainInfo = useMemo(() => {
    const segments = rolloverSegments && rolloverSegments.length > 1 ? rolloverSegments : [];
    const currentIdx = segments.findIndex((s) => s.id === activeStreamSessionId);
    const latestSegment = segments.length > 0 ? segments[segments.length - 1]! : null;
    const latestFromChain = rolloverChain?.latestSessionId ?? null;
    const isViewingOlderSegment = Boolean(
      (latestFromChain && latestFromChain !== activeStreamSessionId) ||
        (latestSegment && latestSegment.id !== activeStreamSessionId && !latestFromChain) ||
        (activeStreamSessionId === session.id && Boolean(session.rolledOverTo)),
    );
    const targetLatestSessionId =
      latestFromChain && latestFromChain !== activeStreamSessionId
        ? latestFromChain
        : latestSegment && latestSegment.id !== activeStreamSessionId
          ? latestSegment.id
          : activeStreamSessionId === session.id
            ? session.rolledOverTo ?? null
            : null;
    return {
      segments,
      currentIdx,
      latestSegment,
      isViewingOlderSegment,
      targetLatestSessionId,
    };
  }, [rolloverSegments, rolloverChain?.latestSessionId, activeStreamSessionId, session.id, session.rolledOverTo]);

  // Programmatic textarea value setter that avoids overwriting during normal typing (preserves macOS WKWebView Cmd+Z undo stack — P1-02)
  const setPromptProgrammatically = useCallback((nextVal: string) => {
    setPromptState(nextVal);
    const el = textareaRef.current;
    if (el && el.value !== nextVal) {
      el.value = nextVal;
      el.style.height = "auto";
      el.style.height = `${Math.min(200, Math.max(44, el.scrollHeight))}px`;
    }
  }, []);

  const syncTextareaHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(200, Math.max(44, el.scrollHeight))}px`;
  }, []);

  // Seamless in-place rollover handoff (freezes old generation into stitched history, inserts live divider,
  // switches active stream target WITHOUT wiping onscreen messages or flashing blank — PR-A-P0-3 / §4.3)
  const performSeamlessRolloverHandoff = useCallback(
    (params: {
      fromSessionId: string;
      toSessionId: string;
      rolloverReason?: string | null;
      continuityBrief?: string | null;
      logicalLaneId?: string;
      generationIndex?: number;
      timestamp?: number;
      notifyParent: boolean;
    }) => {
      const { fromSessionId, toSessionId } = params;
      if (!toSessionId || fromSessionId === toSessionId) return;
      if (activeStreamSessionIdRef.current !== fromSessionId) return;

      const ts = params.timestamp ?? Date.now();
      const currentEventsSnapshot = eventsRef.current;
      const prevChain = rolloverChainRef.current;
      const existingFromGen = prevChain?.generations.find((g) => g.sessionId === fromSessionId);
      const prevGenIndex =
        existingFromGen?.generationIndex ??
        (loadedPriorSegmentsRef.current.length > 0
          ? loadedPriorSegmentsRef.current[loadedPriorSegmentsRef.current.length - 1]!.generationIndex + 1
          : 1);
      const nextGenIndex =
        typeof params.generationIndex === "number" && params.generationIndex > prevGenIndex
          ? params.generationIndex
          : prevGenIndex + 1;

      const uncachedFallback = Math.max(0, session.totalInputTokens - session.totalCachedTokens);
      const frozenTokens: TokenQuadrant = existingFromGen?.tokens ?? {
        grossInput: session.totalInputTokens,
        cachedInput: session.totalCachedTokens,
        uncachedInput: uncachedFallback,
        output: session.totalOutputTokens,
        weightedCostUnits: Math.round(
          uncachedFallback * 1.0 + session.totalCachedTokens * 0.1 + session.totalOutputTokens * 4.0,
        ),
      };

      const frozenGen: RolloverChainGeneration = existingFromGen
        ? {
            ...existingFromGen,
            status: "closed",
            rolledOverTo: toSessionId,
            rolloverReason: params.rolloverReason ?? existingFromGen.rolloverReason,
            continuityBrief: params.continuityBrief ?? existingFromGen.continuityBrief,
            closedAt: ts,
          }
        : {
            generationIndex: prevGenIndex,
            sessionId: fromSessionId,
            botId: session.botId,
            nodeId: session.nodeId,
            edgeKind: prevGenIndex === 1 ? "root" : "rollover",
            title: session.title ?? null,
            status: "closed",
            provider: session.provider,
            model: session.model,
            turnCount: session.turnCount,
            stepCount: session.stepCount ?? 0,
            tokens: frozenTokens,
            peakContextTokens: session.peakContextTokens ?? session.lastTurnContextTokens ?? 0,
            contextWindowTokens: session.contextWindowTokens ?? 200_000,
            rolledOverTo: toSessionId,
            rolloverReason: params.rolloverReason ?? null,
            continuityBrief: params.continuityBrief ?? null,
            createdAt: session.createdAt,
            updatedAt: ts,
            closedAt: ts,
          };

      setLoadedPriorSegments((prev) => {
        if (prev.some((seg) => seg.sessionId === fromSessionId)) {
          return prev.map((seg) =>
            seg.sessionId === fromSessionId
              ? {
                  ...seg,
                  events: currentEventsSnapshot.length > 0 ? currentEventsSnapshot : seg.events,
                  generation: frozenGen,
                }
              : seg,
          );
        }
        return [
          ...prev,
          {
            sessionId: fromSessionId,
            generationIndex: prevGenIndex,
            events: currentEventsSnapshot,
            generation: frozenGen,
          },
        ].sort((a, b) => a.generationIndex - b.generationIndex);
      });

      const transitionKey = `${fromSessionId}->${toSessionId}`;
      setInPlaceTransitions((prev) => ({
        ...prev,
        [transitionKey]: {
          fromSessionId,
          toSessionId,
          toGenerationIndex: nextGenIndex,
          rolloverReason: params.rolloverReason ?? null,
          continuityBrief: params.continuityBrief ?? null,
          timestamp: ts,
          isJustNow: true,
          priorMetrics: {
            turnCount: frozenGen.turnCount,
            stepCount: frozenGen.stepCount,
            tokens: frozenGen.tokens,
          },
        },
      }));

      const resolvedLaneId =
        params.logicalLaneId?.trim() ||
        prevChain?.logicalLaneId ||
        session.logicalLaneId?.trim() ||
        streamLaneIdRef.current ||
        fromSessionId;
      streamLaneIdRef.current = resolvedLaneId;

      const nextGenStub: RolloverChainGeneration = {
        generationIndex: nextGenIndex,
        sessionId: toSessionId,
        botId: session.botId,
        nodeId: session.nodeId,
        edgeKind: "rollover",
        title: session.title ?? null,
        status: "running",
        provider: session.provider,
        model: session.model,
        turnCount: 0,
        stepCount: 0,
        tokens: { grossInput: 0, cachedInput: 0, uncachedInput: 0, output: 0, weightedCostUnits: 0 },
        peakContextTokens: 0,
        contextWindowTokens: session.contextWindowTokens ?? 200_000,
        rolledOverTo: null,
        rolloverReason: null,
        continuityBrief: params.continuityBrief ?? null,
        createdAt: ts,
        updatedAt: ts,
        closedAt: null,
      };

      setRolloverChain((prev) => {
        const baseGens = prev?.generations ? [...prev.generations] : [frozenGen];
        const updatedGens = baseGens.map((g) => (g.sessionId === fromSessionId ? frozenGen : g));
        if (!updatedGens.some((g) => g.sessionId === toSessionId)) {
          updatedGens.push(nextGenStub);
        }
        return {
          logicalLaneId: resolvedLaneId,
          currentSessionId: toSessionId,
          latestSessionId: toSessionId,
          rolloverCount: Math.max(0, updatedGens.length - 1),
          generations: updatedGens,
        };
      });

      // Switch active stream target in-place WITHOUT wiping onscreen prior history or showing blank skeleton
      activeStreamSessionIdRef.current = toSessionId;
      autoPreloadedForSessionRef.current = toSessionId;
      loadedEarlierRef.current = false;
      setHasMoreEvents(false);
      setLoadingEvents(false);
      setActiveStreamSessionId(toSessionId);
      setEvents([]);
      userAtBottomRef.current = true;

      if (params.notifyParent) {
        if (onSeamlessSessionRollover) {
          onSeamlessSessionRollover(toSessionId, fromSessionId, {
            rolloverReason: params.rolloverReason ?? null,
            continuityBrief: params.continuityBrief ?? null,
            logicalLaneId: resolvedLaneId,
          });
        } else {
          onOpenSession?.(toSessionId);
        }
      }
      onRefresh();
    },
    [session, onSeamlessSessionRollover, onOpenSession, onRefresh],
  );

  // Cache desktop platform for smart cross-node drag-drop detection (P0-05)
  useEffect(() => {
    void getDesktopRuntimeInfo().then((info) => {
      desktopPlatformRef.current = info?.platform ?? null;
    });
  }, []);

  // Load provider model catalog for real model preset selector (P1-08)
  useEffect(() => {
    let cancelled = false;
    void hubFetch<{ providers: ProviderCatalogEntry[] }>(hubUrl, "/api/v1/providers/models")
      .then((res) => {
        if (!cancelled) setProviderCatalog(res.providers ?? []);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [hubUrl]);

  useEffect(() => {
    setTitleDraft(session.title ?? "");
    setCustomModelInput(session.model);
    setWsDraftId(session.workstreamId ?? "");
    setWsDraftStageTag(session.stageTag ?? "");
    setWsDraftContextMode(session.contextMode ?? "standard");
    const botCap = normalizePermissionCapability(bot?.permissionPolicy);
    setPermissionLevel((prev) => {
      const ceiling = PERMISSION_RANK[botCap];
      const curr = PERMISSION_RANK[prev];
      return curr > ceiling ? botCap : prev;
    });
  }, [
    session.id,
    session.title,
    session.model,
    session.workstreamId,
    session.stageTag,
    session.contextMode,
    bot?.permissionPolicy,
  ]);

  // Sync `session.id` prop changes:
  // - Same as `activeStreamSessionId` (post in-place rollover parent catch-up): preserve stitched history!
  // - Any other `session.id` change (manual navigation, predecessor inspection, or「回到最新段」jumping Gen#1 -> Gen#3):
  //   always perform a clean reset and load the true `rolloverChain` (FE-R2-P1-1).
  //   In-place rollover MUST ONLY trigger from `sendTurnPrompt` receipt or an unconsumed `liveRolloverEvent`.
  useEffect(() => {
    const incomingLane = session.logicalLaneId?.trim();
    if (
      resolveSessionPropSyncAction(session.id, activeStreamSessionIdRef.current) ===
      "preserve_stitched"
    ) {
      if (incomingLane) {
        streamLaneIdRef.current = incomingLane;
      }
      return;
    }

    activeStreamSessionIdRef.current = session.id;
    streamLaneIdRef.current = incomingLane || session.id;
    setActiveStreamSessionId(session.id);
    setRolloverChain(null);
    setLoadedPriorSegments([]);
    setInPlaceTransitions({});
    setLoadingPriorGen(false);
    loadingPriorGenRef.current = false;
    autoPreloadedForSessionRef.current = null;
    lastProcessedLiveRolloverKeyRef.current = "";

    initialScrollDoneRef.current = false;
    userAtBottomRef.current = true;
    loadedEarlierRef.current = false;
    prependAnchorRef.current = null;
    setLoadingEvents(true);
    setHasMoreEvents(false);
    setLoadingEarlierEvents(false);
    setEvents([]);
    setOptimisticMsg(null);
    clearAllAttachments();
    setEditingTurn(null);
    setShowScrollBottomBtn(false);
  }, [session.id, session.logicalLaneId, clearAllAttachments]);

  // React to live `/ws/ui` `session_rolled_over` events (e.g. IM bridge triggered background rollover)
  useEffect(() => {
    const decision = evaluateLiveRolloverEvent({
      event: liveRolloverEvent,
      activeStreamSessionId: activeStreamSessionIdRef.current,
      lastProcessedKey: lastProcessedLiveRolloverKeyRef.current,
    });
    if (decision.action === "ignore") return;
    if (decision.action === "consume_only") {
      onConsumeLiveRollover?.();
      return;
    }
    if (!liveRolloverEvent) return;
    lastProcessedLiveRolloverKeyRef.current = decision.key;
    onConsumeLiveRollover?.();
    performSeamlessRolloverHandoff({
      fromSessionId: liveRolloverEvent.fromSessionId,
      toSessionId: liveRolloverEvent.toSessionId,
      logicalLaneId: liveRolloverEvent.logicalLaneId,
      generationIndex: liveRolloverEvent.generationIndex,
      rolloverReason: liveRolloverEvent.rolloverReason ?? null,
      continuityBrief: liveRolloverEvent.continuityBrief ?? null,
      timestamp: liveRolloverEvent.timestamp ?? Date.now(),
      notifyParent: true,
    });
  }, [liveRolloverEvent, onConsumeLiveRollover, performSeamlessRolloverHandoff]);

  // Fetch full rollover chain `[Gen#1 .. Gen#N]` for the active stream session (§4.2)
  useEffect(() => {
    const controller = new AbortController();
    const targetId = activeStreamSessionId;
    void fetchSessionRolloverChain(hubUrl, targetId, { signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted || activeStreamSessionIdRef.current !== targetId) return;
        setRolloverChain(res);
        if (res.logicalLaneId) {
          streamLaneIdRef.current = res.logicalLaneId;
        }
        // Keep metadata on any already-loaded prior segments synced with fresh chain data
        if (res.generations.length > 0) {
          const genById = new Map(res.generations.map((g) => [g.sessionId, g]));
          setLoadedPriorSegments((prev) =>
            prev.length === 0
              ? prev
              : prev.map((seg) => {
                  const fresh = genById.get(seg.sessionId);
                  return fresh ? { ...seg, generationIndex: fresh.generationIndex, generation: fresh } : seg;
                }),
          );
        }
      })
      .catch(() => {
        // Older Hub or transient network error — degrade cleanly without breaking chat stream
      });
    return () => {
      controller.abort();
    };
  }, [hubUrl, activeStreamSessionId, rolloverSegments?.length]);

  // Derived rollover chain generations strictly prior to `activeStreamSessionId`
  const currentChainGenIdx = useMemo(() => {
    if (!rolloverChain) return -1;
    return rolloverChain.generations.findIndex((g) => g.sessionId === activeStreamSessionId);
  }, [rolloverChain, activeStreamSessionId]);

  const currentChainGen =
    rolloverChain && currentChainGenIdx >= 0
      ? (rolloverChain.generations[currentChainGenIdx] ?? null)
      : null;

  const priorChainGenerations = useMemo(() => {
    if (!rolloverChain || currentChainGenIdx <= 0) return [];
    return rolloverChain.generations.slice(0, currentChainGenIdx);
  }, [rolloverChain, currentChainGenIdx]);

  const unloadedPriorGenerations = useMemo(() => {
    if (priorChainGenerations.length === 0) return [];
    const loadedIds = new Set(loadedPriorSegments.map((s) => s.sessionId));
    return priorChainGenerations.filter((g) => !loadedIds.has(g.sessionId));
  }, [priorChainGenerations, loadedPriorSegments]);

  // Scoped durable events reload for active stream session (FE-P1-1):
  // ONLY refetches on target switch, matching `lastEventSessionId === activeStreamSessionId`, or WS `reconnectTick`.
  const eventsFetchAbortRef = useRef<AbortController | null>(null);
  const lastFetchedTargetRef = useRef<{ hubUrl: string; sessionId: string } | null>(null);
  const lastSeenEventTickRef = useRef<number>(eventTick);
  const lastSeenReconnectTickRef = useRef<number | undefined>(reconnectTick);

  useEffect(() => {
    return () => {
      eventsFetchAbortRef.current?.abort();
      eventsFetchAbortRef.current = null;
      lastFetchedTargetRef.current = null;
    };
  }, [hubUrl, activeStreamSessionId]);

  useEffect(() => {
    const prevTarget = lastFetchedTargetRef.current;
    const targetChanged =
      !prevTarget ||
      prevTarget.hubUrl !== hubUrl ||
      prevTarget.sessionId !== activeStreamSessionId;
    const eventTickChanged = lastSeenEventTickRef.current !== eventTick;
    const reconnectTickChanged =
      reconnectTick !== undefined && lastSeenReconnectTickRef.current !== reconnectTick;

    lastSeenEventTickRef.current = eventTick;
    lastSeenReconnectTickRef.current = reconnectTick;

    if (
      !shouldReloadConversationEvents({
        targetChanged,
        eventTickChanged,
        reconnectTickChanged,
        activeStreamSessionId,
        lastEventSessionId,
      })
    ) {
      return;
    }

    lastFetchedTargetRef.current = { hubUrl, sessionId: activeStreamSessionId };
    eventsFetchAbortRef.current?.abort();
    const controller = new AbortController();
    eventsFetchAbortRef.current = controller;
    const targetId = activeStreamSessionId;
    void fetchSessionEvents(hubUrl, targetId, { tail: 300, signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted || activeStreamSessionIdRef.current !== targetId) return;
        if (eventsFetchAbortRef.current === controller) {
          eventsFetchAbortRef.current = null;
        }
        const incoming = res.events ?? [];
        const preMerge = mergeReloadedSessionEvents(
          eventsRef.current,
          incoming,
          loadedEarlierRef.current,
        );
        if (preMerge.resetLoadedEarlier) {
          loadedEarlierRef.current = false;
        }
        setEvents((prev) => {
          const merged = mergeReloadedSessionEvents(prev, incoming, loadedEarlierRef.current);
          if (merged.resetLoadedEarlier) {
            loadedEarlierRef.current = false;
          }
          return merged.events;
        });
        if (!loadedEarlierRef.current || preMerge.resetLoadedEarlier) {
          setHasMoreEvents(Boolean(res.hasMore));
        }
        setLoadingEvents(false);
        setOptimisticMsg((curr) => {
          if (!curr) return null;
          const matched = incoming.some(
            (e) => e.kind === "user_msg" && String(e.payload.text ?? "").trim() === curr.text.trim(),
          );
          return matched ? null : curr;
        });
      })
      .catch(() => {
        if (eventsFetchAbortRef.current === controller) {
          eventsFetchAbortRef.current = null;
        }
        if (!controller.signal.aborted && activeStreamSessionIdRef.current === targetId) {
          setLoadingEvents(false);
        }
      });
  }, [hubUrl, activeStreamSessionId, eventTick, lastEventSessionId, reconnectTick]);

  // Upward lazy-loading of the next contiguous prior generation (Gen#K) with exact scroll preservation (§4.2 #1)
  const handleLoadPriorGeneration = useCallback(
    async (opts?: { silentAuto?: boolean; tail?: number }) => {
      if (loadingPriorGenRef.current) return;
      const chain = rolloverChainRef.current;
      if (!chain) return;
      const curIdx = chain.generations.findIndex((g) => g.sessionId === activeStreamSessionIdRef.current);
      if (curIdx <= 0) return;
      const loadedIds = new Set(loadedPriorSegmentsRef.current.map((s) => s.sessionId));
      const remaining = chain.generations.slice(0, curIdx).filter((g) => !loadedIds.has(g.sessionId));
      const targetGen = remaining[remaining.length - 1];
      if (!targetGen) return;

      const streamSessionSnapshot = activeStreamSessionIdRef.current;
      loadingPriorGenRef.current = true;
      setLoadingPriorGen(true);
      try {
        const res = await fetchSessionEvents(hubUrl, targetGen.sessionId, {
          tail: opts?.tail ?? 300,
        });
        if (activeStreamSessionIdRef.current !== streamSessionSnapshot) return;
        const container = scrollContainerRef.current;
        if (container) {
          prependAnchorRef.current = {
            prevScrollHeight: container.scrollHeight,
            prevScrollTop: container.scrollTop,
            stickToBottom: Boolean(opts?.silentAuto && userAtBottomRef.current),
          };
        }
        setLoadedPriorSegments((prev) => {
          if (prev.some((seg) => seg.sessionId === targetGen.sessionId)) return prev;
          return [
            ...prev,
            {
              sessionId: targetGen.sessionId,
              generationIndex: targetGen.generationIndex,
              events: res.events ?? [],
              generation: targetGen,
            },
          ].sort((a, b) => a.generationIndex - b.generationIndex);
        });
      } catch (err) {
        prependAnchorRef.current = null;
        if (!opts?.silentAuto) {
          toast.error(err instanceof Error ? err.message : "加载更早的历史章节失败");
        }
      } finally {
        loadingPriorGenRef.current = false;
        setLoadingPriorGen(false);
      }
    },
    [hubUrl],
  );

  // Auto-preload the immediately adjacent prior generation's tail once when opening a rolled-over session (§4.2 #1)
  useEffect(() => {
    if (
      loadingEvents ||
      rolloverChainInfo.isViewingOlderSegment ||
      unloadedPriorGenerations.length === 0 ||
      loadedPriorSegments.length > 0 ||
      autoPreloadedForSessionRef.current === activeStreamSessionId
    ) {
      return;
    }
    autoPreloadedForSessionRef.current = activeStreamSessionId;
    void handleLoadPriorGeneration({ silentAuto: true, tail: 150 });
  }, [
    loadingEvents,
    rolloverChainInfo.isViewingOlderSegment,
    unloadedPriorGenerations.length,
    loadedPriorSegments.length,
    activeStreamSessionId,
    handleLoadPriorGeneration,
  ]);

  // Upward pagination handler preserving scroll position when prepending earlier messages (PR-B-3 #7)
  const handleLoadEarlierEvents = useCallback(async () => {
    if (loadingEarlierEvents || !hasMoreEvents || events.length === 0) return;
    const earliestSeq = events[0]!.seq;
    const container = scrollContainerRef.current;
    setLoadingEarlierEvents(true);
    try {
      const res = await fetchSessionEvents(hubUrl, activeStreamSessionIdRef.current, {
        beforeSeq: earliestSeq,
        tail: 200,
      });
      const older = res.events ?? [];
      if (container) {
        prependAnchorRef.current = {
          prevScrollHeight: container.scrollHeight,
          prevScrollTop: container.scrollTop,
        };
      }
      loadedEarlierRef.current = true;
      setEvents((prev) => {
        if (older.length === 0) return prev;
        const bySeq = new Map<number, DurableEventRecord>();
        for (const e of older) bySeq.set(e.seq, e);
        for (const e of prev) bySeq.set(e.seq, e);
        return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
      });
      setHasMoreEvents(Boolean(res.hasMore) && older.length > 0);
    } catch (err) {
      prependAnchorRef.current = null;
      toast.error(err instanceof Error ? err.message : "加载更早消息失败");
    } finally {
      setLoadingEarlierEvents(false);
    }
  }, [events, hasMoreEvents, hubUrl, loadingEarlierEvents]);

  // Restore scroll offset immediately after older events or prior chapters are prepended so reading never jumps
  useLayoutEffect(() => {
    const anchor = prependAnchorRef.current;
    const container = scrollContainerRef.current;
    if (!anchor || !container) return;
    prependAnchorRef.current = null;
    if (anchor.stickToBottom) {
      container.scrollTop = container.scrollHeight;
      return;
    }
    const delta = container.scrollHeight - anchor.prevScrollHeight;
    if (delta > 0) {
      container.scrollTop = anchor.prevScrollTop + delta;
    }
  }, [events, loadedPriorSegments]);

  // Context window single-step water-level calculation (§4.2 #3, P2 #1)
  const contextWaterLevel = useMemo(() => {
    const hasLiveStep = Boolean(
      liveStepUsage && (!liveStepUsage.sessionId || liveStepUsage.sessionId === activeStreamSessionId),
    );
    const liveMatches = hasLiveStep ? liveStepUsage!.currentContextTokens : undefined;
    const isSameSession = activeStreamSessionId === session.id;
    const peak =
      liveMatches ??
      (isSameSession
        ? (session.peakContextTokens ?? session.lastTurnContextTokens ?? currentChainGen?.peakContextTokens ?? 0)
        : (currentChainGen?.peakContextTokens ?? 0));
    const windowTokens =
      session.contextWindowTokens ?? currentChainGen?.contextWindowTokens ?? 200_000;
    const totalInputTokens = hasLiveStep
      ? 0
      : isSameSession
        ? (session.totalInputTokens ?? currentChainGen?.tokens.grossInput ?? 0)
        : (currentChainGen?.tokens.grossInput ?? 0);
    const lastTurnInputTokens = hasLiveStep
      ? 0
      : isSameSession
        ? (session.lastTurnInputTokens ?? 0)
        : 0;
    return computeContextWaterLevel(peak, windowTokens, {
      totalInputTokens,
      lastTurnInputTokens,
    });
  }, [
    liveStepUsage,
    activeStreamSessionId,
    session.id,
    session.peakContextTokens,
    session.lastTurnContextTokens,
    session.lastTurnInputTokens,
    session.totalInputTokens,
    session.contextWindowTokens,
    currentChainGen?.peakContextTokens,
    currentChainGen?.contextWindowTokens,
    currentChainGen?.tokens.grossInput,
  ]);

  // Single live running stopwatch rendered strictly in the active Assistant Message Shell header (PR-B-3 #1)
  useEffect(() => {
    if (!isRunning) {
      runningStartRef.current = null;
      setRunningElapsedMs(0);
      return;
    }
    if (runningStartRef.current === null) {
      runningStartRef.current = Date.now();
    }
    const timer = window.setInterval(() => {
      if (runningStartRef.current !== null) {
        setRunningElapsedMs(Date.now() - runningStartRef.current);
      }
    }, 250);
    return () => window.clearInterval(timer);
  }, [isRunning]);

  // Exclude any session belonging to the SAME rollover chain from inline「跨机委派」cards (FE-P1-5)
  const delegationChildSessions = useMemo(
    () =>
      filterDelegationChildSessions(childSessions, {
        session,
        activeStreamSessionId,
        rolloverSegments,
        chainGenerationIds: rolloverChain?.generations.map((g) => g.sessionId),
      }),
    [childSessions, session, activeStreamSessionId, rolloverSegments, rolloverChain],
  );

  const turns = useMemo(
    () => buildConversationTimeline(events, delegationChildSessions),
    [events, delegationChildSessions],
  );

  const eventsByTurn = useMemo(() => {
    const map = new Map<number, DurableEventRecord[]>();
    for (const evt of events) {
      const list = map.get(evt.turnIndex);
      if (list) list.push(evt);
      else map.set(evt.turnIndex, [evt]);
    }
    return map;
  }, [events]);

  // Pre-build structured timelines for stitched prior generations
  const priorSegmentTimelines = useMemo(() => {
    return loadedPriorSegments.map((seg) => {
      const segTurns = buildConversationTimeline(seg.events, delegationChildSessions);
      const segEventsByTurn = new Map<number, DurableEventRecord[]>();
      for (const evt of seg.events) {
        const list = segEventsByTurn.get(evt.turnIndex);
        if (list) list.push(evt);
        else segEventsByTurn.set(evt.turnIndex, [evt]);
      }
      return { seg, turns: segTurns, eventsByTurn: segEventsByTurn };
    });
  }, [loadedPriorSegments, delegationChildSessions]);

  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const childSessionById = useMemo(
    () => new Map(delegationChildSessions.map((cs) => [cs.id, cs])),
    [delegationChildSessions],
  );

  // Determine whether live streaming attaches inside the last open turn shell (zero stream-end jump!)
  const hasLiveStream = Boolean(liveThinking || liveText || isRunning);
  const lastTurn = turns.length > 0 ? turns[turns.length - 1]! : null;
  const liveAttachesToLastTurn = Boolean(
    hasLiveStream &&
      !optimisticMsg &&
      lastTurn &&
      !lastTurn.assistantFinal &&
      !lastTurn.error &&
      !lastTurn.cancelled,
  );
  const latestFinalTurnIndex = useMemo(() => {
    for (let i = turns.length - 1; i >= 0; i--) {
      if (turns[i]!.assistantFinal) return turns[i]!.turnIndex;
    }
    return null;
  }, [turns]);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    const el = scrollContainerRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
    userAtBottomRef.current = true;
    setShowScrollBottomBtn(false);
  }, []);

  const handleContainerScroll = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atBottom = distanceFromBottom < 72;
    userAtBottomRef.current = atBottom;
    const canScroll = el.scrollHeight > el.clientHeight + 80;
    setShowScrollBottomBtn(!atBottom && canScroll);

    // Auto-trigger loading next prior generation when user scrolls near the top (§4.2 #1)
    if (
      initialScrollDoneRef.current &&
      canScroll &&
      el.scrollTop <= 72 &&
      !hasMoreEvents &&
      !loadingEarlierEvents &&
      !loadingPriorGenRef.current &&
      unloadedPriorGenerations.length > 0
    ) {
      const now = Date.now();
      if (now - autoTopLoadCooldownAtRef.current >= 650) {
        autoTopLoadCooldownAtRef.current = now;
        void handleLoadPriorGeneration();
      }
    }
  }, [hasMoreEvents, loadingEarlierEvents, unloadedPriorGenerations.length, handleLoadPriorGeneration]);

  // Initial scroll placement once events load: smoothly anchor completed long sessions to latest conclusion at bottom (PR-B-3 #2)
  useEffect(() => {
    if (loadingEvents || initialScrollDoneRef.current) return;
    initialScrollDoneRef.current = true;
    const el = scrollContainerRef.current;
    if (!el) return;

    if (highlightTurnIndex !== null && highlightTurnIndex !== undefined) {
      return; // handled by highlight effect below
    }

    if (turns.length === 0 && loadedPriorSegments.length === 0) {
      el.scrollTop = 0;
      userAtBottomRef.current = true;
      setShowScrollBottomBtn(false);
      return;
    }

    const hasConclusionOrMultiple =
      isRunning ||
      turns.length > 1 ||
      loadedPriorSegments.length > 0 ||
      turns.some((t) => Boolean(t.assistantFinal || t.error));

    window.requestAnimationFrame(() => {
      const container = scrollContainerRef.current;
      if (!container) return;
      const overflows = container.scrollHeight > container.clientHeight + 60;
      if (hasConclusionOrMultiple && overflows) {
        container.scrollTo({ top: container.scrollHeight, behavior: "smooth" });
      } else if (hasConclusionOrMultiple) {
        container.scrollTop = container.scrollHeight;
      } else {
        container.scrollTop = 0;
      }
      userAtBottomRef.current = true;
      setShowScrollBottomBtn(false);
    });
  }, [loadingEvents, isRunning, turns, loadedPriorSegments.length, highlightTurnIndex]);

  // Jump & highlight target turn when navigated from CommandPalette search (P1-14)
  useEffect(() => {
    if (loadingEvents || highlightTurnIndex === null || highlightTurnIndex === undefined) return;
    const el = scrollContainerRef.current;
    if (!el) return;
    const target = el.querySelector<HTMLElement>(`[data-turn-index="${highlightTurnIndex}"]`);
    if (target) {
      target.scrollIntoView({ behavior: "smooth", block: "center" });
      setFlashedTurn(highlightTurnIndex);
      const timer = window.setTimeout(() => {
        setFlashedTurn(null);
        onClearHighlightTurn?.();
      }, 2400);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [loadingEvents, highlightTurnIndex, turns.length, onClearHighlightTurn]);

  // ONLY auto-follow scroll during ACTIVE streaming or new optimistic turn — NEVER when expanding history (P0-12)
  useEffect(() => {
    if (!isRunning && !liveText && !liveThinking && !optimisticMsg) return;
    if (!userAtBottomRef.current) return;
    const el = scrollContainerRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [isRunning, liveText, liveThinking, optimisticMsg, turns.length]);

  // Native Tauri drag-hover overlay + smart cross-node/image upload (P0-05)
  useEffect(() => {
    const unsubHover = subscribeNativeDragHover((active) => {
      setDragHoverActive(active);
    });
    const unsubDrop = subscribeNativeFileDrop((paths) => {
      setDragHoverActive(false);
      void (async () => {
        const desktopPlatform = desktopPlatformRef.current;
        const targetIsRemote =
          isCrossOriginHub(hubUrl) ||
          (Boolean(desktopPlatform) && Boolean(node?.platform) && desktopPlatform !== node?.platform);

        let uploadedCount = 0;
        let localPathCount = 0;

        for (const p of paths) {
          const filename = p.split(/[\\/]/).pop() || p;
          const isImage = IMAGE_EXT_RE.test(filename);
          if (isImage || targetIsRemote) {
            const payload = await readDroppedFileBase64(p);
            if (payload) {
              try {
                const blob = base64ToBlob(payload.base64, payload.mimeType);
                const uploaded = await uploadArtifact(hubUrl, blob, {
                  filename: payload.filename || filename,
                  sessionId: activeStreamSessionIdRef.current,
                });
                const previewUrl = payload.mimeType.startsWith("image/")
                  ? `data:${payload.mimeType};base64,${payload.base64}`
                  : undefined;
                setAttachments((prev) => [
                  ...prev,
                  {
                    id: uploaded.artifactId,
                    kind: "artifact",
                    label: payload.filename || filename,
                    previewUrl,
                    artifact: uploaded,
                  },
                ]);
                uploadedCount += 1;
                continue;
              } catch (err) {
                toast.error(err instanceof Error ? err.message : `上传 ${filename} 失败`);
                continue;
              }
            } else if (targetIsRemote) {
              toast.warning(`无法自动上传 ${filename}（可能超过 20MB 限制或为目录）`);
              continue;
            }
          }

          setAttachments((prev) => [
            ...prev,
            {
              id: `path_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              kind: "local_path",
              label: filename,
              localPath: p,
            },
          ]);
          localPathCount += 1;
        }

        if (uploadedCount > 0 && localPathCount > 0) {
          toast.success(`已上传 ${uploadedCount} 个附件并附加 ${localPathCount} 个本地路径`);
        } else if (uploadedCount > 0) {
          toast.success(`已上传 ${uploadedCount} 个拖放附件至 Hub`);
        } else if (localPathCount > 0) {
          toast.success(`已附加 ${localPathCount} 个本地文件路径`);
        }
      })();
    });

    return () => {
      unsubHover();
      unsubDrop();
    };
  }, [hubUrl, activeStreamSessionId, node?.platform]);

  const modelGroups = useMemo(() => {
    const primary: Array<{ id: string; label: string; contextWindowTokens?: number }> = [];
    const others: Array<{ id: string; label: string; contextWindowTokens?: number }> = [];
    const seen = new Set<string>();

    const matchingProvider = providerCatalog.find(
      (p) => p.id === session.provider || p.id === bot?.defaultProvider,
    );
    if (matchingProvider) {
      for (const m of matchingProvider.models) {
        if (!seen.has(m.id)) {
          seen.add(m.id);
          primary.push(m);
        }
      }
    }
    if (session.model && !seen.has(session.model)) {
      seen.add(session.model);
      primary.unshift({ id: session.model, label: session.model });
    }
    if (bot?.defaultModel && !seen.has(bot.defaultModel)) {
      seen.add(bot.defaultModel);
      primary.push({ id: bot.defaultModel, label: bot.defaultModel });
    }

    for (const p of providerCatalog) {
      if (p.id === matchingProvider?.id) continue;
      for (const m of p.models) {
        if (!seen.has(m.id)) {
          seen.add(m.id);
          others.push({ id: m.id, label: `${m.label} (${p.label})`, contextWindowTokens: m.contextWindowTokens });
        }
      }
    }
    for (const b of bots) {
      if (b.defaultModel && !seen.has(b.defaultModel)) {
        seen.add(b.defaultModel);
        others.push({ id: b.defaultModel, label: b.defaultModel });
      }
    }

    return { primary, others };
  }, [providerCatalog, session.provider, session.model, bot?.defaultProvider, bot?.defaultModel, bots]);

  async function handleUploadFiles(files: FileList | File[]) {
    const list = Array.from(files);
    for (const file of list) {
      try {
        const uploaded = await uploadArtifact(hubUrl, file, {
          filename: file.name,
          sessionId: activeStreamSessionIdRef.current,
        });
        const previewUrl = file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined;
        if (previewUrl) {
          activeBlobUrlsRef.current.add(previewUrl);
        }
        setAttachments((prev) => [
          ...prev,
          {
            id: uploaded.artifactId,
            kind: "artifact",
            label: file.name || `图片 (${uploaded.mime})`,
            previewUrl,
            artifact: uploaded,
          },
        ]);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "附件上传失败");
      }
    }
  }

  function handlePaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === "file") {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      void handleUploadFiles(files);
    }
  }

  async function handleSaveTitle() {
    setEditingTitle(false);
    const trimmed = titleDraft.trim();
    if (trimmed === (session.title ?? "")) return;
    try {
      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(activeStreamSessionIdRef.current)}`, {
        method: "PATCH",
        body: JSON.stringify({ title: trimmed || null }),
      });
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "重命名失败");
    }
  }

  async function handleSaveWorkstreamLink() {
    setSavingWsLink(true);
    const targetSessionId = activeStreamSessionIdRef.current;
    try {
      const nextWsId = wsDraftId.trim() || null;
      if (nextWsId) {
        const bindRes = await bindSessionToWorkstream(
          hubUrl,
          nextWsId,
          targetSessionId,
          wsIncludeSubtree,
        );
        // Also persist stageTag & contextMode on the current session
        await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(targetSessionId)}`, {
          method: "PATCH",
          body: JSON.stringify({
            workstreamId: nextWsId,
            stageTag: wsDraftStageTag.trim() || null,
            contextMode: wsDraftContextMode,
          }),
        });
        setWorkstreamModalOpen(false);
        const boundCount = bindRes.updatedSessionIds?.length ?? 1;
        toast.success(
          wsIncludeSubtree && boundCount > 1
            ? `已将当前会话及 ${boundCount - 1} 个子会话归入需求`
            : "已更新会话所属需求",
        );
      } else {
        await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(targetSessionId)}`, {
          method: "PATCH",
          body: JSON.stringify({
            workstreamId: null,
            stageTag: null,
            contextMode: wsDraftContextMode,
          }),
        });
        setWorkstreamModalOpen(false);
        toast.success("已移出需求（恢复为临时对话）");
      }
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "更新需求归属失败");
    } finally {
      setSavingWsLink(false);
    }
  }

  async function handleDetachWorkstream() {
    setSavingWsLink(true);
    try {
      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(activeStreamSessionIdRef.current)}`, {
        method: "PATCH",
        body: JSON.stringify({
          workstreamId: null,
          stageTag: null,
          contextMode: "standard",
        }),
      });
      setWsDraftId("");
      setWsDraftStageTag("");
      setWsDraftContextMode("standard");
      setWorkstreamModalOpen(false);
      toast.success("已移出当前需求");
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "移出需求失败");
    } finally {
      setSavingWsLink(false);
    }
  }

  async function handleSwitchModel(nextModel: string, nextEffort?: string) {
    const m = nextModel.trim();
    if (!m) return;
    try {
      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(activeStreamSessionIdRef.current)}/switch-model`, {
        method: "POST",
        body: JSON.stringify({ model: m, effort: nextEffort ?? session.effort }),
      });
      toast.success(`已切换模型为 ${m} (${nextEffort ?? session.effort})`);
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "模型切换失败");
    }
  }

  const executeSlashCommand = useCallback(
    (cmd: string): boolean => {
      const clean = cmd.trim().toLowerCase();
      if (clean === "/new" && bot) {
        setPromptProgrammatically("");
        onCreateNewSessionForBot(bot.id);
        return true;
      }
      if (clean === "/diff") {
        setPromptProgrammatically("");
        onOpenInspector("diff");
        return true;
      }
      if (clean === "/files" || clean === "/file") {
        setPromptProgrammatically("");
        onOpenInspector("files");
        return true;
      }
      if (clean === "/terminal" || clean === "/term") {
        setPromptProgrammatically("");
        onOpenInspector("terminal");
        return true;
      }
      if (clean === "/info") {
        setPromptProgrammatically("");
        onOpenInspector("info");
        return true;
      }
      return false;
    },
    [bot, onCreateNewSessionForBot, onOpenInspector, setPromptProgrammatically],
  );

  async function sendTurnPrompt(textToSend: string, artifactRefs: UploadedArtifactRef[] = []) {
    const targetSessionId = activeStreamSessionIdRef.current;
    setOptimisticMsg({ text: textToSend, createdAt: Date.now() });
    userAtBottomRef.current = true;
    const res = await hubFetch<{
      sessionId?: string;
      rolledOverFrom?: string;
      rolloverReason?: string | null;
      continuityBrief?: string | null;
      turnIndex?: number;
      runId?: string;
    }>(hubUrl, `/api/v1/sessions/${encodeURIComponent(targetSessionId)}/turns`, {
      method: "POST",
      headers: {
        "x-caller-id": "nous-cockpit",
        "idempotency-key": `cockpit_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      },
      body: JSON.stringify({
        userPrompt: textToSend,
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        permissionLevel,
        ...(artifactRefs.length > 0 ? { artifacts: artifactRefs } : {}),
      }),
    });
    if (res?.sessionId && res.sessionId !== targetSessionId) {
      const fromId = res.rolledOverFrom || targetSessionId;
      lastProcessedLiveRolloverKeyRef.current = `${fromId}->${res.sessionId}`;
      onConsumeLiveRollover?.();
      toast.info("上下文已达滚新阈值，已原地无感续接新章节");
      performSeamlessRolloverHandoff({
        fromSessionId: fromId,
        toSessionId: res.sessionId,
        rolloverReason: res.rolloverReason ?? null,
        continuityBrief: res.continuityBrief ?? null,
        logicalLaneId: session.logicalLaneId ?? rolloverChainRef.current?.logicalLaneId ?? undefined,
        timestamp: Date.now(),
        notifyParent: true,
      });
      return;
    }
    onRefresh();
  }

  async function handleQuickReply(optionText: string) {
    const clean = optionText.trim();
    if (!clean || sending || isRunning) return;
    setSending(true);
    try {
      await sendTurnPrompt(clean);
    } catch (err) {
      setOptimisticMsg(null);
      toast.error(err instanceof Error ? err.message : "快捷回复发送失败");
    } finally {
      setSending(false);
    }
  }

  async function handleSendOrSteer() {
    const rawText = prompt.trim();
    const localPaths = attachments
      .filter((a) => a.kind === "local_path" && a.localPath)
      .map((a) => a.localPath!);
    const artifactRefs = attachments
      .filter((a) => a.kind === "artifact" && a.artifact)
      .map((a) => a.artifact!);

    if (!rawText && localPaths.length === 0 && artifactRefs.length === 0) return;

    if (executeSlashCommand(rawText)) return;

    const composedText =
      localPaths.length > 0
        ? [rawText, ...localPaths.map((p) => `[本地文件] ${p}`)].filter(Boolean).join("\n")
        : rawText || "请查看附加的文件/截图。";

    setSending(true);
    try {
      if (isRunning) {
        // Running-state smart switch: Live Steer (now cleanly forwards artifactRefs too — P1-07!)
        const res = await hubFetch<{ ok: boolean; mode?: string }>(
          hubUrl,
          `/api/v1/sessions/${encodeURIComponent(activeStreamSessionIdRef.current)}/steer`,
          {
            method: "POST",
            body: JSON.stringify({
              text: composedText,
              ...(artifactRefs.length > 0 ? { artifacts: artifactRefs } : {}),
            }),
          },
        );
        if (res.ok) {
          setPromptProgrammatically("");
          clearAllAttachments();
          toast.success(
            artifactRefs.length > 0
              ? `已发送运行中实时纠偏指令（附带 ${artifactRefs.length} 个附件）`
              : "已发送运行中实时纠偏指令 (Live Steer)",
          );
          onRefresh();
          return;
        }
      }

      setPromptProgrammatically("");
      clearAllAttachments();
      await sendTurnPrompt(composedText, artifactRefs);
    } catch (err) {
      setOptimisticMsg(null);
      setPromptProgrammatically(rawText);
      toast.error(err instanceof Error ? err.message : "发送失败");
    } finally {
      setSending(false);
    }
  }

  async function handleCancel() {
    try {
      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(activeStreamSessionIdRef.current)}/cancel`, {
        method: "POST",
        body: JSON.stringify({ reason: "cockpit_user_cancelled" }),
      });
      toast.info("已中止当前执行");
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "取消失败");
    }
  }

  async function handleResolveApproval(
    approvalId: string,
    decision: "allow_once" | "allow_session" | "reject",
  ) {
    try {
      await hubFetch(hubUrl, `/api/v1/approvals/${encodeURIComponent(approvalId)}/resolve`, {
        method: "POST",
        body: JSON.stringify({
          sessionId: activeStreamSessionIdRef.current,
          decision,
          resolvedBy: "owner-cockpit",
        }),
      });
      toast.success(
        decision === "reject"
          ? "已拒绝该 L2 操作"
          : decision === "allow_session"
            ? "已批准（本会话生效）"
            : "已批准（仅本次）",
      );
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "审批处理失败");
    }
  }

  async function handleCancelTakeover(takeoverId: string) {
    setCancellingTakeoverId(takeoverId);
    try {
      await cancelBrowserTakeover(hubUrl, takeoverId, { reason: "cockpit_conversation_cancelled" });
      toast.info("已取消浏览器人工接管请求");
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "取消接管失败");
    } finally {
      setCancellingTakeoverId(null);
    }
  }

  async function handleAnswerDecision(
    decisionId: string,
    payload: { selectedOptionIds?: string[]; customText?: string },
  ) {
    setBusyDecisionId(decisionId);
    try {
      const res = await answerDecision(hubUrl, decisionId, {
        ...payload,
        answeredBy: "owner-cockpit",
      });
      toast.success(res.resumed ? "已提交决策，Bot 正在恢复执行" : "已提交决策");
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "提交决策失败");
    } finally {
      setBusyDecisionId(null);
    }
  }

  async function handleDismissDecision(decisionId: string) {
    setBusyDecisionId(decisionId);
    try {
      await dismissDecision(hubUrl, decisionId, { dismissedBy: "owner-cockpit" });
      toast.info("已忽略此决策卡片");
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "忽略决策失败");
    } finally {
      setBusyDecisionId(null);
    }
  }

  // Inline rollback MUST always use Radix ConfirmDialog (P0-01, P0-09)
  async function handleInlineRollback(cp: CheckpointSummary) {
    if (isRunning || sending || rollingBackTurn !== null) return;
    const filesHint =
      cp.filesChanged !== undefined ? `（本轮快照记录变更 ${cp.filesChanged} 个文件）` : "";
    const ok = await confirm({
      title: `回滚工作区到第 ${cp.turnIndex} 轮快照？`,
      description: `将使用 Git 时光机原子恢复工作区到此轮结束时的状态${filesHint}，后续轮次的对话与代码变更将被回退。`,
      detail: `Turn ${cp.turnIndex} · ${cp.commitOid.slice(0, 7)} (${cp.refName})`,
      confirmLabel: "确认回滚",
      variant: "danger",
    });
    if (!ok) return;

    setRollingBackTurn(cp.turnIndex);
    try {
      const trimmedWorktreePath = session.worktreePath?.trim() || "";
      const res = await hubFetch<RollbackSessionResponse>(
        hubUrl,
        `/api/v1/sessions/${encodeURIComponent(activeStreamSessionIdRef.current)}/rollback`,
        {
          method: "POST",
          body: JSON.stringify({
            targetTurnIndex: cp.turnIndex,
            refName: cp.refName,
            ...(trimmedWorktreePath ? { worktreePath: trimmedWorktreePath } : {}),
          }),
        },
      );
      loadedEarlierRef.current = false;
      setEditingTurn(null);
      toast.success(
        res?.restored?.reason === "no_checkpoint_for_turn"
          ? `已回滚对话至第 ${cp.turnIndex} 轮（该轮无代码快照，工作区文件保持不变）`
          : `工作区已原子恢复到第 ${cp.turnIndex} 轮快照`,
      );
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "回滚失败");
    } finally {
      setRollingBackTurn(null);
    }
  }

  // True "Edit from Here" and "Retry" — rolls back to turnIndex - 1 (worktree-aware 3-way confirm, partial-failure recovery & attachment preservation)
  async function handleRollbackAndResend(
    turnIndex: number,
    nextPrompt: string,
    actionLabel: string,
    artifacts?: UploadedArtifactRef[],
  ) {
    const cleanPrompt = nextPrompt.trim();
    if (!cleanPrompt || isRunning || sending || rollingBackTurn !== null) return;

    const targetTurnIndex = Math.max(0, turnIndex - 1);
    const prevTurn = turns.find((t) => t.turnIndex === targetTurnIndex);
    const plan = buildRollbackResendPlan({
      turnIndex,
      nextPrompt: cleanPrompt,
      actionLabel,
      worktreePath: session.worktreePath,
      prevTurnCheckpointRefName: prevTurn?.checkpoint?.refName,
      sessionStatus: session.status,
    });

    const ok = await confirm(plan.confirm);
    if (!ok) return;

    setSending(true);
    try {
      await executeRollbackAndResend({
        targetTurnIndex: plan.targetTurnIndex,
        cleanPrompt,
        actionLabel,
        artifacts,
        performRollback: () =>
          hubFetch<RollbackSessionResponse>(
            hubUrl,
            `/api/v1/sessions/${encodeURIComponent(activeStreamSessionIdRef.current)}/rollback`,
            {
              method: "POST",
              body: JSON.stringify(plan.payload),
            },
          ),
        sendPrompt: (promptText, artifactRefs) => sendTurnPrompt(promptText, artifactRefs),
        onRollbackSucceeded: () => {
          setEditingTurn(null);
          loadedEarlierRef.current = false;
        },
        onResendFailedAfterRollback: (draftPrompt, draftArtifacts) => {
          setOptimisticMsg(null);
          loadedEarlierRef.current = false;
          onRefresh();
          setPromptProgrammatically(draftPrompt);
          if (draftArtifacts.length > 0) {
            setAttachments((prev) => {
              const existingIds = new Set(
                prev
                  .filter((a) => a.kind === "artifact" && a.artifact)
                  .map((a) => a.artifact!.artifactId),
              );
              const restored: PendingAttachment[] = [];
              for (const art of draftArtifacts) {
                if (existingIds.has(art.artifactId)) continue;
                restored.push({
                  id: `retry_${art.artifactId}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                  kind: "artifact",
                  label: art.filename || art.mime,
                  artifact: art,
                });
              }
              return restored.length > 0 ? [...prev, ...restored] : prev;
            });
          }
        },
        onSuccessToast: (message) => toast.success(message),
        onErrorToast: (message) => toast.error(message),
      });
    } finally {
      setSending(false);
    }
  }

  async function handleCopyText(key: string, text: string) {
    const ok = await copyTextToClipboard(text);
    if (ok) {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 1500);
    } else {
      toast.error("复制失败");
    }
  }

  const displayTitle = getSessionDisplayTitle(session, bot?.name);
  const matchedSlashCommands = useMemo(() => {
    if (!prompt.startsWith("/") || prompt.includes(" ") || prompt.length >= 16) return [];
    const lower = prompt.toLowerCase();
    return SLASH_COMMANDS.filter((item) => item.cmd.startsWith(lower));
  }, [prompt]);
  const showSlashHints = matchedSlashCommands.length > 0;

  useEffect(() => {
    setSlashActiveIdx(0);
  }, [prompt]);

  const botCapability = normalizePermissionCapability(bot?.permissionPolicy);
  const botPermissionCeiling = PERMISSION_RANK[botCapability];
  const botPermissionBadge = formatPermissionBadge(bot?.permissionPolicy);
  const pasteShortcutLabel = formatShortcut("V");
  const linkedWorkstream = useMemo(
    () => (session.workstreamId ? workstreams.find((w) => w.id === session.workstreamId) ?? null : null),
    [session.workstreamId, workstreams],
  );
  const selectableWorkstreams = useMemo(
    () =>
      workstreams.filter(
        (w) => w.status === "active" || w.id === session.workstreamId,
      ),
    [workstreams, session.workstreamId],
  );

  const effectiveRolloverCount = Math.max(
    rolloverChain?.rolloverCount ?? 0,
    rolloverChainInfo.segments.length > 1 ? rolloverChainInfo.segments.length - 1 : 0,
  );
  const rolloverBadgeLabel = formatRolloverBadge(effectiveRolloverCount);

  const unloadedPriorAnchorLabel = useMemo(() => {
    if (unloadedPriorGenerations.length === 0) return "";
    const first = unloadedPriorGenerations[0]!;
    const last = unloadedPriorGenerations[unloadedPriorGenerations.length - 1]!;
    const startClock = formatShortHM(first.createdAt);
    const endClock = formatShortHM(last.closedAt ?? last.updatedAt);
    const timeRange =
      startClock && endClock && startClock !== endClock
        ? `${startClock}–${endClock}`
        : startClock || endClock;
    const genRange =
      unloadedPriorGenerations.length === 1
        ? `Gen#${first.generationIndex}`
        : `Gen#${first.generationIndex} ~ Gen#${last.generationIndex}`;
    return timeRange
      ? `↑ 展开加载更早的历史章节（${genRange} · ${timeRange}）`
      : `↑ 展开加载更早的历史章节（${genRange}）`;
  }, [unloadedPriorGenerations]);

  const resolveBotIdForChildReport = useCallback(
    (rep: GroupedChildReport): string | undefined => {
      if (rep.childSessionId) {
        const matchedSess = childSessionById.get(rep.childSessionId);
        if (matchedSess?.botId) return matchedSess.botId;
      }
      const byName = bots.find(
        (b) => b.name === rep.botName || b.slug === rep.botName || b.id === rep.botName,
      );
      return byName?.id;
    },
    [childSessionById, bots],
  );

  const resolveRolloverDividerMeta = (
    fromGen: RolloverChainGeneration,
    toSessionId: string,
    toGenIndex: number,
    toGen?: RolloverChainGeneration | null,
  ) => {
    const key = `${fromGen.sessionId}->${toSessionId}`;
    const liveTrans = inPlaceTransitions[key];
    return {
      fromSessionId: fromGen.sessionId,
      toSessionId,
      toGenerationIndex: liveTrans?.toGenerationIndex ?? toGen?.generationIndex ?? toGenIndex,
      timestamp: liveTrans?.timestamp ?? fromGen.closedAt ?? toGen?.createdAt ?? fromGen.updatedAt,
      isJustNow: Boolean(liveTrans?.isJustNow),
      rolloverReason: liveTrans?.rolloverReason ?? fromGen.rolloverReason ?? toGen?.rolloverReason ?? null,
      continuityBrief:
        liveTrans?.continuityBrief ?? fromGen.continuityBrief ?? toGen?.continuityBrief ?? null,
      priorMetrics: liveTrans?.priorMetrics ?? {
        turnCount: fromGen.turnCount,
        stepCount: fromGen.stepCount,
        tokens: fromGen.tokens,
      },
    };
  };

  const renderTurnBlock = (
    turn: ConversationTurn,
    turnEvents: DurableEventRecord[],
    opts: { segmentSessionId: string; readOnly: boolean; isCurrentSegment: boolean },
  ) => {
    const { segmentSessionId, readOnly, isCurrentSegment } = opts;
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
      isCurrentSegment && liveAttachesToLastTurn && turn.turnIndex === lastTurn?.turnIndex;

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
        key={`${segmentSessionId}:${turn.turnIndex}`}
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
              onOpenFile={handleOpenFile}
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

            {isEditingThisTurn ? (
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
                      void handleRollbackAndResend(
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
                  onOpenFile={handleOpenFile}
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
                  void handleCopyText(`${copyPrefix}u_${turn.turnIndex}`, parsedChannel.body)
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
                  title="从此轮编辑并重发 (Edit from Here)"
                >
                  <Pencil size={11} />
                  <span>编辑重发</span>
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
                  onResolve={(id, decision) => void handleResolveApproval(id, decision)}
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
                  onCancel={(id) => void handleCancelTakeover(id)}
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
                  onAnswer={(id, payload) => void handleAnswerDecision(id, payload)}
                  onDismiss={(id) => void handleDismissDecision(id)}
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
                  onFileClick={handleOpenFile}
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
                  onFileClick={handleOpenFile}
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
                        onClick={() => void handleQuickReply(opt)}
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
                          onClick={() => void handleInlineRollback(turn.checkpoint!)}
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
                      void handleCopyText(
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
                        void handleRollbackAndResend(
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
                      void handleRollbackAndResend(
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
                      void handleRollbackAndResend(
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
  };

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        minWidth: 0,
        background: "var(--bg-canvas)",
        position: "relative",
      }}
      onDragOver={(e) => {
        if (e.dataTransfer?.types?.includes("Files")) {
          e.preventDefault();
          setDragHoverActive(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragHoverActive(false);
      }}
      onDrop={(e) => {
        if (e.dataTransfer?.files?.length) {
          e.preventDefault();
          setDragHoverActive(false);
          void handleUploadFiles(e.dataTransfer.files);
        }
      }}
    >
      {/* Drag-and-Drop Overlay (P0-05) */}
      {dragHoverActive && (
        <div
          data-testid="drag-drop-overlay"
          style={{
            position: "absolute",
            inset: 10,
            zIndex: 40,
            borderRadius: 14,
            border: "2px dashed var(--accent-primary)",
            background: "color-mix(in srgb, var(--bg-canvas) 88%, var(--accent-primary) 12%)",
            backdropFilter: "blur(4px)",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: 8,
            pointerEvents: "none",
          }}
        >
          <Upload size={28} color="var(--accent-primary)" />
          <div style={{ fontSize: 15, fontWeight: 650, color: "var(--text-primary)" }}>
            松开即可附加图片或文件
          </div>
          <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
            图片与跨机文件将自动上传至 Hub Artifact，远端节点可直接读取
          </div>
        </div>
      )}

      {/* Unified 48px Contextual Header — container-query adaptive, Windows drag-safe (PR-A-P0-6, PR-C-2) */}
      <header
        className="nous-topbar nous-chat-topbar-container"
        {...dragProps}
        style={{
          height: "var(--topbar-height, 48px)",
          minHeight: "var(--topbar-height, 48px)",
          paddingTop: 0,
          paddingBottom: 0,
          paddingRight: 14,
          paddingLeft: Math.max(14, topBarLeftInset),
          borderBottom: "1px solid var(--border-hairline)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexShrink: 0,
        }}
      >
        <div
          {...dragProps}
          style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1, height: "100%" }}
        >
          {/* Parent Session Breadcrumb when viewing child delegation (P1-06) */}
          {session.parentSessionId && onOpenSession && (
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs nous-touch-target"
              onClick={() => onOpenSession(session.parentSessionId!)}
              title="返回发起委派的父会话"
              style={{ flexShrink: 0 }}
            >
              <ArrowLeft size={13} />
              <span className="hidden sm:inline">返回父会话</span>
            </button>
          )}

          {/* Clickable Bot Avatar & Quick Jump Menu to BotHub (P1-09) */}
          {bot && onOpenBot ? (
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  title={`跳转到 ${bot.name} 管理页`}
                  style={{
                    width: 28,
                    height: 28,
                    borderRadius: 8,
                    border: "none",
                    background: "var(--accent-soft)",
                    color: "var(--accent-primary)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    fontWeight: 650,
                    fontSize: 12.5,
                    flexShrink: 0,
                    cursor: "pointer",
                  }}
                >
                  {bot.name.slice(0, 1).toUpperCase()}
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content className="radix-menu" side="bottom" align="start" sideOffset={6}>
                  <DropdownMenu.Item
                    className="radix-menu-item"
                    onSelect={() => onOpenBot(bot.id, "chats")}
                  >
                    <span>打开 {bot.name} 主页</span>
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    className="radix-menu-item"
                    onSelect={() => onOpenBot(bot.id, "knowledge")}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <BookOpen size={12} /> 编辑知识与技能
                    </span>
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    className="radix-menu-item"
                    onSelect={() => onOpenBot(bot.id, "cron")}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <Clock size={12} /> 定时任务
                    </span>
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    className="radix-menu-item"
                    onSelect={() => onOpenBot(bot.id, "settings")}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <Settings size={12} /> Bot 配置
                    </span>
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          ) : (
            <div
              style={{
                width: 28,
                height: 28,
                borderRadius: 8,
                background: "var(--accent-soft)",
                color: "var(--accent-primary)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontWeight: 650,
                fontSize: 12.5,
                flexShrink: 0,
              }}
            >
              {(bot?.name ?? "B").slice(0, 1).toUpperCase()}
            </div>
          )}

          <div {...dragProps} style={{ minWidth: 140, flex: "1 1 140px", overflow: "hidden" }}>
            <div {...dragProps} style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
              {editingTitle ? (
                <input
                  className="ui-input"
                  style={{ height: 24, fontSize: 13, fontWeight: 600, maxWidth: 320, padding: "2px 8px" }}
                  value={titleDraft}
                  onChange={(e) => setTitleDraft(e.target.value)}
                  onBlur={() => void handleSaveTitle()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void handleSaveTitle();
                    if (e.key === "Escape") {
                      setTitleDraft(session.title ?? "");
                      setEditingTitle(false);
                    }
                  }}
                  autoFocus
                />
              ) : (
                <button
                  type="button"
                  className="nous-chat-topbar-title"
                  onClick={() => setEditingTitle(true)}
                  title={`${displayTitle}（点击重命名会话）`}
                  style={{
                    border: "none",
                    background: "transparent",
                    padding: 0,
                    cursor: "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                    flex: "0 1 auto",
                    minWidth: 0,
                    maxWidth: "100%",
                    overflow: "hidden",
                    color: "var(--text-primary)",
                    fontSize: 13.5,
                    fontWeight: 600,
                    lineHeight: 1.25,
                    textAlign: "left",
                  }}
                >
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>
                    {displayTitle}
                  </span>
                  <Pencil size={11} color="var(--text-faint)" style={{ flexShrink: 0 }} />
                </button>
              )}

              {session.workstreamId && (
                <button
                  type="button"
                  className="ui-badge ui-badge-accent nous-chat-topbar-meta"
                  style={{
                    border: "none",
                    cursor: onOpenWorkstream ? "pointer" : "default",
                    maxWidth: 176,
                    overflow: "hidden",
                    flexShrink: 0,
                  }}
                  title={`所属需求：${linkedWorkstream?.title ?? session.workstreamId}${session.stageTag ? ` · 阶段：${session.stageTag}` : ""}${session.contextMode === "minimal" ? "（极简独立视角）" : ""}（点击打开需求视图）`}
                  onClick={() => onOpenWorkstream?.(session.workstreamId!)}
                >
                  <Layers size={10} style={{ flexShrink: 0 }} />
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {linkedWorkstream?.title ?? session.workstreamId}
                    {session.stageTag ? ` · ${session.stageTag}` : ""}
                  </span>
                </button>
              )}

              {/* Calm status pill aligned with SessionStatusSchema — single live stopwatch stays in assistant shell */}
              {session.status !== "idle" && (
                <span
                  className={`ui-badge ${sessionStatusMeta.badgeClass}`}
                  style={{ flexShrink: 0, display: "inline-flex", alignItems: "center", gap: 4 }}
                >
                  <span className={`status-dot ${sessionStatusMeta.dotClass}`} style={{ width: 6, height: 6 }} />
                  <span>{sessionStatusMeta.shortLabel}</span>
                </span>
              )}
              {rolloverBadgeLabel && (
                <span
                  className="ui-badge mono nous-chat-topbar-meta"
                  style={{ flexShrink: 0 }}
                  title={`该逻辑对话已自动上下文滚新 ${effectiveRolloverCount} 次`}
                >
                  {rolloverBadgeLabel}
                </span>
              )}
              <div {...dragProps} style={{ flex: "1 1 0px", minWidth: 8, alignSelf: "stretch" }} />
            </div>

            <div
              className="nous-chat-topbar-meta"
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                fontSize: 11,
                lineHeight: 1.25,
                color: "var(--text-muted)",
                marginTop: 1,
                whiteSpace: "nowrap",
                overflow: "hidden",
                minWidth: 0,
              }}
            >
              {bot && onOpenBot ? (
                <button
                  type="button"
                  onClick={() => onOpenBot(bot.id, "chats")}
                  style={{
                    border: "none",
                    background: "transparent",
                    padding: 0,
                    cursor: "pointer",
                    color: "var(--text-secondary)",
                    fontWeight: 500,
                    fontSize: 11,
                    flexShrink: 0,
                  }}
                  title={`进入 ${bot.name} BotHub`}
                >
                  {bot.name}
                </button>
              ) : (
                <span style={{ flexShrink: 0 }}>{bot?.name ?? session.botId}</span>
              )}
              <span style={{ flexShrink: 0 }}>·</span>
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                  minWidth: 0,
                  overflow: "hidden",
                }}
              >
                <span
                  className={`status-dot ${node?.status === "online" ? "online" : "offline"}`}
                  style={{ flexShrink: 0 }}
                />
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {node ? formatNodeDisplay(node) : session.nodeId}
                </span>
              </span>
              {session.branchName && (
                <>
                  <span style={{ flexShrink: 0 }}>·</span>
                  <span
                    className="mono"
                    title={session.branchName}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 3,
                      minWidth: 0,
                      overflow: "hidden",
                    }}
                  >
                    <GitBranch size={10} style={{ flexShrink: 0 }} />
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {session.branchName}
                    </span>
                  </span>
                </>
              )}
            </div>
          </div>
        </div>

        {/* Right Topbar Actions: Context Water-Level Bar, Rollover Predecessor Dropdown, Workstream Popover, Context Toggles, and Mobile Overflow Menu */}
        <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
          {/* Context Window Water-Level Bar (§4.2 #3: green <65%, amber 65..79%, red >=80%; P2 #1: legacy unknown -> --) */}
          <div
            data-testid="context-water-level"
            data-level={contextWaterLevel.unknown ? "unknown" : contextWaterLevel.level}
            className="nous-chat-topbar-secondary"
            title={
              contextWaterLevel.unknown
                ? `历史会话暂无单步峰值记录（窗口上限 ${contextWaterLevel.window.toLocaleString()} tokens）`
                : `上下文单步峰值水位：${contextWaterLevel.peak.toLocaleString()} / ${contextWaterLevel.window.toLocaleString()} tokens (${contextWaterLevel.pct}%)${
                    contextWaterLevel.level === "critical"
                      ? " · 已达滚新水位阈值，下一轮将自动续接新章节"
                      : contextWaterLevel.level === "warn"
                        ? " · 达到 65% 上下文预警水位"
                        : ""
                  }`
            }
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              padding: "3px 8px",
              borderRadius: 999,
              border: "1px solid var(--border-hairline)",
              background: "var(--bg-subtle)",
              flexShrink: 0,
            }}
          >
            <div
              className="nous-water-level-bar"
              role="progressbar"
              aria-label="上下文窗口水位"
              aria-valuenow={contextWaterLevel.unknown ? undefined : contextWaterLevel.pct}
              aria-valuetext={
                contextWaterLevel.unknown
                  ? "历史会话暂无单步峰值记录"
                  : `${contextWaterLevel.pct}%`
              }
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div
                className={`nous-water-level-fill ${contextWaterLevel.level}`}
                data-level={contextWaterLevel.unknown ? "unknown" : contextWaterLevel.level}
                style={{
                  width: contextWaterLevel.unknown
                    ? "0%"
                    : `${Math.max(contextWaterLevel.peak > 0 ? 4 : 0, contextWaterLevel.pct)}%`,
                }}
              />
            </div>
            <span
              className="mono"
              style={{
                fontSize: 10.5,
                fontWeight: 600,
                color: contextWaterLevel.unknown
                  ? "var(--text-muted)"
                  : contextWaterLevel.level === "critical"
                    ? "var(--status-danger)"
                    : contextWaterLevel.level === "warn"
                      ? "var(--status-warn)"
                      : "var(--text-secondary)",
                fontVariantNumeric: "tabular-nums",
              }}
            >
              {contextWaterLevel.unknown ? "--" : `${contextWaterLevel.pct}%`}
            </span>
          </div>

          {/* Rollover Predecessor Dropdown (`历史前序 (k-1 段)`) — PR-A-P0-3 */}
          {rolloverChainInfo.segments.length > 1 && onOpenSession && (
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  data-testid="rollover-segments-trigger"
                  className="ui-btn ui-btn-ghost ui-btn-sm nous-chat-topbar-secondary"
                  title="切换查看该滚新链上的历史前序段"
                >
                  <History size={13} />
                  <span>
                    {rolloverChainInfo.isViewingOlderSegment && rolloverChainInfo.currentIdx >= 0
                      ? `第 ${rolloverChainInfo.currentIdx + 1}/${rolloverChainInfo.segments.length} 段`
                      : `历史前序 (${rolloverChainInfo.segments.length - 1} 段)`}
                  </span>
                  <ChevronDown size={11} />
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  className="radix-menu"
                  side="bottom"
                  align="end"
                  sideOffset={6}
                  style={{ minWidth: 240, maxHeight: 300, overflowY: "auto" }}
                >
                  <div style={{ padding: "5px 8px", fontSize: 11, fontWeight: 600, color: "var(--text-muted)" }}>
                    上下文滚新分段（共 {rolloverChainInfo.segments.length} 段）
                  </div>
                  {rolloverChainInfo.segments.map((seg, idx) => {
                    const isLatest = idx === rolloverChainInfo.segments.length - 1;
                    const isCurrent = seg.id === activeStreamSessionId;
                    const meta = getSessionStatusMeta(seg.status);
                    return (
                      <DropdownMenu.Item
                        key={seg.id}
                        className="radix-menu-item"
                        onSelect={() => {
                          if (!isCurrent) onOpenSession(seg.id);
                        }}
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                          <span className={`status-dot ${meta.dotClass}`} style={{ flexShrink: 0 }} />
                          <span style={{ fontWeight: isCurrent ? 600 : 400 }}>
                            第 {idx + 1} 段{isLatest ? " · 最新" : ""}
                          </span>
                          <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                            {seg.turnCount} 轮 · {formatRelativeTime(seg.updatedAt)}
                          </span>
                        </span>
                        {isCurrent && <Check size={12} color="var(--accent-primary)" />}
                      </DropdownMenu.Item>
                    );
                  })}
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          )}

          {/* Workstream Link Button & Controlled Dialog (desktop + 390x844 mobile safe — FE-P1-2) */}
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-sm nous-chat-topbar-secondary"
            title={session.workstreamId ? "调整所属需求 / 阶段标签 / 上下文模式" : "归入或升级为需求"}
            onClick={openWorkstreamModal}
          >
            <Layers size={14} color={session.workstreamId ? "var(--accent-primary)" : undefined} />
            <span className="hidden sm:inline">{session.workstreamId ? "需求" : "归入需求"}</span>
          </button>

          <Dialog.Root
            open={workstreamModalOpen}
            onOpenChange={(nextOpen) => {
              if (nextOpen) {
                setWsDraftId(session.workstreamId ?? "");
                setWsDraftStageTag(session.stageTag ?? "");
                setWsDraftContextMode(session.contextMode ?? "standard");
                setWsIncludeSubtree(true);
              }
              setWorkstreamModalOpen(nextOpen);
            }}
          >
            <Dialog.Portal>
              <Dialog.Overlay className="radix-overlay" />
              <Dialog.Content
                className="radix-content"
                data-testid="workstream-link-dialog"
                style={{ maxWidth: 420, padding: 18, display: "flex", flexDirection: "column", gap: 12 }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <Dialog.Title style={{ margin: 0, fontSize: 15, fontWeight: 650 }}>
                    会话所属需求设置
                  </Dialog.Title>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    {session.workstreamId && (
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-xs"
                        style={{ color: "var(--status-danger)", height: 24 }}
                        disabled={savingWsLink}
                        onClick={() => void handleDetachWorkstream()}
                      >
                        移出需求
                      </button>
                    )}
                    <Dialog.Close asChild>
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-xs"
                        aria-label="关闭"
                      >
                        <X size={15} />
                      </button>
                    </Dialog.Close>
                  </div>
                </div>

                <Dialog.Description style={{ margin: 0, fontSize: 12, color: "var(--text-muted)" }}>
                  调整当前会话的关联需求、阶段标签与上下文注入模式。
                </Dialog.Description>

                <div>
                  <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, color: "var(--text-muted)", marginBottom: 4 }}>
                    关联需求 (Workstream)
                  </label>
                  <select
                    className="ui-select"
                    value={wsDraftId}
                    onChange={(e) => setWsDraftId(e.target.value)}
                  >
                    <option value="">不归属需求（临时对话）</option>
                    {selectableWorkstreams.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.title}
                        {w.status === "archived" ? "（已归档）" : ""}
                      </option>
                    ))}
                  </select>
                </div>

                {wsDraftId && (
                  <>
                    <label
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 7,
                        fontSize: 12.5,
                        color: "var(--text-primary)",
                        cursor: "pointer",
                        padding: "6px 8px",
                        borderRadius: 6,
                        background: "var(--bg-subtle)",
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={wsIncludeSubtree}
                        onChange={(e) => setWsIncludeSubtree(e.target.checked)}
                      />
                      <span>
                        同时归入其全部子会话
                        {delegationChildSessions.length > 0
                          ? `（含 ${delegationChildSessions.length} 个子会话）`
                          : ""}
                      </span>
                    </label>

                    <div>
                      <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, color: "var(--text-muted)", marginBottom: 4 }}>
                        阶段标签（可选）
                      </label>
                      <input
                        className="ui-input"
                        style={{ height: 32, fontSize: 12.5 }}
                        placeholder="如：调研 / 方案 / 开发 / 修Bug / Review"
                        value={wsDraftStageTag}
                        onChange={(e) => setWsDraftStageTag(e.target.value)}
                      />
                      <div style={{ display: "flex", gap: 4, flexWrap: "wrap", marginTop: 6 }}>
                        {WORKSTREAM_STAGE_PRESETS.map((tag) => (
                          <button
                            key={tag}
                            type="button"
                            className={`ui-btn ui-btn-xs ${wsDraftStageTag === tag ? "ui-btn-primary" : ""}`}
                            style={{ height: 22, fontSize: 11, padding: "0 7px" }}
                            onClick={() => setWsDraftStageTag(tag)}
                          >
                            {tag}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div>
                      <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, color: "var(--text-muted)", marginBottom: 4 }}>
                        上下文注入模式
                      </label>
                      <div className="nous-segmented" style={{ width: "100%", display: "grid", gridTemplateColumns: "1fr 1fr" }}>
                        <button
                          type="button"
                          className="nous-segmented-item"
                          data-active={wsDraftContextMode === "standard"}
                          style={{ height: 28, fontSize: 12 }}
                          onClick={() => setWsDraftContextMode("standard")}
                        >
                          标准共享背景
                        </button>
                        <button
                          type="button"
                          className="nous-segmented-item"
                          data-active={wsDraftContextMode === "minimal"}
                          style={{ height: 28, fontSize: 12 }}
                          onClick={() => setWsDraftContextMode("minimal")}
                        >
                          极简独立视角
                        </button>
                      </div>
                    </div>
                  </>
                )}

                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    paddingTop: 8,
                    borderTop: "1px solid var(--border-hairline)",
                    flexWrap: "wrap",
                  }}
                >
                  {onPromoteToWorkstream ? (
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-sm"
                      onClick={() => {
                        setWorkstreamModalOpen(false);
                        onPromoteToWorkstream(session);
                      }}
                    >
                      <Plus size={13} /> 升级为新需求
                    </button>
                  ) : (
                    <span />
                  )}
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <Dialog.Close asChild>
                      <button type="button" className="ui-btn ui-btn-ghost ui-btn-sm" disabled={savingWsLink}>
                        取消
                      </button>
                    </Dialog.Close>
                    <button
                      type="button"
                      className="ui-btn ui-btn-primary ui-btn-sm"
                      disabled={savingWsLink}
                      onClick={() => void handleSaveWorkstreamLink()}
                    >
                      {savingWsLink ? "保存中..." : "保存归属"}
                    </button>
                  </div>
                </div>
              </Dialog.Content>
            </Dialog.Portal>
          </Dialog.Root>

          {/* Hide duplicate Diff / 终端 / 速览 buttons in middle topbar when RightInspector is open (PR-C-2) */}
          {!inspectorOpen && (
            <>
              {(session.worktreePath || project?.repoPath) && (
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-sm nous-chat-topbar-secondary"
                  onClick={() => onOpenInspector("diff")}
                  title="查看工作区实时 Diff 与时光机"
                >
                  <GitCompare size={14} />
                  <span className="hidden sm:inline">Diff</span>
                </button>
              )}
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-sm nous-chat-topbar-secondary"
                onClick={() => onOpenInspector("terminal", { nodeId: session.nodeId })}
                title="打开当前节点交互终端"
              >
                <Terminal size={14} />
                <span className="hidden sm:inline">终端</span>
              </button>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-sm nous-chat-topbar-secondary"
                onClick={() => onOpenInspector("info")}
                title="查看当前 Bot 知识速览与会话详情"
              >
                <Info size={14} />
                <span className="hidden sm:inline">速览</span>
              </button>
            </>
          )}

          {/* Responsive Overflow Menu (`⋯`) for narrow containers & mobile <640px with >=36px touch targets (PR-C-2) */}
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <button
                type="button"
                data-testid="chat-topbar-overflow-btn"
                className="ui-btn ui-btn-ghost ui-btn-sm nous-touch-target"
                aria-label="更多会话操作"
                title="更多操作"
                style={{ padding: "0 7px" }}
              >
                <MoreHorizontal size={15} />
              </button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content className="radix-menu" side="bottom" align="end" sideOffset={6}>
                <DropdownMenu.Item
                  className="radix-menu-item nous-touch-target"
                  onSelect={() => setEditingTitle(true)}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <Pencil size={13} /> 重命名会话
                  </span>
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  className="radix-menu-item nous-touch-target"
                  onSelect={() => {
                    setWsDraftId(session.workstreamId ?? "");
                    setWsDraftStageTag(session.stageTag ?? "");
                    setWsDraftContextMode(session.contextMode ?? "standard");
                    setWsIncludeSubtree(true);
                    requestAnimationFrame(() => setWorkstreamModalOpen(true));
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <Layers size={13} /> {session.workstreamId ? "调整所属需求" : "归入需求"}
                  </span>
                </DropdownMenu.Item>
                {(session.worktreePath || project?.repoPath) && (
                  <>
                    <DropdownMenu.Item
                      className="radix-menu-item nous-touch-target"
                      onSelect={() => onOpenInspector("diff")}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                        <GitCompare size={13} /> 查看代码 Diff
                      </span>
                    </DropdownMenu.Item>
                    <DropdownMenu.Item
                      className="radix-menu-item nous-touch-target"
                      onSelect={() => onOpenInspector("files")}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                        <FileText size={13} /> 浏览仓库文件
                      </span>
                    </DropdownMenu.Item>
                  </>
                )}
                <DropdownMenu.Item
                  className="radix-menu-item nous-touch-target"
                  onSelect={() => onOpenInspector("terminal", { nodeId: session.nodeId })}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <Terminal size={13} /> 打开交互终端
                  </span>
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  className="radix-menu-item nous-touch-target"
                  onSelect={() => onOpenInspector("info")}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <Info size={13} /> Bot 知识速览
                  </span>
                </DropdownMenu.Item>
                {rolloverChainInfo.segments.length > 1 && onOpenSession && (
                  <>
                    <div
                      style={{
                        borderTop: "1px solid var(--border-hairline)",
                        margin: "4px 0",
                        padding: "5px 8px 2px",
                        fontSize: 10.5,
                        color: "var(--text-muted)",
                      }}
                    >
                      历史前序分段
                    </div>
                    {rolloverChainInfo.segments.map((seg, idx) => (
                      <DropdownMenu.Item
                        key={seg.id}
                        className="radix-menu-item nous-touch-target"
                        onSelect={() => {
                          if (seg.id !== activeStreamSessionId) onOpenSession(seg.id);
                        }}
                      >
                        <span>
                          第 {idx + 1} 段{idx === rolloverChainInfo.segments.length - 1 ? " · 最新" : ""}
                        </span>
                        {seg.id === activeStreamSessionId && <Check size={12} color="var(--accent-primary)" />}
                      </DropdownMenu.Item>
                    ))}
                  </>
                )}
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        </div>
      </header>

      {/* Read-only Historical Rollover Segment Banner (PR-A-P0-3) */}
      {rolloverChainInfo.isViewingOlderSegment && (
        <div
          data-testid="rollover-historical-banner"
          style={{
            padding: "7px 14px",
            background: "var(--accent-soft)",
            borderBottom: "1px solid var(--border-hairline)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            flexWrap: "wrap",
            fontSize: 12.5,
            color: "var(--text-primary)",
            flexShrink: 0,
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <History size={14} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
            <span>
              正在只读回看滚新前的历史段
              {rolloverChainInfo.currentIdx >= 0 && rolloverChainInfo.segments.length > 1
                ? `（第 ${rolloverChainInfo.currentIdx + 1} / ${rolloverChainInfo.segments.length} 段）`
                : ""}
              ，该段已自动封存并续接至最新段。
            </span>
          </span>
          {rolloverChainInfo.targetLatestSessionId && onOpenSession && (
            <button
              type="button"
              className="ui-btn ui-btn-primary ui-btn-xs"
              onClick={() => onOpenSession(rolloverChainInfo.targetLatestSessionId!)}
            >
              回到最新段
            </button>
          )}
        </div>
      )}

      {/* Scrollable Conversation Stream — Zero Scroll Hijack on Historical Expand (P0-12) */}
      <div style={{ flex: 1, minHeight: 0, position: "relative" }}>
        <div
          ref={scrollContainerRef}
          onScroll={handleContainerScroll}
          style={{ height: "100%", overflowY: "auto", padding: "22px 16px 32px" }}
        >
          <div style={{ maxWidth: 780, margin: "0 auto", display: "flex", flexDirection: "column", gap: 22 }}>
            {/* Top Lazy-Load Anchor for Earlier Rollover Chapters (§4.2 #1) */}
            {unloadedPriorGenerations.length > 0 && (
              <div style={{ display: "flex", justifyContent: "center" }}>
                <button
                  type="button"
                  data-testid="load-prior-rollover-gen-btn"
                  className="ui-btn ui-btn-sm"
                  disabled={loadingPriorGen}
                  onClick={() => void handleLoadPriorGeneration()}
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
            {priorSegmentTimelines.length === 0 && priorChainGenerations.length > 0 && (() => {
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
                  onOpenFile={handleOpenFile}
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
                  {item.turns.map((t) =>
                    renderTurnBlock(t, item.eventsByTurn.get(t.turnIndex) ?? [], {
                      segmentSessionId: item.seg.sessionId,
                      readOnly: true,
                      isCurrentSegment: false,
                    }),
                  )}
                  <RolloverChapterDivider
                    key={`div:${dividerProps.fromSessionId}->${dividerProps.toSessionId}`}
                    {...dividerProps}
                    theme={theme}
                    onOpenFile={handleOpenFile}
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
                  onClick={() => void handleLoadEarlierEvents()}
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
            {loadingEvents && events.length === 0 && loadedPriorSegments.length === 0 ? (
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
              loadedPriorSegments.length === 0 &&
              !optimisticMsg &&
              !liveText &&
              !liveThinking ? (
              /* Empty state welcome */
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
            {turns.map((turn: ConversationTurn) =>
              renderTurnBlock(turn, eventsByTurn.get(turn.turnIndex) ?? [], {
                segmentSessionId: activeStreamSessionId,
                readOnly: rolloverChainInfo.isViewingOlderSegment,
                isCurrentSegment: true,
              }),
            )}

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
                    onFileClick={handleOpenFile}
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
              onClick={() => scrollToBottom("smooth")}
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

      {/* Sticky Micro-Level SessionPlanBar directly above the Composer (PR-B-1) */}
      <SessionPlanBar plan={session.latestPlan} sessionStatus={session.status} />

      {/* Floating Pill Smart Composer — container-query compact layout (PR-C-2) */}
      <div className="nous-composer-container" style={{ padding: "8px 16px 14px", flexShrink: 0 }}>
        <div style={{ maxWidth: 780, margin: "0 auto", position: "relative" }}>
          {/* Slash Command Keyboard-Navigable Menu (P1-08) */}
          {showSlashHints && (
            <div
              className="radix-menu"
              role="listbox"
              style={{
                position: "absolute",
                bottom: "calc(100% + 6px)",
                left: 0,
                width: 300,
              }}
            >
              {matchedSlashCommands.map((item, idx) => {
                const selected = idx === slashActiveIdx;
                return (
                  <button
                    key={item.cmd}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className="radix-menu-item"
                    style={{
                      width: "100%",
                      border: "none",
                      background: selected ? "var(--bg-active)" : "transparent",
                      color: selected ? "var(--accent-primary)" : "var(--text-primary)",
                    }}
                    onMouseEnter={() => setSlashActiveIdx(idx)}
                    onClick={() => {
                      executeSlashCommand(item.cmd);
                      textareaRef.current?.focus();
                    }}
                  >
                    <span className="mono" style={{ fontWeight: 600 }}>
                      {item.cmd}
                    </span>
                    <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>{item.desc}</span>
                  </button>
                );
              })}
            </div>
          )}

          <div
            style={{
              border: "1px solid var(--border-strong)",
              borderRadius: 14,
              background: "var(--bg-surface)",
              boxShadow: "var(--shadow-sm)",
              padding: "10px 12px 8px",
              display: "flex",
              flexDirection: "column",
              gap: 8,
            }}
          >
            {/* Attachment Chips */}
            {attachments.length > 0 && (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {attachments.map((att) => (
                  <div
                    key={att.id}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      padding: "3px 8px",
                      borderRadius: 6,
                      border: "1px solid var(--border-hairline)",
                      background: "var(--bg-subtle)",
                      fontSize: 12,
                    }}
                  >
                    {att.previewUrl && (
                      <img
                        src={att.previewUrl}
                        alt={att.label}
                        style={{ width: 20, height: 20, objectFit: "cover", borderRadius: 4 }}
                      />
                    )}
                    <span
                      style={{
                        maxWidth: 180,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {att.label}
                    </span>
                    <button
                      type="button"
                      onClick={() => removeAttachmentById(att.id)}
                      aria-label={`移除附件 ${att.label}`}
                      style={{
                        border: "none",
                        background: "transparent",
                        padding: 0,
                        cursor: "pointer",
                        color: "var(--text-muted)",
                        display: "inline-flex",
                      }}
                    >
                      <X size={12} />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* Uncontrolled textarea keeps native macOS WKWebView Cmd+Z undo stack intact (P1-02) */}
            <textarea
              ref={textareaRef}
              id="turn-prompt-input"
              rows={1}
              defaultValue=""
              disabled={rolloverChainInfo.isViewingOlderSegment}
              onChange={(e) => {
                setPromptState(e.target.value);
                syncTextareaHeight();
              }}
              onPaste={handlePaste}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (showSlashHints) {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setSlashActiveIdx((i) => (i + 1) % matchedSlashCommands.length);
                    return;
                  }
                  if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setSlashActiveIdx(
                      (i) => (i - 1 + matchedSlashCommands.length) % matchedSlashCommands.length,
                    );
                    return;
                  }
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setPromptProgrammatically("");
                    return;
                  }
                  if (e.key === "Enter" || e.key === "Tab") {
                    e.preventDefault();
                    const picked = matchedSlashCommands[slashActiveIdx] ?? matchedSlashCommands[0];
                    if (picked) {
                      if (e.key === "Tab") {
                        setPromptProgrammatically(picked.cmd);
                      } else {
                        executeSlashCommand(picked.cmd);
                      }
                    }
                    return;
                  }
                }
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void handleSendOrSteer();
                }
              }}
              placeholder={
                rolloverChainInfo.isViewingOlderSegment
                  ? "当前为只读历史分段，请点击上方「回到最新段」继续对话..."
                  : session.status === "awaiting_approval"
                    ? "等待高危操作审批中 · 可在上方审批、点击停止或输入实时纠偏..."
                    : isRunning
                      ? "任务运行中 · 输入内容回车可直接中途插话纠偏 (Live Steer)..."
                      : `输入指令、${pasteShortcutLabel} 粘贴截图或拖拽文件（Enter 发送，Shift+Enter 换行）...`
              }
              style={{
                width: "100%",
                border: "none",
                outline: "none",
                resize: "none",
                background: "transparent",
                color: "var(--text-primary)",
                fontFamily: "inherit",
                fontSize: 14,
                lineHeight: 1.55,
                maxHeight: 200,
              }}
            />

            {/* Compact Control Bar — keeps `停止 + 中途纠偏` single-line right-aligned down to 480px width (PR-C-2) */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 6,
                flexWrap: "nowrap",
                minWidth: 0,
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 3,
                  minWidth: 0,
                  flex: "1 1 auto",
                  overflow: "hidden",
                }}
              >
                {/* Upload file / image */}
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  style={{ display: "none" }}
                  onChange={(e) => {
                    if (e.target.files?.length) {
                      void handleUploadFiles(e.target.files);
                      e.target.value = "";
                    }
                  }}
                />
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs nous-touch-target"
                  disabled={rolloverChainInfo.isViewingOlderSegment}
                  onClick={() => fileInputRef.current?.click()}
                  title={`上传截图或附件（支持 ${pasteShortcutLabel} 直接粘贴）`}
                  style={{ flexShrink: 0 }}
                >
                  <Paperclip size={13} />
                </button>

                {/* Real Provider Model Selector (P1-08) */}
                <DropdownMenu.Root>
                  <DropdownMenu.Trigger asChild>
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs mono"
                      title={`热切换当前会话模型 (${session.model})`}
                      style={{ minWidth: 0, maxWidth: 168 }}
                    >
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {session.model}
                      </span>
                      <ChevronDown size={11} style={{ flexShrink: 0 }} />
                    </button>
                  </DropdownMenu.Trigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.Content
                      className="radix-menu"
                      side="top"
                      align="start"
                      sideOffset={6}
                      style={{ maxHeight: 320, overflowY: "auto", minWidth: 250 }}
                    >
                      <div style={{ padding: "4px 8px", fontSize: 10.5, fontWeight: 600, color: "var(--text-muted)" }}>
                        当前 Provider ({session.provider}) 推荐模型
                      </div>
                      {modelGroups.primary.map((m) => (
                        <DropdownMenu.Item
                          key={m.id}
                          className="radix-menu-item mono"
                          onSelect={() => void handleSwitchModel(m.id)}
                        >
                          <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{m.label}</span>
                          {m.id === session.model && <Check size={12} color="var(--accent-primary)" />}
                        </DropdownMenu.Item>
                      ))}

                      {modelGroups.others.length > 0 && (
                        <>
                          <div
                            style={{
                              padding: "6px 8px 4px",
                              marginTop: 4,
                              borderTop: "1px solid var(--border-hairline)",
                              fontSize: 10.5,
                              fontWeight: 600,
                              color: "var(--text-muted)",
                            }}
                          >
                            其他可用模型
                          </div>
                          {modelGroups.others.slice(0, 12).map((m) => (
                            <DropdownMenu.Item
                              key={m.id}
                              className="radix-menu-item mono"
                              onSelect={() => void handleSwitchModel(m.id)}
                            >
                              <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{m.label}</span>
                              {m.id === session.model && <Check size={12} color="var(--accent-primary)" />}
                            </DropdownMenu.Item>
                          ))}
                        </>
                      )}

                      <div
                        style={{
                          padding: "6px 6px 4px",
                          marginTop: 4,
                          borderTop: "1px solid var(--border-hairline)",
                          display: "flex",
                          gap: 4,
                        }}
                        onKeyDown={(e) => e.stopPropagation()}
                      >
                        <input
                          className="ui-input mono"
                          style={{ height: 26, fontSize: 11.5, padding: "2px 7px" }}
                          value={customModelInput}
                          onChange={(e) => setCustomModelInput(e.target.value)}
                          placeholder="自定义模型名..."
                        />
                        <button
                          type="button"
                          className="ui-btn ui-btn-primary ui-btn-xs"
                          onClick={() => void handleSwitchModel(customModelInput)}
                        >
                          切换
                        </button>
                      </div>
                    </DropdownMenu.Content>
                  </DropdownMenu.Portal>
                </DropdownMenu.Root>

                {/* Effort Selector */}
                <DropdownMenu.Root>
                  <DropdownMenu.Trigger asChild>
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      title="推理强度 Effort"
                      style={{ flexShrink: 0 }}
                    >
                      <span className="mono">{session.effort}</span>
                      <ChevronDown size={11} />
                    </button>
                  </DropdownMenu.Trigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.Content className="radix-menu" side="top" align="start" sideOffset={6}>
                      {(["low", "medium", "high", "xhigh"] as const).map((eff) => (
                        <DropdownMenu.Item
                          key={eff}
                          className="radix-menu-item mono"
                          onSelect={() => void handleSwitchModel(session.model, eff)}
                        >
                          <span>{eff}</span>
                          {eff === session.effort && <Check size={12} color="var(--accent-primary)" />}
                        </DropdownMenu.Item>
                      ))}
                    </DropdownMenu.Content>
                  </DropdownMenu.Portal>
                </DropdownMenu.Root>

                {/* Permission Selector — Plan B 2-state respecting bot.permissionPolicy ceiling (P1-07) */}
                <DropdownMenu.Root>
                  <DropdownMenu.Trigger asChild>
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs mono"
                      title={`本次发送权限档位（当前 Bot 上限：${botPermissionBadge.shortLabel}）`}
                      style={{ flexShrink: 0 }}
                    >
                      <span>{permissionLevel === "L0" ? "L0" : "L1"}</span>
                      <ChevronDown size={11} />
                    </button>
                  </DropdownMenu.Trigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.Content className="radix-menu" side="top" align="start" sideOffset={6}>
                      {(
                        [
                          ["L0", "L0 · 只读（禁止写文件/执行命令）"],
                          ["L1", "L1 · 可读写（高危操作强制审批）"],
                        ] as const
                      ).map(([lvl, label]) => {
                        const exceedsCeiling = PERMISSION_RANK[lvl] > botPermissionCeiling;
                        return (
                          <DropdownMenu.Item
                            key={lvl}
                            disabled={exceedsCeiling}
                            className="radix-menu-item"
                            style={exceedsCeiling ? { opacity: 0.45, cursor: "not-allowed" } : undefined}
                            onSelect={() => {
                              if (!exceedsCeiling) setPermissionLevel(lvl);
                            }}
                          >
                            <span>
                              {label}
                              {exceedsCeiling && (
                                <span style={{ fontSize: 10.5, color: "var(--text-muted)", marginLeft: 6 }}>
                                  (超出 Bot 上限 {botPermissionBadge.shortLabel})
                                </span>
                              )}
                            </span>
                            {lvl === permissionLevel && <Check size={12} color="var(--accent-primary)" />}
                          </DropdownMenu.Item>
                        );
                      })}
                    </DropdownMenu.Content>
                  </DropdownMenu.Portal>
                </DropdownMenu.Root>
              </div>

              <div
                className="nous-composer-actions"
                style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0, whiteSpace: "nowrap" }}
              >
                {isRunning && (
                  <button
                    type="button"
                    className="ui-btn ui-btn-danger ui-btn-sm nous-touch-target"
                    onClick={() => void handleCancel()}
                    title="原子中止当前会话及子任务"
                    style={{ whiteSpace: "nowrap" }}
                  >
                    <OctagonX size={14} />
                    <span>停止</span>
                  </button>
                )}

                <button
                  id="send-turn-btn"
                  type="button"
                  className="ui-btn ui-btn-primary ui-btn-sm nous-touch-target"
                  disabled={
                    rolloverChainInfo.isViewingOlderSegment ||
                    sending ||
                    (!prompt.trim() && attachments.length === 0)
                  }
                  onClick={() => void handleSendOrSteer()}
                  style={{ whiteSpace: "nowrap" }}
                >
                  {isRunning ? <Zap size={13} /> : <ArrowUp size={14} />}
                  <span>{isRunning ? "中途纠偏" : "发送"}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
