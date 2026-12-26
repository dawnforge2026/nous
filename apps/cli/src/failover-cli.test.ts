import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseFallbackProvidersOption } from "./commands/bots.js";
import { buildCli } from "./index.js";

describe("@nous/cli Wave 2A bots failover & providers health commands", () => {
  const servers: Array<ReturnType<typeof createServer>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const s of servers.splice(0)) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  });

  it("parses --fallback-providers CSV, JSON, and clear specs cleanly", () => {
    expect(
      parseFallbackProvidersOption("claude-code-acp:claude-sonnet-4-6:high,gemini-cli:gemini-2.5-pro"),
    ).toEqual([
      { provider: "claude-code-acp", model: "claude-sonnet-4-6", effort: "high", priority: 1 },
      { provider: "gemini-cli", model: "gemini-2.5-pro", priority: 2 },
    ]);

    expect(
      parseFallbackProvidersOption(
        JSON.stringify([{ provider: "codex-acp", model: "gpt-5.4", priority: 1 }]),
      ),
    ).toEqual([{ provider: "codex-acp", model: "gpt-5.4", priority: 1 }]);

    expect(parseFallbackProvidersOption("clear")).toBeNull();
    expect(() => parseFallbackProvidersOption("missing-model")).toThrow(/Invalid fallback provider/);
  });

  it("wires `nous bots failover` and `nous providers health [--reset]` with --json output", async () => {
    const requests: Array<{ method: string; url: string; body: unknown }> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        const parsedBody = rawBody.trim() ? JSON.parse(rawBody) : null;
        requests.push({ method: req.method ?? "GET", url: req.url ?? "/", body: parsedBody });
        res.setHeader("content-type", "application/json");
        if (req.method === "PATCH" && req.url?.startsWith("/api/v1/bots/")) {
          res.end(
            JSON.stringify({
              bot: { id: "bot_1", name: "alpha", ...parsedBody },
            }),
          );
          return;
        }
        if (req.method === "GET" && req.url?.startsWith("/api/v1/providers/health")) {
          res.end(
            JSON.stringify({
              providers: [
                {
                  nodeId: "node-1",
                  provider: "codex-acp",
                  model: "gpt-5.4",
                  state: "open",
                  consecutiveFailures: 3,
                  failureThreshold: 3,
                  cooldownMs: 60000,
                },
              ],
              generatedAt: Date.now(),
            }),
          );
          return;
        }
        if (req.method === "POST" && req.url === "/api/v1/providers/health/reset") {
          res.end(
            JSON.stringify({
              ok: true,
              resetCount: 1,
              clearedKeys: ["node-1:codex-acp:gpt-5.4"],
              providers: [],
            }),
          );
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "NOT_FOUND" }));
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const hubUrl = `http://127.0.0.1:${port}`;

    const printed: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => {
      printed.push(args.map(String).join(" "));
    });

    const cli1 = buildCli();
    await cli1.parseAsync([
      "node",
      "nous",
      "--hub",
      hubUrl,
      "--token",
      "cli-test-token",
      "--json",
      "bots",
      "failover",
      "bot_1",
      "--enable",
      "--fallback-providers",
      "claude-code-acp:claude-sonnet-4-6:high",
      "--max-attempts",
      "2",
      "--cooldown-ms",
      "30000",
      "--failure-threshold",
      "2",
    ]);

    expect(requests[0]?.method).toBe("PATCH");
    expect(requests[0]?.url).toBe("/api/v1/bots/bot_1");
    expect(requests[0]?.body).toEqual({
      fallbackProviders: [
        { provider: "claude-code-acp", model: "claude-sonnet-4-6", effort: "high", priority: 1 },
      ],
      failoverPolicy: {
        enabled: true,
        maxFailoversPerTurn: 2,
        cooldownMs: 30000,
        failureThreshold: 2,
      },
    });

    const cli2 = buildCli();
    await cli2.parseAsync([
      "node",
      "nous",
      "--hub",
      hubUrl,
      "--token",
      "cli-test-token",
      "--json",
      "providers",
      "health",
      "--node",
      "node-1",
      "--provider",
      "codex-acp",
    ]);
    expect(requests[1]?.method).toBe("GET");
    expect(requests[1]?.url).toBe("/api/v1/providers/health?nodeId=node-1&provider=codex-acp");

    const cli3 = buildCli();
    await cli3.parseAsync([
      "node",
      "nous",
      "--hub",
      hubUrl,
      "--token",
      "cli-test-token",
      "--json",
      "providers",
      "health",
      "--reset",
      "--node",
      "node-1",
      "--provider",
      "codex-acp",
    ]);
    expect(requests[2]?.method).toBe("POST");
    expect(requests[2]?.url).toBe("/api/v1/providers/health/reset");
    expect(requests[2]?.body).toEqual({ nodeId: "node-1", provider: "codex-acp" });

    expect(printed).toHaveLength(3);
    expect(JSON.parse(printed[2]!).ok).toBe(true);
  });
});
