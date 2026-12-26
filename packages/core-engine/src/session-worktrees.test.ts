import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  applyMigrationV20,
  CORE_SCHEMA_SQL,
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  SCHEMA_VERSION,
} from "./index.js";

function seedNodeAndBot(orch: CoreOrchestrator, nodeId = "node_a", botName = "Coder") {
  orch.upsertNode({
    id: nodeId,
    name: `Node ${nodeId}`,
    platform: "linux",
    arch: "x64",
    publicKey: `pk_${nodeId}`,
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
  return orch.createBot({
    name: botName,
    defaultNodeId: nodeId,
    defaultProvider: "codex-acp",
    defaultModel: "gpt-5.4",
    homeDir: "/workspaces/home",
  });
}

describe("@nous/core-engine Wave A4: SQLite v20 session_worktrees & workspace orchestration", () => {
  it("applies v20 migration idempotently on v18 and v19 schemas, backfills existing sessions, and sets SCHEMA_VERSION = 20", () => {
    // 1. Standalone v20 on a simulated v18 DB with an existing worktree session
    const legacyV18 = new DatabaseSync(":memory:");
    try {
      legacyV18.exec("PRAGMA foreign_keys = ON;");
      legacyV18.exec(CORE_SCHEMA_SQL);
      legacyV18
        .prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('schema_version', '18')")
        .run();

      const now = Date.now();
      legacyV18
        .prepare(
          `INSERT INTO nodes (id, name, platform, arch, public_key, status, capabilities, allowed_roots, last_heartbeat)
           VALUES ('n1', 'N1', 'linux', 'x64', 'pk', 'online', '{}', '["/workspaces"]', ?)`,
        )
        .run(now);
      legacyV18
        .prepare(
          `INSERT INTO bots (id, name, default_node_id, default_provider, default_model, home_dir, updated_at)
           VALUES ('b1', 'Bot1', 'n1', 'codex-acp', 'gpt-5.4', '/workspaces', ?)`,
        )
        .run(now);
      legacyV18
        .prepare(
          `INSERT INTO projects (id, name, node_id, repo_path, default_branch, created_at, updated_at)
           VALUES ('p1', 'CoreRepo', 'n1', '/workspaces/core', 'main', ?, ?)`,
        )
        .run(now, now);
      legacyV18
        .prepare(
          `INSERT INTO worktrees (id, node_id, project_id, repo_path, worktree_path, branch, base_ref, cow_strategy, status, last_used_at, created_at)
           VALUES ('wt1', 'n1', 'p1', '/workspaces/core', '/workspaces/wt/hotfix', 'hotfix/v22', 'origin/release/v22.3.0', 'none', 'active', ?, ?)`,
        )
        .run(now, now);
      legacyV18
        .prepare(
          `INSERT INTO sessions (id, bot_id, node_id, root_session_id, project_id, worktree_id, worktree_path, branch_name, provider, model, effort, created_at, updated_at)
           VALUES ('sess_legacy', 'b1', 'n1', 'sess_legacy', 'p1', 'wt1', '/workspaces/wt/hotfix', 'hotfix/v22', 'codex-acp', 'gpt-5.4', 'medium', ?, ?)`,
        )
        .run(now, now);

      applyMigrationV20(legacyV18);
      // Re-run on simulated v19 to ensure strict idempotency after Wave A1 integration
      legacyV18
        .prepare("UPDATE schema_meta SET value = '19' WHERE key = 'schema_version'")
        .run();
      applyMigrationV20(legacyV18);

      const backfilled = legacyV18
        .prepare("SELECT * FROM session_worktrees WHERE session_id = 'sess_legacy'")
        .all() as Array<Record<string, unknown>>;
      expect(backfilled).toHaveLength(1);
      expect(backfilled[0]).toMatchObject({
        session_id: "sess_legacy",
        node_id: "n1",
        repo_path: "/workspaces/core",
        worktree_path: "/workspaces/wt/hotfix",
        project_id: "p1",
        worktree_id: "wt1",
        branch_name: "hotfix/v22",
        base_ref: "origin/release/v22.3.0",
        is_primary: 1,
        source: "session_init",
      });

      const indexes = legacyV18
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
        .all() as Array<{ name: string }>;
      expect(indexes.map((i) => i.name)).toContain("idx_session_worktrees_session_primary");
    } finally {
      legacyV18.close();
    }

    // 2. Full CoreDatabase bootstrap sets SCHEMA_VERSION >= 20
    const coreDb = new CoreDatabase(":memory:");
    try {
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(20);
      const meta = coreDb.db
        .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
        .get() as { value: string };
      expect(meta.value).toBe(String(SCHEMA_VERSION));
    } finally {
      coreDb.close();
    }
  });

  it("promotes unbound session worktree, tracks secondary repos, syncs updateSession, and resolves baseRef hierarchy", () => {
    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());
    try {
      const bot = seedNodeAndBot(orch);
      const projA = orch.createProject({
        name: "RepoA",
        nodeId: "node_a",
        repoPath: "/workspaces/repo-a",
        defaultBranch: "main",
      });
      const projB = orch.createProject({
        name: "RepoB",
        nodeId: "node_a",
        repoPath: "/workspaces/repo-b",
        defaultBranch: "develop",
      });

      // Unbound session starts with null workspace fields
      const sess = orch.createSession({ botId: bot.id, title: "Multi-repo task" });
      expect(sess.worktreePath).toBeNull();
      expect(orch.listSessionWorktrees(sess.id)).toHaveLength(0);

      // 1. Auto-bind first worktree via upsertSessionWorktree(setPrimaryIfUnbound: true)
      const wtA = orch.recordWorktree({
        nodeId: "node_a",
        projectId: projA.id,
        repoPath: projA.repoPath,
        worktreePath: "/workspaces/wt/repo-a-hotfix",
        branch: "hotfix/auth",
        baseRef: "origin/release/v22.3.0",
      });
      const firstBind = orch.upsertSessionWorktree({
        sessionId: sess.id,
        nodeId: "node_a",
        repoPath: projA.repoPath,
        worktreePath: wtA.worktreePath,
        projectId: projA.id,
        worktreeId: wtA.id,
        branchName: wtA.branch,
        baseRef: wtA.baseRef,
        setPrimaryIfUnbound: true,
        source: "mcp_worktree_create",
      });
      expect(firstBind.promotedPrimary).toBe(true);
      expect(firstBind.session.worktreePath).toBe(wtA.worktreePath);
      expect(firstBind.session.worktreeId).toBe(wtA.id);
      expect(firstBind.session.branchName).toBe("hotfix/auth");
      expect(firstBind.session.projectId).toBe(projA.id);

      // 2. Adding a second worktree with setPrimaryIfUnbound keeps first as primary
      const secondBind = orch.upsertSessionWorktree({
        sessionId: sess.id,
        nodeId: "node_a",
        repoPath: projB.repoPath,
        worktreePath: "/workspaces/wt/repo-b-feat",
        projectId: projB.id,
        branchName: "feat/api",
        baseRef: null,
        setPrimaryIfUnbound: true,
        source: "mcp_worktree_create",
      });
      expect(secondBind.promotedPrimary).toBe(false);
      expect(secondBind.session.worktreePath).toBe(wtA.worktreePath);

      const list = orch.listSessionWorktrees(sess.id);
      expect(list).toHaveLength(2);
      expect(list[0]?.worktreePath).toBe(wtA.worktreePath);
      expect(list[0]?.isPrimary).toBe(true);
      expect(list[1]?.worktreePath).toBe("/workspaces/wt/repo-b-feat");
      expect(list[1]?.isPrimary).toBe(false);

      // 3. BaseRef resolution: wtA uses worktree.baseRef; wtB falls back to projB.defaultBranch
      expect(
        orch.resolveDefaultBaseRefForSessionWorktree({
          sessionId: sess.id,
          worktreePath: wtA.worktreePath,
        }).baseRef,
      ).toBe("origin/release/v22.3.0");
      expect(
        orch.resolveDefaultBaseRefForSessionWorktree({
          sessionId: sess.id,
          worktreePath: "/workspaces/wt/repo-b-feat",
        }).baseRef,
      ).toBe("develop");

      // 4. updateSession switches primary workspace to projB and syncs session_worktrees
      const switched = orch.updateSession(sess.id, { projectId: projB.id });
      expect(switched?.projectId).toBe(projB.id);
      expect(switched?.worktreePath).toBe(projB.repoPath);
      expect(switched?.branchName).toBe("develop");
      const afterSwitch = orch.listSessionWorktrees(sess.id);
      expect(afterSwitch[0]?.worktreePath).toBe(projB.repoPath);
      expect(afterSwitch[0]?.isPrimary).toBe(true);
      expect(afterSwitch.filter((r) => r.isPrimary)).toHaveLength(1);

      // 5. Explicit unbind clears session fields and isPrimary flag
      const unbound = orch.updateSession(sess.id, { worktreePath: null, projectId: null });
      expect(unbound?.worktreePath).toBeNull();
      expect(unbound?.projectId).toBeNull();
      expect(orch.listSessionWorktrees(sess.id).every((r) => !r.isPrimary)).toBe(true);

      // 6. Deleting session cleans up session_worktrees
      orch.deleteSession(sess.id);
      expect(orch.listSessionWorktrees(sess.id)).toHaveLength(0);
    } finally {
      coreDb.close();
    }
  });

  it("aggregates and deduplicates workspaces across own session, delegated children, and same-Workstream sessions", () => {
    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());
    try {
      const botA = seedNodeAndBot(orch, "node_a", "Coordinator");
      const botB = seedNodeAndBot(orch, "node_b", "WorkerB");
      const ws = orch.createWorkstream({ title: "Cross-Repo Release" });

      const parent = orch.createSession({
        botId: botA.id,
        workstreamId: ws.id,
        worktreePath: "/workspaces/frontend-wt",
        branchName: "feat/ui",
        title: "Parent Session",
      });
      const child = orch.createSession({
        botId: botB.id,
        parentSessionId: parent.id,
        workstreamId: ws.id,
        worktreePath: "/workspaces/backend-wt",
        branchName: "feat/api",
        title: "Delegated Backend",
      });
      const sibling = orch.createSession({
        botId: botA.id,
        workstreamId: ws.id,
        worktreePath: "/workspaces/infra-wt",
        branchName: "chore/infra",
        title: "Workstream Sibling",
      });

      // Only own workspaces when includeRelated=false
      const ownOnly = orch.collectRelatedSessionWorktrees(parent.id, { includeRelated: false });
      expect(ownOnly).toHaveLength(1);
      expect(ownOnly[0]?.origin).toBe("session");
      expect(ownOnly[0]?.record.worktreePath).toBe("/workspaces/frontend-wt");

      // Related aggregation includes own -> child -> workstream in priority order
      const allRelated = orch.collectRelatedSessionWorktrees(parent.id, { includeRelated: true });
      expect(allRelated.map((c) => [c.origin, c.record.worktreePath, c.ownerSession?.id])).toEqual([
        ["session", "/workspaces/frontend-wt", parent.id],
        ["child", "/workspaces/backend-wt", child.id],
        ["workstream", "/workspaces/infra-wt", sibling.id],
      ]);
    } finally {
      coreDb.close();
    }
  });
});
