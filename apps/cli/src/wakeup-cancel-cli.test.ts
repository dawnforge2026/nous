import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HubServer } from "@nous/hub";
import { buildCli } from "./index.js";
import { CLI_SKILLS_MANUAL } from "./skills-doc.js";

describe("@nous/cli cron cancel & audit metadata", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  async function runCli(args: string[]): Promise<string> {
    const out: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      out.push(parts.map(String).join(" "));
    });
    try {
      const cli = buildCli();
      await cli.parseAsync(["node", "nous", ...args]);
      return out.join("\n");
    } finally {
      spy.mockRestore();
    }
  }

  it("cancels a pending one-shot wakeup with --reason and exposes audit metadata via cron list --include-completed", async () => {
    const dir = join(tmpdir(), `nous-cli-wkp-cancel-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "cli-wkp-cancel-token",
      outboxPollMs: 30,
      cronTickMs: 60_000,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    hub.orchestrator.upsertNode({
      id: "node-cli-wkp",
      name: "CLI Node",
      platform: process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux",
      arch: process.arch === "arm64" ? "arm64" : "x64",
      publicKey: "pub_cli",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [dir],
    });
    const bot = hub.orchestrator.createBot({
      name: "cli-wkp-bot",
      defaultNodeId: "node-cli-wkp",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5-codex",
      homeDir: dir,
    });
    const sessTarget = hub.orchestrator.createSession({ botId: bot.id, title: "Target Session" });
    const sessCaller = hub.orchestrator.createSession({ botId: bot.id, title: "Caller Session" });

    const wakeup = hub.orchestrator.createCronJob({
      name: "Check deployment",
      scheduleMode: "once",
      runAt: Date.now() + 180_000,
      botId: bot.id,
      sessionId: sessTarget.id,
      prompt: "Check rollout health",
    });

    const baseArgs = ["--hub", info.baseUrl, "--token", hub.apiToken];

    const cancelOut = await runCli([
      ...baseArgs,
      "--json",
      "cron",
      "cancel",
      wakeup.id,
      "--session",
      sessCaller.id,
      "--reason",
      "Handled in Caller Session",
    ]);
    const cancelJson = JSON.parse(cancelOut) as Record<string, unknown>;
    expect(cancelJson).toMatchObject({
      ok: true,
      wakeupId: wakeup.id,
      cancelled: true,
      cancelledBySessionId: sessCaller.id,
      cancelReason: "Handled in Caller Session",
      targetSessionId: sessTarget.id,
      crossSessionNotified: true,
    });
    expect(typeof cancelJson.cancelledAt).toBe("number");

    const listOut = await runCli([
      ...baseArgs,
      "--json",
      "cron",
      "list",
      "--mode",
      "once",
      "--session",
      sessTarget.id,
      "--include-completed",
    ]);
    const listJson = JSON.parse(listOut) as { jobs: Array<Record<string, unknown>> };
    expect(listJson.jobs).toHaveLength(1);
    expect(listJson.jobs[0]).toMatchObject({
      id: wakeup.id,
      enabled: false,
      cancelledBySessionId: sessCaller.id,
      cancelReason: "Handled in Caller Session",
    });

    // Skills docs parity check
    expect(CLI_SKILLS_MANUAL).toContain("nous cron cancel");
    const opsRef = readFileSync(resolve(process.cwd(), "../../skills/nous/references/ops.md"), "utf8");
    expect(opsRef).toContain("nous cron cancel");
  });
});
