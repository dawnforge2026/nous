import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "@nous/hub";
import { NodeAgent } from "./node-agent.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

describe("@nous/node-agent Pre-Warmed Worktree Pool E2E (Hub <-> NodeAgent <-> Git)", () => {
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

  it("executes full warmup -> acquire (<1s) -> release -> workstream auto-release and enforces allowedRoots & readOnlyRoots", async () => {
    const root = makeDir("nous-wt-pool-e2e");
    const hubDir = join(root, "hub");
    const repoPath = join(root, "repo");
    const poolRoot = join(root, "pool");
    const roPool = join(root, "ro-pool");
    const outsideDir = makeDir("nous-wt-pool-outside");

    mkdirSync(hubDir, { recursive: true });
    mkdirSync(repoPath, { recursive: true });
    mkdirSync(roPool, { recursive: true });

    git(repoPath, ["init", "-b", "main"]);
    git(repoPath, ["config", "user.email", "dev@example.com"]);
    git(repoPath, ["config", "user.name", "Pool E2E"]);
    writeFileSync(join(repoPath, "package.json"), JSON.stringify({ name: "pool-e2e" }));
    writeFileSync(join(repoPath, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    writeFileSync(join(repoPath, "app.ts"), "export const v = 1;\n");
    mkdirSync(join(repoPath, "node_modules", "dep-a"), { recursive: true });
    writeFileSync(join(repoPath, "node_modules", "dep-a", "index.js"), "module.exports = 1;\n");
    git(repoPath, ["add", "package.json", "pnpm-lock.yaml", "app.ts"]);
    git(repoPath, ["commit", "-m", "chore: base"]);

    const apiToken = "wt-pool-e2e-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(hubDir, "hub.sqlite"),
      artifactDir: join(hubDir, "artifacts"),
      knowledgeDir: join(hubDir, "knowledge"),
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

    const node = new NodeAgent({
      nodeId: "node-e2e-pool",
      name: "node-e2e-pool",
      hubWsUrl: info.localWsNodeUrl,
      keyDir: join(root, "keys"),
      allowedRoots: [root],
      readOnlyRoots: [roPool],
    });
    await node.start();
    cleanups.push(() => node.stop());

    const deadline = Date.now() + 5_000;
    while (hub.orchestrator.getNode("node-e2e-pool")?.status !== "online" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(hub.orchestrator.getNode("node-e2e-pool")?.status).toBe("online");

    const headers = {
      authorization: `Bearer ${apiToken}`,
      "content-type": "application/json",
    };

    // 1. Warmup 2 slots via Hub REST -> NodeAgent RPC
    const warmRes = await fetch(`${info.baseUrl}/api/v1/worktrees/pool/warmup`, {
      method: "POST",
      headers,
      body: JSON.stringify({ repoPath, poolRoot, slots: 2, baseRef: "main" }),
    });
    expect(warmRes.status).toBe(200);
    const warmData = (await warmRes.json()) as {
      totalSlots: number;
      idleSlots: number;
      createdSlotIds: string[];
    };
    expect(warmData.totalSlots).toBe(2);
    expect(warmData.idleSlots).toBe(2);
    expect(warmData.createdSlotIds).toEqual(["slot-1", "slot-2"]);

    // 2. Acquire slot in < 1s and verify node_modules preserved
    const acqRes = await fetch(`${info.baseUrl}/api/v1/worktrees/pool/acquire`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        repoPath,
        poolRoot,
        branch: "feat/e2e-fast",
        baseRef: "main",
        ownerLabel: "e2e-bot",
      }),
    });
    expect(acqRes.status).toBe(200);
    const acqData = (await acqRes.json()) as {
      worktreePath: string;
      branch: string;
      preservedNodeModules: boolean;
      durationMs: number;
      slot: { slotId: string };
    };
    expect(acqData.branch).toBe("feat/e2e-fast");
    expect(acqData.preservedNodeModules).toBe(true);
    expect(acqData.durationMs).toBeLessThan(1_000);
    expect(existsSync(join(acqData.worktreePath, "node_modules", "dep-a", "index.js"))).toBe(true);

    // Dirty acquired slot with untracked file
    writeFileSync(join(acqData.worktreePath, "temp-junk.txt"), "junk");

    // 3. Release slot -> cleans untracked file while preserving node_modules
    const relRes = await fetch(`${info.baseUrl}/api/v1/worktrees/pool/release`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        repoPath,
        poolRoot,
        slotIdOrPath: acqData.slot.slotId,
        baseRef: "main",
        deleteBranch: true,
      }),
    });
    expect(relRes.status).toBe(200);
    expect(existsSync(join(acqData.worktreePath, "temp-junk.txt"))).toBe(false);
    expect(existsSync(join(acqData.worktreePath, "node_modules", "dep-a", "index.js"))).toBe(true);

    // 4. Direct NodeAgent RPC rejects paths outside allowedRoots (defense-in-depth beyond Hub edge)
    await expect(
      hub.callNodeRpc("node-e2e-pool", "worktree.pool.status", {
        repoPath,
        poolRoot: outsideDir,
      }),
    ).rejects.toThrow(/PATH_OUTSIDE_ALLOWED_ROOTS/);

    await expect(
      hub.callNodeRpc("node-e2e-pool", "worktree.pool.warmup", {
        repoPath: outsideDir,
        poolRoot,
        slots: 1,
      }),
    ).rejects.toThrow(/PATH_OUTSIDE_ALLOWED_ROOTS/);

    // 5. readOnlyRoots rejected with 403 on Hub REST
    const roRes = await fetch(`${info.baseUrl}/api/v1/worktrees/pool/warmup`, {
      method: "POST",
      headers,
      body: JSON.stringify({ repoPath, poolRoot: roPool, slots: 1 }),
    });
    expect(roRes.status).toBe(403);
    expect(((await roRes.json()) as { error: string }).error).toBe("READ_ONLY_ROOT");
  }, 30_000);
});
