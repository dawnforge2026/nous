import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";

const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

describe("@nous/hub Git Ship Studio proxy routes (commit, discard, checkout, push, pr-status)", () => {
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
    const dir = makeDir("nous-ship-hub");
    const apiToken = "ship-studio-test-token";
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

  it("proxies commit, discard, checkout, push, and pr-status while enforcing allowedRoots, READ_ONLY_ROOT, ref safety, and strict force/noVerify rejection", async () => {
    const { info, headers } = await startHub();
    const allowedRoot = HOST_PLATFORM === "win32" ? "C:\\work\\repo" : "/work/repo";
    const outsideRoot = HOST_PLATFORM === "win32" ? "C:\\other\\repo" : "/other/repo";
    const roSubdir = HOST_PLATFORM === "win32" ? "C:\\work\\repo\\readonly" : "/work/repo/readonly";

    const node = await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-ship-1",
      allowedRoots: [allowedRoot],
      onRpc: (method, params) => {
        if (params.worktreePath === roSubdir && method !== "worktree.pr_status") {
          throw new Error(`READ_ONLY_ROOT: "${roSubdir}" resolves inside readOnlyRoots`);
        }
        if (method === "worktree.commit") {
          return {
            commitSha: "1111111222222233333334444444555555566666",
            shortSha: "1111111",
            branch: "feat/ship",
            summary: `[feat/ship 1111111] ${String(params.message)}`,
          };
        }
        if (method === "worktree.discard") {
          return {
            discardedPaths: Array.isArray(params.paths) ? params.paths : [],
            safetyCheckpointRef: "refs/agentos/checkpoints/discard-safety-1/turn/0",
            safetyCommitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          };
        }
        if (method === "worktree.checkout") {
          return {
            branch: String(params.branch),
            headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            created: Boolean(params.create),
          };
        }
        if (method === "worktree.push") {
          return {
            remote: String(params.remote ?? "origin"),
            branch: String(params.branch ?? "feat/ship"),
            summary: "Pushed feat/ship to origin",
          };
        }
        if (method === "worktree.pr_status") {
          if (params.worktreePath === `${allowedRoot}/legacy-err`) {
            throw new Error("Method not found: worktree.pr_status");
          }
          return {
            available: true,
            number: 88,
            url: "https://github.com/dawnforge2026/nous/pull/88",
            state: "OPEN",
            title: "feat: ship studio",
            isDraft: false,
            checks: { total: 2, passed: 2, failed: 0, pending: 0, conclusion: "passing" },
          };
        }
        throw new Error(`Unexpected RPC: ${method}`);
      },
    });

    // 1. Happy paths
    const commitRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-ship-1/worktrees/commit`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worktreePath: allowedRoot, message: "feat: initial ship", stageAll: true }),
    });
    expect(commitRes.status).toBe(200);
    expect(((await commitRes.json()) as { shortSha: string }).shortSha).toBe("1111111");

    const discardRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-ship-1/worktrees/discard`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worktreePath: allowedRoot, paths: ["src/a.ts"], includeUntracked: false }),
    });
    expect(discardRes.status).toBe(200);
    expect(((await discardRes.json()) as { safetyCheckpointRef: string }).safetyCheckpointRef).toContain(
      "refs/agentos/checkpoints/",
    );

    const checkoutRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-ship-1/worktrees/checkout`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worktreePath: allowedRoot, branch: "feat/new-branch", create: true }),
    });
    expect(checkoutRes.status).toBe(200);
    expect(((await checkoutRes.json()) as { created: boolean }).created).toBe(true);

    const pushRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-ship-1/worktrees/push`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worktreePath: allowedRoot, remote: "origin", branch: "feat/ship", setUpstream: true }),
    });
    expect(pushRes.status).toBe(200);
    expect(((await pushRes.json()) as { remote: string }).remote).toBe("origin");

    const prRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-ship-1/worktrees/pr-status?worktreePath=${encodeURIComponent(allowedRoot)}`,
      { headers },
    );
    expect(prRes.status).toBe(200);
    expect(((await prRes.json()) as { number: number }).number).toBe(88);

    // Graceful degradation on legacy/mock node RPC failure (200 { available: false }, never 500)
    const legacyPrRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-ship-1/worktrees/pr-status?worktreePath=${encodeURIComponent(`${allowedRoot}/legacy-err`)}`,
      { headers },
    );
    expect(legacyPrRes.status).toBe(200);
    expect(await legacyPrRes.json()).toEqual({ available: false, reason: "unavailable" });

    // 2. Security & hygiene rejections at Hub edge
    // Outside allowedRoots
    for (const ep of ["commit", "discard", "checkout", "push"]) {
      const payload =
        ep === "commit"
          ? { worktreePath: outsideRoot, message: "x" }
          : ep === "discard"
            ? { worktreePath: outsideRoot, paths: ["a.ts"] }
            : ep === "checkout"
              ? { worktreePath: outsideRoot, branch: "main" }
              : { worktreePath: outsideRoot };
      const r = await fetch(`${info.baseUrl}/api/v1/nodes/node-ship-1/worktrees/${ep}`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      });
      expect(r.status).toBe(400);
      expect(((await r.json()) as { error: string }).error).toBe("PATH_OUTSIDE_ALLOWED_ROOTS");
    }

    // Strict schema rejects force:true on push and noVerify:true on commit
    const forceBodyRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-ship-1/worktrees/push`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worktreePath: allowedRoot, force: true }),
    });
    expect(forceBodyRes.status).toBe(400);

    const forceRefspecRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-ship-1/worktrees/push`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worktreePath: allowedRoot, branch: "+main" }),
    });
    expect(forceRefspecRes.status).toBe(400);
    expect(((await forceRefspecRes.json()) as { error: string }).error).toBe("FORCE_PUSH_FORBIDDEN");

    const noVerifyRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-ship-1/worktrees/commit`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worktreePath: allowedRoot, message: "x", noVerify: true }),
    });
    expect(noVerifyRes.status).toBe(400);

    // Checkout rejects flag injection
    const badBranchRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-ship-1/worktrees/checkout`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worktreePath: allowedRoot, branch: "--detach" }),
    });
    expect(badBranchRes.status).toBe(400);
    expect(((await badBranchRes.json()) as { error: string }).error).toBe("INVALID_GIT_REF");

    // READ_ONLY_ROOT maps to 403 on all 4 mutating routes
    for (const [ep, payload] of [
      ["commit", { worktreePath: roSubdir, message: "blocked" }],
      ["discard", { worktreePath: roSubdir, paths: ["a.ts"] }],
      ["checkout", { worktreePath: roSubdir, branch: "main" }],
      ["push", { worktreePath: roSubdir }],
    ] as const) {
      const r = await fetch(`${info.baseUrl}/api/v1/nodes/node-ship-1/worktrees/${ep}`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      });
      expect(r.status).toBe(403);
      expect(((await r.json()) as { error: string }).error).toBe("READ_ONLY_ROOT");
    }

    expect(node.calls.length).toBeGreaterThanOrEqual(9);
  });
});
