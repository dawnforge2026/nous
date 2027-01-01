import { randomUUID } from "node:crypto";
import {
  ClientDeviceScopeSchema,
  HookEventNameSchema,
  HookKindSchema,
  HookRunOutcomeSchema,
  type ClientDeviceScope,
  type HookEventName,
  type HookKind,
  type HookRunOutcome,
  type HubHookRunRecord,
  type HubHookSummaryStats,
  type RelayPeerRecord,
  type RelayPeerStatus,
} from "@nous/protocol";
import type { OrchestratorContext } from "./context.js";
import {
  GuardrailError,
  type HookRunListFilter,
  type HookRunListResult,
  type PairRelayPeerParams,
  type RecordHookRunParams,
  type RelayPeerListFilter,
  type UpdateRelayPeerParams,
} from "./types.js";

export const DEFAULT_HOOK_RUN_RETENTION_MAX_ROWS = 5_000;
const MAX_HOOK_REASON_CHARS = 1_000;

interface HookRunRow {
  id: string;
  hook_id: string;
  hook_kind: HookKind;
  event_name: HookEventName;
  session_id: string | null;
  bot_id: string | null;
  tool_name: string | null;
  outcome: HookRunOutcome;
  reason: string | null;
  duration_ms: number;
  created_at: number;
}

interface RelayPeerRow {
  peer_id: string;
  label: string;
  public_key_pem: string;
  fingerprint: string;
  scopes_json?: string | null;
  status: RelayPeerStatus;
  paired_at: number;
  last_seen_at: number | null;
  revoked_at: number | null;
}

function parseRelayPeerScopesJson(raw: string | null | undefined): ClientDeviceScope[] {
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const valid: ClientDeviceScope[] = [];
        for (const item of parsed) {
          const res = ClientDeviceScopeSchema.safeParse(item);
          if (res.success && !valid.includes(res.data)) {
            valid.push(res.data);
          }
        }
        if (valid.length > 0) return valid;
      }
    } catch {
      // Fallback safely to default scope
    }
  }
  return ["full"];
}

function normalizeRelayPeerScopes(scopes?: ClientDeviceScope[]): ClientDeviceScope[] {
  if (scopes === undefined) {
    return ["full"];
  }
  const normalized = [...new Set(scopes.map((s) => ClientDeviceScopeSchema.parse(s)))];
  if (normalized.length === 0) {
    throw new GuardrailError("INVALID_RELAY_PEER", "Relay peer scopes cannot be empty");
  }
  return normalized;
}

function mapHookRunRow(row: HookRunRow): HubHookRunRecord {
  return {
    id: row.id,
    hookId: row.hook_id,
    hookKind: row.hook_kind,
    eventName: row.event_name,
    sessionId: row.session_id,
    botId: row.bot_id,
    toolName: row.tool_name,
    outcome: row.outcome,
    reason: row.reason,
    durationMs: row.duration_ms,
    createdAt: row.created_at,
  };
}

function mapRelayPeerRow(row: RelayPeerRow): RelayPeerRecord {
  return {
    peerId: row.peer_id,
    label: row.label,
    publicKeyPem: row.public_key_pem,
    fingerprint: row.fingerprint,
    scopes: parseRelayPeerScopesJson(row.scopes_json),
    status: row.status,
    pairedAt: row.paired_at,
    lastSeenAt: row.last_seen_at,
    revokedAt: row.revoked_at,
  };
}

function emptyHookStats(): HubHookSummaryStats {
  return {
    totalRuns: 0,
    allowCount: 0,
    denyCount: 0,
    escalateL2Count: 0,
    observedCount: 0,
    timeoutCount: 0,
    errorCount: 0,
    lastRunAt: null,
  };
}

/**
 * Persistence service for SQLite v18 tables:
 * - `hub_hook_runs`: bounded-retention audit ledger for Hub Lifecycle Hooks
 * - `relay_peers`: paired remote E2EE peer identities with immediate revocation support
 */
export class HooksAndRelayService {
  private readonly maxHookRunRows: number;
  private insertsSincePrune = 0;

  constructor(
    private readonly ctx: OrchestratorContext,
    opts?: { maxHookRunRows?: number },
  ) {
    this.maxHookRunRows = Math.max(10, opts?.maxHookRunRows ?? DEFAULT_HOOK_RUN_RETENTION_MAX_ROWS);
  }

  public recordHookRun(params: RecordHookRunParams): HubHookRunRecord {
    const id = params.id?.trim() || `hrun_${randomUUID().replaceAll("-", "").slice(0, 14)}`;
    const hookId = params.hookId.trim();
    if (!hookId) {
      throw new GuardrailError("INVALID_HOOK_RUN", "hookId is required");
    }
    const hookKind = HookKindSchema.parse(params.hookKind);
    const eventName = HookEventNameSchema.parse(params.eventName);
    const outcome = HookRunOutcomeSchema.parse(params.outcome);
    const sessionId = params.sessionId?.trim() || null;
    const botId = params.botId?.trim() || null;
    const toolName = params.toolName?.trim() || null;
    const rawReason = params.reason?.trim() || null;
    const redactedReason = rawReason
      ? this.ctx.options.redactSecrets
        ? this.ctx.options.redactSecrets(rawReason)
        : rawReason
      : null;
    const reason = redactedReason ? redactedReason.slice(0, MAX_HOOK_REASON_CHARS) : null;
    const durationMs = Math.max(0, Math.trunc(params.durationMs ?? 0));
    const createdAt = params.createdAt ?? Date.now();

    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO hub_hook_runs (
           id, hook_id, hook_kind, event_name, session_id, bot_id, tool_name,
           outcome, reason, duration_ms, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        hookId,
        hookKind,
        eventName,
        sessionId,
        botId,
        toolName,
        outcome,
        reason,
        durationMs,
        createdAt,
      );

    this.insertsSincePrune += 1;
    if (this.insertsSincePrune >= 50 || this.maxHookRunRows <= 100) {
      this.insertsSincePrune = 0;
      this.pruneExcessHookRuns();
    }

    return {
      id,
      hookId,
      hookKind,
      eventName,
      sessionId,
      botId,
      toolName,
      outcome,
      reason,
      durationMs,
      createdAt,
    };
  }

  public pruneExcessHookRuns(maxRows = this.maxHookRunRows): number {
    const cap = Math.max(1, Math.trunc(maxRows));
    const res = this.ctx.coreDb.db
      .prepare(
        `DELETE FROM hub_hook_runs
         WHERE id IN (
           SELECT id FROM hub_hook_runs
           ORDER BY created_at DESC, rowid DESC
           LIMIT -1 OFFSET ?
         )`,
      )
      .run(cap);
    return Number(res.changes ?? 0);
  }

  public listHookRuns(filter: HookRunListFilter = {}): HookRunListResult {
    const clauses: string[] = [];
    const args: Array<string | number> = [];

    if (filter.eventName) {
      clauses.push("event_name = ?");
      args.push(HookEventNameSchema.parse(filter.eventName));
    }
    if (filter.hookId) {
      clauses.push("hook_id = ?");
      args.push(filter.hookId.trim());
    }
    if (filter.hookKind) {
      clauses.push("hook_kind = ?");
      args.push(HookKindSchema.parse(filter.hookKind));
    }
    if (filter.sessionId) {
      clauses.push("session_id = ?");
      args.push(filter.sessionId.trim());
    }
    if (filter.botId) {
      clauses.push("bot_id = ?");
      args.push(filter.botId.trim());
    }
    if (filter.toolName) {
      clauses.push("tool_name = ?");
      args.push(filter.toolName.trim());
    }
    if (filter.outcome) {
      clauses.push("outcome = ?");
      args.push(HookRunOutcomeSchema.parse(filter.outcome));
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.min(500, Math.max(1, Math.trunc(filter.limit ?? 50)));
    const offset = Math.max(0, Math.trunc(filter.offset ?? 0));

    const totalRow = this.ctx.coreDb.db
      .prepare(`SELECT COUNT(*) AS cnt FROM hub_hook_runs ${whereSql}`)
      .get(...args) as { cnt: number };

    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT id, hook_id, hook_kind, event_name, session_id, bot_id, tool_name,
                outcome, reason, duration_ms, created_at
         FROM hub_hook_runs
         ${whereSql}
         ORDER BY created_at DESC, rowid DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...args, limit, offset) as unknown as HookRunRow[];

    return {
      runs: rows.map(mapHookRunRow),
      total: Number(totalRow?.cnt ?? 0),
    };
  }

  public getHookRunStats(hookId?: string): HubHookSummaryStats {
    const whereSql = hookId ? "WHERE hook_id = ?" : "";
    const args = hookId ? [hookId.trim()] : [];
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT outcome, COUNT(*) AS cnt, MAX(created_at) AS last_at
         FROM hub_hook_runs
         ${whereSql}
         GROUP BY outcome`,
      )
      .all(...args) as Array<{ outcome: HookRunOutcome; cnt: number; last_at: number | null }>;

    const stats = emptyHookStats();
    for (const r of rows) {
      const n = Number(r.cnt ?? 0);
      stats.totalRuns += n;
      if (r.last_at && (stats.lastRunAt === null || r.last_at > stats.lastRunAt)) {
        stats.lastRunAt = r.last_at;
      }
      if (r.outcome === "allow") stats.allowCount += n;
      else if (r.outcome === "deny") stats.denyCount += n;
      else if (r.outcome === "escalate_l2") stats.escalateL2Count += n;
      else if (r.outcome === "observed") stats.observedCount += n;
      else if (r.outcome === "timeout") stats.timeoutCount += n;
      else if (r.outcome === "error") stats.errorCount += n;
    }
    return stats;
  }

  public getHookRunStatsByHook(): Record<string, HubHookSummaryStats> {
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT hook_id, outcome, COUNT(*) AS cnt, MAX(created_at) AS last_at
         FROM hub_hook_runs
         GROUP BY hook_id, outcome`,
      )
      .all() as Array<{
      hook_id: string;
      outcome: HookRunOutcome;
      cnt: number;
      last_at: number | null;
    }>;

    const out: Record<string, HubHookSummaryStats> = {};
    for (const r of rows) {
      const stats = out[r.hook_id] ?? emptyHookStats();
      out[r.hook_id] = stats;
      const n = Number(r.cnt ?? 0);
      stats.totalRuns += n;
      if (r.last_at && (stats.lastRunAt === null || r.last_at > stats.lastRunAt)) {
        stats.lastRunAt = r.last_at;
      }
      if (r.outcome === "allow") stats.allowCount += n;
      else if (r.outcome === "deny") stats.denyCount += n;
      else if (r.outcome === "escalate_l2") stats.escalateL2Count += n;
      else if (r.outcome === "observed") stats.observedCount += n;
      else if (r.outcome === "timeout") stats.timeoutCount += n;
      else if (r.outcome === "error") stats.errorCount += n;
    }
    return out;
  }

  public pairRelayPeer(params: PairRelayPeerParams): RelayPeerRecord {
    const label = params.label.trim();
    const publicKeyPem = params.publicKeyPem.trim();
    const fingerprint = params.fingerprint.trim().toLowerCase();
    if (!label) {
      throw new GuardrailError("INVALID_RELAY_PEER", "Peer label is required");
    }
    if (!/^[a-f0-9]{64}$/.test(fingerprint)) {
      throw new GuardrailError("INVALID_RELAY_PEER", "Peer fingerprint must be 64-char hex SHA-256");
    }

    const peerId = params.peerId?.trim() || `peer_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const pairedAt = params.pairedAt ?? Date.now();
    const scopes = normalizeRelayPeerScopes(params.scopes);
    const scopesJson = JSON.stringify(scopes);

    const existingById = this.getRelayPeer(peerId);
    if (existingById) {
      throw new GuardrailError("RELAY_PEER_EXISTS", `Relay peer "${peerId}" already exists`);
    }
    const existingByFp = this.getRelayPeerByFingerprint(fingerprint);
    if (existingByFp) {
      throw new GuardrailError(
        "RELAY_PEER_DUPLICATE_FINGERPRINT",
        `A relay peer with fingerprint "${fingerprint}" is already registered (${existingByFp.peerId})`,
      );
    }

    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO relay_peers (
           peer_id, label, public_key_pem, fingerprint, scopes_json, status, paired_at, last_seen_at, revoked_at
         ) VALUES (?, ?, ?, ?, ?, 'active', ?, NULL, NULL)`,
      )
      .run(peerId, label, publicKeyPem, fingerprint, scopesJson, pairedAt);

    return {
      peerId,
      label,
      publicKeyPem,
      fingerprint,
      scopes,
      status: "active",
      pairedAt,
      lastSeenAt: null,
      revokedAt: null,
    };
  }

  public getRelayPeer(peerId: string): RelayPeerRecord | null {
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT peer_id, label, public_key_pem, fingerprint, scopes_json, status, paired_at, last_seen_at, revoked_at
         FROM relay_peers WHERE peer_id = ?`,
      )
      .get(peerId) as RelayPeerRow | undefined;
    return row ? mapRelayPeerRow(row) : null;
  }

  public getRelayPeerByFingerprint(fingerprint: string): RelayPeerRecord | null {
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT peer_id, label, public_key_pem, fingerprint, scopes_json, status, paired_at, last_seen_at, revoked_at
         FROM relay_peers WHERE fingerprint = ?`,
      )
      .get(fingerprint.trim().toLowerCase()) as RelayPeerRow | undefined;
    return row ? mapRelayPeerRow(row) : null;
  }

  public listRelayPeers(filter: RelayPeerListFilter = {}): RelayPeerRecord[] {
    const status = filter.status ?? "all";
    const rows =
      status === "all"
        ? (this.ctx.coreDb.db
            .prepare(
              `SELECT peer_id, label, public_key_pem, fingerprint, scopes_json, status, paired_at, last_seen_at, revoked_at
               FROM relay_peers
               ORDER BY paired_at DESC, peer_id ASC`,
            )
            .all() as unknown as RelayPeerRow[])
        : (this.ctx.coreDb.db
            .prepare(
              `SELECT peer_id, label, public_key_pem, fingerprint, scopes_json, status, paired_at, last_seen_at, revoked_at
               FROM relay_peers
               WHERE status = ?
               ORDER BY paired_at DESC, peer_id ASC`,
            )
            .all(status) as unknown as RelayPeerRow[]);
    return rows.map(mapRelayPeerRow);
  }

  public updateRelayPeer(peerId: string, patch: UpdateRelayPeerParams): RelayPeerRecord | null {
    return this.ctx.coreDb.transaction(() => {
      const existing = this.getRelayPeer(peerId);
      if (!existing) return null;
      if (existing.status !== "active") {
        throw new GuardrailError(
          "RELAY_PEER_REVOKED",
          `Cannot update revoked relay peer: ${peerId}`,
        );
      }
      const nextLabel = patch.label !== undefined ? patch.label.trim() : existing.label;
      if (!nextLabel) {
        throw new GuardrailError("INVALID_RELAY_PEER", "Peer label cannot be empty");
      }
      const nextScopes =
        patch.scopes !== undefined ? normalizeRelayPeerScopes(patch.scopes) : existing.scopes;

      this.ctx.coreDb.db
        .prepare("UPDATE relay_peers SET label = ?, scopes_json = ? WHERE peer_id = ?")
        .run(nextLabel, JSON.stringify(nextScopes), peerId);
      return {
        ...existing,
        label: nextLabel,
        scopes: nextScopes,
      };
    });
  }

  public touchRelayPeerLastSeen(peerId: string, now = Date.now()): boolean {
    const res = this.ctx.coreDb.db
      .prepare("UPDATE relay_peers SET last_seen_at = ? WHERE peer_id = ? AND status = 'active'")
      .run(now, peerId);
    return Number(res.changes ?? 0) > 0;
  }

  public revokeRelayPeer(peerId: string, now = Date.now()): RelayPeerRecord | null {
    const existing = this.getRelayPeer(peerId);
    if (!existing) return null;
    if (existing.status === "revoked") return existing;

    this.ctx.coreDb.db
      .prepare("UPDATE relay_peers SET status = 'revoked', revoked_at = ? WHERE peer_id = ?")
      .run(now, peerId);
    return {
      ...existing,
      status: "revoked",
      revokedAt: now,
    };
  }

  /**
   * Idempotently upserts/activates a `relay_peers` entry by fingerprint (used by 1-step QR device pairing).
   */
  public upsertActiveRelayPeer(params: PairRelayPeerParams): RelayPeerRecord {
    const label = params.label.trim();
    const publicKeyPem = params.publicKeyPem.trim();
    const fingerprint = params.fingerprint.trim().toLowerCase();
    if (!label) {
      throw new GuardrailError("INVALID_RELAY_PEER", "Peer label is required");
    }
    if (!/^[a-f0-9]{64}$/.test(fingerprint)) {
      throw new GuardrailError("INVALID_RELAY_PEER", "Peer fingerprint must be 64-char hex SHA-256");
    }
    const pairedAt = params.pairedAt ?? Date.now();
    const existingByFp = this.getRelayPeerByFingerprint(fingerprint);
    if (existingByFp) {
      const nextScopes =
        params.scopes !== undefined ? normalizeRelayPeerScopes(params.scopes) : existingByFp.scopes;
      this.ctx.coreDb.db
        .prepare(
          `UPDATE relay_peers
           SET label = ?, public_key_pem = ?, scopes_json = ?, status = 'active', paired_at = ?, revoked_at = NULL
           WHERE peer_id = ?`,
        )
        .run(label, publicKeyPem, JSON.stringify(nextScopes), pairedAt, existingByFp.peerId);
      return {
        ...existingByFp,
        label,
        publicKeyPem,
        scopes: nextScopes,
        status: "active",
        pairedAt,
        revokedAt: null,
      };
    }
    return this.pairRelayPeer(params);
  }

  // ---------- Durable Hub Hooks Persistence (SQLite v25 `hub_hooks`) ----------

  public upsertHubHook(params: {
    id: string;
    definitionJson: string;
    webhookSecret?: string | null;
    now?: number;
  }): void {
    const now = params.now ?? Date.now();
    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO hub_hooks (id, definition_json, webhook_secret, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           definition_json = excluded.definition_json,
           webhook_secret = excluded.webhook_secret,
           updated_at = excluded.updated_at`,
      )
      .run(params.id, params.definitionJson, params.webhookSecret ?? null, now, now);
  }

  public deleteHubHook(id: string): boolean {
    const info = this.ctx.coreDb.db.prepare("DELETE FROM hub_hooks WHERE id = ?").run(id);
    return Number(info.changes ?? 0) > 0;
  }

  public listHubHooks(): Array<{
    id: string;
    definitionJson: string;
    webhookSecret: string | null;
    createdAt: number;
    updatedAt: number;
  }> {
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT id, definition_json, webhook_secret, created_at, updated_at
         FROM hub_hooks
         ORDER BY created_at ASC, id ASC`,
      )
      .all() as Array<{
      id: string;
      definition_json: string;
      webhook_secret: string | null;
      created_at: number;
      updated_at: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      definitionJson: r.definition_json,
      webhookSecret: r.webhook_secret ?? null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    }));
  }
}
