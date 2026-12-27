import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  captureCheckpoint,
  cloneWorktreeCow,
  copyCheckpoints,
  createWorktree,
  listCheckpoints,
  runGit,
} from "./index.js";

const TEST_GIT_ENV = {
  GIT_AUTHOR_NAME: "Nous Test",
  GIT_AUTHOR_EMAIL: "test@nous.local",
  GIT_COMMITTER_NAME: "Nous Test",
  GIT_COMMITTER_EMAIL: "test@nous.local",
};

describe("@nous/git-workspace CoW cloning & zero-copy checkpoints (Wave 2B)", () => {
  const dirs: string[] = [];

  function mkTemp(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(dir, { recursive: true });
    dirs.push(dir);
    return dir;
  }

  async function initRepo(): Promise<string> {
    const repo = mkTemp("nous-cow-repo");
    await runGit(repo, ["init", "-b", "main"]);
    await runGit(repo, ["config", "core.autocrlf", "false"]);
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n.env.local\nbuild-cache/\n");
    writeFileSync(join(repo, ".worktreeinclude"), ".env.local\nbuild-cache\n");
    writeFileSync(join(repo, "app.ts"), "export const v = 1;\n");
    writeFileSync(join(repo, "keep.ts"), "export const keep = true;\n");
    writeFileSync(join(repo, "remove-me.ts"), "export const removeMe = true;\n");
    await runGit(
      repo,
      ["add", ".gitignore", ".worktreeinclude", "app.ts", "keep.ts", "remove-me.ts"],
      TEST_GIT_ENV,
    );
    await runGit(repo, ["commit", "-m", "init"], TEST_GIT_ENV);
    return repo;
  }

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("cloneWorktreeCow creates an independent Git worktree (never copies .git), preserves uncommitted changes via isolated GIT_INDEX_FILE, and CoW-copies .worktreeinclude safely", async () => {
    const repo = await initRepo();
    const wtRoot = mkTemp("nous-cow-wt");
    const srcWt = join(wtRoot, "src-wt");
    const dstWt = join(wtRoot, "dst-wt");

    await createWorktree({
      repoPath: repo,
      worktreePath: srcWt,
      branch: "feat/source",
    });

    // Populate ignored build-cache & .env.local in source worktree
    writeFileSync(join(srcWt, ".env.local"), "PORT=4321\n");
    mkdirSync(join(srcWt, "build-cache", "nested"), { recursive: true });
    writeFileSync(join(srcWt, "build-cache", "nested", "chunk.bin"), "cached-artifact-v1");

    // Stage one edit, leave one unstaged edit, delete one tracked file, and add one untracked file
    writeFileSync(join(srcWt, "keep.ts"), "export const keep = 'staged';\n");
    await runGit(srcWt, ["add", "keep.ts"]);
    writeFileSync(join(srcWt, "app.ts"), "export const v = 2; // unstaged\n");
    rmSync(join(srcWt, "remove-me.ts"));
    writeFileSync(join(srcWt, "untracked-note.txt"), "brand new untracked file\n");

    const sourceStagedBefore = (await runGit(srcWt, ["diff", "--cached"])).stdout;
    const sourceStatusBefore = (await runGit(srcWt, ["status", "--porcelain"])).stdout;
    const sourceGitFileBefore = readFileSync(join(srcWt, ".git"), "utf-8");

    const cloned = await cloneWorktreeCow({
      repoPath: repo,
      sourceWorktreePath: srcWt,
      targetWorktreePath: dstWt,
      branch: "fork/experiment-1",
      includeUncommitted: true,
    });

    expect(cloned.branch).toBe("fork/experiment-1");
    expect(cloned.materializedMode).toBe("working_tree");
    expect(cloned.copiedIncludes).toContain(".env.local");
    expect(cloned.copiedIncludes).toContain("build-cache");

    // CRITICAL GIT INVARIANT: target .git MUST be a brand-new gitdir pointer, NEVER copied from source!
    const dstGitFile = readFileSync(join(dstWt, ".git"), "utf-8");
    expect(dstGitFile).toMatch(/^gitdir:\s+/);
    expect(dstGitFile).not.toBe(sourceGitFileBefore);
    expect((await runGit(dstWt, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim()).toBe(
      "fork/experiment-1",
    );

    // Uncommitted edits (staged, unstaged, deleted, untracked) materialized cleanly in target
    expect(readFileSync(join(dstWt, "keep.ts"), "utf-8")).toBe("export const keep = 'staged';\n");
    expect(readFileSync(join(dstWt, "app.ts"), "utf-8")).toBe("export const v = 2; // unstaged\n");
    expect(existsSync(join(dstWt, "remove-me.ts"))).toBe(false);
    expect(readFileSync(join(dstWt, "untracked-note.txt"), "utf-8")).toBe(
      "brand new untracked file\n",
    );

    // .worktreeinclude entries copied cleanly
    expect(readFileSync(join(dstWt, ".env.local"), "utf-8")).toBe("PORT=4321\n");
    expect(readFileSync(join(dstWt, "build-cache", "nested", "chunk.bin"), "utf-8")).toBe(
      "cached-artifact-v1",
    );

    // NON-DESTRUCTIVE INVARIANT: source staging area, status, and .git pointer are 100% untouched
    expect((await runGit(srcWt, ["diff", "--cached"])).stdout).toBe(sourceStagedBefore);
    expect((await runGit(srcWt, ["status", "--porcelain"])).stdout).toBe(sourceStatusBefore);
    expect(readFileSync(join(srcWt, ".git"), "utf-8")).toBe(sourceGitFileBefore);

    // Modifying target worktree does NOT mutate source worktree
    writeFileSync(join(dstWt, "app.ts"), "export const v = 999;\n");
    expect(readFileSync(join(srcWt, "app.ts"), "utf-8")).toBe("export const v = 2; // unstaged\n");
  }, 60_000);

  it("cloneWorktreeCow materializes historical checkpointRef cleanly and respects includeUncommitted=false", async () => {
    const repo = await initRepo();
    const wtRoot = mkTemp("nous-cow-cp");
    const srcWt = join(wtRoot, "src");
    const dstHistorical = join(wtRoot, "dst-turn1");
    const dstClean = join(wtRoot, "dst-clean");

    await createWorktree({ repoPath: repo, worktreePath: srcWt, branch: "feat/turns" });

    // Turn 1 edit + checkpoint
    writeFileSync(join(srcWt, "app.ts"), "export const v = 10;\n");
    writeFileSync(join(srcWt, "turn1.txt"), "turn-1-only\n");
    const cp1 = await captureCheckpoint({
      worktreePath: srcWt,
      sessionId: "sess_src",
      turnIndex: 1,
    });

    // Turn 2 edit + checkpoint
    writeFileSync(join(srcWt, "app.ts"), "export const v = 20;\n");
    writeFileSync(join(srcWt, "turn2.txt"), "turn-2-secret\n");
    await captureCheckpoint({
      worktreePath: srcWt,
      sessionId: "sess_src",
      turnIndex: 2,
    });

    // Clone at historical Turn 1 checkpoint
    const histClone = await cloneWorktreeCow({
      sourceWorktreePath: srcWt,
      targetWorktreePath: dstHistorical,
      branch: "fork/from-turn-1",
      checkpointRef: cp1.refName,
    });

    expect(histClone.materializedMode).toBe("checkpoint");
    expect(readFileSync(join(dstHistorical, "app.ts"), "utf-8")).toBe("export const v = 10;\n");
    expect(readFileSync(join(dstHistorical, "turn1.txt"), "utf-8")).toBe("turn-1-only\n");
    expect(existsSync(join(dstHistorical, "turn2.txt"))).toBe(false);

    // Source worktree still has Turn 2 untouched!
    expect(readFileSync(join(srcWt, "app.ts"), "utf-8")).toBe("export const v = 20;\n");
    expect(readFileSync(join(srcWt, "turn2.txt"), "utf-8")).toBe("turn-2-secret\n");

    // Clone with includeUncommitted=false yields clean HEAD
    const cleanClone = await cloneWorktreeCow({
      sourceWorktreePath: srcWt,
      targetWorktreePath: dstClean,
      branch: "fork/clean-head",
      includeUncommitted: false,
    });
    expect(cleanClone.materializedMode).toBe("clean_head");
    expect(readFileSync(join(dstClean, "app.ts"), "utf-8")).toBe("export const v = 1;\n");
    expect(existsSync(join(dstClean, "turn1.txt"))).toBe(false);
    expect(existsSync(join(dstClean, "turn2.txt"))).toBe(false);
  }, 60_000);

  it("cloneWorktreeCow blocks path traversal, .git metadata entries, and escaping symlinks in .worktreeinclude", async () => {
    const repo = await initRepo();
    const outsideDir = mkTemp("nous-cow-outside");
    writeFileSync(join(outsideDir, "secret.txt"), "TOP_SECRET");

    const wtRoot = mkTemp("nous-cow-sec");
    const srcWt = join(wtRoot, "src");
    const dstWt = join(wtRoot, "dst");
    await createWorktree({ repoPath: repo, worktreePath: srcWt, branch: "feat/sec" });

    writeFileSync(join(srcWt, ".env.local"), "SAFE=1\n");
    try {
      symlinkSync(outsideDir, join(srcWt, "escape-dir"), process.platform === "win32" ? "junction" : "dir");
    } catch {
      // ignore if symlinks unavailable
    }

    writeFileSync(
      join(srcWt, ".worktreeinclude"),
      [
        ".env.local",
        ".git",
        ".git/config",
        "../outside-secret",
        "/etc/passwd",
        "escape-dir",
      ].join("\n") + "\n",
    );

    const cloned = await cloneWorktreeCow({
      repoPath: repo,
      sourceWorktreePath: srcWt,
      targetWorktreePath: dstWt,
      branch: "fork/sec-check",
      cowStrategy: "none",
    });

    expect(cloned.copiedIncludes).toEqual([".env.local"]);
    expect(readFileSync(join(dstWt, ".env.local"), "utf-8")).toBe("SAFE=1\n");
    expect(existsSync(join(dstWt, "escape-dir"))).toBe(false);
    expect(lstatSync(join(dstWt, ".git")).isFile()).toBe(true);
  }, 60_000);

  it("blocks untracked escaping directory symlink/junction under core.symlinks=false in both cloneWorktreeCow and captureCheckpoint", async () => {
    const repo = await initRepo();
    const outsideDir = mkTemp("nous-cow-junc-outside");
    writeFileSync(join(outsideDir, "leaked.txt"), "OUTSIDE_SECRET_CONTENT");

    const wtRoot = mkTemp("nous-cow-junc");
    const srcWt = join(wtRoot, "src");
    const dstWt = join(wtRoot, "dst");
    await createWorktree({ repoPath: repo, worktreePath: srcWt, branch: "feat/junc-check" });

    // Force core.symlinks=false so `git ls-files --others` descends into directory symlinks/junctions
    // across all OSes (reproducing the Windows junction escape vector deterministically on Linux/macOS too).
    await runGit(srcWt, ["config", "core.symlinks", "false"]);
    writeFileSync(join(srcWt, "safe-untracked.txt"), "safe-content\n");
    symlinkSync(
      outsideDir,
      join(srcWt, "escape-junction"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const cloned = await cloneWorktreeCow({
      repoPath: repo,
      sourceWorktreePath: srcWt,
      targetWorktreePath: dstWt,
      branch: "fork/junc-check",
      includeUncommitted: true,
      cowStrategy: "none",
    });

    expect(cloned.materializedMode).toBe("working_tree");
    expect(readFileSync(join(dstWt, "safe-untracked.txt"), "utf-8")).toBe("safe-content\n");
    expect(existsSync(join(dstWt, "escape-junction", "leaked.txt"))).toBe(false);
    expect(existsSync(join(dstWt, "escape-junction"))).toBe(false);

    const cp = await captureCheckpoint({
      worktreePath: srcWt,
      sessionId: "sess_junc_guard",
      turnIndex: 1,
    });
    const treeFiles = (await runGit(srcWt, ["ls-tree", "-r", "--name-only", cp.refName])).stdout
      .split(/\r?\n/)
      .filter(Boolean);
    expect(treeFiles).toContain("safe-untracked.txt");
    expect(treeFiles.some((f) => f.includes("escape-junction") || f.includes("leaked.txt"))).toBe(
      false,
    );
  }, 60_000);

  it("copyCheckpoints duplicates Git refs zero-copy up to upToTurn while leaving source checkpoints untouched", async () => {
    const repo = await initRepo();
    const wtRoot = mkTemp("nous-cp-copy");
    const srcWt = join(wtRoot, "src");
    await createWorktree({ repoPath: repo, worktreePath: srcWt, branch: "feat/cp" });

    writeFileSync(join(srcWt, "app.ts"), "export const v = 101;\n");
    const cp1 = await captureCheckpoint({ worktreePath: srcWt, sessionId: "sess_a", turnIndex: 1 });
    writeFileSync(join(srcWt, "app.ts"), "export const v = 102;\n");
    const cp2 = await captureCheckpoint({ worktreePath: srcWt, sessionId: "sess_a", turnIndex: 2 });
    writeFileSync(join(srcWt, "app.ts"), "export const v = 103;\n");
    const cp3 = await captureCheckpoint({ worktreePath: srcWt, sessionId: "sess_a", turnIndex: 3 });

    const copied = await copyCheckpoints(repo, "sess_a", "sess_b", 2);
    expect(copied.copiedCount).toBe(2);
    expect(copied.checkpoints.map((c) => c.turnIndex)).toEqual([1, 2]);
    // Zero-copy guarantee: exact same commitOid objects reused!
    expect(copied.checkpoints[0]!.commitOid).toBe(cp1.commitOid);
    expect(copied.checkpoints[1]!.commitOid).toBe(cp2.commitOid);

    const targetList = await listCheckpoints(repo, "sess_b");
    expect(targetList.map((c) => ({ t: c.turnIndex, oid: c.commitOid }))).toEqual([
      { t: 1, oid: cp1.commitOid },
      { t: 2, oid: cp2.commitOid },
    ]);

    // Source session still has all 3 checkpoints intact
    const sourceList = await listCheckpoints(repo, "sess_a");
    expect(sourceList.map((c) => ({ t: c.turnIndex, oid: c.commitOid }))).toEqual([
      { t: 1, oid: cp1.commitOid },
      { t: 2, oid: cp2.commitOid },
      { t: 3, oid: cp3.commitOid },
    ]);
  }, 60_000);
});
