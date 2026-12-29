import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { GuardrailError, type SessionRecord } from "@nous/core-engine";
import { redactSecrets } from "@nous/knowledge";
import {
  LifecycleDrainRequestSchema,
  LifecycleStatusFileSchema,
  type LifecycleAction,
  type LifecycleDrainRequest,
  type LifecycleDrainStatusResponse,
  type LifecycleSourceKind,
  type LifecycleStatusFile,
  type LifecycleTarget,
  type LifecycleTerminalReportStatus,
  type LifecycleUndrainResponse,
  type PendingLifecycleReportRecord,
} from "@nous/protocol";
import type { HealthSnapshot, HubContext, LifecycleServiceFacade } from "../context.js";

export interface ActiveSiblingSessionSummary {
  id: string;
  botId: string;
  title: string | null;
  status: string;
}

export class ActiveSessionsRunningError extends GuardrailError {
  public readonly activeSessions: ActiveSiblingSessionSummary[];

  constructor(action: LifecycleAction, activeSessions: ActiveSiblingSessionSummary[]) {
    const preview = activeSessions
      .slice(0, 10)
      .map((s) => `${s.id} (${s.title ? `"${s.title}", ` : ""}status=${s.status})`)
      .join("; ");
    super(
      "ACTIVE_SESSIONS_RUNNING",
      `ACTIVE_SESSIONS_RUNNING: Refusing lifecycle ${action} while ${activeSessions.length} active sibling session(s) are running: ${preview}. Wait for them to finish or explicitly pass force=true.`,
    );
    this.name = "ActiveSessionsRunningError";
    this.activeSessions = activeSessions;
  }
}

export class LifecycleService implements LifecycleServiceFacade {
  private lifecycleStartupTimer: NodeJS.Timeout | null = null;
  private lifecycleRetryTimer: NodeJS.Timeout | null = null;
  private lifecycleRetryAttempts = 0;
  private lifecycleReconcileInFlight = false;
  // Drain state is intentionally in-memory only so Hub restarts always boot with draining = false
  // and immediately drain any pending turn outbox effects persisted in SQLite.
  private drainState: {
    draining: boolean;
    reason: string | null;
    startedAt: number | null;
    autoUndrainAt: number | null;
  } = {
    draining: false,
    reason: null,
    startedAt: null,
    autoUndrainAt: null,
  };
  private drainAutoUndrainTimer: NodeJS.Timeout | null = null;

  constructor(private readonly ctx: HubContext) {}

  public isDraining(): boolean {
    return this.drainState.draining;
  }

  public getDrainStatus(
    opts: { excludeSessionId?: string; waitedMs?: number } = {},
  ): LifecycleDrainStatusResponse {
    const activeJobs = this.ctx.orchestrator.listInflightDrainJobs(opts.excludeSessionId);
    const queuedTurns = this.ctx.orchestrator.countQueuedTurnJobs();
    return {
      ok: true,
      draining: this.drainState.draining,
      drained: activeJobs.length === 0,
      reason: this.drainState.reason,
      startedAt: this.drainState.startedAt,
      autoUndrainAt: this.drainState.autoUndrainAt,
      activeJobs,
      queuedTurns,
      ...(opts.waitedMs !== undefined ? { waitedMs: Math.max(0, Math.trunc(opts.waitedMs)) } : {}),
    };
  }

  public async enterDrainMode(
    opts: Partial<LifecycleDrainRequest> = {},
  ): Promise<LifecycleDrainStatusResponse> {
    const parsed = LifecycleDrainRequestSchema.parse(opts);
    const now = Date.now();
    const nextReason =
      parsed.reason !== undefined
        ? parsed.reason.trim() || null
        : this.drainState.draining
          ? this.drainState.reason
          : null;

    this.drainState = {
      draining: true,
      reason: nextReason,
      startedAt: this.drainState.draining && this.drainState.startedAt ? this.drainState.startedAt : now,
      autoUndrainAt: now + parsed.autoUndrainMs,
    };

    this.ctx.outbox.pauseLane("turn");

    if (this.drainAutoUndrainTimer) {
      clearTimeout(this.drainAutoUndrainTimer);
    }
    this.drainAutoUndrainTimer = setTimeout(() => {
      this.drainAutoUndrainTimer = null;
      if (this.drainState.draining) {
        this.exitDrainMode();
      }
    }, parsed.autoUndrainMs);
    this.drainAutoUndrainTimer.unref?.();

    const waitMs = parsed.waitMs;
    if (waitMs <= 0) {
      return this.getDrainStatus({ excludeSessionId: parsed.excludeSessionId });
    }

    const waitStart = Date.now();
    const deadline = waitStart + waitMs;
    while (this.drainState.draining) {
      const activeJobs = this.ctx.orchestrator.listInflightDrainJobs(parsed.excludeSessionId);
      if (activeJobs.length === 0) break;
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;

      const sleepMs = Math.min(parsed.pollIntervalMs, remainingMs);
      await new Promise<void>((resolve) => {
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        let unsub: (() => void) | undefined;
        const done = () => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          unsub?.();
          resolve();
        };
        unsub = this.ctx.eventBus.onDurable((ev) => {
          if (
            ev.kind === "assistant_final" ||
            ev.kind === "job_state" ||
            ev.kind === "checkpoint" ||
            ev.kind === "turn_error" ||
            ev.kind === "error"
          ) {
            done();
          }
        });
        timer = setTimeout(done, sleepMs);
        timer.unref?.();
      });
    }

    return this.getDrainStatus({
      excludeSessionId: parsed.excludeSessionId,
      waitedMs: Date.now() - waitStart,
    });
  }

  public exitDrainMode(): LifecycleUndrainResponse {
    if (this.drainAutoUndrainTimer) {
      clearTimeout(this.drainAutoUndrainTimer);
      this.drainAutoUndrainTimer = null;
    }
    this.drainState = {
      draining: false,
      reason: null,
      startedAt: null,
      autoUndrainAt: null,
    };
    const resumedQueuedTurns = this.ctx.orchestrator.countQueuedTurnJobs();
    this.ctx.outbox.resumeLane("turn");
    void this.ctx.outbox.drainLane("turn").catch(() => undefined);
    return {
      ok: true,
      draining: false,
      resumedQueuedTurns,
    };
  }

  private readLifecycleStatusFile(operationId: string): LifecycleStatusFile | null {
    if (!this.ctx.profileLogsDir) return null;
    const safeId = basename(operationId.trim());
    const filePath = join(this.ctx.profileLogsDir, `lifecycle-${safeId}.status.json`);
    if (!existsSync(filePath)) return null;
    try {
      const parsed = LifecycleStatusFileSchema.safeParse(JSON.parse(readFileSync(filePath, "utf-8")));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  private listLifecycleStatusFilesOnDisk(limit = 50): LifecycleStatusFile[] {
    if (!this.ctx.profileLogsDir || !existsSync(this.ctx.profileLogsDir)) return [];
    const out: LifecycleStatusFile[] = [];
    for (const name of readdirSync(this.ctx.profileLogsDir)) {
      if (!name.startsWith("lifecycle-") || !name.endsWith(".status.json")) continue;
      try {
        const parsed = LifecycleStatusFileSchema.safeParse(
          JSON.parse(readFileSync(join(this.ctx.profileLogsDir, name), "utf-8")),
        );
        if (parsed.success) out.push(parsed.data);
      } catch {
        // Ignore partial/malformed files
      }
    }
    out.sort((a, b) => b.startedAt - a.startedAt);
    return out.slice(0, Math.max(1, Math.min(200, Math.trunc(limit))));
  }

  private isPidAlive(pid?: number): boolean {
    if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  private readBoundedLogExcerpt(
    logPath: string | null | undefined,
    maxBytes = 2048,
  ): string | null {
    if (!logPath || !existsSync(logPath)) return null;
    try {
      const raw = readFileSync(logPath, "utf-8");
      const trimmed = raw.trim();
      if (!trimmed) return null;
      const tail = trimmed.length > maxBytes ? trimmed.slice(-maxBytes) : trimmed;
      return redactSecrets(tail);
    } catch {
      return null;
    }
  }

  public buildHealthSnapshot(): HealthSnapshot {
    const allNodes = this.ctx.orchestrator.listNodes();
    const onlineNodes = allNodes.filter((n) => n.status === "online");
    return {
      ok: true as const,
      version: this.ctx.hubVersion,
      pid: process.pid,
      uptimeMs: Math.max(0, Date.now() - this.ctx.getStartedAt()),
      timestamp: Date.now(),
      profile: this.ctx.profileName,
      draining: this.drainState.draining,
      nodes: {
        total: allNodes.length,
        online: onlineNodes.length,
        onlineIds: onlineNodes.map((n) => n.id),
      },
    };
  }

  public buildLifecycleStatusPayload(operationId?: string, limit = 20) {
    const health = this.buildHealthSnapshot();
    if (operationId?.trim()) {
      const id = operationId.trim();
      const report = this.ctx.orchestrator.getPendingLifecycleReport(id);
      const statusFile = this.readLifecycleStatusFile(id);
      if (!report && !statusFile) return null;
      return {
        ok: true,
        profile: this.ctx.profileName,
        currentVersion: this.ctx.hubVersion,
        nodes: health.nodes,
        operation: report,
        statusFile,
      };
    }

    const reports = this.ctx.orchestrator.listPendingLifecycleReports({ limit });
    const diskFiles = this.listLifecycleStatusFilesOnDisk(limit);
    const diskById = new Map(diskFiles.map((f) => [f.operationId, f]));
    const seenIds = new Set<string>();
    const operations: Array<{
      operationId: string;
      report: PendingLifecycleReportRecord | null;
      statusFile: LifecycleStatusFile | null;
    }> = [];

    for (const report of reports) {
      seenIds.add(report.id);
      operations.push({
        operationId: report.id,
        report,
        statusFile: diskById.get(report.id) ?? this.readLifecycleStatusFile(report.id),
      });
    }
    for (const statusFile of diskFiles) {
      if (seenIds.has(statusFile.operationId)) continue;
      operations.push({
        operationId: statusFile.operationId,
        report: null,
        statusFile,
      });
    }

    return {
      ok: true,
      profile: this.ctx.profileName,
      currentVersion: this.ctx.hubVersion,
      nodes: health.nodes,
      operations: operations.slice(0, limit),
    };
  }

  public async launchLifecycleOperation(params: {
    action: LifecycleAction;
    profile?: string;
    target: LifecycleTarget;
    fromRelease?: string;
    fromLocal?: string;
    releaseBaseUrl?: string;
    installDir?: string;
    healthTimeoutSec: number;
    noRollback: boolean;
    detached: boolean;
    force?: boolean;
    drainWaitMs?: number;
    reportSessionId?: string | null;
    reportBotId?: string | null;
  }) {
    const originSessionId = params.reportSessionId?.trim() || null;
    const wasDrainingBefore = this.drainState.draining;
    let enteredDrainHere = false;

    const rollbackDrainIfEntered = () => {
      if (enteredDrainHere && this.drainState.draining) {
        this.exitDrainMode();
      }
    };

    try {
      if ((params.action === "restart" || params.action === "upgrade") && params.force !== true) {
        if (params.drainWaitMs && params.drainWaitMs > 0) {
          enteredDrainHere = !wasDrainingBefore;
          await this.enterDrainMode({
            ...(!wasDrainingBefore ? { reason: `lifecycle:${params.action}` } : {}),
            waitMs: params.drainWaitMs,
            ...(originSessionId ? { excludeSessionId: originSessionId } : {}),
          });
        }
        const rows = this.ctx.coreDb.db
          .prepare(
            `SELECT s.id,
                    s.bot_id,
                    s.title,
                    s.status,
                    (SELECT COUNT(*) FROM jobs j
                     WHERE j.session_id = s.id AND j.state = 'queued') AS queued_jobs,
                    (SELECT COUNT(*) FROM jobs j
                     WHERE j.session_id = s.id AND j.state IN ('running', 'waiting_approval', 'stalled', 'checkpointing')) AS inflight_jobs
             FROM sessions s
             WHERE s.status IN ('running', 'awaiting_approval', 'checkpointing')
             ORDER BY s.updated_at DESC`,
          )
          .all() as Array<{
          id: string;
          bot_id: string;
          title: string | null;
          status: string;
          queued_jobs: number;
          inflight_jobs: number;
        }>;
        const activeSiblings: ActiveSiblingSessionSummary[] = rows
          .filter((row) => {
            if (row.id === originSessionId) return false;
            // In drain mode, sessions whose ONLY pending work is safely queued (`jobs.state = 'queued'`)
            // have never been dispatched to a node and survive Hub restart intact.
            if (
              this.drainState.draining &&
              row.status === "running" &&
              Number(row.inflight_jobs) === 0 &&
              Number(row.queued_jobs) > 0
            ) {
              return false;
            }
            return true;
          })
          .map((row) => ({
            id: row.id,
            botId: row.bot_id,
            title: row.title ?? null,
            status: row.status,
          }));
        if (activeSiblings.length > 0) {
          throw new ActiveSessionsRunningError(params.action, activeSiblings);
        }
      }

      if (!this.ctx.lifecycleLauncher) {
        throw new GuardrailError(
          "LIFECYCLE_LAUNCHER_UNAVAILABLE",
          "Detached lifecycle runner is not configured on this Hub instance; start Hub via `nous hub start` or `nous all-in-one`.",
        );
      }

      const operationId = `lcr_${randomUUID()}`;
      const profile = params.profile?.trim() || this.ctx.profileName;
      const sourceKind: LifecycleSourceKind =
        params.action === "restart"
          ? "restart_only"
          : params.fromRelease
            ? "release"
            : "local_dist";
      const targetRef =
        params.action === "restart"
          ? this.ctx.hubVersion
          : params.fromRelease?.trim() || params.fromLocal?.trim() || this.ctx.hubVersion;

      let originBotId = params.reportBotId?.trim() || null;
      if (originSessionId && !originBotId) {
        originBotId = this.ctx.orchestrator.getSession(originSessionId)?.botId ?? null;
      }

      // Persist durable report BEFORE spawning runner so pre-upgrade SQLite `.backup()` includes it!
      this.ctx.orchestrator.createPendingLifecycleReport({
        id: operationId,
        action: params.action,
        profile,
        sourceKind,
        fromVersion: this.ctx.hubVersion,
        targetRef,
        originSessionId,
        originBotId,
        status: "pending",
      });

      let launched;
      try {
        launched = await this.ctx.lifecycleLauncher({
          operationId,
          action: params.action,
          profile,
          target: params.target,
          sourceKind,
          fromVersion: this.ctx.hubVersion,
          targetRef,
          ...(params.fromRelease ? { fromRelease: params.fromRelease } : {}),
          ...(params.fromLocal ? { fromLocal: params.fromLocal } : {}),
          ...(params.releaseBaseUrl ? { releaseBaseUrl: params.releaseBaseUrl } : {}),
          ...(params.installDir ? { installDir: params.installDir } : {}),
          healthTimeoutSec: params.healthTimeoutSec,
          noRollback: params.noRollback,
          detached: params.detached,
          reportSessionId: originSessionId,
          reportBotId: originBotId,
          hubBaseUrl: this.ctx.getLocalHealthBaseUrl(),
        });

        if (launched.logPath) {
          this.ctx.orchestrator.updatePendingLifecycleReport(operationId, {
            logPath: launched.logPath,
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.ctx.orchestrator.updatePendingLifecycleReport(operationId, {
          status: "failed",
          summaryMd: `Failed to spawn detached lifecycle runner: ${redactSecrets(msg)}`,
          completedAt: Date.now(),
        });
        throw err;
      }

      // Node-only lifecycle operations keep the Hub process alive, so Hub will not restart
      // to clear in-memory drain state; release any drain entered by this call immediately.
      if (params.target === "node") {
        rollbackDrainIfEntered();
      }

      return {
        ok: true as const,
        mode: "async_handoff" as const,
        operationId,
        action: params.action,
        profile,
        target: params.target,
        sourceKind,
        fromVersion: this.ctx.hubVersion,
        targetRef,
        status: "pending" as const,
        detached: launched.detached,
        ...(launched.runnerPid !== undefined ? { runnerPid: launched.runnerPid } : {}),
        ...(launched.strategy ? { strategy: launched.strategy } : {}),
        ...(launched.logPath ? { logPath: launched.logPath } : {}),
        ...(launched.statusPath ? { statusPath: launched.statusPath } : {}),
        ...(launched.unitName ? { unitName: launched.unitName } : {}),
        ...(launched.taskName ? { taskName: launched.taskName } : {}),
      };
    } catch (err) {
      rollbackDrainIfEntered();
      throw err;
    }
  }

  private resolveResumeTargetSession(originSessionId: string): SessionRecord | null {
    const visited = new Set<string>();
    let cursor = this.ctx.orchestrator.getSession(originSessionId);
    while (cursor && cursor.status === "closed" && cursor.rolledOverTo && !visited.has(cursor.id)) {
      visited.add(cursor.id);
      cursor = this.ctx.orchestrator.getSession(cursor.rolledOverTo);
    }
    if (!cursor || cursor.status === "closed") return null;
    return cursor;
  }

  private buildLifecycleResumePrompt(
    report: PendingLifecycleReportRecord,
    statusFile: LifecycleStatusFile | null,
  ): string {
    const allNodes = this.ctx.orchestrator.listNodes();
    const onlineNodes = allNodes.filter((n) => n.status === "online");
    const nodeSummary =
      allNodes.length === 0
        ? "No nodes registered yet."
        : allNodes
            .map(
              (n) =>
                `- ${n.id} (${n.platform}/${n.arch}): ${n.status}${n.agentVersion ? ` v${n.agentVersion}` : ""}`,
            )
            .join("\n");

    const rollbackLine =
      report.status === "rolled_back"
        ? `ROLLED_BACK (anti-brick watchdog restored previous version ${this.ctx.hubVersion}${statusFile?.rollbackReason ? `; reason: ${redactSecrets(statusFile.rollbackReason)}` : ""})`
        : statusFile?.rolledBack
          ? `ROLLBACK_ATTEMPTED (verified=${String(statusFile.rollbackVerified ?? false)})`
          : "none";

    const lines: string[] = [
      `[LIFECYCLE_REPORT operationId=${report.id} action=${report.action} status=${report.status}]`,
      `Profile: ${report.profile}`,
      `Version transition: ${report.fromVersion} -> ${this.ctx.hubVersion} (targetRef=${report.targetRef}, sourceKind=${report.sourceKind})`,
      `Rollback status: ${rollbackLine}`,
      `Online nodes (${onlineNodes.length}/${allNodes.length}):`,
      nodeSummary,
    ];

    if (report.summaryMd?.trim()) {
      lines.push("", "Lifecycle summary:", redactSecrets(report.summaryMd.trim()));
    }

    const logExcerpt = this.readBoundedLogExcerpt(report.logPath ?? statusFile?.logPath);
    if (logExcerpt) {
      lines.push(
        "",
        `Log excerpt (${report.logPath ?? statusFile?.logPath}):`,
        "```text",
        logExcerpt,
        "```",
      );
    }

    lines.push(
      "",
      "Verify the running version, node status, and lifecycle outcome above, then report the verified result to the owner.",
    );
    return lines.join("\n");
  }

  /**
   * Scans unconsumed `pending_lifecycle_reports` after Hub startup (reconciling in-flight `pending`
   * records against current running version + detached runner status JSON), atomically marks
   * `consumed_at = now` before dispatch, and resumes `origin_session_id` with full diagnostics.
   */
  public async reconcileAndConsumePendingLifecycleReports(): Promise<{
    processed: number;
    resumedSessionIds: string[];
    deferredIds: string[];
  }> {
    if (this.lifecycleReconcileInFlight) {
      return { processed: 0, resumedSessionIds: [], deferredIds: [] };
    }
    this.lifecycleReconcileInFlight = true;
    let processed = 0;
    const resumedSessionIds: string[] = [];
    const deferredIds: string[] = [];

    try {
      this.ctx.orchestrator.recoverStuckClaimingSteerRecoveries();
      const unconsumed = this.ctx.orchestrator.listUnconsumedLifecycleReports(50);
      for (const report of unconsumed) {
        const statusFile = this.readLifecycleStatusFile(report.id);
        let reconcileStatus: LifecycleTerminalReportStatus | undefined;
        let summaryMd: string | null | undefined = report.summaryMd;
        const logPath: string | null | undefined = report.logPath ?? statusFile?.logPath ?? null;
        let completedAt: number | null | undefined = report.completedAt;

        if (report.status === "pending") {
          if (
            statusFile &&
            (statusFile.phase === "succeeded" ||
              statusFile.phase === "rolled_back" ||
              statusFile.phase === "failed")
          ) {
            reconcileStatus = statusFile.phase;
            summaryMd = statusFile.summaryMd ?? report.summaryMd;
            completedAt = statusFile.completedAt ?? Date.now();
          } else if (
            statusFile &&
            this.isPidAlive(statusFile.runnerPid) &&
            Date.now() - statusFile.updatedAt < 600_000
          ) {
            // Detached runner is still verifying health or rolling back — defer cleanly
            deferredIds.push(report.id);
            continue;
          } else {
            // Runner has exited or no live status file; reconcile against running Hub version
            if (statusFile?.rolledBack) {
              reconcileStatus = "rolled_back";
              summaryMd =
                statusFile.summaryMd ??
                `Reconciled on Hub startup: rollback recorded (${statusFile.rollbackReason ?? "health failure"}), running ${this.ctx.hubVersion}.`;
            } else if (report.action === "restart") {
              reconcileStatus = "succeeded";
              summaryMd = `Reconciled on Hub startup: restart completed, Hub healthy on ${this.ctx.hubVersion}.`;
            } else {
              const curNorm = this.ctx.hubVersion.replace(/^v/i, "");
              const fromNorm = report.fromVersion.replace(/^v/i, "");
              const targetNorm = report.targetRef.replace(/^v/i, "");
              if (curNorm === targetNorm || curNorm !== fromNorm) {
                reconcileStatus = "succeeded";
                summaryMd = `Reconciled on Hub startup: version transitioned ${report.fromVersion} -> ${this.ctx.hubVersion}.`;
              } else {
                reconcileStatus = "failed";
                summaryMd = `Reconciled on Hub startup: detached runner exited and Hub remains on ${this.ctx.hubVersion} (expected ${report.targetRef}).`;
              }
            }
            completedAt = Date.now();
          }
        } else if (statusFile?.summaryMd && !summaryMd) {
          summaryMd = statusFile.summaryMd;
        }

        // Atomic mark consumed_at = now BEFORE dispatching resume turn (exact-once guarantee!)
        const claimed = this.ctx.orchestrator.claimLifecycleReportForConsumption(report.id, {
          now: Date.now(),
          ...(reconcileStatus ? { reconcileStatus } : {}),
          summaryMd,
          logPath,
          completedAt,
        });
        if (!claimed) continue;
        processed += 1;

        if (!claimed.originSessionId) continue;
        const targetSess = this.resolveResumeTargetSession(claimed.originSessionId);
        if (!targetSess) continue;

        // Capture any unconsumed prompt_followup user_steers from the interrupted turn BEFORE
        // dispatching [LIFECYCLE_REPORT] so they automatically run immediately after this resume turn completes.
        this.ctx.orchestrator.enqueueUnconsumedSteersForRecovery(targetSess.id);

        const bot = this.ctx.orchestrator.getBot(targetSess.botId);
        const cwd =
          this.ctx.sessionLastCwd.get(targetSess.id) ??
          (targetSess.worktreePath?.trim() || undefined) ??
          (bot?.homeDir?.trim() || undefined) ??
          this.ctx.defaultCwd ??
          process.cwd();
        const userPrompt = this.buildLifecycleResumePrompt(claimed, statusFile);

        try {
          await this.ctx.services.turnLifecycle.submitTurnWithBriefRefreshAsync({
            callerId: "hub:lifecycle_resume",
            requestId: `lifecycle_resume_${claimed.id}`,
            sessionId: targetSess.id,
            cwd,
            userPrompt,
            useSandbox: this.ctx.defaultUseSandbox,
          });
          resumedSessionIds.push(targetSess.id);
        } catch (err) {
          console.error(
            `[nous hub] Failed to dispatch lifecycle resume turn for ${claimed.id} -> ${targetSess.id}:`,
            err,
          );
        }
      }

      for (const sid of this.ctx.orchestrator.listSessionsWithPendingSteerRecoveries()) {
        void this.ctx.services.outboxAndEvents.drainPendingSteerRecoveriesIfIdle(sid);
      }

      if (
        deferredIds.length > 0 &&
        this.lifecycleRetryAttempts < 60 &&
        this.ctx.isServerRunning()
      ) {
        this.lifecycleRetryAttempts += 1;
        const retryDelayMs = Math.min(2_000, Math.max(100, this.ctx.lifecycleResumeDelayMs || 1_000));
        if (this.lifecycleRetryTimer) {
          clearTimeout(this.lifecycleRetryTimer);
        }
        this.lifecycleRetryTimer = setTimeout(() => {
          this.lifecycleRetryTimer = null;
          void this.reconcileAndConsumePendingLifecycleReports().catch(() => undefined);
        }, retryDelayMs);
        this.lifecycleRetryTimer.unref?.();
      }
    } finally {
      this.lifecycleReconcileInFlight = false;
    }

    return { processed, resumedSessionIds, deferredIds };
  }

  public startStartupReconcileTimer(): void {
    this.lifecycleRetryAttempts = 0;
    if (this.ctx.lifecycleResumeDelayMs > 0) {
      this.lifecycleStartupTimer = setTimeout(() => {
        this.lifecycleStartupTimer = null;
        void this.reconcileAndConsumePendingLifecycleReports().catch(() => undefined);
      }, this.ctx.lifecycleResumeDelayMs);
      this.lifecycleStartupTimer.unref?.();
    }
  }

  public stopTimers(): void {
    if (this.lifecycleStartupTimer) {
      clearTimeout(this.lifecycleStartupTimer);
      this.lifecycleStartupTimer = null;
    }
    if (this.lifecycleRetryTimer) {
      clearTimeout(this.lifecycleRetryTimer);
      this.lifecycleRetryTimer = null;
    }
    if (this.drainAutoUndrainTimer) {
      clearTimeout(this.drainAutoUndrainTimer);
      this.drainAutoUndrainTimer = null;
    }
  }
}
