import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkoutBranch,
  commitWorktree,
  discardWorktreeFiles,
  getWorktreePrStatus,
  pushWorktree,
  restoreCheckpoint,
} from "./index.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

describe("@nous/git-workspace Git Ship Studio (commit, checkpoint-backed discard, checkout, push, pr-status)", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  function makeTempRepo(prefix = "nous-ship-studio"): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    mkdirSync(dir, { recursive: true });
    dirs.push(dir);

    git(dir, ["init", "-b", "main"]);
    git(dir, ["config", "core.autocrlf", "false"]);
    git(dir, ["config", "user.email", "tester@example.com"]);
    git(dir, ["config", "user.name", "Ship Tester"]);
    git(dir, ["config", "core.hooksPath", join(dir, ".git", "hooks")]);
    writeFileSync(join(dir, "app.ts"), "export const version = 1;\n", "utf-8");
    writeFileSync(join(dir, "notes.txt"), "initial notes\n", "utf-8");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-m", "chore: initial commit"]);
    return dir;
  }

  it("discardWorktreeFiles captures a recoverable Hidden Git Ref FIRST and restores exact pre-discard bytes", async () => {
    const repo = makeTempRepo("nous-discard-safety");
    const preDiscardTrackedBytes = "export const version = 42; // precious unsaved work\n";
    const preDiscardUntrackedBytes = "brand new scratch file\n";

    writeFileSync(join(repo, "app.ts"), preDiscardTrackedBytes, "utf-8");
    git(repo, ["add", "app.ts"]);
    writeFileSync(join(repo, "app.ts"), `${preDiscardTrackedBytes}// extra unstaged line\n`, "utf-8");
    const finalPreDiscardTracked = readFileSync(join(repo, "app.ts"), "utf-8");
    writeFileSync(join(repo, "scratch.ts"), preDiscardUntrackedBytes, "utf-8");

    // 1. Discard tracked file + untracked file with includeUntracked=false -> untracked stays untouched
    const res1 = await discardWorktreeFiles({
      worktreePath: repo,
      paths: ["app.ts", "scratch.ts"],
      includeUntracked: false,
    });

    expect(res1.discardedPaths).toEqual(["app.ts"]);
    expect(res1.safetyCheckpointRef).toMatch(/^refs\/agentos\/checkpoints\/discard-safety-/);
    expect(res1.safetyCommitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(readFileSync(join(repo, "app.ts"), "utf-8")).toBe("export const version = 1;\n");
    expect(git(repo, ["diff", "--cached", "--name-only"])).toBe("");
    // Untracked file preserved when includeUntracked is false
    expect(existsSync(join(repo, "scratch.ts"))).toBe(true);

    // 2. Restore the safety checkpoint ref and verify EXACT pre-discard bytes are recovered!
    await restoreCheckpoint(repo, res1.safetyCheckpointRef);
    expect(readFileSync(join(repo, "app.ts"), "utf-8")).toBe(finalPreDiscardTracked);
    expect(readFileSync(join(repo, "scratch.ts"), "utf-8")).toBe(preDiscardUntrackedBytes);

    // 3. Discard untracked file with includeUntracked=true -> removed, AND still recoverable from new safety ref!
    const res2 = await discardWorktreeFiles({
      worktreePath: repo,
      paths: ["scratch.ts"],
      includeUntracked: true,
    });
    expect(res2.discardedPaths).toEqual(["scratch.ts"]);
    expect(existsSync(join(repo, "scratch.ts"))).toBe(false);
    await restoreCheckpoint(repo, res2.safetyCheckpointRef);
    expect(readFileSync(join(repo, "scratch.ts"), "utf-8")).toBe(preDiscardUntrackedBytes);

    // 4. Reject path traversal, absolute paths, and .git metadata
    await expect(
      discardWorktreeFiles({ worktreePath: repo, paths: ["../outside.txt"] }),
    ).rejects.toThrow(/traversal/i);
    await expect(
      discardWorktreeFiles({ worktreePath: repo, paths: ["/etc/passwd"] }),
    ).rejects.toThrow(/absolute/i);
    await expect(
      discardWorktreeFiles({ worktreePath: repo, paths: [".git/config"] }),
    ).rejects.toThrow(/\.git/i);
  });

  it("commitWorktree creates real commits, supports stageAll, blocks sensitive files, and strictly enforces failing pre-commit hooks", async () => {
    const repo = makeTempRepo("nous-commit-hooks");

    // 1. Rejects empty message
    await expect(
      commitWorktree({ worktreePath: repo, message: "   " }),
    ).rejects.toThrow(/must not be empty/i);

    // 2. Staged commit succeeds
    writeFileSync(join(repo, "app.ts"), "export const version = 2;\n", "utf-8");
    git(repo, ["add", "app.ts"]);
    const committed = await commitWorktree({
      worktreePath: repo,
      message: "feat(core): bump version to 2",
    });
    expect(committed.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(committed.shortSha).toBe(committed.commitSha.slice(0, 7));
    expect(committed.branch).toBe("main");
    expect(git(repo, ["log", "-1", "--format=%s"])).toBe("feat(core): bump version to 2");

    // 3. stageAll commits tracked & untracked changes cleanly
    writeFileSync(join(repo, "feature.ts"), "export const feature = true;\n", "utf-8");
    const committedAll = await commitWorktree({
      worktreePath: repo,
      message: "feat: add feature via stageAll",
      stageAll: true,
    });
    expect(committedAll.commitSha).not.toBe(committed.commitSha);
    expect(git(repo, ["status", "--porcelain"])).toBe("");

    // 4. stageAll blocks sensitive untracked files (.env)
    writeFileSync(join(repo, ".env"), "SECRET_KEY=topsecret\n", "utf-8");
    await expect(
      commitWorktree({
        worktreePath: repo,
        message: "chore: accidental secret",
        stageAll: true,
      }),
    ).rejects.toThrow(/SENSITIVE_FILE_BLOCKED/);
    rmSync(join(repo, ".env"), { force: true });

    // 5. Failing pre-commit hook MUST abort commit (proving --no-verify is NEVER passed)
    if (process.platform !== "win32") {
      const hookPath = join(repo, ".git", "hooks", "pre-commit");
      writeFileSync(
        hookPath,
        "#!/bin/sh\necho 'HOOK_REJECTED: lint failed' >&2\nexit 1\n",
        "utf-8",
      );
      chmodSync(hookPath, 0o755);

      const headBefore = git(repo, ["rev-parse", "HEAD"]);
      writeFileSync(join(repo, "app.ts"), "export const version = 3;\n", "utf-8");
      git(repo, ["add", "app.ts"]);

      await expect(
        commitWorktree({
          worktreePath: repo,
          message: "feat: should be blocked by pre-commit hook",
        }),
      ).rejects.toThrow(/HOOK_REJECTED: lint failed/);

      expect(git(repo, ["rev-parse", "HEAD"])).toBe(headBefore);
    }
  });

  it("checkoutBranch creates & switches branches cleanly and rejects --flag ref injection", async () => {
    const repo = makeTempRepo("nous-checkout");

    const created = await checkoutBranch({
      worktreePath: repo,
      branch: "feat/ship-test",
      create: true,
      baseRef: "main",
    });
    expect(created.branch).toBe("feat/ship-test");
    expect(created.created).toBe(true);
    expect(created.headSha).toMatch(/^[0-9a-f]{40}$/);
    expect(git(repo, ["symbolic-ref", "--short", "HEAD"])).toBe("feat/ship-test");

    const switched = await checkoutBranch({
      worktreePath: repo,
      branch: "main",
      create: false,
    });
    expect(switched.branch).toBe("main");
    expect(switched.created).toBe(false);
    expect(git(repo, ["symbolic-ref", "--short", "HEAD"])).toBe("main");

    // Reject flag injection in branch and baseRef
    await expect(
      checkoutBranch({ worktreePath: repo, branch: "--detach" }),
    ).rejects.toThrow(/must not start with "-"/i);
    await expect(
      checkoutBranch({ worktreePath: repo, branch: "feat/ok", create: true, baseRef: "--orphan" }),
    ).rejects.toThrow(/must not start with "-"/i);
  });

  it("pushWorktree forbids force-push flags/refspecs and pushes cleanly to a local bare remote", async () => {
    const repo = makeTempRepo("nous-push-src");
    const bareRemote = join(
      tmpdir(),
      `nous-push-bare-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.git`,
    );
    mkdirSync(bareRemote, { recursive: true });
    dirs.push(bareRemote);
    git(bareRemote, ["init", "--bare"]);
    git(repo, ["remote", "add", "origin", bareRemote]);

    // Reject force flags / refspecs
    await expect(
      pushWorktree({
        worktreePath: repo,
        remote: "origin",
        branch: "+main",
      }),
    ).rejects.toThrow(/FORCE_PUSH_FORBIDDEN/);

    await expect(
      pushWorktree({
        worktreePath: repo,
        remote: "--force",
      }),
    ).rejects.toThrow(/FORCE_PUSH_FORBIDDEN/);

    await expect(
      pushWorktree({
        worktreePath: repo,
        remote: "origin",
        branch: "main",
        ...({ force: true } as Record<string, unknown>),
      }),
    ).rejects.toThrow(/FORCE_PUSH_FORBIDDEN/);

    // Clean push with setUpstream
    const pushed = await pushWorktree({
      worktreePath: repo,
      remote: "origin",
      setUpstream: true,
    });
    expect(pushed.remote).toBe("origin");
    expect(pushed.branch).toBe("main");
    expect(git(bareRemote, ["rev-parse", "refs/heads/main"])).toBe(git(repo, ["rev-parse", "HEAD"]));

    // Subsequent commit & push on feature branch
    await checkoutBranch({ worktreePath: repo, branch: "feat/push-check", create: true });
    writeFileSync(join(repo, "app.ts"), "export const version = 99;\n", "utf-8");
    await commitWorktree({ worktreePath: repo, message: "feat: push check", stageAll: true });
    const pushedFeat = await pushWorktree({
      worktreePath: repo,
      remote: "origin",
      branch: "feat/push-check",
      setUpstream: true,
    });
    expect(pushedFeat.branch).toBe("feat/push-check");
    expect(git(bareRemote, ["rev-parse", "refs/heads/feat/push-check"])).toBe(
      git(repo, ["rev-parse", "HEAD"]),
    );
  });

  it("getWorktreePrStatus gracefully returns { available: false } when gh is unavailable and parses valid PR JSON cleanly", async () => {
    const repo = makeTempRepo("nous-pr-status");

    // 1. Missing gh binary -> never throws
    const missing = await getWorktreePrStatus({
      worktreePath: repo,
      ghBinary: "nonexistent-gh-binary-for-nous-test",
    });
    expect(missing.available).toBe(false);
    expect(missing.reason).toBe("gh_not_installed");

    // 2. Non-existent directory -> never throws
    const missingDir = await getWorktreePrStatus({
      worktreePath: join(repo, "does-not-exist"),
    });
    expect(missingDir.available).toBe(false);
    expect(missingDir.reason).toBe("worktree_not_found");

    // 3. Valid gh JSON output -> parses PR metadata and summarizes statusCheckRollup
    if (process.platform !== "win32") {
      const mockGh = join(repo, "mock-gh.sh");
      writeFileSync(
        mockGh,
        `#!/bin/sh
cat <<'EOF'
{"number":104,"url":"https://github.com/dawnforge2026/nous/pull/104","state":"OPEN","title":"feat: git ship studio","isDraft":false,"statusCheckRollup":[{"conclusion":"SUCCESS"},{"conclusion":"SUCCESS"},{"status":"IN_PROGRESS"}]}
EOF
`,
        "utf-8",
      );
      chmodSync(mockGh, 0o755);

      const okPr = await getWorktreePrStatus({
        worktreePath: repo,
        ghBinary: mockGh,
      });
      expect(okPr).toEqual({
        available: true,
        number: 104,
        url: "https://github.com/dawnforge2026/nous/pull/104",
        state: "OPEN",
        title: "feat: git ship studio",
        isDraft: false,
        checks: {
          total: 3,
          passed: 2,
          failed: 0,
          pending: 1,
          conclusion: "pending",
        },
      });
    }
  });
});
