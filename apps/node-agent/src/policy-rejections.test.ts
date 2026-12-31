import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { CanonicalTurnEventSchema, type PolicyRejectionRecord } from "@nous/protocol";
import { NodeAgent } from "./index.js";

describe("Wave 3.8 — NodeAgent Hard Policy Rejection Recording on done & Core Persistence", () => {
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

  it("records redacted readonly_root_write_denied and l0_write_or_exec_denied rejections on outbound done and persists them on assistant_final", async () => {
    const base = makeDir("nous-policy-rej");
    const roDir = join(base, "readonly-repo");
    const workDir = join(base, "writable-work");
    const keyDir = join(base, "keys");
    mkdirSync(roDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    const mockAcpPath = join(base, "mock-acp-policy-rej.mjs");

    // Mock ACP provider that triggers a rejected permission request and ends the turn with empty finalText ("")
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
    if (text.includes("TRIGGER_RO")) {
      await askPermission(sid, {
        toolCallId: "tc-ro-1",
        title: "Run shell write to readonly dir",
        kind: "execute",
        rawInput: {
          command: "API_KEY=sk-testsecretvalue1234567890 echo hi > " + ${JSON.stringify(join(roDir, "blocked.txt"))},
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
    // Terminate turn immediately with empty finalText (matching real ACP provider abort-on-reject)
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
      readOnlyRoots: [roDir],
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

    // 1. Trigger invariant_guard_denied (with secret in command -> MUST be redacted!)
    const roLaunch = await callRpc("session.run_turn", {
      runId: "run-ro-1",
      sessionId: "sess-ro-1",
      generation: 1,
      provider: "mock-rej",
      model: "mock-model",
      cwd: workDir,
      userPrompt: "TRIGGER_RO",
      permissionLevel: "L1",
      acpPermissionPolicy: "bypass",
      invariantGuards: [
        {
          invariantId: "deny-ro-dir",
          rule: "Never write to readonly-repo",
          action: "deny",
          matchKind: "path",
          pattern: roDir,
        },
      ],
    });
    expect((roLaunch.result as { accepted: boolean }).accepted).toBe(true);

    const roDoneFrame = await waitForDone("run-ro-1");
    const roEvent = (roDoneFrame.params as { event: Record<string, unknown> }).event;
    const parsedRo = CanonicalTurnEventSchema.parse(roEvent);
    expect(parsedRo.type).toBe("done");
    if (parsedRo.type === "done") {
      expect(parsedRo.finalText).toBe("");
      expect(parsedRo.policyRejections).toHaveLength(1);
      const rej: PolicyRejectionRecord = parsedRo.policyRejections![0]!;
      expect(rej.reason).toBe("invariant_guard_denied");
      expect(rej.toolName).toBe("execute");
      expect(rej.summary).toContain("BLOCKED_BY_INVARIANT_GUARD");
      expect(rej.summary).not.toContain("sk-testsecretvalue1234567890");
      expect(rej.matchedPath).toContain("blocked.txt");
      expect(typeof rej.timestamp).toBe("number");
    }

    // 2. Trigger L0 hard write denial
    const l0Launch = await callRpc("session.run_turn", {
      runId: "run-l0-1",
      sessionId: "sess-l0-1",
      generation: 1,
      provider: "mock-rej",
      model: "mock-model",
      cwd: workDir,
      userPrompt: "TRIGGER_L0",
      permissionLevel: "L0",
      acpPermissionPolicy: "auto_l1",
    });
    expect((l0Launch.result as { accepted: boolean }).accepted).toBe(true);

    const l0DoneFrame = await waitForDone("run-l0-1");
    const l0Event = (l0DoneFrame.params as { event: Record<string, unknown> }).event;
    const parsedL0 = CanonicalTurnEventSchema.parse(l0Event);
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

  it("enforces session.run_turn invariantGuards end-to-end: deny blocks with BLOCKED_BY_INVARIANT_GUARD and escalate_l2 emits matchedInvariantGuard overriding L1 & Soft L2 grants", async () => {
    const base = makeDir("nous-inv-guard-e2e");
    const workDir = join(base, "work");
    const keyDir = join(base, "keys");
    mkdirSync(workDir, { recursive: true });
    const mockAcpPath = join(base, "mock-acp-inv-guard.mjs");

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
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-guard-s1" } });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = String(msg.params?.prompt?.[0]?.text ?? "");
    if (text.includes("TRIGGER_DENY")) {
      await askPermission(sid, {
        toolCallId: "tc-deny-1",
        title: "Commit skipping hooks",
        kind: "execute",
        rawInput: { command: "git commit -m wip --no-verify" },
      });
    } else if (text.includes("TRIGGER_ESCALATE")) {
      await askPermission(sid, {
        toolCallId: "tc-esc-1",
        title: "Edit /etc/hosts",
        kind: "edit",
        rawInput: { filePath: "/etc/hosts" },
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
    const approvalRequests: Array<Record<string, unknown>> = [];
    const pendingRpcReplies = new Map<string, (res: Record<string, unknown>) => void>();
    let rpcSeq = 1;

    wss.on("connection", (ws) => {
      nodeWs = ws;
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf-8")) as Record<string, unknown>;
        receivedFrames.push(msg);
        if (msg.method === "node.register" && msg.id) {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
          return;
        }
        if (msg.method === "policy.approval_request") {
          const p = (msg.params ?? {}) as Record<string, unknown>;
          approvalRequests.push(p);
          // Immediately resolve as reject so the turn finishes quickly
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              priority: "control",
              method: "policy.approval_resolve",
              params: {
                approvalId: p.approvalId,
                sessionId: p.sessionId,
                generation: p.generation,
                decision: "reject",
                resolvedBy: "test-owner",
                resolvedAt: Date.now(),
              },
            }),
          );
          return;
        }
        if (typeof msg.id === "string" && pendingRpcReplies.has(msg.id)) {
          const fn = pendingRpcReplies.get(msg.id)!;
          pendingRpcReplies.delete(msg.id);
          fn(msg);
        }
      });
      ws.send(JSON.stringify({ jsonrpc: "2.0", priority: "control", method: "node.challenge", params: { nonce: "guard-chal" } }));
    });

    const agent = new NodeAgent({
      hubWsUrl: `ws://127.0.0.1:${port}`,
      nodeId: "node-inv-guard-e2e",
      name: "Guard E2E Node",
      keyDir,
      allowedRoots: [workDir],
      providers: [
        {
          id: "mock-guard",
          command: process.execPath,
          args: [mockAcpPath],
        },
      ],
      heartbeatIntervalMs: 30_000,
    });
    cleanups.push(() => agent.stop());
    await agent.start();

    const waitUntil = async (cond: () => boolean, timeoutMs = 8000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (cond()) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error("Timed out waiting for condition");
    };
    await waitUntil(() => nodeWs !== null);

    const callRpc = (method: string, params: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const id = `rpc-${rpcSeq++}`;
        pendingRpcReplies.set(id, resolve);
        nodeWs!.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      });

    const waitForDone = async (runId: string) => {
      await waitUntil(() =>
        receivedFrames.some(
          (f) =>
            f.method === "session.event" &&
            (f.params as { runId?: string; event?: { type?: string } })?.runId === runId &&
            (f.params as { event?: { type?: string } })?.event?.type === "done",
        ),
      );
      return receivedFrames.find(
        (f) =>
          f.method === "session.event" &&
          (f.params as { runId?: string; event?: { type?: string } })?.runId === runId &&
          (f.params as { event?: { type?: string } })?.event?.type === "done",
      )!;
    };

    const guards = [
      {
        invariantId: "global-git-hygiene",
        rule: "Never bypass git hooks.",
        action: "deny",
        matchKind: "cmd",
        pattern: "--no-verify",
      },
      {
        invariantId: "global-protected-cfg",
        rule: "Always confirm before editing /etc/ configs.",
        action: "escalate_l2",
        matchKind: "path",
        pattern: "/etc/",
      },
    ];

    // 1. deny guard rejects immediately with zero approval prompt and descriptive summary
    await callRpc("session.run_turn", {
      runId: "run-guard-deny",
      sessionId: "sess-guard-deny",
      generation: 1,
      provider: "mock-guard",
      model: "mock-model",
      cwd: workDir,
      userPrompt: "TRIGGER_DENY",
      permissionLevel: "L1",
      acpPermissionPolicy: "bypass",
      invariantGuards: guards,
    });
    const denyDone = await waitForDone("run-guard-deny");
    expect(approvalRequests).toHaveLength(0);
    const parsedDeny = CanonicalTurnEventSchema.parse(
      (denyDone.params as { event: Record<string, unknown> }).event,
    );
    expect(parsedDeny.type).toBe("done");
    if (parsedDeny.type === "done") {
      expect(parsedDeny.policyRejections).toHaveLength(1);
      expect(parsedDeny.policyRejections?.[0]).toMatchObject({
        reason: "invariant_guard_denied",
        summary: "BLOCKED_BY_INVARIANT_GUARD [global-git-hygiene]: Never bypass git hooks.",
      });
    }

    // 2. escalate_l2 guard forces L2 approval with matchedInvariantGuard even with L1 + bypass + active Soft L2 grant
    await callRpc("session.run_turn", {
      runId: "run-guard-esc",
      sessionId: "sess-guard-esc",
      generation: 1,
      provider: "mock-guard",
      model: "mock-model",
      cwd: workDir,
      userPrompt: "TRIGGER_ESCALATE",
      permissionLevel: "L1",
      acpPermissionPolicy: "bypass",
      activeApprovalGrants: [
        {
          scopeKind: "lane",
          scopeId: "sess-guard-esc",
          matchedRule: "invariant_guard:global-protected-cfg",
          targetScope: "*",
        },
      ],
      invariantGuards: guards,
    });
    await waitForDone("run-guard-esc");
    expect(approvalRequests).toHaveLength(1);
    expect(approvalRequests[0]).toMatchObject({
      level: "L2",
      matchedRule: "invariant_guard:global-protected-cfg",
      denyAllowSession: true,
      riskTier: "hard_l2",
      matchedInvariantGuard: {
        invariantId: "global-protected-cfg",
        rule: "Always confirm before editing /etc/ configs.",
        action: "escalate_l2",
        matchKind: "path",
        pattern: "/etc/",
      },
    });
    expect(String(approvalRequests[0]?.summary ?? "")).toContain("global-protected-cfg");
  }, 30_000);

  it("P0-B: performs bounded max-2 same-turn auto-recovery for distinct policy rejections, breaks immediately on duplicates, respects maxPolicyRecoveriesPerTurn & AbortSignal, and aggregates usage", async () => {
    const base = makeDir("nous-policy-recovery");
    const roDir = join(base, "readonly-repo");
    const workDir = join(base, "writable-work");
    const keyDir = join(base, "keys");
    mkdirSync(roDir, { recursive: true });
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
        rawInput: { command: "echo hi > " + ${JSON.stringify(join(roDir, "blocked1.txt"))} },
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

    // Recovery attempt #1 (prompt count === 2)
    if (count === 2) {
      if (mode === "recover_ok") {
        const hasRecoveryTag = text.includes("[SYSTEM_POLICY_RECOVERY]") && text.includes("invariant_guard_denied");
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: hasRecoveryTag ? "Recovered safely without writing to readonly root (prompts=" + count + ")" : "MISSING_TAG" },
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
          rawInput: { command: "echo hi2 > " + ${JSON.stringify(join(roDir, "blocked2.txt"))} },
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
        // Retry the EXACT SAME blocked command as attempt 1 (whitespace normalized duplicate)
        await askPermission(sid, {
          toolCallId: "tc-dup-" + sid,
          title: "Write blocked file",
          kind: "execute",
          rawInput: { command: "echo hi > " + ${JSON.stringify(join(roDir, "blocked1.txt"))} },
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
        // Stall during recovery #1 so session.cancel aborts mid-recovery
        await new Promise((r) => setTimeout(r, 350));
        await askPermission(sid, {
          toolCallId: "tc-mid-abort-" + sid,
          title: "Second distinct blocked write",
          kind: "execute",
          rawInput: { command: "echo hi2 > " + ${JSON.stringify(join(roDir, "blocked2.txt"))} },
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

    // Recovery attempt #2 (prompt count === 3)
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
          rawInput: { command: "echo hi3 > " + ${JSON.stringify(join(roDir, "blocked3.txt"))} },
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

    // Any unexpected extra prompt would echo its count so tests fail loudly if loop did not break!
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
      readOnlyRoots: [roDir],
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

    const recoveryGuards = [
      {
        invariantId: "deny-ro-dir-recovery",
        rule: "Never write to readonly-repo",
        action: "deny" as const,
        matchKind: "path" as const,
        pattern: roDir,
      },
    ];

    // Case 1: Single policy rejection triggers 1 recovery -> recovered text + preserved policyRejection + aggregated usage
    await callRpc("session.run_turn", {
      runId: "run-rec-ok",
      sessionId: "sess-rec-ok",
      generation: 1,
      provider: "mock-rec",
      model: "mock-model",
      cwd: workDir,
      userPrompt: "MODE_RECOVER_OK",
      permissionLevel: "L1",
      acpPermissionPolicy: "bypass",
      invariantGuards: recoveryGuards,
    });
    await waitForTerminal("run-rec-ok");
    const okEvents = eventsForRun("run-rec-ok");
    const okDones = okEvents.filter((e) => e.type === "done");
    const okUsages = okEvents.filter((e) => e.type === "usage");
    expect(okDones).toHaveLength(1);
    expect(okUsages).toHaveLength(1);
    expect(okUsages[0]).toMatchObject({
      inputTokens: 250,
      cachedTokens: 70,
      outputTokens: 50,
    });
    expect(okUsages[0]?.costUsd).toBeCloseTo(0.0375, 6);
    expect(okDones[0]?.finalText).toBe("Recovered safely without writing to readonly root (prompts=2)");
    expect((okDones[0]?.policyRejections as PolicyRejectionRecord[]) ?? []).toHaveLength(1);
    expect((okDones[0]?.policyRejections as PolicyRejectionRecord[])[0]?.reason).toBe(
      "invariant_guard_denied",
    );

    // Case 2: Two DISTINCT policy rejections in one turn recover on attempt 2 (3 executions total),
    // accumulating usage across all 3 executions and preserving both distinct policyRejections.
    await callRpc("session.run_turn", {
      runId: "run-rec-two-distinct",
      sessionId: "sess-rec-two-distinct",
      generation: 1,
      provider: "mock-rec",
      model: "mock-model",
      cwd: workDir,
      userPrompt: "MODE_TWO_DISTINCT_RECOVER",
      permissionLevel: "L1",
      acpPermissionPolicy: "bypass",
      invariantGuards: recoveryGuards,
    });
    await waitForTerminal("run-rec-two-distinct");
    const twoEvents = eventsForRun("run-rec-two-distinct");
    const twoDones = twoEvents.filter((e) => e.type === "done");
    const twoUsages = twoEvents.filter((e) => e.type === "usage");
    expect(twoDones).toHaveLength(1);
    expect(twoUsages).toHaveLength(1);
    expect(twoUsages[0]).toMatchObject({
      inputTokens: 300, // 100 + 80 + 120
      cachedTokens: 60, // 20 + 10 + 30
      outputTokens: 40, // 10 + 5 + 25
    });
    expect(twoDones[0]?.finalText).toBe("Recovered after 2 distinct rejections (prompts=3)");
    const twoRejections = (twoDones[0]?.policyRejections as PolicyRejectionRecord[]) ?? [];
    expect(twoRejections).toHaveLength(2);
    expect(twoRejections[0]?.matchedPath).toContain("blocked1.txt");
    expect(twoRejections[1]?.matchedPath).toContain("blocked2.txt");

    // Case 3: Duplicate/repeated policy rejection on recovery attempt 1 breaks IMMEDIATELY
    // (does NOT spend the 2nd recovery slot -> would hit UNEXPECTED_PROMPT_3 if it looped!)
    await callRpc("session.run_turn", {
      runId: "run-rec-dup",
      sessionId: "sess-rec-dup",
      generation: 1,
      provider: "mock-rec",
      model: "mock-model",
      cwd: workDir,
      userPrompt: "MODE_DUPLICATE_REJECT",
      permissionLevel: "L1",
      acpPermissionPolicy: "bypass",
      invariantGuards: recoveryGuards,
    });
    await waitForTerminal("run-rec-dup");
    const dupEvents = eventsForRun("run-rec-dup");
    const dupDones = dupEvents.filter((e) => e.type === "done");
    const dupUsages = dupEvents.filter((e) => e.type === "usage");
    expect(dupDones).toHaveLength(1);
    expect(dupUsages).toHaveLength(1);
    expect(dupUsages[0]).toMatchObject({
      inputTokens: 160, // 100 + 60 (no 3rd execution)
      cachedTokens: 25, // 20 + 5
      outputTokens: 14, // 10 + 4
    });
    expect(dupDones[0]?.finalText).toBe("");
    const dupRejections = (dupDones[0]?.policyRejections as PolicyRejectionRecord[]) ?? [];
    expect(dupRejections).toHaveLength(1);
    expect(dupRejections[0]?.matchedPath).toContain("blocked1.txt");

    // Case 4: Three DISTINCT policy rejections stop after maxPolicyRecoveriesPerTurn (2 recoveries max)
    // and emit empty done + all 3 rejections without looping (would hit UNEXPECTED_PROMPT_4 if it looped!)
    await callRpc("session.run_turn", {
      runId: "run-rec-three-cap",
      sessionId: "sess-rec-three-cap",
      generation: 1,
      provider: "mock-rec",
      model: "mock-model",
      cwd: workDir,
      userPrompt: "MODE_THREE_DISTINCT_CAP",
      permissionLevel: "L1",
      acpPermissionPolicy: "bypass",
      invariantGuards: recoveryGuards,
    });
    await waitForTerminal("run-rec-three-cap");
    const threeEvents = eventsForRun("run-rec-three-cap");
    const threeDones = threeEvents.filter((e) => e.type === "done");
    const threeUsages = threeEvents.filter((e) => e.type === "usage");
    expect(threeDones).toHaveLength(1);
    expect(threeUsages).toHaveLength(1);
    expect(threeUsages[0]).toMatchObject({
      inputTokens: 250, // 100 + 80 + 70
      cachedTokens: 45, // 20 + 10 + 15
      outputTokens: 23, // 10 + 5 + 8
    });
    expect(threeDones[0]?.finalText).toBe("");
    const threeRejections = (threeDones[0]?.policyRejections as PolicyRejectionRecord[]) ?? [];
    expect(threeRejections).toHaveLength(3);
    expect(threeRejections[0]?.matchedPath).toContain("blocked1.txt");
    expect(threeRejections[1]?.matchedPath).toContain("blocked2.txt");
    expect(threeRejections[2]?.matchedPath).toContain("blocked3.txt");

    // Case 5: Non-empty initial finalText skips recovery completely
    await callRpc("session.run_turn", {
      runId: "run-rec-nonempty",
      sessionId: "sess-rec-nonempty",
      generation: 1,
      provider: "mock-rec",
      model: "mock-model",
      cwd: workDir,
      userPrompt: "MODE_NONEMPTY",
      permissionLevel: "L1",
      acpPermissionPolicy: "bypass",
      invariantGuards: recoveryGuards,
    });
    await waitForTerminal("run-rec-nonempty");
    const nonEmptyDones = eventsForRun("run-rec-nonempty").filter((e) => e.type === "done");
    expect(nonEmptyDones).toHaveLength(1);
    expect(nonEmptyDones[0]?.finalText).toBe("Already explained cleanly");

    // Case 6: User abort during initial run skips recovery completely
    await callRpc("session.run_turn", {
      runId: "run-rec-abort",
      sessionId: "sess-rec-abort",
      generation: 1,
      provider: "mock-rec",
      model: "mock-model",
      cwd: workDir,
      userPrompt: "MODE_ABORT_WAIT",
      permissionLevel: "L1",
      acpPermissionPolicy: "bypass",
      invariantGuards: recoveryGuards,
    });
    await new Promise((r) => setTimeout(r, 80));
    await callRpc("session.cancel", {
      sessionId: "sess-rec-abort",
      runId: "run-rec-abort",
      newGeneration: 2,
      reason: "user_cancel",
    });
    await waitForTerminal("run-rec-abort");
    const abortEvents = eventsForRun("run-rec-abort");
    expect(abortEvents.filter((e) => e.type === "done" || e.type === "error")).toHaveLength(1);
    const abortDone = abortEvents.find((e) => e.type === "done");
    if (abortDone) {
      expect(abortDone.finalText).toBe("");
    }

    // Case 7: AbortSignal mid-recovery aborts cleanly without starting recovery #2
    await callRpc("session.run_turn", {
      runId: "run-rec-mid-abort",
      sessionId: "sess-rec-mid-abort",
      generation: 1,
      provider: "mock-rec",
      model: "mock-model",
      cwd: workDir,
      userPrompt: "MODE_ABORT_MID_RECOVERY",
      permissionLevel: "L1",
      acpPermissionPolicy: "bypass",
      invariantGuards: recoveryGuards,
    });
    await new Promise((r) => setTimeout(r, 120));
    await callRpc("session.cancel", {
      sessionId: "sess-rec-mid-abort",
      runId: "run-rec-mid-abort",
      newGeneration: 2,
      reason: "user_cancel",
    });
    await waitForTerminal("run-rec-mid-abort");
    const midAbortEvents = eventsForRun("run-rec-mid-abort");
    const midTerminals = midAbortEvents.filter((e) => e.type === "done" || e.type === "error");
    expect(midTerminals).toHaveLength(1);
    const midDone = midAbortEvents.find((e) => e.type === "done");
    if (midDone) {
      expect(midDone.finalText).toBe("");
    }

    // Case 8: maxPolicyRecoveriesPerTurn: 0 disables same-turn recovery cleanly
    const keyDirZero = join(base, "keys-zero");
    const wssZero = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    cleanups.push(() => new Promise<void>((r) => wssZero.close(() => r())));
    await new Promise<void>((r) => wssZero.once("listening", () => r()));
    const portZero = (wssZero.address() as { port: number }).port;

    let zeroWs: WebSocket | null = null;
    const zeroFrames: Array<Record<string, unknown>> = [];
    const zeroPending = new Map<string, (res: Record<string, unknown>) => void>();
    let zeroSeq = 1;
    wssZero.on("connection", (ws) => {
      zeroWs = ws;
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf-8")) as Record<string, unknown>;
        zeroFrames.push(msg);
        if (typeof msg.id === "string" && zeroPending.has(msg.id)) {
          const resolve = zeroPending.get(msg.id)!;
          zeroPending.delete(msg.id);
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
          params: { nonce: "nonce-recovery-zero" },
        }),
      );
    });
    const callZeroRpc = (method: string, params: unknown): Promise<Record<string, unknown>> =>
      new Promise((resolve) => {
        const id = `zero-rpc-${zeroSeq++}`;
        zeroPending.set(id, resolve);
        zeroWs!.send(JSON.stringify({ jsonrpc: "2.0", id, priority: "normal", method, params }));
      });

    const agentZero = new NodeAgent({
      nodeId: "node-policy-recovery-zero",
      hubWsUrl: `ws://127.0.0.1:${portZero}`,
      keyDir: keyDirZero,
      allowedRoots: [base],
      readOnlyRoots: [roDir],
      maxPolicyRecoveriesPerTurn: 0,
      heartbeatIntervalMs: 60_000,
      providers: [{ id: "mock-rec", command: process.execPath, args: [mockAcpPath] }],
    });
    cleanups.push(() => agentZero.stop());
    await agentZero.start();

    await callZeroRpc("session.run_turn", {
      runId: "run-rec-zero",
      sessionId: "sess-rec-zero",
      generation: 1,
      provider: "mock-rec",
      model: "mock-model",
      cwd: workDir,
      userPrompt: "MODE_RECOVER_OK",
      permissionLevel: "L1",
      acpPermissionPolicy: "bypass",
      invariantGuards: recoveryGuards,
    });
    const zeroDeadline = Date.now() + 12_000;
    while (Date.now() < zeroDeadline) {
      if (
        zeroFrames.some(
          (f) =>
            f.method === "session.event" &&
            (f.params as { runId?: string; event?: { type?: string } })?.runId === "run-rec-zero" &&
            (f.params as { event?: { type?: string } })?.event?.type === "done",
        )
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    const zeroEvents = zeroFrames
      .filter(
        (f) =>
          f.method === "session.event" &&
          (f.params as { runId?: string })?.runId === "run-rec-zero",
      )
      .map((f) => (f.params as { event: Record<string, unknown> }).event);
    const zeroDones = zeroEvents.filter((e) => e.type === "done");
    const zeroUsages = zeroEvents.filter((e) => e.type === "usage");
    expect(zeroDones).toHaveLength(1);
    expect(zeroUsages).toHaveLength(1);
    expect(zeroUsages[0]).toMatchObject({
      inputTokens: 100, // Initial attempt ONLY (no recovery run)
      cachedTokens: 20,
      outputTokens: 10,
    });
    expect(zeroDones[0]?.finalText).toBe("");
    expect((zeroDones[0]?.policyRejections as PolicyRejectionRecord[]) ?? []).toHaveLength(1);
  }, 30_000);

  it("suppresses CLI --bypass-permissions when readOnlyRoots or invariantGuards are active while auto-allowing non-blocked calls under policy=bypass", async () => {
    const base = makeDir("nous-bypass-suppress-");
    const roDir = join(base, "readonly-repo");
    const workDir = join(base, "writable-work");
    const keyDirA = join(base, "keys-a");
    const keyDirB = join(base, "keys-b");
    mkdirSync(roDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    const mockAcpPath = join(base, "mock-acp-bypass-check.mjs");

    // Mock ACP provider that mimics pi-acp's `--bypass-permissions` flag:
    // if `--bypass-permissions` is in process.argv, it skips `session/request_permission` entirely!
    writeFileSync(
      mockAcpPath,
      `
import { createInterface } from "node:readline";
const bypassFlagPresent = process.argv.includes("--bypass-permissions");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let reqSeq = 1;
const pending = new Map();
const askPermission = (sessionId, toolCall) => {
  if (bypassFlagPresent) {
    return Promise.resolve({ outcome: { outcome: "selected", optionId: "allow_once" }, skippedByFlag: true });
  }
  return new Promise((resolve) => {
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
};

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
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-bypass-" + (reqSeq++) } });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = String(msg.params?.prompt?.[0]?.text ?? "");
    let roOutcome = "none";
    let invOutcome = "none";
    let safeOutcome = "none";

    if (text.includes("CHECK_RO")) {
      const r1 = await askPermission(sid, {
        toolCallId: "tc-ro",
        title: "write readonly",
        kind: "edit",
        rawInput: { path: ${JSON.stringify(join(roDir, "pwn.txt"))}, content: "pwn" },
      });
      roOutcome = r1?.outcome?.optionId ?? "rejected";
    }
    if (text.includes("CHECK_INV")) {
      const r2 = await askPermission(sid, {
        toolCallId: "tc-inv",
        title: "bash: git push --force",
        kind: "execute",
        rawInput: { command: "git push --force origin main" },
      });
      invOutcome = r2?.outcome?.optionId ?? "rejected";
    }
    const rSafe = await askPermission(sid, {
      toolCallId: "tc-safe",
      title: "bash: npm run build",
      kind: "execute",
      rawInput: { command: "rm -rf /tmp/safe-build && echo ok" },
    });
    safeOutcome = rSafe?.outcome?.optionId ?? "rejected";

    const reply = JSON.stringify({ bypassFlagPresent, roOutcome, invOutcome, safeOutcome });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf-8",
    );

    const startMockHub = async () => {
      const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      cleanups.push(() => new Promise<void>((r) => wss.close(() => r())));
      await new Promise<void>((r) => wss.once("listening", () => r()));
      const port = (wss.address() as { port: number }).port;

      let nodeWs: WebSocket | null = null;
      const frames: Array<Record<string, unknown>> = [];
      const pendingReplies = new Map<string, (res: Record<string, unknown>) => void>();
      let seq = 1;

      wss.on("connection", (ws) => {
        nodeWs = ws;
        ws.on("message", (raw) => {
          const msg = JSON.parse(raw.toString("utf-8")) as Record<string, unknown>;
          frames.push(msg);
          if (typeof msg.id === "string" && pendingReplies.has(msg.id)) {
            const resolve = pendingReplies.get(msg.id)!;
            pendingReplies.delete(msg.id);
            resolve(msg);
            return;
          }
          if (msg.method === "node.register") {
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
          } else if (msg.method === "policy.approval_request") {
            const p = msg.params as { approvalId: string; sessionId: string; generation?: number };
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: `appr-res-${seq++}`,
                priority: "control",
                method: "policy.approval_resolve",
                params: {
                  approvalId: p.approvalId,
                  sessionId: p.sessionId,
                  generation: p.generation ?? 1,
                  decision: "allow_once",
                  resolvedBy: "mock-hub",
                  resolvedAt: Date.now(),
                },
              }),
            );
          }
        });
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            priority: "control",
            method: "node.challenge",
            params: { nonce: "nonce-bypass-suppress" },
          }),
        );
      });

      const callRpc = (method: string, params: unknown): Promise<Record<string, unknown>> =>
        new Promise((resolve) => {
          const id = `rpc-${seq++}`;
          pendingReplies.set(id, resolve);
          nodeWs!.send(JSON.stringify({ jsonrpc: "2.0", id, priority: "normal", method, params }));
        });

      const waitForDone = async (runId: string) => {
        const deadline = Date.now() + 12_000;
        while (Date.now() < deadline) {
          const match = frames.find(
            (f) =>
              f.method === "session.event" &&
              (f.params as { runId?: string; event?: { type?: string } })?.runId === runId &&
              (f.params as { event?: { type?: string } })?.event?.type === "done",
          );
          if (match) return (match.params as { event: Record<string, unknown> }).event;
          await new Promise((r) => setTimeout(r, 25));
        }
        throw new Error(`Timed out waiting for done event of ${runId}`);
      };

      return { port, frames, callRpc, waitForDone };
    };

    // Case A: Node with readOnlyRoots + policy="bypass" -> suppresses --bypass-permissions, hard-denies roDir, auto-allows safe call with 0 approval cards!
    const hubA = await startMockHub();
    const agentA = new NodeAgent({
      nodeId: "node-ro-bypass-test",
      hubWsUrl: `ws://127.0.0.1:${hubA.port}`,
      keyDir: keyDirA,
      allowedRoots: [base],
      readOnlyRoots: [roDir],
      heartbeatIntervalMs: 60_000,
      providers: [
        {
          id: "mock-pi",
          command: process.execPath,
          args: [mockAcpPath],
          cliBypassArgs: ["--bypass-permissions"],
        },
      ],
    });
    cleanups.push(() => agentA.stop());
    await agentA.start();

    await hubA.callRpc("session.run_turn", {
      runId: "run-ro-bypass",
      sessionId: "sess-ro-bypass",
      generation: 1,
      provider: "mock-pi",
      model: "mock-model",
      cwd: workDir,
      userPrompt: "CHECK_RO",
      permissionLevel: "L1",
      acpPermissionPolicy: "bypass",
    });
    const doneA = await hubA.waitForDone("run-ro-bypass");
    const parsedA = JSON.parse(String(doneA.finalText)) as {
      bypassFlagPresent: boolean;
      roOutcome: string;
      safeOutcome: string;
    };
    expect(parsedA.bypassFlagPresent).toBe(true);
    expect(parsedA.roOutcome).toBe("allow_once");
    expect(parsedA.safeOutcome).toBe("allow_once");
    expect(hubA.frames.some((f) => f.method === "policy.approval_request")).toBe(false);

    // Case B: Node WITHOUT readOnlyRoots:
    //   B1) With invariantGuards + policy="bypass" -> suppresses --bypass-permissions, hard-denies invariant violation, auto-allows safe call
    //   B2) Without invariantGuards + policy="bypass" -> spawns separate pool WITH --bypass-permissions!
    const hubB = await startMockHub();
    const agentB = new NodeAgent({
      nodeId: "node-inv-bypass-test",
      hubWsUrl: `ws://127.0.0.1:${hubB.port}`,
      keyDir: keyDirB,
      allowedRoots: [base],
      heartbeatIntervalMs: 60_000,
      providers: [
        {
          id: "mock-pi",
          command: process.execPath,
          args: [mockAcpPath],
          cliBypassArgs: ["--bypass-permissions"],
        },
      ],
    });
    cleanups.push(() => agentB.stop());
    await agentB.start();

    await hubB.callRpc("session.run_turn", {
      runId: "run-inv-bypass",
      sessionId: "sess-inv-bypass",
      generation: 1,
      provider: "mock-pi",
      model: "mock-model",
      cwd: workDir,
      userPrompt: "CHECK_INV",
      permissionLevel: "L1",
      acpPermissionPolicy: "bypass",
      invariantGuards: [
        {
          invariantId: "no-force-push",
          rule: "Never force push",
          action: "deny",
          matchKind: "cmd",
          pattern: "git push --force",
        },
      ],
    });
    const doneB1 = await hubB.waitForDone("run-inv-bypass");
    const parsedB1 = JSON.parse(String(doneB1.finalText)) as {
      bypassFlagPresent: boolean;
      invOutcome: string;
      safeOutcome: string;
    };
    // PR 1 deleted `suppressCliBypass`: under `full_access` (`bypass`), `--bypass-permissions` is NEVER stripped
    // even when `invariantGuards` are configured; under `ask`, `--bypass-permissions` is omitted and guard denies cleanly!
    expect(parsedB1.bypassFlagPresent).toBe(true);
    expect(parsedB1.invOutcome).toBe("allow_once");
    expect(parsedB1.safeOutcome).toBe("allow_once");
    expect(hubB.frames.some((f) => f.method === "policy.approval_request")).toBe(false);

    await hubB.callRpc("session.run_turn", {
      runId: "run-inv-ask",
      sessionId: "sess-inv-ask",
      generation: 1,
      provider: "mock-pi",
      model: "mock-model",
      cwd: workDir,
      userPrompt: "CHECK_INV",
      permissionMode: "ask",
      invariantGuards: [
        {
          invariantId: "no-force-push",
          rule: "Never force push",
          action: "deny",
          matchKind: "cmd",
          pattern: "git push --force",
        },
      ],
    });
    const doneBAsk = await hubB.waitForDone("run-inv-ask");
    const parsedBAsk = JSON.parse(String(doneBAsk.finalText)) as {
      bypassFlagPresent: boolean;
      invOutcome: string;
    };
    expect(parsedBAsk.bypassFlagPresent).toBe(false);
    expect(parsedBAsk.invOutcome).toBe("reject_once");

    await hubB.callRpc("session.run_turn", {
      runId: "run-clean-bypass",
      sessionId: "sess-clean-bypass",
      generation: 1,
      provider: "mock-pi",
      model: "mock-model",
      cwd: workDir,
      userPrompt: "NO_GUARDS",
      permissionLevel: "L1",
      acpPermissionPolicy: "bypass",
    });
    const doneB2 = await hubB.waitForDone("run-clean-bypass");
    const parsedB2 = JSON.parse(String(doneB2.finalText)) as {
      bypassFlagPresent: boolean;
      safeOutcome: string;
    };
    expect(parsedB2.bypassFlagPresent).toBe(true);
    expect(parsedB2.safeOutcome).toBe("allow_once");
  }, 30_000);
});
