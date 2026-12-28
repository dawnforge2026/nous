import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "@nous/hub";
import { buildCli } from "./index.js";

const tempDirs: string[] = [];
const hubs: HubServer[] = [];

function mkDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (hubs.length > 0) {
    await hubs.pop()!.stop().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function runCliJson(args: string[]): Promise<unknown> {
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...items: unknown[]) => {
    logs.push(items.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
  };
  try {
    const cli = buildCli();
    await cli.parseAsync(args, { from: "user" });
  } finally {
    console.log = origLog;
  }
  return JSON.parse(logs.join("\n"));
}

describe("@nous/cli: nous races & session fork-race", () => {
  it("runs races create/list/get/followup/eliminate/reveal/diffs/winner and session broadcast --target & fork-race with --json", async () => {
    const root = mkDir("nous-cli-races-");
    const token = "cli-races-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(root, "core.sqlite"),
      artifactDir: join(root, "artifacts"),
      knowledgeDir: join(root, "knowledge"),
      apiToken: token,
      defaultCwd: root,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 50,
    });
    hubs.push(hub);
    await hub.start();

    hub.orchestrator.upsertNode({
      id: "node_cli",
      name: "node_cli",
      platform: "linux",
      arch: "x64",
      status: "online",
      publicKey: "pk_cli",
      allowedRoots: [root],
      capabilities: {
        acpProviders: ["claude", "codex"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
    });

    const bot = hub.orchestrator.createBot({
      id: "bot_cli",
      name: "CliCoder",
      defaultNodeId: "node_cli",
      defaultProvider: "claude",
      defaultModel: "claude-sonnet-4-6",
      defaultEffort: "medium",
      permissionPolicy: "L1",
      homeDir: root,
    });

    const baseArgs = ["--hub", hub.baseUrl, "--token", token, "--json"];

    const created = (await runCliJson([
      ...baseArgs,
      "races",
      "create",
      "--target",
      `${bot.id}:claude:claude-opus-4-6:high`,
      "--target",
      `${bot.id}:codex:gpt-5.4:medium`,
      "--prompt",
      "Design rate limiter",
      "--title",
      "Rate Limiter CLI Race",
      "--blind",
    ])) as { raceId: string; created: Array<{ sessionId: string; runId: string }> };

    expect(created.raceId).toMatch(/^race_/);
    expect(created.created).toHaveLength(2);

    const listed = (await runCliJson([...baseArgs, "races", "list"])) as {
      races: Array<{ id: string }>;
    };
    expect(listed.races.some((r) => r.id === created.raceId)).toBe(true);

    const got = (await runCliJson([...baseArgs, "races", "get", created.raceId])) as {
      race: { id: string; blindMode: boolean; lanes: Array<{ laneId: string }> };
    };
    expect(got.race.id).toBe(created.raceId);
    expect(got.race.blindMode).toBe(true);
    expect(got.race.lanes).toHaveLength(2);

    const revealed = (await runCliJson([...baseArgs, "races", "reveal", created.raceId])) as {
      ok: true;
      race: { blindRevealedAt: number | null };
    };
    expect(revealed.race.blindRevealedAt).toBeGreaterThan(0);

    const diffs = (await runCliJson([...baseArgs, "races", "diffs", created.raceId])) as {
      raceId: string;
      lanes: unknown[];
    };
    expect(diffs.raceId).toBe(created.raceId);
    expect(diffs.lanes).toHaveLength(2);

    const elim = (await runCliJson([
      ...baseArgs,
      "races",
      "eliminate",
      created.raceId,
      "lane_2",
      "--reason",
      "skipped",
    ])) as { ok: true; race: { lanes: Array<{ laneId: string; status: string }> } };
    expect(elim.race.lanes.find((l) => l.laneId === "lane_2")?.status).toBe("eliminated");

    // Complete lane 1 turn so followup & fork-race succeed cleanly
    hub.orchestrator.ingestTurnEvent({
      sessionId: created.created[0]!.sessionId,
      runId: created.created[0]!.runId,
      generation: 1,
      event: { type: "done", finalText: "Token bucket ready" },
    });

    const fu = (await runCliJson([
      ...baseArgs,
      "races",
      "followup",
      created.raceId,
      "--prompt",
      "Add burst support",
    ])) as { dispatched: Array<{ laneId: string }>; skipped: Array<{ laneId: string }> };
    expect(fu.dispatched.map((d) => d.laneId)).toEqual(["lane_1"]);
    expect(fu.skipped.map((s) => s.laneId)).toEqual(["lane_2"]);

    const winner = (await runCliJson([
      ...baseArgs,
      "races",
      "winner",
      created.raceId,
      "lane_1",
    ])) as { ok: true; race: { winnerLaneId: string } };
    expect(winner.race.winnerLaneId).toBe("lane_1");

    const forkRace = (await runCliJson([
      ...baseArgs,
      "session",
      "fork-race",
      "--session",
      created.created[0]!.sessionId,
      "--at-turn",
      "1",
      "--target",
      `${bot.id}:claude:claude-opus-4-6:high`,
      "--target",
      `${bot.id}:codex:gpt-5.4:high`,
      "--prompt",
      "Explore sliding window",
    ])) as { raceId: string; created: unknown[] };
    expect(forkRace.raceId).toMatch(/^race_/);
    expect(forkRace.created).toHaveLength(2);
  });
});
