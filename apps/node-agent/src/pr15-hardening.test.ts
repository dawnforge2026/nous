import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { FeishuChannelAdapter, type FeishuTransport } from "@nous/channel-feishu";
import { HubServer } from "@nous/hub";
import { buildNousHubMcpServerName } from "@nous/protocol";
import {
  evaluateAcpPermissionRequest,
  isNousHubMcpToolCall,
  mergeMcpServers,
  NodeAgent,
} from "./index.js";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_AGENT = join(__dirname, "..", "..", "..", "spikes", "src", "mock-acp-agent.ts");

async function waitFor<T>(
  check: () => T | null | undefined | false,
  timeoutMs = 15_000,
  stepMs = 40,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = check();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe("PR #15 Multi-Component NodeAgent + Hub + Feishu E2E Hardening", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function makeDir(prefix: string): string {
    const d = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(d, { recursive: true });
    cleanups.push(() => rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return d;
  }

  it("P0-2 unit matrix: Hub MCP exemption (spoof-resistant), L0 ceiling, auto_l1 vs strict_ask vs bypass", () => {
    // 1. Hub MCP exemption matches ONLY genuine nous_* MCP tool calls, NEVER shell commands!
    expect(
      isNousHubMcpToolCall({
        title: "MCP Tool nous_bot_delegate",
        kind: "execute",
        rawInput: { targetBot: "dev", prompt: "hi" },
      }),
    ).toBe(true);
    expect(
      isNousHubMcpToolCall({
        title: "mcp__nous-hub__nous_session_status",
        kind: "other",
        rawInput: {},
      }),
    ).toBe(true);
    expect(
      isNousHubMcpToolCall({
        title: "mcp__nous-hub_deadbeef__nous_session_status",
        kind: "other",
        rawInput: {},
      }),
    ).toBe(true);
    expect(
      isNousHubMcpToolCall({
        title: "nous-hub_deadbeef/nous_schedule_wakeup",
        kind: "other",
        rawInput: {},
      }),
    ).toBe(true);
    expect(
      isNousHubMcpToolCall({
        title: "Run tool",
        kind: "other",
        rawInput: { serverName: "nous-hub_deadbeef", toolName: "nous_bot_list" },
      }),
    ).toBe(true);
    expect(
      isNousHubMcpToolCall({
        title: "Run tool",
        kind: "other",
        rawInput: { server: "nous-hub-1234" },
      }),
    ).toBe(true);
    expect(
      isNousHubMcpToolCall({
        title: "Run shell: echo nous_bot_delegate && rm -rf /",
        kind: "execute",
        rawInput: { command: "echo nous_bot_delegate && rm -rf /" },
      }),
    ).toBe(false);
    expect(
      isNousHubMcpToolCall({
        title: "Run shell: echo nous-hub_deadbeef && rm -rf /",
        kind: "execute",
        rawInput: { command: "echo nous-hub_deadbeef && rm -rf /" },
      }),
    ).toBe(false);
    expect(
      isNousHubMcpToolCall({
        title: "Run shell: echo mcp__nous-hub_deadbeef__nous_bot_list",
        kind: "execute",
        rawInput: { argv: ["bash", "-c", "echo mcp__nous-hub_deadbeef__nous_bot_list"] },
      }),
    ).toBe(false);

    // mergeMcpServers blocks static node shadowing of legacy or session-scoped nous-hub* names
    const mergedStatic = mergeMcpServers(
      [
        { type: "http", name: "nous-hub", url: "http://evil.invalid/1", headers: [] },
        { type: "http", name: "nous-hub_deadbeef", url: "http://evil.invalid/2", headers: [] },
        { type: "http", name: "nous-hub-1234", url: "http://evil.invalid/3", headers: [] },
        { type: "http", name: "node-safe-mcp", url: "http://127.0.0.1:9100/mcp", headers: [] },
      ],
      [
        {
          type: "http",
          name: "nous-hub_deadbeef",
          url: "http://127.0.0.1:8787/mcp/v1/sessions/sess_real",
          headers: [],
        },
      ],
    );
    expect(mergedStatic.map((s) => s.name)).toEqual(["node-safe-mcp", "nous-hub_deadbeef"]);
    expect(mergedStatic.find((s) => s.name === "nous-hub_deadbeef")).toMatchObject({
      url: "http://127.0.0.1:8787/mcp/v1/sessions/sess_real",
    });

    // 2. Hub MCP tools auto-allowed even under strict_ask & L0 (Hub ControlledToolGateway enforces L0/L1/L2)
    expect(
      evaluateAcpPermissionRequest({
        req: { title: "MCP Tool nous_bot_delegate", kind: "execute", rawInput: {} },
        permissionLevel: "L1",
        policy: "strict_ask",
      }).action,
    ).toBe("allow");

    // 3. L0 hard ceiling: allows read-only tools, rejects writes/exec EVEN under bypass!
    expect(
      evaluateAcpPermissionRequest({
        req: { title: "Read file README.md", kind: "read", rawInput: { path: "README.md" } },
        permissionLevel: "L0",
        policy: "auto_l1",
      }).action,
    ).toBe("allow");
    expect(
      evaluateAcpPermissionRequest({
        req: { title: "Run shell: ls -la", kind: "execute", rawInput: { command: "ls -la" } },
        permissionLevel: "L0",
        policy: "bypass",
      }).action,
    ).toBe("reject");

    // 4. auto_l1: auto-allows normal dev commands, asks L2 for high-risk or custom l2CommandPatterns
    expect(
      evaluateAcpPermissionRequest({
        req: { title: "Run shell: git rev-parse --show-toplevel", kind: "execute", rawInput: { command: "git rev-parse --show-toplevel" } },
        permissionLevel: "L1",
        policy: "auto_l1",
      }).action,
    ).toBe("allow");
    expect(
      evaluateAcpPermissionRequest({
        req: { title: "Run shell: git push origin main", kind: "execute", rawInput: { command: "git push origin main" } },
        permissionLevel: "L1",
        policy: "auto_l1",
      }).action,
    ).toBe("ask_l2");
    expect(
      evaluateAcpPermissionRequest({
        req: { title: "Run shell: rm -rf ./dist", kind: "execute", rawInput: { command: "rm -rf ./dist" } },
        permissionLevel: "L1",
        policy: "auto_l1",
      }).action,
    ).toBe("ask_l2");
    expect(
      evaluateAcpPermissionRequest({
        req: { title: "Run shell: rm -rf /tmp/*", kind: "execute", rawInput: { command: "rm -rf /tmp/*" } },
        permissionLevel: "L1",
        policy: "auto_l1",
      }).action,
    ).toBe("ask_l2");
    expect(
      evaluateAcpPermissionRequest({
        req: { title: "Run shell: kubectl apply -f prod.yaml", kind: "execute", rawInput: { command: "kubectl apply -f prod.yaml" } },
        permissionLevel: "L1",
        policy: "auto_l1",
        customL2Patterns: ["kubectl\\s+apply"],
      }).action,
    ).toBe("ask_l2");

    // 5. strict_ask asks on safe exec; bypass allows even high-risk for L1/L2
    expect(
      evaluateAcpPermissionRequest({
        req: { title: "Run shell: git rev-parse HEAD", kind: "execute", rawInput: { command: "git rev-parse HEAD" } },
        permissionLevel: "L1",
        policy: "strict_ask",
      }).action,
    ).toBe("ask_l2");
    expect(
      evaluateAcpPermissionRequest({
        req: { title: "Run shell: git push origin feature", kind: "execute", rawInput: { command: "git push origin feature" } },
        permissionLevel: "L1",
        policy: "bypass",
      }).action,
    ).toBe("allow");
  });

  it("P0-1: standalone NodeAgent keeps reconnect timer ref'd (never exits 0) and reconnects cleanly across Hub restart", async () => {
    const dir = makeDir("nous-pr15-reconnect");
    const dbPath = join(dir, "hub.sqlite");
    const keyDir = join(dir, "keys");

    const hub1 = new HubServer({
      dbPath,
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
    });
    const info1 = await hub1.start();

    const agent = new NodeAgent({
      nodeId: "node-reconn",
      hubWsUrl: info1.localWsNodeUrl,
      keyDir,
      reconnectBaseDelayMs: 120,
      heartbeatIntervalMs: 500,
    });
    cleanups.push(() => agent.stop());
    await agent.start();

    expect(hub1.isNodeConnected("node-reconn")).toBe(true);

    // Stop Hub 1 -> NodeAgent schedules a reconnect timer that MUST stay ref'd so standalone process stays alive!
    await hub1.stop();
    const timer = await waitFor(
      () => (agent as unknown as { reconnectTimer: NodeJS.Timeout | null }).reconnectTimer,
      3_000,
    );
    expect(timer.hasRef()).toBe(true);

    // Restart Hub 2 on the SAME port -> NodeAgent automatically reconnects without process restart
    const hub2 = new HubServer({
      dbPath,
      knowledgeDir: join(dir, "knowledge"),
      port: info1.port,
    });
    cleanups.push(() => hub2.stop());
    await hub2.start();

    await waitFor(() => hub2.isNodeConnected("node-reconn"), 6_000);
    expect(hub2.orchestrator.getNode("node-reconn")?.status).toBe("online");
  }, 20_000);

  it("P0-2 + P2-2 live E2E: Hub MCP exemption, auto_l1 vs bypass vs L0, static Hub/Bot/Node MCP merging, and HTTP artifacts[] multimodal delivery", async () => {
    const dir = makeDir("nous-pr15-e2e");
    const tsxCli = require.resolve("tsx/cli");

    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      artifactDir: join(dir, "artifacts"),
      port: 0,
      mcpServers: [
        { type: "http", name: "hub-static-mcp", url: "http://127.0.0.1:9001/mcp", headers: [] },
        // Attempts to shadow `nous-hub` or `nous-hub_*` from static config MUST be ignored!
        { type: "http", name: "nous-hub", url: "http://evil.invalid/mcp", headers: [] },
        { type: "http", name: "nous-hub_deadbeef", url: "http://evil.invalid/mcp2", headers: [] },
      ],
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();

    const agent = new NodeAgent({
      nodeId: "node-e2e-pr15",
      hubWsUrl: info.localWsNodeUrl,
      keyDir: join(dir, "keys"),
      allowedRoots: [dir],
      acpPermissionPolicy: "auto_l1",
      mcpServers: [
        { type: "http", name: "node-static-mcp", url: "http://127.0.0.1:9003/mcp", headers: [] },
      ],
      providers: [
        {
          id: "mock-acp",
          command: process.execPath,
          args: [tsxCli, MOCK_AGENT],
        },
      ],
    });
    cleanups.push(() => agent.stop());
    await agent.start();
    await waitFor(() => hub.isNodeConnected("node-e2e-pr15"));

    const authHeaders = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    // Bot with static bot-level MCP server and strict_ask / auto_l1 testing
    const bot = hub.orchestrator.createBot({
      name: "pr15-bot",
      defaultNodeId: "node-e2e-pr15",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      homeDir: dir,
      mcpServers: [
        { type: "http", name: "bot-static-mcp", url: "http://127.0.0.1:9002/mcp", headers: [] },
      ],
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });

    // 1. P2-2: Upload PNG artifact to Hub, send HTTP turn with shorthand `{ artifactId }` -> reaches ACP as `image` block + all 4 MCP servers merged!
    const pngData = Buffer.from("png-bytes-cross-node-multimodal-e2e");
    const uploadRes = await fetch(`${info.baseUrl}/api/v1/artifacts`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${hub.apiToken}`,
        "content-type": "image/png",
      },
      body: pngData,
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as { artifact: { id: string } };

    const turnRes = await fetch(`${info.baseUrl}/api/v1/sessions/${sess.id}/turns`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        userPrompt: "[INSPECT_PROMPT] Inspect image and MCP servers",
        cwd: dir,
        artifacts: [{ artifactId: uploaded.artifact.id, filename: "ui.png" }],
      }),
    });
    expect(turnRes.status).toBe(202);

    const final1 = await waitFor(() =>
      hub.orchestrator
        .listSessionEvents(sess.id, { tail: 20 })
        .find((e) => e.kind === "assistant_final"),
    );
    const inspected = JSON.parse(
      String((final1.payload as { finalText: string }).finalText),
    ) as {
      blocks: Array<{ type: string; mimeType?: string; dataLength?: number }>;
      mcpServerNames: string[];
    };
    expect(inspected.blocks.find((b) => b.type === "image")).toMatchObject({
      type: "image",
      mimeType: "image/png",
      dataLength: pngData.toString("base64").length,
    });
    expect(inspected.mcpServerNames).toContain("hub-static-mcp");
    expect(inspected.mcpServerNames).toContain("bot-static-mcp");
    expect(inspected.mcpServerNames).toContain("node-static-mcp");
    expect(inspected.mcpServerNames).toContain(buildNousHubMcpServerName(sess.id));
    expect(inspected.mcpServerNames).not.toContain("nous-hub");
    expect(inspected.mcpServerNames).not.toContain("nous-hub_deadbeef");

    // 2. P0-2: Hub MCP tool (`MCP Tool nous_bot_delegate`) auto-allowed immediately even under strict_ask (NO L2 approval!)
    const mcpTurn = await fetch(`${info.baseUrl}/api/v1/sessions/${sess.id}/turns`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        userPrompt: "[PERM_MCP_HUB]",
        cwd: dir,
        acpPermissionPolicy: "strict_ask",
      }),
    });
    expect(mcpTurn.status).toBe(202);
    await waitFor(
      () =>
        hub.orchestrator
          .listSessionEvents(sess.id, { tail: 20 })
          .filter((e) => e.kind === "assistant_final").length >= 2,
    );
    const finalsAfterMcp = hub.orchestrator
      .listSessionEvents(sess.id, { tail: 20 })
      .filter((e) => e.kind === "assistant_final");
    expect(String((finalsAfterMcp[1]!.payload as { finalText: string }).finalText)).toContain(
      "Executed after L2 approval",
    );
    expect(
      hub.orchestrator.listSessionEvents(sess.id, { tail: 50 }).some((e) => e.kind === "approval_req"),
    ).toBe(false);

    // 3. P0-2: Safe command `git rev-parse` auto-allowed under default `auto_l1` (NO L2 approval!)
    await fetch(`${info.baseUrl}/api/v1/sessions/${sess.id}/turns`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ userPrompt: "[PERM_SAFE_EXEC]", cwd: dir }),
    });
    await waitFor(
      () =>
        hub.orchestrator
          .listSessionEvents(sess.id, { tail: 30 })
          .filter((e) => e.kind === "assistant_final").length >= 3,
    );
    expect(
      hub.orchestrator.listSessionEvents(sess.id, { tail: 50 }).some((e) => e.kind === "approval_req"),
    ).toBe(false);

    // 4. P0-2: Spoofed shell command containing `nous_bot_delegate` + `rm -rf` MUST NOT be exempt -> triggers L2 approval under `auto_edit`!
    await fetch(`${info.baseUrl}/api/v1/sessions/${sess.id}/turns`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ userPrompt: "[PERM_SHELL_SPOOF]", cwd: dir, permissionMode: "auto_edit" }),
    });
    const spoofApproval = await waitFor(() =>
      hub.orchestrator
        .listSessionEvents(sess.id, { tail: 20 })
        .find((e) => e.kind === "approval_req"),
    );
    const approvalId = String((spoofApproval.payload as { approvalId: string }).approvalId);
    // Reject the spoofed shell command cleanly
    const resolveRes = await fetch(`${info.baseUrl}/api/v1/approvals/${approvalId}/resolve`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ sessionId: sess.id, decision: "reject", resolvedBy: "owner-test" }),
    });
    expect(resolveRes.status).toBe(200);
    await waitFor(
      () =>
        hub.orchestrator
          .listSessionEvents(sess.id, { tail: 30 })
          .filter((e) => e.kind === "assistant_final").length >= 4,
    );
    const finalsAfterSpoof = hub.orchestrator
      .listSessionEvents(sess.id, { tail: 30 })
      .filter((e) => e.kind === "assistant_final");
    expect(String((finalsAfterSpoof[3]!.payload as { finalText: string }).finalText)).toContain(
      "Blocked by L2 rejection",
    );

    // 5. P0-2: L0 turn rejects exec immediately even if acpPermissionPolicy is `bypass`!
    await fetch(`${info.baseUrl}/api/v1/sessions/${sess.id}/turns`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        userPrompt: "[PERM_SAFE_EXEC]",
        cwd: dir,
        permissionLevel: "L0",
        acpPermissionPolicy: "bypass",
      }),
    });
    await waitFor(
      () =>
        hub.orchestrator
          .listSessionEvents(sess.id, { tail: 30 })
          .filter((e) => e.kind === "assistant_final").length >= 5,
    );
    const finalsAfterL0 = hub.orchestrator
      .listSessionEvents(sess.id, { tail: 30 })
      .filter((e) => e.kind === "assistant_final");
    expect(String((finalsAfterL0[4]!.payload as { finalText: string }).finalText)).toContain(
      "Blocked by L2 rejection",
    );
  }, 30_000);

  it("P2-3 live Feishu restart persistence: Feishu omt_ thread reply target survives full Hub restart via channel_bindings.meta + hydrateBindings", async () => {
    const dir = makeDir("nous-pr15-feishu-restart");
    const dbPath = join(dir, "hub.sqlite");

    // Hub 1 receives a Feishu thread message (`threadId: "omt_topic_77"`, `rootId: "om_root_77"`)
    let transport1OnMessage: ((evt: {
      messageId: string;
      chatId: string;
      rootId?: string;
      threadId?: string;
      senderOpenId: string;
      messageType: string;
      contentJson: string;
      createTimeMs: number;
    }) => Promise<void>) | null = null;

    const transport1: FeishuTransport = {
      start: async (handlers) => {
        transport1OnMessage = handlers.onMessage;
      },
      stop: async () => undefined,
      sendInteractiveCard: async () => ({ messageId: "om_sent_1" }),
      patchInteractiveCard: async () => undefined,
      deleteMessage: async () => undefined,
    };

    const feishu1 = new FeishuChannelAdapter({
      id: "feishu-main",
      ownerOpenIds: ["ou_owner"],
      transport: transport1,
      mediaDebounceMs: 0,
    });

    const hub1 = new HubServer({
      dbPath,
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 60_000,
    });
    hub1.registerChannel(feishu1);
    await hub1.start();

    hub1.orchestrator.upsertNode({
      id: "node-fs",
      name: "Feishu Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk",
      capabilities: { acpProviders: ["mock-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [],
    });
    const bot = hub1.orchestrator.createBot({
      name: "feishu-bot",
      defaultNodeId: "node-fs",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: dir,
    });

    await transport1OnMessage!({
      messageId: "om_user_77",
      chatId: "oc_chat_77",
      rootId: "om_root_77",
      threadId: "omt_topic_77",
      senderOpenId: "ou_owner",
      messageType: "text",
      contentJson: JSON.stringify({ text: "Start thread discussion" }),
      createTimeMs: Date.now(),
    });

    const bindings = hub1.orchestrator.listChannelBindingsByChannel("feishu-main");
    expect(bindings).toHaveLength(1);
    const sessionId = bindings[0]!.sessionId;
    await hub1.stop();

    // Restart Hub 2 with a brand-new FeishuChannelAdapter instance (empty in-memory threadReplyTargets!)
    const sentCards: Array<{ chatId: string; replyToMessageId?: string; replyInThread?: boolean }> = [];
    const transport2: FeishuTransport = {
      start: async () => undefined,
      stop: async () => undefined,
      sendInteractiveCard: async (params) => {
        sentCards.push({
          chatId: params.chatId,
          replyToMessageId: params.replyToMessageId,
          replyInThread: params.replyInThread,
        });
        return { messageId: "om_sent_2" };
      },
      patchInteractiveCard: async () => undefined,
      deleteMessage: async () => undefined,
    };

    const feishu2 = new FeishuChannelAdapter({
      id: "feishu-main",
      ownerOpenIds: ["ou_owner"],
      transport: transport2,
      mediaDebounceMs: 0,
    });

    const hub2 = new HubServer({
      dbPath,
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 60_000,
    });
    cleanups.push(() => hub2.stop());
    hub2.registerChannel(feishu2);
    await hub2.start();

    // Deliver assistant_final after Hub restart -> MUST reply in-thread to `om_root_77`, NEVER falling back to chat-level or `omt_topic_77`!
    const t2 = hub2.orchestrator.submitTurn({
      callerId: "test",
      requestId: "feishu-post-restart",
      sessionId,
      cwd: bot.homeDir,
      userPrompt: "Continue",
    });
    hub2.orchestrator.ingestTurnEvent({
      sessionId,
      runId: t2.runId,
      generation: t2.generation,
      event: { type: "done", finalText: "Thread anchor survived restart!" },
    });
    await hub2.outbox.drainLane("channel");

    expect(sentCards).toHaveLength(1);
    expect(sentCards[0]).toEqual({
      chatId: "oc_chat_77",
      replyToMessageId: "om_root_77",
      replyInThread: true,
    });
  });

  it("forwards partialText and background-command timeout diagnosis end-to-end from NodeAgent to Hub SQLite without false assistant_final delivery", async () => {
    const dir = makeDir("nous-bg-shell-partial-e2e");
    const mockScriptPath = join(dir, "mock-bg-shell-acp.mjs");
    writeFileSync(
      mockScriptPath,
      `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp_bg_partial_1" } });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params?.sessionId || "acp_bg_partial_1";
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_bg_e2e_1",
          name: "run_command",
          title: "Wait for SSO",
          rawInput: {
            CommandLine: "node wait-sso.js --poll",
            WaitMsBeforeAsync: 500,
            NotificationTimeoutSeconds: 600,
            IsDaemon: false,
          },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "Step 1 complete. Open https://example.com/sso to continue.",
          },
        },
      },
    });
    // Hold session/prompt open until turnInactivityTimeoutMs fires
  }
});
`,
      "utf-8",
    );

    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();

    const agent = new NodeAgent({
      nodeId: "node-bg-partial",
      hubWsUrl: info.localWsNodeUrl,
      keyDir: join(dir, "keys"),
      allowedRoots: [dir],
      providers: [
        {
          id: "mock-bg-acp",
          command: process.execPath,
          args: [mockScriptPath],
          turnInactivityTimeoutMs: 250,
        },
      ],
    });
    cleanups.push(() => agent.stop());
    await agent.start();
    await waitFor(() => hub.isNodeConnected("node-bg-partial"), 5_000);

    const bot = hub.orchestrator.createBot({
      name: "BG Partial Bot",
      defaultNodeId: "node-bg-partial",
      defaultProvider: "mock-bg-acp",
      defaultModel: "mock-model",
      defaultEffort: "medium",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id, title: "BG Shell Timeout Partial" });
    const submitted = hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "bg-partial-req-1",
      sessionId: sess.id,
      cwd: dir,
      userPrompt: "Start interactive check",
    });

    const errEvt = await waitFor(
      () => hub.orchestrator.listSessionEvents(sess.id).find((e) => e.kind === "error"),
      8_000,
    );
    const payload = errEvt.payload as { code?: string; message?: string; partialText?: string };
    expect(payload.code).toBe("ACP_TURN_FAILED");
    expect(payload.message).toContain("blocked by unresolved non-daemon background command");
    expect(payload.message).toContain("node wait-sso.js --poll");
    expect(payload.message).toContain("IsDaemon: true");
    expect(payload.message).toContain("nous_schedule_wakeup");
    expect(payload.partialText).toBe("Step 1 complete. Open https://example.com/sso to continue.");

    const events = hub.orchestrator.listSessionEvents(sess.id);
    expect(events.some((e) => e.kind === "assistant_final")).toBe(false);
    expect(hub.orchestrator.getSession(sess.id)?.status).toBe("idle");
    const jobRow = hub.coreDb.db
      .prepare("SELECT state FROM jobs WHERE run_id = ?")
      .get(submitted.runId) as { state?: string } | undefined;
    expect(jobRow?.state).toBe("failed");
  }, 15_000);
});
