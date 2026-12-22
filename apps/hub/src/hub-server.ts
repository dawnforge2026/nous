import { serve, type ServerType } from "@hono/node-server";
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Hono } from "hono";
import { WebSocketServer, type WebSocket } from "ws";
import {
  ArtifactStore,
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  GuardrailError,
  IdempotencyConflictError,
  OutboxWorker,
} from "@nous/core-engine";
import {
  ApprovalRequestSchema,
  ApprovalResolutionSchema,
  HostExecParamsSchema,
  NodeHeartbeatParamsSchema,
  NodeRegisterParamsSchema,
  RpcFrameSchema,
  SessionEventPushSchema,
  type WirePriority,
} from "@nous/protocol";
import { createChallengeNonce, verifyChallengeSignature } from "./auth.js";

export interface HubServerOptions {
  host?: string;
  port?: number;
  dbPath: string;
  artifactDir?: string;
  hmacSecret?: string;
  /** Trusted node public keys (nodeId -> PEM). If allowAutoEnroll=true, new nodes enroll on first signed handshake. */
  trustedNodeKeys?: Record<string, string>;
  allowAutoEnroll?: boolean;
  outboxPollMs?: number;
}

interface ConnectedNode {
  nodeId: string;
  ws: WebSocket;
  controlQueue: string[];
  normalQueue: string[];
  streamQueue: string[];
  flushing: boolean;
}

interface PendingRpc {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Single-authority Hub server:
 * - Hono HTTP control API + HMAC-signed Artifact Store
 * - Outbound-only reverse WS gateway (`/ws/node`) with Ed25519 challenge-response auth
 * - Priority send queues (`control` > `normal` > `stream`) + multi-lane OutboxWorker
 */
export class HubServer {
  public readonly coreDb: CoreDatabase;
  public readonly eventBus: CoreEventBus;
  public readonly orchestrator: CoreOrchestrator;
  public readonly outbox: OutboxWorker;
  public readonly artifacts: ArtifactStore;
  public readonly app: Hono;

  private server: ServerType | null = null;
  private wss: WebSocketServer | null = null;
  private readonly nodes = new Map<string, ConnectedNode>();
  private readonly pendingRpcs = new Map<string, PendingRpc>();
  private readonly trustedKeys: Map<string, string>;
  private readonly allowAutoEnroll: boolean;
  private readonly host: string;
  private readonly requestedPort: number;
  private boundPort = 0;

  constructor(opts: HubServerOptions) {
    this.host = opts.host ?? "127.0.0.1";
    this.requestedPort = opts.port ?? 0;
    this.allowAutoEnroll = opts.allowAutoEnroll ?? true;
    this.trustedKeys = new Map(Object.entries(opts.trustedNodeKeys ?? {}));

    this.coreDb = new CoreDatabase(opts.dbPath);
    this.eventBus = new CoreEventBus();
    this.orchestrator = new CoreOrchestrator(this.coreDb, this.eventBus);
    this.outbox = new OutboxWorker(this.orchestrator, {
      pollIntervalMs: opts.outboxPollMs ?? 30,
    });
    this.artifacts = new ArtifactStore(
      this.coreDb,
      opts.artifactDir ?? join(opts.dbPath === ":memory:" ? "/tmp/nous-artifacts" : `${opts.dbPath}.artifacts`),
      opts.hmacSecret ?? randomUUID(),
    );

    this.registerOutboxHandlers();
    this.app = this.buildHttpApp();
  }

  public get port(): number {
    return this.boundPort;
  }

  public get baseUrl(): string {
    return `http://${this.host}:${this.boundPort}`;
  }

  public get wsNodeUrl(): string {
    return `ws://${this.host}:${this.boundPort}/ws/node`;
  }

  public async start(): Promise<{ host: string; port: number; wsNodeUrl: string; baseUrl: string }> {
    if (this.server) {
      return { host: this.host, port: this.boundPort, wsNodeUrl: this.wsNodeUrl, baseUrl: this.baseUrl };
    }

    this.server = serve({
      fetch: this.app.fetch,
      hostname: this.host,
      port: this.requestedPort,
    });

    await new Promise<void>((resolveReady, rejectReady) => {
      this.server!.once("listening", () => resolveReady());
      this.server!.once("error", rejectReady);
    });

    const addr = this.server.address() as AddressInfo;
    this.boundPort = addr.port;

    this.wss = new WebSocketServer({ noServer: true });
    this.server.on("upgrade", (req: IncomingMessage, socket, head) => {
      const urlPath = (req.url ?? "").split("?")[0];
      if (urlPath !== "/ws/node") {
        socket.destroy();
        return;
      }
      this.wss!.handleUpgrade(req, socket, head, (ws) => {
        this.handleNodeSocket(ws);
      });
    });

    this.outbox.start();
    return { host: this.host, port: this.boundPort, wsNodeUrl: this.wsNodeUrl, baseUrl: this.baseUrl };
  }

  public async stop(): Promise<void> {
    this.outbox.stop();
    for (const p of this.pendingRpcs.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("Hub shutting down"));
    }
    this.pendingRpcs.clear();

    for (const conn of this.nodes.values()) {
      conn.ws.close();
    }
    this.nodes.clear();

    if (this.wss) {
      await new Promise<void>((r) => this.wss!.close(() => r()));
      this.wss = null;
    }
    if (this.server) {
      await new Promise<void>((r) => this.server!.close(() => r()));
      this.server = null;
    }
    this.coreDb.close();
  }

  public isNodeConnected(nodeId: string): boolean {
    return this.nodes.has(nodeId);
  }

  public async callNodeRpc<T = unknown>(
    nodeId: string,
    method: string,
    params: unknown,
    opts: { priority?: WirePriority; timeoutMs?: number } = {},
  ): Promise<T> {
    const conn = this.nodes.get(nodeId);
    if (!conn) {
      throw new Error(`Node ${nodeId} is not connected`);
    }

    const id = `rpc_${randomUUID().slice(0, 12)}`;
    const timeoutMs = opts.timeoutMs ?? 30_000;

    return new Promise<T>((resolveRpc, rejectRpc) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        rejectRpc(new Error(`RPC timeout (${timeoutMs}ms) calling ${method} on ${nodeId}`));
      }, timeoutMs);

      this.pendingRpcs.set(id, {
        resolve: (v) => resolveRpc(v as T),
        reject: rejectRpc,
        timer,
      });

      this.enqueueFrame(
        conn,
        opts.priority ?? "normal",
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          priority: opts.priority ?? "normal",
          method,
          params,
        }),
      );
    });
  }

  public sendNodeNotification(
    nodeId: string,
    method: string,
    params: unknown,
    priority: WirePriority = "normal",
  ): boolean {
    const conn = this.nodes.get(nodeId);
    if (!conn) return false;
    this.enqueueFrame(
      conn,
      priority,
      JSON.stringify({ jsonrpc: "2.0", priority, method, params }),
    );
    return true;
  }

  // ---------- Outbox Handlers ----------

  private registerOutboxHandlers(): void {
    this.outbox.register("node.run_turn", async (effect) => {
      await this.callNodeRpc(effect.target, "session.run_turn", effect.payload, {
        priority: "normal",
        timeoutMs: 15_000,
      });
      // Long-running turn completes when Node sends `session.event` with `done`/`error`
      return { keepInflight: true };
    });

    this.outbox.register("node.cancel", async (effect) => {
      if (!this.isNodeConnected(effect.target)) return {};
      await this.callNodeRpc(effect.target, "session.cancel", effect.payload, {
        priority: "control",
        timeoutMs: 10_000,
      }).catch(() => undefined);
      return {};
    });

    this.outbox.register("policy.approval_resolve", async (effect) => {
      await this.callNodeRpc(effect.target, "policy.approval_resolve", effect.payload, {
        priority: "control",
        timeoutMs: 10_000,
      });
      return {};
    });

    this.outbox.register("git.checkpoint", async (effect) => {
      const payload = effect.payload as {
        sessionId: string;
        runId: string;
        worktreePath: string;
        turnIndex: number;
      };
      const cp = await this.callNodeRpc<{
        refName: string;
        commitOid: string;
      }>(
        effect.target,
        "worktree.checkpoint",
        {
          sessionId: payload.sessionId,
          worktreePath: payload.worktreePath,
          turnIndex: payload.turnIndex,
        },
        { priority: "normal", timeoutMs: 30_000 },
      );

      this.orchestrator.ingestTurnEvent({
        sessionId: payload.sessionId,
        runId: payload.runId,
        generation: effect.generation,
        event: {
          type: "checkpoint",
          turnIndex: payload.turnIndex,
          refName: cp.refName,
          commitOid: cp.commitOid,
        },
      });
      return {};
    });
  }

  // ---------- WS Node Protocol ----------

  private handleNodeSocket(ws: WebSocket): void {
    const nonce = createChallengeNonce();
    let authedNodeId: string | null = null;

    ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        priority: "control",
        method: "node.challenge",
        params: { nonce },
      }),
    );

    ws.on("message", (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString("utf-8")) as Record<string, unknown>;
      } catch {
        return;
      }

      // 1. Handle RPC response from Node
      if (typeof msg.id === "string" && !("method" in msg)) {
        const pending = this.pendingRpcs.get(msg.id);
        if (!pending) return;
        this.pendingRpcs.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.error) {
          const e = msg.error as { message?: string };
          pending.reject(new Error(e.message ?? "Remote node RPC error"));
        } else {
          pending.resolve(msg.result);
        }
        return;
      }

      const frameParsed = RpcFrameSchema.safeParse(msg);
      if (!frameParsed.success) return;
      const frame = frameParsed.data;

      // 2. First message must be signed `node.register`
      if (!authedNodeId) {
        if (frame.method !== "node.register") {
          ws.close(4001, "Expected node.register");
          return;
        }
        const reg = NodeRegisterParamsSchema.safeParse(frame.params);
        const pubKey = (frame.params as { publicKey?: string } | undefined)?.publicKey;
        if (!reg.success) {
          ws.close(4002, "Invalid node.register payload");
          return;
        }

        const existingNode = this.orchestrator.getNode(reg.data.nodeId);
        const expectedPubKey =
          this.trustedKeys.get(reg.data.nodeId) ??
          existingNode?.publicKey ??
          (this.allowAutoEnroll ? pubKey : undefined);

        if (
          !expectedPubKey ||
          !verifyChallengeSignature(nonce, reg.data.nodeId, reg.data.challengeSignature, expectedPubKey)
        ) {
          ws.close(4003, "Ed25519 authentication failed");
          return;
        }

        authedNodeId = reg.data.nodeId;
        this.orchestrator.upsertNode({
          id: reg.data.nodeId,
          name: reg.data.name,
          platform: reg.data.platform,
          arch: reg.data.arch,
          publicKey: expectedPubKey,
          capabilities: reg.data.capabilities,
          allowedRoots: reg.data.allowedRoots,
          status: "online",
        });

        const reconcile = this.orchestrator.reconcileNodeRuns(reg.data.nodeId, reg.data.activeRuns);

        const prevConn = this.nodes.get(authedNodeId);
        if (prevConn && prevConn.ws !== ws) {
          prevConn.ws.close(4000, "Superseded by newer node connection");
        }
        this.nodes.set(authedNodeId, {
          nodeId: authedNodeId,
          ws,
          controlQueue: [],
          normalQueue: [],
          streamQueue: [],
          flushing: false,
        });

        if (frame.id !== undefined) {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { ok: true, reconcile } }));
        }
        return;
      }

      // 3. Authenticated Node notifications
      switch (frame.method) {
        case "node.heartbeat": {
          const hb = NodeHeartbeatParamsSchema.safeParse(frame.params);
          if (hb.success) {
            this.orchestrator.touchNodeHeartbeat(authedNodeId, hb.data.timestamp);
          }
          break;
        }
        case "session.event": {
          const push = SessionEventPushSchema.safeParse(frame.params);
          if (push.success) {
            const worktreePath = (frame.params as { worktreePath?: string } | undefined)?.worktreePath;
            this.orchestrator.ingestTurnEvent({
              sessionId: push.data.sessionId,
              runId: push.data.runId,
              generation: push.data.generation,
              event: push.data.event,
              worktreePath,
            });
          }
          break;
        }
        case "policy.approval_request": {
          const req = ApprovalRequestSchema.safeParse(frame.params);
          if (req.success) {
            this.orchestrator.recordApprovalRequest(req.data);
          }
          break;
        }
        default:
          break;
      }
    });

    ws.on("close", () => {
      if (authedNodeId && this.nodes.get(authedNodeId)?.ws === ws) {
        this.nodes.delete(authedNodeId);
        this.orchestrator.markNodeOffline(authedNodeId);
      }
    });
  }

  private enqueueFrame(conn: ConnectedNode, priority: WirePriority, payload: string): void {
    if (priority === "control") {
      conn.controlQueue.push(payload);
    } else if (priority === "stream") {
      if (conn.streamQueue.length > 64) {
        conn.streamQueue.shift(); // bounded backpressure: drop oldest stream frame, never starve control!
      }
      conn.streamQueue.push(payload);
    } else {
      conn.normalQueue.push(payload);
    }
    this.flushNodeQueue(conn);
  }

  private flushNodeQueue(conn: ConnectedNode): void {
    if (conn.flushing || conn.ws.readyState !== conn.ws.OPEN) return;
    conn.flushing = true;
    try {
      while (conn.ws.readyState === conn.ws.OPEN) {
        const next =
          conn.controlQueue.shift() ?? conn.normalQueue.shift() ?? conn.streamQueue.shift();
        if (!next) break;
        conn.ws.send(next);
      }
    } finally {
      conn.flushing = false;
    }
  }

  // ---------- HTTP REST + Artifact API ----------

  private buildHttpApp(): Hono {
    const app = new Hono();

    app.get("/health", (c) =>
      c.json({
        ok: true,
        connectedNodes: [...this.nodes.keys()],
        timestamp: Date.now(),
      }),
    );

    app.get("/api/v1/nodes", (c) => c.json({ nodes: this.orchestrator.listNodes() }));

    app.get("/api/v1/bots", (c) => c.json({ bots: this.orchestrator.listBots() }));

    app.post("/api/v1/bots", async (c) => {
      const body = (await c.req.json()) as Parameters<CoreOrchestrator["createBot"]>[0];
      const bot = this.orchestrator.createBot(body);
      return c.json({ bot }, 201);
    });

    app.get("/api/v1/sessions", (c) => c.json({ sessions: this.orchestrator.listSessions() }));

    app.post("/api/v1/sessions", async (c) => {
      try {
        const body = (await c.req.json()) as Parameters<CoreOrchestrator["createSession"]>[0];
        const session = this.orchestrator.createSession(body);
        return c.json({ session }, 201);
      } catch (err) {
        if (err instanceof GuardrailError) {
          return c.json({ error: err.code, message: err.message }, 400);
        }
        throw err;
      }
    });

    app.post("/api/v1/sessions/:id/turns", async (c) => {
      try {
        const sessionId = c.req.param("id");
        const body = (await c.req.json()) as {
          userPrompt: string;
          cwd: string;
          systemPrompt?: string;
          useSandbox?: boolean;
        };
        const callerId = c.req.header("x-caller-id") ?? "http";
        const requestId = c.req.header("idempotency-key") ?? randomUUID();

        const receipt = this.orchestrator.submitTurn({
          callerId,
          requestId,
          sessionId,
          userPrompt: body.userPrompt,
          cwd: body.cwd,
          systemPrompt: body.systemPrompt,
          useSandbox: body.useSandbox,
        });
        return c.json(receipt, 202);
      } catch (err) {
        if (err instanceof IdempotencyConflictError) {
          return c.json({ error: "IDEMPOTENCY_CONFLICT", message: err.message }, 409);
        }
        if (err instanceof GuardrailError) {
          return c.json({ error: err.code, message: err.message }, 400);
        }
        throw err;
      }
    });

    app.post("/api/v1/sessions/:id/cancel", async (c) => {
      const sessionId = c.req.param("id");
      const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
      const res = this.orchestrator.cancelSessionTree(sessionId, body.reason);
      return c.json(res);
    });

    app.post("/api/v1/sessions/:id/switch-model", async (c) => {
      const sessionId = c.req.param("id");
      const body = (await c.req.json()) as {
        provider?: string;
        model: string;
        effort?: "low" | "medium" | "high" | "xhigh";
        contextWindowTokens?: number;
      };
      const session = this.orchestrator.switchModel({ sessionId, ...body });
      return c.json({ session });
    });

    app.get("/api/v1/sessions/:id/events", (c) => {
      const sessionId = c.req.param("id");
      const limit = Number(c.req.query("limit") ?? 100);
      return c.json({
        session: this.orchestrator.getSession(sessionId),
        events: this.orchestrator.listSessionEvents(sessionId, limit),
      });
    });

    app.post("/api/v1/approvals/:approvalId/resolve", async (c) => {
      const approvalId = c.req.param("approvalId");
      const raw = (await c.req.json()) as Record<string, unknown>;
      const parsed = ApprovalResolutionSchema.pick({
        sessionId: true,
        decision: true,
        resolvedBy: true,
        reason: true,
      }).parse(raw);

      const res = this.orchestrator.resolveApproval({
        approvalId,
        sessionId: parsed.sessionId,
        decision: parsed.decision,
        resolvedBy: parsed.resolvedBy,
        reason: parsed.reason,
      });
      return c.json({ ok: true, ...res });
    });

    app.post("/api/v1/nodes/:nodeId/exec", async (c) => {
      const nodeId = c.req.param("nodeId");
      const body = HostExecParamsSchema.parse({
        execId: `exec_${randomUUID().slice(0, 8)}`,
        ...(await c.req.json()),
      });
      const result = await this.callNodeRpc(nodeId, "host.exec", body, {
        priority: "normal",
        timeoutMs: body.timeoutMs + 5000,
      });
      return c.json(result);
    });

    app.get("/api/v1/search", (c) => {
      const q = c.req.query("q") ?? "";
      const limit = Number(c.req.query("limit") ?? 20);
      return c.json({ hits: this.orchestrator.searchHistory(q, limit) });
    });

    app.post("/api/v1/artifacts", async (c) => {
      const mimeType = c.req.header("content-type") ?? "application/octet-stream";
      const sessionId = c.req.header("x-session-id");
      const buf = Buffer.from(await c.req.arrayBuffer());
      const meta = this.artifacts.put({ data: buf, mimeType, sessionId });
      const token = this.artifacts.signToken(meta.id);
      return c.json({ artifact: meta, token, downloadUrl: `${this.baseUrl}/api/v1/artifacts/${meta.id}?token=${token}` }, 201);
    });

    app.get("/api/v1/artifacts/:id", (c) => {
      const id = c.req.param("id");
      const token = c.req.query("token") ?? "";
      if (!this.artifacts.verifyToken(id, token)) {
        return c.json({ error: "UNAUTHORIZED" }, 401);
      }
      const found = this.artifacts.readBytes(id);
      if (!found) return c.json({ error: "NOT_FOUND" }, 404);
      return new Response(new Uint8Array(found.data), {
        status: 200,
        headers: { "content-type": found.meta.mimeType },
      });
    });

    return app;
  }
}
