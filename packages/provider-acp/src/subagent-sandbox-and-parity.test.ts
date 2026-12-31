import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CanonicalTurnEvent } from "@nous/protocol";
import {
  AcpProviderAdapter,
  computePoolKey,
  extractSubagentOutputMeta,
  extractToolCallUpdateOutput,
  resolveEffectiveSpawnArgs,
} from "./acp-adapter.js";
import {
  buildAgyAcpLaunchConfig,
  createAgyAcpLauncherConfig,
  discoverInstalledAcpProviders,
  normalizeAdditionalReadDirs,
} from "./launchers.js";

describe("Subagent sandbox mounting, ToolCallUpdate.content extraction, FIFO correlation & multi-provider parity", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  it("generates repeatable --add-dir args with deduplication and graceful missing-path handling", () => {
    const baseDir = join(tmpdir(), `nous-add-dir-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    const dirA = join(baseDir, "repo-a");
    const dirB = join(baseDir, "repo-b");
    const missingDir = join(baseDir, "does-not-exist");
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    cleanups.push(() => rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    // 1. Omitted or empty additionalReadDirs -> zero --add-dir flags
    const plain = createAgyAcpLauncherConfig({ executable: "agy" });
    expect(plain.args).toEqual(["acp"]);
    expect(plain.additionalReadDirs).toBeUndefined();

    const empty = buildAgyAcpLaunchConfig({ executable: "agy", additionalReadDirs: ["", "   "] });
    expect(empty.args).toEqual(["acp"]);
    expect(empty.additionalReadDirs).toBeUndefined();

    // 2. Repeatable --add-dir with normalization & deduplication
    const withDirs = createAgyAcpLauncherConfig({
      executable: "agy",
      additionalReadDirs: [dirA, ` ${dirB} `, dirA, join(dirA, "."), ""],
    });
    expect(withDirs.args).toEqual(["acp", "--add-dir", resolve(dirA), "--add-dir", resolve(dirB)]);
    expect(withDirs.additionalReadDirs).toEqual([resolve(dirA), resolve(dirB)]);

    // 3. ignoreMissingReadDirs drops non-existent dirs gracefully without throwing
    const filtered = createAgyAcpLauncherConfig({
      executable: "agy",
      additionalReadDirs: [dirA, missingDir, dirB],
      ignoreMissingReadDirs: true,
    });
    expect(filtered.args).toEqual(["acp", "--add-dir", resolve(dirA), "--add-dir", resolve(dirB)]);
    expect(normalizeAdditionalReadDirs([dirA, missingDir], { onlyExisting: true })).toEqual([
      resolve(dirA),
    ]);

    // 4. Pool key stays IDENTICAL when additionalReadDirs is empty/omitted (preserving warm worker reuse)
    const keyNone = computePoolKey("agy-acp", dirA, null, "L1", "auto_l1");
    const keyEmpty = computePoolKey("agy-acp", dirA, null, "L1", "auto_l1", []);
    const keyWithB = computePoolKey("agy-acp", dirA, null, "L1", "auto_l1", [dirB]);
    expect(keyEmpty).toBe(keyNone);
    expect(keyWithB).not.toBe(keyNone);

    // 5. resolveEffectiveSpawnArgs merges config + per-turn dirs and skips missing paths at runtime
    const spawnArgs = resolveEffectiveSpawnArgs(
      withDirs,
      "L1",
      "strict_ask",
      [missingDir, dirB],
      { ignoreMissingReadDirs: true },
    );
    expect(spawnArgs).toEqual(["acp", "--add-dir", resolve(dirA), "--add-dir", resolve(dirB)]);

    // 6. Custom ProfileProviderConfig with additionalReadDirs propagates cleanly
    const discovered = discoverInstalledAcpProviders({
      lookupExecutable: () => null,
      customProviders: [
        {
          id: "agy-acp",
          command: "agy",
          args: ["acp"],
          allowlistEnvKeys: [],
          extraEnv: {},
          additionalReadDirs: [dirA, dirB, dirA],
        },
      ],
    });
    expect(discovered[0]?.args).toEqual(["acp", "--add-dir", resolve(dirA), "--add-dir", resolve(dirB)]);
  });

  it("extracts ToolCallUpdate.content when rawOutput is missing or empty {} while preserving non-empty rawOutput", () => {
    const payloadJson = JSON.stringify({
      conversationId: "11111111-2222-4333-8444-555555555555",
      workspaceUris: ["file:///workspace/app", "file:///workspace/lib"],
      logAbsoluteUri: "file:///tmp/subagent.log",
    });

    // Empty {} rawOutput falls back to u.content nested text block
    const extracted = extractToolCallUpdateOutput({
      rawOutput: {},
      content: [{ type: "content", content: { type: "text", text: payloadJson } }],
    });
    expect(extracted).toBe(payloadJson);
    expect(extractSubagentOutputMeta(extracted)).toEqual({
      subagentId: "11111111-2222-4333-8444-555555555555",
      workspaceUris: ["file:///workspace/app", "file:///workspace/lib"],
      logAbsoluteUri: "file:///tmp/subagent.log",
    });

    // Missing rawOutput with plain text + diff + terminal items
    const mixed = extractToolCallUpdateOutput({
      content: [
        { type: "text", text: "Line one" },
        { type: "diff", path: "src/foo.ts", newText: "export const x = 1;" },
        { type: "terminal", terminalId: "term_9" },
      ],
    });
    expect(String(mixed)).toContain("Line one");
    expect(String(mixed)).toContain("Diff: src/foo.ts");
    expect(String(mixed)).toContain("Terminal: term_9");

    // Non-empty rawOutput wins over content
    const direct = extractToolCallUpdateOutput({
      rawOutput: { conversationId: "22222222-2222-4333-8444-555555555555" },
      content: [{ type: "content", content: { type: "text", text: "ignored" } }],
    });
    expect(direct).toEqual({ conversationId: "22222222-2222-4333-8444-555555555555" });
  });

  it("strips and summarizes MCP inline image base64 blocks in both content and rawOutput so zero raw base64 leaks to persistence", () => {
    const rawBytes = Buffer.from("fake-jpeg-binary-payload-for-zero-base64-persistence-test");
    const fakeBase64 = rawBytes.toString("base64");
    const artifactMeta = JSON.stringify({
      artifactId: "art_shot_1",
      downloadUrl: "http://127.0.0.1:3456/api/v1/artifacts/art_shot_1?token=abc",
    });

    // 1. content array containing text + direct image block & nested content image block
    const fromContent = extractToolCallUpdateOutput({
      rawOutput: {},
      content: [
        { type: "content", content: { type: "text", text: artifactMeta } },
        { type: "image", data: fakeBase64, mimeType: "image/jpeg" },
        { type: "content", content: { type: "image", data: fakeBase64, mimeType: "image/png" } },
      ],
    });
    expect(typeof fromContent).toBe("string");
    expect(String(fromContent)).toContain("art_shot_1");
    expect(String(fromContent)).toContain(`[image: image/jpeg, ${rawBytes.byteLength}B]`);
    expect(String(fromContent)).toContain(`[image: image/png, ${rawBytes.byteLength}B]`);
    expect(String(fromContent)).not.toContain(fakeBase64);

    // 2. rawOutput carrying full MCP tool result object with inline image block & data URI
    const fromRaw = extractToolCallUpdateOutput({
      rawOutput: {
        isError: false,
        content: [
          { type: "text", text: artifactMeta },
          { type: "image", data: fakeBase64, mimeType: "image/jpeg" },
        ],
        previewUri: `data:image/png;base64,${fakeBase64}`,
      },
    });
    const serializedRaw = JSON.stringify(fromRaw);
    expect(serializedRaw).toContain("art_shot_1");
    expect(serializedRaw).toContain(`[image: image/jpeg, ${rawBytes.byteLength}B]`);
    expect(serializedRaw).toContain(`[image: image/png, ${rawBytes.byteLength}B]`);
    expect(serializedRaw).not.toContain(fakeBase64);
  });

  it("recovers invoke_subagent u.content output, tracks error clusters, and emits true per-subagent completion timing on send_message & manage_subagents(kill)", async () => {
    const dir = join(tmpdir(), `nous-acp-sub-timing-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const sub1 = "aaaaaaaa-1111-4222-8333-444444444444";
    const sub2 = "bbbbbbbb-1111-4222-8333-444444444444";
    const mockScript = join(dir, "mock-agy-content-subagents.mjs");
    writeFileSync(
      mockScript,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion ?? 1,
        agentCapabilities: { loadSession: false, mcpCapabilities: { http: false } },
      },
    });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp_sess_timing_1" } });
  } else if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    // Spawn sub1 & sub2 where rawOutput is {} and real payload is inside content!
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call_spawn_1",
          name: "invoke_subagent",
          title: "Run invoke_subagent",
          rawInput: { TypeName: "research", Role: "Backend Auditor", Model: "gemini-2.5-pro", Prompt: "Audit backend APIs carefully" },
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
          toolCallId: "call_spawn_1",
          status: "completed",
          rawOutput: {},
          content: [{ type: "content", content: { type: "text", text: JSON.stringify({ conversationId: "${sub1}", workspaceUris: ["file:///repo/backend"] }) } }],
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
          toolCallId: "call_spawn_2",
          name: "invoke_subagent",
          title: "invoke_subagent",
          rawInput: { TypeName: "research", Role: "Stalled Worker", Prompt: "Inspect legacy module" },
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
          toolCallId: "call_spawn_2",
          status: "completed",
          rawOutput: {},
          content: [{ type: "content", content: { type: "text", text: JSON.stringify({ conversationId: "${sub2}" }) } }],
        },
      },
    });

    // Sub1 hits 5 consecutive file-not-exist errors -> highErrorRate + errorGroups
    for (let i = 1; i <= 5; i++) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "${sub1}:read_" + i,
            name: "read_file",
            title: "read_file",
            rawInput: { Path: "/missing/file_" + i + ".ts" },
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
            toolCallId: "${sub1}:read_" + i,
            status: "failed",
            rawOutput: {},
            content: [{ type: "content", content: { type: "text", text: "Error: ENOENT file does not exist: /missing/file_" + i + ".ts" } }],
          },
        },
      });
    }

    // Sub1 reports back to parent via send_message -> immediate subagent_done!
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "${sub1}:send_1",
          name: "send_message",
          title: "send_message",
          rawInput: { Recipient: "parent-conv", Message: "## Backend Audit Complete\\nFound 2 API issues." },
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
          toolCallId: "${sub1}:send_1",
          status: "completed",
          rawOutput: "delivered",
        },
      },
    });

    await wait(220);

    // Parent kills sub2 via manage_subagents -> immediate cancelled subagent_done with distinct timestamp!
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call_manage_1",
          name: "manage_subagents",
          title: "Run manage_subagents",
          rawInput: { Action: "kill", ConversationIds: ["${sub2}"] },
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
          toolCallId: "call_manage_1",
          status: "completed",
          rawOutput: {},
          content: [{ type: "content", content: { type: "text", text: "Killed 1 subagent" } }],
        },
      },
    });

    await wait(120);
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All settled." } },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf-8",
    );

    const adapter = new AcpProviderAdapter({
      id: "mock-agy-content",
      command: process.execPath,
      args: [mockScript],
      initializeTimeoutMs: 10_000,
    });
    cleanups.push(() => adapter.dispose());

    const events: CanonicalTurnEvent[] = [];
    const res = await adapter.runTurn({
      cwd: dir,
      prompt: "Audit backend",
      onEvent: (e) => events.push(e),
    });
    expect(res.finalText).toBe("All settled.");

    // Spawn tool_start & manage_subagents classified strictly as "subagent"
    const spawnStart = events.find((e) => e.type === "tool_start" && e.callId === "call_spawn_1");
    expect(spawnStart && spawnStart.type === "tool_start" ? spawnStart.toolCategory : undefined).toBe("subagent");
    const manageStart = events.find((e) => e.type === "tool_start" && e.callId === "call_manage_1");
    expect(manageStart && manageStart.type === "tool_start" ? manageStart.toolCategory : undefined).toBe("subagent");

    // tool_end output recovered from u.content (not "{}")
    const spawnEnd = events.find((e) => e.type === "tool_end" && e.callId === "call_spawn_1");
    expect(spawnEnd && spawnEnd.type === "tool_end" ? spawnEnd.output : "").toContain(sub1);

    // subagent_spawn carries workspaceUris, role, model, prompt, promptPreview
    const sub1Spawn = events.find((e) => e.type === "subagent_spawn" && e.subagentId === sub1);
    expect(sub1Spawn).toMatchObject({
      type: "subagent_spawn",
      subagentId: sub1,
      role: "Backend Auditor",
      agentType: "research",
      model: "gemini-2.5-pro",
      prompt: "Audit backend APIs carefully",
      workspaceUris: ["file:///repo/backend"],
    });

    // subagent_progress emitted on error milestone
    const sub1Progress = events.filter((e) => e.type === "subagent_progress" && e.subagentId === sub1);
    expect(sub1Progress.length).toBeGreaterThanOrEqual(1);

    // Sub1 completed immediately on send_message BEFORE manage_subagents(kill) even started!
    const done1Idx = events.findIndex((e) => e.type === "subagent_done" && e.subagentId === sub1);
    const manageStartIdx = events.findIndex((e) => e.type === "tool_start" && e.callId === "call_manage_1");
    const done2Idx = events.findIndex((e) => e.type === "subagent_done" && e.subagentId === sub2);
    const doneTurnIdx = events.findIndex((e) => e.type === "done");
    expect(done1Idx).toBeGreaterThan(-1);
    expect(manageStartIdx).toBeGreaterThan(done1Idx);
    expect(done2Idx).toBeGreaterThan(manageStartIdx);
    expect(doneTurnIdx).toBeGreaterThan(done2Idx);

    const done1 = events[done1Idx] as Extract<CanonicalTurnEvent, { type: "subagent_done" }>;
    const done2 = events[done2Idx] as Extract<CanonicalTurnEvent, { type: "subagent_done" }>;
    expect(done1.status).toBe("completed");
    expect(done1.stepCount).toBe(6); // 5 failed reads + 1 send_message
    expect(done1.errorCount).toBe(5);
    expect(done1.successCount).toBe(1);
    expect(done1.highErrorRate).toBe(true);
    expect(done1.errorGroups?.[0]).toMatchObject({
      key: "read_file: file does not exist",
      toolName: "read_file",
      count: 5,
    });
    expect(done1.finalReport).toContain("Found 2 API issues.");
    expect(done1.summaryPreview).toContain("Found 2 API issues.");

    expect(done2.status).toBe("cancelled");
    expect(done2.completedAt ?? 0).toBeGreaterThanOrEqual(done1.completedAt ?? 0);
    expect(done1.durationMs ?? 0).toBeGreaterThanOrEqual(0);
    expect(done2.durationMs ?? 0).toBeGreaterThanOrEqual(0);
  });

  it("supports chronological FIFO fallback correlation and claude-agent-acp subagent_update + parent_tool_use_id", async () => {
    const dir = join(tmpdir(), `nous-acp-fifo-claude-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const fifoSub1 = "cccccccc-1111-4222-8333-444444444444";
    const fifoSub2 = "dddddddd-1111-4222-8333-444444444444";
    const claudeSub = "claude_sub_01";
    const mockScript = join(dir, "mock-fifo-claude.mjs");
    writeFileSync(
      mockScript,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: msg.params?.protocolVersion ?? 1, agentCapabilities: {} },
    });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp_sess_fifo_1" } });
  } else if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    // Two invoke_subagent calls whose outputs OMIT conversationId -> FIFO fallback!
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "fifo_spawn_1",
          name: "invoke_subagent",
          title: "invoke_subagent",
          rawInput: { TypeName: "research", Role: "FIFO First", Prompt: "Check first module" },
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
          toolCallId: "fifo_spawn_2",
          name: "invoke_subagent",
          title: "invoke_subagent",
          rawInput: { TypeName: "research", Role: "FIFO Second", Prompt: "Check second module" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "tool_call_update", toolCallId: "fifo_spawn_1", status: "completed", rawOutput: "launched" },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "tool_call_update", toolCallId: "fifo_spawn_2", status: "completed", rawOutput: "launched" },
      },
    });

    // Newly observed prefixed child streams correlate in FIFO order
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "tool_call", toolCallId: "${fifoSub1}:r1", name: "read_file", title: "read_file", rawInput: { path: "a.ts" } },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "tool_call", toolCallId: "${fifoSub2}:r1", name: "read_file", title: "read_file", rawInput: { path: "b.ts" } },
      },
    });

    // Claude Agent ACP subagent_update + parent_tool_use_id
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "${claudeSub}",
          title: "Claude Explorer",
          description: "Explore tests",
          state: { state: "running" },
          cwd: "/repo/app",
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
          toolCallId: "toolu_child_99",
          name: "grep_search",
          title: "grep_search",
          rawInput: { query: "subagent" },
          _meta: { parent_tool_use_id: "${claudeSub}" },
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
          toolCallId: "toolu_child_99",
          status: "completed",
          rawOutput: "matched 3 files",
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "${claudeSub}",
          state: { state: "idle" },
          _meta: {
            finalReport: "Claude explorer found 3 matches.",
            usage: { input_tokens: 500, output_tokens: 120, cache_read_input_tokens: 300 },
          },
        },
      },
    });

    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf-8",
    );

    const adapter = new AcpProviderAdapter({
      id: "claude-acp",
      command: process.execPath,
      args: [mockScript],
      initializeTimeoutMs: 10_000,
    });
    cleanups.push(() => adapter.dispose());

    const events: CanonicalTurnEvent[] = [];
    await adapter.runTurn({
      cwd: dir,
      prompt: "Run FIFO and Claude subagents",
      onEvent: (e) => events.push(e),
    });

    const spawn1 = events.find((e) => e.type === "subagent_spawn" && e.subagentId === fifoSub1);
    const spawn2 = events.find((e) => e.type === "subagent_spawn" && e.subagentId === fifoSub2);
    expect(spawn1).toMatchObject({
      parentCallId: "fifo_spawn_1",
      role: "FIFO First",
      agentType: "research",
      promptPreview: "Check first module",
    });
    expect(spawn2).toMatchObject({
      parentCallId: "fifo_spawn_2",
      role: "FIFO Second",
      agentType: "research",
      promptPreview: "Check second module",
    });

    const claudeSpawn = events.find((e) => e.type === "subagent_spawn" && e.subagentId === claudeSub);
    expect(claudeSpawn).toMatchObject({
      subagentId: claudeSub,
      role: "Claude Explorer",
      promptPreview: "Explore tests",
      workspaceUris: ["/repo/app"],
    });
    const claudeChild = events.find((e) => e.type === "tool_start" && e.callId === "toolu_child_99");
    expect(claudeChild).toMatchObject({
      isSubagentTool: true,
      subagentId: claudeSub,
      subagentRole: "Claude Explorer",
    });
    const claudeDone = events.find((e) => e.type === "subagent_done" && e.subagentId === claudeSub);
    expect(claudeDone).toMatchObject({
      status: "completed",
      stepCount: 1,
      successCount: 1,
      errorCount: 0,
      finalReport: "Claude explorer found 3 matches.",
      usage: { inputTokens: 800, outputTokens: 120, cachedTokens: 300 },
    });
  });
});
