import {
  AcpWarmPoolDiagnosticsSchema,
  MAX_ERROR_PARTIAL_TEXT_CHARS,
  type AcpWarmPoolDiagnostics,
  type ActiveRunReport,
  type JobStateEventPayload,
  type NodeCapabilities,
  type Platform,
} from "@nous/protocol";
import { redactContinuitySecrets } from "../continuity.js";
import type { DurableEventBroadcast } from "../event-bus.js";
import type { OrchestratorContext } from "./context.js";
import {
  GuardrailError,
  type AffectedBatchParent,
  type BotRecord,
  type NodeRecord,
  type NodeTelemetryUpdate,
  type ReconcileNodeRunsOptions,
  type ReconcileSummary,
  type RetiredRunSummary,
  type SessionRecord,
  type StaleRunToCancel,
} from "./types.js";

export interface NodeServiceDeps {
  advanceOpenBatchesForDisruptedChildInTx(childSessionId: string, reason: string, opts?: { excludeParentIds?: Set<string>; botNameHint?: string }): AffectedBatchParent[];
  collectDescendantSessionIds(seedIds: string[]): string[];
  deleteSessionIdsInTx(sessionIds: string[]): void;
  enqueueUnconsumedSteersForRecoveryInTx?(sessionId: string, opts?: { runId?: string; now?: number }): unknown;
  getBot(botId: string): BotRecord | null;
  getSession(sessionId: string): SessionRecord | null;
  mergeAffectedBatchParents(entries: AffectedBatchParent[]): AffectedBatchParent[];
}

function parseNodeMetaJson(raw: string | null | undefined): Record<string, unknown> {
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function readNodeMetaFields(raw: string | null | undefined): {
  memoryTotalMb: number | null;
  readOnlyRoots: string[];
  acpWarmPool: AcpWarmPoolDiagnostics | null;
} {
  const meta = parseNodeMetaJson(raw);
  const memoryTotalMb =
    typeof meta.memoryTotalMb === "number" &&
    Number.isFinite(meta.memoryTotalMb) &&
    meta.memoryTotalMb >= 0
      ? meta.memoryTotalMb
      : null;
  const readOnlyRoots = Array.isArray(meta.readOnlyRoots)
    ? meta.readOnlyRoots.filter(
        (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
      )
    : [];
  const parsedWarmPool = AcpWarmPoolDiagnosticsSchema.safeParse(meta.acpWarmPool);
  const acpWarmPool = parsedWarmPool.success ? parsedWarmPool.data : null;
  return { memoryTotalMb, readOnlyRoots, acpWarmPool };
}

export class NodeService {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: NodeServiceDeps,
  ) {}

  public upsertNode(params: {
    id: string;
    name: string;
    platform: Platform;
    arch: "x64" | "arm64";
    publicKey: string;
    capabilities: NodeCapabilities;
    allowedRoots?: string[];
    readOnlyRoots?: string[];
    status?: "online" | "offline" | "draining";
    cpuLoadPct?: number | null;
    memoryUsedMb?: number | null;
    memoryTotalMb?: number | null;
    agentVersion?: string | null;
  }): NodeRecord {
    const now = Date.now();
    const status = params.status ?? "online";
    const allowedRoots = params.allowedRoots ?? [];
    const cpuLoadPct =
      typeof params.cpuLoadPct === "number" && Number.isFinite(params.cpuLoadPct)
        ? Math.max(0, Math.min(100, params.cpuLoadPct))
        : null;
    const memoryUsedMb =
      typeof params.memoryUsedMb === "number" && Number.isFinite(params.memoryUsedMb)
        ? Math.max(0, params.memoryUsedMb)
        : null;
    const memoryTotalMb =
      typeof params.memoryTotalMb === "number" && Number.isFinite(params.memoryTotalMb)
        ? Math.max(0, params.memoryTotalMb)
        : null;
    const agentVersion =
      typeof params.agentVersion === "string" && params.agentVersion.trim().length > 0
        ? params.agentVersion.trim().slice(0, 64)
        : null;
    const existingMetaRow = this.ctx.coreDb.db
      .prepare("SELECT meta_json FROM nodes WHERE id = ?")
      .get(params.id) as { meta_json?: string } | undefined;
    const nextMeta = parseNodeMetaJson(existingMetaRow?.meta_json);
    if (memoryTotalMb !== null) {
      nextMeta.memoryTotalMb = memoryTotalMb;
    }
    if (params.readOnlyRoots !== undefined) {
      nextMeta.readOnlyRoots = params.readOnlyRoots
        .map((r) => r.trim())
        .filter((r) => r.length > 0);
    }
    if (params.capabilities.acpWarmPool !== undefined) {
      const parsedPool = AcpWarmPoolDiagnosticsSchema.safeParse(params.capabilities.acpWarmPool);
      if (parsedPool.success) {
        nextMeta.acpWarmPool = parsedPool.data;
      }
    }
    const metaJson = JSON.stringify(nextMeta);
    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO nodes (
           id, name, platform, arch, public_key, status, capabilities, allowed_roots,
           last_heartbeat, cpu_load_pct, memory_used_mb, agent_version, offline_dismissed_at, meta_json
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           platform = excluded.platform,
           arch = excluded.arch,
           public_key = excluded.public_key,
           status = excluded.status,
           capabilities = excluded.capabilities,
           allowed_roots = excluded.allowed_roots,
           last_heartbeat = excluded.last_heartbeat,
           cpu_load_pct = COALESCE(excluded.cpu_load_pct, nodes.cpu_load_pct),
           memory_used_mb = COALESCE(excluded.memory_used_mb, nodes.memory_used_mb),
           agent_version = COALESCE(excluded.agent_version, nodes.agent_version),
           offline_dismissed_at = CASE WHEN excluded.status = 'online' THEN NULL ELSE nodes.offline_dismissed_at END,
           meta_json = excluded.meta_json`,
      )
      .run(
        params.id,
        params.name,
        params.platform,
        params.arch,
        params.publicKey,
        status,
        JSON.stringify(params.capabilities),
        JSON.stringify(allowedRoots),
        now,
        cpuLoadPct,
        memoryUsedMb,
        agentVersion,
        metaJson,
      );
    return this.getNode(params.id)!;
  }

  public getNode(nodeId: string): NodeRecord | null {
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT id, name, platform, arch, public_key, status, capabilities, allowed_roots,
                last_heartbeat, cpu_load_pct, memory_used_mb, agent_version, offline_dismissed_at, meta_json
         FROM nodes WHERE id = ?`,
      )
      .get(nodeId) as
      | {
          id: string;
          name: string;
          platform: Platform;
          arch: "x64" | "arm64";
          public_key: string;
          status: "online" | "offline" | "draining";
          capabilities: string;
          allowed_roots: string;
          last_heartbeat: number;
          cpu_load_pct: number | null;
          memory_used_mb: number | null;
          agent_version: string | null;
          offline_dismissed_at: number | null;
          meta_json?: string | null;
        }
      | undefined;
    if (!row) return null;
    const metaFields = readNodeMetaFields(row.meta_json);
    return {
      id: row.id,
      name: row.name,
      platform: row.platform,
      arch: row.arch,
      publicKey: row.public_key,
      status: row.status,
      capabilities: JSON.parse(row.capabilities) as NodeCapabilities,
      allowedRoots: JSON.parse(row.allowed_roots) as string[],
      readOnlyRoots: metaFields.readOnlyRoots,
      lastHeartbeat: row.last_heartbeat,
      cpuLoadPct: row.cpu_load_pct !== null && row.cpu_load_pct !== undefined ? Number(row.cpu_load_pct) : null,
      memoryUsedMb:
        row.memory_used_mb !== null && row.memory_used_mb !== undefined ? Number(row.memory_used_mb) : null,
      memoryTotalMb: metaFields.memoryTotalMb,
      agentVersion: row.agent_version ?? null,
      ...(metaFields.acpWarmPool ? { acpWarmPool: metaFields.acpWarmPool } : {}),
      offlineDismissedAt:
        row.offline_dismissed_at !== null && row.offline_dismissed_at !== undefined
          ? Number(row.offline_dismissed_at)
          : null,
    };
  }

  public listNodes(): NodeRecord[] {
    const rows = this.ctx.coreDb.db.prepare("SELECT id FROM nodes ORDER BY id").all() as Array<{ id: string }>;
    return rows.map((r) => this.getNode(r.id)!);
  }

  /**
   * Lists non-online nodes that have NOT been dismissed from the Needs You inbox.
   * Once a dismissed node reconnects online (`status = 'online'`), its dismissal clears automatically
   * so any future offline transition will surface again.
   */
  public listOfflineNodesForInbox(): NodeRecord[] {
    const rows = this.ctx.coreDb.db
      .prepare("SELECT id FROM nodes WHERE status != 'online' AND offline_dismissed_at IS NULL ORDER BY id")
      .all() as Array<{ id: string }>;
    return rows.map((r) => this.getNode(r.id)!);
  }

  /**
   * Dismisses an offline/draining node from the Needs You inbox until it transitions back online
   * and later goes offline again.
   */
  public dismissOfflineNode(nodeId: string, now = Date.now()): { nodeId: string; dismissedAt: number } {
    const existing = this.getNode(nodeId);
    if (!existing) {
      throw new GuardrailError("NODE_NOT_FOUND", `Unknown node: "${nodeId}"`);
    }
    if (existing.status === "online") {
      throw new GuardrailError(
        "NODE_ONLINE",
        `Cannot dismiss online node "${nodeId}"; only offline nodes can be dismissed`,
      );
    }
    this.ctx.coreDb.db
      .prepare("UPDATE nodes SET offline_dismissed_at = ? WHERE id = ?")
      .run(now, nodeId);
    return { nodeId: existing.id, dismissedAt: now };
  }

  public markNodeOffline(nodeId: string): void {
    this.ctx.coreDb.db
      .prepare("UPDATE nodes SET status = 'offline' WHERE id = ?")
      .run(nodeId);
  }

  public touchNodeHeartbeat(
    nodeId: string,
    nowOrTelemetry: number | (NodeTelemetryUpdate & { now?: number }) = Date.now(),
    telemetryArg?: NodeTelemetryUpdate,
  ): void {
    const now =
      typeof nowOrTelemetry === "number"
        ? nowOrTelemetry
        : (nowOrTelemetry?.now ?? Date.now());
    const telemetry: NodeTelemetryUpdate | undefined =
      typeof nowOrTelemetry === "number" ? telemetryArg : nowOrTelemetry;

    const cpuLoadPct =
      typeof telemetry?.cpuLoadPct === "number" && Number.isFinite(telemetry.cpuLoadPct)
        ? Math.max(0, Math.min(100, telemetry.cpuLoadPct))
        : null;
    const memoryUsedMb =
      typeof telemetry?.memoryUsedMb === "number" && Number.isFinite(telemetry.memoryUsedMb)
        ? Math.max(0, telemetry.memoryUsedMb)
        : null;
    const memoryTotalMb =
      typeof telemetry?.memoryTotalMb === "number" && Number.isFinite(telemetry.memoryTotalMb)
        ? Math.max(0, telemetry.memoryTotalMb)
        : null;
    const agentVersion =
      typeof telemetry?.agentVersion === "string" && telemetry.agentVersion.trim().length > 0
        ? telemetry.agentVersion.trim().slice(0, 64)
        : null;
    const parsedWarmPool =
      telemetry?.acpWarmPool !== undefined && telemetry?.acpWarmPool !== null
        ? AcpWarmPoolDiagnosticsSchema.safeParse(telemetry.acpWarmPool)
        : null;
    const acpWarmPool = parsedWarmPool?.success ? parsedWarmPool.data : null;

    if (memoryTotalMb !== null || acpWarmPool !== null) {
      const existingMetaRow = this.ctx.coreDb.db
        .prepare("SELECT meta_json FROM nodes WHERE id = ?")
        .get(nodeId) as { meta_json?: string } | undefined;
      if (existingMetaRow) {
        const nextMeta = parseNodeMetaJson(existingMetaRow.meta_json);
        if (memoryTotalMb !== null) {
          nextMeta.memoryTotalMb = memoryTotalMb;
        }
        if (acpWarmPool !== null) {
          nextMeta.acpWarmPool = acpWarmPool;
        }
        this.ctx.coreDb.db
          .prepare(
            `UPDATE nodes SET
               status = 'online',
               last_heartbeat = ?,
               cpu_load_pct = COALESCE(?, cpu_load_pct),
               memory_used_mb = COALESCE(?, memory_used_mb),
               agent_version = COALESCE(?, agent_version),
               offline_dismissed_at = NULL,
               meta_json = ?
             WHERE id = ?`,
          )
          .run(now, cpuLoadPct, memoryUsedMb, agentVersion, JSON.stringify(nextMeta), nodeId);
        return;
      }
    }

    this.ctx.coreDb.db
      .prepare(
        `UPDATE nodes SET
           status = 'online',
           last_heartbeat = ?,
           cpu_load_pct = COALESCE(?, cpu_load_pct),
           memory_used_mb = COALESCE(?, memory_used_mb),
           agent_version = COALESCE(?, agent_version),
           offline_dismissed_at = NULL
         WHERE id = ?`,
      )
      .run(now, cpuLoadPct, memoryUsedMb, agentVersion, nodeId);
  }

  public recordNodeHeartbeat(
    nodeId: string,
    telemetry?: NodeTelemetryUpdate & { now?: number },
  ): void {
    this.touchNodeHeartbeat(nodeId, telemetry?.now ?? Date.now(), telemetry);
  }

  /**
   * Deletes an obsolete offline node record.
   * Rejects online nodes with `GuardrailError("NODE_ONLINE", ...)`.
   * Rejects nodes still referenced by bots, projects, or sessions with `GuardrailError("NODE_IN_USE", ...)`
   * unless `force: true` is passed to cascade-remove referencing projects/sessions (bots must still be reassigned first).
   */
  public deleteNode(
    nodeId: string,
    opts?: { force?: boolean },
  ): {
    deleted: boolean;
    deletedSessionIds: string[];
    deletedProjectIds: string[];
    affectedBatchParents: AffectedBatchParent[];
  } {
    const existing = this.getNode(nodeId);
    if (!existing) {
      return { deleted: false, deletedSessionIds: [], deletedProjectIds: [], affectedBatchParents: [] };
    }
    if (existing.status === "online") {
      throw new GuardrailError(
        "NODE_ONLINE",
        `Cannot delete online node "${nodeId}"; disconnect or mark it offline first`,
      );
    }

    const deletedSessionIds: string[] = [];
    const deletedProjectIds: string[] = [];
    const rawAffectedParents: AffectedBatchParent[] = [];

    this.ctx.coreDb.transaction(() => {
      const botCount = Number(
        (
          this.ctx.coreDb.db
            .prepare("SELECT COUNT(*) AS cnt FROM bots WHERE default_node_id = ?")
            .get(nodeId) as { cnt: number }
        ).cnt ?? 0,
      );
      const projectRows = this.ctx.coreDb.db
        .prepare("SELECT id FROM projects WHERE node_id = ?")
        .all(nodeId) as Array<{ id: string }>;
      const sessionRows = this.ctx.coreDb.db
        .prepare("SELECT id FROM sessions WHERE node_id = ?")
        .all(nodeId) as Array<{ id: string }>;

      if (botCount > 0) {
        throw new GuardrailError(
          "NODE_IN_USE",
          `Cannot delete node "${nodeId}": ${botCount} bot(s) still use it as default_node_id`,
        );
      }

      if (!opts?.force && (projectRows.length > 0 || sessionRows.length > 0)) {
        const parts: string[] = [];
        if (projectRows.length > 0) parts.push(`${projectRows.length} project(s)`);
        if (sessionRows.length > 0) parts.push(`${sessionRows.length} session(s)`);
        throw new GuardrailError(
          "NODE_IN_USE",
          `Cannot delete node "${nodeId}": still referenced by ${parts.join(" and ")}`,
        );
      }

      if (sessionRows.length > 0) {
        const toDelete = this.deps.collectDescendantSessionIds(sessionRows.map((r) => r.id));
        const deletedSet = new Set(toDelete);
        const botNameBySessionId = new Map<string, string>();
        for (const sid of toDelete) {
          const s = this.deps.getSession(sid);
          const b = s ? this.deps.getBot(s.botId) : null;
          botNameBySessionId.set(sid, b?.name ?? s?.botId ?? "child-bot");
        }
        this.deps.deleteSessionIdsInTx(toDelete);
        deletedSessionIds.push(...toDelete);
        for (const sid of toDelete) {
          rawAffectedParents.push(
            ...this.deps.advanceOpenBatchesForDisruptedChildInTx(sid, "deleted (node removed)", {
              excludeParentIds: deletedSet,
              botNameHint: botNameBySessionId.get(sid),
            }),
          );
        }
      }

      if (projectRows.length > 0) {
        for (const pr of projectRows) {
          deletedProjectIds.push(pr.id);
        }
        this.ctx.coreDb.db.prepare("DELETE FROM projects WHERE node_id = ?").run(nodeId);
      }

      const now = Date.now();
      this.ctx.coreDb.db
        .prepare(
          `UPDATE browser_takeovers
           SET status = 'superseded',
               resolved_by = COALESCE(resolved_by, 'system:node_deleted'),
               resolution_note = COALESCE(resolution_note, 'Node deleted'),
               updated_at = ?
           WHERE node_id = ? AND status IN ('waiting_human', 'in_progress')`,
        )
        .run(now, nodeId);
      this.ctx.coreDb.db.prepare("DELETE FROM browser_profiles_meta WHERE node_id = ?").run(nodeId);
      this.ctx.coreDb.db.prepare("DELETE FROM worktrees WHERE node_id = ?").run(nodeId);
      this.ctx.coreDb.db.prepare("DELETE FROM nodes WHERE id = ?").run(nodeId);
    });

    return {
      deleted: true,
      deletedSessionIds,
      deletedProjectIds,
      affectedBatchParents: this.deps.mergeAffectedBatchParents(rawAffectedParents),
    };
  }

  /**
   * Marks any node row whose `status = 'online'` and `last_heartbeat < now - timeoutMs` as `offline`
   * (skipping nodes actively confirmed live via `isActiveLive`).
   */
  public expireStaleOnlineNodes(
    timeoutMs: number,
    now = Date.now(),
    isActiveLive?: (nodeId: string) => boolean,
  ): string[] {
    const cutoff = now - timeoutMs;
    const staleRows = this.ctx.coreDb.db
      .prepare("SELECT id FROM nodes WHERE status = 'online' AND last_heartbeat < ?")
      .all(cutoff) as Array<{ id: string }>;
    const expired: string[] = [];
    for (const row of staleRows) {
      if (isActiveLive?.(row.id)) continue;
      this.markNodeOffline(row.id);
      expired.push(row.id);
    }
    return expired;
  }

  /**
   * "Act only on proof" reconnect reconciliation:
   * - Runs still reported alive by the reconnecting node are kept attached (NEVER re-dispatched!).
   * - Runs previously `inflight`/`running` on this node that are ABSENT from `activeRuns` are
   *   retired (outbox -> 'retired', job/session -> 'interrupted_unknown'), NEVER blindly replayed,
   *   and advance any parent delegation batches awaiting those disrupted child sessions.
   * - Active runs reported by the node whose Hub job/session is already cancelled, closed, unknown,
   *   or behind `session.generation` are returned in `staleRunsToCancel` so Hub can cancel them.
   */
  public reconcileNodeRuns(
    nodeId: string,
    activeRuns: ActiveRunReport[],
    options?: ReconcileNodeRunsOptions,
  ): ReconcileSummary {
    const activeMap = new Map(activeRuns.map((r) => [r.runId, r]));
    const reattachedRunIds: string[] = [];
    const retiredRunIds: string[] = [];
    const retiredRuns: RetiredRunSummary[] = [];
    const staleRunsToCancel: StaleRunToCancel[] = [];
    const rawAffectedParents: AffectedBatchParent[] = [];
    const published: DurableEventBroadcast[] = [];
    const now = Date.now();

    const retireMissingRuns = options?.retireMissingRuns !== false;
    const markNodeOnline = options?.markNodeOnline !== false;

    this.ctx.coreDb.transaction(() => {
      if (markNodeOnline) {
        this.ctx.coreDb.db
          .prepare("UPDATE nodes SET status = 'online', last_heartbeat = ? WHERE id = ?")
          .run(now, nodeId);
      }

      const inflightJobs = this.ctx.coreDb.db
        .prepare(
          `SELECT id, run_id, session_id, generation, state
           FROM jobs
           WHERE node_id = ? AND state IN ('running', 'waiting_approval', 'stalled')`,
        )
        .all(nodeId) as Array<{
        id: string;
        run_id: string;
        session_id: string;
        generation: number;
        state: string;
      }>;

      for (const job of inflightJobs) {
        const live = activeMap.get(job.run_id);
        const sess = this.deps.getSession(job.session_id);
        if (
          live &&
          live.sessionId === job.session_id &&
          live.generation === job.generation &&
          sess &&
          sess.status !== "closed" &&
          sess.generation === job.generation
        ) {
          reattachedRunIds.push(job.run_id);
          if (job.state === "stalled") {
            this.ctx.coreDb.db
              .prepare("UPDATE jobs SET state = 'running', last_activity_at = ? WHERE id = ?")
              .run(now, job.id);
          } else {
            this.ctx.coreDb.db
              .prepare("UPDATE jobs SET last_activity_at = ? WHERE id = ?")
              .run(now, job.id);
          }
        } else {
          if (!retireMissingRuns) {
            continue;
          }
          // Pre-dispatch retryable turns have `jobs.state = 'queued'` and a pending `node.run_turn`
          // outbox effect — never retire them as `interrupted_unknown` on node reconnect.
          if (job.state === "queued") {
            const hasPendingRunOutbox = this.ctx.coreDb.db
              .prepare(
                `SELECT 1 FROM outbox_effects
                 WHERE run_id = ? AND effect_type = 'node.run_turn' AND status = 'pending'
                 LIMIT 1`,
              )
              .get(job.run_id);
            if (hasPendingRunOutbox) {
              continue;
            }
          }

          retiredRunIds.push(job.run_id);
          retiredRuns.push({
            sessionId: job.session_id,
            runId: job.run_id,
            generation: job.generation,
          });
          this.ctx.coreDb.db
            .prepare("UPDATE jobs SET state = 'interrupted_unknown', error_text = ?, finished_at = ? WHERE id = ?")
            .run("Node reconnected without active run; retired without blind replay", now, job.id);
          this.ctx.coreDb.db
            .prepare(
              `UPDATE outbox_effects SET status = 'retired', last_error = ?, updated_at = ?
               WHERE run_id = ? AND effect_type = 'node.run_turn' AND status IN ('pending', 'inflight')`,
            )
            .run("Retired on node reconnect reconciliation", now, job.run_id);
          this.ctx.coreDb.db
            .prepare(
              `UPDATE sessions SET status = 'interrupted_unknown', generation = generation + 1, updated_at = ?
               WHERE id = ? AND generation = ? AND status IN ('running', 'awaiting_approval')`,
            )
            .run(now, job.session_id, job.generation);
          this.ctx.coreDb.db
            .prepare(
              `UPDATE approval_requests
               SET status = 'superseded', resolved_at = COALESCE(resolved_at, ?)
               WHERE session_id = ? AND status = 'pending'`,
            )
            .run(now, job.session_id);
          this.ctx.clearLiveStepState(job.session_id);

          const refreshedSess = this.deps.getSession(job.session_id);
          if (refreshedSess) {
            let safePartial: string | undefined;
            if (options?.getPartialText) {
              let rawPartial: string | null | undefined;
              try {
                rawPartial = options.getPartialText({
                  sessionId: job.session_id,
                  runId: job.run_id,
                  generation: job.generation,
                });
              } catch {
                rawPartial = undefined;
              }
              if (typeof rawPartial === "string") {
                let redacted = redactContinuitySecrets(rawPartial);
                if (this.ctx.options.redactSecrets) {
                  redacted = this.ctx.options.redactSecrets(redacted);
                }
                if (redacted.trim().length > 0) {
                  if (redacted.length > MAX_ERROR_PARTIAL_TEXT_CHARS) {
                    const suffix = "\n\n…[truncated]";
                    redacted = `${redacted.slice(0, MAX_ERROR_PARTIAL_TEXT_CHARS - suffix.length)}${suffix}`;
                  }
                  safePartial = redacted;
                }
              }
            }
            const jobStatePayload: JobStateEventPayload = {
              runId: job.run_id,
              state: "interrupted_unknown",
              reason: "node_reconcile_missing",
              message: "Node reconnected without active run; retired without blind replay",
              ...(safePartial !== undefined ? { partialText: safePartial } : {}),
            };
            published.push(
              this.ctx.appendEventInTx(
                job.session_id,
                refreshedSess.turnCount,
                refreshedSess.generation,
                "job_state",
                jobStatePayload,
                now,
              ),
            );
            this.deps.enqueueUnconsumedSteersForRecoveryInTx?.(job.session_id, {
              runId: job.run_id,
              now,
            });
          }
          rawAffectedParents.push(
            ...this.deps.advanceOpenBatchesForDisruptedChildInTx(
              job.session_id,
              "interrupted_unknown (node reconnected without active run)",
            ),
          );
        }
      }

      // Inspect every active run reported by the node and flag cancelled/closed/unknown/stale runs for cancellation
      const reattachedSet = new Set(reattachedRunIds);
      for (const live of activeRuns) {
        if (reattachedSet.has(live.runId)) continue;
        const sess = this.deps.getSession(live.sessionId);
        const job = this.ctx.coreDb.db
          .prepare("SELECT id, session_id, generation, state FROM jobs WHERE run_id = ?")
          .get(live.runId) as
          | { id: string; session_id: string; generation: number; state: string }
          | undefined;

        const isUnknownSession = !sess;
        const isClosedSession = sess?.status === "closed";
        const isStaleSessionGen = Boolean(sess && live.generation < sess.generation);
        const isUnknownOrMismatchedJob = !job || job.session_id !== live.sessionId;
        const isTerminalJob = Boolean(
          job &&
            (job.state === "cancelled" ||
              job.state === "failed" ||
              job.state === "succeeded" ||
              job.state === "stalled" ||
              job.state === "interrupted_unknown"),
        );
        const isStaleJobGen = Boolean(job && live.generation < job.generation);

        if (
          isUnknownSession ||
          isClosedSession ||
          isStaleSessionGen ||
          isUnknownOrMismatchedJob ||
          isTerminalJob ||
          isStaleJobGen
        ) {
          staleRunsToCancel.push({
            sessionId: live.sessionId,
            runId: live.runId,
            generation: Math.max(sess?.generation ?? 0, job?.generation ?? 0, live.generation + 1),
          });
        }
      }
    });

    for (const evt of published) {
      this.ctx.eventBus.emitDurable(evt);
    }

    const affectedBatchParents = this.deps.mergeAffectedBatchParents(rawAffectedParents);
    return { nodeId, reattachedRunIds, retiredRunIds, retiredRuns, staleRunsToCancel, affectedBatchParents };
  }

  /**
   * Returns true if at least one registered node currently reports Desktop CUA as available.
   */
  public hasClusterDesktopCuaCapability(): boolean {
    return this.listNodes().some((n) => {
      const dc = n.capabilities?.desktopCua;
      return Boolean(dc && dc.available === true && dc.provider !== "none");
    });
  }
}
