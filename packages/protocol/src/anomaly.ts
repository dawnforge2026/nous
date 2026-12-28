import { z } from "zod";
import { SkillDraftSchema } from "./knowledge.js";

/**
 * 9 generic open-source AgentOps anti-pattern kinds detected natively from Hub SQLite telemetry.
 * Strictly platform-agnostic (zero proprietary or domain-specific heuristics).
 */
export const AGENT_ANOMALY_KINDS = [
  "TOOL_ERROR_LOOP",
  "TOOL_THRASHING",
  "CACHE_COLLAPSE",
  "TOKEN_BURN_SPIKE",
  "FAILOVER_STORM",
  "HIGH_ROLLOVER",
  "LONG_TOOL_RUN",
  "L2_APPROVAL_WAIT",
  "STALLED_RUN",
] as const;

export const AgentAnomalyKindSchema = z.enum(AGENT_ANOMALY_KINDS);
export type AgentAnomalyKind = z.infer<typeof AgentAnomalyKindSchema>;

export const AgentAnomalySeveritySchema = z.enum(["info", "warning", "critical"]);
export type AgentAnomalySeverity = z.infer<typeof AgentAnomalySeveritySchema>;

export const AgentAnomalyStatusSchema = z.enum(["open", "acknowledged", "resolved", "dismissed"]);
export type AgentAnomalyStatus = z.infer<typeof AgentAnomalyStatusSchema>;

export const AgentAnomalySchema = z.object({
  id: z.string().min(1),
  kind: AgentAnomalyKindSchema,
  severity: AgentAnomalySeveritySchema,
  status: AgentAnomalyStatusSchema,
  sessionId: z.string().min(1),
  botId: z.string().min(1),
  rootSessionId: z.string().min(1).nullable().optional(),
  fingerprint: z.string().min(1),
  title: z.string().min(1),
  summary: z.string().min(1),
  evidence: z.record(z.string(), z.unknown()).default({}),
  occurrenceCount: z.number().int().positive(),
  firstSeenAt: z.number().int().positive(),
  lastSeenAt: z.number().int().positive(),
  resolvedAt: z.number().int().positive().nullable().optional(),
  alertedAt: z.number().int().positive().nullable().optional(),
});
export type AgentAnomaly = z.infer<typeof AgentAnomalySchema>;

export const AgentAnomalySummarySchema = z.object({
  windowHours: z.number().positive().optional(),
  total: z.number().int().nonnegative(),
  open: z.number().int().nonnegative(),
  byStatus: z.record(z.string(), z.number().int().nonnegative()),
  bySeverity: z.record(z.string(), z.number().int().nonnegative()),
  byKind: z.record(z.string(), z.number().int().nonnegative()),
  openBySeverity: z.record(z.string(), z.number().int().nonnegative()).optional(),
  openByKind: z.record(z.string(), z.number().int().nonnegative()).optional(),
});
export type AgentAnomalySummary = z.infer<typeof AgentAnomalySummarySchema>;

export const AgentAnomalyThresholdsSchema = z.object({
  toolErrorLoopConsecutive: z.number().int().min(2).default(3),
  toolErrorLoopWindowCalls: z.number().int().min(3).default(6),
  toolErrorLoopWindowErrors: z.number().int().min(2).default(4),
  toolThrashingMinCalls: z.number().int().min(4).default(12),
  toolThrashingMaxUniqueTargetRatio: z.number().min(0.05).max(0.95).default(0.35),
  cacheCollapseMinInputTokens: z.number().int().min(1000).default(20_000),
  cacheCollapseRatioThreshold: z.number().min(0.01).max(0.9).default(0.25),
  cacheCollapseConsecutiveTurns: z.number().int().min(1).default(2),
  cacheCollapseBaselineDropDelta: z.number().min(0.05).max(0.95).default(0.4),
  tokenBurnSpikeMultiplier: z.number().min(1.2).default(2.5),
  tokenBurnSpikeAbsoluteUncached: z.number().int().min(10_000).default(150_000),
  failoverStormMinEvents: z.number().int().min(2).default(3),
  failoverStormWindowMs: z.number().int().min(60_000).default(15 * 60_000),
  highRolloverMinCount: z.number().int().min(2).default(3),
  highRolloverWindowMs: z.number().int().min(60_000).default(24 * 60 * 60_000),
  longToolRunMs: z.number().int().min(1000).default(180_000),
  l2ApprovalWaitMs: z.number().int().min(1000).default(300_000),
  stalledRunMs: z.number().int().min(1000).default(300_000),
});
export type AgentAnomalyThresholds = z.infer<typeof AgentAnomalyThresholdsSchema>;

export const AgentAnomalyScanInputSchema = z.object({
  sessionId: z.string().trim().min(1).optional(),
  botId: z.string().trim().min(1).optional(),
  windowHours: z.number().finite().positive().max(24 * 90).optional(),
  limitSessions: z.number().int().min(1).max(1000).optional(),
  autoDistill: z.boolean().optional(),
  thresholds: AgentAnomalyThresholdsSchema.partial().optional(),
});
export type AgentAnomalyScanInput = z.infer<typeof AgentAnomalyScanInputSchema>;

export const AgentAnomalyStatusUpdateInputSchema = z.object({
  status: AgentAnomalyStatusSchema,
});
export type AgentAnomalyStatusUpdateInput = z.infer<typeof AgentAnomalyStatusUpdateInputSchema>;

export const AgentAnomalyListResponseSchema = z.object({
  generatedAt: z.number().int().positive(),
  anomalies: z.array(AgentAnomalySchema),
  summary: AgentAnomalySummarySchema,
});
export type AgentAnomalyListResponse = z.infer<typeof AgentAnomalyListResponseSchema>;

export const TrajectoryDistillInputSchema = z.object({
  anomalyId: z.string().trim().min(1).optional(),
  maxDrafts: z.number().int().min(1).max(10).optional(),
  dedupThreshold: z.number().min(0.1).max(1).optional(),
  turnIndex: z.number().int().nonnegative().optional(),
});
export type TrajectoryDistillInput = z.infer<typeof TrajectoryDistillInputSchema>;

export const TrajectoryDistillSkipReasonSchema = z.enum([
  "duplicate_pending_draft",
  "forbidden_l0",
  "no_recovery_arc",
]);
export type TrajectoryDistillSkipReason = z.infer<typeof TrajectoryDistillSkipReasonSchema>;

export const TrajectoryDistillSkippedItemSchema = z.object({
  reason: TrajectoryDistillSkipReasonSchema,
  matchedName: z.string().optional(),
  similarity: z.number().optional(),
  detail: z.string().optional(),
});
export type TrajectoryDistillSkippedItem = z.infer<typeof TrajectoryDistillSkippedItemSchema>;

export const TrajectoryDistillResponseSchema = z.object({
  sessionId: z.string().min(1),
  anomalyId: z.string().min(1).nullable().optional(),
  arcsDetected: z.number().int().nonnegative(),
  createdDrafts: z.array(SkillDraftSchema),
  skipped: z.array(TrajectoryDistillSkippedItemSchema),
});
export type TrajectoryDistillResponse = z.infer<typeof TrajectoryDistillResponseSchema>;
