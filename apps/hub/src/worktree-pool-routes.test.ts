import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";

const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

describe("@nous/hub Pre-Warmed Git Worktree Pool REST routes & Workstream cleanup hook", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // continue cleaning up
      }
    }
  });

  function makeDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    return dir;
  }

  async function startHub() {
    const dir = makeDir("nous-wt-pool-hub");
    const apiToken = "worktree-pool-test-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 40,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());
    return {
      hub,
      info,
      headers: {
        authorization: `Bearer ${apiToken}`,
        "content-type": "application/json",
      },
    };
  }

  async function connectMockNode(opts: {
    wsUrl: string;
    nodeId: string;
    allowedRoots: string[];
    onRpc: (method: string, params: Record<string, unknown>) => unknown | Promise<unknown>;
  }) {
    const keyPair = generateEd25519KeyPair();
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const ws = new WebSocket(opts.wsUrl);
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("handshake timeout")), 5000);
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
                  acpProviders: ["codex-acp"],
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
        if (msg.method && msg.id) {
          const params = msg.params ?? {};
          calls.push({ method: msg.method, params });
          try {
            const result = await opts.onRpc(msg.method, params);
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
          } catch (err) {
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
              }),
            );
          }
        }
      });
      ws.on("error", reject);
    });

    return { calls };
  }

  it("proxies warmup, acquire, release, and status while enforcing allowedRoots, ref safety, pool bounds, and error mapping", async () => {
    const { info, headers } = await startHub();
    const allowedBase = HOST_PLATFORM === "win32" ? "C:\\work" : "/work";
    const repoPath = HOST_PLATFORM === "win32" ? "C:\\work\\repo" : "/work/repo";
    const poolRoot = HOST_PLATFORM === "win32" ? "C:\\work\\pool" : "/work/pool";
    const roPool = HOST_PLATFORM === "win32" ? "C:\\work\\readonly-pool" : "/work/readonly-pool";
    const outsidePath = HOST_PLATFORM === "win32" ? "C:\\outside\\repo" : "/outside/repo";

    const node = await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-pool-1",
      allowedRoots: [allowedBase],
      onRpc: (method, params) => {
        if (params.poolRoot === roPool) {
          throw new Error(`READ_ONLY_ROOT: "${roPool}" resolves inside readOnlyRoots`);
        }
        if (method === "worktree.pool.warmup") {
          return {
            repoPath: params.repoPath,
            poolRoot: params.poolRoot,
            maxSlots: Number(params.slots ?? 2),
            totalSlots: Number(params.slots ?? 2),
            idleSlots: Number(params.slots ?? 2),
            busySlots: 0,
            brokenSlots: 0,
            cowStrategy: "none",
            slots: [
              {
                slotId: "slot-1",
                worktreePath: `${String(params.poolRoot)}/slot-1`,
                state: "idle",
                branch: null,
                headOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                baseRef: "main",
                ownerLabel: null,
                workstreamId: null,
                lockfileHash: "deadbeef",
                hasNodeModules: true,
                createdAt: Date.now(),
                updatedAt: Date.now(),
              },
            ],
            createdSlotIds: ["slot-1", "slot-2"],
            repairedSlotIds: [],
            preservedBusySlotIds: [],
            durationMs: 42,
            updatedAt: Date.now(),
          };
        }
        if (method === "worktree.pool.acquire") {
          if (params.branch === "feat/exhausted") {
            throw new Error("WORKTREE_POOL_EXHAUSTED: No idle worktree pool slots available");
          }
          return {
            slot: {
              slotId: "slot-1",
              worktreePath: `${String(params.poolRoot)}/slot-1`,
              state: "busy",
              branch: String(params.branch),
              headOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
              baseRef: String(params.baseRef ?? "main"),
              ownerLabel: (params.ownerLabel as string | undefined) ?? null,
              workstreamId: (params.workstreamId as string | undefined) ?? null,
              lockfileHash: "deadbeef",
              hasNodeModules: true,
              createdAt: Date.now(),
              updatedAt: Date.now(),
            },
            worktreePath: `${String(params.poolRoot)}/slot-1`,
            branch: String(params.branch),
            headOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            baseRef: String(params.baseRef ?? "main"),
            expanded: false,
            preservedNodeModules: true,
            lockfileMatched: true,
            durationMs: 18,
          };
        }
        if (method === "worktree.pool.release") {
          return {
            slot: {
              slotId: "slot-1",
              worktreePath: `${String(params.poolRoot)}/slot-1`,
              state: "idle",
              branch: null,
              headOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              baseRef: String(params.baseRef ?? "main"),
              ownerLabel: null,
              workstreamId: null,
              lockfileHash: "deadbeef",
              hasNodeModules: true,
              createdAt: Date.now(),
              updatedAt: Date.now(),
            },
            released: true,
            deletedBranch: params.deleteBranch ? "feat/task-1" : null,
            preservedNodeModules: true,
            durationMs: 14,
          };
        }
        if (method === "worktree.pool.status") {
          return {
            repoPath: params.repoPath,
            poolRoot: params.poolRoot,
            maxSlots: 2,
            totalSlots: 2,
            idleSlots: 2,
            busySlots: 0,
            brokenSlots: 0,
            slots: [],
            updatedAt: Date.now(),
          };
        }
        throw new Error(`Unexpected RPC: ${method}`);
      },
    });

    // 1. Happy path warmup (auto-resolves single online node when nodeId omitted)
    const warmRes = await fetch(`${info.baseUrl}/api/v1/worktrees/pool/warmup`, {
      method: "POST",
      headers,
      body: JSON.stringify({ repoPath, poolRoot, slots: 2, baseRef: "main" }),
    });
    expect(warmRes.status).toBe(200);
    expect(await warmRes.json()).toMatchObject({
      nodeId: "node-pool-1",
      totalSlots: 2,
      idleSlots: 2,
      createdSlotIds: ["slot-1", "slot-2"],
    });

    // 2. Happy path acquire
    const acqRes = await fetch(`${info.baseUrl}/api/v1/worktrees/pool/acquire`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        nodeId: "node-pool-1",
        repoPath,
        poolRoot,
        branch: "feat/task-1",
        baseRef: "main",
        ownerLabel: "bot-1",
      }),
    });
    expect(acqRes.status).toBe(200);
    expect(await acqRes.json()).toMatchObject({
      nodeId: "node-pool-1",
      branch: "feat/task-1",
      preservedNodeModules: true,
    });

    // 3. Happy path status
    const statusQs = new URLSearchParams({ repoPath, poolRoot }).toString();
    const statusRes = await fetch(`${info.baseUrl}/api/v1/worktrees/pool/status?${statusQs}`, {
      headers,
    });
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({ nodeId: "node-pool-1", totalSlots: 2 });

    // 4. Happy path release
    const relRes = await fetch(`${info.baseUrl}/api/v1/worktrees/pool/release`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        nodeId: "node-pool-1",
        repoPath,
        poolRoot,
        slotIdOrPath: "slot-1",
        deleteBranch: true,
      }),
    });
    expect(relRes.status).toBe(200);
    expect(await relRes.json()).toMatchObject({
      released: true,
      deletedBranch: "feat/task-1",
      preservedNodeModules: true,
    });

    // 5. Security rejections: path outside allowedRoots on repoPath AND poolRoot
    const outsideRepoRes = await fetch(`${info.baseUrl}/api/v1/worktrees/pool/warmup`, {
      method: "POST",
      headers,
      body: JSON.stringify({ repoPath: outsidePath, poolRoot, slots: 2 }),
    });
    expect(outsideRepoRes.status).toBe(400);
    expect(((await outsideRepoRes.json()) as { error: string }).error).toBe(
      "PATH_OUTSIDE_ALLOWED_ROOTS",
    );

    const outsidePoolRes = await fetch(`${info.baseUrl}/api/v1/worktrees/pool/acquire`, {
      method: "POST",
      headers,
      body: JSON.stringify({ repoPath, poolRoot: outsidePath, branch: "feat/x" }),
    });
    expect(outsidePoolRes.status).toBe(400);
    expect(((await outsidePoolRes.json()) as { error: string }).error).toBe(
      "PATH_OUTSIDE_ALLOWED_ROOTS",
    );

    const outsideStatusRes = await fetch(
      `${info.baseUrl}/api/v1/worktrees/pool/status?${new URLSearchParams({ repoPath, poolRoot: outsidePath }).toString()}`,
      { headers },
    );
    expect(outsideStatusRes.status).toBe(400);
    expect(((await outsideStatusRes.json()) as { error: string }).error).toBe(
      "PATH_OUTSIDE_ALLOWED_ROOTS",
    );

    // 6. Pool bounds & unsafe git ref rejections
    const overMaxRes = await fetch(`${info.baseUrl}/api/v1/worktrees/pool/warmup`, {
      method: "POST",
      headers,
      body: JSON.stringify({ repoPath, poolRoot, slots: 9 }),
    });
    expect(overMaxRes.status).toBe(400);

    const badRefRes = await fetch(`${info.baseUrl}/api/v1/worktrees/pool/acquire`, {
      method: "POST",
      headers,
      body: JSON.stringify({ repoPath, poolRoot, branch: "--force-flag" }),
    });
    expect(badRefRes.status).toBe(400);

    // 7. READ_ONLY_ROOT -> 403, WORKTREE_POOL_EXHAUSTED -> 409
    const roRes = await fetch(`${info.baseUrl}/api/v1/worktrees/pool/warmup`, {
      method: "POST",
      headers,
      body: JSON.stringify({ repoPath, poolRoot: roPool, slots: 1 }),
    });
    expect(roRes.status).toBe(403);
    expect(((await roRes.json()) as { error: string }).error).toBe("READ_ONLY_ROOT");

    const exhaustedRes = await fetch(`${info.baseUrl}/api/v1/worktrees/pool/acquire`, {
      method: "POST",
      headers,
      body: JSON.stringify({ repoPath, poolRoot, branch: "feat/exhausted" }),
    });
    expect(exhaustedRes.status).toBe(409);
    expect(((await exhaustedRes.json()) as { error: string }).error).toBe(
      "WORKTREE_POOL_EXHAUSTED",
    );

    expect(node.calls.length).toBeGreaterThanOrEqual(4);
  });

  it("automatically releases acquired worktree pool slots when the bound Workstream is archived", async () => {
    const { info, headers } = await startHub();
    const allowedBase = HOST_PLATFORM === "win32" ? "C:\\work" : "/work";
    const repoPath = HOST_PLATFORM === "win32" ? "C:\\work\\repo" : "/work/repo";
    const poolRoot = HOST_PLATFORM === "win32" ? "C:\\work\\pool" : "/work/pool";

    let resolveAutoRelease!: (params: Record<string, unknown>) => void;
    const autoReleased = new Promise<Record<string, unknown>>((resolve) => {
      resolveAutoRelease = resolve;
    });

    await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-pool-ws",
      allowedRoots: [allowedBase],
      onRpc: (method, params) => {
        if (method === "worktree.pool.acquire") {
          return {
            slot: {
              slotId: "slot-2",
              worktreePath: `${String(params.poolRoot)}/slot-2`,
              state: "busy",
              branch: String(params.branch),
              headOid: "cccccccccccccccccccccccccccccccccccccccc",
              baseRef: "main",
              ownerLabel: "ws-worker",
              workstreamId: String(params.workstreamId ?? ""),
              lockfileHash: "deadbeef",
              hasNodeModules: true,
              createdAt: Date.now(),
              updatedAt: Date.now(),
            },
            worktreePath: `${String(params.poolRoot)}/slot-2`,
            branch: String(params.branch),
            headOid: "cccccccccccccccccccccccccccccccccccccccc",
            baseRef: "main",
            expanded: false,
            preservedNodeModules: true,
            lockfileMatched: true,
            durationMs: 12,
          };
        }
        if (method === "worktree.pool.release") {
          resolveAutoRelease(params);
          return {
            slot: {
              slotId: "slot-2",
              worktreePath: `${String(params.poolRoot)}/slot-2`,
              state: "idle",
              branch: null,
              headOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              baseRef: "main",
              ownerLabel: null,
              workstreamId: null,
              lockfileHash: "deadbeef",
              hasNodeModules: true,
              createdAt: Date.now(),
              updatedAt: Date.now(),
            },
            released: true,
            deletedBranch: null,
            preservedNodeModules: true,
            durationMs: 10,
          };
        }
        throw new Error(`Unexpected RPC: ${method}`);
      },
    });

    // 1. Create a workstream
    const createWsRes = await fetch(`${info.baseUrl}/api/v1/workstreams`, {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "Pool Auto Cleanup Test" }),
    });
    expect(createWsRes.status).toBe(201);
    const createdWs = (await createWsRes.json()) as { workstream: { id: string } };
    const workstreamId = createdWs.workstream.id;

    // 2. Acquire pooled worktree bound to that workstream
    const acqRes = await fetch(`${info.baseUrl}/api/v1/worktrees/pool/acquire`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        nodeId: "node-pool-ws",
        repoPath,
        poolRoot,
        branch: "feat/ws-bound",
        baseRef: "main",
        workstreamId,
      }),
    });
    expect(acqRes.status).toBe(200);

    // 3. Archive the workstream -> automatic cleanup hook should release slot-2
    const archRes = await fetch(`${info.baseUrl}/api/v1/workstreams/${workstreamId}/archive`, {
      method: "POST",
      headers,
      body: JSON.stringify({ closureSummary: "Done" }),
    });
    expect(archRes.status).toBe(200);

    const releaseParams = await autoReleased;
    expect(releaseParams).toMatchObject({
      repoPath,
      poolRoot,
      slotIdOrPath: "slot-2",
      baseRef: "main",
      deleteBranch: false,
    });
  });
});
