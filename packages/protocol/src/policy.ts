import { z } from "zod";

export const PermissionLevelSchema = z.enum(["L0", "L1", "L2"]);
export type PermissionLevel = z.infer<typeof PermissionLevelSchema>;

export const AcpPermissionPolicySchema = z.enum(["auto_l1", "strict_ask", "bypass"]);
export type AcpPermissionPolicy = z.infer<typeof AcpPermissionPolicySchema>;

/**
 * Canonical harness-aligned session permission mode (two-layer: Bot default -> Session override).
 * - `full_access`: Owner default; delegates full access directly to the harness native bypass mode.
 * - `auto_edit`: Auto-allows file reads & edits; asks on shell execution.
 * - `ask`: Auto-allows read-only inspection; asks on edits & shell execution.
 * - `read_only`: Strict read-only mode (also enforced irreversibly on non-owner IM guest sessions).
 */
export const SessionPermissionModeSchema = z.enum([
  "full_access",
  "auto_edit",
  "ask",
  "read_only",
]);
export type SessionPermissionMode = z.infer<typeof SessionPermissionModeSchema>;

export const DEFAULT_OWNER_PERMISSION_MODE: SessionPermissionMode = "full_access";

export const SESSION_PERMISSION_MODE_RANK: Readonly<Record<SessionPermissionMode, number>> = {
  read_only: 0,
  ask: 1,
  auto_edit: 2,
  full_access: 3,
};

/**
 * Returns the monotonic privilege rank for a canonical `SessionPermissionMode`:
 * `full_access (3) > auto_edit (2) > ask (1) > read_only (0)`.
 */
export function permissionModeRank(mode: SessionPermissionMode): number {
  return SESSION_PERMISSION_MODE_RANK[mode];
}

/**
 * Monotonically clamps `requested` so `rank(result) <= rank(ceiling)`.
 * If `requested` is `null` or `undefined`, dynamically inherits `ceiling`.
 */
export function clampPermissionMode(
  requested: SessionPermissionMode | null | undefined,
  ceiling: SessionPermissionMode,
): SessionPermissionMode {
  if (!requested) return ceiling;
  return permissionModeRank(requested) <= permissionModeRank(ceiling) ? requested : ceiling;
}

export interface LegacyPermissionModeInput {
  permissionMode?: SessionPermissionMode | string | null;
  permissionPolicy?: PermissionLevel | string | null;
  permissionLevel?: PermissionLevel | string | null;
  acpPermissionPolicy?: AcpPermissionPolicy | string | null;
}

/**
 * Backward-compatible derivation of canonical `SessionPermissionMode` from legacy
 * `permissionPolicy` / `permissionLevel` (`L0`/`L1`/`L2`) + `acpPermissionPolicy`
 * (`auto_l1`/`strict_ask`/`bypass`):
 * - `L0` -> `"read_only"` (strict fail-closed)
 * - Explicit valid `permissionMode` -> preserved (unless clamped by `L0` above)
 * - `(L1|L2) + strict_ask` -> `"ask"`
 * - `(L1|L2) + (auto_l1|bypass|null|undefined)` -> `"full_access"`
 */
export function resolveLegacyPermissionMode(
  input: LegacyPermissionModeInput = {},
): SessionPermissionMode {
  const legacyLevel = input.permissionLevel ?? input.permissionPolicy;
  if (legacyLevel === "L0") {
    return "read_only";
  }
  if (input.permissionMode !== undefined && input.permissionMode !== null) {
    const parsed = SessionPermissionModeSchema.safeParse(input.permissionMode);
    if (parsed.success) {
      return parsed.data;
    }
  }
  if (input.acpPermissionPolicy === "strict_ask") {
    return "ask";
  }
  return DEFAULT_OWNER_PERMISSION_MODE;
}

/**
 * Projects canonical `SessionPermissionMode` onto legacy `PermissionLevel` (`L0`/`L1`)
 * for zero-downtime downgrade safety (`read_only -> "L0"`, all others `-> "L1"`).
 */
export function permissionModeToLegacyLevel(mode: SessionPermissionMode): PermissionLevel {
  return mode === "read_only" ? "L0" : "L1";
}

/**
 * Projects canonical `SessionPermissionMode` onto legacy `AcpPermissionPolicy`
 * for rolling upgrade compatibility.
 */
export function permissionModeToLegacyAcpPolicy(mode: SessionPermissionMode): AcpPermissionPolicy {
  switch (mode) {
    case "full_access":
      return "bypass";
    case "auto_edit":
      return "auto_l1";
    case "ask":
    case "read_only":
      return "strict_ask";
  }
}

const CanonicalApprovalDecisionSchema = z.enum([
  "allow_once",
  "allow_session",
  "reject",
]);
export type CanonicalApprovalDecision = z.infer<typeof CanonicalApprovalDecisionSchema>;

/**
 * Canonical approval decision schema. Deserializes legacy `"allow_tree"` to `"allow_session"`.
 */
export const ApprovalDecisionSchema = z.preprocess(
  (val) => (val === "allow_tree" ? "allow_session" : val),
  CanonicalApprovalDecisionSchema,
);
export type ApprovalDecision = CanonicalApprovalDecision | "allow_tree";

export const ApprovalRiskTierSchema = z.enum(["hard_l2", "soft_l2"]);
export type ApprovalRiskTier = z.infer<typeof ApprovalRiskTierSchema>;

export const ApprovalRuleOverrideSchema = z.enum([
  "allow_l1",
  "ask_once",
  "ask_session",
  "ask_tree",
  "hard_l2",
]);
export type ApprovalRuleOverride = z.infer<typeof ApprovalRuleOverrideSchema>;

export const ApprovalGrantScopeKindSchema = z.enum(["lane", "tree", "bot"]);
export type ApprovalGrantScopeKind = z.infer<typeof ApprovalGrantScopeKindSchema>;

export const ApprovalSourceSchema = z.enum(["acp_permission_request", "hub_controlled_tool"]);
export type ApprovalSource = z.infer<typeof ApprovalSourceSchema>;

export const InvariantGuardActionSchema = z.enum(["deny", "escalate_l2"]);
export type InvariantGuardAction = z.infer<typeof InvariantGuardActionSchema>;

export const InvariantGuardMatchKindSchema = z.enum(["cmd", "cmd_regex", "path"]);
export type InvariantGuardMatchKind = z.infer<typeof InvariantGuardMatchKindSchema>;

export const InvariantGuardRuleSchema = z.object({
  invariantId: z.string().min(1),
  rule: z.string().min(1),
  action: InvariantGuardActionSchema,
  matchKind: InvariantGuardMatchKindSchema,
  pattern: z.string().min(1).max(256),
});
export type InvariantGuardRule = z.infer<typeof InvariantGuardRuleSchema>;

export const MatchedInvariantGuardSchema = z.object({
  invariantId: z.string().min(1),
  rule: z.string().min(1),
  action: InvariantGuardActionSchema,
  matchKind: InvariantGuardMatchKindSchema.optional(),
  pattern: z.string().min(1).max(256).optional(),
});
export type MatchedInvariantGuard = z.infer<typeof MatchedInvariantGuardSchema>;

/**
 * Non-bypassable Hub redline rule IDs that can NEVER be cached via `allow_session`
 * (even under `full_access`):
 * 1. Outbound IM channel sends (`nous_channel_send`)
 * 2. CUA personal `protectedDevices` / sensitive credential apps (`mobile_protected_device`, `mobile_sensitive_app`)
 * 3. Explicit Hub Lifecycle Guard Hooks (`hub_hook:*`)
 */
const NON_CACHEABLE_HUB_REDLINE_SET: ReadonlySet<string> = new Set([
  "nous_channel_send",
  "hub_tool:nous_channel_send",
  "mobile_protected_device",
  "mobile_sensitive_app",
]);

/**
 * Returns `true` when `matchedRule` belongs to one of the immutable non-cacheable Hub redlines
 * (always requires single-use Owner confirmation).
 */
export function isNonCacheableHubRedline(matchedRule: string | undefined | null): boolean {
  const norm = matchedRule?.trim();
  if (!norm) return false;
  if (NON_CACHEABLE_HUB_REDLINE_SET.has(norm)) return true;
  if (norm.startsWith("hub_tool:nous_channel_send:") || norm.startsWith("hub_hook:")) {
    return true;
  }
  return false;
}

/** @deprecated Alias kept for backward compatibility; use `isNonCacheableHubRedline`. */
export const isHardL2Rule = isNonCacheableHubRedline;

/** @deprecated Retained for backward-compatible parsing of legacy Bot/Node configs. */
export const ApprovalRulesConfigSchema = z.object({
  safeCleanRoots: z.array(z.string().min(1)).default([]),
  protectedBranchPatterns: z.array(z.string().min(1)).default([]),
  ruleOverrides: z.record(z.string().min(1), ApprovalRuleOverrideSchema).default({}),
});
export type ApprovalRulesConfig = z.infer<typeof ApprovalRulesConfigSchema>;
export type ApprovalRulesConfigInput = z.input<typeof ApprovalRulesConfigSchema>;

export const ApprovalGrantRecordSchema = z.object({
  id: z.string().min(1),
  scopeKind: ApprovalGrantScopeKindSchema,
  scopeId: z.string().min(1),
  botId: z.string().min(1).nullable().optional(),
  matchedRule: z.string().min(1),
  targetScope: z.string().min(1).default("*"),
  grantedBy: z.string().min(1),
  createdAt: z.number().int().positive(),
  expiresAt: z.number().int().positive().nullable().optional(),
});
export type ApprovalGrantRecord = z.infer<typeof ApprovalGrantRecordSchema>;

export const ActiveApprovalGrantSchema = z.object({
  id: z.string().min(1).optional(),
  scopeKind: ApprovalGrantScopeKindSchema,
  scopeId: z.string().min(1),
  matchedRule: z.string().min(1),
  targetScope: z.string().min(1).default("*"),
  expiresAt: z.number().int().positive().nullable().optional(),
});
export type ActiveApprovalGrant = z.infer<typeof ActiveApprovalGrantSchema>;

export const ApprovalRequestSchema = z.object({
  approvalId: z.string().min(1),
  sessionId: z.string().min(1),
  runId: z.string().min(1),
  generation: z.number().int().positive(),
  source: ApprovalSourceSchema,
  level: PermissionLevelSchema,
  toolName: z.string().min(1),
  summary: z.string().min(1),
  commandPreview: z.string().optional(),
  /** Specific policy rule name or pattern that triggered this approval request. */
  matchedRule: z.string().min(1).optional(),
  /** Specific command or script line snippet matching `matchedRule`. */
  matchedSnippet: z.string().min(1).optional(),
  /** When true (Hard L2), `allow_session` and `allow_tree` are disallowed; owner must confirm every time. */
  denyAllowSession: z.boolean().optional(),
  /** Policy risk tier classification (`hard_l2` vs `soft_l2`). */
  riskTier: ApprovalRiskTierSchema.optional(),
  /** Canonical scope hint for scoped Soft L2 grants (e.g. `rule:git_push_feature:fix/foo`). */
  grantScopeHint: z.string().min(1).optional(),
  /** Optional bounded TTL (ms) persisted as `expiresAt = resolvedAt + grantTtlMs` when Soft L2 `allow_session`/`allow_tree` is granted. */
  grantTtlMs: z.number().int().positive().optional(),
  /** Declarative L2 Invariant guard rule that triggered this approval escalation. */
  matchedInvariantGuard: MatchedInvariantGuardSchema.optional(),
  rawInput: z.unknown().optional(),
  createdAt: z.number().int().positive(),
  expiresAt: z.number().int().positive().optional(),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;

export const ApprovalRecordSchema = z.object({
  approvalId: z.string().min(1),
  sessionId: z.string().min(1),
  botId: z.string().min(1),
  nodeId: z.string().min(1),
  sessionTitle: z.string().nullable(),
  edgeKind: z.enum(["root", "delegation", "rollover", "fork", "sidechat"]).optional(),
  parentSessionId: z.string().min(1).nullable().optional(),
  toolName: z.string().min(1),
  summary: z.string(),
  commandPreview: z.string().optional(),
  matchedRule: z.string().min(1).optional(),
  matchedSnippet: z.string().min(1).optional(),
  denyAllowSession: z.boolean().optional(),
  riskTier: ApprovalRiskTierSchema.optional(),
  grantScopeHint: z.string().min(1).optional(),
  matchedInvariantGuard: MatchedInvariantGuardSchema.optional(),
  level: z.string().min(1),
  source: z.string().optional(),
  rawInput: z.unknown().optional(),
  createdAt: z.number().int().positive(),
  expiresAt: z.number().int().positive().optional(),
});
export type ApprovalRecord = z.infer<typeof ApprovalRecordSchema>;

export const ApprovalResolutionSchema = z.object({
  approvalId: z.string().min(1),
  sessionId: z.string().min(1),
  generation: z.number().int().positive(),
  decision: ApprovalDecisionSchema,
  resolvedBy: z.string().min(1),
  reason: z.string().optional(),
  resolvedAt: z.number().int().positive(),
  /** Optional persisted Soft L2 grant synced immediately to NodeAgent on resolution. */
  grant: ActiveApprovalGrantSchema.optional(),
  logicalLaneId: z.string().min(1).optional(),
  rootSessionId: z.string().min(1).optional(),
});
export type ApprovalResolution = z.infer<typeof ApprovalResolutionSchema>;

export const PolicyConfigSchema = z.object({
  defaultLevel: PermissionLevelSchema.default("L1"),
  nonOwnerMode: z.enum(["ignore", "read_only", "read_only_l0"]).default("ignore"),
  maxDelegationDepth: z.number().int().min(0).max(10).default(3),
  tokenBudgetPerRoot: z.number().int().nonnegative().default(10_000_000),
  allowedDomains: z.array(z.string()).default([]),
  l2CommandPatterns: z
    .array(z.string())
    .default(["git push", "git reset --hard", "rm -rf", "sudo "]),
});
export type PolicyConfig = z.infer<typeof PolicyConfigSchema>;
