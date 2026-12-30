import hljs from "highlight.js/lib/core";
import hljsBash from "highlight.js/lib/languages/bash";
import hljsJavascript from "highlight.js/lib/languages/javascript";
import hljsJson from "highlight.js/lib/languages/json";
import hljsPowershell from "highlight.js/lib/languages/powershell";
import hljsPython from "highlight.js/lib/languages/python";
import hljsSql from "highlight.js/lib/languages/sql";
import hljsTypescript from "highlight.js/lib/languages/typescript";
import type { LiveStreamRateSnapshot } from "../../lib/stream-rate.js";
import type {
  BotSummary,
  BrowserTakeoverRecord,
  CronJobRecord,
  DecisionRequestRecord,
  DurableEventRecord,
  LiveStepUsage,
  NodeSummary,
  PendingApprovalRecord,
  PermissionCapability,
  ProjectSummary,
  RolloverChainGeneration,
  SessionSummary,
  SkillDraftRecord,
  TokenQuadrant,
  UploadedArtifactRef,
  WorkstreamSummary,
} from "../../lib/api.js";
import type { BrowserTakeoverRouteParams } from "../../lib/browser-takeover-ux.js";
import type { RaceSessionContext } from "../race/race-events.js";
import type {
  ConversationTurn,
  ParsedChannelMessage,
  ToolExecutionStep,
  TurnApprovalItem,
  TurnChildReportItem,
  TurnDecisionItem,
  TurnTakeoverItem,
} from "../../lib/chat-stream.js";
import type { BotHubSubTab } from "../../views/BotHubView.js";
import type { InspectorDiffMode, InspectorTab } from "../RightInspector.js";

hljs.registerLanguage("bash", hljsBash);
hljs.registerLanguage("json", hljsJson);
hljs.registerLanguage("powershell", hljsPowershell);
hljs.registerLanguage("sql", hljsSql);
hljs.registerLanguage("python", hljsPython);
hljs.registerLanguage("javascript", hljsJavascript);
hljs.registerLanguage("typescript", hljsTypescript);

/**
 * Resolves the active wakeup preview for `<SessionPlanBar />`, clearing immediately when
 * `pendingWakeupsCount === 0` and `derivedState !== "waiting_wakeup"` even if stale local
 * wakeup rows haven't been flushed yet.
 */
export function resolveActiveSessionWakeup(params: {
  sessionWakeups: readonly CronJobRecord[];
  pendingWakeupsCount?: number;
  nextWakeupAt?: number | null;
  derivedState?: SessionSummary["derivedState"];
}): { id?: string; name?: string; runAt: number; count: number } | null {
  if (params.pendingWakeupsCount === 0 && params.derivedState !== "waiting_wakeup") {
    return null;
  }
  const nextJob = params.sessionWakeups[0];
  if (nextJob && typeof nextJob.runAt === "number" && nextJob.runAt > 0) {
    return {
      id: nextJob.id,
      name: nextJob.name,
      runAt: nextJob.runAt,
      count: Math.max(params.sessionWakeups.length, params.pendingWakeupsCount ?? 1),
    };
  }
  if (typeof params.nextWakeupAt === "number" && params.nextWakeupAt > 0) {
    return {
      runAt: params.nextWakeupAt,
      count: params.pendingWakeupsCount ?? 1,
    };
  }
  return null;
}

export interface InspectorOpenContext {
  fromRef?: string;
  toRef?: string;
  turnIndex?: number;
  childSessionId?: string;
  focusBotId?: string;
  nodeId?: string;
  terminalName?: string;
  worktreePath?: string;
  diffMode?: InspectorDiffMode;
  filePath?: string;
  /** Session ID of the Split View pane that triggered opening the Inspector. */
  sessionId?: string;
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
  /** Optional explicit override; when omitted, subscribed per-session from `liveStreamStore`. */
  liveText?: string;
  /** Optional explicit override; when omitted, subscribed per-session from `liveStreamStore`. */
  liveThinking?: string;
  /** Optional terminal durable events hydrated directly from `/ws/ui` before HTTP catch-up resolves. */
  liveDurableEvents?: readonly DurableEventRecord[];
  /** True when this pane owns keyboard/drop focus (always true outside Split View). */
  isFocusedPane?: boolean;
  /** True on mobile viewports (< 900px) where auto-focusing composer would pop up the virtual keyboard. */
  isMobileViewport?: boolean;
  eventTick: number;
  /** Session ID associated with the latest durable WS `eventTick` (isolates reloads to active session — FE-P1-1). */
  lastEventSessionId?: string | null;
  /** Incremented ONLY when `/ws/ui` reconnects after a disconnect (FE-P1-1). */
  reconnectTick?: number;
  /** Incremented strictly on `cron_updated` WS events for immediate wakeup banner sync. */
  cronEventTick?: number;
  highlightTurnIndex?: number | null;
  /** Optional left clearance (px) for macOS Overlay traffic lights when sidebar is collapsed. */
  topBarLeftInset?: number;
  /** Optional macOS Overlay titlebar flag controlling `data-tauri-drag-region` (never attached on Windows). */
  isMacOverlay?: boolean;
  /** Optional RightInspector open flag; hides duplicate Diff/终端/速览 buttons in middle topbar when true. */
  inspectorOpen?: boolean;
  /** Whether this ConversationStage pane is currently focused (scopes Split View shortcuts like Cmd/Ctrl+Shift+O). */
  paneFocused?: boolean;
  /** Optional ordered rollover chain segments `[S1 ... Sk]` for predecessor dropdown & read-only banner. */
  rolloverSegments?: SessionSummary[];
  /** Optional live WS `step_usage` for this session driving real-time topbar context water-level bar. */
  liveStepUsage?: LiveStepUsage | null;
  /** Optional live streaming tok/s + TTFT snapshot for active assistant streaming header. */
  liveStreamRate?: LiveStreamRateSnapshot | null;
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
  /** Optional live pending L2 approvals from inbox for in-session SessionActionDock. */
  pendingApprovals?: PendingApprovalRecord[];
  /** Optional Race Arena lane context (enables compact race header & strict Blind Mode masking). */
  raceContext?: RaceSessionContext | null;
  /** Render slim single-row race lane header without repeating full race title. */
  compactRacePane?: boolean;
  /** Hide per-pane ConversationComposer when unified Race Broadcast mode is active. */
  hideComposer?: boolean;
  /** Optional live open browser takeovers from inbox for instant waiting_human -> in_progress status sync. */
  pendingTakeovers?: BrowserTakeoverRecord[];
  /** Optional live pending decision cards from inbox for instant status sync. */
  pendingDecisions?: DecisionRequestRecord[];
  /** Optional live pending knowledge drafts from inbox for in-session SessionActionDock. */
  pendingDrafts?: SkillDraftRecord[];
  /** Optional full session list for descendant/rollover aggregation inside SessionActionDock. */
  allSessions?: SessionSummary[];
  /** Optional handler to deep-link into BrowserTakeoverView for a specific takeover/profile. */
  onOpenBrowserTakeover?: (params: BrowserTakeoverRouteParams) => void;
  onRefresh: () => void;
  onOpenInspector: (tab: InspectorTab, ctx?: InspectorOpenContext) => void;
  /** Optional smart toggle handler for RightInspector (restores smart/saved tab instead of forcing info). */
  onToggleInspector?: () => void;
  /** True when rendered inside the secondary Split View pane (ensures unique DOM IDs). */
  isSecondaryPane?: boolean;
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
  sessionEventTickChanged?: boolean;
  reconnectTickChanged: boolean;
  activeStreamSessionId: string;
  lastEventSessionId?: string | null;
}): boolean {
  if (opts.targetChanged) return true;
  if (opts.reconnectTickChanged) return true;
  if (opts.sessionEventTickChanged) return true;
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
    if (child.edgeKind === "rollover" || child.edgeKind === "fork") return false;
    const childLane = child.logicalLaneId?.trim();
    if (childLane && laneIds.has(childLane)) return false;
    return true;
  });
}

export type PendingAttachmentStatus = "uploading" | "ready" | "error";

export interface PendingAttachment {
  id: string;
  kind: "artifact" | "local_path";
  label: string;
  mimeType?: string;
  byteSize?: number;
  previewUrl?: string;
  artifact?: UploadedArtifactRef;
  localPath?: string;
  status?: PendingAttachmentStatus;
  uploadStage?: "reading" | "uploading";
  uploadProgressPct?: number;
  uploadedBytes?: number;
  errorMessage?: string;
  file?: File;
}

export function isVideoAttachment(
  att: Pick<PendingAttachment, "label" | "mimeType" | "artifact">,
): boolean {
  const mime = (att.mimeType || att.artifact?.mime || "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime.startsWith("video/")) return true;
  return VIDEO_EXT_RE.test(att.label);
}

export function isImageAttachment(
  att: Pick<PendingAttachment, "label" | "mimeType" | "previewUrl" | "artifact">,
): boolean {
  if (isVideoAttachment(att)) return false;
  if (att.mimeType?.startsWith("image/")) return true;
  if (att.artifact?.mime?.startsWith("image/")) return true;
  if (IMAGE_EXT_RE.test(att.label)) return true;
  if (att.previewUrl && !att.mimeType && !att.artifact?.mime) return true;
  return false;
}

export function formatAttachmentBytes(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatUploadProgressLabel(
  att: Pick<PendingAttachment, "uploadStage" | "uploadProgressPct" | "uploadedBytes" | "byteSize">,
): string {
  if (att.uploadStage === "reading") return "读取中...";
  if (typeof att.uploadProgressPct === "number" && Number.isFinite(att.uploadProgressPct)) {
    const pct = Math.min(100, Math.max(0, Math.round(att.uploadProgressPct)));
    const total = att.byteSize;
    const loaded = att.uploadedBytes;
    if (typeof total === "number" && total >= 1024 * 1024 && typeof loaded === "number") {
      const loadedMb = (Math.min(loaded, total) / (1024 * 1024)).toFixed(1);
      const totalMb = (total / (1024 * 1024)).toFixed(1);
      return `${pct}% · ${loadedMb}/${totalMb} MB`;
    }
    return `${pct}%`;
  }
  return "上传中...";
}

export interface ParsedExternalDelegationEntry {
  externalDelegationId?: string;
  status: string;
  targetHubLabel?: string;
  targetBotName?: string;
  title?: string;
  remoteSessionId?: string;
  stepCount?: number;
  branchName?: string;
  prUrl?: string;
  remoteHubUrl?: string;
  summary?: string;
}

export interface ParsedExternalDelegationUpdate {
  isExternalDelegation: boolean;
  mode: "single" | "batch" | "minimal";
  batchKey?: string;
  completedCount?: number;
  failedCount?: number;
  cancelledCount?: number;
  totalCount?: number;
  entries: ParsedExternalDelegationEntry[];
}

/**
 * Parses `[EXTERNAL_DELEGATION_UPDATE]` payloads generated by Hub federation callbacks
 * into structured localized display metadata so ChildReportCard renders a crisp summary card
 * instead of dumping raw English boilerplate headers.
 */
export function parseExternalDelegationUpdate(rawBody: string): ParsedExternalDelegationUpdate | null {
  const normalized = (rawBody ?? "").replace(/\r\n/g, "\n").trim();
  if (!/^\[EXTERNAL_DELEGATION_UPDATE\]/i.test(normalized)) {
    return null;
  }

  const withoutTag = normalized.replace(/^\[EXTERNAL_DELEGATION_UPDATE\]\s*/i, "").trim();
  if (!withoutTag || /^External delegation status updated\.?$/i.test(withoutTag)) {
    return {
      isExternalDelegation: true,
      mode: "minimal",
      entries: [],
    };
  }

  const lines = withoutTag.split("\n");
  const firstLine = lines[0]?.trim() ?? "";

  // Batch format: External delegation batch "<batchKey>" reached terminal state (2/2 completed, 0 failed, 0 cancelled):
  const batchHeaderMatch =
    /^External delegation batch "([^"]+)" reached terminal state \((\d+)\/(\d+) completed,\s*(\d+) failed,\s*(\d+) cancelled\):?$/i.exec(
      firstLine,
    );
  if (batchHeaderMatch) {
    const entries: ParsedExternalDelegationEntry[] = [];
    for (let i = 1; i < lines.length; i++) {
      const rawLine = lines[i]!;
      const itemMatch =
        /^\s*\d+\.\s*\[([^\]]+)\]\s*([^/]+?)\s*\/\s*(.+?)\s+—\s+(.+?)\s*\(([^)]*)\)\s*$/.exec(
          rawLine,
        ) ??
        /^\s*\d+\.\s*\[([^\]]+)\]\s*([^/]+?)\s*\/\s*(.+?)\s+(?:–|--|-)\s+(.+?)\s*\(([^)]*)\)\s*$/.exec(
          rawLine,
        );
      if (itemMatch) {
        const meta = itemMatch[5] ?? "";
        const idMatch = /\bid=([^,)\s]+)/i.exec(meta);
        const sessMatch = /\bremoteSession=([^,)\s]+)/i.exec(meta);
        const stepsMatch = /\bsteps=(\d+)/i.exec(meta);
        const branchMatch = /\bbranch=([^,)]+)/i.exec(meta);
        const prMatch = /\bpr=([^,)\s]+)/i.exec(meta);
        entries.push({
          status: itemMatch[1]!.trim(),
          targetHubLabel: itemMatch[2]!.trim(),
          targetBotName: itemMatch[3]!.trim(),
          title: itemMatch[4]!.trim(),
          ...(idMatch?.[1] ? { externalDelegationId: idMatch[1].trim() } : {}),
          ...(sessMatch?.[1] ? { remoteSessionId: sessMatch[1].trim() } : {}),
          ...(stepsMatch?.[1] ? { stepCount: Number(stepsMatch[1]) } : {}),
          ...(branchMatch?.[1] ? { branchName: branchMatch[1].trim() } : {}),
          ...(prMatch?.[1] ? { prUrl: prMatch[1].trim() } : {}),
        });
        continue;
      }
      const summaryMatch = /^\s*Summary:\s*(.*)$/i.exec(rawLine);
      if (summaryMatch && entries.length > 0) {
        const last = entries[entries.length - 1]!;
        last.summary = last.summary
          ? `${last.summary}\n${summaryMatch[1]!.trim()}`
          : summaryMatch[1]!.trim();
      } else if (entries.length > 0 && entries[entries.length - 1]!.summary && rawLine.trim()) {
        entries[entries.length - 1]!.summary += `\n${rawLine.trim()}`;
      }
    }
    return {
      isExternalDelegation: true,
      mode: "batch",
      batchKey: batchHeaderMatch[1]!.trim(),
      completedCount: Number(batchHeaderMatch[2]),
      totalCount: Number(batchHeaderMatch[3]),
      failedCount: Number(batchHeaderMatch[4]),
      cancelledCount: Number(batchHeaderMatch[5]),
      entries,
    };
  }

  // Single format:
  // External delegation "<title>" on "<targetHubLabel>" (bot=<bot>, remoteSession=<id>) finished with status "<status>".
  const entry: ParsedExternalDelegationEntry = { status: "completed" };
  const singleHeaderMatch =
    /^External delegation "([^"]+)" on "([^"]+)" \(bot=([^,)]+),\s*remoteSession=([^)]+)\) finished with status "([^"]+)"\.?$/i.exec(
      firstLine,
    );
  let bodyStartIdx = 0;
  if (singleHeaderMatch) {
    entry.title = singleHeaderMatch[1]!.trim();
    entry.targetHubLabel = singleHeaderMatch[2]!.trim();
    entry.targetBotName = singleHeaderMatch[3]!.trim();
    entry.remoteSessionId = singleHeaderMatch[4]!.trim();
    entry.status = singleHeaderMatch[5]!.trim();
    bodyStartIdx = 1;
  }

  let collectingSummary = false;
  const summaryLines: string[] = [];
  for (let i = bodyStartIdx; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!collectingSummary) {
      const kvMatch = /^-\s*(externalDelegationId|status|stepCount|branch|prUrl|remoteHubUrl|summary)\s*:\s*(.*)$/i.exec(
        trimmed,
      );
      if (kvMatch) {
        const key = kvMatch[1]!.toLowerCase();
        const val = kvMatch[2]!.trim();
        if (key === "externaldelegationid") entry.externalDelegationId = val;
        else if (key === "status" && val) entry.status = val;
        else if (key === "stepcount") {
          const parsedNum = Number(val);
          if (Number.isFinite(parsedNum)) entry.stepCount = parsedNum;
        } else if (key === "branch" && val) entry.branchName = val;
        else if (key === "prurl" && val) entry.prUrl = val;
        else if (key === "remotehuburl" && val) entry.remoteHubUrl = val;
        else if (key === "summary") {
          collectingSummary = true;
          if (val) summaryLines.push(val);
        }
        continue;
      }
      if (trimmed) {
        summaryLines.push(line);
      }
    } else {
      summaryLines.push(line);
    }
  }

  const joinedSummary = summaryLines.join("\n").trim();
  if (joinedSummary) {
    entry.summary = joinedSummary;
  }

  return {
    isExternalDelegation: true,
    mode: "single",
    entries: [entry],
  };
}

export { revokeAttachmentPreviewUrl } from "../../lib/composer-drafts.js";

export const PERMISSION_RANK: Record<PermissionCapability, number> = { L0: 0, L1: 1 };
export const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|svg|ico|heic|avif)$/i;
export const VIDEO_EXT_RE = /\.(?:mp4|webm|mov|m4v)$/i;

export const SLASH_COMMANDS = [
  { cmd: "/side", desc: "在右侧打开旁聊提问（不打断主会话）" },
  { cmd: "/btw", desc: "快速发起上下文旁聊提问（/side 别名）" },
  { cmd: "/new", desc: "为当前 Bot 开启新会话" },
  { cmd: "/diff", desc: "在右侧打开代码 Diff 抽屉" },
  { cmd: "/files", desc: "在右侧打开仓库文件浏览器" },
  { cmd: "/info", desc: "查看 Bot 知识速览与会话信息" },
] as const;

export function base64ToBlob(base64: string, mimeType: string): Blob {
  const binary = window.atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType || "application/octet-stream" });
}

export function formatClockTime(ts?: number): string {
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
export function cleanToolDisplayPath(text: string): string {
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
export function summarizeToolsByCategory(tools: ToolExecutionStep[]): string {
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

/**
 * Safely truncates Markdown preview without leaving unclosed triple-backtick fences,
 * broken inline backticks, or mid-sentence hard cuts (PR-B-3 #3).
 */
export function truncateMarkdownSafely(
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

export const HEARTBEAT_STATUS_RE =
  /^(?:progress|heartbeat|running|working|status_update|pending|in_progress)$/i;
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
  reports: Array<
    Pick<TurnChildReportItem, "botName" | "childSessionId" | "status" | "body" | "eventId"> & {
      createdAt?: number;
    }
  >,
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

export interface UserBubbleClassification {
  kind: "delegation" | "channel" | "human";
  badgeLabel?: string;
}

/**
 * Accurately distinguishes Bot delegations (`来自 <BotName> 的委派`) from IM channel bridges
 * (`飞书通道桥接`, `Telegram 通道桥接`, `Webhook 通道桥接`), preventing false channel-bridge labels (PR-B-3 #2).
 */
export function classifyUserBubbleSource(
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

  // Child delegation sessions (parentSessionId set, excluding non-destructive forks) or delegation source
  const isDelegationSession =
    (Boolean(session.parentSessionId) && session.edgeKind !== "fork") ||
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

export type TurnChronologicalBlock =
  | { kind: "tools"; key: string; tools: ToolExecutionStep[] }
  | { kind: "approval"; key: string; approval: TurnApprovalItem }
  | { kind: "takeover"; key: string; takeover: TurnTakeoverItem }
  | { kind: "decision"; key: string; decision: TurnDecisionItem };

/**
 * Interleaves tool execution batches, L2 approval cards, browser takeover cards, and
 * structured decision cards in real chronological `seq` order within a turn's unified Assistant Message Shell.
 */
export function buildChronologicalWorkBlocks(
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

export function formatShortHM(ts?: number | null): string {
  if (!ts || !Number.isFinite(ts)) return "";
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function shortSessionTag(sessionId: string): string {
  const clean = sessionId.trim();
  if (clean.length <= 10) return clean;
  return clean.slice(0, 9);
}

export interface LoadedPriorSegment {
  sessionId: string;
  generationIndex: number;
  events: DurableEventRecord[];
  subagentSummaries?: import("../../lib/api.js").SubagentSummaryRecord[];
  generation: RolloverChainGeneration;
}

export interface InPlaceRolloverTransition {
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

export const COMPOSER_TEXTAREA_MIN_HEIGHT_PX = 24;
export const COMPOSER_TEXTAREA_MAX_HEIGHT_PX = 200;

/**
 * Computes the target pixel height for the composer `<textarea>` so empty initial render
 * and single-line text share the exact same baseline (`0px` height jump on first keystroke),
 * growing smoothly only when text wraps to line 2+ and clamping at `COMPOSER_TEXTAREA_MAX_HEIGHT_PX`.
 */
export function computeComposerTextareaHeight(
  scrollHeight: number,
  value?: string,
): number {
  if (value !== undefined && value.length === 0) {
    return COMPOSER_TEXTAREA_MIN_HEIGHT_PX;
  }
  const safeScrollHeight = Number.isFinite(scrollHeight) ? scrollHeight : 0;
  return Math.min(
    COMPOSER_TEXTAREA_MAX_HEIGHT_PX,
    Math.max(COMPOSER_TEXTAREA_MIN_HEIGHT_PX, Math.ceil(safeScrollHeight)),
  );
}

/**
 * Measures and applies the composer `<textarea>` height WITHOUT transiently collapsing its
 * parent `.nous-composer-card` during the synchronous `height: auto` -> `scrollHeight` reflow.
 * Locking `parent.style.minHeight` prevents flex sibling `.nous-stage-scroll` from momentarily
 * expanding and clamping `scrollTop` backward in Chromium/WebKit while typing on line 2+.
 */
export function syncComposerTextareaHeight(
  el: Pick<HTMLTextAreaElement, "value" | "scrollHeight" | "style" | "parentElement">,
): number {
  if (el.value.length === 0) {
    el.style.height = `${COMPOSER_TEXTAREA_MIN_HEIGHT_PX}px`;
    return COMPOSER_TEXTAREA_MIN_HEIGHT_PX;
  }

  const parent = el.parentElement;
  const lockedParentHeight = parent
    ? (typeof parent.getBoundingClientRect === "function"
        ? parent.getBoundingClientRect().height
        : 0) || parent.offsetHeight || 0
    : 0;
  const prevParentMinHeight = parent ? parent.style.minHeight : "";

  try {
    if (parent && lockedParentHeight > 0) {
      parent.style.minHeight = `${lockedParentHeight}px`;
    }
    el.style.height = "auto";
    const nextHeight = computeComposerTextareaHeight(el.scrollHeight, el.value);
    el.style.height = `${nextHeight}px`;
    return nextHeight;
  } finally {
    if (parent && lockedParentHeight > 0) {
      parent.style.minHeight = prevParentMinHeight;
    }
  }
}

export function computeRolloverPriorPlanProgress(
  session: SessionSummary,
  segments: readonly SessionSummary[],
): { count: number; summaries: string[] } {
  if (session.latestPlan?.priorCompletedCount && session.latestPlan.priorCompletedCount > 0) {
    return {
      count: session.latestPlan.priorCompletedCount,
      summaries: session.latestPlan.priorCompletedSummaries ?? [],
    };
  }
  if (segments.length <= 1) return { count: 0, summaries: [] };
  const idx = segments.findIndex((s) => s.id === session.id);
  const priorSegs = idx > 0 ? segments.slice(0, idx) : [];
  const summaries: string[] = [];
  for (const seg of priorSegs) {
    for (const e of seg.latestPlan?.entries ?? []) {
      if (e.status === "completed") summaries.push(e.content);
    }
  }
  return { count: summaries.length, summaries };
}
