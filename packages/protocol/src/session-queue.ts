import { z } from "zod";
import { ArtifactRefSchema } from "./common.js";

export const MAX_SESSION_QUEUE_ITEMS = 20;

export const QueuedTurnStatusSchema = z.enum(["queued", "dispatched", "cancelled"]);
export type QueuedTurnStatus = z.infer<typeof QueuedTurnStatusSchema>;

export const QueuedTurnItemSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  position: z.number().int().nonnegative(),
  userPrompt: z.string().min(1),
  artifacts: z.array(ArtifactRefSchema).default([]),
  cwd: z.string().min(1).nullable().optional(),
  status: QueuedTurnStatusSchema,
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type QueuedTurnItem = z.infer<typeof QueuedTurnItemSchema>;

export const SessionQueueStateSchema = z.object({
  sessionId: z.string().min(1),
  paused: z.boolean(),
  pauseReason: z.string().nullable(),
  items: z.array(QueuedTurnItemSchema),
});
export type SessionQueueState = z.infer<typeof SessionQueueStateSchema>;

export const EnqueueTurnRequestSchema = z.object({
  userPrompt: z.string().trim().min(1, "userPrompt must be a non-empty string"),
  artifacts: z.array(z.unknown()).optional(),
  cwd: z.string().trim().min(1).optional(),
  /** Optional hint to immediately drain when the session is already idle and unpaused (e.g. UI race right as a turn finishes). */
  dispatchIfIdle: z.boolean().optional(),
});
export type EnqueueTurnRequest = z.infer<typeof EnqueueTurnRequestSchema>;

export const UpdateQueuedTurnRequestSchema = z
  .object({
    userPrompt: z.string().trim().min(1, "userPrompt must be a non-empty string").optional(),
    position: z.number().int().nonnegative().optional(),
  })
  .refine((val) => val.userPrompt !== undefined || val.position !== undefined, {
    message: "At least one of userPrompt or position must be provided",
  });
export type UpdateQueuedTurnRequest = z.infer<typeof UpdateQueuedTurnRequestSchema>;

export const ResumeSessionQueueRequestSchema = z.object({
  cwd: z.string().trim().min(1).optional(),
});
export type ResumeSessionQueueRequest = z.infer<typeof ResumeSessionQueueRequestSchema>;

export const SessionQueueUpdatedEventSchema = z.object({
  type: z.literal("session_queue_updated"),
  sessionId: z.string().min(1),
  queue: SessionQueueStateSchema,
});
export type SessionQueueUpdatedEvent = z.infer<typeof SessionQueueUpdatedEventSchema>;
