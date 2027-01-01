import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  applyMigrationV18,
  applyMigrationV47,
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  SCHEMA_VERSION,
  type SessionLifecycleEvent,
} from "./index.js";

describe("@nous/core-engine Wave 3B: SQLite v18, hub_hook_runs, and relay_peers", () => {
  it("applies v18 migration standalone and idempotently, and sets SCHEMA_VERSION >= 18", () => {
    // 1. Standalone v18 migration on bare DB (works cleanly on top of v16 OR v17)
    const bareDb = new DatabaseSync(":memory:");
    try {
      applyMigrationV18(bareDb);
      // Second call must be 100% idempotent
      applyMigrationV18(bareDb);

      const tables = bareDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as Array<{ name: string }>;
      expect(tables.map((t) => t.name)).toContain("hub_hook_runs");
      expect(tables.map((t) => t.name)).toContain("relay_peers");

      const indexes = bareDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name")
        .all() as Array<{ name: string }>;
      const indexNames = indexes.map((i) => i.name);
      expect(indexNames).toContain("idx_hub_hook_runs_event_created");
      expect(indexNames).toContain("idx_hub_hook_runs_session_created");
    } finally {
      bareDb.close();
    }

    // 2. Full CoreDatabase bootstrap sets SCHEMA_VERSION >= 18
    const coreDb = new CoreDatabase(":memory:");
    try {
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(18);
      const meta = coreDb.db
        .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
        .get() as { value: string };
      expect(meta.value).toBe(String(SCHEMA_VERSION));
    } finally {
      coreDb.close();
    }
  });

  it("persists, filters, paginates, aggregates, and prunes hub_hook_runs", () => {
    const coreDb = new CoreDatabase(":memory:");
    const eventBus = new CoreEventBus();
    const orch = new CoreOrchestrator(coreDb, eventBus);

    try {
      const t0 = 1_700_000_000_000;
      orch.recordHookRun({
        hookId: "guard-1",
        hookKind: "guard",
        eventName: "before_tool_call",
        sessionId: "sess_a",
        botId: "bot_1",
        toolName: "nous_channel_send",
        outcome: "deny",
        reason: "Blocked outbound channel send",
        durationMs: 4,
        createdAt: t0 + 1,
      });
      orch.recordHookRun({
        hookId: "guard-1",
        hookKind: "guard",
        eventName: "before_tool_call",
        sessionId: "sess_a",
        botId: "bot_1",
        toolName: "nous_workstream_write_doc",
        outcome: "escalate_l2",
        reason: "Requires owner sign-off",
        durationMs: 7,
        createdAt: t0 + 2,
      });
      orch.recordHookRun({
        hookId: "obs-1",
        hookKind: "observer",
        eventName: "after_turn",
        sessionId: "sess_b",
        botId: "bot_2",
        outcome: "observed",
        durationMs: 2,
        createdAt: t0 + 3,
      });

      const all = orch.listHookRuns({ limit: 10 });
      expect(all.total).toBe(3);
      expect(all.runs[0]?.hookId).toBe("obs-1");
      expect(all.runs[2]?.outcome).toBe("deny");

      const byEvent = orch.listHookRuns({ eventName: "before_tool_call" });
      expect(byEvent.total).toBe(2);
      expect(byEvent.runs.every((r) => r.eventName === "before_tool_call")).toBe(true);

      const bySession = orch.listHookRuns({ sessionId: "sess_a", limit: 1, offset: 1 });
      expect(bySession.total).toBe(2);
      expect(bySession.runs).toHaveLength(1);
      expect(bySession.runs[0]?.outcome).toBe("deny");

      const stats = orch.getHookRunStats("guard-1");
      expect(stats.totalRuns).toBe(2);
      expect(stats.denyCount).toBe(1);
      expect(stats.escalateL2Count).toBe(1);
      expect(stats.lastRunAt).toBe(t0 + 2);

      // Prune to keep only 2 most recent rows
      const pruned = orch.pruneExcessHookRuns(2);
      expect(pruned).toBe(1);
      expect(orch.listHookRuns().total).toBe(2);
    } finally {
      coreDb.close();
    }
  });

  it("manages relay_peers lifecycle (pair, unique fingerprint, touch lastSeen, revoke) and session lifecycle callbacks", () => {
    const coreDb = new CoreDatabase(":memory:");
    const eventBus = new CoreEventBus();
    const orch = new CoreOrchestrator(coreDb, eventBus);

    try {
      const fp1 = "a".repeat(64);
      const fp2 = "b".repeat(64);
      const p1 = orch.pairRelayPeer({
        peerId: "peer_laptop",
        label: "Personal Laptop",
        publicKeyPem: "-----BEGIN PUBLIC KEY-----\nTEST1\n-----END PUBLIC KEY-----",
        fingerprint: fp1,
      });
      expect(p1.status).toBe("active");
      expect(p1.lastSeenAt).toBeNull();
      expect(p1.revokedAt).toBeNull();

      // Duplicate fingerprint rejected
      expect(() =>
        orch.pairRelayPeer({
          label: "Dup",
          publicKeyPem: "-----BEGIN PUBLIC KEY-----\nTEST1\n-----END PUBLIC KEY-----",
          fingerprint: fp1,
        }),
      ).toThrow(/RELAY_PEER_DUPLICATE_FINGERPRINT|already registered/);

      const p2 = orch.pairRelayPeer({
        peerId: "peer_phone",
        label: "Personal Phone",
        publicKeyPem: "-----BEGIN PUBLIC KEY-----\nTEST2\n-----END PUBLIC KEY-----",
        fingerprint: fp2,
      });
      expect(orch.getRelayPeerByFingerprint(fp2)?.peerId).toBe(p2.peerId);
      expect(orch.listRelayPeers()).toHaveLength(2);

      // Touch lastSeen
      const seenTs = Date.now() + 1000;
      expect(orch.touchRelayPeerLastSeen("peer_laptop", seenTs)).toBe(true);
      expect(orch.getRelayPeer("peer_laptop")?.lastSeenAt).toBe(seenTs);

      // Revoke peer
      const revoked = orch.revokeRelayPeer("peer_laptop", seenTs + 500);
      expect(revoked?.status).toBe("revoked");
      expect(revoked?.revokedAt).toBe(seenTs + 500);
      expect(orch.listRelayPeers({ status: "active" })).toHaveLength(1);
      expect(orch.listRelayPeers({ status: "revoked" })).toHaveLength(1);
      expect(orch.touchRelayPeerLastSeen("peer_laptop", seenTs + 1000)).toBe(false);

      // Session lifecycle callback fires for createSession, archive, and deleteSession
      const lifecycleEvents: SessionLifecycleEvent[] = [];
      const unsub = orch.onSessionLifecycle((e) => lifecycleEvents.push(e));
      orch.upsertNode({
        id: "node_1",
        name: "Local",
        platform: "linux",
        arch: "x64",
        publicKey: "pub",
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
        id: "bot_1",
        name: "Test Bot",
        defaultNodeId: "node_1",
        defaultProvider: "codex-acp",
        defaultModel: "gpt-5.4",
        homeDir: "/tmp/test-home",
      });
      const sess = orch.createSession({ botId: bot.id, title: "Lifecycle Test" });
      orch.updateSession(sess.id, { archived: true });
      orch.deleteSession(sess.id);
      unsub();

      expect(lifecycleEvents.map((e) => e.kind)).toEqual([
        "session_created",
        "session_closed",
        "session_closed",
      ]);
      expect(lifecycleEvents[0]?.sessionId).toBe(sess.id);
    } finally {
      coreDb.close();
    }
  });

  it("applies v47 migration idempotently, preserves existing relay_peers as ['full'], and supports updateRelayPeer + revocation guards", () => {
    // 1. Standalone v47 upgrade on top of pre-v47 v18 table preserves existing rows as ["full"]
    const bareDb = new DatabaseSync(":memory:");
    try {
      applyMigrationV18(bareDb);
      const legacyFp = "c".repeat(64);
      bareDb
        .prepare(
          `INSERT INTO relay_peers (
             peer_id, label, public_key_pem, fingerprint, status, paired_at, last_seen_at, revoked_at
           ) VALUES (?, ?, ?, ?, 'active', ?, NULL, NULL)`,
        )
        .run("peer_legacy", "Legacy Proxy", "-----BEGIN PUBLIC KEY-----\nLEG\n-----END PUBLIC KEY-----", legacyFp, 1_700_000_000_000);

      applyMigrationV47(bareDb);
      // Second call must be 100% idempotent
      applyMigrationV47(bareDb);

      const migratedRow = bareDb
        .prepare("SELECT scopes_json FROM relay_peers WHERE peer_id = ?")
        .get("peer_legacy") as { scopes_json: string };
      expect(JSON.parse(migratedRow.scopes_json)).toEqual(["full"]);
    } finally {
      bareDb.close();
    }

    // 2. Full orchestrator CRUD: default ["full"], explicit opt-in scopes, updateRelayPeer, and revoked guard
    const coreDb = new CoreDatabase(":memory:");
    const eventBus = new CoreEventBus();
    const orch = new CoreOrchestrator(coreDb, eventBus);

    try {
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(47);

      const fpDefault = "d".repeat(64);
      const defaultPeer = orch.pairRelayPeer({
        peerId: "peer_default",
        label: "Default Proxy Peer",
        publicKeyPem: "-----BEGIN PUBLIC KEY-----\nDEF\n-----END PUBLIC KEY-----",
        fingerprint: fpDefault,
      });
      expect(defaultPeer.scopes).toEqual(["full"]);
      expect(orch.getRelayPeer("peer_default")?.scopes).toEqual(["full"]);

      const fpAdmin = "e".repeat(64);
      const adminPeer = orch.pairRelayPeer({
        peerId: "peer_admin",
        label: "Opt-In Admin Proxy",
        publicKeyPem: "-----BEGIN PUBLIC KEY-----\nADM\n-----END PUBLIC KEY-----",
        fingerprint: fpAdmin,
        scopes: ["full", "admin", "admin"],
      });
      expect(adminPeer.scopes).toEqual(["full", "admin"]);

      // Update label + scopes via updateRelayPeer
      const updated = orch.updateRelayPeer("peer_default", {
        label: "Trusted Admin Proxy",
        scopes: ["full", "admin"],
      });
      expect(updated?.label).toBe("Trusted Admin Proxy");
      expect(updated?.scopes).toEqual(["full", "admin"]);
      expect(orch.getRelayPeer("peer_default")?.scopes).toEqual(["full", "admin"]);

      // Downgrade back to ["full"]
      const downgraded = orch.updateRelayPeer("peer_default", {
        scopes: ["full"],
      });
      expect(downgraded?.label).toBe("Trusted Admin Proxy");
      expect(downgraded?.scopes).toEqual(["full"]);

      // Unknown peer returns null
      expect(orch.updateRelayPeer("peer_missing", { label: "Nope" })).toBeNull();

      // Revoked peer cannot be updated
      const revoked = orch.revokeRelayPeer("peer_default");
      expect(revoked?.status).toBe("revoked");
      expect(revoked?.scopes).toEqual(["full"]);
      expect(() =>
        orch.updateRelayPeer("peer_default", { scopes: ["full", "admin"] }),
      ).toThrow(/RELAY_PEER_REVOKED|revoked/i);
    } finally {
      coreDb.close();
    }
  });
});
