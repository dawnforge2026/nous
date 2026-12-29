import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { CoreDatabase, SCHEMA_VERSION } from "./database.js";
import { CoreEventBus } from "./event-bus.js";
import { applyMigrationV34 } from "./migrations/v34-session-native-mode-config.js";
import { CoreOrchestrator } from "./orchestrator.js";

describe("CoreEngine: Compact-Rollover Synergy & SQLite Migration v34", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  function setupEngine() {
    const dir = mkdtempSync(join(tmpdir(), "nous-compact-v34-"));
    dirs.push(dir);
    const db = new CoreDatabase(join(dir, "core.db"));
    const bus = new CoreEventBus();
    const orch = new CoreOrchestrator(db, bus);
    orch.upsertNode({
      id: "node-local",
      name: "Local Runner",
      platform: "linux",
      arch: "x64",
      publicKey: "pub_compact_test",
      capabilities: {
        acpProviders: ["claude-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [dir],
    });
    const bot = orch.createBot({
      name: "compact-bot",
      defaultNodeId: "node-local",
      defaultProvider: "claude-acp",
      defaultModel: "claude-sonnet-4-6",
      permissionPolicy: "L1",
      homeDir: dir,
    });
    return { dir, db, bus, orch, bot };
  }

  it("updates last_turn_context_tokens on compaction_update(completed) and prevents false hard_rollover while keeping peakContextTokens telemetry", () => {
    const { db, orch, bot } = setupEngine();
    const sess = orch.createSession({
      botId: bot.id,
      contextWindowTokens: 200_000,
    });

    const t1 = orch.submitTurn({
      callerId: "test",
      requestId: "cmp-t1",
      sessionId: sess.id,
      userPrompt: "Large turn reaching 170K tokens",
    });

    // Turn 1 hits 170K context occupancy on a 200K window (85% -> hard_rollover)
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "usage",
        inputTokens: 170_000,
        cachedTokens: 120_000,
        outputTokens: 2_000,
        peakContextTokens: 170_000,
      },
    });
    expect(orch.assessRollover(sess.id).level).toBe("hard_rollover");

    const metricsUpdates: Array<{ lastTurnContextTokens: number | null; peakContextTokens: number }> = [];
    orch.onSessionMetricsUpdated((info) => {
      metricsUpdates.push({
        lastTurnContextTokens: info.lastTurnContextTokens,
        peakContextTokens: info.peakContextTokens,
      });
    });

    // Native compaction compresses 170K -> 25K
    const extRes = orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "acp_extension",
        kind: "compaction_update",
        method: "compaction_update",
        provider: "claude-acp",
        status: "completed",
        compactionId: "cmp_1",
        tokensBefore: 170_000,
        tokensAfter: 25_000,
        summary: "Compacted 170K -> 25K",
        timestamp: Date.now(),
      },
    });
    expect(extRes.accepted).toBe(true);

    // Complete Turn 1
    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "done", finalText: "Compacted cleanly" },
    });

    const afterCompact = orch.getSession(sess.id)!;
    // Current occupancy dropped to 25K while historical peakContextTokens remains 170K
    expect(afterCompact.lastTurnContextTokens).toBe(25_000);
    expect(afterCompact.peakContextTokens).toBe(170_000);
    expect(metricsUpdates).toContainEqual({
      lastTurnContextTokens: 25_000,
      peakContextTokens: 170_000,
    });

    // Assess rollover now sees 25K / 200K = 12.5% -> ok (NO false hard_rollover!)
    const assessment = orch.assessRollover(sess.id);
    expect(assessment.level).toBe("ok");
    expect(assessment.windowRatio).toBeCloseTo(25_000 / 200_000, 4);

    // Next turn stays in the SAME session without rolling over
    const t2 = orch.submitTurn({
      callerId: "test",
      requestId: "cmp-t2",
      sessionId: sess.id,
      userPrompt: "Continue in compacted session",
    });
    expect(t2.sessionId).toBe(sess.id);
    expect(t2.rolledOverFrom).toBeUndefined();

    db.close();
  });

  it("upgrades v33 SQLite schema cleanly to v34 idempotently and persists currentModeId + extraConfigOptions", () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-mig-v34-"));
    dirs.push(dir);
    const dbPath = join(dir, "legacy-v33.db");

    // Simulate a pre-v34 database without current_mode_id or extra_config_options_json
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        root_session_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        effort TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO sessions (id, bot_id, node_id, root_session_id, provider, model, effort, created_at, updated_at)
      VALUES ('sess_legacy', 'bot_1', 'node_1', 'sess_legacy', 'claude-acp', 'claude-opus-4-6', 'high', 1000, 1000);
    `);

    // Apply v34 twice to verify idempotency and zero data loss
    applyMigrationV34(rawDb);
    applyMigrationV34(rawDb);

    const cols = (rawDb.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    expect(cols).toContain("current_mode_id");
    expect(cols).toContain("extra_config_options_json");
    const legacyRow = rawDb
      .prepare("SELECT id, current_mode_id, extra_config_options_json FROM sessions WHERE id = 'sess_legacy'")
      .get() as { id: string; current_mode_id: string | null; extra_config_options_json: string | null };
    expect(legacyRow).toEqual({
      id: "sess_legacy",
      current_mode_id: null,
      extra_config_options_json: null,
    });
    rawDb.close();

    // Verify full CoreDatabase sets schema_version >= 34 and persists mode/config options
    const { db, orch, bot } = setupEngine();
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(34);
    const sess = orch.createSession({ botId: bot.id });
    expect(sess.currentModeId).toBeNull();
    expect(sess.extraConfigOptions).toEqual({});

    const withMode = orch.setSessionMode(sess.id, "plan")!;
    expect(withMode.currentModeId).toBe("plan");
    const withOpt = orch.setSessionConfigOption(sess.id, "fast", "on")!;
    expect(withOpt.extraConfigOptions).toEqual({ fast: "on" });
    expect(orch.getSession(sess.id)?.currentModeId).toBe("plan");
    expect(orch.getSession(sess.id)?.extraConfigOptions).toEqual({ fast: "on" });

    db.close();
  });
});
