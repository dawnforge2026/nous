import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCli } from "./index.js";
import { CLI_SKILLS_MANUAL } from "./skills-doc.js";

describe("CLI: sessions tag / sessions bulk / bookmarks list|add|remove & Rule 6 sync", () => {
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
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
    const addr = server.address() as AddressInfo;
    servers.push(() => new Promise<void>((r) => server.close(() => r())));
    return { baseUrl: `http://127.0.0.1:${addr.port}` };
  }

  it("executes `nous sessions tag`, `nous sessions bulk`, and `nous bookmarks list|add|remove --json`", async () => {
    const requests: Array<{ method?: string; url?: string; body?: string }> = [];
    let currentTags = ["existing"];

    const { baseUrl } = await startMockHub((req, body, res) => {
      requests.push({ method: req.method, url: req.url, body });

      if (req.method === "GET" && req.url === "/api/v1/sessions/sess_1") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ session: { id: "sess_1", tags: currentTags } }));
        return;
      }
      if (req.method === "PATCH" && req.url === "/api/v1/sessions/sess_1") {
        const parsed = JSON.parse(body) as { tags: string[] };
        currentTags = parsed.tags;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ session: { id: "sess_1", tags: currentTags } }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/v1/sessions/bulk") {
        const parsed = JSON.parse(body) as { action: string; sessionIds: string[]; tag?: string };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            action: parsed.action,
            succeededIds: [parsed.sessionIds[0]],
            skipped: parsed.sessionIds.slice(1).map((id) => ({ sessionId: id, reason: "ACTIVE_RUN" })),
          }),
        );
        return;
      }
      if (req.method === "GET" && req.url?.startsWith("/api/v1/bookmarks")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            bookmarks: [
              { id: "bmk_1", sessionId: "sess_1", turnIndex: 3, note: "Key turn", createdAt: 1, updatedAt: 1 },
            ],
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/api/v1/sessions/sess_1/bookmarks") {
        const parsed = JSON.parse(body) as { turnIndex: number; note?: string };
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            bookmark: {
              id: "bmk_new",
              sessionId: "sess_1",
              turnIndex: parsed.turnIndex,
              note: parsed.note ?? "",
              createdAt: 2,
              updatedAt: 2,
            },
          }),
        );
        return;
      }
      if (req.method === "DELETE" && req.url === "/api/v1/sessions/sess_1/bookmarks/3") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, deleted: true }));
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "NOT_FOUND" }));
    });

    const outputs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      outputs.push(String(msg ?? ""));
    });

    await buildCli().parseAsync(
      [
        "--hub",
        baseUrl,
        "--token",
        "tok",
        "--json",
        "sessions",
        "tag",
        "sess_1",
        "--add",
        "release",
        "--remove",
        "existing",
      ],
      { from: "user" },
    );
    const tagOut = JSON.parse(outputs.pop()!) as { tags: string[] };
    expect(tagOut.tags).toEqual(["release"]);

    await buildCli().parseAsync(
      [
        "--hub",
        baseUrl,
        "--token",
        "tok",
        "--json",
        "sessions",
        "bulk",
        "--action",
        "archive",
        "--ids",
        "sess_1,sess_2",
      ],
      { from: "user" },
    );
    const bulkOut = JSON.parse(outputs.pop()!) as {
      action: string;
      succeededIds: string[];
      skipped: Array<{ sessionId: string; reason: string }>;
    };
    expect(bulkOut.action).toBe("archive");
    expect(bulkOut.succeededIds).toEqual(["sess_1"]);
    expect(bulkOut.skipped).toEqual([{ sessionId: "sess_2", reason: "ACTIVE_RUN" }]);

    await buildCli().parseAsync(
      [
        "--hub",
        baseUrl,
        "--token",
        "tok",
        "--json",
        "bookmarks",
        "add",
        "--session",
        "sess_1",
        "--turn",
        "3",
        "--note",
        "Key turn",
      ],
      { from: "user" },
    );
    const addOut = JSON.parse(outputs.pop()!) as { bookmark: { id: string; turnIndex: number } };
    expect(addOut.bookmark.id).toBe("bmk_new");
    expect(addOut.bookmark.turnIndex).toBe(3);

    await buildCli().parseAsync(
      ["--hub", baseUrl, "--token", "tok", "--json", "bookmarks", "list", "--session", "sess_1"],
      { from: "user" },
    );
    const listOut = JSON.parse(outputs.pop()!) as { bookmarks: Array<{ id: string }> };
    expect(listOut.bookmarks).toHaveLength(1);

    await buildCli().parseAsync(
      ["--hub", baseUrl, "--token", "tok", "--json", "bookmarks", "remove", "--session", "sess_1", "--turn", "3"],
      { from: "user" },
    );
    const rmOut = JSON.parse(outputs.pop()!) as { ok: boolean; deleted: boolean };
    expect(rmOut).toEqual({ ok: true, deleted: true });
    expect(requests.some((r) => r.method === "POST" && r.url === "/api/v1/sessions/bulk")).toBe(true);
  });

  it("keeps Rule 6 CLI skills-doc.ts and skills/nous/references/ops.md synchronized", () => {
    const opsMd = readFileSync(
      resolve(process.cwd(), "../../skills/nous/references/ops.md"),
      "utf-8",
    );
    for (const cmd of ["nous sessions tag", "nous sessions bulk", "nous bookmarks list"]) {
      expect(CLI_SKILLS_MANUAL).toContain(cmd);
      expect(opsMd).toContain(cmd);
    }
  });
});
