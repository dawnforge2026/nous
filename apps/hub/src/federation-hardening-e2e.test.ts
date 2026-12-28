import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import type { CanonicalTurnEvent } from "@nous/protocol";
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
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const intervalMs = opts.intervalMs ?? 25;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for condition: ${opts.label ?? "predicate"}`);
}

describe("@nous/hub: Cross-Hub Federation Cancel Propagation & Orphan Liveness Reconciler", () => {
  const hubCleanups: Array<() => Promise<void> | void> = [];
  const socketCleanups: Array<() => Promise<void> | void> = [];
  const dirCleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    // Stop Hub servers first (reverse start order: caller Hub A before peer Hub B)
    // before terminating mock node sockets and removing temporary SQLite directories.
    for (const queue of [hubCleanups, socketCleanups, dirCleanups]) {
      for (const fn of queue.splice(0).reverse()) {
        try {
          await fn();
        } catch {
          // ignore cleanup errors
        }
      }
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = join(
      tmpdir(),
      `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    );
    mkdirSync(dir, { recursive: true });
    dirCleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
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
    onCancel?: (params: Record<string, unknown>) => void;
  }): Promise<{
    ws: WebSocket;
    runTurns: RunTurnInvocation[];
    pushTurnEvent: (
      turn: Pick<RunTurnInvocation, "sessionId" | "runId" | "generation">,
      event: CanonicalTurnEvent,
    ) => void;
  }> {
    const keyPair = generateEd25519KeyPair();
    const runTurns: RunTurnInvocation[] = [];
    const seqByRun = new Map<string, number>();
    const ws = new WebSocket(opts.wsUrl);
    socketCleanups.push(() => {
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

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Mock node ${opts.nodeId} handshake timeout`)),
        5_000,
      );
      ws.on("message", (raw) => {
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
          resolve();
          return;
        }
        if (msg.method && msg.id !== undefined) {
          const params = msg.params ?? {};
          if (msg.method === "session.run_turn") {
            const turn: RunTurnInvocation = {
              sessionId: String(params.sessionId ?? ""),
              runId: String(params.runId ?? ""),
              generation: Number(params.generation ?? 1),
              userPrompt: String(params.userPrompt ?? ""),
              cwd: String(params.cwd ?? ""),
            };
            runTurns.push(turn);
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { accepted: true } }));
            if (opts.onRunTurn) {
              void Promise.resolve(opts.onRunTurn(turn, (evt) => pushTurnEvent(turn, evt)));
            }
            return;
          }
          if (msg.method === "session.cancel") {
            opts.onCancel?.(params);
          }
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
        }
      });
      ws.on("error", reject);
    });

    return { ws, runTurns, pushTurnEvent };
  }

  it("cancels active external_delegations on cancelSessionTree and propagates POST /api/v1/sessions/:remoteSessionId/cancel to Peer Hub", async () => {
    const dirA = makeTempDir("nous-fed-cancel-a");
    const dirB = makeTempDir("nous-fed-cancel-b");
    const hubAToken = "nous_cancel_hub_a_token_11112222";
    const hubBToken = "nous_cancel_hub_b_token_33334444";

    const hubB = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dirB, "hub-b.sqlite"),
      artifactDir: join(dirB, "artifacts"),
      knowledgeDir: join(dirB, "knowledge"),
      apiToken: hubBToken,
      profileName: "oss",
      outboxPollMs: 25,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      federationLivenessIntervalMs: 0,
    });
    const startedB = await hubB.start();
    hubCleanups.push(() => hubB.stop());

    const remoteCancelsReceived: Array<{ url: string; method: string; auth: string | null; body: string }> = [];
    const spyingFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST" && url.includes("/cancel")) {
        const headers = new Headers(init?.headers);
        remoteCancelsReceived.push({
          url,
          method,
          auth: headers.get("authorization"),
          body: typeof init?.body === "string" ? init.body : "",
        });
      }
      return fetch(input, init);
    };

    const hubA = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dirA, "hub-a.sqlite"),
      artifactDir: join(dirA, "artifacts"),
      knowledgeDir: join(dirA, "knowledge"),
      apiToken: hubAToken,
      profileName: "work",
      networkBoundary: "intranet_only",
      federationPeers: [
        {
          id: "oss",
          label: "OSS Peer Hub",
          hubUrl: startedB.baseUrl,
          targetProfile: "oss",
          tokenEnv: "OSS_PEER_TOKEN",
        },
      ],
      federationPeerCredentials: {
        OSS_PEER_TOKEN: hubBToken,
      },
      federationFetch: spyingFetch,
      outboxPollMs: 25,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      federationLivenessIntervalMs: 0,
    });
    const startedA = await hubA.start();
    hubCleanups.push(() => hubA.stop());

    const remoteNodeCancelCalls: Array<Record<string, unknown>> = [];
    await connectMockAcpNode({
      wsUrl: startedB.localWsNodeUrl,
      nodeId: "node-b",
      allowedRoots: [dirB],
      onCancel: (params) => remoteNodeCancelCalls.push(params),
    });
    await connectMockAcpNode({
      wsUrl: startedA.localWsNodeUrl,
      nodeId: "node-a",
      allowedRoots: [dirA],
    });

    hubB.orchestrator.createBot({
      name: "RemoteWorker",
      defaultNodeId: "node-b",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dirB,
    });
    const botA = hubA.orchestrator.createBot({
      name: "LocalCoord",
      defaultNodeId: "node-a",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dirA,
    });
    const parentSess = hubA.orchestrator.createSession({ botId: botA.id });

    // Delegate from Hub A to Hub B (remote turn stays running indefinitely)
    const delResp = await fetch(
      `${startedA.baseUrl}/api/v1/sessions/${encodeURIComponent(parentSess.id)}/federation/delegate`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${hubAToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          peerId: "oss",
          targetBot: "RemoteWorker",
          prompt: "Long running remote task to cancel",
        }),
      },
    );
    expect(delResp.status).toBe(201);
    const delData = (await delResp.json()) as {
      externalDelegationId: string;
      remoteSessionId: string;
    };

    // Wait for remote session on Hub B to be actively running
    await waitForCondition(
      () => hubB.orchestrator.getSession(delData.remoteSessionId)?.status === "running",
      { label: "remote session running" },
    );
    expect(hubA.orchestrator.getSessionWithDerivedState(parentSess.id)?.derivedState).toBe(
      "waiting_delegation",
    );

    // Cancel parent session tree on Hub A
    const cancelResp = await fetch(
      `${startedA.baseUrl}/api/v1/sessions/${encodeURIComponent(parentSess.id)}/cancel`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${hubAToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ reason: "owner_aborted_workstream" }),
      },
    );
    expect(cancelResp.status).toBe(200);
    const cancelData = (await cancelResp.json()) as {
      cancelledSessionIds: string[];
      cancelledExternalDelegationIds: string[];
    };
    expect(cancelData.cancelledExternalDelegationIds).toEqual([delData.externalDelegationId]);

    // Local external_delegation MUST transition immediately to cancelled & unpin parent derivedState
    const localExt = hubA.orchestrator.getExternalDelegation(delData.externalDelegationId);
    expect(localExt?.status).toBe("cancelled");
    expect(localExt?.completedAt).not.toBeNull();
    expect(hubA.orchestrator.getSessionWithDerivedState(parentSess.id)?.derivedState).toBe("idle");

    // Hub B MUST receive POST /api/v1/sessions/:remoteSessionId/cancel and cancel its remote session + node!
    await waitForCondition(() => remoteCancelsReceived.length === 1, {
      label: "Peer Hub received cancel request",
    });
    expect(remoteCancelsReceived[0]!.url).toBe(
      `${startedB.baseUrl}/api/v1/sessions/${encodeURIComponent(delData.remoteSessionId)}/cancel`,
    );
    expect(remoteCancelsReceived[0]!.auth).toBe(`Bearer ${hubBToken}`);
    expect(remoteCancelsReceived[0]!.body).toContain("owner_aborted_workstream");

    await waitForCondition(
      () =>
        hubB.orchestrator.getSession(delData.remoteSessionId)?.status === "idle" &&
        remoteNodeCancelCalls.some((c) => c.sessionId === delData.remoteSessionId),
      { label: "remote session and node cancelled" },
    );
  }, 20_000);

  it("reconciles stale running wait_all external delegation after dropped callback, recovers summary/PR, unblocks batch, and wakes parent session", async () => {
    const dirA = makeTempDir("nous-fed-orphan-a");
    const dirB = makeTempDir("nous-fed-orphan-b");
    const hubAToken = "nous_orphan_hub_a_token_55556666";
    const hubBToken = "nous_orphan_hub_b_token_77778888";

    const hubB = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dirB, "hub-b.sqlite"),
      artifactDir: join(dirB, "artifacts"),
      knowledgeDir: join(dirB, "knowledge"),
      apiToken: hubBToken,
      profileName: "oss",
      outboxPollMs: 25,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      federationLivenessIntervalMs: 0,
    });
    const startedB = await hubB.start();
    hubCleanups.push(() => hubB.stop());

    const hubA = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dirA, "hub-a.sqlite"),
      artifactDir: join(dirA, "artifacts"),
      knowledgeDir: join(dirA, "knowledge"),
      apiToken: hubAToken,
      profileName: "work",
      networkBoundary: "intranet_only",
      federationPeers: [
        {
          id: "oss",
          label: "OSS Peer Hub",
          hubUrl: startedB.baseUrl,
          targetProfile: "oss",
          tokenEnv: "OSS_PEER_TOKEN",
        },
      ],
      federationPeerCredentials: {
        OSS_PEER_TOKEN: hubBToken,
      },
      outboxPollMs: 25,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      federationLivenessIntervalMs: 0,
    });
    const startedA = await hubA.start();
    hubCleanups.push(() => hubA.stop());

    const nodeATurns: RunTurnInvocation[] = [];
    await connectMockAcpNode({
      wsUrl: startedA.localWsNodeUrl,
      nodeId: "node-a",
      allowedRoots: [dirA],
      onRunTurn: (turn, push) => {
        nodeATurns.push(turn);
        push({ type: "done", finalText: "Parent processed reconciled batch!" });
      },
    });

    const nodeBHandles = new Map<
      string,
      { turn: RunTurnInvocation; push: (ev: CanonicalTurnEvent) => void }
    >();
    await connectMockAcpNode({
      wsUrl: startedB.localWsNodeUrl,
      nodeId: "node-b",
      allowedRoots: [dirB],
      onRunTurn: (turn, push) => {
        nodeBHandles.set(turn.sessionId, { turn, push });
      },
    });

    hubB.orchestrator.createBot({
      name: "RemoteWorker",
      defaultNodeId: "node-b",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dirB,
    });
    const botA = hubA.orchestrator.createBot({
      name: "LocalCoord",
      defaultNodeId: "node-a",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dirA,
    });
    const parentSess = hubA.orchestrator.createSession({ botId: botA.id });

    // Delegate 2 tasks in a `wait_all` batch
    const delegateOne = async (title: string) => {
      const resp = await fetch(
        `${startedA.baseUrl}/api/v1/sessions/${encodeURIComponent(parentSess.id)}/federation/delegate`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${hubAToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            peerId: "oss",
            targetBot: "RemoteWorker",
            title,
            prompt: `Execute ${title}`,
            batchKey: "release-batch-1",
            wakePolicy: "wait_all",
            wakeParentOnComplete: true,
          }),
        },
      );
      expect(resp.status).toBe(201);
      return (await resp.json()) as { externalDelegationId: string; remoteSessionId: string };
    };

    const del1 = await delegateOne("Track A");
    const del2 = await delegateOne("Track B");

    await waitForCondition(
      () => nodeBHandles.has(del1.remoteSessionId) && nodeBHandles.has(del2.remoteSessionId),
      { label: "both remote turns launched" },
    );

    // 1. Track A completes normally via callback
    nodeBHandles.get(del1.remoteSessionId)!.push({
      type: "done",
      finalText: "Track A succeeded.",
    });
    await waitForCondition(
      () => hubA.orchestrator.getExternalDelegation(del1.externalDelegationId)?.status === "completed",
      { label: "Track A callback delivered" },
    );
    // Parent MUST NOT wake yet because Track B is still running in the wait_all batch
    expect(nodeATurns).toHaveLength(0);

    // 2. While Track B is STILL actively running on Peer Hub, running the liveness reconciler MUST skip it!
    const activeSweep = await hubA.reconcileStaleExternalDelegations({ staleThresholdMs: 0 });
    expect(activeSweep.checked).toBe(1);
    expect(activeSweep.skippedActiveIds).toEqual([del2.externalDelegationId]);
    expect(activeSweep.reconciledIds).toEqual([]);
    expect(hubA.orchestrator.getExternalDelegation(del2.externalDelegationId)?.status).toBe("running");

    // 3. Simulate dropped callback on Track B: wipe its callback registration on Peer Hub BEFORE it finishes!
    hubB.coreDb.db
      .prepare("DELETE FROM session_completion_callbacks WHERE session_id = ?")
      .run(del2.remoteSessionId);

    // Also verify pending async continuation guard: attach an unfired one-shot scheduled wakeup on Track B
    // so Track B reaches status="idle" while STILL having hasPendingAsyncContinuation=true!
    const pendingWakeup = hubB.orchestrator.createCronJob({
      name: "track-b-deferred-check",
      scheduleMode: "once",
      runAt: Date.now() + 600_000,
      kind: "turn",
      sessionId: del2.remoteSessionId,
      prompt: "Check deployment status",
      enabled: true,
    });
    nodeBHandles.get(del2.remoteSessionId)!.push({
      type: "done",
      finalText: "Track B finished and opened https://github.com/example/nous/pull/321",
    });
    await waitForCondition(
      () => hubB.orchestrator.getSession(del2.remoteSessionId)?.status === "idle",
      { label: "Track B remote session idle" },
    );

    // Track B is status="idle" BUT has an unfired one-shot wakeup -> hasPendingAsyncContinuation is true
    // -> reconciler MUST NOT close it prematurely!
    const waitingSweep = await hubA.reconcileStaleExternalDelegations({ staleThresholdMs: 0 });
    expect(waitingSweep.skippedActiveIds).toEqual([del2.externalDelegationId]);
    expect(waitingSweep.reconciledIds).toEqual([]);
    expect(hubA.orchestrator.getExternalDelegation(del2.externalDelegationId)?.status).toBe("running");

    // Cancel the pending one-shot wakeup on Track B -> now Track B is truly idle with zero pending continuations
    hubB.orchestrator.deleteCronJob(pendingWakeup.id);

    // Confirm Track B is still stuck `running` locally on Hub A (dropped callback)
    expect(hubA.orchestrator.getExternalDelegation(del2.externalDelegationId)?.status).toBe("running");
    expect(hubA.orchestrator.getSessionWithDerivedState(parentSess.id)?.derivedState).toBe(
      "waiting_delegation",
    );

    // 4. Run liveness reconciler -> reconciles Track B to `completed`, recovers summary & PR URL, and wakes parent!
    const sweep = await hubA.reconcileStaleExternalDelegations({ staleThresholdMs: 0 });
    expect(sweep.checked).toBe(1);
    expect(sweep.reconciledIds).toEqual([del2.externalDelegationId]);
    expect(sweep.wokeParentSessionIds).toEqual([parentSess.id]);

    const reconciledExt2 = hubA.orchestrator.getExternalDelegation(del2.externalDelegationId);
    expect(reconciledExt2?.status).toBe("completed");
    expect(reconciledExt2?.summary).toContain("Track B finished");
    expect(reconciledExt2?.prUrl).toBe("https://github.com/example/nous/pull/321");

    // Parent session wakes cleanly with both Track A & Track B in the wait_all batch update!
    await waitForCondition(() => nodeATurns.length === 1, { label: "parent woken by reconciler" });
    await waitForCondition(
      () => hubA.orchestrator.getSession(parentSess.id)?.status === "idle",
      { label: "woken parent turn settled idle" },
    );
    expect(nodeATurns[0]!.sessionId).toBe(parentSess.id);
    expect(nodeATurns[0]!.userPrompt).toContain("[EXTERNAL_DELEGATION_UPDATE]");
    expect(nodeATurns[0]!.userPrompt).toContain("Track A");
    expect(nodeATurns[0]!.userPrompt).toContain("Track B");
    expect(nodeATurns[0]!.userPrompt).toContain("https://github.com/example/nous/pull/321");

    // Re-running reconciler is a strict no-op (zero duplicate wakeups)
    const noopSweep = await hubA.reconcileStaleExternalDelegations({ staleThresholdMs: 0 });
    expect(noopSweep.checked).toBe(0);
    expect(nodeATurns).toHaveLength(1);
  }, 20_000);
});
