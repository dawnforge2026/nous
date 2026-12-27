import { describe, expect, it } from "vitest";
import { CoreDatabase, CoreEventBus, CoreOrchestrator, SCHEMA_VERSION } from "./index.js";

function seedSession(orch: CoreOrchestrator) {
  orch.upsertNode({
    id: "node-1",
    name: "Node 1",
    platform: "linux",
    arch: "x64",
    publicKey: "pk",
    status: "online",
    capabilities: {
      acpProviders: ["codex-acp"],
      herdrCore: false,
      agentBrowser: false,
      osSandbox: "none",
      cow: "none",
    },
    allowedRoots: ["/tmp"],
  });
  const bot = orch.createBot({
    id: "bot-1",
    name: "SteerTestBot",
    defaultNodeId: "node-1",
    defaultProvider: "codex-acp",
    defaultModel: "gpt-5.4",
    homeDir: "/tmp",
    permissionPolicy: "L1",
  });
  const session = orch.createSession({ botId: bot.id, title: "Steer Recovery Core Test" });
  return { bot, session };
}

describe("@nous/core-engine SQLite v23: pending_steer_recoveries & steer consumption tracking", () => {
  it("applies v23 migration cleanly with SCHEMA_VERSION >= 23 and zero FK errors", () => {
    const coreDb = new CoreDatabase(":memory:");
    try {
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(23);
      const meta = coreDb.db
        .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
        .get() as { value: string };
      expect(meta.value).toBe(String(SCHEMA_VERSION));
      expect(coreDb.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      coreDb.close();
    }
  });

  it("enqueues unconsumed prompt_followup steers on reconcileNodeRuns and cancels them on explicit cancelSessionTree", () => {
    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());
    try {
      const { session } = seedSession(orch);
      const turn = orch.submitTurn({
        callerId: "test",
        requestId: "req-1",
        sessionId: session.id,
        cwd: "/tmp",
        userPrompt: "Start work",
      });
      // Mark running
      orch.ingestTurnEvent({
        sessionId: session.id,
        runId: turn.runId,
        generation: turn.generation,
        event: { type: "text_delta", text: "Working..." },
      });
      orch.recordSteerEvent({
        sessionId: session.id,
        runId: turn.runId,
        generation: turn.generation,
        steerId: "str_native_1",
        text: "Native steer already delivered",
        mode: "native_steer",
      });
      orch.recordSteerEvent({
        sessionId: session.id,
        runId: turn.runId,
        generation: turn.generation,
        steerId: "str_followup_1",
        text: "Queued follow-up steer",
        mode: "prompt_followup",
      });

      const summary = orch.reconcileNodeRuns("node-1", []);
      expect(summary.retiredRunIds).toEqual([turn.runId]);
      expect(summary.retiredRuns).toEqual([
        { sessionId: session.id, runId: turn.runId, generation: turn.generation },
      ]);

      // Only prompt_followup steer is queued for recovery (never native_steer)
      const pending = orch.listPendingSteerRecoveries(session.id);
      expect(pending).toHaveLength(1);
      expect(pending[0]!.steerId).toBe("str_followup_1");
      expect(pending[0]!.text).toBe("Queued follow-up steer");

      // Idempotent enqueue does not duplicate
      expect(orch.enqueueUnconsumedSteersForRecovery(session.id)).toHaveLength(0);
      expect(orch.listPendingSteerRecoveries(session.id)).toHaveLength(1);

      // Explicit session cancel cancels pending steer recoveries
      orch.cancelSessionTree(session.id, "user_cancelled");
      expect(orch.listPendingSteerRecoveries(session.id)).toHaveLength(0);
    } finally {
      coreDb.close();
    }
  });
});
