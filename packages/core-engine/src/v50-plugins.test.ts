import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { CoreDatabase, SCHEMA_VERSION } from "./database.js";
import { CoreEventBus } from "./event-bus.js";
import { applyMigrationV50 } from "./migrations/v50-plugins.js";
import { CoreOrchestrator, GuardrailError } from "./orchestrator.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Migration v50 & PluginStoreService (SQLite WAL)", () => {
  it("applies migration v50 idempotently on a legacy v49 database and sets SCHEMA_VERSION >= 50", () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-v50-plugins-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "legacy.sqlite");

    // Bootstrap fresh DB, then simulate downgrade to v49 and drop v50 tables
    const initial = new CoreDatabase(dbPath);
    initial.db.exec(`
      DROP TABLE IF EXISTS plugin_kv;
      DROP TABLE IF EXISTS plugin_snapshots;
      DROP TABLE IF EXISTS plugin_states;
      UPDATE schema_meta SET value = '49' WHERE key = 'schema_version';
    `);
    initial.close();

    // Standalone migration v50 called twice (idempotency check)
    const raw = new DatabaseSync(dbPath);
    applyMigrationV50(raw);
    applyMigrationV50(raw);
    raw.close();

    // Full CoreDatabase bootstrap upgrades schema_version cleanly
    const upgraded = new CoreDatabase(dbPath);
    try {
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(50);
      const ver = upgraded.db
        .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
        .get() as { value: string };
      expect(Number(ver.value)).toBe(SCHEMA_VERSION);

      const fkViolations = upgraded.db.prepare("PRAGMA foreign_key_check").all();
      expect(fkViolations).toEqual([]);

      const tables = upgraded.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('plugin_states', 'plugin_snapshots', 'plugin_kv') ORDER BY name",
        )
        .all() as Array<{ name: string }>;
      expect(tables.map((t) => t.name)).toEqual([
        "plugin_kv",
        "plugin_snapshots",
        "plugin_states",
      ]);
    } finally {
      upgraded.close();
    }
  });

  it("supports full CRUD for plugin_states, plugin_snapshots, and plugin_kv with strict validation", () => {
    const db = new CoreDatabase(":memory:");
    const orchestrator = new CoreOrchestrator(db, new CoreEventBus());
    try {
      // 1. plugin_states
      const created = orchestrator.upsertPluginState({
        pluginId: "demo-board",
        enabled: false,
        approvedPermissionsHash: "hash-v1",
        config: { refreshMode: "auto" },
        slotDefaults: { "workstreams.tab": "overview" },
        now: 1000,
      });
      expect(created).toEqual({
        pluginId: "demo-board",
        enabled: false,
        approvedPermissionsHash: "hash-v1",
        config: { refreshMode: "auto" },
        slotDefaults: { "workstreams.tab": "overview" },
        installedAt: 1000,
        updatedAt: 1000,
      });

      // Partial update preserves installedAt and unspecified fields
      const updated = orchestrator.upsertPluginState({
        pluginId: "demo-board",
        enabled: true,
        now: 2500,
      });
      expect(updated.enabled).toBe(true);
      expect(updated.approvedPermissionsHash).toBe("hash-v1");
      expect(updated.config).toEqual({ refreshMode: "auto" });
      expect(updated.installedAt).toBe(1000);
      expect(updated.updatedAt).toBe(2500);
      expect(orchestrator.listPluginStates()).toHaveLength(1);
      expect(orchestrator.getPluginState("demo-board")).toEqual(updated);

      // 2. plugin_snapshots (isolated by scopeKey)
      const snapDefault = orchestrator.upsertPluginSnapshot({
        pluginId: "demo-board",
        sourceId: "feed",
        status: "ok",
        payload: { items: [1, 2, 3] },
        summary: [{ label: "Items", count: 3, tone: "ok" }],
        fetchedAt: 3000,
        expiresAt: 63_000,
        durationMs: 42,
      });
      const snapScoped = orchestrator.upsertPluginSnapshot({
        pluginId: "demo-board",
        sourceId: "feed",
        scopeKey: "ws-123",
        status: "error",
        payload: null,
        error: "timeout",
        fetchedAt: 3100,
        expiresAt: null,
        durationMs: 5000,
      });
      expect(orchestrator.getPluginSnapshot("demo-board", "feed")).toEqual(snapDefault);
      expect(orchestrator.getPluginSnapshot("demo-board", "feed", "ws-123")).toEqual(snapScoped);
      expect(orchestrator.listPluginSnapshots("demo-board")).toHaveLength(2);
      expect(orchestrator.deletePluginSnapshots("demo-board")).toBe(2);
      expect(orchestrator.listPluginSnapshots("demo-board")).toHaveLength(0);

      // 3. plugin_kv
      const kv = orchestrator.setPluginKv("demo-board", "prefs.filter", { sort: "desc" }, 4000);
      expect(kv).toEqual({
        pluginId: "demo-board",
        key: "prefs.filter",
        value: { sort: "desc" },
        updatedAt: 4000,
      });
      expect(orchestrator.getPluginKv("demo-board", "prefs.filter")).toEqual(kv);
      expect(orchestrator.listPluginKv("demo-board")).toEqual([kv]);
      expect(orchestrator.deletePluginKv("demo-board", "prefs.filter")).toBe(true);
      expect(orchestrator.getPluginKv("demo-board", "prefs.filter")).toBeNull();

      // 4. Guardrail validations
      expect(() => orchestrator.getPluginState("../bad")).toThrow(GuardrailError);
      expect(() => orchestrator.setPluginKv("demo-board", "", "x")).toThrow(GuardrailError);
      expect(() =>
        orchestrator.setPluginKv("demo-board", "huge", "a".repeat(300 * 1024)),
      ).toThrow(GuardrailError);

      expect(orchestrator.deletePluginState("demo-board")).toBe(true);
      expect(orchestrator.getPluginState("demo-board")).toBeNull();
    } finally {
      db.close();
    }
  });
});
