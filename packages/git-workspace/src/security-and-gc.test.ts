import { existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  captureCheckpoint,
  createWorktree,
  diffCheckpoints,
  gcOrphanWorktrees,
  getWorktreeLiveDiff,
  listAllCheckpointSessions,
  listWorktrees,
  pruneOrphanCheckpoints,
  removeWorktree,
  runGit,
  runGitBounded,
  trimIncompleteUtf8Tail,
} from "./index.js";

async function initTempRepo(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  await runGit(dir, ["init", "-b", "main"]);
  await runGit(dir, ["config", "user.name", "Test"]);
  await runGit(dir, ["config", "user.email", "test@nous.local"]);
  writeFileSync(join(dir, "README.md"), "# repo\n", "utf-8");
  writeFileSync(join(dir, "app.ts"), "export const v = 1;\n", "utf-8");
  await runGit(dir, ["add", "."]);
  await runGit(dir, ["commit", "-m", "init"]);
}

describe("@nous/git-workspace security, bounded diff & GC", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("redacts untracked sensitive files (.env, .pem, .key, credentials.env) and blocks escaping symlinks", async () => {
    const base = join(tmpdir(), `nous-git-sec-${Date.now()}`);
    const repo = join(base, "repo");
    const outsideFile = join(base, "outside-secret.txt");
    tempDirs.push(base);

    await initTempRepo(repo);
    writeFileSync(outsideFile, "TOP_SECRET_OUTSIDE_DATA=should_never_appear\n", "utf-8");
    writeFileSync(join(repo, ".env"), "OPENAI_API_KEY=sk-super-secret-env-value\n", "utf-8");
    writeFileSync(join(repo, "server.key"), "PRIVATE_KEY_BODY_12345\n", "utf-8");
    const fakeCred = ["fixture", "cred", "abc"].join("_");
    writeFileSync(join(repo, "credentials.env"), `LOCAL_CRED=${fakeCred}\n`, "utf-8");
    writeFileSync(join(repo, "normal.txt"), "hello normal world\n", "utf-8");

    if (process.platform !== "win32") {
      symlinkSync(outsideFile, join(repo, "escape-link.txt"));
    }

    const res = await getWorktreeLiveDiff(repo, { mode: "working_tree" });
    expect(res.diff).toContain("normal.txt");
    expect(res.diff).toContain("+hello normal world");
    expect(res.diff).toContain("diff --git a/.env b/.env");
    expect(res.diff).toContain("[REDACTED: sensitive file content omitted]");
    expect(res.diff).not.toContain("sk-super-secret-env-value");
    expect(res.diff).not.toContain("PRIVATE_KEY_BODY_12345");
    expect(res.diff).not.toContain(fakeCred);
    expect(res.diff).not.toContain("TOP_SECRET_OUTSIDE_DATA");
  });

  it("streams large diffs with bounded memory and truncates CJK output without U+FFFD", async () => {
    const base = join(tmpdir(), `nous-git-bounded-${Date.now()}`);
    const repo = join(base, "repo");
    tempDirs.push(base);
    await initTempRepo(repo);

    // Write a ~250 KiB CJK file and request a tight 2049-byte cap (splits a 3-byte UTF-8 CJK char)
    const cjkLine = "中文测试数据用于验证边界截断不会产生乱码字符\n";
    writeFileSync(join(repo, "cjk.txt"), cjkLine.repeat(4000), "utf-8");
    await runGit(repo, ["add", "cjk.txt"]);

    const bounded = await runGitBounded(repo, ["diff", "--cached", "--"], {
      maxOutputBytes: 2049,
    });
    expect(bounded.truncated).toBe(true);
    expect(Buffer.byteLength(bounded.stdout, "utf-8")).toBeLessThanOrEqual(2049);
    expect(bounded.stdout).not.toContain("\uFFFD");

    const live = await getWorktreeLiveDiff(repo, {
      mode: "staged",
      maxDiffBytes: 2050,
    });
    expect(live.truncated).toBe(true);
    expect(live.diff).not.toContain("\uFFFD");

    // Direct trimIncompleteUtf8Tail check
    const raw = Buffer.from("你好世界", "utf-8"); // 12 bytes
    const trimmed = trimIncompleteUtf8Tail(raw.subarray(0, 5)); // cuts 2nd char mid-sequence
    expect(trimmed.toString("utf-8")).toBe("你");
  });

  it("supports paths, statOnly, and excludePatterns on getWorktreeLiveDiff and diffCheckpoints", async () => {
    const base = join(tmpdir(), `nous-git-filters-${Date.now()}`);
    const repo = join(base, "repo");
    tempDirs.push(base);
    await initTempRepo(repo);

    writeFileSync(join(repo, "app.ts"), "export const v = 2;\n", "utf-8");
    writeFileSync(join(repo, "README.md"), "# updated\n", "utf-8");
    writeFileSync(join(repo, "ignored.lock"), "lockdata\n", "utf-8");

    const onlyApp = await getWorktreeLiveDiff(repo, {
      mode: "working_tree",
      paths: ["app.ts"],
    });
    expect(onlyApp.diff).toContain("app.ts");
    expect(onlyApp.diff).not.toContain("README.md");

    const excluded = await getWorktreeLiveDiff(repo, {
      mode: "working_tree",
      excludePatterns: ["*.lock", "README.md"],
    });
    expect(excluded.diff).toContain("app.ts");
    expect(excluded.diff).not.toContain("README.md");
    expect(excluded.diff).not.toContain("ignored.lock");

    const statOnly = await getWorktreeLiveDiff(repo, {
      mode: "working_tree",
      statOnly: true,
    });
    expect(statOnly.diff).toContain("app.ts");
    expect(statOnly.diff).not.toContain("export const v = 2;");

    // Checkpoints diff with paths & statOnly
    const cp1 = await captureCheckpoint({ worktreePath: repo, sessionId: "sess_f1", turnIndex: 1 });
    writeFileSync(join(repo, "app.ts"), "export const v = 3;\n", "utf-8");
    writeFileSync(join(repo, "README.md"), "# updated again\n", "utf-8");
    const cp2 = await captureCheckpoint({ worktreePath: repo, sessionId: "sess_f1", turnIndex: 2 });

    const cpDiff = await diffCheckpoints(repo, cp1.refName, cp2.refName, {
      paths: ["app.ts"],
      statOnly: true,
    });
    expect(cpDiff).toContain("app.ts");
    expect(cpDiff).not.toContain("README.md");
  });

  it("prunes orphan checkpoints while preserving active sessions, and GCs clean orphan worktrees while preserving active/dirty worktrees", async () => {
    const rawBase = join(tmpdir(), `nous-git-gc-${Date.now()}`);
    mkdirSync(rawBase, { recursive: true });
    const base =
      typeof realpathSync.native === "function" ? realpathSync.native(rawBase) : realpathSync(rawBase);
    const samePath = (a: string, b: string) =>
      process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
    const repo = join(base, "repo");
    const wtActive = join(base, "wt-active");
    const wtOrphanClean = join(base, "wt-orphan-clean");
    const wtOrphanDirty = join(base, "wt-orphan-dirty");
    tempDirs.push(base);

    await initTempRepo(repo);

    // 1. Orphan checkpoint GC
    writeFileSync(join(repo, "app.ts"), "export const v = 10;\n", "utf-8");
    await captureCheckpoint({ worktreePath: repo, sessionId: "sess_active", turnIndex: 1 });
    writeFileSync(join(repo, "app.ts"), "export const v = 20;\n", "utf-8");
    await captureCheckpoint({ worktreePath: repo, sessionId: "sess_orphan", turnIndex: 1 });
    await runGit(repo, ["checkout", "--", "app.ts"]);

    const sessionsBefore = await listAllCheckpointSessions(repo);
    expect(sessionsBefore.map((s) => s.sessionId)).toEqual(["sess_active", "sess_orphan"]);

    const dryPrune = await pruneOrphanCheckpoints(repo, ["sess_active"], { dryRun: true });
    expect(dryPrune.orphanSessions).toEqual(["sess_orphan"]);
    expect((await listAllCheckpointSessions(repo)).length).toBe(2);

    const realPrune = await pruneOrphanCheckpoints(repo, ["sess_active"]);
    expect(realPrune.prunedSessionCount).toBe(1);
    expect(realPrune.prunedRefCount).toBe(1);
    expect((await listAllCheckpointSessions(repo)).map((s) => s.sessionId)).toEqual(["sess_active"]);

    // 2. Orphan worktree GC
    await createWorktree({ repoPath: repo, worktreePath: wtActive, branch: "feat/active" });
    await createWorktree({ repoPath: repo, worktreePath: wtOrphanClean, branch: "feat/orphan-clean" });
    await createWorktree({ repoPath: repo, worktreePath: wtOrphanDirty, branch: "feat/orphan-dirty" });
    writeFileSync(join(wtOrphanDirty, "dirty.txt"), "unsaved\n", "utf-8");

    const dryGc = await gcOrphanWorktrees({
      repoPath: repo,
      activeWorktreePaths: [wtActive],
      dryRun: true,
    });
    expect(dryGc.candidates.find((c) => samePath(c.worktreePath, wtOrphanClean))?.status).toBe("would_remove");
    expect(dryGc.candidates.find((c) => samePath(c.worktreePath, wtOrphanDirty))?.status).toBe("skipped_dirty");
    expect(dryGc.candidates.find((c) => samePath(c.worktreePath, wtActive))?.status).toBe("skipped_active");
    expect(existsSync(wtOrphanClean)).toBe(true);

    const gcRes = await gcOrphanWorktrees({
      repoPath: repo,
      activeWorktreePaths: [wtActive],
      dryRun: false,
      deleteBranch: true,
    });
    expect(gcRes.removedCount).toBe(1);
    expect(existsSync(wtOrphanClean)).toBe(false);
    expect(existsSync(wtActive)).toBe(true);
    expect(existsSync(wtOrphanDirty)).toBe(true);

    // Branch of removed orphan worktree was deleted
    const branches = (await runGit(repo, ["branch", "--list"])).stdout;
    expect(branches).not.toContain("feat/orphan-clean");
    expect(branches).toContain("feat/active");
    expect(branches).toContain("feat/orphan-dirty");

    // removeWorktree with deleteBranch: true on forced dirty worktree
    await removeWorktree({
      repoPath: repo,
      worktreePath: wtOrphanDirty,
      force: true,
      deleteBranch: true,
    });
    const remainingWts = await listWorktrees(repo);
    expect(remainingWts.length).toBe(2); // main + wtActive
    const branchesAfter = (await runGit(repo, ["branch", "--list"])).stdout;
    expect(branchesAfter).not.toContain("feat/orphan-dirty");
  });
});
