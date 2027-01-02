import { describe, expect, it } from "vitest";
import {
  CollabRoomEngine,
  addMember,
  advanceCouncilStage,
  buildMemberContextDelta,
  createCollabRoomState,
  evaluateStall,
  submitBoardPost,
  updateGoal,
  updateMemberState,
  upsertTask,
} from "./room-engine.js";

describe("CollabRoomEngine", () => {
  it("orchestrates directed swarm workflow with incremental context deltas and auto-review", () => {
    let { state } = createCollabRoomState(
      { id: "room_swarm", kind: "swarm", title: "Build Collab Core" },
      { nowMs: 1000 },
    );
    expect(state.room.floorPolicy).toBe("directed");

    state = addMember(
      state,
      {
        memberId: "m_owner",
        handle: "owner",
        displayName: "Owner",
        role: "owner",
        runtimeKind: "owner",
      },
      { nowMs: 1001 },
    ).state;
    state = addMember(
      state,
      {
        memberId: "m_coord",
        handle: "coord",
        displayName: "Coordinator",
        role: "coordinator",
        runtimeKind: "pi_inproc",
      },
      { nowMs: 1002 },
    ).state;
    state = addMember(
      state,
      {
        memberId: "m_coder",
        handle: "coder",
        displayName: "Coder",
        role: "coder",
        runtimeKind: "pi_inproc",
        channels: ["main", "impl"],
      },
      { nowMs: 1003 },
    ).state;
    state = addMember(
      state,
      {
        memberId: "m_reviewer",
        handle: "reviewer",
        displayName: "Reviewer",
        role: "reviewer",
        runtimeKind: "pi_inproc",
        channels: ["main", "qa"],
      },
      { nowMs: 1004 },
    ).state;

    // Owner kicks off without @mention -> wakes coordinator
    const post1 = submitBoardPost(
      state,
      { authorId: "m_owner", content: "Ship Wave 0 protocol and kernel." },
      { nowMs: 2000 },
    );
    expect(post1.accepted).toBe(true);
    expect(post1.wakeTargetHandles).toEqual(["coord"]);
    state = post1.state;

    // Coordinator updates goal & adds 2-task DAG
    state = updateGoal(
      state,
      {
        title: "Wave 0",
        objective: "Land protocol + collab-core",
        acceptanceCriteria: ["Pure TS", "Unit tests pass"],
      },
      { nowMs: 2100 },
    ).state;

    let taskRes = upsertTask(
      state,
      { taskId: "t1", title: "Protocol", assigneeHandle: "coder", status: "todo" },
      { nowMs: 2200 },
    );
    state = taskRes.state;
    taskRes = upsertTask(
      state,
      {
        taskId: "t2",
        title: "Review",
        assigneeHandle: "reviewer",
        dependsOn: ["t1"],
        status: "todo",
      },
      { nowMs: 2201 },
    );
    expect(taskRes.readyTasks.map((t) => t.taskId)).toEqual(["t1"]);
    state = taskRes.state;

    // Coder reads delta #1: gets seq 1 + goal snapshot (revision changed)
    const d1 = buildMemberContextDelta(state, "m_coder", { markRead: true });
    expect(d1.posts.map((p) => p.seq)).toEqual([1]);
    expect(d1.goalChanged).toBe(true);
    expect(d1.goalDelta?.tasks).toHaveLength(2);
    state = d1.state;

    // Reading again immediately without new posts or goal edits -> empty slice & goalChanged=false
    const d2 = buildMemberContextDelta(state, "m_coder", { markRead: true });
    expect(d2.posts).toEqual([]);
    expect(d2.goalChanged).toBe(false);
    expect(d2.goalDelta).toBeNull();
    state = d2.state;

    // Private #impl post without mentioning reviewer is hidden from reviewer,
    // but direct @reviewer ping in #impl IS visible to reviewer!
    const implNote = submitBoardPost(
      state,
      {
        authorId: "m_coder",
        channel: "impl",
        kind: "chat",
        content: "Internal implementation scratch note.",
      },
      { nowMs: 2300 },
    );
    state = implNote.state;

    const revBeforePing = buildMemberContextDelta(state, "m_reviewer", { markRead: true });
    expect(revBeforePing.posts.map((p) => p.seq)).toEqual([1]); // seq 2 (#impl) filtered out
    state = revBeforePing.state;

    const implPing = submitBoardPost(
      state,
      {
        authorId: "m_coder",
        channel: "impl",
        kind: "handoff",
        content: "@reviewer ready for check",
      },
      { nowMs: 2400 },
    );
    expect(implPing.wakeTargetHandles).toEqual(["reviewer"]);
    state = implPing.state;

    const revAfterPing = buildMemberContextDelta(state, "m_reviewer", { markRead: true });
    expect(revAfterPing.posts.map((p) => p.seq)).toEqual([3]); // direct @ping visible!
    state = revAfterPing.state;

    // Finish t1 and t2 -> room auto-transitions to "review"
    state = upsertTask(
      state,
      { taskId: "t1", title: "Protocol", assigneeHandle: "coder", status: "done" },
      { nowMs: 2500 },
    ).state;
    const finalTask = upsertTask(
      state,
      {
        taskId: "t2",
        title: "Review",
        assigneeHandle: "reviewer",
        dependsOn: ["t1"],
        status: "done",
      },
      { nowMs: 2600 },
    );
    expect(finalTask.transitionedToReview).toBe(true);
    expect(finalTask.state.room.status).toBe("review");
  });

  it("isolates blind council submissions in buildMemberContextDelta and delivers all peer posts upon reveal", () => {
    let { state } = CollabRoomEngine.createCollabRoomState(
      { id: "room_council", kind: "council", title: "Storage Engine Council" },
      { nowMs: 1000 },
    );

    state = addMember(
      state,
      { memberId: "m_owner", handle: "owner", displayName: "Owner", role: "owner", runtimeKind: "owner" },
      { nowMs: 1001 },
    ).state;
    state = addMember(
      state,
      { memberId: "m_alice", handle: "alice", displayName: "Alice", role: "specialist", runtimeKind: "nous_bot" },
      { nowMs: 1002 },
    ).state;
    state = addMember(
      state,
      { memberId: "m_bob", handle: "bob", displayName: "Bob", role: "specialist", runtimeKind: "nous_bot" },
      { nowMs: 1003 },
    ).state;
    state = addMember(
      state,
      { memberId: "m_chair", handle: "chair", displayName: "Chair", role: "coordinator", runtimeKind: "nous_bot" },
      { nowMs: 1004 },
    ).state;

    // Seq 1: Owner prompt
    state = submitBoardPost(
      state,
      { authorId: "m_owner", content: "Compare SQLite WAL vs DuckDB for telemetry." },
      { nowMs: 2000 },
    ).state;

    // Both Alice & Bob read seq 1
    state = buildMemberContextDelta(state, "m_alice", { markRead: true }).state;
    state = buildMemberContextDelta(state, "m_bob", { markRead: true }).state;

    // Start blind round
    const startRes = advanceCouncilStage(
      state,
      { action: "start_blind", roundId: "r1", participantHandles: ["alice", "bob"] },
      { nowMs: 2100 },
    );
    expect(startRes.wakeTargetHandles).toEqual(["alice", "bob"]);
    state = startRes.state;

    // Seq 2: Alice submits blind
    const postA = submitBoardPost(
      state,
      { authorId: "m_alice", kind: "finding", content: "SQLite WAL gives low-latency point reads." },
      { nowMs: 2200 },
    );
    expect(postA.post?.revealed).toBe(false);
    expect(postA.wakeTargets).toEqual([]);
    state = postA.state;

    // Before Bob submits, Bob MUST NOT see Alice's unrevealed blind post
    const bobPreSubmit = buildMemberContextDelta(state, "m_bob", { markRead: true });
    expect(bobPreSubmit.posts).toEqual([]);
    expect(bobPreSubmit.hasUnrevealedBlindPosts).toBe(true);
    state = bobPreSubmit.state;

    // Seq 3: Bob submits blind
    const postB = submitBoardPost(
      state,
      { authorId: "m_bob", kind: "finding", content: "DuckDB excels at columnar rollups." },
      { nowMs: 2300 },
    );
    expect(postB.post?.revealed).toBe(false);
    state = postB.state;

    // Before reveal: neither Alice nor Bob sees the other's blind draft
    expect(buildMemberContextDelta(state, "m_alice").posts).toEqual([]);
    expect(buildMemberContextDelta(state, "m_bob").posts).toEqual([]);

    // Reveal blind round -> transitions to critique and wakes both peers
    const revealRes = advanceCouncilStage(state, { action: "reveal" }, { nowMs: 2400 });
    expect(revealRes.revealedSeqs).toEqual([2, 3]);
    expect(revealRes.wakeTargetHandles).toEqual(["alice", "bob"]);
    expect(revealRes.events[0]?.type).toBe("council_revealed");
    state = revealRes.state;

    // After reveal: Alice sees Bob's seq 3, AND Bob sees Alice's seq 2 (neither missed!)
    const aliceAfter = buildMemberContextDelta(state, "m_alice", { markRead: true });
    expect(aliceAfter.posts.map((p) => p.seq)).toEqual([3]);
    expect(aliceAfter.nextReadSeq).toBe(3);
    state = aliceAfter.state;

    const bobAfter = buildMemberContextDelta(state, "m_bob", { markRead: true });
    expect(bobAfter.posts.map((p) => p.seq)).toEqual([2]);
    expect(bobAfter.nextReadSeq).toBe(3);
    state = bobAfter.state;

    // Subsequent reads are empty (strictly append-only, zero duplicates)
    expect(buildMemberContextDelta(state, "m_alice").posts).toEqual([]);
    expect(buildMemberContextDelta(state, "m_bob").posts).toEqual([]);

    // Synthesis -> Decide
    const synthRes = advanceCouncilStage(
      state,
      { action: "start_synthesis", chairHandle: "chair" },
      { nowMs: 2500 },
    );
    expect(synthRes.wakeTargetHandles).toEqual(["chair"]);
    state = synthRes.state;

    const decideRes = advanceCouncilStage(
      state,
      { action: "decide", summary: "Use SQLite WAL for OLTP + async rollups." },
      { nowMs: 2600 },
    );
    expect(decideRes.state.room.councilStage).toBe("decided");
    expect(decideRes.state.room.goal.decisions).toHaveLength(1);
  });

  it("enforces open mode commit gate, budget breakers, owner counter reset, and stall evaluation", () => {
    let { state } = createCollabRoomState(
      {
        id: "room_open",
        kind: "group",
        title: "Open Group",
        config: {
          maxBotTurnsSinceOwner: 2,
          stallThresholdMs: 10_000,
          tokenBudget: 10_000,
        },
      },
      { nowMs: 1000 },
    );
    expect(state.room.floorPolicy).toBe("open");

    state = addMember(
      state,
      { memberId: "m_owner", handle: "owner", displayName: "Owner", role: "owner", runtimeKind: "owner" },
      { nowMs: 1001 },
    ).state;
    state = addMember(
      state,
      { memberId: "m_a", handle: "alpha", displayName: "Alpha", role: "bot", runtimeKind: "nous_bot" },
      { nowMs: 1002 },
    ).state;
    state = addMember(
      state,
      { memberId: "m_b", handle: "beta", displayName: "Beta", role: "bot", runtimeKind: "nous_bot" },
      { nowMs: 1003 },
    ).state;

    // Seq 1: Alpha posts
    const p1 = submitBoardPost(
      state,
      { authorId: "m_a", content: "We should optimize index scans first." },
      { nowMs: 2000 },
    );
    expect(p1.accepted).toBe(true);
    state = p1.state;

    // Beta tries posting with stale seenSeq=0 -> held!
    const stale = submitBoardPost(
      state,
      { authorId: "m_b", content: "Also check memory limits.", seenSeq: 0 },
      { nowMs: 2100 },
    );
    expect(stale.accepted).toBe(false);
    expect(stale.commitGate?.outcome).toBe("held");

    // Beta retries with fresh seenSeq=1 and novel content -> admitted!
    const p2 = submitBoardPost(
      state,
      { authorId: "m_b", content: "Also check memory limits across workers.", seenSeq: 1 },
      { nowMs: 2200 },
    );
    expect(p2.accepted).toBe(true);
    state = p2.state;
    expect(state.room.botTurnsSinceOwner).toBe(2);

    // 3rd bot turn hits maxBotTurnsSinceOwner=2 -> blocked!
    const blocked = submitBoardPost(
      state,
      { authorId: "m_a", content: "Third consecutive bot message", seenSeq: 2 },
      { nowMs: 2300 },
    );
    expect(blocked.accepted).toBe(false);
    expect(blocked.blockedByCircuitBreaker).toBe("max_bot_turns_since_owner");

    // Owner speaks -> resets botTurnsSinceOwner & autoHopsSinceOwner to 0
    const ownerMsg = submitBoardPost(
      state,
      { authorId: "m_owner", content: "@beta please proceed" },
      { nowMs: 2400 },
    );
    expect(ownerMsg.accepted).toBe(true);
    state = ownerMsg.state;
    expect(state.room.botTurnsSinceOwner).toBe(0);
    expect(state.room.autoHopsSinceOwner).toBe(0);

    // Stall watchdog stays dormant within stallThresholdMs (10s), then catches unanswered @beta mention
    state = updateMemberState(state, "m_b", { state: "waiting" }, { nowMs: 2500 }).state;
    expect(evaluateStall(state, 2550).nudge).toBeNull();
    const stallRes = evaluateStall(state, 20_000);
    expect(stallRes.nudge?.cause).toBe("unanswered_mention");
    expect(stallRes.nudge?.targetHandle).toBe("beta");
    expect(stallRes.events[0]?.type).toBe("stall_nudge");

    // Accumulate usage beyond tokenBudget=10_000 -> blocks non-owner post
    state = updateMemberState(
      stallRes.state,
      "m_a",
      { usageDelta: { inputTokens: 8000, outputTokens: 2500, costUsd: 0.5 } },
      { nowMs: 21_000 },
    ).state;
    const budgetBlocked = submitBoardPost(
      state,
      { authorId: "m_b", content: "Should fail token budget", seenSeq: 3 },
      { nowMs: 22_000 },
    );
    expect(budgetBlocked.accepted).toBe(false);
    expect(budgetBlocked.blockedByCircuitBreaker).toBe("token_budget_exceeded");
  });
});
