import { existsSync, mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  FeishuChannelAdapter,
  type FeishuRawCardActionEvent,
  type FeishuRawMessageEvent,
  type FeishuTransport,
} from "@nous/channel-feishu";
import { HttpArtifactBridge } from "@nous/channel-sdk";
import {
  TelegramChannelAdapter,
  type TelegramTransport,
} from "@nous/channel-telegram";
import {
  computeWebhookSignature,
  WebhookChannelAdapter,
} from "@nous/channel-webhook";
import { HubServer } from "@nous/hub";
import { buildNousHubMcpServerName, isNousHubMcpServerName } from "@nous/protocol";
import { NodeAgent } from "./index.js";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_AGENT = join(__dirname, "..", "..", "..", "spikes", "src", "mock-acp-agent.ts");

async function waitFor<T>(
  fn: () => Promise<T | null | undefined> | T | null | undefined,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function createFakeFeishu() {
  let onMessage: ((evt: FeishuRawMessageEvent) => Promise<void>) | null = null;
  let onCardAction: ((evt: FeishuRawCardActionEvent) => Promise<void>) | null = null;
  const sentCards: Array<{ messageId: string; chatId: string; replyToMessageId?: string; cardJson: string }> = [];

  const transport: FeishuTransport = {
    async start(h) {
      onMessage = h.onMessage;
      onCardAction = h.onCardAction;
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
      const existing = sentCards.find((c) => c.messageId === params.messageId);
      if (existing) {
        existing.cardJson = params.cardJson;
      }
    },
    async deleteMessage() {},
    async downloadResource({ fileKey }) {
      return {
        data: Buffer.from(`fake-screenshot-bytes:${fileKey}`),
        mimeType: "image/png",
        filename: `${fileKey}.png`,
      };
    },
  };

  return {
    transport,
    sentCards,
    emitMessage: (evt: FeishuRawMessageEvent) => onMessage!(evt),
    emitCardAction: (evt: FeishuRawCardActionEvent) => onCardAction!(evt),
  };
}

function createFakeTelegram() {
  const sent: Array<{ messageId: string; chatId: string; threadId?: string; text: string }> = [];
  const transport: TelegramTransport = {
    async start() {},
    async stop() {},
    async sendMessage(params) {
      const messageId = `${params.chatId}:${sent.length + 1}`;
      sent.push({ messageId, chatId: params.chatId, threadId: params.threadId, text: params.text });
      return { messageId };
    },
    async editMessage(params) {
      const existing = sent.find((m) => m.messageId === params.messageId);
      if (existing) {
        existing.text = params.text;
      }
    },
    async deleteMessage() {},
  };
  return { transport, sent };
}

describe("Phase 2 End-to-End: IM Channels + Four-Layer Knowledge + Credential-Isolated MCP-over-ACP L2 + Cron", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  it("verifies all 4 Phase 2 DoD criteria across real Hub, NodeAgent, ACP child process, Feishu, Telegram, Webhook, Knowledge Git repo, and FTS5", async () => {
    // Inject synthetic sensitive secrets into parent process.env to prove ZERO leak into ACP child process!
    const prevEnv = {
      FEISHU_APP_SECRET: process.env.FEISHU_APP_SECRET,
      TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
      GITHUB_TOKEN: process.env.GITHUB_TOKEN,
    };
    process.env.FEISHU_APP_SECRET = "synthetic_feishu_secret_must_not_leak";
    process.env.TELEGRAM_BOT_TOKEN = "123456789:synthetic_telegram_token_must_not_leak";
    process.env.GITHUB_TOKEN = "ghp_syntheticgithubtokenmustnotleak123";
    cleanups.push(() => {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    const workRoot = join(tmpdir(), `nous-e2e-p2-${Date.now()}`);
    const workspaceDir = join(workRoot, "workspace");
    const knowledgeDir = join(workRoot, "knowledge-repo");
    const keyDir = join(workRoot, "keys");
    mkdirSync(workspaceDir, { recursive: true });
    cleanups.push(() => rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir,
      nonOwnerMode: "read_only_l0",
      defaultCwd: workspaceDir,
      defaultUseSandbox: false,
      outboxPollMs: 20,
    });

    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    // Register Feishu, Telegram, and Webhook channel adapters on Hub
    const feishuMock = createFakeFeishu();
    const feishuAdapter = new FeishuChannelAdapter({
      ownerOpenIds: ["ou_owner"],
      artifactBridge: new HttpArtifactBridge(hubInfo.baseUrl, hub.apiToken),
      transport: feishuMock.transport,
    });
    const tgMock = createFakeTelegram();
    const tgAdapter = new TelegramChannelAdapter({
      ownerUserIds: ["10001"],
      transport: tgMock.transport,
    });
    const webhookSecret = "wh-e2e-secret";
    const webhookAdapter = new WebhookChannelAdapter({
      hmacSecret: webhookSecret,
      trustedSenderIds: ["ci-bot"],
    });

    hub.registerChannel(feishuAdapter);
    hub.registerChannel(tgAdapter);
    hub.registerChannel(webhookAdapter);
    await hub.channels.startAll();

    // Connect real outbound Ed25519 NodeAgent running real stdio mock-acp-agent via tsx
    const tsxCli = require.resolve("tsx/cli");
    const agent = new NodeAgent({
      nodeId: "node-p2-1",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir,
      providers: [
        {
          id: "mock-acp",
          command: process.execPath,
          args: [tsxCli, MOCK_AGENT],
        },
      ],
    });
    await agent.start();
    cleanups.push(() => agent.stop());

    // Create default Bot
    const bot = hub.orchestrator.createBot({
      name: "feishu-dev-bot",
      defaultNodeId: "node-p2-1",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v2",
      homeDir: workspaceDir,
      permissionPolicy: "L1",
    });

    // =========================================================================
    // DoD 1: Multi-topic isolation + Image via Artifact Store + 100% Idempotency
    // =========================================================================

    // Topic A: Owner sends [CHECK_ENV] to verify zero leaked secrets & MCP server injection
    await feishuMock.emitMessage({
      messageId: "om_topic_a_1",
      chatId: "oc_dev_group",
      threadId: "omt_topic_a",
      senderOpenId: "ou_owner",
      messageType: "text",
      contentJson: JSON.stringify({ text: "[CHECK_ENV]" }),
    });

    // Re-deliver the EXACT same message_id -> MUST be 100% idempotently dropped!
    await feishuMock.emitMessage({
      messageId: "om_topic_a_1",
      chatId: "oc_dev_group",
      threadId: "omt_topic_a",
      senderOpenId: "ou_owner",
      messageType: "text",
      contentJson: JSON.stringify({ text: "[CHECK_ENV]" }),
    });

    // Wait for Topic A reply card in Feishu
    const envReplyCard = await waitFor(() =>
      feishuMock.sentCards.find((c) => c.cardJson.includes("leakedEnvKeys")),
    );
    const envCardObj = JSON.parse(envReplyCard.cardJson) as { body: { elements: Array<{ content?: string }> } };
    const envReport = JSON.parse(envCardObj.body.elements[0]!.content!) as {
      leakedEnvKeys: string[];
      mcpServerNames: string[];
    };
    // ZERO secrets entered the ACP child process, and deterministic session-scoped Hub MCP server WAS injected!
    expect(envReport.leakedEnvKeys).toEqual([]);
    expect(envReport.mcpServerNames.some((n) => isNousHubMcpServerName(n))).toBe(true);

    const bindingA = hub.orchestrator.getChannelBinding("feishu", "oc_dev_group::omt_topic_a");
    expect(bindingA).toBeTruthy();
    expect(envReport.mcpServerNames).toContain(buildNousHubMcpServerName(bindingA!.sessionId));
    expect(hub.orchestrator.getSession(bindingA!.sessionId)?.turnCount).toBe(1); // Duplicate dropped!

    // Topic B: Owner sends an IMAGE -> uploaded to Hub Artifact Store, isolated into a DIFFERENT Session!
    await feishuMock.emitMessage({
      messageId: "om_topic_b_img",
      chatId: "oc_dev_group",
      threadId: "omt_topic_b",
      senderOpenId: "ou_owner",
      messageType: "image",
      contentJson: JSON.stringify({ image_key: "img_bug_screenshot" }),
    });

    const bindingB = await waitFor(() =>
      hub.orchestrator.getChannelBinding("feishu", "oc_dev_group::omt_topic_b"),
    );
    expect(bindingB.sessionId).not.toBe(bindingA!.sessionId);

    const topicBEvents = hub.orchestrator.listSessionEvents(bindingB.sessionId);
    const imgUserMsg = topicBEvents.find((e) => e.kind === "user_msg");
    const imgText = (imgUserMsg?.payload as { text?: string })?.text ?? "";
    expect(imgText).toContain("artifactId=art_");
    const artMatch = /artifactId=(art_[a-f0-9]+)/.exec(imgText);
    expect(artMatch?.[1]).toBeTruthy();
    const storedBlob = hub.artifacts.readBytes(artMatch![1]!);
    expect(storedBlob?.data.toString("utf-8")).toBe("fake-screenshot-bytes:img_bug_screenshot");

    // =========================================================================
    // DoD 2: Non-Owner L0 Hard Lock + Real MCP-over-ACP L2 Controlled Tool + Card Approval
    // =========================================================================

    // Non-owner in Topic C tries to call Hub-side L2 tool `nous_channel_send` over MCP -> BLOCKED by L0!
    const l2ToolArgs = JSON.stringify({
      channelId: "telegram",
      conversationKey: "-100999",
      markdown: "Unauthorized spam",
    });
    await feishuMock.emitMessage({
      messageId: "om_guest_l0_1",
      chatId: "oc_dev_group",
      threadId: "omt_topic_guest",
      senderOpenId: "ou_stranger",
      messageType: "text",
      contentJson: JSON.stringify({ text: `[MCP_CALL:nous_channel_send|${l2ToolArgs}]` }),
    });

    const guestBlockedCard = await waitFor(() =>
      feishuMock.sentCards.find((c) => c.cardJson.includes("FORBIDDEN_BY_L0_POLICY")),
    );
    expect(guestBlockedCard.cardJson).toContain("FORBIDDEN_BY_L0_POLICY");
    expect(tgMock.sent).toHaveLength(0); // Telegram NEVER received unauthorized message!

    // Owner in Topic A calls Hub-side L2 tool `nous_channel_send` over real MCP-over-ACP ->
    // Hub suspends synchronously & pushes Feishu Card 2.0 approval ->
    // Non-owner clicks Approve (BLOCKED!) -> Owner clicks Approve -> Telegram receives message!
    const ownerL2Args = JSON.stringify({
      channelId: "telegram",
      conversationKey: "-100888",
      markdown: "Release v0.2.0 approved by owner!",
      isExternalGroup: true,
    });
    await feishuMock.emitMessage({
      messageId: "om_owner_l2_send",
      chatId: "oc_dev_group",
      threadId: "omt_topic_a",
      senderOpenId: "ou_owner",
      messageType: "text",
      contentJson: JSON.stringify({ text: `[MCP_CALL:nous_channel_send|${ownerL2Args}]` }),
    });

    // Wait for L2 Approval Card pushed to Feishu
    const approvalCard = await waitFor(() =>
      feishuMock.sentCards.find((c) => c.cardJson.includes("L2 Approval Required") && c.cardJson.includes("nous_channel_send")),
    );
    const parsedApprCard = JSON.parse(approvalCard.cardJson) as {
      body: { elements: Array<{ tag: string; columns?: Array<{ elements: Array<{ behaviors: Array<{ value: Record<string, unknown> }> }> }> }> };
    };
    const approveBtnValue = parsedApprCard.body.elements
      .find((e) => e.tag === "column_set")!
      .columns![0]!.elements[0]!.behaviors[0]!.value;

    // Non-owner tries to click the Approve button -> MUST BE BLOCKED!
    await feishuMock.emitCardAction({
      callbackId: "cb_guest_spoof",
      chatId: "oc_dev_group",
      threadId: "omt_topic_a",
      operatorOpenId: "ou_stranger",
      actionValue: approveBtnValue,
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(tgMock.sent).toHaveLength(0); // Still blocked!

    // Owner clicks Approve button on Feishu Card 2.0 -> Hub unblocks & executes Telegram send!
    await feishuMock.emitCardAction({
      callbackId: "cb_owner_approve_l2",
      chatId: "oc_dev_group",
      threadId: "omt_topic_a",
      operatorOpenId: "ou_owner",
      actionValue: approveBtnValue,
    });

    await waitFor(() => tgMock.sent.find((m) => m.text.includes("Release v0.2.0 approved by owner!")));
    expect(tgMock.sent[0]?.chatId).toBe("-100888");

    // =========================================================================
    // DoD 3 & 4: Friction Auto-Distillation -> Approval Card -> Knowledge Git Repo Commit + Bilingual FTS5
    // =========================================================================

    await feishuMock.emitMessage({
      messageId: "om_owner_friction",
      chatId: "oc_dev_group",
      threadId: "omt_topic_a",
      senderOpenId: "ou_owner",
      messageType: "text",
      contentJson: JSON.stringify({ text: "[EMIT_FRICTION]" }),
    });

    // Wait for Hub to auto-distill `linux-bwrap-probe` draft & push Knowledge Proposal Card to Feishu!
    const draftCard = await waitFor(() =>
      feishuMock.sentCards.find((c) => c.cardJson.includes("Knowledge Proposal") && c.cardJson.includes("linux-bwrap-probe")),
    );
    const parsedDraftCard = JSON.parse(draftCard.cardJson) as {
      body: { elements: Array<{ tag: string; columns?: Array<{ elements: Array<{ behaviors: Array<{ value: Record<string, unknown> }> }> }> }> };
    };
    const draftApproveVal = parsedDraftCard.body.elements
      .find((e) => e.tag === "column_set")!
      .columns![0]!.elements[0]!.behaviors[0]!.value;

    // Owner clicks "Approve & Commit" button on Knowledge Proposal Card
    await feishuMock.emitCardAction({
      callbackId: "cb_owner_approve_draft",
      chatId: "oc_dev_group",
      threadId: "omt_topic_a",
      operatorOpenId: "ou_owner",
      actionValue: draftApproveVal,
    });

    // Verify SKILL.md is persisted into the source Bot's private Knowledge dir by default (v0.7.0) with a clean Git commit!
    await waitFor(() =>
      existsSync(join(knowledgeDir, "bots", bot.slug, "skills", "linux-bwrap-probe", "SKILL.md")),
    );
    expect(existsSync(join(knowledgeDir, "global", "skills", "linux-bwrap-probe", "SKILL.md"))).toBe(false);
    const commits = await hub.knowledge.logCommits(5);
    expect(commits.some((c) => c.subject.includes("linux-bwrap-probe"))).toBe(true);
    expect(hub.knowledge.loadSkill("linux-bwrap-probe", { slug: bot.slug })?.body).toContain(
      "probeLinuxBwrapSandbox",
    );

    const authHeaders = { authorization: `Bearer ${hub.apiToken}` };

    // DoD 3: Bilingual Chinese (2-char / 3-char / long phrase) + code identifier FTS5 search!
    const search2Char = await (await fetch(`${hubInfo.baseUrl}/api/v1/search?q=${encodeURIComponent("沙盒")}`, { headers: authHeaders })).json() as { hits: unknown[] };
    const search3Char = await (await fetch(`${hubInfo.baseUrl}/api/v1/search?q=${encodeURIComponent("工作区")}`, { headers: authHeaders })).json() as { hits: unknown[] };
    const searchLong = await (await fetch(`${hubInfo.baseUrl}/api/v1/search?q=${encodeURIComponent("零污染暂存区")}`, { headers: authHeaders })).json() as { hits: unknown[] };
    const searchCode = await (await fetch(`${hubInfo.baseUrl}/api/v1/search?q=${encodeURIComponent("captureCheckpoint")}`, { headers: authHeaders })).json() as { hits: unknown[] };
    expect(search2Char.hits.length).toBeGreaterThanOrEqual(1);
    expect(search3Char.hits.length).toBeGreaterThanOrEqual(1);
    expect(searchLong.hits.length).toBeGreaterThanOrEqual(1);
    expect(searchCode.hits.length).toBeGreaterThanOrEqual(1);

    // Bonus verification: Webhook HMAC ingress + Hub Cron API
    const whBody = JSON.stringify({
      senderId: "ci-bot",
      conversationKey: "repo/nous",
      text: "[PLAIN_REPLY:CI webhook received]",
    });
    const whRes = await fetch(`${hubInfo.baseUrl}/api/v1/webhooks/webhook`, {
      method: "POST",
      headers: {
        "x-delivery-id": "gh-deliv-1",
        "x-hub-signature-256": computeWebhookSignature(whBody, webhookSecret),
      },
      body: whBody,
    });
    expect(whRes.status).toBe(202);
    await waitFor(() => {
      const whBinding = hub.orchestrator.getChannelBinding("webhook", "repo/nous");
      if (!whBinding) return undefined;
      return hub.orchestrator
        .listSessionEvents(whBinding.sessionId)
        .find((e) => e.kind === "assistant_final");
    });

    const cronRes = await fetch(`${hubInfo.baseUrl}/api/v1/cron`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders },
      body: JSON.stringify({
        name: "every-minute-compaction",
        cronExpr: "* * * * *",
        kind: "compaction",
        botId: bot.id,
      }),
    });
    expect(cronRes.status).toBe(201);
    const tickRes = await (await fetch(`${hubInfo.baseUrl}/api/v1/cron/tick`, { method: "POST", headers: authHeaders })).json() as { triggered: string[] };
    expect(tickRes.triggered).toHaveLength(1);
  }, 30_000);
});
