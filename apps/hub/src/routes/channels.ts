import type { Hono } from "hono";
import type { ChannelBindingRecord } from "@nous/core-engine";
import { redactSecrets } from "@nous/knowledge";
import {
  ChannelAdapterStatusSummarySchema,
  ChannelBindingRebindRequestSchema,
  ChannelBindingsListResponseSchema,
  ChannelBindingSummarySchema,
  ChannelConfigPatchSchema,
  ChannelConfigStateSchema,
  ChannelListResponseSchema,
  ChannelTestPingRequestSchema,
  ChannelTestPingResponseSchema,
  SessionChannelBindingsResponseSchema,
  type ChannelBindingMetaScalar,
  type ChannelBindingSummary,
} from "@nous/protocol";
import type { HubContext } from "../context.js";

const SECRET_META_KEY_RE =
  /(secret|token|password|passwd|pwd|cookie|auth|authorization|bearer|api[_-]?key|hmac|credential|private[_-]?key|jwt|session[_-]?key|access[_-]?key|signing[_-]?key)/i;

const MAX_META_SUMMARY_KEYS = 16;
const MAX_META_SUMMARY_STRING_LEN = 120;

/**
 * Produces a strictly sanitized, non-secret scalar summary from `channel_bindings.meta`.
 * Any key resembling credentials/tokens/secrets is unconditionally dropped and all
 * string values pass through `redactSecrets()`.
 */
export function sanitizeChannelBindingMeta(
  meta: Record<string, unknown> | null | undefined,
): Record<string, ChannelBindingMetaScalar> {
  const out: Record<string, ChannelBindingMetaScalar> = {};
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    return out;
  }

  const pushScalar = (key: string, val: unknown): void => {
    if (Object.keys(out).length >= MAX_META_SUMMARY_KEYS) return;
    if (SECRET_META_KEY_RE.test(key)) return;
    if (val === null) {
      out[key] = null;
      return;
    }
    if (typeof val === "boolean") {
      out[key] = val;
      return;
    }
    if (typeof val === "number" && Number.isFinite(val)) {
      out[key] = val;
      return;
    }
    if (typeof val === "string") {
      const cleaned = redactSecrets(val).replace(/[\r\n]+/g, " ").trim();
      out[key] = cleaned.slice(0, MAX_META_SUMMARY_STRING_LEN);
    }
  };

  for (const [k, v] of Object.entries(meta)) {
    if (Object.keys(out).length >= MAX_META_SUMMARY_KEYS) break;
    if (SECRET_META_KEY_RE.test(k)) continue;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      // Flatten safe nested scalar hints (e.g. channelMeta.chatType) with strict key filtering
      for (const [subKey, subVal] of Object.entries(v as Record<string, unknown>)) {
        if (SECRET_META_KEY_RE.test(subKey)) continue;
        const compositeKey = k === "channelMeta" ? subKey : `${k}.${subKey}`;
        pushScalar(compositeKey, subVal);
      }
      continue;
    }
    pushScalar(k, v);
  }
  return out;
}

function toChannelBindingSummary(
  ctx: HubContext,
  record: ChannelBindingRecord,
): ChannelBindingSummary {
  const sess = ctx.orchestrator.getSession(record.sessionId);
  return ChannelBindingSummarySchema.parse({
    channelId: record.channelId,
    conversationKey: record.externalKey,
    sessionId: record.sessionId,
    botId: sess?.botId ?? null,
    updatedAt: record.updatedAt,
    metaSummary: sanitizeChannelBindingMeta(record.meta),
  });
}

function formatZodIssues(issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>): string {
  return issues
    .map((issue) => `${issue.path.map(String).join(".") || "body"}: ${issue.message}`)
    .join("; ");
}

function broadcastChannelsUpdated(
  ctx: HubContext,
  action: string,
  extra?: Record<string, unknown>,
): void {
  ctx.broadcastUi({
    scope: "durable",
    event: {
      kind: "channels_updated",
      payload: {
        action,
        ...(extra ?? {}),
      },
      createdAt: Date.now(),
    },
  });
}

export function registerChannelRoutes(app: Hono, ctx: HubContext): void {
  // List all registered IM channel adapters with sanitized live health, binding counts, and runtime config
  app.get("/api/v1/channels", (c) => {
    const allBindings = ctx.orchestrator.listAllChannelBindings();
    const bindingCountByChannel = new Map<string, number>();
    for (const b of allBindings) {
      bindingCountByChannel.set(b.channelId, (bindingCountByChannel.get(b.channelId) ?? 0) + 1);
    }

    const rawStatuses = ctx.channels.getAdapterStatuses(bindingCountByChannel);
    const sanitizedChannels = rawStatuses.map((status) =>
      ChannelAdapterStatusSummarySchema.parse({
        ...status,
        lastError: status.lastError ? redactSecrets(status.lastError) : null,
      }),
    );

    const config = ChannelConfigStateSchema.parse({
      nonOwnerMode: ctx.channels.getNonOwnerMode(),
      defaultBotId: ctx.defaultBotId ?? ctx.channels.getDefaultBotId() ?? null,
    });

    return c.json(
      ChannelListResponseSchema.parse({
        channels: sanitizedChannels,
        config,
        totalBindings: allBindings.length,
      }),
    );
  });

  // Live-update channel nonOwnerMode and default Bot routing without Hub restart
  app.patch("/api/v1/channels/config", async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch (err) {
      return c.json(
        {
          error: "INVALID_REQUEST",
          message: err instanceof Error ? err.message : "Invalid JSON request body",
        },
        400,
      );
    }

    const parsed = ChannelConfigPatchSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        { error: "INVALID_REQUEST", message: formatZodIssues(parsed.error.issues) },
        400,
      );
    }

    let resolvedDefaultBotId: string | null | undefined = undefined;
    if (parsed.data.defaultBotId !== undefined) {
      if (parsed.data.defaultBotId === null) {
        resolvedDefaultBotId = null;
      } else {
        const bot = ctx.orchestrator.getBotByNameOrId(parsed.data.defaultBotId);
        if (!bot) {
          return c.json(
            {
              error: "BOT_NOT_FOUND",
              message: `Bot not found: ${parsed.data.defaultBotId}`,
            },
            404,
          );
        }
        resolvedDefaultBotId = bot.id;
      }
    }

    if (parsed.data.nonOwnerMode !== undefined) {
      ctx.channels.setNonOwnerMode(parsed.data.nonOwnerMode);
    }
    if (resolvedDefaultBotId !== undefined) {
      ctx.setDefaultBotId(resolvedDefaultBotId);
    }

    const nextConfig = ChannelConfigStateSchema.parse({
      nonOwnerMode: ctx.channels.getNonOwnerMode(),
      defaultBotId: ctx.defaultBotId ?? ctx.channels.getDefaultBotId() ?? null,
    });

    broadcastChannelsUpdated(ctx, "config_updated", { config: nextConfig });
    return c.json({ ok: true, config: nextConfig });
  });

  // List external conversation -> session bindings for a specific channel
  app.get("/api/v1/channels/:channelId/bindings", (c) => {
    const channelId = c.req.param("channelId");
    const records = ctx.orchestrator.listChannelBindingsByChannel(channelId);
    const bindings = records.map((rec) => toChannelBindingSummary(ctx, rec));
    return c.json(
      ChannelBindingsListResponseSchema.parse({
        channelId,
        bindings,
      }),
    );
  });

  // Rebind an external conversationKey on a channel to a different existing Nous session
  app.put("/api/v1/channels/:channelId/bindings", async (c) => {
    const channelId = c.req.param("channelId");
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch (err) {
      return c.json(
        {
          error: "INVALID_REQUEST",
          message: err instanceof Error ? err.message : "Invalid JSON request body",
        },
        400,
      );
    }

    const parsed = ChannelBindingRebindRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        { error: "INVALID_REQUEST", message: formatZodIssues(parsed.error.issues) },
        400,
      );
    }

    const session = ctx.orchestrator.getSession(parsed.data.sessionId);
    if (!session) {
      return c.json(
        {
          error: "SESSION_NOT_FOUND",
          message: `Session not found: ${parsed.data.sessionId}`,
        },
        404,
      );
    }

    const existing = ctx.orchestrator.getChannelBinding(channelId, parsed.data.conversationKey);
    const nextMeta: Record<string, unknown> = {
      ...(existing?.meta ?? {}),
      conversationKey:
        typeof existing?.meta?.conversationKey === "string"
          ? existing.meta.conversationKey
          : parsed.data.conversationKey,
    };
    const updated = ctx.orchestrator.upsertChannelBinding(
      channelId,
      parsed.data.conversationKey,
      session.id,
      nextMeta,
    );

    const adapter = ctx.channels.getAdapter(channelId);
    adapter?.hydrateBindings?.(ctx.orchestrator.listChannelBindingsByChannel(channelId));

    const summary = toChannelBindingSummary(ctx, updated);
    broadcastChannelsUpdated(ctx, "binding_rebound", {
      channelId,
      conversationKey: summary.conversationKey,
      sessionId: summary.sessionId,
    });
    return c.json({ ok: true, binding: summary });
  });

  // Unbind an external conversationKey so the next inbound message starts a fresh session
  app.delete("/api/v1/channels/:channelId/bindings/:conversationKey", (c) => {
    const channelId = c.req.param("channelId");
    const conversationKey = c.req.param("conversationKey");
    const deleted = ctx.orchestrator.deleteChannelBinding(channelId, conversationKey);
    if (!deleted) {
      return c.json(
        {
          error: "CHANNEL_BINDING_NOT_FOUND",
          message: `Channel binding not found for channel "${channelId}" and conversationKey "${conversationKey}"`,
        },
        404,
      );
    }

    const adapter = ctx.channels.getAdapter(channelId);
    adapter?.hydrateBindings?.(ctx.orchestrator.listChannelBindingsByChannel(channelId));

    broadcastChannelsUpdated(ctx, "binding_unbound", { channelId, conversationKey });
    return c.json({ ok: true, deleted: true, channelId, conversationKey });
  });

  // Owner-only connectivity test ping through a registered channel adapter
  app.post("/api/v1/channels/:channelId/test", async (c) => {
    const auth = ctx.resolveControlAuth(
      {
        authorization: c.req.header("authorization"),
        cookie: c.req.header("cookie"),
        internalRelaySecret: c.req.header("x-nous-relay-internal-secret"),
        internalRelayPeerId: c.req.header("x-nous-relay-peer-id"),
        internalRelayDeviceId: c.req.header("x-nous-relay-device-id"),
      },
      c.req.query("token"),
    );
    if (!auth.authorized || (auth.kind !== "admin" && !auth.scopes.includes("admin"))) {
      return c.json(
        {
          error: "OWNER_ONLY",
          message: "Channel test ping requires Hub owner/admin authorization",
        },
        403,
      );
    }

    const channelId = c.req.param("channelId");
    const adapter = ctx.channels.getAdapter(channelId);
    if (!adapter) {
      return c.json(
        {
          error: "CHANNEL_NOT_FOUND",
          message: `Channel adapter "${channelId}" is not registered`,
        },
        404,
      );
    }

    let rawBody: unknown = {};
    const rawText = await c.req.text();
    if (rawText.trim().length > 0) {
      try {
        rawBody = JSON.parse(rawText);
      } catch (err) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: err instanceof Error ? err.message : "Invalid JSON request body",
          },
          400,
        );
      }
    }

    const parsed = ChannelTestPingRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        { error: "INVALID_REQUEST", message: formatZodIssues(parsed.error.issues) },
        400,
      );
    }

    try {
      const outcome = await ctx.channels.sendTestMessage(channelId, parsed.data);
      if (!outcome.supported) {
        return c.json(
          {
            error: "NOT_SUPPORTED",
            message: `Channel adapter "${channelId}" does not implement sendTestMessage`,
          },
          501,
        );
      }
      return c.json(
        ChannelTestPingResponseSchema.parse({
          ok: outcome.ok,
          channelId,
          ...(outcome.externalMessageId ? { externalMessageId: outcome.externalMessageId } : {}),
          ...(outcome.targetChatId ?? parsed.data.targetChatId
            ? { targetChatId: outcome.targetChatId ?? parsed.data.targetChatId }
            : {}),
          ...(outcome.message ? { message: redactSecrets(outcome.message) } : {}),
        }),
      );
    } catch (err) {
      return c.json(
        {
          error: "CHANNEL_TEST_FAILED",
          message: redactSecrets(err instanceof Error ? err.message : String(err)),
        },
        502,
      );
    }
  });

  // List sanitized IM channel bindings attached to a specific Nous session (used by Inspector pill)
  app.get("/api/v1/sessions/:id/channel-bindings", (c) => {
    const sessionId = c.req.param("id");
    const session = ctx.orchestrator.getSession(sessionId);
    if (!session) {
      return c.json(
        { error: "SESSION_NOT_FOUND", message: `Session not found: ${sessionId}` },
        404,
      );
    }
    const records = ctx.orchestrator.listChannelBindingsBySession(sessionId);
    const bindings = records.map((rec) => toChannelBindingSummary(ctx, rec));
    return c.json(
      SessionChannelBindingsResponseSchema.parse({
        sessionId,
        bindings,
      }),
    );
  });
}
