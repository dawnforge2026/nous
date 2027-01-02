import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { CoreDatabase, SCHEMA_VERSION } from "./database.js";
import { applyMigrationV31 } from "./migrations/v31-sidechat.js";
import { CoreEventBus } from "./event-bus.js";
import { CoreOrchestrator } from "./orchestrator.js";
import { GuardrailError } from "./orchestrator/types.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("CoreEngine Side Chat (v31 migration, unlisted semantics, permissions & isolation)", () => {
  it("migrates a pre-v31 (v30) database transactionally, preserves data + sync triggers, and supports sidechat rows", () => {
    const dir = createTempDir("nous-v31-mig-");
    const dbPath = join(dir, "pre-v31.db");
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta VALUES ('schema_version', '30');
      CREATE TABLE nodes (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL, arch TEXT NOT NULL,
        public_key TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'online',
        capabilities TEXT NOT NULL DEFAULT '{}', allowed_roots TEXT NOT NULL DEFAULT '[]',
        last_heartbeat INTEGER NOT NULL, cpu_load_pct REAL, memory_used_mb REAL,
        agent_version TEXT, offline_dismissed_at INTEGER, meta_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE bots (
        id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, default_node_id TEXT NOT NULL REFERENCES nodes(id),
        default_provider TEXT NOT NULL, default_model TEXT NOT NULL, default_effort TEXT NOT NULL DEFAULT 'medium',
        permission_policy TEXT NOT NULL DEFAULT 'L1', max_delegation_depth INTEGER NOT NULL DEFAULT 3,
        token_budget_per_root INTEGER NOT NULL DEFAULT 10000000, home_dir TEXT NOT NULL,
        enabled_skills TEXT NOT NULL DEFAULT '[]', config_json TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL
      );
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id), node_id TEXT NOT NULL REFERENCES nodes(id),
        parent_session_id TEXT, root_session_id TEXT NOT NULL,
        edge_kind TEXT NOT NULL DEFAULT 'root' CHECK(edge_kind IN ('root', 'delegation', 'rollover', 'fork')),
        logical_lane_id TEXT, delegation_depth INTEGER NOT NULL DEFAULT 0,
        entity_key TEXT, title TEXT, source TEXT, project_id TEXT, workstream_id TEXT, stage_tag TEXT,
        context_mode TEXT NOT NULL DEFAULT 'standard', worktree_id TEXT, worktree_path TEXT, branch_name TEXT,
        provider TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL,
        context_window_tokens INTEGER NOT NULL DEFAULT 200000, last_turn_input_tokens INTEGER NOT NULL DEFAULT 0,
        last_turn_context_tokens INTEGER, peak_context_tokens INTEGER NOT NULL DEFAULT 0,
        native_session_ref TEXT, generation INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'idle',
        turn_count INTEGER NOT NULL DEFAULT 0, step_count INTEGER NOT NULL DEFAULT 0,
        total_input_tokens INTEGER NOT NULL DEFAULT 0, total_cached_tokens INTEGER NOT NULL DEFAULT 0,
        total_output_tokens INTEGER NOT NULL DEFAULT 0, continuity_brief TEXT, rolled_over_to TEXT,
        latest_plan_json TEXT, effective_tool_groups_json TEXT, forked_from_session_id TEXT, forked_at_turn INTEGER,
        archived INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0,
        first_user_preview TEXT, last_message_preview TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE sync_changelog (
        sync_seq INTEGER PRIMARY KEY AUTOINCREMENT,
        entity_type TEXT NOT NULL CHECK(entity_type IN ('bot', 'node', 'session', 'workstream', 'approval', 'decision', 'takeover', 'terminal_attention', 'job', 'draft')),
        entity_id TEXT NOT NULL, op TEXT NOT NULL CHECK(op IN ('upsert', 'delete')), updated_at INTEGER NOT NULL
      );
      INSERT INTO nodes (id, name, platform, arch, public_key, last_heartbeat)
      VALUES ('node_1', 'Node 1', 'linux', 'x64', 'pk', 1700000000000);
      INSERT INTO bots (id, name, default_node_id, default_provider, default_model, home_dir, updated_at)
      VALUES ('bot_1', 'Bot 1', 'node_1', 'codex-acp', 'gpt-5.4', '/tmp', 1700000000000);
      INSERT INTO sessions (id, bot_id, node_id, root_session_id, edge_kind, logical_lane_id, title, provider, model, effort, first_user_preview, last_message_preview, created_at, updated_at)
      VALUES ('sess_legacy', 'bot_1', 'node_1', 'sess_legacy', 'root', 'sess_legacy', 'Legacy', 'codex-acp', 'gpt-5.4', 'medium', 'hi', 'bye', 1700000000000, 1700000000000);
    `);

    // Pre-v31 rejects edge_kind='sidechat'
    expect(() =>
      raw.exec(
        `INSERT INTO sessions (id, bot_id, node_id, parent_session_id, root_session_id, edge_kind, provider, model, effort, created_at, updated_at)
         VALUES ('side_fail', 'bot_1', 'node_1', 'sess_legacy', 'sess_legacy', 'sidechat', 'codex-acp', 'gpt-5.4', 'medium', 1700000000000, 1700000000000)`,
      ),
    ).toThrow();

    const res1 = applyMigrationV31(raw);
    expect(res1.rebuiltSessions).toBe(true);
    const res2 = applyMigrationV31(raw);
    expect(res2.rebuiltSessions).toBe(false);

    const legacy = raw
      .prepare("SELECT title, first_user_preview, sidechat_can_run, sidechat_closed FROM sessions WHERE id = 'sess_legacy'")
      .get() as Record<string, unknown>;
    expect(legacy).toEqual({
      title: "Legacy",
      first_user_preview: "hi",
      sidechat_can_run: 0,
      sidechat_closed: 0,
    });

    raw.close();

    // Open through full CoreDatabase to verify SCHEMA_VERSION >= 31
    const coreDb = new CoreDatabase(dbPath);
    const ver = coreDb.db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get() as {
      value: string;
    };
    expect(Number(ver.value)).toBe(SCHEMA_VERSION);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(31);
    coreDb.close();
  });

  it("enforces unlisted default, no-nesting, L0 parent non-escalation, independent logical lane, and permission bounds", () => {
    const dir = createTempDir("nous-sidechat-orch-");
    const db = new CoreDatabase(join(dir, "core.db"));
    const bus = new CoreEventBus();
    const orch = new CoreOrchestrator(db, bus);

    orch.upsertNode({
      id: "node_a",
      name: "Node A",
      platform: "linux",
      arch: "x64",
      publicKey: "pk_a",
      capabilities: { acpProviders: ["codex-acp", "claude-code-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [dir],
    });
    orch.createBot({
      id: "bot_l1",
      name: "Builder",
      defaultNodeId: "node_a",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      defaultEffort: "medium",
      permissionPolicy: "L1",
      homeDir: dir,
    });
    orch.createBot({
      id: "bot_l0",
      name: "Reader",
      defaultNodeId: "node_a",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      defaultEffort: "medium",
      permissionPolicy: "L0",
      homeDir: dir,
    });

    const parent = orch.createSession({
      botId: "bot_l1",
      title: "Main Coding Session",
      worktreePath: dir,
    });
    const l0Parent = orch.createSession({
      botId: "bot_l0",
      title: "ReadOnly Parent",
      worktreePath: dir,
    });

    // Create sidechat with cross-model override
    const side = orch.createSidechatSession({
      parentSessionId: parent.id,
      firstQuestion: "## Explain the architecture\nSecond line",
      provider: "claude-code-acp",
      model: "claude-sonnet-4-6",
      effort: "high",
    });
    expect(side.edgeKind).toBe("sidechat");
    expect(side.parentSessionId).toBe(parent.id);
    expect(side.logicalLaneId).toBe(side.id);
    expect(side.title).toBe("Explain the architecture");
    expect(side.nodeId).toBe(parent.nodeId);
    expect(side.worktreePath).toBe(dir);
    expect(side.provider).toBe("claude-code-acp");
    expect(side.model).toBe("claude-sonnet-4-6");
    // PR 2: SideChat defaults to inheriting parent's effectivePermissionMode (permission_mode = null -> full_access / L1)
    expect(side.permissionMode).toBeNull();
    expect(side.sidechatCanRun).toBe(true);
    expect(side.sidechatClosed).toBe(false);
    expect(orch.getSessionEffectivePermission(side.id)).toBe("L1");
    expect(orch.getSessionEffectivePermissionMode(side.id)).toBe("full_access");

    // Unlisted from default listSessions, listChildSessions, and listSessionsByRoot
    expect(orch.listSessions().map((s) => s.id)).not.toContain(side.id);
    expect(orch.listSessions({ includeSidechats: true }).map((s) => s.id)).toContain(side.id);
    expect(orch.listChildSessions(parent.id).map((s) => s.id)).not.toContain(side.id);
    expect(orch.listSessionsByRoot(parent.rootSessionId).map((s) => s.id)).not.toContain(side.id);
    expect(orch.listSidechats(parent.id).map((s) => s.id)).toEqual([side.id]);

    // Reject nesting a sidechat inside a sidechat
    expect(() =>
      orch.createSidechatSession({ parentSessionId: side.id, firstQuestion: "Nested?" }),
    ).toThrowError(GuardrailError);
    try {
      orch.createSidechatSession({ parentSessionId: side.id });
    } catch (err) {
      expect((err as GuardrailError).code).toBe("VALIDATION_ERROR");
    }

    // Reject L0 parent escalation on create and on update
    try {
      orch.createSidechatSession({ parentSessionId: l0Parent.id, canRun: true });
      expect.unreachable("Should reject L0 escalation");
    } catch (err) {
      expect((err as GuardrailError).code).toBe("FORBIDDEN_PERMISSION_ESCALATION");
    }
    const l0Side = orch.createSidechatSession({ parentSessionId: l0Parent.id, canRun: false });
    try {
      orch.updateSidechat(l0Side.id, { canRun: true });
      expect.unreachable("Should reject L0 escalation on update");
    } catch (err) {
      expect((err as GuardrailError).code).toBe("FORBIDDEN_PERMISSION_ESCALATION");
    }

    // Owner can explicitly downgrade SideChat to read_only (canRun: false) and clamp turns to L0
    orch.updateSidechat(side.id, { canRun: false });
    expect(orch.getSessionEffectivePermission(side.id)).toBe("L0");
    expect(orch.getSessionEffectivePermissionMode(side.id)).toBe("read_only");

    // Sidechat turn stays L0 when downgraded to read_only, and restores to L1 when reset to inherit (canRun=true / permissionMode=null)
    const r1 = orch.submitTurn({
      callerId: "test",
      requestId: "req_side_1",
      sessionId: side.id,
      userPrompt: "Inspect the diff",
      permissionLevel: "L2", // Even if caller asks for L2, sidechat with canRun=false MUST clamp to L0!
    });
    const job1 = db.db
      .prepare("SELECT permission_level FROM jobs WHERE run_id = ?")
      .get(r1.runId) as { permission_level: string };
    expect(job1.permission_level).toBe("L0");

    // Parent derivedState MUST NOT become waiting_delegation while sidechat is running,
    // while activeSidechatsCount orthogonally reports 1 live sidechat!
    const parentWithDerived = orch.getSessionWithDerivedState(parent.id);
    expect(parentWithDerived?.derivedState).toBe("idle");
    expect(parentWithDerived?.activeDelegationsCount ?? 0).toBe(0);
    expect(parentWithDerived?.activeSidechatsCount).toBe(1);

    // A second concurrently running sidechat increments activeSidechatsCount to 2 without flipping parent derivedState
    const side2 = orch.createSidechatSession({ parentSessionId: parent.id, firstQuestion: "Second running sidechat" });
    const rSide2 = orch.submitTurn({
      callerId: "test",
      requestId: "req_side_second_1",
      sessionId: side2.id,
      userPrompt: "Check logs",
    });
    const parentWithTwo = orch.getSessionWithDerivedState(parent.id);
    expect(parentWithTwo?.derivedState).toBe("idle");
    expect(parentWithTwo?.activeSidechatsCount).toBe(2);

    // Completing side2 drops activeSidechatsCount back to 1
    orch.ingestTurnEvent({
      sessionId: side2.id,
      runId: rSide2.runId,
      generation: rSide2.generation,
      event: { type: "done", finalText: "Logs look clean." },
    });
    expect(orch.getSessionWithDerivedState(parent.id)?.activeSidechatsCount).toBe(1);
    orch.deleteSession(side2.id);

    // Toggle canRun=true and closed=true on L1 parent's sidechat — closed sidechat excluded from activeSidechatsCount
    const updated = orch.updateSidechat(side.id, { canRun: true, closed: true });
    expect(updated?.sidechatCanRun).toBe(true);
    expect(updated?.sidechatClosed).toBe(true);
    expect(orch.getSessionWithDerivedState(parent.id)?.activeSidechatsCount).toBe(0);

    // Reopen + cancel running job so next turn uses L1 cap
    orch.updateSidechat(side.id, { closed: false });
    orch.cancelSessionTree(side.id, "test_reset");
    expect(orch.getSessionWithDerivedState(parent.id)?.activeSidechatsCount).toBe(0);
    expect(orch.getSessionEffectivePermission(side.id)).toBe("L1");

    const r2 = orch.submitTurn({
      callerId: "test",
      requestId: "req_side_2",
      sessionId: side.id,
      userPrompt: "Run tests",
      permissionLevel: "L2", // Even if caller asks for L2, sidechat caps at min(L1, parent)
    });
    const job2 = db.db
      .prepare("SELECT permission_level FROM jobs WHERE run_id = ?")
      .get(r2.runId) as { permission_level: string };
    expect(job2.permission_level).toBe("L1");

    // Deleting sidechat never deletes parent
    const del = orch.deleteSession(side.id);
    expect(del.deleted).toBe(true);
    expect(orch.getSession(parent.id)).not.toBeNull();
    expect(orch.listSidechats(parent.id)).toHaveLength(0);

    db.close();
  });

  it("isolates sidechat and fork children (and their delegations/external delegations) from parent cancelSessionTree while preserving direct cancellation", () => {
    const dir = createTempDir("nous-cancel-isolation-");
    const db = new CoreDatabase(join(dir, "core.db"));
    const bus = new CoreEventBus();
    const orch = new CoreOrchestrator(db, bus);

    try {
      orch.upsertNode({
        id: "node_iso",
        name: "Node Iso",
        platform: "linux",
        arch: "x64",
        publicKey: "pk_iso",
        capabilities: {
          acpProviders: ["codex-acp"],
          herdrCore: false,
          agentBrowser: false,
          osSandbox: "none",
          cow: "none",
        },
        allowedRoots: [dir],
      });
      orch.createBot({
        id: "bot_iso",
        name: "IsoBot",
        defaultNodeId: "node_iso",
        defaultProvider: "codex-acp",
        defaultModel: "gpt-5.4",
        defaultEffort: "medium",
        permissionPolicy: "L1",
        homeDir: dir,
        tokenBudgetPerRoot: 0,
      });

      const parent = orch.createSession({
        botId: "bot_iso",
        title: "Parent Session",
      });

      // Complete turn 1 on parent with normal usage so fork at turn 1 does not immediately hard-rollover
      const pT1 = orch.submitTurn({
        callerId: "test",
        requestId: "iso_p_t1",
        sessionId: parent.id,
        userPrompt: "Initial parent turn",
      });
      orch.ingestTurnEvent({
        sessionId: parent.id,
        runId: pT1.runId,
        generation: pT1.generation,
        event: {
          type: "usage",
          inputTokens: 1_000,
          cachedTokens: 0,
          outputTokens: 200,
          peakContextTokens: 1_200,
        },
      });
      orch.ingestTurnEvent({
        sessionId: parent.id,
        runId: pT1.runId,
        generation: pT1.generation,
        event: { type: "done", finalText: "Parent turn 1 complete" },
      });

      // Create sidechat + its own delegation child + its own external delegation
      const side = orch.createSidechatSession({
        parentSessionId: parent.id,
        firstQuestion: "Independent side question",
        canRun: true,
      });
      const sideTurn = orch.submitTurn({
        callerId: "test",
        requestId: "iso_side_t1",
        sessionId: side.id,
        userPrompt: "Running sidechat turn",
      });
      const sideDelegation = orch.createSession({
        botId: "bot_iso",
        parentSessionId: side.id,
        title: "Sidechat Delegation",
      });
      orch.submitTurn({
        callerId: "test",
        requestId: "iso_side_del_t1",
        sessionId: sideDelegation.id,
        userPrompt: "Running sidechat delegation",
      });
      const sideExt = orch.createExternalDelegation({
        parentSessionId: side.id,
        targetHubLabel: "Peer Hub",
        targetBotName: "PeerBot",
        remoteSessionId: "rem_side_1",
        remoteHubUrl: "http://127.0.0.1:9991",
        title: "Sidechat external delegation",
        status: "running",
        stepCount: 0,
        wakePolicy: "immediate",
        wakeParentOnComplete: true,
      });

      // Create sibling sidechat on parent to verify cancelling one sidechat doesn't touch siblings
      const siblingSide = orch.createSidechatSession({
        parentSessionId: parent.id,
        firstQuestion: "Sibling sidechat",
      });
      orch.submitTurn({
        callerId: "test",
        requestId: "iso_sib_side_t1",
        sessionId: siblingSide.id,
        userPrompt: "Running sibling sidechat",
      });

      // Create fork at turn 1 + its own delegation child + its own external delegation
      const fork = orch.forkSession({
        sourceSessionId: parent.id,
        atTurn: 1,
        title: "Independent Fork",
      }).session;
      const forkTurn = orch.submitTurn({
        callerId: "test",
        requestId: "iso_fork_t1",
        sessionId: fork.id,
        userPrompt: "Running fork turn",
      });
      const forkDelegation = orch.createSession({
        botId: "bot_iso",
        parentSessionId: fork.id,
        title: "Fork Delegation",
      });
      orch.submitTurn({
        callerId: "test",
        requestId: "iso_fork_del_t1",
        sessionId: forkDelegation.id,
        userPrompt: "Running fork delegation",
      });
      const forkExt = orch.createExternalDelegation({
        parentSessionId: fork.id,
        targetHubLabel: "Peer Hub",
        targetBotName: "PeerBot",
        remoteSessionId: "rem_fork_1",
        remoteHubUrl: "http://127.0.0.1:9991",
        title: "Fork external delegation",
        status: "running",
        stepCount: 0,
        wakePolicy: "immediate",
        wakeParentOnComplete: true,
      });

      // Create parent's own delegation child + parent & parentDelegation external delegations
      const parentDelegation = orch.createSession({
        botId: "bot_iso",
        parentSessionId: parent.id,
        title: "Parent Delegation",
      });
      orch.submitTurn({
        callerId: "test",
        requestId: "iso_p_del_t1",
        sessionId: parentDelegation.id,
        userPrompt: "Running parent delegation",
      });
      const parentExt = orch.createExternalDelegation({
        parentSessionId: parent.id,
        targetHubLabel: "Peer Hub",
        targetBotName: "PeerBot",
        remoteSessionId: "rem_parent_1",
        remoteHubUrl: "http://127.0.0.1:9991",
        title: "Parent external delegation",
        status: "running",
        stepCount: 0,
        wakePolicy: "immediate",
        wakeParentOnComplete: true,
      });
      const parentDelExt = orch.createExternalDelegation({
        parentSessionId: parentDelegation.id,
        targetHubLabel: "Peer Hub",
        targetBotName: "PeerBot",
        remoteSessionId: "rem_parent_del_1",
        remoteHubUrl: "http://127.0.0.1:9991",
        title: "Parent delegation external delegation",
        status: "running",
        stepCount: 0,
        wakePolicy: "immediate",
        wakeParentOnComplete: true,
      });

      // Complete turn 2 on parent with high usage, then submit turn 3 to trigger parent -> parentRollover (running)
      const pT2Fill = orch.submitTurn({
        callerId: "test",
        requestId: "iso_p_t2_fill",
        sessionId: parent.id,
        userPrompt: "Fill parent context",
      });
      orch.ingestTurnEvent({
        sessionId: parent.id,
        runId: pT2Fill.runId,
        generation: pT2Fill.generation,
        event: {
          type: "usage",
          inputTokens: 240_000,
          cachedTokens: 0,
          outputTokens: 2_000,
          peakContextTokens: 242_000,
        },
      });
      orch.ingestTurnEvent({
        sessionId: parent.id,
        runId: pT2Fill.runId,
        generation: pT2Fill.generation,
        event: { type: "done", finalText: "Parent turn 2 complete" },
      });
      const pT3 = orch.submitTurn({
        callerId: "test",
        requestId: "iso_p_t3",
        sessionId: parent.id,
        userPrompt: "Trigger parent rollover",
      });
      expect(pT3.rolledOverFrom).toBe(parent.id);
      const parentRolloverId = pT3.sessionId;
      const rolloverSide = orch.createSidechatSession({
        parentSessionId: parentRolloverId,
        firstQuestion: "Rollover sidechat",
      });
      orch.submitTurn({
        callerId: "test",
        requestId: "iso_ro_side_t1",
        sessionId: rolloverSide.id,
        userPrompt: "Running rollover sidechat",
      });

      // 1. Cancelling parent MUST cancel parent, parentRollover, parentDelegation, and their external delegations,
      //    but MUST NOT cancel side, sideDelegation, sideExt, siblingSide, rolloverSide, fork, forkDelegation, forkExt!
      const parentCancel = orch.cancelSessionTree(parent.id, "cockpit_user_cancelled");
      expect(parentCancel.cancelledSessionIds.sort()).toEqual(
        [parent.id, parentRolloverId, parentDelegation.id].sort(),
      );
      expect(parentCancel.cancelledExternalDelegationIds.sort()).toEqual(
        [parentExt.record.id, parentDelExt.record.id].sort(),
      );

      // Verify parent tree was cancelled
      expect(orch.getSession(parentRolloverId)?.status).toBe("idle");
      expect(orch.getSession(parentDelegation.id)?.status).toBe("idle");
      expect(orch.getExternalDelegation(parentExt.record.id)?.status).toBe("cancelled");
      expect(orch.getExternalDelegation(parentDelExt.record.id)?.status).toBe("cancelled");

      // Verify sidechat, sibling sidechat, rollover sidechat, and fork trees remain completely untouched
      expect(orch.getSession(side.id)?.status).toBe("running");
      expect(orch.getSession(side.id)?.generation).toBe(sideTurn.generation);
      expect(orch.getSession(sideDelegation.id)?.status).toBe("running");
      expect(orch.getExternalDelegation(sideExt.record.id)?.status).toBe("running");

      expect(orch.getSession(siblingSide.id)?.status).toBe("running");
      expect(orch.getSession(rolloverSide.id)?.status).toBe("running");

      expect(orch.getSession(fork.id)?.status).toBe("running");
      expect(orch.getSession(fork.id)?.generation).toBe(forkTurn.generation);
      expect(orch.getSession(forkDelegation.id)?.status).toBe("running");
      expect(orch.getExternalDelegation(forkExt.record.id)?.status).toBe("running");

      // Drain control outbox and confirm no cancel effects targeted sidechat/fork sessions or their external delegations
      const parentControlEffects = orch.claimPendingOutbox("control", 50);
      const cancelledNodeTargets = parentControlEffects
        .filter((e) => e.effectType === "node.cancel")
        .map((e) => e.sessionId);
      expect(cancelledNodeTargets.sort()).toEqual(
        [parent.id, parentRolloverId, parentDelegation.id].sort(),
      );
      const cancelledRemoteTargets = parentControlEffects
        .filter((e) => e.effectType === "federation.cancel_remote")
        .map((e) => (e.payload as { remoteSessionId?: string }).remoteSessionId);
      expect(cancelledRemoteTargets.sort()).toEqual(["rem_parent_1", "rem_parent_del_1"]);

      // 2. Explicitly cancelling sidechat cancels sidechat + its delegation child + its external delegation,
      //    leaving parent, sibling sidechat, and fork untouched.
      const sideCancel = orch.cancelSessionTree(side.id, "sidechat_user_cancelled");
      expect(sideCancel.cancelledSessionIds.sort()).toEqual([side.id, sideDelegation.id].sort());
      expect(sideCancel.cancelledExternalDelegationIds).toEqual([sideExt.record.id]);
      expect(orch.getSession(side.id)?.status).toBe("idle");
      expect(orch.getSession(sideDelegation.id)?.status).toBe("idle");
      expect(orch.getExternalDelegation(sideExt.record.id)?.status).toBe("cancelled");
      expect(orch.getSession(siblingSide.id)?.status).toBe("running");
      expect(orch.getSession(fork.id)?.status).toBe("running");
      expect(orch.getExternalDelegation(forkExt.record.id)?.status).toBe("running");

      // 3. Explicitly cancelling fork cancels fork + its rollover successor + its delegation child + its external delegation,
      //    without affecting parent, nested sidechat on fork, or sub-fork of fork!
      // Complete fork's running turn with high usage so we can trigger a fork rollover + attach sub-fork & fork sidechat
      orch.ingestTurnEvent({
        sessionId: fork.id,
        runId: forkTurn.runId,
        generation: forkTurn.generation,
        event: {
          type: "usage",
          inputTokens: 240_000,
          cachedTokens: 0,
          outputTokens: 2_000,
          peakContextTokens: 242_000,
        },
      });
      orch.ingestTurnEvent({
        sessionId: fork.id,
        runId: forkTurn.runId,
        generation: forkTurn.generation,
        event: { type: "done", finalText: "Fork turn complete" },
      });
      const forkSidechat = orch.createSidechatSession({
        parentSessionId: fork.id,
        firstQuestion: "Fork nested sidechat",
      });
      orch.submitTurn({
        callerId: "test",
        requestId: "iso_fork_side_t1",
        sessionId: forkSidechat.id,
        userPrompt: "Running fork sidechat",
      });
      const subFork = orch.forkSession({
        sourceSessionId: fork.id,
        atTurn: 1,
        title: "Sub-fork of Fork",
      }).session;
      orch.submitTurn({
        callerId: "test",
        requestId: "iso_subfork_t1",
        sessionId: subFork.id,
        userPrompt: "Running sub-fork",
      });
      const forkT2 = orch.submitTurn({
        callerId: "test",
        requestId: "iso_fork_t2",
        sessionId: fork.id,
        userPrompt: "Trigger fork rollover",
      });
      expect(forkT2.rolledOverFrom).toBe(fork.id);
      const forkRolloverId = forkT2.sessionId;

      // Start a fresh active turn on parentRollover to confirm cancelling fork never touches parent tree
      orch.submitTurn({
        callerId: "test",
        requestId: "iso_p_ro_t3",
        sessionId: parentRolloverId,
        userPrompt: "Parent rollover running again",
      });

      const forkCancel = orch.cancelSessionTree(fork.id, "fork_user_cancelled");
      expect(forkCancel.cancelledSessionIds.sort()).toEqual(
        [fork.id, forkRolloverId, forkDelegation.id].sort(),
      );
      expect(forkCancel.cancelledExternalDelegationIds).toEqual([forkExt.record.id]);

      expect(orch.getSession(forkRolloverId)?.status).toBe("idle");
      expect(orch.getSession(forkDelegation.id)?.status).toBe("idle");
      expect(orch.getExternalDelegation(forkExt.record.id)?.status).toBe("cancelled");

      // Source parent, sibling sidechat, fork's nested sidechat, and sub-fork remain untouched & running
      expect(orch.getSession(parentRolloverId)?.status).toBe("running");
      expect(orch.getSession(siblingSide.id)?.status).toBe("running");
      expect(orch.getSession(forkSidechat.id)?.status).toBe("running");
      expect(orch.getSession(subFork.id)?.status).toBe("running");
    } finally {
      db.close();
    }
  });
});
