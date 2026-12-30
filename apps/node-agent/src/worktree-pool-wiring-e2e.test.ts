import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HubServer } from "@nous/hub";
import { NodeAgent } from "./node-agent.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

describe("WorkstreamService worktree.pool hot-path wiring & automatic archive release E2E", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // continue cleanup
      }
    }
  });

  function makeDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    return dir;
  }

  async function setupCluster() {
    const root = makeDir("nous-ws-pool-wire");
    const hubDir = join(root, "hub");
    const repoPath = join(root, "repo");
    const poolRoot = join(root, "pool");
    const outsideDir = makeDir("nous-ws-pool-outside");

    mkdirSync(hubDir, { recursive: true });
    mkdirSync(repoPath, { recursive: true });

    git(repoPath, ["init", "-b", "main"]);
    git(repoPath, ["config", "user.email", "dev@example.com"]);
    git(repoPath, ["config", "user.name", "Pool Wiring E2E"]);
    writeFileSync(join(repoPath, ".gitignore"), "node_modules/\n");
    writeFileSync(join(repoPath, "package.json"), JSON.stringify({ name: "ws-pool-wire" }));
    writeFileSync(join(repoPath, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    writeFileSync(join(repoPath, "index.ts"), "export const ok = true;\n");
    mkdirSync(join(repoPath, "node_modules", "sample-pkg"), { recursive: true });
    writeFileSync(
      join(repoPath, "node_modules", "sample-pkg", "index.js"),
      "module.exports = 'preserved';\n",
    );
    git(repoPath, ["add", ".gitignore", "package.json", "pnpm-lock.yaml", "index.ts"]);
    git(repoPath, ["commit", "-m", "chore: initial commit"]);

    const apiToken = "ws-pool-wire-token";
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
      nodeId: "node-ws-pool",
      name: "node-ws-pool",
      hubWsUrl: info.localWsNodeUrl,
      keyDir: join(root, "keys"),
      allowedRoots: [root],
      probeProvidersOnStartup: false,
    });
    await node.start();
    cleanups.push(() => node.stop());

    const deadline = Date.now() + 5_000;
    while (hub.orchestrator.getNode("node-ws-pool")?.status !== "online" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(hub.orchestrator.getNode("node-ws-pool")?.status).toBe("online");

    const bot = hub.orchestrator.createBot({
      name: "pool-worker-bot",
      defaultNodeId: "node-ws-pool",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: repoPath,
    });

    const headers = {
      authorization: `Bearer ${apiToken}`,
      "content-type": "application/json",
    };

    return { root, repoPath, poolRoot, outsideDir, hub, info, node, bot, headers };
  }

  it("validates worktreePoolRoot against allowedRoots, acquires from pool in <1s, and releases pooled slots on workstream archive while preserving node_modules", async () => {
    const { repoPath, poolRoot, outsideDir, hub, info, bot, headers } = await setupCluster();

    // 1. Project creation rejects worktreePoolRoot outside allowedRoots & relative paths
    const badOutsideRes = await fetch(`${info.baseUrl}/api/v1/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "bad-outside",
        nodeId: "node-ws-pool",
        repoPath,
        worktreePoolRoot: outsideDir,
      }),
    });
    expect(badOutsideRes.status).toBe(400);
    expect(((await badOutsideRes.json()) as { error: string }).error).toBe(
      "PATH_OUTSIDE_ALLOWED_ROOTS",
    );

    const badRelRes = await fetch(`${info.baseUrl}/api/v1/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "bad-rel",
        nodeId: "node-ws-pool",
        repoPath,
        worktreePoolRoot: "relative/pool",
      }),
    });
    expect(badRelRes.status).toBe(400);
    expect(((await badRelRes.json()) as { error: string }).error).toBe("INVALID_PATH");

    // 2. Create project with valid worktreePoolRoot & test PATCH validation
    const createProjRes = await fetch(`${info.baseUrl}/api/v1/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "pooled-app",
        nodeId: "node-ws-pool",
        repoPath,
        defaultBranch: "main",
        defaultBotId: bot.id,
        worktreePoolRoot: poolRoot,
      }),
    });
    expect(createProjRes.status).toBe(201);
    const { project } = (await createProjRes.json()) as {
      project: { id: string; worktreePoolRoot: string | null };
    };
    expect(project.worktreePoolRoot).toBe(poolRoot);

    const badPatchRes = await fetch(`${info.baseUrl}/api/v1/projects/${project.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ worktreePoolRoot: outsideDir }),
    });
    expect(badPatchRes.status).toBe(400);
    expect(((await badPatchRes.json()) as { error: string }).error).toBe(
      "PATH_OUTSIDE_ALLOWED_ROOTS",
    );

    // 3. Pre-warm 2 slots in the pool
    const warmRes = await fetch(`${info.baseUrl}/api/v1/worktrees/pool/warmup`, {
      method: "POST",
      headers,
      body: JSON.stringify({ repoPath, poolRoot, slots: 2, baseRef: "main" }),
    });
    expect(warmRes.status).toBe(200);

    // 4. Create Workstream and launch a `new_worktree` session -> acquires pooled slot in < 1s
    const ws = hub.orchestrator.createWorkstream({ title: "Pooled Feature Delivery" });
    const acqStart = Date.now();
    const sessRes = await fetch(`${info.baseUrl}/api/v1/workstreams/${ws.id}/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        projectId: project.id,
        mode: "new_worktree",
        branch: "feat/pooled-auto",
        baseRef: "main",
        title: "Pooled dev lane",
      }),
    });
    const acqElapsed = Date.now() - acqStart;
    expect(sessRes.status).toBe(201);
    expect(acqElapsed).toBeLessThan(5_000);

    const sessBody = (await sessRes.json()) as {
      session: { id: string; worktreeId: string; worktreePath: string; branchName: string };
      worktree: {
        id: string;
        worktreePoolSlot: string;
        fromPool: boolean;
        preservedNodeModules: boolean;
        durationMs: number;
      };
    };
    expect(sessBody.worktree.fromPool).toBe(true);
    expect(sessBody.worktree.worktreePoolSlot).toBe("slot-1");
    expect(sessBody.worktree.preservedNodeModules).toBe(true);
    expect(sessBody.worktree.durationMs).toBeLessThan(1_000);
    expect(existsSync(join(sessBody.session.worktreePath, "node_modules", "sample-pkg", "index.js"))).toBe(
      true,
    );

    const ledgerWt = hub.orchestrator.getWorktree(sessBody.session.worktreeId);
    expect(ledgerWt?.worktreePoolSlot).toBe("slot-1");

    // Verify pool status shows 1 busy, 1 idle
    const statusBusy = await hub.callNodeRpc<{ idleSlots: number; busySlots: number }>(
      "node-ws-pool",
      "worktree.pool.status",
      { repoPath, poolRoot },
    );
    expect(statusBusy.busySlots).toBe(1);
    expect(statusBusy.idleSlots).toBe(1);

    // 5. Archive workstream WITHOUT removeWorktreeIds -> clean/merged pooled slot automatically releases back to idle!
    const archiveRes = await fetch(`${info.baseUrl}/api/v1/workstreams/${ws.id}/archive`, {
      method: "POST",
      headers,
      body: JSON.stringify({ closureSummary: "Merged and complete." }),
    });
    expect(archiveRes.status).toBe(200);
    const archiveBody = (await archiveRes.json()) as {
      removedWorktreeIds: string[];
      releasedPoolSlotIds?: string[];
      failedWorktrees: unknown[];
    };
    expect(archiveBody.removedWorktreeIds).toContain(sessBody.session.worktreeId);
    expect(archiveBody.releasedPoolSlotIds).toEqual(["slot-1"]);
    expect(archiveBody.failedWorktrees).toEqual([]);

    // Ledger row is cleaned, pool slot is back to idle, and node_modules is still preserved!
    expect(hub.orchestrator.getWorktree(sessBody.session.worktreeId)?.status).toBe("cleaned");
    const statusIdle = await hub.callNodeRpc<{ idleSlots: number; busySlots: number }>(
      "node-ws-pool",
      "worktree.pool.status",
      { repoPath, poolRoot },
    );
    expect(statusIdle.busySlots).toBe(0);
    expect(statusIdle.idleSlots).toBe(2);
    expect(existsSync(join(sessBody.session.worktreePath, "node_modules", "sample-pkg", "index.js"))).toBe(
      true,
    );

    // 6. Explicit removeWorktreeIds on a dirty pooled slot respects safety guard until forceWorktreeIds is passed,
    // and then uses worktree.pool.release (preserving node_modules instead of destroying the directory)
    const ws2 = hub.orchestrator.createWorkstream({ title: "Dirty Pooled Feature" });
    const sess2Res = await fetch(`${info.baseUrl}/api/v1/workstreams/${ws2.id}/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        projectId: project.id,
        mode: "new_worktree",
        branch: "feat/pooled-dirty",
        baseRef: "main",
      }),
    });
    expect(sess2Res.status).toBe(201);
    const sess2Body = (await sess2Res.json()) as {
      session: { worktreeId: string; worktreePath: string };
      worktree: { worktreePoolSlot: string };
    };
    writeFileSync(join(sess2Body.session.worktreePath, "untracked-scratch.txt"), "wip");

    // Archive with forceWorktreeIds releases slot back to idle, removes scratch file, preserves node_modules
    const archive2Res = await fetch(`${info.baseUrl}/api/v1/workstreams/${ws2.id}/archive`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        removeWorktreeIds: [sess2Body.session.worktreeId],
        forceWorktreeIds: [sess2Body.session.worktreeId],
      }),
    });
    expect(archive2Res.status).toBe(200);
    const archive2Body = (await archive2Res.json()) as {
      removedWorktreeIds: string[];
      releasedPoolSlotIds?: string[];
    };
    expect(archive2Body.removedWorktreeIds).toEqual([sess2Body.session.worktreeId]);
    expect(archive2Body.releasedPoolSlotIds).toEqual([sess2Body.worktree.worktreePoolSlot]);
    expect(existsSync(join(sess2Body.session.worktreePath, "untracked-scratch.txt"))).toBe(false);
    expect(existsSync(join(sess2Body.session.worktreePath, "node_modules", "sample-pkg", "index.js"))).toBe(
      true,
    );
  }, 30_000);

  it("falls back transparently to standard worktree.create when worktree.pool.acquire fails or pool is exhausted", async () => {
    const { root, repoPath, hub, info, bot, headers } = await setupCluster();
    // Configure a poolRoot containing a forbidden `.git` path segment so worktree.pool.acquire fails deterministically
    const failingPoolRoot = join(root, ".git", "impossible-pool");

    const createProjRes = await fetch(`${info.baseUrl}/api/v1/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "fallback-app",
        nodeId: "node-ws-pool",
        repoPath,
        defaultBranch: "main",
        defaultBotId: bot.id,
        worktreePoolRoot: failingPoolRoot,
      }),
    });
    expect(createProjRes.status).toBe(201);
    const { project } = (await createProjRes.json()) as { project: { id: string } };

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const sessRes = await fetch(`${info.baseUrl}/api/v1/projects/${project.id}/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        mode: "new_worktree",
        branch: "feat/fallback-create",
        baseRef: "main",
      }),
    });
    expect(sessRes.status).toBe(201);
    const sessBody = (await sessRes.json()) as {
      session: { worktreeId: string; worktreePath: string; branchName: string };
      worktree: { fromPool?: boolean };
    };
    expect(sessBody.session.branchName).toBe("feat/fallback-create");
    expect(sessBody.worktree.fromPool).toBeUndefined();
    expect(existsSync(join(sessBody.session.worktreePath, "index.ts"))).toBe(true);
    expect(hub.orchestrator.getWorktree(sessBody.session.worktreeId)?.worktreePoolSlot).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("worktree.pool.acquire failed"),
    );
  }, 30_000);
});
