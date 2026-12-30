import type { Hono } from "hono";
import { z } from "zod";
import { GuardrailError } from "@nous/core-engine";
import { KnowledgeGuardError } from "@nous/knowledge";
import {
  LiveStateBoardUpsertInputSchema,
  MemoryCardCategorySchema,
  MemoryCardKeyRegex,
  MemoryCardPromoteInputSchema,
  MemoryCardScopeSchema,
  MemoryCardUpsertInputSchema,
  SkillSeedStatusSchema,
  type MemoryCardCategory,
  type MemoryCardScope,
  type SkillSeedStatus,
} from "@nous/protocol";
import type { HubContext } from "../context.js";

function handleMemoryError(err: unknown) {
  if (err instanceof KnowledgeGuardError) {
    const status = err.code === "MEMORY_CARD_NOT_FOUND" ? 404 : 400;
    return { status, body: { error: err.code, message: err.message } } as const;
  }
  if (err instanceof GuardrailError) {
    const status = err.code === "FORBIDDEN_BY_L0_POLICY"
      ? 403
      : err.code.endsWith("_NOT_FOUND")
        ? 404
        : 400;
    return { status, body: { error: err.code, message: err.message } } as const;
  }
  if (err instanceof SyntaxError || (err instanceof Error && err.name === "ZodError")) {
    return { status: 400, body: { error: "VALIDATION_ERROR", message: err.message } } as const;
  }
  return null;
}

const ConsolidateRequestSchema = z.object({
  sessionId: z.string().trim().min(1),
  reason: z.string().trim().min(1).max(120).optional(),
});

const MemoryGcRequestSchema = z.object({
  dryRun: z.boolean().optional().default(false),
});

const CorroborateCardRequestSchema = z.object({
  scope: MemoryCardScopeSchema,
  projectId: z.string().trim().min(1).optional(),
  packId: z.string().trim().min(1).optional(),
  botId: z.string().trim().min(1).optional(),
  category: MemoryCardCategorySchema,
  key: z.string().regex(MemoryCardKeyRegex),
  sessionId: z.string().trim().min(1).max(128),
  turnIndex: z.number().int().nonnegative().optional(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

/**
 * Registers the Bounded State Memory REST endpoints under `/api/v1/knowledge/memory*`:
 * 1. `GET    /api/v1/knowledge/memory`
 * 2. `GET    /api/v1/knowledge/memory/card`
 * 3. `PUT    /api/v1/knowledge/memory/card`
 * 4. `DELETE /api/v1/knowledge/memory/card`
 * 5. `POST   /api/v1/knowledge/memory/promote`
 * 6. `GET    /api/v1/knowledge/memory/consolidations`
 * 7. `POST   /api/v1/knowledge/memory/consolidate`
 * 8. `POST   /api/v1/knowledge/memory/gc`
 */
export function registerMemoryRoutes(app: Hono, ctx: HubContext): void {
  // 1. GET /api/v1/knowledge/memory
  app.get("/api/v1/knowledge/memory", (c) => {
    try {
      const rawScope = (c.req.query("scope") ?? "all").trim();
      let scope: "all" | MemoryCardScope = "all";
      if (rawScope !== "all") {
        const parsedScope = MemoryCardScopeSchema.safeParse(rawScope);
        if (!parsedScope.success) {
          return c.json(
            { error: "VALIDATION_ERROR", message: `Invalid scope: "${rawScope}"` },
            400,
          );
        }
        scope = parsedScope.data;
      }

      const rawCategory = c.req.query("category")?.trim();
      let category: MemoryCardCategory | undefined;
      if (rawCategory) {
        const parsedCat = MemoryCardCategorySchema.safeParse(rawCategory);
        if (!parsedCat.success) {
          return c.json(
            { error: "VALIDATION_ERROR", message: `Invalid category: "${rawCategory}"` },
            400,
          );
        }
        category = parsedCat.data;
      }

      const projectId = c.req.query("projectId")?.trim() || undefined;
      const packId = c.req.query("packId")?.trim() || undefined;
      const botId = c.req.query("botId")?.trim() || undefined;
      const includeExpired = c.req.query("includeExpired") === "true";

      const result = ctx.services.memory.listCards({
        scope,
        projectId,
        packId,
        botId,
        category,
        includeExpired,
      });
      return c.json(result);
    } catch (err) {
      const mapped = handleMemoryError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  // 2. GET /api/v1/knowledge/memory/card
  app.get("/api/v1/knowledge/memory/card", (c) => {
    try {
      const rawScope = c.req.query("scope")?.trim() ?? "";
      const rawCategory = c.req.query("category")?.trim() ?? "";
      const rawKey = c.req.query("key")?.trim() ?? "";
      const projectId = c.req.query("projectId")?.trim() || undefined;
      const packId = c.req.query("packId")?.trim() || undefined;
      const botId = c.req.query("botId")?.trim() || undefined;

      // Support compact `category/key` in key query param when category is omitted
      let effectiveCategory = rawCategory;
      let key = rawKey;
      if (!effectiveCategory && rawKey.includes("/")) {
        const slashIdx = rawKey.indexOf("/");
        effectiveCategory = rawKey.slice(0, slashIdx).trim();
        key = rawKey.slice(slashIdx + 1).trim();
      }

      const parsedScope = MemoryCardScopeSchema.safeParse(rawScope);
      if (!parsedScope.success) {
        return c.json(
          { error: "VALIDATION_ERROR", message: `Invalid scope: "${rawScope}"` },
          400,
        );
      }
      const parsedCategory = MemoryCardCategorySchema.safeParse(effectiveCategory);
      if (!parsedCategory.success) {
        return c.json(
          { error: "VALIDATION_ERROR", message: `Invalid category: "${effectiveCategory}"` },
          400,
        );
      }
      if (!key) {
        return c.json({ error: "VALIDATION_ERROR", message: "key query param is required" }, 400);
      }

      const card = ctx.services.memory.readCard({
        scope: parsedScope.data,
        category: parsedCategory.data,
        key,
        projectId,
        packId,
        botId,
        recordHit: true,
      });
      if (!card) {
        return c.json(
          {
            error: "MEMORY_CARD_NOT_FOUND",
            message: `Memory card not found: ${parsedScope.data}/${parsedCategory.data}/${key}`,
          },
          404,
        );
      }
      return c.json({ card });
    } catch (err) {
      const mapped = handleMemoryError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  // 3. PUT /api/v1/knowledge/memory/card
  app.put("/api/v1/knowledge/memory/card", async (c) => {
    try {
      const rawBody = await c.req.json();
      const input = MemoryCardUpsertInputSchema.parse(rawBody);
      const result = await ctx.services.memory.upsertCard(input);
      return c.json(result);
    } catch (err) {
      const mapped = handleMemoryError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  // 4. DELETE /api/v1/knowledge/memory/card
  app.delete("/api/v1/knowledge/memory/card", async (c) => {
    try {
      const rawScope = c.req.query("scope")?.trim() ?? "";
      const rawCategory = c.req.query("category")?.trim() ?? "";
      const rawKey = c.req.query("key")?.trim() ?? "";
      const projectId = c.req.query("projectId")?.trim() || undefined;
      const packId = c.req.query("packId")?.trim() || undefined;
      const botId = c.req.query("botId")?.trim() || undefined;
      const reason = c.req.query("reason")?.trim() || undefined;

      let effectiveCategory = rawCategory;
      let key = rawKey;
      if (!effectiveCategory && rawKey.includes("/")) {
        const slashIdx = rawKey.indexOf("/");
        effectiveCategory = rawKey.slice(0, slashIdx).trim();
        key = rawKey.slice(slashIdx + 1).trim();
      }

      const parsedScope = MemoryCardScopeSchema.safeParse(rawScope);
      if (!parsedScope.success) {
        return c.json(
          { error: "VALIDATION_ERROR", message: `Invalid scope: "${rawScope}"` },
          400,
        );
      }
      const parsedCategory = MemoryCardCategorySchema.safeParse(effectiveCategory);
      if (!parsedCategory.success) {
        return c.json(
          { error: "VALIDATION_ERROR", message: `Invalid category: "${effectiveCategory}"` },
          400,
        );
      }
      if (!key) {
        return c.json({ error: "VALIDATION_ERROR", message: "key query param is required" }, 400);
      }

      const result = await ctx.services.memory.deleteCard({
        scope: parsedScope.data,
        category: parsedCategory.data,
        key,
        projectId,
        packId,
        botId,
        reason,
      });
      return c.json(result);
    } catch (err) {
      const mapped = handleMemoryError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  // 5. POST /api/v1/knowledge/memory/promote
  app.post("/api/v1/knowledge/memory/promote", async (c) => {
    try {
      const rawBody = await c.req.json();
      const input = MemoryCardPromoteInputSchema.parse(rawBody);
      const result = ctx.services.memory.promoteCardToDraft(input);
      return c.json(result, 201);
    } catch (err) {
      const mapped = handleMemoryError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  // 6. GET /api/v1/knowledge/memory/consolidations
  app.get("/api/v1/knowledge/memory/consolidations", (c) => {
    try {
      const rawLimit = c.req.query("limit")?.trim();
      let limit = 30;
      if (rawLimit) {
        const parsed = Number.parseInt(rawLimit, 10);
        if (!Number.isFinite(parsed) || parsed < 1) {
          return c.json(
            { error: "VALIDATION_ERROR", message: `Invalid limit: "${rawLimit}"` },
            400,
          );
        }
        limit = Math.min(200, parsed);
      }
      const sessionId = c.req.query("sessionId")?.trim() || undefined;
      const result = ctx.services.memoryConsolidator.listConsolidations({
        limit,
        sessionId,
      });
      return c.json(result);
    } catch (err) {
      const mapped = handleMemoryError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  // 7. POST /api/v1/knowledge/memory/consolidate
  app.post("/api/v1/knowledge/memory/consolidate", async (c) => {
    try {
      const rawBody = await c.req.json();
      const input = ConsolidateRequestSchema.parse(rawBody);
      const run = await ctx.services.memoryConsolidator.consolidateSession({
        sessionId: input.sessionId,
        triggerReason: input.reason ?? "manual",
        manual: true,
      });
      return c.json({ run });
    } catch (err) {
      const mapped = handleMemoryError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  // 8. POST /api/v1/knowledge/memory/gc
  app.post("/api/v1/knowledge/memory/gc", async (c) => {
    try {
      let rawBody: unknown = {};
      const text = await c.req.text();
      if (text.trim().length > 0) {
        rawBody = JSON.parse(text);
      }
      const input = MemoryGcRequestSchema.parse(rawBody);
      const result = await ctx.services.memoryConsolidator.runMemoryGc({
        dryRun: input.dryRun,
      });
      return c.json(result);
    } catch (err) {
      const mapped = handleMemoryError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  // 9. POST /api/v1/knowledge/memory/corroborate
  app.post("/api/v1/knowledge/memory/corroborate", async (c) => {
    try {
      const rawBody = await c.req.json();
      const input = CorroborateCardRequestSchema.parse(rawBody);
      const result = await ctx.services.memory.corroborateCard(input);
      return c.json(result);
    } catch (err) {
      const mapped = handleMemoryError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  // ============================================================================
  // Volatile Live State Boards REST API (`/api/v1/knowledge/state-boards*`)
  // ============================================================================

  // 10. GET /api/v1/knowledge/state-boards
  app.get("/api/v1/knowledge/state-boards", (c) => {
    try {
      const rawScope = (c.req.query("scope") ?? "all").trim();
      let scope: "all" | MemoryCardScope = "all";
      if (rawScope !== "all") {
        const parsed = MemoryCardScopeSchema.safeParse(rawScope);
        if (!parsed.success) {
          return c.json(
            { error: "VALIDATION_ERROR", message: `Invalid scope: "${rawScope}"` },
            400,
          );
        }
        scope = parsed.data;
      }
      const scopeId = c.req.query("scopeId")?.trim() || undefined;
      const projectId = c.req.query("projectId")?.trim() || undefined;
      const packId = c.req.query("packId")?.trim() || undefined;
      const botId = c.req.query("botId")?.trim() || undefined;
      const includeExpired = c.req.query("includeExpired") === "true";

      const result = ctx.services.stateBoards.listBoards({
        scope,
        scopeId,
        projectId,
        packId,
        botId,
        includeExpired,
      });
      return c.json(result);
    } catch (err) {
      const mapped = handleMemoryError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  // 11. GET /api/v1/knowledge/state-boards/board
  app.get("/api/v1/knowledge/state-boards/board", (c) => {
    try {
      const rawScope = c.req.query("scope")?.trim() ?? "";
      const key = c.req.query("key")?.trim() ?? "";
      const parsedScope = MemoryCardScopeSchema.safeParse(rawScope);
      if (!parsedScope.success) {
        return c.json(
          { error: "VALIDATION_ERROR", message: `Invalid scope: "${rawScope}"` },
          400,
        );
      }
      if (!key) {
        return c.json({ error: "VALIDATION_ERROR", message: "key query param is required" }, 400);
      }
      const scopeId = c.req.query("scopeId")?.trim() || undefined;
      const projectId = c.req.query("projectId")?.trim() || undefined;
      const packId = c.req.query("packId")?.trim() || undefined;
      const botId = c.req.query("botId")?.trim() || undefined;
      const includeExpired = c.req.query("includeExpired") === "true";

      const board = ctx.services.stateBoards.getBoard({
        scope: parsedScope.data,
        scopeId,
        projectId,
        packId,
        botId,
        key,
        includeExpired,
      });
      if (!board) {
        return c.json(
          {
            error: "STATE_BOARD_NOT_FOUND",
            message: `Live state board not found: ${parsedScope.data}/${key}`,
          },
          404,
        );
      }
      return c.json({ board });
    } catch (err) {
      const mapped = handleMemoryError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  // 12. PUT /api/v1/knowledge/state-boards/board
  app.put("/api/v1/knowledge/state-boards/board", async (c) => {
    try {
      const rawBody = await c.req.json();
      const input = LiveStateBoardUpsertInputSchema.parse(rawBody);
      const board = ctx.services.stateBoards.upsertBoard(input);
      return c.json({ board });
    } catch (err) {
      const mapped = handleMemoryError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  // 13. DELETE /api/v1/knowledge/state-boards/board
  app.delete("/api/v1/knowledge/state-boards/board", (c) => {
    try {
      const rawScope = c.req.query("scope")?.trim() ?? "";
      const key = c.req.query("key")?.trim() ?? "";
      const parsedScope = MemoryCardScopeSchema.safeParse(rawScope);
      if (!parsedScope.success) {
        return c.json(
          { error: "VALIDATION_ERROR", message: `Invalid scope: "${rawScope}"` },
          400,
        );
      }
      if (!key) {
        return c.json({ error: "VALIDATION_ERROR", message: "key query param is required" }, 400);
      }
      const scopeId = c.req.query("scopeId")?.trim() || undefined;
      const projectId = c.req.query("projectId")?.trim() || undefined;
      const packId = c.req.query("packId")?.trim() || undefined;
      const botId = c.req.query("botId")?.trim() || undefined;

      const result = ctx.services.stateBoards.deleteBoard({
        scope: parsedScope.data,
        scopeId,
        projectId,
        packId,
        botId,
        key,
      });
      return c.json(result);
    } catch (err) {
      const mapped = handleMemoryError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  // 14. GET /api/v1/knowledge/seeds
  app.get("/api/v1/knowledge/seeds", (c) => {
    try {
      const rawStatus = (c.req.query("status") ?? "all").trim();
      let status: "all" | SkillSeedStatus = "all";
      if (rawStatus !== "all") {
        const parsed = SkillSeedStatusSchema.safeParse(rawStatus);
        if (!parsed.success) {
          return c.json(
            { error: "VALIDATION_ERROR", message: `Invalid seed status: "${rawStatus}"` },
            400,
          );
        }
        status = parsed.data;
      }
      const botId = c.req.query("botId")?.trim() || undefined;
      const projectId = c.req.query("projectId")?.trim() || undefined;
      const rawLimit = c.req.query("limit")?.trim();
      let limit = 50;
      if (rawLimit) {
        const parsed = Number.parseInt(rawLimit, 10);
        if (!Number.isFinite(parsed) || parsed < 1) {
          return c.json(
            { error: "VALIDATION_ERROR", message: `Invalid limit: "${rawLimit}"` },
            400,
          );
        }
        limit = Math.min(200, parsed);
      }
      const seeds = ctx.orchestrator.listSkillSeeds({
        status,
        botId,
        projectId,
        limit,
      });
      return c.json({ seeds });
    } catch (err) {
      const mapped = handleMemoryError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });
}
