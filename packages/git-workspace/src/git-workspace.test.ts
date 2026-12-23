import { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  captureCheckpoint,
  createWorktree,
  diffCheckpoints,
  listCheckpoints,
  listWorktrees,
  pruneCheckpoints,
  removeWorktree,
  restoreCheckpoint,
  runGit,
} from "./index.js";

describe("@nous/git-workspace", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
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
  });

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
  });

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
});
