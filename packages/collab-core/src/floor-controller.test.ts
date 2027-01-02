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
  checkRoomCircuitBreakers,
  computeNormalizedLcsRatio,
  computeSpokenYieldDelayMs,
  evaluateDirectedFloor,
  evaluateOpenCommitGate,
  evaluateOpenFloor,
  markCouncilDecided,
  revealBlindRound,
  startBlindRound,
  startSynthesis,
  submitBlindPost,
} from "./floor-controller.js";

function makeRoom(overrides: Partial<CollabRoomRecord> = {}): CollabRoomRecord {
  return CollabRoomRecordSchema.parse({
    id: "room_1",
    kind: "swarm",
    title: "Floor Test",
    floorPolicy: "directed",
    goal: { revision: 0 },
    config: {},
    createdAt: 1000,
    updatedAt: 1000,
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
    lastActivityAt: 1000,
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
    createdAt: 1000 + overrides.seq * 100,
    ...overrides,
  });
}

describe("floor-controller", () => {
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
  });
  const alice = makeMember({ memberId: "m_alice", handle: "alice" });
  const bob = makeMember({ memberId: "m_bob", handle: "bob" });
  const members = [owner, coord, alice, bob];

  describe("directed policy", () => {
    it("wakes coordinator on unmentioned owner message, or configured default when no coordinator", () => {
      const room = makeRoom({ floorPolicy: "directed" });
      const ownerPost = makePost({
        seq: 1,
        authorId: owner.memberId,
        authorHandle: owner.handle,
        content: "Let's refactor the parser.",
      });

      const res = evaluateDirectedFloor({ room, members, post: ownerPost });
      expect(res.wakeTargetHandles).toEqual(["coord"]);
      expect(res.reason).toBe("owner_default_coordinator");

      // Without coordinator, wakes defaultWakeHandle
      const noCoordMembers = [owner, alice, bob];
      const resDefault = evaluateDirectedFloor({
        room,
        members: noCoordMembers,
        post: ownerPost,
        defaultWakeHandle: "bob",
      });
      expect(resDefault.wakeTargetHandles).toEqual(["bob"]);
    });

    it("wakes nobody on unmentioned non-owner chat, but wakes/flags coordinator on finding/task_report", () => {
      const room = makeRoom({ floorPolicy: "directed" });

      const chatPost = makePost({
        seq: 2,
        authorId: alice.memberId,
        authorHandle: alice.handle,
        kind: "chat",
        content: "Just thinking out loud.",
      });
      const chatRes = evaluateDirectedFloor({ room, members, post: chatPost });
      expect(chatRes.wakeTargets).toEqual([]);
      expect(chatRes.coordinatorVisibilityFlagged).toBe(false);

      const findingPost = makePost({
        seq: 3,
        authorId: alice.memberId,
        authorHandle: alice.handle,
        kind: "finding",
        content: "Found root cause in line 42.",
      });
      const findingWake = evaluateDirectedFloor({
        room,
        members,
        post: findingPost,
      });
      expect(findingWake.wakeTargetHandles).toEqual(["coord"]);
      expect(findingWake.coordinatorVisibilityFlagged).toBe(true);
      expect(findingWake.reason).toBe("report_coordinator_wake");

      const findingFlagOnly = evaluateDirectedFloor({
        room,
        members,
        post: findingPost,
        wakeCoordinatorOnReport: false,
      });
      expect(findingFlagOnly.wakeTargets).toEqual([]);
      expect(findingFlagOnly.coordinatorVisibilityFlagged).toBe(true);
      expect(findingFlagOnly.reason).toBe("report_flagged_for_coordinator");
    });

    it("fans out to explicitly mentioned agents", () => {
      const room = makeRoom({ floorPolicy: "directed" });
      const post = makePost({
        seq: 1,
        authorId: coord.memberId,
        authorHandle: coord.handle,
        mentions: ["alice", "bob"],
        content: "@alice backend, @bob frontend",
      });
      const res = evaluateDirectedFloor({ room, members, post });
      expect(res.wakeTargetHandles).toEqual(["alice", "bob"]);
      expect(res.reason).toBe("explicit_mentions");
    });
  });

  describe("council policy", () => {
    it("executes blind -> submitBlindPost -> revealBlindRound -> startSynthesis -> decided", () => {
      const room = makeRoom({ kind: "council", floorPolicy: "council" });

      const started = startBlindRound(room, members, {
        roundId: "round_1",
        participantHandles: ["alice", "bob"],
        nowMs: 2000,
      });
      expect(started.room.councilStage).toBe("blind");
      expect(started.room.activeBlindRoundId).toBe("round_1");
      expect(started.participantHandles).toEqual(["alice", "bob"]);

      const subA = submitBlindPost({
        room: started.room,
        author: alice,
        channel: "main",
        content: "Proposal A: use B-tree index",
        nowMs: 2100,
      });
      expect(subA.post.revealed).toBe(false);
      expect(subA.post.blindRoundId).toBe("round_1");
      expect(subA.wakeTargets).toEqual([]);

      const subB = submitBlindPost({
        room: subA.room,
        author: bob,
        channel: "main",
        content: "Proposal B: use hash index",
        nowMs: 2200,
      });
      expect(subB.post.revealed).toBe(false);
      expect(subB.wakeTargets).toEqual([]);

      const revealed = revealBlindRound(
        subB.room,
        members,
        [subA.post, subB.post],
        { nowMs: 2300 },
      );
      expect(revealed.room.councilStage).toBe("critique");
      expect(revealed.revealedSeqs).toEqual([1, 2]);
      expect(revealed.posts.every((p) => p.revealed)).toBe(true);
      expect(revealed.wakeTargets.map((m) => m.handle)).toEqual([
        "alice",
        "bob",
      ]);
      expect(revealed.critiqueInstruction).toMatch(/without repeating/i);

      const synth = startSynthesis(revealed.room, members, {
        chairHandle: "coord",
        nowMs: 2400,
      });
      expect(synth.room.councilStage).toBe("synthesis");
      expect(synth.wakeTargets.map((m) => m.handle)).toEqual(["coord"]);

      const decided = markCouncilDecided(synth.room, 2500);
      expect(decided.councilStage).toBe("decided");
      expect(decided.activeBlindRoundId).toBeUndefined();
    });

    it("rejects blind post when council is not in blind stage and rejects killed participants", () => {
      const idleRoom = makeRoom({ kind: "council", floorPolicy: "council" });
      expect(() =>
        submitBlindPost({
          room: idleRoom,
          author: alice,
          channel: "main",
          content: "Too early",
          nowMs: 2000,
        }),
      ).toThrow(/blind/i);

      const killedBob = { ...bob, state: "killed" as const };
      expect(() =>
        startBlindRound(idleRoom, [owner, alice, killedBob], {
          roundId: "r1",
          participantHandles: ["alice", "bob"],
          nowMs: 2000,
        }),
      ).toThrow(/killed/i);
    });
  });

  describe("open policy: Commit Gate, Anti-Echo LCS, Spoken Yield & Circuit Breakers", () => {
    it("computes normalized LCS similarity accurately across both Latin and CJK", () => {
      const cjk = computeNormalizedLcsRatio(
        "同意！我们应该先补齐单元测试再合并。",
        "同意，我们应该先补齐单元测试再合并！",
      );
      expect(cjk.lcsLength).toBe(16);
      expect(cjk.ratio).toBe(1);

      const latin = computeNormalizedLcsRatio(
        "Agreed! Let's write unit tests first.",
        "agreed, lets write unit tests first!",
      );
      expect(latin.ratio).toBe(1);

      const distinct = computeNormalizedLcsRatio(
        "We should benchmark memory usage under 10k rooms.",
        "Agreed, let's write unit tests first.",
      );
      expect(distinct.ratio).toBeLessThan(0.4);
    });

    it("holds stale-seq drafts with missedPosts and bounds retries by maxHeldRetries", () => {
      const room = makeRoom({
        kind: "group",
        floorPolicy: "open",
        nextSeq: 3, // latest seq is 2
        config: {
          maxAutoHops: 5,
          maxBotTurnsSinceOwner: 12,
          stallThresholdMs: 180_000,
          maxStallNudges: 3,
          maxHeldRetries: 2,
          dedupLcsRatio: 0.6,
          dedupMinChars: 6,
          spokenYieldMinMs: 1000,
          spokenYieldMaxMs: 4000,
        },
      });
      const posts = [
        makePost({
          seq: 1,
          authorId: owner.memberId,
          authorHandle: owner.handle,
          content: "Discuss caching strategy",
        }),
        makePost({
          seq: 2,
          authorId: alice.memberId,
          authorHandle: alice.handle,
          content: "LRU cache with 512 entries works best.",
        }),
      ];

      // Bob only saw seq 1 while latest is seq 2
      const held = evaluateOpenCommitGate({
        room,
        members,
        posts,
        authorId: bob.memberId,
        channel: "main",
        content: "Let's add metrics too.",
        seenSeq: 1,
        heldRetryCount: 0,
      });
      expect(held.outcome).toBe("held");
      if (held.outcome === "held") {
        expect(held.reason).toBe("stale_seq");
        expect(held.missedPosts.map((p) => p.seq)).toEqual([2]);
        expect(held.retryCount).toBe(1);
      }

      // Exceeding maxHeldRetries (2) suppresses fail-closed
      const capped = evaluateOpenCommitGate({
        room,
        members,
        posts,
        authorId: bob.memberId,
        channel: "main",
        content: "Still stale.",
        seenSeq: 1,
        heldRetryCount: 2,
      });
      expect(capped.outcome).toBe("suppressed");
      if (capped.outcome === "suppressed") {
        expect(capped.reason).toBe("max_held_retries_exceeded");
      }
    });

    it("suppresses (or holds) CJK and Latin anti-echo duplicates while allowing short/unique replies", () => {
      const room = makeRoom({
        kind: "group",
        floorPolicy: "open",
        nextSeq: 3,
      });
      const posts = [
        makePost({
          seq: 1,
          authorId: alice.memberId,
          authorHandle: alice.handle,
          content: "我觉得应该先做协议层，再做核心状态机。",
        }),
        makePost({
          seq: 2,
          authorId: coord.memberId,
          authorHandle: coord.handle,
          content: "We should finalize the schema before building the engine.",
        }),
      ];

      // Near-duplicate CJK echo -> suppressed
      const cjkDup = evaluateOpenCommitGate({
        room,
        members,
        posts,
        authorId: bob.memberId,
        channel: "main",
        content: "我觉得应该先做协议层再做核心状态机！",
        seenSeq: 2,
      });
      expect(cjkDup.outcome).toBe("suppressed");
      if (cjkDup.outcome === "suppressed") {
        expect(cjkDup.reason).toBe("anti_echo_duplicate");
        expect(cjkDup.duplicateOfSeq).toBe(1);
      }

      // Near-duplicate Latin echo with duplicateOutcome: "held"
      const latinHeld = evaluateOpenCommitGate({
        room,
        members,
        posts,
        authorId: bob.memberId,
        channel: "main",
        content: "We should finalize the schema before building the engine!",
        seenSeq: 2,
        duplicateOutcome: "held",
      });
      expect(latinHeld.outcome).toBe("held");
      if (latinHeld.outcome === "held") {
        expect(latinHeld.reason).toBe("anti_echo_duplicate");
        expect(latinHeld.duplicateOfSeq).toBe(2);
      }

      // Short acknowledgement (< dedupMinChars=6) is NOT falsely suppressed
      const shortAck = evaluateOpenCommitGate({
        room,
        members,
        posts,
        authorId: bob.memberId,
        channel: "main",
        content: "同意",
        seenSeq: 2,
      });
      expect(shortAck.outcome).toBe("admitted");

      // Genuinely novel contribution -> admitted
      const novel = evaluateOpenCommitGate({
        room,
        members,
        posts,
        authorId: bob.memberId,
        channel: "main",
        content: "I will add cycle detection benchmarks and Windows path tests.",
        seenSeq: 2,
      });
      expect(novel.outcome).toBe("admitted");
    });

    it("computes deterministic Spoken Yield delays for recently-spoken members", () => {
      const room = makeRoom({ kind: "group", floorPolicy: "open", nextSeq: 5 });
      const recentSpeaker = { ...alice, lastPostSeq: 4 };
      const earlierSpeaker = { ...bob, lastPostSeq: 2 };
      const neverSpoke = { ...coord, lastPostSeq: 0 };

      expect(computeSpokenYieldDelayMs(recentSpeaker, room, 0)).toBe(1000);
      expect(computeSpokenYieldDelayMs(recentSpeaker, room, 0.5)).toBe(2500);
      expect(computeSpokenYieldDelayMs(recentSpeaker, room, 1)).toBe(4000);
      expect(computeSpokenYieldDelayMs(earlierSpeaker, room, 0.5)).toBe(0);
      expect(computeSpokenYieldDelayMs(neverSpoke, room, 0.5)).toBe(0);

      const openWake = evaluateOpenFloor({
        room,
        members: [owner, recentSpeaker, earlierSpeaker, neverSpoke],
        post: makePost({
          seq: 5,
          authorId: earlierSpeaker.memberId,
          authorHandle: earlierSpeaker.handle,
          content: "New angle on testing",
        }),
        jitter01: 0.5,
      });
      expect(openWake.spokenYieldByHandle["alice"]).toBe(2500);
      expect(openWake.spokenYieldByHandle["coord"]).toBe(0);
    });

    it("enforces maxBotTurnsSinceOwner, tokenBudget, and costBudgetUsd circuit breakers fail-closed", () => {
      // 1. maxBotTurnsSinceOwner
      const turnCappedRoom = makeRoom({
        kind: "group",
        floorPolicy: "open",
        botTurnsSinceOwner: 12,
      });
      expect(checkRoomCircuitBreakers(turnCappedRoom, members, alice)).toMatchObject({
        allowed: false,
        breaker: "max_bot_turns_since_owner",
      });
      // Owner always bypasses
      expect(checkRoomCircuitBreakers(turnCappedRoom, members, owner).allowed).toBe(
        true,
      );

      // 2. tokenBudget
      const tokenRoom = makeRoom({
        kind: "group",
        floorPolicy: "open",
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
          tokenBudget: 5000,
        },
      });
      const heavyMembers = [
        owner,
        {
          ...alice,
          usage: {
            inputTokens: 3500,
            cachedTokens: 0,
            outputTokens: 1600,
            costUsd: 0.1,
          },
        },
        bob,
      ];
      const gateToken = evaluateOpenCommitGate({
        room: tokenRoom,
        members: heavyMembers,
        posts: [],
        authorId: bob.memberId,
        channel: "main",
        content: "Next message",
      });
      expect(gateToken).toMatchObject({
        outcome: "blocked",
        breaker: "token_budget_exceeded",
      });

      // 3. costBudgetUsd
      const costRoom = makeRoom({
        kind: "group",
        floorPolicy: "open",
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
          costBudgetUsd: 1.5,
        },
      });
      const priceyMembers = [
        owner,
        {
          ...alice,
          usage: {
            inputTokens: 1000,
            cachedTokens: 0,
            outputTokens: 500,
            costUsd: 0.8,
          },
        },
        {
          ...bob,
          usage: {
            inputTokens: 1000,
            cachedTokens: 0,
            outputTokens: 500,
            costUsd: 0.75,
          },
        },
      ];
      const gateCost = evaluateOpenCommitGate({
        room: costRoom,
        members: priceyMembers,
        posts: [],
        authorId: bob.memberId,
        channel: "main",
        content: "Expensive message",
      });
      expect(gateCost).toMatchObject({
        outcome: "blocked",
        breaker: "cost_budget_exceeded",
      });
    });
  });
});
