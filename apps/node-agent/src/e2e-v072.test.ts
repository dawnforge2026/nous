import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { runGit } from "@nous/git-workspace";
import { HubServer } from "@nous/hub";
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

interface UiFrame {
  scope: string;
  event: Record<string, unknown>;
}

interface ParsedMcpResult {
  status: "OK" | "ERR";
  rawText: string;
  data?: unknown;
}

interface PlanEntry {
  content: string;
  status: string;
  priority?: string;
  activeForm?: string;
}

interface SessionPlanSnapshot {
  planId?: string;
  entries: PlanEntry[];
  markdown?: string;
  source?: string;
  turnIndex: number;
  updatedAt: number;
}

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

/**
 * Writes a self-contained ESM NDJSON mock ACP child process supporting v0.7.2 E2E flows:
 * - Native `plan` + `plan_update` (markdown checklist) + `hasNativePlan` suppression
 * - Tool-call fallbacks (`TodoWrite` and Codex `update_plan`)
 * - Peak single-call `usage_update` (`used`) decoupled from cumulative gross `usage`
 * - Interactive `session/request_permission` probes with clean `session/cancel` handling
 */
function writeV072MockAcpServer(dir: string): string {
  const scriptPath = join(dir, "v072-mock-acp.mjs");
  writeFileSync(
    scriptPath,
    `import { createInterface } from "node:readline";

let sessSeq = 0;
let reqSeq = 0;
const pendingClientRequests = new Map();
const activeSessionCancels = new Map();

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const notifyUpdate = (sessionId, update) =>
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });

function requestClient(method, params, sessionId) {
  const id = "agent-req-" + (++reqSeq);
  return new Promise((resolve) => {
    const cancel = () => {
      if (pendingClientRequests.delete(id)) {
        resolve({ outcome: { outcome: "cancelled" } });
      }
    };
    pendingClientRequests.set(id, { resolve, sessionId });
    activeSessionCancels.set(sessionId, cancel);
    send({ jsonrpc: "2.0", id, method, params });
  });
}

const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  // Incoming JSON-RPC response to an agent->client request (e.g. session/request_permission)
  if (!msg.method && msg.id !== undefined) {
    const entry = pendingClientRequests.get(msg.id);
    if (entry) {
      pendingClientRequests.delete(msg.id);
      activeSessionCancels.delete(entry.sessionId);
      entry.resolve(msg.result ?? { outcome: { outcome: "cancelled" } });
    }
    return;
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion ?? 1,
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true },
          sessionCapabilities: { resume: {} },
        },
        agentInfo: { name: "nous-v072-e2e-mock-acp", version: "0.7.2" },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    sessSeq += 1;
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "v072-sess-" + sessSeq } });
    return;
  }

  if (msg.method === "session/resume" || msg.method === "session/load") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/cancel") {
    const sid = msg.params?.sessionId;
    const cancelFn = sid ? activeSessionCancels.get(sid) : null;
    if (cancelFn) {
      activeSessionCancels.delete(sid);
      cancelFn();
    }
    return;
  }

  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = (msg.params.prompt ?? [])
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\\n");

    // When a rollover continuity handoff quotes earlier turns' prompts, the current user prompt
    // always appears last — select the directive whose last occurrence is furthest in \`text\`.
    const directiveTokens = [
      "[PLAN_NATIVE_TURN1]",
      "[PLAN_TOOL_FALLBACK_TURN2]",
      "[PEAK_LOW_GROSS_HIGH]",
      "[PEAK_HIGH_185K]",
      "[REQ_PERM_JSON]",
      "[PLAIN_REPLY:",
    ];
    let activeToken = "";
    let activePos = -1;
    for (const tok of directiveTokens) {
      const idx = text.lastIndexOf(tok);
      if (idx > activePos) {
        activePos = idx;
        activeToken = tok;
      }
    }
    const activeSlice = activePos >= 0 ? text.slice(activePos) : text;

    if (activeToken === "[PLAN_NATIVE_TURN1]") {
      notifyUpdate(sid, {
        sessionUpdate: "plan",
        entries: [
          { content: "Audit protocol", status: "completed", priority: "high" },
          {
            content: "Wire Plan Bar",
            status: "in_progress",
            priority: "high",
            activeForm: "Wiring Plan Bar",
          },
          { content: "Verify rollback", status: "pending", priority: "medium" },
        ],
      });
      // Duplicate TodoWrite tool_call MUST be suppressed once native plan is active
      notifyUpdate(sid, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-suppressed-todo",
        name: "TodoWrite",
        title: "TodoWrite",
        rawInput: { todos: [{ content: "Suppressed duplicate todo", status: "pending" }] },
      });
      // Native plan_update with markdown checklist
      notifyUpdate(sid, {
        sessionUpdate: "plan_update",
        plan: {
          type: "markdown",
          planId: "plan-md-t1",
          content: "## Turn 1 Plan\\n- [x] Audit protocol\\n- [~] Wire Plan Bar\\n- [ ] Verify rollback",
        },
      });
      notifyUpdate(sid, { sessionUpdate: "usage_update", used: 5000, size: 200000 });
      notifyUpdate(sid, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "TURN1_PLAN_OK" },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          stopReason: "end_turn",
          usage: { inputTokens: 5000, cachedTokens: 1000, outputTokens: 200, totalTokens: 5200 },
        },
      });
      return;
    }

    if (activeToken === "[PLAN_TOOL_FALLBACK_TURN2]") {
      notifyUpdate(sid, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-todo-turn2",
        name: "TodoWrite",
        title: "TodoWrite",
        rawInput: {
          todos: [
            { content: "Audit protocol", status: "completed", priority: "high" },
            { content: "Wire Plan Bar", status: "completed", priority: "high" },
            { content: "Verify rollback", status: "in_progress", priority: "medium" },
          ],
        },
      });
      notifyUpdate(sid, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-codex-turn2",
        name: "update_plan",
        title: "update_plan",
        rawInput: {
          plan: [
            { step: "Audit protocol", status: "completed" },
            { step: "Wire Plan Bar", status: "completed" },
            { step: "Verify rollback", status: "in_progress" },
            { step: "Ship release", status: "pending" },
          ],
        },
      });
      notifyUpdate(sid, { sessionUpdate: "usage_update", used: 6000, size: 200000 });
      notifyUpdate(sid, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "TURN2_FALLBACK_PLAN_OK" },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          stopReason: "end_turn",
          usage: { inputTokens: 6000, cachedTokens: 1500, outputTokens: 250, totalTokens: 6250 },
        },
      });
      return;
    }

    if (activeToken === "[PEAK_LOW_GROSS_HIGH]") {
      notifyUpdate(sid, { sessionUpdate: "usage_update", used: 45000, size: 200000 });
      notifyUpdate(sid, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "PEAK_LOW_GROSS_HIGH_OK" },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          stopReason: "end_turn",
          usage: {
            inputTokens: 1200000,
            cachedTokens: 1150000,
            outputTokens: 4000,
            totalTokens: 1204000,
          },
        },
      });
      return;
    }

    if (activeToken === "[PEAK_HIGH_185K]") {
      notifyUpdate(sid, { sessionUpdate: "usage_update", used: 185000, size: 200000 });
      notifyUpdate(sid, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "PEAK_HIGH_185K_OK" },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          stopReason: "end_turn",
          usage: {
            inputTokens: 250000,
            cachedTokens: 65000,
            outputTokens: 2000,
            totalTokens: 252000,
          },
        },
      });
      return;
    }

    const permMatch =
      activeToken === "[REQ_PERM_JSON]"
        ? /\\[REQ_PERM_JSON\\]([\\s\\S]*?)\\[\\/REQ_PERM_JSON\\]/.exec(activeSlice)
        : null;
    if (permMatch) {
      const payload = JSON.parse(permMatch[1]);
      const command = String(payload.command ?? "");
      const title = String(payload.title ?? "Run shell");
      const tcId = "tc-perm-" + (++reqSeq);
      notifyUpdate(sid, {
        sessionUpdate: "tool_call",
        toolCallId: tcId,
        title,
        kind: "execute",
        status: "pending",
        rawInput: { command },
      });
      const permRes = await requestClient(
        "session/request_permission",
        {
          sessionId: sid,
          toolCall: {
            toolCallId: tcId,
            title,
            kind: "execute",
            status: "pending",
            rawInput: { command },
          },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject_once", name: "Reject", kind: "reject_once" },
          ],
        },
        sid,
      );
      if (permRes?.outcome?.outcome === "cancelled") {
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } });
        return;
      }
      const allowed =
        permRes?.outcome?.outcome === "selected" && permRes?.outcome?.optionId === "allow_once";
      notifyUpdate(sid, {
        sessionUpdate: "tool_call_update",
        toolCallId: tcId,
        status: allowed ? "completed" : "failed",
        rawOutput: allowed ? { executed: true, command } : { executed: false, blockedBy: "L2_POLICY_REJECT" },
      });
      notifyUpdate(sid, {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: allowed ? "PERM_ALLOWED:" + command : "PERM_REJECTED:" + command,
        },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          stopReason: "end_turn",
          usage: { inputTokens: 500, cachedTokens: 0, outputTokens: 50, totalTokens: 550 },
        },
      });
      return;
    }

    const plainMatch = /\\[PLAIN_REPLY:([^\\]]+)\\]/.exec(activeSlice);
    const replyText = plainMatch ? plainMatch[1] : "ACK:" + activeSlice.slice(0, 64);
    notifyUpdate(sid, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: replyText },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: 400, cachedTokens: 0, outputTokens: 40, totalTokens: 440 },
      },
    });
  }
});
`,
    "utf-8",
  );
  return scriptPath;
}

describe("v0.7.2 Multi-Component E2E Suite (Hub + NodeAgent + Real ACP + Real Git + /ws/ui)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    // Strict LIFO teardown: UI WS -> NodeAgent -> HubServer -> rmSync (prevents Windows EBUSY)
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // Ensure remaining teardown callbacks still run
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
    cleanups.push(() => rmSync(real, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    return real;
  }

  async function connectUiSocket(
    baseUrl: string,
    apiToken: string,
  ): Promise<{
    ws: WebSocket;
    frames: UiFrame[];
    waitForFrame: (pred: (f: UiFrame) => boolean, timeoutMs?: number) => Promise<UiFrame>;
  }> {
    const wsUrl = `${baseUrl.replace(/^http:/, "ws:")}/ws/ui?token=${encodeURIComponent(apiToken)}`;
    const frames: UiFrame[] = [];
    const waiters: Array<{ pred: (f: UiFrame) => boolean; resolve: (f: UiFrame) => void }> = [];

    const ws = new WebSocket(wsUrl);
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });

    // Attach message listener BEFORE open so immediate `hello` frame is never raced/dropped
    await new Promise<void>((resolveHello, rejectHello) => {
      const timer = setTimeout(() => rejectHello(new Error("/ws/ui hello timeout")), 8_000);
      ws.on("message", (raw) => {
        const parsed = JSON.parse(raw.toString("utf-8")) as UiFrame;
        frames.push(parsed);
        if (parsed.scope === "system" && parsed.event?.type === "hello") {
          clearTimeout(timer);
          resolveHello();
        }
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          const w = waiters[i]!;
          if (w.pred(parsed)) {
            waiters.splice(i, 1);
            w.resolve(parsed);
          }
        }
      });
      ws.on("error", (err) => {
        clearTimeout(timer);
        rejectHello(err);
      });
    });

    const waitForFrame = (pred: (f: UiFrame) => boolean, timeoutMs = 10_000): Promise<UiFrame> => {
      const existing = frames.find(pred);
      if (existing) return Promise.resolve(existing);
      return new Promise<UiFrame>((resolveFrame, rejectFrame) => {
        const timer = setTimeout(() => rejectFrame(new Error("Timed out waiting for /ws/ui frame")), timeoutMs);
        waiters.push({
          pred,
          resolve: (f) => {
            clearTimeout(timer);
            resolveFrame(f);
          },
        });
      });
    };

    return { ws, frames, waitForFrame };
  }

  async function runTurnAndWait(
    hub: HubServer,
    baseUrl: string,
    sessionId: string,
    userPrompt: string,
    cwd: string,
    extraBody: Record<string, unknown> = {},
  ): Promise<{
    receipt: {
      sessionId: string;
      runId: string;
      generation: number;
      turnIndex: number;
      rolledOverFrom?: string;
      handoffInjected?: boolean;
    };
    finalText: string;
  }> {
    const res = await fetch(`${baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/turns`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${hub.apiToken}`,
        "content-type": "application/json",
        "idempotency-key": `e2e-v072-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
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
      handoffInjected?: boolean;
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
      () => {
        const st = hub.orchestrator.getSession(receipt.sessionId)?.status;
        return st === "idle" || st === "closed";
      },
      15_000,
      `session ${receipt.sessionId} idle/closed after turn ${receipt.turnIndex}`,
    );

    return { receipt, finalText };
  }

  it("[PR-B-1] streams native ACP plan/markdown & TodoWrite/update_plan fallbacks to /ws/ui, restores latestPlan on rollback, and inherits unfinished entries across rollover", async () => {
    const workRoot = makeWorkRoot("nous-e2e-v072-plan");
    const workspaceRoot = join(workRoot, "workspace");
    const repoDir = join(workspaceRoot, "plan-repo");
    mkdirSync(workspaceRoot, { recursive: true });
    await initTempGitRepo(repoDir, "plan-repo");
    const mockAcpPath = writeV072MockAcpServer(workRoot);

    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      port: 0,
      outboxPollMs: 20,
      defaultCwd: workspaceRoot,
      defaultUseSandbox: false,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const node = new NodeAgent({
      nodeId: "node-v072-plan",
      hubWsUrl: hubInfo.localWsNodeUrl,
      keyDir: join(workRoot, "keys"),
      allowedRoots: [workspaceRoot],
      providers: [
        {
          id: "mock-v072-acp",
          command: process.execPath,
          args: [mockAcpPath],
          idleTimeoutMs: 60_000,
        },
      ],
    });
    await node.start();
    cleanups.push(() => node.stop());
    await waitFor(() => hub.isNodeConnected("node-v072-plan"), 10_000, "node-v072-plan connected");

    const ui = await connectUiSocket(hubInfo.baseUrl, hub.apiToken);
    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    const projRes = await fetch(`${hubInfo.baseUrl}/api/v1/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "plan-repo",
        nodeId: "node-v072-plan",
        repoPath: repoDir,
        defaultBranch: "main",
      }),
    });
    expect(projRes.status).toBe(201);
    const { project } = (await projRes.json()) as { project: { id: string } };

    const bot = hub.orchestrator.createBot({
      name: "plan-runner-bot",
      defaultNodeId: "node-v072-plan",
      defaultProvider: "mock-v072-acp",
      defaultModel: "mock-v1",
      homeDir: workspaceRoot,
      permissionPolicy: "L1",
    });

    const sessRes = await fetch(`${hubInfo.baseUrl}/api/v1/projects/${project.id}/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        mode: "new_worktree",
        botId: bot.id,
        branch: "feat/plan-e2e",
        baseRef: "main",
        title: "Plan Bar E2E Session",
      }),
    });
    expect(sessRes.status).toBe(201);
    const { session: sess } = (await sessRes.json()) as {
      session: { id: string; worktreePath: string };
    };
    const wtPath = sess.worktreePath;

    // 1. Turn 1: Native ACP `plan` + suppressed duplicate `TodoWrite` + native markdown `plan_update`
    writeFileSync(join(wtPath, "turn1.txt"), "turn 1 work\n", "utf-8");
    const t1PlanFramePromise = ui.waitForFrame(
      (f) =>
        f.scope === "durable" &&
        f.event.kind === "plan_update" &&
        f.event.sessionId === sess.id &&
        (f.event.payload as { snapshot?: { planId?: string } })?.snapshot?.planId === "plan-md-t1",
    );
    const t1 = await runTurnAndWait(hub, hubInfo.baseUrl, sess.id, "[PLAN_NATIVE_TURN1]", wtPath);
    expect(t1.finalText).toBe("TURN1_PLAN_OK");
    const t1PlanFrame = await t1PlanFramePromise;
    expect(
      (t1PlanFrame.event.payload as { snapshot?: SessionPlanSnapshot }).snapshot?.entries.map(
        (e) => `${e.content}:${e.status}`,
      ),
    ).toEqual(["Audit protocol:completed", "Wire Plan Bar:in_progress", "Verify rollback:pending"]);

    // Verify duplicate TodoWrite was suppressed while hasNativePlan was true
    const t1UiPlanFrames = ui.frames.filter(
      (f) => f.scope === "durable" && f.event.kind === "plan_update" && f.event.sessionId === sess.id,
    );
    expect(
      t1UiPlanFrames.some((f) => JSON.stringify(f.event.payload).includes("Suppressed duplicate todo")),
    ).toBe(false);

    const getAfterT1 = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sess.id}`, { headers })
    ).json()) as { session: { latestPlan: SessionPlanSnapshot | null } };
    expect(getAfterT1.session.latestPlan).toMatchObject({
      planId: "plan-md-t1",
      source: "acp",
      turnIndex: 1,
    });
    expect(getAfterT1.session.latestPlan?.markdown).toContain("## Turn 1 Plan");
    expect(getAfterT1.session.latestPlan?.entries).toHaveLength(3);

    const cp1Evt = hub.orchestrator
      .listSessionEvents(sess.id, { tail: 50 })
      .find((e) => e.kind === "checkpoint" && e.turnIndex === 1);
    const cp1Ref = String((cp1Evt?.payload as { refName?: string } | undefined)?.refName ?? "");
    expect(cp1Ref).toMatch(/^refs\/agentos\/checkpoints\//);

    // 2. Turn 2: Tool fallback (`TodoWrite` + Codex `update_plan`) when no native plan is emitted
    writeFileSync(join(wtPath, "turn2.txt"), "turn 2 work\n", "utf-8");
    const t2PlanFramePromise = ui.waitForFrame(
      (f) =>
        f.scope === "durable" &&
        f.event.kind === "plan_update" &&
        f.event.sessionId === sess.id &&
        (f.event.payload as { snapshot?: SessionPlanSnapshot })?.snapshot?.source === "tool" &&
        ((f.event.payload as { snapshot?: SessionPlanSnapshot })?.snapshot?.entries?.length ?? 0) === 4,
    );
    const t2 = await runTurnAndWait(hub, hubInfo.baseUrl, sess.id, "[PLAN_TOOL_FALLBACK_TURN2]", wtPath);
    expect(t2.finalText).toBe("TURN2_FALLBACK_PLAN_OK");
    await t2PlanFramePromise;

    const getAfterT2 = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sess.id}`, { headers })
    ).json()) as { session: { latestPlan: SessionPlanSnapshot | null } };
    expect(getAfterT2.session.latestPlan?.source).toBe("tool");
    expect(getAfterT2.session.latestPlan?.turnIndex).toBe(2);
    expect(
      getAfterT2.session.latestPlan?.entries.map((e) => `${e.content}:${e.status}`),
    ).toEqual([
      "Audit protocol:completed",
      "Wire Plan Bar:completed",
      "Verify rollback:in_progress",
      "Ship release:pending",
    ]);

    // 3. Rollback to Turn 1 -> restores filesystem AND Turn 1's `latestPlan` snapshot!
    const rbRes = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sess.id}/rollback`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        targetTurnIndex: 1,
        refName: cp1Ref,
        worktreePath: wtPath,
      }),
    });
    expect(rbRes.status).toBe(200);
    expect(existsSync(join(wtPath, "turn1.txt"))).toBe(true);
    expect(existsSync(join(wtPath, "turn2.txt"))).toBe(false);

    const getAfterRollback = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sess.id}`, { headers })
    ).json()) as { session: { latestPlan: SessionPlanSnapshot | null } };
    expect(getAfterRollback.session.latestPlan).toMatchObject({
      planId: "plan-md-t1",
      source: "acp",
      turnIndex: 1,
    });
    expect(
      getAfterRollback.session.latestPlan?.entries.map((e) => `${e.content}:${e.status}`),
    ).toEqual(["Audit protocol:completed", "Wire Plan Bar:in_progress", "Verify rollback:pending"]);

    // 4. Rollover -> inherits ONLY unfinished plan entries into successor session and sets `rolledOverTo`!
    const narrowRes = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sess.id}/switch-model`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        provider: "mock-v072-acp",
        model: "mock-v1",
        contextWindowTokens: 4_000,
      }),
    });
    expect(narrowRes.status).toBe(200);

    const rolledTurn = await runTurnAndWait(
      hub,
      hubInfo.baseUrl,
      sess.id,
      "[PLAIN_REPLY:AFTER_PLAN_ROLLOVER]",
      wtPath,
    );
    expect(rolledTurn.finalText).toBe("AFTER_PLAN_ROLLOVER");
    expect(rolledTurn.receipt.rolledOverFrom).toBe(sess.id);
    const successorId = rolledTurn.receipt.sessionId;
    expect(successorId).not.toBe(sess.id);

    const oldSessAfterRollover = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sess.id}`, { headers })
    ).json()) as { session: { status: string; rolledOverTo: string | null } };
    expect(oldSessAfterRollover.session.status).toBe("closed");
    expect(oldSessAfterRollover.session.rolledOverTo).toBe(successorId);

    const successorAfterRollover = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${successorId}`, { headers })
    ).json()) as { session: { latestPlan: SessionPlanSnapshot | null; rolledOverTo: string | null } };
    expect(successorAfterRollover.session.rolledOverTo).toBeNull();
    expect(successorAfterRollover.session.latestPlan?.turnIndex).toBe(0);
    expect(
      successorAfterRollover.session.latestPlan?.entries.map((e) => `${e.content}:${e.status}`),
    ).toEqual(["Wire Plan Bar:in_progress", "Verify rollback:pending"]);
    expect(hub.orchestrator.getSession(successorId)?.continuityBrief).toContain("Unfinished Plan Steps:");
    expect(hub.orchestrator.getSession(successorId)?.continuityBrief).toContain("Wire Plan Bar");
  }, 45_000);

  it("[PR-A-P0-3] avoids false rollover on 1.2M gross cached input with 45k peakContextTokens, and triggers clean rollover at 185k peakContextTokens with rolledOverTo lineage", async () => {
    const workRoot = makeWorkRoot("nous-e2e-v072-peak-rollover");
    const workspaceDir = join(workRoot, "workspace");
    mkdirSync(workspaceDir, { recursive: true });
    const mockAcpPath = writeV072MockAcpServer(workRoot);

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
      nodeId: "node-v072-rollover",
      hubWsUrl: hubInfo.localWsNodeUrl,
      keyDir: join(workRoot, "keys"),
      allowedRoots: [workspaceDir],
      providers: [
        {
          id: "mock-v072-acp",
          command: process.execPath,
          args: [mockAcpPath],
          idleTimeoutMs: 60_000,
        },
      ],
    });
    await node.start();
    cleanups.push(() => node.stop());
    await waitFor(() => hub.isNodeConnected("node-v072-rollover"), 10_000, "node-v072-rollover connected");

    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    const bot = hub.orchestrator.createBot({
      name: "rollover-bot",
      defaultNodeId: "node-v072-rollover",
      defaultProvider: "mock-v072-acp",
      defaultModel: "mock-v1",
      homeDir: workspaceDir,
      permissionPolicy: "L1",
    });

    const sess = hub.orchestrator.createSession({
      botId: bot.id,
      title: "Peak Context Accuracy Session",
      contextWindowTokens: 200_000,
    });

    // 1. Turn 1: gross inputTokens = 1,200,000 (cached = 1,150,000), peakContextTokens = 45,000 vs 200k window
    const t1 = await runTurnAndWait(hub, hubInfo.baseUrl, sess.id, "[PEAK_LOW_GROSS_HIGH]", workspaceDir);
    expect(t1.finalText).toBe("PEAK_LOW_GROSS_HIGH_OK");
    expect(t1.receipt.sessionId).toBe(sess.id);

    const afterT1 = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sess.id}`, { headers })
    ).json()) as {
      session: {
        totalInputTokens: number;
        totalCachedTokens: number;
        lastTurnContextTokens: number | null;
        rolledOverTo: string | null;
      };
    };
    expect(afterT1.session.totalInputTokens).toBe(1_200_000);
    expect(afterT1.session.totalCachedTokens).toBe(1_150_000);
    expect(afterT1.session.lastTurnContextTokens).toBe(45_000);
    expect(afterT1.session.rolledOverTo).toBeNull();

    // 2. Turn 2 MUST NOT falsely roll over (45k / 200k = 22.5%), then reports peakContextTokens = 185,000 (92.5%)
    const t2 = await runTurnAndWait(hub, hubInfo.baseUrl, sess.id, "[PEAK_HIGH_185K]", workspaceDir);
    expect(t2.finalText).toBe("PEAK_HIGH_185K_OK");
    expect(t2.receipt.sessionId).toBe(sess.id);
    expect(t2.receipt.rolledOverFrom).toBeUndefined();

    const afterT2 = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sess.id}`, { headers })
    ).json()) as {
      session: { lastTurnContextTokens: number | null; rolledOverTo: string | null; status: string };
    };
    expect(afterT2.session.lastTurnContextTokens).toBe(185_000);
    expect(afterT2.session.rolledOverTo).toBeNull();
    expect(afterT2.session.status).toBe("idle");

    // 3. Turn 3 triggers clean rollover (185k / 200k >= 80%), returns { sessionId: newId, rolledOverFrom: oldId }
    const t3 = await runTurnAndWait(
      hub,
      hubInfo.baseUrl,
      sess.id,
      "[PLAIN_REPLY:CLEAN_ROLLOVER_DONE]",
      workspaceDir,
    );
    expect(t3.finalText).toBe("CLEAN_ROLLOVER_DONE");
    expect(t3.receipt.rolledOverFrom).toBe(sess.id);
    const newId = t3.receipt.sessionId;
    expect(newId).not.toBe(sess.id);

    const oldAfter = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sess.id}`, { headers })
    ).json()) as { session: { status: string; rolledOverTo: string | null } };
    expect(oldAfter.session.status).toBe("closed");
    expect(oldAfter.session.rolledOverTo).toBe(newId);

    const newAfter = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${newId}`, { headers })
    ).json()) as { session: { status: string; rolledOverTo: string | null } };
    expect(newAfter.session.status).toBe("idle");
    expect(newAfter.session.rolledOverTo).toBeNull();
  }, 35_000);

  it("[PR-A-P0-5 & PR-A-P0-9] exposes structured matchedRule/matchedSnippet, clears ghost approvals on session delete with /ws/ui broadcast, and enforces safe rm -rf /tmp/<subdir> boundaries", async () => {
    const workRoot = makeWorkRoot("nous-e2e-v072-approvals");
    const workspaceDir = join(workRoot, "workspace");
    mkdirSync(workspaceDir, { recursive: true });
    const mockAcpPath = writeV072MockAcpServer(workRoot);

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
      nodeId: "node-v072-perm",
      hubWsUrl: hubInfo.localWsNodeUrl,
      keyDir: join(workRoot, "keys"),
      allowedRoots: [workspaceDir],
      acpPermissionPolicy: "auto_l1",
      providers: [
        {
          id: "mock-v072-acp",
          command: process.execPath,
          args: [mockAcpPath],
          idleTimeoutMs: 60_000,
        },
      ],
    });
    await node.start();
    cleanups.push(() => node.stop());
    await waitFor(() => hub.isNodeConnected("node-v072-perm"), 10_000, "node-v072-perm connected");

    const ui = await connectUiSocket(hubInfo.baseUrl, hub.apiToken);
    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    const bot = hub.orchestrator.createBot({
      name: "perm-policy-bot",
      defaultNodeId: "node-v072-perm",
      defaultProvider: "mock-v072-acp",
      defaultModel: "mock-v1",
      homeDir: workspaceDir,
      permissionPolicy: "L1",
      acpPermissionPolicy: "auto_l1",
    });

    const permDirective = (command: string) =>
      `[REQ_PERM_JSON]${JSON.stringify({ command, title: "Run shell" })}[/REQ_PERM_JSON]`;

    const sessSafe = hub.orchestrator.createSession({ botId: bot.id, title: "Tmp Boundary Check" });

    // 1. `rm -rf /tmp/safe-cache-dir` executes cleanly as L1 with ZERO L2 prompt!
    const safeTmpTurn = await runTurnAndWait(
      hub,
      hubInfo.baseUrl,
      sessSafe.id,
      permDirective("rm -rf /tmp/safe-cache-dir"),
      workspaceDir,
    );
    expect(safeTmpTurn.finalText).toBe("PERM_ALLOWED:rm -rf /tmp/safe-cache-dir");
    const approvalsAfterSafe = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/approvals`, { headers })
    ).json()) as { approvals: unknown[] };
    expect(approvalsAfterSafe.approvals).toHaveLength(0);
    expect(
      ui.frames.some((f) => f.scope === "durable" && f.event.kind === "approval_req"),
    ).toBe(false);

    // Helper: trigger an L2 command, assert matchedRule/matchedSnippet, reject it, and wait for completion
    const assertCommandRequiresL2AndReject = async (sessionId: string, command: string) => {
      const turnRes = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sessionId}/turns`, {
        method: "POST",
        headers: {
          ...headers,
          "idempotency-key": `perm-l2-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        },
        body: JSON.stringify({
          userPrompt: permDirective(command),
          cwd: workspaceDir,
          permissionMode: "auto_edit",
          useSandbox: false,
        }),
      });
      expect(turnRes.status).toBe(202);
      const { turnIndex } = (await turnRes.json()) as { turnIndex: number };

      const approval = await waitFor(async () => {
        const res = await fetch(`${hubInfo.baseUrl}/api/v1/approvals?sessionId=${sessionId}`, { headers });
        const json = (await res.json()) as {
          approvals: Array<{
            approvalId: string;
            sessionId: string;
            matchedRule?: string;
            matchedSnippet?: string;
          }>;
        };
        return json.approvals[0] ?? null;
      }, 15_000, `L2 approval for ${command}`);

      expect(approval.matchedRule).toBe("mode_auto_edit_shell");
      expect(approval.matchedSnippet).toBe(command);

      const resolveRes = await fetch(
        `${hubInfo.baseUrl}/api/v1/approvals/${encodeURIComponent(approval.approvalId)}/resolve`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            sessionId,
            decision: "reject",
            resolvedBy: "owner-e2e",
          }),
        },
      );
      expect(resolveRes.status).toBe(200);

      const finalText = await waitFor(() => {
        const evs = hub.orchestrator.listSessionEvents(sessionId, { tail: 50 });
        const done = evs.find((e) => e.kind === "assistant_final" && e.turnIndex === turnIndex);
        return done ? String((done.payload as { finalText?: string }).finalText ?? "") : null;
      }, 15_000, `rejected turn final for ${command}`);
      expect(finalText).toBe(`PERM_REJECTED:${command}`);

      await waitFor(
        () => hub.orchestrator.getSession(sessionId)?.status === "idle",
        10_000,
        `session idle after rejecting ${command}`,
      );
    };

    // 2. `rm -rf /tmp/*` and `rm -rf /tmp/../etc` MUST still require L2 approval!
    await assertCommandRequiresL2AndReject(sessSafe.id, "rm -rf /tmp/*");
    await assertCommandRequiresL2AndReject(sessSafe.id, "rm -rf /tmp/../etc");

    // 3. Multi-line `rm -rf ./target-dir` triggers structured matchedRule & matchedSnippet in
    //    both /approvals and /inbox; DELETE /sessions/:id broadcasts session_deleted + approvals_updated
    //    and immediately leaves 0 ghost approvals in /inbox!
    const sessGhost = hub.orchestrator.createSession({ botId: bot.id, title: "Ghost Approval Session" });
    const multiLineScript = ["echo starting cleanup", "rm -rf ./target-dir", "echo done"].join("\n");
    const ghostTurnRes = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sessGhost.id}/turns`, {
      method: "POST",
      headers: {
        ...headers,
        "idempotency-key": `ghost-l2-${Date.now()}`,
      },
      body: JSON.stringify({
        userPrompt: permDirective(multiLineScript),
        cwd: workspaceDir,
        permissionMode: "auto_edit",
        useSandbox: false,
      }),
    });
    expect(ghostTurnRes.status).toBe(202);

    const ghostApproval = await waitFor(async () => {
      const res = await fetch(`${hubInfo.baseUrl}/api/v1/approvals?sessionId=${sessGhost.id}`, { headers });
      const json = (await res.json()) as {
        approvals: Array<{
          approvalId: string;
          sessionId: string;
          matchedRule?: string;
          matchedSnippet?: string;
        }>;
      };
      return json.approvals[0] ?? null;
    }, 15_000, "ghost session L2 approval");

    expect(ghostApproval.matchedRule).toBe("mode_auto_edit_shell");
    expect(ghostApproval.matchedSnippet).toBe("echo starting cleanup");

    const inboxBeforeDelete = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/inbox`, { headers })
    ).json()) as {
      pendingApprovals: Array<{
        approvalId: string;
        sessionId: string;
        matchedRule?: string;
        matchedSnippet?: string;
      }>;
      totalCount: number;
    };
    const inboxMatch = inboxBeforeDelete.pendingApprovals.find(
      (a) => a.approvalId === ghostApproval.approvalId,
    );
    expect(inboxMatch).toBeTruthy();
    expect(inboxMatch?.matchedRule).toBe("mode_auto_edit_shell");
    expect(inboxMatch?.matchedSnippet).toBe("echo starting cleanup");

    const sessionDeletedPromise = ui.waitForFrame(
      (f) =>
        f.scope === "durable" &&
        f.event.kind === "session_deleted" &&
        (f.event.payload as { sessionId?: string })?.sessionId === sessGhost.id,
    );
    const approvalsUpdatedPromise = ui.waitForFrame(
      (f) =>
        f.scope === "durable" &&
        f.event.kind === "approvals_updated" &&
        Array.isArray((f.event.payload as { cancelledApprovals?: string[] })?.cancelledApprovals) &&
        ((f.event.payload as { cancelledApprovals?: string[] }).cancelledApprovals ?? []).includes(
          ghostApproval.approvalId,
        ),
    );

    const delRes = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sessGhost.id}`, {
      method: "DELETE",
      headers,
    });
    expect(delRes.status).toBe(200);
    const delBody = (await delRes.json()) as { deleted: boolean; cancelledApprovals: string[] };
    expect(delBody.deleted).toBe(true);
    expect(delBody.cancelledApprovals).toContain(ghostApproval.approvalId);

    await Promise.all([sessionDeletedPromise, approvalsUpdatedPromise]);

    const inboxAfterDelete = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/inbox`, { headers })
    ).json()) as { pendingApprovals: unknown[]; totalCount: number };
    expect(inboxAfterDelete.pendingApprovals).toHaveLength(0);
    expect(inboxAfterDelete.totalCount).toBe(0);

    const approvalsAfterDelete = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/approvals`, { headers })
    ).json()) as { approvals: unknown[] };
    expect(approvalsAfterDelete.approvals).toHaveLength(0);

    // Wait for cancelled ACP child run on node to finish winding down cleanly before teardown
    await waitFor(() => node.listActiveRuns().length === 0, 10_000, "node active runs drained");
  }, 45_000);

  it("[PR-B-2] runs full Workstream v2 lifecycle via real ACP MCP: create, bind_session subtree, multi-bot CJK/English docs, FTS5 search, closure summary synthesis, and archive", async () => {
    const workRoot = makeWorkRoot("nous-e2e-v072-workstream-v2");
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
      nodeId: "node-v072-ws",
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
    await waitFor(() => hub.isNodeConnected("node-v072-ws"), 10_000, "node-v072-ws connected");

    const ui = await connectUiSocket(hubInfo.baseUrl, hub.apiToken);
    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    const coordBot = hub.orchestrator.createBot({
      name: "lead-coordinator",
      defaultNodeId: "node-v072-ws",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: workspaceDir,
      permissionPolicy: "L1",
    });
    const apiBot = hub.orchestrator.createBot({
      name: "api-specialist",
      defaultNodeId: "node-v072-ws",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: workspaceDir,
      permissionPolicy: "L1",
    });
    const qaBot = hub.orchestrator.createBot({
      name: "qa-specialist",
      defaultNodeId: "node-v072-ws",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: workspaceDir,
      permissionPolicy: "L1",
    });

    const coordSess = hub.orchestrator.createSession({ botId: coordBot.id, title: "Lead Kickoff" });
    // Separate subtree owned by coordinator bot + child/grandchild specialists to bind via `nous_workstream_bind_session`
    const subtreeRootSess = hub.orchestrator.createSession({ botId: coordBot.id, title: "Subtree Root" });
    const subtreeChildSess = hub.orchestrator.createSession({
      botId: apiBot.id,
      parentSessionId: subtreeRootSess.id,
      title: "API Spec Child",
    });
    const subtreeLeafSess = hub.orchestrator.createSession({
      botId: qaBot.id,
      parentSessionId: subtreeChildSess.id,
      title: "QA Verification Leaf",
    });

    // 1. Coordinator calls `nous_workstream_create` with `bindCurrentSession: true`
    const wsCreatedPromise = ui.waitForFrame(
      (f) => f.scope === "durable" && f.event.kind === "workstream_updated",
    );
    const createTurn = await runTurnAndWait(
      hub,
      hubInfo.baseUrl,
      coordSess.id,
      mcpCallDirective("nous_workstream_create", {
        title: "Unified Telemetry Pipeline v2",
        phase: "planning",
        briefMd: "# Scope\nStandardize telemetry envelopes and closure synthesis across services.",
        tags: ["telemetry", "v072"],
        bindCurrentSession: true,
        includeSubtree: true,
      }),
      workspaceDir,
    );
    const createMcp = parseMcpOutputs(createTurn.finalText);
    expect(createMcp).toHaveLength(1);
    expect(createMcp[0]?.status).toBe("OK");
    const createdPayload = createMcp[0]?.data as {
      workstream: { id: string; coordinatorBotId: string; phase: string; status: string };
      boundSessionIds: string[];
    };
    const wsId = createdPayload.workstream.id;
    expect(createdPayload.workstream.coordinatorBotId).toBe(coordBot.id);
    expect(createdPayload.workstream.phase).toBe("planning");
    expect(createdPayload.workstream.status).toBe("active");
    expect(createdPayload.boundSessionIds).toContain(coordSess.id);
    await wsCreatedPromise;

    // 2. Coordinator cross-tree bind of another root session is blocked (`[BE-P0-3]` removed cross-tree isSameBot),
    // while `subtreeRootSess` (coordinator bot owning its own subtree) binds its entire delegation subtree cleanly!
    const crossTreeBindTurn = await runTurnAndWait(
      hub,
      hubInfo.baseUrl,
      coordSess.id,
      mcpCallDirective("nous_workstream_bind_session", {
        workstreamId: wsId,
        sessionId: subtreeRootSess.id,
        includeSubtree: true,
      }),
      workspaceDir,
    );
    const crossTreeMcp = parseMcpOutputs(crossTreeBindTurn.finalText);
    expect(crossTreeMcp).toHaveLength(1);
    expect(crossTreeMcp[0]?.status).toBe("ERR");
    expect(crossTreeMcp[0]?.rawText).toContain("FORBIDDEN_SESSION_ACCESS");

    const bindTurn = await runTurnAndWait(
      hub,
      hubInfo.baseUrl,
      subtreeRootSess.id,
      mcpCallDirective("nous_workstream_bind_session", {
        workstreamId: wsId,
        sessionId: subtreeRootSess.id,
        includeSubtree: true,
      }),
      workspaceDir,
    );
    const bindMcp = parseMcpOutputs(bindTurn.finalText);
    expect(bindMcp).toHaveLength(1);
    expect(bindMcp[0]?.status).toBe("OK");
    const boundIds = (bindMcp[0]?.data as { updatedSessionIds: string[] }).updatedSessionIds;
    expect(boundIds).toEqual(
      expect.arrayContaining([subtreeRootSess.id, subtreeChildSess.id, subtreeLeafSess.id]),
    );

    // 3. Multi-bot collaborative docs: `api-specialist` writes CJK + English doc; `qa-specialist` cannot overwrite it
    const apiDocTurn = await runTurnAndWait(
      hub,
      hubInfo.baseUrl,
      subtreeChildSess.id,
      mcpCallDirective("nous_workstream_write_doc", {
        slug: "telemetry-contract",
        title: "Telemetry Envelope Contract",
        contentMd: [
          "# Telemetry Envelope Contract",
          "",
          "All edge agents MUST validate MonotonicEnvelopeSequence before persisting checkpoints.",
          "在多端联调阶段，所有服务必须严格遵循幂等契约并校验快照一致性。",
        ].join("\n"),
      }),
      workspaceDir,
    );
    const apiDocMcp = parseMcpOutputs(apiDocTurn.finalText);
    expect(apiDocMcp).toHaveLength(1);
    expect(apiDocMcp[0]?.status).toBe("OK");
    expect((apiDocMcp[0]?.data as { doc: { authorBotId: string } }).doc.authorBotId).toBe(apiBot.id);

    const qaDocsTurn = await runTurnAndWait(
      hub,
      hubInfo.baseUrl,
      subtreeLeafSess.id,
      [
        mcpCallDirective("nous_workstream_write_doc", {
          slug: "telemetry-contract",
          title: "Clobber Attempt",
          contentMd: "Should fail with DOC_OWNED_BY_ANOTHER_BOT",
        }),
        mcpCallDirective("nous_workstream_write_doc", {
          slug: "qa-matrix",
          title: "QA Verification Matrix",
          contentMd: [
            "Verified desktop, web, and CLI pagination end-to-end across all target viewports and OS runners.",
            "",
            "## Appendix: Cold Retrieval Marker",
            `${"Verification details for regression matrix stability. ".repeat(8)}ArchivedDocIndexTokenV072.`,
          ].join("\n"),
        }),
      ].join("\n"),
      workspaceDir,
    );
    const qaDocsMcp = parseMcpOutputs(qaDocsTurn.finalText);
    expect(qaDocsMcp).toHaveLength(2);
    expect(qaDocsMcp[0]?.status).toBe("ERR");
    expect(qaDocsMcp[0]?.rawText).toContain("DOC_OWNED_BY_ANOTHER_BOT");
    expect(qaDocsMcp[1]?.status).toBe("OK");
    expect((qaDocsMcp[1]?.data as { doc: { authorBotId: string } }).doc.authorBotId).toBe(qaBot.id);

    // 4. Verify `GET /api/v1/workstreams/search?q=...` hits `workstream_docs_fts` for English & CJK terms!
    const enSearchRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/workstreams/search?q=${encodeURIComponent("MonotonicEnvelopeSequence")}`,
      { headers },
    );
    expect(enSearchRes.status).toBe(200);
    const enSearch = (await enSearchRes.json()) as {
      hits: Array<{
        workstreamId: string;
        matchSource?: string;
        matchDocSlug?: string;
        matchDocTitle?: string;
        snippet: string;
      }>;
    };
    expect(enSearch.hits).toHaveLength(1);
    expect(enSearch.hits[0]).toMatchObject({
      workstreamId: wsId,
      matchSource: "doc",
      matchDocSlug: "telemetry-contract",
      matchDocTitle: "Telemetry Envelope Contract",
    });
    expect(enSearch.hits[0]?.snippet).toContain("<mark>MonotonicEnvelopeSequence</mark>");

    const cjkSearchRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/workstreams/search?q=${encodeURIComponent("幂等契约")}`,
      { headers },
    );
    expect(cjkSearchRes.status).toBe(200);
    const cjkSearch = (await cjkSearchRes.json()) as {
      hits: Array<{
        workstreamId: string;
        matchSource?: string;
        matchDocSlug?: string;
        snippet: string;
      }>;
    };
    expect(cjkSearch.hits).toHaveLength(1);
    expect(cjkSearch.hits[0]).toMatchObject({
      workstreamId: wsId,
      matchSource: "doc",
      matchDocSlug: "telemetry-contract",
    });
    expect(cjkSearch.hits[0]?.snippet).toContain("<mark>幂等契约</mark>");

    // 5. Emit a friction conclusion so `generate-closure-summary` extracts reusable knowledge drafts
    await runTurnAndWait(hub, hubInfo.baseUrl, subtreeChildSess.id, "[EMIT_FRICTION]", workspaceDir);

    // Wait for any async child-report parent wakeups across the workstream tree to finish cleanly
    await waitFor(
      () => {
        const allWsSessions = hub.orchestrator.listSessionsByWorkstream(wsId);
        const allIdle = allWsSessions.every((s) => s.status === "idle" || s.status === "closed");
        return allIdle && node.listActiveRuns().length === 0;
      },
      20_000,
      "all workstream sessions idle before closure & archive",
    );

    const closureRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/workstreams/${wsId}/generate-closure-summary`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "deterministic" }),
      },
    );
    expect(closureRes.status).toBe(200);
    const closureJson = (await closureRes.json()) as {
      workstreamId: string;
      closureSummary: string;
      suggestedDrafts: Array<{ title: string; contentMd: string }>;
    };
    expect(closureJson.workstreamId).toBe(wsId);
    expect(closureJson.closureSummary).toContain("## 最终方案");
    expect(closureJson.closureSummary).toContain("## 关键拍板");
    expect(closureJson.closureSummary).toContain("## 踩坑与可复用结论");
    expect(closureJson.suggestedDrafts.length).toBeGreaterThan(0);

    // 6. Coordinator archives the Workstream via `nous_workstream_archive`
    const archiveTurn = await runTurnAndWait(
      hub,
      hubInfo.baseUrl,
      coordSess.id,
      mcpCallDirective("nous_workstream_archive", {
        workstreamId: wsId,
        closureSummary: closureJson.closureSummary,
      }),
      workspaceDir,
    );
    const archiveMcp = parseMcpOutputs(archiveTurn.finalText);
    expect(archiveMcp).toHaveLength(1);
    expect(archiveMcp[0]?.status).toBe("OK");
    const archiveData = archiveMcp[0]?.data as {
      workstream: { id: string; status: string; closureSummary: string | null };
      archivedSessionIds: string[];
    };
    expect(archiveData.workstream.status).toBe("archived");
    expect(archiveData.workstream.closureSummary).toContain("## 最终方案");
    expect(archiveData.archivedSessionIds).toEqual(
      expect.arrayContaining([
        coordSess.id,
        subtreeRootSess.id,
        subtreeChildSess.id,
        subtreeLeafSess.id,
      ]),
    );
    expect(hub.orchestrator.getSession(coordSess.id)?.status).toBe("closed");

    const archivedClosureRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/workstreams/search?status=archived&q=${encodeURIComponent("踩坑与可复用结论")}`,
      { headers },
    );
    expect(archivedClosureRes.status).toBe(200);
    const archivedClosure = (await archivedClosureRes.json()) as {
      hits: Array<{ workstreamId: string; status: string; matchSource?: string }>;
    };
    expect(archivedClosure.hits[0]).toMatchObject({
      workstreamId: wsId,
      status: "archived",
      matchSource: "closure",
    });

    const archivedDocRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/workstreams/search?status=archived&q=${encodeURIComponent("ArchivedDocIndexTokenV072")}`,
      { headers },
    );
    expect(archivedDocRes.status).toBe(200);
    const archivedDoc = (await archivedDocRes.json()) as {
      hits: Array<{ workstreamId: string; status: string; matchSource?: string; matchDocSlug?: string }>;
    };
    expect(archivedDoc.hits[0]).toMatchObject({
      workstreamId: wsId,
      status: "archived",
      matchSource: "doc",
      matchDocSlug: "qa-matrix",
    });
  }, 60_000);

  it("[PR-C-4 & PR-C-6] serves read-only repo files while blocking traversal/.git/.env, exposes node telemetry & offline delete, paginates events via beforeSeq, and enforces SSRF 400 + offline 200 on /updates/latest", async () => {
    const workRoot = makeWorkRoot("nous-e2e-v072-files-ops");
    const workspaceRoot = join(workRoot, "workspace");
    const repoDir = join(workspaceRoot, "sample-repo");
    mkdirSync(join(repoDir, "src", "nested"), { recursive: true });
    await initTempGitRepo(repoDir, "sample-repo");
    writeFileSync(join(repoDir, "src", "index.ts"), 'export const release = "v0.7.2";\n', "utf-8");
    writeFileSync(join(repoDir, "src", "nested", "util.ts"), "export const ok = true;\n", "utf-8");
    writeFileSync(join(repoDir, ".env"), "API_KEY=super-secret-value\n", "utf-8");
    writeFileSync(join(repoDir, ".env.example"), "API_KEY=replace-me\n", "utf-8");
    writeFileSync(join(workRoot, "outside.txt"), "top-secret-outside-repo\n", "utf-8");
    const mockAcpPath = writeV072MockAcpServer(workRoot);

    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      port: 0,
      outboxPollMs: 20,
      defaultCwd: workspaceRoot,
      defaultUseSandbox: false,
      updateFetch: (async () => {
        throw new Error("EHOSTUNREACH: unreachable test endpoint");
      }) as typeof fetch,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const node = new NodeAgent({
      nodeId: "node-v072-ops",
      name: "Ops Verification Node",
      agentVersion: "0.7.2-e2e",
      hubWsUrl: hubInfo.localWsNodeUrl,
      keyDir: join(workRoot, "keys"),
      allowedRoots: [workspaceRoot],
      heartbeatIntervalMs: 500,
      providers: [
        {
          id: "mock-v072-acp",
          command: process.execPath,
          args: [mockAcpPath],
          idleTimeoutMs: 60_000,
        },
      ],
    });
    await node.start();
    let nodeStopped = false;
    cleanups.push(async () => {
      if (!nodeStopped) {
        nodeStopped = true;
        await node.stop();
      }
    });
    await waitFor(() => hub.isNodeConnected("node-v072-ops"), 10_000, "node-v072-ops connected");

    const ui = await connectUiSocket(hubInfo.baseUrl, hub.apiToken);
    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    // 1. Read-only repo file tree & content + strict security rejections (`../`, `.git/config`, outside allowedRoots)
    const rootTreeRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-v072-ops/files/tree?cwd=${encodeURIComponent(repoDir)}`,
      { headers },
    );
    expect(rootTreeRes.status).toBe(200);
    const rootTree = (await rootTreeRes.json()) as {
      relPath: string;
      entries: Array<{ name: string; path: string; kind: string }>;
      truncated: boolean;
    };
    expect(rootTree.entries.map((e) => e.name)).toContain("src");
    expect(rootTree.entries.map((e) => e.name)).toContain("README.md");
    expect(rootTree.entries.map((e) => e.name)).not.toContain(".git");

    const srcTreeRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-v072-ops/files/tree?cwd=${encodeURIComponent(repoDir)}&path=src`,
      { headers },
    );
    expect(srcTreeRes.status).toBe(200);
    const srcTree = (await srcTreeRes.json()) as {
      entries: Array<{ name: string; path: string; kind: string }>;
    };
    expect(srcTree.entries.map((e) => e.name)).toEqual(expect.arrayContaining(["nested", "index.ts"]));

    const fileContentRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-v072-ops/files/content?cwd=${encodeURIComponent(repoDir)}&path=src/index.ts`,
      { headers },
    );
    expect(fileContentRes.status).toBe(200);
    const fileContent = (await fileContentRes.json()) as {
      path: string;
      binary: boolean;
      truncated: boolean;
      content: string;
    };
    expect(fileContent.path).toBe("src/index.ts");
    expect(fileContent.binary).toBe(false);
    expect(fileContent.truncated).toBe(false);
    expect(fileContent.content).toContain('export const release = "v0.7.2";');

    const traversalFileRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-v072-ops/files/content?cwd=${encodeURIComponent(repoDir)}&path=${encodeURIComponent("../../outside.txt")}`,
      { headers },
    );
    expect(traversalFileRes.status).toBe(400);

    const traversalTreeRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-v072-ops/files/tree?cwd=${encodeURIComponent(repoDir)}&path=${encodeURIComponent("..")}`,
      { headers },
    );
    expect(traversalTreeRes.status).toBe(400);

    const gitConfigRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-v072-ops/files/content?cwd=${encodeURIComponent(repoDir)}&path=${encodeURIComponent(".git/config")}`,
      { headers },
    );
    expect(gitConfigRes.status).toBe(400);

    const gitTreeRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-v072-ops/files/tree?cwd=${encodeURIComponent(repoDir)}&path=${encodeURIComponent(".git")}`,
      { headers },
    );
    expect(gitTreeRes.status).toBe(400);

    const gitCwdRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-v072-ops/files/content?cwd=${encodeURIComponent(join(repoDir, ".git"))}&path=config`,
      { headers },
    );
    expect(gitCwdRes.status).toBe(400);

    const dotEnvRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-v072-ops/files/content?cwd=${encodeURIComponent(repoDir)}&path=${encodeURIComponent(".env")}`,
      { headers },
    );
    expect(dotEnvRes.status).toBe(403);
    expect(((await dotEnvRes.json()) as { error: string }).error).toBe("SENSITIVE_FILE_BLOCKED");

    const dotEnvExampleRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-v072-ops/files/content?cwd=${encodeURIComponent(repoDir)}&path=${encodeURIComponent(".env.example")}`,
      { headers },
    );
    expect(dotEnvExampleRes.status).toBe(200);

    const outsideRootRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-v072-ops/files/tree?cwd=${encodeURIComponent(workRoot)}`,
      { headers },
    );
    expect(outsideRootRes.status).toBe(400);
    expect(((await outsideRootRes.json()) as { error: string }).error).toBe(
      "PATH_OUTSIDE_ALLOWED_ROOTS",
    );

    // 2. Real NodeAgent heartbeat telemetry persisted and exposed on `GET /api/v1/nodes`
    const telemetryNode = await waitFor(async () => {
      const res = await fetch(`${hubInfo.baseUrl}/api/v1/nodes`, { headers });
      expect(res.status).toBe(200);
      const json = (await res.json()) as {
        nodes: Array<{
          id: string;
          platform: string;
          cpuLoadPct: number | null;
          memoryUsedMb: number | null;
          agentVersion: string | null;
        }>;
      };
      const found = json.nodes.find((n) => n.id === "node-v072-ops");
      return found && found.cpuLoadPct !== null && found.memoryUsedMb !== null ? found : null;
    }, 10_000, "node telemetry populated via real heartbeat");

    expect(telemetryNode.platform).toBe(HOST_PLATFORM);
    expect(telemetryNode.cpuLoadPct).toBeGreaterThanOrEqual(0);
    expect(telemetryNode.cpuLoadPct).toBeLessThanOrEqual(100);
    expect(telemetryNode.memoryUsedMb).toBeGreaterThanOrEqual(0);
    expect(telemetryNode.agentVersion).toBe("0.7.2-e2e");

    // 3. `beforeSeq` event pagination over real multi-turn history
    const bot = hub.orchestrator.createBot({
      name: "pagination-bot",
      defaultNodeId: "node-v072-ops",
      defaultProvider: "mock-v072-acp",
      defaultModel: "mock-v1",
      homeDir: workspaceRoot,
      permissionPolicy: "L1",
    });
    const pageSess = hub.orchestrator.createSession({ botId: bot.id, title: "Pagination E2E" });
    for (let i = 1; i <= 4; i += 1) {
      const turn = await runTurnAndWait(
        hub,
        hubInfo.baseUrl,
        pageSess.id,
        `[PLAIN_REPLY:PAGE_TURN_${i}]`,
        workspaceRoot,
      );
      expect(turn.finalText).toBe(`PAGE_TURN_${i}`);
    }

    const fullEventsRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/sessions/${pageSess.id}/events?limit=200`,
      { headers },
    );
    expect(fullEventsRes.status).toBe(200);
    const fullEvents = ((await fullEventsRes.json()) as { events: Array<{ seq: number }> }).events;
    expect(fullEvents.length).toBeGreaterThanOrEqual(8);

    const latestPageRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/sessions/${pageSess.id}/events?tail=3`,
      { headers },
    );
    expect(latestPageRes.status).toBe(200);
    const latestPage = (await latestPageRes.json()) as {
      events: Array<{ seq: number }>;
      hasMore: boolean;
    };
    expect(latestPage.events).toHaveLength(3);
    expect(latestPage.hasMore).toBe(true);

    const collected = [...latestPage.events];
    let cursor = latestPage.events[0]!.seq;
    let hasMore = latestPage.hasMore;
    let guard = 0;
    while (hasMore && guard < 20) {
      guard += 1;
      const prevRes = await fetch(
        `${hubInfo.baseUrl}/api/v1/sessions/${pageSess.id}/events?beforeSeq=${cursor}&limit=3`,
        { headers },
      );
      expect(prevRes.status).toBe(200);
      const prev = (await prevRes.json()) as {
        events: Array<{ seq: number }>;
        hasMore: boolean;
      };
      expect(prev.events.length).toBeGreaterThan(0);
      expect(prev.events.every((e) => e.seq < cursor)).toBe(true);
      for (let idx = 1; idx < prev.events.length; idx += 1) {
        expect(prev.events[idx - 1]!.seq).toBeLessThan(prev.events[idx]!.seq);
      }
      collected.unshift(...prev.events);
      cursor = prev.events[0]!.seq;
      hasMore = prev.hasMore;
    }
    expect(hasMore).toBe(false);
    expect(collected.map((e) => e.seq)).toEqual(fullEvents.map((e) => e.seq));

    // 4. SSRF protection (`400 INVALID_UPDATER_ENDPOINT` on loopback) + graceful offline degradation (`200` on unreachable public/TEST-NET endpoint)
    const ssrfUpdateRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/updates/latest?force=1&endpoint=${encodeURIComponent("http://127.0.0.1:1/unreachable.json")}`,
      { headers },
    );
    expect(ssrfUpdateRes.status).toBe(400);
    expect(((await ssrfUpdateRes.json()) as { error: string }).error).toBe(
      "INVALID_UPDATER_ENDPOINT",
    );

    const offlineUpdateRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/updates/latest?force=1&endpoint=${encodeURIComponent("https://192.0.2.1/latest.json")}`,
      { headers },
    );
    expect(offlineUpdateRes.status).toBe(200);
    const offlineUpdate = (await offlineUpdateRes.json()) as {
      available: boolean;
      checkFailed: boolean;
      reason?: string;
      latestVersion: string | null;
    };
    expect(offlineUpdate.available).toBe(false);
    expect(offlineUpdate.checkFailed).toBe(true);
    expect(offlineUpdate.latestVersion).toBeNull();

    // 5. `DELETE /api/v1/nodes/:id`: rejects online with 409 NODE_ONLINE, succeeds after disconnect!
    const delOnlineRes = await fetch(`${hubInfo.baseUrl}/api/v1/nodes/node-v072-ops`, {
      method: "DELETE",
      headers,
    });
    expect(delOnlineRes.status).toBe(409);
    expect(((await delOnlineRes.json()) as { error: string }).error).toBe("NODE_ONLINE");

    // Cleanly disconnect NodeAgent and free bot/session references so offline node delete succeeds
    nodeStopped = true;
    await node.stop();
    await waitFor(() => !hub.isNodeConnected("node-v072-ops"), 10_000, "node-v072-ops disconnected");

    const delSessRes = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${pageSess.id}`, {
      method: "DELETE",
      headers,
    });
    expect(delSessRes.status).toBe(200);
    const delBotRes = await fetch(`${hubInfo.baseUrl}/api/v1/bots/${bot.id}`, {
      method: "DELETE",
      headers,
    });
    expect(delBotRes.status).toBe(200);

    const nodeDeletedPromise = ui.waitForFrame(
      (f) =>
        f.scope === "durable" &&
        f.event.kind === "node_deleted" &&
        (f.event.payload as { nodeId?: string })?.nodeId === "node-v072-ops",
    );
    const delOfflineRes = await fetch(`${hubInfo.baseUrl}/api/v1/nodes/node-v072-ops`, {
      method: "DELETE",
      headers,
    });
    expect(delOfflineRes.status).toBe(200);
    expect(((await delOfflineRes.json()) as { deleted: boolean }).deleted).toBe(true);
    await nodeDeletedPromise;

    const nodesAfterDelete = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/nodes`, { headers })
    ).json()) as { nodes: Array<{ id: string }> };
    expect(nodesAfterDelete.nodes.some((n) => n.id === "node-v072-ops")).toBe(false);
  }, 45_000);
});
