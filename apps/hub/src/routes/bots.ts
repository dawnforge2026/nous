import type { Hono } from "hono";
import { CoreOrchestrator, GuardrailError } from "@nous/core-engine";
import {
  ApprovalRulesConfigSchema,
  McpServerConfigSchema,
  McpServerProbeRequestSchema,
} from "@nous/protocol";
import type { HubContext } from "../context.js";
import {
  hydrateMaskedMcpServer,
  hydrateMaskedMcpServers,
  probeMcpServer,
  sanitizeBotForApiResponse,
} from "../utils/mcp-servers.js";

export function registerBotRoutes(app: Hono, ctx: HubContext): void {
  app.get("/api/v1/bots", (c) =>
    c.json({ bots: ctx.orchestrator.listBots().map((bot) => sanitizeBotForApiResponse(bot)) }),
  );

  app.post("/api/v1/bots", async (c) => {
    try {
      const body = (await c.req.json()) as Parameters<CoreOrchestrator["createBot"]>[0];
      const bot = ctx.orchestrator.createBot(body);
      return c.json({ bot: sanitizeBotForApiResponse(bot) }, 201);
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      if (err instanceof Error && err.name === "ZodError") {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.patch("/api/v1/bots/:id", async (c) => {
    try {
      const botRef = c.req.param("id");
      const rawBody = (await c.req.json()) as Parameters<CoreOrchestrator["updateBot"]>[1];
      const existing = ctx.orchestrator.getBotByNameOrId(botRef);
      if (!existing) {
        return c.json({ error: "BOT_NOT_FOUND", message: `Unknown bot: ${botRef}` }, 404);
      }
      let nextBody = rawBody;
      if (Array.isArray(rawBody?.mcpServers)) {
        const parsedIncoming = rawBody.mcpServers.map((srv) => McpServerConfigSchema.parse(srv));
        nextBody = {
          ...rawBody,
          mcpServers: hydrateMaskedMcpServers(parsedIncoming, existing.mcpServers),
        };
      }
      const bot = ctx.orchestrator.updateBot(existing.id, nextBody);
      if (!bot) {
        return c.json({ error: "BOT_NOT_FOUND", message: `Unknown bot: ${botRef}` }, 404);
      }
      return c.json({ bot: sanitizeBotForApiResponse(bot) });
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/bots/:id/mcp-servers/probe", async (c) => {
    try {
      const botRef = c.req.param("id");
      const bot = ctx.orchestrator.getBotByNameOrId(botRef);
      if (!bot) {
        return c.json({ error: "BOT_NOT_FOUND", message: `Unknown bot: ${botRef}` }, 404);
      }
      const raw = (await c.req.json()) as unknown;
      const parsed = McpServerProbeRequestSchema.parse(raw);

      let targetServer;
      if ("serverName" in parsed) {
        const match = bot.mcpServers.find(
          (s) => s.name.trim().toLowerCase() === parsed.serverName.trim().toLowerCase(),
        );
        if (!match) {
          return c.json(
            {
              error: "MCP_SERVER_NOT_FOUND",
              message: `Unknown MCP server "${parsed.serverName}" on bot "${bot.name}"`,
            },
            404,
          );
        }
        targetServer = match;
      } else {
        targetServer = hydrateMaskedMcpServer(parsed.server, bot.mcpServers);
      }

      const result = await probeMcpServer(targetServer, {
        nodeOnline: ctx.nodeBridge.isNodeConnected(bot.defaultNodeId),
        targetNodeId: bot.defaultNodeId,
      });
      return c.json(result);
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ ok: false, error: err.code, message: err.message }, 400);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ ok: false, error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.get("/api/v1/bots/:id/approval-rules", (c) => {
    const botRef = c.req.param("id");
    const bot = ctx.orchestrator.getBotByNameOrId(botRef);
    if (!bot) {
      return c.json({ error: "BOT_NOT_FOUND", message: `Unknown bot: ${botRef}` }, 404);
    }
    return c.json({
      botId: bot.id,
      approvalRules: bot.approvalRules ?? ApprovalRulesConfigSchema.parse({}),
    });
  });

  app.post("/api/v1/bots/:id/approval-rules", async (c) => {
    try {
      const botRef = c.req.param("id");
      const raw = (await c.req.json()) as Record<string, unknown>;
      const rulesPayload =
        raw && typeof raw === "object" && "approvalRules" in raw
          ? raw.approvalRules
          : raw;
      const bot = ctx.orchestrator.updateBot(botRef, {
        approvalRules:
          rulesPayload === null
            ? null
            : ApprovalRulesConfigSchema.parse(rulesPayload ?? {}),
      });
      if (!bot) {
        return c.json({ error: "BOT_NOT_FOUND", message: `Unknown bot: ${botRef}` }, 404);
      }
      return c.json({
        ok: true,
        botId: bot.id,
        approvalRules: bot.approvalRules ?? ApprovalRulesConfigSchema.parse({}),
        bot: sanitizeBotForApiResponse(bot),
      });
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.delete("/api/v1/bots/:id", (c) => {
    const botRef = c.req.param("id");
    const existing = ctx.orchestrator.getBotByNameOrId(botRef);
    if (!existing) {
      return c.json({ error: "BOT_NOT_FOUND", message: `Unknown bot: ${botRef}` }, 404);
    }
    // Best-effort cancel any active runs & purge node fencedGenerations before removing bot sessions
    const botSessions = ctx.orchestrator.listSessions().filter((s) => s.botId === existing.id);
    for (const s of botSessions) {
      const active = ctx.orchestrator.getActiveRun(s.id);
      const targetNodeId = active?.nodeId ?? s.nodeId;
      if (ctx.nodeBridge.isNodeConnected(targetNodeId)) {
        ctx.nodeBridge.sendNodeNotification(
          targetNodeId,
          "session.cancel",
          {
            sessionId: s.id,
            ...(active ? { runId: active.runId } : {}),
            newGeneration: (active?.generation ?? s.generation) + 1,
            reason: "bot_deleted",
          },
          "control",
        );
      }
    }
    const res = ctx.orchestrator.deleteBot(existing.id);
    for (const deletedId of res.deletedSessionIds) {
      ctx.services.turnLifecycle.cleanupDeletedSessionMemory(deletedId);
    }
    ctx.services.delegation.wakeAffectedBatchParents(res.affectedBatchParents);
    return c.json({ deleted: res.deleted, botId: res.botId });
  });
}
