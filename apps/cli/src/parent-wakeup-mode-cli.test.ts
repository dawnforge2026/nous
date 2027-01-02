import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCli } from "./index.js";

describe("CLI session --parent-wakeup-mode flag", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("forwards --parent-wakeup-mode on session create and session update", async () => {
    const requests: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      requests.push({ url, method, body });
      return new Response(JSON.stringify({ session: { id: "sess_1", parentWakeupMode: body.parentWakeupMode ?? "delegated_only" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      "http://127.0.0.1:8787",
      "--token",
      "tok",
      "--json",
      "session",
      "create",
      "--bot",
      "dev",
      "--parent-wakeup-mode",
      "muted",
    ]);

    await buildCli().parseAsync([
      "node",
      "nous",
      "--hub",
      "http://127.0.0.1:8787",
      "--token",
      "tok",
      "--json",
      "session",
      "update",
      "sess_1",
      "--parent-wakeup-mode",
      "always",
    ]);

    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({
      method: "POST",
      body: expect.objectContaining({ botId: "dev", parentWakeupMode: "muted" }),
    });
    expect(requests[1]).toMatchObject({
      method: "PATCH",
      body: expect.objectContaining({ parentWakeupMode: "always" }),
    });
    expect(logSpy).toHaveBeenCalled();
  });

  it("rejects invalid --parent-wakeup-mode values with CLI_USAGE_ERROR", async () => {
    await expect(
      buildCli().parseAsync([
        "node",
        "nous",
        "--hub",
        "http://127.0.0.1:8787",
        "--token",
        "tok",
        "--json",
        "session",
        "update",
        "sess_1",
        "--parent-wakeup-mode",
        "invalid_mode",
      ]),
    ).rejects.toThrow(/Invalid --parent-wakeup-mode/);
  });
});
