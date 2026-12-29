import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { restoreCheckpoint } from "@nous/git-workspace";
import { HubServer } from "@nous/hub";
import { NodeAgent } from "./node-agent.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

describe("@nous/node-agent Git Ship Studio E2E (commit, discard, checkout, push, pr-status + readOnlyRoots hard-deny)", () => {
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

  it("executes full Git Ship Studio lifecycle end-to-end and hard-denies all 4 mutations in readOnlyRoots", async () => {
    const root = makeDir("nous-ship-e2e");
    const hubDir = join(root, "hub");
    const writableRepo = join(root, "writable-repo");
    const bareRemote = join(root, "remote.git");
    const readOnlyRepo = join(root, "readonly-repo");
    const outsideRepo = makeDir("nous-ship-outside");

    mkdirSync(hubDir, { recursive: true });
    mkdirSync(writableRepo, { recursive: true });
    mkdirSync(bareRemote, { recursive: true });
    mkdirSync(readOnlyRepo, { recursive: true });

    git(bareRemote, ["init", "--bare"]);

    git(writableRepo, ["init", "-b", "main"]);
    git(writableRepo, ["config", "user.email", "dev@example.com"]);
    git(writableRepo, ["config", "user.name", "Ship E2E"]);
    git(writableRepo, ["config", "core.hooksPath", join(writableRepo, ".git", "hooks")]);
    git(writableRepo, ["remote", "add", "origin", bareRemote]);
    writeFileSync(join(writableRepo, "index.ts"), "export const v = 1;\n");
    git(writableRepo, ["add", "."]);
    git(writableRepo, ["commit", "-m", "chore: base"]);

    git(readOnlyRepo, ["init", "-b", "main"]);
    git(readOnlyRepo, ["config", "user.email", "dev@example.com"]);
    git(readOnlyRepo, ["config", "user.name", "Ship E2E"]);
    writeFileSync(join(readOnlyRepo, "locked.ts"), "export const locked = 1;\n");
    git(readOnlyRepo, ["add", "."]);
    git(readOnlyRepo, ["commit", "-m", "chore: locked"]);
    writeFileSync(join(readOnlyRepo, "locked.ts"), "export const locked = 2;\n");

    const apiToken = "ship-studio-e2e-token";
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
      nodeId: "node-e2e-ship",
      name: "node-e2e-ship",
      hubWsUrl: info.localWsNodeUrl,
      keyDir: join(root, "keys"),
      allowedRoots: [root],
      readOnlyRoots: [readOnlyRepo],
    });
    await node.start();
    cleanups.push(() => node.stop());

    const deadline = Date.now() + 5000;
    while (hub.orchestrator.getNode("node-e2e-ship")?.status !== "online" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(hub.orchestrator.getNode("node-e2e-ship")?.status).toBe("online");

    const headers = {
      authorization: `Bearer ${apiToken}`,
      "content-type": "application/json",
    };

    // 1. Checkout new branch
    const checkoutRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-e2e-ship/worktrees/checkout`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worktreePath: writableRepo, branch: "feat/e2e-ship", create: true }),
    });
    expect(checkoutRes.status).toBe(200);
    const checkoutData = (await checkoutRes.json()) as { branch: string; created: boolean };
    expect(checkoutData.branch).toBe("feat/e2e-ship");
    expect(checkoutData.created).toBe(true);

    // 2. Edit + Discard -> captures safety checkpoint first, then restores cleanly
    const editedContent = "export const v = 777; // discardable\n";
    writeFileSync(join(writableRepo, "index.ts"), editedContent);
    const discardRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-e2e-ship/worktrees/discard`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worktreePath: writableRepo, paths: ["index.ts"] }),
    });
    expect(discardRes.status).toBe(200);
    const discardData = (await discardRes.json()) as {
      discardedPaths: string[];
      safetyCheckpointRef: string;
    };
    expect(discardData.discardedPaths).toEqual(["index.ts"]);
    expect(readFileSync(join(writableRepo, "index.ts"), "utf-8")).toBe("export const v = 1;\n");
    // Prove recovery via safetyCheckpointRef
    await restoreCheckpoint(writableRepo, discardData.safetyCheckpointRef);
    expect(readFileSync(join(writableRepo, "index.ts"), "utf-8")).toBe(editedContent);

    // 3. Commit recovered edit via stageAll
    const commitRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-e2e-ship/worktrees/commit`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        worktreePath: writableRepo,
        message: "feat: ship e2e commit",
        stageAll: true,
      }),
    });
    expect(commitRes.status).toBe(200);
    const commitData = (await commitRes.json()) as { commitSha: string; branch: string };
    expect(commitData.branch).toBe("feat/e2e-ship");
    expect(commitData.commitSha).toBe(git(writableRepo, ["rev-parse", "HEAD"]));

    // 4. Push to local bare remote
    const pushRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-e2e-ship/worktrees/push`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        worktreePath: writableRepo,
        remote: "origin",
        setUpstream: true,
      }),
    });
    expect(pushRes.status).toBe(200);
    expect(git(bareRemote, ["rev-parse", "refs/heads/feat/e2e-ship"])).toBe(commitData.commitSha);

    // 5. pr-status returns cleanly without throwing (no GitHub remote on temp repo)
    const prRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-e2e-ship/worktrees/pr-status?worktreePath=${encodeURIComponent(writableRepo)}`,
      { headers },
    );
    expect(prRes.status).toBe(200);
    const prData = (await prRes.json()) as { available: boolean };
    expect(prData.available).toBe(false);

    // 6. Read-only pr-status SUCCEEDS on readOnlyRepo
    const roPrRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-e2e-ship/worktrees/pr-status?worktreePath=${encodeURIComponent(readOnlyRepo)}`,
      { headers },
    );
    expect(roPrRes.status).toBe(200);

    // 7. ALL 4 mutating operations are HARD-DENIED on readOnlyRepo with 403 READ_ONLY_ROOT
    for (const [ep, payload] of [
      ["commit", { worktreePath: readOnlyRepo, message: "blocked", stageAll: true }],
      ["discard", { worktreePath: readOnlyRepo, paths: ["locked.ts"] }],
      ["checkout", { worktreePath: readOnlyRepo, branch: "feat/blocked", create: true }],
      ["push", { worktreePath: readOnlyRepo }],
    ] as const) {
      const r = await fetch(`${info.baseUrl}/api/v1/nodes/node-e2e-ship/worktrees/${ep}`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      });
      expect(r.status, `${ep} must return 403 on readOnlyRepo`).toBe(403);
      expect(((await r.json()) as { error: string }).error).toBe("READ_ONLY_ROOT");
    }

    // 8. Outside allowedRoots rejected (400)
    const outRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-e2e-ship/worktrees/commit`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worktreePath: outsideRepo, message: "escape" }),
    });
    expect(outRes.status).toBe(400);
    expect(((await outRes.json()) as { error: string }).error).toBe("PATH_OUTSIDE_ALLOWED_ROOTS");
  }, 30_000);
});
