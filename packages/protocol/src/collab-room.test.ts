import { describe, expect, it } from "vitest";
import {
  AddCollabMemberInputSchema,
  AdvanceCouncilInputSchema,
  COLLAB_MAX_ACCEPTANCE_CRITERIA,
  COLLAB_MAX_DECISIONS,
  COLLAB_MAX_OPEN_QUESTIONS,
  COLLAB_MAX_TASKS,
  CanonicalTurnEventSchema,
  CollabAcpWireEnvelopeSchema,
  CollabBoardPostKindSchema,
  CollabBoardPostSchema,
  CollabCouncilStageSchema,
  CollabFloorPolicySchema,
  CollabGoalBlackboardSchema,
  CollabMemberRecordSchema,
  CollabMemberRoleSchema,
  CollabMemberRuntimeSchema,
  CollabMemberStateSchema,
  CollabMemberUsageSchema,
  CollabRoomConfigSchema,
  CollabRoomEventSchema,
  CollabRoomKindSchema,
  CollabRoomRecordSchema,
  CollabRoomStatusSchema,
  CollabRoomTurnEventSchema,
  CollabTaskNodeSchema,
  CollabTaskStatusSchema,
  CreateCollabRoomInputSchema,
  PostCollabBoardInputSchema,
  UpdateCollabGoalInputSchema,
  UpsertCollabTaskInputSchema,
} from "./index.js";

describe("CollabRoom protocol schemas", () => {
  it("validates all enum schemas and rejects unknown values", () => {
    expect(CollabRoomKindSchema.parse("swarm")).toBe("swarm");
    expect(CollabRoomKindSchema.parse("group")).toBe("group");
    expect(CollabRoomKindSchema.parse("council")).toBe("council");
    expect(() => CollabRoomKindSchema.parse("debate")).toThrow();

    expect(CollabFloorPolicySchema.parse("directed")).toBe("directed");
    expect(CollabFloorPolicySchema.parse("council")).toBe("council");
    expect(CollabFloorPolicySchema.parse("open")).toBe("open");
    expect(() => CollabFloorPolicySchema.parse("round_robin")).toThrow();

    for (const s of ["active", "paused", "review", "done", "archived"] as const) {
      expect(CollabRoomStatusSchema.parse(s)).toBe(s);
    }
    expect(() => CollabRoomStatusSchema.parse("closed")).toThrow();

    for (const r of [
      "pi_inproc",
      "nous_bot",
      "federation_peer",
      "external_swarm",
      "owner",
    ] as const) {
      expect(CollabMemberRuntimeSchema.parse(r)).toBe(r);
    }
    expect(() => CollabMemberRuntimeSchema.parse("unknown_runtime")).toThrow();

    for (const role of [
      "owner",
      "coordinator",
      "researcher",
      "coder",
      "reviewer",
      "specialist",
      "bot",
    ] as const) {
      expect(CollabMemberRoleSchema.parse(role)).toBe(role);
    }

    for (const state of [
      "working",
      "waiting",
      "idle",
      "blocked",
      "done",
      "error",
      "killed",
    ] as const) {
      expect(CollabMemberStateSchema.parse(state)).toBe(state);
    }

    for (const kind of [
      "chat",
      "brief",
      "finding",
      "critique",
      "decision",
      "handoff",
      "synthesis",
      "task_report",
      "stall_nudge",
      "system",
    ] as const) {
      expect(CollabBoardPostKindSchema.parse(kind)).toBe(kind);
    }

    for (const status of [
      "todo",
      "running",
      "review",
      "done",
      "failed",
      "cancelled",
    ] as const) {
      expect(CollabTaskStatusSchema.parse(status)).toBe(status);
    }

    for (const stage of [
      "idle",
      "blind",
      "critique",
      "synthesis",
      "decided",
    ] as const) {
      expect(CollabCouncilStageSchema.parse(stage)).toBe(stage);
    }
  });

  it("enforces strict handle regex on members and posts", () => {
    const validMember = CollabMemberRecordSchema.parse({
      memberId: "m1",
      roomId: "r1",
      handle: "coder_1-alpha",
      displayName: "Coder 1",
      role: "coder",
      runtimeKind: "pi_inproc",
      lastActivityAt: 1700000000000,
    });
    expect(validMember.channels).toEqual(["main"]);
    expect(validMember.workspaceMode).toBe("inherit");
    expect(validMember.state).toBe("idle");
    expect(validMember.lastReadSeq).toBe(0);
    expect(validMember.lastPostSeq).toBe(0);

    const invalidHandles = [
      "",
      "Alice", // uppercase
      "-leading-dash",
      "_leading_underscore",
      "has space",
      "dot.not.allowed",
      "a".repeat(33), // > 32 chars
      "@alice",
    ];
    for (const badHandle of invalidHandles) {
      expect(() =>
        CollabMemberRecordSchema.parse({
          memberId: "m1",
          roomId: "r1",
          handle: badHandle,
          displayName: "Bad",
          role: "bot",
          runtimeKind: "nous_bot",
          lastActivityAt: 1700000000000,
        }),
      ).toThrow();
    }

    // Boundary: 32 chars exactly is valid
    const maxLen = CollabMemberRecordSchema.parse({
      memberId: "m2",
      roomId: "r1",
      handle: "a".repeat(32),
      displayName: "Max",
      role: "bot",
      runtimeKind: "nous_bot",
      lastActivityAt: 1700000000000,
    });
    expect(maxLen.handle).toHaveLength(32);
  });

  it("applies default CollabRoomConfig values and rejects invalid yield range", () => {
    const cfg = CollabRoomConfigSchema.parse({});
    expect(cfg).toEqual({
      maxAutoHops: 5,
      maxBotTurnsSinceOwner: 12,
      stallThresholdMs: 180_000,
      maxStallNudges: 3,
      maxHeldRetries: 4,
      dedupLcsRatio: 0.6,
      dedupMinChars: 6,
      spokenYieldMinMs: 1000,
      spokenYieldMaxMs: 4000,
    });

    expect(() =>
      CollabRoomConfigSchema.parse({
        spokenYieldMinMs: 5000,
        spokenYieldMaxMs: 1000,
      }),
    ).toThrow(/spokenYieldMaxMs/);

    expect(() =>
      CollabRoomConfigSchema.parse({ dedupLcsRatio: 1.2 }),
    ).toThrow();
    expect(() =>
      CollabRoomConfigSchema.parse({ tokenBudget: 0 }),
    ).toThrow();
    expect(() =>
      CollabRoomConfigSchema.parse({ costBudgetUsd: -1 }),
    ).toThrow();
  });

  it("enforces bounded caps on CollabGoalBlackboard arrays", () => {
    const base = CollabGoalBlackboardSchema.parse({});
    expect(base.revision).toBe(0);
    expect(base.decisions).toEqual([]);

    expect(() =>
      CollabGoalBlackboardSchema.parse({
        acceptanceCriteria: Array.from(
          { length: COLLAB_MAX_ACCEPTANCE_CRITERIA + 1 },
          (_, i) => `crit-${i}`,
        ),
      }),
    ).toThrow();

    expect(() =>
      CollabGoalBlackboardSchema.parse({
        decisions: Array.from({ length: COLLAB_MAX_DECISIONS + 1 }, (_, i) => ({
          id: `d-${i}`,
          summary: `Decision ${i}`,
          decidedBy: "owner",
          atSeq: i,
          createdAt: 1700000000000 + i,
        })),
      }),
    ).toThrow();

    expect(() =>
      CollabGoalBlackboardSchema.parse({
        openQuestions: Array.from(
          { length: COLLAB_MAX_OPEN_QUESTIONS + 1 },
          (_, i) => ({
            id: `q-${i}`,
            question: `Question ${i}?`,
            raisedBy: "researcher",
            resolved: false,
          }),
        ),
      }),
    ).toThrow();

    expect(() =>
      CollabGoalBlackboardSchema.parse({
        tasks: Array.from({ length: COLLAB_MAX_TASKS + 1 }, (_, i) => ({
          taskId: `t-${i}`,
          title: `Task ${i}`,
        })),
      }),
    ).toThrow();
  });

  it("validates CollabRoomRecord, CollabBoardPost, CollabMemberUsage, and CollabTaskNode", () => {
    const usage = CollabMemberUsageSchema.parse({
      inputTokens: 1200,
      cachedTokens: 800,
      outputTokens: 300,
      costUsd: 0.042,
    });
    expect(usage.costUsd).toBe(0.042);

    const post = CollabBoardPostSchema.parse({
      seq: 1,
      roomId: "room_1",
      authorId: "m1",
      authorHandle: "coordinator",
      authorDisplayName: "Coordinator",
      kind: "brief",
      mentions: ["coder", "reviewer"],
      content: "@coder implement and @reviewer verify",
      privateTraceRef: {
        sessionId: "sess_1",
        subagentId: "sub_1",
        turnIndex: 2,
        stepCount: 5,
        durationMs: 1234,
      },
      createdAt: 1700000000000,
    });
    expect(post.channel).toBe("main");
    expect(post.revealed).toBe(true);

    const task = CollabTaskNodeSchema.parse({
      taskId: "t1",
      title: "Build protocol",
      assigneeHandle: "coder",
      dependsOn: [],
      status: "running",
      executionRef: { worktreeBranch: "feat/collab", commitSha: "abc1234" },
      verifyCommand: "pnpm test",
      verifyPassed: true,
    });
    expect(task.taskId).toBe("t1");

    const room = CollabRoomRecordSchema.parse({
      id: "room_1",
      kind: "swarm",
      title: "Wave 0",
      floorPolicy: "directed",
      goal: { revision: 1, tasks: [task] },
      config: {},
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
    });
    expect(room.nextSeq).toBe(1);
    expect(room.status).toBe("active");
    expect(room.councilStage).toBe("idle");
  });

  it("validates CollabRoomEvent discriminated union, ACP wire envelope, and CanonicalTurnEvent integration", () => {
    const postEvent = CollabRoomEventSchema.parse({
      type: "board_post",
      post: {
        seq: 1,
        roomId: "room_1",
        authorId: "m1",
        authorHandle: "alice",
        authorDisplayName: "Alice",
        content: "hello",
        createdAt: 1700000000000,
      },
    });
    expect(postEvent.type).toBe("board_post");

    const envelope = CollabAcpWireEnvelopeSchema.parse({
      version: 1,
      roomId: "room_1",
      event: postEvent,
    });
    expect(envelope.version).toBe(1);

    // Reject wrong wire version or unknown event type
    expect(() =>
      CollabAcpWireEnvelopeSchema.parse({
        version: 2,
        roomId: "room_1",
        event: postEvent,
      }),
    ).toThrow();
    expect(() =>
      CollabRoomEventSchema.parse({
        type: "unknown_event_kind",
        roomId: "room_1",
      }),
    ).toThrow();

    // CanonicalTurnEventSchema accepts collab_room_event
    const turnEvent = CanonicalTurnEventSchema.parse({
      type: "collab_room_event",
      roomId: "room_1",
      event: {
        type: "council_revealed",
        roomId: "room_1",
        blindRoundId: "round_1",
        revealedSeqs: [2, 3],
        councilStage: "critique",
      },
    });
    expect(turnEvent.type).toBe("collab_room_event");

    // Direct schema parse also works
    expect(CollabRoomTurnEventSchema.parse(turnEvent).roomId).toBe("room_1");

    // Backward compatibility: existing canonical events remain valid
    expect(
      CanonicalTurnEventSchema.parse({ type: "text_delta", text: "hi" }).type,
    ).toBe("text_delta");
    expect(
      CanonicalTurnEventSchema.parse({ type: "done", finalText: "ok" }).type,
    ).toBe("done");
  });

  it("validates API/CLI/MCP request schemas", () => {
    expect(
      CreateCollabRoomInputSchema.parse({
        kind: "council",
        title: "Architecture Review",
      }).kind,
    ).toBe("council");

    expect(
      AddCollabMemberInputSchema.parse({
        handle: "reviewer",
        displayName: "Reviewer",
        role: "reviewer",
        runtimeKind: "nous_bot",
        botId: "bot_1",
      }).channels,
    ).toEqual(["main"]);

    expect(
      PostCollabBoardInputSchema.parse({
        authorId: "m1",
        content: "@reviewer please check",
        seenSeq: 3,
      }).channel,
    ).toBe("main");
    expect(() =>
      PostCollabBoardInputSchema.parse({ authorId: "m1", content: "   " }),
    ).toThrow();

    expect(
      AdvanceCouncilInputSchema.parse({
        action: "start_blind",
        roundId: "r1",
        participantHandles: ["alice", "bob"],
      }).action,
    ).toBe("start_blind");
    expect(
      AdvanceCouncilInputSchema.parse({ action: "reveal" }).action,
    ).toBe("reveal");
    expect(
      AdvanceCouncilInputSchema.parse({
        action: "start_synthesis",
        chairHandle: "coordinator",
      }).action,
    ).toBe("start_synthesis");
    expect(() =>
      AdvanceCouncilInputSchema.parse({ action: "invalid_action" }),
    ).toThrow();

    expect(
      UpdateCollabGoalInputSchema.parse({
        title: "Ship Wave 0",
        expectedRevision: 2,
      }).expectedRevision,
    ).toBe(2);

    expect(
      UpsertCollabTaskInputSchema.parse({
        taskId: "task-1",
        title: "Implement core",
      }).status,
    ).toBe("todo");
  });
});
