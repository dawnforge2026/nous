import { createServer } from "node:http";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildNousHubMcpServerName, type CanonicalTurnEvent } from "@nous/protocol";
import {
  AcpProviderAdapter,
  AcpTurnError,
  detectClientNativeScheduleToolCall,
  sanitizeAgentEnv,
} from "./index.js";

function createCustomMockAcpScript(dir: string): string {
  const scriptPath = join(dir, "mock-resilience-acp.mjs");
  const script = `import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let sessCounter = 0;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

const pendingApprovals = new Map();
const sessionMcpNames = new Map();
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
    const newSid = "sess_" + process.pid + "_" + sessCounter;
    sessionMcpNames.set(
      newSid,
      (msg.params?.mcpServers || []).map((s) => s.name),
    );
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: newSid },
    });
    return;
  }

  if (msg.method === "session/resume") {
    sessionMcpNames.set(
      msg.params.sessionId,
      (msg.params?.mcpServers || []).map((s) => s.name),
    );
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

    if (text.includes("TRIGGER_BLOCKING_CLIENT_SCHEDULE")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Waiting on timer..." },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_client_sched_1",
            name: "schedule",
            title: "Run schedule",
            rawInput: { DurationSeconds: 600, Prompt: "Check status later" },
          },
        },
      });
      // Leave schedule tool call unresolved and hold session/prompt open until inactivity timeout
      return;
    }

    if (text.includes("TRIGGER_NOUS_SCHEDULE_STALL")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_nous_sched_1",
            name: "mcp__nous-hub_deadbeef__nous_schedule_wakeup",
            title: "nous_schedule_wakeup",
            rawInput: { delaySeconds: 600, prompt: "Check status later" },
          },
        },
      });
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

    if (text.includes("ECHO_MCP_NAMES")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: JSON.stringify(sessionMcpNames.get(sid) || []) },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn" },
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
    const seenSinceParams: Array<string | null> = [];
    const server = createServer((req, res) => {
      const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (parsedUrl.pathname === "/mcp/v1/sessions/sess_mcp_1/ready") {
        readyProbeHits += 1;
        seenSinceParams.push(parsedUrl.searchParams.get("since"));
        res.setHeader("content-type", "application/json");
        const now = Date.now();
        res.end(
          JSON.stringify({
            initialized: true,
            toolsListed: true,
            initializedAt: now,
            toolsListedAt: now,
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const addr = server.address() as { port: number };
    const mcpUrl = `http://127.0.0.1:${addr.port}/mcp/v1/sessions/sess_mcp_1`;
    const sessionMcpName = buildNousHubMcpServerName("sess_mcp_1");

    try {
      const adapter = new AcpProviderAdapter({
        id: "mock-resume-mcp",
        command: process.execPath,
        args: [script],
      });
      adapters.push(adapter);

      // 1. Cross-process resume (cold worker, nativeSessionRef not in entry.knownSessions) -> triggers session/resume + waitForHubMcpToolsReady with ?since=
      const resumed = await adapter.runTurn({
        cwd: dir,
        nativeSessionRef: "sess_from_previous_process",
        prompt: "continue work",
        mcpServers: [{ type: "http", name: sessionMcpName, url: mcpUrl, headers: [] }],
        onEvent: () => undefined,
      });
      expect(resumed.resumed).toBe(true);
      expect(readyProbeHits).toBe(1);
      expect(Number(seenSinceParams[0])).toBeGreaterThan(0);

      // 2. Warm hit on same process + same session -> skips waitForHubMcpToolsReady
      const warmHit = await adapter.runTurn({
        cwd: dir,
        nativeSessionRef: "sess_from_previous_process",
        prompt: "second turn",
        mcpServers: [{ type: "http", name: sessionMcpName, url: mcpUrl, headers: [] }],
        onEvent: () => undefined,
      });
      expect(warmHit.resumed).toBe(true);
      expect(readyProbeHits).toBe(1);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("diagnoses blocking client-native schedule timers on inactivity timeout without false-positiving on nous_schedule_wakeup", async () => {
    // Unit checks for detector
    expect(
      detectClientNativeScheduleToolCall({
        name: "schedule",
        title: "Run schedule",
        rawInput: { DurationSeconds: 600, Prompt: "wake up" },
      }),
    ).toEqual({ toolName: "schedule", durationSeconds: 600 });
    expect(
      detectClientNativeScheduleToolCall({
        name: undefined,
        title: "Run schedule",
        rawInput: { CronExpression: "*/5 * * * *", Prompt: "poll" },
      }),
    ).toEqual({ toolName: "Run schedule", cronExpression: "*/5 * * * *" });
    expect(
      detectClientNativeScheduleToolCall({
        name: "nous_schedule_wakeup",
        title: "nous_schedule_wakeup",
        rawInput: { delaySeconds: 600, prompt: "wake up" },
      }),
    ).toBeNull();
    expect(
      detectClientNativeScheduleToolCall({
        name: "mcp__nous-hub_deadbeef__nous_schedule_wakeup",
        title: "nous_schedule_wakeup",
        rawInput: { delaySeconds: 600, prompt: "wake up" },
      }),
    ).toBeNull();
    expect(
      detectClientNativeScheduleToolCall({
        name: "schedule",
        title: "schedule",
        rawInput: { meetingId: "mtg_123", attendees: ["a@example.com"] },
      }),
    ).toBeNull();

    const dir = join(tmpdir(), `nous-acp-client-sched-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    tempDirs.push(dir);
    const script = createCustomMockAcpScript(dir);

    const adapter = new AcpProviderAdapter({
      id: "mock-client-schedule",
      command: process.execPath,
      args: [script],
      turnInactivityTimeoutMs: 250,
    });
    adapters.push(adapter);

    // 1. Open client-native `schedule` timer -> actionable diagnostic recommending `nous_schedule_wakeup`
    let clientSchedErr: unknown;
    try {
      await adapter.runTurn({
        cwd: dir,
        prompt: "TRIGGER_BLOCKING_CLIENT_SCHEDULE",
        onEvent: () => undefined,
      });
    } catch (err) {
      clientSchedErr = err;
    }
    expect(clientSchedErr).toBeInstanceOf(AcpTurnError);
    const schedMsg = (clientSchedErr as AcpTurnError).message;
    expect(schedMsg).toContain("blocked by unresolved client-native schedule timer");
    expect(schedMsg).toContain("DurationSeconds=600");
    expect(schedMsg).toContain("Assistant text was already streamed");
    expect(schedMsg).toContain("nous_schedule_wakeup");

    // 2. Open Hub `nous_schedule_wakeup` -> standard inactivity timeout, NO client-native schedule false positive
    let nousSchedErr: unknown;
    try {
      await adapter.runTurn({
        cwd: dir,
        prompt: "TRIGGER_NOUS_SCHEDULE_STALL",
        onEvent: () => undefined,
      });
    } catch (err) {
      nousSchedErr = err;
    }
    expect(nousSchedErr).toBeInstanceOf(AcpTurnError);
    const nousMsg = (nousSchedErr as AcpTurnError).message;
    expect(nousMsg).toContain("ACP turn inactivity timeout");
    expect(nousMsg).not.toContain("client-native schedule timer");
  });

  it("keeps per-session Hub MCP server names collision-free inside one warm process and identical after eviction/respawn", async () => {
    const dir = join(tmpdir(), `nous-acp-stable-mcp-name-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    tempDirs.push(dir);
    const script = createCustomMockAcpScript(dir);

    const adapter = new AcpProviderAdapter({
      id: "mock-stable-mcp",
      command: process.execPath,
      args: [script],
    });
    adapters.push(adapter);

    const mcpNameA = buildNousHubMcpServerName("hub_sess_alpha");
    const mcpNameB = buildNousHubMcpServerName("hub_sess_beta");
    expect(mcpNameA).not.toBe(mcpNameB);

    const [turnA, turnB] = await Promise.all([
      adapter.runTurn({
        cwd: dir,
        prompt: "ECHO_MCP_NAMES",
        mcpServers: [
          { type: "http", name: mcpNameA, url: "http://127.0.0.1:1/mcp/v1/sessions/hub_sess_alpha", headers: [] },
        ],
        onEvent: () => undefined,
      }),
      adapter.runTurn({
        cwd: dir,
        prompt: "ECHO_MCP_NAMES",
        mcpServers: [
          { type: "http", name: mcpNameB, url: "http://127.0.0.1:1/mcp/v1/sessions/hub_sess_beta", headers: [] },
        ],
        onEvent: () => undefined,
      }),
    ]);

    // Both concurrent sessions share one warm ACP child PID and never collide on MCP server name
    expect(turnA.pid).toBe(turnB.pid);
    expect(JSON.parse(turnA.finalText)).toEqual([mcpNameA]);
    expect(JSON.parse(turnB.finalText)).toEqual([mcpNameB]);

    // Evict warm process and resume session A in a fresh ACP child process -> identical MCP server name
    await adapter.dispose();
    const resumedA = await adapter.runTurn({
      cwd: dir,
      nativeSessionRef: turnA.sessionId,
      prompt: "ECHO_MCP_NAMES",
      mcpServers: [
        { type: "http", name: mcpNameA, url: "http://127.0.0.1:1/mcp/v1/sessions/hub_sess_alpha", headers: [] },
      ],
      onEvent: () => undefined,
    });
    expect(resumedA.resumed).toBe(true);
    expect(resumedA.pid).not.toBe(turnA.pid);
    expect(JSON.parse(resumedA.finalText)).toEqual([mcpNameA]);
  });
});
