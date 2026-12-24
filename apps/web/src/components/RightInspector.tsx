import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal as XTermTerminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { toast } from "sonner";
import {
  AlertTriangle,
  ArrowUpRight,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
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
  SlidersHorizontal,
  Sparkles,
  Square,
  Terminal,
  Wifi,
  WifiOff,
  Wrench,
  X,
} from "lucide-react";
import {
  fetchRepoFile,
  fetchRepoTree,
  fetchSessionEvents,
  formatByteSize,
  formatCompactNumber,
  formatNodeDisplay,
  getHubApiToken,
  getSessionDisplayTitle,
  hubFetch,
  isCrossOriginHub,
  toWsUrl,
  type BotSummary,
  type DurableEventRecord,
  type NodeSummary,
  type ProjectSummary,
  type PtyListResponse,
  type PtyTerminalSummary,
  type RepoFileContent,
  type RepoFileEntry,
  type SessionSummary,
  type WorktreeLiveDiffResponse,
} from "../lib/api.js";
import {
  buildConversationTimeline,
  describeToolCall,
  formatToolPayload,
  parseChannelMessage,
  parseChildReport,
  resolveCheckpointDiffRefs,
  type ToolExecutionStep,
} from "../lib/chat-stream.js";
import { copyTextToClipboard, macDragRegionProps } from "../lib/platform.js";
import {
  foldRolloverChains,
  formatDurationHuman,
  getSessionStatusMeta,
} from "../lib/rollover-chains.js";
import { DiffViewerPanel } from "./DiffViewerPanel.js";
import { MarkdownRenderer } from "./MarkdownRenderer.js";

export type InspectorTab = "diff" | "child" | "terminal" | "files" | "info";
export type InspectorDiffMode = "working_tree" | "staged" | "vs_base" | "checkpoint";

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
  bots,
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

  useEffect(() => {
    if (!session || !lastEventSessionId || !chainIds.has(lastEventSessionId)) return;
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
  }, [session?.id, eventTick, lastEventSessionId, chainIds]);

  useEffect(() => {
    return () => {
      if (parentPulseTimerRef.current !== null) {
        clearTimeout(parentPulseTimerRef.current);
        parentPulseTimerRef.current = null;
      }
    };
  }, [session?.id]);

  // Fetch & cache parent session durable events to discover event-referenced childSessionIds
  useEffect(() => {
    if (!session) {
      setEventReferencedChildIds([]);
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
  }, [hubUrl, session?.id, session?.turnCount, chainSessionKey, parentEventPulse]);

  // Resolve any event-referenced childSessionIds missing from childSessions & allSessions via GET /api/v1/sessions/:id
  useEffect(() => {
    if (eventReferencedChildIds.length === 0) return;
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
  }, [hubUrl, eventReferencedChildIds, childSessions, allSessions, fetchedChildSessionsById]);

  const aggregatedChildSessions = useMemo(() => {
    const byId = new Map<string, SessionSummary>();
    const allById = new Map<string, SessionSummary>();
    for (const s of allSessions ?? []) {
      allById.set(s.id, s);
    }

    // (c) Event-referenced child session IDs (prefer live summary from allSessions when available)
    for (const cid of eventReferencedChildIds) {
      if (chainIds.has(cid)) continue;
      const resolved = allById.get(cid) ?? fetchedChildSessionsById[cid];
      if (resolved) {
        byId.set(resolved.id, resolved);
      }
    }

    // (b) Rollover-chain parentSessionId matches from allSessions
    if (session && allSessions) {
      for (const s of allSessions) {
        if (s.parentSessionId && chainIds.has(s.parentSessionId) && !chainIds.has(s.id)) {
          byId.set(s.id, s);
        }
      }
    }

    // (a) Explicitly passed childSessions prop (highest freshness priority)
    for (const cs of childSessions) {
      if (!chainIds.has(cs.id)) {
        byId.set(cs.id, cs);
      }
    }

    return [...byId.values()].sort(
      (a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0),
    );
  }, [session, childSessions, allSessions, chainIds, eventReferencedChildIds, fetchedChildSessionsById]);

  // Resolve effective active child session safely (preventing stale cross-session child IDs)
  const effectiveChildId = useMemo(() => {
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
  }, [activeChildSessionId, aggregatedChildSessions, parentEventsLoading, allSessions, chainIds]);

  const activeChild = useMemo(
    () =>
      aggregatedChildSessions.find((c) => c.id === effectiveChildId) ??
      (effectiveChildId ? allSessions?.find((s) => s.id === effectiveChildId) ?? fetchedChildSessionsById[effectiveChildId] ?? null : null),
    [aggregatedChildSessions, effectiveChildId, allSessions, fetchedChildSessionsById],
  );
  const activeChildStatus = activeChild?.status;

  // =========================================================================
  // Scoped & Throttled Child-Session Event Refresh (PR-C-4)
  //   - When lastEventSessionId is provided: ONLY refetch when lastEventSessionId === effectiveChildId
  //   - When lastEventSessionId is undefined: skip idle/closed children after initial load & throttle >= 2000ms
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
  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const effectiveTerminalNodeId = node?.id ?? session?.nodeId ?? project?.nodeId ?? bot?.defaultNodeId;
  const effectiveTerminalCwd = initialWorktreePath ?? session?.worktreePath ?? project?.repoPath ?? bot?.homeDir;
  const dragRegionProps = macDragRegionProps(Boolean(isMacOverlay));

  const tabs: Array<{ id: InspectorTab; label: string; icon: typeof GitCompare; badge?: number }> = [
    { id: "diff", label: "Diff", icon: GitCompare },
    { id: "child", label: "委派", icon: Sparkles, badge: aggregatedChildSessions.length || undefined },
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

  const activeChildMeta = activeChild ? getSessionStatusMeta(activeChild.status) : null;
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
                {item.badge ? <span className="ui-badge ui-badge-accent">{item.badge}</span> : null}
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
            {aggregatedChildSessions.length === 0 && !parentEventsLoading ? (
              <div style={{ padding: 20, fontSize: 13, color: "var(--text-muted)", lineHeight: 1.65 }}>
                当前会话暂无跨 Bot 委派子任务。
              </div>
            ) : aggregatedChildSessions.length === 0 && parentEventsLoading ? (
              <div style={{ padding: 14, display: "flex", flexDirection: "column", gap: 8 }}>
                <div className="nous-skeleton" style={{ height: 30, width: "100%" }} />
                <div className="nous-skeleton" style={{ height: 52, width: "85%" }} />
              </div>
            ) : (
              <>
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
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <select
                      className="ui-select"
                      style={{ flex: 1, minWidth: 0, padding: "5px 28px 5px 8px", fontSize: 12 }}
                      value={effectiveChildId ?? ""}
                      onChange={(e) => onSelectChildSession(e.target.value)}
                    >
                      {aggregatedChildSessions.map((cs) => {
                        const meta = getSessionStatusMeta(cs.status);
                        return (
                          <option key={cs.id} value={cs.id}>
                            {botById.get(cs.botId)?.name ?? cs.botId} ·{" "}
                            {getSessionDisplayTitle(cs)} ({meta.label})
                          </option>
                        );
                      })}
                    </select>
                    <button
                      type="button"
                      className="ui-btn ui-btn-xs"
                      onClick={() => setChildRefreshNonce((n) => n + 1)}
                      title="刷新该子会话记录"
                    >
                      <RefreshCw size={12} className={childLoading ? "animate-spin" : ""} />
                    </button>
                    {activeChild && (
                      <button
                        type="button"
                        className="ui-btn ui-btn-xs"
                        onClick={() => onPromoteChildToMain(activeChild.id)}
                        title="切换为主对话视图"
                      >
                        <ArrowUpRight size={12} />
                        <span>切为主会话</span>
                      </button>
                    )}
                  </div>

                  {activeChild && activeChildMeta && (
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        flexWrap: "wrap",
                        fontSize: 11.5,
                        color: "var(--text-muted)",
                      }}
                    >
                      <span className={`ui-badge ${activeChildMeta.badgeClass}`}>
                        <span className={`status-dot ${activeChildMeta.dotClass}`} />
                        <span>{activeChildMeta.label}</span>
                      </span>
                      <span style={{ fontWeight: 500, color: "var(--text-secondary)" }}>
                        {botById.get(activeChild.botId)?.name ?? activeChild.botId}
                      </span>
                      {activeChild.branchName && (
                        <span
                          className="mono"
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 3,
                            fontSize: 11,
                          }}
                        >
                          <GitBranch size={11} />
                          <span>{activeChild.branchName}</span>
                        </span>
                      )}
                      <span className="mono" style={{ fontSize: 11 }}>
                        {activeChild.turnCount} 轮
                      </span>
                    </div>
                  )}
                </div>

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
                  {childLoading ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      <div className="nous-skeleton" style={{ height: 34, width: "80%" }} />
                      <div className="nous-skeleton" style={{ height: 22, width: "60%" }} />
                      <div className="nous-skeleton" style={{ height: 64, width: "100%" }} />
                    </div>
                  ) : childTurns.length === 0 ? (
                    <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                      该子会话尚无持久化事件记录。
                    </div>
                  ) : (
                    childTurns.map((t) => {
                      const parsedUser = t.userEvent ? parseChannelMessage(t.userEvent.text) : null;
                      return (
                        <div
                          key={`${effectiveChildId}:${t.turnIndex}`}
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
                            <ChildThinkingCompact
                              text={t.thinkingText}
                              durationMs={t.thinkingDurationMs}
                            />
                          )}
                          <ChildTurnToolsCompact tools={t.tools} />
                          {t.assistantFinal && (
                            <MarkdownRenderer
                              content={t.assistantFinal.finalText}
                              eventId={`child_${t.assistantFinal.eventId}`}
                              theme={theme}
                              onFileClick={handleOpenFileFromMarkdown}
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
                    })
                  )}
                </div>
              </>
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
