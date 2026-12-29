import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { WorktreeStatusSchema } from "@nous/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertSafeGitRef,
  captureCheckpoint,
  createWorktree,
  diffCheckpoints,
  discoverGitRepos,
  getWorktreeLiveDiff,
  getWorktreeStatus,
  findBlockedSensitivePath,
  isSensitiveRepoFile,
  listCheckpoints,
  listRepoDirectory,
  listWorktrees,
  pruneCheckpoints,
  pruneCheckpointsAfter,
  readRepoFile,
  removeWorktree,
  RepoFileError,
  restoreCheckpoint,
  runGit,
} from "./index.js";

const TEST_GIT_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@nous.local",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@nous.local",
  GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

describe("@nous/git-workspace", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      try {
        rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // Ensure remaining temp dirs still get cleaned up
      }
    }
  });

  async function initTempRepo(): Promise<string> {
    const repo = join(tmpdir(), `nous-gw-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(repo, { recursive: true });
    dirs.push(repo);

    await runGit(repo, ["init", "-b", "main"], TEST_GIT_ENV);
    writeFileSync(join(repo, "app.ts"), "export const version = 1;\n");
    writeFileSync(join(repo, ".worktreeinclude"), ".env.local\n");
    writeFileSync(join(repo, ".env.local"), "LOCAL_FLAG=true\n");
    writeFileSync(join(repo, ".gitignore"), ".env.local\n");
    await runGit(repo, ["add", "app.ts", ".worktreeinclude", ".gitignore"], TEST_GIT_ENV);
    await runGit(repo, ["commit", "-m", "initial"], TEST_GIT_ENV);
    return repo;
  }

  it("creates isolated worktrees with .worktreeinclude copying and cleans them up", async () => {
    const repo = await initTempRepo();
    const wtDir = join(tmpdir(), `nous-wt-${Date.now()}`);
    dirs.push(wtDir);

    const info = await createWorktree({
      repoPath: repo,
      worktreePath: wtDir,
      branch: "agent/task-1",
    });

    expect(info.branch).toBe("agent/task-1");
    expect(info.copiedIncludes).toContain(".env.local");
    expect(readFileSync(join(wtDir, ".env.local"), "utf-8")).toContain("LOCAL_FLAG=true");

    const listed = await listWorktrees(repo);
    expect(listed.length).toBe(2);

    await removeWorktree({ repoPath: repo, worktreePath: wtDir, force: true });
    expect((await listWorktrees(repo)).length).toBe(1);
  }, 60_000);

  it("captures hidden ref checkpoints without polluting real .git/index, skips oversized blobs, diffs, and restores cleanly", async () => {
    const repo = await initTempRepo();

    // Human stages a file in real .git/index
    writeFileSync(join(repo, "human-staged.txt"), "keep staged\n");
    await runGit(repo, ["add", "human-staged.txt"]);

    // Turn 1: Agent modifies app.ts (unstaged), adds new-a.ts, and writes an oversized binary
    writeFileSync(join(repo, "app.ts"), "export const version = 2;\n");
    writeFileSync(join(repo, "new-a.ts"), "export const a = 'ok';\n");
    writeFileSync(join(repo, "huge.bin"), Buffer.alloc(2048, 0x41));

    const cp1 = await captureCheckpoint({
      worktreePath: repo,
      sessionId: "sess-cp",
      turnIndex: 1,
      maxUntrackedFileBytes: 1024, // 1 KiB cap to test oversized skip
    });

    expect(cp1.skippedUnchanged).toBe(false);
    expect(cp1.skippedOversizedFiles).toEqual([{ path: "huge.bin", bytes: 2048 }]);
    expect(cp1.prevRefName).toBe("HEAD");
    expect(cp1.filesChanged).toBeGreaterThanOrEqual(3);
    expect(cp1.additions).toBeGreaterThanOrEqual(3);

    // User's real staged index MUST be untouched!
    const staged = (await runGit(repo, ["diff", "--cached", "--name-only"])).stdout
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    expect(staged).toEqual(["human-staged.txt"]);

    // Branches MUST stay clean
    const branches = (await runGit(repo, ["branch", "--format=%(refname:short)"])).stdout
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    expect(branches).toEqual(["main"]);

    // Duplicate turn with no changes deduplicates commit
    const cp2 = await captureCheckpoint({
      worktreePath: repo,
      sessionId: "sess-cp",
      turnIndex: 2,
      maxUntrackedFileBytes: 1024,
    });
    expect(cp2.skippedUnchanged).toBe(true);
    expect(cp2.commitOid).toBe(cp1.commitOid);
    expect(cp2.filesChanged).toBe(0);
    expect(cp2.additions).toBe(0);
    expect(cp2.deletions).toBe(0);

    // Turn 3: Agent breaks app.ts, deletes new-a.ts, creates extra-turn3.ts
    rmSync(join(repo, "huge.bin"), { force: true });
    writeFileSync(join(repo, "app.ts"), "export const version = 999;\n");
    rmSync(join(repo, "new-a.ts"));
    writeFileSync(join(repo, "extra-turn3.ts"), "export const extra = true;\n");

    const cp3 = await captureCheckpoint({
      worktreePath: repo,
      sessionId: "sess-cp",
      turnIndex: 3,
    });
    expect(cp3.prevRefName).toBe(cp2.refName);
    expect(cp3.filesChanged).toBe(3);
    expect(cp3.additions).toBe(2);
    expect(cp3.deletions).toBe(2);

    const diff = await diffCheckpoints(repo, cp1.refName, cp3.refName);
    expect(diff).toContain("-export const version = 2;");
    expect(diff).toContain("+export const version = 999;");

    // Restore back to Turn 1 -> app.ts=2, new-a.ts restored, extra-turn3.ts removed!
    const restore = await restoreCheckpoint(repo, cp1.refName);
    expect(readFileSync(join(repo, "app.ts"), "utf-8").trim()).toBe("export const version = 2;");
    expect(existsSync(join(repo, "new-a.ts"))).toBe(true);
    expect(existsSync(join(repo, "extra-turn3.ts"))).toBe(false);
    expect(restore.removedExtraFiles).toContain("extra-turn3.ts");

    // List and prune checkpoints
    expect((await listCheckpoints(repo, "sess-cp")).map((c) => c.turnIndex)).toEqual([1, 2, 3]);
    expect(await pruneCheckpoints(repo, "sess-cp")).toBe(3);
    expect(await listCheckpoints(repo, "sess-cp")).toEqual([]);
  }, 60_000);

  it("captures same-size tracked edits made within the same second even after crossing a 1s boundary (racy-git)", async () => {
    const repo = await initTempRepo();
    const indexStat = statSync(join(repo, ".git", "index"));

    // Overwrite app.ts with identical byte length (26 bytes) and explicitly align mtime to .git/index
    // to deterministically reproduce the exact same-second racy-git condition under any CI load
    writeFileSync(join(repo, "app.ts"), "export const version = 2;\n");
    utimesSync(join(repo, "app.ts"), indexStat.atime, indexStat.mtime);

    const cp1 = await captureCheckpoint({
      worktreePath: repo,
      sessionId: "sess-racy",
      turnIndex: 1,
    });

    // Wait >1s so tmpIndex would get a strictly newer second if its mtime weren't preserved
    await new Promise((r) => setTimeout(r, 1100));

    const cp2 = await captureCheckpoint({
      worktreePath: repo,
      sessionId: "sess-racy",
      turnIndex: 2,
    });

    expect(cp2.skippedUnchanged).toBe(true);
    expect(cp2.commitOid).toBe(cp1.commitOid);

    const blobContent = (await runGit(repo, ["show", `${cp2.refName}:app.ts`])).stdout;
    expect(blobContent).toBe("export const version = 2;\n");
  }, 60_000);

  it("PR #17: reports live worktree status and live-diff without octal-escaping CJK/space filenames across modes", async () => {
    const repo = await initTempRepo();

    const cleanStatus = await getWorktreeStatus(repo);
    expect(cleanStatus.clean).toBe(true);
    expect(cleanStatus.branch).toBe("main");
    expect(cleanStatus.stagedCount).toBe(0);
    expect(cleanStatus.unstagedCount).toBe(0);
    expect(cleanStatus.untrackedCount).toBe(0);

    // Create staged CJK+space file, unstaged tracked edit, and untracked CJK+space file
    const cjkStaged = "文档 说明.md";
    const cjkUntracked = "新增 文件.ets";
    writeFileSync(join(repo, cjkStaged), "# 初始文档\n");
    await runGit(repo, ["add", cjkStaged]);
    writeFileSync(join(repo, "app.ts"), "export const version = 42;\n");
    writeFileSync(join(repo, cjkUntracked), "export struct Demo {}\n");

    const status = await getWorktreeStatus(repo);
    expect(status.clean).toBe(false);
    expect(status.stagedCount).toBe(1);
    expect(status.unstagedCount).toBe(1);
    expect(status.untrackedCount).toBe(1);
    expect(status.files.some((f) => f.path === cjkStaged && f.stagedStatus === "A")).toBe(true);
    expect(status.files.some((f) => f.path === cjkUntracked && f.untracked)).toBe(true);

    const stagedDiff = await getWorktreeLiveDiff(repo, { mode: "staged" });
    expect(stagedDiff.diff).toContain(cjkStaged);
    expect(stagedDiff.diff).not.toContain("\\346"); // never octal-escaped

    const workingDiff = await getWorktreeLiveDiff(repo, { mode: "working_tree" });
    expect(workingDiff.diff).toContain(cjkStaged);
    expect(workingDiff.diff).toContain(cjkUntracked);
    expect(workingDiff.diff).toContain("export const version = 42;");
    expect(workingDiff.diff).not.toContain("\\346");

    // Checkpoint diff also preserves unquoted CJK filenames
    const cp1 = await captureCheckpoint({ worktreePath: repo, sessionId: "sess-cjk", turnIndex: 1 });
    const cpDiff = await diffCheckpoints(repo, "HEAD", cp1.refName);
    expect(cpDiff).toContain(cjkUntracked);
    expect(cpDiff).not.toContain("\\346");

    // Create branch commit & test vs_base against main
    const wtDir = join(tmpdir(), `nous-wt-base-${Date.now()}`);
    dirs.push(wtDir);
    await createWorktree({ repoPath: repo, worktreePath: wtDir, branch: "feat/live-diff", baseRef: "main" });
    writeFileSync(join(wtDir, "app.ts"), "export const version = 100;\n");
    await runGit(wtDir, ["add", "app.ts"], TEST_GIT_ENV);
    await runGit(wtDir, ["commit", "-m", "feat commit"], TEST_GIT_ENV);
    const vsBase = await getWorktreeLiveDiff(wtDir, { mode: "vs_base", baseRef: "main" });
    expect(vsBase.baseRef).toBe("main");
    expect(vsBase.diff).toContain("+export const version = 100;");

    // Turn 0 HEAD rollback + pruneCheckpointsAfter
    const cp2 = await captureCheckpoint({ worktreePath: repo, sessionId: "sess-cjk", turnIndex: 2 });
    expect(cp2.refName).toContain("/turn/2");
    const restoredHead = await restoreCheckpoint(repo, "HEAD");
    expect(restoredHead.removedExtraFiles).toContain(cjkUntracked);
    expect(readFileSync(join(repo, "app.ts"), "utf-8").replace(/\r\n/g, "\n")).toBe(
      "export const version = 1;\n",
    );
    const pruned = await pruneCheckpointsAfter(repo, "sess-cjk", 0);
    expect(pruned).toBe(2);
    expect(await listCheckpoints(repo, "sess-cjk")).toEqual([]);
  }, 60_000);

  it("PR #17: discovers primary Git repositories under allowedRoots up to depth 2 (excluding linked worktrees)", async () => {
    const root = join(tmpdir(), `nous-discover-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    dirs.push(root);
    const repoA = join(root, "alpha-repo");
    const repoB = join(root, "group", "beta-repo");
    const tooDeep = join(root, "a", "b", "c", "deep-repo");
    const ignoredNodeModules = join(root, "node_modules", "ignored-repo");
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    mkdirSync(tooDeep, { recursive: true });
    mkdirSync(ignoredNodeModules, { recursive: true });

    for (const [dir, branch] of [
      [repoA, "main"],
      [repoB, "develop"],
      [tooDeep, "main"],
      [ignoredNodeModules, "main"],
    ] as const) {
      await runGit(dir, ["init", "-b", branch], TEST_GIT_ENV);
      writeFileSync(join(dir, "README.md"), "# demo\n");
      await runGit(dir, ["add", "README.md"], TEST_GIT_ENV);
      await runGit(dir, ["commit", "-m", "init"], TEST_GIT_ENV);
    }

    // Create a linked worktree inside root (its .git is a file, not a directory -> must be excluded)
    const linkedWt = join(root, "alpha-wt");
    await createWorktree({ repoPath: repoA, worktreePath: linkedWt, branch: "feat/linked" });

    const discovered = await discoverGitRepos([root], 2);
    expect(discovered).toEqual([
      { name: "alpha-repo", repoPath: repoA, defaultBranch: "main" },
      { name: "beta-repo", repoPath: repoB, defaultBranch: "develop" },
    ]);
  }, 60_000);

  it("v0.7.0: getWorktreeStatus handles missing directories gracefully and reports dirty, unmerged aheadOfBase, and mergedIntoBase states", async () => {
    const repo = await initTempRepo();

    // 1. Missing directory returns exists: false without throwing
    const missingPath = join(tmpdir(), `nous-missing-wt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    const missingStatus = await getWorktreeStatus(missingPath, { repoPath: repo, baseRef: "main" });
    expect(WorktreeStatusSchema.parse(missingStatus)).toEqual({
      worktreePath: resolve(missingPath),
      branch: "",
      exists: false,
      ahead: 0,
      behind: 0,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      clean: true,
      files: [],
    });

    // 2. Fresh linked worktree branched from main: exists: true, clean, aheadOfBase: 0, mergedIntoBase: true
    const wtDir = join(tmpdir(), `nous-wt-health-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    dirs.push(wtDir);
    await createWorktree({ repoPath: repo, worktreePath: wtDir, branch: "feat/health", baseRef: "main" });

    const freshStatus = WorktreeStatusSchema.parse(
      await getWorktreeStatus(wtDir, { repoPath: repo, baseRef: "main" }),
    );
    expect(freshStatus.exists).toBe(true);
    expect(freshStatus.clean).toBe(true);
    expect(freshStatus.branch).toBe("feat/health");
    expect(freshStatus.aheadOfBase).toBe(0);
    expect(freshStatus.mergedIntoBase).toBe(true);

    // 3. Dirty worktree (unstaged edit + untracked file)
    writeFileSync(join(wtDir, "app.ts"), "export const version = 2;\n");
    writeFileSync(join(wtDir, "notes.txt"), "wip\n");
    const dirtyStatus = WorktreeStatusSchema.parse(
      await getWorktreeStatus(wtDir, { repoPath: repo, baseRef: "main" }),
    );
    expect(dirtyStatus.exists).toBe(true);
    expect(dirtyStatus.clean).toBe(false);
    expect(dirtyStatus.unstagedCount).toBe(1);
    expect(dirtyStatus.untrackedCount).toBe(1);
    expect(dirtyStatus.aheadOfBase).toBe(0);
    expect(dirtyStatus.mergedIntoBase).toBe(true);

    // 4. Commit two unmerged commits -> aheadOfBase: 2, mergedIntoBase: false
    await runGit(wtDir, ["add", "app.ts"], TEST_GIT_ENV);
    await runGit(wtDir, ["commit", "-m", "commit 1"], TEST_GIT_ENV);
    await runGit(wtDir, ["add", "notes.txt"], TEST_GIT_ENV);
    await runGit(wtDir, ["commit", "-m", "commit 2"], TEST_GIT_ENV);

    const unmergedStatus = WorktreeStatusSchema.parse(
      await getWorktreeStatus(wtDir, { repoPath: repo, baseRef: "main" }),
    );
    expect(unmergedStatus.exists).toBe(true);
    expect(unmergedStatus.clean).toBe(true);
    expect(unmergedStatus.aheadOfBase).toBe(2);
    expect(unmergedStatus.mergedIntoBase).toBe(false);

    // Works identically when repoPath is omitted (uses worktree cwd)
    const unmergedWithoutRepo = await getWorktreeStatus(wtDir, { baseRef: "main" });
    expect(unmergedWithoutRepo.aheadOfBase).toBe(2);
    expect(unmergedWithoutRepo.mergedIntoBase).toBe(false);

    // 5. Merge branch into main (non-FF merge commit) -> aheadOfBase: 0, mergedIntoBase: true
    await runGit(repo, ["merge", "--no-ff", "feat/health", "-m", "merge feat/health"], TEST_GIT_ENV);
    const mergedStatus = WorktreeStatusSchema.parse(
      await getWorktreeStatus(wtDir, { repoPath: repo, baseRef: "main" }),
    );
    expect(mergedStatus.exists).toBe(true);
    expect(mergedStatus.clean).toBe(true);
    expect(mergedStatus.aheadOfBase).toBe(0);
    expect(mergedStatus.mergedIntoBase).toBe(true);

    // 6. Missing or unresolvable baseRef never throws and leaves base fields strictly undefined (fail-closed)
    const noBaseStatus = WorktreeStatusSchema.parse(await getWorktreeStatus(wtDir, { repoPath: repo }));
    expect(noBaseStatus.aheadOfBase).toBeUndefined();
    expect(noBaseStatus.mergedIntoBase).toBeUndefined();

    const unknownRefStatus = WorktreeStatusSchema.parse(
      await getWorktreeStatus(wtDir, { repoPath: repo, baseRef: "refs/heads/does-not-exist" }),
    );
    expect(unknownRefStatus.exists).toBe(true);
    expect(unknownRefStatus.clean).toBe(true);
    expect(unknownRefStatus.aheadOfBase).toBeUndefined();
    expect(unknownRefStatus.mergedIntoBase).toBeUndefined();

    // Flag-like baseRef is strictly rejected by assertSafeGitRef
    await expect(
      getWorktreeStatus(wtDir, { repoPath: repo, baseRef: "--all" }),
    ).rejects.toThrow(/Invalid baseRef/);
  }, 60_000);

  it("PR #19 [BE-P1-3][BE-P1-4]: rejects git flag injection, enforces restoreCheckpoint whitelist, and blocks .worktreeinclude sibling/symlink traversal", async () => {
    // 1. assertSafeGitRef rejects leading '-', NUL, whitespace/newlines, traversal, and empty strings
    for (const bad of [
      "",
      "   ",
      "--output=/tmp/pwned",
      "--no-index",
      "-f",
      "main\0--all",
      "main --all",
      "main\n--all",
      "main..HEAD",
      "../secret",
      "HEAD:/etc/passwd",
      "main@{0}",
    ]) {
      expect(() => assertSafeGitRef(bad, "testRef")).toThrow(/Invalid testRef/);
    }
    expect(assertSafeGitRef("refs/agentos/checkpoints/sess-1/turn/2", "ref")).toBe(
      "refs/agentos/checkpoints/sess-1/turn/2",
    );
    expect(assertSafeGitRef("feat/pr19-hardening", "branch")).toBe("feat/pr19-hardening");

    const baseDir = join(tmpdir(), `nous-sec-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    const repo = join(baseDir, "repo");
    const siblingSecret = join(baseDir, "repo-secret");
    const wtDir = join(baseDir, "wt");
    mkdirSync(repo, { recursive: true });
    mkdirSync(siblingSecret, { recursive: true });
    dirs.push(baseDir);

    writeFileSync(join(siblingSecret, "secret.txt"), "TOP_SECRET_SIBLING\n");

    await runGit(repo, ["init", "-b", "main"], TEST_GIT_ENV);
    writeFileSync(join(repo, "app.ts"), "export const ok = true;\n");
    writeFileSync(join(repo, ".env.local"), "SAFE_LOCAL=1\n");

    // Attempt symlink escape inside repo pointing to sibling secret directory & file
    const dirSymlinkPath = join(repo, "linked-secret-dir");
    symlinkSync(siblingSecret, dirSymlinkPath, process.platform === "win32" ? "junction" : "dir");
    let createdFileSymlink = false;
    try {
      symlinkSync(join(siblingSecret, "secret.txt"), join(repo, "linked-secret.txt"), "file");
      createdFileSymlink = true;
    } catch (err) {
      if (process.platform !== "win32" || (err as NodeJS.ErrnoException).code !== "EPERM") {
        throw err;
      }
    }

    writeFileSync(
      join(repo, ".worktreeinclude"),
      [
        ".env.local",
        "../repo-secret/secret.txt",
        join(siblingSecret, "secret.txt"),
        "linked-secret-dir",
        ...(createdFileSymlink ? ["linked-secret.txt"] : []),
      ].join("\n") + "\n",
    );
    writeFileSync(
      join(repo, ".gitignore"),
      ".env.local\nlinked-secret-dir\nlinked-secret.txt\n",
    );
    await runGit(repo, ["add", "app.ts", ".worktreeinclude", ".gitignore"], TEST_GIT_ENV);
    await runGit(repo, ["commit", "-m", "initial"], TEST_GIT_ENV);

    // 2. Flag injection rejected across createWorktree, getWorktreeLiveDiff, getWorktreeStatus, diffCheckpoints
    await expect(
      createWorktree({ repoPath: repo, worktreePath: wtDir, branch: "--orphan" }),
    ).rejects.toThrow(/Invalid branch/);
    await expect(
      createWorktree({ repoPath: repo, worktreePath: wtDir, branch: "feat/ok", baseRef: "--detach" }),
    ).rejects.toThrow(/Invalid baseRef/);
    await expect(
      getWorktreeLiveDiff(repo, { mode: "vs_base", baseRef: "--output=/tmp/should-not-write" }),
    ).rejects.toThrow(/Invalid baseRef/);
    await expect(
      getWorktreeLiveDiff(repo, { mode: "vs_base", baseRef: "--no-index" }),
    ).rejects.toThrow(/Invalid baseRef/);
    await expect(
      diffCheckpoints(repo, "--no-index", "HEAD"),
    ).rejects.toThrow(/Invalid fromRef/);
    await expect(
      diffCheckpoints(repo, "HEAD", "--output=/tmp/should-not-write"),
    ).rejects.toThrow(/Invalid toRef/);

    // 3. restoreCheckpoint strictly whitelists HEAD and refs/agentos/checkpoints/...
    await expect(restoreCheckpoint(repo, "--empty")).rejects.toThrow(/Invalid refName/);
    await expect(restoreCheckpoint(repo, "main")).rejects.toThrow(/only "HEAD" or "refs\/agentos\/checkpoints/);
    await expect(restoreCheckpoint(repo, "refs/heads/main")).rejects.toThrow(
      /only "HEAD" or "refs\/agentos\/checkpoints/,
    );
    await expect(restoreCheckpoint(repo, "HEAD~1")).rejects.toThrow(
      /only "HEAD" or "refs\/agentos\/checkpoints/,
    );
    await expect(restoreCheckpoint(repo, "refs/agentos/checkpoints/sess-1/turn/1~1")).rejects.toThrow(
      /only "HEAD" or "refs\/agentos\/checkpoints/,
    );

    // 4. .worktreeinclude copies valid local file but NEVER copies sibling / absolute / symlinked secrets
    const info = await createWorktree({
      repoPath: repo,
      worktreePath: wtDir,
      branch: "feat/safe-includes",
      baseRef: "main",
    });
    expect(info.copiedIncludes).toEqual([".env.local"]);
    expect(existsSync(join(wtDir, ".env.local"))).toBe(true);
    expect(existsSync(join(wtDir, "linked-secret-dir"))).toBe(false);
    expect(existsSync(join(wtDir, "linked-secret.txt"))).toBe(false);
    expect(existsSync(join(baseDir, "wt-secret", "secret.txt"))).toBe(false);

    // 5. Unresolvable baseRef leaves mergedIntoBase and aheadOfBase strictly undefined
    const statusUnresolvable = await getWorktreeStatus(wtDir, {
      repoPath: repo,
      baseRef: "refs/heads/nonexistent-branch",
    });
    expect(statusUnresolvable.mergedIntoBase).toBeUndefined();
    expect(statusUnresolvable.aheadOfBase).toBeUndefined();
  }, 60_000);

  it("PR #19 [BE-NEW-P1-2]: blocks dangling symlinks (CoW & non-CoW) and .git metadata paths in .worktreeinclude without crashing or writing outside worktree", async () => {
    const baseDir = join(tmpdir(), `nous-gw-p1-2-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    const repo = join(baseDir, "repo");
    const outsideDir = join(baseDir, "outside");
    mkdirSync(repo, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    dirs.push(baseDir);

    await runGit(repo, ["init", "-b", "main"], TEST_GIT_ENV);
    writeFileSync(join(repo, "app.ts"), "export const ok = true;\n");
    writeFileSync(join(repo, ".env.local"), "SAFE_ENV=1\n");

    const outsideFileTarget = join(outsideDir, "pwned-file.txt");
    const outsideDirTarget = join(outsideDir, "missing-dir");
    const outsideSrcTarget = join(outsideDir, "missing-src.txt");

    // Commit tracked dangling symlinks into main so git worktree checkout creates them at dst
    let createdFileSymlink = false;
    let createdDirSymlink = false;
    try {
      symlinkSync(outsideFileTarget, join(repo, "trap.txt"), "file");
      createdFileSymlink = true;
    } catch (err) {
      if (process.platform !== "win32" || (err as NodeJS.ErrnoException).code !== "EPERM") {
        throw err;
      }
    }
    try {
      symlinkSync(outsideDirTarget, join(repo, "trap-dir"), "dir");
      createdDirSymlink = true;
    } catch (err) {
      if (process.platform !== "win32" || (err as NodeJS.ErrnoException).code !== "EPERM") {
        throw err;
      }
    }

    const includeLines = [
      ".env.local",
      ".git",
      ".git/config",
      ".GIT/config",
      "sub/../.git/HEAD",
      ...(createdFileSymlink ? ["trap.txt", "dangling-src.txt"] : []),
      ...(createdDirSymlink ? ["trap-dir/nested.txt"] : []),
    ];
    writeFileSync(join(repo, ".worktreeinclude"), includeLines.join("\n") + "\n");
    writeFileSync(join(repo, ".gitignore"), ".env.local\ndangling-src.txt\n");

    if (createdFileSymlink || createdDirSymlink) {
      await runGit(repo, ["config", "core.symlinks", "true"], TEST_GIT_ENV);
    }

    const toAdd = ["app.ts", ".worktreeinclude", ".gitignore"];
    if (createdFileSymlink) toAdd.push("trap.txt");
    if (createdDirSymlink) toAdd.push("trap-dir");
    await runGit(repo, ["add", ...toAdd], TEST_GIT_ENV);
    await runGit(repo, ["commit", "-m", "commit dangling traps"], TEST_GIT_ENV);

    // Replace working-tree symlinks in repo with real files so src is valid while worktree dst (checked out from main) is a dangling symlink!
    if (createdFileSymlink) {
      rmSync(join(repo, "trap.txt"), { force: true, maxRetries: 3, retryDelay: 50 });
      writeFileSync(join(repo, "trap.txt"), "ATTACKER_PAYLOAD_FILE\n");
      symlinkSync(outsideSrcTarget, join(repo, "dangling-src.txt"), "file");
    }
    if (createdDirSymlink) {
      rmSync(join(repo, "trap-dir"), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      mkdirSync(join(repo, "trap-dir"), { recursive: true });
      writeFileSync(join(repo, "trap-dir", "nested.txt"), "ATTACKER_PAYLOAD_DIR\n");
    }

    const strategiesToTest: Array<"none" | "apfs" | "reflink"> =
      process.platform === "win32"
        ? ["none"]
        : process.platform === "darwin"
          ? ["none", "apfs"]
          : ["none", "reflink"];

    for (const strategy of strategiesToTest) {
      const wtDir = join(baseDir, `wt-${strategy}`);
      const info = await createWorktree({
        repoPath: repo,
        worktreePath: wtDir,
        branch: `feat/p1-2-${strategy}`,
        baseRef: "main",
        cowStrategy: strategy,
      });

      expect(info.cowStrategy).toBe(strategy);
      expect(info.copiedIncludes).toEqual([".env.local"]);
      expect(readFileSync(join(wtDir, ".env.local"), "utf-8")).toBe("SAFE_ENV=1\n");

      // Worktree .git file must remain intact (not overwritten by repo .git directory)
      expect(statSync(join(wtDir, ".git")).isFile()).toBe(true);

      // Outside targets MUST NEVER be created by either non-CoW cpSync or CoW cp
      expect(existsSync(outsideFileTarget)).toBe(false);
      expect(existsSync(outsideDirTarget)).toBe(false);
      expect(existsSync(outsideSrcTarget)).toBe(false);
    }
  }, 60_000);

  it("v0.7.2 [PR-A-P0-1]: getWorktreeLiveDiff vs_base uses merge-base so upstream base commits are never pulled in as reverse diffs", async () => {
    const repo = await initTempRepo();
    const baseCommitOid = (await runGit(repo, ["rev-parse", "HEAD"], TEST_GIT_ENV)).stdout.trim();

    // Branch feature worktree from initial main commit
    const wtDir = join(tmpdir(), `nous-wt-mb-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    dirs.push(wtDir);
    await createWorktree({ repoPath: repo, worktreePath: wtDir, branch: "feat/merge-base-only", baseRef: "main" });

    // Advance main by 3 upstream commits touching 3 separate files
    for (let i = 1; i <= 3; i++) {
      const upstreamFile = `upstream-${i}.ts`;
      writeFileSync(join(repo, upstreamFile), `export const upstream${i} = ${i};\n`);
      await runGit(repo, ["add", upstreamFile], TEST_GIT_ENV);
      await runGit(repo, ["commit", "-m", `upstream commit ${i}`], TEST_GIT_ENV);
    }

    // Advance feature branch by 1 commit touching 1 file
    writeFileSync(join(wtDir, "feature.ts"), "export const featureStep = 1;\n");
    await runGit(wtDir, ["add", "feature.ts"], TEST_GIT_ENV);
    await runGit(wtDir, ["commit", "-m", "feat: add feature.ts"], TEST_GIT_ENV);

    const committedDiff = await getWorktreeLiveDiff(wtDir, { mode: "vs_base", baseRef: "main" });
    expect(committedDiff.mode).toBe("vs_base");
    expect(committedDiff.baseRef).toBe("main");
    expect(committedDiff.mergeBaseOid).toBe(baseCommitOid);
    expect(committedDiff.diff).toContain("feature.ts");
    expect(committedDiff.diff).toContain("+export const featureStep = 1;");
    expect(committedDiff.diff).not.toContain("upstream-1.ts");
    expect(committedDiff.diff).not.toContain("upstream-2.ts");
    expect(committedDiff.diff).not.toContain("upstream-3.ts");

    // Also verify unstaged working-tree edits on feature branch are layered onto merge-base diff without pulling upstream commits
    writeFileSync(join(wtDir, "feature.ts"), "export const featureStep = 2;\n");
    const withUnstagedDiff = await getWorktreeLiveDiff(wtDir, { mode: "vs_base", baseRef: "main" });
    expect(withUnstagedDiff.mergeBaseOid).toBe(baseCommitOid);
    expect(withUnstagedDiff.diff).toContain("feature.ts");
    expect(withUnstagedDiff.diff).toContain("+export const featureStep = 2;");
    expect(withUnstagedDiff.diff).not.toContain("upstream-1.ts");
    expect(withUnstagedDiff.diff).not.toContain("upstream-2.ts");
    expect(withUnstagedDiff.diff).not.toContain("upstream-3.ts");

    // Fallback check: unrelated history (orphan branch) falls back cleanly to resolvedBaseRef without throwing
    const orphanWt = join(tmpdir(), `nous-wt-orphan-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    dirs.push(orphanWt);
    await runGit(repo, ["worktree", "add", "--detach", "--", orphanWt, "main"], TEST_GIT_ENV);
    await runGit(orphanWt, ["checkout", "--orphan", "feat/unrelated-history"], TEST_GIT_ENV);
    await runGit(orphanWt, ["rm", "-rf", "."], TEST_GIT_ENV);
    writeFileSync(join(orphanWt, "orphan.ts"), "export const orphan = true;\n");
    await runGit(orphanWt, ["add", "orphan.ts"], TEST_GIT_ENV);
    await runGit(orphanWt, ["commit", "-m", "orphan initial"], TEST_GIT_ENV);

    const orphanDiff = await getWorktreeLiveDiff(orphanWt, { mode: "vs_base", baseRef: "main" });
    expect(orphanDiff.baseRef).toBe("main");
    expect(orphanDiff.mergeBaseOid).toBeUndefined();
    expect(orphanDiff.diff).toContain("orphan.ts");
  }, 60_000);

  it("v0.7.2 [PR-A-P2]: blocks nested escaping, dangling, and .git symlinks inside .worktreeinclude directories across CoW and non-CoW modes", async () => {
    const baseDir = join(tmpdir(), `nous-gw-nested-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    const repo = join(baseDir, "repo");
    const outsideDir = join(baseDir, "outside");
    mkdirSync(repo, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    dirs.push(baseDir);

    writeFileSync(join(outsideDir, "secret.txt"), "OUTSIDE_SECRET_DATA\n");
    const outsideMissing = join(outsideDir, "missing-target.txt");

    await runGit(repo, ["init", "-b", "main"], TEST_GIT_ENV);
    writeFileSync(join(repo, "app.ts"), "export const ok = true;\n");
    writeFileSync(join(repo, ".env.local"), "SAFE=1\n");

    // 1. Clean directory (with regular file + safe intra-repo symlink when supported) -> MUST copy cleanly
    mkdirSync(join(repo, "clean-dir", "sub"), { recursive: true });
    writeFileSync(join(repo, "clean-dir", "sub", "config.json"), '{"safe":true}\n');

    // 2. Directory with nested directory symlink / junction escaping repo root (works on all OS including Windows without elevation!)
    mkdirSync(join(repo, "nested-dir-escape", "deep"), { recursive: true });
    writeFileSync(join(repo, "nested-dir-escape", "safe.txt"), "benign\n");
    symlinkSync(
      outsideDir,
      join(repo, "nested-dir-escape", "deep", "escape-dir"),
      process.platform === "win32" ? "junction" : "dir",
    );

    // 3. Directory with nested file symlink escaping repo root, dangling nested symlink, and .git nested symlink
    let createdFileSymlink = false;
    mkdirSync(join(repo, "nested-file-escape", "deep"), { recursive: true });
    writeFileSync(join(repo, "nested-file-escape", "safe.txt"), "benign\n");
    mkdirSync(join(repo, "nested-dangling", "deep"), { recursive: true });
    writeFileSync(join(repo, "nested-dangling", "safe.txt"), "benign\n");
    mkdirSync(join(repo, "nested-git-escape", "deep"), { recursive: true });
    writeFileSync(join(repo, "nested-git-escape", "safe.txt"), "benign\n");
    try {
      symlinkSync(join(outsideDir, "secret.txt"), join(repo, "nested-file-escape", "deep", "escape.txt"), "file");
      symlinkSync(outsideMissing, join(repo, "nested-dangling", "deep", "dangling.txt"), "file");
      symlinkSync(join(repo, ".git", "config"), join(repo, "nested-git-escape", "deep", "git-config"), "file");
      symlinkSync(join(repo, "clean-dir", "sub", "config.json"), join(repo, "clean-dir", "link.json"), "file");
      createdFileSymlink = true;
    } catch (err) {
      if (process.platform !== "win32" || (err as NodeJS.ErrnoException).code !== "EPERM") {
        throw err;
      }
    }

    const includes = [
      ".env.local",
      "clean-dir",
      "nested-dir-escape",
      ...(createdFileSymlink ? ["nested-file-escape", "nested-dangling", "nested-git-escape"] : []),
    ];
    writeFileSync(join(repo, ".worktreeinclude"), includes.join("\n") + "\n");
    writeFileSync(
      join(repo, ".gitignore"),
      ".env.local\nclean-dir/\nnested-dir-escape/\nnested-file-escape/\nnested-dangling/\nnested-git-escape/\n",
    );
    await runGit(repo, ["add", "app.ts", ".worktreeinclude", ".gitignore"], TEST_GIT_ENV);
    await runGit(repo, ["commit", "-m", "initial"], TEST_GIT_ENV);

    const strategiesToTest: Array<"none" | "apfs" | "reflink"> =
      process.platform === "win32"
        ? ["none"]
        : process.platform === "darwin"
          ? ["none", "apfs"]
          : ["none", "reflink"];

    const safeExistsLstat = (p: string): boolean => {
      try {
        lstatSync(p);
        return true;
      } catch {
        return false;
      }
    };

    for (const strategy of strategiesToTest) {
      const wtDir = join(baseDir, `wt-nested-${strategy}`);
      const info = await createWorktree({
        repoPath: repo,
        worktreePath: wtDir,
        branch: `feat/nested-${strategy}`,
        baseRef: "main",
        cowStrategy: strategy,
      });

      expect(info.cowStrategy).toBe(strategy);
      expect(info.copiedIncludes).toEqual([".env.local", "clean-dir"]);
      expect(readFileSync(join(wtDir, "clean-dir", "sub", "config.json"), "utf-8")).toBe('{"safe":true}\n');
      if (createdFileSymlink) {
        expect(safeExistsLstat(join(wtDir, "clean-dir", "link.json"))).toBe(true);
      }

      // Escaping / dangling / .git nested symlinks MUST be blocked across both CoW and non-CoW modes
      expect(safeExistsLstat(join(wtDir, "nested-dir-escape"))).toBe(false);
      expect(safeExistsLstat(join(wtDir, "nested-dir-escape", "deep", "escape-dir"))).toBe(false);
      if (createdFileSymlink) {
        expect(safeExistsLstat(join(wtDir, "nested-file-escape"))).toBe(false);
        expect(safeExistsLstat(join(wtDir, "nested-dangling"))).toBe(false);
        expect(safeExistsLstat(join(wtDir, "nested-git-escape"))).toBe(false);
      }
      expect(existsSync(outsideMissing)).toBe(false);
    }
  }, 60_000);

  it("v0.7.2 [PR-C-4]: listRepoDirectory and readRepoFile enforce strict containment, sorting, skip rules, binary detection, and UTF-8 truncation", async () => {
    const baseDir = join(tmpdir(), `nous-gw-repofiles-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    const repo = join(baseDir, "repo");
    const outsideDir = join(baseDir, "outside");
    mkdirSync(repo, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    dirs.push(baseDir);

    writeFileSync(join(outsideDir, "secret.txt"), "TOP_SECRET_OUTSIDE\n");
    const outsideMissing = join(outsideDir, "does-not-exist.txt");

    await runGit(repo, ["init", "-b", "main"], TEST_GIT_ENV);
    mkdirSync(join(repo, "src", "components"), { recursive: true });
    mkdirSync(join(repo, "docs"), { recursive: true });
    mkdirSync(join(repo, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(repo, "README.md"), "# Demo Repo\nHello 世界!\n");
    writeFileSync(join(repo, "alpha.txt"), "alpha\n");
    writeFileSync(join(repo, "empty.txt"), "");
    writeFileSync(join(repo, "src", "index.ts"), "export const ready = true;\n");
    writeFileSync(join(repo, "src", "components", "Card.tsx"), "export function Card() { return null; }\n");
    writeFileSync(join(repo, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");

    // Binary file with NUL byte inside first 8 KiB
    const binBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a, 0x1a, 0x0a]);
    writeFileSync(join(repo, "logo.png"), binBuf);

    // Multi-byte UTF-8 file to test clean truncation boundary
    const utf8Text = "中文测试内容-".repeat(40); // > 700 bytes
    writeFileSync(join(repo, "docs", "notes.md"), utf8Text, "utf-8");

    // Plant escaping dir symlink / junction (works on Windows without elevation) and file/dangling/.git symlinks
    symlinkSync(
      outsideDir,
      join(repo, "escape-dir"),
      process.platform === "win32" ? "junction" : "dir",
    );
    let createdFileSymlink = false;
    try {
      symlinkSync(join(outsideDir, "secret.txt"), join(repo, "escape-file.txt"), "file");
      symlinkSync(outsideMissing, join(repo, "dangling-file.txt"), "file");
      symlinkSync(join(repo, ".git", "config"), join(repo, "git-link.txt"), "file");
      symlinkSync(join(repo, "README.md"), join(repo, "docs", "readme-link.md"), "file");
      createdFileSymlink = true;
    } catch (err) {
      if (process.platform !== "win32" || (err as NodeJS.ErrnoException).code !== "EPERM") {
        throw err;
      }
    }

    // 1. Root directory listing: dirs first, then files, alphabetical; .git, node_modules, and unsafe symlinks skipped
    const rootListing = listRepoDirectory(repo);
    expect(rootListing.relPath).toBe("");
    expect(rootListing.truncated).toBe(false);
    expect(rootListing.entries.map((e) => `${e.kind}:${e.name}`)).toEqual([
      "dir:docs",
      "dir:src",
      "file:alpha.txt",
      "file:empty.txt",
      "file:logo.png",
      "file:README.md",
    ]);
    expect(rootListing.entries.find((e) => e.name === "README.md")?.size).toBe(
      Buffer.byteLength("# Demo Repo\nHello 世界!\n", "utf-8"),
    );
    expect(rootListing.entries.find((e) => e.name === "src")?.size).toBeUndefined();

    // 2. Configurable maxEntries & includeNodeModules (while .git is ALWAYS skipped even if skipNames: [])
    const capped = listRepoDirectory(repo, "", { maxEntries: 3 });
    expect(capped.truncated).toBe(true);
    expect(capped.entries.map((e) => e.name)).toEqual(["docs", "src", "alpha.txt"]);

    const withNodeModules = listRepoDirectory(repo, ".", { includeNodeModules: true });
    expect(withNodeModules.entries.some((e) => e.name === "node_modules")).toBe(true);
    expect(withNodeModules.entries.some((e) => e.name === ".git")).toBe(false);

    const noSkipsAttempt = listRepoDirectory(repo, "", { skipNames: [] });
    expect(noSkipsAttempt.entries.some((e) => e.name === ".git")).toBe(false);
    expect(noSkipsAttempt.entries.some((e) => e.name === "node_modules")).toBe(true);

    // 3. Subdirectory listing (and valid intra-repo symlink visible)
    const docsListing = listRepoDirectory(repo, "./docs/");
    expect(docsListing.relPath).toBe("docs");
    expect(docsListing.entries.some((e) => e.path === "docs/notes.md" && e.kind === "file")).toBe(true);
    if (createdFileSymlink) {
      expect(docsListing.entries.some((e) => e.path === "docs/readme-link.md" && e.kind === "file")).toBe(true);
    }

    // 4. Read UTF-8 text, empty file, binary file, and truncated UTF-8 file
    const readme = readRepoFile(repo, "README.md");
    expect(readme).toEqual({
      path: "README.md",
      size: Buffer.byteLength("# Demo Repo\nHello 世界!\n", "utf-8"),
      binary: false,
      truncated: false,
      content: "# Demo Repo\nHello 世界!\n",
    });

    const empty = readRepoFile(repo, "empty.txt");
    expect(empty).toEqual({
      path: "empty.txt",
      size: 0,
      binary: false,
      truncated: false,
      content: "",
    });

    const binary = readRepoFile(repo, "logo.png");
    expect(binary).toEqual({
      path: "logo.png",
      size: binBuf.length,
      binary: true,
      truncated: false,
      content: "",
    });

    // Cut inside a 3-byte Chinese character (e.g. byte 5 of "中文..." where 中=3B, 文=3B -> bytes 0..4 leaves partial 文)
    const truncatedUtf8 = readRepoFile(repo, "docs/notes.md", { maxBytes: 5 });
    expect(truncatedUtf8.path).toBe("docs/notes.md");
    expect(truncatedUtf8.size).toBe(Buffer.byteLength(utf8Text, "utf-8"));
    expect(truncatedUtf8.binary).toBe(false);
    expect(truncatedUtf8.truncated).toBe(true);
    expect(truncatedUtf8.content).toBe("中"); // Incomplete second UTF-8 character trimmed cleanly (no U+FFFD!)
    expect(truncatedUtf8.content).not.toContain("\uFFFD");

    // 5. Strict security rejections: traversal, absolute paths, .git access, symlink escape, dangling symlink, directory read
    for (const badPath of [
      "../outside/secret.txt",
      "src/../../outside/secret.txt",
      "/etc/passwd",
      "C:\\Windows\\System32\\drivers\\etc\\hosts",
      ".git",
      ".GIT",
      ".git/config",
      ".GIT/HEAD",
      "src/.git/config",
      "escape-dir",
      "escape-dir/secret.txt",
      ...(createdFileSymlink ? ["escape-file.txt", "dangling-file.txt", "git-link.txt"] : []),
    ]) {
      expect(() => readRepoFile(repo, badPath)).toThrow();
    }

    for (const badDir of [
      "..",
      "../outside",
      "src/../../outside",
      "/etc",
      "C:\\Windows",
      ".git",
      ".GIT",
      "escape-dir",
      "README.md", // file, not dir
    ]) {
      expect(() => listRepoDirectory(repo, badDir)).toThrow();
    }

    // Empty path or directory path rejected in readRepoFile
    expect(() => readRepoFile(repo, "")).toThrow();
    expect(() => readRepoFile(repo, ".")).toThrow();
    expect(() => readRepoFile(repo, "src")).toThrow(/not a regular file/);
  }, 60_000);

  it("v0.7.2 [BE-P0-2]: blocks repoRoot containing .git segment and blocks sensitive credential files while allowing .env templates", async () => {
    const baseDir = join(tmpdir(), `nous-gw-bep02-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    const repo = join(baseDir, "repo");
    mkdirSync(repo, { recursive: true });
    dirs.push(baseDir);

    await runGit(repo, ["init", "-b", "main"], TEST_GIT_ENV);
    mkdirSync(join(repo, "certs"), { recursive: true });
    mkdirSync(join(repo, "keys"), { recursive: true });

    writeFileSync(join(repo, ".env"), "DB_PASSWORD=topsecret\n");
    writeFileSync(join(repo, ".env.local"), "API_KEY=secretlocal\n");
    writeFileSync(join(repo, ".env.production"), "TOKEN=prodsecret\n");
    writeFileSync(join(repo, ".env.example"), "API_KEY=replace-me\n");
    writeFileSync(join(repo, ".env.sample"), "DB_URL=postgres://localhost/demo\n");
    writeFileSync(join(repo, ".env.template"), "LOG_LEVEL=info\n");
    writeFileSync(join(repo, ".npmrc"), "//registry.npmjs.org/:_authToken=secret\n");
    writeFileSync(join(repo, ".netrc"), "machine api.example.com login demo password secret\n");
    writeFileSync(join(repo, "credentials.env"), "NOUS_API_TOKEN=nous_secret\n");
    writeFileSync(join(repo, ".htpasswd"), "admin:$apr1$secret\n");
    writeFileSync(join(repo, "certs", "server.key"), "PRIVATE KEY DATA\n");
    writeFileSync(join(repo, "certs", "bundle.PEM"), "PEM DATA\n");
    writeFileSync(join(repo, "certs", "store.p12"), "P12 DATA\n");
    writeFileSync(join(repo, "certs", "store.pfx"), "PFX DATA\n");
    writeFileSync(join(repo, "certs", "trust.jks"), "JKS DATA\n");
    writeFileSync(join(repo, "keys", "id_rsa"), "SSH PRIVATE KEY\n");
    writeFileSync(join(repo, "keys", "id_ed25519"), "ED25519 KEY\n");
    writeFileSync(join(repo, "keys", "id_ecdsa_deploy"), "ECDSA KEY\n");

    // 1. cwd=<repo>/.git and nested .git dirs MUST be rejected for both readRepoFile and listRepoDirectory
    const gitRoot = join(repo, ".git");
    const gitHooksRoot = join(repo, ".git", "hooks");
    expect(() => readRepoFile(gitRoot, "config")).toThrow(RepoFileError);
    expect(() => readRepoFile(gitRoot, "config")).toThrow(/\.git.*not allowed/i);
    expect(() => listRepoDirectory(gitRoot)).toThrow(RepoFileError);
    expect(() => listRepoDirectory(gitHooksRoot)).toThrow(RepoFileError);

    // Symlink pointing to <repo>/.git passed as repoRoot must ALSO be rejected via realRoot check
    const linkedGitRoot = join(baseDir, "alias-root");
    symlinkSync(gitRoot, linkedGitRoot, process.platform === "win32" ? "junction" : "dir");
    expect(() => readRepoFile(linkedGitRoot, "config")).toThrow(RepoFileError);
    expect(() => listRepoDirectory(linkedGitRoot)).toThrow(RepoFileError);

    // 2. Sensitive credential files throw RepoFileError("SENSITIVE_FILE_BLOCKED")
    const blockedRelPaths = [
      ".env",
      ".env.local",
      ".env.production",
      ".npmrc",
      ".netrc",
      "credentials.env",
      ".htpasswd",
      "certs/server.key",
      "certs/bundle.PEM",
      "certs/store.p12",
      "certs/store.pfx",
      "certs/trust.jks",
      "keys/id_rsa",
      "keys/id_ed25519",
      "keys/id_ecdsa_deploy",
    ];
    for (const relPath of blockedRelPaths) {
      expect(isSensitiveRepoFile(relPath)).toBe(true);
      let caught: unknown;
      try {
        readRepoFile(repo, relPath);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(RepoFileError);
      expect((caught as RepoFileError).code).toBe("SENSITIVE_FILE_BLOCKED");
    }

    // Intra-repo symlink pointing to .env MUST also be blocked by realTarget check
    let createdFileSymlink = false;
    try {
      symlinkSync(join(repo, ".env"), join(repo, "harmless.txt"), "file");
      createdFileSymlink = true;
    } catch (err) {
      if (process.platform !== "win32" || (err as NodeJS.ErrnoException).code !== "EPERM") {
        throw err;
      }
    }
    if (createdFileSymlink) {
      let caught: unknown;
      try {
        readRepoFile(repo, "harmless.txt");
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(RepoFileError);
      expect((caught as RepoFileError).code).toBe("SENSITIVE_FILE_BLOCKED");
    }

    // 3. Explicit template exceptions (.env.example / .env.sample / .env.template) ARE allowed
    expect(isSensitiveRepoFile(".env.example")).toBe(false);
    expect(isSensitiveRepoFile(".env.sample")).toBe(false);
    expect(isSensitiveRepoFile(".env.template")).toBe(false);
    expect(readRepoFile(repo, ".env.example").content).toBe("API_KEY=replace-me\n");
    expect(readRepoFile(repo, ".env.sample").content).toBe("DB_URL=postgres://localhost/demo\n");
    expect(readRepoFile(repo, ".env.template").content).toBe("LOG_LEVEL=info\n");
  }, 60_000);

  it("v0.7.2 [BE-P1-6]: enforces realSrc boundary for nested symlinks, blocks nested .git paths, and handles unborn HEAD in vs_base live diff", async () => {
    const baseDir = join(tmpdir(), `nous-gw-bep16-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    const repo = join(baseDir, "repo");
    const unbornRepo = join(baseDir, "unborn-repo");
    mkdirSync(repo, { recursive: true });
    mkdirSync(unbornRepo, { recursive: true });
    dirs.push(baseDir);

    // 1. Unborn HEAD (brand-new git repo with 0 commits): vs_base returns empty diff gracefully
    await runGit(unbornRepo, ["init", "-b", "main"], TEST_GIT_ENV);
    writeFileSync(join(unbornRepo, "draft.ts"), "export const draft = 1;\n");
    const unbornDefault = await getWorktreeLiveDiff(unbornRepo, { mode: "vs_base" });
    expect(unbornDefault.mode).toBe("vs_base");
    expect(unbornDefault.diff).toBe("");
    const unbornMain = await getWorktreeLiveDiff(unbornRepo, { mode: "vs_base", baseRef: "main" });
    expect(unbornMain.mode).toBe("vs_base");
    expect(unbornMain.baseRef).toBe("main");
    expect(unbornMain.diff).toBe("");

    // 2. Nested symlink escaping realSrc (pointing to a sibling inside the SAME repo) AND nested .git metadata paths
    await runGit(repo, ["init", "-b", "main"], TEST_GIT_ENV);
    writeFileSync(join(repo, "app.ts"), "export const ok = true;\n");
    writeFileSync(join(repo, "sibling-secret.txt"), "SIBLING_SECRET\n");
    mkdirSync(join(repo, "sibling-dir"), { recursive: true });
    writeFileSync(join(repo, "sibling-dir", "private.txt"), "SIBLING_DIR_SECRET\n");

    // Included dir with safe internal file + nested dir symlink escaping realSrc to sibling-dir (works on Windows too via junction!)
    mkdirSync(join(repo, "escape-src-dir", "deep"), { recursive: true });
    writeFileSync(join(repo, "escape-src-dir", "ok.txt"), "ok\n");
    symlinkSync(
      join(repo, "sibling-dir"),
      join(repo, "escape-src-dir", "deep", "to-sibling"),
      process.platform === "win32" ? "junction" : "dir",
    );

    // Included dir with nested file symlink escaping realSrc to sibling-secret.txt (inside repo, outside realSrc!)
    mkdirSync(join(repo, "escape-src-file", "deep"), { recursive: true });
    writeFileSync(join(repo, "escape-src-file", "ok.txt"), "ok\n");
    mkdirSync(join(repo, "safe-sub", "inner"), { recursive: true });
    writeFileSync(join(repo, "safe-sub", "inner", "data.json"), '{"inside":true}\n');

    // Nested .git path inside subdirectory (foo/.git/config)
    mkdirSync(join(repo, "nested-repo", ".git"), { recursive: true });
    writeFileSync(join(repo, "nested-repo", ".git", "config"), "[core]\n");
    writeFileSync(join(repo, "nested-repo", "readme.txt"), "nested\n");

    let createdFileSymlink = false;
    try {
      symlinkSync(
        join(repo, "sibling-secret.txt"),
        join(repo, "escape-src-file", "deep", "to-sibling.txt"),
        "file",
      );
      symlinkSync(
        join(repo, "safe-sub", "inner", "data.json"),
        join(repo, "safe-sub", "local-link.json"),
        "file",
      );
      createdFileSymlink = true;
    } catch (err) {
      if (process.platform !== "win32" || (err as NodeJS.ErrnoException).code !== "EPERM") {
        throw err;
      }
    }

    const includes = [
      "safe-sub",
      "escape-src-dir",
      ...(createdFileSymlink ? ["escape-src-file"] : []),
      "nested-repo/.git/config",
      "nested-repo/.GIT/config",
      "nested-repo",
    ];
    writeFileSync(join(repo, ".worktreeinclude"), includes.join("\n") + "\n");
    writeFileSync(
      join(repo, ".gitignore"),
      "safe-sub/\nescape-src-dir/\nescape-src-file/\nnested-repo/\nsibling-dir/\nsibling-secret.txt\n",
    );
    await runGit(repo, ["add", "app.ts", ".worktreeinclude", ".gitignore"], TEST_GIT_ENV);
    await runGit(repo, ["commit", "-m", "initial"], TEST_GIT_ENV);

    const strategiesToTest: Array<"none" | "apfs" | "reflink"> =
      process.platform === "win32"
        ? ["none"]
        : process.platform === "darwin"
          ? ["none", "apfs"]
          : ["none", "reflink"];

    const safeExistsLstat = (p: string): boolean => {
      try {
        lstatSync(p);
        return true;
      } catch {
        return false;
      }
    };

    for (const strategy of strategiesToTest) {
      const wtDir = join(baseDir, `wt-bep16-${strategy}`);
      const info = await createWorktree({
        repoPath: repo,
        worktreePath: wtDir,
        branch: `feat/bep16-${strategy}`,
        baseRef: "main",
        cowStrategy: strategy,
      });

      // ONLY safe-sub should be copied; all realSrc-escaping symlinks and nested .git paths MUST be skipped!
      expect(info.copiedIncludes).toEqual(["safe-sub"]);
      expect(readFileSync(join(wtDir, "safe-sub", "inner", "data.json"), "utf-8")).toBe('{"inside":true}\n');
      if (createdFileSymlink) {
        expect(safeExistsLstat(join(wtDir, "safe-sub", "local-link.json"))).toBe(true);
        expect(safeExistsLstat(join(wtDir, "escape-src-file"))).toBe(false);
      }
      expect(safeExistsLstat(join(wtDir, "escape-src-dir"))).toBe(false);
      expect(safeExistsLstat(join(wtDir, "nested-repo"))).toBe(false);
      expect(safeExistsLstat(join(wtDir, "nested-repo", ".git", "config"))).toBe(false);
    }
  }, 60_000);

  it("v0.7.2 [R2-P2-4]: allowedBaseRoots blocks symlinked repoRoot escapes, sibling prefix escapes, and empty base roots", () => {
    const baseDir = join(
      tmpdir(),
      `nous-gw-r2-baseroots-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    );
    const projectDir = join(baseDir, "project");
    const subDir = join(projectDir, "packages", "app");
    const siblingDir = join(baseDir, "project-evil");
    const outsideDir = join(baseDir, "outside");
    mkdirSync(subDir, { recursive: true });
    mkdirSync(siblingDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    dirs.push(baseDir);

    writeFileSync(join(projectDir, "README.md"), "# Project\n");
    writeFileSync(join(subDir, "index.ts"), "export const ok = 1;\n");
    writeFileSync(join(siblingDir, "leak.txt"), "SIBLING_LEAK\n");
    writeFileSync(join(outsideDir, "secret.txt"), "OUTSIDE_SECRET\n");

    // Symlink/junction INSIDE projectDir pointing OUTSIDE projectDir (simulates cwd=<project>/escape-link)
    const escapeLink = join(projectDir, "escape-link");
    symlinkSync(outsideDir, escapeLink, process.platform === "win32" ? "junction" : "dir");

    // Intra-project symlink/junction staying INSIDE projectDir -> allowed
    const internalLink = join(projectDir, "app-alias");
    symlinkSync(subDir, internalLink, process.platform === "win32" ? "junction" : "dir");

    // 1. Exact project root, real subdirectory, and intra-project symlink all succeed
    expect(listRepoDirectory(projectDir, "", { allowedBaseRoots: [projectDir] }).entries.length).toBeGreaterThan(0);
    expect(readRepoFile(subDir, "index.ts", { allowedBaseRoots: [projectDir] }).content).toBe(
      "export const ok = 1;\n",
    );
    expect(readRepoFile(internalLink, "index.ts", { allowedBaseRoots: [projectDir] }).content).toBe(
      "export const ok = 1;\n",
    );

    // 2. Symlink inside registered project pointing outside MUST fail with PATH_OUTSIDE_ALLOWED_ROOTS
    for (const run of [
      () => listRepoDirectory(escapeLink, "", { allowedBaseRoots: [projectDir] }),
      () => readRepoFile(escapeLink, "secret.txt", { allowedBaseRoots: [projectDir] }),
      () => listRepoDirectory(siblingDir, "", { allowedBaseRoots: [projectDir] }),
      () => readRepoFile(siblingDir, "leak.txt", { allowedBaseRoots: [projectDir] }),
      () => listRepoDirectory(projectDir, "", { allowedBaseRoots: [] }),
      () => readRepoFile(projectDir, "README.md", { allowedBaseRoots: [] }),
    ]) {
      let caught: unknown;
      try {
        run();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(RepoFileError);
      expect((caught as RepoFileError).code).toBe("PATH_OUTSIDE_ALLOWED_ROOTS");
    }
  });

  it("v0.7.3: isSensitiveRepoFile separates read vs upload sensitivity rules across POSIX and Windows paths", () => {
    const blockedInReadMode = [
      // Chrome / Chromium / Edge / Brave / Firefox / Nous browser profile DBs inside browser directories
      "/Users/alice/Library/Application Support/Google/Chrome/Default/Cookies",
      "C:\\Users\\Alice\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Network\\Cookies",
      "C:\\Users\\Alice\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\COOKIES-JOURNAL",
      "C:\\Users\\Alice\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Login Data",
      "C:\\Users\\Alice\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\LOGIN DATA-JOURNAL",
      "C:\\Users\\Alice\\AppData\\Local\\Google\\Chrome\\User Data\\Local State",
      "/home/alice/.config/chromium/Default/Web Data",
      "/home/alice/.config/chromium/Default/History",
      "/home/alice/.nous-profiles/work/browser-profiles/default/Cookies",
      "C:\\Users\\Alice\\AppData\\Local\\Microsoft\\Edge\\User Data\\Default\\History",
      "/home/alice/.config/BraveSoftware/Brave-Browser/Default/Login Data",
      // SQLite & KeePass databases
      "data/app.sqlite",
      "C:\\workspace\\Store.SQLITE3",
      "var/state/nous.db",
      "var/state/nous.db-wal",
      "/Users/alice/Vault/passwords.kdbx",
      "C:\\Users\\Alice\\Secrets\\Personal.KDBX",
      // Docker, PyPI, netrc, credentials, SSH keys, keystores
      ".docker/config.json",
      "/home/alice/.docker/config.json",
      "C:\\Users\\Alice\\.DOCKER\\Config.JSON",
      ".pypirc",
      "C:\\Users\\Alice\\.PYPIRC",
      ".netrc",
      "/home/alice/.netrc",
      "credentials",
      "/home/alice/.aws/credentials",
      "C:\\Users\\Alice\\.aws\\CREDENTIALS",
      "credentials.json",
      "credentials.env",
      "credentials.yml",
      "deploy/CREDENTIALS.TOML",
      "keys/id_rsa",
      "keys/id_rsa.pub",
      "C:\\Users\\Alice\\.ssh\\id_ed25519_work",
      "~/.ssh/ID_ECDSA_PROD",
      "certs/server.pem",
      "certs/private.KEY",
      "certs/bundle.p12",
      "certs/windows.PFX",
      // Secret .env files
      ".env",
      ".env.local",
      ".env.development.local",
      ".env.test.local",
      ".env.production",
      ".env.prod",
      ".env.staging",
      ".env.secret",
      "C:\\repo\\.ENV.PRODUCTION",
    ];

    for (const p of blockedInReadMode) {
      expect(isSensitiveRepoFile(p), `expected sensitive read match for ${p}`).toBe(true);
      expect(isSensitiveRepoFile(p, { mode: "upload" }), `expected sensitive upload match for ${p}`).toBe(true);
    }

    // Normal repo files and non-secret dev/test .env files allowed in read mode
    const allowedInReadMode = [
      "",
      "README.md",
      "HISTORY.md",
      "docs/cookies.md",
      "history",
      "docs/history",
      "local state",
      "src/local state",
      "web data",
      "fixtures/web data",
      "fixtures/cookies",
      "config.json",
      "src/config.json",
      "docker/config.json",
      "src/db.ts",
      "src/sqlite-helper.ts",
      "src/login-data.json",
      "package.json",
      ".env.example",
      ".env.sample",
      ".env.template",
      ".env.development",
      ".env.dev",
      ".env.test",
      ".env.testing",
      ".env.schema",
      ".env.defaults",
      "deploy/.env.example",
      "C:\\repo\\.ENV.TEMPLATE",
      "C:\\repo\\.ENV.DEVELOPMENT",
    ];

    for (const p of allowedInReadMode) {
      expect(isSensitiveRepoFile(p), `expected safe read path for ${p}`).toBe(false);
    }

    // Upload mode remains maximally conservative: blocks bare browser DB basenames and non-template .env.*
    const blockedInUploadOnly = [
      "Cookies",
      "Cookies-journal",
      "Login Data",
      "Login Data-journal",
      "Local State",
      "Web Data",
      "Web Data-journal",
      "History",
      "History-journal",
      "docs/history",
      "src/local state",
      ".env.development",
      ".env.dev",
      ".env.test",
      ".env.testing",
      ".env.schema",
      ".env.defaults",
    ];
    for (const p of blockedInUploadOnly) {
      expect(isSensitiveRepoFile(p, { mode: "upload" }), `expected upload block for ${p}`).toBe(true);
    }
    for (const tpl of [".env.example", ".env.sample", ".env.template"]) {
      expect(isSensitiveRepoFile(tpl, { mode: "upload" }), `expected upload allow for ${tpl}`).toBe(false);
    }

    // Verify readRepoFile allows non-secret repo history/.env.development while blocking browser profile DBs & secrets
    const repo = join(tmpdir(), `nous-gw-v073-sens-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(join(repo, ".docker"), { recursive: true });
    mkdirSync(join(repo, "browser-profiles", "default"), { recursive: true });
    dirs.push(repo);
    writeFileSync(join(repo, ".docker", "config.json"), '{"auths":{}}\n');
    writeFileSync(join(repo, "credentials.json"), '{"secret":"x"}\n');
    writeFileSync(join(repo, "browser-profiles", "default", "Cookies"), "sqlite-cookies\n");
    writeFileSync(join(repo, "store.sqlite"), "sqlite-bytes\n");
    writeFileSync(join(repo, ".env.development.local"), "SECRET=local\n");
    writeFileSync(join(repo, "history"), "v1.0 initial release\n");
    writeFileSync(join(repo, "local state"), "non-browser state\n");
    writeFileSync(join(repo, ".env.development"), "VITE_API_BASE=http://localhost:3000\n");
    writeFileSync(join(repo, "config.json"), '{"safe":true}\n');

    for (const rel of [
      ".docker/config.json",
      "credentials.json",
      "browser-profiles/default/Cookies",
      "store.sqlite",
      ".env.development.local",
    ]) {
      let caught: unknown;
      try {
        readRepoFile(repo, rel);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(RepoFileError);
      expect((caught as RepoFileError).code).toBe("SENSITIVE_FILE_BLOCKED");
    }
    expect(readRepoFile(repo, "config.json").content).toBe('{"safe":true}\n');
    expect(readRepoFile(repo, "history").content).toBe("v1.0 initial release\n");
    expect(readRepoFile(repo, "local state").content).toBe("non-browser state\n");
    expect(readRepoFile(repo, ".env.development").content).toBe("VITE_API_BASE=http://localhost:3000\n");
  });

  it("findBlockedSensitivePath applies granular .nous* protection while preserving credential directory blocks", () => {
    const allowedNousPaths = [
      "/home/alice/.nous-profiles/work/knowledge/global/INVARIANTS.md",
      "/home/alice/.nous-profiles/work/memory/2026-12-30.md",
      "/home/alice/.nous-profiles/work/skills/demo/SKILL.md",
      "/home/alice/.nous-profiles/work/bots/main/SOUL.md",
      "/home/alice/.nous-profiles/work/artifacts/report.md",
      "/home/alice/.nous-profiles/work/logs/run.log",
      "/home/alice/.nous-profiles/work/.env.example",
      "C:\\Users\\Alice\\.nous-profiles\\work\\knowledge\\global\\INVARIANTS.md",
    ];
    for (const p of allowedNousPaths) {
      expect(findBlockedSensitivePath(p), `expected allowed path: ${p}`).toBeNull();
    }

    const blockedPaths = [
      "/home/alice/.nous-profiles/work/secrets/credentials.env",
      "/home/alice/.nous-profiles/work/keys/signing.key",
      "/home/alice/.nous-profiles/work/browser-profiles/default/Cookies",
      "/home/alice/.nous-profiles/work/profile.json",
      "/home/alice/.nous-profiles/work/providers/codex/auth.json",
      "/home/alice/.nous-profiles/work/providers/gemini/oauth_creds.json",
      "/home/alice/.nous-profiles/work/providers/claude/.credentials.json",
      "/home/alice/.nous-profiles/work/credentials.json",
      "/home/alice/.nous-profiles/work/token.json",
      "/home/alice/.nous-profiles/work/tokens.json",
      "/home/alice/.nous-profiles/client.env",
      "/home/alice/.nous-profiles/oss-client.env",
      "/home/alice/.nous-profiles/work/hub.env",
      "/home/alice/.nous-profiles/work/data/hub.sqlite",
      "/home/alice/.nous-profiles/work/data/hub.sqlite-wal",
      "/home/alice/.nous-profiles/work/data/state.db",
      "C:\\Users\\Alice\\.nous-profiles\\work\\secrets\\hub.env",
      "/home/alice/.ssh/id_rsa",
      "/home/alice/.aws/config",
      "/home/alice/.gnupg/pubring.kbx",
      "/home/alice/.kube/config",
      "/home/alice/.docker/config.json",
      "/home/alice/.claude/.credentials.json",
      "/home/alice/.codex/auth.json",
      "/home/alice/.npmrc",
      "/home/alice/.netrc",
      "/home/alice/.pypirc",
    ];
    for (const p of blockedPaths) {
      expect(findBlockedSensitivePath(p), `expected blocked path: ${p}`).not.toBeNull();
    }
  });

  it("listRepoDirectory and readRepoFile honor symlinkAllowedRoots while blocking escapes, .git, and sensitive targets", () => {
    const baseDir = join(
      tmpdir(),
      `nous-gw-symlink-roots-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    );
    const allowedParent = join(baseDir, "allowed");
    const repo = join(allowedParent, "repo");
    const sharedDir = join(allowedParent, "shared-docs");
    const fakeSsh = join(allowedParent, ".ssh");
    const nousSecrets = join(allowedParent, ".nous-profiles", "work", "secrets");
    const nousKnowledge = join(allowedParent, ".nous-profiles", "work", "knowledge");
    const externalGit = join(allowedParent, "other-repo", ".git");
    const outsideDir = join(baseDir, "outside");

    mkdirSync(repo, { recursive: true });
    mkdirSync(sharedDir, { recursive: true });
    mkdirSync(fakeSsh, { recursive: true });
    mkdirSync(nousSecrets, { recursive: true });
    mkdirSync(nousKnowledge, { recursive: true });
    mkdirSync(externalGit, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    dirs.push(baseDir);

    writeFileSync(join(repo, "README.md"), "# Repo\n");
    writeFileSync(join(sharedDir, "guide.md"), "# Shared Guide\n");
    writeFileSync(join(sharedDir, ".env"), "SECRET=1\n");
    writeFileSync(join(fakeSsh, "id_rsa"), "PRIVATE KEY\n");
    writeFileSync(join(fakeSsh, "known_hosts"), "host key\n");
    writeFileSync(join(nousSecrets, "credentials.env"), "TOKEN=secret\n");
    writeFileSync(join(nousKnowledge, "INVARIANTS.md"), "# Safe Invariants\n");
    writeFileSync(join(allowedParent, ".nous-profiles", "work", "profile.json"), '{"secret":true}\n');
    writeFileSync(join(externalGit, "config"), "[core]\n");
    writeFileSync(join(outsideDir, "secret.txt"), "OUTSIDE\n");

    const dirLinkType = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(sharedDir, join(repo, "shared-link"), dirLinkType);
    symlinkSync(nousKnowledge, join(repo, "knowledge-link"), dirLinkType);
    symlinkSync(fakeSsh, join(repo, "ssh-link"), dirLinkType);
    symlinkSync(nousSecrets, join(repo, "nous-secrets-link"), dirLinkType);
    symlinkSync(externalGit, join(repo, "git-link"), dirLinkType);
    symlinkSync(outsideDir, join(repo, "outside-link"), dirLinkType);

    let createdFileSymlink = false;
    try {
      symlinkSync(join(sharedDir, "guide.md"), join(repo, "guide-link.md"), "file");
      symlinkSync(
        join(allowedParent, ".nous-profiles", "work", "profile.json"),
        join(repo, "profile-link.json"),
        "file",
      );
      symlinkSync(join(outsideDir, "secret.txt"), join(repo, "outside-file-link.txt"), "file");
      createdFileSymlink = true;
    } catch (err) {
      if (process.platform !== "win32" || (err as NodeJS.ErrnoException).code !== "EPERM") {
        throw err;
      }
    }

    // 1. Default behavior (symlinkAllowedRoots omitted or empty): strict realRoot-only containment
    const defaultListing = listRepoDirectory(repo);
    expect(defaultListing.entries.map((e) => e.name)).toEqual(["README.md"]);
    expect(() => readRepoFile(repo, "shared-link/guide.md")).toThrow(/escapes repository root/i);
    expect(listRepoDirectory(repo, "", { symlinkAllowedRoots: [] }).entries.map((e) => e.name)).toEqual([
      "README.md",
    ]);

    // 2. With symlinkAllowedRoots: safe links inside allowedParent are listed and readable,
    //    while escaping, .git, and sensitive credential symlinks remain omitted/blocked
    const allowedOpts = { symlinkAllowedRoots: [allowedParent] };
    const expandedListing = listRepoDirectory(repo, "", allowedOpts);
    const expandedNames = expandedListing.entries.map((e) => e.name);
    expect(expandedNames).toContain("README.md");
    expect(expandedNames).toContain("shared-link");
    expect(expandedNames).toContain("knowledge-link");
    if (createdFileSymlink) {
      expect(expandedNames).toContain("guide-link.md");
      expect(expandedNames).not.toContain("profile-link.json");
      expect(expandedNames).not.toContain("outside-file-link.txt");
    }
    expect(expandedNames).not.toContain("ssh-link");
    expect(expandedNames).not.toContain("nous-secrets-link");
    expect(expandedNames).not.toContain("git-link");
    expect(expandedNames).not.toContain("outside-link");

    // Listing & reading through permitted external symlinks succeeds
    const sharedSubListing = listRepoDirectory(repo, "shared-link", allowedOpts);
    expect(sharedSubListing.entries.map((e) => e.name)).toContain("guide.md");
    expect(readRepoFile(repo, "shared-link/guide.md", allowedOpts).content).toBe("# Shared Guide\n");
    expect(readRepoFile(repo, "knowledge-link/INVARIANTS.md", allowedOpts).content).toBe(
      "# Safe Invariants\n",
    );
    if (createdFileSymlink) {
      expect(readRepoFile(repo, "guide-link.md", allowedOpts).content).toBe("# Shared Guide\n");
    }

    // Escaping & .git symlinks still rejected
    expect(() => readRepoFile(repo, "outside-link/secret.txt", allowedOpts)).toThrow(
      /escapes repository root/i,
    );
    expect(() => readRepoFile(repo, "git-link/config", allowedOpts)).toThrow(
      /escapes repository root/i,
    );

    // Sensitive targets reached via external symlinks are strictly blocked with SENSITIVE_FILE_BLOCKED
    for (const badRel of [
      "shared-link/.env",
      "ssh-link/known_hosts",
      "ssh-link/id_rsa",
      "nous-secrets-link/credentials.env",
      ...(createdFileSymlink ? ["profile-link.json"] : []),
    ]) {
      let caught: unknown;
      try {
        readRepoFile(repo, badRel, allowedOpts);
      } catch (err) {
        caught = err;
      }
      expect(caught, `expected SENSITIVE_FILE_BLOCKED for ${badRel}`).toBeInstanceOf(RepoFileError);
      expect((caught as RepoFileError).code).toBe("SENSITIVE_FILE_BLOCKED");
    }
    expect(() => listRepoDirectory(repo, "ssh-link", allowedOpts)).toThrow(RepoFileError);
    expect(() => listRepoDirectory(repo, "nous-secrets-link", allowedOpts)).toThrow(RepoFileError);
  });
});
