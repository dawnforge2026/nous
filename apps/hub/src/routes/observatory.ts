import type { Hono } from "hono";
import { z } from "zod";
import { GuardrailError } from "@nous/core-engine";
import {
  AgentAnomalyKindSchema,
  AgentAnomalyScanInputSchema,
  AgentAnomalySeveritySchema,
  AgentAnomalyStatusSchema,
  AgentAnomalyStatusUpdateInputSchema,
  computeTokenQuadrant,
  TokenQuadrantSchema,
  type ExternalDelegationRecord,
  type FederationPeerConfig,
  type RemoteSubTrace,
  type RemoteSubTraceBot,
  type RemoteSubTraceEdge,
  type TaskTraceResponse,
  type TokenQuadrant,
} from "@nous/protocol";
import type { HubContext } from "../context.js";
import { getAnomalyService } from "../services/anomaly-service.js";
import { federationHttpRequest } from "../services/federation.js";
import { parseJsonObjectBody, parseObservatoryQuery } from "../utils/http-helpers.js";

const ObservatoryCompactBodySchema = z.object({
  olderThanDays: z.number().finite().min(1).max(3650).default(30),
});

export const REMOTE_TRACE_TIMEOUT_MS = 1_500;
export const REMOTE_TRACE_CACHE_TTL_MS = 15_000;
const REMOTE_TRACE_NEGATIVE_CACHE_TTL_MS = 5_000;
const REMOTE_TRACE_MAX_CACHE_ENTRIES = 256;
const REMOTE_TRACE_MAX_UNIQUE_FETCHES = 24;

interface RuntimeFederationPeerEntry {
  config: FederationPeerConfig;
}

interface RuntimeFederationServiceInternal {
  peersById?: Map<string, RuntimeFederationPeerEntry>;
  fetchImpl?: typeof fetch;
  resolvePeerToken?: (peer: FederationPeerConfig) => string | null;
}

interface RemoteTraceCacheEntry {
  value: RemoteSubTrace | null;
  expiresAt: number;
}

const remoteTraceCacheByCtx = new WeakMap<HubContext, Map<string, RemoteTraceCacheEntry>>();
const remoteTraceInFlightByCtx = new WeakMap<HubContext, Map<string, Promise<RemoteSubTrace | null>>>();

function getRemoteTraceCache(ctx: HubContext): Map<string, RemoteTraceCacheEntry> {
  let map = remoteTraceCacheByCtx.get(ctx);
  if (!map) {
    map = new Map<string, RemoteTraceCacheEntry>();
    remoteTraceCacheByCtx.set(ctx, map);
  }
  return map;
}

function getRemoteTraceInFlight(ctx: HubContext): Map<string, Promise<RemoteSubTrace | null>> {
  let map = remoteTraceInFlightByCtx.get(ctx);
  if (!map) {
    map = new Map<string, Promise<RemoteSubTrace | null>>();
    remoteTraceInFlightByCtx.set(ctx, map);
  }
  return map;
}

function normalizeHubUrlBase(rawUrl: string | null | undefined): string {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  try {
    const parsed = new URL(rawUrl.trim());
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${cleanPath}`.toLowerCase();
  } catch {
    return rawUrl.trim().replace(/\/+$/, "").toLowerCase();
  }
}

function resolvePeerAccessForDelegation(
  ctx: HubContext,
  delegation: ExternalDelegationRecord,
): {
  peer: FederationPeerConfig;
  token: string | null;
  fetchImpl?: typeof fetch;
  requestPeerHttp?: (
    peer: FederationPeerConfig,
    peerToken: string | null,
    path: string,
    opts: { method: "GET" | "POST"; headers?: Record<string, string>; body?: string; timeoutMs?: number },
  ) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
} | null {
  const internal = ctx.services.federation as unknown as RuntimeFederationServiceInternal & {
    requestPeerHttp?: (
      peer: FederationPeerConfig,
      peerToken: string | null,
      path: string,
      opts: { method: "GET" | "POST"; headers?: Record<string, string>; body?: string; timeoutMs?: number },
    ) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
  } | undefined;
  if (!internal?.peersById || !(internal.peersById instanceof Map) || internal.peersById.size === 0) {
    return null;
  }

  const wantedUrl = normalizeHubUrlBase(delegation.remoteHubUrl);
  const wantedLabel = delegation.targetHubLabel.trim().toLowerCase();
  const wantedProfile = delegation.targetProfile?.trim().toLowerCase() ?? "";

  let matchedPeer: FederationPeerConfig | null = null;
  if (wantedUrl) {
    for (const entry of internal.peersById.values()) {
      if (entry.config.hubUrl && normalizeHubUrlBase(entry.config.hubUrl) === wantedUrl) {
        matchedPeer = entry.config;
        break;
      }
    }
  }
  if (!matchedPeer && wantedLabel) {
    for (const entry of internal.peersById.values()) {
      const labelMatch = entry.config.label.trim().toLowerCase() === wantedLabel;
      const profileMatch =
        !wantedProfile ||
        (entry.config.targetProfile?.trim().toLowerCase() ?? "") === wantedProfile;
      if (labelMatch && profileMatch) {
        matchedPeer = entry.config;
        break;
      }
    }
  }
  if (!matchedPeer) return null;

  const token =
    typeof internal.resolvePeerToken === "function"
      ? internal.resolvePeerToken(matchedPeer)
      : null;
  if (!matchedPeer.relay && (!token || !token.trim())) return null;

  return {
    peer: matchedPeer,
    token: token?.trim() || null,
    fetchImpl: internal.fetchImpl,
    requestPeerHttp:
      typeof internal.requestPeerHttp === "function"
        ? internal.requestPeerHttp.bind(internal)
        : undefined,
  };
}

function parseSafeQuadrant(raw: unknown): TokenQuadrant {
  const parsed = TokenQuadrantSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    return computeTokenQuadrant({
      inputTokens: typeof obj.grossInput === "number" ? obj.grossInput : 0,
      cachedTokens: typeof obj.cachedInput === "number" ? obj.cachedInput : 0,
      outputTokens: typeof obj.output === "number" ? obj.output : 0,
    });
  }
  return computeTokenQuadrant({ inputTokens: 0, cachedTokens: 0, outputTokens: 0 });
}

function projectRemoteSubTrace(
  raw: unknown,
  remoteSessionId: string,
  targetBotName: string,
  syncedAt: number,
): RemoteSubTrace | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.bots)) return null;

  const rawBots = obj.bots as Array<Record<string, unknown>>;
  const rootSessionId = typeof obj.rootSessionId === "string" ? obj.rootSessionId : "";
  const normalizedTargetBot = targetBotName.trim().toLowerCase();

  let entryBotId: string | null = null;
  for (const b of rawBots) {
    const botId = typeof b.botId === "string" ? b.botId.trim() : "";
    if (!botId) continue;
    const sessions = Array.isArray(b.sessions) ? (b.sessions as Array<Record<string, unknown>>) : [];
    if (sessions.some((s) => typeof s.sessionId === "string" && s.sessionId === remoteSessionId)) {
      entryBotId = botId;
      break;
    }
  }
  if (!entryBotId && rootSessionId) {
    for (const b of rawBots) {
      const botId = typeof b.botId === "string" ? b.botId.trim() : "";
      if (!botId) continue;
      const sessions = Array.isArray(b.sessions) ? (b.sessions as Array<Record<string, unknown>>) : [];
      if (sessions.some((s) => typeof s.sessionId === "string" && s.sessionId === rootSessionId)) {
        entryBotId = botId;
        break;
      }
    }
  }
  if (!entryBotId && normalizedTargetBot) {
    for (const b of rawBots) {
      const botId = typeof b.botId === "string" ? b.botId.trim() : "";
      const name = typeof b.name === "string" ? b.name.trim().toLowerCase() : "";
      if (botId && name === normalizedTargetBot) {
        entryBotId = botId;
        break;
      }
    }
  }

  const bots: RemoteSubTraceBot[] = [];
  for (const b of rawBots) {
    const botId = typeof b.botId === "string" ? b.botId.trim() : "";
    const name = typeof b.name === "string" ? b.name.trim() : botId;
    if (!botId || !name) continue;
    const nodeName =
      typeof b.nodeName === "string" && b.nodeName.trim().length > 0
        ? b.nodeName.trim()
        : typeof b.nodeId === "string" && b.nodeId.trim().length > 0
          ? b.nodeId.trim()
          : undefined;
    const status = typeof b.status === "string" && b.status.trim().length > 0 ? b.status.trim() : "idle";
    const stepCount =
      typeof b.stepCount === "number" && Number.isFinite(b.stepCount)
        ? Math.max(0, Math.trunc(b.stepCount))
        : 0;
    const tokens = parseSafeQuadrant(b.tokens);
    const isEntry = entryBotId ? botId === entryBotId : bots.length === 0;
    bots.push({
      botId,
      name,
      ...(nodeName ? { nodeName } : {}),
      status,
      stepCount,
      tokens,
      ...(isEntry ? { isEntryBot: true } : {}),
    });
  }

  const edges: RemoteSubTraceEdge[] = [];
  const rawEdges = Array.isArray(obj.edges) ? (obj.edges as Array<Record<string, unknown>>) : [];
  for (const e of rawEdges) {
    const fromBotId = typeof e.fromBotId === "string" ? e.fromBotId.trim() : "";
    const toBotId = typeof e.toBotId === "string" ? e.toBotId.trim() : "";
    if (!fromBotId || !toBotId) continue;
    const kind: "delegation" | "fork" = e.kind === "fork" ? "fork" : "delegation";
    const roundCount =
      typeof e.roundCount === "number" && Number.isFinite(e.roundCount)
        ? Math.max(0, Math.trunc(e.roundCount))
        : 1;
    const reportCount =
      typeof e.reportCount === "number" && Number.isFinite(e.reportCount)
        ? Math.max(0, Math.trunc(e.reportCount))
        : undefined;
    edges.push({
      fromBotId,
      toBotId,
      kind,
      roundCount,
      ...(reportCount !== undefined ? { reportCount } : {}),
    });
  }

  const summaryObj =
    obj.summary && typeof obj.summary === "object" ? (obj.summary as Record<string, unknown>) : null;
  let tokens: TokenQuadrant;
  if (summaryObj?.tokens) {
    tokens = parseSafeQuadrant(summaryObj.tokens);
  } else {
    let grossInput = 0;
    let cachedInput = 0;
    let uncachedInput = 0;
    let output = 0;
    let weightedCostUnits = 0;
    for (const b of bots) {
      grossInput += b.tokens.grossInput;
      cachedInput += b.tokens.cachedInput;
      uncachedInput += b.tokens.uncachedInput;
      output += b.tokens.output;
      weightedCostUnits += b.tokens.weightedCostUnits;
    }
    tokens = { grossInput, cachedInput, uncachedInput, output, weightedCostUnits };
  }

  return {
    bots,
    edges,
    tokens,
    syncedAt,
  };
}

async function fetchRemoteSubTrace(params: {
  ctx: HubContext;
  peer: FederationPeerConfig;
  token: string | null;
  fetchImpl?: typeof fetch;
  requestPeerHttp?: (
    peer: FederationPeerConfig,
    peerToken: string | null,
    path: string,
    opts: { method: "GET" | "POST"; headers?: Record<string, string>; body?: string; timeoutMs?: number },
  ) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
  remoteSessionId: string;
  targetBotName: string;
  timeoutMs: number;
  cacheTtlMs: number;
}): Promise<RemoteSubTrace | null> {
  const { ctx, peer, token, fetchImpl, requestPeerHttp, remoteSessionId, targetBotName, timeoutMs, cacheTtlMs } = params;
  const baseUrl = peer.hubUrl ? peer.hubUrl.replace(/\/+$/, "") : "";
  const cacheKey = `${baseUrl ? normalizeHubUrlBase(baseUrl) : `relay:${peer.id}`}::${remoteSessionId}`;
  const cache = getRemoteTraceCache(ctx);
  const now = Date.now();

  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }

  const inFlight = getRemoteTraceInFlight(ctx);
  const existingPromise = inFlight.get(cacheKey);
  if (existingPromise) {
    return existingPromise;
  }

  const task = (async (): Promise<RemoteSubTrace | null> => {
    const startedAt = Date.now();
    const encodedId = encodeURIComponent(remoteSessionId);
    const primaryPath = `/api/v1/traces/${encodedId}`;
    const fallbackPath = `/api/v1/sessions/${encodedId}/trace`;

    const doGet = async (path: string, reqTimeoutMs: number) => {
      if (requestPeerHttp) {
        return requestPeerHttp(peer, token, path, { method: "GET", timeoutMs: reqTimeoutMs });
      }
      if (!baseUrl) return null;
      return federationHttpRequest(
        `${baseUrl}${path}`,
        {
          method: "GET",
          headers: token ? { authorization: `Bearer ${token}` } : {},
          timeoutMs: reqTimeoutMs,
        },
        fetchImpl,
      );
    };

    try {
      let res = await doGet(primaryPath, timeoutMs);
      if (res && res.status === 404) {
        const remainingMs = timeoutMs - (Date.now() - startedAt);
        if (remainingMs >= 250) {
          res = await doGet(fallbackPath, remainingMs);
        }
      }
      if (!res || !res.ok) {
        return null;
      }
      const raw = await res.json();
      return projectRemoteSubTrace(raw, remoteSessionId, targetBotName, Date.now());
    } catch {
      return null;
    }
  })();

  inFlight.set(cacheKey, task);
  try {
    const result = await task;
    if (cache.size >= REMOTE_TRACE_MAX_CACHE_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) {
        cache.delete(oldestKey);
      }
    }
    cache.set(cacheKey, {
      value: result,
      expiresAt: Date.now() + (result ? cacheTtlMs : Math.min(cacheTtlMs, REMOTE_TRACE_NEGATIVE_CACHE_TTL_MS)),
    });
    return result;
  } finally {
    inFlight.delete(cacheKey);
  }
}

/**
 * Best-effort, deduplicated, time-bounded enrichment of `trace.externalDelegations`
 * with remote sub-trace topology & token usage from configured federation peer Hubs.
 * Never throws or blocks local trace delivery if a peer Hub is offline, unconfigured, or slow.
 */
export async function enrichTaskTraceWithRemoteSubTraces(
  ctx: HubContext,
  trace: TaskTraceResponse,
  opts?: { timeoutMs?: number; cacheTtlMs?: number },
): Promise<TaskTraceResponse> {
  const externalDelegations = trace.externalDelegations;
  if (!Array.isArray(externalDelegations) || externalDelegations.length === 0) {
    return trace;
  }

  const timeoutMs = opts?.timeoutMs ?? REMOTE_TRACE_TIMEOUT_MS;
  const cacheTtlMs = opts?.cacheTtlMs ?? REMOTE_TRACE_CACHE_TTL_MS;

  type UniqueFetchSpec = {
    dedupeKey: string;
    peer: FederationPeerConfig;
    token: string | null;
    fetchImpl?: typeof fetch;
    requestPeerHttp?: (
      peer: FederationPeerConfig,
      peerToken: string | null,
      path: string,
      opts: { method: "GET" | "POST"; headers?: Record<string, string>; body?: string; timeoutMs?: number },
    ) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
    remoteSessionId: string;
    targetBotName: string;
  };

  const uniqueSpecs = new Map<string, UniqueFetchSpec>();
  const delegationToKey = new Map<string, string>();

  for (const d of externalDelegations) {
    if (d.remoteTrace) continue;
    const remoteSessionId = d.remoteSessionId?.trim();
    if (!remoteSessionId) continue;
    const access = resolvePeerAccessForDelegation(ctx, d);
    if (!access) continue;
    const peerKey = access.peer.hubUrl ? normalizeHubUrlBase(access.peer.hubUrl) : `relay:${access.peer.id}`;
    const dedupeKey = `${peerKey}::${remoteSessionId}`;
    delegationToKey.set(d.id, dedupeKey);
    if (!uniqueSpecs.has(dedupeKey) && uniqueSpecs.size < REMOTE_TRACE_MAX_UNIQUE_FETCHES) {
      uniqueSpecs.set(dedupeKey, {
        dedupeKey,
        peer: access.peer,
        token: access.token,
        fetchImpl: access.fetchImpl,
        requestPeerHttp: access.requestPeerHttp,
        remoteSessionId,
        targetBotName: d.targetBotName,
      });
    }
  }

  const fetchedByKey = new Map<string, RemoteSubTrace | null>();
  await Promise.all(
    [...uniqueSpecs.values()].map(async (spec) => {
      const remoteTrace = await fetchRemoteSubTrace({
        ctx,
        peer: spec.peer,
        token: spec.token,
        fetchImpl: spec.fetchImpl,
        requestPeerHttp: spec.requestPeerHttp,
        remoteSessionId: spec.remoteSessionId,
        targetBotName: spec.targetBotName,
        timeoutMs,
        cacheTtlMs,
      });
      fetchedByKey.set(spec.dedupeKey, remoteTrace);
    }),
  );

  const enrichedDelegations: ExternalDelegationRecord[] = externalDelegations.map((d) => {
    if (d.remoteTrace) return d;
    const key = delegationToKey.get(d.id);
    if (!key) {
      return { ...d, remoteTraceUnavailable: true };
    }
    const remoteTrace = fetchedByKey.get(key) ?? null;
    if (remoteTrace) {
      return {
        ...d,
        remoteTrace,
        remoteTraceUnavailable: false,
      };
    }
    return {
      ...d,
      remoteTraceUnavailable: true,
    };
  });

  return {
    ...trace,
    summary: {
      ...trace.summary,
      externalDelegationCount: enrichedDelegations.length,
    },
    externalDelegations: enrichedDelegations,
  };
}

export function registerObservatoryRoutes(app: Hono, ctx: HubContext): void {
  // ---------- Phase 3 & v0.7.2: Native Observatory & Full-Tree Task Traces ----------

  const handleSessionTrace = async (rootSessionId: string): Promise<
    | { ok: true; data: TaskTraceResponse }
    | { ok: false; status: 400 | 404; error: string; message: string }
  > => {
    try {
      const redacted = ctx.services.turnLifecycle.redactTaskTraceContinuityBriefs(
        ctx.orchestrator.getTaskTrace(rootSessionId),
      );
      const enriched = await enrichTaskTraceWithRemoteSubTraces(ctx, redacted);
      return { ok: true, data: enriched };
    } catch (err) {
      if (err instanceof GuardrailError && err.code.endsWith("_NOT_FOUND")) {
        return { ok: false, status: 404, error: err.code, message: err.message };
      }
      if (err instanceof GuardrailError) {
        return { ok: false, status: 400, error: err.code, message: err.message };
      }
      throw err;
    }
  };

  app.get("/api/v1/traces/:rootSessionId", async (c) => {
    const result = await handleSessionTrace(c.req.param("rootSessionId"));
    if (!result.ok) {
      return c.json({ error: result.error, message: result.message }, result.status);
    }
    return c.json(result.data);
  });

  app.get("/api/v1/sessions/:id/trace", async (c) => {
    const result = await handleSessionTrace(c.req.param("id"));
    if (!result.ok) {
      return c.json({ error: result.error, message: result.message }, result.status);
    }
    return c.json(result.data);
  });

  app.get("/api/v1/observatory", (c) => {
    try {
      const { range, rangeHours } = parseObservatoryQuery(
        c.req.query("range"),
        c.req.query("rangeHours"),
      );
      const rawBotId = c.req.query("botId")?.trim() || undefined;
      const botId = rawBotId
        ? (ctx.orchestrator.getBotByNameOrId(rawBotId)?.id ?? rawBotId)
        : undefined;
      return c.json(
        ctx.orchestrator.getObservatoryOverview({
          ...(range ? { range } : {}),
          ...(rangeHours !== undefined ? { rangeHours } : {}),
          ...(botId ? { botId } : {}),
        }),
      );
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/observatory/compact", async (c) => {
    const parsedObj = await parseJsonObjectBody(c, { allowEmpty: true });
    if (!parsedObj.ok) return parsedObj.response;
    const validated = ObservatoryCompactBodySchema.safeParse(parsedObj.value);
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
    const days = validated.data.olderThanDays;
    const compacted = ctx.orchestrator.compactColdToolResults(days * 24 * 60 * 60 * 1000);
    return c.json({ compacted, olderThanDays: days });
  });

  // ---------- v0.9.0 Wave 2C: Native AgentOps Anomaly Engine ----------

  app.get("/api/v1/observatory/anomalies", (c) => {
    try {
      const rawStatus = c.req.query("status")?.trim();
      let status: "open" | "acknowledged" | "resolved" | "dismissed" | "all" | undefined;
      if (rawStatus && rawStatus !== "all") {
        status = AgentAnomalyStatusSchema.parse(rawStatus);
      } else if (rawStatus === "all") {
        status = "all";
      }

      const rawSeverity = c.req.query("severity")?.trim();
      const severity = rawSeverity ? AgentAnomalySeveritySchema.parse(rawSeverity) : undefined;

      const rawKind = c.req.query("kind")?.trim();
      const kind = rawKind ? AgentAnomalyKindSchema.parse(rawKind) : undefined;

      const botId = c.req.query("botId")?.trim() || undefined;
      const sessionId = c.req.query("sessionId")?.trim() || undefined;

      const rawWindow = c.req.query("windowHours")?.trim();
      let windowHours: number | undefined;
      if (rawWindow) {
        const parsed = Number(rawWindow);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          return c.json(
            { error: "VALIDATION_ERROR", message: "windowHours must be a positive number" },
            400,
          );
        }
        windowHours = parsed;
      }

      const rawLimit = c.req.query("limit")?.trim();
      let limit: number | undefined;
      if (rawLimit) {
        const parsed = Number(rawLimit);
        if (!Number.isFinite(parsed) || parsed < 1) {
          return c.json(
            { error: "VALIDATION_ERROR", message: "limit must be a positive integer" },
            400,
          );
        }
        limit = Math.trunc(parsed);
      }

      return c.json(
        getAnomalyService(ctx).listAnomalies({
          ...(status ? { status } : {}),
          ...(severity ? { severity } : {}),
          ...(kind ? { kind } : {}),
          ...(botId ? { botId } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(windowHours !== undefined ? { windowHours } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }),
      );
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

  app.post("/api/v1/observatory/anomalies/scan", async (c) => {
    try {
      const rawBody = await c.req.json().catch(() => ({}));
      const input = AgentAnomalyScanInputSchema.parse(rawBody ?? {});
      const result = getAnomalyService(ctx).scanAnomalies(input);
      return c.json(result);
    } catch (err) {
      if (err instanceof GuardrailError && err.code.endsWith("_NOT_FOUND")) {
        return c.json({ error: err.code, message: err.message }, 404);
      }
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      if (err instanceof Error && err.name === "ZodError") {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/observatory/anomalies/:id/status", async (c) => {
    try {
      const id = c.req.param("id");
      const rawBody = await c.req.json();
      const input = AgentAnomalyStatusUpdateInputSchema.parse(rawBody);
      const updated = getAnomalyService(ctx).updateStatus(id, input.status);
      if (!updated) {
        return c.json(
          { error: "ANOMALY_NOT_FOUND", message: `Unknown anomaly: ${id}` },
          404,
        );
      }
      return c.json({ ok: true, anomaly: updated });
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      if (err instanceof SyntaxError || (err instanceof Error && err.name === "ZodError")) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });
}
