import { describe, expect, it } from "vitest";
import type { DurableEventRecord } from "./lib/api.js";
import { classifyDurableWsEvent } from "./lib/app-routing.js";
import {
  buildConversationTimeline,
  extractNativeSubagentLanesFromTurns,
  groupSubagentToolSteps,
} from "./lib/chat-stream.js";
import {
  mergeLiveThinkingSnapshot,
  resolveRunningTurnStartMs,
} from "./components/ConversationStage.js";

describe("Wave A2 web subagent swimlanes, wakeup hygiene & persistent timers", () => {
  it("groups <uuid>:<callId> subagent tool calls into parallel swimlanes while keeping parent tools isolated", () => {
    const subA = "11111111-2222-4333-8444-555555555555";
    const subB = "7262b454-19c2-4f0c-9a1f-d9db308a7fbe";
    const events: DurableEventRecord[] = [
      {
        seq: 1,
        eventId: "ev_u1",
        sessionId: "sess_main",
        turnIndex: 1,
        generation: 1,
        kind: "user_msg",
        payload: { text: "Audit backend and frontend in parallel", permissionLevel: "L1" },
        createdAt: 10_000,
      },
      {
        seq: 2,
        eventId: "ev_spawn_a_call",
        sessionId: "sess_main",
        turnIndex: 1,
        generation: 1,
        kind: "tool_call",
        payload: {
          callId: "call_spawn_a",
          name: "invoke_subagent",
          input: { TypeName: "research", Role: "Backend Auditor", Prompt: "Check Hub MCP routes" },
        },
        createdAt: 10_100,
      },
      {
        seq: 3,
        eventId: "ev_spawn_a_evt",
        sessionId: "sess_main",
        turnIndex: 1,
        generation: 1,
        kind: "subagent_spawn",
        payload: {
          subagentId: subA,
          parentCallId: "call_spawn_a",
          role: "Backend Auditor",
          promptPreview: "Check Hub MCP routes",
        },
        createdAt: 10_120,
      },
      {
        seq: 4,
        eventId: "ev_spawn_a_res",
        sessionId: "sess_main",
        turnIndex: 1,
        generation: 1,
        kind: "tool_result",
        payload: {
          callId: "call_spawn_a",
          output: JSON.stringify({ conversationId: subA }),
          isError: false,
          durationMs: 30,
          subagentId: subA,
          subagentRole: "Backend Auditor",
        },
        createdAt: 10_130,
      },
      {
        seq: 5,
        eventId: "ev_sub_a_1",
        sessionId: "sess_main",
        turnIndex: 1,
        generation: 1,
        kind: "tool_call",
        payload: {
          callId: `${subA}:read_1`,
          name: "read_file",
          input: { path: "apps/hub/src/controlled-tools.ts" },
          isSubagentTool: true,
          subagentId: subA,
          subagentRole: "Backend Auditor",
        },
        createdAt: 10_200,
      },
      {
        seq: 6,
        eventId: "ev_sub_a_1_res",
        sessionId: "sess_main",
        turnIndex: 1,
        generation: 1,
        kind: "tool_result",
        payload: {
          callId: `${subA}:read_1`,
          output: "ok",
          isError: false,
          durationMs: 120,
          isSubagentTool: true,
          subagentId: subA,
        },
        createdAt: 10_320,
      },
      {
        seq: 7,
        eventId: "ev_sub_b_1",
        sessionId: "sess_main",
        turnIndex: 1,
        generation: 1,
        kind: "tool_call",
        payload: {
          // Even without explicit isSubagentTool flag, <uuid>:<callId> groups cleanly!
          callId: `${subB}:grep_1`,
          name: "grep_search",
          input: { query: "ToolTimelineGroup" },
        },
        createdAt: 10_250,
      },
      {
        seq: 8,
        eventId: "ev_sub_a_done",
        sessionId: "sess_main",
        turnIndex: 1,
        generation: 1,
        kind: "subagent_done",
        payload: {
          subagentId: subA,
          role: "Backend Auditor",
          status: "completed",
          durationMs: 1500,
        },
        createdAt: 11_620,
      },
    ];

    const turns = buildConversationTimeline(events);
    expect(turns).toHaveLength(1);
    const { parentTools, lanes } = groupSubagentToolSteps(turns[0]!.tools, turns[0]!.subagents);

    // Parent tools contain ONLY the parent spawn tool, NOT the subagent child calls
    expect(parentTools).toHaveLength(1);
    expect(parentTools[0]!.callId).toBe("call_spawn_a");

    // Two parallel subagent lanes with isolated step counts and independent statuses
    expect(lanes).toHaveLength(2);
    const laneA = lanes.find((l) => l.subagentId === subA)!;
    const laneB = lanes.find((l) => l.subagentId === subB)!;
    expect(laneA.role).toBe("Backend Auditor");
    expect(laneA.status).toBe("done");
    expect(laneA.tools).toHaveLength(1);
    expect(laneA.durationMs).toBe(1500);
    expect(laneB.status).toBe("running");
    expect(laneB.tools).toHaveLength(1);

    // InspectorCollaborationPanel helper extracts both lanes across turns
    const inspectorLanes = extractNativeSubagentLanesFromTurns(turns);
    expect(inspectorLanes.map((l) => l.subagentId)).toEqual([subA, subB]);
  });

  it("never extracts delegatedSessionId from nous_schedule_wakeup output in timeline builder", () => {
    const events: DurableEventRecord[] = [
      {
        seq: 1,
        eventId: "ev_w1",
        sessionId: "sess_self_123",
        turnIndex: 1,
        generation: 1,
        kind: "tool_call",
        payload: {
          callId: "call_wakeup_1",
          name: "nous_schedule_wakeup",
          input: { delaySeconds: 60, prompt: "Re-check build" },
        },
        createdAt: 20_000,
      },
      {
        seq: 2,
        eventId: "ev_w2",
        sessionId: "sess_self_123",
        turnIndex: 1,
        generation: 1,
        kind: "tool_result",
        payload: {
          callId: "call_wakeup_1",
          output: JSON.stringify({
            ok: true,
            wakeupId: "cron_1",
            targetSessionId: "sess_self_123",
          }),
          isError: false,
          durationMs: 15,
        },
        createdAt: 20_015,
      },
    ];
    const turns = buildConversationTimeline(events);
    expect(turns[0]!.tools[0]!.delegatedSessionId).toBeUndefined();
  });

  it("anchors running turn timer across component remounts and browser refresh without resetting to 0s", () => {
    const persistedTurnStart = 1_798_000_000_000;
    const remountNow = persistedTurnStart + 185_000; // 3m 5s into turn!

    // Case 1: Hub serverActiveTurnStartedAt is present -> uses exact persisted start
    expect(
      resolveRunningTurnStartMs({
        isRunning: true,
        serverActiveTurnStartedAt: persistedTurnStart,
        sessionActiveTurnStartedAt: persistedTurnStart + 500,
        optimisticCreatedAt: remountNow,
        fallbackAnchorMs: null, // simulates fresh remount!
        now: remountNow,
      }),
    ).toBe(persistedTurnStart);

    // Case 2: Before /events returns, uses session.activeTurnStartedAt from /sessions
    expect(
      resolveRunningTurnStartMs({
        isRunning: true,
        serverActiveTurnStartedAt: null,
        sessionActiveTurnStartedAt: persistedTurnStart,
        fallbackAnchorMs: null,
        now: remountNow,
      }),
    ).toBe(persistedTurnStart);

    // Case 3: Falls back to active unsettled lastTurn.userEvent.createdAt (matches final turnDurationMs!)
    expect(
      resolveRunningTurnStartMs({
        isRunning: true,
        serverActiveTurnStartedAt: null,
        sessionActiveTurnStartedAt: null,
        lastTurn: {
          userEvent: {
            eventId: "ev_1",
            text: "Build project",
            permissionLevel: "L1",
            artifacts: [],
            createdAt: persistedTurnStart,
          },
          childReports: [],
        },
        fallbackAnchorMs: null,
        now: remountNow,
      }),
    ).toBe(persistedTurnStart);

    // Case 4: Before server ack, uses optimisticMsg.createdAt
    expect(
      resolveRunningTurnStartMs({
        isRunning: true,
        serverActiveTurnStartedAt: null,
        sessionActiveTurnStartedAt: null,
        lastTurn: null,
        optimisticCreatedAt: persistedTurnStart + 100,
        fallbackAnchorMs: null,
        now: remountNow,
      }),
    ).toBe(persistedTurnStart + 100);

    // Case 5: Not running -> null
    expect(
      resolveRunningTurnStartMs({
        isRunning: false,
        serverActiveTurnStartedAt: persistedTurnStart,
        now: remountNow,
      }),
    ).toBeNull();
  });

  it("merges replayed Hub liveThinking snapshots with subsequent WS thinking deltas without duplication", () => {
    expect(mergeLiveThinkingSnapshot("Step 1...", "")).toBe("Step 1...");
    expect(mergeLiveThinkingSnapshot("", "Step 1...")).toBe("Step 1...");
    expect(mergeLiveThinkingSnapshot("Step 1...", "Step 1... Step 2...")).toBe("Step 1... Step 2...");
    expect(mergeLiveThinkingSnapshot("Step 1... Step 2", "Step 2... Step 3")).toBe(
      "Step 1... Step 2... Step 3",
    );
    expect(mergeLiveThinkingSnapshot("Before reconnect. ", "After reconnect.")).toBe(
      "Before reconnect. After reconnect.",
    );
  });

  it("routes session_metrics_updated without polling storms and routes subagent events cleanly", () => {
    expect(classifyDurableWsEvent({ kind: "session_metrics_updated", sessionId: "sess_1" })).toEqual({
      scopes: [],
      incrementEventTick: false,
      incrementWorkstreamEventTick: false,
      workstreamId: null,
    });
    expect(classifyDurableWsEvent({ kind: "subagent_spawn", sessionId: "sess_1" })).toEqual({
      scopes: ["sessions"],
      incrementEventTick: true,
      incrementWorkstreamEventTick: false,
      workstreamId: null,
    });
    expect(classifyDurableWsEvent({ kind: "subagent_done", sessionId: "sess_1" })).toEqual({
      scopes: ["sessions"],
      incrementEventTick: true,
      incrementWorkstreamEventTick: false,
      workstreamId: null,
    });
  });
});
