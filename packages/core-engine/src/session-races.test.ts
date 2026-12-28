import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  applyMigrationV33,
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  SCHEMA_VERSION,
} from "./index.js";

describe("Migration v33 & CoreOrchestrator Session Races", () => {
  it("applies migration v33 idempotently and exposes SCHEMA_VERSION >= 33", () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-v33-mig-"));
    try {
      const dbPath = join(dir, "core.sqlite");
      const coreDb = new CoreDatabase(dbPath);
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(33);

      // Re-apply migration twice — must be 100% idempotent
      applyMigrationV33(coreDb.db);
      applyMigrationV33(coreDb.db);

      const cols = coreDb.db.prepare("PRAGMA table_info(sessions)").all() as Array<{
        name: string;
      }>;
      const colNames = new Set(cols.map((c) => c.name));
      expect(colNames.has("race_id")).toBe(true);
      expect(colNames.has("race_lane_id")).toBe(true);

      const tables = coreDb.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: string }>;
      const tableNames = new Set(tables.map((t) => t.name));
      expect(tableNames.has("session_races")).toBe(true);
      expect(tableNames.has("session_race_lanes")).toBe(true);

      coreDb.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("creates a multi-lane race, persists stable blind aliases, eliminates lanes, and selects winner", () => {
    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());

    orch.upsertNode({
      id: "node_1",
      name: "Local Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk_test",
      capabilities: {
        acpProviders: ["claude", "codex", "agy-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "reflink",
      },
      status: "online",
    });

    orch.createBot({
      id: "bot_dev",
      name: "Builder",
      defaultNodeId: "node_1",
      defaultProvider: "claude",
      defaultModel: "claude-sonnet-4-6",
      defaultEffort: "medium",
      permissionPolicy: "L1",
      homeDir: "/tmp",
    });

    const s1 = orch.createSession({
      botId: "bot_dev",
      provider: "claude",
      model: "claude-opus-4-6",
      effort: "high",
      title: "[Race] Design · Builder (claude/claude-opus-4-6)",
    });
    const s2 = orch.createSession({
      botId: "bot_dev",
      provider: "codex",
      model: "gpt-5.4",
      effort: "high",
      title: "[Race] Design · Builder (codex/gpt-5.4)",
    });
    const s3 = orch.createSession({
      botId: "bot_dev",
      provider: "agy-acp",
      model: "gemini-3.1-pro",
      effort: "medium",
      title: "[Race] Design · Builder (agy-acp/gemini-3.1-pro)",
    });

    const race = orch.createRace({
      title: "Design Race",
      initialPrompt: "Implement caching layer",
      isolationMode: "auto_isolated",
      blindMode: true,
      lanes: [
        {
          laneId: "lane_1",
          laneIndex: 0,
          label: "Builder (claude/claude-opus-4-6)",
          botId: "bot_dev",
          nodeId: "node_1",
          sessionId: s1.id,
          provider: "claude",
          model: "claude-opus-4-6",
          effort: "high",
        },
        {
          laneId: "lane_2",
          laneIndex: 1,
          label: "Builder (codex/gpt-5.4)",
          botId: "bot_dev",
          nodeId: "node_1",
          sessionId: s2.id,
          provider: "codex",
          model: "gpt-5.4",
          effort: "high",
        },
        {
          laneId: "lane_3",
          laneIndex: 2,
          label: "Builder (agy-acp/gemini-3.1-pro)",
          botId: "bot_dev",
          nodeId: "node_1",
          sessionId: s3.id,
          provider: "agy-acp",
          model: "gemini-3.1-pro",
          effort: "medium",
        },
      ],
    });

    expect(race.lanes).toHaveLength(3);
    expect(race.blindMode).toBe(true);
    expect(race.blindRevealedAt).toBeNull();
    const aliases1 = race.lanes.map((l) => l.blindAlias);
    expect([...aliases1].sort()).toEqual(["Candidate A", "Candidate B", "Candidate C"]);

    // Subsequent reads preserve the exact persisted blind alias permutation
    const reloaded = orch.getRace(race.id)!;
    expect(reloaded.lanes.map((l) => l.blindAlias)).toEqual(aliases1);

    // Sessions now expose raceId & raceLaneId directly without N+1 queries
    const updatedS1 = orch.getSession(s1.id)!;
    expect(updatedS1.raceId).toBe(race.id);
    expect(updatedS1.raceLaneId).toBe("lane_1");
    expect(orch.getRaceBySessionId(s2.id)?.id).toBe(race.id);

    // Eliminate lane 3
    const afterElim = orch.markRaceLaneEliminated(race.id, "lane_3", "too slow");
    const lane3 = afterElim.lanes.find((l) => l.laneId === "lane_3")!;
    expect(lane3.status).toBe("eliminated");
    expect(lane3.eliminatedReason).toBe("too slow");
    expect(lane3.eliminatedAt).toBeGreaterThan(0);

    // Select winner (auto-reveals blind mode)
    const decided = orch.selectRaceWinner(race.id, "lane_2");
    expect(decided.status).toBe("decided");
    expect(decided.winnerLaneId).toBe("lane_2");
    expect(decided.winnerSessionId).toBe(s2.id);
    expect(decided.blindRevealedAt).toBeGreaterThan(0);
    expect(decided.lanes.find((l) => l.laneId === "lane_2")?.status).toBe("winner");

    coreDb.close();
  });
});
