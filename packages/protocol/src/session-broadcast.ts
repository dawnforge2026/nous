import { z } from "zod";
import { ArtifactRefSchema, EffortLevelSchema } from "./common.js";
import { AcpPermissionPolicySchema, PermissionLevelSchema } from "./policy.js";

export const SESSION_BROADCAST_MIN_BOTS = 2;
export const SESSION_BROADCAST_MAX_BOTS = 6;

export const SessionBroadcastModelOverrideSchema = z.object({
  provider: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).optional(),
  effort: EffortLevelSchema.optional(),
});
export type SessionBroadcastModelOverride = z.infer<typeof SessionBroadcastModelOverrideSchema>;

export const SessionBroadcastArtifactInputSchema = z.union([
  ArtifactRefSchema,
  z.object({
    artifactId: z.string().trim().min(1),
    filename: z.string().optional(),
    downloadUrl: z.string().url().optional(),
  }),
]);
export type SessionBroadcastArtifactInput = z.infer<typeof SessionBroadcastArtifactInputSchema>;

export const SessionBroadcastRequestSchema = z
  .object({
    botIds: z
      .array(z.string().trim().min(1, "botId must be non-empty"))
      .min(
        SESSION_BROADCAST_MIN_BOTS,
        `At least ${SESSION_BROADCAST_MIN_BOTS} Bots are required for broadcast`,
      )
      .max(
        SESSION_BROADCAST_MAX_BOTS,
        `At most ${SESSION_BROADCAST_MAX_BOTS} Bots are allowed per broadcast`,
      ),
    prompt: z.string().trim().min(1, "prompt must be a non-empty string"),
    title: z.string().trim().min(1).max(160).optional(),
    workstreamId: z.string().trim().min(1).optional(),
    projectId: z.string().trim().min(1).optional(),
    artifacts: z.array(SessionBroadcastArtifactInputSchema).optional(),
    modelOverrides: z.record(z.string().min(1), SessionBroadcastModelOverrideSchema).optional(),
    permissionLevel: PermissionLevelSchema.optional(),
    acpPermissionPolicy: AcpPermissionPolicySchema.optional(),
    useSandbox: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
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
  });
export type SessionBroadcastRequest = z.infer<typeof SessionBroadcastRequestSchema>;

export const SessionBroadcastCreatedItemSchema = z.object({
  botId: z.string().min(1),
  botName: z.string().min(1),
  sessionId: z.string().min(1),
  runId: z.string().min(1),
  jobId: z.string().min(1),
  status: z.string().min(1),
  title: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  effort: EffortLevelSchema.optional(),
});
export type SessionBroadcastCreatedItem = z.infer<typeof SessionBroadcastCreatedItemSchema>;

export const SessionBroadcastErrorItemSchema = z.object({
  botId: z.string().min(1),
  botName: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
  error: z.string().min(1),
  code: z.string().min(1).optional(),
});
export type SessionBroadcastErrorItem = z.infer<typeof SessionBroadcastErrorItemSchema>;

export const SessionBroadcastResponseSchema = z.object({
  broadcastId: z.string().min(1),
  created: z.array(SessionBroadcastCreatedItemSchema),
  errors: z.array(SessionBroadcastErrorItemSchema),
});
export type SessionBroadcastResponse = z.infer<typeof SessionBroadcastResponseSchema>;
