import type {
  BotSummary,
  DurableEventRecord,
  LiveStepUsage,
  NodeSummary,
  PluginSummaryItem,
  ProjectSummary,
  RepoFileEntry,
  SessionSummary,
  WorkstreamSummary,
} from "../../lib/api.js";
import { describeToolCall, parseChildReport } from "../../lib/chat-stream.js";
import type { DiffReviewDispatchMode } from "../../lib/diff-review.js";

export type InspectorTab =
  | "sidechat"
  | "deliverables"
  | "diff"
  | "child"
  | "schedule"
  | "terminal"
  | "files"
  | "web"
  | "info"
  | `plugin:${string}:${string}`;

export function makeInspectorPluginTabId(pluginId: string, surfaceId: string): InspectorTab {
  return `plugin:${pluginId}:${surfaceId}`;
}

export function parseInspectorPluginTabId(
  tab: InspectorTab,
): { pluginId: string; surfaceId: string } | null {
  if (!tab.startsWith("plugin:")) return null;
  const rest = tab.slice("plugin:".length);
  const sep = rest.indexOf(":");
  if (sep <= 0 || sep >= rest.length - 1) return null;
  const pluginId = rest.slice(0, sep);
  const surfaceId = rest.slice(sep + 1);
  if (!pluginId || !surfaceId) return null;
  return { pluginId, surfaceId };
}
export type InspectorDiffMode = "working_tree" | "staged" | "vs_base" | "commits" | "checkpoint";

export interface TraceAbortRecoveryInput {
  abortedRootId: string | null;
  loadedTraceRoot: string | null;
  completedTraceRoot: string | null;
  hasActiveReplacementFetch: boolean;
}

export interface TraceAbortRecoveryResult {
  nextLoadedTraceRoot: string | null;
  shouldResetLoading: boolean;
  shouldResetRefreshing: boolean;
}

/**
 * Pure abort-recovery helper for `<RightInspector>` task-trace fetches (FE-R2-P1-3).
 * When an initial trace fetch for `rootId` is aborted before completing (e.g. quick tab switch away
 * from「委派协作」before `/api/v1/traces/:root` resolves), resets `loadedTraceRoot` to `null` and
 * clears `traceLoading` / `traceRefreshing` so switching back retries cleanly instead of sticking
 * on a skeleton.
 */
export function resolveTraceAbortRecovery(
  input: TraceAbortRecoveryInput,
): TraceAbortRecoveryResult {
  const { abortedRootId, loadedTraceRoot, completedTraceRoot, hasActiveReplacementFetch } = input;
  if (hasActiveReplacementFetch) {
    return {
      nextLoadedTraceRoot: loadedTraceRoot,
      shouldResetLoading: false,
      shouldResetRefreshing: false,
    };
  }
  const targetRoot = abortedRootId ?? loadedTraceRoot;
  const completedForTarget = Boolean(targetRoot && completedTraceRoot === targetRoot);
  if (targetRoot && loadedTraceRoot === targetRoot && !completedForTarget) {
    return {
      nextLoadedTraceRoot: null,
      shouldResetLoading: true,
      shouldResetRefreshing: true,
    };
  }
  return {
    nextLoadedTraceRoot: loadedTraceRoot,
    shouldResetLoading: !completedForTarget,
    shouldResetRefreshing: true,
  };
}

export interface CheckpointItem {
  turnIndex: number;
  refName: string;
  commitOid: string;
}

export interface RightInspectorProps {
  hubUrl: string;
  theme: "light" | "dark";
  tab: InspectorTab;
  onChangeTab: (tab: InspectorTab) => void;
  maximized: boolean;
  onToggleMaximize: () => void;
  onClose: () => void;
  session: SessionSummary | null;
  bot: BotSummary | null;
  node: NodeSummary | null;
  project?: ProjectSummary | null;
  /** Compact pane/session indicator shown when Split View is open. */
  splitPaneIndicator?: {
    pane: "primary" | "secondary";
    sessionId: string;
    sessionTitle: string;
  } | null;
  nodes: NodeSummary[];
  bots: BotSummary[];
  workstreams?: WorkstreamSummary[];
  childSessions: SessionSummary[];
  activeChildSessionId: string | null;
  onSelectChildSession: (id: string) => void;
  onPromoteChildToMain: (id: string) => void;
  onOpenWorkstream?: (workstreamId: string) => void;
  onPromoteToWorkstream?: (session: SessionSummary) => void;
  initialDiffRange?: { fromRef?: string; toRef?: string; turnIndex?: number } | null;
  initialWorktreePath?: string | null;
  initialDiffMode?: InspectorDiffMode;
  eventTick?: number;
  reconnectTick?: number;
  /** Dedicated cron/wakeup tick incremented ONLY on `cron_updated` and WS reconnect (never on unrelated tool/plan events). */
  cronEventTick?: number;
  /** Per-session checkpoint/rollback tick so Diff refreshes ONLY for this session without global eventTick flicker. */
  sessionCheckpointTick?: number;
  /** Optional left clearance (px) for macOS Overlay traffic lights when inspector is maximized. */
  topBarLeftInset?: number;
  /** Enables macOS Overlay titlebar drag regions ONLY on macOS Desktop (PR-A-P0-6). */
  isMacOverlay?: boolean;
  /** All session IDs in the active session's rollover chain so delegated children across segments are aggregated (PR-C-4). */
  rolloverChainSessionIds?: string[];
  /** Optional full session list used to union delegated children across rollover chains and event references (PR-C-4). */
  allSessions?: SessionSummary[];
  /** Optional file path / ref (supports repo-relative, absolute, `file://`, and `#Lstart-Lend`) to preview in the Files tab. */
  initialFilePath?: string | null;
  /** Called once `initialFilePath` has been consumed by the Files tab. */
  onClearInitialFilePath?: () => void;
  /** Optional `http(s)://` URL to automatically open in the Built-in Webpage Preview tab. */
  initialWebUrl?: string | null;
  /** Called once `initialWebUrl` has been consumed by the Web Preview tab. */
  onClearInitialWebUrl?: () => void;
  /** Optional terminal name/address to auto-attach when opening Terminal tab from Needs You. */
  initialTerminalName?: string | null;
  /** Called once `initialTerminalName` has been consumed by the Terminal tab. */
  onClearInitialTerminalName?: () => void;
  /** Live WS `step_usage` map keyed by `sessionId` for real-time trace & Sankey updates. */
  liveStepUsageBySession?: Record<string, LiveStepUsage>;
  /** Optional Bot ID to focus immediately when opened from a delegation card in ConversationStage. */
  initialFocusBotId?: string | null;
  /** Called once `initialFocusBotId` has been consumed by the collaboration tab. */
  onClearInitialFocusBotId?: () => void;
  /** Session ID associated with the latest WebSocket event tick so child event refreshes ignore unrelated Bots (PR-C-4). */
  lastEventSessionId?: string | null;
  /** Optional external callback when a clickable file path is triggered inside Inspector Markdown. */
  onOpenFile?: (filePath: string) => void;
  /** Dispatches formatted Diff inline review comments to the active Agent session (P0-2). */
  onSendReviewComments?: (payload: {
    markdown: string;
    commentCount: number;
    mode: DiffReviewDispatchMode;
  }) => Promise<boolean>;
  onEditBotKnowledge: (botId: string) => void;
  onRefresh: () => void;
  /** Optional deterministic plugins list override (for tests). */
  pluginsOverride?: readonly PluginSummaryItem[];
  onNavigateNeedsYou?: () => void;
  onRefreshWorkstreams?: () => void | Promise<unknown>;
}

export const CHILD_REFRESH_FALLBACK_COOLDOWN_MS = 2000;
export const TRACE_REFRESH_THROTTLE_MS = 1800;
const SESSION_ID_RE = /\b(sess_[a-zA-Z0-9_-]+)\b/g;

export function getTerminalStateBadgeMeta(state?: string): {
  label: string;
  badgeClass: string;
  dotClass: string;
} {
  switch (state) {
    case "waiting_input":
      return { label: "等待输入", badgeClass: "ui-badge-warn", dotClass: "warn" };
    case "needs_approval":
      return { label: "待审批", badgeClass: "ui-badge-danger", dotClass: "danger" };
    case "errored":
      return { label: "异常", badgeClass: "ui-badge-danger", dotClass: "danger" };
    case "running":
      return { label: "运行中", badgeClass: "ui-badge-ok", dotClass: "online" };
    case "idle":
      return { label: "空闲", badgeClass: "", dotClass: "idle" };
    case "exited":
      return { label: "已退出", badgeClass: "", dotClass: "offline" };
    default:
      return { label: state || "运行中", badgeClass: "", dotClass: "online" };
  }
}

export function getPathBasename(rawPath: string): string {
  const clean = rawPath.replace(/[\\/]+$/, "");
  const sepIdx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return sepIdx >= 0 ? clean.slice(sepIdx + 1) || clean : clean;
}

/**
 * Normalizes a repository-relative path (stripping optional `:line:col` / `#L12-L34`,
 * leading `./` or `/`, and rejecting path traversal segments).
 */
export function normalizeRepoRelPath(raw: string): string {
  let s = raw.trim();
  if (!s) return "";
  s = s.replace(/#L\d+(?:-L?\d+)?$/i, "").replace(/:\d+(?::\d+)?$/, "");
  s = s
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+/g, "/")
    .replace(/\/+$/, "");
  if (!s || s === ".") return "";
  const segments = s.split("/");
  if (segments.some((seg) => seg === ".." || seg === "")) return "";
  return s;
}

export function getAncestorDirPaths(relPath: string): string[] {
  const parts = relPath.split("/").filter(Boolean);
  const ancestors: string[] = [""];
  for (let i = 0; i < parts.length - 1; i++) {
    ancestors.push(parts.slice(0, i + 1).join("/"));
  }
  return ancestors;
}

export function sortRepoEntries(entries: readonly RepoFileEntry[]): RepoFileEntry[] {
  return [...entries].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });
  });
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

/**
 * Extracts all delegated `childSessionId` / `child_session_id` references from a parent session's
 * durable events (`child_report`, delegation `tool_call` / `tool_result`, and nested JSON payloads).
 */
export function extractDelegatedChildIdsFromEvents(
  events: readonly DurableEventRecord[],
  excludeIds?: ReadonlySet<string>,
): string[] {
  const found = new Set<string>();
  const delegateCallIds = new Set<string>();
  const remoteCallIds = new Set<string>();

  const addId = (candidate: unknown) => {
    if (typeof candidate !== "string") return;
    const clean = candidate.trim();
    if (!clean) return;
    if (excludeIds?.has(clean)) return;
    found.add(clean);
  };

  const collectKeys = (val: unknown, includeTargetSessionKey: boolean, depth = 0) => {
    if (depth > 5 || val === null || val === undefined) return;
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (
        (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
        (trimmed.startsWith("[") && trimmed.endsWith("]"))
      ) {
        try {
          collectKeys(JSON.parse(trimmed) as unknown, includeTargetSessionKey, depth + 1);
        } catch {
          // ignore non-JSON text
        }
      }
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) {
        collectKeys(item, includeTargetSessionKey, depth + 1);
      }
      return;
    }
    if (typeof val === "object") {
      for (const [key, value] of Object.entries(val as Record<string, unknown>)) {
        if (key === "remoteSessionId" || key === "remote_session_id") {
          // Never treat cross-hub remote session IDs as local Hub sessions
          continue;
        }
        if (
          key === "childSessionId" ||
          key === "child_session_id" ||
          (includeTargetSessionKey && (key === "targetSessionId" || key === "target_session_id"))
        ) {
          addId(value);
        } else {
          collectKeys(value, includeTargetSessionKey, depth + 1);
        }
      }
    }
  };

  for (const evt of events) {
    const p = evt.payload ?? {};
    addId(p.childSessionId);
    addId(p.child_session_id);

    if (evt.kind === "child_report") {
      collectKeys(p, false);
      const rawBody =
        typeof p.summaryText === "string"
          ? p.summaryText
          : typeof p.text === "string"
            ? p.text
            : typeof p.body === "string"
              ? p.body
              : "";
      if (rawBody) {
        const parsed = parseChildReport(rawBody);
        for (const r of parsed.reports) {
          addId(r.childSessionId);
        }
      }
      continue;
    }

    if (evt.kind === "tool_call") {
      const callId = String(p.callId ?? evt.eventId);
      const name = String(p.name ?? "");
      if (/federation|external_delegation/i.test(name)) {
        remoteCallIds.add(callId);
        continue;
      }
      const desc = describeToolCall(
        name,
        p.input,
        typeof p.toolCategory === "string" ? p.toolCategory : undefined,
      );
      const isDelegateTool = desc.category === "delegate" || /delegate|session_send/i.test(name);
      if (isDelegateTool) {
        delegateCallIds.add(callId);
        collectKeys(p.input, true);
      } else {
        collectKeys(p.input, false);
      }
      continue;
    }

    if (evt.kind === "tool_result") {
      const callId = String(p.callId ?? "");
      if (remoteCallIds.has(callId)) continue;
      const isDelegateResult = delegateCallIds.has(callId);
      collectKeys(p, isDelegateResult);
      const outStr = typeof p.output === "string" ? p.output : JSON.stringify(p.output ?? "");
      if (isDelegateResult || /child_?session_?id/i.test(outStr)) {
        for (const match of outStr.matchAll(SESSION_ID_RE)) {
          addId(match[1]);
        }
      }
    }
  }

  return [...found];
}
