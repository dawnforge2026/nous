import { describe, expect, it } from "vitest";
import { CoreDatabase, CoreEventBus, CoreOrchestrator } from "./index.js";

describe("Knowledge v2 Core Engine — Strict Attribution Filters & Session Hierarchy Events", () => {
  function setup() {
    const db = new CoreDatabase(":memory:");
    const eventBus = new CoreEventBus();
    const orchestrator = new CoreOrchestrator(db, eventBus);
    orchestrator.upsertNode({
      id: "node-1",
      name: "Node 1",
      platform: "linux",
      arch: "x64",
      publicKey: "pub-1",
      status: "online",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: ["/tmp"],
    });
    const bot = orchestrator.createBot({
      name: "Bot",
      slug: "bot",
      defaultNodeId: "node-1",
      defaultProvider: "codex-acp",
      defaultModel: "default",
      homeDir: "/tmp",
      permissionPolicy: "L1",
    });
    return { db, orchestrator, bot };
  }

  it("filters updateTurnAttributionOutcome by injectionModes and itemKeys while remaining backward-compatible when omitted", () => {
    const { db, orchestrator, bot } = setup();
    try {
      const sess = orchestrator.createSession({ botId: bot.id });
      const eJit1 = orchestrator.recordKnowledgeAttributionEvent({
        sessionId: sess.id,
        turnIndex: 1,
        botId: bot.id,
        itemKind: "memory",
        itemKey: "global::pitfall:card-a",
        injectionMode: "jit_recall",
      });
      const eJit2 = orchestrator.recordKnowledgeAttributionEvent({
        sessionId: sess.id,
        turnIndex: 1,
        botId: bot.id,
        itemKind: "memory",
        itemKey: "global::pitfall:card-b",
        injectionMode: "jit_recall",
      });
      const eMcp = orchestrator.recordKnowledgeAttributionEvent({
        sessionId: sess.id,
        turnIndex: 1,
        botId: bot.id,
        itemKind: "memory",
        itemKey: "global::pitfall:card-c",
        injectionMode: "mcp_read",
      });
      const eRoute = orchestrator.recordKnowledgeAttributionEvent({
        sessionId: sess.id,
        turnIndex: 1,
        botId: bot.id,
        itemKind: "skill",
        itemKey: "skill-x",
        injectionMode: "skill_route",
      });
      const eLoad = orchestrator.recordKnowledgeAttributionEvent({
        sessionId: sess.id,
        turnIndex: 1,
        botId: bot.id,
        itemKind: "skill",
        itemKey: "skill-x",
        injectionMode: "skill_load",
      });

      // Empty filter array updates 0 rows safely
      expect(
        orchestrator.updateTurnAttributionOutcome({
          sessionId: sess.id,
          turnIndex: 1,
          injectionModes: [],
          helped: true,
        }),
      ).toBe(0);
      expect(
        orchestrator.updateTurnAttributionOutcome({
          sessionId: sess.id,
          turnIndex: 1,
          itemKeys: [],
          helped: true,
        }),
      ).toBe(0);

      // Explicit modes only -> marks mcp_read & skill_load, leaves jit_recall & skill_route untouched
      const explicitUpdated = orchestrator.updateTurnAttributionOutcome({
        sessionId: sess.id,
        turnIndex: 1,
        injectionModes: ["mcp_read", "skill_load"],
        helped: true,
      });
      expect(explicitUpdated).toBe(2);

      // Specific itemKeys on jit_recall -> marks only card-a
      const jitUpdated = orchestrator.updateTurnAttributionOutcome({
        sessionId: sess.id,
        turnIndex: 1,
        itemKind: "memory",
        injectionModes: ["jit_recall"],
        itemKeys: ["global::pitfall:card-a"],
        helped: true,
      });
      expect(jitUpdated).toBe(1);

      const events = orchestrator.listKnowledgeAttributionEvents({ sessionId: sess.id, turnIndex: 1 });
      const byId = new Map(events.map((e) => [e.id, e]));
      expect(byId.get(eMcp.id)?.helped).toBe(true);
      expect(byId.get(eLoad.id)?.helped).toBe(true);
      expect(byId.get(eJit1.id)?.helped).toBe(true);
      expect(byId.get(eJit2.id)?.helped).toBe(false);
      expect(byId.get(eRoute.id)?.helped).toBe(false);

      // Distinct session IDs per item key
      const s2 = orchestrator.createSession({ botId: bot.id });
      orchestrator.recordKnowledgeAttributionEvent({
        sessionId: s2.id,
        turnIndex: 1,
        botId: bot.id,
        itemKind: "memory",
        itemKey: "global::pitfall:card-a",
        injectionMode: "jit_recall",
      });
      const sessionsByKey = orchestrator.listKnowledgeAttributionSessionIdsByItemKey({
        itemKind: "memory",
      });
      expect(sessionsByKey.get("global::pitfall:card-a")?.sort()).toEqual([sess.id, s2.id].sort());
    } finally {
      db.close();
    }
  });

  it("includes parentSessionId and edgeKind on listRecentSessionEventsByKinds", () => {
    const { db, orchestrator, bot } = setup();
    try {
      const parent = orchestrator.createSession({ botId: bot.id });
      const child = orchestrator.createSession({
        botId: bot.id,
        parentSessionId: parent.id,
      });
      const sidechat = orchestrator.createSidechatSession({
        parentSessionId: parent.id,
      });

      orchestrator.submitTurn({
        callerId: "test",
        requestId: "r1",
        sessionId: parent.id,
        cwd: "/tmp",
        userPrompt: "Root prompt",
      });
      orchestrator.submitTurn({
        callerId: "test",
        requestId: "r2",
        sessionId: child.id,
        cwd: "/tmp",
        userPrompt: "Child delegated prompt",
      });
      orchestrator.submitTurn({
        callerId: "test",
        requestId: "r3",
        sessionId: sidechat.id,
        cwd: "/tmp",
        userPrompt: "Sidechat prompt",
      });

      const events = orchestrator.listRecentSessionEventsByKinds({
        kinds: ["user_msg"],
        sinceMs: Date.now() - 60_000,
      });
      const bySession = new Map(events.map((e) => [e.sessionId, e]));
      expect(bySession.get(parent.id)?.parentSessionId).toBeNull();
      expect(bySession.get(parent.id)?.edgeKind).toBe("root");
      expect(bySession.get(child.id)?.parentSessionId).toBe(parent.id);
      expect(bySession.get(child.id)?.edgeKind).toBe("delegation");
      expect(bySession.get(sidechat.id)?.parentSessionId).toBe(parent.id);
      expect(bySession.get(sidechat.id)?.edgeKind).toBe("sidechat");
    } finally {
      db.close();
    }
  });
});
