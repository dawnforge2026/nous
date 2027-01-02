import {
  classifyToolCategory,
  computeTokenQuadrant,
  estimateTokenCostUsd,
  ToolCategorySchema,
  type ExternalDelegationRecord,
  type RolloverChainGeneration,
  type RolloverChainResponse,
  type SessionStatus,
  type TaskTraceAnomaly,
  type TaskTraceBot,
  type TaskTraceEdge,
  type TaskTraceEdgeRound,
  type TaskTraceResponse,
  type TaskTraceSession,
  type TokenQuadrant,
  type ToolCategory,
  type WorkstreamRecord,
} from "@nous/protocol";
import type { OrchestratorContext } from "./context.js";
import {
  addCostCoverageSlice,
  createCostCoverageAccumulator,
  deriveAutoSessionTitle,
  finalizeCostCoverage,
  resolveEffectiveContextWindowTokens,
} from "./helpers.js";
import {
  GuardrailError,
  type BotRecord,
  type NodeRecord,
  type SessionRecord,
} from "./types.js";

export interface TraceServiceDeps {
  getBot(botId: string): BotRecord | null;
  getNode(nodeId: string): NodeRecord | null;
  getSession(sessionId: string): SessionRecord | null;
  getWorkstream(id: string): WorkstreamRecord | null;
  listExternalDelegationsForTrace?(opts: {
    rootSessionIds: string[];
    sessionIds?: string[];
    workstreamId?: string;
  }): ExternalDelegationRecord[];
}

export class TraceService {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: TraceServiceDeps,
  ) {}

  private orderLaneSessions(laneSessions: SessionRecord[]): SessionRecord[] {
    if (laneSessions.length <= 1) return [...laneSessions];
    const byId = new Map(laneSessions.map((s) => [s.id, s]));
    const incoming = new Map<string, number>();
    for (const s of laneSessions) incoming.set(s.id, 0);
    for (const s of laneSessions) {
      const nextId = s.rolledOverTo?.trim();
      if (nextId && nextId !== s.id && byId.has(nextId)) {
        incoming.set(nextId, (incoming.get(nextId) ?? 0) + 1);
      }
    }

    const sortByTime = (a: SessionRecord, b: SessionRecord) =>
      a.createdAt !== b.createdAt ? a.createdAt - b.createdAt : a.id.localeCompare(b.id);

    const heads = laneSessions.filter((s) => (incoming.get(s.id) ?? 0) === 0).sort(sortByTime);
    const ordered: SessionRecord[] = [];
    const visited = new Set<string>();

    const walkFrom = (start: SessionRecord): void => {
      let cur: SessionRecord | undefined = start;
      while (cur && !visited.has(cur.id)) {
        visited.add(cur.id);
        ordered.push(cur);
        const nextId: string | undefined = cur.rolledOverTo?.trim();
        cur = nextId && nextId !== cur.id ? byId.get(nextId) : undefined;
      }
    };

    for (const head of heads) walkFrom(head);
    const remaining = laneSessions.filter((s) => !visited.has(s.id)).sort(sortByTime);
    for (const rem of remaining) walkFrom(rem);
    return ordered;
  }

  /**
   * Returns the complete ordered rollover generation chain (`Gen#1 .. Gen#N`) for any session
   * in a logical lane, enriched with per-generation token quadrants, peak context occupancy,
   * rollover reason, and Continuity Brief.
   */
  public getSessionRolloverChain(sessionId: string): RolloverChainResponse {
    const current = this.deps.getSession(sessionId);
    if (!current) {
      throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${sessionId}`);
    }

    const logicalLaneId = current.logicalLaneId || current.id;
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT * FROM sessions
         WHERE logical_lane_id = ? OR id = ?
         ORDER BY created_at ASC, id ASC`,
      )
      .all(logicalLaneId, logicalLaneId) as Array<Record<string, unknown>>;

    const laneMap = new Map<string, SessionRecord>();
    for (const row of rows) {
      const s = this.ctx.mapSessionRow(row);
      laneMap.set(s.id, s);
    }
    if (!laneMap.has(current.id)) {
      laneMap.set(current.id, current);
    }

    // Cycle-safely pull any linked rollover predecessor/successor if a legacy row lacked logical_lane_id
    const queue = [...laneMap.keys()];
    while (queue.length > 0) {
      const id = queue.shift()!;
      const sess = laneMap.get(id)!;
      const nextId = sess.rolledOverTo?.trim();
      if (nextId && !laneMap.has(nextId)) {
        const nextSess = this.deps.getSession(nextId);
        if (nextSess) {
          laneMap.set(nextSess.id, nextSess);
          queue.push(nextSess.id);
        }
      }
      const prevRows = this.ctx.coreDb.db
        .prepare("SELECT * FROM sessions WHERE rolled_over_to = ?")
        .all(id) as Array<Record<string, unknown>>;
      for (const prevRow of prevRows) {
        const prevSess = this.ctx.mapSessionRow(prevRow);
        if (!laneMap.has(prevSess.id)) {
          laneMap.set(prevSess.id, prevSess);
          queue.push(prevSess.id);
        }
      }
    }

    const ordered = this.orderLaneSessions([...laneMap.values()]);
    const ids = ordered.map((s) => s.id);
    const placeholders = ids.map(() => "?").join(", ");
    const rolloverMetaBySession = new Map<
      string,
      { reason: string | null; continuityBrief: string | null; createdAt: number }
    >();

    if (ids.length > 0) {
      const roRows = this.ctx.coreDb.db
        .prepare(
          `SELECT session_id, payload_json, created_at
           FROM session_events
           WHERE session_id IN (${placeholders}) AND kind = 'session_rolled_over' AND superseded = 0
           ORDER BY seq DESC`,
        )
        .all(...ids) as Array<{ session_id: string; payload_json: string; created_at: number }>;
      for (const r of roRows) {
        if (rolloverMetaBySession.has(r.session_id)) continue;
        try {
          const p = JSON.parse(r.payload_json) as {
            rolloverReason?: unknown;
            reason?: unknown;
            continuityBrief?: unknown;
          };
          const reason =
            typeof p.rolloverReason === "string" && p.rolloverReason.trim().length > 0
              ? p.rolloverReason.trim()
              : typeof p.reason === "string" && p.reason.trim().length > 0
                ? p.reason.trim()
                : null;
          const continuityBrief =
            typeof p.continuityBrief === "string" && p.continuityBrief.trim().length > 0
              ? p.continuityBrief
              : null;
          rolloverMetaBySession.set(r.session_id, {
            reason,
            continuityBrief,
            createdAt: Number(r.created_at),
          });
        } catch {
          rolloverMetaBySession.set(r.session_id, {
            reason: null,
            continuityBrief: null,
            createdAt: Number(r.created_at),
          });
        }
      }
    }

    const generations: RolloverChainGeneration[] = ordered.map((s, idx) => {
      const live = this.ctx.liveStepUsageBySession.get(s.id);
      const unflushedIn = live ? Math.max(0, live.inputTokens - (live.flushedInputTokens ?? 0)) : 0;
      const unflushedCached = live ? Math.max(0, live.cachedTokens - (live.flushedCachedTokens ?? 0)) : 0;
      const unflushedOut = live ? Math.max(0, live.outputTokens - (live.flushedOutputTokens ?? 0)) : 0;
      const tokens = computeTokenQuadrant({
        inputTokens: s.totalInputTokens + unflushedIn,
        cachedTokens: s.totalCachedTokens + unflushedCached,
        outputTokens: s.totalOutputTokens + unflushedOut,
      });
      const basePeak = s.peakContextTokens > 0 ? s.peakContextTokens : Math.max(0, s.lastTurnContextTokens ?? 0);
      const peakContextTokens = Math.max(basePeak, live?.currentContextTokens ?? 0, live?.peakContextTokens ?? 0);
      const roMeta = rolloverMetaBySession.get(s.id);
      return {
        generationIndex: idx + 1,
        sessionId: s.id,
        botId: s.botId,
        nodeId: s.nodeId,
        edgeKind: s.edgeKind === "room_lane" ? "sidechat" : s.edgeKind,
        title: s.title,
        status: s.status,
        provider: s.provider,
        model: s.model,
        turnCount: s.turnCount,
        stepCount: s.stepCount,
        tokens,
        peakContextTokens,
        contextWindowTokens: resolveEffectiveContextWindowTokens(s),
        rolledOverTo: s.rolledOverTo,
        forkedFromSessionId: s.forkedFromSessionId,
        forkedAtTurn: s.forkedAtTurn,
        rolloverReason: roMeta?.reason ?? null,
        continuityBrief: roMeta?.continuityBrief ?? s.continuityBrief ?? null,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        closedAt: roMeta?.createdAt ?? (s.status === "closed" ? s.updatedAt : null),
      };
    });

    return {
      logicalLaneId: ordered[0]?.logicalLaneId || logicalLaneId,
      currentSessionId: current.id,
      latestSessionId: generations[generations.length - 1]?.sessionId ?? current.id,
      rolloverCount: Math.max(0, generations.length - 1),
      generations,
    };
  }

  private resolveEffectiveSessionStatus(sessions: TaskTraceSession[]): SessionStatus {
    const priority: SessionStatus[] = [
      "awaiting_approval",
      "running",
      "checkpointing",
      "interrupted_unknown",
      "paused",
      "idle",
      "closed",
    ];
    for (const p of priority) {
      if (sessions.some((s) => s.status === p)) return p;
    }
    return sessions[sessions.length - 1]?.status ?? "idle";
  }

  private buildTraceForSessions(params: {
    rootSessionId: string;
    workstreamId?: string;
    rootSessionIds?: string[];
    sessions: SessionRecord[];
    includeWorkstreamScope?: boolean;
    now?: number;
  }): TaskTraceResponse {
    const now = params.now ?? Date.now();
    const zeroTokens: TokenQuadrant = {
      grossInput: 0,
      cachedInput: 0,
      uncachedInput: 0,
      output: 0,
      weightedCostUnits: 0,
    };

    const traceExternalDelegations =
      this.deps.listExternalDelegationsForTrace?.({
        rootSessionIds: params.includeWorkstreamScope
          ? [params.rootSessionId, ...(params.rootSessionIds ?? [])]
          : [],
        sessionIds: params.sessions.map((s) => s.id),
        ...(params.includeWorkstreamScope && params.workstreamId
          ? { workstreamId: params.workstreamId }
          : {}),
      }) ?? [];

    if (params.sessions.length === 0) {
      return {
        rootSessionId: params.rootSessionId,
        ...(params.workstreamId ? { workstreamId: params.workstreamId } : {}),
        ...(params.rootSessionIds ? { rootSessionIds: params.rootSessionIds } : {}),
        generatedAt: now,
        summary: {
          botCount: 0,
          sessionCount: 0,
          delegationCount: 0,
          ...(traceExternalDelegations.length > 0
            ? { externalDelegationCount: traceExternalDelegations.length }
            : {}),
          rolloverCount: 0,
          stepCount: 0,
          llmMs: 0,
          toolMs: 0,
          approvalWaitMs: 0,
          tokens: zeroTokens,
        },
        bots: [],
        edges: [],
        anomalies: [],
        externalDelegations: traceExternalDelegations,
      };
    }

    const sessions = [...params.sessions].sort((a, b) =>
      a.createdAt !== b.createdAt ? a.createdAt - b.createdAt : a.id.localeCompare(b.id),
    );
    const sessionById = new Map(sessions.map((s) => [s.id, s]));
    const sessionIds = sessions.map((s) => s.id);
    const placeholders = sessionIds.map(() => "?").join(", ");

    // Assign generationIndex per logical lane using rollover chain ordering
    const sessionsByLane = new Map<string, SessionRecord[]>();
    for (const s of sessions) {
      const laneId = s.logicalLaneId || s.id;
      const list = sessionsByLane.get(laneId) ?? [];
      list.push(s);
      sessionsByLane.set(laneId, list);
    }
    const genIndexBySessionId = new Map<string, number>();
    const orderedLaneSessions = new Map<string, SessionRecord[]>();
    for (const [laneId, laneList] of sessionsByLane) {
      const ordered = this.orderLaneSessions(laneList);
      orderedLaneSessions.set(laneId, ordered);
      ordered.forEach((s, idx) => genIndexBySessionId.set(s.id, idx + 1));
    }

    // Load durable events across all sessions in the trace (skip payload_json on large unused kinds like assistant_final)
    const eventRows = this.ctx.coreDb.db
      .prepare(
        `SELECT session_id, seq, turn_index, kind,
                CASE WHEN kind IN ('tool_call', 'tool_result', 'approval_req', 'approval_res', 'session_rolled_over', 'user_msg', 'child_report', 'error')
                     THEN payload_json ELSE '' END AS payload_json,
                duration_ms, created_at
         FROM session_events
         WHERE session_id IN (${placeholders}) AND superseded = 0
         ORDER BY seq ASC`,
      )
      .all(...sessionIds) as Array<{
      session_id: string;
      seq: number;
      turn_index: number;
      kind: string;
      payload_json: string;
      duration_ms: number | null;
      created_at: number;
    }>;

    const toolMsBySession = new Map<string, number>();
    const approvalWaitMsBySession = new Map<string, number>();
    const pendingApprovalWaitMsBySession = new Map<string, number>();
    const approvalFirstReqTsBySession = new Map<string, number>();
    const pendingApprovalReqs = new Map<
      string,
      { sessionId: string; reqSeq: number; createdAt: number; resolved: boolean }
    >();
    const resolvedApprovalSpansBySession = new Map<
      string,
      Array<{ reqSeq: number; resSeq: number; startTs: number; endTs: number; waitMs: number }>
    >();
    const completedToolSpansBySession = new Map<
      string,
      Array<{ startSeq: number | null; endSeq: number; startTs: number; endTs: number; dur: number }>
    >();
    const toolCallMeta = new Map<string, { category: ToolCategory; name: string; startSeq: number; startTs: number }>();
    const rolloverMetaBySession = new Map<
      string,
      { reason: string | null; continuityBrief: string | null; closedAt: number }
    >();
    const userMsgsBySession = new Map<
      string,
      Array<{ turnIndex: number; text: string; createdAt: number }>
    >();
    const assistantFinalCountBySession = new Map<string, number>();
    const childReportCountByChildSession = new Map<string, number>();
    const sessionsWithErrorEvent = new Set<string>();
    const anomalies: TaskTraceAnomaly[] = [];

    for (const ev of eventRows) {
      const sess = sessionById.get(ev.session_id);
      if (!sess) continue;
      if (ev.kind === "assistant_final") {
        assistantFinalCountBySession.set(
          ev.session_id,
          (assistantFinalCountBySession.get(ev.session_id) ?? 0) + 1,
        );
        continue;
      }
      if (
        ev.kind !== "tool_call" &&
        ev.kind !== "tool_result" &&
        ev.kind !== "approval_req" &&
        ev.kind !== "approval_res" &&
        ev.kind !== "session_rolled_over" &&
        ev.kind !== "user_msg" &&
        ev.kind !== "child_report" &&
        ev.kind !== "error"
      ) {
        continue;
      }

      let payload: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(ev.payload_json);
        if (parsed && typeof parsed === "object") {
          payload = parsed as Record<string, unknown>;
        }
      } catch {
        payload = {};
      }

      if (ev.kind === "tool_call") {
        const callId = typeof payload.callId === "string" ? payload.callId : undefined;
        const name = typeof payload.name === "string" ? payload.name : "tool";
        const parsedCat = ToolCategorySchema.safeParse(payload.toolCategory);
        const category: ToolCategory = parsedCat.success ? parsedCat.data : classifyToolCategory(name);
        if (callId) {
          toolCallMeta.set(`${ev.session_id}::${callId}`, {
            category,
            name,
            startSeq: Number(ev.seq),
            startTs: Number(ev.created_at),
          });
        }
      } else if (ev.kind === "tool_result") {
        const rawDur = ev.duration_ms ?? (typeof payload.durationMs === "number" ? payload.durationMs : 0);
        const dur = Math.max(0, Math.round(Number.isFinite(rawDur) ? rawDur : 0));
        toolMsBySession.set(ev.session_id, (toolMsBySession.get(ev.session_id) ?? 0) + dur);
        const callId = typeof payload.callId === "string" ? payload.callId : undefined;
        const meta = callId ? toolCallMeta.get(`${ev.session_id}::${callId}`) : undefined;
        if (dur > 0) {
          const endTs = Number(ev.created_at);
          const startTs = meta ? Math.min(meta.startTs, endTs - dur) : endTs - dur;
          const spans = completedToolSpansBySession.get(ev.session_id) ?? [];
          spans.push({
            startSeq: meta ? meta.startSeq : null,
            endSeq: Number(ev.seq),
            startTs,
            endTs,
            dur,
          });
          completedToolSpansBySession.set(ev.session_id, spans);
        }
        if (dur >= 120_000) {
          const parsedCat = ToolCategorySchema.safeParse(payload.toolCategory);
          anomalies.push({
            code: "LONG_TOOL_RUN",
            sessionId: ev.session_id,
            botId: sess.botId,
            durationMs: dur,
            toolCategory: parsedCat.success ? parsedCat.data : (meta?.category ?? "other"),
            timestamp: Number(ev.created_at),
          });
        }
      } else if (ev.kind === "approval_req") {
        const approvalId =
          typeof payload.approvalId === "string" && payload.approvalId.trim().length > 0
            ? payload.approvalId.trim()
            : `seq_${ev.seq}`;
        const reqTs =
          typeof payload.createdAt === "number" && Number.isFinite(payload.createdAt)
            ? payload.createdAt
            : Number(ev.created_at);
        pendingApprovalReqs.set(`${ev.session_id}::${approvalId}`, {
          sessionId: ev.session_id,
          reqSeq: Number(ev.seq),
          createdAt: reqTs,
          resolved: false,
        });
        if (!approvalFirstReqTsBySession.has(ev.session_id)) {
          approvalFirstReqTsBySession.set(ev.session_id, reqTs);
        }
      } else if (ev.kind === "approval_res") {
        const approvalId =
          typeof payload.approvalId === "string" && payload.approvalId.trim().length > 0
            ? payload.approvalId.trim()
            : "";
        const resTs =
          typeof payload.resolvedAt === "number" && Number.isFinite(payload.resolvedAt)
            ? payload.resolvedAt
            : Number(ev.created_at);
        const key = `${ev.session_id}::${approvalId}`;
        const req = pendingApprovalReqs.get(key);
        if (req && !req.resolved) {
          req.resolved = true;
          const waitMs = Math.max(0, Math.round(resTs - req.createdAt));
          approvalWaitMsBySession.set(
            ev.session_id,
            (approvalWaitMsBySession.get(ev.session_id) ?? 0) + waitMs,
          );
          const spans = resolvedApprovalSpansBySession.get(ev.session_id) ?? [];
          spans.push({
            reqSeq: req.reqSeq,
            resSeq: Number(ev.seq),
            startTs: req.createdAt,
            endTs: resTs,
            waitMs,
          });
          resolvedApprovalSpansBySession.set(ev.session_id, spans);
        }
      } else if (ev.kind === "session_rolled_over") {
        const reason =
          typeof payload.rolloverReason === "string" && payload.rolloverReason.trim().length > 0
            ? payload.rolloverReason.trim()
            : typeof payload.reason === "string" && payload.reason.trim().length > 0
              ? payload.reason.trim()
              : null;
        const continuityBrief =
          typeof payload.continuityBrief === "string" && payload.continuityBrief.trim().length > 0
            ? payload.continuityBrief
            : null;
        rolloverMetaBySession.set(ev.session_id, {
          reason,
          continuityBrief,
          closedAt: Number(ev.created_at),
        });
      } else if (ev.kind === "user_msg") {
        const text = typeof payload.text === "string" ? payload.text : "";
        const list = userMsgsBySession.get(ev.session_id) ?? [];
        list.push({ turnIndex: Number(ev.turn_index), text, createdAt: Number(ev.created_at) });
        userMsgsBySession.set(ev.session_id, list);
      } else if (ev.kind === "child_report") {
        if (typeof payload.childSessionId === "string" && payload.childSessionId.trim()) {
          const cid = payload.childSessionId.trim();
          childReportCountByChildSession.set(cid, (childReportCountByChildSession.get(cid) ?? 0) + 1);
        }
        if (Array.isArray(payload.reports)) {
          for (const rep of payload.reports) {
            if (rep && typeof rep === "object" && typeof (rep as { childSessionId?: unknown }).childSessionId === "string") {
              const cid = String((rep as { childSessionId: string }).childSessionId).trim();
              if (cid) {
                childReportCountByChildSession.set(
                  cid,
                  (childReportCountByChildSession.get(cid) ?? 0) + 1,
                );
              }
            }
          }
        }
      } else if (ev.kind === "error") {
        sessionsWithErrorEvent.add(ev.session_id);
        const msg =
          typeof payload.message === "string" && payload.message.trim().length > 0
            ? payload.message.trim()
            : typeof payload.code === "string"
              ? payload.code
              : "session_error";
        anomalies.push({
          code: "SESSION_ERROR",
          sessionId: ev.session_id,
          botId: sess.botId,
          message: msg.slice(0, 240),
          timestamp: Number(ev.created_at),
        });
      }
    }

    // Account for still-pending approvals on sessions currently awaiting approval
    for (const req of pendingApprovalReqs.values()) {
      if (req.resolved) continue;
      const sess = sessionById.get(req.sessionId);
      if (sess?.status === "awaiting_approval") {
        const waitMs = Math.max(0, Math.round(now - req.createdAt));
        approvalWaitMsBySession.set(
          req.sessionId,
          (approvalWaitMsBySession.get(req.sessionId) ?? 0) + waitMs,
        );
        pendingApprovalWaitMsBySession.set(
          req.sessionId,
          (pendingApprovalWaitMsBySession.get(req.sessionId) ?? 0) + waitMs,
        );
      }
    }

    // Emit L2_APPROVAL_WAIT anomalies (>= 30s)
    for (const [sid, waitMs] of approvalWaitMsBySession) {
      if (waitMs >= 30_000) {
        const sess = sessionById.get(sid)!;
        anomalies.push({
          code: "L2_APPROVAL_WAIT",
          sessionId: sid,
          botId: sess.botId,
          waitMs,
          ...(approvalFirstReqTsBySession.has(sid) ? { timestamp: approvalFirstReqTsBySession.get(sid) } : {}),
        });
      }
    }

    // Load jobs for wall-clock LLM duration attribution and failed-job anomaly detection
    const jobRows = this.ctx.coreDb.db
      .prepare(
        `SELECT session_id, state, error_text, created_at, finished_at, last_activity_at
         FROM jobs
         WHERE session_id IN (${placeholders})`,
      )
      .all(...sessionIds) as Array<{
      session_id: string;
      state: string;
      error_text: string | null;
      created_at: number;
      finished_at: number | null;
      last_activity_at: number;
    }>;

    const totalJobMsBySession = new Map<string, number>();
    for (const job of jobRows) {
      const isActive =
        job.state === "queued" ||
        job.state === "running" ||
        job.state === "waiting_approval" ||
        job.state === "checkpointing";
      const endMs = job.finished_at ?? (isActive ? now : job.last_activity_at);
      const elapsed = Math.max(0, Math.round(Number(endMs) - Number(job.created_at)));
      totalJobMsBySession.set(job.session_id, (totalJobMsBySession.get(job.session_id) ?? 0) + elapsed);

      if (job.state === "failed" && !sessionsWithErrorEvent.has(job.session_id)) {
        sessionsWithErrorEvent.add(job.session_id);
        const sess = sessionById.get(job.session_id);
        if (sess) {
          anomalies.push({
            code: "SESSION_ERROR",
            sessionId: job.session_id,
            botId: sess.botId,
            message: (job.error_text ?? "job_failed").slice(0, 240),
            timestamp: Number(job.finished_at ?? job.last_activity_at ?? job.created_at),
          });
        }
      }
    }

    // Load pending_child_reports rows for child sessions in this trace (both consumed and unconsumed)
    const pendingReportsByChildSession = new Map<string, number>();
    const reportRows = this.ctx.coreDb.db
      .prepare(
        `SELECT child_session_id, COUNT(*) AS cnt
         FROM pending_child_reports
         WHERE child_session_id IN (${placeholders})
         GROUP BY child_session_id`,
      )
      .all(...sessionIds) as Array<{ child_session_id: string; cnt: number }>;
    for (const r of reportRows) {
      pendingReportsByChildSession.set(String(r.child_session_id), Number(r.cnt));
    }

    // Build per-session trace items (exposing separated persistedTokens & liveTokens alongside combined tokens)
    const traceSessions: TaskTraceSession[] = sessions.map((s) => {
      const live = this.ctx.liveStepUsageBySession.get(s.id);
      const unflushedIn = live ? Math.max(0, live.inputTokens - (live.flushedInputTokens ?? 0)) : 0;
      const unflushedCached = live ? Math.max(0, live.cachedTokens - (live.flushedCachedTokens ?? 0)) : 0;
      const unflushedOut = live ? Math.max(0, live.outputTokens - (live.flushedOutputTokens ?? 0)) : 0;
      const persistedTokens = computeTokenQuadrant({
        inputTokens: s.totalInputTokens,
        cachedTokens: s.totalCachedTokens,
        outputTokens: s.totalOutputTokens,
      });
      const liveTokens = live
        ? computeTokenQuadrant({
            inputTokens: unflushedIn,
            cachedTokens: unflushedCached,
            outputTokens: unflushedOut,
          })
        : undefined;
      const tokens = liveTokens
        ? computeTokenQuadrant({
            inputTokens: persistedTokens.grossInput + liveTokens.grossInput,
            cachedTokens: persistedTokens.cachedInput + liveTokens.cachedInput,
            outputTokens: persistedTokens.output + liveTokens.output,
          })
        : persistedTokens;
      const basePeak = s.peakContextTokens > 0 ? s.peakContextTokens : Math.max(0, s.lastTurnContextTokens ?? 0);
      const peakContextTokens = Math.max(basePeak, live?.currentContextTokens ?? 0, live?.peakContextTokens ?? 0);
      const toolMs = toolMsBySession.get(s.id) ?? 0;
      const approvalWaitMs = approvalWaitMsBySession.get(s.id) ?? 0;
      const totalJobMs = totalJobMsBySession.get(s.id) ?? 0;

      // Avoid double-subtracting approvalWaitMs that is already contained within completed tool durations
      let uncontainedApprovalWaitMs = pendingApprovalWaitMsBySession.get(s.id) ?? 0;
      const resolvedApprovals = resolvedApprovalSpansBySession.get(s.id) ?? [];
      const toolSpans = completedToolSpansBySession.get(s.id) ?? [];
      for (const ap of resolvedApprovals) {
        if (ap.waitMs <= 0) continue;
        const bracketing = toolSpans.filter(
          (sp) =>
            sp.dur > 0 &&
            sp.endSeq > ap.reqSeq &&
            (sp.startSeq !== null
              ? sp.startSeq < ap.resSeq
              : ap.startTs >= sp.startTs && ap.endTs <= sp.endTs),
        );
        if (bracketing.length === 0) {
          uncontainedApprovalWaitMs += ap.waitMs;
          continue;
        }
        const intervals = bracketing
          .map((sp) => [Math.max(ap.startTs, sp.startTs), Math.min(ap.endTs, sp.endTs)] as const)
          .filter(([a, b]) => b > a)
          .sort((x, y) => x[0] - y[0]);
        let overlapMs = 0;
        let curStart = -1;
        let curEnd = -1;
        for (const [a, b] of intervals) {
          if (curEnd < 0) {
            curStart = a;
            curEnd = b;
          } else if (a <= curEnd) {
            curEnd = Math.max(curEnd, b);
          } else {
            overlapMs += curEnd - curStart;
            curStart = a;
            curEnd = b;
          }
        }
        if (curEnd > curStart) {
          overlapMs += curEnd - curStart;
        }
        const maxToolDur = bracketing.reduce((sum, sp) => sum + sp.dur, 0);
        const containedMs = Math.min(ap.waitMs, Math.round(overlapMs), maxToolDur);
        uncontainedApprovalWaitMs += Math.max(0, ap.waitMs - containedMs);
      }

      const llmMs = Math.max(0, totalJobMs - toolMs - uncontainedApprovalWaitMs);
      const roMeta = rolloverMetaBySession.get(s.id);
      const estimatedCostUsd = estimateTokenCostUsd({
        model: s.model,
        uncachedInputTokens: tokens.uncachedInput,
        cachedTokens: tokens.cachedInput,
        outputTokens: tokens.output,
      });

      return {
        sessionId: s.id,
        botId: s.botId,
        nodeId: s.nodeId,
        parentSessionId: s.parentSessionId,
        rootSessionId: s.rootSessionId,
        logicalLaneId: s.logicalLaneId || s.id,
        edgeKind: s.edgeKind === "room_lane" ? "sidechat" : s.edgeKind,
        generationIndex: genIndexBySessionId.get(s.id) ?? 1,
        title: s.title,
        ...(s.stageTag ? { stageTag: s.stageTag } : { stageTag: null }),
        status: s.status,
        provider: s.provider,
        model: s.model,
        turnCount: s.turnCount,
        stepCount: s.stepCount,
        peakContextTokens,
        contextWindowTokens: resolveEffectiveContextWindowTokens(s),
        rolledOverTo: s.rolledOverTo,
        forkedFromSessionId: s.forkedFromSessionId,
        forkedAtTurn: s.forkedAtTurn,
        rolloverReason: roMeta?.reason ?? null,
        continuityBrief: roMeta?.continuityBrief ?? s.continuityBrief ?? null,
        tokens,
        persistedTokens,
        ...(liveTokens ? { liveTokens } : {}),
        estimatedCostUsd,
        llmMs,
        toolMs,
        approvalWaitMs,
        ...(live ? { hasLiveUsage: true } : {}),
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        closedAt: roMeta?.closedAt ?? (s.status === "closed" ? s.updatedAt : null),
      };
    });

    // Aggregate by bot
    const botRecordCache = new Map<string, BotRecord | null>();
    const nodeRecordCache = new Map<string, NodeRecord | null>();
    const sessionsByBot = new Map<string, TaskTraceSession[]>();
    for (const ts of traceSessions) {
      const list = sessionsByBot.get(ts.botId) ?? [];
      list.push(ts);
      sessionsByBot.set(ts.botId, list);
    }

    const rootSess = sessionById.get(params.rootSessionId) ?? sessions[0]!;
    const rootBotId = rootSess.botId;

    const bots: TaskTraceBot[] = [...sessionsByBot.entries()]
      .map(([botId, botSessions]) => {
        const sortedSessions = [...botSessions].sort((a, b) =>
          a.createdAt !== b.createdAt ? a.createdAt - b.createdAt : a.sessionId.localeCompare(b.sessionId),
        );
        let botRec = botRecordCache.get(botId);
        if (botRec === undefined) {
          botRec = this.deps.getBot(botId);
          botRecordCache.set(botId, botRec);
        }
        const latestSession =
          [...sortedSessions].reverse().find((s) => s.status !== "closed") ??
          sortedSessions[sortedSessions.length - 1]!;
        let nodeRec = nodeRecordCache.get(latestSession.nodeId);
        if (nodeRec === undefined) {
          nodeRec = this.deps.getNode(latestSession.nodeId);
          nodeRecordCache.set(latestSession.nodeId, nodeRec);
        }

        let grossInput = 0;
        let cachedInput = 0;
        let uncachedInput = 0;
        let output = 0;
        let weightedCostUnits = 0;
        let stepCount = 0;
        let llmMs = 0;
        let toolMs = 0;
        let approvalWaitMs = 0;
        let rolloverCount = 0;
        const botCostAcc = createCostCoverageAccumulator();

        for (const s of sortedSessions) {
          grossInput += s.tokens.grossInput;
          cachedInput += s.tokens.cachedInput;
          uncachedInput += s.tokens.uncachedInput;
          output += s.tokens.output;
          weightedCostUnits += s.tokens.weightedCostUnits;
          stepCount += s.stepCount;
          llmMs += s.llmMs;
          toolMs += s.toolMs;
          approvalWaitMs += s.approvalWaitMs;
          if (s.edgeKind === "rollover") rolloverCount += 1;
          addCostCoverageSlice(botCostAcc, {
            uncachedInput: s.tokens.uncachedInput,
            cachedInput: s.tokens.cachedInput,
            output: s.tokens.output,
            costUsd: typeof s.estimatedCostUsd === "number" ? s.estimatedCostUsd : null,
            model: s.model,
          });
        }
        const botCost = finalizeCostCoverage(botCostAcc);

        if (rolloverCount >= 2) {
          anomalies.push({
            code: "HIGH_ROLLOVER",
            sessionId: latestSession.sessionId,
            botId,
            rolloverCount,
          });
        }

        return {
          botId,
          name: botRec?.name ?? botId,
          ...(botRec?.slug ? { slug: botRec.slug } : {}),
          nodeId: latestSession.nodeId,
          ...(nodeRec?.name ? { nodeName: nodeRec.name } : {}),
          status: this.resolveEffectiveSessionStatus(sortedSessions),
          sessionCount: sortedSessions.length,
          rolloverCount,
          stepCount,
          llmMs,
          toolMs,
          approvalWaitMs,
          peakContextTokens: latestSession.peakContextTokens,
          contextWindowTokens: latestSession.contextWindowTokens,
          tokens: {
            grossInput,
            cachedInput,
            uncachedInput,
            output,
            weightedCostUnits,
          },
          estimatedCostUsd: botCost.estimatedCostUsd,
          knownCostUsd: botCost.knownCostUsd,
          costCoverageRatio: botCost.costCoverageRatio,
          sessions: sortedSessions,
        };
      })
      .sort((a, b) => {
        if (a.botId === rootBotId && b.botId !== rootBotId) return -1;
        if (b.botId === rootBotId && a.botId !== rootBotId) return 1;
        const aStart = a.sessions[0]?.createdAt ?? 0;
        const bStart = b.sessions[0]?.createdAt ?? 0;
        return aStart !== bStart ? aStart - bStart : a.botId.localeCompare(b.botId);
      });

    // Build delegation edges (excluding same-bot rollovers; counting continuation sessions & follow-up turns)
    const edgeBuckets = new Map<
      string,
      {
        fromBotId: string;
        toBotId: string;
        rounds: TaskTraceEdgeRound[];
        childLaneSessionIds: Set<string>;
      }
    >();

    for (const s of sessions) {
      if (s.edgeKind !== "delegation" || !s.parentSessionId) continue;
      const parent = sessionById.get(s.parentSessionId) ?? this.deps.getSession(s.parentSessionId);
      if (!parent) continue;

      const pairKey = `${parent.botId}->${s.botId}`;
      let bucket = edgeBuckets.get(pairKey);
      if (!bucket) {
        bucket = {
          fromBotId: parent.botId,
          toBotId: s.botId,
          rounds: [],
          childLaneSessionIds: new Set<string>(),
        };
        edgeBuckets.set(pairKey, bucket);
      }

      const laneId = s.logicalLaneId || s.id;
      const laneSessions = orderedLaneSessions.get(laneId) ?? [s];
      for (const ls of laneSessions) {
        bucket.childLaneSessionIds.add(ls.id);
      }

      const laneTurns: Array<{
        sessionId: string;
        status: SessionStatus;
        title: string | null;
        createdAt: number;
      }> = [];
      for (const ls of laneSessions) {
        const msgs = userMsgsBySession.get(ls.id) ?? [];
        for (const msg of msgs) {
          laneTurns.push({
            sessionId: ls.id,
            status: ls.status,
            title: deriveAutoSessionTitle(msg.text, 64) ?? ls.title,
            createdAt: msg.createdAt,
          });
        }
      }

      if (laneTurns.length > 0) {
        for (const turn of laneTurns) {
          const isContinuation = bucket.rounds.length > 0;
          bucket.rounds.push({
            roundIndex: bucket.rounds.length + 1,
            sessionId: turn.sessionId,
            fromSessionId: s.parentSessionId,
            title: turn.title,
            isContinuation,
            createdAt: turn.createdAt,
            status: turn.status,
          });
        }
      } else {
        const isContinuation = bucket.rounds.length > 0;
        bucket.rounds.push({
          roundIndex: bucket.rounds.length + 1,
          sessionId: s.id,
          fromSessionId: s.parentSessionId,
          title: s.title,
          isContinuation,
          createdAt: s.createdAt,
          status: s.status,
        });
      }
    }

    const edges: TaskTraceEdge[] = [...edgeBuckets.values()].map((b) => {
      let pendingReports = 0;
      let childReportEvents = 0;
      let assistantFinals = 0;
      for (const cid of b.childLaneSessionIds) {
        pendingReports += pendingReportsByChildSession.get(cid) ?? 0;
        childReportEvents += childReportCountByChildSession.get(cid) ?? 0;
        assistantFinals += assistantFinalCountBySession.get(cid) ?? 0;
      }
      const explicitReports = Math.max(pendingReports, childReportEvents);
      const reportCount = explicitReports > 0 ? explicitReports : assistantFinals;
      return {
        fromBotId: b.fromBotId,
        toBotId: b.toBotId,
        kind: "delegation" as const,
        roundCount: b.rounds.length,
        reportCount,
        rounds: b.rounds,
      };
    });

    // Build distinct fork edges for edgeKind === "fork" (never counted as delegations or rollovers)
    const forkEdgeBuckets = new Map<
      string,
      {
        fromBotId: string;
        toBotId: string;
        rounds: TaskTraceEdgeRound[];
      }
    >();
    for (const s of sessions) {
      if (s.edgeKind !== "fork") continue;
      const sourceId = s.forkedFromSessionId ?? s.parentSessionId;
      if (!sourceId) continue;
      const sourceSess = sessionById.get(sourceId) ?? this.deps.getSession(sourceId);
      if (!sourceSess) continue;
      const pairKey = `${sourceSess.botId}=>${s.botId}`;
      let bucket = forkEdgeBuckets.get(pairKey);
      if (!bucket) {
        bucket = {
          fromBotId: sourceSess.botId,
          toBotId: s.botId,
          rounds: [],
        };
        forkEdgeBuckets.set(pairKey, bucket);
      }
      bucket.rounds.push({
        roundIndex: bucket.rounds.length + 1,
        sessionId: s.id,
        fromSessionId: sourceId,
        title: s.title,
        isContinuation: false,
        forkedAtTurn: s.forkedAtTurn,
        createdAt: s.createdAt,
        status: s.status,
      });
    }
    for (const fb of forkEdgeBuckets.values()) {
      edges.push({
        fromBotId: fb.fromBotId,
        toBotId: fb.toBotId,
        kind: "fork" as const,
        roundCount: fb.rounds.length,
        reportCount: 0,
        rounds: fb.rounds,
      });
    }

    // Summary rollups
    let totalGross = 0;
    let totalCached = 0;
    let totalUncached = 0;
    let totalOutput = 0;
    let totalWeighted = 0;
    let totalSteps = 0;
    let totalLlmMs = 0;
    let totalToolMs = 0;
    let totalApprovalWaitMs = 0;
    let totalRollovers = 0;
    const summaryCostAcc = createCostCoverageAccumulator();

    for (const s of traceSessions) {
      totalGross += s.tokens.grossInput;
      totalCached += s.tokens.cachedInput;
      totalUncached += s.tokens.uncachedInput;
      totalOutput += s.tokens.output;
      totalWeighted += s.tokens.weightedCostUnits;
      totalSteps += s.stepCount;
      totalLlmMs += s.llmMs;
      totalToolMs += s.toolMs;
      totalApprovalWaitMs += s.approvalWaitMs;
      if (s.edgeKind === "rollover") totalRollovers += 1;
      addCostCoverageSlice(summaryCostAcc, {
        uncachedInput: s.tokens.uncachedInput,
        cachedInput: s.tokens.cachedInput,
        output: s.tokens.output,
        costUsd: typeof s.estimatedCostUsd === "number" ? s.estimatedCostUsd : null,
        model: s.model,
      });
    }
    const summaryCost = finalizeCostCoverage(summaryCostAcc);

    const delegationCount = edges
      .filter((e) => e.kind === "delegation")
      .reduce((sum, e) => sum + e.roundCount, 0);

    return {
      rootSessionId: params.rootSessionId,
      ...(params.workstreamId ? { workstreamId: params.workstreamId } : {}),
      ...(params.rootSessionIds ? { rootSessionIds: params.rootSessionIds } : {}),
      generatedAt: now,
      summary: {
        botCount: bots.length,
        sessionCount: traceSessions.length,
        delegationCount,
        ...(traceExternalDelegations.length > 0
          ? { externalDelegationCount: traceExternalDelegations.length }
          : {}),
        rolloverCount: totalRollovers,
        stepCount: totalSteps,
        llmMs: totalLlmMs,
        toolMs: totalToolMs,
        approvalWaitMs: totalApprovalWaitMs,
        tokens: {
          grossInput: totalGross,
          cachedInput: totalCached,
          uncachedInput: totalUncached,
          output: totalOutput,
          weightedCostUnits: totalWeighted,
        },
        estimatedCostUsd: summaryCost.estimatedCostUsd,
        knownCostUsd: summaryCost.knownCostUsd,
        costCoverageRatio: summaryCost.costCoverageRatio,
      },
      bots,
      edges,
      anomalies,
      externalDelegations: traceExternalDelegations,
    };
  }

  /**
   * Full-tree multi-bot collaboration & FinOps trace for a task tree.
   * Accepts any session ID (root, delegated child, or rollover generation) and resolves its root tree.
   */
  public getTaskTrace(rootSessionId: string): TaskTraceResponse {
    const seed = this.deps.getSession(rootSessionId);
    if (!seed) {
      throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${rootSessionId}`);
    }
    if (seed.edgeKind === "sidechat" || seed.edgeKind === "room_lane") {
      const laneId = seed.logicalLaneId || seed.id;
      const rows = this.ctx.coreDb.db
        .prepare(
          `SELECT * FROM sessions
           WHERE id = ? OR logical_lane_id = ? OR parent_session_id = ?
           ORDER BY created_at ASC, id ASC`,
        )
        .all(seed.id, laneId, seed.id) as Array<Record<string, unknown>>;
      const sessions = rows
        .map((r) => this.ctx.mapSessionRow(r))
        .filter((s) => s.id === seed.id || s.edgeKind === "rollover" || s.edgeKind === "delegation");
      return this.buildTraceForSessions({
        rootSessionId: seed.id,
        workstreamId: seed.workstreamId ?? undefined,
        sessions,
        includeWorkstreamScope: false,
      });
    }
    const resolvedRootId = seed.rootSessionId;
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT * FROM sessions
         WHERE root_session_id = ? AND edge_kind != 'sidechat'
         ORDER BY created_at ASC, id ASC`,
      )
      .all(resolvedRootId) as Array<Record<string, unknown>>;
    const sessions = rows.map((r) => this.ctx.mapSessionRow(r));
    return this.buildTraceForSessions({
      rootSessionId: resolvedRootId,
      workstreamId: seed.workstreamId ?? undefined,
      sessions,
      includeWorkstreamScope: false,
    });
  }

  /**
   * Aggregates all sessions (and their full root trees) belonging to a Workstream into
   * the exact same `TaskTraceResponse` shape so collaboration graph & FinOps Sankey reuse zero-effort.
   */
  public getWorkstreamTrace(workstreamId: string): TaskTraceResponse {
    const ws = this.deps.getWorkstream(workstreamId);
    if (!ws) {
      throw new GuardrailError("WORKSTREAM_NOT_FOUND", `Unknown workstream: ${workstreamId}`);
    }
    const rootRows = this.ctx.coreDb.db
      .prepare(
        `SELECT DISTINCT root_session_id
         FROM sessions
         WHERE workstream_id = ? AND edge_kind != 'sidechat'
         ORDER BY created_at ASC`,
      )
      .all(ws.id) as Array<{ root_session_id: string }>;
    const rootIds = rootRows.map((r) => String(r.root_session_id));

    let sessions: SessionRecord[] = [];
    if (rootIds.length > 0) {
      const placeholders = rootIds.map(() => "?").join(", ");
      const rows = this.ctx.coreDb.db
        .prepare(
          `SELECT * FROM sessions
           WHERE (workstream_id = ? OR root_session_id IN (${placeholders}))
             AND edge_kind != 'sidechat'
           ORDER BY created_at ASC, id ASC`,
        )
        .all(ws.id, ...rootIds) as Array<Record<string, unknown>>;
      const dedup = new Map<string, SessionRecord>();
      for (const row of rows) {
        const mapped = this.ctx.mapSessionRow(row);
        dedup.set(mapped.id, mapped);
      }
      sessions = [...dedup.values()];
    }

    return this.buildTraceForSessions({
      rootSessionId: rootIds[0] ?? ws.id,
      workstreamId: ws.id,
      rootSessionIds: rootIds,
      sessions,
      includeWorkstreamScope: true,
    });
  }
}
