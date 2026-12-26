import {
  ApprovalRuleOverrideSchema,
  DEFAULT_FAILOVER_POLICY,
  DEFAULT_PROTECTED_BRANCH_PATTERNS,
  FailoverErrorClassSchema,
  FallbackProviderTargetSchema,
  resolveToolGroupsInput,
  type ApprovalRuleOverride,
  type EffortLevel,
  type FailoverErrorClass,
  type FallbackProviderTarget,
} from "@nous/protocol";
import {
  parseTokenBudgetOption,
  printOut,
  splitCsv,
  type CliContext,
} from "../cli-helpers.js";
import { normalizeRemotePathInput } from "../profiles.js";

/**
 * Parses `--fallback-providers` input accepting either a JSON array of
 * `{ provider, model, effort?, priority? }` or comma-separated `provider:model[:effort]` entries.
 */
export function parseFallbackProvidersOption(raw: string): FallbackProviderTarget[] | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "clear") return null;
  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed)) {
      throw new Error("--fallback-providers JSON must be an array");
    }
    return parsed.map((item) => FallbackProviderTargetSchema.parse(item));
  }
  const items = trimmed
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return items.map((entry, idx) => {
    const parts = entry.split(":").map((p) => p.trim());
    if (parts.length < 2 || !parts[0] || !parts[1]) {
      throw new Error(
        `Invalid fallback provider entry "${entry}": expected "provider:model" or "provider:model:effort"`,
      );
    }
    const [provider, model, rawEffort] = parts;
    return FallbackProviderTargetSchema.parse({
      provider,
      model,
      ...(rawEffort ? { effort: rawEffort as EffortLevel } : {}),
      priority: idx + 1,
    });
  });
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
    .option("--effort <effort>", "low|medium|high|xhigh", "medium")
    .option("--policy <level>", "L0|L1 (Plan B: L0 read-only; L1 read/write with L2 approval; legacy L2 maps to L1)", "L1")
    .option("--acp-policy <policy>", "auto_l1|strict_ask|bypass (local ACP only; never overrides L0 or Hub L2)")
    .option(
      "--token-budget <n>",
      "Cache-weighted effective root-tree token budget (default 10000000; 0 = unlimited; cached tokens billed at 0.1x)",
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
      const toolGroups =
        opts.toolGroups !== undefined && String(opts.toolGroups).trim() && String(opts.toolGroups).trim() !== "clear"
          ? resolveToolGroupsInput(splitCsv(String(opts.toolGroups)) ?? [])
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
              ? { maxFailoversPerTurn: Number(opts.failoverMaxAttempts) }
              : {}),
            ...(opts.failoverCooldownMs !== undefined
              ? { cooldownMs: Number(opts.failoverCooldownMs) }
              : {}),
            ...(opts.failoverThreshold !== undefined
              ? { failureThreshold: Number(opts.failoverThreshold) }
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
    .option("--effort <effort>", "low|medium|high|xhigh")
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
            : resolveToolGroupsInput(splitCsv(rawTg) ?? []);
      }
      if (opts.maxDelegationDepth !== undefined) {
        patch.maxDelegationDepth = Number(opts.maxDelegationDepth);
      }
      if (opts.tokenBudget !== undefined) {
        patch.tokenBudgetPerRoot = parseTokenBudgetOption(String(opts.tokenBudget));
      }
      if (opts.fallbackProviders !== undefined) {
        patch.fallbackProviders = parseFallbackProvidersOption(String(opts.fallbackProviders));
      }
      const policyPatch: Record<string, unknown> = {};
      if (opts.failoverEnabled) policyPatch.enabled = true;
      if (opts.failoverDisabled) policyPatch.enabled = false;
      if (opts.failoverMaxAttempts !== undefined) {
        policyPatch.maxFailoversPerTurn = Number(opts.failoverMaxAttempts);
      }
      if (opts.failoverCooldownMs !== undefined) {
        policyPatch.cooldownMs = Number(opts.failoverCooldownMs);
      }
      if (opts.failoverThreshold !== undefined) {
        policyPatch.failureThreshold = Number(opts.failoverThreshold);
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
      if (opts.maxAttempts !== undefined) policyPatch.maxFailoversPerTurn = Number(opts.maxAttempts);
      if (opts.cooldownMs !== undefined) policyPatch.cooldownMs = Number(opts.cooldownMs);
      if (opts.failureThreshold !== undefined) {
        policyPatch.failureThreshold = Number(opts.failureThreshold);
      }
      if (opts.retryableClasses !== undefined) {
        const classes = (splitCsv(String(opts.retryableClasses)) ?? []).map(
          (c) => FailoverErrorClassSchema.parse(c) as FailoverErrorClass,
        );
        policyPatch.retryableClasses = classes;
      }
      if (Object.keys(policyPatch).length > 0) {
        patch.failoverPolicy = policyPatch;
      }

      if (Object.keys(patch).length === 0) {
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
  botsCmd
    .command("delete <idOrName>")
    .description("Delete a Bot and clean up its sessions/bindings")
    .action(async (idOrName: string) => {
      const g = program.opts<{ json: boolean }>();
      printOut(await hubApi(`/api/v1/bots/${encodeURIComponent(idOrName)}`, { method: "DELETE" }), g.json);
    });
}
