import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";
import type { Hono } from "hono";
import { z } from "zod";
import { GuardrailError, type SessionRecord } from "@nous/core-engine";
import type { ControlAuthResult, HubContext } from "../context.js";
import {
  INTERNAL_RELAY_DEVICE_HEADER,
  INTERNAL_RELAY_PEER_HEADER,
  INTERNAL_RELAY_SECRET_HEADER,
} from "../services/relay-tunnel.js";
import {
  INLINE_SAFE_ARTIFACT_MIMES,
  INLINE_SAFE_AUDIO_MIMES,
  INLINE_SAFE_VIDEO_ARTIFACT_MIMES,
  normalizeMimeBase,
  parseJsonObjectBody,
  parseSingleByteRange,
  resolveMediaStreamChunkBytes,
  sanitizeDownloadFilename,
  STATIC_MIME,
} from "../utils/http-helpers.js";

const ArtifactRefreshUrlsBodySchema = z.object({
  artifactIds: z.array(z.string()).optional(),
});
import {
  compareSemver,
  HUB_VERSION,
  parseSafeUpdateEndpointUrl,
} from "../utils/updates.js";
import { WebBundleLimitError } from "../web-bundle.js";

const MOBILE_WORKSTREAM_BRIEF_MAX_CHARS = 512;

export interface MobilePlanSummary {
  completed: number;
  total: number;
}

export type MobileTrimmedSessionRecord<T extends SessionRecord = SessionRecord> = T & {
  planSummary: MobilePlanSummary | null;
};

export function trimSessionForMobile<T extends SessionRecord>(
  session: T,
): MobileTrimmedSessionRecord<T> {
  const priorCompleted = Math.max(0, session.latestPlan?.priorCompletedCount ?? 0);
  const currentEntries = session.latestPlan?.entries ?? [];
  const total = priorCompleted + currentEntries.length;
  const completed =
    priorCompleted + currentEntries.filter((entry) => entry.status === "completed").length;
  return {
    ...session,
    continuityBrief: null,
    latestPlan: null,
    planSummary: total > 0 ? { completed, total } : null,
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
  const sessionPendingApprovals = ctx.orchestrator.listPendingApprovals(100).map((a) => ({
    ...a,
    expiresAt: a.expiresAt ?? a.createdAt + ctx.approvalTimeoutMs,
  }));
  const pluginPendingApprovals = ctx.services.plugins.listPendingActionApprovals();
  const pendingApprovals = [...sessionPendingApprovals, ...pluginPendingApprovals].sort(
    (a, b) => b.createdAt - a.createdAt,
  );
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
  const actionableCount =
    pendingApprovals.length +
    pendingDecisions.length +
    pendingDrafts.length +
    pendingTakeovers.length +
    pendingTerminalAttention.length +
    failedJobs.length;
  return {
    generatedAt: Date.now(),
    pendingApprovals,
    pendingDecisions,
    pendingDrafts,
    pendingTakeovers,
    pendingTerminalAttention,
    offlineNodes,
    failedJobs,
    actionableCount,
    totalCount: actionableCount + offlineNodes.length,
  };
}

function isClientStreamAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; code?: string; message?: string };
  if (e.name === "AbortError") return true;
  if (
    e.code === "ERR_STREAM_PREMATURE_CLOSE" ||
    e.code === "ECONNRESET" ||
    e.code === "EPIPE" ||
    e.code === "ABORT_ERR"
  ) {
    return true;
  }
  const msg = (e.message ?? "").toLowerCase();
  return (
    msg.includes("aborted") ||
    msg.includes("premature close") ||
    msg.includes("socket hang up") ||
    msg.includes("terminated")
  );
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

  app.post("/api/v1/web-bundle/refresh", (c) => {
    try {
      const manifest = ctx.webBundles.refreshManifest();
      const updatedAt = Date.now();
      const bundleId = manifest.available ? manifest.bundleId : null;
      ctx.broadcastUi({
        scope: "durable",
        event: {
          kind: "web_bundle_updated",
          payload: {
            bundleId,
            updatedAt,
          },
          createdAt: updatedAt,
        },
      });
      c.header("Cache-Control", "no-store");
      return c.json(
        {
          ok: true,
          available: manifest.available,
          bundleId,
          updatedAt,
        },
        200,
      );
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
    const listedSessions = ctx.orchestrator.listSessions();
    const activeSessionIds = listedSessions
      .filter(
        (s) =>
          s.status === "running" ||
          s.status === "awaiting_approval" ||
          s.status === "checkpointing",
      )
      .map((s) => s.id);
    const activeStarts = ctx.orchestrator.getActiveTurnStartedAtMap(activeSessionIds);
    const rawSessions = listedSessions.map((s) => {
      const merged = ctx.services.turnLifecycle.mergeLiveSessionUsage(s);
      const startedAt = activeStarts.get(s.id);
      return startedAt !== undefined ? { ...merged, activeTurnStartedAt: startedAt } : merged;
    });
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
    const rooms = ctx.orchestrator.listCollabRooms({ status: "active", limit: 100 });
    const activeRoomCount = rooms.length;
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
    const hubName = ctx.hubDisplayName?.trim() || `Nous (${ctx.profileName})`;
    const hubFingerprint = ctx.cloudPortAllowed
      ? (ctx.cloudPort.getStatus().hubFingerprint ?? null)
      : null;
    return c.json({
      authenticated: true,
      hubName,
      profileName: ctx.profileName,
      hubInstanceId: ctx.hubInstanceId,
      hubFingerprint,
      webBundleId,
      latestSyncSeq,
      networkBoundary: ctx.networkBoundary,
      nodes,
      bots,
      sessions,
      projects,
      workstreams,
      rooms,
      activeRoomCount,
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
      } catch (err) {
        if (c.req.raw.signal.aborted || isClientStreamAbortError(err)) {
          return c.json(
            {
              error: "UPLOAD_ABORTED",
              message: "Client aborted artifact upload",
            },
            408,
          );
        }
        throw err;
      } finally {
        reader.releaseLock();
      }
    }
    if (c.req.raw.signal.aborted) {
      return c.json(
        {
          error: "UPLOAD_ABORTED",
          message: "Client aborted artifact upload",
        },
        408,
      );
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
    const relativeDownloadPath = `/api/v1/artifacts/${encodeURIComponent(meta.id)}?token=${encodeURIComponent(token)}`;
    const publicArtifact = {
      id: meta.id,
      sessionId: meta.sessionId,
      mimeType: meta.mimeType,
      byteSize: meta.byteSize,
      sha256: meta.sha256,
      expiresAt: meta.expiresAt,
      createdAt: meta.createdAt,
    };
    return c.json(
      {
        artifact: publicArtifact,
        token,
        relativeDownloadPath,
        downloadUrl: `${reqBaseUrl}${relativeDownloadPath}`,
      },
      201,
    );
  });

  // Protected single-artifact fresh signed URL endpoint (for cross-origin Tauri <img> self-healing)
  app.get("/api/v1/artifacts/:id/sign", (c) => {
    const id = c.req.param("id");
    const stored = ctx.artifacts.getMeta(id);
    if (!stored) return c.json({ error: "NOT_FOUND" }, 404);
    const token = ctx.artifacts.signToken(stored.id);
    const reqBaseUrl = ctx.resolveRequestBaseUrl({
      host: c.req.header("host"),
      xForwardedProto: c.req.header("x-forwarded-proto"),
    });
    const relativeDownloadPath = `/api/v1/artifacts/${encodeURIComponent(stored.id)}?token=${encodeURIComponent(token)}`;
    return c.json({
      artifactId: stored.id,
      mime: stored.mimeType,
      byteSize: stored.byteSize,
      sha256: stored.sha256,
      token,
      relativeDownloadPath,
      downloadUrl: `${reqBaseUrl}${relativeDownloadPath}`,
    });
  });

  // Protected batch artifact fresh signed URL endpoint (bounded to 50 IDs)
  app.post("/api/v1/artifacts/refresh-urls", async (c) => {
    const parsedObj = await parseJsonObjectBody(c, { allowEmpty: true });
    if (!parsedObj.ok) return parsedObj.response;
    const validated = ArtifactRefreshUrlsBodySchema.safeParse(parsedObj.value);
    if (!validated.success) {
      return c.json(
        {
          error: "VALIDATION_ERROR",
          message: validated.error.issues
            .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
            .join("; "),
        },
        400,
      );
    }
    const rawIds = validated.data.artifactIds ?? [];
    const reqBaseUrl = ctx.resolveRequestBaseUrl({
      host: c.req.header("host"),
      xForwardedProto: c.req.header("x-forwarded-proto"),
    });
    const urls: Record<
      string,
      {
        artifactId: string;
        mime: string;
        byteSize: number;
        sha256: string;
        token: string;
        relativeDownloadPath: string;
        downloadUrl: string;
      } | null
    > = {};
    for (const raw of rawIds.slice(0, 50)) {
      if (typeof raw !== "string") continue;
      const id = raw.trim();
      if (!id) continue;
      const stored = ctx.artifacts.getMeta(id);
      if (!stored) {
        urls[id] = null;
        continue;
      }
      const token = ctx.artifacts.signToken(stored.id);
      const relativeDownloadPath = `/api/v1/artifacts/${encodeURIComponent(stored.id)}?token=${encodeURIComponent(token)}`;
      urls[id] = {
        artifactId: stored.id,
        mime: stored.mimeType,
        byteSize: stored.byteSize,
        sha256: stored.sha256,
        token,
        relativeDownloadPath,
        downloadUrl: `${reqBaseUrl}${relativeDownloadPath}`,
      };
    }
    return c.json({ urls });
  });

  app.on(["GET", "HEAD"], "/api/v1/artifacts/:id", (c) => {
    const id = c.req.param("id");
    const token = c.req.query("token") ?? "";
    const hasValidSignedToken = Boolean(token) && ctx.artifacts.verifyToken(id, token);
    const contextControlAuth = c.get("controlAuth" as never) as ControlAuthResult | undefined;
    const hasControlAuth =
      !hasValidSignedToken &&
      (Boolean(contextControlAuth?.authorized) ||
        ctx.isControlRequestAuthorized({
          authorization: c.req.header("authorization"),
          cookie: c.req.header("cookie"),
          internalRelaySecret: c.req.header(INTERNAL_RELAY_SECRET_HEADER),
          internalRelayPeerId: c.req.header(INTERNAL_RELAY_PEER_HEADER),
          internalRelayDeviceId: c.req.header(INTERNAL_RELAY_DEVICE_HEADER),
        }));
    if (!hasValidSignedToken && !hasControlAuth) {
      return c.json({ error: "UNAUTHORIZED" }, 401);
    }
    const found = ctx.artifacts.readBytes(id);
    if (!found) return c.json({ error: "NOT_FOUND" }, 404);

    // [BE-P0-4] Anti-XSS / Anti-SVG artifact serving:
    // Always enforce nosniff + zero-script sandbox CSP; allow `inline` ONLY for raster image
    // and safe video whitelists (never SVG/HTML/JS/PDF). Honor `?download=1` as forced attachment.
    const baseMime = normalizeMimeBase(found.meta.mimeType);
    const isInlineSafeImage = INLINE_SAFE_ARTIFACT_MIMES.has(baseMime);
    const isInlineSafeVideo = INLINE_SAFE_VIDEO_ARTIFACT_MIMES.has(baseMime);
    const isStreamableMedia = isInlineSafeVideo || INLINE_SAFE_AUDIO_MIMES.has(baseMime);
    const forceDownload = c.req.query("download") === "1";
    const isInlineAllowed = !forceDownload && (isInlineSafeImage || isInlineSafeVideo);
    const safeFallbackName = sanitizeDownloadFilename(found.meta.id, "artifact") + ".bin";
    const safeDownloadName = sanitizeDownloadFilename(c.req.query("filename"), safeFallbackName);
    const totalBytes = found.data.byteLength;
    const isHead = c.req.method === "HEAD";
    const isRelayRequest = Boolean(
      ctx.isTrustedRelayRequest?.({
        internalRelaySecret: c.req.header(INTERNAL_RELAY_SECRET_HEADER),
        internalRelayPeerId: c.req.header(INTERNAL_RELAY_PEER_HEADER),
      }),
    );
    const maxMediaChunkWindow = resolveMediaStreamChunkBytes({
      isRelay: isRelayRequest,
      relayOverrideBytes: ctx.relayMediaStreamChunkBytes,
      directOverrideBytes: ctx.directMediaStreamChunkBytes,
    });
    const capMediaWindow = isStreamableMedia && !forceDownload;

    const headers: Record<string, string> = {
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "accept-ranges": "bytes",
      "content-type": isInlineSafeImage || isInlineSafeVideo ? baseMime : "application/octet-stream",
      "content-disposition": isInlineAllowed
        ? "inline"
        : `attachment; filename="${safeDownloadName}"`,
    };

    const parsedRange = parseSingleByteRange(c.req.header("range"), totalBytes);
    if (parsedRange.kind === "unsatisfiable") {
      return new Response(null, {
        status: 416,
        headers: {
          "x-content-type-options": "nosniff",
          "content-security-policy": "default-src 'none'; sandbox",
          "accept-ranges": "bytes",
          "content-range": `bytes */${totalBytes}`,
        },
      });
    }

    if (parsedRange.kind === "valid") {
      const windowEnd = capMediaWindow
        ? Math.min(parsedRange.end, parsedRange.start + maxMediaChunkWindow - 1)
        : parsedRange.end;
      const slice = found.data.subarray(parsedRange.start, windowEnd + 1);
      return new Response(isHead ? null : new Uint8Array(slice), {
        status: 206,
        headers: {
          ...headers,
          "content-range": `bytes ${parsedRange.start}-${windowEnd}/${totalBytes}`,
          "content-length": String(slice.byteLength),
        },
      });
    }

    // Unranged inline media GET larger than a single window: return capped 206 Partial Content
    // so browsers / WKWebView continue with bounded Range requests and never hit 16 MiB Relay limits.
    if (capMediaWindow && !isHead && totalBytes > maxMediaChunkWindow) {
      const windowEnd = maxMediaChunkWindow - 1;
      const slice = found.data.subarray(0, maxMediaChunkWindow);
      return new Response(new Uint8Array(slice), {
        status: 206,
        headers: {
          ...headers,
          "content-range": `bytes 0-${windowEnd}/${totalBytes}`,
          "content-length": String(slice.byteLength),
        },
      });
    }

    return new Response(isHead ? null : new Uint8Array(found.data), {
      status: 200,
      headers: {
        ...headers,
        "content-length": String(totalBytes),
      },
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
