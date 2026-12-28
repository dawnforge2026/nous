import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import type { NodeCapabilities } from "@nous/protocol";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";

const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

describe("Hub Node Diagnostics: memoryTotalMb, readOnlyRoots & remote POST /api/v1/nodes/:nodeId/doctor", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function makeDir(prefix: string): string {
    const d = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(d, { recursive: true });
    cleanups.push(() => rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return d;
  }

  async function connectMockNode(opts: {
    wsUrl: string;
    nodeId: string;
    allowedRoots: string[];
    readOnlyRoots?: string[];
    memoryTotalMb?: number;
    capabilities?: Partial<NodeCapabilities>;
    onRpc?: (method: string, params: Record<string, unknown>) => unknown | Promise<unknown>;
  }): Promise<{
    ws: WebSocket;
    calls: Array<{ method: string; params: Record<string, unknown> }>;
    sendNotification: (method: string, params: Record<string, unknown>) => void;
  }> {
    const keyPair = generateEd25519KeyPair();
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const ws = new WebSocket(opts.wsUrl);
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Handshake timeout for ${opts.nodeId}`)), 5000);
      ws.on("message", async (raw) => {
        const msg = JSON.parse(raw.toString("utf-8")) as {
          id?: string;
          method?: string;
          params?: Record<string, unknown>;
          result?: { ok?: boolean };
        };
        if (msg.method === "node.challenge" && typeof msg.params?.nonce === "string") {
          const sig = signChallenge(msg.params.nonce, opts.nodeId, keyPair.privateKeyPem);
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: `reg-${opts.nodeId}`,
              priority: "control",
              method: "node.register",
              params: {
                nodeId: opts.nodeId,
                name: opts.nodeId,
                platform: HOST_PLATFORM,
                arch: "arm64",
                publicKey: keyPair.publicKeyPem,
                challengeSignature: sig,
                capabilities: {
                  acpProviders: ["codex-acp"],
                  herdrCore: true,
                  agentBrowser: true,
                  chromiumAvailable: true,
                  osSandbox: "none",
                  cow: "none",
                  ...(opts.capabilities ?? {}),
                },
                allowedRoots: opts.allowedRoots,
                ...(opts.readOnlyRoots !== undefined ? { readOnlyRoots: opts.readOnlyRoots } : {}),
                ...(opts.memoryTotalMb !== undefined ? { memoryTotalMb: opts.memoryTotalMb } : {}),
                activeRuns: [],
                activeBrowserLeases: [],
              },
            }),
          );
          return;
        }
        if (msg.id === `reg-${opts.nodeId}` && msg.result?.ok) {
          clearTimeout(timer);
          resolve();
          return;
        }
        if (msg.method && msg.id !== undefined) {
          const params = msg.params ?? {};
          calls.push({ method: msg.method, params });
          try {
            const result = opts.onRpc ? await opts.onRpc(msg.method, params) : { ok: true };
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
          } catch (err) {
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
              }),
            );
          }
        }
      });
      ws.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    return {
      ws,
      calls,
      sendNotification: (method, params) => {
        ws.send(JSON.stringify({ jsonrpc: "2.0", priority: "control", method, params }));
      },
    };
  }

  it("propagates memoryTotalMb & readOnlyRoots via register/heartbeat into /api/v1/nodes & /api/v1/bootstrap while preserving legacy nodes", async () => {
    const dir = makeDir("nous-hub-diag-mem");
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "core.db"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "diag-token-123",
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    const modern = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-48g",
      allowedRoots: ["/workspace/main", "/workspace/readonly-docs"],
      readOnlyRoots: ["/workspace/readonly-docs"],
      memoryTotalMb: 49152,
    });

    const legacy = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-legacy",
      allowedRoots: ["/workspace/legacy"],
    });

    modern.sendNotification("node.heartbeat", {
      nodeId: "node-48g",
      timestamp: Date.now(),
      cpuLoadPct: 31.5,
      memoryUsedMb: 24576,
      memoryTotalMb: 49152,
      agentVersion: "0.9.0",
    });
    legacy.sendNotification("node.heartbeat", {
      nodeId: "node-legacy",
      timestamp: Date.now(),
      cpuLoadPct: 12.0,
      memoryUsedMb: 6144,
    });

    await new Promise((r) => setTimeout(r, 80));

    const headers = { authorization: "Bearer diag-token-123" };
    const nodesRes = await fetch(`${info.baseUrl}/api/v1/nodes`, { headers });
    expect(nodesRes.status).toBe(200);
    const nodesJson = (await nodesRes.json()) as {
      nodes: Array<{
        id: string;
        memoryUsedMb: number | null;
        memoryTotalMb: number | null;
        readOnlyRoots: string[];
      }>;
    };
    const nModern = nodesJson.nodes.find((n) => n.id === "node-48g");
    const nLegacy = nodesJson.nodes.find((n) => n.id === "node-legacy");

    expect(nModern?.memoryUsedMb).toBe(24576);
    expect(nModern?.memoryTotalMb).toBe(49152);
    expect(nModern?.readOnlyRoots).toEqual(["/workspace/readonly-docs"]);

    expect(nLegacy?.memoryUsedMb).toBe(6144);
    expect(nLegacy?.memoryTotalMb).toBeNull();
    expect(nLegacy?.readOnlyRoots).toEqual([]);

    const bootRes = await fetch(`${info.baseUrl}/api/v1/bootstrap`, { headers });
    expect(bootRes.status).toBe(200);
    const bootJson = (await bootRes.json()) as {
      nodes: Array<{
        id: string;
        memoryTotalMb: number | null;
        readOnlyRoots: string[];
      }>;
    };
    const bModern = bootJson.nodes.find((n) => n.id === "node-48g");
    expect(bModern?.memoryTotalMb).toBe(49152);
    expect(bModern?.readOnlyRoots).toEqual(["/workspace/readonly-docs"]);
  });

  it("exposes Owner-only POST /api/v1/nodes/:nodeId/doctor, refreshes capabilities without dropping readOnlyRoots/memoryTotalMb, and rejects offline nodes", async () => {
    const dir = makeDir("nous-hub-diag-doctor");
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "core.db"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "diag-token-456",
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    // Owner-only control plane: doctor endpoints MUST NEVER be registered in MCP tool registry
    expect(hub.tools.listTools().some((t) => t.name.includes("doctor"))).toBe(false);

    const node = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-doc-1",
      allowedRoots: ["/workspace"],
      readOnlyRoots: ["/workspace/immutable"],
      memoryTotalMb: 65536,
      onRpc: (method) => {
        if (method === "node.doctor") {
          return {
            report: {
              platform: HOST_PLATFORM,
              arch: "arm64",
              nodeVersion: "v22.14.0",
              osSandbox: "seatbelt",
              healthy: false,
              checks: [
                { name: "node", status: "ok", expectedVersion: ">=22.12.0", detectedVersion: "v22.14.0" },
                { name: "git", status: "missing", note: "Install git" },
                { name: "herdr-core", status: "warn", expectedVersion: "0.4.0", note: "Run sync" },
              ],
              capabilities: {
                acpProviders: ["codex-acp"],
                herdrCore: true,
                agentBrowser: true,
                chromiumAvailable: true,
                osSandbox: "seatbelt",
                cow: "apfs",
              },
            },
            capabilities: {
              acpProviders: ["codex-acp"],
              herdrCore: true,
              agentBrowser: true,
              chromiumAvailable: true,
              osSandbox: "seatbelt",
              cow: "apfs",
            },
          };
        }
        return { ok: true };
      },
    });

    const headers = { authorization: "Bearer diag-token-456" };
    // 1. Unauthenticated rejected
    const unauth = await fetch(`${info.baseUrl}/api/v1/nodes/node-doc-1/doctor`, { method: "POST" });
    expect(unauth.status).toBe(401);

    // 2. Offline node rejected with 503
    const offline = await fetch(`${info.baseUrl}/api/v1/nodes/node-missing/doctor`, {
      method: "POST",
      headers,
    });
    expect(offline.status).toBe(503);

    // 3. Online node runs `node.doctor` RPC and preserves memoryTotalMb + readOnlyRoots after capability refresh
    const docRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-doc-1/doctor`, {
      method: "POST",
      headers,
    });
    expect(docRes.status).toBe(200);
    const docJson = (await docRes.json()) as {
      ok: boolean;
      report: { checks: Array<{ name: string; status: string }>; healthy: boolean };
      capabilities?: { osSandbox: string };
    };
    expect(docJson.ok).toBe(true);
    expect(docJson.report.healthy).toBe(false);
    expect(docJson.report.checks.map((c) => `${c.name}:${c.status}`)).toEqual([
      "node:ok",
      "git:missing",
      "herdr-core:warn",
    ]);
    expect(docJson.capabilities?.osSandbox).toBe("seatbelt");
    expect(node.calls.some((c) => c.method === "node.doctor")).toBe(true);

    // Capability refresh must NOT clobber memoryTotalMb or readOnlyRoots
    const afterRes = await fetch(`${info.baseUrl}/api/v1/nodes`, { headers });
    const afterJson = (await afterRes.json()) as {
      nodes: Array<{ id: string; memoryTotalMb: number | null; readOnlyRoots: string[] }>;
    };
    const afterNode = afterJson.nodes.find((n) => n.id === "node-doc-1");
    expect(afterNode?.memoryTotalMb).toBe(65536);
    expect(afterNode?.readOnlyRoots).toEqual(["/workspace/immutable"]);
  });
});
