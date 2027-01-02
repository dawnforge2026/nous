import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  ModelRuntime,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { listWorktrees, runGit } from "@nous/git-workspace";
import {
  BudgetExceededError,
  extractJsonFromModelText,
  SUBAGENT_READ_ONLY_ALLOWED_TOOLS,
  SubagentManager,
  type SubagentParentContext,
  validateJsonSchema,
  WorkflowBudgetManager,
  wrapCodemodeScriptWithWorkflowPrelude,
} from "../index.js";

interface MockRequest {
  model: string;
  messages: Array<Record<string, unknown>>;
  tools: Array<{ function?: { name?: string } }>;
}

interface MockStep {
  text?: string;
  thinking?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  delayMs?: number;
  promptTokens?: number;
  completionTokens?: number;
}

class MockOpenAiServer {
  private server: Server | null = null;
  public baseUrl = "";
  public requests: MockRequest[] = [];
  public inFlightCount = 0;
  public peakInFlight = 0;
  private handler: ((req: MockRequest, callIndex: number) => Promise<MockStep> | MockStep) | null =
    null;

  public async start(): Promise<void> {
    this.server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      try {
        for await (const c of req) {
          chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        }
      } catch {
        return;
      }
      const parsed = chunks.length
        ? (JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>)
        : {};
      const captured: MockRequest = {
        model: String(parsed.model ?? ""),
        messages: Array.isArray(parsed.messages)
          ? (parsed.messages as Array<Record<string, unknown>>)
          : [],
        tools: Array.isArray(parsed.tools)
          ? (parsed.tools as Array<{ function?: { name?: string } }>)
          : [],
      };
      this.requests.push(captured);
      const callIdx = this.requests.length - 1;
      this.inFlightCount += 1;
      this.peakInFlight = Math.max(this.peakInFlight, this.inFlightCount);
      try {
        const step = this.handler ? await this.handler(captured, callIdx) : { text: "ok" };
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
      } finally {
        this.inFlightCount = Math.max(0, this.inFlightCount - 1);
      }
    });
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", () => r()));
    const addr = this.server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${addr.port}/v1`;
  }

  public reset(fn: (req: MockRequest, callIndex: number) => Promise<MockStep> | MockStep): void {
    this.requests = [];
    this.inFlightCount = 0;
    this.peakInFlight = 0;
    this.handler = fn;
  }

  private writeSse(res: ServerResponse, model: string, step: MockStep): void {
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
    const promptTokens = step.promptTokens ?? 120;
    const completionTokens = step.completionTokens ?? 30;
    send({
      id,
      object: "chat.completion.chunk",
      model,
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: step.toolCalls?.length ? "tool_calls" : "stop",
        },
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

async function initTempGitRepo(dir: string): Promise<void> {
  await runGit(dir, ["init"]);
  await runGit(dir, ["config", "user.email", "test@nous.local"]);
  await runGit(dir, ["config", "user.name", "Nous Test"]);
  writeFileSync(join(dir, "README.md"), "# Test Repo\n", "utf-8");
  writeFileSync(join(dir, "target.txt"), "ORIGINAL_CONTENT\n", "utf-8");
  await runGit(dir, ["add", "."]);
  await runGit(dir, ["commit", "-m", "initial commit"]);
}

describe("provider-pi-acp subagents & codemode workflow unit suite", () => {
  const mockServer = new MockOpenAiServer();
  const tempDirs: string[] = [];
  const runtimesToDispose: ModelRuntime[] = [];
  const managersToDispose: SubagentManager[] = [];

  beforeAll(async () => {
    await mockServer.start();
  });

  afterEach(async () => {
    while (managersToDispose.length > 0) {
      await managersToDispose.pop()!.dispose().catch(() => undefined);
    }
    while (runtimesToDispose.length > 0) {
      await runtimesToDispose.pop()!.dispose().catch(() => undefined);
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      if (existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  afterAll(async () => {
    await mockServer.stop();
  });

  async function makeRuntimeHarness(opts?: {
    readOnly?: boolean;
    planMode?: boolean;
    permissionMode?: SubagentParentContext["permissionMode"];
    maxDepth?: number;
    maxConcurrent?: number;
    maxTotalSpawnsPerTurn?: number;
    turnMaxTokens?: number;
    initGit?: boolean;
  }) {
    const root = mkdtempSync(join(tmpdir(), "pi-subagent-unit-"));
    tempDirs.push(root);
    const workDir = join(root, "repo");
    const agentDir = join(root, "agent");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    if (opts?.initGit) {
      await initTempGitRepo(workDir);
    } else {
      writeFileSync(join(workDir, "notes.txt"), "hello subagents\n", "utf-8");
    }

    writeFileSync(
      join(agentDir, "models.json"),
      JSON.stringify(
        {
          providers: {
            "mock-openai": {
              baseUrl: mockServer.baseUrl,
              apiKey: "test-key",
              api: "openai-completions",
              models: [
                {
                  id: "gpt-5-mock",
                  name: "Mock GPT-5",
                  reasoning: true,
                  input: ["text"],
                  contextWindow: 128000,
                  maxTokens: 4096,
                },
              ],
            },
            "mock-anthropic": {
              baseUrl: mockServer.baseUrl,
              apiKey: "test-key",
              api: "openai-completions",
              models: [
                {
                  id: "claude-sonnet-mock",
                  name: "Mock Claude Sonnet",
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

    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      modelsStorePath: join(agentDir, "models-cache.json"),
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    runtimesToDispose.push(modelRuntime);
    const settingsManager = SettingsManager.create(workDir, agentDir, { projectTrusted: false });
    const primaryModel = modelRuntime.getModel("mock-openai", "gpt-5-mock");

    const emittedUpdates: Array<Record<string, unknown>> = [];
    const fakeClient = {
      notify: async (_method: string, payload: { update: Record<string, unknown> }) => {
        emittedUpdates.push(payload.update);
      },
      request: async () => ({ outcome: { outcome: "selected", optionId: "allow_once" } }),
    };

    const parentState: SubagentParentContext = {
      sessionId: "parent_sess_1",
      cwd: workDir,
      readOnly: opts?.readOnly ?? false,
      planMode: opts?.planMode ?? false,
      currentModeId: opts?.planMode ? "plan" : opts?.readOnly ? "read_only" : "full_access",
      permissionMode: opts?.permissionMode ?? (opts?.readOnly ? "read_only" : "full_access"),
      permissionModeExplicit: true,
      bypassPermissions: !(opts?.readOnly || opts?.planMode),
      verifiedHubMcpServerNames: new Set(),
      activeClient: fakeClient as unknown as SubagentParentContext["activeClient"],
      lastClient: fakeClient as unknown as SubagentParentContext["lastClient"],
      model: primaryModel,
      thinkingLevel: "medium",
      modelRuntime,
      settingsManager,
    };

    const manager = new SubagentManager({
      agentDir,
      getParentContext: () => parentState,
      maxDepth: opts?.maxDepth,
      maxConcurrent: opts?.maxConcurrent,
      maxTotalSpawnsPerTurn: opts?.maxTotalSpawnsPerTurn,
      turnMaxTokens: opts?.turnMaxTokens,
      roleProfiles: {
        coder: { prefer: ["*gpt*"], effort: "high" },
        reviewer: { prefer: ["*gpt*", "*claude*"], distinctFamilyFrom: "coder", effort: "high" },
        research: { prefer: ["*claude*"] },
      },
    });
    managersToDispose.push(manager);

    return { root, workDir, agentDir, manager, parentState, emittedUpdates };
  }

  describe("JSON Schema validation & extraction helpers", () => {
    it("extracts raw, fenced, and embedded JSON and validates strict Draft 7/2020-12 constraints", () => {
      expect(extractJsonFromModelText('{"ok":true,"score":9}')).toEqual({
        ok: true,
        value: { ok: true, score: 9 },
      });
      expect(
        extractJsonFromModelText('Here is the result:\n```json\n{"status":"pass","items":["a"]}\n```'),
      ).toEqual({
        ok: true,
        value: { status: "pass", items: ["a"] },
      });
      expect(extractJsonFromModelText("not json at all").ok).toBe(false);

      const schema = {
        type: "object",
        required: ["summary", "score", "tags"],
        additionalProperties: false,
        properties: {
          summary: { type: "string", minLength: 3 },
          score: { type: "integer", minimum: 0, maximum: 100 },
          tags: { type: "array", minItems: 1, items: { type: "string" } },
          verdict: { enum: ["pass", "fail"] },
        },
      };

      expect(
        validateJsonSchema({ summary: "All good", score: 95, tags: ["clean"], verdict: "pass" }, schema),
      ).toEqual([]);

      const errs = validateJsonSchema(
        { summary: "no", score: 120.5, tags: [], extra: 1 },
        schema,
      );
      expect(errs.some((e) => e.includes("minLength"))).toBe(true);
      expect(errs.some((e) => e.includes('expected type "integer"'))).toBe(true);
      expect(errs.some((e) => e.includes("minItems"))).toBe(true);
      expect(errs.some((e) => e.includes('unexpected additional property "extra"'))).toBe(true);
    });
  });

  describe("WorkflowBudgetManager & prelude wrapper", () => {
    it("enforces maxAgents, maxTokens, and maxSeconds with nested propagation and sibling abort", async () => {
      const bm = new WorkflowBudgetManager();
      const parentId = bm.enterScope({ maxTokens: 500, maxAgents: 2 });
      const childId = bm.enterScope({ maxTokens: 400 }, parentId);

      let siblingAborted = false;
      const hook = bm.createBudgetHook(childId)!;
      hook.registerChildAbort(() => {
        siblingAborted = true;
      });

      hook.beforeSpawn("s1");
      hook.beforeSpawn("s2");
      expect(() => hook.beforeSpawn("s3")).toThrow(BudgetExceededError);
      expect(siblingAborted).toBe(true);
      bm.exitScope(childId, true);
      bm.exitScope(parentId, true);

      // Token cap
      const tokScope = bm.enterScope({ maxTokens: 100 });
      const tokHook = bm.createBudgetHook(tokScope)!;
      tokHook.beforeSpawn("t1");
      tokHook.recordTokens(60);
      expect(() => tokHook.recordTokens(50)).toThrow(BudgetExceededError);
      expect(tokHook.getBreach()?.metric).toBe("tokens");
      bm.exitScope(tokScope, true);

      // Wall-clock cap
      const wcScope = bm.enterScope({ maxSeconds: 0.05 });
      const wcHook = bm.createBudgetHook(wcScope)!;
      let wcAborted = false;
      wcHook.registerChildAbort(() => {
        wcAborted = true;
      });
      await new Promise((r) => setTimeout(r, 90));
      expect(wcAborted).toBe(true);
      expect(wcHook.getBreach()?.metric).toBe("wallClock");
      bm.disposeAll();
    });

    it("preserves leading // @options line when wrapping QuickJS workflow prelude", () => {
      const wrapped = wrapCodemodeScriptWithWorkflowPrelude(
        '// @options: {"timeout_ms": 5000}\nreturn await pipeline([1, 2], (x, acc) => (acc ?? 0) + x);',
        { maxConcurrent: 4 },
      );
      expect(wrapped.startsWith('// @options: {"timeout_ms": 5000}\n')).toBe(true);
      expect(wrapped).toContain("BudgetExceededError");
      expect(wrapped).toContain("MAX_CONCURRENT = 4");
    });
  });

  describe("SubagentManager core lifecycle, concurrency, keepAlive, presets, and guardrails", () => {
    it("runs single, 3-way parallel batch, background + wait/status/list, and keepAlive + subagent_send", async () => {
      const { manager, emittedUpdates } = await makeRuntimeHarness();

      // 1. Single task + keepAlive + follow-up subagent_send preserving KV history
      mockServer.reset((req) => {
        const userTexts = req.messages
          .filter((m) => m.role === "user")
          .map((m) => JSON.stringify(m.content));
        if (userTexts.length === 1) {
          return { thinking: "Checking turn 1", text: "TURN1_ANSWER:alpha" };
        }
        return {
          text: `TURN2_SEES_HISTORY:${userTexts.length}:${userTexts[0]!.includes("Remember TOKEN_42")}`,
        };
      });

      const first = await manager.runSingleTask({
        task: { role: "Memory Worker", prompt: "Remember TOKEN_42", keepAlive: true },
        parentToolCallId: "tc_parent_1",
        depth: 1,
      });
      expect(first.status).toBe("completed");
      expect(first.text).toBe("TURN1_ANSWER:alpha");
      expect(first.keptAlive).toBe(true);
      expect(emittedUpdates.some((u) => u.sessionUpdate === "subagent_update")).toBe(true);
      expect(emittedUpdates.some((u) => u.sessionUpdate === "agent_thought_chunk")).toBe(true);
      expect(emittedUpdates.some((u) => u.sessionUpdate === "agent_message_chunk")).toBe(true);

      const followUp = await manager.sendToSubagent({
        subagentId: first.subagentId,
        prompt: "What was the token?",
        parentToolCallId: "tc_parent_2",
      });
      expect(followUp.status).toBe("completed");
      expect(followUp.text).toBe("TURN2_SEES_HISTORY:2:true");

      // 2. Parallel batch of 3 concurrent tasks (actually overlapping in-flight)
      mockServer.reset(async (req) => {
        const lastUser = JSON.stringify(req.messages[req.messages.length - 1]?.content ?? "");
        const tag = /TASK_(\d)/.exec(lastUser)?.[1] ?? "?";
        return { delayMs: 80, text: `DONE_${tag}` };
      });
      const batch = await manager.runBatchTasks({
        tasks: [
          { role: "W1", prompt: "Run TASK_1" },
          { role: "W2", prompt: "Run TASK_2" },
          { role: "W3", prompt: "Run TASK_3" },
        ],
        parentToolCallId: "tc_batch_1",
        depth: 1,
      });
      expect(batch.results.map((r) => r.text)).toEqual(["DONE_1", "DONE_2", "DONE_3"]);
      expect(mockServer.peakInFlight).toBeGreaterThanOrEqual(2);
      expect(batch.usage.totalTokens).toBeGreaterThan(0);

      // 3. Background task + list + status + wait
      mockServer.reset(() => ({ delayMs: 120, text: "BG_FINISHED_OK" }));
      const bg = await manager.runSingleTask({
        task: { role: "BG Worker", prompt: "Slow background job" },
        parentToolCallId: "tc_bg_1",
        depth: 1,
        background: true,
      });
      expect(bg.status).toBe("running");
      expect(manager.list().some((s) => s.subagentId === bg.subagentId)).toBe(true);
      expect(manager.getStatus(bg.subagentId)?.status).toBe("running");

      const waited = await manager.waitForSubagents({ subagentId: bg.subagentId, timeoutMs: 5_000 });
      expect(waited.timedOut).toBe(false);
      expect(waited.completed[0]?.status).toBe("completed");
      expect(waited.completed[0]?.text).toBe("BG_FINISHED_OK");
    });

    it("hard-locks research & reviewer presets to read-only tools and enforces monotonic parent read_only & plan ceilings", async () => {
      // A. Normal parent -> research & reviewer presets strictly read-only
      const { manager } = await makeRuntimeHarness();
      mockServer.reset((req) => {
        const hasTool = req.messages.some((m) => m.role === "tool");
        if (!hasTool) {
          return {
            toolCalls: [
              { id: "c_write", name: "write", arguments: { path: "hack.txt", content: "bad" } },
            ],
          };
        }
        const toolMsg = req.messages.find((m) => m.role === "tool");
        return { text: `TOOL_RES:${JSON.stringify(toolMsg?.content ?? "")}` };
      });

      const res = await manager.runSingleTask({
        task: { role: "Researcher", preset: "research", prompt: "Try writing a file" },
        parentToolCallId: "tc_ro_1",
        depth: 1,
      });
      const offeredTools = mockServer.requests[0]!.tools
        .map((t) => t.function?.name)
        .filter((n): n is string => Boolean(n));
      for (const toolName of offeredTools) {
        expect(SUBAGENT_READ_ONLY_ALLOWED_TOOLS.has(toolName)).toBe(true);
      }
      expect(offeredTools).not.toContain("write");
      expect(offeredTools).not.toContain("edit");
      expect(offeredTools).not.toContain("edit_batch");
      expect(offeredTools).not.toContain("bash");
      expect(offeredTools).not.toContain("bash_bg");
      expect(offeredTools).not.toContain("subagent_run");
      expect(res.text).toContain("TOOL_RES:");

      // Reviewer preset also strictly read-only AND distinctFamilyFrom coder!
      mockServer.reset(() => ({ text: "REVIEW_OK" }));
      const coderRes = await manager.runSingleTask({
        task: { role: "Coder", preset: "coder", prompt: "Write code" },
        parentToolCallId: "tc_coder",
        depth: 1,
      });
      expect(coderRes.model).toBe("mock-openai/gpt-5-mock");

      const reviewRes = await manager.runSingleTask({
        task: { role: "Reviewer", preset: "reviewer", prompt: "Review code" },
        parentToolCallId: "tc_rev",
        depth: 1,
      });
      expect(reviewRes.model).toBe("mock-anthropic/claude-sonnet-mock");

      // B. Parent in read_only mode -> coder preset CANNOT escalate!
      const roHarness = await makeRuntimeHarness({ readOnly: true });
      mockServer.reset(() => ({ text: "RO_CODER_DONE" }));
      await roHarness.manager.runSingleTask({
        task: { role: "Escalate Attempt", preset: "coder", prompt: "Try mutating" },
        parentToolCallId: "tc_ro_esc",
        depth: 1,
      });
      const roCoderTools = mockServer.requests[0]!.tools
        .map((t) => t.function?.name)
        .filter((n): n is string => Boolean(n));
      expect(roCoderTools).not.toContain("write");
      expect(roCoderTools).not.toContain("edit");
      expect(roCoderTools).not.toContain("bash");

      // C. Parent in plan mode -> coder preset blocked from write/edit/mutating bash!
      const planHarness = await makeRuntimeHarness({ planMode: true });
      mockServer.reset((req) => {
        const hasTool = req.messages.some((m) => m.role === "tool");
        if (!hasTool) {
          return {
            toolCalls: [
              { id: "c_plan_write", name: "write", arguments: { path: "blocked.txt", content: "nope" } },
            ],
          };
        }
        const toolMsg = req.messages.find((m) => m.role === "tool");
        return { text: `PLAN_RESULT:${JSON.stringify(toolMsg?.content ?? "")}` };
      });
      const planRes = await planHarness.manager.runSingleTask({
        task: { role: "Plan Coder", preset: "coder", prompt: "Try writing in plan mode" },
        parentToolCallId: "tc_plan_esc",
        depth: 1,
      });
      expect(planRes.text).toContain("Plan mode");
      expect(existsSync(join(planHarness.workDir, "blocked.txt"))).toBe(false);
    });

    it("provisions isolated Git worktrees via @nous/git-workspace and cleans them up on completion and cancel", async () => {
      const { workDir, manager } = await makeRuntimeHarness({ initGit: true });

      // 1. Non-keepAlive worktree subagent modifies file inside isolated worktree -> parent repo untouched -> worktree auto-removed
      mockServer.reset((req) => {
        const hasTool = req.messages.some((m) => m.role === "tool");
        if (!hasTool) {
          return {
            toolCalls: [
              {
                id: "wt_write_1",
                name: "write",
                arguments: { path: "target.txt", content: "ISOLATED_EDIT\n" },
              },
            ],
          };
        }
        return { text: "WT_EDITED" };
      });

      const wtRes = await manager.runSingleTask({
        task: {
          role: "Worktree Coder",
          preset: "coder",
          prompt: "Edit target.txt",
          workspace: "worktree",
        },
        parentToolCallId: "tc_wt_1",
        depth: 1,
      });

      expect(wtRes.status).toBe("completed");
      expect(wtRes.cwd).not.toBe(workDir);
      // Parent repo file MUST remain untouched
      expect(readFileSync(join(workDir, "target.txt"), "utf-8")).toBe("ORIGINAL_CONTENT\n");
      // Ephemeral worktree directory MUST be completely cleaned up after non-keepAlive completion
      expect(existsSync(wtRes.cwd)).toBe(false);
      const afterCompleteWts = await listWorktrees(workDir);
      expect(afterCompleteWts.length).toBe(1);

      // 2. KeepAlive worktree stays alive until cancel -> cancel immediately cleans up worktree & branch
      mockServer.reset(() => ({ text: "KEEPALIVE_WT_OK" }));
      const kaRes = await manager.runSingleTask({
        task: {
          role: "KeepAlive WT",
          preset: "coder",
          prompt: "Inspect repo",
          workspace: "worktree",
          keepAlive: true,
        },
        parentToolCallId: "tc_wt_2",
        depth: 1,
      });
      expect(kaRes.keptAlive).toBe(true);
      expect(kaRes.worktreePath).toBeTruthy();
      expect(existsSync(kaRes.worktreePath!)).toBe(true);

      await manager.cancelSubagent(kaRes.subagentId);
      expect(existsSync(kaRes.worktreePath!)).toBe(false);
      const afterCancelWts = await listWorktrees(workDir);
      expect(afterCancelWts.length).toBe(1);
    });

    it("enforces maxDepth, maxConcurrent semaphore, maxTotalSpawnsPerTurn, and outputSchema auto-repair", async () => {
      // A. maxDepth = 2: depth 2 succeeds and has NO subagent_* tools; depth 3 rejected
      const { manager } = await makeRuntimeHarness({
        maxDepth: 2,
        maxConcurrent: 2,
        maxTotalSpawnsPerTurn: 6,
      });

      mockServer.reset(() => ({ text: "DEPTH2_OK" }));
      const d2 = await manager.runSingleTask({
        task: { role: "Grandchild", preset: "coder", prompt: "Leaf work" },
        parentToolCallId: "tc_d2",
        depth: 2,
      });
      expect(d2.status).toBe("completed");
      const d2Tools = mockServer.requests[0]!.tools
        .map((t) => t.function?.name)
        .filter((n): n is string => Boolean(n));
      expect(d2Tools).not.toContain("subagent_run");
      expect(d2Tools).not.toContain("workflow_run");

      await expect(
        manager.runSingleTask({
          task: { role: "TooDeep", preset: "coder", prompt: "Should fail" },
          parentToolCallId: "tc_d3",
          depth: 3,
        }),
      ).rejects.toThrow(/Maximum subagent nesting depth/);

      // B. maxConcurrent = 2 caps peak concurrent requests at 2 for 4 tasks
      mockServer.reset(() => ({ delayMs: 70, text: "OK" }));
      const batch = await manager.runBatchTasks({
        tasks: [
          { role: "C1", prompt: "1" },
          { role: "C2", prompt: "2" },
          { role: "C3", prompt: "3" },
          { role: "C4", prompt: "4" },
        ],
        parentToolCallId: "tc_conc",
        depth: 1,
      });
      expect(batch.results.every((r) => r.status === "completed")).toBe(true);
      expect(mockServer.peakInFlight).toBeLessThanOrEqual(2);

      // C. maxTotalSpawnsPerTurn = 6: we already used 1 (d2) + 4 (batch) = 5; 2 more must fail
      await expect(
        manager.runBatchTasks({
          tasks: [
            { role: "Over1", prompt: "x" },
            { role: "Over2", prompt: "y" },
          ],
          parentToolCallId: "tc_over",
          depth: 1,
        }),
      ).rejects.toThrow(BudgetExceededError);

      // D. outputSchema validation + 1 automatic repair turn
      manager.beginTurn();
      let attempts = 0;
      mockServer.reset((req) => {
        attempts += 1;
        if (attempts === 1) {
          return { text: "Here is invalid non-json output" };
        }
        const repairMsg = JSON.stringify(req.messages[req.messages.length - 1]?.content ?? "");
        expect(repairMsg).toContain("JSON Schema validation");
        return { text: JSON.stringify({ status: "ok", count: 3 }) };
      });

      const repaired = await manager.runSingleTask({
        task: {
          role: "Structured Worker",
          prompt: "Return status and count",
          outputSchema: {
            type: "object",
            required: ["status", "count"],
            properties: {
              status: { type: "string" },
              count: { type: "integer" },
            },
            additionalProperties: false,
          },
        },
        parentToolCallId: "tc_schema_1",
        depth: 1,
      });
      expect(repaired.status).toBe("completed");
      expect(repaired.parsed).toEqual({ status: "ok", count: 3 });
      expect(attempts).toBe(2);
    });
  });
});
