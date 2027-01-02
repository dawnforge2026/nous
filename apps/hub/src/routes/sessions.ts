import { randomUUID } from "node:crypto";
import type { Context, Hono } from "hono";
import {
  CoreOrchestrator,
  GuardrailError,
  IdempotencyConflictError,
  type SessionRecord,
} from "@nous/core-engine";
import {
  redactSecrets,
  redactUnknownPayload,
  searchKnowledgeIndex,
} from "@nous/knowledge";
import {
  ApprovalResolutionSchema,
  BulkSessionsRequestSchema,
  CreateSessionRequestSchema,
  detectBlockedNativeSlashPrompt,
  EffortLevelSchema,
  EnqueueTurnRequestSchema,
  GlobalSearchEntityTypeSchema,
  isWriteCapableModeId,
  normalizeSessionTag,
  normalizeSessionTags,
  ResumeSessionQueueRequestSchema,
  RollbackSessionRequestSchema,
  SessionBroadcastRequestSchema,
  SessionSetConfigOptionRequestSchema,
  SessionSetModeRequestSchema,
  SessionSteerRequestSchema,
  SessionUpdateInputSchema,
  SidechatCreateInputSchema,
  SidechatUpdateInputSchema,
  SteerStrategySchema,
  UpdateQueuedTurnRequestSchema,
  UpsertTurnBookmarkRequestSchema,
  WorktreeLiveDiffModeSchema,
  type EffortLevel,
  type GlobalSearchEntityType,
  type GlobalSearchHitDto,
  type RollbackRestoreSummary,
  type SessionBroadcastCreatedItem,
  type SessionBroadcastErrorItem,
  type SessionBroadcastResponse,
  type SessionSetConfigOptionResult,
  type SessionSetModeResult,
  type SubagentSummaryRecord,
  type TurnBookmark,
  type WorktreeLiveDiffResult,
  type WorktreeStatus,
} from "@nous/protocol";
import type { HubContext } from "../context.js";
import { broadcastExternalDelegationUpdated } from "./federation.js";
import { buildSessionExport } from "../services/session-export.js";
import { sha256Utf8, SubmitTurnRequestSchema } from "../utils/http-helpers.js";
import {
  assertSafeGitRef,
  classifyNodeFsRpcError,
  hasGitPathSegment,
  isPathPlatformCompatible,
  isUnderRemoteRoot,
  normalizeRemotePath,
} from "../utils/path-git.js";

function resignEventPayloadArtifacts(
  payload: unknown,
  reqBaseUrl: string,
  ctx: HubContext,
): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return payload;
  }
  const obj = payload as Record<string, unknown>;
  if (!Array.isArray(obj.artifacts) || obj.artifacts.length === 0) {
    return payload;
  }
  let changed = false;
  const refreshed = obj.artifacts.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return entry;
    }
    const rec = entry as Record<string, unknown>;
    const artifactId = typeof rec.artifactId === "string" ? rec.artifactId.trim() : "";
    if (!artifactId) return entry;
    const stored = ctx.artifacts.getMeta(artifactId);
    if (!stored) return entry;
    const freshToken = ctx.artifacts.signToken(stored.id);
    const freshUrl = `${reqBaseUrl}/api/v1/artifacts/${encodeURIComponent(stored.id)}?token=${encodeURIComponent(freshToken)}`;
    const nextMime = typeof rec.mime === "string" && rec.mime.trim() ? rec.mime : stored.mimeType;
    const nextByteSize = typeof rec.byteSize === "number" ? rec.byteSize : stored.byteSize;
    const nextSha256 =
      typeof rec.sha256 === "string" && rec.sha256.trim() ? rec.sha256 : stored.sha256;
    if (
      rec.downloadUrl === freshUrl &&
      rec.mime === nextMime &&
      rec.byteSize === nextByteSize &&
      rec.sha256 === nextSha256
    ) {
      return entry;
    }
    changed = true;
    return {
      ...rec,
      mime: nextMime,
      byteSize: nextByteSize,
      sha256: nextSha256,
      downloadUrl: freshUrl,
    };
  });
  return changed ? { ...obj, artifacts: refreshed } : payload;
}

function redactSubagentSummary(summary: SubagentSummaryRecord): SubagentSummaryRecord {
  return {
    ...summary,
    ...(summary.promptPreview ? { promptPreview: redactSecrets(summary.promptPreview) } : {}),
    ...(summary.prompt ? { prompt: redactSecrets(summary.prompt) } : {}),
    ...(summary.summaryPreview ? { summaryPreview: redactSecrets(summary.summaryPreview) } : {}),
    ...(summary.finalReport ? { finalReport: redactSecrets(summary.finalReport) } : {}),
    ...(summary.currentAction ? { currentAction: redactSecrets(summary.currentAction) } : {}),
    ...(summary.thinkingPreview ? { thinkingPreview: redactSecrets(summary.thinkingPreview) } : {}),
    errorGroups: summary.errorGroups.map((g) => ({
      ...g,
      key: redactSecrets(g.key),
      ...(g.sampleMessage ? { sampleMessage: redactSecrets(g.sampleMessage) } : {}),
    })),
  };
}

function redactErrorGroupsPayload(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw;
  return raw.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const g = item as Record<string, unknown>;
    return {
      ...g,
      ...(typeof g.key === "string" ? { key: redactSecrets(g.key) } : {}),
      ...(typeof g.sampleMessage === "string" ? { sampleMessage: redactSecrets(g.sampleMessage) } : {}),
    };
  });
}

function sanitizeEventForHttp<T extends { kind: string; payload: unknown }>(
  ev: T,
  reqBaseUrl: string,
  ctx: HubContext,
): T {
  let nextPayload: unknown = ev.payload;
  if (
    ev.kind === "session_rolled_over" &&
    nextPayload &&
    typeof nextPayload === "object" &&
    !Array.isArray(nextPayload) &&
    typeof (nextPayload as { continuityBrief?: unknown }).continuityBrief === "string"
  ) {
    const p = nextPayload as Record<string, unknown>;
    nextPayload = {
      ...p,
      continuityBrief: redactSecrets(String(p.continuityBrief)),
    };
  }
  if (ev.kind === "browser_takeover_req") {
    nextPayload = ctx.services.browser.enrichTakeoverEventPayload(nextPayload);
  }
  if (
    ev.kind === "tool_call" &&
    nextPayload &&
    typeof nextPayload === "object" &&
    !Array.isArray(nextPayload)
  ) {
    const p = nextPayload as Record<string, unknown>;
    nextPayload = {
      ...p,
      ...(typeof p.name === "string" ? { name: redactSecrets(p.name) } : {}),
      ...(typeof p.subagentPromptPreview === "string"
        ? { subagentPromptPreview: redactSecrets(p.subagentPromptPreview) }
        : {}),
      ...(p.input !== undefined ? { input: redactUnknownPayload(p.input) } : {}),
    };
  }
  if (
    ev.kind === "tool_result" &&
    nextPayload &&
    typeof nextPayload === "object" &&
    !Array.isArray(nextPayload)
  ) {
    const p = nextPayload as Record<string, unknown>;
    const rawOutput = typeof p.output === "string" ? p.output : undefined;
    const safeOutput =
      rawOutput !== undefined ? ctx.services.turnLifecycle.redactToolOutputString(rawOutput) : undefined;
    const rawName = typeof p.name === "string" ? p.name : undefined;
    const safeName = rawName !== undefined ? redactSecrets(rawName) : undefined;
    const hasInput = p.input !== undefined;
    const safeInput = hasInput ? redactUnknownPayload(p.input) : undefined;
    if (safeOutput !== rawOutput || safeName !== rawName || hasInput) {
      nextPayload = {
        ...p,
        ...(safeOutput !== undefined ? { output: safeOutput } : {}),
        ...(safeName !== undefined ? { name: safeName } : {}),
        ...(hasInput ? { input: safeInput } : {}),
      };
    }
  }
  if (
    (ev.kind === "subagent_spawn" ||
      ev.kind === "subagent_progress" ||
      ev.kind === "subagent_done") &&
    nextPayload &&
    typeof nextPayload === "object" &&
    !Array.isArray(nextPayload)
  ) {
    const p = nextPayload as Record<string, unknown>;
    nextPayload = {
      ...p,
      ...(typeof p.promptPreview === "string" ? { promptPreview: redactSecrets(p.promptPreview) } : {}),
      ...(typeof p.prompt === "string" ? { prompt: redactSecrets(p.prompt) } : {}),
      ...(typeof p.summaryPreview === "string" ? { summaryPreview: redactSecrets(p.summaryPreview) } : {}),
      ...(typeof p.finalReport === "string" ? { finalReport: redactSecrets(p.finalReport) } : {}),
      ...(typeof p.currentAction === "string" ? { currentAction: redactSecrets(p.currentAction) } : {}),
      ...(typeof p.thinkingPreview === "string" ? { thinkingPreview: redactSecrets(p.thinkingPreview) } : {}),
      ...(typeof p.errorMessage === "string" ? { errorMessage: redactSecrets(p.errorMessage) } : {}),
      ...(Array.isArray(p.errorGroups) ? { errorGroups: redactErrorGroupsPayload(p.errorGroups) } : {}),
    };
  }
  if (
    (ev.kind === "subagent_thought" || ev.kind === "subagent_message") &&
    nextPayload &&
    typeof nextPayload === "object" &&
    !Array.isArray(nextPayload) &&
    typeof (nextPayload as { text?: unknown }).text === "string"
  ) {
    const p = nextPayload as Record<string, unknown>;
    const rawText = String(p.text);
    const safeText = redactSecrets(rawText);
    if (safeText !== rawText) {
      nextPayload = { ...p, text: safeText };
    }
  }
  nextPayload = resignEventPayloadArtifacts(nextPayload, reqBaseUrl, ctx);
  return nextPayload === ev.payload ? ev : { ...ev, payload: nextPayload };
}

export interface SessionContextMeter {
  usedTokens: number;
  windowTokens: number;
  pct: number;
  level: "normal" | "warn" | "critical";
  unknown: boolean;
}

function computeSessionContextMeter(session: SessionRecord): SessionContextMeter {
  const peak =
    session.peakContextTokens > 0
      ? Math.round(session.peakContextTokens)
      : Math.max(0, Math.round(session.lastTurnContextTokens ?? 0));
  const windowTokens =
    typeof session.contextWindowTokens === "number" &&
    Number.isFinite(session.contextWindowTokens) &&
    session.contextWindowTokens > 0
      ? Math.round(session.contextWindowTokens)
      : 200_000;
  const unknown =
    peak <= 0 && ((session.totalInputTokens ?? 0) > 0 || (session.lastTurnInputTokens ?? 0) > 0);
  const pct = Math.min(100, Math.max(0, Math.round((peak / windowTokens) * 100)));
  const level: SessionContextMeter["level"] =
    pct >= 80 ? "critical" : pct >= 65 ? "warn" : "normal";
  return { usedTokens: peak, windowTokens, pct, level, unknown };
}

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildRedactedHighlightedSnippet(rawText: string, query: string, maxLen = 200): string {
  const safe = redactSecrets(rawText).replace(/\s+/g, " ").trim();
  if (!safe) return "";
  const tokens = [...new Set(query.trim().split(/\s+/).filter(Boolean))].slice(0, 12);
  let slice = safe;
  if (safe.length > maxLen) {
    const lower = safe.toLowerCase();
    let bestIdx = -1;
    for (const tok of [query.trim(), ...tokens]) {
      if (!tok) continue;
      const idx = lower.indexOf(tok.toLowerCase());
      if (idx >= 0 && (bestIdx < 0 || idx < bestIdx)) {
        bestIdx = idx;
      }
    }
    const start = bestIdx > 40 ? Math.max(0, bestIdx - 40) : 0;
    const end = Math.min(safe.length, start + maxLen);
    slice = `${start > 0 ? "…" : ""}${safe.slice(start, end)}${end < safe.length ? "…" : ""}`;
  }
  const highlightTokens = tokens.filter((t) => t.length >= 1).sort((a, b) => b.length - a.length);
  if (highlightTokens.length === 0) return slice;
  try {
    const re = new RegExp(`(${highlightTokens.map(escapeRegexLiteral).join("|")})`, "gi");
    return slice.replace(re, "<mark>$1</mark>");
  } catch {
    return slice;
  }
}

function sanitizeBookmarkForHttp(b: TurnBookmark): TurnBookmark {
  return {
    ...b,
    note: b.note ? redactSecrets(b.note) : "",
  };
}

function sanitizeGlobalHitForHttp(hit: GlobalSearchHitDto): GlobalSearchHitDto {
  return {
    ...hit,
    title: redactSecrets(hit.title),
    snippet: redactSecrets(hit.snippet),
    ...(hit.note !== undefined ? { note: redactSecrets(hit.note) } : {}),
  };
}

const CORE_GLOBAL_SEARCH_TYPES = new Set<GlobalSearchEntityType>([
  "sessions",
  "messages",
  "workstreams",
  "docs",
  "bookmarks",
]);

export function registerSessionRoutes(app: Hono, ctx: HubContext): void {
  // Unified cross-corpus global search across sessions, messages, workstreams, docs, knowledge, memory & bookmarks
  app.get("/api/v1/search/global", async (c) => {
    const q = (c.req.query("q") ?? "").trim();
    const rawLimit = Number(c.req.query("limit") ?? 20);
    const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.trunc(rawLimit))) : 20;
    const rawTypes = c.req.query("types")?.trim();
    const parsedTypes: GlobalSearchEntityType[] = [];
    if (rawTypes) {
      for (const rawTok of rawTypes.split(",")) {
        const parsed = GlobalSearchEntityTypeSchema.safeParse(rawTok.trim().toLowerCase());
        if (parsed.success && !parsedTypes.includes(parsed.data)) {
          parsedTypes.push(parsed.data);
        }
      }
    }
    const requestedTypes = new Set<GlobalSearchEntityType>(
      parsedTypes.length > 0
        ? parsedTypes
        : ["sessions", "messages", "workstreams", "docs", "knowledge", "memory", "bookmarks"],
    );

    const rawBotId = c.req.query("botId")?.trim() || undefined;
    const matchedBot = rawBotId ? ctx.orchestrator.getBotByNameOrId(rawBotId) : null;
    const botId = matchedBot?.id ?? rawBotId;
    const workstreamId = c.req.query("workstreamId")?.trim() || undefined;
    const rawTag = c.req.query("tag")?.trim() || undefined;
    const tag = rawTag ? (normalizeSessionTag(rawTag) ?? undefined) : undefined;
    const includeArchivedParam = c.req.query("includeArchived");
    const includeArchived =
      includeArchivedParam === "false" || includeArchivedParam === "0"
        ? false
        : includeArchivedParam === "true" || includeArchivedParam === "1"
          ? true
          : undefined;

    if (!q) {
      return c.json({ hits: [] });
    }

    const mergedHits: GlobalSearchHitDto[] = [];

    // 1. Core SQLite entities (sessions, messages, workstreams, docs, bookmarks)
    const coreTypes = [...requestedTypes].filter((t) => CORE_GLOBAL_SEARCH_TYPES.has(t));
    if (coreTypes.length > 0) {
      const coreHits = ctx.orchestrator.searchGlobal(q, {
        limit: Math.min(100, limit * 2),
        types: coreTypes,
        ...(botId ? { botId } : {}),
        ...(workstreamId ? { workstreamId } : {}),
        ...(tag ? { tag } : {}),
        ...(includeArchived !== undefined ? { includeArchived } : {}),
      });
      for (const h of coreHits) {
        mergedHits.push(sanitizeGlobalHitForHttp(h));
      }
    }

    // 2. Knowledge corpus (INVARIANTS.md, SOUL.md, skills) via non-blocking TTL/write-invalidated cache
    if (requestedTypes.has("knowledge") && !tag && !workstreamId) {
      const kSnapshot = await ctx.services.globalSearchCache.getKnowledgeSnapshot(matchedBot);
      if (kSnapshot.docs.length > 0) {
        const entryByDocKey = new Map(
          kSnapshot.entries.map((entry) => [
            `${entry.doc.kind}\0${entry.doc.name}\0${entry.doc.path ?? ""}`,
            entry,
          ]),
        );
        const kHits = searchKnowledgeIndex(q, kSnapshot.docs, {
          limit: Math.min(80, limit * 3),
        });
        const seenKnowledgeIds = new Set<string>();
        const nowMs = Date.now();
        for (const kh of kHits) {
          const entry = entryByDocKey.get(`${kh.kind}\0${kh.name}\0${kh.path ?? ""}`);
          const knowledgeKind = entry?.knowledgeKind ?? (kh.kind === "skill" ? "skill" : "invariant");
          const id = `knowledge:${knowledgeKind}:${kh.path ?? kh.name}`;
          if (seenKnowledgeIds.has(id)) continue;
          seenKnowledgeIds.add(id);
          const isSoul = knowledgeKind === "soul";
          const normalizedScore = isSoul
            ? Math.min(112, Math.round(50 + kh.score * 2))
            : Math.min(115, Math.round(52 + kh.score * 2));
          const title =
            knowledgeKind === "invariant" ? `Invariant · ${kh.name}` : kh.name;
          const snippetRaw = isSoul
            ? (entry?.doc.body || kh.snippet || kh.name)
            : (kh.snippet || kh.description || kh.name);
          mergedHits.push(
            sanitizeGlobalHitForHttp({
              type: "knowledge",
              id,
              title,
              snippet: buildRedactedHighlightedSnippet(snippetRaw, q),
              score: normalizedScore,
              updatedAt: nowMs,
              knowledgeKind,
              ...(kh.path ? { path: kh.path } : {}),
              ...(kh.source ? { source: kh.source } : {}),
              ...(entry?.botId ? { botId: entry.botId } : matchedBot ? { botId: matchedBot.id } : {}),
            }),
          );
        }
      }
    }

    // 3. Bounded State Memory active cards (global, bot, project scopes) via non-blocking TTL/write-invalidated cache
    if (requestedTypes.has("memory") && !tag && !workstreamId) {
      const mSnapshot = await ctx.services.globalSearchCache.getMemorySnapshot();
      const memDocs = matchedBot
        ? mSnapshot.docs.filter((doc) => {
            const card = doc.path ? mSnapshot.cardByPath.get(doc.path) : undefined;
            return (
              card !== undefined &&
              (card.scope === "global" || (card.scope === "bot" && card.scopeId === matchedBot.slug))
            );
          })
        : mSnapshot.docs;

      if (memDocs.length > 0) {
        const botsBySlug = new Map(ctx.orchestrator.listBots().map((b) => [b.slug, b]));
        const memHits = searchKnowledgeIndex(q, memDocs, {
          limit: Math.min(50, limit * 2),
        });
        for (const mh of memHits) {
          const card = mh.path ? mSnapshot.cardByPath.get(mh.path) : undefined;
          const cardBot =
            card?.scope === "bot" && card.scopeId ? botsBySlug.get(card.scopeId) : undefined;
          const updatedAtMs = card?.updatedAt ? Date.parse(card.updatedAt) : Date.now();
          const safeUpdatedAt = Number.isFinite(updatedAtMs) && updatedAtMs > 0 ? updatedAtMs : Date.now();
          const snippetBody = card ? `${card.summary} — ${card.content}` : (mh.snippet || mh.description || mh.name);
          mergedHits.push(
            sanitizeGlobalHitForHttp({
              type: "memory",
              id: `memory:${card?.relativePath ?? mh.name}`,
              title: card ? `${card.category}/${card.key}` : mh.name,
              snippet: buildRedactedHighlightedSnippet(snippetBody, q),
              score: Math.min(118, Math.round(54 + mh.score * 2)),
              updatedAt: safeUpdatedAt,
              ...(card ? { category: card.category, memoryKey: card.key, scope: card.scope } : {}),
              ...(mh.path ? { path: mh.path } : {}),
              ...(mh.source ? { source: mh.source } : {}),
              ...(cardBot ? { botId: cardBot.id } : {}),
            }),
          );
        }
      }
    }

    mergedHits.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
    return c.json({ hits: mergedHits.slice(0, limit) });
  });

  // Server-synced turn bookmarks list (optional ?sessionId= & ?q= & ?limit=)
  app.get("/api/v1/bookmarks", (c) => {
    const sessionId = c.req.query("sessionId")?.trim() || undefined;
    const q = c.req.query("q")?.trim() || undefined;
    const rawLimit = Number(c.req.query("limit") ?? 200);
    const limit = Number.isFinite(rawLimit) ? Math.min(500, Math.max(1, Math.trunc(rawLimit))) : 200;
    const bookmarks = ctx.orchestrator
      .listTurnBookmarks({
        ...(sessionId ? { sessionId } : {}),
        ...(q ? { query: q } : {}),
        limit,
      })
      .map(sanitizeBookmarkForHttp);
    return c.json({ bookmarks });
  });

  // MUST be registered BEFORE /api/v1/sessions/:id!
  // Bulk session operations with per-session partial-skip safety
  app.post("/api/v1/sessions/bulk", async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch (parseErr) {
      return c.json(
        {
          error: "VALIDATION_ERROR",
          message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
        },
        400,
      );
    }

    try {
      const parsed = BulkSessionsRequestSchema.parse(rawBody);
      const safeTag = parsed.tag !== undefined ? redactSecrets(parsed.tag) : undefined;
      const result = ctx.orchestrator.bulkOperateSessions({
        sessionIds: parsed.sessionIds,
        action: parsed.action,
        ...(safeTag !== undefined ? { tag: safeTag } : {}),
        ...(parsed.cancelPendingWakeups !== undefined
          ? { cancelPendingWakeups: parsed.cancelPendingWakeups }
          : {}),
      });

      if (result.action === "archive") {
        for (const sid of result.succeededIds) {
          ctx.services.browser.reclaimSessionBrowserLeases(sid);
          if (
            ctx.services.browser.cleanupSessionTakeoverRuntimeState(sid, {
              unpauseOnNode: false,
            })
          ) {
            ctx.services.browser.broadcastBrowserTakeoversUpdated("superseded", undefined, {
              reason: "session_archived",
              sessionId: sid,
            });
          }
        }
      }

      if (result.succeededIds.length > 0) {
        ctx.broadcastUi({
          scope: "durable",
          event: {
            kind: "sessions_bulk_updated",
            payload: result,
            createdAt: Date.now(),
          },
        });
      }

      return c.json(result);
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

  // MUST be registered BEFORE /api/v1/sessions/:id!
  // Routes through the unified RaceService while preserving 100% backward compatibility
  // with legacy `botIds` + `modelOverrides` payloads and `bcast_*` broadcastIds.
  app.post("/api/v1/sessions/broadcast", async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch (parseErr) {
      return c.json(
        {
          error: "VALIDATION_ERROR",
          message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
        },
        400,
      );
    }

    try {
      const reqBaseUrl = ctx.resolveRequestBaseUrl({
        host: c.req.header("host"),
        xForwardedProto: c.req.header("x-forwarded-proto"),
      });
      const result = await ctx.services.race.createRace(rawBody, {
        callerId: c.req.header("x-caller-id")?.trim() || "http",
        idempotencyKey: c.req.header("idempotency-key")?.trim() || undefined,
        reqBaseUrl,
        source: "broadcast",
      });
      return c.json(result, 201);
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status =
          err.code === "IDEMPOTENCY_CONFLICT"
            ? 409
            : err.code === "NODE_OFFLINE"
              ? 503
              : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  // MUST be registered BEFORE /api/v1/sessions/:id!
  app.get("/api/v1/sessions/search", (c) => {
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
      hits: ctx.orchestrator.searchSessionEvents(q, limit, {
        ...(botId ? { botId } : {}),
        ...(workstreamId ? { workstreamId } : {}),
        ...(includeArchived !== undefined ? { includeArchived } : {}),
      }),
    });
  });

  const isActiveTurnStatus = (status: string): boolean =>
    status === "running" || status === "awaiting_approval" || status === "checkpointing";

  app.get("/api/v1/sessions", (c) => {
    const archivedParam = c.req.query("archived");
    const archived =
      archivedParam === "true" || archivedParam === "1"
        ? true
        : archivedParam === "false" || archivedParam === "0"
          ? false
          : undefined;
    const includeSidechatsParam = c.req.query("includeSidechats");
    const includeSidechats =
      includeSidechatsParam === "true" || includeSidechatsParam === "1";
    const workstreamId = c.req.query("workstreamId")?.trim() || undefined;
    const rawBotId = c.req.query("botId")?.trim() || undefined;
    const botId = rawBotId
      ? (ctx.orchestrator.getBotByNameOrId(rawBotId)?.id ?? rawBotId)
      : undefined;
    const hasOpts =
      archived !== undefined ||
      Boolean(workstreamId) ||
      Boolean(botId) ||
      includeSidechats;
    const rawSessions = ctx.orchestrator.listSessions(
      hasOpts
        ? {
            ...(archived !== undefined ? { archived } : {}),
            ...(workstreamId ? { workstreamId } : {}),
            ...(botId ? { botId } : {}),
            ...(includeSidechats ? { includeSidechats: true } : {}),
          }
        : undefined,
    );
    const activeIds = rawSessions.filter((s) => isActiveTurnStatus(s.status)).map((s) => s.id);
    const activeStarts = ctx.orchestrator.getActiveTurnStartedAtMap(activeIds);
    const sessions = rawSessions.map((s) => {
      const merged = ctx.services.turnLifecycle.mergeLiveSessionUsage(s);
      const startedAt = activeStarts.get(s.id);
      return startedAt !== undefined ? { ...merged, activeTurnStartedAt: startedAt } : merged;
    });
    return c.json({ sessions });
  });

  app.get("/api/v1/sessions/:id", (c) => {
    const sessionId = c.req.param("id");
    const session = ctx.orchestrator.getSessionWithDerivedState(sessionId);
    if (!session) {
      return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
    }
    const merged = ctx.services.turnLifecycle.mergeLiveSessionUsage(session);
    const activeTurnStartedAt = isActiveTurnStatus(session.status)
      ? ctx.orchestrator.getActiveTurnStartedAt(sessionId)
      : null;
    const liveSnapshot = isActiveTurnStatus(session.status)
      ? ctx.services.outboxAndEvents.getLiveThinkingSnapshot(sessionId)
      : null;
    const liveTextSnapshot = isActiveTurnStatus(session.status)
      ? ctx.services.outboxAndEvents.getLiveTextSnapshot(sessionId)
      : null;
    const contextMeter = computeSessionContextMeter(merged);
    const pendingAsyncContinuation = ctx.orchestrator.hasPendingAsyncContinuation(sessionId);
    return c.json({
      session: {
        ...merged,
        ...(activeTurnStartedAt !== null ? { activeTurnStartedAt } : {}),
      },
      contextMeter,
      ...(liveTextSnapshot?.text ? { liveText: liveTextSnapshot.text } : {}),
      hasPendingAsyncContinuation: pendingAsyncContinuation.waiting,
      pendingAsyncContinuation,
      ...(liveSnapshot?.thinkingText ? { liveThinking: liveSnapshot.thinkingText } : {}),
      ...(activeTurnStartedAt !== null ? { activeTurnStartedAt } : {}),
    });
  });

  // Single-RTT session hydration (strictly local SQLite + in-memory snapshots; never blocks on node RPCs)
  app.get("/api/v1/sessions/:id/hydrate", (c) => {
    const sessionId = c.req.param("id");
    const rawSession = ctx.orchestrator.getSessionWithDerivedState(sessionId);
    if (!rawSession) {
      return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
    }

    const rawTail = c.req.query("tail");
    const rawTurnsLimit = c.req.query("turnsLimit");
    const rawMaxEvents = c.req.query("maxEvents");
    const includeSuperseded =
      c.req.query("includeSuperseded") === "1" || c.req.query("includeSuperseded") === "true";
    const includeSubagentDetails =
      c.req.query("includeSubagentDetails") === "1" ||
      c.req.query("includeSubagentDetails") === "true";
    const excludeSubagentDetails = !includeSubagentDetails;

    let tail: number | undefined;
    if (rawTail !== undefined && rawTail.trim() !== "") {
      const parsed = Number(rawTail);
      if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
        return c.json(
          { error: "VALIDATION_ERROR", message: "tail must be a positive integer" },
          400,
        );
      }
      tail = Math.min(2000, parsed);
    }

    let turnsLimit: number | undefined;
    if (rawTurnsLimit !== undefined && rawTurnsLimit.trim() !== "") {
      const parsed = Number(rawTurnsLimit);
      if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
        return c.json(
          { error: "VALIDATION_ERROR", message: "turnsLimit must be a positive integer" },
          400,
        );
      }
      turnsLimit = Math.min(50, parsed);
    }

    let maxEvents: number | undefined;
    if (rawMaxEvents !== undefined && rawMaxEvents.trim() !== "") {
      const parsed = Number(rawMaxEvents);
      if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
        return c.json(
          { error: "VALIDATION_ERROR", message: "maxEvents must be a positive integer" },
          400,
        );
      }
      maxEvents = Math.min(2000, parsed);
    }

    // Default to bounded tail=200 when neither tail nor turnsLimit is specified
    const effectiveTail = tail === undefined && turnsLimit === undefined ? 200 : tail;

    const events = ctx.orchestrator.listSessionEvents(sessionId, {
      ...(effectiveTail !== undefined ? { tail: effectiveTail } : {}),
      ...(turnsLimit !== undefined ? { turnsLimit } : {}),
      ...(maxEvents !== undefined ? { maxEvents } : {}),
      ...(includeSuperseded ? { includeSuperseded: true } : {}),
      excludeSubagentDetails,
    });
    const earliestSeq = events.length > 0 ? events[0]!.seq : null;
    const latestSeq = events.length > 0 ? events[events.length - 1]!.seq : null;
    const hasMoreBefore =
      earliestSeq !== null
        ? ctx.orchestrator.countSessionEventsBefore(sessionId, earliestSeq, {
            includeSuperseded,
            excludeSubagentDetails,
          }) > 0
        : false;

    const isRunningSession = isActiveTurnStatus(rawSession.status);
    const activeTurnStartedAt = isRunningSession
      ? ctx.orchestrator.getActiveTurnStartedAt(sessionId)
      : null;
    const liveSnapshot = isRunningSession
      ? ctx.services.outboxAndEvents.getLiveThinkingSnapshot(sessionId)
      : null;
    const liveTextSnapshot = isRunningSession
      ? ctx.services.outboxAndEvents.getLiveTextSnapshot(sessionId)
      : null;
    const mergedSession = ctx.services.turnLifecycle.mergeLiveSessionUsage(rawSession);
    const safeSession = {
      ...mergedSession,
      ...(activeTurnStartedAt !== null ? { activeTurnStartedAt } : {}),
    };
    const contextMeter = computeSessionContextMeter(mergedSession);

    const reqBaseUrl = ctx.resolveRequestBaseUrl({
      host: c.req.header("host"),
      xForwardedProto: c.req.header("x-forwarded-proto"),
    });
    const safeEvents = events.map((ev) => sanitizeEventForHttp(ev, reqBaseUrl, ctx));

    const turnIndices = new Set<number>();
    for (const ev of events) {
      turnIndices.add(ev.turnIndex);
    }
    if (isRunningSession && rawSession.turnCount > 0) {
      turnIndices.add(rawSession.turnCount);
    }
    const subagentSummaries =
      turnIndices.size > 0
        ? ctx.orchestrator
            .listSubagentSummaries(sessionId, { turnIndices: [...turnIndices] })
            .map(redactSubagentSummary)
        : [];

    const rolloverChain = ctx.services.turnLifecycle.redactRolloverChainContinuityBriefs(
      ctx.orchestrator.getSessionRolloverChain(sessionId),
    );
    const chainSessionIds = rolloverChain.generations.map((g) => g.sessionId);
    const queuedTurns = ctx.orchestrator.listSessionQueue(sessionId);
    const nativeCapabilities = ctx.services.nativeCapabilities.getSessionSnapshot(rawSession);
    const activeWakeups = ctx.orchestrator.listCronJobs({
      scheduleMode: "once",
      sessionIds: chainSessionIds.length > 0 ? chainSessionIds : [sessionId],
      activeOnly: true,
    });
    const races = ctx.services.race.listRaces({
      parentSessionId: sessionId,
      limit: 20,
    });
    const pendingApprovals = ctx.orchestrator
      .listPendingApprovals(200)
      .filter((a) => a.sessionId === sessionId)
      .map((a) => ({
        ...a,
        expiresAt: a.expiresAt ?? a.createdAt + ctx.approvalTimeoutMs,
      }));
    const pendingDecisions = ctx.orchestrator
      .listDecisionRequests({ status: "pending", sessionId, limit: 100 })
      .map((d) => ctx.services.decisions.enrichDecisionRequest(d));
    const pendingTakeovers = ctx.orchestrator
      .listPendingBrowserTakeovers({ sessionId })
      .map((t) => ctx.services.browser.enrichBrowserTakeover(t));

    return c.json({
      generatedAt: Date.now(),
      session: safeSession,
      contextMeter,
      ...(liveTextSnapshot?.text ? { liveText: liveTextSnapshot.text } : {}),
      ...(liveSnapshot?.thinkingText ? { liveThinking: liveSnapshot.thinkingText } : {}),
      ...(activeTurnStartedAt !== null ? { activeTurnStartedAt } : {}),
      events: safeEvents,
      subagentSummaries,
      hasMoreBefore,
      earliestSeq,
      latestSeq,
      rolloverChain,
      queuedTurns,
      nativeCapabilities,
      activeWakeups,
      races,
      pendingApprovals,
      pendingDecisions,
      pendingTakeovers,
    });
  });

  app.get("/api/v1/sessions/:id/bookmarks", (c) => {
    const sessionId = c.req.param("id");
    const session = ctx.orchestrator.getSession(sessionId);
    if (!session) {
      return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
    }
    const bookmarks = ctx.orchestrator
      .listTurnBookmarks({ sessionId })
      .map(sanitizeBookmarkForHttp);
    return c.json({ bookmarks });
  });

  app.post("/api/v1/sessions/:id/bookmarks", async (c) => {
    const sessionId = c.req.param("id");
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch (parseErr) {
      return c.json(
        {
          error: "VALIDATION_ERROR",
          message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
        },
        400,
      );
    }

    try {
      const parsed = UpsertTurnBookmarkRequestSchema.parse(rawBody);
      const safeNote = parsed.note !== undefined ? redactSecrets(parsed.note) : undefined;
      const bookmark = sanitizeBookmarkForHttp(
        ctx.orchestrator.upsertTurnBookmark({
          sessionId,
          turnIndex: parsed.turnIndex,
          ...(safeNote !== undefined ? { note: safeNote } : {}),
        }),
      );
      return c.json({ bookmark }, 201);
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status = err.code.endsWith("_NOT_FOUND") ? 404 : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.delete("/api/v1/sessions/:id/bookmarks/:turnIndex", (c) => {
    const sessionId = c.req.param("id");
    const rawTurnIndex = c.req.param("turnIndex");
    if (!/^\d+$/.test(rawTurnIndex)) {
      return c.json(
        { error: "VALIDATION_ERROR", message: `Invalid turnIndex: "${rawTurnIndex}"` },
        400,
      );
    }
    const turnIndex = Number.parseInt(rawTurnIndex, 10);
    const session = ctx.orchestrator.getSession(sessionId);
    if (!session) {
      return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
    }
    const res = ctx.orchestrator.deleteTurnBookmark({ sessionId, turnIndex });
    return c.json({ ok: true, deleted: res.deleted });
  });

  app.get("/api/v1/sessions/:id/sidechats", (c) => {
    const parentSessionId = c.req.param("id");
    const parent = ctx.orchestrator.getSession(parentSessionId);
    if (!parent) {
      return c.json(
        { error: "SESSION_NOT_FOUND", message: `Unknown session: ${parentSessionId}` },
        404,
      );
    }
    const sidechats = ctx.orchestrator
      .listSidechats(parentSessionId)
      .map((s) => ctx.orchestrator.toSidechatSummary(ctx.services.turnLifecycle.mergeLiveSessionUsage(s)));
    return c.json({ sidechats });
  });

  app.post("/api/v1/sessions/:id/sidechats", async (c) => {
    try {
      const parentSessionId = c.req.param("id");
      const rawBody = await c.req.json().catch(() => ({}));
      const parsed = SidechatCreateInputSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          {
            error: "VALIDATION_ERROR",
            message: parsed.error.issues
              .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
              .join("; "),
          },
          400,
        );
      }
      const parentSession = ctx.orchestrator.getSession(parentSessionId);
      const targetProvider = parsed.data.provider ?? parentSession?.provider;
      const targetModel = parsed.data.model ?? parentSession?.model;
      const requestedEffort = parsed.data.effort ?? parentSession?.effort;
      const clampedEffort =
        parentSession && targetProvider && targetModel && requestedEffort
          ? ctx.services.turnLifecycle.clampEffortForModel({
              nodeId: parentSession.nodeId,
              provider: targetProvider,
              model: targetModel,
              effort: requestedEffort,
            })
          : parsed.data.effort;
      const session = ctx.orchestrator.createSidechatSession({
        parentSessionId,
        ...parsed.data,
        ...(clampedEffort !== undefined ? { effort: clampedEffort } : {}),
      });
      const sidechat = ctx.orchestrator.toSidechatSummary(session);
      const resolvedParentId = sidechat.parentSessionId || parentSessionId;
      const parentActiveSidechatsCount =
        ctx.orchestrator.computeSessionDerivedState(resolvedParentId)?.activeSidechatsCount ?? 0;
      ctx.broadcastUi({
        scope: "durable",
        event: {
          kind: "sidechat_updated",
          sessionId: session.id,
          payload: {
            action: "created",
            parentSessionId: resolvedParentId,
            parentActiveSidechatsCount,
            sidechatId: session.id,
            sidechat,
          },
          createdAt: Date.now(),
        },
      });
      return c.json({ sidechat, session }, 201);
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status = err.code.endsWith("_NOT_FOUND")
          ? 404
          : err.code === "FORBIDDEN_PERMISSION_ESCALATION"
            ? 403
            : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.patch("/api/v1/sessions/:id/sidechat", async (c) => {
    try {
      const sessionId = c.req.param("id");
      const rawBody = await c.req.json().catch(() => ({}));
      const parsed = SidechatUpdateInputSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          {
            error: "VALIDATION_ERROR",
            message: parsed.error.issues
              .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
              .join("; "),
          },
          400,
        );
      }
      const updated = ctx.orchestrator.updateSidechat(sessionId, parsed.data);
      if (!updated) {
        return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
      }
      const sidechat = ctx.orchestrator.toSidechatSummary(
        ctx.services.turnLifecycle.mergeLiveSessionUsage(updated),
      );
      const resolvedParentId = sidechat.parentSessionId || updated.parentSessionId;
      const parentActiveSidechatsCount = resolvedParentId
        ? (ctx.orchestrator.computeSessionDerivedState(resolvedParentId)?.activeSidechatsCount ?? 0)
        : 0;
      ctx.broadcastUi({
        scope: "durable",
        event: {
          kind: "sidechat_updated",
          sessionId: updated.id,
          payload: {
            action: "updated",
            parentSessionId: resolvedParentId,
            parentActiveSidechatsCount,
            sidechatId: updated.id,
            sidechat,
          },
          createdAt: Date.now(),
        },
      });
      return c.json({ sidechat, session: updated });
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status = err.code.endsWith("_NOT_FOUND")
          ? 404
          : err.code === "FORBIDDEN_PERMISSION_ESCALATION"
            ? 403
            : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.get("/api/v1/sessions/:id/archive-preview", (c) => {
    const sessionId = c.req.param("id");
    const session = ctx.orchestrator.getSession(sessionId);
    if (!session) {
      return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
    }
    const preview = ctx.orchestrator.computeArchiveLeakGuardSummary(sessionId, [sessionId]);
    return c.json(preview);
  });

  app.post("/api/v1/sessions/:id/refresh-title", (c) => {
    try {
      const sessionId = c.req.param("id");
      const result = ctx.orchestrator.refreshSessionTitleFromGoal(sessionId);
      return c.json({
        ok: true,
        updated: result.updated,
        title: result.title,
        session: ctx.services.turnLifecycle.mergeLiveSessionUsage(result.session),
      });
    } catch (err) {
      if (err instanceof GuardrailError && err.code.endsWith("_NOT_FOUND")) {
        return c.json({ error: err.code, message: err.message }, 404);
      }
      if (err instanceof GuardrailError) {
        return c.json(
          { error: err.code, message: err.message },
          err.code === "SESSION_BUSY" ? 409 : 400,
        );
      }
      throw err;
    }
  });

  app.get("/api/v1/sessions/:id/rollover-chain", (c) => {
    try {
      const sessionId = c.req.param("id");
      return c.json(
        ctx.services.turnLifecycle.redactRolloverChainContinuityBriefs(
          ctx.orchestrator.getSessionRolloverChain(sessionId),
        ),
      );
    } catch (err) {
      if (err instanceof GuardrailError && err.code.endsWith("_NOT_FOUND")) {
        return c.json({ error: err.code, message: err.message }, 404);
      }
      if (err instanceof GuardrailError) {
        return c.json(
          { error: err.code, message: err.message },
          err.code === "SESSION_BUSY" ? 409 : 400,
        );
      }
      throw err;
    }
  });

  app.get("/api/v1/sessions/:id/export", (c) => {
    try {
      const sessionId = c.req.param("id");
      const format = c.req.query("format")?.trim() || "markdown";
      const includeChainRaw = c.req.query("includeRolloverChain");
      const includeRolloverChain =
        includeChainRaw === "false" || includeChainRaw === "0" ? false : true;
      const exported = buildSessionExport(ctx, {
        sessionId,
        format,
        includeRolloverChain,
      });
      return new Response(exported.body, {
        status: 200,
        headers: {
          "content-type": exported.contentType,
          "content-disposition": `attachment; filename="${exported.filename}"`,
          "x-content-type-options": "nosniff",
        },
      });
    } catch (err) {
      if (err instanceof GuardrailError && err.code.endsWith("_NOT_FOUND")) {
        return c.json({ error: err.code, message: err.message }, 404);
      }
      if (err instanceof GuardrailError || (err instanceof Error && err.name === "ZodError")) {
        return c.json({ error: "INVALID_EXPORT_REQUEST", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.get("/api/v1/sessions/:id/delegation-batches", (c) => {
    try {
      const sessionId = c.req.param("id");
      const includeTree =
        c.req.query("includeTree") === "true" || c.req.query("includeTree") === "1";
      const rawStatus = c.req.query("status")?.trim();
      const status =
        rawStatus === "open" || rawStatus === "flushed" || rawStatus === "cancelled" || rawStatus === "all"
          ? rawStatus
          : undefined;
      const batches = ctx.services.delegation.listDelegationBatchViews({
        sessionId,
        includeTree,
        ...(status ? { status } : {}),
      });
      return c.json({ batches });
    } catch (err) {
      if (err instanceof GuardrailError && err.code.endsWith("_NOT_FOUND")) {
        return c.json({ error: err.code, message: err.message }, 404);
      }
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/delegation-batches/:batchId/flush", (c) => {
    try {
      const batchId = c.req.param("batchId");
      const res = ctx.services.delegation.flushDelegationBatchByOwner(batchId);
      return c.json({ ok: true, ...res });
    } catch (err) {
      if (err instanceof GuardrailError && err.code.endsWith("_NOT_FOUND")) {
        return c.json({ error: err.code, message: err.message }, 404);
      }
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/delegation-batches/:batchId/cancel", async (c) => {
    try {
      const batchId = c.req.param("batchId");
      const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
      const res = ctx.services.delegation.cancelDelegationBatchByOwner(
        batchId,
        typeof body.reason === "string" && body.reason.trim()
          ? body.reason.trim()
          : "owner_batch_cancelled",
      );
      return c.json({ ok: true, ...res });
    } catch (err) {
      if (err instanceof GuardrailError && err.code.endsWith("_NOT_FOUND")) {
        return c.json({ error: err.code, message: err.message }, 404);
      }
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/sessions", async (c) => {
    try {
      const rawBody = await c.req.json();
      const parsedBody = CreateSessionRequestSchema.parse(rawBody ?? {});
      const { completionCallback: parsedCompletionCallback, ...body } = parsedBody;
      if (typeof body.workstreamId === "string" && body.workstreamId.trim()) {
        const ws = ctx.orchestrator.getWorkstream(body.workstreamId.trim());
        if (ws && ws.status === "archived") {
          return c.json(
            { error: "WORKSTREAM_ARCHIVED", message: `Workstream "${ws.title}" is archived` },
            400,
          );
        }
      }
      const targetBot = body.botId.trim()
        ? ctx.orchestrator.getBotByNameOrId(body.botId.trim())
        : null;
      const targetNodeId =
        (typeof body.nodeId === "string" && body.nodeId.trim()) || targetBot?.defaultNodeId;
      const targetProvider =
        (typeof body.provider === "string" && body.provider.trim()) || targetBot?.defaultProvider;
      const targetModel =
        (typeof body.model === "string" && body.model.trim()) || targetBot?.defaultModel;
      const rawRequestedEffort = body.effort ?? targetBot?.defaultEffort;
      const parsedRequestedEffort =
        rawRequestedEffort !== undefined ? EffortLevelSchema.safeParse(rawRequestedEffort) : null;
      const clampedEffort =
        parsedRequestedEffort?.success && targetProvider && targetModel
          ? ctx.services.turnLifecycle.clampEffortForModel({
              nodeId: targetNodeId,
              provider: targetProvider,
              model: targetModel,
              effort: parsedRequestedEffort.data,
            })
          : body.effort;

      const session = ctx.orchestrator.createSession({
        ...body,
        ...(clampedEffort !== undefined ? { effort: clampedEffort } : {}),
      });
      if (parsedCompletionCallback) {
        ctx.orchestrator.registerSessionCompletionCallback({
          sessionId: session.id,
          url: parsedCompletionCallback.url,
          token: parsedCompletionCallback.token,
        });
      }
      if (session.workstreamId) {
        ctx.broadcastWorkstreamUpdate(session.workstreamId, "session_created", {
          sessionId: session.id,
        });
      }
      return c.json({ session }, 201);
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json(
          { error: err.code, message: err.message },
          err.code === "SESSION_BUSY" ? 409 : 400,
        );
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.patch("/api/v1/sessions/:id", async (c) => {
    try {
      const sessionId = c.req.param("id");
      const raw = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      if (raw.title !== undefined && raw.title !== null && typeof raw.title !== "string") {
        return c.json({ error: "INVALID_TITLE", message: "title must be a string or null" }, 400);
      }
      const includeSubtree = raw.includeSubtree === true;
      const parsed = SessionUpdateInputSchema.parse(raw);
      const existing = ctx.orchestrator.getSession(sessionId);
      if (!existing) {
        return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
      }
      if (parsed.workstreamId) {
        if (parsed.workstreamId !== existing.workstreamId) {
          const ws = ctx.orchestrator.getWorkstream(parsed.workstreamId);
          if (ws && ws.status === "archived") {
            return c.json(
              { error: "WORKSTREAM_ARCHIVED", message: `Workstream "${ws.title}" is archived` },
              400,
            );
          }
        }
      }

      if (parsed.baseRef) {
        assertSafeGitRef(parsed.baseRef, "baseRef");
      }
      if (parsed.branchName) {
        assertSafeGitRef(parsed.branchName, "branchName");
      }

      const sessionNode = ctx.orchestrator.getNode(existing.nodeId);
      const validateNodePath = (candidate: string, label: string) => {
        if (
          hasGitPathSegment(candidate) ||
          (sessionNode && hasGitPathSegment(normalizeRemotePath(sessionNode.platform, candidate)))
        ) {
          return c.json(
            {
              error: "INVALID_PATH",
              message: `${label} "${candidate}" contains a disallowed .git path segment.`,
            },
            400,
          );
        }
        if (
          sessionNode &&
          (!isPathPlatformCompatible(sessionNode.platform, candidate) ||
            (sessionNode.allowedRoots.length > 0 &&
              !isUnderRemoteRoot(sessionNode.platform, candidate, sessionNode.allowedRoots)))
        ) {
          return c.json(
            {
              error: "PATH_OUTSIDE_ALLOWED_ROOTS",
              message: `${label} "${candidate}" is outside allowedRoots for node "${sessionNode.id}".`,
            },
            400,
          );
        }
        return null;
      };

      if (typeof parsed.worktreePath === "string") {
        const pathErr = validateNodePath(parsed.worktreePath, "Worktree path");
        if (pathErr) return pathErr;
      }
      if (typeof parsed.repoPath === "string") {
        const pathErr = validateNodePath(parsed.repoPath, "Repository path");
        if (pathErr) return pathErr;
      }

      // Best-effort live Git inspection when binding a worktree path on an online node
      let enrichedPatch = parsed;
      if (
        typeof parsed.worktreePath === "string" &&
        sessionNode &&
        ctx.nodeBridge.isNodeConnected(sessionNode.id) &&
        (parsed.branchName === undefined || parsed.repoPath === undefined)
      ) {
        const liveStatus = await ctx.nodeBridge
          .callNodeRpc<WorktreeStatus>(
            sessionNode.id,
            "worktree.status",
            { worktreePath: parsed.worktreePath, includeRefs: true },
            { priority: "normal", timeoutMs: 5_000 },
          )
          .catch(() => null);
        if (liveStatus && liveStatus.exists !== false) {
          enrichedPatch = {
            ...parsed,
            ...(parsed.branchName === undefined && liveStatus.branch
              ? { branchName: liveStatus.branch }
              : {}),
            ...(parsed.repoPath === undefined && liveStatus.repoPath
              ? { repoPath: liveStatus.repoPath }
              : {}),
          };
        }
      }

      const {
        canRun: sidechatCanRunPatch,
        closed: sidechatClosedPatch,
        tags: rawTagsPatch,
        ...restSessionPatch
      } = enrichedPatch;
      const sessionPatch = {
        ...restSessionPatch,
        ...(rawTagsPatch !== undefined
          ? { tags: normalizeSessionTags(rawTagsPatch.map((t) => redactSecrets(t))) }
          : {}),
      };
      const hasSidechatFieldPatch =
        sidechatCanRunPatch !== undefined || sidechatClosedPatch !== undefined;
      if (hasSidechatFieldPatch && existing.edgeKind !== "sidechat") {
        return c.json(
          {
            error: "VALIDATION_ERROR",
            message: `Session "${sessionId}" is not a sidechat session`,
          },
          400,
        );
      }

      let updatedSessionIds: string[] | undefined;
      let session: SessionRecord | null;
      if (sessionPatch.workstreamId !== undefined && includeSubtree) {
        const bindRes = ctx.orchestrator.bindSessionToWorkstream(
          sessionId,
          sessionPatch.workstreamId ?? null,
          { includeSubtree: true },
        );
        updatedSessionIds = bindRes.updatedSessionIds;
        const { workstreamId: _ignoredWsId, ...restPatch } = sessionPatch;
        session =
          Object.keys(restPatch).length > 0
            ? ctx.orchestrator.updateSession(sessionId, restPatch)
            : ctx.orchestrator.getSession(sessionId);
      } else {
        session =
          Object.keys(sessionPatch).length > 0
            ? ctx.orchestrator.updateSession(sessionId, sessionPatch)
            : existing;
      }
      if (hasSidechatFieldPatch && session) {
        session = ctx.orchestrator.updateSidechat(sessionId, {
          ...(sidechatCanRunPatch !== undefined ? { canRun: sidechatCanRunPatch } : {}),
          ...(sidechatClosedPatch !== undefined ? { closed: sidechatClosedPatch } : {}),
        });
      }
      if (!session) {
        return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
      }
      if (existing.edgeKind === "sidechat") {
        const sidechat = ctx.orchestrator.toSidechatSummary(
          ctx.services.turnLifecycle.mergeLiveSessionUsage(session),
        );
        const resolvedParentId = sidechat.parentSessionId || session.parentSessionId;
        const parentActiveSidechatsCount = resolvedParentId
          ? (ctx.orchestrator.computeSessionDerivedState(resolvedParentId)?.activeSidechatsCount ??
              0)
          : 0;
        ctx.broadcastUi({
          scope: "durable",
          event: {
            kind: "sidechat_updated",
            sessionId: session.id,
            payload: {
              action: "updated",
              parentSessionId: resolvedParentId,
              parentActiveSidechatsCount,
              sidechatId: session.id,
              sidechat,
            },
            createdAt: Date.now(),
          },
        });
      }
      let cancelledWakeupsCount = 0;
      if (parsed.archived === true && session.archived) {
        if (parsed.cancelPendingWakeups === true) {
          const leak = ctx.orchestrator.computeArchiveLeakGuardSummary(sessionId, [sessionId]);
          cancelledWakeupsCount = ctx.orchestrator.cancelPendingWakeupsForSessions(
            leak.chainSessionIds,
          );
          if (cancelledWakeupsCount > 0) {
            ctx.broadcastUi({
              scope: "durable",
              event: {
                kind: "cron_updated",
                sessionId,
                payload: {
                  action: "cancelled",
                  reason: "session_archived",
                  sessionId,
                  cancelledWakeupsCount,
                },
                createdAt: Date.now(),
              },
            });
          }
        }
        ctx.services.browser.reclaimSessionBrowserLeases(sessionId);
        if (
          ctx.services.browser.cleanupSessionTakeoverRuntimeState(sessionId, {
            unpauseOnNode: false,
          })
        ) {
          ctx.services.browser.broadcastBrowserTakeoversUpdated("superseded", undefined, {
            reason: "session_archived",
            sessionId,
          });
        }
      }
      if (parsed.parentWakeupMode !== undefined && existing.parentWakeupMode !== session.parentWakeupMode) {
        ctx.broadcastUi({
          scope: "durable",
          event: {
            kind: "session_updated",
            sessionId: session.id,
            ...(session.workstreamId ? { workstreamId: session.workstreamId } : {}),
            payload: {
              action: "parent_wakeup_mode_updated",
              sessionId: session.id,
              parentWakeupMode: session.parentWakeupMode,
              ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
            },
            createdAt: Date.now(),
          },
        });
      }
      if (parsed.workstreamId !== undefined && existing.workstreamId !== session.workstreamId) {
        if (existing.workstreamId) {
          ctx.broadcastWorkstreamUpdate(existing.workstreamId, "sessions_bound", {
            updatedSessionIds: updatedSessionIds ?? [sessionId],
          });
        }
        if (session.workstreamId) {
          ctx.broadcastWorkstreamUpdate(session.workstreamId, "sessions_bound", {
            updatedSessionIds: updatedSessionIds ?? [sessionId],
          });
        }
      }
      return c.json({
        session: ctx.services.turnLifecycle.mergeLiveSessionUsage(session),
        ...(updatedSessionIds ? { updatedSessionIds } : {}),
        ...(cancelledWakeupsCount > 0 ? { cancelledWakeupsCount } : {}),
      });
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status = err.code.endsWith("_NOT_FOUND")
          ? 404
          : err.code === "FORBIDDEN_PERMISSION_ESCALATION"
            ? 403
            : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.delete("/api/v1/sessions/:id", (c) => {
    const sessionId = c.req.param("id");
    const existing = ctx.orchestrator.getSession(sessionId);
    const pendingApprovalsBefore = ctx.orchestrator.listPendingApprovals(200);
    const pendingTakeoversBefore = ctx.orchestrator.listPendingBrowserTakeovers();
    const active = ctx.orchestrator.getActiveRun(sessionId);
    const cancelNodeId = active?.nodeId ?? existing?.nodeId;
    if (cancelNodeId && ctx.nodeBridge.isNodeConnected(cancelNodeId)) {
      ctx.nodeBridge.sendNodeNotification(
        cancelNodeId,
        "session.cancel",
        {
          sessionId,
          ...(active ? { runId: active.runId } : {}),
          newGeneration: (active?.generation ?? existing?.generation ?? 1) + 1,
          reason: "session_deleted",
        },
        "control",
      );
    }
    const res = ctx.orchestrator.deleteSession(sessionId);
    if (!res.deleted) {
      return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
    }
    const deletedSet = new Set(res.deletedSessionIds);
    const cancelledApprovals = pendingApprovalsBefore
      .filter((a) => deletedSet.has(a.sessionId))
      .map((a) => a.approvalId);
    const deletedTakeovers = pendingTakeoversBefore
      .filter((t) => deletedSet.has(t.sessionId))
      .map((t) => t.id);
    for (const deletedId of res.deletedSessionIds) {
      ctx.services.turnLifecycle.cleanupDeletedSessionMemory(deletedId);
    }
    ctx.services.delegation.wakeAffectedBatchParents(res.affectedBatchParents);
    const now = Date.now();
    let deletedSidechatParentId: string | null = null;
    let deletedSidechatParentActiveCount: number | undefined;
    if (existing?.edgeKind === "sidechat" && existing.parentSessionId) {
      let target = ctx.orchestrator.getSession(existing.parentSessionId);
      const visited = new Set<string>();
      while (target && target.rolledOverTo !== null && !visited.has(target.id)) {
        visited.add(target.id);
        const next = ctx.orchestrator.getSession(target.rolledOverTo);
        if (!next) break;
        target = next;
      }
      deletedSidechatParentId = target?.id ?? existing.parentSessionId;
      deletedSidechatParentActiveCount =
        ctx.orchestrator.computeSessionDerivedState(deletedSidechatParentId)?.activeSidechatsCount ??
        0;
    }
    ctx.broadcastUi({
      scope: "durable",
      event: {
        kind: "session_deleted",
        sessionId,
        payload: {
          sessionId,
          ...(deletedSidechatParentId
            ? {
                parentSessionId: deletedSidechatParentId,
                edgeKind: "sidechat",
                parentActiveSidechatsCount: deletedSidechatParentActiveCount ?? 0,
              }
            : {}),
          deletedSessionIds: res.deletedSessionIds,
          cancelledApprovals,
        },
        createdAt: now,
      },
    });
    if (cancelledApprovals.length > 0) {
      ctx.broadcastUi({
        scope: "durable",
        event: {
          kind: "approvals_updated",
          sessionId,
          payload: {
            reason: "session_deleted",
            sessionId,
            cancelledApprovals,
          },
          createdAt: now,
        },
      });
    }
    if (deletedTakeovers.length > 0) {
      ctx.services.browser.broadcastBrowserTakeoversUpdated("deleted", undefined, {
        reason: "session_deleted",
        sessionId,
        deletedTakeoverIds: deletedTakeovers,
      });
    }
    if (existing?.workstreamId) {
      ctx.broadcastWorkstreamUpdate(existing.workstreamId, "session_deleted", {
        sessionId,
        deletedSessionIds: res.deletedSessionIds,
      });
    }
    return c.json({ ...res, cancelledApprovals });
  });

  app.delete("/api/v1/sessions/:id/plan", (c) => {
    const sessionId = c.req.param("id");
    const res = ctx.orchestrator.clearSessionPlan(sessionId);
    if (!res) {
      return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
    }
    const mergedSession = ctx.services.turnLifecycle.mergeLiveSessionUsage(res.session);
    if (res.cleared) {
      ctx.broadcastUi({
        scope: "durable",
        event: {
          kind: "session_updated",
          sessionId: mergedSession.id,
          payload: {
            action: "plan_cleared",
            sessionId: mergedSession.id,
            latestPlan: null,
          },
          createdAt: Date.now(),
        },
      });
    }
    return c.json({
      ok: true,
      sessionId: mergedSession.id,
      cleared: res.cleared,
      session: mergedSession,
    });
  });

  const handleSubmitTurn = async (c: Context) => {
    try {
      const sessionId = c.req.param("id") ?? "";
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
      const parsed = SubmitTurnRequestSchema.safeParse(rawBody);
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
      const targetSession = ctx.orchestrator.getSession(sessionId);
      const cachedNativeCommands = targetSession
        ? ctx.services.nativeCapabilities.getSessionSnapshot(targetSession).availableCommands
        : undefined;
      const blockedSlash = detectBlockedNativeSlashPrompt(body.userPrompt, cachedNativeCommands);
      if (blockedSlash.blocked) {
        return c.json(
          {
            error: "NATIVE_SLASH_BLOCKED",
            command: blockedSlash.command,
            message:
              blockedSlash.message ??
              `Native slash command "${blockedSlash.command ?? ""}" is blocked by Nous control-plane policy.`,
          },
          400,
        );
      }
      const callerId = c.req.header("x-caller-id") ?? "http";
      const requestId = c.req.header("idempotency-key") ?? randomUUID();
      const reqBaseUrl = ctx.resolveRequestBaseUrl({
        host: c.req.header("host"),
        xForwardedProto: c.req.header("x-forwarded-proto"),
      });
      const resolvedArtifacts = ctx.services.turnLifecycle.resolveTurnArtifacts(
        body.artifacts,
        reqBaseUrl,
      );

      const receipt = await ctx.services.turnLifecycle.submitTurnWithBriefRefreshAsync({
        callerId,
        requestId,
        sessionId,
        userPrompt: body.userPrompt,
        ...(body.clientMessageId ? { clientMessageId: body.clientMessageId } : {}),
        cwd: body.cwd,
        systemPrompt: body.systemPrompt,
        ...(typeof body.systemContextUpdate === "string" && body.systemContextUpdate.trim()
          ? { systemContextUpdate: body.systemContextUpdate }
          : {}),
        ...(typeof body.ephemeralContext === "string" && body.ephemeralContext.trim()
          ? { ephemeralContext: body.ephemeralContext.trim() }
          : {}),
        ...(typeof body.displayPreview === "string" && body.displayPreview.trim()
          ? { displayPreview: body.displayPreview.trim() }
          : {}),
        ...(body.allowNewRootOnBudgetExceeded === true
          ? { allowNewRootOnBudgetExceeded: true }
          : {}),
        artifacts: resolvedArtifacts,
        permissionLevel: body.permissionLevel,
        ...(body.permissionMode !== undefined ? { permissionMode: body.permissionMode } : {}),
        acpPermissionPolicy: body.acpPermissionPolicy,
        mcpServers: body.mcpServers && body.mcpServers.length > 0 ? body.mcpServers : undefined,
        ...(body.additionalReadDirs && body.additionalReadDirs.length > 0
          ? { additionalReadDirs: body.additionalReadDirs }
          : {}),
        useSandbox: body.useSandbox ?? ctx.defaultUseSandbox,
        ...(body.effort !== undefined ? { effort: body.effort } : {}),
        ...(body.fast !== undefined ? { fast: body.fast } : {}),
        ...(body.completionCallback ? { completionCallback: body.completionCallback } : {}),
      });
      const safeReceipt = receipt.continuityBrief
        ? { ...receipt, continuityBrief: redactSecrets(receipt.continuityBrief) }
        : receipt;
      return c.json(safeReceipt, 202);
    } catch (err) {
      if (err instanceof IdempotencyConflictError) {
        return c.json({ error: "IDEMPOTENCY_CONFLICT", message: err.message }, 409);
      }
      if (err instanceof GuardrailError) {
        if (err.code === "BUDGET_LIMIT_EXCEEDED") {
          return c.json(
            { error: err.code, message: err.message, ...(err.details ?? {}) },
            429,
          );
        }
        return c.json(
          { error: err.code, message: err.message },
          err.code === "SESSION_BUSY" ? 409 : 400,
        );
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "INVALID_REQUEST", message: err.message }, 400);
      }
      throw err;
    }
  };

  app.post("/api/v1/sessions/:id/turns", handleSubmitTurn);
  app.post("/api/v1/sessions/:id/messages", handleSubmitTurn);

  app.post("/api/v1/sessions/:id/steer", async (c) => {
    try {
      const sessionId = c.req.param("id");
      const rawBody = await c.req.json().catch(() => ({}));
      const parsedBody = SessionSteerRequestSchema.safeParse(rawBody);
      if (!parsedBody.success) {
        return c.json(
          {
            error: "INVALID_STEER",
            message: parsedBody.error.issues[0]?.message ?? "Invalid steer request payload",
          },
          400,
        );
      }
      const body = parsedBody.data;
      const strategy = body.strategy ?? "auto";
      const requestedSteerId = body.steerId?.trim() || undefined;
      const reqBaseUrl = ctx.resolveRequestBaseUrl({
        host: c.req.header("host"),
        xForwardedProto: c.req.header("x-forwarded-proto"),
      });
      const resolvedArtifacts = ctx.services.turnLifecycle.resolveTurnArtifacts(
        body.artifacts,
        reqBaseUrl,
      );
      const rawText = typeof body.text === "string" ? body.text.trim() : "";
      const targetSession = ctx.orchestrator.getSession(sessionId);
      const cachedNativeCommands = targetSession
        ? ctx.services.nativeCapabilities.getSessionSnapshot(targetSession).availableCommands
        : undefined;
      if (rawText) {
        const earlyBlockedSlash = detectBlockedNativeSlashPrompt(rawText, cachedNativeCommands);
        if (earlyBlockedSlash.blocked) {
          return c.json(
            {
              error: "NATIVE_SLASH_BLOCKED",
              command: earlyBlockedSlash.command,
              message:
                earlyBlockedSlash.message ??
                `Native slash command "${earlyBlockedSlash.command ?? ""}" is blocked by Nous control-plane policy.`,
            },
            400,
          );
        }
      }

      const active = ctx.orchestrator.getActiveRun(sessionId);
      if (!active) {
        return c.json({ delivered: false, mode: "not_running" }, 409);
      }

      const existingSteer = requestedSteerId
        ? ctx.orchestrator.findSteerEventById(sessionId, requestedSteerId)
        : null;
      if (existingSteer) {
        if (existingSteer.consumed) {
          return c.json(
            {
              error: "STEER_ALREADY_CONSUMED",
              delivered: false,
              mode: "not_running",
              message: "Steer has already been consumed",
            },
            409,
          );
        }
        if (existingSteer.runId && existingSteer.runId !== active.runId) {
          return c.json(
            {
              error: "STEER_RUN_MISMATCH",
              delivered: false,
              mode: "not_running",
              message: "Steer belongs to a different run",
            },
            409,
          );
        }
      }

      const effectiveArtifacts =
        resolvedArtifacts.length > 0
          ? resolvedArtifacts
          : existingSteer && existingSteer.artifacts.length > 0
            ? ctx.services.turnLifecycle.resolveTurnArtifacts(existingSteer.artifacts, reqBaseUrl, {
                skipUnknown: true,
              })
            : [];
      const text =
        rawText ||
        existingSteer?.text ||
        (effectiveArtifacts.length > 0 ? "[Attached files]" : "");
      if (!text) {
        if (requestedSteerId && !existingSteer) {
          return c.json(
            { error: "STEER_NOT_FOUND", message: `Queued steer "${requestedSteerId}" not found` },
            404,
          );
        }
        return c.json({ error: "INVALID_STEER", message: "text or artifacts is required" }, 400);
      }

      const blockedSlash = detectBlockedNativeSlashPrompt(text, cachedNativeCommands);
      if (blockedSlash.blocked) {
        return c.json(
          {
            error: "NATIVE_SLASH_BLOCKED",
            command: blockedSlash.command,
            message:
              blockedSlash.message ??
              `Native slash command "${blockedSlash.command ?? ""}" is blocked by Nous control-plane policy.`,
          },
          400,
        );
      }

      const steerId = requestedSteerId ?? `str_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const result = await ctx.nodeBridge.callNodeRpc<{ delivered: boolean; mode: string }>(
        active.nodeId,
        "session.steer",
        {
          sessionId,
          runId: active.runId,
          generation: active.generation,
          steerId,
          text,
          strategy,
          ...(effectiveArtifacts.length > 0 ? { artifacts: effectiveArtifacts } : {}),
        },
        { priority: "control", timeoutMs: 10_000 },
      );
      if (result.delivered && !existingSteer) {
        ctx.orchestrator.recordSteerEvent({
          sessionId,
          runId: active.runId,
          generation: active.generation,
          steerId,
          text,
          mode: result.mode,
          ...(effectiveArtifacts.length > 0 ? { artifacts: effectiveArtifacts } : {}),
        });
      }
      return c.json({
        ok: result.delivered,
        runId: active.runId,
        steerId,
        ...(existingSteer ? { upgraded: true } : {}),
        ...result,
      });
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json(
          { error: err.code, message: err.message },
          err.code === "SESSION_BUSY" ? 409 : 400,
        );
      }
      throw err;
    }
  });

  // ---------- Session Follow-Up Prompt Queue (Non-Interrupting Multi-Turn Staging) ----------

  app.get("/api/v1/sessions/:id/queue", (c) => {
    try {
      const sessionId = c.req.param("id");
      const queue = ctx.orchestrator.listSessionQueue(sessionId);
      return c.json({ queue });
    } catch (err) {
      if (err instanceof GuardrailError && err.code === "SESSION_NOT_FOUND") {
        return c.json({ error: err.code, message: err.message }, 404);
      }
      throw err;
    }
  });

  app.post("/api/v1/sessions/:id/queue", async (c) => {
    try {
      const sessionId = c.req.param("id");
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
      const parsed = EnqueueTurnRequestSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          {
            error: "VALIDATION_ERROR",
            message: parsed.error.issues
              .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
              .join("; "),
          },
          400,
        );
      }
      const targetSession = ctx.orchestrator.getSession(sessionId);
      if (!targetSession) {
        return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
      }
      const cachedNativeCommands =
        ctx.services.nativeCapabilities.getSessionSnapshot(targetSession).availableCommands;
      const blockedSlash = detectBlockedNativeSlashPrompt(
        parsed.data.userPrompt,
        cachedNativeCommands,
      );
      if (blockedSlash.blocked) {
        return c.json(
          {
            error: "NATIVE_SLASH_BLOCKED",
            command: blockedSlash.command,
            message:
              blockedSlash.message ??
              `Native slash command "${blockedSlash.command ?? ""}" is blocked by Nous control-plane policy.`,
          },
          400,
        );
      }

      const reqBaseUrl = ctx.resolveRequestBaseUrl({
        host: c.req.header("host"),
        xForwardedProto: c.req.header("x-forwarded-proto"),
      });
      const resolvedArtifacts = ctx.services.turnLifecycle.resolveTurnArtifacts(
        parsed.data.artifacts,
        reqBaseUrl,
      );

      const enqueued = ctx.orchestrator.enqueueTurn(sessionId, {
        userPrompt: parsed.data.userPrompt,
        artifacts: resolvedArtifacts,
        cwd: parsed.data.cwd,
      });
      ctx.services.outboxAndEvents.broadcastSessionQueueUpdated(sessionId, enqueued.queue);

      let dispatched = false;
      let receipt: ReturnType<CoreOrchestrator["submitTurn"]> | undefined;
      let finalQueue = enqueued.queue;
      if (parsed.data.dispatchIfIdle === true && !enqueued.queue.paused) {
        const drain = await ctx.services.outboxAndEvents.drainSessionQueueIfIdle(sessionId, {
          cwd: parsed.data.cwd,
          callerId: c.req.header("x-caller-id") ?? "http:queue",
        });
        dispatched = drain.dispatched;
        receipt = drain.receipt;
        if (drain.queue) {
          finalQueue = drain.queue;
        }
      }

      return c.json(
        {
          item: enqueued.item,
          queue: finalQueue,
          dispatched,
          ...(receipt ? { receipt } : {}),
        },
        201,
      );
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status = err.code.endsWith("_NOT_FOUND") ? 404 : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/sessions/:id/queue/resume", async (c) => {
    try {
      const sessionId = c.req.param("id");
      const rawBody = await c.req.json().catch(() => ({}));
      const parsed = ResumeSessionQueueRequestSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          {
            error: "VALIDATION_ERROR",
            message: parsed.error.issues
              .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
              .join("; "),
          },
          400,
        );
      }
      const resumedQueue = ctx.orchestrator.resumeSessionQueue(sessionId);
      ctx.services.outboxAndEvents.broadcastSessionQueueUpdated(sessionId, resumedQueue);

      const drain = await ctx.services.outboxAndEvents.drainSessionQueueIfIdle(sessionId, {
        cwd: parsed.data.cwd,
        callerId: c.req.header("x-caller-id") ?? "http:queue_resume",
      });
      const safeReceipt = drain.receipt?.continuityBrief
        ? { ...drain.receipt, continuityBrief: redactSecrets(drain.receipt.continuityBrief) }
        : drain.receipt;
      return c.json({
        ok: true,
        dispatched: drain.dispatched,
        ...(safeReceipt ? { receipt: safeReceipt } : {}),
        queue: drain.queue ?? resumedQueue,
      });
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status = err.code.endsWith("_NOT_FOUND") ? 404 : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      throw err;
    }
  });

  app.patch("/api/v1/sessions/:id/queue/:itemId", async (c) => {
    try {
      const sessionId = c.req.param("id");
      const itemId = c.req.param("itemId");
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
      const parsed = UpdateQueuedTurnRequestSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          {
            error: "VALIDATION_ERROR",
            message: parsed.error.issues
              .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
              .join("; "),
          },
          400,
        );
      }
      if (parsed.data.userPrompt !== undefined) {
        const targetSession = ctx.orchestrator.getSession(sessionId);
        if (targetSession) {
          const cachedNativeCommands =
            ctx.services.nativeCapabilities.getSessionSnapshot(targetSession).availableCommands;
          const blockedSlash = detectBlockedNativeSlashPrompt(
            parsed.data.userPrompt,
            cachedNativeCommands,
          );
          if (blockedSlash.blocked) {
            return c.json(
              {
                error: "NATIVE_SLASH_BLOCKED",
                command: blockedSlash.command,
                message:
                  blockedSlash.message ??
                  `Native slash command "${blockedSlash.command ?? ""}" is blocked by Nous control-plane policy.`,
              },
              400,
            );
          }
        }
      }
      const updated = ctx.orchestrator.updateQueuedTurn(sessionId, itemId, parsed.data);
      ctx.services.outboxAndEvents.broadcastSessionQueueUpdated(sessionId, updated.queue);
      return c.json({ item: updated.item, queue: updated.queue });
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status = err.code.endsWith("_NOT_FOUND") ? 404 : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      throw err;
    }
  });

  app.delete("/api/v1/sessions/:id/queue/:itemId", (c) => {
    try {
      const sessionId = c.req.param("id");
      const itemId = c.req.param("itemId");
      const res = ctx.orchestrator.removeQueuedTurn(sessionId, itemId);
      ctx.services.outboxAndEvents.broadcastSessionQueueUpdated(sessionId, res.queue);
      return c.json({ ok: true, removed: res.removed, queue: res.queue });
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status = err.code.endsWith("_NOT_FOUND") ? 404 : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      throw err;
    }
  });

  app.delete("/api/v1/sessions/:id/queue", (c) => {
    try {
      const sessionId = c.req.param("id");
      const res = ctx.orchestrator.clearSessionQueue(sessionId);
      ctx.services.outboxAndEvents.broadcastSessionQueueUpdated(sessionId, res.queue);
      return c.json({ ok: true, clearedCount: res.clearedCount, queue: res.queue });
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status = err.code.endsWith("_NOT_FOUND") ? 404 : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      throw err;
    }
  });

  app.post("/api/v1/sessions/:id/queue/:itemId/promote-steer", async (c) => {
    try {
      const sessionId = c.req.param("id");
      const itemId = c.req.param("itemId");
      const rawBody = (await c.req.json().catch(() => ({}))) as { strategy?: unknown };
      let strategy: "auto" | "interrupt" | "followup" = "auto";
      if (rawBody.strategy !== undefined) {
        const parsedStrategy = SteerStrategySchema.safeParse(rawBody.strategy);
        if (!parsedStrategy.success) {
          return c.json(
            {
              error: "INVALID_STEER",
              message: parsedStrategy.error.issues[0]?.message ?? "Invalid steer strategy",
            },
            400,
          );
        }
        strategy = parsedStrategy.data;
      }
      const active = ctx.orchestrator.getActiveRun(sessionId);
      if (!active) {
        return c.json(
          {
            error: "SESSION_NOT_RUNNING",
            delivered: false,
            mode: "not_running",
            message: "Session has no active run to steer",
          },
          409,
        );
      }
      const promoted = ctx.orchestrator.promoteQueuedTurnToSteer(sessionId, itemId);
      ctx.services.outboxAndEvents.broadcastSessionQueueUpdated(sessionId, promoted.queue);

      const reqBaseUrl = ctx.resolveRequestBaseUrl({
        host: c.req.header("host"),
        xForwardedProto: c.req.header("x-forwarded-proto"),
      });
      const resolvedArtifacts = ctx.services.turnLifecycle.resolveTurnArtifacts(
        promoted.item.artifacts,
        reqBaseUrl,
        { skipUnknown: true },
      );
      const steerId = `str_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      try {
        const result = await ctx.nodeBridge.callNodeRpc<{ delivered: boolean; mode: string }>(
          active.nodeId,
          "session.steer",
          {
            sessionId,
            runId: active.runId,
            generation: active.generation,
            steerId,
            text: promoted.item.userPrompt,
            strategy,
            ...(resolvedArtifacts.length > 0 ? { artifacts: resolvedArtifacts } : {}),
          },
          { priority: "control", timeoutMs: 10_000 },
        );
        if (!result.delivered) {
          const restored = ctx.orchestrator.requeueTurnAtFront(sessionId, promoted.item.id);
          if (restored) {
            ctx.services.outboxAndEvents.broadcastSessionQueueUpdated(sessionId, restored);
          }
          return c.json(
            {
              ok: false,
              delivered: false,
              runId: active.runId,
              steerId,
              mode: result.mode,
              queue: restored ?? promoted.queue,
            },
            409,
          );
        }
        ctx.orchestrator.recordSteerEvent({
          sessionId,
          runId: active.runId,
          generation: active.generation,
          steerId,
          text: promoted.item.userPrompt,
          mode: result.mode,
          ...(resolvedArtifacts.length > 0 ? { artifacts: resolvedArtifacts } : {}),
        });
        return c.json({
          ok: true,
          delivered: true,
          runId: active.runId,
          steerId,
          mode: result.mode,
          promotedItem: promoted.item,
          queue: promoted.queue,
        });
      } catch (rpcErr) {
        const restored = ctx.orchestrator.requeueTurnAtFront(sessionId, promoted.item.id);
        if (restored) {
          ctx.services.outboxAndEvents.broadcastSessionQueueUpdated(sessionId, restored);
        }
        throw rpcErr;
      }
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status = err.code.endsWith("_NOT_FOUND")
          ? 404
          : err.code === "SESSION_BUSY"
            ? 409
            : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      throw err;
    }
  });

  app.post("/api/v1/sessions/:id/retry", async (c) => {
    try {
      const sessionId = c.req.param("id");
      const session = ctx.orchestrator.getSession(sessionId);
      if (!session) {
        return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
      }
      if (session.status === "closed") {
        return c.json({ error: "SESSION_CLOSED", message: `Session "${sessionId}" is closed` }, 400);
      }
      if (isActiveTurnStatus(session.status) || ctx.orchestrator.isSessionBusy(sessionId)) {
        return c.json(
          { error: "SESSION_BUSY", message: `Session "${sessionId}" already has an active turn` },
          409,
        );
      }
      const events = ctx.orchestrator.listSessionEvents(sessionId, { tail: 200 });
      let lastUserPrompt = "";
      let lastRawArtifacts: unknown[] | undefined;
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const ev = events[i]!;
        if (ev.kind !== "user_msg") continue;
        const payload = ev.payload as { text?: unknown; artifacts?: unknown } | null;
        if (payload && typeof payload.text === "string" && payload.text.trim()) {
          lastUserPrompt = payload.text;
          if (Array.isArray(payload.artifacts)) {
            lastRawArtifacts = payload.artifacts;
          }
          break;
        }
      }
      if (!lastUserPrompt) {
        return c.json(
          { error: "NO_USER_TURN_TO_RETRY", message: "No previous user prompt found to retry" },
          400,
        );
      }
      const body = (await c.req.json().catch(() => ({}))) as {
        cwd?: string;
        useSandbox?: boolean;
      };
      const bot = ctx.orchestrator.getBot(session.botId);
      const cwd =
        (typeof body.cwd === "string" && body.cwd.trim() ? body.cwd.trim() : undefined) ??
        ctx.sessionLastCwd.get(sessionId) ??
        (session.worktreePath?.trim() || undefined) ??
        (bot?.homeDir?.trim() || undefined) ??
        ctx.defaultCwd ??
        process.cwd();
      const reqBaseUrl = ctx.resolveRequestBaseUrl({
        host: c.req.header("host"),
        xForwardedProto: c.req.header("x-forwarded-proto"),
      });
      const resolvedArtifacts = ctx.services.turnLifecycle.resolveTurnArtifacts(
        lastRawArtifacts,
        reqBaseUrl,
        { skipUnknown: true },
      );
      const callerId = c.req.header("x-caller-id") ?? "http:retry";
      const requestId = c.req.header("idempotency-key") ?? `retry_${randomUUID()}`;
      const receipt = await ctx.services.turnLifecycle.submitTurnWithBriefRefreshAsync({
        callerId,
        requestId,
        sessionId,
        userPrompt: lastUserPrompt,
        cwd,
        ...(resolvedArtifacts.length > 0 ? { artifacts: resolvedArtifacts } : {}),
        useSandbox: body.useSandbox ?? ctx.defaultUseSandbox,
        wakeParent: "inherit",
      });
      const safeReceipt = receipt.continuityBrief
        ? { ...receipt, continuityBrief: redactSecrets(receipt.continuityBrief) }
        : receipt;
      return c.json(safeReceipt, 202);
    } catch (err) {
      if (err instanceof IdempotencyConflictError) {
        return c.json({ error: "IDEMPOTENCY_CONFLICT", message: err.message }, 409);
      }
      if (err instanceof GuardrailError) {
        return c.json(
          { error: err.code, message: err.message },
          err.code === "SESSION_BUSY" ? 409 : 400,
        );
      }
      throw err;
    }
  });

  app.post("/api/v1/sessions/:id/cancel", async (c) => {
    const sessionId = c.req.param("id");
    const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
    const pendingTakeoversBefore = ctx.orchestrator.listPendingBrowserTakeovers();
    const res = ctx.orchestrator.cancelSessionTree(sessionId, body.reason);
    const cancelledSet = new Set(res.cancelledSessionIds);
    const cancelledTakeovers = pendingTakeoversBefore
      .filter((t) => cancelledSet.has(t.sessionId))
      .map((t) => t.id);
    let runtimeChanged = cancelledTakeovers.length > 0;
    for (const cancelledId of res.cancelledSessionIds) {
      ctx.services.outboxAndEvents.pauseSessionQueueOnAbnormalExit(
        cancelledId,
        body.reason || "turn_cancelled",
      );
      ctx.services.browser.reclaimSessionBrowserLeases(cancelledId);
      if (
        ctx.services.browser.cleanupSessionTakeoverRuntimeState(cancelledId, {
          unpauseOnNode: false,
        })
      ) {
        runtimeChanged = true;
      }
    }
    if (runtimeChanged) {
      ctx.services.browser.broadcastBrowserTakeoversUpdated("cancelled", undefined, {
        reason: "session_cancel",
        sessionIds: res.cancelledSessionIds,
        cancelledTakeoverIds: cancelledTakeovers,
      });
    }
    for (const extId of res.cancelledExternalDelegationIds) {
      const rec = ctx.orchestrator.getExternalDelegation(extId);
      if (rec) {
        broadcastExternalDelegationUpdated(ctx, rec, "updated");
      }
    }
    ctx.services.delegation.wakeAffectedBatchParents(res.affectedBatchParents);
    return c.json(res);
  });

  app.post("/api/v1/sessions/:id/switch-model", async (c) => {
    const sessionId = c.req.param("id");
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
      return c.json({ error: "INVALID_REQUEST", message: "Request body must be a JSON object" }, 400);
    }
    const body = rawBody as {
      provider?: unknown;
      model?: unknown;
      effort?: unknown;
      contextWindowTokens?: unknown;
    };
    const prev = ctx.orchestrator.getSession(sessionId);
    if (!prev) {
      return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
    }
    const requestedProvider =
      typeof body.provider === "string" && body.provider.trim().length > 0
        ? body.provider.trim()
        : undefined;
    if (body.provider !== undefined && body.provider !== null && typeof body.provider !== "string") {
      return c.json({ error: "INVALID_REQUEST", message: "provider must be a string" }, 400);
    }
    if (typeof body.model !== "string" || body.model.trim().length === 0) {
      return c.json({ error: "INVALID_REQUEST", message: "model must be a non-empty string" }, 400);
    }
    const targetModel = body.model.trim();
    const targetProvider = requestedProvider ?? prev.provider;

    let requestedEffort: EffortLevel | undefined;
    if (body.effort !== undefined && body.effort !== null && body.effort !== "") {
      const parsedEffort = EffortLevelSchema.safeParse(body.effort);
      if (!parsedEffort.success) {
        return c.json(
          {
            error: "INVALID_EFFORT",
            message: `Invalid effort "${String(body.effort)}". Expected one of: ${EffortLevelSchema.options.join(", ")}.`,
          },
          400,
        );
      }
      requestedEffort = parsedEffort.data;
    }

    const existingEffortParsed = EffortLevelSchema.safeParse(prev.effort);
    const baseEffort: EffortLevel =
      requestedEffort ?? (existingEffortParsed.success ? existingEffortParsed.data : "medium");
    const clampedEffort =
      targetProvider && targetModel
        ? ctx.services.turnLifecycle.clampEffortForModel({
            nodeId: prev.nodeId,
            provider: targetProvider,
            model: targetModel,
            effort: baseEffort,
          })
        : baseEffort;

    const contextWindowTokens =
      typeof body.contextWindowTokens === "number" &&
      Number.isFinite(body.contextWindowTokens) &&
      body.contextWindowTokens > 0
        ? Math.trunc(body.contextWindowTokens)
        : undefined;

    try {
      const session = ctx.orchestrator.switchModel({
        sessionId,
        ...(requestedProvider ? { provider: requestedProvider } : {}),
        model: targetModel,
        effort: clampedEffort,
        ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
      });
      if (prev.provider !== session.provider) {
        ctx.services.nativeCapabilities.clearSessionSnapshot(sessionId);
      }
      return c.json({ session });
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json(
          { error: err.code, message: err.message },
          err.code === "SESSION_NOT_FOUND" ? 404 : 400,
        );
      }
      throw err;
    }
  });

  app.get("/api/v1/sessions/:id/native-capabilities", (c) => {
    const sessionId = c.req.param("id");
    const session = ctx.orchestrator.getSession(sessionId);
    if (!session) {
      return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
    }
    const snapshot = ctx.services.nativeCapabilities.getSessionSnapshot(session);
    return c.json(snapshot);
  });

  app.post("/api/v1/sessions/:id/mode", async (c) => {
    const sessionId = c.req.param("id");
    const session = ctx.orchestrator.getSession(sessionId);
    if (!session) {
      return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
    }
    if (session.status === "closed") {
      return c.json({ error: "SESSION_CLOSED", message: `Session "${sessionId}" is closed` }, 400);
    }
    const rawBody = await c.req.json().catch(() => null);
    const parsed = SessionSetModeRequestSchema.safeParse(rawBody);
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
    const modeId = parsed.data.modeId;
    const currentSnapshot = ctx.services.nativeCapabilities.getSessionSnapshot(session);
    if (
      currentSnapshot.availableModes.length > 0 &&
      !currentSnapshot.availableModes.some((m) => m.id === modeId)
    ) {
      return c.json(
        {
          error: "INVALID_MODE",
          message: `Mode "${modeId}" is not available for provider "${session.provider}". Available modes: ${currentSnapshot.availableModes.map((m) => m.id).join(", ")}`,
          availableModes: currentSnapshot.availableModes.map((m) => m.id),
        },
        400,
      );
    }

    // L0 Mode Guard: hard-reject any write-capable mode on read-only / non-owner L0 sessions
    const isReadOnly = ctx.orchestrator.isReadOnlyOrNonOwnerSession(sessionId);
    if (isReadOnly && isWriteCapableModeId(modeId, currentSnapshot.availableModes)) {
      return c.json(
        {
          error: "L0_MODE_FORBIDDEN",
          message: `Mode "${modeId}" requires write permissions and is forbidden on L0 read-only session "${sessionId}".`,
        },
        403,
      );
    }

    const updatedSession = ctx.orchestrator.setSessionMode(sessionId, modeId);
    if (!updatedSession) {
      return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
    }

    let appliedLive = false;
    let liveReason: string | undefined;
    let rpcLiveSnapshot: SessionSetModeResult["snapshot"] | undefined;
    const effectivePermission = ctx.orchestrator.getSessionEffectivePermission(sessionId);
    const effectivePermissionMode = ctx.orchestrator.getSessionEffectivePermissionMode(sessionId);
    if (updatedSession.nativeSessionRef && ctx.nodeBridge.isNodeConnected(updatedSession.nodeId)) {
      try {
        const rpcRes = await ctx.nodeBridge.callNodeRpc<SessionSetModeResult>(
          updatedSession.nodeId,
          "session.set_mode",
          {
            sessionId: updatedSession.id,
            provider: updatedSession.provider,
            nativeSessionRef: updatedSession.nativeSessionRef,
            modeId,
            permissionLevel: effectivePermission,
            permissionMode: effectivePermissionMode,
          },
          { priority: "control", timeoutMs: 10_000 },
        );
        appliedLive = Boolean(rpcRes?.applied);
        liveReason = rpcRes?.reason;
        if (appliedLive && rpcRes?.snapshot) {
          rpcLiveSnapshot = rpcRes.snapshot;
        }
      } catch (err) {
        liveReason = err instanceof Error ? err.message : "rpc_failed";
      }
    }

    const broadcasted = ctx.services.nativeCapabilities.recordSessionLocalUpdate({
      session: updatedSession,
      appliedLive,
      snapshot: {
        ...(rpcLiveSnapshot ?? {}),
        provider: updatedSession.provider,
        currentModeId: modeId,
      },
      updatedAt: Date.now(),
    });

    return c.json({
      ok: true,
      session: updatedSession,
      currentModeId: modeId,
      appliedLive,
      ...(liveReason ? { reason: liveReason } : {}),
      snapshot: broadcasted,
    });
  });

  app.post("/api/v1/sessions/:id/config-option", async (c) => {
    const sessionId = c.req.param("id");
    const session = ctx.orchestrator.getSession(sessionId);
    if (!session) {
      return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
    }
    if (session.status === "closed") {
      return c.json({ error: "SESSION_CLOSED", message: `Session "${sessionId}" is closed` }, 400);
    }
    const rawBody = await c.req.json().catch(() => null);
    const parsed = SessionSetConfigOptionRequestSchema.safeParse(rawBody);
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
    const { configId, value } = parsed.data;
    const currentSnapshot = ctx.services.nativeCapabilities.getSessionSnapshot(session);
    const matchedOpt = currentSnapshot.extraConfigOptions.find((o) => o.id === configId);
    if (
      matchedOpt &&
      matchedOpt.options.length > 0 &&
      !matchedOpt.options.some((o) => o.value === value)
    ) {
      return c.json(
        {
          error: "INVALID_CONFIG_OPTION_VALUE",
          message: `Value "${value}" is not valid for config option "${configId}". Allowed values: ${matchedOpt.options.map((o) => o.value).join(", ")}`,
          allowedValues: matchedOpt.options.map((o) => o.value),
        },
        400,
      );
    }

    // L0 Mode Guard: hard-reject any write-capable mode/permission config option on read-only / non-owner L0 sessions
    const isReadOnly = ctx.orchestrator.isReadOnlyOrNonOwnerSession(sessionId);
    const normalizedConfigId = configId.trim().toLowerCase();
    const isModeConfigOption =
      matchedOpt?.category?.trim().toLowerCase() === "mode" ||
      normalizedConfigId === "mode" ||
      normalizedConfigId === "permission_mode" ||
      normalizedConfigId === "collaboration_mode" ||
      normalizedConfigId === "approval_mode" ||
      normalizedConfigId === "approval_policy" ||
      normalizedConfigId === "sandbox_mode" ||
      /^(?:permission|approval|sandbox)[_-]?(?:mode|policy)$/i.test(normalizedConfigId);
    if (
      isReadOnly &&
      isModeConfigOption &&
      isWriteCapableModeId(value, currentSnapshot.availableModes)
    ) {
      return c.json(
        {
          error: "L0_MODE_FORBIDDEN",
          message: `Config option "${configId}=${value}" requires write permissions and is forbidden on L0 read-only session "${sessionId}".`,
        },
        403,
      );
    }

    const updatedSession = ctx.orchestrator.setSessionConfigOption(sessionId, configId, value);
    if (!updatedSession) {
      return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
    }

    let appliedLive = false;
    let liveReason: string | undefined;
    let rpcLiveSnapshot: SessionSetConfigOptionResult["snapshot"] | undefined;
    const effectivePermission = ctx.orchestrator.getSessionEffectivePermission(sessionId);
    const effectivePermissionMode = ctx.orchestrator.getSessionEffectivePermissionMode(sessionId);
    if (updatedSession.nativeSessionRef && ctx.nodeBridge.isNodeConnected(updatedSession.nodeId)) {
      try {
        const rpcRes = await ctx.nodeBridge.callNodeRpc<SessionSetConfigOptionResult>(
          updatedSession.nodeId,
          "session.set_config_option",
          {
            sessionId: updatedSession.id,
            provider: updatedSession.provider,
            nativeSessionRef: updatedSession.nativeSessionRef,
            configId,
            value,
            permissionLevel: effectivePermission,
            permissionMode: effectivePermissionMode,
          },
          { priority: "control", timeoutMs: 10_000 },
        );
        appliedLive = Boolean(rpcRes?.applied);
        liveReason = rpcRes?.reason;
        if (appliedLive && rpcRes?.snapshot) {
          rpcLiveSnapshot = rpcRes.snapshot;
        }
      } catch (err) {
        liveReason = err instanceof Error ? err.message : "rpc_failed";
      }
    }

    const baseExtraOptions = (rpcLiveSnapshot ?? currentSnapshot).extraConfigOptions;
    const updatedExtraOptions = baseExtraOptions.map((opt) =>
      opt.id === configId ? { ...opt, currentValue: value } : opt,
    );
    const broadcasted = ctx.services.nativeCapabilities.recordSessionLocalUpdate({
      session: updatedSession,
      appliedLive,
      snapshot: {
        ...(rpcLiveSnapshot ?? {}),
        provider: updatedSession.provider,
        extraConfigOptions: updatedExtraOptions,
      },
      updatedAt: Date.now(),
    });

    return c.json({
      ok: true,
      session: updatedSession,
      configId,
      value,
      appliedLive,
      ...(liveReason ? { reason: liveReason } : {}),
      snapshot: broadcasted,
    });
  });

  app.post("/api/v1/sessions/:id/compact", async (c) => {
    try {
      const sessionId = c.req.param("id");
      const session = ctx.orchestrator.getSession(sessionId);
      if (!session) {
        return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
      }
      if (session.status === "closed" || session.rolledOverTo !== null) {
        return c.json({ error: "SESSION_CLOSED", message: `Session "${sessionId}" is closed` }, 400);
      }
      if (isActiveTurnStatus(session.status) || ctx.orchestrator.isSessionBusy(sessionId)) {
        return c.json(
          { error: "SESSION_BUSY", message: `Session "${sessionId}" already has an active turn` },
          409,
        );
      }
      const body = (await c.req.json().catch(() => ({}))) as {
        cwd?: string;
        useSandbox?: boolean;
      };
      const bot = ctx.orchestrator.getBot(session.botId);
      const cwd =
        (typeof body.cwd === "string" && body.cwd.trim() ? body.cwd.trim() : undefined) ??
        ctx.sessionLastCwd.get(sessionId) ??
        (session.worktreePath?.trim() || undefined) ??
        (bot?.homeDir?.trim() || undefined) ??
        ctx.defaultCwd ??
        process.cwd();
      const callerId = c.req.header("x-caller-id") ?? "http:compact";
      const requestId = c.req.header("idempotency-key") ?? `compact_${randomUUID()}`;
      const receipt = await ctx.services.turnLifecycle.submitTurnWithBriefRefreshAsync({
        callerId,
        requestId,
        sessionId,
        userPrompt: "/compact",
        cwd,
        useSandbox: body.useSandbox ?? ctx.defaultUseSandbox,
        wakeParent: "inherit",
      });
      const safeReceipt = receipt.continuityBrief
        ? { ...receipt, continuityBrief: redactSecrets(receipt.continuityBrief) }
        : receipt;
      return c.json(safeReceipt, 202);
    } catch (err) {
      if (err instanceof IdempotencyConflictError) {
        return c.json({ error: "IDEMPOTENCY_CONFLICT", message: err.message }, 409);
      }
      if (err instanceof GuardrailError) {
        return c.json(
          { error: err.code, message: err.message },
          err.code === "SESSION_BUSY" ? 409 : 400,
        );
      }
      throw err;
    }
  });

  app.post("/api/v1/sessions/:id/fork", async (c) => {
    try {
      const sessionId = c.req.param("id");
      const rawBody = await c.req.json().catch(() => ({}));
      const result = await ctx.services.sessionFork.forkSession(sessionId, rawBody);
      return c.json(result, 201);
    } catch (err) {
      const mapped = classifyNodeFsRpcError(err, { notFoundCode: "INVALID_WORKTREE_PATH" });
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.get("/api/v1/sessions/:id/events", (c) => {
    const sessionId = c.req.param("id");
    const rawLimit = c.req.query("limit");
    const rawAfterSeq = c.req.query("afterSeq");
    const rawBeforeSeq = c.req.query("beforeSeq");
    const rawTail = c.req.query("tail");
    const rawTurnsLimit = c.req.query("turnsLimit");
    const rawMaxEvents = c.req.query("maxEvents");
    const includeSuperseded =
      c.req.query("includeSuperseded") === "1" || c.req.query("includeSuperseded") === "true";
    const includeSubagentDetails =
      c.req.query("includeSubagentDetails") === "1" ||
      c.req.query("includeSubagentDetails") === "true";
    const excludeSubagentDetails = !includeSubagentDetails;
    const limit = rawLimit !== undefined ? Number(rawLimit) : undefined;
    const afterSeq = rawAfterSeq !== undefined ? Number(rawAfterSeq) : undefined;
    const beforeSeq = rawBeforeSeq !== undefined ? Number(rawBeforeSeq) : undefined;
    const tail = rawTail !== undefined ? Number(rawTail) : undefined;
    const turnsLimit = rawTurnsLimit !== undefined ? Number(rawTurnsLimit) : undefined;
    const maxEvents = rawMaxEvents !== undefined ? Number(rawMaxEvents) : undefined;
    if (
      rawBeforeSeq !== undefined &&
      (beforeSeq === undefined ||
        !Number.isFinite(beforeSeq) ||
        !Number.isInteger(beforeSeq) ||
        beforeSeq < 0)
    ) {
      return c.json(
        { error: "VALIDATION_ERROR", message: "beforeSeq must be a non-negative integer" },
        400,
      );
    }
    const events = ctx.orchestrator.listSessionEvents(sessionId, {
      ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
      ...(afterSeq !== undefined && Number.isFinite(afterSeq) ? { afterSeq } : {}),
      ...(beforeSeq !== undefined && Number.isFinite(beforeSeq) ? { beforeSeq } : {}),
      ...(tail !== undefined && Number.isFinite(tail) ? { tail } : {}),
      ...(turnsLimit !== undefined && Number.isFinite(turnsLimit)
        ? { turnsLimit: Math.max(1, Math.min(50, Math.trunc(turnsLimit))) }
        : {}),
      ...(maxEvents !== undefined && Number.isFinite(maxEvents)
        ? { maxEvents: Math.max(1, Math.min(2000, Math.trunc(maxEvents))) }
        : {}),
      ...(includeSuperseded ? { includeSuperseded: true } : {}),
      excludeSubagentDetails,
    });
    const isBackwardPagination =
      (beforeSeq !== undefined && Number.isFinite(beforeSeq)) ||
      (tail !== undefined && Number.isFinite(tail)) ||
      (turnsLimit !== undefined && Number.isFinite(turnsLimit));
    const hasAfterSeq = afterSeq !== undefined && Number.isFinite(afterSeq);
    const earliestSeq = events.length > 0 ? events[0]!.seq : undefined;
    const latestSeq = events.length > 0 ? events[events.length - 1]!.seq : undefined;
    const hasMore = isBackwardPagination
      ? earliestSeq !== undefined
        ? ctx.orchestrator.countSessionEventsBefore(sessionId, earliestSeq, {
            includeSuperseded,
            excludeSubagentDetails,
          }) > 0
        : false
      : hasAfterSeq
        ? events.length > 0
          ? ctx.orchestrator.countSessionEventsAfter(sessionId, latestSeq!, {
              includeSuperseded,
              excludeSubagentDetails,
            }) > 0
          : Math.trunc(afterSeq!) > 0
            ? ctx.orchestrator.countSessionEventsBefore(sessionId, Math.trunc(afterSeq!) + 1, {
                includeSuperseded,
                excludeSubagentDetails,
              }) > 0
            : false
        : latestSeq !== undefined
          ? ctx.orchestrator.countSessionEventsAfter(sessionId, latestSeq, {
              includeSuperseded,
              excludeSubagentDetails,
            }) > 0
          : false;
    const rawSession = ctx.orchestrator.getSession(sessionId);
    const isRunningSession = Boolean(rawSession && isActiveTurnStatus(rawSession.status));
    const activeTurnStartedAt = isRunningSession
      ? ctx.orchestrator.getActiveTurnStartedAt(sessionId)
      : null;
    const liveSnapshot = isRunningSession
      ? ctx.services.outboxAndEvents.getLiveThinkingSnapshot(sessionId)
      : null;
    const liveTextSnapshot = isRunningSession
      ? ctx.services.outboxAndEvents.getLiveTextSnapshot(sessionId)
      : null;
    const mergedSession = rawSession
      ? ctx.services.turnLifecycle.mergeLiveSessionUsage(rawSession)
      : null;
    const safeSession = mergedSession
      ? {
          ...mergedSession,
          ...(activeTurnStartedAt !== null ? { activeTurnStartedAt } : {}),
        }
      : null;
    const contextMeter = mergedSession ? computeSessionContextMeter(mergedSession) : null;
    const reqBaseUrl = ctx.resolveRequestBaseUrl({
      host: c.req.header("host"),
      xForwardedProto: c.req.header("x-forwarded-proto"),
    });
    const safeEvents = events.map((ev) => sanitizeEventForHttp(ev, reqBaseUrl, ctx));
    const turnIndices = new Set<number>();
    for (const ev of events) {
      turnIndices.add(ev.turnIndex);
    }
    if (isRunningSession && rawSession && rawSession.turnCount > 0) {
      turnIndices.add(rawSession.turnCount);
    }
    const subagentSummaries =
      turnIndices.size > 0
        ? ctx.orchestrator
            .listSubagentSummaries(sessionId, { turnIndices: [...turnIndices] })
            .map(redactSubagentSummary)
        : [];
    return c.json({
      session: safeSession,
      events: safeEvents,
      subagentSummaries,
      hasMore,
      ...(contextMeter ? { contextMeter } : {}),
      ...(liveTextSnapshot?.text ? { liveText: liveTextSnapshot.text } : {}),
      ...(liveSnapshot?.thinkingText ? { liveThinking: liveSnapshot.thinkingText } : {}),
      ...(activeTurnStartedAt !== null ? { activeTurnStartedAt } : {}),
    });
  });

  app.get("/api/v1/sessions/:id/subagents", (c) => {
    const sessionId = c.req.param("id");
    const session = ctx.orchestrator.getSession(sessionId);
    if (!session) {
      return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
    }
    const rawTurnIndex = c.req.query("turnIndex");
    let turnIndex: number | undefined;
    if (rawTurnIndex !== undefined && rawTurnIndex.trim() !== "") {
      const parsed = Number(rawTurnIndex);
      if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 0) {
        return c.json(
          { error: "VALIDATION_ERROR", message: "turnIndex must be a non-negative integer" },
          400,
        );
      }
      turnIndex = parsed;
    }
    const subagents = ctx.orchestrator
      .listSubagentSummaries(sessionId, turnIndex !== undefined ? { turnIndex } : undefined)
      .map(redactSubagentSummary);
    return c.json({ sessionId, subagents });
  });

  app.get("/api/v1/sessions/:id/subagents/:subagentId/events", (c) => {
    const sessionId = c.req.param("id");
    const subagentId = c.req.param("subagentId");
    const session = ctx.orchestrator.getSession(sessionId);
    if (!session) {
      return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
    }
    const onlyErrors =
      c.req.query("onlyErrors") === "1" || c.req.query("onlyErrors") === "true";
    const includeSuperseded =
      c.req.query("includeSuperseded") === "1" || c.req.query("includeSuperseded") === "true";
    const rawLimit = c.req.query("limit");
    const rawBeforeSeq = c.req.query("beforeSeq");
    const rawAfterSeq = c.req.query("afterSeq");
    const rawTail = c.req.query("tail");
    const limit = rawLimit !== undefined ? Number(rawLimit) : undefined;
    const beforeSeq = rawBeforeSeq !== undefined ? Number(rawBeforeSeq) : undefined;
    const afterSeq = rawAfterSeq !== undefined ? Number(rawAfterSeq) : undefined;
    const tail = rawTail !== undefined ? Number(rawTail) : undefined;
    if (
      rawBeforeSeq !== undefined &&
      (beforeSeq === undefined ||
        !Number.isFinite(beforeSeq) ||
        !Number.isInteger(beforeSeq) ||
        beforeSeq < 0)
    ) {
      return c.json(
        { error: "VALIDATION_ERROR", message: "beforeSeq must be a non-negative integer" },
        400,
      );
    }
    const res = ctx.orchestrator.listSubagentEvents(sessionId, subagentId, {
      onlyErrors,
      ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
      ...(beforeSeq !== undefined && Number.isFinite(beforeSeq) ? { beforeSeq } : {}),
      ...(afterSeq !== undefined && Number.isFinite(afterSeq) ? { afterSeq } : {}),
      ...(tail !== undefined && Number.isFinite(tail) ? { tail } : {}),
      ...(includeSuperseded ? { includeSuperseded: true } : {}),
    });
    const reqBaseUrl = ctx.resolveRequestBaseUrl({
      host: c.req.header("host"),
      xForwardedProto: c.req.header("x-forwarded-proto"),
    });
    const safeEvents = res.events.map((ev) => sanitizeEventForHttp(ev, reqBaseUrl, ctx));
    const safeSummary = res.summary ? redactSubagentSummary(res.summary) : null;
    return c.json({
      sessionId,
      subagentId,
      summary: safeSummary,
      events: safeEvents,
      hasMore: res.hasMore,
      totalCount: res.totalCount,
      errorCount: res.errorCount,
    });
  });

  app.get("/api/v1/approvals", (c) => {
    const rawLimit = c.req.query("limit");
    const parsedLimit = rawLimit !== undefined ? Number(rawLimit) : 50;
    const limit =
      Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(200, Math.trunc(parsedLimit)) : 50;
    const sessionId = c.req.query("sessionId")?.trim() || undefined;
    const sessionApprovals = ctx.orchestrator.listPendingApprovals(limit).map((a) => ({
      ...a,
      expiresAt: a.expiresAt ?? a.createdAt + ctx.approvalTimeoutMs,
    }));
    const pluginApprovals = ctx.services.plugins.listPendingActionApprovals();
    const all = [...sessionApprovals, ...pluginApprovals]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
    const approvals = sessionId ? all.filter((a) => a.sessionId === sessionId) : all;
    return c.json({ approvals });
  });

  app.post("/api/v1/approvals/:approvalId/resolve", async (c) => {
    const approvalId = c.req.param("approvalId");
    const raw = (await c.req.json()) as Record<string, unknown>;

    if (ctx.services.plugins.isPluginActionApproval(approvalId)) {
      const parsed = ApprovalResolutionSchema.pick({
        decision: true,
        resolvedBy: true,
        reason: true,
      }).parse(raw);
      const res = ctx.services.plugins.resolveActionApproval({
        approvalId,
        decision: parsed.decision,
        resolvedBy: parsed.resolvedBy,
        reason: parsed.reason,
      });
      return c.json({ ok: true, ...res });
    }

    const parsed = ApprovalResolutionSchema.pick({
      sessionId: true,
      decision: true,
      resolvedBy: true,
      reason: true,
    }).parse(raw);

    const res = ctx.orchestrator.resolveApproval({
      approvalId,
      sessionId: parsed.sessionId,
      decision: parsed.decision,
      resolvedBy: parsed.resolvedBy,
      reason: parsed.reason,
      dispatchToNode: !ctx.tools.isPendingHubApproval(approvalId),
    });
    return c.json({ ok: true, ...res });
  });

  // ---------- Phase 3: Turn Diff & Edit-from-Here Time Machine ----------

  app.get("/api/v1/sessions/:id/checkpoints", async (c) => {
    const sessionId = c.req.param("id");
    const sess = ctx.orchestrator.getSession(sessionId);
    if (!sess) return c.json({ error: "SESSION_NOT_FOUND" }, 404);
    const worktreePath = c.req.query("worktreePath") || sess.worktreePath || undefined;
    if (worktreePath && ctx.nodeBridge.isNodeConnected(sess.nodeId)) {
      const res = await ctx.nodeBridge.callNodeRpc(
        sess.nodeId,
        "worktree.checkpoints",
        { sessionId, worktreePath },
        { priority: "normal", timeoutMs: 15_000 },
      );
      return c.json(res);
    }
    const events = ctx.orchestrator
      .listSessionEvents(sessionId, { tail: 500 })
      .filter((e) => e.kind === "checkpoint")
      .map((e) => e.payload);
    return c.json({ checkpoints: events });
  });

  app.get("/api/v1/sessions/:id/diff", async (c) => {
    try {
      const sessionId = c.req.param("id");
      const sess = ctx.orchestrator.getSession(sessionId);
      if (!sess) return c.json({ error: "SESSION_NOT_FOUND" }, 404);
      const worktreePath = (c.req.query("worktreePath") || sess.worktreePath || "").trim();
      const requestedNodeId = c.req.query("nodeId")?.trim() || undefined;
      const modeParam = c.req.query("mode");
      const baseParam = c.req.query("base") ?? c.req.query("baseRef") ?? undefined;
      const fromRef = c.req.query("from") ?? "";
      const toRef = c.req.query("to") ?? "";
      if (!worktreePath) {
        return c.json({ error: "MISSING_DIFF_PARAMS" }, 400);
      }
      const worktreeDefaults = ctx.orchestrator.resolveDefaultBaseRefForSessionWorktree({
        sessionId,
        ...(requestedNodeId ? { nodeId: requestedNodeId } : {}),
        worktreePath,
      });
      const targetNodeId = requestedNodeId || worktreeDefaults.nodeId || sess.nodeId;
      const node = ctx.orchestrator.getNode(targetNodeId);
      if (requestedNodeId && !node) {
        return c.json({ error: "NODE_NOT_FOUND", message: `Unknown node: ${requestedNodeId}` }, 404);
      }
      if (node) {
        if (
          !isPathPlatformCompatible(node.platform, worktreePath) ||
          (node.allowedRoots.length > 0 &&
            !isUnderRemoteRoot(node.platform, worktreePath, node.allowedRoots))
        ) {
          return c.json(
            {
              error: "PATH_OUTSIDE_ALLOWED_ROOTS",
              message: `Worktree path "${worktreePath}" is outside allowedRoots for node "${node.id}".`,
            },
            400,
          );
        }
      }
      if (modeParam || toRef === "WORKING_TREE" || baseParam !== undefined) {
        const mode = modeParam
          ? WorktreeLiveDiffModeSchema.parse(modeParam)
          : baseParam !== undefined && baseParam !== ""
            ? "vs_base"
            : fromRef && fromRef !== "HEAD"
              ? "vs_base"
              : "working_tree";
        const explicitBase = baseParam?.trim() || undefined;
        const preferRemoteQuery =
          c.req.query("preferRemoteBase") === "true" || c.req.query("preferRemoteBase") === "1";
        const rawBaseRef =
          mode === "vs_base"
            ? explicitBase ||
              (fromRef && fromRef !== "HEAD" ? fromRef : undefined) ||
              worktreeDefaults.baseRef ||
              "HEAD"
            : explicitBase;
        const baseRef =
          rawBaseRef !== undefined && rawBaseRef !== ""
            ? assertSafeGitRef(rawBaseRef, "baseRef")
            : undefined;
        const preferRemoteBase =
          mode === "vs_base" &&
          (preferRemoteQuery || (!explicitBase && !(fromRef && fromRef !== "HEAD")));
        const res = await ctx.nodeBridge.callNodeRpc<WorktreeLiveDiffResult>(
          targetNodeId,
          "worktree.live_diff",
          {
            worktreePath,
            mode,
            ...(baseRef ? { baseRef } : {}),
            ...(preferRemoteBase ? { preferRemoteBase: true } : {}),
          },
          { priority: "normal", timeoutMs: 20_000 },
        );
        return c.json({
          ...res,
          worktreePath,
          nodeId: targetNodeId,
          ...(res.baseRef ?? baseRef ? { baseRef: res.baseRef ?? baseRef } : {}),
          ...(res.mergeBaseOid !== undefined ? { mergeBaseOid: res.mergeBaseOid } : {}),
        });
      }
      if (!fromRef || !toRef) {
        return c.json({ error: "MISSING_DIFF_PARAMS" }, 400);
      }
      const safeFromRef = assertSafeGitRef(fromRef, "fromRef");
      const safeToRef = assertSafeGitRef(toRef, "toRef");
      const res = await ctx.nodeBridge.callNodeRpc(
        targetNodeId,
        "worktree.diff",
        { worktreePath, fromRef: safeFromRef, toRef: safeToRef },
        { priority: "normal", timeoutMs: 15_000 },
      );
      return c.json(res);
    } catch (err) {
      const mapped = classifyNodeFsRpcError(err, { notFoundCode: "INVALID_WORKTREE_PATH" });
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  app.post("/api/v1/sessions/:id/rollback", async (c) => {
    try {
      const sessionId = c.req.param("id");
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
      const parsed = RollbackSessionRequestSchema.safeParse(rawBody);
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

      // Pre-validate session & targetTurn BEFORE any external disk or Node RPC mutation
      const sess = ctx.orchestrator.assertCanRollback(sessionId, body.targetTurnIndex);
      const pendingApprovalsBefore = ctx.orchestrator
        .listPendingApprovals(200)
        .filter((a) => a.sessionId === sessionId);
      const pendingTakeoversBefore = ctx.orchestrator.listPendingBrowserTakeovers({ sessionId });

      const worktreePath = (body.worktreePath ?? sess.worktreePath ?? "").trim();
      const chatOnly = body.chatOnly === true;

      let restored: RollbackRestoreSummary;
      let appliedRefName: string | undefined;

      if (!worktreePath) {
        // Case 1: Non-worktree session
        if (!chatOnly && body.refName && body.refName !== "HEAD") {
          return c.json(
            {
              error: "MISSING_WORKTREE_PATH",
              message:
                "worktreePath is required when restoring an explicit Git checkpoint ref (or pass chatOnly: true to roll back conversation only)",
            },
            400,
          );
        }
        restored = { skipped: true, reason: "no_worktree", restoredFiles: 0 };
        appliedRefName = undefined;
      } else if (chatOnly) {
        // Case 2: Worktree session with explicit chatOnly rollback
        restored = { skipped: true, reason: "chat_only", restoredFiles: 0 };
        appliedRefName = undefined;
      } else {
        // Case 3: Worktree session restoring workspace + conversation
        const node = ctx.orchestrator.getNode(sess.nodeId);
        if (node) {
          if (
            !isPathPlatformCompatible(node.platform, worktreePath) ||
            (node.allowedRoots.length > 0 &&
              !isUnderRemoteRoot(node.platform, worktreePath, node.allowedRoots))
          ) {
            return c.json(
              {
                error: "PATH_OUTSIDE_ALLOWED_ROOTS",
                message: `Worktree path "${worktreePath}" is outside allowedRoots for node "${node.id}".`,
              },
              400,
            );
          }
        }

        let effectiveRefName: string | undefined;
        if (body.refName) {
          effectiveRefName = assertSafeGitRef(body.refName, "refName");
        } else if (body.targetTurnIndex === 0) {
          effectiveRefName = "HEAD";
        } else {
          const cp = ctx.orchestrator.getLatestCheckpointForTurn(sessionId, body.targetTurnIndex);
          effectiveRefName = cp ? assertSafeGitRef(cp.refName, "refName") : undefined;
        }

        if (!effectiveRefName) {
          restored = { skipped: true, reason: "no_checkpoint_for_turn", restoredFiles: 0 };
          appliedRefName = undefined;
        } else {
          try {
            const rpcRes = await ctx.nodeBridge.callNodeRpc<{
              restoredFiles?: number;
              removedExtraFiles?: string[];
              prunedCheckpoints?: number;
            }>(
              sess.nodeId,
              "worktree.restore",
              {
                worktreePath,
                refName: effectiveRefName,
                sessionId,
                pruneAfterTurn: body.targetTurnIndex,
              },
              { priority: "control", timeoutMs: 30_000 },
            );
            restored = {
              ...(rpcRes.restoredFiles !== undefined
                ? { restoredFiles: rpcRes.restoredFiles }
                : {}),
              ...(rpcRes.removedExtraFiles !== undefined
                ? { removedExtraFiles: rpcRes.removedExtraFiles }
                : {}),
              ...(rpcRes.prunedCheckpoints !== undefined
                ? { prunedCheckpoints: rpcRes.prunedCheckpoints }
                : {}),
            };
            appliedRefName = effectiveRefName;
          } catch (rpcErr) {
            const mapped = classifyNodeFsRpcError(rpcErr, {
              notFoundCode: "INVALID_WORKTREE_PATH",
            });
            if (mapped) {
              const hint =
                "You can retry with chatOnly: true to roll back conversation state without restoring workspace files.";
              const message = mapped.body.message.includes("chatOnly")
                ? mapped.body.message
                : `${mapped.body.message} (${hint})`;
              return c.json({ error: mapped.body.error, message }, mapped.status);
            }
            throw rpcErr;
          }
        }
      }

      const prep = ctx.orchestrator.prepareRollback({
        sessionId,
        targetTurn: body.targetTurnIndex,
        supportsNativeRollback: body.supportsNativeRollback ?? false,
        ...(appliedRefName ? { refName: appliedRefName } : {}),
        ...(restored.reason ? { restoreSkippedReason: restored.reason } : {}),
        ...(restored.restoredFiles !== undefined ? { restoredFiles: restored.restoredFiles } : {}),
        ...(restored.removedExtraFiles !== undefined
          ? { removedExtraFiles: restored.removedExtraFiles }
          : {}),
      });

      if (pendingApprovalsBefore.length > 0) {
        ctx.broadcastUi({
          scope: "durable",
          event: {
            kind: "approvals_updated",
            sessionId,
            payload: {
              reason: "rollback",
              sessionId,
              cancelledApprovals: pendingApprovalsBefore.map((a) => a.approvalId),
            },
            createdAt: Date.now(),
          },
        });
      }

      const remainingOpenIds = new Set(
        ctx.orchestrator.listPendingBrowserTakeovers({ sessionId }).map((t) => t.id),
      );
      const supersededTakeovers = pendingTakeoversBefore.filter((t) => !remainingOpenIds.has(t.id));
      const runtimeChanged = ctx.services.browser.cleanupSessionTakeoverRuntimeState(sessionId, {
        unpauseOnNode: true,
      });
      for (const superseded of supersededTakeovers) {
        ctx.services.browser.releaseInteractiveProfileLockForTakeover(superseded);
        ctx.services.browser.unpauseLease(superseded.leaseId, superseded.id, { notifyNode: true });
      }
      if (supersededTakeovers.length > 0 || runtimeChanged) {
        ctx.services.browser.broadcastBrowserTakeoversUpdated("superseded", undefined, {
          reason: "rollback",
          sessionId,
          supersededTakeoverIds: supersededTakeovers.map((t) => t.id),
        });
      }

      return c.json({ ok: true, restored, rollback: prep });
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status = err.code === "SESSION_NOT_FOUND" ? 404 : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      throw err;
    }
  });
}
