import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "@nous/hub";
import { NodeAgent } from "./node-agent.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("NodeAgent <-> Hub E2E: CLI versions, safe update & provider quota RPCs", () => {
  it("serves GET /api/v1/fleet/cli-versions, POST /cli-versions/update, and GET /api/v1/providers/quota over live WS RPC", async () => {
    const dir = join(tmpdir(), `nous-cli-quota-e2e-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    const hub = new HubServer({
      dbPath: ":memory:",
      port: 0,
      apiToken: "e2e-token",
      allowAutoEnroll: true,
      quotaBackgroundRefreshIntervalMs: 0,
      cliQuotaFetch: (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("manifests/")) {
          return new Response(JSON.stringify({ version: "1.5.25" }), { status: 200 });
        }
        return new Response("Not Found", { status: 404 });
      }) as typeof fetch,
    });
    await hub.start();
    cleanups.push(() => hub.stop());

    let agyVer = "1.5.22";
    const node = new NodeAgent({
      nodeId: "node-e2e-cli",
      name: "E2E Node",
      hubWsUrl: hub.localWsNodeUrl,
      keyDir: join(dir, "keys"),
      allowedRoots: [dir],
      herdrStatusWatcherOptions: { enabled: false },
      cliVersionsOptions: {
        platform: "darwin",
        arch: "arm64",
        lookupExecutable: (name) => (name === "agy" ? "/home/dev/.local/bin/agy" : null),
        resolveRealPath: (p) => p,
        statFile: () => ({ mtimeMs: agyVer === "1.5.22" ? 100 : 200, size: 1234 }),
        checkWritable: () => true,
        readNpmPackage: () => null,
        execCli: async (_bin, args) => {
          if (args[0] === "--version") {
            return { stdout: `agy ${agyVer}\n`, stderr: "", exitCode: 0 };
          }
          if (args[0] === "update") {
            agyVer = "1.5.25";
            return { stdout: "Updated to 1.5.25\n", stderr: "", exitCode: 0 };
          }
          return { stdout: "", stderr: "", exitCode: 0 };
        },
      },
      providerQuotaOptions: {
        lookupExecutable: (name) => (name === "agy" ? "/home/dev/.local/bin/agy" : null),
        execCli: async (_bin, args) => {
          if (args[0] === "--version") {
            return { stdout: `agy ${agyVer}\n`, stderr: "", exitCode: 0 };
          }
          return {
            stdout: JSON.stringify({
              command: {
                data: {
                  plan: "Pro",
                  groups: [
                    {
                      name: "Standard",
                      buckets: [
                        {
                          id: "claude",
                          name: "Claude Sonnet",
                          window: "5h",
                          remaining_fraction: 0.85,
                          reset_time: "2026-12-28T23:00:00Z",
                        },
                      ],
                    },
                  ],
                },
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        },
      },
    });
    await node.start(10_000);
    cleanups.push(() => node.stop());

    const headers = {
      Authorization: "Bearer e2e-token",
      "Content-Type": "application/json",
    };

    const fleetRes = await fetch(`${hub.baseUrl}/api/v1/fleet/cli-versions`, { headers });
    expect(fleetRes.status).toBe(200);
    const fleet = (await fleetRes.json()) as {
      totalOutdated: number;
      nodes: Array<{ nodeId: string; entries: Array<{ id: string; status: string; installedVersion: string }> }>;
    };
    expect(fleet.totalOutdated).toBe(1);
    expect(fleet.nodes[0]?.entries.find((e) => e.id === "agy")?.status).toBe("outdated");

    const updRes = await fetch(`${hub.baseUrl}/api/v1/nodes/node-e2e-cli/cli-versions/update`, {
      method: "POST",
      headers,
      body: JSON.stringify({ cli: "agy" }),
    });
    expect(updRes.status).toBe(200);
    const upd = (await updRes.json()) as {
      ok: boolean;
      previousVersion: string;
      newVersion: string;
      verified: boolean;
    };
    expect(upd).toMatchObject({
      ok: true,
      previousVersion: "1.5.22",
      newVersion: "1.5.25",
      verified: true,
    });

    const quotaRes = await fetch(`${hub.baseUrl}/api/v1/providers/quota`, { headers });
    expect(quotaRes.status).toBe(200);
    const quota = (await quotaRes.json()) as {
      policy: { claudeOAuthManualCheckEnabled: boolean };
      readings: Array<{
        provider: string;
        status: string;
        source: string;
        buckets: Array<{ remainingPercent: number }>;
      }>;
    };
    expect(quota.policy.claudeOAuthManualCheckEnabled).toBe(false);
    const agyReading = quota.readings.find((r) => r.provider === "antigravity");
    expect(agyReading?.status).toBe("ok");
    expect(agyReading?.source).toBe("official_cli");
    expect(agyReading?.buckets[0]?.remainingPercent).toBe(85);
    const claudeReading = quota.readings.find((r) => r.provider === "claude");
    expect(claudeReading?.status).toBe("passive_waiting");
    expect(claudeReading?.source).toBe("passive_session");

    // Node-scoped custom command provider over live Hub <-> NodeAgent WS RPC
    const putCustomRes = await fetch(`${hub.baseUrl}/api/v1/cli-quota/custom-providers`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        id: "node-script-pool",
        displayName: "Node Script Credit Pool",
        enabled: true,
        scope: "node",
        nodeId: "node-e2e-cli",
        kind: "command",
        command: process.execPath,
        args: [
          "-e",
          `console.log(JSON.stringify({ planType: "Node Pool", currency: "USD", windows: [{ label: "Credits", remainingAmount: 120.5, limitAmount: 200 }], extraUsage: { available: true, balance: 10, limit: 50, currency: "USD" } }))`,
        ],
      }),
    });
    expect(putCustomRes.status).toBe(200);

    const testCustomRes = await fetch(
      `${hub.baseUrl}/api/v1/cli-quota/custom-providers/node-script-pool/test`,
      { method: "POST", headers },
    );
    expect(testCustomRes.status).toBe(200);
    const testCustomJson = (await testCustomRes.json()) as {
      ok: boolean;
      reading: {
        provider: string;
        scope: string;
        source: string;
        status: string;
        windows: Array<{ remainingAmount: number; limitAmount: number; unit: string }>;
        extraUsage: { balance: number; limit: number; currency: string };
      };
    };
    expect(testCustomJson.ok).toBe(true);
    expect(testCustomJson.reading).toMatchObject({
      provider: "node-script-pool",
      scope: "node",
      source: "custom_command",
      status: "ok",
    });
    expect(testCustomJson.reading.windows[0]).toMatchObject({
      remainingAmount: 120.5,
      limitAmount: 200,
      unit: "USD",
    });
    expect(testCustomJson.reading.extraUsage).toMatchObject({
      balance: 10,
      limit: 50,
      currency: "USD",
    });
  });
});
