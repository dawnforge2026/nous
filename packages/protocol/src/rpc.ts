import { z } from "zod";
import {
  ArchSchema,
  ArtifactRefSchema,
  EffortLevelSchema,
  NodeCapabilitiesSchema,
  PlatformSchema,
} from "./common.js";
import { CanonicalTurnEventSchema } from "./events.js";
import { McpServerConfigSchema } from "./knowledge.js";
import { ApprovalRequestSchema, ApprovalResolutionSchema, PermissionLevelSchema } from "./policy.js";

export const WirePrioritySchema = z.enum(["control", "normal", "stream"]);
export type WirePriority = z.infer<typeof WirePrioritySchema>;

export const ActiveRunReportSchema = z.object({
  runId: z.string().min(1),
  sessionId: z.string().min(1),
  generation: z.number().int().positive(),
  lastEventSeq: z.number().int().nonnegative(),
});
export type ActiveRunReport = z.infer<typeof ActiveRunReportSchema>;

export const NodeRegisterParamsSchema = z.object({
  nodeId: z.string().min(1),
  name: z.string().min(1),
  platform: PlatformSchema,
  arch: ArchSchema,
  capabilities: NodeCapabilitiesSchema,
  allowedRoots: z.array(z.string()).default([]),
  /** Reconnect reconciliation payload: Hub never blindly replays in-flight turns without checking this list. */
  activeRuns: z.array(ActiveRunReportSchema).default([]),
  challengeSignature: z.string().min(1),
});
export type NodeRegisterParams = z.infer<typeof NodeRegisterParamsSchema>;

export const NodeHeartbeatParamsSchema = z.object({
  nodeId: z.string().min(1),
  timestamp: z.number().int().positive(),
  cpuLoadPct: z.number().min(0).max(100).optional(),
  memoryUsedMb: z.number().nonnegative().optional(),
  activeRuns: z.array(ActiveRunReportSchema).default([]),
});
export type NodeHeartbeatParams = z.infer<typeof NodeHeartbeatParamsSchema>;

export const RunTurnParamsSchema = z.object({
  runId: z.string().min(1),
  sessionId: z.string().min(1),
  generation: z.number().int().positive(),
  provider: z.string().min(1),
  model: z.string().min(1),
  effort: EffortLevelSchema.default("medium"),
  nativeSessionRef: z.string().optional(),
  cwd: z.string().min(1),
  systemPrompt: z.string().optional(),
  userPrompt: z.string(),
  artifacts: z.array(ArtifactRefSchema).default([]),
  permissionLevel: PermissionLevelSchema.default("L1"),
  useSandbox: z.boolean().default(true),
  allowedDomains: z.array(z.string()).default([]),
  mcpServers: z.array(McpServerConfigSchema).default([]),
});
export type RunTurnParams = z.infer<typeof RunTurnParamsSchema>;

export const SessionSteerParamsSchema = z.object({
  sessionId: z.string().min(1),
  runId: z.string().min(1),
  generation: z.number().int().positive(),
  text: z.string().min(1),
});
export type SessionSteerParams = z.infer<typeof SessionSteerParamsSchema>;

export const SessionCancelParamsSchema = z.object({
  sessionId: z.string().min(1),
  runId: z.string().min(1).optional(),
  newGeneration: z.number().int().positive(),
  reason: z.string().optional(),
});
export type SessionCancelParams = z.infer<typeof SessionCancelParamsSchema>;

export const SessionEventPushSchema = z.object({
  sessionId: z.string().min(1),
  runId: z.string().min(1),
  generation: z.number().int().positive(),
  seq: z.number().int().nonnegative(),
  event: CanonicalTurnEventSchema,
});
export type SessionEventPush = z.infer<typeof SessionEventPushSchema>;

export const HostExecParamsSchema = z.object({
  execId: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  cwd: z.string().min(1),
  timeoutMs: z.number().int().positive().max(3_600_000).default(120_000),
  useSandbox: z.boolean().default(true),
});
export type HostExecParams = z.infer<typeof HostExecParamsSchema>;

export const WorktreeCheckpointParamsSchema = z.object({
  sessionId: z.string().min(1),
  worktreePath: z.string().min(1),
  turnIndex: z.number().int().nonnegative(),
  maxUntrackedFileBytes: z.number().int().positive().default(10 * 1024 * 1024),
});
export type WorktreeCheckpointParams = z.infer<typeof WorktreeCheckpointParamsSchema>;

export const BrowserStreamAckSchema = z.object({
  sessionId: z.string().min(1),
  seq: z.number().int().nonnegative(),
});
export type BrowserStreamAck = z.infer<typeof BrowserStreamAckSchema>;

export const RpcFrameSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]).optional(),
  priority: WirePrioritySchema.default("normal"),
  method: z.string().min(1),
  params: z.unknown().optional(),
});
export type RpcFrame = z.infer<typeof RpcFrameSchema>;

export const RpcMethodSchemas = {
  "node.register": NodeRegisterParamsSchema,
  "node.heartbeat": NodeHeartbeatParamsSchema,
  "session.run_turn": RunTurnParamsSchema,
  "session.steer": SessionSteerParamsSchema,
  "session.cancel": SessionCancelParamsSchema,
  "session.event": SessionEventPushSchema,
  "policy.approval_request": ApprovalRequestSchema,
  "policy.approval_resolve": ApprovalResolutionSchema,
  "host.exec": HostExecParamsSchema,
  "worktree.checkpoint": WorktreeCheckpointParamsSchema,
  "browser.stream_ack": BrowserStreamAckSchema,
} as const;

export type RpcMethodName = keyof typeof RpcMethodSchemas;
