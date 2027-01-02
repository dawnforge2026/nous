import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyMigrationV16,
  applyMigrationV29,
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  SCHEMA_VERSION,
} from "./index.js";
import { extractToolTargetSignature } from "./orchestrator/anomaly-engine.js";

describe("@nous/core-engine Wave 2C: SQLite v16 Migration & Native AgentOps Anomaly Engine", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  function makeTempDbPath(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    mkdirSync(dir, { recursive: true });
    dirs.push(dir);
    return join(dir, "core.sqlite");
  }

  function createFixture() {
    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());
    orch.upsertNode({
      id: "node-ops-1",
      name: "Ops Runner",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-ops-1",
      capabilities: {
        acpProviders: ["codex-acp", "claude-acp"],
        herdrCore: true,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: ["/workspace"],
      status: "online",
    });
    const bot = orch.createBot({
      name: "ops-worker",
      defaultNodeId: "node-ops-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5-codex",
      homeDir: "/workspace/bots/ops-worker",
    });
    return { coreDb, orch, bot };
  }

  function insertRawEvent(
    coreDb: CoreDatabase,
    params: {
      eventId: string;
      sessionId: string;
      turnIndex: number;
      kind: string;
      payload: Record<string, unknown>;
      durationMs?: number | null;
      createdAt: number;
    },
  ) {
    coreDb.db
      .prepare(
        `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, duration_ms, created_at)
         VALUES (?, ?, ?, 1, ?, ?, ?, ?)`,
      )
      .run(
        params.eventId,
        params.sessionId,
        params.turnIndex,
        params.kind,
        JSON.stringify(params.payload),
        params.durationMs ?? null,
        params.createdAt,
      );
  }

  it("applies v16 migration idempotently on top of v14 and v15 DBs with partial unique open dedup index and skill_drafts columns", () => {
    const dbPath = makeTempDbPath("nous-v16-mig");
    // Simulate a legacy v14 database lacking agent_anomalies & new skill_drafts columns
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', '14');
      CREATE TABLE skill_drafts (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK(kind IN ('skill', 'invariant', 'bot_blueprint')),
        source_session TEXT NOT NULL,
        title TEXT NOT NULL,
        content_md TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'proposed' CHECK(status IN ('proposed', 'approved', 'rejected', 'applied')),
        created_at INTEGER NOT NULL,
        reviewed_at INTEGER
      );
      INSERT INTO skill_drafts (id, kind, source_session, title, content_md, status, created_at)
      VALUES ('draft_legacy', 'skill', 'sess_legacy', 'legacy-skill', 'body', 'proposed', 1000);
    `);

    // Standalone applyMigrationV16 works on top of v14 AND is 100% idempotent on repeat
    applyMigrationV16(legacy);
    applyMigrationV16(legacy);

    // Also works on top of a simulated v15 schema_version
    legacy.prepare("UPDATE schema_meta SET value = '15' WHERE key = 'schema_version'").run();
    applyMigrationV16(legacy);

    const draftCols = (
      legacy.prepare("PRAGMA table_info(skill_drafts)").all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(draftCols).toContain("source_kind");
    expect(draftCols).toContain("anomaly_id");

    const legacyRow = legacy
      .prepare("SELECT source_kind, anomaly_id FROM skill_drafts WHERE id = 'draft_legacy'")
      .get() as { source_kind: string; anomaly_id: string | null };
    expect(legacyRow.source_kind).toBe("manual");
    expect(legacyRow.anomaly_id).toBeNull();

    // Verify partial unique dedup index blocks duplicate 'open' rows but allows new 'open' after 'resolved'
    legacy
      .prepare(
        `INSERT INTO agent_anomalies (id, kind, severity, status, session_id, bot_id, fingerprint, title, summary, evidence_json, occurrence_count, first_seen_at, last_seen_at)
         VALUES ('a1', 'TOOL_ERROR_LOOP', 'warning', 'open', 's1', 'b1', 'fp1', 't', 's', '{}', 1, 100, 100)`,
      )
      .run();
    expect(() =>
      legacy
        .prepare(
          `INSERT INTO agent_anomalies (id, kind, severity, status, session_id, bot_id, fingerprint, title, summary, evidence_json, occurrence_count, first_seen_at, last_seen_at)
           VALUES ('a2', 'TOOL_ERROR_LOOP', 'warning', 'open', 's1', 'b1', 'fp1', 't', 's', '{}', 1, 200, 200)`,
        )
        .run(),
    ).toThrow(/UNIQUE/i);

    legacy.prepare("UPDATE agent_anomalies SET status = 'resolved', resolved_at = 250 WHERE id = 'a1'").run();
    legacy
      .prepare(
        `INSERT INTO agent_anomalies (id, kind, severity, status, session_id, bot_id, fingerprint, title, summary, evidence_json, occurrence_count, first_seen_at, last_seen_at)
         VALUES ('a3', 'TOOL_ERROR_LOOP', 'warning', 'open', 's1', 'b1', 'fp1', 't', 's', '{}', 1, 300, 300)`,
      )
      .run();
    legacy.close();

    // Full CoreDatabase bootstrap sets SCHEMA_VERSION >= 16
    const fullDb = new CoreDatabase(dbPath);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(16);
    const meta = fullDb.db
      .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
      .get() as { value: string };
    expect(meta.value).toBe(String(SCHEMA_VERSION));
    fullDb.close();
  });

  it("triggers all 9 generic detectors accurately on synthetic trajectories and deduplicates repeated scans", () => {
    const { coreDb, orch, bot } = createFixture();
    const now = Date.now();

    // 1. TOOL_ERROR_LOOP: 3 consecutive failures on the same tool
    const sErrorLoop = orch.createSession({ botId: bot.id, title: "Error Loop Session" });
    for (let i = 1; i <= 3; i++) {
      insertRawEvent(coreDb, {
        eventId: `el_c_${i}`,
        sessionId: sErrorLoop.id,
        turnIndex: 1,
        kind: "tool_call",
        payload: { type: "tool_start", callId: `el_${i}`, name: "bash", input: { command: "pnpm test" } },
        createdAt: now - 60_000 + i * 1000,
      });
      insertRawEvent(coreDb, {
        eventId: `el_r_${i}`,
        sessionId: sErrorLoop.id,
        turnIndex: 1,
        kind: "tool_result",
        payload: { type: "tool_end", callId: `el_${i}`, output: "Error: exit code 1", isError: true, durationMs: 500 },
        durationMs: 500,
        createdAt: now - 60_000 + i * 1000 + 500,
      });
    }

    // 2. TOOL_THRASHING: 12 oscillating calls on 2 repeated targets (unique ratio = 2/12 = 0.167 < 0.35)
    const sThrash = orch.createSession({ botId: bot.id, title: "Thrashing Session" });
    for (let i = 0; i < 12; i++) {
      const target = i % 2 === 0 ? "src/a.ts" : "src/b.ts";
      insertRawEvent(coreDb, {
        eventId: `th_c_${i}`,
        sessionId: sThrash.id,
        turnIndex: 1,
        kind: "tool_call",
        payload: { type: "tool_start", callId: `th_${i}`, name: "read_file", input: { path: target } },
        createdAt: now - 50_000 + i * 500,
      });
    }
    // Control session with 12 distinct targets must NOT trigger TOOL_THRASHING
    const sCleanMulti = orch.createSession({ botId: bot.id, title: "Clean Multi Read" });
    for (let i = 0; i < 12; i++) {
      insertRawEvent(coreDb, {
        eventId: `cm_c_${i}`,
        sessionId: sCleanMulti.id,
        turnIndex: 1,
        kind: "tool_call",
        payload: { type: "tool_start", callId: `cm_${i}`, name: "read_file", input: { path: `src/file_${i}.ts` } },
        createdAt: now - 50_000 + i * 500,
      });
    }

    // 3. CACHE_COLLAPSE: 2 consecutive large-input turns with cache hit < 0.25
    const sCache = orch.createSession({ botId: bot.id, title: "Cache Collapse Session" });
    insertRawEvent(coreDb, {
      eventId: "cc_u_1",
      sessionId: sCache.id,
      turnIndex: 1,
      kind: "usage",
      payload: { type: "usage", inputTokens: 30_000, cachedTokens: 3_000, outputTokens: 1_000 },
      createdAt: now - 40_000,
    });
    insertRawEvent(coreDb, {
      eventId: "cc_u_2",
      sessionId: sCache.id,
      turnIndex: 2,
      kind: "usage",
      payload: { type: "usage", inputTokens: 35_000, cachedTokens: 2_000, outputTokens: 1_200 },
      createdAt: now - 30_000,
    });

    // 4. TOKEN_BURN_SPIKE: single turn >= 150,000 uncached equivalent tokens
    const sBurn = orch.createSession({ botId: bot.id, title: "Token Burn Session" });
    insertRawEvent(coreDb, {
      eventId: "tb_u_1",
      sessionId: sBurn.id,
      turnIndex: 1,
      kind: "usage",
      payload: { type: "usage", inputTokens: 180_000, cachedTokens: 10_000, outputTokens: 5_000 },
      createdAt: now - 25_000,
    });

    // 5. FAILOVER_STORM: 3 provider_failover / turn_error events within 15 minutes
    const sFailover = orch.createSession({ botId: bot.id, title: "Failover Storm Session" });
    for (let i = 1; i <= 3; i++) {
      insertRawEvent(coreDb, {
        eventId: `fo_${i}`,
        sessionId: sFailover.id,
        turnIndex: i,
        kind: i === 2 ? "turn_error" : "provider_failover",
        payload: { code: "RATE_LIMITED", retryable: true, attempt: i },
        createdAt: now - 10 * 60_000 + i * 60_000,
      });
    }

    // 6. HIGH_ROLLOVER: 3 rollovers in a single logical lane within 24 hours
    const sLane1 = orch.createSession({ botId: bot.id, title: "High Rollover Lane" });
    for (let i = 2; i <= 4; i++) {
      const nextId = `sess_ro_${i}`;
      coreDb.db
        .prepare(
          `INSERT INTO sessions (id, bot_id, node_id, parent_session_id, root_session_id, edge_kind, logical_lane_id, provider, model, effort, status, created_at, updated_at)
           VALUES (?, ?, 'node-ops-1', NULL, ?, 'rollover', ?, 'codex-acp', 'gpt-5-codex', 'medium', 'idle', ?, ?)`,
        )
        .run(nextId, bot.id, sLane1.rootSessionId, sLane1.id, now - (5 - i) * 3_600_000, now - (5 - i) * 3_600_000);
    }

    // 7. LONG_TOOL_RUN: tool_result exceeding 180,000ms
    const sLongTool = orch.createSession({ botId: bot.id, title: "Long Tool Session" });
    insertRawEvent(coreDb, {
      eventId: "lt_c_1",
      sessionId: sLongTool.id,
      turnIndex: 1,
      kind: "tool_call",
      payload: { type: "tool_start", callId: "lt_call_1", name: "bash", input: { command: "cargo test" } },
      createdAt: now - 250_000,
    });
    insertRawEvent(coreDb, {
      eventId: "lt_r_1",
      sessionId: sLongTool.id,
      turnIndex: 1,
      kind: "tool_result",
      payload: { type: "tool_end", callId: "lt_call_1", output: "ok", isError: false, durationMs: 215_000 },
      durationMs: 215_000,
      createdAt: now - 35_000,
    });

    // 8. L2_APPROVAL_WAIT: awaiting_approval for >= 300,000ms
    const sApproval = orch.createSession({ botId: bot.id, title: "Approval Wait Session" });
    coreDb.db.prepare("UPDATE sessions SET status = 'awaiting_approval', updated_at = ? WHERE id = ?").run(now - 360_000, sApproval.id);
    insertRawEvent(coreDb, {
      eventId: "ap_req_1",
      sessionId: sApproval.id,
      turnIndex: 1,
      kind: "approval_req",
      payload: { approvalId: "appr_wait_1", toolName: "bash", createdAt: now - 360_000 },
      createdAt: now - 360_000,
    });

    // 9. STALLED_RUN: running with no new session_events for >= 300,000ms
    const sStalled = orch.createSession({ botId: bot.id, title: "Stalled Run Session" });
    coreDb.db.prepare("UPDATE sessions SET status = 'running', updated_at = ? WHERE id = ?").run(now - 420_000, sStalled.id);
    insertRawEvent(coreDb, {
      eventId: "st_u_1",
      sessionId: sStalled.id,
      turnIndex: 1,
      kind: "user_msg",
      payload: { text: "Long task" },
      createdAt: now - 420_000,
    });

    // First scan
    const first = orch.scanAgentAnomalies({ now });
    const detectedKinds = new Set(first.created.map((a) => a.kind));
    expect(detectedKinds).toEqual(
      new Set([
        "TOOL_ERROR_LOOP",
        "TOOL_THRASHING",
        "CACHE_COLLAPSE",
        "TOKEN_BURN_SPIKE",
        "FAILOVER_STORM",
        "HIGH_ROLLOVER",
        "LONG_TOOL_RUN",
        "L2_APPROVAL_WAIT",
        "STALLED_RUN",
      ]),
    );
    // Clean multi-read session must NOT have any anomaly
    expect(first.created.some((a) => a.sessionId === sCleanMulti.id)).toBe(false);

    // Second scan 5s later: idempotent no-op when no new events arrived (does NOT inflate occurrenceCount or rewrite lastSeenAt)
    const second = orch.scanAgentAnomalies({ now: now + 5_000 });
    expect(second.created).toHaveLength(0);
    expect(second.updated).toHaveLength(0);
    for (const a of second.anomalies) {
      expect(a.occurrenceCount).toBe(1);
      expect(a.lastSeenAt).toBeLessThanOrEqual(now);
    }

    // Status lifecycle updates + summary check
    const target = second.anomalies.find((a) => a.kind === "TOOL_ERROR_LOOP")!;
    const acked = orch.updateAgentAnomalyStatus(target.id, "acknowledged", now + 6_000);
    expect(acked?.status).toBe("acknowledged");

    // Re-scanning does NOT spam-reopen an acknowledged anomaly when no new event arrived
    const third = orch.scanAgentAnomalies({ now: now + 7_000 });
    expect(third.created.some((a) => a.kind === "TOOL_ERROR_LOOP")).toBe(false);

    const summary = orch.getAgentAnomalySummary(24, { now: now + 7_000 });
    expect(summary.total).toBe(9);
    expect(summary.byStatus.acknowledged).toBe(1);
    expect(summary.open).toBe(8);

    coreDb.close();
  });

  it("auto-resolves transient STALLED_RUN and L2_APPROVAL_WAIT anomalies once recovered", () => {
    const { coreDb, orch, bot } = createFixture();
    const now = Date.now();

    // Setup stalled run
    const sStalled = orch.createSession({ botId: bot.id, title: "Recovering Stall" });
    coreDb.db.prepare("UPDATE sessions SET status = 'running', updated_at = ? WHERE id = ?").run(now - 400_000, sStalled.id);
    insertRawEvent(coreDb, {
      eventId: "st_ev_1",
      sessionId: sStalled.id,
      turnIndex: 1,
      kind: "user_msg",
      payload: { text: "start" },
      createdAt: now - 400_000,
    });

    // Setup pending decision wait
    const sDecision = orch.createSession({ botId: bot.id, title: "Recovering Decision" });
    const dec = orch.createDecisionRequest({
      sessionId: sDecision.id,
      botId: bot.id,
      title: "Pick deployment target",
      question: "Which cluster?",
      options: [
        { id: "a", label: "Cluster A" },
        { id: "b", label: "Cluster B" },
      ],
    });
    coreDb.db.prepare("UPDATE decision_requests SET created_at = ? WHERE id = ?").run(now - 400_000, dec.id);

    const scan1 = orch.scanAgentAnomalies({ now });
    expect(scan1.created.map((a) => a.kind).sort()).toEqual(["L2_APPROVAL_WAIT", "STALLED_RUN"]);

    // Recover both: new event on stalled session + answer decision
    insertRawEvent(coreDb, {
      eventId: "st_ev_2",
      sessionId: sStalled.id,
      turnIndex: 1,
      kind: "assistant_final",
      payload: { type: "done", finalText: "Recovered" },
      createdAt: now + 10_000,
    });
    coreDb.db.prepare("UPDATE sessions SET status = 'idle', updated_at = ? WHERE id = ?").run(now + 10_000, sStalled.id);
    orch.answerDecisionRequest(dec.id, { selectedOptionIds: ["a"], answeredBy: "owner" });

    const scan2 = orch.scanAgentAnomalies({ now: now + 15_000 });
    expect(scan2.autoResolved.map((a) => a.kind).sort()).toEqual(["L2_APPROVAL_WAIT", "STALLED_RUN"]);
    for (const r of scan2.autoResolved) {
      expect(r.status).toBe("resolved");
      expect(r.resolvedAt).toBe(now + 15_000);
    }
    expect(orch.listAgentAnomalies({ status: "open" })).toHaveLength(0);

    coreDb.close();
  });

  it("detects CACHE_COLLAPSE sudden baseline drop and TOKEN_BURN_SPIKE >= 2.5x bot 7-day median", () => {
    const { coreDb, orch, bot } = createFixture();
    const now = Date.now();

    // Seed 5 baseline turns for this bot (~20,000 uncached equivalent tokens each)
    const sBase = orch.createSession({ botId: bot.id, title: "Baseline" });
    for (let i = 1; i <= 5; i++) {
      insertRawEvent(coreDb, {
        eventId: `base_u_${i}`,
        sessionId: sBase.id,
        turnIndex: i,
        kind: "usage",
        payload: { type: "usage", inputTokens: 100_000, cachedTokens: 88_000, outputTokens: 1_000 },
        createdAt: now - i * 3_600_000,
      });
    }
    // Median burn = 12_000 + 8_800 + 1_000 = 21_800.
    // New session starts with high cache (85%) then suddenly collapses to 15% (drop = 70pp > 40pp) AND burns 75k (> 2.5 * 21_800 = 54_500)
    const sSpike = orch.createSession({ botId: bot.id, title: "Baseline Drop + Relative Spike" });
    insertRawEvent(coreDb, {
      eventId: "sp_u_1",
      sessionId: sSpike.id,
      turnIndex: 1,
      kind: "usage",
      payload: { type: "usage", inputTokens: 40_000, cachedTokens: 34_000, outputTokens: 500 },
      createdAt: now - 20_000,
    });
    insertRawEvent(coreDb, {
      eventId: "sp_u_2",
      sessionId: sSpike.id,
      turnIndex: 2,
      kind: "usage",
      payload: { type: "usage", inputTokens: 80_000, cachedTokens: 12_000, outputTokens: 6_000 },
      createdAt: now - 10_000,
    });

    const scan = orch.scanAgentAnomalies({ sessionId: sSpike.id, now });
    const kinds = new Set(scan.created.map((a) => a.kind));
    expect(kinds.has("CACHE_COLLAPSE")).toBe(true);
    expect(kinds.has("TOKEN_BURN_SPIKE")).toBe(true);

    const cacheAnom = scan.created.find((a) => a.kind === "CACHE_COLLAPSE")!;
    expect(cacheAnom.evidence.trigger).toBe("baseline_drop");

    const burnAnom = scan.created.find((a) => a.kind === "TOKEN_BURN_SPIKE")!;
    expect(burnAnom.evidence.exceedsMedian).toBe(true);
    expect(burnAnom.evidence.exceedsAbsolute).toBe(false);

    coreDb.close();
  });

  it("detects sliding-window TOOL_ERROR_LOOP, in-flight LONG_TOOL_RUN, and cross-session bot FAILOVER_STORM", () => {
    const { coreDb, orch, bot } = createFixture();
    const now = Date.now();

    // Sliding window TOOL_ERROR_LOOP: 4 errors out of 6 calls (not 3 consecutive)
    const sWindow = orch.createSession({ botId: bot.id, title: "Window Error Loop" });
    const outcomes = [true, true, false, true, true, false];
    outcomes.forEach((isError, idx) => {
      insertRawEvent(coreDb, {
        eventId: `sw_c_${idx}`,
        sessionId: sWindow.id,
        turnIndex: 1,
        kind: "tool_call",
        payload: { type: "tool_start", callId: `sw_${idx}`, name: "edit_file", input: { path: "a.ts" } },
        createdAt: now - 30_000 + idx * 1000,
      });
      insertRawEvent(coreDb, {
        eventId: `sw_r_${idx}`,
        sessionId: sWindow.id,
        turnIndex: 1,
        kind: "tool_result",
        payload: {
          type: "tool_end",
          callId: `sw_${idx}`,
          output: isError ? "Target not found" : "ok",
          isError,
          durationMs: 100,
        },
        durationMs: 100,
        createdAt: now - 30_000 + idx * 1000 + 100,
      });
    });

    // In-flight LONG_TOOL_RUN: tool_call started 200s ago with no tool_result yet on a running session
    const sInflight = orch.createSession({ botId: bot.id, title: "In-flight Long Tool" });
    coreDb.db.prepare("UPDATE sessions SET status = 'running', updated_at = ? WHERE id = ?").run(now - 200_000, sInflight.id);
    insertRawEvent(coreDb, {
      eventId: "if_c_1",
      sessionId: sInflight.id,
      turnIndex: 1,
      kind: "tool_call",
      payload: { type: "tool_start", callId: "inflight_1", name: "bash", input: { command: "pnpm build" } },
      createdAt: now - 200_000,
    });

    // Cross-session bot FAILOVER_STORM: 2 failovers in session A + 1 failover in session B within 15m
    const sBotA = orch.createSession({ botId: bot.id, title: "Bot Storm A" });
    const sBotB = orch.createSession({ botId: bot.id, title: "Bot Storm B" });
    insertRawEvent(coreDb, {
      eventId: "bs_1",
      sessionId: sBotA.id,
      turnIndex: 1,
      kind: "provider_failover",
      payload: { from: "a", to: "b" },
      createdAt: now - 5 * 60_000,
    });
    insertRawEvent(coreDb, {
      eventId: "bs_2",
      sessionId: sBotA.id,
      turnIndex: 2,
      kind: "error",
      payload: { code: "UPSTREAM_503", message: "503 Service Unavailable", retryable: true },
      createdAt: now - 4 * 60_000,
    });
    insertRawEvent(coreDb, {
      eventId: "bs_3",
      sessionId: sBotB.id,
      turnIndex: 1,
      kind: "turn_error",
      payload: { code: "TIMEOUT", message: "Request timed out", retryable: true },
      createdAt: now - 3 * 60_000,
    });

    const scan = orch.scanAgentAnomalies({ now });
    const windowErr = scan.created.find(
      (a) => a.sessionId === sWindow.id && a.kind === "TOOL_ERROR_LOOP",
    );
    expect(windowErr).toBeDefined();
    expect(windowErr?.evidence.maxWindowErrors).toBe(4);

    const inflightLong = scan.created.find(
      (a) => a.sessionId === sInflight.id && a.kind === "LONG_TOOL_RUN",
    );
    expect(inflightLong).toBeDefined();
    expect(inflightLong?.evidence.inFlight).toBe(true);

    const botStorm = scan.created.find(
      (a) => a.kind === "FAILOVER_STORM" && a.fingerprint === `failover_storm:bot:${bot.id}`,
    );
    expect(botStorm).toBeDefined();
    expect(botStorm?.evidence.scope).toBe("bot");
    expect(botStorm?.evidence.eventCount).toBe(3);

    coreDb.close();
  });

  it("applies v29 migration (alerted_at backfill), claims critical alerts atomically, and tracks escalatedToCritical", () => {
    const dbPath = makeTempDbPath("nous-anomaly-v29");

    // 1. Seed a v28-shaped agent_anomalies table WITHOUT alerted_at containing pre-existing open critical rows
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE skill_drafts (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        source_session TEXT NOT NULL,
        title TEXT NOT NULL,
        content_md TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'proposed',
        created_at INTEGER NOT NULL,
        reviewed_at INTEGER
      );
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', '28');
    `);
    applyMigrationV16(legacy);
    legacy
      .prepare(
        `INSERT INTO agent_anomalies (id, kind, severity, status, session_id, bot_id, fingerprint, title, summary, evidence_json, occurrence_count, first_seen_at, last_seen_at)
         VALUES
           ('anom_hist_crit', 'TOOL_ERROR_LOOP', 'critical', 'open', 'sess_h1', 'bot_1', 'fp_1', 'Historical Critical', 'Old open critical', '{}', 5, 1000, 2000),
           ('anom_hist_warn', 'STALLED_RUN', 'warning', 'open', 'sess_h2', 'bot_1', 'fp_2', 'Historical Warning', 'Old open warning', '{}', 1, 1000, 2000)`,
      )
      .run();

    // 2. Apply v29 migration idempotently
    applyMigrationV29(legacy);
    applyMigrationV29(legacy);

    const critRow = legacy
      .prepare("SELECT alerted_at FROM agent_anomalies WHERE id = 'anom_hist_crit'")
      .get() as { alerted_at: number | null };
    const warnRow = legacy
      .prepare("SELECT alerted_at FROM agent_anomalies WHERE id = 'anom_hist_warn'")
      .get() as { alerted_at: number | null };
    expect(critRow.alerted_at).toBe(2000);
    expect(warnRow.alerted_at).toBeNull();
    legacy.close();

    // 3. Full CoreDatabase bootstrap sets SCHEMA_VERSION >= 29 and supports atomic claim + escalation tracking
    const { coreDb, orch, bot } = createFixture();
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(29);
    const sStall = orch.createSession({ botId: bot.id, title: "Escalating stall" });
    const t0 = 1_700_000_000_000;
    coreDb.db
      .prepare("UPDATE sessions SET status = 'running', updated_at = ? WHERE id = ?")
      .run(t0, sStall.id);
    insertRawEvent(coreDb, {
      eventId: "st_1",
      sessionId: sStall.id,
      turnIndex: 1,
      kind: "user_msg",
      payload: { text: "go" },
      createdAt: t0,
    });

    // At 6 minutes idle (>= 5m threshold, < 15m 3x threshold): created as warning
    const scanWarn = orch.scanAgentAnomalies({ sessionId: sStall.id, now: t0 + 6 * 60_000 });
    expect(scanWarn.created).toHaveLength(1);
    expect(scanWarn.created[0]!.severity).toBe("warning");
    expect(scanWarn.created[0]!.alertedAt).toBeNull();
    expect(scanWarn.escalatedToCritical).toHaveLength(0);
    // Cannot claim a warning anomaly
    expect(orch.claimAgentAnomalyAlert(scanWarn.created[0]!.id, t0 + 6 * 60_000)).toBe(false);

    // At 16 minutes idle (>= 3x threshold): escalates from warning -> critical!
    const scanCrit = orch.scanAgentAnomalies({ sessionId: sStall.id, now: t0 + 16 * 60_000 });
    expect(scanCrit.created).toHaveLength(0);
    expect(scanCrit.escalatedToCritical).toHaveLength(1);
    const escalated = scanCrit.escalatedToCritical[0]!;
    expect(escalated.severity).toBe("critical");
    expect(escalated.alertedAt).toBeNull();

    // Atomic claim succeeds exactly once
    expect(orch.claimAgentAnomalyAlert(escalated.id, t0 + 16 * 60_000)).toBe(true);
    expect(orch.claimAgentAnomalyAlert(escalated.id, t0 + 17 * 60_000)).toBe(false);
    expect(orch.getAgentAnomaly(escalated.id)?.alertedAt).toBe(t0 + 16 * 60_000);

    // Subsequent scan sees already-critical anomaly: NOT in created, NOT in escalatedToCritical
    const scanRepeat = orch.scanAgentAnomalies({ sessionId: sStall.id, now: t0 + 20 * 60_000 });
    expect(scanRepeat.created).toHaveLength(0);
    expect(scanRepeat.escalatedToCritical).toHaveLength(0);

    coreDb.close();
  });

  it("P1: scopes in-flight LONG_TOOL_RUN strictly to active non-terminated turn and auto-resolves stale in-flight anomalies on completion/turn-end/idle while preserving completed slow-tool anomalies", () => {
    const { coreDb, orch, bot } = createFixture();
    const t0 = 1_700_000_000_000;

    // 1. Historical unmatched tool_call in Turn 1 (3 hours old) NEVER triggers in-flight LONG_TOOL_RUN during Turn 3
    const sScoped = orch.createSession({ botId: bot.id, title: "Multi-turn session" });
    coreDb.db
      .prepare("UPDATE sessions SET status = 'running', turn_count = 3, updated_at = ? WHERE id = ?")
      .run(t0 + 3 * 3600_000, sScoped.id);

    insertRawEvent(coreDb, {
      eventId: "sc_t1_tc",
      sessionId: sScoped.id,
      turnIndex: 1,
      kind: "tool_call",
      payload: { callId: "tc-hist-t1", name: "File", input: { path: "a.ts" } },
      createdAt: t0,
    });
    insertRawEvent(coreDb, {
      eventId: "sc_t1_fin",
      sessionId: sScoped.id,
      turnIndex: 1,
      kind: "assistant_final",
      payload: { text: "Turn 1 complete" },
      createdAt: t0 + 5_000,
    });
    // Turn 3 is active with a fresh tool_call started 10s ago (< 120s threshold)
    const tTurn3 = t0 + 3 * 3600_000;
    insertRawEvent(coreDb, {
      eventId: "sc_t3_tc",
      sessionId: sScoped.id,
      turnIndex: 3,
      kind: "tool_call",
      payload: { callId: "tc-active-t3", name: "Bash", input: { command: "pnpm build" } },
      createdAt: tTurn3,
    });

    const scanHistIgnored = orch.scanAgentAnomalies({
      sessionId: sScoped.id,
      now: tTurn3 + 10_000,
      windowHours: 24,
    });
    expect(
      scanHistIgnored.anomalies.filter((a) => a.kind === "LONG_TOOL_RUN"),
    ).toHaveLength(0);

    // 2. When active Turn 3 tool_call exceeds threshold (200s >= 180s), in-flight LONG_TOOL_RUN IS created for tc-active-t3 ONLY
    const scanInFlight = orch.scanAgentAnomalies({
      sessionId: sScoped.id,
      now: tTurn3 + 200_000,
      windowHours: 24,
    });
    const inFlightAnoms = scanInFlight.anomalies.filter((a) => a.kind === "LONG_TOOL_RUN");
    expect(inFlightAnoms).toHaveLength(1);
    expect(inFlightAnoms[0]!.evidence).toMatchObject({
      callId: "tc-active-t3",
      inFlight: true,
      turnIndex: 3,
    });

    // 3a. Auto-resolves when Turn 3 ends (assistant_final) even if session briefly stays checkpointing
    insertRawEvent(coreDb, {
      eventId: "sc_t3_fin",
      sessionId: sScoped.id,
      turnIndex: 3,
      kind: "assistant_final",
      payload: { text: "Done" },
      createdAt: tTurn3 + 205_000,
    });
    coreDb.db
      .prepare("UPDATE sessions SET status = 'checkpointing', updated_at = ? WHERE id = ?")
      .run(tTurn3 + 205_000, sScoped.id);
    const scanAfterTurnEnd = orch.scanAgentAnomalies({
      sessionId: sScoped.id,
      now: tTurn3 + 210_000,
      windowHours: 24,
    });
    expect(scanAfterTurnEnd.autoResolved.map((a) => a.id)).toContain(inFlightAnoms[0]!.id);
    expect(orch.getAgentAnomaly(inFlightAnoms[0]!.id)?.status).toBe("resolved");

    // 3b. Auto-resolves when matching tool_result arrives with fast duration (< threshold)
    const sToolDone = orch.createSession({ botId: bot.id, title: "Tool finishes" });
    coreDb.db
      .prepare("UPDATE sessions SET status = 'running', turn_count = 1, updated_at = ? WHERE id = ?")
      .run(tTurn3, sToolDone.id);
    insertRawEvent(coreDb, {
      eventId: "td_tc",
      sessionId: sToolDone.id,
      turnIndex: 1,
      kind: "tool_call",
      payload: { callId: "tc-done-1", name: "Bash", input: {} },
      createdAt: tTurn3,
    });
    const scanTdOpen = orch.scanAgentAnomalies({ sessionId: sToolDone.id, now: tTurn3 + 200_000 });
    const tdAnom = scanTdOpen.created.find((a) => a.kind === "LONG_TOOL_RUN")!;
    expect(tdAnom).toBeDefined();
    insertRawEvent(coreDb, {
      eventId: "td_tr",
      sessionId: sToolDone.id,
      turnIndex: 1,
      kind: "tool_result",
      payload: { callId: "tc-done-1", output: "ok", isError: false, durationMs: 1_000 },
      durationMs: 1_000,
      createdAt: tTurn3 + 201_000,
    });
    const scanTdResolved = orch.scanAgentAnomalies({ sessionId: sToolDone.id, now: tTurn3 + 202_000 });
    expect(scanTdResolved.autoResolved.map((a) => a.id)).toContain(tdAnom.id);

    // 3c. Stale historical open `inFlight: true` LONG_TOOL_RUN on an idle session auto-resolves,
    // while completed slow-tool `inFlight: false` LONG_TOOL_RUN stays open!
    const sIdle = orch.createSession({ botId: bot.id, title: "Idle session with stale & completed" });
    coreDb.db
      .prepare("UPDATE sessions SET status = 'idle', updated_at = ? WHERE id = ?")
      .run(tTurn3, sIdle.id);
    insertRawEvent(coreDb, {
      eventId: "id_slow_tc",
      sessionId: sIdle.id,
      turnIndex: 1,
      kind: "tool_call",
      payload: { callId: "tc-slow-done", name: "Bash", input: {} },
      createdAt: tTurn3,
    });
    insertRawEvent(coreDb, {
      eventId: "id_slow_tr",
      sessionId: sIdle.id,
      turnIndex: 1,
      kind: "tool_result",
      payload: { callId: "tc-slow-done", output: "slow ok", isError: false, durationMs: 200_000 },
      durationMs: 200_000,
      createdAt: tTurn3 + 200_000,
    });
    // Manually seed a stale historical open `inFlight: true` row (simulating pre-fix DB state)
    coreDb.db
      .prepare(
        `INSERT INTO agent_anomalies (
           id, kind, severity, status, session_id, bot_id, root_session_id,
           fingerprint, title, summary, evidence_json, occurrence_count,
           first_seen_at, last_seen_at, resolved_at
         ) VALUES (?, 'LONG_TOOL_RUN', 'critical', 'open', ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NULL)`,
      )
      .run(
        "anom_stale_inflight_1",
        sIdle.id,
        bot.id,
        sIdle.rootSessionId,
        "long_tool_run:tc-ancient-file",
        "In-flight long tool call: File (10820s)",
        "Stale historical in-flight tool call",
        JSON.stringify({ callId: "tc-ancient-file", toolName: "File", inFlight: true, turnIndex: 1 }),
        t0,
        tTurn3,
      );

    const scanIdle = orch.scanAgentAnomalies({ sessionId: sIdle.id, now: tTurn3 + 210_000 });
    expect(scanIdle.autoResolved.map((a) => a.id)).toContain("anom_stale_inflight_1");
    expect(orch.getAgentAnomaly("anom_stale_inflight_1")?.status).toBe("resolved");

    const completedSlow = scanIdle.anomalies.find(
      (a) => a.kind === "LONG_TOOL_RUN" && a.fingerprint === "long_tool_run:tc-slow-done",
    );
    expect(completedSlow).toBeDefined();
    expect(completedSlow?.status).toBe("open");
    expect(completedSlow?.evidence.inFlight).toBe(false);

    // Re-scanning keeps completed slow-tool anomaly open (NOT auto-resolved)
    const scanIdleAgain = orch.scanAgentAnomalies({ sessionId: sIdle.id, now: tTurn3 + 220_000 });
    expect(scanIdleAgain.autoResolved).toHaveLength(0);
    expect(orch.getAgentAnomaly(completedSlow!.id)?.status).toBe("open");

    coreDb.close();
  });

  it("extracts capitalized/normalized tool target keys and distinguishes long shared-prefix targets without false TOOL_THRASHING", () => {
    const sharedPrefix =
      "/workspace/organizations/platform-monorepo/packages/schemas/generated/v2/mcp-provider/definitions/tools/";
    expect(sharedPrefix.length).toBeGreaterThan(100);

    // 1. Direct signature unit assertions: case-insensitive keys & non-collapsing long targets
    const sigPath1 = extractToolTargetSignature("read_file", {
      Path: `${sharedPrefix}schema_01.json`,
    });
    const sigPath2 = extractToolTargetSignature("read_file", {
      Path: `${sharedPrefix}schema_02.json`,
    });
    const sigPath1Repeat = extractToolTargetSignature("read_file", {
      path: `${sharedPrefix}schema_01.json`,
    });
    expect(sigPath1).toBe(sigPath1Repeat);
    expect(sigPath1).not.toBe(sigPath2);
    expect(sigPath1.length).toBeLessThanOrEqual(96);
    expect(sigPath1).toContain("schema_01.json#");
    expect(sigPath2).toContain("schema_02.json#");

    // Middle-only differences on >150 char targets also produce distinct hashes
    const longMidA = `${sharedPrefix}${"a".repeat(60)}/segment_alpha/${"z".repeat(50)}/tail.json`;
    const longMidB = `${sharedPrefix}${"a".repeat(60)}/segment_bravo/${"z".repeat(50)}/tail.json`;
    expect(extractToolTargetSignature("read_file", { Path: longMidA })).not.toBe(
      extractToolTargetSignature("read_file", { Path: longMidB }),
    );

    // Capitalized CommandLine / Url / Query keys extract cleanly instead of JSON fallback
    const cmdSig1 = extractToolTargetSignature("run_command", {
      CommandLine: `pnpm --filter @nous/core-engine exec vitest run ${sharedPrefix}suite_01.test.ts`,
      WaitMsBeforeAsync: 5000,
    });
    const cmdSig2 = extractToolTargetSignature("run_command", {
      CommandLine: `pnpm --filter @nous/core-engine exec vitest run ${sharedPrefix}suite_02.test.ts`,
      WaitMsBeforeAsync: 5000,
    });
    expect(cmdSig1).not.toContain("waitmsbeforeasync");
    expect(cmdSig1).not.toBe(cmdSig2);
    expect(extractToolTargetSignature("fetch", { Url: "https://example.com/a" })).toBe(
      "https://example.com/a",
    );
    expect(extractToolTargetSignature("search", { Query: "anomaly detector" })).toBe(
      "anomaly detector",
    );

    // 2. End-to-end anomaly scan: 12 parallel file-reads with capitalized `Path` (>110 chars,
    //    sharing first 100+ chars) must NOT trigger TOOL_THRASHING
    const { coreDb, orch, bot } = createFixture();
    const now = Date.now();
    const sParallelLongReads = orch.createSession({
      botId: bot.id,
      title: "Parallel Deep Schema Reads",
    });
    for (let i = 1; i <= 12; i++) {
      const idx = String(i).padStart(2, "0");
      const fullPath = `${sharedPrefix}schema_${idx}.json`;
      expect(fullPath.length).toBeGreaterThan(110);
      insertRawEvent(coreDb, {
        eventId: `pl_read_${idx}`,
        sessionId: sParallelLongReads.id,
        turnIndex: 1,
        kind: "tool_call",
        payload: {
          type: "tool_start",
          callId: `pl_call_${idx}`,
          name: "read_file",
          input: { Path: fullPath },
        },
        createdAt: now - 30_000 + i * 200,
      });
    }

    const cleanScan = orch.scanAgentAnomalies({ sessionId: sParallelLongReads.id, now });
    expect(cleanScan.anomalies.filter((a) => a.kind === "TOOL_THRASHING")).toHaveLength(0);

    // 3. Genuine oscillating repeated calls on the exact same long path (>110 chars) MUST still trigger TOOL_THRASHING
    const sLongThrash = orch.createSession({
      botId: bot.id,
      title: "Genuine Long-Path Thrashing",
    });
    const repeatedLongPathA = `${sharedPrefix}stuck_target_alpha.json`;
    const repeatedLongPathB = `${sharedPrefix}stuck_target_bravo.json`;
    expect(repeatedLongPathA.length).toBeGreaterThan(110);
    for (let i = 0; i < 12; i++) {
      insertRawEvent(coreDb, {
        eventId: `lt_call_${i}`,
        sessionId: sLongThrash.id,
        turnIndex: 1,
        kind: "tool_call",
        payload: {
          type: "tool_start",
          callId: `lt_${i}`,
          name: "read_file",
          input: { Path: i % 2 === 0 ? repeatedLongPathA : repeatedLongPathB },
        },
        createdAt: now - 20_000 + i * 200,
      });
    }

    const thrashScan = orch.scanAgentAnomalies({ sessionId: sLongThrash.id, now });
    const thrashAnoms = thrashScan.anomalies.filter((a) => a.kind === "TOOL_THRASHING");
    expect(thrashAnoms).toHaveLength(1);
    expect(thrashAnoms[0]!.evidence.totalCalls).toBe(12);
    expect(thrashAnoms[0]!.evidence.uniqueSignatures).toBe(2);

    coreDb.close();
  });
});
