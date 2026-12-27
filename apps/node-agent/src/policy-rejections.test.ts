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

    // 1. Trigger readonly_root_write_denied (with secret in command -> MUST be redacted!)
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
      expect(rej.reason).toBe("readonly_root_write_denied");
      expect(rej.toolName).toBe("execute");
      expect(rej.summary).toContain("[REDACTED_SECRET]");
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
});
