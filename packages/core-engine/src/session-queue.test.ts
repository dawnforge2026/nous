import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_SESSION_QUEUE_ITEMS } from "@nous/protocol";
import { CoreDatabase, SCHEMA_VERSION } from "./database.js";
import { CoreEventBus } from "./event-bus.js";
import { CoreOrchestrator, GuardrailError } from "./orchestrator.js";

function setupOrchestrator(dbPath = ":memory:") {
  const coreDb = new CoreDatabase(dbPath);
  const eventBus = new CoreEventBus();
  const orch = new CoreOrchestrator(coreDb, eventBus);
  if (!orch.getNode("node-1")) {
    orch.upsertNode({
      id: "node-1",
      name: "Test Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub-key",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: ["/workspace"],
    });
  }
  if (!orch.getBot("bot-1")) {
    orch.createBot({
      id: "bot-1",
      name: "Dev Bot",
      defaultNodeId: "node-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      defaultEffort: "medium",
      permissionPolicy: "L1",
      maxDelegationDepth: 2,
      tokenBudgetPerRoot: 1_000_000,
      homeDir: "/workspace",
      enabledSkills: [],
      skillPacks: [],
      mcpServers: [],
    });
  }
  return { coreDb, eventBus, orch };
}

describe("CoreOrchestrator Session Follow-Up Prompt Queue (v35)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports FIFO enqueue, edit, reorder, remove, dequeue, and clear", () => {
    const { coreDb, orch } = setupOrchestrator();
    try {
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(35);
      const sess = orch.createSession({ botId: "bot-1", title: "Queue test" });

      expect(orch.listSessionQueue(sess.id)).toEqual({
        sessionId: sess.id,
        paused: false,
        pauseReason: null,
        items: [],
      });

      const a = orch.enqueueTurn(sess.id, { userPrompt: "First follow-up", cwd: "/workspace" });
      const b = orch.enqueueTurn(sess.id, {
        userPrompt: "Second follow-up",
        artifacts: [
          {
            artifactId: "art_1",
            mime: "image/png",
            byteSize: 128,
            sha256: "a".repeat(64),
            filename: "shot.png",
          },
        ],
      });
      const c = orch.enqueueTurn(sess.id, { userPrompt: "Third follow-up" });

      expect(c.queue.items.map((i) => [i.position, i.userPrompt])).toEqual([
        [0, "First follow-up"],
        [1, "Second follow-up"],
        [2, "Third follow-up"],
      ]);
      expect(b.item.artifacts).toHaveLength(1);
      expect(a.item.cwd).toBe("/workspace");

      // Edit prompt + reorder item C to top (position 0)
      const moved = orch.updateQueuedTurn(sess.id, c.item.id, {
        userPrompt: "Third edited & promoted to #1",
        position: 0,
      });
      expect(moved.item.position).toBe(0);
      expect(moved.queue.items.map((i) => [i.position, i.userPrompt])).toEqual([
        [0, "Third edited & promoted to #1"],
        [1, "First follow-up"],
        [2, "Second follow-up"],
      ]);

      // Remove middle item (A) and verify positions re-pack to 0..1
      const removed = orch.removeQueuedTurn(sess.id, a.item.id);
      expect(removed.removed).toBe(true);
      expect(removed.queue.items.map((i) => [i.position, i.id])).toEqual([
        [0, c.item.id],
        [1, b.item.id],
      ]);

      // Dequeue pops lowest-position item (C) and re-packs remaining (B -> 0)
      const popped = orch.dequeueNextTurnForDispatch(sess.id);
      expect(popped?.item.id).toBe(c.item.id);
      expect(popped?.item.status).toBe("dispatched");
      expect(popped?.queue.items.map((i) => [i.position, i.id])).toEqual([[0, b.item.id]]);

      // Clear resets remaining items and pause flag
      orch.pauseSessionQueue(sess.id, "turn_error");
      const cleared = orch.clearSessionQueue(sess.id);
      expect(cleared.clearedCount).toBe(1);
      expect(cleared.queue).toEqual({
        sessionId: sess.id,
        paused: false,
        pauseReason: null,
        items: [],
      });
    } finally {
      coreDb.close();
    }
  });

  it("enforces the 20-item per-session queue cap with QUEUE_FULL", () => {
    const { coreDb, orch } = setupOrchestrator();
    try {
      const sess = orch.createSession({ botId: "bot-1" });
      for (let i = 0; i < MAX_SESSION_QUEUE_ITEMS; i += 1) {
        orch.enqueueTurn(sess.id, { userPrompt: `Queued prompt #${i + 1}` });
      }
      expect(orch.listSessionQueue(sess.id).items).toHaveLength(MAX_SESSION_QUEUE_ITEMS);

      let err: unknown;
      try {
        orch.enqueueTurn(sess.id, { userPrompt: "Overflow prompt #21" });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(GuardrailError);
      expect((err as GuardrailError).code).toBe("QUEUE_FULL");
    } finally {
      coreDb.close();
    }
  });

  it("blocks dequeue when paused, supports promote-to-steer + requeue, and persists across SQLite reopen", () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-queue-persist-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "hub.sqlite");

    let sessionId = "";
    let firstId = "";
    let secondId = "";

    {
      const { coreDb, orch } = setupOrchestrator(dbPath);
      const sess = orch.createSession({ botId: "bot-1" });
      sessionId = sess.id;
      firstId = orch.enqueueTurn(sessionId, { userPrompt: "Step 1" }).item.id;
      secondId = orch.enqueueTurn(sessionId, { userPrompt: "Step 2" }).item.id;
      orch.pauseSessionQueue(sessionId, "turn_failed: exit code 1");
      expect(orch.dequeueNextTurnForDispatch(sessionId)).toBeNull();
      coreDb.close();
    }

    // Reopen SQLite database from disk to verify full restart persistence
    {
      const { coreDb, orch } = setupOrchestrator(dbPath);
      try {
        const persisted = orch.listSessionQueue(sessionId);
        expect(persisted.paused).toBe(true);
        expect(persisted.pauseReason).toBe("turn_failed: exit code 1");
        expect(persisted.items.map((i) => i.userPrompt)).toEqual(["Step 1", "Step 2"]);

        // Promote item #2 atomically to steer
        const promoted = orch.promoteQueuedTurnToSteer(sessionId, secondId);
        expect(promoted.item.id).toBe(secondId);
        expect(promoted.item.status).toBe("dispatched");
        expect(promoted.queue.items.map((i) => i.id)).toEqual([firstId]);

        // Requeue promoted item back to front (e.g. if steer RPC failed)
        const restored = orch.requeueTurnAtFront(sessionId, secondId);
        expect(restored?.items.map((i) => [i.position, i.id])).toEqual([
          [0, secondId],
          [1, firstId],
        ]);

        // Resume clears pause and allows FIFO dequeue
        const resumed = orch.resumeSessionQueue(sessionId);
        expect(resumed.paused).toBe(false);
        expect(resumed.pauseReason).toBeNull();
        const next = orch.dequeueNextTurnForDispatch(sessionId);
        expect(next?.item.id).toBe(secondId);
      } finally {
        coreDb.close();
      }
    }
  });

  it("migrates queued turns and pause state atomically during session rollover", () => {
    const { coreDb, orch } = setupOrchestrator();
    try {
      const sess = orch.createSession({
        botId: "bot-1",
        contextWindowTokens: 1000,
      });
      orch.enqueueTurn(sess.id, { userPrompt: "Post-rollover task 1" });
      orch.enqueueTurn(sess.id, { userPrompt: "Post-rollover task 2" });
      orch.pauseSessionQueue(sess.id, "paused_before_rollover");

      // Push session over 80% context window so next submitTurn triggers automatic rollover
      coreDb.db
        .prepare("UPDATE sessions SET last_turn_context_tokens = 900, peak_context_tokens = 900 WHERE id = ?")
        .run(sess.id);

      const receipt = orch.submitTurn({
        callerId: "test",
        requestId: "req-rollover-queue",
        sessionId: sess.id,
        cwd: "/workspace",
        userPrompt: "Trigger rollover",
      });
      expect(receipt.rolledOverFrom).toBe(sess.id);
      expect(receipt.sessionId).not.toBe(sess.id);

      // Old session has zero remaining queued items; successor owns both items and pause state
      expect(orch.listSessionQueue(sess.id).items).toHaveLength(0);
      const migrated = orch.listSessionQueue(receipt.sessionId);
      expect(migrated.paused).toBe(true);
      expect(migrated.pauseReason).toBe("paused_before_rollover");
      expect(migrated.items.map((i) => [i.position, i.userPrompt])).toEqual([
        [0, "Post-rollover task 1"],
        [1, "Post-rollover task 2"],
      ]);

      // Deleting the successor session cleans up queued rows
      orch.deleteSession(receipt.sessionId);
      const remaining = coreDb.db
        .prepare("SELECT COUNT(*) AS cnt FROM session_queued_turns WHERE session_id = ?")
        .get(receipt.sessionId) as { cnt: number };
      expect(remaining.cnt).toBe(0);
    } finally {
      coreDb.close();
    }
  });
});
