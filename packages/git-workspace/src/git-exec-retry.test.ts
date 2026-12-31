import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isTransientGitLockError, runGit } from "./git-exec.js";

describe("git-exec transient lock retry (PR 2 P0 #2)", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("classifies transient .git/index.lock and cannot lock ref errors accurately", () => {
    expect(
      isTransientGitLockError(
        new Error("fatal: Unable to create '/repo/.git/index.lock': File exists."),
      ),
    ).toBe(true);
    expect(
      isTransientGitLockError(
        new Error("error: cannot lock ref 'refs/nous/checkpoints/s1/1': is at abc"),
      ),
    ).toBe(true);
    expect(isTransientGitLockError(new Error("fatal: not a git repository"))).toBe(false);
    expect(isTransientGitLockError(new Error("fatal: bad revision 'HEAD'"))).toBe(false);
  });

  it("retries transient .git/index.lock errors and succeeds once lock clears", async () => {
    const repo = mkdtempSync(join(tmpdir(), "nous-git-lock-retry-"));
    dirs.push(repo);

    await runGit(repo, ["init", "-q"]);
    await runGit(repo, ["config", "user.email", "test@example.com"]);
    await runGit(repo, ["config", "user.name", "Test User"]);
    writeFileSync(join(repo, "hello.txt"), "initial\n", "utf8");

    // Hold .git/index.lock briefly (~60ms) so the first `git add` hits index.lock and retry succeeds
    const lockPath = join(repo, ".git", "index.lock");
    writeFileSync(lockPath, "", "utf8");
    const timer = setTimeout(() => {
      if (existsSync(lockPath)) {
        rmSync(lockPath, { force: true });
      }
    }, 60);

    try {
      await runGit(repo, ["add", "hello.txt"]);
      const status = await runGit(repo, ["status", "--short"]);
      expect(status.stdout).toContain("A  hello.txt");
    } finally {
      clearTimeout(timer);
      if (existsSync(lockPath)) {
        rmSync(lockPath, { force: true });
      }
    }
  });
});
