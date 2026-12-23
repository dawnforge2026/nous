import { useEffect, useMemo, useRef, useState } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { StickToBottom, useStickToBottomContext } from "use-stick-to-bottom";
import { toast } from "sonner";
import {
  ArrowDown,
  ArrowUp,
  BookOpen,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  FolderGit2,
  GitBranch,
  GitCompare,
  Globe,
  Info,
  Loader2,
  OctagonX,
  Paperclip,
  Pencil,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Terminal,
  Wrench,
  X,
  Zap,
} from "lucide-react";
import {
  formatCompactNumber,
  formatPlatformShort,
  hubFetch,
  uploadArtifact,
  type BotSummary,
  type DurableEventRecord,
  type NodeSummary,
  type ProjectSummary,
  type SessionSummary,
  type UploadedArtifactRef,
} from "../lib/api.js";
import {
  buildConversationTimeline,
  type CheckpointSummary,
  type ConversationTurn,
  type ToolExecutionStep,
} from "../lib/chat-stream.js";
import { subscribeNativeFileDrop } from "../lib/tauri-bridge.js";
import { MarkdownRenderer } from "./MarkdownRenderer.js";

interface ConversationStageProps {
  hubUrl: string;
  session: SessionSummary;
  bot: BotSummary | null;
  node: NodeSummary | null;
  project: ProjectSummary | null;
  bots: BotSummary[];
  nodes: NodeSummary[];
  childSessions: SessionSummary[];
  liveText: string;
  liveThinking: string;
  eventTick: number;
  onRefresh: () => void;
  onOpenInspector: (tab: "diff" | "child" | "terminal" | "info", ctx?: {
    fromRef?: string;
    toRef?: string;
    turnIndex?: number;
    childSessionId?: string;
  }) => void;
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

function ScrollToBottomFloatingBtn() {
  const { isAtBottom, scrollToBottom } = useStickToBottomContext();
  if (isAtBottom) return null;
  return (
    <button
      type="button"
      className="ui-btn ui-btn-sm"
      onClick={() => void scrollToBottom()}
      style={{
        position: "absolute",
        bottom: 14,
        left: "50%",
        transform: "translateX(-50%)",
        boxShadow: "var(--shadow-sm)",
        borderRadius: 999,
        zIndex: 10,
      }}
    >
      <ArrowDown size={13} />
      <span>回到底部</span>
    </button>
  );
}

function ToolCategoryIcon({ category }: { category: ToolExecutionStep["category"] }) {
  switch (category) {
    case "read":
      return <BookOpen size={13} />;
    case "edit":
      return <FileCode2 size={13} />;
    case "exec":
      return <Terminal size={13} />;
    case "delegate":
      return <Sparkles size={13} />;
    case "browser":
      return <Globe size={13} />;
    case "knowledge":
      return <Brain size={13} />;
    default:
      return <Wrench size={13} />;
  }
}

function ToolTimelineGroup({ tools }: { tools: ToolExecutionStep[] }) {
  const [groupOpen, setGroupOpen] = useState(false);
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>({});

  if (tools.length === 0) return null;

  const totalMs = tools.reduce((acc, t) => acc + (t.durationMs ?? 0), 0);
  const runningStep = tools.find((t) => t.status === "running");
  const errorCount = tools.filter((t) => t.status === "error").length;
  const distinctNames = [...new Set(tools.map((t) => t.name))].slice(0, 3).join(", ");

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
        <span style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 }}>
          {runningStep ? (
            <Loader2 size={13} className="animate-spin" color="var(--accent-primary)" />
          ) : (
            <Check size={13} color={errorCount > 0 ? "var(--status-warn)" : "var(--status-ok)"} />
          )}
          <span style={{ fontWeight: 500, color: "var(--text-primary)" }}>
            {runningStep
              ? `正在执行 · ${runningStep.label}`
              : `已执行 ${tools.length} 步工具${totalMs > 0 ? ` · ${(totalMs / 1000).toFixed(totalMs >= 1000 ? 1 : 2)}s` : ""}`}
          </span>
          <span
            className="mono"
            style={{
              fontSize: 11,
              color: "var(--text-muted)",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            [{distinctNames}]
          </span>
          {errorCount > 0 && <span className="ui-badge ui-badge-danger">{errorCount} 报错</span>}
        </span>
        {groupOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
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
            return (
              <div
                key={step.id}
                style={{
                  borderBottom: "1px solid var(--border-hairline)",
                }}
              >
                <button
                  type="button"
                  onClick={() => setExpandedSteps((prev) => ({ ...prev, [step.id]: !prev[step.id] }))}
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
                    color: "var(--text-primary)",
                    textAlign: "left",
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                    <ToolCategoryIcon category={step.category} />
                    <span style={{ fontWeight: 500, flexShrink: 0 }}>{step.label}</span>
                    {step.detail && (
                      <span
                        className="mono"
                        style={{
                          fontSize: 11,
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
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                    {step.durationMs !== undefined && (
                      <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                        {step.durationMs}ms
                      </span>
                    )}
                    {step.isError && <span className="ui-badge ui-badge-danger">error</span>}
                    {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  </span>
                </button>
                {open && (
                  <div style={{ padding: "0 12px 10px", display: "flex", flexDirection: "column", gap: 8 }}>
                    {step.input !== undefined && (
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
                            maxHeight: 200,
                          }}
                        >
                          {typeof step.input === "string" ? step.input : JSON.stringify(step.input, null, 2)}
                        </pre>
                      </div>
                    )}
                    {step.output !== undefined && (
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
                            maxHeight: 240,
                            whiteSpace: "pre-wrap",
                            wordBreak: "break-word",
                          }}
                        >
                          {step.output.length > 4000 ? `${step.output.slice(0, 4000)}\n…(已截断)` : step.output}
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
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <Brain size={13} color={live ? "var(--accent-primary)" : "var(--text-muted)"} />
          <span style={{ fontWeight: 500 }}>{label}</span>
        </span>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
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

export function ConversationStage({
  hubUrl,
  session,
  bot,
  node,
  project,
  bots,
  nodes,
  childSessions,
  liveText,
  liveThinking,
  eventTick,
  onRefresh,
  onOpenInspector,
  onCreateNewSessionForBot,
}: ConversationStageProps) {
  const [events, setEvents] = useState<DurableEventRecord[]>([]);
  const [draftsBySession, setDraftsBySession] = useState<Record<string, string>>({});
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [permissionLevel, setPermissionLevel] = useState<"L0" | "L1" | "L2">(
    (bot?.permissionPolicy as "L0" | "L1" | "L2") ?? "L1",
  );
  const [optimisticMsg, setOptimisticMsg] = useState<{ text: string; createdAt: number } | null>(null);
  const [sending, setSending] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(session.title ?? "");
  const [customModelInput, setCustomModelInput] = useState(session.model);
  const [copiedTurn, setCopiedTurn] = useState<number | null>(null);
  const [thinkingElapsedMs, setThinkingElapsedMs] = useState<number>(0);
  const [rollingBackTurn, setRollingBackTurn] = useState<number | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const thinkingStartRef = useRef<number | null>(null);

  const prompt = draftsBySession[session.id] ?? "";
  const setPrompt = (val: string) =>
    setDraftsBySession((prev) => ({
      ...prev,
      [session.id]: val,
    }));

  const isRunning = session.status === "running" || session.status === "checkpointing";
  const effectiveCwd = session.worktreePath || project?.repoPath || bot?.homeDir || "";

  useEffect(() => {
    setTitleDraft(session.title ?? "");
    setCustomModelInput(session.model);
    setOptimisticMsg(null);
    setAttachments([]);
    if (bot?.permissionPolicy === "L0" || bot?.permissionPolicy === "L1" || bot?.permissionPolicy === "L2") {
      setPermissionLevel(bot.permissionPolicy);
    }
  }, [session.id, session.title, session.model, bot?.permissionPolicy]);

  // Load durable events for active session
  useEffect(() => {
    let cancelled = false;
    void hubFetch<{ events: DurableEventRecord[] }>(
      hubUrl,
      `/api/v1/sessions/${encodeURIComponent(session.id)}/events?tail=300`,
    )
      .then((res) => {
        if (!cancelled) {
          setEvents(res.events);
          setOptimisticMsg((curr) => {
            if (!curr) return null;
            const matched = res.events.some(
              (e) => e.kind === "user_msg" && String(e.payload.text ?? "").trim() === curr.text.trim(),
            );
            return matched ? null : curr;
          });
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [hubUrl, session.id, eventTick]);

  // Track live thinking timer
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

  // Subscribe to Tauri native drag-and-drop real OS paths
  useEffect(() => {
    return subscribeNativeFileDrop((paths) => {
      setAttachments((prev) => [
        ...prev,
        ...paths.map((p) => ({
          id: `path_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          kind: "local_path" as const,
          label: p.split(/[\\/]/).pop() || p,
          localPath: p,
        })),
      ]);
      toast.success(`已附加 ${paths.length} 个本地文件路径`);
    });
  }, []);

  // Auto-grow textarea height smoothly
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(200, Math.max(44, el.scrollHeight))}px`;
  }, [prompt]);

  const turns = useMemo(
    () => buildConversationTimeline(events, childSessions),
    [events, childSessions],
  );

  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  const modelPresets = useMemo(() => {
    const set = new Set<string>([session.model]);
    if (bot?.defaultModel) set.add(bot.defaultModel);
    for (const b of bots) {
      if (b.defaultModel) set.add(b.defaultModel);
    }
    return [...set].filter(Boolean);
  }, [session.model, bot?.defaultModel, bots]);

  async function handleUploadFiles(files: FileList | File[]) {
    const list = Array.from(files);
    for (const file of list) {
      try {
        const uploaded = await uploadArtifact(hubUrl, file, {
          filename: file.name,
          sessionId: session.id,
        });
        const previewUrl = file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined;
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

  async function handleSendOrSteer() {
    const rawText = prompt.trim();
    const localPaths = attachments.filter((a) => a.kind === "local_path" && a.localPath).map((a) => a.localPath!);
    const artifactRefs = attachments.filter((a) => a.kind === "artifact" && a.artifact).map((a) => a.artifact!);

    if (!rawText && localPaths.length === 0 && artifactRefs.length === 0) return;

    // Built-in client slash commands
    if (rawText === "/new" && bot) {
      setPrompt("");
      onCreateNewSessionForBot(bot.id);
      return;
    }
    if (rawText === "/diff") {
      setPrompt("");
      onOpenInspector("diff");
      return;
    }
    if (rawText === "/terminal" || rawText === "/term") {
      setPrompt("");
      onOpenInspector("terminal");
      return;
    }

    const composedText =
      localPaths.length > 0
        ? [rawText, ...localPaths.map((p) => `[本地文件] ${p}`)].filter(Boolean).join("\n")
        : rawText || "请查看附加的文件/截图。";

    setSending(true);
    try {
      if (isRunning) {
        // Running-state smart switch: Live Steer!
        const res = await hubFetch<{ ok: boolean; mode?: string }>(
          hubUrl,
          `/api/v1/sessions/${encodeURIComponent(session.id)}/steer`,
          {
            method: "POST",
            body: JSON.stringify({ text: composedText }),
          },
        );
        if (res.ok) {
          setPrompt("");
          setAttachments([]);
          toast.success("已发送运行中实时纠偏指令 (Live Steer)");
          onRefresh();
          return;
        }
      }

      setOptimisticMsg({ text: composedText, createdAt: Date.now() });
      setPrompt("");
      setAttachments([]);

      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(session.id)}/turns`, {
        method: "POST",
        headers: {
          "x-caller-id": "nous-cockpit",
          "idempotency-key": `cockpit_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        },
        body: JSON.stringify({
          userPrompt: composedText,
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
          permissionLevel,
          ...(artifactRefs.length > 0 ? { artifacts: artifactRefs } : {}),
        }),
      });
      onRefresh();
    } catch (err) {
      setOptimisticMsg(null);
      setPrompt(rawText);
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
        decision === "reject" ? "已拒绝该 L2 操作" : decision === "allow_session" ? "已批准（本会话生效）" : "已批准（仅本次）",
      );
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "审批处理失败");
    }
  }

  async function handleInlineRollback(cp: CheckpointSummary) {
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

  async function handleCopyMarkdown(turnIndex: number, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedTurn(turnIndex);
      window.setTimeout(() => setCopiedTurn(null), 1500);
    } catch {
      toast.error("复制失败");
    }
  }

  const displayTitle = session.title || `${bot?.name ?? "Bot"} · 新对话`;
  const showSlashHints = prompt.startsWith("/") && !prompt.includes(" ") && prompt.length < 14;

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", minWidth: 0, background: "var(--bg-canvas)" }}>
      {/* Clean Contextual Header */}
      <header
        style={{
          minHeight: 54,
          padding: "6px 14px",
          borderBottom: "1px solid var(--border-hairline)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          flexShrink: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flex: 1 }}>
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

          <div style={{ minWidth: 0, flex: 1, overflow: "hidden" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
              {editingTitle ? (
                <input
                  className="ui-input"
                  style={{ height: 26, fontSize: 13.5, fontWeight: 600, maxWidth: 320, padding: "2px 8px" }}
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
                    lineHeight: 1.3,
                  }}
                >
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {displayTitle}
                  </span>
                  <Pencil size={11} color="var(--text-faint)" style={{ flexShrink: 0 }} />
                </button>
              )}

              {isRunning && <span className="ui-badge ui-badge-accent" style={{ flexShrink: 0 }}>执行中</span>}
              {session.status === "awaiting_approval" && (
                <span className="ui-badge ui-badge-warn" style={{ flexShrink: 0 }}>待审批</span>
              )}
            </div>

            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                fontSize: 11.5,
                lineHeight: 1.3,
                color: "var(--text-muted)",
                marginTop: 2,
                whiteSpace: "nowrap",
                overflow: "hidden",
                minWidth: 0,
              }}
            >
              <span style={{ flexShrink: 0 }}>{bot?.name ?? session.botId}</span>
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
                <span className={`status-dot ${node?.status === "online" ? "online" : "offline"}`} style={{ flexShrink: 0 }} />
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {node?.name ?? session.nodeId}
                  {node ? ` (${formatPlatformShort(node.platform)})` : ""}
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
                    <GitBranch size={11} style={{ flexShrink: 0 }} />
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {session.branchName}
                    </span>
                  </span>
                </>
              )}
            </div>
          </div>
        </div>

        {/* Right Inspector Context Toggles */}
        <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
          {session.worktreePath && (
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-sm"
              onClick={() => onOpenInspector("diff")}
              title="查看代码变更 Diff 与时光机"
            >
              <GitCompare size={14} />
              <span className="hidden sm:inline">Diff</span>
            </button>
          )}
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-sm"
            onClick={() => onOpenInspector("terminal")}
            title="打开当前节点持久终端"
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

      {/* Scrollable Conversation Stream with StickToBottom */}
      <div style={{ flex: 1, minHeight: 0, position: "relative" }}>
        <StickToBottom className="h-full overflow-y-auto" resize="smooth" initial="instant">
          <StickToBottom.Content className="px-4 py-6">
            <div style={{ maxWidth: 780, margin: "0 auto", display: "flex", flexDirection: "column", gap: 22 }}>
              {/* Empty state welcome */}
              {turns.length === 0 && !optimisticMsg && !liveText && !liveThinking && (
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
                    运行于 <strong>{node?.name ?? session.nodeId}</strong>
                    {project ? ` · 项目 ${project.name}` : ""}
                    {session.branchName ? ` (${session.branchName})` : ""}
                    。支持直接粘贴截图、拖拽文件、运行中插话纠偏与每轮代码 Diff 回滚。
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
              )}

              {/* Structured Turns */}
              {turns.map((turn: ConversationTurn) => (
                <div key={turn.turnIndex} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  {/* User Message */}
                  {turn.userEvent && (
                    <div
                      style={{
                        alignSelf: "flex-end",
                        maxWidth: "88%",
                        background: "var(--bg-user-bubble)",
                        border: "1px solid var(--border-hairline)",
                        borderRadius: "14px 14px 4px 14px",
                        padding: "10px 14px",
                      }}
                    >
                      <div style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", fontSize: 14, lineHeight: 1.6 }}>
                        {turn.userEvent.text}
                      </div>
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
                          marginTop: 5,
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "flex-end",
                          gap: 8,
                          fontSize: 11,
                          color: "var(--text-faint)",
                        }}
                      >
                        <span>第 {turn.turnIndex} 轮</span>
                        <span className="mono">{turn.userEvent.permissionLevel}</span>
                      </div>
                    </div>
                  )}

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
                      <Zap size={12} />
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
                        }}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 13, fontWeight: 600 }}>
                            <span className={`status-dot ${dotClass}`} />
                            <Sparkles size={13} color="var(--accent-primary)" />
                            <span>跨机委派 · {childBot?.name ?? child.botId}</span>
                            <span className="ui-badge">
                              {childNode?.name ?? child.nodeId}
                              {childNode ? ` · ${formatPlatformShort(childNode.platform)}` : ""}
                            </span>
                          </div>
                          <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 3 }}>
                            {child.title || child.id} · {child.turnCount} 轮 ·{" "}
                            {formatCompactNumber(child.totalInputTokens + child.totalOutputTokens)} tokens
                          </div>
                        </div>
                        <button
                          type="button"
                          className="ui-btn ui-btn-xs"
                          onClick={() => onOpenInspector("child", { childSessionId: child.id })}
                        >
                          查看子会话
                        </button>
                      </div>
                    );
                  })}

                  {/* Inline L2 Approval Cards */}
                  {turn.approvals.map((appr) => {
                    const isPending = !appr.resolvedDecision;
                    return (
                      <div
                        key={appr.approvalId}
                        style={{
                          border: `1px solid ${isPending ? "var(--status-warn)" : "var(--border-hairline)"}`,
                          borderRadius: 11,
                          padding: "11px 14px",
                          background: isPending ? "var(--status-warn-bg)" : "var(--bg-subtle)",
                          display: "flex",
                          flexDirection: "column",
                          gap: 8,
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 7, fontWeight: 600, fontSize: 13 }}>
                            <ShieldAlert size={15} color={isPending ? "var(--status-warn)" : "var(--text-muted)"} />
                            <span>L2 人工审批 · {appr.toolName}</span>
                          </span>
                          {appr.resolvedDecision ? (
                            <span className="ui-badge">{appr.resolvedDecision}</span>
                          ) : (
                            <span className="ui-badge ui-badge-warn">等待确认</span>
                          )}
                        </div>
                        {appr.summary && <div style={{ fontSize: 12.5, color: "var(--text-primary)" }}>{appr.summary}</div>}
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

                  {/* Assistant Final Markdown Response */}
                  {turn.assistantFinal && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      <MarkdownRenderer
                        content={turn.assistantFinal.finalText}
                        eventId={turn.assistantFinal.eventId}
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
                          <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                            <FolderGit2 size={14} color="var(--accent-teal)" />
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

                      {/* Subtle Turn Telemetry & Copy Bar */}
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 10,
                          fontSize: 11.5,
                          color: "var(--text-faint)",
                        }}
                      >
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          onClick={() =>
                            void handleCopyMarkdown(turn.turnIndex, turn.assistantFinal!.finalText)
                          }
                        >
                          {copiedTurn === turn.turnIndex ? <Check size={12} /> : <Copy size={12} />}
                          <span>{copiedTurn === turn.turnIndex ? "已复制" : "复制"}</span>
                        </button>
                        {turn.usage && (
                          <span className="mono">
                            {formatCompactNumber(turn.usage.inputTokens)} in ·{" "}
                            {formatCompactNumber(turn.usage.outputTokens)} out
                            {turn.usage.inputTokens > 0 && turn.usage.cachedTokens > 0
                              ? ` · 缓存 ${Math.round((turn.usage.cachedTokens / turn.usage.inputTokens) * 100)}%`
                              : ""}
                          </span>
                        )}
                      </div>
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
                      }}
                    >
                      <strong>执行异常 ({turn.error.code})：</strong>
                      {turn.error.message}
                    </div>
                  )}
                </div>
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

              {/* Live Streaming Output */}
              {(liveThinking || liveText || isRunning) && (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  {liveThinking && (
                    <ThinkingBlock text={liveThinking} durationMs={thinkingElapsedMs} live={true} />
                  )}
                  {liveText ? (
                    <MarkdownRenderer content={liveText} eventId={`live_${session.id}`} streaming={true} />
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
          </StickToBottom.Content>
          <ScrollToBottomFloatingBtn />
        </StickToBottom>
      </div>

      {/* Floating Pill Smart Composer */}
      <div style={{ padding: "8px 16px 14px", flexShrink: 0 }}>
        <div style={{ maxWidth: 780, margin: "0 auto", position: "relative" }}>
          {/* Slash Command Quick Hints */}
          {showSlashHints && (
            <div
              className="radix-menu"
              style={{
                position: "absolute",
                bottom: "calc(100% + 6px)",
                left: 0,
                width: 280,
              }}
            >
              {[
                { cmd: "/new", desc: "为当前 Bot 开启新会话" },
                { cmd: "/diff", desc: "在右侧打开代码 Diff 抽屉" },
                { cmd: "/terminal", desc: "在右侧打开节点持久终端" },
              ]
                .filter((item) => item.cmd.startsWith(prompt.toLowerCase()))
                .map((item) => (
                  <button
                    key={item.cmd}
                    type="button"
                    className="radix-menu-item"
                    style={{ width: "100%", border: "none", background: "transparent" }}
                    onClick={() => {
                      setPrompt(item.cmd);
                      textareaRef.current?.focus();
                    }}
                  >
                    <span className="mono" style={{ fontWeight: 600 }}>
                      {item.cmd}
                    </span>
                    <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>{item.desc}</span>
                  </button>
                ))}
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
                    <span style={{ maxWidth: 180, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {att.label}
                    </span>
                    <button
                      type="button"
                      onClick={() => setAttachments((prev) => prev.filter((x) => x.id !== att.id))}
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

            <textarea
              ref={textareaRef}
              id="turn-prompt-input"
              rows={1}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onPaste={handlePaste}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void handleSendOrSteer();
                }
              }}
              placeholder={
                isRunning
                  ? "任务运行中 · 输入内容回车可直接中途插话纠偏 (Live Steer)..."
                  : "输入指令、Cmd+V 粘贴截图或拖拽文件（Enter 发送，Shift+Enter 换行）..."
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
                  title="上传截图或附件（支持 Cmd+V 直接粘贴）"
                >
                  <Paperclip size={13} />
                </button>

                {/* Model Selector */}
                <DropdownMenu.Root>
                  <DropdownMenu.Trigger asChild>
                    <button type="button" className="ui-btn ui-btn-ghost ui-btn-xs mono" title="热切换当前会话模型">
                      <span>{session.model}</span>
                      <ChevronDown size={11} />
                    </button>
                  </DropdownMenu.Trigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.Content className="radix-menu" side="top" align="start" sideOffset={6}>
                      {modelPresets.map((m) => (
                        <DropdownMenu.Item
                          key={m}
                          className="radix-menu-item mono"
                          onSelect={() => void handleSwitchModel(m)}
                        >
                          <span>{m}</span>
                          {m === session.model && <Check size={12} color="var(--accent-primary)" />}
                        </DropdownMenu.Item>
                      ))}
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

                {/* Permission Selector */}
                <DropdownMenu.Root>
                  <DropdownMenu.Trigger asChild>
                    <button type="button" className="ui-btn ui-btn-ghost ui-btn-xs mono" title="本次发送权限档位">
                      <span>{permissionLevel}</span>
                      <ChevronDown size={11} />
                    </button>
                  </DropdownMenu.Trigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.Content className="radix-menu" side="top" align="start" sideOffset={6}>
                      {(
                        [
                          ["L0", "L0 · 仅只读"],
                          ["L1", "L1 · 开发执行"],
                          ["L2", "L2 · 审批放行"],
                        ] as const
                      ).map(([lvl, label]) => (
                        <DropdownMenu.Item
                          key={lvl}
                          className="radix-menu-item"
                          onSelect={() => setPermissionLevel(lvl)}
                        >
                          <span>{label}</span>
                          {lvl === permissionLevel && <Check size={12} color="var(--accent-primary)" />}
                        </DropdownMenu.Item>
                      ))}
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
