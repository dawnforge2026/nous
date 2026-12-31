import {
  formatCompactNumber,
  resolveBotPermissionMode,
  SESSION_PERMISSION_MODE_META,
  utf8ByteLength,
  type BotSummary,
  type CronJobRecord,
  type FailoverPolicy,
  type FallbackProviderTarget,
  type NodeSummary,
  type ProjectSummary,
  type SessionPermissionMode,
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

export const PERMISSION_MODE_HELP: Record<SessionPermissionMode, string> = {
  full_access: SESSION_PERMISSION_MODE_META.full_access.description,
  auto_edit: SESSION_PERMISSION_MODE_META.auto_edit.description,
  ask: SESSION_PERMISSION_MODE_META.ask.description,
  read_only: SESSION_PERMISSION_MODE_META.read_only.description,
};

export const SKILL_SCOPE_LABELS: Record<SkillCatalogItem["scope"], string> = {
  bot: "Bot 专属",
  global: "全局",
  external: "外部",
};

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
  permissionMode: SessionPermissionMode;
  allowLifecycleTools: boolean;
  homeDir: string;
  enabledSkillsList: string[];
  skillPacksList: string[];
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

export function resolveBotAllowLifecycleTools(
  targetBot?: Pick<BotSummary, "allowLifecycleTools" | "toolGroups"> | null,
): boolean {
  return Boolean(
    targetBot?.allowLifecycleTools === true || targetBot?.toolGroups?.includes("lifecycle"),
  );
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
    permissionMode: resolveBotPermissionMode(targetBot),
    allowLifecycleTools: resolveBotAllowLifecycleTools(targetBot),
    homeDir: targetBot.homeDir,
    enabledSkillsList: normalizeStringList(targetBot.enabledSkills ?? []),
    skillPacksList: normalizeStringList(targetBot.skillPacks ?? []),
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
  const basePermMode = resolveBotPermissionMode(bot);
  const baseAllowLifecycle = resolveBotAllowLifecycleTools(bot);
  const baseHome = bot.homeDir.trim();
  const baseSkills = normalizeStringList(bot.enabledSkills ?? []);
  const basePacks = normalizeStringList(bot.skillPacks ?? []);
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

  return (
    (draft.name.trim() || baseName) !== baseName ||
    draft.description.trim() !== baseDesc ||
    draft.defaultProjectId !== baseProj ||
    draft.defaultNodeId !== baseNode ||
    draft.defaultProvider.trim() !== baseProv ||
    draft.defaultModel.trim() !== baseModel ||
    draft.defaultEffort !== baseEffort ||
    draft.permissionMode !== basePermMode ||
    draft.allowLifecycleTools !== baseAllowLifecycle ||
    draft.homeDir.trim() !== baseHome ||
    !stringListsEqual(draft.enabledSkillsList, baseSkills) ||
    !stringListsEqual(draft.skillPacksList, basePacks) ||
    curDepth !== baseDepth ||
    budgetChanged ||
    failoverChanged
  );
}

export function buildBotSettingsPatchPayload(
  bot: BotSummary,
  draft: BotConfigDraft,
  parsedBudget: number | undefined,
): Record<string, unknown> {
  const enabledSkills = normalizeStringList(draft.enabledSkillsList);
  const skillPacks = normalizeStringList(draft.skillPacksList);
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

  return {
    name: draft.name.trim() || bot.name,
    description: draft.description.trim(),
    defaultProjectId: draft.defaultProjectId || null,
    defaultNodeId: draft.defaultNodeId,
    defaultProvider: draft.defaultProvider.trim(),
    defaultModel: draft.defaultModel.trim(),
    defaultEffort: draft.defaultEffort,
    permissionMode: draft.permissionMode,
    allowLifecycleTools: draft.allowLifecycleTools,
    homeDir: draft.homeDir.trim(),
    enabledSkills,
    skillPacks,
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
