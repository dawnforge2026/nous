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

  it("syncs active stepCount and branchName monotonically during relay polling with zero churn on unchanged ticks", async () => {
    const relay = createBlindRelayServer({
      host: "127.0.0.1",
      port: 0,
    });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.stop());

    const remoteDir = makeTempDir("nous-fed-relay-live-remote");
    const callerDir = makeTempDir("nous-fed-relay-live-caller");
    const remoteKeysDir = join(remoteDir, "keys");
    const callerKeysDir = join(callerDir, "keys");
    mkdirSync(remoteKeysDir, { recursive: true });
    mkdirSync(callerKeysDir, { recursive: true });

    const remoteHub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: "remote-live-token",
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
      federationLivenessIntervalMs: 0,
    });
    cleanups.push(() => remoteHub.stop());
    const remoteInfo = await remoteHub.start();

    await waitForCondition(() => remoteHub.cloudPort.getStatus().state === "connected", {
      label: "remoteHub connected to blind relay",
    });
    const remoteStatus = remoteHub.cloudPort.getStatus();

    const callerHub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: "caller-live-token",
      profileName: "home",
      networkBoundary: "lan_with_relay",
      keysDir: callerKeysDir,
      relay: {
        enabled: true,
        relayUrl: relayInfo.url,
        allowLocalInsecureWs: true,
        reconnectIntervalMs: 250,
      },
      federationLivenessIntervalMs: 0,
      federationRelayPollIntervalMs: 0,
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

    const pairRes = await fetch(`${remoteInfo.baseUrl}/api/v1/relay/peers`, {
      method: "POST",
      headers: {
        authorization: "Bearer remote-live-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        peerId: "home-caller-hub",
        label: "Home Caller Hub",
        publicKeyPem: callerRelayStatus.hubPublicKeyPem!,
      }),
    });
    expect(pairRes.status).toBe(201);

    const remoteHandles = new Map<
      string,
      { turn: RunTurnInvocation; push: (ev: CanonicalTurnEvent) => void }
    >();
    await connectMockAcpNode({
      wsUrl: remoteInfo.wsNodeUrl,
      nodeId: "node-corp-vm",
      allowedRoots: [remoteDir],
      onRunTurn: (turn, push) => {
        remoteHandles.set(turn.sessionId, { turn, push });
      },
    });
    const callerNode = await connectMockAcpNode({
      wsUrl: callerInfo.wsNodeUrl,
      nodeId: "node-home-local",
      allowedRoots: [callerDir],
      onRunTurn: (_turn, push) => {
        push({ type: "done", finalText: "Parent woke up.", stopReason: "end_turn" });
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
      title: "Relay Live Progress Parent",
    });

    // Subscribe to callerHub UI WS before delegating (attach message handler before awaiting open)
    const uiEvents: Array<{
      action?: string;
      status?: string;
      stepCount?: number;
      branchName?: string | null;
      externalDelegationId?: string;
    }> = [];
    const uiWs = new WebSocket(
      `${callerInfo.baseUrl.replace(/^http/, "ws")}/ws/ui?token=${encodeURIComponent("caller-live-token")}`,
    );
    cleanups.push(() => {
      try {
        uiWs.terminate();
      } catch {
        // ignore
      }
    });
    await new Promise<void>((resolve, reject) => {
      uiWs.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf-8")) as {
          event?: {
            kind?: string;
            payload?: {
              action?: string;
              externalDelegationId?: string;
              delegation?: {
                status?: string;
                stepCount?: number;
                branchName?: string | null;
              };
            };
          };
        };
        if (msg.event?.kind === "external_delegation_updated") {
          uiEvents.push({
            action: msg.event.payload?.action,
            externalDelegationId: msg.event.payload?.externalDelegationId,
            status: msg.event.payload?.delegation?.status,
            stepCount: msg.event.payload?.delegation?.stepCount,
            branchName: msg.event.payload?.delegation?.branchName,
          });
        }
      });
      uiWs.once("open", () => resolve());
      uiWs.once("error", reject);
    });

    const delRes = await fetch(
      `${callerInfo.baseUrl}/api/v1/sessions/${encodeURIComponent(parentSess.id)}/federation/delegate`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer caller-live-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          peerId: "corp-vm",
          targetBot: remoteBot.name,
          prompt: "Execute multi-step remote task over relay",
          title: "Relay Live Step Sync",
          wakeParentOnComplete: true,
        }),
      },
    );
    expect(delRes.status).toBe(201);
    const delJson = (await delRes.json()) as {
      externalDelegationId: string;
      remoteSessionId: string;
    };

    await waitForCondition(() => remoteHandles.has(delJson.remoteSessionId), {
      label: "remote relay turn started",
    });
    const remoteHandle = remoteHandles.get(delJson.remoteSessionId)!;

    // 1. Advance 2 tool steps + set branchName on active remote session while turn stays running
    for (const idx of [1, 2]) {
      remoteHandle.push({
        type: "tool_start",
        callId: `call_relay_live_${idx}`,
        name: "run_cmd",
        input: { step: idx },
      });
      remoteHandle.push({
        type: "tool_end",
        callId: `call_relay_live_${idx}`,
        output: `step ${idx} ok`,
        isError: false,
        durationMs: 15,
      });
    }
    remoteHub.coreDb.db
      .prepare("UPDATE sessions SET branch_name = ? WHERE id = ?")
      .run("feat/relay-live-progress", delJson.remoteSessionId);

    await waitForCondition(
      () => remoteHub.orchestrator.getSession(delJson.remoteSessionId)?.stepCount === 2,
      { label: "remote session stepCount reached 2" },
    );

    const sweep1 = await callerHub.reconcileStaleExternalDelegations({
      staleThresholdMs: 0,
    });
    expect(sweep1.checked).toBe(1);
    expect(sweep1.skippedActiveIds).toEqual([delJson.externalDelegationId]);
    expect(sweep1.reconciledIds).toEqual([]);
    expect(sweep1.wokeParentSessionIds).toEqual([]);

    const syncedRec = callerHub.orchestrator.getExternalDelegation(delJson.externalDelegationId)!;
    expect(syncedRec.status).toBe("running");
    expect(syncedRec.stepCount).toBe(2);
    expect(syncedRec.branchName).toBe("feat/relay-live-progress");
    expect(callerNode.runTurns).toHaveLength(0);

    await waitForCondition(
      () =>
        uiEvents.some(
          (e) =>
            e.externalDelegationId === delJson.externalDelegationId &&
            e.action === "updated" &&
            e.status === "running" &&
            e.stepCount === 2 &&
            e.branchName === "feat/relay-live-progress",
        ),
      { label: "WS external_delegation_updated live stepCount broadcast received" },
    );

    // 2. Unchanged follow-up poll MUST be a strict no-op (no SQLite write, no extra WS broadcast)
    const updatedAtAfterSync = syncedRec.updatedAt;
    const uiEventCountAfterSync = uiEvents.length;
    await new Promise((r) => setTimeout(r, 15));

    const sweepNoop = await callerHub.reconcileStaleExternalDelegations({
      staleThresholdMs: 0,
    });
    expect(sweepNoop.checked).toBe(1);
    expect(sweepNoop.skippedActiveIds).toEqual([delJson.externalDelegationId]);
    expect(sweepNoop.reconciledIds).toEqual([]);
    expect(callerHub.orchestrator.getExternalDelegation(delJson.externalDelegationId)?.updatedAt).toBe(
      updatedAtAfterSync,
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(uiEvents).toHaveLength(uiEventCountAfterSync);

    // 3. Monotonic guarantee: simulated remote rollover / lower stepCount MUST NEVER regress local stepCount
    remoteHub.coreDb.db
      .prepare("UPDATE sessions SET step_count = 1 WHERE id = ?")
      .run(delJson.remoteSessionId);
    await new Promise((r) => setTimeout(r, 15));

    const sweepMonotonic = await callerHub.reconcileStaleExternalDelegations({
      staleThresholdMs: 0,
    });
    expect(sweepMonotonic.skippedActiveIds).toEqual([delJson.externalDelegationId]);
    expect(sweepMonotonic.reconciledIds).toEqual([]);
    const afterMonotonic = callerHub.orchestrator.getExternalDelegation(
      delJson.externalDelegationId,
    )!;
    expect(afterMonotonic.stepCount).toBe(2);
    expect(afterMonotonic.updatedAt).toBe(updatedAtAfterSync);
    await new Promise((r) => setTimeout(r, 40));
    expect(uiEvents).toHaveLength(uiEventCountAfterSync);

    // 4. Advance further (to stepCount 4) and finish -> terminal reconciliation preserves final count & wakes parent
    remoteHub.coreDb.db
      .prepare("UPDATE sessions SET step_count = 3 WHERE id = ?")
      .run(delJson.remoteSessionId);
    remoteHandle.push({
      type: "tool_start",
      callId: "call_relay_live_4",
      name: "run_cmd",
      input: { step: 4 },
    });
    remoteHandle.push({
      type: "tool_end",
      callId: "call_relay_live_4",
      output: "step 4 ok",
      isError: false,
      durationMs: 10,
    });
    remoteHandle.push({
      type: "done",
      finalText: "Completed all 4 steps over relay.",
      stopReason: "end_turn",
    });
    await waitForCondition(
      () => remoteHub.orchestrator.getSession(delJson.remoteSessionId)?.status === "idle",
      { label: "remote relay session settled idle" },
    );

    const sweepFinal = await callerHub.reconcileStaleExternalDelegations({
      staleThresholdMs: 0,
    });
    expect(sweepFinal.reconciledIds).toEqual([delJson.externalDelegationId]);
    expect(sweepFinal.wokeParentSessionIds).toEqual([parentSess.id]);

    const finalRec = callerHub.orchestrator.getExternalDelegation(delJson.externalDelegationId)!;
    expect(finalRec.status).toBe("completed");
    expect(finalRec.stepCount).toBe(4);
    expect(finalRec.branchName).toBe("feat/relay-live-progress");

    await waitForCondition(
      () => callerNode.runTurns.some((t) => t.userPrompt.includes("[EXTERNAL_DELEGATION_UPDATE]")),
      { label: "parent woken after terminal relay reconciliation" },
    );
  }, 20_000);

  it("auto-updates active stepCount live via the relay fast watcher before remote completion", async () => {
    const relay = createBlindRelayServer({ host: "127.0.0.1", port: 0 });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.stop());

    const remoteDir = makeTempDir("nous-fed-relay-watcher-remote");
    const callerDir = makeTempDir("nous-fed-relay-watcher-caller");
    const remoteKeysDir = join(remoteDir, "keys");
    const callerKeysDir = join(callerDir, "keys");
    mkdirSync(remoteKeysDir, { recursive: true });
    mkdirSync(callerKeysDir, { recursive: true });

    const remoteHub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: "remote-watcher-token",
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

    await waitForCondition(() => remoteHub.cloudPort.getStatus().state === "connected", {
      label: "remoteHub connected to blind relay",
    });
    const remoteStatus = remoteHub.cloudPort.getStatus();

    const callerHub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: "caller-watcher-token",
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

    const pairRes = await fetch(`${remoteInfo.baseUrl}/api/v1/relay/peers`, {
      method: "POST",
      headers: {
        authorization: "Bearer remote-watcher-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        peerId: "home-caller-hub",
        label: "Home Caller Hub",
        publicKeyPem: callerRelayStatus.hubPublicKeyPem!,
      }),
    });
    expect(pairRes.status).toBe(201);

    const remoteHandles = new Map<
      string,
      { turn: RunTurnInvocation; push: (ev: CanonicalTurnEvent) => void }
    >();
    await connectMockAcpNode({
      wsUrl: remoteInfo.wsNodeUrl,
      nodeId: "node-corp-vm",
      allowedRoots: [remoteDir],
      onRunTurn: (turn, push) => {
        remoteHandles.set(turn.sessionId, { turn, push });
      },
    });
    await connectMockAcpNode({
      wsUrl: callerInfo.wsNodeUrl,
      nodeId: "node-home-local",
      allowedRoots: [callerDir],
      onRunTurn: (_turn, push) => {
        push({ type: "done", finalText: "Acknowledged.", stopReason: "end_turn" });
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
      title: "Watcher Live Step Parent",
    });

    const delRes = await fetch(
      `${callerInfo.baseUrl}/api/v1/sessions/${encodeURIComponent(parentSess.id)}/federation/delegate`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer caller-watcher-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          peerId: "corp-vm",
          targetBot: remoteBot.name,
          prompt: "Run active steps observed by fast watcher",
          title: "Fast Watcher Live Steps",
        }),
      },
    );
    expect(delRes.status).toBe(201);
    const delJson = (await delRes.json()) as {
      externalDelegationId: string;
      remoteSessionId: string;
    };

    await waitForCondition(() => remoteHandles.has(delJson.remoteSessionId), {
      label: "remote watcher turn started",
    });
    const remoteHandle = remoteHandles.get(delJson.remoteSessionId)!;

    // Emit 2 tool steps while keeping the remote turn actively running
    for (const idx of [1, 2]) {
      remoteHandle.push({
        type: "tool_start",
        callId: `call_watcher_${idx}`,
        name: "inspect",
        input: { idx },
      });
      remoteHandle.push({
        type: "tool_end",
        callId: `call_watcher_${idx}`,
        output: `ok ${idx}`,
        isError: false,
        durationMs: 10,
      });
    }

    // Fast watcher (80ms) must automatically update local external_delegations.stepCount while still running!
    await waitForCondition(
      () => {
        const rec = callerHub.orchestrator.getExternalDelegation(delJson.externalDelegationId);
        return rec?.status === "running" && rec.stepCount === 2;
      },
      { timeoutMs: 8_000, label: "fast watcher synced active stepCount to 2 while running" },
    );

    // Finish remote turn and verify fast watcher transitions to completed
    remoteHandle.push({
      type: "done",
      finalText: "Finished watcher test.",
      stopReason: "end_turn",
    });
    await waitForCondition(
      () =>
        callerHub.orchestrator.getExternalDelegation(delJson.externalDelegationId)?.status ===
        "completed",
      { timeoutMs: 8_000, label: "fast watcher reconciled completion" },
    );
    expect(
      callerHub.orchestrator.getExternalDelegation(delJson.externalDelegationId)?.stepCount,
    ).toBe(2);
  }, 20_000);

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
