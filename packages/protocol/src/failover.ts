import { z } from "zod";
import { classifyToolCategory, EffortLevelSchema, type ToolCategory } from "./common.js";

/**
 * Canonical classification of provider / ACP execution failures for auto-failover gating.
 */
export const FailoverErrorClassSchema = z.enum([
  "rate_limit",
  "quota_exhausted",
  "auth_expired",
  "service_unavailable",
  "provider_timeout",
  "process_crash",
  "user_abort",
  "permission_denied",
  "policy_blocked",
  "invalid_request",
  "unknown",
]);
export type FailoverErrorClass = z.infer<typeof FailoverErrorClassSchema>;

export const DEFAULT_RETRYABLE_FAILOVER_CLASSES: readonly FailoverErrorClass[] = [
  "rate_limit",
  "quota_exhausted",
  "auth_expired",
  "service_unavailable",
  "provider_timeout",
  "process_crash",
];

export const NON_FAILOVER_ERROR_CLASSES: ReadonlySet<FailoverErrorClass> = new Set([
  "user_abort",
  "permission_denied",
  "policy_blocked",
  "invalid_request",
]);

/**
 * Ordered fallback provider/model entry persisted inside `bots.config_json`.
 */
export const FallbackProviderTargetSchema = z.object({
  provider: z.string().trim().min(1).max(128),
  model: z.string().trim().min(1).max(256),
  effort: EffortLevelSchema.optional(),
  priority: z.number().int().min(0).max(1000).optional(),
});
export type FallbackProviderTarget = z.infer<typeof FallbackProviderTargetSchema>;

/**
 * Per-Bot auto-failover and circuit-breaker policy persisted inside `bots.config_json`.
 */
export const FailoverPolicySchema = z.object({
  enabled: z.boolean().default(false),
  maxFailoversPerTurn: z.number().int().min(0).max(4).default(2),
  cooldownMs: z.number().int().min(5_000).max(3_600_000).default(60_000),
  failureThreshold: z.number().int().min(1).max(10).default(3),
  retryableClasses: z
    .array(FailoverErrorClassSchema)
    .min(1)
    .max(16)
    .default([...DEFAULT_RETRYABLE_FAILOVER_CLASSES]),
});
export type FailoverPolicy = z.infer<typeof FailoverPolicySchema>;

export const DEFAULT_FAILOVER_POLICY: FailoverPolicy = {
  enabled: false,
  maxFailoversPerTurn: 2,
  cooldownMs: 60_000,
  failureThreshold: 3,
  retryableClasses: [...DEFAULT_RETRYABLE_FAILOVER_CLASSES],
};

export const CircuitBreakerStateSchema = z.enum(["closed", "open", "half_open"]);
export type CircuitBreakerState = z.infer<typeof CircuitBreakerStateSchema>;

export const ProviderHealthEntrySchema = z.object({
  nodeId: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().min(1),
  state: CircuitBreakerStateSchema,
  consecutiveFailures: z.number().int().nonnegative(),
  failureThreshold: z.number().int().positive(),
  cooldownMs: z.number().int().nonnegative(),
  lastErrorClass: FailoverErrorClassSchema.nullable().optional(),
  lastErrorMessage: z.string().max(512).nullable().optional(),
  lastFailureAt: z.number().int().nonnegative().nullable().optional(),
  lastSuccessAt: z.number().int().nonnegative().nullable().optional(),
  openedAt: z.number().int().nonnegative().nullable().optional(),
  nextRetryAt: z.number().int().nonnegative().nullable().optional(),
});
export type ProviderHealthEntry = z.infer<typeof ProviderHealthEntrySchema>;

export const AcpExtensionKindSchema = z.enum([
  "compaction_update",
  "quota_status",
  "auth_status",
  "vendor_ext",
]);
export type AcpExtensionKind = z.infer<typeof AcpExtensionKindSchema>;

export const AcpAuthStatusStateSchema = z.enum([
  "valid",
  "expiring",
  "expired",
  "reauth_required",
  "unknown",
]);
export type AcpAuthStatusState = z.infer<typeof AcpAuthStatusStateSchema>;

/** Hard serialized UTF-8 byte ceiling for any persisted/emitted ACP extension payload. */
export const ACP_EXTENSION_MAX_PAYLOAD_BYTES = 8 * 1024;

export const AcpExtensionEventPayloadSchema = z.object({
  kind: AcpExtensionKindSchema,
  method: z.string().min(1).max(256),
  provider: z.string().min(1).max(128).optional(),
  status: z.string().min(1).max(64).optional(),
  summary: z.string().max(512).optional(),
  /** True for transient progress frames (ephemeral WS UI stream only, never persisted to SQLite). */
  ephemeral: z.boolean().optional(),
  compactionId: z.string().max(128).optional(),
  tokensBefore: z.number().int().nonnegative().optional(),
  tokensAfter: z.number().int().nonnegative().optional(),
  quotaRemaining: z.number().min(0).optional(),
  quotaLimit: z.number().min(0).optional(),
  quotaResetAt: z.union([z.string().max(128), z.number().int().nonnegative()]).optional(),
  quotaExhausted: z.boolean().optional(),
  authState: AcpAuthStatusStateSchema.optional(),
  data: z.unknown().optional(),
  truncated: z.boolean().optional(),
  timestamp: z.number().int().positive(),
});
export type AcpExtensionEventPayload = z.infer<typeof AcpExtensionEventPayloadSchema>;

export const ProviderFailoverModeSchema = z.enum([
  "same_turn_retry",
  "next_turn_handoff",
]);
export type ProviderFailoverMode = z.infer<typeof ProviderFailoverModeSchema>;

export const ProviderFailoverEventPayloadSchema = z.object({
  fromProvider: z.string().min(1),
  fromModel: z.string().min(1),
  toProvider: z.string().min(1),
  toModel: z.string().min(1),
  toEffort: EffortLevelSchema.optional(),
  errorClass: FailoverErrorClassSchema,
  reason: z.string().max(1024),
  mode: ProviderFailoverModeSchema,
  mutatingToolCalls: z.number().int().nonnegative(),
  attempt: z.number().int().positive(),
  maxAttempts: z.number().int().nonnegative(),
  timestamp: z.number().int().positive(),
});
export type ProviderFailoverEventPayload = z.infer<typeof ProviderFailoverEventPayloadSchema>;

/**
 * Strictly allowlisted read-only Nous Hub / standard tools that are guaranteed side-effect free.
 * Every unknown, shell, file-edit, delegation, external MCP, or unclassified tool is conservatively
 * treated as mutating to protect the Zero-Mutation Same-Turn Retry Gate.
 */
const EXPLICIT_READ_ONLY_TOOL_NAMES = new Set<string>([
  // Standard read-only file/search tools
  "read_file",
  "read",
  "view_file",
  "readfile",
  "file_read",
  "view_file_outline",
  "view_code_item",
  "grep_search",
  "grep",
  "find_by_name",
  "glob",
  "list_dir",
  "search_files",
  "ripgrep",
  "find_files",
  // Read-only Nous Hub MCP tools
  "nous_knowledge_search",
  "nous_knowledge_load_skill",
  "nous_bot_list",
  "nous_session_status",
  "nous_workstream_get",
  "nous_workstream_search",
  "nous_workstream_read_doc",
  "nous_worktree_list",
  "nous_schedule_list",
  "nous_browser_inspect",
  "nous_browser_sso_probe",
  "nous_computer_capabilities",
  "nous_computer_apps",
  "nous_computer_windows",
  "nous_computer_preflight",
  "nous_computer_snapshot",
  "nous_computer_screenshot",
  "computer.capabilities",
  "computer.apps",
  "computer.windows",
  "computer.preflight",
  "computer.snapshot",
  "computer.screenshot",
  "nous_mobile_capabilities",
  "nous_mobile_devices",
  "nous_mobile_snapshot",
  "nous_mobile_screenshot",
  "mobile.capabilities",
  "mobile.devices",
  "mobile.preflight",
  "mobile.snapshot",
  "mobile.screenshot",
]);

const MUTATING_VERB_RE =
  /(?:^|[\s:_-])(?:write|edit|patch|replace|delete|remove|rename|move|create|mkdir|exec|execute|run|bash|shell|sh|zsh|cmd|pwsh|powershell|terminal|pty|send|post|put|commit|push|merge|rebase|checkout|reset|install|uninstall|kill|stop|start|click|type|press|drag|act|open|close|navigate|delegate|spawn|invoke|propose|update|archive|bind|schedule|cancel)(?:$|[\s:_-])/i;

function normalizeToolIdentifier(raw: string): string {
  const singleLine = raw.replace(/\s+/g, " ").trim().toLowerCase();
  if (!singleLine) return "";
  // Strip common MCP prefixes (`mcp__nous-hub__nous_bot_list`, `mcp__nous-hub_a1b2c3d4__nous_bot_list`,
  // `mcp:nous-hub_a1b2c3d4:nous_bot_list`, or `nous-hub_a1b2c3d4/nous_bot_list`)
  const mcpDouble = /^mcp__(?:[^_]|_(?!_))+__(.+)$/.exec(singleLine);
  if (mcpDouble?.[1]) return mcpDouble[1];
  const mcpColon = /^mcp:[^:]+:(.+)$/.exec(singleLine);
  if (mcpColon?.[1]) return mcpColon[1];
  const hubSlash = /^nous[-_]hub(?:[-_][a-z0-9]{4,24})?[/:](.+)$/.exec(singleLine);
  if (hubSlash?.[1]) return hubSlash[1];
  return singleLine;
}

/**
 * Conservative Zero-Mutation Gate classifier for a tool call.
 * Returns `false` ONLY for explicitly known read-only tools; returns `true` for all shell,
 * file-edit, delegation, mutating MCP/browser/computer, and unknown/unclassified tool calls.
 */
export function isToolCallMutating(tool: {
  name?: string | null;
  title?: string | null;
  toolCategory?: ToolCategory | null;
  kind?: string | null;
}): boolean {
  const rawName = typeof tool.name === "string" ? tool.name.trim() : "";
  const rawTitle = typeof tool.title === "string" ? tool.title.trim() : "";
  const rawKind = typeof tool.kind === "string" ? tool.kind.trim().toLowerCase() : "";

  const category: ToolCategory =
    tool.toolCategory ??
    (rawName
      ? classifyToolCategory(rawName)
      : rawTitle
        ? classifyToolCategory(rawTitle)
        : "other");

  // Hard mutating categories are NEVER read-only
  if (category === "shell" || category === "file_edit" || category === "delegate") {
    return true;
  }

  // Explicitly allowlisted read-only identifiers (including read-only Nous Hub MCP/browser/computer tools)
  const normName = normalizeToolIdentifier(rawName);
  const normTitle = normalizeToolIdentifier(rawTitle);
  if (normName && EXPLICIT_READ_ONLY_TOOL_NAMES.has(normName)) {
    return false;
  }
  if (!normName && normTitle && EXPLICIT_READ_ONLY_TOOL_NAMES.has(normTitle)) {
    return false;
  }

  // `file_read` category (e.g. `Read src/foo.ts`, `grep pattern`, raw file path) is non-mutating
  // unless the raw name/title contains a mutating verb or shell operator.
  if (category === "file_read") {
    const combined = `${rawName} ${rawTitle}`.trim();
    if (!combined) return true;
    if (/(?:&&|\|\||\$\(|<<|;\s*\w|\|\s*\w|[\r\n])/.test(combined)) {
      return true;
    }
    if (MUTATING_VERB_RE.test(rawName)) {
      return true;
    }
    return false;
  }

  // ACP tool kind `"read"` or `"search"` is read-only only when not already classified as mutating
  // and neither name nor title looks mutating.
  if (
    (rawKind === "read" || rawKind === "search") &&
    category === "other" &&
    !MUTATING_VERB_RE.test(rawName) &&
    !MUTATING_VERB_RE.test(rawTitle)
  ) {
    return false;
  }

  // Conservative default: unknown/unclassified/other/MCP/browser/computer calls are treated as mutating
  return true;
}
