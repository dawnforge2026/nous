import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorktree, getWorktreeStatus } from "./worktree.js";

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
    expect(vsMain.availableBaseRefs).toBeUndefined();
  }, 30_000);
});
