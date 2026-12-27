import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";
import type { Hono } from "hono";
import { GuardrailError, type SessionRecord } from "@nous/core-engine";
import type { HubContext } from "../context.js";
import {
  INLINE_SAFE_ARTIFACT_MIMES,
  normalizeMimeBase,
  sanitizeDownloadFilename,
  STATIC_MIME,
} from "../utils/http-helpers.js";
import {
  compareSemver,
  HUB_VERSION,
  parseSafeUpdateEndpointUrl,
} from "../utils/updates.js";
import { WebBundleLimitError } from "../web-bundle.js";

const MOBILE_WORKSTREAM_BRIEF_MAX_CHARS = 512;

export function trimSessionForMobile(session: SessionRecord): SessionRecord {
  return {
    ...session,
    continuityBrief: null,
    latestPlan: null,
  };
}

export function trimWorkstreamForMobile<T extends { briefMd: string; closureSummary?: string | null }>(
  ws: T,
): T {
  return {
    ...ws,
    briefMd:
      ws.briefMd.length > MOBILE_WORKSTREAM_BRIEF_MAX_CHARS
        ? `${ws.briefMd.slice(0, MOBILE_WORKSTREAM_BRIEF_MAX_CHARS)}…`
        : ws.briefMd,
    ...(ws.closureSummary && ws.closureSummary.length > MOBILE_WORKSTREAM_BRIEF_MAX_CHARS
      ? { closureSummary: `${ws.closureSummary.slice(0, MOBILE_WORKSTREAM_BRIEF_MAX_CHARS)}…` }
      : {}),
  };
}

// Unified "Needs You" Inbox (L2 approvals + pending decisions + knowledge drafts + browser takeovers + terminal attention + offline nodes + non-dismissed failed jobs)
export function buildInboxPayload(ctx: HubContext) {
  const nodesById = new Map(ctx.orchestrator.listNodes().map((n) => [n.id, n]));
  const pendingApprovals = ctx.orchestrator.listPendingApprovals(100);
  const pendingDecisions = ctx.orchestrator
    .listPendingDecisions({ limit: 100 })
    .map((d) => ctx.services.decisions.enrichDecisionRequest(d));
  const pendingDrafts = ctx.orchestrator
    .listSkillDrafts("proposed")
    .map((d) => ctx.services.knowledge.enrichDraftWithSourceBot(d));
  const pendingTakeovers = ctx.orchestrator
    .listPendingBrowserTakeovers()
    .map((t) => ctx.services.browser.enrichBrowserTakeover(t));
  const pendingTerminalAttention = ctx.orchestrator
    .listTerminalAttention({ status: "open", limit: 100 })
    .map((item) => ({
      ...item,
      nodeName: nodesById.get(item.nodeId)?.name ?? item.nodeId,
    }));
  const offlineNodes = ctx.orchestrator.listOfflineNodesForInbox();
  const failedJobs = ctx.orchestrator.listActiveFailedJobs(200);
  return {
    generatedAt: Date.now(),
    pendingApprovals,
    pendingDecisions,
    pendingDrafts,
    pendingTakeovers,
    pendingTerminalAttention,
    offlineNodes,
    failedJobs,
    totalCount:
      pendingApprovals.length +
      pendingDecisions.length +
      pendingDrafts.length +
      pendingTakeovers.length +
      pendingTerminalAttention.length +
      offlineNodes.length +
      failedJobs.length,
  };
}

export function registerHealthBootstrapRoutes(app: Hono, ctx: HubContext): void {
  app.get("/api/v1/auth/status", (c) => c.json({ authenticated: true }));

  // Authenticated control-plane health & lifecycle telemetry endpoint
  app.get("/api/v1/health", (c) => c.json(ctx.services.lifecycle.buildHealthSnapshot()));

  // Hot-reloadable Web bundle distribution endpoints for Tauri desktop thin shell
  app.get("/api/v1/web-bundle/manifest", (c) => {
    try {
      const manifest = ctx.webBundles.getManifest();
      c.header("Cache-Control", "no-store");
      return c.json(manifest, 200);
    } catch (err) {
      if (err instanceof WebBundleLimitError) {
        return c.json({ error: "WEB_BUNDLE_LIMIT_EXCEEDED", message: err.message }, 500);
      }
      throw err;
    }
  });

  app.get("/api/v1/web-bundle/file", (c) => {
    const relPath = c.req.query("path");
    const result = ctx.webBundles.readFile(relPath);
    if (!result.ok) {
      return c.json({ error: result.error, message: result.message }, result.status);
    }
    return new Response(new Uint8Array(result.bytes), {
      status: 200,
      headers: {
        "content-type": result.mimeType,
        "content-length": String(result.size),
        "x-nous-file-sha256": result.sha256,
        "cache-control": "no-store",
      },
    });
  });

  // Single-RTT Hub bootstrap payload for instant multi-Hub switching & cold boot
  app.get("/api/v1/bootstrap", (c) => {
    const mobileView = c.req.query("view")?.trim().toLowerCase() === "mobile";
    const nodes = ctx.orchestrator.listNodes();
    const bots = ctx.orchestrator.listBots();
    const rawSessions = ctx.orchestrator
      .listSessions()
      .map((s) => ctx.services.turnLifecycle.mergeLiveSessionUsage(s));
    const sessions = mobileView ? rawSessions.map(trimSessionForMobile) : rawSessions;
    const nodesById = new Map(nodes.map((n) => [n.id, n]));
    const projects = ctx.orchestrator.listProjects().map((proj) => {
      const node = nodesById.get(proj.nodeId);
      const projSessions = sessions.filter((s) => s.projectId === proj.id && s.status !== "closed");
      return {
        ...proj,
        nodeName: node?.name ?? proj.nodeId,
        nodePlatform: node?.platform ?? "linux",
        nodeOnline: node?.status === "online",
        activeSessionCount: projSessions.length,
      };
    });
    const rawWorkstreams = ctx.orchestrator.listWorkstreams({ status: "all" });
    const workstreams = mobileView ? rawWorkstreams.map(trimWorkstreamForMobile) : rawWorkstreams;
    const inbox = buildInboxPayload(ctx);
    const { latestSyncSeq } = ctx.orchestrator.getSyncWatermarks();
    let webBundleId: string | null = null;
    try {
      const manifest = ctx.webBundles.getManifest();
      if (manifest.available) {
        webBundleId = manifest.bundleId;
      }
    } catch {
      webBundleId = null;
    }
    return c.json({
      authenticated: true,
      webBundleId,
      latestSyncSeq,
      networkBoundary: ctx.networkBoundary,
      nodes,
      bots,
      sessions,
      projects,
      workstreams,
      inbox,
    });
  });

  app.get("/api/v1/inbox", (c) => c.json(buildInboxPayload(ctx)));
  app.get("/api/v1/needs-you", (c) => c.json(buildInboxPayload(ctx)));

  app.get("/api/v1/providers/models", (c) => {
    return c.json({ providers: ctx.services.turnLifecycle.buildProviderModelCatalog() });
  });

  app.get("/api/v1/updates/latest", async (c) => {
    const force = c.req.query("force") === "1" || c.req.query("force") === "true";
    let endpointUrl: string | null = null;
    try {
      endpointUrl = parseSafeUpdateEndpointUrl(c.req.query("endpoint"));
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      throw err;
    }
    try {
      const latest = await ctx.updater.fetchLatestUpdateManifest(force, endpointUrl);
      return c.json({
        ...latest,
        available: compareSemver(latest.version, HUB_VERSION) > 0,
        checkFailed: false,
        currentVersion: HUB_VERSION,
        latestVersion: latest.version,
      });
    } catch (err) {
      if (err instanceof GuardrailError && err.code === "INVALID_UPDATER_ENDPOINT") {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      return c.json(
        {
          available: false,
          checkFailed: true,
          reason: "offline_or_unreachable",
          currentVersion: HUB_VERSION,
          latestVersion: null,
          message: err instanceof Error ? err.message : String(err),
        },
        200,
      );
    }
  });

  app.get("/api/v1/search", (c) => {
    const q = c.req.query("q") ?? "";
    const limit = Number(c.req.query("limit") ?? 20);
    const rawBotId = c.req.query("botId")?.trim() || undefined;
    const botId = rawBotId
      ? (ctx.orchestrator.getBotByNameOrId(rawBotId)?.id ?? rawBotId)
      : undefined;
    const workstreamId = c.req.query("workstreamId")?.trim() || undefined;
    const includeArchivedParam = c.req.query("includeArchived");
    const includeArchived =
      includeArchivedParam === "false" || includeArchivedParam === "0"
        ? false
        : includeArchivedParam === "true" || includeArchivedParam === "1"
          ? true
          : undefined;
    return c.json({
      hits: ctx.orchestrator.searchHistory(q, limit, {
        ...(botId ? { botId } : {}),
        ...(workstreamId ? { workstreamId } : {}),
        ...(includeArchived !== undefined ? { includeArchived } : {}),
      }),
    });
  });

  app.post("/api/v1/artifacts", async (c) => {
    const maxBytes = ctx.maxArtifactUploadBytes;
    const rawContentLength = c.req.header("content-length");
    if (rawContentLength !== undefined) {
      const declaredLen = Number(rawContentLength);
      if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
        return c.json(
          {
            error: "PAYLOAD_TOO_LARGE",
            message: `Artifact upload exceeds maximum allowed size of ${maxBytes} bytes`,
            maxBytes,
          },
          413,
        );
      }
    }

    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    const bodyStream = c.req.raw.body;
    if (bodyStream) {
      const reader = bodyStream.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => undefined);
            return c.json(
              {
                error: "PAYLOAD_TOO_LARGE",
                message: `Artifact upload exceeds maximum allowed size of ${maxBytes} bytes`,
                maxBytes,
              },
              413,
            );
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
    }
    const buf = chunks.length > 0 ? Buffer.concat(chunks, totalBytes) : Buffer.alloc(0);

    const mimeType = c.req.header("content-type") ?? "application/octet-stream";
    const sessionId = c.req.header("x-session-id");
    const meta = ctx.artifacts.put({ data: buf, mimeType, sessionId });
    const token = ctx.artifacts.signToken(meta.id);
    const reqBaseUrl = ctx.resolveRequestBaseUrl({
      host: c.req.header("host"),
      xForwardedProto: c.req.header("x-forwarded-proto"),
    });
    return c.json(
      {
        artifact: meta,
        token,
        downloadUrl: `${reqBaseUrl}/api/v1/artifacts/${meta.id}?token=${token}`,
      },
      201,
    );
  });

  app.get("/api/v1/artifacts/:id", (c) => {
    const id = c.req.param("id");
    const token = c.req.query("token") ?? "";
    if (!ctx.artifacts.verifyToken(id, token)) {
      return c.json({ error: "UNAUTHORIZED" }, 401);
    }
    const found = ctx.artifacts.readBytes(id);
    if (!found) return c.json({ error: "NOT_FOUND" }, 404);

    // [BE-P0-4] Anti-XSS / Anti-SVG artifact serving:
    // Always enforce nosniff + zero-script sandbox CSP; allow `inline` ONLY for raster image whitelist.
    const baseMime = normalizeMimeBase(found.meta.mimeType);
    const isInlineSafeImage = INLINE_SAFE_ARTIFACT_MIMES.has(baseMime);
    const safeFallbackName = sanitizeDownloadFilename(found.meta.id, "artifact") + ".bin";
    const safeDownloadName = sanitizeDownloadFilename(c.req.query("filename"), safeFallbackName);

    const headers: Record<string, string> = {
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "content-type": isInlineSafeImage ? baseMime : "application/octet-stream",
      "content-disposition": isInlineSafeImage
        ? "inline"
        : `attachment; filename="${safeDownloadName}"`,
    };

    return new Response(new Uint8Array(found.data), {
      status: 200,
      headers,
    });
  });
}

/**
 * Optional built Web PWA static serving catch-all (for `nous all-in-one` / production Hub).
 * MUST be registered LAST after all `/api/v1/*` routes!
 */
export function registerSpaCatchAllRoute(app: Hono, ctx: HubContext): void {
  if (ctx.webDistDir && existsSync(ctx.webDistDir)) {
    const distRoot = ctx.webDistDir;
    app.get("*", (c) => {
      const reqPath = c.req.path === "/" ? "/index.html" : c.req.path;
      const safeRel = normalize(reqPath).replace(/^(\.\.(\/|\\|$))+/, "");
      let candidate = resolve(distRoot, `.${safeRel.startsWith("/") ? safeRel : `/${safeRel}`}`);
      if (
        (candidate !== distRoot && !candidate.startsWith(`${distRoot}${sep}`)) ||
        !existsSync(candidate) ||
        !statSync(candidate).isFile()
      ) {
        candidate = join(distRoot, "index.html");
      }
      if (!existsSync(candidate)) {
        return c.text("Not Found", 404);
      }
      const mime = STATIC_MIME[extname(candidate).toLowerCase()] ?? "application/octet-stream";
      return new Response(new Uint8Array(readFileSync(candidate)), {
        status: 200,
        headers: { "content-type": mime },
      });
    });
  }
}
