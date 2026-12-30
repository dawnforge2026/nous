import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { CoreDatabase, SCHEMA_VERSION } from "./database.js";
import { applyMigrationV40 } from "./migrations/v40-project-worktree-pool.js";
import { CoreOrchestrator } from "./orchestrator.js";

describe("SQLite v40 migration: projects.worktree_pool_root, worktrees.worktree_pool_slot & node acpWarmPool telemetry", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        fn();
      } catch {
        // ignore cleanup error
      }
    }
  });

  function makeTempDbPath(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    return join(dir, "hub.sqlite");
  }

  it("applies migration v40 idempotently on pre-v40 schemas and fresh databases", () => {
    const dbPath = makeTempDbPath("nous-v40-legacy");
    // Simulate a legacy v39 database lacking worktree_pool_root and worktree_pool_slot columns
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        node_id TEXT NOT NULL,
        repo_path TEXT NOT NULL,
        default_branch TEXT NOT NULL DEFAULT 'main',
        default_bot_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE worktrees (
        id TEXT PRIMARY KEY,
        node_id TEXT NOT NULL,
        workstream_id TEXT,
        project_id TEXT,
        repo_path TEXT NOT NULL,
        worktree_path TEXT NOT NULL,
        branch TEXT NOT NULL,
        base_ref TEXT NOT NULL,
        cow_strategy TEXT NOT NULL DEFAULT 'none',
        cloned_from_worktree_id TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        last_used_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);

    // Apply v40 twice to prove strict idempotency
    applyMigrationV40(raw);
    applyMigrationV40(raw);

    const projectCols = new Set(
      (raw.prepare("PRAGMA table_info(projects)").all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    const worktreeCols = new Set(
      (raw.prepare("PRAGMA table_info(worktrees)").all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    expect(projectCols.has("worktree_pool_root")).toBe(true);
    expect(worktreeCols.has("worktree_pool_slot")).toBe(true);
    raw.close();

    // Verify SCHEMA_VERSION bumped to 40 on fresh CoreDatabase
    const freshPath = makeTempDbPath("nous-v40-fresh");
    const coreDb = new CoreDatabase(freshPath);
    cleanups.push(() => coreDb.close());
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(40);
    const versionRow = coreDb.db
      .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
      .get() as { value: string };
    expect(Number(versionRow.value)).toBe(SCHEMA_VERSION);
  });

  it("persists project worktreePoolRoot, worktree worktreePoolSlot, and node acpWarmPool diagnostics across reopen", () => {
    const dbPath = makeTempDbPath("nous-v40-crud");
    const coreDb1 = new CoreDatabase(dbPath);
    const orch1 = new CoreOrchestrator(coreDb1);

    orch1.upsertNode({
      id: "node-v40",
      name: "node-v40",
      platform: "linux",
      arch: "x64",
      publicKey: "pub-v40",
      capabilities: {
        acpProviders: ["codex-acp"],
        acpWarmPool: { enabled: true, hits: 0, misses: 0, idleSlots: 0 },
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: ["/work"],
    });

    orch1.touchNodeHeartbeat("node-v40", Date.now(), {
      acpWarmPool: {
        enabled: true,
        hits: 4,
        misses: 1,
        idleSlots: 1,
        inFlightPrewarms: 0,
        prewarmSuccesses: 5,
        prewarmFailures: 0,
      },
    });

    const created = orch1.createProject({
      name: "pooled-repo",
      nodeId: "node-v40",
      repoPath: "/work/repo",
      defaultBranch: "main",
      worktreePoolRoot: "/work/pool",
    });
    expect(created.worktreePoolRoot).toBe("/work/pool");

    const wt = orch1.recordWorktree({
      nodeId: "node-v40",
      projectId: created.id,
      repoPath: "/work/repo",
      worktreePath: "/work/pool/slot-1",
      branch: "feat/pooled",
      baseRef: "main",
      worktreePoolSlot: "slot-1",
      status: "active",
    });
    expect(wt.worktreePoolSlot).toBe("slot-1");

    // Re-recording the same active worktree without worktreePoolSlot preserves existing slot
    const reattached = orch1.recordWorktree({
      nodeId: "node-v40",
      projectId: created.id,
      repoPath: "/work/repo",
      worktreePath: "/work/pool/slot-1",
      branch: "feat/pooled",
      baseRef: "main",
    });
    expect(reattached.id).toBe(wt.id);
    expect(reattached.worktreePoolSlot).toBe("slot-1");

    coreDb1.close();

    // Reopen DB and verify durable persistence + update/clear
    const coreDb2 = new CoreDatabase(dbPath);
    cleanups.push(() => coreDb2.close());
    const orch2 = new CoreOrchestrator(coreDb2);

    const reloadedNode = orch2.getNode("node-v40");
    expect(reloadedNode?.acpWarmPool).toMatchObject({
      enabled: true,
      hits: 4,
      misses: 1,
      idleSlots: 1,
    });

    const reloadedProject = orch2.getProject(created.id);
    expect(reloadedProject?.worktreePoolRoot).toBe("/work/pool");

    const reloadedWt = orch2.getWorktree(wt.id);
    expect(reloadedWt?.worktreePoolSlot).toBe("slot-1");

    const cleared = orch2.updateProject(created.id, { worktreePoolRoot: null });
    expect(cleared?.worktreePoolRoot).toBeNull();
  });
});
