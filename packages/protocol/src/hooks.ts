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

export const HookHandlerTypeSchema = z.enum(["declarative", "webhook", "local"]);
export type HookHandlerType = z.infer<typeof HookHandlerTypeSchema>;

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
  toolPattern: z.string().min(1).max(256).nullable().optional(),
  botId: z.string().min(1).max(128).nullable().optional(),
  inputPattern: z.string().min(1).max(256).nullable().optional(),
  timeoutMs: z.number().int().min(MIN_HOOK_TIMEOUT_MS).max(MAX_HOOK_TIMEOUT_MS).optional(),
  failPolicy: HookFailPolicySchema.optional(),
  enabled: z.boolean().optional(),
  priority: z.number().int().min(-1000).max(1000).optional(),
});
export type HubHookUpdateInput = z.infer<typeof HubHookUpdateInputSchema>;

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
