import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import type { CanonicalTurnEvent } from "@nous/protocol";
import { generateEd25519KeyPair, signChallenge } from "../auth.js";
import { HubServer } from "../hub-server.js";
import {
  classifySetupTimeoutForFailover,
  HubFailoverService,
} from "./failover-service.js";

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

describe("HubFailoverService — ACP setup timeout resilience & Zero-Mutation Gate", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function makeDir(prefix: string): string {
    const dir = join(
      tmpdir(),
      `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    );
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    return dir;
  }

  async function startTestHub() {
    const dir = makeDir("nous-failover-svc");
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "test-failover-svc-token",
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

  it("classifies session/new and session/resume 30000ms setup timeouts as retryable ONLY when mutatingToolCalls === 0", () => {
    const newZero = classifySetupTimeoutForFailover({
      code: "ACP_TURN_FAILED",
      message: "ACP session/new timeout (30000ms) for agy-acp",
      mutatingToolCalls: 0,
    });
    expect(newZero.isSetupTimeout).toBe(true);
    expect(newZero.operation).toBe("session/new");
    expect(newZero.timeoutMs).toBe(30_000);
    expect(newZero.providerId).toBe("agy-acp");
    expect(newZero.errorClass).toBe("provider_timeout");
    expect(newZero.retryableForFailover).toBe(true);
    expect(newZero.reason).toBe("acp_setup_timeout:session/new");

    const resumeZero = classifySetupTimeoutForFailover({
      code: "ACP_SETUP_TIMEOUT",
      message: "ACP session/resume timeout (30000ms) for codex-acp",
      mutatingToolCalls: 0,
    });
    expect(resumeZero.isSetupTimeout).toBe(true);
    expect(resumeZero.operation).toBe("session/resume");
    expect(resumeZero.timeoutMs).toBe(30_000);
    expect(resumeZero.providerId).toBe("codex-acp");
    expect(resumeZero.errorClass).toBe("provider_timeout");
    expect(resumeZero.retryableForFailover).toBe(true);
    expect(resumeZero.reason).toBe("acp_setup_timeout:session/resume");

    // Zero-Mutation Gate: mutatingToolCalls > 0 MUST NOT be retryable
    const resumeMutated = classifySetupTimeoutForFailover({
      code: "ACP_TURN_FAILED",
      message: "ACP session/resume timeout (30000ms) for codex-acp",
      errorClass: "provider_timeout",
      retryableForFailover: true,
      mutatingToolCalls: 1,
    });
    expect(resumeMutated.isSetupTimeout).toBe(true);
    expect(resumeMutated.errorClass).toBe("provider_timeout");
    expect(resumeMutated.retryableForFailover).toBe(false);
    expect(resumeMutated.reason).toBe("acp_setup_timeout_blocked_by_mutation:session/resume");

    const newMutated = classifySetupTimeoutForFailover({
      code: "ACP_TURN_FAILED",
      message: "ACP session/new timeout (30000ms) for agy-acp",
      mutatingToolCalls: 2,
    });
    expect(newMutated.isSetupTimeout).toBe(true);
    expect(newMutated.retryableForFailover).toBe(false);
    expect(newMutated.reason).toBe("acp_setup_timeout_blocked_by_mutation:session/new");
  });

  it("retries session/new and session/resume 30000ms timeouts on configured fallback when mutatingToolCalls === 0 and records structured diagnostics", async () => {
    const { dir, hub, info, headers } = await startTestHub();

    const node = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-setup-to-1",
      allowedRoots: [dir],
      acpProviders: ["agy-acp", "codex-acp"],
      onRunTurn: async (params, emit) => {
        if (params.provider === "agy-acp") {
          const prompt = String(params.userPrompt ?? "");
          const op = prompt.includes("RESUME_TIMEOUT") ? "session/resume" : "session/new";
          // Intentionally omit errorClass & retryableForFailover to prove HubFailoverService classifies it cleanly
          emit({
            type: "error",
            code: "ACP_TURN_FAILED",
            message: `ACP ${op} timeout (30000ms) for agy-acp`,
            retryable: true,
            mutatingToolCalls: 0,
          });
          return;
        }
        emit({
          type: "done",
          finalText: `Recovered via ${String(params.provider)}/${String(params.model)}`,
          nativeSessionRef: "codex_sess_recovered",
        });
      },
    });

    const createBotRes = await fetch(`${info.baseUrl}/api/v1/bots`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        id: "bot-setup-retry-1",
        name: "Setup Timeout Bot",
        defaultNodeId: "node-setup-to-1",
        defaultProvider: "agy-acp",
        defaultModel: "gemini-3-pro",
        homeDir: dir,
        fallbackProviders: [{ provider: "codex-acp", model: "gpt-5.4", effort: "high" }],
        failoverPolicy: {
          enabled: true,
          maxFailoversPerTurn: 2,
          cooldownMs: 30_000,
          failureThreshold: 3,
        },
      }),
    });
    expect(createBotRes.status).toBe(201);

    // 1. session/new 30000ms timeout -> same_turn_retry to configured codex-acp
    const sess1 = hub.orchestrator.createSession({ botId: "bot-setup-retry-1" });
    hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-setup-new-1",
      sessionId: sess1.id,
      userPrompt: "NEW_TIMEOUT",
      cwd: dir,
    });

    const recovered1 = await waitFor(() => {
      const s = hub.orchestrator.getSession(sess1.id);
      return s && s.status === "idle" && s.provider === "codex-acp" ? s : null;
    });
    expect(recovered1.model).toBe("gpt-5.4");
    expect(node.runTurnCalls).toHaveLength(2);

    // 2. session/resume 30000ms timeout -> same_turn_retry to configured codex-acp
    const sess2 = hub.orchestrator.createSession({ botId: "bot-setup-retry-1" });
    hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-setup-resume-1",
      sessionId: sess2.id,
      userPrompt: "RESUME_TIMEOUT",
      cwd: dir,
    });

    const recovered2 = await waitFor(() => {
      const s = hub.orchestrator.getSession(sess2.id);
      return s && s.status === "idle" && s.provider === "codex-acp" ? s : null;
    });
    expect(recovered2.model).toBe("gpt-5.4");

    // Verify structured diagnostics recorded in HubFailoverService
    const failoverSvc = (hub as unknown as { ctx: { services: { failover: HubFailoverService } } })
      .ctx.services.failover;
    const diags1 = failoverSvc.getRecentDiagnostics({ sessionId: sess1.id });
    expect(diags1).toHaveLength(1);
    expect(diags1[0]).toMatchObject({
      sessionId: sess1.id,
      providerId: "agy-acp",
      targetProviderId: "codex-acp",
      targetModel: "gpt-5.4",
      errorClass: "provider_timeout",
      reason: "acp_setup_timeout:session/new",
      outcome: "same_turn_retry",
      isSetupTimeout: true,
      setupOperation: "session/new",
      mutatingToolCalls: 0,
      retryableForFailover: true,
      timeoutMs: 30_000,
    });
    expect(diags1[0]!.elapsedMs).toBeGreaterThanOrEqual(30_000);

    const diags2 = failoverSvc.getRecentDiagnostics({ sessionId: sess2.id });
    expect(diags2).toHaveLength(1);
    expect(diags2[0]).toMatchObject({
      sessionId: sess2.id,
      providerId: "agy-acp",
      targetProviderId: "codex-acp",
      reason: "acp_setup_timeout:session/resume",
      outcome: "same_turn_retry",
      isSetupTimeout: true,
      setupOperation: "session/resume",
      mutatingToolCalls: 0,
      retryableForFailover: true,
      timeoutMs: 30_000,
    });
    expect(diags2[0]!.elapsedMs).toBeGreaterThanOrEqual(30_000);
  });

  it("NEVER switches or retries on setup timeout when mutatingToolCalls > 0 (Zero-Mutation Gate)", async () => {
    const { dir, hub, info, headers } = await startTestHub();

    const node = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-setup-mut-1",
      allowedRoots: [dir],
      acpProviders: ["agy-acp", "codex-acp"],
      onRunTurn: async (_params, emit) => {
        emit({
          type: "tool_start",
          callId: "tc_write_1",
          name: "edit_file",
          input: { path: "app.ts" },
          toolCategory: "file_edit",
        });
        emit({
          type: "tool_end",
          callId: "tc_write_1",
          output: "ok",
          isError: false,
          durationMs: 10,
          toolCategory: "file_edit",
        });
        // Even if node mistakenly reports mutatingToolCalls: 0 & retryableForFailover: true,
        // Hub's authoritative mutatingToolCalls tracker + Zero-Mutation Gate blocks retry AND switching!
        emit({
          type: "error",
          code: "ACP_TURN_FAILED",
          message: "ACP session/resume timeout (30000ms) for agy-acp",
          retryable: true,
          errorClass: "provider_timeout",
          retryableForFailover: true,
          mutatingToolCalls: 0,
        });
      },
    });

    await fetch(`${info.baseUrl}/api/v1/bots`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        id: "bot-setup-mut-1",
        name: "Setup Mutate Bot",
        defaultNodeId: "node-setup-mut-1",
        defaultProvider: "agy-acp",
        defaultModel: "gemini-3-pro",
        homeDir: dir,
        fallbackProviders: [{ provider: "codex-acp", model: "gpt-5.4" }],
        failoverPolicy: {
          enabled: true,
          maxFailoversPerTurn: 2,
          cooldownMs: 30_000,
          failureThreshold: 2,
        },
      }),
    });

    const sess = hub.orchestrator.createSession({ botId: "bot-setup-mut-1" });
    hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-setup-mut-1",
      sessionId: sess.id,
      userPrompt: "Mutate then setup timeout",
      cwd: dir,
    });

    await waitFor(() =>
      hub.orchestrator.listSessionEvents(sess.id).some((e) => e.kind === "error"),
    );
    await new Promise((r) => setTimeout(r, 80));

    // Must NEVER retry and NEVER switch session provider!
    expect(node.runTurnCalls).toHaveLength(1);
    const finalSess = hub.orchestrator.getSession(sess.id)!;
    expect(finalSess.provider).toBe("agy-acp");
    expect(finalSess.model).toBe("gemini-3-pro");
    expect(
      hub.orchestrator.listSessionEvents(sess.id).some((e) => e.kind === "provider_failover"),
    ).toBe(false);

    const failoverSvc = (hub as unknown as { ctx: { services: { failover: HubFailoverService } } })
      .ctx.services.failover;
    const diags = failoverSvc.getRecentDiagnostics({ sessionId: sess.id });
    expect(diags).toHaveLength(1);
    expect(diags[0]).toMatchObject({
      providerId: "agy-acp",
      outcome: "no_failover",
      noFailoverReason: "non_retryable_error",
      reason: "acp_setup_timeout_blocked_by_mutation:session/resume",
      isSetupTimeout: true,
      setupOperation: "session/resume",
      mutatingToolCalls: 1,
      retryableForFailover: false,
    });
  });

  it("never downgrades to unconfigured providers when fallbackProviders is empty", async () => {
    const { dir, hub, info, headers } = await startTestHub();

    const node = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-no-fb-1",
      allowedRoots: [dir],
      // Node advertises multiple providers, but bot has NO fallbackProviders configured!
      acpProviders: ["agy-acp", "codex-acp", "claude-code-acp"],
      onRunTurn: async (_params, emit) => {
        emit({
          type: "error",
          code: "ACP_TURN_FAILED",
          message: "ACP session/new timeout (30000ms) for agy-acp",
          retryable: true,
          mutatingToolCalls: 0,
        });
      },
    });

    await fetch(`${info.baseUrl}/api/v1/bots`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        id: "bot-no-fb-1",
        name: "Strict High-Tier Bot",
        defaultNodeId: "node-no-fb-1",
        defaultProvider: "agy-acp",
        defaultModel: "gemini-3-pro",
        homeDir: dir,
        // No fallbackProviders configured
        failoverPolicy: {
          enabled: true,
          maxFailoversPerTurn: 2,
          cooldownMs: 30_000,
          failureThreshold: 2,
        },
      }),
    });

    const sess = hub.orchestrator.createSession({ botId: "bot-no-fb-1" });
    hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-no-fb-1",
      sessionId: sess.id,
      userPrompt: "Do not downgrade",
      cwd: dir,
    });

    await waitFor(() =>
      hub.orchestrator.listSessionEvents(sess.id).some((e) => e.kind === "error"),
    );
    await new Promise((r) => setTimeout(r, 80));

    expect(node.runTurnCalls).toHaveLength(1);
    const finalSess = hub.orchestrator.getSession(sess.id)!;
    expect(finalSess.provider).toBe("agy-acp");
    expect(finalSess.model).toBe("gemini-3-pro");

    const failoverSvc = (hub as unknown as { ctx: { services: { failover: HubFailoverService } } })
      .ctx.services.failover;
    const diags = failoverSvc.getRecentDiagnostics({ sessionId: sess.id });
    expect(diags).toHaveLength(1);
    expect(diags[0]).toMatchObject({
      providerId: "agy-acp",
      outcome: "no_failover",
      noFailoverReason: "no_healthy_fallback",
      reason: "acp_setup_timeout:session/new",
      isSetupTimeout: true,
      mutatingToolCalls: 0,
    });
  });

  it("clears currentModeId, extraConfigOptions, and session native capabilities snapshot and clamps effort on cross-provider failover (same_turn_retry & next_turn_handoff)", async () => {
    const { dir, hub, info, headers } = await startTestHub();

    const node = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-fo-clean-1",
      allowedRoots: [dir],
      acpProviders: ["claude-acp", "pi-acp"],
      onRunTurn: async (params, emit) => {
        if (params.provider === "claude-acp") {
          const prompt = String(params.userPrompt ?? "");
          if (prompt.includes("MUTATING_HANDOFF")) {
            emit({
              type: "tool_start",
              callId: "call_mut_1",
              name: "edit_file",
              input: { path: "demo.ts" },
              toolCategory: "file_edit",
            });
            emit({
              type: "error",
              code: "SERVICE_UNAVAILABLE",
              message: "503 Service Unavailable",
              retryable: true,
              errorClass: "service_unavailable",
              retryableForFailover: true,
              mutatingToolCalls: 1,
            });
            return;
          }
          emit({
            type: "error",
            code: "RATE_LIMIT",
            message: "429 Too Many Requests",
            retryable: true,
            errorClass: "rate_limit",
            retryableForFailover: true,
            mutatingToolCalls: 0,
          });
          return;
        }
        emit({
          type: "done",
          finalText: `Handled by ${String(params.provider)}/${String(params.model)}`,
          nativeSessionRef: "pi_sess_clean",
        });
      },
    });

    // Seed live native capabilities for claude-acp (with xhigh/max + modes) and pi-acp (only off..high, NO xhigh)
    const nativeSvc = (
      hub as unknown as {
        ctx: {
          services: {
            nativeCapabilities: {
              recordSnapshot: (p: Record<string, unknown>) => void;
              getSessionSnapshot: (s: unknown) => {
                provider: string;
                currentModeId: string | null;
                availableModes: Array<{ id: string }>;
              };
            };
          };
        };
      }
    ).ctx.services.nativeCapabilities;
    nativeSvc.recordSnapshot({
      nodeId: "node-fo-clean-1",
      snapshot: {
        provider: "pi-acp",
        source: "live",
        availableCommands: [],
        availableModes: [],
        currentModeId: null,
        extraConfigOptions: [],
        availableModels: [
          {
            id: "anthropic/claude-sonnet-4",
            label: "Claude Sonnet 4 (Pi)",
            supportedEfforts: ["off", "minimal", "low", "medium", "high"],
            supportsEffort: true,
          },
        ],
        availableEfforts: ["off", "minimal", "low", "medium", "high"],
        supportsEffort: true,
        supportsCompact: true,
        updatedAt: Date.now(),
      },
    });

    const createBotRes = await fetch(`${info.baseUrl}/api/v1/bots`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        id: "bot-fo-clean-1",
        name: "Clean Failover Bot",
        defaultNodeId: "node-fo-clean-1",
        defaultProvider: "claude-acp",
        defaultModel: "claude-opus-4-6",
        defaultEffort: "xhigh",
        homeDir: dir,
        // Omit effort on fallback target so session's xhigh must clamp against live pi-acp catalog -> high
        fallbackProviders: [{ provider: "pi-acp", model: "anthropic/claude-sonnet-4" }],
        failoverPolicy: {
          enabled: true,
          maxFailoversPerTurn: 2,
          cooldownMs: 30_000,
          failureThreshold: 5,
        },
      }),
    });
    expect(createBotRes.status).toBe(201);

    // 1. same_turn_retry across claude-acp -> pi-acp
    const sess1 = hub.orchestrator.createSession({ botId: "bot-fo-clean-1" });
    hub.orchestrator.setSessionMode(sess1.id, "acceptEdits");
    hub.orchestrator.setSessionConfigOption(sess1.id, "fast", "on");
    nativeSvc.recordSnapshot({
      nodeId: "node-fo-clean-1",
      sessionId: sess1.id,
      snapshot: {
        provider: "claude-acp",
        source: "live",
        availableCommands: [],
        availableModes: [
          { id: "acceptEdits", name: "Accept Edits", semantic: "accept_edits", requiresWritePermission: true },
        ],
        currentModeId: "acceptEdits",
        extraConfigOptions: [],
        supportsCompact: true,
        updatedAt: Date.now(),
      },
    });

    hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-fo-clean-retry",
      sessionId: sess1.id,
      userPrompt: "Read-only retry",
      cwd: dir,
    });

    const recovered1 = await waitFor(() => {
      const s = hub.orchestrator.getSession(sess1.id);
      return s && s.status === "idle" && s.provider === "pi-acp" ? s : null;
    });
    expect(recovered1.currentModeId).toBeNull();
    expect(recovered1.extraConfigOptions).toEqual({});
    expect(recovered1.effort).toBe("high");

    const piCall1 = node.runTurnCalls.find((c) => c.provider === "pi-acp");
    expect(piCall1).toBeDefined();
    expect(piCall1?.effort).toBe("high");
    expect(piCall1?.modeId).toBeUndefined();
    expect(piCall1?.extraConfigOptions).toBeUndefined();

    // Session native capabilities cache must reflect pi-acp, NOT stale claude-acp snapshot
    const capAfter1 = nativeSvc.getSessionSnapshot(recovered1);
    expect(capAfter1.provider).toBe("pi-acp");
    expect(capAfter1.currentModeId).toBeNull();
    expect(capAfter1.availableModes).toEqual([]);

    // 2. next_turn_handoff across claude-acp -> pi-acp (with mutating tool call)
    const sess2 = hub.orchestrator.createSession({ botId: "bot-fo-clean-1" });
    hub.orchestrator.setSessionMode(sess2.id, "acceptEdits");
    hub.orchestrator.setSessionConfigOption(sess2.id, "ultracode", "on");
    nativeSvc.recordSnapshot({
      nodeId: "node-fo-clean-1",
      sessionId: sess2.id,
      snapshot: {
        provider: "claude-acp",
        source: "live",
        availableCommands: [],
        availableModes: [
          { id: "acceptEdits", name: "Accept Edits", semantic: "accept_edits", requiresWritePermission: true },
        ],
        currentModeId: "acceptEdits",
        extraConfigOptions: [],
        supportsCompact: true,
        updatedAt: Date.now(),
      },
    });

    hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-fo-clean-handoff",
      sessionId: sess2.id,
      userPrompt: "MUTATING_HANDOFF",
      cwd: dir,
    });

    const handedOff2 = await waitFor(() => {
      const s = hub.orchestrator.getSession(sess2.id);
      return s && s.status === "idle" && s.provider === "pi-acp" ? s : null;
    });
    expect(handedOff2.currentModeId).toBeNull();
    expect(handedOff2.extraConfigOptions).toEqual({});
    expect(handedOff2.effort).toBe("high");
    const capAfter2 = nativeSvc.getSessionSnapshot(handedOff2);
    expect(capAfter2.provider).toBe("pi-acp");
    expect(capAfter2.currentModeId).toBeNull();
  });
});
