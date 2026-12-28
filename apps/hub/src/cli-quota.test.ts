import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";

interface MockNodeConnection {
  ws: WebSocket;
  nodeId: string;
  close: () => Promise<void>;
}

async function connectMockNode(opts: {
  wsUrl: string;
  nodeId: string;
  name?: string;
  platform?: "darwin" | "linux" | "win32";
  arch?: "arm64" | "x64";
  onRpc: (method: string, params: unknown) => unknown | Promise<unknown>;
}): Promise<MockNodeConnection> {
  const { publicKeyPem, privateKeyPem } = generateEd25519KeyPair();

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(opts.wsUrl);
    let registered = false;

    ws.on("message", async (raw) => {
      const frame = JSON.parse(raw.toString()) as {
        id?: string | number;
        method?: string;
        params?: Record<string, unknown>;
        result?: unknown;
      };

      if (frame.method === "node.challenge") {
        const nonce = String(frame.params?.nonce ?? "");
        const sig = signChallenge(nonce, opts.nodeId, privateKeyPem);
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "reg-1",
            method: "node.register",
            params: {
              nodeId: opts.nodeId,
              name: opts.name ?? opts.nodeId,
              platform: opts.platform ?? "darwin",
              arch: opts.arch ?? "arm64",
              publicKey: publicKeyPem,
              capabilities: {
                acpProviders: ["agy-acp", "claude-acp", "codex-acp"],
                osSandbox: "none",
                cow: "none",
                herdrCore: true,
                agentBrowser: false,
              },
              allowedRoots: ["/tmp"],
              readOnlyRoots: [],
              activeRuns: [],
              challengeSignature: sig,
            },
          }),
        );
        return;
      }

      if (frame.id === "reg-1" && !registered) {
        registered = true;
        resolve({
          ws,
          nodeId: opts.nodeId,
          close: () =>
            new Promise<void>((r) => {
              if (ws.readyState === WebSocket.CLOSED) return r();
              ws.once("close", () => r());
              ws.terminate();
            }),
        });
        return;
      }

      if (frame.method && frame.id !== undefined) {
        try {
          const result = await opts.onRpc(frame.method, frame.params);
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }));
        } catch (err) {
          const e = err as { code?: number; message?: string };
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: frame.id,
              error: { code: e.code ?? -32000, message: e.message ?? String(err) },
            }),
          );
        }
      }
    });

    ws.on("error", reject);
    ws.on("close", (code, reason) => {
      if (!registered) {
        reject(new Error(`Mock node WS closed before registration: ${code} ${reason.toString()}`));
      }
    });
  });
}

const cleanupList: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanupList.length > 0) {
    const fn = cleanupList.pop()!;
    await fn();
  }
});

describe("Hub CLI Version Audit & Account-Safe Provider Quota", () => {
  it("caches public release lookups for 15m, handles offline lookup errors & older nodes gracefully", async () => {
    let now = 1_700_000_000_000;
    const fetchCalls: string[] = [];
    let failExternalFetch = false;

    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      fetchCalls.push(url);
      if (failExternalFetch) {
        throw new Error("ENOTFOUND offline");
      }
      if (url.includes("manifests/darwin_arm64.json")) {
        return new Response(JSON.stringify({ version: "1.5.25" }), { status: 200 });
      }
      if (url.includes("formulae.brew.sh/api/cask/claude-code.json")) {
        return new Response(JSON.stringify({ version: "2.1.0" }), { status: 200 });
      }
      if (url.includes("api.github.com/repos/openai/codex/releases/latest")) {
        return new Response(JSON.stringify({ tag_name: "rust-v0.128.0" }), { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    });

    const hub = new HubServer({
      dbPath: ":memory:",
      port: 0,
      apiToken: "test-token",
      allowAutoEnroll: true,
      cliQuotaFetch: mockFetch as unknown as typeof fetch,
      cliQuotaNow: () => now,
      quotaBackgroundRefreshIntervalMs: 0,
    });
    await hub.start();
    cleanupList.push(() => hub.stop());

    const nodeModern = await connectMockNode({
      wsUrl: hub.localWsNodeUrl,
      nodeId: "node-modern",
      platform: "darwin",
      arch: "arm64",
      onRpc: (method) => {
        if (method === "node.cli_versions") {
          return {
            platform: "darwin",
            arch: "arm64",
            status: "ok",
            checkedAt: now,
            cached: false,
            outdatedCount: 0,
            entries: [
              {
                id: "agy",
                displayName: "Antigravity CLI",
                category: "agent_cli",
                providerId: "agy-acp",
                installed: true,
                installedVersion: "1.5.22",
                latestVersion: null,
                status: "unknown",
                installSource: "native",
                writable: true,
                updatePlan: {
                  runnable: true,
                  command: "agy update",
                  execCommand: "/usr/local/bin/agy",
                  execArgs: ["update"],
                },
                checkedAt: now,
              },
              {
                id: "claude",
                displayName: "Claude Code",
                category: "agent_cli",
                providerId: "claude-acp",
                installed: true,
                installedVersion: "2.1.0",
                latestVersion: null,
                status: "unknown",
                installSource: "homebrew_cask",
                caskName: "claude-code",
                writable: false,
                updatePlan: {
                  runnable: false,
                  command: "brew upgrade --cask claude-code",
                  execArgs: [],
                },
                checkedAt: now,
              },
              {
                id: "codex",
                displayName: "Codex CLI",
                category: "agent_cli",
                providerId: "codex-acp",
                installed: true,
                installedVersion: "0.126.0",
                latestVersion: null,
                status: "unknown",
                installSource: "native",
                writable: true,
                updatePlan: {
                  runnable: true,
                  command: "codex update",
                  execCommand: "/usr/local/bin/codex",
                  execArgs: ["update"],
                },
                checkedAt: now,
              },
            ],
          };
        }
        throw Object.assign(new Error(`Unknown RPC method: ${method}`), { code: -32601 });
      },
    });
    cleanupList.push(() => nodeModern.close());

    const nodeLegacy = await connectMockNode({
      wsUrl: hub.localWsNodeUrl,
      nodeId: "node-legacy",
      platform: "linux",
      arch: "x64",
      onRpc: (method) => {
        throw Object.assign(new Error(`Unknown RPC method: ${method}`), { code: -32601 });
      },
    });
    cleanupList.push(() => nodeLegacy.close());

    const headers = { Authorization: "Bearer test-token" };
    const r1 = await fetch(`${hub.baseUrl}/api/v1/fleet/cli-versions`, { headers });
    expect(r1.status).toBe(200);
    const body1 = (await r1.json()) as {
      totalOutdated: number;
      nodes: Array<{
        nodeId: string;
        status: string;
        outdatedCount: number;
        entries: Array<{ id: string; status: string; latestVersion: string | null }>;
      }>;
    };
    expect(body1.totalOutdated).toBe(2); // agy + codex outdated, claude up_to_date
    const modern = body1.nodes.find((n) => n.nodeId === "node-modern");
    expect(modern?.status).toBe("ok");
    expect(modern?.entries.find((e) => e.id === "agy")?.status).toBe("outdated");
    expect(modern?.entries.find((e) => e.id === "claude")?.status).toBe("up_to_date");
    expect(modern?.entries.find((e) => e.id === "codex")?.latestVersion).toBe("0.128.0");
    const legacy = body1.nodes.find((n) => n.nodeId === "node-legacy");
    expect(legacy?.status).toBe("unsupported_by_node");
    expect(fetchCalls).toHaveLength(3);

    // Second call within 15m TTL hits Hub release cache -> 0 new external fetches
    now += 5 * 60_000;
    const r2 = await fetch(`${hub.baseUrl}/api/v1/fleet/cli-versions`, { headers });
    expect(r2.status).toBe(200);
    expect(fetchCalls).toHaveLength(3);

    // Offline graceful degradation when cache expires and external network fails
    now += 16 * 60_000;
    failExternalFetch = true;
    const r3 = await fetch(`${hub.baseUrl}/api/v1/fleet/cli-versions?refresh=1`, { headers });
    expect(r3.status).toBe(200);
    const body3 = (await r3.json()) as {
      nodes: Array<{ nodeId: string; entries: Array<{ id: string; lookupError: string | null }> }>;
    };
    expect(
      body3.nodes.find((n) => n.nodeId === "node-modern")?.entries.find((e) => e.id === "agy")
        ?.lookupError,
    ).toBeTruthy();
  });

  it("enforces 409 PROVIDER_BUSY guard on POST /api/v1/nodes/:nodeId/cli-versions/update", async () => {
    const hub = new HubServer({
      dbPath: ":memory:",
      port: 0,
      apiToken: "test-token",
      allowAutoEnroll: true,
      quotaBackgroundRefreshIntervalMs: 0,
    });
    await hub.start();
    cleanupList.push(() => hub.stop());

    let updateRpcCount = 0;
    const node = await connectMockNode({
      wsUrl: hub.localWsNodeUrl,
      nodeId: "node-1",
      onRpc: (method) => {
        if (method === "node.cli_update") {
          updateRpcCount += 1;
          return {
            ok: true,
            cli: "agy",
            previousVersion: "1.5.20",
            newVersion: "1.5.25",
            verified: true,
            stdout: "updated",
            stderr: "",
            updatedAt: Date.now(),
          };
        }
        return {};
      },
    });
    cleanupList.push(() => node.close());

    // Create a running session for agy-acp on node-1
    const bot = hub.orchestrator.createBot({
      id: "bot-agy",
      name: "Agy Bot",
      defaultNodeId: "node-1",
      defaultProvider: "agy-acp",
      defaultModel: "default",
      homeDir: "/tmp",
    });
    const sess = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId: "node-1",
      provider: "agy-acp",
      model: "default",
    });
    hub.coreDb.db.prepare("UPDATE sessions SET status = 'running' WHERE id = ?").run(sess.id);

    const headers = {
      Authorization: "Bearer test-token",
      "Content-Type": "application/json",
    };

    const busyRes = await fetch(`${hub.baseUrl}/api/v1/nodes/node-1/cli-versions/update`, {
      method: "POST",
      headers,
      body: JSON.stringify({ cli: "agy" }),
    });
    expect(busyRes.status).toBe(409);
    const busyBody = (await busyRes.json()) as { error: string };
    expect(busyBody.error).toBe("PROVIDER_BUSY");
    expect(updateRpcCount).toBe(0);

    // Explicit forceIfBusy=true bypasses busy guard
    const okRes = await fetch(`${hub.baseUrl}/api/v1/nodes/node-1/cli-versions/update`, {
      method: "POST",
      headers,
      body: JSON.stringify({ cli: "agy", forceIfBusy: true }),
    });
    expect(okRes.status).toBe(200);
    expect(updateRpcCount).toBe(1);
  });

  it("ingests passive ACP quota_status, blocks Claude manual OAuth by default, and enforces 429 backoff + 401/403 circuit breaker", async () => {
    let now = 1_700_000_000_000;
    const hub = new HubServer({
      dbPath: ":memory:",
      port: 0,
      apiToken: "test-token",
      allowAutoEnroll: true,
      cliQuotaNow: () => now,
      cliQuotaJitter: () => 0, // deterministic 0% jitter
      quotaBackgroundRefreshIntervalMs: 0,
    });
    await hub.start();
    cleanupList.push(() => hub.stop());

    let claudeRpcCalls = 0;
    let claudeNextResponse: Record<string, unknown> = {
      status: "ok",
      source: "manual_oauth",
      windows: [{ id: "primary_5h", label: "5h Session", usedPercent: 20, remainingPercent: 80 }],
      buckets: [],
      httpStatus: 200,
      credentialFingerprint: "fp-v1",
    };

    const node = await connectMockNode({
      wsUrl: hub.localWsNodeUrl,
      nodeId: "node-1",
      onRpc: (method, params) => {
        if (method === "node.provider_quota") {
          const p = (params ?? {}) as {
            provider?: string;
            allowManualClaudeOAuth?: boolean;
            skipIfCredentialFingerprintMatches?: string;
          };
          if (p.provider === "claude") {
            claudeRpcCalls += 1;
            if (
              p.skipIfCredentialFingerprintMatches &&
              p.skipIfCredentialFingerprintMatches === claudeNextResponse.credentialFingerprint
            ) {
              return {
                nodeId: "node-1",
                checkedAt: now,
                readings: [
                  {
                    nodeId: "node-1",
                    provider: "claude",
                    displayName: "Claude",
                    status: "auth_error",
                    source: "manual_oauth",
                    reason: "circuit_open_auth",
                    windows: [],
                    buckets: [],
                    fetchedAt: now,
                    credentialFingerprint: p.skipIfCredentialFingerprintMatches,
                  },
                ],
              };
            }
            return {
              nodeId: "node-1",
              checkedAt: now,
              readings: [
                {
                  nodeId: "node-1",
                  provider: "claude",
                  displayName: "Claude",
                  fetchedAt: now,
                  ...claudeNextResponse,
                },
              ],
            };
          }
          return {
            nodeId: "node-1",
            checkedAt: now,
            readings: [
              {
                nodeId: "node-1",
                provider: "antigravity",
                displayName: "Antigravity",
                status: "ok",
                source: "official_cli",
                windows: [],
                buckets: [
                  { id: "b1", name: "Gemini Pro", remainingPercent: 90, usedPercent: 10 },
                ],
                fetchedAt: now,
              },
            ],
          };
        }
        return {};
      },
    });
    cleanupList.push(() => node.close());

    const headers = {
      Authorization: "Bearer test-token",
      "Content-Type": "application/json",
    };

    // 1. Default policy has claudeOAuthManualCheckEnabled = false; Claude refresh is blocked with 403
    const blocked = await fetch(`${hub.baseUrl}/api/v1/providers/quota/refresh`, {
      method: "POST",
      headers,
      body: JSON.stringify({ nodeId: "node-1", provider: "claude" }),
    });
    expect(blocked.status).toBe(403);
    expect(claudeRpcCalls).toBe(0);

    // 2. Passive ACP quota_status ingestion populates Claude quota with zero HTTP calls
    const bot = hub.orchestrator.createBot({
      id: "bot-claude",
      name: "Claude Bot",
      defaultNodeId: "node-1",
      defaultProvider: "claude-acp",
      defaultModel: "claude-sonnet",
      homeDir: "/tmp",
    });
    const sess = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId: "node-1",
      provider: "claude-acp",
      model: "claude-sonnet",
    });
    // Push passive ACP quota_status via WS session.event
    node.ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session.event",
        params: {
          sessionId: sess.id,
          runId: "run-passive-1",
          generation: 1,
          seq: 1,
          event: {
            type: "acp_extension",
            kind: "quota_status",
            method: "quota/status_update",
            provider: "claude-acp",
            status: "ok",
            summary: "Quota 75/100",
            quotaRemaining: 75,
            quotaLimit: 100,
            quotaResetAt: "2026-12-28T20:00:00Z",
            timestamp: now,
          },
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 80));

    const passiveRes = await fetch(`${hub.baseUrl}/api/v1/providers/quota?provider=claude`, {
      headers,
    });
    expect(passiveRes.status).toBe(200);
    const passiveBody = (await passiveRes.json()) as {
      policy: { claudeOAuthManualCheckEnabled: boolean };
      readings: Array<{
        provider: string;
        source: string;
        status: string;
        windows: Array<{ remainingPercent: number }>;
      }>;
    };
    expect(passiveBody.policy.claudeOAuthManualCheckEnabled).toBe(false);
    expect(passiveBody.readings[0]?.source).toBe("passive_session");
    expect(passiveBody.readings[0]?.windows[0]?.remainingPercent).toBe(75);
    expect(claudeRpcCalls).toBe(0);

    // 3. Opt-in enable via PATCH /api/v1/settings/provider-quota
    const patchRes = await fetch(`${hub.baseUrl}/api/v1/settings/provider-quota`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ claudeOAuthManualCheckEnabled: true }),
    });
    expect(patchRes.status).toBe(200);

    // First manual refresh succeeds
    const manual1 = await fetch(`${hub.baseUrl}/api/v1/providers/quota/refresh`, {
      method: "POST",
      headers,
      body: JSON.stringify({ nodeId: "node-1", provider: "claude" }),
    });
    expect(manual1.status).toBe(200);
    expect(claudeRpcCalls).toBe(1);

    // Within 60s minimum guard -> coalesced/cached without hitting node again
    now += 30_000;
    await fetch(`${hub.baseUrl}/api/v1/providers/quota/refresh`, {
      method: "POST",
      headers,
      body: JSON.stringify({ nodeId: "node-1", provider: "claude" }),
    });
    expect(claudeRpcCalls).toBe(1);

    // 4. Simulate HTTP 429 -> 5m exponential backoff + stale-while-error preservation
    now += 61_000;
    claudeNextResponse = {
      status: "rate_limited",
      source: "manual_oauth",
      reason: "rate_limited",
      httpStatus: 429,
      lastError: "HTTP 429",
      windows: [],
      buckets: [],
      credentialFingerprint: "fp-v1",
    };
    const rl1 = await fetch(`${hub.baseUrl}/api/v1/providers/quota/refresh`, {
      method: "POST",
      headers,
      body: JSON.stringify({ nodeId: "node-1", provider: "claude" }),
    });
    const rlBody1 = (await rl1.json()) as {
      readings: Array<{ stale: boolean; cooldownUntilMs: number | null; status: string }>;
    };
    expect(claudeRpcCalls).toBe(2);
    expect(rlBody1.readings[0]?.stale).toBe(true); // Preserves last valid snapshot while rate limited
    expect(rlBody1.readings[0]?.cooldownUntilMs).toBe(now + 5 * 60_000);

    // Click during 5m cooldown does NOT hit node!
    now += 2 * 60_000;
    await fetch(`${hub.baseUrl}/api/v1/providers/quota/refresh`, {
      method: "POST",
      headers,
      body: JSON.stringify({ nodeId: "node-1", provider: "claude" }),
    });
    expect(claudeRpcCalls).toBe(2);

    // Second 429 after cooldown expires -> escalates to 15m backoff
    now += 4 * 60_000;
    const rl2 = await fetch(`${hub.baseUrl}/api/v1/providers/quota/refresh`, {
      method: "POST",
      headers,
      body: JSON.stringify({ nodeId: "node-1", provider: "claude" }),
    });
    const rlBody2 = (await rl2.json()) as {
      readings: Array<{ cooldownUntilMs: number | null }>;
    };
    expect(claudeRpcCalls).toBe(3);
    expect(rlBody2.readings[0]?.cooldownUntilMs).toBe(now + 15 * 60_000);

    // 5. Simulate HTTP 401 -> immediate circuit-open hold until credential fingerprint changes
    now += 16 * 60_000;
    claudeNextResponse = {
      status: "auth_error",
      source: "manual_oauth",
      reason: "circuit_open_auth",
      httpStatus: 401,
      lastError: "HTTP 401",
      windows: [],
      buckets: [],
      credentialFingerprint: "fp-v1",
    };
    const authRes = await fetch(`${hub.baseUrl}/api/v1/providers/quota/refresh`, {
      method: "POST",
      headers,
      body: JSON.stringify({ nodeId: "node-1", provider: "claude" }),
    });
    const authBody = (await authRes.json()) as {
      readings: Array<{ status: string; reason: string }>;
    };
    expect(authBody.readings[0]?.status).toBe("auth_error");
    expect(authBody.readings[0]?.reason).toBe("circuit_open_auth");

    // Credential changes to fp-v2 -> circuit closes automatically on next manual click
    claudeNextResponse = {
      status: "ok",
      source: "manual_oauth",
      windows: [{ id: "primary_5h", label: "5h Session", usedPercent: 10, remainingPercent: 90 }],
      buckets: [],
      httpStatus: 200,
      credentialFingerprint: "fp-v2",
    };
    const recovered = await fetch(`${hub.baseUrl}/api/v1/providers/quota/refresh`, {
      method: "POST",
      headers,
      body: JSON.stringify({ nodeId: "node-1", provider: "claude" }),
    });
    const recBody = (await recovered.json()) as {
      readings: Array<{ status: string; windows: Array<{ remainingPercent: number }> }>;
    };
    expect(recBody.readings[0]?.status).toBe("ok");
    expect(recBody.readings[0]?.windows[0]?.remainingPercent).toBe(90);
  });
});
