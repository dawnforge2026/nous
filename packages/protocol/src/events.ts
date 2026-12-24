import { z } from "zod";
import {
  ArtifactRefSchema,
  EffortLevelSchema,
  PlanEntrySchema,
  SessionPlanSourceSchema,
} from "./common.js";

/**
 * Ephemeral high-frequency streaming deltas (EventBus / WS only — NEVER persisted per-chunk in SQLite).
 */
export const EphemeralDeltaEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text_delta"), text: z.string() }),
  z.object({ type: z.literal("thinking_delta"), text: z.string() }),
]);
export type EphemeralDeltaEvent = z.infer<typeof EphemeralDeltaEventSchema>;

export const TurnUsageEventSchema = z.object({
  type: z.literal("usage"),
  /** Canonical total input tokens (inclusive of cachedTokens). */
  inputTokens: z.number().int().nonnegative(),
  /** Optional uncached/incremental input tokens (inputTokens - cachedTokens). */
  uncachedInputTokens: z.number().int().nonnegative().optional(),
  cachedTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  /** Optional single-call peak context occupancy tokens within the turn (preferred for rollover ratio). */
  peakContextTokens: z.number().int().nonnegative().optional(),
});
export type TurnUsageEvent = z.infer<typeof TurnUsageEventSchema>;

export const PlanUpdateEventSchema = z.object({
  type: z.literal("plan_update"),
  planId: z.string().optional(),
  entries: z.array(PlanEntrySchema).max(64),
  markdown: z.string().max(16_384).optional(),
  removed: z.boolean().optional(),
  source: SessionPlanSourceSchema.optional(),
});
export type PlanUpdateEvent = z.infer<typeof PlanUpdateEventSchema>;

/**
 * Durable canonical turn events (persisted in SQLite `session_events`).
 */
export const CanonicalTurnEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text_delta"), text: z.string() }),
  z.object({ type: z.literal("thinking_delta"), text: z.string() }),
  z.object({
    type: z.literal("tool_start"),
    callId: z.string().min(1),
    name: z.string().min(1),
    input: z.unknown(),
  }),
  z.object({
    type: z.literal("tool_end"),
    callId: z.string().min(1),
    output: z.string(),
    isError: z.boolean(),
    durationMs: z.number().int().nonnegative(),
  }),
  TurnUsageEventSchema,
  PlanUpdateEventSchema,
  z.object({
    type: z.literal("model_switch"),
    fromProvider: z.string(),
    toProvider: z.string(),
    model: z.string(),
    effort: EffortLevelSchema,
  }),
  z.object({
    type: z.literal("checkpoint"),
    turnIndex: z.number().int().nonnegative(),
    refName: z.string().min(1),
    commitOid: z.string().min(7),
    prevRefName: z.string().min(1).optional(),
    filesChanged: z.number().int().nonnegative().optional(),
    additions: z.number().int().nonnegative().optional(),
    deletions: z.number().int().nonnegative().optional(),
    skippedUnchanged: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("done"),
    finalText: z.string(),
    nativeSessionRef: z.string().optional(),
    artifacts: z.array(ArtifactRefSchema).optional(),
    /** Optional capped final reasoning summary persisted once at turn completion (never chunk-by-chunk). */
    thinkingText: z.string().max(16_384).optional(),
    thinkingDurationMs: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("error"),
    code: z.string().min(1),
    message: z.string(),
    retryable: z.boolean(),
  }),
]);
export type CanonicalTurnEvent = z.infer<typeof CanonicalTurnEventSchema>;

export const PersistedEventEnvelopeSchema = z.object({
  eventId: z.string().min(1),
  sessionId: z.string().min(1),
  runId: z.string().min(1),
  turnIndex: z.number().int().nonnegative(),
  generation: z.number().int().positive(),
  event: CanonicalTurnEventSchema,
  createdAt: z.number().int().positive(),
});
export type PersistedEventEnvelope = z.infer<typeof PersistedEventEnvelopeSchema>;
