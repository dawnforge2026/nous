import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCli } from "./index.js";

describe("@nous/cli Memory v2 options (--pinned, --pack, --trigger-keyword, --trigger-error-regex, compact category/key)", () => {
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
        res.end(JSON.stringify({ ok: true, cards: [], card: { key: "mock" } }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    );
    return { baseUrl, requests };
  }

  it("sends pinned, packId, triggers, and parses compact category/key across memory set/get/list", async () => {
    const { baseUrl, requests } = await startMockHub();
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const run = async (args: string[]) => {
        const cli = buildCli();
        cli.exitOverride();
        await cli.parseAsync(["node", "nous", "--hub", baseUrl, "--token", "tok", "--json", ...args]);
      };

      await run([
        "memory",
        "set",
        "--scope",
        "pack",
        "--pack",
        "backend-ops",
        "--key",
        "pitfall/bwrap-uidmap",
        "--summary",
        "AppArmor bwrap pitfall",
        "--content",
        "Probe bwrap live before enabling.",
        "--pinned",
        "--trigger-keyword",
        "bwrap",
        "--trigger-keyword",
        "AppArmor",
        "--trigger-error-regex",
        "bwrap:.*uid map",
      ]);

      const setReq = requests[0]!;
      expect(setReq.method).toBe("PUT");
      expect(setReq.url).toBe("/api/v1/knowledge/memory/card");
      expect(setReq.body).toMatchObject({
        scope: "pack",
        packId: "backend-ops",
        category: "pitfall",
        key: "bwrap-uidmap",
        pinned: true,
        triggers: {
          keywords: ["bwrap", "AppArmor"],
          errorRegex: ["bwrap:.*uid map"],
        },
      });

      await run(["memory", "get", "--key", "pack:backend-ops:pitfall/bwrap-uidmap"]);
      expect(requests[1]?.method).toBe("GET");
      expect(requests[1]?.url).toContain("scope=pack");
      expect(requests[1]?.url).toContain("category=pitfall");
      expect(requests[1]?.url).toContain("key=bwrap-uidmap");
      expect(requests[1]?.url).toContain("packId=backend-ops");

      await run(["memory", "list", "--scope", "pack", "--pack", "backend-ops"]);
      expect(requests[2]?.method).toBe("GET");
      expect(requests[2]?.url).toContain("scope=pack");
      expect(requests[2]?.url).toContain("packId=backend-ops");
    } finally {
      stdoutSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it("supports Phase 2 Cognitive Memory (--category decision, --confidence, --entity), knowledge state-board CRUD, and knowledge seeds list", async () => {
    const { baseUrl, requests } = await startMockHub();
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const run = async (args: string[]) => {
        const cli = buildCli();
        cli.exitOverride();
        await cli.parseAsync(["node", "nous", "--hub", baseUrl, "--token", "tok", "--json", ...args]);
      };

      await run([
        "memory",
        "set",
        "--scope",
        "global",
        "--category",
        "decision",
        "--key",
        "hybrid-rrf",
        "--summary",
        "Use RRF k=60",
        "--content",
        "Fuse BM25, vectors, and entities.",
        "--confidence",
        "0.92",
        "--entity",
        "hybrid-search",
        "--entity",
        "sqlite-fts5",
      ]);

      expect(requests[0]?.method).toBe("PUT");
      expect(requests[0]?.body).toMatchObject({
        scope: "global",
        category: "decision",
        key: "hybrid-rrf",
        confidence: 0.92,
        entities: ["hybrid-search", "sqlite-fts5"],
      });

      await run([
        "knowledge",
        "state-board",
        "set",
        "--scope",
        "project",
        "--project",
        "proj_1",
        "--key",
        "release-board",
        "--summary",
        "Release v2 board",
        "--content",
        "- [x] Tests green",
        "--ttl-days",
        "7",
      ]);
      expect(requests[1]?.method).toBe("PUT");
      expect(requests[1]?.url).toBe("/api/v1/knowledge/state-boards/board");
      expect(requests[1]?.body).toMatchObject({
        scope: "project",
        projectId: "proj_1",
        key: "release-board",
        ttlDays: 7,
      });

      await run(["knowledge", "state-board", "list", "--scope", "project", "--project", "proj_1"]);
      expect(requests[2]?.method).toBe("GET");
      expect(requests[2]?.url).toContain("/api/v1/knowledge/state-boards");

      await run(["knowledge", "state-board", "get", "--scope", "project", "--project", "proj_1", "--key", "release-board"]);
      expect(requests[3]?.method).toBe("GET");
      expect(requests[3]?.url).toContain("/api/v1/knowledge/state-boards/board");

      await run(["knowledge", "state-board", "delete", "--scope", "project", "--project", "proj_1", "--key", "release-board"]);
      expect(requests[4]?.method).toBe("DELETE");
      expect(requests[4]?.url).toContain("/api/v1/knowledge/state-boards/board");

      await run(["knowledge", "seeds", "list", "--status", "open", "--limit", "20"]);
      expect(requests[5]?.method).toBe("GET");
      expect(requests[5]?.url).toBe("/api/v1/knowledge/seeds?limit=20&status=open");
    } finally {
      stdoutSpy.mockRestore();
      logSpy.mockRestore();
    }
  });
});
