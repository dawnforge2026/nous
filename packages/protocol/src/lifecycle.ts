import { z } from "zod";

export const LifecycleActionSchema = z.enum(["upgrade", "restart"]);
export type LifecycleAction = z.infer<typeof LifecycleActionSchema>;

export const LifecycleTargetSchema = z.enum(["hub", "node", "all"]);
export type LifecycleTarget = z.infer<typeof LifecycleTargetSchema>;

export const LifecycleSourceKindSchema = z.enum(["release", "local_dist", "restart_only"]);
export type LifecycleSourceKind = z.infer<typeof LifecycleSourceKindSchema>;

export const LifecycleReportStatusSchema = z.enum([
  "pending",
  "succeeded",
  "rolled_back",
  "failed",
  "consumed",
]);
export type LifecycleReportStatus = z.infer<typeof LifecycleReportStatusSchema>;

export const LifecycleTerminalReportStatusSchema = z.enum([
  "succeeded",
  "rolled_back",
  "failed",
]);
export type LifecycleTerminalReportStatus = z.infer<typeof LifecycleTerminalReportStatusSchema>;

export const LifecyclePhaseSchema = z.enum([
  "preparing",
  "backing_up",
  "installing",
  "restarting",
  "verifying",
  "succeeded",
  "rolled_back",
  "failed",
]);
export type LifecyclePhase = z.infer<typeof LifecyclePhaseSchema>;

export const LIFECYCLE_OPERATION_ID_REGEX = /^lcr_[a-zA-Z0-9_-]{4,64}$/;

export const LifecycleOperationIdSchema = z
  .string()
  .regex(LIFECYCLE_OPERATION_ID_REGEX, "Lifecycle operation ID must match lcr_<id>");
export type LifecycleOperationId = z.infer<typeof LifecycleOperationIdSchema>;

export const PendingLifecycleReportRecordSchema = z.object({
  id: z.string().min(1),
  action: LifecycleActionSchema,
  profile: z.string().min(1),
  sourceKind: LifecycleSourceKindSchema,
  fromVersion: z.string().min(1),
  targetRef: z.string().min(1),
  originSessionId: z.string().nullable().default(null),
  originBotId: z.string().nullable().default(null),
  status: LifecycleReportStatusSchema,
  summaryMd: z.string().nullable().default(null),
  logPath: z.string().nullable().default(null),
  createdAt: z.number().int().positive(),
  completedAt: z.number().int().positive().nullable().default(null),
  consumedAt: z.number().int().positive().nullable().default(null),
});
export type PendingLifecycleReportRecord = z.infer<typeof PendingLifecycleReportRecordSchema>;

export const LifecycleStatusFileSchema = z.object({
  operationId: z.string().min(1),
  action: LifecycleActionSchema,
  profile: z.string().min(1),
  target: LifecycleTargetSchema.default("all"),
  sourceKind: LifecycleSourceKindSchema,
  fromVersion: z.string().min(1),
  targetRef: z.string().min(1),
  currentVersion: z.string().min(1).optional(),
  phase: LifecyclePhaseSchema,
  runnerPid: z.number().int().positive().optional(),
  detached: z.boolean().default(false),
  strategy: z.string().min(1).optional(),
  originSessionId: z.string().nullable().optional(),
  originBotId: z.string().nullable().optional(),
  backupDir: z.string().min(1).optional(),
  logPath: z.string().min(1).optional(),
  healthChecksAttempted: z.number().int().nonnegative().optional(),
  lastHealthError: z.string().optional(),
  rolledBack: z.boolean().optional(),
  rollbackReason: z.string().optional(),
  rollbackVerified: z.boolean().optional(),
  summaryMd: z.string().optional(),
  error: z.string().optional(),
  startedAt: z.number().int().positive(),
  updatedAt: z.number().int().positive(),
  completedAt: z.number().int().positive().optional(),
});
export type LifecycleStatusFile = z.infer<typeof LifecycleStatusFileSchema>;

export const LifecycleRestartRequestSchema = z.object({
  profile: z.string().trim().min(1).optional(),
  target: LifecycleTargetSchema.default("all"),
  detached: z.boolean().default(true),
  force: z.boolean().default(false),
  drainWaitMs: z.number().int().min(0).max(300_000).default(0),
  reportSessionId: z.string().trim().min(1).optional(),
  reportBotId: z.string().trim().min(1).optional(),
  healthTimeoutSec: z.number().int().min(1).max(600).default(30),
});
export type LifecycleRestartRequest = z.infer<typeof LifecycleRestartRequestSchema>;

export const LifecycleUpgradeRequestSchema = z
  .object({
    profile: z.string().trim().min(1).optional(),
    target: LifecycleTargetSchema.default("all"),
    fromRelease: z.string().trim().min(1).max(128).optional(),
    fromLocal: z.string().trim().min(1).max(1024).optional(),
    releaseBaseUrl: z.string().url().optional(),
    installDir: z.string().trim().min(1).max(1024).optional(),
    detached: z.boolean().default(true),
    noRollback: z.boolean().default(false),
    force: z.boolean().default(false),
    drainWaitMs: z.number().int().min(0).max(300_000).default(0),
    reportSessionId: z.string().trim().min(1).optional(),
    reportBotId: z.string().trim().min(1).optional(),
    healthTimeoutSec: z.number().int().min(1).max(600).default(30),
  })
  .refine((v) => Boolean(v.fromRelease) !== Boolean(v.fromLocal), {
    message: "Exactly one of fromRelease or fromLocal must be provided",
  });
export type LifecycleUpgradeRequest = z.infer<typeof LifecycleUpgradeRequestSchema>;

export const LifecycleDrainRequestSchema = z.object({
  reason: z.string().trim().max(256).optional(),
  waitMs: z.number().int().min(0).max(300_000).default(0),
  pollIntervalMs: z.number().int().min(50).max(5_000).default(250),
  autoUndrainMs: z.number().int().min(5_000).max(3_600_000).default(600_000),
  excludeSessionId: z.string().trim().min(1).optional(),
});
export type LifecycleDrainRequest = z.infer<typeof LifecycleDrainRequestSchema>;

export const LifecycleDrainActiveJobSchema = z.object({
  jobId: z.string().min(1),
  runId: z.string().min(1),
  sessionId: z.string().min(1),
  botId: z.string().min(1),
  nodeId: z.string().min(1),
  state: z.string().min(1),
  sessionTitle: z.string().nullable(),
});
export type LifecycleDrainActiveJob = z.infer<typeof LifecycleDrainActiveJobSchema>;

export const LifecycleDrainStatusResponseSchema = z.object({
  ok: z.literal(true),
  draining: z.boolean(),
  drained: z.boolean(),
  reason: z.string().nullable(),
  startedAt: z.number().int().positive().nullable(),
  autoUndrainAt: z.number().int().positive().nullable(),
  activeJobs: z.array(LifecycleDrainActiveJobSchema),
  queuedTurns: z.number().int().nonnegative(),
  waitedMs: z.number().int().nonnegative().optional(),
});
export type LifecycleDrainStatusResponse = z.infer<typeof LifecycleDrainStatusResponseSchema>;

export const LifecycleUndrainResponseSchema = z.object({
  ok: z.literal(true),
  draining: z.literal(false),
  resumedQueuedTurns: z.number().int().nonnegative(),
});
export type LifecycleUndrainResponse = z.infer<typeof LifecycleUndrainResponseSchema>;

export const LifecycleManageToolInputSchema = z
  .object({
    action: z.enum(["status", "restart", "upgrade"]),
    operationId: z.string().trim().min(1).optional(),
    target: LifecycleTargetSchema.default("all"),
    fromRelease: z.string().trim().min(1).max(128).optional(),
    fromLocal: z.string().trim().min(1).max(1024).optional(),
    healthTimeoutSec: z.number().int().min(1).max(600).default(30),
    noRollback: z.boolean().default(false),
    force: z.boolean().default(false),
  })
  .superRefine((v, ctx) => {
    if (v.action === "upgrade") {
      if (Boolean(v.fromRelease) === Boolean(v.fromLocal)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "upgrade action requires exactly one of fromRelease or fromLocal",
        });
      }
    } else if (v.action === "restart") {
      if (v.fromRelease || v.fromLocal) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "restart action must not specify fromRelease or fromLocal",
        });
      }
    }
  });
export type LifecycleManageToolInput = z.infer<typeof LifecycleManageToolInputSchema>;

export const HubHealthResponseSchema = z.object({
  ok: z.literal(true),
  version: z.string().min(1),
  pid: z.number().int().positive(),
  uptimeMs: z.number().int().nonnegative(),
  timestamp: z.number().int().positive(),
  profile: z.string().nullable().optional(),
  draining: z.boolean().optional(),
  nodes: z.object({
    total: z.number().int().nonnegative(),
    online: z.number().int().nonnegative(),
    onlineIds: z.array(z.string()),
  }),
});
export type HubHealthResponse = z.infer<typeof HubHealthResponseSchema>;
