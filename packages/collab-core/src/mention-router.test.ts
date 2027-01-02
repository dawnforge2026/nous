import { describe, expect, it } from "vitest";
import {
  CollabMemberRecordSchema,
  CollabRoomRecordSchema,
  type CollabMemberRecord,
  type CollabRoomRecord,
} from "@nous/protocol";
import {
  canMemberSeeChannel,
  extractMentions,
  routePostTargets,
} from "./mention-router.js";

function makeRoom(overrides: Partial<CollabRoomRecord> = {}): CollabRoomRecord {
  return CollabRoomRecordSchema.parse({
    id: "room_1",
    kind: "swarm",
    title: "Test Room",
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

describe("mention-router", () => {
  describe("extractMentions", () => {
    it("extracts lowercased deduplicated @handles outside code", () => {
      const content = "Hey @Alice and @BOB_1, please sync with @alice and @dev-2!";
      expect(extractMentions(content)).toEqual(["alice", "bob_1", "dev-2"]);
    });

    it("ignores @handles inside fenced backtick and tilde code blocks", () => {
      const content = [
        "Real ping: @alice",
        "```ts",
        "const decorator = '@bob';",
        "// @charlie should be ignored",
        "```",
        "~~~bash",
        "echo @dave",
        "~~~",
        "After fence: @eve",
      ].join("\n");
      expect(extractMentions(content)).toEqual(["alice", "eve"]);
    });

    it("ignores @handles inside unclosed fenced code blocks", () => {
      const content = "Ping @alice\n```js\n@ghost\n@phantom";
      expect(extractMentions(content)).toEqual(["alice"]);
    });

    it("ignores @handles inside single and multi-backtick inline code spans", () => {
      const content =
        "Use `@ignored` and ``also `@ignored2` here`` then ask @real_user and ```@still_ignored``` ok";
      expect(extractMentions(content)).toEqual(["real_user"]);
    });

    it("treats unclosed single backtick as literal text per CommonMark", () => {
      const content = "Here is a stray ` backtick before @alice";
      expect(extractMentions(content)).toEqual(["alice"]);
    });

    it("ignores email addresses while allowing CJK adjacent mentions", () => {
      const content =
        "Contact admin@example.com or first.last+tag@corp.org; 请@alice和@bob查看（@charlie）";
      expect(extractMentions(content)).toEqual(["alice", "bob", "charlie"]);
    });

    it("ignores invalid handles exceeding 32 chars or starting with underscore/dash", () => {
      const tooLong = "@" + "a".repeat(33);
      const content = `${tooLong} @_bad @-bad @good_1`;
      expect(extractMentions(content)).toEqual(["good_1"]);
    });
  });

  describe("routePostTargets", () => {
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
    const alice = makeMember({
      memberId: "m_alice",
      handle: "alice",
      channels: ["main", "backend"],
    });
    const bob = makeMember({
      memberId: "m_bob",
      handle: "bob",
      channels: ["main", "frontend"],
    });
    const killed = makeMember({
      memberId: "m_killed",
      handle: "ghost",
      state: "killed",
    });
    const members = [owner, coord, alice, bob, killed];

    it("checks channel visibility (main + own channels)", () => {
      expect(canMemberSeeChannel(alice, "main")).toBe(true);
      expect(canMemberSeeChannel(alice, "backend")).toBe(true);
      expect(canMemberSeeChannel(alice, "frontend")).toBe(false);
    });

    it("routes explicit @handles, ignores author/killed/unknown, and overrides #channel filter", () => {
      const room = makeRoom({ floorPolicy: "directed" });
      // Posted in #backend, but explicitly mentions @bob (who is only in #main and #frontend)
      const res = routePostTargets({
        room,
        members,
        post: {
          channel: "backend",
          authorId: alice.memberId,
          authorHandle: alice.handle,
          mentions: [],
          content: "@bob @alice @ghost @unknown please check",
          kind: "chat",
          revealed: true,
        },
      });
      expect(res.targetHandles).toEqual(["bob"]);
      expect(res.ignoredHandles).toEqual(["alice", "ghost", "unknown"]);
      expect(res.reason).toBe("direct_mentions");
    });

    it("enforces policy-gated @all and channel filtering on broadcast", () => {
      // Directed: coordinator can @all, restricted to #backend visible members
      const directedRoom = makeRoom({ floorPolicy: "directed" });
      const coordBroadcast = routePostTargets({
        room: directedRoom,
        members,
        post: {
          channel: "backend",
          authorId: coord.memberId,
          authorHandle: coord.handle,
          mentions: ["all"],
          content: "@all sync backend",
          kind: "brief",
          revealed: true,
        },
      });
      expect(coordBroadcast.allMentionPermitted).toBe(true);
      expect(coordBroadcast.targetHandles).toEqual(["alice"]); // bob not in #backend, owner/killed/self excluded
      expect(coordBroadcast.reason).toBe("broadcast_all");

      // Directed: regular worker cannot @all
      const workerBroadcast = routePostTargets({
        room: directedRoom,
        members,
        post: {
          channel: "main",
          authorId: alice.memberId,
          authorHandle: alice.handle,
          mentions: ["all"],
          content: "@all ping",
          kind: "chat",
          revealed: true,
        },
      });
      expect(workerBroadcast.allMentionPermitted).toBe(false);
      expect(workerBroadcast.targetHandles).toEqual([]);
      expect(workerBroadcast.ignoredHandles).toContain("all");

      // Open: worker CAN @all across visible channel members
      const openRoom = makeRoom({ floorPolicy: "open" });
      const openBroadcast = routePostTargets({
        room: openRoom,
        members,
        post: {
          channel: "main",
          authorId: alice.memberId,
          authorHandle: alice.handle,
          mentions: ["all"],
          content: "@all thoughts?",
          kind: "chat",
          revealed: true,
        },
      });
      expect(openBroadcast.allMentionPermitted).toBe(true);
      expect(openBroadcast.targetHandles).toEqual(["coord", "bob"]);

      // Council: @all is denied by default
      const councilRoom = makeRoom({ floorPolicy: "council" });
      const councilBroadcast = routePostTargets({
        room: councilRoom,
        members,
        post: {
          channel: "main",
          authorId: coord.memberId,
          authorHandle: coord.handle,
          mentions: ["all"],
          content: "@all",
          kind: "chat",
          revealed: true,
        },
      });
      expect(councilBroadcast.allMentionPermitted).toBe(false);
      expect(councilBroadcast.targetHandles).toEqual([]);
    });

    it("enforces maxAutoHops fail-closed on non-owner chains while allowing owner", () => {
      const room = makeRoom({
        floorPolicy: "directed",
        autoHopsSinceOwner: 5,
      });

      const blocked = routePostTargets({
        room,
        members,
        post: {
          channel: "main",
          authorId: alice.memberId,
          authorHandle: alice.handle,
          mentions: ["bob"],
          content: "@bob continue",
          kind: "chat",
          revealed: true,
        },
      });
      expect(blocked.blockedByMaxAutoHops).toBe(true);
      expect(blocked.targets).toEqual([]);
      expect(blocked.reason).toBe("max_auto_hops_exceeded");

      // Owner bypasses auto-hop limit
      const ownerRes = routePostTargets({
        room,
        members,
        post: {
          channel: "main",
          authorId: owner.memberId,
          authorHandle: owner.handle,
          mentions: ["bob"],
          content: "@bob override",
          kind: "chat",
          revealed: true,
        },
      });
      expect(ownerRes.blockedByMaxAutoHops).toBe(false);
      expect(ownerRes.targetHandles).toEqual(["bob"]);
    });

    it("never routes unrevealed blind posts", () => {
      const room = makeRoom({ floorPolicy: "council", councilStage: "blind" });
      const res = routePostTargets({
        room,
        members,
        post: {
          channel: "main",
          authorId: alice.memberId,
          authorHandle: alice.handle,
          mentions: ["bob"],
          content: "@bob secret draft",
          kind: "finding",
          revealed: false,
        },
      });
      expect(res.targets).toEqual([]);
      expect(res.reason).toBe("unrevealed_blind_post");
    });
  });
});
