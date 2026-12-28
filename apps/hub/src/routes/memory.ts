import type { Hono } from "hono";
import { GuardrailError } from "@nous/core-engine";
import { KnowledgeGuardError } from "@nous/knowledge";
import {
  MemoryCardCategorySchema,
  MemoryCardPromoteInputSchema,
  MemoryCardScopeSchema,
  MemoryCardUpsertInputSchema,
  type MemoryCardCategory,
  type MemoryCardScope,
} from "@nous/protocol";
import type { HubContext } from "../context.js";

function handleMemoryError(err: unknown) {
  if (err instanceof KnowledgeGuardError) {
    const status = err.code === "MEMORY_CARD_NOT_FOUND" ? 404 : 400;
    return { status, body: { error: err.code, message: err.message } } as const;
  }
  if (err instanceof GuardrailError) {
    const status = err.code.endsWith("_NOT_FOUND") ? 404 : 400;
    return { status, body: { error: err.code, message: err.message } } as const;
  }
  if (err instanceof SyntaxError || (err instanceof Error && err.name === "ZodError")) {
    return { status: 400, body: { error: "VALIDATION_ERROR", message: err.message } } as const;
  }
  return null;
}

/**
 * Registers the 5 pinned Bounded State Memory REST endpoints under `/api/v1/knowledge/memory*`:
 * 1. `GET    /api/v1/knowledge/memory`
 * 2. `GET    /api/v1/knowledge/memory/card`
 * 3. `PUT    /api/v1/knowledge/memory/card`
 * 4. `DELETE /api/v1/knowledge/memory/card`
 * 5. `POST   /api/v1/knowledge/memory/promote`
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
      const botId = c.req.query("botId")?.trim() || undefined;
      const includeExpired = c.req.query("includeExpired") === "true";

      const result = ctx.services.memory.listCards({
        scope,
        projectId,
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
      const key = c.req.query("key")?.trim() ?? "";
      const projectId = c.req.query("projectId")?.trim() || undefined;
      const botId = c.req.query("botId")?.trim() || undefined;

      const parsedScope = MemoryCardScopeSchema.safeParse(rawScope);
      if (!parsedScope.success) {
        return c.json(
          { error: "VALIDATION_ERROR", message: `Invalid scope: "${rawScope}"` },
          400,
        );
      }
      const parsedCategory = MemoryCardCategorySchema.safeParse(rawCategory);
      if (!parsedCategory.success) {
        return c.json(
          { error: "VALIDATION_ERROR", message: `Invalid category: "${rawCategory}"` },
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
      const key = c.req.query("key")?.trim() ?? "";
      const projectId = c.req.query("projectId")?.trim() || undefined;
      const botId = c.req.query("botId")?.trim() || undefined;
      const reason = c.req.query("reason")?.trim() || undefined;

      const parsedScope = MemoryCardScopeSchema.safeParse(rawScope);
      if (!parsedScope.success) {
        return c.json(
          { error: "VALIDATION_ERROR", message: `Invalid scope: "${rawScope}"` },
          400,
        );
      }
      const parsedCategory = MemoryCardCategorySchema.safeParse(rawCategory);
      if (!parsedCategory.success) {
        return c.json(
          { error: "VALIDATION_ERROR", message: `Invalid category: "${rawCategory}"` },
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
}
