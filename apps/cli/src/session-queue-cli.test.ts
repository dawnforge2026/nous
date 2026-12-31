import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCli } from "./index.js";
import { CLI_SKILLS_MANUAL } from "./skills-doc.js";

describe("@nous/cli session follow-up prompt queue commands", () => {
  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it("supports session send --queue --json and session queue list|add|edit|remove|clear|resume|promote --json", async () => {
    const requests: Array<{ method: string; url: string; body: string }> = [];

    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk.toString("utf-8");
      });
      req.on("end", () => {
        requests.push({ method: req.method ?? "GET", url: req.url ?? "", body });
        res.setHeader("content-type", "application/json");
        if (req.method === "POST" && req.url === "/api/v1/sessions/sess_1/queue") {
          const parsed = JSON.parse(body) as { userPrompt: string };
          res.statusCode = 201;
          res.end(
            JSON.stringify({
              item: {
                id: "qturn_1",
                sessionId: "sess_1",
                position: 0,
                userPrompt: parsed.userPrompt,
                artifacts: [],
                status: "queued",
                createdAt: 1700000000000,
                updatedAt: 1700000000000,
              },
              queue: {
                sessionId: "sess_1",
                paused: false,
                pauseReason: null,
                items: [
                  {
                    id: "qturn_1",
                    sessionId: "sess_1",
                    position: 0,
                    userPrompt: parsed.userPrompt,
                    artifacts: [],
                    status: "queued",
                    createdAt: 1700000000000,
                    updatedAt: 1700000000000,
                  },
                ],
              },
              dispatched: false,
            }),
          );
          return;
        }
        if (req.method === "GET" && req.url === "/api/v1/sessions/sess_1/queue") {
          res.end(
            JSON.stringify({
              queue: {
                sessionId: "sess_1",
                paused: false,
                pauseReason: null,
                items: [
                  {
                    id: "qturn_1",
                    sessionId: "sess_1",
                    position: 0,
                    userPrompt: "Queued follow-up",
                    artifacts: [],
                    status: "queued",
                    createdAt: 1700000000000,
                    updatedAt: 1700000000000,
                  },
                ],
              },
            }),
          );
          return;
        }
        if (req.method === "PATCH" && req.url === "/api/v1/sessions/sess_1/queue/qturn_1") {
          res.end(
            JSON.stringify({
              item: { id: "qturn_1", position: 0, userPrompt: "Edited follow-up" },
              queue: { sessionId: "sess_1", paused: false, pauseReason: null, items: [] },
            }),
          );
          return;
        }
        if (req.method === "DELETE" && req.url === "/api/v1/sessions/sess_1/queue/qturn_1") {
          res.end(
            JSON.stringify({
              ok: true,
              removed: true,
              queue: { sessionId: "sess_1", paused: false, pauseReason: null, items: [] },
            }),
          );
          return;
        }
        if (req.method === "DELETE" && req.url === "/api/v1/sessions/sess_1/queue") {
          res.end(
            JSON.stringify({
              ok: true,
              clearedCount: 1,
              queue: { sessionId: "sess_1", paused: false, pauseReason: null, items: [] },
            }),
          );
          return;
        }
        if (req.method === "POST" && req.url === "/api/v1/sessions/sess_1/queue/resume") {
          res.end(
            JSON.stringify({
              ok: true,
              dispatched: true,
              queue: { sessionId: "sess_1", paused: false, pauseReason: null, items: [] },
            }),
          );
          return;
        }
        if (
          req.method === "POST" &&
          req.url === "/api/v1/sessions/sess_1/queue/qturn_1/promote-steer"
        ) {
          res.end(
            JSON.stringify({
              ok: true,
              delivered: true,
              mode: "prompt_followup",
              queue: { sessionId: "sess_1", paused: false, pauseReason: null, items: [] },
            }),
          );
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "NOT_FOUND" }));
      });
    });

    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind mock server");
    const hubUrl = `http://127.0.0.1:${addr.port}`;

    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg: unknown) => {
      logs.push(String(msg));
    });

    const runCli = async (args: string[]) => {
      const cli = buildCli();
      await cli.parseAsync(["node", "nous", "--hub", hubUrl, "--token", "tok", "--json", ...args]);
    };

    try {
      await runCli(["session", "send", "--session", "sess_1", "--prompt", "Queued follow-up", "--queue"]);
      expect(JSON.parse(logs.pop()!).item.id).toBe("qturn_1");

      await runCli(["session", "queue", "list", "sess_1"]);
      expect(JSON.parse(logs.pop()!).queue.items).toHaveLength(1);

      await runCli(["session", "queue", "add", "sess_1", "--prompt", "Second staged item"]);
      expect(JSON.parse(logs.pop()!).item.userPrompt).toBe("Second staged item");

      await runCli([
        "session",
        "queue",
        "edit",
        "sess_1",
        "qturn_1",
        "--prompt",
        "Edited follow-up",
        "--position",
        "0",
      ]);
      expect(JSON.parse(logs.pop()!).item.userPrompt).toBe("Edited follow-up");

      await runCli(["session", "queue", "promote", "sess_1", "qturn_1"]);
      expect(JSON.parse(logs.pop()!).delivered).toBe(true);

      await runCli(["session", "queue", "remove", "sess_1", "qturn_1"]);
      expect(JSON.parse(logs.pop()!).removed).toBe(true);

      await runCli(["session", "queue", "clear", "sess_1"]);
      expect(JSON.parse(logs.pop()!).clearedCount).toBe(1);

      await runCli(["session", "queue", "resume", "sess_1"]);
      expect(JSON.parse(logs.pop()!).dispatched).toBe(true);

      expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
        "POST /api/v1/sessions/sess_1/queue",
        "GET /api/v1/sessions/sess_1/queue",
        "POST /api/v1/sessions/sess_1/queue",
        "PATCH /api/v1/sessions/sess_1/queue/qturn_1",
        "POST /api/v1/sessions/sess_1/queue/qturn_1/promote-steer",
        "DELETE /api/v1/sessions/sess_1/queue/qturn_1",
        "DELETE /api/v1/sessions/sess_1/queue",
        "POST /api/v1/sessions/sess_1/queue/resume",
      ]);
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  it("keeps CLI skills manual and ops.md reference synchronized with session queue and steer strategy commands", () => {
    expect(CLI_SKILLS_MANUAL).toContain("nous session queue list|add|edit|remove|clear|resume|promote");
    expect(CLI_SKILLS_MANUAL).toContain("[--queue]");
    expect(CLI_SKILLS_MANUAL).toContain("[--strategy auto|interrupt|followup]");
    expect(CLI_SKILLS_MANUAL).toContain("[--steer-id <steerId>]");
    const opsMd = readFileSync(
      resolve(process.cwd(), "../../skills/nous/references/ops.md"),
      "utf-8",
    );
    expect(opsMd).toContain("nous session queue list");
    expect(opsMd).toContain("nous session queue resume");
    expect(opsMd).toContain("nous session queue promote");
    expect(opsMd).toContain("[--strategy auto|interrupt|followup]");
    expect(opsMd).toContain("[--steer-id <steerId>]");
  });

  it("supports session steer --strategy interrupt and --steer-id upgrade via CLI", async () => {
    const requests: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk.toString("utf-8");
      });
      req.on("end", () => {
        const parsed = body ? (JSON.parse(body) as Record<string, unknown>) : {};
        requests.push({ method: req.method ?? "GET", url: req.url ?? "", body: parsed });
        res.setHeader("content-type", "application/json");
        if (req.method === "POST" && req.url === "/api/v1/sessions/sess_1/steer") {
          res.end(
            JSON.stringify({
              ok: true,
              delivered: true,
              steerId: parsed.steerId ?? "str_cli_1",
              mode: parsed.strategy === "interrupt" ? "cancel_redirect" : "prompt_followup",
            }),
          );
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "NOT_FOUND" }));
      });
    });

    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind mock server");
    const hubUrl = `http://127.0.0.1:${addr.port}`;

    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg: unknown) => {
      logs.push(String(msg));
    });

    try {
      const cli1 = buildCli();
      await cli1.parseAsync([
        "node",
        "nous",
        "--hub",
        hubUrl,
        "--token",
        "tok",
        "--json",
        "session",
        "steer",
        "--session",
        "sess_1",
        "--text",
        "Abort slow step and run tests",
        "--strategy",
        "interrupt",
      ]);
      expect(JSON.parse(logs.pop()!)).toMatchObject({ ok: true, mode: "cancel_redirect" });

      const cli2 = buildCli();
      await cli2.parseAsync([
        "node",
        "nous",
        "--hub",
        hubUrl,
        "--token",
        "tok",
        "--json",
        "session",
        "steer",
        "--session",
        "sess_1",
        "--steer-id",
        "str_queued_1",
        "--strategy",
        "interrupt",
      ]);
      expect(JSON.parse(logs.pop()!)).toMatchObject({
        ok: true,
        steerId: "str_queued_1",
        mode: "cancel_redirect",
      });

      expect(requests).toEqual([
        {
          method: "POST",
          url: "/api/v1/sessions/sess_1/steer",
          body: { text: "Abort slow step and run tests", strategy: "interrupt" },
        },
        {
          method: "POST",
          url: "/api/v1/sessions/sess_1/steer",
          body: { steerId: "str_queued_1", strategy: "interrupt" },
        },
      ]);
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });
});
