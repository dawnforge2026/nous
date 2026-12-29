import { z } from "zod";

/**
 * Pure Zod v4 Layer 0 protocol schemas for Native Desktop Computer Use (CUA).
 * Zero `node:*` imports — safe for browser, Node, and cross-language contract validation.
 */

export const DESKTOP_CUA_PASSWORD_REDACTED = "[REDACTED_PASSWORD]" as const;

/**
 * Normalizes a verified Desktop CUA application identifier (`bundleId`, `packageFamilyName`,
 * or canonical executable path) for consistent cross-OS allowlist/denylist & isolation checks.
 */
export function normalizeDesktopCuaAppId(appId: string): string {
  return appId.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export const DesktopCuaProviderSchema = z.enum(["macos-ax", "windows-uia", "linux-atspi", "none"]);
export type DesktopCuaProvider = z.infer<typeof DesktopCuaProviderSchema>;

export const DesktopCuaPermissionStateSchema = z.enum(["granted", "denied", "unknown"]);
export type DesktopCuaPermissionState = z.infer<typeof DesktopCuaPermissionStateSchema>;

export const DesktopCuaErrorCodeSchema = z.enum([
  "DESKTOP_CUA_DISABLED",
  "PERMISSION_DENIED",
  "DESKTOP_SESSION_LOCKED",
  "DESKTOP_SESSION_DISCONNECTED",
  "SECURE_DESKTOP_ACTIVE",
  "SECURE_INPUT_ACTIVE",
  "NO_ACTIVE_DISPLAY",
  "WINDOW_MINIMIZED",
  "CAPTURE_PROTECTED",
  "ELEVATION_REQUIRED",
  "FOREGROUND_FOCUS_REQUIRED",
  "FOCUS_DENIED",
  "STALE_ELEMENT_REF",
  "APP_DENYLISTED",
  "APP_NOT_ALLOWLISTED",
  "PASSWORD_FIELD_BLOCKED",
  "WINDOWS_SESSION_0_UNSUPPORTED",
  "INSECURE_TRANSPORT_BLOCKED",
  "HELPER_UNAVAILABLE",
  "WINDOW_NOT_FOUND",
]);
export type DesktopCuaErrorCode = z.infer<typeof DesktopCuaErrorCodeSchema>;

/** Deterministic JSON-RPC 2.0 application-defined server error codes (-32000..-32099). */
export const DESKTOP_CUA_JSONRPC_ERROR_CODES: Record<DesktopCuaErrorCode, number> = {
  DESKTOP_CUA_DISABLED: -32000,
  PERMISSION_DENIED: -32001,
  DESKTOP_SESSION_LOCKED: -32002,
  DESKTOP_SESSION_DISCONNECTED: -32003,
  SECURE_DESKTOP_ACTIVE: -32004,
  SECURE_INPUT_ACTIVE: -32005,
  NO_ACTIVE_DISPLAY: -32006,
  WINDOW_MINIMIZED: -32007,
  CAPTURE_PROTECTED: -32008,
  ELEVATION_REQUIRED: -32009,
  FOREGROUND_FOCUS_REQUIRED: -32010,
  FOCUS_DENIED: -32011,
  STALE_ELEMENT_REF: -32012,
  APP_DENYLISTED: -32013,
  APP_NOT_ALLOWLISTED: -32014,
  PASSWORD_FIELD_BLOCKED: -32015,
  WINDOWS_SESSION_0_UNSUPPORTED: -32016,
  INSECURE_TRANSPORT_BLOCKED: -32017,
  HELPER_UNAVAILABLE: -32018,
  WINDOW_NOT_FOUND: -32019,
};

export const DesktopCuaSessionStateSchema = z.enum([
  "active",
  "locked",
  "disconnected",
  "session0",
  "unknown",
]);
export type DesktopCuaSessionState = z.infer<typeof DesktopCuaSessionStateSchema>;

export const DesktopCuaPermissionsSchema = z.object({
  accessibility: DesktopCuaPermissionStateSchema.optional(),
  screenRecording: DesktopCuaPermissionStateSchema.optional(),
});
export type DesktopCuaPermissions = z.infer<typeof DesktopCuaPermissionsSchema>;

export const DesktopCuaCapabilitiesSchema = z.object({
  available: z.boolean(),
  provider: DesktopCuaProviderSchema,
  backgroundInput: z.boolean(),
  helperVersion: z.string().optional(),
  helperPath: z.string().optional(),
  responsibleProcess: z.string().optional(),
  sessionState: DesktopCuaSessionStateSchema.optional(),
  permissions: DesktopCuaPermissionsSchema.optional(),
  unavailableReason: DesktopCuaErrorCodeSchema.optional(),
});
export type DesktopCuaCapabilities = z.infer<typeof DesktopCuaCapabilitiesSchema>;

export const DesktopCuaFocusPolicySchema = z.enum(["background_only", "allow_focus"]);
export type DesktopCuaFocusPolicy = z.infer<typeof DesktopCuaFocusPolicySchema>;

export const DesktopCuaAppRuleSchema = z.object({
  appId: z.string().trim().min(1),
  label: z.string().optional(),
  allowWrite: z.boolean().default(false),
  teamId: z.string().optional(),
});
export type DesktopCuaAppRule = z.infer<typeof DesktopCuaAppRuleSchema>;

export const DesktopCuaPolicyModeSchema = z.enum(["allowlist_only", "allowlist_with_l2"]);
export type DesktopCuaPolicyMode = z.infer<typeof DesktopCuaPolicyModeSchema>;

export const DesktopCuaPolicySchema = z.object({
  enabled: z.boolean().default(false),
  mode: DesktopCuaPolicyModeSchema.default("allowlist_only"),
  allowlistApps: z.array(DesktopCuaAppRuleSchema).default([]),
  denylistApps: z.array(z.string().trim().min(1)).default([]),
  allowUnlistedApps: z.boolean().default(false),
  allowInsecureTransport: z.boolean().default(false),
  screenshotTtlMs: z.number().int().min(60_000).max(86_400_000).default(900_000),
  maxScreenshotWidth: z.number().int().min(320).max(1920).default(1280),
  defaultFocusPolicy: DesktopCuaFocusPolicySchema.default("background_only"),
});
export type DesktopCuaPolicy = z.infer<typeof DesktopCuaPolicySchema>;

export const DesktopCuaSensitiveCategorySchema = z.enum([
  "password_manager",
  "security_agent",
  "terminal",
  "browser",
  "im_mail",
  "system_settings",
  "none",
]);
export type DesktopCuaSensitiveCategory = z.infer<typeof DesktopCuaSensitiveCategorySchema>;

export const DesktopCuaVerifiedAppIdentitySchema = z.object({
  appId: z.string().min(1),
  pid: z.number().int().nonnegative(),
  processStartTimeMs: z.number().int().nonnegative().optional(),
  bundleId: z.string().optional(),
  executablePath: z.string().optional(),
  packageFamilyName: z.string().optional(),
  signingTeamId: z.string().optional(),
  codeSignValid: z.boolean().optional(),
  elevated: z.boolean().optional(),
  sensitiveCategory: DesktopCuaSensitiveCategorySchema.optional(),
});
export type DesktopCuaVerifiedAppIdentity = z.infer<typeof DesktopCuaVerifiedAppIdentitySchema>;

export const DesktopCuaRectSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number().nonnegative(),
  height: z.number().nonnegative(),
});
export type DesktopCuaRect = z.infer<typeof DesktopCuaRectSchema>;

export const DesktopCuaAppInfoSchema = z.object({
  app: DesktopCuaVerifiedAppIdentitySchema,
  name: z.string(),
  active: z.boolean(),
  windowCount: z.number().int().nonnegative(),
});
export type DesktopCuaAppInfo = z.infer<typeof DesktopCuaAppInfoSchema>;

export const DesktopCuaWindowInfoSchema = z.object({
  windowId: z.string().min(1),
  pid: z.number().int().nonnegative(),
  processStartTimeMs: z.number().int().nonnegative().optional(),
  title: z.string(),
  app: DesktopCuaVerifiedAppIdentitySchema,
  bounds: DesktopCuaRectSchema,
  dpiScale: z.number().positive().default(1),
  minimized: z.boolean().default(false),
  focused: z.boolean().default(false),
  elevated: z.boolean().default(false),
});
export type DesktopCuaWindowInfo = z.infer<typeof DesktopCuaWindowInfoSchema>;

export interface DesktopCuaA11yNode {
  ref: string;
  role: string;
  name?: string;
  value?: string;
  description?: string;
  bounds?: DesktopCuaRect;
  enabled?: boolean;
  focused?: boolean;
  isPassword?: boolean;
  interactive?: boolean;
  children?: DesktopCuaA11yNode[];
}

export const DesktopCuaA11yNodeSchema: z.ZodType<DesktopCuaA11yNode> = z.lazy(() =>
  z.object({
    ref: z.string().min(1),
    role: z.string().min(1),
    name: z.string().optional(),
    value: z.string().optional(),
    description: z.string().optional(),
    bounds: DesktopCuaRectSchema.optional(),
    enabled: z.boolean().optional(),
    focused: z.boolean().optional(),
    isPassword: z.boolean().optional(),
    interactive: z.boolean().optional(),
    children: z.array(DesktopCuaA11yNodeSchema).optional(),
  }),
);

export const DesktopCuaTreeDiffChangeSchema = z.object({
  ref: z.string().min(1),
  fields: z.record(z.string(), z.unknown()),
});
export type DesktopCuaTreeDiffChange = z.infer<typeof DesktopCuaTreeDiffChangeSchema>;

export const DesktopCuaTreeDiffSchema = z.object({
  baseSnapshotId: z.string().min(1),
  added: z.array(DesktopCuaA11yNodeSchema),
  removedRefs: z.array(z.string().min(1)),
  changed: z.array(DesktopCuaTreeDiffChangeSchema),
});
export type DesktopCuaTreeDiff = z.infer<typeof DesktopCuaTreeDiffSchema>;

export const DesktopCuaCapabilitiesParamsSchema = z.object({
  refresh: z.boolean().optional(),
});
export type DesktopCuaCapabilitiesParams = z.infer<typeof DesktopCuaCapabilitiesParamsSchema>;

export const DesktopCuaAppsParamsSchema = z.object({
  includeBackground: z.boolean().optional(),
});
export type DesktopCuaAppsParams = z.infer<typeof DesktopCuaAppsParamsSchema>;

export const DesktopCuaAppsResultSchema = z.object({
  apps: z.array(DesktopCuaAppInfoSchema),
});
export type DesktopCuaAppsResult = z.infer<typeof DesktopCuaAppsResultSchema>;

export const DesktopCuaWindowsParamsSchema = z.object({
  appId: z.string().trim().min(1).optional(),
  includeMinimized: z.boolean().default(true),
});
export type DesktopCuaWindowsParams = z.infer<typeof DesktopCuaWindowsParamsSchema>;

export const DesktopCuaWindowsResultSchema = z.object({
  windows: z.array(DesktopCuaWindowInfoSchema),
});
export type DesktopCuaWindowsResult = z.infer<typeof DesktopCuaWindowsResultSchema>;

export const DesktopCuaOperationSchema = z.enum(["read", "screenshot", "write"]);
export type DesktopCuaOperation = z.infer<typeof DesktopCuaOperationSchema>;

export const DesktopCuaPolicyDecisionSchema = z.enum(["allow_l1", "require_l2", "deny"]);
export type DesktopCuaPolicyDecision = z.infer<typeof DesktopCuaPolicyDecisionSchema>;

export const DesktopCuaPreflightParamsSchema = z.object({
  windowId: z.string().min(1).optional(),
  appId: z.string().trim().min(1).optional(),
  operation: DesktopCuaOperationSchema,
});
export type DesktopCuaPreflightParams = z.infer<typeof DesktopCuaPreflightParamsSchema>;

export const DesktopCuaPreflightResultSchema = z.object({
  allowed: z.boolean(),
  reason: DesktopCuaErrorCodeSchema.optional(),
  policyDecision: DesktopCuaPolicyDecisionSchema,
  denyAllowSession: z.boolean(),
  app: DesktopCuaVerifiedAppIdentitySchema.optional(),
  windowTitle: z.string().optional(),
});
export type DesktopCuaPreflightResult = z.infer<typeof DesktopCuaPreflightResultSchema>;

export const DesktopCuaSnapshotFilterSchema = z.object({
  role: z.string().trim().min(1).max(128).optional(),
  nameContains: z.string().trim().min(1).max(256).optional(),
  maxNodes: z.number().int().min(1).max(500).optional(),
});
export type DesktopCuaSnapshotFilter = z.infer<typeof DesktopCuaSnapshotFilterSchema>;

export const DesktopCuaSnapshotParamsSchema = z.object({
  windowId: z.string().min(1),
  maxDepth: z.number().int().min(1).max(16).default(6),
  interactiveOnly: z.boolean().default(true),
  delta: z.boolean().default(false),
  baseSnapshotId: z.string().min(1).optional(),
  filter: DesktopCuaSnapshotFilterSchema.optional(),
});
export type DesktopCuaSnapshotParams = z.infer<typeof DesktopCuaSnapshotParamsSchema>;

export const DesktopCuaSnapshotResultSchema = z.object({
  snapshotId: z.string().min(1),
  windowId: z.string().min(1),
  app: DesktopCuaVerifiedAppIdentitySchema,
  bounds: DesktopCuaRectSchema,
  dpiScale: z.number().positive(),
  tree: z.array(DesktopCuaA11yNodeSchema),
  diff: DesktopCuaTreeDiffSchema.optional(),
  redactedPasswordCount: z.number().int().nonnegative(),
  nodeCount: z.number().int().nonnegative(),
});
export type DesktopCuaSnapshotResult = z.infer<typeof DesktopCuaSnapshotResultSchema>;

export const DesktopCuaImageSizeSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});
export type DesktopCuaImageSize = z.infer<typeof DesktopCuaImageSizeSchema>;

export const DesktopCuaScreenshotParamsSchema = z.object({
  windowId: z.string().min(1),
  annotated: z.boolean().default(false),
  format: z.enum(["jpeg", "png"]).default("jpeg"),
  quality: z.number().int().min(30).max(95).default(82),
  maxWidth: z.number().int().min(320).max(1920).optional(),
});
export type DesktopCuaScreenshotParams = z.infer<typeof DesktopCuaScreenshotParamsSchema>;

export const DesktopCuaScreenshotResultSchema = z.object({
  screenshotId: z.string().min(1),
  windowId: z.string().min(1),
  app: DesktopCuaVerifiedAppIdentitySchema,
  mimeType: z.enum(["image/jpeg", "image/png"]),
  base64: z.string().min(1),
  byteSize: z.number().int().nonnegative(),
  imageSizePx: DesktopCuaImageSizeSchema,
  windowBoundsLogical: DesktopCuaRectSchema,
  dpiScale: z.number().positive(),
  redactedRegionsCount: z.number().int().nonnegative(),
  borderShown: z.boolean().optional(),
  captureBackend: z.string().optional(),
});
export type DesktopCuaScreenshotResult = z.infer<typeof DesktopCuaScreenshotResultSchema>;

export const DesktopCuaPointSpaceSchema = z.enum(["image_px", "window_norm"]);
export type DesktopCuaPointSpace = z.infer<typeof DesktopCuaPointSpaceSchema>;

export const DesktopCuaPointSchema = z.object({
  x: z.number(),
  y: z.number(),
  space: DesktopCuaPointSpaceSchema,
  screenshotId: z.string().min(1).optional(),
});
export type DesktopCuaPoint = z.infer<typeof DesktopCuaPointSchema>;

export const DesktopCuaActionNameSchema = z.enum([
  "click",
  "double_click",
  "right_click",
  "set_value",
  "type_text",
  "press_key",
  "scroll",
  "focus",
  "move_resize",
  "launch_app",
]);
export type DesktopCuaActionName = z.infer<typeof DesktopCuaActionNameSchema>;

export const DesktopCuaActionTierSchema = z.enum([
  "a11y_semantic",
  "background_event",
  "foreground_input",
  "window_api",
]);
export type DesktopCuaActionTier = z.infer<typeof DesktopCuaActionTierSchema>;

export const DesktopCuaScrollDirectionSchema = z.enum(["up", "down", "left", "right"]);
export type DesktopCuaScrollDirection = z.infer<typeof DesktopCuaScrollDirectionSchema>;

export const DesktopCuaActionParamsSchema = z.object({
  windowId: z.string().min(1).optional(),
  action: DesktopCuaActionNameSchema,
  target: z.string().min(1).optional(),
  snapshotId: z.string().min(1).optional(),
  point: DesktopCuaPointSchema.optional(),
  text: z.string().optional(),
  keys: z.array(z.string().min(1)).max(8).optional(),
  direction: DesktopCuaScrollDirectionSchema.optional(),
  amount: z.number().int().min(1).max(20_000).optional(),
  bounds: DesktopCuaRectSchema.optional(),
  appId: z.string().trim().min(1).optional(),
  focusPolicy: DesktopCuaFocusPolicySchema.optional(),
});
export type DesktopCuaActionParams = z.infer<typeof DesktopCuaActionParamsSchema>;

export const DesktopCuaActionResultSchema = z.object({
  ok: z.boolean(),
  action: DesktopCuaActionNameSchema,
  windowId: z.string().min(1).optional(),
  tierUsed: DesktopCuaActionTierSchema.optional(),
  focusChanged: z.boolean().optional(),
  detail: z.string().optional(),
});
export type DesktopCuaActionResult = z.infer<typeof DesktopCuaActionResultSchema>;

export const DesktopCuaFinalObserveSchema = z
  .enum(["delta_snapshot", "snapshot", "screenshot", "none"])
  .default("delta_snapshot");
export type DesktopCuaFinalObserve = z.infer<typeof DesktopCuaFinalObserveSchema>;

export const DesktopCuaScriptParamsSchema = z.object({
  windowId: z.string().min(1),
  script: z.string().min(1).max(16_384),
  maxOps: z.number().int().min(1).max(80).default(40),
  timeoutMs: z.number().int().min(1_000).max(60_000).default(25_000),
  focusPolicy: DesktopCuaFocusPolicySchema.optional(),
  finalObserve: DesktopCuaFinalObserveSchema.default("delta_snapshot"),
  screenshotFormat: z.enum(["jpeg", "png"]).optional(),
  screenshotQuality: z.number().int().min(30).max(95).optional(),
  screenshotMaxWidth: z.number().int().min(320).max(1920).optional(),
  snapshotMaxDepth: z.number().int().min(1).max(16).optional(),
  snapshotInteractiveOnly: z.boolean().optional(),
});
export type DesktopCuaScriptParams = z.infer<typeof DesktopCuaScriptParamsSchema>;

export const DesktopCuaStateSummarySchema = z.object({
  windowId: z.string().min(1),
  appId: z.string().min(1),
  windowTitle: z.string().optional(),
  focused: z.boolean().optional(),
  opsExecuted: z.number().int().nonnegative(),
  helperCalls: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  lastSnapshotId: z.string().min(1).optional(),
});
export type DesktopCuaStateSummary = z.infer<typeof DesktopCuaStateSummarySchema>;

export const DesktopCuaScriptResultSchema = z.object({
  ok: z.boolean(),
  windowId: z.string().min(1),
  app: DesktopCuaVerifiedAppIdentitySchema,
  result: z.unknown().optional(),
  logs: z.array(z.string()).default([]),
  stateSummary: DesktopCuaStateSummarySchema,
  finalSnapshot: DesktopCuaSnapshotResultSchema.optional(),
  finalScreenshot: DesktopCuaScreenshotResultSchema.optional(),
});
export type DesktopCuaScriptResult = z.infer<typeof DesktopCuaScriptResultSchema>;

export const DesktopCuaShutdownResultSchema = z.object({
  ok: z.boolean(),
});
export type DesktopCuaShutdownResult = z.infer<typeof DesktopCuaShutdownResultSchema>;

export const DesktopCuaHelperMethodSchema = z.enum([
  "capabilities",
  "apps",
  "windows",
  "snapshot",
  "screenshot",
  "action",
  "shutdown",
  "ping",
  "auth",
]);
export type DesktopCuaHelperMethod = z.infer<typeof DesktopCuaHelperMethodSchema>;

export const DesktopCuaHelperRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]),
  method: DesktopCuaHelperMethodSchema,
  params: z.record(z.string(), z.unknown()).optional(),
});
export type DesktopCuaHelperRequest = z.infer<typeof DesktopCuaHelperRequestSchema>;

export const DesktopCuaHelperErrorDataSchema = z
  .object({
    errorCode: DesktopCuaErrorCodeSchema.optional(),
    retryable: z.boolean().optional(),
    detail: z.string().optional(),
    windowId: z.string().optional(),
    appId: z.string().optional(),
    target: z.string().optional(),
  })
  .catchall(z.unknown());
export type DesktopCuaHelperErrorData = z.infer<typeof DesktopCuaHelperErrorDataSchema>;

export const DesktopCuaHelperErrorSchema = z.object({
  code: z.number().int(),
  message: z.string().min(1),
  data: DesktopCuaHelperErrorDataSchema.optional(),
});
export type DesktopCuaHelperError = z.infer<typeof DesktopCuaHelperErrorSchema>;

export const DesktopCuaHelperSuccessResponseSchema = z
  .object({
    jsonrpc: z.literal("2.0"),
    id: z.union([z.string(), z.number()]),
    result: z.unknown(),
    error: z.null().optional(),
  })
  .refine((obj) => obj.result !== undefined && (obj.error === undefined || obj.error === null), {
    message: "JSON-RPC success response must include a defined result and no error",
  });
export type DesktopCuaHelperSuccessResponse = z.infer<typeof DesktopCuaHelperSuccessResponseSchema>;

export const DesktopCuaHelperErrorResponseSchema = z
  .object({
    jsonrpc: z.literal("2.0"),
    id: z.union([z.string(), z.number()]).nullable(),
    error: DesktopCuaHelperErrorSchema,
    result: z.null().optional(),
  })
  .refine((obj) => obj.result === undefined || obj.result === null, {
    message: "JSON-RPC error response must not include a non-null result",
  });
export type DesktopCuaHelperErrorResponse = z.infer<typeof DesktopCuaHelperErrorResponseSchema>;

export const DesktopCuaHelperResponseSchema = z.union([
  DesktopCuaHelperSuccessResponseSchema,
  DesktopCuaHelperErrorResponseSchema,
]);
export type DesktopCuaHelperResponse = z.infer<typeof DesktopCuaHelperResponseSchema>;
