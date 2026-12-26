import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "./hub-server.js";

describe("v0.9.0 Wave 3A: Hub Terminal Attention REST API & Needs You Inbox", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // continue cleaning up remaining resources
      }
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    return dir;
  }

  async function startHub() {
    const dir = makeTempDir("nous-v090-wave3a-hub");
    const token = "wave3a-hub-test-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: token,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 50,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
    });
    const started = await hub.start();
    cleanups.push(() => hub.stop());
    const authHeaders = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };
    return { hub, baseUrl: started.baseUrl, authHeaders };
  }

  it("exposes terminal attention in inbox/needs-you/bootstrap, enforces auth & validation, returns 503 on offline node reply, and supports dismiss", async () => {
    const { hub, baseUrl, authHeaders } = await startHub();
    hub.orchestrator.upsertNode({
      id: "node-hub-w3a",
      name: "Staging Runner",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-w3a",
      capabilities: {
        acpProviders: ["claude-acp"],
        herdrCore: true,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      status: "online",
    });

    const reconciled = hub.orchestrator.reconcileTerminalStatusSnapshot(
      "node-hub-w3a",
      [
        {
          address: "main/0",
          name: "claude-ops",
          agent: "claude",
          state: "waiting_input",
          turn: 2,
          cwd: "/workspace/service",
          snippet: "Deploy v0.9.0 to staging? [y/N]",
          fingerprint: "fp_hub_1",
        },
      ],
      Date.now(),
    );
    expect(reconciled.opened).toHaveLength(1);
    const id = reconciled.opened[0]!.id;

    // 1. GET /api/v1/terminal-attention enriches with nodeName
    const listRes = await fetch(`${baseUrl}/api/v1/terminal-attention`, { headers: authHeaders });
    expect(listRes.status).toBe(200);
    const listData = (await listRes.json()) as {
      items: Array<{ id: string; nodeName: string; agentKind: string; state: string; turn: number }>;
    };
    expect(listData.items).toHaveLength(1);
    expect(listData.items[0]).toMatchObject({
      id,
      nodeName: "Staging Runner",
      agentKind: "claude",
      state: "waiting_input",
      turn: 2,
    });

    // Invalid status filter -> 400
    const badStatus = await fetch(`${baseUrl}/api/v1/terminal-attention?status=bogus`, {
      headers: authHeaders,
    });
    expect(badStatus.status).toBe(400);

    // 2. /api/v1/inbox, /api/v1/needs-you, and /api/v1/bootstrap all include pendingTerminalAttention & totalCount
    for (const path of ["/api/v1/inbox", "/api/v1/needs-you"]) {
      const resp = await fetch(`${baseUrl}${path}`, { headers: authHeaders });
      expect(resp.status).toBe(200);
      const data = (await resp.json()) as {
        pendingTerminalAttention: Array<{ id: string; nodeName: string }>;
        totalCount: number;
      };
      expect(data.pendingTerminalAttention).toHaveLength(1);
      expect(data.pendingTerminalAttention[0]).toMatchObject({ id, nodeName: "Staging Runner" });
      expect(data.totalCount).toBe(1);
    }

    const bootResp = await fetch(`${baseUrl}/api/v1/bootstrap`, { headers: authHeaders });
    expect(bootResp.status).toBe(200);
    const bootData = (await bootResp.json()) as {
      inbox: { pendingTerminalAttention: Array<{ id: string }>; totalCount: number };
    };
    expect(bootData.inbox.pendingTerminalAttention[0]?.id).toBe(id);
    expect(bootData.inbox.totalCount).toBe(1);

    // 3. Unauthenticated reply -> 401; unknown id -> 404; empty text -> 400
    const noAuth = await fetch(`${baseUrl}/api/v1/terminal-attention/${id}/reply`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "y" }),
    });
    expect(noAuth.status).toBe(401);

    const missing = await fetch(`${baseUrl}/api/v1/terminal-attention/ta_missing/reply`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "y" }),
    });
    expect(missing.status).toBe(404);

    const emptyText = await fetch(`${baseUrl}/api/v1/terminal-attention/${id}/reply`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "   " }),
    });
    expect(emptyText.status).toBe(400);

    // 4. Reply when node WS is not connected returns 503 NODE_OFFLINE and keeps row 'open'
    const offlineReply = await fetch(`${baseUrl}/api/v1/terminal-attention/${id}/reply`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "y" }),
    });
    expect(offlineReply.status).toBe(503);
    expect(hub.orchestrator.getTerminalAttention(id)?.status).toBe("open");

    // 5. Dismiss marks dismissed and clears inbox
    const dismissRes = await fetch(`${baseUrl}/api/v1/terminal-attention/${id}/dismiss`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    expect(dismissRes.status).toBe(200);
    const dismissData = (await dismissRes.json()) as { ok: boolean; item: { status: string } };
    expect(dismissData.ok).toBe(true);
    expect(dismissData.item.status).toBe("dismissed");

    const inboxAfter = (await (
      await fetch(`${baseUrl}/api/v1/inbox`, { headers: authHeaders })
    ).json()) as { pendingTerminalAttention: unknown[]; totalCount: number };
    expect(inboxAfter.pendingTerminalAttention).toHaveLength(0);
    expect(inboxAfter.totalCount).toBe(0);
  });
});
