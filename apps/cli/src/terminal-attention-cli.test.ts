import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCli } from "./index.js";

describe("@nous/cli Wave 3A: Terminal Attention & Inbox commands", () => {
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
        if (req.url?.startsWith("/api/v1/terminal-attention/ta_1/reply")) {
          res.end(
            JSON.stringify({
              ok: true,
              item: { id: "ta_1", nodeId: "node-1", terminalAddress: "main/0", status: "replied" },
            }),
          );
          return;
        }
        if (req.url?.startsWith("/api/v1/terminal-attention/ta_1/dismiss")) {
          res.end(
            JSON.stringify({
              ok: true,
              item: { id: "ta_1", nodeId: "node-1", terminalAddress: "main/0", status: "dismissed" },
            }),
          );
          return;
        }
        if (req.url?.startsWith("/api/v1/terminal-attention")) {
          res.end(
            JSON.stringify({
              items: [
                {
                  id: "ta_1",
                  nodeId: "node-1",
                  nodeName: "Dev Box",
                  terminalAddress: "main/0",
                  terminalName: "claude-dev",
                  agentKind: "claude",
                  state: "waiting_input",
                  turn: 3,
                  snippet: "Proceed with refactor? [y/N]",
                  status: "open",
                },
              ],
              generatedAt: Date.now(),
            }),
          );
          return;
        }
        if (req.url?.startsWith("/api/v1/inbox")) {
          res.end(
            JSON.stringify({
              generatedAt: Date.now(),
              pendingApprovals: [],
              pendingDecisions: [],
              pendingDrafts: [],
              pendingTakeovers: [],
              pendingTerminalAttention: [
                {
                  id: "ta_1",
                  nodeId: "node-1",
                  nodeName: "Dev Box",
                  terminalAddress: "main/0",
                  terminalName: "claude-dev",
                  agentKind: "claude",
                  state: "waiting_input",
                  turn: 3,
                  snippet: "Proceed with refactor? [y/N]",
                  status: "open",
                },
              ],
              offlineNodes: [],
              failedJobs: [],
              totalCount: 1,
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

  it("routes pty attention, attention-reply, attention-dismiss, and inbox --json cleanly", async () => {
    const { hubUrl, requests } = await startMockHub();
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      logs.push(String(msg ?? ""));
    });

    // 1. nous pty attention --node node-1 --status all --json
    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      hubUrl,
      "--token",
      "tok",
      "pty",
      "attention",
      "--node",
      "node-1",
      "--status",
      "all",
      "--json",
    ]);
    expect(requests[0]?.method).toBe("GET");
    expect(requests[0]?.url).toBe("/api/v1/terminal-attention?nodeId=node-1&status=all&limit=100");
    expect(JSON.parse(logs[0]!).items[0].id).toBe("ta_1");

    // 2. nous pty attention-reply ta_1 --text "yes" --json
    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      hubUrl,
      "--token",
      "tok",
      "pty",
      "attention-reply",
      "ta_1",
      "--text",
      "yes",
      "--json",
    ]);
    expect(requests[1]?.method).toBe("POST");
    expect(requests[1]?.url).toBe("/api/v1/terminal-attention/ta_1/reply");
    expect(requests[1]?.body).toEqual({ text: "yes", appendNewline: true });
    expect(JSON.parse(logs[1]!).item.status).toBe("replied");

    // 3. nous pty attention-dismiss ta_1 --json
    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      hubUrl,
      "--token",
      "tok",
      "pty",
      "attention-dismiss",
      "ta_1",
      "--json",
    ]);
    expect(requests[2]?.method).toBe("POST");
    expect(requests[2]?.url).toBe("/api/v1/terminal-attention/ta_1/dismiss");
    expect(JSON.parse(logs[2]!).item.status).toBe("dismissed");

    // 4. nous inbox --json displays pendingTerminalAttention cleanly
    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      hubUrl,
      "--token",
      "tok",
      "inbox",
      "--json",
    ]);
    expect(requests[3]?.method).toBe("GET");
    expect(requests[3]?.url).toBe("/api/v1/inbox");
    const inboxPayload = JSON.parse(logs[3]!);
    expect(inboxPayload.totalCount).toBe(1);
    expect(inboxPayload.pendingTerminalAttention).toHaveLength(1);
    expect(inboxPayload.pendingTerminalAttention[0].agentKind).toBe("claude");
  });
});
