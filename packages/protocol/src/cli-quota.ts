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
// Part 2: Account-Safe Provider Plan Quota Monitor
// ============================================================================

export const QuotaDataSourceSchema = z.enum([
  "official_cli",
  "official_rpc",
  "passive_session",
  "manual_oauth",
  "official_api",
]);
export type QuotaDataSource = z.infer<typeof QuotaDataSourceSchema>;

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
});
export type ProviderQuotaReading = z.infer<typeof ProviderQuotaReadingSchema>;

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

export const NodeProviderQuotaParamsSchema = z.object({
  provider: z.string().min(1).optional(),
  force: z.boolean().default(false),
  /** Only set true by Hub on an explicit user click when claudeOAuthManualCheckEnabled === true. */
  allowManualClaudeOAuth: z.boolean().default(false),
  /** If set, node aborts opt-in Claude OAuth HTTP check with zero network I/O when local credential fingerprint still matches. */
  skipIfCredentialFingerprintMatches: z.string().min(1).optional(),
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
});
export type ProviderQuotaResponse = z.infer<typeof ProviderQuotaResponseSchema>;

export const ProviderQuotaRefreshRequestSchema = z.object({
  nodeId: z.string().min(1).optional(),
  provider: z.string().min(1).optional(),
  force: z.boolean().default(true),
});
export type ProviderQuotaRefreshRequest = z.infer<typeof ProviderQuotaRefreshRequestSchema>;
