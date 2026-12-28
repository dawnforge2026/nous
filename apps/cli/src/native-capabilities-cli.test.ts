import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCli } from "./index.js";

describe("CLI: session commands / mode / config-option / compact", () => {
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
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as AddressInfo;
    servers.push(() => new Promise<void>((r) => server.close(() => r())));
    return { baseUrl: `http://127.0.0.1:${addr.port}` };
  }

  it("executes `nous session commands/mode/config-option/compact --json` against Hub REST APIs", async () => {
    const requests: Array<{ method?: string; url?: string; body?: string }> = [];
    const { baseUrl } = await startMockHub((req, body, res) => {
      requests.push({ method: req.method, url: req.url, body });
      if (req.url === "/api/v1/sessions/sess_abc/native-capabilities") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            provider: "agy-acp",
            availableCommands: [{ name: "compact", tier: "workflow", action: "immediate" }],
            availableModes: [{ id: "plan", name: "Plan", semantic: "plan", requiresWritePermission: false }],
            currentModeId: "default",
            extraConfigOptions: [],
            supportsCompact: true,
            updatedAt: 1700000000000,
          }),
        );
        return;
      }
      if (req.url === "/api/v1/sessions/sess_abc/mode") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, currentModeId: "plan", appliedLive: true }));
        return;
      }
      if (req.url === "/api/v1/sessions/sess_abc/config-option") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, configId: "fast", value: "on", appliedLive: true }));
        return;
      }
      if (req.url === "/api/v1/sessions/sess_abc/compact") {
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ sessionId: "sess_abc", runId: "run_cmp_1", turnIndex: 3, generation: 1 }));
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
      ["--hub", baseUrl, "--token", "tok", "--json", "session", "commands", "sess_abc"],
      { from: "user" },
    );
    await buildCli().parseAsync(
      ["--hub", baseUrl, "--token", "tok", "--json", "session", "mode", "sess_abc", "plan"],
      { from: "user" },
    );
    await buildCli().parseAsync(
      ["--hub", baseUrl, "--token", "tok", "--json", "session", "config-option", "sess_abc", "fast", "on"],
      { from: "user" },
    );
    await buildCli().parseAsync(
      ["--hub", baseUrl, "--token", "tok", "--json", "session", "compact", "sess_abc"],
      { from: "user" },
    );

    expect(requests[0]).toEqual({
      method: "GET",
      url: "/api/v1/sessions/sess_abc/native-capabilities",
      body: "",
    });
    expect(requests[1]).toEqual({
      method: "POST",
      url: "/api/v1/sessions/sess_abc/mode",
      body: JSON.stringify({ modeId: "plan" }),
    });
    expect(requests[2]).toEqual({
      method: "POST",
      url: "/api/v1/sessions/sess_abc/config-option",
      body: JSON.stringify({ configId: "fast", value: "on" }),
    });
    expect(requests[3]?.method).toBe("POST");
    expect(requests[3]?.url).toBe("/api/v1/sessions/sess_abc/compact");

    expect(JSON.parse(outputs[0]!).supportsCompact).toBe(true);
    expect(JSON.parse(outputs[1]!).currentModeId).toBe("plan");
    expect(JSON.parse(outputs[2]!).configId).toBe("fast");
    expect(JSON.parse(outputs[3]!).runId).toBe("run_cmp_1");
  });
});
