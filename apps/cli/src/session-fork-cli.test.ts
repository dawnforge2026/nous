import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "@nous/hub";
import { NodeAgent } from "@nous/node-agent";
import { buildCli } from "./index.js";

const execFileAsync = promisify(execFile);

const TEST_GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Nous CLI Test",
  GIT_AUTHOR_EMAIL: "cli-test@nous.local",
  GIT_COMMITTER_NAME: "Nous CLI Test",
  GIT_COMMITTER_EMAIL: "cli-test@nous.local",
};

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, env: TEST_GIT_ENV });
  return stdout;
}

async function runCliJson(argv: string[]): Promise<unknown> {
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args.map((a) => String(a)).join(" "));
  };
  try {
    const cli = buildCli();
    cli.exitOverride();
    await cli.parseAsync(["node", "nous", ...argv]);
  } finally {
    console.log = origLog;
  }
  return JSON.parse(logs.join("\n"));
}

describe("@nous/cli Wave 2B: nous sessions fork & nous worktrees clone-cow", () => {
  const tempDirs: string[] = [];
  let hub: HubServer | null = null;
  let agent: NodeAgent | null = null;

  function mkDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(dir, { recursive: true });
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    if (agent) {
      await agent.stop();
      agent = null;
    }
    if (hub) {
      await hub.stop();
      hub = null;
    }
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("executes `nous sessions fork` and `nous worktrees clone-cow` end-to-end against a live Hub + NodeAgent", async () => {
    const root = mkDir("nous-cli-fork-e2e");
    const repoDir = join(root, "repo");
    const srcWtDir = join(root, "wt-src");
    mkdirSync(repoDir, { recursive: true });

    await git(repoDir, ["init", "-b", "main"]);
    await git(repoDir, ["config", "core.autocrlf", "false"]);
    writeFileSync(join(repoDir, ".gitignore"), ".env.local\n");
    writeFileSync(join(repoDir, ".worktreeinclude"), ".env.local\n");
    writeFileSync(join(repoDir, "main.ts"), "export const v = 1;\n");
    await git(repoDir, ["add", ".gitignore", ".worktreeinclude", "main.ts"]);
    await git(repoDir, ["commit", "-m", "init"]);
    await git(repoDir, ["worktree", "add", "-b", "feat/src", srcWtDir]);
    writeFileSync(join(srcWtDir, ".env.local"), "LOCAL_FLAG=ok\n");
    writeFileSync(join(srcWtDir, "main.ts"), "export const v = 2; // dirty\n");

    hub = new HubServer({
      dbPath: ":memory:",
      port: 0,
      apiToken: "cli-fork-token",
    });
    await hub.start();

    agent = new NodeAgent({
      nodeId: "node-cli-fork",
      name: "CLI Fork Node",
      hubWsUrl: hub.wsNodeUrl,
      keyDir: join(root, "keys"),
      allowedRoots: [root],
    });
    await agent.start();

    const project = hub.orchestrator.createProject({
      name: "cli-repo",
      nodeId: "node-cli-fork",
      repoPath: repoDir,
      defaultBranch: "main",
    });
    const srcWtRec = hub.orchestrator.recordWorktree({
      nodeId: "node-cli-fork",
      projectId: project.id,
      repoPath: repoDir,
      worktreePath: srcWtDir,
      branch: "feat/src",
      baseRef: "main",
      cowStrategy: "none",
      status: "active",
    });
    const bot = hub.orchestrator.createBot({
      id: "bot-cli",
      name: "CliBot",
      defaultNodeId: "node-cli-fork",
      defaultProvider: "codex",
      defaultModel: "gpt-5",
      homeDir: root,
    });
    const sess = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId: "node-cli-fork",
      projectId: project.id,
      worktreeId: srcWtRec.id,
      worktreePath: srcWtDir,
      branchName: "feat/src",
      title: "CLI Source Session",
    });

    const t1 = hub.orchestrator.submitTurn({
      callerId: "cli-test",
      requestId: "r1",
      sessionId: sess.id,
      userPrompt: "Turn 1 prompt",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "done",
        finalText: "Turn 1 done",
      },
    });
    const t2 = hub.orchestrator.submitTurn({
      callerId: "cli-test",
      requestId: "r2",
      sessionId: sess.id,
      userPrompt: "Turn 2 prompt",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: t2.runId,
      generation: t2.generation,
      event: {
        type: "done",
        finalText: "Turn 2 done",
      },
    });

    // 1. `nous sessions fork` with --at-turn, --clone-worktree, --branch, --no-uncommitted, --json
    const forkedWt = join(root, "wt-cli-forked");
    const forkOut = (await runCliJson([
      "--hub",
      hub.baseUrl,
      "--token",
      "cli-fork-token",
      "--json",
      "sessions",
      "fork",
      sess.id,
      "--at-turn",
      "1",
      "--title",
      "Forked From CLI",
      "--clone-worktree",
      "--branch",
      "fork/cli-branch",
      "--target",
      forkedWt,
      "--no-uncommitted",
    ])) as {
      session: { id: string; edgeKind: string; forkedFromSessionId: string; forkedAtTurn: number };
      worktree: { clonedFromWorktreeId: string; branch: string };
      strategy: string;
      copiedTurns: number;
    };

    expect(forkOut.session.edgeKind).toBe("fork");
    expect(forkOut.session.forkedFromSessionId).toBe(sess.id);
    expect(forkOut.session.forkedAtTurn).toBe(1);
    expect(forkOut.copiedTurns).toBe(1);
    expect(forkOut.strategy).toBe("continuity_brief");
    expect(forkOut.worktree.clonedFromWorktreeId).toBe(srcWtRec.id);
    expect(forkOut.worktree.branch).toBe("fork/cli-branch");
    expect(readFileSync(join(forkedWt, ".env.local"), "utf-8")).toBe("LOCAL_FLAG=ok\n");
    // --no-uncommitted kept clean HEAD on forkedWt while source kept dirty change!
    expect(readFileSync(join(forkedWt, "main.ts"), "utf-8")).toBe("export const v = 1;\n");
    expect(readFileSync(join(srcWtDir, "main.ts"), "utf-8")).toBe("export const v = 2; // dirty\n");

    // 2. `nous worktrees clone-cow` preserving uncommitted edits
    const cowTarget = join(root, "wt-cli-cow");
    const cowOut = (await runCliJson([
      "--hub",
      hub.baseUrl,
      "--token",
      "cli-fork-token",
      "--json",
      "worktrees",
      "clone-cow",
      "--node",
      "node-cli-fork",
      "--source",
      srcWtDir,
      "--branch",
      "fork/cli-cow-dirty",
      "--target",
      cowTarget,
    ])) as {
      worktree: { branch: string; clonedFromWorktreeId: string };
      clone: { materializedMode: string };
    };

    expect(cowOut.worktree.branch).toBe("fork/cli-cow-dirty");
    expect(cowOut.worktree.clonedFromWorktreeId).toBe(srcWtRec.id);
    expect(cowOut.clone.materializedMode).toBe("working_tree");
    expect(existsSync(join(cowTarget, ".git"))).toBe(true);
    expect(readFileSync(join(cowTarget, "main.ts"), "utf-8")).toBe("export const v = 2; // dirty\n");
  }, 30_000);
});
