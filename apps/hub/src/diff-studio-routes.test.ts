import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";

const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

describe("@nous/hub Diff Studio proxy routes (commit-log, commit-diff, stage)", () => {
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
    const dir = makeDir("nous-diff-studio-hub");
    const apiToken = "diff-studio-test-token";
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

  it("proxies commit-log, commit-diff, and stage RPCs and enforces allowedRoots, READ_ONLY_ROOT, and validation", async () => {
    const { info, headers } = await startHub();
    const allowedRoot = HOST_PLATFORM === "win32" ? "C:\\work\\repo" : "/work/repo";
    const outsideRoot = HOST_PLATFORM === "win32" ? "C:\\other\\repo" : "/other/repo";
    const roSubdir = HOST_PLATFORM === "win32" ? "C:\\work\\repo\\readonly" : "/work/repo/readonly";

    const node = await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-diff-1",
      allowedRoots: [allowedRoot],
      onRpc: (method, params) => {
        if (method === "worktree.commit_log") {
          return {
            commits: [
              {
                sha: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
                shortSha: "a1b2c3d",
                subject: "feat: commit log test",
                authorName: "Tester",
                authoredAtMs: 1_700_000_000_000,
                filesChanged: 2,
                insertions: 12,
                deletions: 3,
              },
            ],
            baseRef: String(params.baseRef ?? "main"),
            totalAhead: 1,
          };
        }
        if (method === "worktree.commit_diff") {
          return {
            commitSha: String(params.commitSha),
            subject: "feat: commit log test",
            authorName: "Tester",
            authoredAtMs: 1_700_000_000_000,
            diff: "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-old\n+new\n",
            truncated: false,
            byteSize: 70,
          };
        }
        if (method === "worktree.stage") {
          if (params.worktreePath === roSubdir) {
            throw new Error(`READ_ONLY_ROOT: "${roSubdir}" resolves inside readOnlyRoots`);
          }
          const paths = Array.isArray(params.paths) ? (params.paths as string[]) : [];
          if (paths.includes(".env")) {
            throw new Error(`SENSITIVE_FILE_BLOCKED: Refusing to stage ".env"`);
          }
          return {
            worktreePath: String(params.worktreePath),
            branch: "feat/demo",
            ahead: 1,
            behind: 0,
            stagedCount: params.action === "stage" ? paths.length : 0,
            unstagedCount: params.action === "stage" ? 0 : paths.length,
            untrackedCount: 0,
            clean: false,
            files: paths.map((p) => ({
              path: p,
              stagedStatus: params.action === "stage" ? "M" : " ",
              unstagedStatus: params.action === "stage" ? " " : "M",
              untracked: false,
            })),
          };
        }
        throw new Error(`Unexpected RPC: ${method}`);
      },
    });

    // 1. commit-log success
    const logRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-diff-1/worktrees/commit-log`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worktreePath: allowedRoot, baseRef: "main", limit: 10 }),
    });
    expect(logRes.status).toBe(200);
    const logJson = (await logRes.json()) as { totalAhead: number; commits: Array<{ shortSha: string }> };
    expect(logJson.totalAhead).toBe(1);
    expect(logJson.commits[0]?.shortSha).toBe("a1b2c3d");

    // 2. commit-diff success
    const diffRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-diff-1/worktrees/commit-diff`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        worktreePath: allowedRoot,
        commitSha: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
      }),
    });
    expect(diffRes.status).toBe(200);
    const diffJson = (await diffRes.json()) as { diff: string; truncated: boolean };
    expect(diffJson.diff).toContain("diff --git a/x.ts b/x.ts");
    expect(diffJson.truncated).toBe(false);

    // 3. Invalid commitSha rejected at Hub validation layer (400)
    const badShaRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-diff-1/worktrees/commit-diff`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worktreePath: allowedRoot, commitSha: "--stat" }),
    });
    expect(badShaRes.status).toBe(400);

    // 4. Outside allowedRoots rejected (400)
    const outsideRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-diff-1/worktrees/commit-log`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worktreePath: outsideRoot }),
    });
    expect(outsideRes.status).toBe(400);
    expect(((await outsideRes.json()) as { error: string }).error).toBe("PATH_OUTSIDE_ALLOWED_ROOTS");

    // 5. stage success
    const stageRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-diff-1/worktrees/stage`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worktreePath: allowedRoot, paths: ["src/a.ts"], action: "stage" }),
    });
    expect(stageRes.status).toBe(200);
    expect(((await stageRes.json()) as { stagedCount: number }).stagedCount).toBe(1);

    // 6. READ_ONLY_ROOT maps to 403 READ_ONLY_ROOT
    const roRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-diff-1/worktrees/stage`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worktreePath: roSubdir, paths: ["src/a.ts"], action: "stage" }),
    });
    expect(roRes.status).toBe(403);
    expect(((await roRes.json()) as { error: string }).error).toBe("READ_ONLY_ROOT");

    // 7. SENSITIVE_FILE_BLOCKED maps to 403
    const secRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-diff-1/worktrees/stage`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worktreePath: allowedRoot, paths: [".env"], action: "stage" }),
    });
    expect(secRes.status).toBe(403);
    expect(((await secRes.json()) as { error: string }).error).toBe("SENSITIVE_FILE_BLOCKED");

    expect(node.calls.map((c) => c.method)).toEqual([
      "worktree.commit_log",
      "worktree.commit_diff",
      "worktree.stage",
      "worktree.stage",
      "worktree.stage",
    ]);
  });
});
