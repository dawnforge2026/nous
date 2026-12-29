import { z } from "zod";

/**
 * Pure Zod v4 Layer 0 protocol schemas for Mobile CUA (Android & iOS).
 * Zero `node:*` imports — safe for browser, Node, and cross-language contract validation.
 */

export const MOBILE_CUA_PASSWORD_REDACTED = "[REDACTED_PASSWORD]" as const;

/**
 * Normalizes a mobile device identifier (ADB serial, iOS UDID, or hot-driver device key)
 * for consistent allowlist/denylist and dual-profile physical isolation checks.
 */
export function normalizeMobileCuaDeviceId(deviceId: string): string {
  return deviceId.trim().toLowerCase();
}

/**
 * Normalizes a mobile application identifier (Android package name or iOS bundle ID).
 */
export function normalizeMobileCuaAppId(appId: string): string {
  return appId.trim().toLowerCase();
}

/**
 * Pure zero-dependency loopback host predicate (`127.0.0.0/8`, `localhost`, `::1`, `[::1]`).
 * Fails closed for empty, unspecified (`0.0.0.0`, `::`), or non-loopback hosts.
 */
export function isLoopbackMobileHost(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return false;
  if (host === "localhost" || host === "::1" || host === "0:0:0:0:0:0:0:1") {
    return true;
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    const c = Number(ipv4Match[3]);
    const d = Number(ipv4Match[4]);
    return a === 127 && b <= 255 && c <= 255 && d <= 255;
  }
  const mappedV4 = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (mappedV4) {
    const a = Number(mappedV4[1]);
    const b = Number(mappedV4[2]);
    const c = Number(mappedV4[3]);
    const d = Number(mappedV4[4]);
    return a === 127 && b <= 255 && c <= 255 && d <= 255;
  }
  return false;
}

export const MobileCuaPlatformSchema = z.enum(["android", "ios"]);
export type MobileCuaPlatform = z.infer<typeof MobileCuaPlatformSchema>;

export const MobileCuaDeviceKindSchema = z.enum(["emulator", "simulator", "real"]);
export type MobileCuaDeviceKind = z.infer<typeof MobileCuaDeviceKindSchema>;

export const MobileCuaDeviceStateSchema = z.enum([
  "online",
  "booted",
  "offline",
  "unauthorized",
  "unknown",
]);
export type MobileCuaDeviceState = z.infer<typeof MobileCuaDeviceStateSchema>;

export const MobileCuaDriverKindSchema = z.enum([
  "adb_wire",
  "android_hot_http",
  "ios_wda_http",
  "ios_idb",
  "ios_simctl",
  "ios_devicectl",
  "mock",
  "none",
]);
export type MobileCuaDriverKind = z.infer<typeof MobileCuaDriverKindSchema>;

export const MobileCuaErrorCodeSchema = z.enum([
  "MOBILE_CUA_DISABLED",
  "DEVICE_NOT_FOUND",
  "DEVICE_OFFLINE",
  "DEVICE_UNAUTHORIZED",
  "DEVICE_DENYLISTED",
  "DEVICE_NOT_ALLOWLISTED",
  "REAL_DEVICE_NOT_ALLOWED",
  "APP_DENYLISTED",
  "APP_NOT_ALLOWLISTED",
  "PASSWORD_FIELD_BLOCKED",
  "STALE_ELEMENT_REF",
  "INSECURE_TRANSPORT_BLOCKED",
  "INSECURE_DRIVER_URL_BLOCKED",
  "DRIVER_UNAVAILABLE",
  "UNSUPPORTED_ACTION",
  "SCRIPT_TIMEOUT",
  "SCRIPT_MAX_OPS_EXCEEDED",
]);
export type MobileCuaErrorCode = z.infer<typeof MobileCuaErrorCodeSchema>;

/**
 * Deterministic JSON-RPC 2.0 application-defined server error codes for Mobile CUA
 * (`-32100..-32119`, strictly disjoint from Desktop CUA `-32000..-32019`).
 */
export const MOBILE_CUA_JSONRPC_ERROR_CODES: Record<MobileCuaErrorCode, number> = {
  MOBILE_CUA_DISABLED: -32100,
  DEVICE_NOT_FOUND: -32101,
  DEVICE_OFFLINE: -32102,
  DEVICE_UNAUTHORIZED: -32103,
  DEVICE_DENYLISTED: -32104,
  DEVICE_NOT_ALLOWLISTED: -32105,
  REAL_DEVICE_NOT_ALLOWED: -32106,
  APP_DENYLISTED: -32107,
  APP_NOT_ALLOWLISTED: -32108,
  PASSWORD_FIELD_BLOCKED: -32109,
  STALE_ELEMENT_REF: -32110,
  INSECURE_TRANSPORT_BLOCKED: -32111,
  INSECURE_DRIVER_URL_BLOCKED: -32112,
  DRIVER_UNAVAILABLE: -32113,
  UNSUPPORTED_ACTION: -32114,
  SCRIPT_TIMEOUT: -32115,
  SCRIPT_MAX_OPS_EXCEEDED: -32116,
};

export const MobileCuaDeviceRuleSchema = z.object({
  deviceId: z.string().trim().min(1),
  platform: MobileCuaPlatformSchema.optional(),
  kind: MobileCuaDeviceKindSchema.optional(),
  label: z.string().optional(),
  allowWrite: z.boolean().default(false),
});
export type MobileCuaDeviceRule = z.infer<typeof MobileCuaDeviceRuleSchema>;

export const MobileCuaAppRuleSchema = z.object({
  appId: z.string().trim().min(1),
  allowWrite: z.boolean().default(false),
  label: z.string().optional(),
});
export type MobileCuaAppRule = z.infer<typeof MobileCuaAppRuleSchema>;

export const MobileCuaPolicyModeSchema = z.enum(["allowlist_only", "allowlist_with_l2"]);
export type MobileCuaPolicyMode = z.infer<typeof MobileCuaPolicyModeSchema>;

export const MobileCuaPolicySchema = z.object({
  enabled: z.boolean().default(false),
  mode: MobileCuaPolicyModeSchema.default("allowlist_only"),
  allowlistDevices: z.array(MobileCuaDeviceRuleSchema).default([]),
  denylistDevices: z.array(z.string().trim().min(1)).default([]),
  allowlistApps: z.array(MobileCuaAppRuleSchema).default([]),
  denylistApps: z.array(z.string().trim().min(1)).default([]),
  allowUnlistedDevices: z.boolean().default(false),
  allowRealDevices: z.boolean().default(false),
  screenshotTtlMs: z.number().int().min(60_000).max(86_400_000).default(900_000),
  maxScreenshotWidth: z.number().int().min(320).max(1920).default(1080),
  adbHost: z
    .string()
    .trim()
    .min(1)
    .default("127.0.0.1")
    .refine((host) => isLoopbackMobileHost(host), {
      message: "adbHost must be a loopback address (127.0.0.1, localhost, or ::1)",
    }),
  adbPort: z.number().int().min(1).max(65535).default(5037),
  hotDriverUrls: z.record(z.string(), z.string()).default({}),
});
export type MobileCuaPolicy = z.infer<typeof MobileCuaPolicySchema>;

export const MobileCuaCapabilitiesSchema = z.object({
  available: z.boolean(),
  androidAvailable: z.boolean(),
  iosAvailable: z.boolean(),
  adbWireAvailable: z.boolean(),
  simctlAvailable: z.boolean(),
  devicectlAvailable: z.boolean(),
  idbAvailable: z.boolean(),
  unavailableReason: MobileCuaErrorCodeSchema.optional(),
});
export type MobileCuaCapabilities = z.infer<typeof MobileCuaCapabilitiesSchema>;

export const MobileCuaSensitiveCategorySchema = z.enum([
  "password_manager",
  "authenticator",
  "banking",
  "messaging",
  "system_settings",
  "none",
]);
export type MobileCuaSensitiveCategory = z.infer<typeof MobileCuaSensitiveCategorySchema>;

export const MobileCuaRectSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number().nonnegative(),
  height: z.number().nonnegative(),
});
export type MobileCuaRect = z.infer<typeof MobileCuaRectSchema>;

export const MobileCuaScreenSizeSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  density: z.number().positive().optional(),
});
export type MobileCuaScreenSize = z.infer<typeof MobileCuaScreenSizeSchema>;

export const MobileCuaImageSizeSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});
export type MobileCuaImageSize = z.infer<typeof MobileCuaImageSizeSchema>;

export const MobileCuaDeviceInfoSchema = z.object({
  deviceId: z.string().min(1),
  name: z.string().min(1),
  platform: MobileCuaPlatformSchema,
  kind: MobileCuaDeviceKindSchema,
  state: MobileCuaDeviceStateSchema,
  osVersion: z.string().optional(),
  model: z.string().optional(),
  screenSize: MobileCuaScreenSizeSchema.optional(),
  foregroundApp: z.string().optional(),
  foregroundSensitiveCategory: MobileCuaSensitiveCategorySchema.optional(),
  driver: MobileCuaDriverKindSchema,
});
export type MobileCuaDeviceInfo = z.infer<typeof MobileCuaDeviceInfoSchema>;

export interface MobileCuaElementNode {
  ref: string;
  role: string;
  resourceId?: string;
  accessibilityId?: string;
  text?: string;
  contentDesc?: string;
  bounds?: MobileCuaRect;
  clickable?: boolean;
  editable?: boolean;
  scrollable?: boolean;
  enabled?: boolean;
  focused?: boolean;
  selected?: boolean;
  checked?: boolean;
  isPassword?: boolean;
  interactive?: boolean;
  children?: MobileCuaElementNode[];
}

export const MobileCuaElementNodeSchema: z.ZodType<MobileCuaElementNode> = z.lazy(() =>
  z.object({
    ref: z.string().min(1),
    role: z.string().min(1),
    resourceId: z.string().optional(),
    accessibilityId: z.string().optional(),
    text: z.string().optional(),
    contentDesc: z.string().optional(),
    bounds: MobileCuaRectSchema.optional(),
    clickable: z.boolean().optional(),
    editable: z.boolean().optional(),
    scrollable: z.boolean().optional(),
    enabled: z.boolean().optional(),
    focused: z.boolean().optional(),
    selected: z.boolean().optional(),
    checked: z.boolean().optional(),
    isPassword: z.boolean().optional(),
    interactive: z.boolean().optional(),
    children: z.array(MobileCuaElementNodeSchema).optional(),
  }),
);

export const MobileCuaTreeDiffChangeSchema = z.object({
  ref: z.string().min(1),
  fields: z.record(z.string(), z.unknown()),
});
export type MobileCuaTreeDiffChange = z.infer<typeof MobileCuaTreeDiffChangeSchema>;

export const MobileCuaTreeDiffSchema = z.object({
  baseSnapshotId: z.string().min(1),
  added: z.array(MobileCuaElementNodeSchema),
  removedRefs: z.array(z.string().min(1)),
  changed: z.array(MobileCuaTreeDiffChangeSchema),
});
export type MobileCuaTreeDiff = z.infer<typeof MobileCuaTreeDiffSchema>;

export const MobileCuaSnapshotFilterSchema = z.object({
  role: z.string().trim().min(1).max(128).optional(),
  textContains: z.string().trim().min(1).max(256).optional(),
  resourceId: z.string().trim().min(1).max(256).optional(),
  accessibilityId: z.string().trim().min(1).max(256).optional(),
  maxNodes: z.number().int().min(1).max(500).optional(),
});
export type MobileCuaSnapshotFilter = z.infer<typeof MobileCuaSnapshotFilterSchema>;

export const MobileCuaCapabilitiesParamsSchema = z.object({
  refresh: z.boolean().optional(),
});
export type MobileCuaCapabilitiesParams = z.infer<typeof MobileCuaCapabilitiesParamsSchema>;

export const MobileCuaDevicesParamsSchema = z.object({
  platform: MobileCuaPlatformSchema.optional(),
  includeOffline: z.boolean().default(false),
});
export type MobileCuaDevicesParams = z.infer<typeof MobileCuaDevicesParamsSchema>;

export const MobileCuaDevicesResultSchema = z.object({
  devices: z.array(MobileCuaDeviceInfoSchema),
});
export type MobileCuaDevicesResult = z.infer<typeof MobileCuaDevicesResultSchema>;

export const MobileCuaSnapshotParamsSchema = z.object({
  deviceId: z.string().trim().min(1),
  maxDepth: z.number().int().min(1).max(24).default(12),
  interactiveOnly: z.boolean().default(true),
  delta: z.boolean().default(false),
  baseSnapshotId: z.string().trim().min(1).optional(),
  filter: MobileCuaSnapshotFilterSchema.optional(),
});
export type MobileCuaSnapshotParams = z.infer<typeof MobileCuaSnapshotParamsSchema>;

export const MobileCuaSnapshotResultSchema = z.object({
  snapshotId: z.string().min(1),
  deviceId: z.string().min(1),
  platform: MobileCuaPlatformSchema,
  foregroundApp: z.string().optional(),
  screenSize: MobileCuaScreenSizeSchema.optional(),
  driverUsed: MobileCuaDriverKindSchema,
  tree: z.array(MobileCuaElementNodeSchema),
  diff: MobileCuaTreeDiffSchema.optional(),
  redactedPasswordCount: z.number().int().nonnegative(),
  nodeCount: z.number().int().nonnegative(),
});
export type MobileCuaSnapshotResult = z.infer<typeof MobileCuaSnapshotResultSchema>;

export const MobileCuaScreenshotParamsSchema = z.object({
  deviceId: z.string().trim().min(1),
  format: z.enum(["jpeg", "png"]).default("png"),
  quality: z.number().int().min(30).max(95).optional(),
  maxWidth: z.number().int().min(320).max(1920).optional(),
});
export type MobileCuaScreenshotParams = z.infer<typeof MobileCuaScreenshotParamsSchema>;

export const MobileCuaScreenshotResultSchema = z.object({
  screenshotId: z.string().min(1),
  deviceId: z.string().min(1),
  platform: MobileCuaPlatformSchema,
  foregroundApp: z.string().optional(),
  mimeType: z.enum(["image/jpeg", "image/png"]),
  base64: z.string().min(1),
  byteSize: z.number().int().nonnegative(),
  imageSizePx: MobileCuaImageSizeSchema.optional(),
  screenSize: MobileCuaScreenSizeSchema.optional(),
  driverUsed: MobileCuaDriverKindSchema,
});
export type MobileCuaScreenshotResult = z.infer<typeof MobileCuaScreenshotResultSchema>;

export const MobileCuaPointSpaceSchema = z.enum(["screen_norm", "image_px"]);
export type MobileCuaPointSpace = z.infer<typeof MobileCuaPointSpaceSchema>;

export const MobileCuaPointSchema = z
  .object({
    x: z.number().finite(),
    y: z.number().finite(),
    space: MobileCuaPointSpaceSchema,
    screenshotId: z.string().trim().min(1).optional(),
  })
  .superRefine((pt, ctx) => {
    if (pt.space === "screen_norm") {
      if (pt.x < 0 || pt.x > 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["x"],
          message: 'screen_norm x must be within [0, 1]',
        });
      }
      if (pt.y < 0 || pt.y > 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["y"],
          message: 'screen_norm y must be within [0, 1]',
        });
      }
    } else if (pt.space === "image_px") {
      if (pt.x < 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["x"],
          message: "image_px x must be non-negative",
        });
      }
      if (pt.y < 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["y"],
          message: "image_px y must be non-negative",
        });
      }
    }
  });
export type MobileCuaPoint = z.infer<typeof MobileCuaPointSchema>;

export const MobileCuaFinalObserveSchema = z
  .enum(["delta_snapshot", "snapshot", "screenshot", "none"])
  .default("delta_snapshot");
export type MobileCuaFinalObserve = z.infer<typeof MobileCuaFinalObserveSchema>;

export const MobileCuaStateSummarySchema = z.object({
  deviceId: z.string().min(1),
  platform: MobileCuaPlatformSchema,
  kind: MobileCuaDeviceKindSchema,
  foregroundApp: z.string().optional(),
  driverUsed: MobileCuaDriverKindSchema,
  opsExecuted: z.number().int().nonnegative(),
  driverCalls: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  lastSnapshotId: z.string().min(1).optional(),
});
export type MobileCuaStateSummary = z.infer<typeof MobileCuaStateSummarySchema>;

export const MobileCuaActionNameSchema = z.enum([
  "tap",
  "double_tap",
  "long_press",
  "swipe",
  "type_text",
  "press_key",
  "back",
  "home",
  "launch_app",
  "stop_app",
  "open_url",
]);
export type MobileCuaActionName = z.infer<typeof MobileCuaActionNameSchema>;

export const MobileCuaSwipeDirectionSchema = z.enum(["up", "down", "left", "right"]);
export type MobileCuaSwipeDirection = z.infer<typeof MobileCuaSwipeDirectionSchema>;

export const MobileCuaActionParamsSchema = z.object({
  deviceId: z.string().trim().min(1),
  action: MobileCuaActionNameSchema,
  target: z.string().trim().min(1).optional(),
  snapshotId: z.string().trim().min(1).optional(),
  point: MobileCuaPointSchema.optional(),
  endPoint: MobileCuaPointSchema.optional(),
  direction: MobileCuaSwipeDirectionSchema.optional(),
  durationMs: z.number().int().min(50).max(5_000).optional(),
  text: z.string().optional(),
  key: z.string().trim().min(1).max(64).optional(),
  appId: z.string().trim().min(1).max(256).optional(),
  url: z.string().trim().min(1).max(2048).optional(),
  finalObserve: z
    .enum(["delta_snapshot", "snapshot", "screenshot", "none"])
    .default("none"),
});
export type MobileCuaActionParams = z.infer<typeof MobileCuaActionParamsSchema>;

export const MobileCuaActionResultSchema = z.object({
  ok: z.boolean(),
  action: MobileCuaActionNameSchema,
  deviceId: z.string().min(1),
  platform: MobileCuaPlatformSchema,
  driverUsed: MobileCuaDriverKindSchema,
  detail: z.string().optional(),
  finalSnapshot: MobileCuaSnapshotResultSchema.optional(),
  finalScreenshot: MobileCuaScreenshotResultSchema.optional(),
});
export type MobileCuaActionResult = z.infer<typeof MobileCuaActionResultSchema>;

export const MobileCuaScriptParamsSchema = z.object({
  deviceId: z.string().trim().min(1),
  script: z.string().min(1).max(16_384),
  maxOps: z.number().int().min(1).max(80).default(40),
  timeoutMs: z.number().int().min(1_000).max(60_000).default(25_000),
  finalObserve: MobileCuaFinalObserveSchema.default("delta_snapshot"),
  snapshotMaxDepth: z.number().int().min(1).max(24).optional(),
  snapshotInteractiveOnly: z.boolean().optional(),
  screenshotFormat: z.enum(["jpeg", "png"]).optional(),
  screenshotMaxWidth: z.number().int().min(320).max(1920).optional(),
});
export type MobileCuaScriptParams = z.infer<typeof MobileCuaScriptParamsSchema>;

export const MobileCuaScriptResultSchema = z.object({
  ok: z.boolean(),
  deviceId: z.string().min(1),
  platform: MobileCuaPlatformSchema,
  kind: MobileCuaDeviceKindSchema,
  result: z.unknown().optional(),
  logs: z.array(z.string()).default([]),
  stateSummary: MobileCuaStateSummarySchema,
  finalSnapshot: MobileCuaSnapshotResultSchema.optional(),
  finalScreenshot: MobileCuaScreenshotResultSchema.optional(),
});
export type MobileCuaScriptResult = z.infer<typeof MobileCuaScriptResultSchema>;

export const MobileCuaOperationSchema = z.enum(["read", "screenshot", "write"]);
export type MobileCuaOperation = z.infer<typeof MobileCuaOperationSchema>;

export const MobileCuaPolicyDecisionSchema = z.enum(["allow_l1", "require_l2", "deny"]);
export type MobileCuaPolicyDecision = z.infer<typeof MobileCuaPolicyDecisionSchema>;

export const MobileCuaPreflightParamsSchema = z.object({
  deviceId: z.string().trim().min(1),
  operation: MobileCuaOperationSchema,
  appId: z.string().trim().min(1).optional(),
});
export type MobileCuaPreflightParams = z.infer<typeof MobileCuaPreflightParamsSchema>;

export const MobileCuaPreflightResultSchema = z.object({
  allowed: z.boolean(),
  reason: MobileCuaErrorCodeSchema.optional(),
  policyDecision: MobileCuaPolicyDecisionSchema,
  denyAllowSession: z.boolean(),
  device: MobileCuaDeviceInfoSchema.optional(),
  foregroundApp: z.string().optional(),
  sensitiveCategory: MobileCuaSensitiveCategorySchema.optional(),
});
export type MobileCuaPreflightResult = z.infer<typeof MobileCuaPreflightResultSchema>;
