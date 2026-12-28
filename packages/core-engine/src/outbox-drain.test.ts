import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CoreDatabase, CoreEventBus, CoreOrchestrator, OutboxWorker, SCHEMA_VERSION } from "./index.js";

describe("P0-A Core: OutboxWorker lane pause/resume & drain introspection", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function makeFixture() {
    const dir = join(tmpdir(), `nous-drain-core-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(dir, { recursive: true });
    const coreDb = new CoreDatabase(join(dir, "core.sqlite"));
    const bus = new CoreEventBus();
    const orch = new CoreOrchestrator(coreDb, bus);
    cleanups.push(() => {
      coreDb.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    orch.upsertNode({
      id: "node-drain-1",
      name: "Drain Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-drain",
      status: "online",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [dir],
    });
    const bot = orch.createBot({
      name: "drain-bot",
      defaultNodeId: "node-drain-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5",
      homeDir: dir,
    });
    return { dir, coreDb, bus, orch, bot };
  }

  it("stays on SCHEMA_VERSION 32 and pauses only the turn lane while control/channel lanes keep draining", async () => {
    expect(SCHEMA_VERSION).toBe(32);
    const { coreDb, orch, bot } = makeFixture();
    const sess = orch.createSession({ botId: bot.id, title: "Drain lane session" });

    const dispatchedTurns: string[] = [];
    const dispatchedControls: string[] = [];
    const dispatchedChannels: string[] = [];

    const worker = new OutboxWorker(orch, { pollIntervalMs: 30, baseRetryDelayMs: 50 });
    worker.register("node.run_turn", async (effect) => {
      dispatchedTurns.push(effect.id);
      return { keepInflight: true };
    });
    worker.register("node.cancel", async (effect) => {
      dispatchedControls.push(effect.id);
      return {};
    });
    worker.register("channel.deliver", async (effect) => {
      dispatchedChannels.push(effect.id);
      return {};
    });
    cleanups.push(() => worker.stop());

    worker.pauseLane("turn");
    expect(worker.isLanePaused("turn")).toBe(true);
    expect(worker.isLanePaused("control")).toBe(false);
    expect(worker.isLanePaused("channel")).toBe(false);
    worker.start();

    // Enqueue a turn while turn lane is paused
    const receipt = orch.submitTurn({
      callerId: "test-drain",
      requestId: "req-drain-1",
      sessionId: sess.id,
      userPrompt: "Wait for undrain",
      cwd: bot.homeDir,
    });

    // Also enqueue control & channel effects directly
    const now = Date.now();
    coreDb.db
      .prepare(
        `INSERT INTO outbox_effects (id, lane, session_id, run_id, generation, effect_type, target, payload_json, status, attempts, next_retry_at, created_at, updated_at)
         VALUES (?, 'control', ?, ?, 1, 'node.cancel', 'node-drain-1', '{}', 'pending', 0, 0, ?, ?)`,
      )
      .run("eff_ctrl_1", sess.id, receipt.runId, now, now);
    coreDb.db
      .prepare(
        `INSERT INTO outbox_effects (id, lane, session_id, run_id, generation, effect_type, target, payload_json, status, attempts, next_retry_at, created_at, updated_at)
         VALUES (?, 'channel', ?, ?, 1, 'channel.deliver', 'chan-1', '{}', 'pending', 0, 0, ?, ?)`,
      )
      .run("eff_chan_1", sess.id, receipt.runId, now, now);

    worker.notify("turn");
    worker.notify("control");
    worker.notify("channel");
    await new Promise((r) => setTimeout(r, 120));

    // Control and channel drained immediately; turn stayed safely pending with 0 attempts burned!
    expect(dispatchedControls).toEqual(["eff_ctrl_1"]);
    expect(dispatchedChannels).toEqual(["eff_chan_1"]);
    expect(dispatchedTurns).toEqual([]);
    expect(await worker.drainLane("turn")).toBe(0);

    const turnEffect = coreDb.db
      .prepare("SELECT status, attempts FROM outbox_effects WHERE run_id = ? AND effect_type = 'node.run_turn'")
      .get(receipt.runId) as { status: string; attempts: number };
    expect(turnEffect).toEqual({ status: "pending", attempts: 0 });

    const jobRow = coreDb.db
      .prepare("SELECT state FROM jobs WHERE run_id = ?")
      .get(receipt.runId) as { state: string };
    expect(jobRow.state).toBe("queued");

    // Resume turn lane -> immediately drains queued turn effect
    worker.resumeLane("turn");
    expect(worker.isLanePaused("turn")).toBe(false);
    await new Promise((r) => setTimeout(r, 120));

    expect(dispatchedTurns).toHaveLength(1);
    const jobAfterResume = coreDb.db
      .prepare("SELECT state FROM jobs WHERE run_id = ?")
      .get(receipt.runId) as { state: string };
    expect(jobAfterResume.state).toBe("running");
  });

  it("listInflightDrainJobs excludes queued turns, includes running/waiting_approval/stalled/checkpointing, and reconcileNodeRuns never retires queued turns", () => {
    const { coreDb, orch, bot } = makeFixture();
    const sQueued = orch.createSession({ botId: bot.id, title: "Queued Session" });
    const sRunning = orch.createSession({ botId: bot.id, title: "Running Session" });
    const sCheckpointing = orch.createSession({ botId: bot.id, title: "Checkpointing Session" });

    // 1. Submit queued turn (never claimed)
    const queuedReceipt = orch.submitTurn({
      callerId: "test",
      requestId: "req-q1",
      sessionId: sQueued.id,
      userPrompt: "Queued turn",
      cwd: bot.homeDir,
    });

    // 2. Submit and claim running turn
    const runningReceipt = orch.submitTurn({
      callerId: "test",
      requestId: "req-r1",
      sessionId: sRunning.id,
      userPrompt: "Running turn",
      cwd: bot.homeDir,
    });
    // Claim ONLY runningReceipt by setting queuedReceipt's next_retry_at in future temporarily
    coreDb.db
      .prepare("UPDATE outbox_effects SET next_retry_at = ? WHERE run_id = ?")
      .run(Date.now() + 60_000, queuedReceipt.runId);
    const claimed = orch.claimPendingOutbox("turn", 10);
    expect(claimed.map((e) => e.runId)).toEqual([runningReceipt.runId]);
    coreDb.db
      .prepare("UPDATE outbox_effects SET next_retry_at = 0 WHERE run_id = ?")
      .run(queuedReceipt.runId);

    // 3. Put third session into checkpointing state (no active job row needed)
    coreDb.db
      .prepare("UPDATE sessions SET status = 'checkpointing' WHERE id = ?")
      .run(sCheckpointing.id);

    // Inspect drain helpers
    expect(orch.countQueuedTurnJobs()).toBe(1);
    const inflight = orch.listInflightDrainJobs();
    expect(inflight.map((j) => j.sessionId).sort()).toEqual([sCheckpointing.id, sRunning.id].sort());
    expect(inflight.find((j) => j.sessionId === sQueued.id)).toBeUndefined();

    // excludeSessionId filters out specified session
    const excluded = orch.listInflightDrainJobs(sRunning.id);
    expect(excluded.map((j) => j.sessionId)).toEqual([sCheckpointing.id]);

    // Finish running job & checkpointing session; queued job remains queued
    orch.ingestTurnEvent({
      sessionId: sRunning.id,
      runId: runningReceipt.runId,
      generation: runningReceipt.generation,
      event: {
        type: "done",
        finalText: "done",
      },
    });
    coreDb.db.prepare("UPDATE sessions SET status = 'idle' WHERE id = ?").run(sCheckpointing.id);

    expect(orch.listInflightDrainJobs()).toEqual([]);
    expect(orch.countQueuedTurnJobs()).toBe(1);

    // Simulate Hub restart + node reconnect with empty activeRuns: queued turn MUST NOT be retired!
    const reconcile = orch.reconcileNodeRuns("node-drain-1", []);
    expect(reconcile.retiredRunIds).toEqual([]);
    const queuedJobAfter = coreDb.db
      .prepare("SELECT state FROM jobs WHERE run_id = ?")
      .get(queuedReceipt.runId) as { state: string };
    expect(queuedJobAfter.state).toBe("queued");
    const queuedEffectAfter = coreDb.db
      .prepare("SELECT status FROM outbox_effects WHERE run_id = ? AND effect_type = 'node.run_turn'")
      .get(queuedReceipt.runId) as { status: string };
    expect(queuedEffectAfter.status).toBe("pending");

    // After restart, claiming pending outbox dispatches queued turn cleanly to succeeded
    const postRestartClaimed = orch.claimPendingOutbox("turn", 10);
    expect(postRestartClaimed.map((e) => e.runId)).toEqual([queuedReceipt.runId]);
    orch.ingestTurnEvent({
      sessionId: sQueued.id,
      runId: queuedReceipt.runId,
      generation: queuedReceipt.generation,
      event: {
        type: "done",
        finalText: "executed cleanly after restart",
      },
    });
    const finalJob = coreDb.db
      .prepare("SELECT state FROM jobs WHERE run_id = ?")
      .get(queuedReceipt.runId) as { state: string };
    expect(finalJob.state).toBe("succeeded");
  });
});
