import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CanonicalTurnEvent,
  SubagentDoneEvent,
  SubagentMessageEvent,
  SubagentProgressEvent,
  SubagentSpawnEvent,
  SubagentThoughtEvent,
} from "@nous/protocol";
import { AcpProviderAdapter } from "./acp-adapter.js";
import {
  AgySwarmBoardReader,
  readAgySwarmMembers,
  readAgySwarmPlan,
  stripAgySwarmOpenBoardHint,
} from "./agy-swarm.js";
import { AcpTurnError } from "./error-classifier.js";
import { deriveAgySessionSwarmDir } from "./subagent-transcript.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function makeTempDir(prefix: string): string {
  const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  mkdirSync(dir, { recursive: true });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

describe("AGY Swarm directory hydration, board tailing, open_board stripping, and bounded heartbeat", () => {
  it("enforces strict path containment in deriveAgySessionSwarmDir and tolerates malformed/missing swarm files", () => {
    const dir = makeTempDir("nous-swarm-unit");
    const geminiDir = join(dir, "gemini");
    const appDataDir = "agy-profile";
    const agyCfg = {
      id: "agy-acp",
      command: "agy",
      args: ["acp", "--gemini-dir", geminiDir, "--app-data-dir", appDataDir],
    };

    const validUuid = "11111111-2222-4333-8444-555555555555";
    const expectedSwarmDir = join(
      geminiDir,
      appDataDir,
      "brain",
      validUuid,
      ".system_generated",
      "swarm",
    );
    expect(deriveAgySessionSwarmDir(agyCfg, validUuid)).toBe(expectedSwarmDir);
    expect(deriveAgySessionSwarmDir(agyCfg, "sess_swarm_01")).toBe(
      join(geminiDir, appDataDir, "brain", "sess_swarm_01", ".system_generated", "swarm"),
    );

    // Reject non-AGY configs and path traversal attempts
    expect(
      deriveAgySessionSwarmDir({ id: "codex-acp", command: "codex-acp", args: [] }, validUuid),
    ).toBeUndefined();
    for (const badId of ["", "  ", "../escape", "a/b", "a\\b", "foo..bar", "abc\0def", "../../etc"]) {
      expect(deriveAgySessionSwarmDir(agyCfg, badId)).toBeUndefined();
    }

    // Missing directory / files never throw
    expect(readAgySwarmMembers(expectedSwarmDir)).toBeNull();
    expect(readAgySwarmPlan(expectedSwarmDir)).toBeNull();
    const boardReader = new AgySwarmBoardReader(expectedSwarmDir);
    expect(boardReader.poll()).toEqual([]);

    // Malformed / partial JSON never throws
    mkdirSync(expectedSwarmDir, { recursive: true });
    writeFileSync(join(expectedSwarmDir, "members.json"), '{"title":"Partial', "utf-8");
    writeFileSync(join(expectedSwarmDir, "plan.json"), "{broken json", "utf-8");
    writeFileSync(
      join(expectedSwarmDir, "board.jsonl"),
      '{"seq":1,"agent":"worker-1","text":"hi"}\n{"seq":2,"agent":"worker-1","text":"trun',
      "utf-8",
    );
    expect(readAgySwarmMembers(expectedSwarmDir)).toBeNull();
    expect(readAgySwarmPlan(expectedSwarmDir)).toBeNull();
    const firstPoll = boardReader.poll();
    expect(firstPoll).toHaveLength(1);
    expect(firstPoll[0]).toMatchObject({ seq: 1, agent: "worker-1", text: "hi", isDonePost: false });

    // Completing the partial line on board.jsonl picks up seq 2 without duplicating seq 1
    appendFileSync(join(expectedSwarmDir, "board.jsonl"), 'cated"}\n', "utf-8");
    const secondPoll = boardReader.poll();
    expect(secondPoll).toHaveLength(1);
    expect(secondPoll[0]).toMatchObject({ seq: 2, agent: "worker-1", text: "truncated" });

    // Traversal conversation_id entries in members.json are filtered out safely
    writeFileSync(
      join(expectedSwarmDir, "members.json"),
      JSON.stringify({
        title: "Security Audit",
        members: {
          coordinator: { conversation_id: validUuid, role: "coordinator", wake_mode: "working" },
          evil: { conversation_id: "../../etc/passwd", role: "worker", wake_mode: "working" },
          researcher: {
            conversation_id: "aaaaaaaa-1111-4222-8333-444444444444",
            role: "worker",
            model: "gemini-2.5-flash",
            applied_model: "gemini-2.5-pro",
            wake_mode: "working",
            killed: false,
          },
        },
      }),
      "utf-8",
    );
    const parsedMembers = readAgySwarmMembers(expectedSwarmDir);
    expect(parsedMembers?.title).toBe("Security Audit");
    expect(parsedMembers?.members).toHaveLength(1);
    expect(parsedMembers?.members[0]).toMatchObject({
      name: "researcher",
      conversationId: "aaaaaaaa-1111-4222-8333-444444444444",
      appliedModel: "gemini-2.5-pro",
      model: "gemini-2.5-flash",
      killed: false,
    });
  });

  it("strips standalone AGY open_board TUI lines while preserving fenced code blocks and inline code", () => {
    const withTrailing =
      "Swarm launched with 2 workers.\n\nRun /swarm board (default shortcut alt+s) to open the live board.\n";
    expect(stripAgySwarmOpenBoardHint(withTrailing)).toBe("Swarm launched with 2 workers.");

    const withFencedAndInline = [
      "Here is how the CLI hint looks:",
      "",
      "```text",
      "Run /swarm board (default shortcut alt+s) to open the live board.",
      "```",
      "",
      "Inline example: `Run /swarm board (default shortcut alt+s) to open the live board.`",
      "",
      "Run /swarm board (default shortcut alt+s) to open the live board.",
    ].join("\n");

    const cleaned = stripAgySwarmOpenBoardHint(withFencedAndInline);
    expect(cleaned).toContain("```text\nRun /swarm board (default shortcut alt+s) to open the live board.\n```");
    expect(cleaned).toContain("Inline example: `Run /swarm board (default shortcut alt+s) to open the live board.`");
    expect(cleaned.endsWith("to open the live board.")).toBe(false);
  });

  it("hydrates swarm members.json, plan.json, board.jsonl, and worker transcripts when Run swarm returns empty output '{}'", async () => {
    const dir = makeTempDir("nous-acp-swarm-hydrate");
    const geminiDir = join(dir, "gemini");
    const appDataDir = "agy-cli";
    const sessionUuid = "22222222-1111-4222-8333-444444444444";
    const worker1Id = "aaaaaaaa-1111-4222-8333-444444444441";
    const worker2Id = "bbbbbbbb-1111-4222-8333-444444444442";
    const worker3Id = "cccccccc-1111-4222-8333-444444444443";

    const mockScript = join(dir, "mock-agy-swarm.mjs");
    writeFileSync(
      mockScript,
      `
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import readline from "node:readline";

const geminiDir = process.env.MOCK_GEMINI_DIR;
const appDataDir = process.env.MOCK_APP_DATA_DIR;
const brainDir = join(geminiDir, appDataDir, "brain");
const sid = ${JSON.stringify(sessionUuid)};
const w1 = ${JSON.stringify(worker1Id)};
const w2 = ${JSON.stringify(worker2Id)};
const w3 = ${JSON.stringify(worker3Id)};
const swarmDir = join(brainDir, sid, ".system_generated", "swarm");

const rl = readline.createInterface({ input: process.stdin });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } });
    return;
  }
  if (msg.method === "session/prompt") {
    mkdirSync(swarmDir, { recursive: true });
    mkdirSync(join(brainDir, w1, ".system_generated", "logs"), { recursive: true });
    mkdirSync(join(brainDir, w2, ".system_generated", "logs"), { recursive: true });
    mkdirSync(join(brainDir, w3, ".system_generated", "logs"), { recursive: true });

    writeFileSync(
      join(swarmDir, "plan.json"),
      JSON.stringify({
        goal: "Audit ACP and Web layers",
        tasks: {
          researcher: "Inspect ACP provider adapter",
          auditor: "Inspect SQLite schema",
          reviewer: "Review Web markdown rendering",
        },
      }),
      "utf-8",
    );

    // Emit Run swarm tool calls whose tool_call_update returns empty output "{}"
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_swarm_add_1",
          name: "swarm",
          title: "Run swarm",
          rawInput: { action: "add", name: "researcher", brief: "Inspect ACP provider adapter" },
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
          toolCallId: "tc_swarm_add_2",
          name: "swarm",
          title: "Run swarm",
          rawInput: { action: "add", name: "auditor", brief: "Inspect SQLite schema" },
        },
      },
    });

    // Write initial members.json with 3 workers + coordinator
    const writeMembers = (overrides = {}) => {
      writeFileSync(
        join(swarmDir, "members.json"),
        JSON.stringify({
          title: "ACP Swarm Audit",
          members: {
            coordinator: { conversation_id: sid, role: "coordinator", wake_mode: "working", killed: false },
            researcher: {
              conversation_id: w1,
              role: "worker",
              model: "gemini-2.5-flash",
              applied_model: "gemini-2.5-pro",
              wake_mode: "working",
              killed: false,
              ...(overrides.researcher || {}),
            },
            auditor: {
              conversation_id: w2,
              role: "worker",
              model: "gemini-2.5-flash",
              wake_mode: "working",
              killed: false,
              ...(overrides.auditor || {}),
            },
            reviewer: {
              conversation_id: w3,
              role: "worker",
              applied_model: "claude-sonnet-4",
              wake_mode: "working",
              killed: false,
              ...(overrides.reviewer || {}),
            },
          },
        }),
        "utf-8",
      );
    };
    writeMembers();

    // Coordinator brief mentioning "[done]" must NOT falsely complete worker 1!
    writeFileSync(
      join(swarmDir, "board.jsonl"),
      JSON.stringify({
        seq: 1,
        agent: "coordinator",
        author_conversation_id: sid,
        kind: "brief",
        text: "@researcher Reply with @coordinator [done] when finished.",
        time: new Date().toISOString(),
      }) + "\\n",
      "utf-8",
    );

    // Worker 1 writes transcript_full.jsonl with thought + usage
    writeFileSync(
      join(brainDir, w1, ".system_generated", "logs", "transcript_full.jsonl"),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        step_index: 1,
        model: "gemini-2.5-pro",
        input_tokens: 1500,
        cache_read_tokens: 500,
        output_tokens: 250,
        thinking: "Checking acp-adapter.ts heartbeat logic.",
        content: "Reading provider-acp sources.",
        created_at: new Date().toISOString(),
      }) + "\\n",
      "utf-8",
    );

    // Complete both Run swarm calls with empty "{}" output
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "tool_call_update", toolCallId: "tc_swarm_add_1", status: "completed", rawOutput: {} },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "tool_call_update", toolCallId: "tc_swarm_add_2", status: "completed", rawOutput: {} },
      },
    });

    // Step 2: Researcher posts progress, reviewer posts report then transitions out of working
    setTimeout(() => {
      appendFileSync(
        join(swarmDir, "board.jsonl"),
        [
          {
            seq: 2,
            agent: "researcher",
            author_conversation_id: w1,
            kind: "post",
            text: "Found heartbeat gap in acp-adapter.ts",
            time: new Date().toISOString(),
          },
          {
            seq: 3,
            agent: "reviewer",
            author_conversation_id: w3,
            kind: "post",
            text: "Verified MarkdownRenderer sanitization rules.",
            time: new Date().toISOString(),
          },
        ]
          .map((x) => JSON.stringify(x))
          .join("\\n") + "\\n",
        "utf-8",
      );
    }, 45);

    // Step 3: Researcher posts [done], Auditor is killed, Reviewer transitions working -> waiting
    setTimeout(() => {
      appendFileSync(
        join(swarmDir, "board.jsonl"),
        JSON.stringify({
          seq: 4,
          agent: "researcher",
          author_conversation_id: w1,
          kind: "post",
          text: "@coordinator [done] Completed ACP audit with 3 fixes.",
          time: new Date().toISOString(),
        }) + "\\n",
        "utf-8",
      );
      writeMembers({
        auditor: { killed: true, wake_mode: "killed" },
        reviewer: { wake_mode: "waiting" },
      });
    }, 105);

    // Step 4: Researcher is re-woken later (wake_mode: "working") -> must not crash or regress state
    setTimeout(() => {
      writeMembers({
        researcher: { wake_mode: "working" },
        auditor: { killed: true, wake_mode: "killed" },
        reviewer: { wake_mode: "waiting" },
      });
    }, 165);

    // Step 5: Coordinator emits final reply with open_board hint + fenced code example
    setTimeout(() => {
      const reply = [
        "All swarm tasks finished.",
        "",
        "\`\`\`text",
        "Run /swarm board (default shortcut alt+s) to open the live board.",
        "\`\`\`",
        "",
        "Run /swarm board (default shortcut alt+s) to open the live board.",
      ].join("\\n");
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }, 225);
  }
});
`,
      "utf-8",
    );

    const adapter = new AcpProviderAdapter({
      id: "agy-acp",
      command: process.execPath,
      args: [mockScript, "--gemini-dir", geminiDir, "--app-data-dir", appDataDir],
      extraEnv: { MOCK_GEMINI_DIR: geminiDir, MOCK_APP_DATA_DIR: appDataDir },
      turnInactivityTimeoutMs: 5_000,
      backgroundTaskHeartbeatMaxMs: 10_000,
      backgroundTaskHeartbeatProbeMs: 25,
    });
    cleanups.push(() => adapter.dispose());

    const events: CanonicalTurnEvent[] = [];
    const res = await adapter.runTurn({
      cwd: dir,
      prompt: "/swarm Audit ACP and Web layers",
      onEvent: (ev) => events.push(ev),
    });

    expect(res.stopReason).toBe("end_turn");
    // Standalone open_board hint stripped from finalText, while fenced code block preserved
    expect(res.finalText).toContain("All swarm tasks finished.");
    expect(res.finalText).toContain(
      "```text\nRun /swarm board (default shortcut alt+s) to open the live board.\n```",
    );
    expect(res.finalText.trimEnd().endsWith("```")).toBe(true);

    // All 3 workers spawned (never coordinator!)
    const spawns = events.filter((e): e is SubagentSpawnEvent => e.type === "subagent_spawn");
    expect(spawns.some((s) => s.subagentId === sessionUuid)).toBe(false);
    const w1Spawn = [...spawns].reverse().find((s) => s.subagentId === worker1Id);
    const w2Spawn = [...spawns].reverse().find((s) => s.subagentId === worker2Id);
    const w3Spawn = [...spawns].reverse().find((s) => s.subagentId === worker3Id);
    expect(w1Spawn).toMatchObject({
      subagentId: worker1Id,
      parentCallId: "tc_swarm_add_1",
      role: "researcher",
      agentType: "swarm",
      model: "gemini-2.5-pro",
      promptPreview: "Inspect ACP provider adapter",
    });
    expect(w2Spawn).toMatchObject({
      subagentId: worker2Id,
      parentCallId: "tc_swarm_add_2",
      role: "auditor",
      agentType: "swarm",
      model: "gemini-2.5-flash",
    });
    expect(w3Spawn).toMatchObject({
      subagentId: worker3Id,
      role: "reviewer",
      agentType: "swarm",
      model: "claude-sonnet-4",
      promptPreview: "Review Web markdown rendering",
    });

    // Worker 1 transcript thoughts + usage streamed automatically
    const w1Thoughts = events.filter(
      (e): e is SubagentThoughtEvent => e.type === "subagent_thought" && e.subagentId === worker1Id,
    );
    expect(w1Thoughts.some((t) => t.text.includes("Checking acp-adapter.ts heartbeat logic."))).toBe(
      true,
    );

    // Worker 1 board progress surfaced via subagent_progress and subagent_message
    const w1Progress = events.filter(
      (e): e is SubagentProgressEvent => e.type === "subagent_progress" && e.subagentId === worker1Id,
    );
    expect(w1Progress.some((p) => p.currentAction?.includes("Found heartbeat gap"))).toBe(true);

    const w1Messages = events.filter(
      (e): e is SubagentMessageEvent => e.type === "subagent_message" && e.subagentId === worker1Id,
    );
    expect(w1Messages.some((m) => m.isFinalReport && m.text.includes("[done] Completed ACP audit"))).toBe(
      true,
    );

    // Terminal statuses: researcher completed via [done], auditor cancelled via killed:true, reviewer completed via working->waiting after report
    const dones = events.filter((e): e is SubagentDoneEvent => e.type === "subagent_done");
    const w1Dones = dones.filter((d) => d.subagentId === worker1Id);
    expect(w1Dones).toHaveLength(1);
    expect(w1Dones[0]).toMatchObject({
      status: "completed",
      usage: { inputTokens: 1500, cachedTokens: 500, outputTokens: 250 },
    });
    expect(w1Dones[0]?.finalReport).toContain("[done] Completed ACP audit");

    const w2Done = dones.find((d) => d.subagentId === worker2Id);
    expect(w2Done?.status).toBe("cancelled");

    const w3Done = dones.find((d) => d.subagentId === worker3Id);
    expect(w3Done?.status).toBe("completed");
    expect(w3Done?.summaryPreview).toContain("Verified MarkdownRenderer sanitization rules.");
  });

  it("extends turn inactivity timeout while swarm workers make progress, times out stalled/ceiling swarms cleanly, and leaks zero timers", async () => {
    const dir = makeTempDir("nous-acp-swarm-heartbeat");
    const geminiDir = join(dir, "gemini");
    const appDataDir = "agy-cli";
    const workerId = "dddddddd-1111-4222-8333-444444444444";

    const mockScript = join(dir, "mock-agy-swarm-hb.mjs");
    writeFileSync(
      mockScript,
      `
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import readline from "node:readline";

const geminiDir = process.env.MOCK_GEMINI_DIR;
const appDataDir = process.env.MOCK_APP_DATA_DIR;
const brainDir = join(geminiDir, appDataDir, "brain");
const workerId = ${JSON.stringify(workerId)};
let sessSeq = 0;
const timers = new Set();
const clearTimers = () => {
  for (const t of timers) { clearInterval(t); clearTimeout(t); }
  timers.clear();
};

const rl = readline.createInterface({ input: process.stdin });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    sessSeq += 1;
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "swarm_hb_sess_" + sessSeq } });
    return;
  }
  if (msg.method === "session/cancel") {
    clearTimers();
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = (msg.params.prompt || []).map((b) => b.text || "").join(" ");
    const swarmDir = join(brainDir, sid, ".system_generated", "swarm");
    const workerLogsDir = join(brainDir, workerId, ".system_generated", "logs");
    mkdirSync(swarmDir, { recursive: true });
    mkdirSync(workerLogsDir, { recursive: true });

    writeFileSync(
      join(swarmDir, "members.json"),
      JSON.stringify({
        title: "Heartbeat Swarm",
        members: {
          coordinator: { conversation_id: sid, role: "coordinator", wake_mode: "working", killed: false },
          builder: { conversation_id: workerId, role: "worker", model: "gemini-2.5-pro", wake_mode: "working", killed: false },
        },
      }),
      "utf-8",
    );

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_sw_1",
          name: "swarm",
          title: "Run swarm",
          rawInput: { action: "add", name: "builder", brief: "Run long build" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "tool_call_update", toolCallId: "tc_sw_1", status: "completed", rawOutput: {} },
      },
    });

    const transcriptPath = join(workerLogsDir, "transcript.jsonl");
    writeFileSync(
      transcriptPath,
      JSON.stringify({ type: "PLANNER_RESPONSE", source: "MODEL", step_index: 1, thinking: "Init", created_at: new Date().toISOString() }) + "\\n",
      "utf-8",
    );

    if (text.includes("ACTIVE_SWARM")) {
      let step = 2;
      const writer = setInterval(() => {
        appendFileSync(
          transcriptPath,
          JSON.stringify({
            type: "PLANNER_RESPONSE",
            source: "MODEL",
            step_index: step++,
            thinking: "Working step " + step,
            created_at: new Date().toISOString(),
          }) + "\\n",
          "utf-8",
        );
      }, 45);
      timers.add(writer);
      const doneTimer = setTimeout(() => {
        clearInterval(writer);
        timers.delete(writer);
        appendFileSync(
          join(swarmDir, "board.jsonl"),
          JSON.stringify({
            seq: 1,
            agent: "builder",
            author_conversation_id: workerId,
            text: "@coordinator [done] Build green.",
            time: new Date().toISOString(),
          }) + "\\n",
          "utf-8",
        );
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Swarm completed cleanly." } },
          },
        });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }, 540);
      timers.add(doneTimer);
      return;
    }

    if (text.includes("STALLED_SWARM")) {
      // No further transcript/board writes -> must time out at turnInactivityTimeoutMs
      return;
    }

    if (text.includes("CEILING_SWARM")) {
      let step = 2;
      const spammer = setInterval(() => {
        appendFileSync(
          transcriptPath,
          JSON.stringify({
            type: "PLANNER_RESPONSE",
            source: "MODEL",
            step_index: step++,
            thinking: "Infinite step " + step,
            created_at: new Date().toISOString(),
          }) + "\\n",
          "utf-8",
        );
      }, 25);
      timers.add(spammer);
      return;
    }

    if (text.includes("ABORT_SWARM")) {
      let step = 2;
      const writer = setInterval(() => {
        appendFileSync(
          transcriptPath,
          JSON.stringify({
            type: "PLANNER_RESPONSE",
            source: "MODEL",
            step_index: step++,
            thinking: "Abortable step " + step,
            created_at: new Date().toISOString(),
          }) + "\\n",
          "utf-8",
        );
      }, 25);
      timers.add(writer);
      rl.once("line", (nextLine) => {
        try {
          const m = JSON.parse(nextLine);
          if (m.method === "session/cancel") {
            clearTimers();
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
    const baseExtraEnv = { MOCK_GEMINI_DIR: geminiDir, MOCK_APP_DATA_DIR: appDataDir };

    // 1. Active swarm stays alive past turnInactivityTimeoutMs (220ms) and finishes cleanly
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

    const activeStart = Date.now();
    const activeRes = await activeAdapter.runTurn({
      cwd: dir,
      prompt: "ACTIVE_SWARM",
      onEvent: () => undefined,
    });
    const activeElapsed = Date.now() - activeStart;
    expect(activeRes.stopReason).toBe("end_turn");
    expect(activeRes.finalText).toBe("Swarm completed cleanly.");
    expect(activeElapsed).toBeGreaterThanOrEqual(500);

    // 2. Stalled swarm still times out promptly with clear swarm diagnostic message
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
        prompt: "STALLED_SWARM",
        onEvent: () => undefined,
      });
    } catch (err) {
      stalledErr = err;
    }
    const stalledElapsed = Date.now() - stalledStart;
    expect(stalledErr).toBeInstanceOf(AcpTurnError);
    expect((stalledErr as AcpTurnError).message).toContain("waiting on active swarm [builder]");
    expect(stalledElapsed).toBeLessThan(1_000);

    // 3. Forever-growing swarm hits bounded ceiling cleanly with ceiling diagnostic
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
        prompt: "CEILING_SWARM",
        onEvent: () => undefined,
      });
    } catch (err) {
      ceilingErr = err;
    }
    const ceilingElapsed = Date.now() - ceilingStart;
    expect(ceilingErr).toBeInstanceOf(AcpTurnError);
    expect((ceilingErr as AcpTurnError).message).toContain("waiting on active swarm [builder]");
    expect((ceilingErr as AcpTurnError).message).toContain(
      "swarm/subagent heartbeat ceiling 480ms reached",
    );
    expect(ceilingElapsed).toBeGreaterThanOrEqual(420);
    expect(ceilingElapsed).toBeLessThan(1_400);

    // 4. Aborting during active swarm cleans up both bgHeartbeatTimer and transcriptPollTimer
    const abortAdapter = new AcpProviderAdapter({
      id: "agy-acp",
      command: process.execPath,
      args: baseArgs,
      extraEnv: baseExtraEnv,
      turnInactivityTimeoutMs: 250,
      backgroundTaskHeartbeatMaxMs: 2_500,
      backgroundTaskHeartbeatProbeMs: 25,
    });
    cleanups.push(() => abortAdapter.dispose());

    const ac = new AbortController();
    let capturedTurn:
      | {
          bgHeartbeatTimer: ReturnType<typeof setInterval> | null;
          transcriptPollTimer: ReturnType<typeof setInterval> | null;
        }
      | undefined;

    let resolveSpawned!: () => void;
    const spawnedPromise = new Promise<void>((resolve) => {
      resolveSpawned = resolve;
    });

    const abortPromise = abortAdapter.runTurn({
      cwd: dir,
      prompt: "ABORT_SWARM",
      signal: ac.signal,
      onEvent: (ev) => {
        if (ev.type === "subagent_spawn") {
          const internal = abortAdapter as unknown as {
            activeRuns: Map<
              string,
              {
                turn: {
                  bgHeartbeatTimer: ReturnType<typeof setInterval> | null;
                  transcriptPollTimer: ReturnType<typeof setInterval> | null;
                };
              }
            >;
          };
          const first = [...internal.activeRuns.values()][0];
          if (first) capturedTurn = first.turn;
          resolveSpawned();
        }
      },
    });

    await spawnedPromise;
    await new Promise((r) => setTimeout(r, 60));
    expect(capturedTurn).toBeDefined();
    expect(capturedTurn?.bgHeartbeatTimer).not.toBeNull();
    ac.abort();
    const abortRes = await abortPromise;
    expect(abortRes.stopReason).toBe("cancelled");
    expect(capturedTurn?.bgHeartbeatTimer).toBeNull();
    expect(capturedTurn?.transcriptPollTimer).toBeNull();
    const abortInternal = abortAdapter as unknown as { activeRuns: Map<string, unknown> };
    expect(abortInternal.activeRuns.size).toBe(0);
  });
});
