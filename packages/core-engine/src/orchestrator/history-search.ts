import {
  normalizeSessionTag,
  normalizeSessionTags,
  normalizeSubagentErrorToolName,
  type GlobalSearchEntityType,
  type GlobalSearchHitDto,
  type SubagentErrorGroup,
  type SubagentStatus,
  type SubagentSummaryRecord,
  type SubagentUsageMetrics,
} from "@nous/protocol";
import type { DurableEventBroadcast } from "../event-bus.js";
import type { OrchestratorContext } from "./context.js";
import { buildBoundaryAwareSnippet, escapeSqlLike, sanitizeSearchQuery } from "./helpers.js";
import type {
  ListSessionEventsOptions,
  ListSubagentEventsOptions,
  ListSubagentEventsResult,
  SessionSearchHit,
} from "./types.js";

function computeHighErrorRate(
  stepCount: number,
  errorCount: number,
  maxConsecutiveErrors: number,
): boolean {
  if (errorCount <= 0) return false;
  if (maxConsecutiveErrors >= 5) return true;
  if (stepCount > 0 && errorCount / stepCount >= 0.3) return true;
  return false;
}

function classifyErrorGroupForSummary(
  toolName: string | undefined,
  outputText: string,
): { key: string; toolName?: string; sampleMessage?: string } {
  const cleanTool = normalizeSubagentErrorToolName(toolName);
  const cleanedOut = outputText.replace(/\s+/g, " ").trim();
  const sampleMessage = cleanedOut ? cleanedOut.slice(0, 240) : undefined;
  const lower = cleanedOut.toLowerCase();

  let reason = "error";
  if (/command not found|not recognized as an internal|exit code 127/i.test(lower)) {
    reason = "command not found";
  } else if (/file does not exist|no such file or directory|enoent|not found|cannot find/i.test(lower)) {
    reason = "file does not exist";
  } else if (/permission denied|eacces|eperm|operation not permitted|read-only file system|erofs/i.test(lower)) {
    reason = "permission denied";
  } else if (/is a directory|eisdir/i.test(lower)) {
    reason = "is a directory";
  } else if (/timed?\s*out|etimedout|timeout/i.test(lower)) {
    reason = "timeout";
  } else if (/syntax error|invalid json|unexpected token|parse error/i.test(lower)) {
    reason = "syntax/parse error";
  } else if (cleanedOut) {
    const normalized = cleanedOut
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>")
      .replace(/(?:\/[\w.@+-]+){2,}/g, "<path>")
      .replace(/\bline\s+\d+\b/gi, "line <n>")
      .slice(0, 80)
      .trim();
    if (normalized) reason = normalized;
  }

  const key = cleanTool ? `${cleanTool}: ${reason}` : reason;
  return {
    key,
    ...(cleanTool ? { toolName: cleanTool } : {}),
    ...(sampleMessage ? { sampleMessage } : {}),
  };
}

function normalizePersistedSubagentStatus(raw: unknown): SubagentStatus | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.trim().toLowerCase();
  if (s === "running") return "running";
  if (s === "completed") return "completed";
  if (s === "error" || s === "failed") return "error";
  if (s === "cancelled" || s === "canceled") return "cancelled";
  return undefined;
}

function parseUsageMetrics(raw: unknown): SubagentUsageMetrics | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const inputTokens =
    typeof obj.inputTokens === "number" && Number.isFinite(obj.inputTokens) && obj.inputTokens >= 0
      ? Math.trunc(obj.inputTokens)
      : undefined;
  const outputTokens =
    typeof obj.outputTokens === "number" && Number.isFinite(obj.outputTokens) && obj.outputTokens >= 0
      ? Math.trunc(obj.outputTokens)
      : undefined;
  const cachedTokens =
    typeof obj.cachedTokens === "number" && Number.isFinite(obj.cachedTokens) && obj.cachedTokens >= 0
      ? Math.trunc(obj.cachedTokens)
      : undefined;
  if (inputTokens === undefined && outputTokens === undefined && cachedTokens === undefined) {
    return undefined;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
  };
}

function parseErrorGroupsArray(raw: unknown): SubagentErrorGroup[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: SubagentErrorGroup[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const key = typeof rec.key === "string" ? rec.key.trim() : "";
    const count =
      typeof rec.count === "number" && Number.isFinite(rec.count) && rec.count >= 0
        ? Math.trunc(rec.count)
        : 0;
    if (!key) continue;
    out.push({
      key,
      ...(typeof rec.toolName === "string" && rec.toolName.trim()
        ? { toolName: rec.toolName.trim() }
        : {}),
      count,
      ...(typeof rec.sampleMessage === "string" && rec.sampleMessage.trim()
        ? { sampleMessage: rec.sampleMessage.trim() }
        : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

export type { GlobalSearchEntityType };

export type GlobalSearchHit = GlobalSearchHitDto;

export interface GlobalSearchOptions {
  types?: GlobalSearchEntityType[];
  limit?: number;
  includeArchived?: boolean;
  botId?: string;
  workstreamId?: string;
  tag?: string;
}

export interface ParsedHistoryQueryTerm {
  text: string;
  isPhrase: boolean;
  isIdentifier: boolean;
}

export interface ParsedHistorySearchQuery {
  positiveTerms: ParsedHistoryQueryTerm[];
  negativeTerms: string[];
  hasExplicitOr: boolean;
  orGroups: ParsedHistoryQueryTerm[][];
}

function isExactIdentifierToken(token: string): boolean {
  if (/^\d{4,}$/.test(token)) return true;
  if (/^[0-9a-f]{7,40}$/i.test(token)) return true;
  if (/^[A-Za-z0-9]+(?:[-_.:/][A-Za-z0-9]+)+$/.test(token) && token.length >= 4) return true;
  return false;
}

/**
 * Pure query parser for `session_fts` history search:
 * - Recognizes standalone `OR` (case-insensitive) and `|` as boolean disjunction (never as required literal words)
 * - Supports quoted exact phrases (`"..."`) and negative exclusions (`-term`, `-"phrase"`)
 * - Gracefully sanitizes unbalanced quotes and malformed operators without throwing
 */
export function parseHistorySearchQuery(rawQuery: string): ParsedHistorySearchQuery {
  const cleaned = sanitizeSearchQuery(rawQuery);
  if (!cleaned) {
    return { positiveTerms: [], negativeTerms: [], hasExplicitOr: false, orGroups: [] };
  }

  // Normalize standalone pipe `|` (even attached to words like `foo|bar`) into spaces around `|`
  const tokenPattern = /(-?"[^"]*"|-?\S+)/g;
  const rawParts: string[] = [];
  for (const m of cleaned.matchAll(tokenPattern)) {
    const part = m[0];
    if (!part) continue;
    if (part.startsWith('"') || part.startsWith('-"')) {
      rawParts.push(part);
    } else if (part.includes("|")) {
      const segments = part.split("|");
      for (let i = 0; i < segments.length; i += 1) {
        if (i > 0) rawParts.push("|");
        const seg = segments[i]?.trim();
        if (seg) rawParts.push(seg);
      }
    } else {
      rawParts.push(part);
    }
  }

  const positiveTerms: ParsedHistoryQueryTerm[] = [];
  const negativeTerms: string[] = [];
  const orGroups: ParsedHistoryQueryTerm[][] = [[]];
  let hasExplicitOr = false;
  const seenPositive = new Set<string>();
  const seenNegative = new Set<string>();

  for (const rawPart of rawParts) {
    const part = rawPart.trim();
    if (!part) continue;

    // Recognize standalone OR / | operator when there is already a left operand
    if (part === "|" || /^or$/i.test(part)) {
      const currentGroup = orGroups[orGroups.length - 1]!;
      if (currentGroup.length > 0) {
        hasExplicitOr = true;
        orGroups.push([]);
      }
      continue;
    }

    let isNegated = false;
    let body = part;
    if (body.length >= 2 && body.startsWith("-") && !/^-+$/.test(body)) {
      isNegated = true;
      body = body.slice(1);
    }

    let isPhrase = false;
    if (body.startsWith('"') && body.endsWith('"') && body.length >= 2) {
      isPhrase = true;
      body = body.slice(1, -1).trim();
    } else {
      // Strip stray unbalanced double-quotes so FTS5 never chokes
      body = body.replaceAll('"', "").trim();
    }

    if (!body) continue;

    if (isNegated) {
      const lower = body.toLowerCase();
      if (!seenNegative.has(lower) && negativeTerms.length < 16) {
        seenNegative.add(lower);
        negativeTerms.push(body);
      }
      continue;
    }

    const lower = body.toLowerCase();
    const termObj: ParsedHistoryQueryTerm = {
      text: body,
      isPhrase,
      isIdentifier: !isPhrase && isExactIdentifierToken(body),
    };
    if (!seenPositive.has(lower) && positiveTerms.length < 16) {
      seenPositive.add(lower);
      positiveTerms.push(termObj);
    }
    orGroups[orGroups.length - 1]!.push(termObj);
  }

  const nonEmptyOrGroups = orGroups.filter((g) => g.length > 0);
  if (nonEmptyOrGroups.length <= 1) {
    hasExplicitOr = false;
  }

  return {
    positiveTerms,
    negativeTerms,
    hasExplicitOr,
    orGroups: nonEmptyOrGroups,
  };
}

export class HistorySearchService {
  constructor(
    private readonly ctx: OrchestratorContext
  ) {}

  public listSessionEvents(
    sessionId: string,
    limitOrOpts: number | ListSessionEventsOptions = 100,
    beforeSeqArg?: number,
  ): DurableEventBroadcast[] {
    const opts: ListSessionEventsOptions =
      typeof limitOrOpts === "number"
        ? {
            limit: limitOrOpts,
            ...(beforeSeqArg !== undefined && Number.isFinite(beforeSeqArg)
              ? { beforeSeq: beforeSeqArg }
              : {}),
          }
        : {
            ...limitOrOpts,
            ...(limitOrOpts.beforeSeq === undefined &&
            beforeSeqArg !== undefined &&
            Number.isFinite(beforeSeqArg)
              ? { beforeSeq: beforeSeqArg }
              : {}),
          };

    const clamp = (raw: number | undefined, fallback: number): number => {
      const n = typeof raw === "number" && Number.isFinite(raw) ? Math.trunc(raw) : fallback;
      return Math.max(1, Math.min(2000, n));
    };

    const supersededFilter = opts.includeSuperseded ? "" : " AND superseded = 0";
    const subagentFilter = opts.excludeSubagentDetails ? " AND subagent_id IS NULL" : "";
    const extraFilters = `${supersededFilter}${subagentFilter}`;

    type EventRow = {
      seq: number;
      event_id: string;
      session_id: string;
      turn_index: number;
      generation: number;
      kind: string;
      payload_json: string;
      created_at: number;
    };

    let rows: EventRow[];
    const useTurnsLimit =
      opts.turnsLimit !== undefined &&
      Number.isFinite(opts.turnsLimit) &&
      opts.afterSeq === undefined;

    if (useTurnsLimit) {
      const clampedTurns = Math.max(1, Math.min(50, Math.trunc(opts.turnsLimit!)));
      const maxEvents = clamp(opts.maxEvents, 1200);
      const hasBefore = opts.beforeSeq !== undefined && Number.isFinite(opts.beforeSeq);
      const beforeSeqVal = hasBefore ? Math.trunc(opts.beforeSeq!) : 0;

      const turnRows = (
        hasBefore
          ? this.ctx.coreDb.db
              .prepare(
                `SELECT turn_index
                 FROM session_events
                 WHERE session_id = ? AND seq < ?${extraFilters}
                 GROUP BY turn_index
                 ORDER BY MAX(seq) DESC
                 LIMIT ?`,
              )
              .all(sessionId, beforeSeqVal, clampedTurns)
          : this.ctx.coreDb.db
              .prepare(
                `SELECT turn_index
                 FROM session_events
                 WHERE session_id = ?${extraFilters}
                 GROUP BY turn_index
                 ORDER BY MAX(seq) DESC
                 LIMIT ?`,
              )
              .all(sessionId, clampedTurns)
      ) as Array<{ turn_index: number }>;

      if (turnRows.length === 0) {
        rows = [];
      } else {
        const turnIndices = turnRows.map((r) => Number(r.turn_index));
        const placeholders = turnIndices.map(() => "?").join(", ");
        const descRows = (
          hasBefore
            ? this.ctx.coreDb.db
                .prepare(
                  `SELECT seq, event_id, session_id, turn_index, generation, kind, payload_json, created_at
                   FROM session_events
                   WHERE session_id = ? AND seq < ? AND turn_index IN (${placeholders})${extraFilters}
                   ORDER BY seq DESC
                   LIMIT ?`,
                )
                .all(sessionId, beforeSeqVal, ...turnIndices, maxEvents + 1)
            : this.ctx.coreDb.db
                .prepare(
                  `SELECT seq, event_id, session_id, turn_index, generation, kind, payload_json, created_at
                   FROM session_events
                   WHERE session_id = ? AND turn_index IN (${placeholders})${extraFilters}
                   ORDER BY seq DESC
                   LIMIT ?`,
                )
                .all(sessionId, ...turnIndices, maxEvents + 1)
        ) as EventRow[];

        if (descRows.length <= maxEvents) {
          rows = descRows.reverse();
        } else {
          // Exceeded maxEvents cap: drop the partially-clipped oldest turn so tool chains are never split in half
          // (unless all maxEvents events belong to a single turn, in which case return those maxEvents events).
          const bounded = descRows.slice(0, maxEvents);
          const clippedTurnIndex = descRows[maxEvents]!.turn_index;
          const newestTurnIndex = bounded[0]!.turn_index;
          if (clippedTurnIndex !== newestTurnIndex) {
            const aligned = bounded.filter((r) => r.turn_index !== clippedTurnIndex);
            rows = (aligned.length > 0 ? aligned : bounded).reverse();
          } else {
            rows = bounded.reverse();
          }
        }
      }
    } else if (opts.beforeSeq !== undefined && Number.isFinite(opts.beforeSeq)) {
      const lim = clamp(opts.limit ?? opts.tail, 100);
      rows = (
        this.ctx.coreDb.db
          .prepare(
            `SELECT seq, event_id, session_id, turn_index, generation, kind, payload_json, created_at
             FROM session_events WHERE session_id = ? AND seq < ?${extraFilters} ORDER BY seq DESC LIMIT ?`,
          )
          .all(sessionId, Math.trunc(opts.beforeSeq), lim) as EventRow[]
      ).reverse();
    } else if (opts.afterSeq !== undefined && Number.isFinite(opts.afterSeq)) {
      const lim = clamp(opts.limit, 100);
      rows = this.ctx.coreDb.db
        .prepare(
          `SELECT seq, event_id, session_id, turn_index, generation, kind, payload_json, created_at
           FROM session_events WHERE session_id = ? AND seq > ?${extraFilters} ORDER BY seq ASC LIMIT ?`,
        )
        .all(sessionId, Math.trunc(opts.afterSeq), lim) as EventRow[];
    } else if (opts.tail !== undefined && Number.isFinite(opts.tail)) {
      const lim = clamp(opts.tail, 100);
      rows = (
        this.ctx.coreDb.db
          .prepare(
            `SELECT seq, event_id, session_id, turn_index, generation, kind, payload_json, created_at
             FROM session_events WHERE session_id = ?${extraFilters} ORDER BY seq DESC LIMIT ?`,
          )
          .all(sessionId, lim) as EventRow[]
      ).reverse();
    } else {
      const lim = clamp(opts.limit, 100);
      rows = this.ctx.coreDb.db
        .prepare(
          `SELECT seq, event_id, session_id, turn_index, generation, kind, payload_json, created_at
           FROM session_events WHERE session_id = ?${extraFilters} ORDER BY seq ASC LIMIT ?`,
        )
        .all(sessionId, lim) as EventRow[];
    }

    return rows.map((r) => ({
      seq: r.seq,
      eventId: r.event_id,
      sessionId: r.session_id,
      turnIndex: r.turn_index,
      generation: r.generation,
      kind: r.kind,
      payload: JSON.parse(r.payload_json),
      createdAt: r.created_at,
    }));
  }

  public countSessionEventsBefore(
    sessionId: string,
    beforeSeq: number,
    opts?: { includeSuperseded?: boolean; excludeSubagentDetails?: boolean },
  ): number {
    if (!Number.isFinite(beforeSeq)) return 0;
    const supersededFilter = opts?.includeSuperseded ? "" : " AND superseded = 0";
    const subagentFilter = opts?.excludeSubagentDetails ? " AND subagent_id IS NULL" : "";
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM session_events
         WHERE session_id = ? AND seq < ?${supersededFilter}${subagentFilter}`,
      )
      .get(sessionId, Math.trunc(beforeSeq)) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  public countSessionEventsAfter(
    sessionId: string,
    afterSeq: number,
    opts?: { includeSuperseded?: boolean; excludeSubagentDetails?: boolean },
  ): number {
    if (!Number.isFinite(afterSeq)) return 0;
    const supersededFilter = opts?.includeSuperseded ? "" : " AND superseded = 0";
    const subagentFilter = opts?.excludeSubagentDetails ? " AND subagent_id IS NULL" : "";
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM session_events
         WHERE session_id = ? AND seq > ?${supersededFilter}${subagentFilter}`,
      )
      .get(sessionId, Math.trunc(afterSeq)) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  /**
   * Synthesizes complete, accurate `SubagentSummaryRecord[]` for a session (optionally scoped to
   * specific `turnIndex` or `turnIndices`) by combining lifecycle events (`subagent_spawn`,
   * `subagent_progress`, `subagent_done`) AND aggregated stats over `session_events WHERE subagent_id IS NOT NULL`.
   * Recovers full counts, timestamps, and clustered error groups even for pre-upgrade historical sessions.
   */
  public listSubagentSummaries(
    sessionId: string,
    opts?: { turnIndices?: number[]; turnIndex?: number },
  ): SubagentSummaryRecord[] {
    const turnFilterList: number[] | null =
      opts?.turnIndex !== undefined && Number.isFinite(opts.turnIndex)
        ? [Math.trunc(opts.turnIndex)]
        : opts?.turnIndices !== undefined
          ? [
              ...new Set(
                opts.turnIndices
                  .filter((n) => typeof n === "number" && Number.isFinite(n))
                  .map((n) => Math.trunc(n)),
              ),
            ]
          : null;

    if (turnFilterList !== null && turnFilterList.length === 0) {
      return [];
    }

    const turnSql =
      turnFilterList !== null
        ? ` AND turn_index IN (${turnFilterList.map(() => "?").join(", ")})`
        : "";
    const turnArgs = turnFilterList ?? [];

    const sessionRow = this.ctx.coreDb.db
      .prepare("SELECT status, turn_count FROM sessions WHERE id = ?")
      .get(sessionId) as { status?: string; turn_count?: number } | undefined;
    const isSessionActive =
      sessionRow?.status === "running" ||
      sessionRow?.status === "awaiting_approval" ||
      sessionRow?.status === "checkpointing";
    const sessionTurnCount = Number(sessionRow?.turn_count ?? 0);

    const terminalTurnRows = this.ctx.coreDb.db
      .prepare(
        `SELECT DISTINCT turn_index FROM session_events
         WHERE session_id = ? AND superseded = 0 AND kind IN ('assistant_final', 'error', 'cancelled')${turnSql}`,
      )
      .all(sessionId, ...turnArgs) as Array<{ turn_index: number }>;
    const terminalTurns = new Set<number>(terminalTurnRows.map((r) => Number(r.turn_index)));

    type RawLifecycleRow = {
      seq: number;
      turn_index: number;
      kind: string;
      payload_json: string;
      duration_ms: number | null;
      created_at: number;
    };
    const lifecycleRows = this.ctx.coreDb.db
      .prepare(
        `SELECT seq, turn_index, kind, payload_json, duration_ms, created_at
         FROM session_events
         WHERE session_id = ? AND superseded = 0
           AND kind IN ('subagent_spawn', 'subagent_progress', 'subagent_done')${turnSql}
         ORDER BY seq ASC`,
      )
      .all(sessionId, ...turnArgs) as RawLifecycleRow[];

    type RawInternalRow = {
      seq: number;
      turn_index: number;
      kind: string;
      subagent_id: string;
      payload_json: string;
      created_at: number;
    };
    const internalRows = this.ctx.coreDb.db
      .prepare(
        `SELECT seq, turn_index, kind, subagent_id, payload_json, created_at
         FROM session_events
         WHERE session_id = ? AND superseded = 0 AND subagent_id IS NOT NULL${turnSql}
         ORDER BY seq ASC`,
      )
      .all(sessionId, ...turnArgs) as RawInternalRow[];

    if (lifecycleRows.length === 0 && internalRows.length === 0) {
      return [];
    }

    interface SubagentAcc {
      subagentId: string;
      turnIndex: number;
      parentCallId?: string;
      role?: string;
      agentType?: string;
      model?: string;
      promptPreview?: string;
      prompt?: string;
      summaryPreview?: string;
      finalReport?: string;
      latestFinalReportMessage?: string;
      latestAssistantMessage?: string;
      workspaceUris?: string[];
      startedAt?: number;
      completedAt?: number;
      durationMs?: number;
      doneStatus?: SubagentStatus;
      doneCreatedAt?: number;
      lifecycleStepCount: number;
      lifecycleSuccessCount: number;
      lifecycleErrorCount: number;
      lifecycleHighErrorRate?: boolean;
      lifecycleErrorGroups?: SubagentErrorGroup[];
      currentAction?: string;
      thinkingPreview?: string;
      usage?: SubagentUsageMetrics;
      internalCallCount: number;
      internalResultCount: number;
      internalSuccessCount: number;
      internalErrorCount: number;
      consecutiveErrors: number;
      maxConsecutiveErrors: number;
      errorGroupsMap: Map<string, SubagentErrorGroup>;
      toolNamesByCallId: Map<string, string>;
      firstEventTs?: number;
      lastEventTs?: number;
    }

    const byKey = new Map<string, SubagentAcc>();
    const ensureAcc = (turnIndex: number, subagentId: string): SubagentAcc => {
      const key = `${turnIndex}::${subagentId}`;
      let acc = byKey.get(key);
      if (!acc) {
        acc = {
          subagentId,
          turnIndex,
          lifecycleStepCount: 0,
          lifecycleSuccessCount: 0,
          lifecycleErrorCount: 0,
          internalCallCount: 0,
          internalResultCount: 0,
          internalSuccessCount: 0,
          internalErrorCount: 0,
          consecutiveErrors: 0,
          maxConsecutiveErrors: 0,
          errorGroupsMap: new Map(),
          toolNamesByCallId: new Map(),
        };
        byKey.set(key, acc);
      }
      return acc;
    };

    const trackTimestamp = (acc: SubagentAcc, ts: number) => {
      if (!Number.isFinite(ts) || ts <= 0) return;
      if (acc.firstEventTs === undefined || ts < acc.firstEventTs) acc.firstEventTs = ts;
      if (acc.lastEventTs === undefined || ts > acc.lastEventTs) acc.lastEventTs = ts;
    };

    for (const row of lifecycleRows) {
      let p: Record<string, unknown>;
      try {
        const parsed = JSON.parse(row.payload_json) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        p = parsed as Record<string, unknown>;
      } catch {
        continue;
      }
      const subId = typeof p.subagentId === "string" ? p.subagentId.trim() : "";
      if (!subId) continue;
      const turnIndex = Number(row.turn_index);
      const createdAt = Number(row.created_at);
      const acc = ensureAcc(turnIndex, subId);
      trackTimestamp(acc, createdAt);

      if (typeof p.parentCallId === "string" && p.parentCallId.trim()) {
        acc.parentCallId = p.parentCallId.trim();
      }
      if (typeof p.role === "string" && p.role.trim()) {
        acc.role = p.role.trim();
      }
      if (typeof p.agentType === "string" && p.agentType.trim()) {
        acc.agentType = p.agentType.trim();
      }
      if (typeof p.model === "string" && p.model.trim()) {
        acc.model = p.model.trim();
      }

      if (row.kind === "subagent_spawn") {
        if (typeof p.promptPreview === "string" && p.promptPreview.trim()) {
          acc.promptPreview = p.promptPreview.trim();
        }
        if (typeof p.prompt === "string" && p.prompt.trim()) {
          acc.prompt = p.prompt.trim();
        }
        if (Array.isArray(p.workspaceUris)) {
          const uris = [
            ...new Set(
              p.workspaceUris
                .filter((u): u is string => typeof u === "string" && u.trim().length > 0)
                .map((u) => u.trim()),
            ),
          ];
          if (uris.length > 0) acc.workspaceUris = uris;
        }
        const sAt =
          typeof p.startedAt === "number" && Number.isFinite(p.startedAt) && p.startedAt > 0
            ? Math.trunc(p.startedAt)
            : createdAt;
        if (acc.startedAt === undefined || sAt < acc.startedAt) {
          acc.startedAt = sAt;
        }
      } else if (row.kind === "subagent_progress") {
        if (typeof p.stepCount === "number" && Number.isFinite(p.stepCount)) {
          acc.lifecycleStepCount = Math.max(acc.lifecycleStepCount, Math.trunc(p.stepCount));
        }
        if (typeof p.successCount === "number" && Number.isFinite(p.successCount)) {
          acc.lifecycleSuccessCount = Math.max(acc.lifecycleSuccessCount, Math.trunc(p.successCount));
        }
        if (typeof p.errorCount === "number" && Number.isFinite(p.errorCount)) {
          acc.lifecycleErrorCount = Math.max(acc.lifecycleErrorCount, Math.trunc(p.errorCount));
        }
        if (typeof p.currentAction === "string" && p.currentAction.trim()) {
          acc.currentAction = p.currentAction.trim();
        }
        if (typeof p.thinkingPreview === "string" && p.thinkingPreview.trim()) {
          acc.thinkingPreview = p.thinkingPreview.trim();
        }
        const groups = parseErrorGroupsArray(p.errorGroups);
        if (groups) acc.lifecycleErrorGroups = groups;
        const usage = parseUsageMetrics(p.usage);
        if (usage) acc.usage = usage;
      } else if (row.kind === "subagent_done") {
        const st = normalizePersistedSubagentStatus(p.status) ?? "completed";
        acc.doneStatus = st;
        acc.doneCreatedAt = createdAt;
        if (typeof p.startedAt === "number" && Number.isFinite(p.startedAt) && p.startedAt > 0) {
          const sAt = Math.trunc(p.startedAt);
          if (acc.startedAt === undefined || sAt < acc.startedAt) acc.startedAt = sAt;
        }
        if (typeof p.completedAt === "number" && Number.isFinite(p.completedAt) && p.completedAt > 0) {
          acc.completedAt = Math.trunc(p.completedAt);
        }
        const rawDur =
          typeof p.durationMs === "number" && Number.isFinite(p.durationMs)
            ? Math.trunc(p.durationMs)
            : row.duration_ms !== null && Number.isFinite(Number(row.duration_ms))
              ? Math.trunc(Number(row.duration_ms))
              : undefined;
        if (rawDur !== undefined && rawDur >= 0) {
          acc.durationMs = rawDur;
        }
        if (typeof p.stepCount === "number" && Number.isFinite(p.stepCount)) {
          acc.lifecycleStepCount = Math.max(acc.lifecycleStepCount, Math.trunc(p.stepCount));
        }
        if (typeof p.successCount === "number" && Number.isFinite(p.successCount)) {
          acc.lifecycleSuccessCount = Math.max(acc.lifecycleSuccessCount, Math.trunc(p.successCount));
        }
        if (typeof p.errorCount === "number" && Number.isFinite(p.errorCount)) {
          acc.lifecycleErrorCount = Math.max(acc.lifecycleErrorCount, Math.trunc(p.errorCount));
        }
        if (typeof p.highErrorRate === "boolean") {
          acc.lifecycleHighErrorRate = p.highErrorRate;
        }
        const groups = parseErrorGroupsArray(p.errorGroups);
        if (groups) acc.lifecycleErrorGroups = groups;
        if (typeof p.summaryPreview === "string" && p.summaryPreview.trim()) {
          acc.summaryPreview = p.summaryPreview.trim();
        }
        if (typeof p.finalReport === "string" && p.finalReport.trim()) {
          acc.finalReport = p.finalReport.trim();
        }
        const usage = parseUsageMetrics(p.usage);
        if (usage) acc.usage = usage;
      }
    }

    for (const row of internalRows) {
      const subId = row.subagent_id.trim();
      if (!subId) continue;
      let p: Record<string, unknown>;
      try {
        const parsed = JSON.parse(row.payload_json) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        p = parsed as Record<string, unknown>;
      } catch {
        continue;
      }
      const turnIndex = Number(row.turn_index);
      const createdAt = Number(row.created_at);
      const acc = ensureAcc(turnIndex, subId);
      trackTimestamp(acc, createdAt);

      if (!acc.role && typeof p.subagentRole === "string" && p.subagentRole.trim()) {
        acc.role = p.subagentRole.trim();
      }

      if (row.kind === "tool_call") {
        acc.internalCallCount += 1;
        const callId = typeof p.callId === "string" ? p.callId : "";
        const name = typeof p.name === "string" ? p.name.trim() : "";
        if (callId && name) {
          acc.toolNamesByCallId.set(callId, name);
        }
        if (name) {
          acc.currentAction = name.slice(0, 240);
        }
      } else if (row.kind === "tool_result") {
        acc.internalResultCount += 1;
        const isErr = p.isError === true;
        if (isErr) {
          acc.internalErrorCount += 1;
          acc.consecutiveErrors += 1;
          if (acc.consecutiveErrors > acc.maxConsecutiveErrors) {
            acc.maxConsecutiveErrors = acc.consecutiveErrors;
          }
          const callId = typeof p.callId === "string" ? p.callId : "";
          const toolName =
            (callId ? acc.toolNamesByCallId.get(callId) : undefined) ??
            (typeof p.name === "string" ? p.name : undefined);
          const outputStr =
            typeof p.output === "string"
              ? p.output
              : p.output !== undefined && p.output !== null
                ? JSON.stringify(p.output)
                : "";
          const grp = classifyErrorGroupForSummary(toolName, outputStr);
          const existing = acc.errorGroupsMap.get(grp.key);
          if (existing) {
            existing.count += 1;
            if (!existing.sampleMessage && grp.sampleMessage) {
              existing.sampleMessage = grp.sampleMessage;
            }
          } else {
            acc.errorGroupsMap.set(grp.key, {
              key: grp.key,
              ...(grp.toolName ? { toolName: grp.toolName } : {}),
              count: 1,
              ...(grp.sampleMessage ? { sampleMessage: grp.sampleMessage } : {}),
            });
          }
        } else {
          acc.internalSuccessCount += 1;
          acc.consecutiveErrors = 0;
        }
      } else if (row.kind === "thinking" || row.kind === "subagent_thought") {
        const txt = typeof p.text === "string" ? p.text.replace(/\s+/g, " ").trim() : "";
        if (txt) acc.thinkingPreview = txt.slice(0, 400);
      } else if (row.kind === "subagent_message") {
        const txt = typeof p.text === "string" ? p.text.trim() : "";
        if (txt) {
          acc.latestAssistantMessage = txt.slice(0, 32_000);
          if (p.isFinalReport === true) {
            acc.latestFinalReportMessage = txt.slice(0, 32_000);
          }
        }
      }
    }

    const summaries: SubagentSummaryRecord[] = [];
    for (const acc of byKey.values()) {
      const hasInternalResults = acc.internalResultCount > 0;
      const isTurnActivelyRunning =
        isSessionActive &&
        acc.turnIndex === sessionTurnCount &&
        !terminalTurns.has(acc.turnIndex);

      const status: SubagentStatus =
        acc.doneStatus ??
        (isTurnActivelyRunning
          ? "running"
          : hasInternalResults && acc.internalErrorCount > 0 && acc.internalSuccessCount === 0
            ? "error"
            : "completed");

      const stepCount = hasInternalResults
        ? Math.max(
            acc.internalResultCount,
            status === "running" ? acc.internalCallCount : 0,
            acc.lifecycleStepCount,
          )
        : Math.max(acc.internalCallCount, acc.lifecycleStepCount);
      const successCount = hasInternalResults ? acc.internalSuccessCount : acc.lifecycleSuccessCount;
      const errorCount = hasInternalResults ? acc.internalErrorCount : acc.lifecycleErrorCount;
      const errorGroups: SubagentErrorGroup[] =
        acc.errorGroupsMap.size > 0
          ? [...acc.errorGroupsMap.values()]
              .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
              .slice(0, 20)
          : (acc.lifecycleErrorGroups ?? []);
      const highErrorRate = hasInternalResults
        ? computeHighErrorRate(stepCount, errorCount, acc.maxConsecutiveErrors)
        : (acc.lifecycleHighErrorRate ?? computeHighErrorRate(stepCount, errorCount, acc.maxConsecutiveErrors));

      const startedAt = acc.startedAt ?? acc.firstEventTs ?? Date.now();
      const completedAt =
        status === "running"
          ? undefined
          : Math.max(
              startedAt,
              acc.completedAt ?? acc.lastEventTs ?? acc.doneCreatedAt ?? startedAt,
            );
      const durationMs =
        acc.durationMs !== undefined
          ? acc.durationMs
          : completedAt !== undefined
            ? Math.max(0, completedAt - startedAt)
            : undefined;

      const resolvedFinalReport =
        acc.finalReport ?? acc.latestFinalReportMessage ?? acc.latestAssistantMessage;
      const resolvedSummaryPreview =
        acc.summaryPreview ??
        (resolvedFinalReport
          ? resolvedFinalReport.replace(/\s+/g, " ").trim().slice(0, 400)
          : undefined);

      summaries.push({
        subagentId: acc.subagentId,
        turnIndex: acc.turnIndex,
        ...(acc.parentCallId ? { parentCallId: acc.parentCallId } : {}),
        ...(acc.role ? { role: acc.role } : {}),
        ...(acc.agentType ? { agentType: acc.agentType } : {}),
        ...(acc.model ? { model: acc.model } : {}),
        status,
        ...(acc.promptPreview ? { promptPreview: acc.promptPreview } : {}),
        ...(acc.prompt ? { prompt: acc.prompt } : {}),
        ...(resolvedSummaryPreview ? { summaryPreview: resolvedSummaryPreview } : {}),
        ...(resolvedFinalReport ? { finalReport: resolvedFinalReport } : {}),
        ...(acc.workspaceUris && acc.workspaceUris.length > 0
          ? { workspaceUris: acc.workspaceUris }
          : {}),
        startedAt,
        ...(completedAt !== undefined ? { completedAt } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        stepCount,
        successCount,
        errorCount,
        highErrorRate,
        errorGroups,
        ...(status === "running" && acc.currentAction ? { currentAction: acc.currentAction } : {}),
        ...(acc.thinkingPreview ? { thinkingPreview: acc.thinkingPreview } : {}),
        ...(acc.usage ? { usage: acc.usage } : {}),
      });
    }

    summaries.sort(
      (a, b) =>
        a.turnIndex - b.turnIndex ||
        a.startedAt - b.startedAt ||
        a.subagentId.localeCompare(b.subagentId),
    );
    return summaries;
  }

  /**
   * Lists internal execution events for a single subagent (`subagent_id = ?`) with
   * cursor pagination (`beforeSeq` / `afterSeq` / `tail` / `limit`), error-only filtering,
   * and an accompanying `SubagentSummaryRecord`.
   */
  public listSubagentEvents(
    sessionId: string,
    subagentId: string,
    opts: ListSubagentEventsOptions = {},
  ): ListSubagentEventsResult {
    const cleanSubId = subagentId.trim();
    if (!cleanSubId) {
      return { summary: null, events: [], hasMore: false, totalCount: 0, errorCount: 0 };
    }

    const clamp = (raw: number | undefined, fallback: number): number => {
      const n = typeof raw === "number" && Number.isFinite(raw) ? Math.trunc(raw) : fallback;
      return Math.max(1, Math.min(2000, n));
    };

    const supersededFilter = opts.includeSuperseded ? "" : " AND superseded = 0";
    const errorOnlySql = opts.onlyErrors
      ? " AND kind = 'tool_result' AND json_extract(payload_json, '$.isError') = 1"
      : "";
    const extraFilters = `${supersededFilter}${errorOnlySql}`;

    const totalRow = this.ctx.coreDb.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM session_events
         WHERE session_id = ? AND subagent_id = ?${supersededFilter}
           AND kind NOT IN ('subagent_thought', 'subagent_message')`,
      )
      .get(sessionId, cleanSubId) as { cnt?: number } | undefined;
    const totalCount = Number(totalRow?.cnt ?? 0);

    const errRow = this.ctx.coreDb.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM session_events
         WHERE session_id = ? AND subagent_id = ?${supersededFilter}
           AND kind = 'tool_result' AND json_extract(payload_json, '$.isError') = 1`,
      )
      .get(sessionId, cleanSubId) as { cnt?: number } | undefined;
    const errorCount = Number(errRow?.cnt ?? 0);

    type EventRow = {
      seq: number;
      event_id: string;
      session_id: string;
      turn_index: number;
      generation: number;
      kind: string;
      payload_json: string;
      created_at: number;
    };

    let rows: EventRow[];
    if (opts.beforeSeq !== undefined && Number.isFinite(opts.beforeSeq)) {
      const lim = clamp(opts.limit ?? opts.tail, 200);
      rows = (
        this.ctx.coreDb.db
          .prepare(
            `SELECT seq, event_id, session_id, turn_index, generation, kind, payload_json, created_at
             FROM session_events
             WHERE session_id = ? AND subagent_id = ? AND seq < ?${extraFilters}
             ORDER BY seq DESC LIMIT ?`,
          )
          .all(sessionId, cleanSubId, Math.trunc(opts.beforeSeq), lim) as EventRow[]
      ).reverse();
    } else if (opts.afterSeq !== undefined && Number.isFinite(opts.afterSeq)) {
      const lim = clamp(opts.limit, 200);
      rows = this.ctx.coreDb.db
        .prepare(
          `SELECT seq, event_id, session_id, turn_index, generation, kind, payload_json, created_at
           FROM session_events
           WHERE session_id = ? AND subagent_id = ? AND seq > ?${extraFilters}
           ORDER BY seq ASC LIMIT ?`,
        )
        .all(sessionId, cleanSubId, Math.trunc(opts.afterSeq), lim) as EventRow[];
    } else if (opts.tail !== undefined && Number.isFinite(opts.tail)) {
      const lim = clamp(opts.tail, 200);
      rows = (
        this.ctx.coreDb.db
          .prepare(
            `SELECT seq, event_id, session_id, turn_index, generation, kind, payload_json, created_at
             FROM session_events
             WHERE session_id = ? AND subagent_id = ?${extraFilters}
             ORDER BY seq DESC LIMIT ?`,
          )
          .all(sessionId, cleanSubId, lim) as EventRow[]
      ).reverse();
    } else {
      const lim = clamp(opts.limit, 200);
      rows = this.ctx.coreDb.db
        .prepare(
          `SELECT seq, event_id, session_id, turn_index, generation, kind, payload_json, created_at
           FROM session_events
           WHERE session_id = ? AND subagent_id = ?${extraFilters}
           ORDER BY seq ASC LIMIT ?`,
        )
        .all(sessionId, cleanSubId, lim) as EventRow[];
    }

    const events: DurableEventBroadcast[] = rows.map((r) => ({
      seq: r.seq,
      eventId: r.event_id,
      sessionId: r.session_id,
      turnIndex: r.turn_index,
      generation: r.generation,
      kind: r.kind,
      payload: JSON.parse(r.payload_json),
      createdAt: r.created_at,
    }));

    // Enrich any returned `tool_result` whose paired `tool_call` is absent from this page
    // (always true for `onlyErrors: true`, and also possible across `tail`/`beforeSeq` page boundaries)
    // so Web & iOS render real tool names, target inputs, and error-cluster signatures instead of `"tool_result"`.
    const presentCallIds = new Set<string>();
    const missingCallIds = new Set<string>();
    for (const ev of events) {
      if (!ev.payload || typeof ev.payload !== "object" || Array.isArray(ev.payload)) continue;
      const p = ev.payload as Record<string, unknown>;
      const cid = typeof p.callId === "string" && p.callId.trim() ? p.callId.trim() : "";
      if (!cid) continue;
      if (ev.kind === "tool_call") {
        presentCallIds.add(cid);
      } else if (ev.kind === "tool_result") {
        if (!presentCallIds.has(cid) && (typeof p.name !== "string" || p.input === undefined)) {
          missingCallIds.add(cid);
        }
      }
    }
    if (missingCallIds.size > 0) {
      const callMetaById = new Map<
        string,
        { name?: string; input?: unknown; toolCategory?: string }
      >();
      const callRows = this.ctx.coreDb.db
        .prepare(
          `SELECT payload_json FROM session_events
           WHERE session_id = ? AND subagent_id = ? AND kind = 'tool_call'${supersededFilter}
           ORDER BY seq ASC`,
        )
        .all(sessionId, cleanSubId) as Array<{ payload_json: string }>;
      for (const cr of callRows) {
        try {
          const cp = JSON.parse(cr.payload_json) as Record<string, unknown>;
          const cid = typeof cp.callId === "string" && cp.callId.trim() ? cp.callId.trim() : "";
          if (!cid || !missingCallIds.has(cid)) continue;
          callMetaById.set(cid, {
            ...(typeof cp.name === "string" && cp.name.trim() ? { name: cp.name.trim() } : {}),
            ...(cp.input !== undefined ? { input: cp.input } : {}),
            ...(typeof cp.toolCategory === "string" && cp.toolCategory.trim()
              ? { toolCategory: cp.toolCategory.trim() }
              : {}),
          });
        } catch {
          // ignore malformed payload
        }
      }
      if (callMetaById.size > 0) {
        for (const ev of events) {
          if (ev.kind !== "tool_result") continue;
          if (!ev.payload || typeof ev.payload !== "object" || Array.isArray(ev.payload)) continue;
          const p = ev.payload as Record<string, unknown>;
          const cid = typeof p.callId === "string" && p.callId.trim() ? p.callId.trim() : "";
          const meta = cid ? callMetaById.get(cid) : undefined;
          if (!meta) continue;
          ev.payload = {
            ...p,
            ...(typeof p.name !== "string" && meta.name ? { name: meta.name } : {}),
            ...(p.input === undefined && meta.input !== undefined ? { input: meta.input } : {}),
            ...(typeof p.toolCategory !== "string" && meta.toolCategory
              ? { toolCategory: meta.toolCategory }
              : {}),
          };
        }
      }
    }

    let hasMore = false;
    if (events.length > 0) {
      if (opts.beforeSeq !== undefined || opts.tail !== undefined) {
        const earliestSeq = events[0]!.seq;
        const cntRow = this.ctx.coreDb.db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM session_events
             WHERE session_id = ? AND subagent_id = ? AND seq < ?${extraFilters}`,
          )
          .get(sessionId, cleanSubId, earliestSeq) as { cnt?: number } | undefined;
        hasMore = Number(cntRow?.cnt ?? 0) > 0;
      } else {
        const latestSeq = events[events.length - 1]!.seq;
        const cntRow = this.ctx.coreDb.db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM session_events
             WHERE session_id = ? AND subagent_id = ? AND seq > ?${extraFilters}`,
          )
          .get(sessionId, cleanSubId, latestSeq) as { cnt?: number } | undefined;
        hasMore = Number(cntRow?.cnt ?? 0) > 0;
      }
    }

    const matchingSummaries = this.listSubagentSummaries(sessionId).filter(
      (s) => s.subagentId === cleanSubId,
    );
    const summary =
      matchingSummaries.length > 0 ? matchingSummaries[matchingSummaries.length - 1]! : null;

    return {
      summary,
      events,
      hasMore,
      totalCount,
      errorCount,
    };
  }

  /**
   * Bilingual Chinese + code search using SQLite FTS5 (trigram >=3 chars) with:
   * - Explicit `OR` / `|`, quoted exact phrases `"..."`, and negative `-term` exclusions
   * - Two-stage Quorum Fallback for multi-term queries (strict AND first; if < ceil(limit/2)
   *   deduplicated session hits, runs a BM25 soft-OR query requiring >= ceil(tokens * 0.5)
   *   distinct tokens and boosting exact numeric IDs / code identifiers / hashes)
   * - Parameterized LIKE fallback for <3 char tokens or malformed FTS5 syntax
   * - Deduplication by sessionId (keeping best ranked match per session)
   */
  public searchHistory(
    query: string,
    limit = 20,
    opts?: {
      botId?: string;
      workstreamId?: string;
      rootSessionId?: string;
      includeArchived?: boolean;
    },
  ): SessionSearchHit[] {
    const trimmed = sanitizeSearchQuery(query);
    if (!trimmed) return [];
    const parsed = parseHistorySearchQuery(trimmed);
    const positiveTerms = parsed.positiveTerms;
    if (positiveTerms.length === 0) return [];

    const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit) || 20));
    const fetchLimit = Math.max(safeLimit * 8, 120);

    type RawSearchRow = {
      session_id: string;
      bot_id: string;
      turn_index: number;
      role: string;
      content: string;
      session_title: string | null;
      updated_at: number;
      bm25_rank?: number;
    };

    const extraConditions: string[] = [];
    const extraParams: Array<string | number> = [];
    if (opts?.botId !== undefined) {
      extraConditions.push("s.bot_id = ?");
      extraParams.push(opts.botId);
    }
    if (opts?.workstreamId !== undefined) {
      extraConditions.push("s.workstream_id = ?");
      extraParams.push(opts.workstreamId);
    }
    if (opts?.rootSessionId !== undefined) {
      extraConditions.push("s.root_session_id = ?");
      extraParams.push(opts.rootSessionId);
    }
    if (opts?.includeArchived === false) {
      extraConditions.push("s.archived = 0");
    }
    const extraWhereSql = extraConditions.length > 0 ? ` AND ${extraConditions.join(" AND ")}` : "";

    const escapeFtsPhrase = (tok: string): string => `"${tok.replaceAll('"', '""')}"`;

    // Resolve session-level negative exclusions (fast FTS5 for >=3 char terms, LIKE for <3 char terms)
    // so `-term` excludes any session containing `term` across its indexed turns.
    const excludedSessionIds = new Set<string>();
    for (const neg of parsed.negativeTerms) {
      if ([...neg].length >= 3) {
        try {
          const negRows = this.ctx.coreDb.db
            .prepare(
              `SELECT DISTINCT session_fts.session_id
               FROM session_fts
               JOIN sessions s ON s.id = session_fts.session_id
               WHERE session_fts MATCH ?${extraWhereSql}`,
            )
            .all(escapeFtsPhrase(neg), ...extraParams) as Array<{ session_id: string }>;
          for (const nr of negRows) excludedSessionIds.add(nr.session_id);
          continue;
        } catch {
          // Fall back to LIKE below
        }
      }
      const negRows = this.ctx.coreDb.db
        .prepare(
          `SELECT DISTINCT session_fts.session_id
           FROM session_fts
           JOIN sessions s ON s.id = session_fts.session_id
           WHERE session_fts.content LIKE ? ESCAPE '\\'${extraWhereSql}`,
        )
        .all(`%${escapeSqlLike(neg)}%`, ...extraParams) as Array<{ session_id: string }>;
      for (const nr of negRows) excludedSessionIds.add(nr.session_id);
    }

    const queryRowsAnd = (terms: readonly ParsedHistoryQueryTerm[]): RawSearchRow[] => {
      if (terms.length === 0) return [];
      const ftsTerms = terms.filter((t) => [...t.text].length >= 3);
      const shortTerms = terms.filter((t) => [...t.text].length < 3);

      const runLikeAnd = (): RawSearchRow[] => {
        const likeClauses = terms.map(() => "session_fts.content LIKE ? ESCAPE '\\'");
        const likeArgs = terms.map((t) => `%${escapeSqlLike(t.text)}%`);
        return this.ctx.coreDb.db
          .prepare(
            `SELECT session_fts.session_id, session_fts.bot_id, session_fts.turn_index,
                    session_fts.role, session_fts.content,
                    s.title AS session_title, s.updated_at
             FROM session_fts
             JOIN sessions s ON s.id = session_fts.session_id
             WHERE ${likeClauses.join(" AND ")}${extraWhereSql}
             ORDER BY s.updated_at DESC
             LIMIT ?`,
          )
          .all(...likeArgs, ...extraParams, fetchLimit) as RawSearchRow[];
      };

      if (ftsTerms.length === 0) {
        return runLikeAnd();
      }
      try {
        const matchExpr = ftsTerms.map((t) => escapeFtsPhrase(t.text)).join(" AND ");
        const shortLikeSql =
          shortTerms.length > 0
            ? ` AND ${shortTerms.map(() => "session_fts.content LIKE ? ESCAPE '\\'").join(" AND ")}`
            : "";
        const shortLikeArgs = shortTerms.map((t) => `%${escapeSqlLike(t.text)}%`);
        return this.ctx.coreDb.db
          .prepare(
            `SELECT session_fts.session_id, session_fts.bot_id, session_fts.turn_index,
                    session_fts.role, session_fts.content,
                    s.title AS session_title, s.updated_at,
                    bm25(session_fts) AS bm25_rank
             FROM session_fts
             JOIN sessions s ON s.id = session_fts.session_id
             WHERE session_fts MATCH ?${shortLikeSql}${extraWhereSql}
             ORDER BY bm25(session_fts) ASC, s.updated_at DESC
             LIMIT ?`,
          )
          .all(matchExpr, ...shortLikeArgs, ...extraParams, fetchLimit) as RawSearchRow[];
      } catch {
        return runLikeAnd();
      }
    };

    const queryRowsOr = (terms: readonly ParsedHistoryQueryTerm[]): RawSearchRow[] => {
      if (terms.length === 0) return [];
      const ftsTerms = terms.filter((t) => [...t.text].length >= 3);
      const shortTerms = terms.filter((t) => [...t.text].length < 3);
      const collected: RawSearchRow[] = [];

      const runLikeOr = (targetTerms: readonly ParsedHistoryQueryTerm[]): RawSearchRow[] => {
        if (targetTerms.length === 0) return [];
        const likeClauses = targetTerms.map(() => "session_fts.content LIKE ? ESCAPE '\\'");
        const likeArgs = targetTerms.map((t) => `%${escapeSqlLike(t.text)}%`);
        return this.ctx.coreDb.db
          .prepare(
            `SELECT session_fts.session_id, session_fts.bot_id, session_fts.turn_index,
                    session_fts.role, session_fts.content,
                    s.title AS session_title, s.updated_at
             FROM session_fts
             JOIN sessions s ON s.id = session_fts.session_id
             WHERE (${likeClauses.join(" OR ")})${extraWhereSql}
             ORDER BY s.updated_at DESC
             LIMIT ?`,
          )
          .all(...likeArgs, ...extraParams, fetchLimit) as RawSearchRow[];
      };

      if (ftsTerms.length > 0) {
        try {
          const matchExpr = ftsTerms.map((t) => escapeFtsPhrase(t.text)).join(" OR ");
          const ftsRows = this.ctx.coreDb.db
            .prepare(
              `SELECT session_fts.session_id, session_fts.bot_id, session_fts.turn_index,
                      session_fts.role, session_fts.content,
                      s.title AS session_title, s.updated_at,
                      bm25(session_fts) AS bm25_rank
               FROM session_fts
               JOIN sessions s ON s.id = session_fts.session_id
               WHERE session_fts MATCH ?${extraWhereSql}
               ORDER BY bm25(session_fts) ASC, s.updated_at DESC
               LIMIT ?`,
            )
            .all(matchExpr, ...extraParams, fetchLimit) as RawSearchRow[];
          collected.push(...ftsRows);
        } catch {
          collected.push(...runLikeOr(ftsTerms));
        }
      }

      if (shortTerms.length > 0) {
        collected.push(...runLikeOr(shortTerms));
      }

      return collected;
    };

    const rowContainsTerm = (lowerContent: string, term: string): boolean =>
      lowerContent.includes(term.toLowerCase());

    const rowPassesNegatives = (row: RawSearchRow, lowerContent: string): boolean => {
      if (excludedSessionIds.has(row.session_id)) return false;
      return parsed.negativeTerms.every((neg) => !lowerContent.includes(neg.toLowerCase()));
    };

    const scoreCandidateRow = (
      row: RawSearchRow,
      terms: readonly ParsedHistoryQueryTerm[],
    ): { matchedCount: number; score: number } => {
      const lower = row.content.toLowerCase();
      if (!rowPassesNegatives(row, lower)) return { matchedCount: 0, score: -1 };
      let matchedCount = 0;
      let idBoost = 0;
      for (const term of terms) {
        if (rowContainsTerm(lower, term.text)) {
          matchedCount += 1;
          if (term.isIdentifier) {
            idBoost += 35;
          } else if (term.isPhrase) {
            idBoost += 15;
          }
        }
      }
      // SQLite FTS5 bm25() returns more negative numbers for better matches
      const bm25Bonus =
        typeof row.bm25_rank === "number" && Number.isFinite(row.bm25_rank)
          ? Math.max(0, Math.min(40, -row.bm25_rank * 4))
          : 0;
      const coverageScore = (matchedCount / Math.max(1, terms.length)) * 100;
      return { matchedCount, score: coverageScore + idBoost + bm25Bonus };
    };

    const positiveTextTokens = positiveTerms.map((t) => t.text);
    const snippetTokens = parsed.hasExplicitOr
      ? positiveTextTokens.slice(0, 16)
      : [trimmed, ...positiveTextTokens].slice(0, 16);

    const deduped: SessionSearchHit[] = [];
    const seenSessions = new Set<string>();

    const pushRow = (r: RawSearchRow) => {
      if (seenSessions.has(r.session_id)) return;
      seenSessions.add(r.session_id);
      const rawSnippet = buildBoundaryAwareSnippet(r.content, snippetTokens);
      deduped.push({
        sessionId: r.session_id,
        botId: r.bot_id,
        sessionTitle: r.session_title ?? null,
        turnIndex: Number(r.turn_index),
        role: r.role,
        snippet: rawSnippet,
        content: r.content,
      });
    };

    if (parsed.hasExplicitOr) {
      // Explicit OR query: retrieve union of candidates and enforce group satisfaction + ranking
      const candidates = queryRowsOr(positiveTerms);
      const ranked: Array<{ row: RawSearchRow; score: number }> = [];
      for (const row of candidates) {
        const lower = row.content.toLowerCase();
        if (!rowPassesNegatives(row, lower)) continue;
        // Row must satisfy at least one disjunctive group (all terms within that group)
        const satisfiesGroup = parsed.orGroups.some(
          (group) => group.length > 0 && group.every((t) => rowContainsTerm(lower, t.text)),
        );
        if (!satisfiesGroup) continue;
        const { score } = scoreCandidateRow(row, positiveTerms);
        if (score >= 0) {
          ranked.push({ row, score });
        }
      }
      ranked.sort(
        (a, b) =>
          b.score - a.score ||
          Number(b.row.updated_at) - Number(a.row.updated_at),
      );
      for (const item of ranked) {
        pushRow(item.row);
        if (deduped.length >= safeLimit) break;
      }
      return deduped;
    }

    // Stage 1: Strict AND
    const stage1Rows = queryRowsAnd(positiveTerms);
    for (const r of stage1Rows) {
      if (!rowPassesNegatives(r, r.content.toLowerCase())) continue;
      pushRow(r);
      if (deduped.length >= safeLimit) break;
    }

    // Stage 2: Quorum Soft-OR Fallback for multi-term queries when strict AND yields < ceil(limit / 2) sessions
    const quorumTriggerThreshold = Math.ceil(safeLimit / 2);
    if (positiveTerms.length >= 2 && deduped.length < quorumTriggerThreshold) {
      const minRequiredTokens = Math.ceil(positiveTerms.length * 0.5);
      const orCandidates = queryRowsOr(positiveTerms);
      const rankedQuorum: Array<{ row: RawSearchRow; score: number }> = [];

      for (const row of orCandidates) {
        if (seenSessions.has(row.session_id)) continue;
        const { matchedCount, score } = scoreCandidateRow(row, positiveTerms);
        if (matchedCount >= minRequiredTokens && score >= 0) {
          rankedQuorum.push({ row, score });
        }
      }

      rankedQuorum.sort(
        (a, b) =>
          b.score - a.score ||
          Number(b.row.updated_at) - Number(a.row.updated_at),
      );
      for (const item of rankedQuorum) {
        pushRow(item.row);
        if (deduped.length >= safeLimit) break;
      }
    }

    return deduped;
  }

  public searchSessionEvents(
    query: string,
    limit = 20,
    opts?: {
      botId?: string;
      workstreamId?: string;
      rootSessionId?: string;
      includeArchived?: boolean;
    },
  ): SessionSearchHit[] {
    return this.searchHistory(sanitizeSearchQuery(query), limit, opts);
  }

  /**
   * Unified ranked global search across session titles/briefs, messages, workstreams, and workstream docs.
   * Supports multi-word EN and CJK queries (1-2 char + 3+ char tokens).
   */
  public searchGlobal(query: string, opts: GlobalSearchOptions = {}): GlobalSearchHit[] {
    const trimmed = sanitizeSearchQuery(query);
    if (!trimmed) return [];
    const tokens = [...new Set(trimmed.split(/\s+/).filter(Boolean))].slice(0, 16);
    if (tokens.length === 0) return [];

    const safeLimit = Math.max(1, Math.min(100, Math.trunc(opts.limit ?? 20) || 20));
    const types = new Set<GlobalSearchEntityType>(
      opts.types && opts.types.length > 0
        ? opts.types
        : ["sessions", "messages", "workstreams", "docs", "bookmarks"],
    );
    const includeArchived = opts.includeArchived !== false;
    const filterBotId = opts.botId?.trim() || undefined;
    const filterWorkstreamId = opts.workstreamId?.trim() || undefined;
    const filterTag = opts.tag ? normalizeSessionTag(opts.tag) : null;
    const lowerQuery = trimmed.toLowerCase();
    const snippetTokens = [trimmed, ...tokens].slice(0, 16);
    const hits: GlobalSearchHit[] = [];

    const parseTagsJson = (raw: unknown): string[] => {
      if (typeof raw !== "string" || !raw.trim()) return [];
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!Array.isArray(parsed)) return [];
        return normalizeSessionTags(parsed.filter((v): v is string => typeof v === "string"));
      } catch {
        return [];
      }
    };

    const scoreTitleAndBody = (title: string, body: string, baseScore: number): number => {
      const lowerTitle = title.toLowerCase();
      let score = baseScore;
      if (lowerTitle === lowerQuery) score += 100;
      else if (lowerTitle.includes(lowerQuery)) score += 60;
      else if (tokens.every((t) => lowerTitle.includes(t.toLowerCase()))) score += 45;
      else if (tokens.some((t) => lowerTitle.includes(t.toLowerCase()))) score += 20;
      if (body.toLowerCase().includes(lowerQuery)) score += 15;
      return score;
    };

    if (types.has("sessions")) {
      const clauses = tokens.map(
        () =>
          "(COALESCE(title, '') LIKE ? ESCAPE '\\' OR COALESCE(continuity_brief, '') LIKE ? ESCAPE '\\' OR COALESCE(first_user_preview, '') LIKE ? ESCAPE '\\' OR COALESCE(last_message_preview, '') LIKE ? ESCAPE '\\' OR COALESCE(tags_json, '[]') LIKE ? ESCAPE '\\')",
      );
      const args: Array<string | number> = [];
      for (const tok of tokens) {
        const pat = `%${escapeSqlLike(tok)}%`;
        args.push(pat, pat, pat, pat, pat);
      }
      if (!includeArchived) {
        clauses.push("archived = 0");
      }
      if (filterBotId) {
        clauses.push("bot_id = ?");
        args.push(filterBotId);
      }
      if (filterWorkstreamId) {
        clauses.push("workstream_id = ?");
        args.push(filterWorkstreamId);
      }
      const sessRows = this.ctx.coreDb.db
        .prepare(
          `SELECT id, bot_id, workstream_id, title, continuity_brief, first_user_preview, last_message_preview, tags_json, updated_at
           FROM sessions
           WHERE ${clauses.join(" AND ")}
           ORDER BY updated_at DESC
           LIMIT ?`,
        )
        .all(...args, safeLimit * 3) as Array<{
        id: string;
        bot_id: string;
        workstream_id: string | null;
        title: string | null;
        continuity_brief: string | null;
        first_user_preview: string | null;
        last_message_preview: string | null;
        tags_json: string | null;
        updated_at: number;
      }>;

      for (const s of sessRows) {
        const tags = parseTagsJson(s.tags_json);
        if (filterTag && !tags.includes(filterTag)) continue;
        const title = s.title?.trim() || s.id;
        const body = [
          s.title ?? "",
          tags.join(" "),
          s.continuity_brief ?? "",
          s.first_user_preview ?? "",
          s.last_message_preview ?? "",
        ]
          .filter(Boolean)
          .join(" ");
        hits.push({
          type: "session",
          id: s.id,
          sessionId: s.id,
          botId: s.bot_id,
          ...(s.workstream_id ? { workstreamId: s.workstream_id } : {}),
          ...(tags.length > 0 ? { tags } : {}),
          title,
          snippet: buildBoundaryAwareSnippet(body, snippetTokens),
          score: scoreTitleAndBody(title, body, 50),
          updatedAt: Number(s.updated_at),
        });
      }
    }

    if (types.has("messages")) {
      const msgHits = this.searchHistory(trimmed, safeLimit * 2, {
        includeArchived,
        ...(filterBotId ? { botId: filterBotId } : {}),
        ...(filterWorkstreamId ? { workstreamId: filterWorkstreamId } : {}),
      });
      const sessMetaMap = new Map<string, { updatedAt: number; tags: string[] }>();
      if (msgHits.length > 0) {
        const ids = [...new Set(msgHits.map((m) => m.sessionId))];
        const placeholders = ids.map(() => "?").join(", ");
        const uRows = this.ctx.coreDb.db
          .prepare(`SELECT id, updated_at, tags_json FROM sessions WHERE id IN (${placeholders})`)
          .all(...ids) as Array<{ id: string; updated_at: number; tags_json: string | null }>;
        for (const u of uRows) {
          sessMetaMap.set(u.id, {
            updatedAt: Number(u.updated_at),
            tags: parseTagsJson(u.tags_json),
          });
        }
      }
      for (const m of msgHits) {
        const meta = sessMetaMap.get(m.sessionId);
        if (filterTag && !(meta?.tags.includes(filterTag))) continue;
        const title = m.sessionTitle?.trim() || m.sessionId;
        hits.push({
          type: "message",
          id: `${m.sessionId}:${m.turnIndex}:${m.role}`,
          sessionId: m.sessionId,
          botId: m.botId,
          turnIndex: m.turnIndex,
          role: m.role,
          ...(meta && meta.tags.length > 0 ? { tags: meta.tags } : {}),
          title,
          snippet: m.snippet,
          score: scoreTitleAndBody(title, m.content, 40),
          updatedAt: meta?.updatedAt ?? 0,
        });
      }
    }

    if (types.has("bookmarks")) {
      const bClauses: string[] = [];
      const bArgs: Array<string | number> = [];
      if (!includeArchived) {
        bClauses.push("COALESCE(s.archived, 0) = 0");
      }
      if (filterBotId) {
        bClauses.push("s.bot_id = ?");
        bArgs.push(filterBotId);
      }
      if (filterWorkstreamId) {
        bClauses.push("s.workstream_id = ?");
        bArgs.push(filterWorkstreamId);
      }
      const bWhere = bClauses.length > 0 ? `WHERE ${bClauses.join(" AND ")}` : "";
      const bookmarkRows = this.ctx.coreDb.db
        .prepare(
          `SELECT b.id, b.session_id, b.turn_index, b.note, b.updated_at,
                  s.bot_id, s.workstream_id, s.title AS session_title, s.tags_json
           FROM turn_bookmarks b
           JOIN sessions s ON s.id = b.session_id
           ${bWhere}
           ORDER BY b.updated_at DESC
           LIMIT 300`,
        )
        .all(...bArgs) as Array<{
        id: string;
        session_id: string;
        turn_index: number;
        note: string;
        updated_at: number;
        bot_id: string;
        workstream_id: string | null;
        session_title: string | null;
        tags_json: string | null;
      }>;

      const findTurnSnippet = this.ctx.coreDb.db.prepare(
        `SELECT content FROM session_fts
         WHERE session_id = ? AND turn_index = ?
         LIMIT 4`,
      );

      for (const b of bookmarkRows) {
        const tags = parseTagsJson(b.tags_json);
        if (filterTag && !tags.includes(filterTag)) continue;
        const sessionTitle = b.session_title?.trim() || b.session_id;
        const turnTexts = (
          findTurnSnippet.all(b.session_id, b.turn_index) as Array<{ content: string }>
        )
          .map((r) => r.content)
          .join(" ");
        const combined = [b.note, sessionTitle, tags.join(" "), turnTexts].filter(Boolean).join(" ");
        const lowerCombined = combined.toLowerCase();
        if (!tokens.every((t) => lowerCombined.includes(t.toLowerCase()))) {
          continue;
        }
        const title = b.note.trim()
          ? `${sessionTitle} · Turn #${b.turn_index}`
          : `${sessionTitle} · Turn #${b.turn_index}`;
        const snippetSource = b.note.trim() ? `${b.note.trim()} — ${turnTexts || sessionTitle}` : (turnTexts || sessionTitle);
        hits.push({
          type: "bookmark",
          id: b.id,
          sessionId: b.session_id,
          botId: b.bot_id,
          ...(b.workstream_id ? { workstreamId: b.workstream_id } : {}),
          ...(tags.length > 0 ? { tags } : {}),
          turnIndex: Number(b.turn_index),
          ...(b.note.trim() ? { note: b.note.trim() } : {}),
          title,
          snippet: buildBoundaryAwareSnippet(snippetSource, snippetTokens),
          score: scoreTitleAndBody(b.note || sessionTitle, combined, 58),
          updatedAt: Number(b.updated_at),
        });
      }
    }

    if (types.has("workstreams") && !filterTag) {
      const clauses = tokens.map(
        () =>
          "(title LIKE ? ESCAPE '\\' OR brief_md LIKE ? ESCAPE '\\' OR COALESCE(closure_summary, '') LIKE ? ESCAPE '\\')",
      );
      const args: Array<string | number> = [];
      for (const tok of tokens) {
        const pat = `%${escapeSqlLike(tok)}%`;
        args.push(pat, pat, pat);
      }
      if (!includeArchived) {
        clauses.push("status = 'active'");
      }
      if (filterWorkstreamId) {
        clauses.push("id = ?");
        args.push(filterWorkstreamId);
      }
      if (filterBotId) {
        clauses.push(
          "EXISTS (SELECT 1 FROM sessions s WHERE s.workstream_id = workstreams.id AND s.bot_id = ?)",
        );
        args.push(filterBotId);
      }
      const wsRows = this.ctx.coreDb.db
        .prepare(
          `SELECT id, title, brief_md, closure_summary, updated_at
           FROM workstreams
           WHERE ${clauses.join(" AND ")}
           ORDER BY updated_at DESC
           LIMIT ?`,
        )
        .all(...args, safeLimit * 2) as Array<{
        id: string;
        title: string;
        brief_md: string;
        closure_summary: string | null;
        updated_at: number;
      }>;
      for (const w of wsRows) {
        const body = [w.title, w.brief_md, w.closure_summary ?? ""].filter(Boolean).join(" ");
        hits.push({
          type: "workstream",
          id: w.id,
          workstreamId: w.id,
          title: w.title,
          snippet: buildBoundaryAwareSnippet(body, snippetTokens),
          score: scoreTitleAndBody(w.title, body, 55),
          updatedAt: Number(w.updated_at),
        });
      }
    }

    if (types.has("docs") && !filterTag) {
      const clauses = tokens.map(
        () => "(d.slug LIKE ? ESCAPE '\\' OR d.title LIKE ? ESCAPE '\\' OR d.content_md LIKE ? ESCAPE '\\')",
      );
      const args: Array<string | number> = [];
      for (const tok of tokens) {
        const pat = `%${escapeSqlLike(tok)}%`;
        args.push(pat, pat, pat);
      }
      if (!includeArchived) {
        clauses.push("w.status = 'active'");
      }
      if (filterWorkstreamId) {
        clauses.push("d.workstream_id = ?");
        args.push(filterWorkstreamId);
      }
      if (filterBotId) {
        clauses.push(
          "EXISTS (SELECT 1 FROM sessions s WHERE s.workstream_id = d.workstream_id AND s.bot_id = ?)",
        );
        args.push(filterBotId);
      }
      const docRows = this.ctx.coreDb.db
        .prepare(
          `SELECT d.id, d.workstream_id, d.slug, d.title, d.content_md, d.updated_at
           FROM workstream_docs d
           JOIN workstreams w ON w.id = d.workstream_id
           WHERE ${clauses.join(" AND ")}
           ORDER BY d.updated_at DESC
           LIMIT ?`,
        )
        .all(...args, safeLimit * 2) as Array<{
        id: string;
        workstream_id: string;
        slug: string;
        title: string;
        content_md: string;
        updated_at: number;
      }>;
      for (const d of docRows) {
        const body = [d.slug, d.title, d.content_md].filter(Boolean).join(" ");
        hits.push({
          type: "doc",
          id: d.id,
          workstreamId: d.workstream_id,
          slug: d.slug,
          title: d.title,
          snippet: buildBoundaryAwareSnippet(body, snippetTokens),
          score: scoreTitleAndBody(d.title, body, 45),
          updatedAt: Number(d.updated_at),
        });
      }
    }

    hits.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
    return hits.slice(0, safeLimit);
  }

  /**
   * 30-day cold compaction: shrinks oversized tool_result payloads on closed sessions to keep SQLite compact.
   */
  public compactColdToolResults(olderThanMs = 30 * 24 * 60 * 60 * 1000, now = Date.now()): number {
    if (!Number.isFinite(olderThanMs) || olderThanMs <= 0) return 0;
    const cutoff = now - olderThanMs;
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT e.seq, e.payload_json
         FROM session_events e
         JOIN sessions s ON s.id = e.session_id
         WHERE s.status = 'closed' AND e.kind = 'tool_result' AND e.created_at < ?
           AND length(e.payload_json) > 512
           AND COALESCE(json_extract(e.payload_json, '$.compacted'), 0) != 1`,
      )
      .all(cutoff) as Array<{ seq: number; payload_json: string }>;

    if (rows.length === 0) return 0;

    let compactedCount = 0;
    this.ctx.coreDb.transaction(() => {
      const upd = this.ctx.coreDb.db.prepare("UPDATE session_events SET payload_json = ? WHERE seq = ?");
      for (const r of rows) {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(r.payload_json) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (parsed.compacted === true) continue;
        const outputStr = typeof parsed.output === "string" ? parsed.output : "";
        upd.run(
          JSON.stringify({
            ...parsed,
            output: `${outputStr.slice(0, 200)}...[compacted ${outputStr.length} chars]`,
            compacted: true,
          }),
          r.seq,
        );
        compactedCount += 1;
      }
    });

    return compactedCount;
  }
}
