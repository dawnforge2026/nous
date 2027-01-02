import { z } from "zod";
import { EffortLevelSchema } from "./common.js";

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

export const ProviderNativeCapabilitiesSourceSchema = z.enum(["live", "fallback"]);
export type ProviderNativeCapabilitiesSource = z.infer<
  typeof ProviderNativeCapabilitiesSourceSchema
>;

export const ProviderCapabilityModelOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().nullable().optional(),
  contextWindowTokens: z.number().int().positive().optional(),
  supportedEfforts: z.array(EffortLevelSchema).optional(),
  supportsEffort: z.boolean().optional(),
});
export type ProviderCapabilityModelOption = z.infer<typeof ProviderCapabilityModelOptionSchema>;

export const ProviderNativeCapabilitiesSnapshotSchema = z.object({
  provider: z.string().min(1),
  source: ProviderNativeCapabilitiesSourceSchema.default("live"),
  availableCommands: z.array(ProviderSlashCommandSchema).default([]),
  availableModes: z.array(ProviderModeSchema).default([]),
  currentModeId: z.string().nullable().optional(),
  extraConfigOptions: z.array(ProviderExtraConfigOptionSchema).default([]),
  availableModels: z.array(ProviderCapabilityModelOptionSchema).optional(),
  availableEfforts: z.array(z.string().min(1)).optional(),
  supportsEffort: z.boolean().optional(),
  supportsSteer: z.boolean().optional(),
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
    normName === "plan mode" ||
    normName === "read only" ||
    normName === "read-only"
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
    normId === "agent-full-access" ||
    normId === "agent_full_access" ||
    normId === "full-access" ||
    normId === "full_access" ||
    normId === "danger-full-access" ||
    normId === "danger_full_access" ||
    normName.includes("bypass permission") ||
    normName === "full access" ||
    normName === "danger full access"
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
    normId === "workspace-write" ||
    normId === "workspace_write" ||
    normId === "workspacewrite" ||
    normName === "accept edits" ||
    normName === "workspace write"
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
    normId === "agent" ||
    normId === "auto-review" ||
    normId === "auto_review" ||
    normName === "auto" ||
    normName === "full auto" ||
    normName === "auto review"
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
 * Returns true for CLI permission-tier modes (`default`, `accept_edits`, `auto`, `bypass`)
 * that are shadowed by Nous's own L0/L1/L2 permission control plane, allowing UI surfaces
 * to hide redundant permission toggles while preserving orthogonal workflow modes (`plan`, `custom`).
 */
export function isPermissionShadowedModeSemantic(semantic: ProviderModeSemantic): boolean {
  return (
    semantic === "default" ||
    semantic === "accept_edits" ||
    semantic === "auto" ||
    semantic === "bypass"
  );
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

const DEFAULT_FALLBACK_MODES: readonly ProviderMode[] = [
  {
    id: "default",
    name: "Default",
    description: "Standard interactive mode",
    semantic: "default",
    requiresWritePermission: false,
  },
  {
    id: "plan",
    name: "Plan",
    description: "Read-only planning and design mode before making edits",
    semantic: "plan",
    requiresWritePermission: false,
  },
];

function buildFallbackCommandList(
  specs: ReadonlyArray<{ name: string; description: string; inputHint?: string | null }>,
): ProviderSlashCommand[] {
  return specs.map((spec) =>
    classifyNativeSlashCommand({
      name: spec.name,
      description: spec.description,
      inputHint: spec.inputHint ?? null,
    }),
  );
}

/**
 * Returns a concise, honest static fallback capabilities catalog (`source: "fallback"`)
 * for standard ACP providers (`agy-acp`, `claude-acp`, `codex-acp`, `pi-acp`) before live probe or
 * Turn 1 capabilities have arrived. Returns `null` for unknown custom providers.
 */
export function getBuiltinProviderNativeCapabilitiesFallback(
  provider: string,
  now = Date.now(),
): ProviderNativeCapabilitiesSnapshot | null {
  const normalized = provider.trim().toLowerCase();
  if (!normalized) return null;

  if (normalized === "pi-acp" || normalized === "pi" || normalized === "nous-pi-acp") {
    return {
      provider: provider.trim(),
      source: "fallback",
      availableCommands: buildFallbackCommandList([
        { name: "plan", description: "Switch to read-only planning mode" },
        {
          name: "compact",
          description: "Compact conversation history to free context window",
          inputHint: "[instructions]",
        },
        { name: "context", description: "Inspect current context window usage breakdown" },
        { name: "mcp", description: "List connected MCP servers and tools" },
        {
          name: "swarm",
          description: "Coordinate a multi-agent swarm on a shared board",
          inputHint: "<goal>",
        },
        {
          name: "teamwork",
          description: "Launch a team of autonomous agents on a large task",
          inputHint: "<goal>",
        },
      ]),
      availableModes: DEFAULT_FALLBACK_MODES.map((m) => ({ ...m })),
      currentModeId: "default",
      extraConfigOptions: [],
      supportsSteer: true,
      supportsCompact: true,
      updatedAt: now,
    };
  }

  if (normalized === "agy-acp" || normalized === "agy" || normalized === "antigravity") {
    return {
      provider: provider.trim(),
      source: "fallback",
      availableCommands: buildFallbackCommandList([
        { name: "plan", description: "Switch to read-only planning mode" },
        { name: "compact", description: "Compact conversation history to free context window" },
        { name: "goal", description: "Run an autonomous goal loop until completion", inputHint: "<objective>" },
        { name: "boost", description: "Deep multi-perspective planning and verification", inputHint: "<task>" },
        { name: "swarm", description: "Coordinate a multi-agent swarm on a shared board", inputHint: "<goal>" },
        { name: "teamwork", description: "Launch a team of autonomous agents on a large task", inputHint: "<task>" },
        { name: "grill-me", description: "Align on requirements and design decisions interactively", inputHint: "[topic]" },
        { name: "schedule", description: "Schedule a one-shot timer or recurring task", inputHint: "<schedule>" },
        { name: "browser", description: "Browse and interact with web applications", inputHint: "<url or task>" },
        { name: "learn", description: "Persist a workflow or correction for future tasks", inputHint: "[lesson]" },
        { name: "usage", description: "Inspect account and context usage" },
      ]),
      availableModes: DEFAULT_FALLBACK_MODES.map((m) => ({ ...m })),
      currentModeId: "default",
      extraConfigOptions: [],
      supportsSteer: false,
      supportsCompact: true,
      updatedAt: now,
    };
  }

  if (
    normalized === "claude-acp" ||
    normalized === "claude" ||
    normalized === "claude-agent-acp" ||
    normalized === "claude-code" ||
    normalized === "claude-code-acp"
  ) {
    return {
      provider: provider.trim(),
      source: "fallback",
      availableCommands: buildFallbackCommandList([
        { name: "plan", description: "Switch to read-only planning mode" },
        { name: "compact", description: "Compact conversation history to free context window" },
        { name: "goal", description: "Drive an iterative goal to completion", inputHint: "<objective>" },
        { name: "loop", description: "Run a prompt or check repeatedly on an interval", inputHint: "<interval> <prompt>" },
        { name: "batch", description: "Execute parallel batch changes across the codebase", inputHint: "<instruction>" },
        { name: "verify", description: "Verify implementation behavior and tests", inputHint: "[target]" },
        { name: "simplify", description: "Review changed code for reuse, clarity, and efficiency", inputHint: "[scope]" },
        { name: "code-review", description: "Review code changes for defects and maintainability", inputHint: "[target]" },
        { name: "security-review", description: "Audit changes for security vulnerabilities", inputHint: "[target]" },
        { name: "deep-research", description: "Perform thorough multi-source investigation", inputHint: "<topic>" },
        { name: "usage", description: "Inspect plan and session usage" },
        { name: "context", description: "Inspect current context window usage breakdown" },
        { name: "mcp", description: "List connected MCP servers and tools" },
        { name: "recap", description: "Summarize session progress and open items" },
      ]),
      availableModes: DEFAULT_FALLBACK_MODES.map((m) => ({ ...m })),
      currentModeId: "default",
      extraConfigOptions: [
        {
          id: "fast",
          name: "Fast Mode",
          description: "Lower-latency response mode",
          category: null,
          type: "select",
          currentValue: "off",
          options: [
            { value: "off", name: "Off", description: null },
            { value: "on", name: "On", description: null },
          ],
        },
        {
          id: "ultracode",
          name: "Ultracode",
          description: "Extended deep coding reasoning mode",
          category: null,
          type: "select",
          currentValue: "off",
          options: [
            { value: "off", name: "Off", description: null },
            { value: "on", name: "On", description: null },
          ],
        },
      ],
      supportsSteer: false,
      supportsCompact: true,
      updatedAt: now,
    };
  }

  if (normalized === "codex-acp" || normalized === "codex") {
    return {
      provider: provider.trim(),
      source: "fallback",
      availableCommands: buildFallbackCommandList([
        { name: "plan", description: "Switch to read-only planning mode" },
        { name: "compact", description: "Compact conversation history to free context window" },
        {
          name: "goal",
          description: "Set, pause, resume, or clear an autonomous goal",
          inputHint: "[<objective>|clear|pause|resume]",
        },
        { name: "review", description: "Review working tree changes", inputHint: "[focus]" },
        { name: "review-branch", description: "Review changes against a target branch", inputHint: "branch name" },
        { name: "review-commit", description: "Review a specific Git commit", inputHint: "commit sha" },
        { name: "status", description: "Show current session and account status" },
        { name: "skills", description: "List available Codex skills" },
        { name: "mcp", description: "List connected MCP servers and tools" },
      ]),
      availableModes: DEFAULT_FALLBACK_MODES.map((m) => ({ ...m })),
      currentModeId: "default",
      extraConfigOptions: [],
      supportsSteer: false,
      supportsCompact: true,
      updatedAt: now,
    };
  }

  return null;
}
