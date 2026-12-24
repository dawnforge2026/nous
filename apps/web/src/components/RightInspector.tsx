import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal as XTermTerminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { toast } from "sonner";
import {
  AlertTriangle,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  FileCode2,
  Folder,
  FolderOpen,
  GitBranch,
  GitCompare,
  Info,
  ListTree,
  Loader2,
  Maximize2,
  Minimize2,
  OctagonX,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Square,
  Terminal,
  Wifi,
  WifiOff,
  Wrench,
  X,
  Zap,
} from "lucide-react";
import {
  fetchRepoFile,
  fetchRepoTree,
  fetchSessionEvents,
  fetchTaskTrace,
  formatByteSize,
  formatCompactNumber,
  formatNodeDisplay,
  getHubApiToken,
  hubFetch,
  isCrossOriginHub,
  toWsUrl,
  type BotSummary,
  type DurableEventRecord,
  type LiveStepUsage,
  type NodeSummary,
  type ProjectSummary,
  type PtyListResponse,
  type PtyTerminalSummary,
  type RepoFileContent,
  type RepoFileEntry,
  type SessionSummary,
  type TaskTraceAnomaly,
  type TaskTraceBot,
  type TaskTraceResponse,
  type TaskTraceSession,
  type WorktreeLiveDiffResponse,
} from "../lib/api.js";
import {
  buildConversationTimeline,
  computeCacheHitPercent,
  describeToolCall,
  formatToolPayload,
  parseChannelMessage,
  parseChildReport,
  resolveCheckpointDiffRefs,
  type ConversationTurn,
  type ToolExecutionStep,
} from "../lib/chat-stream.js";
import { copyTextToClipboard, macDragRegionProps } from "../lib/platform.js";
import {
  extractQuickReplyOptions,
  foldRolloverChains,
  formatDurationHuman,
  formatRolloverBadge,
  formatTokenCompact,
  getSessionStatusMeta,
  getTokenMetricValue,
  mergeLiveStepUsageIntoTrace,
  sanitizeSessionTitle,
  TOKEN_METRIC_LABELS,
  type TokenMetricMode,
} from "../lib/rollover-chains.js";
import { DiffViewerPanel } from "./DiffViewerPanel.js";
import { MarkdownRenderer } from "./MarkdownRenderer.js";
import { TaskCollaborationGraph } from "./TaskCollaborationGraph.js";
import {
  computeTokenSankeyFlowTotal,
  getBotVizColor,
  TokenFinOpsSankey,
} from "./TokenFinOpsSankey.js";

export type InspectorTab = "diff" | "child" | "terminal" | "files" | "info";
export type InspectorDiffMode = "working_tree" | "staged" | "vs_base" | "checkpoint";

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

interface CheckpointItem {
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
  nodes: NodeSummary[];
  bots: BotSummary[];
  childSessions: SessionSummary[];
  activeChildSessionId: string | null;
  onSelectChildSession: (id: string) => void;
  onPromoteChildToMain: (id: string) => void;
  initialDiffRange?: { fromRef?: string; toRef?: string; turnIndex?: number } | null;
  initialWorktreePath?: string | null;
  initialDiffMode?: InspectorDiffMode;
  eventTick?: number;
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
  /** Optional repo-relative file path to automatically switch to the Files tab and preview (PR-C-4). */
  initialFilePath?: string | null;
  /** Called once `initialFilePath` has been consumed by the Files tab. */
  onClearInitialFilePath?: () => void;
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
  onEditBotKnowledge: (botId: string) => void;
  onRefresh: () => void;
}

const CHILD_REFRESH_FALLBACK_COOLDOWN_MS = 2000;
const SESSION_ID_RE = /\b(sess_[a-zA-Z0-9_-]+)\b/g;

function defaultShellForPlatform(platform?: string): string {
  if (platform === "win32") return "pwsh";
  if (platform === "darwin") return "zsh";
  return "bash";
}

function getPathBasename(rawPath: string): string {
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

function getAncestorDirPaths(relPath: string): string[] {
  const parts = relPath.split("/").filter(Boolean);
  const ancestors: string[] = [""];
  for (let i = 0; i < parts.length - 1; i++) {
    ancestors.push(parts.slice(0, i + 1).join("/"));
  }
  return ancestors;
}

function sortRepoEntries(entries: readonly RepoFileEntry[]): RepoFileEntry[] {
  return [...entries].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });
  });
}

function isAbortError(err: unknown): boolean {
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
      const desc = describeToolCall(name, p.input);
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

function ChildTurnToolsCompact({ tools }: { tools: ToolExecutionStep[] }) {
  const [open, setOpen] = useState(false);
  const [stepOpen, setStepOpen] = useState<Record<string, boolean>>({});
  if (tools.length === 0) return null;

  const running = tools.find((t) => t.status === "running");
  const cancelled = !running && tools.some((t) => t.status === "cancelled");
  const errCount = tools.filter((t) => t.status === "error").length;
  const totalMs = tools.reduce((acc, t) => acc + (t.durationMs ?? 0), 0);

  return (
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
        onClick={() => setOpen((v) => !v)}
        style={{
          width: "100%",
          border: "none",
          background: "transparent",
          padding: "5px 9px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          fontSize: 11.5,
          color: "var(--text-secondary)",
          cursor: "pointer",
          textAlign: "left",
        }}
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
          {running ? (
            <Loader2 size={12} className="animate-spin" color="var(--accent-primary)" style={{ flexShrink: 0 }} />
          ) : cancelled ? (
            <OctagonX size={12} color="var(--text-muted)" style={{ flexShrink: 0 }} />
          ) : (
            <Check size={12} color={errCount > 0 ? "var(--status-warn)" : "var(--status-ok)"} style={{ flexShrink: 0 }} />
          )}
          <span style={{ fontWeight: 500, whiteSpace: "nowrap", flexShrink: 0 }}>
            {running
              ? `执行中 · ${running.label}`
              : cancelled
                ? `已中止 (${tools.length} 步工具)`
                : `工具调用 ${tools.length} 步${totalMs > 0 ? ` · ${formatDurationHuman(totalMs)}` : ""}`}
          </span>
          {errCount > 0 && (
            <span className="ui-badge ui-badge-danger" style={{ flexShrink: 0 }}>
              {errCount} 错
            </span>
          )}
        </span>
        {open ? <ChevronDown size={12} style={{ flexShrink: 0 }} /> : <ChevronRight size={12} style={{ flexShrink: 0 }} />}
      </button>

      {open && (
        <div style={{ borderTop: "1px solid var(--border-hairline)", background: "var(--bg-surface)" }}>
          {tools.map((step) => {
            const expanded = Boolean(stepOpen[step.id]);
            return (
              <div key={step.id} style={{ borderBottom: "1px solid var(--border-hairline)" }}>
                <button
                  type="button"
                  onClick={() => setStepOpen((prev) => ({ ...prev, [step.id]: !prev[step.id] }))}
                  style={{
                    width: "100%",
                    border: "none",
                    background: "transparent",
                    padding: "5px 9px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 6,
                    fontSize: 11.5,
                    color: step.status === "cancelled" ? "var(--text-muted)" : "var(--text-primary)",
                    cursor: "pointer",
                    textAlign: "left",
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                    <Wrench size={11} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                    <span style={{ fontWeight: 500, whiteSpace: "nowrap", flexShrink: 0 }}>{step.label}</span>
                    {step.detail && (
                      <span
                        className="mono"
                        style={{
                          fontSize: 10.5,
                          color: "var(--text-muted)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {step.detail}
                      </span>
                    )}
                  </span>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                    {step.status === "cancelled" && <span className="ui-badge">已中止</span>}
                    {step.durationMs !== undefined && (
                      <span className="mono" style={{ fontSize: 10.5, color: "var(--text-faint)" }}>
                        {formatDurationHuman(step.durationMs)}
                      </span>
                    )}
                    {expanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                  </span>
                </button>
                {expanded && (
                  <div style={{ padding: "0 9px 8px", display: "flex", flexDirection: "column", gap: 6 }}>
                    {step.input !== undefined && (
                      <pre
                        className="mono"
                        style={{
                          margin: 0,
                          padding: 6,
                          borderRadius: 6,
                          background: "var(--bg-code)",
                          fontSize: 11,
                          overflowX: "auto",
                          maxHeight: 140,
                          whiteSpace: "pre-wrap",
                          wordBreak: "break-word",
                        }}
                      >
                        {formatToolPayload(step.input).slice(0, 1500)}
                      </pre>
                    )}
                    {step.output !== undefined && (
                      <pre
                        className="mono"
                        style={{
                          margin: 0,
                          padding: 6,
                          borderRadius: 6,
                          background: step.isError ? "var(--status-danger-bg)" : "var(--bg-code)",
                          color: step.isError ? "var(--status-danger)" : "var(--text-primary)",
                          fontSize: 11,
                          overflowX: "auto",
                          maxHeight: 160,
                          whiteSpace: "pre-wrap",
                          wordBreak: "break-word",
                        }}
                      >
                        {formatToolPayload(step.output).slice(0, 2000)}
                      </pre>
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

function ChildThinkingCompact({ text, durationMs }: { text: string; durationMs?: number }) {
  const [open, setOpen] = useState(false);
  return (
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
        onClick={() => setOpen((v) => !v)}
        style={{
          width: "100%",
          border: "none",
          background: "transparent",
          padding: "5px 9px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          fontSize: 11.5,
          color: "var(--text-muted)",
          cursor: "pointer",
        }}
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
          <Brain size={12} />
          <span>思考过程{durationMs ? ` · ${formatDurationHuman(durationMs)}` : ""}</span>
        </span>
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
      </button>
      {open && (
        <div
          style={{
            padding: "6px 9px 8px",
            borderTop: "1px solid var(--border-hairline)",
            fontSize: 11.5,
            lineHeight: 1.55,
            color: "var(--text-secondary)",
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
            maxHeight: 180,
            overflowY: "auto",
          }}
        >
          {text}
        </div>
      )}
    </div>
  );
}

// =========================================================================
// Self-contained Read-Only Repository File Browser (PR-C-4)
// =========================================================================

interface InspectorFilesPaneProps {
  hubUrl: string;
  nodeId: string | null;
  cwd: string | null;
  maximized: boolean;
  active: boolean;
  requestedFilePath: string | null;
  onConsumedRequestedFilePath: () => void;
}

function InspectorFilesPane({
  hubUrl,
  nodeId,
  cwd,
  maximized,
  active,
  requestedFilePath,
  onConsumedRequestedFilePath,
}: InspectorFilesPaneProps) {
  const [dirEntries, setDirEntries] = useState<Record<string, RepoFileEntry[]>>({});
  const [dirTruncated, setDirTruncated] = useState<Record<string, boolean>>({});
  const [dirLoading, setDirLoading] = useState<Record<string, boolean>>({});
  const [dirErrors, setDirErrors] = useState<Record<string, string>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [activeDirPath, setActiveDirPath] = useState<string>("");
  const [treeCollapsed, setTreeCollapsed] = useState(false);

  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState<RepoFileContent | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState(false);

  const dirEntriesRef = useRef(dirEntries);
  dirEntriesRef.current = dirEntries;
  const expandedDirsRef = useRef(expandedDirs);
  expandedDirsRef.current = expandedDirs;
  const selectedFilePathRef = useRef(selectedFilePath);
  selectedFilePathRef.current = selectedFilePath;
  const fileContentRef = useRef(fileContent);
  fileContentRef.current = fileContent;
  const fileLoadingRef = useRef(fileLoading);
  fileLoadingRef.current = fileLoading;

  const targetScopeRef = useRef<string>("");
  const fileReqSeqRef = useRef(0);
  const fileAbortRef = useRef<AbortController | null>(null);
  const treeAbortsRef = useRef<Map<string, AbortController>>(new Map());

  const targetKey = nodeId && cwd ? `${hubUrl}|${nodeId}|${cwd}` : "";

  const abortAllRequests = useCallback(() => {
    fileAbortRef.current?.abort();
    fileAbortRef.current = null;
    for (const ac of treeAbortsRef.current.values()) {
      ac.abort();
    }
    treeAbortsRef.current.clear();
  }, []);

  // Reset browser cache whenever target node or worktree/repo changes
  useEffect(() => {
    targetScopeRef.current = targetKey;
    abortAllRequests();
    fileReqSeqRef.current += 1;
    setDirEntries({});
    setDirTruncated({});
    setDirLoading({});
    setDirErrors({});
    setExpandedDirs({});
    setActiveDirPath("");
    setTreeCollapsed(false);
    setSelectedFilePath(null);
    setFileContent(null);
    setFileLoading(false);
    setFileError(null);
    return () => {
      abortAllRequests();
    };
  }, [targetKey, abortAllRequests]);

  const loadDirectory = useCallback(
    async (dirPath: string, opts?: { force?: boolean }) => {
      if (!nodeId || !cwd) return;
      const scopeSnapshot = targetScopeRef.current;
      if (!opts?.force && dirPath in dirEntriesRef.current) return;

      treeAbortsRef.current.get(dirPath)?.abort();
      const ac = new AbortController();
      treeAbortsRef.current.set(dirPath, ac);

      setDirLoading((prev) => ({ ...prev, [dirPath]: true }));
      setDirErrors((prev) => {
        if (!(dirPath in prev)) return prev;
        const next = { ...prev };
        delete next[dirPath];
        return next;
      });

      try {
        const res = await fetchRepoTree(hubUrl, nodeId, cwd, dirPath || undefined, {
          signal: ac.signal,
        });
        if (ac.signal.aborted || targetScopeRef.current !== scopeSnapshot) return;
        const sorted = sortRepoEntries(res.entries ?? []);
        setDirEntries((prev) => ({ ...prev, [dirPath]: sorted }));
        setDirTruncated((prev) => ({ ...prev, [dirPath]: Boolean(res.truncated) }));
      } catch (err) {
        if (isAbortError(err) || ac.signal.aborted || targetScopeRef.current !== scopeSnapshot) {
          return;
        }
        setDirErrors((prev) => ({
          ...prev,
          [dirPath]: err instanceof Error ? err.message : "读取目录失败",
        }));
      } finally {
        if (treeAbortsRef.current.get(dirPath) === ac) {
          treeAbortsRef.current.delete(dirPath);
        }
        if (targetScopeRef.current === scopeSnapshot) {
          setDirLoading((prev) => ({ ...prev, [dirPath]: false }));
        }
      }
    },
    [hubUrl, nodeId, cwd],
  );

  const openFilePreview = useCallback(
    async (rawPath: string, opts?: { force?: boolean; expandAncestors?: boolean }) => {
      if (!nodeId || !cwd) return;
      const relPath = normalizeRepoRelPath(rawPath);
      if (!relPath) return;

      const scopeSnapshot = targetScopeRef.current;
      const ancestors = getAncestorDirPaths(relPath);
      const parentDir = ancestors[ancestors.length - 1] ?? "";
      setActiveDirPath(parentDir);

      if (opts?.expandAncestors) {
        const toExpand: Record<string, boolean> = {};
        for (const anc of ancestors) {
          if (anc) toExpand[anc] = true;
        }
        if (Object.keys(toExpand).length > 0) {
          setExpandedDirs((prev) => ({ ...prev, ...toExpand }));
        }
        for (const anc of ancestors) {
          if (!(anc in dirEntriesRef.current)) {
            void loadDirectory(anc);
          }
        }
      }

      if (
        !opts?.force &&
        selectedFilePathRef.current === relPath &&
        (fileLoadingRef.current || fileContentRef.current?.path === relPath)
      ) {
        return;
      }

      fileAbortRef.current?.abort();
      const ac = new AbortController();
      fileAbortRef.current = ac;
      const seq = ++fileReqSeqRef.current;

      setSelectedFilePath(relPath);
      setFileLoading(true);
      setFileError(null);
      if (fileContentRef.current?.path !== relPath) {
        setFileContent(null);
      }

      try {
        const res = await fetchRepoFile(hubUrl, nodeId, cwd, relPath, { signal: ac.signal });
        if (ac.signal.aborted || seq !== fileReqSeqRef.current || targetScopeRef.current !== scopeSnapshot) {
          return;
        }
        setFileContent(res);
      } catch (err) {
        if (
          isAbortError(err) ||
          ac.signal.aborted ||
          seq !== fileReqSeqRef.current ||
          targetScopeRef.current !== scopeSnapshot
        ) {
          return;
        }
        setFileContent(null);
        setFileError(err instanceof Error ? err.message : "读取文件内容失败");
      } finally {
        if (seq === fileReqSeqRef.current && targetScopeRef.current === scopeSnapshot) {
          setFileLoading(false);
        }
      }
    },
    [hubUrl, nodeId, cwd, loadDirectory],
  );

  // Lazy-load root directory when Files tab becomes active
  useEffect(() => {
    if (!active || !nodeId || !cwd) return;
    if (!("" in dirEntriesRef.current)) {
      void loadDirectory("");
    }
  }, [active, nodeId, cwd, loadDirectory]);

  // Consume requested file path (from initialFilePath or Markdown click)
  useEffect(() => {
    if (!active || !requestedFilePath || !nodeId || !cwd) return;
    const normalized = normalizeRepoRelPath(requestedFilePath);
    onConsumedRequestedFilePath();
    if (!normalized) return;
    setTreeCollapsed(false);
    void openFilePreview(normalized, { expandAncestors: true });
  }, [active, requestedFilePath, nodeId, cwd, onConsumedRequestedFilePath, openFilePreview]);

  const handleToggleDir = useCallback(
    (dirPath: string) => {
      setActiveDirPath(dirPath);
      const isExpanded = Boolean(expandedDirsRef.current[dirPath]);
      setExpandedDirs((prev) => ({ ...prev, [dirPath]: !isExpanded }));
      if (!isExpanded && !(dirPath in dirEntriesRef.current)) {
        void loadDirectory(dirPath);
      }
    },
    [loadDirectory],
  );

  const handleRefreshTree = useCallback(() => {
    if (!nodeId || !cwd) return;
    void loadDirectory("", { force: true });
    for (const [dirPath, isOpen] of Object.entries(expandedDirsRef.current)) {
      if (isOpen) {
        void loadDirectory(dirPath, { force: true });
      }
    }
    if (selectedFilePathRef.current) {
      void openFilePreview(selectedFilePathRef.current, { force: true });
    }
  }, [nodeId, cwd, loadDirectory, openFilePreview]);

  const handleBreadcrumbClick = useCallback(
    (dirPath: string) => {
      setTreeCollapsed(false);
      setActiveDirPath(dirPath);
      if (!dirPath) {
        setSelectedFilePath(null);
        setFileContent(null);
        setFileError(null);
        if (!("" in dirEntriesRef.current)) {
          void loadDirectory("");
        }
        return;
      }
      const parts = dirPath.split("/").filter(Boolean);
      const toExpand: Record<string, boolean> = {};
      for (let i = 0; i < parts.length; i++) {
        const p = parts.slice(0, i + 1).join("/");
        toExpand[p] = true;
        if (!(p in dirEntriesRef.current)) {
          void loadDirectory(p);
        }
      }
      setExpandedDirs((prev) => ({ ...prev, ...toExpand }));
    },
    [loadDirectory],
  );

  const handleCopyRelPath = useCallback(async () => {
    if (!selectedFilePath) return;
    const ok = await copyTextToClipboard(selectedFilePath);
    if (ok) {
      setCopiedPath(true);
      toast.success("已复制相对路径");
      window.setTimeout(() => setCopiedPath(false), 1600);
    } else {
      toast.error("复制路径失败");
    }
  }, [selectedFilePath]);

  const codeLines = useMemo(() => {
    if (!fileContent || fileContent.binary) return [];
    if (fileContent.content.length === 0) return [];
    return fileContent.content.replace(/\r\n/g, "\n").split("\n");
  }, [fileContent]);

  if (!nodeId || !cwd) {
    return (
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          padding: 24,
          textAlign: "center",
          gap: 10,
          color: "var(--text-muted)",
        }}
      >
        <div
          style={{
            width: 40,
            height: 40,
            borderRadius: "var(--radius-md)",
            background: "var(--bg-subtle)",
            border: "1px solid var(--border-hairline)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            color: "var(--text-secondary)",
          }}
        >
          <FolderOpen size={18} />
        </div>
        <div style={{ fontSize: 13, fontWeight: 600, color: "var(--text-primary)" }}>
          当前视图未关联代码仓库
        </div>
        <div style={{ fontSize: 12.5, lineHeight: 1.65, maxWidth: 320 }}>
          打开绑定了项目 Worktree 的会话，或在左侧 <strong>Projects 项目</strong> 中选择仓库后，即可只读浏览目录树与代码文件。
        </div>
      </div>
    );
  }

  const repoLabel = getPathBasename(cwd);
  const breadcrumbTarget = selectedFilePath ?? activeDirPath;
  const breadcrumbParts = breadcrumbTarget ? breadcrumbTarget.split("/").filter(Boolean) : [];
  const rootEntries = dirEntries[""] ?? [];
  const rootLoading = Boolean(dirLoading[""]);
  const rootError = dirErrors[""] ?? null;

  const renderDirectoryNodes = (dirPath: string, depth: number) => {
    const entries = dirEntries[dirPath] ?? [];
    const loading = Boolean(dirLoading[dirPath]);
    const err = dirErrors[dirPath];
    const truncated = Boolean(dirTruncated[dirPath]);

    if (loading && entries.length === 0) {
      return (
        <div
          style={{
            padding: `4px 10px 4px ${12 + depth * 14}px`,
            fontSize: 11.5,
            color: "var(--text-faint)",
            display: "inline-flex",
            alignItems: "center",
            gap: 5,
          }}
        >
          <Loader2 size={11} className="animate-spin" />
          <span>加载中...</span>
        </div>
      );
    }

    if (err) {
      return (
        <div
          style={{
            padding: `4px 10px 4px ${12 + depth * 14}px`,
            fontSize: 11.5,
            color: "var(--status-danger)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 6,
          }}
        >
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {err}
          </span>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            onClick={() => void loadDirectory(dirPath, { force: true })}
          >
            重试
          </button>
        </div>
      );
    }

    if (entries.length === 0) {
      return (
        <div
          style={{
            padding: `4px 10px 4px ${12 + depth * 14}px`,
            fontSize: 11.5,
            color: "var(--text-faint)",
            fontStyle: "italic",
          }}
        >
          （空目录）
        </div>
      );
    }

    return (
      <>
        {entries.map((entry) => {
          const entryPath = entry.path || (dirPath ? `${dirPath}/${entry.name}` : entry.name);
          const isDir = entry.kind === "dir";
          const isExpanded = isDir && Boolean(expandedDirs[entryPath]);
          const isSelected = !isDir && selectedFilePath === entryPath;
          const isEntryLoading = isDir && Boolean(dirLoading[entryPath]);

          return (
            <div key={entryPath}>
              <button
                type="button"
                onClick={() => {
                  if (isDir) {
                    handleToggleDir(entryPath);
                  } else {
                    void openFilePreview(entryPath);
                  }
                }}
                title={entryPath}
                style={{
                  width: "100%",
                  border: "none",
                  background: isSelected ? "var(--accent-soft)" : "transparent",
                  color: isSelected ? "var(--accent-primary)" : "var(--text-primary)",
                  fontWeight: isSelected ? 600 : 400,
                  padding: `4px 10px 4px ${8 + depth * 14}px`,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 6,
                  fontSize: 12,
                  cursor: "pointer",
                  textAlign: "left",
                  borderRadius: 0,
                }}
              >
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                    minWidth: 0,
                    flex: 1,
                  }}
                >
                  {isDir ? (
                    isEntryLoading ? (
                      <Loader2 size={12} className="animate-spin" style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                    ) : isExpanded ? (
                      <ChevronDown size={12} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                    ) : (
                      <ChevronRight size={12} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                    )
                  ) : (
                    <span style={{ width: 12, flexShrink: 0 }} />
                  )}
                  {isDir ? (
                    isExpanded ? (
                      <FolderOpen size={13} style={{ flexShrink: 0, color: "var(--accent-primary)" }} />
                    ) : (
                      <Folder size={13} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                    )
                  ) : (
                    <FileCode2
                      size={13}
                      style={{
                        flexShrink: 0,
                        color: isSelected ? "var(--accent-primary)" : "var(--text-muted)",
                      }}
                    />
                  )}
                  <span
                    className="mono"
                    style={{
                      fontSize: 11.5,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {entry.name}
                  </span>
                </span>
                {!isDir && typeof entry.size === "number" && (
                  <span
                    className="mono"
                    style={{
                      fontSize: 10.5,
                      color: "var(--text-faint)",
                      flexShrink: 0,
                    }}
                  >
                    {formatByteSize(entry.size)}
                  </span>
                )}
              </button>
              {isDir && isExpanded && renderDirectoryNodes(entryPath, depth + 1)}
            </div>
          );
        })}
        {truncated && (
          <div
            style={{
              padding: `4px 10px 6px ${12 + depth * 14}px`,
              fontSize: 11,
              color: "var(--status-warn)",
            }}
          >
            目录项过多，仅展示前 {entries.length} 项
          </div>
        )}
      </>
    );
  };

  const showPreviewPane = maximized || Boolean(selectedFilePath);
  const showTreePane = maximized || !selectedFilePath || !treeCollapsed;

  return (
    <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
      {/* Breadcrumb & Toolbar */}
      <div
        style={{
          padding: "7px 10px",
          borderBottom: "1px solid var(--border-hairline)",
          background: "var(--bg-sidebar)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          flexShrink: 0,
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 2,
            minWidth: 0,
            flex: 1,
            overflowX: "auto",
            scrollbarWidth: "none",
            fontSize: 11.5,
          }}
        >
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs mono"
            style={{
              height: 22,
              padding: "0 5px",
              fontSize: 11.5,
              color: breadcrumbParts.length === 0 ? "var(--accent-primary)" : "var(--text-secondary)",
              fontWeight: breadcrumbParts.length === 0 ? 600 : 500,
              flexShrink: 0,
            }}
            title={cwd}
            onClick={() => handleBreadcrumbClick("")}
          >
            {repoLabel}
          </button>
          {breadcrumbParts.map((part, idx) => {
            const segPath = breadcrumbParts.slice(0, idx + 1).join("/");
            const isLast = idx === breadcrumbParts.length - 1;
            const isFileLeaf = isLast && selectedFilePath === segPath;
            return (
              <span
                key={segPath}
                style={{ display: "inline-flex", alignItems: "center", gap: 2, flexShrink: 0 }}
              >
                <span style={{ color: "var(--text-faint)" }}>/</span>
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs mono"
                  style={{
                    height: 22,
                    padding: "0 5px",
                    fontSize: 11.5,
                    color: isLast ? "var(--accent-primary)" : "var(--text-secondary)",
                    fontWeight: isLast ? 600 : 500,
                  }}
                  onClick={() => {
                    if (isFileLeaf) return;
                    handleBreadcrumbClick(segPath);
                  }}
                >
                  {part}
                </button>
              </span>
            );
          })}
        </div>

        <div style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
          {!maximized && selectedFilePath && (
            <button
              type="button"
              className={`ui-btn ui-btn-xs ${!treeCollapsed ? "ui-btn-primary" : ""}`}
              onClick={() => setTreeCollapsed((v) => !v)}
              title={treeCollapsed ? "展开目录树" : "折叠目录树以专注阅读代码"}
            >
              <ListTree size={12} />
              <span>{treeCollapsed ? "目录" : "收起树"}</span>
            </button>
          )}
          <button
            type="button"
            className="ui-btn ui-btn-xs"
            onClick={handleRefreshTree}
            title="刷新目录树与当前文件"
          >
            <RefreshCw size={12} className={rootLoading || fileLoading ? "animate-spin" : ""} />
          </button>
        </div>
      </div>

      {/* Main Split: Side-by-side when maximized, vertical stack when compact */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          flexDirection: maximized ? "row" : "column",
          overflow: "hidden",
        }}
      >
        {/* Directory Tree Pane */}
        {showTreePane && (
          <div
            style={{
              ...(maximized
                ? {
                    width: 264,
                    minWidth: 200,
                    maxWidth: "38%",
                    borderRight: "1px solid var(--border-hairline)",
                    height: "100%",
                  }
                : selectedFilePath
                  ? {
                      height: "36%",
                      minHeight: 130,
                      maxHeight: 260,
                      borderBottom: "1px solid var(--border-hairline)",
                      flexShrink: 0,
                    }
                  : {
                      flex: 1,
                      minHeight: 0,
                    }),
              overflowY: "auto",
              background: "var(--bg-surface)",
              padding: "4px 0",
            }}
          >
            {rootLoading && rootEntries.length === 0 ? (
              <div style={{ padding: 12, display: "flex", flexDirection: "column", gap: 8 }}>
                <div className="nous-skeleton" style={{ height: 18, width: "62%" }} />
                <div className="nous-skeleton" style={{ height: 18, width: "78%" }} />
                <div className="nous-skeleton" style={{ height: 18, width: "54%" }} />
                <div className="nous-skeleton" style={{ height: 18, width: "70%" }} />
              </div>
            ) : rootError && rootEntries.length === 0 ? (
              <div
                style={{
                  margin: 12,
                  padding: 10,
                  borderRadius: "var(--radius-sm)",
                  background: "var(--status-danger-bg)",
                  color: "var(--status-danger)",
                  fontSize: 12,
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                }}
              >
                <span>{rootError}</span>
                <button
                  type="button"
                  className="ui-btn ui-btn-xs"
                  style={{ alignSelf: "flex-start" }}
                  onClick={() => void loadDirectory("", { force: true })}
                >
                  重新加载
                </button>
              </div>
            ) : (
              renderDirectoryNodes("", 0)
            )}
          </div>
        )}

        {/* Read-only Code Preview Pane */}
        {showPreviewPane && (
          <div
            style={{
              flex: 1,
              minWidth: 0,
              minHeight: 0,
              display: "flex",
              flexDirection: "column",
              background: "var(--bg-surface)",
            }}
          >
            {!selectedFilePath ? (
              <div
                style={{
                  flex: 1,
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 8,
                  color: "var(--text-muted)",
                  fontSize: 12.5,
                  padding: 20,
                }}
              >
                <FileCode2 size={20} style={{ opacity: 0.65 }} />
                <span>点击左侧文件查看只读源码预览</span>
              </div>
            ) : (
              <>
                {/* File Header */}
                <div
                  style={{
                    padding: "6px 10px",
                    borderBottom: "1px solid var(--border-hairline)",
                    background: "var(--bg-subtle)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    flexShrink: 0,
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      minWidth: 0,
                      flex: 1,
                    }}
                  >
                    <FileCode2 size={13} style={{ flexShrink: 0, color: "var(--accent-primary)" }} />
                    <span
                      className="mono"
                      title={selectedFilePath}
                      style={{
                        fontSize: 11.5,
                        fontWeight: 600,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {selectedFilePath}
                    </span>
                    {fileContent && (
                      <span className="ui-badge mono" style={{ fontSize: 10.5, flexShrink: 0 }}>
                        {formatByteSize(fileContent.size)}
                      </span>
                    )}
                    {fileContent && !fileContent.binary && (
                      <span className="ui-badge mono" style={{ fontSize: 10.5, flexShrink: 0 }}>
                        {codeLines.length} 行
                      </span>
                    )}
                  </div>

                  <div style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      onClick={() => void handleCopyRelPath()}
                      title="复制相对路径"
                    >
                      {copiedPath ? <Check size={12} /> : <Copy size={12} />}
                      <span>{copiedPath ? "已复制" : "复制路径"}</span>
                    </button>
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      onClick={() => {
                        setSelectedFilePath(null);
                        setFileContent(null);
                        setFileError(null);
                        setTreeCollapsed(false);
                      }}
                      title="关闭预览"
                      aria-label="关闭预览"
                    >
                      <X size={12} />
                    </button>
                  </div>
                </div>

                {/* Truncated File Banner */}
                {fileContent?.truncated && !fileContent.binary && (
                  <div
                    style={{
                      padding: "6px 10px",
                      borderBottom: "1px solid var(--border-hairline)",
                      background: "var(--status-warn-bg)",
                      color: "var(--status-warn)",
                      fontSize: 11.5,
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      flexShrink: 0,
                    }}
                  >
                    <AlertTriangle size={12} style={{ flexShrink: 0 }} />
                    <span>
                      文件内容较大，仅展示前段只读预览（已截断，完整大小 {formatByteSize(fileContent.size)}）
                    </span>
                  </div>
                )}

                {/* Preview Body */}
                <div
                  style={{
                    flex: 1,
                    minHeight: 0,
                    overflow: "auto",
                    background: "var(--bg-code)",
                  }}
                >
                  {fileLoading && !fileContent ? (
                    <div style={{ padding: 14, display: "flex", flexDirection: "column", gap: 8 }}>
                      <div className="nous-skeleton" style={{ height: 14, width: "70%" }} />
                      <div className="nous-skeleton" style={{ height: 14, width: "92%" }} />
                      <div className="nous-skeleton" style={{ height: 14, width: "80%" }} />
                      <div className="nous-skeleton" style={{ height: 14, width: "60%" }} />
                    </div>
                  ) : fileError ? (
                    <div
                      style={{
                        margin: 14,
                        padding: 12,
                        borderRadius: "var(--radius-sm)",
                        background: "var(--status-danger-bg)",
                        color: "var(--status-danger)",
                        fontSize: 12,
                        display: "flex",
                        flexDirection: "column",
                        gap: 8,
                      }}
                    >
                      <span>{fileError}</span>
                      <button
                        type="button"
                        className="ui-btn ui-btn-xs"
                        style={{ alignSelf: "flex-start" }}
                        onClick={() => void openFilePreview(selectedFilePath, { force: true })}
                      >
                        重试读取
                      </button>
                    </div>
                  ) : fileContent?.binary ? (
                    <div
                      style={{
                        padding: 28,
                        display: "flex",
                        flexDirection: "column",
                        alignItems: "center",
                        justifyContent: "center",
                        textAlign: "center",
                        gap: 8,
                        color: "var(--text-muted)",
                      }}
                    >
                      <FileCode2 size={22} style={{ opacity: 0.7 }} />
                      <div style={{ fontSize: 13, fontWeight: 600, color: "var(--text-primary)" }}>
                        二进制文件不支持文本预览
                      </div>
                      <div className="mono" style={{ fontSize: 11.5 }}>
                        {fileContent.path} · {formatByteSize(fileContent.size)}
                      </div>
                    </div>
                  ) : fileContent && codeLines.length === 0 ? (
                    <div
                      style={{
                        padding: 20,
                        fontSize: 12,
                        color: "var(--text-faint)",
                        fontStyle: "italic",
                      }}
                    >
                      （空文件）
                    </div>
                  ) : fileContent ? (
                    <table
                      className="mono"
                      style={{
                        width: "100%",
                        borderCollapse: "collapse",
                        fontSize: 12,
                        lineHeight: 1.55,
                        tabSize: 2,
                      }}
                    >
                      <tbody>
                        {codeLines.map((line, idx) => (
                          <tr key={idx}>
                            <td
                              style={{
                                width: 1,
                                minWidth: 38,
                                padding: "0 10px 0 8px",
                                textAlign: "right",
                                verticalAlign: "top",
                                color: "var(--text-faint)",
                                borderRight: "1px solid var(--border-hairline)",
                                background: "var(--bg-subtle)",
                                userSelect: "none",
                                WebkitUserSelect: "none",
                                fontSize: 11,
                              }}
                            >
                              {idx + 1}
                            </td>
                            <td
                              style={{
                                padding: "0 12px",
                                whiteSpace: "pre",
                                color: "var(--text-primary)",
                                verticalAlign: "top",
                              }}
                            >
                              {line || " "}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : null}
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// =========================================================================
// Self-contained Redesigned PTY Terminal Pane (PR-C-4)
// =========================================================================

interface InspectorTerminalPaneProps {
  hubUrl: string;
  nodes: NodeSummary[];
  initialNodeId?: string;
  defaultCwd?: string;
}

function InspectorTerminalPane({
  hubUrl,
  nodes,
  initialNodeId,
  defaultCwd,
}: InspectorTerminalPaneProps) {
  const requestedNodeId = initialNodeId || "";
  const [nodeId, setNodeId] = useState(requestedNodeId || nodes[0]?.id || "");
  const [terminals, setTerminals] = useState<PtyTerminalSummary[]>([]);
  const [activeName, setActiveName] = useState("");
  const [available, setAvailable] = useState<boolean | null>(null);
  const [backend, setBackend] = useState<"herdr" | "builtin" | null>(null);
  const [herdrAvailable, setHerdrAvailable] = useState<boolean | null>(null);
  const [defaultNodeCwd, setDefaultNodeCwd] = useState("");
  const [newName, setNewName] = useState("dev-shell");
  const [newCwd, setNewCwd] = useState(defaultCwd || "");
  const [newCmd, setNewCmd] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [spawning, setSpawning] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);
  const [reconnectNonce, setReconnectNonce] = useState(0);

  const termContainerRef = useRef<HTMLDivElement | null>(null);
  const xtermRef = useRef<XTermTerminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const cwdDirtyRef = useRef(Boolean(defaultCwd));
  const cmdDirtyRef = useRef(false);
  const nameDirtyRef = useRef(false);
  const prevDefaultCwdRef = useRef(defaultCwd);
  const listReqSeqRef = useRef(0);

  const selectedNode = nodes.find((n) => n.id === nodeId) ?? null;
  const isAttached = Boolean(activeName);

  // Reactively adopt initialNodeId when caller switches target node
  useEffect(() => {
    if (requestedNodeId) {
      setNodeId(requestedNodeId);
    }
  }, [requestedNodeId]);

  useEffect(() => {
    if (!nodeId && nodes[0]) {
      setNodeId(nodes[0].id);
    }
  }, [nodes, nodeId]);

  // Sync defaultCwd when session/worktree changes
  useEffect(() => {
    if (defaultCwd !== prevDefaultCwdRef.current) {
      prevDefaultCwdRef.current = defaultCwd;
      if (defaultCwd) {
        setNewCwd(defaultCwd);
        cwdDirtyRef.current = true;
      } else {
        cwdDirtyRef.current = false;
        setNewCwd(defaultNodeCwd || "");
      }
    }
  }, [defaultCwd, defaultNodeCwd]);

  // Reset per-node transient state when nodeId changes
  useEffect(() => {
    setActiveName("");
    setTerminals([]);
    setAvailable(null);
    setBackend(null);
    setHerdrAvailable(null);
    setNotice(null);
    setWsConnected(false);
  }, [nodeId]);

  useEffect(() => {
    if (!cmdDirtyRef.current) {
      setNewCmd(defaultShellForPlatform(selectedNode?.platform));
    }
  }, [nodeId, selectedNode?.platform]);

  const refreshList = useCallback(async () => {
    if (!nodeId) return;
    const seq = ++listReqSeqRef.current;
    setNotice(null);
    try {
      const res = await hubFetch<PtyListResponse>(
        hubUrl,
        `/api/v1/nodes/${encodeURIComponent(nodeId)}/pty`,
      );
      if (seq !== listReqSeqRef.current) return;
      setAvailable(Boolean(res.available));
      setBackend(res.backend ?? null);
      setHerdrAvailable(typeof res.herdrAvailable === "boolean" ? res.herdrAvailable : null);
      if (res.defaultCwd) {
        setDefaultNodeCwd(res.defaultCwd);
        if (!cwdDirtyRef.current && !defaultCwd) {
          setNewCwd(res.defaultCwd);
        }
      }
      if (Array.isArray(res.defaultShell) && res.defaultShell.length > 0 && !cmdDirtyRef.current) {
        setNewCmd(res.defaultShell.join(" "));
      }
      setTerminals(res.terminals ?? []);
    } catch (err) {
      if (seq !== listReqSeqRef.current) return;
      setAvailable(false);
      setNotice(err instanceof Error ? err.message : String(err));
    }
  }, [hubUrl, nodeId, defaultCwd]);

  useEffect(() => {
    void refreshList();
  }, [refreshList]);

  // Effect 1: Mount xterm ONLY when a PTY session is active (eliminates 70% black void when idle)
  useEffect(() => {
    if (!isAttached) return;
    const el = termContainerRef.current;
    if (!el) return;

    const term = new XTermTerminal({
      cursorBlink: true,
      fontFamily:
        '"Cascadia Mono", "JetBrains Mono", "SF Mono", Menlo, Consolas, "Microsoft YaHei UI", "PingFang SC", ui-monospace, monospace',
      fontSize: 12,
      lineHeight: 1.35,
      scrollback: 5000,
      theme: {
        background: "#0b0d10",
        foreground: "#e4e4e7",
        cursor: "#60a5fa",
        selectionBackground: "rgba(96, 165, 250, 0.3)",
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);

    const safeFit = () => {
      if (el.clientWidth > 0 && el.clientHeight > 0) {
        try {
          fit.fit();
        } catch {
          // ignore layout race
        }
      }
    };
    safeFit();
    const rafId = window.requestAnimationFrame(safeFit);

    // Use U+2060 word joiners around '+' so Ctrl+C never breaks across lines
    term.writeln(
      "\x1b[90mNous 交互式终端 · 已接入实时 PTY，可直接键盘输入（支持 Ctrl\u2060+\u2060C / Tab / 窗口自适应）\x1b[0m",
    );

    const dataDisposable = term.onData((data) => {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "input", data }));
      }
    });

    const resizeDisposable = term.onResize(({ cols, rows }) => {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "resize", cols, rows }));
      }
    });

    xtermRef.current = term;
    fitRef.current = fit;

    const ro = new ResizeObserver(() => {
      safeFit();
    });
    ro.observe(el);

    return () => {
      window.cancelAnimationFrame(rafId);
      dataDisposable.dispose();
      resizeDisposable.dispose();
      ro.disconnect();
      term.dispose();
      xtermRef.current = null;
      fitRef.current = null;
    };
  }, [isAttached]);

  const refreshListRef = useRef(refreshList);
  refreshListRef.current = refreshList;
  const cwdForWsRef = useRef("");
  cwdForWsRef.current = newCwd.trim() || defaultCwd || "";

  // Effect 2: Bidirectional interactive WebSocket PTY stream (/ws/pty/:nodeId/:name)
  useEffect(() => {
    if (wsRef.current) {
      wsRef.current.close();
      wsRef.current = null;
    }
    setWsConnected(false);
    if (!activeName || !nodeId || available === false) return;

    const term = xtermRef.current;
    const cols = term?.cols || 80;
    const rows = term?.rows || 24;
    const wsToken = isCrossOriginHub(hubUrl) ? getHubApiToken() : null;
    const qs = new URLSearchParams({
      cols: String(cols),
      rows: String(rows),
      autoStart: "1",
    });
    const cwdToSend = cwdForWsRef.current;
    if (cwdToSend) {
      qs.set("cwd", cwdToSend);
    }

    const wsUrl = toWsUrl(
      hubUrl,
      `/ws/pty/${encodeURIComponent(nodeId)}/${encodeURIComponent(activeName)}?${qs.toString()}`,
      wsToken,
    );
    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    let pingTimer: number | null = null;
    let closedByCleanup = false;

    ws.onmessage = (evt) => {
      let msg: {
        type?: string;
        data?: string;
        history?: string;
        backend?: "herdr" | "builtin";
        exitCode?: number | null;
        message?: string;
      };
      try {
        msg = JSON.parse(String(evt.data));
      } catch {
        return;
      }

      if (msg.type === "ready") {
        setWsConnected(true);
        setNotice(null);
        if (msg.backend) setBackend(msg.backend);
        if (xtermRef.current) {
          xtermRef.current.reset();
          if (msg.history) {
            xtermRef.current.write(msg.history);
          }
          try {
            fitRef.current?.fit();
            ws.send(
              JSON.stringify({
                type: "resize",
                cols: xtermRef.current.cols,
                rows: xtermRef.current.rows,
              }),
            );
          } catch {
            // ignore fit race
          }
          xtermRef.current.focus();
        }
      } else if (msg.type === "output" && typeof msg.data === "string") {
        xtermRef.current?.write(msg.data);
      } else if (msg.type === "exit") {
        setWsConnected(false);
        xtermRef.current?.writeln(
          `\r\n\x1b[90m[终端进程已退出 · exitCode=${msg.exitCode ?? 0}]\x1b[0m`,
        );
        void refreshListRef.current();
      } else if (msg.type === "error") {
        setNotice(msg.message ?? "终端通道异常");
        xtermRef.current?.writeln(`\r\n\x1b[31m[错误] ${msg.message ?? "终端连接失败"}\x1b[0m`);
      }
    };

    ws.onopen = () => {
      pingTimer = window.setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "ping" }));
        }
      }, 25_000);
    };

    ws.onerror = () => {
      if (!closedByCleanup) {
        setWsConnected(false);
      }
    };

    ws.onclose = () => {
      if (pingTimer !== null) {
        window.clearInterval(pingTimer);
        pingTimer = null;
      }
      if (!closedByCleanup) {
        setWsConnected(false);
      }
    };

    return () => {
      closedByCleanup = true;
      if (pingTimer !== null) window.clearInterval(pingTimer);
      if (wsRef.current === ws) {
        wsRef.current = null;
      }
      ws.close();
    };
  }, [hubUrl, nodeId, activeName, available, reconnectNonce]);

  async function handleSpawn() {
    if (!nodeId || available === false || spawning) return;
    let targetName = newName.trim() || "dev-shell";
    if (!nameDirtyRef.current && terminals.some((t) => t.name === targetName)) {
      let idx = 2;
      while (terminals.some((t) => t.name === `${targetName}-${idx}`)) {
        idx += 1;
      }
      targetName = `${targetName}-${idx}`;
    }

    setSpawning(true);
    setNotice(null);
    try {
      const cmdParts = newCmd
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      const effectiveCwd = newCwd.trim() || defaultCwd || "";
      const term = xtermRef.current;
      await hubFetch(hubUrl, `/api/v1/nodes/${encodeURIComponent(nodeId)}/pty/run`, {
        method: "POST",
        body: JSON.stringify({
          name: targetName,
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
          ...(cmdParts.length > 0 ? { command: cmdParts } : {}),
          ...(term ? { cols: term.cols, rows: term.rows } : {}),
        }),
      });
      await refreshList();
      setActiveName(targetName);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setSpawning(false);
    }
  }

  async function handleKill(name: string) {
    if (!nodeId || !name) return;
    try {
      await hubFetch(
        hubUrl,
        `/api/v1/nodes/${encodeURIComponent(nodeId)}/pty/${encodeURIComponent(name)}`,
        { method: "DELETE" },
      );
      if (activeName === name) {
        setActiveName("");
        setWsConnected(false);
      }
      await refreshList();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    }
  }

  const nodeOffline = selectedNode ? selectedNode.status !== "online" : false;
  const canSpawn = Boolean(nodeId && available === true && !nodeOffline && !spawning);
  const displayCwd = newCwd.trim() || defaultCwd || defaultNodeCwd || "";

  const statusBadge = nodeOffline ? (
    <span className="ui-badge ui-badge-danger">节点离线</span>
  ) : available === null ? (
    <span className="ui-badge">检测中...</span>
  ) : available === false ? (
    <span className="ui-badge ui-badge-warn">终端不可用</span>
  ) : backend === "herdr" ? (
    <span className="ui-badge ui-badge-ok" title="使用 herdr-core (hc) 持久终端">
      hc 就绪
    </span>
  ) : (
    <span
      className="ui-badge ui-badge-ok"
      title={
        herdrAvailable === false
          ? "节点未安装 hc，已自动启用内置交互式 PTY 引擎"
          : "内置交互式 PTY 就绪"
      }
    >
      内置 PTY 就绪
    </span>
  );

  // Idle / Launch Card State (no black xterm void, no permanent 130px form)
  if (!isAttached) {
    return (
      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          padding: 18,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <div
          style={{
            width: "100%",
            maxWidth: 390,
            border: "1px solid var(--border-hairline)",
            borderRadius: "var(--radius-lg)",
            background: "var(--bg-sidebar)",
            padding: 18,
            display: "flex",
            flexDirection: "column",
            gap: 14,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
              <div
                style={{
                  width: 30,
                  height: 30,
                  borderRadius: "var(--radius-sm)",
                  background: "var(--accent-soft)",
                  color: "var(--accent-primary)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                }}
              >
                <Terminal size={15} />
              </div>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 13.5, fontWeight: 600, color: "var(--text-primary)" }}>
                  交互式终端
                </div>
                <div style={{ fontSize: 11.5, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {selectedNode ? formatNodeDisplay(selectedNode) : nodeId || "未选择节点"}
                </div>
              </div>
            </div>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
              {statusBadge}
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                onClick={() => void refreshList()}
                title="重新探测节点终端状态"
              >
                <RefreshCw size={12} />
              </button>
            </div>
          </div>

          {/* Worktree / CWD Preview */}
          <div
            style={{
              padding: "8px 10px",
              borderRadius: "var(--radius-sm)",
              background: "var(--bg-surface)",
              border: "1px solid var(--border-hairline)",
              display: "flex",
              flexDirection: "column",
              gap: 3,
            }}
          >
            <span style={{ fontSize: 11, color: "var(--text-muted)" }}>目标工作目录</span>
            <span
              className="mono"
              title={displayCwd || "节点默认主目录"}
              style={{
                fontSize: 11.5,
                color: displayCwd ? "var(--text-primary)" : "var(--text-faint)",
                wordBreak: "break-all",
                lineHeight: 1.45,
              }}
            >
              {displayCwd || "节点默认主目录"}
            </span>
          </div>

          {available === false && (
            <div
              style={{
                padding: "8px 10px",
                borderRadius: "var(--radius-sm)",
                background: "var(--status-warn-bg)",
                color: "var(--status-warn)",
                fontSize: 12,
                lineHeight: 1.55,
              }}
            >
              当前节点暂不可用交互终端。请确认目标节点在线且已安装 <code className="mono">hc</code>（或 Unix{" "}
              <code className="mono">python3</code> / Windows <code className="mono">pwsh</code>）。
              {notice ? `（详情：${notice}）` : ""}
            </div>
          )}

          {notice && available !== false && (
            <div
              style={{
                padding: "7px 10px",
                borderRadius: "var(--radius-sm)",
                background: "var(--status-warn-bg)",
                color: "var(--status-warn)",
                fontSize: 11.5,
              }}
            >
              {notice}
            </div>
          )}

          {/* Primary One-Click CTA */}
          <button
            type="button"
            className="ui-btn ui-btn-primary"
            style={{ width: "100%", height: 34, fontWeight: 600 }}
            onClick={() => void handleSpawn()}
            disabled={!canSpawn}
          >
            {spawning ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />}
            <span>
              {spawning
                ? "正在启动终端..."
                : displayCwd
                  ? "一键在当前 Worktree 启动终端"
                  : "一键启动终端"}
            </span>
          </button>

          {/* Quick-attach buttons for already running PTYs on this node */}
          {terminals.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <div style={{ fontSize: 11.5, color: "var(--text-muted)", fontWeight: 500 }}>
                已有运行中终端 ({terminals.length}) · 点击快速接入
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {terminals.map((t) => (
                  <div
                    key={t.name}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      borderRadius: "var(--radius-sm)",
                      border: "1px solid var(--border-hairline)",
                      background: "var(--bg-surface)",
                      overflow: "hidden",
                    }}
                  >
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs mono"
                      style={{ borderRadius: 0, padding: "0 8px", color: "var(--text-primary)" }}
                      onClick={() => setActiveName(t.name)}
                      title={t.cwd ? `接入 ${t.name} (${t.cwd})` : `接入 ${t.name}`}
                    >
                      <span className="status-dot online" />
                      <span>{t.name}</span>
                    </button>
                    <button
                      type="button"
                      className="ui-btn ui-btn-danger-ghost ui-btn-xs"
                      style={{
                        borderRadius: 0,
                        borderLeft: "1px solid var(--border-hairline)",
                        padding: "0 6px",
                      }}
                      aria-label={`停止 ${t.name}`}
                      title={`停止 ${t.name}`}
                      onClick={() => void handleKill(t.name)}
                    >
                      <Square size={10} />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Collapsible Advanced Parameters Disclosure */}
          <div style={{ borderTop: "1px solid var(--border-hairline)", paddingTop: 10 }}>
            <button
              type="button"
              onClick={() => setAdvancedOpen((v) => !v)}
              style={{
                width: "100%",
                border: "none",
                background: "transparent",
                padding: "2px 0",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                fontSize: 12,
                color: "var(--text-secondary)",
                cursor: "pointer",
              }}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                <SlidersHorizontal size={12} />
                <span>高级参数</span>
              </span>
              {advancedOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            </button>

            {advancedOpen && (
              <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
                <label style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 11.5, color: "var(--text-muted)" }}>
                  <span>执行节点</span>
                  <select
                    className="ui-select"
                    style={{ fontSize: 12, padding: "5px 28px 5px 8px" }}
                    value={nodeId}
                    onChange={(e) => {
                      cwdDirtyRef.current = false;
                      cmdDirtyRef.current = false;
                      setNodeId(e.target.value);
                    }}
                  >
                    {nodes.map((n) => (
                      <option key={n.id} value={n.id}>
                        {formatNodeDisplay(n)}
                      </option>
                    ))}
                  </select>
                </label>

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
                  <label style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 11.5, color: "var(--text-muted)" }}>
                    <span>终端名</span>
                    <input
                      className="ui-input mono"
                      style={{ fontSize: 12, padding: "5px 8px" }}
                      placeholder="dev-shell"
                      value={newName}
                      onChange={(e) => {
                        nameDirtyRef.current = true;
                        setNewName(e.target.value);
                      }}
                    />
                  </label>
                  <label style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 11.5, color: "var(--text-muted)" }}>
                    <span>Shell 命令</span>
                    <input
                      className="ui-input mono"
                      style={{ fontSize: 12, padding: "5px 8px" }}
                      placeholder={defaultShellForPlatform(selectedNode?.platform)}
                      value={newCmd}
                      onChange={(e) => {
                        cmdDirtyRef.current = true;
                        setNewCmd(e.target.value);
                      }}
                    />
                  </label>
                </div>

                <label style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 11.5, color: "var(--text-muted)" }}>
                  <span>自定义工作目录</span>
                  <input
                    className="ui-input mono"
                    style={{ fontSize: 12, padding: "5px 8px" }}
                    placeholder={defaultNodeCwd || "留空使用节点默认主目录"}
                    value={newCwd}
                    onChange={(e) => {
                      cwdDirtyRef.current = true;
                      setNewCwd(e.target.value);
                    }}
                  />
                </label>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  // Active Attached Terminal State (full-height xterm, compact top bar, NO bottom text-send bar)
  return (
    <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", overflow: "hidden" }}>
      <div
        style={{
          padding: "6px 10px",
          borderBottom: "1px solid var(--border-hairline)",
          background: "var(--bg-sidebar)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          flexWrap: "wrap",
          flexShrink: 0,
        }}
      >
        <div style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1 }}>
          {terminals.length > 1 ? (
            <select
              className="ui-select mono"
              style={{
                width: "auto",
                minWidth: 108,
                maxWidth: 168,
                minHeight: 24,
                height: 24,
                padding: "2px 24px 2px 7px",
                fontSize: 11.5,
              }}
              value={activeName}
              onChange={(e) => setActiveName(e.target.value)}
            >
              {!terminals.some((t) => t.name === activeName) && (
                <option value={activeName}>{activeName}</option>
              )}
              {terminals.map((t) => (
                <option key={t.name} value={t.name}>
                  {t.name}
                </option>
              ))}
            </select>
          ) : (
            <span
              className="mono"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                fontSize: 12,
                fontWeight: 600,
                color: "var(--text-primary)",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              <Terminal size={12} style={{ color: "var(--accent-primary)", flexShrink: 0 }} />
              <span>{activeName}</span>
            </span>
          )}

          <span
            className={`ui-badge ${wsConnected ? "ui-badge-ok" : "ui-badge-warn"}`}
            title={wsConnected ? "WebSocket 双向交互已连接，可直接点击终端画布输入" : "未连接实时流"}
          >
            {wsConnected ? <Wifi size={10} /> : <WifiOff size={10} />}
            <span>{wsConnected ? "实时交互" : "未连接"}</span>
          </span>
          {backend && (
            <span className="ui-badge mono" style={{ fontSize: 10.5 }}>
              {backend === "herdr" ? "hc" : "PTY"}
            </span>
          )}
        </div>

        <div style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            onClick={() => setReconnectNonce((n) => n + 1)}
            title="重新连接终端流"
          >
            <RotateCw size={12} />
            <span>重连</span>
          </button>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            onClick={() => {
              setActiveName("");
              setWsConnected(false);
              void refreshList();
            }}
            title="新建或切换终端（不停止当前后台终端）"
          >
            <Plus size={12} />
            <span>新建</span>
          </button>
          <button
            type="button"
            className="ui-btn ui-btn-danger-ghost ui-btn-xs"
            onClick={() => void handleKill(activeName)}
            title={`停止并关闭终端 ${activeName}`}
          >
            <Square size={11} />
            <span>停止</span>
          </button>
        </div>
      </div>

      {notice && (
        <div
          style={{
            padding: "5px 10px",
            borderBottom: "1px solid var(--border-hairline)",
            background: "var(--status-warn-bg)",
            color: "var(--status-warn)",
            fontSize: 11.5,
            flexShrink: 0,
          }}
        >
          {notice}
        </div>
      )}

      <div
        ref={termContainerRef}
        className="xterm-container"
        style={{
          flex: 1,
          minHeight: 0,
          borderRadius: 0,
          padding: "8px 10px",
        }}
        onClick={() => xtermRef.current?.focus()}
      />
    </div>
  );
}

// =========================================================================
// Dual-Mode Collaboration Topology & Token FinOps Panel (v0.7.2b §3)
// =========================================================================

const TRACE_METRIC_ORDER: readonly TokenMetricMode[] = ["gross", "uncached", "weighted"];
const TRACE_REFRESH_THROTTLE_MS = 1800;

function formatTraceAnomalyDisplay(anomaly: TaskTraceAnomaly): {
  label: string;
  badgeClass: string;
  title: string;
} {
  switch (anomaly.code) {
    case "L2_APPROVAL_WAIT": {
      const waitMs = anomaly.waitMs ?? 0;
      return {
        label: `L2 审批等待 ${formatDurationHuman(waitMs)}`,
        badgeClass: "ui-badge-warn",
        title: `会话 ${anomaly.sessionId} 存在累计 ${formatDurationHuman(waitMs)} 的 L2 人工审批等待`,
      };
    }
    case "HIGH_ROLLOVER": {
      const count = anomaly.rolloverCount ?? 0;
      return {
        label: count > 0 ? `滚新 ${count} 次` : "高频滚新",
        badgeClass: "ui-badge-warn",
        title: `同一逻辑泳道发生 ${count} 次上下文滚新`,
      };
    }
    case "LONG_TOOL_RUN": {
      const dur = anomaly.durationMs ? ` · ${formatDurationHuman(anomaly.durationMs)}` : "";
      const cat = anomaly.toolCategory ? ` (${anomaly.toolCategory})` : "";
      return {
        label: `长工具运行${cat}${dur}`,
        badgeClass: "ui-badge-warn",
        title: anomaly.message || `工具执行耗时较长${dur}`,
      };
    }
    case "SESSION_ERROR":
    default: {
      return {
        label: "会话异常",
        badgeClass: "ui-badge-danger",
        title: anomaly.message || `会话 ${anomaly.sessionId} 出现执行异常`,
      };
    }
  }
}

function formatTraceSessionPillTitle(sess: TaskTraceSession): string {
  const cleaned = sanitizeSessionTitle(sess.title ?? "", 18);
  if (cleaned) return cleaned;
  if (sess.stageTag?.trim()) return sess.stageTag.trim();
  return sess.sessionId.slice(0, 10);
}

function InspectorChildSessionStream({
  sessionId,
  turns,
  loading,
  theme,
  onOpenFile,
}: {
  sessionId: string | null;
  turns: ConversationTurn[];
  loading: boolean;
  theme: "light" | "dark";
  onOpenFile: (filePath: string) => void;
}) {
  if (loading && turns.length === 0) {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <div className="nous-skeleton" style={{ height: 32, width: "80%" }} />
        <div className="nous-skeleton" style={{ height: 22, width: "60%" }} />
        <div className="nous-skeleton" style={{ height: 60, width: "100%" }} />
      </div>
    );
  }
  if (turns.length === 0) {
    return (
      <div style={{ fontSize: 12.5, color: "var(--text-muted)", padding: "8px 0" }}>
        该会话尚无持久化事件记录。
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      {turns.map((t) => {
        const parsedUser = t.userEvent ? parseChannelMessage(t.userEvent.text) : null;
        const cleanedAssistantMarkdown = t.assistantFinal
          ? extractQuickReplyOptions(t.assistantFinal.finalText).cleanedMarkdown
          : "";
        return (
          <div
            key={`${sessionId ?? "none"}:${t.turnIndex}`}
            style={{ display: "flex", flexDirection: "column", gap: 8 }}
          >
            {parsedUser && (
              <div
                style={{
                  padding: "8px 11px",
                  borderRadius: 9,
                  background: "var(--bg-subtle)",
                  fontSize: 12.5,
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-word",
                }}
              >
                {parsedUser.body}
              </div>
            )}
            {t.thinkingText && (
              <ChildThinkingCompact text={t.thinkingText} durationMs={t.thinkingDurationMs} />
            )}
            <ChildTurnToolsCompact tools={t.tools} />
            {t.assistantFinal && cleanedAssistantMarkdown && (
              <MarkdownRenderer
                content={cleanedAssistantMarkdown}
                eventId={`child_${t.assistantFinal.eventId}`}
                theme={theme}
                onFileClick={onOpenFile}
              />
            )}
            {t.error && (
              <div
                style={{
                  padding: "7px 10px",
                  borderRadius: 8,
                  background: "var(--status-danger-bg)",
                  color: "var(--status-danger)",
                  fontSize: 12,
                }}
              >
                <strong>{t.error.code}：</strong>
                {t.error.message}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

interface InspectorCollaborationPanelProps {
  trace: TaskTraceResponse;
  maximized: boolean;
  theme: "light" | "dark";
  activeSessionId: string | null;
  metric: TokenMetricMode;
  onChangeMetric: (m: TokenMetricMode) => void;
  selectedBot: TaskTraceBot | null;
  selectedBotIndex: number;
  selectedSession: TaskTraceSession | null;
  onSelectBot: (botId: string) => void;
  onSelectSession: (sessionId: string) => void;
  onOpenSessionInMain: (sessionId: string) => void;
  onRefreshTrace: () => void;
  traceRefreshing: boolean;
  childTurns: ConversationTurn[];
  childLoading: boolean;
  onRefreshChildEvents: () => void;
  onOpenFile: (filePath: string) => void;
}

function InspectorCollaborationPanel({
  trace,
  maximized,
  theme,
  activeSessionId,
  metric,
  onChangeMetric,
  selectedBot,
  selectedBotIndex,
  selectedSession,
  onSelectBot,
  onSelectSession,
  onOpenSessionInMain,
  onRefreshTrace,
  traceRefreshing,
  childTurns,
  childLoading,
  onRefreshChildEvents,
  onOpenFile,
}: InspectorCollaborationPanelProps) {
  const [copiedRoot, setCopiedRoot] = useState(false);

  const selectedBotColor = getBotVizColor(selectedBotIndex >= 0 ? selectedBotIndex : 0);
  const botSessionsNewestFirst = useMemo(
    () => (selectedBot ? [...selectedBot.sessions].reverse() : []),
    [selectedBot],
  );

  const botAnomalies = useMemo(() => {
    if (!selectedBot) return trace.anomalies;
    const matched = trace.anomalies.filter((a) => a.botId === selectedBot.botId);
    return matched.length > 0 ? matched : [];
  }, [trace.anomalies, selectedBot]);

  const sankeyFlowTotal = useMemo(
    () => computeTokenSankeyFlowTotal(trace, metric),
    [trace, metric],
  );

  const activeTokens = selectedSession?.tokens ?? selectedBot?.tokens ?? trace.summary.tokens;
  const activeCacheHitPct = computeCacheHitPercent(activeTokens.grossInput, activeTokens.cachedInput);
  const botCacheHitPct = selectedBot
    ? computeCacheHitPercent(selectedBot.tokens.grossInput, selectedBot.tokens.cachedInput)
    : activeCacheHitPct;
  const selectedSessionMeta = selectedSession
    ? getSessionStatusMeta(selectedSession.status)
    : selectedBot
      ? getSessionStatusMeta(selectedBot.status)
      : null;

  const isViewingSelectedInMain = Boolean(
    selectedSession && activeSessionId && selectedSession.sessionId === activeSessionId,
  );
  const rolloverBadgeText = formatRolloverBadge(trace.summary.rolloverCount);

  const handleCopyRootId = async () => {
    const ok = await copyTextToClipboard(trace.rootSessionId);
    if (ok) {
      setCopiedRoot(true);
      toast.success("已复制根会话 ID");
      window.setTimeout(() => setCopiedRoot(false), 1500);
    }
  };

  // Shared sticky header strip: rootSessionId pill + 3-metric switcher + refresh
  const headerStrip = (
    <div
      style={{
        padding: "8px 12px",
        borderBottom: "1px solid var(--border-hairline)",
        background: "var(--bg-sidebar)",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
        flexWrap: "wrap",
        flexShrink: 0,
      }}
    >
      <div style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0, flexWrap: "wrap" }}>
        <button
          type="button"
          className="ui-badge mono"
          onClick={() => void handleCopyRootId()}
          title={`任务树根会话：${trace.rootSessionId}（点击复制）`}
          style={{
            cursor: "pointer",
            display: "inline-flex",
            alignItems: "center",
            gap: 4,
            border: "1px solid var(--border-hairline)",
          }}
        >
          <span>root:{trace.rootSessionId.slice(0, 10)}</span>
          {copiedRoot ? <Check size={10} color="var(--status-ok)" /> : <Copy size={10} />}
        </button>
        <span className="ui-badge mono" title="参与协作的 Bot 数 · 物理 Session 总数">
          {trace.summary.botCount}·{trace.summary.sessionCount}
        </span>
        {rolloverBadgeText && (
          <span className="ui-badge mono" title={`整棵任务树累计滚新 ${trace.summary.rolloverCount} 次`}>
            {rolloverBadgeText}
          </span>
        )}
      </div>

      <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
        <div
          className="nous-segmented"
          role="group"
          aria-label="Token 统计口径"
          style={{ display: "inline-flex", gap: 2 }}
        >
          {TRACE_METRIC_ORDER.map((mode) => (
            <button
              key={mode}
              type="button"
              className="nous-segmented-item"
              data-active={metric === mode ? "true" : "false"}
              style={{ fontSize: 11, padding: "2px 7px" }}
              onClick={() => onChangeMetric(mode)}
            >
              {TOKEN_METRIC_LABELS[mode]}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="ui-btn ui-btn-xs"
          onClick={() => {
            onRefreshTrace();
            onRefreshChildEvents();
          }}
          title="刷新任务拓扑与会话流"
        >
          <RefreshCw size={12} className={traceRefreshing || childLoading ? "animate-spin" : ""} />
        </button>
      </div>
    </div>
  );

  const openInMainButton = selectedSession ? (
    <button
      type="button"
      className="ui-btn ui-btn-xs"
      disabled={isViewingSelectedInMain}
      onClick={() => onOpenSessionInMain(selectedSession.sessionId)}
      title={
        isViewingSelectedInMain
          ? "当前已在中间主对话区查看该会话"
          : "在中间主对话区打开该会话（右侧保留完整任务树拓扑）"
      }
      style={{ flexShrink: 0 }}
    >
      <span>{isViewingSelectedInMain ? "当前查看中" : "↗ 在中间打开"}</span>
    </button>
  ) : null;

  const anomalyBadgesRow = botAnomalies.length > 0 && (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
      {botAnomalies.map((anomaly, idx) => {
        const display = formatTraceAnomalyDisplay(anomaly);
        return (
          <span
            key={`${anomaly.code}:${anomaly.sessionId}:${idx}`}
            className={`ui-badge ${display.badgeClass}`}
            title={display.title}
            style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11 }}
          >
            {anomaly.code === "L2_APPROVAL_WAIT" ? (
              <ShieldAlert size={10} />
            ) : anomaly.code === "HIGH_ROLLOVER" ? (
              <Zap size={10} />
            ) : (
              <AlertTriangle size={10} />
            )}
            <span>{display.label}</span>
          </span>
        );
      })}
    </div>
  );

  // =========================================================================
  // Maximized Mode (Full-Screen 2x2 Linked Layout)
  // =========================================================================
  if (maximized) {
    const durLlm = selectedSession?.llmMs ?? selectedBot?.llmMs ?? 0;
    const durTool = selectedSession?.toolMs ?? selectedBot?.toolMs ?? 0;
    const durApproval = selectedSession?.approvalWaitMs ?? selectedBot?.approvalWaitMs ?? 0;

    return (
      <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", overflow: "hidden" }}>
        {headerStrip}

        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            padding: 14,
            display: "flex",
            flexDirection: "column",
            gap: 14,
          }}
        >
          {/* Upper 2-Column Split: Left Expanded Topology + Right 3-Layer Token Sankey */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 420px), 1fr))",
              gap: 14,
              alignItems: "start",
            }}
          >
            <section
              style={{
                border: "1px solid var(--border-hairline)",
                borderRadius: "var(--radius-md)",
                background: "var(--bg-sidebar)",
                padding: 12,
                display: "flex",
                flexDirection: "column",
                gap: 8,
                minWidth: 0,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <span style={{ fontSize: 12.5, fontWeight: 600, color: "var(--text-primary)" }}>
                  跨机协作拓扑
                </span>
                <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                  委派 {trace.summary.delegationCount} 轮 · {trace.summary.stepCount} 步
                </span>
              </div>
              <TaskCollaborationGraph
                trace={trace}
                activeSessionId={activeSessionId}
                selectedBotId={selectedBot?.botId ?? null}
                metric={metric}
                mode="expanded"
                onSelectBot={onSelectBot}
              />
            </section>

            <section
              style={{
                border: "1px solid var(--border-hairline)",
                borderRadius: "var(--radius-md)",
                background: "var(--bg-sidebar)",
                padding: 12,
                display: "flex",
                flexDirection: "column",
                gap: 8,
                minWidth: 0,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <span style={{ fontSize: 12.5, fontWeight: 600, color: "var(--text-primary)" }}>
                  Token 成本流向 · {TOKEN_METRIC_LABELS[metric]}
                  <span style={{ fontSize: 11, fontWeight: 400, color: "var(--text-muted)", marginLeft: 5 }}>
                    (含模型输出)
                  </span>
                </span>
                <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                  总计 {formatTokenCompact(sankeyFlowTotal)}
                </span>
              </div>
              <TokenFinOpsSankey
                trace={trace}
                metric={metric}
                mode="expanded"
                selectedBotId={selectedBot?.botId ?? null}
                onSelectBot={onSelectBot}
              />
            </section>
          </div>

          {/* Lower 2-Column Split: Left Bot Sessions + 4-Quadrant Breakdown + Anomalies | Right Full Stream */}
          {selectedBot && (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 420px), 1fr))",
                gap: 14,
                alignItems: "start",
                flex: 1,
                minHeight: 360,
              }}
            >
              {/* Lower Left: Sessions list + 4-Quadrant Token & Duration Breakdown + Anomalies */}
              <div
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: "var(--radius-md)",
                  background: "var(--bg-surface)",
                  padding: 12,
                  display: "flex",
                  flexDirection: "column",
                  gap: 12,
                  minWidth: 0,
                }}
              >
                {/* Selected Bot Header */}
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                    <span
                      style={{
                        width: 10,
                        height: 10,
                        borderRadius: 999,
                        background: selectedBotColor,
                        flexShrink: 0,
                      }}
                    />
                    <span style={{ fontSize: 13.5, fontWeight: 650, color: "var(--text-primary)" }}>
                      {selectedBot.name}
                    </span>
                    <span className="ui-badge mono" style={{ fontSize: 10.5 }}>
                      {selectedBot.nodeName || selectedBot.nodeId}
                    </span>
                    {selectedBot.rolloverCount > 0 && (
                      <span className="ui-badge mono" style={{ fontSize: 10.5 }}>
                        {formatRolloverBadge(selectedBot.rolloverCount)}
                      </span>
                    )}
                  </div>
                  {openInMainButton}
                </div>

                {anomalyBadgesRow}

                {/* Selected Bot Generation / Session List */}
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <div style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-muted)" }}>
                    历代会话 / 子任务 ({botSessionsNewestFirst.length})
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 5, maxHeight: 220, overflowY: "auto" }}>
                    {botSessionsNewestFirst.map((s) => {
                      const isSel = selectedSession?.sessionId === s.sessionId;
                      const isMain = activeSessionId === s.sessionId;
                      const meta = getSessionStatusMeta(s.status);
                      const metricVal = getTokenMetricValue(s.tokens, metric);
                      return (
                        <button
                          key={s.sessionId}
                          type="button"
                          onClick={() => onSelectSession(s.sessionId)}
                          style={{
                            width: "100%",
                            textAlign: "left",
                            padding: "7px 9px",
                            borderRadius: "var(--radius-sm)",
                            border: isSel
                              ? `1px solid ${selectedBotColor}`
                              : "1px solid var(--border-hairline)",
                            background: isSel
                              ? `color-mix(in srgb, ${selectedBotColor} 11%, var(--bg-surface))`
                              : "var(--bg-subtle)",
                            cursor: "pointer",
                            display: "flex",
                            flexDirection: "column",
                            gap: 3,
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                            <span style={{ display: "inline-flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                              <span className={`status-dot ${meta.dotClass}`} style={{ flexShrink: 0 }} />
                              <span className="mono" style={{ fontSize: 11, fontWeight: 650, color: "var(--text-primary)", flexShrink: 0 }}>
                                Gen#{s.generationIndex}
                              </span>
                              <span
                                style={{
                                  fontSize: 12,
                                  color: "var(--text-primary)",
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                {formatTraceSessionPillTitle(s)}
                              </span>
                              {isMain && (
                                <span className="ui-badge ui-badge-accent" style={{ fontSize: 10, padding: "0 4px" }}>
                                  当前
                                </span>
                              )}
                            </span>
                            <span className="mono" style={{ fontSize: 11, fontWeight: 600, color: "var(--text-secondary)", flexShrink: 0 }}>
                              {formatTokenCompact(metricVal)}
                            </span>
                          </div>
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, fontSize: 11, color: "var(--text-muted)" }}>
                            <span>
                              {meta.shortLabel} · {s.turnCount} 轮 · {s.stepCount} 步
                            </span>
                            <span className="mono">{s.sessionId.slice(0, 12)}</span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* 4-Quadrant Token Breakdown Table */}
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <div style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-muted)" }}>
                    Token 四象限明细{selectedSession ? `（Gen#${selectedSession.generationIndex}）` : ""}
                  </div>
                  <table
                    style={{
                      width: "100%",
                      borderCollapse: "collapse",
                      fontSize: 12,
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    <thead>
                      <tr style={{ borderBottom: "1px solid var(--border-hairline)", color: "var(--text-muted)", fontSize: 11 }}>
                        <th style={{ textAlign: "left", padding: "4px 6px", fontWeight: 500 }}>指标</th>
                        <th style={{ textAlign: "right", padding: "4px 6px", fontWeight: 500 }}>当前会话</th>
                        {selectedBot.sessions.length > 1 && (
                          <th style={{ textAlign: "right", padding: "4px 6px", fontWeight: 500 }}>Bot 累计</th>
                        )}
                      </tr>
                    </thead>
                    <tbody className="mono">
                      <tr style={{ borderBottom: "1px solid var(--border-hairline)" }}>
                        <td style={{ padding: "5px 6px", fontFamily: "var(--font-sans)", color: "var(--text-secondary)" }}>毛输入</td>
                        <td style={{ textAlign: "right", padding: "5px 6px" }}>{formatTokenCompact(activeTokens.grossInput)}</td>
                        {selectedBot.sessions.length > 1 && (
                          <td style={{ textAlign: "right", padding: "5px 6px", color: "var(--text-muted)" }}>{formatTokenCompact(selectedBot.tokens.grossInput)}</td>
                        )}
                      </tr>
                      <tr style={{ borderBottom: "1px solid var(--border-hairline)" }}>
                        <td style={{ padding: "5px 6px", fontFamily: "var(--font-sans)", color: "var(--text-secondary)" }}>缓存读 · 命中率</td>
                        <td style={{ textAlign: "right", padding: "5px 6px" }}>
                          {formatTokenCompact(activeTokens.cachedInput)} ({activeCacheHitPct}%)
                        </td>
                        {selectedBot.sessions.length > 1 && (
                          <td style={{ textAlign: "right", padding: "5px 6px", color: "var(--text-muted)" }}>
                            {formatTokenCompact(selectedBot.tokens.cachedInput)} ({botCacheHitPct}%)
                          </td>
                        )}
                      </tr>
                      <tr style={{ borderBottom: "1px solid var(--border-hairline)" }}>
                        <td style={{ padding: "5px 6px", fontFamily: "var(--font-sans)", color: "var(--text-secondary)" }}>净新增</td>
                        <td style={{ textAlign: "right", padding: "5px 6px", fontWeight: 600 }}>{formatTokenCompact(activeTokens.uncachedInput)}</td>
                        {selectedBot.sessions.length > 1 && (
                          <td style={{ textAlign: "right", padding: "5px 6px", color: "var(--text-muted)" }}>{formatTokenCompact(selectedBot.tokens.uncachedInput)}</td>
                        )}
                      </tr>
                      <tr style={{ borderBottom: "1px solid var(--border-hairline)" }}>
                        <td style={{ padding: "5px 6px", fontFamily: "var(--font-sans)", color: "var(--text-secondary)" }}>输出</td>
                        <td style={{ textAlign: "right", padding: "5px 6px" }}>{formatTokenCompact(activeTokens.output)}</td>
                        {selectedBot.sessions.length > 1 && (
                          <td style={{ textAlign: "right", padding: "5px 6px", color: "var(--text-muted)" }}>{formatTokenCompact(selectedBot.tokens.output)}</td>
                        )}
                      </tr>
                      <tr>
                        <td style={{ padding: "5px 6px", fontFamily: "var(--font-sans)", color: "var(--text-secondary)" }}>等效成本</td>
                        <td style={{ textAlign: "right", padding: "5px 6px", fontWeight: 600 }}>{formatTokenCompact(activeTokens.weightedCostUnits)}</td>
                        {selectedBot.sessions.length > 1 && (
                          <td style={{ textAlign: "right", padding: "5px 6px", color: "var(--text-muted)" }}>{formatTokenCompact(selectedBot.tokens.weightedCostUnits)}</td>
                        )}
                      </tr>
                    </tbody>
                  </table>

                  {/* Duration Breakdown: LLM / Tool / L2 Approval */}
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
                      gap: 6,
                      paddingTop: 4,
                    }}
                  >
                    <div
                      style={{
                        padding: "6px 8px",
                        borderRadius: "var(--radius-sm)",
                        background: "var(--bg-subtle)",
                        border: "1px solid var(--border-hairline)",
                      }}
                    >
                      <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>LLM 耗时</div>
                      <div className="mono" style={{ fontSize: 12, fontWeight: 600, marginTop: 2 }}>
                        {formatDurationHuman(durLlm)}
                      </div>
                    </div>
                    <div
                      style={{
                        padding: "6px 8px",
                        borderRadius: "var(--radius-sm)",
                        background: "var(--bg-subtle)",
                        border: "1px solid var(--border-hairline)",
                      }}
                    >
                      <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>工具耗时</div>
                      <div className="mono" style={{ fontSize: 12, fontWeight: 600, marginTop: 2 }}>
                        {formatDurationHuman(durTool)}
                      </div>
                    </div>
                    <div
                      style={{
                        padding: "6px 8px",
                        borderRadius: "var(--radius-sm)",
                        background: durApproval >= 1000 ? "var(--status-warn-bg)" : "var(--bg-subtle)",
                        border: "1px solid var(--border-hairline)",
                      }}
                    >
                      <div style={{ fontSize: 10.5, color: durApproval >= 1000 ? "var(--status-warn)" : "var(--text-muted)" }}>
                        L2 审批
                      </div>
                      <div
                        className="mono"
                        style={{
                          fontSize: 12,
                          fontWeight: 600,
                          marginTop: 2,
                          color: durApproval >= 1000 ? "var(--status-warn)" : "var(--text-primary)",
                        }}
                      >
                        {formatDurationHuman(durApproval)}
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {/* Lower Right: Full Conversation & Tool Execution Stream */}
              <div
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: "var(--radius-md)",
                  background: "var(--bg-surface)",
                  display: "flex",
                  flexDirection: "column",
                  minWidth: 0,
                  minHeight: 360,
                  maxHeight: "62vh",
                  overflow: "hidden",
                }}
              >
                <div
                  style={{
                    padding: "8px 12px",
                    borderBottom: "1px solid var(--border-hairline)",
                    background: "var(--bg-sidebar)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    flexShrink: 0,
                  }}
                >
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                    {selectedSessionMeta && (
                      <span className={`ui-badge ${selectedSessionMeta.badgeClass}`}>
                        <span className={`status-dot ${selectedSessionMeta.dotClass}`} />
                        <span>{selectedSessionMeta.shortLabel}</span>
                      </span>
                    )}
                    <span
                      style={{
                        fontSize: 12.5,
                        fontWeight: 600,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {selectedSession
                        ? `Gen#${selectedSession.generationIndex} · ${formatTraceSessionPillTitle(selectedSession)}`
                        : selectedBot.name}
                    </span>
                    {selectedSession && (
                      <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)", flexShrink: 0 }}>
                        {selectedSession.sessionId.slice(0, 12)}
                      </span>
                    )}
                  </div>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                    <button
                      type="button"
                      className="ui-btn ui-btn-xs"
                      onClick={onRefreshChildEvents}
                      title="刷新当前会话事件流"
                    >
                      <RefreshCw size={12} className={childLoading ? "animate-spin" : ""} />
                    </button>
                    {openInMainButton}
                  </div>
                </div>
                <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: 14 }}>
                  <InspectorChildSessionStream
                    sessionId={selectedSession?.sessionId ?? null}
                    turns={childTurns}
                    loading={childLoading}
                    theme={theme}
                    onOpenFile={onOpenFile}
                  />
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  // =========================================================================
  // Narrow Mode (~400px Right Drawer Split View)
  // =========================================================================
  return (
    <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", overflow: "hidden" }}>
      {headerStrip}

      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          display: "flex",
          flexDirection: "column",
        }}
      >
        {/* Upper: Compact Cross-Host Topology + Stacked FinOps Bar & Bot Chips */}
        <div
          style={{
            padding: "10px 12px 12px",
            borderBottom: "1px solid var(--border-hairline)",
            background: "var(--bg-sidebar)",
            display: "flex",
            flexDirection: "column",
            gap: 10,
            flexShrink: 0,
          }}
        >
          <TaskCollaborationGraph
            trace={trace}
            activeSessionId={activeSessionId}
            selectedBotId={selectedBot?.botId ?? null}
            metric={metric}
            mode="compact"
            onSelectBot={onSelectBot}
          />
          <TokenFinOpsSankey
            trace={trace}
            metric={metric}
            mode="compact"
            selectedBotId={selectedBot?.botId ?? null}
            onSelectBot={onSelectBot}
          />
        </div>

        {/* Lower: Selected Bot Drill-Down + Generation Pills + 3-Card Summary + Full Stream */}
        {selectedBot && (
          <div style={{ padding: 12, display: "flex", flexDirection: "column", gap: 10 }}>
            {/* Selected Bot Header + 「↗ 在中间打开」 */}
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <div style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                <span
                  style={{
                    width: 9,
                    height: 9,
                    borderRadius: 999,
                    background: selectedBotColor,
                    flexShrink: 0,
                  }}
                />
                <span
                  style={{
                    fontSize: 13,
                    fontWeight: 650,
                    color: "var(--text-primary)",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {selectedBot.name}
                </span>
                {selectedSessionMeta && (
                  <span className={`ui-badge ${selectedSessionMeta.badgeClass}`}>
                    <span className={`status-dot ${selectedSessionMeta.dotClass}`} />
                    <span>{selectedSessionMeta.shortLabel}</span>
                  </span>
                )}
              </div>
              {openInMainButton}
            </div>

            {/* Generation / Subtask Switcher Pills */}
            {botSessionsNewestFirst.length > 0 && (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }} role="tablist" aria-label="会话代际切换">
                {botSessionsNewestFirst.map((s) => {
                  const isSel = selectedSession?.sessionId === s.sessionId;
                  const isMain = activeSessionId === s.sessionId;
                  const sMeta = getSessionStatusMeta(s.status);
                  return (
                    <button
                      key={s.sessionId}
                      type="button"
                      role="tab"
                      aria-selected={isSel}
                      onClick={() => onSelectSession(s.sessionId)}
                      title={`${s.sessionId} · ${s.turnCount} 轮 · ${s.stepCount} 步`}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 5,
                        padding: "3px 8px",
                        borderRadius: 999,
                        border: isSel
                          ? `1px solid ${selectedBotColor}`
                          : "1px solid var(--border-hairline)",
                        background: isSel
                          ? `color-mix(in srgb, ${selectedBotColor} 14%, var(--bg-surface))`
                          : "var(--bg-subtle)",
                        color: "var(--text-primary)",
                        fontSize: 11.5,
                        fontWeight: isSel ? 600 : 500,
                        cursor: "pointer",
                        maxWidth: "100%",
                      }}
                    >
                      <span className={`status-dot ${sMeta.dotClass}`} style={{ width: 6, height: 6, flexShrink: 0 }} />
                      <span className="mono" style={{ flexShrink: 0 }}>Gen#{s.generationIndex}</span>
                      <span style={{ opacity: 0.7 }}>·</span>
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 120 }}>
                        {formatTraceSessionPillTitle(s)}
                      </span>
                      {isMain && (
                        <span className="ui-badge ui-badge-accent" style={{ fontSize: 9.5, padding: "0 4px" }}>
                          当前
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}

            {/* 3-Card Compact Token Summary: 毛输入 / 净新增+缓存率 / 输出+步数 */}
            <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 6 }}>
              <div
                style={{
                  padding: "7px 8px",
                  borderRadius: "var(--radius-sm)",
                  background: "var(--bg-subtle)",
                  border: "1px solid var(--border-hairline)",
                  minWidth: 0,
                }}
              >
                <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>毛输入</div>
                <div className="mono" style={{ fontSize: 13, fontWeight: 700, marginTop: 2 }}>
                  {formatTokenCompact(activeTokens.grossInput)}
                </div>
                <div className="mono" style={{ fontSize: 10, color: "var(--text-muted)", marginTop: 1 }}>
                  缓存 {formatTokenCompact(activeTokens.cachedInput)}
                </div>
              </div>

              <div
                style={{
                  padding: "7px 8px",
                  borderRadius: "var(--radius-sm)",
                  background: "var(--bg-subtle)",
                  border: "1px solid var(--border-hairline)",
                  minWidth: 0,
                }}
              >
                <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>净新增 · 缓存率</div>
                <div className="mono" style={{ fontSize: 13, fontWeight: 700, marginTop: 2 }}>
                  {formatTokenCompact(activeTokens.uncachedInput)}
                </div>
                <div className="mono" style={{ fontSize: 10, color: "var(--text-muted)", marginTop: 1 }}>
                  命中 {activeCacheHitPct}%
                </div>
              </div>

              <div
                style={{
                  padding: "7px 8px",
                  borderRadius: "var(--radius-sm)",
                  background: "var(--bg-subtle)",
                  border: "1px solid var(--border-hairline)",
                  minWidth: 0,
                }}
              >
                <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>输出 · 步数</div>
                <div className="mono" style={{ fontSize: 13, fontWeight: 700, marginTop: 2 }}>
                  {formatTokenCompact(activeTokens.output)}
                </div>
                <div className="mono" style={{ fontSize: 10, color: "var(--text-muted)", marginTop: 1 }}>
                  {(selectedSession?.stepCount ?? selectedBot.stepCount)} 步 · {(selectedSession?.turnCount ?? 0)} 轮
                </div>
              </div>
            </div>

            {anomalyBadgesRow}

            {/* Selected Session Full Event / Conversation Stream */}
            <div style={{ borderTop: "1px solid var(--border-hairline)", paddingTop: 10 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
                <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-muted)", display: "inline-flex", alignItems: "center", gap: 5 }}>
                  <Clock size={11} />
                  <span>会话执行流</span>
                  {selectedSession && (
                    <span className="mono" style={{ fontWeight: 400 }}>
                      ({selectedSession.sessionId.slice(0, 10)})
                    </span>
                  )}
                </span>
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  onClick={onRefreshChildEvents}
                  title="刷新当前会话事件流"
                >
                  <RefreshCw size={11} className={childLoading ? "animate-spin" : ""} />
                </button>
              </div>
              <InspectorChildSessionStream
                sessionId={selectedSession?.sessionId ?? null}
                turns={childTurns}
                loading={childLoading}
                theme={theme}
                onOpenFile={onOpenFile}
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// =========================================================================
// Main RightInspector Component
// =========================================================================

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
  childSessions,
  activeChildSessionId,
  onSelectChildSession,
  onPromoteChildToMain,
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
  liveStepUsageBySession,
  initialFocusBotId = null,
  onClearInitialFocusBotId,
  lastEventSessionId,
  onOpenFile,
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

  // Pending file to open in the Files tab (from initialFilePath or Markdown click)
  const [pendingOpenFilePath, setPendingOpenFilePath] = useState<string | null>(null);
  const lastConsumedInitialFilePathRef = useRef<string | null>(null);

  useEffect(() => {
    const raw = initialFilePath?.trim() ?? "";
    if (!raw) {
      lastConsumedInitialFilePathRef.current = null;
      return;
    }
    if (raw === lastConsumedInitialFilePathRef.current) return;
    lastConsumedInitialFilePathRef.current = raw;
    const normalized = normalizeRepoRelPath(raw);
    if (normalized) {
      setPendingOpenFilePath(normalized);
      handleSelectTab("files");
    }
    onClearInitialFilePath?.();
  }, [initialFilePath, handleSelectTab, onClearInitialFilePath]);

  const handleOpenFileFromMarkdown = useCallback(
    (filePath: string) => {
      const normalized = normalizeRepoRelPath(filePath);
      if (!normalized) return;
      setPendingOpenFilePath(normalized);
      handleSelectTab("files");
      onOpenFile?.(normalized);
    },
    [handleSelectTab, onOpenFile],
  );

  // Diff tab state
  const hasSessionCheckpointsSupport = Boolean(session && session.worktreePath && !initialWorktreePath);
  const [diffMode, setDiffMode] = useState<InspectorDiffMode>(() => {
    if (initialDiffMode && (hasSessionCheckpointsSupport || initialDiffMode !== "checkpoint")) {
      return initialDiffMode;
    }
    if (initialDiffRange?.toRef && hasSessionCheckpointsSupport) {
      return "checkpoint";
    }
    return "working_tree";
  });
  const [checkpoints, setCheckpoints] = useState<CheckpointItem[]>([]);
  const [fromRef, setFromRef] = useState<string>("HEAD");
  const [toRef, setToRef] = useState<string>("");
  const [rawDiff, setRawDiff] = useState<string>("");
  const [liveDiffMergeBaseOid, setLiveDiffMergeBaseOid] = useState<string | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffRefreshing, setDiffRefreshing] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [rollingBack, setRollingBack] = useState(false);
  const diffReqSeqRef = useRef(0);
  const loadedDiffTargetRef = useRef<string>("");
  const fromRefRef = useRef(fromRef);
  fromRefRef.current = fromRef;
  const toRefRef = useRef(toRef);
  toRefRef.current = toRef;
  const prevInitialDiffRangeRef = useRef(initialDiffRange);

  // Child session delegation aggregation state (PR-C-4)
  const [eventReferencedChildIds, setEventReferencedChildIds] = useState<string[]>([]);
  const [fetchedChildSessionsById, setFetchedChildSessionsById] = useState<
    Record<string, SessionSummary>
  >({});
  const [parentEventsLoading, setParentEventsLoading] = useState(false);
  const parentEventChildIdsCacheRef = useRef<Map<string, string[]>>(new Map());
  const failedChildLookupRef = useRef<Set<string>>(new Set());

  // Active child transcript state
  const [childEvents, setChildEvents] = useState<DurableEventRecord[]>([]);
  const [childLoading, setChildLoading] = useState(false);
  const [childRefreshNonce, setChildRefreshNonce] = useState(0);
  const loadedChildIdRef = useRef<string | null>(null);
  const lastChildRefreshAtRef = useRef<number>(0);
  const lastChildRefreshNonceRef = useRef<number>(0);
  const childThrottleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const childAbortRef = useRef<AbortController | null>(null);

  // Info tab knowledge preview
  const [soulPreview, setSoulPreview] = useState<string>("");
  const [invariantsPreview, setInvariantsPreview] = useState<string>("");

  // Effective target resolution (PR-A-P0-4: cleanly switches back to session worktree when initialWorktreePath clears)
  const effectiveWorktreePath = initialWorktreePath || session?.worktreePath || project?.repoPath || null;
  const effectiveNodeId = initialWorktreePath
    ? (node?.id ?? project?.nodeId ?? session?.nodeId ?? null)
    : session?.worktreePath
      ? (session.nodeId ?? node?.id ?? project?.nodeId ?? null)
      : project?.repoPath
        ? (project.nodeId ?? node?.id ?? session?.nodeId ?? null)
        : (node?.id ?? session?.nodeId ?? project?.nodeId ?? null);
  const effectiveFilesNodeId = effectiveNodeId;
  const effectiveFilesCwd = effectiveWorktreePath;
  const effectiveBaseRef = project?.defaultBranch || "HEAD";

  // Sync diff mode cleanly when caller updates initialDiffMode / initialDiffRange / initialWorktreePath
  useEffect(() => {
    if (!hasSessionCheckpointsSupport) {
      if (initialDiffMode && initialDiffMode !== "checkpoint") {
        setDiffMode(initialDiffMode);
      } else {
        setDiffMode((prev) => (prev === "checkpoint" ? "working_tree" : prev));
      }
      return;
    }
    if (initialDiffMode) {
      setDiffMode(initialDiffMode);
    } else if (initialDiffRange?.toRef) {
      setDiffMode("checkpoint");
    }
  }, [initialDiffMode, initialDiffRange?.toRef, hasSessionCheckpointsSupport]);

  // Clear stale diff, mergeBaseOid, & checkpoints immediately whenever active session or worktree changes
  useEffect(() => {
    loadedDiffTargetRef.current = "";
    setRawDiff("");
    setLiveDiffMergeBaseOid(null);
    setCheckpoints([]);
    setDiffError(null);
    setFromRef("HEAD");
    setToRef("");
  }, [session?.id, effectiveWorktreePath]);

  // Clear cached mergeBaseOid when leaving vs_base mode
  useEffect(() => {
    if (diffMode !== "vs_base") {
      setLiveDiffMergeBaseOid(null);
    }
  }, [diffMode]);

  const loadCheckpointDiff = useCallback(
    async (
      sessionId: string,
      from: string,
      to: string,
      worktreePath?: string | null,
      opts?: { silent?: boolean },
    ) => {
      if (!from || !to) return;
      const silent = Boolean(opts?.silent);
      const seq = ++diffReqSeqRef.current;
      if (silent) {
        setDiffRefreshing(true);
      } else {
        setDiffLoading(true);
      }
      setDiffError(null);
      setLiveDiffMergeBaseOid(null);
      try {
        const wtParam = worktreePath ? `&worktreePath=${encodeURIComponent(worktreePath)}` : "";
        const res = await hubFetch<{ diff: string }>(
          hubUrl,
          `/api/v1/sessions/${encodeURIComponent(sessionId)}/diff?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}${wtParam}`,
        );
        if (seq !== diffReqSeqRef.current) return;
        const nextDiff = res.diff ?? "";
        setRawDiff((prev) => (prev === nextDiff ? prev : nextDiff));
      } catch (err) {
        if (seq !== diffReqSeqRef.current) return;
        if (!silent) {
          setRawDiff("");
        }
        setDiffError(err instanceof Error ? err.message : "读取 Diff 失败");
      } finally {
        if (seq === diffReqSeqRef.current) {
          setDiffLoading(false);
          setDiffRefreshing(false);
        }
      }
    },
    [hubUrl],
  );

  const loadLiveWorktreeDiff = useCallback(
    async (
      targetNodeId: string,
      worktreePath: string,
      mode: "working_tree" | "staged" | "vs_base",
      baseRef?: string,
      opts?: { silent?: boolean },
    ) => {
      const silent = Boolean(opts?.silent);
      const seq = ++diffReqSeqRef.current;
      if (silent) {
        setDiffRefreshing(true);
      } else {
        setDiffLoading(true);
      }
      setDiffError(null);
      try {
        const qs = new URLSearchParams({ worktreePath, mode });
        if (mode === "vs_base" && baseRef) {
          qs.set("base", baseRef);
        }
        const res = await hubFetch<WorktreeLiveDiffResponse>(
          hubUrl,
          `/api/v1/nodes/${encodeURIComponent(targetNodeId)}/worktrees/live-diff?${qs.toString()}`,
        );
        if (seq !== diffReqSeqRef.current) return;
        const nextDiff = res.diff ?? "";
        setRawDiff((prev) => (prev === nextDiff ? prev : nextDiff));
        setLiveDiffMergeBaseOid(mode === "vs_base" ? (res.mergeBaseOid ?? null) : null);
      } catch (err) {
        if (seq !== diffReqSeqRef.current) return;
        if (!silent) {
          setRawDiff("");
          setLiveDiffMergeBaseOid(null);
        }
        setDiffError(err instanceof Error ? err.message : "读取工作区实时 Diff 失败");
      } finally {
        if (seq === diffReqSeqRef.current) {
          setDiffLoading(false);
          setDiffRefreshing(false);
        }
      }
    },
    [hubUrl],
  );

  // Auto-load & silent background refresh ONLY when active session/worktree/mode/turnCount/checkpoint changes
  // (NEVER subscribes to global eventTick so activity on other bots/sessions cannot flicker this Diff drawer)
  useEffect(() => {
    if (activeTab !== "diff") return;
    if (!effectiveWorktreePath || !effectiveNodeId) {
      loadedDiffTargetRef.current = "";
      setRawDiff("");
      setLiveDiffMergeBaseOid(null);
      setCheckpoints([]);
      setDiffError(null);
      return;
    }

    let cancelled = false;
    const effectiveMode: InspectorDiffMode =
      diffMode === "checkpoint" && !hasSessionCheckpointsSupport ? "working_tree" : diffMode;
    const targetKey = `${session?.id ?? ""}|${effectiveNodeId}|${effectiveWorktreePath}|${effectiveMode}`;
    const silent = loadedDiffTargetRef.current === targetKey;
    loadedDiffTargetRef.current = targetKey;

    if (effectiveMode !== "checkpoint") {
      void loadLiveWorktreeDiff(effectiveNodeId, effectiveWorktreePath, effectiveMode, effectiveBaseRef, {
        silent,
      });
      // Still fetch checkpoints in background if we're in a session worktree so Checkpoint tab & count stay accurate
      if (hasSessionCheckpointsSupport && session) {
        void hubFetch<{ checkpoints: CheckpointItem[] }>(
          hubUrl,
          `/api/v1/sessions/${encodeURIComponent(session.id)}/checkpoints`,
        )
          .then((res) => {
            if (!cancelled) {
              setCheckpoints((res.checkpoints ?? []).filter((c) => Boolean(c.refName)));
            }
          })
          .catch(() => undefined);
      }
      return () => {
        cancelled = true;
      };
    }

    if (!session) {
      setDiffMode("working_tree");
      return;
    }

    const initialRangeChanged = prevInitialDiffRangeRef.current !== initialDiffRange;
    prevInitialDiffRangeRef.current = initialDiffRange;

    void hubFetch<{ checkpoints: CheckpointItem[] }>(
      hubUrl,
      `/api/v1/sessions/${encodeURIComponent(session.id)}/checkpoints`,
    )
      .then((res) => {
        if (cancelled) return;
        const list = (res.checkpoints ?? []).filter((c) => Boolean(c.refName));
        setCheckpoints(list);
        const { fromRef: targetFrom, toRef: targetTo } = resolveCheckpointDiffRefs({
          checkpoints: list,
          silent,
          currentFromRef: fromRefRef.current,
          currentToRef: toRefRef.current,
          initialDiffRange,
          initialRangeChanged,
        });
        setFromRef((prev) => (prev === targetFrom ? prev : targetFrom));
        setToRef((prev) => (prev === targetTo ? prev : targetTo));
        if (targetFrom && targetTo && session.worktreePath) {
          void loadCheckpointDiff(session.id, targetFrom, targetTo, session.worktreePath, { silent });
        } else {
          setRawDiff("");
        }
      })
      .catch((err) => {
        if (!cancelled) {
          if (!silent) setRawDiff("");
          setDiffError(err instanceof Error ? err.message : "读取 Checkpoint 列表失败");
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    activeTab,
    diffMode,
    session?.id,
    session?.worktreePath,
    session?.turnCount,
    sessionCheckpointTick,
    effectiveNodeId,
    effectiveWorktreePath,
    effectiveBaseRef,
    hasSessionCheckpointsSupport,
    hubUrl,
    initialDiffRange,
    loadCheckpointDiff,
    loadLiveWorktreeDiff,
  ]);

  // =========================================================================
  // 「委派」Tab Union Aggregation (PR-C-4):
  //   a) passed childSessions
  //   b) allSessions whose parentSessionId is in session + rolloverChainSessionIds
  //   c) childSessionIds referenced in parent session durable events (resolved via allSessions or GET /api/v1/sessions/:id)
  // =========================================================================

  const chainSessionIdList = useMemo(() => {
    if (!session) return [];
    const ids = new Set<string>([session.id]);
    for (const id of rolloverChainSessionIds ?? []) {
      if (id) ids.add(id);
    }
    if (allSessions && allSessions.length > 0) {
      const folded = foldRolloverChains(allSessions);
      const matched = folded.find((chain) => chain.allIds.includes(session.id));
      if (matched) {
        for (const id of matched.allIds) ids.add(id);
      }
    }
    return [...ids];
  }, [session?.id, rolloverChainSessionIds, allSessions]);

  const chainIds = useMemo(() => new Set(chainSessionIdList), [chainSessionIdList]);
  const chainSessionKey = chainSessionIdList.join("|");

  // Throttled pulse when the active parent session (or one of its rollover segments) gets a live event
  const [parentEventPulse, setParentEventPulse] = useState(0);
  const lastParentPulseAtRef = useRef(0);
  const parentPulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Reset stale event-referenced child IDs when switching sessions/Hubs while on another tab
  useEffect(() => {
    setEventReferencedChildIds([]);
  }, [session?.id, hubUrl]);

  useEffect(() => {
    if (activeTab !== "child" || !session || !lastEventSessionId || !chainIds.has(lastEventSessionId)) return;
    const now = Date.now();
    const elapsed = now - lastParentPulseAtRef.current;
    if (elapsed >= 2500) {
      lastParentPulseAtRef.current = now;
      setParentEventPulse((p) => p + 1);
    } else if (parentPulseTimerRef.current === null) {
      parentPulseTimerRef.current = setTimeout(() => {
        parentPulseTimerRef.current = null;
        lastParentPulseAtRef.current = Date.now();
        setParentEventPulse((p) => p + 1);
      }, 2500 - elapsed);
    }
  }, [activeTab, session?.id, eventTick, lastEventSessionId, chainIds]);

  useEffect(() => {
    return () => {
      if (parentPulseTimerRef.current !== null) {
        clearTimeout(parentPulseTimerRef.current);
        parentPulseTimerRef.current = null;
      }
    };
  }, [session?.id, activeTab]);

  // Fetch & cache parent session durable events to discover event-referenced childSessionIds
  // Strictly gated to `activeTab === "child"` so Diff/Files/Terminal/Info never trigger 5x concurrent tail=200 bursts (P2)
  useEffect(() => {
    if (!session) {
      setEventReferencedChildIds([]);
      setParentEventsLoading(false);
      return;
    }
    if (activeTab !== "child") {
      setParentEventsLoading(false);
      return;
    }

    const ac = new AbortController();
    const excludeSet = new Set(chainSessionIdList);
    // Inspect active session + up to 4 predecessor segments in the rollover chain
    const segmentsToScan = [
      session.id,
      ...chainSessionIdList.filter((id) => id !== session.id).slice(-4),
    ];

    setParentEventsLoading(true);
    void (async () => {
      try {
        const collected = new Set<string>();
        await Promise.all(
          segmentsToScan.map(async (segId) => {
            const isCurrentSegment = segId === session.id;
            const cacheKey = isCurrentSegment
              ? `${hubUrl}|${segId}|t${session.turnCount}|p${parentEventPulse}`
              : `${hubUrl}|${segId}|immutable`;
            const cached = parentEventChildIdsCacheRef.current.get(cacheKey);
            if (cached) {
              for (const cid of cached) {
                if (!excludeSet.has(cid)) collected.add(cid);
              }
              return;
            }
            const res = await fetchSessionEvents(hubUrl, segId, { tail: 200, signal: ac.signal });
            if (ac.signal.aborted) return;
            const extracted = extractDelegatedChildIdsFromEvents(res.events ?? [], excludeSet);
            if (parentEventChildIdsCacheRef.current.size >= 64) {
              const oldestKey = parentEventChildIdsCacheRef.current.keys().next().value;
              if (oldestKey !== undefined) {
                parentEventChildIdsCacheRef.current.delete(oldestKey);
              }
            }
            parentEventChildIdsCacheRef.current.set(cacheKey, extracted);
            for (const cid of extracted) {
              collected.add(cid);
            }
          }),
        );
        if (!ac.signal.aborted) {
          setEventReferencedChildIds([...collected]);
        }
      } catch (err) {
        if (!isAbortError(err) && !ac.signal.aborted) {
          // Keep any previously extracted IDs or empty gracefully
        }
      } finally {
        if (!ac.signal.aborted) {
          setParentEventsLoading(false);
        }
      }
    })();

    return () => {
      ac.abort();
    };
  }, [activeTab, hubUrl, session?.id, session?.turnCount, chainSessionKey, parentEventPulse]);

  // Resolve any event-referenced childSessionIds missing from childSessions & allSessions via GET /api/v1/sessions/:id
  useEffect(() => {
    if (activeTab !== "child" || eventReferencedChildIds.length === 0) return;
    const knownIds = new Set<string>();
    for (const cs of childSessions) knownIds.add(cs.id);
    for (const s of allSessions ?? []) knownIds.add(s.id);
    for (const id of Object.keys(fetchedChildSessionsById)) knownIds.add(id);

    const missing = eventReferencedChildIds.filter(
      (cid) => !knownIds.has(cid) && !failedChildLookupRef.current.has(cid),
    );
    if (missing.length === 0) return;

    const ac = new AbortController();
    void Promise.all(
      missing.slice(0, 12).map(async (cid) => {
        try {
          const res = await hubFetch<{ session?: SessionSummary }>(
            hubUrl,
            `/api/v1/sessions/${encodeURIComponent(cid)}`,
            { signal: ac.signal },
          );
          if (!ac.signal.aborted && res.session) {
            setFetchedChildSessionsById((prev) =>
              prev[cid]?.updatedAt === res.session!.updatedAt
                ? prev
                : { ...prev, [cid]: res.session! },
            );
          } else if (!ac.signal.aborted) {
            failedChildLookupRef.current.add(cid);
          }
        } catch (err) {
          if (!isAbortError(err) && !ac.signal.aborted) {
            failedChildLookupRef.current.add(cid);
          }
        }
      }),
    );

    return () => {
      ac.abort();
    };
  }, [activeTab, hubUrl, eventReferencedChildIds, childSessions, allSessions, fetchedChildSessionsById]);

  const aggregatedChildSessions = useMemo(() => {
    const byId = new Map<string, SessionSummary>();
    const allById = new Map<string, SessionSummary>();
    for (const s of allSessions ?? []) {
      allById.set(s.id, s);
    }
    const activeLaneId = session?.logicalLaneId?.trim() || null;
    const isSameRolloverChain = (candidate: SessionSummary): boolean =>
      chainIds.has(candidate.id) ||
      candidate.id === session?.rolledOverTo ||
      candidate.edgeKind === "rollover" ||
      Boolean(activeLaneId && candidate.logicalLaneId?.trim() === activeLaneId);

    // (c) Event-referenced child session IDs (prefer live summary from allSessions when available)
    for (const cid of eventReferencedChildIds) {
      if (chainIds.has(cid)) continue;
      const resolved = allById.get(cid) ?? fetchedChildSessionsById[cid];
      if (resolved && !isSameRolloverChain(resolved)) {
        byId.set(resolved.id, resolved);
      }
    }

    // (b) Rollover-chain parentSessionId matches from allSessions
    if (session && allSessions) {
      for (const s of allSessions) {
        if (s.parentSessionId && chainIds.has(s.parentSessionId) && !isSameRolloverChain(s)) {
          byId.set(s.id, s);
        }
      }
    }

    // (a) Explicitly passed childSessions prop (highest freshness priority)
    for (const cs of childSessions) {
      if (!isSameRolloverChain(cs)) {
        byId.set(cs.id, cs);
      }
    }

    return [...byId.values()].sort(
      (a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0),
    );
  }, [session, childSessions, allSessions, chainIds, eventReferencedChildIds, fetchedChildSessionsById]);

  // =========================================================================
  // 「委派协作」v3 Full-Task-Tree Trace & Live FinOps State (§3)
  // =========================================================================

  const traceRootId = session ? (session.rootSessionId?.trim() || session.id) : null;
  const [rawTrace, setRawTrace] = useState<TaskTraceResponse | null>(null);
  const [traceLoading, setTraceLoading] = useState(false);
  const [traceRefreshing, setTraceRefreshing] = useState(false);
  const [traceError, setTraceError] = useState<string | null>(null);
  const [traceMetric, setTraceMetric] = useState<TokenMetricMode>("gross");
  const [traceRefreshNonce, setTraceRefreshNonce] = useState(0);
  const [selectedTraceBotId, setSelectedTraceBotId] = useState<string | null>(null);
  const [selectedTraceSessionId, setSelectedTraceSessionId] = useState<string | null>(null);

  const loadedTraceRootRef = useRef<string | null>(null);
  const completedTraceRootRef = useRef<string | null>(null);
  const rawTraceRef = useRef<TaskTraceResponse | null>(null);
  rawTraceRef.current = rawTrace;
  const traceAbortRef = useRef<AbortController | null>(null);
  const traceThrottleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTraceFetchAtRef = useRef<number>(0);
  const lastTraceRefreshNonceRef = useRef<number>(0);
  const lastConsumedFocusBotIdRef = useRef<string | null>(null);
  const pendingFocusChildIdRef = useRef<string | null>(null);
  const prevActiveChildPropRef = useRef<string | null>(null);

  // Reset cached trace cleanly when switching to a different task tree root
  useEffect(() => {
    if (loadedTraceRootRef.current === traceRootId) return;
    if (traceThrottleTimerRef.current !== null) {
      clearTimeout(traceThrottleTimerRef.current);
      traceThrottleTimerRef.current = null;
    }
    traceAbortRef.current?.abort();
    traceAbortRef.current = null;
    loadedTraceRootRef.current = null;
    completedTraceRootRef.current = null;
    rawTraceRef.current = null;
    setRawTrace(null);
    setTraceError(null);
    setTraceLoading(false);
    setTraceRefreshing(false);
    setSelectedTraceBotId(null);
    setSelectedTraceSessionId(null);
  }, [traceRootId, hubUrl]);

  const fetchTraceNow = useCallback(
    (rootId: string, opts?: { initial?: boolean }) => {
      traceAbortRef.current?.abort();
      const ac = new AbortController();
      traceAbortRef.current = ac;
      lastTraceFetchAtRef.current = Date.now();
      loadedTraceRootRef.current = rootId;

      if (opts?.initial) {
        setTraceLoading(true);
      } else {
        setTraceRefreshing(true);
      }
      setTraceError(null);

      void fetchTaskTrace(hubUrl, rootId, { signal: ac.signal })
        .then((res) => {
          if (!ac.signal.aborted && loadedTraceRootRef.current === rootId) {
            completedTraceRootRef.current = rootId;
            rawTraceRef.current = res;
            setRawTrace(res);
            setTraceError(null);
          }
        })
        .catch((err) => {
          if (!isAbortError(err) && !ac.signal.aborted && loadedTraceRootRef.current === rootId) {
            setTraceError(err instanceof Error ? err.message : "加载任务协作拓扑失败");
          }
        })
        .finally(() => {
          if (ac.signal.aborted) {
            const hasActiveReplacementFetch =
              traceAbortRef.current !== null && traceAbortRef.current !== ac;
            if (traceAbortRef.current === ac) {
              traceAbortRef.current = null;
            }
            const completedRoot =
              completedTraceRootRef.current === rootId ||
              rawTraceRef.current?.rootSessionId === rootId
                ? rootId
                : null;
            const recovery = resolveTraceAbortRecovery({
              abortedRootId: rootId,
              loadedTraceRoot: loadedTraceRootRef.current,
              completedTraceRoot: completedRoot,
              hasActiveReplacementFetch,
            });
            loadedTraceRootRef.current = recovery.nextLoadedTraceRoot;
            if (recovery.shouldResetLoading) setTraceLoading(false);
            if (recovery.shouldResetRefreshing) setTraceRefreshing(false);
            return;
          }
          if (traceAbortRef.current === ac) {
            traceAbortRef.current = null;
          }
          if (loadedTraceRootRef.current === rootId) {
            setTraceLoading(false);
            setTraceRefreshing(false);
          }
        });
    },
    [hubUrl],
  );

  // Overlay live WS `step_usage` snapshots onto fetched task trace so running sessions tick live
  const liveTrace = useMemo(() => {
    if (!rawTrace) return null;
    return mergeLiveStepUsageIntoTrace(rawTrace, liveStepUsageBySession ?? {});
  }, [rawTrace, liveStepUsageBySession]);

  const traceKnownSessionIds = useMemo(() => {
    const ids = new Set<string>();
    if (session?.id) ids.add(session.id);
    if (traceRootId) ids.add(traceRootId);
    for (const id of chainSessionIdList) ids.add(id);
    for (const cs of aggregatedChildSessions) ids.add(cs.id);
    if (rawTrace) {
      for (const b of rawTrace.bots) {
        for (const s of b.sessions) ids.add(s.sessionId);
      }
    }
    return ids;
  }, [session?.id, traceRootId, chainSessionIdList, aggregatedChildSessions, rawTrace]);

  // Cleanup trace request & timer on unmount or leaving child tab (FE-R2-P1-3)
  useEffect(() => {
    const abortAndRecover = () => {
      if (traceThrottleTimerRef.current !== null) {
        clearTimeout(traceThrottleTimerRef.current);
        traceThrottleTimerRef.current = null;
      }
      const hadInFlight = traceAbortRef.current !== null;
      traceAbortRef.current?.abort();
      traceAbortRef.current = null;
      const targetRoot = loadedTraceRootRef.current ?? traceRootId;
      const completedRoot =
        targetRoot &&
        (completedTraceRootRef.current === targetRoot ||
          rawTraceRef.current?.rootSessionId === targetRoot)
          ? targetRoot
          : null;
      if (hadInFlight || (targetRoot && completedRoot !== targetRoot)) {
        const recovery = resolveTraceAbortRecovery({
          abortedRootId: targetRoot,
          loadedTraceRoot: loadedTraceRootRef.current,
          completedTraceRoot: completedRoot,
          hasActiveReplacementFetch: false,
        });
        loadedTraceRootRef.current = recovery.nextLoadedTraceRoot;
        if (recovery.shouldResetLoading) setTraceLoading(false);
        if (recovery.shouldResetRefreshing) setTraceRefreshing(false);
      }
    };

    if (activeTab !== "child" || !traceRootId) {
      abortAndRecover();
      return;
    }
    return () => {
      abortAndRecover();
    };
  }, [activeTab, traceRootId, hubUrl]);

  // Fetch full task trace when "child" tab is active + scoped throttled refresh on eventTick
  useEffect(() => {
    if (activeTab !== "child" || !traceRootId) return;

    const isInitialLoad = loadedTraceRootRef.current !== traceRootId;
    const isManualRefresh = traceRefreshNonce !== lastTraceRefreshNonceRef.current;

    if (isInitialLoad) {
      lastTraceRefreshNonceRef.current = traceRefreshNonce;
      fetchTraceNow(traceRootId, { initial: true });
      return;
    }

    if (isManualRefresh) {
      lastTraceRefreshNonceRef.current = traceRefreshNonce;
      if (traceThrottleTimerRef.current !== null) {
        clearTimeout(traceThrottleTimerRef.current);
        traceThrottleTimerRef.current = null;
      }
      fetchTraceNow(traceRootId, { initial: false });
      return;
    }

    // Scope WS eventTick updates to this task tree to avoid background flicker from unrelated Bots
    if (lastEventSessionId && !traceKnownSessionIds.has(lastEventSessionId)) {
      return;
    }

    const elapsed = Date.now() - lastTraceFetchAtRef.current;
    if (elapsed >= TRACE_REFRESH_THROTTLE_MS) {
      if (traceThrottleTimerRef.current !== null) {
        clearTimeout(traceThrottleTimerRef.current);
        traceThrottleTimerRef.current = null;
      }
      fetchTraceNow(traceRootId, { initial: false });
    } else if (traceThrottleTimerRef.current === null) {
      const targetRoot = traceRootId;
      traceThrottleTimerRef.current = setTimeout(() => {
        traceThrottleTimerRef.current = null;
        if (loadedTraceRootRef.current === targetRoot) {
          fetchTraceNow(targetRoot, { initial: false });
        }
      }, TRACE_REFRESH_THROTTLE_MS - elapsed);
    }
  }, [
    activeTab,
    traceRootId,
    eventTick,
    lastEventSessionId,
    traceKnownSessionIds,
    traceRefreshNonce,
    fetchTraceNow,
  ]);

  // Consume `initialFocusBotId` immediately when opened from a delegation card in ConversationStage
  useEffect(() => {
    const cleanBotId = initialFocusBotId?.trim() ?? "";
    if (!cleanBotId) {
      lastConsumedFocusBotIdRef.current = null;
      return;
    }
    if (cleanBotId === lastConsumedFocusBotIdRef.current) return;
    lastConsumedFocusBotIdRef.current = cleanBotId;
    setSelectedTraceBotId(cleanBotId);
    if (activeChildSessionId) {
      pendingFocusChildIdRef.current = activeChildSessionId;
      setSelectedTraceSessionId(activeChildSessionId);
    }
    onClearInitialFocusBotId?.();
  }, [initialFocusBotId, activeChildSessionId, onClearInitialFocusBotId]);

  // Track external `activeChildSessionId` changes (e.g. clicking a child report / delegation card)
  useEffect(() => {
    if (!activeChildSessionId) {
      prevActiveChildPropRef.current = null;
      return;
    }
    if (activeChildSessionId === prevActiveChildPropRef.current) return;
    prevActiveChildPropRef.current = activeChildSessionId;
    pendingFocusChildIdRef.current = activeChildSessionId;
    setSelectedTraceSessionId(activeChildSessionId);
  }, [activeChildSessionId]);

  // Resolve pending `activeChildSessionId` to its owning Bot once `liveTrace` arrives
  useEffect(() => {
    const pendingId = pendingFocusChildIdRef.current;
    if (!pendingId || !liveTrace) return;
    const ownerBot = liveTrace.bots.find((b) =>
      b.sessions.some((s) => s.sessionId === pendingId),
    );
    if (ownerBot) {
      setSelectedTraceBotId(ownerBot.botId);
      setSelectedTraceSessionId(pendingId);
      pendingFocusChildIdRef.current = null;
    }
  }, [liveTrace, activeChildSessionId]);

  // Resolve effective selected Bot & selected Session inside the full task tree
  const selectedTraceBotIndex = useMemo(() => {
    if (!liveTrace || liveTrace.bots.length === 0) return -1;
    if (selectedTraceBotId) {
      const idx = liveTrace.bots.findIndex((b) => b.botId === selectedTraceBotId);
      if (idx >= 0) return idx;
    }
    if (activeChildSessionId) {
      const idx = liveTrace.bots.findIndex((b) =>
        b.sessions.some((s) => s.sessionId === activeChildSessionId),
      );
      if (idx >= 0) return idx;
    }
    if (session?.id) {
      const idx = liveTrace.bots.findIndex((b) =>
        b.sessions.some((s) => s.sessionId === session.id),
      );
      if (idx >= 0) return idx;
    }
    return 0;
  }, [liveTrace, selectedTraceBotId, activeChildSessionId, session?.id]);

  const selectedTraceBot =
    liveTrace && selectedTraceBotIndex >= 0 ? (liveTrace.bots[selectedTraceBotIndex] ?? null) : null;

  const selectedTraceSession = useMemo<TaskTraceSession | null>(() => {
    if (!selectedTraceBot || selectedTraceBot.sessions.length === 0) return null;
    if (selectedTraceSessionId) {
      const matched = selectedTraceBot.sessions.find((s) => s.sessionId === selectedTraceSessionId);
      if (matched) return matched;
    }
    if (activeChildSessionId) {
      const matched = selectedTraceBot.sessions.find((s) => s.sessionId === activeChildSessionId);
      if (matched) return matched;
    }
    if (session?.id) {
      const matched = selectedTraceBot.sessions.find((s) => s.sessionId === session.id);
      if (matched) return matched;
    }
    return selectedTraceBot.sessions[selectedTraceBot.sessions.length - 1] ?? null;
  }, [selectedTraceBot, selectedTraceSessionId, activeChildSessionId, session?.id]);

  const handleSelectTraceBot = useCallback(
    (botId: string) => {
      setSelectedTraceBotId(botId);
      const targetBot = liveTrace?.bots.find((b) => b.botId === botId);
      if (!targetBot || targetBot.sessions.length === 0) return;
      const alreadyOwned =
        selectedTraceSessionId &&
        targetBot.sessions.some((s) => s.sessionId === selectedTraceSessionId);
      if (alreadyOwned) return;
      const activeMatch = session?.id
        ? targetBot.sessions.find((s) => s.sessionId === session.id)
        : undefined;
      const picked = activeMatch ?? targetBot.sessions[targetBot.sessions.length - 1]!;
      setSelectedTraceSessionId(picked.sessionId);
      prevActiveChildPropRef.current = picked.sessionId;
      onSelectChildSession(picked.sessionId);
    },
    [liveTrace, selectedTraceSessionId, session?.id, onSelectChildSession],
  );

  const handleSelectTraceSession = useCallback(
    (sessionId: string) => {
      setSelectedTraceSessionId(sessionId);
      prevActiveChildPropRef.current = sessionId;
      onSelectChildSession(sessionId);
    },
    [onSelectChildSession],
  );

  // Resolve effective active child session safely (prefer full-tree selected session, fall back to aggregated children)
  const effectiveChildId = useMemo(() => {
    if (selectedTraceSession?.sessionId) {
      return selectedTraceSession.sessionId;
    }
    if (activeChildSessionId && aggregatedChildSessions.some((c) => c.id === activeChildSessionId)) {
      return activeChildSessionId;
    }
    if (activeChildSessionId && parentEventsLoading) {
      const fromAll = allSessions?.find((s) => s.id === activeChildSessionId);
      const belongsToOtherParent =
        Boolean(fromAll?.parentSessionId) && !chainIds.has(fromAll!.parentSessionId!);
      if (!belongsToOtherParent) {
        return activeChildSessionId;
      }
    }
    return aggregatedChildSessions[0]?.id ?? null;
  }, [
    selectedTraceSession?.sessionId,
    activeChildSessionId,
    aggregatedChildSessions,
    parentEventsLoading,
    allSessions,
    chainIds,
  ]);

  const activeChildStatus =
    selectedTraceSession?.status ??
    aggregatedChildSessions.find((c) => c.id === effectiveChildId)?.status ??
    (effectiveChildId ? allSessions?.find((s) => s.id === effectiveChildId)?.status : undefined);

  // =========================================================================
  // Scoped & Throttled Selected-Session Event Refresh (PR-C-4)
  //   - When lastEventSessionId is provided: ONLY refetch when lastEventSessionId === effectiveChildId
  //   - When lastEventSessionId is undefined: skip idle/closed sessions after initial load & throttle >= 2000ms
  // =========================================================================

  const fetchChildEventsNow = useCallback(
    (targetChildId: string, opts?: { initial?: boolean }) => {
      childAbortRef.current?.abort();
      const ac = new AbortController();
      childAbortRef.current = ac;
      lastChildRefreshAtRef.current = Date.now();
      loadedChildIdRef.current = targetChildId;

      if (opts?.initial) {
        setChildLoading(true);
      }

      void fetchSessionEvents(hubUrl, targetChildId, { tail: 150, signal: ac.signal })
        .then((res) => {
          if (!ac.signal.aborted && loadedChildIdRef.current === targetChildId) {
            setChildEvents(res.events ?? []);
          }
        })
        .catch((err) => {
          if (!isAbortError(err)) {
            // ignore transient child poll error
          }
        })
        .finally(() => {
          if (!ac.signal.aborted && loadedChildIdRef.current === targetChildId) {
            setChildLoading(false);
          }
        });
    },
    [hubUrl],
  );

  // Cleanup timers and aborts whenever leaving child tab, changing child ID, or unmounting
  useEffect(() => {
    if (activeTab !== "child" || !effectiveChildId) {
      if (childThrottleTimerRef.current !== null) {
        clearTimeout(childThrottleTimerRef.current);
        childThrottleTimerRef.current = null;
      }
      childAbortRef.current?.abort();
      childAbortRef.current = null;
      loadedChildIdRef.current = null;
      setChildEvents([]);
      setChildLoading(false);
      return;
    }

    return () => {
      if (childThrottleTimerRef.current !== null) {
        clearTimeout(childThrottleTimerRef.current);
        childThrottleTimerRef.current = null;
      }
      childAbortRef.current?.abort();
      childAbortRef.current = null;
    };
  }, [activeTab, effectiveChildId, hubUrl]);

  // Scoped event-driven child session fetch
  useEffect(() => {
    if (activeTab !== "child" || !effectiveChildId) return;

    const isInitialOrSwitched = loadedChildIdRef.current !== effectiveChildId;
    const isManualRefresh = childRefreshNonce !== lastChildRefreshNonceRef.current;

    if (isInitialOrSwitched) {
      lastChildRefreshNonceRef.current = childRefreshNonce;
      setChildEvents([]);
      fetchChildEventsNow(effectiveChildId, { initial: true });
      return;
    }

    if (isManualRefresh) {
      lastChildRefreshNonceRef.current = childRefreshNonce;
      if (childThrottleTimerRef.current !== null) {
        clearTimeout(childThrottleTimerRef.current);
        childThrottleTimerRef.current = null;
      }
      fetchChildEventsNow(effectiveChildId, { initial: false });
      return;
    }

    // Event tick update: strictly scope to this child session
    if (lastEventSessionId !== undefined) {
      if (lastEventSessionId !== effectiveChildId) {
        return;
      }
      fetchChildEventsNow(effectiveChildId, { initial: false });
      return;
    }

    // Fallback when lastEventSessionId is not yet wired by parent:
    // skip idle/closed child sessions after initial load & throttle active ones >= 2000ms
    if (activeChildStatus === "idle" || activeChildStatus === "closed") {
      return;
    }
    const elapsed = Date.now() - lastChildRefreshAtRef.current;
    if (elapsed >= CHILD_REFRESH_FALLBACK_COOLDOWN_MS) {
      if (childThrottleTimerRef.current !== null) {
        clearTimeout(childThrottleTimerRef.current);
        childThrottleTimerRef.current = null;
      }
      fetchChildEventsNow(effectiveChildId, { initial: false });
    } else if (childThrottleTimerRef.current === null) {
      const targetId = effectiveChildId;
      childThrottleTimerRef.current = setTimeout(() => {
        childThrottleTimerRef.current = null;
        if (loadedChildIdRef.current === targetId) {
          fetchChildEventsNow(targetId, { initial: false });
        }
      }, CHILD_REFRESH_FALLBACK_COOLDOWN_MS - elapsed);
    }
  }, [
    activeTab,
    effectiveChildId,
    hubUrl,
    eventTick,
    lastEventSessionId,
    activeChildStatus,
    childRefreshNonce,
    fetchChildEventsNow,
  ]);

  // Load Bot knowledge quick overview
  useEffect(() => {
    if (activeTab !== "info" || !bot) return;
    let cancelled = false;
    void hubFetch<{ soulMd?: string; invariantsMd?: string }>(
      hubUrl,
      `/api/v1/knowledge/context?botId=${encodeURIComponent(bot.id)}`,
    )
      .then((res) => {
        if (!cancelled) {
          setSoulPreview(res.soulMd ?? "");
          setInvariantsPreview(res.invariantsMd ?? "");
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [activeTab, bot?.id, hubUrl]);

  async function handleRollbackToRef() {
    if (!session || !toRef || toRef === "WORKING_TREE") return;
    const isHead = toRef === "HEAD";
    const cp = checkpoints.find((c) => c.refName === toRef);
    const turnIdx = isHead ? 0 : cp?.turnIndex ?? initialDiffRange?.turnIndex ?? session.turnCount;
    setRollingBack(true);
    try {
      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(session.id)}/rollback`, {
        method: "POST",
        body: JSON.stringify({
          targetTurnIndex: turnIdx,
          refName: toRef,
          ...(session.worktreePath ? { worktreePath: session.worktreePath } : {}),
        }),
      });
      toast.success(turnIdx === 0 ? "工作区已回滚到初始 HEAD 基线" : `工作区已回滚到第 ${turnIdx} 轮快照`);
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "回滚失败");
    } finally {
      setRollingBack(false);
    }
  }

  function handleManualRefreshDiff() {
    if (!effectiveWorktreePath || !effectiveNodeId) return;
    const silent = loadedDiffTargetRef.current !== "";
    if (diffMode === "checkpoint" && hasSessionCheckpointsSupport) {
      if (session && fromRef && toRef) {
        void loadCheckpointDiff(session.id, fromRef, toRef, session.worktreePath, { silent });
      }
    } else {
      const liveMode = diffMode === "checkpoint" ? "working_tree" : diffMode;
      void loadLiveWorktreeDiff(effectiveNodeId, effectiveWorktreePath, liveMode, effectiveBaseRef, {
        silent,
      });
    }
  }

  const childTurns = useMemo(() => buildConversationTimeline(childEvents), [childEvents]);
  const effectiveTerminalNodeId = node?.id ?? session?.nodeId ?? project?.nodeId ?? bot?.defaultNodeId;
  const effectiveTerminalCwd = initialWorktreePath ?? session?.worktreePath ?? project?.repoPath ?? bot?.homeDir;
  const dragRegionProps = macDragRegionProps(Boolean(isMacOverlay));

  const childTabBadge: string | number | undefined =
    liveTrace && liveTrace.summary.sessionCount > 0
      ? `${liveTrace.summary.botCount}·${liveTrace.summary.sessionCount}`
      : aggregatedChildSessions.length > 0
        ? aggregatedChildSessions.length
        : undefined;

  const tabs: Array<{ id: InspectorTab; label: string; icon: typeof GitCompare; badge?: string | number }> = [
    { id: "diff", label: "Diff", icon: GitCompare },
    { id: "child", label: "委派协作", icon: Sparkles, badge: childTabBadge },
    { id: "terminal", label: "终端", icon: Terminal },
    { id: "files", label: "文件", icon: FolderOpen },
    { id: "info", label: "速览", icon: Info },
  ];

  const canRollbackCurrent =
    diffMode === "checkpoint" &&
    hasSessionCheckpointsSupport &&
    Boolean(session && toRef && toRef !== "WORKING_TREE");
  const rollbackTargetTurnIndex =
    toRef === "HEAD"
      ? 0
      : checkpoints.find((c) => c.refName === toRef)?.turnIndex ?? initialDiffRange?.turnIndex ?? null;

  const emptyDiffMessage =
    diffMode === "working_tree"
      ? "工作区干净，暂无未提交改动。"
      : diffMode === "staged"
        ? "暂存区 (Staged) 暂无已暂存改动。"
        : diffMode === "vs_base"
          ? `当前分支相对 ${effectiveBaseRef} 暂无差异。`
          : "当前两个快照之间无文件变更。";

  const activeSessionMeta = session ? getSessionStatusMeta(session.status) : null;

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
            const active = activeTab === item.id;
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
        {activeTab === "diff" && (
          <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
            {!effectiveWorktreePath || !effectiveNodeId ? (
              <div style={{ padding: 20, fontSize: 13, color: "var(--text-muted)", lineHeight: 1.7 }}>
                当前视图未关联 Git 工作目录。请打开一个绑定了项目的会话，或进入左侧 <strong>Projects 项目</strong> 选择任意 Worktree 查看实时 Diff 与时光机回滚。
              </div>
            ) : (
              <>
                {/* Mode selector & target path bar */}
                <div
                  style={{
                    padding: "8px 12px",
                    borderBottom: "1px solid var(--border-hairline)",
                    background: "var(--bg-sidebar)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                    flexShrink: 0,
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                      flexWrap: "wrap",
                    }}
                  >
                    <div className="nous-segmented" style={{ display: "inline-flex", flexWrap: "wrap", gap: 2 }}>
                      {(
                        [
                          { id: "working_tree", label: "工作区实时" },
                          { id: "staged", label: "已暂存" },
                          { id: "vs_base", label: `相对 ${effectiveBaseRef}` },
                          ...(hasSessionCheckpointsSupport
                            ? [{ id: "checkpoint" as const, label: `快照 (${checkpoints.length})` }]
                            : []),
                        ] as Array<{ id: InspectorDiffMode; label: string }>
                      ).map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          className="nous-segmented-item"
                          data-active={diffMode === m.id ? "true" : "false"}
                          style={{ fontSize: 11.5, padding: "3px 8px" }}
                          onClick={() => setDiffMode(m.id)}
                        >
                          {m.label}
                        </button>
                      ))}
                    </div>

                    <button
                      type="button"
                      className="ui-btn ui-btn-xs"
                      onClick={handleManualRefreshDiff}
                      title="刷新 Diff"
                    >
                      <RefreshCw size={12} className={diffLoading || diffRefreshing ? "animate-spin" : ""} />
                    </button>
                  </div>

                  {/* Worktree path breadcrumb (when inspecting project/custom worktree) */}
                  {(initialWorktreePath || !session) && (
                    <div
                      className="mono"
                      title={effectiveWorktreePath}
                      style={{
                        fontSize: 11,
                        color: "var(--text-muted)",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      目录：{effectiveWorktreePath}
                    </div>
                  )}

                  {/* Checkpoint range pickers when in checkpoint mode */}
                  {diffMode === "checkpoint" && hasSessionCheckpointsSupport && session && (
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        flexWrap: "wrap",
                        fontSize: 12,
                      }}
                    >
                      <select
                        className="ui-select mono"
                        style={{ width: "auto", flex: 1, minWidth: 110, padding: "4px 26px 4px 7px", fontSize: 11.5 }}
                        value={fromRef}
                        onChange={(e) => {
                          const nextFrom = e.target.value;
                          setFromRef(nextFrom);
                          if (toRef) void loadCheckpointDiff(session.id, nextFrom, toRef, session.worktreePath);
                        }}
                      >
                        <option value="HEAD">HEAD (初始基线)</option>
                        {checkpoints.map((cp) => (
                          <option key={cp.refName} value={cp.refName}>
                            Turn {cp.turnIndex} ({cp.commitOid.slice(0, 7)})
                          </option>
                        ))}
                      </select>
                      <span style={{ color: "var(--text-faint)" }}>→</span>
                      <select
                        className="ui-select mono"
                        style={{ width: "auto", flex: 1, minWidth: 110, padding: "4px 26px 4px 7px", fontSize: 11.5 }}
                        value={toRef}
                        onChange={(e) => {
                          const nextTo = e.target.value;
                          setToRef(nextTo);
                          if (fromRef && nextTo) {
                            void loadCheckpointDiff(session.id, fromRef, nextTo, session.worktreePath);
                          }
                        }}
                      >
                        <option value="WORKING_TREE">工作区实时改动</option>
                        <option value="HEAD">HEAD (初始基线)</option>
                        {checkpoints.map((cp) => (
                          <option key={cp.refName} value={cp.refName}>
                            Turn {cp.turnIndex} ({cp.commitOid.slice(0, 7)})
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>

                <div style={{ flex: 1, minHeight: 0 }}>
                  <DiffViewerPanel
                    rawDiff={rawDiff}
                    theme={theme}
                    loading={diffLoading}
                    refreshing={diffRefreshing}
                    error={diffError}
                    emptyMessage={emptyDiffMessage}
                    mergeBaseOid={diffMode === "vs_base" ? liveDiffMergeBaseOid : null}
                    targetTurnIndex={canRollbackCurrent ? rollbackTargetTurnIndex : null}
                    targetRefName={canRollbackCurrent ? toRef : null}
                    onRollback={canRollbackCurrent ? handleRollbackToRef : undefined}
                    rollingBack={rollingBack}
                  />
                </div>
              </>
            )}
          </div>
        )}

        {activeTab === "child" && (
          <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
            {!session ? (
              <div style={{ padding: 20, fontSize: 13, color: "var(--text-muted)", lineHeight: 1.65 }}>
                请先打开一个会话，以查看该任务树的跨机委派拓扑与 Token 成本流向。
              </div>
            ) : traceLoading && !liveTrace ? (
              <div style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10 }}>
                <div className="nous-skeleton" style={{ height: 32, width: "100%" }} />
                <div className="nous-skeleton" style={{ height: 148, width: "100%" }} />
                <div className="nous-skeleton" style={{ height: 54, width: "100%" }} />
              </div>
            ) : traceError && !liveTrace ? (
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
                <div style={{ fontSize: 12 }}>{traceError}</div>
                <button
                  type="button"
                  className="ui-btn ui-btn-xs"
                  onClick={() => setTraceRefreshNonce((n) => n + 1)}
                >
                  <RefreshCw size={12} />
                  <span>重试</span>
                </button>
              </div>
            ) : liveTrace ? (
              <InspectorCollaborationPanel
                trace={liveTrace}
                maximized={maximized}
                theme={theme}
                activeSessionId={session.id}
                metric={traceMetric}
                onChangeMetric={setTraceMetric}
                selectedBot={selectedTraceBot}
                selectedBotIndex={selectedTraceBotIndex}
                selectedSession={selectedTraceSession}
                onSelectBot={handleSelectTraceBot}
                onSelectSession={handleSelectTraceSession}
                onOpenSessionInMain={onPromoteChildToMain}
                onRefreshTrace={() => setTraceRefreshNonce((n) => n + 1)}
                traceRefreshing={traceRefreshing}
                childTurns={childTurns}
                childLoading={childLoading}
                onRefreshChildEvents={() => setChildRefreshNonce((n) => n + 1)}
                onOpenFile={handleOpenFileFromMarkdown}
              />
            ) : (
              <div style={{ padding: 20, fontSize: 13, color: "var(--text-muted)", lineHeight: 1.65 }}>
                当前会话暂无可展示的任务协作记录。
              </div>
            )}
          </div>
        )}

        {activeTab === "terminal" && (
          <InspectorTerminalPane
            hubUrl={hubUrl}
            nodes={nodes}
            initialNodeId={effectiveTerminalNodeId}
            defaultCwd={effectiveTerminalCwd}
          />
        )}

        {activeTab === "files" && (
          <InspectorFilesPane
            hubUrl={hubUrl}
            nodeId={effectiveFilesNodeId}
            cwd={effectiveFilesCwd}
            maximized={maximized}
            active={activeTab === "files"}
            requestedFilePath={pendingOpenFilePath}
            onConsumedRequestedFilePath={() => setPendingOpenFilePath(null)}
          />
        )}

        {activeTab === "info" && (
          <div
            style={{
              flex: 1,
              minHeight: 0,
              overflowY: "auto",
              padding: 14,
              display: "flex",
              flexDirection: "column",
              gap: 14,
            }}
          >
            {session && (
              <div
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: 10,
                  padding: 12,
                  background: "var(--bg-sidebar)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                  fontSize: 12.5,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <span style={{ fontWeight: 600 }}>会话上下文</span>
                  {activeSessionMeta && (
                    <span className={`ui-badge ${activeSessionMeta.badgeClass}`}>
                      <span className={`status-dot ${activeSessionMeta.dotClass}`} />
                      <span>{activeSessionMeta.label}</span>
                    </span>
                  )}
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                  <span style={{ color: "var(--text-muted)", flexShrink: 0 }}>会话 ID</span>
                  <span className="mono" style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                    {session.id}
                  </span>
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                  <span style={{ color: "var(--text-muted)", flexShrink: 0 }}>执行节点</span>
                  <span>{node ? formatNodeDisplay(node) : session.nodeId}</span>
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                  <span style={{ color: "var(--text-muted)", flexShrink: 0 }}>模型 / Effort</span>
                  <span className="mono">
                    {session.model} · {session.effort}
                  </span>
                </div>
                {session.branchName && (
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                    <span style={{ color: "var(--text-muted)", flexShrink: 0 }}>分支</span>
                    <span className="mono" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                      <GitBranch size={12} /> {session.branchName}
                    </span>
                  </div>
                )}
                {session.worktreePath && (
                  <div>
                    <div style={{ color: "var(--text-muted)", marginBottom: 2 }}>Worktree 目录</div>
                    <div className="mono" style={{ fontSize: 11.5, wordBreak: "break-all" }}>
                      {session.worktreePath}
                    </div>
                  </div>
                )}
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                  <span style={{ color: "var(--text-muted)", flexShrink: 0 }}>累计 Token</span>
                  <span className="mono">
                    {formatCompactNumber(session.totalInputTokens)} in /{" "}
                    {formatCompactNumber(session.totalOutputTokens)} out
                  </span>
                </div>
              </div>
            )}

            {project && !session && (
              <div
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: 10,
                  padding: 12,
                  background: "var(--bg-sidebar)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                  fontSize: 12.5,
                }}
              >
                <div style={{ fontWeight: 600 }}>项目概览</div>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                  <span style={{ color: "var(--text-muted)" }}>名称</span>
                  <strong>{project.name}</strong>
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                  <span style={{ color: "var(--text-muted)" }}>默认分支</span>
                  <span className="mono">{project.defaultBranch}</span>
                </div>
                <div>
                  <div style={{ color: "var(--text-muted)", marginBottom: 2 }}>仓库路径</div>
                  <div className="mono" style={{ fontSize: 11.5, wordBreak: "break-all" }}>
                    {project.repoPath}
                  </div>
                </div>
              </div>
            )}

            {bot && (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                  <strong style={{ fontSize: 13 }}>{bot.name} · SOUL 速览</strong>
                  <button
                    type="button"
                    className="ui-btn ui-btn-xs"
                    onClick={() => onEditBotKnowledge(bot.id)}
                  >
                    在线编辑知识库
                  </button>
                </div>
                <div
                  style={{
                    border: "1px solid var(--border-hairline)",
                    borderRadius: 10,
                    padding: 12,
                    fontSize: 12.5,
                    maxHeight: 260,
                    overflowY: "auto",
                  }}
                >
                  <MarkdownRenderer
                    content={soulPreview || "_暂无 SOUL.md_"}
                    eventId={`soul_${bot.id}`}
                    theme={theme}
                    onFileClick={handleOpenFileFromMarkdown}
                  />
                </div>

                {invariantsPreview && (
                  <>
                    <strong style={{ fontSize: 13 }}>生效的硬约束 (INVARIANTS)</strong>
                    <div
                      style={{
                        border: "1px solid var(--border-hairline)",
                        borderRadius: 10,
                        padding: 12,
                        fontSize: 12,
                        maxHeight: 220,
                        overflowY: "auto",
                      }}
                    >
                      <MarkdownRenderer
                        content={invariantsPreview}
                        eventId={`inv_${bot.id}`}
                        theme={theme}
                        onFileClick={handleOpenFileFromMarkdown}
                      />
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
