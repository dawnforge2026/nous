import type {
  ParentWakeupMode,
  SessionArchivePreview,
  SessionDerivedState,
  SessionStatus,
} from "@nous/protocol";
import type { OrchestratorContext } from "./context.js";
import type { PendingApprovalSummary, SessionRecord } from "./types.js";

export interface SessionDerivedStateSignals {
  status: SessionStatus;
  pendingApprovalsCount: number;
  pendingDecisionsCount: number;
  pendingTakeoversCount: number;
  activeDelegationsCount: number;
  pendingWakeupsCount: number;
  nextWakeupAt: number | null;
  hasUnresolvedError: boolean;
}

export interface SessionDerivedStateResult {
  derivedState: SessionDerivedState;
  pendingWakeupsCount: number;
  nextWakeupAt: number | null;
  activeDelegationsCount: number;
  activeDelegationTargets?: string[];
  activeSidechatsCount?: number;
  pendingAttentionCount: number;
}

/**
 * Pure deterministic precedence resolver for session display state:
 * `closed` -> `needs_you` -> `running` -> `waiting_delegation` -> `waiting_wakeup` -> `error` -> `idle`.
 */
export function computeSessionDerivedState(
  signals: SessionDerivedStateSignals,
): SessionDerivedStateResult {
  const pendingApprovalsCount = Math.max(0, Math.trunc(signals.pendingApprovalsCount));
  const pendingDecisionsCount = Math.max(0, Math.trunc(signals.pendingDecisionsCount));
  const pendingTakeoversCount = Math.max(0, Math.trunc(signals.pendingTakeoversCount));
  const activeDelegationsCount = Math.max(0, Math.trunc(signals.activeDelegationsCount));
  const pendingWakeupsCount = Math.max(0, Math.trunc(signals.pendingWakeupsCount));
  const nextWakeupAt =
    pendingWakeupsCount > 0 &&
    typeof signals.nextWakeupAt === "number" &&
    Number.isFinite(signals.nextWakeupAt) &&
    signals.nextWakeupAt > 0
      ? Math.trunc(signals.nextWakeupAt)
      : null;
  const pendingAttentionCount =
    pendingApprovalsCount + pendingDecisionsCount + pendingTakeoversCount;

  let derivedState: SessionDerivedState;
  if (signals.status === "closed") {
    derivedState = "closed";
  } else if (pendingAttentionCount > 0 || signals.status === "awaiting_approval") {
    derivedState = "needs_you";
  } else if (signals.status === "running" || signals.status === "checkpointing") {
    derivedState = "running";
  } else if (activeDelegationsCount > 0) {
    derivedState = "waiting_delegation";
  } else if (pendingWakeupsCount > 0) {
    derivedState = "waiting_wakeup";
  } else if (signals.status === "interrupted_unknown" || signals.hasUnresolvedError) {
    derivedState = "error";
  } else {
    derivedState = "idle";
  }

  return {
    derivedState,
    pendingWakeupsCount,
    nextWakeupAt,
    activeDelegationsCount,
    pendingAttentionCount,
  };
}

interface LightSessionNode {
  id: string;
  botId: string;
  parentSessionId: string | null;
  rootSessionId: string;
  edgeKind: string;
  logicalLaneId: string;
  rolledOverTo: string | null;
  status: SessionStatus;
  parentWakeupMode: ParentWakeupMode;
  archived: boolean;
  sidechatClosed: boolean;
}

const ACTIVE_DELEGATED_CHILD_STATUSES = new Set<SessionStatus>([
  "running",
  "awaiting_approval",
  "checkpointing",
  "paused",
]);

const RUNNING_STATUSES = new Set<SessionStatus>([
  "running",
  "awaiting_approval",
  "checkpointing",
]);

export interface SessionDerivedStateServiceDeps {
  listPendingApprovals(limit?: number): PendingApprovalSummary[];
}

export class SessionDerivedStateService {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: SessionDerivedStateServiceDeps,
  ) {}

  private loadGraphData() {
    const rawSessions = this.ctx.coreDb.db
      .prepare(
        `SELECT id, bot_id, parent_session_id, root_session_id, edge_kind, logical_lane_id, rolled_over_to, status, parent_wakeup_mode, archived, sidechat_closed
         FROM sessions`,
      )
      .all() as Array<Record<string, unknown>>;

    const botNameById = new Map<string, string>();
    try {
      const botRows = this.ctx.coreDb.db
        .prepare(`SELECT id, name FROM bots`)
        .all() as Array<{ id: string; name: string }>;
      for (const b of botRows) {
        const name = typeof b.name === "string" ? b.name.trim() : "";
        if (b.id && name) {
          botNameById.set(String(b.id), name);
        }
      }
    } catch {
      // Ignore in stripped fixtures without bots table
    }

    const byId = new Map<string, LightSessionNode>();
    const childrenByParent = new Map<string, LightSessionNode[]>();
    const rolledOverFromByTarget = new Map<string, string[]>();
    const laneMembers = new Map<string, string[]>();

    for (const r of rawSessions) {
      const id = String(r.id);
      const edgeKind =
        r.edge_kind === "delegation" ||
        r.edge_kind === "rollover" ||
        r.edge_kind === "fork" ||
        r.edge_kind === "sidechat"
          ? r.edge_kind
          : "root";
      const rawLane =
        typeof r.logical_lane_id === "string" && r.logical_lane_id.trim().length > 0
          ? r.logical_lane_id.trim()
          : id;
      const node: LightSessionNode = {
        id,
        botId: typeof r.bot_id === "string" ? r.bot_id : "",
        parentSessionId: (r.parent_session_id as string | null) ?? null,
        rootSessionId: String(r.root_session_id),
        edgeKind,
        logicalLaneId:
          (edgeKind === "fork" || edgeKind === "sidechat") && rawLane === r.parent_session_id
            ? id
            : rawLane,
        rolledOverTo:
          typeof r.rolled_over_to === "string" && r.rolled_over_to.trim().length > 0
            ? r.rolled_over_to.trim()
            : null,
        status: r.status as SessionStatus,
        parentWakeupMode:
          r.parent_wakeup_mode === "always" || r.parent_wakeup_mode === "muted"
            ? r.parent_wakeup_mode
            : "delegated_only",
        archived: Boolean(r.archived),
        sidechatClosed: Boolean(r.sidechat_closed),
      };
      byId.set(id, node);

      if (node.parentSessionId) {
        const list = childrenByParent.get(node.parentSessionId);
        if (list) list.push(node);
        else childrenByParent.set(node.parentSessionId, [node]);
      }
      if (node.rolledOverTo && node.rolledOverTo !== id) {
        const rev = rolledOverFromByTarget.get(node.rolledOverTo);
        if (rev) rev.push(id);
        else rolledOverFromByTarget.set(node.rolledOverTo, [id]);
      }
      const members = laneMembers.get(node.logicalLaneId);
      if (members) members.push(id);
      else laneMembers.set(node.logicalLaneId, [id]);
    }

    const getRolloverChainIds = (sessionId: string): Set<string> => {
      const seed = byId.get(sessionId);
      const visited = new Set<string>([sessionId]);
      if (!seed) return visited;

      const queue: string[] = [sessionId];
      if (seed.edgeKind !== "fork" && seed.edgeKind !== "sidechat") {
        for (const memberId of laneMembers.get(seed.logicalLaneId) ?? []) {
          const member = byId.get(memberId);
          if (member && member.edgeKind !== "fork" && member.edgeKind !== "sidechat" && !visited.has(memberId)) {
            visited.add(memberId);
            queue.push(memberId);
          }
        }
      }

      while (queue.length > 0) {
        const curId = queue.shift()!;
        const cur = byId.get(curId);
        if (!cur) continue;
        if (cur.rolledOverTo && !visited.has(cur.rolledOverTo)) {
          const next = byId.get(cur.rolledOverTo);
          if (next && next.edgeKind !== "fork" && next.edgeKind !== "sidechat") {
            visited.add(next.id);
            queue.push(next.id);
          }
        }
        for (const prevId of rolledOverFromByTarget.get(curId) ?? []) {
          if (!visited.has(prevId)) {
            const prev = byId.get(prevId);
            if (prev && prev.edgeKind !== "fork" && prev.edgeKind !== "sidechat") {
              visited.add(prevId);
              queue.push(prevId);
            }
          }
        }
      }
      return visited;
    };

    // Latest job wake_parent attribution per session (for parent-waiting UX accuracy)
    const latestJobWakeParentBySession = new Map<string, number | null>();
    try {
      const latestJobRows = this.ctx.coreDb.db
        .prepare(
          `SELECT j.session_id, j.wake_parent
           FROM jobs j
           INNER JOIN (
             SELECT session_id, MAX(rowid) AS max_rowid
             FROM jobs
             GROUP BY session_id
           ) latest ON latest.session_id = j.session_id AND latest.max_rowid = j.rowid`,
        )
        .all() as Array<{ session_id: string; wake_parent: number | null }>;
      for (const row of latestJobRows) {
        if (typeof row.session_id === "string" && row.session_id) {
          latestJobWakeParentBySession.set(
            row.session_id,
            row.wake_parent === 0 ? 0 : row.wake_parent === 1 ? 1 : null,
          );
        }
      }
    } catch {
      // Older fixtures prior to migration v50 may not have jobs.wake_parent
    }

    const willChildWakeParent = (node: LightSessionNode): boolean => {
      if (node.parentWakeupMode === "muted") return false;
      if (node.parentWakeupMode === "always") return true;
      const latestWake = latestJobWakeParentBySession.get(node.id);
      return latestWake !== 0;
    };

    const getDelegatedDescendants = (
      seedChainIds: ReadonlySet<string>,
      opts?: { respectParentWakeup?: boolean },
    ): Set<string> => {
      const result = new Set<string>();
      const queue: string[] = [...seedChainIds];
      const traversed = new Set<string>(seedChainIds);

      while (queue.length > 0) {
        const curId = queue.shift()!;
        for (const child of childrenByParent.get(curId) ?? []) {
          if (child.edgeKind === "fork" || child.edgeKind === "sidechat") continue;
          if (seedChainIds.has(child.id)) continue;
          if (traversed.has(child.id)) continue;
          traversed.add(child.id);
          // Follow rollover successors even if an older segment is closed, but when
          // respectParentWakeup is enabled, stop traversing into active child lanes
          // that will NOT wake their parent (muted or owner-taken-over turn with wake_parent = 0).
          if (opts?.respectParentWakeup && child.rolledOverTo === null && !willChildWakeParent(child)) {
            continue;
          }
          result.add(child.id);
          queue.push(child.id);
          // Also follow rollover successors of delegated children
          if (child.rolledOverTo && !traversed.has(child.rolledOverTo)) {
            const succ = byId.get(child.rolledOverTo);
            if (succ && succ.edgeKind !== "fork" && succ.edgeKind !== "sidechat" && !seedChainIds.has(succ.id)) {
              traversed.add(succ.id);
              if (opts?.respectParentWakeup && succ.rolledOverTo === null && !willChildWakeParent(succ)) {
                continue;
              }
              result.add(succ.id);
              queue.push(succ.id);
            }
          }
        }
      }
      return result;
    };

    // Pending approvals
    const approvalsBySession = new Map<string, number>();
    for (const appr of this.deps.listPendingApprovals(500)) {
      approvalsBySession.set(
        appr.sessionId,
        (approvalsBySession.get(appr.sessionId) ?? 0) + 1,
      );
    }

    // Pending decisions
    const decisionsBySession = new Map<string, number>();
    const decisionRows = this.ctx.coreDb.db
      .prepare(
        `SELECT session_id, COUNT(*) AS cnt
         FROM decision_requests
         WHERE status = 'pending'
         GROUP BY session_id`,
      )
      .all() as Array<{ session_id: string; cnt: number }>;
    for (const r of decisionRows) {
      decisionsBySession.set(r.session_id, Number(r.cnt));
    }

    // Open browser takeovers
    const takeoversBySession = new Map<string, number>();
    const takeoverRows = this.ctx.coreDb.db
      .prepare(
        `SELECT session_id, COUNT(*) AS cnt
         FROM browser_takeovers
         WHERE status IN ('waiting_human', 'in_progress')
         GROUP BY session_id`,
      )
      .all() as Array<{ session_id: string; cnt: number }>;
    for (const r of takeoverRows) {
      takeoversBySession.set(r.session_id, Number(r.cnt));
    }

    // Active unfired one-shot wakeups
    const wakeupsBySession = new Map<string, { count: number; nextRunAt: number | null }>();
    const wakeupRows = this.ctx.coreDb.db
      .prepare(
        `SELECT session_id, COUNT(*) AS cnt, MIN(run_at) AS next_run_at
         FROM cron_jobs
         WHERE schedule_mode = 'once'
           AND enabled = 1
           AND fired_at IS NULL
           AND session_id IS NOT NULL
         GROUP BY session_id`,
      )
      .all() as Array<{ session_id: string; cnt: number; next_run_at: number | null }>;
    for (const r of wakeupRows) {
      wakeupsBySession.set(r.session_id, {
        count: Number(r.cnt),
        nextRunAt:
          r.next_run_at !== null && r.next_run_at !== undefined ? Number(r.next_run_at) : null,
      });
    }

    // Open delegation batches (pending expected child sessions)
    const openBatchPendingByParent = new Map<string, Set<string>>();
    const batchRows = this.ctx.coreDb.db
      .prepare(
        `SELECT parent_session_id, expected_sessions, completed_sessions
         FROM delegation_batches
         WHERE status = 'open'`,
      )
      .all() as Array<{
      parent_session_id: string;
      expected_sessions: string;
      completed_sessions: string;
    }>;
    for (const row of batchRows) {
      let expected: string[] = [];
      let completed: string[] = [];
      try {
        const parsedExp = JSON.parse(row.expected_sessions);
        if (Array.isArray(parsedExp)) {
          expected = parsedExp.filter((x): x is string => typeof x === "string");
        }
      } catch {
        expected = [];
      }
      try {
        const parsedComp = JSON.parse(row.completed_sessions);
        if (Array.isArray(parsedComp)) {
          completed = parsedComp.filter((x): x is string => typeof x === "string");
        }
      } catch {
        completed = [];
      }
      const completedSet = new Set(completed);
      let pendingSet = openBatchPendingByParent.get(row.parent_session_id);
      for (const childId of expected) {
        if (completedSet.has(childId)) continue;
        const childNode = byId.get(childId);
        if (childNode && (childNode.archived || childNode.status === "closed")) continue;
        if (!pendingSet) {
          pendingSet = new Set<string>();
          openBatchPendingByParent.set(row.parent_session_id, pendingSet);
        }
        pendingSet.add(childId);
      }
    }

    // Active cross-Hub external delegations (guarded safely if table does not exist in older fixtures)
    const activeExternalByParent = new Map<
      string,
      Array<{ id: string; targetBotName: string }>
    >();
    try {
      const extRows = this.ctx.coreDb.db
        .prepare(
          `SELECT id, parent_session_id, target_bot_name
           FROM external_delegations
           WHERE status IN ('pending', 'queued', 'running')`,
        )
        .all() as Array<{
        id: string;
        parent_session_id: string;
        target_bot_name: string | null;
      }>;
      for (const row of extRows) {
        const parentId =
          typeof row.parent_session_id === "string" ? row.parent_session_id.trim() : "";
        const extId = typeof row.id === "string" ? row.id.trim() : "";
        if (!parentId || !extId) continue;
        const targetBotName =
          typeof row.target_bot_name === "string" ? row.target_bot_name.trim() : "";
        const list = activeExternalByParent.get(parentId);
        const item = { id: extId, targetBotName };
        if (list) list.push(item);
        else activeExternalByParent.set(parentId, [item]);
      }
    } catch {
      // Older SQLite fixtures prior to migration v21 may not have external_delegations table
    }

    // Unresolved failed/stalled/interrupted jobs (auto-dismissed on next successful turn or manual dismiss)
    const errorSessions = new Set<string>();
    const errRows = this.ctx.coreDb.db
      .prepare(
        `SELECT DISTINCT session_id
         FROM jobs
         WHERE state IN ('failed', 'stalled', 'interrupted_unknown')
           AND dismissed_at IS NULL`,
      )
      .all() as Array<{ session_id: string }>;
    for (const r of errRows) {
      errorSessions.add(r.session_id);
    }

    return {
      byId,
      childrenByParent,
      botNameById,
      getRolloverChainIds,
      getDelegatedDescendants,
      approvalsBySession,
      decisionsBySession,
      takeoversBySession,
      wakeupsBySession,
      openBatchPendingByParent,
      activeExternalByParent,
      errorSessions,
    };
  }

  public computeDerivedStatesForSessions(
    sessions: readonly SessionRecord[],
  ): Map<string, SessionDerivedStateResult> {
    const out = new Map<string, SessionDerivedStateResult>();
    if (sessions.length === 0) return out;

    const data = this.loadGraphData();

    for (const s of sessions) {
      const chainIds = data.getRolloverChainIds(s.id);
      const delegatedDescendants = data.getDelegatedDescendants(chainIds, {
        respectParentWakeup: true,
      });

      // Attention counts include this session + any active (non-closed, non-archived) delegated children
      const attentionScopeIds = new Set<string>([s.id]);
      const activeDelegationIds = new Set<string>();
      const activeDelegationTargetSet = new Set<string>();

      for (const childId of delegatedDescendants) {
        const child = data.byId.get(childId);
        if (!child || child.archived || child.status === "closed") continue;
        attentionScopeIds.add(childId);
        if (child.rolledOverTo === null && ACTIVE_DELEGATED_CHILD_STATUSES.has(child.status)) {
          activeDelegationIds.add(childId);
          const childBotName = data.botNameById.get(child.botId);
          if (childBotName) activeDelegationTargetSet.add(childBotName);
        }
      }

      for (const laneSessId of chainIds) {
        const batchPending = data.openBatchPendingByParent.get(laneSessId);
        if (batchPending) {
          for (const pendingChildId of batchPending) {
            activeDelegationIds.add(pendingChildId);
            const child = data.byId.get(pendingChildId);
            if (child && !child.archived && child.status !== "closed") {
              attentionScopeIds.add(pendingChildId);
              const childBotName = data.botNameById.get(child.botId);
              if (childBotName) activeDelegationTargetSet.add(childBotName);
            }
          }
        }
        const activeExternals = data.activeExternalByParent.get(laneSessId);
        if (activeExternals) {
          for (const ext of activeExternals) {
            activeDelegationIds.add(`ext:${ext.id}`);
            if (ext.targetBotName) {
              activeDelegationTargetSet.add(ext.targetBotName);
            }
          }
        }
      }

      let pendingApprovalsCount = 0;
      let pendingDecisionsCount = 0;
      let pendingTakeoversCount = 0;
      for (const sid of attentionScopeIds) {
        pendingApprovalsCount += data.approvalsBySession.get(sid) ?? 0;
        pendingDecisionsCount += data.decisionsBySession.get(sid) ?? 0;
        pendingTakeoversCount += data.takeoversBySession.get(sid) ?? 0;
      }

      // Inherit active unfired one-shot wakeups across the entire rollover chain
      let pendingWakeupsCount = 0;
      let nextWakeupAt: number | null = null;
      for (const laneSessId of chainIds) {
        const w = data.wakeupsBySession.get(laneSessId);
        if (!w || w.count <= 0) continue;
        pendingWakeupsCount += w.count;
        if (w.nextRunAt !== null && (nextWakeupAt === null || w.nextRunAt < nextWakeupAt)) {
          nextWakeupAt = w.nextRunAt;
        }
      }

      // Count active (running | checkpointing | awaiting_approval), non-closed, non-archived
      // sidechats attached to this session or any segment in its rollover chain.
      // Orthogonally tracked so sidechat execution NEVER flips parent derivedState to waiting_delegation.
      const activeSidechatIds = new Set<string>();
      if (s.edgeKind !== "sidechat") {
        for (const laneSessId of chainIds) {
          for (const child of data.childrenByParent.get(laneSessId) ?? []) {
            if (
              child.edgeKind === "sidechat" &&
              !child.archived &&
              !child.sidechatClosed &&
              child.status !== "closed" &&
              RUNNING_STATUSES.has(child.status)
            ) {
              activeSidechatIds.add(child.id);
            }
          }
        }
      }

      const activeDelegationTargets = [...activeDelegationTargetSet];
      const computedState = computeSessionDerivedState({
        status: s.status,
        pendingApprovalsCount,
        pendingDecisionsCount,
        pendingTakeoversCount,
        activeDelegationsCount: activeDelegationIds.size,
        pendingWakeupsCount,
        nextWakeupAt,
        hasUnresolvedError: data.errorSessions.has(s.id),
      });
      out.set(s.id, {
        ...computedState,
        activeSidechatsCount: activeSidechatIds.size,
        ...(activeDelegationTargets.length > 0 ? { activeDelegationTargets } : {}),
      });
    }

    return out;
  }

  public attachDerivedStates(sessions: SessionRecord[]): SessionRecord[] {
    if (sessions.length === 0) return sessions;
    const computed = this.computeDerivedStatesForSessions(sessions);
    return sessions.map((s) => {
      const state = computed.get(s.id);
      if (!state) return s;
      return {
        ...s,
        derivedState: state.derivedState,
        pendingWakeupsCount: state.pendingWakeupsCount,
        nextWakeupAt: state.nextWakeupAt,
        activeDelegationsCount: state.activeDelegationsCount,
        ...(state.activeDelegationTargets && state.activeDelegationTargets.length > 0
          ? { activeDelegationTargets: state.activeDelegationTargets }
          : {}),
        activeSidechatsCount: state.activeSidechatsCount ?? 0,
        pendingAttentionCount: state.pendingAttentionCount,
      };
    });
  }

  public computeSessionDerivedState(session: SessionRecord): SessionDerivedStateResult {
    const map = this.computeDerivedStatesForSessions([session]);
    return (
      map.get(session.id) ??
      computeSessionDerivedState({
        status: session.status,
        pendingApprovalsCount: 0,
        pendingDecisionsCount: 0,
        pendingTakeoversCount: 0,
        activeDelegationsCount: 0,
        pendingWakeupsCount: 0,
        nextWakeupAt: null,
        hasUnresolvedError: false,
      })
    );
  }

  /**
   * Computes archive leak-guard counts across a set of sessions (single session + its rollover chain,
   * or all sessions in a Workstream) so archiving never silently orphans live wakeups, pending
   * decisions, or running delegated child sessions.
   */
  public computeArchiveLeakGuardSummary(
    primarySessionId: string,
    seedSessionIds: readonly string[],
  ): SessionArchivePreview {
    const data = this.loadGraphData();
    const chainSessionIds = new Set<string>();
    for (const sid of seedSessionIds) {
      if (!sid) continue;
      for (const id of data.getRolloverChainIds(sid)) {
        chainSessionIds.add(id);
      }
    }
    if (chainSessionIds.size === 0 && primarySessionId) {
      chainSessionIds.add(primarySessionId);
    }

    const delegatedDescendants = data.getDelegatedDescendants(chainSessionIds);
    const activeDelegationIds = new Set<string>();
    const attentionScopeIds = new Set<string>(chainSessionIds);
    let running = false;

    for (const sid of chainSessionIds) {
      const node = data.byId.get(sid);
      if (!node) continue;
      if (RUNNING_STATUSES.has(node.status)) {
        running = true;
      }
      // If a delegated child session is itself inside the workstream session list and still active, count it too
      if (
        node.edgeKind === "delegation" &&
        !node.archived &&
        node.status !== "closed" &&
        node.rolledOverTo === null &&
        ACTIVE_DELEGATED_CHILD_STATUSES.has(node.status)
      ) {
        activeDelegationIds.add(node.id);
      }
      const batchPending = data.openBatchPendingByParent.get(sid);
      if (batchPending) {
        for (const pendingChildId of batchPending) {
          activeDelegationIds.add(pendingChildId);
          const child = data.byId.get(pendingChildId);
          if (child && !child.archived && child.status !== "closed") {
            attentionScopeIds.add(pendingChildId);
          }
        }
      }
      const activeExternals = data.activeExternalByParent.get(sid);
      if (activeExternals) {
        for (const ext of activeExternals) {
          activeDelegationIds.add(`ext:${ext.id}`);
        }
      }
    }

    for (const childId of delegatedDescendants) {
      const child = data.byId.get(childId);
      if (!child || child.archived || child.status === "closed") continue;
      attentionScopeIds.add(childId);
      if (child.rolledOverTo === null && ACTIVE_DELEGATED_CHILD_STATUSES.has(child.status)) {
        activeDelegationIds.add(childId);
      }
    }

    let pendingWakeupsCount = 0;
    for (const sid of chainSessionIds) {
      pendingWakeupsCount += data.wakeupsBySession.get(sid)?.count ?? 0;
    }

    let pendingDecisionsCount = 0;
    let pendingApprovalsCount = 0;
    let pendingTakeoversCount = 0;
    for (const sid of attentionScopeIds) {
      pendingDecisionsCount += data.decisionsBySession.get(sid) ?? 0;
      pendingApprovalsCount += data.approvalsBySession.get(sid) ?? 0;
      pendingTakeoversCount += data.takeoversBySession.get(sid) ?? 0;
    }

    const activeDelegationsCount = activeDelegationIds.size;
    const hasRisks =
      running ||
      pendingWakeupsCount > 0 ||
      pendingDecisionsCount > 0 ||
      pendingApprovalsCount > 0 ||
      pendingTakeoversCount > 0 ||
      activeDelegationsCount > 0;

    return {
      sessionId: primarySessionId,
      chainSessionIds: [...chainSessionIds],
      running,
      pendingWakeupsCount,
      pendingDecisionsCount,
      pendingApprovalsCount,
      pendingTakeoversCount,
      activeDelegationsCount,
      hasRisks,
    };
  }
}
