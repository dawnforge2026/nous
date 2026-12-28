import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "@nous/hub";
import { SessionBroadcastResponseSchema } from "@nous/protocol";
import { buildCli } from "./index.js";

async function runCliCapture(argv: string[]): Promise<string> {
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args.map((a) => String(a)).join(" "));
  };
  try {
    const cli = buildCli();
    cli.exitOverride();
    await cli.parseAsync(["node", "nous", ...argv]);
  } finally {
    console.log = origLog;
  }
  return logs.join("\n");
}

describe("@nous/cli: nous session broadcast", () => {
  const tempDirs: string[] = [];
  let hub: HubServer | null = null;

  function mkDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(dir, { recursive: true });
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    if (hub) {
      await hub.stop();
      hub = null;
    }
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("parses --bots, invokes POST /api/v1/sessions/broadcast, and prints clean human + --json output", async () => {
    const root = mkDir("nous-cli-broadcast");
    const token = "cli-broadcast-token";
    hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      artifactDir: join(root, "artifacts"),
      knowledgeDir: join(root, "knowledge"),
      apiToken: token,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
    });
    const started = await hub.start();

    hub.orchestrator.upsertNode({
      id: "node-cli-bcast",
      name: "CLI Node",
      platform: "linux",
      arch: "x64",
      status: "online",
      publicKey: "pub-cli-bcast",
      allowedRoots: [root],
      capabilities: {
        acpProviders: ["claude-code-acp", "codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
    });
    const botA = hub.orchestrator.createBot({
      id: "bot-arch-a",
      name: "Architect A",
      defaultNodeId: "node-cli-bcast",
      defaultProvider: "claude-code-acp",
      defaultModel: "claude-sonnet-4-6",
      defaultEffort: "medium",
      permissionPolicy: "L1",
      homeDir: root,
    });
    const botB = hub.orchestrator.createBot({
      id: "bot-arch-b",
      name: "Architect B",
      defaultNodeId: "node-cli-bcast",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      defaultEffort: "high",
      permissionPolicy: "L1",
      homeDir: root,
    });
    const ws = hub.orchestrator.createWorkstream({ title: "CLI Broadcast WS" });

    // 1. JSON mode
    const rawJson = await runCliCapture([
      "--hub",
      started.baseUrl,
      "--token",
      token,
      "--json",
      "session",
      "broadcast",
      "--bots",
      `${botA.id},${botB.id}`,
      "--prompt",
      "Compare two WebSocket reconnect backoff curves.",
      "--title",
      "Backoff A/B",
      "--workstream",
      ws.id,
      "--request-id",
      "cli-bcast-req-1",
    ]);

    const parsed = SessionBroadcastResponseSchema.parse(JSON.parse(rawJson));
    expect(parsed.broadcastId).toMatch(/^bcast_/);
    expect(parsed.errors).toEqual([]);
    expect(parsed.created).toHaveLength(2);
    expect(parsed.created.map((c) => c.botId)).toEqual([botA.id, botB.id]);

    // 2. Human-readable mode
    const humanOut = await runCliCapture([
      "--hub",
      started.baseUrl,
      "--token",
      token,
      "session",
      "broadcast",
      "--bots",
      `${botA.id},${botB.id}`,
      "--prompt",
      "Summarize pros and cons of WAL checkpointing.",
    ]);
    expect(humanOut).toContain("Broadcast bcast_");
    expect(humanOut).toContain("Architect A");
    expect(humanOut).toContain("Architect B");
    expect(humanOut).toContain("created 2 session(s)");

    // 3. Rejects < 2 bots cleanly before calling Hub
    await expect(
      runCliCapture([
        "--hub",
        started.baseUrl,
        "--token",
        token,
        "session",
        "broadcast",
        "--bots",
        botA.id,
        "--prompt",
        "Single bot should fail",
      ]),
    ).rejects.toThrow(/expected 2\.\.6/i);
  });
});
