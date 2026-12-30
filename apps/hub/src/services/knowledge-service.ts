import { buildSkillDraftCard } from "@nous/channel-sdk";
import type { BotRecord } from "@nous/core-engine";
import { toProjectSlug, type BotKnowledgeTarget } from "@nous/knowledge";
import {
  DraftApprovalScopeSchema,
  type DraftApprovalScope,
  type SkillDraft,
} from "@nous/protocol";
import type {
  EnrichedSkillDraft,
  HubContext,
  KnowledgeServiceFacade,
} from "../context.js";
import { extractBindingChannelMeta } from "../utils/http-helpers.js";

export class KnowledgeService implements KnowledgeServiceFacade {
  constructor(private readonly ctx: HubContext) {}

  public botKnowledgeTarget(
    bot: BotRecord | null | undefined,
    opts?: { projectId?: string | null },
  ): BotKnowledgeTarget | undefined {
    if (!bot) return undefined;
    const effectiveProjectId = opts?.projectId ?? bot.defaultProjectId ?? null;
    const project = effectiveProjectId
      ? this.ctx.orchestrator.getProject(effectiveProjectId)
      : null;
    return {
      botId: bot.id,
      slug: bot.slug,
      name: bot.name,
      homeDir: bot.homeDir,
      enabledSkills: bot.enabledSkills,
      skillPacks: bot.skillPacks,
      ...(project
        ? {
            projectId: project.id,
            projectSlug: toProjectSlug(project.name),
            projectName: project.name,
          }
        : effectiveProjectId
          ? {
              projectId: effectiveProjectId,
              projectSlug: toProjectSlug(effectiveProjectId),
            }
          : {}),
    };
  }

  public resolveSessionBotTarget(sessionId: string): BotKnowledgeTarget | undefined {
    const sess = this.ctx.orchestrator.getSession(sessionId);
    if (!sess) return undefined;
    const bot = this.ctx.orchestrator.getBot(sess.botId);
    return this.botKnowledgeTarget(bot, {
      projectId: sess.projectId ?? bot?.defaultProjectId ?? null,
    });
  }

  /**
   * Mirrors `KnowledgeRegistry.listSkillIndex` per-Bot allowlist rules:
   * - Bot-private skills under `bots/<slug>/skills/` are ALWAYS allowed for their owning Bot
   * - Global & external skills follow `enabledSkills` + `skillPacks` (or wildcard when both are empty or `"*"` is included)
   */
  public isSkillAllowedForBotTarget(skillName: string, target?: BotKnowledgeTarget): boolean {
    if (!target) return true;
    if (this.ctx.knowledge.hasBotPrivateSkill(skillName, target)) {
      return true;
    }
    const enabled = target.enabledSkills ?? [];
    const packs = target.skillPacks ?? [];
    if ((enabled.length === 0 && packs.length === 0) || enabled.includes("*")) {
      return true;
    }
    if (enabled.includes(skillName)) {
      return true;
    }
    for (const pack of packs) {
      if (this.ctx.knowledge.readSkillPack(pack).includes(skillName)) {
        return true;
      }
    }
    return false;
  }

  public enrichDraftWithSourceBot(draft: SkillDraft): EnrichedSkillDraft {
    const sess = draft.sourceSession
      ? this.ctx.orchestrator.getSession(draft.sourceSession)
      : null;
    const bot = sess ? this.ctx.orchestrator.getBot(sess.botId) : null;
    return {
      ...draft,
      sourceBotId: bot?.id ?? null,
      sourceBotName: bot?.name ?? null,
      sourceBotSlug: bot?.slug ?? null,
    };
  }

  public async reviewAndApplySkillDraft(params: {
    draftId: string;
    approve: boolean;
    scope?: DraftApprovalScope;
    removeInvariantIds?: string[];
  }): Promise<{
    status: string;
    draft?: EnrichedSkillDraft;
    commitOid?: string;
    relativePath?: string;
    appliedScope?: DraftApprovalScope;
    targetBotSlug?: string | null;
    createdBot?: BotRecord;
    error?: string;
  }> {
    const draft = this.ctx.orchestrator.getSkillDraft(params.draftId);
    if (!draft) {
      return { status: "not_found", error: `Unknown skill draft: ${params.draftId}` };
    }
    if (!params.approve) {
      const updated = this.ctx.orchestrator.updateSkillDraftStatus(draft.id, "rejected") ?? draft;
      return { status: "rejected", draft: this.enrichDraftWithSourceBot(updated) };
    }

    try {
      const requestedScope =
        params.scope !== undefined ? DraftApprovalScopeSchema.parse(params.scope) : undefined;

      let appliedScope: DraftApprovalScope | undefined;
      let targetBotSlug: string | null = null;

      if (draft.kind === "skill" || draft.kind === "invariant") {
        const effectiveScope: DraftApprovalScope = requestedScope ?? "bot";
        if (effectiveScope === "bot") {
          const sourceSess = draft.sourceSession
            ? this.ctx.orchestrator.getSession(draft.sourceSession)
            : null;
          const sourceBot = sourceSess ? this.ctx.orchestrator.getBot(sourceSess.botId) : null;
          if (sourceBot?.slug) {
            targetBotSlug = sourceBot.slug;
            appliedScope = "bot";
          } else {
            // Source session or bot was deleted; safely fall back to global scope
            targetBotSlug = null;
            appliedScope = "global";
          }
        } else {
          targetBotSlug = null;
          appliedScope = "global";
        }
      }

      const applied = await this.ctx.knowledge.applyApprovedDraft(draft, {
        removeInvariantIds: params.removeInvariantIds,
        ...(targetBotSlug ? { targetBotSlug } : {}),
      });

      // When approving a global skill draft from a source Bot that has an active non-wildcard
      // allowlist (`enabledSkills` / `skillPacks` without `"*"`), auto-sync `enabledSkills` so
      // the newly approved skill is immediately usable by that Bot.
      if (draft.kind === "skill" && appliedScope === "global") {
        const sourceSess = draft.sourceSession
          ? this.ctx.orchestrator.getSession(draft.sourceSession)
          : null;
        const sourceBot = sourceSess ? this.ctx.orchestrator.getBot(sourceSess.botId) : null;
        if (sourceBot) {
          const enabled = sourceBot.enabledSkills ?? [];
          const packs = sourceBot.skillPacks ?? [];
          const hasRestrictedAllowlist =
            (enabled.length > 0 || packs.length > 0) && !enabled.includes("*");
          const slugMatch = /^global\/skills\/([^/]+)\/SKILL\.md$/.exec(applied.relativePath);
          const approvedSkillSlug = slugMatch?.[1];
          if (hasRestrictedAllowlist && approvedSkillSlug && !enabled.includes(approvedSkillSlug)) {
            this.ctx.orchestrator.updateBot(sourceBot.id, {
              enabledSkills: [...enabled, approvedSkillSlug],
            });
          }
        }
      }

      let createdBot: BotRecord | undefined;
      if (draft.kind === "bot_blueprint" && applied.botBlueprint) {
        const bp = applied.botBlueprint;
        targetBotSlug = bp.slug;
        appliedScope = "bot";
        const existingBot =
          this.ctx.orchestrator.getBotByNameOrId(bp.name) ??
          this.ctx.orchestrator.getBotByNameOrId(bp.slug);
        if (existingBot) {
          createdBot = existingBot;
        } else {
          const allNodes = this.ctx.orchestrator.listNodes();
          const defaultNode =
            (bp.defaultNodeId ? this.ctx.orchestrator.getNode(bp.defaultNodeId) : null) ??
            allNodes.find((n) => n.status === "online") ??
            allNodes[0];
          if (defaultNode) {
            createdBot = this.ctx.orchestrator.createBot({
              name: bp.name,
              slug: bp.slug,
              defaultNodeId: defaultNode.id,
              defaultProvider:
                bp.defaultProvider ?? defaultNode.capabilities.acpProviders[0] ?? "codex-acp",
              defaultModel: bp.defaultModel ?? "default",
              defaultEffort: bp.defaultEffort ?? "medium",
              permissionPolicy: bp.permissionPolicy ?? "L1",
              maxDelegationDepth: bp.maxDelegationDepth,
              tokenBudgetPerRoot: bp.tokenBudgetPerRoot,
              homeDir: this.ctx.knowledge.getBotKnowledgeDir(bp.slug),
              enabledSkills: bp.enabledSkills ?? [],
              skillPacks: bp.skillPacks ?? [],
            });
          }
        }
      }

      const updated = this.ctx.orchestrator.updateSkillDraftStatus(draft.id, "applied") ?? draft;
      try {
        this.ctx.services.globalSearchCache?.invalidateAll();
      } catch {
        // Best-effort cache invalidation after draft apply
      }
      try {
        this.ctx.services.knowledgeIndex?.syncNow();
      } catch {
        // Best-effort index sync after draft apply
      }
      return {
        status: "applied",
        draft: this.enrichDraftWithSourceBot(updated),
        commitOid: applied.commitOid,
        relativePath: applied.relativePath,
        ...(appliedScope ? { appliedScope } : {}),
        targetBotSlug,
        ...(createdBot ? { createdBot } : {}),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { status: "validation_failed", draft: this.enrichDraftWithSourceBot(draft), error: msg };
    }
  }

  public pushDraftCardToBoundChannels(sessionId: string, draft: SkillDraft): void {
    const sess = this.ctx.orchestrator.getSession(sessionId);
    const generation = sess?.generation ?? 1;
    const bindings = this.ctx.orchestrator.listChannelBindingsBySession(sessionId);
    for (const b of bindings) {
      if (!this.ctx.channels.getAdapter(b.channelId)) continue;
      const convKey = String(b.meta.conversationKey ?? b.externalKey.split("::")[0] ?? b.externalKey);
      const threadKey = typeof b.meta.threadKey === "string" ? b.meta.threadKey : undefined;
      const channelMeta = extractBindingChannelMeta(b.meta);
      const card = buildSkillDraftCard(convKey, draft, threadKey);
      this.ctx.orchestrator.enqueueChannelOutbound(sessionId, b.channelId, generation, {
        ...card,
        ...(channelMeta ? { channelMeta } : {}),
      });
    }
  }
}
