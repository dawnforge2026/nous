import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ArtifactStore,
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  GuardrailError,
  IdempotencyConflictError,
  OutboxWorker,
} from "./index.js";

function setupEngine() {
  const db = new CoreDatabase(":memory:");
  const bus = new CoreEventBus();
  const orch = new CoreOrchestrator(db, bus);

  orch.upsertNode({
    id: "node-1",
    name: "Linux Node",
    platform: "linux",
    arch: "x64",
    publicKey: "pub_ed25519_test",
    capabilities: {
      acpProviders: ["codex-acp", "claude-acp"],
      herdrCore: true,
      agentBrowser: true,
      osSandbox: "bwrap",
      cow: "reflink",
    },
    allowedRoots: ["/workspace"],
  });

  const bot = orch.createBot({
    id: "bot-dev",
    name: "dev-bot",
    defaultNodeId: "node-1",
    defaultProvider: "codex-acp",
    defaultModel: "gpt-5-codex",
    maxDelegationDepth: 2,
    tokenBudgetPerRoot: 100_000,
    homeDir: "/home/test/.nous/bots/dev",
  });

  return { db, bus, orch, bot };
}

describe("@nous/core-engine", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("enforces idempotency via mutation_receipts and rejects payload mismatch", () => {
    const { db, orch, bot } = setupEngine();
    const sess = orch.createSession({ botId: bot.id });

    const r1 = orch.submitTurn({
      callerId: "feishu",
      requestId: "om_dup_1",
      sessionId: sess.id,
      userPrompt: "Implement feature A",
      cwd: "/workspace/repo",
    });
    const r2 = orch.submitTurn({
      callerId: "feishu",
      requestId: "om_dup_1",
      sessionId: sess.id,
      userPrompt: "Implement feature A",
      cwd: "/workspace/repo",
    });

    expect(r1.deduplicated).toBe(false);
    expect(r2.deduplicated).toBe(true);
    expect(r2.runId).toBe(r1.runId);

    expect(() =>
      orch.submitTurn({
        callerId: "feishu",
        requestId: "om_dup_1",
        sessionId: sess.id,
        userPrompt: "DIFFERENT PAYLOAD",
        cwd: "/workspace/repo",
      }),
    ).toThrow(IdempotencyConflictError);

    db.close();
  });

  it("keeps ephemeral text_delta off SQLite while enforcing generation fencing", () => {
    const { db, bus, orch, bot } = setupEngine();
    const sess = orch.createSession({ botId: bot.id });
    const deltas: string[] = [];
    bus.onDelta((d) => deltas.push(d.delta.text));

    const { runId, generation } = orch.submitTurn({
      callerId: "cli",
      requestId: "req-1",
      sessionId: sess.id,
      userPrompt: "Fix 飞书卡片 按钮截断",
      cwd: "/workspace/repo",
    });

    // Stream 50 deltas: must hit EventBus, NOT SQLite session_events
    for (let i = 0; i < 50; i++) {
      const res = orch.ingestTurnEvent({
        sessionId: sess.id,
        runId,
        generation,
        event: { type: "text_delta", text: `chunk-${i}` },
      });
      expect(res.accepted).toBe(true);
    }
    expect(deltas).toHaveLength(50);

    const dbEventsBeforeDone = orch.listSessionEvents(sess.id);
    expect(dbEventsBeforeDone).toHaveLength(1); // Only user_msg persisted!

    // Cancel bumps generation -> stale events from old generation MUST be dropped!
    orch.cancelSessionTree(sess.id, "stop_now");
    const stale = orch.ingestTurnEvent({
      sessionId: sess.id,
      runId,
      generation,
      event: { type: "done", finalText: "zombie output" },
    });
    expect(stale.accepted).toBe(false);
    expect(stale.reason).toBe("stale_generation");

    db.close();
  });

  it("reconciles node reconnects without blindly replaying missing in-flight turns", () => {
    const { db, orch, bot } = setupEngine();
    const sAlive = orch.createSession({ botId: bot.id });
    const sDead = orch.createSession({ botId: bot.id });

    const tAlive = orch.submitTurn({
      callerId: "cli",
      requestId: "r-alive",
      sessionId: sAlive.id,
      userPrompt: "Long build",
      cwd: "/workspace/a",
    });
    const tDead = orch.submitTurn({
      callerId: "cli",
      requestId: "r-dead",
      sessionId: sDead.id,
      userPrompt: "Crashed run",
      cwd: "/workspace/b",
    });

    // Claim both as inflight and mark jobs running
    orch.claimPendingOutbox("turn", 10);
    orch.ingestTurnEvent({
      sessionId: sAlive.id,
      runId: tAlive.runId,
      generation: tAlive.generation,
      event: { type: "text_delta", text: "running..." },
    });
    orch.ingestTurnEvent({
      sessionId: sDead.id,
      runId: tDead.runId,
      generation: tDead.generation,
      event: { type: "text_delta", text: "about to die..." },
    });

    // Node reconnects reporting ONLY sAlive's runId still running
    const summary = orch.reconcileNodeRuns("node-1", [
      { runId: tAlive.runId, sessionId: sAlive.id, generation: tAlive.generation, lastEventSeq: 3 },
    ]);

    expect(summary.reattachedRunIds).toEqual([tAlive.runId]);
    expect(summary.retiredRunIds).toEqual([tDead.runId]);
    expect(orch.getSession(sAlive.id)?.status).toBe("running");
    expect(orch.getSession(sDead.id)?.status).toBe("interrupted_unknown");

    // Verify dead turn outbox effect is retired, NOT pending for blind replay
    expect(orch.claimPendingOutbox("turn", 10)).toHaveLength(0);

    db.close();
  });

  it("isolates control lane from hung turn lane in multi-lane OutboxWorker", async () => {
    const { db, orch, bot } = setupEngine();
    const sess = orch.createSession({ botId: bot.id });
    const worker = new OutboxWorker(orch);

    let releaseHungTurn!: () => void;
    const hungPromise = new Promise<void>((r) => {
      releaseHungTurn = r;
    });
    const executed: string[] = [];

    worker.register("node.run_turn", async () => {
      executed.push("turn_started");
      await hungPromise;
      return { keepInflight: true };
    });
    worker.register("node.cancel", async () => {
      executed.push("control_cancel_delivered");
      return {};
    });

    orch.submitTurn({
      callerId: "cli",
      requestId: "req-hung",
      sessionId: sess.id,
      userPrompt: "Hang forever",
      cwd: "/workspace",
    });

    // Start draining turn lane (it will hang)
    const turnDrain = worker.drainLane("turn");
    await new Promise((r) => setTimeout(r, 15));
    expect(executed).toEqual(["turn_started"]);

    // Issue cancel -> goes to 'control' lane and MUST drain immediately even while 'turn' is hung!
    orch.cancelSessionTree(sess.id);
    const controlCount = await worker.drainLane("control");
    expect(controlCount).toBe(1);
    expect(executed).toEqual(["turn_started", "control_cancel_delivered"]);

    releaseHungTurn();
    await turnDrain;
    db.close();
  });

  it("enforces delegation depth, cycle detection, and root token budget circuit breakers", () => {
    const { db, orch, bot } = setupEngine();
    const root = orch.createSession({ botId: bot.id, entityKey: "PR-42" });

    // Cycle detection on same (botId, entityKey)
    expect(() =>
      orch.createSession({ botId: bot.id, parentSessionId: root.id, entityKey: "PR-42" }),
    ).toThrow(GuardrailError);

    // Depth limit (bot.maxDelegationDepth = 2)
    const child1 = orch.createSession({ botId: bot.id, parentSessionId: root.id, entityKey: "SUB-1" });
    const child2 = orch.createSession({ botId: bot.id, parentSessionId: child1.id, entityKey: "SUB-2" });
    expect(child2.delegationDepth).toBe(2);
    expect(() =>
      orch.createSession({ botId: bot.id, parentSessionId: child2.id, entityKey: "SUB-3" }),
    ).toThrow(GuardrailError);

    // Token budget circuit breaker (budget = 100_000)
    const t = orch.submitTurn({
      callerId: "cli",
      requestId: "tok-1",
      sessionId: child1.id,
      userPrompt: "Burn tokens",
      cwd: "/workspace",
    });
    orch.ingestTurnEvent({
      sessionId: child1.id,
      runId: t.runId,
      generation: t.generation,
      event: { type: "usage", inputTokens: 85_000, cachedTokens: 0, outputTokens: 20_000 },
    });

    // Context window assessment on 200k window -> 85k is ok; bump to 170k -> hard_rollover
    expect(orch.assessRollover(child1.id).level).toBe("ok");
    orch.ingestTurnEvent({
      sessionId: child1.id,
      runId: t.runId,
      generation: t.generation,
      event: { type: "usage", inputTokens: 170_000, cachedTokens: 0, outputTokens: 1000 },
    });
    expect(orch.assessRollover(child1.id).level).toBe("hard_rollover");

    // Root tree now > 100_000 budget -> further submits blocked!
    expect(() =>
      orch.submitTurn({
        callerId: "cli",
        requestId: "tok-2",
        sessionId: root.id,
        userPrompt: "Should trip budget",
        cwd: "/workspace",
      }),
    ).toThrow(GuardrailError);

    db.close();
  });

  it("clears nativeSessionRef on rollback when provider lacks native rollback, and supports Chinese FTS5 + ArtifactStore", () => {
    const { db, orch, bot } = setupEngine();
    const sess = orch.createSession({ botId: bot.id });
    const t = orch.submitTurn({
      callerId: "cli",
      requestId: "fts-1",
      sessionId: sess.id,
      userPrompt: "修复飞书卡片按钮截断问题",
      cwd: "/workspace",
    });

    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: t.runId,
      generation: t.generation,
      event: {
        type: "done",
        finalText: "已在 EventSink 中修复多泳道调度并解决飞书卡片渲染问题。",
        nativeSessionRef: "native-sess-xyz",
      },
    });

    expect(orch.getSession(sess.id)?.nativeSessionRef).toBe("native-sess-xyz");

    // Bilingual FTS5 trigram + 2-char fallback
    expect(orch.searchHistory("飞书卡片")).toHaveLength(2);
    expect(orch.searchHistory("EventSink")).toHaveLength(1);
    expect(orch.searchHistory("飞书")).toHaveLength(2);

    // Non-native rollback MUST clear nativeSessionRef to prevent split-brain
    const rolled = orch.prepareRollback({
      sessionId: sess.id,
      targetTurn: 0,
      supportsNativeRollback: false,
    });
    expect(rolled.nativeSessionRef).toBeNull();
    expect(rolled.turnCount).toBe(0);

    // ArtifactStore HMAC signing & reading
    const blobDir = join(tmpdir(), `nous-art-${Date.now()}`);
    tempDirs.push(blobDir);
    const store = new ArtifactStore(db, blobDir, "test-secret-key");
    const art = store.put({ data: Buffer.from("png-bytes"), mimeType: "image/png", sessionId: sess.id });
    const token = store.signToken(art.id, 60_000);
    expect(store.verifyToken(art.id, token)).toBe(true);
    expect(store.verifyToken(art.id, `${token}tampered`)).toBe(false);
    expect(store.readBytes(art.id)?.data.toString()).toBe("png-bytes");

    db.close();
  });

  it("P1-1 & P1-2: rejects invalid bot slugs in createBot and binds active job permission_level to block group-chat L0 concurrent escalation", () => {
    const { db, orch, bot } = setupEngine();

    // P1-1: createBot strictly rejects path-traversal or slash slugs
    for (const badSlug of ["../evil", "a/b", "Bot_Upper", "-dash"]) {
      expect(() =>
        orch.createBot({
          name: `Bad ${badSlug}`,
          slug: badSlug,
          defaultNodeId: "node-1",
          defaultProvider: "agy-acp",
          defaultModel: "mock-v1",
          homeDir: "/tmp/bot",
        }),
      ).toThrow(/Invalid bot slug/);
    }

    // P1-2: Non-owner L0 turn is active/in-flight on a shared group session while owner queues L1 turn
    const groupSess = orch.createSession({ botId: bot.id, entityKey: "group-chat-1" });
    const l0Turn = orch.submitTurn({
      callerId: "feishu",
      requestId: "msg-guest-l0",
      sessionId: groupSess.id,
      userPrompt: "Guest read-only request",
      cwd: "/workspace",
      permissionLevel: "L0",
    });

    // Claim L0 turn in outbox -> marks job running
    const claimedL0 = orch.claimPendingOutbox("turn", 5);
    expect(claimedL0).toHaveLength(1);
    expect(claimedL0[0]?.runId).toBe(l0Turn.runId);
    expect(orch.getSessionEffectivePermission(groupSess.id)).toBe("L0");

    // Owner sends L1 message to the SAME group session while L0 turn is still running!
    const l1Turn = orch.submitTurn({
      callerId: "feishu",
      requestId: "msg-owner-l1",
      sessionId: groupSess.id,
      userPrompt: "Owner privileged request",
      cwd: "/workspace",
      permissionLevel: "L1",
    });

    // Latest user_msg event is now L1, but the actively executing job is STILL L0 -> MUST stay L0!
    expect(orch.getSessionEffectivePermission(groupSess.id)).toBe("L0");

    // Once L0 job completes, the queued L1 job becomes next -> effective permission transitions to L1
    orch.ingestTurnEvent({
      sessionId: groupSess.id,
      runId: l0Turn.runId,
      generation: l0Turn.generation,
      event: { type: "done", finalText: "L0 done" },
    });
    expect(orch.getSessionEffectivePermission(groupSess.id)).toBe("L1");

    // Claim and finish L1 job cleanly
    const claimedL1 = orch.claimPendingOutbox("turn", 5);
    expect(claimedL1).toHaveLength(1);
    expect(claimedL1[0]?.runId).toBe(l1Turn.runId);
    expect(orch.getSessionEffectivePermission(groupSess.id)).toBe("L1");

    db.close();
  });
});
