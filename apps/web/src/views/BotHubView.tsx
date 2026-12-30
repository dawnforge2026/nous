import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as Tabs from "@radix-ui/react-tabs";
import { toast } from "sonner";
import { useImeCompositionGuard } from "../lib/ime.js";
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowUp,
  Bookmark,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  FileCode2,
  GitBranch,
  Layers,
  MessageSquare,
  Package,
  Pause,
  Pencil,
  Pin,
  PinOff,
  Play,
  Plus,
  RefreshCw,
  Rocket,
  RotateCcw,
  Save,
  Search,
  Settings,
  ShieldAlert,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import "../styles/views-v2.css";
import {
  formatByteSize,
  formatCompactNumber,
  formatNodeDisplay,
  formatPermissionBadge,
  formatRelativeTime,
  getSessionDisplayTitle,
  hubFetch,
  resetProviderCircuit,
  DEFAULT_MCP_TOOL_GROUPS,
  DEFAULT_PROTECTED_BRANCH_PATTERNS,
  MCP_TOOL_GROUP_META,
  MCP_TOOL_GROUP_PRESETS,
  MCP_TOOL_GROUPS,
  normalizePermissionCapability,
  utf8ByteLength,
  type ApprovalRuleOverrideMode,
  type ApprovalRulesConfig,
  type BotSummary,
  type CronJobRecord,
  type FailoverPolicy,
  type FallbackProviderTarget,
  type KnowledgeTreeResponse,
  type McpToolGroup,
  type NodeSummary,
  type PermissionCapability,
  type ProjectSummary,
  type ProviderCatalogEntry,
  type ProviderHealthEntry,
  type SessionSummary,
} from "../lib/api.js";
import { copyTextToClipboard, macDragRegionProps } from "../lib/platform.js";
import {
  filterActiveFoldedChains,
  foldRolloverChains,
  getSessionStatusMeta,
  stripMarkdownSummary,
  type FoldedSessionChain,
} from "../lib/rollover-chains.js";
import { BotMcpServersCard } from "../components/BotMcpServersCard.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import { dispatchOpenTemplateManager } from "../lib/prompt-templates.js";

const LazyBotKnowledgeEditor = lazy(() =>
  import("../components/BotKnowledgeEditor.js").then((m) => ({ default: m.BotKnowledgeEditor })),
);

function BotKnowledgeSkeleton() {
  return (
    <div style={{ padding: 16, display: "flex", flexDirection: "column", gap: 10 }}>
      <div className="nous-skeleton" style={{ height: 28, width: "44%" }} />
      <div className="nous-skeleton" style={{ height: 280, width: "100%" }} />
    </div>
  );
}

export type BotHubSubTab = "chats" | "knowledge" | "cron" | "settings";

export const DEFAULT_TOKEN_BUDGET_PER_ROOT = 10_000_000;

/**
 * Pure guard determining whether incoming `bot` prop updates should reset the Settings form.
 * Preserves unsaved edits across background `bots` refreshes and MCP server edits unless:
 * - the active Bot changed (`syncedBotId !== nextBotId`),
 * - the form is clean (`!isConfigDirty`), or
 * - the user just saved Settings (`justSaved === true`).
 */
export function shouldSyncBotConfigForm(params: {
  syncedBotId: string | null;
  nextBotId: string;
  isConfigDirty: boolean;
  justSaved: boolean;
}): boolean {
  if (params.syncedBotId !== params.nextBotId) return true;
  if (params.justSaved) return true;
  return !params.isConfigDirty;
}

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

/**
 * Formats a human-readable token budget preview next to the numeric input (PR-C-5).
 */
export function formatTokenBudgetPreview(raw: string): {
  label: string;
  isError: boolean;
} {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return {
      label: `默认 ${DEFAULT_TOKEN_BUDGET_PER_ROOT.toLocaleString("en-US")} ≈ ${formatCompactNumber(DEFAULT_TOKEN_BUDGET_PER_ROOT)}`,
      isError: false,
    };
  }
  const parsed = parseTokenBudgetPerRoot(trimmed);
  if (parsed === undefined) {
    return { label: "无效数值（请输入非负整数）", isError: true };
  }
  if (parsed === 0) {
    return { label: "0 = 无上限", isError: false };
  }
  return {
    label: `${parsed.toLocaleString("en-US")} ≈ ${formatCompactNumber(parsed)}`,
    isError: false,
  };
}

/**
 * Estimates LLM tokens cleanly for mixed CJK/ASCII text (~1.6 chars/token CJK, ~4 chars/token ASCII).
 */
function estimatePromptTokens(text: string): number {
  if (!text) return 0;
  let cjkCount = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x2e80 && code <= 0x9fff) cjkCount += 1;
  }
  const asciiCount = text.length - cjkCount;
  return Math.max(1, Math.ceil(cjkCount / 1.5 + asciiCount / 4));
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

interface CompiledKnowledgeContextResponse {
  soulMd: string;
  invariantsMd: string;
  invariants?: Array<unknown>;
  skillIndex: Array<{
    name: string;
    description: string;
    scope?: string;
    referenceCount?: number;
  }>;
  systemPromptSection: string;
  byteSize: number;
  truncated?: boolean;
  warnings?: string[];
}

interface SkillCatalogItem {
  name: string;
  scope: "bot" | "global" | "external";
  description?: string;
  path: string;
}

function extractSkillSlugFromPath(path: string): string | null {
  const m =
    /^external\/([^/]+)\/SKILL\.md$/i.exec(path) ??
    /^global\/skills\/([^/]+)\/SKILL\.md$/i.exec(path) ??
    /^bots\/[^/]+\/skills\/([^/]+)\/SKILL\.md$/i.exec(path);
  return m?.[1] ?? null;
}

function normalizeStringList(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const clean = raw.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function stringListsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export interface BotHubViewProps {
  hubUrl: string;
  bot: BotSummary;
  nodes: NodeSummary[];
  projects?: ProjectSummary[];
  /** Optional full Bot list used to suggest existing Skill Packs across Bots. */
  allBots?: BotSummary[];
  sessions: SessionSummary[];
  cronJobs: CronJobRecord[];
  theme: "light" | "dark";
  /** True only on macOS Overlay titlebar; Windows/Linux never attach in-page drag regions. */
  isMacOverlay?: boolean;
  /** Optional left clearance (px) for macOS Overlay traffic lights when sidebar is collapsed. */
  topBarLeftInset?: number;
  initialTab?: BotHubSubTab;
  onSubTabChange?: (tab: BotHubSubTab) => void;
  onKnowledgeDirtyChange?: (dirty: boolean) => void;
  /** Optional unified dirty flag covering both Knowledge editor and Config tab edits. */
  onDirtyChange?: (dirty: boolean) => void;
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

const PERMISSION_HELP: Record<PermissionCapability, string> = {
  L0: "L0（只读）：仅允许读取与检索，硬拒绝一切写文件、Shell 执行、L1/L2 工具及事项写操作（优先级高于 bypass）。",
  L1: "L1（可读写 · 高危必审）：允许本地读写开发、建 Worktree 与多 Bot 委派；遇到任何 L2 高危命令或外部写操作一律强制弹主人审批。",
};

const SKILL_SCOPE_LABELS: Record<SkillCatalogItem["scope"], string> = {
  bot: "Bot 专属",
  global: "全局",
  external: "外部",
};

const CONFIGURABLE_SOFT_L2_RULES: ReadonlyArray<{
  id: string;
  label: string;
  description: string;
}> = [
  {
    id: "git_push_feature",
    label: "特性分支推送 (git_push_feature)",
    description: "非强推且目标分支不在受保护分支清单内的常规 git push（如 feat/*、fix/*）",
  },
  {
    id: "rm_recursive_force",
    label: "递归强删 (rm_recursive_force)",
    description: "安全临时目录 / safeCleanRoots 之外的 rm -rf 操作",
  },
  {
    id: "powershell_remove_item_force",
    label: "PowerShell 递归强删 (powershell_remove_item_force)",
    description: "安全临时目录 / safeCleanRoots 之外的 Remove-Item -Recurse -Force",
  },
  {
    id: "windows_rmdir_s",
    label: "Windows 目录强删 (windows_rmdir_s)",
    description: "安全临时目录 / safeCleanRoots 之外的 rmdir /s 操作",
  },
];

function parseMultilineOrCsvList(raw: string): string[] {
  return normalizeStringList(raw.split(/[\r\n,，]+/));
}

function normalizeRuleOverridesRecord(
  raw?: Record<string, ApprovalRuleOverrideMode>,
): Record<string, ApprovalRuleOverrideMode> {
  const out: Record<string, ApprovalRuleOverrideMode> = {};
  for (const key of Object.keys(raw ?? {}).sort()) {
    const val = raw?.[key];
    if (val) out[key] = val;
  }
  return out;
}

type FallbackEffortLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
type EditableFallbackProviderTarget = Omit<FallbackProviderTarget, "effort"> & {
  effort?: FallbackEffortLevel;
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

  // Provider model catalog & knowledge skill catalog for Config pickers
  const [providerCatalog, setProviderCatalog] = useState<ProviderCatalogEntry[]>([]);
  const [availableSkills, setAvailableSkills] = useState<SkillCatalogItem[]>([]);
  const [compiledSkillsSnapshot, setCompiledSkillsSnapshot] = useState<
    Array<{ name: string; description: string; scope?: string }>
  >([]);

  // Compiled System Prompt Preview drawer/modal state (PR-C-5)
  const [promptPreviewOpen, setPromptPreviewOpen] = useState(false);
  const [promptPreviewLoading, setPromptPreviewLoading] = useState(false);
  const [promptPreviewError, setPromptPreviewError] = useState<string | null>(null);
  const [promptContext, setPromptContext] = useState<CompiledKnowledgeContextResponse | null>(null);
  const [promptPreviewView, setPromptPreviewView] = useState<"full" | "layers">("full");
  const [copiedPrompt, setCopiedPrompt] = useState(false);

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
  // Fine-grained Approval Rules state (Wave A1)
  const [approvalRulesOpen, setApprovalRulesOpen] = useState(false);
  const [safeCleanRootsText, setSafeCleanRootsText] = useState(() =>
    (bot.approvalRules?.safeCleanRoots ?? []).join("\n"),
  );
  const [protectedBranchesText, setProtectedBranchesText] = useState(() =>
    (
      bot.approvalRules?.protectedBranchPatterns &&
      bot.approvalRules.protectedBranchPatterns.length > 0
        ? bot.approvalRules.protectedBranchPatterns
        : [...DEFAULT_PROTECTED_BRANCH_PATTERNS]
    ).join(", "),
  );
  const [softRuleOverrides, setSoftRuleOverrides] = useState<
    Record<string, ApprovalRuleOverrideMode>
  >(() => normalizeRuleOverridesRecord(bot.approvalRules?.ruleOverrides));
  const [homeDir, setHomeDir] = useState(bot.homeDir);
  const [enabledSkillsList, setEnabledSkillsList] = useState<string[]>(() =>
    normalizeStringList(bot.enabledSkills ?? []),
  );
  const [skillPacksList, setSkillPacksList] = useState<string[]>(() =>
    normalizeStringList(bot.skillPacks ?? []),
  );
  const [toolGroupsList, setToolGroupsList] = useState<McpToolGroup[]>(() =>
    [...(bot.toolGroups ?? [])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  const [skillInputDraft, setSkillInputDraft] = useState("");
  const [skillDropdownOpen, setSkillDropdownOpen] = useState(false);
  const [packInputDraft, setPackInputDraft] = useState("");
  const [packDropdownOpen, setPackDropdownOpen] = useState(false);
  const skillIme = useImeCompositionGuard();
  const packIme = useImeCompositionGuard();
  const [hoveredPack, setHoveredPack] = useState<string | null>(null);
  const [maxDelegationDepth, setMaxDelegationDepth] = useState(String(bot.maxDelegationDepth ?? 3));
  const [tokenBudgetPerRoot, setTokenBudgetPerRoot] = useState(
    bot.tokenBudgetPerRoot !== undefined && bot.tokenBudgetPerRoot !== null
      ? String(bot.tokenBudgetPerRoot)
      : String(DEFAULT_TOKEN_BUDGET_PER_ROOT),
  );
  const [savingSettings, setSavingSettings] = useState(false);
  const [deletingBot, setDeletingBot] = useState(false);

  // Provider Auto-Failover & Circuit Health state (v0.9.0 Wave 2A)
  const [failoverEnabled, setFailoverEnabled] = useState(Boolean(bot.failoverPolicy?.enabled));
  const [failoverMaxAttempts, setFailoverMaxAttempts] = useState(
    String(bot.failoverPolicy?.maxFailoversPerTurn ?? 2),
  );
  const [failoverFailureThreshold, setFailoverFailureThreshold] = useState(
    String(bot.failoverPolicy?.failureThreshold ?? 3),
  );
  const [failoverCooldownSec, setFailoverCooldownSec] = useState(
    String(Math.round((bot.failoverPolicy?.cooldownMs ?? 60_000) / 1000)),
  );
  const [fallbackProvidersList, setFallbackProvidersList] = useState<
    EditableFallbackProviderTarget[]
  >(() => (bot.fallbackProviders ?? []).map((t) => ({ ...t })));
  const [newFallbackProvider, setNewFallbackProvider] = useState("");
  const [newFallbackModel, setNewFallbackModel] = useState("");
  const [newFallbackEffort, setNewFallbackEffort] = useState<"" | FallbackEffortLevel>("");
  const [providerHealthEntries, setProviderHealthEntries] = useState<ProviderHealthEntry[]>([]);
  const [loadingProviderHealth, setLoadingProviderHealth] = useState(false);
  const [resettingCircuitKey, setResettingCircuitKey] = useState<string | null>(null);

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
  const [botCronScope, setBotCronScope] = useState<"recurring" | "once">("recurring");

  const resetConfigFormFromBot = useCallback((targetBot: BotSummary) => {
    setName(targetBot.name);
    setDescription(targetBot.description ?? "");
    setDefaultProjectId(targetBot.defaultProjectId ?? "");
    setDefaultNodeId(targetBot.defaultNodeId);
    setDefaultProvider(targetBot.defaultProvider);
    setDefaultModel(targetBot.defaultModel);
    setCustomModelMode(false);
    setDefaultEffort(targetBot.defaultEffort);
    setPermissionPolicy(normalizePermissionCapability(targetBot.permissionPolicy));
    setAcpPermissionPolicy(targetBot.acpPermissionPolicy ?? "auto_l1");
    setSafeCleanRootsText((targetBot.approvalRules?.safeCleanRoots ?? []).join("\n"));
    setProtectedBranchesText(
      (
        targetBot.approvalRules?.protectedBranchPatterns &&
        targetBot.approvalRules.protectedBranchPatterns.length > 0
          ? targetBot.approvalRules.protectedBranchPatterns
          : [...DEFAULT_PROTECTED_BRANCH_PATTERNS]
      ).join(", "),
    );
    setSoftRuleOverrides(normalizeRuleOverridesRecord(targetBot.approvalRules?.ruleOverrides));
    setHomeDir(targetBot.homeDir);
    setEnabledSkillsList(normalizeStringList(targetBot.enabledSkills ?? []));
    setSkillPacksList(normalizeStringList(targetBot.skillPacks ?? []));
    setToolGroupsList([...(targetBot.toolGroups ?? [])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    setSkillInputDraft("");
    setPackInputDraft("");
    setMaxDelegationDepth(String(targetBot.maxDelegationDepth ?? 3));
    setTokenBudgetPerRoot(
      targetBot.tokenBudgetPerRoot !== undefined && targetBot.tokenBudgetPerRoot !== null
        ? String(targetBot.tokenBudgetPerRoot)
        : String(DEFAULT_TOKEN_BUDGET_PER_ROOT),
    );
    setFailoverEnabled(Boolean(targetBot.failoverPolicy?.enabled));
    setFailoverMaxAttempts(String(targetBot.failoverPolicy?.maxFailoversPerTurn ?? 2));
    setFailoverFailureThreshold(String(targetBot.failoverPolicy?.failureThreshold ?? 3));
    setFailoverCooldownSec(
      String(Math.round((targetBot.failoverPolicy?.cooldownMs ?? 60_000) / 1000)),
    );
    setFallbackProvidersList((targetBot.fallbackProviders ?? []).map((t) => ({ ...t })));
    setNewFallbackProvider("");
    setNewFallbackModel("");
    setNewFallbackEffort("");
  }, []);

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

  const loadProviderHealth = useCallback(async () => {
    providerHealthAbortRef.current?.abort();
    const ac = new AbortController();
    providerHealthAbortRef.current = ac;
    const seq = ++providerHealthSeqRef.current;
    const targetNodeId = defaultNodeId || bot.defaultNodeId;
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
  }, [hubUrl, defaultNodeId, bot.defaultNodeId]);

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

  // Reset compiled prompt preview & cancel in-flight preview fetches when switching Bots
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

  // Fetch available skills from knowledge tree & compiled context for Config multi-select pickers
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
          map.set(slug, {
            name: slug,
            scope: node.scope,
            description: node.description,
            path: node.path,
          });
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
        if (!cancelled) {
          setCompiledSkillsSnapshot(res.skillIndex ?? []);
        }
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

  // Auto-size 2-line description textarea cleanly when value changes
  useEffect(() => {
    const el = descTextareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(148, Math.max(54, el.scrollHeight))}px`;
  }, [description, subTab]);

  // Dirty-state detection on Config tab (PR-C-5)
  const isConfigDirty = useMemo(() => {
    const baseName = bot.name.trim();
    const baseDesc = (bot.description ?? "").trim();
    const baseProj = bot.defaultProjectId ?? "";
    const baseNode = bot.defaultNodeId;
    const baseProv = bot.defaultProvider.trim();
    const baseModel = bot.defaultModel.trim();
    const baseEffort = bot.defaultEffort;
    const basePerm = normalizePermissionCapability(bot.permissionPolicy);
    const baseAcpPerm = bot.acpPermissionPolicy ?? "auto_l1";
    const baseHome = bot.homeDir.trim();
    const baseSkills = normalizeStringList(bot.enabledSkills ?? []);
    const basePacks = normalizeStringList(bot.skillPacks ?? []);
    const baseToolGroups = [...(bot.toolGroups ?? [])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const curToolGroups = [...toolGroupsList].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const baseDepth = parseMaxDelegationDepth(bot.maxDelegationDepth ?? 3, 3);
    const baseBudget =
      bot.tokenBudgetPerRoot !== undefined && bot.tokenBudgetPerRoot !== null
        ? bot.tokenBudgetPerRoot
        : DEFAULT_TOKEN_BUDGET_PER_ROOT;

    const curDepth = parseMaxDelegationDepth(maxDelegationDepth, 3);
    const curBudgetParsed = parseTokenBudgetPerRoot(tokenBudgetPerRoot);
    const budgetChanged =
      tokenBudgetPerRoot.trim() === ""
        ? baseBudget !== DEFAULT_TOKEN_BUDGET_PER_ROOT
        : curBudgetParsed !== baseBudget;

    const baseFailoverEnabled = Boolean(bot.failoverPolicy?.enabled);
    const baseFailoverMax = bot.failoverPolicy?.maxFailoversPerTurn ?? 2;
    const baseFailoverThreshold = bot.failoverPolicy?.failureThreshold ?? 3;
    const baseFailoverCooldownSec = Math.round((bot.failoverPolicy?.cooldownMs ?? 60_000) / 1000);
    const baseFallbacksSig = JSON.stringify(
      (bot.fallbackProviders ?? []).map((t) => ({
        provider: t.provider,
        model: t.model,
        effort: t.effort ?? null,
      })),
    );
    const curFallbacksSig = JSON.stringify(
      fallbackProvidersList.map((t) => ({
        provider: t.provider,
        model: t.model,
        effort: t.effort ?? null,
      })),
    );
    const baseFailoverSigChanged =
      failoverEnabled !== baseFailoverEnabled ||
      Number(failoverMaxAttempts) !== baseFailoverMax ||
      Number(failoverFailureThreshold) !== baseFailoverThreshold ||
      Number(failoverCooldownSec) !== baseFailoverCooldownSec ||
      curFallbacksSig !== baseFallbacksSig;

    const baseSafeCleanRoots = normalizeStringList(bot.approvalRules?.safeCleanRoots ?? []);
    const curSafeCleanRoots = parseMultilineOrCsvList(safeCleanRootsText);
    const baseProtectedBranches = normalizeStringList(
      bot.approvalRules?.protectedBranchPatterns &&
        bot.approvalRules.protectedBranchPatterns.length > 0
        ? bot.approvalRules.protectedBranchPatterns
        : [...DEFAULT_PROTECTED_BRANCH_PATTERNS],
    );
    const curProtectedBranches = parseMultilineOrCsvList(protectedBranchesText);
    const baseOverridesSig = JSON.stringify(
      normalizeRuleOverridesRecord(bot.approvalRules?.ruleOverrides),
    );
    const curOverridesSig = JSON.stringify(normalizeRuleOverridesRecord(softRuleOverrides));
    const approvalRulesChanged =
      !stringListsEqual(curSafeCleanRoots, baseSafeCleanRoots) ||
      !stringListsEqual(
        curProtectedBranches.length > 0 ? curProtectedBranches : [...DEFAULT_PROTECTED_BRANCH_PATTERNS],
        baseProtectedBranches,
      ) ||
      curOverridesSig !== baseOverridesSig;

    return (
      (name.trim() || baseName) !== baseName ||
      description.trim() !== baseDesc ||
      defaultProjectId !== baseProj ||
      defaultNodeId !== baseNode ||
      defaultProvider.trim() !== baseProv ||
      defaultModel.trim() !== baseModel ||
      defaultEffort !== baseEffort ||
      permissionPolicy !== basePerm ||
      acpPermissionPolicy !== baseAcpPerm ||
      homeDir.trim() !== baseHome ||
      !stringListsEqual(enabledSkillsList, baseSkills) ||
      !stringListsEqual(skillPacksList, basePacks) ||
      !stringListsEqual(curToolGroups, baseToolGroups) ||
      curDepth !== baseDepth ||
      budgetChanged ||
      baseFailoverSigChanged ||
      approvalRulesChanged
    );
  }, [
    bot,
    name,
    description,
    defaultProjectId,
    defaultNodeId,
    defaultProvider,
    defaultModel,
    defaultEffort,
    permissionPolicy,
    acpPermissionPolicy,
    safeCleanRootsText,
    protectedBranchesText,
    softRuleOverrides,
    homeDir,
    enabledSkillsList,
    skillPacksList,
    toolGroupsList,
    maxDelegationDepth,
    tokenBudgetPerRoot,
    failoverEnabled,
    failoverMaxAttempts,
    failoverFailureThreshold,
    failoverCooldownSec,
    fallbackProvidersList,
  ]);

  configDirtyRef.current = isConfigDirty;

  // Report unified dirty state (Knowledge editor OR Config tab) to parent navigation guard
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

  // Fold rollover chains [S1 -> S2 -> ... -> Sk] into 1 logical session item & drop orphaned closed predecessors (PR-A-P0-3 / FE-P1-5)
  const foldedActiveChains = useMemo(
    () => filterActiveFoldedChains(foldRolloverChains(activeSessions)),
    [activeSessions],
  );
  const foldedAllChains = useMemo(() => foldRolloverChains(allBotSessions), [allBotSessions]);
  const fullChainIdsBySessionId = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const chain of foldedAllChains) {
      for (const id of chain.allIds) {
        map.set(id, chain.allIds);
      }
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

  // Suggested Skill Packs collected from current Bot and sibling Bots
  const knownSkillPacks = useMemo(() => {
    const packSet = new Set<string>();
    for (const p of bot.skillPacks ?? []) {
      if (p.trim()) packSet.add(p.trim());
    }
    for (const other of allBots) {
      for (const p of other.skillPacks ?? []) {
        if (p.trim()) packSet.add(p.trim());
      }
    }
    return [...packSet].sort((a, b) => a.localeCompare(b));
  }, [bot.skillPacks, allBots]);

  const filteredSkillSuggestions = useMemo(() => {
    const q = skillInputDraft.trim().toLowerCase();
    return availableSkills.filter((item) => {
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        (item.description?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [availableSkills, skillInputDraft]);

  const filteredPackSuggestions = useMemo(() => {
    const q = packInputDraft.trim().toLowerCase();
    return knownSkillPacks.filter((pack) => (!q ? true : pack.toLowerCase().includes(q)));
  }, [knownSkillPacks, packInputDraft]);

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

  const budgetPreview = useMemo(
    () => formatTokenBudgetPreview(tokenBudgetPerRoot),
    [tokenBudgetPerRoot],
  );

  // Compiled System Prompt preview fetcher (AbortController + seq-fenced)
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

  const promptLayerStats = useMemo(() => {
    if (!promptContext) return null;
    const fullText = promptContext.systemPromptSection ?? "";
    const totalBytes = promptContext.byteSize || utf8ByteLength(fullText);
    const l1Bytes = utf8ByteLength(promptContext.soulMd?.trim() ?? "");
    const l2Bytes = utf8ByteLength(promptContext.invariantsMd?.trim() ?? "");
    const l3Bytes = Math.max(0, totalBytes - l1Bytes - l2Bytes);
    const safeTotal = Math.max(1, l1Bytes + l2Bytes + l3Bytes);
    const l1Pct = Math.round((l1Bytes / safeTotal) * 100);
    const l2Pct = Math.round((l2Bytes / safeTotal) * 100);
    const l3Pct = Math.max(0, 100 - l1Pct - l2Pct);
    return {
      totalBytes,
      totalTokens: estimatePromptTokens(fullText),
      l1Bytes,
      l1Tokens: estimatePromptTokens(promptContext.soulMd?.trim() ?? ""),
      l1Pct,
      l2Bytes,
      l2Tokens: estimatePromptTokens(promptContext.invariantsMd?.trim() ?? ""),
      l2Pct,
      l3Bytes,
      l3Tokens: Math.max(
        0,
        estimatePromptTokens(fullText) -
          estimatePromptTokens(promptContext.soulMd?.trim() ?? "") -
          estimatePromptTokens(promptContext.invariantsMd?.trim() ?? ""),
      ),
      l3Pct,
      skillCount: promptContext.skillIndex?.length ?? 0,
      invariantCount: promptContext.invariants?.length ?? 0,
    };
  }, [promptContext]);

  // Guarded sub-tab switch with re-entrancy lock (PR-A-P0-2: fixes Radix Tabs triple-popup loop)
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

  async function handleTogglePinSession(
    e: React.MouseEvent,
    chain: FoldedSessionChain<SessionSummary>,
  ) {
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

  async function handleToggleArchiveSession(
    e: React.MouseEvent,
    chain: FoldedSessionChain<SessionSummary>,
  ) {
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
        if (failures.length === targetIds.length) {
          throw failures[0]!.reason;
        }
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

  async function handleDeleteSession(
    e: React.MouseEvent,
    chain: FoldedSessionChain<SessionSummary>,
  ) {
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
        // Delete tail-to-root so successor pointers clear cleanly without resurrecting prior segments
        let deletedCount = 0;
        let lastError: unknown = null;
        for (const id of [...targetIds].reverse()) {
          try {
            await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(id)}`, {
              method: "DELETE",
            });
            deletedCount += 1;
          } catch (err) {
            lastError = err;
          }
        }
        if (deletedCount === 0 && lastError) {
          throw lastError;
        }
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
    const parts = rawSkill
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0) return;
    if (parts.includes("*")) {
      setEnabledSkillsList(["*"]);
      setSkillInputDraft("");
      return;
    }
    setEnabledSkillsList((prev) =>
      normalizeStringList([...prev.filter((s) => s !== "*"), ...parts]),
    );
    setSkillInputDraft("");
  }

  function toggleEnabledSkill(skillName: string) {
    setEnabledSkillsList((prev) => {
      if (prev.includes(skillName)) {
        return prev.filter((s) => s !== skillName);
      }
      return normalizeStringList([...prev.filter((s) => s !== "*"), skillName]);
    });
  }

  function addSkillPack(rawPack: string) {
    const parts = rawPack
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0) return;
    setSkillPacksList((prev) => normalizeStringList([...prev, ...parts]));
    setPackInputDraft("");
  }

  function toggleSkillPack(packName: string) {
    setSkillPacksList((prev) =>
      prev.includes(packName) ? prev.filter((p) => p !== packName) : normalizeStringList([...prev, packName]),
    );
  }

  function toggleToolGroup(group: McpToolGroup) {
    setToolGroupsList((prev) => {
      if (prev.length === 0) {
        // Transitioning from default (auto) to explicit subset (excludes opt-in `lifecycle` unless clicked)
        const next = new Set<McpToolGroup>(DEFAULT_MCP_TOOL_GROUPS);
        if (next.has(group)) {
          if (group !== "core") next.delete(group);
        } else {
          next.add(group);
        }
        return [...next].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      }
      if (group === "core") return prev; // core is always included in explicit toolGroups
      const next = new Set<McpToolGroup>(prev);
      next.add("core");
      if (next.has(group)) {
        next.delete(group);
      } else {
        next.add(group);
      }
      return [...next].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    });
  }

  function applyToolGroupPreset(preset: keyof typeof MCP_TOOL_GROUP_PRESETS | "default") {
    if (preset === "default") {
      setToolGroupsList([]);
      return;
    }
    const groups = [...MCP_TOOL_GROUP_PRESETS[preset].groups].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    setToolGroupsList(groups);
  }

  async function handleSaveSettings(e: React.FormEvent) {
    e.preventDefault();
    if (!isConfigDirty) return;
    const trimmedBudget = tokenBudgetPerRoot.trim();
    const parsedBudget = parseTokenBudgetPerRoot(trimmedBudget);
    if (trimmedBudget !== "" && parsedBudget === undefined) {
      toast.error("根任务 Token 预算必须为非负整数（填 0 表示无上限）");
      return;
    }

    setSavingSettings(true);
    try {
      const enabledSkills = normalizeStringList(enabledSkillsList);
      const skillPacks = normalizeStringList(skillPacksList);
      const normalizedToolGroups = [...new Set(toolGroupsList)].sort((a, b) =>
        a < b ? -1 : a > b ? 1 : 0,
      );
      const parsedDepth = parseMaxDelegationDepth(maxDelegationDepth, 3);
      const parsedMaxFailovers = Math.max(0, Math.min(4, Math.trunc(Number(failoverMaxAttempts) || 0)));
      const parsedThreshold = Math.max(1, Math.min(10, Math.trunc(Number(failoverFailureThreshold) || 3)));
      const parsedCooldownMs = Math.max(
        5_000,
        Math.min(3_600_000, Math.trunc((Number(failoverCooldownSec) || 60) * 1000)),
      );
      const normalizedFallbacks: EditableFallbackProviderTarget[] = fallbackProvidersList
        .filter((f) => f.provider.trim() && f.model.trim())
        .map((f, idx) => ({
          provider: f.provider.trim(),
          model: f.model.trim(),
          ...(f.effort ? { effort: f.effort } : {}),
          priority: idx + 1,
        }));
      const nextFailoverPolicy: Partial<FailoverPolicy> = {
        enabled: failoverEnabled,
        maxFailoversPerTurn: parsedMaxFailovers,
        failureThreshold: parsedThreshold,
        cooldownMs: parsedCooldownMs,
      };
      const parsedSafeCleanRoots = parseMultilineOrCsvList(safeCleanRootsText);
      const parsedProtectedBranches = parseMultilineOrCsvList(protectedBranchesText);
      const normalizedOverrides = normalizeRuleOverridesRecord(softRuleOverrides);
      const nextApprovalRules: ApprovalRulesConfig = {
        safeCleanRoots: parsedSafeCleanRoots,
        protectedBranchPatterns:
          parsedProtectedBranches.length > 0
            ? parsedProtectedBranches
            : [...DEFAULT_PROTECTED_BRANCH_PATTERNS],
        ruleOverrides: normalizedOverrides,
      };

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
          approvalRules: nextApprovalRules,
          homeDir: homeDir.trim(),
          enabledSkills,
          skillPacks,
          toolGroups: normalizedToolGroups.length > 0 ? normalizedToolGroups : null,
          maxDelegationDepth: parsedDepth,
          ...(parsedBudget !== undefined ? { tokenBudgetPerRoot: parsedBudget } : {}),
          fallbackProviders: normalizedFallbacks.length > 0 ? normalizedFallbacks : null,
          failoverPolicy: nextFailoverPolicy,
        }),
      });
      justSavedRef.current = true;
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

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", minWidth: 0 }}>
      {/* Unified 48px .nous-topbar aligned with sidebar 48px divider (PR-C-1, PR-A-P0-6, FE-P1-3) */}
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

        {/* Non-wrapping header action buttons so `+ 新建会话` NEVER drops to a second row */}
        <div className="nous-topbar-actions">
          <button
            type="button"
            className="ui-btn ui-btn-sm"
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

      {/* Mobile-only compact meta strip for node, permission & model badges (<= 640px) */}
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
        <span
          className="ui-badge mono"
          title={`${bot.defaultProvider} / ${bot.defaultModel} · ${bot.defaultEffort}`}
        >
          {bot.defaultProvider}/{bot.defaultModel}
        </span>
      </div>

      {/* Compact Sub-header with optional Bot Description + Smooth Horizontal-Scroll Radix Tabs */}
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
        <Tabs.Root
          value={subTab}
          activationMode="manual"
          onValueChange={(v) => void handleChangeSubTab(v as BotHubSubTab)}
        >
          <div className="nous-scroll-tabs-wrap">
            <Tabs.List className="nous-scroll-tabs">
              {(
                [
                  { id: "chats", label: `对话 (${foldedActiveChains.length})`, icon: MessageSquare },
                  { id: "knowledge", label: "知识与技能 (SOUL & Skills)", icon: BookOpen },
                  { id: "cron", label: `定时任务 (${botRecurringCrons.length})`, icon: Clock },
                  {
                    id: "settings",
                    label: isConfigDirty ? "配置 (未保存)" : "配置 (Model / Node)",
                    icon: Settings,
                  },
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

      {/* Sub-tab Body — overflowY: hidden for Knowledge tab prevents double scrollbars (P0-07) */}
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
          <div style={{ maxWidth: 840, width: "100%", margin: "0 auto", display: "flex", flexDirection: "column", gap: 10 }}>
            {/* Inline Quick-Start & Session Search Bar */}
            <div className="v2-bothub-chats-bar" data-testid="bothub-chats-toolbar">
              <div className="v2-bothub-search-wrap">
                <Search
                  size={13}
                  style={{
                    position: "absolute",
                    left: 9,
                    top: "50%",
                    transform: "translateY(-50%)",
                    color: "var(--text-muted)",
                    pointerEvents: "none",
                  }}
                />
                <input
                  type="search"
                  data-testid="bothub-chats-search-input"
                  aria-label={`搜索 ${bot.name} 的会话`}
                  className="ui-input"
                  style={{ paddingLeft: 29, paddingRight: chatSearchQuery ? 26 : 10, height: 30, fontSize: 12.5 }}
                  placeholder={`搜索 ${bot.name} 的历史会话标题、摘要或分支…`}
                  value={chatSearchQuery}
                  onChange={(e) => setChatSearchQuery(e.target.value)}
                  {...chatSearchIme.compositionProps}
                />
                {chatSearchQuery && (
                  <button
                    type="button"
                    aria-label="清空会话搜索"
                    onClick={() => setChatSearchQuery("")}
                    style={{
                      position: "absolute",
                      right: 5,
                      top: "50%",
                      transform: "translateY(-50%)",
                      border: "none",
                      background: "transparent",
                      color: "var(--text-muted)",
                      cursor: "pointer",
                      display: "inline-flex",
                      padding: 2,
                    }}
                  >
                    <X size={12} />
                  </button>
                )}
              </div>

              {archivedSessions.length > 0 && (
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  onClick={() => setShowArchived((v) => !v)}
                >
                  <Archive size={12} />
                  <span>
                    {showArchived
                      ? `隐藏已归档 (${archivedSessions.length})`
                      : `已归档 (${archivedSessions.length})`}
                  </span>
                </button>
              )}

              <button
                type="button"
                data-testid="bothub-quick-start-btn"
                className="ui-btn ui-btn-primary ui-btn-xs"
                style={{ height: 30, padding: "0 11px" }}
                disabled={creatingSession}
                onClick={() => void handleStartChat()}
              >
                <Plus size={13} />
                <span>{creatingSession ? "创建中..." : "发起新对话"}</span>
              </button>
            </div>

            {visibleChains.length === 0 ? (
              <div
                style={{
                  padding: "44px 20px",
                  borderRadius: "var(--radius-md)",
                  border: "1px dashed var(--border-strong)",
                  textAlign: "center",
                  color: "var(--text-muted)",
                }}
              >
                <p style={{ margin: "0 0 12px" }}>
                  {chatSearchQuery.trim()
                    ? `未找到匹配「${chatSearchQuery.trim()}」的会话。`
                    : `还没有与 ${bot.name} 的活跃历史会话。`}
                </p>
                {chatSearchQuery.trim() ? (
                  <button
                    type="button"
                    className="ui-btn ui-btn-sm"
                    onClick={() => setChatSearchQuery("")}
                  >
                    清空搜索词
                  </button>
                ) : (
                  <button
                    type="button"
                    className="ui-btn ui-btn-primary ui-btn-sm"
                    onClick={() => void handleStartChat()}
                  >
                    <Plus size={14} /> 立即开始第一个对话
                  </button>
                )}
              </div>
            ) : (
              visibleChains.map((chain) => {
                const sess = chain.latest;
                const statusInfo = getSessionStatusMeta(sess.status);
                const titleText = getSessionDisplayTitle(sess, bot.name);
                const rawPreview =
                  sess.lastMessagePreview?.trim() ||
                  (sess.firstUserPreview?.trim() && sess.firstUserPreview.trim() !== titleText
                    ? sess.firstUserPreview.trim()
                    : "");
                const previewText = rawPreview ? stripMarkdownSummary(rawPreview, 160) : "";

                return (
                  <div
                    key={sess.id}
                    style={{
                      width: "100%",
                      border: "1px solid var(--border-hairline)",
                      borderRadius: "var(--radius-md)",
                      background: "var(--bg-surface)",
                      opacity: sess.archived ? 0.65 : 1,
                      padding: "12px 14px",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 12,
                      color: "var(--text-primary)",
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => onOpenSession(sess.id)}
                      style={{
                        border: "none",
                        background: "transparent",
                        padding: 0,
                        margin: 0,
                        minWidth: 0,
                        flex: 1,
                        cursor: "pointer",
                        textAlign: "left",
                        color: "inherit",
                        fontFamily: "inherit",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                        <span className={`status-dot ${statusInfo.dotClass}`} title={statusInfo.label} />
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
                        {statusInfo.status !== "idle" && (
                          <span className={`ui-badge ${statusInfo.badgeClass}`}>
                            {statusInfo.label}
                          </span>
                        )}
                        {chain.segmentCount > 1 && (
                          <span
                            className="ui-badge mono"
                            title={`已自动折叠 ${chain.segmentCount} 段滚新会话`}
                          >
                            <Layers size={10} />
                            <span>{chain.segmentCount} 段</span>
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
                    </button>

                    <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-xs"
                        disabled={busySessionChainIds.has(chain.rootId)}
                        onClick={(e) => void handleTogglePinSession(e, chain)}
                        title={sess.pinned ? "取消置顶" : "置顶会话"}
                        aria-label={sess.pinned ? "取消置顶" : "置顶会话"}
                      >
                        {sess.pinned ? <PinOff size={12} /> : <Pin size={12} />}
                      </button>
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-xs"
                        disabled={busySessionChainIds.has(chain.rootId)}
                        onClick={(e) => void handleToggleArchiveSession(e, chain)}
                        title={sess.archived ? "恢复归档会话" : "归档会话"}
                        aria-label={sess.archived ? "恢复归档会话" : "归档会话"}
                      >
                        {sess.archived ? <ArchiveRestore size={12} /> : <Archive size={12} />}
                      </button>
                      <button
                        type="button"
                        className="ui-btn ui-btn-danger-ghost ui-btn-xs"
                        disabled={busySessionChainIds.has(chain.rootId)}
                        onClick={(e) => void handleDeleteSession(e, chain)}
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
                className="ui-btn ui-btn-xs"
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
                onOpenPromptPreview={openPromptPreview}
                onDirtyChange={(dirty) => {
                  knowledgeDirtyRef.current = dirty;
                  setKnowledgeDirty(dirty);
                }}
              />
              </Suspense>
            </div>
          </div>
        )}

        {subTab === "cron" && (
          <div style={{ maxWidth: 840, width: "100%", margin: "0 auto", display: "flex", flexDirection: "column", gap: 14 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
              <div>
                <div style={{ fontSize: 14, fontWeight: 650 }}>
                  {botCronScope === "once"
                    ? `${bot.name} 的待触发一次性唤醒 (${botActiveWakeups.length})`
                    : `${bot.name} 的定时任务 (${botRecurringCrons.length})`}
                </div>
                <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
                  按 Cron 计划自动向 {bot.name} 发送指令，支持手动试跑与即时启停。
                </div>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <div className="nous-segmented" role="group" aria-label="Bot 定时类型筛选">
                  <button
                    type="button"
                    className="nous-segmented-item"
                    data-active={botCronScope === "recurring"}
                    onClick={() => setBotCronScope("recurring")}
                  >
                    周期定时 ({botRecurringCrons.length})
                  </button>
                  <button
                    type="button"
                    className="nous-segmented-item"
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
                    style={{
                      border: "1px solid var(--border-hairline)",
                      borderRadius: "var(--radius-md)",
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
        )}

        {subTab === "settings" && (
          <form
            onSubmit={(e) => void handleSaveSettings(e)}
            style={{ maxWidth: 840, width: "100%", margin: "0 auto", display: "flex", flexDirection: "column", gap: 16 }}
          >
            {/* Card 1: Identity & Execution Target */}
            <section
              style={{
                border: "1px solid var(--border-hairline)",
                borderRadius: "var(--radius-md)",
                padding: 16,
                background: "var(--bg-surface)",
                display: "flex",
                flexDirection: "column",
                gap: 12,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <div style={{ fontSize: 13.5, fontWeight: 650 }}>基本身份与执行节点</div>
                {isConfigDirty && <span className="ui-badge ui-badge-warn">有未保存修改</span>}
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 260px), 1fr))", gap: 12 }}>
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
                <textarea
                  ref={descTextareaRef}
                  rows={2}
                  className="ui-textarea"
                  style={{ resize: "vertical", minHeight: 54, lineHeight: 1.5 }}
                  placeholder="例如：专注后端架构审阅与只读问题排查（留空时自动提取 SOUL.md 首段）"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                />
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 260px), 1fr))", gap: 12 }}>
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
                borderRadius: "var(--radius-md)",
                padding: 16,
                background: "var(--bg-surface)",
                display: "flex",
                flexDirection: "column",
                gap: 12,
              }}
            >
              <div style={{ fontSize: 13.5, fontWeight: 650 }}>模型与推理档位</div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 210px), 1fr))", gap: 12 }}>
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
                    <option value="off">off (关闭推理)</option>
                    <option value="minimal">minimal (极简推理)</option>
                    <option value="low">low (快速响应)</option>
                    <option value="medium">medium (均衡)</option>
                    <option value="high">high (深度推理)</option>
                    <option value="xhigh">xhigh (极限推理)</option>
                    <option value="max">max (最高深度)</option>
                  </select>
                </div>
              </div>
            </section>

            {/* Card 3: Security, Permissions & Delegation Budget — 2-column grid to prevent clipping (PR-C-5) */}
            <section
              style={{
                border: "1px solid var(--border-hairline)",
                borderRadius: "var(--radius-md)",
                padding: 16,
                background: "var(--bg-surface)",
                display: "flex",
                flexDirection: "column",
                gap: 12,
              }}
            >
              <div style={{ fontSize: 13.5, fontWeight: 650 }}>权限护栏与多 Bot 委派配额</div>
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 340px), 1fr))",
                  gap: 14,
                }}
              >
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
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      marginBottom: 4,
                      flexWrap: "wrap",
                    }}
                  >
                    <label
                      htmlFor="bot-token-budget-input"
                      style={{ fontSize: 12, fontWeight: 600 }}
                    >
                      根任务有效 Token 预算 (tokenBudgetPerRoot)
                    </label>
                    <span
                      className={`ui-badge mono ${budgetPreview.isError ? "ui-badge-danger" : "ui-badge-accent"}`}
                      data-testid="token-budget-preview"
                    >
                      {budgetPreview.label}
                    </span>
                  </div>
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
                  <div className="v2-budget-presets" data-testid="token-budget-presets">
                    {(
                      [
                        { label: "10M", value: "10000000" },
                        { label: "50M", value: "50000000" },
                        { label: "100M", value: "100000000" },
                        { label: "无上限", value: "0" },
                      ] as const
                    ).map((preset) => {
                      const active = tokenBudgetPerRoot.trim() === preset.value;
                      return (
                        <button
                          key={preset.value}
                          type="button"
                          data-testid={`token-budget-preset-${preset.value}`}
                          className={`ui-btn ui-btn-xs ${active ? "ui-btn-primary" : ""}`}
                          onClick={() => setTokenBudgetPerRoot(preset.value)}
                        >
                          {preset.label}
                        </button>
                      );
                    })}
                  </div>
                  <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 4, lineHeight: 1.45 }}>
                    系统默认 <code className="mono">10,000,000</code>（缓存命中按 10% 折算）；填{" "}
                    <code className="mono">0</code> 表示无上限（unlimited）。
                  </div>
                </div>
              </div>

              {/* Collapsible Fine-Grained Approval Rules (Wave A1) */}
              <div
                data-testid="bot-approval-rules-section"
                style={{
                  marginTop: 4,
                  borderTop: "1px solid var(--border-hairline)",
                  paddingTop: 12,
                  display: "flex",
                  flexDirection: "column",
                  gap: 10,
                }}
              >
                <button
                  type="button"
                  data-testid="toggle-approval-rules-btn"
                  onClick={() => setApprovalRulesOpen((v) => !v)}
                  style={{
                    border: "none",
                    background: "transparent",
                    padding: 0,
                    cursor: "pointer",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    color: "var(--text-primary)",
                    textAlign: "left",
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 650 }}>
                    {approvalRulesOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    <span>细粒度审批规则（Approval Rules）</span>
                  </span>
                  <span className="ui-badge mono" style={{ fontSize: 11 }}>
                    {Object.keys(softRuleOverrides).length > 0 || parseMultilineOrCsvList(safeCleanRootsText).length > 0
                      ? `${Object.keys(softRuleOverrides).length} 项覆盖 · ${parseMultilineOrCsvList(safeCleanRootsText).length} 个清理根目录`
                      : "沿用默认规则"}
                  </span>
                </button>

                {approvalRulesOpen && (
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: 12,
                      padding: 12,
                      borderRadius: "var(--radius-sm)",
                      border: "1px solid var(--border-hairline)",
                      background: "var(--bg-subtle)",
                    }}
                  >
                    <div style={{ fontSize: 11.5, color: "var(--text-muted)", lineHeight: 1.5 }}>
                      仅允许为常规审批（Soft L2）规则配置自定义策略。高危必审（Hard L2，如{" "}
                      <code className="mono">sudo</code>、<code className="mono">git push --force</code>、受保护分支推送、
                      <code className="mono">git reset --hard</code>、<code className="mono">curl | sh</code>、
                      <code className="mono">nous_channel_send</code>）
                      永远不可降级。
                    </div>

                    <div
                      style={{
                        display: "grid",
                        gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 300px), 1fr))",
                        gap: 12,
                      }}
                    >
                      <div>
                        <label
                          htmlFor="bot-safe-clean-roots-input"
                          style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}
                        >
                          安全清理根目录 (safeCleanRoots)
                        </label>
                        <textarea
                          id="bot-safe-clean-roots-input"
                          className="ui-textarea mono"
                          rows={3}
                          placeholder="/workspace/.cache&#10;/data/builds"
                          value={safeCleanRootsText}
                          onChange={(e) => setSafeCleanRootsText(e.target.value)}
                          style={{ fontSize: 12 }}
                        />
                        <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 3 }}>
                          每行或逗号分隔一个绝对路径；仅放行其严格子目录的递归删除，绝不允许删除根目录本身或{" "}
                          <code className="mono">..</code>/通配符/符号链接逃逸。
                        </div>
                      </div>

                      <div>
                        <label
                          htmlFor="bot-protected-branches-input"
                          style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}
                        >
                          受保护分支模式 (protectedBranchPatterns)
                        </label>
                        <textarea
                          id="bot-protected-branches-input"
                          className="ui-textarea mono"
                          rows={3}
                          placeholder="main, master, dev, develop, release/*, online*"
                          value={protectedBranchesText}
                          onChange={(e) => setProtectedBranchesText(e.target.value)}
                          style={{ fontSize: 12 }}
                        />
                        <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 3 }}>
                          推送到匹配分支将触发高危必审 <code className="mono">git_push_dangerous</code>（Hard L2）。
                        </div>
                      </div>
                    </div>

                    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      <div style={{ fontSize: 12, fontWeight: 600 }}>常规审批规则覆盖 (Soft L2 ruleOverrides)</div>
                      {CONFIGURABLE_SOFT_L2_RULES.map((rule) => {
                        const currentVal = softRuleOverrides[rule.id] ?? "";
                        return (
                          <div
                            key={rule.id}
                            style={{
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: 10,
                              flexWrap: "wrap",
                              padding: "8px 10px",
                              borderRadius: "var(--radius-sm)",
                              border: "1px solid var(--border-hairline)",
                              background: "var(--bg-surface)",
                            }}
                          >
                            <div style={{ flex: "1 1 220px", minWidth: 0 }}>
                              <div style={{ fontSize: 12, fontWeight: 600 }}>{rule.label}</div>
                              <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 2 }}>
                                {rule.description}
                              </div>
                            </div>
                            <select
                              data-testid={`rule-override-select-${rule.id}`}
                              className="ui-select"
                              style={{ width: 175, fontSize: 12 }}
                              value={currentVal}
                              onChange={(e) => {
                                const next = e.target.value as "" | ApprovalRuleOverrideMode;
                                setSoftRuleOverrides((prev) => {
                                  const copy = { ...prev };
                                  if (!next) {
                                    delete copy[rule.id];
                                  } else {
                                    copy[rule.id] = next;
                                  }
                                  return copy;
                                });
                              }}
                            >
                              <option value="">沿用默认</option>
                              <option value="allow_l1">免审放行 L1</option>
                              <option value="ask_tree">按任务树审批</option>
                              <option value="ask_session">按会话审批</option>
                              <option value="ask_once">每次审批</option>
                              <option value="hard_l2">升级为高危必审</option>
                            </select>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            </section>

            {/* Card 4: Visual Multi-Select Capsule Pickers for Skills & Skill Packs (PR-C-5) */}
            <section
              style={{
                border: "1px solid var(--border-hairline)",
                borderRadius: "var(--radius-md)",
                padding: 16,
                background: "var(--bg-surface)",
                display: "flex",
                flexDirection: "column",
                gap: 14,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                <div style={{ fontSize: 13.5, fontWeight: 650 }}>技能白名单与 Skill Packs</div>
                <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                  留空或选择 <code className="mono">*</code> 时自动启用全部可见技能
                </span>
              </div>

              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 340px), 1fr))",
                  gap: 14,
                }}
              >
                {/* Enabled Skills Capsule Picker */}
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                    <label style={{ fontSize: 12, fontWeight: 600 }}>启用技能 (enabledSkills)</label>
                    <div style={{ display: "inline-flex", gap: 4 }}>
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-xs"
                        style={{ height: 20, fontSize: 11 }}
                        onClick={() => setEnabledSkillsList(["*"])}
                      >
                        全部 (*)
                      </button>
                      {enabledSkillsList.length > 0 && (
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          style={{ height: 20, fontSize: 11 }}
                          onClick={() => setEnabledSkillsList([])}
                        >
                          清空
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Selected Capsules */}
                  <div
                    style={{
                      minHeight: 38,
                      padding: "6px 8px",
                      borderRadius: "var(--radius-sm)",
                      border: "1px solid var(--border-hairline)",
                      background: "var(--bg-subtle)",
                      display: "flex",
                      flexWrap: "wrap",
                      alignItems: "center",
                      gap: 6,
                    }}
                  >
                    {enabledSkillsList.length === 0 ? (
                      <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                        {skillPacksList.length > 0
                          ? "当前仅按右侧 Skill Packs 过滤技能"
                          : "全部可用技能生效（默认）"}
                      </span>
                    ) : (
                      enabledSkillsList.map((skill) => {
                        const info = availableSkills.find((s) => s.name === skill);
                        return (
                          <span
                            key={skill}
                            className="ui-badge ui-badge-accent mono"
                            title={info?.description || skill}
                            style={{ padding: "2px 6px 2px 8px", gap: 4 }}
                          >
                            <span>{skill === "*" ? "* (全部技能)" : skill}</span>
                            <button
                              type="button"
                              aria-label={`移除技能 ${skill}`}
                              onClick={() =>
                                setEnabledSkillsList((prev) => prev.filter((item) => item !== skill))
                              }
                              style={{
                                border: "none",
                                background: "transparent",
                                color: "inherit",
                                cursor: "pointer",
                                padding: 0,
                                display: "inline-flex",
                              }}
                            >
                              <X size={11} />
                            </button>
                          </span>
                        );
                      })
                    )}
                  </div>

                  {/* Search & Custom Fallback Input + Dropdown */}
                  <div style={{ position: "relative" }}>
                    <div style={{ display: "flex", gap: 6 }}>
                      <input
                        className="ui-input mono"
                        style={{ flex: 1, fontSize: 12 }}
                        placeholder="搜索可选技能或输入自定义名称后回车..."
                        value={skillInputDraft}
                        onFocus={() => setSkillDropdownOpen(true)}
                        onBlur={() => window.setTimeout(() => setSkillDropdownOpen(false), 160)}
                        onChange={(e) => {
                          setSkillInputDraft(e.target.value);
                          setSkillDropdownOpen(true);
                        }}
                        {...skillIme.compositionProps}
                        onKeyDown={(e) => {
                          if (skillIme.isImeEnterOrComposing(e)) return;
                          if (e.key === "Enter") {
                            e.preventDefault();
                            addEnabledSkill(skillInputDraft);
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="ui-btn ui-btn-xs"
                        style={{ height: 32, padding: "0 10px" }}
                        disabled={!skillInputDraft.trim()}
                        onClick={() => addEnabledSkill(skillInputDraft)}
                      >
                        <Plus size={12} />
                        <span>添加</span>
                      </button>
                    </div>

                    {skillDropdownOpen && filteredSkillSuggestions.length > 0 && (
                      <div
                        className="radix-menu"
                        style={{
                          position: "absolute",
                          top: "calc(100% + 4px)",
                          left: 0,
                          right: 0,
                          maxHeight: 210,
                          overflowY: "auto",
                        }}
                      >
                        {filteredSkillSuggestions.map((item) => {
                          const selected = enabledSkillsList.includes(item.name);
                          return (
                            <button
                              key={item.name}
                              type="button"
                              className="radix-menu-item"
                              style={{
                                width: "100%",
                                border: "none",
                                background: selected ? "var(--bg-active)" : "transparent",
                                textAlign: "left",
                              }}
                              onMouseDown={(e) => {
                                e.preventDefault();
                                toggleEnabledSkill(item.name);
                              }}
                            >
                              <div style={{ minWidth: 0, flex: 1 }}>
                                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                                  <span className="mono" style={{ fontWeight: 600, fontSize: 12 }}>
                                    {item.name}
                                  </span>
                                  <span className="ui-badge" style={{ fontSize: 10 }}>
                                    {SKILL_SCOPE_LABELS[item.scope]}
                                  </span>
                                </div>
                                {item.description && (
                                  <div
                                    style={{
                                      fontSize: 11,
                                      color: "var(--text-muted)",
                                      overflow: "hidden",
                                      textOverflow: "ellipsis",
                                      whiteSpace: "nowrap",
                                      marginTop: 2,
                                    }}
                                  >
                                    {item.description}
                                  </div>
                                )}
                              </div>
                              {selected && <Check size={13} color="var(--accent-primary)" style={{ flexShrink: 0 }} />}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>

                {/* Skill Packs Capsule Picker with Hover Preview */}
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                    <label style={{ fontSize: 12, fontWeight: 600 }}>Skill Packs (skillPacks)</label>
                    {skillPacksList.length > 0 && (
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-xs"
                        style={{ height: 20, fontSize: 11 }}
                        onClick={() => setSkillPacksList([])}
                      >
                        清空
                      </button>
                    )}
                  </div>

                  {/* Selected Pack Capsules */}
                  <div
                    style={{
                      minHeight: 38,
                      padding: "6px 8px",
                      borderRadius: "var(--radius-sm)",
                      border: "1px solid var(--border-hairline)",
                      background: "var(--bg-subtle)",
                      display: "flex",
                      flexWrap: "wrap",
                      alignItems: "center",
                      gap: 6,
                    }}
                  >
                    {skillPacksList.length === 0 ? (
                      <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                        未绑定 Skill Pack（可按角色复用 <code className="mono">packs/*.json</code>）
                      </span>
                    ) : (
                      skillPacksList.map((pack) => (
                        <span
                          key={pack}
                          className="ui-badge ui-badge-ok mono"
                          onMouseEnter={() => setHoveredPack(pack)}
                          onMouseLeave={() => setHoveredPack((cur) => (cur === pack ? null : cur))}
                          title={`Skill Pack: packs/${pack}.json`}
                          style={{ padding: "2px 6px 2px 8px", gap: 4, cursor: "default" }}
                        >
                          <Package size={10} />
                          <span>{pack}</span>
                          <button
                            type="button"
                            aria-label={`移除 Skill Pack ${pack}`}
                            onClick={() =>
                              setSkillPacksList((prev) => prev.filter((item) => item !== pack))
                            }
                            style={{
                              border: "none",
                              background: "transparent",
                              color: "inherit",
                              cursor: "pointer",
                              padding: 0,
                              display: "inline-flex",
                            }}
                          >
                            <X size={11} />
                          </button>
                        </span>
                      ))
                    )}
                  </div>

                  {/* Hover / Active Pack Preview Card */}
                  {hoveredPack && (
                    <div
                      style={{
                        padding: "7px 10px",
                        borderRadius: "var(--radius-sm)",
                        background: "var(--bg-subtle)",
                        border: "1px solid var(--border-hairline)",
                        fontSize: 11.5,
                        color: "var(--text-secondary)",
                        display: "flex",
                        flexDirection: "column",
                        gap: 4,
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
                        <Package size={12} color="var(--accent-teal)" />
                        <span className="mono">packs/{hoveredPack}.json</span>
                      </div>
                      {compiledSkillsSnapshot.length > 0 && (bot.skillPacks ?? []).includes(hoveredPack) ? (
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                          <span style={{ color: "var(--text-muted)" }}>当前已编译技能：</span>
                          {compiledSkillsSnapshot.slice(0, 8).map((s) => (
                            <span key={s.name} className="ui-badge mono" style={{ fontSize: 10 }}>
                              {s.name}
                            </span>
                          ))}
                          {compiledSkillsSnapshot.length > 8 && (
                            <span style={{ color: "var(--text-muted)" }}>
                              +{compiledSkillsSnapshot.length - 8} 项
                            </span>
                          )}
                        </div>
                      ) : (
                        <div style={{ color: "var(--text-muted)" }}>
                          保存配置后将自动解析该 Pack 内的技能清单并注入编译后 System Prompt。
                        </div>
                      )}
                    </div>
                  )}

                  {/* Pack Input + Dropdown Suggestions + Custom Entry Fallback */}
                  <div style={{ position: "relative" }}>
                    <div style={{ display: "flex", gap: 6 }}>
                      <input
                        className="ui-input mono"
                        style={{ flex: 1, fontSize: 12 }}
                        placeholder="选择已有 Pack 或输入自定义 Pack 名称后回车..."
                        value={packInputDraft}
                        onFocus={() => setPackDropdownOpen(true)}
                        onBlur={() => window.setTimeout(() => setPackDropdownOpen(false), 160)}
                        onChange={(e) => {
                          setPackInputDraft(e.target.value);
                          setPackDropdownOpen(true);
                        }}
                        {...packIme.compositionProps}
                        onKeyDown={(e) => {
                          if (packIme.isImeEnterOrComposing(e)) return;
                          if (e.key === "Enter") {
                            e.preventDefault();
                            addSkillPack(packInputDraft);
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="ui-btn ui-btn-xs"
                        style={{ height: 32, padding: "0 10px" }}
                        disabled={!packInputDraft.trim()}
                        onClick={() => addSkillPack(packInputDraft)}
                      >
                        <Plus size={12} />
                        <span>添加</span>
                      </button>
                    </div>

                    {packDropdownOpen && filteredPackSuggestions.length > 0 && (
                      <div
                        className="radix-menu"
                        style={{
                          position: "absolute",
                          top: "calc(100% + 4px)",
                          left: 0,
                          right: 0,
                          maxHeight: 180,
                          overflowY: "auto",
                        }}
                      >
                        {filteredPackSuggestions.map((pack) => {
                          const selected = skillPacksList.includes(pack);
                          return (
                            <button
                              key={pack}
                              type="button"
                              className="radix-menu-item"
                              style={{
                                width: "100%",
                                border: "none",
                                background: selected ? "var(--bg-active)" : "transparent",
                                textAlign: "left",
                              }}
                              onMouseEnter={() => setHoveredPack(pack)}
                              onMouseLeave={() => setHoveredPack((cur) => (cur === pack ? null : cur))}
                              onMouseDown={(e) => {
                                e.preventDefault();
                                toggleSkillPack(pack);
                              }}
                            >
                              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                                <Package size={12} color="var(--accent-teal)" />
                                <span className="mono" style={{ fontWeight: 600, fontSize: 12 }}>
                                  {pack}
                                </span>
                              </span>
                              {selected && <Check size={13} color="var(--accent-primary)" />}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </section>

            {/* Card 5: Cache-Safe MCP Tool Groups Pruning (v0.8.0 Wave 1) */}
            <section
              data-testid="bot-tool-groups-section"
              style={{
                border: "1px solid var(--border-hairline)",
                borderRadius: "var(--radius-md)",
                padding: 16,
                background: "var(--bg-surface)",
                display: "flex",
                flexDirection: "column",
                gap: 12,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                <div>
                  <div style={{ fontSize: 13.5, fontWeight: 650 }}>MCP 工具分组裁剪 (toolGroups)</div>
                  <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 2 }}>
                    在会话创建时冻结工具清单并按 ASCII 排序以保护 LLM KV Prefix Cache 命中率；修改仅对新会话生效。
                  </div>
                </div>
                <span className="ui-badge mono">
                  {toolGroupsList.length === 0 ? "默认 (自动检测)" : `已选 ${toolGroupsList.length} 组`}
                </span>
              </div>

              {/* Preset buttons */}
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                <button
                  type="button"
                  className={`ui-btn ui-btn-xs ${toolGroupsList.length === 0 ? "ui-btn-primary" : ""}`}
                  onClick={() => applyToolGroupPreset("default")}
                >
                  默认 (自动)
                </button>
                {(Object.keys(MCP_TOOL_GROUP_PRESETS) as Array<keyof typeof MCP_TOOL_GROUP_PRESETS>).map(
                  (presetKey) => {
                    const preset = MCP_TOOL_GROUP_PRESETS[presetKey];
                    const sortedPreset = [...preset.groups].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
                    const isActive =
                      toolGroupsList.length > 0 && stringListsEqual(toolGroupsList, sortedPreset);
                    return (
                      <button
                        key={presetKey}
                        type="button"
                        className={`ui-btn ui-btn-xs ${isActive ? "ui-btn-primary" : ""}`}
                        onClick={() => applyToolGroupPreset(presetKey)}
                      >
                        {preset.label}
                      </button>
                    );
                  },
                )}
              </div>

              {/* Toggleable group chips */}
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))",
                  gap: 8,
                }}
              >
                {MCP_TOOL_GROUPS.map((grp) => {
                  const meta = MCP_TOOL_GROUP_META[grp];
                  const isDefaultAuto = toolGroupsList.length === 0;
                  const enabled = isDefaultAuto
                    ? DEFAULT_MCP_TOOL_GROUPS.includes(grp)
                    : toolGroupsList.includes(grp);
                  const lockedCore = !isDefaultAuto && grp === "core";
                  return (
                    <button
                      key={grp}
                      type="button"
                      data-testid={`tool-group-chip-${grp}`}
                      disabled={lockedCore}
                      onClick={() => toggleToolGroup(grp)}
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        alignItems: "flex-start",
                        gap: 3,
                        padding: "8px 10px",
                        borderRadius: "var(--radius-sm)",
                        border: `1px solid ${enabled ? "var(--accent-primary)" : "var(--border-hairline)"}`,
                        background: enabled ? "var(--accent-soft)" : "var(--bg-subtle)",
                        color: "var(--text-primary)",
                        textAlign: "left",
                        cursor: lockedCore ? "default" : "pointer",
                        opacity: enabled ? 1 : 0.65,
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%", gap: 6 }}>
                        <span className="mono" style={{ fontSize: 12, fontWeight: 650 }}>
                          {grp}
                        </span>
                        {enabled && <Check size={12} color="var(--accent-primary)" />}
                      </div>
                      <span style={{ fontSize: 11, color: "var(--text-muted)", lineHeight: 1.35 }}>
                        {meta.description}
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>

            {/* Card 5.5: External MCP Server Manager & Safe Probe */}
            <BotMcpServersCard key={bot.id} hubUrl={hubUrl} bot={bot} onRefresh={onRefresh} />

            {/* Card 6: Provider Auto-Failover & Live Circuit Health (v0.9.0 Wave 2A) */}
            <section
              data-testid="bot-failover-section"
              style={{
                border: "1px solid var(--border-hairline)",
                borderRadius: "var(--radius-md)",
                padding: 16,
                background: "var(--bg-surface)",
                display: "flex",
                flexDirection: "column",
                gap: 12,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                <div>
                  <div style={{ fontSize: 13.5, fontWeight: 650, display: "flex", alignItems: "center", gap: 6 }}>
                    <ShieldAlert size={14} color="var(--accent-primary)" />
                    <span>Provider 自动容灾与熔断健康 (Auto-Failover)</span>
                  </div>
                  <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 2 }}>
                    Zero-Mutation 安全闸门：仅当本轮 mutatingToolCalls === 0 时自动同轮重试；若已执行写/变更操作则切换至备用 Provider 供下轮接续（绝不重复执行副作用）。
                  </div>
                </div>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    data-testid="failover-enabled-toggle"
                    checked={failoverEnabled}
                    onChange={(e) => setFailoverEnabled(e.target.checked)}
                  />
                  <span>{failoverEnabled ? "已启用容灾" : "已关闭"}</span>
                </label>
              </div>

              {/* Failover policy numeric parameters */}
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 10 }}>
                <div>
                  <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                    单轮最大重试次数 (0-4)
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={4}
                    className="ui-input mono"
                    value={failoverMaxAttempts}
                    onChange={(e) => setFailoverMaxAttempts(e.target.value)}
                  />
                </div>
                <div>
                  <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                    熔断失败阈值 (1-10)
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={10}
                    className="ui-input mono"
                    value={failoverFailureThreshold}
                    onChange={(e) => setFailoverFailureThreshold(e.target.value)}
                  />
                </div>
                <div>
                  <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                    熔断冷却时间 (秒, 5-3600)
                  </label>
                  <input
                    type="number"
                    min={5}
                    max={3600}
                    className="ui-input mono"
                    value={failoverCooldownSec}
                    onChange={(e) => setFailoverCooldownSec(e.target.value)}
                  />
                </div>
              </div>

              {/* Ordered Fallback Providers list */}
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <div style={{ fontSize: 12, fontWeight: 600 }}>有序备用 Provider 链 (fallbackProviders)</div>
                {fallbackProvidersList.length === 0 ? (
                  <div
                    style={{
                      padding: "8px 10px",
                      borderRadius: "var(--radius-sm)",
                      border: "1px dashed var(--border-hairline)",
                      fontSize: 12,
                      color: "var(--text-muted)",
                    }}
                  >
                    尚未配置备用 Provider（遇 429 / 配额耗尽 / 5xx 时可按序切换）
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    {fallbackProvidersList.map((entry, idx) => (
                      <div
                        key={`${entry.provider}:${entry.model}:${idx}`}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          padding: "6px 10px",
                          borderRadius: "var(--radius-sm)",
                          border: "1px solid var(--border-hairline)",
                          background: "var(--bg-subtle)",
                          fontSize: 12,
                        }}
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0, flexWrap: "wrap" }}>
                          <span className="ui-badge mono">#{idx + 1}</span>
                          <span className="mono" style={{ fontWeight: 600 }}>{entry.provider}</span>
                          <span style={{ color: "var(--text-muted)" }}>/</span>
                          <span className="mono">{entry.model}</span>
                          {entry.effort && <span className="ui-badge mono">{entry.effort}</span>}
                        </span>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                          <button
                            type="button"
                            className="ui-btn ui-btn-ghost ui-btn-xs"
                            disabled={idx === 0}
                            title="上移优先级"
                            aria-label="上移优先级"
                            onClick={() =>
                              setFallbackProvidersList((prev) => {
                                if (idx === 0) return prev;
                                const next = [...prev];
                                const cur = next[idx]!;
                                next[idx] = next[idx - 1]!;
                                next[idx - 1] = cur;
                                return next;
                              })
                            }
                          >
                            <ArrowUp size={12} />
                          </button>
                          <button
                            type="button"
                            className="ui-btn ui-btn-ghost ui-btn-xs"
                            disabled={idx === fallbackProvidersList.length - 1}
                            title="下移优先级"
                            aria-label="下移优先级"
                            onClick={() =>
                              setFallbackProvidersList((prev) => {
                                if (idx >= prev.length - 1) return prev;
                                const next = [...prev];
                                const cur = next[idx]!;
                                next[idx] = next[idx + 1]!;
                                next[idx + 1] = cur;
                                return next;
                              })
                            }
                          >
                            <ArrowDown size={12} />
                          </button>
                          <button
                            type="button"
                            className="ui-btn ui-btn-ghost ui-btn-xs"
                            title="移除备用 Provider"
                            aria-label="移除备用 Provider"
                            onClick={() =>
                              setFallbackProvidersList((prev) => prev.filter((_, i) => i !== idx))
                            }
                          >
                            <X size={12} />
                          </button>
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                {/* Add new fallback provider row */}
                <div className="nous-form-grid-fallback">
                  <select
                    className="ui-select mono"
                    value={newFallbackProvider}
                    onChange={(e) => {
                      const prov = e.target.value;
                      setNewFallbackProvider(prov);
                      const cat = providerCatalog.find((p) => p.id === prov);
                      if (cat?.defaultModel && !newFallbackModel) {
                        setNewFallbackModel(cat.defaultModel);
                      }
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
                    value={newFallbackModel}
                    onChange={(e) => setNewFallbackModel(e.target.value)}
                  />
                  <select
                    className="ui-select mono"
                    value={newFallbackEffort}
                    onChange={(e) =>
                      setNewFallbackEffort(
                        e.target.value as
                          | ""
                          | "off"
                          | "minimal"
                          | "low"
                          | "medium"
                          | "high"
                          | "xhigh"
                          | "max",
                      )
                    }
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
                    className="ui-btn ui-btn-xs"
                    style={{ height: 32, padding: "0 10px" }}
                    disabled={!newFallbackProvider.trim() || !newFallbackModel.trim()}
                    onClick={() => {
                      const prov = newFallbackProvider.trim();
                      const mod = newFallbackModel.trim();
                      if (!prov || !mod) return;
                      if (
                        fallbackProvidersList.some(
                          (item) => item.provider === prov && item.model === mod,
                        )
                      ) {
                        toast.warning("该备用 Provider/Model 已存在");
                        return;
                      }
                      setFallbackProvidersList((prev) => [
                        ...prev,
                        {
                          provider: prov,
                          model: mod,
                          ...(newFallbackEffort ? { effort: newFallbackEffort } : {}),
                        },
                      ]);
                      setNewFallbackProvider("");
                      setNewFallbackModel("");
                      setNewFallbackEffort("");
                    }}
                  >
                    <Plus size={12} />
                    <span>添加</span>
                  </button>
                </div>
              </div>

              {/* Live Circuit Breaker Health Pills */}
              <div
                style={{
                  borderTop: "1px solid var(--border-hairline)",
                  paddingTop: 10,
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <span style={{ fontSize: 12, fontWeight: 600 }}>实时熔断器状态 (Circuit Health)</span>
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    disabled={loadingProviderHealth}
                    onClick={() => void loadProviderHealth()}
                  >
                    <RefreshCw size={11} className={loadingProviderHealth ? "animate-spin" : ""} />
                    <span>刷新</span>
                  </button>
                </div>
                {providerHealthEntries.length === 0 ? (
                  <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                    当前节点暂无熔断或失败记录，所有 Provider 处于健康状态 (closed)。
                  </div>
                ) : (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                    {providerHealthEntries.map((entry) => {
                      const key = `${entry.nodeId}:${entry.provider}:${entry.model}`;
                      const badgeClass =
                        entry.state === "open"
                          ? "ui-badge-danger"
                          : entry.state === "half_open"
                            ? "ui-badge-warn"
                            : "ui-badge-ok";
                      return (
                        <div
                          key={key}
                          data-testid={`circuit-pill-${entry.provider}`}
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 6,
                            padding: "4px 8px",
                            borderRadius: 999,
                            border: "1px solid var(--border-hairline)",
                            background: "var(--bg-subtle)",
                            fontSize: 11.5,
                          }}
                        >
                          <span className="mono" style={{ fontWeight: 600 }}>
                            {entry.provider}/{entry.model}
                          </span>
                          <span className={`ui-badge ${badgeClass} mono`}>{entry.state}</span>
                          {entry.lastErrorClass && entry.state !== "closed" && (
                            <span style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                              {entry.lastErrorClass} ({entry.consecutiveFailures}/{entry.failureThreshold})
                            </span>
                          )}
                          {entry.state !== "closed" && (
                            <button
                              type="button"
                              className="ui-btn ui-btn-ghost ui-btn-xs"
                              style={{ height: 20, padding: "0 6px", fontSize: 10.5 }}
                              disabled={resettingCircuitKey === key}
                              onClick={async () => {
                                setResettingCircuitKey(key);
                                try {
                                  await resetProviderCircuit(hubUrl, {
                                    nodeId: entry.nodeId,
                                    provider: entry.provider,
                                    model: entry.model,
                                  });
                                  toast.success(`已重置 ${entry.provider}/${entry.model} 熔断器`);
                                  await loadProviderHealth();
                                } catch (err) {
                                  toast.error(err instanceof Error ? err.message : "重置熔断器失败");
                                } finally {
                                  setResettingCircuitKey(null);
                                }
                              }}
                            >
                              <RotateCcw size={10} />
                              <span>重置</span>
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </section>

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
                    className="ui-btn ui-btn-ghost ui-btn-sm"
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

      {/* Compiled Full System Prompt Preview Drawer/Modal (PR-C-5: strictly L1 + L2 + L3) */}
      <Dialog.Root open={promptPreviewOpen} onOpenChange={setPromptPreviewOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="radix-overlay" />
          <Dialog.Content
            className="radix-content"
            style={{
              width: "min(860px, calc(100vw - 24px))",
              maxHeight: "calc(100vh - 48px)",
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
                  <span>编译后完整 System Prompt 预览 · {bot.name}</span>
                </Dialog.Title>
                <Dialog.Description style={{ margin: "3px 0 0", fontSize: 12, color: "var(--text-muted)" }}>
                  实时调用 <code className="mono">GET /api/v1/knowledge/context</code> 呈现 L1 SOUL + L2 INVARIANTS + L3 Skill 索引拼装结果。
                </Dialog.Description>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                <button
                  type="button"
                  className="ui-btn ui-btn-xs"
                  disabled={promptPreviewLoading}
                  onClick={() => void loadCompiledPromptContext()}
                >
                  <RefreshCw size={12} className={promptPreviewLoading ? "animate-spin" : ""} />
                  <span>刷新</span>
                </button>
                <button
                  type="button"
                  className="ui-btn ui-btn-xs"
                  disabled={!promptContext?.systemPromptSection}
                  onClick={() => void handleCopyPrompt()}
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

            {promptPreviewError && (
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
                <span>{promptPreviewError}</span>
              </div>
            )}

            {promptPreviewLoading && !promptContext ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 10, padding: "12px 0" }}>
                <div className="nous-skeleton" style={{ height: 52, width: "100%" }} />
                <div className="nous-skeleton" style={{ height: 220, width: "100%" }} />
              </div>
            ) : promptContext && promptLayerStats ? (
              <>
                {/* Budget, Estimated Tokens & Per-Layer Breakdown */}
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
                        总计 {formatByteSize(promptLayerStats.totalBytes)}
                      </span>
                      <span className="ui-badge mono">
                        <Sparkles size={10} /> 估算 ≈ {promptLayerStats.totalTokens.toLocaleString("en-US")} tokens
                      </span>
                      <span className="ui-badge mono">
                        已启用技能 {promptLayerStats.skillCount} 项
                      </span>
                      {promptContext.truncated && (
                        <span className="ui-badge ui-badge-warn">已触发预算截断</span>
                      )}
                    </div>

                    <div className="nous-segmented" role="tablist" aria-label="Prompt 预览模式">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={promptPreviewView === "full"}
                        className="nous-segmented-item"
                        data-active={promptPreviewView === "full"}
                        onClick={() => setPromptPreviewView("full")}
                      >
                        完整拼装原文
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={promptPreviewView === "layers"}
                        className="nous-segmented-item"
                        data-active={promptPreviewView === "layers"}
                        onClick={() => setPromptPreviewView("layers")}
                      >
                        分层拆解 (L1/L2/L3)
                      </button>
                    </div>
                  </div>

                  {/* Visual stacked proportion bar */}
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
                      style={{ width: `${promptLayerStats.l1Pct}%`, background: "var(--accent-primary)" }}
                      title={`L1 SOUL: ${promptLayerStats.l1Pct}%`}
                    />
                    <div
                      style={{ width: `${promptLayerStats.l2Pct}%`, background: "var(--status-warn)" }}
                      title={`L2 INVARIANTS: ${promptLayerStats.l2Pct}%`}
                    />
                    <div
                      style={{ width: `${promptLayerStats.l3Pct}%`, background: "var(--accent-teal)" }}
                      title={`L3 Skills: ${promptLayerStats.l3Pct}%`}
                    />
                  </div>

                  {/* Per-layer stats cards */}
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 8 }}>
                    {[
                      {
                        label: "L1 · SOUL.md",
                        color: "var(--accent-primary)",
                        bytes: promptLayerStats.l1Bytes,
                        tokens: promptLayerStats.l1Tokens,
                        pct: promptLayerStats.l1Pct,
                        meta: "角色定位与工作方法论",
                      },
                      {
                        label: "L2 · INVARIANTS.md",
                        color: "var(--status-warn)",
                        bytes: promptLayerStats.l2Bytes,
                        tokens: promptLayerStats.l2Tokens,
                        pct: promptLayerStats.l2Pct,
                        meta: `合并全局 + Bot 硬约束 (${promptLayerStats.invariantCount} 条)`,
                      },
                      {
                        label: "L3 · Skill 索引",
                        color: "var(--accent-teal)",
                        bytes: promptLayerStats.l3Bytes,
                        tokens: promptLayerStats.l3Tokens,
                        pct: promptLayerStats.l3Pct,
                        meta: `${promptLayerStats.skillCount} 项按需加载技能摘要`,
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

                  {promptContext.warnings && promptContext.warnings.length > 0 && (
                    <div
                      style={{
                        padding: "7px 10px",
                        borderRadius: "var(--radius-sm)",
                        background: "var(--status-warn-bg)",
                        color: "var(--status-warn)",
                        fontSize: 12,
                      }}
                    >
                      {promptContext.warnings.join(" · ")}
                    </div>
                  )}
                </div>

                {/* Scrollable Prompt Body */}
                <div style={{ flex: 1, minHeight: 0, overflowY: "auto" }}>
                  {promptPreviewView === "full" ? (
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
                      {promptContext.systemPromptSection || "（空）"}
                    </pre>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                      <div style={{ border: "1px solid var(--border-hairline)", borderRadius: "var(--radius-md)", overflow: "hidden" }}>
                        <div style={{ padding: "7px 12px", background: "var(--bg-subtle)", fontSize: 12, fontWeight: 600 }}>
                          L1 · SOUL.md ({formatByteSize(promptLayerStats.l1Bytes)})
                        </div>
                        <pre className="mono" style={{ margin: 0, padding: 12, fontSize: 12, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                          {promptContext.soulMd?.trim() || "（未配置 SOUL.md）"}
                        </pre>
                      </div>

                      <div style={{ border: "1px solid var(--border-hairline)", borderRadius: "var(--radius-md)", overflow: "hidden" }}>
                        <div style={{ padding: "7px 12px", background: "var(--bg-subtle)", fontSize: 12, fontWeight: 600 }}>
                          L2 · INVARIANTS.md ({formatByteSize(promptLayerStats.l2Bytes)})
                        </div>
                        <pre className="mono" style={{ margin: 0, padding: 12, fontSize: 12, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                          {promptContext.invariantsMd?.trim() || "（暂无硬约束）"}
                        </pre>
                      </div>

                      <div style={{ border: "1px solid var(--border-hairline)", borderRadius: "var(--radius-md)", overflow: "hidden" }}>
                        <div style={{ padding: "7px 12px", background: "var(--bg-subtle)", fontSize: 12, fontWeight: 600 }}>
                          L3 · Skill 索引 ({promptContext.skillIndex.length} 项)
                        </div>
                        <div style={{ padding: 12, display: "flex", flexDirection: "column", gap: 6 }}>
                          {promptContext.skillIndex.length === 0 ? (
                            <div style={{ fontSize: 12, color: "var(--text-muted)" }}>当前未启用任何技能</div>
                          ) : (
                            promptContext.skillIndex.map((s) => (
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
