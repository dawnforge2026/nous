import { z } from "zod";

export const PermissionLevelSchema = z.enum(["L0", "L1", "L2"]);
export type PermissionLevel = z.infer<typeof PermissionLevelSchema>;

export const AcpPermissionPolicySchema = z.enum(["auto_l1", "strict_ask", "bypass"]);
export type AcpPermissionPolicy = z.infer<typeof AcpPermissionPolicySchema>;

export const ApprovalDecisionSchema = z.enum(["allow_once", "allow_session", "reject"]);
export type ApprovalDecision = z.infer<typeof ApprovalDecisionSchema>;

export const ApprovalSourceSchema = z.enum(["acp_permission_request", "hub_controlled_tool"]);
export type ApprovalSource = z.infer<typeof ApprovalSourceSchema>;

export const ApprovalRequestSchema = z.object({
  approvalId: z.string().min(1),
  sessionId: z.string().min(1),
  runId: z.string().min(1),
  generation: z.number().int().positive(),
  source: ApprovalSourceSchema,
  level: PermissionLevelSchema,
  toolName: z.string().min(1),
  summary: z.string().min(1),
  commandPreview: z.string().optional(),
  /** Specific policy rule name or pattern that triggered this approval request. */
  matchedRule: z.string().min(1).optional(),
  /** Specific command or script line snippet matching `matchedRule`. */
  matchedSnippet: z.string().min(1).optional(),
  rawInput: z.unknown().optional(),
  createdAt: z.number().int().positive(),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;

export const ApprovalRecordSchema = z.object({
  approvalId: z.string().min(1),
  sessionId: z.string().min(1),
  botId: z.string().min(1),
  nodeId: z.string().min(1),
  sessionTitle: z.string().nullable(),
  toolName: z.string().min(1),
  summary: z.string(),
  commandPreview: z.string().optional(),
  matchedRule: z.string().min(1).optional(),
  matchedSnippet: z.string().min(1).optional(),
  level: z.string().min(1),
  source: z.string().optional(),
  rawInput: z.unknown().optional(),
  createdAt: z.number().int().positive(),
});
export type ApprovalRecord = z.infer<typeof ApprovalRecordSchema>;

export const ApprovalResolutionSchema = z.object({
  approvalId: z.string().min(1),
  sessionId: z.string().min(1),
  generation: z.number().int().positive(),
  decision: ApprovalDecisionSchema,
  resolvedBy: z.string().min(1),
  reason: z.string().optional(),
  resolvedAt: z.number().int().positive(),
});
export type ApprovalResolution = z.infer<typeof ApprovalResolutionSchema>;

export const PolicyConfigSchema = z.object({
  defaultLevel: PermissionLevelSchema.default("L1"),
  nonOwnerMode: z.enum(["ignore", "read_only_l0"]).default("ignore"),
  maxDelegationDepth: z.number().int().min(0).max(10).default(3),
  tokenBudgetPerRoot: z.number().int().nonnegative().default(10_000_000),
  allowedDomains: z.array(z.string()).default([]),
  l2CommandPatterns: z
    .array(z.string())
    .default(["git push", "git reset --hard", "rm -rf", "sudo "]),
});
export type PolicyConfig = z.infer<typeof PolicyConfigSchema>;
