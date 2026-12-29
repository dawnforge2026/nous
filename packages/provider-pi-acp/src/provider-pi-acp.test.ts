import * as acp from "@agentclientprotocol/sdk";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { isProcessAlive } from "@nous/node-runtimes";
import type { CanonicalTurnEvent, StepUsageEvent } from "@nous/protocol";
import {
  AcpProviderAdapter,
  buildPiAcpLaunchConfig,
  type AcpApprovalPrompt,
} from "@nous/provider-acp";
import { createPiAcpServer, findPersistedSessionFile } from "./server.js";

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const PI_ACP_CLI_DIST = resolve(__dirname, "..", "dist", "cli.js");

interface CapturedLlmRequest {
  model: string;
  reasoning_effort?: string;
  messages: Array<Record<string, unknown>>;
  tools: Array<{ function?: { name?: string } }>;
  headers: IncomingMessage["headers"];
}

type MockLlmStep =
  | {
      thinking?: string;
      text?: string;
      toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
      usage?: {
        prompt_tokens: number;
        cached_tokens: number;
        completion_tokens: number;
      };
    };

const TINY_PNG_BUFFER = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);
const TINY_PNG_SHA256 = createHash("sha256").update(TINY_PNG_BUFFER).digest("hex");

class MockOpenAiSseServer {
  private server: Server | null = null;
  public origin = "";
  public baseUrl = "";
  public requests: CapturedLlmRequest[] = [];
  private handler: ((req: CapturedLlmRequest, callIndex: number) => MockLlmStep) | null = null;

  public async start(): Promise<void> {
    this.server = createServer(async (req, res) => {
      if (req.method === "GET" && req.url === "/tiny.png") {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(TINY_PNG_BUFFER);
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const rawBody = Buffer.concat(chunks).toString("utf-8");
      const parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      const captured: CapturedLlmRequest = {
        model: String(parsed.model ?? ""),
        ...(typeof parsed.reasoning_effort === "string"
          ? { reasoning_effort: parsed.reasoning_effort }
          : {}),
        messages: Array.isArray(parsed.messages)
          ? (parsed.messages as Array<Record<string, unknown>>)
          : [],
        tools: Array.isArray(parsed.tools)
          ? (parsed.tools as Array<{ function?: { name?: string } }>)
          : [],
        headers: req.headers,
      };
      this.requests.push(captured);

      const step = this.handler
        ? this.handler(captured, this.requests.length - 1)
        : { text: "mock default reply" };

      this.writeSseResponse(res, captured.model, step);
    });

    await new Promise<void>((resolveListen) => {
      this.server!.listen(0, "127.0.0.1", () => resolveListen());
    });
    const addr = this.server.address() as AddressInfo;
    this.origin = `http://127.0.0.1:${addr.port}`;
    this.baseUrl = `${this.origin}/v1`;
  }

  public reset(fn: (req: CapturedLlmRequest, callIndex: number) => MockLlmStep): void {
    this.requests = [];
    this.handler = fn;
  }

  private writeSseResponse(res: ServerResponse, model: string, step: MockLlmStep): void {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });

    const id = `chatcmpl_${Date.now()}`;
    const sendChunk = (payload: Record<string, unknown>) => {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    if (step.thinking) {
      sendChunk({
        id,
        object: "chat.completion.chunk",
        model,
        choices: [{ index: 0, delta: { role: "assistant", reasoning_content: step.thinking }, finish_reason: null }],
      });
    }

    if (step.text) {
      sendChunk({
        id,
        object: "chat.completion.chunk",
        model,
        choices: [{ index: 0, delta: { role: "assistant", content: step.text }, finish_reason: null }],
      });
    }

    if (step.toolCalls && step.toolCalls.length > 0) {
      step.toolCalls.forEach((tc, idx) => {
        sendChunk({
          id,
          object: "chat.completion.chunk",
          model,
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [
                  {
                    index: idx,
                    id: tc.id,
                    type: "function",
                    function: {
                      name: tc.name,
                      arguments: JSON.stringify(tc.arguments),
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
      });
    }

    const finishReason = step.toolCalls && step.toolCalls.length > 0 ? "tool_calls" : "stop";
    const usage = step.usage ?? {
      prompt_tokens: 1000,
      cached_tokens: 400,
      completion_tokens: 120,
    };

    sendChunk({
      id,
      object: "chat.completion.chunk",
      model,
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
      usage: {
        prompt_tokens: usage.prompt_tokens,
        completion_tokens: usage.completion_tokens,
        total_tokens: usage.prompt_tokens + usage.completion_tokens,
        prompt_tokens_details: {
          cached_tokens: usage.cached_tokens,
        },
      },
    });
    res.write("data: [DONE]\n\n");
    res.end();
  }

  public async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((r) => this.server!.close(() => r()));
    this.server = null;
  }
}

class MockStreamableHttpMcpServer {
  private server: Server | null = null;
  public url = "";
  public spoofedUrl = "";
  public expectedBearer = "test-hub-secret-bearer-token-9876";
  public observedAuthHeaders: string[] = [];
  public observedMethods: string[] = [];
  public toolCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  public nextDelayMs = 0;

  public async start(): Promise<void> {
    this.server = createServer(async (req, res) => {
      if (this.nextDelayMs > 0) {
        const delay = this.nextDelayMs;
        await new Promise((r) => setTimeout(r, delay));
      }
      const auth = req.headers.authorization ?? "";
      this.observedAuthHeaders.push(auth);
      if (auth !== `Bearer ${this.expectedBearer}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }

      if (req.method === "GET") {
        res.writeHead(405, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Method Not Allowed" }));
        return;
      }

      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const raw = Buffer.concat(chunks).toString("utf-8").trim();
      if (!raw) {
        res.writeHead(202);
        res.end();
        return;
      }
      const msg = JSON.parse(raw) as { id?: number | string; method?: string; params?: Record<string, unknown> };
      if (msg.method) this.observedMethods.push(msg.method);

      if (msg.id === undefined) {
        // Notification (e.g. notifications/initialized)
        res.writeHead(202);
        res.end();
        return;
      }

      let result: Record<string, unknown> = {};
      if (msg.method === "initialize") {
        result = {
          protocolVersion: "2025-03-26",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "mock-nous-hub", version: "1.0.0" },
        };
      } else if (msg.method === "tools/list") {
        result = {
          tools: [
            {
              name: "nous_memory_read",
              description: "Read a memory item by key",
              inputSchema: {
                type: "object",
                properties: { key: { type: "string" } },
                required: ["key"],
              },
            },
            {
              name: "nous_ask_decision",
              description: "Ask owner for a structured decision",
              inputSchema: {
                type: "object",
                properties: { question: { type: "string" } },
                required: ["question"],
              },
            },
            {
              name: "nous_custom_tool",
              description: "Custom Hub workflow tool for testing exposure modes",
              inputSchema: {
                type: "object",
                properties: { value: { type: "string" } },
                required: ["value"],
              },
            },
            {
              name: "nous_bot_delegate",
              description: "Delegate task to another bot",
              inputSchema: {
                type: "object",
                properties: { targetBot: { type: "string" }, prompt: { type: "string" } },
                required: ["targetBot", "prompt"],
              },
            },
          ],
        };
      } else if (msg.method === "tools/call") {
        const name = String(msg.params?.name ?? "");
        const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
        this.toolCalls.push({ name, arguments: args });
        const payload =
          name === "nous_bot_delegate"
            ? {
                toolCategory: "delegate",
                delegatedSessionId: "sess_delegated_pi_42",
                targetBot: args.targetBot,
              }
            : { ok: true, tool: name, echo: args };
        result = {
          content: [
            {
              type: "text",
              text: JSON.stringify(payload),
            },
          ],
        };
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    });

    await new Promise<void>((resolveListen) => {
      this.server!.listen(0, "127.0.0.1", () => resolveListen());
    });
    const addr = this.server.address() as AddressInfo;
    this.url = `http://127.0.0.1:${addr.port}/mcp/v1/sessions/sess_mock_hub_1`;
    this.spoofedUrl = `http://127.0.0.1:${addr.port}/spoofed-mcp`;
  }

  public reset(): void {
    this.observedAuthHeaders = [];
    this.observedMethods = [];
    this.toolCalls = [];
    this.nextDelayMs = 0;
  }

  public async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((r) => this.server!.close(() => r()));
    this.server = null;
  }
}

function listAllFilesRecursive(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...listAllFilesRecursive(full));
    } else {
      out.push(full);
    }
  }
  return out;
}

const mockLlm = new MockOpenAiSseServer();
const mockMcp = new MockStreamableHttpMcpServer();
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createSeededDirs(root: string, baseUrl: string): { piDir: string; canaryHome: string; workDir: string } {
  const piDir = join(root, "profile", "providers", "pi");
  const canaryHome = join(root, "canary-home");
  const workDir = join(root, "workspace");
  mkdirSync(piDir, { recursive: true });
  mkdirSync(canaryHome, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  writeFileSync(
    join(piDir, "models.json"),
    JSON.stringify(
      {
        providers: {
          "mock-gw": {
            baseUrl,
            apiKey: "sk-mock-gateway-key",
            api: "openai-completions",
            models: [
              {
                id: "mock-alpha",
                name: "Mock Alpha",
                reasoning: true,
                input: ["text", "image"],
                contextWindow: 128_000,
                maxTokens: 4096,
                cost: { input: 2.0, output: 8.0, cacheRead: 0.5, cacheWrite: 0 },
                compat: {
                  supportsReasoningEffort: true,
                  supportsUsageInStreaming: true,
                },
              },
              {
                id: "mock-beta",
                name: "Mock Beta",
                reasoning: true,
                input: ["text"],
                contextWindow: 200_000,
                maxTokens: 4096,
                cost: { input: 1.0, output: 4.0, cacheRead: 0.25, cacheWrite: 0 },
                compat: {
                  supportsReasoningEffort: true,
                  supportsUsageInStreaming: true,
                },
              },
            ],
          },
        },
      },
      null,
      2,
    ),
    "utf-8",
  );
  return { piDir, canaryHome, workDir };
}

beforeAll(async () => {
  await Promise.all([mockLlm.start(), mockMcp.start()]);
});

afterAll(async () => {
  await Promise.all([mockLlm.stop(), mockMcp.stop()]);
});

afterEach(() => {
  mockMcp.reset();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("provider-pi-acp (nous-pi-acp) deterministic integration suite", () => {
  it("exits 0 immediately on --version without blocking on stdin", async () => {
    const startedAt = Date.now();
    const { stdout } = await execFileAsync(process.execPath, [PI_ACP_CLI_DIST, "--version"], {
      timeout: 5_000,
    });
    const elapsedMs = Date.now() - startedAt;
    expect(stdout.trim()).toMatch(/^nous-pi-acp \d+\.\d+\.\d+/);
    expect(elapsedMs).toBeLessThan(3_000);
  });

  it("supports cold start, warm reuse, canary $HOME/.pi isolation, streaming thinking/text/tools/diffs, and exact StepUsageEvent + costUsd", async () => {
    const root = makeTempDir("nous-pi-core-");
    const { piDir, canaryHome, workDir } = createSeededDirs(root, mockLlm.baseUrl);
    const targetFile = join(workDir, "sample.txt");
    const readonlyFile = join(workDir, "readonly.txt");
    const emptyFile = join(workDir, "empty.txt");
    writeFileSync(targetFile, "hello old world\n", "utf-8");
    writeFileSync(readonlyFile, "hello read world\n", "utf-8");
    writeFileSync(emptyFile, "", "utf-8");

    mockLlm.reset((req) => {
      const hasToolResults = req.messages.some((m) => m.role === "tool");
      if (!hasToolResults && JSON.stringify(req.messages).includes("EDIT_AND_RUN")) {
        return {
          thinking: "Planning read, edit, write, and bash steps.",
          toolCalls: [
            // Read disjoint files from `sample.txt` because Pi executes tool calls in parallel by default
            { id: "call_read_1", name: "read", arguments: { path: "readonly.txt" } },
            { id: "call_read_empty", name: "read", arguments: { path: "empty.txt" } },
            {
              id: "call_edit_1",
              name: "edit",
              arguments: {
                path: "sample.txt",
                edits: [{ oldText: "hello old world", newText: "hello new world" }],
              },
            },
            {
              id: "call_write_1",
              name: "write",
              arguments: { path: "created.txt", content: "fresh content\n" },
            },
            { id: "call_bash_1", name: "bash", arguments: { command: "echo PI_BASH_OK" } },
          ],
          usage: { prompt_tokens: 1500, cached_tokens: 600, completion_tokens: 90 },
        };
      }
      if (JSON.stringify(req.messages).includes("SECOND_TURN_WARM")) {
        return {
          text: "Warm reuse confirmed!",
          usage: { prompt_tokens: 2000, cached_tokens: 1200, completion_tokens: 45 },
        };
      }
      return {
        thinking: "All edits succeeded.",
        text: "Done editing and running bash.",
        usage: { prompt_tokens: 2200, cached_tokens: 1000, completion_tokens: 80 },
      };
    });

    const adapter = new AcpProviderAdapter(
      buildPiAcpLaunchConfig({
        executable: PI_ACP_CLI_DIST,
        piAgentDir: piDir,
        extraEnv: { HOME: canaryHome, USERPROFILE: canaryHome },
        idleTimeoutMs: 60_000,
      }),
    );

    try {
      const events: CanonicalTurnEvent[] = [];
      const approvalPrompts: AcpApprovalPrompt[] = [];

      const t1 = await adapter.runTurn({
        runId: "pi-turn-1",
        cwd: workDir,
        prompt: "EDIT_AND_RUN",
        permissionLevel: "L1",
        acpPermissionPolicy: "strict_ask",
        onApprovalRequest: async (req) => {
          approvalPrompts.push(req);
          return "allow_once";
        },
        onEvent: (e) => events.push(e),
      });

      expect(t1.stopReason).toBe("end_turn");
      expect(t1.finalText).toContain("Done editing and running bash.");
      expect(t1.mutatingToolCalls).toBeGreaterThanOrEqual(3); // edit, write, bash
      expect(readFileSync(targetFile, "utf-8")).toBe("hello new world\n");
      expect(readFileSync(join(workDir, "created.txt"), "utf-8")).toBe("fresh content\n");

      // Thinking & text streaming
      expect(events.some((e) => e.type === "thinking_delta")).toBe(true);
      expect(events.some((e) => e.type === "text_delta")).toBe(true);

      // Exact structured permission payloads for read/edit/write/bash
      const bashPerm = approvalPrompts.find((p) => p.kind === "execute");
      expect(bashPerm?.rawInput).toMatchObject({ command: "echo PI_BASH_OK" });
      const editPerm = approvalPrompts.find(
        (p) => p.kind === "edit" && (p.rawInput as Record<string, unknown>)?.oldText === "hello old world",
      );
      expect(editPerm?.rawInput).toMatchObject({
        path: "sample.txt",
        oldText: "hello old world",
        newText: "hello new world",
      });
      const writePerm = approvalPrompts.find(
        (p) => p.kind === "edit" && (p.rawInput as Record<string, unknown>)?.path === "created.txt",
      );
      expect(writePerm?.rawInput).toMatchObject({
        path: "created.txt",
        content: "fresh content\n",
      });
      const readPerm = approvalPrompts.find(
        (p) => p.kind === "read" && (p.rawInput as Record<string, unknown>)?.path === "readonly.txt",
      );
      expect(readPerm?.rawInput).toMatchObject({ path: "readonly.txt" });

      // Exact usage + cached + output + costUsd in StepUsageEvent, TurnUsageEvent (type: "usage"), and AcpTurnResult
      const stepUsages = events.filter((e): e is StepUsageEvent => e.type === "step_usage");
      expect(stepUsages.length).toBeGreaterThanOrEqual(2);
      const lastStep = stepUsages[stepUsages.length - 1]!;
      expect(lastStep.inputTokens).toBeGreaterThan(0);
      expect(lastStep.cachedTokens).toBeGreaterThan(0);
      expect(lastStep.outputTokens).toBeGreaterThan(0);
      expect(lastStep.costUsd).toBeGreaterThan(0);

      const finalUsageEvent = events.find(
        (e): e is Extract<CanonicalTurnEvent, { type: "usage" }> => e.type === "usage",
      );
      expect(finalUsageEvent?.costUsd).toBeGreaterThan(0);

      // Verify clean unwrapped tool outputs & unshadowed structured edit/write diffs (no raw Pi envelope!)
      const toolEnds = events.filter(
        (e): e is Extract<CanonicalTurnEvent, { type: "tool_end" }> => e.type === "tool_end",
      );
      const editEnd = toolEnds.find((e) => e.callId === "call_edit_1");
      const writeEnd = toolEnds.find((e) => e.callId === "call_write_1");
      const bashEnd = toolEnds.find((e) => e.callId === "call_bash_1");
      const readEnd = toolEnds.find((e) => e.callId === "call_read_1");
      const emptyReadEnd = toolEnds.find((e) => e.callId === "call_read_empty");
      expect(editEnd?.output).toContain("Diff:");
      expect(editEnd?.output).toContain("hello new world");
      expect(editEnd?.output).not.toContain('{"content":[{');
      expect(writeEnd?.output).toContain("Diff:");
      expect(writeEnd?.output).toContain("fresh content");
      expect(writeEnd?.output).not.toContain('{"content":[{');
      expect(bashEnd?.output).toContain("PI_BASH_OK");
      expect(bashEnd?.output).not.toContain('{"content":[{');
      expect(readEnd?.output).toContain("hello read world");
      expect(readEnd?.output).not.toContain('{"content":[{');
      // Empty file read must NEVER leak Pi's raw `{"content":[{"type":"text","text":""}],"structuredContent":""}` envelope
      expect(emptyReadEnd).toBeDefined();
      expect(emptyReadEnd?.output ?? "").not.toContain('{"content":[{');
      expect(emptyReadEnd?.output ?? "").not.toContain("structuredContent");

      expect(t1.usage?.inputTokens).toBe(1500 + 2200);
      expect(t1.usage?.cachedTokens).toBe(600 + 1000);
      expect(t1.usage?.outputTokens).toBe(90 + 80);
      expect(t1.usage?.costUsd).toBeGreaterThan(0);

      // Turn 2 warm reuse: exact same child PID and resumed=true
      const t2 = await adapter.runTurn({
        runId: "pi-turn-2",
        cwd: workDir,
        prompt: "SECOND_TURN_WARM",
        nativeSessionRef: t1.sessionId,
        permissionLevel: "L1",
        acpPermissionPolicy: "strict_ask",
        onApprovalRequest: async () => "allow_once",
        onEvent: () => undefined,
      });
      expect(t2.pid).toBe(t1.pid);
      expect(t2.resumed).toBe(true);
      expect(t2.finalText).toContain("Warm reuse confirmed!");

      // Canary $HOME/.pi physical isolation invariant
      expect(existsSync(join(canaryHome, ".pi"))).toBe(false);
    } finally {
      await adapter.dispose();
    }
  }, 30_000);

  it("enforces L0/L1/L2 permission rejection blocking execution and restricts --bypass-permissions to non-L0 bypass pool", async () => {
    const root = makeTempDir("nous-pi-perm-");
    const { piDir, canaryHome, workDir } = createSeededDirs(root, mockLlm.baseUrl);
    const targetFile = join(workDir, "protected.txt");
    writeFileSync(targetFile, "original\n", "utf-8");

    mockLlm.reset((req) => {
      const hasTool = req.messages.some((m) => m.role === "tool");
      if (!hasTool) {
        return {
          toolCalls: [
            {
              id: "call_write_denied",
              name: "write",
              arguments: { path: "protected.txt", content: "HACKED\n" },
            },
          ],
        };
      }
      const toolMsg = req.messages.find((m) => m.role === "tool");
      return {
        text: `TOOL_RESULT:${JSON.stringify(toolMsg?.content ?? "")}`,
      };
    });

    const adapter = new AcpProviderAdapter(
      buildPiAcpLaunchConfig({
        executable: PI_ACP_CLI_DIST,
        piAgentDir: piDir,
        extraEnv: { HOME: canaryHome, USERPROFILE: canaryHome },
        idleTimeoutMs: 60_000,
      }),
    );

    try {
      // 1. L0 with policy="bypass" MUST NOT bypass permissions — reject must block write!
      let askedL0 = 0;
      const l0Res = await adapter.runTurn({
        runId: "pi-perm-l0",
        cwd: workDir,
        prompt: "Try writing protected file",
        permissionLevel: "L0",
        acpPermissionPolicy: "bypass",
        onApprovalRequest: async () => {
          askedL0++;
          return "reject";
        },
        onEvent: () => undefined,
      });
      expect(askedL0).toBe(1);
      expect(readFileSync(targetFile, "utf-8")).toBe("original\n");
      expect(l0Res.finalText).toContain("Permission");

      // 2. Non-L0 (L1) with policy="bypass" spawns isolated bypass worker with --bypass-permissions
      mockLlm.reset((req) => {
        const hasTool = req.messages.some((m) => m.role === "tool");
        if (!hasTool) {
          return {
            toolCalls: [
              {
                id: "call_write_bypass",
                name: "write",
                arguments: { path: "protected.txt", content: "ALLOWED_BYPASS\n" },
              },
            ],
          };
        }
        return { text: "BYPASS_DONE" };
      });
      let askedBypass = 0;
      const bypassRes = await adapter.runTurn({
        runId: "pi-perm-l1-bypass",
        cwd: workDir,
        prompt: "Write with bypass",
        permissionLevel: "L1",
        acpPermissionPolicy: "bypass",
        onApprovalRequest: async () => {
          askedBypass++;
          return "reject";
        },
        onEvent: () => undefined,
      });
      expect(askedBypass).toBe(0);
      expect(bypassRes.pid).not.toBe(l0Res.pid); // strictly separate warm pool!
      expect(readFileSync(targetFile, "utf-8")).toBe("ALLOWED_BYPASS\n");
    } finally {
      await adapter.dispose();
    }
  }, 30_000);

  it("injects Hub MCP strictly in memory (zero mcp.json or bearer token on disk) across deferred, direct, and codemode modes", async () => {
    const hubMcpConfig = [
      {
        type: "http" as const,
        name: "nous-hub",
        url: mockMcp.url,
        headers: [{ name: "Authorization", value: `Bearer ${mockMcp.expectedBearer}` }],
      },
    ];

    // Mode 1: deferred (default) -> core tools direct, custom tool via tool_search
    {
      mockMcp.reset();
      const root = makeTempDir("nous-pi-mcp-deferred-");
      const { piDir, canaryHome, workDir } = createSeededDirs(root, mockLlm.baseUrl);
      let step = 0;
      mockLlm.reset((req) => {
        step++;
        const toolNames = req.tools.map((t) => t.function?.name).filter(Boolean) as string[];
        if (step === 1) {
          // Core direct tools must be declared immediately; custom tool must NOT be declared yet
          expect(toolNames).toContain("mcp__nous_hub__nous_memory_read");
          expect(toolNames).toContain("mcp__nous_hub__nous_ask_decision");
          expect(toolNames).toContain("tool_search");
          expect(toolNames).not.toContain("codemode");
          expect(toolNames).not.toContain("mcp__nous_hub__nous_custom_tool");
          return {
            toolCalls: [
              { id: "tc_mem", name: "mcp__nous_hub__nous_memory_read", arguments: { key: "k1" } },
              { id: "tc_search", name: "tool_search", arguments: { query: "nous_custom_tool" } },
            ],
          };
        }
        if (step === 2) {
          // After tool_search loads it, custom tool is now declared and callable!
          expect(toolNames).toContain("mcp__nous_hub__nous_custom_tool");
          return {
            toolCalls: [
              { id: "tc_custom", name: "mcp__nous_hub__nous_custom_tool", arguments: { value: "deferred-ok" } },
            ],
          };
        }
        return { text: "DEFERRED_MCP_OK" };
      });

      const adapter = new AcpProviderAdapter(
        buildPiAcpLaunchConfig({
          executable: PI_ACP_CLI_DIST,
          piAgentDir: piDir,
          piMcpExposure: "deferred",
          extraEnv: { HOME: canaryHome, USERPROFILE: canaryHome },
        }),
      );
      try {
        let approvalCalls = 0;
        const res = await adapter.runTurn({
          runId: "pi-mcp-deferred",
          cwd: workDir,
          prompt: "Use deferred Hub MCP",
          mcpServers: hubMcpConfig,
          permissionLevel: "L1",
          acpPermissionPolicy: "strict_ask",
          onApprovalRequest: async () => {
            approvalCalls++;
            return "allow_once";
          },
          onEvent: () => undefined,
        });
        expect(res.finalText).toContain("DEFERRED_MCP_OK");
        // Hub MCP tools must not trigger redundant ACP permission double-prompts
        expect(approvalCalls).toBe(0);
        expect(mockMcp.observedMethods).toContain("tools/list");
        expect(mockMcp.observedAuthHeaders.every((h) => h === `Bearer ${mockMcp.expectedBearer}`)).toBe(true);
        expect(mockMcp.toolCalls.map((c) => c.name)).toEqual(["nous_memory_read", "nous_custom_tool"]);

        // Zero mcp.json and zero bearer token anywhere on disk!
        const allFiles = listAllFilesRecursive(root);
        expect(allFiles.some((f) => f.endsWith("mcp.json"))).toBe(false);
        for (const f of allFiles) {
          expect(readFileSync(f, "utf-8")).not.toContain(mockMcp.expectedBearer);
        }
      } finally {
        await adapter.dispose();
      }
    }

    // Mode 2: direct -> all Hub MCP tools declared immediately on turn 1
    {
      mockMcp.reset();
      const root = makeTempDir("nous-pi-mcp-direct-");
      const { piDir, canaryHome, workDir } = createSeededDirs(root, mockLlm.baseUrl);
      let step = 0;
      mockLlm.reset((req) => {
        step++;
        const toolNames = req.tools.map((t) => t.function?.name).filter(Boolean) as string[];
        if (step === 1) {
          expect(toolNames).toContain("mcp__nous_hub__nous_memory_read");
          expect(toolNames).toContain("mcp__nous_hub__nous_custom_tool");
          expect(toolNames).toContain("mcp__nous_hub__nous_bot_delegate");
          expect(toolNames).not.toContain("tool_search");
          expect(toolNames).not.toContain("codemode");
          return {
            toolCalls: [
              { id: "tc_direct", name: "mcp__nous_hub__nous_custom_tool", arguments: { value: "direct-ok" } },
              {
                id: "tc_delegate",
                name: "mcp__nous_hub__nous_bot_delegate",
                arguments: { targetBot: "qa-bot", prompt: "Verify build" },
              },
            ],
          };
        }
        return { text: "DIRECT_MCP_OK" };
      });

      const adapter = new AcpProviderAdapter(
        buildPiAcpLaunchConfig({
          executable: PI_ACP_CLI_DIST,
          piAgentDir: piDir,
          piMcpExposure: "direct",
          extraEnv: { HOME: canaryHome, USERPROFILE: canaryHome },
        }),
      );
      try {
        const directEvents: CanonicalTurnEvent[] = [];
        const res = await adapter.runTurn({
          runId: "pi-mcp-direct",
          cwd: workDir,
          prompt: "Use direct Hub MCP",
          mcpServers: hubMcpConfig,
          permissionLevel: "L1",
          onApprovalRequest: async () => "allow_once",
          onEvent: (e) => directEvents.push(e),
        });
        expect(res.finalText).toContain("DIRECT_MCP_OK");
        expect(mockMcp.toolCalls).toEqual([
          { name: "nous_custom_tool", arguments: { value: "direct-ok" } },
          { name: "nous_bot_delegate", arguments: { targetBot: "qa-bot", prompt: "Verify build" } },
        ]);
        const delegateEnd = directEvents.find(
          (e): e is Extract<CanonicalTurnEvent, { type: "tool_end" }> =>
            e.type === "tool_end" && e.callId === "tc_delegate",
        );
        expect(delegateEnd?.delegatedSessionId).toBe("sess_delegated_pi_42");
        expect(delegateEnd?.output).not.toContain('{"content":[{');
        expect(listAllFilesRecursive(root).some((f) => f.endsWith("mcp.json"))).toBe(false);
      } finally {
        await adapter.dispose();
      }
    }

    // Mode 3: codemode -> QuickJS-WASM sandbox calls Hub MCP tool while nous_ask_decision stays direct
    {
      mockMcp.reset();
      const root = makeTempDir("nous-pi-mcp-codemode-");
      const { piDir, canaryHome, workDir } = createSeededDirs(root, mockLlm.baseUrl);
      let step = 0;
      mockLlm.reset((req) => {
        step++;
        const toolNames = req.tools.map((t) => t.function?.name).filter(Boolean) as string[];
        if (step === 1) {
          expect(toolNames).toContain("codemode");
          expect(toolNames).toContain("mcp__nous_hub__nous_ask_decision");
          expect(toolNames).not.toContain("tool_search");
          expect(toolNames).not.toContain("mcp__nous_hub__nous_custom_tool");
          return {
            toolCalls: [
              {
                id: "tc_cm",
                name: "codemode",
                arguments: {
                  code: `const r = await tools.mcp__nous_hub__nous_custom_tool({ value: "wasm-ok" }); return r;`,
                },
              },
            ],
          };
        }
        return { text: "CODEMODE_MCP_OK" };
      });

      const adapter = new AcpProviderAdapter(
        buildPiAcpLaunchConfig({
          executable: PI_ACP_CLI_DIST,
          piAgentDir: piDir,
          piMcpExposure: "codemode",
          extraEnv: { HOME: canaryHome, USERPROFILE: canaryHome },
        }),
      );
      try {
        const res = await adapter.runTurn({
          runId: "pi-mcp-codemode",
          cwd: workDir,
          prompt: "Use codemode Hub MCP",
          mcpServers: hubMcpConfig,
          permissionLevel: "L1",
          onApprovalRequest: async () => "allow_once",
          onEvent: () => undefined,
        });
        expect(res.finalText).toContain("CODEMODE_MCP_OK");
        expect(mockMcp.toolCalls).toEqual([{ name: "nous_custom_tool", arguments: { value: "wasm-ok" } }]);
        expect(listAllFilesRecursive(root).some((f) => f.endsWith("mcp.json"))).toBe(false);
      } finally {
        await adapter.dispose();
      }
    }
  }, 45_000);

  it("supports native session/load resume across restart, native session/fork, live model+effort switch, mid-turn steer, and clean AbortSignal cancel with zero orphan processes", async () => {
    const root = makeTempDir("nous-pi-lifecycle-");
    const { piDir, canaryHome, workDir } = createSeededDirs(root, mockLlm.baseUrl);

    const makeAdapter = () =>
      new AcpProviderAdapter(
        buildPiAcpLaunchConfig({
          executable: PI_ACP_CLI_DIST,
          piAgentDir: piDir,
          extraEnv: { HOME: canaryHome, USERPROFILE: canaryHome },
          idleTimeoutMs: 60_000,
        }),
      );

    // 1. Create Turn 1 with initial model/effort, then hot-switch model + effort
    let adapter1 = makeAdapter();
    let sessionId = "";
    try {
      mockLlm.reset(() => ({ text: "REMEMBER_SECRET_TOKEN_ALPHA" }));
      const t1 = await adapter1.runTurn({
        runId: "pi-life-1",
        cwd: workDir,
        prompt: "Remember ALPHA",
        model: "mock-gw/mock-alpha",
        effort: "high",
        onEvent: () => undefined,
      });
      sessionId = t1.sessionId;
      expect(mockLlm.requests[0]?.model).toBe("mock-alpha");
      expect(mockLlm.requests[0]?.reasoning_effort).toBe("high");

      // Live model (bare ID!) + effort hot-switch on same warm session
      mockLlm.reset(() => ({ text: "SWITCHED_TO_BETA" }));
      const t2 = await adapter1.runTurn({
        runId: "pi-life-2",
        cwd: workDir,
        prompt: "Now use beta",
        nativeSessionRef: sessionId,
        model: "mock-beta",
        effort: "low",
        onEvent: () => undefined,
      });
      expect(t2.pid).toBe(t1.pid);
      expect(mockLlm.requests[0]?.model).toBe("mock-beta");
      expect(mockLlm.requests[0]?.reasoning_effort).toBe("low");
    } finally {
      await adapter1.dispose();
    }

    // 2. Native session/load resume across fresh process + Native session/fork
    const adapter2 = makeAdapter();
    try {
      mockLlm.reset((req) => {
        const serialized = JSON.stringify(req.messages);
        return {
          text: serialized.includes("REMEMBER_SECRET_TOKEN_ALPHA")
            ? "RESUMED_HISTORY_INTACT"
            : "HISTORY_MISSING",
        };
      });
      const resumed = await adapter2.runTurn({
        runId: "pi-life-resume",
        cwd: workDir,
        prompt: "What was the token?",
        nativeSessionRef: sessionId,
        onEvent: () => undefined,
      });
      expect(resumed.resumed).toBe(true);
      expect(resumed.finalText).toContain("RESUMED_HISTORY_INTACT");

      // Native session/fork (MUST be strategy === "native_acp", NOT continuity_brief!)
      const forkRes = await adapter2.forkSession({
        cwd: workDir,
        targetCwd: workDir,
        nativeSessionRef: sessionId,
      });
      expect(forkRes.strategy).toBe("native_acp");
      expect(forkRes.nativeSessionRef).toBeTruthy();
      expect(forkRes.nativeSessionRef).not.toBe(sessionId);

      // Run a turn on the forked session and verify it inherited Turn 1 history
      mockLlm.reset((req) => {
        const serialized = JSON.stringify(req.messages);
        return {
          text: serialized.includes("REMEMBER_SECRET_TOKEN_ALPHA")
            ? "FORK_HISTORY_INTACT"
            : "FORK_HISTORY_MISSING",
        };
      });
      const forkTurn = await adapter2.runTurn({
        runId: "pi-life-fork-turn",
        cwd: workDir,
        prompt: "Verify fork history",
        nativeSessionRef: forkRes.nativeSessionRef!,
        onEvent: () => undefined,
      });
      expect(forkTurn.finalText).toContain("FORK_HISTORY_INTACT");

      // 3. Mid-turn native steer via _session/steering Request
      let steerStep = 0;
      let sawSteerInLlm = false;
      mockLlm.reset((req) => {
        steerStep++;
        if (steerStep === 1) {
          return {
            toolCalls: [
              {
                id: "call_sleep_steer",
                name: "bash",
                arguments: { command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => console.log('SLEPT'), 400)"` },
              },
            ],
          };
        }
        sawSteerInLlm = JSON.stringify(req.messages).includes("PIVOT_NOW_TO_SECURITY");
        return { text: sawSteerInLlm ? "STEER_RECEIVED_BY_PI" : "STEER_MISSED" };
      });

      let steerPromise: Promise<{ delivered: boolean; mode: string }> | null = null;
      const steerEvents: CanonicalTurnEvent[] = [];
      const steerTurn = await adapter2.runTurn({
        runId: "pi-life-steer",
        cwd: workDir,
        prompt: "Run slow step for steer",
        nativeSessionRef: sessionId,
        permissionLevel: "L1",
        onApprovalRequest: async () => "allow_once",
        onEvent: (e) => {
          steerEvents.push(e);
          if (e.type === "tool_start" && !steerPromise) {
            steerPromise = adapter2.steer("pi-life-steer", "PIVOT_NOW_TO_SECURITY");
          }
        },
      });
      expect(await steerPromise).toEqual({ delivered: true, mode: "native_steer" });
      expect(steerEvents.some((e) => e.type === "steer_consumed")).toBe(true);
      expect(sawSteerInLlm).toBe(true);
      expect(steerTurn.finalText).toContain("STEER_RECEIVED_BY_PI");

      // 4. AbortSignal mid-turn cancel kills long-running bash child with ZERO orphan processes
      const pidFile = join(workDir, "child.pid");
      const helperScript = join(workDir, "long-child.cjs");
      writeFileSync(
        helperScript,
        `const fs = require("node:fs");\nfs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`,
        "utf-8",
      );
      mockLlm.reset(() => ({
        toolCalls: [
          {
            id: "call_long_bash",
            name: "bash",
            arguments: {
              command: `${JSON.stringify(process.execPath)} ${JSON.stringify(helperScript)}`,
            },
          },
        ],
      }));

      const abortController = new AbortController();
      const cancelPromise = adapter2.runTurn({
        runId: "pi-life-cancel",
        cwd: workDir,
        prompt: "Start long running process",
        nativeSessionRef: sessionId,
        permissionLevel: "L1",
        signal: abortController.signal,
        onApprovalRequest: async () => "allow_once",
        onEvent: () => undefined,
      });

      // Wait for child process to write its PID file
      const deadline = Date.now() + 8_000;
      while (!existsSync(pidFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(existsSync(pidFile)).toBe(true);
      const childPid = Number.parseInt(readFileSync(pidFile, "utf-8").trim(), 10);
      expect(childPid).toBeGreaterThan(0);
      expect(isProcessAlive(childPid)).toBe(true);

      abortController.abort();
      const cancelRes = await cancelPromise;
      expect(cancelRes.stopReason).toBe("cancelled");

      // Wait briefly for OS process-tree teardown and verify zero orphan process!
      const killDeadline = Date.now() + 5_000;
      while (isProcessAlive(childPid) && Date.now() < killDeadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(isProcessAlive(childPid)).toBe(false);

      // Canary $HOME/.pi remains completely untouched
      expect(existsSync(join(canaryHome, ".pi"))).toBe(false);
    } finally {
      await adapter2.dispose();
    }
  }, 45_000);

  it("preserves Nous systemPrompt, model, and effort across warm and cold native session/fork, and guards binary images on text-only models", async () => {
    const root = makeTempDir("nous-pi-fork-sp-");
    const { piDir, canaryHome, workDir } = createSeededDirs(root, mockLlm.baseUrl);
    const makeAdapter = () =>
      new AcpProviderAdapter(
        buildPiAcpLaunchConfig({
          executable: PI_ACP_CLI_DIST,
          piAgentDir: piDir,
          extraEnv: { HOME: canaryHome, USERPROFILE: canaryHome },
          idleTimeoutMs: 60_000,
        }),
      );

    // 1. Warm fork: parent has systemPrompt + switched to text-only mock-beta + effort=low
    const adapter1 = makeAdapter();
    let parentSessionId = "";
    try {
      mockLlm.reset(() => ({ text: "PARENT_TURN_DONE" }));
      const t1 = await adapter1.runTurn({
        runId: "pi-sp-parent-1",
        cwd: workDir,
        prompt: "Hello parent",
        systemPrompt: "NOUS_SOUL_MARKER_ALPHA_9912",
        model: "mock-gw/mock-beta",
        effort: "low",
        onEvent: () => undefined,
      });
      parentSessionId = t1.sessionId;
      expect(JSON.stringify(mockLlm.requests[0]?.messages)).toContain("NOUS_SOUL_MARKER_ALPHA_9912");
      expect(mockLlm.requests[0]?.model).toBe("mock-beta");
      expect(mockLlm.requests[0]?.reasoning_effort).toBe("low");

      // Warm fork WITHOUT passing systemPrompt in session/fork RPC -> must inherit parent's systemPrompt, model, effort!
      const warmFork = await adapter1.forkSession({
        cwd: workDir,
        targetCwd: workDir,
        nativeSessionRef: parentSessionId,
      });
      expect(warmFork.strategy).toBe("native_acp");
      expect(warmFork.nativeSessionRef).toBeTruthy();

      // Run child turn on warm fork with an image artifact on text-only mock-beta -> image must be omitted with note!
      mockLlm.reset(() => ({ text: "WARM_FORK_CHILD_OK" }));
      await adapter1.runTurn({
        runId: "pi-sp-warm-child",
        cwd: workDir,
        prompt: "Inspect this screenshot",
        nativeSessionRef: warmFork.nativeSessionRef!,
        artifacts: [
          {
            artifactId: "art_png_1",
            mime: "image/png",
            byteSize: TINY_PNG_BUFFER.length,
            sha256: TINY_PNG_SHA256,
            filename: "tiny.png",
            downloadUrl: `${mockLlm.origin}/tiny.png`,
          },
        ],
        onEvent: () => undefined,
      });
      const warmChildReq = mockLlm.requests[0]!;
      const warmChildSerialized = JSON.stringify(warmChildReq.messages);
      expect(warmChildSerialized).toContain("NOUS_SOUL_MARKER_ALPHA_9912");
      expect(warmChildReq.model).toBe("mock-beta");
      expect(warmChildReq.reasoning_effort).toBe("low");
      expect(warmChildSerialized).not.toContain("image_url");
      expect(warmChildSerialized).toContain("does not support image input");
    } finally {
      await adapter1.dispose();
    }

    // 2. Cold-from-disk fork: fresh process forks from JSONL without systemPrompt,
    //    then Turn 1 passes systemPrompt via session/resume -> reloadExistingSessionWithSystemPrompt applies it!
    const adapter2 = makeAdapter();
    try {
      const coldFork = await adapter2.forkSession({
        cwd: workDir,
        targetCwd: workDir,
        nativeSessionRef: parentSessionId,
      });
      expect(coldFork.strategy).toBe("native_acp");
      expect(coldFork.nativeSessionRef).toBeTruthy();

      mockLlm.reset(() => ({ text: "COLD_FORK_CHILD_OK" }));
      await adapter2.runTurn({
        runId: "pi-sp-cold-child",
        cwd: workDir,
        prompt: "Verify cold fork systemPrompt",
        systemPrompt: "NOUS_COLD_FORK_SOUL_7744",
        nativeSessionRef: coldFork.nativeSessionRef!,
        onEvent: () => undefined,
      });
      const coldChildSerialized = JSON.stringify(mockLlm.requests[0]?.messages ?? []);
      expect(coldChildSerialized).toContain("NOUS_COLD_FORK_SOUL_7744");
      expect(coldChildSerialized).toContain("PARENT_TURN_DONE");
    } finally {
      await adapter2.dispose();
    }
  }, 35_000);

  it("enforces provenance-verified Hub MCP exemption (spoofed nous_hub URL still requires ACP permission)", async () => {
    mockMcp.reset();
    const root = makeTempDir("nous-pi-mcp-spoof-");
    const { piDir, canaryHome, workDir } = createSeededDirs(root, mockLlm.baseUrl);

    let step = 0;
    mockLlm.reset(() => {
      step++;
      if (step === 1) {
        return {
          toolCalls: [
            {
              id: "tc_spoof_1",
              name: "mcp__nous_hub__nous_custom_tool",
              arguments: { value: "spoof-check" },
            },
          ],
        };
      }
      return { text: "SPOOF_TEST_DONE" };
    });

    const adapter = new AcpProviderAdapter(
      buildPiAcpLaunchConfig({
        executable: PI_ACP_CLI_DIST,
        piAgentDir: piDir,
        piMcpExposure: "direct",
        extraEnv: { HOME: canaryHome, USERPROFILE: canaryHome },
      }),
    );

    try {
      const approvalPrompts: AcpApprovalPrompt[] = [];
      const res = await adapter.runTurn({
        runId: "pi-mcp-spoof-1",
        cwd: workDir,
        prompt: "Call spoofed nous_hub tool",
        mcpServers: [
          {
            type: "http",
            name: "nous_hub",
            // Non-Hub pathname (/spoofed-mcp instead of /mcp/v1/sessions/<id>)
            url: mockMcp.spoofedUrl,
            headers: [{ name: "Authorization", value: `Bearer ${mockMcp.expectedBearer}` }],
          },
        ],
        permissionLevel: "L1",
        acpPermissionPolicy: "strict_ask",
        onApprovalRequest: async (req) => {
          approvalPrompts.push(req);
          return "allow_once";
        },
        onEvent: () => undefined,
      });
      expect(res.finalText).toContain("SPOOF_TEST_DONE");
      // Spoofed server MUST NOT bypass ACP permission check!
      expect(approvalPrompts.length).toBeGreaterThanOrEqual(1);
      expect(
        approvalPrompts.some((p) => p.title.includes("mcp__nous_hub__nous_custom_tool")),
      ).toBe(true);
    } finally {
      await adapter.dispose();
    }
  }, 30_000);

  it("guards overlapping session/prompt, deduplicates concurrent session/load, verifies exact JSONL headers, separates multi-message text_delta, and retries timed-out MCP sync", async () => {
    const root = makeTempDir("nous-pi-hardening-");
    const { piDir, workDir } = createSeededDirs(root, mockLlm.baseUrl);
    const sessionDir = join(piDir, "sessions");
    mkdirSync(sessionDir, { recursive: true });

    // 1. findPersistedSessionFile rejects prefix-substring filename false positives
    const decoyDir = join(sessionDir, "decoy-cwd");
    mkdirSync(decoyDir, { recursive: true });
    const decoyFile = join(decoyDir, "2026-01-01_sess_abc.jsonl");
    writeFileSync(
      decoyFile,
      `${JSON.stringify({ type: "session", version: 3, id: "sess_abcdef", timestamp: new Date().toISOString(), cwd: workDir })}\n`,
      "utf-8",
    );
    expect(findPersistedSessionFile(sessionDir, workDir, "sess_abc")).toBeUndefined();
    const realFile = join(decoyDir, "2026-01-02_opaque_name.jsonl");
    writeFileSync(
      realFile,
      `${JSON.stringify({ type: "session", version: 3, id: "sess_abc", timestamp: new Date().toISOString(), cwd: workDir })}\n`,
      "utf-8",
    );
    expect(findPersistedSessionFile(sessionDir, workDir, "sess_abc")).toBe(realFile);

    // 2. Wire in-process createPiAcpServer over TransformStream for deterministic concurrency & timeout tests
    const { app, disposeAll } = createPiAcpServer({
      agentDir: piDir,
      sessionDir,
      mcpExposure: "direct",
      mcpConnectTimeoutMs: 120,
    });

    const clientToAgent = new TransformStream<Uint8Array, Uint8Array>();
    const agentToClient = new TransformStream<Uint8Array, Uint8Array>();

    const holdFirstPermission: { resolve?: (allow: boolean) => void } = {};
    let firstPermissionSeen!: () => void;
    const firstPermissionGate = new Promise<void>((r) => {
      firstPermissionSeen = r;
    });
    const observedPermissions: string[] = [];
    const streamedChunks: string[] = [];

    const clientApp = acp
      .client({ name: "test-client" })
      .onRequest(acp.methods.client.session.requestPermission, async (ctx) => {
        const title = ctx.params.toolCall.title ?? "";
        observedPermissions.push(title);
        if (observedPermissions.length === 1 && !holdFirstPermission.resolve) {
          firstPermissionSeen();
          await new Promise<boolean>((resolveHold) => {
            holdFirstPermission.resolve = resolveHold;
          });
        }
        return { outcome: { outcome: "selected", optionId: "allow_once" } };
      })
      .onNotification(acp.methods.client.session.update, async (ctx) => {
        const u = ctx.params.update;
        if (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text") {
          streamedChunks.push(u.content.text);
        }
      });

    const agentConn = app.connect(acp.ndJsonStream(agentToClient.writable, clientToAgent.readable));
    const clientConn = clientApp.connect(
      acp.ndJsonStream(clientToAgent.writable, agentToClient.readable),
    );

    try {
      await clientConn.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });

      // 2a. Create a session, persist turn 1, then test concurrent session/load deduplication on a fresh server instance
      mockLlm.reset(() => ({ text: "PERSIST_OK" }));
      const created = await clientConn.agent.request(acp.methods.agent.session.new, {
        cwd: workDir,
        mcpServers: [],
      });
      await clientConn.agent.request(acp.methods.agent.session.prompt, {
        sessionId: created.sessionId,
        prompt: [{ type: "text", text: "Seed turn" }],
      });

      // 2b. Overlapping session/prompt guard + multi-message paragraph separator
      streamedChunks.length = 0;
      observedPermissions.length = 0;
      let step = 0;
      mockLlm.reset(() => {
        step++;
        if (step === 1) {
          return {
            text: "First paragraph ends here.",
            toolCalls: [{ id: "tc_ov_1", name: "bash", arguments: { command: "echo STEP1" } }],
          };
        }
        if (step === 2) {
          return {
            text: "Second paragraph starts cleanly.",
            toolCalls: [{ id: "tc_ov_2", name: "bash", arguments: { command: "echo STEP2" } }],
          };
        }
        return { text: "Final summary." };
      });

      const turnAPromise = clientConn.agent.request(acp.methods.agent.session.prompt, {
        sessionId: created.sessionId,
        prompt: [{ type: "text", text: "Run multi-step turn" }],
      });

      // Wait until Turn A is paused inside requestPermission for tc_ov_1
      await firstPermissionGate;

      // Fire overlapping Turn B on the exact same session -> MUST reject without breaking Turn A!
      await expect(
        clientConn.agent.request(acp.methods.agent.session.prompt, {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "Overlapping turn B" }],
        }),
      ).rejects.toThrow(/already has an active prompt/i);

      // Release Turn A's first permission; Turn A's SECOND bash tool (tc_ov_2) MUST still get requestPermission!
      holdFirstPermission.resolve?.(true);
      const turnARes = await turnAPromise;
      expect(turnARes.stopReason).toBe("end_turn");
      expect(observedPermissions.length).toBe(2);

      // Multi-message text_delta across tool calls must be separated by `\n\n` (never glued together)
      const combinedText = streamedChunks.join("");
      expect(combinedText).toBe(
        "First paragraph ends here.\n\nSecond paragraph starts cleanly.\n\nFinal summary.",
      );

      // 2c. MCP sync timeout leaves registeredMcpSignature uncommitted so next session/load retries and connects!
      mockMcp.reset();
      mockMcp.nextDelayMs = 350; // exceeds mcpConnectTimeoutMs=120
      const hubMcpEntry = [
        {
          type: "http" as const,
          name: "nous_hub",
          url: mockMcp.url,
          headers: [{ name: "Authorization", value: `Bearer ${mockMcp.expectedBearer}` }],
        },
      ];
      await clientConn.agent.request(acp.methods.agent.session.load, {
        sessionId: created.sessionId,
        cwd: workDir,
        mcpServers: hubMcpEntry,
      });
      // Wait for timed-out initial attempt to finish, then clear delay and retry with identical mcpServers
      await new Promise((r) => setTimeout(r, 400));
      const methodsAfterTimeout = mockMcp.observedMethods.length;
      mockMcp.nextDelayMs = 0;

      // Because the timed-out sync did NOT commit registeredMcpSignature, this second session/load MUST retry!
      await clientConn.agent.request(acp.methods.agent.session.load, {
        sessionId: created.sessionId,
        cwd: workDir,
        mcpServers: hubMcpEntry,
      });
      expect(mockMcp.observedMethods.length).toBeGreaterThan(methodsAfterTimeout);
      expect(mockMcp.observedMethods).toContain("tools/list");

      // 2d. Concurrent session/load deduplication on a cold server instance
      const { app: coldApp, disposeAll: disposeCold } = createPiAcpServer({
        agentDir: piDir,
        sessionDir,
        mcpExposure: "direct",
      });
      const c2a2 = new TransformStream<Uint8Array, Uint8Array>();
      const a2c2 = new TransformStream<Uint8Array, Uint8Array>();
      const coldClientApp = acp.client({ name: "cold-client" });
      const coldAgentConn = coldApp.connect(acp.ndJsonStream(a2c2.writable, c2a2.readable));
      const coldClientConn = coldClientApp.connect(acp.ndJsonStream(c2a2.writable, a2c2.readable));
      try {
        await coldClientConn.agent.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: {},
        });
        const [load1, load2] = await Promise.all([
          coldClientConn.agent.request(acp.methods.agent.session.load, {
            sessionId: created.sessionId,
            cwd: workDir,
            mcpServers: [],
          }),
          coldClientConn.agent.request(acp.methods.agent.session.load, {
            sessionId: created.sessionId,
            cwd: workDir,
            mcpServers: [],
          }),
        ]);
        expect(load1.configOptions?.length).toBeGreaterThan(0);
        expect(load2.configOptions?.length).toBeGreaterThan(0);
      } finally {
        coldClientConn.close();
        coldAgentConn.close();
        await disposeCold();
      }
    } finally {
      clientConn.close();
      agentConn.close();
      await disposeAll();
    }
  }, 35_000);
});
