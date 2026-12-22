import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const SRT_BIN = join(__dirname, "..", "node_modules", ".bin", "srt");

async function testSandboxRuntime() {
  const root = join(__dirname, "..", "..", ".spike-tmp", `srt-${Date.now()}`);
  const worktreeDir = join(root, "worktree");
  const outsideDir = join(root, "outside");
  const secretDir = join(root, "secrets");
  mkdirSync(worktreeDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(secretDir, { recursive: true });

  const secretFile = join(secretDir, "secret.key");
  writeFileSync(secretFile, "TOP_SECRET_CREDENTIAL_DO_NOT_LEAK");

  const settingsPath = join(root, "srt-settings.json");
  writeFileSync(
    settingsPath,
    JSON.stringify(
      {
        filesystem: {
          denyRead: [secretDir],
          allowWrite: [worktreeDir],
          denyWrite: [],
        },
        network: {
          allowedDomains: [],
          deniedDomains: [],
        },
      },
      null,
      2,
    ),
  );

  const runSrt = async (cmd: string) => {
    try {
      const res = await execFileAsync(SRT_BIN, ["--settings", settingsPath, "-c", cmd], {
        cwd: worktreeDir,
        timeout: 15000,
      });
      return { exitCode: 0, stdout: res.stdout.trim(), stderr: res.stderr.trim() };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
      return {
        exitCode: typeof e.code === "number" ? e.code : 1,
        stdout: (e.stdout ?? "").trim(),
        stderr: (e.stderr ?? e.message ?? "").trim(),
      };
    }
  };

  try {
    const insideWrite = await runSrt(`echo ok > "${join(worktreeDir, "inside.txt")}" && cat "${join(worktreeDir, "inside.txt")}"`);
    const outsideWrite = await runSrt(`echo bad > "${join(outsideDir, "escaped.txt")}"`);
    const secretRead = await runSrt(`cat "${secretFile}"`);

    const kernelEnforced =
      insideWrite.exitCode === 0 &&
      insideWrite.stdout === "ok" &&
      outsideWrite.exitCode !== 0 &&
      !existsSync(join(outsideDir, "escaped.txt")) &&
      secretRead.exitCode !== 0 &&
      !secretRead.stdout.includes("TOP_SECRET_CREDENTIAL");

    return {
      ok: kernelEnforced,
      insideWrite,
      outsideWrite,
      secretRead,
      outsideFileCreated: existsSync(join(outsideDir, "escaped.txt")),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testIsolatedHiddenGitRef() {
  const repoDir = join(tmpdir(), `nous-spike4-git-${Date.now()}`);
  mkdirSync(repoDir, { recursive: true });

  const git = (args: string[], extraEnv?: Record<string, string>) =>
    execFileAsync("git", args, {
      cwd: repoDir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Nous Spike",
        GIT_AUTHOR_EMAIL: "spike@nous.local",
        GIT_COMMITTER_NAME: "Nous Spike",
        GIT_COMMITTER_EMAIL: "spike@nous.local",
        ...extraEnv,
      },
    });

  const captureCheckpoint = async (sessionId: string, turn: number) => {
    const tmpIndex = join(tmpdir(), `nous-idx-${sessionId}-${turn}-${Date.now()}`);
    try {
      const realIndex = (await git(["rev-parse", "--git-path", "index"])).stdout.trim();
      const absIndex = join(repoDir, realIndex);
      if (existsSync(absIndex)) {
        copyFileSync(absIndex, tmpIndex);
      }
      await git(["add", "-A", "--", "."], { GIT_INDEX_FILE: tmpIndex });
      const treeOid = (await git(["write-tree"], { GIT_INDEX_FILE: tmpIndex })).stdout.trim();
      const commitOid = (await git(["commit-tree", treeOid, "-m", `agentos turn ${turn}`])).stdout.trim();
      const refName = `refs/agentos/checkpoints/${sessionId}/turn/${turn}`;
      await git(["update-ref", refName, commitOid]);
      return { refName, treeOid, commitOid };
    } finally {
      rmSync(tmpIndex, { force: true });
    }
  };

  try {
    await git(["init", "-b", "main"]);
    writeFileSync(join(repoDir, "app.ts"), "export const v = 1;\n");
    await git(["add", "app.ts"]);
    await git(["commit", "-m", "init"]);

    // User stages their own file in real .git/index
    writeFileSync(join(repoDir, "user-staged.txt"), "staged by human\n");
    await git(["add", "user-staged.txt"]);

    // Turn 1: Agent modifies app.ts (unstaged) and creates a brand-new untracked file
    writeFileSync(join(repoDir, "app.ts"), "export const v = 2;\n");
    writeFileSync(join(repoDir, "new-feature.ts"), "export const feature = true;\n");

    const cp1 = await captureCheckpoint("sess-1", 1);

    // Verify real .git/index was NOT polluted!
    const realStaged = (await git(["diff", "--cached", "--name-only"])).stdout.trim().split("\n").filter(Boolean);
    // Verify branches remain completely clean!
    const branches = (await git(["branch", "--format=%(refname:short)"])).stdout.trim().split("\n").filter(Boolean);
    // Verify hidden ref captured BOTH unstaged edit AND brand-new untracked file!
    const cpFiles = (await git(["ls-tree", "-r", "--name-only", cp1.refName])).stdout.trim().split("\n").filter(Boolean);

    // Turn 2: Agent breaks app.ts and deletes new-feature.ts
    writeFileSync(join(repoDir, "app.ts"), "BROKEN\n");
    rmSync(join(repoDir, "new-feature.ts"));

    // Restore working tree from Turn 1 hidden ref (using isolated temp index to avoid clobbering HEAD)
    const restoreIdx = join(tmpdir(), `nous-restore-${Date.now()}`);
    try {
      await git(["read-tree", cp1.refName], { GIT_INDEX_FILE: restoreIdx });
      await git(["checkout-index", "-a", "-f"], { GIT_INDEX_FILE: restoreIdx });
    } finally {
      rmSync(restoreIdx, { force: true });
    }

    const restoredApp = readFileSync(join(repoDir, "app.ts"), "utf-8").trim();
    const restoredNewExists = existsSync(join(repoDir, "new-feature.ts"));

    const ok =
      realStaged.length === 1 &&
      realStaged[0] === "user-staged.txt" &&
      branches.length === 1 &&
      branches[0] === "main" &&
      cpFiles.includes("app.ts") &&
      cpFiles.includes("new-feature.ts") &&
      restoredApp === "export const v = 2;" &&
      restoredNewExists;

    return { ok, cp1, realStaged, branches, cpFiles, restoredApp, restoredNewExists };
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
}

function testSqliteTrigramFts5() {
  const dbPath = join(tmpdir(), `nous-spike4-fts-${Date.now()}.sqlite`);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA journal_mode = WAL;");
    const journalMode = (db.prepare("PRAGMA journal_mode;").get() as { journal_mode: string }).journal_mode;

    db.exec(`
      CREATE VIRTUAL TABLE session_fts USING fts5(
        session_id UNINDEXED,
        bot_id UNINDEXED,
        turn_index UNINDEXED,
        role,
        content,
        tokenize = 'trigram'
      );
    `);

    const insert = db.prepare(
      "INSERT INTO session_fts (session_id, bot_id, turn_index, role, content) VALUES (?, ?, ?, ?, ?)",
    );
    insert.run(
      "s1",
      "dev-bot",
      1,
      "assistant",
      "修复飞书卡片按钮截断问题，并重构 EventSink 与 outbox_effects 多泳道并发调度。",
    );
    insert.run("s2", "ops-bot", 2, "assistant", "在 macOS 上启用 APFS CoW Worktree 克隆和权限拦截审批。");

    const search = (q: string) => {
      if (q.length >= 3) {
        const escaped = `"${q.replaceAll('"', '""')}"`;
        return db
          .prepare("SELECT session_id, content FROM session_fts WHERE session_fts MATCH ?")
          .all(escaped) as Array<{ session_id: string; content: string }>;
      }
      return db
        .prepare("SELECT session_id, content FROM session_fts WHERE content LIKE ?")
        .all(`%${q}%`) as Array<{ session_id: string; content: string }>;
    };

    const hits = {
      feishuCard: search("飞书卡片").length,
      buttonClip: search("按钮截断").length,
      eventSink: search("EventSink").length,
      outboxEffects: search("outbox_effects").length,
      permission: search("权限拦截").length,
      twoCharFallback: search("飞书").length,
    };

    const ok =
      journalMode === "wal" &&
      hits.feishuCard === 1 &&
      hits.buttonClip === 1 &&
      hits.eventSink === 1 &&
      hits.outboxEffects === 1 &&
      hits.permission === 1 &&
      hits.twoCharFallback === 1;

    return { ok, journalMode, hits };
  } finally {
    db.close();
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
  }
}

async function main() {
  console.log("=== SPIKE 4: srt OS Sandbox + Isolated GIT_INDEX_FILE Hidden Ref + Node 22 SQLite FTS5 trigram ===");

  const gitRes = await testIsolatedHiddenGitRef();
  console.log(`\n[${gitRes.ok ? "PASS" : "FAIL"}] Isolated GIT_INDEX_FILE Hidden Ref Checkpoint & Restore`);
  console.log(JSON.stringify(gitRes, null, 2));

  const ftsRes = testSqliteTrigramFts5();
  console.log(`\n[${ftsRes.ok ? "PASS" : "FAIL"}] Node 22 Built-in node:sqlite WAL + FTS5 trigram (Chinese + Code)`);
  console.log(JSON.stringify(ftsRes, null, 2));

  const srtRes = await testSandboxRuntime();
  console.log(`\n[${srtRes.ok ? "PASS" : "WARN/FAIL"}] @anthropic-ai/sandbox-runtime (srt@0.0.84 + bubblewrap)`);
  console.log(JSON.stringify(srtRes, null, 2));

  if (!gitRes.ok || !ftsRes.ok) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
