import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runGit } from "./git-exec.js";
import {
  acquirePooledWorktree,
  getWorktreePoolStatus,
  releasePooledWorktree,
  warmupWorktreePool,
  WorktreePoolError,
} from "./worktree-pool.js";

describe("@nous/git-workspace pre-warmed worktree pool", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0).reverse()) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  async function initSampleRepo(): Promise<{ root: string; repoPath: string; poolRoot: string }> {
    const root = join(
      tmpdir(),
      `nous-wt-pool-test-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    );
    const repoPath = join(root, "repo");
    const poolRoot = join(root, "pool");
    mkdirSync(repoPath, { recursive: true });
    dirs.push(root);

    await runGit(repoPath, ["init", "-b", "main"]);
    await runGit(repoPath, ["config", "user.name", "Nous Test"]);
    await runGit(repoPath, ["config", "user.email", "test@nous.local"]);

    writeFileSync(
      join(repoPath, "package.json"),
      JSON.stringify({ name: "pool-fixture", version: "1.0.0" }, null, 2),
      "utf-8",
    );
    writeFileSync(join(repoPath, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\npackages: {}\n", "utf-8");
    writeFileSync(join(repoPath, "README.md"), "# Fixture\n", "utf-8");
    writeFileSync(join(repoPath, ".worktreeinclude"), ".env.local\npackages/a/node_modules\n", "utf-8");
    writeFileSync(join(repoPath, ".env.local"), "SAMPLE_MODE=local\n", "utf-8");

    // Pre-installed node_modules (root + nested workspace package)
    mkdirSync(join(repoPath, "node_modules", "sample-pkg"), { recursive: true });
    writeFileSync(
      join(repoPath, "node_modules", "sample-pkg", "index.js"),
      "module.exports = 'preinstalled-v1';\n",
      "utf-8",
    );
    mkdirSync(join(repoPath, "packages", "a", "node_modules", "nested-pkg"), { recursive: true });
    writeFileSync(
      join(repoPath, "packages", "a", "node_modules", "nested-pkg", "index.js"),
      "module.exports = 'nested-v1';\n",
      "utf-8",
    );

    await runGit(repoPath, ["add", "package.json", "pnpm-lock.yaml", "README.md", ".worktreeinclude"]);
    await runGit(repoPath, ["commit", "-m", "chore: initial commit"]);

    return { root, repoPath, poolRoot };
  }

  it("warms N slots with node_modules + .worktreeinclude, acquires in <1s preserving node_modules, and releases cleaning untracked files while preserving node_modules", async () => {
    const { repoPath, poolRoot } = await initSampleRepo();

    // 1. Warmup 3 slots
    const warmed = await warmupWorktreePool({
      repoPath,
      poolRoot,
      slots: 3,
      baseRef: "main",
    });
    expect(warmed.totalSlots).toBe(3);
    expect(warmed.idleSlots).toBe(3);
    expect(warmed.busySlots).toBe(0);
    expect(warmed.createdSlotIds).toEqual(["slot-1", "slot-2", "slot-3"]);
    for (const slot of warmed.slots) {
      expect(slot.state).toBe("idle");
      expect(slot.hasNodeModules).toBe(true);
      expect(existsSync(join(slot.worktreePath, "node_modules", "sample-pkg", "index.js"))).toBe(true);
      expect(
        existsSync(join(slot.worktreePath, "packages", "a", "node_modules", "nested-pkg", "index.js")),
      ).toBe(true);
      expect(readFileSync(join(slot.worktreePath, ".env.local"), "utf-8")).toBe("SAMPLE_MODE=local\n");
    }

    // 2. Acquire slot in < 1s and verify branch + preserved node_modules
    const acquired = await acquirePooledWorktree({
      repoPath,
      poolRoot,
      branch: "feat/fast-task-1",
      baseRef: "main",
      ownerLabel: "bot-alpha",
      workstreamId: "ws-100",
    });
    expect(acquired.expanded).toBe(false);
    expect(acquired.branch).toBe("feat/fast-task-1");
    expect(acquired.preservedNodeModules).toBe(true);
    expect(acquired.lockfileMatched).toBe(true);
    expect(acquired.durationMs).toBeLessThan(1_000);
    expect(acquired.slot.state).toBe("busy");
    expect(acquired.slot.ownerLabel).toBe("bot-alpha");
    expect(acquired.slot.workstreamId).toBe("ws-100");
    expect(existsSync(join(acquired.worktreePath, "node_modules", "sample-pkg", "index.js"))).toBe(true);

    // Dirty the acquired slot (modify tracked file + add untracked files + add nested untracked dir)
    writeFileSync(join(acquired.worktreePath, "README.md"), "# Modified\n", "utf-8");
    writeFileSync(join(acquired.worktreePath, "scratch.tmp"), "untracked-junk\n", "utf-8");
    mkdirSync(join(acquired.worktreePath, "tmp-artifacts"), { recursive: true });
    writeFileSync(join(acquired.worktreePath, "tmp-artifacts", "out.log"), "log\n", "utf-8");

    // Re-running warmup MUST NOT clobber the busy slot
    const rewarmed = await warmupWorktreePool({
      repoPath,
      poolRoot,
      slots: 3,
      baseRef: "main",
    });
    expect(rewarmed.preservedBusySlotIds).toContain(acquired.slot.slotId);
    expect(readFileSync(join(acquired.worktreePath, "README.md"), "utf-8")).toBe("# Modified\n");

    // 3. Release slot: tracked edits reset, untracked files removed, node_modules preserved, temp branch deleted
    const released = await releasePooledWorktree({
      repoPath,
      poolRoot,
      slotIdOrPath: acquired.worktreePath,
      baseRef: "main",
      deleteBranch: true,
    });
    expect(released.released).toBe(true);
    expect(released.deletedBranch).toBe("feat/fast-task-1");
    expect(released.preservedNodeModules).toBe(true);
    expect(released.slot.state).toBe("idle");
    expect(released.slot.branch).toBeNull();
    expect(released.slot.ownerLabel).toBeNull();
    expect(readFileSync(join(acquired.worktreePath, "README.md"), "utf-8")).toBe("# Fixture\n");
    expect(existsSync(join(acquired.worktreePath, "scratch.tmp"))).toBe(false);
    expect(existsSync(join(acquired.worktreePath, "tmp-artifacts"))).toBe(false);
    expect(existsSync(join(acquired.worktreePath, "node_modules", "sample-pkg", "index.js"))).toBe(true);
    expect(
      existsSync(
        join(acquired.worktreePath, "packages", "a", "node_modules", "nested-pkg", "index.js"),
      ),
    ).toBe(true);

    // Status reflects 3 idle slots
    const status = await getWorktreePoolStatus({ repoPath, poolRoot });
    expect(status.totalSlots).toBe(3);
    expect(status.idleSlots).toBe(3);
    expect(status.busySlots).toBe(0);
    expect(status.brokenSlots).toBe(0);
  });

  it("never hands out the same slot twice under concurrent acquire calls and supports autoExpandMax", async () => {
    const { repoPath, poolRoot } = await initSampleRepo();
    await warmupWorktreePool({ repoPath, poolRoot, slots: 3, baseRef: "main" });

    // Launch 4 concurrent acquires with autoExpandMax: 4
    const results = await Promise.all([
      acquirePooledWorktree({
        repoPath,
        poolRoot,
        branch: "feat/concurrent-1",
        baseRef: "main",
        ownerLabel: "worker-1",
        autoExpandMax: 4,
      }),
      acquirePooledWorktree({
        repoPath,
        poolRoot,
        branch: "feat/concurrent-2",
        baseRef: "main",
        ownerLabel: "worker-2",
        autoExpandMax: 4,
      }),
      acquirePooledWorktree({
        repoPath,
        poolRoot,
        branch: "feat/concurrent-3",
        baseRef: "main",
        ownerLabel: "worker-3",
        autoExpandMax: 4,
      }),
      acquirePooledWorktree({
        repoPath,
        poolRoot,
        branch: "feat/concurrent-4",
        baseRef: "main",
        ownerLabel: "worker-4",
        autoExpandMax: 4,
      }),
    ]);

    const slotIds = results.map((r) => r.slot.slotId);
    const worktreePaths = results.map((r) => r.worktreePath);
    expect(new Set(slotIds).size).toBe(4);
    expect(new Set(worktreePaths).size).toBe(4);
    expect(results.filter((r) => r.expanded).length).toBe(1);

    // 5th acquire without further expansion fails cleanly with WORKTREE_POOL_EXHAUSTED
    await expect(
      acquirePooledWorktree({
        repoPath,
        poolRoot,
        branch: "feat/concurrent-5",
        baseRef: "main",
      }),
    ).rejects.toMatchObject({ code: "WORKTREE_POOL_EXHAUSTED" });
  });

  it("recovers from stale lockfiles (dead PID or expired mtime)", async () => {
    const { repoPath, poolRoot } = await initSampleRepo();
    mkdirSync(poolRoot, { recursive: true });
    const lockPath = join(poolRoot, ".nous-worktree-pool.lock");
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: 999_999_999,
        token: "stale-dead-pid",
        acquiredAt: Date.now() - 120_000,
        hostname: hostname(),
      }),
      "utf-8",
    );
    const oldTime = new Date(Date.now() - 120_000);
    utimesSync(lockPath, oldTime, oldTime);

    const warmed = await warmupWorktreePool({
      repoPath,
      poolRoot,
      slots: 1,
      baseRef: "main",
      staleLockMs: 1_000,
    });
    expect(warmed.totalSlots).toBe(1);
    expect(existsSync(lockPath)).toBe(false);
  });

  it("invalidates stale node_modules when checked-out baseRef has a different lockfile hash", async () => {
    const { repoPath, poolRoot } = await initSampleRepo();
    await warmupWorktreePool({ repoPath, poolRoot, slots: 1, baseRef: "main" });

    // Create a branch with a changed lockfile and commit it, then switch repo back to main
    await runGit(repoPath, ["checkout", "-b", "feat/deps-bump"]);
    writeFileSync(
      join(repoPath, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\npackages:\n  new-dep@1.0.0: {}\n",
      "utf-8",
    );
    await runGit(repoPath, ["add", "pnpm-lock.yaml"]);
    await runGit(repoPath, ["commit", "-m", "chore: bump deps"]);
    await runGit(repoPath, ["checkout", "main"]);

    const acquired = await acquirePooledWorktree({
      repoPath,
      poolRoot,
      branch: "feat/use-bumped-deps",
      baseRef: "feat/deps-bump",
    });
    expect(acquired.lockfileMatched).toBe(false);
    expect(acquired.preservedNodeModules).toBe(false);
    expect(existsSync(join(acquired.worktreePath, "node_modules"))).toBe(false);
  });

  it("rejects unsafe git refs, invalid pool bounds, and poolRoot containing .git or repoPath", async () => {
    const { repoPath, poolRoot, root } = await initSampleRepo();

    await expect(
      warmupWorktreePool({ repoPath, poolRoot, slots: 9 }),
    ).rejects.toBeInstanceOf(WorktreePoolError);

    await expect(
      warmupWorktreePool({ repoPath, poolRoot: join(root, ".git", "pool"), slots: 1 }),
    ).rejects.toMatchObject({ code: "WORKTREE_POOL_INVALID_PATH" });

    await expect(
      warmupWorktreePool({ repoPath, poolRoot: root, slots: 1 }),
    ).rejects.toMatchObject({ code: "WORKTREE_POOL_INVALID_PATH" });

    await warmupWorktreePool({ repoPath, poolRoot, slots: 1 });
    await expect(
      acquirePooledWorktree({ repoPath, poolRoot, branch: "--detach" }),
    ).rejects.toThrow(/Invalid branch/);
  });

  it("handles symlinked parent directories cleanly (macOS /var -> /private/var equivalence)", async () => {
    const { root, repoPath } = await initSampleRepo();
    const linkParent = join(
      tmpdir(),
      `nous-wt-pool-symlink-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    );
    symlinkSync(root, linkParent, process.platform === "win32" ? "junction" : "dir");
    dirs.push(linkParent);

    const symlinkRepoPath = join(linkParent, "repo");
    const symlinkPoolRoot = join(linkParent, "pool-via-symlink");

    const warmed = await warmupWorktreePool({
      repoPath: symlinkRepoPath,
      poolRoot: symlinkPoolRoot,
      slots: 2,
      baseRef: "main",
    });
    expect(warmed.totalSlots).toBe(2);
    expect(warmed.idleSlots).toBe(2);

    const acquired = await acquirePooledWorktree({
      repoPath: symlinkRepoPath,
      poolRoot: symlinkPoolRoot,
      branch: "feat/symlink-parent",
      baseRef: "main",
    });
    expect(acquired.branch).toBe("feat/symlink-parent");
    expect(acquired.preservedNodeModules).toBe(true);
    expect(existsSync(join(acquired.worktreePath, "node_modules", "sample-pkg", "index.js"))).toBe(
      true,
    );

    const released = await releasePooledWorktree({
      repoPath: symlinkRepoPath,
      poolRoot: symlinkPoolRoot,
      slotIdOrPath: acquired.worktreePath,
      baseRef: "main",
      deleteBranch: true,
    });
    expect(released.released).toBe(true);
    expect(released.preservedNodeModules).toBe(true);

    const status = await getWorktreePoolStatus({
      repoPath: symlinkRepoPath,
      poolRoot: symlinkPoolRoot,
    });
    expect(status.idleSlots).toBe(2);
    expect(status.brokenSlots).toBe(0);
    // Keep original repoPath referenced cleanly
    expect(existsSync(repoPath)).toBe(true);
  });
});
