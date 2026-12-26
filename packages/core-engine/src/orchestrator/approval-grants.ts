import { randomUUID } from "node:crypto";
import {
  isHardL2Rule,
  type ActiveApprovalGrant,
  type ApprovalGrantRecord,
  type ApprovalGrantScopeKind,
} from "@nous/protocol";
import type { OrchestratorContext } from "./context.js";
import { GuardrailError, type SessionRecord } from "./types.js";

export interface ApprovalGrantServiceDeps {
  getSession(sessionId: string): SessionRecord | null;
}

export interface UpsertApprovalGrantParams {
  scopeKind: ApprovalGrantScopeKind;
  scopeId: string;
  botId?: string | null;
  matchedRule: string;
  targetScope?: string;
  grantedBy: string;
  expiresAt?: number | null;
  now?: number;
}

export interface ListApprovalGrantsFilter {
  scopeKind?: ApprovalGrantScopeKind;
  scopeId?: string;
  botId?: string;
  sessionId?: string;
  includeExpired?: boolean;
  now?: number;
}

function normalizeTargetScope(raw?: string | null): string {
  const trimmed = raw?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : "*";
}

function mapGrantRow(row: Record<string, unknown>): ApprovalGrantRecord {
  return {
    id: String(row.id),
    scopeKind: String(row.scope_kind) as ApprovalGrantScopeKind,
    scopeId: String(row.scope_id),
    botId: (row.bot_id as string | null) ?? null,
    matchedRule: String(row.matched_rule),
    targetScope: String(row.target_scope || "*"),
    grantedBy: String(row.granted_by),
    createdAt: Number(row.created_at),
    expiresAt:
      row.expires_at !== null && row.expires_at !== undefined ? Number(row.expires_at) : null,
  };
}

/**
 * Persistent SQLite store for scoped Soft L2 approval grants (`lane`, `tree`, `bot`).
 * - Strictly refuses to persist or honor any immutable Hard L2 rule (`isHardL2Rule`).
 * - `lane` grants are keyed by `logicalLaneId` (or `sessionId`), surviving Auto-Rollover.
 * - `tree` grants are keyed by `rootSessionId` (or `ws:<workstreamId>`), automatically
 *   propagating across all delegated child sessions in the same task tree.
 */
export class ApprovalGrantService {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: ApprovalGrantServiceDeps,
  ) {}

  public upsertGrantInTx(params: UpsertApprovalGrantParams): ApprovalGrantRecord {
    const matchedRule = params.matchedRule.trim();
    if (!matchedRule) {
      throw new GuardrailError("INVALID_APPROVAL_GRANT", "matchedRule is required");
    }
    if (isHardL2Rule(matchedRule)) {
      throw new GuardrailError(
        "HARD_L2_GRANT_FORBIDDEN",
        `Hard L2 rule "${matchedRule}" cannot be cached or granted across calls`,
      );
    }
    const scopeId = params.scopeId.trim();
    if (!scopeId) {
      throw new GuardrailError("INVALID_APPROVAL_GRANT", "scopeId is required");
    }
    const targetScope = normalizeTargetScope(params.targetScope);
    const now = params.now ?? Date.now();
    const expiresAt =
      typeof params.expiresAt === "number" && Number.isFinite(params.expiresAt) && params.expiresAt > 0
        ? Math.trunc(params.expiresAt)
        : null;
    const grantedBy = params.grantedBy.trim() || "owner";
    const botId = params.botId?.trim() || null;

    const existing = this.ctx.coreDb.db
      .prepare(
        `SELECT id FROM approval_grants
         WHERE scope_kind = ? AND scope_id = ? AND matched_rule = ? AND target_scope = ?`,
      )
      .get(params.scopeKind, scopeId, matchedRule, targetScope) as { id: string } | undefined;

    if (existing) {
      this.ctx.coreDb.db
        .prepare(
          `UPDATE approval_grants
           SET bot_id = COALESCE(?, bot_id), granted_by = ?, created_at = ?, expires_at = ?
           WHERE id = ?`,
        )
        .run(botId, grantedBy, now, expiresAt, existing.id);
      return this.getGrant(existing.id)!;
    }

    const id = `grant_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO approval_grants (
           id, scope_kind, scope_id, bot_id, matched_rule, target_scope, granted_by, created_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, params.scopeKind, scopeId, botId, matchedRule, targetScope, grantedBy, now, expiresAt);
    return this.getGrant(id)!;
  }

  public grantApproval(params: UpsertApprovalGrantParams): ApprovalGrantRecord {
    return this.ctx.coreDb.transaction(() => this.upsertGrantInTx(params));
  }

  public getGrant(grantId: string): ApprovalGrantRecord | null {
    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM approval_grants WHERE id = ?")
      .get(grantId) as Record<string, unknown> | undefined;
    return row ? mapGrantRow(row) : null;
  }

  public revokeGrant(grantId: string): boolean {
    const info = this.ctx.coreDb.db.prepare("DELETE FROM approval_grants WHERE id = ?").run(grantId);
    return Number(info.changes) > 0;
  }

  public revokeGrantsForScope(scopeKind: ApprovalGrantScopeKind, scopeId: string): number {
    const info = this.ctx.coreDb.db
      .prepare("DELETE FROM approval_grants WHERE scope_kind = ? AND scope_id = ?")
      .run(scopeKind, scopeId);
    return Number(info.changes);
  }

  public revokeGrantsForBotInTx(botId: string): number {
    const info = this.ctx.coreDb.db
      .prepare("DELETE FROM approval_grants WHERE bot_id = ? OR (scope_kind = 'bot' AND scope_id = ?)")
      .run(botId, botId);
    return Number(info.changes);
  }

  public listGrants(filter: ListApprovalGrantsFilter = {}): ApprovalGrantRecord[] {
    const now = filter.now ?? Date.now();
    if (filter.sessionId) {
      return this.listActiveGrantsForSession(filter.sessionId, {
        includeExpired: filter.includeExpired,
        now,
      });
    }

    const clauses: string[] = [];
    const args: Array<string | number> = [];

    if (filter.scopeKind) {
      clauses.push("scope_kind = ?");
      args.push(filter.scopeKind);
    }
    if (filter.scopeId) {
      clauses.push("scope_id = ?");
      args.push(filter.scopeId);
    }
    if (filter.botId) {
      clauses.push("(bot_id = ? OR (scope_kind = 'bot' AND scope_id = ?))");
      args.push(filter.botId, filter.botId);
    }
    if (!filter.includeExpired) {
      clauses.push("(expires_at IS NULL OR expires_at > ?)");
      args.push(now);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.ctx.coreDb.db
      .prepare(`SELECT * FROM approval_grants ${where} ORDER BY created_at DESC`)
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map(mapGrantRow).filter((g) => !isHardL2Rule(g.matchedRule));
  }

  /**
   * Lists all active Soft L2 approval grants applicable to `sessionId`:
   * - `lane` grants matching `session.logicalLaneId` (and `session.id`)
   * - `tree` grants matching `session.rootSessionId` (and `ws:<workstreamId>` when bound)
   * - `bot` grants matching `session.botId`
   */
  public listActiveGrantsForSession(
    sessionId: string,
    opts?: { includeExpired?: boolean; now?: number },
  ): ApprovalGrantRecord[] {
    const sess = this.deps.getSession(sessionId);
    if (!sess) return [];

    const now = opts?.now ?? Date.now();
    const laneIds = [...new Set([sess.logicalLaneId, sess.id].filter(Boolean))];
    const treeIds = [
      ...new Set(
        [sess.rootSessionId, ...(sess.workstreamId ? [`ws:${sess.workstreamId}`] : [])].filter(
          Boolean,
        ),
      ),
    ];

    const scopeClauses: string[] = [];
    const args: Array<string | number> = [];

    if (laneIds.length > 0) {
      scopeClauses.push(`(scope_kind = 'lane' AND scope_id IN (${laneIds.map(() => "?").join(", ")}))`);
      args.push(...laneIds);
    }
    if (treeIds.length > 0) {
      scopeClauses.push(`(scope_kind = 'tree' AND scope_id IN (${treeIds.map(() => "?").join(", ")}))`);
      args.push(...treeIds);
    }
    scopeClauses.push("(scope_kind = 'bot' AND scope_id = ?)");
    args.push(sess.botId);

    const expiryClause = opts?.includeExpired ? "" : " AND (expires_at IS NULL OR expires_at > ?)";
    if (!opts?.includeExpired) {
      args.push(now);
    }

    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT * FROM approval_grants
         WHERE (${scopeClauses.join(" OR ")})${expiryClause}
         ORDER BY created_at DESC`,
      )
      .all(...args) as Array<Record<string, unknown>>;

    return rows.map(mapGrantRow).filter((g) => !isHardL2Rule(g.matchedRule));
  }

  public toActiveWireGrants(grants: ApprovalGrantRecord[]): ActiveApprovalGrant[] {
    return grants
      .filter((g) => !isHardL2Rule(g.matchedRule))
      .map((g) => ({
        id: g.id,
        scopeKind: g.scopeKind,
        scopeId: g.scopeId,
        matchedRule: g.matchedRule,
        targetScope: g.targetScope,
        ...(g.expiresAt !== undefined && g.expiresAt !== null ? { expiresAt: g.expiresAt } : {}),
      }));
  }

  public hasMatchingGrantForSession(
    sessionId: string,
    matchedRule: string,
    targetScope = "*",
    now = Date.now(),
  ): boolean {
    const cleanRule = matchedRule.trim();
    if (!cleanRule || isHardL2Rule(cleanRule)) return false;
    const cleanTarget = normalizeTargetScope(targetScope);
    const active = this.listActiveGrantsForSession(sessionId, { now });
    return active.some(
      (g) =>
        g.matchedRule === cleanRule &&
        (g.targetScope === "*" || g.targetScope === cleanTarget),
    );
  }

  /**
   * Copies ONLY the strict intersection of `requestedRules` and the caller session's
   * already-approved active Soft L2 grants onto a delegated child session's lane.
   * Bots can NEVER self-mint grants that the owner has not already approved, and Hard L2
   * rules are unconditionally excluded.
   */
  public copyInheritedSoftGrants(params: {
    fromSessionId: string;
    toSessionId: string;
    requestedRules: string[];
    grantedBy: string;
    now?: number;
  }): ApprovalGrantRecord[] {
    const cleanRequested = [
      ...new Set(params.requestedRules.map((r) => r.trim()).filter(Boolean)),
    ];
    if (cleanRequested.length === 0) return [];

    const fromSess = this.deps.getSession(params.fromSessionId);
    const toSess = this.deps.getSession(params.toSessionId);
    if (!fromSess || !toSess) return [];

    const now = params.now ?? Date.now();
    const callerGrants = this.listActiveGrantsForSession(fromSess.id, { now });
    if (callerGrants.length === 0) return [];

    // Match requested items formatted as either `<matchedRule>` or `rule:<matchedRule>` or `rule:<matchedRule>:<targetScope>` or `<matchedRule>:<targetScope>`
    const matchingCallerGrants: ApprovalGrantRecord[] = [];
    for (const grant of callerGrants) {
      if (isHardL2Rule(grant.matchedRule)) continue;
      const matchesRequest = cleanRequested.some((req) => {
        const stripped = req.startsWith("rule:") ? req.slice("rule:".length) : req;
        if (stripped === grant.matchedRule) return true;
        if (stripped === `${grant.matchedRule}:${grant.targetScope}`) return true;
        if (grant.targetScope === "*" && stripped.startsWith(`${grant.matchedRule}:`)) return true;
        return false;
      });
      if (matchesRequest) {
        matchingCallerGrants.push(grant);
      }
    }

    if (matchingCallerGrants.length === 0) return [];

    const targetLaneId = toSess.logicalLaneId || toSess.id;
    const created: ApprovalGrantRecord[] = [];
    this.ctx.coreDb.transaction(() => {
      for (const grant of matchingCallerGrants) {
        created.push(
          this.upsertGrantInTx({
            scopeKind: "lane",
            scopeId: targetLaneId,
            botId: toSess.botId,
            matchedRule: grant.matchedRule,
            targetScope: grant.targetScope,
            grantedBy: params.grantedBy,
            expiresAt: grant.expiresAt ?? null,
            now,
          }),
        );
      }
    });

    return created;
  }
}
