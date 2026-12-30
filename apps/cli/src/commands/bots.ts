import type {
  ApprovalRuleOverride,
  EffortLevel,
  FailoverErrorClass,
  FallbackProviderTarget,
  McpHttpHeader,
  McpServerConfig,
  McpServerProbeResult,
} from "@nous/protocol";
import {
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
    .option("--policy <level>", "L0|L1 (Plan B: L0 read-only; L1 read/write with L2 approval; legacy L2 maps to L1)", "L1")
    .option("--acp-policy <policy>", "auto_l1|strict_ask|bypass (local ACP only; never overrides L0 or Hub L2)")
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
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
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
          permissionPolicy: opts.policy,
          ...(opts.acpPolicy ? { acpPermissionPolicy: opts.acpPolicy } : {}),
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
    .option("--policy <level>", "L0|L1 (Plan B: L0 read-only; L1 read/write with L2 approval; legacy L2 maps to L1)")
    .option("--acp-policy <policy>", "auto_l1|strict_ask|bypass|clear (local ACP only; never overrides L0 or Hub L2)")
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
    .action(async (idOrName: string, opts) => {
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
    .description("Inspect or configure a Bot's fine-grained approvalRules (safeCleanRoots, protectedBranchPatterns, Soft L2 ruleOverrides)")
    .option("--safe-clean-roots <csv>", "Comma-separated safeCleanRoots directories (empty string clears)")
    .option("--protected-branches <csv>", "Comma-separated protectedBranchPatterns globs")
    .option("--rule-override <csv>", "Comma-separated Soft L2 rule overrides (`rule=allow_l1|ask_once|ask_session|ask_tree|hard_l2`)")
    .option("--clear", "Reset Bot approvalRules back to defaults", false)
    .action(async (idOrName: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const hasMutation =
        Boolean(opts.clear) ||
        opts.safeCleanRoots !== undefined ||
        opts.protectedBranches !== undefined ||
        opts.ruleOverride !== undefined;
      if (!hasMutation) {
        printOut(await hubApi(`/api/v1/bots/${encodeURIComponent(idOrName)}/approval-rules`), g.json);
        return;
      }
      if (opts.clear) {
        printOut(
          await hubApi(`/api/v1/bots/${encodeURIComponent(idOrName)}/approval-rules`, {
            method: "POST",
            body: JSON.stringify({ approvalRules: null }),
          }),
          g.json,
        );
        return;
      }
      const { ApprovalRuleOverrideSchema, DEFAULT_PROTECTED_BRANCH_PATTERNS } = await import(
        "@nous/protocol"
      );
      const existing = (await hubApi(
        `/api/v1/bots/${encodeURIComponent(idOrName)}/approval-rules`,
      )) as {
        approvalRules?: {
          safeCleanRoots?: string[];
          protectedBranchPatterns?: string[];
          ruleOverrides?: Record<string, ApprovalRuleOverride>;
        };
      };
      const nextSafeCleanRoots =
        opts.safeCleanRoots !== undefined
          ? (splitCsv(String(opts.safeCleanRoots)) ?? [])
          : (existing.approvalRules?.safeCleanRoots ?? []);
      const nextProtected =
        opts.protectedBranches !== undefined
          ? (splitCsv(String(opts.protectedBranches)) ?? [...DEFAULT_PROTECTED_BRANCH_PATTERNS])
          : (existing.approvalRules?.protectedBranchPatterns ?? [...DEFAULT_PROTECTED_BRANCH_PATTERNS]);
      const nextOverrides: Record<string, ApprovalRuleOverride> = {
        ...(existing.approvalRules?.ruleOverrides ?? {}),
      };
      if (opts.ruleOverride !== undefined) {
        for (const item of splitCsv(String(opts.ruleOverride)) ?? []) {
          const eqIdx = item.indexOf("=");
          if (eqIdx <= 0) {
            throw new Error(`Invalid --rule-override entry "${item}": expected rule=mode`);
          }
          const rule = item.slice(0, eqIdx).trim();
          const mode = item.slice(eqIdx + 1).trim();
          if (!mode || mode === "default" || mode === "clear") {
            delete nextOverrides[rule];
          } else {
            nextOverrides[rule] = ApprovalRuleOverrideSchema.parse(mode);
          }
        }
      }
      printOut(
        await hubApi(`/api/v1/bots/${encodeURIComponent(idOrName)}/approval-rules`, {
          method: "POST",
          body: JSON.stringify({
            safeCleanRoots: nextSafeCleanRoots,
            protectedBranchPatterns: nextProtected,
            ruleOverrides: nextOverrides,
          }),
        }),
        g.json,
      );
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
    .description("Pure read-only dry-run evaluation of Bot permission policy, INVARIANTS guards, Lifecycle Hooks, approval rules & active grants")
    .requiredOption("--tool <name>", "Tool name to evaluate (e.g. run_command, write_file, nous_channel_send)")
    .option("--command <cmd>", "Optional shell command string")
    .option("--path <filePath>", "Optional target file path")
    .option("--input <json>", "Optional raw JSON object input for the tool")
    .option("--session <sessionId>", "Optional Session ID to include session permission & active lane/tree grants")
    .option("--permission-level <level>", "Optional what-if permission level override (L0|L1|L2)")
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
        toolName: String(opts.tool).trim(),
        ...(parsedInput ? { input: parsedInput } : {}),
        ...(opts.command !== undefined ? { command: String(opts.command) } : {}),
        ...(opts.path !== undefined ? { filePath: String(opts.path) } : {}),
        ...(opts.session !== undefined ? { sessionId: String(opts.session).trim() } : {}),
        ...(opts.permissionLevel !== undefined
          ? { permissionLevel: String(opts.permissionLevel).trim().toUpperCase() }
          : {}),
      };
      const res = (await hubApi(
        `/api/v1/bots/${encodeURIComponent(idOrName)}/policy/simulate`,
        {
          method: "POST",
          body: JSON.stringify(body),
        },
      )) as {
        botName?: string;
        toolName?: string;
        verdict: string;
        effectiveLevel: string;
        winningLayer: string;
        reason: string;
        matchedGrant?: { id: string; scopeKind: string; matchedRule: string; targetScope: string };
        matchedRules?: Array<{ layer: string; ruleId: string; action: string; detail: string }>;
      };
      if (g.json) {
        printOut(res, true);
        return;
      }
      const lines = [
        `[${res.verdict.toUpperCase()}] bot=${res.botName ?? idOrName} tool=${res.toolName ?? opts.tool} level=${res.effectiveLevel} layer=${res.winningLayer}`,
        `Reason: ${res.reason}`,
      ];
      if (res.matchedGrant) {
        lines.push(
          `Matched Grant: ${res.matchedGrant.id} (${res.matchedGrant.scopeKind}, rule=${res.matchedGrant.matchedRule}, scope=${res.matchedGrant.targetScope})`,
        );
      }
      if (Array.isArray(res.matchedRules) && res.matchedRules.length > 0) {
        lines.push("Matched Rules:");
        for (const r of res.matchedRules) {
          lines.push(`  - [${r.layer}/${r.action}] ${r.ruleId}: ${r.detail}`);
        }
      }
      printOut(lines.join("\n"), false);
    });

  botsCmd
    .command("delete <idOrName>")
    .description("Delete a Bot and clean up its sessions/bindings")
    .action(async (idOrName: string) => {
      const g = program.opts<{ json: boolean }>();
      printOut(await hubApi(`/api/v1/bots/${encodeURIComponent(idOrName)}`, { method: "DELETE" }), g.json);
    });
}
