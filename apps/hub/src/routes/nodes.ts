import { randomUUID } from "node:crypto";
import type { Hono } from "hono";
import { GuardrailError } from "@nous/core-engine";
import { redactSecrets } from "@nous/knowledge";
import {
  HostExecParamsSchema,
  NodeDoctorSyncParamsSchema,
  NodeEnterDrainHandoverParamsSchema,
} from "@nous/protocol";
import {
  extractDoctorReportResponse,
  extractDoctorSyncResponse,
} from "../browser-takeover-helpers.js";
import type { HubContext } from "../context.js";
import { NodeRpcError } from "../desktop-cua-helpers.js";
import { BROWSER_TIMEOUT_RE } from "../utils/browser-lease-registry.js";
import { NodeNotConnectedError } from "../ws/node-bridge.js";

export function registerNodeRoutes(app: Hono, ctx: HubContext): void {
  app.get("/api/v1/nodes", (c) => c.json({ nodes: ctx.orchestrator.listNodes() }));

  app.post("/api/v1/nodes/enroll-token", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      ttlSeconds?: number;
      maxUses?: number;
      note?: string;
    };
    const ttlMs =
      typeof body.ttlSeconds === "number" && Number.isFinite(body.ttlSeconds) && body.ttlSeconds > 0
        ? Math.min(24 * 60 * 60_000, Math.round(body.ttlSeconds * 1000))
        : 15 * 60_000;
    const maxUses =
      typeof body.maxUses === "number" && Number.isFinite(body.maxUses) && body.maxUses >= 1
        ? Math.min(100, Math.floor(body.maxUses))
        : 1;
    const minted = ctx.nodeBridge.issueNodeEnrollToken({ ttlMs, maxUses, note: body.note });
    return c.json({ ...minted, wsNodeUrl: ctx.getWsNodeUrl() }, 201);
  });

  app.delete("/api/v1/nodes/:id", (c) => {
    try {
      const nodeId = c.req.param("id");
      const existing = ctx.orchestrator.getNode(nodeId);
      if (!existing) {
        return c.json({ error: "NODE_NOT_FOUND", message: `Unknown node: ${nodeId}` }, 404);
      }
      if (ctx.nodeBridge.isNodeConnected(nodeId)) {
        return c.json(
          {
            error: "NODE_ONLINE",
            message: `Cannot delete online node "${nodeId}"; disconnect it first`,
          },
          409,
        );
      }
      const force = c.req.query("force") === "true" || c.req.query("force") === "1";
      const pendingApprovalsBefore = ctx.orchestrator.listPendingApprovals(200);
      const res = ctx.orchestrator.deleteNode(nodeId, { force });
      if (!res.deleted) {
        return c.json({ error: "NODE_NOT_FOUND", message: `Unknown node: ${nodeId}` }, 404);
      }
      const deletedSessionSet = new Set(res.deletedSessionIds);
      const cancelledApprovals = pendingApprovalsBefore
        .filter((a) => deletedSessionSet.has(a.sessionId))
        .map((a) => a.approvalId);
      for (const deletedId of res.deletedSessionIds) {
        ctx.services.turnLifecycle.cleanupDeletedSessionMemory(deletedId);
      }
      ctx.services.delegation.wakeAffectedBatchParents(res.affectedBatchParents);
      ctx.broadcastUi({
        scope: "durable",
        event: {
          kind: "node_deleted",
          payload: {
            nodeId,
            deletedSessionIds: res.deletedSessionIds,
            deletedProjectIds: res.deletedProjectIds,
            cancelledApprovals,
          },
          createdAt: Date.now(),
        },
      });
      return c.json({
        deleted: true,
        nodeId,
        deletedSessionIds: res.deletedSessionIds,
        deletedProjectIds: res.deletedProjectIds,
      });
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status =
          err.code === "NODE_ONLINE" || err.code === "NODE_IN_USE"
            ? 409
            : err.code.endsWith("_NOT_FOUND")
              ? 404
              : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      throw err;
    }
  });

  app.post("/api/v1/nodes/:id/dismiss-offline", (c) => {
    try {
      const nodeId = c.req.param("id");
      if (ctx.nodeBridge.isNodeConnected(nodeId)) {
        return c.json(
          {
            error: "NODE_ONLINE",
            message: `Node "${nodeId}" is currently online and cannot be dismissed as offline`,
          },
          409,
        );
      }
      const dismissed = ctx.orchestrator.dismissOfflineNode(nodeId);
      ctx.broadcastNodeStatus(nodeId, "offline", {
        action: "dismiss_offline",
        offlineDismissedAt: dismissed.dismissedAt,
      });
      ctx.broadcastUi({
        scope: "durable",
        event: {
          kind: "inbox_updated",
          payload: {
            action: "dismiss_offline_node",
            nodeId,
            dismissedAt: dismissed.dismissedAt,
          },
          createdAt: Date.now(),
        },
      });
      return c.json({
        ok: true,
        nodeId: dismissed.nodeId,
        dismissedAt: dismissed.dismissedAt,
      });
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status =
          err.code === "NODE_ONLINE" ? 409 : err.code === "NODE_NOT_FOUND" ? 404 : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      throw err;
    }
  });

  app.get("/api/v1/nodes/:id/handover-status", (c) => {
    const nodeId = c.req.param("id");
    const status = ctx.nodeBridge.getNodeHandoverStatus?.(nodeId) ?? {
      nodeId,
      primaryConnected: ctx.nodeBridge.isNodeConnected(nodeId),
      drainingConnections: 0,
      drainingActiveRunCount: 0,
      primaryActiveRunCount: 0,
    };
    return c.json(status);
  });

  app.post("/api/v1/nodes/:id/handover-drain", async (c) => {
    const nodeId = c.req.param("id");
    const rawText = await c.req.text();
    let rawBody: unknown = {};
    if (rawText.trim().length > 0) {
      try {
        rawBody = JSON.parse(rawText);
      } catch (parseErr) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
          },
          400,
        );
      }
    }
    const parsed = NodeEnterDrainHandoverParamsSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: "INVALID_REQUEST",
          message: parsed.error.issues
            .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
            .join("; "),
        },
        400,
      );
    }
    if (!ctx.nodeBridge.isNodeConnected(nodeId)) {
      return c.json({ error: "NODE_OFFLINE", message: `Node "${nodeId}" is offline` }, 503);
    }
    if (!ctx.nodeBridge.initiateHandoverDrain) {
      return c.json(
        { error: "NOT_SUPPORTED", message: "Node bridge does not support handover drain" },
        501,
      );
    }
    try {
      const result = await ctx.nodeBridge.initiateHandoverDrain(nodeId, parsed.data);
      return c.json(result);
    } catch (err) {
      if (err instanceof NodeNotConnectedError) {
        return c.json({ error: "NODE_OFFLINE", message: redactSecrets(err.message) }, 503);
      }
      if (err instanceof Error && BROWSER_TIMEOUT_RE.test(err.message)) {
        return c.json({ error: "HANDOVER_DRAIN_TIMEOUT", message: redactSecrets(err.message) }, 504);
      }
      if (err instanceof NodeRpcError) {
        return c.json({ error: "HANDOVER_DRAIN_FAILED", message: redactSecrets(err.message) }, 502);
      }
      throw err;
    }
  });

  app.post("/api/v1/nodes/:nodeId/exec", async (c) => {
    const nodeId = c.req.param("nodeId");
    const raw = (await c.req.json()) as Record<string, unknown>;
    const body = HostExecParamsSchema.parse({
      execId: `exec_${randomUUID().slice(0, 8)}`,
      ...raw,
      useSandbox: typeof raw.useSandbox === "boolean" ? raw.useSandbox : ctx.defaultUseSandbox,
    });
    const result = await ctx.nodeBridge.callNodeRpc(nodeId, "host.exec", body, {
      priority: "normal",
      timeoutMs: body.timeoutMs + 5000,
    });
    return c.json(result);
  });

  // Owner-only control plane REST API (NEVER registered in ControlledToolGateway / MCP!)
  app.post("/api/v1/nodes/:nodeId/doctor", async (c) => {
    const nodeId = c.req.param("nodeId");
    if (!ctx.nodeBridge.isNodeConnected(nodeId)) {
      return c.json({ error: "NODE_OFFLINE", message: `Node "${nodeId}" is offline` }, 503);
    }
    try {
      const raw = await ctx.nodeBridge.callNodeRpc<unknown>(nodeId, "node.doctor", {}, {
        priority: "control",
        timeoutMs: 60_000,
      });
      const extracted = extractDoctorReportResponse(raw);
      let latestCaps = extracted.capabilities;
      if (extracted.capabilities) {
        const updated = ctx.services.browser.applyNodeCapabilitiesUpdate(
          nodeId,
          extracted.capabilities,
        );
        if (updated) {
          latestCaps = updated.capabilities;
        }
      }
      return c.json({
        ok: true,
        report: extracted.report,
        ...(latestCaps ? { capabilities: latestCaps } : {}),
        ...(extracted.acpWarmPool ? { acpWarmPool: extracted.acpWarmPool } : {}),
      });
    } catch (err) {
      if (err instanceof NodeNotConnectedError) {
        return c.json({ error: "NODE_OFFLINE", message: redactSecrets(err.message) }, 503);
      }
      if (err instanceof Error && BROWSER_TIMEOUT_RE.test(err.message)) {
        return c.json({ error: "DOCTOR_TIMEOUT", message: redactSecrets(err.message) }, 504);
      }
      if (err instanceof NodeRpcError) {
        return c.json({ error: "DOCTOR_FAILED", message: redactSecrets(err.message) }, 502);
      }
      throw err;
    }
  });

  // Owner-only control plane REST API (NEVER registered in ControlledToolGateway / MCP!)
  app.post("/api/v1/nodes/:nodeId/doctor/sync", async (c) => {
    const nodeId = c.req.param("nodeId");
    const rawText = await c.req.text();
    let rawBody: unknown = {};
    if (rawText.trim().length > 0) {
      try {
        rawBody = JSON.parse(rawText);
      } catch (parseErr) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
          },
          400,
        );
      }
    }
    const parsed = NodeDoctorSyncParamsSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: "INVALID_REQUEST",
          message: parsed.error.issues
            .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
            .join("; "),
        },
        400,
      );
    }
    if (!ctx.nodeBridge.isNodeConnected(nodeId)) {
      return c.json({ error: "NODE_OFFLINE", message: `Node "${nodeId}" is offline` }, 503);
    }
    if (ctx.doctorSyncInFlight.has(nodeId)) {
      return c.json(
        {
          error: "DOCTOR_SYNC_IN_PROGRESS",
          message: `Doctor sync is already in progress on node "${nodeId}"`,
        },
        409,
      );
    }

    ctx.doctorSyncInFlight.add(nodeId);
    try {
      const raw = await ctx.nodeBridge.callNodeRpc<unknown>(nodeId, "node.doctor_sync", parsed.data, {
        priority: "control",
        timeoutMs: 150_000,
      });
      const extracted = extractDoctorSyncResponse(raw);
      let latestCaps = extracted.capabilities;
      if (extracted.capabilities) {
        const updated = ctx.services.browser.applyNodeCapabilitiesUpdate(
          nodeId,
          extracted.capabilities,
        );
        if (updated) {
          latestCaps = updated.capabilities;
        }
      }
      return c.json({
        ok: true,
        report: extracted.report,
        ...(latestCaps ? { capabilities: latestCaps } : {}),
        ...(extracted.acpWarmPool ? { acpWarmPool: extracted.acpWarmPool } : {}),
      });
    } catch (err) {
      if (err instanceof NodeNotConnectedError) {
        return c.json({ error: "NODE_OFFLINE", message: redactSecrets(err.message) }, 503);
      }
      if (err instanceof Error && /\bDOCTOR_SYNC_IN_PROGRESS\b/.test(err.message)) {
        return c.json({ error: "DOCTOR_SYNC_IN_PROGRESS", message: redactSecrets(err.message) }, 409);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "INVALID_REQUEST", message: redactSecrets(err.message) }, 400);
      }
      if (err instanceof Error && BROWSER_TIMEOUT_RE.test(err.message)) {
        return c.json({ error: "DOCTOR_SYNC_TIMEOUT", message: redactSecrets(err.message) }, 504);
      }
      if (err instanceof NodeRpcError) {
        return c.json({ error: "DOCTOR_SYNC_FAILED", message: redactSecrets(err.message) }, 502);
      }
      throw err;
    } finally {
      ctx.doctorSyncInFlight.delete(nodeId);
    }
  });
}
