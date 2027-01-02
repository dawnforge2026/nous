import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { CanonicalTurnEvent, SubagentDoneEvent, SubagentSpawnEvent } from "@nous/protocol";
import {
  AcpProviderAdapter,
  AcpWarmPool,
  NEUTRAL_WARM_POOL_CWD_KEY,
  SubagentTranscriptReader,
  buildAgyAcpLaunchConfig,
  classifyProviderError,
  computeEnvFingerprint,
  deriveAgySessionTasksDir,
  deriveAgySubagentLogUri,
  extractSubagentSpawnInputMeta,
  normalizeAcpUsage,
  normalizeAgyAppDataDir,
  resolveTurnUsageMetrics,
} from "./index.js";

const req = createRequire(import.meta.url);
const SDK_URL = pathToFileURL(req.resolve("@agentclientprotocol/sdk")).href;

describe("Phase 3 (PR-C): 4-CLI Runtime Stability, Subagent, Fork, Steer, Warm-Hit MCP & Usage/Error Fixes", () => {
  const tempDirs: string[] = [];
  const adapters: AcpProviderAdapter[] = [];
  const warmPools: AcpWarmPool[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const a of adapters.splice(0)) {
      await a.dispose();
    }
    for (const p of warmPools.splice(0)) {
      await p.dispose();
    }
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("aligns normalizeAgyAppDataDir default baseDir with resolveAgyBrainDir (no .gemini/.gemini double nesting)", () => {
    const targetAppData = join(homedir(), ".gemini", "nous-phase3-agy");
    expect(normalizeAgyAppDataDir(targetAppData)).toBe("nous-phase3-agy");

    const cfg = buildAgyAcpLaunchConfig({
      executable: "agy",
      appDataDir: targetAppData,
    });
    const args = cfg.args ?? [];
    const appDataIdx = args.indexOf("--app-data-dir");
    expect(appDataIdx).toBeGreaterThanOrEqual(0);
    expect(args[appDataIdx + 1]).toBe("nous-phase3-agy");

    const subUuid = "11111111-2222-3333-4444-555555555555";
    const logUri = deriveAgySubagentLogUri(cfg, subUuid);
    const tasksDir = deriveAgySessionTasksDir(cfg, subUuid);
    expect(logUri).toBeDefined();
    expect(tasksDir).toBeDefined();
    const expectedBrain = resolve(homedir(), ".gemini", "nous-phase3-agy", "brain");
    expect(tasksDir).toBe(resolve(expectedBrain, subUuid, ".system_generated", "tasks"));
    expect(tasksDir).not.toContain(join(".gemini", ".gemini"));
    expect(logUri).toBe(
      pathToFileURL(resolve(expectedBrain, subUuid, ".system_generated", "logs", "transcript.jsonl"))
        .href,
    );
  });

  it("SubagentTranscriptReader processes >2500-line UTF-8 transcripts across multiple polls with zero dropped lines", () => {
    const dir = makeTempDir("nous-p3-transcript-");
    const transcriptPath = join(dir, "transcript.jsonl");
    const totalLines = 2560;
    const lines: string[] = [];
    for (let i = 1; i <= totalLines; i++) {
      if (i === totalLines) {
        lines.push(
          JSON.stringify({
            type: "PLANNER_RESPONSE",
            source: "MODEL",
            step_index: i,
            input_tokens: 10,
            output_tokens: 5,
            content: `Final UTF-8 报告 🚀 line ${i}`,
            tool_calls: [
              {
                name: "send_message",
                args: { Recipient: "parent", Message: `Final report at line ${totalLines}` },
              },
            ],
          }),
        );
      } else {
        lines.push(
          JSON.stringify({
            type: "PLANNER_RESPONSE",
            source: "MODEL",
            step_index: i,
            input_tokens: 10,
            output_tokens: 2,
            content: `Step ${i} — 进度测试 ✅`,
          }),
        );
      }
    }
    writeFileSync(transcriptPath, `${lines.join("\n")}\n`, "utf-8");

    const reader = new SubagentTranscriptReader("sub-2560", pathToFileURL(transcriptPath).href);
    const poll1 = reader.poll();
    expect(poll1.events).toHaveLength(2000);
    expect(poll1.usage).toEqual({ inputTokens: 20_000, cachedTokens: 0, outputTokens: 4_000 });
    expect(poll1.finalReport).toBeUndefined();

    const poll2 = reader.poll();
    // Remaining 560 assistant messages + 1 final report event from line 2560
    expect(poll2.events.filter((e) => e.type === "subagent_message" && !e.isFinalReport)).toHaveLength(
      560,
    );
    expect(poll2.finalReport).toBe(`Final report at line ${totalLines}`);
    expect(poll2.usage).toEqual({
      inputTokens: 25_600,
      cachedTokens: 0,
      outputTokens: 2559 * 2 + 5,
    });

    // Subsequent poll finds nothing more to read
    const poll3 = reader.poll();
    expect(poll3.events).toHaveLength(0);
  });

  it("treats Claude Agent/Task with run_in_background=true as async launcher and keeps subagent running until completion", async () => {
    expect(
      extractSubagentSpawnInputMeta("Agent", "Agent", {
        description: "Async code audit",
        prompt: "Audit src/",
        run_in_background: true,
      }).isAsyncLauncher,
    ).toBe(true);
    expect(
      extractSubagentSpawnInputMeta("Task", "Task", {
        description: "Background test run",
        prompt: "Run tests",
        run_in_background: true,
      }).isAsyncLauncher,
    ).toBe(true);
    expect(
      extractSubagentSpawnInputMeta("Agent", "Agent", {
        description: "Sync agent",
        prompt: "Inspect file",
      }).isAsyncLauncher,
    ).toBe(false);

    const dir = makeTempDir("nous-p3-claude-bg-");
    const script = join(dir, "mock-claude-bg.mjs");
    writeFileSync(
      script,
      `
import * as acp from ${JSON.stringify(SDK_URL)};
import { Readable, Writable } from "node:stream";
const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
await acp
  .agent({ name: "mock-claude-bg", version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: { loadSession: true },
  }))
  .onRequest(acp.methods.agent.session.new, async () => ({ sessionId: "claude_bg_sess_1" }))
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: ctx.params.sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc_agent_1",
        name: "Agent",
        title: "Agent",
        rawInput: { description: "BG Researcher", prompt: "Inspect codebase", run_in_background: true },
      },
    });
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: ctx.params.sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc_agent_1",
        status: "completed",
        rawOutput: { agentId: "bg_agent_42", status: "launched" },
      },
    });
    // Emit a marker text_delta BEFORE the background agent finishes
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: ctx.params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "AFTER_LAUNCH" },
      },
    });
    return { stopReason: "end_turn" };
  })
  .connect(stream).closed;
`,
      "utf-8",
    );

    const adapter = new AcpProviderAdapter({
      id: "claude-acp",
      command: process.execPath,
      args: [script],
    });
    adapters.push(adapter);

    const events: CanonicalTurnEvent[] = [];
    await adapter.runTurn({
      cwd: dir,
      prompt: "spawn bg agent",
      onEvent: (e) => events.push(e),
    });

    const spawnIdx = events.findIndex(
      (e): e is SubagentSpawnEvent => e.type === "subagent_spawn" && e.subagentId === "bg_agent_42",
    );
    const launchToolEndIdx = events.findIndex(
      (e) => e.type === "tool_end" && e.callId === "tc_agent_1",
    );
    const afterLaunchTextIdx = events.findIndex(
      (e) => e.type === "text_delta" && e.text.includes("AFTER_LAUNCH"),
    );
    const doneIdx = events.findIndex(
      (e): e is SubagentDoneEvent => e.type === "subagent_done" && e.subagentId === "bg_agent_42",
    );

    expect(spawnIdx).toBeGreaterThanOrEqual(0);
    expect(launchToolEndIdx).toBeGreaterThanOrEqual(0);
    expect(afterLaunchTextIdx).toBeGreaterThan(launchToolEndIdx);
    // Must NOT emit subagent_done upon launcher tool_end; only after AFTER_LAUNCH at turn completion
    expect(doneIdx).toBeGreaterThan(afterLaunchTextIdx);
  });

  it("emits clean terminal done event on setup cancellation and settles open subagents as cancelled on cancel-grace timeout", async () => {
    const dir = makeTempDir("nous-p3-cancel-");
    const script = join(dir, "mock-cancel-grace.mjs");
    writeFileSync(
      script,
      `
import * as acp from ${JSON.stringify(SDK_URL)};
import { Readable, Writable } from "node:stream";
const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
await acp
  .agent({ name: "mock-cancel-grace", version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: {},
  }))
  .onRequest(acp.methods.agent.session.new, async () => ({ sessionId: "cancel_sess_1" }))
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: ctx.params.sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc_spawn_1",
        name: "invoke_subagent",
        title: "invoke_subagent",
        rawInput: { Role: "Stuck Worker", Prompt: "Work forever" },
      },
    });
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: ctx.params.sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc_spawn_1",
        status: "completed",
        rawOutput: { conversationId: "sub-grace-1" },
      },
    });
    // Intentionally ignore session/cancel and hang past the 2500ms cancel grace timeout
    await new Promise(() => {});
    return { stopReason: "end_turn" };
  })
  .connect(stream).closed;
`,
      "utf-8",
    );

    const adapter = new AcpProviderAdapter({
      id: "agy-acp",
      command: process.execPath,
      args: [script],
    });
    adapters.push(adapter);

    // 1. Pre-aborted setup cancellation still emits terminal done event
    const preAborted = new AbortController();
    preAborted.abort();
    const setupEvents: CanonicalTurnEvent[] = [];
    const setupRes = await adapter.runTurn({
      cwd: dir,
      prompt: "already cancelled",
      signal: preAborted.signal,
      onEvent: (e) => setupEvents.push(e),
    });
    expect(setupRes.stopReason).toBe("cancelled");
    expect(setupEvents.some((e) => e.type === "done")).toBe(true);

    // 2. Cancel-grace timeout emits subagent_done(cancelled) + terminal done event
    const graceAc = new AbortController();
    const graceEvents: CanonicalTurnEvent[] = [];
    const graceRes = await adapter.runTurn({
      cwd: dir,
      prompt: "hang with open subagent",
      signal: graceAc.signal,
      onEvent: (e) => {
        graceEvents.push(e);
        if (e.type === "subagent_spawn" && !graceAc.signal.aborted) {
          graceAc.abort();
        }
      },
    });
    expect(graceRes.stopReason).toBe("cancelled");
    const subDone = graceEvents.find(
      (e): e is SubagentDoneEvent => e.type === "subagent_done" && e.subagentId === "sub-grace-1",
    );
    expect(subDone).toBeDefined();
    expect(subDone!.status).toBe("cancelled");
    expect(graceEvents.some((e) => e.type === "done")).toBe(true);
  }, 15_000);

  it("fixes warm-hit Hub MCP attachment hole, AGY _meta.antigravity.systemPrompt in fork/warm-hit, neutral-CWD fork registration, and aborting in-flight session/fork", async () => {
    const dir = makeTempDir("nous-p3-fork-mcp-");
    const neutralDir = makeTempDir("nous-p3-neutral-");
    const script = join(dir, "mock-agy-fork-mcp.mjs");
    writeFileSync(
      script,
      `
import { createInterface } from "node:readline";
const log = [];
let seq = 0;
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try { req = JSON.parse(trimmed); } catch { return; }
  const { id, method, params } = req;
  if (id === undefined) return;
  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, fork: {} },
          mcpCapabilities: { http: true },
          _meta: { antigravity: { systemPrompt: { append: true } } },
        },
        agentInfo: { name: "mock-agy-fork-mcp", version: "1.0.0" },
      },
    });
    return;
  }
  if (method === "session/new") {
    seq += 1;
    log.push({ method: "new", mcpCount: (params.mcpServers ?? []).length, meta: params._meta ?? null });
    send({ jsonrpc: "2.0", id, result: { sessionId: "agy_sess_" + seq } });
    return;
  }
  if (method === "session/resume") {
    log.push({ method: "resume", sessionId: params.sessionId, mcpCount: (params.mcpServers ?? []).length, meta: params._meta ?? null });
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }
  if (method === "session/fork") {
    log.push({ method: "fork", sessionId: params.sessionId, meta: params._meta ?? null });
    if (params.sessionId === "hang_fork_ref") {
      return; // intentionally hang so AbortSignal test aborts it
    }
    seq += 1;
    send({ jsonrpc: "2.0", id, result: { sessionId: "agy_fork_" + seq } });
    return;
  }
  if (method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: JSON.stringify(log) },
        },
      },
    });
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: " + method } });
});
`,
      "utf-8",
    );

    const warmPool = new AcpWarmPool({ enabled: true, maxIdlePerProvider: 1, idleTtlMs: 60_000 });
    warmPools.push(warmPool);
    const adapter = new AcpProviderAdapter(
      { id: "agy-acp", command: process.execPath, args: [script] },
      { warmPool },
    );
    adapters.push(adapter);

    // Prewarm a neutral-CWD handle so forkSession uses a neutral-CWD warm handle
    const envFp = computeEnvFingerprint({
      command: process.execPath,
      args: [script],
      env: {},
      permissionLevel: "L1",
      acpPermissionPolicy: "auto_l1",
    });
    await warmPool.prewarm(
      { providerId: "agy-acp", cwdHashOrNeutral: NEUTRAL_WARM_POOL_CWD_KEY, envFingerprint: envFp },
      { providerId: "agy-acp", command: process.execPath, args: [script], cwd: neutralDir },
    );

    // Turn 1: NO Hub MCP, NO systemPrompt
    const t1 = await adapter.runTurn({
      cwd: dir,
      prompt: "turn 1",
      permissionLevel: "L1",
      onEvent: () => undefined,
    });
    expect(t1.sessionId).toBe("agy_sess_1");

    // Turn 2: SAME nativeSessionRef, NOW adds Hub MCP + AGY systemPrompt -> must NOT take warm hit!
    const t2 = await adapter.runTurn({
      cwd: dir,
      prompt: "turn 2",
      nativeSessionRef: "agy_sess_1",
      systemPrompt: "SOUL_PROMPT",
      permissionLevel: "L1",
      mcpServers: [
        { type: "http", name: "nous-hub", url: "http://127.0.0.1:8787/mcp/v1/sessions/s1", headers: [] },
      ],
      onEvent: () => undefined,
    });
    const logAfterT2 = JSON.parse(t2.finalText) as Array<Record<string, unknown>>;
    expect(logAfterT2.some((e) => e.method === "resume" && e.mcpCount === 1)).toBe(true);
    const resumeEntry = logAfterT2.find((e) => e.method === "resume");
    expect(resumeEntry?.meta).toEqual({ antigravity: { systemPrompt: { append: "SOUL_PROMPT" } } });

    // Fork with AGY _meta.antigravity.systemPrompt on the neutral-CWD warm handle
    const forked = await adapter.forkSession({
      cwd: dir,
      nativeSessionRef: "agy_sess_1",
      atTurn: 2,
      currentTurn: 2,
      systemPrompt: "FORK_SOUL",
      permissionLevel: "L1",
      mcpServers: [
        { type: "http", name: "nous-hub", url: "http://127.0.0.1:8787/mcp/v1/sessions/s2", headers: [] },
      ],
    });
    expect(forked.strategy).toBe("native_acp");
    expect(forked.nativeSessionRef).toBe("agy_fork_2");

    // Turn on forked session -> should hit entry.knownSessions directly (NO extra session/resume!)
    const tFork = await adapter.runTurn({
      cwd: dir,
      prompt: "turn on fork",
      nativeSessionRef: "agy_fork_2",
      systemPrompt: "FORK_SOUL",
      permissionLevel: "L1",
      mcpServers: [
        { type: "http", name: "nous-hub", url: "http://127.0.0.1:8787/mcp/v1/sessions/s2", headers: [] },
      ],
      onEvent: () => undefined,
    });
    const logAfterFork = JSON.parse(tFork.finalText) as Array<Record<string, unknown>>;
    const forkCall = logAfterFork.find((e) => e.method === "fork");
    expect(forkCall?.meta).toEqual({ antigravity: { systemPrompt: { append: "FORK_SOUL" } } });
    expect(logAfterFork.filter((e) => e.method === "resume" && e.sessionId === "agy_fork_2")).toHaveLength(
      0,
    );

    // Abort in-flight session/fork RPC promptly via AbortSignal
    const forkAc = new AbortController();
    const abortTimer = setTimeout(() => forkAc.abort(), 80);
    const startedAt = Date.now();
    const abortedFork = await adapter.forkSession({
      cwd: dir,
      nativeSessionRef: "hang_fork_ref",
      atTurn: 1,
      currentTurn: 1,
      permissionLevel: "L1",
      signal: forkAc.signal,
    });
    clearTimeout(abortTimer);
    expect(abortedFork).toEqual({
      strategy: "continuity_brief",
      nativeSessionRef: null,
      reason: "aborted",
    });
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  it("resets closedToolCallIds across prompt_followup steer rounds, catches failing session/steer notify, and handles model-switch effort re-apply without spamming effort-less providers", async () => {
    const dir = makeTempDir("nous-p3-steer-cfg-");

    // 1. Steer followup round reusing toolCallId "call_1"
    const steerScript = join(dir, "mock-steer-followup.mjs");
    writeFileSync(
      steerScript,
      `
import * as acp from ${JSON.stringify(SDK_URL)};
import { Readable, Writable } from "node:stream";
const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
let promptRound = 0;
await acp
  .agent({ name: "mock-steer-followup", version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: {},
  }))
  .onRequest(acp.methods.agent.session.new, async () => ({ sessionId: "steer_sess_1" }))
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    promptRound += 1;
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: ctx.params.sessionId,
      update: { sessionUpdate: "tool_call", toolCallId: "call_1", name: "read_file", title: "read_file", rawInput: { round: promptRound } },
    });
    await new Promise((r) => setTimeout(r, 40));
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: ctx.params.sessionId,
      update: { sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "completed", rawOutput: { round: promptRound } },
    });
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: ctx.params.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "round " + promptRound + " done" } },
    });
    return { stopReason: "end_turn" };
  })
  .connect(stream).closed;
`,
      "utf-8",
    );

    const steerAdapter = new AcpProviderAdapter({
      id: "codex-acp",
      command: process.execPath,
      args: [steerScript],
    });
    adapters.push(steerAdapter);

    const steerEvents: CanonicalTurnEvent[] = [];
    let steeredOnce = false;
    await steerAdapter.runTurn({
      runId: "run_steer_followup_1",
      cwd: dir,
      prompt: "round 1",
      onEvent: (e) => {
        steerEvents.push(e);
        if (e.type === "tool_start" && !steeredOnce) {
          steeredOnce = true;
          void steerAdapter.steer("run_steer_followup_1", "round 2 steer", { steerId: "st_1" });
        }
      },
    });
    const toolEnds = steerEvents.filter((e) => e.type === "tool_end" && e.callId === "call_1");
    expect(toolEnds).toHaveLength(2);

    // 2. Failing session/steer notify returns { delivered: false } without emitting steer_consumed
    const internal = steerAdapter as unknown as {
      activeRuns: Map<
        string,
        {
          sessionId: string;
          entry: {
            alive: boolean;
            supportsMetaSteeringRequest: boolean;
            supportsSessionSteerNotification: boolean;
            conn: { agent: { notify: () => Promise<void> } };
          };
          turn: { onEvent: (e: CanonicalTurnEvent) => void; queuedSteers: unknown[] };
        }
      >;
    };
    const failingSteerEvents: CanonicalTurnEvent[] = [];
    internal.activeRuns.set("run_broken_steer", {
      sessionId: "s_broken",
      entry: {
        alive: true,
        supportsMetaSteeringRequest: false,
        supportsSessionSteerNotification: true,
        conn: {
          agent: {
            notify: async () => {
              throw new Error("broken pipe");
            },
          },
        },
      },
      turn: { onEvent: (e) => failingSteerEvents.push(e), queuedSteers: [] },
    });
    const steerRes = await steerAdapter.steer("run_broken_steer", "hello");
    internal.activeRuns.delete("run_broken_steer");
    expect(steerRes).toEqual({ delivered: false, mode: "native_steer" });
    expect(failingSteerEvents.some((e) => e.type === "steer_consumed")).toBe(false);

    // 3. Model switch clears cached effort so target effort is re-applied; effort-less provider is not spammed
    const cfgScript = join(dir, "mock-cfg-options.mjs");
    writeFileSync(
      cfgScript,
      `
import * as acp from ${JSON.stringify(SDK_URL)};
import { Readable, Writable } from "node:stream";
const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
const hasEffort = process.env.MOCK_HAS_EFFORT === "1";
const setCalls = [];
let curModel = "model-a";
let curEffort = "medium";
const buildOptions = () => [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: curModel, options: [{ value: "model-a", name: "Model A" }, { value: "model-b", name: "Model B" }] },
  ...(hasEffort ? [{ id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: curEffort, options: [{ value: "medium", name: "Medium" }, { value: "high", name: "High" }] }] : []),
];
await acp
  .agent({ name: "mock-cfg", version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: { loadSession: true },
  }))
  .onRequest(acp.methods.agent.session.new, async () => ({
    sessionId: "cfg_sess_1",
    configOptions: buildOptions(),
  }))
  .onRequest(acp.methods.agent.session.setConfigOption, async (ctx) => {
    setCalls.push({ configId: ctx.params.configId, value: ctx.params.value });
    if (ctx.params.configId === "model") {
      curModel = ctx.params.value;
      curEffort = "medium"; // simulate provider resetting effort on model change
    } else if (ctx.params.configId === "effort") {
      if (!hasEffort) throw new Error("effort unsupported");
      curEffort = ctx.params.value;
    }
    return { configOptions: buildOptions() };
  })
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: ctx.params.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(setCalls) } },
    });
    return { stopReason: "end_turn" };
  })
  .connect(stream).closed;
`,
      "utf-8",
    );

    const withEffortAdapter = new AcpProviderAdapter({
      id: "codex-acp",
      command: process.execPath,
      args: [cfgScript],
      extraEnv: { MOCK_HAS_EFFORT: "1" },
    });
    adapters.push(withEffortAdapter);

    const r1 = await withEffortAdapter.runTurn({
      cwd: dir,
      prompt: "t1",
      model: "model-a",
      effort: "high",
      onEvent: () => undefined,
    });
    const r2 = await withEffortAdapter.runTurn({
      cwd: dir,
      prompt: "t2",
      nativeSessionRef: r1.sessionId,
      model: "model-b",
      effort: "high",
      onEvent: () => undefined,
    });
    const callsWithEffort = JSON.parse(r2.finalText) as Array<{ configId: string; value: string }>;
    // Turn 1 sets model-a + high; Turn 2 switches to model-b and MUST re-apply effort=high!
    expect(callsWithEffort).toEqual([
      { configId: "model", value: "model-a" },
      { configId: "effort", value: "high" },
      { configId: "model", value: "model-b" },
      { configId: "effort", value: "high" },
    ]);

    const noEffortAdapter = new AcpProviderAdapter({
      id: "agy-acp",
      command: process.execPath,
      args: [cfgScript],
      extraEnv: { MOCK_HAS_EFFORT: "0" },
    });
    adapters.push(noEffortAdapter);

    const ne1 = await noEffortAdapter.runTurn({
      cwd: dir,
      prompt: "t1",
      model: "model-a",
      effort: "high",
      onEvent: () => undefined,
    });
    const ne2 = await noEffortAdapter.runTurn({
      cwd: dir,
      prompt: "t2",
      nativeSessionRef: ne1.sessionId,
      model: "model-b",
      effort: "high",
      onEvent: () => undefined,
    });
    const callsNoEffort = JSON.parse(ne2.finalText) as Array<{ configId: string; value: string }>;
    // Zero failing fallback setConfigOption("effort") calls!
    expect(callsNoEffort.filter((c) => c.configId === "effort")).toHaveLength(0);
    expect(callsNoEffort).toEqual([
      { configId: "model", value: "model-a" },
      { configId: "model", value: "model-b" },
    ]);
  });

  it("normalizes usage with explicitUncached + cachedWrite, avoids overcounting cumulative costUsd, and parses retry-after minutes accurately", () => {
    // 1. normalizeAcpUsage honors explicitUncached when inputIsExclusive === false and cachedWrite > 0
    const normalized = normalizeAcpUsage(
      {
        inputTokens: 10_000,
        uncachedInputTokens: 2_000,
        cachedReadTokens: 6_000,
        cachedWriteTokens: 2_000,
        outputTokens: 500,
        totalTokens: 10_500,
      },
      "codex-acp",
    );
    expect(normalized).toEqual({
      inputTokens: 10_000,
      uncachedInputTokens: 2_000,
      cachedTokens: 6_000,
      outputTokens: 500,
    });

    // 2. resolveTurnUsageMetrics uses latest cumulative costUsd instead of summing all intermediate updates
    const cumulativeResolved = resolveTurnUsageMetrics({
      promptUsage: { inputTokens: 30_000, cachedTokens: 15_000, outputTokens: 1_200 },
      usageUpdates: [
        { inputTokens: 10_000, cachedTokens: 0, outputTokens: 400, costUsd: 0.01 },
        { inputTokens: 20_000, cachedTokens: 8_000, outputTokens: 800, costUsd: 0.025 },
        { inputTokens: 30_000, cachedTokens: 15_000, outputTokens: 1_200, costUsd: 0.04 },
      ],
      explicitCumulative: true,
    });
    expect(cumulativeResolved?.costUsd).toBeCloseTo(0.04, 6);

    // Per-step updates still sum costUsd properly
    const perStepResolved = resolveTurnUsageMetrics({
      promptUsage: { inputTokens: 20_000, cachedTokens: 0, outputTokens: 800 },
      usageUpdates: [
        { inputTokens: 10_000, cachedTokens: 0, outputTokens: 400, costUsd: 0.01 },
        { inputTokens: 10_000, cachedTokens: 0, outputTokens: 400, costUsd: 0.015 },
      ],
    });
    expect(perStepResolved?.costUsd).toBeCloseTo(0.025, 6);

    // 3. error-classifier parses "try again in 5 minutes" to 300_000ms (not 5_000ms)
    const minErr = classifyProviderError(new Error("HTTP 429 rate limit: try again in 5 minutes"));
    expect(minErr.errorClass).toBe("rate_limit");
    expect(minErr.retryAfterMs).toBe(300_000);

    const msErr = classifyProviderError(new Error("429 too many requests, wait 750ms"));
    expect(msErr.retryAfterMs).toBe(750);

    const bareSecErr = classifyProviderError(new Error("429 too many requests, retry-after: 12"));
    expect(bareSecErr.retryAfterMs).toBe(12_000);
  });

  it("AcpWarmPool.evictForProvider and AcpProviderAdapter.evictIdleWorkers evict only the target provider", async () => {
    const dir = makeTempDir("nous-p3-evict-");
    const script = join(dir, "mock-evict.mjs");
    writeFileSync(
      script,
      `
import * as acp from ${JSON.stringify(SDK_URL)};
import { Readable, Writable } from "node:stream";
const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
await acp
  .agent({ name: "mock-evict", version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({ protocolVersion: acp.PROTOCOL_VERSION, agentCapabilities: {} }))
  .onRequest(acp.methods.agent.session.new, async () => ({ sessionId: "ev_sess" }))
  .onRequest(acp.methods.agent.session.prompt, async () => ({ stopReason: "end_turn" }))
  .connect(stream).closed;
`,
      "utf-8",
    );

    const warmPool = new AcpWarmPool({ enabled: true, maxIdlePerProvider: 2, idleTtlMs: 60_000 });
    warmPools.push(warmPool);
    await warmPool.prewarm(
      { providerId: "codex-acp", cwdHashOrNeutral: NEUTRAL_WARM_POOL_CWD_KEY, envFingerprint: "fp1" },
      { providerId: "codex-acp", command: process.execPath, args: [script], cwd: dir },
    );
    await warmPool.prewarm(
      { providerId: "agy-acp", cwdHashOrNeutral: NEUTRAL_WARM_POOL_CWD_KEY, envFingerprint: "fp2" },
      { providerId: "agy-acp", command: process.execPath, args: [script], cwd: dir },
    );

    expect(warmPool.getStats().idleByProvider).toEqual({ "codex-acp": 1, "agy-acp": 1 });

    const evicted = await warmPool.evictForProvider("codex-acp");
    expect(evicted).toBe(1);
    expect(warmPool.getStats().idleByProvider).toEqual({ "agy-acp": 1 });
  });
});
