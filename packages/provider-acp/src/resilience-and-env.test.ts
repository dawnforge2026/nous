import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildNousHubMcpServerName, type CanonicalTurnEvent } from "@nous/protocol";
import {
  AcpProviderAdapter,
  AcpTurnError,
  deriveAgySessionTasksDir,
  detectBlockingBackgroundCommandToolCall,
  detectClientNativeScheduleToolCall,
  sanitizeAgentEnv,
  sanitizeErrorPartialText,
} from "./index.js";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function createColdStartRetryMockScript(dir: string): {
  scriptPath: string;
  spawnLogPath: string;
  releaseFlagPath: string;
  readSpawnedPids: () => number[];
} {
  const scriptPath = join(dir, "mock-cold-start-retry-acp.mjs");
  const spawnLogPath = join(dir, "spawns.log");
  const releaseFlagPath = join(dir, "release-sibling.flag");
  const script = `import { appendFileSync, existsSync, readFileSync } from "node:fs";
import readline from "node:readline";

const spawnLogPath = process.env.MOCK_SPAWN_LOG;
let spawnIndex = 1;
if (spawnLogPath) {
  appendFileSync(spawnLogPath, String(process.pid) + "\\n", "utf-8");
  const lines = readFileSync(spawnLogPath, "utf-8").trim().split(/\\r?\\n/).filter(Boolean);
  spawnIndex = lines.length;
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let sessCounter = 0;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

function parseIntEnv(name, fallback = 0) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

const hangNewUntilSpawn = parseIntEnv("MOCK_HANG_NEW_UNTIL_SPAWN", 0);
const hangResumeUntilSpawn = parseIntEnv("MOCK_HANG_RESUME_UNTIL_SPAWN", 0);
const hangConfigUntilSpawn = parseIntEnv("MOCK_HANG_CONFIG_UNTIL_SPAWN", 0);
const hangSecondNewOnFirstSpawn = process.env.MOCK_HANG_SECOND_NEW_ON_FIRST_SPAWN === "1";
const releaseFlag = process.env.MOCK_RELEASE_FLAG || "";
const newEnteredFlag = process.env.MOCK_NEW_ENTERED_FLAG || "";

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion ?? 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, configOptions: {} },
          mcpCapabilities: { http: true },
        },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    sessCounter += 1;
    if (newEnteredFlag) {
      appendFileSync(newEnteredFlag, String(sessCounter) + "\\n", "utf-8");
    }
    if (hangNewUntilSpawn > 0 && spawnIndex <= hangNewUntilSpawn) {
      return; // intentionally hang setup RPC
    }
    if (hangSecondNewOnFirstSpawn && spawnIndex === 1 && sessCounter >= 2) {
      return; // hang concurrent sibling's session/new while turn 1 stays alive on spawn #1
    }
    const newSid = "sess_" + process.pid + "_" + sessCounter;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: newSid,
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "default-model",
            options: [
              { value: "default-model", name: "Default" },
              { value: "fast-model", name: "Fast" },
            ],
          },
        ],
      },
    });
    return;
  }

  if (msg.method === "session/resume") {
    if (hangResumeUntilSpawn > 0 && spawnIndex <= hangResumeUntilSpawn) {
      return; // intentionally hang session/resume
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: msg.params.sessionId },
    });
    return;
  }

  if (msg.method === "session/set_config_option") {
    if (hangConfigUntilSpawn > 0 && spawnIndex <= hangConfigUntilSpawn) {
      return; // intentionally hang setConfigOption
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { configOptions: [] },
    });
    return;
  }

  if (msg.method === "session/cancel") {
    return;
  }

  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = (msg.params.prompt || []).map((b) => b.text || "").join(" ");

    if (text.includes("WAIT_FOR_RELEASE_FLAG") && releaseFlag) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "sibling-started:" + process.pid + "|" },
          },
        },
      });
      const timer = setInterval(() => {
        if (existsSync(releaseFlag)) {
          clearInterval(timer);
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "sibling-done:" + process.pid },
              },
            },
          });
          send({
            jsonrpc: "2.0",
            id: msg.id,
            result: { stopReason: "end_turn" },
          });
        }
      }, 20);
      return;
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "ok:" + process.pid + ":spawn" + spawnIndex },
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
  return {
    scriptPath,
    spawnLogPath,
    releaseFlagPath,
    readSpawnedPids: () => {
      if (!existsSync(spawnLogPath)) return [];
      return readFileSync(spawnLogPath, "utf-8")
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .map((s) => Number.parseInt(s, 10))
        .filter((n) => Number.isFinite(n));
    },
  };
}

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

    if (text.includes("TRIGGER_BG_SHELL_WITH_TEXT")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_bg_cmd_1",
            name: "run_command",
            title: "Run background wait script",
            rawInput: {
              CommandLine: "node wait-login.js --token=" + ["ghp", "1234567890abcdefghijklmnop"].join("_"),
              WaitMsBeforeAsync: 500,
              NotificationTimeoutSeconds: 600,
              IsDaemon: false,
            },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "Please complete login at https://example.com/auth; monitoring status in background.",
            },
          },
        },
      });
      return;
    }

    if (text.includes("TRIGGER_BG_SHELL_NO_TEXT")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_bg_cmd_2",
            name: "run_command",
            title: "Long poll",
            rawInput: {
              CommandLine: "sleep 600",
              WaitMsBeforeAsync: 500,
            },
          },
        },
      });
      return;
    }

    if (text.includes("TRIGGER_DAEMON_SHELL_STALL")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_daemon_cmd_1",
            name: "run_command",
            title: "Start dev server daemon",
            rawInput: {
              CommandLine: "pnpm dev",
              WaitMsBeforeAsync: 500,
              IsDaemon: true,
            },
          },
        },
      });
      return;
    }

    if (text.includes("TRIGGER_COMPLETED_SHELL_STALL")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_done_cmd_1",
            name: "run_command",
            title: "Quick check",
            rawInput: {
              CommandLine: "echo ok",
              WaitMsBeforeAsync: 500,
            },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_done_cmd_1",
            status: "completed",
            rawOutput: "ok",
          },
        },
      });
      return;
    }

    if (text.includes("TRIGGER_MIDSTREAM_CRASH")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "Partial findings before crash: auth header Bearer secret_token_1234567890",
            },
          },
        },
      });
      setTimeout(() => process.exit(1), 30);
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
    expect(schedMsg).not.toContain("non-daemon background command");
    expect((clientSchedErr as AcpTurnError).partialText).toBe("Waiting on timer...");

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

  it("retries cold-start session/new timeout once on a fresh worker and completes with zero user error", async () => {
    const dir = join(tmpdir(), `nous-acp-cold-retry-new-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    tempDirs.push(dir);
    const mock = createColdStartRetryMockScript(dir);

    const adapter = new AcpProviderAdapter({
      id: "mock-cold-retry-new",
      command: process.execPath,
      args: [mock.scriptPath],
      extraEnv: {
        MOCK_SPAWN_LOG: mock.spawnLogPath,
        MOCK_HANG_NEW_UNTIL_SPAWN: "1",
      },
      setupRpcTimeoutMs: 150,
    });
    adapters.push(adapter);

    const events: CanonicalTurnEvent[] = [];
    const res = await adapter.runTurn({
      cwd: dir,
      prompt: "hello cold start",
      onEvent: (e) => events.push(e),
    });

    const pids = mock.readSpawnedPids();
    expect(pids).toHaveLength(2);
    expect(pids[0]).not.toBe(pids[1]);
    expect(res.stopReason).toBe("end_turn");
    expect(res.pid).toBe(pids[1]);
    expect(res.finalText).toBe(`ok:${pids[1]}:spawn2`);
    expect(events.some((e) => e.type === "done")).toBe(true);
    // Timed-out attempt #1 worker is evicted (no zombie), fresh attempt #2 worker stays warm with clean accounting
    expect(isPidAlive(pids[0]!)).toBe(false);
    expect(adapter.warmProcessCount).toBe(1);
    const internal = adapter as unknown as {
      pool: Map<string, { inFlightCount: number; idleTimer: unknown; pid?: number }>;
      drainingEntries: Set<unknown>;
    };
    expect(internal.drainingEntries.size).toBe(0);
    const [warmEntry] = [...internal.pool.values()];
    expect(warmEntry?.pid).toBe(pids[1]);
    expect(warmEntry?.inFlightCount).toBe(0);
    expect(warmEntry?.idleTimer).not.toBeNull();
  });

  it("retries cold-start session/resume timeout once on a fresh worker and preserves resumed session continuity", async () => {
    const dir = join(tmpdir(), `nous-acp-cold-retry-resume-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    tempDirs.push(dir);
    const mock = createColdStartRetryMockScript(dir);

    const adapter = new AcpProviderAdapter({
      id: "mock-cold-retry-resume",
      command: process.execPath,
      args: [mock.scriptPath],
      extraEnv: {
        MOCK_SPAWN_LOG: mock.spawnLogPath,
        MOCK_HANG_RESUME_UNTIL_SPAWN: "1",
      },
      setupRpcTimeoutMs: 150,
    });
    adapters.push(adapter);

    const res = await adapter.runTurn({
      cwd: dir,
      nativeSessionRef: "sess_cold_resume_42",
      prompt: "continue after cold restart",
      onEvent: () => undefined,
    });

    const pids = mock.readSpawnedPids();
    expect(pids).toHaveLength(2);
    expect(res.stopReason).toBe("end_turn");
    expect(res.resumed).toBe(true);
    expect(res.sessionId).toBe("sess_cold_resume_42");
    expect(res.pid).toBe(pids[1]);
    expect(res.finalText).toBe(`ok:${pids[1]}:spawn2`);
    expect(isPidAlive(pids[0]!)).toBe(false);
    expect(adapter.warmProcessCount).toBe(1);
  });

  it("retries cold-start session/setConfigOption timeout once on a fresh worker before sending prompt", async () => {
    const dir = join(tmpdir(), `nous-acp-cold-retry-config-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    tempDirs.push(dir);
    const mock = createColdStartRetryMockScript(dir);

    const adapter = new AcpProviderAdapter({
      id: "mock-cold-retry-config",
      command: process.execPath,
      args: [mock.scriptPath],
      extraEnv: {
        MOCK_SPAWN_LOG: mock.spawnLogPath,
        MOCK_HANG_CONFIG_UNTIL_SPAWN: "1",
      },
      setupRpcTimeoutMs: 150,
    });
    adapters.push(adapter);

    const res = await adapter.runTurn({
      cwd: dir,
      model: "fast-model",
      prompt: "run with fast model",
      onEvent: () => undefined,
    });

    const pids = mock.readSpawnedPids();
    expect(pids).toHaveLength(2);
    expect(res.stopReason).toBe("end_turn");
    expect(res.pid).toBe(pids[1]);
    expect(isPidAlive(pids[0]!)).toBe(false);
    expect(adapter.warmProcessCount).toBe(1);
  });

  it("fails with provider_timeout and evicts all wedged workers with zero zombies when setup timeout persists across all retries", async () => {
    const dir = join(tmpdir(), `nous-acp-persistent-setup-timeout-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    tempDirs.push(dir);
    const mock = createColdStartRetryMockScript(dir);

    const adapter = new AcpProviderAdapter({
      id: "mock-persistent-setup-timeout",
      command: process.execPath,
      args: [mock.scriptPath],
      extraEnv: {
        MOCK_SPAWN_LOG: mock.spawnLogPath,
        MOCK_HANG_NEW_UNTIL_SPAWN: "99",
      },
      setupRpcTimeoutMs: 120,
      setupRpcColdStartRetries: 2,
    });
    adapters.push(adapter);

    let caught: unknown;
    try {
      await adapter.runTurn({
        cwd: dir,
        prompt: "always hangs",
        onEvent: () => undefined,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(AcpTurnError);
    const turnErr = caught as AcpTurnError;
    expect(turnErr.classified.errorClass).toBe("provider_timeout");
    expect(turnErr.classified.retryableForFailover).toBe(true);
    expect(turnErr.mutatingToolCalls).toBe(0);

    const pids = mock.readSpawnedPids();
    expect(pids).toHaveLength(3); // initial attempt + 2 bounded retries
    for (const pid of pids) {
      expect(isPidAlive(pid)).toBe(false);
    }
    expect(adapter.warmProcessCount).toBe(0);
    const internal = adapter as unknown as { drainingEntries: Set<unknown> };
    expect(internal.drainingEntries.size).toBe(0);
  });

  it("aborts immediately on AbortSignal during setup without spawning any retry worker", async () => {
    const dir = join(tmpdir(), `nous-acp-setup-abort-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    tempDirs.push(dir);
    const mock = createColdStartRetryMockScript(dir);

    const newEnteredFlagPath = join(dir, "new-entered.flag");
    const adapter = new AcpProviderAdapter({
      id: "mock-setup-abort",
      command: process.execPath,
      args: [mock.scriptPath],
      extraEnv: {
        MOCK_SPAWN_LOG: mock.spawnLogPath,
        MOCK_HANG_NEW_UNTIL_SPAWN: "99",
        MOCK_NEW_ENTERED_FLAG: newEnteredFlagPath,
      },
      setupRpcTimeoutMs: 5_000,
      setupRpcColdStartRetries: 2,
    });
    adapters.push(adapter);

    const ac = new AbortController();
    // Wait until the mock child has completed `initialize` and entered the hanging `session/new`
    // RPC so AbortSignal deterministically cancels during setup even on slow/loaded CI runners.
    const abortPoll = setInterval(() => {
      if (existsSync(newEnteredFlagPath)) {
        clearInterval(abortPoll);
        ac.abort();
      }
    }, 15);
    const abortFallback = setTimeout(() => {
      clearInterval(abortPoll);
      if (!ac.signal.aborted) ac.abort();
    }, 3_500);

    const startedAt = Date.now();
    let res;
    try {
      res = await adapter.runTurn({
        cwd: dir,
        prompt: "abort while setting up",
        signal: ac.signal,
        onEvent: () => undefined,
      });
    } finally {
      clearInterval(abortPoll);
      clearTimeout(abortFallback);
    }
    const elapsedMs = Date.now() - startedAt;

    expect(res.stopReason).toBe("cancelled");
    expect(elapsedMs).toBeLessThan(4_500);
    expect(mock.readSpawnedPids()).toHaveLength(1);
    const internal = adapter as unknown as {
      pool: Map<string, { inFlightCount: number }>;
    };
    for (const entry of internal.pool.values()) {
      expect(entry.inFlightCount).toBe(0);
    }
  });

  it("does not retry when setupRpcColdStartRetries is explicitly 0", async () => {
    const dir = join(tmpdir(), `nous-acp-zero-retries-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    tempDirs.push(dir);
    const mock = createColdStartRetryMockScript(dir);

    const adapter = new AcpProviderAdapter({
      id: "mock-zero-retries",
      command: process.execPath,
      args: [mock.scriptPath],
      extraEnv: {
        MOCK_SPAWN_LOG: mock.spawnLogPath,
        MOCK_HANG_NEW_UNTIL_SPAWN: "1",
      },
      setupRpcTimeoutMs: 120,
      setupRpcColdStartRetries: 0,
    });
    adapters.push(adapter);

    let caught: unknown;
    try {
      await adapter.runTurn({
        cwd: dir,
        prompt: "no retry allowed",
        onEvent: () => undefined,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(AcpTurnError);
    const turnErr = caught as AcpTurnError;
    expect(turnErr.classified.errorClass).toBe("provider_timeout");
    expect(turnErr.classified.retryableForFailover).toBe(true);

    const pids = mock.readSpawnedPids();
    expect(pids).toHaveLength(1);
    expect(isPidAlive(pids[0]!)).toBe(false);
    expect(adapter.warmProcessCount).toBe(0);
  });

  it("preserves draining isolation so retry eviction never kills an active concurrent sibling turn", async () => {
    const dir = join(tmpdir(), `nous-acp-sibling-drain-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    tempDirs.push(dir);
    const mock = createColdStartRetryMockScript(dir);

    const adapter = new AcpProviderAdapter({
      id: "mock-sibling-drain",
      command: process.execPath,
      args: [mock.scriptPath],
      extraEnv: {
        MOCK_SPAWN_LOG: mock.spawnLogPath,
        MOCK_HANG_SECOND_NEW_ON_FIRST_SPAWN: "1",
        MOCK_RELEASE_FLAG: mock.releaseFlagPath,
      },
      setupRpcTimeoutMs: 150,
      setupRpcColdStartRetries: 1,
    });
    adapters.push(adapter);

    let resolveSiblingStarted!: () => void;
    const siblingStarted = new Promise<void>((r) => {
      resolveSiblingStarted = r;
    });

    // Turn 1 starts on worker #1 and stays actively in-flight in session/prompt
    const turn1Promise = adapter.runTurn({
      cwd: dir,
      prompt: "WAIT_FOR_RELEASE_FLAG",
      onEvent: (e) => {
        if (e.type === "text_delta" && e.text.includes("sibling-started:")) {
          resolveSiblingStarted();
        }
      },
    });

    await siblingStarted;
    const pidsAfterTurn1Start = mock.readSpawnedPids();
    expect(pidsAfterTurn1Start).toHaveLength(1);
    const worker1Pid = pidsAfterTurn1Start[0]!;
    expect(isPidAlive(worker1Pid)).toBe(true);

    // Turn 2 shares worker #1 -> its session/new hangs -> detaches worker #1 as draining (WITHOUT killing it!)
    // and retries cleanly on fresh worker #2
    const turn2 = await adapter.runTurn({
      cwd: dir,
      prompt: "concurrent sibling turn 2",
      onEvent: () => undefined,
    });

    const pidsAfterTurn2 = mock.readSpawnedPids();
    expect(pidsAfterTurn2).toHaveLength(2);
    const worker2Pid = pidsAfterTurn2[1]!;
    expect(worker2Pid).not.toBe(worker1Pid);
    expect(turn2.stopReason).toBe("end_turn");
    expect(turn2.pid).toBe(worker2Pid);
    expect(turn2.finalText).toBe(`ok:${worker2Pid}:spawn2`);

    // Critical invariant: worker #1 MUST still be alive while Turn 1 is running!
    expect(isPidAlive(worker1Pid)).toBe(true);
    const internal = adapter as unknown as {
      pool: Map<string, { inFlightCount: number; pid?: number; draining: boolean }>;
      drainingEntries: Set<{ inFlightCount: number; pid?: number; draining: boolean }>;
    };
    expect(internal.drainingEntries.size).toBe(1);
    const [drainingEntry] = [...internal.drainingEntries];
    expect(drainingEntry?.pid).toBe(worker1Pid);
    expect(drainingEntry?.draining).toBe(true);
    expect(drainingEntry?.inFlightCount).toBe(1);
    expect(adapter.warmProcessCount).toBe(1);

    // Release Turn 1 -> completes cleanly on worker #1, then worker #1 is evicted once inFlightCount reaches 0
    writeFileSync(mock.releaseFlagPath, "go", "utf-8");
    const turn1 = await turn1Promise;
    expect(turn1.stopReason).toBe("end_turn");
    expect(turn1.pid).toBe(worker1Pid);
    expect(turn1.finalText).toContain(`sibling-done:${worker1Pid}`);

    expect(isPidAlive(worker1Pid)).toBe(false);
    expect(internal.drainingEntries.size).toBe(0);
    expect(adapter.warmProcessCount).toBe(1);
    const [remainingWarm] = [...internal.pool.values()];
    expect(remainingWarm?.pid).toBe(worker2Pid);
    expect(remainingWarm?.inFlightCount).toBe(0);
  });

  it("diagnoses blocking non-daemon background shell commands on inactivity timeout and preserves redacted partialText on failure", async () => {
    // 1. Pure detector unit checks
    const syntheticApiKey = ["sk-ant", "synthetic1234567890"].join("-");
    const syntheticGhToken = ["ghp", "1234567890abcdefghijklmnop"].join("_");
    expect(
      detectBlockingBackgroundCommandToolCall({
        name: "run_command",
        title: "Run wait script",
        toolCategory: "shell",
        rawInput: {
          CommandLine: `node wait.js --api-key=${syntheticApiKey}`,
          WaitMsBeforeAsync: 500,
          NotificationTimeoutSeconds: 300,
        },
      }),
    ).toEqual({
      toolName: "run_command",
      commandSnippet: "node wait.js --api-key=[REDACTED]",
      waitMsBeforeAsync: 500,
      notificationTimeoutSeconds: 300,
    });
    expect(
      detectBlockingBackgroundCommandToolCall({
        name: "run_command",
        toolCategory: "shell",
        rawInput: { CommandLine: "pnpm dev", WaitMsBeforeAsync: 500, IsDaemon: true },
      }),
    ).toBeNull();
    expect(
      detectBlockingBackgroundCommandToolCall({
        name: "schedule",
        title: "Run schedule",
        rawInput: { DurationSeconds: 600, Prompt: "wake" },
      }),
    ).toBeNull();
    expect(
      detectBlockingBackgroundCommandToolCall({
        name: "read_file",
        toolCategory: "file_read",
        rawInput: { Path: "/tmp/a.txt" },
      }),
    ).toBeNull();

    // Sanitizer unit checks
    expect(sanitizeErrorPartialText("   \n  ")).toBeUndefined();
    expect(sanitizeErrorPartialText(`Token ${syntheticGhToken}`)).toBe("Token [REDACTED]");
    const oversized = sanitizeErrorPartialText("x".repeat(130_000));
    expect(oversized).toBeDefined();
    expect(oversized!.length).toBeLessThanOrEqual(128_000);
    expect(oversized!.endsWith("…[truncated]")).toBe(true);

    const dir = join(tmpdir(), `nous-acp-bg-shell-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    tempDirs.push(dir);
    const script = createCustomMockAcpScript(dir);

    const adapter = new AcpProviderAdapter({
      id: "mock-bg-shell",
      command: process.execPath,
      args: [script],
      turnInactivityTimeoutMs: 250,
    });
    adapters.push(adapter);

    // 2. Blocking non-daemon run_command WITH streamed prose -> actionable diagnostic + partialText preserved + secret redacted
    let bgWithTextErr: unknown;
    try {
      await adapter.runTurn({
        cwd: dir,
        prompt: "TRIGGER_BG_SHELL_WITH_TEXT",
        onEvent: () => undefined,
      });
    } catch (err) {
      bgWithTextErr = err;
    }
    expect(bgWithTextErr).toBeInstanceOf(AcpTurnError);
    const bgWithText = bgWithTextErr as AcpTurnError;
    expect(bgWithText.message).toContain("blocked by unresolved non-daemon background command");
    expect(bgWithText.message).toContain("run_command");
    expect(bgWithText.message).toContain("node wait-login.js");
    expect(bgWithText.message).not.toContain(syntheticGhToken);
    expect(bgWithText.message).toContain("[REDACTED]");
    expect(bgWithText.message).toContain("elapsed ");
    expect(bgWithText.message).toContain("Assistant text was already streamed");
    expect(bgWithText.message).toContain("IsDaemon: true");
    expect(bgWithText.message).toContain("nous_schedule_wakeup");
    expect(bgWithText.classified.summary).toContain("nous_schedule_wakeup");
    expect(bgWithText.partialText).toBe(
      "Please complete login at https://example.com/auth; monitoring status in background.",
    );

    // 3. Blocking non-daemon run_command WITHOUT streamed prose -> diagnostic without streamed note, partialText omitted
    let bgNoTextErr: unknown;
    try {
      await adapter.runTurn({
        cwd: dir,
        prompt: "TRIGGER_BG_SHELL_NO_TEXT",
        onEvent: () => undefined,
      });
    } catch (err) {
      bgNoTextErr = err;
    }
    expect(bgNoTextErr).toBeInstanceOf(AcpTurnError);
    const bgNoText = bgNoTextErr as AcpTurnError;
    expect(bgNoText.message).toContain("blocked by unresolved non-daemon background command");
    expect(bgNoText.message).toContain("sleep 600");
    expect(bgNoText.message).not.toContain("Assistant text was already streamed");
    expect(bgNoText.partialText).toBeUndefined();

    // 4. IsDaemon: true -> NO false-positive background-command diagnosis
    let daemonErr: unknown;
    try {
      await adapter.runTurn({
        cwd: dir,
        prompt: "TRIGGER_DAEMON_SHELL_STALL",
        onEvent: () => undefined,
      });
    } catch (err) {
      daemonErr = err;
    }
    expect(daemonErr).toBeInstanceOf(AcpTurnError);
    expect((daemonErr as AcpTurnError).message).toContain("ACP turn inactivity timeout");
    expect((daemonErr as AcpTurnError).message).not.toContain("non-daemon background command");

    // 5. Completed run_command followed by stall -> NO false-positive background-command diagnosis
    let completedErr: unknown;
    try {
      await adapter.runTurn({
        cwd: dir,
        prompt: "TRIGGER_COMPLETED_SHELL_STALL",
        onEvent: () => undefined,
      });
    } catch (err) {
      completedErr = err;
    }
    expect(completedErr).toBeInstanceOf(AcpTurnError);
    expect((completedErr as AcpTurnError).message).toContain("ACP turn inactivity timeout");
    expect((completedErr as AcpTurnError).message).not.toContain("non-daemon background command");

    // 6. Mid-stream provider crash preserves redacted partialText
    let crashErr: unknown;
    try {
      await adapter.runTurn({
        cwd: dir,
        prompt: "TRIGGER_MIDSTREAM_CRASH",
        onEvent: () => undefined,
      });
    } catch (err) {
      crashErr = err;
    }
    expect(crashErr).toBeInstanceOf(AcpTurnError);
    const crashTurnErr = crashErr as AcpTurnError;
    expect(crashTurnErr.partialText).toContain("Partial findings before crash:");
    expect(crashTurnErr.partialText).toContain("Bearer [REDACTED]");
    expect(crashTurnErr.partialText).not.toContain("secret_token_1234567890");

    // 7. Silent stall with no streamed text omits partialText
    let silentErr: unknown;
    try {
      await adapter.runTurn({
        cwd: dir,
        prompt: "TRIGGER_SILENT_STALL",
        onEvent: () => undefined,
      });
    } catch (err) {
      silentErr = err;
    }
    expect(silentErr).toBeInstanceOf(AcpTurnError);
    expect((silentErr as AcpTurnError).partialText).toBeUndefined();
  });

  it("keeps healthy AGY background commands alive via bounded task-log heartbeats, still times out on silent stalls or ceiling, and cleans up timers", async () => {
    const dir = join(tmpdir(), `nous-acp-bg-heartbeat-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    const geminiDir = join(dir, "gemini-home");
    const appDataDir = "nous-test-agy";
    mkdirSync(geminiDir, { recursive: true });
    tempDirs.push(dir);

    const mockScript = join(dir, "mock-agy-bg-heartbeat.mjs");
    writeFileSync(
      mockScript,
      `import { appendFileSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let sessCounter = 0;
const activeTimers = new Set();

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

function clearAllTimers() {
  for (const t of activeTimers) {
    clearInterval(t);
    clearTimeout(t);
  }
  activeTimers.clear();
}

const geminiDir = process.env.MOCK_GEMINI_DIR;
const appDataDir = process.env.MOCK_APP_DATA_DIR;

function tasksDirFor(sid) {
  return join(geminiDir, appDataDir, "brain", sid, ".system_generated", "tasks");
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion ?? 1,
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    sessCounter += 1;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "agy_hb_sess_" + process.pid + "_" + sessCounter },
    });
    return;
  }

  if (msg.method === "session/cancel") {
    clearAllTimers();
    return;
  }

  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = (msg.params.prompt || []).map((b) => b.text || "").join(" ");
    const tDir = tasksDirFor(sid);

    if (text.includes("ACTIVE_LONG_RUN")) {
      mkdirSync(tDir, { recursive: true });
      const logFile = join(tDir, "task-1.log");
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_active_1",
            name: "run_command",
            title: "Run workspace test suite",
            rawInput: {
              CommandLine: "pnpm build && pnpm test",
              WaitMsBeforeAsync: 500,
              IsDaemon: false,
            },
          },
        },
      });

      let writes = 0;
      const writer = setInterval(() => {
        writes += 1;
        appendFileSync(logFile, "test progress line " + writes + "\\n", "utf-8");
      }, 30);
      activeTimers.add(writer);

      // Complete cleanly well past turnInactivityTimeoutMs (240ms) -> 620ms total
      const finisher = setTimeout(() => {
        clearInterval(writer);
        activeTimers.delete(writer);
        activeTimers.delete(finisher);
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tc_active_1",
              status: "completed",
              rawOutput: "all tests passed",
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Suite finished cleanly after " + writes + " chunks." },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { stopReason: "end_turn" },
        });
      }, 620);
      activeTimers.add(finisher);
      return;
    }

    if (text.includes("STALE_AND_SILENT_STALL")) {
      mkdirSync(tDir, { recursive: true });
      // Seed an old pre-command stale task-0.log (mtime 60s in the past)
      const staleFile = join(tDir, "task-0.log");
      writeFileSync(staleFile, "old turn output\\n", "utf-8");
      const pastDate = new Date(Date.now() - 60_000);
      utimesSync(staleFile, pastDate, pastDate);

      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Starting interactive command..." },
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
            toolCallId: "tc_silent_1",
            name: "run_command",
            title: "Run hanging interactive prompt",
            rawInput: {
              CommandLine: "node wait-stdin.js",
              WaitMsBeforeAsync: 500,
              IsDaemon: false,
            },
          },
        },
      });
      // Write one line right away and then go completely silent forever
      writeFileSync(join(tDir, "task-1.log"), "Enter password: ", "utf-8");
      return;
    }

    if (text.includes("MISSING_TASKS_DIR_STALL")) {
      // Do NOT create tasksDir -> probe must ignore ENOENT gracefully and time out normally
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_missing_dir_1",
            name: "run_command",
            title: "Run silent cmd",
            rawInput: {
              CommandLine: "sleep 300",
              WaitMsBeforeAsync: 500,
            },
          },
        },
      });
      return;
    }

    if (text.includes("INFINITE_SPAM_CEILING")) {
      mkdirSync(tDir, { recursive: true });
      const logFile = join(tDir, "task-9.log");
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Streaming build logs..." },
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
            toolCallId: "tc_spam_1",
            name: "run_command",
            title: "Run noisy loop",
            rawInput: {
              CommandLine: "yes noisy-output",
              WaitMsBeforeAsync: 500,
              IsDaemon: false,
            },
          },
        },
      });
      let seq = 0;
      const spammer = setInterval(() => {
        seq += 1;
        appendFileSync(logFile, "spam " + seq + "\\n", "utf-8");
      }, 20);
      activeTimers.add(spammer);
      return;
    }

    if (text.includes("ABORT_DURING_BG")) {
      mkdirSync(tDir, { recursive: true });
      const logFile = join(tDir, "task-3.log");
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_abort_1",
            name: "run_command",
            title: "Run abortable cmd",
            rawInput: {
              CommandLine: "pnpm test",
              WaitMsBeforeAsync: 500,
            },
          },
        },
      });
      const writer = setInterval(() => {
        appendFileSync(logFile, "tick\\n", "utf-8");
      }, 25);
      activeTimers.add(writer);
      // Respond to cancel cleanly when aborted
      rl.once("line", (nextLine) => {
        try {
          const m = JSON.parse(nextLine);
          if (m.method === "session/cancel") {
            clearAllTimers();
            send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } });
          }
        } catch {}
      });
      return;
    }
  }
});
`,
      "utf-8",
    );

    const baseArgs = [mockScript, "--gemini-dir", geminiDir, "--app-data-dir", appDataDir];
    const baseExtraEnv = {
      MOCK_GEMINI_DIR: geminiDir,
      MOCK_APP_DATA_DIR: appDataDir,
    };

    // 1. Active output keeps turn alive well past turnInactivityTimeoutMs (240ms) and resolves cleanly
    const activeAdapter = new AcpProviderAdapter({
      id: "agy-acp",
      command: process.execPath,
      args: baseArgs,
      extraEnv: baseExtraEnv,
      turnInactivityTimeoutMs: 240,
      backgroundTaskHeartbeatMaxMs: 2_500,
      backgroundTaskHeartbeatProbeMs: 30,
    });
    adapters.push(activeAdapter);

    const activeStart = Date.now();
    const activeRes = await activeAdapter.runTurn({
      cwd: dir,
      prompt: "ACTIVE_LONG_RUN",
      onEvent: () => undefined,
    });
    const activeElapsed = Date.now() - activeStart;
    expect(activeRes.stopReason).toBe("end_turn");
    expect(activeRes.finalText).toContain("Suite finished cleanly");
    expect(activeElapsed).toBeGreaterThanOrEqual(550);
    expect(deriveAgySessionTasksDir({ id: "agy-acp", args: baseArgs }, activeRes.sessionId)).toBe(
      join(geminiDir, appDataDir, "brain", activeRes.sessionId, ".system_generated", "tasks"),
    );
    const activeInternal = activeAdapter as unknown as { activeRuns: Map<string, unknown> };
    expect(activeInternal.activeRuns.size).toBe(0);

    // 2. Silent stall with stale pre-command task-0.log + static task-1.log still times out with PR #86 diagnosis + partialText
    const stallAdapter = new AcpProviderAdapter({
      id: "agy-acp",
      command: process.execPath,
      args: baseArgs,
      extraEnv: baseExtraEnv,
      turnInactivityTimeoutMs: 240,
      backgroundTaskHeartbeatMaxMs: 2_000,
      backgroundTaskHeartbeatProbeMs: 30,
    });
    adapters.push(stallAdapter);

    let stallErr: unknown;
    const stallStart = Date.now();
    try {
      await stallAdapter.runTurn({
        cwd: dir,
        prompt: "STALE_AND_SILENT_STALL",
        onEvent: () => undefined,
      });
    } catch (err) {
      stallErr = err;
    }
    const stallElapsed = Date.now() - stallStart;
    expect(stallErr).toBeInstanceOf(AcpTurnError);
    const stallTurnErr = stallErr as AcpTurnError;
    expect(stallTurnErr.message).toContain("blocked by unresolved non-daemon background command");
    expect(stallTurnErr.message).toContain("node wait-stdin.js");
    expect(stallTurnErr.message).toContain("Assistant text was already streamed");
    expect(stallTurnErr.partialText).toBe("Starting interactive command...");
    expect(stallElapsed).toBeLessThan(1_200);
    const stallInternal = stallAdapter as unknown as { activeRuns: Map<string, unknown> };
    expect(stallInternal.activeRuns.size).toBe(0);

    // 3. Missing tasksDir (ENOENT) is ignored gracefully and still times out normally
    const missingDirAdapter = new AcpProviderAdapter({
      id: "agy-acp",
      command: process.execPath,
      args: baseArgs,
      extraEnv: baseExtraEnv,
      turnInactivityTimeoutMs: 220,
      backgroundTaskHeartbeatMaxMs: 2_000,
      backgroundTaskHeartbeatProbeMs: 30,
    });
    adapters.push(missingDirAdapter);

    let missingDirErr: unknown;
    try {
      await missingDirAdapter.runTurn({
        cwd: dir,
        prompt: "MISSING_TASKS_DIR_STALL",
        onEvent: () => undefined,
      });
    } catch (err) {
      missingDirErr = err;
    }
    expect(missingDirErr).toBeInstanceOf(AcpTurnError);
    expect((missingDirErr as AcpTurnError).message).toContain(
      "blocked by unresolved non-daemon background command",
    );

    // 4. Hard safety ceiling enforced even when task-9.log keeps growing forever
    const ceilingAdapter = new AcpProviderAdapter({
      id: "agy-acp",
      command: process.execPath,
      args: baseArgs,
      extraEnv: baseExtraEnv,
      turnInactivityTimeoutMs: 200,
      backgroundTaskHeartbeatMaxMs: 480,
      backgroundTaskHeartbeatProbeMs: 25,
    });
    adapters.push(ceilingAdapter);

    let ceilingErr: unknown;
    const ceilingStart = Date.now();
    try {
      await ceilingAdapter.runTurn({
        cwd: dir,
        prompt: "INFINITE_SPAM_CEILING",
        onEvent: () => undefined,
      });
    } catch (err) {
      ceilingErr = err;
    }
    const ceilingElapsed = Date.now() - ceilingStart;
    expect(ceilingErr).toBeInstanceOf(AcpTurnError);
    const ceilingTurnErr = ceilingErr as AcpTurnError;
    expect(ceilingTurnErr.message).toContain("blocked by unresolved non-daemon background command");
    expect(ceilingTurnErr.message).toContain("yes noisy-output");
    expect(ceilingTurnErr.message).toContain("background task-log heartbeat ceiling 480ms reached");
    expect(ceilingTurnErr.partialText).toBe("Streaming build logs...");
    expect(ceilingElapsed).toBeGreaterThanOrEqual(420);
    expect(ceilingElapsed).toBeLessThan(1_400);
    const ceilingInternal = ceilingAdapter as unknown as { activeRuns: Map<string, unknown> };
    expect(ceilingInternal.activeRuns.size).toBe(0);

    // 5. backgroundTaskHeartbeatMaxMs: 0 explicitly disables task-log heartbeat extensions
    const disabledHbAdapter = new AcpProviderAdapter({
      id: "agy-acp",
      command: process.execPath,
      args: baseArgs,
      extraEnv: baseExtraEnv,
      turnInactivityTimeoutMs: 200,
      backgroundTaskHeartbeatMaxMs: 0,
      backgroundTaskHeartbeatProbeMs: 25,
    });
    adapters.push(disabledHbAdapter);

    let disabledHbErr: unknown;
    const disabledHbStart = Date.now();
    try {
      await disabledHbAdapter.runTurn({
        cwd: dir,
        prompt: "INFINITE_SPAM_CEILING",
        onEvent: () => undefined,
      });
    } catch (err) {
      disabledHbErr = err;
    }
    const disabledHbElapsed = Date.now() - disabledHbStart;
    expect(disabledHbErr).toBeInstanceOf(AcpTurnError);
    expect((disabledHbErr as AcpTurnError).message).toContain(
      "blocked by unresolved non-daemon background command",
    );
    expect((disabledHbErr as AcpTurnError).message).not.toContain("heartbeat ceiling");
    expect(disabledHbElapsed).toBeLessThan(650);

    // 6. Abort during active background heartbeat cleans up bgHeartbeatTimer with zero leaks
    const abortAdapter = new AcpProviderAdapter({
      id: "agy-acp",
      command: process.execPath,
      args: baseArgs,
      extraEnv: baseExtraEnv,
      turnInactivityTimeoutMs: 250,
      backgroundTaskHeartbeatMaxMs: 2_500,
      backgroundTaskHeartbeatProbeMs: 25,
    });
    adapters.push(abortAdapter);

    const ac = new AbortController();
    let capturedTurnCtx: { bgHeartbeatTimer: ReturnType<typeof setInterval> | null } | undefined;
    const abortTurnPromise = abortAdapter.runTurn({
      cwd: dir,
      prompt: "ABORT_DURING_BG",
      signal: ac.signal,
      onEvent: (ev) => {
        if (ev.type === "tool_start") {
          const internal = abortAdapter as unknown as {
            activeRuns: Map<
              string,
              { turn: { bgHeartbeatTimer: ReturnType<typeof setInterval> | null } }
            >;
          };
          const active = [...internal.activeRuns.values()][0];
          capturedTurnCtx = active?.turn;
          setTimeout(() => ac.abort(), 90);
        }
      },
    });
    const abortRes = await abortTurnPromise;
    expect(abortRes.stopReason).toBe("cancelled");
    expect(capturedTurnCtx).toBeDefined();
    expect(capturedTurnCtx?.bgHeartbeatTimer).toBeNull();
    const abortInternal = abortAdapter as unknown as { activeRuns: Map<string, unknown> };
    expect(abortInternal.activeRuns.size).toBe(0);
  });
});
