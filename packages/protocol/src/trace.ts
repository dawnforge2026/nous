import { z } from "zod";
import {
  computeTokenQuadrant,
  SessionEdgeKindSchema,
  SessionStatusSchema,
  TokenQuadrantSchema,
  ToolCategorySchema,
  type TokenQuadrant,
} from "./common.js";
import { ExternalDelegationRecordSchema } from "./federation.js";

export { computeTokenQuadrant, TokenQuadrantSchema, type TokenQuadrant };

export const TaskTraceSessionSchema = z.object({
  sessionId: z.string().min(1),
  botId: z.string().min(1),
  nodeId: z.string().min(1),
  parentSessionId: z.string().nullable(),
  rootSessionId: z.string().min(1),
  logicalLaneId: z.string().min(1),
  edgeKind: SessionEdgeKindSchema,
  generationIndex: z.number().int().positive(),
  title: z.string().nullable(),
  stageTag: z.string().nullable().optional(),
  status: SessionStatusSchema,
  provider: z.string().min(1),
  model: z.string().min(1),
  turnCount: z.number().int().nonnegative(),
  stepCount: z.number().int().nonnegative(),
  peakContextTokens: z.number().int().nonnegative(),
  contextWindowTokens: z.number().int().positive(),
  rolledOverTo: z.string().nullable(),
  forkedFromSessionId: z.string().nullable().optional(),
  forkedAtTurn: z.number().int().nonnegative().nullable().optional(),
  rolloverReason: z.string().nullable().optional(),
  continuityBrief: z.string().nullable().optional(),
  tokens: TokenQuadrantSchema,
  persistedTokens: TokenQuadrantSchema.optional(),
  liveTokens: TokenQuadrantSchema.optional(),
  estimatedCostUsd: z.number().nonnegative().nullable().optional(),
  llmMs: z.number().int().nonnegative(),
  toolMs: z.number().int().nonnegative(),
  approvalWaitMs: z.number().int().nonnegative(),
  hasLiveUsage: z.boolean().optional(),
  createdAt: z.number().int().positive(),
  updatedAt: z.number().int().positive(),
  closedAt: z.number().int().positive().nullable().optional(),
});
export type TaskTraceSession = z.infer<typeof TaskTraceSessionSchema>;

export const TaskTraceBotSchema = z.object({
  botId: z.string().min(1),
  name: z.string().min(1),
  slug: z.string().min(1).optional(),
  nodeId: z.string().min(1),
  nodeName: z.string().min(1).optional(),
  status: SessionStatusSchema,
  sessionCount: z.number().int().nonnegative(),
  rolloverCount: z.number().int().nonnegative(),
  stepCount: z.number().int().nonnegative(),
  llmMs: z.number().int().nonnegative(),
  toolMs: z.number().int().nonnegative(),
  approvalWaitMs: z.number().int().nonnegative(),
  peakContextTokens: z.number().int().nonnegative(),
  contextWindowTokens: z.number().int().positive(),
  tokens: TokenQuadrantSchema,
  estimatedCostUsd: z.number().nonnegative().nullable().optional(),
  knownCostUsd: z.number().nonnegative().nullable().optional(),
  costCoverageRatio: z.number().min(0).max(1).optional(),
  sessions: z.array(TaskTraceSessionSchema),
});
export type TaskTraceBot = z.infer<typeof TaskTraceBotSchema>;

export const TaskTraceEdgeRoundSchema = z.object({
  roundIndex: z.number().int().positive(),
  sessionId: z.string().min(1),
  fromSessionId: z.string().min(1),
  title: z.string().nullable(),
  isContinuation: z.boolean(),
  forkedAtTurn: z.number().int().nonnegative().nullable().optional(),
  createdAt: z.number().int().positive(),
  status: SessionStatusSchema,
});
export type TaskTraceEdgeRound = z.infer<typeof TaskTraceEdgeRoundSchema>;

export const TaskTraceEdgeSchema = z.object({
  fromBotId: z.string().min(1),
  toBotId: z.string().min(1),
  kind: z.enum(["delegation", "fork"]),
  roundCount: z.number().int().nonnegative(),
  reportCount: z.number().int().nonnegative(),
  rounds: z.array(TaskTraceEdgeRoundSchema),
});
export type TaskTraceEdge = z.infer<typeof TaskTraceEdgeSchema>;

export const TaskTraceAnomalyCodeSchema = z.enum([
  "L2_APPROVAL_WAIT",
  "HIGH_ROLLOVER",
  "LONG_TOOL_RUN",
  "SESSION_ERROR",
]);
export type TaskTraceAnomalyCode = z.infer<typeof TaskTraceAnomalyCodeSchema>;

export const TaskTraceAnomalySchema = z.object({
  code: TaskTraceAnomalyCodeSchema,
  sessionId: z.string().min(1),
  botId: z.string().min(1),
  waitMs: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  rolloverCount: z.number().int().nonnegative().optional(),
  toolCategory: ToolCategorySchema.optional(),
  message: z.string().optional(),
  timestamp: z.number().int().positive().optional(),
});
export type TaskTraceAnomaly = z.infer<typeof TaskTraceAnomalySchema>;

export const TaskTraceSummarySchema = z.object({
  botCount: z.number().int().nonnegative(),
  sessionCount: z.number().int().nonnegative(),
  delegationCount: z.number().int().nonnegative(),
  externalDelegationCount: z.number().int().nonnegative().optional(),
  rolloverCount: z.number().int().nonnegative(),
  stepCount: z.number().int().nonnegative(),
  llmMs: z.number().int().nonnegative(),
  toolMs: z.number().int().nonnegative(),
  approvalWaitMs: z.number().int().nonnegative(),
  tokens: TokenQuadrantSchema,
  estimatedCostUsd: z.number().nonnegative().nullable().optional(),
  knownCostUsd: z.number().nonnegative().nullable().optional(),
  costCoverageRatio: z.number().min(0).max(1).optional(),
});
export type TaskTraceSummary = z.infer<typeof TaskTraceSummarySchema>;

export const TaskTraceResponseSchema = z.object({
  rootSessionId: z.string().min(1),
  workstreamId: z.string().min(1).optional(),
  rootSessionIds: z.array(z.string().min(1)).optional(),
  generatedAt: z.number().int().positive(),
  summary: TaskTraceSummarySchema,
  bots: z.array(TaskTraceBotSchema),
  edges: z.array(TaskTraceEdgeSchema),
  anomalies: z.array(TaskTraceAnomalySchema),
  externalDelegations: z.array(ExternalDelegationRecordSchema).default([]),
});
export type TaskTraceResponse = z.infer<typeof TaskTraceResponseSchema>;

export const RolloverChainGenerationSchema = z.object({
  generationIndex: z.number().int().positive(),
  sessionId: z.string().min(1),
  botId: z.string().min(1),
  nodeId: z.string().min(1),
  edgeKind: SessionEdgeKindSchema,
  title: z.string().nullable(),
  status: SessionStatusSchema,
  provider: z.string().min(1),
  model: z.string().min(1),
  turnCount: z.number().int().nonnegative(),
  stepCount: z.number().int().nonnegative(),
  tokens: TokenQuadrantSchema,
  peakContextTokens: z.number().int().nonnegative(),
  contextWindowTokens: z.number().int().positive(),
  rolledOverTo: z.string().nullable(),
  rolloverReason: z.string().nullable(),
  continuityBrief: z.string().nullable(),
  createdAt: z.number().int().positive(),
  updatedAt: z.number().int().positive(),
  closedAt: z.number().int().positive().nullable(),
});
export type RolloverChainGeneration = z.infer<typeof RolloverChainGenerationSchema>;

export const RolloverChainResponseSchema = z.object({
  logicalLaneId: z.string().min(1),
  currentSessionId: z.string().min(1),
  latestSessionId: z.string().min(1),
  rolloverCount: z.number().int().nonnegative(),
  generations: z.array(RolloverChainGenerationSchema),
});
export type RolloverChainResponse = z.infer<typeof RolloverChainResponseSchema>;
