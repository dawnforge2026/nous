import { z } from "zod";

export const PLUGIN_MANIFEST_FILENAME = "nous-plugin.json" as const;
export const PLUGIN_DEFAULT_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024; // 2 MiB
export const PLUGIN_MAX_PAYLOAD_BYTES_CEILING = 10 * 1024 * 1024; // 10 MiB
export const PLUGIN_MIN_BACKGROUND_REFRESH_SEC = 30;
export const PLUGIN_KV_MAX_KEY_CHARS = 128;
export const PLUGIN_KV_MAX_VALUE_BYTES = 256 * 1024; // 256 KiB

export const PluginIdSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9_-]{0,63}$/,
    "Plugin identifier must match ^[a-z0-9][a-z0-9_-]{0,63}$",
  );
export type PluginId = z.infer<typeof PluginIdSchema>;

export const PluginSurfaceSlotSchema = z.enum([
  "workstreams.tab",
  "workstream.subtab",
  "sidebar.nav",
  "home.widget",
  "inspector.pane",
]);
export type PluginSurfaceSlot = z.infer<typeof PluginSurfaceSlotSchema>;

export const PluginMobileModeSchema = z.enum(["webview", "summary_only"]);
export type PluginMobileMode = z.infer<typeof PluginMobileModeSchema>;

/**
 * Pure POSIX relative path validator for plugin surface entry HTML and collector scripts.
 * Rejects absolute paths, Windows drive prefixes, backslashes, NUL/control characters,
 * `..` or `.` segments, and empty segments.
 */
export function validatePluginRelativePath(
  raw: string,
): { ok: true; normalized: string } | { ok: false; error: string } {
  if (typeof raw !== "string") {
    return { ok: false, error: "Path must be a string" };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "Path must not be empty" };
  }
  if (trimmed.length > 256) {
    return { ok: false, error: "Path must be at most 256 characters" };
  }
  if (trimmed !== raw) {
    return { ok: false, error: "Path must not have leading or trailing whitespace" };
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, error: "Path must not contain NUL or control characters" };
  }
  if (trimmed.includes("\\")) {
    return { ok: false, error: "Path must use POSIX forward slashes ('/'), not backslashes" };
  }
  if (trimmed.startsWith("/") || trimmed.startsWith("~")) {
    return { ok: false, error: "Path must be relative to the plugin directory" };
  }
  if (/^[a-zA-Z]:/.test(trimmed)) {
    return { ok: false, error: "Path must not contain a drive prefix" };
  }
  if (trimmed.endsWith("/")) {
    return { ok: false, error: "Path must point to a file, not a directory" };
  }
  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (!seg) {
      return { ok: false, error: "Path must not contain empty segments ('//')" };
    }
    if (seg === "." || seg === "..") {
      return { ok: false, error: `Path must not contain traversal segment "${seg}"` };
    }
  }
  return { ok: true, normalized: segments.join("/") };
}

export const PluginRelativePathSchema = z.string().superRefine((val, ctx) => {
  const res = validatePluginRelativePath(val);
  if (!res.ok) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: res.error,
    });
  }
});

export const PluginSurfaceSchema = z.object({
  id: PluginIdSchema,
  title: z.string().trim().min(1).max(120),
  slot: PluginSurfaceSlotSchema,
  entry: PluginRelativePathSchema,
  defaultOrder: z.number().int().min(-1000).max(10_000).optional(),
  allowSetAsSlotDefault: z.boolean().optional(),
  mobileMode: PluginMobileModeSchema.optional(),
  icon: z.string().trim().min(1).max(64).optional(),
});
export type PluginSurface = z.infer<typeof PluginSurfaceSchema>;

export const PluginExecTargetSchema = z
  .object({
    scope: z.enum(["hub", "node"]),
    nodeId: z.string().trim().min(1).max(128).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.scope === "node" && !val.nodeId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["nodeId"],
        message: 'nodeId is required when target.scope is "node"',
      });
    }
  });
export type PluginExecTarget = z.infer<typeof PluginExecTargetSchema>;

export const PluginNousQueryKindSchema = z.enum([
  "workstreams.active_with_sessions",
  "workstreams.all",
  "sessions.active",
  "state_boards.active",
  "inbox.summary",
  "nodes.summary",
  "bots.summary",
]);
export type PluginNousQueryKind = z.infer<typeof PluginNousQueryKindSchema>;

export const PluginHttpAuthTypeSchema = z.enum([
  "none",
  "bearer_env",
  "header_env",
  "bearer_file",
  "header_file",
]);
export type PluginHttpAuthType = z.infer<typeof PluginHttpAuthTypeSchema>;

export const PluginHttpAuthSchema = z
  .object({
    type: PluginHttpAuthTypeSchema.default("none"),
    envKey: z.string().trim().min(1).max(128).optional(),
    headerName: z.string().trim().min(1).max(128).optional(),
    tokenFilePath: z.string().trim().min(1).max(512).optional(),
  })
  .superRefine((val, ctx) => {
    if ((val.type === "bearer_env" || val.type === "header_env") && !val.envKey) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["envKey"],
        message: `envKey is required for auth.type "${val.type}"`,
      });
    }
    if ((val.type === "bearer_file" || val.type === "header_file") && !val.tokenFilePath) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["tokenFilePath"],
        message: `tokenFilePath is required for auth.type "${val.type}"`,
      });
    }
    if ((val.type === "header_env" || val.type === "header_file") && !val.headerName) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["headerName"],
        message: `headerName is required for auth.type "${val.type}"`,
      });
    }
  });
export type PluginHttpAuth = z.infer<typeof PluginHttpAuthSchema>;

const PluginDataSourceRefreshFields = {
  refreshIntervalSec: z.number().int().min(5).max(86_400).optional(),
  staleTtlSec: z.number().int().min(0).max(86_400).optional(),
};

const PluginDataSourceExecLimitsFields = {
  timeoutMs: z.number().int().min(1_000).max(60_000).optional(),
  maxPayloadBytes: z.number().int().min(1_024).max(PLUGIN_MAX_PAYLOAD_BYTES_CEILING).optional(),
};

export const PluginNousQueryDataSourceSchema = z.object({
  id: PluginIdSchema,
  kind: z.literal("nous_query"),
  query: PluginNousQueryKindSchema,
  ...PluginDataSourceRefreshFields,
});
export type PluginNousQueryDataSource = z.infer<typeof PluginNousQueryDataSourceSchema>;

export const PluginCommandDataSourceSchema = z.object({
  id: PluginIdSchema,
  kind: z.literal("command"),
  target: PluginExecTargetSchema,
  command: z.string().trim().min(1).max(256),
  args: z.array(z.string()).max(64).optional(),
  cwd: z.string().trim().min(1).max(512).optional(),
  ...PluginDataSourceExecLimitsFields,
  ...PluginDataSourceRefreshFields,
});
export type PluginCommandDataSource = z.infer<typeof PluginCommandDataSourceSchema>;

export const PluginHttpJsonDataSourceSchema = z.object({
  id: PluginIdSchema,
  kind: z.literal("http_json"),
  target: PluginExecTargetSchema,
  url: z.string().url().max(2_048),
  method: z.enum(["GET", "POST"]).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.string().max(1_048_576).optional(),
  auth: PluginHttpAuthSchema.optional(),
  ...PluginDataSourceExecLimitsFields,
  ...PluginDataSourceRefreshFields,
});
export type PluginHttpJsonDataSource = z.infer<typeof PluginHttpJsonDataSourceSchema>;

export const PluginCollectorRuntimeSchema = z.enum(["node", "python3"]);
export type PluginCollectorRuntime = z.infer<typeof PluginCollectorRuntimeSchema>;

export const PluginCollectorDataSourceSchema = z.object({
  id: PluginIdSchema,
  kind: z.literal("collector"),
  target: PluginExecTargetSchema,
  runtime: PluginCollectorRuntimeSchema,
  script: PluginRelativePathSchema,
  args: z.array(z.string()).max(64).optional(),
  ...PluginDataSourceExecLimitsFields,
  ...PluginDataSourceRefreshFields,
});
export type PluginCollectorDataSource = z.infer<typeof PluginCollectorDataSourceSchema>;

export const PluginDataSourceSchema = z.discriminatedUnion("kind", [
  PluginNousQueryDataSourceSchema,
  PluginCommandDataSourceSchema,
  PluginHttpJsonDataSourceSchema,
  PluginCollectorDataSourceSchema,
]);
export type PluginDataSource = z.infer<typeof PluginDataSourceSchema>;

const PluginActionBaseFields = {
  id: PluginIdSchema,
  label: z.string().trim().min(1).max(120),
  level: z.enum(["L1", "L2"]),
  confirmPrompt: z.string().trim().min(1).max(500).optional(),
  target: PluginExecTargetSchema.optional(),
  ...PluginDataSourceExecLimitsFields,
};

export const PluginCommandActionSchema = z.object({
  ...PluginActionBaseFields,
  kind: z.literal("command"),
  command: z.string().trim().min(1).max(256),
  args: z.array(z.string()).max(64).optional(),
  cwd: z.string().trim().min(1).max(512).optional(),
});
export type PluginCommandAction = z.infer<typeof PluginCommandActionSchema>;

export const PluginHttpJsonActionSchema = z.object({
  ...PluginActionBaseFields,
  kind: z.literal("http_json"),
  url: z.string().url().max(2_048),
  method: z.enum(["GET", "POST"]).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.string().max(1_048_576).optional(),
  auth: PluginHttpAuthSchema.optional(),
});
export type PluginHttpJsonAction = z.infer<typeof PluginHttpJsonActionSchema>;

export const PluginCollectorActionSchema = z.object({
  ...PluginActionBaseFields,
  kind: z.literal("collector"),
  runtime: PluginCollectorRuntimeSchema,
  script: PluginRelativePathSchema,
  args: z.array(z.string()).max(64).optional(),
});
export type PluginCollectorAction = z.infer<typeof PluginCollectorActionSchema>;

export const PluginActionSchema = z.discriminatedUnion("kind", [
  PluginCommandActionSchema,
  PluginHttpJsonActionSchema,
  PluginCollectorActionSchema,
]);
export type PluginAction = z.infer<typeof PluginActionSchema>;

export const PluginPermissionsSchema = z.object({
  hostActions: z.array(z.string().trim().min(1).max(128)).default([]),
  execNodes: z.array(z.string().trim().min(1).max(128)).default([]),
  execCommands: z.array(z.string().trim().min(1).max(256)).default([]),
  httpDomains: z.array(z.string().trim().min(1).max(256)).default([]),
  externalLinkDomains: z.array(z.string().trim().min(1).max(256)).default([]),
});
export type PluginPermissions = z.infer<typeof PluginPermissionsSchema>;
export type PluginPermissionsInput = z.input<typeof PluginPermissionsSchema>;

export const PluginManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: PluginIdSchema,
    name: z.string().trim().min(1).max(120),
    version: z.string().trim().min(1).max(64),
    description: z.string().trim().max(1_000).optional(),
    icon: z.string().trim().min(1).max(64).optional(),
    surfaces: z.array(PluginSurfaceSchema).default([]),
    dataSources: z.array(PluginDataSourceSchema).default([]),
    actions: z.array(PluginActionSchema).optional(),
    permissions: PluginPermissionsSchema,
    configSchema: z.record(z.string(), z.unknown()).optional(),
  })
  .superRefine((manifest, ctx) => {
    const surfaceIds = new Set<string>();
    for (let i = 0; i < manifest.surfaces.length; i++) {
      const s = manifest.surfaces[i]!;
      if (surfaceIds.has(s.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["surfaces", i, "id"],
          message: `Duplicate surface id "${s.id}"`,
        });
      } else {
        surfaceIds.add(s.id);
      }
    }

    const sourceIds = new Set<string>();
    for (let i = 0; i < manifest.dataSources.length; i++) {
      const ds = manifest.dataSources[i]!;
      if (sourceIds.has(ds.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["dataSources", i, "id"],
          message: `Duplicate dataSource id "${ds.id}"`,
        });
      } else {
        sourceIds.add(ds.id);
      }
    }

    const actionIds = new Set<string>();
    for (let i = 0; i < (manifest.actions ?? []).length; i++) {
      const act = manifest.actions![i]!;
      if (actionIds.has(act.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["actions", i, "id"],
          message: `Duplicate action id "${act.id}"`,
        });
      } else {
        actionIds.add(act.id);
      }
    }
  });
export type PluginManifest = z.infer<typeof PluginManifestSchema>;
export type PluginManifestInput = z.input<typeof PluginManifestSchema>;

export const PluginSummaryBadgeToneSchema = z.enum([
  "neutral",
  "accent",
  "ok",
  "warn",
  "danger",
]);
export type PluginSummaryBadgeTone = z.infer<typeof PluginSummaryBadgeToneSchema>;

export const PluginSummaryBadgeSchema = z.object({
  label: z.string().trim().min(1).max(64),
  count: z.number().int().optional(),
  tone: PluginSummaryBadgeToneSchema.optional(),
});
export type PluginSummaryBadge = z.infer<typeof PluginSummaryBadgeSchema>;

export const PluginStatusSchema = z.enum([
  "invalid",
  "pending_approval",
  "disabled",
  "enabled",
]);
export type PluginStatus = z.infer<typeof PluginStatusSchema>;

export const PluginStateRecordSchema = z.object({
  pluginId: PluginIdSchema,
  enabled: z.boolean(),
  approvedPermissionsHash: z.string().min(1).nullable(),
  config: z.record(z.string(), z.unknown()),
  slotDefaults: z.record(z.string(), z.string()),
  installedAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type PluginStateRecord = z.infer<typeof PluginStateRecordSchema>;

export const PluginSnapshotStatusSchema = z.enum(["ok", "error"]);
export type PluginSnapshotStatus = z.infer<typeof PluginSnapshotStatusSchema>;

export const PluginSnapshotRecordSchema = z.object({
  pluginId: PluginIdSchema,
  sourceId: PluginIdSchema,
  scopeKey: z.string().max(128),
  status: PluginSnapshotStatusSchema,
  payload: z.unknown().nullable(),
  summary: z.array(PluginSummaryBadgeSchema).nullable(),
  error: z.string().nullable(),
  fetchedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
});
export type PluginSnapshotRecord = z.infer<typeof PluginSnapshotRecordSchema>;

export const PluginSnapshotResponseSchema = PluginSnapshotRecordSchema.extend({
  stale: z.boolean(),
  staleReason: z.string().nullable().optional(),
  refreshing: z.boolean().optional(),
});
export type PluginSnapshotResponse = z.infer<typeof PluginSnapshotResponseSchema>;

export const PluginKvRecordSchema = z.object({
  pluginId: PluginIdSchema,
  key: z.string().min(1).max(PLUGIN_KV_MAX_KEY_CHARS),
  value: z.unknown(),
  updatedAt: z.number().int().nonnegative(),
});
export type PluginKvRecord = z.infer<typeof PluginKvRecordSchema>;

export const PluginSummaryItemSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  version: z.string().nullable(),
  description: z.string().nullable(),
  icon: z.string().nullable(),
  status: PluginStatusSchema,
  error: z.string().nullable(),
  enabled: z.boolean(),
  approved: z.boolean(),
  permissionsHash: z.string().nullable(),
  approvedPermissionsHash: z.string().nullable(),
  permissions: PluginPermissionsSchema.nullable(),
  surfaces: z.array(PluginSurfaceSchema),
  dataSources: z.array(PluginDataSourceSchema),
  actions: z.array(PluginActionSchema),
  config: z.record(z.string(), z.unknown()),
  slotDefaults: z.record(z.string(), z.string()),
  summaryBadges: z.array(PluginSummaryBadgeSchema),
  configSchema: z.record(z.string(), z.unknown()).nullable(),
  installedAt: z.number().int().nonnegative().nullable(),
  updatedAt: z.number().int().nonnegative().nullable(),
});
export type PluginSummaryItem = z.infer<typeof PluginSummaryItemSchema>;

export const PluginListResponseSchema = z.object({
  plugins: z.array(PluginSummaryItemSchema),
  pluginsDir: z.string(),
  generatedAt: z.number().int().nonnegative(),
});
export type PluginListResponse = z.infer<typeof PluginListResponseSchema>;

export const PluginReloadResponseSchema = z.object({
  ok: z.literal(true),
  plugins: z.array(PluginSummaryItemSchema),
  pluginsDir: z.string(),
  reloadedAt: z.number().int().nonnegative(),
});
export type PluginReloadResponse = z.infer<typeof PluginReloadResponseSchema>;

export const PluginApproveRequestSchema = z.object({
  enable: z.boolean().optional(),
  permissionsHash: z.string().trim().min(1).max(128).optional(),
});
export type PluginApproveRequest = z.infer<typeof PluginApproveRequestSchema>;

export const PluginApproveResponseSchema = z.object({
  ok: z.literal(true),
  plugin: PluginSummaryItemSchema,
});
export type PluginApproveResponse = z.infer<typeof PluginApproveResponseSchema>;

export const PluginStatePatchRequestSchema = z.object({
  enabled: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  slotDefaults: z.record(z.string(), z.string().nullable()).optional(),
});
export type PluginStatePatchRequest = z.infer<typeof PluginStatePatchRequestSchema>;

export const PluginStatePatchResponseSchema = z.object({
  ok: z.literal(true),
  plugin: PluginSummaryItemSchema,
});
export type PluginStatePatchResponse = z.infer<typeof PluginStatePatchResponseSchema>;

export const PluginSourceTestRequestSchema = z.object({
  scopeKey: z.string().trim().max(128).optional(),
});
export type PluginSourceTestRequest = z.infer<typeof PluginSourceTestRequestSchema>;

export const PluginSourceTestResponseSchema = z.object({
  ok: z.boolean(),
  pluginId: PluginIdSchema,
  sourceId: PluginIdSchema,
  scopeKey: z.string().max(128),
  status: PluginSnapshotStatusSchema,
  payload: z.unknown().nullable(),
  summary: z.array(PluginSummaryBadgeSchema).nullable(),
  error: z.string().nullable(),
  durationMs: z.number().int().nonnegative(),
  fetchedAt: z.number().int().nonnegative(),
});
export type PluginSourceTestResponse = z.infer<typeof PluginSourceTestResponseSchema>;

export const PluginActionInvokeRequestSchema = z.object({
  args: z.record(z.string(), z.string()).optional(),
  approvalId: z.string().trim().min(1).max(128).optional(),
});
export type PluginActionInvokeRequest = z.infer<typeof PluginActionInvokeRequestSchema>;

export const PluginActionInvokeStatusSchema = z.enum([
  "ok",
  "error",
  "pending_approval",
]);
export type PluginActionInvokeStatus = z.infer<typeof PluginActionInvokeStatusSchema>;

export const PluginActionInvokeResponseSchema = z.object({
  ok: z.boolean(),
  status: PluginActionInvokeStatusSchema,
  pluginId: PluginIdSchema,
  actionId: PluginIdSchema,
  level: z.enum(["L1", "L2"]),
  payload: z.unknown().nullable().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  error: z.string().nullable().optional(),
  approvalId: z.string().min(1).optional(),
  confirmPrompt: z.string().nullable().optional(),
});
export type PluginActionInvokeResponse = z.infer<typeof PluginActionInvokeResponseSchema>;

export const PluginSurfaceBundleResponseSchema = z.object({
  pluginId: PluginIdSchema,
  surfaceId: PluginIdSchema,
  slot: PluginSurfaceSlotSchema,
  title: z.string(),
  entry: z.string(),
  version: z.string(),
  permissionsHash: z.string(),
  externalLinkDomains: z.array(z.string()),
  html: z.string(),
  sha256: z.string(),
  fetchedAt: z.number().int().nonnegative(),
});
export type PluginSurfaceBundleResponse = z.infer<typeof PluginSurfaceBundleResponseSchema>;

export const PluginKvPutRequestSchema = z.object({
  value: z.unknown(),
});
export type PluginKvPutRequest = z.infer<typeof PluginKvPutRequestSchema>;

export const PluginKvResponseSchema = z.object({
  pluginId: PluginIdSchema,
  key: z.string(),
  found: z.boolean(),
  value: z.unknown().nullable(),
  updatedAt: z.number().int().nonnegative().nullable(),
});
export type PluginKvResponse = z.infer<typeof PluginKvResponseSchema>;

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue);
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) {
        out[key] = canonicalizeJsonValue(v);
      }
    }
    return out;
  }
  return value;
}

function projectExecutableDataSource(ds: PluginDataSource): Record<string, unknown> {
  if (ds.kind === "nous_query") {
    return {
      id: ds.id,
      kind: ds.kind,
      query: ds.query,
    };
  }
  if (ds.kind === "command") {
    return {
      id: ds.id,
      kind: ds.kind,
      target: ds.target,
      command: ds.command,
      args: ds.args ?? [],
      ...(ds.cwd !== undefined ? { cwd: ds.cwd } : {}),
      ...(ds.timeoutMs !== undefined ? { timeoutMs: ds.timeoutMs } : {}),
      ...(ds.maxPayloadBytes !== undefined ? { maxPayloadBytes: ds.maxPayloadBytes } : {}),
    };
  }
  if (ds.kind === "http_json") {
    return {
      id: ds.id,
      kind: ds.kind,
      target: ds.target,
      url: ds.url,
      method: ds.method ?? "GET",
      headers: ds.headers ?? {},
      ...(ds.body !== undefined ? { body: ds.body } : {}),
      ...(ds.auth !== undefined ? { auth: ds.auth } : {}),
      ...(ds.timeoutMs !== undefined ? { timeoutMs: ds.timeoutMs } : {}),
      ...(ds.maxPayloadBytes !== undefined ? { maxPayloadBytes: ds.maxPayloadBytes } : {}),
    };
  }
  return {
    id: ds.id,
    kind: ds.kind,
    target: ds.target,
    runtime: ds.runtime,
    script: ds.script,
    args: ds.args ?? [],
    ...(ds.timeoutMs !== undefined ? { timeoutMs: ds.timeoutMs } : {}),
    ...(ds.maxPayloadBytes !== undefined ? { maxPayloadBytes: ds.maxPayloadBytes } : {}),
  };
}

function projectExecutableAction(act: PluginAction): Record<string, unknown> {
  const base = {
    id: act.id,
    level: act.level,
    kind: act.kind,
    ...(act.target !== undefined ? { target: act.target } : {}),
    ...(act.timeoutMs !== undefined ? { timeoutMs: act.timeoutMs } : {}),
    ...(act.maxPayloadBytes !== undefined ? { maxPayloadBytes: act.maxPayloadBytes } : {}),
  };
  if (act.kind === "command") {
    return {
      ...base,
      command: act.command,
      args: act.args ?? [],
      ...(act.cwd !== undefined ? { cwd: act.cwd } : {}),
    };
  }
  if (act.kind === "http_json") {
    return {
      ...base,
      url: act.url,
      method: act.method ?? "GET",
      headers: act.headers ?? {},
      ...(act.body !== undefined ? { body: act.body } : {}),
      ...(act.auth !== undefined ? { auth: act.auth } : {}),
    };
  }
  return {
    ...base,
    runtime: act.runtime,
    script: act.script,
    args: act.args ?? [],
  };
}

/**
 * Produces a deterministic canonical JSON representation of a plugin's security-sensitive
 * permissions and executable definitions (`permissions`, `dataSources`, `actions`),
 * excluding pure UI surface metadata/HTML so UI-only hot reloads never invalidate approvals.
 */
export function canonicalizePluginPermissionsPayload(manifest: PluginManifest): string {
  const sortedUnique = (arr: readonly string[]) => [...new Set(arr)].sort();
  const payload = {
    schemaVersion: manifest.schemaVersion,
    id: manifest.id,
    permissions: {
      hostActions: sortedUnique(manifest.permissions.hostActions),
      execNodes: sortedUnique(manifest.permissions.execNodes),
      execCommands: sortedUnique(manifest.permissions.execCommands),
      httpDomains: sortedUnique(manifest.permissions.httpDomains.map((d) => d.toLowerCase())),
      externalLinkDomains: sortedUnique(
        manifest.permissions.externalLinkDomains.map((d) => d.toLowerCase()),
      ),
    },
    dataSources: [...manifest.dataSources]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(projectExecutableDataSource),
    actions: [...(manifest.actions ?? [])]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(projectExecutableAction),
  };
  return JSON.stringify(canonicalizeJsonValue(payload));
}
