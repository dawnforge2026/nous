import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runGit } from "@nous/git-workspace";
import { HubServer } from "@nous/hub";
import { NodeAgent } from "./index.js";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_AGENT = join(__dirname, "..", "..", "..", "spikes", "src", "mock-acp-agent.ts");

async function waitFor<T>(
  check: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 15_000,
  stepMs = 40,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe("PR #16 Cockpit Backend E2E (Projects, Worktree Sessions, Diff/Rollback, Knowledge CRUD, Inbox, Thinking)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function makeDir(prefix: string): string {
    const d = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(d, { recursive: true });
    cleanups.push(() => rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return d;
  }

  it("verifies Projects -> Worktree Session -> Thinking + Checkpoint Numstat -> Zero-Path Diff/Rollback -> Bot Knowledge CRUD -> Inbox", async () => {
    const workspaceRoot = makeDir("nous-pr16-ws");
    const repoDir = join(workspaceRoot, "sample-repo");
    mkdirSync(repoDir, { recursive: true });
    const gitEnv = {
      GIT_AUTHOR_NAME: "Nous Test",
      GIT_AUTHOR_EMAIL: "test@nous.local",
      GIT_COMMITTER_NAME: "Nous Test",
      GIT_COMMITTER_EMAIL: "test@nous.local",
    };
    await runGit(repoDir, ["init", "-b", "main"], gitEnv);
    writeFileSync(join(repoDir, "index.ts"), "export const answer = 41;\n", "utf-8");
    await runGit(repoDir, ["add", "index.ts"], gitEnv);
    await runGit(repoDir, ["commit", "-m", "initial commit"], gitEnv);

    const hubDir = makeDir("nous-pr16-hub");
    const hub = new HubServer({
      port: 0,
      dbPath: join(hubDir, "hub.sqlite"),
      artifactDir: join(hubDir, "artifacts"),
      knowledgeDir: join(hubDir, "knowledge"),
      hmacSecret: "pr16-test-secret",
      defaultUseSandbox: false,
    });
    const { baseUrl, localWsNodeUrl } = await hub.start();
    cleanups.push(() => hub.stop());

    const tsxCli = require.resolve("tsx/cli");
    const nodeDir = makeDir("nous-pr16-node");
    const node = new NodeAgent({
      nodeId: "node-pr16",
      hubWsUrl: localWsNodeUrl,
      keyDir: nodeDir,
      name: "Workstation",
      allowedRoots: [workspaceRoot],
      acpPermissionPolicy: "bypass",
      providers: [
        {
          id: "mock-acp",
          command: process.execPath,
          args: [tsxCli, MOCK_AGENT],
        },
      ],
    });
    await node.start();
    cleanups.push(() => node.stop());

    const authHeaders = (extra?: Record<string, string>): Record<string, string> => ({
      authorization: `Bearer ${hub.apiToken}`,
      ...(extra ?? {}),
    });

    const nodeId = await waitFor(async () => {
      const res = await fetch(`${baseUrl}/api/v1/nodes`, { headers: authHeaders() });
      const data = (await res.json()) as { nodes?: Array<{ id: string; status: string }> };
      return data.nodes?.find((n) => n.status === "online")?.id;
    });

    // 1. Create Bot
    const botRes = await fetch(`${baseUrl}/api/v1/bots`, {
      method: "POST",
      headers: authHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({
        name: "Cockpit Dev",
        defaultNodeId: nodeId,
        defaultProvider: "mock-acp",
        defaultModel: "mock-v1",
        homeDir: workspaceRoot,
      }),
    });
    expect(botRes.status).toBe(201);
    const { bot } = (await botRes.json()) as { bot: { id: string; slug: string } };

    // 2. Register Project (validates allowedRoots + live Git repo via node RPC)
    const badProj = await fetch(`${baseUrl}/api/v1/projects`, {
      method: "POST",
      headers: authHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({
        name: "escape",
        nodeId,
        repoPath: "/definitely/outside/root",
      }),
    });
    expect(badProj.status).toBe(400);

    const projRes = await fetch(`${baseUrl}/api/v1/projects`, {
      method: "POST",
      headers: authHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({
        name: "sample-repo",
        nodeId,
        repoPath: repoDir,
        defaultBranch: "main",
        defaultBotId: bot.id,
      }),
    });
    expect(projRes.status).toBe(201);
    const { project } = (await projRes.json()) as { project: { id: string } };

    // 3. One-click Project Worktree Session
    const psRes = await fetch(`${baseUrl}/api/v1/projects/${project.id}/sessions`, {
      method: "POST",
      headers: authHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({
        mode: "new_worktree",
        branch: "feat/cockpit-e2e",
        title: "Cockpit E2E Thread",
        source: "desktop",
      }),
    });
    expect(psRes.status).toBe(201);
    const { session } = (await psRes.json()) as {
      session: { id: string; worktreePath: string; branchName: string; projectId: string };
    };
    expect(session.projectId).toBe(project.id);
    expect(session.branchName).toBe("feat/cockpit-e2e");
    expect(existsSync(session.worktreePath)).toBe(true);

    // 4. Modify worktree file and send Turn 1 WITHOUT passing manual cwd -> inherits worktreePath!
    writeFileSync(
      join(session.worktreePath, "index.ts"),
      "export const answer = 42;\nexport const ok = true;\n",
      "utf-8",
    );
    const t1Res = await fetch(`${baseUrl}/api/v1/sessions/${session.id}/turns`, {
      method: "POST",
      headers: authHeaders({ "content-type": "application/json", "idempotency-key": "pr16-t1" }),
      body: JSON.stringify({ userPrompt: "[ECHO_PROMPT] Update answer to 42" }),
    });
    expect(t1Res.status).toBe(202);

    const cp1 = await waitFor(async () => {
      const evRes = await fetch(`${baseUrl}/api/v1/sessions/${session.id}/events?tail=50`, {
        headers: authHeaders(),
      });
      const data = (await evRes.json()) as { events: Array<{ kind: string; payload: Record<string, unknown> }> };
      const cp = data.events.find((e) => e.kind === "checkpoint" && e.payload.turnIndex === 1);
      return cp ? { cp, events: data.events } : null;
    });

    // Verify persisted capped thinkingText on assistant_final (emitted by real mock-acp-agent)
    const finalEv = cp1.events.find((e) => e.kind === "assistant_final");
    expect(typeof finalEv?.payload.thinkingText).toBe("string");
    expect(String(finalEv?.payload.thinkingText ?? "")).toContain("Analyzing request");

    // Verify checkpoint numstat metadata
    expect(cp1.cp.payload.filesChanged).toBe(1);
    expect(cp1.cp.payload.additions).toBe(2);
    expect(cp1.cp.payload.deletions).toBe(1);
    expect(cp1.cp.payload.prevRefName).toBe("HEAD");

    // 5. Fetch Diff WITHOUT manual worktreePath query param!
    const diffRes = await fetch(
      `${baseUrl}/api/v1/sessions/${session.id}/diff?from=HEAD&to=${encodeURIComponent(String(cp1.cp.payload.refName))}`,
      { headers: authHeaders() },
    );
    expect(diffRes.status).toBe(200);
    const { diff } = (await diffRes.json()) as { diff: string };
    expect(diff).toContain("+export const answer = 42;");

    // 6. Modify worktree to 999, send Turn 2, then atomic Rollback back to Turn 1 WITHOUT manual worktreePath!
    writeFileSync(join(session.worktreePath, "index.ts"), "export const answer = 999;\n", "utf-8");
    await fetch(`${baseUrl}/api/v1/sessions/${session.id}/turns`, {
      method: "POST",
      headers: authHeaders({ "content-type": "application/json", "idempotency-key": "pr16-t2" }),
      body: JSON.stringify({ userPrompt: "[ECHO_PROMPT] Overwrite answer to 999" }),
    });
    await waitFor(async () => {
      const evRes = await fetch(`${baseUrl}/api/v1/sessions/${session.id}/events?tail=50`, {
        headers: authHeaders(),
      });
      const data = (await evRes.json()) as { events: Array<{ kind: string; payload: Record<string, unknown> }> };
      return data.events.find((e) => e.kind === "checkpoint" && e.payload.turnIndex === 2);
    });
    expect(readFileSync(join(session.worktreePath, "index.ts"), "utf-8")).toContain("999");

    const rbRes = await fetch(`${baseUrl}/api/v1/sessions/${session.id}/rollback`, {
      method: "POST",
      headers: authHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({
        targetTurnIndex: 1,
        refName: String(cp1.cp.payload.refName),
      }),
    });
    expect(rbRes.status).toBe(200);
    expect(readFileSync(join(session.worktreePath, "index.ts"), "utf-8")).toContain("42");

    // 7. Bot Knowledge Direct-Edit CRUD + Secret Guard + Revert
    const treeRes = await fetch(`${baseUrl}/api/v1/bots/${bot.id}/knowledge/tree`, {
      headers: authHeaders(),
    });
    expect(treeRes.status).toBe(200);
    const tree = (await treeRes.json()) as { files: Array<{ path: string }>; globalFiles: Array<{ path: string }> };
    expect(tree.files.some((f) => f.path.endsWith("/SOUL.md"))).toBe(true);

    const writeRes = await fetch(`${baseUrl}/api/v1/bots/${bot.id}/knowledge/file`, {
      method: "PUT",
      headers: authHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({
        path: "SOUL.md",
        content: "# Cockpit Dev\n\nAlways write clean TypeScript.\n",
      }),
    });
    expect(writeRes.status).toBe(200);
    const writeJson = (await writeRes.json()) as { commitOid: string; changed: boolean };
    expect(writeJson.changed).toBe(true);

    // Secret Guard blocks leaked API key
    const secretRes = await fetch(`${baseUrl}/api/v1/bots/${bot.id}/knowledge/file`, {
      method: "PUT",
      headers: authHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({
        path: "SOUL.md",
        content: "OPENAI_API_KEY=sk-1234567890abcdef1234567890\n",
      }),
    });
    expect(secretRes.status).toBe(400);

    // Unified Inbox API responds cleanly
    const inboxRes = await fetch(`${baseUrl}/api/v1/inbox`, { headers: authHeaders() });
    expect(inboxRes.status).toBe(200);
    const inbox = (await inboxRes.json()) as { totalCount: number; pendingApprovals: unknown[] };
    expect(typeof inbox.totalCount).toBe("number");
    expect(Array.isArray(inbox.pendingApprovals)).toBe(true);
  }, 30_000);
});
