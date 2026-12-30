import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCli } from "./index.js";
import { CLI_SKILLS_MANUAL } from "./skills-doc.js";

describe("@nous/cli session hydrate & clientMessageId commands", () => {
  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it("supports `nous session hydrate <sessionId> --tail --turns-limit --json` and `nous session send --client-message-id --json`", async () => {
    const requests: Array<{ method: string; url: string; body: string }> = [];

    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk.toString("utf-8");
      });
      req.on("end", () => {
        requests.push({ method: req.method ?? "GET", url: req.url ?? "", body });
        res.setHeader("content-type", "application/json");
        if (req.method === "GET" && req.url?.startsWith("/api/v1/sessions/sess_hyd_1/hydrate")) {
          res.end(
            JSON.stringify({
              generatedAt: 1700000000000,
              session: { id: "sess_hyd_1", status: "idle" },
              contextMeter: { usedTokens: 100, windowTokens: 200000, pct: 0, level: "normal", unknown: false },
              events: [{ seq: 10, eventId: "ev_10", sessionId: "sess_hyd_1", turnIndex: 2, generation: 1, kind: "user_msg", payload: { text: "hi" }, createdAt: 1700000000000 }],
              subagentSummaries: [],
              hasMoreBefore: true,
              earliestSeq: 10,
              latestSeq: 10,
              rolloverChain: { logicalLaneId: "sess_hyd_1", currentSessionId: "sess_hyd_1", latestSessionId: "sess_hyd_1", rolloverCount: 0, generations: [] },
              queuedTurns: { sessionId: "sess_hyd_1", paused: false, pauseReason: null, items: [] },
              nativeCapabilities: null,
              activeWakeups: [],
              races: [],
              pendingApprovals: [],
              pendingDecisions: [],
              pendingTakeovers: [],
            }),
          );
          return;
        }
        if (req.method === "POST" && req.url === "/api/v1/sessions/sess_hyd_1/turns") {
          const parsed = JSON.parse(body) as { userPrompt: string; clientMessageId?: string };
          res.statusCode = 202;
          res.end(
            JSON.stringify({
              deduplicated: false,
              sessionId: "sess_hyd_1",
              runId: "run_1",
              jobId: "job_1",
              turnIndex: 3,
              generation: 1,
              clientMessageId: parsed.clientMessageId,
            }),
          );
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "NOT_FOUND" }));
      });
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
        "hydrate",
        "sess_hyd_1",
        "--tail",
        "50",
        "--turns-limit",
        "5",
      ]);

      const hydrateOut = JSON.parse(stdoutChunks.join(""));
      expect(hydrateOut.session.id).toBe("sess_hyd_1");
      expect(hydrateOut.hasMoreBefore).toBe(true);
      expect(hydrateOut.earliestSeq).toBe(10);
      expect(requests[0]?.url).toBe("/api/v1/sessions/sess_hyd_1/hydrate?tail=50&turnsLimit=5");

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
        "send",
        "sess_hyd_1",
        "--prompt",
        "Hello dedup",
        "--client-message-id",
        "cmsg_cli_99",
      ]);

      const sendOut = JSON.parse(stdoutChunks.join(""));
      expect(sendOut.clientMessageId).toBe("cmsg_cli_99");
      expect(JSON.parse(requests[1]?.body ?? "{}")).toMatchObject({
        userPrompt: "Hello dedup",
        clientMessageId: "cmsg_cli_99",
      });
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }

    // Verify bundled CLI docs & skills reference mention `session hydrate`
    expect(CLI_SKILLS_MANUAL).toContain("nous session hydrate");
    const opsRef = readFileSync(resolve(import.meta.dirname, "../../../skills/nous/references/ops.md"), "utf-8");
    expect(opsRef).toContain("nous session hydrate");
  });
});
