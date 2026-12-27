import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { TaskTraceResponse } from "@nous/protocol";
import { HubServer } from "./hub-server.js";

describe("@nous/hub: Observatory Cross-Hub Federated Sub-Trace Enrichment", () => {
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
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return dir;
  }

  async function startHub(opts: {
    apiToken: string;
    profileName: string;
    federationPeers?: Array<{
      id: string;
      label: string;
      targetProfile?: string;
      hubUrl: string;
      resolvedToken?: string;
    }>;
    federationFetch?: typeof fetch;
  }): Promise<{ hub: HubServer; baseUrl: string; headers: Record<string, string> }> {
    const dir = makeTempDir(`nous-obs-subtrace-${opts.profileName}`);
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "core.db"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: opts.apiToken,
      profileName: opts.profileName,
      outboxPollMs: 0,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      cronTickMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
      federationPeers: opts.federationPeers,
      federationFetch: opts.federationFetch,
    });
    const started = await hub.start();
    cleanups.push(async () => {
      await hub.stop();
    });
    return {
      hub,
      baseUrl: started.baseUrl,
      headers: {
        authorization: `Bearer ${opts.apiToken}`,
        "content-type": "application/json",
      },
    };
  }

  it("enriches GET /api/v1/traces/:id, /api/v1/sessions/:id/trace, and /api/v1/workstreams/:id/trace with remote 2-hop sub-trace, deduplicating & caching peer fetches", async () => {
    const peerToken = "nous_peer_secret_token_abcdef123456";
    const callerToken = "nous_caller_token_abcdef123456";

    // Build a real peer Hub B with Bot 2 -> Bot 3 delegation and real token counts
    const hubB = await startHub({ apiToken: peerToken, profileName: "oss" });
    hubB.hub.orchestrator.upsertNode({
      id: "node-b",
      name: "Linux Peer Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-b",
      status: "online",
      capabilities: { acpProviders: ["codex-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
    });
    const bot2 = hubB.hub.orchestrator.createBot({
      name: "MaintainerBot",
      slug: "maintainer",
      defaultNodeId: "node-b",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5-codex",
      homeDir: tmpdir(),
    });
    const bot3 = hubB.hub.orchestrator.createBot({
      name: "VerifierBot",
      slug: "verifier",
      defaultNodeId: "node-b",
      defaultProvider: "agy-acp",
      defaultModel: "gemini-2.5-pro",
      homeDir: tmpdir(),
    });

    const remoteRootSess = hubB.hub.orchestrator.createSession({
      botId: bot2.id,
      nodeId: "node-b",
      title: "Implement feature on Hub B",
      source: "federation",
    });
    hubB.hub.coreDb.db
      .prepare(
        `UPDATE sessions SET total_input_tokens = ?, total_cached_tokens = ?, total_output_tokens = ?, step_count = ? WHERE id = ?`,
      )
      .run(1_200_000, 1_000_000, 18_000, 14, remoteRootSess.id);

    const remoteChildSess = hubB.hub.orchestrator.createSession({
      botId: bot3.id,
      nodeId: "node-b",
      parentSessionId: remoteRootSess.id,
      title: "Run black-box QA on Hub B",
      source: "delegation",
    });
    hubB.hub.coreDb.db
      .prepare(
        `UPDATE sessions SET total_input_tokens = ?, total_cached_tokens = ?, total_output_tokens = ?, step_count = ? WHERE id = ?`,
      )
      .run(600_000, 540_000, 9_000, 8, remoteChildSess.id);

    // Count outbound fetches from Hub A -> Hub B to verify deduplication & TTL cache
    let peerFetchCount = 0;
    const countingFetch: typeof fetch = async (input, init) => {
      peerFetchCount += 1;
      return fetch(input, init);
    };

    const hubA = await startHub({
      apiToken: callerToken,
      profileName: "work",
      federationPeers: [
        {
          id: "oss-peer",
          label: "OSS Hub",
          targetProfile: "oss",
          hubUrl: hubB.baseUrl,
          resolvedToken: peerToken,
        },
      ],
      federationFetch: countingFetch,
    });

    hubA.hub.orchestrator.upsertNode({
      id: "node-a",
      name: "Work MacBook",
      platform: "darwin",
      arch: "arm64",
      publicKey: "pk-a",
      status: "online",
      capabilities: { acpProviders: ["claude-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
    });
    const bot1 = hubA.hub.orchestrator.createBot({
      name: "Coordinator",
      slug: "coord",
      defaultNodeId: "node-a",
      defaultProvider: "claude-acp",
      defaultModel: "claude-sonnet-4",
      homeDir: tmpdir(),
    });
    const ws = hubA.hub.orchestrator.createWorkstream({
      title: "Cross-Hub Trace Workstream",
      coordinatorBotId: bot1.id,
    });
    const localRoot = hubA.hub.orchestrator.createSession({
      botId: bot1.id,
      nodeId: "node-a",
      workstreamId: ws.id,
      title: "Coordinate cross-Hub feature",
      source: "web",
    });

    // Register TWO external delegations pointing to the SAME remoteSessionId to test deduplication
    hubA.hub.orchestrator.createExternalDelegation({
      parentSessionId: localRoot.id,
      workstreamId: ws.id,
      wakePolicy: "immediate",
      targetHubLabel: "OSS Hub",
      targetProfile: "oss",
      targetBotName: "MaintainerBot",
      remoteSessionId: remoteRootSess.id,
      remoteHubUrl: hubB.baseUrl,
      title: "Round 1 implementation",
      status: "completed",
      stepCount: 14,
      wakeParentOnComplete: false,
    });
    hubA.hub.orchestrator.createExternalDelegation({
      parentSessionId: localRoot.id,
      workstreamId: ws.id,
      wakePolicy: "immediate",
      targetHubLabel: "OSS Hub",
      targetProfile: "oss",
      targetBotName: "MaintainerBot",
      remoteSessionId: remoteRootSess.id,
      remoteHubUrl: hubB.baseUrl,
      title: "Round 2 follow-up",
      status: "completed",
      stepCount: 4,
      wakeParentOnComplete: false,
    });

    // 1. GET /api/v1/traces/:rootSessionId
    const traceRes = await fetch(`${hubA.baseUrl}/api/v1/traces/${localRoot.id}`, {
      headers: hubA.headers,
    });
    expect(traceRes.status).toBe(200);
    const trace = (await traceRes.json()) as TaskTraceResponse;
    expect(trace.summary.externalDelegationCount).toBe(2);
    expect(trace.externalDelegations).toHaveLength(2);
    expect(peerFetchCount).toBe(1); // Deduplicated across both delegations!

    const rt = trace.externalDelegations[0]!.remoteTrace;
    expect(rt).toBeDefined();
    expect(trace.externalDelegations[0]!.remoteTraceUnavailable).toBe(false);
    expect(rt!.bots).toHaveLength(2);
    const entry = rt!.bots.find((b) => b.isEntryBot);
    const qaHop = rt!.bots.find((b) => b.name === "VerifierBot");
    expect(entry?.name).toBe("MaintainerBot");
    expect(entry?.tokens.grossInput).toBe(1_200_000);
    expect(qaHop?.tokens.grossInput).toBe(600_000);
    expect(rt!.edges).toEqual([
      expect.objectContaining({
        fromBotId: bot2.id,
        toBotId: bot3.id,
        kind: "delegation",
        roundCount: 1,
      }),
    ]);
    expect(rt!.tokens?.grossInput).toBe(1_800_000);

    // 2. GET /api/v1/sessions/:id/trace hits TTL cache (still 1 peer fetch total!)
    const sessTraceRes = await fetch(`${hubA.baseUrl}/api/v1/sessions/${localRoot.id}/trace`, {
      headers: hubA.headers,
    });
    expect(sessTraceRes.status).toBe(200);
    const sessTrace = (await sessTraceRes.json()) as TaskTraceResponse;
    expect(sessTrace.externalDelegations[0]!.remoteTrace?.bots).toHaveLength(2);
    expect(peerFetchCount).toBe(1);

    // 3. GET /api/v1/workstreams/:id/trace ALSO enriches remoteTrace via TTL cache!
    const wsTraceRes = await fetch(`${hubA.baseUrl}/api/v1/workstreams/${ws.id}/trace`, {
      headers: hubA.headers,
    });
    expect(wsTraceRes.status).toBe(200);
    const wsTrace = (await wsTraceRes.json()) as TaskTraceResponse;
    expect(wsTrace.externalDelegations).toHaveLength(2);
    expect(wsTrace.externalDelegations[0]!.remoteTrace?.bots).toHaveLength(2);
    expect(peerFetchCount).toBe(1);
  });

  it("gracefully sets remoteTraceUnavailable: true without failing or blocking when peer Hub times out or is unconfigured", async () => {
    const callerToken = "nous_caller_timeout_token_123456";
    // Simulate a hanging peer that never responds until aborted
    const hangingFetch: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });

    const hubA = await startHub({
      apiToken: callerToken,
      profileName: "work",
      federationPeers: [
        {
          id: "slow-peer",
          label: "Slow Hub",
          hubUrl: "http://127.0.0.1:19999",
          resolvedToken: "nous_slow_peer_token_123456",
        },
      ],
      federationFetch: hangingFetch,
    });

    hubA.hub.orchestrator.upsertNode({
      id: "node-a",
      name: "Work Host",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-a",
      status: "online",
      capabilities: { acpProviders: ["claude-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
    });
    const bot1 = hubA.hub.orchestrator.createBot({
      name: "Coord",
      slug: "coord",
      defaultNodeId: "node-a",
      defaultProvider: "claude-acp",
      defaultModel: "claude-sonnet-4",
      homeDir: tmpdir(),
    });
    const localRoot = hubA.hub.orchestrator.createSession({
      botId: bot1.id,
      nodeId: "node-a",
      title: "Timeout resilience check",
      source: "web",
    });

    // One delegation to hanging peer, one delegation to an unconfigured peer
    hubA.hub.orchestrator.createExternalDelegation({
      parentSessionId: localRoot.id,
      wakePolicy: "immediate",
      targetHubLabel: "Slow Hub",
      targetBotName: "SlowBot",
      remoteSessionId: "sess_slow_1",
      remoteHubUrl: "http://127.0.0.1:19999",
      title: "Slow remote task",
      status: "running",
      stepCount: 2,
      wakeParentOnComplete: false,
    });
    hubA.hub.orchestrator.createExternalDelegation({
      parentSessionId: localRoot.id,
      wakePolicy: "immediate",
      targetHubLabel: "Unknown Hub",
      targetBotName: "GhostBot",
      remoteSessionId: "sess_ghost_1",
      remoteHubUrl: "https://unconfigured.example.com",
      title: "Unconfigured remote task",
      status: "completed",
      stepCount: 6,
      wakeParentOnComplete: false,
    });

    const t0 = Date.now();
    const res = await fetch(`${hubA.baseUrl}/api/v1/traces/${localRoot.id}`, {
      headers: hubA.headers,
    });
    const elapsedMs = Date.now() - t0;

    expect(res.status).toBe(200);
    // Bounded strictly near 1500ms timeout (never hangs forever!)
    expect(elapsedMs).toBeLessThan(3_500);
    const body = (await res.json()) as TaskTraceResponse;
    expect(body.bots).toHaveLength(1);
    expect(body.externalDelegations).toHaveLength(2);
    for (const ext of body.externalDelegations) {
      expect(ext.remoteTrace).toBeUndefined();
      expect(ext.remoteTraceUnavailable).toBe(true);
    }
  });
});
