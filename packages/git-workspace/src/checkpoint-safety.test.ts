import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { captureCheckpoint, restoreCheckpoint, runGit } from "./index.js";

describe("@nous/git-workspace P0 #3: restoreCheckpoint preserves oversized untracked files & skips nested git repos", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  async function initRepo(prefix: string): Promise<string> {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    mkdirSync(dir, { recursive: true });
    dirs.push(dir);
    await runGit(dir, ["init", "-b", "main"]);
    await runGit(dir, ["config", "core.autocrlf", "false"]);
    await runGit(dir, ["config", "user.name", "Test"]);
    await runGit(dir, ["config", "user.email", "test@nous.local"]);
    writeFileSync(join(dir, "tracked.txt"), "v1\n", "utf8");
    await runGit(dir, ["add", "tracked.txt"]);
    await runGit(dir, ["commit", "-m", "initial"]);
    return dir;
  }

  it("preserves skipped oversized untracked files (>maxUntrackedFileBytes) and skips nested untracked .git repos without EISDIR", async () => {
    const repo = await initRepo("nous-cp-preserve");

    // 1. Create an oversized untracked file (>1024B test threshold) and a nested untracked git repository
    const bigFile = join(repo, "large-dataset.bin");
    const bigPayload = Buffer.alloc(4096, 0x42);
    writeFileSync(bigFile, bigPayload);

    const nestedRepo = join(repo, "nested-subrepo");
    mkdirSync(nestedRepo, { recursive: true });
    await runGit(nestedRepo, ["init", "-b", "main"]);
    await runGit(nestedRepo, ["config", "user.name", "Nested"]);
    await runGit(nestedRepo, ["config", "user.email", "nested@nous.local"]);
    writeFileSync(join(nestedRepo, "inner.txt"), "keep-me\n", "utf8");
    await runGit(nestedRepo, ["add", "inner.txt"]);
    await runGit(nestedRepo, ["commit", "-m", "nested init"]);

    // 2. Capture Turn 1 checkpoint with 1024B untracked limit
    const cp1 = await captureCheckpoint({
      worktreePath: repo,
      sessionId: "sess_cp_safe",
      turnIndex: 1,
      maxUntrackedFileBytes: 1024,
    });
    expect(cp1.skippedOversizedFiles.map((f) => f.path)).toContain("large-dataset.bin");

    // 3. Mutate tracked file and add a small normal extra untracked file
    writeFileSync(join(repo, "tracked.txt"), "v2-mutated\n", "utf8");
    writeFileSync(join(repo, "ephemeral-extra.txt"), "remove-me\n", "utf8");

    // 4. Restore Turn 1 checkpoint: must NOT delete large-dataset.bin or crash on nested-subrepo!
    const restored = await restoreCheckpoint(repo, cp1.refName, { maxUntrackedFileBytes: 1024 });
    expect(readFileSync(join(repo, "tracked.txt"), "utf8")).toBe("v1\n");
    expect(existsSync(join(repo, "ephemeral-extra.txt"))).toBe(false);
    expect(restored.removedExtraFiles).toContain("ephemeral-extra.txt");

    // Oversized untracked file is preserved intact!
    expect(existsSync(bigFile)).toBe(true);
    expect(readFileSync(bigFile).byteLength).toBe(4096);
    expect(restored.preservedOversizedFiles).toContain("large-dataset.bin");

    // Nested untracked .git repo is preserved with a warning (no EISDIR crash!)
    expect(existsSync(join(nestedRepo, "inner.txt"))).toBe(true);
    expect(restored.warnings.some((w) => w.includes("nested-subrepo"))).toBe(true);
  });
});
