import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";
import {
  captureCheckpoint,
  createWorktree,
  diffCheckpoints,
  listCheckpoints,
  listWorktrees,
  removeWorktree,
  restoreCheckpoint,
} from "@nous/git-workspace";
import {
  BrowserBridge,
  currentArch,
  currentPlatform,
  detectOsSandboxKind,
  findExecutableOnPath,
  HerdrPtyRuntime,
  hostExec,
  type BrowserBridgeOptions,
} from "@nous/node-runtimes";
import {
  ApprovalResolutionSchema,
  BrowserActionParamsSchema,
  BrowserLeaseRequestSchema,
  BrowserReleaseParamsSchema,
  BrowserSsoProbeParamsSchema,
  BrowserStreamAckSchema,
  BrowserStreamInputRpcSchema,
  BrowserStreamStartParamsSchema,
  BrowserStreamStopParamsSchema,
  HostExecParamsSchema,
  PtyKillParamsSchema,
  PtyReadParamsSchema,
  PtyRunParamsSchema,
  PtyWriteParamsSchema,
  RunTurnParamsSchema,
  SessionCancelParamsSchema,
  SessionSteerParamsSchema,
  WorktreeCheckpointParamsSchema,
  WorktreeCheckpointsListParamsSchema,
  WorktreeCreateParamsSchema,
  WorktreeDiffParamsSchema,
  WorktreeListParamsSchema,
  WorktreeRemoveParamsSchema,
  WorktreeRestoreParamsSchema,
  type ActiveRunReport,
  type ApprovalDecision,
  type NodeCapabilities,
} from "@nous/protocol";
import { AcpProviderAdapter, type AcpServerLaunchConfig } from "@nous/provider-acp";
import { assertPathWithinAllowedRoots } from "./allowed-roots.js";
import { loadOrCreateNodeIdentity, signNodeChallenge, type NodeIdentity } from "./identity.js";

export interface NodeSandboxAllowlistOptions {
  allowedDomains?: string[];
  allowWriteDirs?: string[];
}

export interface NodeAgentOptions {
  nodeId: string;
  name?: string;
  hubWsUrl: string;
  /** Optional pairing/enrollment token for first-time registration against a non-loopback Hub. */
  enrollToken?: string;
  keyDir?: string;
  identity?: NodeIdentity;
  allowedRoots?: string[];
  /** Optional extra sandbox allowlists merged when a turn explicitly enables useSandbox=true. */
  sandbox?: NodeSandboxAllowlistOptions;
  providers?: AcpServerLaunchConfig[];
  browserBridge?: BrowserBridge;
  browserOptions?: BrowserBridgeOptions;
  herdrRuntime?: HerdrPtyRuntime;
  capabilitiesOverride?: Partial<NodeCapabilities>;
  heartbeatIntervalMs?: number;
  reconnectBaseDelayMs?: number;
}

interface ActiveRunState {
  runId: string;
  sessionId: string;
  provider: string;
  generation: number;
  abort: AbortController;
  lastEventSeq: number;
  completion?: Promise<unknown>;
}

/**
 * Merges workspace cwd, provider writable state/auth dirs, and node-level sandbox allowlists
 * when an ACP turn explicitly opts into OS-level sandboxing (`useSandbox: true`).
 */
export function buildTurnSandboxSpec(opts: {
  cwd: string;
  requestedAllowedDomains?: string[];
  providerAllowWriteDirs?: string[];
  nodeSandbox?: NodeSandboxAllowlistOptions;
}): { allowWriteDirs: string[]; allowedDomains: string[] } {
  const allowWriteDirs = [
    ...new Set(
      [
        opts.cwd,
        ...(opts.providerAllowWriteDirs ?? []),
        ...(opts.nodeSandbox?.allowWriteDirs ?? []),
      ]
        .map((d) => d.trim())
        .filter(Boolean),
    ),
  ];
  const allowedDomains = [
    ...new Set(
      [...(opts.requestedAllowedDomains ?? []), ...(opts.nodeSandbox?.allowedDomains ?? [])]
        .map((d) => d.trim())
        .filter(Boolean),
    ),
  ];
  return { allowWriteDirs, allowedDomains };
}

/**
 * Lightweight Node Agent daemon:
 * - Opens outbound reverse WS connection to Hub (zero inbound ports required).
 * - Authenticates via Ed25519 challenge-response and reports `activeRuns[]` on every reconnect.
 * - Enforces `allowedRoots` (realpath-canonicalized) on every filesystem/exec/worktree/PTY RPC.
 * - Executes ACP turns (with L2 sync approval), `host.exec`, isolated-index Git checkpoints,
 *   `herdr-core` PTY management, and `agent-browser` tab leases + real-ack stream proxy.
 */
export class NodeAgent {
  public readonly identity: NodeIdentity;
  public readonly browser: BrowserBridge;
  private readonly pty: HerdrPtyRuntime | null;
  private readonly adapters = new Map<string, AcpProviderAdapter>();
  private readonly activeRuns = new Map<string, ActiveRunState>();
  /** Highest generation established by `session.cancel` per session, fencing stale late `session.run_turn` RPCs. */
  private readonly fencedGenerations = new Map<string, number>();
  private readonly pendingApprovals = new Map<string, (decision: ApprovalDecision) => void>();
  private readonly allowedRoots: string[];
  private readonly sandboxPolicy: NodeSandboxAllowlistOptions;
  private readonly name: string;
  private readonly hubWsUrl: string;
  private readonly enrollToken?: string;
  private readonly capabilitiesOverride?: Partial<NodeCapabilities>;
  private readonly heartbeatIntervalMs: number;
  private readonly reconnectBaseDelayMs: number;

  private ws: WebSocket | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private stopped = false;
  private registered = false;
  private readyWaiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];

  constructor(opts: NodeAgentOptions) {
    this.identity = opts.identity ?? loadOrCreateNodeIdentity(opts.nodeId, opts.keyDir);
    this.name = opts.name ?? opts.nodeId;
    this.hubWsUrl = opts.hubWsUrl;
    this.enrollToken = opts.enrollToken?.trim() || undefined;
    this.allowedRoots = opts.allowedRoots ?? [];
    this.sandboxPolicy = {
      allowedDomains: [...(opts.sandbox?.allowedDomains ?? [])],
      allowWriteDirs: [...(opts.sandbox?.allowWriteDirs ?? [])],
    };
    this.capabilitiesOverride = opts.capabilitiesOverride;
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? 10_000;
    this.reconnectBaseDelayMs = opts.reconnectBaseDelayMs ?? 200;
    this.browser = opts.browserBridge ?? new BrowserBridge(opts.browserOptions);
    this.pty =
      opts.herdrRuntime ??
      (findExecutableOnPath("hc") || findExecutableOnPath("herdr-core")
        ? new HerdrPtyRuntime()
        : null);

    for (const cfg of opts.providers ?? []) {
      this.adapters.set(cfg.id, new AcpProviderAdapter(cfg));
    }
  }

  public registerProvider(cfg: AcpServerLaunchConfig): void {
    this.adapters.set(cfg.id, new AcpProviderAdapter(cfg));
  }

  public listProviders(): string[] {
    return [...this.adapters.keys()];
  }

  public get isConnected(): boolean {
    return this.registered && this.ws?.readyState === WebSocket.OPEN;
  }

  public listActiveRuns(): ActiveRunReport[] {
    return [...this.activeRuns.values()].map((r) => ({
      runId: r.runId,
      sessionId: r.sessionId,
      generation: r.generation,
      lastEventSeq: r.lastEventSeq,
    }));
  }

  public async start(waitForConnectedMs = 10_000): Promise<void> {
    this.stopped = false;
    this.connectSocket();
    await this.waitUntilConnected(waitForConnectedMs);
  }

  public waitUntilConnected(timeoutMs = 10_000): Promise<void> {
    if (this.isConnected) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.readyWaiters.indexOf(waiter);
        if (idx >= 0) this.readyWaiters.splice(idx, 1);
        reject(new Error(`NodeAgent ${this.identity.nodeId} failed to connect within ${timeoutMs}ms`));
      }, timeoutMs);
      const waiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      this.readyWaiters.push(waiter);
    });
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    for (const waiter of this.readyWaiters.splice(0)) {
      waiter.reject(new Error(`NodeAgent ${this.identity.nodeId} stopped before connecting`));
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const completions: Promise<unknown>[] = [];
    for (const run of this.activeRuns.values()) {
      run.abort.abort();
      if (run.completion) completions.push(run.completion);
    }
    for (const resolveApproval of this.pendingApprovals.values()) {
      resolveApproval("reject");
    }
    this.pendingApprovals.clear();
    await this.browser.dispose().catch(() => undefined);
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.registered = false;
    if (completions.length > 0) {
      await Promise.race([
        Promise.allSettled(completions),
        new Promise((r) => setTimeout(r, 4000)),
      ]);
    }
    await Promise.allSettled([...this.adapters.values()].map((adapter) => adapter.dispose()));
  }

  private connectSocket(): void {
    if (this.stopped) return;
    const ws = new WebSocket(
      this.hubWsUrl,
      this.enrollToken
        ? { headers: { authorization: `Bearer ${this.enrollToken}` } }
        : undefined,
    );
    this.ws = ws;
    this.registered = false;

    ws.on("message", (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString("utf-8")) as Record<string, unknown>;
      } catch {
        return;
      }

      // Registration ACK
      if (msg.id === "register-handshake" && "result" in msg) {
        this.registered = true;
        this.reconnectAttempt = 0;
        this.startHeartbeat();
        for (const waiter of this.readyWaiters.splice(0)) {
          waiter.resolve();
        }
        return;
      }

      const method = typeof msg.method === "string" ? msg.method : null;
      if (!method) return;

      if (method === "node.challenge") {
        const nonce = (msg.params as { nonce?: string } | undefined)?.nonce;
        if (!nonce) return;
        const sig = signNodeChallenge(nonce, this.identity);
        const capabilities: NodeCapabilities = {
          acpProviders: [...this.adapters.keys()],
          herdrCore: Boolean(this.pty),
          agentBrowser: this.browser.isAvailable,
          osSandbox: detectOsSandboxKind(),
          cow: process.platform === "darwin" ? "apfs" : "none",
          ...this.capabilitiesOverride,
        };
        this.sendJson({
          jsonrpc: "2.0",
          id: "register-handshake",
          priority: "control",
          method: "node.register",
          params: {
            nodeId: this.identity.nodeId,
            name: this.name,
            platform: currentPlatform(),
            arch: currentArch(),
            publicKey: this.identity.publicKeyPem,
            capabilities,
            allowedRoots: this.allowedRoots,
            activeRuns: this.listActiveRuns(),
            challengeSignature: sig,
            ...(this.enrollToken ? { enrollToken: this.enrollToken } : {}),
          },
        });
        return;
      }

      void this.handleHubRpc(ws, msg.id as string | number | undefined, method, msg.params);
    });

    ws.on("close", (code, reasonBuf) => {
      this.registered = false;
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      if (code === 4003 && this.readyWaiters.length > 0) {
        const reason = reasonBuf.toString("utf-8") || "Node authentication or enrollment rejected";
        for (const waiter of this.readyWaiters.splice(0)) {
          waiter.reject(new Error(`NodeAgent ${this.identity.nodeId} rejected (4003): ${reason}`));
        }
      }
      if (!this.stopped) {
        this.scheduleReconnect();
      }
    });

    ws.on("error", () => {
      // close event handles reconnect
    });
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.stopped) return;
    const delay = Math.min(10_000, this.reconnectBaseDelayMs * 2 ** this.reconnectAttempt);
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectSocket();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      this.sendJson({
        jsonrpc: "2.0",
        priority: "control",
        method: "node.heartbeat",
        params: {
          nodeId: this.identity.nodeId,
          timestamp: Date.now(),
          activeRuns: this.listActiveRuns(),
        },
      });
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  private sendJson(payload: unknown): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  private async handleHubRpc(
    ws: WebSocket,
    id: string | number | undefined,
    method: string,
    params: unknown,
  ): Promise<void> {
    const replyOk = (result: unknown) => {
      if (id !== undefined && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
      }
    };
    const replyErr = (message: string) => {
      if (id !== undefined && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message } }));
      }
    };

    try {
      switch (method) {
        case "session.run_turn": {
          const parsed = RunTurnParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.cwd, this.allowedRoots);
          const fencedGen = this.fencedGenerations.get(parsed.sessionId) ?? 0;
          if (parsed.generation < fencedGen) {
            replyOk({ accepted: false, fenced: true, runId: parsed.runId });
            return;
          }
          const adapter = this.adapters.get(parsed.provider);
          if (!adapter) {
            replyErr(`Provider not configured on node ${this.identity.nodeId}: ${parsed.provider}`);
            return;
          }

          const abort = new AbortController();
          const runState: ActiveRunState = {
            runId: parsed.runId,
            sessionId: parsed.sessionId,
            provider: parsed.provider,
            generation: parsed.generation,
            abort,
            lastEventSeq: 0,
          };
          this.activeRuns.set(parsed.runId, runState);

          // Acknowledge launch immediately so Hub marks outbox inflight while streaming asynchronously
          replyOk({ accepted: true, runId: parsed.runId });

          const isManagedWorktree = Boolean(parsed.worktreeId) && existsSync(join(parsed.cwd, ".git"));
          runState.completion = adapter
            .runTurn({
              runId: parsed.runId,
              cwd: parsed.cwd,
              prompt: parsed.userPrompt,
              systemPrompt: parsed.systemPrompt,
              model: parsed.model,
              effort: parsed.effort,
              nativeSessionRef: parsed.nativeSessionRef,
              sandbox: parsed.useSandbox
                ? buildTurnSandboxSpec({
                    cwd: parsed.cwd,
                    requestedAllowedDomains: parsed.allowedDomains,
                    providerAllowWriteDirs: adapter.sandboxAllowWriteDirs,
                    nodeSandbox: this.sandboxPolicy,
                  })
                : null,
              mcpServers: parsed.mcpServers,
              signal: abort.signal,
              onEvent: (event) => {
                runState.lastEventSeq++;
                this.sendJson({
                  jsonrpc: "2.0",
                  priority: event.type === "done" || event.type === "error" ? "normal" : "stream",
                  method: "session.event",
                  params: {
                    sessionId: parsed.sessionId,
                    runId: parsed.runId,
                    generation: parsed.generation,
                    seq: runState.lastEventSeq,
                    event,
                    ...(event.type === "done" && isManagedWorktree ? { worktreePath: parsed.cwd } : {}),
                  },
                });
              },
              onApprovalRequest: async (req) => {
                const approvalId = `appr_${randomUUID().slice(0, 12)}`;
                return new Promise<ApprovalDecision>((resolveDecision) => {
                  this.pendingApprovals.set(approvalId, resolveDecision);
                  const onAbort = () => {
                    if (this.pendingApprovals.delete(approvalId)) {
                      resolveDecision("reject");
                    }
                  };
                  abort.signal.addEventListener("abort", onAbort, { once: true });

                  this.sendJson({
                    jsonrpc: "2.0",
                    priority: "control",
                    method: "policy.approval_request",
                    params: {
                      approvalId,
                      sessionId: parsed.sessionId,
                      runId: parsed.runId,
                      generation: parsed.generation,
                      source: "acp_permission_request",
                      level: "L2",
                      toolName: req.kind ?? "execute",
                      summary: req.title,
                      rawInput: req.rawInput,
                      createdAt: Date.now(),
                    },
                  });
                });
              },
            })
            .catch((err) => {
              runState.lastEventSeq++;
              this.sendJson({
                jsonrpc: "2.0",
                priority: "normal",
                method: "session.event",
                params: {
                  sessionId: parsed.sessionId,
                  runId: parsed.runId,
                  generation: parsed.generation,
                  seq: runState.lastEventSeq,
                  event: {
                    type: "error",
                    code: "ACP_TURN_FAILED",
                    message: String(err),
                    retryable: false,
                  },
                },
              });
            })
            .finally(() => {
              this.activeRuns.delete(parsed.runId);
            });
          return;
        }

        case "session.steer": {
          const parsed = SessionSteerParamsSchema.parse(params);
          const runState =
            this.activeRuns.get(parsed.runId) ??
            [...this.activeRuns.values()].find((r) => r.sessionId === parsed.sessionId);
          if (!runState) {
            replyOk({ delivered: false, mode: "not_running" });
            return;
          }
          const adapter = this.adapters.get(runState.provider);
          if (!adapter) {
            replyOk({ delivered: false, mode: "not_running" });
            return;
          }
          const steered = await adapter.steer(runState.runId, parsed.text);
          replyOk(steered);
          return;
        }

        case "session.cancel": {
          const parsed = SessionCancelParamsSchema.parse(params);
          const prevFence = this.fencedGenerations.get(parsed.sessionId) ?? 0;
          if (parsed.newGeneration > prevFence) {
            this.fencedGenerations.set(parsed.sessionId, parsed.newGeneration);
          }
          let cancelled = 0;
          for (const run of this.activeRuns.values()) {
            if (
              run.sessionId === parsed.sessionId &&
              run.generation < parsed.newGeneration &&
              (!parsed.runId || run.runId === parsed.runId)
            ) {
              run.abort.abort();
              cancelled++;
            }
          }
          replyOk({ cancelled });
          return;
        }

        case "policy.approval_resolve": {
          const parsed = ApprovalResolutionSchema.parse(params);
          const resolver = this.pendingApprovals.get(parsed.approvalId);
          if (resolver) {
            this.pendingApprovals.delete(parsed.approvalId);
            resolver(parsed.decision);
          }
          replyOk({ resolved: Boolean(resolver) });
          return;
        }

        case "host.exec": {
          const parsed = HostExecParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.cwd, this.allowedRoots);
          const res = await hostExec({
            command: parsed.command,
            args: parsed.args,
            cwd: parsed.cwd,
            timeoutMs: parsed.timeoutMs,
            sandbox: parsed.useSandbox ? { allowWriteDirs: [parsed.cwd] } : null,
          });
          replyOk(res);
          return;
        }

        case "worktree.create": {
          const parsed = WorktreeCreateParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.repoPath, this.allowedRoots);
          assertPathWithinAllowedRoots(parsed.worktreePath, this.allowedRoots);
          const created = await createWorktree(parsed);
          replyOk(created);
          return;
        }

        case "worktree.remove": {
          const parsed = WorktreeRemoveParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.repoPath, this.allowedRoots);
          assertPathWithinAllowedRoots(parsed.worktreePath, this.allowedRoots);
          await Promise.allSettled(
            [...this.adapters.values()].map((adapter) =>
              adapter.evictIdleWorkersForPath(parsed.worktreePath),
            ),
          );
          await removeWorktree(parsed);
          replyOk({ removed: true, worktreePath: parsed.worktreePath });
          return;
        }

        case "worktree.list": {
          const parsed = WorktreeListParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.repoPath, this.allowedRoots);
          const worktrees = await listWorktrees(parsed.repoPath);
          replyOk({ worktrees });
          return;
        }

        case "worktree.checkpoint": {
          const parsed = WorktreeCheckpointParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.worktreePath, this.allowedRoots);
          const cp = await captureCheckpoint(parsed);
          replyOk(cp);
          return;
        }

        case "worktree.checkpoints": {
          const parsed = WorktreeCheckpointsListParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.worktreePath, this.allowedRoots);
          const entries = await listCheckpoints(parsed.worktreePath, parsed.sessionId);
          replyOk({ checkpoints: entries });
          return;
        }

        case "worktree.diff": {
          const parsed = WorktreeDiffParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.worktreePath, this.allowedRoots);
          const diff = await diffCheckpoints(parsed.worktreePath, parsed.fromRef, parsed.toRef);
          replyOk({ diff });
          return;
        }

        case "worktree.restore": {
          const parsed = WorktreeRestoreParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.worktreePath, this.allowedRoots);
          const res = await restoreCheckpoint(parsed.worktreePath, parsed.refName);
          replyOk(res);
          return;
        }

        // ---------- herdr-core PTY Terminal RPCs ----------

        case "pty.list": {
          if (!this.pty) {
            replyOk({ available: false, terminals: [] });
            return;
          }
          const terminals = await this.pty.list();
          replyOk({ available: true, terminals });
          return;
        }

        case "pty.run": {
          const parsed = PtyRunParamsSchema.parse(params);
          assertPathWithinAllowedRoots(parsed.cwd, this.allowedRoots);
          if (!this.pty) {
            replyErr("herdr-core (hc) is not installed on this node");
            return;
          }
          const res = await this.pty.runBackground(parsed);
          replyOk(res);
          return;
        }

        case "pty.read": {
          if (!this.pty) {
            replyErr("herdr-core (hc) is not installed on this node");
            return;
          }
          const parsed = PtyReadParamsSchema.parse(params);
          const output = await this.pty.read(parsed.name, parsed.lines);
          replyOk({ name: parsed.name, output });
          return;
        }

        case "pty.write": {
          if (!this.pty) {
            replyErr("herdr-core (hc) is not installed on this node");
            return;
          }
          const parsed = PtyWriteParamsSchema.parse(params);
          await this.pty.send(parsed.name, parsed.text);
          replyOk({ ok: true });
          return;
        }

        case "pty.kill": {
          if (!this.pty) {
            replyErr("herdr-core (hc) is not installed on this node");
            return;
          }
          const parsed = PtyKillParamsSchema.parse(params);
          await this.pty.kill(parsed.name);
          replyOk({ ok: true });
          return;
        }

        // ---------- Browser Engine (vercel-labs/agent-browser) RPCs ----------

        case "browser.acquire": {
          const parsed = BrowserLeaseRequestSchema.parse(params);
          const lease = await this.browser.acquireTabLease(parsed);
          replyOk({ lease });
          return;
        }

        case "browser.action": {
          const parsed = BrowserActionParamsSchema.parse(params);
          const result = await this.browser.executeAction(parsed);
          replyOk(result);
          return;
        }

        case "browser.release": {
          const parsed = BrowserReleaseParamsSchema.parse(params);
          const released = await this.browser.releaseTabLease(parsed.leaseId, false);
          replyOk({ released });
          return;
        }

        case "browser.sso_probe": {
          const parsed = BrowserSsoProbeParamsSchema.parse(params);
          const health = await this.browser.probeSsoHealth(parsed);
          replyOk({ health });
          return;
        }

        case "browser.stream_start": {
          const parsed = BrowserStreamStartParamsSchema.parse(params);
          const info = await this.browser.startStream({
            profileId: parsed.profileId,
            maxFps: parsed.maxFps,
            onFrame: (frame) => {
              this.sendJson({
                jsonrpc: "2.0",
                priority: "stream",
                method: "browser.stream_frame",
                params: frame,
              });
            },
            onClose: () => {
              this.sendJson({
                jsonrpc: "2.0",
                priority: "control",
                method: "browser.stream_closed",
                params: { profileId: parsed.profileId },
              });
            },
          });
          replyOk(info);
          return;
        }

        case "browser.stream_stop": {
          const parsed = BrowserStreamStopParamsSchema.parse(params);
          await this.browser.stopStream(parsed.profileId);
          replyOk({ ok: true });
          return;
        }

        case "browser.stream_ack": {
          // Real end-to-end ack from Web <canvas> -> Hub -> NodeAgent -> agent-browser
          const parsed = BrowserStreamAckSchema.parse(params);
          const key = parsed.profileId ?? parsed.sessionId ?? "default";
          const forwarded = this.browser.forwardStreamAck(key, parsed.seq);
          replyOk({ forwarded });
          return;
        }

        case "browser.stream_input": {
          const parsed = BrowserStreamInputRpcSchema.parse(params);
          const forwarded = await this.browser.forwardStreamInput(parsed.profileId, parsed.event);
          replyOk({ forwarded });
          return;
        }

        default:
          replyErr(`Unknown method: ${method}`);
      }
    } catch (err) {
      replyErr(String(err));
    }
  }
}
