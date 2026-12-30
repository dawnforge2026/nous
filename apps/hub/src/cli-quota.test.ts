import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";
import { resolveLatestReleaseLookupSpec } from "./services/cli-quota-service.js";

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
  providerQuota?: boolean;
  keyPair?: ReturnType<typeof generateEd25519KeyPair>;
  onRpc: (method: string, params: unknown) => unknown | Promise<unknown>;
}): Promise<MockNodeConnection> {
  const { publicKeyPem, privateKeyPem } = opts.keyPair ?? generateEd25519KeyPair();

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
                ...(opts.providerQuota ? { providerQuota: true } : {}),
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

  it("supports custom quota providers CRUD, secret redaction, hub-scoped mapped probe with TTL & stale-while-error, and node-scoped RPC forwarding", async () => {
    let now = 1_700_000_000_000;
    const tempDir = mkdtempSync(join(tmpdir(), "nous-hub-custom-quota-"));
    cleanupList.push(async () => {
      rmSync(tempDir, { recursive: true, force: true });
    });

    const secretToken = "hub-opaque-secret-token-xyz-9999";
    const tokenFile = join(tempDir, "router-secret.txt");
    writeFileSync(tokenFile, `${secretToken}\n`, { mode: 0o600 });

    let upstreamCalls = 0;
    let failUpstream = false;
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://credits.example.com/api/v1/credits") {
        upstreamCalls += 1;
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        expect(hdrs.Authorization).toBe(`Bearer ${secretToken}`);
        expect(hdrs["X-Org-Secret"]).toBe("org-secret-val-123");
        if (failUpstream) {
          return new Response(`Upstream error with ${secretToken}`, { status: 503 });
        }
        return new Response(
          JSON.stringify({
            plan: "Prepaid Credits",
            data: {
              total_credits: 483.87,
              total_usage: 0.09,
              currency: "USD",
              booster_balance: 50,
              booster_limit: 100,
            },
          }),
          { status: 200 },
        );
      }
      return new Response("Not Found", { status: 404 });
    });

    const hub = new HubServer({
      dbPath: ":memory:",
      port: 0,
      apiToken: "test-token",
      allowAutoEnroll: true,
      networkBoundary: "lan",
      customQuotaAllowedTokenDirs: [tempDir],
      cliQuotaFetch: mockFetch as unknown as typeof fetch,
      cliQuotaNow: () => now,
      quotaBackgroundRefreshIntervalMs: 0,
    });
    await hub.start();
    cleanupList.push(() => hub.stop());

    const nodeCustomRpcCalls: Array<Record<string, unknown>> = [];
    const node = await connectMockNode({
      wsUrl: hub.localWsNodeUrl,
      nodeId: "node-custom-1",
      name: "Workstation",
      onRpc: (method, params) => {
        if (method === "node.provider_quota") {
          const p = (params ?? {}) as Record<string, unknown>;
          nodeCustomRpcCalls.push(p);
          const customList = Array.isArray(p.customProviders)
            ? (p.customProviders as Array<{ id: string; displayName: string }>)
            : [];
          const readings: Array<Record<string, unknown>> = [];
          if (!p.provider || p.provider === "antigravity") {
            readings.push({
              nodeId: "node-custom-1",
              provider: "antigravity",
              displayName: "Antigravity",
              status: "ok",
              source: "official_cli",
              windows: [{ id: "g0", label: "5h", remainingPercent: 90, exhausted: false }],
              buckets: [],
              fetchedAt: now,
              stale: false,
            });
          }
          for (const c of customList) {
            if (!p.provider || p.provider === c.id) {
              readings.push({
                nodeId: "node-custom-1",
                scope: "node",
                provider: c.id,
                displayName: c.displayName,
                status: "ok",
                source: "custom_command",
                planType: "Local Pool",
                windows: [
                  {
                    id: "w0",
                    label: "Node Credits",
                    remainingAmount: 80,
                    limitAmount: 100,
                    remainingPercent: 80,
                    usedPercent: 20,
                    unit: "USD",
                    exhausted: false,
                  },
                ],
                buckets: [],
                fetchedAt: now,
                stale: false,
              });
            }
          }
          return { nodeId: "node-custom-1", checkedAt: now, readings };
        }
        throw new Error(`Unexpected RPC ${method}`);
      },
    });
    cleanupList.push(() => node.close());

    const headers = {
      Authorization: "Bearer test-token",
      "Content-Type": "application/json",
    };

    // 1. Rejects reserved ID and non-http URL
    const badProto = await fetch(`${hub.baseUrl}/api/v1/cli-quota/custom-providers`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        id: "bad-url",
        displayName: "Bad",
        kind: "http_json",
        url: "file:///etc/passwd",
      }),
    });
    expect(badProto.status).toBe(400);

    const reservedId = await fetch(`${hub.baseUrl}/api/v1/cli-quota/custom-providers`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        id: "claude",
        displayName: "Claude Clone",
        kind: "http_json",
        url: "https://credits.example.com/api/v1/credits",
      }),
    });
    expect(reservedId.status).toBe(400);

    // 2. Upsert Hub-scoped HTTP mapped provider with bearer_file + sensitive header
    const putHubRes = await fetch(`${hub.baseUrl}/api/v1/cli-quota/custom-providers`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        id: "router-pool",
        displayName: "Router Credit Pool",
        enabled: true,
        scope: "hub",
        kind: "http_json",
        url: "https://credits.example.com/api/v1/credits",
        method: "GET",
        headers: {
          "X-Org-Secret": "org-secret-val-123",
          "X-Team": "platform",
        },
        auth: {
          type: "bearer_file",
          tokenFilePath: tokenFile,
        },
        responseFormat: "mapped",
        fieldMap: {
          windowLabel: "Gateway Credits",
          limitAmount: "data.total_credits",
          usedAmount: "data.total_usage",
          currency: "data.currency",
          planType: "plan",
          extraUsageBalance: "data.booster_balance",
          extraUsageLimit: "data.booster_limit",
        },
      }),
    });
    expect(putHubRes.status).toBe(200);
    const putHubText = await putHubRes.text();
    // Raw secret values and raw full path MUST NEVER appear in REST payloads
    expect(putHubText).not.toContain(secretToken);
    expect(putHubText).not.toContain("org-secret-val-123");
    expect(putHubText).not.toContain(tempDir);

    const putHubJson = JSON.parse(putHubText) as {
      ok: boolean;
      provider: {
        id: string;
        headers: Record<string, string>;
        redactedHeaderNames: string[];
        auth: { type: string; hasTokenFile: boolean; tokenFilePathMasked: string };
      };
    };
    expect(putHubJson.provider.headers["X-Org-Secret"]).toBe("[REDACTED]");
    expect(putHubJson.provider.headers["X-Team"]).toBe("platform");
    expect(putHubJson.provider.redactedHeaderNames).toContain("X-Org-Secret");
    expect(putHubJson.provider.auth).toEqual({
      type: "bearer_file",
      hasTokenFile: true,
      tokenFilePathMasked: ".../router-secret.txt",
    });

    // 3. Re-upsert keeping "[REDACTED]" header & omitting tokenFilePath preserves stored secrets
    const patchHubRes = await fetch(`${hub.baseUrl}/api/v1/cli-quota/custom-providers/router-pool`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        id: "router-pool",
        displayName: "Router Credit Pool v2",
        enabled: true,
        scope: "hub",
        kind: "http_json",
        url: "https://credits.example.com/api/v1/credits",
        method: "GET",
        headers: {
          "X-Org-Secret": "[REDACTED]",
          "X-Team": "platform",
        },
        auth: {
          type: "bearer_file",
        },
        responseFormat: "mapped",
        fieldMap: {
          windowLabel: "Gateway Credits",
          limitAmount: "data.total_credits",
          usedAmount: "data.total_usage",
          currency: "data.currency",
          planType: "plan",
          extraUsageBalance: "data.booster_balance",
          extraUsageLimit: "data.booster_limit",
        },
      }),
    });
    expect(patchHubRes.status).toBe(200);

    // 4. Test endpoint probes live and populates monetary window + extraUsage
    const testRes = await fetch(`${hub.baseUrl}/api/v1/cli-quota/custom-providers/router-pool/test`, {
      method: "POST",
      headers,
    });
    expect(testRes.status).toBe(200);
    const testJson = (await testRes.json()) as {
      ok: boolean;
      reading: {
        nodeId: string;
        scope: string;
        source: string;
        status: string;
        windows: Array<{ remainingAmount: number; limitAmount: number; unit: string }>;
        extraUsage: { balance: number; limit: number; currency: string };
      };
    };
    expect(testJson.ok).toBe(true);
    expect(testJson.reading.nodeId).toBe("hub");
    expect(testJson.reading.scope).toBe("hub");
    expect(testJson.reading.source).toBe("custom_api");
    expect(testJson.reading.windows[0]).toMatchObject({
      remainingAmount: 483.78,
      limitAmount: 483.87,
      unit: "USD",
    });
    expect(testJson.reading.extraUsage).toMatchObject({
      balance: 50,
      limit: 100,
      currency: "USD",
    });
    expect(upstreamCalls).toBe(1);

    // 5. GET /api/v1/providers/quota reuses 5m fresh cache without hitting upstream again
    now += 60_000;
    const quota1 = await fetch(`${hub.baseUrl}/api/v1/providers/quota`, { headers });
    expect(quota1.status).toBe(200);
    const quota1Json = (await quota1.json()) as {
      readings: Array<{ provider: string; scope?: string; stale: boolean; windows: Array<{ remainingAmount?: number }> }>;
    };
    expect(upstreamCalls).toBe(1);
    const hubReading = quota1Json.readings.find((r) => r.provider === "router-pool");
    expect(hubReading?.scope).toBe("hub");
    expect(hubReading?.windows[0]?.remainingAmount).toBe(483.78);

    // 6. After 5m TTL, SWR returns cached stale reading immediately (<50ms) and triggers async revalidation;
    // when upstream fails in background, lastError scrubs secretToken while preserving stale valid snapshot.
    now += 6 * 60_000;
    failUpstream = true;
    const quota2 = await fetch(`${hub.baseUrl}/api/v1/providers/quota`, { headers });
    const quota2Text = await quota2.text();
    expect(quota2Text).not.toContain(secretToken);
    const quota2Json = JSON.parse(quota2Text) as {
      stale?: boolean;
      refreshing?: boolean;
      readings: Array<{ provider: string; stale: boolean; lastError?: string; windows: Array<{ remainingAmount?: number }> }>;
    };
    const staleHubImmediate = quota2Json.readings.find((r) => r.provider === "router-pool");
    expect(staleHubImmediate?.stale).toBe(true);
    expect(staleHubImmediate?.windows[0]?.remainingAmount).toBe(483.78);

    // Wait briefly for coalesced background revalidation to finish and verify secret scrubbing in lastError
    await new Promise((r) => setTimeout(r, 60));
    expect(upstreamCalls).toBe(2);
    const quota2After = await fetch(`${hub.baseUrl}/api/v1/providers/quota`, { headers });
    const quota2AfterText = await quota2After.text();
    expect(quota2AfterText).not.toContain(secretToken);
    const quota2AfterJson = JSON.parse(quota2AfterText) as {
      readings: Array<{ provider: string; stale: boolean; lastError?: string; windows: Array<{ remainingAmount?: number }> }>;
    };
    const staleHub = quota2AfterJson.readings.find((r) => r.provider === "router-pool");
    expect(staleHub?.stale).toBe(true);
    expect(staleHub?.windows[0]?.remainingAmount).toBe(483.78);
    expect(staleHub?.lastError).toContain("[REDACTED]");

    // 7. Upsert Node-scoped command custom provider & verify RPC forwarding + test + list + delete
    const putNodeRes = await fetch(`${hub.baseUrl}/api/v1/cli-quota/custom-providers`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        id: "node-local-pool",
        displayName: "Node Local Pool",
        enabled: true,
        scope: "node",
        nodeId: "node-custom-1",
        kind: "command",
        command: "/usr/local/bin/local-quota",
        args: ["--json"],
      }),
    });
    expect(putNodeRes.status).toBe(200);

    const testNodeRes = await fetch(
      `${hub.baseUrl}/api/v1/cli-quota/custom-providers/node-local-pool/test`,
      { method: "POST", headers },
    );
    expect(testNodeRes.status).toBe(200);
    const testNodeJson = (await testNodeRes.json()) as {
      ok: boolean;
      reading: { nodeId: string; scope: string; provider: string; source: string };
    };
    expect(testNodeJson.ok).toBe(true);
    expect(testNodeJson.reading).toMatchObject({
      nodeId: "node-custom-1",
      scope: "node",
      provider: "node-local-pool",
      source: "custom_command",
    });
    expect(
      nodeCustomRpcCalls.some(
        (p) =>
          p.provider === "node-local-pool" &&
          Array.isArray(p.customProviders) &&
          (p.customProviders as Array<{ id: string }>)[0]?.id === "node-local-pool",
      ),
    ).toBe(true);

    const listRes = await fetch(`${hub.baseUrl}/api/v1/cli-quota/custom-providers`, { headers });
    const listJson = (await listRes.json()) as { providers: Array<{ id: string }> };
    expect(listJson.providers.map((p) => p.id)).toEqual(["router-pool", "node-local-pool"]);

    const delRes = await fetch(`${hub.baseUrl}/api/v1/cli-quota/custom-providers/router-pool`, {
      method: "DELETE",
      headers,
    });
    expect(delRes.status).toBe(200);

    const listAfterDel = await (
      await fetch(`${hub.baseUrl}/api/v1/cli-quota/custom-providers`, { headers })
    ).json() as { providers: Array<{ id: string }> };
    expect(listAfterDel.providers.map((p) => p.id)).toEqual(["node-local-pool"]);
  });

  it("queries npm latest for @earendil-works/pi-coding-agent for embedded nous-pi-acp and standalone pi CLI entries", () => {
    const embeddedSpec = resolveLatestReleaseLookupSpec(
      {
        id: "nous-pi-acp",
        displayName: "Pi (Embedded SDK)",
        category: "acp_adapter",
        providerId: "pi-acp",
        installed: true,
        installedVersion: "1.12.0",
        latestVersion: null,
        status: "unknown",
        installSource: "acp_package",
        npmPackage: "@earendil-works/pi-coding-agent",
        writable: false,
        updatePlan: {
          runnable: false,
          command: "Upgrade Nous runtime",
          execArgs: [],
          note: "Embedded Pi SDK ships with Nous runtime.",
        },
        checkedAt: 1_700_000_000_000,
      },
      "linux",
      "x64",
    );
    expect(embeddedSpec).toEqual({
      url: "https://registry.npmjs.org/%40earendil-works%2Fpi-coding-agent/latest",
      parser: "npm_latest",
    });

    const standaloneSpec = resolveLatestReleaseLookupSpec(
      {
        id: "pi",
        displayName: "Pi CLI",
        category: "agent_cli",
        providerId: "pi-acp",
        installed: true,
        installedVersion: "1.12.0",
        latestVersion: null,
        status: "unknown",
        installSource: "npm_global",
        npmPackage: "@earendil-works/pi-coding-agent",
        writable: true,
        updatePlan: null,
        checkedAt: 1_700_000_000_000,
      },
      "darwin",
      "arm64",
    );
    expect(standaloneSpec).toEqual({
      url: "https://registry.npmjs.org/%40earendil-works%2Fpi-coding-agent/latest",
      parser: "npm_latest",
    });
  });

  it("flags unchanged outdated version after node.cli_update (ok: false) and refreshes cached CLI state on genuine upgrade", async () => {
    const now = 1_700_000_000_000;
    let currentCodexVersion = "0.126.0";
    let shouldActuallyUpgrade = false;
    let cliVersionsProbeCalls = 0;

    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("registry.npmjs.org/%40openai%2Fcodex/latest")) {
        return new Response(JSON.stringify({ version: "0.128.0" }), { status: 200 });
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

    const probedBinaryPath = "/home/dev/.nous/tools/node_modules/.bin/codex";
    const node = await connectMockNode({
      wsUrl: hub.localWsNodeUrl,
      nodeId: "node-managed-npm",
      platform: "linux",
      arch: "x64",
      onRpc: (method) => {
        if (method === "node.cli_versions") {
          cliVersionsProbeCalls += 1;
          return {
            platform: "linux",
            arch: "x64",
            status: "ok",
            checkedAt: now,
            cached: false,
            outdatedCount: 0,
            entries: [
              {
                id: "codex",
                displayName: "Codex CLI",
                category: "agent_cli",
                providerId: "codex-acp",
                installed: true,
                installedVersion: currentCodexVersion,
                latestVersion: null,
                status: "unknown",
                installSource: "npm_global",
                npmPackage: "@openai/codex",
                binaryPath: probedBinaryPath,
                realPath: "/home/dev/.nous/tools/node_modules/@openai/codex/bin/codex.js",
                writable: true,
                updatePlan: {
                  runnable: true,
                  command: "npm install --prefix /home/dev/.nous/tools --save @openai/codex@latest",
                  execCommand: "/usr/bin/npm",
                  execArgs: [
                    "install",
                    "--prefix",
                    "/home/dev/.nous/tools",
                    "--save",
                    "@openai/codex@latest",
                  ],
                },
                checkedAt: now,
              },
            ],
          };
        }
        if (method === "node.cli_update") {
          const prev = currentCodexVersion;
          if (shouldActuallyUpgrade) {
            currentCodexVersion = "0.128.0";
          }
          return {
            ok: true,
            cli: "codex",
            previousVersion: prev,
            newVersion: currentCodexVersion,
            verified: true,
            stdout: "changed 1 package",
            stderr: "",
            exitCode: 0,
            updatedAt: now,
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

    // Initial fleet check populates Hub's cached entry & latestVersion = 0.128.0
    const beforeFleet = (await (
      await fetch(`${hub.baseUrl}/api/v1/fleet/cli-versions`, { headers })
    ).json()) as {
      totalOutdated: number;
      nodes: Array<{ entries: Array<{ id: string; status: string; latestVersion: string | null }> }>;
    };
    expect(beforeFleet.totalOutdated).toBe(1);
    expect(beforeFleet.nodes[0]?.entries[0]?.status).toBe("outdated");
    expect(beforeFleet.nodes[0]?.entries[0]?.latestVersion).toBe("0.128.0");
    const probesBeforeUpdate = cliVersionsProbeCalls;

    // 1. Silent wrong-prefix no-op: exitCode 0 but version stays 0.126.0 (< 0.128.0) -> Hub flags ok: false (HTTP 422)
    const noopRes = await fetch(`${hub.baseUrl}/api/v1/nodes/node-managed-npm/cli-versions/update`, {
      method: "POST",
      headers,
      body: JSON.stringify({ cli: "codex" }),
    });
    expect(noopRes.status).toBe(422);
    const noopBody = (await noopRes.json()) as {
      ok: boolean;
      verified: boolean;
      previousVersion: string | null;
      newVersion: string | null;
      error: string | null;
    };
    expect(noopBody.ok).toBe(false);
    expect(noopBody.verified).toBe(false);
    expect(noopBody.previousVersion).toBe("0.126.0");
    expect(noopBody.newVersion).toBe("0.126.0");
    expect(noopBody.error).toContain(probedBinaryPath);
    expect(noopBody.error).toContain("v0.126.0");
    expect(noopBody.error).toContain("v0.128.0");
    expect(cliVersionsProbeCalls).toBeGreaterThan(probesBeforeUpdate);

    // 2. Genuine upgrade (0.126.0 -> 0.128.0) -> ok: true, refreshes node CLI cache, fleet immediately reports up_to_date
    shouldActuallyUpgrade = true;
    const upgradeRes = await fetch(`${hub.baseUrl}/api/v1/nodes/node-managed-npm/cli-versions/update`, {
      method: "POST",
      headers,
      body: JSON.stringify({ cli: "codex" }),
    });
    expect(upgradeRes.status).toBe(200);
    const upgradeBody = (await upgradeRes.json()) as {
      ok: boolean;
      verified: boolean;
      previousVersion: string | null;
      newVersion: string | null;
      error: string | null;
    };
    expect(upgradeBody.ok).toBe(true);
    expect(upgradeBody.verified).toBe(true);
    expect(upgradeBody.previousVersion).toBe("0.126.0");
    expect(upgradeBody.newVersion).toBe("0.128.0");
    expect(upgradeBody.error).toBeNull();

    const afterFleet = (await (
      await fetch(`${hub.baseUrl}/api/v1/fleet/cli-versions`, { headers })
    ).json()) as {
      totalOutdated: number;
      nodes: Array<{ entries: Array<{ id: string; status: string; installedVersion: string | null }> }>;
    };
    expect(afterFleet.totalOutdated).toBe(0);
    expect(afterFleet.nodes[0]?.entries[0]?.status).toBe("up_to_date");
    expect(afterFleet.nodes[0]?.entries[0]?.installedVersion).toBe("0.128.0");
  });

  it("persists sanitized quota in SQLite, serves <50ms SWR on restart, broadcasts update, and prewarms on node connect", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "nous-hub-swr-sqlite-"));
    cleanupList.push(async () => {
      rmSync(tempDir, { recursive: true, force: true });
    });
    const dbPath = join(tempDir, "hub.sqlite");
    const headers = { Authorization: "Bearer test-token", "Content-Type": "application/json" };
    const sharedResetMs = 1_798_761_600_000;
    const nodeSwrKeyPair = generateEd25519KeyPair();

    // 1. Hub #1: node connects and auto-prewarms quota into SQLite
    let now = 1_700_000_000_000;
    const hub1 = new HubServer({
      dbPath,
      port: 0,
      apiToken: "test-token",
      allowAutoEnroll: true,
      cliQuotaNow: () => now,
      quotaBackgroundRefreshIntervalMs: 0,
    });
    await hub1.start();

    let hub1Probes = 0;
    const node1 = await connectMockNode({
      wsUrl: hub1.localWsNodeUrl,
      nodeId: "node-swr",
      name: "SWR Workstation",
      providerQuota: true,
      keyPair: nodeSwrKeyPair,
      onRpc: (method) => {
        if (method === "node.provider_quota") {
          hub1Probes += 1;
          return {
            nodeId: "node-swr",
            checkedAt: now,
            readings: [
              {
                nodeId: "node-swr",
                provider: "codex",
                displayName: "Codex",
                status: "ok",
                source: "official_rpc",
                planType: "plus",
                windows: [
                  {
                    id: "primary_5h",
                    label: "5h Session",
                    windowMinutes: 300,
                    usedPercent: 20,
                    remainingPercent: 80,
                    resetsAtMs: sharedResetMs,
                    exhausted: false,
                  },
                ],
                buckets: [],
                fetchedAt: now,
                stale: false,
                accountFingerprint: "abcdef0123456789",
                credentialFingerprint: "secret-cred-fp-must-not-persist",
              },
            ],
          };
        }
        return {};
      },
    });

    // Wait briefly for non-blocking onNodeConnected prewarm to complete
    await new Promise((r) => setTimeout(r, 80));
    expect(hub1Probes).toBeGreaterThanOrEqual(1);

    // Verify SQLite row persisted cleanly with zero credentialFingerprint
    const dbRow = hub1.coreDb.db
      .prepare("SELECT reading_json FROM provider_quota_snapshots WHERE node_id = ? AND provider = ?")
      .get("node-swr", "codex") as { reading_json: string } | undefined;
    expect(dbRow?.reading_json).toBeTruthy();
    expect(dbRow?.reading_json).not.toContain("secret-cred-fp-must-not-persist");
    expect(dbRow?.reading_json).toContain("abcdef0123456789");

    await node1.close();
    await hub1.stop();

    // 2. Hub #2 restarts 10 minutes later (stale > 5m TTL) on same SQLite DB with a slow 400ms node probe
    now += 10 * 60_000;
    const hub2 = new HubServer({
      dbPath,
      port: 0,
      apiToken: "test-token",
      allowAutoEnroll: true,
      cliQuotaNow: () => now,
      quotaBackgroundRefreshIntervalMs: 0,
    });
    await hub2.start();
    cleanupList.push(() => hub2.stop());

    // Subscribe a /ws/ui client to observe provider_quota_updated broadcast
    const wsEvents: Array<Record<string, unknown>> = [];
    const uiWs = new WebSocket(`${hub2.baseUrl.replace(/^http/, "ws")}/ws/ui?token=test-token`);
    await new Promise<void>((resolve, reject) => {
      uiWs.on("message", (raw) => {
        try {
          wsEvents.push(JSON.parse(raw.toString("utf-8")) as Record<string, unknown>);
        } catch {
          // ignore
        }
      });
      uiWs.once("open", () => resolve());
      uiWs.once("error", reject);
    });
    cleanupList.push(
      () =>
        new Promise<void>((r) => {
          if (uiWs.readyState === WebSocket.CLOSED) return r();
          uiWs.once("close", () => r());
          uiWs.close();
        }),
    );

    let slowProbeStarted = false;
    let releaseSlowProbe!: () => void;
    const slowGate = new Promise<void>((r) => {
      releaseSlowProbe = r;
    });

    const node2 = await connectMockNode({
      wsUrl: hub2.localWsNodeUrl,
      nodeId: "node-swr",
      name: "SWR Workstation",
      providerQuota: true,
      keyPair: nodeSwrKeyPair,
      onRpc: async (method) => {
        if (method === "node.provider_quota") {
          slowProbeStarted = true;
          await slowGate;
          return {
            nodeId: "node-swr",
            checkedAt: now,
            readings: [
              {
                nodeId: "node-swr",
                provider: "codex",
                displayName: "Codex",
                status: "ok",
                source: "official_rpc",
                planType: "plus",
                windows: [
                  {
                    id: "primary_5h",
                    label: "5h Session",
                    windowMinutes: 300,
                    usedPercent: 35,
                    remainingPercent: 65,
                    resetsAtMs: sharedResetMs,
                    exhausted: false,
                  },
                ],
                buckets: [],
                fetchedAt: now,
                stale: false,
                accountFingerprint: "abcdef0123456789",
              },
            ],
          };
        }
        return {};
      },
    });
    cleanupList.push(() => node2.close());

    // GET /api/v1/providers/quota MUST return immediately (<50ms) with persisted stale snapshot & refreshing=true
    const t0 = performance.now();
    const swrRes = await fetch(`${hub2.baseUrl}/api/v1/providers/quota?provider=codex`, { headers });
    const elapsedMs = performance.now() - t0;
    expect(swrRes.status).toBe(200);
    expect(elapsedMs).toBeLessThan(50);

    const swrBody = (await swrRes.json()) as {
      refreshing: boolean;
      stale: boolean;
      readings: Array<{ provider: string; stale: boolean; windows: Array<{ remainingPercent: number }> }>;
    };
    expect(slowProbeStarted).toBe(true);
    expect(swrBody.refreshing).toBe(true);
    expect(swrBody.stale).toBe(true);
    expect(swrBody.readings.find((r) => r.provider === "codex")?.windows[0]?.remainingPercent).toBe(80);

    // Release slow background probe -> UI receives WS broadcast & next GET serves fresh 65%
    releaseSlowProbe();
    await new Promise((r) => setTimeout(r, 80));

    expect(
      wsEvents.some(
        (e) =>
          e.scope === "system" &&
          (e.event as { type?: string } | undefined)?.type === "provider_quota_updated",
      ),
    ).toBe(true);

    const freshRes = await fetch(`${hub2.baseUrl}/api/v1/providers/quota?provider=codex`, { headers });
    const freshBody = (await freshRes.json()) as {
      refreshing: boolean;
      stale: boolean;
      readings: Array<{ provider: string; stale: boolean; windows: Array<{ remainingPercent: number }> }>;
    };
    expect(freshBody.refreshing).toBe(false);
    expect(freshBody.stale).toBe(false);
    expect(freshBody.readings.find((r) => r.provider === "codex")?.windows[0]?.remainingPercent).toBe(65);
  });

  it("deduplicates 3-node same-account refreshes to 1 probe per cycle, fans out readings, exposes sharedNodeIds, and allows explicit per-node force probe", async () => {
    let now = 1_700_000_000_000;
    const hub = new HubServer({
      dbPath: ":memory:",
      port: 0,
      apiToken: "test-token",
      allowAutoEnroll: true,
      cliQuotaNow: () => now,
      quotaBackgroundRefreshIntervalMs: 0,
    });
    await hub.start();
    cleanupList.push(() => hub.stop());

    const sharedFp = "1122334455667788";
    const sharedResetMs = 1_798_761_600_000;
    let currentRemaining = 90;
    const probeCounts: Record<string, number> = {
      "node-fast": 0,
      "node-mid": 0,
      "node-slow": 0,
    };
    const probeDelaysMs: Record<string, number> = {
      "node-fast": 5,
      "node-mid": 25,
      "node-slow": 45,
    };

    const makeMockNode = (nodeId: string, name: string) =>
      connectMockNode({
        wsUrl: hub.localWsNodeUrl,
        nodeId,
        name,
        providerQuota: true,
        onRpc: async (method, params) => {
          if (method === "node.provider_quota") {
            const p = (params ?? {}) as { provider?: string };
            probeCounts[nodeId] = (probeCounts[nodeId] ?? 0) + 1;
            await new Promise((r) => setTimeout(r, probeDelaysMs[nodeId] ?? 10));
            const readings: Array<Record<string, unknown>> = [];
            if (!p.provider || p.provider === "antigravity") {
              readings.push({
                nodeId,
                provider: "antigravity",
                displayName: "Antigravity",
                status: "ok",
                source: "official_cli",
                planType: "Pro",
                windows: [],
                buckets: [
                  {
                    id: "gemini_pro",
                    name: "Gemini Pro",
                    remainingPercent: currentRemaining,
                    usedPercent: 100 - currentRemaining,
                    resetsAtMs: sharedResetMs,
                    exhausted: false,
                  },
                ],
                fetchedAt: now,
                stale: false,
                accountFingerprint: sharedFp,
              });
            }
            if (!p.provider || p.provider === "codex") {
              readings.push({
                nodeId,
                provider: "codex",
                displayName: "Codex",
                status: "ok",
                source: "official_rpc",
                planType: "plus",
                windows: [
                  {
                    id: "primary_5h",
                    label: "5h Session",
                    windowMinutes: 300,
                    remainingPercent: currentRemaining,
                    usedPercent: 100 - currentRemaining,
                    resetsAtMs: sharedResetMs,
                    exhausted: false,
                  },
                ],
                buckets: [],
                fetchedAt: now,
                stale: false,
                // Omit explicit accountFingerprint for codex to also verify Hub reset-window fallback!
              });
            }
            return { nodeId, checkedAt: now, readings };
          }
          return {};
        },
      });

    const nFast = await makeMockNode("node-fast", "Fast Mac");
    const nMid = await makeMockNode("node-mid", "Mid Linux");
    const nSlow = await makeMockNode("node-slow", "Slow Win");
    cleanupList.push(() => nFast.close(), () => nMid.close(), () => nSlow.close());

    // Wait for initial discovery prewarm across all 3 nodes to complete
    await new Promise((r) => setTimeout(r, 120));
    const headers = { Authorization: "Bearer test-token", "Content-Type": "application/json" };

    // Reset counts after initial discovery
    probeCounts["node-fast"] = 0;
    probeCounts["node-mid"] = 0;
    probeCounts["node-slow"] = 0;

    // Next refresh cycle (past 5m TTL): ONLY 1 probe (to fastest node `node-fast`) instead of 3!
    now += 6 * 60_000;
    currentRemaining = 72;
    const refreshRes = await fetch(`${hub.baseUrl}/api/v1/providers/quota/refresh`, {
      method: "POST",
      headers,
      body: JSON.stringify({ force: true }),
    });
    expect(refreshRes.status).toBe(200);
    const refreshBody = (await refreshRes.json()) as {
      readings: Array<{
        nodeId: string;
        provider: string;
        accountFingerprint?: string;
        sharedNodeIds?: string[];
        buckets: Array<{ remainingPercent: number }>;
        windows: Array<{ remainingPercent: number }>;
      }>;
    };

    const totalProbesInCycle =
      probeCounts["node-fast"]! + probeCounts["node-mid"]! + probeCounts["node-slow"]!;
    expect(totalProbesInCycle).toBe(1);
    expect(probeCounts["node-fast"]).toBe(1);
    expect(probeCounts["node-mid"]).toBe(0);
    expect(probeCounts["node-slow"]).toBe(0);

    // All 3 nodes received the fanned-out 72% reading AND expose non-sensitive sharedNodeIds
    for (const nid of ["node-fast", "node-mid", "node-slow"]) {
      const agy = refreshBody.readings.find((r) => r.nodeId === nid && r.provider === "antigravity");
      const codex = refreshBody.readings.find((r) => r.nodeId === nid && r.provider === "codex");
      const expectedSiblings = ["node-fast", "node-mid", "node-slow"].filter((x) => x !== nid).sort();
      expect(agy?.buckets[0]?.remainingPercent).toBe(72);
      expect(agy?.sharedNodeIds).toEqual(expectedSiblings);
      expect(codex?.windows[0]?.remainingPercent).toBe(72);
      expect(codex?.sharedNodeIds).toEqual(expectedSiblings);
    }

    // Explicit per-node force=true still probes that specific node directly
    currentRemaining = 68;
    const singleForceRes = await fetch(`${hub.baseUrl}/api/v1/providers/quota/refresh`, {
      method: "POST",
      headers,
      body: JSON.stringify({ nodeId: "node-slow", force: true }),
    });
    expect(singleForceRes.status).toBe(200);
    expect(probeCounts["node-slow"]).toBe(1);
  });
});
