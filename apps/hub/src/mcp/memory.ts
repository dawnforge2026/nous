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

function parseCardRefString(
  raw: string,
  fallbackScope?: MemoryCardScope,
  fallbackCategory?: MemoryCardCategory,
): { scope: MemoryCardScope; category: MemoryCardCategory; key: string } | null {
  const trimmed = raw.trim();
  const fullMatch = /^(global|project|bot):(preference|env|map|pitfall)\/([a-z0-9][a-z0-9._-]{1,63})$/.exec(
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
        "Read one or multiple L4 bounded state memory cards by {scope, category, key} (or keys[]) or list filtered active memory cards. Records hit stats.",
      level: "L0",
      group: "core",
      inputSchema: {
        type: "object",
        properties: {
          scope: { type: "string", enum: ["global", "project", "bot", "all"] },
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
                    scope: { type: "string", enum: ["global", "project", "bot"] },
                    category: { type: "string", enum: ["preference", "env", "map", "pitfall"] },
                    key: { type: "string" },
                    projectId: { type: "string" },
                    botId: { type: "string" },
                  },
                  required: ["scope", "category", "key"],
                },
              ],
            },
          },
          projectId: { type: "string" },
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
      const isL0 =
        toolCtx.permissionLevel === "L0" ||
        ctx.orchestrator.isReadOnlyOrNonOwnerSession(toolCtx.sessionId);

      const rawScope = typeof args.scope === "string" ? args.scope.trim() : "";
      const rawCategory = typeof args.category === "string" ? args.category.trim() : "";
      const rawKey = typeof args.key === "string" ? args.key.trim() : "";
      const rawProjectId = typeof args.projectId === "string" ? args.projectId.trim() : "";
      const rawBotId = typeof args.botId === "string" ? args.botId.trim() : "";
      const includeExpired = args.includeExpired === true;

      const enforceL0ScopeGuard = (targetScope: string, reqProjectId?: string, reqBotId?: string) => {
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
        if (targetScope === "project" && !callerProjectId) {
          throw new Error(
            "FORBIDDEN_BY_L0_POLICY: Unbound L0 session cannot query project memory.",
          );
        }
      };

      enforceL0ScopeGuard(rawScope || "all", rawProjectId || undefined, rawBotId || undefined);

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
          let itemBotId: string | undefined = rawBotId || undefined;

          if (typeof item === "string") {
            const parsed = parseCardRefString(item, defaultScope, defaultCategory);
            if (!parsed) {
              throw new Error(`VALIDATION_ERROR: Invalid memory card reference "${item}"`);
            }
            itemScope = parsed.scope;
            itemCategory = parsed.category;
            itemKey = parsed.key;
          } else if (item && typeof item === "object") {
            const obj = item as Record<string, unknown>;
            itemScope = MemoryCardScopeSchema.parse(obj.scope ?? defaultScope);
            itemCategory = MemoryCardCategorySchema.parse(obj.category ?? defaultCategory);
            itemKey = String(obj.key ?? "").trim();
            if (typeof obj.projectId === "string" && obj.projectId.trim()) {
              itemProjectId = obj.projectId.trim();
            }
            if (typeof obj.botId === "string" && obj.botId.trim()) {
              itemBotId = obj.botId.trim();
            }
          } else {
            throw new Error("VALIDATION_ERROR: keys[] elements must be strings or card objects");
          }

          enforceL0ScopeGuard(itemScope, itemProjectId, itemBotId);
          const effectiveProjectId =
            itemScope === "project" ? (itemProjectId ?? callerProjectId ?? undefined) : undefined;
          const effectiveBotId =
            itemScope === "bot" ? (itemBotId ?? callerSess.botId) : undefined;

          const card = ctx.services.memory.readCard({
            scope: itemScope,
            category: itemCategory,
            key: itemKey,
            projectId: effectiveProjectId,
            botId: effectiveBotId,
            recordHit: true,
          });
          if (card) {
            foundCards.push(card);
          } else {
            missing.push(`${itemScope}:${itemCategory}/${itemKey}`);
          }
        }
        return { cards: foundCards, missing };
      }

      // Single card read mode
      if (rawKey) {
        if (!rawScope || rawScope === "all") {
          throw new Error(
            'VALIDATION_ERROR: scope ("global" | "project" | "bot") is required when reading a specific key.',
          );
        }
        if (!rawCategory) {
          throw new Error(
            'VALIDATION_ERROR: category ("preference" | "env" | "map" | "pitfall") is required when reading a specific key.',
          );
        }
        const scope = MemoryCardScopeSchema.parse(rawScope);
        const category = MemoryCardCategorySchema.parse(rawCategory);
        const effectiveProjectId =
          scope === "project" ? (rawProjectId || callerProjectId || undefined) : undefined;
        const effectiveBotId = scope === "bot" ? (rawBotId || callerSess.botId) : undefined;

        const card = ctx.services.memory.readCard({
          scope,
          category,
          key: rawKey,
          projectId: effectiveProjectId,
          botId: effectiveBotId,
          recordHit: true,
        });
        if (!card) {
          return { found: false };
        }
        return { found: true, card };
      }

      // Filtered index list mode
      const listScope: "all" | MemoryCardScope =
        rawScope === "global" || rawScope === "project" || rawScope === "bot" || rawScope === "all"
          ? rawScope
          : "all";
      const category = rawCategory ? MemoryCardCategorySchema.parse(rawCategory) : undefined;

      if (isL0) {
        // Strict L0 containment: ONLY caller's own bot + caller's own bound project (if any) + global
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
          cards: [...botCards, ...projectCards, ...globalCards],
        };
      }

      // L1/L2 list mode: default botId/projectId to caller's scope when caller requests specific scope without explicit ID
      const effectiveProjectId =
        rawProjectId || (listScope === "project" ? (callerProjectId ?? undefined) : undefined);
      const effectiveBotId =
        rawBotId || (listScope === "bot" ? callerSess.botId : undefined);

      const listed = ctx.services.memory.listCards({
        scope: listScope,
        projectId: effectiveProjectId,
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
        "Create or replace (upsert-only, never append) a bounded L4 state memory card (<= 2048B) in global, project, or bot scope.",
      level: "L1",
      group: "core",
      inputSchema: {
        type: "object",
        properties: {
          scope: { type: "string", enum: ["global", "project", "bot"] },
          projectId: { type: "string" },
          botId: { type: "string" },
          category: { type: "string", enum: ["preference", "env", "map", "pitfall"] },
          key: { type: "string" },
          summary: { type: "string" },
          content: { type: "string" },
          ttlDays: { type: ["number", "null"] },
          verifiedAt: { type: "string" },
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

      const scope = MemoryCardScopeSchema.parse(args.scope);
      const explicitProjectId =
        typeof args.projectId === "string" && args.projectId.trim()
          ? args.projectId.trim()
          : undefined;
      const explicitBotId =
        typeof args.botId === "string" && args.botId.trim() ? args.botId.trim() : undefined;

      const parsed = MemoryCardUpsertInputSchema.parse({
        scope,
        ...(scope === "project" ? { projectId: explicitProjectId ?? callerProjectId } : {}),
        ...(scope === "bot" ? { botId: explicitBotId ?? callerSess.botId } : {}),
        category: args.category,
        key: args.key,
        summary: args.summary,
        content: args.content,
        ttlDays: args.ttlDays === undefined ? undefined : (args.ttlDays as number | null),
        verifiedAt: typeof args.verifiedAt === "string" ? args.verifiedAt : undefined,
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
          scope: { type: "string", enum: ["global", "project", "bot"] },
          projectId: { type: "string" },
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

      const scope = MemoryCardScopeSchema.parse(args.scope);
      const category = MemoryCardCategorySchema.parse(args.category);
      const key = String(args.key ?? "").trim();
      const explicitProjectId =
        typeof args.projectId === "string" && args.projectId.trim()
          ? args.projectId.trim()
          : undefined;
      const explicitBotId =
        typeof args.botId === "string" && args.botId.trim() ? args.botId.trim() : undefined;
      const reason = typeof args.reason === "string" ? args.reason.trim() : undefined;

      return await ctx.services.memory.deleteCard({
        scope,
        category,
        key,
        ...(scope === "project" ? { projectId: explicitProjectId ?? callerProjectId } : {}),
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
          scope: { type: "string", enum: ["global", "project", "bot"] },
          projectId: { type: "string" },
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

      const scope = MemoryCardScopeSchema.parse(args.scope);
      const explicitProjectId =
        typeof args.projectId === "string" && args.projectId.trim()
          ? args.projectId.trim()
          : undefined;
      const explicitBotId =
        typeof args.botId === "string" && args.botId.trim() ? args.botId.trim() : undefined;

      const parsed = MemoryCardPromoteInputSchema.parse({
        scope,
        ...(scope === "project" ? { projectId: explicitProjectId ?? callerProjectId } : {}),
        ...(scope === "bot" ? { botId: explicitBotId ?? callerSess.botId } : {}),
        category: args.category,
        key: args.key,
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
