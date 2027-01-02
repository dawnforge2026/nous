import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HubServer } from "@nous/hub";
import type {
  CollabBoardPost,
  CollabMemberRecord,
  CollabRoomRecord,
  CollabTaskNode,
} from "@nous/protocol";
import { buildCli } from "./index.js";
import { deriveHandleFromBotId, parseRoomMemberSpec } from "./commands/rooms.js";
import { CLI_SKILLS_MANUAL } from "./skills-doc.js";

interface CapturedRequest {
  method: string;
  url: string;
  pathname: string;
  query: Record<string, string>;
  body: unknown;
  rawBody: string;
  authorization?: string;
}

const servers: Server[] = [];

function makeSampleRoom(overrides: Partial<CollabRoomRecord> = {}): CollabRoomRecord {
  const now = 1_700_000_000_000;
  return {
    id: "room_1",
    kind: "council",
    title: "Architecture Council",
    floorPolicy: "council",
    status: "active",
    councilStage: "idle",
    goal: {
      title: "Architecture Council",
      objective: "Decide transport architecture",
      acceptanceCriteria: ["Low latency"],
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
    nextSeq: 2,
    botTurnsSinceOwner: 0,
    autoHopsSinceOwner: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeSampleMember(overrides: Partial<CollabMemberRecord> = {}): CollabMemberRecord {
  return {
    memberId: "mem_alice",
    roomId: "room_1",
    handle: "alice",
    displayName: "Alice",
    role: "researcher",
    runtimeKind: "nous_bot",
    botId: "bot_alice",
    model: "gpt-5.4",
    workspaceMode: "inherit",
    channels: ["main"],
    state: "idle",
    lastReadSeq: 0,
    lastPostSeq: 0,
    lastActivityAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeSamplePost(overrides: Partial<CollabBoardPost> = {}): CollabBoardPost {
  return {
    seq: 1,
    roomId: "room_1",
    channel: "main",
    authorId: "mem_owner",
    authorHandle: "owner",
    authorDisplayName: "Owner",
    kind: "brief",
    mentions: ["alice"],
    revealed: true,
    content: "Please compare approaches @alice",
    createdAt: 1_700_000_000_100,
    ...overrides,
  };
}

function makeSampleTask(overrides: Partial<CollabTaskNode> = {}): CollabTaskNode {
  return {
    taskId: "t1",
    title: "Implement REST layer",
    assigneeHandle: "coder",
    dependsOn: ["t0"],
    status: "todo",
    verifyCommand: "pnpm test",
    verifyPassed: true,
    summary: "All tests pass",
    ...overrides,
  };
}

async function startStubHub(): Promise<{
  hubUrl: string;
  requests: CapturedRequest[];
}> {
  const requests: CapturedRequest[] = [];
  const sampleRoom = makeSampleRoom();
  const sampleMember = makeSampleMember();
  const samplePost = makeSamplePost();
  const sampleTask = makeSampleTask();

  const server = createServer((req, res) => {
    let rawBody = "";
    req.on("data", (chunk) => {
      rawBody += chunk.toString("utf-8");
    });
    req.on("end", () => {
      const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const query: Record<string, string> = {};
      parsedUrl.searchParams.forEach((value, key) => {
        query[key] = value;
      });
      let body: unknown = undefined;
      if (rawBody.trim()) {
        try {
          body = JSON.parse(rawBody);
        } catch {
          body = rawBody;
        }
      }
      requests.push({
        method: req.method ?? "GET",
        url: req.url ?? "",
        pathname: parsedUrl.pathname,
        query,
        body,
        rawBody,
        authorization: req.headers.authorization,
      });

      res.setHeader("content-type", "application/json");
      const m = req.method ?? "GET";
      const p = parsedUrl.pathname;

      if (m === "GET" && p === "/api/v1/rooms") {
        res.end(JSON.stringify({ rooms: [sampleRoom] }));
        return;
      }
      if (m === "POST" && p === "/api/v1/rooms") {
        const b = (body ?? {}) as { title?: string; kind?: CollabRoomRecord["kind"]; floorPolicy?: CollabRoomRecord["floorPolicy"] };
        res.statusCode = 201;
        res.end(
          JSON.stringify({
            room: makeSampleRoom({
              title: b.title ?? sampleRoom.title,
              kind: b.kind ?? sampleRoom.kind,
              floorPolicy: b.floorPolicy ?? sampleRoom.floorPolicy,
            }),
            members: [sampleMember],
          }),
        );
        return;
      }
      if (m === "GET" && p === "/api/v1/rooms/room_1") {
        res.end(
          JSON.stringify({
            room: sampleRoom,
            members: [sampleMember],
            posts: [samplePost],
            tasks: [sampleTask],
            usageTotals: { inputTokens: 1200, cachedTokens: 300, outputTokens: 450, costUsd: 0.0125 },
          }),
        );
        return;
      }
      if (m === "PATCH" && p === "/api/v1/rooms/room_1") {
        const b = (body ?? {}) as Partial<CollabRoomRecord>;
        res.end(JSON.stringify({ room: makeSampleRoom(b) }));
        return;
      }
      if (m === "POST" && p === "/api/v1/rooms/room_1/members") {
        const b = (body ?? {}) as Partial<CollabMemberRecord>;
        res.statusCode = 201;
        res.end(
          JSON.stringify({
            member: makeSampleMember({
              memberId: "mem_new",
              handle: b.handle ?? "reviewer",
              displayName: b.displayName ?? "Reviewer",
              role: b.role ?? "reviewer",
              runtimeKind: b.runtimeKind ?? "nous_bot",
              botId: b.botId,
              nodeId: b.nodeId,
              peerId: b.peerId,
              model: b.model,
              workspaceMode: b.workspaceMode ?? "inherit",
            }),
          }),
        );
        return;
      }
      if (m === "DELETE" && p === "/api/v1/rooms/room_1/members/mem_alice") {
        res.end(JSON.stringify({ ok: true, removed: sampleMember }));
        return;
      }
      if (m === "GET" && p === "/api/v1/rooms/room_1/posts") {
        res.end(JSON.stringify({ posts: [samplePost] }));
        return;
      }
      if (m === "POST" && p === "/api/v1/rooms/room_1/posts") {
        const b = (body ?? {}) as { content?: string; channel?: string; kind?: CollabBoardPost["kind"] };
        res.end(
          JSON.stringify({
            accepted: true,
            post: makeSamplePost({
              seq: 2,
              channel: b.channel ?? "main",
              kind: b.kind ?? "chat",
              content: b.content ?? "",
            }),
            wakeTargetHandles: ["alice"],
            room: sampleRoom,
          }),
        );
        return;
      }
      if (m === "POST" && p === "/api/v1/rooms/room_1/council/advance") {
        const b = (body ?? {}) as { action?: string };
        const stageMap: Record<string, CollabRoomRecord["councilStage"]> = {
          start_blind: "blind",
          reveal: "critique",
          start_synthesis: "synthesis",
          decide: "decided",
          reset: "idle",
        };
        const councilStage = stageMap[b.action ?? "reset"] ?? "idle";
        res.end(
          JSON.stringify({
            room: makeSampleRoom({ councilStage }),
            councilStage,
            wakeTargetHandles: ["alice", "bob"],
            ...(b.action === "reveal" ? { revealedSeqs: [2, 3] } : {}),
            instruction: `Advanced via ${b.action}`,
          }),
        );
        return;
      }
      if (m === "PATCH" && p === "/api/v1/rooms/room_1/goal") {
        const updatedGoal = {
          ...sampleRoom.goal,
          title: "Updated Goal",
          objective: "Ship v1 cleanly",
          revision: 2,
        };
        res.end(
          JSON.stringify({
            room: makeSampleRoom({ goal: updatedGoal }),
            goal: updatedGoal,
          }),
        );
        return;
      }
      if (m === "POST" && p === "/api/v1/rooms/room_1/tasks") {
        const b = (body ?? {}) as Partial<CollabTaskNode>;
        const task = makeSampleTask({
          taskId: b.taskId ?? "t1",
          title: b.title ?? "Task",
          assigneeHandle: b.assigneeHandle,
          dependsOn: b.dependsOn ?? [],
          status: b.status ?? "todo",
          verifyCommand: b.verifyCommand,
          verifyPassed: b.verifyPassed,
          summary: b.summary,
        });
        res.end(
          JSON.stringify({
            room: sampleRoom,
            task,
            readyTasks: [task],
            transitionedToReview: false,
          }),
        );
        return;
      }
      if (m === "POST" && p === "/api/v1/rooms/room_1/tasks/dispatch") {
        res.end(
          JSON.stringify({
            room: sampleRoom,
            dispatched: [{ taskId: "t1", assigneeHandle: "coder", sessionId: "sess_1" }],
            skipped: [],
          }),
        );
        return;
      }
      if (m === "POST" && p === "/api/v1/rooms/room_1/pause") {
        res.end(JSON.stringify({ room: makeSampleRoom({ status: "paused" }) }));
        return;
      }
      if (m === "POST" && p === "/api/v1/rooms/room_1/resume") {
        res.end(JSON.stringify({ room: makeSampleRoom({ status: "active" }) }));
        return;
      }
      if (m === "POST" && p === "/api/v1/rooms/room_1/archive") {
        res.end(JSON.stringify({ room: makeSampleRoom({ status: "archived" }) }));
        return;
      }
      if (m === "POST" && p === "/api/v1/sessions/sess_src_1/promote-to-room") {
        res.statusCode = 201;
        res.end(
          JSON.stringify({
            room: makeSampleRoom({ id: "room_promoted", kind: "group" }),
            members: [sampleMember],
            sourceSessionId: "sess_src_1",
            briefPost: samplePost,
          }),
        );
        return;
      }
      if (m === "POST" && p === "/api/v1/races/race_42/promote-to-council") {
        res.statusCode = 201;
        res.end(
          JSON.stringify({
            room: makeSampleRoom({ id: "room_council_42", kind: "council" }),
            members: [sampleMember],
            seededPosts: [samplePost],
            raceId: "race_42",
          }),
        );
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ error: "NOT_FOUND", path: p, method: m }));
    });
  });

  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { hubUrl: `http://127.0.0.1:${port}`, requests };
}

async function runCliJson(hubUrl: string, args: string[]): Promise<unknown> {
  const captured: string[] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
    captured.push(parts.map(String).join(" "));
  });
  try {
    const cli = buildCli();
    await cli.parseAsync(["--hub", hubUrl, "--token", "tok_rooms_test", "--json", ...args], {
      from: "user",
    });
  } finally {
    spy.mockRestore();
  }
  return JSON.parse(captured.join("\n"));
}

async function runCliHuman(hubUrl: string, args: string[]): Promise<string> {
  const captured: string[] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
    captured.push(parts.map(String).join(" "));
  });
  try {
    const cli = buildCli();
    await cli.parseAsync(["--hub", hubUrl, "--token", "tok_rooms_test", ...args], {
      from: "user",
    });
  } finally {
    spy.mockRestore();
  }
  return captured.join("\n");
}

afterEach(async () => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

describe("@nous/cli CollabRooms (`nous rooms`), promotion commands, schema & Rule 6 docs", () => {
  it("routes all rooms CRUD, posts, members, council, goal, task, dispatch, and lifecycle commands accurately", async () => {
    const { hubUrl, requests } = await startStubHub();

    // 1. rooms list (and alias `room`)
    const listOut = (await runCliJson(hubUrl, [
      "rooms",
      "list",
      "--status",
      "active",
      "--kind",
      "council",
      "--workstream",
      "ws_1",
      "--project",
      "proj_1",
      "--parent-session",
      "sess_p1",
      "--limit",
      "25",
    ])) as { rooms: CollabRoomRecord[] };
    expect(listOut.rooms).toHaveLength(1);
    expect(requests.at(-1)).toMatchObject({
      method: "GET",
      pathname: "/api/v1/rooms",
      query: {
        status: "active",
        kind: "council",
        workstreamId: "ws_1",
        projectId: "proj_1",
        parentSessionId: "sess_p1",
        limit: "25",
      },
      authorization: "Bearer tok_rooms_test",
    });

    const aliasHuman = await runCliHuman(hubUrl, ["room", "list"]);
    expect(aliasHuman).toContain("Room room_1: Architecture Council");

    // 2. rooms create (with --member including colon model ID and --bot shorthand)
    const created = (await runCliJson(hubUrl, [
      "rooms",
      "create",
      "--title",
      "Design Review",
      "--kind",
      "council",
      "--floor-policy",
      "council",
      "--workstream",
      "ws_1",
      "--project",
      "proj_1",
      "--parent-session",
      "sess_p1",
      "--objective",
      "Evaluate storage engines",
      "--member",
      "alice:bot_alice:researcher:ollama/qwen2.5:32b",
      "--bot",
      "bot_bob",
    ])) as { room: CollabRoomRecord; members: CollabMemberRecord[] };
    expect(created.room.title).toBe("Design Review");
    expect(requests.at(-1)).toMatchObject({
      method: "POST",
      pathname: "/api/v1/rooms",
      body: {
        kind: "council",
        title: "Design Review",
        floorPolicy: "council",
        workstreamId: "ws_1",
        projectId: "proj_1",
        parentSessionId: "sess_p1",
        goal: { objective: "Evaluate storage engines" },
        members: [
          {
            handle: "alice",
            botId: "bot_alice",
            runtimeKind: "nous_bot",
            role: "researcher",
            model: "ollama/qwen2.5:32b",
          },
          {
            handle: "bot_bob",
            botId: "bot_bob",
            runtimeKind: "nous_bot",
          },
        ],
      },
    });

    // 3. rooms get (with --include-unrevealed + human formatter check)
    const got = (await runCliJson(hubUrl, ["rooms", "get", "room_1", "--include-unrevealed"])) as {
      room: CollabRoomRecord;
      members: CollabMemberRecord[];
      posts: CollabBoardPost[];
      tasks: CollabTaskNode[];
      usageTotals: { costUsd: number };
    };
    expect(got.room.id).toBe("room_1");
    expect(got.usageTotals.costUsd).toBe(0.0125);
    expect(requests.at(-1)).toMatchObject({
      method: "GET",
      pathname: "/api/v1/rooms/room_1",
      query: { includeUnrevealed: "true" },
    });

    const gotHuman = await runCliHuman(hubUrl, ["rooms", "get", "room_1"]);
    expect(gotHuman).toContain("Members (1):");
    expect(gotHuman).toContain("Tasks (1):");
    expect(gotHuman).toContain("Usage:");

    // 4. rooms update
    const updated = (await runCliJson(hubUrl, [
      "rooms",
      "update",
      "room_1",
      "--title",
      "Renamed Council",
      "--floor-policy",
      "directed",
      "--status",
      "review",
    ])) as { room: CollabRoomRecord };
    expect(updated.room.title).toBe("Renamed Council");
    expect(requests.at(-1)).toMatchObject({
      method: "PATCH",
      pathname: "/api/v1/rooms/room_1",
      body: {
        title: "Renamed Council",
        floorPolicy: "directed",
        status: "review",
      },
    });

    // 5. rooms post (--content + --no-wake, and --message alias)
    const posted = (await runCliJson(hubUrl, [
      "rooms",
      "post",
      "room_1",
      "--content",
      "Initial brief @alice",
      "--channel",
      "design",
      "--kind",
      "brief",
      "--author",
      "mem_owner",
      "--no-wake",
    ])) as { accepted: boolean; post: CollabBoardPost; wakeTargetHandles: string[] };
    expect(posted.accepted).toBe(true);
    expect(requests.at(-1)).toMatchObject({
      method: "POST",
      pathname: "/api/v1/rooms/room_1/posts",
      body: {
        content: "Initial brief @alice",
        channel: "design",
        kind: "brief",
        authorId: "mem_owner",
        wake: false,
      },
    });

    await runCliJson(hubUrl, ["rooms", "post", "room_1", "--message", "Quick ping"]);
    expect(requests.at(-1)).toMatchObject({
      method: "POST",
      pathname: "/api/v1/rooms/room_1/posts",
      body: { content: "Quick ping" },
    });

    // 6. rooms posts
    const postsOut = (await runCliJson(hubUrl, [
      "rooms",
      "posts",
      "room_1",
      "--channel",
      "main",
      "--after-seq",
      "5",
      "--limit",
      "20",
      "--include-unrevealed",
    ])) as { posts: CollabBoardPost[] };
    expect(postsOut.posts).toHaveLength(1);
    expect(requests.at(-1)).toMatchObject({
      method: "GET",
      pathname: "/api/v1/rooms/room_1/posts",
      query: {
        channel: "main",
        afterSeq: "5",
        limit: "20",
        includeUnrevealed: "true",
      },
    });

    // 7. rooms members (list, shorthand, add, remove)
    const membersList = (await runCliJson(hubUrl, ["rooms", "members", "list", "room_1"])) as {
      roomId: string;
      members: CollabMemberRecord[];
    };
    expect(membersList.roomId).toBe("room_1");
    expect(membersList.members).toHaveLength(1);

    const membersShort = (await runCliJson(hubUrl, ["rooms", "members", "room_1"])) as {
      roomId: string;
      members: CollabMemberRecord[];
    };
    expect(membersShort.roomId).toBe("room_1");

    const addedMember = (await runCliJson(hubUrl, [
      "rooms",
      "members",
      "add",
      "room_1",
      "--handle",
      "reviewer",
      "--bot",
      "bot_rev",
      "--display-name",
      "Security Reviewer",
      "--role",
      "reviewer",
      "--runtime",
      "nous_bot",
      "--node",
      "node_1",
      "--peer",
      "peer_1",
      "--model",
      "claude-opus-4-6",
      "--workspace-mode",
      "worktree_cow",
    ])) as { member: CollabMemberRecord };
    expect(addedMember.member.handle).toBe("reviewer");
    expect(requests.at(-1)).toMatchObject({
      method: "POST",
      pathname: "/api/v1/rooms/room_1/members",
      body: {
        handle: "reviewer",
        displayName: "Security Reviewer",
        role: "reviewer",
        runtimeKind: "nous_bot",
        botId: "bot_rev",
        nodeId: "node_1",
        peerId: "peer_1",
        model: "claude-opus-4-6",
        workspaceMode: "worktree_cow",
      },
    });

    const removedMember = (await runCliJson(hubUrl, [
      "rooms",
      "members",
      "remove",
      "room_1",
      "mem_alice",
    ])) as { ok: true; removed: CollabMemberRecord };
    expect(removedMember.ok).toBe(true);
    expect(requests.at(-1)).toMatchObject({
      method: "DELETE",
      pathname: "/api/v1/rooms/room_1/members/mem_alice",
    });

    // 8. rooms council
    const councilOut = (await runCliJson(hubUrl, [
      "rooms",
      "council",
      "room_1",
      "--action",
      "start_blind",
      "--round-id",
      "round_1",
      "--participants",
      "alice,bob",
      "--chair",
      "alice",
      "--prompt",
      "Write independent proposals",
      "--no-wake",
    ])) as { councilStage: string; wakeTargetHandles: string[] };
    expect(councilOut.councilStage).toBe("blind");
    expect(requests.at(-1)).toMatchObject({
      method: "POST",
      pathname: "/api/v1/rooms/room_1/council/advance",
      body: {
        action: "start_blind",
        roundId: "round_1",
        participantHandles: ["alice", "bob"],
        chairHandle: "alice",
        prompt: "Write independent proposals",
        wake: false,
      },
    });

    const decidedOut = (await runCliJson(hubUrl, [
      "rooms",
      "council",
      "room_1",
      "--action",
      "decide",
      "--summary",
      "Adopt Option B",
      "--decided-by",
      "owner",
    ])) as { councilStage: string };
    expect(decidedOut.councilStage).toBe("decided");
    expect(requests.at(-1)).toMatchObject({
      method: "POST",
      pathname: "/api/v1/rooms/room_1/council/advance",
      body: {
        action: "decide",
        summary: "Adopt Option B",
        decidedBy: "owner",
      },
    });

    // 9. rooms goal
    const goalOut = (await runCliJson(hubUrl, [
      "rooms",
      "goal",
      "room_1",
      "--title",
      "Updated Goal",
      "--objective",
      "Ship v1 cleanly",
      "--acceptance",
      "Unit tests green,Docs synced",
      "--decision",
      "Use SQLite WAL",
      "--decided-by",
      "alice",
      "--resolve-question",
      "q_1",
      "--expected-revision",
      "1",
    ])) as { goal: { revision: number } };
    expect(goalOut.goal.revision).toBe(2);
    expect(requests.at(-1)).toMatchObject({
      method: "PATCH",
      pathname: "/api/v1/rooms/room_1/goal",
      body: {
        title: "Updated Goal",
        objective: "Ship v1 cleanly",
        acceptanceCriteria: ["Unit tests green", "Docs synced"],
        appendDecision: { summary: "Use SQLite WAL", decidedBy: "alice" },
        resolveOpenQuestionId: "q_1",
        expectedRevision: 1,
      },
    });

    // 10. rooms task
    const taskOut = (await runCliJson(hubUrl, [
      "rooms",
      "task",
      "room_1",
      "--task-id",
      "t1",
      "--title",
      "Implement REST layer",
      "--assignee",
      "coder",
      "--depends-on",
      "t0,t_setup",
      "--status",
      "done",
      "--verify-command",
      "pnpm test",
      "--verify-passed",
      "--summary",
      "Verified locally",
    ])) as { task: CollabTaskNode; readyTasks: CollabTaskNode[]; transitionedToReview: boolean };
    expect(taskOut.task.taskId).toBe("t1");
    expect(requests.at(-1)).toMatchObject({
      method: "POST",
      pathname: "/api/v1/rooms/room_1/tasks",
      body: {
        taskId: "t1",
        title: "Implement REST layer",
        assigneeHandle: "coder",
        dependsOn: ["t0", "t_setup"],
        status: "done",
        verifyCommand: "pnpm test",
        verifyPassed: true,
        summary: "Verified locally",
      },
    });

    // 11. rooms dispatch
    const dispatchOut = (await runCliJson(hubUrl, [
      "rooms",
      "dispatch",
      "room_1",
      "--tasks",
      "t1,t2",
      "--cwd",
      "/workspace/repo",
      "--no-sandbox",
    ])) as { dispatched: unknown[]; skipped: unknown[] };
    expect(dispatchOut.dispatched).toHaveLength(1);
    expect(requests.at(-1)).toMatchObject({
      method: "POST",
      pathname: "/api/v1/rooms/room_1/tasks/dispatch",
      body: {
        taskIds: ["t1", "t2"],
        cwd: "/workspace/repo",
        useSandbox: false,
      },
    });

    // 12. rooms pause / resume / archive
    const paused = (await runCliJson(hubUrl, ["rooms", "pause", "room_1"])) as {
      room: CollabRoomRecord;
    };
    expect(paused.room.status).toBe("paused");
    expect(requests.at(-1)).toMatchObject({
      method: "POST",
      pathname: "/api/v1/rooms/room_1/pause",
    });

    const resumed = (await runCliJson(hubUrl, ["rooms", "resume", "room_1"])) as {
      room: CollabRoomRecord;
    };
    expect(resumed.room.status).toBe("active");
    expect(requests.at(-1)).toMatchObject({
      method: "POST",
      pathname: "/api/v1/rooms/room_1/resume",
    });

    const archived = (await runCliJson(hubUrl, ["rooms", "archive", "room_1"])) as {
      room: CollabRoomRecord;
    };
    expect(archived.room.status).toBe("archived");
    expect(requests.at(-1)).toMatchObject({
      method: "POST",
      pathname: "/api/v1/rooms/room_1/archive",
    });
  });

  it("supports `nous sessions promote-to-room` and `nous races promote-to-council`", async () => {
    const { hubUrl, requests } = await startStubHub();

    // sessions promote-to-room via --session
    const promotedSess = (await runCliJson(hubUrl, [
      "sessions",
      "promote-to-room",
      "--session",
      "sess_src_1",
      "--kind",
      "council",
      "--title",
      "Escalated Design Council",
      "--floor-policy",
      "council",
      "--bots",
      "bot_a,bot_b",
      "--objective",
      "Resolve API contract",
    ])) as { room: CollabRoomRecord; sourceSessionId: string; briefPost: CollabBoardPost };
    expect(promotedSess.room.id).toBe("room_promoted");
    expect(promotedSess.sourceSessionId).toBe("sess_src_1");
    expect(requests.at(-1)).toMatchObject({
      method: "POST",
      pathname: "/api/v1/sessions/sess_src_1/promote-to-room",
      body: {
        kind: "council",
        title: "Escalated Design Council",
        floorPolicy: "council",
        memberBots: ["bot_a", "bot_b"],
        objective: "Resolve API contract",
      },
    });

    // session promote-to-room via positional <sessionId>
    await runCliJson(hubUrl, ["session", "promote-to-room", "sess_src_1"]);
    expect(requests.at(-1)).toMatchObject({
      method: "POST",
      pathname: "/api/v1/sessions/sess_src_1/promote-to-room",
      body: {},
    });

    // races promote-to-council
    const promotedRace = (await runCliJson(hubUrl, [
      "races",
      "promote-to-council",
      "race_42",
      "--title",
      "Race 42 Council",
      "--chair",
      "alice",
      "--auto-wake-critique",
      "--no-diffs",
    ])) as { room: CollabRoomRecord; raceId: string; seededPosts: CollabBoardPost[] };
    expect(promotedRace.room.id).toBe("room_council_42");
    expect(promotedRace.raceId).toBe("race_42");
    expect(requests.at(-1)).toMatchObject({
      method: "POST",
      pathname: "/api/v1/races/race_42/promote-to-council",
      body: {
        title: "Race 42 Council",
        chairHandle: "alice",
        autoWakeCritique: true,
        includeDiffs: false,
      },
    });
  });

  it("exposes `nous schema rooms`, validates member specs/flags, and keeps Rule 6 docs synced", async () => {
    // 1. `nous schema rooms`
    const captured: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      captured.push(parts.map(String).join(" "));
    });
    try {
      await buildCli().parseAsync(["node", "nous", "schema", "rooms"]);
    } finally {
      spy.mockRestore();
    }
    const schema = JSON.parse(captured.join("\n")) as {
      command: string;
      commandTree: {
        name: string;
        aliases: string[];
        subcommands: Array<{ name: string; subcommands?: Array<{ name: string }> }>;
      };
    };
    expect(schema.command).toBe("rooms");
    expect(schema.commandTree.aliases).toContain("room");
    const subNames = schema.commandTree.subcommands.map((c) => c.name);
    for (const expected of [
      "list",
      "create",
      "get",
      "update",
      "post",
      "posts",
      "members",
      "council",
      "goal",
      "task",
      "dispatch",
      "pause",
      "resume",
      "archive",
    ]) {
      expect(subNames).toContain(expected);
    }
    const membersNode = schema.commandTree.subcommands.find((c) => c.name === "members");
    expect(membersNode?.subcommands?.map((c) => c.name)).toEqual(["list", "add", "remove"]);

    // 2. Member spec parser & handle derivation
    expect(parseRoomMemberSpec("coder:bot_1:coder:openrouter/model:free")).toEqual({
      handle: "coder",
      botId: "bot_1",
      runtimeKind: "nous_bot",
      role: "coder",
      model: "openrouter/model:free",
    });
    expect(parseRoomMemberSpec("alice:bot_a")).toEqual({
      handle: "alice",
      botId: "bot_a",
      runtimeKind: "nous_bot",
    });
    expect(deriveHandleFromBotId("My Bot #1")).toBe("my-bot-1");
    expect(() => parseRoomMemberSpec("no-colon")).toThrow(/expected <handle>:<botId>/i);
    expect(() => parseRoomMemberSpec("BadHandle:bot_1")).toThrow(/Invalid --member handle/i);
    expect(() => parseRoomMemberSpec("alice:bot_1:not_a_role")).toThrow(/Invalid --member role/i);

    // 3. Rule 6 bundled docs parity
    expect(CLI_SKILLS_MANUAL).toContain("nous rooms list");
    expect(CLI_SKILLS_MANUAL).toContain("nous rooms council");
    expect(CLI_SKILLS_MANUAL).toContain("nous session promote-to-room");
    expect(CLI_SKILLS_MANUAL).toContain("nous races promote-to-council");
    expect(CLI_SKILLS_MANUAL).toContain("nous_room_read");
    expect(CLI_SKILLS_MANUAL).toContain("nous_room_post");
    expect(CLI_SKILLS_MANUAL).toContain("nous_room_goal_update");
    expect(CLI_SKILLS_MANUAL).toContain("nous_room_task_upsert");

    const here = dirname(fileURLToPath(import.meta.url));
    const opsMd = readFileSync(resolve(here, "../../../skills/nous/references/ops.md"), "utf-8");
    expect(opsMd).toContain("## Multi-Bot Collaboration Rooms (`nous rooms`)");
    expect(opsMd).toContain("nous rooms list");
    expect(opsMd).toContain("nous rooms council");
    expect(opsMd).toContain("nous rooms dispatch");
    expect(opsMd).toContain("nous session promote-to-room");
    expect(opsMd).toContain("nous races promote-to-council");
  });

  it("executes real CLI rooms & promote commands end-to-end against a live ephemeral HubServer (zero mocks)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-cli-rooms-live-"));
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "tok_rooms_test",
      collabRoomWatchdogIntervalMs: 0,
    });

    try {
      const started = await hub.start();
      const hubUrl = started.baseUrl;

      hub.orchestrator.upsertNode({
        id: "node-live",
        name: "Live Node",
        platform: "linux",
        arch: "x64",
        publicKey: "pub-live",
        capabilities: {
          acpProviders: ["codex-acp"],
          herdrCore: false,
          agentBrowser: false,
          osSandbox: "none",
          cow: "none",
        },
        allowedRoots: [],
        status: "online",
      });
      const botA = hub.orchestrator.createBot({
        name: "AliceBot",
        defaultNodeId: "node-live",
        defaultProvider: "codex-acp",
        defaultModel: "gpt-5.4",
        defaultEffort: "medium",
        permissionPolicy: "L1",
        homeDir: dir,
      });
      const botB = hub.orchestrator.createBot({
        name: "BobBot",
        defaultNodeId: "node-live",
        defaultProvider: "codex-acp",
        defaultModel: "gpt-5.4",
        defaultEffort: "medium",
        permissionPolicy: "L1",
        homeDir: dir,
      });

      // P1-1: `nous rooms create --member <handle>:<botId>:researcher` & `--member <handle>:<botId>` (omitted displayName & role)
      const created1 = (await runCliJson(hubUrl, [
        "rooms",
        "create",
        "--title",
        "QA Council",
        "--kind",
        "council",
        "--member",
        `alice:${botA.id}:researcher`,
        "--member",
        `bob:${botB.id}`,
      ])) as { room: CollabRoomRecord; members: CollabMemberRecord[] };
      expect(created1.room.kind).toBe("council");
      expect(created1.members).toHaveLength(2);
      expect(created1.members[0]).toMatchObject({
        handle: "alice",
        displayName: "AliceBot",
        role: "researcher",
        runtimeKind: "nous_bot",
        botId: botA.id,
      });
      expect(created1.members[1]).toMatchObject({
        handle: "bob",
        displayName: "BobBot",
        role: "bot",
        runtimeKind: "nous_bot",
        botId: botB.id,
      });

      // P1-2: `nous rooms create --bot <botId>` shorthand
      const created2 = (await runCliJson(hubUrl, [
        "rooms",
        "create",
        "--title",
        "Quick Bot Group",
        "--kind",
        "group",
        "--bot",
        botA.id,
      ])) as { room: CollabRoomRecord; members: CollabMemberRecord[] };
      expect(created2.members).toHaveLength(1);
      expect(created2.members[0]).toMatchObject({
        botId: botA.id,
        displayName: "AliceBot",
        role: "bot",
        runtimeKind: "nous_bot",
      });

      // P1-3: `nous rooms members add` with omitted --display-name and --runtime
      const added1 = (await runCliJson(hubUrl, [
        "rooms",
        "members",
        "add",
        created2.room.id,
        "--handle",
        "reviewer",
        "--bot",
        botB.id,
        "--role",
        "reviewer",
      ])) as { member: CollabMemberRecord };
      expect(added1.member).toMatchObject({
        handle: "reviewer",
        displayName: "BobBot",
        role: "reviewer",
        runtimeKind: "nous_bot",
        botId: botB.id,
      });

      // Also works with only --handle (all optional flags omitted)
      const added2 = (await runCliJson(hubUrl, [
        "rooms",
        "members",
        "add",
        created2.room.id,
        "--handle",
        "guest-observer",
      ])) as { member: CollabMemberRecord };
      expect(added2.member).toMatchObject({
        handle: "guest-observer",
        displayName: "guest-observer",
        role: "bot",
        runtimeKind: "nous_bot",
      });

      // Posting without --author auto-resolves/creates @owner and honors --no-wake
      const posted = (await runCliJson(hubUrl, [
        "rooms",
        "post",
        created1.room.id,
        "--content",
        "Please analyze SQLite WAL tradeoffs @alice @bob",
        "--no-wake",
      ])) as { accepted: boolean; post: CollabBoardPost };
      expect(posted.accepted).toBe(true);
      expect(posted.post.authorHandle).toBe("owner");
      expect(posted.post.seq).toBe(1);

      // Council advance with --no-wake
      const blind = (await runCliJson(hubUrl, [
        "rooms",
        "council",
        created1.room.id,
        "--action",
        "start_blind",
        "--round-id",
        "r_live_1",
        "--no-wake",
      ])) as { councilStage: string; wakeTargetHandles: string[] };
      expect(blind.councilStage).toBe("blind");
      expect(blind.wakeTargetHandles).toEqual(["alice", "bob"]);

      // Promote session to room with --bots and --objective
      const srcSess = hub.orchestrator.createSession({
        botId: botA.id,
        title: "Design Discussion",
      });
      const promoted = (await runCliJson(hubUrl, [
        "session",
        "promote-to-room",
        "--session",
        srcSess.id,
        "--kind",
        "council",
        "--bots",
        botB.id,
        "--objective",
        "Finalize storage architecture",
      ])) as { room: CollabRoomRecord; members: CollabMemberRecord[]; sourceSessionId: string };
      expect(promoted.sourceSessionId).toBe(srcSess.id);
      expect(promoted.room.kind).toBe("council");
      expect(promoted.room.goal.objective).toBe("Finalize storage architecture");
      expect(promoted.members.some((m) => m.botId === botA.id)).toBe(true);
      expect(promoted.members.some((m) => m.botId === botB.id)).toBe(true);

      // Pause, resume, archive
      const paused = (await runCliJson(hubUrl, ["rooms", "pause", created1.room.id])) as {
        room: CollabRoomRecord;
      };
      expect(paused.room.status).toBe("paused");
      const resumed = (await runCliJson(hubUrl, ["rooms", "resume", created1.room.id])) as {
        room: CollabRoomRecord;
      };
      expect(resumed.room.status).toBe("active");
      const archived = (await runCliJson(hubUrl, ["rooms", "archive", created1.room.id])) as {
        room: CollabRoomRecord;
      };
      expect(archived.room.status).toBe("archived");
    } finally {
      await hub.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
