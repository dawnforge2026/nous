import { z } from "zod";
import {
  SessionEdgeKindSchema,
  SessionStatusSchema,
  ToolCategorySchema,
} from "./common.js";
import { ExternalDelegationRecordSchema } from "./federation.js";

/**
 * Four-quadrant token accounting plus billing-equivalent weighted cost units:
 * `weightedCostUnits = Math.round(uncachedInput * 1.0 + cachedInput * 0.1 + output * 4.0)`.
 */
export const TokenQuadrantSchema = z.object({
  grossInput: z.number().int().nonnegative(),
  cachedInput: z.number().int().nonnegative(),
  uncachedInput: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  weightedCostUnits: z.number().int().nonnegative(),
});
export type TokenQuadrant = z.infer<typeof TokenQuadrantSchema>;

export function computeTokenQuadrant(input: {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
}): TokenQuadrant {
  const rawIn = Math.max(0, Math.trunc(Number.isFinite(input.inputTokens) ? input.inputTokens : 0));
  const cachedInput = Math.max(0, Math.trunc(Number.isFinite(input.cachedTokens) ? input.cachedTokens : 0));
  const output = Math.max(0, Math.trunc(Number.isFinite(input.outputTokens) ? input.outputTokens : 0));
  // Preserve pre-v0.5.4 compatibility where cached > input meant input stored uncached tokens
  const grossInput = cachedInput > rawIn ? rawIn + cachedInput : rawIn;
  const uncachedInput = Math.max(0, grossInput - cachedInput);
  const weightedCostUnits = Math.round(uncachedInput * 1.0 + cachedInput * 0.1 + output * 4.0);
  return {
    grossInput,
    cachedInput,
    uncachedInput,
    output,
    weightedCostUnits,
  };
}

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
  rolloverCount: z.number().int().nonnegative(),
  stepCount: z.number().int().nonnegative(),
  llmMs: z.number().int().nonnegative(),
  toolMs: z.number().int().nonnegative(),
  approvalWaitMs: z.number().int().nonnegative(),
  tokens: TokenQuadrantSchema,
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
