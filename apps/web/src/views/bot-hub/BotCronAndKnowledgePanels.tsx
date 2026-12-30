import type React from "react";
import { lazy, Suspense, useMemo, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { toast } from "sonner";
import {
  AlertTriangle,
  Bookmark,
  Check,
  Copy,
  FileCode2,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Rocket,
  Save,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  formatByteSize,
  formatRelativeTime,
  hubFetch,
  type BotSummary,
  type CronJobRecord,
} from "../../lib/api.js";
import { useConfirm } from "../../components/ConfirmDialog.js";
import { dispatchOpenTemplateManager } from "../../lib/prompt-templates.js";
import {
  describeCronExpression,
  type CompiledKnowledgeContextResponse,
  type PromptLayerStats,
} from "./helpers.js";

const LazyBotKnowledgeEditor = lazy(() =>
  import("../../components/BotKnowledgeEditor.js").then((m) => ({ default: m.BotKnowledgeEditor })),
);

function BotKnowledgeSkeleton() {
  return (
    <div style={{ padding: 16, display: "flex", flexDirection: "column", gap: 10 }}>
      <div className="nous-skeleton" style={{ height: 28, width: "44%" }} />
      <div className="nous-skeleton" style={{ height: 280, width: "100%" }} />
    </div>
  );
}

export interface BotKnowledgePanelProps {
  hubUrl: string;
  bot: BotSummary;
  theme: "light" | "dark";
  onOpenPromptPreview: () => void;
  onDirtyChange: (dirty: boolean) => void;
}

export function BotKnowledgePanel({
  hubUrl,
  bot,
  theme,
  onOpenPromptPreview,
  onDirtyChange,
}: BotKnowledgePanelProps) {
  return (
    <div style={{ flex: 1, minHeight: 0, height: "100%", display: "flex", flexDirection: "column", gap: 8 }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          padding: "6px 10px",
          borderRadius: "var(--radius-sm)",
          border: "1px solid var(--border-hairline)",
          background: "var(--bg-subtle)",
          flexShrink: 0,
        }}
      >
        <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
          可在下方编辑 Bot 的 SOUL / INVARIANTS / Skills，或管理可复用的斜杠提示词模板。
        </span>
        <button
          type="button"
          data-testid="bothub-templates-btn"
          className="ui-btn ui-btn-subtle ui-btn-xs"
          onClick={() => dispatchOpenTemplateManager({ botId: bot.id })}
        >
          <Bookmark size={12} />
          <span>提示词模板</span>
        </button>
      </div>
      <div style={{ flex: 1, minHeight: 0 }}>
        <Suspense fallback={<BotKnowledgeSkeleton />}>
          <LazyBotKnowledgeEditor
            key={bot.id}
            hubUrl={hubUrl}
            botId={bot.id}
            theme={theme}
            enabledSkills={bot.enabledSkills}
            skillPacks={bot.skillPacks}
            onOpenPromptPreview={onOpenPromptPreview}
            onDirtyChange={onDirtyChange}
          />
        </Suspense>
      </div>
    </div>
  );
}

export interface BotCronTabProps {
  hubUrl: string;
  bot: BotSummary;
  cronJobs: CronJobRecord[];
  onOpenSession: (sessionId: string) => void;
  onRefresh: () => void;
}

export function BotCronTab({
  hubUrl,
  bot,
  cronJobs,
  onOpenSession,
  onRefresh,
}: BotCronTabProps) {
  const confirm = useConfirm();
  const [cronModalOpen, setCronModalOpen] = useState(false);
  const [editingCronId, setEditingCronId] = useState<string | null>(null);
  const [cronName, setCronName] = useState("");
  const [cronExpr, setCronExpr] = useState("30 9 * * 1-5");
  const [cronTimezone, setCronTimezone] = useState("Asia/Shanghai");
  const [cronCwd, setCronCwd] = useState(bot.homeDir);
  const [cronPrompt, setCronPrompt] = useState("");
  const [cronEnabled, setCronEnabled] = useState(true);
  const [cronBusy, setCronBusy] = useState(false);
  const [runningCronId, setRunningCronId] = useState<string | null>(null);
  const [expandedCronPrompts, setExpandedCronPrompts] = useState<Record<string, boolean>>({});
  const [botCronScope, setBotCronScope] = useState<"recurring" | "once">("recurring");

  const botRecurringCrons = useMemo(
    () => cronJobs.filter((j) => j.botId === bot.id && j.scheduleMode !== "once"),
    [cronJobs, bot.id],
  );
  const botActiveWakeups = useMemo(
    () =>
      cronJobs.filter(
        (j) => j.botId === bot.id && j.scheduleMode === "once" && j.enabled && !j.firedAt,
      ),
    [cronJobs, bot.id],
  );
  const botCrons = botCronScope === "once" ? botActiveWakeups : botRecurringCrons;

  function openCreateCronModal() {
    setEditingCronId(null);
    setCronName("");
    setCronExpr("30 9 * * 1-5");
    setCronTimezone("Asia/Shanghai");
    setCronCwd(bot.homeDir);
    setCronPrompt("");
    setCronEnabled(true);
    setCronModalOpen(true);
  }

  function openEditCronModal(job: CronJobRecord) {
    setEditingCronId(job.id);
    setCronName(job.name);
    setCronExpr(job.cronExpr);
    setCronTimezone(job.timezone || "Asia/Shanghai");
    setCronCwd(job.cwd || bot.homeDir);
    setCronPrompt(job.prompt || "");
    setCronEnabled(job.enabled);
    setCronModalOpen(true);
  }

  async function handleSubmitCronModal(e: React.FormEvent) {
    e.preventDefault();
    if (!cronName.trim() || !cronExpr.trim() || !cronPrompt.trim()) {
      toast.error("请填写定时任务名称、Cron 表达式和执行指令");
      return;
    }
    setCronBusy(true);
    try {
      if (editingCronId) {
        await hubFetch(hubUrl, `/api/v1/cron/${encodeURIComponent(editingCronId)}`, {
          method: "PATCH",
          body: JSON.stringify({
            name: cronName.trim(),
            cronExpr: cronExpr.trim(),
            timezone: cronTimezone.trim() || undefined,
            cwd: cronCwd.trim() || undefined,
            prompt: cronPrompt.trim(),
            enabled: cronEnabled,
          }),
        });
        toast.success("已更新定时任务");
      } else {
        await hubFetch(hubUrl, "/api/v1/cron", {
          method: "POST",
          body: JSON.stringify({
            name: cronName.trim(),
            cronExpr: cronExpr.trim(),
            timezone: cronTimezone.trim() || undefined,
            kind: "turn",
            botId: bot.id,
            cwd: cronCwd.trim() || bot.homeDir,
            prompt: cronPrompt.trim(),
            enabled: cronEnabled,
          }),
        });
        toast.success("已创建定时任务");
      }
      setCronModalOpen(false);
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : editingCronId ? "更新定时任务失败" : "创建定时任务失败");
    } finally {
      setCronBusy(false);
    }
  }

  async function handleToggleCron(job: CronJobRecord) {
    try {
      await hubFetch(hubUrl, `/api/v1/cron/${encodeURIComponent(job.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: !job.enabled }),
      });
      toast.success(job.enabled ? "已暂停定时任务" : "已启用定时任务");
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "更新定时任务失败");
    }
  }

  async function handleRunCronNow(job: CronJobRecord) {
    setRunningCronId(job.id);
    try {
      const res = await hubFetch<{ ok: boolean; sessionId?: string }>(
        hubUrl,
        `/api/v1/cron/${encodeURIComponent(job.id)}/run`,
        { method: "POST" },
      );
      toast.success(`已触发定时任务「${job.name}」试跑`);
      onRefresh();
      if (res.sessionId) {
        onOpenSession(res.sessionId);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "立即试跑失败");
    } finally {
      setRunningCronId(null);
    }
  }

  async function handleDeleteCron(job: CronJobRecord) {
    const ok = await confirm({
      title: `删除定时任务 "${job.name}"？`,
      description: "删除后将不再按计划自动调度执行。",
      detail: `${job.cronExpr} · ${describeCronExpression(job.cronExpr)}`,
      confirmLabel: "确认删除",
      variant: "danger",
    });
    if (!ok) return;
    try {
      await hubFetch(hubUrl, `/api/v1/cron/${encodeURIComponent(job.id)}`, { method: "DELETE" });
      toast.success("已删除定时任务");
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "删除失败");
    }
  }

  return (
    <>
      <div style={{ maxWidth: 840, width: "100%", margin: "0 auto", display: "flex", flexDirection: "column", gap: 14 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
          <div>
            <div style={{ fontSize: 14, fontWeight: 650 }}>
              {botCronScope === "once"
                ? `${bot.name} 的待触发一次性唤醒 (${botActiveWakeups.length})`
                : `${bot.name} 的定时任务 (${botRecurringCrons.length})`}
            </div>
            <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
              按计划自动向 {bot.name} 发送指令，支持手动试跑与即时启停。
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <div className="nous-segmented" role="group" aria-label="Bot 定时类型筛选">
              <button
                type="button"
                className="nous-segmented-btn"
                data-active={botCronScope === "recurring"}
                onClick={() => setBotCronScope("recurring")}
              >
                周期定时 ({botRecurringCrons.length})
              </button>
              <button
                type="button"
                className="nous-segmented-btn"
                data-active={botCronScope === "once"}
                onClick={() => setBotCronScope("once")}
              >
                一次性唤醒 ({botActiveWakeups.length})
              </button>
            </div>
            <button
              type="button"
              className="ui-btn ui-btn-primary ui-btn-sm"
              onClick={openCreateCronModal}
            >
              <Plus size={13} />
              <span>新建定时任务</span>
            </button>
          </div>
        </div>

        {botCrons.length === 0 ? (
          <div
            style={{
              padding: "36px 20px",
              borderRadius: "var(--radius-md)",
              border: "1px dashed var(--border-strong)",
              textAlign: "center",
              color: "var(--text-muted)",
              fontSize: 13,
            }}
          >
            该 Bot 暂无定时任务。点击右上角「新建定时任务」配置自动化巡检或日报。
          </div>
        ) : (
          botCrons.map((job) => {
            const promptText = job.prompt ?? "";
            const isLongPrompt = promptText.length > 120 || promptText.includes("\n");
            const isPromptExpanded = Boolean(expandedCronPrompts[job.id]);
            const isOnce = job.scheduleMode === "once";
            const humanSchedule = isOnce
              ? job.runAt
                ? `一次性唤醒 · ${new Date(job.runAt).toLocaleString()}`
                : "一次性唤醒"
              : describeCronExpression(job.cronExpr);

            return (
              <div
                key={job.id}
                className="nous-studio-card"
                style={{ padding: "13px 15px", gap: 8 }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    justifyContent: "space-between",
                    gap: 10,
                    flexWrap: "wrap",
                  }}
                >
                  <div style={{ minWidth: 0, flex: "1 1 240px" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                      <strong style={{ fontSize: 14 }}>{job.name}</strong>
                      <span className="ui-badge ui-badge-accent">{humanSchedule}</span>
                      {!isOnce && (
                        <span
                          className="ui-badge mono"
                          style={{
                            maxWidth: "100%",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                          }}
                        >
                          {job.cronExpr} · {job.timezone || "UTC"}
                        </span>
                      )}
                      <span className={`ui-badge ${job.enabled ? "ui-badge-ok" : ""}`}>
                        {isOnce && job.firedAt ? "已触发" : job.enabled ? "已启用" : "已暂停"}
                      </span>
                    </div>
                    <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 4 }}>
                      {job.lastRunAt
                        ? `上次执行：${formatRelativeTime(job.lastRunAt)}`
                        : "尚未触发过执行"}
                      {job.cwd ? ` · 目录：${job.cwd}` : ""}
                    </div>
                  </div>

                  <div style={{ display: "flex", gap: 6, flexShrink: 0, flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="ui-btn ui-btn-subtle ui-btn-xs"
                      disabled={runningCronId === job.id}
                      onClick={() => void handleRunCronNow(job)}
                      title="立即手动触发执行一次"
                    >
                      <Rocket size={11} />
                      <span>{runningCronId === job.id ? "触发中..." : "立即试跑"}</span>
                    </button>
                    <button
                      type="button"
                      className="ui-btn ui-btn-subtle ui-btn-xs"
                      onClick={() => openEditCronModal(job)}
                    >
                      <Pencil size={11} />
                      <span>编辑</span>
                    </button>
                    <button
                      type="button"
                      className="ui-btn ui-btn-subtle ui-btn-xs"
                      onClick={() => void handleToggleCron(job)}
                    >
                      {job.enabled ? <Pause size={11} /> : <Play size={11} />}
                      <span>{job.enabled ? "暂停" : "启用"}</span>
                    </button>
                    <button
                      type="button"
                      className="ui-btn ui-btn-danger-ghost ui-btn-xs"
                      onClick={() => void handleDeleteCron(job)}
                      aria-label={`删除定时任务 ${job.name}`}
                    >
                      <Trash2 size={11} />
                    </button>
                  </div>
                </div>

                {promptText && (
                  <div
                    style={{
                      padding: "8px 10px",
                      borderRadius: "var(--radius-sm)",
                      background: "var(--bg-subtle)",
                      fontSize: 12.5,
                      color: "var(--text-secondary)",
                      lineHeight: 1.55,
                    }}
                  >
                    <div
                      style={
                        !isPromptExpanded && isLongPrompt
                          ? {
                              display: "-webkit-box",
                              WebkitLineClamp: 2,
                              WebkitBoxOrient: "vertical",
                              overflow: "hidden",
                              whiteSpace: "pre-wrap",
                            }
                          : { whiteSpace: "pre-wrap", wordBreak: "break-word" }
                      }
                    >
                      {promptText}
                    </div>
                    {isLongPrompt && (
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-xs"
                        style={{ marginTop: 4, padding: "0 4px", height: 20 }}
                        onClick={() =>
                          setExpandedCronPrompts((prev) => ({ ...prev, [job.id]: !prev[job.id] }))
                        }
                      >
                        {isPromptExpanded ? "收起指令" : "展开完整指令"}
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Unified Create / Edit Cron Modal */}
      <Dialog.Root open={cronModalOpen} onOpenChange={setCronModalOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="radix-overlay" />
          <Dialog.Content className="radix-content" style={{ width: "min(520px, calc(100vw - 24px))" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12 }}>
              <Dialog.Title style={{ margin: 0, fontSize: 16, fontWeight: 650 }}>
                {editingCronId ? "编辑定时任务" : `为 ${bot.name} 新建定时任务`}
              </Dialog.Title>
              <Dialog.Close asChild>
                <button type="button" className="ui-btn ui-btn-ghost ui-btn-xs" aria-label="关闭">
                  <X size={15} />
                </button>
              </Dialog.Close>
            </div>

            <form onSubmit={(e) => void handleSubmitCronModal(e)} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div>
                <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                  任务名称
                </label>
                <input
                  autoFocus
                  className="ui-input"
                  placeholder="如：工作日晨间巡检"
                  value={cronName}
                  onChange={(e) => setCronName(e.target.value)}
                />
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <div>
                  <label className="nous-field-label-row" style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                    <span>触发周期表达式</span>
                    <span className="nous-field-tech-tag">5-field cron</span>
                  </label>
                  <input
                    className="ui-input mono"
                    placeholder="30 9 * * 1-5"
                    value={cronExpr}
                    onChange={(e) => setCronExpr(e.target.value)}
                  />
                  <div style={{ fontSize: 11.5, color: "var(--accent-primary)", marginTop: 4 }}>
                    周期预览：{describeCronExpression(cronExpr)}
                  </div>
                </div>
                <div>
                  <label className="nous-field-label-row" style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                    <span>时区</span>
                    <span className="nous-field-tech-tag">IANA</span>
                  </label>
                  <input
                    className="ui-input mono"
                    placeholder="Asia/Shanghai"
                    value={cronTimezone}
                    onChange={(e) => setCronTimezone(e.target.value)}
                  />
                </div>
              </div>

              <div>
                <label className="nous-field-label-row" style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                  <span>执行工作目录</span>
                  <span className="nous-field-tech-tag">cwd</span>
                </label>
                <input
                  className="ui-input mono"
                  placeholder={bot.homeDir}
                  value={cronCwd}
                  onChange={(e) => setCronCwd(e.target.value)}
                />
              </div>

              <div>
                <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                  执行指令 (Prompt)
                </label>
                <textarea
                  className="ui-textarea"
                  rows={4}
                  placeholder="到点后发送给该 Bot 执行的具体任务指令..."
                  value={cronPrompt}
                  onChange={(e) => setCronPrompt(e.target.value)}
                />
              </div>

              <label style={{ display: "inline-flex", alignItems: "center", gap: 7, fontSize: 12.5, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={cronEnabled}
                  onChange={(e) => setCronEnabled(e.target.checked)}
                />
                <span>保存后立即启用调度</span>
              </label>

              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
                <button type="button" className="ui-btn ui-btn-subtle ui-btn-sm" onClick={() => setCronModalOpen(false)}>
                  取消
                </button>
                <button type="submit" className="ui-btn ui-btn-primary ui-btn-sm" disabled={cronBusy}>
                  <Save size={13} />
                  <span>{cronBusy ? "保存中..." : editingCronId ? "保存修改" : "创建定时任务"}</span>
                </button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}

export interface BotPromptPreviewDialogProps {
  botName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  loading: boolean;
  error: string | null;
  context: CompiledKnowledgeContextResponse | null;
  layerStats: PromptLayerStats | null;
  viewMode: "full" | "layers";
  onViewModeChange: (mode: "full" | "layers") => void;
  copiedPrompt: boolean;
  onReload: () => void;
  onCopy: () => void;
}

export function BotPromptPreviewDialog({
  botName,
  open,
  onOpenChange,
  loading,
  error,
  context,
  layerStats,
  viewMode,
  onViewModeChange,
  copiedPrompt,
  onReload,
  onCopy,
}: BotPromptPreviewDialogProps) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="radix-overlay" />
        <Dialog.Content
          className="radix-content"
          style={{
            width: "min(860px, calc(100vw - 24px))",
            maxHeight: "calc(var(--nous-vh, 100vh) - 48px)",
            display: "flex",
            flexDirection: "column",
            gap: 12,
            overflow: "hidden",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexShrink: 0 }}>
            <div style={{ minWidth: 0 }}>
              <Dialog.Title style={{ margin: 0, fontSize: 16, fontWeight: 650, display: "flex", alignItems: "center", gap: 8 }}>
                <FileCode2 size={17} color="var(--accent-primary)" />
                <span>编译后完整 System Prompt 预览 · {botName}</span>
              </Dialog.Title>
              <Dialog.Description style={{ margin: "3px 0 0", fontSize: 12, color: "var(--text-muted)" }}>
                实时调用 <code className="mono">GET /api/v1/knowledge/context</code> 呈现 L1 SOUL + L2 INVARIANTS + L3 Skill 索引拼装结果。
              </Dialog.Description>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
              <button
                type="button"
                className="ui-btn ui-btn-subtle ui-btn-xs"
                disabled={loading}
                onClick={onReload}
              >
                <RefreshCw size={12} className={loading ? "nous-spin" : ""} />
                <span>刷新</span>
              </button>
              <button
                type="button"
                className="ui-btn ui-btn-subtle ui-btn-xs"
                disabled={!context?.systemPromptSection}
                onClick={onCopy}
              >
                {copiedPrompt ? <Check size={12} /> : <Copy size={12} />}
                <span>{copiedPrompt ? "已复制" : "复制原文"}</span>
              </button>
              <Dialog.Close asChild>
                <button type="button" className="ui-btn ui-btn-ghost ui-btn-xs" aria-label="关闭">
                  <X size={15} />
                </button>
              </Dialog.Close>
            </div>
          </div>

          {error && (
            <div
              role="alert"
              style={{
                padding: "9px 12px",
                borderRadius: "var(--radius-sm)",
                background: "var(--status-danger-bg)",
                color: "var(--status-danger)",
                fontSize: 12.5,
                display: "flex",
                alignItems: "center",
                gap: 8,
                flexShrink: 0,
              }}
            >
              <AlertTriangle size={14} style={{ flexShrink: 0 }} />
              <span>{error}</span>
            </div>
          )}

          {loading && !context ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 10, padding: "12px 0" }}>
              <div className="nous-skeleton" style={{ height: 52, width: "100%" }} />
              <div className="nous-skeleton" style={{ height: 220, width: "100%" }} />
            </div>
          ) : context && layerStats ? (
            <>
              <div
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: "var(--radius-md)",
                  padding: 12,
                  background: "var(--bg-subtle)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 10,
                  flexShrink: 0,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span className="ui-badge ui-badge-accent mono">
                      总计 {formatByteSize(layerStats.totalBytes)}
                    </span>
                    <span className="ui-badge mono">
                      <Sparkles size={10} /> 估算 ≈ {layerStats.totalTokens.toLocaleString("en-US")} tokens
                    </span>
                    <span className="ui-badge mono">
                      已启用技能 {layerStats.skillCount} 项
                    </span>
                    {context.truncated && (
                      <span className="ui-badge ui-badge-warn">已触发预算截断</span>
                    )}
                  </div>

                  <div className="nous-segmented" role="tablist" aria-label="Prompt 预览模式">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={viewMode === "full"}
                      className="nous-segmented-btn"
                      data-active={viewMode === "full"}
                      onClick={() => onViewModeChange("full")}
                    >
                      完整拼装原文
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={viewMode === "layers"}
                      className="nous-segmented-btn"
                      data-active={viewMode === "layers"}
                      onClick={() => onViewModeChange("layers")}
                    >
                      分层拆解 (L1/L2/L3)
                    </button>
                  </div>
                </div>

                <div
                  style={{
                    height: 8,
                    borderRadius: 999,
                    overflow: "hidden",
                    display: "flex",
                    background: "var(--border-hairline)",
                  }}
                  aria-label="各知识层体积占比"
                >
                  <div
                    style={{ width: `${layerStats.l1Pct}%`, background: "var(--accent-primary)" }}
                    title={`L1 SOUL: ${layerStats.l1Pct}%`}
                  />
                  <div
                    style={{ width: `${layerStats.l2Pct}%`, background: "var(--status-warn)" }}
                    title={`L2 INVARIANTS: ${layerStats.l2Pct}%`}
                  />
                  <div
                    style={{ width: `${layerStats.l3Pct}%`, background: "var(--accent-teal)" }}
                    title={`L3 Skills: ${layerStats.l3Pct}%`}
                  />
                </div>

                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 8 }}>
                  {[
                    {
                      label: "L1 · SOUL.md",
                      color: "var(--accent-primary)",
                      bytes: layerStats.l1Bytes,
                      tokens: layerStats.l1Tokens,
                      pct: layerStats.l1Pct,
                      meta: "角色定位与工作方法论",
                    },
                    {
                      label: "L2 · INVARIANTS.md",
                      color: "var(--status-warn)",
                      bytes: layerStats.l2Bytes,
                      tokens: layerStats.l2Tokens,
                      pct: layerStats.l2Pct,
                      meta: `合并全局 + Bot 硬约束 (${layerStats.invariantCount} 条)`,
                    },
                    {
                      label: "L3 · Skill 索引",
                      color: "var(--accent-teal)",
                      bytes: layerStats.l3Bytes,
                      tokens: layerStats.l3Tokens,
                      pct: layerStats.l3Pct,
                      meta: `${layerStats.skillCount} 项按需加载技能摘要`,
                    },
                  ].map((layer) => (
                    <div
                      key={layer.label}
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
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 600 }}>
                          <span style={{ width: 8, height: 8, borderRadius: 2, background: layer.color, flexShrink: 0 }} />
                          <span>{layer.label}</span>
                        </span>
                        <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          {layer.pct}%
                        </span>
                      </div>
                      <div className="mono" style={{ fontSize: 11.5, color: "var(--text-primary)" }}>
                        {formatByteSize(layer.bytes)} · ≈ {layer.tokens.toLocaleString("en-US")} tok
                      </div>
                      <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{layer.meta}</div>
                    </div>
                  ))}
                </div>

                {context.warnings && context.warnings.length > 0 && (
                  <div
                    style={{
                      padding: "7px 10px",
                      borderRadius: "var(--radius-sm)",
                      background: "var(--status-warn-bg)",
                      color: "var(--status-warn)",
                      fontSize: 12,
                    }}
                  >
                    {context.warnings.join(" · ")}
                  </div>
                )}
              </div>

              <div style={{ flex: 1, minHeight: 0, overflowY: "auto" }}>
                {viewMode === "full" ? (
                  <pre
                    className="mono"
                    style={{
                      margin: 0,
                      padding: 14,
                      borderRadius: "var(--radius-md)",
                      border: "1px solid var(--border-hairline)",
                      background: "var(--bg-code)",
                      fontSize: 12,
                      lineHeight: 1.6,
                      whiteSpace: "pre-wrap",
                      wordBreak: "break-word",
                      color: "var(--text-primary)",
                    }}
                  >
                    {context.systemPromptSection || "（空）"}
                  </pre>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                    <div style={{ border: "1px solid var(--border-hairline)", borderRadius: "var(--radius-md)", overflow: "hidden" }}>
                      <div style={{ padding: "7px 12px", background: "var(--bg-subtle)", fontSize: 12, fontWeight: 600 }}>
                        L1 · SOUL.md ({formatByteSize(layerStats.l1Bytes)})
                      </div>
                      <pre className="mono" style={{ margin: 0, padding: 12, fontSize: 12, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                        {context.soulMd?.trim() || "（未配置 SOUL.md）"}
                      </pre>
                    </div>

                    <div style={{ border: "1px solid var(--border-hairline)", borderRadius: "var(--radius-md)", overflow: "hidden" }}>
                      <div style={{ padding: "7px 12px", background: "var(--bg-subtle)", fontSize: 12, fontWeight: 600 }}>
                        L2 · INVARIANTS.md ({formatByteSize(layerStats.l2Bytes)})
                      </div>
                      <pre className="mono" style={{ margin: 0, padding: 12, fontSize: 12, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                        {context.invariantsMd?.trim() || "（暂无硬约束）"}
                      </pre>
                    </div>

                    <div style={{ border: "1px solid var(--border-hairline)", borderRadius: "var(--radius-md)", overflow: "hidden" }}>
                      <div style={{ padding: "7px 12px", background: "var(--bg-subtle)", fontSize: 12, fontWeight: 600 }}>
                        L3 · Skill 索引 ({context.skillIndex.length} 项)
                      </div>
                      <div style={{ padding: 12, display: "flex", flexDirection: "column", gap: 6 }}>
                        {context.skillIndex.length === 0 ? (
                          <div style={{ fontSize: 12, color: "var(--text-muted)" }}>当前未启用任何技能</div>
                        ) : (
                          context.skillIndex.map((s) => (
                            <div
                              key={s.name}
                              style={{
                                padding: "6px 10px",
                                borderRadius: "var(--radius-sm)",
                                background: "var(--bg-subtle)",
                                display: "flex",
                                flexDirection: "column",
                                gap: 2,
                              }}
                            >
                              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                <code className="mono" style={{ fontSize: 12, fontWeight: 600 }}>
                                  {s.name}
                                </code>
                                {s.scope && <span className="ui-badge">{s.scope}</span>}
                                {typeof s.referenceCount === "number" && s.referenceCount > 0 && (
                                  <span className="ui-badge mono">{s.referenceCount} refs</span>
                                )}
                              </div>
                              {s.description && (
                                <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                                  {s.description}
                                </div>
                              )}
                            </div>
                          ))
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </>
          ) : null}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
