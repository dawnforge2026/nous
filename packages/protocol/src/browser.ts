import { z } from "zod";
import {
  NodeCapabilitiesSchema,
  ObservatoryLatencyCategorySchema,
  ObservatoryRangeSchema,
  PlatformSchema,
} from "./common.js";

export const BrowserTabLeaseSchema = z.object({
  leaseId: z.string().min(1),
  profileId: z.string().min(1),
  sessionId: z.string().min(1),
  tabIndex: z.number().int().nonnegative(),
  url: z.string().optional(),
  createdAt: z.number().int().positive(),
});
export type BrowserTabLease = z.infer<typeof BrowserTabLeaseSchema>;

export const BrowserLeaseRequestSchema = z.object({
  profileId: z.string().min(1),
  sessionId: z.string().min(1),
  initialUrl: z.string().url().optional(),
  allowedDomains: z.array(z.string()).default([]),
});
export type BrowserLeaseRequest = z.infer<typeof BrowserLeaseRequestSchema>;

export const BrowserActionParamsSchema = z.object({
  leaseId: z.string().min(1),
  action: z.enum(["open", "snapshot", "click", "fill", "get_text", "errors", "insert_text", "screenshot"]),
  target: z.string().optional(),
  value: z.string().optional(),
  observe: z.boolean().default(true),
  delta: z.boolean().default(false),
});
export type BrowserActionParams = z.infer<typeof BrowserActionParamsSchema>;

export const BrowserSsoProbeParamsSchema = z.object({
  profileId: z.string().min(1),
  checkUrl: z.string().url(),
  /** If final URL matches this substring/pattern (e.g. '/login' or 'sso.'), mark as expired. */
  loginUrlPattern: z.string().default("login"),
  /** Optional text/selector expected when authenticated. */
  expectedSelector: z.string().optional(),
});
export type BrowserSsoProbeParams = z.infer<typeof BrowserSsoProbeParamsSchema>;

export const BrowserSsoHealthSchema = z.object({
  profileId: z.string().min(1),
  status: z.enum(["healthy", "expired", "error"]),
  currentUrl: z.string().optional(),
  checkedAt: z.number().int().positive(),
  detail: z.string().optional(),
});
export type BrowserSsoHealth = z.infer<typeof BrowserSsoHealthSchema>;

export const BrowserStreamFrameSchema = z.object({
  type: z.literal("frame"),
  profileId: z.string().min(1),
  seq: z.number().int().nonnegative(),
  data: z.string().min(1),
  mimeType: z.string().default("image/jpeg"),
  metadata: z.object({
    deviceWidth: z.number().positive(),
    deviceHeight: z.number().positive(),
    timestampMs: z.number().int().positive().optional(),
  }),
});
export type BrowserStreamFrame = z.infer<typeof BrowserStreamFrameSchema>;

export const BrowserInputEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("input_mouse"),
    eventType: z.enum(["mousePressed", "mouseReleased", "mouseMoved", "mouseWheel"]),
    x: z.number(),
    y: z.number(),
    button: z.enum(["left", "right", "middle", "none"]).optional(),
    clickCount: z.number().int().nonnegative().optional(),
    deltaX: z.number().optional(),
    deltaY: z.number().optional(),
  }),
  z.object({
    type: z.literal("input_keyboard"),
    eventType: z.enum(["keyDown", "keyUp", "char"]),
    key: z.string().optional(),
    code: z.string().optional(),
    text: z.string().optional(),
    modifiers: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("input_touch"),
    eventType: z.enum(["touchStart", "touchMove", "touchEnd"]),
    touchPoints: z.array(z.object({ x: z.number(), y: z.number() })),
  }),
  z.object({
    type: z.literal("insert_text"),
    text: z.string(),
  }),
]);
export type BrowserInputEvent = z.infer<typeof BrowserInputEventSchema>;

export const BrowserStreamStartParamsSchema = z.object({
  profileId: z.string().min(1),
  maxFps: z.number().int().min(1).max(30).default(15),
});
export type BrowserStreamStartParams = z.infer<typeof BrowserStreamStartParamsSchema>;

export const ObservatoryToolStatSchema = z.object({
  toolName: z.string(),
  category: z.string().optional(),
  calls: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative(),
  avgDurationMs: z.number().nonnegative(),
  maxDurationMs: z.number().nonnegative(),
});
export type ObservatoryToolStat = z.infer<typeof ObservatoryToolStatSchema>;

export const ObservatoryQueryFilterSchema = z.object({
  range: ObservatoryRangeSchema.optional(),
  rangeHours: z.number().positive().optional(),
  botId: z.string().min(1).optional(),
});
export type ObservatoryQueryFilter = z.infer<typeof ObservatoryQueryFilterSchema>;

export const ObservatoryDailyUsageSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  uncachedInput: z.number().int().nonnegative(),
  cachedInput: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  grossInput: z.number().int().nonnegative(),
  steps: z.number().int().nonnegative(),
  sessions: z.number().int().nonnegative(),
});
export type ObservatoryDailyUsage = z.infer<typeof ObservatoryDailyUsageSchema>;

export const ObservatoryBotUsageSchema = z.object({
  botId: z.string().min(1),
  name: z.string().min(1),
  slug: z.string().min(1),
  sessionCount: z.number().int().nonnegative(),
  uncachedInput: z.number().int().nonnegative(),
  cachedInput: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  grossInput: z.number().int().nonnegative(),
  cacheHitRatio: z.number().min(0).max(1),
  weightedCostUnits: z.number().int().nonnegative(),
});
export type ObservatoryBotUsage = z.infer<typeof ObservatoryBotUsageSchema>;

export const ObservatoryRecentRunBotSchema = z.object({
  botId: z.string().min(1),
  name: z.string().min(1),
});
export type ObservatoryRecentRunBot = z.infer<typeof ObservatoryRecentRunBotSchema>;

export const ObservatoryRecentRunSchema = z.object({
  rootSessionId: z.string().min(1),
  latestSessionId: z.string().min(1),
  title: z.string().nullable(),
  status: z.string().min(1),
  bots: z.array(ObservatoryRecentRunBotSchema),
  sessionCount: z.number().int().nonnegative(),
  delegationCount: z.number().int().nonnegative(),
  rolloverCount: z.number().int().nonnegative(),
  stepCount: z.number().int().nonnegative(),
  uncachedInput: z.number().int().nonnegative(),
  cachedInput: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  cacheHitRatio: z.number().min(0).max(1),
  hasDelegation: z.boolean(),
  hasRollover: z.boolean(),
  isAbnormal: z.boolean(),
  startedAt: z.number().int().positive(),
  updatedAt: z.number().int().positive(),
});
export type ObservatoryRecentRun = z.infer<typeof ObservatoryRecentRunSchema>;

export const ObservatoryCategoryLatencySchema = z.object({
  category: ObservatoryLatencyCategorySchema,
  calls: z.number().int().nonnegative(),
  p50Ms: z.number().nonnegative(),
  p95Ms: z.number().nonnegative(),
  avgMs: z.number().nonnegative(),
  errorRate: z.number().min(0).max(1),
});
export type ObservatoryCategoryLatency = z.infer<typeof ObservatoryCategoryLatencySchema>;

export const ObservatoryOverviewSchema = z.object({
  generatedAt: z.number().int().positive(),
  filters: ObservatoryQueryFilterSchema.optional(),
  tokens: z.object({
    totalInput: z.number().int().nonnegative(),
    totalCached: z.number().int().nonnegative(),
    totalOutput: z.number().int().nonnegative(),
    cacheHitRatio: z.number().min(0).max(1),
    uncachedInput: z.number().int().nonnegative().optional(),
    weightedCostUnits: z.number().int().nonnegative().optional(),
  }),
  sessions: z.object({
    total: z.number().int().nonnegative(),
    byStatus: z.record(z.string(), z.number().int().nonnegative()),
  }),
  jobs: z.object({
    total: z.number().int().nonnegative(),
    byState: z.record(z.string(), z.number().int().nonnegative()),
  }),
  drafts: z.object({
    proposed: z.number().int().nonnegative(),
    applied: z.number().int().nonnegative(),
    rejected: z.number().int().nonnegative(),
  }),
  toolStats: z.array(ObservatoryToolStatSchema),
  nodes: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      platform: PlatformSchema,
      arch: z.string(),
      status: z.string(),
      lastHeartbeat: z.number().int().nonnegative(),
      capabilities: NodeCapabilitiesSchema,
      cpuLoadPct: z.number().min(0).max(100).nullable().optional(),
      memoryUsedMb: z.number().nonnegative().nullable().optional(),
      agentVersion: z.string().nullable().optional(),
    }),
  ),
  dailyUsage: z.array(ObservatoryDailyUsageSchema).default([]),
  byBot: z.array(ObservatoryBotUsageSchema).default([]),
  recentRuns: z.array(ObservatoryRecentRunSchema).default([]),
  toolLatencyByCategory: z.array(ObservatoryCategoryLatencySchema).default([]),
});
export type ObservatoryOverview = z.infer<typeof ObservatoryOverviewSchema>;
export const ObservatorySummarySchema = ObservatoryOverviewSchema;
export type ObservatorySummary = ObservatoryOverview;
