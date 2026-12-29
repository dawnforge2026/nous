import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ArtifactStore } from "./artifact-store.js";
import { CoreDatabase } from "./database.js";
import { CoreEventBus } from "./event-bus.js";
import { CoreOrchestrator } from "./orchestrator.js";

describe("@nous/core-engine PR-24 hardening (ArtifactStore & compactColdToolResults)", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        fn();
      } catch {
        // ignore cleanup errors
      }
    }
  });

  it("returns null from ArtifactStore.readBytes when backing .blob file is missing (ENOENT) and rejects trailing .extra token segments", () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-core-pr24-art-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    const db = new CoreDatabase(":memory:");
    cleanups.push(() => db.close());

    const store = new ArtifactStore(db, dir, "test-hmac-secret");
    const stored = store.put({
      data: Buffer.from("artifact-content", "utf-8"),
      mimeType: "text/plain",
    });

    const validToken = store.signToken(stored.id);
    expect(store.verifyToken(stored.id, validToken)).toBe(true);
    expect(store.verifyToken(stored.id, `${validToken}.extra`)).toBe(false);
    expect(store.verifyToken(stored.id, `${validToken}.`)).toBe(false);
    expect(store.verifyToken(stored.id, `notanumber.${validToken.split(".")[1]}`)).toBe(false);

    // Deleting the backing .blob file must return null instead of throwing unhandled ENOENT
    rmSync(stored.storagePath, { force: true });
    expect(store.readBytes(stored.id)).toBeNull();
  });

  it("guards compactColdToolResults against non-positive and non-finite olderThanMs values", () => {
    const db = new CoreDatabase(":memory:");
    cleanups.push(() => db.close());
    const bus = new CoreEventBus();
    const orch = new CoreOrchestrator(db, bus);

    orch.upsertNode({
      id: "node-c1",
      name: "Compact Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-c1",
      capabilities: {
        acpProviders: ["mock-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [],
      status: "online",
    });
    const bot = orch.createBot({
      name: "compact-bot",
      defaultNodeId: "node-c1",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: "/srv/compact",
    });
    const sess = orch.createSession({ botId: bot.id });
    const now = Date.now();
    const largeOutput = "x".repeat(2000);
    db.db
      .prepare(
        `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, created_at)
         VALUES ('evt_c1', ?, 1, 1, 'tool_result', ?, ?)`,
      )
      .run(sess.id, JSON.stringify({ callId: "c1", output: largeOutput }), now - 10_000);
    db.db.prepare("UPDATE sessions SET status = 'closed' WHERE id = ?").run(sess.id);

    // Non-positive and non-finite durations must return 0 and NEVER compact recent closed-session results
    expect(orch.compactColdToolResults(0, now)).toBe(0);
    expect(orch.compactColdToolResults(-86_400_000, now)).toBe(0);
    expect(orch.compactColdToolResults(Number.NaN, now)).toBe(0);
    expect(orch.compactColdToolResults(Number.POSITIVE_INFINITY, now)).toBe(0);

    const untouched = db.db
      .prepare("SELECT payload_json FROM session_events WHERE event_id = 'evt_c1'")
      .get() as { payload_json: string };
    expect(JSON.parse(untouched.payload_json).compacted).toBeUndefined();

    // Legitimate positive duration older than event age compacts cleanly
    expect(orch.compactColdToolResults(1_000, now)).toBe(1);
    const compactedRow = db.db
      .prepare("SELECT payload_json FROM session_events WHERE event_id = 'evt_c1'")
      .get() as { payload_json: string };
    expect(JSON.parse(compactedRow.payload_json).compacted).toBe(true);
  });
});
