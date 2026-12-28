import { createServer } from "node:http";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MASKED_MCP_SECRET_VALUE } from "@nous/protocol";
import { HubServer } from "./hub-server.js";

describe("External MCP Server Manager & Probe + Cron Preview & Run History APIs", () => {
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

  async function startTestHub() {
    const dir = makeDir("nous-mcp-cron-hub");
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "test-mcp-cron-token",
      outboxPollMs: 25,
      cronTickMs: 60_000,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());
    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    hub.orchestrator.upsertNode({
      id: "node-local",
      name: "Local Test Node",
      platform: process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux",
      arch: process.arch === "arm64" ? "arm64" : "x64",
      publicKey: "pub_test",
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
      name: "MCP Studio Bot",
      defaultNodeId: "node-local",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5-codex",
      homeDir: dir,
    });
    return { dir, hub, info, headers, bot };
  }

  async function startMockMcpServer() {
    const receivedAuthHeaders: string[] = [];
    const server = createServer((req, res) => {
      const auth = req.headers.authorization;
      if (typeof auth === "string") {
        receivedAuthHeaders.push(auth);
      }
      if (req.url === "/sse") {
        if (req.method === "HEAD") {
          res.writeHead(405);
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": ping\n\n");
        // Keep connection open like a real SSE server; probe must cancel stream immediately
        return;
      }
      if (req.url === "/mcp" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "nous-probe",
            result: {
              protocolVersion: "2024-11-05",
              serverInfo: { name: "mock-docs-mcp", version: "1.2.3" },
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        }),
    );
    return { baseUrl: `http://127.0.0.1:${port}`, receivedAuthHeaders };
  }

  it("masks MCP secrets in Bot API responses, preserves them on masked PATCH round-trip, and probes HTTP/SSE/Stdio", async () => {
    const { hub, info, headers, bot } = await startTestHub();
    const mock = await startMockMcpServer();

    // 1. Attach HTTP + SSE + Stdio external MCP servers with sensitive and non-sensitive keys
    const patchRes = await fetch(`${info.baseUrl}/api/v1/bots/${encodeURIComponent(bot.id)}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        mcpServers: [
          {
            type: "http",
            name: "docs-mcp",
            url: `${mock.baseUrl}/mcp`,
            headers: [
              { name: "Authorization", value: "Bearer super-secret-token-xyz" },
              { name: "X-Client", value: "nous-test" },
            ],
          },
          {
            type: "sse",
            name: "events-sse",
            url: `${mock.baseUrl}/sse`,
            headers: [],
          },
          {
            type: "stdio",
            name: "local-node-mcp",
            command: process.execPath,
            args: ["--version"],
            env: [
              { name: "GITHUB_TOKEN", value: "ghp_secret_value_123" },
              { name: "LOG_LEVEL", value: "info" },
            ],
          },
        ],
      }),
    });
    expect(patchRes.status).toBe(200);
    const patchJson = (await patchRes.json()) as { bot: { mcpServers: Array<Record<string, unknown>> } };
    expect(patchJson.bot.mcpServers).toHaveLength(3);

    // Verify GET /api/v1/bots masks secrets while preserving non-sensitive values
    const listRes = await fetch(`${info.baseUrl}/api/v1/bots`, { headers });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { bots: Array<{ id: string; mcpServers: Array<Record<string, unknown>> }> };
    const found = listJson.bots.find((b) => b.id === bot.id)!;
    const rawJson = JSON.stringify(found);
    expect(rawJson).not.toContain("super-secret-token-xyz");
    expect(rawJson).not.toContain("ghp_secret_value_123");

    const httpSrv = found.mcpServers.find((s) => s.name === "docs-mcp") as {
      headers: Array<{ name: string; value: string }>;
      maskedHeaderKeys: string[];
    };
    expect(httpSrv.maskedHeaderKeys).toEqual(["Authorization"]);
    expect(httpSrv.headers).toEqual([
      { name: "Authorization", value: MASKED_MCP_SECRET_VALUE },
      { name: "X-Client", value: "nous-test" },
    ]);

    const stdioSrv = found.mcpServers.find((s) => s.name === "local-node-mcp") as {
      env: Array<{ name: string; value: string }>;
      maskedEnvKeys: string[];
    };
    expect(stdioSrv.maskedEnvKeys).toEqual(["GITHUB_TOKEN"]);
    expect(stdioSrv.env).toEqual([
      { name: "GITHUB_TOKEN", value: MASKED_MCP_SECRET_VALUE },
      { name: "LOG_LEVEL", value: "info" },
    ]);

    // 2. Round-trip PATCH sending masked placeholder back must preserve the real secret in SQLite
    const roundTripRes = await fetch(`${info.baseUrl}/api/v1/bots/${encodeURIComponent(bot.id)}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ mcpServers: found.mcpServers }),
    });
    expect(roundTripRes.status).toBe(200);
    const persisted = hub.orchestrator.getBot(bot.id)!;
    const persistedHttp = persisted.mcpServers.find((s) => s.name === "docs-mcp");
    expect(persistedHttp?.type === "http" && persistedHttp.headers[0]?.value).toBe(
      "Bearer super-secret-token-xyz",
    );

    // 3. Probe attached HTTP MCP server by serverName (must forward real hydrated Authorization header)
    const probeHttpRes = await fetch(
      `${info.baseUrl}/api/v1/bots/${encodeURIComponent(bot.id)}/mcp-servers/probe`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ serverName: "docs-mcp" }),
      },
    );
    expect(probeHttpRes.status).toBe(200);
    const probeHttp = (await probeHttpRes.json()) as {
      ok: boolean;
      statusCode?: number;
      latencyMs: number;
      message: string;
    };
    expect(probeHttp.ok).toBe(true);
    expect(probeHttp.statusCode).toBe(200);
    expect(probeHttp.latencyMs).toBeGreaterThanOrEqual(0);
    expect(probeHttp.message).toContain("mock-docs-mcp");
    expect(mock.receivedAuthHeaders).toContain("Bearer super-secret-token-xyz");

    // 4. Probe SSE server (must complete promptly without hanging on open event stream)
    const probeSseRes = await fetch(
      `${info.baseUrl}/api/v1/bots/${encodeURIComponent(bot.id)}/mcp-servers/probe`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ serverName: "events-sse" }),
      },
    );
    expect(probeSseRes.status).toBe(200);
    const probeSse = (await probeSseRes.json()) as { ok: boolean; statusCode?: number };
    expect(probeSse.ok).toBe(true);
    expect(probeSse.statusCode).toBe(200);

    // 5. Probe stdio server (existing executable resolves cleanly; missing binary returns ok: false)
    const probeStdioRes = await fetch(
      `${info.baseUrl}/api/v1/bots/${encodeURIComponent(bot.id)}/mcp-servers/probe`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ serverName: "local-node-mcp" }),
      },
    );
    expect(probeStdioRes.status).toBe(200);
    const probeStdio = (await probeStdioRes.json()) as { ok: boolean; resolvedPath?: string };
    expect(probeStdio.ok).toBe(true);
    expect(probeStdio.resolvedPath).toBe(process.execPath);

    const probeMissingBinRes = await fetch(
      `${info.baseUrl}/api/v1/bots/${encodeURIComponent(bot.id)}/mcp-servers/probe`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          server: {
            type: "stdio",
            name: "missing-bin",
            command: "definitely_nonexistent_nous_mcp_binary_999",
            args: [],
            env: [],
          },
        }),
      },
    );
    expect(probeMissingBinRes.status).toBe(200);
    const probeMissing = (await probeMissingBinRes.json()) as { ok: boolean; message: string };
    expect(probeMissing.ok).toBe(false);
    expect(probeMissing.message).toContain("not found");
  });

  it("rejects reserved nous-hub name, cloud-metadata SSRF URLs, and unsafe stdio commands on PATCH and probe", async () => {
    const { info, headers, bot } = await startTestHub();

    // Reserved "nous-hub", "nous-hub_deadbeef", and "nous-hub-1234" on PATCH and probe
    for (const reservedName of ["nous-hub", "NOUS-HUB", "nous-hub_deadbeef", "nous-hub-1234"]) {
      const reservedPatch = await fetch(`${info.baseUrl}/api/v1/bots/${encodeURIComponent(bot.id)}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          mcpServers: [{ type: "http", name: reservedName, url: "http://127.0.0.1:9999/mcp", headers: [] }],
        }),
      });
      expect(reservedPatch.status).toBe(400);
      expect(((await reservedPatch.json()) as { error: string }).error).toBe("RESERVED_MCP_SERVER_NAME");

      const reservedProbe = await fetch(
        `${info.baseUrl}/api/v1/bots/${encodeURIComponent(bot.id)}/mcp-servers/probe`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            server: { type: "http", name: reservedName, url: "http://127.0.0.1:9999/mcp", headers: [] },
          }),
        },
      );
      expect(reservedProbe.status).toBe(400);
      expect(((await reservedProbe.json()) as { error: string }).error).toBe("RESERVED_MCP_SERVER_NAME");
    }

    // SSRF cloud metadata 169.254.169.254 on PATCH and probe
    for (const ssrfUrl of [
      "http://169.254.169.254/latest/meta-data/",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://[::ffff:169.254.169.254]/latest/meta-data/",
    ]) {
      const ssrfPatch = await fetch(`${info.baseUrl}/api/v1/bots/${encodeURIComponent(bot.id)}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          mcpServers: [{ type: "http", name: "evil-meta", url: ssrfUrl, headers: [] }],
        }),
      });
      expect(ssrfPatch.status).toBe(400);
      expect(((await ssrfPatch.json()) as { error: string }).error).toBe("UNSAFE_MCP_SERVER_URL");

      const ssrfProbe = await fetch(
        `${info.baseUrl}/api/v1/bots/${encodeURIComponent(bot.id)}/mcp-servers/probe`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            server: { type: "http", name: "evil-meta", url: ssrfUrl, headers: [] },
          }),
        },
      );
      expect(ssrfProbe.status).toBe(400);
      expect(((await ssrfProbe.json()) as { error: string }).error).toBe("UNSAFE_MCP_SERVER_URL");
    }

    // Shell injection in stdio command
    const shellProbe = await fetch(
      `${info.baseUrl}/api/v1/bots/${encodeURIComponent(bot.id)}/mcp-servers/probe`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          server: { type: "stdio", name: "bad-cmd", command: "node;echo", args: [], env: [] },
        }),
      },
    );
    expect(shellProbe.status).toBe(400);
    expect(((await shellProbe.json()) as { error: string }).error).toBe("UNSAFE_MCP_COMMAND");
  });

  it("serves GET /api/v1/cron/preview and GET /api/v1/cron/:id/runs with accurate ordered history", async () => {
    const { hub, info, headers, bot } = await startTestHub();

    // 1. GET /api/v1/cron/preview (valid + invalid)
    const previewRes = await fetch(
      `${info.baseUrl}/api/v1/cron/preview?expr=${encodeURIComponent("30 9 * * 1-5")}&timezone=Asia/Shanghai&count=5`,
      { headers },
    );
    expect(previewRes.status).toBe(200);
    const preview = (await previewRes.json()) as {
      valid: boolean;
      timezone: string;
      nextRunAtMs: number[];
      nextRunIso: string[];
    };
    expect(preview.valid).toBe(true);
    expect(preview.timezone).toBe("Asia/Shanghai");
    expect(preview.nextRunAtMs).toHaveLength(5);
    expect(preview.nextRunIso).toHaveLength(5);
    for (let i = 1; i < preview.nextRunAtMs.length; i += 1) {
      expect(preview.nextRunAtMs[i]!).toBeGreaterThan(preview.nextRunAtMs[i - 1]!);
    }

    const badPreviewRes = await fetch(
      `${info.baseUrl}/api/v1/cron/preview?expr=${encodeURIComponent("invalid cron")}&timezone=UTC`,
      { headers },
    );
    expect(badPreviewRes.status).toBe(200);
    const badPreview = (await badPreviewRes.json()) as { valid: boolean; error?: string };
    expect(badPreview.valid).toBe(false);
    expect(badPreview.error).toBeTruthy();

    // 2. GET /api/v1/cron/:id/runs
    const cronJob = hub.orchestrator.createCronJob({
      name: "Morning Report",
      cronExpr: "30 9 * * 1-5",
      timezone: "Asia/Shanghai",
      kind: "turn",
      botId: bot.id,
      prompt: "Generate morning status",
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id, title: "Morning Report Run" });

    hub.coreDb.db
      .prepare(
        `INSERT INTO jobs (id, run_id, session_id, cron_job_id, node_id, generation, permission_level, state, last_activity_at, error_text, created_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "job_cron_1",
        "run_cron_1",
        sess.id,
        cronJob.id,
        "node-local",
        1,
        "L1",
        "failed",
        1_700_100_004_000,
        "Upstream 503",
        1_700_100_000_000,
        1_700_100_004_000,
      );
    hub.coreDb.db
      .prepare(
        `INSERT INTO jobs (id, run_id, session_id, cron_job_id, node_id, generation, permission_level, state, last_activity_at, error_text, created_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "job_cron_2",
        "run_cron_2",
        sess.id,
        cronJob.id,
        "node-local",
        2,
        "L1",
        "succeeded",
        1_700_103_601_500,
        null,
        1_700_103_600_000,
        1_700_103_601_500,
      );

    const runsRes = await fetch(
      `${info.baseUrl}/api/v1/cron/${encodeURIComponent(cronJob.id)}/runs?limit=10`,
      { headers },
    );
    expect(runsRes.status).toBe(200);
    const runsBody = (await runsRes.json()) as {
      cronJobId: string;
      runs: Array<{
        jobId: string;
        runId: string;
        sessionId: string;
        state: string;
        durationMs: number | null;
        errorText: string | null;
      }>;
    };
    expect(runsBody.cronJobId).toBe(cronJob.id);
    expect(runsBody.runs.map((r) => r.jobId)).toEqual(["job_cron_2", "job_cron_1"]);
    expect(runsBody.runs[0]?.state).toBe("succeeded");
    expect(runsBody.runs[0]?.durationMs).toBe(1_500);
    expect(runsBody.runs[1]?.state).toBe("failed");
    expect(runsBody.runs[1]?.errorText).toBe("Upstream 503");

    // 404 on unknown cron ID
    const notFoundRes = await fetch(`${info.baseUrl}/api/v1/cron/cron_missing/runs`, { headers });
    expect(notFoundRes.status).toBe(404);
  });
});
