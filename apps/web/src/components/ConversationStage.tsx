import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import * as Popover from "@radix-ui/react-popover";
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
  FileCode2,
  FolderGit2,
  GitBranch,
  GitCompare,
  Globe,
  Info,
  Layers,
  Loader2,
  MessageSquareShare,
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
  type DurableEventRecord,
  type NodeSummary,
  type PermissionCapability,
  type ProjectSummary,
  type ProviderCatalogEntry,
  type SessionContextMode,
  type SessionSummary,
  type UploadedArtifactRef,
  type WorkstreamSummary,
} from "../lib/api.js";
import {
  buildConversationTimeline,
  computeCacheHitPercent,
  formatToolPayload,
  parseChannelMessage,
  parseChildReport,
  type CheckpointSummary,
  type ConversationTurn,
  type ToolExecutionStep,
  type TurnChildReportItem,
} from "../lib/chat-stream.js";
import { copyTextToClipboard, formatShortcut } from "../lib/platform.js";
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

export interface InspectorOpenContext {
  fromRef?: string;
  toRef?: string;
  turnIndex?: number;
  childSessionId?: string;
  nodeId?: string;
  worktreePath?: string;
  diffMode?: InspectorDiffMode;
}

interface ConversationStageProps {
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
  highlightTurnIndex?: number | null;
  /** Optional left clearance (px) for macOS Overlay traffic lights when sidebar is collapsed. */
  topBarLeftInset?: number;
  onClearHighlightTurn?: () => void;
  onOpenBot?: (botId: string, subTab?: BotHubSubTab) => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenWorkstream?: (workstreamId: string) => void;
  onPromoteToWorkstream?: (session: SessionSummary) => void;
  onRefresh: () => void;
  onOpenInspector: (tab: InspectorTab, ctx?: InspectorOpenContext) => void;
  onCreateNewSessionForBot: (botId: string) => void;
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

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${m}m ${rem}s`;
}

function ToolCategoryIcon({ category }: { category: ToolExecutionStep["category"] }) {
  switch (category) {
    case "read":
      return <BookOpen size={13} style={{ flexShrink: 0 }} />;
    case "edit":
      return <FileCode2 size={13} style={{ flexShrink: 0 }} />;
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
  const distinctNames = [...new Set(tools.map((t) => t.label || t.name))].slice(0, 3).join(", ");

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
            <Loader2
              size={13}
              className="animate-spin"
              color="var(--accent-primary)"
              style={{ flexShrink: 0 }}
            />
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
              ? `正在执行 · ${runningStep.label}`
              : cancelledCount > 0
                ? `已中止 (${tools.length} 步工具)`
                : `已执行 ${tools.length} 步工具${totalMs > 0 ? ` · ${(totalMs / 1000).toFixed(totalMs >= 1000 ? 1 : 2)}s` : ""}`}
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
          >
            [{distinctNames}]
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
                      {step.label}
                    </span>
                    {step.detail && (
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
                      >
                        {step.detail}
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
                    {step.durationMs !== undefined && (
                      <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                        {step.durationMs}ms
                      </span>
                    )}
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

  const label = live
    ? `正在深度思考${durationMs ? ` · ${(durationMs / 1000).toFixed(1)}s` : ""}`
    : `思考过程${durationMs ? ` · ${(durationMs / 1000).toFixed(1)}s` : ""}`;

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

function ChildReportCard({
  report,
  theme,
  onOpenChildSession,
}: {
  report: Pick<TurnChildReportItem, "botName" | "childSessionId" | "status" | "body" | "eventId">;
  theme: "light" | "dark";
  onOpenChildSession?: (childSessionId: string) => void;
}) {
  return (
    <div
      data-testid="child-report-card"
      style={{
        border: "1px solid var(--border-hairline)",
        borderLeft: "3px solid var(--accent-teal)",
        borderRadius: 11,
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
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600 }}>
          <MessageSquareShare size={14} color="var(--accent-teal)" style={{ flexShrink: 0 }} />
          <span>子 Bot 协作回报 · {report.botName}</span>
          {report.status && (
            <span className={`ui-badge ${report.status === "completed" || report.status === "ok" ? "ui-badge-ok" : ""}`}>
              {report.status}
            </span>
          )}
        </span>
        {report.childSessionId && onOpenChildSession && (
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            onClick={() => onOpenChildSession(report.childSessionId!)}
          >
            查看子会话
          </button>
        )}
      </div>
      <div style={{ fontSize: 13 }}>
        <MarkdownRenderer
          content={report.body || "_（无正文内容）_"}
          eventId={`cr_${report.eventId}_${report.botName}`}
          theme={theme}
        />
      </div>
    </div>
  );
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
  highlightTurnIndex = null,
  topBarLeftInset = 0,
  onClearHighlightTurn,
  onOpenBot,
  onOpenSession,
  onOpenWorkstream,
  onPromoteToWorkstream,
  onRefresh,
  onOpenInspector,
  onCreateNewSessionForBot,
}: ConversationStageProps) {
  const confirm = useConfirm();

  const [events, setEvents] = useState<DurableEventRecord[]>([]);
  const [loadingEvents, setLoadingEvents] = useState(true);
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
  const [thinkingElapsedMs, setThinkingElapsedMs] = useState<number>(0);
  const [runningElapsedMs, setRunningElapsedMs] = useState<number>(0);
  const [rollingBackTurn, setRollingBackTurn] = useState<number | null>(null);
  const [dragHoverActive, setDragHoverActive] = useState(false);
  const [slashActiveIdx, setSlashActiveIdx] = useState(0);
  const [flashedTurn, setFlashedTurn] = useState<number | null>(null);

  // Workstream attachment popover state
  const [wsPopoverOpen, setWsPopoverOpen] = useState(false);
  const [wsDraftId, setWsDraftId] = useState(session.workstreamId ?? "");
  const [wsDraftStageTag, setWsDraftStageTag] = useState(session.stageTag ?? "");
  const [wsDraftContextMode, setWsDraftContextMode] = useState<SessionContextMode>(
    session.contextMode ?? "standard",
  );
  const [savingWsLink, setSavingWsLink] = useState(false);

  // Inline Edit-from-Here state
  const [editingTurn, setEditingTurn] = useState<{ turnIndex: number; text: string } | null>(null);

  // Smart scroll controller state (fixes StickToBottom hijack on expand — P0-12)
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const userAtBottomRef = useRef(true);
  const initialScrollDoneRef = useRef(false);
  const [showScrollBottomBtn, setShowScrollBottomBtn] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const thinkingStartRef = useRef<number | null>(null);
  const runningStartRef = useRef<number | null>(null);
  const desktopPlatformRef = useRef<string | null>(null);

  const isRunning = session.status === "running" || session.status === "checkpointing";
  const effectiveCwd = session.worktreePath || project?.repoPath || bot?.homeDir || "";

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

  // Reset per-session scroll & loading state on session change
  useEffect(() => {
    initialScrollDoneRef.current = false;
    userAtBottomRef.current = true;
    setLoadingEvents(true);
    setEvents([]);
    setOptimisticMsg(null);
    clearAllAttachments();
    setEditingTurn(null);
    setShowScrollBottomBtn(false);
  }, [session.id, clearAllAttachments]);

  // Load durable events for active session
  useEffect(() => {
    let cancelled = false;
    void hubFetch<{ events: DurableEventRecord[] }>(
      hubUrl,
      `/api/v1/sessions/${encodeURIComponent(session.id)}/events?tail=300`,
    )
      .then((res) => {
        if (cancelled) return;
        setEvents(res.events ?? []);
        setLoadingEvents(false);
        setOptimisticMsg((curr) => {
          if (!curr) return null;
          const matched = (res.events ?? []).some(
            (e) => e.kind === "user_msg" && String(e.payload.text ?? "").trim() === curr.text.trim(),
          );
          return matched ? null : curr;
        });
      })
      .catch(() => {
        if (!cancelled) setLoadingEvents(false);
      });
    return () => {
      cancelled = true;
    };
  }, [hubUrl, session.id, eventTick]);

  // Live thinking timer
  useEffect(() => {
    if (!liveThinking) {
      thinkingStartRef.current = null;
      setThinkingElapsedMs(0);
      return;
    }
    if (thinkingStartRef.current === null) {
      thinkingStartRef.current = Date.now();
    }
    const timer = window.setInterval(() => {
      if (thinkingStartRef.current !== null) {
        setThinkingElapsedMs(Date.now() - thinkingStartRef.current);
      }
    }, 200);
    return () => window.clearInterval(timer);
  }, [liveThinking]);

  // Live running elapsed stopwatch (P1-07)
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
    }, 200);
    return () => window.clearInterval(timer);
  }, [isRunning]);

  const turns = useMemo(
    () => buildConversationTimeline(events, childSessions),
    [events, childSessions],
  );

  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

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
  }, []);

  // Initial scroll placement once events load (1-turn idle aligns TOP; multi-turn aligns BOTTOM — P0-12)
  useEffect(() => {
    if (loadingEvents || initialScrollDoneRef.current) return;
    initialScrollDoneRef.current = true;
    const el = scrollContainerRef.current;
    if (!el) return;

    if (highlightTurnIndex !== null && highlightTurnIndex !== undefined) {
      return; // handled by highlight effect below
    }

    if (!isRunning && turns.length <= 1) {
      el.scrollTop = 0;
      userAtBottomRef.current = true;
      setShowScrollBottomBtn(false);
    } else {
      window.requestAnimationFrame(() => {
        const container = scrollContainerRef.current;
        if (!container) return;
        container.scrollTop = container.scrollHeight;
        userAtBottomRef.current = true;
        setShowScrollBottomBtn(false);
      });
    }
  }, [loadingEvents, isRunning, turns.length, highlightTurnIndex]);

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
                  sessionId: session.id,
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
  }, [hubUrl, session.id, node?.platform]);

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
          sessionId: session.id,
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
      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(session.id)}`, {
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
    try {
      const nextWsId = wsDraftId.trim() || null;
      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(session.id)}`, {
        method: "PATCH",
        body: JSON.stringify({
          workstreamId: nextWsId,
          stageTag: nextWsId ? wsDraftStageTag.trim() || null : null,
          contextMode: wsDraftContextMode,
        }),
      });
      setWsPopoverOpen(false);
      toast.success(nextWsId ? "已更新会话所属事项" : "已移出事项（恢复为自由会话）");
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "更新事项归属失败");
    } finally {
      setSavingWsLink(false);
    }
  }

  async function handleDetachWorkstream() {
    setSavingWsLink(true);
    try {
      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(session.id)}`, {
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
      setWsPopoverOpen(false);
      toast.success("已移出当前事项");
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "移出事项失败");
    } finally {
      setSavingWsLink(false);
    }
  }

  async function handleSwitchModel(nextModel: string, nextEffort?: string) {
    const m = nextModel.trim();
    if (!m) return;
    try {
      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(session.id)}/switch-model`, {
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
    setOptimisticMsg({ text: textToSend, createdAt: Date.now() });
    userAtBottomRef.current = true;
    await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(session.id)}/turns`, {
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
    onRefresh();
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
          `/api/v1/sessions/${encodeURIComponent(session.id)}/steer`,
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
      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(session.id)}/cancel`, {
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
          sessionId: session.id,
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

  // Inline rollback MUST always use Radix ConfirmDialog (P0-01, P0-09)
  async function handleInlineRollback(cp: CheckpointSummary) {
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
      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(session.id)}/rollback`, {
        method: "POST",
        body: JSON.stringify({
          targetTurnIndex: cp.turnIndex,
          refName: cp.refName,
          ...(session.worktreePath ? { worktreePath: session.worktreePath } : {}),
        }),
      });
      toast.success(`工作区已原子恢复到第 ${cp.turnIndex} 轮快照`);
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "回滚失败");
    } finally {
      setRollingBackTurn(null);
    }
  }

  // True "Edit from Here" and "Retry" — rolls back to turnIndex - 1 (including Turn 0 = HEAD!) with confirmation, then re-submits (P0-09, P1-07)
  async function handleRollbackAndResend(turnIndex: number, nextPrompt: string, actionLabel: string) {
    const cleanPrompt = nextPrompt.trim();
    if (!cleanPrompt || isRunning || sending) return;

    const targetTurnIndex = Math.max(0, turnIndex - 1);
    const prevTurn = turns.find((t) => t.turnIndex === targetTurnIndex);
    const targetRefName =
      targetTurnIndex === 0 ? "HEAD" : prevTurn?.checkpoint?.refName ?? undefined;
    const targetDesc =
      targetTurnIndex === 0
        ? "初始 HEAD 基线（将撤销第 1 轮起的代码与对话变更）"
        : `第 ${targetTurnIndex} 轮结束状态（将撤销第 ${turnIndex} 轮及之后的变更）`;

    const ok = await confirm({
      title: `${actionLabel}（从第 ${turnIndex} 轮重新开始）？`,
      description: `系统将先回滚会话状态${session.worktreePath ? "与 Git 工作区" : ""}至${targetDesc}，然后立即发送新指令。`,
      detail: cleanPrompt.length > 120 ? `${cleanPrompt.slice(0, 120)}…` : cleanPrompt,
      confirmLabel: `确认${actionLabel}`,
      variant: "danger",
    });
    if (!ok) return;

    setSending(true);
    setEditingTurn(null);
    try {
      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(session.id)}/rollback`, {
        method: "POST",
        body: JSON.stringify({
          targetTurnIndex,
          ...(targetRefName ? { refName: targetRefName } : {}),
          ...(session.worktreePath ? { worktreePath: session.worktreePath } : {}),
        }),
      });
      await sendTurnPrompt(cleanPrompt);
      toast.success(`已回退至第 ${targetTurnIndex} 轮并重新执行`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `${actionLabel}失败`);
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

      {/* Unified 48px Contextual Header (P1-01, P1-06, P1-09, FE-P0-6 drag region + clearance) */}
      <header
        className="nous-topbar"
        data-tauri-drag-region=""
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
          gap: 10,
          flexShrink: 0,
        }}
      >
        <div
          data-tauri-drag-region=""
          style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1, height: "100%" }}
        >
          {/* Parent Session Breadcrumb when viewing child delegation (P1-06) */}
          {session.parentSessionId && onOpenSession && (
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              onClick={() => onOpenSession(session.parentSessionId!)}
              title="返回发起委派的父会话"
              style={{ flexShrink: 0 }}
            >
              <ArrowLeft size={13} />
              <span>返回父会话</span>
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

          <div data-tauri-drag-region="" style={{ minWidth: 0, flex: 1, overflow: "hidden" }}>
            <div data-tauri-drag-region="" style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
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
                  onClick={() => setEditingTitle(true)}
                  title="点击重命名会话"
                  style={{
                    border: "none",
                    background: "transparent",
                    padding: 0,
                    cursor: "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                    minWidth: 0,
                    maxWidth: "100%",
                    color: "var(--text-primary)",
                    fontSize: 13.5,
                    fontWeight: 600,
                    lineHeight: 1.25,
                  }}
                >
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {displayTitle}
                  </span>
                  <Pencil size={11} color="var(--text-faint)" style={{ flexShrink: 0 }} />
                </button>
              )}

              {session.workstreamId && (
                <button
                  type="button"
                  className="ui-badge ui-badge-accent"
                  style={{
                    border: "none",
                    cursor: onOpenWorkstream ? "pointer" : "default",
                    maxWidth: 196,
                    overflow: "hidden",
                    flexShrink: 0,
                  }}
                  title={`所属事项：${linkedWorkstream?.title ?? session.workstreamId}${session.stageTag ? ` · 阶段：${session.stageTag}` : ""}${session.contextMode === "minimal" ? "（极简独立视角）" : ""}（点击打开事项视图）`}
                  onClick={() => onOpenWorkstream?.(session.workstreamId!)}
                >
                  <Layers size={10} style={{ flexShrink: 0 }} />
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {linkedWorkstream?.title ?? session.workstreamId}
                    {session.stageTag ? ` · ${session.stageTag}` : ""}
                  </span>
                </button>
              )}

              {isRunning && (
                <span className="ui-badge ui-badge-accent mono" style={{ flexShrink: 0 }}>
                  执行中{runningElapsedMs > 0 ? ` · ${formatDurationMs(runningElapsedMs)}` : ""}
                </span>
              )}
              {session.status === "awaiting_approval" && (
                <span className="ui-badge ui-badge-warn" style={{ flexShrink: 0 }}>
                  待审批
                </span>
              )}
              <div data-tauri-drag-region="" style={{ flex: "1 1 0px", minWidth: 12, alignSelf: "stretch" }} />
            </div>

            <div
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

        {/* Right Inspector Context Toggles + Workstream Link Popover */}
        <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
          <Popover.Root
            open={wsPopoverOpen}
            onOpenChange={(nextOpen) => {
              if (nextOpen) {
                setWsDraftId(session.workstreamId ?? "");
                setWsDraftStageTag(session.stageTag ?? "");
                setWsDraftContextMode(session.contextMode ?? "standard");
              }
              setWsPopoverOpen(nextOpen);
            }}
          >
            <Popover.Trigger asChild>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-sm"
                title={session.workstreamId ? "调整所属事项 / 阶段标签 / 上下文模式" : "归入或升级为工作流事项"}
              >
                <Layers size={14} color={session.workstreamId ? "var(--accent-primary)" : undefined} />
                <span className="hidden sm:inline">{session.workstreamId ? "事项" : "归入事项"}</span>
              </button>
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Content
                className="radix-menu"
                side="bottom"
                align="end"
                sideOffset={6}
                style={{ width: 296, padding: 12, display: "flex", flexDirection: "column", gap: 10 }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                  <strong style={{ fontSize: 12.5 }}>会话所属事项设置</strong>
                  {session.workstreamId && (
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      style={{ color: "var(--status-danger)", height: 20 }}
                      disabled={savingWsLink}
                      onClick={() => void handleDetachWorkstream()}
                    >
                      移出事项
                    </button>
                  )}
                </div>

                <div>
                  <label style={{ display: "block", fontSize: 11, fontWeight: 600, color: "var(--text-muted)", marginBottom: 4 }}>
                    关联事项 (Workstream)
                  </label>
                  <select
                    className="ui-select"
                    value={wsDraftId}
                    onChange={(e) => setWsDraftId(e.target.value)}
                  >
                    <option value="">不归属事项（自由会话）</option>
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
                    <div>
                      <label style={{ display: "block", fontSize: 11, fontWeight: 600, color: "var(--text-muted)", marginBottom: 4 }}>
                        阶段标签（可选）
                      </label>
                      <input
                        className="ui-input"
                        style={{ height: 30, fontSize: 12 }}
                        placeholder="如：调研 / 方案 / 开发 / 修Bug / Review"
                        value={wsDraftStageTag}
                        onChange={(e) => setWsDraftStageTag(e.target.value)}
                      />
                      <div style={{ display: "flex", gap: 4, flexWrap: "wrap", marginTop: 5 }}>
                        {WORKSTREAM_STAGE_PRESETS.map((tag) => (
                          <button
                            key={tag}
                            type="button"
                            className={`ui-btn ui-btn-xs ${wsDraftStageTag === tag ? "ui-btn-primary" : ""}`}
                            style={{ height: 20, fontSize: 10.5, padding: "0 6px" }}
                            onClick={() => setWsDraftStageTag(tag)}
                          >
                            {tag}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div>
                      <label style={{ display: "block", fontSize: 11, fontWeight: 600, color: "var(--text-muted)", marginBottom: 4 }}>
                        上下文注入模式
                      </label>
                      <div className="nous-segmented" style={{ width: "100%", display: "grid", gridTemplateColumns: "1fr 1fr" }}>
                        <button
                          type="button"
                          className="nous-segmented-item"
                          data-active={wsDraftContextMode === "standard"}
                          style={{ height: 24, fontSize: 11.5 }}
                          onClick={() => setWsDraftContextMode("standard")}
                        >
                          standard 标准
                        </button>
                        <button
                          type="button"
                          className="nous-segmented-item"
                          data-active={wsDraftContextMode === "minimal"}
                          style={{ height: 24, fontSize: 11.5 }}
                          onClick={() => setWsDraftContextMode("minimal")}
                        >
                          minimal 极简
                        </button>
                      </div>
                    </div>
                  </>
                )}

                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, paddingTop: 4, borderTop: "1px solid var(--border-hairline)" }}>
                  {onPromoteToWorkstream ? (
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      onClick={() => {
                        setWsPopoverOpen(false);
                        onPromoteToWorkstream(session);
                      }}
                    >
                      <Plus size={12} /> 升级为新事项
                    </button>
                  ) : (
                    <span />
                  )}
                  <button
                    type="button"
                    className="ui-btn ui-btn-primary ui-btn-xs"
                    disabled={savingWsLink}
                    onClick={() => void handleSaveWorkstreamLink()}
                  >
                    {savingWsLink ? "保存中..." : "保存归属"}
                  </button>
                </div>
              </Popover.Content>
            </Popover.Portal>
          </Popover.Root>

          {(session.worktreePath || project?.repoPath) && (
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-sm"
              onClick={() => onOpenInspector("diff")}
              title="查看工作区实时 Diff 与时光机"
            >
              <GitCompare size={14} />
              <span className="hidden sm:inline">Diff</span>
            </button>
          )}
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-sm"
            onClick={() => onOpenInspector("terminal", { nodeId: session.nodeId })}
            title="打开当前节点交互终端"
          >
            <Terminal size={14} />
            <span className="hidden sm:inline">终端</span>
          </button>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-sm"
            onClick={() => onOpenInspector("info")}
            title="查看当前 Bot 知识速览与会话详情"
          >
            <Info size={14} />
            <span className="hidden sm:inline">速览</span>
          </button>
        </div>
      </header>

      {/* Scrollable Conversation Stream — Zero Scroll Hijack on Historical Expand (P0-12) */}
      <div style={{ flex: 1, minHeight: 0, position: "relative" }}>
        <div
          ref={scrollContainerRef}
          onScroll={handleContainerScroll}
          style={{ height: "100%", overflowY: "auto", padding: "22px 16px 28px" }}
        >
          <div style={{ maxWidth: 780, margin: "0 auto", display: "flex", flexDirection: "column", gap: 22 }}>
            {/* Loading Skeleton (prevents welcome screen flash — P2-5) */}
            {loadingEvents && events.length === 0 ? (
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
            ) : turns.length === 0 && !optimisticMsg && !liveText && !liveThinking ? (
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

            {/* Structured Turns (key isolated by session.id + turnIndex — P1-06) */}
            {turns.map((turn: ConversationTurn) => {
              const userRawText = turn.userEvent?.text ?? "";
              const legacyChildReport = turn.userEvent ? parseChildReport(userRawText) : null;
              const parsedChannel =
                turn.userEvent && !legacyChildReport?.isChildReport
                  ? parseChannelMessage(userRawText)
                  : null;
              const turnDurationMs =
                turn.userEvent && turn.assistantFinal
                  ? Math.max(0, turn.assistantFinal.createdAt - turn.userEvent.createdAt)
                  : 0;
              const cacheHitPct = turn.usage
                ? computeCacheHitPercent(turn.usage.inputTokens, turn.usage.cachedTokens)
                : 0;
              const isHighlighted = flashedTurn === turn.turnIndex;
              const isEditingThisTurn = editingTurn?.turnIndex === turn.turnIndex;

              return (
                <div
                  key={`${session.id}:${turn.turnIndex}`}
                  data-turn-index={turn.turnIndex}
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
                  {/* Structured Child Report Events (new backend `child_report` kind — P0-11) */}
                  {turn.childReports.map((cr, idx) => (
                    <ChildReportCard
                      key={`${cr.eventId}_${idx}`}
                      report={cr}
                      theme={theme}
                      onOpenChildSession={(cid) => onOpenInspector("child", { childSessionId: cid })}
                    />
                  ))}

                  {/* Historical `[CHILD_REPORT from ...]` previously stored as `user_msg` (P0-11) */}
                  {turn.userEvent && legacyChildReport?.isChildReport ? (
                    legacyChildReport.reports.map((rep, idx) => (
                      <ChildReportCard
                        key={`${turn.userEvent!.eventId}_legacy_${idx}`}
                        report={{
                          eventId: `${turn.userEvent!.eventId}_${idx}`,
                          botName: rep.botName,
                          childSessionId: rep.childSessionId,
                          status: rep.status,
                          body: rep.body,
                        }}
                        theme={theme}
                        onOpenChildSession={(cid) => onOpenInspector("child", { childSessionId: cid })}
                      />
                    ))
                  ) : turn.userEvent && parsedChannel ? (
                    /* Clean Human User Bubble */
                    <div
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
                      {parsedChannel.isWrapped && parsedChannel.channelLabel && (
                        <div style={{ marginBottom: 6, display: "flex", alignItems: "center", gap: 6 }}>
                          <span className="ui-badge ui-badge-accent">{parsedChannel.channelLabel}</span>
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
                              disabled={!editingTurn.text.trim() || sending}
                              onClick={() =>
                                void handleRollbackAndResend(
                                  turn.turnIndex,
                                  editingTurn.text,
                                  "编辑重发",
                                )
                              }
                            >
                              回退并重发
                            </button>
                          </div>
                        </div>
                      ) : (
                        <>
                          <div style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", fontSize: 14, lineHeight: 1.6 }}>
                            {parsedChannel.body}
                          </div>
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
                          onClick={() => void handleCopyText(`u_${turn.turnIndex}`, parsedChannel.body)}
                          title="复制提问"
                        >
                          {copiedKey === `u_${turn.turnIndex}` ? <Check size={11} /> : <Copy size={11} />}
                        </button>
                        {!isRunning && !isEditingThisTurn && (
                          <button
                            type="button"
                            className="ui-btn ui-btn-ghost ui-btn-xs"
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

                  {/* Persisted Collapsible Thinking */}
                  {turn.thinkingText && (
                    <ThinkingBlock text={turn.thinkingText} durationMs={turn.thinkingDurationMs} />
                  )}

                  {/* Grouped Tool Execution Timeline */}
                  <ToolTimelineGroup tools={turn.tools} />

                  {/* Inline Cross-Bot Delegation Sub-Cards */}
                  {turn.delegations.map((child) => {
                    const childBot = botById.get(child.botId);
                    const childNode = nodeById.get(child.nodeId);
                    const dotClass =
                      child.status === "running"
                        ? "running"
                        : child.status === "awaiting_approval"
                          ? "warn"
                          : child.status === "cancelled" || child.status === "failed"
                            ? "offline"
                            : "online";
                    return (
                      <div
                        key={child.id}
                        style={{
                          border: "1px solid var(--border-hairline)",
                          borderRadius: 11,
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
                            <span className={`status-dot ${dotClass}`} />
                            <Sparkles size={13} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
                            <span style={{ whiteSpace: "nowrap" }}>
                              跨机委派 · {childBot?.name ?? child.botId}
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
                          onClick={() => onOpenInspector("child", { childSessionId: child.id })}
                        >
                          查看子会话
                        </button>
                      </div>
                    );
                  })}

                  {/* Inline L2 Approval Cards (strictly disabled & muted when cancelled — P0-11) */}
                  {turn.approvals.map((appr) => {
                    const isCancelled = Boolean(
                      appr.cancelled ||
                        appr.resolvedDecision === "cancelled" ||
                        turn.cancelled ||
                        session.status === "cancelled",
                    );
                    const isPending = !appr.resolvedDecision && !isCancelled;
                    const decisionLabel = isCancelled
                      ? "已中止（失效）"
                      : appr.resolvedDecision === "allow_once"
                        ? "已允许（本次）"
                        : appr.resolvedDecision === "allow_session"
                          ? "已允许（本会话）"
                          : appr.resolvedDecision === "reject"
                            ? "已拒绝"
                            : appr.resolvedDecision;

                    return (
                      <div
                        key={appr.approvalId}
                        data-testid="approval-card"
                        data-cancelled={isCancelled ? "true" : "false"}
                        style={{
                          border: `1px solid ${isPending ? "var(--status-warn)" : "var(--border-hairline)"}`,
                          borderRadius: 11,
                          padding: "11px 14px",
                          background: isPending ? "var(--status-warn-bg)" : "var(--bg-subtle)",
                          opacity: isCancelled ? 0.72 : 1,
                          display: "flex",
                          flexDirection: "column",
                          gap: 8,
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 7, fontWeight: 600, fontSize: 13 }}>
                            <ShieldAlert
                              size={15}
                              color={isPending ? "var(--status-warn)" : "var(--text-muted)"}
                              style={{ flexShrink: 0 }}
                            />
                            <span>L2 人工审批 · {appr.toolName}</span>
                          </span>
                          {isPending ? (
                            <span className="ui-badge ui-badge-warn">等待确认</span>
                          ) : (
                            <span className="ui-badge">{decisionLabel}</span>
                          )}
                        </div>
                        {appr.summary && (
                          <div style={{ fontSize: 12.5, color: isCancelled ? "var(--text-muted)" : "var(--text-primary)" }}>
                            {appr.summary}
                          </div>
                        )}
                        {appr.commandPreview && (
                          <pre
                            className="mono"
                            style={{
                              margin: 0,
                              padding: "7px 10px",
                              borderRadius: 7,
                              background: "var(--bg-surface)",
                              border: "1px solid var(--border-hairline)",
                              fontSize: 12,
                              overflowX: "auto",
                            }}
                          >
                            {appr.commandPreview}
                          </pre>
                        )}
                        {isPending && (
                          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                            <button
                              type="button"
                              className="ui-btn ui-btn-primary ui-btn-sm"
                              onClick={() => void handleResolveApproval(appr.approvalId, "allow_once")}
                            >
                              仅本次允许
                            </button>
                            <button
                              type="button"
                              className="ui-btn ui-btn-sm"
                              onClick={() => void handleResolveApproval(appr.approvalId, "allow_session")}
                            >
                              本会话允许
                            </button>
                            <button
                              type="button"
                              className="ui-btn ui-btn-danger ui-btn-sm"
                              onClick={() => void handleResolveApproval(appr.approvalId, "reject")}
                            >
                              拒绝
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}

                  {/* Assistant Final Markdown Response with Bot Identity, Timestamps, Retry & Telemetry (P1-07) */}
                  {turn.assistantFinal && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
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
                          {bot?.name ?? session.botId}
                        </span>
                        {turn.assistantFinal.createdAt > 0 && (
                          <span className="mono" style={{ fontSize: 11 }}>
                            {formatClockTime(turn.assistantFinal.createdAt)}
                          </span>
                        )}
                        {turnDurationMs > 0 && (
                          <span className="mono" style={{ fontSize: 11 }}>
                            · 耗时 {formatDurationMs(turnDurationMs)}
                          </span>
                        )}
                      </div>

                      <MarkdownRenderer
                        content={turn.assistantFinal.finalText}
                        eventId={turn.assistantFinal.eventId}
                        theme={theme}
                      />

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
                            borderRadius: 9,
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
                            <button
                              type="button"
                              className="ui-btn ui-btn-xs"
                              disabled={rollingBackTurn === turn.checkpoint.turnIndex}
                              onClick={() => void handleInlineRollback(turn.checkpoint!)}
                            >
                              <RotateCcw size={12} />
                              <span>
                                {rollingBackTurn === turn.checkpoint.turnIndex ? "回滚中..." : "从此轮回滚"}
                              </span>
                            </button>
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
                            void handleCopyText(`a_${turn.turnIndex}`, turn.assistantFinal!.finalText)
                          }
                        >
                          {copiedKey === `a_${turn.turnIndex}` ? <Check size={12} /> : <Copy size={12} />}
                          <span>{copiedKey === `a_${turn.turnIndex}` ? "已复制" : "复制"}</span>
                        </button>

                        {!isRunning && parsedChannel && (
                          <button
                            type="button"
                            className="ui-btn ui-btn-ghost ui-btn-xs"
                            disabled={sending}
                            onClick={() =>
                              void handleRollbackAndResend(turn.turnIndex, parsedChannel.body, "重试")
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
                        borderRadius: 9,
                        background: "var(--bg-subtle)",
                        border: "1px solid var(--border-hairline)",
                        color: "var(--text-muted)",
                        fontSize: 12.5,
                        alignSelf: "flex-start",
                      }}
                    >
                      <OctagonX size={13} />
                      <span>本轮执行已中止</span>
                      {!isRunning && parsedChannel && (
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          onClick={() =>
                            void handleRollbackAndResend(turn.turnIndex, parsedChannel.body, "重试")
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
                      {!isRunning && parsedChannel && (
                        <button
                          type="button"
                          className="ui-btn ui-btn-xs"
                          onClick={() =>
                            void handleRollbackAndResend(turn.turnIndex, parsedChannel.body, "重试")
                          }
                        >
                          <RefreshCw size={11} />
                          <span>重试</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}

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

            {/* Live Streaming Output */}
            {(liveThinking || liveText || isRunning) && (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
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
                  {runningElapsedMs > 0 && (
                    <span className="mono" style={{ fontSize: 11 }}>
                      已用时 {formatDurationMs(runningElapsedMs)}
                    </span>
                  )}
                </div>
                {liveThinking && (
                  <ThinkingBlock text={liveThinking} durationMs={thinkingElapsedMs} live={true} />
                )}
                {liveText ? (
                  <MarkdownRenderer
                    content={liveText}
                    eventId={`live_${session.id}`}
                    streaming={true}
                    theme={theme}
                  />
                ) : (
                  !liveThinking && (
                    <div
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 8,
                        color: "var(--text-muted)",
                        fontSize: 13,
                      }}
                    >
                      <Loader2 size={14} className="animate-spin" color="var(--accent-primary)" />
                      <span>{bot?.name ?? "Agent"} 正在处理任务…</span>
                    </div>
                  )
                )}
              </div>
            )}
          </div>
        </div>

        {/* Floating Scroll-to-Bottom Button with soft frosted gradient backdrop (P2-4) */}
        {showScrollBottomBtn && (
          <div
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              bottom: 0,
              padding: "22px 0 10px",
              display: "flex",
              justifyContent: "center",
              background: "linear-gradient(to top, var(--bg-canvas) 45%, transparent)",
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

      {/* Floating Pill Smart Composer */}
      <div style={{ padding: "8px 16px 14px", flexShrink: 0 }}>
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
                      borderRadius: 8,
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
                isRunning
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

            {/* Compact Control Bar */}
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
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
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  onClick={() => fileInputRef.current?.click()}
                  title={`上传截图或附件（支持 ${pasteShortcutLabel} 直接粘贴）`}
                >
                  <Paperclip size={13} />
                </button>

                {/* Real Provider Model Selector (P1-08) */}
                <DropdownMenu.Root>
                  <DropdownMenu.Trigger asChild>
                    <button type="button" className="ui-btn ui-btn-ghost ui-btn-xs mono" title="热切换当前会话模型">
                      <span>{session.model}</span>
                      <ChevronDown size={11} />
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
                    <button type="button" className="ui-btn ui-btn-ghost ui-btn-xs" title="推理强度 Effort">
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
                    >
                      <span>{permissionLevel === "L0" ? "L0 只读" : "L1 可读写"}</span>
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

              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                {isRunning && (
                  <button
                    type="button"
                    className="ui-btn ui-btn-danger ui-btn-sm"
                    onClick={() => void handleCancel()}
                    title="原子中止当前会话及子任务"
                  >
                    <OctagonX size={14} />
                    <span>停止</span>
                  </button>
                )}

                <button
                  id="send-turn-btn"
                  type="button"
                  className="ui-btn ui-btn-primary ui-btn-sm"
                  disabled={sending || (!prompt.trim() && attachments.length === 0)}
                  onClick={() => void handleSendOrSteer()}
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
