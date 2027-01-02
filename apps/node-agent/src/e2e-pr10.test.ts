import { mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  FeishuChannelAdapter,
  type FeishuRawCardActionEvent,
  type FeishuRawMessageEvent,
  type FeishuTransport,
} from "@nous/channel-feishu";
import { HubServer } from "@nous/hub";
import { NodeAgent } from "./node-agent.js";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_AGENT = join(__dirname, "..", "..", "..", "spikes", "src", "mock-acp-agent.ts");

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function createMockFeishuTransport() {
  let onMessage: ((evt: FeishuRawMessageEvent) => Promise<void>) | null = null;
  let onCardAction: ((evt: FeishuRawCardActionEvent) => Promise<void>) | null = null;
  const sentCards: Array<{ messageId: string; chatId: string; replyToMessageId?: string; cardJson: string }> = [];
  const patchedCards: Array<{ messageId: string; cardJson: string }> = [];

  const transport: FeishuTransport = {
    async start(handlers) {
      onMessage = handlers.onMessage;
      onCardAction = handlers.onCardAction;
    },
    async stop() {
      onMessage = null;
      onCardAction = null;
    },
    async sendInteractiveCard(params) {
      const messageId = `om_out_${sentCards.length + 1}`;
      sentCards.push({ ...params, messageId });
      return { messageId };
    },
    async patchInteractiveCard(params) {
      patchedCards.push(params);
      const existing = sentCards.find((c) => c.messageId === params.messageId);
      if (existing) {
        existing.cardJson = params.cardJson;
      }
    },
    async deleteMessage() {
      // noop
    },
  };

  return {
    transport,
    sentCards,
    patchedCards,
    emitMessage: (evt: FeishuRawMessageEvent) => onMessage!(evt),
    emitCardAction: (evt: FeishuRawCardActionEvent) => onCardAction!(evt),
  };
}

describe("PR #10 E2E: Multi-Channel Instance Routing, Feishu Card Polish & External Business Client Contract", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  it("mounts two simultaneous Feishu channel instances on one Hub and routes strictly to bound Bots with zero cross-talk", async () => {
    const workRoot = join(tmpdir(), `nous-pr10-routing-${Date.now()}`);
    const cwdDir = join(workRoot, "workspace");
    mkdirSync(cwdDir, { recursive: true });
    cleanups.push(() => rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      knowledgeDir: join(workRoot, "knowledge"),
      port: 0,
      outboxPollMs: 20,
      defaultCwd: cwdDir,
      defaultUseSandbox: false,
      channelRoutes: [
        { channelId: "feishu-alpha", mentionPattern: "@sec\\b", botId: "bot-sec" },
        { channelId: "feishu-beta", botId: "bot-beta" },
      ],
    });

    const mockAlpha = createMockFeishuTransport();
    const mockBeta = createMockFeishuTransport();

    const feishuAlpha = new FeishuChannelAdapter({
      id: "feishu-alpha",
      ownerOpenIds: ["ou_owner"],
      transport: mockAlpha.transport,
    });
    const feishuBeta = new FeishuChannelAdapter({
      id: "feishu-beta",
      ownerOpenIds: ["ou_owner"],
      transport: mockBeta.transport,
    });

    hub.registerChannel(feishuAlpha, { defaultBotId: "bot-alpha" });
    hub.registerChannel(feishuBeta);

    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const tsxCli = require.resolve("tsx/cli");
    const node = new NodeAgent({
      nodeId: "node-pr10-1",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir: join(workRoot, "keys"),
      providers: [
        {
          id: "mock-acp",
          command: process.execPath,
          args: [tsxCli, MOCK_AGENT],
          idleTimeoutMs: 60_000,
        },
      ],
    });
    await node.start();
    cleanups.push(() => node.stop());

    const botAlpha = hub.orchestrator.createBot({
      name: "bot-alpha",
      defaultNodeId: "node-pr10-1",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: cwdDir,
    });
    const botBeta = hub.orchestrator.createBot({
      name: "bot-beta",
      defaultNodeId: "node-pr10-1",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: cwdDir,
    });
    const botSec = hub.orchestrator.createBot({
      name: "bot-sec",
      defaultNodeId: "node-pr10-1",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionMode: "ask",
      homeDir: cwdDir,
    });

    // 1. Both Feishu instances receive messages from the SAME chatId (`oc_shared_room`) -> ZERO cross-talk!
    await mockAlpha.emitMessage({
      messageId: "om_a_1",
      chatId: "oc_shared_room",
      senderOpenId: "ou_owner",
      messageType: "text",
      contentJson: JSON.stringify({ text: "[PLAIN_REPLY:Reply from Alpha App]" }),
    });
    await mockBeta.emitMessage({
      messageId: "om_b_1",
      chatId: "oc_shared_room",
      senderOpenId: "ou_owner",
      messageType: "text",
      contentJson: JSON.stringify({ text: "[PLAIN_REPLY:Reply from Beta App]" }),
    });

    await waitFor(() => mockAlpha.sentCards.some((c) => c.cardJson.includes("Reply from Alpha App")));
    await waitFor(() => mockBeta.sentCards.some((c) => c.cardJson.includes("Reply from Beta App")));

    // Verify strict channel -> bot isolation (never crossed!)
    expect(mockAlpha.sentCards.some((c) => c.cardJson.includes("Reply from Beta App"))).toBe(false);
    expect(mockBeta.sentCards.some((c) => c.cardJson.includes("Reply from Alpha App"))).toBe(false);

    const alphaBinding = hub.orchestrator.getChannelBinding("feishu-alpha", "oc_shared_room");
    const betaBinding = hub.orchestrator.getChannelBinding("feishu-beta", "oc_shared_room");
    expect(alphaBinding).toBeTruthy();
    expect(betaBinding).toBeTruthy();
    expect(hub.orchestrator.getSession(alphaBinding!.sessionId)?.botId).toBe(botAlpha.id);
    expect(hub.orchestrator.getSession(betaBinding!.sessionId)?.botId).toBe(botBeta.id);

    // 2. Mention route on feishu-alpha (`@sec`) routes into an isolated session for bot-sec + verify L2 approval card uses flex_mode: "none"!
    await mockAlpha.emitMessage({
      messageId: "om_a_sec",
      chatId: "oc_shared_room",
      senderOpenId: "ou_owner",
      messageType: "text",
      contentJson: JSON.stringify({ text: "@sec please push audit branch" }),
    });

    const approvalCard = await waitFor(() =>
      mockAlpha.sentCards.find((c) => c.cardJson.includes("L2 Approval Required")),
    );
    const parsedCard = JSON.parse(approvalCard.cardJson) as {
      body: { elements: Array<{ tag: string; flex_mode?: string }> };
    };
    const colSets = parsedCard.body.elements.filter((e) => e.tag === "column_set");
    expect(colSets.length).toBeGreaterThanOrEqual(1);
    for (const cs of colSets) {
      expect(cs.flex_mode).toBe("none");
    }

    const secSessions = hub.orchestrator.listSessions().filter((s) => s.botId === botSec.id);
    expect(secSessions).toHaveLength(1);
  }, 30_000);

  it("verifies external business client Bearer Token REST + /ws/ui lifecycle: create session, stream deltas, resolve L2 approval, and atomic cancel", async () => {
    const workRoot = join(tmpdir(), `nous-pr10-ext-client-${Date.now()}`);
    const cwdDir = join(workRoot, "workspace");
    mkdirSync(cwdDir, { recursive: true });
    cleanups.push(() => rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      knowledgeDir: join(workRoot, "knowledge"),
      port: 0,
      outboxPollMs: 20,
      defaultUseSandbox: false,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const tsxCli = require.resolve("tsx/cli");
    const node = new NodeAgent({
      nodeId: "node-pr10-ext",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir: join(workRoot, "keys"),
      providers: [
        {
          id: "mock-acp",
          command: process.execPath,
          args: [tsxCli, MOCK_AGENT],
          idleTimeoutMs: 60_000,
        },
      ],
    });
    await node.start();
    cleanups.push(() => node.stop());

    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${hub.apiToken}`,
    };

    const botRes = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/bots`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          name: "external-worker",
          defaultNodeId: "node-pr10-ext",
          defaultProvider: "mock-acp",
          defaultModel: "mock-v1",
          permissionMode: "ask",
          homeDir: cwdDir,
        }),
      })
    ).json()) as { bot: { id: string } };

    // 1. Create entity-scoped session via REST
    const sessRes = await fetch(`${hubInfo.baseUrl}/api/v1/sessions`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        botId: botRes.bot.id,
        entityKey: "ticket:INC-2026-001",
      }),
    });
    expect(sessRes.status).toBe(201);
    const { session } = (await sessRes.json()) as { session: { id: string; entityKey: string } };
    expect(session.entityKey).toBe("ticket:INC-2026-001");

    // 2. Connect external client to /ws/ui with Bearer auth (attach `message` BEFORE `open`!)
    const wsUrl = hubInfo.baseUrl.replace(/^http/, "ws") + "/ws/ui";
    const ws = new WebSocket(wsUrl, {
      headers: { authorization: `Bearer ${hub.apiToken}` },
    });
    cleanups.push(() => {
      if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close();
    });

    const streamedDeltas: Array<{ type: string; text?: string }> = [];
    const durableEvents: Array<{ kind: string; payload: Record<string, unknown> }> = [];
    let sawHello = false;

    ws.on("message", (raw) => {
      const frame = JSON.parse(raw.toString("utf-8")) as {
        scope: "system" | "ephemeral" | "durable";
        event: Record<string, unknown>;
      };
      if (frame.scope === "system" && frame.event.type === "hello") {
        sawHello = true;
        return;
      }
      if (frame.event.sessionId !== session.id) return;
      if (frame.scope === "ephemeral") {
        streamedDeltas.push(frame.event.delta as { type: string; text?: string });
      } else if (frame.scope === "durable") {
        durableEvents.push({
          kind: String(frame.event.kind ?? ""),
          payload: (frame.event.payload ?? {}) as Record<string, unknown>,
        });
      }
    });

    await new Promise<void>((resolveOpen, rejectOpen) => {
      ws.once("open", () => resolveOpen());
      ws.once("error", rejectOpen);
    });
    await waitFor(() => sawHello);

    // 3. Submit idempotent turn that triggers L2 approval + live streaming over /ws/ui
    const turn1Res = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${session.id}/turns`, {
      method: "POST",
      headers: {
        ...authHeaders,
        "x-caller-id": "external-ticket-service",
        "idempotency-key": "ticket-INC-2026-001-t1",
      },
      body: JSON.stringify({
        userPrompt: "Push hotfix branch for INC-2026-001",
        cwd: cwdDir,
        useSandbox: false,
      }),
    });
    expect(turn1Res.status).toBe(202);

    // Wait for durable approval_req over /ws/ui
    const approvalEvt = await waitFor(() => durableEvents.find((e) => e.kind === "approval_req"));
    const approvalId = String(approvalEvt.payload.approvalId);

    // Resolve L2 approval via REST
    const resolveRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/approvals/${encodeURIComponent(approvalId)}/resolve`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          sessionId: session.id,
          decision: "allow_once",
          resolvedBy: "external-operator",
        }),
      },
    );
    expect(resolveRes.status).toBe(200);

    // Verify streaming deltas + tool_call + assistant_final all arrived over /ws/ui!
    const finalEvt = await waitFor(() => durableEvents.find((e) => e.kind === "assistant_final"));
    expect(String(finalEvt.payload.finalText)).toContain("Executed after L2 approval");
    expect(streamedDeltas.some((d) => d.type === "thinking_delta")).toBe(true);
    expect(streamedDeltas.some((d) => d.type === "text_delta")).toBe(true);
    expect(durableEvents.some((e) => e.kind === "tool_call")).toBe(true);

    // 4. Start a long-running task and atomically cancel via REST
    await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${session.id}/turns`, {
      method: "POST",
      headers: {
        ...authHeaders,
        "x-caller-id": "external-ticket-service",
        "idempotency-key": "ticket-INC-2026-001-t2-slow",
      },
      body: JSON.stringify({
        userPrompt: "[SLOW_TASK]",
        cwd: cwdDir,
        useSandbox: false,
      }),
    });

    await waitFor(() => node.listActiveRuns().length === 1);

    const cancelRes = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${session.id}/cancel`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ reason: "external_client_abort" }),
    });
    expect(cancelRes.status).toBe(200);
    const cancelBody = (await cancelRes.json()) as { cancelledSessionIds: string[] };
    expect(cancelBody.cancelledSessionIds).toContain(session.id);

    await waitFor(
      () =>
        durableEvents.some(
          (e) => e.kind === "job_state" && e.payload.state === "cancelled",
        ) && node.listActiveRuns().length === 0,
    );
  }, 30_000);
});
