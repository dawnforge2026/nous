import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorktree, listCheckpoints, runGit } from "@nous/git-workspace";
import { HubServer } from "@nous/hub";
import { NodeAgent } from "./node-agent.js";

const TEST_GIT_ENV = {
  GIT_AUTHOR_NAME: "Nous E2E",
  GIT_AUTHOR_EMAIL: "e2e@nous.local",
  GIT_COMMITTER_NAME: "Nous E2E",
  GIT_COMMITTER_EMAIL: "e2e@nous.local",
};

function writeMockAcpAgent(dir: string): string {
  const scriptPath = join(dir, "mock-e2e-fork-acp.mjs");
  writeFileSync(
    scriptPath,
    `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const supportFork = process.env.MOCK_SUPPORT_FORK === "1";
let seq = 0;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try { req = JSON.parse(trimmed); } catch { return; }
  const { id, method, params } = req;
  if (id === undefined) return;

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: {
            resume: {},
            ...(supportFork ? { fork: {} } : {}),
          },
        },
        agentInfo: { name: "mock-e2e-fork", version: "1.0.0" },
      },
    });
    return;
  }

  if (method === "session/new") {
    seq += 1;
    send({ jsonrpc: "2.0", id, result: { sessionId: "acp_live_" + seq } });
    return;
  }

  if (method === "session/resume" || method === "session/load") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "session/fork") {
    seq += 1;
    send({
      jsonrpc: "2.0",
      id,
      result: { sessionId: "acp_forked_" + params.sessionId + "_" + seq },
    });
    return;
  }

  if (method === "session/prompt") {
    const textBlock = (params.prompt || []).find((b) => b.type === "text");
    const promptText = textBlock ? String(textBlock.text || "") : "";
    const writeMatch = /WRITE_FILE:([^\\s]+)=([^\\s]+)/.exec(promptText);
    if (writeMatch) {
      writeFileSync(join(process.cwd(), writeMatch[1]), writeMatch[2] + "\\n", "utf-8");
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "ECHO(" + params.sessionId + "): " + promptText.slice(0, 120) },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id,
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: 120, cachedReadInputTokens: 20, outputTokens: 40 },
      },
    });
    return;
  }

  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method " + method } });
});
`,
    "utf-8",
  );
  return scriptPath;
}

async function waitForSessionIdle(
  hubUrl: string,
  token: string,
  sessionId: string,
  minTurns: number,
  timeoutMs = 15_000,
): Promise<{ status: string; turnCount: number; nativeSessionRef: string | null }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${hubUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (res.ok) {
      const json = (await res.json()) as {
        session: { status: string; turnCount: number; nativeSessionRef: string | null };
      };
      if (json.session.status === "idle" && json.session.turnCount >= minTurns) {
        return json.session;
      }
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`Timed out waiting for session ${sessionId} to reach idle with >= ${minTurns} turns`);
}

describe("Wave 2B E2E: POST /api/v1/sessions/:id/fork & CoW worktree cloning", () => {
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

  it("supports native ACP fork, historical CoW worktree fork with zero-copy checkpoints, continuity fallback, and CLI commands end-to-end", async () => {
    const root = mkDir("nous-e2e-fork");
    const repoDir = join(root, "demo-repo");
    const srcWtDir = join(root, "wt-source");
    const scriptDir = mkDir("nous-e2e-scripts");
    const mockScript = writeMockAcpAgent(scriptDir);

    mkdirSync(repoDir, { recursive: true });
    await runGit(repoDir, ["init", "-b", "main"]);
    await runGit(repoDir, ["config", "core.autocrlf", "false"]);
    writeFileSync(join(repoDir, ".gitignore"), ".env.local\n");
    writeFileSync(join(repoDir, ".worktreeinclude"), ".env.local\n");
    writeFileSync(join(repoDir, "app.txt"), "baseline\n");
    await runGit(repoDir, ["add", ".gitignore", ".worktreeinclude", "app.txt"], TEST_GIT_ENV);
    await runGit(repoDir, ["commit", "-m", "initial"], TEST_GIT_ENV);
    await createWorktree({ repoPath: repoDir, worktreePath: srcWtDir, branch: "feat/base" });
    writeFileSync(join(srcWtDir, ".env.local"), "ENV_CACHE=ready\n");

    hub = new HubServer({
      dbPath: ":memory:",
      port: 0,
      apiToken: "test-fork-token",
    });
    await hub.start();

    agent = new NodeAgent({
      nodeId: "node-fork-1",
      name: "Fork Node",
      hubWsUrl: hub.wsNodeUrl,
      keyDir: join(root, "keys"),
      allowedRoots: [root],
      providers: [
        {
          id: "mock-native-fork",
          command: process.execPath,
          args: [mockScript],
          extraEnv: { MOCK_SUPPORT_FORK: "1" },
        },
        {
          id: "mock-no-fork",
          command: process.execPath,
          args: [mockScript],
          extraEnv: { MOCK_SUPPORT_FORK: "0" },
        },
      ],
    });
    await agent.start();

    const project = hub.orchestrator.createProject({
      name: "demo-repo",
      nodeId: "node-fork-1",
      repoPath: repoDir,
      defaultBranch: "main",
    });
    const srcWtRec = hub.orchestrator.recordWorktree({
      nodeId: "node-fork-1",
      projectId: project.id,
      repoPath: repoDir,
      worktreePath: srcWtDir,
      branch: "feat/base",
      baseRef: "main",
      cowStrategy: "none",
      status: "active",
    });

    const nativeBot = hub.orchestrator.createBot({
      id: "bot-native",
      name: "NativeBot",
      defaultNodeId: "node-fork-1",
      defaultProvider: "mock-native-fork",
      defaultModel: "mock-v1",
      homeDir: root,
    });
    const fallbackBot = hub.orchestrator.createBot({
      id: "bot-fallback",
      name: "FallbackBot",
      defaultNodeId: "node-fork-1",
      defaultProvider: "mock-no-fork",
      defaultModel: "mock-v1",
      homeDir: root,
    });

    const srcSess = hub.orchestrator.createSession({
      botId: nativeBot.id,
      nodeId: "node-fork-1",
      projectId: project.id,
      worktreeId: srcWtRec.id,
      worktreePath: srcWtDir,
      branchName: "feat/base",
      title: "Worktree Feature",
    });

    // Turn 1: writes turn1.txt & captures checkpoint 1
    const t1Res = await fetch(`${hub.baseUrl}/api/v1/sessions/${srcSess.id}/turns`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-fork-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        userPrompt: "Turn 1: WRITE_FILE:app.txt=turn1_state",
        cwd: srcWtDir,
      }),
    });
    expect(t1Res.status).toBe(202);
    await waitForSessionIdle(hub.baseUrl, "test-fork-token", srcSess.id, 1);

    // Wait briefly for post-turn checkpoint outbox to complete
    const cpDeadline = Date.now() + 8_000;
    while (Date.now() < cpDeadline) {
      const cps = await listCheckpoints(repoDir, srcSess.id);
      if (cps.some((c) => c.turnIndex === 1)) break;
      await new Promise((r) => setTimeout(r, 80));
    }

    // Turn 2: overwrites app.txt=turn2_state & captures checkpoint 2
    const t2Res = await fetch(`${hub.baseUrl}/api/v1/sessions/${srcSess.id}/turns`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-fork-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        userPrompt: "Turn 2: WRITE_FILE:app.txt=turn2_state SECRET_TURN2",
        cwd: srcWtDir,
      }),
    });
    expect(t2Res.status).toBe(202);
    const settledSrc = await waitForSessionIdle(hub.baseUrl, "test-fork-token", srcSess.id, 2);
    expect(settledSrc.nativeSessionRef).toBeTruthy();

    // 1. Native ACP fork at latest turn (Turn 2) via REST API
    const nativeForkRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${srcSess.id}/fork`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-fork-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ title: "Native Fork Latest" }),
    });
    expect(nativeForkRes.status).toBe(201);
    const nativeForkJson = (await nativeForkRes.json()) as {
      session: {
        id: string;
        edgeKind: string;
        logicalLaneId: string;
        nativeSessionRef: string | null;
        forkedFromSessionId: string;
        forkedAtTurn: number;
      };
      strategy: string;
      copiedTurns: number;
      copiedCheckpoints: number;
    };
    expect(nativeForkJson.strategy).toBe("native_acp");
    expect(nativeForkJson.session.edgeKind).toBe("fork");
    expect(nativeForkJson.session.logicalLaneId).toBe(nativeForkJson.session.id);
    expect(nativeForkJson.session.nativeSessionRef).toMatch(/^acp_forked_/);
    expect(nativeForkJson.session.forkedFromSessionId).toBe(srcSess.id);
    expect(nativeForkJson.session.forkedAtTurn).toBe(2);
    expect(nativeForkJson.copiedTurns).toBe(2);

    // 2. Historical Turn 1 fork with CoW worktree clone via REST API
    const histTargetWt = join(root, "wt-fork-t1");
    const histForkRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${srcSess.id}/fork`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-fork-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        atTurn: 1,
        title: "Historical Fork T1",
        cloneWorktree: true,
        newBranch: "fork/hist-turn-1",
        targetWorktreePath: histTargetWt,
      }),
    });
    expect(histForkRes.status).toBe(201);
    const histForkOut = (await histForkRes.json()) as {
      session: { id: string; worktreePath: string; branchName: string; continuityBrief: string };
      worktree: { id: string; clonedFromWorktreeId: string; branch: string };
      strategy: string;
      copiedTurns: number;
      copiedCheckpoints: number;
    };

    expect(histForkOut.strategy).toBe("continuity_brief");
    expect(histForkOut.copiedTurns).toBe(1);
    expect(histForkOut.copiedCheckpoints).toBe(1);
    expect(histForkOut.worktree.clonedFromWorktreeId).toBe(srcWtRec.id);
    expect(histForkOut.worktree.branch).toBe("fork/hist-turn-1");
    expect(histForkOut.session.continuityBrief).not.toContain("SECRET_TURN2");

    // Materialized at Turn 1 checkpoint + .env.local CoW-copied, while source retains Turn 2!
    expect(readFileSync(join(histTargetWt, "app.txt"), "utf-8")).toBe("turn1_state\n");
    expect(readFileSync(join(histTargetWt, ".env.local"), "utf-8")).toBe("ENV_CACHE=ready\n");
    expect(readFileSync(join(srcWtDir, "app.txt"), "utf-8")).toBe("turn2_state\n");

    // Zero-copy checkpoint ref exists for forked session at turn 1 only
    const forkedCps = await listCheckpoints(repoDir, histForkOut.session.id);
    expect(forkedCps.map((c) => c.turnIndex)).toEqual([1]);

    // 3. Continuity-brief fallback for non-fork-capable ACP provider
    const fbSess = hub.orchestrator.createSession({
      botId: fallbackBot.id,
      nodeId: "node-fork-1",
      title: "Fallback Session",
    });
    const fbTurn = await fetch(`${hub.baseUrl}/api/v1/sessions/${fbSess.id}/turns`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-fork-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ userPrompt: "Hello fallback provider", cwd: root }),
    });
    expect(fbTurn.status).toBe(202);
    await waitForSessionIdle(hub.baseUrl, "test-fork-token", fbSess.id, 1);

    const fbForkRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${fbSess.id}/fork`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-fork-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(fbForkRes.status).toBe(201);
    const fbForkJson = (await fbForkRes.json()) as {
      strategy: string;
      session: { nativeSessionRef: string | null; continuityBrief: string | null };
    };
    expect(fbForkJson.strategy).toBe("continuity_brief");
    expect(fbForkJson.session.nativeSessionRef).toBeNull();
    expect(fbForkJson.session.continuityBrief).toContain("Hello fallback provider");

    // 4. Explicit CoW worktree clone endpoint + allowedRoots guard
    const explicitTarget = join(root, "wt-explicit-cow");
    const cloneRes = await fetch(`${hub.baseUrl}/api/v1/nodes/node-fork-1/worktrees/clone-cow`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-fork-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        sourceWorktreePath: srcWtDir,
        targetWorktreePath: explicitTarget,
        branch: "fork/explicit-cow",
      }),
    });
    expect(cloneRes.status).toBe(201);
    const cloneOut = (await cloneRes.json()) as {
      worktree: { branch: string; clonedFromWorktreeId: string };
      clone: { worktreePath: string; materializedMode: string };
    };
    expect(cloneOut.worktree.branch).toBe("fork/explicit-cow");
    expect(cloneOut.worktree.clonedFromWorktreeId).toBe(srcWtRec.id);
    expect(existsSync(join(explicitTarget, ".git"))).toBe(true);
    expect(readFileSync(join(explicitTarget, "app.txt"), "utf-8")).toBe("turn2_state\n");

    // Path outside allowedRoots MUST be rejected with 400
    const badRes = await fetch(`${hub.baseUrl}/api/v1/nodes/node-fork-1/worktrees/clone-cow`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-fork-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        sourceWorktreePath: srcWtDir,
        targetWorktreePath: join(tmpdir(), "outside-allowed-root-wt"),
        branch: "fork/outside",
      }),
    });
    expect(badRes.status).toBe(400);
    const badJson = (await badRes.json()) as { error: string };
    expect(badJson.error).toBe("PATH_OUTSIDE_ALLOWED_ROOTS");
  }, 30_000);
});
