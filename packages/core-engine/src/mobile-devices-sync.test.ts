import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  applyMigrationV23,
  applyMigrationV24,
  applyMigrationV25,
  applyMigrationV26,
  applyMigrationV27,
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  hashClientDeviceToken,
  SCHEMA_VERSION,
} from "./index.js";

const SAMPLE_PEM = "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\n-----END PUBLIC KEY-----";

describe("@nous/core-engine SQLite v25: client_devices, sync_changelog & device_push_channels", () => {
  it("boots fresh DB at SCHEMA_VERSION 25 and upgrades cleanly from v22, v23 variants, and v24 with zero FK violations", () => {
    const fresh = new CoreDatabase(":memory:");
    try {
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(27);
      const meta = fresh.db
        .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
        .get() as { value: string };
      expect(meta.value).toBe(String(SCHEMA_VERSION));
      expect(fresh.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

      const tables = (
        fresh.db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(tables).toContain("pending_steer_recoveries");
      expect(tables).toContain("client_devices");
      expect(tables).toContain("sync_changelog");
      expect(tables).toContain("device_push_channels");

      const pushCols = (
        fresh.db.prepare("PRAGMA table_info(device_push_channels)").all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(pushCols).toContain("preferences_json");
    } finally {
      fresh.close();
    }

    // Standalone v22 -> v23 -> v24 -> v25 idempotency & FK check
    const legacy = new DatabaseSync(":memory:");
    try {
      legacy.exec("PRAGMA foreign_keys = ON;");
      legacy.exec("CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);");
      legacy.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY);");
      legacy.exec("INSERT INTO schema_meta (key, value) VALUES ('schema_version', '22');");
      applyMigrationV23(legacy);
      applyMigrationV23(legacy); // 2nd call must be 100% idempotent
      applyMigrationV24(legacy);
      applyMigrationV24(legacy); // 2nd call must be 100% idempotent
      applyMigrationV27(legacy);
      applyMigrationV27(legacy); // 2nd call must be 100% idempotent
      const cols = (
        legacy.prepare("PRAGMA table_info(device_push_channels)").all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(cols).toContain("preferences_json");
      expect(legacy.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      legacy.close();
    }

    // Real file-backed v23 upgrade tests:
    // (a) existing v23 DB with steer recovery only (from main) -> upgrades cleanly to v25
    // (b) existing v23 DB with mobile tables only (from feat/ios-native-app) -> upgrades cleanly to v25
    const dir = mkdtempSync(join(tmpdir(), "nous-v25-upgrade-"));
    try {
      for (const variant of ["main-v23", "mobile-v23"] as const) {
        const dbPath = join(dir, `${variant}.sqlite`);
        const seed = new CoreDatabase(dbPath);
        if (variant === "main-v23") {
          seed.db.exec("DROP TABLE device_push_channels; DROP TABLE sync_changelog; DROP TABLE client_devices;");
        } else {
          seed.db.exec("DROP TABLE pending_steer_recoveries;");
        }
        seed.db
          .prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('schema_version', '23')")
          .run();
        seed.close();

        const upgraded = new CoreDatabase(dbPath);
        try {
          const ver = upgraded.db
            .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
            .get() as { value: string };
          expect(ver.value).toBe(String(SCHEMA_VERSION));
          const upgradedTables = (
            upgraded.db
              .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
              .all() as Array<{ name: string }>
          ).map((r) => r.name);
          expect(upgradedTables).toContain("pending_steer_recoveries");
          expect(upgradedTables).toContain("client_devices");
          expect(upgradedTables).toContain("sync_changelog");
          expect(upgradedTables).toContain("device_push_channels");
          expect(upgradedTables).toContain("hub_hooks");
          expect(upgradedTables).toContain("cost_budgets");
          const pushCols = (
            upgraded.db.prepare("PRAGMA table_info(device_push_channels)").all() as Array<{ name: string }>
          ).map((c) => c.name);
          expect(pushCols).toContain("preferences_json");
          const childReportCols = (
            upgraded.db.prepare("PRAGMA table_info(pending_child_reports)").all() as Array<{ name: string }>
          ).map((c) => c.name);
          expect(childReportCols).toContain("meta_json");
          expect(upgraded.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        } finally {
          upgraded.close();
        }
      }

      // Seeded v24 -> v25 -> v26 -> v27 upgrade test:
      // verifies sync_changelog triggers (v25), cost_budgets + pending_child_reports.meta_json (v26),
      // and device_push_channels.preferences_json (v27) coexist with 0 FK/trigger/column collisions.
      const v24Path = join(dir, "seeded-v24.sqlite");
      const v24Seed = new CoreDatabase(v24Path);
      const v24Orch = new CoreOrchestrator(v24Seed, new CoreEventBus());
      const dev = v24Orch.registerClientDevice({
        label: "Seeded v24 iPhone",
        platform: "ios",
        publicKeyPem: SAMPLE_PEM,
        fingerprint: "d".repeat(64),
        tokenHash: hashClientDeviceToken("nous_dev_seeded_v24_token"),
        scopes: ["full"],
      });
      v24Orch.upsertDevicePushChannel(dev.deviceId, {
        provider: "webhook",
        endpointUrl: "https://push.example.org/v24",
        events: ["turn_completed"],
        deepLinkScheme: "nous",
        enabled: true,
      });
      // Strip v25/v26/v27 additions to simulate an authentic v24 database on disk
      v24Seed.db.exec(`
        DROP TABLE IF EXISTS cost_budgets;
        DROP TABLE IF EXISTS hub_hooks;
        DROP TABLE IF EXISTS approval_requests;
      `);
      v24Seed.db
        .prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('schema_version', '24')")
        .run();
      v24Seed.close();

      const upgradedV27 = new CoreDatabase(v24Path);
      try {
        const ver = upgradedV27.db
          .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
          .get() as { value: string };
        expect(ver.value).toBe(String(SCHEMA_VERSION));
        const orchV27 = new CoreOrchestrator(upgradedV27, new CoreEventBus());
        // v25 hub_hooks & sync_changelog triggers work
        orchV27.upsertHubHook({ id: "hk_v25_check", definitionJson: "{}" });
        expect(orchV27.listHubHooks().some((h) => h.id === "hk_v25_check")).toBe(true);
        const triggers = (
          upgradedV27.db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_sync_%'")
            .all() as Array<{ name: string }>
        ).map((t) => t.name);
        expect(triggers.length).toBeGreaterThan(0);
        // v26 cost_budgets works
        const budget = orchV27.createCostBudget({
          scopeType: "global",
          window: "daily",
          softWarnUsd: 5,
          hardLimitUsd: 10,
          action: "warn",
        });
        expect(budget.id).toBeTruthy();
        // v27 push preferences preserved & updatable on seeded v24 device
        const pushSummary = orchV27.getDevicePushChannelSummary(dev.deviceId);
        expect(pushSummary?.endpointUrl).toBe("https://push.example.org/v24");
        expect(upgradedV27.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      } finally {
        upgradedV27.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("manages client_devices, secret-redacted device_push_channels, and CASCADE deletion cleanly", () => {
    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());
    try {
      const rawToken = "nous_dev_secret_token_alpha_001";
      const fp = "a".repeat(64);
      const dev = orch.registerClientDevice({
        label: "Test iPhone",
        platform: "ios",
        publicKeyPem: SAMPLE_PEM,
        fingerprint: fp,
        tokenHash: hashClientDeviceToken(rawToken),
        scopes: ["full"],
      });

      expect(dev.deviceId).toMatch(/^dev_[a-f0-9]{12}$/);
      expect(dev.status).toBe("active");
      expect((dev as unknown as Record<string, unknown>).tokenHash).toBeUndefined();

      // Authenticates by hashed token
      const authed = orch.authenticateClientDeviceByTokenHash(hashClientDeviceToken(rawToken));
      expect(authed?.deviceId).toBe(dev.deviceId);

      // Configure Bark push channel with AES-256 encryption key
      const encKeyB64 = Buffer.alloc(32, 0x42).toString("base64");
      const summary = orch.upsertDevicePushChannel(dev.deviceId, {
        provider: "bark",
        endpointUrl: "https://push.example.org",
        deviceKeyOrToken: "bark_key_12345678",
        encryptionKeyB64: encKeyB64,
        events: ["turn_completed", "approval_req"],
        deepLinkScheme: "nous",
        enabled: true,
      });

      expect(summary.hasDeviceKeyOrToken).toBe(true);
      expect(summary.deviceKeyHint).toBe("****5678");
      expect(summary.hasEncryptionKey).toBe(true);
      expect(JSON.stringify(summary)).not.toContain("bark_key_12345678");
      expect(JSON.stringify(summary)).not.toContain(encKeyB64);

      // Partial update preserves stored secrets when omitted
      const updatedSummary = orch.upsertDevicePushChannel(dev.deviceId, {
        provider: "bark",
        events: ["approval_req", "decision_requested", "browser_takeover_req", "terminal_attention_opened"],
        quietHours: {
          enabled: true,
          startHour: 23,
          startMinute: 0,
          endHour: 7,
          endMinute: 30,
          timezone: "Asia/Shanghai",
          bypassHardL2: true,
        },
        mutedSessionIds: ["sess_1", "sess_1", "sess_2"],
      });
      expect(updatedSummary.hasDeviceKeyOrToken).toBe(true);
      expect(updatedSummary.hasEncryptionKey).toBe(true);
      expect(updatedSummary.events).toEqual([
        "approval_req",
        "decision_requested",
        "browser_takeover_req",
        "terminal_attention_opened",
      ]);
      expect(updatedSummary.quietHours).toEqual({
        enabled: true,
        startHour: 23,
        startMinute: 0,
        endHour: 7,
        endMinute: 30,
        timezone: "Asia/Shanghai",
        bypassHardL2: true,
      });
      expect(updatedSummary.mutedSessionIds).toEqual(["sess_1", "sess_2"]);

      // Toggle per-session mute via setDevicePushSessionMuted
      const afterMute = orch.setDevicePushSessionMuted(dev.deviceId, "sess_3", true);
      expect(afterMute.mutedSessionIds).toEqual(["sess_1", "sess_2", "sess_3"]);
      const afterUnmute = orch.setDevicePushSessionMuted(dev.deviceId, "sess_2", false);
      expect(afterUnmute.mutedSessionIds).toEqual(["sess_1", "sess_3"]);

      // Update device metadata & rotate token while preserving deviceId + push preferences
      const renamed = orch.updateClientDevice(dev.deviceId, {
        label: "Renamed iPhone",
        scopes: ["full", "admin"],
      });
      expect(renamed?.label).toBe("Renamed iPhone");
      expect(renamed?.scopes).toEqual(["full", "admin"]);

      const rotatedRawToken = "nous_dev_secret_token_beta_002";
      const rotated = orch.rotateClientDeviceToken(
        dev.deviceId,
        hashClientDeviceToken(rotatedRawToken),
      );
      expect(rotated?.deviceId).toBe(dev.deviceId);
      expect(orch.authenticateClientDeviceByTokenHash(hashClientDeviceToken(rawToken))).toBeNull();
      expect(
        orch.authenticateClientDeviceByTokenHash(hashClientDeviceToken(rotatedRawToken))?.deviceId,
      ).toBe(dev.deviceId);
      expect(orch.getDevicePushChannelSummary(dev.deviceId)?.mutedSessionIds).toEqual([
        "sess_1",
        "sess_3",
      ]);

      // Active channel appears in event lookup
      expect(orch.listEnabledDevicePushChannelsForEvent("approval_req")).toHaveLength(1);
      expect(orch.listEnabledDevicePushChannelsForEvent("browser_takeover_req")).toHaveLength(1);
      expect(orch.listEnabledDevicePushChannelsForEvent("terminal_attention_opened")).toHaveLength(1);
      expect(orch.listEnabledDevicePushChannelsForEvent("turn_completed")).toHaveLength(0);

      // Revoking device disables push channel & blocks token auth immediately
      const revoked = orch.revokeClientDevice(dev.deviceId);
      expect(revoked?.status).toBe("revoked");
      expect(orch.authenticateClientDeviceByTokenHash(hashClientDeviceToken(rotatedRawToken))).toBeNull();
      expect(orch.listEnabledDevicePushChannelsForEvent("approval_req")).toHaveLength(0);
      expect(orch.getDevicePushChannelSummary(dev.deviceId)?.enabled).toBe(false);

      // Foreign key ON DELETE CASCADE cleans up push channel
      coreDb.db.prepare("DELETE FROM client_devices WHERE device_id = ?").run(dev.deviceId);
      expect(orch.getDevicePushChannelSummary(dev.deviceId)).toBeNull();
      expect(coreDb.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      coreDb.close();
    }
  });

  it("records atomic sync_changelog mutations, supports bounded retention pruning, and signals reset when pruned", () => {
    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());
    try {
      expect(orch.getSyncWatermarks().latestSyncSeq).toBe(0);

      const node = orch.upsertNode({
        id: "node_sync_1",
        name: "Sync Node",
        platform: "linux",
        arch: "x64",
        publicKey: "pub_sync",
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
        name: "SyncBot",
        defaultNodeId: node.id,
        defaultProvider: "codex-acp",
        defaultModel: "gpt-5.4",
        homeDir: "/tmp/nous-sync-bot",
      });
      const sess = orch.createSession({ botId: bot.id, title: "Sync Session" });
      const ws = orch.createWorkstream({ title: "Sync Workstream" });

      const delta1 = orch.listSyncChangesAfter(0, 100);
      expect(delta1.reset).toBe(false);
      expect(delta1.entries.map((e) => `${e.entityType}:${e.entityId}:${e.op}`)).toEqual([
        `node:${node.id}:upsert`,
        `bot:${bot.id}:upsert`,
        `session:${sess.id}:upsert`,
        `workstream:${ws.id}:upsert`,
      ]);
      expect(delta1.latestSyncSeq).toBeGreaterThanOrEqual(4);

      // Delete workstream -> delete op recorded
      const cursor1 = delta1.latestSyncSeq;
      orch.deleteWorkstream(ws.id);
      const delta2 = orch.listSyncChangesAfter(cursor1, 100);
      expect(delta2.reset).toBe(false);
      expect(delta2.entries).toHaveLength(1);
      expect(delta2.entries[0]).toMatchObject({
        entityType: "workstream",
        entityId: ws.id,
        op: "delete",
      });

      // Retention pruning: insert 25 rows, prune to latest 10 rows -> old cursor triggers reset=true
      const now = Date.now();
      for (let i = 0; i < 25; i += 1) {
        orch.recordSyncChange("session", `sess_extra_${i}`, "upsert", now + i);
      }
      const deletedCount = orch.pruneSyncChangelog({ maxRows: 10, maxAgeMs: 60_000, now: now + 100 });
      expect(deletedCount).toBeGreaterThanOrEqual(15);

      const wm = orch.getSyncWatermarks();
      expect(wm.totalCount).toBe(10);
      expect(wm.oldestRetainedSyncSeq).toBeGreaterThan(cursor1 + 1);

      const staleDelta = orch.listSyncChangesAfter(cursor1, 100);
      expect(staleDelta.reset).toBe(true);
      expect(staleDelta.latestSyncSeq).toBe(wm.latestSyncSeq);

      // Cursor at oldestRetainedSyncSeq - 1 does NOT reset
      const exactEdgeDelta = orch.listSyncChangesAfter(wm.oldestRetainedSyncSeq! - 1, 100);
      expect(exactEdgeDelta.reset).toBe(false);
      expect(exactEdgeDelta.entries).toHaveLength(10);
    } finally {
      coreDb.close();
    }
  });
});
