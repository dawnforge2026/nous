import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ChannelAdapter } from "@nous/channel-sdk";
import type { ChannelCapabilities, OutboundResponse } from "@nous/protocol";
import { HubServer } from "./hub-server.js";

const DEFAULT_CAPS: ChannelCapabilities = {
  streamingEdit: true,
  richCards: true,
  interactiveButtons: true,
  threads: true,
  attachments: true,
  recall: true,
  maxMessageBytes: 16_000,
};

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

describe("Hub IM Channel Bridge Management Console API (/api/v1/channels*)", () => {
  const hubs: HubServer[] = [];

  afterEach(async () => {
    for (const h of hubs.splice(0).reverse()) {
      await h.stop();
    }
  });

  async function startTestHub(opts?: { nonOwnerMode?: "ignore" | "read_only_l0" }) {
    const hub = new HubServer({
      dbPath: ":memory:",
      host: "127.0.0.1",
      port: 0,
      apiToken: "test-admin-token-channels",
      nonOwnerMode: opts?.nonOwnerMode ?? "ignore",
      artifactPruneIntervalMs: 0,
      dbMaintenanceIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      anomalyScanIntervalMs: 0,
      cronTickMs: 0,
      lifecycleResumeDelayMs: 0,
      memoryGcTickMs: 0,
      quotaBackgroundRefreshIntervalMs: 0,
    });
    hubs.push(hub);
    const info = await hub.start();
    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };
    return { hub, baseUrl: info.baseUrl, headers };
  }

  it("lists adapters with live health, manages bindings (list/rebind/unbind), updates config live, tests pings (200 & 501), and never leaks secrets", async () => {
    const { hub, baseUrl, headers } = await startTestHub({ nonOwnerMode: "ignore" });

    hub.orchestrator.upsertNode({
      id: "node-local",
      name: "Local Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub_test_node_local",
      status: "online",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: true,
        agentBrowser: false,
        osSandbox: "none",
        cow: "copy",
      },
    });

    const botA = hub.orchestrator.createBot({
      name: "alpha",
      defaultNodeId: "node-local",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: "/tmp/alpha",
    });
    const botB = hub.orchestrator.createBot({
      name: "beta",
      defaultNodeId: "node-local",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: "/tmp/beta",
    });
    const sess1 = hub.orchestrator.createSession({ botId: botA.id, title: "Channel Session 1" });
    const sess2 = hub.orchestrator.createSession({ botId: botB.id, title: "Channel Session 2" });

    const pingCalls: Array<{ targetChatId?: string; text?: string }> = [];

    // Adapter WITH sendTestMessage + private secret fields attached on the object (must NEVER leak!)
    const feishuAdapter: ChannelAdapter & Record<string, unknown> = {
      id: "feishu-main",
      platform: "feishu",
      capabilities: DEFAULT_CAPS,
      appSecret: "sec_FEISHU_APP_SECRET_DO_NOT_LEAK_999",
      FEISHU_APP_SECRET: "sec_FEISHU_APP_SECRET_ENV_DO_NOT_LEAK",
      async start() {},
      async stop() {},
      async send(_res: OutboundResponse) {
        return { externalMessageId: "om_1" };
      },
      getHealthSnapshot() {
        return {
          platform: "feishu",
          connected: true,
          lastInboundAt: 1735420001000,
          lastOutboundAt: 1735420002000,
          lastError: null,
          configuredAuth: true,
        };
      },
      async sendTestMessage(params) {
        pingCalls.push(params);
        return {
          ok: true,
          externalMessageId: "om_ping_123",
          targetChatId: params.targetChatId ?? "oc_owner_default",
          message: "Ping delivered cleanly",
        };
      },
    };

    // Adapter WITHOUT sendTestMessage (must return 501 NOT_SUPPORTED) + secret fields that must never leak
    const telegramAdapter: ChannelAdapter & Record<string, unknown> = {
      id: "telegram-ops",
      platform: "telegram",
      capabilities: DEFAULT_CAPS,
      botToken: "123456:TELEGRAM_BOT_TOKEN_SUPER_SECRET",
      TELEGRAM_BOT_TOKEN: "123456:TELEGRAM_BOT_TOKEN_SUPER_SECRET",
      hmacSecret: "hmac_secret_value_should_never_leak",
      async start() {},
      async stop() {},
      async send(_res: OutboundResponse) {
        return { externalMessageId: "tg_1" };
      },
      getHealthSnapshot() {
        return {
          platform: "telegram",
          connected: false,
          lastInboundAt: null,
          lastOutboundAt: null,
          lastError: "Network timeout",
          configuredAuth: true,
        };
      },
    };

    hub.registerChannel(feishuAdapter);
    hub.registerChannel(telegramAdapter);

    // Seed binding with intentionally secret-like keys in meta to prove strict sanitization
    hub.orchestrator.upsertChannelBinding("feishu-main", "oc_chat_alpha", sess1.id, {
      conversationKey: "oc_chat_alpha",
      threadKey: "omt_root_1",
      hasNonOwnerTraffic: false,
      appSecret: "sec_FEISHU_APP_SECRET_META_LEAK",
      botToken: "TELEGRAM_BOT_TOKEN_META_LEAK",
      hmacSecret: "HMAC_SECRET_META_LEAK",
      channelMeta: {
        chatType: "group",
        authorization: "Bearer sk-should-never-appear",
      },
    });

    // 1. GET /api/v1/channels
    const listRes = await fetch(`${baseUrl}/api/v1/channels`, { headers });
    expect(listRes.status).toBe(200);
    const listRawText = await listRes.text();
    const listJson = JSON.parse(listRawText) as {
      channels: Array<Record<string, unknown>>;
      config: { nonOwnerMode: string; defaultBotId: string | null };
      totalBindings: number;
    };

    expect(listJson.channels).toHaveLength(2);
    expect(listJson.totalBindings).toBe(1);
    expect(listJson.config).toEqual({ nonOwnerMode: "ignore", defaultBotId: null });
    expect(listJson.channels[0]).toMatchObject({
      id: "feishu-main",
      platform: "feishu",
      connected: true,
      bindingCount: 1,
      configuredAuth: true,
    });
    expect(listJson.channels[1]).toMatchObject({
      id: "telegram-ops",
      platform: "telegram",
      connected: false,
      bindingCount: 0,
      configuredAuth: true,
      lastError: "Network timeout",
    });

    // Strict secret-absence assertion across entire JSON response
    for (const forbidden of [
      "appSecret",
      "botToken",
      "hmacSecret",
      "FEISHU_APP_SECRET",
      "TELEGRAM_BOT_TOKEN",
      "DO_NOT_LEAK",
      "SUPER_SECRET",
    ]) {
      expect(listRawText).not.toContain(forbidden);
    }

    // 2. GET /api/v1/channels/:channelId/bindings
    const bindingsRes = await fetch(`${baseUrl}/api/v1/channels/feishu-main/bindings`, { headers });
    expect(bindingsRes.status).toBe(200);
    const bindingsRawText = await bindingsRes.text();
    const bindingsJson = JSON.parse(bindingsRawText) as {
      channelId: string;
      bindings: Array<{
        channelId: string;
        conversationKey: string;
        sessionId: string;
        botId: string | null;
        metaSummary: Record<string, unknown>;
      }>;
    };
    expect(bindingsJson.channelId).toBe("feishu-main");
    expect(bindingsJson.bindings).toHaveLength(1);
    expect(bindingsJson.bindings[0]).toMatchObject({
      channelId: "feishu-main",
      conversationKey: "oc_chat_alpha",
      sessionId: sess1.id,
      botId: botA.id,
      metaSummary: {
        conversationKey: "oc_chat_alpha",
        threadKey: "omt_root_1",
        hasNonOwnerTraffic: false,
        chatType: "group",
      },
    });
    for (const forbidden of [
      "appSecret",
      "botToken",
      "hmacSecret",
      "FEISHU_APP_SECRET",
      "TELEGRAM_BOT_TOKEN",
      "authorization",
      "Bearer sk-",
    ]) {
      expect(bindingsRawText).not.toContain(forbidden);
    }

    // 3. GET /api/v1/sessions/:id/channel-bindings (Inspector pill)
    const sessBindingsRes = await fetch(
      `${baseUrl}/api/v1/sessions/${encodeURIComponent(sess1.id)}/channel-bindings`,
      { headers },
    );
    expect(sessBindingsRes.status).toBe(200);
    const sessBindingsJson = (await sessBindingsRes.json()) as {
      sessionId: string;
      bindings: Array<{ channelId: string; conversationKey: string }>;
    };
    expect(sessBindingsJson.sessionId).toBe(sess1.id);
    expect(sessBindingsJson.bindings).toHaveLength(1);
    expect(sessBindingsJson.bindings[0]?.conversationKey).toBe("oc_chat_alpha");

    // 4. PUT /api/v1/channels/:channelId/bindings (rebind to sess2)
    const rebindRes = await fetch(`${baseUrl}/api/v1/channels/feishu-main/bindings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        conversationKey: "oc_chat_alpha",
        sessionId: sess2.id,
      }),
    });
    expect(rebindRes.status).toBe(200);
    const rebindJson = (await rebindRes.json()) as {
      ok: boolean;
      binding: { sessionId: string; botId: string | null };
    };
    expect(rebindJson.ok).toBe(true);
    expect(rebindJson.binding.sessionId).toBe(sess2.id);
    expect(rebindJson.binding.botId).toBe(botB.id);

    // 5. PATCH /api/v1/channels/config (live update nonOwnerMode + defaultBotId)
    const patchRes = await fetch(`${baseUrl}/api/v1/channels/config`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        nonOwnerMode: "read_only_l0",
        defaultBotId: botB.id,
      }),
    });
    expect(patchRes.status).toBe(200);
    const patchJson = (await patchRes.json()) as {
      ok: boolean;
      config: { nonOwnerMode: string; defaultBotId: string | null };
    };
    expect(patchJson).toEqual({
      ok: true,
      config: {
        nonOwnerMode: "read_only_l0",
        defaultBotId: botB.id,
      },
    });
    expect(hub.channels.getNonOwnerMode()).toBe("read_only_l0");
    expect(hub.channels.getDefaultBotId()).toBe(botB.id);

    // 6. POST /api/v1/channels/:channelId/test (200 supported vs 501 NOT_SUPPORTED)
    const pingOkRes = await fetch(`${baseUrl}/api/v1/channels/feishu-main/test`, {
      method: "POST",
      headers,
      body: JSON.stringify({ targetChatId: "oc_chat_alpha", text: "Hello from console" }),
    });
    expect(pingOkRes.status).toBe(200);
    const pingOkJson = (await pingOkRes.json()) as {
      ok: boolean;
      channelId: string;
      externalMessageId: string;
    };
    expect(pingOkJson).toMatchObject({
      ok: true,
      channelId: "feishu-main",
      externalMessageId: "om_ping_123",
    });
    expect(pingCalls).toEqual([{ targetChatId: "oc_chat_alpha", text: "Hello from console" }]);

    const pingUnsupportedRes = await fetch(`${baseUrl}/api/v1/channels/telegram-ops/test`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(pingUnsupportedRes.status).toBe(501);
    const pingUnsupportedJson = (await pingUnsupportedRes.json()) as { error: string };
    expect(pingUnsupportedJson.error).toBe("NOT_SUPPORTED");

    // 7. DELETE /api/v1/channels/:channelId/bindings/:conversationKey (unbind)
    const unbindRes = await fetch(
      `${baseUrl}/api/v1/channels/feishu-main/bindings/${encodeURIComponent("oc_chat_alpha")}`,
      { method: "DELETE", headers },
    );
    expect(unbindRes.status).toBe(200);
    expect(await unbindRes.json()).toEqual({
      ok: true,
      deleted: true,
      channelId: "feishu-main",
      conversationKey: "oc_chat_alpha",
    });

    // Confirm binding is gone
    const afterUnbindRes = await fetch(`${baseUrl}/api/v1/channels/feishu-main/bindings`, {
      headers,
    });
    const afterUnbindJson = (await afterUnbindRes.json()) as { bindings: unknown[] };
    expect(afterUnbindJson.bindings).toHaveLength(0);

    // Deleting again returns 404
    const unbindMissingRes = await fetch(
      `${baseUrl}/api/v1/channels/feishu-main/bindings/${encodeURIComponent("oc_chat_alpha")}`,
      { method: "DELETE", headers },
    );
    expect(unbindMissingRes.status).toBe(404);
  });

  it("enforces AGENTS.md Rule 3: packages/core-engine contains zero IM platform conditionals", () => {
    const thisDir = resolve(fileURLToPath(new URL(".", import.meta.url)));
    const coreEngineSrcDir = resolve(thisDir, "../../../packages/core-engine/src");
    const tsFiles = collectTsFiles(coreEngineSrcDir);
    expect(tsFiles.length).toBeGreaterThan(0);

    const platformNameRe = /\b(?:feishu|telegram|lark|wechat|discord)\b/i;
    const slackBranchRe = /\b(?:case\s+["']slack["']|(?:===|!==|==|!=)\s*["']slack["']|["']slack["']\s*(?:===|!==|==|!=))/i;
    const violations: string[] = [];
    for (const file of tsFiles) {
      const content = readFileSync(file, "utf8");
      const lines = content.split(/\r?\n/);
      lines.forEach((line, idx) => {
        const trimmed = line.trim();
        if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) {
          return;
        }
        if (platformNameRe.test(trimmed) || slackBranchRe.test(trimmed)) {
          violations.push(`${file}:${idx + 1}: ${trimmed}`);
        }
      });
    }
    expect(violations).toEqual([]);
  });
});
