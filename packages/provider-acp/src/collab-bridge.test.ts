import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CanonicalTurnEvent,
  CollabAcpWireEnvelope,
  CollabRoomTurnEvent,
} from "@nous/protocol";
import { AcpProviderAdapter } from "./acp-adapter.js";
import {
  AgySwarmBoardReader,
  AgySwarmCollabProjector,
  readAgySwarmMembers,
  readAgySwarmPlan,
} from "./agy-swarm.js";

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

describe("ACP _meta.nousCollab bridge & legacy AGY Swarm CollabRoom projection", () => {
  it("parses standardized _meta.nousCollab envelopes from ACP session/update notifications and ignores malformed ones", async () => {
    const dir = makeTempDir("nous-acp-collab-meta");
    const mockScript = join(dir, "mock-collab-acp.mjs");
    const now = 1_700_000_000_000;

    const env1: CollabAcpWireEnvelope = {
      version: 1,
      roomId: "pi_swarm_demo1",
      event: {
        type: "room_state",
        room: {
          id: "pi_swarm_demo1",
          kind: "swarm",
          title: "Pi Swarm Demo",
          floorPolicy: "directed",
          status: "active",
          councilStage: "idle",
          parentSessionId: "sess_parent",
          goal: {
            title: "Pi Swarm Demo",
            objective: "Ship feature X",
            acceptanceCriteria: [],
            decisions: [],
            openQuestions: [],
            tasks: [],
            revision: 1,
          },
          config: {
            maxAutoHops: 5,
            maxBotTurnsSinceOwner: 12,
            stallThresholdMs: 180_000,
            maxStallNudges: 3,
            maxHeldRetries: 4,
            dedupLcsRatio: 0.6,
            dedupMinChars: 6,
            spokenYieldMinMs: 1000,
            spokenYieldMaxMs: 4000,
          },
          nextSeq: 1,
          botTurnsSinceOwner: 0,
          autoHopsSinceOwner: 0,
          createdAt: now,
          updatedAt: now,
        },
        members: [],
        timestamp: now,
      },
    };

    const env2: CollabAcpWireEnvelope = {
      version: 1,
      roomId: "pi_swarm_demo1",
      event: {
        type: "board_post",
        post: {
          seq: 1,
          roomId: "pi_swarm_demo1",
          channel: "main",
          authorId: "member_coder",
          authorHandle: "coder",
          authorDisplayName: "Coder",
          kind: "finding",
          mentions: ["reviewer"],
          revealed: true,
          content: "Implemented patch. @reviewer please inspect.",
          createdAt: now + 100,
        },
        timestamp: now + 100,
      },
    };

    writeFileSync(
      mockScript,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
const env1 = ${JSON.stringify(env1)};
const env2 = ${JSON.stringify(env2)};

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_collab_1" } });
    return;
  }
  if (msg.method === "session/prompt") {
    // 1. Valid envelope inside update._meta.nousCollab on session_info_update
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess_collab_1",
        update: {
          sessionUpdate: "session_info_update",
          _meta: { nousCollab: env1 },
        },
      },
    });
    // 2. Valid envelope on top-level params._meta.nousCollab
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess_collab_1",
        update: { sessionUpdate: "session_info_update" },
        _meta: { nousCollab: env2 },
      },
    });
    // 3. Malformed envelope (wrong version) should be safely ignored
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess_collab_1",
        update: {
          sessionUpdate: "session_info_update",
          _meta: { nousCollab: { version: 99, roomId: "", event: { type: "bogus" } } },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess_collab_1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf-8",
    );

    const adapter = new AcpProviderAdapter({
      id: "pi-acp",
      command: process.execPath,
      args: [mockScript],
    });
    cleanups.push(() => adapter.dispose());

    const events: CanonicalTurnEvent[] = [];
    const res = await adapter.runTurn({
      runId: "run-collab-meta-1",
      cwd: dir,
      prompt: "/swarm Ship feature X",
      onEvent: (ev) => events.push(ev),
    });

    expect(res.finalText).toBe("Done.");
    const collabEvents = events.filter(
      (e): e is CollabRoomTurnEvent => e.type === "collab_room_event",
    );
    expect(collabEvents).toHaveLength(2);
    expect(collabEvents[0]).toMatchObject({
      type: "collab_room_event",
      roomId: "pi_swarm_demo1",
      event: { type: "room_state" },
    });
    expect(collabEvents[1]).toMatchObject({
      type: "collab_room_event",
      roomId: "pi_swarm_demo1",
      event: {
        type: "board_post",
        post: {
          seq: 1,
          authorHandle: "coder",
          mentions: ["reviewer"],
        },
      },
    });
    // Ensure session_info_update carrying _meta.nousCollab did NOT leak spurious acp_extension events
    expect(events.filter((e) => e.type === "acp_extension")).toHaveLength(0);
  });

  it("projects legacy AGY swarm fixtures (members.json, plan.json, board.jsonl) into unified collab_room_event with runtimeKind external_swarm", () => {
    const dir = makeTempDir("nous-agy-projector-unit");
    writeFileSync(
      join(dir, "members.json"),
      JSON.stringify({
        title: "Legacy AGY Audit",
        members: {
          coordinator: {
            conversation_id: "sess_agy_coord",
            role: "coordinator",
            wake_mode: "working",
          },
          "Researcher-1": {
            conversation_id: "conv_res_1",
            role: "worker",
            model: "gemini-2.5-flash",
            applied_model: "gemini-2.5-pro",
            wake_mode: "working",
            killed: false,
          },
          "Coder-Alpha": {
            conversation_id: "conv_code_1",
            role: "coder",
            model: "claude-sonnet-4-5",
            wake_mode: "waiting",
            killed: false,
          },
        },
      }),
      "utf-8",
    );
    writeFileSync(
      join(dir, "plan.json"),
      JSON.stringify({
        goal: "Audit and fix auth flow",
        tasks: {
          "Researcher-1": "Inspect auth middleware",
          "Coder-Alpha": "Patch token expiry check",
        },
      }),
      "utf-8",
    );
    writeFileSync(
      join(dir, "board.jsonl"),
      [
        JSON.stringify({
          seq: 1,
          agent: "coordinator",
          kind: "brief",
          text: "@researcher-1 inspect auth and hand off to @coder-alpha",
          time: 1_700_000_001_000,
        }),
        JSON.stringify({
          seq: 2,
          agent: "Researcher-1",
          author_conversation_id: "conv_res_1",
          kind: "finding",
          text: "Found bug in token.ts; @coder-alpha please patch (ignore `foo@bar.com` and `@fake`)",
          time: 1_700_000_002_000,
        }),
      ].join("\n") + "\n",
      "utf-8",
    );

    const projector = new AgySwarmCollabProjector({
      roomId: "agy_swarm_sess_agy_coord",
      parentSessionId: "sess_agy_coord",
    });
    const boardReader = new AgySwarmBoardReader(dir);

    const snap1 = readAgySwarmMembers(dir)!;
    const plan1 = readAgySwarmPlan(dir);
    const entries1 = boardReader.poll({ flushFinal: true });

    const batch1 = projector.project({
      snapshot: snap1,
      plan: plan1,
      boardEntries: entries1,
      nowMs: 1_700_000_005_000,
    });

    const roomStateEv = batch1.find((e) => e.event.type === "room_state");
    expect(roomStateEv).toBeDefined();
    if (roomStateEv?.event.type === "room_state") {
      expect(roomStateEv.event.room.title).toBe("Legacy AGY Audit");
      expect(roomStateEv.event.members?.every((m) => m.runtimeKind === "external_swarm")).toBe(true);
      expect(roomStateEv.event.members?.map((m) => m.handle)).toEqual([
        "coordinator",
        "researcher-1",
        "coder-alpha",
      ]);
      expect(roomStateEv.event.members?.find((m) => m.handle === "researcher-1")).toMatchObject({
        role: "researcher",
        model: "gemini-2.5-pro",
        state: "working",
        runtimeKind: "external_swarm",
      });
    }

    const goalEv = batch1.find((e) => e.event.type === "goal_updated");
    expect(goalEv).toBeDefined();
    if (goalEv?.event.type === "goal_updated") {
      expect(goalEv.event.goal.objective).toBe("Audit and fix auth flow");
      expect(goalEv.event.goal.tasks).toHaveLength(2);
    }

    const postEvs = batch1.filter((e) => e.event.type === "board_post");
    expect(postEvs).toHaveLength(2);
    if (postEvs[0]?.event.type === "board_post" && postEvs[1]?.event.type === "board_post") {
      expect(postEvs[0].event.post.authorHandle).toBe("coordinator");
      expect(postEvs[0].event.post.mentions).toEqual(["researcher-1", "coder-alpha"]);
      expect(postEvs[1].event.post.authorHandle).toBe("researcher-1");
      expect(postEvs[1].event.post.mentions).toEqual(["coder-alpha"]);
    }

    // Second poll: update coder state + append [done] post -> emits member_upsert + task_report board_post
    writeFileSync(
      join(dir, "members.json"),
      JSON.stringify({
        title: "Legacy AGY Audit",
        members: {
          "Researcher-1": {
            conversation_id: "conv_res_1",
            role: "worker",
            applied_model: "gemini-2.5-pro",
            wake_mode: "done",
            killed: false,
          },
          "Coder-Alpha": {
            conversation_id: "conv_code_1",
            role: "coder",
            model: "claude-sonnet-4-5",
            wake_mode: "working",
            killed: false,
          },
        },
      }),
      "utf-8",
    );
    appendFileSync(
      join(dir, "board.jsonl"),
      JSON.stringify({
        seq: 3,
        agent: "Coder-Alpha",
        author_conversation_id: "conv_code_1",
        text: "[done] Patched token expiry check @coordinator",
        time: 1_700_000_008_000,
      }) + "\n",
      "utf-8",
    );

    const batch2 = projector.project({
      snapshot: readAgySwarmMembers(dir)!,
      plan: readAgySwarmPlan(dir),
      boardEntries: boardReader.poll({ flushFinal: true }),
      nowMs: 1_700_000_009_000,
    });

    const memberUpserts = batch2.filter((e) => e.event.type === "member_upsert");
    expect(memberUpserts).toHaveLength(2);
    const donePost = batch2.find((e) => e.event.type === "board_post");
    expect(donePost?.event.type).toBe("board_post");
    if (donePost?.event.type === "board_post") {
      expect(donePost.event.post.kind).toBe("task_report");
      expect(donePost.event.post.seq).toBe(3);
      expect(donePost.event.post.mentions).toEqual(["coordinator"]);
    }
  });

  it("streams unified collab_room_event directly from AcpProviderAdapter when polling a live AGY swarm directory", async () => {
    const dir = makeTempDir("nous-acp-agy-live-collab");
    const geminiDir = join(dir, "gemini");
    const appDataDir = "agy-cli";
    const sessionUuid = "44444444-1111-4222-8333-444444444444";
    const workerId = "dddddddd-1111-4222-8333-444444444441";
    const mockScript = join(dir, "mock-agy-live-collab.mjs");

    writeFileSync(
      mockScript,
      `
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import readline from "node:readline";

const swarmDir = join(${JSON.stringify(geminiDir)}, ${JSON.stringify(appDataDir)}, "brain", ${JSON.stringify(sessionUuid)}, ".system_generated", "swarm");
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
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: ${JSON.stringify(sessionUuid)} } });
    return;
  }
  if (msg.method === "session/prompt") {
    mkdirSync(swarmDir, { recursive: true });
    writeFileSync(
      join(swarmDir, "members.json"),
      JSON.stringify({
        title: "AGY Unified Projection",
        members: {
          "reviewer-1": {
            conversation_id: ${JSON.stringify(workerId)},
            role: "reviewer",
            applied_model: "gemini-2.5-pro",
            wake_mode: "working",
            killed: false,
          },
        },
      }),
      "utf-8",
    );
    writeFileSync(
      join(swarmDir, "plan.json"),
      JSON.stringify({ goal: "Review PR #266", tasks: { "reviewer-1": "Audit collab room projection" } }),
      "utf-8",
    );
    writeFileSync(
      join(swarmDir, "board.jsonl"),
      JSON.stringify({ seq: 1, agent: "reviewer-1", author_conversation_id: ${JSON.stringify(workerId)}, text: "[done] Audit complete @coordinator" }) + "\\n",
      "utf-8",
    );

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: ${JSON.stringify(sessionUuid)},
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_swarm_1",
          name: "swarm",
          title: "Run swarm",
          status: "in_progress",
          rawInput: { action: "add", name: "reviewer-1" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: ${JSON.stringify(sessionUuid)},
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_swarm_1",
          status: "completed",
          rawOutput: {},
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: ${JSON.stringify(sessionUuid)},
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Swarm done." } },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf-8",
    );

    const adapter = new AcpProviderAdapter({
      id: "agy-acp",
      command: process.execPath,
      args: [mockScript, "--gemini-dir", geminiDir, "--app-data-dir", appDataDir],
    });
    cleanups.push(() => adapter.dispose());

    const events: CanonicalTurnEvent[] = [];
    await adapter.runTurn({
      runId: "run-agy-collab-proj",
      sessionId: "hub_sess_agy_1",
      cwd: dir,
      prompt: "/swarm Review PR #266",
      onEvent: (ev) => events.push(ev),
    });

    const collabEvents = events.filter(
      (e): e is CollabRoomTurnEvent => e.type === "collab_room_event",
    );
    expect(collabEvents.length).toBeGreaterThanOrEqual(3);
    expect(collabEvents.some((e) => e.event.type === "room_state")).toBe(true);
    expect(collabEvents.some((e) => e.event.type === "goal_updated")).toBe(true);
    const postEv = collabEvents.find((e) => e.event.type === "board_post");
    expect(postEv).toBeDefined();
    if (postEv?.event.type === "board_post") {
      expect(postEv.event.post.authorHandle).toBe("reviewer-1");
      expect(postEv.event.post.kind).toBe("task_report");
      expect(postEv.event.post.content).toContain("Audit complete");
    }
    const roomStateEv = collabEvents.find((e) => e.event.type === "room_state");
    if (roomStateEv?.event.type === "room_state") {
      expect(
        roomStateEv.event.members?.find((m) => m.handle === "reviewer-1")?.runtimeKind,
      ).toBe("external_swarm");
    }
  });
});
