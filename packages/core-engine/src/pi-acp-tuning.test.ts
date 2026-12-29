import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { classifyToolCategory } from "@nous/protocol";
import {
  classifyObservatoryToolCategory,
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  normalizeObservatoryToolName,
} from "./index.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("core-engine pi-acp tuning: dynamic contextWindowTokens, Observatory costUsd, and tool categories", () => {
  it("resolves contextWindowTokens from node.capabilities.providerModels on session create, switchModel, and forkSession", () => {
    const root = makeTempDir("nous-core-pi-cw-");
    const db = new CoreDatabase(join(root, "hub.sqlite"));
    const bus = new CoreEventBus();
    const orch = new CoreOrchestrator(db, bus);

    try {
      orch.upsertNode({
        id: "node-pi-1",
        name: "pi-node",
        platform: "linux",
        arch: "x64",
        publicKey: "pub_test",
        capabilities: {
          acpProviders: ["pi-acp"],
          providerModels: {
            "pi-acp": [
              { id: "mock-gw/huge-1m", label: "Huge 1M", contextWindowTokens: 1_000_000 },
              { id: "mock-gw/medium-256k", label: "Medium 256K", contextWindowTokens: 256_000 },
            ],
          },
          herdrCore: false,
          agentBrowser: false,
          osSandbox: "none",
          cow: "none",
        },
        allowedRoots: [root],
        status: "online",
      });

      const bot = orch.createBot({
        name: "pi-bot",
        defaultNodeId: "node-pi-1",
        defaultProvider: "pi-acp",
        defaultModel: "mock-gw/huge-1m",
        homeDir: root,
      });

      // 1. Session create uses discovered 1,000,000 context window (not hardcoded 200,000!)
      const sess = orch.createSession({ botId: bot.id });
      expect(sess.contextWindowTokens).toBe(1_000_000);

      // 2. Unique bare model suffix also resolves dynamically
      const bareSess = orch.createSession({ botId: bot.id, model: "medium-256k" });
      expect(bareSess.contextWindowTokens).toBe(256_000);

      // 3. switchModel resolves target model's discovered context window
      const switched = orch.switchModel({
        sessionId: bareSess.id,
        model: "mock-gw/huge-1m",
      });
      expect(switched.contextWindowTokens).toBe(1_000_000);

      // 4. forkSession switching model resolves target model's discovered context window
      const forked = orch.forkSession({
        sourceSessionId: sess.id,
        model: "mock-gw/medium-256k",
        strategy: "continuity_brief",
      });
      expect(forked.session.contextWindowTokens).toBe(256_000);
    } finally {
      db.close();
    }
  });

  it("aggregates provider-reported costUsd on usage events in Observatory for custom unpriced Pi models", () => {
    const root = makeTempDir("nous-core-pi-cost-");
    const db = new CoreDatabase(join(root, "hub.sqlite"));
    const bus = new CoreEventBus();
    const orch = new CoreOrchestrator(db, bus);

    try {
      orch.upsertNode({
        id: "node-pi-cost",
        name: "pi-cost-node",
        platform: "linux",
        arch: "x64",
        publicKey: "pub_test",
        capabilities: {
          acpProviders: ["pi-acp"],
          herdrCore: false,
          agentBrowser: false,
          osSandbox: "none",
          cow: "none",
        },
        allowedRoots: [root],
        status: "online",
      });

      const bot = orch.createBot({
        name: "pi-custom-pricing-bot",
        defaultNodeId: "node-pi-cost",
        defaultProvider: "pi-acp",
        defaultModel: "local-gw/unpriced-custom-model-v9",
        homeDir: root,
      });
      const sess = orch.createSession({ botId: bot.id });
      const turn = orch.submitTurn({
        sessionId: sess.id,
        callerId: "owner",
        userPrompt: "Hello",
        cwd: root,
        requestId: "req_cost_1",
      });
      const locked = orch.getSession(sess.id)!;

      orch.ingestTurnEvent({
        sessionId: sess.id,
        runId: turn.runId,
        generation: locked.generation,
        event: {
          type: "usage",
          inputTokens: 1200,
          uncachedInputTokens: 700,
          cachedTokens: 500,
          outputTokens: 150,
          peakContextTokens: 1200,
          costUsd: 0.0123,
        },
      });
      orch.ingestTurnEvent({
        sessionId: sess.id,
        runId: turn.runId,
        generation: locked.generation,
        event: { type: "done", finalText: "Hi" },
      });

      const allView = orch.getObservatoryOverview({ range: "all" });
      expect(allView.tokens.estimatedCostUsd).toBeCloseTo(0.0123, 4);
      expect(allView.byBot[0]?.estimatedCostUsd).toBeCloseTo(0.0123, 4);

      const dayView = orch.getObservatoryOverview({ range: "24h" });
      expect(dayView.tokens.estimatedCostUsd).toBeCloseTo(0.0123, 4);
      expect(dayView.byBot[0]?.estimatedCostUsd).toBeCloseTo(0.0123, 4);
    } finally {
      db.close();
    }
  });

  it("classifies tool_search and codemode cleanly in protocol and Observatory helpers", () => {
    expect(classifyToolCategory("codemode")).toBe("mcp");
    expect(classifyToolCategory("tool_search")).toBe("file_read");
    expect(classifyObservatoryToolCategory(normalizeObservatoryToolName("tool_search"))).toBe("Search");
    expect(classifyObservatoryToolCategory(normalizeObservatoryToolName("codemode"))).toBe("MCP");
  });
});
