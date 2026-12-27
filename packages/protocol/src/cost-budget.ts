import { z } from "zod";
import { DelegationWakePolicySchema } from "./workstream.js";
import { SessionDerivedStateSchema, SessionStatusSchema } from "./common.js";

// ---------- Model USD Pricing Catalog ----------

export const ModelPricingEntrySchema = z.object({
  /** Exact model ID, prefix, or wildcard pattern (e.g. `claude-sonnet-4*`, `gpt-5*`). */
  modelPattern: z.string().min(1),
  /** USD per 1,000,000 uncached input tokens. */
  usdPerMillionInput: z.number().nonnegative(),
  /** USD per 1,000,000 cached input tokens. */
  usdPerMillionCachedInput: z.number().nonnegative(),
  /** USD per 1,000,000 output tokens. */
  usdPerMillionOutput: z.number().nonnegative(),
});
export type ModelPricingEntry = z.infer<typeof ModelPricingEntrySchema>;

/**
 * Extensible default open-source model USD pricing catalog.
 * Rates are expressed in USD per 1M tokens (`input` = uncached input, `cachedInput` = cache reads, `output`).
 * Unknown models gracefully return `null` from `resolveModelPricing` / `estimateTokenCostUsd`.
 */
export const DEFAULT_MODEL_PRICING_CATALOG: readonly ModelPricingEntry[] = [
  // Anthropic Claude
  { modelPattern: "claude-opus-4*", usdPerMillionInput: 15, usdPerMillionCachedInput: 1.5, usdPerMillionOutput: 75 },
  { modelPattern: "claude-sonnet-4*", usdPerMillionInput: 3, usdPerMillionCachedInput: 0.3, usdPerMillionOutput: 15 },
  { modelPattern: "claude-3-7-sonnet*", usdPerMillionInput: 3, usdPerMillionCachedInput: 0.3, usdPerMillionOutput: 15 },
  { modelPattern: "claude-3-5-sonnet*", usdPerMillionInput: 3, usdPerMillionCachedInput: 0.3, usdPerMillionOutput: 15 },
  { modelPattern: "claude-haiku-4*", usdPerMillionInput: 0.8, usdPerMillionCachedInput: 0.08, usdPerMillionOutput: 4 },
  { modelPattern: "claude-3-5-haiku*", usdPerMillionInput: 0.8, usdPerMillionCachedInput: 0.08, usdPerMillionOutput: 4 },
  { modelPattern: "claude-3-haiku*", usdPerMillionInput: 0.25, usdPerMillionCachedInput: 0.03, usdPerMillionOutput: 1.25 },
  // OpenAI / Codex
  { modelPattern: "gpt-5-mini*", usdPerMillionInput: 0.25, usdPerMillionCachedInput: 0.025, usdPerMillionOutput: 2 },
  { modelPattern: "gpt-5-nano*", usdPerMillionInput: 0.05, usdPerMillionCachedInput: 0.005, usdPerMillionOutput: 0.4 },
  { modelPattern: "gpt-5*", usdPerMillionInput: 1.25, usdPerMillionCachedInput: 0.125, usdPerMillionOutput: 10 },
  { modelPattern: "codex-mini*", usdPerMillionInput: 1.5, usdPerMillionCachedInput: 0.375, usdPerMillionOutput: 6 },
  { modelPattern: "o4-mini*", usdPerMillionInput: 1.1, usdPerMillionCachedInput: 0.275, usdPerMillionOutput: 4.4 },
  { modelPattern: "o3-mini*", usdPerMillionInput: 1.1, usdPerMillionCachedInput: 0.55, usdPerMillionOutput: 4.4 },
  { modelPattern: "o3*", usdPerMillionInput: 2, usdPerMillionCachedInput: 0.5, usdPerMillionOutput: 8 },
  { modelPattern: "gpt-4.1-nano*", usdPerMillionInput: 0.1, usdPerMillionCachedInput: 0.025, usdPerMillionOutput: 0.4 },
  { modelPattern: "gpt-4.1-mini*", usdPerMillionInput: 0.4, usdPerMillionCachedInput: 0.1, usdPerMillionOutput: 1.6 },
  { modelPattern: "gpt-4.1*", usdPerMillionInput: 2, usdPerMillionCachedInput: 0.5, usdPerMillionOutput: 8 },
  { modelPattern: "gpt-4o-mini*", usdPerMillionInput: 0.15, usdPerMillionCachedInput: 0.075, usdPerMillionOutput: 0.6 },
  { modelPattern: "gpt-4o*", usdPerMillionInput: 2.5, usdPerMillionCachedInput: 1.25, usdPerMillionOutput: 10 },
  // Google Gemini
  { modelPattern: "gemini-2.5-flash-lite*", usdPerMillionInput: 0.075, usdPerMillionCachedInput: 0.01875, usdPerMillionOutput: 0.3 },
  { modelPattern: "gemini-2.5-flash*", usdPerMillionInput: 0.15, usdPerMillionCachedInput: 0.0375, usdPerMillionOutput: 0.6 },
  { modelPattern: "gemini-2.5-pro*", usdPerMillionInput: 1.25, usdPerMillionCachedInput: 0.3125, usdPerMillionOutput: 10 },
  { modelPattern: "gemini-2.0-flash*", usdPerMillionInput: 0.1, usdPerMillionCachedInput: 0.025, usdPerMillionOutput: 0.4 },
  { modelPattern: "gemini-3*flash*", usdPerMillionInput: 0.15, usdPerMillionCachedInput: 0.0375, usdPerMillionOutput: 0.6 },
  { modelPattern: "gemini-3*", usdPerMillionInput: 1.25, usdPerMillionCachedInput: 0.3125, usdPerMillionOutput: 10 },
  // DeepSeek
  { modelPattern: "deepseek-reasoner*", usdPerMillionInput: 0.55, usdPerMillionCachedInput: 0.14, usdPerMillionOutput: 2.19 },
  { modelPattern: "deepseek-r1*", usdPerMillionInput: 0.55, usdPerMillionCachedInput: 0.14, usdPerMillionOutput: 2.19 },
  { modelPattern: "deepseek-chat*", usdPerMillionInput: 0.27, usdPerMillionCachedInput: 0.07, usdPerMillionOutput: 1.1 },
  { modelPattern: "deepseek-v3*", usdPerMillionInput: 0.27, usdPerMillionCachedInput: 0.07, usdPerMillionOutput: 1.1 },
];

function escapePricingRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeModelIdentifier(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return "";
  // Strip optional provider prefix like `anthropic/claude-sonnet-4-5` or `openai/gpt-5`
  const slashIdx = trimmed.lastIndexOf("/");
  const base = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
  // Normalize dots/underscores in common version separators where helpful only during matching fallback
  return base;
}

/**
 * Resolves model pricing from an optional custom catalog (falling back to `DEFAULT_MODEL_PRICING_CATALOG`).
 * Supports exact match, prefix match, and `*` wildcard patterns; returns `null` for unknown models.
 */
export function resolveModelPricing(
  model: string | null | undefined,
  customCatalog?: readonly ModelPricingEntry[],
): ModelPricingEntry | null {
  if (!model || typeof model !== "string") return null;
  const normalized = normalizeModelIdentifier(model);
  if (!normalized || normalized === "default") return null;

  const catalog = customCatalog && customCatalog.length > 0 ? customCatalog : DEFAULT_MODEL_PRICING_CATALOG;

  // 1. Exact case-insensitive match first
  for (const entry of catalog) {
    const pat = normalizeModelIdentifier(entry.modelPattern);
    if (!pat.includes("*") && pat === normalized) {
      return entry;
    }
  }

  // 2. Wildcard / prefix match, preferring the most specific (longest non-wildcard literal length)
  let bestMatch: { entry: ModelPricingEntry; specificity: number } | null = null;
  for (const entry of catalog) {
    const pat = normalizeModelIdentifier(entry.modelPattern);
    if (!pat) continue;
    let matched = false;
    let specificity = pat.replace(/\*/g, "").length;
    if (pat.includes("*")) {
      const re = new RegExp(`^${pat.split("*").map(escapePricingRegExp).join(".*")}$`, "i");
      matched = re.test(normalized);
    } else if (normalized.startsWith(`${pat}-`) || normalized.startsWith(`${pat}.`) || normalized.startsWith(pat)) {
      matched = true;
    }
    if (matched && (!bestMatch || specificity > bestMatch.specificity)) {
      bestMatch = { entry, specificity };
    }
  }

  return bestMatch?.entry ?? null;
}

export function roundUsd(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 1_000_000) / 1_000_000;
}

/**
 * Estimates real USD token cost using the pricing catalog.
 * Returns `null` when the model is not in the pricing catalog (graceful fallback).
 */
export function estimateTokenCostUsd(
  params: {
    model: string | null | undefined;
    inputTokens?: number;
    uncachedInputTokens?: number;
    cachedTokens?: number;
    outputTokens?: number;
  },
  customCatalog?: readonly ModelPricingEntry[],
): number | null {
  const pricing = resolveModelPricing(params.model, customCatalog);
  if (!pricing) return null;

  const cached = Math.max(0, Math.trunc(Number.isFinite(params.cachedTokens) ? (params.cachedTokens ?? 0) : 0));
  const rawInput = Math.max(0, Math.trunc(Number.isFinite(params.inputTokens) ? (params.inputTokens ?? 0) : 0));
  const uncached =
    params.uncachedInputTokens !== undefined && Number.isFinite(params.uncachedInputTokens)
      ? Math.max(0, Math.trunc(params.uncachedInputTokens))
      : Math.max(0, rawInput - cached);
  const output = Math.max(0, Math.trunc(Number.isFinite(params.outputTokens) ? (params.outputTokens ?? 0) : 0));

  const cost =
    (uncached * pricing.usdPerMillionInput +
      cached * pricing.usdPerMillionCachedInput +
      output * pricing.usdPerMillionOutput) /
    1_000_000;
  return roundUsd(cost);
}

// ---------- Time-Window USD Cost Budgets ----------

export const CostBudgetScopeTypeSchema = z.enum(["global", "bot", "workstream"]);
export type CostBudgetScopeType = z.infer<typeof CostBudgetScopeTypeSchema>;

export const CostBudgetWindowSchema = z.enum(["daily", "monthly"]);
export type CostBudgetWindow = z.infer<typeof CostBudgetWindowSchema>;

export const CostBudgetActionSchema = z.enum(["warn", "escalate_l2", "block"]);
export type CostBudgetAction = z.infer<typeof CostBudgetActionSchema>;

export const CostBudgetRecordSchema = z.object({
  id: z.string().min(1),
  scopeType: CostBudgetScopeTypeSchema,
  scopeId: z.string().min(1).nullable(),
  window: CostBudgetWindowSchema,
  softWarnUsd: z.number().nonnegative().nullable(),
  hardLimitUsd: z.number().nonnegative().nullable(),
  action: CostBudgetActionSchema,
  enabled: z.boolean(),
  createdAt: z.number().int().positive(),
  updatedAt: z.number().int().positive(),
});
export type CostBudgetRecord = z.infer<typeof CostBudgetRecordSchema>;

export const CostBudgetCreateInputSchema = z
  .object({
    scopeType: CostBudgetScopeTypeSchema,
    scopeId: z.string().trim().min(1).nullable().optional(),
    window: CostBudgetWindowSchema,
    softWarnUsd: z.number().finite().nonnegative().nullable().optional(),
    hardLimitUsd: z.number().finite().nonnegative().nullable().optional(),
    action: CostBudgetActionSchema.default("warn"),
    enabled: z.boolean().default(true),
  })
  .superRefine((val, ctx) => {
    if (val.scopeType === "global" && val.scopeId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["scopeId"],
        message: "Global cost budget must not specify scopeId",
      });
    }
    if (val.scopeType !== "global" && !val.scopeId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["scopeId"],
        message: `scopeId is required when scopeType is "${val.scopeType}"`,
      });
    }
    if (val.softWarnUsd == null && val.hardLimitUsd == null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["hardLimitUsd"],
        message: "At least one of softWarnUsd or hardLimitUsd must be specified",
      });
    }
    if (
      val.softWarnUsd != null &&
      val.hardLimitUsd != null &&
      val.softWarnUsd > val.hardLimitUsd
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["softWarnUsd"],
        message: "softWarnUsd must be less than or equal to hardLimitUsd",
      });
    }
  });
export type CostBudgetCreateInput = z.input<typeof CostBudgetCreateInputSchema>;

export const CostBudgetUpdateInputSchema = z
  .object({
    window: CostBudgetWindowSchema.optional(),
    softWarnUsd: z.number().finite().nonnegative().nullable().optional(),
    hardLimitUsd: z.number().finite().nonnegative().nullable().optional(),
    action: CostBudgetActionSchema.optional(),
    enabled: z.boolean().optional(),
  })
  .superRefine((val, ctx) => {
    if (
      val.softWarnUsd != null &&
      val.hardLimitUsd != null &&
      val.softWarnUsd > val.hardLimitUsd
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["softWarnUsd"],
        message: "softWarnUsd must be less than or equal to hardLimitUsd",
      });
    }
  });
export type CostBudgetUpdateInput = z.infer<typeof CostBudgetUpdateInputSchema>;

export const CostBudgetStatusItemSchema = CostBudgetRecordSchema.extend({
  scopeLabel: z.string().nullable().optional(),
  currentSpendUsd: z.number().nonnegative(),
  windowStartAt: z.number().int().positive(),
  windowEndAt: z.number().int().positive(),
  softWarnReached: z.boolean(),
  hardLimitReached: z.boolean(),
  utilizationPct: z.number().nonnegative().nullable(),
});
export type CostBudgetStatusItem = z.infer<typeof CostBudgetStatusItemSchema>;

export const CostBudgetStatusResponseSchema = z.object({
  generatedAt: z.number().int().positive(),
  totalDailySpendUsd: z.number().nonnegative(),
  totalMonthlySpendUsd: z.number().nonnegative(),
  budgets: z.array(CostBudgetStatusItemSchema),
});
export type CostBudgetStatusResponse = z.infer<typeof CostBudgetStatusResponseSchema>;

// ---------- Session Export ----------

export const SessionExportFormatSchema = z.enum(["markdown", "jsonl", "trace_bundle"]);
export type SessionExportFormat = z.infer<typeof SessionExportFormatSchema>;

// ---------- Structured Child Report Meta & Delegation Batch Views ----------

export const ChildReportMetaSchema = z.object({
  branchName: z.string().min(1).nullable().optional(),
  checkpointOid: z.string().min(1).nullable().optional(),
  filesChangedCount: z.number().int().nonnegative().nullable().optional(),
  artifactIds: z.array(z.string().min(1)).optional(),
  docSlugsWritten: z.array(z.string().min(1)).optional(),
  tokensUsed: z.number().int().nonnegative().nullable().optional(),
  durationMs: z.number().int().nonnegative().nullable().optional(),
});
export type ChildReportMeta = z.infer<typeof ChildReportMetaSchema>;

export const DelegationBatchChildStatusSchema = z.object({
  sessionId: z.string().min(1),
  botId: z.string().min(1).nullable(),
  botName: z.string().min(1),
  status: SessionStatusSchema.or(z.literal("unknown")),
  derivedState: SessionDerivedStateSchema.or(z.literal("unknown")),
  completed: z.boolean(),
  stepCount: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  branchName: z.string().nullable(),
  lastActivityAt: z.number().int().positive().nullable(),
  reportStatus: z.string().nullable().optional(),
  meta: ChildReportMetaSchema.nullable().optional(),
});
export type DelegationBatchChildStatus = z.infer<typeof DelegationBatchChildStatusSchema>;

export const DelegationBatchViewSchema = z.object({
  id: z.string().min(1),
  parentSessionId: z.string().min(1),
  workstreamId: z.string().min(1).nullable(),
  wakePolicy: DelegationWakePolicySchema,
  status: z.enum(["open", "flushed", "cancelled"]),
  expectedCount: z.number().int().nonnegative(),
  completedCount: z.number().int().nonnegative(),
  expectedSessions: z.array(z.string().min(1)),
  completedSessions: z.array(z.string().min(1)),
  children: z.array(DelegationBatchChildStatusSchema),
  createdAt: z.number().int().positive(),
  updatedAt: z.number().int().positive(),
});
export type DelegationBatchView = z.infer<typeof DelegationBatchViewSchema>;

// ---------- Knowledge Diagnostics ----------

export const KnowledgeInvalidSkillDiagnosticSchema = z.object({
  path: z.string().min(1),
  source: z.enum(["bot", "global", "external"]),
  errorCode: z.string().min(1),
  errorMessage: z.string().min(1),
});
export type KnowledgeInvalidSkillDiagnostic = z.infer<typeof KnowledgeInvalidSkillDiagnosticSchema>;

export const KnowledgeShadowedSkillDiagnosticSchema = z.object({
  name: z.string().min(1),
  activeSource: z.enum(["bot", "global", "external"]),
  activePath: z.string().min(1),
  shadowedSource: z.enum(["bot", "global", "external"]),
  shadowedPath: z.string().min(1),
});
export type KnowledgeShadowedSkillDiagnostic = z.infer<typeof KnowledgeShadowedSkillDiagnosticSchema>;

export const KnowledgeStaleInvariantDiagnosticSchema = z.object({
  id: z.string().min(1),
  verifiedAt: z.string().min(1),
  ageDays: z.number().int().nonnegative(),
  scope: z.enum(["global", "bot"]),
  path: z.string().min(1),
  rule: z.string().min(1),
});
export type KnowledgeStaleInvariantDiagnostic = z.infer<typeof KnowledgeStaleInvariantDiagnosticSchema>;

export const KnowledgeDiagnosticsResponseSchema = z.object({
  checkedAt: z.number().int().positive(),
  staleDaysThreshold: z.number().int().positive(),
  ok: z.boolean(),
  summary: z.object({
    invalidSkillsCount: z.number().int().nonnegative(),
    shadowedSkillsCount: z.number().int().nonnegative(),
    staleInvariantsCount: z.number().int().nonnegative(),
  }),
  invalidSkills: z.array(KnowledgeInvalidSkillDiagnosticSchema),
  shadowedSkills: z.array(KnowledgeShadowedSkillDiagnosticSchema),
  staleInvariants: z.array(KnowledgeStaleInvariantDiagnosticSchema),
});
export type KnowledgeDiagnosticsResponse = z.infer<typeof KnowledgeDiagnosticsResponseSchema>;
