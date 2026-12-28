import { describe, expect, it } from "vitest";
import {
  applyMigrationV26,
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  GuardrailError,
  SCHEMA_VERSION,
} from "./index.js";

function seedCore(orch: CoreOrchestrator) {
  orch.upsertNode({
    id: "node-1",
    name: "Local Node",
    platform: "linux",
    arch: "x64",
    publicKey: "pk-1",
    capabilities: { acpProviders: ["claude-acp"], agentBrowser: false, herdrCore: false, osSandbox: "none", cow: "none" },
    allowedRoots: ["/tmp"],
    status: "online",
  });
  const bot = orch.createBot({
    id: "bot-1",
    name: "Alpha",
    defaultNodeId: "node-1",
    defaultProvider: "claude-acp",
    defaultModel: "claude-sonnet-4-5",
    homeDir: "/tmp/alpha",
    permissionPolicy: "L1",
  });
  return { bot };
}

describe("Migration v26, USD Cost Budgets, and Batched Workstream Aggregations", () => {
  it("applies migration v26 idempotently with SCHEMA_VERSION >= 26 and zero FK violations", () => {
    const db = new CoreDatabase(":memory:");
    try {
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(26);
      const ver = db.db
        .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
        .get() as { value: string };
      expect(ver.value).toBe(String(SCHEMA_VERSION));

      // Re-running v26 is 100% idempotent
      applyMigrationV26(db.db);

      const cols = db.db
        .prepare("PRAGMA table_info(pending_child_reports)")
        .all() as Array<{ name: string }>;
      expect(cols.some((c) => c.name === "meta_json")).toBe(true);

      const budgetCols = db.db
        .prepare("PRAGMA table_info(cost_budgets)")
        .all() as Array<{ name: string }>;
      expect(budgetCols.some((c) => c.name === "hard_limit_usd")).toBe(true);

      const fkErrors = db.db.prepare("PRAGMA foreign_key_check").all();
      expect(fkErrors).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("computes USD cost in Observatory, Traces, and Budgets, emitting soft warnings and blocking on hard limit", () => {
    const db = new CoreDatabase(":memory:");
    const bus = new CoreEventBus();
    const orch = new CoreOrchestrator(db, bus);
    try {
      const { bot } = seedCore(orch);
      const ws = orch.createWorkstream({ title: "FinOps Sprint" });
      const sess = orch.createSession({ botId: bot.id, workstreamId: ws.id });

      // Record usage: 1,000,000 uncached input ($3.00) + 100,000 output ($1.50) = $4.50
      const now = Date.now();
      db.db
        .prepare(
          `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, created_at)
           VALUES (?, ?, 1, 1, 'usage', ?, ?)`,
        )
        .run(
          "ev_usage_1",
          sess.id,
          JSON.stringify({ inputTokens: 1_000_000, cachedTokens: 0, outputTokens: 100_000 }),
          now,
        );
      db.db
        .prepare(
          `UPDATE sessions SET total_input_tokens = 1000000, total_output_tokens = 100000, updated_at = ? WHERE id = ?`,
        )
        .run(now, sess.id);

      const obs = orch.getObservatoryOverview({ range: "today" });
      expect(obs.tokens.estimatedCostUsd).toBe(4.5);
      expect(obs.byBot[0]?.estimatedCostUsd).toBe(4.5);

      const trace = orch.getTaskTrace(sess.id);
      expect(trace.summary.estimatedCostUsd).toBe(4.5);
      expect(trace.bots[0]?.estimatedCostUsd).toBe(4.5);

      // Soft warn budget ($3 soft / $10 hard, action: warn)
      const softBudget = orch.createCostBudget({
        scopeType: "global",
        window: "daily",
        softWarnUsd: 3,
        hardLimitUsd: 10,
        action: "warn",
      });

      const status1 = orch.getCostBudgetsStatus(now);
      expect(status1.totalDailySpendUsd).toBe(4.5);
      expect(status1.budgets[0]?.softWarnReached).toBe(true);
      expect(status1.budgets[0]?.hardLimitReached).toBe(false);

      const alerts: unknown[] = [];
      bus.onDurable((evt) => {
        if (evt.kind === "budget_threshold_reached") alerts.push(evt.payload);
      });

      // Turn 1 triggers soft alert once and succeeds
      const r1 = orch.submitTurn({
        callerId: "test",
        requestId: "req-1",
        sessionId: sess.id,
        userPrompt: "First turn",
      });
      expect(alerts).toHaveLength(1);
      expect((alerts[0] as { level: string }).level).toBe("soft");

      // Complete turn 1 so active session is idle again
      db.db.prepare("UPDATE sessions SET status = 'idle' WHERE id = ?").run(r1.sessionId);
      db.db.prepare("UPDATE jobs SET state = 'succeeded' WHERE session_id = ?").run(r1.sessionId);

      // Turn 2 does NOT re-emit duplicate soft alert in the same UTC day
      const r2 = orch.submitTurn({
        callerId: "test",
        requestId: "req-2",
        sessionId: r1.sessionId,
        userPrompt: "Second turn",
      });
      expect(alerts).toHaveLength(1);

      db.db.prepare("UPDATE sessions SET status = 'idle' WHERE id = ?").run(r2.sessionId);
      db.db.prepare("UPDATE jobs SET state = 'succeeded' WHERE session_id = ?").run(r2.sessionId);

      // Update budget to hard limit $4.00 with action: "block"
      orch.updateCostBudget(softBudget.id, {
        softWarnUsd: 2,
        hardLimitUsd: 4,
        action: "block",
      });

      let caught: unknown;
      try {
        orch.submitTurn({
          callerId: "test",
          requestId: "req-3",
          sessionId: r2.sessionId,
          userPrompt: "Blocked turn",
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(GuardrailError);
      expect((caught as GuardrailError).code).toBe("BUDGET_LIMIT_EXCEEDED");
      expect((caught as GuardrailError).details?.budget).toBeDefined();
      expect(alerts).toHaveLength(2);
      expect((alerts[1] as { level: string }).level).toBe("hard");

      // Workstream listWorkstreams batched aggregation includes totalTokens, estimatedCostUsd, openBatchCount
      orch.createDelegationBatch({
        parentSessionId: sess.id,
        workstreamId: ws.id,
        wakePolicy: "wait_all",
        expectedSessions: ["child_a", "child_b"],
      });
      const wsList = orch.listWorkstreams();
      expect(wsList).toHaveLength(1);
      expect(wsList[0]?.totalTokens).toBe(1_100_000);
      expect(wsList[0]?.estimatedCostUsd).toBe(4.5);
      expect(wsList[0]?.openBatchCount).toBe(1);
      expect(wsList[0]?.pendingAttentionCount).toBe(0);
    } finally {
      db.close();
    }
  });
});
