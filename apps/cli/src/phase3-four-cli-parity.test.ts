import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseFallbackProvidersOption } from "./commands/bots.js";
import { parseRaceTargetSpec } from "./commands/races.js";
import { buildCli } from "./index.js";

describe("@nous/cli Phase 3 (PR-D) 4-CLI & pi-acp parity", () => {
  const servers: Array<ReturnType<typeof createServer>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const s of servers.splice(0)) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  });

  it("parseRaceTargetSpec accepts pi-acp off/minimal efforts and preserves colon-containing model IDs", () => {
    expect(parseRaceTargetSpec("dev:pi-acp:ollama/qwen2.5:32b")).toEqual({
      botId: "dev",
      provider: "pi-acp",
      model: "ollama/qwen2.5:32b",
    });

    expect(parseRaceTargetSpec("dev:pi-acp:ollama/qwen2.5:32b:minimal")).toEqual({
      botId: "dev",
      provider: "pi-acp",
      model: "ollama/qwen2.5:32b",
      effort: "minimal",
    });

    expect(parseRaceTargetSpec("dev:pi-acp:openrouter/model:free:off")).toEqual({
      botId: "dev",
      provider: "pi-acp",
      model: "openrouter/model:free",
      effort: "off",
    });

    expect(parseRaceTargetSpec("dev:pi-acp:openrouter/model:free")).toEqual({
      botId: "dev",
      provider: "pi-acp",
      model: "openrouter/model:free",
    });

    expect(parseRaceTargetSpec("dev:::off")).toEqual({
      botId: "dev",
      effort: "off",
    });

    expect(() => parseRaceTargetSpec("dev:::turbo")).toThrow(/Invalid effort/);
  });

  it("parseFallbackProvidersOption accepts off/minimal efforts and preserves colon-containing model IDs", () => {
    expect(
      parseFallbackProvidersOption(
        "pi-acp:ollama/qwen2.5:32b,pi-acp:ollama/qwen2.5:32b:minimal,pi-acp:openrouter/model:free:off",
      ),
    ).toEqual([
      { provider: "pi-acp", model: "ollama/qwen2.5:32b", priority: 1 },
      { provider: "pi-acp", model: "ollama/qwen2.5:32b", effort: "minimal", priority: 2 },
      { provider: "pi-acp", model: "openrouter/model:free", effort: "off", priority: 3 },
    ]);

    expect(
      parseFallbackProvidersOption(
        JSON.stringify([
          { provider: "pi-acp", model: "ollama/qwen2.5:32b", effort: "off" },
          { provider: "pi-acp", model: "openrouter/model:free", effort: "minimal" },
        ]),
      ),
    ).toEqual([
      { provider: "pi-acp", model: "ollama/qwen2.5:32b", effort: "off", priority: 1 },
      { provider: "pi-acp", model: "openrouter/model:free", effort: "minimal", priority: 2 },
    ]);
  });

  it("forwards --provider, --model, and --effort on `nous session create` and documents custom quota providers on `providers quota`", async () => {
    const requests: Array<{ method: string; url: string; body: unknown }> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        const parsedBody = rawBody.trim() ? JSON.parse(rawBody) : null;
        requests.push({ method: req.method ?? "GET", url: req.url ?? "/", body: parsedBody });
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            session: {
              id: "sess_pi_1",
              botId: "dev",
              provider: "pi-acp",
              model: "ollama/qwen2.5:32b",
              effort: "minimal",
            },
          }),
        );
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const hubUrl = `http://127.0.0.1:${port}`;

    vi.spyOn(console, "log").mockImplementation(() => {});

    const cli = buildCli();
    await cli.parseAsync([
      "node",
      "nous",
      "--hub",
      hubUrl,
      "--token",
      "cli-p3-token",
      "--json",
      "session",
      "create",
      "--bot",
      "dev",
      "--provider",
      "pi-acp",
      "--model",
      "ollama/qwen2.5:32b",
      "--effort",
      "minimal",
      "--title",
      "Pi Session",
    ]);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe("POST");
    expect(requests[0]?.url).toBe("/api/v1/sessions");
    expect(requests[0]?.body).toMatchObject({
      botId: "dev",
      provider: "pi-acp",
      model: "ollama/qwen2.5:32b",
      effort: "minimal",
      title: "Pi Session",
    });

    // Verify `nous providers quota --provider` option description notes custom quota provider IDs
    const providersCmd = cli.commands.find((c) => c.name() === "providers");
    const quotaCmd = providersCmd?.commands.find((c) => c.name() === "quota");
    const providerOpt = quotaCmd?.options.find((o) => o.long === "--provider");
    expect(providerOpt?.description).toMatch(/custom quota provider/i);
  });
});
