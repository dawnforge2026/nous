import { z } from "zod";
import { BrowserTakeoverRecordSchema } from "./browser.js";
import { SessionSummarySchema } from "./common.js";
import { DecisionRequestRecordSchema } from "./decision.js";
import { SubagentSummaryRecordSchema } from "./events.js";
import { CronJobSchema } from "./knowledge.js";
import { ProviderNativeCapabilitiesSnapshotSchema } from "./native-capabilities.js";
import { ApprovalRiskTierSchema } from "./policy.js";
import { SessionQueueStateSchema } from "./session-queue.js";
import { SessionRaceRecordSchema } from "./session-race.js";
import { RolloverChainResponseSchema } from "./trace.js";

export const SessionContextMeterSchema = z.object({
  usedTokens: z.number().int().nonnegative(),
  windowTokens: z.number().int().positive(),
  pct: z.number().int().min(0).max(100),
  level: z.enum(["normal", "warn", "critical"]),
  unknown: z.boolean(),
});
export type SessionContextMeter = z.infer<typeof SessionContextMeterSchema>;

export const SessionEventRecordSchema = z.object({
  seq: z.number().int().nonnegative(),
  eventId: z.string().min(1),
  sessionId: z.string().min(1),
  turnIndex: z.number().int().nonnegative(),
  generation: z.number().int().positive(),
  kind: z.string().min(1),
  payload: z.unknown(),
  createdAt: z.number().int().nonnegative(),
});
export type SessionEventRecord = z.infer<typeof SessionEventRecordSchema>;

export const PendingApprovalSummarySchema = z.object({
  approvalId: z.string().min(1),
  sessionId: z.string().min(1),
  botId: z.string().min(1),
  nodeId: z.string().min(1),
  sessionTitle: z.string().nullable(),
  toolName: z.string().min(1),
  summary: z.string(),
  commandPreview: z.string().optional(),
  matchedRule: z.string().optional(),
  matchedSnippet: z.string().optional(),
  denyAllowSession: z.boolean().optional(),
  riskTier: ApprovalRiskTierSchema.optional(),
  grantScopeHint: z.string().optional(),
  level: z.string().min(1),
  source: z.string().optional(),
  rawInput: z.unknown().optional(),
  createdAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative().optional(),
});
export type PendingApprovalSummaryDto = z.infer<typeof PendingApprovalSummarySchema>;

export const EnrichedBrowserTakeoverSchema = BrowserTakeoverRecordSchema.extend({
  botName: z.string().optional(),
  sessionTitle: z.string().optional(),
  nodeName: z.string().optional(),
  screenshotUrl: z.string().optional(),
  parentSessionId: z.string().nullable().optional(),
  rootSessionId: z.string().optional(),
  workstreamId: z.string().nullable().optional(),
  delegatedFromBotName: z.string().optional(),
});
export type EnrichedBrowserTakeoverDto = z.infer<typeof EnrichedBrowserTakeoverSchema>;

/**
 * Single-RTT session hydration payload returned by `GET /api/v1/sessions/:id/hydrate`.
 * Combines strictly local SQLite + in-memory snapshots so switching sessions never triggers
 * an 8-12 request fan-out or blocks on slow node-agent RPCs.
 */
export const SessionHydrateResponseSchema = z.object({
  generatedAt: z.number().int().positive(),
  session: SessionSummarySchema,
  contextMeter: SessionContextMeterSchema.nullable(),
  liveText: z.string().optional(),
  liveThinking: z.string().optional(),
  activeTurnStartedAt: z.number().int().positive().nullable().optional(),
  events: z.array(SessionEventRecordSchema),
  subagentSummaries: z.array(SubagentSummaryRecordSchema).default([]),
  hasMoreBefore: z.boolean(),
  earliestSeq: z.number().int().nonnegative().nullable(),
  latestSeq: z.number().int().nonnegative().nullable(),
  rolloverChain: RolloverChainResponseSchema,
  queuedTurns: SessionQueueStateSchema,
  nativeCapabilities: ProviderNativeCapabilitiesSnapshotSchema.nullable(),
  activeWakeups: z.array(CronJobSchema),
  races: z.array(SessionRaceRecordSchema),
  pendingApprovals: z.array(PendingApprovalSummarySchema),
  pendingDecisions: z.array(DecisionRequestRecordSchema),
  pendingTakeovers: z.array(EnrichedBrowserTakeoverSchema),
});
export type SessionHydrateResponse = z.infer<typeof SessionHydrateResponseSchema>;
