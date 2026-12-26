import {
  isHardL2Rule,
  type ActiveApprovalGrant,
  type ApprovalGrantScopeKind,
} from "@nous/protocol";

export interface TurnGrantContext {
  sessionId: string;
  logicalLaneId?: string;
  rootSessionId?: string;
  workstreamId?: string;
}

/**
 * NodeAgent-side scoped Soft L2 grant cache synchronized with Hub SQLite `approval_grants`:
 * - Syncs active `lane` / `tree` / `bot` grants on every `session.run_turn` (surviving Auto-Rollover
 *   and NodeAgent restarts, and reflecting Hub-side revocations on the next turn).
 * - Updates immediately upon `policy.approval_resolve` (`allow_session` -> `lane`, `allow_tree` -> `tree`).
 * - Strictly refuses to cache or match any immutable Hard L2 rule (`isHardL2Rule`).
 */
export class NodeApprovalGrantStore {
  /** Key: `${scopeKind}\0${scopeId}` -> Map<`${matchedRule}\0${targetScope}`, ActiveApprovalGrant> */
  private readonly grantsByScope = new Map<string, Map<string, ActiveApprovalGrant>>();
  /** Tracks the latest active `bot` scopeIds associated with a session from Hub turn sync. */
  private readonly sessionMeta = new Map<
    string,
    { logicalLaneId: string; rootSessionId?: string; workstreamId?: string; botScopeIds: Set<string> }
  >();

  private scopeKey(scopeKind: ApprovalGrantScopeKind, scopeId: string): string {
    return `${scopeKind}\0${scopeId}`;
  }

  private ruleKey(matchedRule: string, targetScope: string): string {
    return `${matchedRule}\0${targetScope}`;
  }

  /**
   * Replaces cached grants for the scopes associated with `ctx` using the authoritative
   * active grant snapshot delivered by Hub in `session.run_turn`.
   */
  public syncTurnGrants(ctx: TurnGrantContext, grants: readonly ActiveApprovalGrant[], now = Date.now()): void {
    const laneId = ctx.logicalLaneId?.trim() || ctx.sessionId;
    const rootId = ctx.rootSessionId?.trim() || undefined;
    const wsId = ctx.workstreamId?.trim() || undefined;

    // Clear stale entries for this session's own lane/tree/ws scopes before loading fresh snapshot
    // so revocations on Hub take effect immediately on the next turn.
    this.grantsByScope.delete(this.scopeKey("lane", laneId));
    if (laneId !== ctx.sessionId) {
      this.grantsByScope.delete(this.scopeKey("lane", ctx.sessionId));
    }
    if (rootId) {
      this.grantsByScope.delete(this.scopeKey("tree", rootId));
    }
    if (wsId) {
      this.grantsByScope.delete(this.scopeKey("tree", `ws:${wsId}`));
    }

    const prevMeta = this.sessionMeta.get(ctx.sessionId);
    if (prevMeta) {
      for (const botScopeId of prevMeta.botScopeIds) {
        this.grantsByScope.delete(this.scopeKey("bot", botScopeId));
      }
    }

    const botScopeIds = new Set<string>();
    for (const raw of grants) {
      if (isHardL2Rule(raw.matchedRule)) continue;
      if (typeof raw.expiresAt === "number" && raw.expiresAt <= now) continue;
      if (raw.scopeKind === "bot") {
        botScopeIds.add(raw.scopeId);
      }
      this.recordGrant(raw, now);
    }

    this.sessionMeta.set(ctx.sessionId, {
      logicalLaneId: laneId,
      ...(rootId ? { rootSessionId: rootId } : {}),
      ...(wsId ? { workstreamId: wsId } : {}),
      botScopeIds,
    });
  }

  /**
   * Records a single Soft L2 grant immediately (e.g. from `policy.approval_resolve`).
   * Unconditionally rejects Hard L2 rules and expired grants.
   */
  public recordGrant(grant: ActiveApprovalGrant, now = Date.now()): boolean {
    const matchedRule = grant.matchedRule.trim();
    const scopeId = grant.scopeId.trim();
    const targetScope = grant.targetScope?.trim() || "*";
    if (!matchedRule || !scopeId || isHardL2Rule(matchedRule)) {
      return false;
    }
    if (typeof grant.expiresAt === "number" && grant.expiresAt <= now) {
      return false;
    }
    const sKey = this.scopeKey(grant.scopeKind, scopeId);
    let bucket = this.grantsByScope.get(sKey);
    if (!bucket) {
      bucket = new Map<string, ActiveApprovalGrant>();
      this.grantsByScope.set(sKey, bucket);
    }
    bucket.set(this.ruleKey(matchedRule, targetScope), {
      ...grant,
      scopeId,
      matchedRule,
      targetScope,
    });
    return true;
  }

  /**
   * Returns `true` if a non-expired Soft L2 grant covers `(matchedRule, targetScope)` for this session's
   * lane, task tree, or bot. Always returns `false` for Hard L2 rules.
   */
  public hasMatchingGrant(opts: {
    sessionId: string;
    logicalLaneId?: string;
    rootSessionId?: string;
    workstreamId?: string;
    matchedRule: string;
    targetScope?: string;
    now?: number;
  }): boolean {
    const matchedRule = opts.matchedRule.trim();
    if (!matchedRule || isHardL2Rule(matchedRule)) {
      return false;
    }
    const targetScope = opts.targetScope?.trim() || "*";
    const now = opts.now ?? Date.now();
    const meta = this.sessionMeta.get(opts.sessionId);

    const candidateScopes: Array<{ kind: ApprovalGrantScopeKind; id: string }> = [];
    const laneId = opts.logicalLaneId?.trim() || meta?.logicalLaneId || opts.sessionId;
    candidateScopes.push({ kind: "lane", id: laneId });
    if (opts.sessionId !== laneId) {
      candidateScopes.push({ kind: "lane", id: opts.sessionId });
    }

    const rootId = opts.rootSessionId?.trim() || meta?.rootSessionId;
    if (rootId) {
      candidateScopes.push({ kind: "tree", id: rootId });
    }
    const wsId = opts.workstreamId?.trim() || meta?.workstreamId;
    if (wsId) {
      candidateScopes.push({ kind: "tree", id: `ws:${wsId}` });
    }
    if (meta) {
      for (const botId of meta.botScopeIds) {
        candidateScopes.push({ kind: "bot", id: botId });
      }
    }

    for (const scope of candidateScopes) {
      const bucket = this.grantsByScope.get(this.scopeKey(scope.kind, scope.id));
      if (!bucket) continue;
      for (const [k, grant] of [...bucket.entries()]) {
        if (typeof grant.expiresAt === "number" && grant.expiresAt <= now) {
          bucket.delete(k);
          continue;
        }
        if (isHardL2Rule(grant.matchedRule)) continue;
        if (
          grant.matchedRule === matchedRule &&
          (grant.targetScope === "*" || grant.targetScope === targetScope)
        ) {
          return true;
        }
      }
    }

    return false;
  }

  public clearSession(sessionId: string): void {
    const meta = this.sessionMeta.get(sessionId);
    this.sessionMeta.delete(sessionId);
    this.grantsByScope.delete(this.scopeKey("lane", sessionId));
    if (meta?.logicalLaneId && meta.logicalLaneId !== sessionId) {
      this.grantsByScope.delete(this.scopeKey("lane", meta.logicalLaneId));
    }
  }
}
