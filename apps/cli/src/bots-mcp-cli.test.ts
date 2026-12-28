import { createServer } from "node:http";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HubServer } from "@nous/hub";
import { buildCli } from "./index.js";

describe("@nous/cli bots mcp & cron preview/runs subcommands", () => {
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

  it("supports bots mcp list|add|probe|remove and cron preview|runs in JSON and human modes", async () => {
    const dir = join(tmpdir(), `nous-cli-mcp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "cli-mcp-token",
      outboxPollMs: 30,
      cronTickMs: 60_000,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    const mockServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: "nous-probe", result: { serverInfo: { name: "cli-mock" } } }));
    });
    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = mockServer.address();
    const mockUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/mcp`;
    cleanups.push(() => new Promise<void>((resolve) => mockServer.close(() => resolve())));

    hub.orchestrator.upsertNode({
      id: "node-cli",
      name: "CLI Node",
      platform: process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux",
      arch: process.arch === "arm64" ? "arm64" : "x64",
      publicKey: "pub_cli",
      capabilities: { acpProviders: ["codex-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [dir],
    });
    const bot = hub.orchestrator.createBot({
      name: "cli-bot",
      defaultNodeId: "node-cli",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5-codex",
      homeDir: dir,
    });

    const baseArgs = ["--hub", info.baseUrl, "--token", hub.apiToken];

    // 1. Add with --probe (--json)
    const addOut = await runCli([
      ...baseArgs,
      "--json",
      "bots",
      "mcp",
      "add",
      "--bot",
      bot.id,
      "--name",
      "docs-mcp",
      "--type",
      "http",
      "--url",
      mockUrl,
      "--header",
      "Authorization=Bearer cli-secret-999",
      "--probe",
    ]);
    const addParsed = JSON.parse(addOut) as {
      mcpServers: Array<{ name: string; maskedHeaderKeys?: string[] }>;
      probe: { ok: boolean; statusCode: number };
    };
    expect(addParsed.mcpServers).toHaveLength(1);
    expect(addParsed.mcpServers[0]?.maskedHeaderKeys).toEqual(["Authorization"]);
    expect(addOut).not.toContain("cli-secret-999");
    expect(addParsed.probe.ok).toBe(true);
    expect(addParsed.probe.statusCode).toBe(200);

    // 2. List in human mode & JSON mode
    const listHuman = await runCli([...baseArgs, "bots", "mcp", "list", "--bot", "cli-bot"]);
    expect(listHuman).toContain("docs-mcp [HTTP]");
    expect(listHuman).toContain("masked: 1");

    const listJsonOut = await runCli([...baseArgs, "--json", "bots", "mcp", "list", "--bot", bot.id]);
    const listJson = JSON.parse(listJsonOut) as { mcpServers: Array<{ name: string }> };
    expect(listJson.mcpServers.map((s) => s.name)).toEqual(["docs-mcp"]);

    // 3. Probe in human mode
    const probeHuman = await runCli([
      ...baseArgs,
      "bots",
      "mcp",
      "probe",
      "--bot",
      bot.id,
      "--name",
      "docs-mcp",
    ]);
    expect(probeHuman).toContain("[OK] docs-mcp (HTTP)");

    // 4. Remove
    const removeOut = await runCli([
      ...baseArgs,
      "--json",
      "bots",
      "mcp",
      "remove",
      "--bot",
      bot.id,
      "--name",
      "docs-mcp",
    ]);
    const removeJson = JSON.parse(removeOut) as { removed: boolean; mcpServers: unknown[] };
    expect(removeJson.removed).toBe(true);
    expect(removeJson.mcpServers).toEqual([]);

    // 4b. Reserved Hub MCP namespace rejected on both add and inline probe
    for (const reservedName of ["nous-hub", "nous-hub_deadbeef", "nous-hub-1234"]) {
      await expect(
        runCli([
          ...baseArgs,
          "bots",
          "mcp",
          "add",
          "--bot",
          bot.id,
          "--name",
          reservedName,
          "--type",
          "http",
          "--url",
          mockUrl,
        ]),
      ).rejects.toThrow(/reserved/i);

      await expect(
        runCli([
          ...baseArgs,
          "bots",
          "mcp",
          "probe",
          "--bot",
          bot.id,
          "--name",
          reservedName,
          "--type",
          "http",
          "--url",
          mockUrl,
        ]),
      ).rejects.toThrow(/reserved/i);
    }

    // 5. Cron preview & runs
    const previewOut = await runCli([
      ...baseArgs,
      "--json",
      "cron",
      "preview",
      "--expr",
      "30 9 * * 1-5",
      "--timezone",
      "Asia/Shanghai",
      "--count",
      "5",
    ]);
    const previewJson = JSON.parse(previewOut) as { valid: boolean; nextRunIso: string[] };
    expect(previewJson.valid).toBe(true);
    expect(previewJson.nextRunIso).toHaveLength(5);

    const cron = hub.orchestrator.createCronJob({
      name: "CLI Cron",
      cronExpr: "0 9 * * *",
      timezone: "UTC",
      kind: "turn",
      botId: bot.id,
      prompt: "Check",
    });
    const runsOut = await runCli([...baseArgs, "--json", "cron", "runs", cron.id]);
    const runsJson = JSON.parse(runsOut) as { cronJobId: string; runs: unknown[] };
    expect(runsJson.cronJobId).toBe(cron.id);
    expect(runsJson.runs).toEqual([]);
  });
});
