import { describe, expect, it } from "vitest";
import { CoreDatabase, CoreEventBus, CoreOrchestrator } from "./index.js";

describe("CoreOrchestrator clientMessageId echo on durable user_msg events", () => {
  it("echoes clientMessageId on user_msg payload & receipt (including idempotency replay) and omits when absent", () => {
    const coreDb = new CoreDatabase(":memory:");
    const eventBus = new CoreEventBus();
    const orch = new CoreOrchestrator(coreDb, eventBus);

    orch.upsertNode({
      id: "node_cm",
      name: "Node CM",
      platform: "linux",
      arch: "x64",
      publicKey: "pub_cm",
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
      name: "CMBot",
      defaultNodeId: "node_cm",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: "/tmp/cmbot",
    });
    const sess = orch.createSession({ botId: bot.id, title: "CM Session" });

    const r1 = orch.submitTurn({
      callerId: "test",
      requestId: "req_cm_1",
      sessionId: sess.id,
      userPrompt: "Hello with id",
      clientMessageId: "  cmsg_core_1  ",
    });
    expect(r1.deduplicated).toBe(false);
    expect(r1.clientMessageId).toBe("cmsg_core_1");

    const r1Replay = orch.submitTurn({
      callerId: "test",
      requestId: "req_cm_1",
      sessionId: sess.id,
      userPrompt: "Hello with id",
      clientMessageId: "cmsg_core_1",
    });
    expect(r1Replay.deduplicated).toBe(true);
    expect(r1Replay.clientMessageId).toBe("cmsg_core_1");

    const r2 = orch.submitTurn({
      callerId: "test",
      requestId: "req_cm_2",
      sessionId: sess.id,
      userPrompt: "Hello legacy",
    });
    expect(r2.clientMessageId).toBeUndefined();

    const events = orch.listSessionEvents(sess.id);
    const userMsgs = events.filter((e) => e.kind === "user_msg");
    expect(userMsgs).toHaveLength(2);
    expect((userMsgs[0]!.payload as { clientMessageId?: string }).clientMessageId).toBe("cmsg_core_1");
    expect("clientMessageId" in (userMsgs[1]!.payload as Record<string, unknown>)).toBe(false);

    coreDb.close();
  });
});
