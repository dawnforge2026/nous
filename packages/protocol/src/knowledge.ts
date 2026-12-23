import { z } from "zod";
import { PermissionLevelSchema } from "./policy.js";

export const SkillDraftKindSchema = z.enum(["skill", "invariant", "bot_blueprint"]);
export type SkillDraftKind = z.infer<typeof SkillDraftKindSchema>;

export const SkillDraftStatusSchema = z.enum(["proposed", "approved", "rejected", "applied"]);
export type SkillDraftStatus = z.infer<typeof SkillDraftStatusSchema>;

export const SkillDraftSchema = z.object({
  id: z.string().min(1),
  kind: SkillDraftKindSchema,
  sourceSession: z.string().min(1),
  title: z.string().min(1),
  contentMd: z.string().min(1),
  status: SkillDraftStatusSchema,
  createdAt: z.number().int().positive(),
  reviewedAt: z.number().int().positive().nullable().optional(),
});
export type SkillDraft = z.infer<typeof SkillDraftSchema>;

export const FrictionEntrySchema = z.object({
  symptom: z.string().min(1),
  rootCause: z.string().min(1),
  fix: z.string().min(1),
  sourceSessionId: z.string().min(1),
  suggestedSkillName: z.string().min(1).optional(),
});
export type FrictionEntry = z.infer<typeof FrictionEntrySchema>;

export const InvariantEntrySchema = z.object({
  id: z.string().min(1),
  rule: z.string().min(1),
  verifiedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "verified_at must be YYYY-MM-DD"),
});
export type InvariantEntry = z.infer<typeof InvariantEntrySchema>;

export const SkillIndexEntrySchema = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  description: z.string().min(1),
  path: z.string().min(1),
  source: z.enum(["bot", "global", "external"]).optional(),
  references: z.array(z.string()).optional(),
  referenceCount: z.number().int().nonnegative().optional(),
});
export type SkillIndexEntry = z.infer<typeof SkillIndexEntrySchema>;

export const McpHttpHeaderSchema = z.object({
  name: z.string().min(1),
  value: z.string(),
});
export type McpHttpHeader = z.infer<typeof McpHttpHeaderSchema>;

export const McpServerConfigSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("http"),
    name: z.string().min(1),
    url: z.string().url(),
    headers: z.array(McpHttpHeaderSchema).default([]),
  }),
  z.object({
    type: z.literal("stdio"),
    name: z.string().min(1),
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    env: z.array(McpHttpHeaderSchema).default([]),
  }),
]);
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

export const ControlledToolSpecSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  level: PermissionLevelSchema,
  inputSchema: z.record(z.string(), z.unknown()),
});
export type ControlledToolSpec = z.infer<typeof ControlledToolSpecSchema>;

export const CronJobSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  cronExpr: z.string().min(1),
  /** Optional IANA timezone (e.g. "Asia/Shanghai"); defaults to UTC when omitted. */
  timezone: z.string().min(1).optional(),
  kind: z.enum(["turn", "compaction", "webhook_ping"]),
  botId: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
  cwd: z.string().optional(),
  prompt: z.string().optional(),
  enabled: z.boolean().default(true),
  lastRunAt: z.number().int().nonnegative().nullable().optional(),
  createdAt: z.number().int().positive(),
});
export type CronJob = z.infer<typeof CronJobSchema>;
