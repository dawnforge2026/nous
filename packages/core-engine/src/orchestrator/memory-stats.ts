import { randomUUID } from "node:crypto";
import {
  MemoryConsolidationOpSchema,
  type MemoryCardCategory,
  type MemoryCardScope,
  type MemoryConsolidationOp,
  type MemoryConsolidationRun,
  type MemoryConsolidationRunStatus,
} from "@nous/protocol";
import type { OrchestratorContext } from "./context.js";

export interface MemoryCardStatRecord {
  cardKey: string;
  scope: MemoryCardScope;
  scopeId: string;
  category: MemoryCardCategory;
  key: string;
  hitCount: number;
  lastHitAt: number | null;
  staleFlaggedAt: number | null;
  updatedAt: number;
}

export interface RecordMemoryCardHitParams {
  scope: MemoryCardScope;
  scopeId?: string | null;
  category: MemoryCardCategory;
  key: string;
  now?: number;
}

export interface ListMemoryCardStatsFilter {
  scope?: MemoryCardScope;
  scopeId?: string | null;
  category?: MemoryCardCategory;
}

export interface DeleteMemoryCardStatParams {
  scope: MemoryCardScope;
  scopeId?: string | null;
  category: MemoryCardCategory;
  key: string;
}

export interface RecordMemoryConsolidationRunParams {
  id?: string;
  sessionId?: string | null;
  botId?: string | null;
  projectId?: string | null;
  triggerReason: string;
  status: MemoryConsolidationRunStatus;
  ops?: MemoryConsolidationOp[];
  commitOid?: string | null;
  errorMessage?: string | null;
  durationMs?: number;
  createdAt?: number;
}

export interface ListMemoryConsolidationRunsFilter {
  sessionId?: string;
  botId?: string;
  projectId?: string;
  limit?: number;
}

export function buildMemoryCardStatKey(
  scope: MemoryCardScope,
  scopeId: string | null | undefined,
  category: MemoryCardCategory,
  key: string,
): string {
  const normalizedScopeId = scope === "global" ? "" : (scopeId ?? "").trim();
  return `${scope}:${normalizedScopeId}:${category}:${key}`;
}

export class MemoryStatsService {
  constructor(private readonly ctx: OrchestratorContext) {}

  public recordMemoryCardHit(params: RecordMemoryCardHitParams): MemoryCardStatRecord {
    const scopeId = params.scope === "global" ? "" : (params.scopeId ?? "").trim();
    const cardKey = buildMemoryCardStatKey(params.scope, scopeId, params.category, params.key);
    const now = params.now ?? Date.now();

    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO memory_card_stats (
          card_key, scope, scope_id, category, key, hit_count, last_hit_at, stale_flagged_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 1, ?, NULL, ?)
        ON CONFLICT(card_key) DO UPDATE SET
          hit_count = memory_card_stats.hit_count + 1,
          last_hit_at = excluded.last_hit_at,
          updated_at = excluded.updated_at`,
      )
      .run(cardKey, params.scope, scopeId, params.category, params.key, now, now);

    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM memory_card_stats WHERE card_key = ?")
      .get(cardKey) as Record<string, unknown>;
    return this.mapStatRow(row);
  }

  public listMemoryCardStats(filter: ListMemoryCardStatsFilter = {}): MemoryCardStatRecord[] {
    const conditions: string[] = [];
    const args: Array<string | number> = [];

    if (filter.scope) {
      conditions.push("scope = ?");
      args.push(filter.scope);
    }
    if (filter.scopeId !== undefined && filter.scopeId !== null) {
      conditions.push("scope_id = ?");
      args.push(filter.scopeId.trim());
    }
    if (filter.category) {
      conditions.push("category = ?");
      args.push(filter.category);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.ctx.coreDb.db
      .prepare(`SELECT * FROM memory_card_stats ${where} ORDER BY updated_at DESC, card_key ASC`)
      .all(...args) as Array<Record<string, unknown>>;

    return rows.map((row) => this.mapStatRow(row));
  }

  public deleteMemoryCardStat(params: DeleteMemoryCardStatParams): boolean {
    const scopeId = params.scope === "global" ? "" : (params.scopeId ?? "").trim();
    const cardKey = buildMemoryCardStatKey(params.scope, scopeId, params.category, params.key);
    const info = this.ctx.coreDb.db
      .prepare("DELETE FROM memory_card_stats WHERE card_key = ?")
      .run(cardKey);
    return Number(info.changes) > 0;
  }

  public flagMemoryCardStale(params: {
    scope: MemoryCardScope;
    scopeId?: string | null;
    category: MemoryCardCategory;
    key: string;
    staleFlaggedAt?: number | null;
    now?: number;
  }): MemoryCardStatRecord {
    const scopeId = params.scope === "global" ? "" : (params.scopeId ?? "").trim();
    const cardKey = buildMemoryCardStatKey(params.scope, scopeId, params.category, params.key);
    const now = params.now ?? Date.now();
    const staleAt = params.staleFlaggedAt === undefined ? now : params.staleFlaggedAt;

    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO memory_card_stats (
          card_key, scope, scope_id, category, key, hit_count, last_hit_at, stale_flagged_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 0, NULL, ?, ?)
        ON CONFLICT(card_key) DO UPDATE SET
          stale_flagged_at = excluded.stale_flagged_at,
          updated_at = excluded.updated_at`,
      )
      .run(cardKey, params.scope, scopeId, params.category, params.key, staleAt, now);

    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM memory_card_stats WHERE card_key = ?")
      .get(cardKey) as Record<string, unknown>;
    return this.mapStatRow(row);
  }

  public recordMemoryConsolidationRun(
    params: RecordMemoryConsolidationRunParams,
  ): MemoryConsolidationRun {
    const id = params.id ?? `mrun_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const now = params.createdAt ?? Date.now();
    const ops = (params.ops ?? []).map((op) => MemoryConsolidationOpSchema.parse(op));
    const durationMs = Math.max(0, Math.trunc(params.durationMs ?? 0));

    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO memory_consolidation_runs (
          id, session_id, bot_id, project_id, trigger_reason, status, ops_json,
          op_count, commit_oid, error_message, duration_ms, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        params.sessionId?.trim() || null,
        params.botId?.trim() || null,
        params.projectId?.trim() || null,
        params.triggerReason.trim(),
        params.status,
        JSON.stringify(ops),
        ops.length,
        params.commitOid?.trim() || null,
        params.errorMessage?.trim() || null,
        durationMs,
        now,
      );

    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM memory_consolidation_runs WHERE id = ?")
      .get(id) as Record<string, unknown>;
    return this.mapRunRow(row);
  }

  public listMemoryConsolidationRuns(
    filter: ListMemoryConsolidationRunsFilter = {},
  ): MemoryConsolidationRun[] {
    const conditions: string[] = [];
    const args: Array<string | number> = [];

    if (filter.sessionId?.trim()) {
      conditions.push("session_id = ?");
      args.push(filter.sessionId.trim());
    }
    if (filter.botId?.trim()) {
      conditions.push("bot_id = ?");
      args.push(filter.botId.trim());
    }
    if (filter.projectId?.trim()) {
      conditions.push("project_id = ?");
      args.push(filter.projectId.trim());
    }

    const limit = Math.max(1, Math.min(200, Math.trunc(filter.limit ?? 50)));
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT * FROM memory_consolidation_runs ${where} ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(...args, limit) as Array<Record<string, unknown>>;

    return rows.map((row) => this.mapRunRow(row));
  }

  private mapStatRow(row: Record<string, unknown>): MemoryCardStatRecord {
    return {
      cardKey: String(row.card_key),
      scope: row.scope as MemoryCardScope,
      scopeId: String(row.scope_id ?? ""),
      category: row.category as MemoryCardCategory,
      key: String(row.key),
      hitCount: Number(row.hit_count ?? 0),
      lastHitAt:
        row.last_hit_at !== null && row.last_hit_at !== undefined
          ? Number(row.last_hit_at)
          : null,
      staleFlaggedAt:
        row.stale_flagged_at !== null && row.stale_flagged_at !== undefined
          ? Number(row.stale_flagged_at)
          : null,
      updatedAt: Number(row.updated_at),
    };
  }

  private mapRunRow(row: Record<string, unknown>): MemoryConsolidationRun {
    let ops: MemoryConsolidationOp[] = [];
    try {
      const parsed = JSON.parse(String(row.ops_json ?? "[]"));
      if (Array.isArray(parsed)) {
        ops = parsed
          .map((item) => MemoryConsolidationOpSchema.safeParse(item))
          .filter((r): r is { success: true; data: MemoryConsolidationOp } => r.success)
          .map((r) => r.data);
      }
    } catch {
      ops = [];
    }
    return {
      id: String(row.id),
      sessionId: typeof row.session_id === "string" ? row.session_id : null,
      botId: typeof row.bot_id === "string" ? row.bot_id : null,
      projectId: typeof row.project_id === "string" ? row.project_id : null,
      triggerReason: String(row.trigger_reason),
      status: row.status as MemoryConsolidationRunStatus,
      ops,
      opCount: Number(row.op_count ?? ops.length),
      commitOid: typeof row.commit_oid === "string" ? row.commit_oid : null,
      errorMessage: typeof row.error_message === "string" ? row.error_message : null,
      durationMs: Number(row.duration_ms ?? 0),
      createdAt: Number(row.created_at),
    };
  }
}
