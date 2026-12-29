import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChannelAdapter } from "@nous/channel-sdk";
import { HubServer } from "@nous/hub";
import type { ChannelCapabilities, OutboundResponse } from "@nous/protocol";
import { buildCli } from "./index.js";
import { CLI_SKILLS_MANUAL } from "./skills-doc.js";

const TEST_CAPS: ChannelCapabilities = {
  streamingEdit: false,
  richCards: false,
  interactiveButtons: false,
  threads: true,
  attachments: false,
  recall: false,
  maxMessageBytes: 16_000,
};

async function runCliJson(args: string[]): Promise<unknown> {
  const logs: string[] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
    logs.push(parts.map(String).join(" "));
  });
  try {
    const cli = buildCli();
    cli.exitOverride();
    await cli.parseAsync(["node", "nous", ...args]);
  } finally {
    spy.mockRestore();
  }
  return JSON.parse(logs.join("\n"));
}

describe("CLI `nous channels` commands & Rule 6 docs sync", () => {
  const hubs: HubServer[] = [];

  afterEach(async () => {
    for (const h of hubs.splice(0).reverse()) {
      await h.stop();
    }
  });

  it("supports list, bindings, rebind, unbind, test, and config --json against a live Hub", async () => {
    const hub = new HubServer({
      dbPath: ":memory:",
      host: "127.0.0.1",
      port: 0,
      apiToken: "cli-channels-token",
      nonOwnerMode: "ignore",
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
        cow: "none",
      },
    });

    const bot = hub.orchestrator.createBot({
      name: "ops-bot",
      defaultNodeId: "node-local",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: "/tmp/ops-bot",
    });
    const sess1 = hub.orchestrator.createSession({ botId: bot.id, title: "S1" });
    const sess2 = hub.orchestrator.createSession({ botId: bot.id, title: "S2" });

    const adapter: ChannelAdapter = {
      id: "webhook-ci",
      platform: "webhook",
      capabilities: TEST_CAPS,
      async start() {},
      async stop() {},
      async send(_res: OutboundResponse) {
        return { externalMessageId: "wh_1" };
      },
      getHealthSnapshot() {
        return {
          platform: "webhook",
          connected: true,
          lastInboundAt: 1735420000000,
          lastOutboundAt: 1735420001000,
          lastError: null,
          configuredAuth: true,
        };
      },
      async sendTestMessage(params) {
        return {
          ok: true,
          externalMessageId: "wh_ping_9",
          targetChatId: params.targetChatId ?? "ci-alerts",
          message: "Webhook test ping ok",
        };
      },
    };
    hub.registerChannel(adapter);
    hub.orchestrator.upsertChannelBinding("webhook-ci", "repo:demo#pr-1", sess1.id, {
      conversationKey: "repo:demo#pr-1",
    });

    const baseArgs = ["--hub", info.baseUrl, "--token", hub.apiToken, "--json"];

    const listed = (await runCliJson([...baseArgs, "channels", "list"])) as {
      channels: Array<{ id: string; bindingCount: number }>;
      config: { nonOwnerMode: string; defaultBotId: string | null };
    };
    expect(listed.channels).toHaveLength(1);
    expect(listed.channels[0]).toMatchObject({ id: "webhook-ci", bindingCount: 1 });
    expect(listed.config.nonOwnerMode).toBe("ignore");

    const bindings = (await runCliJson([...baseArgs, "channels", "bindings", "webhook-ci"])) as {
      channelId: string;
      bindings: Array<{ conversationKey: string; sessionId: string }>;
    };
    expect(bindings.channelId).toBe("webhook-ci");
    expect(bindings.bindings[0]).toMatchObject({
      conversationKey: "repo:demo#pr-1",
      sessionId: sess1.id,
    });

    const rebound = (await runCliJson([
      ...baseArgs,
      "channels",
      "rebind",
      "webhook-ci",
      "--key",
      "repo:demo#pr-1",
      "--session",
      sess2.id,
    ])) as { ok: boolean; binding: { sessionId: string } };
    expect(rebound.ok).toBe(true);
    expect(rebound.binding.sessionId).toBe(sess2.id);

    const cfgUpdated = (await runCliJson([
      ...baseArgs,
      "channels",
      "config",
      "--non-owner-mode",
      "read_only_l0",
      "--default-bot",
      bot.id,
    ])) as { ok: boolean; config: { nonOwnerMode: string; defaultBotId: string | null } };
    expect(cfgUpdated).toEqual({
      ok: true,
      config: { nonOwnerMode: "read_only_l0", defaultBotId: bot.id },
    });

    const tested = (await runCliJson([
      ...baseArgs,
      "channels",
      "test",
      "webhook-ci",
      "--chat",
      "ci-alerts",
      "--text",
      "CLI Ping",
    ])) as { ok: boolean; externalMessageId: string };
    expect(tested).toMatchObject({ ok: true, externalMessageId: "wh_ping_9" });

    const unbound = (await runCliJson([
      ...baseArgs,
      "channels",
      "unbind",
      "webhook-ci",
      "--key",
      "repo:demo#pr-1",
    ])) as { ok: boolean; deleted: boolean };
    expect(unbound).toMatchObject({ ok: true, deleted: true });
  });

  it("keeps AGENTS.md Rule 6 docs synced in skills-doc.ts and skills/nous/references/ops.md", () => {
    const thisDir = resolve(fileURLToPath(new URL(".", import.meta.url)));
    const opsRefPath = resolve(thisDir, "../../../skills/nous/references/ops.md");
    const opsRef = readFileSync(opsRefPath, "utf8");

    for (const cmd of [
      "nous channels list",
      "nous channels bindings",
      "nous channels rebind",
      "nous channels unbind",
      "nous channels test",
      "nous channels config",
    ]) {
      expect(CLI_SKILLS_MANUAL).toContain(cmd);
      expect(opsRef).toContain(cmd);
    }
  });
});
