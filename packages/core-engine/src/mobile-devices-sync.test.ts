import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  applyMigrationV23,
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  hashClientDeviceToken,
  SCHEMA_VERSION,
} from "./index.js";

const SAMPLE_PEM = "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\n-----END PUBLIC KEY-----";

describe("@nous/core-engine SQLite v23: client_devices, sync_changelog & device_push_channels", () => {
  it("boots fresh DB at SCHEMA_VERSION 23 and upgrades cleanly from v22 with zero FK violations", () => {
    const fresh = new CoreDatabase(":memory:");
    try {
      expect(SCHEMA_VERSION).toBe(23);
      const meta = fresh.db
        .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
        .get() as { value: string };
      expect(meta.value).toBe("23");
      expect(fresh.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

      const tables = (
        fresh.db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(tables).toContain("client_devices");
      expect(tables).toContain("sync_changelog");
      expect(tables).toContain("device_push_channels");
    } finally {
      fresh.close();
    }

    // Standalone v22 -> v23 idempotency & FK check
    const legacy = new DatabaseSync(":memory:");
    try {
      legacy.exec("PRAGMA foreign_keys = ON;");
      legacy.exec("CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);");
      legacy.exec("INSERT INTO schema_meta (key, value) VALUES ('schema_version', '22');");
      applyMigrationV23(legacy);
      applyMigrationV23(legacy); // 2nd call must be 100% idempotent
      expect(legacy.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      legacy.close();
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
        events: ["approval_req", "decision_requested"],
      });
      expect(updatedSummary.hasDeviceKeyOrToken).toBe(true);
      expect(updatedSummary.hasEncryptionKey).toBe(true);
      expect(updatedSummary.events).toEqual(["approval_req", "decision_requested"]);

      // Active channel appears in event lookup
      expect(orch.listEnabledDevicePushChannelsForEvent("approval_req")).toHaveLength(1);
      expect(orch.listEnabledDevicePushChannelsForEvent("turn_completed")).toHaveLength(0);

      // Revoking device disables push channel & blocks token auth immediately
      const revoked = orch.revokeClientDevice(dev.deviceId);
      expect(revoked?.status).toBe("revoked");
      expect(orch.authenticateClientDeviceByTokenHash(hashClientDeviceToken(rawToken))).toBeNull();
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
