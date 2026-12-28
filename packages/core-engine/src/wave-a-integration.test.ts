import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  applyMigrationV19,
  applyMigrationV20,
  applyMigrationV21,
  CORE_SCHEMA_SQL,
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  SCHEMA_VERSION,
} from "./index.js";

describe("Wave A/B Integration: SQLite v18 -> v19 -> v20 -> v21 chain & A1-A4/B4 cross-track invariants", () => {
  it("upgrades an existing on-disk v18 database cleanly through v19 -> v20 -> v21 with zero FK violations and strict idempotency", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "nous-waveA-mig-"));
    const dbPath = join(tempDir, "core.sqlite");
    try {
      // 1. Seed a realistic v18 database on disk (prior to v19 approval_grants & v20 session_worktrees)
      const seedDb = new DatabaseSync(dbPath);
      try {
        seedDb.exec("PRAGMA foreign_keys = ON;");
        seedDb.exec(CORE_SCHEMA_SQL);
        seedDb
          .prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('schema_version', '18')")
          .run();

        const now = Date.now();
        seedDb
          .prepare(
            `INSERT INTO nodes (id, name, platform, arch, public_key, status, capabilities, allowed_roots, last_heartbeat)
             VALUES ('node_v18', 'V18 Node', 'linux', 'x64', 'pk_v18', 'online', '{}', '["/workspaces"]', ?)`,
          )
          .run(now);
        seedDb
          .prepare(
            `INSERT INTO bots (id, name, default_node_id, default_provider, default_model, home_dir, updated_at)
             VALUES ('bot_v18', 'CoderV18', 'node_v18', 'codex-acp', 'gpt-5.4', '/workspaces', ?)`,
          )
          .run(now);
        seedDb
          .prepare(
            `INSERT INTO projects (id, name, node_id, repo_path, default_branch, created_at, updated_at)
             VALUES ('proj_v18', 'MainRepo', 'node_v18', '/workspaces/main-repo', 'main', ?, ?)`,
          )
          .run(now, now);
        seedDb
          .prepare(
            `INSERT INTO worktrees (id, node_id, project_id, repo_path, worktree_path, branch, base_ref, cow_strategy, status, last_used_at, created_at)
             VALUES ('wt_v18', 'node_v18', 'proj_v18', '/workspaces/main-repo', '/workspaces/wt/v18-fix', 'fix/v18', 'origin/main', 'none', 'active', ?, ?)`,
          )
          .run(now - 5_000, now - 5_000);
        // Newer worktree record at the same path to verify v20 prefers explicit s.worktree_id without correlated ORDER BY CASE
        seedDb
          .prepare(
            `INSERT INTO worktrees (id, node_id, project_id, repo_path, worktree_path, branch, base_ref, cow_strategy, status, last_used_at, created_at)
             VALUES ('wt_v18_newer_same_path', 'node_v18', 'proj_v18', '/workspaces/other-repo', '/workspaces/wt/v18-fix', 'fix/other', 'origin/develop', 'none', 'active', ?, ?)`,
          )
          .run(now, now);
        seedDb
          .prepare(
            `INSERT INTO sessions (id, bot_id, node_id, root_session_id, project_id, worktree_id, worktree_path, branch_name, provider, model, effort, created_at, updated_at)
             VALUES ('sess_v18', 'bot_v18', 'node_v18', 'sess_v18', 'proj_v18', 'wt_v18', '/workspaces/wt/v18-fix', 'fix/v18', 'codex-acp', 'gpt-5.4', 'medium', ?, ?)`,
          )
          .run(now, now);
        // Also seed a session with NULL worktree_id to verify fallback to most recently used path-matched worktree
        seedDb
          .prepare(
            `INSERT INTO sessions (id, bot_id, node_id, root_session_id, project_id, worktree_id, worktree_path, branch_name, provider, model, effort, created_at, updated_at)
             VALUES ('sess_v18_path_fallback', 'bot_v18', 'node_v18', 'sess_v18_path_fallback', NULL, NULL, '/workspaces/wt/v18-fix', NULL, 'codex-acp', 'gpt-5.4', 'medium', ?, ?)`,
          )
          .run(now, now);

        // Verify none of v19/v20/v21 tables exist yet
        const preTables = (
          seedDb
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all() as Array<{ name: string }>
        ).map((r) => r.name);
        expect(preTables).not.toContain("approval_grants");
        expect(preTables).not.toContain("session_worktrees");
        expect(preTables).not.toContain("external_delegations");
      } finally {
        seedDb.close();
      }

      // 2. Open with CoreDatabase -> runs v18 -> v19 -> v20 -> v21 -> v22 migration chain automatically
      const upgraded = new CoreDatabase(dbPath);
      try {
        expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(21);
        const meta = upgraded.db
          .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
          .get() as { value: string };
        expect(meta.value).toBe(String(SCHEMA_VERSION));

        const fkViolations = upgraded.db.prepare("PRAGMA foreign_key_check").all();
        expect(fkViolations).toEqual([]);

        // Verify v19, v20, and v21 tables and v21 indexes all exist
        const tables = (
          upgraded.db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all() as Array<{ name: string }>
        ).map((r) => r.name);
        expect(tables).toContain("approval_grants");
        expect(tables).toContain("session_worktrees");
        expect(tables).toContain("external_delegations");

        const indexes = (
          upgraded.db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
            .all() as Array<{ name: string }>
        ).map((r) => r.name);
        expect(indexes).toEqual(
          expect.arrayContaining([
            "idx_external_delegations_parent",
            "idx_external_delegations_root",
            "idx_external_delegations_remote_session",
            "idx_external_delegations_batch",
          ]),
        );

        // Verify v20 backfilled the v18 session cleanly (preferring explicit s.worktree_id over newer same-path row)
        const backfilled = upgraded.db
          .prepare("SELECT * FROM session_worktrees WHERE session_id = 'sess_v18'")
          .all() as Array<Record<string, unknown>>;
        expect(backfilled).toHaveLength(1);
        expect(backfilled[0]).toMatchObject({
          session_id: "sess_v18",
          repo_path: "/workspaces/main-repo",
          worktree_path: "/workspaces/wt/v18-fix",
          worktree_id: "wt_v18",
          branch_name: "fix/v18",
          base_ref: "origin/main",
          is_primary: 1,
        });

        // Verify v20 fallback when s.worktree_id is NULL picks the most recently used path-matched worktree
        const fallbackBackfilled = upgraded.db
          .prepare("SELECT * FROM session_worktrees WHERE session_id = 'sess_v18_path_fallback'")
          .all() as Array<Record<string, unknown>>;
        expect(fallbackBackfilled).toHaveLength(1);
        expect(fallbackBackfilled[0]).toMatchObject({
          session_id: "sess_v18_path_fallback",
          repo_path: "/workspaces/other-repo",
          worktree_path: "/workspaces/wt/v18-fix",
          worktree_id: "wt_v18_newer_same_path",
          project_id: "proj_v18",
          branch_name: "fix/other",
          base_ref: "origin/develop",
          is_primary: 1,
        });

        // Verify v21 external_delegations writes cleanly against the migrated v18 session
        const orch = new CoreOrchestrator(upgraded, new CoreEventBus());
        const createdExt = orch.createExternalDelegation({
          parentSessionId: "sess_v18",
          targetHubLabel: "Peer Hub",
          targetBotName: "PeerBot",
          remoteSessionId: "sess_peer_1",
          title: "Verify v18->v21 federation write",
          status: "running",
          stepCount: 0,
          wakePolicy: "immediate",
          wakeParentOnComplete: true,
        });
        expect(createdExt.record.parentSessionId).toBe("sess_v18");
        expect(orch.listExternalDelegationsForSession("sess_v18")).toHaveLength(1);

        // Verify standalone v19 -> v20 -> v21 re-execution is strictly idempotent
        applyMigrationV19(upgraded.db);
        applyMigrationV20(upgraded.db);
        applyMigrationV21(upgraded.db);
        expect(upgraded.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      } finally {
        upgraded.close();
      }

      // 3. Re-opening already-v21 DB stays clean and idempotent
      const reopened = new CoreDatabase(dbPath);
      try {
        expect(reopened.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        const countRow = reopened.db
          .prepare("SELECT COUNT(*) AS cnt FROM session_worktrees WHERE session_id = 'sess_v18'")
          .get() as { cnt: number };
        expect(countRow.cnt).toBe(1);
        const extCountRow = reopened.db
          .prepare("SELECT COUNT(*) AS cnt FROM external_delegations WHERE parent_session_id = 'sess_v18'")
          .get() as { cnt: number };
        expect(extCountRow.cnt).toBe(1);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 20_000);

  it("preserves A1 grants, A2 subagent step isolation & live flush, A3 derivedState/title, and A4 session_worktrees together", () => {
    const coreDb = new CoreDatabase(":memory:");
    const eventBus = new CoreEventBus();
    const orch = new CoreOrchestrator(coreDb, eventBus, {
      liveUsageFlushStepThreshold: 2,
      rolloverStepLimits: {
        standardSoftWarnSteps: 100,
        standardHardRolloverSteps: 200,
      },
    });
    try {
      orch.upsertNode({
        id: "node_int",
        name: "Integration Node",
        platform: "linux",
        arch: "x64",
        publicKey: "pk_int",
        capabilities: {
          acpProviders: ["codex-acp"],
          herdrCore: false,
          agentBrowser: false,
          osSandbox: "none",
          cow: "none",
        },
        allowedRoots: ["/workspaces"],
        status: "online",
      });
      const bot = orch.createBot({
        id: "bot_int",
        name: "WaveABot",
        defaultNodeId: "node_int",
        defaultProvider: "codex-acp",
        defaultModel: "gpt-5.4",
        homeDir: "/workspaces",
        approvalRules: {
          safeCleanRoots: ["dist", "build"],
          protectedBranchPatterns: ["main", "release/*"],
        },
      });
      const proj = orch.createProject({
        name: "WaveARepo",
        nodeId: "node_int",
        repoPath: "/workspaces/wave-a-repo",
        defaultBranch: "main",
      });

      // Create session with initial workspace (A4)
      const sess = orch.createSession({
        botId: bot.id,
        projectId: proj.id,
        worktreePath: "/workspaces/wave-a-repo",
        branchName: "feat/wave-a",
      });
      expect(orch.listSessionWorktrees(sess.id)).toHaveLength(1);
      expect(orch.listSessions().find((s) => s.id === sess.id)?.derivedState).toBe("idle");

      // A3 + A4 combined updateSession: manual title + new workspace binding in a single transaction
      const emittedEvents: Array<{ kind: string; payload: unknown }> = [];
      const unsub = eventBus.onDurable((ev) => {
        emittedEvents.push({ kind: ev.kind, payload: ev.payload });
      });
      const updated = orch.updateSession(sess.id, {
        title: "Wave A Integration Verification",
        worktreePath: "/workspaces/wave-a-wt2",
        branchName: "feat/wave-a-wt2",
        repoPath: "/workspaces/wave-a-repo",
        baseRef: "origin/main",
      });
      unsub();
      expect(updated?.title).toBe("Wave A Integration Verification");
      expect(updated?.worktreePath).toBe("/workspaces/wave-a-wt2");
      expect(emittedEvents.some((e) => e.kind === "session_title_updated")).toBe(true);
      const workspaces = orch.listSessionWorktrees(sess.id);
      expect(workspaces).toHaveLength(2);
      expect(workspaces[0]?.isPrimary).toBe(true);
      expect(workspaces[0]?.worktreePath).toBe("/workspaces/wave-a-wt2");

      // A1: Grant Soft L2 lane-scoped approval
      const grant = orch.grantApproval({
        scopeKind: "lane",
        scopeId: sess.logicalLaneId,
        botId: bot.id,
        matchedRule: "git_push_feature",
        targetScope: "feat/wave-a-wt2",
        grantedBy: "owner",
      });
      expect(grant.scopeKind).toBe("lane");
      expect(orch.hasMatchingApprovalGrant(sess.id, "git_push_feature", "feat/wave-a-wt2")).toBe(true);

      // A2: Submit turn, run parent tool + subagent tool -> only parent tool increments stepCount
      const turn = orch.submitTurn({
        callerId: "web:owner",
        requestId: "req-int-1",
        sessionId: sess.id,
        userPrompt: "Run Wave A integration check",
      });
      expect(orch.listSessions().find((s) => s.id === sess.id)?.derivedState).toBe("running");

      orch.ingestTurnEvent({
        sessionId: sess.id,
        runId: turn.runId,
        generation: turn.generation,
        event: {
          type: "tool_start",
          callId: "call_parent_1",
          name: "read_file",
          input: { path: "README.md" },
        },
      });
      orch.ingestTurnEvent({
        sessionId: sess.id,
        runId: turn.runId,
        generation: turn.generation,
        event: {
          type: "tool_start",
          callId: "subagent-1111:inner_call_1",
          name: "read_file",
          input: { path: "package.json" },
          isSubagentTool: true,
          subagentId: "subagent-1111",
        },
      });
      orch.recordLiveStepUsage(sess.id, {
        runId: turn.runId,
        generation: turn.generation,
        inputTokens: 1200,
        cachedTokens: 400,
        uncachedInputTokens: 800,
        outputTokens: 300,
        currentContextTokens: 1200,
      });
      expect(orch.getSession(sess.id)?.totalInputTokens).toBe(1200);
      orch.recordLiveStepUsage(sess.id, {
        runId: turn.runId,
        generation: turn.generation,
        inputTokens: 2000,
        cachedTokens: 600,
        uncachedInputTokens: 1400,
        outputTokens: 500,
        currentContextTokens: 2000,
        updatedAt: Date.now() + 15_000,
      });

      const midSess = orch.getSession(sess.id)!;
      expect(midSess.stepCount).toBe(1);
      expect(midSess.totalInputTokens).toBe(2000);
      expect(midSess.totalOutputTokens).toBe(500);

      // Final usage reconciles delta cleanly without double-counting flushed live tokens
      orch.ingestTurnEvent({
        sessionId: sess.id,
        runId: turn.runId,
        generation: turn.generation,
        event: {
          type: "usage",
          inputTokens: 2500,
          cachedTokens: 700,
          outputTokens: 650,
          peakContextTokens: 2500,
        },
      });
      orch.ingestTurnEvent({
        sessionId: sess.id,
        runId: turn.runId,
        generation: turn.generation,
        event: {
          type: "done",
          finalText: "All checks completed cleanly.",
        },
      });
      // Sessions bound to a worktree enter 'checkpointing' until the checkpoint event completes
      expect(orch.getSession(sess.id)?.status).toBe("checkpointing");
      orch.ingestTurnEvent({
        sessionId: sess.id,
        runId: turn.runId,
        generation: turn.generation,
        event: {
          type: "checkpoint",
          turnIndex: 1,
          refName: `refs/nous/checkpoints/${sess.id}/turn-1`,
          commitOid: "1111111111111111111111111111111111111111",
          skippedUnchanged: true,
        },
      });

      const doneSess = orch.getSession(sess.id)!;
      expect(doneSess.totalInputTokens).toBe(2500);
      expect(doneSess.totalCachedTokens).toBe(700);
      expect(doneSess.totalOutputTokens).toBe(650);
      expect(orch.listSessions().find((s) => s.id === sess.id)?.derivedState).toBe("idle");

      // Rollover check: A1 lane grant + A3 derivedState + A4 primary workspace all survive rollover
      coreDb.db
        .prepare(
          "UPDATE sessions SET last_turn_context_tokens = context_window_tokens, peak_context_tokens = context_window_tokens WHERE id = ?",
        )
        .run(sess.id);
      const rolledTurn = orch.submitTurn({
        callerId: "web:owner",
        requestId: "req-int-rollover",
        sessionId: sess.id,
        userPrompt: "Continue after rollover",
      });
      expect(rolledTurn.rolledOverFrom).toBe(sess.id);
      const successorId = rolledTurn.sessionId;
      expect(orch.hasMatchingApprovalGrant(successorId, "git_push_feature", "feat/wave-a-wt2")).toBe(true);
      expect(orch.getSession(successorId)?.worktreePath).toBe("/workspaces/wave-a-wt2");
      expect(orch.listSessions().find((s) => s.id === sess.id)?.derivedState).toBe("closed");
      expect(orch.listSessions().find((s) => s.id === successorId)?.derivedState).toBe("running");

      // Zero foreign key violations after full cross-track lifecycle
      expect(coreDb.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      coreDb.close();
    }
  });
});
