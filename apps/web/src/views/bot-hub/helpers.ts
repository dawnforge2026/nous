import {
  DEFAULT_PROTECTED_BRANCH_PATTERNS,
  formatCompactNumber,
  normalizePermissionCapability,
  utf8ByteLength,
  type ApprovalRuleOverrideMode,
  type ApprovalRulesConfig,
  type BotSummary,
  type CronJobRecord,
  type FailoverPolicy,
  type FallbackProviderTarget,
  type McpToolGroup,
  type NodeSummary,
  type PermissionCapability,
  type ProjectSummary,
  type SessionSummary,
} from "../../lib/api.js";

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
export function estimatePromptTokens(text: string): number {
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

export interface CompiledKnowledgeContextResponse {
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

export interface SkillCatalogItem {
  name: string;
  scope: "bot" | "global" | "external";
  description?: string;
  path: string;
}

export function extractSkillSlugFromPath(path: string): string | null {
  const m =
    /^external\/([^/]+)\/SKILL\.md$/i.exec(path) ??
    /^global\/skills\/([^/]+)\/SKILL\.md$/i.exec(path) ??
    /^bots\/[^/]+\/skills\/([^/]+)\/SKILL\.md$/i.exec(path);
  return m?.[1] ?? null;
}

export function normalizeStringList(items: readonly string[]): string[] {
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

export function stringListsEqual(a: readonly string[], b: readonly string[]): boolean {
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

export function sourceBadgeLabel(source?: string | null): string {
  if (!source) return "对话";
  const lower = source.toLowerCase();
  if (lower === "desktop") return "桌面";
  if (lower === "web") return "Web";
  if (lower === "cron") return "定时";
  if (lower === "delegation") return "委派";
  if (lower === "cli") return "CLI";
  return source;
}

export const PERMISSION_HELP: Record<PermissionCapability, string> = {
  L0: "只读模式：仅允许读取与检索，硬拒绝一切写文件、命令执行及外部写操作（优先级高于本地免审策略）。",
  L1: "可读写模式：允许本地读写开发、建工作树与多 Bot 委派；遇到关键高危命令或外部写操作一律强制弹主人审批。",
};

export const SKILL_SCOPE_LABELS: Record<SkillCatalogItem["scope"], string> = {
  bot: "Bot 专属",
  global: "全局",
  external: "外部",
};

export const CONFIGURABLE_SOFT_L2_RULES: ReadonlyArray<{
  id: string;
  label: string;
  techTag: string;
  description: string;
}> = [
  {
    id: "git_push_feature",
    label: "特性分支代码推送",
    techTag: "git_push_feature",
    description: "非强推且目标分支不在受保护清单内的常规 git push（如 feat/*、fix/*）",
  },
  {
    id: "rm_recursive_force",
    label: "递归强制删除目录",
    techTag: "rm_recursive_force",
    description: "安全清理目录之外的 rm -rf 递归删除操作",
  },
  {
    id: "powershell_remove_item_force",
    label: "PowerShell 递归强删",
    techTag: "powershell_remove_item_force",
    description: "安全清理目录之外的 Remove-Item -Recurse -Force 操作",
  },
  {
    id: "windows_rmdir_s",
    label: "Windows 目录强删",
    techTag: "windows_rmdir_s",
    description: "安全清理目录之外的 rmdir /s 删除操作",
  },
];

export const APPROVAL_RULE_OVERRIDE_OPTIONS: ReadonlyArray<{
  value: "" | ApprovalRuleOverrideMode;
  label: string;
  techTag?: string;
}> = [
  { value: "", label: "沿用系统默认" },
  { value: "allow_l1", label: "免审自动放行", techTag: "allow_l1" },
  { value: "ask_tree", label: "同任务树记住授权", techTag: "ask_tree" },
  { value: "ask_session", label: "同会话记住授权", techTag: "ask_session" },
  { value: "ask_once", label: "每次执行单独确认", techTag: "ask_once" },
  { value: "hard_l2", label: "升级为关键高危审批", techTag: "hard_l2" },
];

export function parseMultilineOrCsvList(raw: string): string[] {
  return normalizeStringList(raw.split(/[\r\n,，]+/));
}

export function normalizeRuleOverridesRecord(
  raw?: Record<string, ApprovalRuleOverrideMode>,
): Record<string, ApprovalRuleOverrideMode> {
  const out: Record<string, ApprovalRuleOverrideMode> = {};
  for (const key of Object.keys(raw ?? {}).sort()) {
    const val = raw?.[key];
    if (val) out[key] = val;
  }
  return out;
}

export type FallbackEffortLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type EditableFallbackProviderTarget = Omit<FallbackProviderTarget, "effort"> & {
  effort?: FallbackEffortLevel;
};

export interface BotConfigDraft {
  name: string;
  description: string;
  defaultProjectId: string;
  defaultNodeId: string;
  defaultProvider: string;
  defaultModel: string;
  customModelMode: boolean;
  defaultEffort: string;
  permissionPolicy: PermissionCapability;
  acpPermissionPolicy: "auto_l1" | "strict_ask" | "bypass";
  safeCleanRootsText: string;
  protectedBranchesText: string;
  softRuleOverrides: Record<string, ApprovalRuleOverrideMode>;
  homeDir: string;
  enabledSkillsList: string[];
  skillPacksList: string[];
  toolGroupsList: McpToolGroup[];
  skillInputDraft: string;
  packInputDraft: string;
  maxDelegationDepth: string;
  tokenBudgetPerRoot: string;
  failoverEnabled: boolean;
  failoverMaxAttempts: string;
  failoverFailureThreshold: string;
  failoverCooldownSec: string;
  fallbackProvidersList: EditableFallbackProviderTarget[];
  newFallbackProvider: string;
  newFallbackModel: string;
  newFallbackEffort: "" | FallbackEffortLevel;
}

export function createBotConfigDraft(targetBot: BotSummary): BotConfigDraft {
  return {
    name: targetBot.name,
    description: targetBot.description ?? "",
    defaultProjectId: targetBot.defaultProjectId ?? "",
    defaultNodeId: targetBot.defaultNodeId,
    defaultProvider: targetBot.defaultProvider,
    defaultModel: targetBot.defaultModel,
    customModelMode: false,
    defaultEffort: targetBot.defaultEffort,
    permissionPolicy: normalizePermissionCapability(targetBot.permissionPolicy),
    acpPermissionPolicy: targetBot.acpPermissionPolicy ?? "auto_l1",
    safeCleanRootsText: (targetBot.approvalRules?.safeCleanRoots ?? []).join("\n"),
    protectedBranchesText: (
      targetBot.approvalRules?.protectedBranchPatterns &&
      targetBot.approvalRules.protectedBranchPatterns.length > 0
        ? targetBot.approvalRules.protectedBranchPatterns
        : [...DEFAULT_PROTECTED_BRANCH_PATTERNS]
    ).join(", "),
    softRuleOverrides: normalizeRuleOverridesRecord(targetBot.approvalRules?.ruleOverrides),
    homeDir: targetBot.homeDir,
    enabledSkillsList: normalizeStringList(targetBot.enabledSkills ?? []),
    skillPacksList: normalizeStringList(targetBot.skillPacks ?? []),
    toolGroupsList: [...(targetBot.toolGroups ?? [])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    skillInputDraft: "",
    packInputDraft: "",
    maxDelegationDepth: String(targetBot.maxDelegationDepth ?? 3),
    tokenBudgetPerRoot:
      targetBot.tokenBudgetPerRoot !== undefined && targetBot.tokenBudgetPerRoot !== null
        ? String(targetBot.tokenBudgetPerRoot)
        : String(DEFAULT_TOKEN_BUDGET_PER_ROOT),
    failoverEnabled: Boolean(targetBot.failoverPolicy?.enabled),
    failoverMaxAttempts: String(targetBot.failoverPolicy?.maxFailoversPerTurn ?? 2),
    failoverFailureThreshold: String(targetBot.failoverPolicy?.failureThreshold ?? 3),
    failoverCooldownSec: String(Math.round((targetBot.failoverPolicy?.cooldownMs ?? 60_000) / 1000)),
    fallbackProvidersList: (targetBot.fallbackProviders ?? []).map((t) => ({ ...t })),
    newFallbackProvider: "",
    newFallbackModel: "",
    newFallbackEffort: "",
  };
}

export function isBotConfigDirty(bot: BotSummary, draft: BotConfigDraft): boolean {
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
  const curToolGroups = [...draft.toolGroupsList].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const baseDepth = parseMaxDelegationDepth(bot.maxDelegationDepth ?? 3, 3);
  const baseBudget =
    bot.tokenBudgetPerRoot !== undefined && bot.tokenBudgetPerRoot !== null
      ? bot.tokenBudgetPerRoot
      : DEFAULT_TOKEN_BUDGET_PER_ROOT;

  const curDepth = parseMaxDelegationDepth(draft.maxDelegationDepth, 3);
  const curBudgetParsed = parseTokenBudgetPerRoot(draft.tokenBudgetPerRoot);
  const budgetChanged =
    draft.tokenBudgetPerRoot.trim() === ""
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
    draft.fallbackProvidersList.map((t) => ({
      provider: t.provider,
      model: t.model,
      effort: t.effort ?? null,
    })),
  );
  const failoverChanged =
    draft.failoverEnabled !== baseFailoverEnabled ||
    Number(draft.failoverMaxAttempts) !== baseFailoverMax ||
    Number(draft.failoverFailureThreshold) !== baseFailoverThreshold ||
    Number(draft.failoverCooldownSec) !== baseFailoverCooldownSec ||
    curFallbacksSig !== baseFallbacksSig;

  const baseSafeCleanRoots = normalizeStringList(bot.approvalRules?.safeCleanRoots ?? []);
  const curSafeCleanRoots = parseMultilineOrCsvList(draft.safeCleanRootsText);
  const baseProtectedBranches = normalizeStringList(
    bot.approvalRules?.protectedBranchPatterns &&
      bot.approvalRules.protectedBranchPatterns.length > 0
      ? bot.approvalRules.protectedBranchPatterns
      : [...DEFAULT_PROTECTED_BRANCH_PATTERNS],
  );
  const curProtectedBranches = parseMultilineOrCsvList(draft.protectedBranchesText);
  const baseOverridesSig = JSON.stringify(
    normalizeRuleOverridesRecord(bot.approvalRules?.ruleOverrides),
  );
  const curOverridesSig = JSON.stringify(normalizeRuleOverridesRecord(draft.softRuleOverrides));
  const approvalRulesChanged =
    !stringListsEqual(curSafeCleanRoots, baseSafeCleanRoots) ||
    !stringListsEqual(
      curProtectedBranches.length > 0 ? curProtectedBranches : [...DEFAULT_PROTECTED_BRANCH_PATTERNS],
      baseProtectedBranches,
    ) ||
    curOverridesSig !== baseOverridesSig;

  return (
    (draft.name.trim() || baseName) !== baseName ||
    draft.description.trim() !== baseDesc ||
    draft.defaultProjectId !== baseProj ||
    draft.defaultNodeId !== baseNode ||
    draft.defaultProvider.trim() !== baseProv ||
    draft.defaultModel.trim() !== baseModel ||
    draft.defaultEffort !== baseEffort ||
    draft.permissionPolicy !== basePerm ||
    draft.acpPermissionPolicy !== baseAcpPerm ||
    draft.homeDir.trim() !== baseHome ||
    !stringListsEqual(draft.enabledSkillsList, baseSkills) ||
    !stringListsEqual(draft.skillPacksList, basePacks) ||
    !stringListsEqual(curToolGroups, baseToolGroups) ||
    curDepth !== baseDepth ||
    budgetChanged ||
    failoverChanged ||
    approvalRulesChanged
  );
}

export function buildBotSettingsPatchPayload(
  bot: BotSummary,
  draft: BotConfigDraft,
  parsedBudget: number | undefined,
): Record<string, unknown> {
  const enabledSkills = normalizeStringList(draft.enabledSkillsList);
  const skillPacks = normalizeStringList(draft.skillPacksList);
  const normalizedToolGroups = [...new Set(draft.toolGroupsList)].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const parsedDepth = parseMaxDelegationDepth(draft.maxDelegationDepth, 3);
  const parsedMaxFailovers = Math.max(0, Math.min(4, Math.trunc(Number(draft.failoverMaxAttempts) || 0)));
  const parsedThreshold = Math.max(1, Math.min(10, Math.trunc(Number(draft.failoverFailureThreshold) || 3)));
  const parsedCooldownMs = Math.max(
    5_000,
    Math.min(3_600_000, Math.trunc((Number(draft.failoverCooldownSec) || 60) * 1000)),
  );
  const normalizedFallbacks: EditableFallbackProviderTarget[] = draft.fallbackProvidersList
    .filter((f) => f.provider.trim() && f.model.trim())
    .map((f, idx) => ({
      provider: f.provider.trim(),
      model: f.model.trim(),
      ...(f.effort ? { effort: f.effort } : {}),
      priority: idx + 1,
    }));
  const nextFailoverPolicy: Partial<FailoverPolicy> = {
    enabled: draft.failoverEnabled,
    maxFailoversPerTurn: parsedMaxFailovers,
    failureThreshold: parsedThreshold,
    cooldownMs: parsedCooldownMs,
  };
  const parsedSafeCleanRoots = parseMultilineOrCsvList(draft.safeCleanRootsText);
  const parsedProtectedBranches = parseMultilineOrCsvList(draft.protectedBranchesText);
  const normalizedOverrides = normalizeRuleOverridesRecord(draft.softRuleOverrides);
  const nextApprovalRules: ApprovalRulesConfig = {
    safeCleanRoots: parsedSafeCleanRoots,
    protectedBranchPatterns:
      parsedProtectedBranches.length > 0
        ? parsedProtectedBranches
        : [...DEFAULT_PROTECTED_BRANCH_PATTERNS],
    ruleOverrides: normalizedOverrides,
  };

  return {
    name: draft.name.trim() || bot.name,
    description: draft.description.trim(),
    defaultProjectId: draft.defaultProjectId || null,
    defaultNodeId: draft.defaultNodeId,
    defaultProvider: draft.defaultProvider.trim(),
    defaultModel: draft.defaultModel.trim(),
    defaultEffort: draft.defaultEffort,
    permissionPolicy: draft.permissionPolicy,
    acpPermissionPolicy: draft.acpPermissionPolicy,
    approvalRules: nextApprovalRules,
    homeDir: draft.homeDir.trim(),
    enabledSkills,
    skillPacks,
    toolGroups: normalizedToolGroups.length > 0 ? normalizedToolGroups : null,
    maxDelegationDepth: parsedDepth,
    ...(parsedBudget !== undefined ? { tokenBudgetPerRoot: parsedBudget } : {}),
    fallbackProviders: normalizedFallbacks.length > 0 ? normalizedFallbacks : null,
    failoverPolicy: nextFailoverPolicy,
  };
}

export interface PromptLayerStats {
  totalBytes: number;
  totalTokens: number;
  l1Bytes: number;
  l1Tokens: number;
  l1Pct: number;
  l2Bytes: number;
  l2Tokens: number;
  l2Pct: number;
  l3Bytes: number;
  l3Tokens: number;
  l3Pct: number;
  skillCount: number;
  invariantCount: number;
}

export function computePromptLayerStats(
  promptContext: CompiledKnowledgeContextResponse | null,
): PromptLayerStats | null {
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
  const l1Tokens = estimatePromptTokens(promptContext.soulMd?.trim() ?? "");
  const l2Tokens = estimatePromptTokens(promptContext.invariantsMd?.trim() ?? "");
  const totalTokens = estimatePromptTokens(fullText);
  return {
    totalBytes,
    totalTokens,
    l1Bytes,
    l1Tokens,
    l1Pct,
    l2Bytes,
    l2Tokens,
    l2Pct,
    l3Bytes,
    l3Tokens: Math.max(0, totalTokens - l1Tokens - l2Tokens),
    l3Pct,
    skillCount: promptContext.skillIndex?.length ?? 0,
    invariantCount: promptContext.invariants?.length ?? 0,
  };
}
