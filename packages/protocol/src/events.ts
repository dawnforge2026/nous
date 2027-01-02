import { z } from "zod";
import { CollabRoomTurnEventSchema } from "./collab-room.js";
import {
  ArtifactRefSchema,
  EffortLevelSchema,
  ParentWakeupModeSchema,
  PlanEntrySchema,
  SessionContextModeSchema,
  SessionPlanSourceSchema,
  SessionSourceSchema,
  ToolCategorySchema,
} from "./common.js";
import {
  AcpExtensionEventPayloadSchema,
  FailoverErrorClassSchema,
  ProviderFailoverEventPayloadSchema,
} from "./failover.js";
import { SessionCompletionCallbackInputSchema } from "./federation.js";
import { McpServerConfigSchema } from "./knowledge.js";
import {
  ProviderCapabilityModelOptionSchema,
  ProviderExtraConfigOptionSchema,
  ProviderModeSchema,
  ProviderSlashCommandSchema,
  SessionNativeGoalStateSchema,
} from "./native-capabilities.js";
import {
  AcpPermissionPolicySchema,
  PermissionLevelSchema,
  SessionPermissionModeSchema,
} from "./policy.js";

/**
 * Ephemeral live mid-turn step usage update (EventBus / WS only — NEVER persisted per-step in SQLite).
 */
export const StepUsageEventSchema = z.object({
  type: z.literal("step_usage"),
  /** Cumulative or incremental gross input tokens (inclusive of cachedTokens). */
  inputTokens: z.number().int().nonnegative(),
  cachedTokens: z.number().int().nonnegative(),
  uncachedInputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  /** Single-call context window occupancy for the latest model step. */
  currentContextTokens: z.number().int().nonnegative(),
  /** Optional provider-reported or catalog-estimated USD cost for the step/turn. */
  costUsd: z.number().nonnegative().optional(),
  turnIndex: z.number().int().nonnegative().optional(),
  stepIndex: z.number().int().nonnegative().optional(),
});
export type StepUsageEvent = z.infer<typeof StepUsageEventSchema>;

export const AcpExtensionTurnEventSchema = AcpExtensionEventPayloadSchema.extend({
  type: z.literal("acp_extension"),
});
export type AcpExtensionTurnEvent = z.infer<typeof AcpExtensionTurnEventSchema>;

export const ProviderFailoverTurnEventSchema = ProviderFailoverEventPayloadSchema.extend({
  type: z.literal("provider_failover"),
});
export type ProviderFailoverTurnEvent = z.infer<typeof ProviderFailoverTurnEventSchema>;

export const EphemeralAcpExtensionTurnEventSchema = AcpExtensionEventPayloadSchema.extend({
  type: z.literal("acp_extension"),
  ephemeral: z.literal(true),
});

export const NativeMetaEventSchema = z.object({
  type: z.literal("native_meta"),
  provider: z.string().min(1),
  nativeSessionRef: z.string().optional(),
  availableCommands: z.array(ProviderSlashCommandSchema).optional(),
  availableModes: z.array(ProviderModeSchema).optional(),
  currentModeId: z.string().nullable().optional(),
  extraConfigOptions: z.array(ProviderExtraConfigOptionSchema).optional(),
  availableModels: z.array(ProviderCapabilityModelOptionSchema).optional(),
  availableEfforts: z.array(z.string().min(1)).optional(),
  supportsEffort: z.boolean().optional(),
  supportsSteer: z.boolean().optional(),
  supportsCompact: z.boolean().optional(),
  goalState: SessionNativeGoalStateSchema.nullable().optional(),
  updatedAt: z.number().int().nonnegative(),
});
export type NativeMetaEvent = z.infer<typeof NativeMetaEventSchema>;

/**
 * Ephemeral high-frequency streaming deltas & live step usage (EventBus / WS only — NEVER persisted per-chunk in SQLite).
 */
export const EphemeralDeltaEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text_delta"), text: z.string() }),
  z.object({ type: z.literal("thinking_delta"), text: z.string() }),
  StepUsageEventSchema,
  EphemeralAcpExtensionTurnEventSchema,
  NativeMetaEventSchema,
]);
export type EphemeralDeltaEvent = z.infer<typeof EphemeralDeltaEventSchema>;

export const ToolCallEventSchema = z.object({
  type: z.literal("tool_start"),
  callId: z.string().min(1),
  name: z.string().min(1),
  input: z.unknown(),
  toolCategory: ToolCategorySchema.optional(),
  delegatedSessionId: z.string().min(1).optional(),
  batchId: z.string().min(1).optional(),
  isSubagentTool: z.boolean().optional(),
  subagentId: z.string().min(1).optional(),
  subagentRole: z.string().min(1).max(128).optional(),
  subagentPromptPreview: z.string().max(320).optional(),
});
export type ToolCallEvent = z.infer<typeof ToolCallEventSchema>;

export const ToolResultEventSchema = z.object({
  type: z.literal("tool_end"),
  callId: z.string().min(1),
  output: z.string(),
  isError: z.boolean(),
  durationMs: z.number().int().nonnegative(),
  toolCategory: ToolCategorySchema.optional(),
  delegatedSessionId: z.string().min(1).optional(),
  batchId: z.string().min(1).optional(),
  isSubagentTool: z.boolean().optional(),
  subagentId: z.string().min(1).optional(),
  subagentRole: z.string().min(1).max(128).optional(),
});
export type ToolResultEvent = z.infer<typeof ToolResultEventSchema>;

export const SubagentErrorGroupSchema = z.object({
  key: z.string().min(1),
  toolName: z.string().min(1).optional(),
  count: z.number().int().nonnegative(),
  sampleMessage: z.string().optional(),
});
export type SubagentErrorGroup = z.infer<typeof SubagentErrorGroupSchema>;

export const SubagentUsageMetricsSchema = z.object({
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  cachedTokens: z.number().int().nonnegative().optional(),
});
export type SubagentUsageMetrics = z.infer<typeof SubagentUsageMetricsSchema>;

export const SubagentStatusSchema = z.enum(["running", "completed", "error", "cancelled"]);
export type SubagentStatus = z.infer<typeof SubagentStatusSchema>;

export const SubagentSummaryRecordSchema = z.object({
  subagentId: z.string().min(1),
  turnIndex: z.number().int().nonnegative(),
  parentCallId: z.string().min(1).optional(),
  role: z.string().min(1).optional(),
  agentType: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  status: SubagentStatusSchema,
  promptPreview: z.string().optional(),
  prompt: z.string().optional(),
  summaryPreview: z.string().optional(),
  finalReport: z.string().optional(),
  workspaceUris: z.array(z.string().min(1)).optional(),
  startedAt: z.number().int().nonnegative(),
  completedAt: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  stepCount: z.number().int().nonnegative(),
  successCount: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  highErrorRate: z.boolean(),
  errorGroups: z.array(SubagentErrorGroupSchema),
  currentAction: z.string().optional(),
  thinkingPreview: z.string().optional(),
  usage: SubagentUsageMetricsSchema.optional(),
});
export type SubagentSummaryRecord = z.infer<typeof SubagentSummaryRecordSchema>;

export const SubagentSpawnEventSchema = z.object({
  type: z.literal("subagent_spawn"),
  subagentId: z.string().min(1),
  parentCallId: z.string().min(1).optional(),
  role: z.string().min(1).max(128).optional(),
  agentType: z.string().min(1).max(64).optional(),
  model: z.string().min(1).max(128).optional(),
  promptPreview: z.string().max(320).optional(),
  prompt: z.string().max(8000).optional(),
  workspaceUris: z.array(z.string().min(1)).optional(),
  startedAt: z.number().int().nonnegative().optional(),
});
export type SubagentSpawnEvent = z.infer<typeof SubagentSpawnEventSchema>;

export const SubagentProgressEventSchema = z.object({
  type: z.literal("subagent_progress"),
  subagentId: z.string().min(1),
  status: z.literal("running").default("running"),
  stepCount: z.number().int().nonnegative(),
  successCount: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  consecutiveErrorCount: z.number().int().nonnegative().optional(),
  currentAction: z.string().max(240).optional(),
  thinkingPreview: z.string().max(400).optional(),
  errorGroups: z.array(SubagentErrorGroupSchema).optional(),
  usage: SubagentUsageMetricsSchema.optional(),
  updatedAt: z.number().int().nonnegative(),
});
export type SubagentProgressEvent = z.infer<typeof SubagentProgressEventSchema>;

export const SubagentDoneEventSchema = z.object({
  type: z.literal("subagent_done"),
  subagentId: z.string().min(1),
  parentCallId: z.string().min(1).optional(),
  role: z.string().min(1).max(128).optional(),
  agentType: z.string().min(1).max(64).optional(),
  model: z.string().min(1).max(128).optional(),
  status: z.preprocess(
    (v) => (v === "failed" ? "error" : v),
    z.enum(["completed", "error", "cancelled"]).default("completed"),
  ),
  startedAt: z.number().int().nonnegative().optional(),
  completedAt: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  stepCount: z.number().int().nonnegative().optional(),
  successCount: z.number().int().nonnegative().optional(),
  errorCount: z.number().int().nonnegative().optional(),
  highErrorRate: z.boolean().optional(),
  errorGroups: z.array(SubagentErrorGroupSchema).optional(),
  summaryPreview: z.string().max(400).optional(),
  finalReport: z.string().max(32_000).optional(),
  usage: SubagentUsageMetricsSchema.optional(),
  errorMessage: z.string().max(2000).optional(),
});
export type SubagentDoneEvent = z.infer<typeof SubagentDoneEventSchema>;

export const SubagentThoughtEventSchema = z.object({
  type: z.literal("subagent_thought"),
  subagentId: z.string().min(1),
  text: z.string().max(8_000),
  stepIndex: z.number().int().nonnegative().optional(),
  createdAt: z.number().int().nonnegative().optional(),
});
export type SubagentThoughtEvent = z.infer<typeof SubagentThoughtEventSchema>;

export const SubagentMessageEventSchema = z.object({
  type: z.literal("subagent_message"),
  subagentId: z.string().min(1),
  text: z.string().max(32_000),
  role: z.literal("assistant").optional(),
  isFinalReport: z.boolean().optional(),
  stepIndex: z.number().int().nonnegative().optional(),
  createdAt: z.number().int().nonnegative().optional(),
});
export type SubagentMessageEvent = z.infer<typeof SubagentMessageEventSchema>;

export const SteerConsumedEventSchema = z.object({
  type: z.literal("steer_consumed"),
  steerId: z.string().min(1).optional(),
  mode: z.enum(["native_steer", "prompt_followup", "cancel_redirect"]).default("prompt_followup"),
  consumedAt: z.number().int().positive().optional(),
});
export type SteerConsumedEvent = z.infer<typeof SteerConsumedEventSchema>;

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
  /** Pure LLM generation time in ms (sum of active thinking/text streaming bursts, excluding tool/approval waits). */
  generationMs: z.number().int().nonnegative().optional(),
  /** Time to first token in ms (turn prompt dispatch to first thinking_delta or text_delta). */
  ttftMs: z.number().int().nonnegative().optional(),
  /** Optional provider-reported or catalog-estimated USD cost for the turn. */
  costUsd: z.number().nonnegative().optional(),
});
export type TurnUsageEvent = z.infer<typeof TurnUsageEventSchema>;

export const PlanUpdateEventSchema = z.object({
  type: z.literal("plan_update"),
  planId: z.string().max(128).optional(),
  entries: z.array(PlanEntrySchema).max(64),
  markdown: z.string().max(16_384).optional(),
  removed: z.boolean().optional(),
  source: SessionPlanSourceSchema.optional(),
});
export type PlanUpdateEvent = z.infer<typeof PlanUpdateEventSchema>;

/**
 * Bounded diagnostic record for an automated hard policy rejection (e.g. `readonly_root_write_denied`,
 * `l0_write_or_exec_denied`) attached to the terminal `done` event so UI surfaces why a turn ended early.
 */
export const PolicyRejectionRecordSchema = z.object({
  reason: z.string().min(1).max(128),
  toolName: z.string().min(1).max(128).optional(),
  summary: z.string().max(240).optional(),
  matchedPath: z.string().max(512).optional(),
  timestamp: z.number().int().positive().optional(),
});
export type PolicyRejectionRecord = z.infer<typeof PolicyRejectionRecordSchema>;

/**
 * Maximum character length for optional `partialText` attached to terminal `error` events
 * when already-streamed assistant prose is preserved on turn failure.
 */
export const MAX_ERROR_PARTIAL_TEXT_CHARS = 128_000;

/**
 * Canonical turn events (`text_delta`, `thinking_delta`, `step_usage` are ephemeral hot-path only;
 * all other events are durably persisted in SQLite `session_events`).
 */
export const CanonicalTurnEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text_delta"), text: z.string() }),
  z.object({ type: z.literal("thinking_delta"), text: z.string() }),
  StepUsageEventSchema,
  ToolCallEventSchema,
  ToolResultEventSchema,
  SubagentSpawnEventSchema,
  SubagentProgressEventSchema,
  SubagentDoneEventSchema,
  SubagentThoughtEventSchema,
  SubagentMessageEventSchema,
  SteerConsumedEventSchema,
  TurnUsageEventSchema,
  PlanUpdateEventSchema,
  AcpExtensionTurnEventSchema,
  ProviderFailoverTurnEventSchema,
  NativeMetaEventSchema,
  CollabRoomTurnEventSchema,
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
    /** Optional pre-tool intermediate narration segments separated from `finalText` by tool calls. */
    narrationSegments: z.array(z.string()).optional(),
    nativeSessionRef: z.string().optional(),
    artifacts: z.array(ArtifactRefSchema).optional(),
    /** Optional capped final reasoning summary persisted once at turn completion (never chunk-by-chunk). */
    thinkingText: z.string().max(16_384).optional(),
    thinkingDurationMs: z.number().int().nonnegative().optional(),
    /** Optional bounded list of automated hard policy rejections recorded during this turn. */
    policyRejections: z.array(PolicyRejectionRecordSchema).max(10).optional(),
    /** Optional provider stop reason (e.g. end_turn, max_tokens, policy_rejected). */
    stopReason: z.string().max(128).optional(),
  }),
  z.object({
    type: z.literal("error"),
    code: z.string().min(1),
    message: z.string(),
    retryable: z.boolean(),
    errorClass: FailoverErrorClassSchema.optional(),
    retryableForFailover: z.boolean().optional(),
    retryAfterMs: z.number().int().nonnegative().optional(),
    mutatingToolCalls: z.number().int().nonnegative().optional(),
    /** Optional bounded assistant prose already streamed before the turn failed. */
    partialText: z.string().max(MAX_ERROR_PARTIAL_TEXT_CHARS).optional(),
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

/**
 * Durable `job_state` event payload persisted in SQLite `session_events` when a turn/job
 * transitions via Hub-side lifecycle orchestration (cancel, reconnect reconcile `interrupted_unknown`,
 * checkpoint unlock, etc.).
 */
export const JobStateEventPayloadSchema = z.object({
  runId: z.string().min(1).optional(),
  state: z.string().min(1),
  reason: z.string().optional(),
  message: z.string().optional(),
  /** Optional bounded assistant prose already streamed before the run was interrupted. */
  partialText: z.string().max(MAX_ERROR_PARTIAL_TEXT_CHARS).optional(),
});
export type JobStateEventPayload = z.infer<typeof JobStateEventPayloadSchema>;

/**
 * Durable read-only session timeline notice event kind emitted when a pending one-shot wakeup
 * bound to a target session is cancelled by another session or an external operator/REST call.
 * Never enqueues a turn, never increments `turn_count`, and never mutates session running status.
 */
export const WAKEUP_CANCELLED_EVENT_KIND = "wakeup_cancelled" as const;

export const WakeupCancelledEventPayloadSchema = z.object({
  wakeupId: z.string().min(1),
  wakeupName: z.string().min(1),
  cancelledAt: z.number().int().positive(),
  cancelledBySessionId: z.string().min(1).nullable().optional(),
  cancelledBySessionTitle: z.string().min(1).max(200).nullable().optional(),
  reason: z.string().max(1000).nullable().optional(),
});
export type WakeupCancelledEventPayload = z.infer<typeof WakeupCancelledEventPayloadSchema>;

/**
 * Maximum length for optional client-generated message deduplication identifiers (`clientMessageId`).
 */
export const CLIENT_MESSAGE_ID_MAX_CHARS = 128;

export const ClientMessageIdSchema = z
  .string()
  .trim()
  .min(1, "clientMessageId must be a non-empty string")
  .max(CLIENT_MESSAGE_ID_MAX_CHARS, `clientMessageId must be at most ${CLIENT_MESSAGE_ID_MAX_CHARS} characters`);
export type ClientMessageId = z.infer<typeof ClientMessageIdSchema>;

/**
 * Durable `user_msg` event payload persisted in SQLite `session_events` when a turn is submitted.
 * Echoes optional `clientMessageId` for deterministic O(1) optimistic-message deduplication on clients.
 */
export const UserMsgEventPayloadSchema = z
  .object({
    text: z.string(),
    permissionLevel: PermissionLevelSchema.optional(),
    artifacts: z.array(ArtifactRefSchema).optional(),
    clientMessageId: ClientMessageIdSchema.optional(),
  })
  .passthrough();
export type UserMsgEventPayload = z.infer<typeof UserMsgEventPayloadSchema>;

/**
 * Maximum character length for caller-supplied per-turn `ephemeralContext` on `POST /api/v1/sessions/:id/turns`.
 */
export const SUBMIT_TURN_EPHEMERAL_CONTEXT_MAX_CHARS = 16_384;

/**
 * Maximum character length for caller-supplied `displayPreview` on `POST /api/v1/sessions/:id/turns`.
 */
export const SUBMIT_TURN_DISPLAY_PREVIEW_MAX_CHARS = 500;

/**
 * HTTP request schema for `POST /api/v1/sessions`.
 */
export const CreateSessionRequestSchema = z.object({
  id: z.string().min(1).optional(),
  botId: z.string().trim().min(1),
  nodeId: z.string().optional(),
  parentSessionId: z.string().optional(),
  entityKey: z.string().optional(),
  title: z.string().optional(),
  /**
   * When `false` (even with an initial provisional `title`), allows `SessionTitleService` to
   * auto-evolve the title on `plan_update`, `delegation_batch`, and `rollover` until a user
   * explicitly renames the session. Omit to preserve legacy locked-title semantics.
   */
  titleLocked: z.boolean().optional(),
  source: SessionSourceSchema.optional(),
  projectId: z.string().optional(),
  workstreamId: z.string().nullable().optional(),
  stageTag: z.string().nullable().optional(),
  contextMode: SessionContextModeSchema.optional(),
  parentWakeupMode: ParentWakeupModeSchema.optional(),
  worktreeId: z.string().optional(),
  worktreePath: z.string().optional(),
  branchName: z.string().optional(),
  raceId: z.string().optional(),
  raceLaneId: z.string().optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
  effort: EffortLevelSchema.optional(),
  contextWindowTokens: z.number().int().positive().optional(),
  continuityBrief: z.string().optional(),
  permissionMode: SessionPermissionModeSchema.nullable().optional(),
  ownerLockedReadonly: z.boolean().optional(),
  completionCallback: SessionCompletionCallbackInputSchema.optional(),
});
export type CreateSessionRequest = z.infer<typeof CreateSessionRequestSchema>;

/**
 * HTTP request schema for `POST /api/v1/sessions/:id/turns` (and alias `POST /api/v1/sessions/:id/messages`).
 */
export const SubmitTurnRequestSchema = z.object({
  userPrompt: z.string().trim().min(1, "userPrompt must be a non-empty string"),
  clientMessageId: ClientMessageIdSchema.optional(),
  cwd: z.string().trim().min(1).optional(),
  systemPrompt: z.string().optional(),
  systemContextUpdate: z.string().optional(),
  /** Optional KV-cache-safe per-turn ephemeral context injected into prompt assembly (merged with Hub internal recall/sidechat context; never persisted in `user_msg`). */
  ephemeralContext: z
    .string()
    .trim()
    .max(SUBMIT_TURN_EPHEMERAL_CONTEXT_MAX_CHARS)
    .optional(),
  /** Optional concise human-readable preview for `first_user_preview` (Turn 1) and `last_message_preview` while preserving full `userPrompt` in `user_msg`. */
  displayPreview: z
    .string()
    .trim()
    .max(SUBMIT_TURN_DISPLAY_PREVIEW_MAX_CHARS)
    .optional(),
  allowNewRootOnBudgetExceeded: z.boolean().optional(),
  permissionLevel: PermissionLevelSchema.optional(),
  permissionMode: SessionPermissionModeSchema.optional(),
  acpPermissionPolicy: AcpPermissionPolicySchema.optional(),
  artifacts: z.array(z.unknown()).optional(),
  mcpServers: z.array(McpServerConfigSchema).optional(),
  additionalReadDirs: z.array(z.string().trim().min(1)).optional(),
  useSandbox: z.boolean().optional(),
  /** Optional per-turn reasoning effort override (applies ONLY to this turn; never mutates sticky session effort). */
  effort: EffortLevelSchema.optional(),
  /** Optional per-turn fast-mode override (applies ONLY to this turn; automatically restores baseline on subsequent turns). */
  fast: z.boolean().optional(),
  completionCallback: SessionCompletionCallbackInputSchema.optional(),
});
export type SubmitTurnRequest = z.infer<typeof SubmitTurnRequestSchema>;
export const SubmitMessageRequestSchema = SubmitTurnRequestSchema;
export type SubmitMessageRequest = SubmitTurnRequest;

/**
 * HTTP 202 receipt returned by `POST /api/v1/sessions/:id/turns` (and `POST /api/v1/sessions/:id/messages`).
 */
export const SubmitTurnReceiptSchema = z.object({
  deduplicated: z.boolean(),
  sessionId: z.string().min(1),
  rolledOverFrom: z.string().min(1).optional(),
  rolloverReason: z.string().optional(),
  continuityBrief: z.string().optional(),
  newRootSessionId: z.string().min(1).optional(),
  handoffInjected: z.boolean().optional(),
  runId: z.string().min(1),
  jobId: z.string().min(1),
  turnIndex: z.number().int().nonnegative(),
  generation: z.number().int().positive(),
  clientMessageId: ClientMessageIdSchema.optional(),
});
export type SubmitTurnReceipt = z.infer<typeof SubmitTurnReceiptSchema>;
