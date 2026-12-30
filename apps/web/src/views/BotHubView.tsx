import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Tabs from "@radix-ui/react-tabs";
import { toast } from "sonner";
import {
  BookOpen,
  Clock,
  FileCode2,
  MessageSquare,
  Plus,
  RotateCcw,
  Save,
  Settings,
  Trash2,
} from "lucide-react";
import "../styles/views-v2.css";
import "../styles/studios-craft3.css";
import { useImeCompositionGuard } from "../lib/ime.js";
import {
  DEFAULT_MCP_TOOL_GROUPS,
  MCP_TOOL_GROUP_PRESETS,
  formatNodeDisplay,
  formatPermissionBadge,
  getSessionDisplayTitle,
  hubFetch,
  type BotSummary,
  type KnowledgeTreeResponse,
  type McpToolGroup,
  type ProviderCatalogEntry,
  type ProviderHealthEntry,
  type SessionSummary,
} from "../lib/api.js";
import { copyTextToClipboard, macDragRegionProps } from "../lib/platform.js";
import {
  filterActiveFoldedChains,
  foldRolloverChains,
  type FoldedSessionChain,
} from "../lib/rollover-chains.js";
import { BotMcpServersCard } from "../components/BotMcpServersCard.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import {
  DEFAULT_TOKEN_BUDGET_PER_ROOT,
  buildBotSettingsPatchPayload,
  computePromptLayerStats,
  createBotConfigDraft,
  describeCronExpression,
  extractSkillSlugFromPath,
  formatTokenBudgetPreview,
  isBotConfigDirty,
  normalizeStringList,
  parseMaxDelegationDepth,
  parseTokenBudgetPerRoot,
  shouldSyncBotConfigForm,
  type BotConfigDraft,
  type BotHubSubTab,
  type BotHubViewProps,
  type CompiledKnowledgeContextResponse,
  type FallbackEffortLevel,
  type SkillCatalogItem,
} from "./bot-hub/helpers.js";
import { BotChatsTab } from "./bot-hub/BotChatsTab.js";
import { BotRuntimeConfigSection } from "./bot-hub/BotRuntimeConfigSection.js";
import { BotPermissionsGuardrailsSection } from "./bot-hub/BotPermissionsGuardrailsSection.js";
import {
  BotCronTab,
  BotKnowledgePanel,
  BotPromptPreviewDialog,
} from "./bot-hub/BotCronAndKnowledgePanels.js";

export {
  DEFAULT_TOKEN_BUDGET_PER_ROOT,
  describeCronExpression,
  formatTokenBudgetPreview,
  parseMaxDelegationDepth,
  parseTokenBudgetPerRoot,
  shouldSyncBotConfigForm,
  type BotHubSubTab,
  type BotHubViewProps,
};

export function BotHubView({
  hubUrl,
  bot,
  nodes,
  projects = [],
  allBots = [],
  sessions,
  cronJobs,
  theme,
  isMacOverlay = false,
  topBarLeftInset = 0,
  initialTab = "chats",
  onSubTabChange,
  onKnowledgeDirtyChange,
  onDirtyChange,
  onBotDeleted,
  onOpenSession,
  onCreateSession,
  onRefresh,
}: BotHubViewProps) {
  const confirm = useConfirm();
  const dragProps = macDragRegionProps(Boolean(isMacOverlay));

  const knowledgeDirtyRef = useRef(false);
  const configDirtyRef = useRef(false);
  const syncedBotIdRef = useRef<string>(bot.id);
  const justSavedRef = useRef(false);
  const providerHealthAbortRef = useRef<AbortController | null>(null);
  const providerHealthSeqRef = useRef(0);
  const promptContextAbortRef = useRef<AbortController | null>(null);
  const promptContextSeqRef = useRef(0);
  const busySessionChainIdsRef = useRef<Set<string>>(new Set());
  const confirmingRef = useRef(false);
  const descTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const onKnowledgeDirtyChangeRef = useRef(onKnowledgeDirtyChange);
  onKnowledgeDirtyChangeRef.current = onKnowledgeDirtyChange;
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;

  const [subTab, setSubTab] = useState<BotHubSubTab>(initialTab);
  const [creatingSession, setCreatingSession] = useState(false);
  const [busySessionChainIds, setBusySessionChainIds] = useState<Set<string>>(() => new Set());
  const [showArchived, setShowArchived] = useState(false);
  const [chatSearchQuery, setChatSearchQuery] = useState("");
  const [knowledgeDirty, setKnowledgeDirty] = useState(false);
  const chatSearchIme = useImeCompositionGuard();

  const [providerCatalog, setProviderCatalog] = useState<ProviderCatalogEntry[]>([]);
  const [availableSkills, setAvailableSkills] = useState<SkillCatalogItem[]>([]);
  const [compiledSkillsSnapshot, setCompiledSkillsSnapshot] = useState<
    Array<{ name: string; description: string; scope?: string }>
  >([]);

  const [promptPreviewOpen, setPromptPreviewOpen] = useState(false);
  const [promptPreviewLoading, setPromptPreviewLoading] = useState(false);
  const [promptPreviewError, setPromptPreviewError] = useState<string | null>(null);
  const [promptContext, setPromptContext] = useState<CompiledKnowledgeContextResponse | null>(null);
  const [promptPreviewView, setPromptPreviewView] = useState<"full" | "layers">("full");
  const [copiedPrompt, setCopiedPrompt] = useState(false);

  const [draft, setDraft] = useState<BotConfigDraft>(() => createBotConfigDraft(bot));
  const [approvalRulesOpen, setApprovalRulesOpen] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [deletingBot, setDeletingBot] = useState(false);
  const [providerHealthEntries, setProviderHealthEntries] = useState<ProviderHealthEntry[]>([]);
  const [loadingProviderHealth, setLoadingProviderHealth] = useState(false);

  const patchDraft = useCallback(
    <K extends keyof BotConfigDraft>(key: K, value: BotConfigDraft[K]) => {
      setDraft((prev) => ({ ...prev, [key]: value }));
    },
    [],
  );

  const resetConfigFormFromBot = useCallback((targetBot: BotSummary) => {
    setDraft(createBotConfigDraft(targetBot));
  }, []);

  useEffect(() => {
    setSubTab(initialTab);
  }, [initialTab]);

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

  const loadProviderHealth = useCallback(async () => {
    providerHealthAbortRef.current?.abort();
    const ac = new AbortController();
    providerHealthAbortRef.current = ac;
    const seq = ++providerHealthSeqRef.current;
    const targetNodeId = draft.defaultNodeId || bot.defaultNodeId;
    setLoadingProviderHealth(true);
    try {
      const qs = new URLSearchParams();
      if (targetNodeId) qs.set("nodeId", targetNodeId);
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      const res = await hubFetch<{ providers: ProviderHealthEntry[] }>(
        hubUrl,
        `/api/v1/providers/health${suffix}`,
        { signal: ac.signal },
      );
      if (ac.signal.aborted || seq !== providerHealthSeqRef.current) return;
      setProviderHealthEntries(res.providers ?? []);
    } catch {
      // ignore transient or aborted health fetch error
    } finally {
      if (!ac.signal.aborted && seq === providerHealthSeqRef.current) {
        setLoadingProviderHealth(false);
      }
    }
  }, [hubUrl, draft.defaultNodeId, bot.defaultNodeId]);

  useEffect(() => {
    if (subTab === "settings") {
      void loadProviderHealth();
    }
    return () => {
      providerHealthAbortRef.current?.abort();
      providerHealthAbortRef.current = null;
      providerHealthSeqRef.current += 1;
    };
  }, [subTab, loadProviderHealth]);

  useEffect(() => {
    promptContextAbortRef.current?.abort();
    promptContextAbortRef.current = null;
    promptContextSeqRef.current += 1;
    setPromptContext(null);
    setPromptPreviewError(null);
    setPromptPreviewLoading(false);
    return () => {
      promptContextAbortRef.current?.abort();
      promptContextAbortRef.current = null;
      promptContextSeqRef.current += 1;
    };
  }, [bot.id]);

  useEffect(() => {
    let cancelled = false;
    void hubFetch<KnowledgeTreeResponse>(
      hubUrl,
      `/api/v1/bots/${encodeURIComponent(bot.id)}/knowledge/tree`,
    )
      .then((res) => {
        if (cancelled) return;
        const map = new Map<string, SkillCatalogItem>();
        const pushNode = (node: { path: string; kind: string; scope: "bot" | "global" | "external"; description?: string }) => {
          if (node.kind !== "skill") return;
          const slug = extractSkillSlugFromPath(node.path);
          if (!slug || map.has(slug)) return;
          map.set(slug, { name: slug, scope: node.scope, description: node.description, path: node.path });
        };
        for (const n of res.files ?? []) pushNode(n);
        for (const n of res.globalFiles ?? []) pushNode(n);
        for (const n of res.externalSkills ?? []) pushNode(n);
        setAvailableSkills([...map.values()].sort((a, b) => a.name.localeCompare(b.name)));
      })
      .catch(() => undefined);

    void hubFetch<CompiledKnowledgeContextResponse>(
      hubUrl,
      `/api/v1/knowledge/context?botId=${encodeURIComponent(bot.id)}`,
    )
      .then((res) => {
        if (!cancelled) setCompiledSkillsSnapshot(res.skillIndex ?? []);
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [hubUrl, bot.id, bot.updatedAt]);

  useEffect(() => {
    if (
      shouldSyncBotConfigForm({
        syncedBotId: syncedBotIdRef.current,
        nextBotId: bot.id,
        isConfigDirty: configDirtyRef.current,
        justSaved: justSavedRef.current,
      })
    ) {
      resetConfigFormFromBot(bot);
      syncedBotIdRef.current = bot.id;
      justSavedRef.current = false;
    }
  }, [bot, resetConfigFormFromBot]);

  useEffect(() => {
    const el = descTextareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(148, Math.max(54, el.scrollHeight))}px`;
  }, [draft.description, subTab]);

  const isConfigDirty = useMemo(() => isBotConfigDirty(bot, draft), [bot, draft]);
  configDirtyRef.current = isConfigDirty;

  useEffect(() => {
    const anyDirty = knowledgeDirty || isConfigDirty;
    onKnowledgeDirtyChangeRef.current?.(anyDirty);
    onDirtyChangeRef.current?.(anyDirty);
  }, [knowledgeDirty, isConfigDirty]);

  useEffect(() => {
    return () => {
      onKnowledgeDirtyChangeRef.current?.(false);
      onDirtyChangeRef.current?.(false);
    };
  }, []);

  const botNode = nodes.find((n) => n.id === bot.defaultNodeId) ?? null;
  const selectedConfigNode = nodes.find((n) => n.id === draft.defaultNodeId) ?? null;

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

  const foldedActiveChains = useMemo(
    () => filterActiveFoldedChains(foldRolloverChains(activeSessions)),
    [activeSessions],
  );
  const foldedAllChains = useMemo(() => foldRolloverChains(allBotSessions), [allBotSessions]);
  const fullChainIdsBySessionId = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const chain of foldedAllChains) {
      for (const id of chain.allIds) map.set(id, chain.allIds);
    }
    return map;
  }, [foldedAllChains]);
  const visibleChains = useMemo(() => {
    const base = showArchived ? foldedAllChains : foldedActiveChains;
    const q = chatSearchQuery.trim().toLowerCase();
    if (!q) return base;
    return base.filter((chain) => {
      const s = chain.latest;
      const title = getSessionDisplayTitle(s, bot.name).toLowerCase();
      const preview = (s.lastMessagePreview || s.firstUserPreview || "").toLowerCase();
      const branch = (s.branchName || "").toLowerCase();
      return title.includes(q) || preview.includes(q) || branch.includes(q) || s.id.toLowerCase().includes(q);
    });
  }, [showArchived, foldedAllChains, foldedActiveChains, chatSearchQuery, bot.name]);

  const botRecurringCronCount = useMemo(
    () => cronJobs.filter((j) => j.botId === bot.id && j.scheduleMode !== "once").length,
    [cronJobs, bot.id],
  );

  const knownSkillPacks = useMemo(() => {
    const packSet = new Set<string>();
    for (const p of bot.skillPacks ?? []) if (p.trim()) packSet.add(p.trim());
    for (const other of allBots) {
      for (const p of other.skillPacks ?? []) if (p.trim()) packSet.add(p.trim());
    }
    return [...packSet].sort((a, b) => a.localeCompare(b));
  }, [bot.skillPacks, allBots]);

  const filteredSkillSuggestions = useMemo(() => {
    const q = draft.skillInputDraft.trim().toLowerCase();
    return availableSkills.filter((item) =>
      !q
        ? true
        : item.name.toLowerCase().includes(q) || (item.description?.toLowerCase().includes(q) ?? false),
    );
  }, [availableSkills, draft.skillInputDraft]);

  const filteredPackSuggestions = useMemo(() => {
    const q = draft.packInputDraft.trim().toLowerCase();
    return knownSkillPacks.filter((pack) => (!q ? true : pack.toLowerCase().includes(q)));
  }, [knownSkillPacks, draft.packInputDraft]);

  const providerOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of providerCatalog) map.set(p.id, p.label);
    for (const capId of selectedConfigNode?.capabilities.acpProviders ?? []) {
      if (!map.has(capId)) map.set(capId, capId);
    }
    if (draft.defaultProvider && !map.has(draft.defaultProvider)) {
      map.set(draft.defaultProvider, draft.defaultProvider);
    }
    return [...map.entries()].map(([id, label]) => ({ id, label }));
  }, [providerCatalog, selectedConfigNode?.capabilities.acpProviders, draft.defaultProvider]);

  const modelOptions = useMemo(() => {
    const entry = providerCatalog.find((p) => p.id === draft.defaultProvider);
    const list = [...(entry?.models ?? [])];
    if (draft.defaultModel && !list.some((m) => m.id === draft.defaultModel)) {
      list.unshift({ id: draft.defaultModel, label: draft.defaultModel });
    }
    return list;
  }, [providerCatalog, draft.defaultProvider, draft.defaultModel]);

  const budgetPreview = useMemo(
    () => formatTokenBudgetPreview(draft.tokenBudgetPerRoot),
    [draft.tokenBudgetPerRoot],
  );
  const promptLayerStats = useMemo(() => computePromptLayerStats(promptContext), [promptContext]);

  const loadCompiledPromptContext = useCallback(async () => {
    promptContextAbortRef.current?.abort();
    const ac = new AbortController();
    promptContextAbortRef.current = ac;
    const seq = ++promptContextSeqRef.current;
    setPromptPreviewLoading(true);
    setPromptPreviewError(null);
    try {
      const res = await hubFetch<CompiledKnowledgeContextResponse>(
        hubUrl,
        `/api/v1/knowledge/context?botId=${encodeURIComponent(bot.id)}`,
        { signal: ac.signal },
      );
      if (ac.signal.aborted || seq !== promptContextSeqRef.current) return;
      setPromptContext(res);
    } catch (err) {
      if (ac.signal.aborted || seq !== promptContextSeqRef.current) return;
      setPromptPreviewError(err instanceof Error ? err.message : "加载编译后 System Prompt 失败");
    } finally {
      if (!ac.signal.aborted && seq === promptContextSeqRef.current) {
        setPromptPreviewLoading(false);
      }
    }
  }, [hubUrl, bot.id]);

  const openPromptPreview = useCallback(() => {
    setPromptPreviewOpen(true);
    void loadCompiledPromptContext();
  }, [loadCompiledPromptContext]);

  async function handleChangeSubTab(next: BotHubSubTab) {
    if (next === subTab || confirmingRef.current) return;
    if (subTab === "knowledge" && knowledgeDirtyRef.current) {
      confirmingRef.current = true;
      try {
        const ok = await confirm({
          title: "放弃未保存的知识库修改？",
          description: "当前 Bot 知识文件仍有未提交的编辑，切换标签页后这些编辑将被清空。",
          confirmLabel: "放弃修改并切换",
          cancelLabel: "留在当前页",
          variant: "danger",
        });
        if (!ok) return;
        knowledgeDirtyRef.current = false;
        setKnowledgeDirty(false);
      } finally {
        confirmingRef.current = false;
      }
    } else if (subTab === "settings" && configDirtyRef.current) {
      confirmingRef.current = true;
      try {
        const ok = await confirm({
          title: "放弃未保存的 Bot 配置修改？",
          description: "当前 Bot 配置表单仍有未保存的修改，切换标签页后这些更改将被还原。",
          confirmLabel: "放弃修改并切换",
          cancelLabel: "留在当前页",
          variant: "danger",
        });
        if (!ok) return;
        resetConfigFormFromBot(bot);
      } finally {
        confirmingRef.current = false;
      }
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

  async function runWithSessionChainLock(chainKey: string, task: () => Promise<void>) {
    if (busySessionChainIdsRef.current.has(chainKey)) return;
    busySessionChainIdsRef.current.add(chainKey);
    setBusySessionChainIds(new Set(busySessionChainIdsRef.current));
    try {
      await task();
    } finally {
      busySessionChainIdsRef.current.delete(chainKey);
      setBusySessionChainIds(new Set(busySessionChainIdsRef.current));
    }
  }

  async function handleTogglePinSession(e: React.MouseEvent, chain: FoldedSessionChain<SessionSummary>) {
    e.stopPropagation();
    const sess = chain.latest;
    await runWithSessionChainLock(chain.rootId, async () => {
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
    });
  }

  async function handleToggleArchiveSession(e: React.MouseEvent, chain: FoldedSessionChain<SessionSummary>) {
    e.stopPropagation();
    await runWithSessionChainLock(chain.rootId, async () => {
      const sess = chain.latest;
      const nextArchived = !sess.archived;
      const rawIds = fullChainIdsBySessionId.get(sess.id) ?? chain.allIds;
      const targetIds = [...new Set(rawIds.length > 0 ? rawIds : [sess.id])];
      try {
        const results = await Promise.allSettled(
          targetIds.map((id) =>
            hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(id)}`, {
              method: "PATCH",
              body: JSON.stringify({ archived: nextArchived }),
            }),
          ),
        );
        const failures = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
        if (failures.length === targetIds.length) throw failures[0]!.reason;
        if (failures.length > 0) {
          toast.warning(
            nextArchived
              ? `已归档 ${targetIds.length - failures.length}/${targetIds.length} 段会话`
              : `已恢复 ${targetIds.length - failures.length}/${targetIds.length} 段会话`,
          );
        } else {
          const suffix = targetIds.length > 1 ? `（共 ${targetIds.length} 段滚新历史）` : "";
          toast.success(nextArchived ? `已归档会话${suffix}` : `已恢复会话${suffix}`);
        }
        onRefresh();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "归档操作失败");
      }
    });
  }

  async function handleDeleteSession(e: React.MouseEvent, chain: FoldedSessionChain<SessionSummary>) {
    e.stopPropagation();
    await runWithSessionChainLock(chain.rootId, async () => {
      const sess = chain.latest;
      const rawIds = fullChainIdsBySessionId.get(sess.id) ?? chain.allIds;
      const targetIds = [...new Set(rawIds.length > 0 ? rawIds : [sess.id])];
      const ok = await confirm({
        title:
          targetIds.length > 1
            ? `永久删除该会话（含 ${targetIds.length} 段滚新历史）？`
            : "永久删除该会话？",
        description:
          targetIds.length > 1
            ? "将从 Hub 数据库级联删除该滚新链的全部历史分段及其消息记录（不会删除代码仓库文件）。此操作不可撤销。"
            : "将从 Hub 数据库删除此会话及其消息历史（不会删除代码仓库文件）。此操作不可撤销。",
        detail: `${getSessionDisplayTitle(sess, bot.name)} (${sess.id})`,
        confirmLabel: "确认删除",
        variant: "danger",
      });
      if (!ok) return;
      try {
        let deletedCount = 0;
        let lastError: unknown = null;
        for (const id of [...targetIds].reverse()) {
          try {
            await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
            deletedCount += 1;
          } catch (err) {
            lastError = err;
          }
        }
        if (deletedCount === 0 && lastError) throw lastError;
        if (deletedCount < targetIds.length) {
          toast.warning(`已删除 ${deletedCount}/${targetIds.length} 段会话`);
        } else {
          toast.success(
            targetIds.length > 1 ? `已删除会话（共 ${targetIds.length} 段滚新历史）` : "已删除会话",
          );
        }
        onRefresh();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "删除会话失败");
      }
    });
  }

  function addEnabledSkill(rawSkill: string) {
    const parts = rawSkill.split(/[,，\n]+/).map((s) => s.trim()).filter(Boolean);
    if (parts.length === 0) return;
    setDraft((prev) => ({
      ...prev,
      enabledSkillsList: parts.includes("*")
        ? ["*"]
        : normalizeStringList([...prev.enabledSkillsList.filter((s) => s !== "*"), ...parts]),
      skillInputDraft: "",
    }));
  }

  function toggleEnabledSkill(skillName: string) {
    setDraft((prev) => ({
      ...prev,
      enabledSkillsList: prev.enabledSkillsList.includes(skillName)
        ? prev.enabledSkillsList.filter((s) => s !== skillName)
        : normalizeStringList([...prev.enabledSkillsList.filter((s) => s !== "*"), skillName]),
    }));
  }

  function addSkillPack(rawPack: string) {
    const parts = rawPack.split(/[,，\n]+/).map((s) => s.trim()).filter(Boolean);
    if (parts.length === 0) return;
    setDraft((prev) => ({
      ...prev,
      skillPacksList: normalizeStringList([...prev.skillPacksList, ...parts]),
      packInputDraft: "",
    }));
  }

  function toggleSkillPack(packName: string) {
    setDraft((prev) => ({
      ...prev,
      skillPacksList: prev.skillPacksList.includes(packName)
        ? prev.skillPacksList.filter((p) => p !== packName)
        : normalizeStringList([...prev.skillPacksList, packName]),
    }));
  }

  function toggleToolGroup(group: McpToolGroup) {
    setDraft((prev) => {
      if (prev.toolGroupsList.length === 0) {
        const next = new Set<McpToolGroup>(DEFAULT_MCP_TOOL_GROUPS);
        if (next.has(group)) {
          if (group !== "core") next.delete(group);
        } else {
          next.add(group);
        }
        return { ...prev, toolGroupsList: [...next].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) };
      }
      if (group === "core") return prev;
      const next = new Set<McpToolGroup>(prev.toolGroupsList);
      next.add("core");
      if (next.has(group)) next.delete(group);
      else next.add(group);
      return { ...prev, toolGroupsList: [...next].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) };
    });
  }

  function applyToolGroupPreset(preset: keyof typeof MCP_TOOL_GROUP_PRESETS | "default") {
    patchDraft(
      "toolGroupsList",
      preset === "default"
        ? []
        : [...MCP_TOOL_GROUP_PRESETS[preset].groups].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  }

  async function handleSaveSettings(e: React.FormEvent) {
    e.preventDefault();
    if (!isConfigDirty) return;
    const trimmedBudget = draft.tokenBudgetPerRoot.trim();
    const parsedBudget = parseTokenBudgetPerRoot(trimmedBudget);
    if (trimmedBudget !== "" && parsedBudget === undefined) {
      toast.error("根任务 Token 预算必须为非负整数（填 0 表示无上限）");
      return;
    }
    setSavingSettings(true);
    try {
      const payload = buildBotSettingsPatchPayload(bot, draft, parsedBudget);
      await hubFetch(hubUrl, `/api/v1/bots/${encodeURIComponent(bot.id)}`, {
        method: "PATCH",
        body: JSON.stringify(payload),
      });
      justSavedRef.current = true;
      toast.success(`已更新 ${draft.name.trim() || bot.name} 的配置`);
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

  async function handleCopyPrompt() {
    if (!promptContext?.systemPromptSection) return;
    const ok = await copyTextToClipboard(promptContext.systemPromptSection);
    if (ok) {
      setCopiedPrompt(true);
      toast.success("已复制编译后完整 System Prompt");
      window.setTimeout(() => setCopiedPrompt(false), 1600);
    } else {
      toast.error("复制失败，请手动选中复制");
    }
  }

  const fallbackAddRow = (
    <div className="nous-form-grid-fallback">
      <select
        className="ui-select mono"
        value={draft.newFallbackProvider}
        onChange={(e) => {
          const prov = e.target.value;
          const cat = providerCatalog.find((p) => p.id === prov);
          setDraft((prev) => ({
            ...prev,
            newFallbackProvider: prov,
            newFallbackModel: cat?.defaultModel && !prev.newFallbackModel ? cat.defaultModel : prev.newFallbackModel,
          }));
        }}
      >
        <option value="">选择备用 Provider...</option>
        {providerOptions.map((opt) => (
          <option key={opt.id} value={opt.id}>
            {opt.label} ({opt.id})
          </option>
        ))}
      </select>
      <input
        className="ui-input mono"
        placeholder="备用模型 ID (如 claude-sonnet-4-6)"
        value={draft.newFallbackModel}
        onChange={(e) => patchDraft("newFallbackModel", e.target.value)}
      />
      <select
        className="ui-select mono"
        value={draft.newFallbackEffort}
        onChange={(e) => patchDraft("newFallbackEffort", e.target.value as "" | FallbackEffortLevel)}
      >
        <option value="">继承 effort</option>
        <option value="off">off</option>
        <option value="minimal">minimal</option>
        <option value="low">low</option>
        <option value="medium">medium</option>
        <option value="high">high</option>
        <option value="xhigh">xhigh</option>
        <option value="max">max</option>
      </select>
      <button
        type="button"
        className="ui-btn ui-btn-subtle ui-btn-xs"
        style={{ height: 32, padding: "0 10px" }}
        disabled={!draft.newFallbackProvider.trim() || !draft.newFallbackModel.trim()}
        onClick={() => {
          const prov = draft.newFallbackProvider.trim();
          const mod = draft.newFallbackModel.trim();
          if (!prov || !mod) return;
          if (draft.fallbackProvidersList.some((item) => item.provider === prov && item.model === mod)) {
            toast.warning("该备用 Provider/Model 已存在");
            return;
          }
          setDraft((prev) => ({
            ...prev,
            fallbackProvidersList: [
              ...prev.fallbackProvidersList,
              { provider: prov, model: mod, ...(prev.newFallbackEffort ? { effort: prev.newFallbackEffort } : {}) },
            ],
            newFallbackProvider: "",
            newFallbackModel: "",
            newFallbackEffort: "",
          }));
        }}
      >
        <Plus size={12} />
        <span>添加</span>
      </button>
    </div>
  );

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", minWidth: 0 }}>
      <header
        className="nous-topbar"
        {...dragProps}
        style={{
          padding: `0 16px 0 ${Math.max(16, topBarLeftInset)}px`,
          background: "var(--bg-canvas)",
          flexWrap: "nowrap",
        }}
      >
        <div {...dragProps} className="nous-topbar-title-block">
          <div
            style={{
              width: 26,
              height: 26,
              borderRadius: "var(--radius-sm)",
              background: "var(--accent-soft)",
              color: "var(--accent-primary)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              fontWeight: 700,
              fontSize: 13,
              flexShrink: 0,
            }}
          >
            {bot.name.slice(0, 1).toUpperCase()}
          </div>
          <h1
            {...dragProps}
            className="nous-topbar-title"
            title={bot.name}
            style={{ fontSize: "var(--font-size-md)", fontWeight: 650 }}
          >
            {bot.name}
          </h1>
          <span
            className={`ui-badge ${botNode?.status === "online" ? "ui-badge-ok" : "ui-badge-danger"} nous-topbar-secondary-badge`}
            style={{ flexShrink: 0 }}
          >
            <span className={`status-dot ${botNode?.status === "online" ? "online" : "offline"}`} />
            <span>{botNode ? formatNodeDisplay(botNode) : bot.defaultNodeId}</span>
          </span>
          <span
            className={`ui-badge mono ${formatPermissionBadge(bot.permissionPolicy).level === "L0" ? "ui-badge-warn" : ""} nous-topbar-secondary-badge`}
            style={{ flexShrink: 0 }}
            title={formatPermissionBadge(bot.permissionPolicy).fullLabel}
          >
            {formatPermissionBadge(bot.permissionPolicy).shortLabel}
          </span>
          <span
            className="mono nous-topbar-secondary-badge"
            title={`${bot.defaultProvider} / ${bot.defaultModel} · ${bot.defaultEffort}`}
            style={{
              fontSize: 11.5,
              color: "var(--text-muted)",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              minWidth: 0,
              flexShrink: 1,
            }}
          >
            {bot.defaultProvider}/{bot.defaultModel}
          </span>
          <div {...dragProps} className="nous-topbar-drag-spacer" />
        </div>

        <div className="nous-topbar-actions">
          <button
            type="button"
            className="ui-btn ui-btn-subtle ui-btn-sm"
            onClick={openPromptPreview}
            title="编译后完整 System Prompt 预览 (L1 SOUL + L2 INVARIANTS + L3 Skill 索引)"
            aria-label="System Prompt 预览"
          >
            <FileCode2 size={13} />
            <span className="nous-topbar-btn-label">System Prompt 预览</span>
          </button>
          <button
            type="button"
            className="ui-btn ui-btn-primary ui-btn-sm"
            disabled={creatingSession}
            onClick={() => void handleStartChat()}
            title="新建会话"
            aria-label="新建会话"
          >
            <Plus size={14} />
            <span className="nous-topbar-btn-label">{creatingSession ? "创建中..." : "新建会话"}</span>
          </button>
        </div>
      </header>

      <div className="nous-mobile-meta-strip">
        <span className={`ui-badge ${botNode?.status === "online" ? "ui-badge-ok" : "ui-badge-danger"}`}>
          <span className={`status-dot ${botNode?.status === "online" ? "online" : "offline"}`} />
          <span>{botNode ? formatNodeDisplay(botNode) : bot.defaultNodeId}</span>
        </span>
        <span
          className={`ui-badge mono ${formatPermissionBadge(bot.permissionPolicy).level === "L0" ? "ui-badge-warn" : ""}`}
          title={formatPermissionBadge(bot.permissionPolicy).fullLabel}
        >
          {formatPermissionBadge(bot.permissionPolicy).shortLabel}
        </span>
        <span className="ui-badge mono" title={`${bot.defaultProvider} / ${bot.defaultModel} · ${bot.defaultEffort}`}>
          {bot.defaultProvider}/{bot.defaultModel}
        </span>
      </div>

      <div
        style={{
          padding: "0 16px",
          borderBottom: "1px solid var(--border-hairline)",
          background: "var(--bg-canvas)",
          flexShrink: 0,
        }}
      >
        {bot.description && (
          <div
            style={{
              paddingTop: 6,
              fontSize: 12,
              color: "var(--text-secondary)",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
            title={bot.description}
          >
            {bot.description}
          </div>
        )}
        <Tabs.Root value={subTab} activationMode="manual" onValueChange={(v) => void handleChangeSubTab(v as BotHubSubTab)}>
          <div className="nous-scroll-tabs-wrap">
            <Tabs.List className="nous-scroll-tabs">
              {(
                [
                  { id: "chats", label: `对话 (${foldedActiveChains.length})`, icon: MessageSquare },
                  { id: "knowledge", label: "知识与技能 (SOUL & Skills)", icon: BookOpen },
                  { id: "cron", label: `定时任务 (${botRecurringCronCount})`, icon: Clock },
                  { id: "settings", label: isConfigDirty ? "配置 (未保存)" : "配置 (模型 / 权限)", icon: Settings },
                ] as const
              ).map((item) => {
                const Icon = item.icon;
                const active = subTab === item.id;
                return (
                  <Tabs.Trigger
                    key={item.id}
                    value={item.id}
                    className="nous-touch-target"
                    style={{
                      border: "none",
                      borderBottom: `2px solid ${active ? "var(--accent-primary)" : "transparent"}`,
                      background: "transparent",
                      padding: "8px 12px 9px",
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
          </div>
        </Tabs.Root>
      </div>

      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: subTab === "knowledge" ? "hidden" : "auto",
          padding: subTab === "knowledge" ? "12px 16px" : "20px 24px",
          display: subTab === "knowledge" ? "flex" : "block",
          flexDirection: "column",
        }}
      >
        {subTab === "chats" && (
          <BotChatsTab
            bot={bot}
            visibleChains={visibleChains}
            archivedCount={archivedSessions.length}
            showArchived={showArchived}
            onToggleShowArchived={() => setShowArchived((v) => !v)}
            chatSearchQuery={chatSearchQuery}
            onChatSearchChange={setChatSearchQuery}
            chatSearchCompositionProps={chatSearchIme.compositionProps}
            creatingSession={creatingSession}
            busySessionChainIds={busySessionChainIds}
            onStartChat={() => void handleStartChat()}
            onOpenSession={onOpenSession}
            onTogglePinSession={(e, chain) => void handleTogglePinSession(e, chain)}
            onToggleArchiveSession={(e, chain) => void handleToggleArchiveSession(e, chain)}
            onDeleteSession={(e, chain) => void handleDeleteSession(e, chain)}
          />
        )}

        {subTab === "knowledge" && (
          <BotKnowledgePanel
            hubUrl={hubUrl}
            bot={bot}
            theme={theme}
            onOpenPromptPreview={openPromptPreview}
            onDirtyChange={(dirty) => {
              knowledgeDirtyRef.current = dirty;
              setKnowledgeDirty(dirty);
            }}
          />
        )}

        {subTab === "cron" && (
          <BotCronTab
            hubUrl={hubUrl}
            bot={bot}
            cronJobs={cronJobs}
            onOpenSession={onOpenSession}
            onRefresh={onRefresh}
          />
        )}

        {subTab === "settings" && (
          <form
            onSubmit={(e) => void handleSaveSettings(e)}
            style={{ maxWidth: 840, width: "100%", margin: "0 auto", display: "flex", flexDirection: "column", gap: 16 }}
          >
            <BotRuntimeConfigSection
              hubUrl={hubUrl}
              bot={bot}
              nodes={nodes}
              projects={projects}
              isConfigDirty={isConfigDirty}
              name={draft.name}
              onNameChange={(v) => patchDraft("name", v)}
              description={draft.description}
              onDescriptionChange={(v) => patchDraft("description", v)}
              descTextareaRef={descTextareaRef}
              defaultNodeId={draft.defaultNodeId}
              onDefaultNodeIdChange={(v) => patchDraft("defaultNodeId", v)}
              homeDir={draft.homeDir}
              onHomeDirChange={(v) => patchDraft("homeDir", v)}
              defaultProjectId={draft.defaultProjectId}
              onDefaultProjectIdChange={(v) => patchDraft("defaultProjectId", v)}
              providerCatalog={providerCatalog}
              providerOptions={providerOptions}
              modelOptions={modelOptions}
              defaultProvider={draft.defaultProvider}
              onDefaultProviderChange={(v) => patchDraft("defaultProvider", v)}
              defaultModel={draft.defaultModel}
              onDefaultModelChange={(v) => patchDraft("defaultModel", v)}
              customModelMode={draft.customModelMode}
              onToggleCustomModelMode={() => patchDraft("customModelMode", !draft.customModelMode)}
              defaultEffort={draft.defaultEffort}
              onDefaultEffortChange={(v) => patchDraft("defaultEffort", v)}
              permissionsSection={
                <BotPermissionsGuardrailsSection
                  bot={bot}
                  permissionPolicy={draft.permissionPolicy}
                  onPermissionPolicyChange={(v) => patchDraft("permissionPolicy", v)}
                  acpPermissionPolicy={draft.acpPermissionPolicy}
                  onAcpPermissionPolicyChange={(v) => patchDraft("acpPermissionPolicy", v)}
                  maxDelegationDepth={draft.maxDelegationDepth}
                  onMaxDelegationDepthChange={(v) => patchDraft("maxDelegationDepth", v)}
                  tokenBudgetPerRoot={draft.tokenBudgetPerRoot}
                  onTokenBudgetPerRootChange={(v) => patchDraft("tokenBudgetPerRoot", v)}
                  budgetPreview={budgetPreview}
                  approvalRulesOpen={approvalRulesOpen}
                  onToggleApprovalRulesOpen={() => setApprovalRulesOpen((v) => !v)}
                  safeCleanRootsText={draft.safeCleanRootsText}
                  onSafeCleanRootsTextChange={(v) => patchDraft("safeCleanRootsText", v)}
                  protectedBranchesText={draft.protectedBranchesText}
                  onProtectedBranchesTextChange={(v) => patchDraft("protectedBranchesText", v)}
                  softRuleOverrides={draft.softRuleOverrides}
                  onSoftRuleOverridesChange={(updater) =>
                    setDraft((prev) => ({
                      ...prev,
                      softRuleOverrides:
                        typeof updater === "function" ? updater(prev.softRuleOverrides) : updater,
                    }))
                  }
                />
              }
              availableSkills={availableSkills}
              compiledSkillsSnapshot={compiledSkillsSnapshot}
              enabledSkillsList={draft.enabledSkillsList}
              onEnabledSkillsChange={(v) => patchDraft("enabledSkillsList", v)}
              onAddEnabledSkill={addEnabledSkill}
              onToggleEnabledSkill={toggleEnabledSkill}
              skillInputDraft={draft.skillInputDraft}
              onSkillInputDraftChange={(v) => patchDraft("skillInputDraft", v)}
              filteredSkillSuggestions={filteredSkillSuggestions}
              skillPacksList={draft.skillPacksList}
              onSkillPacksChange={(v) => patchDraft("skillPacksList", v)}
              onAddSkillPack={addSkillPack}
              onToggleSkillPack={toggleSkillPack}
              packInputDraft={draft.packInputDraft}
              onPackInputDraftChange={(v) => patchDraft("packInputDraft", v)}
              filteredPackSuggestions={filteredPackSuggestions}
              toolGroupsTestId="bot-tool-groups-section"
              toolGroupsList={draft.toolGroupsList}
              onToggleToolGroup={toggleToolGroup}
              onApplyToolGroupPreset={applyToolGroupPreset}
              mcpServersSlot={<BotMcpServersCard key={bot.id} hubUrl={hubUrl} bot={bot} onRefresh={onRefresh} />}
              failoverEnabled={draft.failoverEnabled}
              onFailoverEnabledChange={(v) => patchDraft("failoverEnabled", v)}
              failoverMaxAttempts={draft.failoverMaxAttempts}
              onFailoverMaxAttemptsChange={(v) => patchDraft("failoverMaxAttempts", v)}
              failoverFailureThreshold={draft.failoverFailureThreshold}
              onFailoverFailureThresholdChange={(v) => patchDraft("failoverFailureThreshold", v)}
              failoverCooldownSec={draft.failoverCooldownSec}
              onFailoverCooldownSecChange={(v) => patchDraft("failoverCooldownSec", v)}
              fallbackProvidersList={draft.fallbackProvidersList}
              onFallbackProvidersChange={(updater) =>
                setDraft((prev) => ({
                  ...prev,
                  fallbackProvidersList:
                    typeof updater === "function" ? updater(prev.fallbackProvidersList) : updater,
                }))
              }
              fallbackAddRow={fallbackAddRow}
              providerHealthEntries={providerHealthEntries}
              loadingProviderHealth={loadingProviderHealth}
              onReloadProviderHealth={loadProviderHealth}
            />

            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <button
                  type="submit"
                  className="ui-btn ui-btn-primary"
                  disabled={!isConfigDirty || savingSettings || budgetPreview.isError}
                >
                  <Save size={14} />
                  <span>{savingSettings ? "保存中..." : "保存 Bot 配置"}</span>
                </button>
                {isConfigDirty && (
                  <button
                    type="button"
                    className="ui-btn ui-btn-subtle ui-btn-sm"
                    onClick={() => resetConfigFormFromBot(bot)}
                  >
                    <RotateCcw size={13} />
                    <span>还原修改</span>
                  </button>
                )}
              </div>

              <button
                type="button"
                className="ui-btn ui-btn-danger-ghost"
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

      <BotPromptPreviewDialog
        botName={bot.name}
        open={promptPreviewOpen}
        onOpenChange={setPromptPreviewOpen}
        loading={promptPreviewLoading}
        error={promptPreviewError}
        context={promptContext}
        layerStats={promptLayerStats}
        viewMode={promptPreviewView}
        onViewModeChange={setPromptPreviewView}
        copiedPrompt={copiedPrompt}
        onReload={() => void loadCompiledPromptContext()}
        onCopy={() => void handleCopyPrompt()}
      />
    </div>
  );
}
