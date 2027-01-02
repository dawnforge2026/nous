import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  addMember,
  advanceCouncilStage,
  buildMemberContextDelta,
  createCollabRoomState,
  submitBoardPost,
  updateGoal,
  upsertRoomTask,
} from "@nous/collab-core";
import { CoreDatabase, SCHEMA_VERSION } from "./database.js";
import { CoreEventBus } from "./event-bus.js";
import { applyMigrationV52 } from "./migrations/v52-collab-rooms.js";
import { CoreOrchestrator, GuardrailError } from "./orchestrator.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function setupNodeAndBot(orchestrator: CoreOrchestrator): string {
  orchestrator.upsertNode({
    id: "node-1",
    name: "Node 1",
    platform: "linux",
    arch: "x64",
    publicKey: "pub-1",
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
  const bot = orchestrator.createBot({
    name: "Alpha",
    defaultNodeId: "node-1",
    defaultProvider: "codex-acp",
    defaultModel: "gpt-5.4",
    defaultEffort: "medium",
    permissionPolicy: "L1",
    homeDir: "/tmp/alpha",
  });
  return bot.id;
}

describe("Migration v52 & CollabRoomStoreService (SQLite WAL)", () => {
  it("applies v52 idempotently on a legacy v51 database, preserves sessions & triggers, and supports edge_kind='room_lane'", () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-v52-collab-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "legacy.sqlite");

    // Bootstrap fresh DB, create a root session, then simulate downgrade to v51
    const initial = new CoreDatabase(dbPath);
    const initOrch = new CoreOrchestrator(initial, new CoreEventBus());
    const botId = setupNodeAndBot(initOrch);
    const rootSess = initOrch.createSession({
      botId,
      title: "Pre-v52 Root Session",
    });

    // Rebuild sessions table back to v51 CHECK constraint (without 'room_lane') and drop collab tables
    const v52TableRow = initial.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
      .get() as { sql: string };
    const v51Sql = v52TableRow.sql
      .replace(/CREATE\s+TABLE\s+"?sessions"?/i, "CREATE TABLE sessions_v51_old")
      .replace(", 'room_lane'", "");
    const cols = (
      initial.db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>
    ).map((c) => `"${c.name}"`);

    initial.db.exec("PRAGMA foreign_keys = OFF;");
    initial.db.exec("BEGIN IMMEDIATE;");
    initial.db.exec(v51Sql);
    initial.db.exec(`INSERT INTO sessions_v51_old (${cols.join(",")}) SELECT ${cols.join(",")} FROM sessions;`);
    initial.db.exec("DROP TABLE sessions;");
    initial.db.exec("ALTER TABLE sessions_v51_old RENAME TO sessions;");
    initial.db.exec(`
      DROP TABLE IF EXISTS collab_room_tasks;
      DROP TABLE IF EXISTS collab_room_posts;
      DROP TABLE IF EXISTS collab_room_members;
      DROP TABLE IF EXISTS collab_rooms;
      UPDATE schema_meta SET value = '51' WHERE key = 'schema_version';
    `);
    initial.db.exec("COMMIT;");
    initial.db.exec("PRAGMA foreign_keys = ON;");
    initial.close();

    // Verify calling standalone migration v52 twice is 100% idempotent
    const raw = new DatabaseSync(dbPath);
    const first = applyMigrationV52(raw);
    expect(first.rebuiltSessions).toBe(true);
    const second = applyMigrationV52(raw);
    expect(second.rebuiltSessions).toBe(false);
    raw.close();

    // Reopen through CoreDatabase and verify schema version, preserved rows, and room_lane creation
    const upgraded = new CoreDatabase(dbPath);
    try {
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(52);
      const ver = upgraded.db
        .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
        .get() as { value: string };
      expect(Number(ver.value)).toBe(SCHEMA_VERSION);

      const fkViolations = upgraded.db.prepare("PRAGMA foreign_key_check").all();
      expect(fkViolations).toEqual([]);

      const tables = upgraded.db
        .prepare(
          `SELECT name FROM sqlite_master
           WHERE type = 'table' AND name IN (
             'collab_rooms', 'collab_room_members', 'collab_room_posts', 'collab_room_tasks'
           ) ORDER BY name`,
        )
        .all() as Array<{ name: string }>;
      expect(tables.map((t) => t.name)).toEqual([
        "collab_room_members",
        "collab_room_posts",
        "collab_room_tasks",
        "collab_rooms",
      ]);

      const orch = new CoreOrchestrator(upgraded, new CoreEventBus());
      const preserved = orch.getSession(rootSess.id);
      expect(preserved?.title).toBe("Pre-v52 Root Session");

      // Create unlisted room_lane session
      const laneSess = orch.createSession({
        botId,
        edgeKind: "room_lane",
        parentWakeupMode: "muted",
        permissionMode: "read_only",
        title: "Room Private Lane (@alpha)",
      });
      expect(laneSess.edgeKind).toBe("room_lane");
      expect(laneSess.permissionMode).toBe("read_only");

      // Unlisted room_lane session is excluded from default listSessions(), included when opt-in
      const defaultList = orch.listSessions();
      expect(defaultList.some((s) => s.id === rootSess.id)).toBe(true);
      expect(defaultList.some((s) => s.id === laneSess.id)).toBe(false);

      const withLanes = orch.listSessions({ includeRoomLanes: true });
      expect(withLanes.some((s) => s.id === laneSess.id)).toBe(true);
    } finally {
      upgraded.close();
    }
  });

  it("persists CollabRoom lifecycle: rooms, members, transactional seq posts, blind reveal, goal & task DAG", () => {
    const db = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(db, new CoreEventBus());
    try {
      const botId = setupNodeAndBot(orch);
      const laneSess = orch.createSession({
        botId,
        edgeKind: "room_lane",
        parentWakeupMode: "muted",
        permissionMode: "read_only",
      });

      let { state } = createCollabRoomState(
        {
          id: "room_council_1",
          kind: "council",
          title: "Architecture RFC Council",
          goal: { objective: "Choose SQLite vs Postgres for local state" },
        },
        { nowMs: 1000 },
      );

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
          memberId: "m_alpha",
          handle: "alpha",
          displayName: "Alpha",
          role: "specialist",
          runtimeKind: "nous_bot",
          botId,
          nodeId: "node-1",
          privateSessionId: laneSess.id,
          model: "gpt-5.4",
        },
        { nowMs: 1002 },
      ).state;

      state = addMember(
        state,
        {
          memberId: "m_beta",
          handle: "beta",
          displayName: "Beta",
          role: "specialist",
          runtimeKind: "nous_bot",
          model: "claude-opus-4-6",
        },
        { nowMs: 1003 },
      ).state;

      orch.saveCollabRoomState(state);

      // Lookup by privateSessionId works
      const lookup = orch.findCollabRoomMemberByPrivateSessionId(laneSess.id);
      expect(lookup?.roomId).toBe("room_council_1");
      expect(lookup?.member.handle).toBe("alpha");

      // Duplicate handle rejected fail-closed
      expect(() =>
        orch.upsertCollabRoomMember({
          memberId: "m_dup",
          roomId: "room_council_1",
          handle: "alpha",
          displayName: "Dup",
          role: "bot",
          runtimeKind: "nous_bot",
          workspaceMode: "inherit",
          channels: ["main"],
          state: "idle",
          lastReadSeq: 0,
          lastPostSeq: 0,
          lastActivityAt: 1004,
        }),
      ).toThrow(GuardrailError);

      // Blind round -> hidden posts -> reveal
      state = advanceCouncilStage(
        state,
        { action: "start_blind", roundId: "r1", participantHandles: ["alpha", "beta"] },
        { nowMs: 1100 },
      ).state;

      state = submitBoardPost(
        state,
        { authorId: "m_alpha", kind: "finding", content: "Proposal A: SQLite WAL" },
        { nowMs: 1110 },
      ).state;

      state = submitBoardPost(
        state,
        { authorId: "m_beta", kind: "finding", content: "Proposal B: Embedded DuckDB" },
        { nowMs: 1120 },
      ).state;

      orch.saveCollabRoomState(state);

      // Unrevealed posts hidden from non-author viewers
      const visibleToAlpha = orch.listCollabRoomPosts("room_council_1", {
        viewerMemberId: "m_alpha",
      });
      expect(visibleToAlpha.map((p) => p.authorHandle)).toEqual(["alpha"]);

      // Build incremental delta and persist read cursor
      const deltaBeforeReveal = buildMemberContextDelta(
        orch.getCollabRoomState("room_council_1")!,
        "m_alpha",
        { markRead: true },
      );
      expect(deltaBeforeReveal.hasUnrevealedBlindPosts).toBe(true);
      expect(deltaBeforeReveal.posts).toHaveLength(0);
      orch.updateCollabRoomMemberReadCursor(
        "room_council_1",
        "m_alpha",
        deltaBeforeReveal.nextReadSeq,
        deltaBeforeReveal.goalRevision,
      );

      // Reveal blind posts transactionally
      const revealRes = orch.revealCollabRoomBlindPosts("room_council_1", "r1", "critique", 1200);
      expect(revealRes.revealedSeqs).toEqual([1, 2]);
      expect(revealRes.room.councilStage).toBe("critique");

      // After reveal, Alpha's delta includes Beta's newly revealed post #2 without losing it!
      const hydrated = orch.getCollabRoomState("room_council_1")!;
      const deltaAfterReveal = buildMemberContextDelta(hydrated, "m_alpha", { markRead: true });
      expect(deltaAfterReveal.posts.map((p) => p.seq)).toEqual([2]);
      expect(deltaAfterReveal.goalChanged).toBe(false);

      // Goal & Task DAG persistence + executionRef lookup
      let nextState = updateGoal(
        hydrated,
        {
          title: "Local Storage Decision",
          appendDecision: {
            id: "dec-1",
            summary: "Adopt SQLite WAL",
            decidedBy: "owner",
          },
        },
        { nowMs: 1300 },
      ).state;

      nextState = upsertRoomTask(
        nextState,
        {
          taskId: "t1",
          title: "Write v52 migration",
          assigneeHandle: "alpha",
          dependsOn: [],
          status: "running",
          executionRef: { sessionId: "sess_exec_1", worktreeBranch: "feat/v52" },
        },
        { nowMs: 1310 },
      ).state;

      orch.saveCollabRoomState(nextState);

      const taskLookup = orch.findCollabRoomTaskByExecutionSessionId("sess_exec_1");
      expect(taskLookup?.roomId).toBe("room_council_1");
      expect(taskLookup?.task.taskId).toBe("t1");

      const rooms = orch.listCollabRooms({ kind: "council" });
      expect(rooms).toHaveLength(1);
      expect(rooms[0]!.memberCount).toBe(3);
      expect(rooms[0]!.postCount).toBe(2);
      expect(rooms[0]!.openTaskCount).toBe(1);

      // Remove member cleanly
      const removed = orch.removeCollabRoomMember("room_council_1", "m_beta");
      expect(removed?.handle).toBe("beta");
      expect(orch.listCollabRoomMembers("room_council_1")).toHaveLength(2);
    } finally {
      db.close();
    }
  });
});
