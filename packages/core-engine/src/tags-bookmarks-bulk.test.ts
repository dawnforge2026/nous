import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyMigrationV35,
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  SCHEMA_VERSION,
} from "./index.js";

describe("v35 migration, session tags, turn bookmarks, and safe bulk session operations", () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  function createTempDbPath(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    mkdirSync(dir, { recursive: true });
    dirs.push(dir);
    return join(dir, "core.sqlite");
  }

  function seedBasicCluster(orch: CoreOrchestrator) {
    orch.upsertNode({
      id: "node-1",
      name: "Test Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub_test",
      status: "online",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: ["/tmp"],
    });
    const bot = orch.createBot({
      id: "bot-alpha",
      name: "Alpha",
      defaultNodeId: "node-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      defaultEffort: "medium",
      permissionPolicy: "L1",
      maxDelegationDepth: 3,
      tokenBudgetPerRoot: 1_000_000,
      homeDir: "/tmp/bot-alpha",
      enabledSkills: [],
      skillPacks: [],
      mcpServers: [],
    });
    return { bot };
  }

  it("applies v35 migration standalone and idempotently and sets SCHEMA_VERSION >= 35", () => {
    const dbPath = createTempDbPath("nous-v35-mig");
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT
      );
    `);
    applyMigrationV35(rawDb);
    applyMigrationV35(rawDb);

    const cols = rawDb.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>;
    expect(cols.some((c) => c.name === "tags_json")).toBe(true);
    const tables = rawDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'turn_bookmarks'")
      .all() as Array<{ name: string }>;
    expect(tables).toHaveLength(1);
    rawDb.close();

    const fullPath = createTempDbPath("nous-v35-full");
    const coreDb = new CoreDatabase(fullPath);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(35);
    const ver = coreDb.db
      .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
      .get() as { value: string };
    expect(Number(ver.value)).toBe(SCHEMA_VERSION);
    const fkErrors = coreDb.db.prepare("PRAGMA foreign_key_check").all();
    expect(fkErrors).toHaveLength(0);
    coreDb.close();
  });

  it("normalizes, deduplicates, and caps session tags (16 max, 32 chars each)", () => {
    const coreDb = new CoreDatabase(createTempDbPath("nous-tags"));
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());
    const { bot } = seedBasicCluster(orch);

    const sess = orch.createSession({ botId: bot.id, title: "Release QA" });
    expect(sess.tags).toEqual([]);

    const noisyTags = [
      "  Release  Candidate ",
      "release-candidate",
      "BUGFIX",
      "",
      "   ",
      "a".repeat(50),
      ...Array.from({ length: 20 }, (_, i) => `tag-${i}`),
    ];
    const updated = orch.updateSession(sess.id, { tags: noisyTags });
    expect(updated).not.toBeNull();
    expect(updated!.tags.length).toBe(16);
    expect(updated!.tags[0]).toBe("release-candidate");
    expect(updated!.tags[1]).toBe("bugfix");
    expect(updated!.tags[2]).toBe("a".repeat(32));

    const fetched = orch.getSession(sess.id);
    expect(fetched?.tags).toEqual(updated!.tags);
    coreDb.close();
  });

  it("supports turn bookmark CRUD, unique (session_id, turn_index) upsert, global search, and cleanup on session delete", () => {
    const coreDb = new CoreDatabase(createTempDbPath("nous-bmk"));
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());
    const { bot } = seedBasicCluster(orch);

    const sess = orch.createSession({ botId: bot.id, title: "Architecture Discussion" });
    const created = orch.upsertTurnBookmark({
      sessionId: sess.id,
      turnIndex: 3,
      note: "Agreed on SQLite WAL checkpoint strategy",
    });
    expect(created.sessionId).toBe(sess.id);
    expect(created.turnIndex).toBe(3);
    expect(created.note).toBe("Agreed on SQLite WAL checkpoint strategy");

    // Upsert same (sessionId, turnIndex) preserves ID and updates note
    const updated = orch.upsertTurnBookmark({
      sessionId: sess.id,
      turnIndex: 3,
      note: "Updated WAL checkpoint milestone",
    });
    expect(updated.id).toBe(created.id);
    expect(updated.note).toBe("Updated WAL checkpoint milestone");

    const listed = orch.listTurnBookmarks({ sessionId: sess.id });
    expect(listed).toHaveLength(1);
    expect(listed[0]!.note).toBe("Updated WAL checkpoint milestone");

    const searchHits = orch.searchGlobal("WAL checkpoint", { types: ["bookmarks"] });
    expect(searchHits).toHaveLength(1);
    expect(searchHits[0]!.type).toBe("bookmark");
    expect(searchHits[0]!.sessionId).toBe(sess.id);
    expect(searchHits[0]!.turnIndex).toBe(3);

    // Delete single bookmark
    expect(orch.deleteTurnBookmark({ sessionId: sess.id, turnIndex: 3 })).toEqual({ deleted: true });
    expect(orch.listTurnBookmarks({ sessionId: sess.id })).toHaveLength(0);

    // Deleting session cleans up remaining bookmarks
    orch.upsertTurnBookmark({ sessionId: sess.id, turnIndex: 5, note: "Cleanup test" });
    expect(orch.listTurnBookmarks({ sessionId: sess.id })).toHaveLength(1);
    orch.deleteSession(sess.id);
    expect(orch.listTurnBookmarks({ sessionId: sess.id })).toHaveLength(0);
    coreDb.close();
  });

  it("bulkOperateSessions skips active running, pending approval, and missing sessions while operating on idle ones", () => {
    const coreDb = new CoreDatabase(createTempDbPath("nous-bulk"));
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());
    const { bot } = seedBasicCluster(orch);

    const idleA = orch.createSession({ botId: bot.id, title: "Idle A" });
    const idleB = orch.createSession({ botId: bot.id, title: "Idle B" });
    const runningSess = orch.createSession({ botId: bot.id, title: "Active Running" });
    const approvalSess = orch.createSession({ botId: bot.id, title: "Pending Approval" });

    // Start a real running turn on runningSess
    orch.submitTurn({
      callerId: "test",
      requestId: "req-run-1",
      sessionId: runningSess.id,
      userPrompt: "Run long build",
      cwd: "/tmp",
    });

    // Seed a pending decision on approvalSess
    orch.createDecisionRequest({
      sessionId: approvalSess.id,
      botId: bot.id,
      title: "Pick staging region",
      question: "Which region?",
      options: [
        { id: "us", label: "US" },
        { id: "eu", label: "EU" },
      ],
    });

    // 1. Bulk add_tag works on all existing sessions (non-destructive) and reports NOT_FOUND cleanly
    const tagRes = orch.bulkOperateSessions({
      sessionIds: [idleA.id, idleB.id, runningSess.id, "sess_missing"],
      action: "add_tag",
      tag: "Sprint 12",
    });
    expect(tagRes.succeededIds).toEqual([idleA.id, idleB.id, runningSess.id]);
    expect(tagRes.skipped).toEqual([{ sessionId: "sess_missing", reason: "NOT_FOUND" }]);
    expect(orch.getSession(idleA.id)?.tags).toContain("sprint-12");

    // 2. Bulk archive skips runningSess (ACTIVE_RUN), approvalSess (PENDING_APPROVAL), and missing (NOT_FOUND)
    const archiveRes = orch.bulkOperateSessions({
      sessionIds: [idleA.id, runningSess.id, approvalSess.id, idleB.id, "sess_missing"],
      action: "archive",
    });
    expect(archiveRes.succeededIds).toEqual([idleA.id, idleB.id]);
    expect(archiveRes.skipped).toEqual([
      { sessionId: runningSess.id, reason: "ACTIVE_RUN" },
      { sessionId: approvalSess.id, reason: "PENDING_APPROVAL" },
      { sessionId: "sess_missing", reason: "NOT_FOUND" },
    ]);
    expect(orch.getSession(idleA.id)?.archived).toBe(true);
    expect(orch.getSession(idleB.id)?.archived).toBe(true);
    expect(orch.getSession(runningSess.id)?.archived).toBe(false);
    expect(orch.getSession(approvalSess.id)?.archived).toBe(false);

    // 3. Bulk unarchive + remove_tag + delete (still skipping active/approval)
    const unarchiveRes = orch.bulkOperateSessions({
      sessionIds: [idleA.id],
      action: "unarchive",
    });
    expect(unarchiveRes.succeededIds).toEqual([idleA.id]);
    expect(orch.getSession(idleA.id)?.archived).toBe(false);

    const rmTagRes = orch.bulkOperateSessions({
      sessionIds: [idleA.id],
      action: "remove_tag",
      tag: "sprint-12",
    });
    expect(rmTagRes.succeededIds).toEqual([idleA.id]);
    expect(orch.getSession(idleA.id)?.tags).toEqual([]);

    const deleteRes = orch.bulkOperateSessions({
      sessionIds: [idleA.id, runningSess.id, approvalSess.id],
      action: "delete",
    });
    expect(deleteRes.succeededIds).toEqual([idleA.id]);
    expect(deleteRes.skipped).toEqual([
      { sessionId: runningSess.id, reason: "ACTIVE_RUN" },
      { sessionId: approvalSess.id, reason: "PENDING_APPROVAL" },
    ]);
    expect(orch.getSession(idleA.id)).toBeNull();
    coreDb.close();
  });
});
