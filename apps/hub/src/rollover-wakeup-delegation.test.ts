import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "./hub-server.js";

describe("Hub rollover concurrency, busy-session wakeup deferral, and delegation parent resolution", () => {
  const dirs: string[] = [];
  const servers: HubServer[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await s.stop().catch(() => undefined);
    }
    for (const d of dirs.splice(0)) {
      try {
        rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // ignore cleanup races
      }
    }
  });

  async function startHub() {
    const dir = mkdtempSync(join(tmpdir(), "nous-hub-rollover-race-"));
    dirs.push(dir);
    const hub = new HubServer({
      port: 0,
      host: "127.0.0.1",
      dbPath: join(dir, "hub.db"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "tok_rollover_hub_test",
    });
    servers.push(hub);
    const info = await hub.start();

    hub.orchestrator.upsertNode({
      id: "node-race",
      name: "Race Test Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub_race_node",
      capabilities: {
        acpProviders: ["mock-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [dir],
    });

    const bot = hub.orchestrator.createBot({
      name: "coord-bot",
      defaultNodeId: "node-race",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      permissionPolicy: "L1",
      homeDir: dir,
    });

    return { dir, hub, info, bot };
  }

  it("defers a one-shot wakeup cleanly when target session is busy above hardRolloverSteps, then drains & rolls over once idle", async () => {
    const { hub, bot } = await startHub();

    // Create a session with a 200k context window (default standard hardRolloverSteps = 250)
    const sess = hub.orchestrator.createSession({
      botId: bot.id,
      title: "Busy Rollover Wakeup",
      contextWindowTokens: 200_000,
    });

    // Start turn 1 and push step_count above hardRolloverSteps while still running
    const t1 = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "hub-race-t1",
      sessionId: sess.id,
      userPrompt: "Long active run",
    });
    hub.coreDb.db.prepare("UPDATE sessions SET step_count = 260 WHERE id = ?").run(sess.id);
    expect(hub.orchestrator.assessRollover(sess.id).level).toBe("hard_rollover");
    expect(hub.orchestrator.isSessionBusy(sess.id)).toBe(true);

    // Schedule an autoDelete: true one-shot wakeup targeting the busy session
    const runAt = Date.now() + 20_000;
    const wakeup = hub.orchestrator.createCronJob({
      name: "Check long run",
      scheduleMode: "once",
      runAt,
      autoDelete: true,
      sessionId: sess.id,
      botId: bot.id,
      prompt: "Follow up after long active run",
    });

    // Tick at/after runAt while turn 1 is still active -> MUST defer cleanly, NEVER force-rollover!
    const tickTime = runAt + 1_000;
    const triggeredWhileBusy = await hub.cron.tick(new Date(tickTime));
    expect(triggeredWhileBusy).toEqual([]);

    const sessWhileBusy = hub.orchestrator.getSession(sess.id)!;
    expect(sessWhileBusy.status).toBe("running");
    expect(sessWhileBusy.rolledOverTo).toBeNull();
    expect(hub.orchestrator.listSessions({ botId: bot.id })).toHaveLength(1);

    // Wakeup row MUST still exist, enabled=true, firedAt=null, rescheduled forward by ~15s
    const deferredJob = hub.orchestrator.getCronJob(wakeup.id);
    expect(deferredJob).not.toBeNull();
    expect(deferredJob?.enabled).toBe(true);
    expect(deferredJob?.firedAt).toBeNull();
    expect(deferredJob?.runAt).toBe(tickTime + 15_000);

    // Finish turn 1 -> session becomes idle -> deferred wakeup drains automatically,
    // rolls over sess -> sess2 cleanly, and delivers [SCHEDULED_WAKEUP ...] on sess2!
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "done", finalText: "Turn 1 finished cleanly" },
    });

    // Wait a tick for async drainDeferredWakeupsIfIdle microtasks to settle
    await new Promise((r) => setTimeout(r, 30));

    const closedPredecessor = hub.orchestrator.getSession(sess.id)!;
    expect(closedPredecessor.status).toBe("closed");
    expect(closedPredecessor.rolledOverTo).toBeTruthy();

    const successorId = closedPredecessor.rolledOverTo!;
    const successor = hub.orchestrator.getSession(successorId)!;
    expect(successor.edgeKind).toBe("rollover");
    expect(successor.status).toBe("running");

    const succEvents = hub.orchestrator.listSessionEvents(successorId, 20);
    const wakeupMsg = succEvents.find(
      (e) =>
        e.kind === "user_msg" &&
        String((e.payload as { text?: string }).text ?? "").includes(`[SCHEDULED_WAKEUP id=${wakeup.id}`),
    );
    expect(wakeupMsg).toBeDefined();
    expect(hub.orchestrator.getCronJob(wakeup.id)).toBeNull();
  });

  it("never lets a root rollover successor resolve its own predecessor as a delegating parent or trigger duplicate rollover", async () => {
    const { hub, bot } = await startHub();

    const r1 = hub.orchestrator.createSession({
      botId: bot.id,
      title: "Root Lane",
      contextWindowTokens: 100_000,
    });
    const t1 = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "root-ro-1",
      sessionId: r1.id,
      userPrompt: "Turn 1",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: r1.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "done", finalText: "Done 1" },
    });

    // Roll over r1 -> r2
    hub.coreDb.db.prepare("UPDATE sessions SET peak_context_tokens = 90000 WHERE id = ?").run(r1.id);
    const t2 = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "root-ro-2",
      sessionId: r1.id,
      userPrompt: "Turn 2 in r2",
    });
    expect(t2.rolledOverFrom).toBe(r1.id);
    const r2Id = t2.sessionId;
    expect(hub.orchestrator.getSession(r1.id)?.rolledOverTo).toBe(r2Id);

    // Even if a legacy/corrupted predecessor r1 were somehow marked 'idle' in SQLite,
    // completing r2 MUST NEVER emit [CHILD_REPORT] back to r1 or trigger a second rollover!
    hub.coreDb.db.prepare("UPDATE sessions SET status = 'idle' WHERE id = ?").run(r1.id);

    hub.orchestrator.ingestTurnEvent({
      sessionId: r2Id,
      runId: t2.runId,
      generation: t2.generation,
      event: { type: "done", finalText: "R2 completed" },
    });

    // No pending child report on r1, rolledOverTo unchanged, and still only 2 sessions total (no duplicate r3!)
    expect(hub.orchestrator.peekPendingChildReports(r1.id)).toHaveLength(0);
    expect(hub.orchestrator.getSession(r1.id)?.rolledOverTo).toBe(r2Id);
    expect(hub.orchestrator.listSessions({ botId: bot.id })).toHaveLength(2);
    expect(
      hub.orchestrator.listSessionEvents(r1.id, 50).some((e) => e.kind === "child_report"),
    ).toBe(false);
  });

  it("still delivers [CHILD_REPORT] from a rolled-over delegated child to a rolled-over parent", async () => {
    const { hub, bot } = await startHub();

    const p1 = hub.orchestrator.createSession({
      botId: bot.id,
      title: "Coordinator Parent",
      contextWindowTokens: 100_000,
    });
    const c1 = hub.orchestrator.createSession({
      botId: bot.id,
      parentSessionId: p1.id,
      entityKey: "worker-task-1",
      title: "Delegated Worker",
      contextWindowTokens: 100_000,
    });

    // Parent rolls over p1 -> p2 and becomes idle
    hub.coreDb.db.prepare("UPDATE sessions SET peak_context_tokens = 90000 WHERE id = ?").run(p1.id);
    const pRoll = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "p-roll-1",
      sessionId: p1.id,
      userPrompt: "Parent rolls over",
    });
    const p2Id = pRoll.sessionId;
    hub.orchestrator.ingestTurnEvent({
      sessionId: p2Id,
      runId: pRoll.runId,
      generation: pRoll.generation,
      event: { type: "done", finalText: "Parent idle awaiting child" },
    });

    // Delegated child rolls over c1 -> c2
    hub.coreDb.db.prepare("UPDATE sessions SET peak_context_tokens = 90000 WHERE id = ?").run(c1.id);
    const cRoll = hub.orchestrator.submitTurn({
      callerId: `delegate:${p1.id}`,
      requestId: "c-roll-1",
      sessionId: c1.id,
      userPrompt: "Child rolls over",
    });
    const c2Id = cRoll.sessionId;

    // Even if c1's status were somehow 'idle', strict edgeKind === 'rollover' walk skips c1 and finds p2!
    hub.coreDb.db.prepare("UPDATE sessions SET status = 'idle' WHERE id = ?").run(c1.id);

    hub.orchestrator.ingestTurnEvent({
      sessionId: c2Id,
      runId: cRoll.runId,
      generation: cRoll.generation,
      event: { type: "done", finalText: "Delegated child task succeeded" },
    });

    // p2 MUST receive the child_report wakeup (and c1 MUST NOT!)
    expect(
      hub.orchestrator.listSessionEvents(c1.id, 50).some((e) => e.kind === "child_report"),
    ).toBe(false);
    const p2Events = hub.orchestrator.listSessionEvents(p2Id, 50);
    const childReport = p2Events.find((e) => e.kind === "child_report");
    expect(childReport).toBeDefined();
    expect(String((childReport!.payload as { text?: string }).text ?? "")).toContain(
      "Delegated child task succeeded",
    );
  });
});
