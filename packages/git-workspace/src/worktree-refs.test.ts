import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  captureCheckpoint,
  createWorktree,
  diffCheckpointsDetailed,
  getGitDiffNumstat,
  getWorktreeLiveDiff,
  getWorktreeStatus,
  parseGitDiffNumstatZ,
  resolvePreferredDefaultBaseRef,
} from "./index.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function canonicalRealPath(p: string): string {
  const resolved =
    typeof realpathSync.native === "function" ? realpathSync.native(p) : realpathSync(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

describe("@nous/git-workspace Wave A4: worktree.status live refs & ahead/behind base", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0).reverse()) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    mkdirSync(dir, { recursive: true });
    dirs.push(dir);
    return dir;
  }

  it("reports live current branch, aheadOfBase/behindOfBase, repoPath, and availableBaseRefs when includeRefs=true", async () => {
    const root = makeTempDir("nous-wt-refs");
    const repo = join(root, "repo");
    const wtPath = join(root, "wt-hotfix");
    mkdirSync(repo, { recursive: true });

    git(repo, ["init", "-b", "main"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "Test User"]);
    writeFileSync(join(repo, "README.md"), "v1\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "init"]);

    // Create a release branch to serve as custom baseRef
    git(repo, ["branch", "release/v22.3.0"]);
    // Advance main by 1 commit so worktree branched from release/v22.3.0 is behind main
    writeFileSync(join(repo, "main-only.txt"), "upstream\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "main advance"]);

    await createWorktree({
      repoPath: repo,
      worktreePath: wtPath,
      branch: "hotfix/payment",
      baseRef: "release/v22.3.0",
    });

    // Make 2 commits and 1 dirty file on the hotfix worktree
    writeFileSync(join(wtPath, "fix1.txt"), "fix1\n");
    git(wtPath, ["add", "fix1.txt"]);
    git(wtPath, ["commit", "-m", "fix 1"]);
    writeFileSync(join(wtPath, "fix2.txt"), "fix2\n");
    git(wtPath, ["add", "fix2.txt"]);
    git(wtPath, ["commit", "-m", "fix 2"]);
    writeFileSync(join(wtPath, "dirty.txt"), "uncommitted\n");

    const status = await getWorktreeStatus(wtPath, {
      repoPath: repo,
      baseRef: "release/v22.3.0",
      includeRefs: true,
    });

    expect(status.exists).toBe(true);
    expect(status.branch).toBe("hotfix/payment");
    expect(status.aheadOfBase).toBe(2);
    expect(status.behindOfBase).toBe(0);
    expect(status.mergedIntoBase).toBe(false);
    expect(status.untrackedCount).toBe(1);
    expect(status.clean).toBe(false);
    expect(canonicalRealPath(status.repoPath!)).toBe(canonicalRealPath(repo));
    expect(status.availableBaseRefs).toContain("release/v22.3.0");
    expect(status.availableBaseRefs).toContain("HEAD");
    expect(status.availableBaseRefs).toContain("main");

    // Compare against main -> ahead 2, behind 1
    const vsMain = await getWorktreeStatus(wtPath, {
      repoPath: repo,
      baseRef: "main",
      includeRefs: false,
    });
    expect(vsMain.aheadOfBase).toBe(2);
    expect(vsMain.behindOfBase).toBe(1);
    expect(vsMain.baseRefValid).toBe(true);
    expect(vsMain.availableBaseRefs).toBeUndefined();
  }, 30_000);

  it("prefers origin/<default> when present and not behind local <default>, and falls back cleanly when local is ahead, diverged, or remote is absent", async () => {
    const root = makeTempDir("nous-wt-origin-default");
    const bareRemote = join(root, "remote.git");
    const cloneA = join(root, "clone-a");
    const cloneB = join(root, "clone-b");
    const wtFeat = join(root, "wt-feat");

    // 1. Set up bare remote with default branch `dev`
    mkdirSync(bareRemote, { recursive: true });
    git(bareRemote, ["init", "--bare", "-b", "dev"]);

    git(root, ["clone", bareRemote, cloneA]);
    git(cloneA, ["config", "user.email", "dev@example.com"]);
    git(cloneA, ["config", "user.name", "Dev"]);
    git(cloneA, ["config", "core.hooksPath", join(cloneA, ".git", "hooks")]);
    git(cloneA, ["checkout", "-b", "dev"]);
    writeFileSync(join(cloneA, "base.txt"), "v1\n");
    git(cloneA, ["add", "base.txt"]);
    git(cloneA, ["commit", "-m", "init dev"]);
    git(cloneA, ["push", "-u", "origin", "dev"]);
    git(bareRemote, ["symbolic-ref", "HEAD", "refs/heads/dev"]);

    // Clone B tracks origin/dev; set origin/HEAD cleanly
    git(root, ["clone", bareRemote, cloneB]);
    git(cloneB, ["config", "user.email", "dev@example.com"]);
    git(cloneB, ["config", "user.name", "Dev"]);
    git(cloneB, ["config", "core.hooksPath", join(cloneB, ".git", "hooks")]);
    git(cloneB, ["remote", "set-head", "origin", "dev"]);

    // Case A: local `dev` === `origin/dev` -> prefers `origin/dev`
    expect(await resolvePreferredDefaultBaseRef(cloneB, "dev")).toBe("origin/dev");
    expect(await resolvePreferredDefaultBaseRef(cloneB, undefined)).toBe("origin/dev");

    // Advance upstream `origin/dev` via cloneA while cloneB's local `dev` stays stale!
    writeFileSync(join(cloneA, "upstream.txt"), "upstream-commit-1\n");
    git(cloneA, ["add", "upstream.txt"]);
    git(cloneA, ["commit", "-m", "upstream advance 1"]);
    writeFileSync(join(cloneA, "upstream.txt"), "upstream-commit-2\n");
    git(cloneA, ["add", "upstream.txt"]);
    git(cloneA, ["commit", "-m", "upstream advance 2"]);
    git(cloneA, ["push", "origin", "dev"]);

    // Fetch in cloneB WITHOUT pulling local `dev` (exact worktree scenario!)
    git(cloneB, ["fetch", "origin"]);

    // Create feature worktree from `origin/dev` and add 1 feature commit
    await createWorktree({
      repoPath: cloneB,
      worktreePath: wtFeat,
      branch: "feat/my-work",
      baseRef: "origin/dev",
    });
    writeFileSync(join(wtFeat, "feature.txt"), "my feature\n");
    git(wtFeat, ["add", "feature.txt"]);
    git(wtFeat, ["commit", "-m", "feat: add feature"]);

    // Case B: local `dev` is behind `origin/dev` -> prefers `origin/dev`
    expect(await resolvePreferredDefaultBaseRef(wtFeat, "dev")).toBe("origin/dev");

    const statusPreferRemote = await getWorktreeStatus(wtFeat, {
      repoPath: cloneB,
      baseRef: "dev",
      includeRefs: true,
      preferRemoteBase: true,
    });
    expect(statusPreferRemote.defaultBaseRef).toBe("origin/dev");
    expect(statusPreferRemote.baseRefValid).toBe(true);
    // Only 1 commit ahead of origin/dev (NOT 3 commits ahead of stale local dev!)
    expect(statusPreferRemote.aheadOfBase).toBe(1);
    expect(statusPreferRemote.behindOfBase).toBe(0);

    const liveDiffAuto = await getWorktreeLiveDiff(wtFeat, {
      mode: "vs_base",
      baseRef: "dev",
      preferRemoteBase: true,
    });
    expect(liveDiffAuto.baseRef).toBe("origin/dev");
    expect(liveDiffAuto.diff).toContain("feature.txt");
    expect(liveDiffAuto.diff).not.toContain("upstream.txt");

    // Explicit manual `baseRef: "dev"` (preferRemoteBase omitted/false) MUST still respect local `dev`
    const liveDiffManualLocal = await getWorktreeLiveDiff(wtFeat, {
      mode: "vs_base",
      baseRef: "dev",
    });
    expect(liveDiffManualLocal.baseRef).toBe("dev");
    expect(liveDiffManualLocal.diff).toContain("upstream.txt");
    expect(liveDiffManualLocal.diff).toContain("feature.txt");

    // Invalid / deleted explicit baseRef reports baseRefValid: false while still providing valid defaultBaseRef
    const invalidRefStatus = await getWorktreeStatus(wtFeat, {
      repoPath: cloneB,
      baseRef: "origin/deleted-branch",
      includeRefs: true,
      preferRemoteBase: false,
    });
    expect(invalidRefStatus.baseRefValid).toBe(false);
    expect(invalidRefStatus.defaultBaseRef).toBe("origin/dev");
    expect(invalidRefStatus.aheadOfBase).toBeUndefined();

    // Case C: Local `dev` moves ahead of `origin/dev` (unpushed commits on local `dev`) -> fall back to local `dev`
    git(cloneB, ["merge", "--ff-only", "origin/dev"]);
    writeFileSync(join(cloneB, "local-only-dev.txt"), "unpushed local dev\n");
    git(cloneB, ["add", "local-only-dev.txt"]);
    git(cloneB, ["commit", "-m", "local unpushed dev commit"]);
    expect(await resolvePreferredDefaultBaseRef(wtFeat, "dev")).toBe("dev");

    // Case D: Diverged (origin/dev also advances independently) -> origin/dev is missing local commits -> fall back to local `dev`
    writeFileSync(join(cloneA, "upstream-diverge.txt"), "diverge\n");
    git(cloneA, ["add", "upstream-diverge.txt"]);
    git(cloneA, ["commit", "-m", "upstream diverge"]);
    git(cloneA, ["push", "origin", "dev"]);
    git(cloneB, ["fetch", "origin"]);
    expect(await resolvePreferredDefaultBaseRef(wtFeat, "dev")).toBe("dev");

    // Case E: Pure local repo with NO remote -> falls back to local default branch
    const pureLocal = join(root, "pure-local");
    mkdirSync(pureLocal, { recursive: true });
    git(pureLocal, ["init", "-b", "dev"]);
    git(pureLocal, ["config", "user.email", "dev@example.com"]);
    git(pureLocal, ["config", "user.name", "Dev"]);
    writeFileSync(join(pureLocal, "README.md"), "local only\n");
    git(pureLocal, ["add", "."]);
    git(pureLocal, ["commit", "-m", "init local"]);
    expect(await resolvePreferredDefaultBaseRef(pureLocal, "dev")).toBe("dev");
    expect(await resolvePreferredDefaultBaseRef(pureLocal, undefined)).toBe("dev");
  }, 30_000);

  it("produces identical checkpoint and diffCheckpointsDetailed numstat counts across +++/--- lines, no-newline boundaries, renames, binary files, and truncated patches", async () => {
    const repo = makeTempDir("nous-cp-numstat-parity");
    git(repo, ["init", "-b", "main"]);
    git(repo, ["config", "user.email", "dev@example.com"]);
    git(repo, ["config", "user.name", "Dev"]);

    writeFileSync(join(repo, "code.ts"), "const x = 1;\n--oldFlag\n---\nno-trailing-nl");
    writeFileSync(join(repo, "rename_old.txt"), "line1\nline2\nline3\n");
    writeFileSync(join(repo, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "init"]);

    const cp1 = await captureCheckpoint({
      worktreePath: repo,
      sessionId: "sess-parity",
      turnIndex: 1,
    });
    expect(cp1.filesChanged).toBe(0);

    // Turn 2: add lines starting with `++` (`+++`), delete lines starting with `--` (`---`),
    // toggle trailing newline, rename + edit, modify binary, add empty file
    writeFileSync(
      join(repo, "code.ts"),
      "const x = 1;\n++counter;\n+++\n+++ b/fake-header\nno-trailing-nl\n",
    );
    git(repo, ["mv", "rename_old.txt", "rename_new.txt"]);
    writeFileSync(join(repo, "rename_new.txt"), "line1\nline2\nline3\nline4\n");
    writeFileSync(join(repo, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0x04, 0x05]));
    writeFileSync(join(repo, "empty.txt"), "");

    const cp2 = await captureCheckpoint({
      worktreePath: repo,
      sessionId: "sess-parity",
      turnIndex: 2,
    });
    // code.ts: +4/-3; rename_new.txt: +1/-0; blob.bin: +0/-0 (binary); empty.txt: +0/-0 => 4 files, +5/-3
    expect(cp2.filesChanged).toBe(4);
    expect(cp2.additions).toBe(5);
    expect(cp2.deletions).toBe(3);

    const numstat = await getGitDiffNumstat(repo, cp1.refName, cp2.refName);
    expect(numstat.filesChanged).toBe(cp2.filesChanged);
    expect(numstat.additions).toBe(cp2.additions);
    expect(numstat.deletions).toBe(cp2.deletions);

    const detailed = await diffCheckpointsDetailed(repo, cp1.refName, cp2.refName);
    expect(detailed.truncated).toBe(false);
    expect(detailed.stats).toEqual({
      filesChanged: cp2.filesChanged,
      additions: cp2.additions,
      deletions: cp2.deletions,
    });
    expect(detailed.diff).toContain("+++counter;");
    expect(detailed.diff).toContain("++++");
    expect(detailed.diff).toContain("---oldFlag");

    // Truncated diff still returns exact authoritative numstat counts matching cp2!
    const truncated = await diffCheckpointsDetailed(repo, cp1.refName, cp2.refName, {
      maxDiffBytes: 180,
    });
    expect(truncated.truncated).toBe(true);
    expect(truncated.stats).toEqual({
      filesChanged: cp2.filesChanged,
      additions: cp2.additions,
      deletions: cp2.deletions,
    });

    // Direct parser test for NUL-delimited numstat with rename + binary + empty
    const parsedZ = parseGitDiffNumstatZ(
      [
        "4\t3\tcode.ts",
        "-\t-\tblob.bin",
        "0\t0\tempty.txt",
        "1\t0\t",
        "rename_old.txt",
        "rename_new.txt",
        "",
      ].join("\u0000"),
    );
    expect(parsedZ.filesChanged).toBe(4);
    expect(parsedZ.additions).toBe(5);
    expect(parsedZ.deletions).toBe(3);
    expect(parsedZ.files[3]).toMatchObject({
      oldPath: "rename_old.txt",
      path: "rename_new.txt",
      additions: 1,
      deletions: 0,
    });
  }, 30_000);
});
