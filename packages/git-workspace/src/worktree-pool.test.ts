import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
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
    await runGit(repoPath, ["config", "core.autocrlf", "false"]);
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

  it("preserves workspace sub-package node_modules via hardlinks and safe repo-internal pnpm symlinks on cowStrategy: none while rejecting escaping symlinks", async () => {
    const root = join(
      tmpdir(),
      `nous-wt-pool-ws-nm-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    );
    const repoPath = join(root, "repo");
    const poolRoot = join(root, "pool");
    const outsideDir = join(root, "outside-secret");
    mkdirSync(repoPath, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "secret.txt"), "do-not-copy\n", "utf-8");
    dirs.push(root);

    await runGit(repoPath, ["init", "-b", "main"]);
    await runGit(repoPath, ["config", "core.autocrlf", "false"]);
    await runGit(repoPath, ["config", "user.name", "Nous Test"]);
    await runGit(repoPath, ["config", "user.email", "test@nous.local"]);

    writeFileSync(
      join(repoPath, "package.json"),
      JSON.stringify({ name: "ws-fixture", private: true }, null, 2),
      "utf-8",
    );
    writeFileSync(
      join(repoPath, "pnpm-workspace.yaml"),
      "packages:\n  - 'packages/*'\n  - 'apps/*'\n  - 'spikes'\n",
      "utf-8",
    );
    writeFileSync(join(repoPath, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\npackages: {}\n", "utf-8");
    mkdirSync(join(repoPath, "packages", "core"), { recursive: true });
    mkdirSync(join(repoPath, "packages", "evil"), { recursive: true });
    mkdirSync(join(repoPath, "apps", "web"), { recursive: true });
    mkdirSync(join(repoPath, "spikes"), { recursive: true });
    writeFileSync(join(repoPath, "packages", "core", "package.json"), '{"name":"@ws/core"}\n', "utf-8");
    writeFileSync(join(repoPath, "packages", "evil", "package.json"), '{"name":"@ws/evil"}\n', "utf-8");
    writeFileSync(join(repoPath, "apps", "web", "package.json"), '{"name":"@ws/web"}\n', "utf-8");
    writeFileSync(join(repoPath, "spikes", "package.json"), '{"name":"@ws/spikes"}\n', "utf-8");

    await runGit(repoPath, ["add", "."]);
    await runGit(repoPath, ["commit", "-m", "chore: workspace monorepo fixture"]);

    // NOTE: NO .worktreeinclude file! Sub-package node_modules must be discovered automatically.
    // 1. Root virtual store + regular package file
    const rootPnpmDep = join(repoPath, "node_modules", ".pnpm", "zod@4.0.0", "node_modules", "zod");
    mkdirSync(rootPnpmDep, { recursive: true });
    const rootDepFile = join(rootPnpmDep, "index.js");
    writeFileSync(rootDepFile, "export const z = 'zod-v4';\n", "utf-8");

    // 2. packages/core/node_modules: regular file + pnpm symlink into root .pnpm
    mkdirSync(join(repoPath, "packages", "core", "node_modules", "local-dep"), { recursive: true });
    const pkgRegularFile = join(repoPath, "packages", "core", "node_modules", "local-dep", "index.js");
    writeFileSync(pkgRegularFile, "export const local = true;\n", "utf-8");
    symlinkSync(
      process.platform === "win32"
        ? rootPnpmDep
        : "../../../node_modules/.pnpm/zod@4.0.0/node_modules/zod",
      join(repoPath, "packages", "core", "node_modules", "zod"),
      process.platform === "win32" ? "junction" : "dir",
    );

    // 3. apps/web/node_modules: workspace protocol symlink @ws/core -> ../../../../packages/core
    mkdirSync(join(repoPath, "apps", "web", "node_modules", "@ws"), { recursive: true });
    symlinkSync(
      process.platform === "win32" ? join(repoPath, "packages", "core") : "../../../../packages/core",
      join(repoPath, "apps", "web", "node_modules", "@ws", "core"),
      process.platform === "win32" ? "junction" : "dir",
    );

    // 4. spikes/node_modules (discovered from pnpm-workspace.yaml direct entry)
    mkdirSync(join(repoPath, "spikes", "node_modules", "spike-dep"), { recursive: true });
    writeFileSync(
      join(repoPath, "spikes", "node_modules", "spike-dep", "index.js"),
      "export const spike = 1;\n",
      "utf-8",
    );

    // 5. packages/evil/node_modules contains an escaping symlink pointing outside the repo -> MUST be skipped!
    mkdirSync(join(repoPath, "packages", "evil", "node_modules"), { recursive: true });
    symlinkSync(
      outsideDir,
      join(repoPath, "packages", "evil", "node_modules", "escape"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const warmed = await warmupWorktreePool({
      repoPath,
      poolRoot,
      slots: 1,
      baseRef: "main",
      cowStrategy: "none",
    });
    expect(warmed.totalSlots).toBe(1);
    const slotPath = warmed.slots[0]!.worktreePath;
    const realSlotPath = realpathSync(slotPath);

    // Root and workspace sub-package node_modules preserved
    const slotPkgFile = join(slotPath, "packages", "core", "node_modules", "local-dep", "index.js");
    expect(existsSync(slotPkgFile)).toBe(true);
    expect(readFileSync(slotPkgFile, "utf-8")).toBe("export const local = true;\n");
    if (process.platform !== "win32") {
      // On POSIX same-FS, files in node_modules are hardlinked (zero extra disk blocks)
      expect(statSync(slotPkgFile).ino).toBe(statSync(pkgRegularFile).ino);
    }

    // pnpm symlink resolves strictly INSIDE the slot (not back to base repo!)
    const slotZodLink = join(slotPath, "packages", "core", "node_modules", "zod");
    expect(lstatSync(slotZodLink).isSymbolicLink()).toBe(true);
    const resolvedSlotZod = realpathSync(slotZodLink);
    expect(resolvedSlotZod.startsWith(realSlotPath)).toBe(true);
    expect(readFileSync(join(slotZodLink, "index.js"), "utf-8")).toBe("export const z = 'zod-v4';\n");

    // apps/web/@ws/core workspace symlink resolves inside slot's packages/core
    const slotWsCoreLink = join(slotPath, "apps", "web", "node_modules", "@ws", "core");
    expect(lstatSync(slotWsCoreLink).isSymbolicLink()).toBe(true);
    expect(realpathSync(slotWsCoreLink)).toBe(join(realSlotPath, "packages", "core"));

    // spikes/node_modules preserved via pnpm-workspace.yaml
    expect(existsSync(join(slotPath, "spikes", "node_modules", "spike-dep", "index.js"))).toBe(true);

    // Escaping symlink in packages/evil/node_modules MUST be rejected!
    expect(existsSync(join(slotPath, "packages", "evil", "node_modules"))).toBe(false);
  });

  it("supports optional hydrateInstall flag (default false) to install dependencies into slots lacking node_modules", async () => {
    const root = join(
      tmpdir(),
      `nous-wt-pool-hydrate-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    );
    const repoPath = join(root, "repo");
    const poolRoot = join(root, "pool");
    mkdirSync(repoPath, { recursive: true });
    dirs.push(root);

    await runGit(repoPath, ["init", "-b", "main"]);
    await runGit(repoPath, ["config", "core.autocrlf", "false"]);
    await runGit(repoPath, ["config", "user.name", "Nous Test"]);
    await runGit(repoPath, ["config", "user.email", "test@nous.local"]);
    writeFileSync(join(repoPath, "package.json"), '{"name":"no-nm-repo"}\n', "utf-8");
    writeFileSync(join(repoPath, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\npackages: {}\n", "utf-8");
    await runGit(repoPath, ["add", "."]);
    await runGit(repoPath, ["commit", "-m", "chore: initial"]);

    const hydratedSlots: string[] = [];
    const runner = async (slotPath: string) => {
      hydratedSlots.push(slotPath);
      mkdirSync(join(slotPath, "node_modules", "hydrated-pkg"), { recursive: true });
      writeFileSync(join(slotPath, "node_modules", "hydrated-pkg", "index.js"), "export {};\n", "utf-8");
    };

    // 1. Default (hydrateInstall omitted / false): fast path leaves hasNodeModules: false and skips runner
    const dryWarm = await warmupWorktreePool({
      repoPath,
      poolRoot,
      slots: 2,
      baseRef: "main",
      hydrateInstallRunner: runner,
    });
    expect(hydratedSlots).toHaveLength(0);
    expect(dryWarm.slots.every((s) => s.hasNodeModules === false)).toBe(true);

    // 2. Opt-in hydrateInstall: true hydrates existing idle slots lacking node_modules
    const hydratedWarm = await warmupWorktreePool({
      repoPath,
      poolRoot,
      slots: 2,
      baseRef: "main",
      hydrateInstall: true,
      hydrateInstallRunner: runner,
    });
    expect(hydratedSlots).toHaveLength(2);
    expect(hydratedWarm.slots.every((s) => s.hasNodeModules === true)).toBe(true);

    // 3. Re-running with hydrateInstall: true skips slots that already have node_modules
    await warmupWorktreePool({
      repoPath,
      poolRoot,
      slots: 2,
      baseRef: "main",
      hydrateInstall: true,
      hydrateInstallRunner: runner,
    });
    expect(hydratedSlots).toHaveLength(2);
  });
});
