import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCli } from "./index.js";
import { CLI_SKILLS_MANUAL } from "./skills-doc.js";

describe("@nous/cli Proactive AgentOps commands (budget, session export, knowledge doctor)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  async function startMockHub() {
    const requests: Array<{ method: string; url: string; body: unknown }> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf-8").trim();
        let body: unknown = undefined;
        if (raw) {
          try {
            body = JSON.parse(raw);
          } catch {
            body = raw;
          }
        }
        requests.push({ method: req.method ?? "GET", url: req.url ?? "/", body });

        if (req.url?.startsWith("/api/v1/sessions/sess_export_1/export")) {
          if (req.url.includes("format=html_report")) {
            res.writeHead(200, {
              "content-type": "text/html; charset=utf-8",
              "content-disposition": 'attachment; filename="demo-replay.html"',
            });
            res.end(
              '<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'; img-src data:;"></head><body><h1>Replay</h1><p>[REDACTED_SECRET]</p></body></html>\n',
            );
            return;
          }
          if (req.url.includes("format=trace_bundle")) {
            res.writeHead(200, {
              "content-type": "application/json; charset=utf-8",
              "content-disposition": 'attachment; filename="nous-session-sess_export_1.json"',
            });
            res.end(
              JSON.stringify({
                exportedAt: 1700000000000,
                sessions: [{ sessionId: "sess_export_1" }],
                events: [],
                checkpoints: [],
                tokenSummary: { grossInput: 100, cachedInput: 0, uncachedInput: 100, output: 50, weightedCostUnits: 350 },
                estimatedCostUsd: 0.001,
              }),
            );
            return;
          }
          res.writeHead(200, {
            "content-type": "text/markdown; charset=utf-8",
            "content-disposition": 'attachment; filename="nous-session-sess_export_1.md"',
          });
          res.end("# Session Export: Demo\n\nSecret: [REDACTED]\n");
          return;
        }

        res.writeHead(200, { "content-type": "application/json" });
        if (req.url === "/api/v1/budgets/status") {
          res.end(
            JSON.stringify({
              generatedAt: Date.now(),
              totalDailySpendUsd: 2.34,
              totalMonthlySpendUsd: 12.5,
              budgets: [
                {
                  id: "cbdg_1",
                  scopeType: "global",
                  scopeId: null,
                  scopeLabel: "Global",
                  window: "daily",
                  softWarnUsd: 5,
                  hardLimitUsd: 10,
                  action: "block",
                  enabled: true,
                  currentSpendUsd: 2.34,
                  windowStartAt: 1,
                  windowEndAt: 2,
                  softWarnReached: false,
                  hardLimitReached: false,
                  utilizationPct: 23.4,
                },
              ],
            }),
          );
          return;
        }
        if (req.url?.startsWith("/api/v1/budgets") && req.method === "POST") {
          res.end(JSON.stringify({ budget: { id: "cbdg_new", ...(body as Record<string, unknown>) } }));
          return;
        }
        if (req.url?.startsWith("/api/v1/budgets/cbdg_new") && req.method === "DELETE") {
          res.end(JSON.stringify({ deleted: true }));
          return;
        }
        if (req.url?.startsWith("/api/v1/budgets")) {
          res.end(JSON.stringify({ budgets: [{ id: "cbdg_1", scopeType: "global", scopeId: null, window: "daily", softWarnUsd: 5, hardLimitUsd: 10, action: "block", enabled: true }] }));
          return;
        }
        if (req.url?.startsWith("/api/v1/knowledge/diagnostics")) {
          res.end(
            JSON.stringify({
              checkedAt: Date.now(),
              staleDaysThreshold: 90,
              ok: false,
              summary: { invalidSkillsCount: 1, shadowedSkillsCount: 1, staleInvariantsCount: 1 },
              invalidSkills: [{ path: "skills/bad/SKILL.md", source: "global", errorCode: "INVALID_SKILL_FRONTMATTER", errorMessage: "missing frontmatter" }],
              shadowedSkills: [],
              staleInvariants: [],
            }),
          );
          return;
        }
        res.end(JSON.stringify({ ok: true }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    cleanups.push(
      () =>
        new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve())),
        ),
    );
    return { hubUrl: `http://127.0.0.1:${port}`, requests };
  }

  it("handles budget set/list/status/delete, session export to file, and knowledge doctor", async () => {
    const { hubUrl, requests } = await startMockHub();
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      logs.push(String(msg ?? ""));
    });

    // 1. budget set
    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      hubUrl,
      "--token",
      "tok",
      "--json",
      "budget",
      "set",
      "--scope",
      "global",
      "--window",
      "daily",
      "--soft-warn",
      "5",
      "--hard-limit",
      "10",
      "--action",
      "block",
    ]);
    expect(requests[0]).toMatchObject({
      method: "POST",
      url: "/api/v1/budgets",
      body: {
        scopeType: "global",
        window: "daily",
        softWarnUsd: 5,
        hardLimitUsd: 10,
        action: "block",
        enabled: true,
      },
    });

    // 2. budget status (human-readable & JSON)
    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      hubUrl,
      "--token",
      "tok",
      "budget",
      "status",
    ]);
    expect(logs.at(-1)).toContain("$2.3400");
    expect(logs.at(-1)).toContain("cbdg_1");

    // 3. budget list & delete
    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      hubUrl,
      "--token",
      "tok",
      "--json",
      "budget",
      "list",
    ]);
    expect(requests[2]?.url).toBe("/api/v1/budgets");

    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      hubUrl,
      "--token",
      "tok",
      "--json",
      "budget",
      "delete",
      "cbdg_new",
    ]);
    expect(requests[3]).toMatchObject({ method: "DELETE", url: "/api/v1/budgets/cbdg_new" });

    // 4. session export --out (legacy --session flag)
    const tmp = mkdtempSync(join(tmpdir(), "nous-cli-export-"));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    const outFile = join(tmp, "export.md");

    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      hubUrl,
      "--token",
      "tok",
      "--json",
      "session",
      "export",
      "--session",
      "sess_export_1",
      "--format",
      "markdown",
      "--chain",
      "--out",
      outFile,
    ]);
    expect(requests[4]?.url).toBe(
      "/api/v1/sessions/sess_export_1/export?format=markdown&includeRolloverChain=true",
    );
    expect(readFileSync(outFile, "utf-8")).toContain("[REDACTED]");

    // 4b. session export <sessionId> --format html_report --out <file> --json (positional form without --hub/--token, using NOUS_HUB_URL & NOUS_API_TOKEN)
    const htmlOutFile = join(tmp, "replay.html");
    const prevHubEnv = process.env.NOUS_HUB_URL;
    const prevTokenEnv = process.env.NOUS_API_TOKEN;
    const prevProfileEnv = process.env.NOUS_PROFILE;
    try {
      process.env.NOUS_HUB_URL = hubUrl;
      process.env.NOUS_API_TOKEN = "tok_env";
      delete process.env.NOUS_PROFILE;
      await buildCli().parseAsync([
        "node",
        "nous",
        "--json",
        "session",
        "export",
        "sess_export_1",
        "--format",
        "html_report",
        "--out",
        htmlOutFile,
      ]);
    } finally {
      if (prevHubEnv === undefined) delete process.env.NOUS_HUB_URL;
      else process.env.NOUS_HUB_URL = prevHubEnv;
      if (prevTokenEnv === undefined) delete process.env.NOUS_API_TOKEN;
      else process.env.NOUS_API_TOKEN = prevTokenEnv;
      if (prevProfileEnv === undefined) delete process.env.NOUS_PROFILE;
      else process.env.NOUS_PROFILE = prevProfileEnv;
    }
    expect(requests[5]?.url).toBe(
      "/api/v1/sessions/sess_export_1/export?format=html_report&includeRolloverChain=true",
    );
    const htmlReceipt = JSON.parse(logs.at(-1)!) as { ok: boolean; format: string; out: string };
    expect(htmlReceipt.ok).toBe(true);
    expect(htmlReceipt.format).toBe("html_report");
    const savedHtml = readFileSync(htmlOutFile, "utf-8");
    expect(savedHtml).toContain("<!DOCTYPE html>");
    expect(savedHtml).toContain("default-src 'none'");
    expect(savedHtml).toContain("[REDACTED_SECRET]");

    // Verify Rule 6 docs sync (CLI skills manual & skills/nous/references/ops.md)
    expect(CLI_SKILLS_MANUAL).toContain("html_report");
    const opsDocPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      "../../../skills/nous/references/ops.md",
    );
    expect(readFileSync(opsDocPath, "utf-8")).toContain("html_report");

    // 5. knowledge doctor
    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      hubUrl,
      "--token",
      "tok",
      "--json",
      "knowledge",
      "doctor",
      "--stale-days",
      "60",
    ]);
    expect(requests[6]?.url).toBe("/api/v1/knowledge/diagnostics?staleDays=60");
    expect(JSON.parse(logs.at(-1)!).summary.invalidSkillsCount).toBe(1);
  });
});
