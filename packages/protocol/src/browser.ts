import { z } from "zod";
import {
  ArtifactRefSchema,
  NodeCapabilitiesSchema,
  ObservatoryLatencyCategorySchema,
  ObservatoryRangeSchema,
  PlatformSchema,
} from "./common.js";
import { RecipeInputFieldSchema } from "./recipes.js";

export const BrowserTabOwnerSchema = z.enum(["bot", "human", "unmanaged"]);
export type BrowserTabOwner = z.infer<typeof BrowserTabOwnerSchema>;

export const BrowserLaunchModeSchema = z.enum(["headless", "headed", "attach"]);
export type BrowserLaunchMode = z.infer<typeof BrowserLaunchModeSchema>;

export const BrowserInputModeSchema = z.enum(["instant", "smooth", "human"]);
export type BrowserInputMode = z.infer<typeof BrowserInputModeSchema>;

export const BrowserTakeoverHandoffKindSchema = z.enum(["canvas_stream", "native_window"]);
export type BrowserTakeoverHandoffKind = z.infer<typeof BrowserTakeoverHandoffKindSchema>;

export const BrowserChallengeKindSchema = z.enum([
  "cloudflare_turnstile",
  "captcha",
  "interstitial",
  "waf_block",
  "unknown",
]);
export type BrowserChallengeKind = z.infer<typeof BrowserChallengeKindSchema>;

export const BrowserChallengeInfoSchema = z.object({
  detected: z.boolean(),
  kind: BrowserChallengeKindSchema.optional(),
  url: z.string().optional(),
  title: z.string().optional(),
  reason: z.string().optional(),
  recommendedLaunchMode: z.enum(["headed", "attach"]).optional(),
  recommendedHandoffKind: BrowserTakeoverHandoffKindSchema.optional(),
});
export type BrowserChallengeInfo = z.infer<typeof BrowserChallengeInfoSchema>;

export const BrowserTabLeaseSchema = z.object({
  leaseId: z.string().min(1),
  profileId: z.string().min(1),
  sessionId: z.string().min(1),
  tabIndex: z.number().int().nonnegative(),
  url: z.string().optional(),
  createdAt: z.number().int().positive(),
  targetId: z.string().optional(),
  lastUsedAt: z.number().int().optional(),
  owner: BrowserTabOwnerSchema.optional(),
  paused: z.boolean().optional(),
  takeoverId: z.string().min(1).nullable().optional(),
  launchMode: BrowserLaunchModeSchema.optional(),
  inputMode: BrowserInputModeSchema.optional(),
  challenge: BrowserChallengeInfoSchema.optional(),
});
export type BrowserTabLease = z.infer<typeof BrowserTabLeaseSchema>;

export const BrowserLeaseRequestSchema = z.object({
  profileId: z.string().min(1),
  sessionId: z.string().min(1),
  initialUrl: z.string().url().optional(),
  allowedDomains: z.array(z.string()).default([]),
  ephemeral: z.boolean().optional(),
  includeInitialSnapshot: z.boolean().optional(),
  launchMode: BrowserLaunchModeSchema.optional(),
  inputMode: BrowserInputModeSchema.optional(),
  autoEscalateHeaded: z.boolean().optional(),
  cdpUrl: z.string().trim().min(1).max(2048).optional(),
});
export type BrowserLeaseRequest = z.infer<typeof BrowserLeaseRequestSchema>;

export const BrowserExtractFieldSchema = z.enum([
  "text",
  "href",
  "value",
  "ariaLabel",
  "title",
  "role",
]);
export type BrowserExtractField = z.infer<typeof BrowserExtractFieldSchema>;

export const BrowserExtractSpecSchema = z.object({
  selector: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .refine((value) => !value.startsWith("-"), {
      message: 'selector must not start with "-"',
    }),
  fields: z.array(BrowserExtractFieldSchema).min(1).max(6).default(["text"]),
  limit: z.number().int().min(1).max(100).default(30),
  maxFieldChars: z.number().int().min(16).max(2000).default(300),
});
export type BrowserExtractSpec = z.infer<typeof BrowserExtractSpecSchema>;

export const BrowserFinalObserveSchema = z.enum([
  "delta_snapshot",
  "snapshot",
  "screenshot",
  "url",
  "none",
]);
export type BrowserFinalObserve = z.infer<typeof BrowserFinalObserveSchema>;

export const BrowserScreenshotFormatSchema = z.enum(["jpeg", "png"]);
export type BrowserScreenshotFormat = z.infer<typeof BrowserScreenshotFormatSchema>;

export const BrowserScreenshotCropSchema = z.object({
  x: z.number().min(0),
  y: z.number().min(0),
  width: z.number().positive(),
  height: z.number().positive(),
});
export type BrowserScreenshotCrop = z.infer<typeof BrowserScreenshotCropSchema>;

export const BrowserPopupDescriptorSchema = z.object({
  targetId: z.string().min(1).optional(),
  label: z.string().min(1).optional(),
  url: z.string(),
});
export type BrowserPopupDescriptor = z.infer<typeof BrowserPopupDescriptorSchema>;

export const BrowserStateSummarySchema = z.object({
  currentUrl: z.string().optional(),
  tabCount: z.number().int().nonnegative().optional(),
  newPopups: z.array(BrowserPopupDescriptorSchema).optional(),
  dialogOpen: z.boolean().optional(),
  refsInvalidated: z.boolean().optional(),
  paused: z.boolean().optional(),
  opsExecuted: z.number().int().nonnegative().optional(),
  hotChannelOps: z.number().int().nonnegative().optional(),
  cliFallbackOps: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  launchMode: BrowserLaunchModeSchema.optional(),
  inputMode: BrowserInputModeSchema.optional(),
  challenge: BrowserChallengeInfoSchema.optional(),
});
export type BrowserStateSummary = z.infer<typeof BrowserStateSummarySchema>;

export const BrowserAcquireResultSchema = z.object({
  lease: BrowserTabLeaseSchema,
  initialSnapshot: z.string().optional(),
  stateSummary: BrowserStateSummarySchema.optional(),
});
export type BrowserAcquireResult = z.infer<typeof BrowserAcquireResultSchema>;

export const MAX_BROWSER_DOWNLOAD_BYTES = 50 * 1024 * 1024; // 50 MiB
export const DEFAULT_BROWSER_DOWNLOAD_TIMEOUT_MS = 60_000;
export const MAX_BROWSER_LONG_ACTION_TIMEOUT_MS = 180_000;
export const MAX_BROWSER_DOWNLOAD_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MiB hard cap per chunk RPC

export const BrowserDownloadResultSchema = z.object({
  suggestedFilename: z.string().min(1),
  mimeType: z.string().min(1),
  byteSize: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  localPath: z.string().min(1).optional(),
  artifact: ArtifactRefSchema.optional(),
  downloadUrl: z.string().url().optional(),
});
export type BrowserDownloadResult = z.infer<typeof BrowserDownloadResultSchema>;

export const BrowserDownloadReadChunkParamsSchema = z.object({
  transferId: z.string().min(1).max(128),
  offset: z.number().int().nonnegative(),
  length: z.number().int().min(1).max(MAX_BROWSER_DOWNLOAD_CHUNK_BYTES),
});
export type BrowserDownloadReadChunkParams = z.infer<typeof BrowserDownloadReadChunkParamsSchema>;

export const BrowserDownloadReadChunkResultSchema = z.object({
  transferId: z.string().min(1),
  offset: z.number().int().nonnegative(),
  length: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  eof: z.boolean(),
  chunkBase64: z.string(),
});
export type BrowserDownloadReadChunkResult = z.infer<typeof BrowserDownloadReadChunkResultSchema>;

export const BrowserDownloadCleanupParamsSchema = z.object({
  transferId: z.string().min(1).max(128),
});
export type BrowserDownloadCleanupParams = z.infer<typeof BrowserDownloadCleanupParamsSchema>;

export const BrowserActionNameSchema = z.enum([
  "open",
  "back",
  "forward",
  "reload",
  "get_url",
  "snapshot",
  "get_text",
  "screenshot",
  "errors",
  "console",
  "network",
  "click",
  "dblclick",
  "hover",
  "fill",
  "insert_text",
  "press",
  "select",
  "scroll",
  "upload",
  "download",
  "wait",
  "frame",
  "dialog",
  "script",
  "extract",
]);
export type BrowserActionName = z.infer<typeof BrowserActionNameSchema>;

export const BrowserActionParamsSchema = z
  .object({
    leaseId: z.string().min(1),
    action: BrowserActionNameSchema,
    target: z.string().optional(),
    value: z.string().optional(),
    observe: z.boolean().default(true),
    delta: z.boolean().default(false),
    selector: z.string().optional(),
    direction: z.enum(["up", "down", "left", "right"]).optional(),
    amount: z.number().int().min(1).max(20_000).optional(),
    by: z.enum(["value", "label"]).optional(),
    files: z.array(z.string().min(1)).min(1).max(10).optional(),
    savePath: z.string().min(1).max(4096).optional(),
    materializeArtifact: z.boolean().optional(),
    maxBytes: z.number().int().min(1).max(MAX_BROWSER_DOWNLOAD_BYTES).optional(),
    waitMode: z.enum(["selector", "text", "url", "load"]).optional(),
    waitState: z.enum(["visible", "hidden", "attached", "detached"]).optional(),
    loadState: z.enum(["domcontentloaded", "load", "networkidle"]).optional(),
    timeoutMs: z.number().int().min(1).max(MAX_BROWSER_LONG_ACTION_TIMEOUT_MS).optional(),
    dialogAction: z.enum(["status", "accept", "dismiss"]).optional(),
    filter: z.string().optional(),
    limit: z.number().int().min(1).max(50).optional(),
    clear: z.boolean().optional(),
    fullPage: z.boolean().optional(),
    annotate: z.boolean().optional(),
    format: BrowserScreenshotFormatSchema.optional(),
    quality: z.number().int().min(10).max(100).optional(),
    maxWidth: z.number().int().min(160).max(4096).optional(),
    crop: BrowserScreenshotCropSchema.optional(),
    inlineImage: z.boolean().optional(),
    script: z.string().min(1).max(16_384).optional(),
    maxOps: z.number().int().min(1).max(80).optional(),
    finalObserve: BrowserFinalObserveSchema.optional(),
    extract: BrowserExtractSpecSchema.optional(),
  })
  .superRefine((val, ctx) => {
    if (val.timeoutMs !== undefined) {
      if (val.action === "download" || val.action === "wait") {
        if (val.timeoutMs > MAX_BROWSER_LONG_ACTION_TIMEOUT_MS) {
          ctx.addIssue({
            code: "custom",
            path: ["timeoutMs"],
            message: `timeoutMs must be <= ${MAX_BROWSER_LONG_ACTION_TIMEOUT_MS} for ${val.action} action`,
          });
        }
      } else if (val.action === "script") {
        if (val.timeoutMs > 60_000) {
          ctx.addIssue({
            code: "custom",
            path: ["timeoutMs"],
            message: "timeoutMs must be <= 60000 for script action",
          });
        }
      } else if (val.timeoutMs > 30_000) {
        ctx.addIssue({
          code: "custom",
          path: ["timeoutMs"],
          message: "timeoutMs must be <= 30000 for standard browser actions",
        });
      }
    }
    if (val.savePath !== undefined && val.savePath.includes("\0")) {
      ctx.addIssue({
        code: "custom",
        path: ["savePath"],
        message: "savePath must not contain NUL bytes",
      });
    }
  });
export type BrowserActionParams = z.infer<typeof BrowserActionParamsSchema>;

export const BrowserSsoStatusSchema = z.enum(["healthy", "expired", "error"]);
export type BrowserSsoStatus = z.infer<typeof BrowserSsoStatusSchema>;

export const BrowserSsoProbeParamsSchema = z.object({
  profileId: z.string().min(1),
  checkUrl: z.string().url(),
  /** If final URL matches this substring/pattern (e.g. '/login' or 'sso.'), mark as expired. */
  loginUrlPattern: z.string().default("login"),
  /** Optional text/selector expected when authenticated. */
  expectedSelector: z.string().optional(),
  /** Optional active leaseId to probe in-place without opening a temporary tab. */
  leaseId: z.string().min(1).optional(),
});
export type BrowserSsoProbeParams = z.infer<typeof BrowserSsoProbeParamsSchema>;

export const BrowserSsoHealthSchema = z.object({
  profileId: z.string().min(1),
  status: BrowserSsoStatusSchema,
  currentUrl: z.string().optional(),
  checkedAt: z.number().int().positive(),
  detail: z.string().optional(),
});
export type BrowserSsoHealth = z.infer<typeof BrowserSsoHealthSchema>;

export const BrowserProfileMetaSchema = z.object({
  nodeId: z.string().min(1),
  profileId: z.string().min(1),
  checkUrl: z.string().nullable().optional(),
  loginUrlPattern: z.string().nullable().optional(),
  lastSsoStatus: BrowserSsoStatusSchema.nullable().optional(),
  lastSsoUrl: z.string().nullable().optional(),
  lastSsoDetail: z.string().nullable().optional(),
  lastCheckedAt: z.number().int().positive().nullable().optional(),
  updatedAt: z.number().int().positive().optional(),
});
export type BrowserProfileMeta = z.infer<typeof BrowserProfileMetaSchema>;

export const BrowserProfileMetaUpsertSchema = z.object({
  checkUrl: z.string().url().nullable().optional(),
  loginUrlPattern: z.string().max(256).nullable().optional(),
  lastSsoStatus: BrowserSsoStatusSchema.nullable().optional(),
  lastSsoUrl: z.string().nullable().optional(),
  lastSsoDetail: z.string().max(2000).nullable().optional(),
  lastCheckedAt: z.number().int().positive().nullable().optional(),
});
export type BrowserProfileMetaUpsert = z.infer<typeof BrowserProfileMetaUpsertSchema>;

export const BrowserTakeoverStatusSchema = z.enum([
  "waiting_human",
  "in_progress",
  "completed",
  "cancelled",
  "expired",
  "superseded",
]);
export type BrowserTakeoverStatus = z.infer<typeof BrowserTakeoverStatusSchema>;

export const BrowserTakeoverOriginSchema = z.enum(["bot_request", "human_interrupt"]);
export type BrowserTakeoverOrigin = z.infer<typeof BrowserTakeoverOriginSchema>;

export const BrowserTakeoverRecordSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  botId: z.string().min(1).nullable().optional(),
  nodeId: z.string().min(1),
  profileId: z.string().min(1),
  leaseId: z.string().min(1).nullable().optional(),
  tabLabel: z.string().min(1).nullable().optional(),
  origin: BrowserTakeoverOriginSchema,
  status: BrowserTakeoverStatusSchema,
  reason: z.string(),
  hintUrl: z.string().nullable().optional(),
  checkUrl: z.string().nullable().optional(),
  loginUrlPattern: z.string().nullable().optional(),
  screenshotArtifactId: z.string().min(1).nullable().optional(),
  requestedGeneration: z.number().int().positive(),
  turnIndex: z.number().int().nonnegative().nullable().optional(),
  resolvedBy: z.string().min(1).nullable().optional(),
  resolutionNote: z.string().nullable().optional(),
  resolvedUrl: z.string().nullable().optional(),
  ssoStatus: BrowserSsoStatusSchema.nullable().optional(),
  resumeDispatchedAt: z.number().int().positive().nullable().optional(),
  createdAt: z.number().int().positive(),
  updatedAt: z.number().int().positive(),
  expiresAt: z.number().int().positive().nullable().optional(),
  handoffKind: BrowserTakeoverHandoffKindSchema.optional(),
  launchMode: BrowserLaunchModeSchema.nullable().optional(),
  autoResumeOnClear: z.boolean().optional(),
  parentSessionId: z.string().min(1).nullable().optional(),
  rootSessionId: z.string().min(1).nullable().optional(),
  workstreamId: z.string().min(1).nullable().optional(),
  delegatedFromBotName: z.string().min(1).nullable().optional(),
});
export type BrowserTakeoverRecord = z.infer<typeof BrowserTakeoverRecordSchema>;

export const BrowserTakeoverRequestInputSchema = z.object({
  nodeId: z.string().min(1).optional(),
  profileId: z.string().min(1),
  leaseId: z.string().min(1).optional(),
  reason: z.string().trim().min(1).max(2000),
  hintUrl: z.string().url().optional(),
  checkUrl: z.string().url().optional(),
  loginUrlPattern: z.string().max(256).optional(),
  origin: BrowserTakeoverOriginSchema.optional(),
  handoffKind: BrowserTakeoverHandoffKindSchema.optional(),
  launchMode: BrowserLaunchModeSchema.optional(),
  autoResumeOnClear: z.boolean().optional(),
});
export type BrowserTakeoverRequestInput = z.infer<typeof BrowserTakeoverRequestInputSchema>;

export const BrowserTakeoverCompleteInputSchema = z.object({
  runSsoProbe: z.boolean().optional(),
  checkUrl: z.string().url().optional(),
  loginUrlPattern: z.string().max(256).optional(),
  note: z.string().max(2000).optional(),
});
export type BrowserTakeoverCompleteInput = z.infer<typeof BrowserTakeoverCompleteInputSchema>;

export const BrowserTakeoverCancelInputSchema = z.object({
  reason: z.string().max(2000).optional(),
});
export type BrowserTakeoverCancelInput = z.infer<typeof BrowserTakeoverCancelInputSchema>;

export const BrowserNetworkRequestSummarySchema = z.object({
  id: z.string().min(1),
  method: z.string().min(1),
  url: z.string(),
  status: z.number().int().nonnegative().nullable().optional(),
  resourceType: z.string().optional(),
  durationMs: z.number().nonnegative().nullable().optional(),
  failed: z.boolean().optional(),
});
export type BrowserNetworkRequestSummary = z.infer<typeof BrowserNetworkRequestSummarySchema>;

export const BrowserProfileSummarySchema = z.object({
  profileId: z.string().min(1),
  activeLeaseCount: z.number().int().nonnegative(),
  streamActive: z.boolean(),
  daemonRunning: z.boolean().optional(),
  sizeBytes: z.number().int().nonnegative().nullable().optional(),
  lastUsedAt: z.number().int().nonnegative().nullable().optional(),
  lastSsoHealth: BrowserSsoHealthSchema.nullable().optional(),
  meta: BrowserProfileMetaSchema.nullable().optional(),
  leases: z.array(BrowserTabLeaseSchema).optional(),
  launchMode: BrowserLaunchModeSchema.optional(),
  hasGraphicalDesktop: z.boolean().optional(),
});
export type BrowserProfileSummary = z.infer<typeof BrowserProfileSummarySchema>;

export const BrowserListProfilesParamsSchema = z.object({
  includeSize: z.boolean().default(false),
});
export type BrowserListProfilesParams = z.infer<typeof BrowserListProfilesParamsSchema>;

export const BrowserListProfilesResultSchema = z.object({
  profiles: z.array(BrowserProfileSummarySchema),
});
export type BrowserListProfilesResult = z.infer<typeof BrowserListProfilesResultSchema>;

export const BrowserTabInfoSchema = z.object({
  tabId: z.string().min(1),
  targetId: z.string().optional(),
  label: z.string().nullable().optional(),
  title: z.string().optional(),
  url: z.string(),
  active: z.boolean(),
  leaseId: z.string().nullable().optional(),
  sessionId: z.string().nullable().optional(),
  owner: BrowserTabOwnerSchema,
  paused: z.boolean().optional(),
});
export type BrowserTabInfo = z.infer<typeof BrowserTabInfoSchema>;

export const BrowserStreamTabInfoSchema = z.object({
  tabId: z.string().min(1),
  targetId: z.string().optional(),
  label: z.string().nullable().optional(),
  title: z.string().optional(),
  url: z.string(),
  active: z.boolean(),
  leaseId: z.string().nullable().optional(),
  sessionId: z.string().nullable().optional(),
  owner: BrowserTabOwnerSchema.optional(),
  paused: z.boolean().optional(),
});
export type BrowserStreamTabInfo = z.infer<typeof BrowserStreamTabInfoSchema>;

export const BrowserListTabsParamsSchema = z.object({
  profileId: z.string().min(1),
});
export type BrowserListTabsParams = z.infer<typeof BrowserListTabsParamsSchema>;

export const BrowserListTabsResultSchema = z.object({
  profileId: z.string().min(1),
  daemonRunning: z.boolean(),
  tabs: z.array(BrowserTabInfoSchema),
});
export type BrowserListTabsResult = z.infer<typeof BrowserListTabsResultSchema>;

export const BrowserStreamModeSchema = z.enum(["spectate", "interactive"]);
export type BrowserStreamMode = z.infer<typeof BrowserStreamModeSchema>;

export const BrowserStreamFrameSchema = z.object({
  type: z.literal("frame"),
  profileId: z.string().min(1),
  viewerId: z.string().min(1).optional(),
  seq: z.number().int().nonnegative(),
  data: z.string().min(1),
  mimeType: z.string().default("image/jpeg"),
  captureTimestampMs: z.number().int().positive().optional(),
  metadata: z.object({
    deviceWidth: z.number().positive(),
    deviceHeight: z.number().positive(),
    offsetTop: z.number().optional(),
    pageScaleFactor: z.number().positive().optional(),
    scrollOffsetX: z.number().optional(),
    scrollOffsetY: z.number().optional(),
    timestampMs: z.number().int().positive().optional(),
    captureTimestampMs: z.number().int().positive().optional(),
  }),
});
export type BrowserStreamFrame = z.infer<typeof BrowserStreamFrameSchema>;

export const BrowserStreamEventSchema = z.discriminatedUnion("type", [
  BrowserStreamFrameSchema,
  z.object({
    type: z.literal("frame_clear"),
    profileId: z.string().min(1).optional(),
    viewerId: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal("status"),
    profileId: z.string().min(1).optional(),
    viewerId: z.string().min(1).optional(),
    connected: z.boolean(),
    screencasting: z.boolean(),
    recording: z.boolean().optional(),
    viewportWidth: z.number().int().nonnegative().optional(),
    viewportHeight: z.number().int().nonnegative().optional(),
    engine: z.string().min(1).optional(),
    mode: BrowserStreamModeSchema.optional(),
    interactiveLockedByOther: z.boolean().optional(),
    pausedBotCount: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("tabs"),
    profileId: z.string().min(1).optional(),
    viewerId: z.string().min(1).optional(),
    tabs: z.array(BrowserStreamTabInfoSchema),
    timestamp: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal("url"),
    profileId: z.string().min(1).optional(),
    viewerId: z.string().min(1).optional(),
    url: z.string(),
    timestamp: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal("pointer"),
    profileId: z.string().min(1).optional(),
    viewerId: z.string().min(1).optional(),
    x: z.number(),
    y: z.number(),
    action: z.enum(["move", "click", "dblclick", "hover", "scroll", "down", "up"]).optional(),
    label: z.string().optional(),
    timestamp: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal("stream_ready"),
    profileId: z.string().min(1),
    viewerId: z.string().min(1).optional(),
    streamPort: z.number().int().positive().optional(),
    mode: BrowserStreamModeSchema.optional(),
    nodePlatform: PlatformSchema.optional(),
    pausedBotCount: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("stream_closed"),
    profileId: z.string().min(1),
    viewerId: z.string().min(1).optional(),
    reason: z.string().optional(),
  }),
  z.object({
    type: z.literal("error"),
    profileId: z.string().min(1).optional(),
    viewerId: z.string().min(1).optional(),
    code: z.string().min(1).optional(),
    message: z.string(),
  }),
]);
export type BrowserStreamEvent = z.infer<typeof BrowserStreamEventSchema>;

export const BrowserMouseInputEventSchema = z.object({
  type: z.literal("input_mouse"),
  eventType: z.enum(["mousePressed", "mouseReleased", "mouseMoved", "mouseWheel"]),
  x: z.number(),
  y: z.number(),
  button: z.enum(["left", "right", "middle", "none"]).optional(),
  buttons: z.number().int().nonnegative().optional(),
  clickCount: z.number().int().nonnegative().optional(),
  deltaX: z.number().optional(),
  deltaY: z.number().optional(),
  modifiers: z.number().int().nonnegative().optional(),
});
export type BrowserMouseInputEvent = z.infer<typeof BrowserMouseInputEventSchema>;

export const BrowserKeyboardInputEventSchema = z.object({
  type: z.literal("input_keyboard"),
  eventType: z.enum(["keyDown", "keyUp", "char"]),
  key: z.string().optional(),
  code: z.string().optional(),
  text: z.string().optional(),
  windowsVirtualKeyCode: z.number().int().nonnegative().optional(),
  modifiers: z.number().int().nonnegative().optional(),
  commands: z.array(z.string().min(1)).max(16).optional(),
});
export type BrowserKeyboardInputEvent = z.infer<typeof BrowserKeyboardInputEventSchema>;

export const BrowserTouchInputEventSchema = z.object({
  type: z.literal("input_touch"),
  eventType: z.enum(["touchStart", "touchMove", "touchEnd"]),
  touchPoints: z.array(z.object({ x: z.number(), y: z.number() })),
  modifiers: z.number().int().nonnegative().optional(),
});
export type BrowserTouchInputEvent = z.infer<typeof BrowserTouchInputEventSchema>;

export const BrowserInsertTextInputEventSchema = z.object({
  type: z.literal("insert_text"),
  text: z.string(),
});
export type BrowserInsertTextInputEvent = z.infer<typeof BrowserInsertTextInputEventSchema>;

export const BrowserInputEventSchema = z.discriminatedUnion("type", [
  BrowserMouseInputEventSchema,
  BrowserKeyboardInputEventSchema,
  BrowserTouchInputEventSchema,
  BrowserInsertTextInputEventSchema,
]);
export type BrowserInputEvent = z.infer<typeof BrowserInputEventSchema>;

export const BrowserStreamAckControlSchema = z.object({
  type: z.literal("ack"),
  seq: z.number().int().nonnegative(),
});
export type BrowserStreamAckControl = z.infer<typeof BrowserStreamAckControlSchema>;

export const BrowserStreamSetModeControlSchema = z.object({
  type: z.literal("set_mode"),
  mode: BrowserStreamModeSchema,
  leaseId: z.string().min(1).optional(),
  takeoverId: z.string().min(1).optional(),
});
export type BrowserStreamSetModeControl = z.infer<typeof BrowserStreamSetModeControlSchema>;

export const BrowserStreamClientControlSchema = z.discriminatedUnion("type", [
  BrowserStreamAckControlSchema,
  BrowserStreamSetModeControlSchema,
  BrowserMouseInputEventSchema,
  BrowserKeyboardInputEventSchema,
  BrowserTouchInputEventSchema,
  BrowserInsertTextInputEventSchema,
]);
export type BrowserStreamClientControl = z.infer<typeof BrowserStreamClientControlSchema>;

export const BrowserStreamStartParamsSchema = z.object({
  profileId: z.string().min(1),
  viewerId: z.string().min(1).optional(),
  maxFps: z.number().int().min(1).max(30).default(15),
});
export type BrowserStreamStartParams = z.infer<typeof BrowserStreamStartParamsSchema>;

export const BrowserPauseLeaseParamsSchema = z.object({
  leaseId: z.string().min(1),
  takeoverId: z.string().min(1).optional(),
});
export type BrowserPauseLeaseParams = z.infer<typeof BrowserPauseLeaseParamsSchema>;

export const BrowserResumeLeaseParamsSchema = z.object({
  leaseId: z.string().min(1),
  takeoverId: z.string().min(1).optional(),
});
export type BrowserResumeLeaseParams = z.infer<typeof BrowserResumeLeaseParamsSchema>;

export const BrowserFocusTabParamsSchema = z.object({
  profileId: z.string().min(1),
  target: z.string().min(1),
});
export type BrowserFocusTabParams = z.infer<typeof BrowserFocusTabParamsSchema>;

export const BrowserCloseTabParamsSchema = z.object({
  profileId: z.string().min(1),
  target: z.string().min(1),
});
export type BrowserCloseTabParams = z.infer<typeof BrowserCloseTabParamsSchema>;

export const BrowserEscalateModeParamsSchema = z.object({
  profileId: z.string().min(1),
  leaseId: z.string().min(1).optional(),
  targetMode: z.literal("headed").default("headed"),
  inputMode: BrowserInputModeSchema.optional(),
  focusWindow: z.boolean().optional(),
});
export type BrowserEscalateModeParams = z.infer<typeof BrowserEscalateModeParamsSchema>;

export const BrowserEscalateModeResultSchema = z.object({
  profileId: z.string().min(1),
  launchMode: BrowserLaunchModeSchema,
  inputMode: BrowserInputModeSchema.optional(),
  escalated: z.boolean(),
  focused: z.boolean().optional(),
  leaseIds: z.array(z.string().min(1)),
  leases: z.array(BrowserTabLeaseSchema).optional(),
  detail: z.string().optional(),
});
export type BrowserEscalateModeResult = z.infer<typeof BrowserEscalateModeResultSchema>;

export const BrowserFocusWindowParamsSchema = z.object({
  profileId: z.string().min(1),
  leaseId: z.string().min(1).optional(),
});
export type BrowserFocusWindowParams = z.infer<typeof BrowserFocusWindowParamsSchema>;

export const BrowserFocusWindowResultSchema = z.object({
  profileId: z.string().min(1),
  leaseId: z.string().min(1).optional(),
  focused: z.boolean(),
  tabBroughtToFront: z.boolean().optional(),
  method: z.string().optional(),
  detail: z.string().optional(),
});
export type BrowserFocusWindowResult = z.infer<typeof BrowserFocusWindowResultSchema>;

export const BrowserNavigateActionSchema = z.enum(["open", "back", "forward", "reload"]);
export type BrowserNavigateAction = z.infer<typeof BrowserNavigateActionSchema>;

export const BrowserNavigateParamsSchema = z
  .object({
    profileId: z.string().min(1),
    leaseId: z.string().min(1).optional(),
    action: BrowserNavigateActionSchema,
    url: z.string().url().optional(),
  })
  .refine((v) => v.action !== "open" || Boolean(v.url), {
    message: "url is required when action is 'open'",
    path: ["url"],
  });
export type BrowserNavigateParams = z.infer<typeof BrowserNavigateParamsSchema>;

// ---------- Browser Automation PR-3: Compiled 0-LLM Deterministic Browser Flows ----------

export const BROWSER_FLOW_SLUG_REGEX = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const BROWSER_FLOW_SAVE_AS_REGEX = /^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/;
export const BROWSER_FLOW_EPHEMERAL_REF_REGEX = /^@e\d+$/i;

export const BrowserFlowLocatorSchema = z
  .string()
  .trim()
  .min(1, "Locator must be a non-empty string")
  .max(512, "Locator must be at most 512 characters")
  .refine((value) => !value.startsWith("-"), {
    message: 'Locator must not start with "-"',
  })
  .refine((value) => {
    const stripped = value.replace(/^css=/i, "").trim();
    return !BROWSER_FLOW_EPHEMERAL_REF_REGEX.test(value) && !BROWSER_FLOW_EPHEMERAL_REF_REGEX.test(stripped);
  }, {
    message:
      "Ephemeral @eN snapshot refs cannot be persisted in a BrowserFlow; use stable locators (CSS, css=..., role=..., or text=...)",
  });
export type BrowserFlowLocator = z.infer<typeof BrowserFlowLocatorSchema>;

export const BrowserFlowStepOpSchema = z.enum([
  "open",
  "click",
  "dblclick",
  "hover",
  "fill",
  "insert_text",
  "press",
  "select",
  "scroll",
  "upload",
  "download",
  "wait",
  "extract",
  "text",
  "url",
  "dialog",
  "dismiss_if_present",
  "sleep",
]);
export type BrowserFlowStepOp = z.infer<typeof BrowserFlowStepOpSchema>;

export const BrowserFlowStepSchema = z
  .object({
    id: z.string().trim().min(1).max(64).optional(),
    op: BrowserFlowStepOpSchema,
    url: z.string().trim().min(1).max(4096).optional(),
    locators: z.array(BrowserFlowLocatorSchema).min(1).max(8).optional(),
    value: z.string().max(8192).optional(),
    by: z.enum(["value", "label"]).optional(),
    direction: z.enum(["up", "down", "left", "right"]).optional(),
    amount: z.number().int().min(1).max(20_000).optional(),
    files: z.array(z.string().min(1).max(4096)).min(1).max(10).optional(),
    savePath: z.string().min(1).max(4096).optional(),
    materializeArtifact: z.boolean().optional(),
    maxBytes: z.number().int().min(1).max(MAX_BROWSER_DOWNLOAD_BYTES).optional(),
    waitMode: z.enum(["selector", "text", "url", "load"]).optional(),
    waitState: z.enum(["visible", "hidden", "attached", "detached"]).optional(),
    loadState: z.enum(["domcontentloaded", "load", "networkidle"]).optional(),
    extract: BrowserExtractSpecSchema.optional(),
    dialogAction: z.enum(["status", "accept", "dismiss"]).optional(),
    optional: z.boolean().optional(),
    timeoutMs: z.number().int().min(1).max(MAX_BROWSER_LONG_ACTION_TIMEOUT_MS).optional(),
    saveAs: z
      .string()
      .regex(
        BROWSER_FLOW_SAVE_AS_REGEX,
        "saveAs must start with a letter or underscore and contain only letters, digits, _, or - (max 64 chars)",
      )
      .optional(),
  })
  .superRefine((step, ctx) => {
    const hasLocators = Boolean(step.locators && step.locators.length > 0);

    if (
      step.timeoutMs !== undefined &&
      step.op !== "download" &&
      step.op !== "wait" &&
      step.timeoutMs > 30_000
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["timeoutMs"],
        message: "timeoutMs must be <= 30000 for non-download/non-wait flow steps",
      });
    }
    if (step.savePath !== undefined && step.savePath.includes("\0")) {
      ctx.addIssue({
        code: "custom",
        path: ["savePath"],
        message: "savePath must not contain NUL bytes",
      });
    }
    if (step.files) {
      for (let i = 0; i < step.files.length; i += 1) {
        if (step.files[i]!.includes("\0")) {
          ctx.addIssue({
            code: "custom",
            path: ["files", i],
            message: "upload file path must not contain NUL bytes",
          });
        }
      }
    }

    if (step.extract && BROWSER_FLOW_EPHEMERAL_REF_REGEX.test(step.extract.selector.trim())) {
      ctx.addIssue({
        code: "custom",
        path: ["extract", "selector"],
        message: "Ephemeral @eN snapshot refs cannot be persisted in extract.selector",
      });
    }

    switch (step.op) {
      case "open":
        if (!step.url) {
          ctx.addIssue({
            code: "custom",
            path: ["url"],
            message: 'Flow step op "open" requires `url`',
          });
        }
        break;
      case "click":
      case "dblclick":
      case "hover":
      case "dismiss_if_present":
      case "text":
        if (!hasLocators) {
          ctx.addIssue({
            code: "custom",
            path: ["locators"],
            message: `Flow step op "${step.op}" requires at least one stable locator in \`locators\``,
          });
        }
        break;
      case "upload":
        if (!hasLocators) {
          ctx.addIssue({
            code: "custom",
            path: ["locators"],
            message: 'Flow step op "upload" requires at least one stable locator in `locators`',
          });
        }
        if (!step.files || step.files.length === 0) {
          ctx.addIssue({
            code: "custom",
            path: ["files"],
            message: 'Flow step op "upload" requires non-empty `files` array',
          });
        }
        break;
      case "download":
        // locators is optional: when provided, clicks to trigger download; when omitted, waits for active/upcoming download.
        break;
      case "fill":
      case "select":
        if (!hasLocators) {
          ctx.addIssue({
            code: "custom",
            path: ["locators"],
            message: `Flow step op "${step.op}" requires at least one stable locator in \`locators\``,
          });
        }
        if (step.value === undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["value"],
            message: `Flow step op "${step.op}" requires \`value\``,
          });
        }
        break;
      case "insert_text":
        if (step.value === undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["value"],
            message: 'Flow step op "insert_text" requires `value`',
          });
        }
        break;
      case "press":
        if (!step.value || step.value.trim().length === 0) {
          ctx.addIssue({
            code: "custom",
            path: ["value"],
            message: 'Flow step op "press" requires non-empty `value` key name',
          });
        }
        break;
      case "extract":
        if (!step.extract) {
          ctx.addIssue({
            code: "custom",
            path: ["extract"],
            message: 'Flow step op "extract" requires `extract` spec',
          });
        }
        break;
      case "scroll":
        if (!step.direction && !hasLocators) {
          ctx.addIssue({
            code: "custom",
            path: ["direction"],
            message: 'Flow step op "scroll" requires `direction` or `locators`',
          });
        }
        break;
      case "wait": {
        const mode =
          step.waitMode ??
          (step.loadState ? "load" : hasLocators ? "selector" : step.url ? "url" : step.value ? "text" : undefined);
        if (!mode) {
          ctx.addIssue({
            code: "custom",
            path: ["waitMode"],
            message: 'Flow step op "wait" requires `waitMode` (selector|text|url|load)',
          });
        } else if (mode === "selector" && !hasLocators) {
          ctx.addIssue({
            code: "custom",
            path: ["locators"],
            message: 'Flow step op "wait" with waitMode="selector" requires `locators`',
          });
        } else if (mode === "text" && (!step.value || step.value.trim().length === 0)) {
          ctx.addIssue({
            code: "custom",
            path: ["value"],
            message: 'Flow step op "wait" with waitMode="text" requires `value`',
          });
        } else if (
          mode === "url" &&
          (!step.value || step.value.trim().length === 0) &&
          (!step.url || step.url.trim().length === 0)
        ) {
          ctx.addIssue({
            code: "custom",
            path: ["value"],
            message: 'Flow step op "wait" with waitMode="url" requires `value` or `url` pattern',
          });
        }
        break;
      }
      default:
        break;
    }
  });
export type BrowserFlowStep = z.infer<typeof BrowserFlowStepSchema>;

export const BrowserFlowAssertionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("url_contains"),
    value: z.string().min(1).max(2048),
  }),
  z.object({
    type: z.literal("selector_visible"),
    locators: z.array(BrowserFlowLocatorSchema).min(1).max(8),
    timeoutMs: z.number().int().min(1).max(30_000).optional(),
  }),
  z.object({
    type: z.literal("selector_hidden"),
    locators: z.array(BrowserFlowLocatorSchema).min(1).max(8),
    timeoutMs: z.number().int().min(1).max(30_000).optional(),
  }),
  z.object({
    type: z.literal("text_contains"),
    value: z.string().min(1).max(2048),
    locators: z.array(BrowserFlowLocatorSchema).min(1).max(8).optional(),
  }),
  z.object({
    type: z.literal("extracted_min_rows"),
    key: z.string().regex(BROWSER_FLOW_SAVE_AS_REGEX),
    min: z.number().int().min(0).max(10_000),
  }),
]);
export type BrowserFlowAssertion = z.infer<typeof BrowserFlowAssertionSchema>;

export const BrowserFlowSchema = z
  .object({
    slug: z
      .string()
      .min(1)
      .max(63)
      .regex(
        BROWSER_FLOW_SLUG_REGEX,
        "Browser flow slug must be lowercase alphanumeric with hyphens (1-63 chars, starting with [a-z0-9])",
      ),
    name: z.string().trim().min(1).max(160),
    description: z.string().max(1_000).default(""),
    version: z.number().int().min(1).default(1),
    allowedDomains: z.array(z.string().trim().min(1).max(255)).max(64).default([]),
    inputs: z.array(RecipeInputFieldSchema).max(32).default([]),
    steps: z.array(BrowserFlowStepSchema).min(1).max(60),
    assertions: z.array(BrowserFlowAssertionSchema).max(16).default([]),
    tags: z.array(z.string().trim().min(1).max(64)).max(16).default([]),
    selfHealCount: z.number().int().min(0).default(0),
    lastVerifiedAt: z.number().int().positive().optional(),
  })
  .superRefine((flow, ctx) => {
    const seenInputKeys = new Set<string>();
    for (let i = 0; i < flow.inputs.length; i += 1) {
      const key = flow.inputs[i]!.key;
      if (seenInputKeys.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["inputs", i, "key"],
          message: `Duplicate browser flow input key "${key}"`,
        });
      }
      seenInputKeys.add(key);
    }

    const seenStepIds = new Set<string>();
    for (let i = 0; i < flow.steps.length; i += 1) {
      const stepId = flow.steps[i]!.id;
      if (!stepId) continue;
      if (seenStepIds.has(stepId)) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", i, "id"],
          message: `Duplicate browser flow step id "${stepId}"`,
        });
      }
      seenStepIds.add(stepId);
    }
  });
export type BrowserFlow = z.infer<typeof BrowserFlowSchema>;
export type BrowserFlowInput = z.input<typeof BrowserFlowSchema>;

export type BrowserFlowRecord = BrowserFlow & {
  path?: string;
};

export const BrowserFlowInputValueSchema = z.union([z.string(), z.number(), z.boolean()]);
export type BrowserFlowInputValue = z.infer<typeof BrowserFlowInputValueSchema>;

export const BrowserFlowRunParamsSchema = z.object({
  leaseId: z.string().min(1),
  flow: BrowserFlowSchema,
  inputs: z.record(z.string(), BrowserFlowInputValueSchema).optional(),
  startStepIndex: z.number().int().min(0).max(59).default(0),
  timeoutMs: z.number().int().min(1).max(300_000).default(45_000),
  finalObserve: BrowserFinalObserveSchema.default("none"),
});
export type BrowserFlowRunParams = z.infer<typeof BrowserFlowRunParamsSchema>;
export type BrowserFlowRunParamsInput = z.input<typeof BrowserFlowRunParamsSchema>;

export const BrowserFlowRunStatusSchema = z.enum(["completed", "needs_heal", "paused"]);
export type BrowserFlowRunStatus = z.infer<typeof BrowserFlowRunStatusSchema>;

export const BrowserFlowRunResultSchema = z.object({
  status: BrowserFlowRunStatusSchema,
  slug: z.string().min(1),
  version: z.number().int().min(1),
  stepsExecuted: z.number().int().nonnegative(),
  outputs: z.record(z.string(), z.unknown()),
  assertionsPassed: z.number().int().nonnegative().optional(),
  failedStepIndex: z.number().int().nonnegative().optional(),
  failedStep: BrowserFlowStepSchema.optional(),
  triedLocators: z.array(z.string()).optional(),
  error: z.string().optional(),
  snapshot: z.string().optional(),
  finalOutput: z.string().optional(),
  takeoverId: z.string().min(1).optional(),
  stateSummary: BrowserStateSummarySchema,
});
export type BrowserFlowRunResult = z.infer<typeof BrowserFlowRunResultSchema>;

export const BrowserFlowCompileParamsSchema = z.object({
  leaseId: z.string().min(1),
  slug: z
    .string()
    .min(1)
    .max(63)
    .regex(
      BROWSER_FLOW_SLUG_REGEX,
      "Browser flow slug must be lowercase alphanumeric with hyphens (1-63 chars, starting with [a-z0-9])",
    ),
  name: z.string().trim().min(1).max(160),
  description: z.string().max(1_000).optional(),
  allowedDomains: z.array(z.string().trim().min(1).max(255)).max(64).optional(),
  inputs: z.array(RecipeInputFieldSchema).max(32).optional(),
  assertions: z.array(BrowserFlowAssertionSchema).max(16).optional(),
  tags: z.array(z.string().trim().min(1).max(64)).max(16).optional(),
  draftSteps: z.array(BrowserFlowStepSchema).min(1).max(60).optional(),
  maxSteps: z.number().int().min(1).max(60).optional(),
});
export type BrowserFlowCompileParams = z.infer<typeof BrowserFlowCompileParamsSchema>;

export const BrowserFlowHealParamsSchema = z.object({
  slug: z
    .string()
    .min(1)
    .max(63)
    .regex(
      BROWSER_FLOW_SLUG_REGEX,
      "Browser flow slug must be lowercase alphanumeric with hyphens (1-63 chars, starting with [a-z0-9])",
    ),
  stepIndex: z.number().int().min(0).max(59),
  newLocators: z.array(BrowserFlowLocatorSchema).min(1).max(8),
  replayRemaining: z.boolean().default(false),
  leaseId: z.string().min(1).optional(),
  nodeId: z.string().min(1).optional(),
  profileId: z.string().min(1).optional(),
  inputs: z.record(z.string(), BrowserFlowInputValueSchema).optional(),
  timeoutMs: z.number().int().min(1).max(300_000).optional(),
  finalObserve: BrowserFinalObserveSchema.optional(),
  commitMessage: z.string().max(240).optional(),
});
export type BrowserFlowHealParams = z.infer<typeof BrowserFlowHealParamsSchema>;

export const NodeDoctorParamsSchema = z.object({}).default({});
export type NodeDoctorParams = z.infer<typeof NodeDoctorParamsSchema>;

export const NodeDoctorSyncScopeSchema = z.enum(["browser", "all"]);
export type NodeDoctorSyncScope = z.infer<typeof NodeDoctorSyncScopeSchema>;

export const NodeDoctorSyncParamsSchema = z.object({
  scope: NodeDoctorSyncScopeSchema.default("browser"),
  dryRun: z.boolean().default(false),
});
export type NodeDoctorSyncParams = z.infer<typeof NodeDoctorSyncParamsSchema>;

export const NodeDoctorCheckItemSchema = z.object({
  name: z.string().min(1),
  status: z.enum(["ok", "warn", "missing"]),
  expectedVersion: z.string().optional(),
  detectedVersion: z.string().optional(),
  path: z.string().nullable().optional(),
  note: z.string().optional(),
});
export type NodeDoctorCheckItem = z.infer<typeof NodeDoctorCheckItemSchema>;

export const NodeDoctorReportSchema = z.object({
  platform: z.string().min(1),
  arch: z.string().min(1),
  nodeVersion: z.string().min(1),
  osSandbox: z.string().min(1),
  checks: z.array(NodeDoctorCheckItemSchema),
  capabilities: NodeCapabilitiesSchema,
  healthy: z.boolean(),
});
export type NodeDoctorReport = z.infer<typeof NodeDoctorReportSchema>;

export const NodeDoctorSyncActionSchema = z.object({
  name: z.string().min(1),
  kind: z.enum(["standalone_binary", "npm_package"]),
  version: z.string().min(1),
  status: z.enum(["up_to_date", "planned", "installed", "skipped", "failed"]),
  url: z.string().optional(),
  expectedSha256: z.string().optional(),
  actualSha256: z.string().optional(),
  installedPath: z.string().optional(),
  command: z.string().optional(),
  note: z.string().optional(),
});
export type NodeDoctorSyncAction = z.infer<typeof NodeDoctorSyncActionSchema>;

export const NodeDoctorSyncResultSchema = z.object({
  scope: NodeDoctorSyncScopeSchema.optional(),
  platform: z.string().min(1),
  arch: z.string().min(1),
  targetKey: z.string().min(1),
  dryRun: z.boolean(),
  actions: z.array(NodeDoctorSyncActionSchema),
  allSynced: z.boolean(),
  doctor: NodeDoctorReportSchema,
  capabilities: NodeCapabilitiesSchema.optional(),
  durationMs: z.number().int().nonnegative().optional(),
});
export type NodeDoctorSyncResult = z.infer<typeof NodeDoctorSyncResultSchema>;

export const NodeCapabilitiesUpdateParamsSchema = z.object({
  nodeId: z.string().min(1).optional(),
  capabilities: NodeCapabilitiesSchema,
  timestamp: z.number().int().positive().optional(),
});
export type NodeCapabilitiesUpdateParams = z.infer<typeof NodeCapabilitiesUpdateParamsSchema>;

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

export const ObservatoryUnpricedTokensSchema = z.object({
  uncachedInput: z.number().int().nonnegative(),
  cachedInput: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
});
export type ObservatoryUnpricedTokens = z.infer<typeof ObservatoryUnpricedTokensSchema>;

export const ObservatoryDailyUsageSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  uncachedInput: z.number().int().nonnegative(),
  cachedInput: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  grossInput: z.number().int().nonnegative(),
  steps: z.number().int().nonnegative(),
  sessions: z.number().int().nonnegative(),
  estimatedCostUsd: z.number().nonnegative().nullable().optional(),
  knownCostUsd: z.number().nonnegative().nullable().optional(),
  costCoverageRatio: z.number().min(0).max(1).optional(),
  unpricedTokens: ObservatoryUnpricedTokensSchema.optional(),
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
  estimatedCostUsd: z.number().nonnegative().nullable().optional(),
  knownCostUsd: z.number().nonnegative().nullable().optional(),
  costCoverageRatio: z.number().min(0).max(1).optional(),
  unpricedTokens: ObservatoryUnpricedTokensSchema.optional(),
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
    estimatedCostUsd: z.number().nonnegative().nullable().optional(),
    knownCostUsd: z.number().nonnegative().nullable().optional(),
    costCoverageRatio: z.number().min(0).max(1).optional(),
    unpricedTokens: ObservatoryUnpricedTokensSchema.optional(),
    unpricedModels: z.array(z.string()).optional(),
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
      memoryTotalMb: z.number().nonnegative().nullable().optional(),
      readOnlyRoots: z.array(z.string()).optional(),
      agentVersion: z.string().nullable().optional(),
    }),
  ),
  dailyUsage: z.array(ObservatoryDailyUsageSchema).default([]),
  byBot: z.array(ObservatoryBotUsageSchema).default([]),
  recentRuns: z.array(ObservatoryRecentRunSchema).default([]),
  toolLatencyByCategory: z.array(ObservatoryCategoryLatencySchema).default([]),
});
export type ObservatoryOverview = z.infer<typeof ObservatoryOverviewSchema>;
export type ObservatorySummary = ObservatoryOverview;
