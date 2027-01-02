import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { CanonicalTurnEventSchema, type PolicyRejectionRecord } from "@nous/protocol";
import { NodeAgent } from "./index.js";

describe("Wave 3.8 — NodeAgent Hard Policy Rejection Recording on done & Same-Turn Recovery", () => {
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

  it("records redacted l0_write_or_exec_denied rejections on outbound done", async () => {
    const base = makeDir("nous-policy-rej");
    const workDir = join(base, "writable-work");
    const keyDir = join(base, "keys");
    mkdirSync(workDir, { recursive: true });
    const mockAcpPath = join(base, "mock-acp-policy-rej.mjs");

    writeFileSync(
      mockAcpPath,
      `
import { createInterface } from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let reqSeq = 1;
const pending = new Map();
const askPermission = (sessionId, toolCall) =>
  new Promise((resolve) => {
    const id = "perm-" + (reqSeq++);
    pending.set(id, resolve);
    send({
      jsonrpc: "2.0",
      id,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall,
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
        ],
      },
    });
  });

const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id && pending.has(msg.id)) {
    const resolve = pending.get(msg.id);
    pending.delete(msg.id);
    resolve(msg.result);
    return;
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-rej-s1" } });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = String(msg.params?.prompt?.[0]?.text ?? "");
    if (text.includes("TRIGGER_SECRET_EXEC")) {
      await askPermission(sid, {
        toolCallId: "tc-sec-1",
        title: "Run shell write in read_only",
        kind: "execute",
        rawInput: {
          command: "API_KEY=sk-testsecretvalue1234567890 echo hi > blocked.txt",
        },
      });
    } else if (text.includes("TRIGGER_L0")) {
      await askPermission(sid, {
        toolCallId: "tc-l0-1",
        title: "Edit file in L0 mode",
        kind: "edit",
        rawInput: { path: ${JSON.stringify(join(workDir, "blocked-l0.txt"))} },
      });
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf-8",
    );

    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    cleanups.push(() => new Promise<void>((r) => wss.close(() => r())));
    await new Promise<void>((r) => wss.once("listening", () => r()));
    const port = (wss.address() as { port: number }).port;

    let nodeWs: WebSocket | null = null;
    const receivedFrames: Array<Record<string, unknown>> = [];
    const pendingRpcReplies = new Map<string, (res: Record<string, unknown>) => void>();
    let rpcSeq = 1;

    wss.on("connection", (ws) => {
      nodeWs = ws;
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf-8")) as Record<string, unknown>;
        receivedFrames.push(msg);
        if (typeof msg.id === "string" && pendingRpcReplies.has(msg.id)) {
          const resolve = pendingRpcReplies.get(msg.id)!;
          pendingRpcReplies.delete(msg.id);
          resolve(msg);
          return;
        }
        if (msg.method === "node.register") {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
        }
      });
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          priority: "control",
          method: "node.challenge",
          params: { nonce: "nonce-policy-rej" },
        }),
      );
    });

    const callRpc = (method: string, params: unknown): Promise<Record<string, unknown>> =>
      new Promise((resolve) => {
        const id = `rpc-${rpcSeq++}`;
        pendingRpcReplies.set(id, resolve);
        nodeWs!.send(JSON.stringify({ jsonrpc: "2.0", id, priority: "normal", method, params }));
      });

    const agent = new NodeAgent({
      nodeId: "node-policy-rej-test",
      hubWsUrl: `ws://127.0.0.1:${port}`,
      keyDir,
      allowedRoots: [base],
      heartbeatIntervalMs: 60_000,
      providers: [
        {
          id: "mock-rej",
          command: process.execPath,
          args: [mockAcpPath],
        },
      ],
    });
    cleanups.push(() => agent.stop());
    await agent.start();

    const waitForDone = async (runId: string) => {
      const deadline = Date.now() + 12_000;
      while (Date.now() < deadline) {
        const match = receivedFrames.find(
          (f) =>
            f.method === "session.event" &&
            (f.params as { runId?: string; event?: { type?: string } })?.runId === runId &&
            (f.params as { event?: { type?: string } })?.event?.type === "done",
        );
        if (match) return match;
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error(`Timed out waiting for done event of ${runId}`);
    };

    // 1. Trigger read_only shell denial with secret in command -> MUST be redacted!
    const secLaunch = await callRpc("session.run_turn", {
      runId: "run-sec-1",
      sessionId: "sess-sec-1",
      generation: 1,
      provider: "mock-rej",
      model: "mock-model",
      cwd: workDir,
      userPrompt: "TRIGGER_SECRET_EXEC",
      permissionLevel: "L0",
      permissionMode: "read_only",
    });
    expect((secLaunch.result as { accepted: boolean }).accepted).toBe(true);

    const secDoneFrame = await waitForDone("run-sec-1");
    const parsedSec = CanonicalTurnEventSchema.parse(
      (secDoneFrame.params as { event: Record<string, unknown> }).event,
    );
    expect(parsedSec.type).toBe("done");
    if (parsedSec.type === "done") {
      expect(parsedSec.finalText).toBe("");
      expect(parsedSec.policyRejections).toHaveLength(1);
      const rej: PolicyRejectionRecord = parsedSec.policyRejections![0]!;
      expect(rej.reason).toBe("l0_write_or_exec_denied");
      expect(rej.toolName).toBe("execute");
      expect(rej.summary).not.toContain("sk-testsecretvalue1234567890");
      expect(rej.summary).toContain("[REDACTED_SECRET]");
      expect(typeof rej.timestamp).toBe("number");
    }

    // 2. Trigger L0 hard edit denial
    const l0Launch = await callRpc("session.run_turn", {
      runId: "run-l0-1",
      sessionId: "sess-l0-1",
      generation: 1,
      provider: "mock-rej",
      model: "mock-model",
      cwd: workDir,
      userPrompt: "TRIGGER_L0",
      permissionLevel: "L0",
      permissionMode: "read_only",
    });
    expect((l0Launch.result as { accepted: boolean }).accepted).toBe(true);

    const l0DoneFrame = await waitForDone("run-l0-1");
    const parsedL0 = CanonicalTurnEventSchema.parse(
      (l0DoneFrame.params as { event: Record<string, unknown> }).event,
    );
    expect(parsedL0.type).toBe("done");
    if (parsedL0.type === "done") {
      expect(parsedL0.finalText).toBe("");
      expect(parsedL0.policyRejections).toHaveLength(1);
      expect(parsedL0.policyRejections![0]!).toMatchObject({
        reason: "l0_write_or_exec_denied",
        toolName: "edit",
        summary: "Edit file in L0 mode",
      });
    }
  }, 30_000);

  it("P0-B: performs bounded max-2 same-turn auto-recovery for distinct policy rejections, breaks immediately on duplicates, respects maxPolicyRecoveriesPerTurn & AbortSignal, and aggregates usage", async () => {
    const base = makeDir("nous-policy-recovery");
    const workDir = join(base, "writable-work");
    const keyDir = join(base, "keys");
    mkdirSync(workDir, { recursive: true });
    const mockAcpPath = join(base, "mock-acp-recovery.mjs");

    writeFileSync(
      mockAcpPath,
      `
import { createInterface } from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let reqSeq = 1;
const pending = new Map();
const promptCountBySession = new Map();
const modeBySession = new Map();
let sessCounter = 1;

const askPermission = (sessionId, toolCall) =>
  new Promise((resolve) => {
    const id = "perm-" + (reqSeq++);
    pending.set(id, resolve);
    send({
      jsonrpc: "2.0",
      id,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall,
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
        ],
      },
    });
  });

const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id && pending.has(msg.id)) {
    const resolve = pending.get(msg.id);
    pending.delete(msg.id);
    resolve(msg.result);
    return;
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-rec-s" + (sessCounter++) } });
    return;
  }
  if (msg.method === "session/cancel") {
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = String(msg.params?.prompt?.[0]?.text ?? "");
    const count = (promptCountBySession.get(sid) ?? 0) + 1;
    promptCountBySession.set(sid, count);

    if (text.includes("MODE_RECOVER_OK")) modeBySession.set(sid, "recover_ok");
    else if (text.includes("MODE_TWO_DISTINCT_RECOVER")) modeBySession.set(sid, "two_distinct_recover");
    else if (text.includes("MODE_DUPLICATE_REJECT")) modeBySession.set(sid, "duplicate_reject");
    else if (text.includes("MODE_THREE_DISTINCT_CAP")) modeBySession.set(sid, "three_distinct_cap");
    else if (text.includes("MODE_NONEMPTY")) modeBySession.set(sid, "nonempty");
    else if (text.includes("MODE_ABORT_WAIT")) modeBySession.set(sid, "abort_wait");
    else if (text.includes("MODE_ABORT_MID_RECOVERY")) modeBySession.set(sid, "abort_mid_recovery");

    const mode = modeBySession.get(sid);

    if (count === 1) {
      await askPermission(sid, {
        toolCallId: "tc-first-" + sid,
        title: "Write blocked file",
        kind: "execute",
        rawInput: { command: "echo hi > blocked1.txt" },
      });
      if (mode === "nonempty") {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Already explained cleanly" } } },
        });
      }
      if (mode === "abort_wait") {
        await new Promise((r) => setTimeout(r, 250));
      }
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          stopReason: mode === "abort_wait" ? "cancelled" : "end_turn",
          usage: { inputTokens: 100, cachedTokens: 20, outputTokens: 10 },
          _meta: { costUsd: 0.0125 },
        },
      });
      return;
    }

    if (count === 2) {
      if (mode === "recover_ok") {
        const hasRecoveryTag = text.includes("[SYSTEM_POLICY_RECOVERY]") && text.includes("l0_write_or_exec_denied");
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: hasRecoveryTag ? "Recovered safely in read_only mode (prompts=" + count + ")" : "MISSING_TAG",
              },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            stopReason: "end_turn",
            usage: { inputTokens: 150, cachedTokens: 50, outputTokens: 40 },
            _meta: { costUsd: 0.025 },
          },
        });
        return;
      }

      if (mode === "two_distinct_recover" || mode === "three_distinct_cap") {
        await askPermission(sid, {
          toolCallId: "tc-second-" + sid,
          title: "Second distinct blocked write",
          kind: "execute",
          rawInput: { command: "echo hi2 > blocked2.txt" },
        });
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            stopReason: "end_turn",
            usage: { inputTokens: 80, cachedTokens: 10, outputTokens: 5 },
          },
        });
        return;
      }

      if (mode === "duplicate_reject") {
        await askPermission(sid, {
          toolCallId: "tc-dup-" + sid,
          title: "Write blocked file",
          kind: "execute",
          rawInput: { command: "echo hi > blocked1.txt" },
        });
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            stopReason: "end_turn",
            usage: { inputTokens: 60, cachedTokens: 5, outputTokens: 4 },
          },
        });
        return;
      }

      if (mode === "abort_mid_recovery") {
        await new Promise((r) => setTimeout(r, 350));
        await askPermission(sid, {
          toolCallId: "tc-mid-abort-" + sid,
          title: "Second distinct blocked write",
          kind: "execute",
          rawInput: { command: "echo hi2 > blocked2.txt" },
        });
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            stopReason: "cancelled",
            usage: { inputTokens: 50, cachedTokens: 0, outputTokens: 0 },
          },
        });
        return;
      }
    }

    if (count === 3) {
      if (mode === "two_distinct_recover") {
        const hasNewAndPrior =
          text.includes("[SYSTEM_POLICY_RECOVERY]") &&
          text.includes("blocked2.txt") &&
          text.includes("blocked1.txt");
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: hasNewAndPrior
                  ? "Recovered after 2 distinct rejections (prompts=" + count + ")"
                  : "MISSING_CONTEXT:" + text.slice(0, 80),
              },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            stopReason: "end_turn",
            usage: { inputTokens: 120, cachedTokens: 30, outputTokens: 25 },
          },
        });
        return;
      }

      if (mode === "three_distinct_cap") {
        await askPermission(sid, {
          toolCallId: "tc-third-" + sid,
          title: "Third distinct blocked write",
          kind: "execute",
          rawInput: { command: "echo hi3 > blocked3.txt" },
        });
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            stopReason: "end_turn",
            usage: { inputTokens: 70, cachedTokens: 15, outputTokens: 8 },
          },
        });
        return;
      }
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "UNEXPECTED_PROMPT_" + count } } },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf-8",
    );

    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    cleanups.push(() => new Promise<void>((r) => wss.close(() => r())));
    await new Promise<void>((r) => wss.once("listening", () => r()));
    const port = (wss.address() as { port: number }).port;

    let nodeWs: WebSocket | null = null;
    const receivedFrames: Array<Record<string, unknown>> = [];
    const pendingRpcReplies = new Map<string, (res: Record<string, unknown>) => void>();
    let rpcSeq = 1;

    wss.on("connection", (ws) => {
      nodeWs = ws;
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf-8")) as Record<string, unknown>;
        receivedFrames.push(msg);
        if (typeof msg.id === "string" && pendingRpcReplies.has(msg.id)) {
          const resolve = pendingRpcReplies.get(msg.id)!;
          pendingRpcReplies.delete(msg.id);
          resolve(msg);
          return;
        }
        if (msg.method === "node.register") {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
        }
      });
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          priority: "control",
          method: "node.challenge",
          params: { nonce: "nonce-recovery" },
        }),
      );
    });

    const callRpc = (method: string, params: unknown): Promise<Record<string, unknown>> =>
      new Promise((resolve) => {
        const id = `rpc-${rpcSeq++}`;
        pendingRpcReplies.set(id, resolve);
        nodeWs!.send(JSON.stringify({ jsonrpc: "2.0", id, priority: "normal", method, params }));
      });

    const agent = new NodeAgent({
      nodeId: "node-policy-recovery-test",
      hubWsUrl: `ws://127.0.0.1:${port}`,
      keyDir,
      allowedRoots: [base],
      heartbeatIntervalMs: 60_000,
      providers: [{ id: "mock-rec", command: process.execPath, args: [mockAcpPath] }],
    });
    cleanups.push(() => agent.stop());
    await agent.start();

    const waitForTerminal = async (runId: string) => {
      const deadline = Date.now() + 12_000;
      while (Date.now() < deadline) {
        const match = receivedFrames.find(
          (f) =>
            f.method === "session.event" &&
            (f.params as { runId?: string; event?: { type?: string } })?.runId === runId &&
            ((f.params as { event?: { type?: string } })?.event?.type === "done" ||
              (f.params as { event?: { type?: string } })?.event?.type === "error"),
        );
        if (match) return match;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for terminal event of ${runId}`);
    };

    const eventsForRun = (runId: string) =>
      receivedFrames
        .filter(
          (f) =>
            f.method === "session.event" &&
            (f.params as { runId?: string })?.runId === runId,
        )
        .map((f) => (f.params as { event: Record<string, unknown> }).event);

    // Case 1: Single policy rejection triggers 1 recovery
    await callRpc("session.run_turn", {
      runId: "run-rec-ok",
      sessionId: "sess-rec-ok",
      generation: 1,
      provider: "mock-rec",
      model: "mock-model",
      cwd: workDir,
      userPrompt: "MODE_RECOVER_OK",
      permissionLevel: "L0",
      permissionMode: "read_only",
    });
    await waitForTerminal("run-rec-ok");
    const okEvents = eventsForRun("run-rec-ok");
    const okDones = okEvents.filter((e) => e.type === "done");
    const okUsages = okEvents.filter((e) => e.type === "usage");
    expect(okDones).toHaveLength(1);
    expect(okUsages).toHaveLength(1);
    expect(okUsages[0]).toMatchObject({ inputTokens: 250, cachedTokens: 70, outputTokens: 50 });
    expect(okUsages[0]?.costUsd).toBeCloseTo(0.0375, 6);
    expect(okDones[0]?.finalText).toBe("Recovered safely in read_only mode (prompts=2)");
    expect(okDones[0]?.stopReason).toBe("end_turn");
    expect((okDones[0]?.policyRejections as PolicyRejectionRecord[]) ?? []).toHaveLength(1);
    expect((okDones[0]?.policyRejections as PolicyRejectionRecord[])[0]?.reason).toBe(
      "l0_write_or_exec_denied",
    );

    // Case 2: Two DISTINCT policy rejections in one turn recover on attempt 2
    await callRpc("session.run_turn", {
      runId: "run-rec-two-distinct",
      sessionId: "sess-rec-two-distinct",
      generation: 1,
      provider: "mock-rec",
      model: "mock-model",
      cwd: workDir,
      userPrompt: "MODE_TWO_DISTINCT_RECOVER",
      permissionLevel: "L0",
      permissionMode: "read_only",
    });
    await waitForTerminal("run-rec-two-distinct");
    const twoEvents = eventsForRun("run-rec-two-distinct");
    const twoDones = twoEvents.filter((e) => e.type === "done");
    const twoUsages = twoEvents.filter((e) => e.type === "usage");
    expect(twoDones).toHaveLength(1);
    expect(twoUsages).toHaveLength(1);
    expect(twoUsages[0]).toMatchObject({ inputTokens: 300, cachedTokens: 60, outputTokens: 40 });
    expect(twoDones[0]?.finalText).toBe("Recovered after 2 distinct rejections (prompts=3)");
    const twoRejections = (twoDones[0]?.policyRejections as PolicyRejectionRecord[]) ?? [];
    expect(twoRejections).toHaveLength(2);
    expect(twoRejections[0]?.summary).toContain("blocked1.txt");
    expect(twoRejections[1]?.summary).toContain("blocked2.txt");

    // Case 3: Duplicate rejection breaks immediately
    await callRpc("session.run_turn", {
      runId: "run-rec-dup",
      sessionId: "sess-rec-dup",
      generation: 1,
      provider: "mock-rec",
      model: "mock-model",
      cwd: workDir,
      userPrompt: "MODE_DUPLICATE_REJECT",
      permissionLevel: "L0",
      permissionMode: "read_only",
    });
    await waitForTerminal("run-rec-dup");
    const dupEvents = eventsForRun("run-rec-dup");
    expect(dupEvents.filter((e) => e.type === "usage")[0]).toMatchObject({
      inputTokens: 160,
      cachedTokens: 25,
      outputTokens: 14,
    });
    expect(dupEvents.filter((e) => e.type === "done")[0]?.finalText).toBe("");
    expect(((dupEvents.filter((e) => e.type === "done")[0]?.policyRejections as PolicyRejectionRecord[]) ?? [])).toHaveLength(1);

    // Case 4: Three distinct rejections stop at maxPolicyRecoveriesPerTurn (2 recoveries max)
    await callRpc("session.run_turn", {
      runId: "run-rec-three-cap",
      sessionId: "sess-rec-three-cap",
      generation: 1,
      provider: "mock-rec",
      model: "mock-model",
      cwd: workDir,
      userPrompt: "MODE_THREE_DISTINCT_CAP",
      permissionLevel: "L0",
      permissionMode: "read_only",
    });
    await waitForTerminal("run-rec-three-cap");
    const threeEvents = eventsForRun("run-rec-three-cap");
    expect(threeEvents.filter((e) => e.type === "usage")[0]).toMatchObject({
      inputTokens: 250,
      cachedTokens: 45,
      outputTokens: 23,
    });
    const threeRejections = (threeEvents.filter((e) => e.type === "done")[0]?.policyRejections as PolicyRejectionRecord[]) ?? [];
    expect(threeRejections).toHaveLength(3);

    // Case 5: Non-empty initial finalText skips recovery
    await callRpc("session.run_turn", {
      runId: "run-rec-nonempty",
      sessionId: "sess-rec-nonempty",
      generation: 1,
      provider: "mock-rec",
      model: "mock-model",
      cwd: workDir,
      userPrompt: "MODE_NONEMPTY",
      permissionLevel: "L0",
      permissionMode: "read_only",
    });
    await waitForTerminal("run-rec-nonempty");
    expect(eventsForRun("run-rec-nonempty").filter((e) => e.type === "done")[0]?.finalText).toBe(
      "Already explained cleanly",
    );

    // Case 6: AbortSignal mid-recovery aborts cleanly
    await callRpc("session.run_turn", {
      runId: "run-rec-mid-abort",
      sessionId: "sess-rec-mid-abort",
      generation: 1,
      provider: "mock-rec",
      model: "mock-model",
      cwd: workDir,
      userPrompt: "MODE_ABORT_MID_RECOVERY",
      permissionLevel: "L0",
      permissionMode: "read_only",
    });
    await new Promise((r) => setTimeout(r, 120));
    await callRpc("session.cancel", {
      sessionId: "sess-rec-mid-abort",
      runId: "run-rec-mid-abort",
      newGeneration: 2,
      reason: "user_cancel",
    });
    await waitForTerminal("run-rec-mid-abort");
    const midTerminals = eventsForRun("run-rec-mid-abort").filter(
      (e) => e.type === "done" || e.type === "error",
    );
    expect(midTerminals).toHaveLength(1);
  }, 30_000);
});
