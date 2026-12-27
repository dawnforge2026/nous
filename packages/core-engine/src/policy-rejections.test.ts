import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CanonicalTurnEventSchema } from "@nous/protocol";
import { CoreDatabase, CoreEventBus, CoreOrchestrator, type DurableEventBroadcast } from "./index.js";

describe("Wave 3.8 — CoreOrchestrator assistant_final policyRejections & stopReason persistence", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const fn of cleanups.splice(0).reverse()) {
      fn();
    }
  });

  it("persists policyRejections and stopReason intact in SQLite session_events and durable broadcast", () => {
    const dir = join(tmpdir(), `nous-core-policy-rej-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const coreDb = new CoreDatabase(join(dir, "core.sqlite"));
    cleanups.push(() => coreDb.close());
    const bus = new CoreEventBus();
    const broadcasts: DurableEventBroadcast[] = [];
    bus.onDurable((evt) => broadcasts.push(evt));

    const orch = new CoreOrchestrator(coreDb, bus);
    orch.upsertNode({
      id: "node-core-test",
      name: "Core Test Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub_test_key",
      status: "online",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
    });
    const bot = orch.createBot({
      name: "CorePolicyBot",
      defaultNodeId: "node-core-test",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: dir,
    });
    const sess = orch.createSession({
      botId: bot.id,
      nodeId: "node-core-test",
    });
    const turn = orch.submitTurn({
      callerId: "test",
      requestId: "req-core-policy-1",
      sessionId: sess.id,
      userPrompt: "Write into readonly dir",
      permissionLevel: "L1",
    });

    const doneEvent = CanonicalTurnEventSchema.parse({
      type: "done",
      finalText: "",
      stopReason: "policy_rejected",
      policyRejections: [
        {
          reason: "readonly_root_write_denied",
          toolName: "execute",
          summary: "touch /ro/blocked.txt",
          matchedPath: "/ro/blocked.txt",
          timestamp: Date.now(),
        },
      ],
    });

    orch.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      event: doneEvent,
    });

    const persisted = orch.listSessionEvents(sess.id).find((e) => e.kind === "assistant_final");
    expect(persisted).toBeDefined();
    expect(persisted!.payload).toMatchObject({
      finalText: "",
      stopReason: "policy_rejected",
      policyRejections: [
        {
          reason: "readonly_root_write_denied",
          toolName: "execute",
          summary: "touch /ro/blocked.txt",
          matchedPath: "/ro/blocked.txt",
        },
      ],
    });

    const durableBroadcast = broadcasts.find((b) => b.kind === "assistant_final");
    expect(durableBroadcast).toBeDefined();
    expect(durableBroadcast!.payload).toMatchObject({
      finalText: "",
      stopReason: "policy_rejected",
      policyRejections: [
        expect.objectContaining({
          reason: "readonly_root_write_denied",
          matchedPath: "/ro/blocked.txt",
        }),
      ],
    });
  });
});
