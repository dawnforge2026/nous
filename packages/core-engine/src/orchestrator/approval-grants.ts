import { randomUUID } from "node:crypto";
import {
  isNonCacheableHubRedline,
  isSafeGrantBundleRule,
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
 * Persistent SQLite store for scoped Soft L2 approval grants (`approval_grants`).
 * - Strictly refuses to persist or honor any immutable Hard L2 redline (`isNonCacheableHubRedline`)
 *   or wildcard/malformed rule identifier (`!isSafeGrantBundleRule`).
 * - `lane` grants are keyed by `logicalLaneId` (or `sessionId`).
 * - `tree` grants are keyed by `rootSessionId` or `ws:<workstreamId>`.
 * - `bot` grants are keyed by `botId`.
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
    if (isNonCacheableHubRedline(matchedRule)) {
      throw new GuardrailError(
        "HARD_L2_CANNOT_BE_BUNDLED",
        `Non-cacheable redline rule "${matchedRule}" cannot be granted across calls`,
      );
    }
    if (!isSafeGrantBundleRule(matchedRule)) {
      throw new GuardrailError(
        "INVALID_GRANT_BUNDLE_RULE",
        `Invalid matchedRule "${matchedRule}": wildcards and whitespace are not allowed`,
      );
    }
    const scopeId = params.scopeId.trim();
    if (!scopeId) {
      throw new GuardrailError("INVALID_APPROVAL_GRANT", "scopeId is required");
    }
    const targetScope = normalizeTargetScope(params.targetScope);
    const now = params.now ?? Date.now();
    const expiresAt =
      typeof params.expiresAt === "number" &&
      Number.isFinite(params.expiresAt) &&
      params.expiresAt > 0
        ? Math.trunc(params.expiresAt)
        : null;
    const grantedBy = params.grantedBy.trim() || "owner";
    const botId = params.botId?.trim() || null;

    const existing = this.ctx.coreDb.db
      .prepare(
        `SELECT id, expires_at FROM approval_grants
         WHERE scope_kind = ? AND scope_id = ? AND matched_rule = ? AND target_scope = ?`,
      )
      .get(params.scopeKind, scopeId, matchedRule, targetScope) as
      | { id: string; expires_at: number | null }
      | undefined;

    if (existing) {
      const nextExpiresAt =
        expiresAt === null
          ? null
          : existing.expires_at !== null && existing.expires_at > expiresAt
            ? existing.expires_at
            : expiresAt;
      this.ctx.coreDb.db
        .prepare(
          `UPDATE approval_grants
           SET bot_id = COALESCE(?, bot_id), granted_by = ?, created_at = ?, expires_at = ?
           WHERE id = ?`,
        )
        .run(botId, grantedBy, now, nextExpiresAt, existing.id);
      return this.getGrant(existing.id)!;
    }

    const id = `grant_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO approval_grants (
           id, scope_kind, scope_id, bot_id, matched_rule, target_scope, granted_by, created_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        params.scopeKind,
        scopeId,
        botId,
        matchedRule,
        targetScope,
        grantedBy,
        now,
        expiresAt,
      );
    return this.getGrant(id)!;
  }

  public upsertGrant(params: UpsertApprovalGrantParams): ApprovalGrantRecord {
    return this.ctx.coreDb.transaction(() => this.upsertGrantInTx(params));
  }

  public upsertGrantsBatch(items: ReadonlyArray<UpsertApprovalGrantParams>): ApprovalGrantRecord[] {
    if (items.length === 0) return [];
    return this.ctx.coreDb.transaction(() => {
      const minted: ApprovalGrantRecord[] = [];
      for (const item of items) {
        minted.push(this.upsertGrantInTx(item));
      }
      return minted;
    });
  }

  public getGrant(grantId: string): ApprovalGrantRecord | null {
    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM approval_grants WHERE id = ?")
      .get(grantId) as Record<string, unknown> | undefined;
    return row ? mapGrantRow(row) : null;
  }

  public revokeGrant(grantId: string): boolean {
    const info = this.ctx.coreDb.db
      .prepare("DELETE FROM approval_grants WHERE id = ?")
      .run(grantId);
    return Number(info.changes) > 0;
  }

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
      scopeClauses.push(
        `(scope_kind = 'lane' AND scope_id IN (${laneIds.map(() => "?").join(", ")}))`,
      );
      args.push(...laneIds);
    }
    if (treeIds.length > 0) {
      scopeClauses.push(
        `(scope_kind = 'tree' AND scope_id IN (${treeIds.map(() => "?").join(", ")}))`,
      );
      args.push(...treeIds);
    }
    scopeClauses.push("(scope_kind = 'bot' AND scope_id = ?)");
    args.push(sess.botId);

    const expiryClause = opts?.includeExpired
      ? ""
      : " AND (expires_at IS NULL OR expires_at > ?)";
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

    return rows.map(mapGrantRow).filter((g) => !isNonCacheableHubRedline(g.matchedRule));
  }

  public hasMatchingGrantForSession(
    sessionId: string,
    matchedRule: string,
    targetScope = "*",
    now = Date.now(),
  ): boolean {
    const cleanRule = matchedRule.trim();
    if (!cleanRule || isNonCacheableHubRedline(cleanRule)) return false;
    const cleanTarget = normalizeTargetScope(targetScope);
    const active = this.listActiveGrantsForSession(sessionId, { now });
    return active.some(
      (g) =>
        g.matchedRule === cleanRule &&
        (g.targetScope === "*" || g.targetScope === cleanTarget),
    );
  }
}
