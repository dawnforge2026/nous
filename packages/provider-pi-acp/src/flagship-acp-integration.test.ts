import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { isProcessAlive } from "@nous/node-runtimes";
import type { CanonicalTurnEvent } from "@nous/protocol";
import { AcpProviderAdapter, buildPiAcpLaunchConfig } from "@nous/provider-acp";
import { CANONICAL_PI_TOOL_ORDER, PI_ACP_HARNESS_PROMPT } from "./index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PI_ACP_CLI_DIST = resolve(__dirname, "..", "dist", "cli.js");

interface CapturedLlmRequest {
  model: string;
  messages: Array<Record<string, unknown>>;
  tools: Array<{ function?: { name?: string } }>;
  headers: IncomingMessage["headers"];
}

interface MockLlmStep {
  text?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
}

class MockOpenAiSseServer {
  private server: Server | null = null;
  public baseUrl = "";
  public requests: CapturedLlmRequest[] = [];
  private handler: ((req: CapturedLlmRequest, callIndex: number) => MockLlmStep) | null = null;

  public async start(): Promise<void> {
    this.server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      try {
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
      } catch {
        return;
      }
      const rawBody = Buffer.concat(chunks).toString("utf-8");
      const parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      const captured: CapturedLlmRequest = {
        model: String(parsed.model ?? ""),
        messages: Array.isArray(parsed.messages)
          ? (parsed.messages as Array<Record<string, unknown>>)
          : [],
        tools: Array.isArray(parsed.tools)
          ? (parsed.tools as Array<{ function?: { name?: string } }>)
          : [],
        headers: req.headers,
      };
      this.requests.push(captured);
      const step = this.handler ? this.handler(captured, this.requests.length - 1) : { text: "ok" };
      this.writeSse(res, captured.model, step);
    });
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", () => r()));
    const addr = this.server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${addr.port}/v1`;
  }

  public reset(fn: (req: CapturedLlmRequest, callIndex: number) => MockLlmStep): void {
    this.requests = [];
    this.handler = fn;
  }

  private writeSse(res: ServerResponse, model: string, step: MockLlmStep): void {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    const id = `chatcmpl_${Date.now()}`;
    const send = (payload: Record<string, unknown>) => {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };
    if (step.text) {
      send({
        id,
        object: "chat.completion.chunk",
        model,
        choices: [{ index: 0, delta: { role: "assistant", content: step.text }, finish_reason: null }],
      });
    }
    if (step.toolCalls?.length) {
      step.toolCalls.forEach((tc, idx) => {
        send({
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
                    function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
      });
    }
    send({
      id,
      object: "chat.completion.chunk",
      model,
      choices: [{ index: 0, delta: {}, finish_reason: step.toolCalls?.length ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 800, completion_tokens: 60, total_tokens: 860 },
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

function writeMinimalDocx(filePath: string, text: string): void {
  const xml = Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
    "utf-8",
  );
  const nameBuf = Buffer.from("word/document.xml", "utf-8");
  const comp = deflateRawSync(xml);
  const lh = Buffer.alloc(30);
  lh.writeUInt32LE(0x04034b50, 0);
  lh.writeUInt16LE(20, 4);
  lh.writeUInt16LE(8, 8);
  lh.writeUInt32LE(comp.length, 18);
  lh.writeUInt32LE(xml.length, 22);
  lh.writeUInt16LE(nameBuf.length, 26);

  const ch = Buffer.alloc(46);
  ch.writeUInt32LE(0x02014b50, 0);
  ch.writeUInt16LE(20, 4);
  ch.writeUInt16LE(20, 6);
  ch.writeUInt16LE(8, 10);
  ch.writeUInt32LE(comp.length, 20);
  ch.writeUInt32LE(xml.length, 24);
  ch.writeUInt16LE(nameBuf.length, 28);
  ch.writeUInt32LE(0, 42);

  const localTotal = lh.length + nameBuf.length + comp.length;
  const cdTotal = ch.length + nameBuf.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdTotal, 12);
  eocd.writeUInt32LE(localTotal, 16);

  writeFileSync(filePath, Buffer.concat([lh, nameBuf, comp, ch, nameBuf, eocd]));
}

describe("provider-pi-acp flagship ergonomics ACP end-to-end suite", () => {
  const mockLlm = new MockOpenAiSseServer();
  const tempDirs: string[] = [];

  function makeSandbox(prefix: string) {
    const root = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(root);
    const workDir = join(root, "work");
    const piDir = join(root, "pi-agent");
    const canaryHome = join(root, "home");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(piDir, { recursive: true });
    mkdirSync(canaryHome, { recursive: true });
    writeFileSync(
      join(piDir, "models.json"),
      JSON.stringify(
        {
          providers: {
            "mock-openai": {
              baseUrl: mockLlm.baseUrl,
              apiKey: "test-key",
              api: "openai-completions",
              models: [
                {
                  id: "mock-gpt",
                  name: "Mock GPT",
                  reasoning: true,
                  input: ["text"],
                  contextWindow: 128000,
                  maxTokens: 4096,
                },
              ],
            },
          },
        },
        null,
        2,
      ),
    );
    return { root, workDir, piDir, canaryHome };
  }

  beforeAll(async () => {
    await mockLlm.start();
  });

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      if (existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  afterAll(async () => {
    await mockLlm.stop();
  });

  it("exposes grep/find/ls + flagship tools in deterministic frozen order across normal and read-only sessions and appends harness prompt without replacing Bot SOUL", async () => {
    const { workDir, piDir, canaryHome } = makeSandbox("pi-flagship-order-");
    writeFileSync(join(workDir, "alpha.txt"), "hello flagship world\n");

    const adapter = new AcpProviderAdapter(
      buildPiAcpLaunchConfig({
        executable: PI_ACP_CLI_DIST,
        piAgentDir: piDir,
        extraEnv: { HOME: canaryHome, USERPROFILE: canaryHome },
        idleTimeoutMs: 60_000,
      }),
    );

    try {
      // Turn 1 (normal L1 session): verify tool registration order + Bot SOUL preservation + harness prompt
      mockLlm.reset(() => ({ text: "TURN1_OK" }));
      const turn1 = await adapter.runTurn({
        runId: "flagship-order-1",
        cwd: workDir,
        prompt: "Check tools",
        systemPrompt: "CUSTOM_BOT_SOUL_MARKER",
        permissionLevel: "L1",
        acpPermissionPolicy: "bypass",
        onEvent: () => undefined,
      });
      expect(turn1.finalText).toContain("TURN1_OK");
      const turn1ToolNames = mockLlm.requests[0]!.tools
        .map((t) => t.function?.name)
        .filter((n): n is string => Boolean(n));
      for (const expectedTool of [
        "read",
        "write",
        "edit",
        "edit_batch",
        "bash",
        "bash_bg",
        "task_manage",
        "grep",
        "find",
        "ls",
        "update_plan",
        "web_fetch",
        "web_search",
        "read_document",
      ]) {
        expect(turn1ToolNames).toContain(expectedTool);
      }
      // Verify canonical deterministic ordering matches CANONICAL_PI_TOOL_ORDER
      const knownIndices = turn1ToolNames
        .map((n) => CANONICAL_PI_TOOL_ORDER.indexOf(n))
        .filter((i) => i >= 0);
      expect(knownIndices).toEqual([...knownIndices].sort((a, b) => a - b));

      // Verify Bot SOUL is preserved AND operational harness prompt is appended
      const sysContent = mockLlm.requests[0]!.messages
        .filter((m) => m.role === "system" || m.role === "developer")
        .map((m) => JSON.stringify(m.content))
        .join("\n");
      expect(sysContent).toContain("CUSTOM_BOT_SOUL_MARKER");
      expect(sysContent).toContain("Operational Discipline");
      expect(PI_ACP_HARNESS_PROMPT.length).toBeGreaterThan(200);

      // Turn 2 on same session: verify exact identical tool ordering (KV cache stability)
      mockLlm.reset(() => ({ text: "TURN2_OK" }));
      await adapter.runTurn({
        runId: "flagship-order-2",
        nativeSessionRef: turn1.sessionId,
        cwd: workDir,
        prompt: "Second turn",
        permissionLevel: "L1",
        acpPermissionPolicy: "bypass",
        onEvent: () => undefined,
      });
      const turn2ToolNames = mockLlm.requests[0]!.tools
        .map((t) => t.function?.name)
        .filter((n): n is string => Boolean(n));
      expect(turn2ToolNames).toEqual(turn1ToolNames);

      // L0 (--read-only) session: exposes read/grep/find/ls/update_plan/web_fetch/web_search/read_document,
      // hides mutating tools, and still executes `ls` cleanly
      mockLlm.reset((req) => {
        const hasTool = req.messages.some((m) => m.role === "tool");
        if (!hasTool) {
          return {
            toolCalls: [{ id: "tc_ls", name: "ls", arguments: { path: "." } }],
          };
        }
        const toolMsg = req.messages.find((m) => m.role === "tool");
        return { text: `LS_OUT:${JSON.stringify(toolMsg?.content ?? "")}` };
      });
      const roTurn = await adapter.runTurn({
        runId: "flagship-ro-ls",
        cwd: workDir,
        prompt: "List directory in read-only mode",
        permissionLevel: "L0",
        acpPermissionPolicy: "bypass",
        onEvent: () => undefined,
      });
      const roToolNames = mockLlm.requests[0]!.tools
        .map((t) => t.function?.name)
        .filter((n): n is string => Boolean(n));
      expect(roToolNames).toContain("read");
      expect(roToolNames).toContain("grep");
      expect(roToolNames).toContain("find");
      expect(roToolNames).toContain("ls");
      expect(roToolNames).toContain("update_plan");
      expect(roToolNames).toContain("read_document");
      expect(roToolNames).not.toContain("write");
      expect(roToolNames).not.toContain("edit");
      expect(roToolNames).not.toContain("edit_batch");
      expect(roToolNames).not.toContain("bash");
      expect(roToolNames).not.toContain("bash_bg");
      expect(roTurn.finalText).toContain("alpha.txt");
    } finally {
      await adapter.dispose();
    }
  });

  it("executes edit_batch (atomic success with ACP diff blocks + atomic rollback), update_plan -> plan_update, read_document, and web_fetch SSRF block over ACP", async () => {
    const { workDir, piDir, canaryHome } = makeSandbox("pi-flagship-tools-");
    const targetFile = join(workDir, "app.ts");
    writeFileSync(targetFile, "const a = 1;\nconst b = 2;\nconst c = 3;\n", "utf-8");
    writeMinimalDocx(join(workDir, "brief.docx"), "DOCX_E2E_CONTENT_42");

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
      mockLlm.reset((req, callIdx) => {
        if (callIdx === 0) {
          return {
            toolCalls: [
              {
                id: "tc_plan",
                name: "update_plan",
                arguments: {
                  entries: [
                    { title: "Inspect brief", status: "done" },
                    { title: "Apply batch edits", status: "in_progress" },
                    { title: "Run checks", status: "pending" },
                  ],
                },
              },
              {
                id: "tc_doc",
                name: "read_document",
                arguments: { path: "brief.docx" },
              },
              {
                id: "tc_ssrf",
                name: "web_fetch",
                arguments: { url: "http://169.254.169.254/latest/meta-data/" },
              },
              {
                id: "tc_edit_ok",
                name: "edit_batch",
                arguments: {
                  path: "app.ts",
                  edits: [
                    { oldText: "const a = 1;", newText: "const a = 10;" },
                    { oldText: "const c = 3;", newText: "const c = 30;" },
                  ],
                },
              },
            ],
          };
        }
        if (callIdx === 1) {
          // Trigger atomic rollback on overlapping edits
          return {
            toolCalls: [
              {
                id: "tc_edit_fail",
                name: "edit_batch",
                arguments: {
                  path: "app.ts",
                  edits: [
                    { oldText: "const a = 10;\nconst b = 2;", newText: "X" },
                    { oldText: "const b = 2;\nconst c = 30;", newText: "Y" },
                  ],
                },
              },
            ],
          };
        }
        const toolResults = req.messages
          .filter((m) => m.role === "tool")
          .map((m) => String(m.content ?? ""));
        return { text: toolResults.join(" || ") };
      });

      const res = await adapter.runTurn({
        runId: "flagship-tools-e2e",
        cwd: workDir,
        prompt: "Execute flagship tools",
        permissionLevel: "L1",
        acpPermissionPolicy: "bypass",
        onEvent: (ev) => events.push(ev),
      });

      // 1. update_plan -> AcpProviderAdapter native ACP plan_update event
      const planEv = events.find((e) => e.type === "plan_update" && e.source === "acp");
      expect(planEv).toBeDefined();
      if (planEv && planEv.type === "plan_update") {
        expect(planEv.source).toBe("acp");
        expect(planEv.entries).toEqual([
          { content: "Inspect brief", status: "completed", priority: "medium" },
          { content: "Apply batch edits", status: "in_progress", priority: "medium" },
          { content: "Run checks", status: "pending", priority: "medium" },
        ]);
      }

      // 2. read_document extracted real DOCX content
      expect(res.finalText).toContain("DOCX_E2E_CONTENT_42");

      // 3. web_fetch blocked cloud metadata SSRF
      expect(res.finalText).toMatch(/SSRF blocked/i);

      // 4. edit_batch applied first call atomically (with diff blocks) and rolled back overlapping second call
      expect(readFileSync(targetFile, "utf-8")).toBe("const a = 10;\nconst b = 2;\nconst c = 30;\n");
      expect(res.finalText).toMatch(/overlap/i);

      const editEndEv = events.find(
        (e): e is Extract<CanonicalTurnEvent, { type: "tool_end" }> =>
          e.type === "tool_end" && e.callId === "tc_edit_ok",
      );
      expect(editEndEv).toBeDefined();
      expect(editEndEv?.output).toContain("Diff:");
      expect(editEndEv?.output).toContain("const a = 10;");
      expect(editEndEv?.output).toContain("const c = 30;");
    } finally {
      await adapter.dispose();
    }
  });

  it("runs bash_bg + task_manage over ACP and kills spawned background trees on session dispose with zero orphans", async () => {
    const { workDir, piDir, canaryHome } = makeSandbox("pi-flagship-bg-");
    const adapter = new AcpProviderAdapter(
      buildPiAcpLaunchConfig({
        executable: PI_ACP_CLI_DIST,
        piAgentDir: piDir,
        extraEnv: { HOME: canaryHome, USERPROFILE: canaryHome },
        idleTimeoutMs: 60_000,
      }),
    );

    let spawnedPid: number | null = null;
    try {
      mockLlm.reset((req, callIdx) => {
        if (callIdx === 0) {
          return {
            toolCalls: [
              {
                id: "tc_bg_start",
                name: "bash_bg",
                arguments: {
                  command: `"${process.execPath}" -e "process.stdout.write('BG_READY\\n'); setInterval(() => {}, 1000);"`,
                  waitMsBeforeAsync: 300,
                  isDaemon: true,
                },
              },
            ],
          };
        }
        if (callIdx === 1) {
          const toolMsg = req.messages.find((m) => m.role === "tool");
          const rawText = typeof toolMsg?.content === "string"
            ? toolMsg.content
            : JSON.stringify(toolMsg?.content ?? "");
          const match = /"taskId"\s*:\s*"([^"]+)"/.exec(rawText);
          const pidMatch = /"pid"\s*:\s*(\d+)/.exec(rawText);
          if (pidMatch?.[1]) spawnedPid = Number(pidMatch[1]);
          return {
            toolCalls: [
              {
                id: "tc_bg_status",
                name: "task_manage",
                arguments: { action: "status", taskId: match?.[1] ?? "missing" },
              },
            ],
          };
        }
        const toolMsgs = req.messages
          .filter((m) => m.role === "tool")
          .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
        return { text: toolMsgs.join(" || ") };
      });

      const res = await adapter.runTurn({
        runId: "flagship-bg-e2e",
        cwd: workDir,
        prompt: "Start background daemon and check status",
        permissionLevel: "L1",
        acpPermissionPolicy: "bypass",
        onEvent: () => undefined,
      });
      expect(res.finalText).toContain("running");
      expect(spawnedPid).toBeGreaterThan(0);
    } finally {
      await adapter.dispose();
    }

    // After adapter dispose, spawned background daemon must be dead (zero orphans!)
    if (spawnedPid) {
      expect(isProcessAlive(spawnedPid)).toBe(false);
    }
  });

  it("enforces Plan and Ask permission modes across edit_batch, bash_bg, task_manage, and update_plan", async () => {
    const { workDir, piDir, canaryHome } = makeSandbox("pi-flagship-perms-");
    const targetFile = join(workDir, "guarded.txt");
    writeFileSync(targetFile, "SAFE_CONTENT\n", "utf-8");

    const adapter = new AcpProviderAdapter(
      buildPiAcpLaunchConfig({
        executable: PI_ACP_CLI_DIST,
        piAgentDir: piDir,
        extraEnv: { HOME: canaryHome, USERPROFILE: canaryHome },
        idleTimeoutMs: 60_000,
      }),
    );

    try {
      // 1. Plan mode: allows update_plan, blocks edit_batch and mutating bash_bg
      mockLlm.reset((req, callIdx) => {
        if (callIdx === 0) {
          return {
            toolCalls: [
              {
                id: "tc_plan_ok",
                name: "update_plan",
                arguments: { steps: [{ title: "Design safely", status: "in_progress" }] },
              },
              {
                id: "tc_plan_edit_blocked",
                name: "edit_batch",
                arguments: {
                  path: "guarded.txt",
                  edits: [{ oldText: "SAFE_CONTENT", newText: "HACKED" }],
                },
              },
              {
                id: "tc_plan_bg_blocked",
                name: "bash_bg",
                arguments: { command: "rm -rf /tmp/nonexistent-x" },
              },
            ],
          };
        }
        const texts = req.messages
          .filter((m) => m.role === "tool")
          .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
        return { text: texts.join(" || ") };
      });

      const planRes = await adapter.runTurn({
        runId: "flagship-plan-mode",
        cwd: workDir,
        prompt: "Try tools in plan mode",
        permissionLevel: "L1",
        acpPermissionPolicy: "bypass",
        modeId: "plan",
        onEvent: () => undefined,
      });
      expect(readFileSync(targetFile, "utf-8")).toBe("SAFE_CONTENT\n");
      expect(planRes.finalText).toContain("Plan updated");
      expect(planRes.finalText).toMatch(/Plan mode is read-only.*edit_batch/i);
      expect(planRes.finalText).toMatch(/Plan mode is read-only.*bash_bg/i);

      // 2. Ask mode (strict_ask): prompts ACP approval for edit_batch and bash_bg and blocks on rejection
      const requestedTools: string[] = [];
      mockLlm.reset((req, callIdx) => {
        if (callIdx === 0) {
          return {
            toolCalls: [
              {
                id: "tc_ask_edit",
                name: "edit_batch",
                arguments: {
                  path: "guarded.txt",
                  edits: [{ oldText: "SAFE_CONTENT", newText: "DENIED" }],
                },
              },
              {
                id: "tc_ask_bg",
                name: "bash_bg",
                arguments: { command: `"${process.execPath}" -e "console.log(1)"` },
              },
            ],
          };
        }
        return { text: "ASK_COMPLETE" };
      });

      await adapter.runTurn({
        runId: "flagship-ask-mode",
        cwd: workDir,
        prompt: "Ask before edit_batch and bash_bg",
        permissionLevel: "L1",
        acpPermissionPolicy: "strict_ask",
        onApprovalRequest: async (prompt) => {
          requestedTools.push(prompt.title);
          return "reject";
        },
        onEvent: () => undefined,
      });
      expect(readFileSync(targetFile, "utf-8")).toBe("SAFE_CONTENT\n");
      expect(requestedTools.some((t) => /edit_batch/i.test(t))).toBe(true);
      expect(requestedTools.some((t) => /bash_bg/i.test(t))).toBe(true);
    } finally {
      await adapter.dispose();
    }
  });

  it("emits normalized ACP compaction_update telemetry when Pi native compaction runs", async () => {
    const { workDir, piDir, canaryHome } = makeSandbox("pi-flagship-compact-");
    writeFileSync(
      join(piDir, "settings.json"),
      JSON.stringify({ compaction: { enabled: true, reserveTokens: 1, keepRecentTokens: 1 } }),
      "utf-8",
    );
    const adapter = new AcpProviderAdapter(
      buildPiAcpLaunchConfig({
        executable: PI_ACP_CLI_DIST,
        piAgentDir: piDir,
        extraEnv: { HOME: canaryHome, USERPROFILE: canaryHome },
        idleTimeoutMs: 60_000,
      }),
    );

    try {
      // Seed conversation with enough turns so `/compact` actually performs compaction
      mockLlm.reset(() => ({
        text: "Detailed architectural notes ".repeat(60),
      }));
      const turn1 = await adapter.runTurn({
        runId: "compact-seed-1",
        cwd: workDir,
        prompt: "Explain the architecture in detail. " + "context ".repeat(100),
        permissionLevel: "L1",
        acpPermissionPolicy: "bypass",
        onEvent: () => undefined,
      });
      await adapter.runTurn({
        runId: "compact-seed-2",
        nativeSessionRef: turn1.sessionId,
        cwd: workDir,
        prompt: "Add deployment details. " + "details ".repeat(100),
        permissionLevel: "L1",
        acpPermissionPolicy: "bypass",
        onEvent: () => undefined,
      });

      const compactEvents: CanonicalTurnEvent[] = [];
      mockLlm.reset(() => ({
        text: "## Goal\nSummarized architecture and deployment notes.",
      }));
      const compactRes = await adapter.runTurn({
        runId: "compact-run",
        nativeSessionRef: turn1.sessionId,
        cwd: workDir,
        prompt: "/compact keep key architecture notes",
        permissionLevel: "L1",
        acpPermissionPolicy: "bypass",
        onEvent: (ev) => compactEvents.push(ev),
      });

      expect(compactRes.finalText).toMatch(/Compacted conversation context/i);
      const compactionExt = compactEvents.find(
        (e) => e.type === "acp_extension" && e.kind === "compaction_update",
      );
      expect(compactionExt).toBeDefined();
      if (compactionExt && compactionExt.type === "acp_extension") {
        expect(compactionExt.status).toBe("completed");
        expect(compactionExt.summary).toContain("Summarized architecture");
        expect(typeof compactionExt.tokensBefore).toBe("number");
      }
    } finally {
      await adapter.dispose();
    }
  });
});
