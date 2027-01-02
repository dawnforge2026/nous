import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ChannelAdapter } from "@nous/channel-sdk";
import { runGit } from "@nous/git-workspace";
import { HubServer } from "@nous/hub";
import type { OutboundResponse } from "@nous/protocol";
import { NodeAgent } from "./node-agent.js";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_AGENT = join(__dirname, "..", "..", "..", "spikes", "src", "mock-acp-agent.ts");
const TSX_CLI = require.resolve("tsx/cli");

const HOST_PLATFORM: "win32" | "darwin" | "linux" =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

const GIT_TEST_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: "Nous Test",
  GIT_AUTHOR_EMAIL: "test@nous.local",
  GIT_COMMITTER_NAME: "Nous Test",
  GIT_COMMITTER_EMAIL: "test@nous.local",
  GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

async function waitFor<T>(
  fn: () => T | Promise<T | null | undefined | false> | null | undefined | false,
  timeoutMs = 20_000,
  label = "condition",
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`waitFor(${label}) timed out after ${timeoutMs}ms`);
}

async function initTempGitRepo(dir: string, label: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  await runGit(dir, ["init", "-b", "main"], GIT_TEST_ENV);
  writeFileSync(join(dir, "README.md"), `# ${label}\n`, "utf-8");
  await runGit(dir, ["add", "README.md"], GIT_TEST_ENV);
  await runGit(dir, ["commit", "-m", `init ${label}`], GIT_TEST_ENV);
}

interface ParsedMcpResult {
  status: "OK" | "ERR";
  rawText: string;
  data?: unknown;
}

function parseMcpOutputs(finalText: string): ParsedMcpResult[] {
  const results: ParsedMcpResult[] = [];
  for (const line of finalText.split(/\r?\n/)) {
    const m = /^MCP_RESULT\((OK|ERR)\):\s*(.*)$/.exec(line.trim());
    if (!m) continue;
    const status = m[1] as "OK" | "ERR";
    const rawText = m[2] ?? "";
    let data: unknown;
    try {
      data = JSON.parse(rawText);
    } catch {
      data = undefined;
    }
    results.push({ status, rawText, data });
  }
  return results;
}

function mcpCallDirective(toolName: string, args: Record<string, unknown>): string {
  return `[MCP_CALL:${toolName}|${JSON.stringify(args)}]`;
}

describe("PR #19 (v0.7.1) Multi-Component E2E Hardening Suite (Hub + NodeAgent + Real ACP + Real Git)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    // Runs in LIFO order: NodeAgent.stop() -> HubServer.stop() -> rmSync(workRoot) (prevents Windows EBUSY)
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // Ensure later teardown steps still execute
      }
    }
  });

  function makeWorkRoot(prefix: string): string {
    const raw = resolve(
      tmpdir(),
      `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    );
    mkdirSync(raw, { recursive: true });
    const real = realpathSync(raw);
    cleanups.push(() => rmSync(real, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }));
    return real;
  }

  async function runTurnAndWait(
    hub: HubServer,
    baseUrl: string,
    sessionId: string,
    userPrompt: string,
    cwd: string,
    extraBody: Record<string, unknown> = {},
    extraHeaders: Record<string, string> = {},
  ): Promise<{
    receipt: {
      sessionId: string;
      runId: string;
      generation: number;
      turnIndex: number;
      rolledOverFrom?: string;
      newRootSessionId?: string;
    };
    finalText: string;
  }> {
    const res = await fetch(`${baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/turns`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${hub.apiToken}`,
        "content-type": "application/json",
        "idempotency-key": `e2e-pr19-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        ...extraHeaders,
      },
      body: JSON.stringify({ userPrompt, cwd, useSandbox: false, ...extraBody }),
    });
    expect(res.status).toBe(202);
    const receipt = (await res.json()) as {
      sessionId: string;
      runId: string;
      generation: number;
      turnIndex: number;
      rolledOverFrom?: string;
      newRootSessionId?: string;
    };

    const finalText = await waitFor(
      () => {
        const evs = hub.orchestrator.listSessionEvents(receipt.sessionId, { tail: 200 });
        const errEv = evs.find((e) => e.kind === "error" && e.turnIndex === receipt.turnIndex);
        if (errEv) {
          throw new Error(
            `Turn ${receipt.turnIndex} on ${receipt.sessionId} failed: ${JSON.stringify(errEv.payload)}`,
          );
        }
        const doneEv = evs.find((e) => e.kind === "assistant_final" && e.turnIndex === receipt.turnIndex);
        return doneEv ? String((doneEv.payload as { finalText?: string }).finalText ?? "") : null;
      },
      20_000,
      `assistant_final turn ${receipt.turnIndex} on ${receipt.sessionId}`,
    );

    await waitFor(
      () => hub.orchestrator.getSession(receipt.sessionId)?.status === "idle",
      10_000,
      `session ${receipt.sessionId} idle`,
    );

    return { receipt, finalText };
  }

  it("[BE-P0-1] enforces cache-weighted token billing (0.1x), preserves unconsumed child reports without recursion on budget exhaustion, and delivers them after allowNewRootOnBudgetExceeded rotation", async () => {
    const workRoot = makeWorkRoot("nous-e2e-pr19-budget");
    const workspaceDir = join(workRoot, "workspace");
    mkdirSync(workspaceDir, { recursive: true });

    const sentImMessages: OutboundResponse[] = [];
    const mockChannel: ChannelAdapter = {
      id: "mock-im",
      capabilities: {
        streamingEdit: false,
        richCards: false,
        interactiveButtons: false,
        threads: true,
        attachments: false,
        recall: false,
        maxMessageBytes: 4000,
      },
      start: async () => undefined,
      stop: async () => undefined,
      send: async (resp) => {
        sentImMessages.push(resp);
        return { externalMessageId: `im_${sentImMessages.length}` };
      },
    };

    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      port: 0,
      outboxPollMs: 20,
      defaultCwd: workspaceDir,
      defaultUseSandbox: false,
    });
    hub.registerChannel(mockChannel);
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const node = new NodeAgent({
      nodeId: "node-e2e-budget",
      hubWsUrl: hubInfo.localWsNodeUrl,
      keyDir: join(workRoot, "keys"),
      allowedRoots: [workspaceDir],
      providers: [
        {
          id: "mock-acp",
          command: process.execPath,
          args: [TSX_CLI, MOCK_AGENT],
          idleTimeoutMs: 60_000,
        },
      ],
    });
    await node.start();
    cleanups.push(() => node.stop());
    await waitFor(() => hub.isNodeConnected("node-e2e-budget"), 10_000, "node-e2e-budget connected");

    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    // Create coordinator bot with 600,000 effective-token budget and worker bot with default budget
    const coordBotRes = await fetch(`${hubInfo.baseUrl}/api/v1/bots`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "coord-budget-e2e",
        defaultNodeId: "node-e2e-budget",
        defaultProvider: "mock-acp",
        defaultModel: "mock-v1",
        homeDir: workspaceDir,
        permissionPolicy: "L1",
        tokenBudgetPerRoot: 600_000,
      }),
    });
    expect(coordBotRes.status).toBe(201);
    const { bot: coordBot } = (await coordBotRes.json()) as { bot: { id: string } };

    const workerBot = hub.orchestrator.createBot({
      name: "worker-budget-e2e",
      defaultNodeId: "node-e2e-budget",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: workspaceDir,
      permissionPolicy: "L1",
      tokenBudgetPerRoot: 10_000_000,
    });

    const parentSess = hub.orchestrator.createSession({ botId: coordBot.id });
    hub.orchestrator.upsertChannelBinding("mock-im", "chat-pr19-budget", parentSess.id, {
      conversationKey: "chat-pr19-budget",
    });

    // 1. Cache-weighted billing: raw input+output = 2,650,000 (>> 600k),
    //    but cached = 2,350,000 billed at 0.1x -> effective = 250k + 235k + 50k = 535,000 < 600,000!
    hub.coreDb.db
      .prepare(
        "UPDATE sessions SET total_input_tokens = 2600000, total_cached_tokens = 2350000, total_output_tokens = 50000 WHERE id = ?",
      )
      .run(parentSess.id);
    expect(hub.orchestrator.getRootTreeTokenUsage(parentSess.id)).toBe(535_000);

    const cacheAllowed = await runTurnAndWait(
      hub,
      hubInfo.baseUrl,
      parentSess.id,
      "[PLAIN_REPLY:CACHE_WEIGHTED_ALLOWED]",
      workspaceDir,
    );
    expect(cacheAllowed.finalText).toBe("CACHE_WEIGHTED_ALLOWED");

    // 2. Start a real child session run, then push parent's real uncached usage above 600,000 before child completes
    const childSess = hub.orchestrator.createSession({
      botId: workerBot.id,
      parentSessionId: parentSess.id,
    });
    const childStartRes = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${childSess.id}/turns`, {
      method: "POST",
      headers: {
        ...headers,
        "x-caller-id": `delegate:${parentSess.id}`,
      },
      body: JSON.stringify({
        userPrompt: "[DELAYED_OK:350]",
        cwd: workspaceDir,
        useSandbox: false,
      }),
    });
    expect(childStartRes.status).toBe(202);

    // Exhaust parent's effective token budget while child is running (effective = 650k + 235k + 100k = 985k >= 600k)
    hub.coreDb.db
      .prepare(
        "UPDATE sessions SET total_input_tokens = 3000000, total_cached_tokens = 2350000, total_output_tokens = 100000 WHERE id = ?",
      )
      .run(parentSess.id);
    expect(hub.orchestrator.getRootTreeTokenUsage(parentSess.id)).toBeGreaterThanOrEqual(600_000);

    // Wait for child to finish on real NodeAgent
    await waitFor(
      () => {
        const s = hub.orchestrator.getSession(childSess.id);
        const evs = hub.orchestrator.listSessionEvents(childSess.id, { tail: 20 });
        return (
          s?.status === "idle" &&
          evs.some(
            (e) =>
              e.kind === "assistant_final" &&
              String((e.payload as { finalText?: string }).finalText ?? "").includes("DELAYED_OK"),
          )
        );
      },
      15_000,
      "child completion",
    );

    // Parent wakeup hits ROOT_TOKEN_BUDGET_EXCEEDED -> durable error recorded (no loop!) and report stays UNCONSUMED
    await waitFor(
      () =>
        hub.orchestrator
          .listSessionEvents(parentSess.id, { tail: 30 })
          .some((e) => e.kind === "error"),
      10_000,
      "parent wakeup budget error event",
    );
    await waitFor(
      () =>
        sentImMessages.some(
          (m) => m.markdown.includes("ROOT_TOKEN_BUDGET_EXCEEDED") || m.markdown.toLowerCase().includes("budget"),
        ),
      10_000,
      "IM budget error notification",
    );
    // Allow brief settle window to verify zero infinite recursion errors
    await new Promise((r) => setTimeout(r, 150));

    const parentErrors = hub.orchestrator
      .listSessionEvents(parentSess.id, { tail: 50 })
      .filter((e) => e.kind === "error");
    expect(parentErrors).toHaveLength(1);
    expect(parentErrors[0]?.payload).toMatchObject({
      source: "child_wakeup",
      code: "ROOT_TOKEN_BUDGET_EXCEEDED",
    });

    const unconsumed = hub.orchestrator.peekPendingChildReports(parentSess.id, { readyOnly: true });
    expect(unconsumed).toHaveLength(1);
    expect(unconsumed[0]?.summaryText).toContain("DELAYED_OK");

    // 3. Plain turn without allowNewRootOnBudgetExceeded is rejected with 400 ROOT_TOKEN_BUDGET_EXCEEDED
    const blockedRes = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${parentSess.id}/turns`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        userPrompt: "[PLAIN_REPLY:SHOULD_BLOCK]",
        cwd: workspaceDir,
        useSandbox: false,
      }),
    });
    expect(blockedRes.status).toBe(400);
    expect(((await blockedRes.json()) as { error: string }).error).toBe("ROOT_TOKEN_BUDGET_EXCEEDED");

    // 4. Turn with allowNewRootOnBudgetExceeded: true rotates cleanly to a fresh root,
    //    migrates IM channel binding + unconsumed child report, and delivers it automatically after Turn 1 finishes!
    const rotateRes = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${parentSess.id}/turns`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        userPrompt: "[PLAIN_REPLY:NEW_ROOT_TURN1_READY]",
        cwd: workspaceDir,
        useSandbox: false,
        allowNewRootOnBudgetExceeded: true,
      }),
    });
    expect(rotateRes.status).toBe(202);
    const rotated = (await rotateRes.json()) as {
      sessionId: string;
      rolledOverFrom?: string;
      newRootSessionId?: string;
    };
    expect(rotated.rolledOverFrom).toBe(parentSess.id);
    expect(rotated.newRootSessionId).toBe(rotated.sessionId);
    expect(rotated.sessionId).not.toBe(parentSess.id);
    expect(hub.orchestrator.getChannelBinding("mock-im", "chat-pr19-budget")?.sessionId).toBe(
      rotated.sessionId,
    );

    // Wait for both Turn 1 AND automatic child_report wakeup Turn 2 to finish on real NodeAgent
    const wakeupFinal = await waitFor(
      () => {
        const s = hub.orchestrator.getSession(rotated.sessionId);
        if (s?.status !== "idle") return null;
        const evs = hub.orchestrator.listSessionEvents(rotated.sessionId, { tail: 50 });
        const agg = evs.find(
          (e) =>
            e.kind === "assistant_final" &&
            String((e.payload as { finalText?: string }).finalText ?? "").includes("AGGREGATED_CHILD_REPORTS"),
        );
        return agg ? String((agg.payload as { finalText?: string }).finalText ?? "") : null;
      },
      20_000,
      "new root automatic child_report wakeup",
    );

    expect(wakeupFinal).toContain("DELAYED_OK");
    expect(hub.orchestrator.peekPendingChildReports(rotated.sessionId, { readyOnly: true })).toHaveLength(0);
    const childReportEvt = hub.orchestrator
      .listSessionEvents(rotated.sessionId, { tail: 50 })
      .find((e) => e.kind === "child_report");
    expect(String((childReportEvt?.payload as { text?: string })?.text ?? "")).toContain("DELAYED_OK");
  }, 35_000);

  it("[BE-P0-2] isolates L0 and L1+bypass into distinct ACP child PIDs on the same NodeAgent & cwd, never passing --dangerously-skip-permissions to L0", async () => {
    const workRoot = makeWorkRoot("nous-e2e-pr19-pool-iso");
    const workspaceDir = join(workRoot, "workspace");
    mkdirSync(workspaceDir, { recursive: true });

    // Lightweight ESM (.mts) wrapper that records process.pid + extra CLI argv in the SAME process before loading MOCK_AGENT
    const argvLogPath = join(workRoot, "acp-spawn-argv.jsonl");
    const wrapperPath = join(workRoot, "argv-probe-wrapper.mts");
    writeFileSync(
      wrapperPath,
      [
        'import { appendFileSync } from "node:fs";',
        "const logFile = process.argv[2]!;",
        'appendFileSync(logFile, JSON.stringify({ pid: process.pid, argv: process.argv.slice(3) }) + "\\n", "utf-8");',
        `await import(${JSON.stringify(pathToFileURL(MOCK_AGENT).href)});`,
        "",
      ].join("\n"),
      "utf-8",
    );

    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      port: 0,
      outboxPollMs: 20,
      defaultCwd: workspaceDir,
      defaultUseSandbox: false,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const node = new NodeAgent({
      nodeId: "node-e2e-bypass-iso",
      hubWsUrl: hubInfo.localWsNodeUrl,
      keyDir: join(workRoot, "keys"),
      allowedRoots: [workspaceDir],
      acpPermissionPolicy: "bypass",
      providers: [
        {
          id: "mock-acp-bypass",
          command: process.execPath,
          args: [TSX_CLI, wrapperPath, argvLogPath],
          acpPermissionPolicy: "bypass",
          cliBypassArgs: ["--dangerously-skip-permissions"],
          idleTimeoutMs: 60_000,
        },
      ],
    });
    await node.start();
    cleanups.push(() => node.stop());
    await waitFor(() => hub.isNodeConnected("node-e2e-bypass-iso"), 10_000, "node-e2e-bypass-iso connected");

    const l0Bot = hub.orchestrator.createBot({
      name: "l0-reader-bot",
      defaultNodeId: "node-e2e-bypass-iso",
      defaultProvider: "mock-acp-bypass",
      defaultModel: "mock-v1",
      homeDir: workspaceDir,
      permissionPolicy: "L0",
      acpPermissionPolicy: "bypass", // Even if bypass is set, L0 MUST stay isolated & never receive bypass flag
    });
    const l1Bot = hub.orchestrator.createBot({
      name: "l1-bypass-bot",
      defaultNodeId: "node-e2e-bypass-iso",
      defaultProvider: "mock-acp-bypass",
      defaultModel: "mock-v1",
      homeDir: workspaceDir,
      permissionPolicy: "L1",
      acpPermissionPolicy: "bypass",
    });

    const l0Sess = hub.orchestrator.createSession({ botId: l0Bot.id });
    const l1Sess = hub.orchestrator.createSession({ botId: l1Bot.id });

    // Run both sessions on the SAME NodeAgent + SAME cwd
    const l0Turn = await runTurnAndWait(hub, hubInfo.baseUrl, l0Sess.id, "[INSPECT_STATE]", workspaceDir);
    const l1Turn = await runTurnAndWait(hub, hubInfo.baseUrl, l1Sess.id, "[INSPECT_STATE]", workspaceDir);

    const l0State = JSON.parse(l0Turn.finalText) as { pid: number };
    const l1State = JSON.parse(l1Turn.finalText) as { pid: number };
    expect(l0State.pid).toBeGreaterThan(0);
    expect(l1State.pid).toBeGreaterThan(0);
    expect(l0State.pid).not.toBe(l1State.pid);

    const spawnRecords = readFileSync(argvLogPath, "utf-8")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { pid: number; argv: string[] });
    const l0Spawn = spawnRecords.find((r) => r.pid === l0State.pid);
    const l1Spawn = spawnRecords.find((r) => r.pid === l1State.pid);

    expect(l0Spawn).toBeTruthy();
    expect(l1Spawn).toBeTruthy();
    expect(l0Spawn?.argv).not.toContain("--dangerously-skip-permissions");
    expect(l1Spawn?.argv).toContain("--dangerously-skip-permissions");

    // Verify L0 hard ceiling STILL blocks shell execution on the bypass node while permitting read-only tools
    const l0ExecBlocked = await runTurnAndWait(
      hub,
      hubInfo.baseUrl,
      l0Sess.id,
      "[PERM_SAFE_EXEC]",
      workspaceDir,
    );
    expect(l0ExecBlocked.finalText).toContain("Blocked by L2 rejection");

    const l0ReadAllowed = await runTurnAndWait(
      hub,
      hubInfo.baseUrl,
      l0Sess.id,
      "[PERM_READ_ONLY]",
      workspaceDir,
    );
    expect(l0ReadAllowed.finalText).toContain("Executed after L2 approval");

    // L1 bypass executes cleanly and stays on the isolated L1 PID
    const l1ExecAllowed = await runTurnAndWait(
      hub,
      hubInfo.baseUrl,
      l1Sess.id,
      "[PERM_SAFE_EXEC]",
      workspaceDir,
    );
    expect(l1ExecAllowed.finalText).toContain("Executed after L2 approval");
  }, 35_000);

  it("[BE-P0-3] automatically wakes a real Git worktree-bound coordinator once checkpointing unlocks into idle", async () => {
    const workRoot = makeWorkRoot("nous-e2e-pr19-cp-wake");
    const workspaceRoot = join(workRoot, "workspace");
    const repoDir = join(workspaceRoot, "coord-repo");
    mkdirSync(workspaceRoot, { recursive: true });
    await initTempGitRepo(repoDir, "coord-repo");

    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      port: 0,
      outboxPollMs: 25,
      defaultCwd: workspaceRoot,
      defaultUseSandbox: false,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const node = new NodeAgent({
      nodeId: "node-e2e-cp",
      hubWsUrl: hubInfo.localWsNodeUrl,
      keyDir: join(workRoot, "keys"),
      allowedRoots: [workspaceRoot],
      providers: [
        {
          id: "mock-acp",
          command: process.execPath,
          args: [TSX_CLI, MOCK_AGENT],
          idleTimeoutMs: 60_000,
        },
      ],
    });
    await node.start();
    cleanups.push(() => node.stop());
    await waitFor(() => hub.isNodeConnected("node-e2e-cp"), 10_000, "node-e2e-cp connected");

    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    const projRes = await fetch(`${hubInfo.baseUrl}/api/v1/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "coord-repo",
        nodeId: "node-e2e-cp",
        repoPath: repoDir,
        defaultBranch: "main",
      }),
    });
    expect(projRes.status).toBe(201);
    const { project } = (await projRes.json()) as { project: { id: string } };

    const coordBot = hub.orchestrator.createBot({
      name: "wt-coord-e2e",
      defaultNodeId: "node-e2e-cp",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: workspaceRoot,
      permissionPolicy: "L1",
    });
    const workerBot = hub.orchestrator.createBot({
      name: "wt-worker-e2e",
      defaultNodeId: "node-e2e-cp",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: workspaceRoot,
      permissionPolicy: "L1",
    });

    // Launch coordinator session bound to a real Git worktree
    const coordSessRes = await fetch(`${hubInfo.baseUrl}/api/v1/projects/${project.id}/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        mode: "new_worktree",
        botId: coordBot.id,
        branch: "feat/coord-cp-wake",
        baseRef: "main",
        title: "Worktree Coordinator",
      }),
    });
    expect(coordSessRes.status).toBe(201);
    const { session: coordSess } = (await coordSessRes.json()) as {
      session: { id: string; worktreeId: string; worktreePath: string };
    };
    expect(coordSess.worktreePath).toBeTruthy();
    expect(existsSync(coordSess.worktreePath)).toBe(true);

    // Warm up worker ACP process so child finishes promptly while coordinator is running/checkpointing
    const warmChild = hub.orchestrator.createSession({ botId: workerBot.id });
    await runTurnAndWait(hub, hubInfo.baseUrl, warmChild.id, "[PLAIN_REPLY:WARM]", workspaceRoot);

    // Mutate a real file inside coordinator's worktree so real git.checkpoint captures a real Hidden Git Ref
    writeFileSync(join(coordSess.worktreePath, "worktree-change.txt"), "checkpoint me\n", "utf-8");

    const childSess = hub.orchestrator.createSession({
      botId: workerBot.id,
      parentSessionId: coordSess.id,
    });

    // Start coordinator turn (~500ms) -> when it completes it transitions to `checkpointing`
    const coordTurnRes = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${coordSess.id}/turns`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        userPrompt: "[DELAYED_OK:500]",
        cwd: coordSess.worktreePath,
        useSandbox: false,
      }),
    });
    expect(coordTurnRes.status).toBe(202);

    // Wait until coordinator is running, then run fast child turn so child finishes BEFORE coordinator checkpoint unlocks
    await waitFor(
      () => hub.orchestrator.getSession(coordSess.id)?.status === "running",
      5_000,
      "coordinator running",
    );
    await runTurnAndWait(
      hub,
      hubInfo.baseUrl,
      childSess.id,
      "[PLAIN_REPLY:CHILD_REPORT_THROUGH_CHECKPOINT]",
      workspaceRoot,
      {},
      { "x-caller-id": `delegate:${coordSess.id}` },
    );

    // Coordinator completes Turn 1 -> enters `checkpointing` -> real Git checkpoint completes ->
    // `checkpoint` durable event unlocks `idle` and wakes coordinator for Turn 2 automatically!
    const wakeupText = await waitFor(
      () => {
        const s = hub.orchestrator.getSession(coordSess.id);
        if (s?.status !== "idle") return null;
        const evs = hub.orchestrator.listSessionEvents(coordSess.id, { tail: 50 });
        const agg = evs.find(
          (e) =>
            e.kind === "assistant_final" &&
            String((e.payload as { finalText?: string }).finalText ?? "").includes("AGGREGATED_CHILD_REPORTS"),
        );
        return agg ? String((agg.payload as { finalText?: string }).finalText ?? "") : null;
      },
      25_000,
      "coordinator wakeup after real git checkpoint",
    );

    expect(wakeupText).toContain("CHILD_REPORT_THROUGH_CHECKPOINT");
    expect(hub.orchestrator.peekPendingChildReports(coordSess.id, { readyOnly: true })).toHaveLength(0);

    const coordEvents = hub.orchestrator.listSessionEvents(coordSess.id, { tail: 50 });
    const cpEvt = coordEvents.find((e) => e.kind === "checkpoint");
    expect(cpEvt).toBeTruthy();
    expect(String((cpEvt?.payload as { refName?: string })?.refName ?? "")).toMatch(
      /^refs\/agentos\/checkpoints\//,
    );
    expect(Number((cpEvt?.payload as { filesChanged?: number })?.filesChanged ?? 0)).toBeGreaterThanOrEqual(1);
  }, 40_000);

  it("[BE-P0-4] serves SVG and HTML artifacts as sandboxed octet-stream attachments and PNG inline with nosniff + sandbox CSP", async () => {
    const workRoot = makeWorkRoot("nous-e2e-pr19-artifacts");
    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      port: 0,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const auth = { authorization: `Bearer ${hub.apiToken}` };
    const upload = async (mime: string, body: string | Uint8Array) => {
      const res = await fetch(`${hubInfo.baseUrl}/api/v1/artifacts`, {
        method: "POST",
        headers: { ...auth, "content-type": mime },
        body,
      });
      expect(res.status).toBe(201);
      return (await res.json()) as { artifact: { id: string }; downloadUrl: string };
    };

    // 1. SVG with embedded <script> -> forced octet-stream + attachment + nosniff + CSP sandbox
    const svgUp = await upload(
      "image/svg+xml",
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert("xss")</script></svg>',
    );
    const svgRes = await fetch(
      `${svgUp.downloadUrl}&filename=${encodeURIComponent('xss"\r\nX-Injected: bad.svg')}`,
    );
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get("content-type")).toBe("application/octet-stream");
    expect(svgRes.headers.get("content-disposition")).toMatch(/^attachment; filename="[^"\r\n]+"$/);
    expect(svgRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(svgRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(svgRes.headers.get("x-injected")).toBeNull();

    // 2. HTML with embedded <script> -> forced octet-stream + attachment + nosniff + CSP sandbox
    const htmlUp = await upload(
      "text/html",
      "<!doctype html><html><body><script>fetch('/api/v1/nodes')</script></body></html>",
    );
    const htmlRes = await fetch(htmlUp.downloadUrl);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-type")).toBe("application/octet-stream");
    expect(htmlRes.headers.get("content-disposition")).toMatch(/^attachment; filename="[^"\r\n]+"$/);
    expect(htmlRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(htmlRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");

    // 3. Safe raster PNG -> image/png + inline + nosniff + CSP sandbox
    const pngUp = await upload("image/png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const pngRes = await fetch(pngUp.downloadUrl);
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get("content-type")).toBe("image/png");
    expect(pngRes.headers.get("content-disposition")).toBe("inline");
    expect(pngRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(pngRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");

    // 4. Safe inline video (video/quicktime) -> inline + Accept-Ranges + 206 Partial Content + 416 + ?download=1
    const movBytes = new Uint8Array([0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20]);
    const movUp = await upload("video/quicktime", movBytes);
    const movRangeRes = await fetch(movUp.downloadUrl, { headers: { range: "bytes=0-3" } });
    expect(movRangeRes.status).toBe(206);
    expect(movRangeRes.headers.get("content-type")).toBe("video/quicktime");
    expect(movRangeRes.headers.get("content-disposition")).toBe("inline");
    expect(movRangeRes.headers.get("accept-ranges")).toBe("bytes");
    expect(movRangeRes.headers.get("content-range")).toBe("bytes 0-3/12");
    expect(movRangeRes.headers.get("content-length")).toBe("4");
    expect(movRangeRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(movRangeRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(new Uint8Array(await movRangeRes.arrayBuffer())).toEqual(movBytes.subarray(0, 4));

    const movOobRes = await fetch(movUp.downloadUrl, { headers: { range: "bytes=100-200" } });
    expect(movOobRes.status).toBe(416);
    expect(movOobRes.headers.get("content-range")).toBe("bytes */12");

    const movDlRes = await fetch(`${movUp.downloadUrl}&download=1&filename=recording.mov`);
    expect(movDlRes.status).toBe(200);
    expect(movDlRes.headers.get("content-disposition")).toBe('attachment; filename="recording.mov"');
  }, 20_000);

  it("[BE-P0-5] enforces strict L0 MCP data isolation end-to-end across NodeAgent + ACP -> Hub MCP-over-ACP", async () => {
    const workRoot = makeWorkRoot("nous-e2e-pr19-l0-mcp");
    const workspaceDir = join(workRoot, "workspace");
    mkdirSync(workspaceDir, { recursive: true });

    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      port: 0,
      outboxPollMs: 20,
      defaultCwd: workspaceDir,
      defaultUseSandbox: false,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const node = new NodeAgent({
      nodeId: "node-e2e-l0-mcp",
      hubWsUrl: hubInfo.localWsNodeUrl,
      keyDir: join(workRoot, "keys"),
      allowedRoots: [workspaceDir],
      providers: [
        {
          id: "mock-acp",
          command: process.execPath,
          args: [TSX_CLI, MOCK_AGENT],
          idleTimeoutMs: 60_000,
        },
      ],
    });
    await node.start();
    cleanups.push(() => node.stop());
    await waitFor(() => hub.isNodeConnected("node-e2e-l0-mcp"), 10_000, "node-e2e-l0-mcp connected");

    const botL1 = hub.orchestrator.createBot({
      name: "l1-owner-bot",
      defaultNodeId: "node-e2e-l0-mcp",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: workspaceDir,
      permissionPolicy: "L1",
    });
    const botL0 = hub.orchestrator.createBot({
      name: "l0-readonly-bot",
      defaultNodeId: "node-e2e-l0-mcp",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: workspaceDir,
      permissionPolicy: "L0",
    });

    const wsA = hub.orchestrator.createWorkstream({
      title: "Workstream Alpha",
      briefMd: "Alpha permitted brief content",
    });
    const wsB = hub.orchestrator.createWorkstream({
      title: "Workstream Beta",
      briefMd: "Beta confidential secret brief",
    });
    hub.orchestrator.upsertWorkstreamDoc(wsA.id, "alpha-spec", {
      title: "Alpha Spec",
      contentMd: "Alpha spec details visible to Workstream A",
    });
    hub.orchestrator.upsertWorkstreamDoc(wsB.id, "beta-spec", {
      title: "Beta Spec",
      contentMd: "Beta top-secret specification",
    });

    const sessA = hub.orchestrator.createSession({ botId: botL1.id, workstreamId: wsA.id });
    const sessB = hub.orchestrator.createSession({ botId: botL1.id, workstreamId: wsB.id });
    const sessL0A = hub.orchestrator.createSession({ botId: botL0.id, workstreamId: wsA.id });

    // Seed FTS history in both workstreams via real turns
    await runTurnAndWait(
      hub,
      hubInfo.baseUrl,
      sessA.id,
      "[PLAIN_REPLY:ISOLATION_MARKER_PR19_ALPHA]",
      workspaceDir,
    );
    await runTurnAndWait(
      hub,
      hubInfo.baseUrl,
      sessB.id,
      "[PLAIN_REPLY:ISOLATION_MARKER_PR19_BETA]",
      workspaceDir,
    );

    // 1. Blocked L0 cross-boundary MCP calls through real ACP child -> Hub MCP endpoint
    const blockedPrompt = [
      mcpCallDirective("nous_session_status", { sessionId: sessB.id }),
      mcpCallDirective("nous_knowledge_search", { query: "ISOLATION_MARKER_PR19", scope: "all" }),
      mcpCallDirective("nous_workstream_search", { query: "Beta" }),
      mcpCallDirective("nous_workstream_get", { workstreamId: wsB.id }),
      mcpCallDirective("nous_workstream_read_doc", { workstreamId: wsB.id, slug: "beta-spec" }),
    ].join("\n");

    const blockedTurn = await runTurnAndWait(
      hub,
      hubInfo.baseUrl,
      sessL0A.id,
      blockedPrompt,
      workspaceDir,
    );
    const blockedResults = parseMcpOutputs(blockedTurn.finalText);
    expect(blockedResults).toHaveLength(5);
    expect(blockedResults[0]?.status).toBe("ERR");
    expect(blockedResults[0]?.rawText).toContain("FORBIDDEN_SESSION_SCOPE");
    for (let i = 1; i < 5; i += 1) {
      expect(blockedResults[i]?.status).toBe("ERR");
      expect(blockedResults[i]?.rawText).toContain("FORBIDDEN_BY_L0_POLICY");
    }

    // 2. Permitted Workstream A reads succeed for the same L0 session
    const allowedPrompt = [
      mcpCallDirective("nous_workstream_get", { workstreamId: wsA.id }),
      mcpCallDirective("nous_workstream_read_doc", { workstreamId: wsA.id, slug: "alpha-spec" }),
      mcpCallDirective("nous_knowledge_search", { query: "ISOLATION_MARKER_PR19", scope: "workstream" }),
    ].join("\n");

    const allowedTurn = await runTurnAndWait(
      hub,
      hubInfo.baseUrl,
      sessL0A.id,
      allowedPrompt,
      workspaceDir,
    );
    const allowedResults = parseMcpOutputs(allowedTurn.finalText);
    expect(allowedResults).toHaveLength(3);
    expect(allowedResults[0]?.status).toBe("OK");
    expect(allowedResults[0]?.rawText).toContain("Alpha permitted brief content");
    expect(allowedResults[1]?.status).toBe("OK");
    expect(allowedResults[1]?.rawText).toContain("Alpha spec details visible to Workstream A");
    expect(allowedResults[2]?.status).toBe("OK");
    const searchHits = (allowedResults[2]?.data as { hits?: Array<{ sessionId: string }> })?.hits ?? [];
    expect(searchHits.map((h) => h.sessionId)).toContain(sessA.id);
    expect(searchHits.map((h) => h.sessionId)).not.toContain(sessB.id);
  }, 35_000);

  it("[BE-P1-4] fails closed in archive-preview for real Git worktrees with missing/unresolvable baseRef or unmerged commits", async () => {
    const workRoot = makeWorkRoot("nous-e2e-pr19-archive-fc");
    const workspaceRoot = join(workRoot, "workspace");
    const repoDir = join(workspaceRoot, "archive-repo");
    mkdirSync(workspaceRoot, { recursive: true });
    await initTempGitRepo(repoDir, "archive-repo");
    // Create a temporary base branch that will be deleted after worktree creation
    await runGit(repoDir, ["branch", "ephemeral-base"], GIT_TEST_ENV);

    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      port: 0,
      defaultCwd: workspaceRoot,
      defaultUseSandbox: false,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const node = new NodeAgent({
      nodeId: "node-e2e-archive-fc",
      hubWsUrl: hubInfo.localWsNodeUrl,
      keyDir: join(workRoot, "keys"),
      allowedRoots: [workspaceRoot],
      providers: [
        {
          id: "mock-acp",
          command: process.execPath,
          args: [TSX_CLI, MOCK_AGENT],
        },
      ],
    });
    await node.start();
    cleanups.push(() => node.stop());
    await waitFor(() => hub.isNodeConnected("node-e2e-archive-fc"), 10_000, "node-e2e-archive-fc connected");

    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    const projRes = await fetch(`${hubInfo.baseUrl}/api/v1/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "archive-repo",
        nodeId: "node-e2e-archive-fc",
        repoPath: repoDir,
        defaultBranch: "main",
      }),
    });
    expect(projRes.status).toBe(201);
    const { project } = (await projRes.json()) as { project: { id: string } };

    const bot = hub.orchestrator.createBot({
      name: "archive-bot",
      defaultNodeId: "node-e2e-archive-fc",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: workspaceRoot,
      permissionPolicy: "L1",
    });

    const wsRes = await fetch(`${hubInfo.baseUrl}/api/v1/workstreams`, {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "Fail-Closed Archive Workstream" }),
    });
    expect(wsRes.status).toBe(201);
    const { workstream: ws } = (await wsRes.json()) as { workstream: { id: string } };

    const createWsWorktreeSession = async (branch: string, baseRef: string, title: string) => {
      const res = await fetch(`${hubInfo.baseUrl}/api/v1/workstreams/${ws.id}/sessions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          botId: bot.id,
          projectId: project.id,
          mode: "new_worktree",
          branch,
          baseRef,
          title,
        }),
      });
      expect(res.status).toBe(201);
      return (await res.json()) as {
        session: { id: string; worktreeId: string; worktreePath: string };
      };
    };

    // 1. Unmerged worktree: add a real unmerged commit on feat/unmerged
    const wtUnmerged = await createWsWorktreeSession("feat/unmerged", "main", "Unmerged");
    writeFileSync(join(wtUnmerged.session.worktreePath, "unmerged.txt"), "unmerged commit\n", "utf-8");
    await runGit(wtUnmerged.session.worktreePath, ["add", "unmerged.txt"], GIT_TEST_ENV);
    await runGit(wtUnmerged.session.worktreePath, ["commit", "-m", "unmerged work"], GIT_TEST_ENV);

    // 2. Missing/unresolvable baseRef worktree: delete `ephemeral-base` after creating worktree
    const wtMissingBase = await createWsWorktreeSession(
      "feat/missing-base",
      "ephemeral-base",
      "Missing Base",
    );
    await runGit(repoDir, ["branch", "-D", "ephemeral-base"], GIT_TEST_ENV);

    // 3. Clean merged worktree: untouched at main
    const wtCleanMerged = await createWsWorktreeSession("feat/clean-merged", "main", "Clean Merged");

    // Probe real Git status via Hub -> NodeAgent -> @nous/git-workspace
    const previewRes = await fetch(`${hubInfo.baseUrl}/api/v1/workstreams/${ws.id}/archive-preview`, {
      headers,
    });
    expect(previewRes.status).toBe(200);
    const preview = (await previewRes.json()) as {
      worktrees: Array<{ worktree: { id: string }; safeToRemove: boolean; warning?: string }>;
    };
    const byId = new Map(preview.worktrees.map((entry) => [entry.worktree.id, entry]));

    expect(byId.get(wtUnmerged.session.worktreeId)?.safeToRemove).toBe(false);
    expect(byId.get(wtMissingBase.session.worktreeId)?.safeToRemove).toBe(false);
    expect(byId.get(wtMissingBase.session.worktreeId)?.warning).toMatch(/could not be resolved/i);
    expect(byId.get(wtCleanMerged.session.worktreeId)?.safeToRemove).toBe(true);

    // Archiving without `forceWorktreeIds` removes ONLY the clean merged worktree and refuses unsafe ones
    const archiveRes = await fetch(`${hubInfo.baseUrl}/api/v1/workstreams/${ws.id}/archive`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        removeWorktreeIds: [
          wtUnmerged.session.worktreeId,
          wtMissingBase.session.worktreeId,
          wtCleanMerged.session.worktreeId,
        ],
      }),
    });
    expect(archiveRes.status).toBe(200);
    const archived = (await archiveRes.json()) as {
      removedWorktreeIds: string[];
      failedWorktrees: Array<{ worktreeId: string }>;
    };
    expect(archived.removedWorktreeIds).toEqual([wtCleanMerged.session.worktreeId]);
    expect(archived.failedWorktrees.map((f) => f.worktreeId).sort()).toEqual(
      [wtUnmerged.session.worktreeId, wtMissingBase.session.worktreeId].sort(),
    );
    expect(existsSync(wtUnmerged.session.worktreePath)).toBe(true);
    expect(existsSync(wtMissingBase.session.worktreePath)).toBe(true);
  }, 35_000);

  it("[BE-P1-2] retries offline node.cancel in Outbox and terminates the stale running turn via reconnect reconcile staleRunsToCancel", async () => {
    const workRoot = makeWorkRoot("nous-e2e-pr19-offline-cancel");
    const workspaceDir = join(workRoot, "workspace");
    mkdirSync(workspaceDir, { recursive: true });

    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      port: 0,
      outboxPollMs: 40,
      outboxBaseRetryDelayMs: 60,
      defaultCwd: workspaceDir,
      defaultUseSandbox: false,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const node = new NodeAgent({
      nodeId: "node-e2e-cancel-reconn",
      hubWsUrl: hubInfo.localWsNodeUrl,
      keyDir: join(workRoot, "keys"),
      allowedRoots: [workspaceDir],
      reconnectBaseDelayMs: 600, // Keep link briefly offline so cancel executes strictly while disconnected
      providers: [
        {
          id: "mock-acp",
          command: process.execPath,
          args: [TSX_CLI, MOCK_AGENT],
          idleTimeoutMs: 60_000,
        },
      ],
    });
    await node.start();
    cleanups.push(() => node.stop());
    await waitFor(() => hub.isNodeConnected("node-e2e-cancel-reconn"), 10_000, "node connected");

    const bot = hub.orchestrator.createBot({
      name: "cancel-reconn-bot",
      defaultNodeId: "node-e2e-cancel-reconn",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: workspaceDir,
      permissionPolicy: "L1",
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });

    // Track delta confirming the 15s [SLOW_TASK] is actively executing inside ACP child process
    let sawRunningDelta = false;
    const unsubDelta = hub.eventBus.onDelta((evt) => {
      if (evt.sessionId === sess.id && evt.delta.type === "text_delta" && evt.delta.text.includes("Starting long task")) {
        sawRunningDelta = true;
      }
    });
    cleanups.push(() => unsubDelta());

    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    const startRes = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sess.id}/turns`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        userPrompt: "[SLOW_TASK]",
        cwd: workspaceDir,
        useSandbox: false,
      }),
    });
    expect(startRes.status).toBe(202);
    const startedTurn = (await startRes.json()) as { runId: string };

    await waitFor(
      () => sawRunningDelta && node.listActiveRuns().some((r) => r.runId === startedTurn.runId),
      15_000,
      "slow task active on NodeAgent",
    );

    // Simulate transient network drop on the NodeAgent WS while the ACP run stays alive on the node
    (node as unknown as { ws: { close(): void } | null }).ws?.close();
    await waitFor(() => !hub.isNodeConnected("node-e2e-cancel-reconn"), 5_000, "node temporarily offline");
    expect(node.listActiveRuns().some((r) => r.runId === startedTurn.runId)).toBe(true);

    // Cancel the running session while node is offline
    const cancelRes = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sess.id}/cancel`, {
      method: "POST",
      headers,
      body: JSON.stringify({ reason: "offline_user_cancel" }),
    });
    expect(cancelRes.status).toBe(200);

    // Explicitly drain control lane while offline -> MUST NOT mark done! Must remain pending for retry!
    await hub.outbox.drainLane("control");
    const offlineEffects = hub.coreDb.db
      .prepare("SELECT status, attempts FROM outbox_effects WHERE session_id = ? AND effect_type = 'node.cancel'")
      .all(sess.id) as Array<{ status: string; attempts: number }>;
    expect(offlineEffects.length).toBeGreaterThanOrEqual(1);
    expect(offlineEffects.every((e) => e.status === "pending" && e.attempts >= 1)).toBe(true);

    // NodeAgent automatically reconnects -> Hub sends session.cancel (priority: "control") for staleRunsToCancel
    // AND drains retried node.cancel -> terminates [SLOW_TASK] cleanly long before its 15s sleep!
    const reconnStart = Date.now();
    await waitFor(() => hub.isNodeConnected("node-e2e-cancel-reconn"), 10_000, "node reconnected");
    await waitFor(
      () => node.listActiveRuns().length === 0,
      8_000,
      "stale run terminated on NodeAgent after reconnect",
    );
    expect(Date.now() - reconnStart).toBeLessThan(10_000);

    await waitFor(
      () => {
        const rows = hub.coreDb.db
          .prepare("SELECT status FROM outbox_effects WHERE session_id = ? AND effect_type = 'node.cancel'")
          .all(sess.id) as Array<{ status: string }>;
        return rows.length > 0 && rows.every((r) => r.status === "done");
      },
      5_000,
      "retried node.cancel outbox effects completed",
    );

    const jobRow = hub.coreDb.db
      .prepare("SELECT state FROM jobs WHERE run_id = ?")
      .get(startedTurn.runId) as { state: string } | undefined;
    expect(jobRow?.state).toBe("cancelled");
  }, 30_000);

  it("[P2] delivers [SYSTEM_CONTEXT_UPDATE] to warm ACP session on Turn 2 after Workstream briefMd PATCH and omits it on Turn 3 when unchanged", async () => {
    const workRoot = makeWorkRoot("nous-e2e-pr19-brief-refresh");
    const workspaceDir = join(workRoot, "workspace");
    mkdirSync(workspaceDir, { recursive: true });

    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      port: 0,
      outboxPollMs: 20,
      defaultCwd: workspaceDir,
      defaultUseSandbox: false,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const node = new NodeAgent({
      nodeId: "node-e2e-brief",
      hubWsUrl: hubInfo.localWsNodeUrl,
      keyDir: join(workRoot, "keys"),
      allowedRoots: [workspaceDir],
      providers: [
        {
          id: "mock-acp",
          command: process.execPath,
          args: [TSX_CLI, MOCK_AGENT],
          idleTimeoutMs: 60_000,
        },
      ],
    });
    await node.start();
    cleanups.push(() => node.stop());
    await waitFor(() => hub.isNodeConnected("node-e2e-brief"), 10_000, "node-e2e-brief connected");

    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    const bot = hub.orchestrator.createBot({
      name: "brief-refresh-bot",
      defaultNodeId: "node-e2e-brief",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: workspaceDir,
      permissionPolicy: "L1",
    });

    const wsRes = await fetch(`${hubInfo.baseUrl}/api/v1/workstreams`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "API Pagination Migration",
        briefMd: "Brief V1: legacy offset pagination baseline.",
      }),
    });
    expect(wsRes.status).toBe(201);
    const { workstream: ws } = (await wsRes.json()) as { workstream: { id: string } };

    const sess = hub.orchestrator.createSession({
      botId: bot.id,
      workstreamId: ws.id,
    });

    // Turn 1: fresh ACP session receives V1 brief in system instructions, NOT [SYSTEM_CONTEXT_UPDATE]
    const turn1 = await runTurnAndWait(
      hub,
      hubInfo.baseUrl,
      sess.id,
      "[ECHO_PROMPT] Turn 1 baseline",
      workspaceDir,
    );
    expect(turn1.finalText).toContain("Brief V1: legacy offset pagination baseline.");
    expect(turn1.finalText).not.toContain("[SYSTEM_CONTEXT_UPDATE]");

    // Update Workstream briefMd via REST PATCH
    const patchRes = await fetch(`${hubInfo.baseUrl}/api/v1/workstreams/${ws.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        briefMd: "Brief V2: cursor pagination mandatory with p99 latency under 120ms.",
      }),
    });
    expect(patchRes.status).toBe(200);

    // Turn 2: warm resumed ACP session receives [SYSTEM_CONTEXT_UPDATE] with Brief V2!
    const turn2 = await runTurnAndWait(
      hub,
      hubInfo.baseUrl,
      sess.id,
      "[ECHO_PROMPT] Turn 2 after brief update",
      workspaceDir,
    );
    expect(turn2.finalText).toContain("[SYSTEM_CONTEXT_UPDATE]");
    expect(turn2.finalText).toContain("Brief V2: cursor pagination mandatory with p99 latency under 120ms.");
    expect(turn2.finalText).toContain("[/SYSTEM_CONTEXT_UPDATE]");
    expect(turn2.finalText).toContain("[ECHO_PROMPT] Turn 2 after brief update");

    // Turn 3: briefMd unchanged -> [SYSTEM_CONTEXT_UPDATE] is NOT resent!
    const turn3 = await runTurnAndWait(
      hub,
      hubInfo.baseUrl,
      sess.id,
      "[ECHO_PROMPT] Turn 3 unchanged brief",
      workspaceDir,
    );
    expect(turn3.finalText).not.toContain("[SYSTEM_CONTEXT_UPDATE]");
    expect(turn3.finalText).toBe("[ECHO_PROMPT] Turn 3 unchanged brief");

    expect(hub.orchestrator.getNode("node-e2e-brief")?.platform).toBe(HOST_PLATFORM);
  }, 35_000);
});
