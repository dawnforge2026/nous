import { z } from "zod";
import { PermissionLevelSchema } from "./policy.js";

export const SkillDraftKindSchema = z.enum(["skill", "invariant", "bot_blueprint"]);
export type SkillDraftKind = z.infer<typeof SkillDraftKindSchema>;

export const SkillDraftStatusSchema = z.enum(["proposed", "approved", "rejected", "applied"]);
export type SkillDraftStatus = z.infer<typeof SkillDraftStatusSchema>;

export const SkillDraftSourceKindSchema = z.enum([
  "manual",
  "explicit_friction",
  "trajectory_distill",
]);
export type SkillDraftSourceKind = z.infer<typeof SkillDraftSourceKindSchema>;

export const SkillDraftSchema = z.object({
  id: z.string().min(1),
  kind: SkillDraftKindSchema,
  sourceSession: z.string().min(1),
  title: z.string().min(1),
  contentMd: z.string().min(1),
  status: SkillDraftStatusSchema,
  sourceKind: SkillDraftSourceKindSchema.optional(),
  anomalyId: z.string().min(1).nullable().optional(),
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

export const MCP_TOOL_GROUPS = [
  "core",
  "delegation",
  "workstream",
  "git",
  "browser",
  "computer",
  "channel",
  "scheduling",
  "decisions",
  "lifecycle",
] as const;

export const McpToolGroupSchema = z.enum(MCP_TOOL_GROUPS);
export type McpToolGroup = z.infer<typeof McpToolGroupSchema>;

/**
 * Privileged opt-in MCP tool groups that are NEVER enabled by default, NEVER included
 * in legacy `null` sessions, and NEVER included in standard role presets (including `all`).
 * Bots must explicitly include these group names in `toolGroups` to opt in.
 */
export const OPT_IN_MCP_TOOL_GROUPS = ["lifecycle"] as const satisfies readonly McpToolGroup[];

/**
 * Standard MCP tool groups enabled by default (and by the `all` preset) for regular bots.
 */
export const DEFAULT_MCP_TOOL_GROUPS = [
  "core",
  "delegation",
  "workstream",
  "git",
  "browser",
  "computer",
  "channel",
  "scheduling",
  "decisions",
] as const satisfies readonly McpToolGroup[];

export function isOptInMcpToolGroup(group: McpToolGroup): boolean {
  return (OPT_IN_MCP_TOOL_GROUPS as readonly McpToolGroup[]).includes(group);
}

export const MCP_TOOL_GROUP_PRESETS = {
  all: [...DEFAULT_MCP_TOOL_GROUPS],
  coordinator: ["core", "delegation", "workstream", "channel", "scheduling", "decisions"],
  coder: ["core", "workstream", "git", "scheduling", "decisions"],
  "ops-cua": ["core", "browser", "computer", "channel", "scheduling", "decisions"],
  readonly: ["core"],
} as const satisfies Record<string, readonly McpToolGroup[]>;

export type McpToolGroupPresetName = keyof typeof MCP_TOOL_GROUP_PRESETS;

/**
 * Expands a list of MCP tool group names or role preset names (`all`, `coordinator`,
 * `coder`, `ops-cua`, `readonly`) into a deterministic, deduplicated, ASCII-sorted list.
 * Throws if any token is unrecognized.
 */
export function resolveToolGroupsInput(tokens: readonly string[]): McpToolGroup[] {
  const out = new Set<McpToolGroup>();
  for (const raw of tokens) {
    const clean = raw.trim().toLowerCase();
    if (!clean) continue;
    if (Object.prototype.hasOwnProperty.call(MCP_TOOL_GROUP_PRESETS, clean)) {
      const preset = MCP_TOOL_GROUP_PRESETS[clean as McpToolGroupPresetName];
      for (const g of preset) out.add(g);
      continue;
    }
    const parsed = McpToolGroupSchema.safeParse(clean);
    if (!parsed.success) {
      throw new Error(
        `Invalid MCP tool group or preset "${raw}". Valid groups: ${MCP_TOOL_GROUPS.join(", ")}; presets: ${Object.keys(MCP_TOOL_GROUP_PRESETS).join(", ")}`,
      );
    }
    out.add(parsed.data);
  }
  return [...out].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export const ControlledToolSpecSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  level: PermissionLevelSchema,
  group: McpToolGroupSchema.optional(),
  inputSchema: z.record(z.string(), z.unknown()),
});
export type ControlledToolSpec = z.infer<typeof ControlledToolSpecSchema>;

export const CronScheduleModeSchema = z.enum(["recurring", "once"]);
export type CronScheduleMode = z.infer<typeof CronScheduleModeSchema>;

export const CronJobSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  scheduleMode: CronScheduleModeSchema.default("recurring"),
  cronExpr: z.string(),
  /** Optional IANA timezone (e.g. "Asia/Shanghai"); defaults to UTC when omitted. */
  timezone: z.string().min(1).optional(),
  /** Epoch milliseconds when a `scheduleMode: "once"` wakeup is scheduled to fire. */
  runAt: z.number().int().positive().nullable().optional(),
  /** When true, remove a `scheduleMode: "once"` row automatically upon firing. */
  autoDelete: z.boolean().default(false),
  /** Epoch milliseconds when a `scheduleMode: "once"` wakeup actually fired. */
  firedAt: z.number().int().positive().nullable().optional(),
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

export const ScheduleWakeupInputSchema = z
  .object({
    delaySeconds: z.number().finite().min(10).max(604_800).optional(),
    runAt: z.string().trim().min(1).optional(),
    prompt: z.string().trim().min(1).max(16_384),
    title: z.string().trim().min(1).max(120).optional(),
    targetSessionId: z.string().trim().min(1).optional(),
    autoDelete: z.boolean().optional(),
  })
  .refine(
    (val) => {
      const hasDelay = val.delaySeconds !== undefined;
      const hasRunAt = val.runAt !== undefined;
      return hasDelay !== hasRunAt;
    },
    { message: "Exactly one of delaySeconds (10..604800) or runAt (ISO-8601) must be provided" },
  );
export type ScheduleWakeupInput = z.infer<typeof ScheduleWakeupInputSchema>;

export const SKILL_SLUG_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const KnowledgeFileScopeSchema = z.enum(["bot", "global", "external"]);
export type KnowledgeFileScope = z.infer<typeof KnowledgeFileScopeSchema>;

export const KnowledgeFileKindSchema = z.enum(["soul", "invariants", "skill", "reference"]);
export type KnowledgeFileKind = z.infer<typeof KnowledgeFileKindSchema>;

export const KnowledgeFileNodeSchema = z.object({
  path: z.string().min(1),
  name: z.string().min(1),
  kind: KnowledgeFileKindSchema,
  scope: KnowledgeFileScopeSchema,
  exists: z.boolean(),
  editable: z.boolean(),
  deletable: z.boolean(),
  byteSize: z.number().int().nonnegative().optional(),
  description: z.string().optional(),
});
export type KnowledgeFileNode = z.infer<typeof KnowledgeFileNodeSchema>;

export const KnowledgeCommitSummarySchema = z.object({
  oid: z.string().min(7),
  shortOid: z.string().min(7),
  subject: z.string(),
  authoredAt: z.string().optional(),
});
export type KnowledgeCommitSummary = z.infer<typeof KnowledgeCommitSummarySchema>;

export const InvariantsBudgetSchema = z.object({
  lineCount: z.number().int().nonnegative(),
  maxLines: z.number().int().positive(),
  byteSize: z.number().int().nonnegative(),
  maxBytes: z.number().int().positive(),
});
export type InvariantsBudget = z.infer<typeof InvariantsBudgetSchema>;

export const KnowledgeTreeResponseSchema = z.object({
  botSlug: z.string().min(1).optional(),
  files: z.array(KnowledgeFileNodeSchema),
  globalFiles: z.array(KnowledgeFileNodeSchema),
  externalSkills: z.array(KnowledgeFileNodeSchema).default([]),
  invariantsBudget: InvariantsBudgetSchema.optional(),
  globalInvariantsBudget: InvariantsBudgetSchema.optional(),
});
export type KnowledgeTreeResponse = z.infer<typeof KnowledgeTreeResponseSchema>;

export const KnowledgeFileReadResultSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
  exists: z.boolean(),
  scope: KnowledgeFileScopeSchema,
  kind: KnowledgeFileKindSchema,
  editable: z.boolean(),
  deletable: z.boolean(),
  commits: z.array(KnowledgeCommitSummarySchema),
});
export type KnowledgeFileReadResult = z.infer<typeof KnowledgeFileReadResultSchema>;

export const KnowledgeFileWriteInputSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
  commitMessage: z.string().max(200).optional(),
  confirmGlobal: z.boolean().optional(),
});
export type KnowledgeFileWriteInput = z.infer<typeof KnowledgeFileWriteInputSchema>;

export const KnowledgeFileWriteResultSchema = z.object({
  path: z.string().min(1),
  commitOid: z.string().min(7),
  byteSize: z.number().int().nonnegative(),
  changed: z.boolean(),
});
export type KnowledgeFileWriteResult = z.infer<typeof KnowledgeFileWriteResultSchema>;

export const KNOWLEDGE_COMMIT_SHA_REGEX = /^[0-9a-fA-F]{7,40}$/;

export const KnowledgeHistoryEntrySchema = z.object({
  sha: z.string().regex(KNOWLEDGE_COMMIT_SHA_REGEX),
  shortSha: z.string().min(7),
  message: z.string(),
  authorName: z.string(),
  authoredAtMs: z.number().int().nonnegative(),
  filesChanged: z.array(z.string()),
});
export type KnowledgeHistoryEntry = z.infer<typeof KnowledgeHistoryEntrySchema>;

export const KnowledgeHistoryResponseSchema = z.object({
  commits: z.array(KnowledgeHistoryEntrySchema),
});
export type KnowledgeHistoryResponse = z.infer<typeof KnowledgeHistoryResponseSchema>;

export const KnowledgeCommitDiffSchema = z.object({
  sha: z.string().regex(KNOWLEDGE_COMMIT_SHA_REGEX),
  shortSha: z.string().min(7),
  message: z.string(),
  authorName: z.string(),
  authoredAtMs: z.number().int().nonnegative(),
  diff: z.string(),
  filesChanged: z.array(z.string()),
  truncated: z.boolean().optional(),
});
export type KnowledgeCommitDiff = z.infer<typeof KnowledgeCommitDiffSchema>;

export const KnowledgeRevertInputSchema = z
  .object({
    sha: z.string().min(1).optional(),
    commitOid: z.string().min(1).optional(),
    authorName: z.string().trim().min(1).max(120).optional(),
  })
  .refine((v) => Boolean((v.sha ?? v.commitOid)?.trim()), {
    message: "sha (or commitOid) is required",
  });
export type KnowledgeRevertInput = z.infer<typeof KnowledgeRevertInputSchema>;

export const KnowledgeRevertResultSchema = z.object({
  ok: z.literal(true),
  revertedSha: z.string().regex(KNOWLEDGE_COMMIT_SHA_REGEX),
  newCommitSha: z.string().regex(KNOWLEDGE_COMMIT_SHA_REGEX),
  commitOid: z.string().regex(KNOWLEDGE_COMMIT_SHA_REGEX),
  message: z.string(),
});
export type KnowledgeRevertResult = z.infer<typeof KnowledgeRevertResultSchema>;

export const KnowledgeInvalidSkillDiagnosticSchema = z.object({
  scope: z.string().min(1),
  path: z.string().min(1),
  errorCode: z.string().min(1),
  message: z.string().min(1),
});
export type KnowledgeInvalidSkillDiagnostic = z.infer<
  typeof KnowledgeInvalidSkillDiagnosticSchema
>;

export const KnowledgeShadowedSkillDiagnosticSchema = z.object({
  name: z.string().min(1),
  winnerScope: z.string().min(1),
  shadowedScope: z.string().min(1),
});
export type KnowledgeShadowedSkillDiagnostic = z.infer<
  typeof KnowledgeShadowedSkillDiagnosticSchema
>;

export const KnowledgeStaleInvariantDiagnosticSchema = z.object({
  scope: z.string().min(1),
  id: z.string().min(1),
  verifiedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  ageDays: z.number().int().nonnegative(),
  text: z.string(),
});
export type KnowledgeStaleInvariantDiagnostic = z.infer<
  typeof KnowledgeStaleInvariantDiagnosticSchema
>;

export const KnowledgeDiagnosticsResultSchema = z.object({
  invalidSkills: z.array(KnowledgeInvalidSkillDiagnosticSchema),
  shadowedSkills: z.array(KnowledgeShadowedSkillDiagnosticSchema),
  staleInvariants: z.array(KnowledgeStaleInvariantDiagnosticSchema),
  totalSkills: z.number().int().nonnegative(),
  totalInvariants: z.number().int().nonnegative(),
  healthy: z.boolean(),
  staleInvariantDays: z.number().int().positive().optional(),
});
export type KnowledgeDiagnosticsResult = z.infer<typeof KnowledgeDiagnosticsResultSchema>;

export const KnowledgeVerifyInvariantInputSchema = z.object({
  scope: z.string().trim().min(1),
  invariantId: z.string().trim().min(1),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD")
    .optional(),
});
export type KnowledgeVerifyInvariantInput = z.infer<typeof KnowledgeVerifyInvariantInputSchema>;

export const KnowledgeVerifyInvariantResultSchema = z.object({
  ok: z.literal(true),
  scope: z.string().min(1),
  invariantId: z.string().min(1),
  verifiedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  path: z.string().min(1),
  commitOid: z.string().min(7),
  changed: z.boolean(),
});
export type KnowledgeVerifyInvariantResult = z.infer<typeof KnowledgeVerifyInvariantResultSchema>;


