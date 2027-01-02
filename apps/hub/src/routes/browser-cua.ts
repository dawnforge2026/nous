import type { Hono } from "hono";
import { sanitizeTakeoverUrl } from "@nous/channel-sdk";
import { GuardrailError } from "@nous/core-engine";
import {
  assertNoSecrets,
  KnowledgeGuardError,
  redactSecrets,
  redactUnknownPayload,
} from "@nous/knowledge";
import {
  BrowserActionParamsSchema,
  BrowserChallengeInfoSchema,
  BrowserCloseTabParamsSchema,
  BrowserEscalateModeParamsSchema,
  BrowserFlowCompileParamsSchema,
  BrowserFlowHealParamsSchema,
  BrowserFlowRunParamsSchema,
  BrowserFlowSchema,
  BrowserFocusTabParamsSchema,
  BrowserFocusWindowParamsSchema,
  BrowserInputModeSchema,
  BrowserLaunchModeSchema,
  BrowserLeaseRequestSchema,
  BrowserListProfilesParamsSchema,
  BrowserListTabsParamsSchema,
  BrowserNavigateParamsSchema,
  BrowserProfileMetaUpsertSchema,
  BrowserSsoProbeParamsSchema,
  BrowserTakeoverCancelInputSchema,
  BrowserTakeoverCompleteInputSchema,
  DEFAULT_BROWSER_DOWNLOAD_TIMEOUT_MS,
  MAX_BROWSER_DOWNLOAD_BYTES,
  type BrowserFlow,
  type BrowserFlowRunResult,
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
      const effectiveLaunchMode = body.launchMode ?? trackedLease?.launchMode;
      const effectiveHandoffKind =
        body.handoffKind ??
        (effectiveLaunchMode === "headed" || effectiveLaunchMode === "attach"
          ? "native_window"
          : "canvas_stream");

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
        handoffKind: effectiveHandoffKind,
        ...(effectiveLaunchMode ? { launchMode: effectiveLaunchMode } : {}),
        ...(body.autoResumeOnClear !== undefined
          ? { autoResumeOnClear: body.autoResumeOnClear }
          : {}),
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
      if (takeover.autoResumeOnClear) {
        ctx.services.browser.startTakeoverAutoClearPoller(takeover);
      }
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

  const EscalateBodySchema = BrowserEscalateModeParamsSchema.omit({ profileId: true });
  app.post("/api/v1/nodes/:nodeId/browser/profiles/:profileId/escalate", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      const profileId = c.req.param("profileId");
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
      const parsedBody = EscalateBodySchema.safeParse(rawBody);
      if (!parsedBody.success) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parsedBody.error.issues
              .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
              .join("; "),
          },
          400,
        );
      }
      const fullParams = BrowserEscalateModeParamsSchema.safeParse({
        ...parsedBody.data,
        profileId,
      });
      if (!fullParams.success) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: fullParams.error.issues
              .map((issue) => `${issue.path.join(".") || "profileId"}: ${issue.message}`)
              .join("; "),
          },
          400,
        );
      }
      const res = await ctx.services.browser.escalateBrowserProfileMode(nodeId, fullParams.data);
      return c.json(res);
    } catch (err) {
      const mapped = classifyBrowserRpcError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  const FocusWindowBodySchema = BrowserFocusWindowParamsSchema.omit({ profileId: true });
  app.post("/api/v1/nodes/:nodeId/browser/profiles/:profileId/focus-window", async (c) => {
    try {
      const nodeId = c.req.param("nodeId");
      const profileId = c.req.param("profileId");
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
      const parsedBody = FocusWindowBodySchema.safeParse(rawBody);
      if (!parsedBody.success) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parsedBody.error.issues
              .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
              .join("; "),
          },
          400,
        );
      }
      const fullParams = BrowserFocusWindowParamsSchema.safeParse({
        ...parsedBody.data,
        profileId,
      });
      if (!fullParams.success) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: fullParams.error.issues
              .map((issue) => `${issue.path.join(".") || "profileId"}: ${issue.message}`)
              .join("; "),
          },
          400,
        );
      }
      const res = await ctx.services.browser.focusBrowserWindow(nodeId, fullParams.data);
      return c.json(res);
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
        ctx.services.browser.stopAutoClearPollersForLease(res.releasedLeaseId);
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
        const summaryObj =
          res?.stateSummary && typeof res.stateSummary === "object" && !Array.isArray(res.stateSummary)
            ? (res.stateSummary as Record<string, unknown>)
            : undefined;
        const summaryLaunch = BrowserLaunchModeSchema.safeParse(summaryObj?.launchMode);
        const summaryInput = BrowserInputModeSchema.safeParse(summaryObj?.inputMode);
        const summaryChallenge = BrowserChallengeInfoSchema.safeParse(summaryObj?.challenge);
        const effectiveLaunchMode =
          lease.launchMode ?? (summaryLaunch.success ? summaryLaunch.data : body.launchMode);
        const effectiveInputMode =
          lease.inputMode ?? (summaryInput.success ? summaryInput.data : body.inputMode);
        const effectiveChallenge =
          lease.challenge ?? (summaryChallenge.success ? summaryChallenge.data : undefined);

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
          ...(effectiveLaunchMode ? { launchMode: effectiveLaunchMode } : {}),
          ...(effectiveInputMode ? { inputMode: effectiveInputMode } : {}),
          ...(effectiveChallenge ? { challenge: effectiveChallenge } : {}),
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
      const rpcPayload: Record<string, unknown> = { ...body };
      if (body.action === "download" && body.materializeArtifact !== false) {
        const effectiveMaxBytes = Math.min(
          body.maxBytes ?? ctx.maxArtifactUploadBytes,
          ctx.maxArtifactUploadBytes,
          MAX_BROWSER_DOWNLOAD_BYTES,
        );
        rpcPayload.maxBytes = Math.max(1, effectiveMaxBytes);
      }
      const rpcTimeoutMs =
        body.action === "download"
          ? Math.max(75_000, (body.timeoutMs ?? DEFAULT_BROWSER_DOWNLOAD_TIMEOUT_MS) + 20_000)
          : body.action === "wait"
            ? Math.max(45_000, (body.timeoutMs ?? 10_000) + 15_000)
            : body.action === "script"
              ? Math.max(45_000, (body.timeoutMs ?? 25_000) + 15_000)
              : 45_000;
      const rawRes = await ctx.nodeBridge.callNodeRpc<Record<string, unknown>>(
        nodeId,
        "browser.action",
        rpcPayload,
        { timeoutMs: rpcTimeoutMs },
      );
      const summaryObj =
        rawRes?.stateSummary &&
        typeof rawRes.stateSummary === "object" &&
        !Array.isArray(rawRes.stateSummary)
          ? (rawRes.stateSummary as Record<string, unknown>)
          : undefined;
      const summaryUrl =
        typeof summaryObj?.currentUrl === "string" ? summaryObj.currentUrl : undefined;
      const summaryLaunch = BrowserLaunchModeSchema.safeParse(summaryObj?.launchMode);
      const summaryInput = BrowserInputModeSchema.safeParse(summaryObj?.inputMode);
      const summaryChallenge = BrowserChallengeInfoSchema.safeParse(summaryObj?.challenge);
      const navigatedUrl =
        body.action === "open"
          ? typeof body.target === "string"
            ? body.target
            : typeof body.value === "string"
              ? body.value
              : undefined
          : summaryUrl;
      const tracked = ctx.browserLeases.touch(body.leaseId, {
        ...(navigatedUrl !== undefined ? { url: navigatedUrl } : {}),
        ...(summaryLaunch.success ? { launchMode: summaryLaunch.data } : {}),
        ...(summaryInput.success ? { inputMode: summaryInput.data } : {}),
        ...(summaryChallenge.success
          ? { challenge: summaryChallenge.data }
          : summaryObj && "challenge" in summaryObj && summaryObj.challenge === undefined
            ? { challenge: null }
            : {}),
      });
      const reqBaseUrl = ctx.resolveRequestBaseUrl({
        host: c.req.header("host"),
        xForwardedProto: c.req.header("x-forwarded-proto"),
      });
      const { payload: materialized } =
        await ctx.services.browser.materializeBrowserActionResultAsync(rawRes, {
          nodeId,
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
      ctx.services.browser.stopAutoClearPollersForLease(leaseId);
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

  // ---------- Browser Automation PR-3: Compiled 0-LLM BrowserFlow REST Endpoints ----------

  const resolveRestFlowExecutionLease = async (
    flow: BrowserFlow,
    body: {
      leaseId?: string;
      nodeId?: string;
      profileId?: string;
      sessionId?: string;
      ephemeral?: boolean;
    },
  ): Promise<
    | { paused: true; response: Record<string, unknown> }
    | { paused: false; leaseId: string; nodeId: string; profileId: string }
  > => {
    const explicitLeaseId = typeof body.leaseId === "string" ? body.leaseId.trim() : "";
    let nodeId = typeof body.nodeId === "string" ? body.nodeId.trim() : "";
    let profileId = typeof body.profileId === "string" ? body.profileId.trim() : "";
    let leaseId = explicitLeaseId;
    let ephemeral = body.ephemeral === true;

    if (leaseId) {
      const tracked = ctx.browserLeases.get(leaseId);
      if (tracked) {
        nodeId = nodeId || tracked.nodeId;
        profileId = profileId || tracked.profileId;
        ephemeral = tracked.ephemeral;
      }
      if (!nodeId) {
        throw new GuardrailError(
          "NODE_REQUIRED",
          `Unable to resolve nodeId for lease "${leaseId}"; pass nodeId explicitly`,
        );
      }
    } else {
      if (!nodeId || !profileId) {
        throw new GuardrailError(
          "INVALID_REQUEST",
          "Either `leaseId` or both `nodeId` and `profileId` are required to run a browser flow",
        );
      }
      if (!ephemeral && ctx.services.browser.getActiveInteractiveProfileLock(nodeId, profileId)) {
        throw new Error(
          `PROFILE_IN_HUMAN_TAKEOVER: Browser profile "${profileId}" on node "${nodeId}" is currently locked for interactive human takeover.`,
        );
      }
      const allowedDomains = normalizeBrowserAllowedDomains(flow.allowedDomains);
      const sessionId =
        typeof body.sessionId === "string" && body.sessionId.trim().length > 0
          ? body.sessionId.trim()
          : `flow-rest-${flow.slug}`;
      const leaseReq = BrowserLeaseRequestSchema.parse({
        profileId,
        sessionId,
        allowedDomains,
        ...(ephemeral ? { ephemeral: true } : {}),
      });
      const acquiredRaw = await ctx.nodeBridge.callNodeRpc<unknown>(
        nodeId,
        "browser.acquire",
        leaseReq,
        { timeoutMs: 45_000 },
      );
      const acquired = unwrapAcquiredBrowserLease(acquiredRaw);
      if (!acquired) {
        throw new Error("Node returned browser.acquire response without leaseId");
      }
      leaseId = acquired.leaseId;
      profileId = acquired.profileId ?? profileId;
      ctx.browserLeases.register({
        leaseId,
        nodeId,
        profileId,
        sessionId: acquired.sessionId ?? sessionId,
        allowedDomains,
        ephemeral,
        lastUsedAt: Date.now(),
        source: "api",
        tabIndex: acquired.tabIndex,
        targetId: acquired.targetId,
        url: acquired.url,
        ...(acquired.launchMode ? { launchMode: acquired.launchMode } : {}),
        ...(acquired.inputMode ? { inputMode: acquired.inputMode } : {}),
        ...(acquired.challenge ? { challenge: acquired.challenge } : {}),
      });
    }

    const pausedEntry = ctx.pausedLeases.get(leaseId);
    if (pausedEntry) {
      return {
        paused: true,
        response: {
          status: "paused",
          paused: true,
          slug: flow.slug,
          version: flow.version,
          stepsExecuted: 0,
          outputs: {},
          takeoverId: pausedEntry.takeoverId,
          leaseId,
          nodeId,
          profileId,
        },
      };
    }
    if (
      !ephemeral &&
      profileId &&
      ctx.services.browser.getActiveInteractiveProfileLock(nodeId, profileId)
    ) {
      throw new Error(
        `PROFILE_IN_HUMAN_TAKEOVER: Browser profile "${profileId}" on node "${nodeId}" is currently locked for interactive human takeover.`,
      );
    }

    return { paused: false, leaseId, nodeId, profileId };
  };

  app.get("/api/v1/browser/flows", (c) => {
    return c.json({ flows: ctx.knowledge.listBrowserFlows() });
  });

  app.post("/api/v1/browser/flows/compile", async (c) => {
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
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        return c.json(
          { error: "INVALID_REQUEST", message: "Request body must be a JSON object" },
          400,
        );
      }
      const body = rawBody as Record<string, unknown>;
      const compileParams = BrowserFlowCompileParamsSchema.parse(body);
      const tracked = ctx.browserLeases.get(compileParams.leaseId);
      const nodeId =
        typeof body.nodeId === "string" && body.nodeId.trim().length > 0
          ? body.nodeId.trim()
          : tracked?.nodeId ?? "";
      if (!nodeId) {
        return c.json(
          {
            error: "NODE_REQUIRED",
            message: `Unable to determine nodeId for lease "${compileParams.leaseId}"; pass nodeId`,
          },
          400,
        );
      }

      const compiled = await ctx.nodeBridge.callNodeRpc<{
        flow: BrowserFlow;
        recordedEntryCount: number;
        compiledStepCount: number;
        skippedUnstableSteps: number;
        parameterizedInputs?: string[];
      }>(nodeId, "browser.flow_compile", compileParams, { timeoutMs: 30_000 });

      const validatedFlow = BrowserFlowSchema.parse(compiled.flow);
      assertNoSecrets(JSON.stringify(validatedFlow));

      if (body.save === true) {
        const commitMessage =
          typeof body.commitMessage === "string" ? body.commitMessage.trim() : undefined;
        const saved = await ctx.knowledge.saveBrowserFlow(validatedFlow, {
          ...(commitMessage ? { commitMessage } : {}),
        });
        return c.json({
          ...compiled,
          flow: saved.flow,
          saved: true,
          path: saved.path,
          commitOid: saved.commitOid,
          changed: saved.changed,
        });
      }

      return c.json({
        ...compiled,
        flow: validatedFlow,
        saved: false,
      });
    } catch (err) {
      if (err instanceof KnowledgeGuardError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      const mapped = classifyBrowserRpcError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.get("/api/v1/browser/flows/:slug", (c) => {
    try {
      const slug = c.req.param("slug");
      const flow = ctx.knowledge.getBrowserFlow(slug);
      if (!flow) {
        return c.json(
          { error: "BROWSER_FLOW_NOT_FOUND", message: `Unknown browser flow: ${slug}` },
          404,
        );
      }
      return c.json({ flow });
    } catch (err) {
      if (err instanceof KnowledgeGuardError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/browser/flows", async (c) => {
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
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        return c.json(
          { error: "INVALID_REQUEST", message: "Request body must be a JSON object" },
          400,
        );
      }
      const body = rawBody as Record<string, unknown>;
      const commitMessage =
        typeof body.commitMessage === "string" ? body.commitMessage.trim() : undefined;
      const flowCandidate =
        body.flow && typeof body.flow === "object" && !Array.isArray(body.flow) ? body.flow : body;
      const validated = BrowserFlowSchema.parse(flowCandidate);
      const saved = await ctx.knowledge.saveBrowserFlow(validated, {
        ...(commitMessage ? { commitMessage } : {}),
      });
      return c.json(saved);
    } catch (err) {
      if (err instanceof KnowledgeGuardError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "INVALID_REQUEST", message: redactSecrets(err.message) }, 400);
      }
      throw err;
    }
  });

  app.delete("/api/v1/browser/flows/:slug", async (c) => {
    try {
      const slug = c.req.param("slug");
      const res = await ctx.knowledge.deleteBrowserFlow(slug);
      return c.json({ ok: true, ...res });
    } catch (err) {
      if (err instanceof KnowledgeGuardError) {
        const status = err.code === "BROWSER_FLOW_NOT_FOUND" ? 404 : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      throw err;
    }
  });

  app.post("/api/v1/browser/flows/:slug/run", async (c) => {
    try {
      const slug = c.req.param("slug");
      const flow = ctx.knowledge.getBrowserFlow(slug);
      if (!flow) {
        return c.json(
          { error: "BROWSER_FLOW_NOT_FOUND", message: `Unknown browser flow: ${slug}` },
          404,
        );
      }
      const rawText = await c.req.text();
      let rawBody: Record<string, unknown> = {};
      if (rawText.trim().length > 0) {
        try {
          const parsed = JSON.parse(rawText);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return c.json(
              { error: "INVALID_REQUEST", message: "Request body must be a JSON object" },
              400,
            );
          }
          rawBody = parsed as Record<string, unknown>;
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

      const resolved = await resolveRestFlowExecutionLease(flow, {
        leaseId: typeof rawBody.leaseId === "string" ? rawBody.leaseId : undefined,
        nodeId: typeof rawBody.nodeId === "string" ? rawBody.nodeId : undefined,
        profileId: typeof rawBody.profileId === "string" ? rawBody.profileId : undefined,
        sessionId: typeof rawBody.sessionId === "string" ? rawBody.sessionId : undefined,
        ephemeral: rawBody.ephemeral === true,
      });
      if (resolved.paused) {
        return c.json(resolved.response);
      }

      const rpcParams = BrowserFlowRunParamsSchema.parse({
        leaseId: resolved.leaseId,
        flow,
        ...(rawBody.inputs !== undefined ? { inputs: rawBody.inputs } : {}),
        ...(rawBody.startStepIndex !== undefined ? { startStepIndex: rawBody.startStepIndex } : {}),
        ...(rawBody.timeoutMs !== undefined ? { timeoutMs: rawBody.timeoutMs } : {}),
        ...(rawBody.finalObserve !== undefined ? { finalObserve: rawBody.finalObserve } : {}),
      });
      const rpcTimeoutMs = Math.max(45_000, rpcParams.timeoutMs + 15_000);
      const rawRes = await ctx.nodeBridge.callNodeRpc<BrowserFlowRunResult>(
        resolved.nodeId,
        "browser.flow_run",
        rpcParams,
        { timeoutMs: rpcTimeoutMs },
      );
      const currentUrl =
        rawRes?.stateSummary && typeof rawRes.stateSummary.currentUrl === "string"
          ? rawRes.stateSummary.currentUrl
          : undefined;
      ctx.browserLeases.touch(resolved.leaseId, currentUrl ? { url: currentUrl } : undefined);
      const reqBaseUrl = ctx.resolveRequestBaseUrl({
        host: c.req.header("host"),
        xForwardedProto: c.req.header("x-forwarded-proto"),
      });
      const materialized = await ctx.services.browser.materializeBrowserFlowResultAsync(rawRes, {
        nodeId: resolved.nodeId,
        baseUrl: reqBaseUrl,
      });
      return c.json({
        ...materialized,
        leaseId: resolved.leaseId,
        nodeId: resolved.nodeId,
        profileId: resolved.profileId,
      });
    } catch (err) {
      if (err instanceof KnowledgeGuardError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      const mapped = classifyBrowserRpcError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/browser/flows/:slug/heal", async (c) => {
    try {
      const slug = c.req.param("slug");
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
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        return c.json(
          { error: "INVALID_REQUEST", message: "Request body must be a JSON object" },
          400,
        );
      }
      const parsed = BrowserFlowHealParamsSchema.parse({
        ...(rawBody as Record<string, unknown>),
        slug,
      });

      const existing = ctx.knowledge.getBrowserFlow(parsed.slug);
      if (!existing) {
        return c.json(
          { error: "BROWSER_FLOW_NOT_FOUND", message: `Unknown browser flow: ${parsed.slug}` },
          404,
        );
      }
      if (parsed.stepIndex >= existing.steps.length) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: `stepIndex ${parsed.stepIndex} out of range for flow "${parsed.slug}" (${existing.steps.length} steps)`,
          },
          400,
        );
      }
      assertNoSecrets(JSON.stringify(parsed.newLocators));

      const patchedSteps = existing.steps.map((step, idx) => {
        if (idx !== parsed.stepIndex) return step;
        if (step.op === "extract" && step.extract) {
          return {
            ...step,
            extract: {
              ...step.extract,
              selector: parsed.newLocators[0]!,
            },
          };
        }
        return {
          ...step,
          locators: [...parsed.newLocators],
        };
      });

      const nextVersion = existing.version + 1;
      const patchedFlow = BrowserFlowSchema.parse({
        ...existing,
        version: nextVersion,
        selfHealCount: existing.selfHealCount + 1,
        lastVerifiedAt: Date.now(),
        steps: patchedSteps,
      });

      const saved = await ctx.knowledge.saveBrowserFlow(patchedFlow, {
        commitMessage:
          parsed.commitMessage?.trim() ||
          `knowledge(browser-flow): heal ${parsed.slug} step #${parsed.stepIndex} (v${nextVersion})`,
      });

      if (!parsed.replayRemaining) {
        return c.json({
          healed: true,
          flow: saved.flow,
          path: saved.path,
          commitOid: saved.commitOid,
          changed: saved.changed,
        });
      }

      const resolved = await resolveRestFlowExecutionLease(saved.flow, {
        leaseId: parsed.leaseId,
        nodeId: parsed.nodeId,
        profileId: parsed.profileId,
      });
      if (resolved.paused) {
        return c.json({
          healed: true,
          flow: saved.flow,
          path: saved.path,
          commitOid: saved.commitOid,
          replay: resolved.response,
        });
      }

      const rpcParams = BrowserFlowRunParamsSchema.parse({
        leaseId: resolved.leaseId,
        flow: saved.flow,
        ...(parsed.inputs !== undefined ? { inputs: parsed.inputs } : {}),
        startStepIndex: parsed.stepIndex,
        ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
        ...(parsed.finalObserve !== undefined ? { finalObserve: parsed.finalObserve } : {}),
      });
      const rpcTimeoutMs = Math.max(45_000, rpcParams.timeoutMs + 15_000);
      const rawRes = await ctx.nodeBridge.callNodeRpc<BrowserFlowRunResult>(
        resolved.nodeId,
        "browser.flow_run",
        rpcParams,
        { timeoutMs: rpcTimeoutMs },
      );
      const currentUrl =
        rawRes?.stateSummary && typeof rawRes.stateSummary.currentUrl === "string"
          ? rawRes.stateSummary.currentUrl
          : undefined;
      ctx.browserLeases.touch(resolved.leaseId, currentUrl ? { url: currentUrl } : undefined);
      const reqBaseUrl = ctx.resolveRequestBaseUrl({
        host: c.req.header("host"),
        xForwardedProto: c.req.header("x-forwarded-proto"),
      });
      const materializedReplay = await ctx.services.browser.materializeBrowserFlowResultAsync(
        rawRes,
        {
          nodeId: resolved.nodeId,
          baseUrl: reqBaseUrl,
        },
      );
      return c.json({
        healed: true,
        flow: saved.flow,
        path: saved.path,
        commitOid: saved.commitOid,
        replay: {
          ...materializedReplay,
          leaseId: resolved.leaseId,
          nodeId: resolved.nodeId,
          profileId: resolved.profileId,
        },
      });
    } catch (err) {
      if (err instanceof KnowledgeGuardError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      const mapped = classifyBrowserRpcError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });
}
