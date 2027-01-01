import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import type {
  SessionBroadcastResponse,
  SessionRaceDiffsResponse,
  SessionRaceRecord,
} from "@nous/protocol";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";

const tempDirs: string[] = [];
const hubs: HubServer[] = [];
const sockets: WebSocket[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (sockets.length > 0) {
    const ws = sockets.pop()!;
    try {
      ws.close();
    } catch {
      // ignore
    }
  }
  while (hubs.length > 0) {
    const hub = hubs.pop()!;
    await hub.stop().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function connectMockNode(params: {
  wsUrl: string;
  token: string;
  nodeId: string;
  allowedRoots: string[];
  onRpc: (method: string, rpcParams: Record<string, unknown>) => unknown | Promise<unknown>;
}): Promise<WebSocket> {
  const keyPair = generateEd25519KeyPair();
  const ws = new WebSocket(params.wsUrl);
  sockets.push(ws);

  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Mock node connect timeout")), 5000);
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as {
        id?: string;
        method?: string;
        params?: Record<string, unknown>;
        result?: { ok?: boolean };
      };
      if (msg.method === "node.challenge" && typeof msg.params?.nonce === "string") {
        const sig = signChallenge(msg.params.nonce, params.nodeId, keyPair.privateKeyPem);
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: `reg-${params.nodeId}`,
            priority: "control",
            method: "node.register",
            params: {
              nodeId: params.nodeId,
              name: params.nodeId,
              platform: "linux",
              arch: "x64",
              publicKey: keyPair.publicKeyPem,
              challengeSignature: sig,
              allowedRoots: params.allowedRoots,
              capabilities: {
                acpProviders: ["claude", "codex", "agy-acp"],
                herdrCore: false,
                agentBrowser: false,
                osSandbox: "none",
                cow: "reflink",
              },
              activeRuns: [],
            },
          }),
        );
        return;
      }
      if (msg.id === `reg-${params.nodeId}` && msg.result?.ok) {
        clearTimeout(timer);
        resolve();
        return;
      }
      if (msg.id !== undefined && typeof msg.method === "string") {
        const reqId = msg.id;
        const method = msg.method;
        const rpcParams = (msg.params ?? {}) as Record<string, unknown>;
        Promise.resolve()
          .then(() => params.onRpc(method, rpcParams))
          .then((result) => {
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: reqId, result }));
          })
          .catch((err) => {
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: reqId,
                error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
              }),
            );
          });
      }
    });
    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  await ready;
  return ws;
}

describe("Multi-Lane Race / Compare Arena — Hub E2E", () => {
  it("supports same-Bot heterogeneous racing, mandatory worktree isolation, rollback on failure, shared_readonly L0, followup, eliminate, diffs, winner cleanup & fork-race", async () => {
    const dir = makeTempDir("nous-race-hub-");
    const repoDir = join(dir, "repo");
    const token = "race-hub-token";

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "core.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: token,
      defaultCwd: dir,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 50,
    });
    hubs.push(hub);
    await hub.start();

    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    let failCloneOnCallNumber = -1;
    let cloneCallCount = 0;
    let createCallCount = 0;

    await connectMockNode({
      wsUrl: hub.wsNodeUrl,
      token,
      nodeId: "node_race",
      allowedRoots: [dir],
      onRpc: (method, rpcParams) => {
        rpcCalls.push({ method, params: rpcParams });
        if (method === "worktree.clone_cow") {
          cloneCallCount += 1;
          if (cloneCallCount === failCloneOnCallNumber) {
            throw new Error("Simulated CoW failure");
          }
          return {
            repoPath: String(rpcParams.repoPath ?? repoDir),
            sourceWorktreePath: String(rpcParams.sourceWorktreePath ?? repoDir),
            worktreePath: String(rpcParams.targetWorktreePath),
            branch: String(rpcParams.branch),
            baseRef: String(rpcParams.baseRef ?? "main"),
            headOid: "abcdef1234567",
            cowStrategy: "reflink",
            copiedIncludes: [],
            materializedMode: "clean_head",
            copiedCheckpoints: 0,
          };
        }
        if (method === "worktree.create") {
          createCallCount += 1;
          if (
            failCloneOnCallNumber > 0 &&
            (cloneCallCount === failCloneOnCallNumber ||
              (cloneCallCount === 0 && createCallCount === failCloneOnCallNumber))
          ) {
            throw new Error("Simulated worktree.create failure on lane 2");
          }
          return {
            repoPath: String(rpcParams.repoPath ?? repoDir),
            worktreePath: String(rpcParams.worktreePath),
            branch: String(rpcParams.branch),
            baseRef: String(rpcParams.baseRef ?? "main"),
          };
        }
        if (method === "worktree.remove") {
          return { removed: true };
        }
        if (method === "worktree.live_diff") {
          const wtPath = String(rpcParams.worktreePath ?? "");
          const isLane1 = wtPath.includes("lane-1");
          return {
            mode: "working_tree",
            baseRef: "main",
            truncated: false,
            diff: isLane1
              ? "diff --git a/src/cache.ts b/src/cache.ts\n--- a/src/cache.ts\n+++ b/src/cache.ts\n@@ -1 +1,2 @@\n+export const lru = true;\n"
              : "diff --git a/src/cache.ts b/src/cache.ts\n--- a/src/cache.ts\n+++ b/src/cache.ts\n@@ -1 +1,3 @@\n+export const lfu = true;\n+export const ttl = 60;\n",
          };
        }
        if (method === "session.run_turn") {
          return { accepted: true };
        }
        if (method === "node.cancel") {
          return { cancelled: true };
        }
        return { ok: true };
      },
    });

    // Create a SINGLE Bot + 1 Project
    const bot = hub.orchestrator.createBot({
      id: "bot_solo",
      name: "SoloEngineer",
      defaultNodeId: "node_race",
      defaultProvider: "claude",
      defaultModel: "claude-sonnet-4-6",
      defaultEffort: "medium",
      permissionPolicy: "L2",
      homeDir: dir,
    });
    const project = hub.orchestrator.createProject({
      name: "CacheRepo",
      nodeId: "node_race",
      repoPath: repoDir,
      defaultBranch: "main",
      defaultBotId: bot.id,
    });

    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };

    // 1. Transactional rollback check: simulate failure on lane 2 -> lane 1 worktree & session MUST be rolled back!
    failCloneOnCallNumber = 2;
    const failRes = await fetch(`${hub.baseUrl}/api/v1/races`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        targets: [
          { botId: bot.id, provider: "claude", model: "claude-opus-4-6", effort: "high" },
          { botId: bot.id, provider: "codex", model: "gpt-5.4", effort: "high" },
        ],
        prompt: "Build cache",
        projectId: project.id,
        isolationMode: "auto_isolated",
      }),
    });
    expect(failRes.status).toBe(500);
    // Verify lane 1 worktree was removed and no orphan sessions remain
    expect(rpcCalls.some((c) => c.method === "worktree.remove")).toBe(true);
    expect(hub.orchestrator.listSessions()).toHaveLength(0);

    // 2. Launch 3-lane same-Bot heterogeneous race with Blind Mode + Project auto_isolated
    failCloneOnCallNumber = -1;
    rpcCalls.length = 0;
    const createRes = await fetch(`${hub.baseUrl}/api/v1/races`, {
      method: "POST",
      headers: { ...headers, "idempotency-key": "race-idem-1" },
      body: JSON.stringify({
        targets: [
          { botId: bot.id, provider: "claude", model: "claude-opus-4-6", effort: "high" },
          { botId: bot.id, provider: "codex", model: "gpt-5.4", effort: "medium" },
          { botId: bot.id, provider: "agy-acp", model: "gemini-3.1-pro", effort: "high" },
        ],
        prompt: "Implement an in-memory LRU cache",
        title: "Cache Showdown",
        projectId: project.id,
        blindMode: true,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as SessionBroadcastResponse;
    expect(created.broadcastId).toMatch(/^bcast_/);
    expect(created.raceId).toMatch(/^race_/);
    expect(created.created).toHaveLength(3);
    expect(created.errors).toHaveLength(0);

    // Every lane got a distinct isolated worktree path & branch (never sharing repoDir!)
    // Session titles must be clean (no literal "[Race]" prefix and no model/provider leak in Blind Mode)
    const wtPaths = created.created.map((c) => c.worktreePath);
    expect(new Set(wtPaths).size).toBe(3);
    for (const c of created.created) {
      expect(c.worktreePath).toBeTruthy();
      expect(c.worktreePath).not.toBe(repoDir);
      expect(c.title).toBe("Cache Showdown");
      expect(c.title).not.toContain("[Race]");
      expect(c.title).not.toContain("claude-opus-4-6");
      expect(c.title).not.toContain("gpt-5.4");
      expect(c.branchName).not.toContain("claude-opus-4-6");
      expect(c.branchName).not.toContain("gpt-5.4");
    }

    // Idempotency replay returns exact same raceId & sessions without creating duplicates
    const replayRes = await fetch(`${hub.baseUrl}/api/v1/races`, {
      method: "POST",
      headers: { ...headers, "idempotency-key": "race-idem-1" },
      body: JSON.stringify({
        targets: [
          { botId: bot.id, provider: "claude", model: "claude-opus-4-6", effort: "high" },
          { botId: bot.id, provider: "codex", model: "gpt-5.4", effort: "medium" },
          { botId: bot.id, provider: "agy-acp", model: "gemini-3.1-pro", effort: "high" },
        ],
        prompt: "Implement an in-memory LRU cache",
        title: "Cache Showdown",
        projectId: project.id,
        blindMode: true,
      }),
    });
    expect(replayRes.status).toBe(201);
    const replayed = (await replayRes.json()) as SessionBroadcastResponse;
    expect(replayed.raceId).toBe(created.raceId);
    expect(hub.orchestrator.listSessions()).toHaveLength(3);

    // 3. Verify GET /api/v1/races/:id/diffs aggregates per-lane diffs
    const diffsRes = await fetch(`${hub.baseUrl}/api/v1/races/${created.raceId}/diffs`, { headers });
    expect(diffsRes.status).toBe(200);
    const diffs = (await diffsRes.json()) as SessionRaceDiffsResponse;
    expect(diffs.lanes).toHaveLength(3);
    expect(diffs.lanes[0]!.filesChanged).toBe(1);
    expect(diffs.lanes[0]!.additions).toBe(1);
    expect(diffs.lanes[1]!.additions).toBe(2);

    // 4. Eliminate lane 3 (running) -> marks eliminated & cancels active run
    const elimRes = await fetch(
      `${hub.baseUrl}/api/v1/races/${created.raceId}/lanes/lane_3/eliminate`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ reason: "too verbose" }),
      },
    );
    expect(elimRes.status).toBe(200);
    const elimBody = (await elimRes.json()) as { ok: true; race: SessionRaceRecord };
    expect(elimBody.race.lanes.find((l) => l.laneId === "lane_3")?.status).toBe("eliminated");

    // 5. Complete lane 1 & lane 2 turns, then send Broadcast Follow-up -> skips eliminated lane 3
    for (const item of created.created.slice(0, 2)) {
      hub.orchestrator.ingestTurnEvent({
        sessionId: item.sessionId,
        runId: item.runId,
        generation: 1,
        event: { type: "done", finalText: `Done from ${item.provider}` },
      });
    }
    const fuRes = await fetch(`${hub.baseUrl}/api/v1/races/${created.raceId}/followup`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "Add unit tests too" }),
    });
    expect(fuRes.status).toBe(200);
    const fuBody = (await fuRes.json()) as {
      dispatched: Array<{ laneId: string }>;
      skipped: Array<{ laneId: string; reason: string }>;
    };
    expect(fuBody.dispatched.map((d) => d.laneId).sort()).toEqual(["lane_1", "lane_2"]);
    expect(fuBody.skipped).toEqual([
      expect.objectContaining({ laneId: "lane_3", reason: "lane_eliminated" }),
    ]);

    // 6. Select Winner lane 2 -> auto-reveals Blind Mode, archives losers (lane 1 & 3), removes loser worktrees!
    const winRes = await fetch(`${hub.baseUrl}/api/v1/races/${created.raceId}/winner`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        laneId: "lane_2",
        archiveLosers: true,
        cleanupLoserWorktrees: true,
      }),
    });
    expect(winRes.status).toBe(200);
    const winBody = (await winRes.json()) as {
      ok: true;
      race: SessionRaceRecord;
      archivedSessionIds: string[];
      cleanedWorktreeIds: string[];
    };
    expect(winBody.race.status).toBe("decided");
    expect(winBody.race.winnerLaneId).toBe("lane_2");
    expect(winBody.race.blindRevealedAt).toBeGreaterThan(0);
    expect(winBody.archivedSessionIds).toHaveLength(2);
    expect(winBody.cleanedWorktreeIds).toHaveLength(2);
    expect(hub.orchestrator.getSession(created.created[1]!.sessionId)?.archived).toBe(false);
    expect(hub.orchestrator.getSession(created.created[0]!.sessionId)?.archived).toBe(true);

    // 7. Verify shared_readonly strictly forces L0 permission across all lanes
    const roRes = await fetch(`${hub.baseUrl}/api/v1/races`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        targets: [
          { botId: bot.id, provider: "claude", model: "claude-sonnet-4-6" },
          { botId: bot.id, provider: "codex", model: "gpt-5.4" },
        ],
        prompt: "Review architecture only",
        projectId: project.id,
        isolationMode: "shared_readonly",
        permissionLevel: "L2",
      }),
    });
    expect(roRes.status).toBe(201);
    const roBody = (await roRes.json()) as SessionBroadcastResponse;
    for (const item of roBody.created) {
      expect(item.worktreePath).toBe(repoDir);
      expect(hub.orchestrator.getSessionEffectivePermission(item.sessionId)).toBe("L0");
    }

    // 8. Fork-to-Race from Turn 1 of winner session preserves context into 2 isolated lanes without mutating source
    const winnerSessId = created.created[1]!.sessionId;
    const beforeSourceTurns = hub.orchestrator.getSession(winnerSessId)!.turnCount;
    const forkRaceRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${winnerSessId}/fork-race`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        atTurn: 1,
        targets: [
          { botId: bot.id, provider: "claude", model: "claude-opus-4-6", effort: "high" },
          { botId: bot.id, provider: "agy-acp", model: "gemini-3.1-pro", effort: "high" },
        ],
        prompt: "Try lock-free variant",
      }),
    });
    expect(forkRaceRes.status).toBe(201);
    const forkRaceBody = (await forkRaceRes.json()) as SessionBroadcastResponse;
    expect(forkRaceBody.race?.sourceSessionId).toBe(winnerSessId);
    expect(forkRaceBody.race?.sourceTurnIndex).toBe(1);
    expect(forkRaceBody.created).toHaveLength(2);
    expect(hub.orchestrator.getSession(winnerSessId)!.turnCount).toBe(beforeSourceTurns);
  });

  it("supports native MCP nous_race_* tools and cross-Hub federated race dispatch with callback wakeup", async () => {
    const dirA = makeTempDir("nous-race-feda-");
    const dirB = makeTempDir("nous-race-fedb-");
    const tokenA = "tok-hub-a";
    const tokenB = "tok-hub-b";

    const hubB = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dirB, "core.sqlite"),
      artifactDir: join(dirB, "artifacts"),
      knowledgeDir: join(dirB, "knowledge"),
      apiToken: tokenB,
      defaultCwd: dirB,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 50,
    });
    hubs.push(hubB);
    await hubB.start();

    await connectMockNode({
      wsUrl: hubB.wsNodeUrl,
      token: tokenB,
      nodeId: "node_b",
      allowedRoots: [dirB],
      onRpc: () => ({ accepted: true }),
    });
    const remoteBot = hubB.orchestrator.createBot({
      id: "bot_remote",
      name: "RemoteWorker",
      defaultNodeId: "node_b",
      defaultProvider: "claude",
      defaultModel: "claude-sonnet-4-6",
      defaultEffort: "medium",
      permissionPolicy: "L1",
      homeDir: dirB,
    });

    const hubA = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dirA, "core.sqlite"),
      artifactDir: join(dirA, "artifacts"),
      knowledgeDir: join(dirA, "knowledge"),
      apiToken: tokenA,
      defaultCwd: dirA,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 50,
      federationPeers: [
        {
          id: "peer-b",
          label: "Remote Hub B",
          hubUrl: hubB.baseUrl,
          allowedBots: ["RemoteWorker"],
          allowedCallerBots: ["Coordinator"],
          resolvedToken: tokenB,
        },
      ],
    });
    hubs.push(hubA);
    await hubA.start();

    await connectMockNode({
      wsUrl: hubA.wsNodeUrl,
      token: tokenA,
      nodeId: "node_a",
      allowedRoots: [dirA],
      onRpc: () => ({ accepted: true }),
    });
    const coordBot = hubA.orchestrator.createBot({
      id: "bot_coord",
      name: "Coordinator",
      defaultNodeId: "node_a",
      defaultProvider: "claude",
      defaultModel: "claude-sonnet-4-6",
      defaultEffort: "medium",
      permissionPolicy: "L1",
      homeDir: dirA,
    });
    const parentSess = hubA.orchestrator.createSession({
      botId: coordBot.id,
      title: "Coordinator Thread",
    });

    // 1. Call MCP nous_race_create on Hub A
    const mcpCreateEnvelope = await hubA.tools.invokeTool(
      parentSess.id,
      "nous_race_create",
      {
        targets: [
          { botId: coordBot.id, provider: "claude", model: "claude-opus-4-6", effort: "high" },
          { botId: coordBot.id, provider: "codex", model: "gpt-5.4", effort: "medium" },
        ],
        prompt: "Compare two parser approaches",
        title: "Parser Race",
        wakePolicy: "wait_all",
      },
    );
    expect(mcpCreateEnvelope.ok).toBe(true);
    const mcpCreate = mcpCreateEnvelope.result as {
      raceId: string;
      batchId?: string;
      created: Array<{ sessionId: string }>;
    };

    expect(mcpCreate.raceId).toMatch(/^race_/);
    expect(mcpCreate.batchId).toMatch(/^batch_/);
    expect(mcpCreate.created).toHaveLength(2);

    const mcpStatusEnvelope = await hubA.tools.invokeTool(
      parentSess.id,
      "nous_race_status",
      { raceId: mcpCreate.raceId },
    );
    expect(mcpStatusEnvelope.ok).toBe(true);
    const mcpStatus = mcpStatusEnvelope.result as { race: SessionRaceRecord };
    expect(mcpStatus.race.parentSessionId).toBe(parentSess.id);
    expect(mcpStatus.race.lanes).toHaveLength(2);

    // 2. Call MCP nous_federation_delegate with `race` spec -> spawns native race on Hub B!
    const fedEnvelope = await hubA.tools.invokeTool(
      parentSess.id,
      "nous_federation_delegate",
      {
        peerId: "peer-b",
        prompt: "Benchmark two sorting variants",
        title: "Federated Sort Race",
        race: {
          targets: [
            { botId: remoteBot.name, provider: "claude", model: "claude-opus-4-6" },
            { botId: remoteBot.name, provider: "codex", model: "gpt-5.4" },
          ],
          blindMode: true,
        },
      },
    );
    expect(fedEnvelope.ok, JSON.stringify(fedEnvelope)).toBe(true);
    const fedRes = fedEnvelope.result as { remoteRaceId?: string; externalDelegationId: string };

    expect(fedRes.remoteRaceId).toMatch(/^race_/);
    const remoteRace = hubB.orchestrator.getRace(fedRes.remoteRaceId!)!;
    expect(remoteRace).toBeTruthy();
    expect(remoteRace.lanes).toHaveLength(2);
    expect(remoteRace.blindMode).toBe(true);

    // Complete both remote lanes on Hub B -> completionCallback delivers terminal summary to Hub A!
    for (const lane of remoteRace.lanes) {
      const activeRun = hubB.orchestrator.getActiveRun(lane.sessionId);
      if (activeRun) {
        hubB.orchestrator.ingestTurnEvent({
          sessionId: lane.sessionId,
          runId: activeRun.runId,
          generation: activeRun.generation,
          event: { type: "done", finalText: `Remote lane ${lane.laneId} complete` },
        });
      }
    }

    // Wait briefly for async loopback HTTP callback delivery to Hub A
    let extStatus = "running";
    for (let i = 0; i < 30; i++) {
      const rec = hubA.orchestrator.getExternalDelegation(fedRes.externalDelegationId);
      if (rec && rec.status === "completed") {
        extStatus = rec.status;
        expect(rec.summary).toContain("Federated Sort Race");
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(extStatus).toBe("completed");
  });
});
