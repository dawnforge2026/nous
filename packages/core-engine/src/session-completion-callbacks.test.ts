import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  applyMigrationV22,
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  SCHEMA_VERSION,
} from "./index.js";

function seedSession(orch: CoreOrchestrator) {
  orch.upsertNode({
    id: "node-cb-1",
    name: "Target Node",
    platform: "linux",
    arch: "x64",
    publicKey: "pub-cb-1",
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
    name: "MaintainerBot",
    defaultNodeId: "node-cb-1",
    defaultProvider: "codex-acp",
    defaultModel: "gpt-5.4",
    permissionPolicy: "L1",
    homeDir: "/workspaces/target",
    tokenBudgetPerRoot: 0,
  });
  const session = orch.createSession({
    botId: bot.id,
    title: "Target Federated Session",
    branchName: "feat/callback-v22",
  });
  return { bot, session };
}

describe("@nous/core-engine SQLite v22: session_completion_callbacks, rollover migration & outbox serialization", () => {
  it("applies v22 migration cleanly and idempotently with zero PRAGMA foreign_key_check errors and SCHEMA_VERSION = 22", () => {
    const standalone = new DatabaseSync(":memory:");
    try {
      standalone.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY);");
      applyMigrationV22(standalone);
      applyMigrationV22(standalone);

      const cols = (
        standalone.prepare("PRAGMA table_info(session_completion_callbacks)").all() as Array<{
          name: string;
        }>
      ).map((c) => c.name);
      expect(cols).toEqual([
        "id",
        "session_id",
        "callback_url",
        "callback_token",
        "last_sent_step_count",
        "last_sent_at",
        "terminal_sent_at",
        "created_at",
        "updated_at",
      ]);

      const indexes = (
        standalone
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(indexes).toContain("idx_session_completion_callbacks_session");

      const fkCheck = standalone.prepare("PRAGMA foreign_key_check").all();
      expect(fkCheck).toEqual([]);
    } finally {
      standalone.close();
    }

    const coreDb = new CoreDatabase(":memory:");
    try {
      expect(SCHEMA_VERSION).toBe(22);
      const meta = coreDb.db
        .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
        .get() as { value: string };
      expect(meta.value).toBe("22");
      expect(coreDb.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      coreDb.close();
    }
  }, 20_000);

  it("supports callback CRUD, rejects unsafe URLs/empty tokens, throttles progress callbacks, retires pending progress on terminal, and wipes callback_token on terminal delivery", () => {
    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());
    try {
      const { session } = seedSession(orch);

      // Unsafe URL or empty token rejected
      expect(() =>
        orch.registerSessionCompletionCallback({
          sessionId: session.id,
          url: "javascript:alert(1)",
          token: "extcb_123",
        }),
      ).toThrow();
      expect(() =>
        orch.registerSessionCompletionCallback({
          sessionId: session.id,
          url: "https://user:pass@caller.example.com/api/v1/federation/callbacks/extdel_1",
          token: "extcb_123",
        }),
      ).toThrow();
      expect(() =>
        orch.registerSessionCompletionCallback({
          sessionId: session.id,
          url: "http://127.0.0.1:8787/api/v1/federation/callbacks/extdel_1",
          token: "   ",
        }),
      ).toThrow();

      // Register & idempotent token refresh for same (sessionId, callbackUrl)
      const cb1 = orch.registerSessionCompletionCallback({
        sessionId: session.id,
        url: "http://127.0.0.1:8787/api/v1/federation/callbacks/extdel_1",
        token: "extcb_first_token",
        now: 1_000,
      });
      const cb1Updated = orch.registerSessionCompletionCallback({
        sessionId: session.id,
        url: "http://127.0.0.1:8787/api/v1/federation/callbacks/extdel_1",
        token: "extcb_refreshed_token",
        now: 1_500,
      });
      expect(cb1Updated.id).toBe(cb1.id);
      expect(cb1Updated.callbackToken).toBe("extcb_refreshed_token");
      expect(orch.listSessionCompletionCallbacks(session.id, { activeOnly: true })).toHaveLength(1);

      // First step advance enqueues immediately (last_sent_at was null)
      const p1 = orch.enqueueFederationProgressCallbacksIfDue({
        sessionId: session.id,
        generation: 1,
        stepCount: 1,
        branchName: "feat/callback-v22",
        minIntervalMs: 15_000,
        now: 2_000,
      });
      expect(p1).toHaveLength(1);

      // Verify callback_token is NEVER persisted in outbox_effects.payload_json
      const rawOutbox = coreDb.db
        .prepare("SELECT payload_json, status FROM outbox_effects WHERE id = ?")
        .get(p1[0]!) as { payload_json: string; status: string };
      expect(rawOutbox.payload_json).not.toContain("extcb_refreshed_token");
      expect(JSON.parse(rawOutbox.payload_json)).toMatchObject({
        callbackId: cb1.id,
        sessionId: session.id,
        terminal: false,
        body: { status: "running", stepCount: 1, branchName: "feat/callback-v22" },
      });

      // Step 2 within 15s throttle window -> skipped
      const p2 = orch.enqueueFederationProgressCallbacksIfDue({
        sessionId: session.id,
        generation: 1,
        stepCount: 2,
        minIntervalMs: 15_000,
        now: 10_000,
      });
      expect(p2).toEqual([]);

      // Enqueueing terminal callback retires superseded pending progress effect and inserts terminal effect
      const term = orch.enqueueFederationTerminalCallbacksForSession({
        sessionId: session.id,
        generation: 1,
        status: "completed",
        stepCount: 4,
        summary: "Finished cleanly",
        branchName: "feat/callback-v22",
        prUrl: "https://github.com/example/nous/pull/77",
        now: 12_000,
      });
      expect(term).toHaveLength(1);

      const retiredProgress = coreDb.db
        .prepare("SELECT status FROM outbox_effects WHERE id = ?")
        .get(p1[0]!) as { status: string };
      expect(retiredProgress.status).toBe("retired");

      // Duplicate terminal call while terminal effect is pending -> deduplicated
      const dupTerm = orch.enqueueFederationTerminalCallbacksForSession({
        sessionId: session.id,
        generation: 1,
        status: "cancelled",
        stepCount: 4,
        now: 12_500,
      });
      expect(dupTerm).toEqual([]);

      // Claiming outbox delivers terminal effect, then marking delivered wipes callback_token = ""
      const claimed = orch.claimPendingOutbox("channel", 10, 12_600);
      expect(claimed).toHaveLength(1);
      expect(claimed[0]!.effectType).toBe("federation.notify_callback");
      expect(JSON.stringify(claimed[0]!.payload)).not.toContain("extcb_refreshed_token");

      expect(orch.markSessionCompletionCallbackTerminalDelivered(cb1.id, 13_000)).toBe(true);
      const afterWipe = orch.getSessionCompletionCallback(cb1.id)!;
      expect(afterWipe.terminalSentAt).toBe(13_000);
      expect(afterWipe.callbackToken).toBe("");
      expect(orch.listSessionCompletionCallbacks(session.id, { activeOnly: true })).toEqual([]);
      expect(coreDb.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      coreDb.close();
    }
  });

  it("atomically migrates active completion callbacks to successor session during hard rollover while leaving delivered rows on predecessor", () => {
    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());
    try {
      const { session } = seedSession(orch);

      // Register one delivered (historical) callback and one active callback
      const deliveredCb = orch.registerSessionCompletionCallback({
        sessionId: session.id,
        url: "http://127.0.0.1:8787/api/v1/federation/callbacks/extdel_old",
        token: "extcb_old_token",
        now: 1_000,
      });
      orch.markSessionCompletionCallbackTerminalDelivered(deliveredCb.id, 1_500);

      const activeCb = orch.registerSessionCompletionCallback({
        sessionId: session.id,
        url: "http://127.0.0.1:8787/api/v1/federation/callbacks/extdel_live",
        token: "extcb_live_token",
        now: 2_000,
      });

      // Push session over 80% context window so next submitTurn triggers automatic hard rollover
      coreDb.db
        .prepare("UPDATE sessions SET peak_context_tokens = context_window_tokens WHERE id = ?")
        .run(session.id);

      const receipt = orch.submitTurn({
        callerId: "test",
        requestId: "req-rollover-cb-1",
        sessionId: session.id,
        userPrompt: "Continue after rollover",
        cwd: "/workspaces/target",
      });

      expect(receipt.rolledOverFrom).toBe(session.id);
      expect(receipt.sessionId).not.toBe(session.id);

      // Active callback migrated to successor; delivered callback stayed on predecessor
      const oldCbs = orch.listSessionCompletionCallbacks(session.id);
      expect(oldCbs.map((c) => c.id)).toEqual([deliveredCb.id]);
      expect(oldCbs[0]!.callbackToken).toBe("");

      const newCbs = orch.listSessionCompletionCallbacks(receipt.sessionId);
      expect(newCbs.map((c) => c.id)).toEqual([activeCb.id]);
      expect(newCbs[0]!.callbackToken).toBe("extcb_live_token");
      expect(newCbs[0]!.terminalSentAt).toBeNull();

      // Submitting a follow-up turn with completionCallback on rolled-over successor attaches atomically
      // without leaking callback token into session_events, mutation_receipts, or turn outbox
      const turn2Sess = orch.createSession({ botId: session.botId, title: "Turn Callback Atomic" });
      const t2 = orch.submitTurn({
        callerId: "test",
        requestId: "req-turn-cb-atomic",
        sessionId: turn2Sess.id,
        userPrompt: "Run task",
        cwd: "/workspaces/target",
        completionCallback: {
          url: "http://127.0.0.1:8787/api/v1/federation/callbacks/extdel_atomic",
          token: "extcb_super_secret_atomic_token",
        },
      });
      expect(JSON.stringify(t2)).not.toContain("extcb_super_secret_atomic_token");

      const allEventsRaw = JSON.stringify(
        coreDb.db.prepare("SELECT payload_json FROM session_events WHERE session_id = ?").all(turn2Sess.id),
      );
      expect(allEventsRaw).not.toContain("extcb_super_secret_atomic_token");

      const allReceiptsRaw = JSON.stringify(
        coreDb.db.prepare("SELECT receipt_json FROM mutation_receipts WHERE request_id = ?").all("req-turn-cb-atomic"),
      );
      expect(allReceiptsRaw).not.toContain("extcb_super_secret_atomic_token");

      const turnOutboxRaw = JSON.stringify(
        coreDb.db.prepare("SELECT payload_json FROM outbox_effects WHERE session_id = ?").all(turn2Sess.id),
      );
      expect(turnOutboxRaw).not.toContain("extcb_super_secret_atomic_token");

      const registeredOnTurn2 = orch.listSessionCompletionCallbacks(turn2Sess.id, { activeOnly: true });
      expect(registeredOnTurn2).toHaveLength(1);
      expect(registeredOnTurn2[0]!.callbackToken).toBe("extcb_super_secret_atomic_token");

      // Deleting session cleans up completion callbacks cleanly
      orch.deleteSession(turn2Sess.id);
      expect(orch.listSessionCompletionCallbacks(turn2Sess.id)).toEqual([]);
      expect(coreDb.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      coreDb.close();
    }
  });
});
