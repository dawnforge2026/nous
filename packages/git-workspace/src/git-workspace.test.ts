import { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { WorktreeStatusSchema } from "@nous/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  captureCheckpoint,
  createWorktree,
  diffCheckpoints,
  discoverGitRepos,
  getWorktreeLiveDiff,
  getWorktreeStatus,
  listCheckpoints,
  listWorktrees,
  pruneCheckpoints,
  pruneCheckpointsAfter,
  removeWorktree,
  restoreCheckpoint,
  runGit,
} from "./index.js";

describe("@nous/git-workspace", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  async function initTempRepo(): Promise<string> {
    const repo = join(tmpdir(), `nous-gw-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(repo, { recursive: true });
    dirs.push(repo);

    const env = {
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@nous.local",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@nous.local",
    };
    await runGit(repo, ["init", "-b", "main"], env);
    writeFileSync(join(repo, "app.ts"), "export const version = 1;\n");
    writeFileSync(join(repo, ".worktreeinclude"), ".env.local\n");
    writeFileSync(join(repo, ".env.local"), "LOCAL_FLAG=true\n");
    writeFileSync(join(repo, ".gitignore"), ".env.local\n");
    await runGit(repo, ["add", "app.ts", ".worktreeinclude", ".gitignore"], env);
    await runGit(repo, ["commit", "-m", "initial"], env);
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
  }, 20_000);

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
  }, 20_000);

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
  }, 15_000);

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
    const env = {
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@nous.local",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@nous.local",
    };
    await runGit(wtDir, ["add", "app.ts"], env);
    await runGit(wtDir, ["commit", "-m", "feat commit"], env);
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
  }, 20_000);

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

    const env = {
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@nous.local",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@nous.local",
    };
    for (const [dir, branch] of [
      [repoA, "main"],
      [repoB, "develop"],
      [tooDeep, "main"],
      [ignoredNodeModules, "main"],
    ] as const) {
      await runGit(dir, ["init", "-b", branch], env);
      writeFileSync(join(dir, "README.md"), "# demo\n");
      await runGit(dir, ["add", "README.md"], env);
      await runGit(dir, ["commit", "-m", "init"], env);
    }

    // Create a linked worktree inside root (its .git is a file, not a directory -> must be excluded)
    const linkedWt = join(root, "alpha-wt");
    await createWorktree({ repoPath: repoA, worktreePath: linkedWt, branch: "feat/linked" });

    const discovered = await discoverGitRepos([root], 2);
    expect(discovered).toEqual([
      { name: "alpha-repo", repoPath: repoA, defaultBranch: "main" },
      { name: "beta-repo", repoPath: repoB, defaultBranch: "develop" },
    ]);
  }, 20_000);

  it("v0.7.0: getWorktreeStatus handles missing directories gracefully and reports dirty, unmerged aheadOfBase, and mergedIntoBase states", async () => {
    const repo = await initTempRepo();
    const env = {
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@nous.local",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@nous.local",
    };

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
    await runGit(wtDir, ["add", "app.ts"], env);
    await runGit(wtDir, ["commit", "-m", "commit 1"], env);
    await runGit(wtDir, ["add", "notes.txt"], env);
    await runGit(wtDir, ["commit", "-m", "commit 2"], env);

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
    await runGit(repo, ["merge", "--no-ff", "feat/health", "-m", "merge feat/health"], env);
    const mergedStatus = WorktreeStatusSchema.parse(
      await getWorktreeStatus(wtDir, { repoPath: repo, baseRef: "main" }),
    );
    expect(mergedStatus.exists).toBe(true);
    expect(mergedStatus.clean).toBe(true);
    expect(mergedStatus.aheadOfBase).toBe(0);
    expect(mergedStatus.mergedIntoBase).toBe(true);

    // 6. Non-existent baseRef or flag-like baseRef never throws and leaves base fields undefined
    const unknownRefStatus = WorktreeStatusSchema.parse(
      await getWorktreeStatus(wtDir, { repoPath: repo, baseRef: "refs/heads/does-not-exist" }),
    );
    expect(unknownRefStatus.exists).toBe(true);
    expect(unknownRefStatus.clean).toBe(true);
    expect(unknownRefStatus.aheadOfBase).toBeUndefined();
    expect(unknownRefStatus.mergedIntoBase).toBeUndefined();

    const flagRefStatus = WorktreeStatusSchema.parse(
      await getWorktreeStatus(wtDir, { repoPath: repo, baseRef: "--all" }),
    );
    expect(flagRefStatus.exists).toBe(true);
    expect(flagRefStatus.aheadOfBase).toBeUndefined();
    expect(flagRefStatus.mergedIntoBase).toBeUndefined();
  }, 20_000);
});
