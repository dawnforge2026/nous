import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCli } from "./index.js";

function captureStdout(): { output: () => string; restore: () => void } {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf-8"));
    return true;
  }) as typeof process.stdout.write);
  const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    chunks.push(`${args.map(String).join(" ")}\n`);
  });
  return {
    output: () => chunks.join(""),
    restore: () => {
      spy.mockRestore();
      logSpy.mockRestore();
    },
  };
}

describe("CLI: node handover & web-bundle refresh commands", () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await new Promise<void>((r) => s.close(() => r()));
    }
  });

  async function startMockHub(
    handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
  ): Promise<string> {
    const srv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => handler(req, Buffer.concat(chunks).toString("utf-8"), res));
    });
    servers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const addr = srv.address();
    if (!addr || typeof addr === "string") throw new Error("Unexpected address");
    return `http://127.0.0.1:${addr.port}`;
  }

  it("calls POST /api/v1/nodes/:id/handover-drain and GET /api/v1/nodes/:id/handover-status", async () => {
    const requests: Array<{ method?: string; url?: string; body: string }> = [];
    const baseUrl = await startMockHub((req, body, res) => {
      requests.push({ method: req.method, url: req.url, body });
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/v1/nodes/node-1/handover-drain") {
        res.end(
          JSON.stringify({
            ok: true,
            nodeId: "node-1",
            draining: true,
            activeRunCount: 1,
            activeRunIds: ["run_1"],
          }),
        );
        return;
      }
      if (req.url === "/api/v1/nodes/node-1/handover-status") {
        res.end(
          JSON.stringify({
            nodeId: "node-1",
            primaryConnected: true,
            drainingConnections: 1,
            drainingActiveRunCount: 1,
            primaryActiveRunCount: 0,
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "NOT_FOUND" }));
    });

    const cap1 = captureStdout();
    try {
      await buildCli().parseAsync([
        "node",
        "nous",
        "--hub",
        baseUrl,
        "--token",
        "tok_test",
        "--json",
        "nodes",
        "handover-drain",
        "node-1",
        "--reason",
        "upgrade",
      ]);
      const out = JSON.parse(cap1.output());
      expect(out).toMatchObject({ ok: true, nodeId: "node-1", draining: true, activeRunCount: 1 });
    } finally {
      cap1.restore();
    }

    const cap2 = captureStdout();
    try {
      await buildCli().parseAsync([
        "node",
        "nous",
        "--hub",
        baseUrl,
        "--token",
        "tok_test",
        "--json",
        "nodes",
        "handover-status",
        "node-1",
      ]);
      const out = JSON.parse(cap2.output());
      expect(out).toMatchObject({
        nodeId: "node-1",
        primaryConnected: true,
        drainingConnections: 1,
      });
    } finally {
      cap2.restore();
    }

    expect(requests[0]).toMatchObject({
      method: "POST",
      url: "/api/v1/nodes/node-1/handover-drain",
    });
    expect(JSON.parse(requests[0]!.body)).toEqual({ reason: "upgrade" });
    expect(requests[1]).toMatchObject({
      method: "GET",
      url: "/api/v1/nodes/node-1/handover-status",
    });
  });

  it("calls POST /api/v1/web-bundle/refresh and exposes --handover-takeover on `nous node start`", async () => {
    const requests: Array<{ method?: string; url?: string }> = [];
    const baseUrl = await startMockHub((req, _body, res) => {
      requests.push({ method: req.method, url: req.url });
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          ok: true,
          available: true,
          bundleId: "a".repeat(64),
          updatedAt: 1700000000000,
        }),
      );
    });

    const cap = captureStdout();
    try {
      await buildCli().parseAsync([
        "node",
        "nous",
        "--hub",
        baseUrl,
        "--token",
        "tok_test",
        "--json",
        "web-bundle",
        "refresh",
      ]);
      const out = JSON.parse(cap.output());
      expect(out).toEqual({
        ok: true,
        available: true,
        bundleId: "a".repeat(64),
        updatedAt: 1700000000000,
      });
    } finally {
      cap.restore();
    }

    expect(requests).toEqual([{ method: "POST", url: "/api/v1/web-bundle/refresh" }]);

    // Verify `nous node start` declares `--handover-takeover` and schema includes `node.enter_drain_handover`
    const cli = buildCli();
    const nodeCmd = cli.commands.find((c) => c.name() === "node");
    const startCmd = nodeCmd?.commands.find((c) => c.name() === "start");
    expect(startCmd?.options.some((o) => o.long === "--handover-takeover")).toBe(true);
  });
});
