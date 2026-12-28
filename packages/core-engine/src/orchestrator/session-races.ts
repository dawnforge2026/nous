import { randomInt, randomUUID } from "node:crypto";
import {
  computeTokenQuadrant,
  type EffortLevel,
  type SessionRaceIsolationMode,
  type SessionRaceLaneRecord,
  type SessionRaceLaneStatus,
  type SessionRaceRecord,
  type SessionRaceStatus,
} from "@nous/protocol";
import type { OrchestratorContext } from "./context.js";
import { GuardrailError, type BotRecord, type SessionRecord } from "./types.js";

const BLIND_ALIAS_LETTERS = ["A", "B", "C", "D", "E", "F", "G", "H"] as const;

export function generateRandomizedBlindAliases(count: number): string[] {
  const safeCount = Math.max(0, Math.min(BLIND_ALIAS_LETTERS.length, Math.trunc(count)));
  const pool = BLIND_ALIAS_LETTERS.slice(0, safeCount).map((ch) => `Candidate ${ch}`);
  // Fisher-Yates shuffle with cryptographically uniform randomInt
  for (let i = pool.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    const tmp = pool[i]!;
    pool[i] = pool[j]!;
    pool[j] = tmp;
  }
  return pool;
}

export interface CreateRaceLaneInput {
  laneId: string;
  laneIndex: number;
  label: string;
  blindAlias?: string;
  botId: string;
  nodeId: string;
  sessionId: string;
  provider: string;
  model: string;
  effort: EffortLevel;
  worktreeId?: string | null;
  worktreePath?: string | null;
  branchName?: string | null;
  status?: SessionRaceLaneStatus;
}

export interface CreateRaceParams {
  id?: string;
  title: string;
  initialPrompt: string;
  sourceSessionId?: string | null;
  sourceTurnIndex?: number | null;
  parentSessionId?: string | null;
  workstreamId?: string | null;
  projectId?: string | null;
  isolationMode: SessionRaceIsolationMode;
  blindMode?: boolean;
  lanes: CreateRaceLaneInput[];
}

export interface ListRacesFilter {
  parentSessionId?: string;
  workstreamId?: string;
  status?: SessionRaceStatus | "all";
  limit?: number;
}

export interface SessionRaceServiceDeps {
  getBot(botId: string): BotRecord | null;
  getSession(sessionId: string): SessionRecord | null;
  attachDerivedStates(sessions: SessionRecord[]): SessionRecord[];
}

interface RawRaceRow {
  id: string;
  title: string;
  initial_prompt: string;
  source_session_id: string | null;
  source_turn_index: number | null;
  parent_session_id: string | null;
  workstream_id: string | null;
  project_id: string | null;
  isolation_mode: string;
  blind_mode: number;
  blind_revealed_at: number | null;
  status: string;
  winner_lane_id: string | null;
  winner_session_id: string | null;
  created_at: number;
  updated_at: number;
}

interface RawRaceLaneRow {
  race_id: string;
  lane_id: string;
  lane_index: number;
  label: string;
  blind_alias: string;
  bot_id: string;
  node_id: string;
  session_id: string;
  provider: string;
  model: string;
  effort: string;
  worktree_id: string | null;
  worktree_path: string | null;
  branch_name: string | null;
  status: string;
  eliminated_at: number | null;
  eliminated_reason: string | null;
  created_at: number;
}

function isRunningSessionStatus(status: string | undefined): boolean {
  return (
    status === "running" ||
    status === "awaiting_approval" ||
    status === "checkpointing" ||
    status === "paused"
  );
}

export class SessionRaceService {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: SessionRaceServiceDeps,
  ) {}

  public createRace(params: CreateRaceParams): SessionRaceRecord {
    const id = params.id?.trim() || `race_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const now = Date.now();
    const aliases = generateRandomizedBlindAliases(params.lanes.length);

    this.ctx.coreDb.transaction(() => {
      this.ctx.coreDb.db
        .prepare(
          `INSERT INTO session_races (
            id, title, initial_prompt, source_session_id, source_turn_index,
            parent_session_id, workstream_id, project_id, isolation_mode,
            blind_mode, blind_revealed_at, status, winner_lane_id, winner_session_id,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'running', NULL, NULL, ?, ?)`,
        )
        .run(
          id,
          params.title.trim().slice(0, 200) || "Race",
          params.initialPrompt,
          params.sourceSessionId ?? null,
          params.sourceTurnIndex ?? null,
          params.parentSessionId ?? null,
          params.workstreamId ?? null,
          params.projectId ?? null,
          params.isolationMode,
          params.blindMode ? 1 : 0,
          now,
          now,
        );

      const insLane = this.ctx.coreDb.db.prepare(
        `INSERT INTO session_race_lanes (
          race_id, lane_id, lane_index, label, blind_alias,
          bot_id, node_id, session_id, provider, model, effort,
          worktree_id, worktree_path, branch_name, status,
          eliminated_at, eliminated_reason, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
      );
      const updSession = this.ctx.coreDb.db.prepare(
        `UPDATE sessions SET race_id = ?, race_lane_id = ?, updated_at = ? WHERE id = ?`,
      );

      params.lanes.forEach((lane, idx) => {
        const alias = lane.blindAlias?.trim() || aliases[idx] || `Candidate ${idx + 1}`;
        insLane.run(
          id,
          lane.laneId,
          lane.laneIndex,
          lane.label,
          alias,
          lane.botId,
          lane.nodeId,
          lane.sessionId,
          lane.provider,
          lane.model,
          lane.effort,
          lane.worktreeId ?? null,
          lane.worktreePath ?? null,
          lane.branchName ?? null,
          lane.status ?? "active",
          now,
        );
        updSession.run(id, lane.laneId, now, lane.sessionId);
      });
    });

    return this.getRace(id)!;
  }

  public getRace(raceId: string): SessionRaceRecord | null {
    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM session_races WHERE id = ?")
      .get(raceId) as unknown as RawRaceRow | undefined;
    if (!row) return null;
    return this.hydrateRaceRows([row])[0] ?? null;
  }

  public getRaceBySessionId(sessionId: string): SessionRaceRecord | null {
    const lane = this.ctx.coreDb.db
      .prepare("SELECT race_id FROM session_race_lanes WHERE session_id = ? LIMIT 1")
      .get(sessionId) as { race_id: string } | undefined;
    if (!lane) return null;
    return this.getRace(lane.race_id);
  }

  public listRaces(filter?: ListRacesFilter): SessionRaceRecord[] {
    const conds: string[] = [];
    const args: Array<string | number> = [];
    if (filter?.parentSessionId) {
      conds.push("parent_session_id = ?");
      args.push(filter.parentSessionId);
    }
    if (filter?.workstreamId) {
      conds.push("workstream_id = ?");
      args.push(filter.workstreamId);
    }
    if (filter?.status && filter.status !== "all") {
      conds.push("status = ?");
      args.push(filter.status);
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(200, Math.trunc(filter?.limit ?? 50)));
    const rows = this.ctx.coreDb.db
      .prepare(`SELECT * FROM session_races ${where} ORDER BY updated_at DESC, created_at DESC LIMIT ?`)
      .all(...args, limit) as unknown as RawRaceRow[];
    return this.hydrateRaceRows(rows);
  }

  public markLaneEliminated(
    raceId: string,
    laneId: string,
    reason?: string | null,
  ): SessionRaceRecord {
    const now = Date.now();
    this.ctx.coreDb.transaction(() => {
      const race = this.ctx.coreDb.db
        .prepare("SELECT id, status FROM session_races WHERE id = ?")
        .get(raceId) as { id: string; status: string } | undefined;
      if (!race) {
        throw new GuardrailError("RACE_NOT_FOUND", `Unknown race: ${raceId}`);
      }
      const lane = this.ctx.coreDb.db
        .prepare("SELECT lane_id, status FROM session_race_lanes WHERE race_id = ? AND lane_id = ?")
        .get(raceId, laneId) as { lane_id: string; status: string } | undefined;
      if (!lane) {
        throw new GuardrailError("RACE_LANE_NOT_FOUND", `Unknown lane "${laneId}" in race "${raceId}"`);
      }
      this.ctx.coreDb.db
        .prepare(
          `UPDATE session_race_lanes
           SET status = 'eliminated', eliminated_at = ?, eliminated_reason = ?
           WHERE race_id = ? AND lane_id = ?`,
        )
        .run(now, reason?.trim() || null, raceId, laneId);
      this.ctx.coreDb.db
        .prepare("UPDATE session_races SET updated_at = ? WHERE id = ?")
        .run(now, raceId);
    });
    return this.recomputeRaceStatus(raceId)!;
  }

  public markLaneFailed(
    raceId: string,
    laneId: string,
    reason?: string | null,
  ): SessionRaceRecord | null {
    const now = Date.now();
    const existing = this.ctx.coreDb.db
      .prepare("SELECT lane_id, status FROM session_race_lanes WHERE race_id = ? AND lane_id = ?")
      .get(raceId, laneId) as { lane_id: string; status: string } | undefined;
    if (!existing || existing.status === "eliminated" || existing.status === "winner") {
      return this.getRace(raceId);
    }
    this.ctx.coreDb.transaction(() => {
      this.ctx.coreDb.db
        .prepare(
          `UPDATE session_race_lanes
           SET status = 'failed', eliminated_reason = COALESCE(?, eliminated_reason)
           WHERE race_id = ? AND lane_id = ?`,
        )
        .run(reason?.trim() || null, raceId, laneId);
      this.ctx.coreDb.db
        .prepare("UPDATE session_races SET updated_at = ? WHERE id = ?")
        .run(now, raceId);
    });
    return this.recomputeRaceStatus(raceId);
  }

  public revealRaceBlindMode(raceId: string): SessionRaceRecord {
    const now = Date.now();
    const race = this.ctx.coreDb.db
      .prepare("SELECT id, blind_revealed_at FROM session_races WHERE id = ?")
      .get(raceId) as { id: string; blind_revealed_at: number | null } | undefined;
    if (!race) {
      throw new GuardrailError("RACE_NOT_FOUND", `Unknown race: ${raceId}`);
    }
    if (race.blind_revealed_at === null) {
      this.ctx.coreDb.db
        .prepare("UPDATE session_races SET blind_revealed_at = ?, updated_at = ? WHERE id = ?")
        .run(now, now, raceId);
    }
    return this.getRace(raceId)!;
  }

  public selectRaceWinner(
    raceId: string,
    laneId: string,
    opts?: { revealBlind?: boolean },
  ): SessionRaceRecord {
    const now = Date.now();
    const revealBlind = opts?.revealBlind !== false;
    this.ctx.coreDb.transaction(() => {
      const race = this.ctx.coreDb.db
        .prepare("SELECT id, blind_revealed_at FROM session_races WHERE id = ?")
        .get(raceId) as { id: string; blind_revealed_at: number | null } | undefined;
      if (!race) {
        throw new GuardrailError("RACE_NOT_FOUND", `Unknown race: ${raceId}`);
      }
      const lane = this.ctx.coreDb.db
        .prepare("SELECT lane_id, session_id FROM session_race_lanes WHERE race_id = ? AND lane_id = ?")
        .get(raceId, laneId) as { lane_id: string; session_id: string } | undefined;
      if (!lane) {
        throw new GuardrailError("RACE_LANE_NOT_FOUND", `Unknown lane "${laneId}" in race "${raceId}"`);
      }

      // Reset any previous winner lane back to active before setting new winner
      this.ctx.coreDb.db
        .prepare(
          `UPDATE session_race_lanes
           SET status = 'active'
           WHERE race_id = ? AND status = 'winner' AND lane_id != ?`,
        )
        .run(raceId, laneId);
      this.ctx.coreDb.db
        .prepare(
          `UPDATE session_race_lanes
           SET status = 'winner', eliminated_at = NULL
           WHERE race_id = ? AND lane_id = ?`,
        )
        .run(raceId, laneId);

      const nextRevealedAt = revealBlind
        ? (race.blind_revealed_at ?? now)
        : race.blind_revealed_at;
      this.ctx.coreDb.db
        .prepare(
          `UPDATE session_races
           SET status = 'decided',
               winner_lane_id = ?,
               winner_session_id = ?,
               blind_revealed_at = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(lane.lane_id, lane.session_id, nextRevealedAt, now, raceId);
    });
    return this.getRace(raceId)!;
  }

  public updateRaceStatus(raceId: string, status: SessionRaceStatus): SessionRaceRecord | null {
    const now = Date.now();
    const info = this.ctx.coreDb.db
      .prepare("UPDATE session_races SET status = ?, updated_at = ? WHERE id = ?")
      .run(status, now, raceId);
    if (!info.changes) return null;
    return this.getRace(raceId);
  }

  public recomputeRaceStatus(raceId: string): SessionRaceRecord | null {
    const race = this.getRace(raceId);
    if (!race) return null;
    if (race.status === "decided" || race.status === "archived") {
      return race;
    }

    const activeLanes = race.lanes.filter((l) => l.status === "active");
    const anyStillRunning = activeLanes.some((l) => isRunningSessionStatus(l.sessionStatus));
    const nextStatus: SessionRaceStatus = anyStillRunning ? "running" : "completed";
    if (nextStatus !== race.status) {
      const now = Date.now();
      this.ctx.coreDb.db
        .prepare("UPDATE session_races SET status = ?, updated_at = ? WHERE id = ?")
        .run(nextStatus, now, raceId);
      return this.getRace(raceId);
    }
    return race;
  }

  public deleteRace(raceId: string): boolean {
    let deleted = false;
    this.ctx.coreDb.transaction(() => {
      this.ctx.coreDb.db
        .prepare("UPDATE sessions SET race_id = NULL, race_lane_id = NULL WHERE race_id = ?")
        .run(raceId);
      const info = this.ctx.coreDb.db
        .prepare("DELETE FROM session_races WHERE id = ?")
        .run(raceId);
      deleted = Number(info.changes ?? 0) > 0;
    });
    return deleted;
  }

  private hydrateRaceRows(raceRows: RawRaceRow[]): SessionRaceRecord[] {
    if (raceRows.length === 0) return [];
    const raceIds = raceRows.map((r) => r.id);
    const placeholders = raceIds.map(() => "?").join(", ");
    const laneRows = this.ctx.coreDb.db
      .prepare(
        `SELECT * FROM session_race_lanes
         WHERE race_id IN (${placeholders})
         ORDER BY lane_index ASC, created_at ASC`,
      )
      .all(...raceIds) as unknown as RawRaceLaneRow[];

    const sessionIds = [...new Set(laneRows.map((l) => l.session_id))];
    const rawSessions: SessionRecord[] = [];
    for (const sid of sessionIds) {
      const s = this.deps.getSession(sid);
      if (s) rawSessions.push(s);
    }
    const enrichedSessions = this.deps.attachDerivedStates(rawSessions);
    const sessionById = new Map(enrichedSessions.map((s) => [s.id, s]));

    // Batch query pending approvals, error counts, and latest checkpoint/assistant/tool previews per session
    const pendingApprovalsBySession = new Map<string, number>();
    const errorCountBySession = new Map<string, number>();
    const latestStepBySession = new Map<string, string>();
    const finalResponseBySession = new Map<string, string>();
    const checkpointStatsBySession = new Map<
      string,
      { filesChanged: number; additions: number; deletions: number }
    >();
    const elapsedBySession = new Map<string, number>();

    if (sessionIds.length > 0) {
      const sPlaceholders = sessionIds.map(() => "?").join(", ");
      const approvalRows = this.ctx.coreDb.db
        .prepare(
          `SELECT session_id, COUNT(*) AS cnt
           FROM approval_requests
           WHERE session_id IN (${sPlaceholders}) AND status = 'pending'
           GROUP BY session_id`,
        )
        .all(...sessionIds) as Array<{ session_id: string; cnt: number }>;
      for (const r of approvalRows) {
        pendingApprovalsBySession.set(r.session_id, Number(r.cnt));
      }

      const errorRows = this.ctx.coreDb.db
        .prepare(
          `SELECT session_id, COUNT(*) AS cnt
           FROM session_events
           WHERE session_id IN (${sPlaceholders}) AND superseded = 0 AND kind = 'error'
           GROUP BY session_id`,
        )
        .all(...sessionIds) as Array<{ session_id: string; cnt: number }>;
      for (const r of errorRows) {
        errorCountBySession.set(r.session_id, Number(r.cnt));
      }

      // Latest jobs duration / start time per session
      const jobRows = this.ctx.coreDb.db
        .prepare(
          `SELECT session_id, MIN(created_at) AS first_created, MAX(finished_at) AS last_finished,
                  SUM(CASE WHEN state IN ('queued','running','waiting_approval','checkpointing') THEN 1 ELSE 0 END) AS active_cnt
           FROM jobs
           WHERE session_id IN (${sPlaceholders})
           GROUP BY session_id`,
        )
        .all(...sessionIds) as Array<{
          session_id: string;
          first_created: number | null;
          last_finished: number | null;
          active_cnt: number;
        }>;
      const now = Date.now();
      for (const j of jobRows) {
        if (typeof j.first_created === "number" && j.first_created > 0) {
          const endMs =
            Number(j.active_cnt) > 0 || !j.last_finished ? now : Number(j.last_finished);
          elapsedBySession.set(j.session_id, Math.max(0, endMs - Number(j.first_created)));
        }
      }

      // Fetch recent relevant events per session for latestStepPreview, finalResponsePreview, checkpoint stats
      const recentEventStmt = this.ctx.coreDb.db.prepare(
        `SELECT kind, payload_json
         FROM session_events
         WHERE session_id = ? AND superseded = 0 AND kind IN ('tool_call', 'assistant_final', 'checkpoint', 'error')
         ORDER BY seq DESC
         LIMIT 25`,
      );
      for (const sid of sessionIds) {
        const evs = recentEventStmt.all(sid) as Array<{ kind: string; payload_json: string }>;
        for (const ev of evs) {
          let payload: Record<string, unknown> | null = null;
          try {
            const parsed = JSON.parse(ev.payload_json);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              payload = parsed as Record<string, unknown>;
            }
          } catch {
            payload = null;
          }
          if (!payload) continue;

          if (!finalResponseBySession.has(sid) && ev.kind === "assistant_final") {
            const txt = typeof payload.finalText === "string" ? payload.finalText.trim() : "";
            if (txt) {
              finalResponseBySession.set(sid, txt.slice(0, 600));
            }
          }
          if (!latestStepBySession.has(sid)) {
            if (ev.kind === "assistant_final" && typeof payload.finalText === "string") {
              const line = payload.finalText.replace(/\s+/g, " ").trim().slice(0, 140);
              if (line) latestStepBySession.set(sid, line);
            } else if (ev.kind === "tool_call" && typeof payload.name === "string") {
              latestStepBySession.set(sid, `Running ${payload.name}`.slice(0, 140));
            } else if (ev.kind === "error" && typeof payload.message === "string") {
              latestStepBySession.set(sid, `Error: ${payload.message.replace(/\s+/g, " ").trim()}`.slice(0, 140));
            }
          }
          if (!checkpointStatsBySession.has(sid) && ev.kind === "checkpoint") {
            const fc = typeof payload.filesChanged === "number" ? payload.filesChanged : null;
            if (fc !== null) {
              checkpointStatsBySession.set(sid, {
                filesChanged: Math.max(0, Math.trunc(fc)),
                additions:
                  typeof payload.additions === "number" ? Math.max(0, Math.trunc(payload.additions)) : 0,
                deletions:
                  typeof payload.deletions === "number" ? Math.max(0, Math.trunc(payload.deletions)) : 0,
              });
            }
          }
        }
      }
    }

    const lanesByRaceId = new Map<string, SessionRaceLaneRecord[]>();
    for (const l of laneRows) {
      const sess = sessionById.get(l.session_id);
      const bot = this.deps.getBot(l.bot_id);
      const liveUsage = this.ctx.liveStepUsageBySession.get(l.session_id);
      const inputTokens =
        (sess?.totalInputTokens ?? 0) +
        Math.max(0, (liveUsage?.inputTokens ?? 0) - (liveUsage?.flushedInputTokens ?? 0));
      const cachedTokens =
        (sess?.totalCachedTokens ?? 0) +
        Math.max(0, (liveUsage?.cachedTokens ?? 0) - (liveUsage?.flushedCachedTokens ?? 0));
      const outputTokens =
        (sess?.totalOutputTokens ?? 0) +
        Math.max(0, (liveUsage?.outputTokens ?? 0) - (liveUsage?.flushedOutputTokens ?? 0));
      const quadrant = computeTokenQuadrant({
        inputTokens,
        cachedTokens,
        outputTokens,
      });
      const cp = checkpointStatsBySession.get(l.session_id);
      const laneRecord: SessionRaceLaneRecord = {
        raceId: l.race_id,
        laneId: l.lane_id,
        laneIndex: Number(l.lane_index),
        label: l.label,
        blindAlias: l.blind_alias,
        botId: l.bot_id,
        botName: bot?.name ?? l.bot_id,
        nodeId: l.node_id,
        sessionId: l.session_id,
        provider: l.provider,
        model: l.model,
        effort: l.effort as EffortLevel,
        worktreeId: l.worktree_id,
        worktreePath: l.worktree_path,
        branchName: l.branch_name,
        status: l.status as SessionRaceLaneStatus,
        eliminatedAt: l.eliminated_at !== null ? Number(l.eliminated_at) : null,
        eliminatedReason: l.eliminated_reason,
        createdAt: Number(l.created_at),
        sessionStatus: sess?.status,
        derivedState: sess?.derivedState,
        turnCount: sess?.turnCount ?? 0,
        stepCount: sess?.stepCount ?? 0,
        elapsedMs:
          elapsedBySession.get(l.session_id) ??
          (sess ? Math.max(0, sess.updatedAt - sess.createdAt) : 0),
        totalInputTokens: quadrant.grossInput,
        totalCachedTokens: quadrant.cachedInput,
        totalOutputTokens: quadrant.output,
        weightedCostUnits: quadrant.weightedCostUnits,
        pendingApprovalsCount: pendingApprovalsBySession.get(l.session_id) ?? 0,
        errorCount: errorCountBySession.get(l.session_id) ?? 0,
        filesChanged: cp?.filesChanged ?? null,
        additions: cp?.additions ?? null,
        deletions: cp?.deletions ?? null,
        latestStepPreview: latestStepBySession.get(l.session_id) ?? sess?.lastMessagePreview ?? null,
        finalResponsePreview: finalResponseBySession.get(l.session_id) ?? null,
        lastMessagePreview: sess?.lastMessagePreview ?? null,
      };
      const list = lanesByRaceId.get(l.race_id) ?? [];
      list.push(laneRecord);
      lanesByRaceId.set(l.race_id, list);
    }

    return raceRows.map((row) => {
      const lanes = lanesByRaceId.get(row.id) ?? [];
      const pendingApprovalsCount = lanes.reduce(
        (acc, l) => acc + (l.pendingApprovalsCount ?? 0),
        0,
      );
      return {
        id: row.id,
        title: row.title,
        initialPrompt: row.initial_prompt,
        sourceSessionId: row.source_session_id,
        sourceTurnIndex: row.source_turn_index !== null ? Number(row.source_turn_index) : null,
        parentSessionId: row.parent_session_id,
        workstreamId: row.workstream_id,
        projectId: row.project_id,
        isolationMode: row.isolation_mode as SessionRaceIsolationMode,
        blindMode: Boolean(row.blind_mode),
        blindRevealedAt: row.blind_revealed_at !== null ? Number(row.blind_revealed_at) : null,
        status: row.status as SessionRaceStatus,
        winnerLaneId: row.winner_lane_id,
        winnerSessionId: row.winner_session_id,
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
        lanes,
        pendingApprovalsCount,
      };
    });
  }
}
