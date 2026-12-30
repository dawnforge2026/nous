import {
  buildMemoryCardStatKey,
  GuardrailError,
  type BotRecord,
  type MemoryCardStatRecord,
} from "@nous/core-engine";
import {
  assertNoSecrets,
  assertSafeMemoryScopeSlug,
  buildMemoryPromoteDraftContent,
  findSimilarMemoryCards,
  KnowledgeGuardError,
  toBotSlug,
  toProjectSlug,
  type SelectedMemoryCardMatch,
  type SimilarMemoryCardWarning,
} from "@nous/knowledge";
import type {
  KnowledgeMemoryDiagnostics,
  MemoryCardCategory,
  MemoryCardDetail,
  MemoryCardPromoteInput,
  MemoryCardRecord,
  MemoryCardScope,
  MemoryCardUpsertInput,
  MemoryListResponse,
  MemoryQuotasSnapshot,
  ProjectRecord,
} from "@nous/protocol";
import type { EnrichedSkillDraft, HubContext, MemoryServiceFacade } from "../context.js";

export interface ResolvedProjectMemoryScope {
  projectId: string | null;
  slug: string;
  label: string;
}

export interface ResolvedBotMemoryScope {
  botId: string | null;
  slug: string;
  label: string;
}

export interface ResolvedPackMemoryScope {
  packId: string;
  slug: string;
  label: string;
}

export class MemoryService implements MemoryServiceFacade {
  constructor(private readonly ctx: HubContext) {}

  public resolveProjectScope(
    projectRef: string,
    opts: { requireKnownProject?: boolean } = {},
  ): ResolvedProjectMemoryScope {
    const trimmed = projectRef.trim();
    if (!trimmed) {
      throw new KnowledgeGuardError(
        "INVALID_MEMORY_SCOPE",
        "projectId is required for project-scoped memory.",
      );
    }

    const direct = this.ctx.orchestrator.getProject(trimmed);
    if (direct) {
      return {
        projectId: direct.id,
        slug: toProjectSlug(direct.name),
        label: direct.name,
      };
    }

    const projects = this.ctx.orchestrator.listProjects();
    const matched = projects.find(
      (p) => p.name === trimmed || toProjectSlug(p.name) === trimmed.toLowerCase(),
    );
    if (matched) {
      return {
        projectId: matched.id,
        slug: toProjectSlug(matched.name),
        label: matched.name,
      };
    }

    if (opts.requireKnownProject) {
      throw new GuardrailError("PROJECT_NOT_FOUND", `Unknown project: ${projectRef}`);
    }

    const safeSlug = assertSafeMemoryScopeSlug(trimmed, "project");
    return {
      projectId: null,
      slug: safeSlug,
      label: safeSlug,
    };
  }

  public resolveBotScope(
    botRef: string,
    opts: { requireKnownBot?: boolean } = {},
  ): ResolvedBotMemoryScope {
    const trimmed = botRef.trim();
    if (!trimmed) {
      throw new KnowledgeGuardError(
        "INVALID_MEMORY_SCOPE",
        "botId is required for bot-scoped memory.",
      );
    }

    const bot = this.ctx.orchestrator.getBotByNameOrId(trimmed);
    if (bot) {
      return {
        botId: bot.id,
        slug: bot.slug,
        label: bot.name,
      };
    }

    if (opts.requireKnownBot) {
      throw new GuardrailError("BOT_NOT_FOUND", `Unknown bot: ${botRef}`);
    }

    const safeSlug = assertSafeMemoryScopeSlug(trimmed, "bot");
    return {
      botId: null,
      slug: safeSlug,
      label: safeSlug,
    };
  }

  public resolvePackScope(packRef: string): ResolvedPackMemoryScope {
    const trimmed = packRef.trim();
    if (!trimmed) {
      throw new KnowledgeGuardError(
        "INVALID_MEMORY_SCOPE",
        "packId is required for pack-scoped memory.",
      );
    }
    const slug = assertSafeMemoryScopeSlug(toBotSlug(trimmed), "pack");
    return {
      packId: slug,
      slug,
      label: trimmed,
    };
  }

  private buildRegistryLookups(): {
    projectsBySlug: Map<string, ProjectRecord>;
    botsBySlug: Map<string, BotRecord>;
    statsByKey: Map<string, MemoryCardStatRecord>;
  } {
    const projectsBySlug = new Map<string, ProjectRecord>();
    for (const p of this.ctx.orchestrator.listProjects()) {
      const slug = toProjectSlug(p.name);
      if (!projectsBySlug.has(slug)) {
        projectsBySlug.set(slug, p);
      }
    }

    const botsBySlug = new Map<string, BotRecord>();
    for (const b of this.ctx.orchestrator.listBots()) {
      botsBySlug.set(b.slug, b);
    }

    const statsByKey = new Map<string, MemoryCardStatRecord>();
    for (const st of this.ctx.orchestrator.listMemoryCardStats()) {
      statsByKey.set(st.cardKey, st);
    }

    return { projectsBySlug, botsBySlug, statsByKey };
  }

  private enrichCard(
    rawCard: MemoryCardDetail,
    lookups: ReturnType<MemoryService["buildRegistryLookups"]>,
  ): MemoryCardDetail {
    const onDiskSlug = rawCard.scopeId;
    const statKey = buildMemoryCardStatKey(rawCard.scope, onDiskSlug, rawCard.category, rawCard.key);
    const stat = lookups.statsByKey.get(statKey);

    let scopeId: string | null = null;
    let scopeLabel = "global";
    if (rawCard.scope === "project" && onDiskSlug) {
      const proj = lookups.projectsBySlug.get(onDiskSlug);
      scopeId = proj ? proj.id : onDiskSlug;
      scopeLabel = proj ? proj.name : onDiskSlug;
    } else if (rawCard.scope === "pack" && onDiskSlug) {
      scopeId = onDiskSlug;
      scopeLabel = onDiskSlug;
    } else if (rawCard.scope === "bot" && onDiskSlug) {
      const bot = lookups.botsBySlug.get(onDiskSlug);
      scopeId = bot ? bot.slug : onDiskSlug;
      scopeLabel = bot ? bot.name : onDiskSlug;
    }

    return {
      ...rawCard,
      scopeId,
      scopeLabel,
      isStale: rawCard.isStale || Boolean(stat?.staleFlaggedAt),
      hitCount: stat?.hitCount ?? 0,
      lastHitAt: stat?.lastHitAt ?? null,
    };
  }

  private buildQuotasSnapshot(
    lookups: ReturnType<MemoryService["buildRegistryLookups"]>,
  ): MemoryQuotasSnapshot {
    const rawQuotas = this.ctx.knowledge.memory.getQuotas();
    const quotasCfg = this.ctx.knowledge.memory.quotas;

    const projects: MemoryQuotasSnapshot["projects"] = {};
    const seenProjectSlugs = new Set<string>();
    for (const [slug, proj] of lookups.projectsBySlug.entries()) {
      seenProjectSlugs.add(slug);
      const diskUsage = rawQuotas.projects[slug];
      projects[proj.id] = {
        label: proj.name,
        used: diskUsage?.used ?? 0,
        limit: diskUsage?.limit ?? quotasCfg.project,
        pitfallUsed: diskUsage?.pitfallUsed ?? 0,
        pitfallLimit: diskUsage?.pitfallLimit ?? quotasCfg.pitfallPerScope,
      };
    }
    for (const [slug, usage] of Object.entries(rawQuotas.projects)) {
      if (seenProjectSlugs.has(slug)) continue;
      projects[slug] = usage;
    }

    const bots: MemoryQuotasSnapshot["bots"] = {};
    const seenBotSlugs = new Set<string>();
    for (const [slug, bot] of lookups.botsBySlug.entries()) {
      seenBotSlugs.add(slug);
      const diskUsage = rawQuotas.bots[slug];
      bots[bot.slug] = {
        label: bot.name,
        used: diskUsage?.used ?? 0,
        limit: diskUsage?.limit ?? quotasCfg.bot,
        pitfallUsed: diskUsage?.pitfallUsed ?? 0,
        pitfallLimit: diskUsage?.pitfallLimit ?? quotasCfg.pitfallPerScope,
      };
    }
    for (const [slug, usage] of Object.entries(rawQuotas.bots)) {
      if (seenBotSlugs.has(slug)) continue;
      bots[slug] = usage;
    }

    return {
      global: rawQuotas.global,
      projects,
      packs: rawQuotas.packs,
      bots,
    };
  }

  public listCards(opts: {
    scope?: "all" | MemoryCardScope;
    projectId?: string;
    packId?: string;
    packSlugs?: readonly string[];
    botId?: string;
    category?: MemoryCardCategory;
    includeExpired?: boolean;
  } = {}): MemoryListResponse {
    const scope = opts.scope ?? "all";
    const resolvedProject = opts.projectId?.trim()
      ? this.resolveProjectScope(opts.projectId, { requireKnownProject: false })
      : null;
    const resolvedPack = opts.packId?.trim() ? this.resolvePackScope(opts.packId) : null;
    const resolvedBot = opts.botId?.trim()
      ? this.resolveBotScope(opts.botId, { requireKnownBot: false })
      : null;

    const rawCards = this.ctx.knowledge.memory.listCards({
      scope,
      ...(resolvedProject ? { projectSlug: resolvedProject.slug } : {}),
      ...(resolvedPack ? { packSlug: resolvedPack.slug } : {}),
      ...(!resolvedPack && opts.packSlugs !== undefined
        ? {
            packSlugs: opts.packSlugs
              .map((p) => p.trim())
              .filter(Boolean)
              .map((p) => toBotSlug(p)),
          }
        : {}),
      ...(resolvedBot ? { botSlug: resolvedBot.slug } : {}),
      ...(opts.category ? { category: opts.category } : {}),
      includeExpired: opts.includeExpired ?? false,
    });

    const lookups = this.buildRegistryLookups();
    const cards: MemoryCardRecord[] = rawCards.map((c) => {
      const enriched = this.enrichCard(c, lookups);
      const { content: _content, ...record } = enriched;
      return record;
    });

    return {
      cards,
      quotas: this.buildQuotasSnapshot(lookups),
    };
  }

  public readCard(opts: {
    scope: MemoryCardScope;
    category: MemoryCardCategory;
    key: string;
    projectId?: string;
    packId?: string;
    botId?: string;
    recordHit?: boolean;
  }): MemoryCardDetail | null {
    const scopeSlug = this.resolveScopeSlugForLocation(opts, { requireKnown: false });
    const raw = this.ctx.knowledge.memory.readCard({
      scope: opts.scope,
      scopeSlug,
      category: opts.category,
      key: opts.key,
    });
    if (!raw) return null;

    if (opts.recordHit !== false) {
      this.ctx.orchestrator.recordMemoryCardHit({
        scope: opts.scope,
        scopeId: scopeSlug,
        category: opts.category,
        key: opts.key,
      });
    }

    const lookups = this.buildRegistryLookups();
    return this.enrichCard(raw, lookups);
  }

  public async upsertCard(
    input: MemoryCardUpsertInput,
  ): Promise<{
    card: MemoryCardDetail;
    commitOid: string;
    similarCards?: SimilarMemoryCardWarning[];
  }> {
    const scopeSlug = this.resolveScopeSlugForLocation(input, { requireKnown: true });

    // Compute duplicate/contradiction similarity hints against peer cards in the same scope & category
    const peerCards = this.ctx.knowledge.memory.listCards({
      scope: input.scope,
      ...(input.scope === "project" ? { projectSlug: scopeSlug } : {}),
      ...(input.scope === "pack" ? { packSlug: scopeSlug } : {}),
      ...(input.scope === "bot" ? { botSlug: scopeSlug } : {}),
      category: input.category,
      includeExpired: false,
    });
    const similarCards = findSimilarMemoryCards(
      { key: input.key, summary: input.summary, content: input.content },
      peerCards,
    );

    const result = await this.ctx.knowledge.memory.upsertCard({
      scope: input.scope,
      scopeSlug,
      category: input.category,
      key: input.key,
      summary: input.summary,
      content: input.content,
      ttlDays: input.ttlDays ?? null,
      verifiedAt: input.verifiedAt,
      sourceSession: input.sourceSession ?? null,
      pinned: input.pinned,
      triggers: input.triggers,
      pathGlobs: input.pathGlobs,
      stageTags: input.stageTags,
      confidence: input.confidence,
      entities: input.entities,
      evidence: input.evidence,
      supersedes: input.supersedes,
      commitMessage: input.commitMessage,
    });

    try {
      this.ctx.services.globalSearchCache?.invalidateMemory();
    } catch {
      // Cache invalidation is best-effort
    }
    try {
      this.ctx.services.knowledgeIndex?.syncMemoryCardsNow();
    } catch {
      // Incremental index sync is best-effort
    }

    const lookups = this.buildRegistryLookups();
    return {
      card: this.enrichCard(result.card, lookups),
      commitOid: result.commitOid,
      ...(similarCards.length > 0 ? { similarCards } : {}),
    };
  }

  public async corroborateCard(opts: {
    scope: MemoryCardScope;
    category: MemoryCardCategory;
    key: string;
    projectId?: string;
    packId?: string;
    botId?: string;
    sessionId: string;
    turnIndex?: number;
    date?: string;
  }): Promise<{
    card: MemoryCardDetail;
    commitOid: string;
    changed: boolean;
    previousConfidence: number;
    confidence: number;
  }> {
    const scopeSlug = this.resolveScopeSlugForLocation(opts, { requireKnown: false });
    const res = await this.ctx.knowledge.memory.corroborateCard({
      scope: opts.scope,
      scopeSlug,
      category: opts.category,
      key: opts.key,
      sessionId: opts.sessionId,
      turnIndex: opts.turnIndex,
      date: opts.date,
    });

    try {
      this.ctx.services.globalSearchCache?.invalidateMemory();
    } catch {
      // Cache invalidation is best-effort
    }
    try {
      this.ctx.services.knowledgeIndex?.syncMemoryCardsNow();
    } catch {
      // Incremental index sync is best-effort
    }

    const lookups = this.buildRegistryLookups();
    return {
      card: this.enrichCard(res.card, lookups),
      commitOid: res.commitOid,
      changed: res.changed,
      previousConfidence: res.previousConfidence,
      confidence: res.confidence,
    };
  }

  public selectRelevantCards(opts: {
    projectId?: string | null;
    packSlugs?: readonly string[] | null;
    botId?: string | null;
    stageTag?: string | null;
    targetPaths?: readonly string[];
    categories?: readonly MemoryCardCategory[];
    maxCards?: number;
    maxBytes?: number;
    recordHits?: boolean;
  }): SelectedMemoryCardMatch[] {
    let projectSlug: string | null = null;
    if (opts.projectId?.trim()) {
      try {
        projectSlug = this.resolveProjectScope(opts.projectId, { requireKnownProject: false }).slug;
      } catch {
        projectSlug = null;
      }
    }

    let botSlug: string | null = null;
    if (opts.botId?.trim()) {
      try {
        botSlug = this.resolveBotScope(opts.botId, { requireKnownBot: false }).slug;
      } catch {
        botSlug = null;
      }
    }

    const packSlugs = opts.packSlugs
      ? [
          ...new Set(
            opts.packSlugs
              .map((p) => p.trim())
              .filter(Boolean)
              .map((p) => toBotSlug(p)),
          ),
        ]
      : null;

    const result = this.ctx.knowledge.memory.selectRelevantMemoryCards({
      projectSlug,
      packSlugs,
      botSlug,
      stageTag: opts.stageTag,
      targetPaths: opts.targetPaths,
      categories: opts.categories,
      maxCards: opts.maxCards,
      maxBytes: opts.maxBytes,
    });

    if (opts.recordHits !== false) {
      for (const match of result.matches) {
        this.ctx.orchestrator.recordMemoryCardHit({
          scope: match.card.scope,
          scopeId: match.card.scopeId,
          category: match.card.category,
          key: match.card.key,
        });
      }
    }

    const lookups = this.buildRegistryLookups();
    return result.matches.map((match) => ({
      ...match,
      card: this.enrichCard(match.card, lookups),
    }));
  }

  public async deleteCard(opts: {
    scope: MemoryCardScope;
    category: MemoryCardCategory;
    key: string;
    projectId?: string;
    packId?: string;
    botId?: string;
    reason?: string;
  }): Promise<{ ok: true; commitOid: string; relativePath: string }> {
    const scopeSlug = this.resolveScopeSlugForLocation(opts, { requireKnown: false });
    const res = await this.ctx.knowledge.memory.deleteCard({
      scope: opts.scope,
      scopeSlug,
      category: opts.category,
      key: opts.key,
      reason: opts.reason,
    });
    this.ctx.orchestrator.deleteMemoryCardStat({
      scope: opts.scope,
      scopeId: scopeSlug,
      category: opts.category,
      key: opts.key,
    });
    try {
      this.ctx.services.globalSearchCache?.invalidateMemory();
    } catch {
      // Cache invalidation is best-effort
    }
    try {
      this.ctx.services.knowledgeIndex?.syncMemoryCardsNow();
    } catch {
      // Incremental index sync is best-effort
    }
    return res;
  }

  public promoteCardToDraft(
    input: MemoryCardPromoteInput & { sourceSession?: string },
  ): { draft: EnrichedSkillDraft } {
    const card = this.readCard({
      scope: input.scope,
      category: input.category,
      key: input.key,
      projectId: input.projectId,
      packId: input.packId,
      botId: input.botId,
      recordHit: false,
    });
    if (!card) {
      throw new KnowledgeGuardError(
        "MEMORY_CARD_NOT_FOUND",
        `Memory card not found: ${input.scope}/${input.category}/${input.key}`,
      );
    }

    const { title, contentMd } = buildMemoryPromoteDraftContent(card, input.targetKind, {
      title: input.title,
    });
    assertNoSecrets(title);
    assertNoSecrets(contentMd);

    const sourceSession = input.sourceSession?.trim() || card.sourceSession || "memory";
    const draft = this.ctx.orchestrator.createSkillDraft({
      kind: input.targetKind,
      sourceSession,
      title,
      contentMd,
      sourceKind: "memory_promote",
    });

    this.ctx.broadcastUi({
      scope: "durable",
      event: {
        kind: "draft_proposed",
        payload: { draftId: draft.id, title: draft.title },
        createdAt: Date.now(),
      },
    });

    if (sourceSession && this.ctx.orchestrator.getSession(sourceSession)) {
      this.ctx.services.knowledge.pushDraftCardToBoundChannels(sourceSession, draft);
    }

    return {
      draft: this.ctx.services.knowledge.enrichDraftWithSourceBot(draft),
    };
  }

  public buildMemoryDiagnostics(opts?: { now?: Date }): KnowledgeMemoryDiagnostics {
    const base = this.ctx.knowledge.memory.diagnose(opts);
    const lookups = this.buildRegistryLookups();

    const mapScopeId = (scope: MemoryCardScope, slug: string | null): string | null => {
      if (scope === "project" && slug) {
        return lookups.projectsBySlug.get(slug)?.id ?? slug;
      }
      return slug;
    };

    const expiredCards = base.expiredCards.map((item) => ({
      ...item,
      scopeId: mapScopeId(item.scope, item.scopeId),
    }));

    const staleCards = base.staleCards.map((item) => {
      const statKey = buildMemoryCardStatKey(item.scope, item.scopeId, item.category, item.key);
      const stat = lookups.statsByKey.get(statKey);
      return {
        ...item,
        scopeId: mapScopeId(item.scope, item.scopeId),
        hitCount: stat?.hitCount ?? 0,
      };
    });

    const quotaWarnings = base.quotaWarnings.map((w) => ({
      ...w,
      scopeId: mapScopeId(w.scope, w.scopeId),
    }));

    return {
      totalCards: base.totalCards,
      expiredCards,
      staleCards,
      quotaWarnings,
    };
  }

  private resolveScopeSlugForLocation(
    opts: { scope: MemoryCardScope; projectId?: string; packId?: string; botId?: string },
    cfg: { requireKnown: boolean },
  ): string | null {
    if (opts.scope === "global") {
      return null;
    }
    if (opts.scope === "project") {
      if (!opts.projectId?.trim()) {
        throw new KnowledgeGuardError(
          "INVALID_MEMORY_SCOPE",
          "projectId is required for project-scoped memory.",
        );
      }
      return this.resolveProjectScope(opts.projectId, {
        requireKnownProject: cfg.requireKnown,
      }).slug;
    }
    if (opts.scope === "pack") {
      if (!opts.packId?.trim()) {
        throw new KnowledgeGuardError(
          "INVALID_MEMORY_SCOPE",
          "packId is required for pack-scoped memory.",
        );
      }
      return this.resolvePackScope(opts.packId).slug;
    }
    if (!opts.botId?.trim()) {
      throw new KnowledgeGuardError(
        "INVALID_MEMORY_SCOPE",
        "botId is required for bot-scoped memory.",
      );
    }
    return this.resolveBotScope(opts.botId, {
      requireKnownBot: cfg.requireKnown,
    }).slug;
  }
}
