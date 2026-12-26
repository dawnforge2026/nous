import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "./hub-server.js";

describe("HubServer cross-OS remote Bot cwd preservation (Fix 2)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // Ensure remaining teardown steps (hub.stop, rmSync) still run
      }
    }
  });

  it("preserves remote macOS and Windows bot.homeDir paths during delegation and parent wakeup without local Hub existsSync", async () => {
    const workRoot = join(tmpdir(), `nous-hub-remote-cwd-${Date.now()}`);
    cleanups.push(() => rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    const hub = new HubServer({
      dbPath: ":memory:",
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      port: 0,
      outboxPollMs: 60_000, // Keep effects inspectable in pending outbox without needing live remote nodes
      defaultCwd: "/srv/linux-hub-fallback",
      defaultUseSandbox: false,
    });
    cleanups.push(() => hub.stop());

    // Register Linux coordinator, macOS remote worker, and Windows remote worker
    hub.orchestrator.upsertNode({
      id: "node-linux",
      name: "linux-hub",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-linux",
      capabilities: { acpProviders: ["mock-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [],
    });
    hub.orchestrator.upsertNode({
      id: "node-macos",
      name: "mac-studio",
      platform: "darwin",
      arch: "arm64",
      publicKey: "pk-mac",
      capabilities: { acpProviders: ["mock-acp"], herdrCore: false, agentBrowser: false, osSandbox: "seatbelt", cow: "apfs" },
      allowedRoots: [],
    });
    hub.orchestrator.upsertNode({
      id: "node-win",
      name: "win-box",
      platform: "win32",
      arch: "x64",
      publicKey: "pk-win",
      capabilities: { acpProviders: ["mock-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [],
    });

    const macParentBot = hub.orchestrator.createBot({
      name: "mac-parent",
      defaultNodeId: "node-macos",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: "/Users/dev/bot-parent",
    });
    hub.orchestrator.createBot({
      name: "mac-worker",
      defaultNodeId: "node-macos",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: "/Users/dev/bot-a",
    });
    hub.orchestrator.createBot({
      name: "win-worker",
      defaultNodeId: "node-win",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: "D:\\bots\\bot-b",
    });

    const parentSess = hub.orchestrator.createSession({ botId: macParentBot.id });

    // 1. Delegate to remote macOS Bot -> outbox node.run_turn MUST receive exact `/Users/dev/bot-a`!
    const macResp = (await hub.tools.handleMcpJsonRpc(parentSess.id, {
      jsonrpc: "2.0",
      id: "del-mac",
      method: "tools/call",
      params: {
        name: "nous_bot_delegate",
        arguments: { targetBot: "mac-worker", prompt: "Inspect Xcode build" },
      },
    })) as { result?: { content?: Array<{ text?: string }> } };
    const macResult = JSON.parse(macResp.result!.content![0]!.text!) as { childSessionId: string; runId: string };

    // 2. Delegate to remote Windows Bot -> outbox node.run_turn MUST receive exact `D:\bots\bot-b`!
    const winResp = (await hub.tools.handleMcpJsonRpc(parentSess.id, {
      jsonrpc: "2.0",
      id: "del-win",
      method: "tools/call",
      params: {
        name: "nous_bot_delegate",
        arguments: { targetBot: "win-worker", prompt: "Inspect MSVC build" },
      },
    })) as { result?: { content?: Array<{ text?: string }> } };
    const winResult = JSON.parse(winResp.result!.content![0]!.text!) as { childSessionId: string; runId: string };

    const getOutboxCwd = (sessionId: string): string => {
      const row = hub.coreDb.db
        .prepare(
          "SELECT payload_json FROM outbox_effects WHERE session_id = ? AND effect_type = 'node.run_turn' ORDER BY created_at DESC LIMIT 1",
        )
        .get(sessionId) as { payload_json: string } | undefined;
      expect(row).toBeDefined();
      return (JSON.parse(row!.payload_json) as { cwd: string }).cwd;
    };

    expect(getOutboxCwd(macResult.childSessionId)).toBe("/Users/dev/bot-a");
    expect(getOutboxCwd(winResult.childSessionId)).toBe("D:\\bots\\bot-b");

    // 3. When remote child completes, parent wakeup on macOS Bot MUST preserve `/Users/dev/bot-parent`!
    hub.orchestrator.ingestTurnEvent({
      sessionId: winResult.childSessionId,
      runId: winResult.runId,
      generation: 1,
      event: { type: "done", finalText: "Windows build succeeded" },
    });

    expect(getOutboxCwd(parentSess.id)).toBe("/Users/dev/bot-parent");
  });
});
