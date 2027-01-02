import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { listWorktrees, runGit } from "@nous/git-workspace";
import type { CanonicalTurnEvent, CollabRoomTurnEvent } from "@nous/protocol";
import { AcpProviderAdapter, buildPiAcpLaunchConfig } from "@nous/provider-acp";
import {
  CANONICAL_PI_TOOL_ORDER,
  inferModelFamily,
  PiSwarmCoordinator,
  SWARM_TOOL_NAMES,
} from "./index.js";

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
      const callIdx = this.requests.length - 1;
      const step = this.handler
        ? await this.handler(captured, callIdx)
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
              index: idx,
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
    const promptTokens = step.promptTokens ?? 180;
    const completionTokens = step.completionTokens ?? 40;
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

function extractAllText(req: CapturedLlmRequest): string {
  return req.messages
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
    .join("\n");
}

async function initTempGitRepo(dir: string): Promise<void> {
  await runGit(dir, ["init"]);
  await runGit(dir, ["config", "user.email", "test@nous.local"]);
  await runGit(dir, ["config", "user.name", "Nous Test"]);
  writeFileSync(join(dir, "README.md"), "# Swarm Test Repo\n", "utf-8");
  writeFileSync(join(dir, "target.txt"), "ORIGINAL_CONTENT\n", "utf-8");
  await runGit(dir, ["add", "."]);
  await runGit(dir, ["commit", "-m", "initial commit"]);
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000, label = "condition"): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

describe("provider-pi-acp native /swarm & /teamwork extension + ACP _meta.nousCollab bridge", () => {
  const mockLlm = new MockOpenAiSseServer();
  const tempDirs: string[] = [];

  function makeSandbox(prefix: string) {
    const root = mkdtempSync(join(tmpdir(), `${prefix}-`));
    tempDirs.push(root);
    const agentDir = join(root, "pi-agent");
    const sessionDir = join(agentDir, "sessions");
    const repoDir = join(root, "repo");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(sessionDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });

    writeFileSync(
      join(agentDir, "models.json"),
      JSON.stringify(
        {
          providers: {
            "openai-proxy": {
              baseUrl: mockLlm.baseUrl,
              apiKey: "test-key-openai",
              api: "openai-completions",
              models: [
                {
                  id: "gpt-5-coder",
                  name: "GPT-5 Coder",
                  reasoning: true,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 128_000,
                  maxTokens: 4096,
                },
              ],
            },
            "anthropic-proxy": {
              baseUrl: mockLlm.baseUrl,
              apiKey: "test-key-anthropic",
              api: "openai-completions",
              models: [
                {
                  id: "claude-sonnet-4-5",
                  name: "Claude Sonnet 4.5",
                  reasoning: true,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 200_000,
                  maxTokens: 4096,
                },
              ],
            },
            "google-proxy": {
              baseUrl: mockLlm.baseUrl,
              apiKey: "test-key-google",
              api: "openai-completions",
              models: [
                {
                  id: "gemini-2.5-flash",
                  name: "Gemini 2.5 Flash",
                  reasoning: false,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 128_000,
                  maxTokens: 4096,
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

    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify(
        {
          roleProfiles: {
            coder: { prefer: ["openai-proxy/gpt-*"] },
            research: { prefer: ["google-proxy/gemini-*"] },
            reviewer: { prefer: ["anthropic-proxy/claude-*"], distinctFamilyFrom: "coder" },
          },
        },
        null,
        2,
      ),
      "utf-8",
    );

    return { root, agentDir, sessionDir, repoDir };
  }

  beforeAll(async () => {
    await mockLlm.start();
  });

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  afterAll(async () => {
    await mockLlm.stop();
  });

  it("1. enforces Zero Resting Tax in normal 1v1 sessions (zero swarm tools and zero swarm prompt tax)", async () => {
    const { agentDir, repoDir } = makeSandbox("nous-pi-swarm-zero-tax");
    const adapter = new AcpProviderAdapter(
      buildPiAcpLaunchConfig({
        executable: PI_ACP_CLI_DIST,
        piAgentDir: agentDir,
        idleTimeoutMs: 60_000,
      }),
    );

    try {
      mockLlm.reset(() => ({ text: "Hello from resting 1v1 session." }));

      const res = await adapter.runTurn({
        runId: "pi-zero-tax-1",
        cwd: repoDir,
        prompt: "Just say hello.",
        permissionLevel: "L1",
        acpPermissionPolicy: "bypass",
        onEvent: () => undefined,
      });

      expect(res.finalText).toContain("Hello from resting 1v1 session.");
      expect(mockLlm.requests).toHaveLength(1);

      const toolNames = mockLlm.requests[0]!.tools
        .map((t) => t.function?.name)
        .filter((n): n is string => Boolean(n));
      for (const swarmTool of SWARM_TOOL_NAMES) {
        expect(toolNames).not.toContain(swarmTool);
      }

      // Verify frozen CANONICAL_PI_TOOL_ORDER is preserved
      const canonicalIndices = toolNames
        .map((n) => CANONICAL_PI_TOOL_ORDER.indexOf(n))
        .filter((idx) => idx >= 0);
      expect(canonicalIndices).toEqual([...canonicalIndices].sort((a, b) => a - b));

      // Verify zero Swarm prompt tax at rest
      const sysPrompt = extractSystemText(mockLlm.requests[0]!);
      expect(sysPrompt).not.toContain("swarm_roster");
      expect(sysPrompt).not.toContain("swarm_wait");
      expect(sysPrompt).not.toContain("Pi Native /swarm");

      // Available commands still advertise swarm and teamwork
      const cmdNames = res.nativeCapabilities?.availableCommands.map((c) => c.name) ?? [];
      expect(cmdNames).toContain("swarm");
      expect(cmdNames).toContain("teamwork");
    } finally {
      await adapter.dispose();
    }
  });

  it("2. runs live /swarm with 3 heterogeneous workers (CoW coder + read-only researcher + distinct-family reviewer), DAG cycle check, _meta.nousCollab & _meta.subagentId streaming, persistence, and restores zero tax afterwards", async () => {
    const { agentDir, sessionDir, repoDir } = makeSandbox("nous-pi-swarm-live3");
    await initTempGitRepo(repoDir);

    const adapter = new AcpProviderAdapter(
      buildPiAcpLaunchConfig({
        executable: PI_ACP_CLI_DIST,
        piAgentDir: agentDir,
        idleTimeoutMs: 60_000,
      }),
    );

    const workerModelsSeen = new Map<string, string>();
    const workerToolsSeen = new Map<string, string[]>();
    let coordStep = 0;
    let coderStep = 0;
    let researcherStep = 0;
    let reviewerStep = 0;
    let cycleErrorToolResult = "";

    try {
      mockLlm.reset((req) => {
        const sys = extractSystemText(req);
        const toolNames = req.tools
          .map((t) => t.function?.name)
          .filter((n): n is string => Boolean(n));

        // Detect which worker vs coordinator is calling
        const workerMatch = /You are swarm worker "@([a-z0-9_-]+)"/.exec(sys);
        if (workerMatch?.[1]) {
          const handle = workerMatch[1];
          workerModelsSeen.set(handle, req.model);
          workerToolsSeen.set(handle, toolNames);

          if (handle === "coder") {
            coderStep += 1;
            if (coderStep === 1) {
              return {
                thinking: "Editing target.txt inside isolated CoW worktree.",
                toolCalls: [
                  {
                    id: "tc_coder_write",
                    name: "write",
                    arguments: { path: "target.txt", content: "UPDATED_BY_CODER_IN_WORKTREE\n" },
                  },
                ],
              };
            }
            if (coderStep === 2) {
              return {
                toolCalls: [
                  {
                    id: "tc_coder_post",
                    name: "swarm_post",
                    arguments: {
                      kind: "finding",
                      content: "Updated target.txt in CoW worktree. @reviewer please inspect!",
                    },
                  },
                ],
              };
            }
            return { text: "Coder finished work." };
          }

          if (handle === "researcher") {
            researcherStep += 1;
            if (researcherStep === 1) {
              return {
                thinking: "Reading README.md as read-only researcher.",
                toolCalls: [
                  {
                    id: "tc_res_read",
                    name: "read",
                    arguments: { path: "README.md" },
                  },
                ],
              };
            }
            if (researcherStep === 2) {
              return {
                toolCalls: [
                  {
                    id: "tc_res_post",
                    name: "swarm_post",
                    arguments: {
                      kind: "finding",
                      content: "README verified cleanly. @coordinator",
                    },
                  },
                ],
              };
            }
            return { text: "Researcher done." };
          }

          if (handle === "reviewer") {
            reviewerStep += 1;
            if (reviewerStep === 1) {
              return {
                thinking: "Reviewing coder finding from distinct model family.",
                toolCalls: [
                  {
                    id: "tc_rev_post",
                    name: "swarm_post",
                    arguments: {
                      kind: "critique",
                      content: "Cross-family review passed! @coordinator ready to finalize.",
                    },
                  },
                ],
              };
            }
            return { text: "Reviewer done." };
          }
        }

        // Coordinator turn
        const allText = extractAllText(req);
        if (allText.includes("Post-swarm normal turn")) {
          return { text: "Back to normal resting session." };
        }

        coordStep += 1;
        if (coordStep === 1) {
          // Verify all 4 Swarm tools are active on coordinator during /swarm
          expect(toolNames).toEqual(expect.arrayContaining([...SWARM_TOOL_NAMES]));
          return {
            toolCalls: [
              {
                id: "tc_goal_t1",
                name: "swarm_goal",
                arguments: { action: "upsert_task", taskId: "t1", title: "Implement change", assigneeHandle: "coder", status: "running" },
              },
              {
                id: "tc_goal_t2",
                name: "swarm_goal",
                arguments: { action: "upsert_task", taskId: "t2", title: "Review change", assigneeHandle: "reviewer", dependsOn: ["t1"], status: "todo" },
              },
              {
                id: "tc_goal_cycle",
                name: "swarm_goal",
                arguments: { action: "upsert_task", taskId: "t1", title: "Cyclic break", dependsOn: ["t2"] },
              },
            ],
          };
        }
        if (coordStep === 2) {
          // Capture DFS cycle rejection error message returned to coordinator
          const toolMsgs = req.messages.filter((m) => m.role === "tool");
          cycleErrorToolResult = JSON.stringify(toolMsgs);
          return {
            toolCalls: [
              {
                id: "tc_add_reviewer",
                name: "swarm_roster",
                arguments: { action: "add", handle: "reviewer", role: "reviewer" },
              },
              {
                id: "tc_add_researcher",
                name: "swarm_roster",
                arguments: {
                  action: "add",
                  handle: "researcher",
                  role: "researcher",
                  workspace: "worktree_cow",
                  brief: "Inspect README.md and report back",
                },
              },
              {
                id: "tc_add_coder",
                name: "swarm_roster",
                arguments: {
                  action: "add",
                  handle: "coder",
                  role: "coder",
                  workspace: "worktree_cow",
                  brief: "Update target.txt and @reviewer when ready",
                },
              },
            ],
          };
        }
        if (coordStep === 3) {
          return {
            toolCalls: [
              {
                id: "tc_coord_wait",
                name: "swarm_wait",
                arguments: { sinceSeq: 1, mentionsOnly: true, timeoutMs: 15_000 },
              },
            ],
          };
        }
        if (coordStep === 4) {
          // Wait once more if reviewer critique hasn't arrived yet
          if (!allText.includes("Cross-family review passed!")) {
            return {
              toolCalls: [
                {
                  id: "tc_coord_wait_2",
                  name: "swarm_wait",
                  arguments: { mentionsOnly: true, timeoutMs: 15_000 },
                },
              ],
            };
          }
          return {
            toolCalls: [
              {
                id: "tc_goal_done",
                name: "swarm_goal",
                arguments: { action: "set_status", status: "done", reason: "All workers verified" },
              },
            ],
          };
        }
        if (coordStep === 5 && !allText.includes("Cross-family review passed!")) {
          return {
            toolCalls: [
              {
                id: "tc_goal_done_late",
                name: "swarm_goal",
                arguments: { action: "set_status", status: "done", reason: "Completed" },
              },
            ],
          };
        }
        return { text: "Swarm synthesis complete: coder updated worktree, researcher verified README, reviewer approved." };
      });

      const events: CanonicalTurnEvent[] = [];
      const res = await adapter.runTurn({
        runId: "pi-swarm-live-1",
        cwd: repoDir,
        prompt: "/swarm Implement feature X and review it",
        permissionLevel: "L1",
        acpPermissionPolicy: "bypass",
        onEvent: (ev) => events.push(ev),
      });

      expect(res.finalText).toContain("Swarm synthesis complete");

      // 1. Verify GoalDagEngine DFS cycle rejection
      expect(cycleErrorToolResult.toLowerCase()).toContain("cycle");

      // 2. Verify heterogeneous model routing + distinct-family reviewer
      expect(workerModelsSeen.get("coder")).toBe("gpt-5-coder");
      expect(workerModelsSeen.get("researcher")).toBe("gemini-2.5-flash");
      expect(workerModelsSeen.get("reviewer")).toBe("claude-sonnet-4-5");
      expect(inferModelFamily("anthropic-proxy", workerModelsSeen.get("reviewer")!)).not.toBe(
        inferModelFamily("openai-proxy", workerModelsSeen.get("coder")!),
      );

      // 3. Verify researcher & reviewer are strictly read-only (no write/edit/bash tools)
      for (const roHandle of ["researcher", "reviewer"]) {
        const roTools = workerToolsSeen.get(roHandle) ?? [];
        expect(roTools).not.toContain("write");
        expect(roTools).not.toContain("edit");
        expect(roTools).not.toContain("bash");
        expect(roTools).toContain("swarm_post");
      }

      // 4. Verify parent repo remained untouched while coder edited inside CoW worktree
      expect(readFileSync(join(repoDir, "target.txt"), "utf-8")).toBe("ORIGINAL_CONTENT\n");

      // 5. Verify 0 orphan worktrees remain after turn finishes
      const wts = await listWorktrees(repoDir);
      expect(wts).toHaveLength(1);

      // 6. Verify standardized `_meta.nousCollab` events were parsed into `collab_room_event`
      const collabEvents = events.filter(
        (e): e is CollabRoomTurnEvent => e.type === "collab_room_event",
      );
      expect(collabEvents.some((e) => e.event.type === "room_state")).toBe(true);
      expect(collabEvents.some((e) => e.event.type === "member_upsert")).toBe(true);
      expect(collabEvents.some((e) => e.event.type === "task_updated")).toBe(true);
      expect(collabEvents.some((e) => e.event.type === "board_post")).toBe(true);
      expect(collabEvents.some((e) => e.event.type === "room_closed")).toBe(true);

      const boardPosts = collabEvents
        .filter((e) => e.event.type === "board_post")
        .map((e) => (e.event.type === "board_post" ? e.event.post : null))
        .filter((p): p is NonNullable<typeof p> => Boolean(p));
      expect(boardPosts.some((p) => p.authorHandle === "coder" && p.mentions.includes("reviewer"))).toBe(true);
      expect(boardPosts.some((p) => p.authorHandle === "reviewer" && p.mentions.includes("coordinator"))).toBe(true);

      // 7. Verify worker private thinking & tools flowed via `_meta.subagentId`
      expect(events.some((e) => e.type === "subagent_thought")).toBe(true);
      expect(events.some((e) => e.type === "tool_start" && e.isSubagentTool === true)).toBe(true);

      // 8. Verify `<sessionDir>/swarms/<roomId>/{members.json, plan.json, board.jsonl}` persisted on disk
      const roomId = collabEvents[0]!.roomId;
      const persistDir = join(sessionDir, "swarms", roomId);
      expect(existsSync(join(persistDir, "members.json"))).toBe(true);
      expect(existsSync(join(persistDir, "plan.json"))).toBe(true);
      expect(existsSync(join(persistDir, "board.jsonl"))).toBe(true);
      const boardLines = readFileSync(join(persistDir, "board.jsonl"), "utf-8")
        .trim()
        .split("\n")
        .filter(Boolean);
      expect(boardLines.length).toBeGreaterThanOrEqual(4);

      // 9. Verify resting zero-tax is restored on subsequent normal 1v1 turn
      const reqCountBeforeNormal = mockLlm.requests.length;
      const res2 = await adapter.runTurn({
        runId: "pi-post-swarm-normal",
        cwd: repoDir,
        nativeSessionRef: res.sessionId,
        prompt: "Post-swarm normal turn",
        permissionLevel: "L1",
        acpPermissionPolicy: "bypass",
        onEvent: () => undefined,
      });
      expect(res2.finalText).toContain("Back to normal resting session.");
      const postSwarmReq = mockLlm.requests[reqCountBeforeNormal]!;
      const postSwarmTools = postSwarmReq.tools
        .map((t) => t.function?.name)
        .filter((n): n is string => Boolean(n));
      for (const swarmTool of SWARM_TOOL_NAMES) {
        expect(postSwarmTools).not.toContain(swarmTool);
      }
    } finally {
      await adapter.dispose();
    }
  });

  it("3. runs ZeroLlmStallWatchdog on an in-process timer to unstick a stalled worker with 0 watchdog LLM calls", async () => {
    const { agentDir, sessionDir, repoDir } = makeSandbox("nous-pi-swarm-watchdog");
    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      modelsStorePath: join(agentDir, "models-cache.json"),
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    const settingsManager = SettingsManager.create(repoDir, agentDir, { projectTrusted: false });
    const emittedCollab: Array<{ roomId: string; event: Record<string, unknown> }> = [];
    const fakeClient = {
      notify: async (_method: string, params: Record<string, unknown>) => {
        const meta = (params._meta ?? (params.update as Record<string, unknown> | undefined)?._meta) as
          | { nousCollab?: { roomId: string; event: Record<string, unknown> } }
          | undefined;
        if (meta?.nousCollab) {
          emittedCollab.push(meta.nousCollab);
        }
      },
    };

    let workerCalls = 0;
    mockLlm.reset((req) => {
      workerCalls += 1;
      const promptText = extractAllText(req);
      if (workerCalls === 1) {
        expect(promptText).toContain("Stall Watchdog");
        return {
          toolCalls: [
            {
              id: "tc_unstuck_post",
              name: "swarm_post",
              arguments: {
                kind: "task_report",
                content: "Received watchdog nudge and completed task! @coordinator",
              },
            },
          ],
        };
      }
      return { text: "Recovered cleanly." };
    });

    const coordinator = new PiSwarmCoordinator({
      agentDir,
      sessionDir,
      stallThresholdMs: 80,
      watchdogIntervalMs: 30,
      getParentContext: () => ({
        sessionId: "sess_watchdog_test",
        cwd: repoDir,
        readOnly: false,
        planMode: false,
        currentModeId: "default",
        permissionMode: "full_access",
        permissionModeExplicit: true,
        bypassPermissions: true,
        verifiedHubMcpServerNames: new Set(),
        activeClient: fakeClient as never,
        lastClient: fakeClient as never,
        model: modelRuntime.getModel("openai-proxy", "gpt-5-coder"),
        thinkingLevel: "medium",
        modelRuntime,
        settingsManager,
      }),
    });

    try {
      coordinator.activateForTurn({
        command: "swarm",
        goal: "Test 0-LLM stall watchdog",
        stallThresholdMs: 80,
      });

      // Add coder WITHOUT brief -> starts waiting, 0 LLM calls so far!
      await coordinator.handleRosterTool({
        action: "add",
        handle: "coder",
        role: "coder",
      });
      // Park coordinator in waiting state too and create an open task assigned to coder -> circular_wait / unanswered_mention
      coordinator.handleGoalTool("coordinator", {
        action: "upsert_task",
        taskId: "t_stall",
        title: "Stalled task",
        assigneeHandle: "coder",
        status: "todo",
      });
      // Coordinator posts @coder mention; manually keep coder waiting by posting an owner/coord mention?
      // Better: let coordinator post a brief mentioning @coder? No, that wakes coder immediately.
      // Leaving all non-owner members waiting while `t_stall` is open triggers circular_wait with 0 LLM calls!
      const waitPromise = coordinator.handleWaitTool("coordinator", {
        sinceSeq: 1,
        timeoutMs: 5_000,
      });

      // Confirm 0 LLM calls occurred before watchdog triggers!
      expect(mockLlm.requests).toHaveLength(0);

      // Watchdog timer fires automatically in ~80-120ms, emits `stall_nudge` with 0 LLM calls, and wakes coordinator!
      await waitFor(
        () => emittedCollab.some((e) => e.event.type === "stall_nudge"),
        3_000,
        "ZeroLlmStallWatchdog stall_nudge emission",
      );

      const nudgeEv = emittedCollab.find((e) => e.event.type === "stall_nudge")!;
      expect(nudgeEv.event.cause).toBe("unanswered_mention");
      expect(nudgeEv.event.targetHandle).toBe("coordinator");
      expect(nudgeEv.event.escalatedToOwner).toBe(false);

      // Because coordinator was parked in `swarm_wait`, the watchdog woke coordinator with 0 LLM calls!
      const waitRes = await waitPromise;
      expect((waitRes.stallNudges as unknown[]).length).toBeGreaterThanOrEqual(1);
      expect(mockLlm.requests).toHaveLength(0);

      // Now verify worker-targeted stall_nudge wakes @coder with `[Stall Watchdog Nudges]`!
      // Coordinator posts mentioning @coder; coder stalls on its first response (doesn't post to board),
      // then watchdog fires `unanswered_mention` targeting `@coder` with 0 LLM tokens and wakes `@coder` to recover.
      let coderTurns = 0;
      mockLlm.reset((req) => {
        coderTurns += 1;
        const promptText = extractAllText(req);
        if (coderTurns === 1) {
          // Simulate a worker that finishes its turn without answering the @mention on the board
          return { text: "Forgot to post to the board." };
        }
        // Second turn MUST be triggered by the 0-LLM Stall Watchdog nudge!
        expect(promptText).toContain("Stall Watchdog");
        return {
          toolCalls: [
            {
              id: "tc_unstuck_post",
              name: "swarm_post",
              arguments: {
                kind: "task_report",
                content: "Received watchdog nudge and completed task! @coordinator",
              },
            },
          ],
        };
      });

      coordinator.handlePostTool("coordinator", {
        kind: "chat",
        content: "@coder please finish t_stall",
      });

      await waitFor(
        () =>
          emittedCollab.some(
            (e) =>
              e.event.type === "stall_nudge" &&
              e.event.targetHandle === "coder" &&
              e.event.cause === "unanswered_mention",
          ),
        4_000,
        "ZeroLlmStallWatchdog worker-targeted unanswered_mention stall_nudge",
      );

      await waitFor(
        () =>
          emittedCollab.some(
            (e) =>
              e.event.type === "board_post" &&
              (e.event.post as { authorHandle?: string })?.authorHandle === "coder",
          ),
        5_000,
        "coder waking from stall_nudge and posting recovery",
      );
      expect(coderTurns).toBeGreaterThanOrEqual(2);
      expect(workerCalls).toBe(0);
    } finally {
      await coordinator.dispose();
      await modelRuntime.dispose();
    }
  });

  it("4. supports owner mid-flight board post injection (_session/collab_post & steer fallback) and clean cancel leaving 0 orphan worktrees", async () => {
    const { agentDir, sessionDir, repoDir } = makeSandbox("nous-pi-swarm-owner-cancel");
    await initTempGitRepo(repoDir);

    const adapter = new AcpProviderAdapter(
      buildPiAcpLaunchConfig({
        executable: PI_ACP_CLI_DIST,
        piAgentDir: agentDir,
        idleTimeoutMs: 60_000,
      }),
    );

    try {
      // Part A: Mid-flight owner `_session/collab_post` wakes parked coordinator & worker
      let coordStep = 0;
      let coderSawOwnerPivot = false;
      mockLlm.reset((req) => {
        const sys = extractSystemText(req);
        const all = extractAllText(req);
        if (sys.includes('You are swarm worker "@coder"')) {
          if (all.includes("OWNER_PIVOT_V2")) {
            coderSawOwnerPivot = true;
            return {
              toolCalls: [
                {
                  id: "tc_coder_pivot_ack",
                  name: "swarm_post",
                  arguments: { kind: "finding", content: "Switched to V2 per owner! @coordinator" },
                },
              ],
            };
          }
          return { text: "Coder ack." };
        }
        coordStep += 1;
        if (coordStep === 1) {
          return {
            toolCalls: [
              {
                id: "tc_tw_add_coder",
                name: "swarm_roster",
                arguments: { action: "add", handle: "coder", role: "coder", workspace: "worktree_cow" },
              },
            ],
          };
        }
        if (coordStep === 2) {
          return {
            toolCalls: [
              {
                id: "tc_tw_wait_owner",
                name: "swarm_wait",
                arguments: { sinceSeq: 1, timeoutMs: 10_000 },
              },
            ],
          };
        }
        if (coordStep === 3 && !all.includes("Switched to V2 per owner!")) {
          return {
            toolCalls: [
              {
                id: "tc_tw_wait_coder",
                name: "swarm_wait",
                arguments: { mentionsOnly: true, timeoutMs: 10_000 },
              },
            ],
          };
        }
        return { text: "Teamwork completed after owner pivot." };
      });

      const events: CanonicalTurnEvent[] = [];
      let coderAdded = false;
      const runPromise = adapter.runTurn({
        runId: "pi-teamwork-owner-post",
        cwd: repoDir,
        prompt: "/teamwork Build algorithm with live owner guidance",
        permissionLevel: "L1",
        acpPermissionPolicy: "bypass",
        onEvent: (ev) => {
          events.push(ev);
          if (
            ev.type === "collab_room_event" &&
            ev.event.type === "member_upsert" &&
            ev.event.member.handle === "coder"
          ) {
            coderAdded = true;
          }
        },
      });

      await waitFor(() => coderAdded, 5_000, "coder added to teamwork swarm");
      // Small delay so coordinator enters swarm_wait
      await new Promise((r) => setTimeout(r, 120));

      const postRes = await adapter.sendCollabPost("pi-teamwork-owner-post", {
        content: "@coder OWNER_PIVOT_V2 please adopt v2",
      });
      expect(postRes.accepted).toBe(true);
      expect(postRes.mode).toBe("collab_post");

      // Also verify `steer()` mid-flight fallback routes into the active Swarm board as owner post
      const steerRes = await adapter.steer(
        "pi-teamwork-owner-post",
        "Owner steer note for @coordinator",
      );
      expect(steerRes.delivered).toBe(true);

      const turnRes = await runPromise;
      expect(turnRes.finalText).toContain("Teamwork completed after owner pivot.");
      expect(coderSawOwnerPivot).toBe(true);

      const ownerPostEv = events.find(
        (e) =>
          e.type === "collab_room_event" &&
          e.event.type === "board_post" &&
          e.event.post.authorHandle === "owner" &&
          e.event.post.content.includes("OWNER_PIVOT_V2"),
      );
      expect(ownerPostEv).toBeDefined();
      const steerOwnerPostEv = events.find(
        (e) =>
          e.type === "collab_room_event" &&
          e.event.type === "board_post" &&
          e.event.post.authorHandle === "owner" &&
          e.event.post.content.includes("Owner steer note"),
      );
      expect(steerOwnerPostEv).toBeDefined();

      // Verify board.jsonl persisted the owner post
      const swarmsRoot = join(sessionDir, "swarms");
      const roomDirs = readdirSync(swarmsRoot);
      expect(roomDirs.length).toBeGreaterThanOrEqual(1);

      // Part B: Cancel active `/swarm` with a `worktree_cow` worker mid-flight -> 0 orphan worktrees
      let cancelStep = 0;
      let wtWorkerSpawned = false;
      mockLlm.reset((req) => {
        const sys = extractSystemText(req);
        if (sys.includes('You are swarm worker "@coder"')) {
          return { delayMs: 15_000, text: "never reached" };
        }
        cancelStep += 1;
        if (cancelStep === 1) {
          return {
            toolCalls: [
              {
                id: "tc_cancel_add",
                name: "swarm_roster",
                arguments: {
                  action: "add",
                  handle: "coder",
                  role: "coder",
                  workspace: "worktree_cow",
                  brief: "Long running task",
                },
              },
            ],
          };
        }
        return {
          toolCalls: [
            {
              id: "tc_cancel_wait",
              name: "swarm_wait",
              arguments: { sinceSeq: 1, timeoutMs: 20_000 },
            },
          ],
        };
      });

      const cancelAc = new AbortController();
      const cancelTurn = adapter.runTurn({
        runId: "pi-swarm-cancel-1",
        cwd: repoDir,
        nativeSessionRef: turnRes.sessionId,
        prompt: "/swarm Long worktree task to cancel",
        permissionLevel: "L1",
        acpPermissionPolicy: "bypass",
        signal: cancelAc.signal,
        onEvent: (ev) => {
          if (
            ev.type === "collab_room_event" &&
            ev.event.type === "member_upsert" &&
            ev.event.member.handle === "coder" &&
            ev.event.member.worktreeBranch
          ) {
            wtWorkerSpawned = true;
          }
        },
      });

      await waitFor(() => wtWorkerSpawned, 5_000, "worktree_cow worker spawned");
      // Verify worktree actually exists while active
      expect((await listWorktrees(repoDir)).length).toBeGreaterThanOrEqual(2);

      // Cancel mid-flight!
      const beforeCancelWts = await listWorktrees(repoDir);
      expect(beforeCancelWts.length).toBeGreaterThanOrEqual(2);
      const provisionedWtPaths = beforeCancelWts
        .map((w) => w.path)
        .filter((p) => p !== resolve(repoDir));

      cancelAc.abort();
      await cancelTurn.catch(() => undefined);

      // Guaranteed zero orphan worktrees AND zero temp dirs IMMEDIATELY after session/prompt resolves (no polling!)
      const afterCancelWts = await listWorktrees(repoDir);
      expect(afterCancelWts).toHaveLength(1);
      for (const wtPath of provisionedWtPaths) {
        expect(existsSync(wtPath)).toBe(false);
        expect(existsSync(dirname(wtPath))).toBe(false);
      }
    } finally {
      await adapter.dispose();
    }
  });
});
