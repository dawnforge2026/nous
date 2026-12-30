import { toBotSlug } from "@nous/knowledge";
import {
  MemoryCardCategorySchema,
  MemoryCardKeyRegex,
  MemoryCardPromoteInputSchema,
  MemoryCardScopeSchema,
  MemoryCardUpsertInputSchema,
  type MemoryCardCategory,
  type MemoryCardDetail,
  type MemoryCardScope,
} from "@nous/protocol";
import type { HubContext } from "../context.js";

function assertNotL0OrNonOwner(
  ctx: HubContext,
  toolName: string,
  sessionId: string,
  permissionLevel: string,
): void {
  if (permissionLevel === "L0" || ctx.orchestrator.isReadOnlyOrNonOwnerSession(sessionId)) {
    throw new Error(
      `FORBIDDEN_BY_L0_POLICY: ${toolName} is blocked for L0 / read-only / non-owner sessions.`,
    );
  }
}

export interface ParsedMemoryCardRef {
  scope: MemoryCardScope;
  category: MemoryCardCategory;
  key: string;
  packId?: string;
}

export function parseCardRefString(
  raw: string,
  fallbackScope?: MemoryCardScope,
  fallbackCategory?: MemoryCardCategory,
): ParsedMemoryCardRef | null {
  const trimmed = raw.trim();
  const packFullMatch =
    /^pack:([a-z0-9][a-z0-9_-]{0,63}):(preference|env|map|pitfall)\/([a-z0-9][a-z0-9._-]{1,63})$/.exec(
      trimmed,
    );
  if (packFullMatch) {
    return {
      scope: "pack",
      packId: packFullMatch[1]!,
      category: packFullMatch[2] as MemoryCardCategory,
      key: packFullMatch[3]!,
    };
  }
  const fullMatch =
    /^(global|project|pack|bot):(preference|env|map|pitfall)\/([a-z0-9][a-z0-9._-]{1,63})$/.exec(
      trimmed,
    );
  if (fullMatch) {
    return {
      scope: fullMatch[1] as MemoryCardScope,
      category: fullMatch[2] as MemoryCardCategory,
      key: fullMatch[3]!,
    };
  }
  const catKeyMatch = /^(preference|env|map|pitfall)\/([a-z0-9][a-z0-9._-]{1,63})$/.exec(trimmed);
  if (catKeyMatch && fallbackScope) {
    return {
      scope: fallbackScope,
      category: catKeyMatch[1] as MemoryCardCategory,
      key: catKeyMatch[2]!,
    };
  }
  if (fallbackScope && fallbackCategory && MemoryCardKeyRegex.test(trimmed)) {
    return { scope: fallbackScope, category: fallbackCategory, key: trimmed };
  }
  return null;
}

const TRIGGERS_JSON_SCHEMA = {
  type: "object",
  properties: {
    keywords: { type: "array", items: { type: "string" } },
    errorRegex: { type: "array", items: { type: "string" } },
    commands: { type: "array", items: { type: "string" } },
    negativeKeywords: { type: "array", items: { type: "string" } },
  },
};

/**
 * Registers the 4 Bounded State Memory MCP tools in group `"core"`:
 * - `nous_memory_read` (`L0`)
 * - `nous_memory_upsert` (`L1`)
 * - `nous_memory_delete` (`L1`)
 * - `nous_memory_promote` (`L1`)
 */
export function registerMemoryMcpTools(ctx: HubContext): void {
  // L0: Read one/multiple bounded memory cards or list filtered index (strictly scoped for L0)
  ctx.tools.registerTool(
    {
      name: "nous_memory_read",
      description:
        "Read one or multiple L4 bounded state memory cards by {scope, category, key}, compact key strings (`global:env/my-card`, `env/my-card` with scope, `pack:my-pack:env/my-card`), or keys[], or list filtered active memory cards. Records hit stats.",
      level: "L0",
      group: "core",
      inputSchema: {
        type: "object",
        properties: {
          scope: { type: "string", enum: ["global", "project", "pack", "bot", "all"] },
          category: { type: "string", enum: ["preference", "env", "map", "pitfall"] },
          key: { type: "string" },
          keys: {
            type: "array",
            items: {
              oneOf: [
                { type: "string" },
                {
                  type: "object",
                  properties: {
                    scope: { type: "string", enum: ["global", "project", "pack", "bot"] },
                    category: { type: "string", enum: ["preference", "env", "map", "pitfall"] },
                    key: { type: "string" },
                    projectId: { type: "string" },
                    packId: { type: "string" },
                    botId: { type: "string" },
                  },
                  required: ["scope", "category", "key"],
                },
              ],
            },
          },
          projectId: { type: "string" },
          packId: { type: "string" },
          botId: { type: "string" },
          includeExpired: { type: "boolean" },
        },
      },
    },
    async (args, toolCtx) => {
      const callerSess = ctx.orchestrator.getSession(toolCtx.sessionId);
      if (!callerSess) {
        throw new Error(`SESSION_NOT_FOUND: ${toolCtx.sessionId}`);
      }
      const callerBot = ctx.orchestrator.getBot(callerSess.botId);
      const callerProjectId = callerSess.projectId ?? callerBot?.defaultProjectId ?? null;
      const callerPackSlugs = [
        ...new Set(
          (callerBot?.skillPacks ?? [])
            .map((p) => p.trim())
            .filter(Boolean)
            .map((p) => toBotSlug(p)),
        ),
      ];
      const callerPackSet = new Set(callerPackSlugs);
      const isL0 =
        toolCtx.permissionLevel === "L0" ||
        ctx.orchestrator.isReadOnlyOrNonOwnerSession(toolCtx.sessionId);

      const rawScope = typeof args.scope === "string" ? args.scope.trim() : "";
      const rawCategory = typeof args.category === "string" ? args.category.trim() : "";
      const rawKey = typeof args.key === "string" ? args.key.trim() : "";
      const rawProjectId = typeof args.projectId === "string" ? args.projectId.trim() : "";
      const rawPackId = typeof args.packId === "string" ? args.packId.trim() : "";
      const rawBotId = typeof args.botId === "string" ? args.botId.trim() : "";
      const includeExpired = args.includeExpired === true;

      const enforceL0ScopeGuard = (
        targetScope: string,
        reqProjectId?: string,
        reqBotId?: string,
        reqPackId?: string,
      ) => {
        if (!isL0) return;
        if (reqBotId) {
          const resolvedBot = ctx.orchestrator.getBotByNameOrId(reqBotId);
          if (!resolvedBot || resolvedBot.id !== callerSess.botId) {
            throw new Error(
              `FORBIDDEN_BY_L0_POLICY: Cross-bot memory read (botId="${reqBotId}") is blocked in L0 read-only sessions.`,
            );
          }
        }
        if (reqProjectId) {
          if (!callerProjectId) {
            throw new Error(
              `FORBIDDEN_BY_L0_POLICY: Unbound L0 session cannot read project memory (projectId="${reqProjectId}").`,
            );
          }
          const resolvedReq = ctx.services.memory.resolveProjectScope(reqProjectId, {
            requireKnownProject: false,
          });
          const resolvedCaller = ctx.services.memory.resolveProjectScope(callerProjectId, {
            requireKnownProject: false,
          });
          if (resolvedReq.slug !== resolvedCaller.slug) {
            throw new Error(
              `FORBIDDEN_BY_L0_POLICY: Cross-project memory read (projectId="${reqProjectId}") is blocked in L0 read-only sessions.`,
            );
          }
        }
        if (reqPackId) {
          const normalizedPack = toBotSlug(reqPackId);
          if (!callerPackSet.has(normalizedPack)) {
            throw new Error(
              `FORBIDDEN_BY_L0_POLICY: Unsubscribed pack memory read (packId="${reqPackId}") is blocked in L0 read-only sessions.`,
            );
          }
        }
        if (targetScope === "project" && !callerProjectId) {
          throw new Error(
            "FORBIDDEN_BY_L0_POLICY: Unbound L0 session cannot query project memory.",
          );
        }
        if (targetScope === "pack" && callerPackSlugs.length === 0) {
          throw new Error(
            "FORBIDDEN_BY_L0_POLICY: Session Bot has no subscribed skillPacks for pack memory.",
          );
        }
      };

      const readSingleResolvedCard = (params: {
        scope: MemoryCardScope;
        category: MemoryCardCategory;
        key: string;
        projectId?: string;
        packId?: string;
        botId?: string;
      }): MemoryCardDetail | null => {
        enforceL0ScopeGuard(params.scope, params.projectId, params.botId, params.packId);
        if (params.scope === "pack") {
          if (params.packId) {
            return ctx.services.memory.readCard({
              scope: "pack",
              category: params.category,
              key: params.key,
              packId: params.packId,
              recordHit: true,
            });
          }
          for (const slug of callerPackSlugs) {
            const matched = ctx.services.memory.readCard({
              scope: "pack",
              category: params.category,
              key: params.key,
              packId: slug,
              recordHit: true,
            });
            if (matched) return matched;
          }
          return null;
        }
        const effectiveProjectId =
          params.scope === "project"
            ? (params.projectId ?? callerProjectId ?? undefined)
            : undefined;
        const effectiveBotId =
          params.scope === "bot" ? (params.botId ?? callerSess.botId) : undefined;
        return ctx.services.memory.readCard({
          scope: params.scope,
          category: params.category,
          key: params.key,
          projectId: effectiveProjectId,
          botId: effectiveBotId,
          recordHit: true,
        });
      };

      enforceL0ScopeGuard(
        rawScope || "all",
        rawProjectId || undefined,
        rawBotId || undefined,
        rawPackId || undefined,
      );

      // Multi-card batch read mode
      if (Array.isArray(args.keys) && args.keys.length > 0) {
        const defaultScope =
          rawScope && rawScope !== "all" ? MemoryCardScopeSchema.parse(rawScope) : undefined;
        const defaultCategory = rawCategory ? MemoryCardCategorySchema.parse(rawCategory) : undefined;
        const foundCards: MemoryCardDetail[] = [];
        const missing: string[] = [];

        for (const item of args.keys) {
          let itemScope: MemoryCardScope;
          let itemCategory: MemoryCardCategory;
          let itemKey: string;
          let itemProjectId: string | undefined = rawProjectId || undefined;
          let itemPackId: string | undefined = rawPackId || undefined;
          let itemBotId: string | undefined = rawBotId || undefined;

          if (typeof item === "string") {
            const parsed = parseCardRefString(item, defaultScope, defaultCategory);
            if (!parsed) {
              throw new Error(`VALIDATION_ERROR: Invalid memory card reference "${item}"`);
            }
            itemScope = parsed.scope;
            itemCategory = parsed.category;
            itemKey = parsed.key;
            if (parsed.packId) itemPackId = parsed.packId;
          } else if (item && typeof item === "object") {
            const obj = item as Record<string, unknown>;
            const objFallbackScope =
              obj.scope !== undefined
                ? MemoryCardScopeSchema.parse(obj.scope)
                : defaultScope;
            const objFallbackCat =
              obj.category !== undefined
                ? MemoryCardCategorySchema.parse(obj.category)
                : defaultCategory;
            const objKeyRaw = String(obj.key ?? "").trim();
            const parsedObjRef = parseCardRefString(objKeyRaw, objFallbackScope, objFallbackCat);
            if (parsedObjRef) {
              itemScope = parsedObjRef.scope;
              itemCategory = parsedObjRef.category;
              itemKey = parsedObjRef.key;
              if (parsedObjRef.packId) itemPackId = parsedObjRef.packId;
            } else {
              itemScope = MemoryCardScopeSchema.parse(obj.scope ?? defaultScope);
              itemCategory = MemoryCardCategorySchema.parse(obj.category ?? defaultCategory);
              itemKey = objKeyRaw;
            }
            if (typeof obj.projectId === "string" && obj.projectId.trim()) {
              itemProjectId = obj.projectId.trim();
            }
            if (typeof obj.packId === "string" && obj.packId.trim()) {
              itemPackId = obj.packId.trim();
            }
            if (typeof obj.botId === "string" && obj.botId.trim()) {
              itemBotId = obj.botId.trim();
            }
          } else {
            throw new Error("VALIDATION_ERROR: keys[] elements must be strings or card objects");
          }

          const card = readSingleResolvedCard({
            scope: itemScope,
            category: itemCategory,
            key: itemKey,
            projectId: itemProjectId,
            packId: itemPackId,
            botId: itemBotId,
          });
          if (card) {
            foundCards.push(card);
          } else {
            missing.push(`${itemScope}:${itemCategory}/${itemKey}`);
          }
        }
        return { cards: foundCards, missing };
      }

      // Single card read mode — parse compact refs (`global:env/key`, `env/key`, `pack:slug:env/key`)
      // BEFORE rejecting missing scope or category!
      if (rawKey) {
        const fallbackScope =
          rawScope && rawScope !== "all" ? MemoryCardScopeSchema.parse(rawScope) : undefined;
        const fallbackCategory = rawCategory ? MemoryCardCategorySchema.parse(rawCategory) : undefined;
        const parsedRef = parseCardRefString(rawKey, fallbackScope, fallbackCategory);

        let scope: MemoryCardScope;
        let category: MemoryCardCategory;
        let key: string;
        let effectivePackId = rawPackId || undefined;

        if (parsedRef) {
          scope = parsedRef.scope;
          category = parsedRef.category;
          key = parsedRef.key;
          if (parsedRef.packId && !effectivePackId) {
            effectivePackId = parsedRef.packId;
          }
        } else {
          if (!rawScope || rawScope === "all") {
            throw new Error(
              'VALIDATION_ERROR: scope ("global" | "project" | "pack" | "bot") is required when reading a specific key.',
            );
          }
          if (!rawCategory) {
            throw new Error(
              'VALIDATION_ERROR: category ("preference" | "env" | "map" | "pitfall") is required when reading a specific key.',
            );
          }
          scope = MemoryCardScopeSchema.parse(rawScope);
          category = MemoryCardCategorySchema.parse(rawCategory);
          key = rawKey;
        }

        const card = readSingleResolvedCard({
          scope,
          category,
          key,
          projectId: rawProjectId || undefined,
          packId: effectivePackId,
          botId: rawBotId || undefined,
        });
        if (!card) {
          return { found: false };
        }
        return { found: true, card };
      }

      // Filtered index list mode
      const listScope: "all" | MemoryCardScope =
        rawScope === "global" ||
        rawScope === "project" ||
        rawScope === "pack" ||
        rawScope === "bot" ||
        rawScope === "all"
          ? rawScope
          : "all";
      const category = rawCategory ? MemoryCardCategorySchema.parse(rawCategory) : undefined;

      if (isL0) {
        // Strict L0 containment: ONLY caller's own bot + caller's own bound project + caller's subscribed packs + global
        const botCards =
          listScope === "all" || listScope === "bot"
            ? ctx.services.memory.listCards({
                scope: "bot",
                botId: callerSess.botId,
                category,
                includeExpired,
              }).cards
            : [];
        const projectCards =
          (listScope === "all" || listScope === "project") && callerProjectId
            ? ctx.services.memory.listCards({
                scope: "project",
                projectId: callerProjectId,
                category,
                includeExpired,
              }).cards
            : [];
        const packCards =
          (listScope === "all" || listScope === "pack") && callerPackSlugs.length > 0
            ? ctx.services.memory.listCards({
                scope: "pack",
                ...(rawPackId ? { packId: rawPackId } : { packSlugs: callerPackSlugs }),
                category,
                includeExpired,
              }).cards
            : [];
        const globalCards =
          listScope === "all" || listScope === "global"
            ? ctx.services.memory.listCards({
                scope: "global",
                category,
                includeExpired,
              }).cards
            : [];
        return {
          scope: listScope,
          cards: [...botCards, ...projectCards, ...packCards, ...globalCards],
        };
      }

      // L1/L2 list mode: default botId/projectId/packSlugs to caller's scope when explicit ID is omitted
      const effectiveProjectId =
        rawProjectId || (listScope === "project" ? (callerProjectId ?? undefined) : undefined);
      const effectiveBotId =
        rawBotId || (listScope === "bot" ? callerSess.botId : undefined);
      const effectivePackId = rawPackId || undefined;
      const effectivePackSlugs = !effectivePackId ? callerPackSlugs : undefined;

      const listed = ctx.services.memory.listCards({
        scope: listScope,
        projectId: effectiveProjectId,
        packId: effectivePackId,
        ...(effectivePackSlugs !== undefined ? { packSlugs: effectivePackSlugs } : {}),
        botId: effectiveBotId,
        category,
        includeExpired,
      });
      return {
        scope: listScope,
        cards: listed.cards,
        quotas: listed.quotas,
      };
    },
  );

  // L1: Upsert bounded state memory card (hard-blocked for L0 / read-only / non-owner)
  ctx.tools.registerTool(
    {
      name: "nous_memory_upsert",
      description:
        "Create or replace (upsert-only, never append) a bounded L4 state memory card (<= 2048B) in global, project, pack, or bot scope. Supports pinned, triggers, pathGlobs, and stageTags.",
      level: "L1",
      group: "core",
      inputSchema: {
        type: "object",
        properties: {
          scope: { type: "string", enum: ["global", "project", "pack", "bot"] },
          projectId: { type: "string" },
          packId: { type: "string" },
          botId: { type: "string" },
          category: { type: "string", enum: ["preference", "env", "map", "pitfall"] },
          key: { type: "string" },
          summary: { type: "string" },
          content: { type: "string" },
          ttlDays: { type: ["number", "null"] },
          verifiedAt: { type: "string" },
          pinned: {
            type: "boolean",
            description: "Pin this high-priority card so it is never evicted from the L4 index.",
          },
          triggers: TRIGGERS_JSON_SCHEMA,
          pathGlobs: {
            type: "array",
            items: { type: "string" },
            description:
              "Optional safe relative path globs (up to 16, e.g. ['apps/hub/**', 'packages/protocol/src/knowledge.ts']) for Pre-Run Context Compiler auto-injection.",
          },
          stageTags: {
            type: "array",
            items: { type: "string" },
            description:
              "Optional stage tags (up to 8 lowercase labels, e.g. ['dev', 'qa', 'review']) for Pre-Run Context Compiler auto-injection.",
          },
          commitMessage: { type: "string" },
        },
        required: ["scope", "category", "key", "summary", "content"],
      },
    },
    async (args, toolCtx) => {
      assertNotL0OrNonOwner(ctx, "nous_memory_upsert", toolCtx.sessionId, toolCtx.permissionLevel);
      const callerSess = ctx.orchestrator.getSession(toolCtx.sessionId);
      if (!callerSess) {
        throw new Error(`SESSION_NOT_FOUND: ${toolCtx.sessionId}`);
      }
      const callerBot = ctx.orchestrator.getBot(callerSess.botId);
      const callerProjectId = callerSess.projectId ?? callerBot?.defaultProjectId ?? undefined;
      const callerDefaultPackId =
        callerBot?.skillPacks?.length === 1 ? callerBot.skillPacks[0] : undefined;

      const scope = MemoryCardScopeSchema.parse(args.scope);
      const explicitProjectId =
        typeof args.projectId === "string" && args.projectId.trim()
          ? args.projectId.trim()
          : undefined;
      const explicitPackId =
        typeof args.packId === "string" && args.packId.trim() ? args.packId.trim() : undefined;
      const explicitBotId =
        typeof args.botId === "string" && args.botId.trim() ? args.botId.trim() : undefined;

      const parsed = MemoryCardUpsertInputSchema.parse({
        scope,
        ...(scope === "project" ? { projectId: explicitProjectId ?? callerProjectId } : {}),
        ...(scope === "pack" ? { packId: explicitPackId ?? callerDefaultPackId } : {}),
        ...(scope === "bot" ? { botId: explicitBotId ?? callerSess.botId } : {}),
        category: args.category,
        key: args.key,
        summary: args.summary,
        content: args.content,
        ttlDays: args.ttlDays === undefined ? undefined : (args.ttlDays as number | null),
        verifiedAt: typeof args.verifiedAt === "string" ? args.verifiedAt : undefined,
        ...(typeof args.pinned === "boolean" ? { pinned: args.pinned } : {}),
        ...(args.triggers !== undefined ? { triggers: args.triggers } : {}),
        ...(args.pathGlobs !== undefined ? { pathGlobs: args.pathGlobs } : {}),
        ...(args.stageTags !== undefined ? { stageTags: args.stageTags } : {}),
        sourceSession: toolCtx.sessionId,
        commitMessage: typeof args.commitMessage === "string" ? args.commitMessage : undefined,
      });

      return await ctx.services.memory.upsertCard(parsed);
    },
  );

  // L1: Delete obsolete memory card (hard-blocked for L0 / read-only / non-owner)
  ctx.tools.registerTool(
    {
      name: "nous_memory_delete",
      description:
        "Delete an obsolete or expired L4 bounded state memory card with a commit reason.",
      level: "L1",
      group: "core",
      inputSchema: {
        type: "object",
        properties: {
          scope: { type: "string", enum: ["global", "project", "pack", "bot"] },
          projectId: { type: "string" },
          packId: { type: "string" },
          botId: { type: "string" },
          category: { type: "string", enum: ["preference", "env", "map", "pitfall"] },
          key: { type: "string" },
          reason: { type: "string" },
        },
        required: ["scope", "category", "key"],
      },
    },
    async (args, toolCtx) => {
      assertNotL0OrNonOwner(ctx, "nous_memory_delete", toolCtx.sessionId, toolCtx.permissionLevel);
      const callerSess = ctx.orchestrator.getSession(toolCtx.sessionId);
      if (!callerSess) {
        throw new Error(`SESSION_NOT_FOUND: ${toolCtx.sessionId}`);
      }
      const callerBot = ctx.orchestrator.getBot(callerSess.botId);
      const callerProjectId = callerSess.projectId ?? callerBot?.defaultProjectId ?? undefined;
      const callerDefaultPackId =
        callerBot?.skillPacks?.length === 1 ? callerBot.skillPacks[0] : undefined;

      const rawKey = String(args.key ?? "").trim();
      const fallbackScope =
        typeof args.scope === "string" && args.scope.trim()
          ? MemoryCardScopeSchema.parse(args.scope.trim())
          : undefined;
      const fallbackCategory =
        typeof args.category === "string" && args.category.trim()
          ? MemoryCardCategorySchema.parse(args.category.trim())
          : undefined;
      const parsedRef = parseCardRefString(rawKey, fallbackScope, fallbackCategory);

      const scope = parsedRef?.scope ?? MemoryCardScopeSchema.parse(args.scope);
      const category = parsedRef?.category ?? MemoryCardCategorySchema.parse(args.category);
      const key = parsedRef?.key ?? rawKey;
      const explicitProjectId =
        typeof args.projectId === "string" && args.projectId.trim()
          ? args.projectId.trim()
          : undefined;
      const explicitPackId =
        typeof args.packId === "string" && args.packId.trim()
          ? args.packId.trim()
          : parsedRef?.packId;
      const explicitBotId =
        typeof args.botId === "string" && args.botId.trim() ? args.botId.trim() : undefined;
      const reason = typeof args.reason === "string" ? args.reason.trim() : undefined;

      return await ctx.services.memory.deleteCard({
        scope,
        category,
        key,
        ...(scope === "project" ? { projectId: explicitProjectId ?? callerProjectId } : {}),
        ...(scope === "pack" ? { packId: explicitPackId ?? callerDefaultPackId } : {}),
        ...(scope === "bot" ? { botId: explicitBotId ?? callerSess.botId } : {}),
        reason,
      });
    },
  );

  // L1: Promote a mature memory card into a Skill or Invariant Draft for owner approval
  ctx.tools.registerTool(
    {
      name: "nous_memory_promote",
      description:
        "Promote a mature L4 memory card into a skill or invariant Draft (sourceKind='memory_promote') for Owner approval in Needs You.",
      level: "L1",
      group: "core",
      inputSchema: {
        type: "object",
        properties: {
          scope: { type: "string", enum: ["global", "project", "pack", "bot"] },
          projectId: { type: "string" },
          packId: { type: "string" },
          botId: { type: "string" },
          category: { type: "string", enum: ["preference", "env", "map", "pitfall"] },
          key: { type: "string" },
          targetKind: { type: "string", enum: ["skill", "invariant"] },
          title: { type: "string" },
        },
        required: ["scope", "category", "key", "targetKind"],
      },
    },
    async (args, toolCtx) => {
      assertNotL0OrNonOwner(ctx, "nous_memory_promote", toolCtx.sessionId, toolCtx.permissionLevel);
      const callerSess = ctx.orchestrator.getSession(toolCtx.sessionId);
      if (!callerSess) {
        throw new Error(`SESSION_NOT_FOUND: ${toolCtx.sessionId}`);
      }
      const callerBot = ctx.orchestrator.getBot(callerSess.botId);
      const callerProjectId = callerSess.projectId ?? callerBot?.defaultProjectId ?? undefined;
      const callerDefaultPackId =
        callerBot?.skillPacks?.length === 1 ? callerBot.skillPacks[0] : undefined;

      const rawKey = String(args.key ?? "").trim();
      const fallbackScope =
        typeof args.scope === "string" && args.scope.trim()
          ? MemoryCardScopeSchema.parse(args.scope.trim())
          : undefined;
      const fallbackCategory =
        typeof args.category === "string" && args.category.trim()
          ? MemoryCardCategorySchema.parse(args.category.trim())
          : undefined;
      const parsedRef = parseCardRefString(rawKey, fallbackScope, fallbackCategory);

      const scope = parsedRef?.scope ?? MemoryCardScopeSchema.parse(args.scope);
      const category = parsedRef?.category ?? MemoryCardCategorySchema.parse(args.category);
      const key = parsedRef?.key ?? rawKey;

      const explicitProjectId =
        typeof args.projectId === "string" && args.projectId.trim()
          ? args.projectId.trim()
          : undefined;
      const explicitPackId =
        typeof args.packId === "string" && args.packId.trim()
          ? args.packId.trim()
          : parsedRef?.packId;
      const explicitBotId =
        typeof args.botId === "string" && args.botId.trim() ? args.botId.trim() : undefined;

      const parsed = MemoryCardPromoteInputSchema.parse({
        scope,
        ...(scope === "project" ? { projectId: explicitProjectId ?? callerProjectId } : {}),
        ...(scope === "pack" ? { packId: explicitPackId ?? callerDefaultPackId } : {}),
        ...(scope === "bot" ? { botId: explicitBotId ?? callerSess.botId } : {}),
        category,
        key,
        targetKind: args.targetKind,
        title: typeof args.title === "string" ? args.title : undefined,
      });

      return ctx.services.memory.promoteCardToDraft({
        ...parsed,
        sourceSession: toolCtx.sessionId,
      });
    },
  );
}
