import { useEffect, useState } from "react";
import * as Tabs from "@radix-ui/react-tabs";
import { toast } from "sonner";
import {
  BookOpen,
  Clock,
  GitBranch,
  MessageSquare,
  Play,
  Plus,
  Save,
  Settings,
  Trash2,
} from "lucide-react";
import {
  formatCompactNumber,
  formatPlatformShort,
  formatRelativeTime,
  hubFetch,
  type BotSummary,
  type CronJobRecord,
  type NodeSummary,
  type SessionSummary,
} from "../lib/api.js";
import { BotKnowledgeEditor } from "../components/BotKnowledgeEditor.js";

export type BotHubSubTab = "chats" | "knowledge" | "cron" | "settings";

interface BotHubViewProps {
  hubUrl: string;
  bot: BotSummary;
  nodes: NodeSummary[];
  sessions: SessionSummary[];
  cronJobs: CronJobRecord[];
  theme: "light" | "dark";
  initialTab?: BotHubSubTab;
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

export function BotHubView({
  hubUrl,
  bot,
  nodes,
  sessions,
  cronJobs,
  theme,
  initialTab = "chats",
  onOpenSession,
  onCreateSession,
  onRefresh,
}: BotHubViewProps) {
  const [subTab, setSubTab] = useState<BotHubSubTab>(initialTab);
  const [creatingSession, setCreatingSession] = useState(false);

  // Bot Settings form state
  const [name, setName] = useState(bot.name);
  const [defaultNodeId, setDefaultNodeId] = useState(bot.defaultNodeId);
  const [defaultProvider, setDefaultProvider] = useState(bot.defaultProvider);
  const [defaultModel, setDefaultModel] = useState(bot.defaultModel);
  const [defaultEffort, setDefaultEffort] = useState(bot.defaultEffort);
  const [permissionPolicy, setPermissionPolicy] = useState(bot.permissionPolicy);
  const [acpPermissionPolicy, setAcpPermissionPolicy] = useState(bot.acpPermissionPolicy ?? "auto_l1");
  const [homeDir, setHomeDir] = useState(bot.homeDir);
  const [enabledSkillsText, setEnabledSkillsText] = useState((bot.enabledSkills ?? []).join(", "));
  const [skillPacksText, setSkillPacksText] = useState((bot.skillPacks ?? []).join(", "));
  const [maxDelegationDepth, setMaxDelegationDepth] = useState(String(bot.maxDelegationDepth ?? 3));
  const [savingSettings, setSavingSettings] = useState(false);

  // New Cron form state
  const [cronName, setCronName] = useState("");
  const [cronExpr, setCronExpr] = useState("30 9 * * 1-5");
  const [cronTimezone, setCronTimezone] = useState("Asia/Shanghai");
  const [cronPrompt, setCronPrompt] = useState("");
  const [cronBusy, setCronBusy] = useState(false);

  useEffect(() => {
    setSubTab(initialTab);
  }, [initialTab, bot.id]);

  useEffect(() => {
    setName(bot.name);
    setDefaultNodeId(bot.defaultNodeId);
    setDefaultProvider(bot.defaultProvider);
    setDefaultModel(bot.defaultModel);
    setDefaultEffort(bot.defaultEffort);
    setPermissionPolicy(bot.permissionPolicy);
    setAcpPermissionPolicy(bot.acpPermissionPolicy ?? "auto_l1");
    setHomeDir(bot.homeDir);
    setEnabledSkillsText((bot.enabledSkills ?? []).join(", "));
    setSkillPacksText((bot.skillPacks ?? []).join(", "));
    setMaxDelegationDepth(String(bot.maxDelegationDepth ?? 3));
  }, [bot]);

  const botNode = nodes.find((n) => n.id === bot.defaultNodeId) ?? null;
  const botSessions = sessions.filter((s) => s.botId === bot.id);
  const botCrons = cronJobs.filter((j) => j.botId === bot.id);

  async function handleStartChat() {
    setCreatingSession(true);
    try {
      await onCreateSession(bot.id);
    } finally {
      setCreatingSession(false);
    }
  }

  async function handleSaveSettings(e: React.FormEvent) {
    e.preventDefault();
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
      await hubFetch(hubUrl, `/api/v1/bots/${encodeURIComponent(bot.id)}`, {
        method: "PATCH",
        body: JSON.stringify({
          name: name.trim() || bot.name,
          defaultNodeId,
          defaultProvider: defaultProvider.trim(),
          defaultModel: defaultModel.trim(),
          defaultEffort,
          permissionPolicy,
          acpPermissionPolicy,
          homeDir: homeDir.trim(),
          enabledSkills,
          skillPacks,
          maxDelegationDepth: Math.max(0, Number(maxDelegationDepth) || 3),
        }),
      });
      toast.success(`已更新 ${name} 的配置`);
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "保存 Bot 配置失败");
    } finally {
      setSavingSettings(false);
    }
  }

  async function handleCreateCron(e: React.FormEvent) {
    e.preventDefault();
    if (!cronName.trim() || !cronExpr.trim() || !cronPrompt.trim()) {
      toast.error("请填写定时任务名称、Cron 表达式和执行指令");
      return;
    }
    setCronBusy(true);
    try {
      await hubFetch(hubUrl, "/api/v1/cron", {
        method: "POST",
        body: JSON.stringify({
          name: cronName.trim(),
          cronExpr: cronExpr.trim(),
          timezone: cronTimezone.trim() || undefined,
          kind: "turn",
          botId: bot.id,
          cwd: bot.homeDir,
          prompt: cronPrompt.trim(),
          enabled: true,
        }),
      });
      setCronName("");
      setCronPrompt("");
      toast.success("已创建定时任务");
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "创建定时任务失败");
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

  async function handleDeleteCron(jobId: string) {
    if (!window.confirm("确定删除此定时任务？")) return;
    try {
      await hubFetch(hubUrl, `/api/v1/cron/${encodeURIComponent(jobId)}`, { method: "DELETE" });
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
        style={{
          padding: "16px 24px 0",
          borderBottom: "1px solid var(--border-hairline)",
          background: "var(--bg-canvas)",
          flexShrink: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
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
              }}
            >
              {bot.name.slice(0, 1).toUpperCase()}
            </div>
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <h1 style={{ margin: 0, fontSize: 18, fontWeight: 650 }}>{bot.name}</h1>
                <span className={`ui-badge ${botNode?.status === "online" ? "ui-badge-ok" : "ui-badge-danger"}`}>
                  <span className={`status-dot ${botNode?.status === "online" ? "online" : "offline"}`} />
                  {botNode ? `${botNode.name} · ${formatPlatformShort(botNode.platform)}` : bot.defaultNodeId}
                </span>
                <span className="ui-badge mono">{bot.permissionPolicy}</span>
              </div>
              <div className="mono" style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
                {bot.defaultProvider} / {bot.defaultModel} · {bot.defaultEffort}
              </div>
            </div>
          </div>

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
        <Tabs.Root value={subTab} onValueChange={(v) => setSubTab(v as BotHubSubTab)}>
          <Tabs.List style={{ display: "flex", gap: 4, marginTop: 14 }}>
            {(
              [
                { id: "chats", label: `对话 (${botSessions.length})`, icon: MessageSquare },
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

      {/* Sub-tab Body */}
      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "20px 24px" }}>
        {subTab === "chats" && (
          <div style={{ maxWidth: 820, display: "flex", flexDirection: "column", gap: 8 }}>
            {botSessions.length === 0 ? (
              <div
                style={{
                  padding: "44px 20px",
                  borderRadius: 12,
                  border: "1px dashed var(--border-strong)",
                  textAlign: "center",
                  color: "var(--text-muted)",
                }}
              >
                <p style={{ margin: "0 0 12px" }}>还没有与 {bot.name} 的历史会话。</p>
                <button
                  type="button"
                  className="ui-btn ui-btn-primary ui-btn-sm"
                  onClick={() => void handleStartChat()}
                >
                  <Plus size={14} /> 立即开始第一个对话
                </button>
              </div>
            ) : (
              botSessions.map((sess) => {
                const dotClass =
                  sess.status === "running"
                    ? "running"
                    : sess.status === "awaiting_approval"
                      ? "warn"
                      : "online";
                return (
                  <button
                    key={sess.id}
                    type="button"
                    onClick={() => onOpenSession(sess.id)}
                    style={{
                      width: "100%",
                      border: "1px solid var(--border-hairline)",
                      borderRadius: 11,
                      background: "var(--bg-surface)",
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
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <span className={`status-dot ${dotClass}`} />
                        <span style={{ fontWeight: 600, fontSize: 13.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {sess.title || `${bot.name} · ${sess.id.slice(0, 10)}`}
                        </span>
                        <span className="ui-badge">{sourceBadgeLabel(sess.source)}</span>
                        {sess.branchName && (
                          <span className="ui-badge mono">
                            <GitBranch size={10} /> {sess.branchName}
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 4 }}>
                        {sess.turnCount} 轮 · {formatCompactNumber(sess.totalInputTokens + sess.totalOutputTokens)} tokens ·{" "}
                        <span className="mono">{sess.model}</span>
                      </div>
                    </div>
                    <span style={{ fontSize: 12, color: "var(--text-faint)", flexShrink: 0 }}>
                      {formatRelativeTime(sess.updatedAt)}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        )}

        {subTab === "knowledge" && (
          <div style={{ height: "100%", minHeight: 500 }}>
            <BotKnowledgeEditor hubUrl={hubUrl} botId={bot.id} theme={theme} />
          </div>
        )}

        {subTab === "cron" && (
          <div style={{ maxWidth: 820, display: "flex", flexDirection: "column", gap: 18 }}>
            <form
              onSubmit={(e) => void handleCreateCron(e)}
              style={{
                border: "1px solid var(--border-hairline)",
                borderRadius: 12,
                padding: 16,
                background: "var(--bg-sidebar)",
                display: "flex",
                flexDirection: "column",
                gap: 10,
              }}
            >
              <div style={{ fontWeight: 600, fontSize: 13.5 }}>为 {bot.name} 新建定时任务</div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 10 }}>
                <input
                  className="ui-input"
                  placeholder="任务名称（如：工作日晨间巡检）"
                  value={cronName}
                  onChange={(e) => setCronName(e.target.value)}
                />
                <input
                  className="ui-input mono"
                  placeholder="Cron 表达式（如 30 9 * * 1-5）"
                  value={cronExpr}
                  onChange={(e) => setCronExpr(e.target.value)}
                />
                <input
                  className="ui-input mono"
                  placeholder="时区（如 Asia/Shanghai）"
                  value={cronTimezone}
                  onChange={(e) => setCronTimezone(e.target.value)}
                />
              </div>
              <textarea
                className="ui-textarea"
                rows={2}
                placeholder="到点后要发送给该 Bot 执行的 Prompt..."
                value={cronPrompt}
                onChange={(e) => setCronPrompt(e.target.value)}
              />
              <div>
                <button type="submit" className="ui-btn ui-btn-primary ui-btn-sm" disabled={cronBusy}>
                  <Plus size={13} /> 添加定时任务
                </button>
              </div>
            </form>

            {botCrons.length === 0 ? (
              <div style={{ fontSize: 13, color: "var(--text-muted)" }}>该 Bot 暂无定时任务。</div>
            ) : (
              botCrons.map((job) => (
                <div
                  key={job.id}
                  style={{
                    border: "1px solid var(--border-hairline)",
                    borderRadius: 11,
                    padding: "12px 14px",
                    background: "var(--bg-surface)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 12,
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <strong>{job.name}</strong>
                      <span className="ui-badge mono">
                        {job.cronExpr} · {job.timezone || "UTC"}
                      </span>
                      <span className={`ui-badge ${job.enabled ? "ui-badge-ok" : ""}`}>
                        {job.enabled ? "运行中" : "已暂停"}
                      </span>
                    </div>
                    {job.prompt && (
                      <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 4 }}>{job.prompt}</div>
                    )}
                  </div>
                  <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                    <button
                      type="button"
                      className="ui-btn ui-btn-xs"
                      onClick={() => void handleToggleCron(job)}
                    >
                      <Play size={11} />
                      <span>{job.enabled ? "暂停" : "启用"}</span>
                    </button>
                    <button
                      type="button"
                      className="ui-btn ui-btn-danger ui-btn-xs"
                      onClick={() => void handleDeleteCron(job.id)}
                    >
                      <Trash2 size={11} />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {subTab === "settings" && (
          <form
            onSubmit={(e) => void handleSaveSettings(e)}
            style={{ maxWidth: 680, display: "flex", flexDirection: "column", gap: 14 }}
          >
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
                      {n.name} ({n.id} · {formatPlatformShort(n.platform)})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>默认 Provider</label>
                <input className="ui-input mono" value={defaultProvider} onChange={(e) => setDefaultProvider(e.target.value)} />
              </div>
              <div>
                <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>默认 Model</label>
                <input className="ui-input mono" value={defaultModel} onChange={(e) => setDefaultModel(e.target.value)} />
              </div>
              <div>
                <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>默认 Effort</label>
                <select className="ui-select mono" value={defaultEffort} onChange={(e) => setDefaultEffort(e.target.value)}>
                  <option value="low">low</option>
                  <option value="medium">medium</option>
                  <option value="high">high</option>
                  <option value="xhigh">xhigh</option>
                </select>
              </div>
              <div>
                <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>权限上限 (L0/L1/L2)</label>
                <select className="ui-select mono" value={permissionPolicy} onChange={(e) => setPermissionPolicy(e.target.value)}>
                  <option value="L0">L0 (仅只读)</option>
                  <option value="L1">L1 (本地开发)</option>
                  <option value="L2">L2 (完整权限含审批)</option>
                </select>
              </div>
              <div>
                <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>ACP 权限策略</label>
                <select
                  className="ui-select mono"
                  value={acpPermissionPolicy}
                  onChange={(e) => setAcpPermissionPolicy(e.target.value as "auto_l1" | "strict_ask" | "bypass")}
                >
                  <option value="auto_l1">auto_l1 (推荐 · 常规放行/高危审批)</option>
                  <option value="strict_ask">strict_ask (严格逐条审批)</option>
                  <option value="bypass">bypass (全放行)</option>
                </select>
              </div>
              <div>
                <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>最大委派深度</label>
                <input
                  type="number"
                  min={0}
                  max={10}
                  className="ui-input mono"
                  value={maxDelegationDepth}
                  onChange={(e) => setMaxDelegationDepth(e.target.value)}
                />
              </div>
            </div>

            <div>
              <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>默认工作目录 (homeDir)</label>
              <input className="ui-input mono" value={homeDir} onChange={(e) => setHomeDir(e.target.value)} />
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12 }}>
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
            </div>

            <div>
              <button type="submit" className="ui-btn ui-btn-primary" disabled={savingSettings}>
                <Save size={14} />
                <span>{savingSettings ? "保存中..." : "保存配置"}</span>
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
