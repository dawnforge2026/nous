import { z } from "zod";
import { ArchSchema, PlatformSchema } from "./common.js";

// ============================================================================
// Part 1: Multi-Node Agent CLI Version Audit & Safe Update Guidance
// ============================================================================

export const CliInstallSourceSchema = z.enum([
  "native",
  "homebrew_cask",
  "homebrew_formula",
  "npm_global",
  "winget",
  "acp_package",
  "unknown",
]);
export type CliInstallSource = z.infer<typeof CliInstallSourceSchema>;

export const CliUpdateStatusSchema = z.enum([
  "up_to_date",
  "outdated",
  "unknown",
  "not_installed",
  "error",
]);
export type CliUpdateStatus = z.infer<typeof CliUpdateStatusSchema>;

export const CliUpdatePlanSchema = z.object({
  runnable: z.boolean(),
  command: z.string().min(1),
  execCommand: z.string().min(1).optional(),
  execArgs: z.array(z.string()).default([]),
  note: z.string().optional(),
});
export type CliUpdatePlan = z.infer<typeof CliUpdatePlanSchema>;

export const CliVersionEntrySchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  category: z.enum(["agent_cli", "acp_adapter"]),
  providerId: z.string().min(1).optional(),
  installed: z.boolean(),
  installedVersion: z.string().nullable().default(null),
  rawVersionOutput: z.string().nullable().optional(),
  latestVersion: z.string().nullable().default(null),
  status: CliUpdateStatusSchema,
  installSource: CliInstallSourceSchema,
  caskName: z.string().min(1).optional(),
  npmPackage: z.string().min(1).optional(),
  binaryPath: z.string().nullable().optional(),
  realPath: z.string().nullable().optional(),
  writable: z.boolean().default(false),
  updatePlan: CliUpdatePlanSchema.nullable().default(null),
  checkedAt: z.number().int().nonnegative(),
  lookupError: z.string().nullable().optional(),
  probeError: z.string().nullable().optional(),
});
export type CliVersionEntry = z.infer<typeof CliVersionEntrySchema>;

export const NodeCliVersionsParamsSchema = z.object({
  force: z.boolean().default(false),
});
export type NodeCliVersionsParams = z.infer<typeof NodeCliVersionsParamsSchema>;

export const NodeCliVersionsReportSchema = z.object({
  nodeId: z.string().min(1).optional(),
  nodeName: z.string().min(1).optional(),
  platform: PlatformSchema,
  arch: ArchSchema,
  libc: z.enum(["glibc", "musl"]).optional(),
  status: z.enum(["ok", "offline", "unsupported_by_node", "error"]).default("ok"),
  checkedAt: z.number().int().nonnegative(),
  cached: z.boolean().default(false),
  entries: z.array(CliVersionEntrySchema).default([]),
  outdatedCount: z.number().int().nonnegative().default(0),
  error: z.string().nullable().optional(),
});
export type NodeCliVersionsReport = z.infer<typeof NodeCliVersionsReportSchema>;

export const FleetCliVersionsResponseSchema = z.object({
  generatedAt: z.number().int().nonnegative(),
  totalOutdated: z.number().int().nonnegative(),
  nodes: z.array(NodeCliVersionsReportSchema),
});
export type FleetCliVersionsResponse = z.infer<typeof FleetCliVersionsResponseSchema>;

export const NodeCliUpdateParamsSchema = z.object({
  cli: z.string().min(1),
  forceIfBusy: z.boolean().default(false),
});
export type NodeCliUpdateParams = z.infer<typeof NodeCliUpdateParamsSchema>;

export const CliUpdateResultSchema = z.object({
  ok: z.boolean(),
  nodeId: z.string().min(1).optional(),
  cli: z.string().min(1),
  previousVersion: z.string().nullable().default(null),
  newVersion: z.string().nullable().default(null),
  verified: z.boolean().default(false),
  command: z.string().optional(),
  stdout: z.string().default(""),
  stderr: z.string().default(""),
  exitCode: z.number().int().nullable().optional(),
  error: z.string().nullable().optional(),
  updatedAt: z.number().int().nonnegative(),
});
export type CliUpdateResult = z.infer<typeof CliUpdateResultSchema>;

// ============================================================================
// Part 2: Account-Safe Provider Plan Quota Monitor & Generic Custom Providers
// ============================================================================

export const HUB_QUOTA_NODE_ID = "hub";

export const RESERVED_QUOTA_PROVIDER_IDS = [
  "antigravity",
  "agy",
  "agy-acp",
  "codex",
  "codex-acp",
  "claude",
  "claude-acp",
  "claude-code",
  "claude-agent-acp",
] as const;

export const QuotaDataSourceSchema = z.enum([
  "official_cli",
  "official_rpc",
  "passive_session",
  "manual_oauth",
  "official_api",
  "custom_api",
  "custom_command",
]);
export type QuotaDataSource = z.infer<typeof QuotaDataSourceSchema>;

export const CustomQuotaScopeSchema = z.enum(["hub", "node"]);
export type CustomQuotaScope = z.infer<typeof CustomQuotaScopeSchema>;

export const CustomQuotaProviderIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(
    /^[a-z0-9][a-z0-9_-]{0,63}$/,
    "Provider id must be lowercase alphanumeric and may contain '-' or '_'",
  )
  .refine(
    (id) => !(RESERVED_QUOTA_PROVIDER_IDS as readonly string[]).includes(id),
    "Provider id collides with a built-in provider",
  );

const CustomQuotaHttpUrlSchema = z
  .string()
  .trim()
  .url()
  .max(2048)
  .refine((val) => {
    try {
      const parsed = new URL(val);
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      return false;
    }
  }, "URL must use http:// or https:// protocol");

export const CustomQuotaHttpAuthSchema = z
  .object({
    type: z.enum(["none", "bearer_file", "header_file"]).default("none"),
    headerName: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9-]+$/, "headerName must contain only ASCII letters, digits, or '-'")
      .optional(),
    tokenFilePath: z
      .string()
      .trim()
      .min(1)
      .max(1024)
      .refine((p) => !p.includes("\0"), "tokenFilePath must not contain null bytes")
      .optional(),
  })
  .strict()
  .superRefine((auth, ctx) => {
    if (auth.type === "bearer_file" && !auth.tokenFilePath) {
      ctx.addIssue({
        code: "custom",
        path: ["tokenFilePath"],
        message: "tokenFilePath is required when auth.type is 'bearer_file'",
      });
    }
    if (auth.type === "header_file") {
      if (!auth.headerName) {
        ctx.addIssue({
          code: "custom",
          path: ["headerName"],
          message: "headerName is required when auth.type is 'header_file'",
        });
      }
      if (!auth.tokenFilePath) {
        ctx.addIssue({
          code: "custom",
          path: ["tokenFilePath"],
          message: "tokenFilePath is required when auth.type is 'header_file'",
        });
      }
    }
  });
export type CustomQuotaHttpAuth = z.infer<typeof CustomQuotaHttpAuthSchema>;

/** Input variant for PUT upsert allowing omitted tokenFilePath when preserving an existing secret path. */
export const CustomQuotaHttpAuthUpsertSchema = z
  .object({
    type: z.enum(["none", "bearer_file", "header_file"]).default("none"),
    headerName: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9-]+$/, "headerName must contain only ASCII letters, digits, or '-'")
      .optional(),
    tokenFilePath: z
      .string()
      .trim()
      .max(1024)
      .refine((p) => !p.includes("\0"), "tokenFilePath must not contain null bytes")
      .optional(),
  })
  .strict();
export type CustomQuotaHttpAuthUpsert = z.infer<typeof CustomQuotaHttpAuthUpsertSchema>;

export const CustomQuotaHttpAuthViewSchema = z
  .object({
    type: z.enum(["none", "bearer_file", "header_file"]),
    headerName: z.string().min(1).max(128).optional(),
    hasTokenFile: z.boolean(),
    tokenFilePathMasked: z.string().min(1).max(256).optional(),
  })
  .strict();
export type CustomQuotaHttpAuthView = z.infer<typeof CustomQuotaHttpAuthViewSchema>;

export const CustomQuotaFieldMapSchema = z
  .object({
    windowLabel: z.string().trim().min(1).max(80).optional(),
    windowsPath: z.string().trim().min(1).max(256).optional(),
    usedAmount: z.string().trim().min(1).max(256).optional(),
    remainingAmount: z.string().trim().min(1).max(256).optional(),
    limitAmount: z.string().trim().min(1).max(256).optional(),
    usedPercent: z.string().trim().min(1).max(256).optional(),
    remainingPercent: z.string().trim().min(1).max(256).optional(),
    resetsAt: z.string().trim().min(1).max(256).optional(),
    currency: z.string().trim().min(1).max(256).optional(),
    defaultCurrency: z.string().trim().min(1).max(16).optional(),
    unit: z.string().trim().min(1).max(256).optional(),
    planType: z.string().trim().min(1).max(256).optional(),
    extraUsageBalance: z.string().trim().min(1).max(256).optional(),
    extraUsageLimit: z.string().trim().min(1).max(256).optional(),
    extraUsageUsed: z.string().trim().min(1).max(256).optional(),
    extraUsageCurrency: z.string().trim().min(1).max(256).optional(),
  })
  .strict();
export type CustomQuotaFieldMap = z.infer<typeof CustomQuotaFieldMapSchema>;

const CustomQuotaHttpBaseFields = {
  id: CustomQuotaProviderIdSchema,
  displayName: z.string().trim().min(1).max(120),
  enabled: z.boolean().default(true),
  scope: CustomQuotaScopeSchema.default("hub"),
  nodeId: z.string().trim().min(1).max(128).optional(),
  kind: z.literal("http_json"),
  url: CustomQuotaHttpUrlSchema,
  method: z.enum(["GET", "POST"]).default("GET"),
  headers: z.record(z.string().min(1).max(128), z.string().max(4096)).optional(),
  body: z.string().max(16_384).optional(),
  timeoutMs: z.number().int().min(1_000).max(60_000).default(15_000),
  responseFormat: z.enum(["nous_v1", "mapped"]).default("nous_v1"),
  fieldMap: CustomQuotaFieldMapSchema.optional(),
};

export const CustomQuotaHttpProviderConfigSchema = z
  .object({
    ...CustomQuotaHttpBaseFields,
    auth: CustomQuotaHttpAuthSchema.optional(),
  })
  .strict();
export type CustomQuotaHttpProviderConfig = z.infer<typeof CustomQuotaHttpProviderConfigSchema>;

export const CustomQuotaCommandProviderConfigSchema = z
  .object({
    id: CustomQuotaProviderIdSchema,
    displayName: z.string().trim().min(1).max(120),
    enabled: z.boolean().default(true),
    scope: CustomQuotaScopeSchema.default("hub"),
    nodeId: z.string().trim().min(1).max(128).optional(),
    kind: z.literal("command"),
    command: z
      .string()
      .trim()
      .min(1)
      .max(1024)
      .refine((c) => !c.includes("\0"), "command must not contain null bytes"),
    args: z.array(z.string().max(2048)).max(64).default([]),
    timeoutMs: z.number().int().min(1_000).max(60_000).default(15_000),
  })
  .strict();
export type CustomQuotaCommandProviderConfig = z.infer<typeof CustomQuotaCommandProviderConfigSchema>;

export const CustomQuotaProviderConfigSchema = z
  .discriminatedUnion("kind", [
    CustomQuotaHttpProviderConfigSchema,
    CustomQuotaCommandProviderConfigSchema,
  ])
  .superRefine((cfg, ctx) => {
    if (cfg.scope === "node" && !cfg.nodeId) {
      ctx.addIssue({
        code: "custom",
        path: ["nodeId"],
        message: "nodeId is required when scope is 'node'",
      });
    }
    if (cfg.kind === "http_json" && cfg.responseFormat === "mapped" && !cfg.fieldMap) {
      ctx.addIssue({
        code: "custom",
        path: ["fieldMap"],
        message: "fieldMap is required when responseFormat is 'mapped'",
      });
    }
  });
export type CustomQuotaProviderConfig = z.infer<typeof CustomQuotaProviderConfigSchema>;

/** Input schema for PUT /api/v1/cli-quota/custom-providers (allows omitting unchanged tokenFilePath on update). */
export const CustomQuotaProviderUpsertSchema = z
  .discriminatedUnion("kind", [
    z
      .object({
        ...CustomQuotaHttpBaseFields,
        auth: CustomQuotaHttpAuthUpsertSchema.optional(),
      })
      .strict(),
    CustomQuotaCommandProviderConfigSchema,
  ])
  .superRefine((cfg, ctx) => {
    if (cfg.scope === "node" && !cfg.nodeId) {
      ctx.addIssue({
        code: "custom",
        path: ["nodeId"],
        message: "nodeId is required when scope is 'node'",
      });
    }
    if (cfg.kind === "http_json" && cfg.responseFormat === "mapped" && !cfg.fieldMap) {
      ctx.addIssue({
        code: "custom",
        path: ["fieldMap"],
        message: "fieldMap is required when responseFormat is 'mapped'",
      });
    }
  });
export type CustomQuotaProviderUpsert = z.infer<typeof CustomQuotaProviderUpsertSchema>;

/** Redacted view schema returned by Hub REST APIs — NEVER exposes raw secret header values or token file contents/raw paths. */
export const CustomQuotaProviderViewSchema = z.discriminatedUnion("kind", [
  z
    .object({
      id: CustomQuotaProviderIdSchema,
      displayName: z.string().min(1).max(120),
      enabled: z.boolean(),
      scope: CustomQuotaScopeSchema,
      nodeId: z.string().min(1).max(128).optional(),
      kind: z.literal("http_json"),
      url: CustomQuotaHttpUrlSchema,
      method: z.enum(["GET", "POST"]),
      headers: z.record(z.string(), z.string()).optional(),
      redactedHeaderNames: z.array(z.string()).default([]),
      body: z.string().max(16_384).optional(),
      auth: CustomQuotaHttpAuthViewSchema.optional(),
      timeoutMs: z.number().int().min(1_000).max(60_000),
      responseFormat: z.enum(["nous_v1", "mapped"]),
      fieldMap: CustomQuotaFieldMapSchema.optional(),
    })
    .strict(),
  z
    .object({
      id: CustomQuotaProviderIdSchema,
      displayName: z.string().min(1).max(120),
      enabled: z.boolean(),
      scope: CustomQuotaScopeSchema,
      nodeId: z.string().min(1).max(128).optional(),
      kind: z.literal("command"),
      command: z.string().min(1).max(1024),
      args: z.array(z.string()).default([]),
      timeoutMs: z.number().int().min(1_000).max(60_000),
    })
    .strict(),
]);
export type CustomQuotaProviderView = z.infer<typeof CustomQuotaProviderViewSchema>;

export const CustomQuotaProvidersListResponseSchema = z.object({
  providers: z.array(CustomQuotaProviderViewSchema).default([]),
});
export type CustomQuotaProvidersListResponse = z.infer<typeof CustomQuotaProvidersListResponseSchema>;

export const QuotaStatusSchema = z.enum([
  "ok",
  "passive_waiting",
  "unavailable",
  "rate_limited",
  "auth_error",
  "unsupported_by_node",
  "offline",
  "error",
]);
export type QuotaStatus = z.infer<typeof QuotaStatusSchema>;

export const QuotaWindowSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  windowMinutes: z.number().int().positive().nullable().optional(),
  usedPercent: z.number().min(0).max(100).nullable().optional(),
  remainingPercent: z.number().min(0).max(100).nullable().optional(),
  remainingAmount: z.number().nonnegative().nullable().optional(),
  limitAmount: z.number().nonnegative().nullable().optional(),
  unit: z.string().optional(),
  resetsAt: z.string().nullable().optional(),
  resetsAtMs: z.number().int().nonnegative().nullable().optional(),
  exhausted: z.boolean().default(false),
});
export type QuotaWindow = z.infer<typeof QuotaWindowSchema>;

export const QuotaBucketSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  groupName: z.string().optional(),
  window: z.string().optional(),
  remainingPercent: z.number().min(0).max(100).nullable().optional(),
  usedPercent: z.number().min(0).max(100).nullable().optional(),
  resetsAt: z.string().nullable().optional(),
  resetsAtMs: z.number().int().nonnegative().nullable().optional(),
  exhausted: z.boolean().default(false),
});
export type QuotaBucket = z.infer<typeof QuotaBucketSchema>;

export const QuotaExtraUsageSchema = z.object({
  available: z.boolean(),
  balance: z.number().nullable().optional(),
  limit: z.number().nullable().optional(),
  used: z.number().nullable().optional(),
  currency: z.string().optional(),
  unlimited: z.boolean().optional(),
});
export type QuotaExtraUsage = z.infer<typeof QuotaExtraUsageSchema>;

export const ProviderQuotaReadingSchema = z.object({
  nodeId: z.string().min(1),
  nodeName: z.string().optional(),
  scope: CustomQuotaScopeSchema.optional(),
  provider: z.string().min(1),
  displayName: z.string().min(1),
  status: QuotaStatusSchema,
  source: QuotaDataSourceSchema,
  planType: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
  windows: z.array(QuotaWindowSchema).default([]),
  buckets: z.array(QuotaBucketSchema).default([]),
  extraUsage: QuotaExtraUsageSchema.nullable().optional(),
  fetchedAt: z.number().int().nonnegative(),
  stale: z.boolean().default(false),
  staleReason: z.string().nullable().optional(),
  lastError: z.string().nullable().optional(),
  cooldownUntilMs: z.number().int().nonnegative().nullable().optional(),
  /** Non-secret diagnostic metadata returned by opt-in manual checks for Hub-side backoff/circuit breakers. */
  httpStatus: z.number().int().positive().nullable().optional(),
  retryAfterSeconds: z.number().int().nonnegative().nullable().optional(),
  credentialFingerprint: z.string().min(1).nullable().optional(),
  /** Non-sensitive, irreversible short SHA-256 hex fingerprint derived strictly from non-secret account/window metadata for cross-node deduplication. */
  accountFingerprint: z
    .string()
    .regex(/^[a-f0-9]{16,64}$/, "accountFingerprint must be a lowercase hex SHA-256 digest prefix")
    .nullable()
    .optional(),
  /** Non-sensitive list of sibling node IDs sharing the same (provider, accountFingerprint). */
  sharedNodeIds: z.array(z.string().min(1)).optional(),
});
export type ProviderQuotaReading = z.infer<typeof ProviderQuotaReadingSchema>;

export const NousV1QuotaWindowSchema = z.object({
  id: z.string().min(1).max(128).optional(),
  label: z.string().min(1).max(128),
  windowMinutes: z.number().int().positive().nullable().optional(),
  usedPercent: z.number().min(0).max(100).nullable().optional(),
  remainingPercent: z.number().min(0).max(100).nullable().optional(),
  usedAmount: z.number().nonnegative().nullable().optional(),
  remainingAmount: z.number().nonnegative().nullable().optional(),
  limitAmount: z.number().nonnegative().nullable().optional(),
  unit: z.string().max(32).optional(),
  resetsAt: z.union([z.string(), z.number()]).nullable().optional(),
  resetsAtMs: z.number().int().nonnegative().nullable().optional(),
  exhausted: z.boolean().optional(),
});
export type NousV1QuotaWindow = z.infer<typeof NousV1QuotaWindowSchema>;

export const NousV1QuotaPayloadSchema = z.object({
  planType: z.string().max(128).nullable().optional(),
  currency: z.string().max(32).optional(),
  windows: z.array(NousV1QuotaWindowSchema).max(32).default([]),
  buckets: z.array(QuotaBucketSchema).max(64).optional(),
  extraUsage: QuotaExtraUsageSchema.nullable().optional(),
});
export type NousV1QuotaPayload = z.infer<typeof NousV1QuotaPayloadSchema>;

export const CustomQuotaProviderTestResponseSchema = z.object({
  ok: z.boolean(),
  reading: ProviderQuotaReadingSchema,
});
export type CustomQuotaProviderTestResponse = z.infer<typeof CustomQuotaProviderTestResponseSchema>;

export const ProviderQuotaPolicySchema = z.object({
  /** Opt-in manual-only Claude OAuth quota check. Strictly false by default; NEVER background-polled. */
  claudeOAuthManualCheckEnabled: z.boolean().default(false),
  /** Minimum interval (ms) for gentle background refresh of safe native CLI adapters (antigravity, codex) while UI is subscribed. */
  backgroundRefreshMinIntervalMs: z.number().int().min(15 * 60_000).default(15 * 60_000),
  /** Freshness TTL (ms) for cached quota snapshots on UI open. */
  freshnessTtlMs: z.number().int().min(60_000).default(5 * 60_000),
});
export type ProviderQuotaPolicy = z.infer<typeof ProviderQuotaPolicySchema>;

export const ProviderQuotaPolicyPatchSchema = z.object({
  claudeOAuthManualCheckEnabled: z.boolean(),
});
export type ProviderQuotaPolicyPatch = z.infer<typeof ProviderQuotaPolicyPatchSchema>;

export const CustomQuotaNetworkBoundarySchema = z.enum([
  "local_only",
  "intranet_only",
  "lan",
  "lan_with_relay",
  "public_only",
]);
export type CustomQuotaNetworkBoundary = z.infer<typeof CustomQuotaNetworkBoundarySchema>;

export const NodeProviderQuotaParamsSchema = z.object({
  provider: z.string().min(1).optional(),
  force: z.boolean().default(false),
  /** Only set true by Hub on an explicit user click when claudeOAuthManualCheckEnabled === true. */
  allowManualClaudeOAuth: z.boolean().default(false),
  /** If set, node aborts opt-in Claude OAuth HTTP check with zero network I/O when local credential fingerprint still matches. */
  skipIfCredentialFingerprintMatches: z.string().min(1).optional(),
  /** Optional node-scoped custom quota provider configs pushed by Hub for on-node probing. */
  customProviders: z.array(CustomQuotaProviderConfigSchema).max(32).optional(),
  /** Optional Hub-enforced network boundary propagated for node-scoped custom HTTP quota SSRF checks. */
  networkBoundary: CustomQuotaNetworkBoundarySchema.optional(),
});
export type NodeProviderQuotaParams = z.infer<typeof NodeProviderQuotaParamsSchema>;

export const NodeProviderQuotaReportSchema = z.object({
  nodeId: z.string().min(1).optional(),
  checkedAt: z.number().int().nonnegative(),
  readings: z.array(ProviderQuotaReadingSchema).default([]),
});
export type NodeProviderQuotaReport = z.infer<typeof NodeProviderQuotaReportSchema>;

export const ProviderQuotaNodeStatusSchema = z.object({
  nodeId: z.string().min(1),
  nodeName: z.string().optional(),
  status: z.enum(["ok", "offline", "unsupported_by_node", "error"]),
  error: z.string().nullable().optional(),
});
export type ProviderQuotaNodeStatus = z.infer<typeof ProviderQuotaNodeStatusSchema>;

export const ProviderQuotaResponseSchema = z.object({
  generatedAt: z.number().int().nonnegative(),
  policy: ProviderQuotaPolicySchema,
  readings: z.array(ProviderQuotaReadingSchema).default([]),
  nodeStatuses: z.array(ProviderQuotaNodeStatusSchema).default([]),
  /** True when a coalesced SWR background revalidation is currently in flight for any requested target. */
  refreshing: z.boolean().optional(),
  /** True when the returned snapshot contains stale/expired cached readings pending background revalidation. */
  stale: z.boolean().optional(),
});
export type ProviderQuotaResponse = z.infer<typeof ProviderQuotaResponseSchema>;

export const ProviderQuotaRefreshRequestSchema = z.object({
  nodeId: z.string().min(1).optional(),
  provider: z.string().min(1).optional(),
  force: z.boolean().default(true),
});
export type ProviderQuotaRefreshRequest = z.infer<typeof ProviderQuotaRefreshRequestSchema>;
