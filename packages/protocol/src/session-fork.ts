import { z } from "zod";
import {
  CowStrategySchema,
  EffortLevelSchema,
  SessionRecordSchema,
} from "./common.js";
import { McpServerConfigSchema } from "./knowledge.js";
import {
  AcpPermissionPolicySchema,
  PermissionLevelSchema,
  SessionPermissionModeSchema,
} from "./policy.js";
import { WorktreeRecordSchema } from "./workstream.js";

export const SessionForkStrategySchema = z.enum(["native_acp", "continuity_brief"]);
export type SessionForkStrategy = z.infer<typeof SessionForkStrategySchema>;

export const SessionForkRequestSchema = z.object({
  atTurn: z.number().int().nonnegative().optional(),
  title: z.string().trim().min(1).max(200).optional(),
  cloneWorktree: z.boolean().default(false),
  newBranch: z.string().trim().min(1).max(120).optional(),
  targetWorktreePath: z.string().trim().min(1).optional(),
  includeUncommitted: z.boolean().default(true),
  provider: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).optional(),
  effort: EffortLevelSchema.optional(),
});
export type SessionForkRequest = z.infer<typeof SessionForkRequestSchema>;

export const SessionForkRpcParamsSchema = z.object({
  provider: z.string().min(1),
  cwd: z.string().min(1),
  targetCwd: z.string().min(1).optional(),
  nativeSessionRef: z.string().min(1).optional(),
  atTurn: z.number().int().nonnegative().optional(),
  currentTurn: z.number().int().nonnegative().optional(),
  systemPrompt: z.string().optional(),
  permissionLevel: PermissionLevelSchema.optional(),
  permissionMode: SessionPermissionModeSchema.optional(),
  acpPermissionPolicy: AcpPermissionPolicySchema.optional(),
  useSandbox: z.boolean().default(false),
  allowedDomains: z.array(z.string()).default([]),
  mcpServers: z.array(McpServerConfigSchema).default([]),
});
export type SessionForkRpcParams = z.infer<typeof SessionForkRpcParamsSchema>;

export const SessionForkRpcResultSchema = z.object({
  strategy: SessionForkStrategySchema,
  nativeSessionRef: z.string().min(1).nullable(),
  reason: z.string().optional(),
});
export type SessionForkRpcResult = z.infer<typeof SessionForkRpcResultSchema>;

export const WorktreeCloneCowParamsSchema = z.object({
  repoPath: z.string().min(1).optional(),
  sourceWorktreePath: z.string().min(1),
  targetWorktreePath: z.string().min(1).optional(),
  branch: z.string().min(1),
  baseRef: z.string().min(1).optional(),
  checkpointRef: z.string().min(1).optional(),
  includeUncommitted: z.boolean().default(true),
  includePaths: z.array(z.string().min(1)).optional(),
  copyCheckpointsFromSessionId: z.string().min(1).optional(),
  copyCheckpointsToSessionId: z.string().min(1).optional(),
  copyCheckpointsUpToTurn: z.number().int().nonnegative().optional(),
});
export type WorktreeCloneCowParams = z.infer<typeof WorktreeCloneCowParamsSchema>;

export const WorktreeCloneCowMaterializedModeSchema = z.enum([
  "checkpoint",
  "working_tree",
  "clean_head",
]);
export type WorktreeCloneCowMaterializedMode = z.infer<
  typeof WorktreeCloneCowMaterializedModeSchema
>;

export const WorktreeCloneCowResultSchema = z.object({
  repoPath: z.string().min(1),
  sourceWorktreePath: z.string().min(1),
  worktreePath: z.string().min(1),
  branch: z.string().min(1),
  baseRef: z.string().min(1),
  headOid: z.string().min(7),
  cowStrategy: CowStrategySchema,
  copiedIncludes: z.array(z.string()),
  materializedMode: WorktreeCloneCowMaterializedModeSchema,
  copiedCheckpoints: z.number().int().nonnegative().default(0),
});
export type WorktreeCloneCowResult = z.infer<typeof WorktreeCloneCowResultSchema>;

export const WorktreeCopyCheckpointsParamsSchema = z.object({
  repoPath: z.string().min(1),
  fromSessionId: z.string().min(1),
  toSessionId: z.string().min(1),
  upToTurn: z.number().int().nonnegative(),
});
export type WorktreeCopyCheckpointsParams = z.infer<
  typeof WorktreeCopyCheckpointsParamsSchema
>;

export const SessionForkResponseSchema = z.object({
  session: SessionRecordSchema,
  worktree: WorktreeRecordSchema.optional(),
  worktreeInfo: WorktreeCloneCowResultSchema.optional(),
  strategy: SessionForkStrategySchema,
  copiedTurns: z.number().int().nonnegative(),
  copiedCheckpoints: z.number().int().nonnegative(),
});
export type SessionForkResponse = z.infer<typeof SessionForkResponseSchema>;
