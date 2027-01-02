import { describe, expect, it } from "vitest";
import {
  CollabBoardPostSchema,
  CollabMemberRecordSchema,
  CollabRoomRecordSchema,
  type CollabBoardPost,
  type CollabMemberRecord,
  type CollabRoomRecord,
} from "@nous/protocol";
import {
  ZeroLlmStallWatchdog,
  createInitialStallWatchdogState,
  evaluateRoomStall,
} from "./stall-watchdog.js";

function makeRoom(overrides: Partial<CollabRoomRecord> = {}): CollabRoomRecord {
  return CollabRoomRecordSchema.parse({
    id: "room_1",
    kind: "swarm",
    title: "Stall Test",
    floorPolicy: "directed",
    goal: { revision: 0 },
    config: {
      maxAutoHops: 5,
      maxBotTurnsSinceOwner: 12,
      stallThresholdMs: 60_000,
      maxStallNudges: 3,
      maxHeldRetries: 4,
      dedupLcsRatio: 0.6,
      dedupMinChars: 6,
      spokenYieldMinMs: 1000,
      spokenYieldMaxMs: 4000,
    },
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  });
}

function makeMember(
  overrides: Partial<CollabMemberRecord> & { memberId: string; handle: string },
): CollabMemberRecord {
  return CollabMemberRecordSchema.parse({
    roomId: "room_1",
    displayName: overrides.handle,
    role: "coder",
    runtimeKind: "pi_inproc",
    state: "idle",
    lastActivityAt: 1_000,
    ...overrides,
  });
}

function makePost(
  overrides: Partial<CollabBoardPost> & {
    seq: number;
    authorId: string;
    authorHandle: string;
    content: string;
  },
): CollabBoardPost {
  return CollabBoardPostSchema.parse({
    roomId: "room_1",
    authorDisplayName: overrides.authorHandle,
    createdAt: 1_000 + overrides.seq * 100,
    ...overrides,
  });
}

describe("ZeroLlmStallWatchdog", () => {
  const owner = makeMember({
    memberId: "m_owner",
    handle: "owner",
    role: "owner",
    runtimeKind: "owner",
  });
  const coord = makeMember({
    memberId: "m_coord",
    handle: "coord",
    role: "coordinator",
    state: "waiting",
  });
  const alice = makeMember({
    memberId: "m_alice",
    handle: "alice",
    state: "waiting",
  });

  it("stays dormant when room is not active, a member is working within threshold, or all tasks are terminal", () => {
    const pausedRoom = makeRoom({ status: "paused" });
    expect(
      evaluateRoomStall({
        room: pausedRoom,
        members: [owner, coord, alice],
        posts: [
          makePost({
            seq: 1,
            authorId: coord.memberId,
            authorHandle: coord.handle,
            mentions: ["alice"],
            content: "@alice ping",
          }),
        ],
        nowMs: 200_000,
        state: createInitialStallWatchdogState(),
      }),
    ).toBeNull();

    // Healthy active working member within stallThresholdMs (60s)
    const activeRoom = makeRoom({ status: "active" });
    const workingAlice = { ...alice, state: "working" as const, lastActivityAt: 50_000 };
    expect(
      evaluateRoomStall({
        room: activeRoom,
        members: [owner, coord, workingAlice],
        posts: [],
        nowMs: 100_000, // 50s elapsed < 60s
        state: createInitialStallWatchdogState(),
      }),
    ).toBeNull();

    // All tasks completed/cancelled with no pending mentions
    const doneTasksRoom = makeRoom({
      goal: {
        revision: 2,
        acceptanceCriteria: [],
        decisions: [],
        openQuestions: [],
        tasks: [
          { taskId: "t1", title: "Done", dependsOn: [], status: "done" },
          { taskId: "t2", title: "Cancelled", dependsOn: [], status: "cancelled" },
        ],
      },
    });
    expect(
      evaluateRoomStall({
        room: doneTasksRoom,
        members: [owner, coord, alice],
        posts: [],
        nowMs: 200_000,
        state: createInitialStallWatchdogState(),
      }),
    ).toBeNull();
  });

  it("detects all 4 stall causes in strict priority order", () => {
    const roomWithOpenTask = makeRoom({
      goal: {
        revision: 1,
        acceptanceCriteria: [],
        decisions: [],
        openQuestions: [],
        tasks: [{ taskId: "t1", title: "Implement", assigneeHandle: "alice", dependsOn: [], status: "todo" }],
      },
    });

    const mentionPost = makePost({
      seq: 2,
      authorId: coord.memberId,
      authorHandle: coord.handle,
      mentions: ["alice"],
      content: "@alice please start",
    });
    const orphanPost = makePost({
      seq: 3,
      authorId: alice.memberId,
      authorHandle: alice.handle,
      kind: "task_report",
      content: "Finished sub-step without pinging anyone",
    });

    // 1. unanswered_mention takes top priority over orphaned_result & circular_wait
    const res1 = evaluateRoomStall({
      room: roomWithOpenTask,
      members: [owner, { ...coord, lastReadSeq: 1 }, { ...alice, lastPostSeq: 1 }],
      posts: [mentionPost, orphanPost],
      nowMs: 100_000,
      state: createInitialStallWatchdogState(),
    });
    expect(res1?.cause).toBe("unanswered_mention");
    expect(res1?.targetHandle).toBe("alice");
    expect(res1?.citedSeqs).toEqual([2]);

    // 2. Once alice has posted (lastPostSeq: 3 >= 2), orphaned_result fires for coord
    const res2 = evaluateRoomStall({
      room: roomWithOpenTask,
      members: [owner, { ...coord, lastReadSeq: 2 }, { ...alice, lastPostSeq: 3 }],
      posts: [mentionPost, orphanPost],
      nowMs: 100_000,
      state: createInitialStallWatchdogState(),
    });
    expect(res2?.cause).toBe("orphaned_result");
    expect(res2?.targetHandle).toBe("coord");
    expect(res2?.citedSeqs).toEqual([3]);

    // 3. Once coord read seq 3, circular_wait fires because all are waiting while open task remains
    const res3 = evaluateRoomStall({
      room: roomWithOpenTask,
      members: [owner, { ...coord, lastReadSeq: 3 }, { ...alice, lastPostSeq: 3 }],
      posts: [mentionPost, orphanPost],
      nowMs: 100_000,
      state: createInitialStallWatchdogState(),
    });
    expect(res3?.cause).toBe("circular_wait");
    expect(res3?.targetHandle).toBe("coord");

    // 4. silent_worker_timeout fires when a working member exceeds stallThresholdMs
    const res4 = evaluateRoomStall({
      room: makeRoom(),
      members: [
        owner,
        coord,
        { ...alice, state: "working", lastActivityAt: 10_000, lastPostSeq: 1 },
      ],
      posts: [],
      nowMs: 70_000, // 60s >= 60s threshold
      state: createInitialStallWatchdogState(),
    });
    expect(res4?.cause).toBe("silent_worker_timeout");
    expect(res4?.targetHandle).toBe("alice");
  });

  it("enforces stallThresholdMs grace window on Priorities 1-3 (no spurious immediate nudges)", () => {
    const room = makeRoom({
      updatedAt: 5_000,
      goal: {
        revision: 1,
        acceptanceCriteria: [],
        decisions: [],
        openQuestions: [],
        tasks: [
          {
            taskId: "t1",
            title: "Build",
            assigneeHandle: "alice",
            dependsOn: [],
            status: "todo",
          },
        ],
      },
    }); // stallThresholdMs = 60_000

    // Priority 1: fresh @mention at t=5_000 -> dormant at t=5_050 and t=64_999, fires at t=65_000
    const freshMention = makePost({
      seq: 1,
      authorId: owner.memberId,
      authorHandle: owner.handle,
      mentions: ["alice"],
      content: "@alice please start",
      createdAt: 5_000,
    });
    expect(
      evaluateRoomStall({
        room,
        members: [owner, coord, alice],
        posts: [freshMention],
        nowMs: 5_050,
        state: createInitialStallWatchdogState(),
      }),
    ).toBeNull();
    expect(
      evaluateRoomStall({
        room,
        members: [owner, coord, alice],
        posts: [freshMention],
        nowMs: 64_999,
        state: createInitialStallWatchdogState(),
      }),
    ).toBeNull();
    expect(
      evaluateRoomStall({
        room,
        members: [owner, coord, alice],
        posts: [freshMention],
        nowMs: 65_000,
        state: createInitialStallWatchdogState(),
      })?.cause,
    ).toBe("unanswered_mention");

    // Priority 2: fresh finding/task_report at t=5_000 -> dormant at t=5_050, fires at t=65_000
    const freshReport = makePost({
      seq: 2,
      authorId: alice.memberId,
      authorHandle: alice.handle,
      kind: "task_report",
      content: "Completed phase 1",
      createdAt: 5_000,
    });
    expect(
      evaluateRoomStall({
        room,
        members: [owner, { ...coord, lastReadSeq: 1 }, { ...alice, lastPostSeq: 2 }],
        posts: [freshReport],
        nowMs: 5_050,
        state: createInitialStallWatchdogState(),
      }),
    ).toBeNull();
    expect(
      evaluateRoomStall({
        room,
        members: [owner, { ...coord, lastReadSeq: 1 }, { ...alice, lastPostSeq: 2 }],
        posts: [freshReport],
        nowMs: 65_000,
        state: createInitialStallWatchdogState(),
      })?.cause,
    ).toBe("orphaned_result");

    // Priority 3: fresh circular_wait (room.updatedAt=5_000, member activity=5_000) -> dormant at t=5_050, fires at t=65_000
    expect(
      evaluateRoomStall({
        room,
        members: [
          owner,
          { ...coord, lastActivityAt: 5_000 },
          { ...alice, lastActivityAt: 5_000 },
        ],
        posts: [],
        nowMs: 5_050,
        state: createInitialStallWatchdogState(),
      }),
    ).toBeNull();
    expect(
      evaluateRoomStall({
        room,
        members: [
          owner,
          { ...coord, lastActivityAt: 5_000 },
          { ...alice, lastActivityAt: 5_000 },
        ],
        posts: [],
        nowMs: 65_000,
        state: createInitialStallWatchdogState(),
      })?.cause,
    ).toBe("circular_wait");
  });

  it("enforces cooldown backoff, deduplication, and owner_attention escalation after maxStallNudges", () => {
    const room = makeRoom(); // stallThresholdMs = 60_000, maxStallNudges = 3
    const posts = [
      makePost({
        seq: 1,
        authorId: coord.memberId,
        authorHandle: coord.handle,
        mentions: ["alice"],
        content: "@alice status?",
      }),
    ];
    const members = [owner, coord, alice];
    let state = ZeroLlmStallWatchdog.createInitialState();

    // Nudge 1 at t = 100_000
    const n1 = ZeroLlmStallWatchdog.evaluate({ room, members, posts, nowMs: 100_000, state });
    expect(n1?.nudgeCount).toBe(1);
    expect(n1?.cause).toBe("unanswered_mention");
    expect(n1?.escalatedToOwner).toBe(false);
    state = n1!.state;

    // Immediate retry within 60s cooldown -> suppressed (null)
    expect(
      ZeroLlmStallWatchdog.evaluate({ room, members, posts, nowMs: 159_999, state }),
    ).toBeNull();

    // Nudge 2 at t = 160_000 (60s later -> next cooldown becomes 120s)
    const n2 = ZeroLlmStallWatchdog.evaluate({ room, members, posts, nowMs: 160_000, state });
    expect(n2?.nudgeCount).toBe(2);
    expect(n2?.escalatedToOwner).toBe(false);
    state = n2!.state;

    // Within 120s doubled backoff -> suppressed
    expect(
      ZeroLlmStallWatchdog.evaluate({ room, members, posts, nowMs: 250_000, state }),
    ).toBeNull();

    // Nudge 3 at t = 280_000 (120s later -> next cooldown becomes 240s)
    const n3 = ZeroLlmStallWatchdog.evaluate({ room, members, posts, nowMs: 280_000, state });
    expect(n3?.nudgeCount).toBe(3);
    expect(n3?.escalatedToOwner).toBe(false);
    state = n3!.state;

    // Escalation at t = 520_000 (240s later, after maxStallNudges=3)
    const esc = ZeroLlmStallWatchdog.evaluate({ room, members, posts, nowMs: 520_000, state });
    expect(esc?.cause).toBe("owner_attention");
    expect(esc?.targetHandle).toBe("owner");
    expect(esc?.escalatedToOwner).toBe(true);
    expect(esc?.nudgeCount).toBe(4);
    state = esc!.state;

    // Identical stall already escalated -> suppressed forever until state resets
    expect(
      ZeroLlmStallWatchdog.evaluate({ room, members, posts, nowMs: 9_999_999, state }),
    ).toBeNull();
  });
});
