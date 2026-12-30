import {
  GuardrailError,
  type AgentAnomalyListFilter,
  type AgentAnomalyScanOptions,
  type AgentAnomalyScanResult,
} from "@nous/core-engine";
import {
  checkDraftHygiene,
  distillTrajectoryFriction,
  redactSecrets,
  TrajectoryDistillError,
  type TrajectoryDistilledProposal,
  type TrajectoryEventInput,
} from "@nous/knowledge";
import type {
  AgentAnomaly,
  AgentAnomalyStatus,
  AgentAnomalySummary,
  TrajectoryDistillSkippedItem,
} from "@nous/protocol";
import type { EnrichedSkillDraft, HubContext } from "../context.js";

export type EnrichedAgentAnomaly = AgentAnomaly & {
  botName: string | null;
  botSlug: string | null;
  sessionTitle: string | null;
};

export interface HubTrajectoryDistillResult {
  sessionId: string;
  anomalyId: string | null;
  arcsDetected: number;
  createdDrafts: EnrichedSkillDraft[];
  proposals: Array<{
    kind: TrajectoryDistilledProposal["kind"];
    title: string;
    sourceKind: "trajectory_distill";
    anomalyId: string | null;
    updateTargetSkill?: string;
    dedupSimilarity?: number;
  }>;
  skipped: TrajectoryDistillSkippedItem[];
}

export interface HubAnomalyScanResponse {
  scannedSessions: number;
  detectedCount: number;
  created: EnrichedAgentAnomaly[];
  updated: EnrichedAgentAnomaly[];
  autoResolved: EnrichedAgentAnomaly[];
  anomalies: EnrichedAgentAnomaly[];
  summary: AgentAnomalySummary;
  distilled?: {
    createdDrafts: EnrichedSkillDraft[];
    skipped: Array<TrajectoryDistillSkippedItem & { sessionId: string; anomalyId?: string | null }>;
  };
}

/**
 * Hub-layer orchestration for Native AgentOps Anomaly Detection and Trajectory Friction Distillation.
 * Keeps `HubContext` untouched for zero-conflict parallel integration via WeakMap singleton lookup.
 */
export class AnomalyService {
  private readonly scheduledSessionScans = new Set<string>();
  private stopped = false;

  constructor(private readonly ctx: HubContext) {}

  public stop(): void {
    this.stopped = true;
    this.scheduledSessionScans.clear();
  }

  private notifyCriticalAnomalies(
    candidates: EnrichedAgentAnomaly[],
    _autoResolved: EnrichedAgentAnomaly[],
  ): void {
    const now = Date.now();
    for (const anom of candidates) {
      if (anom.status !== "open" || anom.severity !== "critical") continue;
      if (anom.alertedAt !== null && anom.alertedAt !== undefined) continue;
      // Durable cross-restart gate: atomically claim alerted_at in SQLite before emitting
      if (!this.ctx.orchestrator.claimAgentAnomalyAlert(anom.id, now)) continue;

      const safeTitle = redactSecrets(anom.title);
      const safeSummary = redactSecrets(anom.summary);
      const payload = {
        anomalyId: anom.id,
        kind: anom.kind,
        severity: anom.severity,
        sessionId: anom.sessionId,
        botId: anom.botId,
        botName: anom.botName,
        sessionTitle: anom.sessionTitle ? redactSecrets(anom.sessionTitle) : null,
        title: safeTitle,
        summary: safeSummary,
        occurrenceCount: anom.occurrenceCount,
        firstSeenAt: anom.firstSeenAt,
        lastSeenAt: anom.lastSeenAt,
      };

      // Emit on CoreEventBus so UI WS bridge AND MobilePushService both receive it
      this.ctx.eventBus.emitDurable({
        seq: 0,
        eventId: `anom_${anom.id}`,
        sessionId: anom.sessionId,
        turnIndex: 0,
        generation: 1,
        kind: "anomaly_detected",
        payload,
        createdAt: now,
      });

      this.ctx.hooks.dispatchObserver("anomaly_detected", {
        sessionId: anom.sessionId,
        botId: anom.botId,
        payload,
      });
    }
  }

  /**
   * Schedules an asynchronous, non-blocking targeted anomaly scan for a single session
   * (triggered on durable `error` or `provider_failover` events).
   */
  public scheduleTargetedScan(sessionId: string): void {
    if (this.stopped || !sessionId || this.scheduledSessionScans.has(sessionId)) return;
    this.scheduledSessionScans.add(sessionId);
    setImmediate(() => {
      this.scheduledSessionScans.delete(sessionId);
      if (this.stopped) return;
      try {
        this.scanAnomalies({ sessionId });
      } catch {
        // Best-effort background scan must never crash Hub
      }
    });
  }

  public enrichAnomaly(anomaly: AgentAnomaly): EnrichedAgentAnomaly {
    const bot = this.ctx.orchestrator.getBot(anomaly.botId);
    const sess = this.ctx.orchestrator.getSession(anomaly.sessionId);
    return {
      ...anomaly,
      botName: bot?.name ?? null,
      botSlug: bot?.slug ?? null,
      sessionTitle: sess?.title ?? null,
    };
  }

  public listAnomalies(filters: AgentAnomalyListFilter = {}): {
    generatedAt: number;
    anomalies: EnrichedAgentAnomaly[];
    summary: AgentAnomalySummary;
  } {
    const now = filters.now ?? Date.now();
    const anomalies = this.ctx.orchestrator
      .listAgentAnomalies({ ...filters, now })
      .map((a) => this.enrichAnomaly(a));
    const summary = this.ctx.orchestrator.getAgentAnomalySummary(filters.windowHours, {
      ...(filters.botId ? { botId: filters.botId } : {}),
      ...(filters.sessionId ? { sessionId: filters.sessionId } : {}),
      now,
    });
    return {
      generatedAt: now,
      anomalies,
      summary,
    };
  }

  public updateStatus(
    anomalyId: string,
    status: AgentAnomalyStatus,
  ): EnrichedAgentAnomaly | null {
    const updated = this.ctx.orchestrator.updateAgentAnomalyStatus(anomalyId, status);
    if (!updated) return null;
    const enriched = this.enrichAnomaly(updated);
    this.ctx.broadcastUi({
      scope: "durable",
      event: {
        kind: "anomalies_updated",
        sessionId: updated.sessionId,
        payload: {
          action: "status_changed",
          anomalyId: updated.id,
          status: updated.status,
          kind: updated.kind,
        },
        createdAt: Date.now(),
      },
    });
    return enriched;
  }

  public scanAnomalies(
    opts: AgentAnomalyScanOptions & { autoDistill?: boolean } = {},
  ): HubAnomalyScanResponse {
    const { autoDistill, ...scanOpts } = opts;
    const scan: AgentAnomalyScanResult = this.ctx.orchestrator.scanAgentAnomalies(scanOpts);

    const created = scan.created.map((a) => this.enrichAnomaly(a));
    const updated = scan.updated.map((a) => this.enrichAnomaly(a));
    const escalatedToCritical = scan.escalatedToCritical.map((a) => this.enrichAnomaly(a));
    const autoResolved = scan.autoResolved.map((a) => this.enrichAnomaly(a));
    const anomalies = scan.anomalies.map((a) => this.enrichAnomaly(a));

    let distilled:
      | {
          createdDrafts: EnrichedSkillDraft[];
          skipped: Array<
            TrajectoryDistillSkippedItem & { sessionId: string; anomalyId?: string | null }
          >;
        }
      | undefined;

    const sleepReflectionEnabled = Boolean(this.ctx.services.sleepReflection?.isEnabled());
    if (autoDistill && !sleepReflectionEnabled) {
      const createdDrafts: EnrichedSkillDraft[] = [];
      const skipped: Array<
        TrajectoryDistillSkippedItem & { sessionId: string; anomalyId?: string | null }
      > = [];
      const seenSessions = new Set<string>();
      const candidateAnomalies = [...scan.created, ...scan.updated, ...scan.anomalies];

      for (const anom of candidateAnomalies) {
        if (anom.status !== "open") continue;
        if (seenSessions.has(anom.sessionId)) continue;
        seenSessions.add(anom.sessionId);

        const res = this.distillSessionTrajectory(anom.sessionId, {
          anomalyId: anom.id,
          skipOnL0: true,
        });
        createdDrafts.push(...res.createdDrafts);
        for (const sk of res.skipped) {
          skipped.push({ ...sk, sessionId: anom.sessionId, anomalyId: anom.id });
        }
      }

      distilled = { createdDrafts, skipped };
    }

    // Only newly created or newly escalated-to-critical anomalies may emit critical alerts;
    // historical pre-existing open anomalies must never re-alert across restarts.
    this.notifyCriticalAnomalies([...created, ...escalatedToCritical], autoResolved);

    if (created.length > 0 || autoResolved.length > 0) {
      this.ctx.broadcastUi({
        scope: "durable",
        event: {
          kind: "anomalies_updated",
          payload: {
            action: "scan",
            createdCount: created.length,
            updatedCount: updated.length,
            autoResolvedCount: autoResolved.length,
            openCount: scan.summary.open,
          },
          createdAt: Date.now(),
        },
      });
    }

    return {
      scannedSessions: scan.scannedSessions,
      detectedCount: scan.detectedCount,
      created,
      updated,
      autoResolved,
      anomalies,
      summary: scan.summary,
      ...(distilled ? { distilled } : {}),
    };
  }

  public distillSessionTrajectory(
    sessionId: string,
    opts: {
      anomalyId?: string | null;
      maxDrafts?: number;
      dedupThreshold?: number;
      skipOnL0?: boolean;
      turnIndex?: number;
    } = {},
  ): HubTrajectoryDistillResult {
    const sess = this.ctx.orchestrator.getSession(sessionId);
    if (!sess) {
      throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${sessionId}`);
    }

    const effPerm = this.ctx.orchestrator.getSessionEffectivePermission(sessionId);
    const isReadOnlyOrNonOwner = this.ctx.orchestrator.isReadOnlyOrNonOwnerSession(sessionId);
    const anomalyId = opts.anomalyId?.trim() || null;
    const linkedAnomaly = anomalyId ? this.ctx.orchestrator.getAgentAnomaly(anomalyId) : null;

    if (effPerm === "L0" || isReadOnlyOrNonOwner) {
      if (opts.skipOnL0) {
        return {
          sessionId,
          anomalyId,
          arcsDetected: 0,
          createdDrafts: [],
          proposals: [],
          skipped: [
            {
              reason: "forbidden_l0",
              detail: `Skipped trajectory distillation for L0 / read-only session "${sessionId}".`,
            },
          ],
        };
      }
      throw new TrajectoryDistillError(
        "FORBIDDEN_L0_DISTILL",
        `Refused to distill skill drafts from L0 / read-only session "${sessionId}".`,
      );
    }

    const rawEvents = this.ctx.orchestrator.listSessionEvents(sessionId, { tail: 2000 });
    const scopedEvents =
      opts.turnIndex !== undefined
        ? rawEvents.filter((ev) => ev.turnIndex === opts.turnIndex)
        : rawEvents;
    const trajectoryEvents: TrajectoryEventInput[] = scopedEvents.map((ev) => ({
      seq: ev.seq,
      turnIndex: ev.turnIndex,
      kind: ev.kind,
      payload: ev.payload,
      createdAt: ev.createdAt,
    }));

    const target = this.ctx.services.knowledge.resolveSessionBotTarget(sessionId);
    const existingSkills = this.ctx.knowledge.listSkillIndex(target);
    // Pass ALL drafts (proposed, rejected, applied) so owner-rejected drafts never resurrect
    // and already-applied drafts from the same session are not re-distilled.
    const existingDrafts = this.ctx.orchestrator.listSkillDrafts();

    const distilled = distillTrajectoryFriction({
      sessionId,
      events: trajectoryEvents,
      permissionLevel: effPerm,
      isReadOnlyOrNonOwner,
      throwOnL0: !opts.skipOnL0,
      existingSkills,
      pendingDrafts: existingDrafts,
      dedupThreshold: opts.dedupThreshold ?? 0.45,
      anomalyId,
      anomalySummary: linkedAnomaly?.summary ?? null,
      maxDrafts: opts.maxDrafts,
    });

    const createdDrafts: EnrichedSkillDraft[] = [];
    const hygieneRejectedSkipped: TrajectoryDistillSkippedItem[] = [];
    for (const proposal of distilled.proposals) {
      // Gate 1 hygiene check: NEVER emit raw /home/..., /Users/..., /tmp/..., brain/<uuid>,
      // recover-scratch-* / recover-python3-*, or leaked sess_* inside actionable instructions/title.
      // (Strip only the distiller's own provenance metadata lines referencing this sessionId.)
      const contentWithoutProvenance = proposal.contentMd
        .replace(
          /^_(?:Distilled automatically|Proposed update to existing skill)[^\n]*_$/gm,
          "",
        )
        .replace(/^- Source session:\s*`[^`]+`$/gm, "");
      const hygiene = checkDraftHygiene({
        kind: proposal.draftKind,
        title: proposal.title,
        contentMd: contentWithoutProvenance,
      });
      const blockingReasons = hygiene.reasons.filter(
        (r) => !r.startsWith("hygiene_hardcoded_tmp_path:"),
      );
      if (blockingReasons.length > 0) {
        hygieneRejectedSkipped.push({
          reason: "no_recovery_arc",
          matchedName: proposal.title,
          detail: `Filtered by Gate 1 hygiene guard: ${blockingReasons.join("; ")}`,
        });
        continue;
      }

      // Owner Approval Mandatory: ALWAYS persisted with status = 'proposed' (NEVER auto-committed to Git)
      const draft = this.ctx.orchestrator.createSkillDraft({
        kind: proposal.draftKind,
        sourceSession: sessionId,
        title: proposal.title,
        contentMd: proposal.contentMd,
        sourceKind: "trajectory_distill",
        anomalyId,
      });
      const enriched = this.ctx.services.knowledge.enrichDraftWithSourceBot(draft);
      createdDrafts.push(enriched);

      this.ctx.broadcastUi({
        scope: "durable",
        event: {
          kind: "draft_proposed",
          sessionId,
          payload: {
            draftId: draft.id,
            title: draft.title,
            sourceKind: draft.sourceKind,
            anomalyId: draft.anomalyId ?? null,
          },
          createdAt: Date.now(),
        },
      });
      this.ctx.services.knowledge.pushDraftCardToBoundChannels(sessionId, draft);
    }

    return {
      sessionId,
      anomalyId,
      arcsDetected: distilled.arcsDetected,
      createdDrafts,
      proposals: distilled.proposals.map((p) => ({
        kind: p.kind,
        title: p.title,
        sourceKind: p.sourceKind,
        anomalyId: p.anomalyId,
        ...(p.updateTargetSkill ? { updateTargetSkill: p.updateTargetSkill } : {}),
        ...(p.dedupSimilarity !== undefined ? { dedupSimilarity: p.dedupSimilarity } : {}),
      })),
      skipped: [...distilled.skipped, ...hygieneRejectedSkipped],
    };
  }
}

const anomalyServicesByCtx = new WeakMap<HubContext, AnomalyService>();

export function getAnomalyService(ctx: HubContext): AnomalyService {
  let svc = anomalyServicesByCtx.get(ctx);
  if (!svc) {
    svc = new AnomalyService(ctx);
    anomalyServicesByCtx.set(ctx, svc);
  }
  return svc;
}
