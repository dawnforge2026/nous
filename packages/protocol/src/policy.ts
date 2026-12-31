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
 * Immutable Hard L2 rules (`denyAllowSession: true`, MUST confirm every time).
 * `ruleOverrides` can NEVER downgrade any rule in this set (strictly monotonic).
 */
export const HARD_L2_RULE_IDS = [
  "privilege_escalation",
  "git_push_dangerous",
  "git_reset_hard",
  "git_clean_force",
  "remote_script_pipe_shell",
  "remote_script_process_sub",
  "remote_script_eval",
  "system_destructive_cmd",
  "chmod_recursive_777",
  "sql_destructive_ddl",
  "ifs_obfuscated_high_risk_cmd",
  "rm_unquoted_expansion",
  "nous_channel_send",
  "hub_tool:nous_channel_send",
  "mobile_protected_device",
  "mobile_sensitive_app",
] as const;

const HARD_L2_RULE_SET: ReadonlySet<string> = new Set(HARD_L2_RULE_IDS);

/**
 * Configurable Soft L2 rules (support scoped `allow_session` / `allow_tree` grants
 * and declarative Node/Bot `ruleOverrides`).
 */
export const SOFT_L2_RULE_IDS = [
  "git_push_feature",
  "rm_recursive_force",
  "powershell_remove_item_force",
  "windows_rmdir_s",
  "unclosed_shell_quote",
  "nous_lifecycle_manage",
  "hub_tool:nous_lifecycle_manage",
  "hub_tool:nous_computer_launch_app",
  "hub_tool:nous_worktree_remove",
  "hub_tool:nous_browser_act:upload",
  "mobile_device_read",
  "mobile_device_write",
] as const;

export const DEFAULT_PROTECTED_BRANCH_PATTERNS = [
  "main",
  "master",
  "dev",
  "develop",
  "release/*",
  "online*",
] as const;

/**
 * Returns `true` when `matchedRule` belongs to the immutable Hard L2 tier
 * (never cacheable via `allow_session`/`allow_tree`, never downgradable via `ruleOverrides`).
 */
export function isHardL2Rule(matchedRule: string | undefined | null): boolean {
  const norm = matchedRule?.trim();
  if (!norm) return false;
  if (HARD_L2_RULE_SET.has(norm)) return true;
  if (
    norm.startsWith("hub_tool:nous_channel_send:") ||
    norm.startsWith("hub_hook:") ||
    norm.startsWith("invariant_guard:")
  ) {
    return true;
  }
  return false;
}

/**
 * Parses a structured `grantScopeHint` (e.g. `rule:git_push_feature:fix/foo` or `rule:rm_recursive_force`)
 * into its `targetScope` string (defaults to `"*"` when unscoped).
 */
export function parseApprovalTargetScope(
  matchedRule: string | undefined | null,
  grantScopeHint: string | undefined | null,
): string {
  const hint = grantScopeHint?.trim();
  const rule = matchedRule?.trim();
  if (!hint) return "*";
  if (rule) {
    const prefix = `rule:${rule}:`;
    if (hint.startsWith(prefix)) {
      const rest = hint.slice(prefix.length).trim();
      return rest.length > 0 ? rest : "*";
    }
    if (hint === `rule:${rule}`) {
      return "*";
    }
  }
  if (hint.startsWith("rule:")) {
    const afterRule = hint.slice("rule:".length);
    const colonIdx = afterRule.indexOf(":");
    if (colonIdx >= 0) {
      const rest = afterRule.slice(colonIdx + 1).trim();
      return rest.length > 0 ? rest : "*";
    }
    return "*";
  }
  return hint;
}

/**
 * Formats a canonical `grantScopeHint` string from `matchedRule` and optional `targetScope`.
 */
export function formatApprovalGrantScopeHint(
  matchedRule: string,
  targetScope?: string | null,
): string {
  const cleanRule = matchedRule.trim();
  const cleanTarget = targetScope?.trim();
  if (!cleanTarget || cleanTarget === "*") {
    return `rule:${cleanRule}`;
  }
  return `rule:${cleanRule}:${cleanTarget}`;
}

export const ApprovalRulesConfigSchema = z.object({
  safeCleanRoots: z.array(z.string().min(1)).default([]),
  protectedBranchPatterns: z
    .array(z.string().min(1))
    .default([...DEFAULT_PROTECTED_BRANCH_PATTERNS]),
  ruleOverrides: z.record(z.string().min(1), ApprovalRuleOverrideSchema).default({}),
});
export type ApprovalRulesConfig = z.infer<typeof ApprovalRulesConfigSchema>;
export type ApprovalRulesConfigInput = z.input<typeof ApprovalRulesConfigSchema>;

/**
 * Monotonic sanitizer for `ruleOverrides`: Hard L2 rules can NEVER be downgraded
 * below `"hard_l2"`. Returns sanitized overrides plus any rejected Hard L2 rule IDs.
 */
export function inspectApprovalRuleOverrides(
  overrides: Record<string, ApprovalRuleOverride> | undefined,
): {
  sanitized: Record<string, ApprovalRuleOverride>;
  blockedHardL2Downgrades: string[];
} {
  const sanitized: Record<string, ApprovalRuleOverride> = {};
  const blockedHardL2Downgrades: string[] = [];
  for (const [rawRule, mode] of Object.entries(overrides ?? {})) {
    const rule = rawRule.trim();
    if (!rule) continue;
    if (isHardL2Rule(rule) && mode !== "hard_l2") {
      blockedHardL2Downgrades.push(rule);
      sanitized[rule] = "hard_l2";
      continue;
    }
    sanitized[rule] = mode;
  }
  return { sanitized, blockedHardL2Downgrades };
}

/**
 * Merges Node-level and Bot-level `ApprovalRulesConfig` with strict monotonic protection:
 * - `safeCleanRoots`: deduplicated union (Node + Bot)
 * - `protectedBranchPatterns`: deduplicated union (defaults + Node + Bot, so Bot can only add or keep protection)
 * - `ruleOverrides`: Bot overrides Soft L2 defaults from Node; Hard L2 rules remain immutable `"hard_l2"`.
 */
export function mergeApprovalRulesConfig(
  nodeRules?: ApprovalRulesConfig | null,
  botRules?: ApprovalRulesConfig | null,
): ApprovalRulesConfig {
  const safeCleanRoots = [
    ...new Set(
      [...(nodeRules?.safeCleanRoots ?? []), ...(botRules?.safeCleanRoots ?? [])]
        .map((r) => r.trim())
        .filter(Boolean),
    ),
  ];

  const basePatterns =
    nodeRules?.protectedBranchPatterns && nodeRules.protectedBranchPatterns.length > 0
      ? nodeRules.protectedBranchPatterns
      : [...DEFAULT_PROTECTED_BRANCH_PATTERNS];
  const botPatterns =
    botRules?.protectedBranchPatterns && botRules.protectedBranchPatterns.length > 0
      ? botRules.protectedBranchPatterns
      : [];
  const protectedBranchPatterns = [
    ...new Set(
      [...basePatterns, ...botPatterns].map((p) => p.trim()).filter(Boolean),
    ),
  ];

  const mergedRawOverrides: Record<string, ApprovalRuleOverride> = {
    ...(nodeRules?.ruleOverrides ?? {}),
    ...(botRules?.ruleOverrides ?? {}),
  };
  const { sanitized } = inspectApprovalRuleOverrides(mergedRawOverrides);

  return {
    safeCleanRoots,
    protectedBranchPatterns:
      protectedBranchPatterns.length > 0
        ? protectedBranchPatterns
        : [...DEFAULT_PROTECTED_BRANCH_PATTERNS],
    ruleOverrides: sanitized,
  };
}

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
