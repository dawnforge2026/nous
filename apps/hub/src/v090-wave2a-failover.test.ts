import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { ACP_EXTENSION_MAX_PAYLOAD_BYTES, type CanonicalTurnEvent } from "@nous/protocol";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";

const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

async function waitFor<T>(
  predicate: () => T | null | undefined | false | Promise<T | null | undefined | false>,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const val = await predicate();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw lastErr instanceof Error ? lastErr : new Error("Timed out waiting for condition");
}

describe("v0.9.0 Wave 2A: Hub Provider Auto-Failover (Zero-Mutation Gate) + ACP Extensions", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function makeDir(prefix: string): string {
    const d = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(d, { recursive: true });
    cleanups.push(() => rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return d;
  }

  async function startTestHub() {
    const dir = makeDir("nous-wave2a-hub");
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "test-wave2a-token",
      outboxPollMs: 15,
      cronTickMs: 60_000,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());
    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };
    return { dir, hub, info, headers };
  }

  async function connectMockNode(opts: {
    wsUrl: string;
    nodeId: string;
    allowedRoots: string[];
    acpProviders: string[];
    onRunTurn: (
      params: Record<string, unknown>,
      emitEvent: (event: CanonicalTurnEvent) => void,
    ) => void | Promise<void>;
  }) {
    const keyPair = generateEd25519KeyPair();
    const ws = new WebSocket(opts.wsUrl);
    const runTurnCalls: Array<Record<string, unknown>> = [];
    let seq = 0;

    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Mock node connect timeout")), 5_000);
      ws.on("message", async (raw) => {
        const msg = JSON.parse(raw.toString("utf-8")) as {
          id?: string;
          method?: string;
          params?: Record<string, unknown>;
          result?: { ok?: boolean };
        };
        if (msg.method === "node.challenge" && typeof msg.params?.nonce === "string") {
          const sig = signChallenge(msg.params.nonce, opts.nodeId, keyPair.privateKeyPem);
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: `reg-${opts.nodeId}`,
              priority: "control",
              method: "node.register",
              params: {
                nodeId: opts.nodeId,
                name: opts.nodeId,
                platform: HOST_PLATFORM,
                arch: "x64",
                publicKey: keyPair.publicKeyPem,
                challengeSignature: sig,
                capabilities: {
                  acpProviders: opts.acpProviders,
                  herdrCore: false,
                  agentBrowser: false,
                  osSandbox: "none",
                  cow: "none",
                },
                allowedRoots: opts.allowedRoots,
                activeRuns: [],
              },
            }),
          );
          return;
        }
        if (msg.id === `reg-${opts.nodeId}` && msg.result?.ok) {
          clearTimeout(timer);
          resolve();
          return;
        }
        if (msg.method === "session.run_turn" && msg.params) {
          const params = msg.params;
          runTurnCalls.push(params);
          if (msg.id !== undefined) {
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { accepted: true, runId: params.runId },
              }),
            );
          }
          const emitEvent = (event: CanonicalTurnEvent) => {
            seq += 1;
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                priority: "normal",
                method: "session.event",
                params: {
                  sessionId: params.sessionId,
                  runId: params.runId,
                  generation: params.generation,
                  seq,
                  event,
                },
              }),
            );
          };
          await opts.onRunTurn(params, emitEvent);
        }
      });
    });

    return { ws, runTurnCalls };
  }

  it("auto-retries same turn when mutatingToolCalls === 0 and fails over cleanly to healthy fallback", async () => {
    const { dir, hub, info, headers } = await startTestHub();

    const node = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-failover-1",
      allowedRoots: [dir],
      acpProviders: ["codex-acp", "claude-code-acp"],
      onRunTurn: async (params, emit) => {
        if (params.provider === "codex-acp") {
          emit({
            type: "tool_start",
            callId: "tc_ro",
            name: "read_file",
            input: { path: "README.md" },
            toolCategory: "file_read",
          });
          emit({
            type: "tool_end",
            callId: "tc_ro",
            output: "ok",
            isError: false,
            durationMs: 12,
            toolCategory: "file_read",
          });
          emit({
            type: "error",
            code: "ACP_TURN_FAILED",
            message: "HTTP 429 Too Many Requests",
            retryable: true,
            errorClass: "rate_limit",
            retryableForFailover: true,
            mutatingToolCalls: 0,
          });
          return;
        }
        emit({
          type: "done",
          finalText: `Recovered on ${String(params.provider)}/${String(params.model)}`,
          nativeSessionRef: "claude_sess_1",
        });
      },
    });

    // Configure bot with fallbackProviders & failoverPolicy via REST API
    const createBotRes = await fetch(`${info.baseUrl}/api/v1/bots`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        id: "bot-w2a-1",
        name: "Wave2A Bot",
        defaultNodeId: "node-failover-1",
        defaultProvider: "codex-acp",
        defaultModel: "gpt-5.4",
        homeDir: dir,
        fallbackProviders: [
          { provider: "claude-code-acp", model: "claude-sonnet-4-6", effort: "high" },
        ],
        failoverPolicy: {
          enabled: true,
          maxFailoversPerTurn: 2,
          cooldownMs: 30_000,
          failureThreshold: 2,
        },
      }),
    });
    expect(createBotRes.status).toBe(201);
    const createdBot = (await createBotRes.json()) as {
      bot: { fallbackProviders?: unknown[]; failoverPolicy?: { enabled: boolean } };
    };
    expect(createdBot.bot.fallbackProviders).toHaveLength(1);
    expect(createdBot.bot.failoverPolicy?.enabled).toBe(true);

    // Invalid failoverPolicy rejected with 400
    const badPatch = await fetch(`${info.baseUrl}/api/v1/bots/bot-w2a-1`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ failoverPolicy: { maxFailoversPerTurn: 99 } }),
    });
    expect(badPatch.status).toBe(400);

    const sess = hub.orchestrator.createSession({ botId: "bot-w2a-1" });
    hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-retry-1",
      sessionId: sess.id,
      userPrompt: "Summarize repo",
      cwd: dir,
    });

    const finalSess = await waitFor(() => {
      const s = hub.orchestrator.getSession(sess.id);
      return s && s.status === "idle" && s.provider === "claude-code-acp" ? s : null;
    });

    expect(node.runTurnCalls).toHaveLength(2);
    expect(node.runTurnCalls[0]?.provider).toBe("codex-acp");
    expect(node.runTurnCalls[1]?.provider).toBe("claude-code-acp");
    expect(finalSess.turnCount).toBe(1);
    expect(finalSess.model).toBe("claude-sonnet-4-6");

    const events = hub.orchestrator.listSessionEvents(sess.id);
    const failoverEvt = events.find((e) => e.kind === "provider_failover");
    expect(failoverEvt).toBeTruthy();
    expect((failoverEvt?.payload as { mode: string; mutatingToolCalls: number }).mode).toBe(
      "same_turn_retry",
    );
    expect((failoverEvt?.payload as { mutatingToolCalls: number }).mutatingToolCalls).toBe(0);

    const finalEvt = events.find((e) => e.kind === "assistant_final");
    expect((finalEvt?.payload as { finalText: string }).finalText).toBe(
      "Recovered on claude-code-acp/claude-sonnet-4-6",
    );
    // Old failed run was retired cleanly — zero failed jobs in Needs You inbox
    expect(hub.orchestrator.listActiveFailedJobs()).toHaveLength(0);
  });

  it("enforces Zero-Mutation Gate: mutatingToolCalls > 0 NEVER replays, hands off next turn safely", async () => {
    const { dir, hub, info, headers } = await startTestHub();

    const node = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-failover-2",
      allowedRoots: [dir],
      acpProviders: ["codex-acp", "claude-code-acp"],
      onRunTurn: async (params, emit) => {
        if (params.provider === "codex-acp") {
          emit({
            type: "tool_start",
            callId: "tc_mut_1",
            name: "edit_file",
            input: { path: "src/index.ts" },
            toolCategory: "file_edit",
          });
          emit({
            type: "tool_end",
            callId: "tc_mut_1",
            output: "edited",
            isError: false,
            durationMs: 20,
            toolCategory: "file_edit",
          });
          emit({
            type: "error",
            code: "ACP_TURN_FAILED",
            message: "HTTP 503 Service Unavailable",
            retryable: true,
            errorClass: "service_unavailable",
            retryableForFailover: true,
            mutatingToolCalls: 1,
          });
          return;
        }
        emit({
          type: "done",
          finalText: "Continued cleanly on fallback next turn",
        });
      },
    });

    await fetch(`${info.baseUrl}/api/v1/bots`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        id: "bot-w2a-2",
        name: "Wave2A Mutate Bot",
        defaultNodeId: "node-failover-2",
        defaultProvider: "codex-acp",
        defaultModel: "gpt-5.4",
        homeDir: dir,
        fallbackProviders: [{ provider: "claude-code-acp", model: "claude-sonnet-4-6" }],
        failoverPolicy: { enabled: true, maxFailoversPerTurn: 2, cooldownMs: 30_000, failureThreshold: 2 },
      }),
    });

    const sess = hub.orchestrator.createSession({ botId: "bot-w2a-2" });
    hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-mut-1",
      sessionId: sess.id,
      userPrompt: "Apply patch to src/index.ts",
      cwd: dir,
    });

    const handedOffSess = await waitFor(() => {
      const s = hub.orchestrator.getSession(sess.id);
      return s && s.status === "idle" && s.provider === "claude-code-acp" ? s : null;
    });

    // Give outbox a short window to ensure NO replay is dispatched
    await new Promise((r) => setTimeout(r, 80));
    expect(node.runTurnCalls).toHaveLength(1);
    expect(handedOffSess.continuityBrief).toContain("Provider Failover Handoff");

    const events = hub.orchestrator.listSessionEvents(sess.id);
    const failoverEvt = events.find((e) => e.kind === "provider_failover");
    expect((failoverEvt?.payload as { mode: string; mutatingToolCalls: number }).mode).toBe(
      "next_turn_handoff",
    );
    expect((failoverEvt?.payload as { mutatingToolCalls: number }).mutatingToolCalls).toBe(1);

    // Next user turn runs directly on the fallback provider!
    hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-mut-2",
      sessionId: sess.id,
      userPrompt: "Continue verification",
      cwd: dir,
    });
    await waitFor(() => {
      const evts = hub.orchestrator.listSessionEvents(sess.id);
      return evts.some((e) => e.kind === "assistant_final");
    });
    expect(node.runTurnCalls).toHaveLength(2);
    expect(node.runTurnCalls[1]?.provider).toBe("claude-code-acp");
  });

  it("blocks failover on non-retryable errors, exposes /api/v1/providers/health & reset, and captures ACP extensions", async () => {
    const { dir, hub, info, headers } = await startTestHub();

    await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-failover-3",
      allowedRoots: [dir],
      acpProviders: ["codex-acp", "claude-code-acp"],
      onRunTurn: async (params, emit) => {
        const prompt = String(params.userPrompt ?? "");
        if (prompt.includes("NON_RETRYABLE")) {
          emit({
            type: "error",
            code: "ACP_TURN_FAILED",
            message: "Permission denied by user",
            retryable: false,
            errorClass: "permission_denied",
            retryableForFailover: false,
            mutatingToolCalls: 0,
          });
          return;
        }
        if (prompt.includes("EMIT_EXT")) {
          // Ephemeral progress -> should NOT persist to SQLite
          emit({
            type: "acp_extension",
            kind: "compaction_update",
            method: "compaction_update",
            status: "in_progress",
            compactionId: "c_hub_1",
            ephemeral: true,
            timestamp: Date.now(),
          });
          // Durable compaction completion
          emit({
            type: "acp_extension",
            kind: "compaction_update",
            method: "compaction_update",
            status: "completed",
            compactionId: "c_hub_1",
            tokensBefore: 110_000,
            tokensAfter: 20_000,
            timestamp: Date.now(),
          });
          // Durable quota & auth & oversized vendor ext with secret
          emit({
            type: "acp_extension",
            kind: "quota_status",
            method: "quota/status_update",
            status: "ok",
            quotaRemaining: 80,
            quotaLimit: 100,
            timestamp: Date.now(),
          });
          emit({
            type: "acp_extension",
            kind: "auth_status",
            method: "auth/status_update",
            status: "expiring",
            authState: "expiring",
            timestamp: Date.now(),
          });
          emit({
            type: "acp_extension",
            kind: "vendor_ext",
            method: "_ext/acme/trace",
            status: "done",
            data: {
              authorization: "Bearer hub_secret_9876543210",
              blob: "Z".repeat(20_000),
            },
            timestamp: Date.now(),
          });
          emit({ type: "done", finalText: "ext-done" });
        }
      },
    });

    await fetch(`${info.baseUrl}/api/v1/bots`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        id: "bot-w2a-3",
        name: "Wave2A Ext Bot",
        defaultNodeId: "node-failover-3",
        defaultProvider: "codex-acp",
        defaultModel: "gpt-5.4",
        homeDir: dir,
        fallbackProviders: [{ provider: "claude-code-acp", model: "claude-sonnet-4-6" }],
        failoverPolicy: { enabled: true, maxFailoversPerTurn: 2, cooldownMs: 60_000, failureThreshold: 2 },
      }),
    });

    // 1. Non-retryable error never triggers failover
    const sess1 = hub.orchestrator.createSession({ botId: "bot-w2a-3" });
    hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-nr-1",
      sessionId: sess1.id,
      userPrompt: "NON_RETRYABLE",
      cwd: dir,
    });
    await waitFor(() =>
      hub.orchestrator.listSessionEvents(sess1.id).some((e) => e.kind === "error"),
    );
    expect(hub.orchestrator.getSession(sess1.id)?.provider).toBe("codex-acp");
    expect(
      hub.orchestrator.listSessionEvents(sess1.id).some((e) => e.kind === "provider_failover"),
    ).toBe(false);

    // 2. Trip circuit & inspect/reset via REST API
    hub.orchestrator.recordProviderFailure(
      { nodeId: "node-failover-3", provider: "codex-acp", model: "gpt-5.4" },
      { errorClass: "rate_limit", message: "429 #1", failureThreshold: 2, cooldownMs: 60_000 },
    );
    hub.orchestrator.recordProviderFailure(
      { nodeId: "node-failover-3", provider: "codex-acp", model: "gpt-5.4" },
      { errorClass: "rate_limit", message: "429 #2", failureThreshold: 2, cooldownMs: 60_000 },
    );

    const healthRes = await fetch(
      `${info.baseUrl}/api/v1/providers/health?nodeId=node-failover-3`,
      { headers },
    );
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as {
      providers: Array<{ provider: string; state: string }>;
    };
    expect(healthJson.providers).toHaveLength(1);
    expect(healthJson.providers[0]?.state).toBe("open");

    const resetRes = await fetch(`${info.baseUrl}/api/v1/providers/health/reset`, {
      method: "POST",
      headers,
      body: JSON.stringify({ nodeId: "node-failover-3", provider: "codex-acp" }),
    });
    expect(resetRes.status).toBe(200);
    const resetJson = (await resetRes.json()) as {
      ok: boolean;
      resetCount: number;
      providers: Array<{ state: string }>;
    };
    expect(resetJson.ok).toBe(true);
    expect(resetJson.resetCount).toBe(1);
    expect(resetJson.providers[0]?.state).toBe("closed");

    // 3. ACP extension hot/cold split + secret redaction + 8 KiB cap
    const sess2 = hub.orchestrator.createSession({ botId: "bot-w2a-3" });
    hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-ext-1",
      sessionId: sess2.id,
      userPrompt: "EMIT_EXT",
      cwd: dir,
    });
    await waitFor(() =>
      hub.orchestrator.listSessionEvents(sess2.id).some((e) => e.kind === "assistant_final"),
    );

    const extEvents = hub.orchestrator
      .listSessionEvents(sess2.id)
      .filter((e) => e.kind === "acp_extension");
    // 4 durable events (completed compaction, quota, auth, vendor_ext); ephemeral progress NOT persisted!
    expect(extEvents).toHaveLength(4);
    const kinds = extEvents.map((e) => (e.payload as { kind: string }).kind);
    expect(kinds).toEqual(["compaction_update", "quota_status", "auth_status", "vendor_ext"]);
    const vendorPayload = extEvents[3]!.payload as Record<string, unknown>;
    expect(vendorPayload.truncated).toBe(true);
    const serialized = JSON.stringify(vendorPayload);
    expect(serialized).not.toContain("hub_secret_9876543210");
    expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(
      ACP_EXTENSION_MAX_PAYLOAD_BYTES + 64,
    );
  });
});
