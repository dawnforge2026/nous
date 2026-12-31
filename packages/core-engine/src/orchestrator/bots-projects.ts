import { createHash, randomUUID } from "node:crypto";
import {
  AcpPermissionPolicySchema,
  ApprovalRulesConfigSchema,
  BOT_SOFT_ROLLOVER_STEPS_MAX,
  BOT_SOFT_ROLLOVER_STEPS_MIN,
  BotSoftRolloverStepsSchema,
  DEFAULT_MCP_TOOL_GROUPS,
  EffortLevelSchema,
  inspectApprovalRuleOverrides,
  isReservedMcpServerName,
  McpServerConfigSchema,
  McpToolGroupSchema,
  parseBotSoftRolloverSteps,
  permissionModeToLegacyLevel,
  ProjectCreateInputSchema,
  ProjectUpdateInputSchema,
  resolveLegacyPermissionMode,
  SessionPermissionModeSchema,
  validateMcpServerUrl,
  validateStdioMcpCommand,
  type AcpPermissionPolicy,
  type ApprovalRulesConfig,
  type ApprovalRulesConfigInput,
  type EffortLevel,
  type FailoverPolicy,
  type FallbackProviderTarget,
  type McpServerConfig,
  type McpToolGroup,
  type PermissionLevel,
  type ProjectCreateInput,
  type ProjectRecord,
  type ProjectUpdateInput,
  type SessionPermissionMode,
} from "@nous/protocol";
import type { OrchestratorContext } from "./context.js";
import { mergeBotFailoverConfig, parseBotFailoverConfig } from "./failover.js";
import {
  GuardrailError,
  type AffectedBatchParent,
  type BotRecord,
  type NodeRecord,
  type SessionRecord,
} from "./types.js";

export interface BotProjectServiceDeps {
  advanceOpenBatchesForDisruptedChildInTx(childSessionId: string, reason: string, opts?: { excludeParentIds?: Set<string>; botNameHint?: string }): AffectedBatchParent[];
  collectDescendantSessionIds(seedIds: string[]): string[];
  deleteSessionIdsInTx(sessionIds: string[]): void;
  getNode(nodeId: string): NodeRecord | null;
  getSession(sessionId: string): SessionRecord | null;
  mergeAffectedBatchParents(entries: AffectedBatchParent[]): AffectedBatchParent[];
}

function validateBotMcpServers(servers: readonly McpServerConfig[]): McpServerConfig[] {
  const validated: McpServerConfig[] = [];
  const seenNames = new Set<string>();
  for (const raw of servers) {
    let parsed: McpServerConfig;
    try {
      parsed = McpServerConfigSchema.parse(raw);
    } catch (err) {
      throw new GuardrailError(
        "INVALID_MCP_SERVERS",
        err instanceof Error ? err.message : String(err),
      );
    }
    const cleanName = parsed.name.trim();
    if (!cleanName) {
      throw new GuardrailError("INVALID_MCP_SERVERS", "MCP server name must not be empty");
    }
    if (isReservedMcpServerName(cleanName)) {
      throw new GuardrailError(
        "RESERVED_MCP_SERVER_NAME",
        `MCP server name "${cleanName}" is reserved for Nous Hub built-in tools (names matching "nous-hub", "nous-hub-*", or "nous-hub_*" are reserved)`,
      );
    }
    const lowerName = cleanName.toLowerCase();
    if (seenNames.has(lowerName)) {
      throw new GuardrailError(
        "DUPLICATE_MCP_SERVER_NAME",
        `Duplicate external MCP server name: "${cleanName}"`,
      );
    }
    seenNames.add(lowerName);

    if (parsed.type === "http" || parsed.type === "sse") {
      const urlCheck = validateMcpServerUrl(parsed.url);
      if (!urlCheck.ok) {
        throw new GuardrailError("UNSAFE_MCP_SERVER_URL", urlCheck.error);
      }
      validated.push({ ...parsed, name: cleanName, url: parsed.url.trim() });
    } else {
      const cmdCheck = validateStdioMcpCommand(parsed.command);
      if (!cmdCheck.ok) {
        throw new GuardrailError("UNSAFE_MCP_COMMAND", cmdCheck.error);
      }
      validated.push({ ...parsed, name: cleanName, command: cmdCheck.command });
    }
  }
  return validated;
}

function validateAdditionalReadDirs(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    throw new GuardrailError(
      "INVALID_ADDITIONAL_READ_DIRS",
      "additionalReadDirs must be an array of non-empty directory paths",
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      throw new GuardrailError(
        "INVALID_ADDITIONAL_READ_DIRS",
        "Each additionalReadDirs entry must be a non-empty string",
      );
    }
    const clean = entry.trim();
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function validateSoftRolloverSteps(raw: unknown): number {
  const parsed = BotSoftRolloverStepsSchema.safeParse(raw);
  if (!parsed.success) {
    throw new GuardrailError(
      "INVALID_BOT_CONFIG",
      `softRolloverSteps must be an integer between ${BOT_SOFT_ROLLOVER_STEPS_MIN} and ${BOT_SOFT_ROLLOVER_STEPS_MAX} (received ${String(raw)})`,
    );
  }
  return parsed.data;
}

export class BotProjectService {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: BotProjectServiceDeps,
  ) {}

  public createBot(params: {
    id?: string;
    name: string;
    slug?: string;
    description?: string;
    defaultProjectId?: string | null;
    defaultNodeId: string;
    defaultProvider: string;
    defaultModel: string;
    defaultEffort?: EffortLevel;
    permissionPolicy?: PermissionLevel;
    permissionMode?: SessionPermissionMode;
    acpPermissionPolicy?: AcpPermissionPolicy;
    approvalRules?: ApprovalRulesConfigInput | null;
    maxDelegationDepth?: number;
    tokenBudgetPerRoot?: number;
    softRolloverSteps?: number | null;
    homeDir: string;
    additionalReadDirs?: string[];
    enabledSkills?: string[];
    skillPacks?: string[];
    mcpServers?: McpServerConfig[];
    toolGroups?: McpToolGroup[] | null;
    allowLifecycleTools?: boolean;
    fallbackProviders?: FallbackProviderTarget[];
    failoverPolicy?: Partial<FailoverPolicy>;
  }): BotRecord {
    const id = params.id ?? `bot_${randomUUID().slice(0, 8)}`;
    let slug: string;
    if (params.slug !== undefined) {
      const candidate = params.slug.trim();
      if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(candidate)) {
        throw new GuardrailError(
          "INVALID_BOT_SLUG",
          `Invalid bot slug "${params.slug}": must match ^[a-z0-9][a-z0-9_-]{0,63}$`,
        );
      }
      slug = candidate;
    } else {
      const asciiSlug = params.name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 48);
      slug =
        asciiSlug.length >= 2
          ? asciiSlug
          : `bot_${createHash("sha256").update(params.name.trim() || id, "utf-8").digest("hex").slice(0, 8)}`;
    }
    const validatedAcpPolicy =
      params.acpPermissionPolicy !== undefined
        ? AcpPermissionPolicySchema.parse(params.acpPermissionPolicy)
        : undefined;
    const validatedPermissionMode =
      params.permissionMode !== undefined
        ? SessionPermissionModeSchema.parse(params.permissionMode)
        : undefined;
    const resolvedPermissionMode: SessionPermissionMode =
      validatedPermissionMode ??
      resolveLegacyPermissionMode({
        permissionPolicy: params.permissionPolicy ?? "L1",
        acpPermissionPolicy: validatedAcpPolicy,
      });
    const resolvedPermissionPolicy: PermissionLevel =
      validatedPermissionMode !== undefined
        ? permissionModeToLegacyLevel(validatedPermissionMode)
        : (params.permissionPolicy ?? "L1");
    let validatedApprovalRules: ApprovalRulesConfig | undefined;
    if (params.approvalRules !== undefined && params.approvalRules !== null) {
      const parsedRules = ApprovalRulesConfigSchema.safeParse(params.approvalRules);
      if (!parsedRules.success) {
        throw new GuardrailError(
          "INVALID_APPROVAL_RULES",
          parsedRules.error.issues.map((i) => `${i.path.join(".") || "approvalRules"}: ${i.message}`).join("; "),
        );
      }
      const checked = inspectApprovalRuleOverrides(parsedRules.data.ruleOverrides);
      if (checked.blockedHardL2Downgrades.length > 0) {
        throw new GuardrailError(
          "HARD_L2_DOWNGRADE_FORBIDDEN",
          `Cannot downgrade immutable Hard L2 rule(s): ${checked.blockedHardL2Downgrades.join(", ")}`,
        );
      }
      validatedApprovalRules = {
        ...parsedRules.data,
        safeCleanRoots: [...new Set(parsedRules.data.safeCleanRoots.map((r) => r.trim()).filter(Boolean))],
        protectedBranchPatterns: [
          ...new Set(parsedRules.data.protectedBranchPatterns.map((p) => p.trim()).filter(Boolean)),
        ],
        ruleOverrides: checked.sanitized,
      };
    }
    const validatedMcpServers = validateBotMcpServers(params.mcpServers ?? []);
    let validatedToolGroups: McpToolGroup[] | undefined;
    if (Array.isArray(params.toolGroups) && params.toolGroups.length > 0) {
      const unique = new Set<McpToolGroup>();
      for (const grp of params.toolGroups) {
        const parsedGrp = McpToolGroupSchema.safeParse(grp);
        if (!parsedGrp.success) {
          throw new GuardrailError("INVALID_TOOL_GROUPS", `Invalid MCP tool group: ${String(grp)}`);
        }
        unique.add(parsedGrp.data);
      }
      validatedToolGroups = [...unique].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    }
    const normalizedDescription =
      typeof params.description === "string" && params.description.trim().length > 0
        ? params.description.trim()
        : undefined;
    const normalizedDefaultProjectId =
      typeof params.defaultProjectId === "string" && params.defaultProjectId.trim().length > 0
        ? params.defaultProjectId.trim()
        : null;
    if (
      params.tokenBudgetPerRoot !== undefined &&
      (typeof params.tokenBudgetPerRoot !== "number" ||
        !Number.isFinite(params.tokenBudgetPerRoot) ||
        params.tokenBudgetPerRoot < 0)
    ) {
      throw new GuardrailError(
        "INVALID_TOKEN_BUDGET",
        `Invalid tokenBudgetPerRoot: ${String(params.tokenBudgetPerRoot)} (must be >= 0; 0 = unlimited)`,
      );
    }
    const tokenBudgetPerRoot =
      params.tokenBudgetPerRoot !== undefined ? Math.trunc(params.tokenBudgetPerRoot) : 10_000_000;
    const validatedSoftRolloverSteps =
      params.softRolloverSteps !== undefined && params.softRolloverSteps !== null
        ? validateSoftRolloverSteps(params.softRolloverSteps)
        : undefined;
    const now = Date.now();
    const validatedAdditionalReadDirs =
      params.additionalReadDirs !== undefined
        ? validateAdditionalReadDirs(params.additionalReadDirs)
        : undefined;
    const allowLifecycleTools =
      params.allowLifecycleTools === true ||
      Boolean(validatedToolGroups?.includes("lifecycle"));
    const baseConfigObj: Record<string, unknown> = {
      slug,
      skillPacks: params.skillPacks ?? [],
      permissionMode: resolvedPermissionMode,
      allowLifecycleTools,
      ...(validatedAcpPolicy ? { acpPermissionPolicy: validatedAcpPolicy } : {}),
      ...(validatedApprovalRules ? { approvalRules: validatedApprovalRules } : {}),
      ...(validatedMcpServers.length > 0 ? { mcpServers: validatedMcpServers } : {}),
      ...(validatedToolGroups && validatedToolGroups.length > 0 ? { toolGroups: validatedToolGroups } : {}),
      ...(validatedAdditionalReadDirs && validatedAdditionalReadDirs.length > 0
        ? { additionalReadDirs: validatedAdditionalReadDirs }
        : {}),
      ...(normalizedDescription ? { description: normalizedDescription } : {}),
      ...(normalizedDefaultProjectId ? { defaultProjectId: normalizedDefaultProjectId } : {}),
      ...(validatedSoftRolloverSteps !== undefined
        ? { softRolloverSteps: validatedSoftRolloverSteps }
        : {}),
    };
    const mergedConfigObj = mergeBotFailoverConfig(baseConfigObj, {
      ...(params.fallbackProviders !== undefined ? { fallbackProviders: params.fallbackProviders } : {}),
      ...(params.failoverPolicy !== undefined ? { failoverPolicy: params.failoverPolicy } : {}),
    });
    const configJson = JSON.stringify(mergedConfigObj);
    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO bots (
          id, name, default_node_id, default_provider, default_model, default_effort,
          permission_policy, max_delegation_depth, token_budget_per_root, home_dir,
          enabled_skills, config_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        params.name,
        params.defaultNodeId,
        params.defaultProvider,
        params.defaultModel,
        params.defaultEffort ?? "medium",
        resolvedPermissionPolicy,
        params.maxDelegationDepth ?? 3,
        tokenBudgetPerRoot,
        params.homeDir,
        JSON.stringify(params.enabledSkills ?? []),
        configJson,
        now,
      );
    return this.getBot(id)!;
  }

  public updateBot(
    idOrName: string,
    patch: {
      name?: string;
      slug?: string;
      description?: string | null;
      defaultProjectId?: string | null;
      defaultNodeId?: string;
      defaultProvider?: string;
      defaultModel?: string;
      defaultEffort?: EffortLevel;
      permissionPolicy?: PermissionLevel;
      permissionMode?: SessionPermissionMode;
      acpPermissionPolicy?: AcpPermissionPolicy | null;
      approvalRules?: ApprovalRulesConfigInput | null;
      maxDelegationDepth?: number;
      tokenBudgetPerRoot?: number;
      softRolloverSteps?: number | null;
      homeDir?: string;
      additionalReadDirs?: string[] | null;
      enabledSkills?: string[];
      skillPacks?: string[];
      mcpServers?: McpServerConfig[];
      toolGroups?: McpToolGroup[] | null;
      allowLifecycleTools?: boolean;
      fallbackProviders?: FallbackProviderTarget[] | null;
      failoverPolicy?: Partial<FailoverPolicy> | null;
    },
  ): BotRecord | null {
    const existing = this.getBotByNameOrId(idOrName);
    if (!existing) return null;

    let nextSlug = existing.slug;
    if (patch.slug !== undefined) {
      const candidate = patch.slug.trim();
      if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(candidate)) {
        throw new GuardrailError(
          "INVALID_BOT_SLUG",
          `Invalid bot slug "${patch.slug}": must match ^[a-z0-9][a-z0-9_-]{0,63}$`,
        );
      }
      nextSlug = candidate;
    }

    const nextNodeId = patch.defaultNodeId?.trim() || existing.defaultNodeId;
    if (nextNodeId !== existing.defaultNodeId && !this.deps.getNode(nextNodeId)) {
      throw new GuardrailError("NODE_NOT_FOUND", `Unknown node: ${nextNodeId}`);
    }

    const nextEffort = patch.defaultEffort ?? existing.defaultEffort;
    if (!EffortLevelSchema.safeParse(nextEffort).success) {
      throw new GuardrailError("INVALID_EFFORT", `Invalid effort level: ${String(nextEffort)}`);
    }

    let nextPerm: PermissionLevel = patch.permissionPolicy ?? existing.permissionPolicy;
    if (!["L0", "L1", "L2"].includes(nextPerm)) {
      throw new GuardrailError("INVALID_PERMISSION_POLICY", `Invalid permission policy: ${String(nextPerm)}`);
    }

    let nextAcpPolicy: AcpPermissionPolicy | undefined = existing.acpPermissionPolicy;
    if (patch.acpPermissionPolicy === null) {
      nextAcpPolicy = undefined;
    } else if (patch.acpPermissionPolicy !== undefined) {
      const parsed = AcpPermissionPolicySchema.safeParse(patch.acpPermissionPolicy);
      if (!parsed.success) {
        throw new GuardrailError(
          "INVALID_ACP_PERMISSION_POLICY",
          `Invalid acpPermissionPolicy: ${String(patch.acpPermissionPolicy)}`,
        );
      }
      nextAcpPolicy = parsed.data;
    }

    let nextPermissionMode: SessionPermissionMode = existing.permissionMode;
    if (patch.permissionMode !== undefined) {
      const parsedMode = SessionPermissionModeSchema.safeParse(patch.permissionMode);
      if (!parsedMode.success) {
        throw new GuardrailError(
          "INVALID_PERMISSION_MODE",
          `Invalid permissionMode: ${String(patch.permissionMode)}`,
        );
      }
      nextPermissionMode = parsedMode.data;
      // Keep legacy bots.permission_policy synced (`read_only -> 'L0'`, all others `-> 'L1'`)
      nextPerm = permissionModeToLegacyLevel(nextPermissionMode);
    } else if (patch.permissionPolicy !== undefined || patch.acpPermissionPolicy !== undefined) {
      nextPermissionMode = resolveLegacyPermissionMode({
        permissionPolicy: nextPerm,
        acpPermissionPolicy: nextAcpPolicy,
      });
    }

    let nextApprovalRules: ApprovalRulesConfig | undefined = existing.approvalRules;
    if (patch.approvalRules === null) {
      nextApprovalRules = undefined;
    } else if (patch.approvalRules !== undefined) {
      const parsedRules = ApprovalRulesConfigSchema.safeParse(patch.approvalRules);
      if (!parsedRules.success) {
        throw new GuardrailError(
          "INVALID_APPROVAL_RULES",
          parsedRules.error.issues.map((i) => `${i.path.join(".") || "approvalRules"}: ${i.message}`).join("; "),
        );
      }
      const checked = inspectApprovalRuleOverrides(parsedRules.data.ruleOverrides);
      if (checked.blockedHardL2Downgrades.length > 0) {
        throw new GuardrailError(
          "HARD_L2_DOWNGRADE_FORBIDDEN",
          `Cannot downgrade immutable Hard L2 rule(s): ${checked.blockedHardL2Downgrades.join(", ")}`,
        );
      }
      nextApprovalRules = {
        ...parsedRules.data,
        safeCleanRoots: [...new Set(parsedRules.data.safeCleanRoots.map((r) => r.trim()).filter(Boolean))],
        protectedBranchPatterns: [
          ...new Set(parsedRules.data.protectedBranchPatterns.map((p) => p.trim()).filter(Boolean)),
        ],
        ruleOverrides: checked.sanitized,
      };
    }

    let nextMcpServers = existing.mcpServers;
    if (patch.mcpServers !== undefined) {
      nextMcpServers = validateBotMcpServers(patch.mcpServers);
    }

    let nextToolGroups: McpToolGroup[] | undefined = existing.toolGroups;
    if (patch.toolGroups === null) {
      nextToolGroups = undefined;
    } else if (patch.toolGroups !== undefined) {
      if (!Array.isArray(patch.toolGroups)) {
        throw new GuardrailError("INVALID_TOOL_GROUPS", "toolGroups must be an array of MCP tool group names or null");
      }
      if (patch.toolGroups.length === 0) {
        nextToolGroups = undefined;
      } else {
        const unique = new Set<McpToolGroup>();
        for (const grp of patch.toolGroups) {
          const parsedGrp = McpToolGroupSchema.safeParse(grp);
          if (!parsedGrp.success) {
            throw new GuardrailError("INVALID_TOOL_GROUPS", `Invalid MCP tool group: ${String(grp)}`);
          }
          unique.add(parsedGrp.data);
        }
        nextToolGroups = [...unique].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      }
    }

    let nextDescription: string | undefined = existing.description;
    if (patch.description === null) {
      nextDescription = undefined;
    } else if (patch.description !== undefined) {
      const trimmed = patch.description.trim();
      nextDescription = trimmed.length > 0 ? trimmed : undefined;
    }

    let nextDefaultProjectId: string | null = existing.defaultProjectId ?? null;
    if (patch.defaultProjectId === null) {
      nextDefaultProjectId = null;
    } else if (patch.defaultProjectId !== undefined) {
      const trimmed = patch.defaultProjectId.trim();
      nextDefaultProjectId = trimmed.length > 0 ? trimmed : null;
    }

    let nextAdditionalReadDirs: string[] | undefined = existing.additionalReadDirs;
    if (patch.additionalReadDirs === null) {
      nextAdditionalReadDirs = undefined;
    } else if (patch.additionalReadDirs !== undefined) {
      const validated = validateAdditionalReadDirs(patch.additionalReadDirs);
      nextAdditionalReadDirs = validated.length > 0 ? validated : undefined;
    }

    const nextName = patch.name?.trim() || existing.name;
    const nextProvider = patch.defaultProvider?.trim() || existing.defaultProvider;
    const nextModel = patch.defaultModel?.trim() || existing.defaultModel;
    const nextHomeDir = patch.homeDir?.trim() || existing.homeDir;
    const nextMaxDepth =
      typeof patch.maxDelegationDepth === "number" && Number.isFinite(patch.maxDelegationDepth)
        ? Math.max(0, Math.min(10, Math.trunc(patch.maxDelegationDepth)))
        : existing.maxDelegationDepth;
    if (
      patch.tokenBudgetPerRoot !== undefined &&
      (typeof patch.tokenBudgetPerRoot !== "number" ||
        !Number.isFinite(patch.tokenBudgetPerRoot) ||
        patch.tokenBudgetPerRoot < 0)
    ) {
      throw new GuardrailError(
        "INVALID_TOKEN_BUDGET",
        `Invalid tokenBudgetPerRoot: ${String(patch.tokenBudgetPerRoot)} (must be >= 0; 0 = unlimited)`,
      );
    }
    const nextBudget =
      patch.tokenBudgetPerRoot !== undefined
        ? Math.trunc(patch.tokenBudgetPerRoot)
        : existing.tokenBudgetPerRoot;
    let nextSoftRolloverSteps: number | undefined = existing.softRolloverSteps;
    if (patch.softRolloverSteps === null) {
      nextSoftRolloverSteps = undefined;
    } else if (patch.softRolloverSteps !== undefined) {
      nextSoftRolloverSteps = validateSoftRolloverSteps(patch.softRolloverSteps);
    }
    const nextSkills = patch.enabledSkills ?? existing.enabledSkills;
    const nextSkillPacks = patch.skillPacks ?? existing.skillPacks;
    const now = Date.now();

    const nextAllowLifecycleTools =
      patch.allowLifecycleTools !== undefined
        ? Boolean(patch.allowLifecycleTools)
        : patch.toolGroups !== undefined
          ? Boolean(nextToolGroups?.includes("lifecycle"))
          : Boolean(existing.allowLifecycleTools || nextToolGroups?.includes("lifecycle"));
    const baseConfigObj: Record<string, unknown> = {
      slug: nextSlug,
      skillPacks: nextSkillPacks,
      permissionMode: nextPermissionMode,
      allowLifecycleTools: nextAllowLifecycleTools,
      ...(nextAcpPolicy ? { acpPermissionPolicy: nextAcpPolicy } : {}),
      ...(nextApprovalRules ? { approvalRules: nextApprovalRules } : {}),
      ...(nextMcpServers.length > 0 ? { mcpServers: nextMcpServers } : {}),
      ...(nextToolGroups && nextToolGroups.length > 0 ? { toolGroups: nextToolGroups } : {}),
      ...(nextAdditionalReadDirs && nextAdditionalReadDirs.length > 0
        ? { additionalReadDirs: nextAdditionalReadDirs }
        : {}),
      ...(nextDescription ? { description: nextDescription } : {}),
      ...(nextDefaultProjectId ? { defaultProjectId: nextDefaultProjectId } : {}),
      ...(nextSoftRolloverSteps !== undefined ? { softRolloverSteps: nextSoftRolloverSteps } : {}),
      ...(existing.fallbackProviders && existing.fallbackProviders.length > 0
        ? { fallbackProviders: existing.fallbackProviders }
        : {}),
      ...(existing.failoverPolicy ? { failoverPolicy: existing.failoverPolicy } : {}),
    };
    const mergedConfigObj = mergeBotFailoverConfig(baseConfigObj, {
      ...(patch.fallbackProviders !== undefined ? { fallbackProviders: patch.fallbackProviders } : {}),
      ...(patch.failoverPolicy !== undefined ? { failoverPolicy: patch.failoverPolicy } : {}),
    });
    const configJson = JSON.stringify(mergedConfigObj);

    this.ctx.coreDb.db
      .prepare(
        `UPDATE bots SET
           name = ?,
           default_node_id = ?,
           default_provider = ?,
           default_model = ?,
           default_effort = ?,
           permission_policy = ?,
           max_delegation_depth = ?,
           token_budget_per_root = ?,
           home_dir = ?,
           enabled_skills = ?,
           config_json = ?,
           updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextName,
        nextNodeId,
        nextProvider,
        nextModel,
        nextEffort,
        nextPerm,
        nextMaxDepth,
        nextBudget,
        nextHomeDir,
        JSON.stringify(nextSkills),
        configJson,
        now,
        existing.id,
      );

    return this.getBot(existing.id);
  }

  public deleteBot(
    idOrName: string,
  ): { deleted: boolean; botId?: string; deletedSessionIds: string[]; affectedBatchParents: AffectedBatchParent[] } {
    const existing = this.getBotByNameOrId(idOrName);
    if (!existing) return { deleted: false, deletedSessionIds: [], affectedBatchParents: [] };

    const deletedSessionIds: string[] = [];
    const rawAffectedParents: AffectedBatchParent[] = [];
    this.ctx.coreDb.transaction(() => {
      const botSessionRows = this.ctx.coreDb.db
        .prepare("SELECT id FROM sessions WHERE bot_id = ?")
        .all(existing.id) as Array<{ id: string }>;
      const toDelete = this.deps.collectDescendantSessionIds(botSessionRows.map((r) => r.id));
      const deletedSet = new Set(toDelete);
      const botNameBySessionId = new Map<string, string>();
      for (const sid of toDelete) {
        const s = this.deps.getSession(sid);
        const b = s ? this.getBot(s.botId) : null;
        botNameBySessionId.set(sid, b?.name ?? s?.botId ?? existing.name);
      }
      this.deps.deleteSessionIdsInTx(toDelete);
      deletedSessionIds.push(...toDelete);
      for (const sid of toDelete) {
        rawAffectedParents.push(
          ...this.deps.advanceOpenBatchesForDisruptedChildInTx(sid, "deleted (bot removed)", {
            excludeParentIds: deletedSet,
            botNameHint: botNameBySessionId.get(sid),
          }),
        );
      }

      const now = Date.now();
      this.ctx.coreDb.db
        .prepare("UPDATE projects SET default_bot_id = NULL, updated_at = ? WHERE default_bot_id = ?")
        .run(now, existing.id);
      this.ctx.coreDb.db
        .prepare("UPDATE workstreams SET coordinator_bot_id = NULL, updated_at = ? WHERE coordinator_bot_id = ?")
        .run(now, existing.id);
      this.ctx.coreDb.db
        .prepare("UPDATE cron_jobs SET bot_id = NULL, enabled = 0 WHERE bot_id = ?")
        .run(existing.id);
      this.ctx.coreDb.db
        .prepare("UPDATE browser_takeovers SET bot_id = NULL WHERE bot_id = ?")
        .run(existing.id);
      this.ctx.coreDb.db
        .prepare("DELETE FROM decision_requests WHERE bot_id = ?")
        .run(existing.id);
      this.ctx.coreDb.db
        .prepare("DELETE FROM approval_grants WHERE bot_id = ? OR (scope_kind = 'bot' AND scope_id = ?)")
        .run(existing.id, existing.id);
      this.ctx.coreDb.db.prepare("DELETE FROM bots WHERE id = ?").run(existing.id);
    });

    return {
      deleted: true,
      botId: existing.id,
      deletedSessionIds,
      affectedBatchParents: this.deps.mergeAffectedBatchParents(rawAffectedParents),
    };
  }

  public getBot(botId: string): BotRecord | null {
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT id, name, default_node_id, default_provider, default_model, default_effort,
                permission_policy, max_delegation_depth, token_budget_per_root, home_dir,
                enabled_skills, config_json, updated_at
         FROM bots WHERE id = ?`,
      )
      .get(botId) as
      | {
          id: string;
          name: string;
          default_node_id: string;
          default_provider: string;
          default_model: string;
          default_effort: EffortLevel;
          permission_policy: PermissionLevel;
          max_delegation_depth: number;
          token_budget_per_root: number;
          home_dir: string;
          enabled_skills: string;
          config_json: string;
          updated_at: number;
        }
      | undefined;
    if (!row) return null;
    let parsedCfg: {
      slug?: string;
      skillPacks?: string[];
      permissionMode?: SessionPermissionMode;
      acpPermissionPolicy?: AcpPermissionPolicy;
      approvalRules?: ApprovalRulesConfig;
      mcpServers?: McpServerConfig[];
      toolGroups?: McpToolGroup[];
      allowLifecycleTools?: boolean;
      additionalReadDirs?: string[];
      description?: string;
      defaultProjectId?: string | null;
    } = {};
    try {
      parsedCfg = JSON.parse(row.config_json || "{}") as typeof parsedCfg;
    } catch {
      parsedCfg = {};
    }
    const fallbackSlug = row.name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48);
    const acpPolicyParsed = parsedCfg.acpPermissionPolicy
      ? AcpPermissionPolicySchema.safeParse(parsedCfg.acpPermissionPolicy)
      : null;
    const resolvedPermissionMode = resolveLegacyPermissionMode({
      permissionMode: parsedCfg.permissionMode,
      permissionPolicy: row.permission_policy,
      acpPermissionPolicy: acpPolicyParsed?.success ? acpPolicyParsed.data : undefined,
    });
    let approvalRules: ApprovalRulesConfig | undefined;
    if (parsedCfg.approvalRules && typeof parsedCfg.approvalRules === "object") {
      const parsedRules = ApprovalRulesConfigSchema.safeParse(parsedCfg.approvalRules);
      if (parsedRules.success) {
        const checked = inspectApprovalRuleOverrides(parsedRules.data.ruleOverrides);
        approvalRules = {
          ...parsedRules.data,
          ruleOverrides: checked.sanitized,
        };
      }
    }
    const mcpServers: McpServerConfig[] = [];
    if (Array.isArray(parsedCfg.mcpServers)) {
      for (const srv of parsedCfg.mcpServers) {
        const parsed = McpServerConfigSchema.safeParse(srv);
        if (parsed.success) mcpServers.push(parsed.data);
      }
    }
    let toolGroups: McpToolGroup[] | undefined;
    if (Array.isArray(parsedCfg.toolGroups) && parsedCfg.toolGroups.length > 0) {
      const validGroups = new Set<McpToolGroup>();
      for (const grp of parsedCfg.toolGroups) {
        const parsed = McpToolGroupSchema.safeParse(grp);
        if (parsed.success) validGroups.add(parsed.data);
      }
      if (validGroups.size > 0) {
        toolGroups = [...validGroups].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      }
    }
    const additionalReadDirs = Array.isArray(parsedCfg.additionalReadDirs)
      ? [
          ...new Set(
            parsedCfg.additionalReadDirs
              .filter((d): d is string => typeof d === "string" && d.trim().length > 0)
              .map((d) => d.trim()),
          ),
        ]
      : undefined;
    const description =
      typeof parsedCfg.description === "string" && parsedCfg.description.trim().length > 0
        ? parsedCfg.description.trim()
        : undefined;
    const defaultProjectId =
      typeof parsedCfg.defaultProjectId === "string" && parsedCfg.defaultProjectId.trim().length > 0
        ? parsedCfg.defaultProjectId.trim()
        : null;
    const allowLifecycleTools =
      parsedCfg.allowLifecycleTools === true || Boolean(toolGroups?.includes("lifecycle"));
    const softRolloverSteps = parseBotSoftRolloverSteps(parsedCfg);
    const failoverCfg = parseBotFailoverConfig(parsedCfg);
    return {
      id: row.id,
      name: row.name,
      slug:
        parsedCfg.slug ||
        (fallbackSlug.length >= 2
          ? fallbackSlug
          : `bot_${createHash("sha256").update(row.name, "utf-8").digest("hex").slice(0, 8)}`),
      ...(description ? { description } : {}),
      defaultProjectId,
      defaultNodeId: row.default_node_id,
      defaultProvider: row.default_provider,
      defaultModel: row.default_model,
      defaultEffort: row.default_effort,
      permissionPolicy: row.permission_policy,
      permissionMode: resolvedPermissionMode,
      ...(acpPolicyParsed?.success ? { acpPermissionPolicy: acpPolicyParsed.data } : {}),
      ...(approvalRules ? { approvalRules } : {}),
      maxDelegationDepth: row.max_delegation_depth,
      tokenBudgetPerRoot: row.token_budget_per_root,
      ...(softRolloverSteps !== null ? { softRolloverSteps } : {}),
      homeDir: row.home_dir,
      ...(additionalReadDirs && additionalReadDirs.length > 0 ? { additionalReadDirs } : {}),
      enabledSkills: JSON.parse(row.enabled_skills) as string[],
      skillPacks: Array.isArray(parsedCfg.skillPacks) ? parsedCfg.skillPacks : [],
      mcpServers,
      ...(toolGroups ? { toolGroups } : {}),
      allowLifecycleTools,
      ...(failoverCfg.fallbackProviders.length > 0
        ? { fallbackProviders: failoverCfg.fallbackProviders }
        : {}),
      ...(failoverCfg.failoverPolicy ? { failoverPolicy: failoverCfg.failoverPolicy } : {}),
      updatedAt: row.updated_at,
    };
  }

  public getBotByNameOrId(idOrName: string): BotRecord | null {
    const byId = this.getBot(idOrName);
    if (byId) return byId;
    const byName = this.ctx.coreDb.db
      .prepare("SELECT id FROM bots WHERE name = ?")
      .get(idOrName) as { id: string } | undefined;
    if (byName) return this.getBot(byName.id);
    const all = this.listBots();
    return all.find((b) => b.slug === idOrName) ?? null;
  }

  public listBots(): BotRecord[] {
    const rows = this.ctx.coreDb.db.prepare("SELECT id FROM bots ORDER BY name").all() as Array<{ id: string }>;
    return rows.map((r) => this.getBot(r.id)!);
  }

  /**
   * Computes the deterministic, ASCII-sorted MCP tool group list for a Bot:
   * all 10 standard groups are always enabled by default; `lifecycle` is opt-in only
   * via `bot.allowLifecycleTools === true` (or backward-compat `bot.toolGroups?.includes("lifecycle")`).
   */
  public computeEffectiveToolGroups(bot: BotRecord): McpToolGroup[] {
    const groups = new Set<McpToolGroup>(DEFAULT_MCP_TOOL_GROUPS);
    if (bot.allowLifecycleTools === true || bot.toolGroups?.includes("lifecycle")) {
      groups.add("lifecycle");
    }
    return [...groups].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  public createProject(raw: ProjectCreateInput): ProjectRecord {
    const parsed = ProjectCreateInputSchema.parse(raw);
    const node = this.deps.getNode(parsed.nodeId);
    if (!node) {
      throw new GuardrailError("NODE_NOT_FOUND", `Unknown node: ${parsed.nodeId}`);
    }
    if (parsed.defaultBotId) {
      const bot = this.getBot(parsed.defaultBotId);
      if (!bot) {
        throw new GuardrailError("BOT_NOT_FOUND", `Unknown default bot: ${parsed.defaultBotId}`);
      }
    }
    const id = `proj_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const now = Date.now();
    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO projects (id, name, node_id, repo_path, default_branch, default_bot_id, worktree_pool_root, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        parsed.name,
        parsed.nodeId,
        parsed.repoPath,
        parsed.defaultBranch,
        parsed.defaultBotId ?? null,
        parsed.worktreePoolRoot ?? null,
        now,
        now,
      );
    return this.getProject(id)!;
  }

  public getProject(id: string): ProjectRecord | null {
    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM projects WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapProjectRow(row);
  }

  public listProjects(): ProjectRecord[] {
    const rows = this.ctx.coreDb.db
      .prepare("SELECT * FROM projects ORDER BY updated_at DESC, name ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapProjectRow(r));
  }

  public updateProject(id: string, raw: ProjectUpdateInput): ProjectRecord | null {
    const existing = this.getProject(id);
    if (!existing) return null;
    const patch = ProjectUpdateInputSchema.parse(raw);
    if (patch.defaultBotId) {
      const bot = this.getBot(patch.defaultBotId);
      if (!bot) {
        throw new GuardrailError("BOT_NOT_FOUND", `Unknown default bot: ${patch.defaultBotId}`);
      }
    }
    const now = Date.now();
    this.ctx.coreDb.db
      .prepare(
        `UPDATE projects SET
           name = ?,
           default_branch = ?,
           default_bot_id = ?,
           worktree_pool_root = ?,
           updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.name ?? existing.name,
        patch.defaultBranch ?? existing.defaultBranch,
        patch.defaultBotId !== undefined ? patch.defaultBotId : existing.defaultBotId ?? null,
        patch.worktreePoolRoot !== undefined
          ? patch.worktreePoolRoot
          : existing.worktreePoolRoot ?? null,
        now,
        id,
      );
    return this.getProject(id);
  }

  public deleteProject(id: string): boolean {
    const info = this.ctx.coreDb.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
    return Number(info.changes) > 0;
  }

  private mapProjectRow(row: Record<string, unknown>): ProjectRecord {
    return {
      id: String(row.id),
      name: String(row.name),
      nodeId: String(row.node_id),
      repoPath: String(row.repo_path),
      defaultBranch: String(row.default_branch ?? "main"),
      defaultBotId: (row.default_bot_id as string | null) ?? null,
      worktreePoolRoot: (row.worktree_pool_root as string | null) ?? null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }
}
