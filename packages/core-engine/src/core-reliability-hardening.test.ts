import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CoreDatabase, SCHEMA_VERSION } from "./database.js";
import { CoreEventBus } from "./event-bus.js";
import { applyMigrationV30 } from "./migrations/v30-subagent-event-index.js";
import { applyMigrationV43 } from "./migrations/v43-knowledge-v2-reflection-attribution.js";
import {
  CoreOrchestrator,
  GuardrailError,
  normalizeComparableWorkspacePath,
} from "./orchestrator.js";
import { OrchestratorContext } from "./orchestrator/context.js";
import { CostBudgetService } from "./orchestrator/cost-budgets.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createMemoryFixture() {
  const coreDb = new CoreDatabase(":memory:");
  const bus = new CoreEventBus();
  const orch = new CoreOrchestrator(coreDb, bus);
  orch.upsertNode({
    id: "node-linux",
    name: "Linux Node",
    platform: "linux",
    arch: "x64",
    publicKey: "pub-linux",
    capabilities: {
      acpProviders: ["codex-acp"],
      herdrCore: false,
      agentBrowser: false,
      osSandbox: "none",
      cow: "none",
    },
    status: "online",
  });
  const bot = orch.createBot({
    name: "CoreTestBot",
    defaultNodeId: "node-linux",
    defaultProvider: "codex-acp",
    defaultModel: "gpt-5.4",
    homeDir: "/tmp/core-test-bot",
    tokenBudgetPerRoot: 0,
  });
  return { coreDb, bus, orch, bot };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("core-engine reliability hardening", () => {
  describe("1. SQLite migration gating, v30 scan elimination, and v43 direct migration coverage", () => {
    it("skips gated migrations and performs zero session_events backfill scan when reopening an already-v46 DB", () => {
      const dir = createTempDir("nous-v46-reopen-");
      const dbPath = join(dir, "hub.sqlite");

      const db1 = new CoreDatabase(dbPath);
      const orch1 = new CoreOrchestrator(db1, new CoreEventBus());
      orch1.upsertNode({
        id: "node-1",
        name: "Node 1",
        platform: "linux",
        arch: "x64",
        publicKey: "pk-1",
        capabilities: {
          acpProviders: ["codex-acp"],
          herdrCore: false,
          agentBrowser: false,
          osSandbox: "none",
          cow: "none",
        },
        status: "online",
      });
      const bot = orch1.createBot({
        name: "BootBot",
        defaultNodeId: "node-1",
        defaultProvider: "codex-acp",
        defaultModel: "gpt-5.4",
        homeDir: dir,
      });
      const sess = orch1.createSession({ botId: bot.id, title: "Boot Check" });

      // Insert a sentinel row with subagent_id=NULL and subagentId in payload_json.
      // If v30 backfill erroneously re-ran on reopen at v46, this row would be scanned and updated.
      db1.db
        .prepare(
          `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, created_at, subagent_id)
           VALUES ('ev_sentinel_v46', ?, 1, 1, 'thinking', ?, ?, NULL)`,
        )
        .run(
          sess.id,
          JSON.stringify({ text: "sentinel: colon", subagentId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" }),
          Date.now(),
        );
      db1.close();

      const preparedSqls: string[] = [];
      const origPrepare = DatabaseSync.prototype.prepare;
      vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
        this: DatabaseSync,
        sql: string,
      ) {
        preparedSqls.push(sql);
        return origPrepare.call(this, sql);
      });

      const db2 = new CoreDatabase(dbPath);
      try {
        // Zero v30 session_events backfill scan occurred during reopen
        const subagentBackfillQueries = preparedSqls.filter(
          (sql) => sql.includes("FROM session_events") && sql.includes("subagent_id IS NULL"),
        );
        expect(subagentBackfillQueries).toEqual([]);

        // Sentinel row remains untouched
        const sentinel = db2.db
          .prepare("SELECT subagent_id FROM session_events WHERE event_id = 'ev_sentinel_v46'")
          .get() as { subagent_id: string | null };
        expect(sentinel.subagent_id).toBeNull();

        // Direct call to applyMigrationV30 on an already-v46 DB is also a zero-scan no-op
        preparedSqls.length = 0;
        const directRes = applyMigrationV30(db2.db);
        expect(directRes).toEqual({ addedSubagentIdColumn: false, backfilledRows: 0 });
        expect(
          preparedSqls.filter((sql) => sql.includes("FROM session_events") && sql.includes("subagent_id IS NULL")),
        ).toEqual([]);
      } finally {
        db2.close();
      }
    });

    it("upgrades v29 -> v46 cleanly, backfills subagent rows, and avoids parsing unrelated colon-containing JSON rows", () => {
      const dir = createTempDir("nous-v29-upgrade-");
      const dbPath = join(dir, "hub.sqlite");

      // Seed a database and downgrade session_events to pre-v30 (without subagent_id column) at schema_version=29
      const seed = new CoreDatabase(dbPath);
      const orch = new CoreOrchestrator(seed, new CoreEventBus());
      orch.upsertNode({
        id: "node-v29",
        name: "Node V29",
        platform: "linux",
        arch: "x64",
        publicKey: "pk-v29",
        capabilities: {
          acpProviders: ["codex-acp"],
          herdrCore: false,
          agentBrowser: false,
          osSandbox: "none",
          cow: "none",
        },
        status: "online",
      });
      const bot = orch.createBot({
        name: "V29Bot",
        defaultNodeId: "node-v29",
        defaultProvider: "codex-acp",
        defaultModel: "gpt-5.4",
        homeDir: dir,
      });
      const sess = orch.createSession({ botId: bot.id, title: "V29 Upgrade" });

      seed.db.exec("PRAGMA foreign_keys = OFF;");
      seed.db.exec(`
        DROP INDEX IF EXISTS idx_session_events_session_subagent;
        CREATE TABLE session_events_v29 (
          seq          INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id     TEXT NOT NULL UNIQUE,
          session_id   TEXT NOT NULL REFERENCES sessions(id),
          turn_index   INTEGER NOT NULL,
          generation   INTEGER NOT NULL,
          kind         TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          duration_ms  INTEGER,
          superseded   INTEGER NOT NULL DEFAULT 0,
          created_at   INTEGER NOT NULL,
          run_id       TEXT,
          node_seq     INTEGER
        );
        DROP TABLE session_events;
        ALTER TABLE session_events_v29 RENAME TO session_events;
      `);

      const now = Date.now();
      const ins = seed.db.prepare(
        `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, created_at)
         VALUES (?, ?, 1, 1, ?, ?, ?)`,
      );
      const subId = "12345678-1234-4123-8123-123456789abc";
      const subIdSnake = "87654321-4321-4321-8321-cba987654321";

      // 30 ordinary thinking/tool_call rows that all contain JSON colons (":") but NO subagent keys
      for (let i = 0; i < 30; i += 1) {
        ins.run(
          `ev_plain_think_${i}`,
          sess.id,
          "thinking",
          JSON.stringify({ text: `Step ${i}: checking https://example.com:8080/path` }),
          now - 5_000 + i,
        );
        ins.run(
          `ev_plain_tool_${i}`,
          sess.id,
          "tool_call",
          JSON.stringify({ callId: `call_plain_${i}`, name: "read_file", input: { Path: `/repo/a:b/${i}.ts` } }),
          now - 4_000 + i,
        );
      }
      // Malformed JSON row should never throw during json_extract
      ins.run("ev_malformed_json", sess.id, "tool_call", "{malformed:callId:broken", now - 3_500);
      // Actual legacy subagent rows
      ins.run(
        "ev_sub_prefixed_call",
        sess.id,
        "tool_call",
        JSON.stringify({ callId: `${subId}:read_0`, name: "read_file", input: { Path: "/repo/a.ts" } }),
        now - 3_000,
      );
      ins.run(
        "ev_sub_prefixed_res",
        sess.id,
        "tool_result",
        JSON.stringify({ callId: `${subId}:read_0`, output: "ok", isError: false }),
        now - 2_900,
      );
      ins.run(
        "ev_sub_thinking_camel",
        sess.id,
        "thinking",
        JSON.stringify({ text: "subagent reasoning", subagentId: subId }),
        now - 2_800,
      );
      ins.run(
        "ev_sub_thinking_snake",
        sess.id,
        "thinking",
        JSON.stringify({ text: "snake case subagent", subagent_id: subIdSnake }),
        now - 2_700,
      );

      seed.db
        .prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('schema_version', '29')")
        .run();
      seed.close();

      // Track JSON.parse calls during v29 -> v46 upgrade: unrelated colon rows must NOT be parsed
      const parseSpy = vi.spyOn(JSON, "parse");
      const upgraded = new CoreDatabase(dbPath);
      try {
        const ver = upgraded.db
          .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
          .get() as { value: string };
        expect(ver.value).toBe(String(SCHEMA_VERSION));

        // Verify the 4 subagent rows were backfilled while all 60 plain + 1 malformed rows stayed NULL
        const backfilled = upgraded.db
          .prepare(
            "SELECT event_id, subagent_id FROM session_events WHERE subagent_id IS NOT NULL ORDER BY event_id",
          )
          .all() as Array<{ event_id: string; subagent_id: string }>;
        expect(backfilled).toEqual([
          { event_id: "ev_sub_prefixed_call", subagent_id: subId },
          { event_id: "ev_sub_prefixed_res", subagent_id: subId },
          { event_id: "ev_sub_thinking_camel", subagent_id: subId },
          { event_id: "ev_sub_thinking_snake", subagent_id: subIdSnake },
        ]);

        // Unrelated rows were NOT parsed by JSON.parse during migration
        const parsedPlainCount = parseSpy.mock.calls.filter(
          ([arg]) => typeof arg === "string" && arg.includes("example.com:8080"),
        ).length;
        expect(parsedPlainCount).toBe(0);
        expect(upgraded.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      } finally {
        upgraded.close();
      }
    });

    it("applies v43-knowledge-v2-reflection-attribution directly and via v42 -> v46 upgrade with row/trigger preservation", () => {
      // Part A: Standalone direct test on a simulated v42 schema
      const raw = new DatabaseSync(":memory:");
      raw.exec("PRAGMA foreign_keys = ON;");
      raw.exec(`
        CREATE TABLE sync_changelog (
          sync_seq    INTEGER PRIMARY KEY AUTOINCREMENT,
          entity_type TEXT NOT NULL,
          entity_id   TEXT NOT NULL,
          op          TEXT NOT NULL,
          updated_at  INTEGER NOT NULL
        );
        CREATE TABLE skill_drafts (
          id             TEXT PRIMARY KEY,
          kind           TEXT NOT NULL CHECK(kind IN ('skill', 'invariant', 'bot_blueprint')),
          source_session TEXT NOT NULL,
          title          TEXT NOT NULL,
          content_md     TEXT NOT NULL,
          status         TEXT NOT NULL DEFAULT 'proposed' CHECK(status IN ('proposed', 'approved', 'rejected', 'applied')),
          source_kind    TEXT NOT NULL DEFAULT 'manual' CHECK(source_kind IN ('manual', 'explicit_friction', 'trajectory_distill', 'memory_promote')),
          anomaly_id     TEXT,
          created_at     INTEGER NOT NULL,
          reviewed_at    INTEGER
        );
      `);
      raw
        .prepare(
          `INSERT INTO skill_drafts (id, kind, source_session, title, content_md, status, source_kind, anomaly_id, created_at)
           VALUES ('draft_v42', 'skill', 'sess_1', 'Legacy Draft', '# Body', 'proposed', 'memory_promote', 'anom_1', 1000)`,
        )
        .run();

      const first = applyMigrationV43(raw);
      expect(first).toEqual({ rebuiltSkillDrafts: true });

      // Idempotent second run does not rebuild
      const second = applyMigrationV43(raw);
      expect(second).toEqual({ rebuiltSkillDrafts: false });

      // Preserved pre-existing draft with default v43 columns
      const preserved = raw
        .prepare("SELECT id, source_kind, draft_mode, target_skill_name, quality_report_json FROM skill_drafts WHERE id = 'draft_v42'")
        .get() as Record<string, unknown>;
      expect(preserved).toEqual({
        id: "draft_v42",
        source_kind: "memory_promote",
        draft_mode: "new",
        target_skill_name: null,
        quality_report_json: null,
      });

      // Accepts sleep_reflection + quality metadata and fires recreated sync triggers
      raw
        .prepare(
          `INSERT INTO skill_drafts (id, kind, source_session, title, content_md, status, source_kind, draft_mode, target_skill_name, quality_report_json, created_at)
           VALUES ('draft_v43', 'skill', 'sess_2', 'Sleep Draft', '# Sleep', 'proposed', 'sleep_reflection', 'patch', 'git-workflow', '{"passed":true}', 2000)`,
        )
        .run();
      raw
        .prepare("UPDATE skill_drafts SET status = 'approved', reviewed_at = 2500 WHERE id = 'draft_v43'")
        .run();
      raw.prepare("DELETE FROM skill_drafts WHERE id = 'draft_v43'").run();

      const syncOps = raw
        .prepare("SELECT entity_type, entity_id, op FROM sync_changelog ORDER BY sync_seq ASC")
        .all() as Array<{ entity_type: string; entity_id: string; op: string }>;
      expect(syncOps).toEqual([
        { entity_type: "draft", entity_id: "draft_v43", op: "upsert" },
        { entity_type: "draft", entity_id: "draft_v43", op: "upsert" },
        { entity_type: "draft", entity_id: "draft_v43", op: "delete" },
      ]);

      // Reflection runs + attribution events tables & indexes exist and enforce CHECK constraints
      raw
        .prepare(
          `INSERT INTO knowledge_reflection_runs (id, trigger_reason, window_start, window_end, status, clusters_found, drafts_proposed, duration_ms, created_at)
           VALUES ('refl_1', 'manual', 1000, 2000, 'succeeded', 2, 1, 45, 2000)`,
        )
        .run();
      raw
        .prepare(
          `INSERT INTO knowledge_attribution_events (id, session_id, turn_index, bot_id, item_kind, item_key, injection_mode, helped, created_at)
           VALUES ('attr_1', 'sess_2', 1, 'bot_1', 'skill', 'git-workflow', 'skill_load', 1, 2000)`,
        )
        .run();
      expect(() =>
        raw
          .prepare(
            `INSERT INTO knowledge_reflection_runs (id, trigger_reason, window_start, window_end, status, created_at)
             VALUES ('refl_bad', 'manual', 1000, 2000, 'invalid_status', 2000)`,
          )
          .run(),
      ).toThrow();
      expect(raw.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      raw.close();

      // Part B: Full CoreDatabase v42 -> v46 file-backed upgrade
      const dir = createTempDir("nous-v42-upgrade-");
      const dbPath = join(dir, "hub.sqlite");
      const seed = new CoreDatabase(dbPath);
      seed.db.exec(`
        DROP TABLE IF EXISTS knowledge_reflection_runs;
        DROP TABLE IF EXISTS knowledge_attribution_events;
        DROP TABLE IF EXISTS provider_quota_snapshots;
        DROP TABLE IF EXISTS skill_drafts;
        CREATE TABLE skill_drafts (
          id             TEXT PRIMARY KEY,
          kind           TEXT NOT NULL CHECK(kind IN ('skill', 'invariant', 'bot_blueprint')),
          source_session TEXT NOT NULL,
          title          TEXT NOT NULL,
          content_md     TEXT NOT NULL,
          status         TEXT NOT NULL DEFAULT 'proposed' CHECK(status IN ('proposed', 'approved', 'rejected', 'applied')),
          source_kind    TEXT NOT NULL DEFAULT 'manual' CHECK(source_kind IN ('manual', 'explicit_friction', 'trajectory_distill', 'memory_promote')),
          anomaly_id     TEXT,
          created_at     INTEGER NOT NULL,
          reviewed_at    INTEGER
        );
      `);
      seed.db
        .prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('schema_version', '42')")
        .run();
      seed.close();

      const upgraded = new CoreDatabase(dbPath);
      try {
        const ver = upgraded.db
          .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
          .get() as { value: string };
        expect(ver.value).toBe(String(SCHEMA_VERSION));
        const tables = (
          upgraded.db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all() as Array<{ name: string }>
        ).map((r) => r.name);
        expect(tables).toContain("knowledge_reflection_runs");
        expect(tables).toContain("knowledge_attribution_events");
        expect(tables).toContain("provider_quota_snapshots");
        expect(upgraded.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      } finally {
        upgraded.close();
      }
    });
  });

  describe("2. Cross-machine OS workspace path comparison (zero process.platform leakage)", () => {
    it("normalizes workspace paths strictly by target execution node platform", () => {
      // Linux preserves case
      expect(normalizeComparableWorkspacePath("/srv/Work/Repo/", "linux")).toBe("/srv/Work/Repo");
      expect(normalizeComparableWorkspacePath("/srv/work/repo", "linux")).not.toBe(
        normalizeComparableWorkspacePath("/srv/Work/Repo", "linux"),
      );

      // macOS case-folds
      expect(normalizeComparableWorkspacePath("/Users/Dev/Repo/", "darwin")).toBe("/users/dev/repo");
      expect(normalizeComparableWorkspacePath("/users/dev/repo", "darwin")).toBe(
        normalizeComparableWorkspacePath("/Users/Dev/Repo/", "darwin"),
      );

      // Windows normalizes backslashes and case-folds
      expect(normalizeComparableWorkspacePath("C:\\Users\\Dev\\Repo\\", "win32")).toBe(
        "c:/users/dev/repo",
      );
      expect(normalizeComparableWorkspacePath("c:/users/dev/repo", "win32")).toBe(
        normalizeComparableWorkspacePath("C:\\Users\\Dev\\Repo", "win32"),
      );

      // Unknown / omitted platform preserves case (never falls back to Hub process.platform)
      expect(normalizeComparableWorkspacePath("/Data/MixedCase/", undefined)).toBe("/Data/MixedCase");
      expect(normalizeComparableWorkspacePath("/Data/MixedCase/", "freebsd")).toBe("/Data/MixedCase");
    });

    it("uses the execution node's platform for sidechat workspace sharing and checkpointing across Linux/Darwin/Win32 nodes", () => {
      const coreDb = new CoreDatabase(":memory:");
      const orch = new CoreOrchestrator(coreDb, new CoreEventBus());

      const nodes = [
        { id: "node-linux", platform: "linux" as const, parentPath: "/srv/Work/Repo", sidePath: "/srv/work/repo", expectedShared: false },
        { id: "node-darwin", platform: "darwin" as const, parentPath: "/Users/Dev/Repo", sidePath: "/users/dev/repo/", expectedShared: true },
        { id: "node-win32", platform: "win32" as const, parentPath: "C:\\Users\\Dev\\Repo", sidePath: "c:/users/dev/repo/", expectedShared: true },
      ];

      for (const spec of nodes) {
        orch.upsertNode({
          id: spec.id,
          name: `Node ${spec.platform}`,
          platform: spec.platform,
          arch: "x64",
          publicKey: `pk-${spec.platform}`,
          capabilities: {
            acpProviders: ["codex-acp"],
            herdrCore: false,
            agentBrowser: false,
            osSandbox: "none",
            cow: "none",
          },
          status: "online",
        });
        const bot = orch.createBot({
          name: `Bot-${spec.platform}`,
          defaultNodeId: spec.id,
          defaultProvider: "codex-acp",
          defaultModel: "gpt-5.4",
          permissionMode: "auto_edit",
          homeDir: spec.parentPath,
          tokenBudgetPerRoot: 0,
        });
        const parent = orch.createSession({
          botId: bot.id,
          nodeId: spec.id,
          worktreePath: spec.parentPath,
          title: `Parent ${spec.platform}`,
        });
        const side = orch.createSidechatSession({
          parentSessionId: parent.id,
          title: `Side ${spec.platform}`,
          permissionMode: "auto_edit",
        });
        // Bind sidechat to the differently-cased path on the same node
        coreDb.db
          .prepare("UPDATE sessions SET worktree_path = ? WHERE id = ?")
          .run(spec.sidePath, side.id);

        const summary = orch.toSidechatSummary(orch.listSidechats(parent.id)[0]!);
        expect(summary.sharesParentWorkspace).toBe(spec.expectedShared);

        // Verify TurnService `done` checkpoint decision matches execution node's platform too
        const turn = orch.submitTurn({
          callerId: "test",
          requestId: `req-side-${spec.platform}`,
          sessionId: side.id,
          userPrompt: "Quick check",
        });
        orch.ingestTurnEvent({
          sessionId: side.id,
          runId: turn.runId,
          generation: turn.generation,
          worktreePath: spec.sidePath,
          event: { type: "done", finalText: "Done" },
        });
        const afterDone = orch.getSession(side.id)!;
        // Distinct path on Linux -> checkpointing; same case-folded path on Darwin/Win32 -> skips shared checkpoint (idle)
        expect(afterDone.status).toBe(spec.expectedShared ? "idle" : "checkpointing");
      }

      coreDb.close();
    });
  });

  describe("3. Atomic resolveApproval with pending & ownership verification", () => {
    it("rejects duplicate, mismatched-session, unknown, superseded, and stale-generation resolutions without duplicate events or outbox rows", () => {
      const { coreDb, orch, bot } = createMemoryFixture();
      const sessA = orch.createSession({ botId: bot.id, title: "Session A" });
      const sessB = orch.createSession({ botId: bot.id, title: "Session B" });

      const turnA = orch.submitTurn({
        callerId: "test",
        requestId: "appr-turn-a",
        sessionId: sessA.id,
        userPrompt: "Deploy service",
      });
      expect(
        orch.recordApprovalRequest({
          approvalId: "appr_atomic_1",
          sessionId: sessA.id,
          runId: turnA.runId,
          generation: turnA.generation,
          source: "acp_permission_request",
          level: "L2",
          toolName: "bash",
          summary: "Run deploy",
          createdAt: Date.now(),
        }),
      ).toBe(true);

      // 1. Mismatched session MUST be rejected and leave sessA's approval pending
      let mismatchErr: unknown;
      try {
        orch.resolveApproval({
          approvalId: "appr_atomic_1",
          sessionId: sessB.id,
          decision: "allow_once",
          resolvedBy: "owner",
          dispatchToNode: true,
        });
      } catch (err) {
        mismatchErr = err;
      }
      expect(mismatchErr).toBeInstanceOf(GuardrailError);
      expect((mismatchErr as GuardrailError).code).toBe("APPROVAL_SESSION_MISMATCH");
      expect(orch.listPendingApprovals()).toHaveLength(1);
      expect(
        coreDb.db
          .prepare("SELECT COUNT(*) AS c FROM session_events WHERE kind = 'approval_res'")
          .get(),
      ).toEqual({ c: 0 });
      expect(
        coreDb.db
          .prepare("SELECT COUNT(*) AS c FROM outbox_effects WHERE effect_type = 'policy.approval_resolve'")
          .get(),
      ).toEqual({ c: 0 });

      // 2. Unknown approvalId MUST be rejected
      expect(() =>
        orch.resolveApproval({
          approvalId: "appr_does_not_exist",
          sessionId: sessA.id,
          decision: "allow_once",
          resolvedBy: "owner",
        }),
      ).toThrowError(/Unknown approval request/);

      // 3. First valid resolution succeeds and writes exactly 1 approval_res + 1 outbox row
      const res = orch.resolveApproval({
        approvalId: "appr_atomic_1",
        sessionId: sessA.id,
        decision: "allow_once",
        resolvedBy: "owner",
        dispatchToNode: true,
      });
      expect(res).toEqual({ generation: turnA.generation, nodeId: "node-linux" });
      expect(orch.listPendingApprovals()).toHaveLength(0);

      // 4. Duplicate resolution MUST throw APPROVAL_ALREADY_RESOLVED without emitting duplicates
      let dupErr: unknown;
      try {
        orch.resolveApproval({
          approvalId: "appr_atomic_1",
          sessionId: sessA.id,
          decision: "reject",
          resolvedBy: "owner",
          dispatchToNode: true,
        });
      } catch (err) {
        dupErr = err;
      }
      expect(dupErr).toBeInstanceOf(GuardrailError);
      expect((dupErr as GuardrailError).code).toBe("APPROVAL_ALREADY_RESOLVED");
      expect(
        coreDb.db
          .prepare("SELECT COUNT(*) AS c FROM session_events WHERE session_id = ? AND kind = 'approval_res'")
          .get(sessA.id),
      ).toEqual({ c: 1 });
      expect(
        coreDb.db
          .prepare(
            "SELECT COUNT(*) AS c FROM outbox_effects WHERE session_id = ? AND effect_type = 'policy.approval_resolve'",
          )
          .get(sessA.id),
      ).toEqual({ c: 1 });

      // 5. Cancelled/superseded approval cannot be resolved
      orch.recordApprovalRequest({
        approvalId: "appr_atomic_2",
        sessionId: sessA.id,
        runId: turnA.runId,
        generation: turnA.generation,
        source: "acp_permission_request",
        level: "L2",
        toolName: "bash",
        summary: "Run second command",
        createdAt: Date.now(),
      });
      orch.cancelSessionTree(sessA.id, "user_cancelled");
      expect(() =>
        orch.resolveApproval({
          approvalId: "appr_atomic_2",
          sessionId: sessA.id,
          decision: "allow_once",
          resolvedBy: "owner",
        }),
      ).toThrowError(/is not pending/);

      // 6. Stale generation pending row (e.g., race where generation bumped) is rejected atomically
      const turnB = orch.submitTurn({
        callerId: "test",
        requestId: "appr-turn-b",
        sessionId: sessB.id,
        userPrompt: "Run stale test",
      });
      orch.recordApprovalRequest({
        approvalId: "appr_stale_gen",
        sessionId: sessB.id,
        runId: turnB.runId,
        generation: turnB.generation,
        source: "acp_permission_request",
        level: "L2",
        toolName: "bash",
        summary: "Stale check",
        createdAt: Date.now(),
      });
      coreDb.db
        .prepare("UPDATE sessions SET generation = generation + 1 WHERE id = ?")
        .run(sessB.id);
      let staleErr: unknown;
      try {
        orch.resolveApproval({
          approvalId: "appr_stale_gen",
          sessionId: sessB.id,
          decision: "allow_once",
          resolvedBy: "owner",
        });
      } catch (err) {
        staleErr = err;
      }
      expect(staleErr).toBeInstanceOf(GuardrailError);
      expect((staleErr as GuardrailError).code).toBe("APPROVAL_STALE_GENERATION");
      expect(
        coreDb.db
          .prepare("SELECT COUNT(*) AS c FROM session_events WHERE session_id = ? AND kind = 'approval_res'")
          .get(sessB.id),
      ).toEqual({ c: 0 });

      coreDb.close();
    });
  });

  describe("4. Nested SAVEPOINT transaction safety in CoreDatabase.transaction()", () => {
    it("supports nested commit, partial rollback caught by outer tx, and outer rollback unwinding committed savepoints", () => {
      const coreDb = new CoreDatabase(":memory:");
      coreDb.db.exec("CREATE TABLE tx_probe (id TEXT PRIMARY KEY);");
      const ins = coreDb.db.prepare("INSERT INTO tx_probe (id) VALUES (?)");
      const readAll = () =>
        (coreDb.db.prepare("SELECT id FROM tx_probe ORDER BY id ASC").all() as Array<{ id: string }>).map(
          (r) => r.id,
        );

      // 1. Nested commit persists both outer and inner rows
      coreDb.transaction(() => {
        ins.run("a_outer");
        coreDb.transaction(() => {
          ins.run("b_inner");
        });
      });
      expect(readAll()).toEqual(["a_outer", "b_inner"]);

      // 2. Inner rollback caught by outer performs partial rollback only on inner work
      coreDb.transaction(() => {
        ins.run("c_outer_before");
        expect(() =>
          coreDb.transaction(() => {
            ins.run("d_inner_reverted");
            // 3-level nested commit inside rolled-back inner savepoint is also reverted!
            coreDb.transaction(() => {
              ins.run("e_deep_reverted");
            });
            throw new Error("inner boom");
          }),
        ).toThrow("inner boom");
        ins.run("f_outer_after");
      });
      expect(readAll()).toEqual(["a_outer", "b_inner", "c_outer_before", "f_outer_after"]);

      // 3. Outer rollback unwinds inner committed savepoints too
      expect(() =>
        coreDb.transaction(() => {
          ins.run("g_outer_unwound");
          coreDb.transaction(() => {
            ins.run("h_inner_committed_then_unwound");
          });
          throw new Error("outer boom");
        }),
      ).toThrow("outer boom");
      expect(readAll()).toEqual(["a_outer", "b_inner", "c_outer_before", "f_outer_after"]);

      // 4. Subsequent top-level transaction works cleanly (depth reset to 0)
      coreDb.transaction(() => {
        ins.run("z_after_recovery");
      });
      expect(readAll()).toEqual([
        "a_outer",
        "b_inner",
        "c_outer_before",
        "f_outer_after",
        "z_after_recovery",
      ]);

      coreDb.close();
    });
  });

  describe("5. N+1-free node queries, mutatingToolCallsByRun cleanup, and alertedWindowKeys pruning", () => {
    it("fetches listNodes and listOfflineNodesForInbox in a single SQL query without N+1 lookups", () => {
      const coreDb = new CoreDatabase(":memory:");
      const orch = new CoreOrchestrator(coreDb, new CoreEventBus());

      for (let i = 1; i <= 5; i += 1) {
        orch.upsertNode({
          id: `node-${i}`,
          name: `Node ${i}`,
          platform: i % 2 === 0 ? "darwin" : "linux",
          arch: "arm64",
          publicKey: `pk-${i}`,
          capabilities: {
            acpProviders: ["codex-acp"],
            herdrCore: false,
            agentBrowser: false,
            osSandbox: "none",
            cow: "none",
          },
          allowedRoots: [`/root/${i}`],
          readOnlyRoots: [`/ro/${i}`],
          status: i <= 3 ? "online" : "offline",
          memoryTotalMb: 16384 * i,
        });
      }
      orch.dismissOfflineNode("node-5");

      const prepareSpy = vi.spyOn(coreDb.db, "prepare");

      const allNodes = orch.listNodes();
      expect(prepareSpy).toHaveBeenCalledTimes(1);
      expect(allNodes).toHaveLength(5);
      expect(allNodes[0]).toMatchObject({
        id: "node-1",
        readOnlyRoots: ["/ro/1"],
        memoryTotalMb: 16384,
      });

      prepareSpy.mockClear();
      const offlineInbox = orch.listOfflineNodesForInbox();
      expect(prepareSpy).toHaveBeenCalledTimes(1);
      expect(offlineInbox.map((n) => n.id)).toEqual(["node-4"]);
      expect(offlineInbox[0]!.readOnlyRoots).toEqual(["/ro/4"]);

      coreDb.close();
    });

    it("cleans mutatingToolCallsByRun on cancelSessionTree, prepareRollback, reconcileNodeRuns, markOutboxFailed, and deleteSession", () => {
      const { coreDb, orch, bot } = createMemoryFixture();

      const startMutatingRun = (reqId: string) => {
        const sess = orch.createSession({ botId: bot.id, title: `Mut ${reqId}` });
        const turn = orch.submitTurn({
          callerId: "test",
          requestId: reqId,
          sessionId: sess.id,
          userPrompt: "Edit a file",
        });
        orch.ingestTurnEvent({
          sessionId: sess.id,
          runId: turn.runId,
          generation: turn.generation,
          event: {
            type: "tool_start",
            callId: `call_${reqId}`,
            name: "write_file",
            input: { path: "/tmp/x.ts", content: "1" },
          },
        });
        expect(orch.getRunMutatingToolCallCount(turn.runId)).toBe(1);
        return { sess, turn };
      };

      // 1. cancelSessionTree
      const rCancel = startMutatingRun("cancel");
      orch.cancelSessionTree(rCancel.sess.id, "user_cancelled");
      expect(orch.getRunMutatingToolCallCount(rCancel.turn.runId)).toBe(0);

      // 2. prepareRollback
      const rRollback = startMutatingRun("rollback");
      orch.prepareRollback({
        sessionId: rRollback.sess.id,
        targetTurn: 0,
        supportsNativeRollback: false,
      });
      expect(orch.getRunMutatingToolCallCount(rRollback.turn.runId)).toBe(0);

      // 3. reconcileNodeRuns (retiring missing active run)
      const rReconcile = startMutatingRun("reconcile");
      orch.reconcileNodeRuns("node-linux", []);
      expect(orch.getRunMutatingToolCallCount(rReconcile.turn.runId)).toBe(0);

      // 4. markOutboxFailed (non-retryable dead-letter)
      const rOutbox = startMutatingRun("outbox");
      const eff = coreDb.db
        .prepare("SELECT id FROM outbox_effects WHERE run_id = ? AND effect_type = 'node.run_turn'")
        .get(rOutbox.turn.runId) as { id: string };
      orch.markOutboxFailed(eff.id, "node rejected permanently", false);
      expect(orch.getRunMutatingToolCallCount(rOutbox.turn.runId)).toBe(0);

      // 5. deleteSession
      const rDelete = startMutatingRun("delete");
      orch.deleteSession(rDelete.sess.id);
      expect(orch.getRunMutatingToolCallCount(rDelete.turn.runId)).toBe(0);

      coreDb.close();
    });

    it("prunes expired UTC day and month keys from CostBudgetService.alertedWindowKeys", () => {
      const coreDb = new CoreDatabase(":memory:");
      const bus = new CoreEventBus();
      const orch = new CoreOrchestrator(coreDb, bus);
      orch.upsertNode({
        id: "node-cost",
        name: "Cost Node",
        platform: "linux",
        arch: "x64",
        publicKey: "pk-cost",
        capabilities: {
          acpProviders: ["codex-acp"],
          herdrCore: false,
          agentBrowser: false,
          osSandbox: "none",
          cow: "none",
        },
        status: "online",
      });
      const bot = orch.createBot({
        name: "BudgetBot",
        defaultNodeId: "node-cost",
        defaultProvider: "codex-acp",
        defaultModel: "gpt-5.4",
        homeDir: "/tmp/budget-bot",
      });
      const sess = orch.createSession({ botId: bot.id, title: "Budget Session" });

      const ctx = new OrchestratorContext(coreDb, bus, {});
      const budgetSvc = new CostBudgetService(ctx, {
        getBot: (id) => orch.getBot(id),
        getBotByNameOrId: (id) => orch.getBotByNameOrId(id),
        getWorkstream: (id) => orch.getWorkstream(id),
      });

      budgetSvc.createCostBudget({
        scopeType: "global",
        window: "daily",
        softWarnUsd: 0.01,
        hardLimitUsd: 100,
        action: "warn",
        enabled: true,
      });
      budgetSvc.createCostBudget({
        scopeType: "global",
        window: "monthly",
        softWarnUsd: 0.01,
        hardLimitUsd: 100,
        action: "warn",
        enabled: true,
      });

      const day1 = Date.UTC(2026, 9, 15, 12, 0, 0); // 2026-10-15
      const day2 = Date.UTC(2026, 9, 16, 12, 0, 0); // 2026-10-16 (same month)
      const nextMonth = Date.UTC(2026, 10, 1, 12, 0, 0); // 2026-11-01 (new month)

      // Seed usage on Day 1 that exceeds $0.01 soft warn
      coreDb.db
        .prepare(
          `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, created_at)
           VALUES ('ev_usage_day1', ?, 1, 1, 'usage', ?, ?)`,
        )
        .run(
          sess.id,
          JSON.stringify({ inputTokens: 50_000, cachedTokens: 0, outputTokens: 10_000 }),
          day1,
        );

      // Day 1: triggers both daily (2026-10-15) and monthly (2026-10) soft alerts
      const evalDay1 = budgetSvc.evaluateTurnBudgets({
        sessionId: sess.id,
        botId: bot.id,
        now: day1,
      });
      expect(evalDay1.triggeredAlerts).toHaveLength(2);
      expect(budgetSvc.getAlertedWindowKeyCount()).toBe(2);

      // Day 2 (no spend on Day 2, still inside 2026-10): expired daily key 2026-10-15 is pruned; monthly key 2026-10 stays deduplicated
      const evalDay2 = budgetSvc.evaluateTurnBudgets({
        sessionId: sess.id,
        botId: bot.id,
        now: day2,
      });
      expect(evalDay2.triggeredAlerts).toHaveLength(0);
      expect(budgetSvc.getAlertedWindowKeyCount()).toBe(1);

      // Next month (2026-11-01, no spend yet): expired monthly key 2026-10 is pruned too -> 0 keys retained
      const evalNextMonth = budgetSvc.evaluateTurnBudgets({
        sessionId: sess.id,
        botId: bot.id,
        now: nextMonth,
      });
      expect(evalNextMonth.triggeredAlerts).toHaveLength(0);
      expect(budgetSvc.getAlertedWindowKeyCount()).toBe(0);

      coreDb.close();
    });
  });
});
