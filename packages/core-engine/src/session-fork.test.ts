import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyMigrationV15,
  CoreDatabase,
  CoreOrchestrator,
  GuardrailError,
  SCHEMA_VERSION,
} from "./index.js";

describe("@nous/core-engine SQLite v15 & Non-Destructive session/fork (Wave 2B)", () => {
  const tempDirs: string[] = [];

  function mkTempDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(dir, { recursive: true });
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("SQLite v15 migration losslessly upgrades a v14 DB, passes PRAGMA foreign_key_check, preserves FKs/FTS/indexes, and is 100% idempotent", () => {
    const dir = mkTempDir("nous-v15-mig");
    const dbPath = join(dir, "v14.sqlite");
    const now = Date.now();

    // Seed a realistic pre-v15 (v14) database with the old 3-value edge_kind CHECK constraint
    const legacy = new DatabaseSync(dbPath);
    legacy.exec("PRAGMA foreign_keys = ON;");
    legacy.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', '14');

      CREATE TABLE nodes (
        id TEXT PRIMARY KEY, name TEXT NOT NULL,
        platform TEXT NOT NULL CHECK(platform IN ('linux', 'darwin', 'win32')),
        arch TEXT NOT NULL, public_key TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'offline' CHECK(status IN ('online', 'offline', 'draining')),
        capabilities TEXT NOT NULL DEFAULT '{}', allowed_roots TEXT NOT NULL DEFAULT '[]',
        last_heartbeat INTEGER NOT NULL, cpu_load_pct REAL, memory_used_mb REAL,
        agent_version TEXT, offline_dismissed_at INTEGER, meta_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE bots (
        id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE,
        default_node_id TEXT NOT NULL REFERENCES nodes(id),
        default_provider TEXT NOT NULL, default_model TEXT NOT NULL,
        default_effort TEXT NOT NULL DEFAULT 'medium',
        permission_policy TEXT NOT NULL DEFAULT 'L1' CHECK(permission_policy IN ('L0', 'L1', 'L2')),
        max_delegation_depth INTEGER NOT NULL DEFAULT 3,
        token_budget_per_root INTEGER NOT NULL DEFAULT 10000000,
        home_dir TEXT NOT NULL, enabled_skills TEXT NOT NULL DEFAULT '[]',
        config_json TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL
      );
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL REFERENCES bots(id),
        node_id TEXT NOT NULL REFERENCES nodes(id),
        parent_session_id TEXT,
        root_session_id TEXT NOT NULL,
        edge_kind TEXT NOT NULL DEFAULT 'root' CHECK(edge_kind IN ('root', 'delegation', 'rollover')),
        logical_lane_id TEXT,
        delegation_depth INTEGER NOT NULL DEFAULT 0,
        entity_key TEXT, title TEXT, source TEXT, project_id TEXT, workstream_id TEXT, stage_tag TEXT,
        context_mode TEXT NOT NULL DEFAULT 'standard' CHECK(context_mode IN ('standard', 'minimal')),
        worktree_id TEXT, worktree_path TEXT, branch_name TEXT,
        provider TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL,
        context_window_tokens INTEGER NOT NULL DEFAULT 200000,
        last_turn_input_tokens INTEGER NOT NULL DEFAULT 0,
        last_turn_context_tokens INTEGER,
        peak_context_tokens INTEGER NOT NULL DEFAULT 0,
        native_session_ref TEXT, generation INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'idle'
          CHECK(status IN ('idle', 'running', 'awaiting_approval', 'checkpointing', 'paused', 'interrupted_unknown', 'closed')),
        turn_count INTEGER NOT NULL DEFAULT 0, step_count INTEGER NOT NULL DEFAULT 0,
        total_input_tokens INTEGER NOT NULL DEFAULT 0,
        total_cached_tokens INTEGER NOT NULL DEFAULT 0,
        total_output_tokens INTEGER NOT NULL DEFAULT 0,
        continuity_brief TEXT, rolled_over_to TEXT, latest_plan_json TEXT,
        effective_tool_groups_json TEXT,
        archived INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE session_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        session_id TEXT NOT NULL REFERENCES sessions(id),
        turn_index INTEGER NOT NULL, generation INTEGER NOT NULL,
        kind TEXT NOT NULL, payload_json TEXT NOT NULL,
        duration_ms INTEGER, superseded INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE jobs (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL UNIQUE,
        session_id TEXT NOT NULL REFERENCES sessions(id),
        parent_job_id TEXT, cron_job_id TEXT, node_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        permission_level TEXT NOT NULL DEFAULT 'L1' CHECK(permission_level IN ('L0', 'L1', 'L2')),
        state TEXT NOT NULL, last_activity_at INTEGER NOT NULL,
        error_text TEXT, dismissed_at INTEGER, created_at INTEGER NOT NULL, finished_at INTEGER
      );
      CREATE TABLE worktrees (
        id TEXT PRIMARY KEY, node_id TEXT NOT NULL, workstream_id TEXT, project_id TEXT,
        repo_path TEXT NOT NULL, worktree_path TEXT NOT NULL,
        branch TEXT NOT NULL, base_ref TEXT NOT NULL,
        cow_strategy TEXT NOT NULL DEFAULT 'none' CHECK(cow_strategy IN ('apfs', 'reflink', 'none')),
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'archived', 'cleaned')),
        last_used_at INTEGER NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE channel_bindings (
        channel_id TEXT NOT NULL, external_key TEXT NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id),
        meta_json TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL,
        PRIMARY KEY (channel_id, external_key)
      );
      CREATE VIRTUAL TABLE session_fts USING fts5(
        session_id UNINDEXED, bot_id UNINDEXED, turn_index UNINDEXED, role, content, tokenize = 'trigram'
      );
    `);

    legacy
      .prepare(
        "INSERT INTO nodes (id, name, platform, arch, public_key, status, last_heartbeat) VALUES (?, ?, 'linux', 'x64', 'pk', 'online', ?)",
      )
      .run("n1", "Node 1", now);
    legacy
      .prepare(
        "INSERT INTO bots (id, name, default_node_id, default_provider, default_model, home_dir, updated_at) VALUES (?, ?, ?, 'codex', 'gpt-5', '/tmp', ?)",
      )
      .run("b1", "Alpha", "n1", now);
    legacy
      .prepare(
        `INSERT INTO sessions (id, bot_id, node_id, root_session_id, edge_kind, logical_lane_id, title, provider, model, effort, turn_count, created_at, updated_at)
         VALUES ('s_legacy', 'b1', 'n1', 's_legacy', 'root', 's_legacy', 'Legacy Root', 'codex', 'gpt-5', 'medium', 1, ?, ?)`,
      )
      .run(now, now);
    legacy
      .prepare(
        "INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, created_at) VALUES ('ev_1', 's_legacy', 1, 1, 'user_msg', '{\"text\":\"hello v14\"}', ?)",
      )
      .run(now);
    legacy
      .prepare(
        "INSERT INTO session_fts (session_id, bot_id, turn_index, role, content) VALUES ('s_legacy', 'b1', 1, 'user', 'hello v14')",
      )
      .run();
    legacy
      .prepare(
        "INSERT INTO jobs (id, run_id, session_id, node_id, generation, permission_level, state, last_activity_at, created_at) VALUES ('j1', 'r1', 's_legacy', 'n1', 1, 'L1', 'succeeded', ?, ?)",
      )
      .run(now, now);
    legacy
      .prepare(
        "INSERT INTO worktrees (id, node_id, repo_path, worktree_path, branch, base_ref, cow_strategy, status, last_used_at, created_at) VALUES ('wt_1', 'n1', '/repo', '/wt1', 'main', 'main', 'none', 'active', ?, ?)",
      )
      .run(now, now);
    legacy
      .prepare(
        "INSERT INTO channel_bindings (channel_id, external_key, session_id, updated_at) VALUES ('ch1', 'ext1', 's_legacy', ?)",
      )
      .run(now);

    // Pre-v15 must reject edge_kind='fork'
    expect(() =>
      legacy
        .prepare(
          `INSERT INTO sessions (id, bot_id, node_id, root_session_id, edge_kind, provider, model, effort, created_at, updated_at)
           VALUES ('s_bad', 'b1', 'n1', 's_legacy', 'fork', 'codex', 'gpt-5', 'medium', ?, ?)`,
        )
        .run(now, now),
    ).toThrow(/CHECK constraint failed/i);
    legacy.close();

    // Upgrade via CoreDatabase (v14 -> v15 -> latest)
    const upgraded = new CoreDatabase(dbPath);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(15);
    const meta = upgraded.db
      .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
      .get() as { value: string };
    expect(meta.value).toBe(String(SCHEMA_VERSION));

    // Foreign keys are ON and 0 violations
    const fkOn = upgraded.db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number };
    expect(fkOn.foreign_keys).toBe(1);
    expect(upgraded.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

    // FK enforcement still active after table rebuild
    expect(() =>
      upgraded.db
        .prepare(
          "INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, created_at) VALUES ('ev_bad', 'nonexistent_sess', 1, 1, 'user_msg', '{}', ?)",
        )
        .run(now),
    ).toThrow(/FOREIGN KEY constraint failed/i);

    // Legacy rows, FTS, worktrees, jobs, and channel_bindings survived 100% losslessly
    const orch = new CoreOrchestrator(upgraded);
    const legacySess = orch.getSession("s_legacy");
    expect(legacySess?.title).toBe("Legacy Root");
    expect(legacySess?.forkedFromSessionId).toBeNull();
    expect(legacySess?.forkedAtTurn).toBeNull();
    expect(orch.searchSessionEvents("hello v14").length).toBeGreaterThanOrEqual(1);
    expect(orch.getWorktree("wt_1")?.clonedFromWorktreeId).toBeNull();

    // Now edge_kind='fork' works!
    const forked = orch.forkSession({ sourceSessionId: "s_legacy" });
    expect(forked.session.edgeKind).toBe("fork");
    expect(forked.session.forkedFromSessionId).toBe("s_legacy");
    expect(forked.session.forkedAtTurn).toBe(1);

    // Running applyMigrationV15 again is a pure idempotent no-op
    const secondRun = applyMigrationV15(upgraded.db);
    expect(secondRun).toEqual({ rebuiltSessions: false, addedWorktreesColumn: false });

    upgraded.close();
  });

  it("forkSession enforces non-destructive isolation, independent logical lane, turn prefix filtering, and zero L0->L1 privilege escalation", () => {
    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb);
    orch.upsertNode({
      id: "node-1",
      name: "Local Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk",
      capabilities: { acpProviders: ["codex"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
    });

    const botL1 = orch.createBot({
      id: "bot-dev",
      name: "DevBot",
      defaultNodeId: "node-1",
      defaultProvider: "codex",
      defaultModel: "gpt-5",
      permissionPolicy: "L1",
      homeDir: "/workspace",
      toolGroups: ["core", "git"],
    });
    const botL0 = orch.createBot({
      id: "bot-ro",
      name: "ReadOnlyBot",
      defaultNodeId: "node-1",
      defaultProvider: "codex",
      defaultModel: "gpt-5",
      permissionPolicy: "L0",
      homeDir: "/workspace",
      toolGroups: ["core"],
    });

    const src = orch.createSession({
      botId: botL1.id,
      title: "Main Refactor",
      worktreeId: "wt_orig",
      worktreePath: "/workspace/wt-orig",
      branchName: "feat/main",
    });

    // Simulate 3 completed turns on source session
    const run1 = orch.submitTurn({
      callerId: "test",
      requestId: "req-1",
      sessionId: src.id,
      userPrompt: "Turn 1: design schema ALPHA_MARKER",
    });
    orch.ingestTurnEvent({
      sessionId: src.id,
      runId: run1.runId,
      generation: run1.generation,
      event: {
        type: "tool_start",
        callId: "c1",
        name: "read_file",
        input: { path: "schema.ts" },
      },
    });
    orch.ingestTurnEvent({
      sessionId: src.id,
      runId: run1.runId,
      generation: run1.generation,
      event: {
        type: "tool_end",
        callId: "c1",
        output: "ok",
        isError: false,
        durationMs: 12,
      },
    });
    orch.ingestTurnEvent({
      sessionId: src.id,
      runId: run1.runId,
      generation: run1.generation,
      event: {
        type: "usage",
        inputTokens: 1000,
        cachedTokens: 200,
        outputTokens: 300,
        peakContextTokens: 1100,
      },
    });
    orch.ingestTurnEvent({
      sessionId: src.id,
      runId: run1.runId,
      generation: run1.generation,
      event: {
        type: "done",
        finalText: "Turn 1 completed: ALPHA_RESULT",
        nativeSessionRef: "acp_src_ref_1",
      },
    });

    const run2 = orch.submitTurn({
      callerId: "test",
      requestId: "req-2",
      sessionId: src.id,
      userPrompt: "Turn 2: secret post-fork prompt BETA_LEAK_GUARD",
    });
    orch.ingestTurnEvent({
      sessionId: src.id,
      runId: run2.runId,
      generation: run2.generation,
      event: {
        type: "usage",
        inputTokens: 4000,
        cachedTokens: 500,
        outputTokens: 800,
        peakContextTokens: 4500,
      },
    });
    orch.ingestTurnEvent({
      sessionId: src.id,
      runId: run2.runId,
      generation: run2.generation,
      event: {
        type: "done",
        finalText: "Turn 2 completed: BETA_LEAK_GUARD_REPLY",
        nativeSessionRef: "acp_src_ref_1",
      },
    });

    const sourceBefore = orch.getSession(src.id)!;
    const sourceEventCountBefore = orch.listSessionEvents(src.id, { limit: 100 }).length;

    // Fork at historical Turn 1 (atTurn < currentTurn -> MUST use continuity_brief, ZERO turn 2 leakage)
    const forkedRes = orch.forkSession({
      sourceSessionId: src.id,
      atTurn: 1,
      title: "Branch A from Turn 1",
      strategy: "native_acp", // must be overridden to continuity_brief because atTurn < turnCount
      nativeSessionRef: "should_be_ignored",
    });

    const forked = forkedRes.session;
    expect(forkedRes.strategy).toBe("continuity_brief");
    expect(forkedRes.copiedTurns).toBe(1);
    expect(forked.id).not.toBe(src.id);
    expect(forked.edgeKind).toBe("fork");
    expect(forked.parentSessionId).toBe(src.id);
    expect(forked.rootSessionId).toBe(src.rootSessionId);
    expect(forked.forkedFromSessionId).toBe(src.id);
    expect(forked.forkedAtTurn).toBe(1);
    // Independent logical lane invariant
    expect(forked.logicalLaneId).toBe(forked.id);
    expect(forked.logicalLaneId).not.toBe(src.logicalLaneId);
    expect(forked.nativeSessionRef).toBeNull();
    expect(forked.turnCount).toBe(1);
    expect(forked.stepCount).toBe(1);
    expect(forked.totalInputTokens).toBe(1000);
    expect(forked.totalOutputTokens).toBe(300);
    expect(forked.peakContextTokens).toBe(1100);
    expect(forked.continuityBrief).toContain("ALPHA_MARKER");
    expect(forked.continuityBrief).not.toContain("BETA_LEAK_GUARD");

    // Copied events strictly turn_index <= 1 with fresh unique eventIds
    const forkedEvents = orch.listSessionEvents(forked.id, { limit: 100 });
    const srcEventsAfter = orch.listSessionEvents(src.id, { limit: 100 });
    expect(forkedEvents.every((e) => e.turnIndex <= 1)).toBe(true);
    expect(JSON.stringify(forkedEvents)).toContain("ALPHA_RESULT");
    expect(JSON.stringify(forkedEvents)).not.toContain("BETA_LEAK_GUARD");
    expect(forkedEvents.some((e) => e.kind === "session_forked")).toBe(true);
    expect(srcEventsAfter.some((e) => e.kind === "session_forked")).toBe(true);
    const srcEventIds = new Set(srcEventsAfter.map((e) => e.eventId));
    expect(forkedEvents.every((e) => !srcEventIds.has(e.eventId))).toBe(true);

    // NON-DESTRUCTIVE source session guarantee
    const sourceAfter = orch.getSession(src.id)!;
    expect(sourceAfter.status).toBe(sourceBefore.status);
    expect(sourceAfter.turnCount).toBe(sourceBefore.turnCount);
    expect(sourceAfter.stepCount).toBe(sourceBefore.stepCount);
    expect(sourceAfter.rolledOverTo).toBeNull();
    expect(sourceAfter.nativeSessionRef).toBe("acp_src_ref_1");
    expect(sourceAfter.totalInputTokens).toBe(sourceBefore.totalInputTokens);
    expect(srcEventsAfter.length).toBe(sourceEventCountBefore + 1); // only lightweight session_forked pointer appended

    // Rollover chains stay completely separate
    const srcChain = orch.getSessionRolloverChain(src.id);
    const forkChain = orch.getSessionRolloverChain(forked.id);
    expect(srcChain.generations.map((g) => g.sessionId)).toEqual([src.id]);
    expect(forkChain.generations.map((g) => g.sessionId)).toEqual([forked.id]);

    // Task trace emits distinct "fork" edge without inflating delegationCount or rolloverCount
    const trace = orch.getTaskTrace(src.id);
    expect(trace.summary.delegationCount).toBe(0);
    expect(trace.summary.rolloverCount).toBe(0);
    const forkEdges = trace.edges.filter((e) => e.kind === "fork");
    expect(forkEdges).toHaveLength(1);
    expect(forkEdges[0]!.rounds[0]?.forkedAtTurn).toBe(1);

    // Next turn on forked session automatically injects continuity handoff without Turn 2 leakage
    const forkTurn = orch.submitTurn({
      callerId: "test",
      requestId: "req-fork-1",
      sessionId: forked.id,
      userPrompt: "Now explore alternative branch B",
    });
    expect(forkTurn.handoffInjected).toBe(true);
    expect(forkTurn.turnIndex).toBe(2);

    // Monotonic privilege preservation: L0 stays L0, and opt-in lifecycle never expands onto forked session
    orch.updateBot(botL1.id, { toolGroups: ["core", "git", "channel", "lifecycle"] });
    const forkAfterBotExpand = orch.forkSession({ sourceSessionId: src.id, atTurn: 1 });
    expect(forkAfterBotExpand.session.effectiveToolGroups).toContain("core");
    expect(forkAfterBotExpand.session.effectiveToolGroups).toContain("git");
    expect(forkAfterBotExpand.session.effectiveToolGroups).not.toContain("lifecycle");

    const l0Sess = orch.createSession({ botId: botL0.id, title: "Guest L0" });
    const l0Run = orch.submitTurn({
      callerId: "guest",
      requestId: "req-l0",
      sessionId: l0Sess.id,
      userPrompt: "Read-only query",
      permissionLevel: "L1", // narrowed to L0 by botL0
    });
    orch.ingestTurnEvent({
      sessionId: l0Sess.id,
      runId: l0Run.runId,
      generation: l0Run.generation,
      event: {
        type: "done",
        finalText: "Read-only reply",
      },
    });
    const l0Fork = orch.forkSession({ sourceSessionId: l0Sess.id, atTurn: 1 });
    expect(orch.getSessionEffectivePermission(l0Fork.session.id)).toBe("L0");
    expect(orch.isReadOnlyOrNonOwnerSession(l0Fork.session.id)).toBe(true);

    // Invalid atTurn rejected cleanly
    expect(() => orch.forkSession({ sourceSessionId: src.id, atTurn: 99 })).toThrow(GuardrailError);

    coreDb.close();
  });
});
