import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertSafeCommitSha,
  createWorktree,
  getWorktreeCommitDiff,
  getWorktreeCommitLog,
  stageOrUnstageWorktreeFiles,
} from "./worktree.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

describe("@nous/git-workspace Diff Studio: commit log, commit diff, and safe stage/unstage", () => {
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

  it("getWorktreeCommitLog lists commits ahead of baseRef with stats, respects limit, and falls back when baseRef is unreachable", async () => {
    const root = makeTempDir("nous-wt-commit-log");
    const repo = join(root, "repo");
    const wtPath = join(root, "wt-feat");
    mkdirSync(repo, { recursive: true });

    git(repo, ["init", "-b", "main"]);
    git(repo, ["config", "user.email", "dev@example.com"]);
    git(repo, ["config", "user.name", "Nous Dev"]);
    writeFileSync(join(repo, "README.md"), "# base\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "chore: initial commit"]);

    await createWorktree({
      repoPath: repo,
      worktreePath: wtPath,
      branch: "feat/diff-studio",
      baseRef: "main",
    });

    writeFileSync(join(wtPath, "a.ts"), "export const a = 1;\nexport const b = 2;\n");
    git(wtPath, ["add", "a.ts"]);
    git(wtPath, ["commit", "-m", "feat: add module a"]);

    writeFileSync(join(wtPath, "a.ts"), "export const a = 10;\n");
    writeFileSync(join(wtPath, "b.ts"), "export const x = true;\n");
    git(wtPath, ["add", "a.ts", "b.ts"]);
    git(wtPath, ["commit", "-m", "refactor: update a and add b"]);

    writeFileSync(join(wtPath, "c.ts"), "export const c = 3;\n");
    git(wtPath, ["add", "c.ts"]);
    git(wtPath, ["commit", "-m", "feat: add module c"]);

    const fullLog = await getWorktreeCommitLog({
      worktreePath: wtPath,
      baseRef: "main",
      limit: 30,
    });
    expect(fullLog.baseRef).toBe("main");
    expect(fullLog.totalAhead).toBe(3);
    expect(fullLog.commits).toHaveLength(3);
    expect(fullLog.commits.map((c) => c.subject)).toEqual([
      "feat: add module c",
      "refactor: update a and add b",
      "feat: add module a",
    ]);
    expect(fullLog.commits[0]!.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(fullLog.commits[0]!.shortSha.length).toBeGreaterThanOrEqual(7);
    expect(fullLog.commits[0]!.authorName).toBe("Nous Dev");
    expect(fullLog.commits[0]!.authoredAtMs).toBeGreaterThan(1_000_000_000_000);
    expect(fullLog.commits[0]!.filesChanged).toBe(1);
    expect(fullLog.commits[0]!.insertions).toBe(1);
    expect(fullLog.commits[0]!.deletions).toBe(0);

    // Second commit modified a.ts (+1, -2) and added b.ts (+1) -> 2 files, +2, -2
    expect(fullLog.commits[1]!.filesChanged).toBe(2);
    expect(fullLog.commits[1]!.insertions).toBe(2);
    expect(fullLog.commits[1]!.deletions).toBe(2);

    // Limit caps returned commits while totalAhead remains exact
    const limited = await getWorktreeCommitLog({
      worktreePath: wtPath,
      baseRef: "main",
      limit: 2,
    });
    expect(limited.commits).toHaveLength(2);
    expect(limited.totalAhead).toBe(3);

    // Fallback to -n <limit> HEAD when baseRef does not exist
    const fallback = await getWorktreeCommitLog({
      worktreePath: wtPath,
      baseRef: "origin/nonexistent-branch",
      limit: 10,
    });
    expect(fallback.commits).toHaveLength(4); // includes initial commit
    expect(fallback.commits[3]!.subject).toBe("chore: initial commit");

    // Reject unsafe baseRef flag injection
    await expect(
      getWorktreeCommitLog({ worktreePath: wtPath, baseRef: "--exec=id" }),
    ).rejects.toThrow(/Invalid baseRef/i);
  }, 30_000);

  it("getWorktreeCommitDiff returns bounded commit patch and rejects invalid SHA injections", async () => {
    const repo = makeTempDir("nous-wt-commit-diff");
    git(repo, ["init", "-b", "main"]);
    git(repo, ["config", "user.email", "dev@example.com"]);
    git(repo, ["config", "user.name", "Diff Tester"]);

    writeFileSync(join(repo, "file.txt"), "line1\nline2\n");
    git(repo, ["add", "file.txt"]);
    git(repo, ["commit", "-m", "feat: add file.txt"]);
    const sha = git(repo, ["rev-parse", "HEAD"]);

    const res = await getWorktreeCommitDiff({ worktreePath: repo, commitSha: sha });
    expect(res.commitSha).toBe(sha);
    expect(res.subject).toBe("feat: add file.txt");
    expect(res.authorName).toBe("Diff Tester");
    expect(res.authoredAtMs).toBeGreaterThan(1_000_000_000_000);
    expect(res.truncated).toBe(false);
    expect(res.byteSize).toBeGreaterThan(0);
    expect(res.diff).toContain("diff --git a/file.txt b/file.txt");
    expect(res.diff).toContain("+line1");

    // Truncation bound enforcement
    writeFileSync(join(repo, "big.txt"), `${"A".repeat(2500)}\n`);
    git(repo, ["add", "big.txt"]);
    git(repo, ["commit", "-m", "feat: big file"]);
    const bigSha = git(repo, ["rev-parse", "HEAD"]);
    const truncatedRes = await getWorktreeCommitDiff({
      worktreePath: repo,
      commitSha: bigSha,
      maxDiffBytes: 1024,
    });
    expect(truncatedRes.truncated).toBe(true);
    expect(truncatedRes.byteSize).toBeGreaterThan(1024);
    expect(Buffer.byteLength(truncatedRes.diff, "utf-8")).toBeLessThanOrEqual(1024);

    // Invalid SHA injection rejections
    const badShas = [
      "--format=raw",
      "HEAD~1",
      "main",
      "123456", // too short (<7)
      "deadbeef;echo hacked",
      "deadbeef\n--stat",
      "zzzzzzzz",
      "a".repeat(41),
    ];
    for (const bad of badShas) {
      expect(() => assertSafeCommitSha(bad)).toThrow(/Invalid commitSha/i);
      await expect(
        getWorktreeCommitDiff({ worktreePath: repo, commitSha: bad }),
      ).rejects.toThrow(/Invalid commitSha/i);
    }
  }, 30_000);

  it("stageOrUnstageWorktreeFiles stages, unstages (including unborn HEAD), blocks traversal/.git/secrets", async () => {
    // 1. Unborn HEAD repo (0 commits)
    const unbornRepo = makeTempDir("nous-wt-stage-unborn");
    git(unbornRepo, ["init", "-b", "main"]);
    git(unbornRepo, ["config", "user.email", "dev@example.com"]);
    git(unbornRepo, ["config", "user.name", "Stage Tester"]);

    writeFileSync(join(unbornRepo, "hello.ts"), "export const hi = 1;\n");
    const stagedUnborn = await stageOrUnstageWorktreeFiles({
      worktreePath: unbornRepo,
      paths: ["hello.ts"],
      action: "stage",
    });
    expect(stagedUnborn.stagedCount).toBe(1);
    expect(stagedUnborn.untrackedCount).toBe(0);

    const unstagedUnborn = await stageOrUnstageWorktreeFiles({
      worktreePath: unbornRepo,
      paths: ["hello.ts"],
      action: "unstage",
    });
    expect(unstagedUnborn.stagedCount).toBe(0);
    expect(unstagedUnborn.untrackedCount).toBe(1);

    // 2. Normal repo with commits
    git(unbornRepo, ["add", "hello.ts"]);
    git(unbornRepo, ["commit", "-m", "init"]);

    writeFileSync(join(unbornRepo, "hello.ts"), "export const hi = 2;\n");
    writeFileSync(join(unbornRepo, "new.ts"), "export const n = 3;\n");
    writeFileSync(join(unbornRepo, ".env"), "SECRET=top-secret\n");
    writeFileSync(join(unbornRepo, ".env.example"), "SECRET=placeholder\n");
    mkdirSync(join(unbornRepo, "certs"), { recursive: true });
    writeFileSync(join(unbornRepo, "certs", "prod.pem"), "mock-cert-fixture\n");

    const afterStage = await stageOrUnstageWorktreeFiles({
      worktreePath: unbornRepo,
      paths: ["hello.ts", "new.ts", ".env.example"],
      action: "stage",
    });
    expect(afterStage.stagedCount).toBe(3);

    const afterUnstage = await stageOrUnstageWorktreeFiles({
      worktreePath: unbornRepo,
      paths: ["hello.ts"],
      action: "unstage",
    });
    expect(afterUnstage.stagedCount).toBe(2);
    expect(afterUnstage.unstagedCount).toBe(1);

    // Path safety & secret rejections
    await expect(
      stageOrUnstageWorktreeFiles({ worktreePath: unbornRepo, paths: [], action: "stage" }),
    ).rejects.toThrow(/Invalid paths/i);

    await expect(
      stageOrUnstageWorktreeFiles({
        worktreePath: unbornRepo,
        paths: ["../outside.txt"],
        action: "stage",
      }),
    ).rejects.toThrow(/traversal/i);

    await expect(
      stageOrUnstageWorktreeFiles({
        worktreePath: unbornRepo,
        paths: ["/etc/passwd"],
        action: "stage",
      }),
    ).rejects.toThrow(/absolute paths/i);

    await expect(
      stageOrUnstageWorktreeFiles({
        worktreePath: unbornRepo,
        paths: [".git/config"],
        action: "stage",
      }),
    ).rejects.toThrow(/\.git/i);

    await expect(
      stageOrUnstageWorktreeFiles({
        worktreePath: unbornRepo,
        paths: [".env"],
        action: "stage",
      }),
    ).rejects.toThrow(/SENSITIVE_FILE_BLOCKED/);

    await expect(
      stageOrUnstageWorktreeFiles({
        worktreePath: unbornRepo,
        paths: ["certs/prod.pem"],
        action: "stage",
      }),
    ).rejects.toThrow(/SENSITIVE_FILE_BLOCKED/);
  }, 30_000);
});
