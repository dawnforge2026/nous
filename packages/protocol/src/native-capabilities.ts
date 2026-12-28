import { z } from "zod";

export const NativeSlashCommandTierSchema = z.enum(["workflow", "info", "skill", "blocked"]);
export type NativeSlashCommandTier = z.infer<typeof NativeSlashCommandTierSchema>;

export const NativeSlashCommandActionSchema = z.enum([
  "mode_toggle",
  "immediate",
  "prompt_prefix",
  "nous_remap",
  "blocked",
]);
export type NativeSlashCommandAction = z.infer<typeof NativeSlashCommandActionSchema>;

export const ProviderSlashCommandSchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  inputHint: z.string().nullable().optional(),
  tier: NativeSlashCommandTierSchema,
  action: NativeSlashCommandActionSchema,
  semanticTags: z.array(z.string().min(1)).default([]),
  remapTarget: z.string().nullable().optional(),
  targetModeId: z.string().nullable().optional(),
});
export type ProviderSlashCommand = z.infer<typeof ProviderSlashCommandSchema>;

export const ProviderModeSemanticSchema = z.enum([
  "default",
  "plan",
  "accept_edits",
  "auto",
  "bypass",
  "custom",
]);
export type ProviderModeSemantic = z.infer<typeof ProviderModeSemanticSchema>;

export const ProviderModeSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullable().optional(),
  semantic: ProviderModeSemanticSchema,
  requiresWritePermission: z.boolean(),
});
export type ProviderMode = z.infer<typeof ProviderModeSchema>;

export const ProviderExtraConfigOptionItemSchema = z.object({
  value: z.string(),
  name: z.string(),
  description: z.string().nullable().optional(),
});
export type ProviderExtraConfigOptionItem = z.infer<typeof ProviderExtraConfigOptionItemSchema>;

export const ProviderExtraConfigOptionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullable().optional(),
  category: z.string().nullable().optional(),
  type: z.literal("select"),
  currentValue: z.string(),
  options: z.array(ProviderExtraConfigOptionItemSchema),
});
export type ProviderExtraConfigOption = z.infer<typeof ProviderExtraConfigOptionSchema>;

export const SessionNativeGoalStateSchema = z.object({
  objective: z.string(),
  status: z.string().min(1),
  tokenBudget: z.number().int().nonnegative().optional(),
  tokensUsed: z.number().int().nonnegative().optional(),
  timeUsedSeconds: z.number().nonnegative().optional(),
  updatedAt: z.number().int().nonnegative().optional(),
});
export type SessionNativeGoalState = z.infer<typeof SessionNativeGoalStateSchema>;

export const ProviderNativeCapabilitiesSnapshotSchema = z.object({
  provider: z.string().min(1),
  availableCommands: z.array(ProviderSlashCommandSchema).default([]),
  availableModes: z.array(ProviderModeSchema).default([]),
  currentModeId: z.string().nullable().optional(),
  extraConfigOptions: z.array(ProviderExtraConfigOptionSchema).default([]),
  supportsCompact: z.boolean().default(false),
  goalState: SessionNativeGoalStateSchema.nullable().optional(),
  updatedAt: z.number().int().nonnegative(),
});
export type ProviderNativeCapabilitiesSnapshot = z.infer<
  typeof ProviderNativeCapabilitiesSnapshotSchema
>;

export const SessionSetModeRequestSchema = z.object({
  modeId: z.string().trim().min(1).max(128),
});
export type SessionSetModeRequest = z.infer<typeof SessionSetModeRequestSchema>;

export const SessionSetConfigOptionRequestSchema = z.object({
  configId: z.string().trim().min(1).max(128),
  value: z.string().max(256),
});
export type SessionSetConfigOptionRequest = z.infer<typeof SessionSetConfigOptionRequestSchema>;

// ─── Pure 4-Tier Slash Command & Mode Classifiers (Single Source of Truth) ───────────────────

const NOUS_REMAP_TARGETS: Readonly<Record<string, string>> = {
  clear: "/new",
  model: "/model",
  effort: "/effort",
  rename: "/rename",
};

const BLOCKED_NATIVE_SLASH_COMMANDS: ReadonlySet<string> = new Set([
  "logout",
  "login",
  "remote-control",
  "plugin",
  "config",
  "autocompact",
  "output-style",
  "reload-skills",
  "update-config",
]);

const REVIEW_WORKFLOW_COMMANDS: ReadonlySet<string> = new Set([
  "review",
  "code-review",
  "security-review",
  "review-branch",
  "review-commit",
]);

const OTHER_WORKFLOW_COMMANDS: ReadonlySet<string> = new Set([
  "boost",
  "grill-me",
  "swarm",
  "teamwork",
  "learn",
  "schedule",
  "browser",
  "loop",
  "batch",
  "verify",
  "simplify",
  "deep-research",
  "init",
]);

const QUOTA_INFO_COMMANDS: ReadonlySet<string> = new Set(["usage", "status"]);

const OTHER_INFO_COMMANDS: ReadonlySet<string> = new Set([
  "mcp",
  "skills",
  "recap",
  "insights",
  "list-agents",
  "debug",
]);

function normalizeCommandToken(rawName: string): string {
  const trimmed = rawName.trim();
  if (trimmed.startsWith("/")) {
    return trimmed.slice(1).trim();
  }
  return trimmed;
}

/**
 * Classifies a raw ACP advertised slash command into the 4-tier Nous native command model:
 * - Tier 4 (`blocked`): remapped to Nous native controls (`nous_remap`) or hard-blocked (`blocked`).
 * - Tier 1 (`workflow`): high-value native workflows (`/plan`, `/compact`, `/goal`, `/review*`, `/boost`, etc.).
 * - Tier 2 (`info`): read-only diagnostics (`/usage`, `/status`, `/context`, `/mcp`, `/skills`, etc.).
 * - Tier 3 (`skill`): `$`-prefixed Codex skills, `(user)` Claude skills, or unrecognized user/third-party commands.
 */
export function classifyNativeSlashCommand(raw: {
  name: string;
  description?: string | null;
  inputHint?: string | null;
}): ProviderSlashCommand {
  const canonicalName = normalizeCommandToken(raw.name);
  const lower = canonicalName.toLowerCase();
  const description = (raw.description ?? "").trim();
  const inputHint =
    typeof raw.inputHint === "string" && raw.inputHint.trim().length > 0
      ? raw.inputHint.trim()
      : null;

  // Tier 4a: Remapped to Nous native UX
  if (Object.prototype.hasOwnProperty.call(NOUS_REMAP_TARGETS, lower)) {
    return {
      name: canonicalName,
      description,
      inputHint,
      tier: "blocked",
      action: "nous_remap",
      semanticTags: ["remap", lower],
      remapTarget: NOUS_REMAP_TARGETS[lower]!,
      targetModeId: null,
    };
  }

  // Tier 4b: Hard-blocked CLI-destructive / host-mutating commands
  if (BLOCKED_NATIVE_SLASH_COMMANDS.has(lower)) {
    return {
      name: canonicalName,
      description,
      inputHint,
      tier: "blocked",
      action: "blocked",
      semanticTags: ["blocked"],
      remapTarget: null,
      targetModeId: null,
    };
  }

  // Tier 3 (explicit user/provider skill markers): `$skill` or description ending with `(user)`
  if (canonicalName.startsWith("$") || /\(user\)\s*$/i.test(description)) {
    return {
      name: canonicalName,
      description,
      inputHint,
      tier: "skill",
      action: "prompt_prefix",
      semanticTags: ["skill"],
      remapTarget: null,
      targetModeId: null,
    };
  }

  // Tier 1: High-value native workflows
  if (lower === "plan") {
    return {
      name: canonicalName,
      description,
      inputHint,
      tier: "workflow",
      action: "mode_toggle",
      semanticTags: ["plan"],
      remapTarget: null,
      targetModeId: "plan",
    };
  }
  if (lower === "compact") {
    return {
      name: canonicalName,
      description,
      inputHint,
      tier: "workflow",
      action: "immediate",
      semanticTags: ["compact"],
      remapTarget: null,
      targetModeId: null,
    };
  }
  if (lower === "goal") {
    return {
      name: canonicalName,
      description,
      inputHint,
      tier: "workflow",
      action: "prompt_prefix",
      semanticTags: ["goal"],
      remapTarget: null,
      targetModeId: null,
    };
  }
  if (REVIEW_WORKFLOW_COMMANDS.has(lower)) {
    return {
      name: canonicalName,
      description,
      inputHint,
      tier: "workflow",
      action: "prompt_prefix",
      semanticTags: ["review"],
      remapTarget: null,
      targetModeId: null,
    };
  }
  if (OTHER_WORKFLOW_COMMANDS.has(lower)) {
    return {
      name: canonicalName,
      description,
      inputHint,
      tier: "workflow",
      action: "prompt_prefix",
      semanticTags: [lower],
      remapTarget: null,
      targetModeId: null,
    };
  }

  // Tier 2: Read-only diagnostic / info commands
  if (QUOTA_INFO_COMMANDS.has(lower)) {
    return {
      name: canonicalName,
      description,
      inputHint,
      tier: "info",
      action: "immediate",
      semanticTags: ["quota"],
      remapTarget: null,
      targetModeId: null,
    };
  }
  if (lower === "context") {
    return {
      name: canonicalName,
      description,
      inputHint,
      tier: "info",
      action: "immediate",
      semanticTags: ["context"],
      remapTarget: null,
      targetModeId: null,
    };
  }
  if (OTHER_INFO_COMMANDS.has(lower)) {
    return {
      name: canonicalName,
      description,
      inputHint,
      tier: "info",
      action: "immediate",
      semanticTags: [lower],
      remapTarget: null,
      targetModeId: null,
    };
  }

  // Tier 3 fallback: unrecognized third-party or custom skill commands
  return {
    name: canonicalName,
    description,
    inputHint,
    tier: "skill",
    action: "prompt_prefix",
    semanticTags: ["skill"],
    remapTarget: null,
    targetModeId: null,
  };
}

/**
 * Inspects a user prompt to determine whether its leading `/command` token is a Tier 4
 * hard-blocked native CLI slash command (e.g. `/logout`, `/remote-control`, `/plugin`).
 */
export function detectBlockedNativeSlashPrompt(
  prompt: string,
  availableCommands?: readonly ProviderSlashCommand[],
): {
  blocked: boolean;
  command?: string;
  action?: NativeSlashCommandAction;
  remapTarget?: string | null;
  message?: string;
} {
  const trimmed = prompt.trimStart();
  if (!trimmed.startsWith("/")) {
    return { blocked: false };
  }
  const match = /^\/([^\s]+)/.exec(trimmed);
  if (!match || !match[1]) {
    return { blocked: false };
  }
  const cmdName = match[1].trim();
  const lower = cmdName.toLowerCase();

  // Check cached provider classification first (if present)
  const cached = availableCommands?.find(
    (c) => normalizeCommandToken(c.name).toLowerCase() === lower,
  );
  if (cached && cached.tier === "blocked" && cached.action === "blocked") {
    return {
      blocked: true,
      command: `/${cmdName}`,
      action: "blocked",
      remapTarget: null,
      message: `Native CLI slash command "/${cmdName}" is blocked by Nous control-plane policy because it mutates CLI/host configuration or auth state outside Nous.`,
    };
  }

  // Always enforce built-in Tier 4 hard-blocked commands even before capabilities are cached
  if (BLOCKED_NATIVE_SLASH_COMMANDS.has(lower)) {
    return {
      blocked: true,
      command: `/${cmdName}`,
      action: "blocked",
      remapTarget: null,
      message: `Native CLI slash command "/${cmdName}" is blocked by Nous control-plane policy because it mutates CLI/host configuration or auth state outside Nous.`,
    };
  }

  return { blocked: false };
}

/**
 * Maps provider-specific ACP mode IDs/names to canonical Nous mode semantics and write-permission flags.
 */
export function classifyProviderModeSemantic(
  id: string,
  name?: string | null,
): { semantic: ProviderModeSemantic; requiresWritePermission: boolean } {
  const normId = id.trim().toLowerCase().replace(/[\s]+/g, "_");
  const normName = (name ?? "").trim().toLowerCase();

  if (
    normId === "plan" ||
    normId === "plan_mode" ||
    normId === "plan-mode" ||
    normId === "architect" ||
    normId === "read_only" ||
    normId === "read-only" ||
    normId === "readonly" ||
    normName === "plan" ||
    normName === "plan mode"
  ) {
    return { semantic: "plan", requiresWritePermission: false };
  }

  if (
    normId === "bypass" ||
    normId === "bypasspermissions" ||
    normId === "bypass_permissions" ||
    normId === "bypass-permissions" ||
    normId === "yolo" ||
    normId === "dangerously-skip-permissions" ||
    normId === "dangerously_skip_permissions" ||
    normName.includes("bypass permission")
  ) {
    return { semantic: "bypass", requiresWritePermission: true };
  }

  if (
    normId === "acceptedits" ||
    normId === "accept_edits" ||
    normId === "accept-edits" ||
    normId === "dontask" ||
    normId === "dont_ask" ||
    normId === "dont-ask" ||
    normName === "accept edits"
  ) {
    return { semantic: "accept_edits", requiresWritePermission: true };
  }

  if (
    normId === "auto" ||
    normId === "auto_edit" ||
    normId === "auto-edit" ||
    normId === "autoedit" ||
    normId === "full_auto" ||
    normId === "full-auto" ||
    normId === "fullauto" ||
    normName === "auto" ||
    normName === "full auto"
  ) {
    return { semantic: "auto", requiresWritePermission: true };
  }

  if (
    normId === "default" ||
    normId === "normal" ||
    normId === "ask" ||
    normId === "code" ||
    normId === "chat" ||
    normId === "standard" ||
    normName === "default"
  ) {
    return { semantic: "default", requiresWritePermission: false };
  }

  return { semantic: "custom", requiresWritePermission: false };
}

/**
 * Returns true if the target modeId grants automatic write/edit/bypass capabilities
 * that must be rejected on L0 read-only sessions.
 */
export function isWriteCapableModeId(
  modeId: string,
  availableModes?: readonly ProviderMode[],
): boolean {
  const trimmed = modeId.trim();
  if (!trimmed) return false;
  const matched = availableModes?.find(
    (m) => m.id === trimmed || m.id.toLowerCase() === trimmed.toLowerCase(),
  );
  if (matched) {
    return matched.requiresWritePermission;
  }
  return classifyProviderModeSemantic(trimmed).requiresWritePermission;
}
