import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CoreDatabase, CoreEventBus, CoreOrchestrator, GuardrailError } from "./index.js";

const tempDirs: string[] = [];

function setupEngine() {
  const dir = mkdtempSync(join(tmpdir(), "nous-core-soft-rollover-"));
  tempDirs.push(dir);
  const db = new CoreDatabase(join(dir, "core.db"));
  const bus = new CoreEventBus();
  const orch = new CoreOrchestrator(db, bus);
  orch.upsertNode({
    id: "node-1",
    name: "Dev Node",
    platform: "linux",
    arch: "x64",
    publicKey: "pk-test",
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
  return { dir, db, orch };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Bot softRolloverSteps persistence and validation", () => {
  it("supports creating, updating, preserving across unrelated updates, and clearing softRolloverSteps", () => {
    const { dir, db, orch } = setupEngine();
    try {
      // 1. Default unset -> undefined on BotRecord
      const bot = orch.createBot({
        name: "coder",
        defaultNodeId: "node-1",
        defaultProvider: "codex-acp",
        defaultModel: "gpt-5.4",
        homeDir: dir,
      });
      expect(bot.softRolloverSteps).toBeUndefined();

      // 2. Create directly with boundary values (50 and 500)
      const minBot = orch.createBot({
        name: "min-bot",
        defaultNodeId: "node-1",
        defaultProvider: "codex-acp",
        defaultModel: "gpt-5.4",
        homeDir: dir,
        softRolloverSteps: 50,
      });
      expect(minBot.softRolloverSteps).toBe(50);

      const maxBot = orch.createBot({
        name: "max-bot",
        defaultNodeId: "node-1",
        defaultProvider: "codex-acp",
        defaultModel: "gpt-5.4",
        homeDir: dir,
        softRolloverSteps: 500,
      });
      expect(maxBot.softRolloverSteps).toBe(500);

      // 3. Set via updateBot
      const updated = orch.updateBot(bot.id, { softRolloverSteps: 180 })!;
      expect(updated.softRolloverSteps).toBe(180);
      expect(orch.getBot(bot.id)?.softRolloverSteps).toBe(180);
      expect(orch.listBots().find((b) => b.id === bot.id)?.softRolloverSteps).toBe(180);

      // 4. Unrelated updateBot calls MUST preserve softRolloverSteps (silent-wipe regression)
      const afterDesc = orch.updateBot(bot.id, { description: "Primary coding bot" })!;
      expect(afterDesc.description).toBe("Primary coding bot");
      expect(afterDesc.softRolloverSteps).toBe(180);

      const afterFailover = orch.updateBot(bot.id, {
        failoverPolicy: { enabled: true, maxFailoversPerTurn: 2 },
        fallbackProviders: [{ provider: "claude-acp", model: "claude-sonnet-4-5", priority: 1 }],
      })!;
      expect(afterFailover.failoverPolicy?.enabled).toBe(true);
      expect(afterFailover.fallbackProviders).toHaveLength(1);
      expect(afterFailover.softRolloverSteps).toBe(180);

      const afterModelAndBudget = orch.updateBot(bot.id, {
        defaultModel: "gpt-5.4-mini",
        tokenBudgetPerRoot: 5_000_000,
      })!;
      expect(afterModelAndBudget.defaultModel).toBe("gpt-5.4-mini");
      expect(afterModelAndBudget.tokenBudgetPerRoot).toBe(5_000_000);
      expect(afterModelAndBudget.softRolloverSteps).toBe(180);

      // 5. Clear via null
      const cleared = orch.updateBot(bot.id, { softRolloverSteps: null })!;
      expect(cleared.softRolloverSteps).toBeUndefined();
      expect(orch.getBot(bot.id)?.softRolloverSteps).toBeUndefined();

      // 6. Legacy/direct config_json writes remain readable and preserved across updateBot
      const row = db.db
        .prepare("SELECT config_json FROM bots WHERE id = ?")
        .get(bot.id) as { config_json: string };
      const parsed = JSON.parse(row.config_json) as Record<string, unknown>;
      parsed.softRolloverSteps = 95;
      db.db
        .prepare("UPDATE bots SET config_json = ? WHERE id = ?")
        .run(JSON.stringify(parsed), bot.id);
      expect(orch.getBot(bot.id)?.softRolloverSteps).toBe(95);
      const preservedFromRaw = orch.updateBot(bot.id, { defaultEffort: "high" })!;
      expect(preservedFromRaw.defaultEffort).toBe("high");
      expect(preservedFromRaw.softRolloverSteps).toBe(95);
    } finally {
      db.close();
    }
  });

  it("rejects out-of-range, non-integer, and non-numeric softRolloverSteps with INVALID_BOT_CONFIG", () => {
    const { dir, db, orch } = setupEngine();
    try {
      const invalidValues: unknown[] = [49, 0, -10, 501, 1000, 80.5, Number.NaN, Number.POSITIVE_INFINITY, "180", {}];

      for (const bad of invalidValues) {
        let createErr: unknown;
        try {
          orch.createBot({
            name: `bad-create-${String(bad)}`,
            defaultNodeId: "node-1",
            defaultProvider: "codex-acp",
            defaultModel: "gpt-5.4",
            homeDir: dir,
            softRolloverSteps: bad as number,
          });
        } catch (err) {
          createErr = err;
        }
        expect(createErr).toBeInstanceOf(GuardrailError);
        expect((createErr as GuardrailError).code).toBe("INVALID_BOT_CONFIG");
      }

      const bot = orch.createBot({
        name: "stable-bot",
        defaultNodeId: "node-1",
        defaultProvider: "codex-acp",
        defaultModel: "gpt-5.4",
        homeDir: dir,
        softRolloverSteps: 120,
      });

      for (const bad of invalidValues) {
        let updateErr: unknown;
        try {
          orch.updateBot(bot.id, { softRolloverSteps: bad as number });
        } catch (err) {
          updateErr = err;
        }
        expect(updateErr).toBeInstanceOf(GuardrailError);
        expect((updateErr as GuardrailError).code).toBe("INVALID_BOT_CONFIG");
      }

      // Existing value remains intact after failed updates
      expect(orch.getBot(bot.id)?.softRolloverSteps).toBe(120);
    } finally {
      db.close();
    }
  });
});
