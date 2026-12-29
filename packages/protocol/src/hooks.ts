import { z } from "zod";

export const HookKindSchema = z.enum(["guard", "observer"]);
export type HookKind = z.infer<typeof HookKindSchema>;

export const HookEventNameSchema = z.enum([
  "before_tool_call",
  "after_tool_call",
  "before_turn",
  "after_turn",
  "session_created",
  "session_closed",
  "approval_requested",
  "approval_decided",
  "anomaly_detected",
  "budget_threshold_reached",
  "federation_completed",
  "workstream_archived",
  "workflow_stage_failed",
]);
export type HookEventName = z.infer<typeof HookEventNameSchema>;

export const GuardHookEventNameSchema = z.enum(["before_tool_call", "before_turn"]);
export type GuardHookEventName = z.infer<typeof GuardHookEventNameSchema>;

export const ObserverHookEventNameSchema = z.enum([
  "after_tool_call",
  "after_turn",
  "session_created",
  "session_closed",
  "approval_requested",
  "approval_decided",
  "anomaly_detected",
  "budget_threshold_reached",
  "federation_completed",
  "workstream_archived",
  "workflow_stage_failed",
]);
export type ObserverHookEventName = z.infer<typeof ObserverHookEventNameSchema>;

export const GuardHookDecisionSchema = z.enum(["allow", "deny", "escalate_l2"]);
export type GuardHookDecision = z.infer<typeof GuardHookDecisionSchema>;

export const HookFailPolicySchema = z.enum(["fail_closed", "fail_open"]);
export type HookFailPolicy = z.infer<typeof HookFailPolicySchema>;

export const HookRunOutcomeSchema = z.enum([
  "allow",
  "deny",
  "escalate_l2",
  "observed",
  "timeout",
  "error",
]);
export type HookRunOutcome = z.infer<typeof HookRunOutcomeSchema>;

export const HookHandlerTypeSchema = z.enum(["declarative", "webhook", "local", "run_recipe"]);
export type HookHandlerType = z.infer<typeof HookHandlerTypeSchema>;

export const DEFAULT_RECIPE_HOOK_COOLDOWN_MS = 60_000;
export const MIN_RECIPE_HOOK_COOLDOWN_MS = 100;
export const MAX_RECIPE_HOOK_COOLDOWN_MS = 86_400_000;

export const HookRunRecipeConfigSchema = z.object({
  recipeSlug: z
    .string()
    .min(1)
    .max(63)
    .regex(
      /^[a-z0-9][a-z0-9-]{0,62}$/,
      "recipeSlug must be lowercase alphanumeric with hyphens (1-63 chars)",
    ),
  inputs: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  cooldownMs: z
    .number()
    .int()
    .min(MIN_RECIPE_HOOK_COOLDOWN_MS)
    .max(MAX_RECIPE_HOOK_COOLDOWN_MS)
    .default(DEFAULT_RECIPE_HOOK_COOLDOWN_MS),
});
export type HookRunRecipeConfig = z.infer<typeof HookRunRecipeConfigSchema>;
export type HookRunRecipeConfigInput = z.input<typeof HookRunRecipeConfigSchema>;

const DISALLOWED_WEBHOOK_HEADER_NAMES = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
]);

export const HookWebhookHeadersSchema = z
  .record(
    z
      .string()
      .min(1)
      .max(128)
      .regex(/^[a-zA-Z0-9-]+$/, "Header name must contain only ASCII letters, digits, or hyphens"),
    z.string().max(1024),
  )
  .refine((headers) => Object.keys(headers).length <= 16, {
    message: "At most 16 custom webhook headers are allowed",
  })
  .refine(
    (headers) =>
      Object.keys(headers).every((k) => !DISALLOWED_WEBHOOK_HEADER_NAMES.has(k.toLowerCase())),
    {
      message: "Webhook headers must not override restricted transport headers",
    },
  );
export type HookWebhookHeaders = z.infer<typeof HookWebhookHeadersSchema>;

export const MIN_HOOK_TIMEOUT_MS = 100;
export const MAX_HOOK_TIMEOUT_MS = 10_000;
export const DEFAULT_HOOK_TIMEOUT_MS = 2_000;

export const HubHookDefinitionSchema = z
  .object({
    id: z
      .string()
      .min(1)
      .max(128)
      .regex(
        /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/,
        "Hook id must start with alphanumeric and contain only alphanumeric, _, ., :, or -",
      ),
    name: z.string().min(1).max(160).optional(),
    description: z.string().max(500).optional(),
    kind: HookKindSchema,
    events: z.array(HookEventNameSchema).min(1),
    handlerType: HookHandlerTypeSchema.default("declarative"),
    /** Declarative guard decision when matched (`allow` | `deny` | `escalate_l2`). */
    decision: GuardHookDecisionSchema.optional(),
    /** Human-readable reason recorded in `hub_hook_runs` and error responses. */
    reason: z.string().max(500).optional(),
    /** HTTP/HTTPS webhook URL when `handlerType === "webhook"`. */
    webhookUrl: z.string().url().optional(),
    /** Optional HMAC-SHA256 signing secret for outbound webhook hooks (never returned in API reads). */
    webhookSecret: z.string().min(1).max(256).optional(),
    /** Optional custom HTTP headers sent with webhook requests. */
    webhookHeaders: HookWebhookHeadersSchema.optional(),
    /** Workflow recipe trigger configuration when `handlerType === "run_recipe"` (observer-only). */
    recipeConfig: HookRunRecipeConfigSchema.optional(),
    /** Optional glob (`*` wildcard) or `/regex/` pattern matching `toolName`. */
    toolPattern: z.string().min(1).max(256).optional(),
    /** Optional bot ID (or slug/name) scope filter. */
    botId: z.string().min(1).max(128).optional(),
    /** Optional `/regex/` or case-insensitive substring filter matched against serialized args/prompt. */
    inputPattern: z.string().min(1).max(256).optional(),
    timeoutMs: z
      .number()
      .int()
      .min(MIN_HOOK_TIMEOUT_MS)
      .max(MAX_HOOK_TIMEOUT_MS)
      .default(DEFAULT_HOOK_TIMEOUT_MS),
    failPolicy: HookFailPolicySchema.default("fail_closed"),
    enabled: z.boolean().default(true),
    priority: z.number().int().min(-1000).max(1000).default(0),
  })
  .superRefine((val, ctx) => {
    if (val.kind === "guard") {
      for (const ev of val.events) {
        if (ev !== "before_tool_call" && ev !== "before_turn") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["events"],
            message: `Guard hooks may only subscribe to "before_tool_call" or "before_turn" (got "${ev}")`,
          });
        }
      }
      if (val.handlerType === "declarative" && !val.decision) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["decision"],
          message: `Declarative guard hook requires an explicit decision ("allow" | "deny" | "escalate_l2")`,
        });
      }
    }
    if (val.handlerType === "webhook") {
      if (!val.webhookUrl) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["webhookUrl"],
          message: `Webhook hook requires a valid http:// or https:// webhookUrl`,
        });
      } else {
        try {
          const parsed = new URL(val.webhookUrl);
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["webhookUrl"],
              message: `Webhook URL must use http:// or https://`,
            });
          }
        } catch {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["webhookUrl"],
            message: `Invalid webhookUrl`,
          });
        }
      }
    }
    if (val.handlerType === "run_recipe") {
      if (val.kind !== "observer") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["kind"],
          message: `"run_recipe" hooks are strictly observer-only and cannot be registered as guard hooks`,
        });
      }
      for (const ev of val.events) {
        if (ev === "before_tool_call" || ev === "before_turn") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["events"],
            message: `"run_recipe" hooks are strictly observer-only and cannot subscribe to blocking event "${ev}"`,
          });
        }
      }
      if (!val.recipeConfig) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["recipeConfig"],
          message: `"run_recipe" hook requires recipeConfig with a valid recipeSlug`,
        });
      }
    }
  });
export type HubHookDefinition = z.infer<typeof HubHookDefinitionSchema>;
export type HubHookDefinitionInput = z.input<typeof HubHookDefinitionSchema>;

export const HubHookUpdateInputSchema = z.object({
  name: z.string().min(1).max(160).nullable().optional(),
  description: z.string().max(500).nullable().optional(),
  events: z.array(HookEventNameSchema).min(1).optional(),
  decision: GuardHookDecisionSchema.optional(),
  reason: z.string().max(500).nullable().optional(),
  webhookUrl: z.string().url().nullable().optional(),
  webhookSecret: z.string().min(1).max(256).nullable().optional(),
  webhookHeaders: HookWebhookHeadersSchema.nullable().optional(),
  recipeConfig: HookRunRecipeConfigSchema.nullable().optional(),
  toolPattern: z.string().min(1).max(256).nullable().optional(),
  botId: z.string().min(1).max(128).nullable().optional(),
  inputPattern: z.string().min(1).max(256).nullable().optional(),
  timeoutMs: z.number().int().min(MIN_HOOK_TIMEOUT_MS).max(MAX_HOOK_TIMEOUT_MS).optional(),
  failPolicy: HookFailPolicySchema.optional(),
  enabled: z.boolean().optional(),
  priority: z.number().int().min(-1000).max(1000).optional(),
});
export type HubHookUpdateInput = z.infer<typeof HubHookUpdateInputSchema>;

export const HookDryRunEffectiveDecisionSchema = z.enum([
  "allow",
  "deny",
  "require_l2",
  "mutate",
]);
export type HookDryRunEffectiveDecision = z.infer<typeof HookDryRunEffectiveDecisionSchema>;

export const HookDryRunMatchActionSchema = z.enum([
  "allow",
  "deny",
  "require_l2",
  "mutate",
  "observe",
  "webhook_skipped",
  "local_skipped",
]);
export type HookDryRunMatchAction = z.infer<typeof HookDryRunMatchActionSchema>;

export const HookDryRunRequestSchema = z.object({
  event: HookEventNameSchema,
  toolName: z.string().min(1).max(256).optional(),
  userPrompt: z.string().max(100_000).optional(),
  args: z.record(z.string(), z.unknown()).optional(),
  botId: z.string().min(1).max(128).optional(),
  sessionId: z.string().min(1).max(128).optional(),
  hookId: z.string().min(1).max(128).optional(),
  /** Optional inline candidate hook definition to evaluate without registering it. */
  hook: HubHookDefinitionSchema.optional(),
});
export type HookDryRunRequest = z.infer<typeof HookDryRunRequestSchema>;
export type HookDryRunRequestInput = z.input<typeof HookDryRunRequestSchema>;

export const HookDryRunMatchedHookSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  kind: HookKindSchema,
  action: HookDryRunMatchActionSchema,
  reason: z.string().optional(),
  matchedPattern: z.string().optional(),
  durationMs: z.number().nonnegative(),
});
export type HookDryRunMatchedHook = z.infer<typeof HookDryRunMatchedHookSchema>;

export const HookDryRunResponseSchema = z.object({
  event: HookEventNameSchema,
  matchedHooks: z.array(HookDryRunMatchedHookSchema),
  effectiveDecision: HookDryRunEffectiveDecisionSchema,
  dryRun: z.literal(true),
});
export type HookDryRunResponse = z.infer<typeof HookDryRunResponseSchema>;

export const HubHookRunRecordSchema = z.object({
  id: z.string().min(1),
  hookId: z.string().min(1),
  hookKind: HookKindSchema,
  eventName: HookEventNameSchema,
  sessionId: z.string().nullable(),
  botId: z.string().nullable(),
  toolName: z.string().nullable(),
  outcome: HookRunOutcomeSchema,
  reason: z.string().nullable(),
  durationMs: z.number().int().nonnegative(),
  createdAt: z.number().int().positive(),
});
export type HubHookRunRecord = z.infer<typeof HubHookRunRecordSchema>;

export const HubHookSummaryStatsSchema = z.object({
  totalRuns: z.number().int().nonnegative(),
  allowCount: z.number().int().nonnegative(),
  denyCount: z.number().int().nonnegative(),
  escalateL2Count: z.number().int().nonnegative(),
  observedCount: z.number().int().nonnegative(),
  timeoutCount: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  lastRunAt: z.number().int().positive().nullable(),
});
export type HubHookSummaryStats = z.infer<typeof HubHookSummaryStatsSchema>;
