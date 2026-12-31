import { Command } from "commander";
import {
  DEFAULT_OWNER_PERMISSION_MODE,
  SessionPermissionModeSchema,
  type EffortLevel,
  type FailoverErrorClass,
  type FallbackProviderTarget,
  type McpHttpHeader,
  type McpServerConfig,
  type McpServerProbeResult,
  type SessionPermissionMode,
} from "@nous/protocol";
import {
  CliError,
  parseBoundedIntOption,
  parseSoftRolloverStepsOption,
  parseTokenBudgetOption,
  printOut,
  splitCsv,
  type CliContext,
} from "../cli-helpers.js";
import { normalizeRemotePathInput } from "../profile-lite.js";

const VALID_FALLBACK_EFFORTS = new Set<EffortLevel>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

function validateFallbackProviderTarget(raw: unknown, fallbackPriority: number): FallbackProviderTarget {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid fallback provider entry: expected object with provider and model");
  }
  const obj = raw as Record<string, unknown>;
  const provider = typeof obj.provider === "string" ? obj.provider.trim() : "";
  const model = typeof obj.model === "string" ? obj.model.trim() : "";
  if (!provider || !model) {
    throw new Error("Invalid fallback provider entry: provider and model are required");
  }
  let effort: EffortLevel | undefined;
  if (obj.effort !== undefined) {
    const rawEffort = String(obj.effort).trim();
    if (!VALID_FALLBACK_EFFORTS.has(rawEffort as EffortLevel)) {
      throw new Error(
        `Invalid effort "${rawEffort}": expected off|minimal|low|medium|high|xhigh|max`,
      );
    }
    effort = rawEffort as EffortLevel;
  }
  const priority =
    typeof obj.priority === "number" && Number.isInteger(obj.priority) && obj.priority >= 1 && obj.priority <= 100
      ? obj.priority
      : fallbackPriority;
  return {
    provider,
    model,
    ...(effort ? { effort } : {}),
    priority,
  };
}

/**
 * Parses `--fallback-providers` input accepting either a JSON array of
 * `{ provider, model, effort?, priority? }` or comma-separated `provider:model[:effort]` entries.
 * Preserves colon-containing model IDs (e.g. `ollama/qwen2.5:32b`, `openrouter/model:free`)
 * by splitting only the leading provider token from the left and checking whether the trailing
 * `:` segment is a valid canonical `EffortLevel`.
 */
export function parseFallbackProvidersOption(raw: string): FallbackProviderTarget[] | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "clear") return null;
  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed)) {
      throw new Error("--fallback-providers JSON must be an array");
    }
    return parsed.map((item, idx) => validateFallbackProviderTarget(item, idx + 1));
  }
  const items = trimmed
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return items.map((entry, idx) => {
    const firstColon = entry.indexOf(":");
    if (firstColon <= 0) {
      throw new Error(
        `Invalid fallback provider entry "${entry}": expected "provider:model" or "provider:model:effort"`,
      );
    }
    const provider = entry.slice(0, firstColon).trim();
    const rest = entry.slice(firstColon + 1).trim();
    if (!provider || !rest) {
      throw new Error(
        `Invalid fallback provider entry "${entry}": expected "provider:model" or "provider:model:effort"`,
      );
    }
    let model = rest;
    let rawEffort: string | undefined;
    const lastColon = rest.lastIndexOf(":");
    if (lastColon > 0) {
      const candidateEffort = rest.slice(lastColon + 1).trim();
      const candidateModel = rest.slice(0, lastColon).trim();
      if (candidateModel && VALID_FALLBACK_EFFORTS.has(candidateEffort as EffortLevel)) {
        model = candidateModel;
        rawEffort = candidateEffort;
      }
    }
    return validateFallbackProviderTarget(
      {
        provider,
        model,
        ...(rawEffort ? { effort: rawEffort } : {}),
        priority: idx + 1,
      },
      idx + 1,
    );
  });
}

function collectKeyValueOption(raw: string, previous: McpHttpHeader[] = []): McpHttpHeader[] {
  const eqIdx = raw.indexOf("=");
  if (eqIdx <= 0) {
    throw new Error(`Invalid KEY=VALUE entry "${raw}": expected format NAME=VALUE`);
  }
  const name = raw.slice(0, eqIdx).trim();
  const value = raw.slice(eqIdx + 1);
  if (!name) {
    throw new Error(`Invalid KEY=VALUE entry "${raw}": key must not be empty`);
  }
  return [...previous, { name, value }];
}

function parseStdioArgsOption(raw?: string): string[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
      throw new Error("--args JSON must be an array of strings");
    }
    return parsed;
  }
  return trimmed
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

interface CliBotMcpListEntry {
  id: string;
  name: string;
  slug?: string;
  mcpServers?: Array<
    McpServerConfig & {
      maskedEnvKeys?: string[];
      maskedHeaderKeys?: string[];
    }
  >;
}

async function resolveBotByRef(
  hubApi: CliContext["hubApi"],
  botRef: string,
): Promise<CliBotMcpListEntry> {
  const res = (await hubApi("/api/v1/bots")) as { bots?: CliBotMcpListEntry[] };
  const match = (res.bots ?? []).find(
    (b) => b.id === botRef || b.name === botRef || b.slug === botRef,
  );
  if (!match) {
    throw new Error(`Unknown bot: ${botRef}`);
  }
  return match;
}

function formatMcpServersHuman(bot: CliBotMcpListEntry): string {
  const servers = bot.mcpServers ?? [];
  if (servers.length === 0) {
    return `No external MCP servers configured for bot "${bot.name}" (${bot.id}).`;
  }
  const lines = [`External MCP servers for "${bot.name}" (${bot.id}):`];
  for (const srv of servers) {
    if (srv.type === "http" || srv.type === "sse") {
      const headerCount = srv.headers?.length ?? 0;
      const maskedCount = srv.maskedHeaderKeys?.length ?? 0;
      const suffix =
        headerCount > 0
          ? ` (headers: ${headerCount}${maskedCount > 0 ? `, masked: ${maskedCount}` : ""})`
          : "";
      lines.push(`  - ${srv.name} [${srv.type.toUpperCase()}] ${srv.url}${suffix}`);
    } else {
      const cmdLine = [srv.command, ...(srv.args ?? [])].join(" ");
      const envCount = srv.env?.length ?? 0;
      const maskedCount = srv.maskedEnvKeys?.length ?? 0;
      const suffix =
        envCount > 0
          ? ` (env: ${envCount}${maskedCount > 0 ? `, masked: ${maskedCount}` : ""})`
          : "";
      lines.push(`  - ${srv.name} [STDIO] ${cmdLine}${suffix}`);
    }
  }
  return lines.join("\n");
}

function formatProbeResultHuman(res: McpServerProbeResult): string {
  const status = res.ok ? "OK" : "FAIL";
  const extras = [
    `${res.latencyMs}ms`,
    ...(res.statusCode !== undefined ? [`HTTP ${res.statusCode}`] : []),
    ...(res.resolvedPath ? [`path=${res.resolvedPath}`] : []),
  ].join(" · ");
  return `[${status}] ${res.name} (${res.type.toUpperCase()}) · ${extras} — ${res.message}`;
}

export function registerBotsCommands(ctx: CliContext): void {
  const { program, hubApi } = ctx;

  const botsCmd = program.command("bots").description("Manage bots");
  botsCmd.command("list").action(async () => {
    const g = program.opts<{ hub: string; json: boolean }>();
    printOut(await hubApi("/api/v1/bots"), g.json);
  });
  botsCmd
    .command("create")
    .requiredOption("--name <name>")
    .requiredOption("--node <nodeId>")
    .requiredOption("--provider <provider>")
    .requiredOption("--model <model>")
    .requiredOption("--home <dir>")
    .option("--slug <slug>", "Optional isolated knowledge directory slug (bots/<slug>)")
    .option("--description <text>", "Optional role description shown in Bot discovery")
    .option("--default-project <projectId>", "Optional default Project ID (or `clear`) for worktree delegation")
    .option("--skills <csv>", "Comma-separated enabled skill names")
    .option("--skill-packs <csv>", "Comma-separated enabled skill pack names")
    .option(
      "--tool-groups <csv>",
      "Comma-separated MCP tool groups or presets (all|coordinator|coder|ops-cua|readonly; core,delegation,workstream,git,browser,computer,channel,scheduling,decisions)",
    )
    .option("--effort <effort>", "off|minimal|low|medium|high|xhigh|max", "medium")
    .option(
      "--permission-mode <mode>",
      "Session permission mode: full_access|auto_edit|ask|read_only",
      DEFAULT_OWNER_PERMISSION_MODE,
    )
    .option("--allow-lifecycle", "Opt this Bot into Hub self-lifecycle MCP tools (nous_lifecycle_manage)")
    .option("--no-allow-lifecycle", "Disable Hub self-lifecycle MCP tools for this Bot")
    .option("--policy <level>", "Legacy alias: L0 (read_only) | L1 (full_access/write)")
    .option("--acp-policy <policy>", "Legacy alias: auto_l1|strict_ask|bypass (prefer --permission-mode)")
    .option(
      "--token-budget <n>",
      "Cache-weighted effective root-tree token budget (default 10000000; 0 = unlimited; cached tokens billed at 0.1x)",
    )
    .option(
      "--soft-rollover-steps <steps>",
      "Per-bot soft rollover step warning threshold (integer 50..500)",
    )
    .option(
      "--fallback-providers <spec>",
      "Ordered fallback targets: CSV `provider:model[:effort],...` or JSON array",
    )
    .option("--failover-enabled", "Enable automatic provider failover (Zero-Mutation Gate)")
    .option("--failover-max-attempts <n>", "Max same-turn failover retries when mutatingToolCalls === 0 (0..4)")
    .option("--failover-cooldown-ms <ms>", "Circuit breaker cooldown duration in ms (5000..3600000)")
    .option("--failover-threshold <n>", "Consecutive retryable failures before opening circuit (1..10)")
    .action(async (opts, cmd: Command) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const explicitPermMode = cmd.getOptionValueSource("permissionMode") === "cli";
      const explicitPolicy = cmd.getOptionValueSource("policy") === "cli";
      const explicitAcpPolicy = cmd.getOptionValueSource("acpPolicy") === "cli";
      const explicitAllowLifecycle =
        cmd.getOptionValueSource("allowLifecycle") === "cli"
          ? Boolean(opts.allowLifecycle)
          : undefined;
      let validatedPermissionMode: SessionPermissionMode | undefined;
      if (explicitPermMode) {
        const parsedMode = SessionPermissionModeSchema.safeParse(String(opts.permissionMode).trim());
        if (!parsedMode.success) {
          throw new CliError(
            `Invalid --permission-mode "${String(opts.permissionMode)}". Expected one of: ${SessionPermissionModeSchema.options.join(", ")}.`,
            { code: "CLI_USAGE_ERROR", exitCode: 2 },
          );
        }
        validatedPermissionMode = parsedMode.data;
      } else if (!explicitPolicy && !explicitAcpPolicy) {
        validatedPermissionMode = DEFAULT_OWNER_PERMISSION_MODE;
      }
      const tokenBudgetPerRoot =
        opts.tokenBudget !== undefined ? parseTokenBudgetOption(String(opts.tokenBudget)) : undefined;
      const softRolloverSteps =
        opts.softRolloverSteps !== undefined
          ? parseSoftRolloverStepsOption(String(opts.softRolloverSteps), { allowClear: false }) ?? undefined
          : undefined;
      const toolGroups =
        opts.toolGroups !== undefined && String(opts.toolGroups).trim() && String(opts.toolGroups).trim() !== "clear"
          ? (await import("@nous/protocol")).resolveToolGroupsInput(splitCsv(String(opts.toolGroups)) ?? [])
          : undefined;
      const fallbackProviders =
        opts.fallbackProviders !== undefined
          ? parseFallbackProvidersOption(String(opts.fallbackProviders)) ?? undefined
          : undefined;
      const hasFailoverPolicyFlags =
        opts.failoverEnabled !== undefined ||
        opts.failoverMaxAttempts !== undefined ||
        opts.failoverCooldownMs !== undefined ||
        opts.failoverThreshold !== undefined;
      const failoverPolicy = hasFailoverPolicyFlags
        ? {
            enabled: Boolean(opts.failoverEnabled),
            ...(opts.failoverMaxAttempts !== undefined
              ? {
                  maxFailoversPerTurn: parseBoundedIntOption(
                    opts.failoverMaxAttempts,
                    "--failover-max-attempts",
                    0,
                    4,
                  ),
                }
              : {}),
            ...(opts.failoverCooldownMs !== undefined
              ? {
                  cooldownMs: parseBoundedIntOption(
                    opts.failoverCooldownMs,
                    "--failover-cooldown-ms",
                    5_000,
                    3_600_000,
                  ),
                }
              : {}),
            ...(opts.failoverThreshold !== undefined
              ? {
                  failureThreshold: parseBoundedIntOption(
                    opts.failoverThreshold,
                    "--failover-threshold",
                    1,
                    10,
                  ),
                }
              : {}),
          }
        : undefined;
      const res = await hubApi("/api/v1/bots", {
        method: "POST",
        body: JSON.stringify({
          name: opts.name,
          slug: opts.slug,
          ...(opts.description !== undefined ? { description: opts.description } : {}),
          ...(opts.defaultProject !== undefined
            ? {
                defaultProjectId:
                  opts.defaultProject === "clear" || opts.defaultProject === ""
                    ? null
                    : opts.defaultProject,
              }
            : {}),
          defaultNodeId: opts.node,
          defaultProvider: opts.provider,
          defaultModel: opts.model,
          defaultEffort: opts.effort,
          ...(validatedPermissionMode !== undefined ? { permissionMode: validatedPermissionMode } : {}),
          ...(explicitAllowLifecycle !== undefined ? { allowLifecycleTools: explicitAllowLifecycle } : {}),
          ...(explicitPolicy ? { permissionPolicy: opts.policy } : {}),
          ...(explicitAcpPolicy ? { acpPermissionPolicy: opts.acpPolicy } : {}),
          ...(tokenBudgetPerRoot !== undefined ? { tokenBudgetPerRoot } : {}),
          ...(softRolloverSteps !== undefined ? { softRolloverSteps } : {}),
          ...(toolGroups && toolGroups.length > 0 ? { toolGroups } : {}),
          ...(fallbackProviders && fallbackProviders.length > 0 ? { fallbackProviders } : {}),
          ...(failoverPolicy ? { failoverPolicy } : {}),
          homeDir: normalizeRemotePathInput(opts.home),
          enabledSkills: splitCsv(opts.skills),
          skillPacks: splitCsv(opts.skillPacks),
        }),
      });
      printOut(res, g.json);
    });
  botsCmd
    .command("update <idOrName>")
    .description("Update an existing Bot's model, node, description, default project, policies, skills, or homeDir without DB edits")
    .option("--name <name>")
    .option("--slug <slug>")
    .option("--description <text>", "Role description shown in Bot discovery (empty string clears)")
    .option("--default-project <projectId>", "Default Project ID (or `clear` to unset)")
    .option("--node <nodeId>")
    .option("--provider <provider>")
    .option("--model <model>")
    .option("--effort <effort>", "off|minimal|low|medium|high|xhigh|max")
    .option("--permission-mode <mode>", "Session permission mode: full_access|auto_edit|ask|read_only")
    .option("--allow-lifecycle", "Enable Hub self-lifecycle MCP tools (nous_lifecycle_manage)")
    .option("--no-allow-lifecycle", "Disable Hub self-lifecycle MCP tools")
    .option("--policy <level>", "Legacy alias: L0 (read_only) | L1 (full_access/write)")
    .option("--acp-policy <policy>", "Legacy alias: auto_l1|strict_ask|bypass|clear (prefer --permission-mode)")
    .option("--home <dir>")
    .option("--skills <csv>", "Comma-separated enabled skill names (empty string clears)")
    .option("--skill-packs <csv>", "Comma-separated enabled skill pack names (empty string clears)")
    .option(
      "--tool-groups <csv>",
      "Comma-separated MCP tool groups or presets (all|coordinator|coder|ops-cua|readonly), or `clear` to reset to default",
    )
    .option("--max-delegation-depth <n>")
    .option(
      "--token-budget <n>",
      "Cache-weighted effective root-tree token budget (default 10000000; 0 = unlimited; cached tokens billed at 0.1x)",
    )
    .option(
      "--soft-rollover-steps <steps|clear>",
      "Per-bot soft rollover step warning threshold (integer 50..500, or `clear` to unset)",
    )
    .option(
      "--fallback-providers <spec>",
      "Ordered fallback targets: CSV `provider:model[:effort],...`, JSON array, or `clear`",
    )
    .option("--failover-enabled", "Enable automatic provider failover")
    .option("--failover-disabled", "Disable automatic provider failover")
    .option("--failover-max-attempts <n>", "Max same-turn failover retries (0..4)")
    .option("--failover-cooldown-ms <ms>", "Circuit breaker cooldown in ms (5000..3600000)")
    .option("--failover-threshold <n>", "Consecutive failures before opening circuit (1..10)")
    .action(async (idOrName: string, opts, cmd: Command) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const patch: Record<string, unknown> = {};
      if (opts.name !== undefined) patch.name = opts.name;
      if (opts.slug !== undefined) patch.slug = opts.slug;
      if (opts.description !== undefined) {
        patch.description = opts.description === "" ? null : opts.description;
      }
      if (opts.defaultProject !== undefined) {
        patch.defaultProjectId =
          opts.defaultProject === "clear" || opts.defaultProject === "" ? null : opts.defaultProject;
      }
      if (opts.node !== undefined) patch.defaultNodeId = opts.node;
      if (opts.provider !== undefined) patch.defaultProvider = opts.provider;
      if (opts.model !== undefined) patch.defaultModel = opts.model;
      if (opts.effort !== undefined) patch.defaultEffort = opts.effort;
      if (opts.permissionMode !== undefined) {
        const parsedMode = SessionPermissionModeSchema.safeParse(String(opts.permissionMode).trim());
        if (!parsedMode.success) {
          throw new CliError(
            `Invalid --permission-mode "${String(opts.permissionMode)}". Expected one of: ${SessionPermissionModeSchema.options.join(", ")}.`,
            { code: "CLI_USAGE_ERROR", exitCode: 2 },
          );
        }
        patch.permissionMode = parsedMode.data;
      }
      if (cmd.getOptionValueSource("allowLifecycle") === "cli") {
        patch.allowLifecycleTools = Boolean(opts.allowLifecycle);
      }
      if (opts.policy !== undefined) patch.permissionPolicy = opts.policy;
      if (opts.acpPolicy !== undefined) {
        patch.acpPermissionPolicy =
          opts.acpPolicy === "clear" || opts.acpPolicy === "" ? null : opts.acpPolicy;
      }
      if (opts.home !== undefined) patch.homeDir = normalizeRemotePathInput(opts.home);
      if (opts.skills !== undefined) patch.enabledSkills = splitCsv(opts.skills) ?? [];
      if (opts.skillPacks !== undefined) patch.skillPacks = splitCsv(opts.skillPacks) ?? [];
      if (opts.toolGroups !== undefined) {
        const rawTg = String(opts.toolGroups).trim();
        patch.toolGroups =
          rawTg === "" || rawTg.toLowerCase() === "clear"
            ? null
            : (await import("@nous/protocol")).resolveToolGroupsInput(splitCsv(rawTg) ?? []);
      }
      if (opts.maxDelegationDepth !== undefined) {
        patch.maxDelegationDepth = parseBoundedIntOption(
          opts.maxDelegationDepth,
          "--max-delegation-depth",
          0,
          20,
        );
      }
      if (opts.tokenBudget !== undefined) {
        patch.tokenBudgetPerRoot = parseTokenBudgetOption(String(opts.tokenBudget));
      }
      if (opts.softRolloverSteps !== undefined) {
        patch.softRolloverSteps = parseSoftRolloverStepsOption(String(opts.softRolloverSteps), {
          allowClear: true,
        });
      }
      if (opts.fallbackProviders !== undefined) {
        patch.fallbackProviders = parseFallbackProvidersOption(String(opts.fallbackProviders));
      }
      const policyPatch: Record<string, unknown> = {};
      if (opts.failoverEnabled) policyPatch.enabled = true;
      if (opts.failoverDisabled) policyPatch.enabled = false;
      if (opts.failoverMaxAttempts !== undefined) {
        policyPatch.maxFailoversPerTurn = parseBoundedIntOption(
          opts.failoverMaxAttempts,
          "--failover-max-attempts",
          0,
          4,
        );
      }
      if (opts.failoverCooldownMs !== undefined) {
        policyPatch.cooldownMs = parseBoundedIntOption(
          opts.failoverCooldownMs,
          "--failover-cooldown-ms",
          5_000,
          3_600_000,
        );
      }
      if (opts.failoverThreshold !== undefined) {
        policyPatch.failureThreshold = parseBoundedIntOption(
          opts.failoverThreshold,
          "--failover-threshold",
          1,
          10,
        );
      }
      if (Object.keys(policyPatch).length > 0) {
        patch.failoverPolicy = policyPatch;
      }
      const res = await hubApi(`/api/v1/bots/${encodeURIComponent(idOrName)}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      printOut(res, g.json);
    });
  botsCmd
    .command("failover <idOrName>")
    .description("Inspect or update a Bot's provider auto-failover targets and circuit-breaker policy")
    .option("--enable", "Enable auto-failover")
    .option("--disable", "Disable auto-failover")
    .option(
      "--fallback-providers <spec>",
      "Ordered fallback targets: CSV `provider:model[:effort],...`, JSON array, or `clear`",
    )
    .option("--clear-fallbacks", "Remove all fallback providers")
    .option("--max-attempts <n>", "Max same-turn failover retries when mutatingToolCalls === 0 (0..4)")
    .option("--cooldown-ms <ms>", "Circuit breaker cooldown duration in ms (5000..3600000)")
    .option("--failure-threshold <n>", "Consecutive retryable failures before opening circuit (1..10)")
    .option("--retryable-classes <csv>", "Comma-separated retryable FailoverErrorClass values")
    .action(async (idOrName: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const patch: Record<string, unknown> = {};
      if (opts.clearFallbacks) {
        patch.fallbackProviders = null;
      } else if (opts.fallbackProviders !== undefined) {
        patch.fallbackProviders = parseFallbackProvidersOption(String(opts.fallbackProviders));
      }

      const policyPatch: Record<string, unknown> = {};
      if (opts.enable) policyPatch.enabled = true;
      if (opts.disable) policyPatch.enabled = false;
      if (opts.maxAttempts !== undefined) {
        policyPatch.maxFailoversPerTurn = parseBoundedIntOption(
          opts.maxAttempts,
          "--max-attempts",
          0,
          4,
        );
      }
      if (opts.cooldownMs !== undefined) {
        policyPatch.cooldownMs = parseBoundedIntOption(
          opts.cooldownMs,
          "--cooldown-ms",
          5_000,
          3_600_000,
        );
      }
      if (opts.failureThreshold !== undefined) {
        policyPatch.failureThreshold = parseBoundedIntOption(
          opts.failureThreshold,
          "--failure-threshold",
          1,
          10,
        );
      }
      if (opts.retryableClasses !== undefined) {
        const { FailoverErrorClassSchema } = await import("@nous/protocol");
        const classes = (splitCsv(String(opts.retryableClasses)) ?? []).map(
          (c) => FailoverErrorClassSchema.parse(c) as FailoverErrorClass,
        );
        policyPatch.retryableClasses = classes;
      }
      if (Object.keys(policyPatch).length > 0) {
        patch.failoverPolicy = policyPatch;
      }

      if (Object.keys(patch).length === 0) {
        const { DEFAULT_FAILOVER_POLICY } = await import("@nous/protocol");
        const res = (await hubApi("/api/v1/bots")) as {
          bots: Array<{
            id: string;
            name: string;
            slug?: string;
            defaultProvider: string;
            defaultModel: string;
            fallbackProviders?: FallbackProviderTarget[];
            failoverPolicy?: unknown;
          }>;
        };
        const match = (res.bots ?? []).find(
          (b) => b.id === idOrName || b.name === idOrName || b.slug === idOrName,
        );
        if (!match) {
          throw new Error(`Unknown bot: ${idOrName}`);
        }
        printOut(
          {
            botId: match.id,
            name: match.name,
            defaultProvider: match.defaultProvider,
            defaultModel: match.defaultModel,
            fallbackProviders: match.fallbackProviders ?? [],
            failoverPolicy: match.failoverPolicy ?? DEFAULT_FAILOVER_POLICY,
          },
          g.json,
        );
        return;
      }

      const updated = await hubApi(`/api/v1/bots/${encodeURIComponent(idOrName)}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      printOut(updated, g.json);
    });
  botsCmd
    .command("approval-rules <idOrName>")
    .description("[DEPRECATED] Per-bot approval-rules has been removed; configure --permission-mode on `nous bots update` instead")
    .option("--safe-clean-roots <csv>", "[Deprecated] Legacy safeCleanRoots option")
    .option("--protected-branches <csv>", "[Deprecated] Legacy protectedBranchPatterns option")
    .option("--rule-override <csv>", "[Deprecated] Legacy Soft L2 rule overrides option")
    .option("--clear", "[Deprecated] Legacy reset option", false)
    .action(async (idOrName: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const hasMutation =
        Boolean(opts.clear) ||
        opts.safeCleanRoots !== undefined ||
        opts.protectedBranches !== undefined ||
        opts.ruleOverride !== undefined;
      const replacement = `nous bots update ${idOrName} --permission-mode full_access|auto_edit|ask|read_only`;
      try {
        const res = await hubApi(
          `/api/v1/bots/${encodeURIComponent(idOrName)}/approval-rules`,
          hasMutation ? { method: "POST", body: JSON.stringify({}) } : undefined,
        );
        const obj =
          res && typeof res === "object" && !Array.isArray(res)
            ? (res as Record<string, unknown>)
            : { result: res };
        if (g.json) {
          printOut({ ...obj, deprecated: true, replacement }, true);
        } else {
          printOut(
            `[DEPRECATED] Per-bot approval-rules is deprecated. Use: ${replacement}\n${JSON.stringify(obj, null, 2)}`,
            false,
          );
        }
      } catch (err) {
        if (err instanceof CliError && err.status === 410) {
          const details =
            err.details && typeof err.details === "object" && !Array.isArray(err.details)
              ? (err.details as Record<string, unknown>)
              : undefined;
          const message =
            typeof details?.message === "string" && details.message.trim()
              ? details.message.trim()
              : "Per-bot approval-rules has been removed. Configure bot permissionMode (full_access | auto_edit | ask | read_only) via `nous bots update` instead.";
          const payload = {
            ok: false,
            deprecated: true,
            error: "DEPRECATED_ENDPOINT",
            botRef: idOrName,
            message,
            replacement,
          };
          if (g.json) {
            printOut(payload, true);
          } else {
            printOut(`[DEPRECATED] ${message}\nReplacement: ${replacement}`, false);
          }
          return;
        }
        throw err;
      }
    });
  const mcpCmd = botsCmd
    .command("mcp")
    .description("Manage and probe per-Bot external MCP servers (http, sse, stdio)");
  mcpCmd
    .command("list")
    .description("List external MCP servers configured on a Bot (with masked secrets)")
    .requiredOption("--bot <idOrName>", "Bot ID, name, or slug")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const bot = await resolveBotByRef(hubApi, String(opts.bot));
      const payload = {
        botId: bot.id,
        name: bot.name,
        mcpServers: bot.mcpServers ?? [],
      };
      if (g.json) {
        printOut(payload, true);
      } else {
        printOut(formatMcpServersHuman(bot), false);
      }
    });
  mcpCmd
    .command("add")
    .description("Attach or update an external MCP server on a Bot")
    .requiredOption("--bot <idOrName>", "Bot ID, name, or slug")
    .requiredOption("--name <name>", "Unique server name (cannot use reserved 'nous-hub', 'nous-hub-*', or 'nous-hub_*')")
    .requiredOption("--type <type>", "Transport type: http|sse|stdio")
    .option("--url <url>", "Endpoint URL (required for http|sse)")
    .option("--header <name=value>", "HTTP/SSE header (repeatable)", collectKeyValueOption, [])
    .option("--command <cmd>", "Executable command (required for stdio)")
    .option("--args <csvOrJson>", "Stdio args as comma-separated list or JSON string array")
    .option("--env <name=value>", "Stdio environment variable (repeatable)", collectKeyValueOption, [])
    .option("--probe", "Immediately probe the MCP server after saving", false)
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const { isReservedMcpServerName, McpServerConfigSchema } = await import("@nous/protocol");
      const cleanName = String(opts.name).trim();
      if (isReservedMcpServerName(cleanName)) {
        throw new Error(
          `MCP server name "${cleanName}" is reserved for Nous Hub built-in tools (cannot use "nous-hub", "nous-hub-*", or "nous-hub_*")`,
        );
      }
      const bot = await resolveBotByRef(hubApi, String(opts.bot));
      const transport = String(opts.type).trim().toLowerCase();
      let candidate: McpServerConfig;
      if (transport === "http" || transport === "sse") {
        if (!opts.url) {
          throw new Error(`--url is required for MCP transport "${transport}"`);
        }
        candidate = McpServerConfigSchema.parse({
          type: transport,
          name: cleanName,
          url: String(opts.url).trim(),
          headers: (opts.header as McpHttpHeader[]) ?? [],
        });
      } else if (transport === "stdio") {
        if (!opts.command) {
          throw new Error('--command is required for MCP transport "stdio"');
        }
        candidate = McpServerConfigSchema.parse({
          type: "stdio",
          name: cleanName,
          command: String(opts.command).trim(),
          args: parseStdioArgsOption(opts.args ? String(opts.args) : undefined),
          env: (opts.env as McpHttpHeader[]) ?? [],
        });
      } else {
        throw new Error(`Unsupported MCP transport "${opts.type}": expected http, sse, or stdio`);
      }

      const existingServers = (bot.mcpServers ?? []).filter(
        (s) => s.name.trim().toLowerCase() !== candidate.name.trim().toLowerCase(),
      );
      const nextServers = [...existingServers, candidate];
      const updated = (await hubApi(`/api/v1/bots/${encodeURIComponent(bot.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ mcpServers: nextServers }),
      })) as { bot: CliBotMcpListEntry };

      let probeResult: McpServerProbeResult | undefined;
      if (opts.probe) {
        probeResult = (await hubApi(
          `/api/v1/bots/${encodeURIComponent(bot.id)}/mcp-servers/probe`,
          {
            method: "POST",
            body: JSON.stringify({ serverName: candidate.name }),
          },
        )) as McpServerProbeResult;
      }

      if (g.json) {
        printOut(
          {
            botId: updated.bot.id,
            mcpServers: updated.bot.mcpServers ?? [],
            ...(probeResult ? { probe: probeResult } : {}),
          },
          true,
        );
      } else {
        const lines = [
          `Saved external MCP server "${candidate.name}" (${candidate.type.toUpperCase()}) on bot "${updated.bot.name}".`,
        ];
        if (probeResult) {
          lines.push(formatProbeResultHuman(probeResult));
        }
        printOut(lines.join("\n"), false);
      }
    });
  mcpCmd
    .command("remove")
    .description("Remove an external MCP server from a Bot")
    .requiredOption("--bot <idOrName>", "Bot ID, name, or slug")
    .requiredOption("--name <name>", "External MCP server name to remove")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const bot = await resolveBotByRef(hubApi, String(opts.bot));
      const targetName = String(opts.name).trim();
      const current = bot.mcpServers ?? [];
      const nextServers = current.filter(
        (s) => s.name.trim().toLowerCase() !== targetName.toLowerCase(),
      );
      if (nextServers.length === current.length) {
        throw new Error(`External MCP server "${targetName}" not found on bot "${bot.name}"`);
      }
      const updated = (await hubApi(`/api/v1/bots/${encodeURIComponent(bot.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ mcpServers: nextServers }),
      })) as { bot: CliBotMcpListEntry };
      if (g.json) {
        printOut(
          {
            removed: true,
            botId: updated.bot.id,
            serverName: targetName,
            mcpServers: updated.bot.mcpServers ?? [],
          },
          true,
        );
      } else {
        printOut(`Removed external MCP server "${targetName}" from bot "${updated.bot.name}".`, false);
      }
    });
  mcpCmd
    .command("probe")
    .description("Probe an attached external MCP server (or inline server config) for connectivity")
    .requiredOption("--bot <idOrName>", "Bot ID, name, or slug")
    .option("--name <name>", "Attached external MCP server name to probe")
    .option("--type <type>", "Inline transport type: http|sse|stdio")
    .option("--url <url>", "Inline HTTP/SSE URL")
    .option("--header <name=value>", "Inline HTTP/SSE header (repeatable)", collectKeyValueOption, [])
    .option("--command <cmd>", "Inline stdio command")
    .option("--args <csvOrJson>", "Inline stdio args")
    .option("--env <name=value>", "Inline stdio env var (repeatable)", collectKeyValueOption, [])
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const bot = await resolveBotByRef(hubApi, String(opts.bot));
      let body: Record<string, unknown>;
      if (opts.type) {
        const { isReservedMcpServerName, McpServerConfigSchema } = await import("@nous/protocol");
        const transport = String(opts.type).trim().toLowerCase();
        const serverName = String(opts.name ?? "probe-check").trim();
        if (isReservedMcpServerName(serverName)) {
          throw new Error(
            `MCP server name "${serverName}" is reserved for Nous Hub built-in tools (cannot use "nous-hub", "nous-hub-*", or "nous-hub_*")`,
          );
        }
        if (transport === "http" || transport === "sse") {
          if (!opts.url) {
            throw new Error(`--url is required when probing inline "${transport}" MCP server`);
          }
          body = {
            server: McpServerConfigSchema.parse({
              type: transport,
              name: serverName,
              url: String(opts.url).trim(),
              headers: (opts.header as McpHttpHeader[]) ?? [],
            }),
          };
        } else if (transport === "stdio") {
          if (!opts.command) {
            throw new Error('--command is required when probing inline "stdio" MCP server');
          }
          body = {
            server: McpServerConfigSchema.parse({
              type: "stdio",
              name: serverName,
              command: String(opts.command).trim(),
              args: parseStdioArgsOption(opts.args ? String(opts.args) : undefined),
              env: (opts.env as McpHttpHeader[]) ?? [],
            }),
          };
        } else {
          throw new Error(`Unsupported MCP transport "${opts.type}": expected http, sse, or stdio`);
        }
      } else {
        if (!opts.name) {
          throw new Error("Specify --name <serverName> (or pass --type with inline config) to probe");
        }
        body = { serverName: String(opts.name).trim() };
      }

      const res = (await hubApi(`/api/v1/bots/${encodeURIComponent(bot.id)}/mcp-servers/probe`, {
        method: "POST",
        body: JSON.stringify(body),
      })) as McpServerProbeResult;

      if (g.json) {
        printOut(res, true);
      } else {
        printOut(formatProbeResultHuman(res), false);
      }
    });

  botsCmd
    .command("simulate-policy <idOrName>")
    .description("[DEPRECATED] Policy simulator has been removed; sessions use canonical 4-mode SessionPermissionMode plus the 3 Hub redlines")
    .option("--tool <name>", "[Deprecated] Legacy tool name argument")
    .option("--command <cmd>", "[Deprecated] Legacy shell command argument")
    .option("--path <filePath>", "[Deprecated] Legacy target file path argument")
    .option("--input <json>", "[Deprecated] Legacy raw JSON object input argument")
    .option("--session <sessionId>", "[Deprecated] Legacy Session ID argument")
    .option("--permission-level <level>", "[Deprecated] Legacy permission level override")
    .action(async (idOrName: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      let parsedInput: Record<string, unknown> | undefined;
      if (opts.input !== undefined) {
        let rawParsed: unknown;
        try {
          rawParsed = JSON.parse(String(opts.input));
        } catch (err) {
          throw new Error(
            `Invalid --input JSON: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        if (!rawParsed || typeof rawParsed !== "object" || Array.isArray(rawParsed)) {
          throw new Error("--input must be a JSON object");
        }
        parsedInput = rawParsed as Record<string, unknown>;
      }
      const body: Record<string, unknown> = {
        toolName: opts.tool ? String(opts.tool).trim() : "unknown",
        ...(parsedInput ? { input: parsedInput } : {}),
        ...(opts.command !== undefined ? { command: String(opts.command) } : {}),
        ...(opts.path !== undefined ? { filePath: String(opts.path) } : {}),
        ...(opts.session !== undefined ? { sessionId: String(opts.session).trim() } : {}),
        ...(opts.permissionLevel !== undefined
          ? { permissionLevel: String(opts.permissionLevel).trim().toUpperCase() }
          : {}),
      };
      const replacement = "Configure Bot/Session --permission-mode (full_access|auto_edit|ask|read_only)";
      try {
        const res = (await hubApi(
          `/api/v1/bots/${encodeURIComponent(idOrName)}/policy/simulate`,
          {
            method: "POST",
            body: JSON.stringify(body),
          },
        )) as Record<string, unknown>;
        if (g.json) {
          printOut({ ...res, deprecated: true, replacement }, true);
        } else {
          printOut(
            `[DEPRECATED] Policy simulator is deprecated. ${replacement}\n${JSON.stringify(res, null, 2)}`,
            false,
          );
        }
      } catch (err) {
        if (err instanceof CliError && err.status === 410) {
          const details =
            err.details && typeof err.details === "object" && !Array.isArray(err.details)
              ? (err.details as Record<string, unknown>)
              : undefined;
          const message =
            typeof details?.message === "string" && details.message.trim()
              ? details.message.trim()
              : "Policy simulator has been removed. Sessions use canonical 4-mode SessionPermissionMode (full_access | auto_edit | ask | read_only) plus the 3 Hub redlines.";
          const payload = {
            ok: false,
            deprecated: true,
            error: "DEPRECATED_ENDPOINT",
            botRef: idOrName,
            ...(opts.tool ? { toolName: String(opts.tool).trim() } : {}),
            message,
            replacement,
          };
          if (g.json) {
            printOut(payload, true);
          } else {
            printOut(`[DEPRECATED] ${message}\nReplacement: ${replacement}`, false);
          }
          return;
        }
        throw err;
      }
    });

  botsCmd
    .command("delete <idOrName>")
    .description("Delete a Bot and clean up its sessions/bindings")
    .action(async (idOrName: string) => {
      const g = program.opts<{ json: boolean }>();
      printOut(await hubApi(`/api/v1/bots/${encodeURIComponent(idOrName)}`, { method: "DELETE" }), g.json);
    });
}
