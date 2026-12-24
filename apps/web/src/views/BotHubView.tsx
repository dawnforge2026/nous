import { useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as Tabs from "@radix-ui/react-tabs";
import { toast } from "sonner";
import {
  Archive,
  ArchiveRestore,
  BookOpen,
  Clock,
  GitBranch,
  MessageSquare,
  Pause,
  Pencil,
  Pin,
  PinOff,
  Play,
  Plus,
  Rocket,
  Save,
  Settings,
  Trash2,
  X,
} from "lucide-react";
import {
  formatCompactNumber,
  formatNodeDisplay,
  formatPermissionBadge,
  formatRelativeTime,
  getSessionDisplayTitle,
  hubFetch,
  normalizePermissionCapability,
  type BotSummary,
  type CronJobRecord,
  type NodeSummary,
  type PermissionCapability,
  type ProjectSummary,
  type ProviderCatalogEntry,
  type SessionSummary,
} from "../lib/api.js";
import { BotKnowledgeEditor } from "../components/BotKnowledgeEditor.js";
import { useConfirm } from "../components/ConfirmDialog.js";

export type BotHubSubTab = "chats" | "knowledge" | "cron" | "settings";

export const DEFAULT_TOKEN_BUDGET_PER_ROOT = 10_000_000;

/**
 * Safely parses `tokenBudgetPerRoot` preserving `0` (= unlimited) and rejecting negative/invalid numbers.
 * Empty string returns `undefined` so unchanged/default behavior is preserved.
 */
export function parseTokenBudgetPerRoot(raw: string | number): number | undefined {
  const trimmed = typeof raw === "string" ? raw.trim() : String(raw);
  if (trimmed === "") return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return Math.floor(parsed);
}

/**
 * Safely parses `maxDelegationDepth` preserving `0` (disables delegation) without
 * falling into the JS `Number("0") || 3` truthiness bug (P1-11).
 */
export function parseMaxDelegationDepth(raw: string | number, fallback = 3): number {
  const trimmed = typeof raw === "string" ? raw.trim() : String(raw);
  if (trimmed === "") return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(0, Math.min(10, Math.floor(parsed)));
}

const WEEKDAY_ZH: Record<string, string> = {
  "0": "周日",
  "1": "周一",
  "2": "周二",
  "3": "周三",
  "4": "周四",
  "5": "周五",
  "6": "周六",
  "7": "周日",
};

/**
 * Converts common 5-field crontab expressions into concise Chinese schedules (P1-10).
 */
export function describeCronExpression(expr: string): string {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return "自定义周期";
  const [min, hour, dom, mon, dow] = parts as [string, string, string, string, string];
  const pad2 = (s: string) => s.padStart(2, "0");

  if (min.startsWith("*/") && hour === "*" && dom === "*" && mon === "*" && dow === "*") {
    return `每 ${min.slice(2)} 分钟`;
  }
  if (/^\d+$/.test(min) && hour.startsWith("*/") && dom === "*" && mon === "*" && dow === "*") {
    return `每 ${hour.slice(2)} 小时 (:${pad2(min)})`;
  }
  if (/^\d+$/.test(min) && /^\d+$/.test(hour) && dom === "*" && mon === "*") {
    const hhmm = `${pad2(hour)}:${pad2(min)}`;
    if (dow === "*") return `每天 ${hhmm}`;
    if (dow === "1-5") return `工作日 ${hhmm}`;
    if (dow === "0,6" || dow === "6,0") return `周末 ${hhmm}`;
    if (WEEKDAY_ZH[dow]) return `每${WEEKDAY_ZH[dow]} ${hhmm}`;
  }
  if (/^\d+$/.test(min) && /^\d+$/.test(hour) && /^\d+$/.test(dom) && mon === "*" && dow === "*") {
    return `每月 ${dom} 日 ${pad2(hour)}:${pad2(min)}`;
  }
  return "自定义 Cron 周期";
}

interface BotHubViewProps {
  hubUrl: string;
  bot: BotSummary;
  nodes: NodeSummary[];
  projects?: ProjectSummary[];
  sessions: SessionSummary[];
  cronJobs: CronJobRecord[];
  theme: "light" | "dark";
  initialTab?: BotHubSubTab;
  onSubTabChange?: (tab: BotHubSubTab) => void;
  onKnowledgeDirtyChange?: (dirty: boolean) => void;
  onBotDeleted?: () => void;
  onOpenSession: (sessionId: string) => void;
  onCreateSession: (botId: string) => Promise<void>;
  onRefresh: () => void;
}

function sourceBadgeLabel(source?: string | null): string {
  if (!source) return "对话";
  const lower = source.toLowerCase();
  if (lower === "desktop") return "桌面";
  if (lower === "web") return "Web";
  if (lower === "cron") return "定时";
  if (lower === "delegation") return "委派";
  if (lower === "cli") return "CLI";
  return source;
}

function sessionStatusMeta(status: string): { dotClass: string; label?: string } {
  if (status === "running" || status === "checkpointing") {
    return { dotClass: "running", label: "执行中" };
  }
  if (status === "awaiting_approval") {
    return { dotClass: "warn", label: "待审批" };
  }
  if (status === "failed") {
    return { dotClass: "danger", label: "失败" };
  }
  if (status === "cancelled") {
    return { dotClass: "offline", label: "已中止" };
  }
  return { dotClass: "offline" };
}

const PERMISSION_HELP: Record<PermissionCapability, string> = {
  L0: "L0（只读）：仅允许读取与检索，硬拒绝一切写文件、Shell 执行、L1/L2 工具及事项写操作（优先级高于 bypass）。",
  L1: "L1（可读写 · 高危必审）：允许本地读写开发、建 Worktree 与多 Bot 委派；遇到任何 L2 高危命令或外部写操作一律强制弹主人审批。",
};

export function BotHubView({
  hubUrl,
  bot,
  nodes,
  projects = [],
  sessions,
  cronJobs,
  theme,
  initialTab = "chats",
  onSubTabChange,
  onKnowledgeDirtyChange,
  onBotDeleted,
  onOpenSession,
  onCreateSession,
  onRefresh,
}: BotHubViewProps) {
  const confirm = useConfirm();
  const knowledgeDirtyRef = useRef(false);

  const [subTab, setSubTab] = useState<BotHubSubTab>(initialTab);
  const [creatingSession, setCreatingSession] = useState(false);
  const [showArchived, setShowArchived] = useState(false);

  // Provider model catalog for Config selects (P1-11)
  const [providerCatalog, setProviderCatalog] = useState<ProviderCatalogEntry[]>([]);

  // Bot Settings form state
  const [name, setName] = useState(bot.name);
  const [description, setDescription] = useState(bot.description ?? "");
  const [defaultProjectId, setDefaultProjectId] = useState(bot.defaultProjectId ?? "");
  const [defaultNodeId, setDefaultNodeId] = useState(bot.defaultNodeId);
  const [defaultProvider, setDefaultProvider] = useState(bot.defaultProvider);
  const [defaultModel, setDefaultModel] = useState(bot.defaultModel);
  const [customModelMode, setCustomModelMode] = useState(false);
  const [defaultEffort, setDefaultEffort] = useState(bot.defaultEffort);
  const [permissionPolicy, setPermissionPolicy] = useState<PermissionCapability>(() =>
    normalizePermissionCapability(bot.permissionPolicy),
  );
  const [acpPermissionPolicy, setAcpPermissionPolicy] = useState<"auto_l1" | "strict_ask" | "bypass">(
    bot.acpPermissionPolicy ?? "auto_l1",
  );
  const [homeDir, setHomeDir] = useState(bot.homeDir);
  const [enabledSkillsText, setEnabledSkillsText] = useState((bot.enabledSkills ?? []).join(", "));
  const [skillPacksText, setSkillPacksText] = useState((bot.skillPacks ?? []).join(", "));
  const [maxDelegationDepth, setMaxDelegationDepth] = useState(String(bot.maxDelegationDepth ?? 3));
  const [tokenBudgetPerRoot, setTokenBudgetPerRoot] = useState(
    bot.tokenBudgetPerRoot !== undefined && bot.tokenBudgetPerRoot !== null
      ? String(bot.tokenBudgetPerRoot)
      : String(DEFAULT_TOKEN_BUDGET_PER_ROOT),
  );
  const [savingSettings, setSavingSettings] = useState(false);
  const [deletingBot, setDeletingBot] = useState(false);

  // Unified Create / Edit Cron modal state (P1-10)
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

  // Keep current subTab when switching between Bots (P1-09); only sync when initialTab prop changes
  useEffect(() => {
    setSubTab(initialTab);
  }, [initialTab]);

  // Fetch provider & model catalog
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
    setName(bot.name);
    setDescription(bot.description ?? "");
    setDefaultProjectId(bot.defaultProjectId ?? "");
    setDefaultNodeId(bot.defaultNodeId);
    setDefaultProvider(bot.defaultProvider);
    setDefaultModel(bot.defaultModel);
    setCustomModelMode(false);
    setDefaultEffort(bot.defaultEffort);
    setPermissionPolicy(normalizePermissionCapability(bot.permissionPolicy));
    setAcpPermissionPolicy(bot.acpPermissionPolicy ?? "auto_l1");
    setHomeDir(bot.homeDir);
    setEnabledSkillsText((bot.enabledSkills ?? []).join(", "));
    setSkillPacksText((bot.skillPacks ?? []).join(", "));
    setMaxDelegationDepth(String(bot.maxDelegationDepth ?? 3));
    setTokenBudgetPerRoot(
      bot.tokenBudgetPerRoot !== undefined && bot.tokenBudgetPerRoot !== null
        ? String(bot.tokenBudgetPerRoot)
        : String(DEFAULT_TOKEN_BUDGET_PER_ROOT),
    );
  }, [bot]);

  const botNode = nodes.find((n) => n.id === bot.defaultNodeId) ?? null;
  const selectedConfigNode = nodes.find((n) => n.id === defaultNodeId) ?? null;

  const allBotSessions = useMemo(
    () =>
      sessions
        .filter((s) => s.botId === bot.id)
        .sort((a, b) => {
          const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
          if (pinDiff !== 0) return pinDiff;
          return b.updatedAt - a.updatedAt;
        }),
    [sessions, bot.id],
  );
  const activeSessions = useMemo(() => allBotSessions.filter((s) => !s.archived), [allBotSessions]);
  const archivedSessions = useMemo(() => allBotSessions.filter((s) => s.archived), [allBotSessions]);
  const visibleSessions = showArchived ? allBotSessions : activeSessions;

  const botCrons = useMemo(() => cronJobs.filter((j) => j.botId === bot.id), [cronJobs, bot.id]);

  // Available providers combining node capabilities + catalog + current value
  const providerOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of providerCatalog) {
      map.set(p.id, p.label);
    }
    for (const capId of selectedConfigNode?.capabilities.acpProviders ?? []) {
      if (!map.has(capId)) map.set(capId, capId);
    }
    if (defaultProvider && !map.has(defaultProvider)) {
      map.set(defaultProvider, defaultProvider);
    }
    return [...map.entries()].map(([id, label]) => ({ id, label }));
  }, [providerCatalog, selectedConfigNode?.capabilities.acpProviders, defaultProvider]);

  const modelOptions = useMemo(() => {
    const entry = providerCatalog.find((p) => p.id === defaultProvider);
    const list = [...(entry?.models ?? [])];
    if (defaultModel && !list.some((m) => m.id === defaultModel)) {
      list.unshift({ id: defaultModel, label: defaultModel });
    }
    return list;
  }, [providerCatalog, defaultProvider, defaultModel]);

  async function handleChangeSubTab(next: BotHubSubTab) {
    if (next === subTab) return;
    if (subTab === "knowledge" && knowledgeDirtyRef.current) {
      const ok = await confirm({
        title: "放弃未保存的知识库修改？",
        description: "当前 Bot 知识文件仍有未提交的编辑，切换标签页后这些编辑将被清空。",
        confirmLabel: "放弃并切换",
        cancelLabel: "留在当前页面",
        variant: "danger",
      });
      if (!ok) return;
      knowledgeDirtyRef.current = false;
      onKnowledgeDirtyChange?.(false);
    }
    setSubTab(next);
    onSubTabChange?.(next);
  }

  async function handleStartChat() {
    setCreatingSession(true);
    try {
      await onCreateSession(bot.id);
    } finally {
      setCreatingSession(false);
    }
  }

  async function handleTogglePinSession(e: React.MouseEvent, sess: SessionSummary) {
    e.stopPropagation();
    try {
      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(sess.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ pinned: !sess.pinned }),
      });
      toast.success(sess.pinned ? "已取消置顶" : "已置顶会话");
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "操作失败");
    }
  }

  async function handleToggleArchiveSession(e: React.MouseEvent, sess: SessionSummary) {
    e.stopPropagation();
    try {
      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(sess.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ archived: !sess.archived }),
      });
      toast.success(sess.archived ? "已恢复会话" : "已归档会话");
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "归档操作失败");
    }
  }

  async function handleDeleteSession(e: React.MouseEvent, sess: SessionSummary) {
    e.stopPropagation();
    const ok = await confirm({
      title: "永久删除该会话？",
      description: "将从 Hub 数据库删除此会话及其消息历史（不会删除代码仓库文件）。此操作不可撤销。",
      detail: `${getSessionDisplayTitle(sess, bot.name)} (${sess.id})`,
      confirmLabel: "确认删除",
      variant: "danger",
    });
    if (!ok) return;
    try {
      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(sess.id)}`, {
        method: "DELETE",
      });
      toast.success("已删除会话");
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "删除会话失败");
    }
  }

  async function handleSaveSettings(e: React.FormEvent) {
    e.preventDefault();
    const trimmedBudget = tokenBudgetPerRoot.trim();
    const parsedBudget = parseTokenBudgetPerRoot(trimmedBudget);
    if (trimmedBudget !== "" && parsedBudget === undefined) {
      toast.error("根任务 Token 预算必须为非负整数（填 0 表示无上限）");
      return;
    }

    setSavingSettings(true);
    try {
      const enabledSkills = enabledSkillsText
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const skillPacks = skillPacksText
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const parsedDepth = parseMaxDelegationDepth(maxDelegationDepth, 3);

      await hubFetch(hubUrl, `/api/v1/bots/${encodeURIComponent(bot.id)}`, {
        method: "PATCH",
        body: JSON.stringify({
          name: name.trim() || bot.name,
          description: description.trim(),
          defaultProjectId: defaultProjectId || null,
          defaultNodeId,
          defaultProvider: defaultProvider.trim(),
          defaultModel: defaultModel.trim(),
          defaultEffort,
          permissionPolicy,
          acpPermissionPolicy,
          homeDir: homeDir.trim(),
          enabledSkills,
          skillPacks,
          maxDelegationDepth: parsedDepth,
          ...(parsedBudget !== undefined ? { tokenBudgetPerRoot: parsedBudget } : {}),
        }),
      });
      toast.success(`已更新 ${name.trim() || bot.name} 的配置`);
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "保存 Bot 配置失败");
    } finally {
      setSavingSettings(false);
    }
  }

  async function handleDeleteBot() {
    const ok = await confirm({
      title: `删除 Bot "${bot.name}"？`,
      description:
        "将从 Hub 删除该 Bot 的配置并解绑其历史会话与定时任务（知识库 Git 仓库中的历史提交记录不受破坏）。此操作不可撤销。",
      detail: `${bot.name} (${bot.id})`,
      confirmLabel: "确认删除 Bot",
      variant: "danger",
    });
    if (!ok) return;
    setDeletingBot(true);
    try {
      await hubFetch(hubUrl, `/api/v1/bots/${encodeURIComponent(bot.id)}`, { method: "DELETE" });
      toast.success(`已删除 Bot：${bot.name}`);
      onRefresh();
      onBotDeleted?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "删除 Bot 失败");
    } finally {
      setDeletingBot(false);
    }
  }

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
    <div style={{ height: "100%", display: "flex", flexDirection: "column", minWidth: 0 }}>
      {/* Bot Top Header */}
      <header
        data-tauri-drag-region=""
        style={{
          padding: "14px 24px 0",
          borderBottom: "1px solid var(--border-hairline)",
          background: "var(--bg-canvas)",
          flexShrink: 0,
        }}
      >
        <div
          data-tauri-drag-region=""
          style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}
        >
          <div data-tauri-drag-region="" style={{ display: "flex", alignItems: "center", gap: 12, minWidth: 0 }}>
            <div
              style={{
                width: 40,
                height: 40,
                borderRadius: 11,
                background: "var(--accent-soft)",
                color: "var(--accent-primary)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontWeight: 700,
                fontSize: 17,
                flexShrink: 0,
              }}
            >
              {bot.name.slice(0, 1).toUpperCase()}
            </div>
            <div data-tauri-drag-region="" style={{ minWidth: 0 }}>
              <div data-tauri-drag-region="" style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <h1 data-tauri-drag-region="" style={{ margin: 0, fontSize: 18, fontWeight: 650 }}>{bot.name}</h1>
                <span className={`ui-badge ${botNode?.status === "online" ? "ui-badge-ok" : "ui-badge-danger"}`}>
                  <span className={`status-dot ${botNode?.status === "online" ? "online" : "offline"}`} />
                  {botNode ? formatNodeDisplay(botNode) : bot.defaultNodeId}
                </span>
                <span
                  className={`ui-badge mono ${formatPermissionBadge(bot.permissionPolicy).level === "L0" ? "ui-badge-warn" : ""}`}
                  title={formatPermissionBadge(bot.permissionPolicy).fullLabel}
                >
                  {formatPermissionBadge(bot.permissionPolicy).shortLabel}
                </span>
              </div>
              <div className="mono" style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
                {bot.defaultProvider} / {bot.defaultModel} · {bot.defaultEffort}
              </div>
              {bot.description && (
                <div style={{ fontSize: 12, color: "var(--text-secondary)", marginTop: 3 }}>
                  {bot.description}
                </div>
              )}
            </div>
          </div>

          <div data-tauri-drag-region="" style={{ flex: "1 1 0px", minWidth: 8, alignSelf: "stretch" }} />

          <button
            type="button"
            className="ui-btn ui-btn-primary"
            disabled={creatingSession}
            onClick={() => void handleStartChat()}
          >
            <Plus size={15} />
            <span>{creatingSession ? "创建中..." : "新建会话"}</span>
          </button>
        </div>

        {/* Sub-tabs */}
        <Tabs.Root value={subTab} onValueChange={(v) => void handleChangeSubTab(v as BotHubSubTab)}>
          <Tabs.List style={{ display: "flex", gap: 4, marginTop: 12, overflowX: "auto" }}>
            {(
              [
                { id: "chats", label: `对话 (${activeSessions.length})`, icon: MessageSquare },
                { id: "knowledge", label: "知识与技能 (SOUL & Skills)", icon: BookOpen },
                { id: "cron", label: `定时任务 (${botCrons.length})`, icon: Clock },
                { id: "settings", label: "配置 (Model / Node)", icon: Settings },
              ] as const
            ).map((item) => {
              const Icon = item.icon;
              const active = subTab === item.id;
              return (
                <Tabs.Trigger
                  key={item.id}
                  value={item.id}
                  style={{
                    border: "none",
                    borderBottom: `2px solid ${active ? "var(--accent-primary)" : "transparent"}`,
                    background: "transparent",
                    padding: "8px 12px 10px",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    fontSize: 13,
                    fontWeight: active ? 600 : 500,
                    color: active ? "var(--accent-primary)" : "var(--text-secondary)",
                    cursor: "pointer",
                    whiteSpace: "nowrap",
                    flexShrink: 0,
                  }}
                >
                  <Icon size={14} />
                  <span>{item.label}</span>
                </Tabs.Trigger>
              );
            })}
          </Tabs.List>
        </Tabs.Root>
      </header>

      {/* Sub-tab Body — overflowY: hidden for Knowledge tab prevents double scrollbars (P0-07) */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: subTab === "knowledge" ? "hidden" : "auto",
          padding: subTab === "knowledge" ? "14px 18px" : "20px 24px",
          display: subTab === "knowledge" ? "flex" : "block",
          flexDirection: "column",
        }}
      >
        {subTab === "chats" && (
          <div style={{ maxWidth: 840, display: "flex", flexDirection: "column", gap: 10 }}>
            {archivedSessions.length > 0 && (
              <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  onClick={() => setShowArchived((v) => !v)}
                >
                  <Archive size={12} />
                  <span>
                    {showArchived
                      ? `隐藏已归档 (${archivedSessions.length})`
                      : `查看已归档 (${archivedSessions.length})`}
                  </span>
                </button>
              </div>
            )}

            {visibleSessions.length === 0 ? (
              <div
                style={{
                  padding: "44px 20px",
                  borderRadius: 12,
                  border: "1px dashed var(--border-strong)",
                  textAlign: "center",
                  color: "var(--text-muted)",
                }}
              >
                <p style={{ margin: "0 0 12px" }}>还没有与 {bot.name} 的活跃历史会话。</p>
                <button
                  type="button"
                  className="ui-btn ui-btn-primary ui-btn-sm"
                  onClick={() => void handleStartChat()}
                >
                  <Plus size={14} /> 立即开始第一个对话
                </button>
              </div>
            ) : (
              visibleSessions.map((sess) => {
                const statusInfo = sessionStatusMeta(sess.status);
                const titleText = getSessionDisplayTitle(sess, bot.name);
                const previewText =
                  sess.lastMessagePreview?.trim() ||
                  (sess.firstUserPreview?.trim() && sess.firstUserPreview.trim() !== titleText
                    ? sess.firstUserPreview.trim()
                    : "");

                return (
                  <div
                    key={sess.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => onOpenSession(sess.id)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onOpenSession(sess.id);
                      }
                    }}
                    style={{
                      width: "100%",
                      border: "1px solid var(--border-hairline)",
                      borderRadius: 11,
                      background: "var(--bg-surface)",
                      opacity: sess.archived ? 0.65 : 1,
                      padding: "12px 14px",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 12,
                      cursor: "pointer",
                      textAlign: "left",
                      color: "var(--text-primary)",
                    }}
                  >
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                        <span className={`status-dot ${statusInfo.dotClass}`} />
                        {sess.pinned && <Pin size={12} color="var(--accent-primary)" style={{ flexShrink: 0 }} />}
                        <span
                          style={{
                            fontWeight: 600,
                            fontSize: 13.5,
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                            maxWidth: "100%",
                          }}
                        >
                          {titleText}
                        </span>
                        {statusInfo.label && (
                          <span
                            className={`ui-badge ${
                              sess.status === "failed"
                                ? "ui-badge-danger"
                                : sess.status === "awaiting_approval"
                                  ? "ui-badge-warn"
                                  : sess.status === "running"
                                    ? "ui-badge-accent"
                                    : ""
                            }`}
                          >
                            {statusInfo.label}
                          </span>
                        )}
                        {sess.archived && <span className="ui-badge">已归档</span>}
                        <span className="ui-badge">{sourceBadgeLabel(sess.source)}</span>
                        {sess.branchName && (
                          <span className="ui-badge mono">
                            <GitBranch size={10} /> {sess.branchName}
                          </span>
                        )}
                      </div>

                      {previewText && (
                        <div
                          style={{
                            fontSize: 12.5,
                            color: "var(--text-secondary)",
                            marginTop: 4,
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {previewText}
                        </div>
                      )}

                      <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 4 }}>
                        {sess.turnCount} 轮 ·{" "}
                        {formatCompactNumber(sess.totalInputTokens + sess.totalOutputTokens)} tokens ·{" "}
                        <span className="mono">{sess.model}</span> · {formatRelativeTime(sess.updatedAt)}
                      </div>
                    </div>

                    <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-xs"
                        onClick={(e) => void handleTogglePinSession(e, sess)}
                        title={sess.pinned ? "取消置顶" : "置顶会话"}
                        aria-label={sess.pinned ? "取消置顶" : "置顶会话"}
                      >
                        {sess.pinned ? <PinOff size={12} /> : <Pin size={12} />}
                      </button>
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-xs"
                        onClick={(e) => void handleToggleArchiveSession(e, sess)}
                        title={sess.archived ? "恢复归档会话" : "归档会话"}
                        aria-label={sess.archived ? "恢复归档会话" : "归档会话"}
                      >
                        {sess.archived ? <ArchiveRestore size={12} /> : <Archive size={12} />}
                      </button>
                      <button
                        type="button"
                        className="ui-btn ui-btn-danger ui-btn-xs"
                        onClick={(e) => void handleDeleteSession(e, sess)}
                        title="删除会话"
                        aria-label="删除会话"
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}

        {subTab === "knowledge" && (
          <div style={{ flex: 1, minHeight: 0, height: "100%" }}>
            <BotKnowledgeEditor
              key={bot.id}
              hubUrl={hubUrl}
              botId={bot.id}
              theme={theme}
              onDirtyChange={(dirty) => {
                knowledgeDirtyRef.current = dirty;
                onKnowledgeDirtyChange?.(dirty);
              }}
            />
          </div>
        )}

        {subTab === "cron" && (
          <div style={{ maxWidth: 840, display: "flex", flexDirection: "column", gap: 14 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
              <div>
                <div style={{ fontSize: 14, fontWeight: 650 }}>{bot.name} 的定时任务 ({botCrons.length})</div>
                <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
                  按 Cron 计划自动向 {bot.name} 发送指令，支持手动试跑与即时启停。
                </div>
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

            {botCrons.length === 0 ? (
              <div
                style={{
                  padding: "36px 20px",
                  borderRadius: 12,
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
                const humanSchedule = describeCronExpression(job.cronExpr);

                return (
                  <div
                    key={job.id}
                    style={{
                      border: "1px solid var(--border-hairline)",
                      borderRadius: 11,
                      padding: "13px 15px",
                      background: "var(--bg-surface)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 8,
                    }}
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
                          <span className={`ui-badge ${job.enabled ? "ui-badge-ok" : ""}`}>
                            {job.enabled ? "已启用" : "已暂停"}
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
                          className="ui-btn ui-btn-xs"
                          disabled={runningCronId === job.id}
                          onClick={() => void handleRunCronNow(job)}
                          title="立即手动触发执行一次"
                        >
                          <Rocket size={11} />
                          <span>{runningCronId === job.id ? "触发中..." : "立即试跑"}</span>
                        </button>
                        <button
                          type="button"
                          className="ui-btn ui-btn-xs"
                          onClick={() => openEditCronModal(job)}
                        >
                          <Pencil size={11} />
                          <span>编辑</span>
                        </button>
                        <button
                          type="button"
                          className="ui-btn ui-btn-xs"
                          onClick={() => void handleToggleCron(job)}
                        >
                          {job.enabled ? <Pause size={11} /> : <Play size={11} />}
                          <span>{job.enabled ? "暂停" : "启用"}</span>
                        </button>
                        <button
                          type="button"
                          className="ui-btn ui-btn-danger ui-btn-xs"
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
                          borderRadius: 8,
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
        )}

        {subTab === "settings" && (
          <form
            onSubmit={(e) => void handleSaveSettings(e)}
            style={{ maxWidth: 720, display: "flex", flexDirection: "column", gap: 16 }}
          >
            {/* Card 1: Identity & Execution Target */}
            <section
              style={{
                border: "1px solid var(--border-hairline)",
                borderRadius: 12,
                padding: 16,
                background: "var(--bg-surface)",
                display: "flex",
                flexDirection: "column",
                gap: 12,
              }}
            >
              <div style={{ fontSize: 13.5, fontWeight: 650 }}>基本身份与执行节点</div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12 }}>
                <div>
                  <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>Bot 名称</label>
                  <input className="ui-input" value={name} onChange={(e) => setName(e.target.value)} />
                </div>
                <div>
                  <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>默认执行节点</label>
                  <select className="ui-select" value={defaultNodeId} onChange={(e) => setDefaultNodeId(e.target.value)}>
                    {nodes.map((n) => (
                      <option key={n.id} value={n.id}>
                        {formatNodeDisplay(n)} ({n.status === "online" ? "在线" : "离线"})
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div>
                <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                  职责描述（可选，供多 Bot 委派发现）
                </label>
                <input
                  className="ui-input"
                  placeholder="例如：专注后端架构审阅与只读问题排查（留空时自动提取 SOUL.md 首段）"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                />
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12 }}>
                <div>
                  <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                    默认工作目录 (homeDir)
                  </label>
                  <input className="ui-input mono" value={homeDir} onChange={(e) => setHomeDir(e.target.value)} />
                </div>
                <div>
                  <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                    默认关联项目仓库（可选）
                  </label>
                  <select
                    className="ui-select"
                    value={defaultProjectId}
                    onChange={(e) => setDefaultProjectId(e.target.value)}
                  >
                    <option value="">不绑定默认项目</option>
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} ({p.defaultBranch} · {p.nodeId})
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </section>

            {/* Card 2: Model & Reasoning */}
            <section
              style={{
                border: "1px solid var(--border-hairline)",
                borderRadius: 12,
                padding: 16,
                background: "var(--bg-surface)",
                display: "flex",
                flexDirection: "column",
                gap: 12,
              }}
            >
              <div style={{ fontSize: 13.5, fontWeight: 650 }}>模型与推理档位</div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12 }}>
                <div>
                  <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>默认 Provider</label>
                  <select
                    className="ui-select mono"
                    value={defaultProvider}
                    onChange={(e) => {
                      const nextProvider = e.target.value;
                      setDefaultProvider(nextProvider);
                      const entry = providerCatalog.find((p) => p.id === nextProvider);
                      if (entry?.defaultModel && !customModelMode) {
                        setDefaultModel(entry.defaultModel);
                      }
                    }}
                  >
                    {providerOptions.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label} ({p.id})
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 4 }}>
                    <label style={{ fontSize: 12, fontWeight: 600 }}>默认 Model</label>
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      style={{ height: 18, fontSize: 11, padding: "0 4px" }}
                      onClick={() => setCustomModelMode((v) => !v)}
                    >
                      {customModelMode ? "从预设选择" : "手动输入"}
                    </button>
                  </div>
                  {customModelMode || modelOptions.length === 0 ? (
                    <input
                      className="ui-input mono"
                      value={defaultModel}
                      onChange={(e) => setDefaultModel(e.target.value)}
                      placeholder="输入模型 ID..."
                    />
                  ) : (
                    <select
                      className="ui-select mono"
                      value={defaultModel}
                      onChange={(e) => setDefaultModel(e.target.value)}
                    >
                      {modelOptions.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                  )}
                </div>

                <div>
                  <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>默认 Effort</label>
                  <select
                    className="ui-select mono"
                    value={defaultEffort}
                    onChange={(e) => setDefaultEffort(e.target.value)}
                  >
                    <option value="low">low (快速响应)</option>
                    <option value="medium">medium (均衡)</option>
                    <option value="high">high (深度推理)</option>
                    <option value="xhigh">xhigh (极限推理)</option>
                  </select>
                </div>
              </div>
            </section>

            {/* Card 3: Security, Permissions & Delegation Budget */}
            <section
              style={{
                border: "1px solid var(--border-hairline)",
                borderRadius: 12,
                padding: 16,
                background: "var(--bg-surface)",
                display: "flex",
                flexDirection: "column",
                gap: 12,
              }}
            >
              <div style={{ fontSize: 13.5, fontWeight: 650 }}>权限护栏与多 Bot 委派配额</div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12 }}>
                <div>
                  <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                    Bot 能力上限
                  </label>
                  <select
                    className="ui-select"
                    value={permissionPolicy}
                    onChange={(e) => setPermissionPolicy(e.target.value as PermissionCapability)}
                  >
                    <option value="L0">L0 · 只读（禁止写文件/执行命令）</option>
                    <option value="L1">L1 · 可读写（高危操作强制审批）</option>
                  </select>
                  <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 4, lineHeight: 1.45 }}>
                    {PERMISSION_HELP[permissionPolicy]}
                  </div>
                  {bot.permissionPolicy?.trim().toUpperCase() === "L2" && (
                    <div
                      style={{
                        fontSize: 11.5,
                        color: "var(--accent-primary)",
                        marginTop: 4,
                        lineHeight: 1.45,
                      }}
                    >
                      该 Bot 历史记录为 L2，已按现行二态权限收敛展示为 L1 可读写（L2 高危操作仍一律强制审批）。
                    </div>
                  )}
                </div>

                <div>
                  <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                    本地 ACP 工具审批策略
                  </label>
                  <select
                    className="ui-select"
                    value={acpPermissionPolicy}
                    onChange={(e) =>
                      setAcpPermissionPolicy(e.target.value as "auto_l1" | "strict_ask" | "bypass")
                    }
                  >
                    <option value="auto_l1">auto_l1 · 常规放行 / 高危审批（推荐）</option>
                    <option value="strict_ask">strict_ask · 每次本地写操作均人工确认</option>
                    <option value="bypass">bypass · 本地工具免审（仅限隔离沙箱）</option>
                  </select>
                  <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 4, lineHeight: 1.45 }}>
                    仅控制节点本地 ACP 工具弹窗频率；L0 只读硬限制与 Hub 侧外部 L2 高危工具永远不受 bypass 影响。
                  </div>
                </div>

                <div>
                  <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                    最大委派深度 (0 = 禁止委派)
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={10}
                    className="ui-input mono"
                    value={maxDelegationDepth}
                    onChange={(e) => setMaxDelegationDepth(e.target.value)}
                  />
                  <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 4 }}>
                    设为 <code className="mono">0</code> 表示纯执行 Bot，不允许再委派子 Bot。
                  </div>
                </div>

                <div>
                  <label
                    htmlFor="bot-token-budget-input"
                    style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}
                  >
                    根任务有效 Token 预算 (tokenBudgetPerRoot)
                  </label>
                  <input
                    id="bot-token-budget-input"
                    type="number"
                    min={0}
                    step={100000}
                    className="ui-input mono"
                    placeholder="默认 10000000（填 0 表示无上限 / unlimited）"
                    value={tokenBudgetPerRoot}
                    onChange={(e) => setTokenBudgetPerRoot(e.target.value)}
                  />
                  <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 4, lineHeight: 1.45 }}>
                    系统默认 <code className="mono">10000000</code>（缓存命中按 10% 折算）；填{" "}
                    <code className="mono">0</code> 表示无上限（unlimited）。
                  </div>
                </div>
              </div>
            </section>

            {/* Card 4: Skills */}
            <section
              style={{
                border: "1px solid var(--border-hairline)",
                borderRadius: 12,
                padding: 16,
                background: "var(--bg-surface)",
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
                gap: 12,
              }}
            >
              <div>
                <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                  启用技能 (逗号分隔，留空或 * 为全部)
                </label>
                <input
                  className="ui-input mono"
                  value={enabledSkillsText}
                  onChange={(e) => setEnabledSkillsText(e.target.value)}
                />
              </div>
              <div>
                <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                  Skill Packs (逗号分隔)
                </label>
                <input
                  className="ui-input mono"
                  value={skillPacksText}
                  onChange={(e) => setSkillPacksText(e.target.value)}
                />
              </div>
            </section>

            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
              <button type="submit" className="ui-btn ui-btn-primary" disabled={savingSettings}>
                <Save size={14} />
                <span>{savingSettings ? "保存中..." : "保存 Bot 配置"}</span>
              </button>

              <button
                type="button"
                className="ui-btn ui-btn-danger"
                disabled={deletingBot}
                onClick={() => void handleDeleteBot()}
              >
                <Trash2 size={14} />
                <span>{deletingBot ? "删除中..." : "删除此 Bot"}</span>
              </button>
            </div>
          </form>
        )}
      </div>

      {/* Unified Create / Edit Cron Modal (P1-10) */}
      <Dialog.Root open={cronModalOpen} onOpenChange={setCronModalOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="radix-overlay" />
          <Dialog.Content className="radix-content" style={{ width: "min(520px, calc(100vw - 24px))" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12 }}>
              <Dialog.Title style={{ margin: 0, fontSize: 16, fontWeight: 650 }}>
                {editingCronId ? `编辑定时任务` : `为 ${bot.name} 新建定时任务`}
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
                  <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                    Cron 表达式 (5 段)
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
                  <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                    时区 (IANA)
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
                <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                  执行工作目录 (cwd)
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
                <button type="button" className="ui-btn ui-btn-sm" onClick={() => setCronModalOpen(false)}>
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
    </div>
  );
}
