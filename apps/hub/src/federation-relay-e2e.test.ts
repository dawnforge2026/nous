import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import {
  createBlindRelayServer,
  generateIdentityKeyPair,
  type BlindRelayObservedFrame,
} from "@nous/cloud-relay";
import {
  CLOUD_PORT_FORBIDDEN_BY_BOUNDARY,
  type CanonicalTurnEvent,
} from "@nous/protocol";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";

const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

interface RunTurnInvocation {
  sessionId: string;
  runId: string;
  generation: number;
  userPrompt: string;
  cwd: string;
}

async function waitForCondition(
  predicate: () => boolean,
  opts: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 12_000;
  const intervalMs = opts.intervalMs ?? 25;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for condition: ${opts.label ?? "predicate"}`);
}

describe("@nous/hub: Cross-Hub Federation over Zero-Knowledge E2EE Blind Relay (Two-Hub E2E)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // ignore cleanup errors
      }
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = join(
      tmpdir(),
      `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    );
    mkdirSync(dir, { recursive: true });
    cleanups.push(() =>
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
    );
    return dir;
  }

  async function connectMockAcpNode(opts: {
    wsUrl: string;
    nodeId: string;
    allowedRoots: string[];
    onRunTurn?: (
      turn: RunTurnInvocation,
      pushEvent: (event: CanonicalTurnEvent) => void,
    ) => void | Promise<void>;
    onCancelTurn?: (params: { sessionId: string; runId?: string }) => void;
  }): Promise<{
    ws: WebSocket;
    runTurns: RunTurnInvocation[];
    cancelledSessionIds: string[];
    pushTurnEvent: (
      turn: Pick<RunTurnInvocation, "sessionId" | "runId" | "generation">,
      event: CanonicalTurnEvent,
    ) => void;
    close: () => Promise<void>;
  }> {
    const keyPair = generateEd25519KeyPair();
    const runTurns: RunTurnInvocation[] = [];
    const cancelledSessionIds: string[] = [];
    const seqByRun = new Map<string, number>();
    const ws = new WebSocket(opts.wsUrl);
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });

    const pushTurnEvent = (
      turn: Pick<RunTurnInvocation, "sessionId" | "runId" | "generation">,
      event: CanonicalTurnEvent,
    ) => {
      const seq = (seqByRun.get(turn.runId) ?? 0) + 1;
      seqByRun.set(turn.runId, seq);
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          priority: "normal",
          method: "session.event",
          params: {
            sessionId: turn.sessionId,
            runId: turn.runId,
            generation: turn.generation,
            seq,
            event,
          },
        }),
      );
    };

    await new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(
        () => rejectReady(new Error(`Mock node ${opts.nodeId} handshake timeout`)),
        5_000,
      );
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
                  acpProviders: ["mock-acp"],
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
          resolveReady();
          return;
        }
        if (msg.method === "session.run_turn" && msg.params) {
          const turn: RunTurnInvocation = {
            sessionId: String(msg.params.sessionId ?? ""),
            runId: String(msg.params.runId ?? ""),
            generation: Number(msg.params.generation ?? 1),
            userPrompt: String(msg.params.userPrompt ?? ""),
            cwd: String(msg.params.cwd ?? ""),
          };
          runTurns.push(turn);
          if (msg.id) {
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { accepted: true } }));
          }
          if (opts.onRunTurn) {
            await opts.onRunTurn(turn, (ev) => pushTurnEvent(turn, ev));
          }
          return;
        }
        if (msg.method === "session.cancel" && msg.params) {
          const sid = String(msg.params.sessionId ?? "");
          cancelledSessionIds.push(sid);
          opts.onCancelTurn?.({
            sessionId: sid,
            runId: typeof msg.params.runId === "string" ? msg.params.runId : undefined,
          });
          if (msg.id) {
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { cancelled: true } }));
          }
          return;
        }
        if (msg.method && msg.id !== undefined) {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
        }
      });
      ws.once("error", (err) => {
        clearTimeout(timer);
        rejectReady(err);
      });
    });

    return {
      ws,
      runTurns,
      cancelledSessionIds,
      pushTurnEvent,
      close: async () => {
        ws.close();
      },
    };
  }

  it("delegates, reconciles completion without inbound callbacks, cancels, and enriches traces across two NAT'd Hubs over an E2EE Blind Relay", async () => {
    const observedFrames: BlindRelayObservedFrame[] = [];
    const relay = createBlindRelayServer({
      host: "127.0.0.1",
      port: 0,
      onOpaqueFrame: (frame) => {
        observedFrames.push(frame);
      },
    });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.stop());

    const remoteDir = makeTempDir("nous-fed-relay-remote");
    const callerDir = makeTempDir("nous-fed-relay-caller");
    const remoteKeysDir = join(remoteDir, "keys");
    const callerKeysDir = join(callerDir, "keys");
    mkdirSync(remoteKeysDir, { recursive: true });
    mkdirSync(callerKeysDir, { recursive: true });

    // Remote "intranet VM" Hub (work profile with explicit dual opt-in: lan_with_relay + allowManagedProfileRelay)
    const remoteHub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: "remote-vm-hub-token",
      profileName: "work",
      networkBoundary: "lan_with_relay",
      keysDir: remoteKeysDir,
      relay: {
        enabled: true,
        relayUrl: relayInfo.url,
        allowLocalInsecureWs: true,
        allowManagedProfileRelay: true,
        reconnectIntervalMs: 250,
      },
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    cleanups.push(() => remoteHub.stop());
    const remoteInfo = await remoteHub.start();

    // Wait until Remote Hub registers with the blind relay
    await waitForCondition(() => remoteHub.cloudPort.getStatus().state === "connected", {
      label: "remoteHub connected to blind relay",
    });
    const remoteStatus = remoteHub.cloudPort.getStatus();
    expect(remoteStatus.hubPublicKeyPem).toBeTruthy();

    // Caller Hub (home profile) — configured ONLY with `relay` transport (NO `hubUrl`, NO static peer token!)
    const callerHub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: "caller-home-hub-token",
      profileName: "home",
      networkBoundary: "lan_with_relay",
      keysDir: callerKeysDir,
      relay: {
        enabled: true,
        relayUrl: relayInfo.url,
        allowLocalInsecureWs: true,
        reconnectIntervalMs: 250,
      },
      federationRelayPollIntervalMs: 80,
      federationPeers: [
        {
          id: "corp-vm",
          label: "Company VM Hub",
          targetProfile: "work",
          relay: {
            relayUrl: relayInfo.url,
            hubPublicKeyPem: remoteStatus.hubPublicKeyPem!,
            allowLocalInsecureWs: true,
          },
          allowedBots: ["CorpCoder"],
        },
      ],
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    cleanups.push(() => callerHub.stop());
    const callerInfo = await callerHub.start();

    await waitForCondition(() => callerHub.cloudPort.getStatus().state === "connected", {
      label: "callerHub connected to blind relay",
    });
    const callerRelayStatus = callerHub.cloudPort.getStatus();
    expect(callerRelayStatus.hubPublicKeyPem).toBeTruthy();

    // Pair Caller Hub's Ed25519 public key on Remote Hub (no static token ever shared!)
    const pairRes = await fetch(`${remoteInfo.baseUrl}/api/v1/relay/peers`, {
      method: "POST",
      headers: {
        authorization: "Bearer remote-vm-hub-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        peerId: "home-caller-hub",
        label: "Home Caller Hub",
        publicKeyPem: callerRelayStatus.hubPublicKeyPem!,
      }),
    });
    expect(pairRes.status).toBe(201);

    // Verify GET /api/v1/federation/peers returns sanitized relay peer summary
    const peersRes = await fetch(`${callerInfo.baseUrl}/api/v1/federation/peers`, {
      headers: { authorization: "Bearer caller-home-hub-token" },
    });
    expect(peersRes.status).toBe(200);
    const peersBody = (await peersRes.json()) as {
      peers: Array<{
        id: string;
        transport?: string;
        hubUrl?: string | null;
        relayUrl?: string | null;
      }>;
    };
    expect(peersBody.peers).toHaveLength(1);
    expect(peersBody.peers[0]).toMatchObject({
      id: "corp-vm",
      transport: "relay",
      hubUrl: null,
      relayUrl: relayInfo.url,
    });

    // Connect mock nodes to both Hubs
    const remoteTurnBehavior: { autoComplete: boolean } = { autoComplete: true };
    const remoteNode = await connectMockAcpNode({
      wsUrl: remoteInfo.wsNodeUrl,
      nodeId: "node-corp-vm",
      allowedRoots: [remoteDir],
      onRunTurn: (turn, pushEvent) => {
        if (!remoteTurnBehavior.autoComplete) return;
        setTimeout(() => {
          pushEvent({
            type: "usage",
            inputTokens: 120,
            cachedTokens: 20,
            outputTokens: 60,
          });
          pushEvent({
            type: "done",
            finalText:
              "E2EE_RELAY_SECRET_PAYLOAD_RESULT: Fixed corp service and opened https://github.com/example/corp-app/pull/77",
            stopReason: "end_turn",
          });
        }, 40);
      },
    });
    const callerNode = await connectMockAcpNode({
      wsUrl: callerInfo.wsNodeUrl,
      nodeId: "node-home-local",
      allowedRoots: [callerDir],
      onRunTurn: (_turn, pushEvent) => {
        setTimeout(() => {
          pushEvent({
            type: "done",
            finalText: "Parent woke up and acknowledged.",
            stopReason: "end_turn",
          });
        }, 20);
      },
    });

    const remoteBot = remoteHub.orchestrator.createBot({
      name: "CorpCoder",
      defaultNodeId: "node-corp-vm",
      defaultProvider: "mock-acp",
      defaultModel: "mock-model",
      permissionPolicy: "L1",
      homeDir: remoteDir,
    });
    const callerBot = callerHub.orchestrator.createBot({
      name: "HomeCoord",
      defaultNodeId: "node-home-local",
      defaultProvider: "mock-acp",
      defaultModel: "mock-model",
      permissionPolicy: "L1",
      homeDir: callerDir,
    });
    const parentSess = callerHub.orchestrator.createSession({
      botId: callerBot.id,
      title: "Cross-Hub Relay Task",
    });

    // 1. Delegate from Home Hub -> Company VM Hub purely through Blind Relay!
    const uniquePromptMarker = "E2EE_RELAY_UNIQUE_PROMPT_7391";
    const delRes = await fetch(
      `${callerInfo.baseUrl}/api/v1/sessions/${encodeURIComponent(parentSess.id)}/federation/delegate`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer caller-home-hub-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          peerId: "corp-vm",
          targetBot: remoteBot.name,
          prompt: `Run diagnostics for ${uniquePromptMarker}`,
          title: "Relay E2EE Delegation",
          wakeParentOnComplete: true,
        }),
      },
    );
    expect(delRes.status).toBe(201);
    const delJson = (await delRes.json()) as {
      externalDelegationId: string;
      remoteSessionId: string;
      peerId: string;
    };
    expect(delJson.peerId).toBe("corp-vm");
    expect(delJson.remoteSessionId).toBeTruthy();

    // 2. Wait for NAT-to-NAT active relay reconciler to detect completion & wake parent Bot!
    await waitForCondition(
      () =>
        callerHub.orchestrator.getExternalDelegation(delJson.externalDelegationId)?.status ===
        "completed",
      { timeoutMs: 8_000, label: "relay delegation reconciled to completed" },
    );

    const completedDel = callerHub.orchestrator.getExternalDelegation(delJson.externalDelegationId)!;
    expect(completedDel.status).toBe("completed");
    expect(completedDel.summary).toContain("E2EE_RELAY_SECRET_PAYLOAD_RESULT");
    expect(completedDel.prUrl).toBe("https://github.com/example/corp-app/pull/77");

    // Parent Bot on Home Hub automatically received the wakeup prompt!
    await waitForCondition(
      () =>
        callerNode.runTurns.some((t) =>
          t.userPrompt.includes("[EXTERNAL_DELEGATION_UPDATE]"),
        ),
      { timeoutMs: 8_000, label: "parent session woken with EXTERNAL_DELEGATION_UPDATE" },
    );
    const wakeTurn = callerNode.runTurns.find((t) =>
      t.userPrompt.includes("[EXTERNAL_DELEGATION_UPDATE]"),
    )!;
    expect(wakeTurn.userPrompt).toContain("E2EE_RELAY_SECRET_PAYLOAD_RESULT");

    // 3. Blind relay zero-knowledge guarantee: plaintext prompt & result NEVER appeared on relay wire!
    expect(observedFrames.length).toBeGreaterThan(0);
    const allWire = observedFrames.map((f) => f.rawPayload).join("\n");
    expect(allWire).not.toContain(uniquePromptMarker);
    expect(allWire).not.toContain("E2EE_RELAY_SECRET_PAYLOAD_RESULT");
    expect(allWire).not.toContain("remote-vm-hub-token");
    expect(allWire).not.toContain("caller-home-hub-token");

    // 4. Observatory remote sub-trace enrichment ALSO traverses the E2EE Relay!
    const traceRes = await fetch(
      `${callerInfo.baseUrl}/api/v1/traces/${encodeURIComponent(parentSess.id)}`,
      { headers: { authorization: "Bearer caller-home-hub-token" } },
    );
    expect(traceRes.status).toBe(200);
    const traceJson = (await traceRes.json()) as {
      externalDelegations?: Array<{
        id: string;
        remoteTrace?: { bots?: Array<{ name: string }> } | null;
      }>;
    };
    const tracedDel = traceJson.externalDelegations?.find(
      (d) => d.id === delJson.externalDelegationId,
    );
    expect(tracedDel?.remoteTrace?.bots?.some((b) => b.name === "CorpCoder")).toBe(true);

    // 5. Remote cancellation over E2EE Relay cancels an in-flight turn on Remote Hub!
    remoteTurnBehavior.autoComplete = false;
    const cancelDelRes = await fetch(
      `${callerInfo.baseUrl}/api/v1/sessions/${encodeURIComponent(parentSess.id)}/federation/delegate`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer caller-home-hub-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          peerId: "corp-vm",
          targetBot: remoteBot.name,
          prompt: "Long running remote task to cancel via relay",
          title: "Relay Cancel Test",
        }),
      },
    );
    expect(cancelDelRes.status).toBe(201);
    const cancelDelJson = (await cancelDelRes.json()) as {
      remoteSessionId: string;
    };
    await waitForCondition(
      () => remoteNode.runTurns.some((t) => t.sessionId === cancelDelJson.remoteSessionId),
      { label: "second remote turn started" },
    );

    const cancelParentRes = await fetch(
      `${callerInfo.baseUrl}/api/v1/sessions/${encodeURIComponent(parentSess.id)}/cancel`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer caller-home-hub-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ reason: "operator_abort_over_relay" }),
      },
    );
    expect(cancelParentRes.status).toBe(200);
    await waitForCondition(
      () => remoteNode.cancelledSessionIds.includes(cancelDelJson.remoteSessionId),
      { timeoutMs: 8_000, label: "remote turn cancelled over E2EE relay" },
    );
  });

  it("rejects relay-backed federation peers on work/intranet_only Hub with CLOUD_PORT_FORBIDDEN_BY_BOUNDARY", () => {
    const samplePubKey = generateIdentityKeyPair().publicKeyPem;
    expect(
      () =>
        new HubServer({
          host: "127.0.0.1",
          port: 0,
          dbPath: ":memory:",
          apiToken: "work-strict-token",
          profileName: "work",
          networkBoundary: "intranet_only",
          federationPeers: [
            {
              id: "forbidden-relay",
              label: "Forbidden Relay Peer",
              relay: {
                relayUrl: "wss://relay.example.com/ws",
                hubPublicKeyPem: samplePubKey,
              },
            },
          ],
        }),
    ).toThrow(new RegExp(CLOUD_PORT_FORBIDDEN_BY_BOUNDARY));
  });
});
