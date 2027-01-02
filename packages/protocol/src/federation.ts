import { z } from "zod";
import { TokenQuadrantSchema } from "./common.js";
import {
  SESSION_RACE_MAX_LANES,
  SESSION_RACE_MIN_LANES,
  SessionRaceIsolationModeSchema,
  SessionRaceLaneStatusSchema,
  SessionRaceStatusSchema,
  SessionRaceTargetSchema,
} from "./session-race.js";
import { DelegationWakePolicySchema } from "./workstream.js";

export const EXTERNAL_DELEGATION_TITLE_MAX_CHARS = 240;
export const EXTERNAL_DELEGATION_SUMMARY_MAX_CHARS = 2000;
export const EXTERNAL_DELEGATION_CHANGED_AREAS_MAX_ITEMS = 32;
export const EXTERNAL_DELEGATION_MERGE_SHA_MAX_CHARS = 64;
export const FEDERATION_BATCH_MIN_TASKS = 1;
export const FEDERATION_BATCH_MAX_TASKS = 8;

export const ExternalDelegationStatusSchema = z.enum([
  "pending",
  "running",
  "completed",
  "failed",
  "cancelled",
]);
export type ExternalDelegationStatus = z.infer<typeof ExternalDelegationStatusSchema>;

export const EXTERNAL_DELEGATION_TERMINAL_STATUSES = [
  "completed",
  "failed",
  "cancelled",
] as const;
export type ExternalDelegationTerminalStatus =
  (typeof EXTERNAL_DELEGATION_TERMINAL_STATUSES)[number];

const EXTERNAL_DELEGATION_TERMINAL_SET = new Set<string>(EXTERNAL_DELEGATION_TERMINAL_STATUSES);

export function isExternalDelegationTerminalStatus(
  status: string | null | undefined,
): status is ExternalDelegationTerminalStatus {
  return typeof status === "string" && EXTERNAL_DELEGATION_TERMINAL_SET.has(status);
}

export const ExternalDelegationWakePolicySchema = z.enum(["immediate", "wait_all"]);
export type ExternalDelegationWakePolicy = z.infer<typeof ExternalDelegationWakePolicySchema>;

export const ExternalDelegationScopeSchema = z.enum(["session", "subtree", "root"]);
export type ExternalDelegationScope = z.infer<typeof ExternalDelegationScopeSchema>;

/**
 * Strictly validates an `http://` or `https://` URL without embedded userinfo
 * (`user:pass@`), used for UI jump links (`remoteHubUrl`, `prUrl`).
 */
export function isSafeFederationHttpUrl(raw: string | null | undefined): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
}

export const FederationHttpUrlSchema = z
  .string()
  .trim()
  .url()
  .refine((v) => isSafeFederationHttpUrl(v), {
    message: "URL must use http:// or https:// scheme and contain no embedded credentials",
  });

export const RemoteSubTraceBotSchema = z.object({
  botId: z.string().min(1),
  name: z.string().min(1),
  nodeName: z.string().min(1).optional(),
  status: z.string().min(1),
  stepCount: z.number().int().nonnegative(),
  tokens: TokenQuadrantSchema,
  isEntryBot: z.boolean().optional(),
});
export type RemoteSubTraceBot = z.infer<typeof RemoteSubTraceBotSchema>;

export const RemoteSubTraceEdgeSchema = z.object({
  fromBotId: z.string().min(1),
  toBotId: z.string().min(1),
  kind: z.enum(["delegation", "fork"]),
  roundCount: z.number().int().nonnegative(),
  reportCount: z.number().int().nonnegative().optional(),
});
export type RemoteSubTraceEdge = z.infer<typeof RemoteSubTraceEdgeSchema>;

export const RemoteRaceLaneSummarySchema = z.object({
  laneId: z.string().min(1),
  label: z.string().min(1),
  blindAlias: z.string().min(1).optional(),
  botName: z.string().min(1).optional(),
  sessionId: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().min(1),
  effort: z.string().min(1).optional(),
  status: SessionRaceLaneStatusSchema,
  sessionStatus: z.string().min(1).optional(),
  elapsedMs: z.number().int().nonnegative().optional(),
  totalTokens: z.number().int().nonnegative().optional(),
  filesChanged: z.number().int().nonnegative().nullable().optional(),
  summaryPreview: z.string().max(400).nullable().optional(),
});
export type RemoteRaceLaneSummary = z.infer<typeof RemoteRaceLaneSummarySchema>;

export const RemoteRaceSummarySchema = z.object({
  raceId: z.string().min(1),
  title: z.string().min(1),
  status: SessionRaceStatusSchema,
  isolationMode: SessionRaceIsolationModeSchema,
  blindMode: z.boolean().default(false),
  winnerLaneId: z.string().nullable().optional(),
  lanes: z.array(RemoteRaceLaneSummarySchema).default([]),
});
export type RemoteRaceSummary = z.infer<typeof RemoteRaceSummarySchema>;

export const FederationRaceSpecSchema = z.object({
  targets: z
    .array(SessionRaceTargetSchema)
    .min(
      SESSION_RACE_MIN_LANES,
      `At least ${SESSION_RACE_MIN_LANES} lanes are required for a federated race`,
    )
    .max(
      SESSION_RACE_MAX_LANES,
      `At most ${SESSION_RACE_MAX_LANES} lanes are allowed for a federated race`,
    ),
  isolationMode: SessionRaceIsolationModeSchema.optional(),
  baseRef: z.string().trim().min(1).max(120).optional(),
  blindMode: z.boolean().optional(),
  projectId: z.string().trim().min(1).optional(),
  wakePolicy: DelegationWakePolicySchema.optional(),
});
export type FederationRaceSpec = z.infer<typeof FederationRaceSpecSchema>;

export const RemoteSubTraceSchema = z.object({
  bots: z.array(RemoteSubTraceBotSchema),
  edges: z.array(RemoteSubTraceEdgeSchema),
  tokens: TokenQuadrantSchema.optional(),
  raceSummary: RemoteRaceSummarySchema.optional(),
  syncedAt: z.number().int().positive(),
});
export type RemoteSubTrace = z.infer<typeof RemoteSubTraceSchema>;

export const ExternalDelegationRecordSchema = z.object({
  id: z.string().min(1),
  parentSessionId: z.string().min(1),
  rootSessionId: z.string().min(1),
  workstreamId: z.string().min(1).nullable().optional(),
  batchKey: z.string().min(1).nullable().optional(),
  wakePolicy: ExternalDelegationWakePolicySchema.optional().default("immediate"),
  targetHubLabel: z.string().min(1),
  targetProfile: z.string().min(1).nullable().optional(),
  targetBotName: z.string().min(1),
  remoteSessionId: z.string().min(1),
  remoteHubUrl: FederationHttpUrlSchema.nullable().optional(),
  title: z.string().min(1),
  branchName: z.string().min(1).nullable().optional(),
  status: ExternalDelegationStatusSchema,
  stepCount: z.number().int().nonnegative(),
  summary: z.string().nullable().optional(),
  prUrl: FederationHttpUrlSchema.nullable().optional(),
  wakeParentOnComplete: z.boolean(),
  wakeDispatchedAt: z.number().int().positive().nullable().optional(),
  createdAt: z.number().int().positive(),
  updatedAt: z.number().int().positive(),
  completedAt: z.number().int().positive().nullable().optional(),
  remoteTrace: RemoteSubTraceSchema.optional(),
  remoteTraceUnavailable: z.boolean().optional(),
});
export type ExternalDelegationRecord = z.infer<typeof ExternalDelegationRecordSchema>;

export const ExternalDelegationCreateInputSchema = z.object({
  workstreamId: z.string().trim().min(1).nullable().optional(),
  batchKey: z.string().trim().min(1).max(128).nullable().optional(),
  wakePolicy: ExternalDelegationWakePolicySchema.optional().default("immediate"),
  targetHubLabel: z.string().trim().min(1).max(120),
  targetProfile: z.string().trim().min(1).max(120).nullable().optional(),
  targetBotName: z.string().trim().min(1).max(120),
  remoteSessionId: z.string().trim().min(1).max(200),
  remoteHubUrl: FederationHttpUrlSchema.nullable().optional(),
  title: z.string().trim().min(1).max(EXTERNAL_DELEGATION_TITLE_MAX_CHARS),
  branchName: z.string().trim().min(1).max(200).nullable().optional(),
  status: ExternalDelegationStatusSchema.optional().default("running"),
  stepCount: z.number().int().nonnegative().optional().default(0),
  summary: z.string().nullable().optional(),
  prUrl: FederationHttpUrlSchema.nullable().optional(),
  wakeParentOnComplete: z.boolean().optional().default(true),
});
export type ExternalDelegationCreateInput = z.infer<typeof ExternalDelegationCreateInputSchema>;

export const ExternalDelegationUpdateInputSchema = z.object({
  title: z.string().trim().min(1).max(EXTERNAL_DELEGATION_TITLE_MAX_CHARS).optional(),
  status: ExternalDelegationStatusSchema.optional(),
  stepCount: z.number().int().nonnegative().optional(),
  summary: z.string().nullable().optional(),
  branchName: z.string().trim().min(1).max(200).nullable().optional(),
  prUrl: FederationHttpUrlSchema.nullable().optional(),
  remoteHubUrl: FederationHttpUrlSchema.nullable().optional(),
  wakeParentOnComplete: z.boolean().optional(),
});
export type ExternalDelegationUpdateInput = z.infer<typeof ExternalDelegationUpdateInputSchema>;

export const ExternalDelegationCallbackInputSchema = z.object({
  status: ExternalDelegationStatusSchema.optional(),
  stepCount: z.number().int().nonnegative().optional(),
  summary: z.string().nullable().optional(),
  branchName: z.string().trim().min(1).max(200).nullable().optional(),
  prUrl: FederationHttpUrlSchema.nullable().optional(),
  changedAreas: z
    .array(z.string().trim().min(1).max(128))
    .max(EXTERNAL_DELEGATION_CHANGED_AREAS_MAX_ITEMS)
    .optional(),
  mergeSha: z
    .string()
    .trim()
    .min(1)
    .max(EXTERNAL_DELEGATION_MERGE_SHA_MAX_CHARS)
    .regex(
      /^[a-zA-Z0-9._-]+$/,
      "mergeSha must contain only alphanumeric characters, '.', '_', or '-'",
    )
    .nullable()
    .optional(),
});
export type ExternalDelegationCallbackInput = z.infer<typeof ExternalDelegationCallbackInputSchema>;

/**
 * Target-Hub session/turn completion callback registration payload.
 * `token` is strictly write-only (never echoed in HTTP responses, events, or logs)
 * and wiped from SQLite immediately upon terminal callback delivery.
 */
export const SessionCompletionCallbackInputSchema = z.object({
  url: FederationHttpUrlSchema,
  token: z
    .string()
    .trim()
    .min(1, "completionCallback.token must be a non-empty string")
    .max(512),
});
export type SessionCompletionCallbackInput = z.infer<typeof SessionCompletionCallbackInputSchema>;

export const FederationPeerTransportSchema = z.enum(["http", "relay"]);
export type FederationPeerTransport = z.infer<typeof FederationPeerTransportSchema>;

/**
 * Sanitized read-only metadata returned by `GET /api/v1/federation/peers` and
 * `nous_federation_list_peers`. Strictly excludes tokenEnv, tokenFile, tokens,
 * relay key paths/PEMs/proxies, and DLP blockPatterns.
 */
export const FederationPeerSummarySchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  targetProfile: z.string().min(1).nullable().optional(),
  transport: FederationPeerTransportSchema.optional(),
  hubUrl: FederationHttpUrlSchema.nullable().optional(),
  relayUrl: z.string().min(1).nullable().optional(),
  allowedBots: z.array(z.string().min(1)),
  allowedCallerBots: z.array(z.string().min(1)),
  dlpEnabled: z.boolean(),
});
export type FederationPeerSummary = z.infer<typeof FederationPeerSummarySchema>;

/**
 * Caller-Hub native cross-Hub delegation input shared by
 * `POST /api/v1/sessions/:id/federation/delegate` and `nous_federation_delegate`.
 */
export const FederationDelegateInputSchema = z
  .object({
    peerId: z
      .string()
      .trim()
      .regex(
        /^[a-z0-9][a-z0-9_-]{0,63}$/,
        "peerId must be a lowercase slug (^[a-z0-9][a-z0-9_-]{0,63}$)",
      ),
    targetBot: z.string().trim().min(1, "targetBot is required").max(120).optional(),
    prompt: z.string().trim().min(1, "prompt must be a non-empty string"),
    title: z.string().trim().min(1).max(EXTERNAL_DELEGATION_TITLE_MAX_CHARS).optional(),
    cwd: z.string().trim().min(1).optional(),
    remoteSessionId: z.string().trim().min(1).max(200).optional(),
    branchName: z.string().trim().min(1).max(200).optional(),
    workstreamId: z.string().trim().min(1).nullable().optional(),
    batchKey: z.string().trim().min(1).max(128).nullable().optional(),
    wakePolicy: ExternalDelegationWakePolicySchema.optional().default("immediate"),
    wakeParentOnComplete: z.boolean().optional().default(true),
    summary: z.string().nullable().optional(),
    useSandbox: z.boolean().optional(),
    race: FederationRaceSpecSchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (!data.race && (!data.targetBot || !data.targetBot.trim())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["targetBot"],
        message: "targetBot is required when race is not specified",
      });
    }
  });
export type FederationDelegateInput = z.infer<typeof FederationDelegateInputSchema>;
export type FederationDelegateInputRaw = z.input<typeof FederationDelegateInputSchema>;

/**
 * Single task specification inside a native batch cross-Hub delegation request.
 */
export const FederationDelegateBatchTaskSchema = z
  .object({
    targetBot: z.string().trim().min(1, "targetBot is required").max(120).optional(),
    prompt: z.string().trim().min(1, "prompt must be a non-empty string"),
    title: z.string().trim().min(1).max(EXTERNAL_DELEGATION_TITLE_MAX_CHARS).optional(),
    cwd: z.string().trim().min(1).optional(),
    remoteSessionId: z.string().trim().min(1).max(200).optional(),
    branchName: z.string().trim().min(1).max(200).optional(),
    workstreamId: z.string().trim().min(1).nullable().optional(),
    summary: z.string().nullable().optional(),
    useSandbox: z.boolean().optional(),
    race: FederationRaceSpecSchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (!data.race && (!data.targetBot || !data.targetBot.trim())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["targetBot"],
        message: "targetBot is required when race is not specified",
      });
    }
  });
export type FederationDelegateBatchTask = z.infer<typeof FederationDelegateBatchTaskSchema>;
export type FederationDelegateBatchTaskInput = z.input<typeof FederationDelegateBatchTaskSchema>;

/**
 * Caller-Hub native batch cross-Hub delegation input shared by
 * `POST /api/v1/sessions/:id/federation/delegate-batch` and `nous_federation_delegate_batch`.
 */
export const FederationDelegateBatchInputSchema = z.object({
  peerId: z
    .string()
    .trim()
    .regex(
      /^[a-z0-9][a-z0-9_-]{0,63}$/,
      "peerId must be a lowercase slug (^[a-z0-9][a-z0-9_-]{0,63}$)",
    ),
  tasks: z
    .array(FederationDelegateBatchTaskSchema)
    .min(
      FEDERATION_BATCH_MIN_TASKS,
      `tasks must contain at least ${FEDERATION_BATCH_MIN_TASKS} task`,
    )
    .max(
      FEDERATION_BATCH_MAX_TASKS,
      `tasks may contain at most ${FEDERATION_BATCH_MAX_TASKS} tasks`,
    ),
  batchKey: z.string().trim().min(1).max(128).nullable().optional(),
  wakePolicy: ExternalDelegationWakePolicySchema.optional().default("wait_all"),
  wakeParentOnComplete: z.boolean().optional().default(true),
  workstreamId: z.string().trim().min(1).nullable().optional(),
});
export type FederationDelegateBatchInput = z.infer<typeof FederationDelegateBatchInputSchema>;
export type FederationDelegateBatchInputRaw = z.input<typeof FederationDelegateBatchInputSchema>;

/**
 * Sanitized read-only external delegation projection exposed by
 * `GET /api/v1/federation/delegations` and `GET /api/v1/federation/overview`.
 * Strictly omits callback tokens, callback token hashes, and DLP rule internals.
 */
export const SanitizedExternalDelegationSchema = z.object({
  id: z.string().min(1),
  parentSessionId: z.string().min(1),
  rootSessionId: z.string().min(1),
  workstreamId: z.string().min(1).nullable().optional(),
  batchKey: z.string().min(1).nullable().optional(),
  targetHubLabel: z.string().min(1),
  targetProfile: z.string().min(1).nullable().optional(),
  targetBotName: z.string().min(1),
  remoteSessionId: z.string().min(1),
  remoteHubUrl: FederationHttpUrlSchema.nullable().optional(),
  title: z.string().min(1),
  branchName: z.string().min(1).nullable().optional(),
  status: ExternalDelegationStatusSchema,
  stepCount: z.number().int().nonnegative(),
  summary: z.string().nullable().optional(),
  prUrl: FederationHttpUrlSchema.nullable().optional(),
  wakePolicy: ExternalDelegationWakePolicySchema.optional().default("immediate"),
  createdAt: z.number().int().positive(),
  updatedAt: z.number().int().positive(),
  completedAt: z.number().int().positive().nullable().optional(),
});
export type SanitizedExternalDelegation = z.infer<typeof SanitizedExternalDelegationSchema>;

export const FederationDelegationsSummarySchema = z.object({
  activeCount: z.number().int().nonnegative(),
  completedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  cancelledCount: z.number().int().nonnegative(),
  totalCount: z.number().int().nonnegative(),
});
export type FederationDelegationsSummary = z.infer<typeof FederationDelegationsSummarySchema>;

export const FederationOverviewResponseSchema = z.object({
  peers: z.array(FederationPeerSummarySchema),
  summary: FederationDelegationsSummarySchema,
  delegations: z.array(SanitizedExternalDelegationSchema),
});
export type FederationOverviewResponse = z.infer<typeof FederationOverviewResponseSchema>;
