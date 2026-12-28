import { z } from "zod";
import { EffortLevelSchema } from "./common.js";
import { SessionCompletionCallbackInputSchema } from "./federation.js";
import { AcpPermissionPolicySchema, PermissionLevelSchema } from "./policy.js";
import {
  SESSION_RACE_MAX_LANES,
  SESSION_RACE_MIN_LANES,
  SessionRaceArtifactInputSchema,
  SessionRaceIsolationModeSchema,
  SessionRaceRecordSchema,
  SessionRaceTargetSchema,
  type SessionRaceArtifactInput,
} from "./session-race.js";
import { DelegationWakePolicySchema } from "./workstream.js";

export const SESSION_BROADCAST_MIN_BOTS = SESSION_RACE_MIN_LANES;
export const SESSION_BROADCAST_MAX_BOTS = SESSION_RACE_MAX_LANES;

export const SessionBroadcastModelOverrideSchema = z.object({
  provider: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).optional(),
  effort: EffortLevelSchema.optional(),
});
export type SessionBroadcastModelOverride = z.infer<typeof SessionBroadcastModelOverrideSchema>;

export const SessionBroadcastArtifactInputSchema = SessionRaceArtifactInputSchema;
export type SessionBroadcastArtifactInput = SessionRaceArtifactInput;

export const SessionBroadcastRequestSchema = z
  .object({
    /**
     * Legacy multi-Bot broadcast selector (2..6 unique Bot IDs/names).
     * Mutually optional with `targets`; when `targets` is provided, duplicate `botId`s are allowed.
     */
    botIds: z
      .array(z.string().trim().min(1, "botId must be non-empty"))
      .min(
        SESSION_BROADCAST_MIN_BOTS,
        `At least ${SESSION_BROADCAST_MIN_BOTS} Bots are required for broadcast`,
      )
      .max(
        SESSION_BROADCAST_MAX_BOTS,
        `At most ${SESSION_BROADCAST_MAX_BOTS} Bots are allowed per broadcast`,
      )
      .optional(),
    /**
     * Unified Multi-Lane Race target specifications (2..6 lanes).
     * Explicitly allows duplicate `botId` for same-Bot heterogeneous CLI/Model/Effort or Best-of-N races.
     */
    targets: z
      .array(SessionRaceTargetSchema)
      .min(
        SESSION_BROADCAST_MIN_BOTS,
        `At least ${SESSION_BROADCAST_MIN_BOTS} lanes are required for broadcast/race`,
      )
      .max(
        SESSION_BROADCAST_MAX_BOTS,
        `At most ${SESSION_BROADCAST_MAX_BOTS} lanes are allowed per broadcast/race`,
      )
      .optional(),
    prompt: z.string().trim().min(1, "prompt must be a non-empty string"),
    title: z.string().trim().min(1).max(160).optional(),
    workstreamId: z.string().trim().min(1).optional(),
    projectId: z.string().trim().min(1).optional(),
    isolationMode: SessionRaceIsolationModeSchema.optional(),
    baseRef: z.string().trim().min(1).max(120).optional(),
    blindMode: z.boolean().optional(),
    parentSessionId: z.string().trim().min(1).optional(),
    wakePolicy: DelegationWakePolicySchema.optional(),
    artifacts: z.array(SessionBroadcastArtifactInputSchema).optional(),
    modelOverrides: z.record(z.string().min(1), SessionBroadcastModelOverrideSchema).optional(),
    permissionLevel: PermissionLevelSchema.optional(),
    acpPermissionPolicy: AcpPermissionPolicySchema.optional(),
    useSandbox: z.boolean().optional(),
    completionCallback: SessionCompletionCallbackInputSchema.optional(),
  })
  .superRefine((data, ctx) => {
    const hasTargets = Array.isArray(data.targets) && data.targets.length > 0;
    const hasBotIds = Array.isArray(data.botIds) && data.botIds.length > 0;
    if (!hasTargets && !hasBotIds) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["targets"],
        message: "Either targets (2..6 lanes) or botIds (2..6 Bots) must be provided",
      });
      return;
    }
    if (!hasTargets && hasBotIds && data.botIds) {
      const seen = new Set<string>();
      for (const id of data.botIds) {
        if (seen.has(id)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["botIds"],
            message: `Duplicate botId in botIds: "${id}"`,
          });
          return;
        }
        seen.add(id);
      }
    }
  });
export type SessionBroadcastRequest = z.infer<typeof SessionBroadcastRequestSchema>;

export const SessionBroadcastCreatedItemSchema = z.object({
  laneId: z.string().min(1).optional(),
  label: z.string().min(1).optional(),
  blindAlias: z.string().min(1).optional(),
  botId: z.string().min(1),
  botName: z.string().min(1),
  sessionId: z.string().min(1),
  runId: z.string().min(1),
  jobId: z.string().min(1),
  status: z.string().min(1),
  title: z.string().min(1).optional(),
  provider: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  effort: EffortLevelSchema.optional(),
  worktreeId: z.string().min(1).nullable().optional(),
  worktreePath: z.string().min(1).nullable().optional(),
  branchName: z.string().min(1).nullable().optional(),
});
export type SessionBroadcastCreatedItem = z.infer<typeof SessionBroadcastCreatedItemSchema>;

export const SessionBroadcastErrorItemSchema = z.object({
  laneId: z.string().min(1).optional(),
  botId: z.string().min(1),
  botName: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
  error: z.string().min(1),
  code: z.string().min(1).optional(),
});
export type SessionBroadcastErrorItem = z.infer<typeof SessionBroadcastErrorItemSchema>;

export const SessionBroadcastResponseSchema = z.object({
  broadcastId: z.string().min(1),
  raceId: z.string().min(1).optional(),
  race: SessionRaceRecordSchema.optional(),
  batchId: z.string().min(1).optional(),
  created: z.array(SessionBroadcastCreatedItemSchema),
  errors: z.array(SessionBroadcastErrorItemSchema),
});
export type SessionBroadcastResponse = z.infer<typeof SessionBroadcastResponseSchema>;
