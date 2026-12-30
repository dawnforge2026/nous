import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readBundledSkill } from "./skill-installer.js";
import { parseSoftRolloverStepsOption } from "./cli-helpers.js";
import { buildCli } from "./index.js";
import { CLI_SKILLS_MANUAL } from "./skills-doc.js";

describe("@nous/cli bots --soft-rollover-steps support & docs sync", () => {
  const servers: Array<ReturnType<typeof createServer>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const s of servers.splice(0)) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  });

  it("validates --soft-rollover-steps integers (50..500) and clear option cleanly", () => {
    expect(parseSoftRolloverStepsOption("50")).toBe(50);
    expect(parseSoftRolloverStepsOption("180")).toBe(180);
    expect(parseSoftRolloverStepsOption("500")).toBe(500);
    expect(parseSoftRolloverStepsOption("clear", { allowClear: true })).toBeNull();
    expect(parseSoftRolloverStepsOption("CLEAR", { allowClear: true })).toBeNull();

    for (const bad of ["49", "501", "0", "-10", "80.5", "abc", ""]) {
      expect(() => parseSoftRolloverStepsOption(bad, { allowClear: false })).toThrow(
        /Invalid --soft-rollover-steps/,
      );
    }
    for (const bad of ["49", "501", "0", "-10", "80.5", "abc"]) {
      expect(() => parseSoftRolloverStepsOption(bad, { allowClear: true })).toThrow(
        /Invalid --soft-rollover-steps/,
      );
    }
  });

  it("registers --soft-rollover-steps on bots create/update, keeps skills docs synced, and sends/displays softRolloverSteps", async () => {
    const cliMeta = buildCli();
    const botsCmd = cliMeta.commands.find((c) => c.name() === "bots");
    const updateOpts = botsCmd?.commands
      .find((c) => c.name() === "update")
      ?.options.map((o) => o.long);
    const createOpts = botsCmd?.commands
      .find((c) => c.name() === "create")
      ?.options.map((o) => o.long);
    expect(updateOpts).toContain("--soft-rollover-steps");
    expect(createOpts).toContain("--soft-rollover-steps");

    expect(CLI_SKILLS_MANUAL).toContain("--soft-rollover-steps");
    const opsRef = readBundledSkill("nous/ops");
    expect(opsRef?.markdown).toContain("--soft-rollover-steps");

    const requests: Array<{ method: string; url: string; body: unknown }> = [];
    let currentSoftRollover: number | undefined;
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        const parsedBody = rawBody.trim() ? (JSON.parse(rawBody) as Record<string, unknown>) : null;
        requests.push({ method: req.method ?? "GET", url: req.url ?? "/", body: parsedBody });
        res.setHeader("content-type", "application/json");
        if (req.method === "PATCH" && req.url === "/api/v1/bots/bot_1") {
          if (parsedBody && "softRolloverSteps" in parsedBody) {
            currentSoftRollover =
              parsedBody.softRolloverSteps === null
                ? undefined
                : (parsedBody.softRolloverSteps as number);
          }
          res.end(
            JSON.stringify({
              bot: {
                id: "bot_1",
                name: "dev",
                defaultProvider: "codex-acp",
                defaultModel: "gpt-5.4",
                permissionPolicy: "L1",
                ...(currentSoftRollover !== undefined
                  ? { softRolloverSteps: currentSoftRollover }
                  : {}),
              },
            }),
          );
          return;
        }
        if (req.method === "GET" && req.url === "/api/v1/bots") {
          res.end(
            JSON.stringify({
              bots: [
                {
                  id: "bot_1",
                  name: "dev",
                  defaultProvider: "codex-acp",
                  defaultModel: "gpt-5.4",
                  permissionPolicy: "L1",
                  ...(currentSoftRollover !== undefined
                    ? { softRolloverSteps: currentSoftRollover }
                    : {}),
                },
              ],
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

    // 1. Set softRolloverSteps to 180 (--json)
    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      hubUrl,
      "--token",
      "cli-test-token",
      "--json",
      "bots",
      "update",
      "bot_1",
      "--soft-rollover-steps",
      "180",
    ]);
    expect(requests[0]).toEqual({
      method: "PATCH",
      url: "/api/v1/bots/bot_1",
      body: { softRolloverSteps: 180 },
    });
    expect(JSON.parse(printed.at(-1)!)).toMatchObject({
      bot: { id: "bot_1", softRolloverSteps: 180 },
    });

    // 2. Human-readable `nous bots list` shows softRollover=180
    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      hubUrl,
      "--token",
      "cli-test-token",
      "bots",
      "list",
    ]);
    expect(printed.at(-1)).toContain("softRollover=180");

    // 3. Clear softRolloverSteps with `clear`
    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      hubUrl,
      "--token",
      "cli-test-token",
      "--json",
      "bots",
      "update",
      "bot_1",
      "--soft-rollover-steps",
      "clear",
    ]);
    expect(requests[2]).toEqual({
      method: "PATCH",
      url: "/api/v1/bots/bot_1",
      body: { softRolloverSteps: null },
    });
    const clearedOut = JSON.parse(printed.at(-1)!) as { bot: Record<string, unknown> };
    expect(clearedOut.bot.softRolloverSteps).toBeUndefined();

    // 4. Invalid value rejected client-side before hitting Hub
    await expect(
      buildCli().parseAsync([
        "node",
        "nous",
        "--hub",
        hubUrl,
        "--token",
        "cli-test-token",
        "--json",
        "bots",
        "update",
        "bot_1",
        "--soft-rollover-steps",
        "49",
      ]),
    ).rejects.toThrow(/Invalid --soft-rollover-steps/);
    expect(requests).toHaveLength(3);
  });
});
