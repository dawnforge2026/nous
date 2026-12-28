import { createServer } from "node:http";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CanonicalTurnEvent } from "@nous/protocol";
import { AcpProviderAdapter, AcpTurnError, sanitizeAgentEnv } from "./index.js";

function createCustomMockAcpScript(dir: string): string {
  const scriptPath = join(dir, "mock-resilience-acp.mjs");
  const script = `import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let sessCounter = 0;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

const pendingApprovals = new Map();
let reqSeq = 1000;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  // Response to our server->client request (e.g. session/request_permission)
  if (msg.id !== undefined && !msg.method) {
    const resolver = pendingApprovals.get(msg.id);
    if (resolver) {
      pendingApprovals.delete(msg.id);
      resolver(msg.result);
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
          sessionCapabilities: { resume: {} },
          mcpCapabilities: { http: true },
        },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    if (process.env.MOCK_HANG_SESSION_NEW === "1") {
      return; // intentionally hang
    }
    sessCounter += 1;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "sess_" + process.pid + "_" + sessCounter },
    });
    return;
  }

  if (msg.method === "session/resume") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: msg.params.sessionId },
    });
    return;
  }

  if (msg.method === "session/cancel") {
    return;
  }

  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = (msg.params.prompt || []).map((b) => b.text || "").join(" ");

    if (text.includes("TRIGGER_429")) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32000, message: "HTTP 429 Too Many Requests: rate_limit exceeded" },
      });
      return;
    }

    if (text.includes("TRIGGER_SILENT_STALL")) {
      // Never respond and emit no updates -> triggers turnInactivityTimeoutMs watchdog
      return;
    }

    if (text.includes("TRIGGER_SLOW_APPROVAL")) {
      const approvalReqId = ++reqSeq;
      pendingApprovals.set(approvalReqId, () => {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "approved-and-finished" },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { stopReason: "end_turn" },
        });
      });
      send({
        jsonrpc: "2.0",
        id: approvalReqId,
        method: "session/request_permission",
        params: {
          sessionId: sid,
          toolCall: { toolCallId: "tc_1", title: "Run deploy", kind: "execute" },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject_once", name: "Reject", kind: "reject_once" },
          ],
        },
      });
      return;
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "ok:" + process.pid },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn" },
    });
  }
});
`;
  writeFileSync(scriptPath, script, "utf-8");
  return scriptPath;
}

describe("provider-acp P0 env sanitization & resilience", () => {
  const tempDirs: string[] = [];
  const adapters: AcpProviderAdapter[] = [];

  afterEach(async () => {
    for (const adapter of adapters.splice(0)) {
      await adapter.dispose();
    }
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("strips NOUS_API_TOKEN and non-allowlistable Nous credentials even if allowlistKeys includes them, plus cross-provider keys by default", () => {
    const clean = sanitizeAgentEnv(
      {
        PATH: "/usr/bin",
        NOUS_API_TOKEN: "nous_secret_token",
        NOUS_NODE_ENROLL_TOKEN: "nous_enroll_secret",
        NOUS_HUB_AUTH: "hub_auth",
        NOUS_HMAC_SECRET: "hmac_secret",
        NOUS_NODE_PRIVATE_KEY_PEM: "priv_key",
        OPENAI_API_KEY: "sk-openai-secret",
        ANTHROPIC_API_KEY: "sk-ant-secret",
        GEMINI_API_KEY: "gemini-secret",
        FEISHU_APP_SECRET: "feishu-secret",
        SAFE_VAR: "hello",
      },
      {
        allowlistKeys: [
          "NOUS_API_TOKEN",
          "NOUS_NODE_ENROLL_TOKEN",
          "NOUS_HUB_AUTH",
          "NOUS_HMAC_SECRET",
          "NOUS_NODE_PRIVATE_KEY_PEM",
          "OPENAI_API_KEY",
        ],
        extraEnv: { EXPLICIT_EXTRA: "ok" },
      },
    );

    expect(clean.NOUS_API_TOKEN).toBeUndefined();
    expect(clean.NOUS_NODE_ENROLL_TOKEN).toBeUndefined();
    expect(clean.NOUS_HUB_AUTH).toBeUndefined();
    expect(clean.NOUS_HMAC_SECRET).toBeUndefined();
    expect(clean.NOUS_NODE_PRIVATE_KEY_PEM).toBeUndefined();
    // Explicitly allowlisted provider key passes; non-allowlisted cross-provider keys are stripped
    expect(clean.OPENAI_API_KEY).toBe("sk-openai-secret");
    expect(clean.ANTHROPIC_API_KEY).toBeUndefined();
    expect(clean.GEMINI_API_KEY).toBeUndefined();
    expect(clean.FEISHU_APP_SECRET).toBeUndefined();
    expect(clean.SAFE_VAR).toBe("hello");
    expect(clean.EXPLICIT_EXTRA).toBe("ok");
  });

  it("preserves warm worker PID on HTTP 429 rate-limit errors (no warm-pool poisoning)", async () => {
    const dir = join(tmpdir(), `nous-acp-429-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    tempDirs.push(dir);
    const script = createCustomMockAcpScript(dir);

    const adapter = new AcpProviderAdapter({
      id: "mock-resilience",
      command: process.execPath,
      args: [script],
    });
    adapters.push(adapter);

    const events: CanonicalTurnEvent[] = [];
    const first = await adapter.runTurn({
      cwd: dir,
      prompt: "hello",
      onEvent: (e) => events.push(e),
    });
    expect(first.pid).toBeDefined();
    expect(adapter.warmProcessCount).toBe(1);

    // Trigger HTTP 429 error on same warm worker
    let caught: unknown;
    try {
      await adapter.runTurn({
        cwd: dir,
        nativeSessionRef: first.sessionId,
        prompt: "TRIGGER_429",
        onEvent: (e) => events.push(e),
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AcpTurnError);
    expect((caught as AcpTurnError).classified.errorClass).toBe("rate_limit");
    // Warm worker MUST still be alive in pool!
    expect(adapter.warmProcessCount).toBe(1);

    const second = await adapter.runTurn({
      cwd: dir,
      nativeSessionRef: first.sessionId,
      prompt: "after-429",
      onEvent: (e) => events.push(e),
    });
    expect(second.pid).toBe(first.pid);
    expect(second.finalText).toBe(`ok:${first.pid}`);
  });

  it("triggers provider_timeout watchdog on silent session/prompt stall and evicts wedged worker", async () => {
    const dir = join(tmpdir(), `nous-acp-stall-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    tempDirs.push(dir);
    const script = createCustomMockAcpScript(dir);

    const adapter = new AcpProviderAdapter({
      id: "mock-stall",
      command: process.execPath,
      args: [script],
      turnInactivityTimeoutMs: 180,
    });
    adapters.push(adapter);

    let caught: unknown;
    try {
      await adapter.runTurn({
        cwd: dir,
        prompt: "TRIGGER_SILENT_STALL",
        onEvent: () => undefined,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AcpTurnError);
    expect((caught as AcpTurnError).classified.errorClass).toBe("provider_timeout");
    expect(adapter.warmProcessCount).toBe(0);
  });

  it("pauses turn inactivity watchdog while an L2 approval request is pending", async () => {
    const dir = join(tmpdir(), `nous-acp-approval-pause-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    tempDirs.push(dir);
    const script = createCustomMockAcpScript(dir);

    const adapter = new AcpProviderAdapter({
      id: "mock-approval-pause",
      command: process.execPath,
      args: [script],
      turnInactivityTimeoutMs: 160,
    });
    adapters.push(adapter);

    const res = await adapter.runTurn({
      cwd: dir,
      prompt: "TRIGGER_SLOW_APPROVAL",
      onEvent: () => undefined,
      onApprovalRequest: async () => {
        // Wait well longer than turnInactivityTimeoutMs (160ms)
        await new Promise((r) => setTimeout(r, 380));
        return "allow_once";
      },
    });

    expect(res.stopReason).toBe("end_turn");
    expect(res.finalText).toBe("approved-and-finished");
    expect(adapter.warmProcessCount).toBe(1);
  });

  it("enforces setupRpcTimeoutMs on hung session/new and evicts wedged worker", async () => {
    const dir = join(tmpdir(), `nous-acp-setup-timeout-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    tempDirs.push(dir);
    const script = createCustomMockAcpScript(dir);

    const adapter = new AcpProviderAdapter({
      id: "mock-setup-timeout",
      command: process.execPath,
      args: [script],
      extraEnv: { MOCK_HANG_SESSION_NEW: "1" },
      setupRpcTimeoutMs: 150,
    });
    adapters.push(adapter);

    let caught: unknown;
    try {
      await adapter.runTurn({
        cwd: dir,
        prompt: "hello",
        onEvent: () => undefined,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AcpTurnError);
    expect((caught as AcpTurnError).classified.errorClass).toBe("provider_timeout");
    expect(adapter.warmProcessCount).toBe(0);
  });

  it("calls waitForHubMcpToolsReady on cross-process session/resume but skips it on warm in-process hit", async () => {
    const dir = join(tmpdir(), `nous-acp-resume-mcp-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    tempDirs.push(dir);
    const script = createCustomMockAcpScript(dir);

    let readyProbeHits = 0;
    const server = createServer((req, res) => {
      if (req.url === "/mcp/v1/sessions/sess_mcp_1/ready") {
        readyProbeHits += 1;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ initialized: true, toolsListed: true }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const addr = server.address() as { port: number };
    const mcpUrl = `http://127.0.0.1:${addr.port}/mcp/v1/sessions/sess_mcp_1`;

    try {
      const adapter = new AcpProviderAdapter({
        id: "mock-resume-mcp",
        command: process.execPath,
        args: [script],
      });
      adapters.push(adapter);

      // 1. Cross-process resume (cold worker, nativeSessionRef not in entry.knownSessions) -> triggers session/resume + waitForHubMcpToolsReady
      const resumed = await adapter.runTurn({
        cwd: dir,
        nativeSessionRef: "sess_from_previous_process",
        prompt: "continue work",
        mcpServers: [{ type: "http", name: "nous-hub", url: mcpUrl, headers: [] }],
        onEvent: () => undefined,
      });
      expect(resumed.resumed).toBe(true);
      expect(readyProbeHits).toBe(1);

      // 2. Warm hit on same process + same session -> skips waitForHubMcpToolsReady
      const warmHit = await adapter.runTurn({
        cwd: dir,
        nativeSessionRef: "sess_from_previous_process",
        prompt: "second turn",
        mcpServers: [{ type: "http", name: "nous-hub", url: mcpUrl, headers: [] }],
        onEvent: () => undefined,
      });
      expect(warmHit.resumed).toBe(true);
      expect(readyProbeHits).toBe(1);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
