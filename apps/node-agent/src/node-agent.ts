import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";
import {
  captureCheckpoint,
  diffCheckpoints,
  restoreCheckpoint,
} from "@nous/git-workspace";
import {
  currentArch,
  currentPlatform,
  detectOsSandboxKind,
  hostExec,
} from "@nous/node-runtimes";
import {
  ApprovalResolutionSchema,
  HostExecParamsSchema,
  RunTurnParamsSchema,
  SessionCancelParamsSchema,
  WorktreeCheckpointParamsSchema,
  type ActiveRunReport,
  type ApprovalDecision,
  type NodeCapabilities,
} from "@nous/protocol";
import { AcpProviderAdapter, type AcpServerLaunchConfig } from "@nous/provider-acp";
import { loadOrCreateNodeIdentity, signNodeChallenge, type NodeIdentity } from "./identity.js";

export interface NodeAgentOptions {
  nodeId: string;
  name?: string;
  hubWsUrl: string;
  keyDir?: string;
  identity?: NodeIdentity;
  allowedRoots?: string[];
  providers?: AcpServerLaunchConfig[];
  capabilitiesOverride?: Partial<NodeCapabilities>;
  heartbeatIntervalMs?: number;
  reconnectBaseDelayMs?: number;
}

interface ActiveRunState {
  runId: string;
  sessionId: string;
  generation: number;
  abort: AbortController;
  lastEventSeq: number;
  completion?: Promise<unknown>;
}

/**
 * Lightweight Node Agent daemon:
 * - Opens outbound reverse WS connection to Hub (zero inbound ports required).
 * - Authenticates via Ed25519 challenge-response and reports `activeRuns[]` on every reconnect.
 * - Executes ACP turns (with L2 sync approval), `host.exec`, and isolated-index Git checkpoints locally.
 */
export class NodeAgent {
  public readonly identity: NodeIdentity;
  private readonly adapters = new Map<string, AcpProviderAdapter>();
  private readonly activeRuns = new Map<string, ActiveRunState>();
  private readonly pendingApprovals = new Map<string, (decision: ApprovalDecision) => void>();
  private readonly allowedRoots: string[];
  private readonly name: string;
  private readonly hubWsUrl: string;
  private readonly capabilitiesOverride?: Partial<NodeCapabilities>;
  private readonly heartbeatIntervalMs: number;
  private readonly reconnectBaseDelayMs: number;

  private ws: WebSocket | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private stopped = false;
  private registered = false;
  private readyResolvers: Array<() => void> = [];

  constructor(opts: NodeAgentOptions) {
    this.identity = opts.identity ?? loadOrCreateNodeIdentity(opts.nodeId, opts.keyDir);
    this.name = opts.name ?? opts.nodeId;
    this.hubWsUrl = opts.hubWsUrl;
    this.allowedRoots = opts.allowedRoots ?? [];
    this.capabilitiesOverride = opts.capabilitiesOverride;
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? 10_000;
    this.reconnectBaseDelayMs = opts.reconnectBaseDelayMs ?? 200;

    for (const cfg of opts.providers ?? []) {
      this.adapters.set(cfg.id, new AcpProviderAdapter(cfg));
    }
  }

  public registerProvider(cfg: AcpServerLaunchConfig): void {
    this.adapters.set(cfg.id, new AcpProviderAdapter(cfg));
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
        reject(new Error(`NodeAgent ${this.identity.nodeId} failed to connect within ${timeoutMs}ms`));
      }, timeoutMs);
      this.readyResolvers.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  public async stop(): Promise<void> {
    this.stopped = true;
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
  }

  private connectSocket(): void {
    if (this.stopped) return;
    const ws = new WebSocket(this.hubWsUrl);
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
        for (const fn of this.readyResolvers.splice(0)) {
          fn();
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
          herdrCore: true,
          agentBrowser: false,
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
          },
        });
        return;
      }

      void this.handleHubRpc(ws, msg.id as string | number | undefined, method, msg.params);
    });

    ws.on("close", () => {
      this.registered = false;
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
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
          const adapter = this.adapters.get(parsed.provider);
          if (!adapter) {
            replyErr(`Provider not configured on node ${this.identity.nodeId}: ${parsed.provider}`);
            return;
          }

          const abort = new AbortController();
          const runState: ActiveRunState = {
            runId: parsed.runId,
            sessionId: parsed.sessionId,
            generation: parsed.generation,
            abort,
            lastEventSeq: 0,
          };
          this.activeRuns.set(parsed.runId, runState);

          // Acknowledge launch immediately so Hub marks outbox inflight while streaming asynchronously
          replyOk({ accepted: true, runId: parsed.runId });

          const isGitRepo = existsSync(join(parsed.cwd, ".git"));
          runState.completion = adapter
            .runTurn({
              cwd: parsed.cwd,
              prompt: parsed.userPrompt,
              nativeSessionRef: parsed.nativeSessionRef,
              sandbox: parsed.useSandbox
                ? { allowWriteDirs: [parsed.cwd], allowedDomains: parsed.allowedDomains }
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
                    ...(event.type === "done" && isGitRepo ? { worktreePath: parsed.cwd } : {}),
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

        case "session.cancel": {
          const parsed = SessionCancelParamsSchema.parse(params);
          let cancelled = 0;
          for (const run of this.activeRuns.values()) {
            if (run.sessionId === parsed.sessionId && (!parsed.runId || run.runId === parsed.runId)) {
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

        case "worktree.checkpoint": {
          const parsed = WorktreeCheckpointParamsSchema.parse(params);
          const cp = await captureCheckpoint(parsed);
          replyOk(cp);
          return;
        }

        case "worktree.diff": {
          const p = params as { worktreePath: string; fromRef: string; toRef: string };
          const diff = await diffCheckpoints(p.worktreePath, p.fromRef, p.toRef);
          replyOk({ diff });
          return;
        }

        case "worktree.restore": {
          const p = params as { worktreePath: string; refName: string };
          const res = await restoreCheckpoint(p.worktreePath, p.refName);
          replyOk(res);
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
