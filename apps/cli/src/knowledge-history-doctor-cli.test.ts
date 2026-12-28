import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCli } from "./index.js";

describe("@nous/cli Knowledge Time-Machine & Doctor commands", () => {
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
        res.writeHead(200, { "content-type": "application/json" });
        if (req.url?.startsWith("/api/v1/knowledge/history")) {
          res.end(
            JSON.stringify({
              commits: [
                {
                  sha: "abcdef1234567890",
                  shortSha: "abcdef1",
                  message: "knowledge(global): update global/INVARIANTS.md",
                  authorName: "Nous Knowledge",
                  authoredAtMs: 1_798_000_000_000,
                  filesChanged: ["global/INVARIANTS.md"],
                },
              ],
            }),
          );
          return;
        }
        if (req.url?.startsWith("/api/v1/knowledge/commits/")) {
          res.end(
            JSON.stringify({
              sha: "abcdef1234567890",
              shortSha: "abcdef1",
              message: "knowledge(global): update global/INVARIANTS.md",
              authorName: "Nous Knowledge",
              authoredAtMs: 1_798_000_000_000,
              diff: "+added line",
              filesChanged: ["global/INVARIANTS.md"],
            }),
          );
          return;
        }
        if (req.url === "/api/v1/knowledge/revert") {
          res.end(
            JSON.stringify({
              ok: true,
              revertedSha: "abcdef1234567890",
              newCommitSha: "1234567890abcdef",
              commitOid: "1234567890abcdef",
              message: "Revert update",
            }),
          );
          return;
        }
        if (req.url?.startsWith("/api/v1/knowledge/diagnostics")) {
          res.end(
            JSON.stringify({
              invalidSkills: [],
              shadowedSkills: [],
              staleInvariants: [],
              totalSkills: 3,
              totalInvariants: 5,
              healthy: true,
            }),
          );
          return;
        }
        if (req.url === "/api/v1/knowledge/invariants/verify") {
          res.end(
            JSON.stringify({
              ok: true,
              scope: "global",
              invariantId: "inv-stale",
              verifiedAt: "2026-12-28",
              path: "global/INVARIANTS.md",
              commitOid: "9999999abcdef",
              changed: true,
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

  it("routes knowledge history, diff, revert --sha, doctor, and verify-invariant subcommands", async () => {
    const { hubUrl, requests } = await startMockHub();
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      logs.push(String(msg ?? ""));
    });

    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      hubUrl,
      "--token",
      "tok",
      "--json",
      "knowledge",
      "history",
      "--limit",
      "15",
      "--path",
      "global/INVARIANTS.md",
    ]);
    expect(requests[0]).toMatchObject({
      method: "GET",
      url: "/api/v1/knowledge/history?limit=15&path=global%2FINVARIANTS.md",
    });

    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      hubUrl,
      "--token",
      "tok",
      "--json",
      "knowledge",
      "diff",
      "abcdef1",
    ]);
    expect(requests[1]).toMatchObject({
      method: "GET",
      url: "/api/v1/knowledge/commits/abcdef1",
    });

    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      hubUrl,
      "--token",
      "tok",
      "--json",
      "knowledge",
      "revert",
      "--sha",
      "abcdef1234567890",
    ]);
    expect(requests[2]).toMatchObject({
      method: "POST",
      url: "/api/v1/knowledge/revert",
      body: { sha: "abcdef1234567890", commitOid: "abcdef1234567890" },
    });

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
    expect(requests[3]).toMatchObject({
      method: "GET",
      url: "/api/v1/knowledge/diagnostics?staleDays=60",
    });

    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      hubUrl,
      "--token",
      "tok",
      "--json",
      "knowledge",
      "verify-invariant",
      "--scope",
      "global",
      "--id",
      "inv-stale",
      "--date",
      "2026-12-28",
    ]);
    expect(requests[4]).toMatchObject({
      method: "POST",
      url: "/api/v1/knowledge/invariants/verify",
      body: { scope: "global", invariantId: "inv-stale", date: "2026-12-28" },
    });

    expect(logs.length).toBe(5);
    expect(JSON.parse(logs[3]!)).toMatchObject({ healthy: true, totalSkills: 3 });
  });
});
