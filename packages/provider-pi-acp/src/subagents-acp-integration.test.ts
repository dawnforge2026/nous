import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { listWorktrees, runGit } from "@nous/git-workspace";
import type { CanonicalTurnEvent } from "@nous/protocol";
import { AcpProviderAdapter, buildPiAcpLaunchConfig } from "@nous/provider-acp";
import { CANONICAL_PI_TOOL_ORDER } from "./index.js";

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
  thinking?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  delayMs?: number;
  promptTokens?: number;
  completionTokens?: number;
}

class MockOpenAiSseServer {
  private server: Server | null = null;
  public baseUrl = "";
  public requests: CapturedLlmRequest[] = [];
  private handler:
    | ((req: CapturedLlmRequest, callIndex: number) => Promise<MockLlmStep> | MockLlmStep)
    | null = null;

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
      const step = this.handler
        ? await this.handler(captured, this.requests.length - 1)
        : { text: "ok" };
      if (step.delayMs && step.delayMs > 0) {
        await new Promise<void>((r) => {
          const t = setTimeout(r, step.delayMs);
          res.once("close", () => {
            clearTimeout(t);
            r();
          });
        });
      }
      if (res.writableEnded || res.destroyed) return;
      this.writeSse(res, captured.model, step);
    });
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", () => r()));
    const addr = this.server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${addr.port}/v1`;
  }

  public reset(
    fn: (req: CapturedLlmRequest, callIndex: number) => Promise<MockLlmStep> | MockLlmStep,
  ): void {
    this.requests = [];
    this.handler = fn;
  }

  private writeSse(res: ServerResponse, model: string, step: MockLlmStep): void {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    const id = `chatcmpl_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
    const send = (payload: Record<string, unknown>) => {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };
    if (step.thinking) {
      send({
        id,
        object: "chat.completion.chunk",
        model,
        choices: [
          {
            index: 0,
            delta: { role: "assistant", reasoning_content: step.thinking },
            finish_reason: null,
          },
        ],
      });
    }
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
    const promptTokens = step.promptTokens ?? 200;
    const completionTokens = step.completionTokens ?? 50;
    send({
      id,
      object: "chat.completion.chunk",
      model,
      choices: [
        { index: 0, delta: {}, finish_reason: step.toolCalls?.length ? "tool_calls" : "stop" },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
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

function extractSystemText(req: CapturedLlmRequest): string {
  return req.messages
    .filter((m) => m.role === "system" || m.role === "developer")
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
    .join("\n");
}

function extractToolText(msg: Record<string, unknown> | undefined): string {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .map((b) =>
        b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string"
          ? (b as { text: string }).text
          : "",
      )
      .join("\n");
  }
  return JSON.stringify(msg.content ?? "");
}

describe("provider-pi-acp real-process ACP subagents & QuickJS codemode workflow integration", () => {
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
            "mock-anthropic": {
              baseUrl: mockLlm.baseUrl,
              apiKey: "test-key",
              api: "openai-completions",
              models: [
                {
                  id: "mock-claude",
                  name: "Mock Claude",
                  reasoning: true,
                  input: ["text"],
                  contextWindow: 200000,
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

  it("streams real ACP _meta.subagentId telemetry (subagent_spawn, subagent_thought, subagent_message, child tool, subagent_done) through AcpProviderAdapter with zero disk polling", async () => {
    const { workDir, piDir, canaryHome } = makeSandbox("pi-acp-subagent-stream-");
    writeFileSync(join(workDir, "secret-fact.txt"), "THE_ANSWER_IS_42\n", "utf-8");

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
      mockLlm.reset((req) => {
        const sysText = extractSystemText(req);
        const isChild = sysText.includes('role "Fact Researcher"');

        if (!isChild) {
          const toolResults = req.messages.filter((m) => m.role === "tool");
          if (toolResults.length === 0) {
            return {
              toolCalls: [
                {
                  id: "tc_parent_sub",
                  name: "subagent_run",
                  arguments: {
                    role: "Fact Researcher",
                    preset: "research",
                    prompt: "Read secret-fact.txt and summarize",
                  },
                },
              ],
            };
          }
          return {
            text: `PARENT_FINAL:${extractToolText(toolResults[0])}`,
          };
        }

        // Child research subagent: call `read` tool, then stream thinking + prose
        const childTools = req.messages.filter((m) => m.role === "tool");
        if (childTools.length === 0) {
          return {
            thinking: "Child reasoning: I should read secret-fact.txt first.",
            toolCalls: [
              {
                id: "tc_child_read",
                name: "read",
                arguments: { path: "secret-fact.txt" },
              },
            ],
          };
        }
        return {
          thinking: "Child reasoning: found THE_ANSWER_IS_42.",
          text: "Child report: secret-fact.txt contains THE_ANSWER_IS_42.",
        };
      });

      const turn = await adapter.runTurn({
        runId: "subagent-acp-stream-1",
        cwd: workDir,
        prompt: "Delegate fact lookup",
        permissionLevel: "L1",
        acpPermissionPolicy: "bypass",
        onEvent: (ev) => events.push(ev),
      });

      // Verify deterministic resting tool order on parent request
      const parentToolNames = mockLlm.requests[0]!.tools
        .map((t) => t.function?.name)
        .filter((n): n is string => Boolean(n));
      expect(parentToolNames).toContain("subagent_run");
      expect(parentToolNames).toContain("subagent_send");
      expect(parentToolNames).toContain("subagent_manage");
      expect(parentToolNames).toContain("workflow_run");
      expect(parentToolNames).not.toContain("workflow_scope");
      expect(parentToolNames).not.toContain("codemode");
      const knownIndices = parentToolNames
        .map((n) => CANONICAL_PI_TOOL_ORDER.indexOf(n))
        .filter((i) => i >= 0);
      expect(knownIndices).toEqual([...knownIndices].sort((a, b) => a - b));

      // Verify native ACP subagent telemetry arrived in AcpProviderAdapter with 0 disk polling
      const spawnEv = events.find((e) => e.type === "subagent_spawn");
      expect(spawnEv).toBeDefined();
      const subId = (spawnEv as Extract<CanonicalTurnEvent, { type: "subagent_spawn" }>).subagentId;
      expect(subId).toMatch(/^subagent_/);
      expect((spawnEv as Extract<CanonicalTurnEvent, { type: "subagent_spawn" }>).role).toBe(
        "Fact Researcher",
      );

      const thoughtEvs = events.filter(
        (e): e is Extract<CanonicalTurnEvent, { type: "subagent_thought" }> =>
          e.type === "subagent_thought" && e.subagentId === subId,
      );
      expect(thoughtEvs.map((e) => e.text).join(" ")).toContain("Child reasoning:");

      const msgEvs = events.filter(
        (e): e is Extract<CanonicalTurnEvent, { type: "subagent_message" }> =>
          e.type === "subagent_message" && e.subagentId === subId,
      );
      expect(msgEvs.map((e) => e.text).join(" ")).toContain("THE_ANSWER_IS_42");

      const childToolStart = events.find(
        (e) => e.type === "tool_start" && e.isSubagentTool === true && e.subagentId === subId,
      );
      expect(childToolStart).toBeDefined();

      const doneEv = events.find(
        (e): e is Extract<CanonicalTurnEvent, { type: "subagent_done" }> =>
          e.type === "subagent_done" && e.subagentId === subId,
      );
      expect(doneEv).toBeDefined();
      expect(doneEv!.status).toBe("completed");
      expect(doneEv!.finalReport).toContain("THE_ANSWER_IS_42");

      // Parent text_delta must NOT be polluted by child prose
      expect(turn.finalText).toContain("PARENT_FINAL:");
      expect(turn.finalText).not.toContain("Child reasoning:");
    } finally {
      await adapter.dispose();
    }
  }, 60_000);

  it("executes QuickJS workflow_run with agent (schema + repair), parallel, pipeline, and withBudget(BudgetExceededError)", async () => {
    const { workDir, piDir, canaryHome } = makeSandbox("pi-acp-workflow-quickjs-");

    const adapter = new AcpProviderAdapter(
      buildPiAcpLaunchConfig({
        executable: PI_ACP_CLI_DIST,
        piAgentDir: piDir,
        extraEnv: { HOME: canaryHome, USERPROFILE: canaryHome },
        idleTimeoutMs: 60_000,
      }),
    );

    try {
      let schemaChildAttempt = 0;
      mockLlm.reset((req) => {
        const sysText = extractSystemText(req);
        const isChild = sysText.includes("in-process subagent operating in role");

        if (!isChild) {
          const toolResults = req.messages.filter((m) => m.role === "tool");
          if (toolResults.length === 0) {
            return {
              toolCalls: [
                {
                  id: "tc_wf_1",
                  name: "workflow_run",
                  arguments: {
                    code: `
                      const parallelRes = await parallel(["A", "B", "C"], async (item) => {
                        const r = await agent({ role: "Worker " + item, preset: "research", prompt: "Echo item " + item });
                        return r.text;
                      }, { concurrency: 2 });

                      const piped = await pipeline(["stage1", "stage2"], async (stage, prev) => {
                        const r = await agent({
                          role: "Stage " + stage,
                          preset: "research",
                          prompt: "Process " + stage + " after " + String(prev ?? "none"),
                        });
                        return r.text;
                      });

                      const schemaRes = await agent({
                        role: "Schema Checker",
                        preset: "research",
                        prompt: "Return JSON verdict",
                        schema: {
                          type: "object",
                          required: ["verdict", "score"],
                          properties: {
                            verdict: { type: "string" },
                            score: { type: "integer" }
                          },
                          additionalProperties: false
                        }
                      });

                      let budgetErr = null;
                      try {
                        await withBudget({ maxAgents: 1 }, async () => {
                          await agent({ role: "B1", preset: "research", prompt: "First within budget" });
                          await agent({ role: "B2", preset: "research", prompt: "Second exceeds maxAgents" });
                        });
                      } catch (e) {
                        budgetErr = {
                          isBudget: e instanceof BudgetExceededError,
                          code: e.code,
                          metric: e.metric,
                          limit: e.limit
                        };
                      }

                      let tokenErr = null;
                      try {
                        await withBudget({ maxTokens: 150 }, async () => {
                          await agent({ role: "Tok1", preset: "research", prompt: "Heavy token step" });
                        });
                      } catch (e) {
                        tokenErr = {
                          isBudget: e instanceof BudgetExceededError,
                          code: e.code,
                          metric: e.metric
                        };
                      }

                      return {
                        parallelRes,
                        piped,
                        schemaParsed: schemaRes.parsed,
                        budgetErr,
                        tokenErr
                      };
                    `,
                  },
                },
              ],
            };
          }
          return { text: `WF_DONE:${extractToolText(toolResults[0])}` };
        }

        // Child handling inside workflow_run
        const lastUser = extractToolText(req.messages[req.messages.length - 1]);
        if (sysText.includes('role "Schema Checker"')) {
          schemaChildAttempt += 1;
          if (schemaChildAttempt === 1) {
            return { text: "oops malformed json" };
          }
          return { text: JSON.stringify({ verdict: "approved", score: 99 }) };
        }
        if (sysText.includes('role "Tok1"')) {
          return { text: "BIG_TOKENS", promptTokens: 200, completionTokens: 100 };
        }
        const echoMatch = /Echo item ([A-C])/.exec(lastUser);
        if (echoMatch?.[1]) {
          return { delayMs: 30, text: `PAR_${echoMatch[1]}` };
        }
        if (lastUser.includes("Process stage1")) {
          return { text: "OUT_STAGE1" };
        }
        if (lastUser.includes("Process stage2 after OUT_STAGE1")) {
          return { text: "OUT_STAGE2_FROM_STAGE1" };
        }
        return { text: "GENERIC_OK", promptTokens: 20, completionTokens: 10 };
      });

      const turn = await adapter.runTurn({
        runId: "workflow-quickjs-1",
        cwd: workDir,
        prompt: "Run QuickJS workflow",
        permissionLevel: "L1",
        acpPermissionPolicy: "bypass",
        onEvent: () => undefined,
      });

      expect(turn.finalText).toContain("PAR_A");
      expect(turn.finalText).toContain("PAR_B");
      expect(turn.finalText).toContain("PAR_C");
      expect(turn.finalText).toContain("OUT_STAGE2_FROM_STAGE1");
      expect(turn.finalText).toContain("approved");
      expect(turn.finalText).toContain("99");
      expect(turn.finalText).toContain("BUDGET_EXCEEDED");
      expect(turn.finalText).toContain('"metric":"agents"');
      expect(turn.finalText).toContain('"metric":"tokens"');
      expect(schemaChildAttempt).toBe(2);
    } finally {
      await adapter.dispose();
    }
  }, 60_000);

  it("aborts in-flight worktree subagents and cleans up ephemeral Git worktrees on ACP cancel", async () => {
    const { workDir, piDir, canaryHome } = makeSandbox("pi-acp-subagent-cancel-");
    await runGit(workDir, ["init"]);
    await runGit(workDir, ["config", "user.email", "test@nous.local"]);
    await runGit(workDir, ["config", "user.name", "Nous Test"]);
    writeFileSync(join(workDir, "base.txt"), "base\n", "utf-8");
    await runGit(workDir, ["add", "."]);
    await runGit(workDir, ["commit", "-m", "init"]);

    const adapter = new AcpProviderAdapter(
      buildPiAcpLaunchConfig({
        executable: PI_ACP_CLI_DIST,
        piAgentDir: piDir,
        extraEnv: { HOME: canaryHome, USERPROFILE: canaryHome },
        idleTimeoutMs: 60_000,
      }),
    );

    try {
      const ac = new AbortController();
      let spawnedWorktreeDir: string | undefined;

      mockLlm.reset((req) => {
        const sysText = extractSystemText(req);
        const isChild = sysText.includes('role "Slow Worktree Worker"');
        if (!isChild) {
          return {
            toolCalls: [
              {
                id: "tc_wt_cancel",
                name: "subagent_run",
                arguments: {
                  role: "Slow Worktree Worker",
                  preset: "coder",
                  workspace: "worktree",
                  prompt: "Hang until cancelled",
                },
              },
            ],
          };
        }
        // Delay long enough for ACP cancel to arrive while child is actively running
        return { delayMs: 10_000, text: "SHOULD_NOT_FINISH" };
      });

      const turn = await adapter.runTurn({
        runId: "subagent-cancel-1",
        cwd: workDir,
        prompt: "Spawn slow worktree subagent",
        permissionLevel: "L1",
        acpPermissionPolicy: "bypass",
        signal: ac.signal,
        onEvent: (ev) => {
          if (ev.type === "subagent_spawn") {
            spawnedWorktreeDir = ev.workspaceUris?.[0];
            // Trigger cancel shortly after child announces spawn
            setTimeout(() => ac.abort(), 120);
          }
        },
      });

      expect(turn.stopReason).toBe("cancelled");
      expect(spawnedWorktreeDir).toBeTruthy();

      // Wait briefly for async worktree teardown on cancel to complete
      const deadline = Date.now() + 5_000;
      while (spawnedWorktreeDir && existsSync(spawnedWorktreeDir) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 80));
      }
      expect(existsSync(spawnedWorktreeDir!)).toBe(false);
      const remainingWts = await listWorktrees(workDir);
      expect(remainingWts.length).toBe(1);
    } finally {
      await adapter.dispose();
    }
  }, 60_000);

  it("cancels in-flight parallel siblings cleanly when withBudget({ maxSeconds }) expires inside QuickJS workflow_run", async () => {
    const { workDir, piDir, canaryHome } = makeSandbox("pi-acp-wf-wallclock-");
    const adapter = new AcpProviderAdapter(
      buildPiAcpLaunchConfig({
        executable: PI_ACP_CLI_DIST,
        piAgentDir: piDir,
        extraEnv: { HOME: canaryHome, USERPROFILE: canaryHome },
        idleTimeoutMs: 60_000,
      }),
    );

    try {
      mockLlm.reset((req) => {
        const sysText = extractSystemText(req);
        const isChild = sysText.includes("in-process subagent operating in role");
        if (!isChild) {
          const toolResults = req.messages.filter((m) => m.role === "tool");
          if (toolResults.length === 0) {
            return {
              toolCalls: [
                {
                  id: "tc_wf_wc",
                  name: "workflow_run",
                  arguments: {
                    code: `
                      try {
                        await withBudget({ maxSeconds: 0.25 }, async () => {
                          await parallel(["S1", "S2", "S3"], async (item) => {
                            return await agent({ role: "Slow " + item, preset: "research", prompt: "Sleep long " + item });
                          }, { concurrency: 3 });
                        });
                        return { breached: false };
                      } catch (e) {
                        return {
                          breached: e instanceof BudgetExceededError,
                          code: e.code,
                          metric: e.metric
                        };
                      }
                    `,
                  },
                },
              ],
            };
          }
          return { text: `WC_RESULT:${extractToolText(toolResults[0])}` };
        }
        return { delayMs: 8_000, text: "NEVER_FINISH" };
      });

      const started = Date.now();
      const turn = await adapter.runTurn({
        runId: "workflow-wallclock-1",
        cwd: workDir,
        prompt: "Run wall-clock bounded parallel workflow",
        permissionLevel: "L1",
        acpPermissionPolicy: "bypass",
        onEvent: () => undefined,
      });
      const elapsed = Date.now() - started;
      expect(turn.finalText).toContain('"breached":true');
      expect(turn.finalText).toContain('"metric":"wallClock"');
      // Must abort siblings promptly, well under the 8s child delay
      expect(elapsed).toBeLessThan(6_000);
    } finally {
      await adapter.dispose();
    }
  }, 60_000);

  it("exposes workflow primitives directly inside Pi's native codemode tool when mcpExposure=codemode", async () => {
    const { workDir, piDir, canaryHome } = makeSandbox("pi-acp-codemode-direct-");
    const adapter = new AcpProviderAdapter(
      buildPiAcpLaunchConfig({
        executable: PI_ACP_CLI_DIST,
        piAgentDir: piDir,
        piMcpExposure: "codemode",
        extraEnv: { HOME: canaryHome, USERPROFILE: canaryHome },
        idleTimeoutMs: 60_000,
      }),
    );

    try {
      mockLlm.reset((req) => {
        const sysText = extractSystemText(req);
        const isChild = sysText.includes("in-process subagent operating in role");
        if (!isChild) {
          const toolResults = req.messages.filter((m) => m.role === "tool");
          if (toolResults.length === 0) {
            return {
              toolCalls: [
                {
                  id: "tc_cm_wf",
                  name: "codemode",
                  arguments: {
                    code: `
                      const out = await pipeline([
                        async () => (await agent({ role: "Step1", preset: "research", prompt: "Give seed" })).text,
                        async (prev) => (await agent({ role: "Step2", preset: "research", prompt: "Double " + prev })).text,
                      ]);
                      return { pipelineResult: out };
                    `,
                  },
                },
              ],
            };
          }
          return { text: `CM_DONE:${extractToolText(toolResults[0])}` };
        }
        if (sysText.includes('role "Step1"')) return { text: "SEED_7" };
        const lastUser = extractToolText(req.messages[req.messages.length - 1]);
        if (lastUser.includes("Double SEED_7")) return { text: "RESULT_14" };
        return { text: "OK" };
      });

      const turn = await adapter.runTurn({
        runId: "codemode-direct-1",
        cwd: workDir,
        prompt: "Run staged pipeline in native codemode",
        permissionLevel: "L1",
        acpPermissionPolicy: "bypass",
        onEvent: () => undefined,
      });

      const parentToolNames = mockLlm.requests[0]!.tools
        .map((t) => t.function?.name)
        .filter((n): n is string => Boolean(n));
      expect(parentToolNames).toContain("codemode");
      expect(turn.finalText).toContain("RESULT_14");
    } finally {
      await adapter.dispose();
    }
  }, 60_000);
});
