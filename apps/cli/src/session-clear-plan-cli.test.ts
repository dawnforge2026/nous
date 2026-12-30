import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCli } from "./index.js";
import { CLI_SKILLS_MANUAL } from "./skills-doc.js";

describe("@nous/cli session clear-plan command", () => {
  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it("supports `nous session clear-plan <sessionId> --json` and `--session <id>`", async () => {
    const requests: Array<{ method: string; url: string }> = [];
    let callCount = 0;

    const server = createServer((req, res) => {
      requests.push({ method: req.method ?? "GET", url: req.url ?? "" });
      res.setHeader("content-type", "application/json");
      if (req.method === "DELETE" && req.url === "/api/v1/sessions/sess_plan_1/plan") {
        callCount += 1;
        res.end(
          JSON.stringify({
            ok: true,
            sessionId: "sess_plan_1",
            cleared: callCount === 1,
            session: {
              id: "sess_plan_1",
              status: "idle",
              latestPlan: null,
            },
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "SESSION_NOT_FOUND" }));
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const hubUrl = `http://127.0.0.1:${port}`;

    try {
      const stdoutChunks: string[] = [];
      vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
        stdoutChunks.push(args.map((a) => String(a)).join(" "));
      });

      const cli1 = buildCli();
      await cli1.parseAsync([
        "node",
        "nous",
        "--hub",
        hubUrl,
        "--token",
        "tok_test",
        "--json",
        "session",
        "clear-plan",
        "sess_plan_1",
      ]);
      const out1 = JSON.parse(stdoutChunks.join("")) as {
        ok: boolean;
        sessionId: string;
        cleared: boolean;
        session: { latestPlan: unknown };
      };
      expect(out1.ok).toBe(true);
      expect(out1.sessionId).toBe("sess_plan_1");
      expect(out1.cleared).toBe(true);
      expect(out1.session.latestPlan).toBeNull();

      // Second invocation via --session flag (idempotent cleared: false)
      stdoutChunks.length = 0;
      const cli2 = buildCli();
      await cli2.parseAsync([
        "node",
        "nous",
        "--hub",
        hubUrl,
        "--token",
        "tok_test",
        "--json",
        "session",
        "clear-plan",
        "--session",
        "sess_plan_1",
      ]);
      const out2 = JSON.parse(stdoutChunks.join("")) as {
        ok: boolean;
        cleared: boolean;
      };
      expect(out2.ok).toBe(true);
      expect(out2.cleared).toBe(false);

      expect(requests).toEqual([
        { method: "DELETE", url: "/api/v1/sessions/sess_plan_1/plan" },
        { method: "DELETE", url: "/api/v1/sessions/sess_plan_1/plan" },
      ]);

      // Skills docs parity check
      expect(CLI_SKILLS_MANUAL).toContain("nous session clear-plan");
      const opsMd = readFileSync(
        resolve(process.cwd(), "../../skills/nous/references/ops.md"),
        "utf-8",
      );
      expect(opsMd).toContain("nous session clear-plan");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
