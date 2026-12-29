import { randomUUID } from "node:crypto";
import type { Hono } from "hono";
import { CoreOrchestrator, GuardrailError, previewCronSchedule } from "@nous/core-engine";
import { redactSecrets } from "@nous/knowledge";
import {
  CancelWakeupReasonSchema,
  CreateDecisionHttpInputSchema,
  DecisionAnswerInputSchema,
  DecisionDismissInputSchema,
  LifecycleDrainRequestSchema,
  LifecycleRestartRequestSchema,
  LifecycleUpgradeRequestSchema,
  type CronScheduleMode,
  type DecisionStatus,
} from "@nous/protocol";
import type { HubContext } from "../context.js";
import { ActiveSessionsRunningError } from "../services/lifecycle-service.js";
import { DismissFailedJobsBodySchema } from "../utils/http-helpers.js";

export function registerCronDecisionsLifecycleRoutes(app: Hono, ctx: HubContext): void {
  // Native Self-Lifecycle Management REST API (owner token / cookie authenticated)
  app.get("/api/v1/lifecycle/status", (c) => {
    const operationId = c.req.query("operationId")?.trim() || undefined;
    const rawLimit = Number(c.req.query("limit") ?? 20);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.trunc(rawLimit))) : 20;
    const payload = ctx.services.lifecycle.buildLifecycleStatusPayload(operationId, limit);
    if (operationId && !payload) {
      return c.json(
        {
          error: "LIFECYCLE_OPERATION_NOT_FOUND",
          message: `Unknown lifecycle operation: ${operationId}`,
        },
        404,
      );
    }
    return c.json(payload);
  });

  app.get("/api/v1/lifecycle/status/:operationId", (c) => {
    const operationId = c.req.param("operationId");
    const payload = ctx.services.lifecycle.buildLifecycleStatusPayload(operationId, 1);
    if (!payload) {
      return c.json(
        {
          error: "LIFECYCLE_OPERATION_NOT_FOUND",
          message: `Unknown lifecycle operation: ${operationId}`,
        },
        404,
      );
    }
    return c.json(payload);
  });

  app.get("/api/v1/lifecycle/drain", (c) => {
    const excludeSessionId = c.req.query("excludeSessionId")?.trim() || undefined;
    return c.json(ctx.services.lifecycle.getDrainStatus({ excludeSessionId }));
  });

  app.post("/api/v1/lifecycle/drain", async (c) => {
    try {
      const raw = await c.req.json().catch(() => ({}));
      const input = LifecycleDrainRequestSchema.parse(raw ?? {});
      const status = await ctx.services.lifecycle.enterDrainMode(input);
      return c.json(status, 200);
    } catch (err) {
      if (err instanceof Error && err.name === "ZodError") {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/lifecycle/undrain", (c) => {
    return c.json(ctx.services.lifecycle.exitDrainMode(), 200);
  });

  app.post("/api/v1/lifecycle/restart", async (c) => {
    try {
      const raw = await c.req.json().catch(() => ({}));
      const input = LifecycleRestartRequestSchema.parse(raw);
      const receipt = await ctx.services.lifecycle.launchLifecycleOperation({
        action: "restart",
        profile: input.profile,
        target: input.target,
        healthTimeoutSec: input.healthTimeoutSec,
        noRollback: false,
        detached: input.detached,
        force: input.force,
        drainWaitMs: input.drainWaitMs,
        reportSessionId: input.reportSessionId ?? null,
        reportBotId: input.reportBotId ?? null,
      });
      return c.json(receipt, 202);
    } catch (err) {
      if (err instanceof ActiveSessionsRunningError) {
        return c.json(
          {
            error: err.code,
            message: err.message,
            activeSessions: err.activeSessions,
          },
          409,
        );
      }
      throw err;
    }
  });

  app.post("/api/v1/lifecycle/upgrade", async (c) => {
    try {
      const raw = await c.req.json().catch(() => ({}));
      const input = LifecycleUpgradeRequestSchema.parse(raw);
      const receipt = await ctx.services.lifecycle.launchLifecycleOperation({
        action: "upgrade",
        profile: input.profile,
        target: input.target,
        fromRelease: input.fromRelease,
        fromLocal: input.fromLocal,
        releaseBaseUrl: input.releaseBaseUrl,
        installDir: input.installDir,
        healthTimeoutSec: input.healthTimeoutSec,
        noRollback: input.noRollback,
        detached: input.detached,
        force: input.force,
        drainWaitMs: input.drainWaitMs,
        reportSessionId: input.reportSessionId ?? null,
        reportBotId: input.reportBotId ?? null,
      });
      return c.json(receipt, 202);
    } catch (err) {
      if (err instanceof ActiveSessionsRunningError) {
        return c.json(
          {
            error: err.code,
            message: err.message,
            activeSessions: err.activeSessions,
          },
          409,
        );
      }
      throw err;
    }
  });

  // Structured Decision Cards API (`nous_ask_decision`)
  app.get("/api/v1/decisions", (c) => {
    try {
      const rawStatus = c.req.query("status")?.trim();
      const status = (rawStatus && rawStatus.length > 0 ? rawStatus : "all") as
        | DecisionStatus
        | "all";
      const sessionId = c.req.query("sessionId")?.trim() || undefined;
      const botId = c.req.query("botId")?.trim() || undefined;
      const rawLimit = c.req.query("limit");
      const limit = rawLimit !== undefined ? Number(rawLimit) : undefined;
      const decisions = ctx.orchestrator
        .listDecisionRequests({ status, sessionId, botId, limit })
        .map((d) => ctx.services.decisions.enrichDecisionRequest(d));
      return c.json({ decisions });
    } catch (err) {
      if (err instanceof Error && err.name === "ZodError") {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/decisions", async (c) => {
    try {
      const raw = (await c.req.json().catch(() => ({}))) as unknown;
      const parsed = CreateDecisionHttpInputSchema.parse(raw ?? {});
      const safeTitle = redactSecrets(parsed.title);
      const safeQuestion = redactSecrets(parsed.question);
      const safeContextMd = parsed.contextMd ? redactSecrets(parsed.contextMd) : undefined;
      const safeOptions = parsed.options.map((opt) => ({
        ...(opt.id ? { id: opt.id } : {}),
        label: redactSecrets(opt.label),
        ...(opt.description ? { description: redactSecrets(opt.description) } : {}),
        ...(opt.recommended === true ? { recommended: true } : {}),
        ...(opt.grantBundle && opt.grantBundle.length > 0
          ? {
              grantBundle: opt.grantBundle.map((item) => ({
                matchedRule: item.matchedRule,
                targetScope: redactSecrets(item.targetScope),
                ttlMs: item.ttlMs,
                ...(item.label ? { label: redactSecrets(item.label) } : {}),
              })),
            }
          : {}),
      }));
      ctx.services.decisions.validateOptionGrantBundles(safeOptions);
      const decision = ctx.orchestrator.createDecisionRequest({
        sessionId: parsed.sessionId,
        ...(parsed.botId ? { botId: parsed.botId } : {}),
        title: safeTitle,
        ...(safeContextMd ? { contextMd: safeContextMd } : {}),
        question: safeQuestion,
        options: safeOptions,
        multiSelect: parsed.multiSelect,
        allowCustomText: parsed.allowCustomText,
      });
      ctx.services.decisions.broadcastDecisionsUpdated("created", decision);
      return c.json(
        {
          ok: true,
          decision: ctx.services.decisions.enrichDecisionRequest(decision),
        },
        201,
      );
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status = err.code === "SESSION_NOT_FOUND" ? 404 : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.get("/api/v1/decisions/:id", (c) => {
    const dec = ctx.orchestrator.getDecisionRequest(c.req.param("id"));
    if (!dec) {
      return c.json(
        { error: "DECISION_NOT_FOUND", message: `Unknown decision request: ${c.req.param("id")}` },
        404,
      );
    }
    return c.json({ decision: ctx.services.decisions.enrichDecisionRequest(dec) });
  });

  app.post("/api/v1/decisions/:id/answer", async (c) => {
    try {
      const decisionId = c.req.param("id");
      const raw = (await c.req.json().catch(() => ({}))) as unknown;
      const parsed = DecisionAnswerInputSchema.parse(raw ?? {});
      const resolved = ctx.services.decisions.answerDecisionWithGrantBundle(decisionId, {
        selectedOptionIds: parsed.selectedOptionIds,
        customText: parsed.customText,
        answeredBy: parsed.answeredBy ?? "owner",
        skipGrantBundle: parsed.skipGrantBundle,
      });
      let resumed = false;
      if (resolved.shouldResume) {
        resumed = await ctx.services.decisions.dispatchPendingDecisionResumes(
          resolved.decision.sessionId,
        );
      }
      return c.json({
        ok: true,
        decision: ctx.services.decisions.enrichDecisionRequest(resolved.decision),
        resumed,
        mintedGrants: resolved.mintedGrants,
        ...(resolved.supersededReason ? { supersededReason: resolved.supersededReason } : {}),
      });
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status =
          err.code === "DECISION_NOT_FOUND"
            ? 404
            : err.code === "DECISION_ALREADY_RESOLVED"
              ? 409
              : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/decisions/:id/dismiss", async (c) => {
    try {
      const decisionId = c.req.param("id");
      const raw = (await c.req.json().catch(() => ({}))) as unknown;
      const parsed = DecisionDismissInputSchema.parse(raw ?? {});
      const dismissed = ctx.orchestrator.dismissDecisionRequest(decisionId, {
        dismissedBy: parsed.dismissedBy ?? "owner",
        reason: parsed.reason,
      });
      ctx.services.decisions.broadcastDecisionsUpdated("dismissed", dismissed);
      return c.json({
        ok: true,
        decision: ctx.services.decisions.enrichDecisionRequest(dismissed),
        resumed: false,
      });
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status =
          err.code === "DECISION_NOT_FOUND"
            ? 404
            : err.code === "DECISION_ALREADY_RESOLVED"
              ? 409
              : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  // Jobs dismiss & retry APIs
  app.post("/api/v1/jobs/dismiss-failed", async (c) => {
    try {
      const raw = (await c.req.json().catch(() => ({}))) as unknown;
      const parsed = DismissFailedJobsBodySchema.parse(raw ?? {});
      const dismissedCount = ctx.orchestrator.dismissFailedJobs(parsed.jobIds);
      ctx.broadcastUi({
        scope: "durable",
        event: {
          kind: "jobs_updated",
          payload: {
            action: "dismiss_failed",
            dismissedCount,
            ...(parsed.jobIds ? { jobIds: parsed.jobIds } : {}),
          },
          createdAt: Date.now(),
        },
      });
      return c.json({ ok: true, dismissedCount });
    } catch (err) {
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/jobs/:id/dismiss", (c) => {
    const jobId = c.req.param("id");
    const dismissed = ctx.orchestrator.dismissJob(jobId);
    if (!dismissed) {
      return c.json({ error: "JOB_NOT_FOUND", message: `Unknown job: ${jobId}` }, 404);
    }
    ctx.broadcastUi({
      scope: "durable",
      event: {
        kind: "jobs_updated",
        payload: { action: "dismiss", jobId },
        createdAt: Date.now(),
      },
    });
    return c.json({ ok: true, jobId, dismissed: true });
  });

  app.post("/api/v1/jobs/:id/retry", async (c) => {
    try {
      const jobId = c.req.param("id");
      const job = ctx.orchestrator.getJob(jobId);
      if (!job) {
        return c.json({ error: "JOB_NOT_FOUND", message: `Unknown job: ${jobId}` }, 404);
      }

      // If this failed job came from a scheduled cron job that still exists, re-run it cleanly.
      if (job.cronJobId) {
        const cronJob = ctx.orchestrator.getCronJob(job.cronJobId);
        if (cronJob && cronJob.kind === "turn" && cronJob.prompt) {
          const cronRes = await ctx.services.outboxAndEvents.executeCronJob(cronJob, new Date(), {
            manual: true,
          });
          return c.json({
            ok: true,
            jobId,
            sessionId: cronRes.sessionId ?? job.sessionId,
            runId: cronRes.runId,
            retriedVia: "cron",
          });
        }
      }

      const session = ctx.orchestrator.getSession(job.sessionId);
      if (!session || session.archived || session.status === "closed") {
        return c.json(
          {
            error: "SESSION_NOT_FOUND",
            message: `Session "${job.sessionId}" is archived, closed, or no longer exists`,
          },
          404,
        );
      }
      if (session.status === "running" || session.status === "checkpointing") {
        return c.json(
          {
            error: "SESSION_BUSY",
            message: `Session "${session.id}" is currently ${session.status}; wait for it to finish before retrying`,
          },
          409,
        );
      }
      const bot = ctx.orchestrator.getBot(session.botId);
      if (!bot) {
        return c.json({ error: "BOT_NOT_FOUND", message: `Unknown bot: ${session.botId}` }, 404);
      }

      // Walk backward from the tail using `beforeSeq` pagination so sessions with >100 events
      // (or a single failed turn with >100 tool calls) always locate the true failed turn's prompt.
      const PAGE_SIZE = 200;
      const MAX_PAGES = 50;
      let targetTurnIndex: number | null = null;
      let exactMatch: { prompt: string; artifacts?: unknown[] } | null = null;
      let fallbackAtOrBeforeJob: { prompt: string; artifacts?: unknown[] } | null = null;
      let fallbackLatest: { prompt: string; artifacts?: unknown[] } | null = null;
      const jobCutoffAt = job.finishedAt ?? Number.MAX_SAFE_INTEGER;
      let beforeSeq: number | undefined;

      for (let page = 0; page < MAX_PAGES; page += 1) {
        const chunk =
          beforeSeq === undefined
            ? ctx.orchestrator.listSessionEvents(session.id, { tail: PAGE_SIZE })
            : ctx.orchestrator.listSessionEvents(session.id, { beforeSeq, limit: PAGE_SIZE });
        if (chunk.length === 0) break;

        let earliestCreatedAtInChunk = Number.MAX_SAFE_INTEGER;
        for (let i = chunk.length - 1; i >= 0; i -= 1) {
          const ev = chunk[i];
          if (!ev) continue;
          if (ev.createdAt < earliestCreatedAtInChunk) {
            earliestCreatedAtInChunk = ev.createdAt;
          }
          const payload =
            ev.payload && typeof ev.payload === "object" && !Array.isArray(ev.payload)
              ? (ev.payload as Record<string, unknown>)
              : null;

          if (
            targetTurnIndex === null &&
            typeof payload?.runId === "string" &&
            payload.runId === job.runId
          ) {
            targetTurnIndex = ev.turnIndex;
          }

          if (ev.kind === "user_msg" || ev.kind === "child_report") {
            const rawText =
              typeof payload?.text === "string"
                ? payload.text
                : typeof payload?.userPrompt === "string"
                  ? payload.userPrompt
                  : "";
            if (rawText.trim().length === 0) continue;
            const candidate = {
              prompt: rawText,
              ...(Array.isArray(payload?.artifacts) && payload.artifacts.length > 0
                ? { artifacts: payload.artifacts }
                : {}),
            };
            if (!fallbackLatest) {
              fallbackLatest = candidate;
            }
            if (!fallbackAtOrBeforeJob && ev.createdAt <= jobCutoffAt) {
              fallbackAtOrBeforeJob = candidate;
            }
            const matchesJobTimestamp =
              ev.createdAt === job.createdAt && ev.generation === job.generation;
            const matchesJobTurn =
              targetTurnIndex !== null &&
              ev.turnIndex === targetTurnIndex &&
              ev.generation === job.generation;
            if (matchesJobTimestamp || matchesJobTurn) {
              exactMatch = candidate;
              break;
            }
          }
        }

        if (exactMatch) break;
        if (
          fallbackAtOrBeforeJob &&
          targetTurnIndex === null &&
          earliestCreatedAtInChunk < job.createdAt - 60_000
        ) {
          break;
        }
        const nextBeforeSeq = chunk[0]?.seq;
        if (nextBeforeSeq === undefined || nextBeforeSeq <= 1 || chunk.length < PAGE_SIZE) {
          break;
        }
        beforeSeq = nextBeforeSeq;
      }

      const resolvedPrompt = exactMatch ?? fallbackAtOrBeforeJob ?? fallbackLatest;
      const lastUserPrompt = resolvedPrompt?.prompt ?? null;
      const lastArtifacts = resolvedPrompt?.artifacts;

      if (!lastUserPrompt) {
        return c.json(
          {
            error: "NO_RETRYABLE_PROMPT",
            message: "Could not locate the failed turn's original prompt in session history",
          },
          400,
        );
      }

      const effectiveCwd =
        ctx.sessionLastCwd.get(session.id) ?? session.worktreePath ?? bot.homeDir;
      const receipt = await ctx.services.turnLifecycle.submitTurnWithBriefRefreshAsync({
        callerId: "needs-you-retry",
        requestId: `retry_${jobId}_${randomUUID().slice(0, 8)}`,
        sessionId: session.id,
        userPrompt: lastUserPrompt,
        cwd: effectiveCwd,
        ...(job.cronJobId ? { cronJobId: job.cronJobId } : {}),
        ...(lastArtifacts ? { artifacts: lastArtifacts } : {}),
        useSandbox: ctx.defaultUseSandbox,
      });

      return c.json({
        ok: true,
        jobId,
        sessionId: receipt.sessionId,
        runId: receipt.runId,
        retriedVia: "session",
      });
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, 409);
      }
      throw err;
    }
  });

  // Hub Cron & One-Shot Wakeup API
  app.get("/api/v1/cron/preview", (c) => {
    const expr = c.req.query("expr") ?? "";
    const timezone = c.req.query("timezone")?.trim() || undefined;
    const rawCount = c.req.query("count");
    const parsedCount = rawCount !== undefined ? Number(rawCount) : 5;
    const count = Number.isFinite(parsedCount)
      ? Math.max(1, Math.min(20, Math.trunc(parsedCount)))
      : 5;
    return c.json(previewCronSchedule(expr, timezone, count));
  });

  app.get("/api/v1/cron/:id/runs", (c) => {
    const id = c.req.param("id");
    const cronJob = ctx.orchestrator.getCronJob(id);
    if (!cronJob) {
      return c.json({ error: "CRON_NOT_FOUND", message: `Unknown cron job: ${id}` }, 404);
    }
    const rawLimit = c.req.query("limit");
    const parsedLimit = rawLimit !== undefined ? Number(rawLimit) : 20;
    const limit = Number.isFinite(parsedLimit)
      ? Math.max(1, Math.min(100, Math.trunc(parsedLimit)))
      : 20;
    const runs = ctx.orchestrator.listCronJobRuns(id, limit);
    return c.json({ cronJobId: id, runs });
  });

  app.get("/api/v1/cron", (c) => {
    const modeParam = c.req.query("scheduleMode")?.trim() || c.req.query("mode")?.trim();
    const scheduleMode: CronScheduleMode | undefined =
      modeParam === "once" || modeParam === "recurring" ? modeParam : undefined;
    const sessionId = c.req.query("sessionId")?.trim() || undefined;
    const includeRolloverChainParam = c.req.query("includeRolloverChain");
    const includeRolloverChain =
      includeRolloverChainParam === "true" || includeRolloverChainParam === "1";
    const botId = c.req.query("botId")?.trim() || undefined;
    const activeOnlyParam = c.req.query("activeOnly");
    const activeOnly = activeOnlyParam === "true" || activeOnlyParam === "1";
    const includeCompletedParam = c.req.query("includeCompleted");
    const includeCompleted = includeCompletedParam === "true" || includeCompletedParam === "1";

    let sessionIds: string[] | undefined;
    if (sessionId && includeRolloverChain) {
      try {
        const chain = ctx.orchestrator.getSessionRolloverChain(sessionId);
        sessionIds = chain.generations.map((g) => g.sessionId);
      } catch {
        sessionIds = [sessionId];
      }
    }

    const excludeFiredOnce = !activeOnly && !includeCompleted;
    return c.json({
      jobs: ctx.orchestrator.listCronJobs({
        ...(scheduleMode ? { scheduleMode } : {}),
        ...(sessionIds ? { sessionIds } : sessionId ? { sessionId } : {}),
        ...(botId ? { botId } : {}),
        ...(activeOnly ? { activeOnly } : {}),
        ...(excludeFiredOnce ? { excludeFiredOnce } : {}),
      }),
    });
  });

  app.post("/api/v1/cron", async (c) => {
    try {
      const raw = (await c.req.json()) as Record<string, unknown>;
      const scheduleMode = (raw.scheduleMode ?? raw.mode ?? "recurring") as CronScheduleMode;
      let resolvedRunAt: number | undefined;
      if (typeof raw.runAt === "number" && Number.isFinite(raw.runAt)) {
        resolvedRunAt = Math.trunc(raw.runAt);
      } else if (typeof raw.runAt === "string" && raw.runAt.trim()) {
        const parsedMs = Date.parse(raw.runAt.trim());
        if (!Number.isFinite(parsedMs)) {
          return c.json(
            {
              error: "INVALID_RUN_AT",
              message: `Invalid ISO-8601 runAt timestamp: "${raw.runAt}"`,
            },
            400,
          );
        }
        resolvedRunAt = parsedMs;
      } else if (typeof raw.delaySeconds === "number" && Number.isFinite(raw.delaySeconds)) {
        if (raw.delaySeconds < 1 || raw.delaySeconds > 604_800) {
          return c.json(
            { error: "INVALID_DELAY_SECONDS", message: "delaySeconds must be between 1 and 604800" },
            400,
          );
        }
        resolvedRunAt = Date.now() + Math.round(raw.delaySeconds * 1000);
      }
      const job = ctx.orchestrator.createCronJob({
        ...(typeof raw.id === "string" ? { id: raw.id } : {}),
        name: String(raw.name ?? (scheduleMode === "once" ? "Scheduled wakeup" : "")),
        scheduleMode,
        cronExpr: typeof raw.cronExpr === "string" ? raw.cronExpr : "",
        ...(typeof raw.timezone === "string" ? { timezone: raw.timezone } : {}),
        ...(resolvedRunAt !== undefined ? { runAt: resolvedRunAt } : {}),
        ...(typeof raw.autoDelete === "boolean" ? { autoDelete: raw.autoDelete } : {}),
        kind:
          raw.kind === "turn" || raw.kind === "compaction" || raw.kind === "webhook_ping"
            ? raw.kind
            : "turn",
        ...(typeof raw.botId === "string" ? { botId: raw.botId } : {}),
        ...(typeof raw.sessionId === "string" ? { sessionId: raw.sessionId } : {}),
        ...(typeof raw.cwd === "string" ? { cwd: raw.cwd } : {}),
        ...(typeof raw.prompt === "string" ? { prompt: raw.prompt } : {}),
        ...(typeof raw.enabled === "boolean" ? { enabled: raw.enabled } : {}),
      });
      ctx.broadcastUi({
        scope: "durable",
        event: {
          kind: "cron_updated",
          ...(job.sessionId ? { sessionId: job.sessionId } : {}),
          payload: {
            action: "created",
            cronJobId: job.id,
            scheduleMode: job.scheduleMode,
            ...(job.sessionId ? { sessionId: job.sessionId } : {}),
          },
          createdAt: Date.now(),
        },
      });
      return c.json({ job }, 201);
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      throw err;
    }
  });

  app.patch("/api/v1/cron/:id", async (c) => {
    try {
      const id = c.req.param("id");
      const body = (await c.req.json()) as Parameters<CoreOrchestrator["updateCronJob"]>[1];
      const job = ctx.orchestrator.updateCronJob(id, body);
      if (!job) {
        return c.json({ error: "CRON_NOT_FOUND", message: `Unknown cron job: ${id}` }, 404);
      }
      ctx.broadcastUi({
        scope: "durable",
        event: {
          kind: "cron_updated",
          ...(job.sessionId ? { sessionId: job.sessionId } : {}),
          payload: {
            action: "updated",
            cronJobId: job.id,
            scheduleMode: job.scheduleMode,
            ...(job.sessionId ? { sessionId: job.sessionId } : {}),
          },
          createdAt: Date.now(),
        },
      });
      return c.json({ job });
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/cron/:id/run", async (c) => {
    const id = c.req.param("id");
    const job = ctx.orchestrator.getCronJob(id);
    if (!job) {
      return c.json({ error: "CRON_NOT_FOUND", message: `Unknown cron job: ${id}` }, 404);
    }
    const now = new Date();
    let deleted = false;
    if (job.scheduleMode === "once") {
      if (!job.enabled || (job.firedAt !== null && job.firedAt !== undefined)) {
        return c.json(
          {
            error: "CRON_ALREADY_FIRED",
            message: `One-shot wakeup ${id} has already fired or is disabled`,
          },
          409,
        );
      }
      const claimed = ctx.orchestrator.claimManualOneShotCronJob(job.id, now.getTime());
      if (!claimed.claimed) {
        return c.json(
          {
            error: "CRON_ALREADY_CLAIMED",
            message: `One-shot wakeup ${id} was already claimed concurrently`,
          },
          409,
        );
      }
      deleted = claimed.deleted;
    } else {
      ctx.orchestrator.markCronJobRan(job.id, now.getTime());
    }
    const runInfo = await ctx.services.outboxAndEvents.executeCronJob(job, now, { manual: true });
    if (runInfo.deferred) {
      deleted = false;
    }
    ctx.broadcastUi({
      scope: "durable",
      event: {
        kind: "cron_updated",
        ...(runInfo.sessionId ?? job.sessionId ? { sessionId: runInfo.sessionId ?? job.sessionId } : {}),
        payload: {
          action: runInfo.deferred ? "deferred" : "triggered",
          cronJobId: job.id,
          scheduleMode: job.scheduleMode,
          ...(runInfo.sessionId ?? job.sessionId ? { sessionId: runInfo.sessionId ?? job.sessionId } : {}),
        },
        createdAt: now.getTime(),
      },
    });
    return c.json({
      ok: true,
      job: ctx.orchestrator.getCronJob(id),
      ...(deleted ? { deleted: true } : {}),
      ...runInfo,
    });
  });

  app.post("/api/v1/cron/:id/cancel", async (c) => {
    const id = c.req.param("id");
    let rawBody: Record<string, unknown> = {};
    try {
      const parsed = await c.req.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        rawBody = parsed as Record<string, unknown>;
      }
    } catch {
      // Optional JSON body — empty body is allowed
    }

    let safeReason: string | undefined;
    if (rawBody.reason !== undefined && rawBody.reason !== null) {
      const parsedReason = CancelWakeupReasonSchema.safeParse(rawBody.reason);
      if (!parsedReason.success) {
        return c.json(
          {
            error: "INVALID_CANCEL_REASON",
            message: parsedReason.error.issues.map((i) => i.message).join("; "),
          },
          400,
        );
      }
      const redacted = redactSecrets(parsedReason.data).trim();
      if (redacted) safeReason = redacted;
    }

    const callerSessionId =
      typeof rawBody.sessionId === "string" && rawBody.sessionId.trim().length > 0
        ? rawBody.sessionId.trim()
        : undefined;
    const callerBotId = callerSessionId
      ? ctx.orchestrator.getSession(callerSessionId)?.botId
      : undefined;

    try {
      const res = ctx.orchestrator.cancelOneShotWakeup(id, {
        ...(callerSessionId ? { sessionId: callerSessionId } : {}),
        ...(callerBotId ? { botId: callerBotId } : {}),
        ...(safeReason ? { reason: safeReason } : {}),
      });
      if (res.cancelled) {
        ctx.broadcastUi({
          scope: "durable",
          event: {
            kind: "cron_updated",
            ...(res.job.sessionId ? { sessionId: res.job.sessionId } : {}),
            payload: {
              action: "cancelled",
              cronJobId: res.job.id,
              scheduleMode: "once",
              ...(res.job.sessionId ? { sessionId: res.job.sessionId } : {}),
              ...(res.job.cancelledAt ? { cancelledAt: res.job.cancelledAt } : {}),
              ...(res.job.cancelledBySessionId
                ? { cancelledBySessionId: res.job.cancelledBySessionId }
                : {}),
              ...(res.job.cancelReason ? { cancelReason: res.job.cancelReason } : {}),
            },
            createdAt: Date.now(),
          },
        });
      }
      return c.json({
        ok: true,
        wakeupId: res.job.id,
        cancelled: res.cancelled,
        ...(res.alreadyFired ? { alreadyFired: true } : {}),
        ...(res.job.cancelledAt ? { cancelledAt: res.job.cancelledAt } : {}),
        ...(res.job.cancelledBySessionId
          ? { cancelledBySessionId: res.job.cancelledBySessionId }
          : {}),
        ...(res.job.cancelReason ? { cancelReason: res.job.cancelReason } : {}),
        ...(res.job.sessionId ? { targetSessionId: res.job.sessionId } : {}),
        crossSessionNotified: res.crossSessionNotified,
        job: res.job,
      });
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status =
          err.code === "WAKEUP_NOT_FOUND"
            ? 404
            : err.code === "FORBIDDEN_WAKEUP_SCOPE"
              ? 403
              : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      throw err;
    }
  });

  app.post("/api/v1/cron/tick", async (c) => {
    const triggered = await ctx.cron.tick(new Date());
    return c.json({ triggered });
  });

  app.delete("/api/v1/cron/:id", (c) => {
    const id = c.req.param("id");
    const existing = ctx.orchestrator.getCronJob(id);
    const ok = ctx.orchestrator.deleteCronJob(id);
    if (ok) {
      ctx.broadcastUi({
        scope: "durable",
        event: {
          kind: "cron_updated",
          ...(existing?.sessionId ? { sessionId: existing.sessionId } : {}),
          payload: {
            action: "deleted",
            cronJobId: id,
            ...(existing ? { scheduleMode: existing.scheduleMode } : {}),
            ...(existing?.sessionId ? { sessionId: existing.sessionId } : {}),
          },
          createdAt: Date.now(),
        },
      });
    }
    return c.json({ deleted: ok });
  });
}
