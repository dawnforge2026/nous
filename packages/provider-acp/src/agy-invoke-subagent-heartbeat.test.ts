import { appendFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { AcpProviderAdapter } from "./acp-adapter.js";
import { AcpTurnError } from "./error-classifier.js";
import {
  AgyParentSubagentSpawnReader,
  deriveAgySessionTranscriptUri,
  parseAgyParentSubagentSpawnLine,
} from "./subagent-transcript.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    try {
      await fn?.();
    } catch {
      // ignore cleanup errors
    }
  }
});

describe("AGY parent transcript invoke_subagent discovery & bounded heartbeat", () => {
  it("parses AGY parent transcript subagent creation entries and rejects malformed or self-referential IDs", () => {
    const sampleLogUri = pathToFileURL(
      join(
        tmpdir(),
        "brain",
        "54f93516-c96b-4843-b836-06ea914fb240",
        ".system_generated",
        "logs",
        "transcript.jsonl",
      ),
    ).href;
    const sampleWorkspaceUri = pathToFileURL(join(tmpdir(), "workspace", "app")).href;
    const validLine = JSON.stringify({
      step_index: 26,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      created_at: "2027-01-01T07:12:05Z",
      content: `Created At: 2027-01-01T15:12:05+08:00\nCompleted At: 2027-01-01T15:12:14+08:00\nCreated the following subagent:\n{\n  "conversationId": "54f93516-c96b-4843-b836-06ea914fb240",\n  "logAbsoluteUri": ${JSON.stringify(sampleLogUri)},\n  "workspaceUris": [${JSON.stringify(sampleWorkspaceUri)}]\n}\nThe subagent will send you a message when it has completed its task.`,
    });

    const parsed = parseAgyParentSubagentSpawnLine(validLine, "parent-session-1");
    expect(parsed).toEqual({
      subagentId: "54f93516-c96b-4843-b836-06ea914fb240",
      logAbsoluteUri: sampleLogUri,
      workspaceUris: [sampleWorkspaceUri],
      createdAtMs: Date.parse("2027-01-01T07:12:05Z"),
    });

    // Drop invalid/non-file logAbsoluteUri while retaining valid subagentId
    const nonFileLogLine = JSON.stringify({
      type: "GENERIC",
      content:
        'Created the following subagent:\n{"conversationId": "54f93516-c96b-4843-b836-06ea914fb240", "logAbsoluteUri": "https://example.com/transcript.jsonl"}',
    });
    expect(parseAgyParentSubagentSpawnLine(nonFileLogLine, "parent-session-1")).toEqual({
      subagentId: "54f93516-c96b-4843-b836-06ea914fb240",
    });

    // Reject self-reference
    expect(
      parseAgyParentSubagentSpawnLine(validLine, "54f93516-c96b-4843-b836-06ea914fb240"),
    ).toBeNull();

    // Reject path traversal IDs
    const traversalLine = JSON.stringify({
      type: "GENERIC",
      content: 'Created the following subagent:\n{"conversationId": "../escape"}',
    });
    expect(parseAgyParentSubagentSpawnLine(traversalLine)).toBeNull();

    // Ignore non-spawn GENERIC lines
    expect(
      parseAgyParentSubagentSpawnLine(JSON.stringify({ type: "GENERIC", content: "OK" })),
    ).toBeNull();
  });

  it("AgyParentSubagentSpawnReader starts at EOF by default (skipping prior turns), handles partial lines, and deduplicates", () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-parent-spawn-reader-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const logsDir = join(dir, "brain", "parent-conv-1", ".system_generated", "logs");
    mkdirSync(logsDir, { recursive: true });
    const fullPath = join(logsDir, "transcript_full.jsonl");
    const basePath = join(logsDir, "transcript.jsonl");

    // Pre-existing Turn 1 subagent written before Turn 2 starts
    writeFileSync(
      fullPath,
      JSON.stringify({
        type: "GENERIC",
        created_at: new Date(Date.now() - 60_000).toISOString(),
        content:
          'Created the following subagent:\n{"conversationId":"11111111-1111-4111-8111-111111111111"}',
      }) + "\n",
      "utf-8",
    );

    const uri = pathToFileURL(basePath).href;
    const reader = new AgyParentSubagentSpawnReader(uri, {
      parentSessionId: "parent-conv-1",
      startAtEnd: true,
    });

    // Prior-turn entry is skipped
    expect(reader.poll()).toEqual([]);

    // Append a partial line first (no trailing newline) -> ignored until completed
    const nextLine = JSON.stringify({
      type: "GENERIC",
      created_at: new Date().toISOString(),
      content:
        'Created the following subagent:\n{"conversationId":"22222222-2222-4222-8222-222222222222","workspaceUris":["file:///repo"]}',
    });
    const half = Math.floor(nextLine.length / 2);
    appendFileSync(fullPath, nextLine.slice(0, half), "utf-8");
    expect(reader.poll()).toEqual([]);

    // Complete the line + append a duplicate entry
    appendFileSync(fullPath, nextLine.slice(half) + "\n" + nextLine + "\n", "utf-8");
    const discovered = reader.poll();
    expect(discovered).toHaveLength(1);
    expect(discovered[0]?.subagentId).toBe("22222222-2222-4222-8222-222222222222");
    expect(discovered[0]?.workspaceUris).toEqual(["file:///repo"]);
    expect(reader.poll()).toEqual([]);
  });

  it("derives parent session transcript URI with strict traversal containment", () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-parent-uri-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const cfg = {
      id: "agy-acp",
      args: ["acp", "--gemini-dir", dir, "--app-data-dir", "nous-test-agy"],
    };
    const uri = deriveAgySessionTranscriptUri(cfg, "sess-parent-1");
    expect(uri).toBeDefined();
    expect(uri).toContain("sess-parent-1");
    expect(deriveAgySessionTranscriptUri(cfg, "../escape")).toBeUndefined();
    expect(deriveAgySessionTranscriptUri({ id: "codex-acp", args: [] }, "sess-parent-1")).toBeUndefined();
  });

  it("hydrates empty-output AGY invoke_subagent launches from parent transcript, extends bounded heartbeat, and enforces stall/ceiling/unlinked timeouts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-agy-subagent-hb-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const geminiDir = join(dir, "gemini");
    const appDataDir = "nous-agy-test";
    const mockScript = join(dir, "mock-agy-subagent.mjs");

    writeFileSync(
      mockScript,
      `
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import readline from "node:readline";

const geminiDir = process.env.MOCK_GEMINI_DIR;
const appDataDir = process.env.MOCK_APP_DATA_DIR;
const brainDir = join(geminiDir, appDataDir, "brain");
const rl = readline.createInterface({ input: process.stdin });

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

let sessionSeq = 0;
const timers = new Set();
function clearTimers() {
  for (const t of timers) {
    clearTimeout(t);
    clearInterval(t);
  }
  timers.clear();
}

function writeParentTranscript(parentSid, lineObj) {
  const logsDir = join(brainDir, parentSid, ".system_generated", "logs");
  mkdirSync(logsDir, { recursive: true });
  appendFileSync(join(logsDir, "transcript_full.jsonl"), JSON.stringify(lineObj) + "\\n", "utf-8");
}

function writeChildTranscript(childSid, lineObj) {
  const logsDir = join(brainDir, childSid, ".system_generated", "logs");
  mkdirSync(logsDir, { recursive: true });
  appendFileSync(join(logsDir, "transcript_full.jsonl"), JSON.stringify(lineObj) + "\\n", "utf-8");
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        agentInfo: { name: "mock-agy-subagent", version: "1.0.0" },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    sessionSeq += 1;
    const sid = "parent-sess-" + sessionSeq;
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } });
    return;
  }

  if (msg.method === "session/cancel") {
    clearTimers();
    return;
  }

  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const promptText = (msg.params.prompt || []).map((p) => p.text || "").join("\\n");

    if (promptText.includes("ACTIVE_SUBAGENTS")) {
      const subWeb = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const subIos = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      const webPrompt = "Implement Web protocol types and happy-dom DOM tests";
      const iosPrompt = "Gate iOS NousCore showcase storage behind DEBUG";

      // Emit two concurrent invoke_subagent tool calls whose ACP tool_call_update returns empty "{}"
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call_web",
            title: "Run invoke_subagent",
            status: "in_progress",
            rawInput: { TypeName: "self", Role: "Web Shard", Prompt: webPrompt },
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
            toolCallId: "call_web",
            status: "completed",
            rawOutput: {},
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
            toolCallId: "call_ios",
            title: "Run invoke_subagent",
            status: "in_progress",
            rawInput: { TypeName: "self", Role: "iOS Shard", Prompt: iosPrompt },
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
            toolCallId: "call_ios",
            status: "completed",
            rawOutput: {},
          },
        },
      });

      // Delay parent transcript flush slightly AND reverse order to verify prompt-matched correlation
      const flushTimer = setTimeout(() => {
        const webUri = pathToFileURL(join(brainDir, subWeb, ".system_generated", "logs", "transcript.jsonl")).href;
        const iosUri = pathToFileURL(join(brainDir, subIos, ".system_generated", "logs", "transcript.jsonl")).href;

        writeChildTranscript(subIos, {
          step_index: 0,
          type: "SYSTEM_MESSAGE",
          content: "<SYSTEM_MESSAGE>\\n[Message] content=" + iosPrompt + "\\n</SYSTEM_MESSAGE>",
          created_at: new Date().toISOString(),
        });
        writeChildTranscript(subWeb, {
          step_index: 0,
          type: "SYSTEM_MESSAGE",
          content: "<SYSTEM_MESSAGE>\\n[Message] content=" + webPrompt + "\\n</SYSTEM_MESSAGE>",
          created_at: new Date().toISOString(),
        });

        writeParentTranscript(sid, {
          step_index: 10,
          type: "GENERIC",
          status: "DONE",
          created_at: new Date().toISOString(),
          content:
            "Created the following subagent:\\n" +
            JSON.stringify({ conversationId: subIos, logAbsoluteUri: iosUri, workspaceUris: ["file:///repo/ios"] }),
        });
        writeParentTranscript(sid, {
          step_index: 11,
          type: "GENERIC",
          status: "DONE",
          created_at: new Date().toISOString(),
          content:
            "Created the following subagent:\\n" +
            JSON.stringify({ conversationId: subWeb, logAbsoluteUri: webUri, workspaceUris: ["file:///repo/web"] }),
        });

        let step = 1;
        const writer = setInterval(() => {
          writeChildTranscript(subWeb, {
            step_index: step,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            thinking: "Web shard progress step " + step,
            created_at: new Date().toISOString(),
          });
          writeChildTranscript(subIos, {
            step_index: step,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            thinking: "iOS shard progress step " + step,
            created_at: new Date().toISOString(),
          });
          step += 1;
        }, 45);
        timers.add(writer);

        // Stay silent on parent ACP wire for 540ms (> 220ms turnInactivityTimeoutMs) while subagents work
        const finishTimer = setTimeout(() => {
          clearTimers();
          writeChildTranscript(subWeb, {
            step_index: 99,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            tool_calls: [{ name: "send_message", args: { Recipient: sid, Message: "Web shard complete." } }],
            created_at: new Date().toISOString(),
          });
          writeChildTranscript(subIos, {
            step_index: 99,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            tool_calls: [{ name: "send_message", args: { Recipient: sid, Message: "iOS shard complete." } }],
            created_at: new Date().toISOString(),
          });
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Both subagents finished cleanly." },
              },
            },
          });
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        }, 540);
        timers.add(finishTimer);
      }, 35);
      timers.add(flushTimer);
      return;
    }

    if (promptText.includes("STALLED_SUBAGENT")) {
      const subId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
      const subUri = pathToFileURL(join(brainDir, subId, ".system_generated", "logs", "transcript.jsonl")).href;
      writeChildTranscript(subId, {
        step_index: 0,
        type: "SYSTEM_MESSAGE",
        content: "<SYSTEM_MESSAGE>\\n[Message] content=Stalled task\\n</SYSTEM_MESSAGE>",
        created_at: new Date().toISOString(),
      });
      writeParentTranscript(sid, {
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        created_at: new Date().toISOString(),
        content: "Created the following subagent:\\n" + JSON.stringify({ conversationId: subId, logAbsoluteUri: subUri }),
      });

      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call_stalled",
            title: "Run invoke_subagent",
            status: "in_progress",
            rawInput: { TypeName: "self", Role: "Stalled Worker", Prompt: "Stalled task" },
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
            toolCallId: "call_stalled",
            status: "completed",
            rawOutput: {},
          },
        },
      });
      // Never write further progress -> must time out promptly with worker role diagnostic
      return;
    }

    if (promptText.includes("CEILING_SUBAGENT")) {
      const subId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
      const subUri = pathToFileURL(join(brainDir, subId, ".system_generated", "logs", "transcript.jsonl")).href;
      writeParentTranscript(sid, {
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        created_at: new Date().toISOString(),
        content: "Created the following subagent:\\n" + JSON.stringify({ conversationId: subId, logAbsoluteUri: subUri }),
      });

      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call_ceiling",
            title: "Run invoke_subagent",
            status: "in_progress",
            rawInput: { TypeName: "self", Role: "Endless Worker", Prompt: "Run forever" },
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
            toolCallId: "call_ceiling",
            status: "completed",
            rawOutput: {},
          },
        },
      });

      let step = 1;
      const writer = setInterval(() => {
        writeChildTranscript(subId, {
          step_index: step++,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          thinking: "Forever step " + step,
          created_at: new Date().toISOString(),
        });
      }, 30);
      timers.add(writer);
      return;
    }

    if (promptText.includes("UNLINKED_GHOST_SUBAGENT")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call_ghost",
            title: "Run invoke_subagent",
            status: "in_progress",
            rawInput: { TypeName: "self", Role: "Ghost Worker", Prompt: "Never flushed" },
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
            toolCallId: "call_ghost",
            status: "completed",
            rawOutput: {},
          },
        },
      });
      return;
    }
  }
});
`,
      "utf-8",
    );

    const baseArgs = [mockScript, "--gemini-dir", geminiDir, "--app-data-dir", appDataDir];
    const baseExtraEnv = { MOCK_GEMINI_DIR: geminiDir, MOCK_APP_DATA_DIR: appDataDir };

    // 1. Active empty-output invoke_subagent pair stays alive past 220ms timeout & emits full subagent telemetry
    const activeAdapter = new AcpProviderAdapter({
      id: "agy-acp",
      command: process.execPath,
      args: baseArgs,
      extraEnv: baseExtraEnv,
      turnInactivityTimeoutMs: 220,
      backgroundTaskHeartbeatMaxMs: 2_500,
      backgroundTaskHeartbeatProbeMs: 25,
    });
    cleanups.push(() => activeAdapter.dispose());

    const activeEvents: Array<Record<string, unknown>> = [];
    const activeStart = Date.now();
    const activeRes = await activeAdapter.runTurn({
      cwd: dir,
      prompt: "ACTIVE_SUBAGENTS",
      onEvent: (ev) => {
        activeEvents.push(ev as unknown as Record<string, unknown>);
      },
    });
    const activeElapsed = Date.now() - activeStart;
    expect(activeRes.stopReason).toBe("end_turn");
    expect(activeRes.finalText).toBe("Both subagents finished cleanly.");
    expect(activeElapsed).toBeGreaterThanOrEqual(480);

    const spawns = activeEvents.filter((e) => e.type === "subagent_spawn");
    const roleBySubId = new Map<string, string>();
    for (const s of spawns) {
      if (typeof s.subagentId === "string" && typeof s.role === "string" && s.role.length > 0) {
        roleBySubId.set(s.subagentId, s.role);
      }
    }
    expect(roleBySubId.size).toBe(2);
    // Reversed transcript write order was correlated accurately via initial prompt matching
    expect(roleBySubId.get("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")).toBe("Web Shard");
    expect(roleBySubId.get("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")).toBe("iOS Shard");

    const dones = activeEvents.filter((e) => e.type === "subagent_done");
    expect(dones).toHaveLength(2);
    expect(dones.every((d) => d.status === "completed")).toBe(true);

    // 2. Stalled hydrated subagent times out promptly with worker role diagnostic
    const stalledAdapter = new AcpProviderAdapter({
      id: "agy-acp",
      command: process.execPath,
      args: baseArgs,
      extraEnv: baseExtraEnv,
      turnInactivityTimeoutMs: 220,
      backgroundTaskHeartbeatMaxMs: 2_000,
      backgroundTaskHeartbeatProbeMs: 25,
    });
    cleanups.push(() => stalledAdapter.dispose());

    let stalledErr: unknown;
    const stalledStart = Date.now();
    try {
      await stalledAdapter.runTurn({
        cwd: dir,
        prompt: "STALLED_SUBAGENT",
        onEvent: () => undefined,
      });
    } catch (err) {
      stalledErr = err;
    }
    expect(stalledErr).toBeInstanceOf(AcpTurnError);
    expect((stalledErr as AcpTurnError).message).toContain(
      "waiting on active async subagents [Stalled Worker]",
    );
    expect(Date.now() - stalledStart).toBeLessThan(1_000);

    // 3. Forever-growing subagent hits bounded heartbeat ceiling cleanly
    const ceilingAdapter = new AcpProviderAdapter({
      id: "agy-acp",
      command: process.execPath,
      args: baseArgs,
      extraEnv: baseExtraEnv,
      turnInactivityTimeoutMs: 200,
      backgroundTaskHeartbeatMaxMs: 480,
      backgroundTaskHeartbeatProbeMs: 25,
    });
    cleanups.push(() => ceilingAdapter.dispose());

    let ceilingErr: unknown;
    const ceilingStart = Date.now();
    try {
      await ceilingAdapter.runTurn({
        cwd: dir,
        prompt: "CEILING_SUBAGENT",
        onEvent: () => undefined,
      });
    } catch (err) {
      ceilingErr = err;
    }
    const ceilingElapsed = Date.now() - ceilingStart;
    expect(ceilingErr).toBeInstanceOf(AcpTurnError);
    expect((ceilingErr as AcpTurnError).message).toContain(
      "waiting on active async subagents [Endless Worker]",
    );
    expect((ceilingErr as AcpTurnError).message).toContain(
      "swarm/subagent heartbeat ceiling 480ms reached",
    );
    expect(ceilingElapsed).toBeGreaterThanOrEqual(420);
    expect(ceilingElapsed).toBeLessThan(1_400);

    // 4. Completely unlinked ghost subagent (parent transcript never flushed) still surfaces clear diagnostic
    const ghostAdapter = new AcpProviderAdapter({
      id: "agy-acp",
      command: process.execPath,
      args: baseArgs,
      extraEnv: baseExtraEnv,
      turnInactivityTimeoutMs: 220,
      backgroundTaskHeartbeatMaxMs: 2_000,
      backgroundTaskHeartbeatProbeMs: 25,
    });
    cleanups.push(() => ghostAdapter.dispose());

    let ghostErr: unknown;
    try {
      await ghostAdapter.runTurn({
        cwd: dir,
        prompt: "UNLINKED_GHOST_SUBAGENT",
        onEvent: () => undefined,
      });
    } catch (err) {
      ghostErr = err;
    }
    expect(ghostErr).toBeInstanceOf(AcpTurnError);
    expect((ghostErr as AcpTurnError).message).toContain(
      "waiting on active async subagents [Ghost Worker] (unlinked; tool_end output omitted subagent ID)",
    );
  });
});
