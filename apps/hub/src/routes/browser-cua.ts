import type { Hono } from "hono";
import { sanitizeTakeoverUrl } from "@nous/channel-sdk";
import { GuardrailError } from "@nous/core-engine";
import { redactSecrets } from "@nous/knowledge";
import {
  BrowserActionParamsSchema,
  BrowserCloseTabParamsSchema,
  BrowserFocusTabParamsSchema,
  BrowserLeaseRequestSchema,
  BrowserListProfilesParamsSchema,
  BrowserListTabsParamsSchema,
  BrowserNavigateParamsSchema,
  BrowserProfileMetaUpsertSchema,
  BrowserSsoProbeParamsSchema,
  BrowserTakeoverCancelInputSchema,
  BrowserTakeoverCompleteInputSchema,
  type BrowserListProfilesResult,
  type BrowserListTabsResult,
  type BrowserTakeoverRecord,
} from "@nous/protocol";
import {
  assertHttpOrHttpsUrl,
  CreateBrowserTakeoverRestBodySchema,
  mergeBrowserProfilesWithMeta,
  TakeoverStatusFilterQuerySchema,
} from "../browser-takeover-helpers.js";
import type { HubContext } from "../context.js";
import {
  classifyBrowserRpcError,
  normalizeBrowserAllowedDomains,
  unwrapAcquiredBrowserLease,
} from "../utils/browser-lease-registry.js";

export function registerBrowserCuaRoutes(app: Hono, ctx: HubContext): void {
  // ---------- Phase 3 / v0.7.3 Parts B4 & C: Browser Engine Leases, Takeovers, Profiles, Tabs, SSO Probes ----------

  app.get("/api/v1/browser/takeovers", (c) => {
    const rawStatus = c.req.query("status");
    let statusFilter: "open" | "all" | BrowserTakeoverRecord["status"] = "open";
    if (rawStatus !== undefined && rawStatus.trim().length > 0) {
      const parsedStatus = TakeoverStatusFilterQuerySchema.safeParse(rawStatus.trim());
      if (!parsedStatus.success) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: `Invalid status query parameter: "${rawStatus}"`,
          },
          400,
        );
      }
      statusFilter = parsedStatus.data;
    }
    const rawLimit = c.req.query("limit");
    let limit: number | undefined;
    if (rawLimit !== undefined && rawLimit.trim().length > 0) {
      const n = Number(rawLimit);
      if (!Number.isInteger(n) || n < 1 || n > 1000) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: "limit query parameter must be an integer between 1 and 1000",
          },
          400,
        );
      }
      limit = n;
    }
    const sessionId = c.req.query("sessionId")?.trim() || undefined;
    const nodeId = c.req.query("nodeId")?.trim() || undefined;
    const profileId = c.req.query("profileId")?.trim() || undefined;

    const takeovers = ctx.orchestrator
      .listBrowserTakeovers({
        status: statusFilter,
        ...(sessionId ? { sessionId } : {}),
        ...(nodeId ? { nodeId } : {}),
        ...(profileId ? { profileId } : {}),
        ...(limit !== undefined ? { limit } : {}),
      })
      .map((rec) => ctx.services.browser.enrichBrowserTakeover(rec));

    return c.json({ takeovers });
  });

  app.post("/api/v1/browser/takeovers", async (c) => {
    try {
      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch (parseErr) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
          },
          400,
        );
      }
      const parsed = CreateBrowserTakeoverRestBodySchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parsed.error.issues
              .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
              .join("; "),
          },
          400,
        );
      }
      const body = parsed.data;
      const sess = ctx.orchestrator.getSession(body.sessionId);
      if (!sess) {
        return c.json(
          { error: "SESSION_NOT_FOUND", message: `Unknown session: ${body.sessionId}` },
          404,
        );
      }

      const trackedLease = body.leaseId
        ? ctx.browserLeases.get(body.leaseId)
        : ctx.browserLeases
            .listBySession(body.sessionId)
            .find(
              (l) =>
                l.profileId === body.profileId && (!body.nodeId || l.nodeId === body.nodeId),
            );
      if (trackedLease && trackedLease.sessionId !== body.sessionId) {
        return c.json(
          {
            error: "BROWSER_LEASE_FORBIDDEN",
            message: `Browser lease "${trackedLease.leaseId}" does not belong to session "${body.sessionId}"`,
          },
          403,
        );
      }

      const targetNodeId = body.nodeId ?? trackedLease?.nodeId ?? sess.nodeId;
      const effectiveLeaseId = body.leaseId ?? trackedLease?.leaseId;
      const rawHint = body.hintUrl ?? trackedLease?.url;
      const redactedHintUrl = rawHint
        ? (sanitizeTakeoverUrl(rawHint) ?? redactSecrets(rawHint))
        : undefined;
      const safeCheckUrl = body.checkUrl
        ? (sanitizeTakeoverUrl(body.checkUrl) ?? body.checkUrl)
        : undefined;
      const reason = redactSecrets(body.reason?.trim() || "Human initiated browser takeover");

      const takeover = ctx.orchestrator.createBrowserTakeover({
        sessionId: body.sessionId,
        botId: sess.botId,
        nodeId: targetNodeId,
        profileId: body.profileId,
        ...(effectiveLeaseId ? { leaseId: effectiveLeaseId } : {}),
        ...(body.tabLabel ? { tabLabel: body.tabLabel } : {}),
        origin: body.origin,
        reason,
        ...(redactedHintUrl ? { hintUrl: redactedHintUrl } : {}),
        ...(safeCheckUrl ? { checkUrl: safeCheckUrl } : {}),
        ...(body.loginUrlPattern ? { loginUrlPattern: body.loginUrlPattern } : {}),
      });

      if (effectiveLeaseId) {
        ctx.pausedLeases.set(effectiveLeaseId, {
          takeoverId: takeover.id,
          sessionId: body.sessionId,
          nodeId: targetNodeId,
          profileId: body.profileId,
          pausedAt: Date.now(),
        });
        if (ctx.nodeBridge.isNodeConnected(targetNodeId)) {
          await ctx.nodeBridge
            .callNodeRpc(
              targetNodeId,
              "browser.pause_lease",
              { leaseId: effectiveLeaseId, takeoverId: takeover.id },
              { priority: "control", timeoutMs: 10_000 },
            )
            .catch(() => undefined);
        }
      }

      if (takeover.origin === "human_interrupt") {
        const existingLock = ctx.services.browser.getActiveInteractiveProfileLock(
          targetNodeId,
          body.profileId,
        );
        ctx.services.browser.acquireInteractiveProfileLock({
          viewerId: existingLock?.viewerId ?? `takeover:${takeover.id}`,
          nodeId: targetNodeId,
          profileId: body.profileId,
          sessionId: body.sessionId,
          takeoverId: takeover.id,
          ...(effectiveLeaseId ? { leaseId: effectiveLeaseId } : {}),
          ...(body.tabLabel ? { tabLabel: body.tabLabel } : {}),
        });
      }

      if (safeCheckUrl !== undefined || body.loginUrlPattern !== undefined) {
        try {
          ctx.orchestrator.upsertBrowserProfileMeta(targetNodeId, body.profileId, {
            ...(safeCheckUrl !== undefined ? { checkUrl: safeCheckUrl } : {}),
            ...(body.loginUrlPattern !== undefined ? { loginUrlPattern: body.loginUrlPattern } : {}),
          });
        } catch {
          // Non-fatal metadata upsert
        }
      }

      ctx.services.browser.broadcastBrowserTakeoversUpdated("created", takeover);
      return c.json({ takeover: ctx.services.browser.enrichBrowserTakeover(takeover) }, 201);
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status = err.code.endsWith("_NOT_FOUND") ? 404 : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      throw err;
    }
  });

  app.post("/api/v1/browser/takeovers/:id/claim", (c) => {
    const id = c.req.param("id");
    const takeover = ctx.orchestrator.markBrowserTakeoverInProgress(id);
    if (!takeover) {
      return c.json(
        { error: "TAKEOVER_NOT_FOUND", message: `Unknown browser takeover: ${id}` },
        404,
      );
    }
    ctx.services.browser.broadcastBrowserTakeoversUpdated("claimed", takeover);
    return c.json({ takeover: ctx.services.browser.enrichBrowserTakeover(takeover) });
  });

  app.post("/api/v1/browser/takeovers/:id/complete", async (c) => {
    try {
      const id = c.req.param("id");
      const rawText = await c.req.text();
      let rawBody: unknown = {};
      if (rawText.trim().length > 0) {
        try {
          rawBody = JSON.parse(rawText);
        } catch (parseErr) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
            },
            400,
          );
        }
      }
      const parsed = BrowserTakeoverCompleteInputSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parsed.error.issues
              .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
              .join("; "),
          },
          400,
        );
      }
      const body = parsed.data;
      const outcome = await ctx.services.browser.completeOrCancelBrowserTakeover({
        takeoverId: id,
        decision: "complete",
        resolvedBy: "owner:web",
        ...(body.note !== undefined ? { note: body.note } : {}),
        ...(body.runSsoProbe !== undefined ? { runSsoProbe: body.runSsoProbe } : {}),
        ...(body.checkUrl !== undefined ? { checkUrl: body.checkUrl } : {}),
        ...(body.loginUrlPattern !== undefined ? { loginUrlPattern: body.loginUrlPattern } : {}),
      });
      return c.json(outcome);
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status =
          err.code === "TAKEOVER_NOT_FOUND"
            ? 404
            : err.code === "TAKEOVER_ALREADY_RESOLVED"
              ? 409
              : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      throw err;
    }
  });

  app.post("/api/v1/browser/takeovers/:id/cancel", async (c) => {
    try {
      const id = c.req.param("id");
      const rawText = await c.req.text();
      let rawBody: unknown = {};
      if (rawText.trim().length > 0) {
        try {
          rawBody = JSON.parse(rawText);
        } catch (parseErr) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
            },
            400,
          );
        }
      }
      const parsed = BrowserTakeoverCancelInputSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parsed.error.issues
              .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
              .join("; "),
          },
          400,
        );
      }
      const outcome = await ctx.services.browser.completeOrCancelBrowserTakeover({
        takeoverId: id,
        decision: "cancel",
        resolvedBy: "owner:web",
        ...(parsed.data.reason !== undefined ? { note: parsed.data.reason } : {}),
      });
      return c.json(outcome);
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status =
          err.code === "TAKEOVER_NOT_FOUND"
            ? 404
            : err.code === "TAKEOVER_ALREADY_RESOLVED"
              ? 409
              : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      throw err;
    }
  });

  app.get("/api/v1/nodes/:nodeId/browser/profiles", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      const includeSizeRaw = c.req.query("includeSize");
      let includeSize = false;
      if (includeSizeRaw !== undefined) {
        const norm = includeSizeRaw.trim().toLowerCase();
        if (norm === "true" || norm === "1") {
          includeSize = true;
        } else if (norm === "false" || norm === "0") {
          includeSize = false;
        } else {
          return c.json(
            { error: "INVALID_REQUEST", message: "includeSize query param must be true or false" },
            400,
          );
        }
      }
      const params = BrowserListProfilesParamsSchema.parse({ includeSize });
      const res = await ctx.nodeBridge.callNodeRpc<BrowserListProfilesResult>(
        nodeId,
        "browser.list_profiles",
        params,
        { timeoutMs: 30_000 },
      );
      const metas = ctx.orchestrator.listBrowserProfilesMeta(nodeId);
      const mergedProfiles = mergeBrowserProfilesWithMeta({
        profiles: Array.isArray(res?.profiles) ? res.profiles : [],
        metas,
        pausedLeases: ctx.pausedLeases,
        isStreamActive: (profileId) => ctx.browserStream.hasActiveBrowserStream(nodeId, profileId),
      });
      return c.json({ profiles: mergedProfiles });
    } catch (err) {
      const mapped = classifyBrowserRpcError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.put("/api/v1/nodes/:nodeId/browser/profiles/:profileId/meta", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      const profileId = c.req.param("profileId");
      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch (parseErr) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
          },
          400,
        );
      }
      const parsed = BrowserProfileMetaUpsertSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parsed.error.issues
              .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
              .join("; "),
          },
          400,
        );
      }
      if (typeof parsed.data.checkUrl === "string") {
        assertHttpOrHttpsUrl(parsed.data.checkUrl, "checkUrl");
      }
      const meta = ctx.orchestrator.upsertBrowserProfileMeta(nodeId, profileId, parsed.data);
      return c.json({ meta });
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      const mapped = classifyBrowserRpcError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.get("/api/v1/nodes/:nodeId/browser/profiles/:profileId/tabs", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      const profileId = c.req.param("profileId");
      const parsed = BrowserListTabsParamsSchema.safeParse({ profileId });
      if (!parsed.success) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parsed.error.issues
              .map((issue) => `${issue.path.join(".") || "profileId"}: ${issue.message}`)
              .join("; "),
          },
          400,
        );
      }
      const res = await ctx.nodeBridge.callNodeRpc<BrowserListTabsResult>(
        nodeId,
        "browser.list_tabs",
        parsed.data,
        { timeoutMs: 30_000 },
      );
      const enrichedTabs = Array.isArray(res?.tabs)
        ? res.tabs.map((tab) => ({
            ...tab,
            paused: Boolean(tab.paused || (tab.leaseId && ctx.pausedLeases.has(tab.leaseId))),
          }))
        : [];
      return c.json({ ...res, tabs: enrichedTabs });
    } catch (err) {
      const mapped = classifyBrowserRpcError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/nodes/:nodeId/browser/tabs/focus", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch (parseErr) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
          },
          400,
        );
      }
      const parsed = BrowserFocusTabParamsSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parsed.error.issues
              .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
              .join("; "),
          },
          400,
        );
      }
      const res = await ctx.nodeBridge.callNodeRpc(nodeId, "browser.focus_tab", parsed.data, {
        priority: "control",
        timeoutMs: 20_000,
      });
      return c.json(res);
    } catch (err) {
      const mapped = classifyBrowserRpcError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/nodes/:nodeId/browser/tabs/close", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch (parseErr) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
          },
          400,
        );
      }
      const parsed = BrowserCloseTabParamsSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parsed.error.issues
              .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
              .join("; "),
          },
          400,
        );
      }
      const res = await ctx.nodeBridge.callNodeRpc<{
        profileId?: string;
        target?: string;
        closed?: boolean;
        releasedLeaseId?: string;
      }>(nodeId, "browser.close_tab", parsed.data, {
        priority: "control",
        timeoutMs: 20_000,
      });
      if (typeof res?.releasedLeaseId === "string" && res.releasedLeaseId.trim().length > 0) {
        ctx.browserLeases.delete(res.releasedLeaseId);
        ctx.pausedLeases.delete(res.releasedLeaseId);
      }
      return c.json(res);
    } catch (err) {
      const mapped = classifyBrowserRpcError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/nodes/:nodeId/browser/navigate", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch (parseErr) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
          },
          400,
        );
      }
      const parsed = BrowserNavigateParamsSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parsed.error.issues
              .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
              .join("; "),
          },
          400,
        );
      }
      const body = parsed.data;
      if (body.action === "open" && body.url) {
        assertHttpOrHttpsUrl(body.url, "url");
      }
      const res = await ctx.nodeBridge.callNodeRpc(nodeId, "browser.navigate", body, {
        priority: "control",
        timeoutMs: 30_000,
      });
      if (body.leaseId) {
        ctx.browserLeases.touch(
          body.leaseId,
          body.action === "open" && body.url ? { url: body.url } : undefined,
        );
      }
      return c.json(res);
    } catch (err) {
      const mapped = classifyBrowserRpcError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/nodes/:nodeId/browser/lease", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch (parseErr) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
          },
          400,
        );
      }
      const parsed = BrowserLeaseRequestSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parsed.error.issues
              .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
              .join("; "),
          },
          400,
        );
      }
      const body = parsed.data;
      const res = await ctx.nodeBridge.callNodeRpc<Record<string, unknown>>(
        nodeId,
        "browser.acquire",
        body,
        { timeoutMs: 45_000 },
      );
      const lease = unwrapAcquiredBrowserLease(res);
      if (lease) {
        ctx.browserLeases.register({
          leaseId: lease.leaseId,
          nodeId,
          profileId: lease.profileId ?? body.profileId,
          sessionId: lease.sessionId ?? body.sessionId,
          allowedDomains: normalizeBrowserAllowedDomains(body.allowedDomains),
          ephemeral: body.ephemeral === true,
          lastUsedAt: lease.lastUsedAt ?? lease.createdAt ?? Date.now(),
          source: "api",
          tabIndex: lease.tabIndex,
          targetId: lease.targetId,
          url: lease.url ?? body.initialUrl,
        });
      }
      return c.json(res, 201);
    } catch (err) {
      const mapped = classifyBrowserRpcError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/nodes/:nodeId/browser/action", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch (parseErr) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
          },
          400,
        );
      }
      const parsed = BrowserActionParamsSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parsed.error.issues
              .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
              .join("; "),
          },
          400,
        );
      }
      const body = parsed.data;
      if (body.action === "script" && (!body.script || body.script.trim().length === 0)) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: "browser.action with action 'script' requires non-empty `script`",
          },
          400,
        );
      }
      if (body.action === "extract" && !body.extract?.selector) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: "browser.action with action 'extract' requires `extract.selector`",
          },
          400,
        );
      }
      const rpcTimeoutMs =
        body.action === "script"
          ? Math.max(45_000, (body.timeoutMs ?? 25_000) + 15_000)
          : 45_000;
      const rawRes = await ctx.nodeBridge.callNodeRpc<Record<string, unknown>>(
        nodeId,
        "browser.action",
        body,
        { timeoutMs: rpcTimeoutMs },
      );
      const summaryUrl =
        rawRes?.stateSummary &&
        typeof rawRes.stateSummary === "object" &&
        typeof (rawRes.stateSummary as { currentUrl?: unknown }).currentUrl === "string"
          ? (rawRes.stateSummary as { currentUrl: string }).currentUrl
          : undefined;
      const navigatedUrl =
        body.action === "open"
          ? typeof body.target === "string"
            ? body.target
            : typeof body.value === "string"
              ? body.value
              : undefined
          : summaryUrl;
      const tracked = ctx.browserLeases.touch(
        body.leaseId,
        navigatedUrl !== undefined ? { url: navigatedUrl } : undefined,
      );
      const reqBaseUrl = ctx.resolveRequestBaseUrl({
        host: c.req.header("host"),
        xForwardedProto: c.req.header("x-forwarded-proto"),
      });
      const materialized = ctx.services.browser.materializeBrowserActionResult(rawRes, {
        sessionId: tracked?.sessionId,
        baseUrl: reqBaseUrl,
      });
      return c.json(materialized);
    } catch (err) {
      const mapped = classifyBrowserRpcError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.delete("/api/v1/nodes/:nodeId/browser/lease/:leaseId", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      const leaseId = c.req.param("leaseId");
      ctx.browserLeases.delete(leaseId);
      ctx.pausedLeases.delete(leaseId);
      const res = await ctx.nodeBridge.callNodeRpc(
        nodeId,
        "browser.release",
        { leaseId },
        { timeoutMs: 15_000 },
      );
      return c.json(res);
    } catch (err) {
      const mapped = classifyBrowserRpcError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/nodes/:nodeId/browser/sso-probe", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch (parseErr) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
          },
          400,
        );
      }
      const parsed = BrowserSsoProbeParamsSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parsed.error.issues
              .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
              .join("; "),
          },
          400,
        );
      }
      const res = await ctx.nodeBridge.callNodeRpc(nodeId, "browser.sso_probe", parsed.data, {
        timeoutMs: 45_000,
      });
      ctx.services.browser.persistSsoProbeMeta(nodeId, parsed.data.profileId, res, {
        checkUrl: parsed.data.checkUrl,
        loginUrlPattern: parsed.data.loginUrlPattern,
      });
      return c.json(res);
    } catch (err) {
      const mapped = classifyBrowserRpcError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });
}
