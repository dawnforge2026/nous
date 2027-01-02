// @vitest-environment happy-dom
import { createElement } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifyDurableWsEvent,
  hashToRoute,
  routesEqual,
  routeToHash,
} from "./lib/app-routing.js";
import {
  reduceCollabRoomDetail,
  reduceCollabRoomList,
} from "./lib/collab-room-store.js";
import type {
  CollabBoardPost,
  CollabMemberRecord,
  CollabRoomDetail,
  CollabRoomRecord,
  CollabRoomSummary,
  CollabTaskNode,
} from "./lib/collab-room-api.js";
import {
  applyRoomMentionCompletion,
  CollabComposer,
  detectRoomMentionAtCaret,
} from "./components/collab/CollabComposer.js";
import {
  CollabGoalBlackboard,
  computeReadyTaskIds,
} from "./components/collab/CollabGoalBlackboard.js";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  CollabBoardStream,
  filterBoardPosts,
} from "./components/collab/CollabBoardStream.js";

afterEach(() => {
  cleanup();
});

function makeSampleRoom(overrides?: Partial<CollabRoomRecord>): CollabRoomRecord {
  return {
    id: "room_alpha123",
    kind: "group",
    title: "Architecture Design Sync",
    floorPolicy: "directed",
    status: "active",
    councilStage: "idle",
    goal: {
      title: "Ship CollabRoom UI",
      objective: "Deliver unified 3-zone CollabRoom Web UI under 320KB gzip budget",
      acceptanceCriteria: [
        "Initial gzip bundle <= 320KB",
        "Zero horizontal overflow on 390px mobile",
      ],
      decisions: [
        {
          id: "dec_1",
          summary: "Lazy-load CollabRoomStage via React.lazy",
          decidedBy: "owner",
          atSeq: 2,
          createdAt: 1_700_000_001_000,
        },
      ],
      openQuestions: [
        {
          id: "q_1",
          question: "Should default floor mode be directed?",
          raisedBy: "architect",
          resolved: false,
        },
      ],
      tasks: [
        {
          taskId: "t_schema",
          title: "Define Zod protocol schemas",
          assigneeHandle: "architect",
          dependsOn: [],
          status: "done",
          verifyCommand: "pnpm --filter @nous/protocol test",
          verifyPassed: true,
        },
        {
          taskId: "t_ui",
          title: "Build CollabRoomStage",
          assigneeHandle: "coder",
          dependsOn: ["t_schema"],
          status: "todo",
          verifyCommand: "pnpm --filter @nous/web test",
        },
        {
          taskId: "t_qa",
          title: "Run Playwright E2E",
          assigneeHandle: "reviewer",
          dependsOn: ["t_ui"],
          status: "todo",
        },
      ],
      revision: 3,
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
    nextSeq: 3,
    botTurnsSinceOwner: 1,
    autoHopsSinceOwner: 0,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_005_000,
    ...overrides,
  };
}

function makeSampleMembers(): CollabMemberRecord[] {
  return [
    {
      memberId: "mem_owner",
      roomId: "room_alpha123",
      handle: "owner",
      displayName: "Owner",
      role: "owner",
      runtimeKind: "owner",
      workspaceMode: "inherit",
      channels: ["main"],
      state: "idle",
      lastReadSeq: 2,
      lastPostSeq: 1,
      lastActivityAt: 1_700_000_001_000,
    },
    {
      memberId: "mem_arch",
      roomId: "room_alpha123",
      handle: "architect",
      displayName: "Architect Bot",
      role: "coordinator",
      runtimeKind: "nous_bot",
      botId: "bot_arch",
      provider: "codex-acp",
      model: "gpt-5.4",
      privateSessionId: "sess_lane_arch",
      workspaceMode: "inherit",
      channels: ["main"],
      state: "working",
      lastReadSeq: 2,
      lastPostSeq: 2,
      lastActivityAt: 1_700_000_004_000,
      usage: { inputTokens: 1200, cachedTokens: 300, outputTokens: 450, costUsd: 0.02 },
    },
    {
      memberId: "mem_coder",
      roomId: "room_alpha123",
      handle: "coder",
      displayName: "Coder Bot",
      role: "coder",
      runtimeKind: "nous_bot",
      botId: "bot_coder",
      provider: "claude",
      model: "claude-sonnet-4-6",
      privateSessionId: "sess_lane_coder",
      workspaceMode: "worktree_cow",
      worktreeBranch: "feat/collab-ui",
      channels: ["main"],
      state: "idle",
      lastReadSeq: 2,
      lastPostSeq: 0,
      lastActivityAt: 1_700_000_002_000,
    },
  ];
}

function makeSamplePosts(): CollabBoardPost[] {
  return [
    {
      seq: 1,
      roomId: "room_alpha123",
      channel: "main",
      authorId: "mem_owner",
      authorHandle: "owner",
      authorDisplayName: "Owner",
      kind: "brief",
      mentions: ["architect"],
      revealed: true,
      content: "@architect please propose the lazy-loaded CollabRoom architecture.",
      createdAt: 1_700_000_001_000,
    },
    {
      seq: 2,
      roomId: "room_alpha123",
      channel: "main",
      authorId: "mem_arch",
      authorHandle: "architect",
      authorDisplayName: "Architect Bot",
      authorModelBadge: "codex-acp / gpt-5.4",
      kind: "finding",
      mentions: ["coder"],
      revealed: true,
      content: "Verified bundle budget headroom. @coder can split `CollabRoomStage` lazily.",
      privateTraceRef: {
        sessionId: "sess_lane_arch",
        stepCount: 4,
        durationMs: 3_200,
      },
      createdAt: 1_700_000_004_000,
    },
  ];
}

describe("CollabRoom Routing & WS Classification", () => {
  it("serializes and parses #/rooms/<id> routes cleanly", () => {
    const route = { kind: "room" as const, roomId: "room_abc123" };
    expect(routeToHash(route)).toBe("#/rooms/room_abc123");
    expect(hashToRoute("#/rooms/room_abc123")).toEqual(route);
    expect(hashToRoute("#/room/room_abc123")).toEqual(route);
    expect(routesEqual(route, { kind: "room", roomId: "room_abc123" })).toBe(true);
    expect(routesEqual(route, { kind: "room", roomId: "room_other" })).toBe(false);
  });

  it("routes collab_room_event without triggering full session/inbox refetch storms", () => {
    const cls = classifyDurableWsEvent({ kind: "collab_room_event" });
    expect(cls.scopes).toEqual([]);
    expect(cls.incrementEventTick).toBe(false);
    expect(cls.incrementWorkstreamEventTick).toBe(false);
  });
});

describe("CollabRoom Store Reducers", () => {
  it("applies board_post, member_upsert, council_revealed, goal_updated, task_updated, and room_closed idempotently", () => {
    const room = makeSampleRoom({ floorPolicy: "council", kind: "council", councilStage: "blind", activeBlindRoundId: "r1" });
    const members = makeSampleMembers();
    const posts = makeSamplePosts();
    const initial: CollabRoomDetail = {
      room,
      members,
      posts: [
        ...posts,
        {
          seq: 3,
          roomId: room.id,
          channel: "main",
          authorId: "mem_coder",
          authorHandle: "coder",
          authorDisplayName: "Coder Bot",
          kind: "finding",
          mentions: [],
          blindRoundId: "r1",
          revealed: false,
          content: "Blind proposal A",
          createdAt: 1_700_000_006_000,
        },
      ],
      tasks: room.goal.tasks,
      usageTotals: { inputTokens: 1200, cachedTokens: 300, outputTokens: 450, costUsd: 0.02 },
    };

    // 1. Reveal council blind posts
    const afterReveal = reduceCollabRoomDetail(initial, {
      type: "council_revealed",
      roomId: room.id,
      blindRoundId: "r1",
      revealedSeqs: [3],
      councilStage: "critique",
      timestamp: 1_700_000_007_000,
    });
    expect(afterReveal?.room.councilStage).toBe("critique");
    expect(afterReveal?.posts.find((p) => p.seq === 3)?.revealed).toBe(true);

    // 2. Duplicate board_post seq does not duplicate array entries
    const dupPost = reduceCollabRoomDetail(afterReveal, {
      type: "board_post",
      post: posts[1]!,
    });
    expect(dupPost?.posts.length).toBe(3);

    // 3. Task updated updates DAG tasks and goal revision
    const updatedTask: CollabTaskNode = {
      ...room.goal.tasks[1]!,
      status: "running",
    };
    const afterTask = reduceCollabRoomDetail(dupPost, {
      type: "task_updated",
      roomId: room.id,
      task: updatedTask,
      revision: 4,
      timestamp: 1_700_000_008_000,
    });
    expect(afterTask?.tasks.find((t) => t.taskId === "t_ui")?.status).toBe("running");
    expect(afterTask?.room.goal.revision).toBe(4);

    // 4. Room closed updates status
    const afterClose = reduceCollabRoomDetail(afterTask, {
      type: "room_closed",
      roomId: room.id,
      status: "archived",
      timestamp: 1_700_000_009_000,
    });
    expect(afterClose?.room.status).toBe("archived");
  });

  it("updates sidebar room list summary on room_state, board_post, and room_closed", () => {
    const room = makeSampleRoom();
    const list0: CollabRoomSummary[] = [];
    const list1 = reduceCollabRoomList(list0, room.id, {
      type: "room_state",
      room,
      members: makeSampleMembers(),
    });
    expect(list1).toHaveLength(1);
    expect(list1[0]?.memberCount).toBe(3);
    expect(list1[0]?.openTaskCount).toBe(2);

    const list2 = reduceCollabRoomList(list1, room.id, {
      type: "board_post",
      post: {
        seq: 4,
        roomId: room.id,
        channel: "main",
        authorId: "mem_owner",
        authorHandle: "owner",
        authorDisplayName: "Owner",
        kind: "chat",
        mentions: [],
        revealed: true,
        content: "hello",
        createdAt: 1_700_000_010_000,
      },
    });
    expect(list2[0]?.postCount).toBe(4);

    const list3 = reduceCollabRoomList(list2, room.id, {
      type: "room_closed",
      roomId: room.id,
      status: "archived",
    });
    expect(list3).toHaveLength(0);
  });
});

describe("CollabComposer @mention autocomplete & CJK IME Guard", () => {
  it("detects @mention tokens at caret and inserts @handle completion", () => {
    const match = detectRoomMentionAtCaret("Please review @arc", 18);
    expect(match).toEqual({ start: 14, end: 18, query: "arc" });
    const applied = applyRoomMentionCompletion("Please review @arc", match!, "architect");
    expect(applied.nextValue).toBe("Please review @architect ");
    expect(applied.nextCaret).toBe(25);
  });

  it("renders roster @mention dropdown and blocks Enter submit during CJK IME composition", () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const onTogglePause = vi.fn().mockResolvedValue(undefined);
    render(
      createElement(CollabComposer, {
        room: makeSampleRoom(),
        members: makeSampleMembers(),
        activeChannel: "main",
        sending: false,
        readyTasksCount: 1,
        onSend,
        onTogglePause,
      }),
    );

    const input = screen.getByTestId("collab-composer-input") as HTMLTextAreaElement;

    // Type "@" -> mention autocomplete opens with non-owner members
    fireEvent.change(input, { target: { value: "@co", selectionStart: 3 } });
    expect(screen.getByTestId("collab-mention-popover")).toBeTruthy();
    expect(screen.getByTestId("collab-mention-option-coder")).toBeTruthy();

    // Select @coder via click
    fireEvent.mouseDown(screen.getByTestId("collab-mention-option-coder"));
    expect(input.value).toBe("@coder ");

    // CJK IME composition guard: compositionstart + Enter must NOT call onSend
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "@coder 你好", selectionStart: 9 } });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229, isComposing: true });
    expect(onSend).not.toHaveBeenCalled();

    // Explicit keyCode 229 without compositionStart also blocked
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(onSend).not.toHaveBeenCalled();
  });
});

describe("CollabGoalBlackboard DAG & Readiness UI", () => {
  it("computes DAG ready tasks and toggles collapsed -> expanded Task DAG view", () => {
    const room = makeSampleRoom();
    const ready = computeReadyTaskIds(room.goal.tasks);
    expect([...ready]).toEqual(["t_ui"]);

    render(
      createElement(CollabGoalBlackboard, {
        hubUrl: "http://127.0.0.1:8789",
        room,
        members: makeSampleMembers(),
        tasks: room.goal.tasks,
        onRefresh: vi.fn().mockResolvedValue(undefined),
      }),
    );

    // Collapsed by default with 1-line summary stats
    expect(screen.getByTestId("collab-blackboard-collapsed")).toBeTruthy();
    expect(screen.getByTestId("collab-bb-decisions-count").textContent).toContain("1 Decisions");
    expect(screen.getByTestId("collab-bb-questions-count").textContent).toContain("1 Open Questions");
    expect(screen.getByTestId("collab-bb-tasks-count").textContent).toContain("Tasks 1/3");

    // Expand and switch to Task DAG tab
    fireEvent.click(screen.getByTestId("collab-blackboard-toggle"));
    expect(screen.getByTestId("collab-blackboard-expanded")).toBeTruthy();
    fireEvent.click(screen.getByTestId("collab-bb-tab-tasks"));
    expect(screen.getByTestId("collab-task-node-t_ui").getAttribute("data-ready")).toBe("true");
    expect(screen.getByTestId("collab-task-node-t_qa").getAttribute("data-ready")).toBe("false");
    expect(screen.getByTestId("collab-dispatch-tasks-btn").textContent).toContain(
      "Dispatch Ready Tasks (1)",
    );
  });
});

describe("CollabBoardStream Council Blind Mode & Filters", () => {
  it("filters board posts by channel and kind", () => {
    const posts = makeSamplePosts();
    expect(filterBoardPosts(posts, "main", "all")).toHaveLength(2);
    expect(filterBoardPosts(posts, "main", "decisions_findings")).toHaveLength(1);
    expect(filterBoardPosts(posts, "main", "critiques_synthesis")).toHaveLength(0);
  });

  it("masks unrevealed blind posts and displays Reveal & Cross-Critique CTA", () => {
    const blindRoom = makeSampleRoom({
      kind: "council",
      floorPolicy: "council",
      councilStage: "blind",
      activeBlindRoundId: "round_xyz",
    });
    const blindPost: CollabBoardPost = {
      seq: 3,
      roomId: blindRoom.id,
      channel: "main",
      authorId: "mem_coder",
      authorHandle: "coder",
      authorDisplayName: "Coder Bot",
      kind: "finding",
      mentions: [],
      blindRoundId: "round_xyz",
      revealed: false,
      content: "TOP SECRET BLIND CONTENT",
      createdAt: 1_700_000_006_000,
    };

    render(
      createElement(CollabBoardStream, {
        hubUrl: "http://127.0.0.1:8789",
        theme: "dark",
        room: blindRoom,
        members: makeSampleMembers(),
        posts: [...makeSamplePosts(), blindPost],
        activeChannel: "main",
        onChangeChannel: vi.fn(),
        onInspectTrace: vi.fn(),
        onRefresh: vi.fn().mockResolvedValue(undefined),
      }),
    );

    expect(screen.getByTestId("collab-council-banner")).toBeTruthy();
    expect(screen.getByTestId("collab-council-reveal-btn")).toBeTruthy();
    expect(screen.getAllByTestId("collab-council-blind-card").length).toBeGreaterThan(0);
    // Secret blind post content must NOT appear before reveal
    expect(document.body.textContent).not.toContain("TOP SECRET BLIND CONTENT");
  });
});

describe("Web Critical Bundle Budget Guard", () => {
  it("keeps built critical initial gzip bundle <= 320 KB with CollabRoomStage lazy-loaded", () => {
    const distIndex = resolve(process.cwd(), "dist/index.html");
    if (!existsSync(distIndex)) return;
    const scriptPath = resolve(process.cwd(), "../../scripts/check-web-bundle-budget.mjs");
    const raw = execFileSync(process.execPath, [scriptPath, "--json"], {
      encoding: "utf8",
    });
    const report = JSON.parse(raw) as {
      ok: boolean;
      errors: string[];
      totalGzipBytes: number;
      assets: Array<{ kind: string; ref: string; rawBytes: number; gzipBytes: number }>;
    };
    expect(report.ok, report.errors.join("\n")).toBe(true);
    expect(report.totalGzipBytes).toBeLessThanOrEqual(320 * 1024);
    expect(
      report.assets.some((a) => a.ref.toLowerCase().includes("collabroomstage")),
    ).toBe(false);
  });
});
