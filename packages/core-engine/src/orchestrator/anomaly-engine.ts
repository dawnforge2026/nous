import { createHash, randomUUID } from "node:crypto";
import {
  AGENT_ANOMALY_KINDS,
  AgentAnomalyStatusSchema,
  AgentAnomalyThresholdsSchema,
  computeTokenQuadrant,
  type AgentAnomaly,
  type AgentAnomalyKind,
  type AgentAnomalySeverity,
  type AgentAnomalyStatus,
  type AgentAnomalySummary,
  type AgentAnomalyThresholds,
} from "@nous/protocol";
import type { OrchestratorContext } from "./context.js";
import { normalizeObservatoryToolName } from "./helpers.js";
import { GuardrailError, type BotRecord, type SessionRecord } from "./types.js";

export const DEFAULT_AGENT_ANOMALY_THRESHOLDS: AgentAnomalyThresholds =
  AgentAnomalyThresholdsSchema.parse({});

export interface AgentAnomalyScanOptions {
  sessionId?: string;
  botId?: string;
  windowHours?: number;
  limitSessions?: number;
  thresholds?: Partial<AgentAnomalyThresholds>;
  now?: number;
}

export interface AgentAnomalyListFilter {
  status?: AgentAnomalyStatus | "all";
  severity?: AgentAnomalySeverity;
  kind?: AgentAnomalyKind;
  botId?: string;
  sessionId?: string;
  windowHours?: number;
  limit?: number;
  now?: number;
}

export interface AgentAnomalyScanResult {
  scannedSessions: number;
  detectedCount: number;
  created: AgentAnomaly[];
  updated: AgentAnomaly[];
  escalatedToCritical: AgentAnomaly[];
  autoResolved: AgentAnomaly[];
  anomalies: AgentAnomaly[];
  summary: AgentAnomalySummary;
}

export interface AgentAnomalyEngineDeps {
  getBot(botId: string): BotRecord | null;
  getBotByNameOrId(idOrName: string): BotRecord | null;
  getSession(sessionId: string): SessionRecord | null;
}

interface DetectedCandidate {
  kind: AgentAnomalyKind;
  severity: AgentAnomalySeverity;
  sessionId: string;
  botId: string;
  rootSessionId: string | null;
  fingerprint: string;
  title: string;
  summary: string;
  evidence: Record<string, unknown>;
  latestEventAt: number;
}

type SessionEventRow = {
  seq: number;
  session_id: string;
  turn_index: number;
  kind: string;
  payload_json: string;
  duration_ms: number | null;
  created_at: number;
};

const SEVERITY_RANK: Record<AgentAnomalySeverity, number> = {
  info: 0,
  warning: 1,
  critical: 2,
};

const NON_TRANSIENT_ANOMALY_TTL_MS: Record<AgentAnomalySeverity, number> = {
  info: 24 * 60 * 60_000,
  warning: 24 * 60 * 60_000,
  critical: 72 * 60 * 60_000,
};

function isCrossSessionFingerprint(fingerprint: string): boolean {
  return (
    fingerprint.startsWith("failover_storm:bot:") ||
    fingerprint.startsWith("high_rollover:")
  );
}

const RETRY_FAILOVER_TEXT_RE =
  /failover|retry|rate[\s_-]?limit|too many requests|timeout|timed out|overloaded|service unavailable|bad gateway|gateway timeout|\b(?:429|502|503|504)\b|upstream/i;

function computeMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function safeParseObject(raw: string): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore malformed legacy payload
  }
  return {};
}

const TOOL_TARGET_PICK_KEYS = [
  "path",
  "filepath",
  "target",
  "command",
  "commandline",
  "cmd",
  "url",
  "query",
  "pattern",
  "selector",
  "ref",
  "name",
  "worktreepath",
  "repopath",
] as const;

const TOOL_TARGET_SIG_MAX_LEN = 96;
const TOOL_TARGET_SIG_PREFIX_LEN = 44;
const TOOL_TARGET_SIG_SUFFIX_LEN = 42;

function normalizeToolTargetKey(key: string): string {
  return key.trim().toLowerCase().replace(/[_-]/g, "");
}

function formatToolTargetSignature(raw: string): string {
  const normalized = raw.trim().replace(/\s+/g, " ").toLowerCase();
  if (normalized.length <= TOOL_TARGET_SIG_MAX_LEN) {
    return normalized;
  }
  const digest = createHash("sha256").update(normalized).digest("hex").slice(0, 8);
  const prefix = normalized.slice(0, TOOL_TARGET_SIG_PREFIX_LEN);
  const tail = normalized.slice(-TOOL_TARGET_SIG_SUFFIX_LEN);
  return `${prefix}…${tail}#${digest}`;
}

export function extractToolTargetSignature(rawName: string, input: unknown): string {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const rec = input as Record<string, unknown>;
    const nonEmptyByNormKey = new Map<string, string>();
    for (const [k, v] of Object.entries(rec)) {
      if (typeof v === "string" && v.trim().length > 0) {
        const nk = normalizeToolTargetKey(k);
        if (!nonEmptyByNormKey.has(nk)) {
          nonEmptyByNormKey.set(nk, v);
        }
      }
    }
    for (const pick of TOOL_TARGET_PICK_KEYS) {
      const val = nonEmptyByNormKey.get(pick);
      if (val !== undefined) {
        return formatToolTargetSignature(val);
      }
    }
    const keys = Object.keys(rec).sort();
    if (keys.length > 0) {
      try {
        const serialized = JSON.stringify(
          Object.fromEntries(keys.slice(0, 4).map((k) => [k, rec[k]])),
        );
        if (typeof serialized === "string" && serialized.trim().length > 0) {
          return formatToolTargetSignature(serialized);
        }
      } catch {
        // fallback below
      }
    }
  }
  if (typeof input === "string" && input.trim().length > 0) {
    return formatToolTargetSignature(input);
  }
  return formatToolTargetSignature(rawName);
}

function maxSlidingWindowCount(timestampsAsc: number[], windowMs: number): {
  count: number;
  startTs: number;
  endTs: number;
} {
  if (timestampsAsc.length === 0) return { count: 0, startTs: 0, endTs: 0 };
  let left = 0;
  let bestCount = 0;
  let bestStart = timestampsAsc[0]!;
  let bestEnd = timestampsAsc[0]!;
  for (let right = 0; right < timestampsAsc.length; right++) {
    const rightTs = timestampsAsc[right]!;
    while (left < right && rightTs - timestampsAsc[left]! > windowMs) {
      left++;
    }
    const count = right - left + 1;
    if (count > bestCount || (count === bestCount && rightTs > bestEnd)) {
      bestCount = count;
      bestStart = timestampsAsc[left]!;
      bestEnd = rightTs;
    }
  }
  return { count: bestCount, startTs: bestStart, endTs: bestEnd };
}

/**
 * Pure, fast, direct-SQLite AgentOps Anomaly Detection Engine implementing
 * 9 generic open-source anti-pattern detectors with deduplicated upsert semantics
 * and automatic resolution for transient wait/stall states.
 */
export class AgentAnomalyEngine {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: AgentAnomalyEngineDeps,
  ) {}

  private sanitizeText(raw: string, maxLen = 240): string {
    const redacted = this.ctx.options.redactSecrets
      ? this.ctx.options.redactSecrets(raw)
      : raw;
    return redacted.replace(/\s+/g, " ").trim().slice(0, maxLen);
  }

  private resolveBotIdFilter(rawBotRef?: string): string | undefined {
    const clean = rawBotRef?.trim();
    if (!clean) return undefined;
    return this.deps.getBotByNameOrId(clean)?.id ?? clean;
  }

  private mapAnomalyRow(row: Record<string, unknown>): AgentAnomaly {
    let evidence: Record<string, unknown> = {};
    if (typeof row.evidence_json === "string" && row.evidence_json.trim().length > 0) {
      evidence = safeParseObject(row.evidence_json);
    }
    return {
      id: String(row.id),
      kind: String(row.kind) as AgentAnomalyKind,
      severity: String(row.severity) as AgentAnomalySeverity,
      status: String(row.status) as AgentAnomalyStatus,
      sessionId: String(row.session_id),
      botId: String(row.bot_id),
      rootSessionId:
        typeof row.root_session_id === "string" && row.root_session_id.trim().length > 0
          ? row.root_session_id
          : null,
      fingerprint: String(row.fingerprint),
      title: String(row.title),
      summary: String(row.summary),
      evidence,
      occurrenceCount: Math.max(1, Number(row.occurrence_count ?? 1)),
      firstSeenAt: Number(row.first_seen_at),
      lastSeenAt: Number(row.last_seen_at),
      resolvedAt:
        row.resolved_at !== null && row.resolved_at !== undefined ? Number(row.resolved_at) : null,
      alertedAt:
        row.alerted_at !== null && row.alerted_at !== undefined ? Number(row.alerted_at) : null,
    };
  }

  /**
   * Atomically claims durable alert dispatch for an open critical anomaly so each
   * anomaly triggers at most one critical alert across scans and Hub restarts.
   */
  public claimAgentAnomalyAlert(id: string, now = Date.now()): boolean {
    const info = this.ctx.coreDb.db
      .prepare(
        `UPDATE agent_anomalies
         SET alerted_at = ?
         WHERE id = ? AND status = 'open' AND severity = 'critical' AND alerted_at IS NULL`,
      )
      .run(now, id);
    return Number(info.changes) > 0;
  }

  public getAgentAnomaly(id: string): AgentAnomaly | null {
    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM agent_anomalies WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapAnomalyRow(row) : null;
  }

  public listAgentAnomalies(filters: AgentAnomalyListFilter = {}): AgentAnomaly[] {
    const now = filters.now ?? Date.now();
    const conditions: string[] = [];
    const args: Array<string | number> = [];

    if (filters.status && filters.status !== "all") {
      const parsed = AgentAnomalyStatusSchema.safeParse(filters.status);
      if (!parsed.success) {
        throw new GuardrailError("INVALID_ANOMALY_STATUS", `Invalid anomaly status: ${filters.status}`);
      }
      conditions.push("status = ?");
      args.push(parsed.data);
    }
    if (filters.severity) {
      conditions.push("severity = ?");
      args.push(filters.severity);
    }
    if (filters.kind) {
      conditions.push("kind = ?");
      args.push(filters.kind);
    }
    const botId = this.resolveBotIdFilter(filters.botId);
    if (botId) {
      conditions.push("bot_id = ?");
      args.push(botId);
    }
    if (filters.sessionId?.trim()) {
      conditions.push("session_id = ?");
      args.push(filters.sessionId.trim());
    }
    if (
      typeof filters.windowHours === "number" &&
      Number.isFinite(filters.windowHours) &&
      filters.windowHours > 0
    ) {
      conditions.push("last_seen_at >= ?");
      args.push(now - Math.round(filters.windowHours * 3_600_000));
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rawLimit = filters.limit ?? 100;
    const limit = Math.max(1, Math.min(500, Math.trunc(Number.isFinite(rawLimit) ? rawLimit : 100)));

    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT * FROM agent_anomalies
         ${whereClause}
         ORDER BY
           CASE status WHEN 'open' THEN 0 WHEN 'acknowledged' THEN 1 ELSE 2 END ASC,
           CASE severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END ASC,
           last_seen_at DESC
         LIMIT ?`,
      )
      .all(...args, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapAnomalyRow(r));
  }

  public updateAgentAnomalyStatus(
    id: string,
    rawStatus: AgentAnomalyStatus,
    now = Date.now(),
  ): AgentAnomaly | null {
    const parsed = AgentAnomalyStatusSchema.safeParse(rawStatus);
    if (!parsed.success) {
      throw new GuardrailError("INVALID_ANOMALY_STATUS", `Invalid anomaly status: ${String(rawStatus)}`);
    }
    const nextStatus = parsed.data;
    const existing = this.getAgentAnomaly(id);
    if (!existing) return null;

    const resolvedAt =
      nextStatus === "resolved" || nextStatus === "dismissed"
        ? now
        : nextStatus === "open"
          ? null
          : existing.resolvedAt ?? null;

    if (nextStatus === "open" && existing.status !== "open") {
      const duplicateOpen = this.ctx.coreDb.db
        .prepare(
          `SELECT id FROM agent_anomalies
           WHERE session_id = ? AND kind = ? AND fingerprint = ? AND status = 'open' AND id != ?
           LIMIT 1`,
        )
        .get(existing.sessionId, existing.kind, existing.fingerprint, existing.id) as
        | { id: string }
        | undefined;
      if (duplicateOpen) {
        throw new GuardrailError(
          "ANOMALY_DUPLICATE_OPEN",
          `An open anomaly (${duplicateOpen.id}) already exists for (${existing.sessionId}, ${existing.kind}, ${existing.fingerprint})`,
        );
      }
    }

    this.ctx.coreDb.db
      .prepare("UPDATE agent_anomalies SET status = ?, resolved_at = ? WHERE id = ?")
      .run(nextStatus, resolvedAt, id);
    return this.getAgentAnomaly(id);
  }

  public getAgentAnomalySummary(
    windowHours?: number,
    filters?: { botId?: string; sessionId?: string; now?: number },
  ): AgentAnomalySummary {
    const now = filters?.now ?? Date.now();
    const conditions: string[] = [];
    const args: Array<string | number> = [];

    if (typeof windowHours === "number" && Number.isFinite(windowHours) && windowHours > 0) {
      conditions.push("last_seen_at >= ?");
      args.push(now - Math.round(windowHours * 3_600_000));
    }
    const botId = this.resolveBotIdFilter(filters?.botId);
    if (botId) {
      conditions.push("bot_id = ?");
      args.push(botId);
    }
    if (filters?.sessionId?.trim()) {
      conditions.push("session_id = ?");
      args.push(filters.sessionId.trim());
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT status, severity, kind, COUNT(*) AS cnt
         FROM agent_anomalies
         ${whereClause}
         GROUP BY status, severity, kind`,
      )
      .all(...args) as Array<{ status: string; severity: string; kind: string; cnt: number }>;

    const byStatus: Record<string, number> = {
      open: 0,
      acknowledged: 0,
      resolved: 0,
      dismissed: 0,
    };
    const bySeverity: Record<string, number> = {
      critical: 0,
      warning: 0,
      info: 0,
    };
    const openBySeverity: Record<string, number> = {
      critical: 0,
      warning: 0,
      info: 0,
    };
    const byKind: Record<string, number> = {};
    const openByKind: Record<string, number> = {};
    for (const k of AGENT_ANOMALY_KINDS) {
      byKind[k] = 0;
      openByKind[k] = 0;
    }

    let total = 0;
    let open = 0;
    for (const row of rows) {
      const cnt = Number(row.cnt ?? 0);
      total += cnt;
      byStatus[row.status] = (byStatus[row.status] ?? 0) + cnt;
      bySeverity[row.severity] = (bySeverity[row.severity] ?? 0) + cnt;
      byKind[row.kind] = (byKind[row.kind] ?? 0) + cnt;
      if (row.status === "open") {
        open += cnt;
        openBySeverity[row.severity] = (openBySeverity[row.severity] ?? 0) + cnt;
        openByKind[row.kind] = (openByKind[row.kind] ?? 0) + cnt;
      }
    }

    return {
      ...(typeof windowHours === "number" && Number.isFinite(windowHours) && windowHours > 0
        ? { windowHours }
        : {}),
      total,
      open,
      byStatus,
      bySeverity,
      byKind,
      openBySeverity,
      openByKind,
    };
  }

  public scanAgentAnomalies(opts: AgentAnomalyScanOptions = {}): AgentAnomalyScanResult {
    const now = opts.now ?? Date.now();
    const thresholds = AgentAnomalyThresholdsSchema.parse(opts.thresholds ?? {});
    const windowHours =
      typeof opts.windowHours === "number" && Number.isFinite(opts.windowHours) && opts.windowHours > 0
        ? opts.windowHours
        : 24;
    const sinceMs = now - Math.round(windowHours * 3_600_000);
    const limitSessions = Math.max(
      1,
      Math.min(1000, Math.trunc(opts.limitSessions ?? 200)),
    );
    const botIdFilter = this.resolveBotIdFilter(opts.botId);

    // 1. Resolve target sessions
    let sessions: SessionRecord[] = [];
    if (opts.sessionId?.trim()) {
      const single = this.deps.getSession(opts.sessionId.trim());
      if (!single) {
        throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${opts.sessionId}`);
      }
      sessions = [single];
    } else {
      const conditions = [
        "(updated_at >= ? OR status IN ('running', 'checkpointing', 'awaiting_approval', 'paused'))",
      ];
      const args: Array<string | number> = [sinceMs];
      if (botIdFilter) {
        conditions.push("bot_id = ?");
        args.push(botIdFilter);
      }
      const rows = this.ctx.coreDb.db
        .prepare(
          `SELECT * FROM sessions
           WHERE ${conditions.join(" AND ")}
           ORDER BY updated_at DESC
           LIMIT ?`,
        )
        .all(...args, limitSessions) as Array<Record<string, unknown>>;
      sessions = rows.map((r) => this.ctx.mapSessionRow(r));
    }

    const candidates: DetectedCandidate[] = [];
    const activeTransientKeys = new Set<string>();

    if (sessions.length > 0) {
      const sessionIds = sessions.map((s) => s.id);
      const placeholders = sessionIds.map(() => "?").join(", ");

      // Batch load relevant non-superseded session events scoped to the scan window
      const eventRows = this.ctx.coreDb.db
        .prepare(
          `SELECT seq, session_id, turn_index, kind,
                  CASE WHEN kind IN ('tool_call', 'tool_result', 'usage', 'approval_req', 'approval_res', 'provider_failover', 'turn_error', 'error', 'job_state', 'session_rolled_over')
                       THEN payload_json ELSE '{}' END AS payload_json,
                  duration_ms, created_at
           FROM session_events
           WHERE session_id IN (${placeholders}) AND superseded = 0
             AND (created_at >= ? OR kind IN ('approval_req', 'approval_res'))
           ORDER BY seq ASC`,
        )
        .all(...sessionIds, sinceMs) as SessionEventRow[];

      const eventsBySession = new Map<string, SessionEventRow[]>();
      const lastEventAtBySession = new Map<string, number>();
      const maxTsRows = this.ctx.coreDb.db
        .prepare(
          `SELECT session_id, MAX(created_at) AS max_ts
           FROM session_events
           WHERE session_id IN (${placeholders}) AND superseded = 0
           GROUP BY session_id`,
        )
        .all(...sessionIds) as Array<{ session_id: string; max_ts: number | null }>;
      for (const row of maxTsRows) {
        if (row.max_ts !== null && row.max_ts !== undefined) {
          lastEventAtBySession.set(row.session_id, Number(row.max_ts));
        }
      }
      for (const ev of eventRows) {
        const list = eventsBySession.get(ev.session_id) ?? [];
        list.push(ev);
        eventsBySession.set(ev.session_id, list);
        const prevTs = lastEventAtBySession.get(ev.session_id) ?? 0;
        if (Number(ev.created_at) > prevTs) {
          lastEventAtBySession.set(ev.session_id, Number(ev.created_at));
        }
      }

      // Preload non-open (resolved/dismissed/acknowledged) watermarks so resolved loops/storms
      // only count genuinely fresh events occurring strictly AFTER the watermark.
      const sessionWatermarks = new Map<string, number>();
      const wmRows = this.ctx.coreDb.db
        .prepare(
          `SELECT session_id, kind, fingerprint, MAX(MAX(COALESCE(resolved_at, 0), last_seen_at)) AS wm
           FROM agent_anomalies
           WHERE session_id IN (${placeholders}) AND status != 'open'
           GROUP BY session_id, kind, fingerprint`,
        )
        .all(...sessionIds) as Array<{
        session_id: string;
        kind: string;
        fingerprint: string;
        wm: number;
      }>;
      for (const r of wmRows) {
        sessionWatermarks.set(`${r.session_id}::${r.kind}::${r.fingerprint}`, Number(r.wm ?? 0));
      }

      // Precompute 7-day per-bot turn burn baselines for TOKEN_BURN_SPIKE
      const uniqueBotIds = [...new Set(sessions.map((s) => s.botId))];
      const botBurnBaseline = this.computeBot7dBurnMedians(uniqueBotIds, now);

      const crossSessionWatermarks = new Map<string, number>();
      if (uniqueBotIds.length > 0) {
        const botPlaceholders = uniqueBotIds.map(() => "?").join(", ");
        const crossWmRows = this.ctx.coreDb.db
          .prepare(
            `SELECT kind, fingerprint, MAX(MAX(COALESCE(resolved_at, 0), last_seen_at)) AS wm
             FROM agent_anomalies
             WHERE bot_id IN (${botPlaceholders}) AND status != 'open'
               AND (fingerprint LIKE 'failover_storm:bot:%' OR fingerprint LIKE 'high_rollover:%')
             GROUP BY kind, fingerprint`,
          )
          .all(...uniqueBotIds) as Array<{ kind: string; fingerprint: string; wm: number }>;
        for (const r of crossWmRows) {
          crossSessionWatermarks.set(`${r.kind}::${r.fingerprint}`, Number(r.wm ?? 0));
        }
      }

      // Load pending structured decisions for scanned sessions
      const pendingDecisionRows = this.ctx.coreDb.db
        .prepare(
          `SELECT id, session_id, bot_id, title, created_at
           FROM decision_requests
           WHERE session_id IN (${placeholders}) AND status = 'pending'`,
        )
        .all(...sessionIds) as Array<{
        id: string;
        session_id: string;
        bot_id: string;
        title: string;
        created_at: number;
      }>;
      const pendingDecisionsBySession = new Map<
        string,
        Array<{ id: string; title: string; createdAt: number }>
      >();
      for (const dr of pendingDecisionRows) {
        const list = pendingDecisionsBySession.get(dr.session_id) ?? [];
        list.push({ id: dr.id, title: dr.title, createdAt: Number(dr.created_at) });
        pendingDecisionsBySession.set(dr.session_id, list);
      }

      const sessionTriggeredFailoverStorm = new Set<string>();

      for (const sess of sessions) {
        const sessEvents = eventsBySession.get(sess.id) ?? [];

        // Detectors 1, 2, 7: Tool trajectories (TOOL_ERROR_LOOP, TOOL_THRASHING, LONG_TOOL_RUN)
        this.detectToolAnomalies(
          sess,
          sessEvents,
          thresholds,
          now,
          sessionWatermarks,
          candidates,
          activeTransientKeys,
        );

        // Detectors 3 & 4: Token & KV cache efficiency (CACHE_COLLAPSE, TOKEN_BURN_SPIKE)
        this.detectUsageAnomalies(
          sess,
          sessEvents,
          botBurnBaseline.get(sess.botId) ?? { median: 0, sampleCount: 0 },
          thresholds,
          sinceMs,
          candidates,
        );

        // Detector 5 (session-level): FAILOVER_STORM
        if (this.detectSessionFailoverStorm(sess, sessEvents, thresholds, sessionWatermarks, candidates)) {
          sessionTriggeredFailoverStorm.add(sess.id);
        }

        // Detector 8: L2_APPROVAL_WAIT (pending L2 approvals + pending decision requests)
        this.detectApprovalAndDecisionWaits(
          sess,
          sessEvents,
          pendingDecisionsBySession.get(sess.id) ?? [],
          thresholds,
          now,
          candidates,
          activeTransientKeys,
        );

        // Detector 9: STALLED_RUN
        const lastEventAt = lastEventAtBySession.get(sess.id) ?? sess.updatedAt;
        if (
          (sess.status === "running" || sess.status === "checkpointing") &&
          now - lastEventAt >= thresholds.stalledRunMs
        ) {
          const idleMs = Math.max(0, Math.round(now - lastEventAt));
          const fp = `stalled_run:${sess.id}`;
          activeTransientKeys.add(`${sess.id}::STALLED_RUN::${fp}`);
          candidates.push({
            kind: "STALLED_RUN",
            severity: idleMs >= thresholds.stalledRunMs * 3 ? "critical" : "warning",
            sessionId: sess.id,
            botId: sess.botId,
            rootSessionId: sess.rootSessionId,
            fingerprint: fp,
            title: `Stalled ${sess.status} session (${Math.round(idleMs / 60_000)}m idle)`,
            summary: `Session ${sess.id} remained in "${sess.status}" with no new session_events for ${Math.round(idleMs / 1000)}s.`,
            evidence: {
              sessionStatus: sess.status,
              lastEventAt,
              idleMs,
              thresholdMs: thresholds.stalledRunMs,
            },
            latestEventAt: lastEventAt,
          });
        }
      }

      // Detector 5 (bot-level cross-session): FAILOVER_STORM
      this.detectBotFailoverStorms(
        uniqueBotIds,
        sinceMs,
        now,
        thresholds,
        sessionTriggeredFailoverStorm,
        crossSessionWatermarks,
        candidates,
      );

      // Detector 6: HIGH_ROLLOVER across logical lanes
      this.detectHighRollovers(sessions, thresholds, candidates);
    }

    // 2. Deduplicated Upsert + Auto-Resolve transient & lifecycle-expired anomalies in one WAL transaction
    const created: AgentAnomaly[] = [];
    const updated: AgentAnomaly[] = [];
    const escalatedToCritical: AgentAnomaly[] = [];
    const autoResolved: AgentAnomaly[] = [];

    this.ctx.coreDb.transaction(() => {
      for (const c of candidates) {
        const isTransient =
          c.kind === "L2_APPROVAL_WAIT" ||
          c.kind === "STALLED_RUN" ||
          (c.kind === "LONG_TOOL_RUN" && c.evidence.inFlight === true);
        if (!isTransient) {
          const targetSess = this.deps.getSession(c.sessionId);
          if (
            !targetSess ||
            targetSess.status === "closed" ||
            targetSess.archived ||
            targetSess.rolledOverTo !== null
          ) {
            continue;
          }
        }

        const crossSession = isCrossSessionFingerprint(c.fingerprint);
        const openRow = (
          crossSession
            ? this.ctx.coreDb.db
                .prepare(
                  `SELECT * FROM agent_anomalies
                   WHERE kind = ? AND fingerprint = ? AND status = 'open'
                   ORDER BY last_seen_at DESC
                   LIMIT 1`,
                )
                .get(c.kind, c.fingerprint)
            : this.ctx.coreDb.db
                .prepare(
                  `SELECT * FROM agent_anomalies
                   WHERE session_id = ? AND kind = ? AND fingerprint = ? AND status = 'open'
                   LIMIT 1`,
                )
                .get(c.sessionId, c.kind, c.fingerprint)
        ) as Record<string, unknown> | undefined;

        const effectiveEventAt = c.latestEventAt > 0 ? Math.min(now, c.latestEventAt) : now;

        if (openRow) {
          const prev = this.mapAnomalyRow(openRow);
          const mergedSeverity: AgentAnomalySeverity =
            SEVERITY_RANK[c.severity] >= SEVERITY_RANK[prev.severity] ? c.severity : prev.severity;
          const hasNewEvent = effectiveEventAt > prev.lastSeenAt;
          const severityEscalated = SEVERITY_RANK[mergedSeverity] > SEVERITY_RANK[prev.severity];
          if (!hasNewEvent && !severityEscalated) {
            // Idempotent periodic sweep: unchanged historical events must NOT inflate
            // occurrence_count or rewrite last_seen_at = now.
            continue;
          }
          const nextCount = hasNewEvent ? prev.occurrenceCount + 1 : prev.occurrenceCount;
          const nextLastSeenAt = hasNewEvent ? effectiveEventAt : prev.lastSeenAt;
          const nextSessionId = crossSession ? c.sessionId : prev.sessionId;
          this.ctx.coreDb.db
            .prepare(
              `UPDATE agent_anomalies
               SET session_id = ?,
                   severity = ?,
                   title = ?,
                   summary = ?,
                   evidence_json = ?,
                   occurrence_count = ?,
                   last_seen_at = ?
               WHERE id = ?`,
            )
            .run(
              nextSessionId,
              mergedSeverity,
              c.title,
              c.summary,
              JSON.stringify(c.evidence),
              nextCount,
              nextLastSeenAt,
              prev.id,
            );
          const refreshed = this.getAgentAnomaly(prev.id);
          if (refreshed) {
            updated.push(refreshed);
            if (prev.severity !== "critical" && mergedSeverity === "critical") {
              escalatedToCritical.push(refreshed);
            }
          }
          continue;
        }

        // Prevent re-opening already acknowledged/dismissed/resolved anomaly for identical historical events
        const latestNonOpen = (
          crossSession
            ? this.ctx.coreDb.db
                .prepare(
                  `SELECT status, last_seen_at, resolved_at FROM agent_anomalies
                   WHERE kind = ? AND fingerprint = ? AND status != 'open'
                   ORDER BY last_seen_at DESC
                   LIMIT 1`,
                )
                .get(c.kind, c.fingerprint)
            : this.ctx.coreDb.db
                .prepare(
                  `SELECT status, last_seen_at, resolved_at FROM agent_anomalies
                   WHERE session_id = ? AND kind = ? AND fingerprint = ? AND status != 'open'
                   ORDER BY last_seen_at DESC
                   LIMIT 1`,
                )
                .get(c.sessionId, c.kind, c.fingerprint)
        ) as
          | { status: string; last_seen_at: number; resolved_at: number | null }
          | undefined;

        if (latestNonOpen) {
          const watermark = Math.max(
            Number(latestNonOpen.last_seen_at ?? 0),
            Number(latestNonOpen.resolved_at ?? 0),
          );
          if (effectiveEventAt <= watermark) {
            continue;
          }
        }

        const id = `anom_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        this.ctx.coreDb.db
          .prepare(
            `INSERT INTO agent_anomalies (
               id, kind, severity, status, session_id, bot_id, root_session_id,
               fingerprint, title, summary, evidence_json, occurrence_count,
               first_seen_at, last_seen_at, resolved_at
             )
             VALUES (?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NULL)`,
          )
          .run(
            id,
            c.kind,
            c.severity,
            c.sessionId,
            c.botId,
            c.rootSessionId,
            c.fingerprint,
            c.title,
            c.summary,
            JSON.stringify(c.evidence),
            effectiveEventAt,
            effectiveEventAt,
          );
        const inserted = this.getAgentAnomaly(id);
        if (inserted) created.push(inserted);
      }

      // Auto-resolve transient wait/stall/in-flight tool anomalies (`L2_APPROVAL_WAIT`, `STALLED_RUN`,
      // and `LONG_TOOL_RUN` where `evidence.inFlight === true`) once recovered, AND lifecycle/TTL
      // auto-resolve non-transient anomalies when their session is closed/archived/rolled-over
      // or idle past TTL (24h warning/info, 72h critical).
      const openConditions = ["status = 'open'"];
      const openArgs: Array<string | number> = [];
      if (opts.sessionId?.trim()) {
        openConditions.push("session_id = ?");
        openArgs.push(opts.sessionId.trim());
      } else if (botIdFilter) {
        openConditions.push("bot_id = ?");
        openArgs.push(botIdFilter);
      }
      const openRows = this.ctx.coreDb.db
        .prepare(
          `SELECT * FROM agent_anomalies
           WHERE ${openConditions.join(" AND ")}`,
        )
        .all(...openArgs) as Array<Record<string, unknown>>;

      for (const row of openRows) {
        const anom = this.mapAnomalyRow(row);
        const isTransient =
          anom.kind === "L2_APPROVAL_WAIT" ||
          anom.kind === "STALLED_RUN" ||
          (anom.kind === "LONG_TOOL_RUN" && anom.evidence.inFlight === true);

        if (isTransient) {
          const key = `${anom.sessionId}::${anom.kind}::${anom.fingerprint}`;
          if (activeTransientKeys.has(key)) continue;

          if (this.shouldAutoResolveTransientAnomaly(anom, thresholds, now)) {
            this.ctx.coreDb.db
              .prepare("UPDATE agent_anomalies SET status = 'resolved', resolved_at = ? WHERE id = ?")
              .run(now, anom.id);
            const resolved = this.getAgentAnomaly(anom.id);
            if (resolved) autoResolved.push(resolved);
          }
          continue;
        }

        if (this.shouldAutoResolveLifecycleAnomaly(anom, now)) {
          this.ctx.coreDb.db
            .prepare("UPDATE agent_anomalies SET status = 'resolved', resolved_at = ? WHERE id = ?")
            .run(now, anom.id);
          const resolved = this.getAgentAnomaly(anom.id);
          if (resolved) autoResolved.push(resolved);
        }
      }
    });

    const anomalies = this.listAgentAnomalies({
      status: "open",
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      ...(botIdFilter ? { botId: botIdFilter } : {}),
      limit: 200,
      now,
    });
    const summary = this.getAgentAnomalySummary(windowHours, {
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      ...(botIdFilter ? { botId: botIdFilter } : {}),
      now,
    });

    return {
      scannedSessions: sessions.length,
      detectedCount: candidates.length,
      created,
      updated,
      escalatedToCritical,
      autoResolved,
      anomalies,
      summary,
    };
  }

  private shouldAutoResolveLifecycleAnomaly(anom: AgentAnomaly, now: number): boolean {
    const sess = this.deps.getSession(anom.sessionId);
    if (!sess) return true;
    if (sess.status === "closed" || sess.archived || sess.rolledOverTo !== null) {
      return true;
    }
    const isSessionActive =
      sess.status === "running" ||
      sess.status === "checkpointing" ||
      sess.status === "awaiting_approval";
    if (!isSessionActive) {
      const ttlMs = NON_TRANSIENT_ANOMALY_TTL_MS[anom.severity] ?? 24 * 60 * 60_000;
      if (now - anom.lastSeenAt >= ttlMs) {
        return true;
      }
    }
    return false;
  }

  private shouldAutoResolveTransientAnomaly(
    anom: AgentAnomaly,
    thresholds: AgentAnomalyThresholds,
    now: number,
  ): boolean {
    const sess = this.deps.getSession(anom.sessionId);
    if (!sess) return true;

    if (anom.kind === "STALLED_RUN") {
      if (sess.status !== "running" && sess.status !== "checkpointing") {
        return true;
      }
      const lastEvRow = this.ctx.coreDb.db
        .prepare(
          `SELECT MAX(created_at) AS max_ts
           FROM session_events
           WHERE session_id = ? AND superseded = 0`,
        )
        .get(anom.sessionId) as { max_ts: number | null } | undefined;
      const lastEventAt =
        lastEvRow?.max_ts !== null && lastEvRow?.max_ts !== undefined
          ? Number(lastEvRow.max_ts)
          : sess.updatedAt;
      return now - lastEventAt < thresholds.stalledRunMs;
    }

    if (anom.kind === "L2_APPROVAL_WAIT") {
      if (anom.fingerprint.startsWith("l2_approval_wait:decision:")) {
        const decisionId = anom.fingerprint.slice("l2_approval_wait:decision:".length);
        const row = this.ctx.coreDb.db
          .prepare("SELECT status FROM decision_requests WHERE id = ?")
          .get(decisionId) as { status: string } | undefined;
        return !row || row.status !== "pending";
      }
      if (anom.fingerprint.startsWith("l2_approval_wait:approval:")) {
        if (sess.status !== "awaiting_approval") return true;
        const approvalId = anom.fingerprint.slice("l2_approval_wait:approval:".length);
        const resRows = this.ctx.coreDb.db
          .prepare(
            `SELECT payload_json FROM session_events
             WHERE session_id = ? AND kind = 'approval_res' AND superseded = 0`,
          )
          .all(anom.sessionId) as Array<{ payload_json: string }>;
        for (const r of resRows) {
          const p = safeParseObject(r.payload_json);
          if (typeof p.approvalId === "string" && p.approvalId.trim() === approvalId) {
            return true;
          }
        }
        return false;
      }
      return sess.status !== "awaiting_approval";
    }

    if (anom.kind === "LONG_TOOL_RUN") {
      if (anom.evidence.inFlight !== true) return false;
      if (sess.status !== "running" && sess.status !== "checkpointing") {
        return true;
      }

      const callId =
        typeof anom.evidence.callId === "string" && anom.evidence.callId.trim().length > 0
          ? anom.evidence.callId.trim()
          : anom.fingerprint.startsWith("long_tool_run:inflight:")
            ? anom.fingerprint.slice("long_tool_run:inflight:".length)
            : anom.fingerprint.startsWith("long_tool_run:")
              ? anom.fingerprint.slice("long_tool_run:".length)
              : "";

      if (callId) {
        const resultRows = this.ctx.coreDb.db
          .prepare(
            `SELECT seq, payload_json FROM session_events
             WHERE session_id = ? AND kind = 'tool_result' AND superseded = 0`,
          )
          .all(anom.sessionId) as Array<{ seq: number; payload_json: string }>;
        for (const r of resultRows) {
          const p = safeParseObject(r.payload_json);
          const resCallId =
            typeof p.callId === "string" && p.callId.trim().length > 0
              ? p.callId.trim()
              : `seq_${r.seq}`;
          if (resCallId === callId) {
            return true;
          }
        }
      }

      const turnIndex =
        typeof anom.evidence.turnIndex === "number" && Number.isFinite(anom.evidence.turnIndex)
          ? Math.trunc(anom.evidence.turnIndex)
          : null;
      if (turnIndex !== null) {
        const maxTurnRow = this.ctx.coreDb.db
          .prepare(
            `SELECT MAX(turn_index) AS max_turn
             FROM session_events
             WHERE session_id = ? AND superseded = 0`,
          )
          .get(anom.sessionId) as { max_turn: number | null } | undefined;
        if (
          maxTurnRow?.max_turn !== null &&
          maxTurnRow?.max_turn !== undefined &&
          Number(maxTurnRow.max_turn) > turnIndex
        ) {
          return true;
        }
        const termRows = this.ctx.coreDb.db
          .prepare(
            `SELECT kind, payload_json FROM session_events
             WHERE session_id = ? AND turn_index = ? AND superseded = 0
               AND kind IN ('assistant_final', 'error', 'turn_error', 'job_state')`,
          )
          .all(anom.sessionId, turnIndex) as Array<{ kind: string; payload_json: string }>;
        for (const tr of termRows) {
          if (
            tr.kind === "assistant_final" ||
            tr.kind === "error" ||
            tr.kind === "turn_error" ||
            (tr.kind === "job_state" && this.isTerminalJobStateEvent(tr.payload_json))
          ) {
            return true;
          }
        }
      }

      return false;
    }

    return false;
  }

  private isTerminalJobStateEvent(payloadJson: string): boolean {
    const p = safeParseObject(payloadJson);
    const state = typeof p.state === "string" ? p.state.trim().toLowerCase() : "";
    if (!state) return true;
    return (
      state !== "queued" &&
      state !== "running" &&
      state !== "waiting_approval" &&
      state !== "checkpointing" &&
      state !== "stalled"
    );
  }

  private computeBot7dBurnMedians(
    botIds: string[],
    now: number,
  ): Map<string, { median: number; sampleCount: number }> {
    const out = new Map<string, { median: number; sampleCount: number }>();
    if (botIds.length === 0) return out;
    const sevenDaysAgo = now - 7 * 24 * 60 * 60_000;
    const placeholders = botIds.map(() => "?").join(", ");
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT s.bot_id, e.payload_json
         FROM session_events e
         JOIN sessions s ON s.id = e.session_id
         WHERE s.bot_id IN (${placeholders})
           AND e.kind = 'usage'
           AND e.superseded = 0
           AND e.created_at >= ?`,
      )
      .all(...botIds, sevenDaysAgo) as Array<{ bot_id: string; payload_json: string }>;

    const samplesByBot = new Map<string, number[]>();
    for (const r of rows) {
      const p = safeParseObject(r.payload_json);
      const q = computeTokenQuadrant({
        inputTokens: typeof p.inputTokens === "number" ? p.inputTokens : 0,
        cachedTokens: typeof p.cachedTokens === "number" ? p.cachedTokens : 0,
        outputTokens: typeof p.outputTokens === "number" ? p.outputTokens : 0,
      });
      const burn = q.uncachedInput + Math.round(q.cachedInput * 0.1) + q.output;
      if (burn > 0) {
        const list = samplesByBot.get(r.bot_id) ?? [];
        list.push(burn);
        samplesByBot.set(r.bot_id, list);
      }
    }

    for (const botId of botIds) {
      const samples = samplesByBot.get(botId) ?? [];
      out.set(botId, {
        median: computeMedian(samples),
        sampleCount: samples.length,
      });
    }
    return out;
  }

  private detectToolAnomalies(
    sess: SessionRecord,
    events: SessionEventRow[],
    thresholds: AgentAnomalyThresholds,
    now: number,
    sessionWatermarks: Map<string, number>,
    out: DetectedCandidate[],
    activeTransientKeys: Set<string>,
  ): void {
    const callById = new Map<
      string,
      {
        seq: number;
        turnIndex: number;
        rawName: string;
        normalizedName: string;
        targetSig: string;
        createdAt: number;
        completed: boolean;
      }
    >();
    const callsByTurn = new Map<
      number,
      Array<{ normalizedName: string; signature: string; createdAt: number }>
    >();
    let latestTurnIndex = -1;
    const terminatedTurns = new Set<number>();

    const results: Array<{
      seq: number;
      turnIndex: number;
      callId: string;
      normalizedName: string;
      isError: boolean;
      durationMs: number;
      sampleError: string;
      createdAt: number;
    }> = [];

    for (const ev of events) {
      const evTurn = Number(ev.turn_index);
      if (evTurn > latestTurnIndex) {
        latestTurnIndex = evTurn;
      }
      if (
        ev.kind === "assistant_final" ||
        ev.kind === "error" ||
        ev.kind === "turn_error" ||
        (ev.kind === "job_state" && this.isTerminalJobStateEvent(ev.payload_json))
      ) {
        terminatedTurns.add(evTurn);
      }
      if (ev.kind === "tool_call") {
        const p = safeParseObject(ev.payload_json);
        const callId =
          typeof p.callId === "string" && p.callId.trim().length > 0
            ? p.callId.trim()
            : `seq_${ev.seq}`;
        const rawName = typeof p.name === "string" && p.name.trim() ? p.name.trim() : "tool";
        const normalizedName = normalizeObservatoryToolName(rawName);
        const targetSig = extractToolTargetSignature(rawName, p.input);
        callById.set(callId, {
          seq: Number(ev.seq),
          turnIndex: Number(ev.turn_index),
          rawName,
          normalizedName,
          targetSig,
          createdAt: Number(ev.created_at),
          completed: false,
        });
        const turnCalls = callsByTurn.get(Number(ev.turn_index)) ?? [];
        turnCalls.push({
          normalizedName,
          signature: `${normalizedName}::${targetSig}`,
          createdAt: Number(ev.created_at),
        });
        callsByTurn.set(Number(ev.turn_index), turnCalls);
      } else if (ev.kind === "tool_result") {
        const p = safeParseObject(ev.payload_json);
        const callId =
          typeof p.callId === "string" && p.callId.trim().length > 0
            ? p.callId.trim()
            : `seq_${ev.seq}`;
        const matchedCall = callById.get(callId);
        if (matchedCall) matchedCall.completed = true;
        const normalizedName = matchedCall?.normalizedName ?? "Tool";
        const isError = Boolean(p.isError);
        const rawDur =
          ev.duration_ms ?? (typeof p.durationMs === "number" ? p.durationMs : 0);
        const durationMs = Math.max(0, Math.round(Number.isFinite(rawDur) ? rawDur : 0));
        const outputText = typeof p.output === "string" ? p.output : "";
        results.push({
          seq: Number(ev.seq),
          turnIndex: Number(ev.turn_index),
          callId,
          normalizedName,
          isError,
          durationMs,
          sampleError: isError ? this.sanitizeText(outputText, 180) : "",
          createdAt: Number(ev.created_at),
        });

        // Detector 7: LONG_TOOL_RUN (completed slow tool call)
        if (durationMs >= thresholds.longToolRunMs) {
          out.push({
            kind: "LONG_TOOL_RUN",
            severity: durationMs >= thresholds.longToolRunMs * 3 ? "critical" : "warning",
            sessionId: sess.id,
            botId: sess.botId,
            rootSessionId: sess.rootSessionId,
            fingerprint: `long_tool_run:${callId}`,
            title: `Long tool execution: ${normalizedName} (${Math.round(durationMs / 1000)}s)`,
            summary: `Tool "${normalizedName}" ran for ${Math.round(durationMs / 1000)}s on turn ${ev.turn_index} (threshold ${Math.round(thresholds.longToolRunMs / 1000)}s).`,
            evidence: {
              callId,
              toolName: normalizedName,
              durationMs,
              thresholdMs: thresholds.longToolRunMs,
              isError,
              inFlight: false,
              turnIndex: Number(ev.turn_index),
            },
            latestEventAt: Number(ev.created_at),
          });
        }
      }
    }

    // Detector 7 (in-flight): LONG_TOOL_RUN for still-running uncompleted tool_call
    // Scoped strictly to the current active (non-terminated) turn so historical unmatched tool calls
    // from completed turns never raise false in-flight alarms.
    if (
      (sess.status === "running" || sess.status === "checkpointing") &&
      latestTurnIndex >= 0 &&
      !terminatedTurns.has(latestTurnIndex)
    ) {
      for (const [callId, call] of callById) {
        if (call.completed || call.turnIndex !== latestTurnIndex) continue;
        const elapsedMs = Math.max(0, Math.round(now - call.createdAt));
        if (elapsedMs >= thresholds.longToolRunMs) {
          const fp = `long_tool_run:inflight:${callId}`;
          activeTransientKeys.add(`${sess.id}::LONG_TOOL_RUN::${fp}`);
          out.push({
            kind: "LONG_TOOL_RUN",
            severity: elapsedMs >= thresholds.longToolRunMs * 3 ? "critical" : "warning",
            sessionId: sess.id,
            botId: sess.botId,
            rootSessionId: sess.rootSessionId,
            fingerprint: fp,
            title: `In-flight long tool call: ${call.normalizedName} (${Math.round(elapsedMs / 1000)}s)`,
            summary: `Tool "${call.normalizedName}" has been running for ${Math.round(elapsedMs / 1000)}s without completion.`,
            evidence: {
              callId,
              toolName: call.normalizedName,
              durationMs: elapsedMs,
              thresholdMs: thresholds.longToolRunMs,
              inFlight: true,
              turnIndex: call.turnIndex,
            },
            latestEventAt: call.createdAt,
          });
        }
      }
    }

    // Detector 1: TOOL_ERROR_LOOP
    const perToolStats = new Map<
      string,
      {
        curConsecutive: number;
        maxConsecutive: number;
        totalErrors: number;
        errorsByTurn: Map<number, number>;
        maxWindowErrors: number;
        latestErrorAt: number;
        latestTurnIndex: number;
        sampleError: string;
      }
    >();

    for (let i = 0; i < results.length; i++) {
      const r = results[i]!;
      const toolFp = `tool_error_loop:${r.normalizedName.toLowerCase()}`;
      const toolWatermark = sessionWatermarks.get(`${sess.id}::TOOL_ERROR_LOOP::${toolFp}`) ?? 0;
      if (r.createdAt <= toolWatermark) {
        continue;
      }
      let stat = perToolStats.get(r.normalizedName);
      if (!stat) {
        stat = {
          curConsecutive: 0,
          maxConsecutive: 0,
          totalErrors: 0,
          errorsByTurn: new Map(),
          maxWindowErrors: 0,
          latestErrorAt: r.createdAt,
          latestTurnIndex: r.turnIndex,
          sampleError: "",
        };
        perToolStats.set(r.normalizedName, stat);
      }
      if (r.isError) {
        stat.curConsecutive += 1;
        if (stat.curConsecutive > stat.maxConsecutive) {
          stat.maxConsecutive = stat.curConsecutive;
        }
        stat.totalErrors += 1;
        stat.errorsByTurn.set(r.turnIndex, (stat.errorsByTurn.get(r.turnIndex) ?? 0) + 1);
        stat.latestErrorAt = Math.max(stat.latestErrorAt, r.createdAt);
        stat.latestTurnIndex = r.turnIndex;
        if (r.sampleError) stat.sampleError = r.sampleError;

        // Sliding window of `toolErrorLoopWindowCalls` tool results ending at i (strictly post-watermark)
        const winStart = Math.max(0, i - thresholds.toolErrorLoopWindowCalls + 1);
        let winErrors = 0;
        for (let j = winStart; j <= i; j++) {
          const item = results[j]!;
          if (item.createdAt <= toolWatermark) continue;
          if (item.normalizedName === r.normalizedName && item.isError) {
            winErrors += 1;
          }
        }
        if (winErrors > stat.maxWindowErrors) {
          stat.maxWindowErrors = winErrors;
        }
      } else {
        stat.curConsecutive = 0;
      }
    }

    for (const [toolName, stat] of perToolStats) {
      let maxTurnErrors = 0;
      for (const cnt of stat.errorsByTurn.values()) {
        if (cnt > maxTurnErrors) maxTurnErrors = cnt;
      }
      const triggered =
        stat.maxConsecutive >= thresholds.toolErrorLoopConsecutive ||
        maxTurnErrors >= thresholds.toolErrorLoopWindowErrors ||
        stat.maxWindowErrors >= thresholds.toolErrorLoopWindowErrors;
      if (!triggered) continue;

      const isCritical =
        stat.maxConsecutive >= thresholds.toolErrorLoopConsecutive + 2 ||
        stat.totalErrors >= thresholds.toolErrorLoopWindowErrors + 2;
      out.push({
        kind: "TOOL_ERROR_LOOP",
        severity: isCritical ? "critical" : "warning",
        sessionId: sess.id,
        botId: sess.botId,
        rootSessionId: sess.rootSessionId,
        fingerprint: `tool_error_loop:${toolName.toLowerCase()}`,
        title: `Repeated tool failures: ${toolName} (${stat.totalErrors} errors)`,
        summary: `Tool "${toolName}" failed repeatedly (max ${stat.maxConsecutive} consecutive, ${maxTurnErrors} in one turn, ${stat.maxWindowErrors}/${thresholds.toolErrorLoopWindowCalls} sliding window).`,
        evidence: {
          toolName,
          maxConsecutiveErrors: stat.maxConsecutive,
          maxTurnErrors,
          maxWindowErrors: stat.maxWindowErrors,
          windowSize: thresholds.toolErrorLoopWindowCalls,
          totalErrors: stat.totalErrors,
          turnIndex: stat.latestTurnIndex,
          ...(stat.sampleError ? { sampleError: stat.sampleError } : {}),
        },
        latestEventAt: stat.latestErrorAt,
      });
    }

    // Detector 2: TOOL_THRASHING
    for (const [turnIndex, calls] of callsByTurn) {
      if (calls.length < thresholds.toolThrashingMinCalls) continue;
      const freq = new Map<string, number>();
      let alternations = 0;
      let latestAt = 0;
      for (let i = 0; i < calls.length; i++) {
        const c = calls[i]!;
        freq.set(c.signature, (freq.get(c.signature) ?? 0) + 1);
        if (c.createdAt > latestAt) latestAt = c.createdAt;
        if (i >= 2 && c.signature === calls[i - 2]!.signature && c.signature !== calls[i - 1]!.signature) {
          alternations += 1;
        }
      }
      const uniqueRatio = freq.size / calls.length;
      if (uniqueRatio >= thresholds.toolThrashingMaxUniqueTargetRatio) continue;

      let topSignature = "";
      let topSignatureCount = 0;
      for (const [sig, cnt] of freq) {
        if (cnt > topSignatureCount) {
          topSignature = this.sanitizeText(sig, 96);
          topSignatureCount = cnt;
        }
      }

      const isCritical = calls.length >= thresholds.toolThrashingMinCalls * 2 || uniqueRatio < 0.2;
      out.push({
        kind: "TOOL_THRASHING",
        severity: isCritical ? "critical" : "warning",
        sessionId: sess.id,
        botId: sess.botId,
        rootSessionId: sess.rootSessionId,
        fingerprint: `tool_thrashing:turn_${turnIndex}`,
        title: `Tool thrashing on turn ${turnIndex} (${calls.length} calls, ${Math.round(uniqueRatio * 100)}% unique)`,
        summary: `Turn ${turnIndex} executed ${calls.length} tool calls across only ${freq.size} unique tool+target signatures (${Math.round(uniqueRatio * 100)}% unique).`,
        evidence: {
          turnIndex,
          totalCalls: calls.length,
          uniqueSignatures: freq.size,
          uniqueTargetRatio: Number(uniqueRatio.toFixed(3)),
          topSignature,
          topSignatureCount,
          alternations,
        },
        latestEventAt: latestAt || sess.updatedAt,
      });
    }
  }

  private detectUsageAnomalies(
    sess: SessionRecord,
    events: SessionEventRow[],
    botBaseline: { median: number; sampleCount: number },
    thresholds: AgentAnomalyThresholds,
    sinceMs: number,
    out: DetectedCandidate[],
  ): void {
    const usageEvents = events.filter((e) => e.kind === "usage" && Number(e.created_at) >= sinceMs);
    if (usageEvents.length === 0) return;

    // Count tool calls per turn so multi-step cumulative turn usage is normalized by LLM step count
    const toolCallsByTurn = new Map<number, number>();
    for (const ev of events) {
      if (ev.kind === "tool_call") {
        const turnIdx = Number(ev.turn_index);
        toolCallsByTurn.set(turnIdx, (toolCallsByTurn.get(turnIdx) ?? 0) + 1);
      }
    }

    // Detector 3: CACHE_COLLAPSE
    let consecutiveLow = 0;
    let maxConsecutiveLow = 0;
    let minRatio = 1;
    let maxDropDelta = 0;
    let baselineRatioAtDrop = 0;
    let collapseTrigger: "consecutive_low" | "baseline_drop" | null = null;
    let collapseTurnIndex = 0;
    let collapseGrossInput = 0;
    let collapseLatestAt = 0;
    const priorBaselineRatios: number[] = [];

    // Detector 4: TOKEN_BURN_SPIKE (coalesced at session scope `token_burn_spike:${sess.id}`)
    let spikeTurnCount = 0;
    let spikeSeverity: AgentAnomalySeverity = "warning";
    let spikeLatestAt = 0;
    let worstSpike: {
      turnIndex: number;
      uncachedEquivalent: number;
      perStepUncachedEquivalent: number;
      stepCount: number;
      grossInput: number;
      cachedInput: number;
      uncachedInput: number;
      output: number;
      ratioToMedian: number | null;
      exceedsAbsolute: boolean;
      exceedsMedian: boolean;
      hasValidBaseline: boolean;
    } | null = null;

    for (const ev of usageEvents) {
      const p = safeParseObject(ev.payload_json);
      const q = computeTokenQuadrant({
        inputTokens: typeof p.inputTokens === "number" ? p.inputTokens : 0,
        cachedTokens: typeof p.cachedTokens === "number" ? p.cachedTokens : 0,
        outputTokens: typeof p.outputTokens === "number" ? p.outputTokens : 0,
      });
      const ratio = q.grossInput > 0 ? Math.min(1, q.cachedInput / q.grossInput) : 0;

      // Baseline drop check against earlier qualified turns in the same session
      if (priorBaselineRatios.length >= 1 && q.grossInput >= thresholds.cacheCollapseMinInputTokens) {
        const baselineAvg =
          priorBaselineRatios.reduce((acc, v) => acc + v, 0) / priorBaselineRatios.length;
        const dropDelta = baselineAvg - ratio;
        if (dropDelta > thresholds.cacheCollapseBaselineDropDelta && dropDelta > maxDropDelta) {
          maxDropDelta = dropDelta;
          baselineRatioAtDrop = baselineAvg;
          collapseTrigger = "baseline_drop";
          collapseTurnIndex = Number(ev.turn_index);
          collapseGrossInput = q.grossInput;
          collapseLatestAt = Math.max(collapseLatestAt, Number(ev.created_at));
          if (ratio < minRatio) minRatio = ratio;
        }
      }

      if (q.grossInput >= thresholds.cacheCollapseMinInputTokens && ratio < thresholds.cacheCollapseRatioThreshold) {
        consecutiveLow += 1;
        if (consecutiveLow > maxConsecutiveLow) maxConsecutiveLow = consecutiveLow;
        if (ratio < minRatio) minRatio = ratio;
        if (consecutiveLow >= thresholds.cacheCollapseConsecutiveTurns) {
          if (!collapseTrigger) collapseTrigger = "consecutive_low";
          collapseTurnIndex = Number(ev.turn_index);
          collapseGrossInput = q.grossInput;
          collapseLatestAt = Math.max(collapseLatestAt, Number(ev.created_at));
        }
      } else {
        consecutiveLow = 0;
      }

      if (q.grossInput >= 10_000) {
        priorBaselineRatios.push(ratio);
      }

      // Detector 4: TOKEN_BURN_SPIKE (step-normalized to prevent multi-step cached-turn floods)
      const uncachedEquivalent = q.uncachedInput + Math.round(q.cachedInput * 0.1) + q.output;
      const toolCallsInTurn = toolCallsByTurn.get(Number(ev.turn_index)) ?? 0;
      const stepCount = Math.max(1, toolCallsInTurn + 1);
      const perStepUncachedEquivalent = Math.round(uncachedEquivalent / stepCount);
      const exceedsAbsolute = perStepUncachedEquivalent >= thresholds.tokenBurnSpikeAbsoluteUncached;
      const hasValidBaseline = botBaseline.sampleCount >= 3 && botBaseline.median >= 5_000;
      const exceedsMedian =
        hasValidBaseline &&
        perStepUncachedEquivalent >= botBaseline.median * thresholds.tokenBurnSpikeMultiplier;

      if (exceedsAbsolute || exceedsMedian) {
        spikeTurnCount += 1;
        spikeLatestAt = Math.max(spikeLatestAt, Number(ev.created_at));
        const ratioToMedian =
          hasValidBaseline && botBaseline.median > 0
            ? Number((perStepUncachedEquivalent / botBaseline.median).toFixed(2))
            : null;
        const isCritical =
          perStepUncachedEquivalent >= thresholds.tokenBurnSpikeAbsoluteUncached * 2 ||
          (ratioToMedian !== null && ratioToMedian >= 4);
        if (isCritical) spikeSeverity = "critical";
        if (
          !worstSpike ||
          perStepUncachedEquivalent >= worstSpike.perStepUncachedEquivalent
        ) {
          worstSpike = {
            turnIndex: Number(ev.turn_index),
            uncachedEquivalent,
            perStepUncachedEquivalent,
            stepCount,
            grossInput: q.grossInput,
            cachedInput: q.cachedInput,
            uncachedInput: q.uncachedInput,
            output: q.output,
            ratioToMedian,
            exceedsAbsolute,
            exceedsMedian,
            hasValidBaseline,
          };
        }
      }
    }

    if (worstSpike) {
      out.push({
        kind: "TOKEN_BURN_SPIKE",
        severity: spikeSeverity,
        sessionId: sess.id,
        botId: sess.botId,
        rootSessionId: sess.rootSessionId,
        fingerprint: `token_burn_spike:${sess.id}`,
        title:
          spikeTurnCount > 1
            ? `Token burn spike across ${spikeTurnCount} turns (peak ${worstSpike.perStepUncachedEquivalent.toLocaleString("en-US")} eq tokens/step)`
            : `Token burn spike on turn ${worstSpike.turnIndex} (${worstSpike.perStepUncachedEquivalent.toLocaleString("en-US")} eq tokens)`,
        summary: worstSpike.ratioToMedian
          ? `Turn ${worstSpike.turnIndex} burned ${worstSpike.perStepUncachedEquivalent.toLocaleString("en-US")} per-step uncached-equivalent tokens (${worstSpike.ratioToMedian}x bot 7d median ${botBaseline.median.toLocaleString("en-US")}).`
          : `Turn ${worstSpike.turnIndex} burned ${worstSpike.perStepUncachedEquivalent.toLocaleString("en-US")} per-step uncached-equivalent tokens (threshold ${thresholds.tokenBurnSpikeAbsoluteUncached.toLocaleString("en-US")}).`,
        evidence: {
          turnIndex: worstSpike.turnIndex,
          spikeTurnCount,
          uncachedEquivalentTokens: worstSpike.uncachedEquivalent,
          perStepUncachedEquivalentTokens: worstSpike.perStepUncachedEquivalent,
          stepCount: worstSpike.stepCount,
          grossInput: worstSpike.grossInput,
          cachedInput: worstSpike.cachedInput,
          uncachedInput: worstSpike.uncachedInput,
          output: worstSpike.output,
          bot7dMedian: worstSpike.hasValidBaseline ? botBaseline.median : null,
          bot7dSampleCount: botBaseline.sampleCount,
          ratioToMedian: worstSpike.ratioToMedian,
          exceedsAbsolute: worstSpike.exceedsAbsolute,
          exceedsMedian: worstSpike.exceedsMedian,
        },
        latestEventAt: spikeLatestAt,
      });
    }

    if (collapseTrigger) {
      const isCritical = minRatio < 0.1 || maxDropDelta > 0.6;
      out.push({
        kind: "CACHE_COLLAPSE",
        severity: isCritical ? "critical" : "warning",
        sessionId: sess.id,
        botId: sess.botId,
        rootSessionId: sess.rootSessionId,
        fingerprint: `cache_collapse:${sess.id}`,
        title: `Prompt cache hit ratio collapsed (${Math.round(minRatio * 100)}%)`,
        summary:
          collapseTrigger === "baseline_drop"
            ? `Cache hit ratio dropped by ${Math.round(maxDropDelta * 100)}pp from ${Math.round(baselineRatioAtDrop * 100)}% baseline to ${Math.round(minRatio * 100)}% on turn ${collapseTurnIndex}.`
            : `Cache hit ratio stayed below ${Math.round(thresholds.cacheCollapseRatioThreshold * 100)}% across ${maxConsecutiveLow} consecutive large-input turns (min ${Math.round(minRatio * 100)}%).`,
        evidence: {
          trigger: collapseTrigger,
          consecutiveLowTurns: maxConsecutiveLow,
          minCacheHitRatio: Number(minRatio.toFixed(4)),
          ...(collapseTrigger === "baseline_drop"
            ? {
                baselineCacheHitRatio: Number(baselineRatioAtDrop.toFixed(4)),
                dropDelta: Number(maxDropDelta.toFixed(4)),
              }
            : {}),
          grossInputTokens: collapseGrossInput,
          turnIndex: collapseTurnIndex,
        },
        latestEventAt: collapseLatestAt || sess.updatedAt,
      });
    }
  }

  private isFailoverOrRetryEvent(kind: string, payload: Record<string, unknown>): boolean {
    if (kind === "provider_failover" || kind === "turn_error") return true;
    if (kind !== "error") return false;
    if (payload.retryable === true) return true;
    const combined = `${String(payload.code ?? "")} ${String(payload.message ?? "")}`;
    return RETRY_FAILOVER_TEXT_RE.test(combined);
  }

  private detectSessionFailoverStorm(
    sess: SessionRecord,
    events: SessionEventRow[],
    thresholds: AgentAnomalyThresholds,
    sessionWatermarks: Map<string, number>,
    out: DetectedCandidate[],
  ): boolean {
    const fp = `failover_storm:session:${sess.id}`;
    const watermark = sessionWatermarks.get(`${sess.id}::FAILOVER_STORM::${fp}`) ?? 0;
    const qualifying: Array<{ createdAt: number; kind: string }> = [];
    for (const ev of events) {
      if (Number(ev.created_at) <= watermark) continue;
      if (
        ev.kind !== "provider_failover" &&
        ev.kind !== "turn_error" &&
        ev.kind !== "error"
      ) {
        continue;
      }
      const p = safeParseObject(ev.payload_json);
      if (this.isFailoverOrRetryEvent(ev.kind, p)) {
        qualifying.push({ createdAt: Number(ev.created_at), kind: ev.kind });
      }
    }
    if (qualifying.length < thresholds.failoverStormMinEvents) return false;
    qualifying.sort((a, b) => a.createdAt - b.createdAt);
    const win = maxSlidingWindowCount(
      qualifying.map((q) => q.createdAt),
      thresholds.failoverStormWindowMs,
    );
    if (win.count < thresholds.failoverStormMinEvents) return false;

    const kinds = [...new Set(qualifying.map((q) => q.kind))];
    out.push({
      kind: "FAILOVER_STORM",
      severity: win.count >= thresholds.failoverStormMinEvents + 2 ? "critical" : "warning",
      sessionId: sess.id,
      botId: sess.botId,
      rootSessionId: sess.rootSessionId,
      fingerprint: fp,
      title: `Provider failover/retry storm (${win.count} events in ${Math.round(thresholds.failoverStormWindowMs / 60_000)}m)`,
      summary: `Session ${sess.id} hit ${win.count} failover/retry events within ${Math.round(thresholds.failoverStormWindowMs / 60_000)} minutes.`,
      evidence: {
        scope: "session",
        eventCount: win.count,
        windowMinutes: Math.round(thresholds.failoverStormWindowMs / 60_000),
        eventKinds: kinds,
        windowStartAt: win.startTs,
        windowEndAt: win.endTs,
      },
      latestEventAt: win.endTs,
    });
    return true;
  }

  private detectBotFailoverStorms(
    botIds: string[],
    sinceMs: number,
    now: number,
    thresholds: AgentAnomalyThresholds,
    alreadyFlaggedSessionIds: Set<string>,
    crossSessionWatermarks: Map<string, number>,
    out: DetectedCandidate[],
  ): void {
    if (botIds.length === 0) return;
    const placeholders = botIds.map(() => "?").join(", ");
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT e.session_id, s.bot_id, s.root_session_id, e.kind, e.payload_json, e.created_at
         FROM session_events e
         JOIN sessions s ON s.id = e.session_id
         WHERE s.bot_id IN (${placeholders})
           AND e.kind IN ('provider_failover', 'turn_error', 'error')
           AND e.superseded = 0
           AND e.created_at >= ?
           AND e.created_at <= ?
         ORDER BY e.created_at ASC`,
      )
      .all(...botIds, Math.min(sinceMs, now - thresholds.failoverStormWindowMs), now) as Array<{
      session_id: string;
      bot_id: string;
      root_session_id: string;
      kind: string;
      payload_json: string;
      created_at: number;
    }>;

    const byBot = new Map<
      string,
      Array<{ sessionId: string; rootSessionId: string; kind: string; createdAt: number }>
    >();
    for (const r of rows) {
      const p = safeParseObject(r.payload_json);
      if (!this.isFailoverOrRetryEvent(r.kind, p)) continue;
      const list = byBot.get(r.bot_id) ?? [];
      list.push({
        sessionId: r.session_id,
        rootSessionId: r.root_session_id,
        kind: r.kind,
        createdAt: Number(r.created_at),
      });
      byBot.set(r.bot_id, list);
    }

    for (const [botId, rawItems] of byBot) {
      const botFp = `failover_storm:bot:${botId}`;
      const botWatermark = crossSessionWatermarks.get(`FAILOVER_STORM::${botFp}`) ?? 0;
      const items = botWatermark > 0 ? rawItems.filter((x) => x.createdAt > botWatermark) : rawItems;
      if (items.length < thresholds.failoverStormMinEvents) continue;
      const win = maxSlidingWindowCount(
        items.map((x) => x.createdAt),
        thresholds.failoverStormWindowMs,
      );
      if (win.count < thresholds.failoverStormMinEvents) continue;

      const inWindow = items.filter(
        (x) => x.createdAt >= win.startTs && x.createdAt <= win.endTs,
      );
      const affectedSessionIds = [...new Set(inWindow.map((x) => x.sessionId))];
      // Only emit bot-level storm if spread across >= 2 sessions (single-session storms already emitted above)
      if (affectedSessionIds.length < 2) continue;
      if (affectedSessionIds.every((sid) => alreadyFlaggedSessionIds.has(sid))) continue;

      const latest = inWindow[inWindow.length - 1]!;
      out.push({
        kind: "FAILOVER_STORM",
        severity: win.count >= thresholds.failoverStormMinEvents + 2 ? "critical" : "warning",
        sessionId: latest.sessionId,
        botId,
        rootSessionId: latest.rootSessionId,
        fingerprint: `failover_storm:bot:${botId}`,
        title: `Bot failover storm across ${affectedSessionIds.length} sessions (${win.count} events)`,
        summary: `Bot ${botId} experienced ${win.count} failover/retry events across ${affectedSessionIds.length} sessions within ${Math.round(thresholds.failoverStormWindowMs / 60_000)} minutes.`,
        evidence: {
          scope: "bot",
          eventCount: win.count,
          windowMinutes: Math.round(thresholds.failoverStormWindowMs / 60_000),
          affectedSessionIds,
          eventKinds: [...new Set(inWindow.map((x) => x.kind))],
        },
        latestEventAt: win.endTs,
      });
    }
  }

  private detectHighRollovers(
    sessions: SessionRecord[],
    thresholds: AgentAnomalyThresholds,
    out: DetectedCandidate[],
  ): void {
    const laneIds = [...new Set(sessions.map((s) => s.logicalLaneId || s.id))];
    if (laneIds.length === 0) return;

    const placeholders = laneIds.map(() => "?").join(", ");
    const laneRows = this.ctx.coreDb.db
      .prepare(
        `SELECT * FROM sessions
         WHERE logical_lane_id IN (${placeholders}) OR id IN (${placeholders})
         ORDER BY created_at ASC, id ASC`,
      )
      .all(...laneIds, ...laneIds) as Array<Record<string, unknown>>;

    const byLane = new Map<string, SessionRecord[]>();
    for (const r of laneRows) {
      const s = this.ctx.mapSessionRow(r);
      const key = s.logicalLaneId || s.id;
      const list = byLane.get(key) ?? [];
      list.push(s);
      byLane.set(key, list);
    }

    const allLaneSessionIds = [...new Set(laneRows.map((r) => String(r.id)))];
    const rolloverEvTsByLane = new Map<string, number[]>();
    if (allLaneSessionIds.length > 0) {
      const sp = allLaneSessionIds.map(() => "?").join(", ");
      const sessionToLane = new Map<string, string>();
      for (const [laneId, list] of byLane) {
        for (const s of list) sessionToLane.set(s.id, laneId);
      }
      const evRows = this.ctx.coreDb.db
        .prepare(
          `SELECT session_id, created_at FROM session_events
           WHERE session_id IN (${sp}) AND kind = 'session_rolled_over' AND superseded = 0
           ORDER BY created_at ASC`,
        )
        .all(...allLaneSessionIds) as Array<{ session_id: string; created_at: number }>;
      for (const er of evRows) {
        const lid = sessionToLane.get(er.session_id);
        if (!lid) continue;
        const tsList = rolloverEvTsByLane.get(lid) ?? [];
        tsList.push(Number(er.created_at));
        rolloverEvTsByLane.set(lid, tsList);
      }
    }

    for (const [laneId, laneSessions] of byLane) {
      const rolloverSessTs = laneSessions
        .filter((s) => s.edgeKind === "rollover")
        .map((s) => s.createdAt)
        .sort((a, b) => a - b);
      const rolloverEvTs = (rolloverEvTsByLane.get(laneId) ?? []).sort((a, b) => a - b);

      const sessWin = maxSlidingWindowCount(rolloverSessTs, thresholds.highRolloverWindowMs);
      const evWin = maxSlidingWindowCount(rolloverEvTs, thresholds.highRolloverWindowMs);
      const best = sessWin.count >= evWin.count ? sessWin : evWin;

      if (best.count < thresholds.highRolloverMinCount) continue;

      const latest = laneSessions[laneSessions.length - 1]!;
      out.push({
        kind: "HIGH_ROLLOVER",
        severity: best.count >= thresholds.highRolloverMinCount + 2 ? "critical" : "warning",
        sessionId: latest.id,
        botId: latest.botId,
        rootSessionId: latest.rootSessionId,
        fingerprint: `high_rollover:${laneId}`,
        title: `High rollover frequency (${best.count} rollovers in 24h)`,
        summary: `Logical lane ${laneId} rolled over ${best.count} times within ${Math.round(thresholds.highRolloverWindowMs / 3_600_000)} hours.`,
        evidence: {
          logicalLaneId: laneId,
          rolloverCount: best.count,
          windowHours: Math.round(thresholds.highRolloverWindowMs / 3_600_000),
          sessionCount: laneSessions.length,
          sessionIds: laneSessions.map((s) => s.id),
        },
        latestEventAt: best.endTs || latest.updatedAt,
      });
    }
  }

  private detectApprovalAndDecisionWaits(
    sess: SessionRecord,
    events: SessionEventRow[],
    pendingDecisions: Array<{ id: string; title: string; createdAt: number }>,
    thresholds: AgentAnomalyThresholds,
    now: number,
    out: DetectedCandidate[],
    activeTransientKeys: Set<string>,
  ): void {
    // 1. Unresolved approval_req while session is awaiting_approval
    if (sess.status === "awaiting_approval") {
      const reqs = new Map<string, { createdAt: number; toolName?: string }>();
      for (const ev of events) {
        if (ev.kind === "approval_req") {
          const p = safeParseObject(ev.payload_json);
          const approvalId =
            typeof p.approvalId === "string" && p.approvalId.trim().length > 0
              ? p.approvalId.trim()
              : `seq_${ev.seq}`;
          const createdAt =
            typeof p.createdAt === "number" && Number.isFinite(p.createdAt)
              ? p.createdAt
              : Number(ev.created_at);
          reqs.set(approvalId, {
            createdAt,
            toolName: typeof p.toolName === "string" ? p.toolName : undefined,
          });
        } else if (ev.kind === "approval_res") {
          const p = safeParseObject(ev.payload_json);
          const approvalId =
            typeof p.approvalId === "string" && p.approvalId.trim().length > 0
              ? p.approvalId.trim()
              : "";
          if (approvalId) reqs.delete(approvalId);
        }
      }

      for (const [approvalId, req] of reqs) {
        const waitMs = Math.max(0, Math.round(now - req.createdAt));
        if (waitMs < thresholds.l2ApprovalWaitMs) continue;
        const fp = `l2_approval_wait:approval:${approvalId}`;
        activeTransientKeys.add(`${sess.id}::L2_APPROVAL_WAIT::${fp}`);
        out.push({
          kind: "L2_APPROVAL_WAIT",
          severity: waitMs >= thresholds.l2ApprovalWaitMs * 3 ? "critical" : "warning",
          sessionId: sess.id,
          botId: sess.botId,
          rootSessionId: sess.rootSessionId,
          fingerprint: fp,
          title: `Pending L2 approval wait (${Math.round(waitMs / 60_000)}m)`,
          summary: `Approval ${approvalId}${req.toolName ? ` (${req.toolName})` : ""} has been waiting for ${Math.round(waitMs / 1000)}s.`,
          evidence: {
            source: "approval",
            approvalId,
            ...(req.toolName ? { toolName: req.toolName } : {}),
            waitMs,
            thresholdMs: thresholds.l2ApprovalWaitMs,
            requestedAt: req.createdAt,
          },
          latestEventAt: req.createdAt,
        });
      }
    }

    // 2. Pending structured decision requests (`nous_ask_decision`)
    for (const dec of pendingDecisions) {
      const waitMs = Math.max(0, Math.round(now - dec.createdAt));
      if (waitMs < thresholds.l2ApprovalWaitMs) continue;
      const fp = `l2_approval_wait:decision:${dec.id}`;
      activeTransientKeys.add(`${sess.id}::L2_APPROVAL_WAIT::${fp}`);
      out.push({
        kind: "L2_APPROVAL_WAIT",
        severity: waitMs >= thresholds.l2ApprovalWaitMs * 3 ? "critical" : "warning",
        sessionId: sess.id,
        botId: sess.botId,
        rootSessionId: sess.rootSessionId,
        fingerprint: fp,
        title: `Pending decision wait (${Math.round(waitMs / 60_000)}m)`,
        summary: `Decision "${this.sanitizeText(dec.title, 80)}" (${dec.id}) has been waiting for ${Math.round(waitMs / 1000)}s.`,
        evidence: {
          source: "decision",
          decisionId: dec.id,
          decisionTitle: this.sanitizeText(dec.title, 120),
          waitMs,
          thresholdMs: thresholds.l2ApprovalWaitMs,
          requestedAt: dec.createdAt,
        },
        latestEventAt: dec.createdAt,
      });
    }
  }
}
