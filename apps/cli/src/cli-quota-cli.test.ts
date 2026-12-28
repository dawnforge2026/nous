import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCli } from "./index.js";

describe("CLI: nodes cli-status & providers quota", () => {
  const servers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (servers.length > 0) {
      await servers.pop()!();
    }
  });

  async function startMockHub(
    handler: (req: IncomingMessage, body: string, res: ServerResponse) => void,
  ): Promise<{ baseUrl: string }> {
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += c.toString();
      });
      req.on("end", () => handler(req, body, res));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as AddressInfo;
    servers.push(() => new Promise<void>((r) => server.close(() => r())));
    return { baseUrl: `http://127.0.0.1:${addr.port}` };
  }

  it("calls GET /api/v1/fleet/cli-versions for `nous nodes cli-status --json`", async () => {
    const requests: Array<{ method?: string; url?: string }> = [];
    const { baseUrl } = await startMockHub((req, _body, res) => {
      requests.push({ method: req.method, url: req.url });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          generatedAt: 1700000000000,
          totalOutdated: 1,
          nodes: [
            {
              nodeId: "node-1",
              platform: "darwin",
              arch: "arm64",
              status: "ok",
              outdatedCount: 1,
              entries: [{ id: "agy", installedVersion: "1.5.20", latestVersion: "1.5.25", status: "outdated" }],
            },
          ],
        }),
      );
    });

    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      out.push(String(msg ?? ""));
    });

    const cli = buildCli();
    await cli.parseAsync(
      ["--hub", baseUrl, "--token", "tok", "--json", "nodes", "cli-status", "--node", "node-1", "--refresh"],
      { from: "user" },
    );

    expect(requests).toEqual([
      { method: "GET", url: "/api/v1/fleet/cli-versions?nodeId=node-1&refresh=1" },
    ]);
    const parsed = JSON.parse(out.join("\n")) as { totalOutdated: number };
    expect(parsed.totalOutdated).toBe(1);
  });

  it("calls GET /api/v1/providers/quota and POST /api/v1/providers/quota/refresh for `nous providers quota --json`", async () => {
    const requests: Array<{ method?: string; url?: string; body?: string }> = [];
    const { baseUrl } = await startMockHub((req, body, res) => {
      requests.push({ method: req.method, url: req.url, body });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          generatedAt: 1700000000000,
          policy: { claudeOAuthManualCheckEnabled: false },
          readings: [
            {
              nodeId: "node-1",
              provider: "antigravity",
              displayName: "Antigravity",
              status: "ok",
              source: "official_cli",
              windows: [],
              buckets: [{ id: "b1", name: "Gemini", remainingPercent: 80 }],
            },
          ],
          nodeStatuses: [{ nodeId: "node-1", status: "ok" }],
        }),
      );
    });

    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      out.push(String(msg ?? ""));
    });

    const cli1 = buildCli();
    await cli1.parseAsync(
      ["--hub", baseUrl, "--token", "tok", "--json", "providers", "quota", "--node", "node-1", "--provider", "antigravity"],
      { from: "user" },
    );

    const cli2 = buildCli();
    await cli2.parseAsync(
      ["--hub", baseUrl, "--token", "tok", "--json", "providers", "quota", "--node", "node-1", "--provider", "codex", "--refresh"],
      { from: "user" },
    );

    expect(requests[0]).toEqual({
      method: "GET",
      url: "/api/v1/providers/quota?nodeId=node-1&provider=antigravity",
      body: "",
    });
    expect(requests[1]?.method).toBe("POST");
    expect(requests[1]?.url).toBe("/api/v1/providers/quota/refresh");
    expect(JSON.parse(requests[1]?.body ?? "{}")).toEqual({
      force: true,
      nodeId: "node-1",
      provider: "codex",
    });
    expect(out.length).toBeGreaterThanOrEqual(2);
  });

  it("supports `nous providers custom-quota list|upsert|test|delete --json` against Hub custom-providers REST API", async () => {
    const requests: Array<{ method?: string; url?: string; body?: string }> = [];
    const { baseUrl } = await startMockHub((req, body, res) => {
      requests.push({ method: req.method, url: req.url, body });
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.method === "GET" && req.url === "/api/v1/cli-quota/custom-providers") {
        res.end(JSON.stringify({ providers: [{ id: "gateway-pool", displayName: "Gateway Pool" }] }));
        return;
      }
      if (req.method === "PUT" && req.url === "/api/v1/cli-quota/custom-providers") {
        res.end(JSON.stringify({ ok: true, provider: { id: "gateway-pool", displayName: "Gateway Pool" } }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/v1/cli-quota/custom-providers/gateway-pool/test") {
        res.end(JSON.stringify({ ok: true, reading: { provider: "gateway-pool", status: "ok", windows: [] } }));
        return;
      }
      if (req.method === "DELETE" && req.url === "/api/v1/cli-quota/custom-providers/gateway-pool") {
        res.end(JSON.stringify({ ok: true, id: "gateway-pool", deleted: true }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });

    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      out.push(String(msg ?? ""));
    });

    await buildCli().parseAsync(
      [
        "--hub",
        baseUrl,
        "--token",
        "tok",
        "--json",
        "providers",
        "custom-quota",
        "upsert",
        "--id",
        "gateway-pool",
        "--name",
        "Gateway Pool",
        "--kind",
        "http_json",
        "--scope",
        "hub",
        "--url",
        "https://credits.example.com/v1/credits",
        "--auth-type",
        "bearer_file",
        "--token-file",
        "/etc/nous/token.txt",
        "--format",
        "mapped",
        "--field-map",
        '{"limitAmount":"data.total_credits","usedAmount":"data.total_usage","defaultCurrency":"USD"}',
        "--header",
        "X-Team=core",
      ],
      { from: "user" },
    );

    await buildCli().parseAsync(
      ["--hub", baseUrl, "--token", "tok", "--json", "providers", "custom-quota", "list"],
      { from: "user" },
    );
    await buildCli().parseAsync(
      ["--hub", baseUrl, "--token", "tok", "--json", "providers", "custom-quota", "test", "gateway-pool"],
      { from: "user" },
    );
    await buildCli().parseAsync(
      ["--hub", baseUrl, "--token", "tok", "--json", "providers", "custom-quota", "delete", "gateway-pool"],
      { from: "user" },
    );

    expect(requests[0]?.method).toBe("PUT");
    expect(requests[0]?.url).toBe("/api/v1/cli-quota/custom-providers");
    expect(JSON.parse(requests[0]?.body ?? "{}")).toMatchObject({
      id: "gateway-pool",
      displayName: "Gateway Pool",
      kind: "http_json",
      scope: "hub",
      enabled: true,
      url: "https://credits.example.com/v1/credits",
      headers: { "X-Team": "core" },
      auth: { type: "bearer_file", tokenFilePath: "/etc/nous/token.txt" },
      responseFormat: "mapped",
      fieldMap: {
        limitAmount: "data.total_credits",
        usedAmount: "data.total_usage",
        defaultCurrency: "USD",
      },
    });
    expect(requests[1]).toEqual({ method: "GET", url: "/api/v1/cli-quota/custom-providers", body: "" });
    expect(requests[2]).toEqual({
      method: "POST",
      url: "/api/v1/cli-quota/custom-providers/gateway-pool/test",
      body: "",
    });
    expect(requests[3]).toEqual({
      method: "DELETE",
      url: "/api/v1/cli-quota/custom-providers/gateway-pool",
      body: "",
    });
  });
});
