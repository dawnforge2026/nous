import { z } from "zod";
import { EffortLevelSchema } from "./common.js";

/**
 * Canonical logical roles for declarative heterogeneous model routing inside `@nous/provider-pi-acp`.
 */
export const PiRoleNameSchema = z.enum([
  "coordinator",
  "coder",
  "research",
  "reviewer",
  "fast",
]);
export type PiRoleName = z.infer<typeof PiRoleNameSchema>;

/**
 * Declarative per-role model selection rule (glob preference list, cross-family diversity guard,
 * and optional reasoning effort override).
 */
export const PiRoleModelRuleSchema = z.object({
  prefer: z.array(z.string().min(1)).default([]),
  distinctFamilyFrom: PiRoleNameSchema.optional(),
  effort: EffortLevelSchema.optional(),
});
export type PiRoleModelRule = z.infer<typeof PiRoleModelRuleSchema>;
export type PiRoleModelRuleInput = z.input<typeof PiRoleModelRuleSchema>;

/**
 * Partial map of logical Pi roles to their declarative model routing rules.
 */
export const PiRoleProfilesSchema = z.partialRecord(
  PiRoleNameSchema,
  PiRoleModelRuleSchema,
);
export type PiRoleProfiles = z.infer<typeof PiRoleProfilesSchema>;
export type PiRoleProfilesInput = z.input<typeof PiRoleProfilesSchema>;

/**
 * Supported pluggable search adapters for `@nous/provider-pi-acp`'s `web_search` tool.
 */
export const PiWebSearchProviderSchema = z.enum([
  "duckduckgo",
  "brave",
  "tavily",
  "searxng",
  "custom",
]);
export type PiWebSearchProvider = z.infer<typeof PiWebSearchProviderSchema>;

/**
 * Optional `<agentDir>/settings.json` `webSearch` configuration block.
 * Secrets are never stored here; `apiKeyEnv` references an environment variable read strictly in memory.
 */
export const PiWebSearchConfigSchema = z.object({
  enabled: z.boolean().default(true),
  provider: PiWebSearchProviderSchema.default("duckduckgo"),
  endpoint: z.string().url().optional(),
  apiKeyEnv: z.string().min(1).optional(),
  timeoutMs: z.number().int().min(1000).max(60000).optional(),
});
export type PiWebSearchConfig = z.infer<typeof PiWebSearchConfigSchema>;
export type PiWebSearchConfigInput = z.input<typeof PiWebSearchConfigSchema>;
