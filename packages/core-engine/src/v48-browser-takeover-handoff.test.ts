import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { CoreDatabase, CoreEventBus, CoreOrchestrator, SCHEMA_VERSION } from "./index.js";
import { applyMigrationV48 } from "./migrations/v48-browser-takeover-handoff.js";

const tempDirs: string[] = [];

function makeTempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "nous-v48-test-"));
  tempDirs.push(dir);
  return join(dir, "core.db");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("v48 browser_takeovers handoff_kind, launch_mode, and auto_resume_on_clear migration", () => {
  it("upgrades a legacy v47 browser_takeovers table idempotently and defaults legacy rows to canvas_stream", () => {
    const dbPath = makeTempDbPath();
    const rawDb = new DatabaseSync(dbPath);
    try {
      rawDb.exec(`
        CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO schema_meta (key, value) VALUES ('schema_version', '47');
        CREATE TABLE browser_takeovers (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          bot_id TEXT,
          node_id TEXT NOT NULL,
          profile_id TEXT NOT NULL,
          lease_id TEXT,
          tab_label TEXT,
          origin TEXT NOT NULL,
          status TEXT NOT NULL,
          reason TEXT NOT NULL,
          hint_url TEXT,
          check_url TEXT,
          login_url_pattern TEXT,
          screenshot_artifact_id TEXT,
          requested_generation INTEGER NOT NULL,
          turn_index INTEGER,
          resolved_by TEXT,
          resolution_note TEXT,
          resolved_url TEXT,
          sso_status TEXT,
          resume_dispatched_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          expires_at INTEGER
        );
        INSERT INTO browser_takeovers (
          id, session_id, node_id, profile_id, origin, status, reason, requested_generation, created_at, updated_at
        ) VALUES ('btk_legacy', 'sess_1', 'node_1', 'default', 'bot_request', 'waiting_human', 'Legacy SSO', 1, 1000, 1000);
      `);

      applyMigrationV48(rawDb);
      // Idempotent second invocation
      applyMigrationV48(rawDb);

      const cols = rawDb
        .prepare("PRAGMA table_info('browser_takeovers')")
        .all() as Array<{ name: string }>;
      const colNames = cols.map((c) => c.name);
      expect(colNames).toContain("handoff_kind");
      expect(colNames).toContain("launch_mode");
      expect(colNames).toContain("auto_resume_on_clear");

      const legacyRow = rawDb
        .prepare(
          "SELECT handoff_kind, launch_mode, auto_resume_on_clear FROM browser_takeovers WHERE id = 'btk_legacy'",
        )
        .get() as { handoff_kind: string; launch_mode: string | null; auto_resume_on_clear: number };
      expect(legacyRow).toEqual({
        handoff_kind: "canvas_stream",
        launch_mode: null,
        auto_resume_on_clear: 0,
      });
    } finally {
      rawDb.close();
    }
  });

  it("persists and projects handoffKind, launchMode, autoResumeOnClear on browser_takeovers and browser_takeover_req events", () => {
    const dbPath = makeTempDbPath();
    const coreDb = new CoreDatabase(dbPath);
    const bus = new CoreEventBus();
    const orch = new CoreOrchestrator(coreDb, bus);
    try {
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(48);
      const verRow = coreDb.db
        .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
        .get() as { value: string };
      expect(Number(verRow.value)).toBe(SCHEMA_VERSION);

      orch.upsertNode({
        id: "node-1",
        name: "Local",
        platform: "linux",
        arch: "x64",
        publicKey: "pk",
        capabilities: {
          acpProviders: ["pi"],
          herdrCore: false,
          agentBrowser: true,
          osSandbox: "none",
          cow: "none",
        },
        allowedRoots: ["/tmp"],
      });
      orch.createBot({
        id: "bot-1",
        name: "Bot",
        defaultNodeId: "node-1",
        defaultProvider: "pi",
        defaultModel: "mock",
        maxDelegationDepth: 2,
        tokenBudgetPerRoot: 1_000_000,
        homeDir: "/tmp",
      });
      const sess = orch.createSession({ botId: "bot-1" });

      const tk = orch.createBrowserTakeover({
        sessionId: sess.id,
        nodeId: "node-1",
        profileId: "default",
        leaseId: "lease_1",
        origin: "bot_request",
        reason: "Cloudflare challenge requires human click",
        hintUrl: "https://example.com/",
        handoffKind: "native_window",
        launchMode: "headed",
        autoResumeOnClear: true,
      });

      expect(tk.handoffKind).toBe("native_window");
      expect(tk.launchMode).toBe("headed");
      expect(tk.autoResumeOnClear).toBe(true);

      const durableEvts = orch
        .listSessionEvents(sess.id)
        .filter((e) => e.kind === "browser_takeover_req");
      expect(durableEvts).toHaveLength(1);
      expect(durableEvts[0]!.payload).toMatchObject({
        takeoverId: tk.id,
        handoffKind: "native_window",
        launchMode: "headed",
        autoResumeOnClear: true,
      });

      const updated = orch.updateBrowserTakeoverHandoff(tk.id, {
        handoffKind: "canvas_stream",
        launchMode: "attach",
        autoResumeOnClear: false,
      });
      expect(updated?.handoffKind).toBe("canvas_stream");
      expect(updated?.launchMode).toBe("attach");
      expect(updated?.autoResumeOnClear).toBe(false);

      // CAS resolution & generation fencing remain intact
      const resolved = orch.resolveBrowserTakeover(tk.id, {
        status: "completed",
        resolvedBy: "owner",
        resolvedUrl: "https://example.com/dashboard",
      });
      expect(resolved.shouldResume).toBe(true);
      expect(resolved.takeover.status).toBe("completed");
      expect(() =>
        orch.resolveBrowserTakeover(tk.id, {
          status: "completed",
          resolvedBy: "owner",
        }),
      ).toThrow(/already resolved/i);
    } finally {
      coreDb.close();
    }
  });
});
