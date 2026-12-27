import type { Hono } from "hono";
import { GuardrailError } from "@nous/core-engine";
import { redactSecrets } from "@nous/knowledge";
import {
  EXTERNAL_DELEGATION_SUMMARY_MAX_CHARS,
  ExternalDelegationCallbackInputSchema,
  ExternalDelegationCreateInputSchema,
  ExternalDelegationUpdateInputSchema,
  FederationDelegateInputSchema,
  type ExternalDelegationRecord,
} from "@nous/protocol";
import { extractBearerToken } from "../auth.js";
import type { HubContext } from "../context.js";

export interface ExternalDelegationWakeupOutcome {
  woke: boolean;
  targetSessionId: string | null;
  runId?: string;
  mode: "submitted_turn" | "queued_pending_report" | "parent_unavailable" | "skipped";
}

export function buildExternalDelegationCallbackUrl(
  ctx: HubContext,
  externalDelegationId: string,
  headers?: { host?: string; xForwardedProto?: string },
): string {
  const baseUrl = headers ? ctx.resolveRequestBaseUrl(headers) : ctx.getBaseUrl();
  return `${baseUrl}/api/v1/federation/callbacks/${encodeURIComponent(externalDelegationId)}`;
}

export function broadcastExternalDelegationUpdated(
  ctx: HubContext,
  record: ExternalDelegationRecord,
  action: "created" | "updated" | "callback",
): void {
  const activeParent = ctx.orchestrator.resolveActiveExternalDelegationParent(
    record.parentSessionId,
  );
  const eventSessionId = activeParent?.id ?? record.parentSessionId;
  const derivedParent = ctx.orchestrator.getSessionWithDerivedState(eventSessionId);
  ctx.broadcastUi({
    scope: "durable",
    event: {
      kind: "external_delegation_updated",
      sessionId: eventSessionId,
      rootSessionId: record.rootSessionId,
      ...(record.workstreamId ? { workstreamId: record.workstreamId } : {}),
      payload: {
        action,
        delegation: record,
        externalDelegationId: record.id,
        parentSessionId: record.parentSessionId,
        activeParentSessionId: eventSessionId,
        rootSessionId: record.rootSessionId,
        ...(derivedParent
          ? {
              parentDerivedState: derivedParent.derivedState,
              parentActiveDelegationsCount: derivedParent.activeDelegationsCount ?? 0,
              parentActiveDelegationTargets: derivedParent.activeDelegationTargets ?? [],
            }
          : {}),
        ...(record.workstreamId ? { workstreamId: record.workstreamId } : {}),
      },
      createdAt: Date.now(),
    },
  });
}

export function formatExternalDelegationWakeupPrompt(
  records: readonly ExternalDelegationRecord[],
): string {
  if (records.length === 0) {
    return "[EXTERNAL_DELEGATION_UPDATE]\nExternal delegation status updated.";
  }

  if (records.length === 1) {
    const r = records[0]!;
    const lines = [
      "[EXTERNAL_DELEGATION_UPDATE]",
      `External delegation "${redactSecrets(r.title)}" on "${redactSecrets(r.targetHubLabel)}" (bot=${redactSecrets(r.targetBotName)}, remoteSession=${r.remoteSessionId}) finished with status "${r.status}".`,
      `- externalDelegationId: ${r.id}`,
      `- status: ${r.status}`,
      `- stepCount: ${r.stepCount}`,
    ];
    if (r.branchName) {
      lines.push(`- branch: ${redactSecrets(r.branchName)}`);
    }
    if (r.prUrl) {
      lines.push(`- prUrl: ${redactSecrets(r.prUrl)}`);
    }
    if (r.remoteHubUrl) {
      lines.push(`- remoteHubUrl: ${redactSecrets(r.remoteHubUrl)}`);
    }
    if (r.summary) {
      lines.push(
        `- summary: ${redactSecrets(r.summary).slice(0, EXTERNAL_DELEGATION_SUMMARY_MAX_CHARS)}`,
      );
    }
    return lines.join("\n");
  }

  const batchKey = records[0]?.batchKey ?? "batch";
  const completedCount = records.filter((r) => r.status === "completed").length;
  const failedCount = records.filter((r) => r.status === "failed").length;
  const cancelledCount = records.filter((r) => r.status === "cancelled").length;
  const lines = [
    "[EXTERNAL_DELEGATION_UPDATE]",
    `External delegation batch "${redactSecrets(batchKey)}" reached terminal state (${completedCount}/${records.length} completed, ${failedCount} failed, ${cancelledCount} cancelled):`,
  ];

  records.forEach((r, idx) => {
    const meta = [
      `id=${r.id}`,
      `remoteSession=${r.remoteSessionId}`,
      `steps=${r.stepCount}`,
      ...(r.branchName ? [`branch=${redactSecrets(r.branchName)}`] : []),
      ...(r.prUrl ? [`pr=${redactSecrets(r.prUrl)}`] : []),
    ];
    lines.push(
      `${idx + 1}. [${r.status}] ${redactSecrets(r.targetHubLabel)} / ${redactSecrets(r.targetBotName)} — ${redactSecrets(r.title)} (${meta.join(", ")})`,
    );
    if (r.summary) {
      lines.push(
        `   Summary: ${redactSecrets(r.summary).slice(0, Math.min(800, EXTERNAL_DELEGATION_SUMMARY_MAX_CHARS))}`,
      );
    }
  });

  return lines.join("\n");
}

/**
 * Resolves the active parent session (following rollover chains cleanly) and wakes it with
 * a sanitized `[EXTERNAL_DELEGATION_UPDATE]` report:
 * - If the active parent is `idle`, submits a turn immediately (`eventKind: "child_report"`).
 * - If the active parent is busy (`running` / `awaiting_approval` / `paused` / `checkpointing`),
 *   enqueues into `pending_child_reports` so `flushQueuedChildReportsIfIdle` delivers it once idle.
 */
export async function dispatchExternalDelegationWakeup(
  ctx: HubContext,
  parentSessionId: string,
  wakeRecords: readonly ExternalDelegationRecord[],
): Promise<ExternalDelegationWakeupOutcome> {
  if (wakeRecords.length === 0) {
    return { woke: false, targetSessionId: null, mode: "skipped" };
  }

  const activeParent = ctx.orchestrator.resolveActiveExternalDelegationParent(parentSessionId);
  if (!activeParent) {
    return { woke: false, targetSessionId: null, mode: "parent_unavailable" };
  }

  const prompt = formatExternalDelegationWakeupPrompt(wakeRecords);
  const parentBot = ctx.orchestrator.getBot(activeParent.botId);
  const cwd =
    ctx.sessionLastCwd.get(activeParent.id) ??
    (activeParent.worktreePath?.trim() || undefined) ??
    (parentBot?.homeDir?.trim() || undefined) ??
    ctx.defaultCwd ??
    process.cwd();

  const sortedIds = [...wakeRecords].map((r) => r.id).sort();
  const requestId = `extwake_${activeParent.id}_${sortedIds.join("_").slice(0, 80)}`;
  const batchKey = wakeRecords[0]?.batchKey ?? undefined;

  if (activeParent.status === "idle") {
    try {
      const receipt = await ctx.services.turnLifecycle.submitTurnWithBriefRefreshAsync({
        callerId: "hub:external_delegation_wakeup",
        requestId,
        sessionId: activeParent.id,
        userPrompt: prompt,
        cwd,
        useSandbox: ctx.defaultUseSandbox,
        eventKind: "child_report",
        eventMeta: {
          source: "external_delegation",
          externalDelegationIds: sortedIds,
          ...(batchKey ? { batchKey } : {}),
        },
      });
      return {
        woke: true,
        targetSessionId: receipt.sessionId,
        runId: receipt.runId,
        mode: "submitted_turn",
      };
    } catch {
      // Fall through to queued report delivery if parent transitioned concurrently
    }
  }

  const first = wakeRecords[0]!;
  ctx.orchestrator.enqueuePendingChildReport({
    parentSessionId: activeParent.id,
    childSessionId: `extdel:${first.id}`,
    botName:
      wakeRecords.length > 1
        ? `${redactSecrets(first.targetHubLabel)} (batch:${redactSecrets(batchKey ?? String(wakeRecords.length))})`
        : `${redactSecrets(first.targetHubLabel)} / ${redactSecrets(first.targetBotName)}`,
    status: wakeRecords.some((r) => r.status === "failed") ? "failed" : first.status,
    summaryText: prompt,
    batchId: null,
  });
  ctx.services.delegation.flushQueuedChildReportsIfIdle(activeParent.id);

  return {
    woke: true,
    targetSessionId: activeParent.id,
    mode: "queued_pending_report",
  };
}

/**
 * Registers the strictly scoped callback ingress route BEFORE `/api/v1/*` Hub admin auth
 * middleware so remote Hubs / dispatch scripts authenticate ONLY with the per-delegation
 * `callbackToken` (SHA-256 + `timingSafeEqual`) and NEVER require or accept Hub admin tokens.
 */
export function registerFederationCallbackRoute(app: Hono, ctx: HubContext): void {
  app.post("/api/v1/federation/callbacks/:id", async (c) => {
    const id = c.req.param("id");
    const providedToken = extractBearerToken(c.req.header("authorization"));
    if (!providedToken) {
      return c.json(
        {
          error: "UNAUTHORIZED",
          message: "Valid external delegation callback Bearer token required",
        },
        401,
      );
    }

    const verified = ctx.orchestrator.verifyExternalDelegationCallbackToken(id, providedToken);
    if (!verified) {
      return c.json(
        {
          error: "UNAUTHORIZED",
          message: "Invalid external delegation callback token",
        },
        401,
      );
    }

    try {
      const rawBody = await c.req.json();
      const input = ExternalDelegationCallbackInputSchema.parse(rawBody ?? {});

      const result = ctx.orchestrator.updateExternalDelegation(id, {
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.stepCount !== undefined ? { stepCount: input.stepCount } : {}),
        ...(input.summary !== undefined
          ? {
              summary:
                input.summary === null
                  ? null
                  : redactSecrets(input.summary).slice(0, EXTERNAL_DELEGATION_SUMMARY_MAX_CHARS),
            }
          : {}),
        ...(input.branchName !== undefined ? { branchName: input.branchName } : {}),
        ...(input.prUrl !== undefined ? { prUrl: input.prUrl } : {}),
        evaluateWakeup: true,
      });

      if (!result) {
        return c.json({ error: "UNAUTHORIZED", message: "Invalid external delegation callback" }, 401);
      }

      broadcastExternalDelegationUpdated(ctx, result.record, "callback");

      let wakeup: ExternalDelegationWakeupOutcome = {
        woke: false,
        targetSessionId: null,
        mode: "skipped",
      };
      if (result.shouldWakeParent) {
        wakeup = await dispatchExternalDelegationWakeup(
          ctx,
          result.record.parentSessionId,
          result.wakeRecords,
        );
      }

      return c.json({
        ok: true,
        delegation: result.record,
        wokeParent: wakeup.woke,
        ...(wakeup.targetSessionId ? { wokeSessionId: wakeup.targetSessionId } : {}),
        ...(wakeup.runId ? { wakeupRunId: wakeup.runId } : {}),
        wakeupMode: wakeup.mode,
      });
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });
}

/**
 * Registers owner/Hub authenticated Cross-Hub Federation Delegation management routes:
 * - `GET /api/v1/federation/peers`
 * - `POST /api/v1/sessions/:id/federation/delegate`
 * - `POST /api/v1/sessions/:id/external-delegations`
 * - `GET /api/v1/sessions/:id/external-delegations`
 * - `PATCH /api/v1/external-delegations/:id`
 */
export function registerFederationRoutes(app: Hono, ctx: HubContext): void {
  app.get("/api/v1/federation/peers", (c) => {
    return c.json({ peers: ctx.services.federation.listSanitizedPeers() });
  });

  app.post("/api/v1/sessions/:id/federation/delegate", async (c) => {
    try {
      const sessionId = c.req.param("id");
      const rawBody = await c.req.json();
      const input = FederationDelegateInputSchema.parse(rawBody ?? {});
      const result = await ctx.services.federation.delegateToPeer({
        callerSessionId: sessionId,
        input,
        requestHeaders: {
          host: c.req.header("host"),
          xForwardedProto: c.req.header("x-forwarded-proto"),
        },
      });
      return c.json(result, 201);
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status = err.code.endsWith("_NOT_FOUND")
          ? 404
          : err.code === "FORBIDDEN_BY_L0_POLICY" ||
              err.code === "FEDERATION_CALLER_NOT_ALLOWED" ||
              err.code === "FEDERATION_TARGET_BOT_NOT_ALLOWED"
            ? 403
            : err.code === "DLP_BLOCKED"
              ? 422
              : err.code === "FEDERATION_DISPATCH_FAILED"
                ? 502
                : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/sessions/:id/external-delegations", async (c) => {
    try {
      const sessionId = c.req.param("id");
      const rawBody = await c.req.json();
      const input = ExternalDelegationCreateInputSchema.parse(rawBody ?? {});

      const created = ctx.orchestrator.createExternalDelegation({
        ...input,
        parentSessionId: sessionId,
        title: redactSecrets(input.title),
        ...(input.summary !== undefined && input.summary !== null
          ? { summary: redactSecrets(input.summary) }
          : {}),
      });

      const callbackUrl = buildExternalDelegationCallbackUrl(ctx, created.record.id, {
        host: c.req.header("host"),
        xForwardedProto: c.req.header("x-forwarded-proto"),
      });

      broadcastExternalDelegationUpdated(ctx, created.record, "created");

      return c.json(
        {
          delegation: created.record,
          externalDelegationId: created.record.id,
          callbackUrl,
          callbackToken: created.callbackToken,
        },
        201,
      );
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status = err.code.endsWith("_NOT_FOUND") ? 404 : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.get("/api/v1/sessions/:id/external-delegations", (c) => {
    try {
      const sessionId = c.req.param("id");
      const scopeParam = c.req.query("scope")?.trim();
      const scope = scopeParam === "root" ? "root" : "session";
      const externalDelegations = ctx.orchestrator.listExternalDelegationsForSession(sessionId, {
        scope,
      });
      return c.json({ externalDelegations });
    } catch (err) {
      if (err instanceof GuardrailError && err.code.endsWith("_NOT_FOUND")) {
        return c.json({ error: err.code, message: err.message }, 404);
      }
      throw err;
    }
  });

  app.patch("/api/v1/external-delegations/:id", async (c) => {
    try {
      const id = c.req.param("id");
      const rawBody = await c.req.json();
      const input = ExternalDelegationUpdateInputSchema.parse(rawBody ?? {});

      const result = ctx.orchestrator.updateExternalDelegation(id, {
        ...input,
        ...(input.title !== undefined ? { title: redactSecrets(input.title) } : {}),
        ...(input.summary !== undefined && input.summary !== null
          ? { summary: redactSecrets(input.summary) }
          : {}),
        evaluateWakeup: true,
      });

      if (!result) {
        return c.json(
          {
            error: "EXTERNAL_DELEGATION_NOT_FOUND",
            message: `Unknown external delegation: ${id}`,
          },
          404,
        );
      }

      broadcastExternalDelegationUpdated(ctx, result.record, "updated");

      let wakeup: ExternalDelegationWakeupOutcome = {
        woke: false,
        targetSessionId: null,
        mode: "skipped",
      };
      if (result.shouldWakeParent) {
        wakeup = await dispatchExternalDelegationWakeup(
          ctx,
          result.record.parentSessionId,
          result.wakeRecords,
        );
      }

      return c.json({
        delegation: result.record,
        wokeParent: wakeup.woke,
        ...(wakeup.targetSessionId ? { wokeSessionId: wakeup.targetSessionId } : {}),
        ...(wakeup.runId ? { wakeupRunId: wakeup.runId } : {}),
        wakeupMode: wakeup.mode,
      });
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status = err.code.endsWith("_NOT_FOUND") ? 404 : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });
}
