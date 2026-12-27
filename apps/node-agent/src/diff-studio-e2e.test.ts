import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "@nous/hub";
import { NodeAgent } from "./node-agent.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

describe("@nous/node-agent Diff Studio E2E (commit-log, commit-diff, stage & readOnlyRoots hard-deny)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // continue cleaning up
      }
    }
  });

  function makeDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    return dir;
  }

  it("proxies commit-log & commit-diff end-to-end, allows staging in writable roots, and hard-denies worktree.stage in readOnlyRoots with READ_ONLY_ROOT", async () => {
    const root = makeDir("nous-diff-studio-e2e");
    const hubDir = join(root, "hub");
    const writableRepo = join(root, "writable-repo");
    const readOnlyRepo = join(root, "readonly-repo");
    mkdirSync(hubDir, { recursive: true });
    mkdirSync(writableRepo, { recursive: true });
    mkdirSync(readOnlyRepo, { recursive: true });

    // Seed writable repo with main + feature branch commits + uncommitted file
    git(writableRepo, ["init", "-b", "main"]);
    git(writableRepo, ["config", "user.email", "dev@example.com"]);
    git(writableRepo, ["config", "user.name", "E2E Dev"]);
    writeFileSync(join(writableRepo, "README.md"), "# base\n");
    git(writableRepo, ["add", "."]);
    git(writableRepo, ["commit", "-m", "chore: base"]);
    git(writableRepo, ["checkout", "-b", "feat/studio"]);
    writeFileSync(join(writableRepo, "feature.ts"), "export const studio = true;\n");
    git(writableRepo, ["add", "feature.ts"]);
    git(writableRepo, ["commit", "-m", "feat: add studio module"]);
    const featSha = git(writableRepo, ["rev-parse", "HEAD"]);
    writeFileSync(join(writableRepo, "wip.ts"), "export const wip = 1;\n");

    // Seed read-only repo with 1 commit + 1 modified file
    git(readOnlyRepo, ["init", "-b", "main"]);
    git(readOnlyRepo, ["config", "user.email", "dev@example.com"]);
    git(readOnlyRepo, ["config", "user.name", "E2E Dev"]);
    writeFileSync(join(readOnlyRepo, "locked.txt"), "v1\n");
    git(readOnlyRepo, ["add", "."]);
    git(readOnlyRepo, ["commit", "-m", "init locked"]);
    writeFileSync(join(readOnlyRepo, "locked.txt"), "v2\n");

    const apiToken = "diff-studio-e2e-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(hubDir, "hub.sqlite"),
      artifactDir: join(hubDir, "artifacts"),
      knowledgeDir: join(hubDir, "knowledge"),
      apiToken,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 40,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    const node = new NodeAgent({
      nodeId: "node-e2e-diff",
      name: "node-e2e-diff",
      hubWsUrl: info.localWsNodeUrl,
      keyDir: join(root, "keys"),
      allowedRoots: [root],
      readOnlyRoots: [readOnlyRepo],
    });
    await node.start();
    cleanups.push(() => node.stop());

    // Wait for node registration
    const deadline = Date.now() + 5000;
    while (hub.orchestrator.getNode("node-e2e-diff")?.status !== "online" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(hub.orchestrator.getNode("node-e2e-diff")?.status).toBe("online");

    const headers = {
      authorization: `Bearer ${apiToken}`,
      "content-type": "application/json",
    };

    // 1. commit-log on writableRepo ahead of main
    const logRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-e2e-diff/worktrees/commit-log`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worktreePath: writableRepo, baseRef: "main", limit: 20 }),
    });
    expect(logRes.status).toBe(200);
    const logData = (await logRes.json()) as {
      totalAhead: number;
      commits: Array<{ sha: string; subject: string; insertions: number }>;
    };
    expect(logData.totalAhead).toBe(1);
    expect(logData.commits[0]?.sha).toBe(featSha);
    expect(logData.commits[0]?.subject).toBe("feat: add studio module");
    expect(logData.commits[0]?.insertions).toBe(1);

    // 2. commit-diff on writableRepo
    const diffRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-e2e-diff/worktrees/commit-diff`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worktreePath: writableRepo, commitSha: featSha }),
    });
    expect(diffRes.status).toBe(200);
    const diffData = (await diffRes.json()) as { diff: string; commitSha: string; truncated: boolean };
    expect(diffData.commitSha).toBe(featSha);
    expect(diffData.diff).toContain("diff --git a/feature.ts b/feature.ts");
    expect(diffData.diff).toContain("+export const studio = true;");
    expect(diffData.truncated).toBe(false);

    // 3. stage & unstage on writableRepo
    const stageRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-e2e-diff/worktrees/stage`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worktreePath: writableRepo, paths: ["wip.ts"], action: "stage" }),
    });
    expect(stageRes.status).toBe(200);
    expect(((await stageRes.json()) as { stagedCount: number }).stagedCount).toBe(1);

    const unstageRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-e2e-diff/worktrees/stage`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worktreePath: writableRepo, paths: ["wip.ts"], action: "unstage" }),
    });
    expect(unstageRes.status).toBe(200);
    const unstaged = (await unstageRes.json()) as { stagedCount: number; untrackedCount: number };
    expect(unstaged.stagedCount).toBe(0);
    expect(unstaged.untrackedCount).toBe(1);

    // 4. L0 read-only commit-log SUCCEEDS on readOnlyRepo
    const roLogRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-e2e-diff/worktrees/commit-log`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worktreePath: readOnlyRepo }),
    });
    expect(roLogRes.status).toBe(200);

    // 5. worktree.stage HARD-DENIED on readOnlyRepo with READ_ONLY_ROOT (HTTP 403)
    const roStageRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-e2e-diff/worktrees/stage`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worktreePath: readOnlyRepo, paths: ["locked.txt"], action: "stage" }),
    });
    expect(roStageRes.status).toBe(403);
    const roBody = (await roStageRes.json()) as { error: string; message: string };
    expect(roBody.error).toBe("READ_ONLY_ROOT");
    expect(roBody.message).toContain("READ_ONLY_ROOT");
    // Confirm file remains unstaged on disk
    expect(git(readOnlyRepo, ["diff", "--cached", "--name-only"])).toBe("");
  }, 30_000);
});
