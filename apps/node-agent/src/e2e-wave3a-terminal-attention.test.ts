import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { HubServer } from "@nous/hub";
import type { HerdrPtyRuntime, HerdrTerminalInfo } from "@nous/node-runtimes";
import { NodeAgent } from "./index.js";

describe("v0.9.0 Wave 3A E2E: herdr-core Terminal Agent Status -> Needs You Inbox", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // continue cleaning up remaining handles
      }
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    return dir;
  }

  async function waitFor<T>(fn: () => Promise<T> | T, predicate: (v: T) => boolean, timeoutMs = 4000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    let last = await fn();
    while (!predicate(last) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
      last = await fn();
    }
    return last;
  }

  it("preserves agent/state/turn in pty.list, streams status snapshots into Needs You inbox, forwards owner-authenticated replies to pty.send, and enforces fingerprint reopen/auto-resolve", async () => {
    const workDir = makeTempDir("nous-e2e-wave3a");
    const keyDir = join(workDir, "keys");
    const apiToken = "wave3a-owner-secret-token";

    let mockTerminals: HerdrTerminalInfo[] = [
      {
        address: "main/0",
        name: "claude-refactor",
        agent: "claude",
        state: "running",
        status: "working",
        turn: 1,
        cwd: workDir,
      },
    ];
    let mockTailOutput = "Starting build...";
    const sentInputs: Array<{ target: string; text: string }> = [];

    const mockHerdr = {
      list: vi.fn(async () => mockTerminals),
      read: vi.fn(async () => mockTailOutput),
      send: vi.fn(async (target: string, text: string) => {
        sentInputs.push({ target, text });
      }),
      runBackground: vi.fn(),
      kill: vi.fn(async () => undefined),
      version: vi.fn(async () => "herdr-core 0.1.23"),
      restartServer: vi.fn(async () => "ok"),
      stopServer: vi.fn(async () => undefined),
    } as unknown as HerdrPtyRuntime;

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(workDir, "hub.sqlite"),
      artifactDir: join(workDir, "artifacts"),
      knowledgeDir: join(workDir, "knowledge"),
      apiToken,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 50,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const authHeaders = {
      authorization: `Bearer ${apiToken}`,
      "content-type": "application/json",
    };

    // Subscribe to /ws/ui to verify real-time terminal_attention_updated push
    const uiEvents: Array<{ scope?: string; event?: { kind?: string; payload?: unknown } }> = [];
    const uiWs = new WebSocket(`ws://127.0.0.1:${hubInfo.port}/ws/ui`, {
      headers: { authorization: `Bearer ${apiToken}` },
    });
    uiWs.on("message", (raw) => {
      uiEvents.push(JSON.parse(raw.toString("utf-8")) as (typeof uiEvents)[number]);
    });
    cleanups.push(() => uiWs.close());
    await new Promise<void>((resolve, reject) => {
      uiWs.once("open", () => resolve());
      uiWs.once("error", reject);
    });

    const agent = new NodeAgent({
      nodeId: "node-w3a-1",
      name: "Linux Build Box",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir,
      allowedRoots: [workDir],
      herdrRuntime: mockHerdr,
      herdrStatusWatcherOptions: {
        activePollMs: 60_000,
        idlePollMs: 60_000,
        heartbeatSyncMs: 0,
      },
    });
    await agent.start();
    cleanups.push(() => agent.stop());

    // 1. Verify GET /api/v1/nodes/:nodeId/pty preserves agent, state, and turn end-to-end
    const ptyListResp = await fetch(`${hubInfo.baseUrl}/api/v1/nodes/node-w3a-1/pty`, {
      headers: authHeaders,
    });
    expect(ptyListResp.status).toBe(200);
    const ptyListData = (await ptyListResp.json()) as {
      terminals: Array<{
        name: string;
        address: string;
        agent?: string;
        state?: string;
        turn?: number;
        backend?: string;
      }>;
    };
    const claudeTerm = ptyListData.terminals.find((t) => t.address === "main/0");
    expect(claudeTerm).toMatchObject({
      name: "claude-refactor",
      address: "main/0",
      agent: "claude",
      state: "running",
      turn: 1,
      backend: "herdr",
    });

    // 2. Terminal transitions into waiting_input (with an embedded secret in tail snippet)
    mockTerminals = [
      {
        address: "main/0",
        name: "claude-refactor",
        agent: "claude",
        state: "blocked",
        status: "blocked",
        turn: 2,
        cwd: workDir,
      },
    ];
    const syntheticGhToken = ["ghp", "99887766554433221100"].join("_");
    mockTailOutput = `Exported key ${syntheticGhToken}\nShould I refactor database.ts? [y/N]`;
    await agent.pollTerminalStatusNow();

    // Wait for Hub to reconcile snapshot and surface in /api/v1/inbox
    const inbox1 = await waitFor(
      async () =>
        (await (await fetch(`${hubInfo.baseUrl}/api/v1/inbox`, { headers: authHeaders })).json()) as {
          pendingTerminalAttention: Array<{
            id: string;
            nodeId: string;
            nodeName?: string;
            terminalAddress: string;
            terminalName?: string | null;
            agentKind?: string | null;
            state: string;
            turn?: number | null;
            snippet?: string | null;
            status: string;
          }>;
          totalCount: number;
        },
      (data) => data.pendingTerminalAttention.length === 1,
    );

    expect(inbox1.pendingTerminalAttention).toHaveLength(1);
    expect(inbox1.totalCount).toBe(1);
    const attn = inbox1.pendingTerminalAttention[0]!;
    expect(attn).toMatchObject({
      nodeId: "node-w3a-1",
      nodeName: "Linux Build Box",
      terminalAddress: "main/0",
      terminalName: "claude-refactor",
      agentKind: "claude",
      state: "waiting_input",
      turn: 2,
      status: "open",
    });
    expect(attn.snippet).not.toContain(syntheticGhToken);
    expect(attn.snippet).toContain("[REDACTED_SECRET]");
    expect(attn.snippet).toContain("Should I refactor database.ts? [y/N]");

    // Verify /api/v1/needs-you, /api/v1/bootstrap, and /api/v1/terminal-attention all expose it
    const bootstrapData = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/bootstrap`, { headers: authHeaders })
    ).json()) as { inbox: { pendingTerminalAttention: Array<{ id: string }>; totalCount: number } };
    expect(bootstrapData.inbox.pendingTerminalAttention[0]?.id).toBe(attn.id);
    expect(bootstrapData.inbox.totalCount).toBe(1);

    const listResp = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/terminal-attention`, { headers: authHeaders })
    ).json()) as { items: Array<{ id: string; nodeName?: string }> };
    expect(listResp.items[0]).toMatchObject({ id: attn.id, nodeName: "Linux Build Box" });

    // Verify /ws/ui received terminal_attention_updated
    await waitFor(
      () => uiEvents,
      (evts) => evts.some((e) => e.scope === "durable" && e.event?.kind === "terminal_attention_updated"),
    );

    // 3. Unauthenticated reply is strictly rejected with 401; empty text is rejected with 400
    const unauthReply = await fetch(`${hubInfo.baseUrl}/api/v1/terminal-attention/${attn.id}/reply`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "y" }),
    });
    expect(unauthReply.status).toBe(401);

    const emptyReply = await fetch(`${hubInfo.baseUrl}/api/v1/terminal-attention/${attn.id}/reply`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "   " }),
    });
    expect(emptyReply.status).toBe(400);

    // 4. Owner-authenticated reply forwards input to node pty.send, marks replied, and updates inbox
    const replyResp = await fetch(`${hubInfo.baseUrl}/api/v1/terminal-attention/${attn.id}/reply`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "yes, proceed", appendNewline: true }),
    });
    expect(replyResp.status).toBe(200);
    const replyData = (await replyResp.json()) as { ok: boolean; item: { id: string; status: string } };
    expect(replyData.ok).toBe(true);
    expect(replyData.item.status).toBe("replied");
    expect(sentInputs).toEqual([{ target: "main/0", text: "yes, proceed\n" }]);

    const inboxAfterReply = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/inbox`, { headers: authHeaders })
    ).json()) as { pendingTerminalAttention: unknown[]; totalCount: number };
    expect(inboxAfterReply.pendingTerminalAttention).toHaveLength(0);
    expect(inboxAfterReply.totalCount).toBe(0);

    // 5. Identical fingerprint does NOT reopen; advancing turn DOES reopen!
    await agent.pollTerminalStatusNow({ forceFull: true });
    await new Promise((r) => setTimeout(r, 80));
    const inboxStillClear = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/inbox`, { headers: authHeaders })
    ).json()) as { pendingTerminalAttention: unknown[] };
    expect(inboxStillClear.pendingTerminalAttention).toHaveLength(0);

    mockTerminals = [
      {
        address: "main/0",
        name: "claude-refactor",
        agent: "claude",
        state: "needs_approval",
        turn: 3,
        cwd: workDir,
      },
    ];
    mockTailOutput = "Approve running pnpm test? [y/N]";
    await agent.pollTerminalStatusNow();

    const inboxReopened = await waitFor(
      async () =>
        (await (await fetch(`${hubInfo.baseUrl}/api/v1/inbox`, { headers: authHeaders })).json()) as {
          pendingTerminalAttention: Array<{ id: string; state: string; turn: number }>;
          totalCount: number;
        },
      (d) => d.pendingTerminalAttention.length === 1,
    );
    expect(inboxReopened.pendingTerminalAttention[0]).toMatchObject({
      id: attn.id,
      state: "needs_approval",
      turn: 3,
    });

    // 6. Dismiss via REST API
    const dismissResp = await fetch(`${hubInfo.baseUrl}/api/v1/terminal-attention/${attn.id}/dismiss`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    expect(dismissResp.status).toBe(200);
    const dismissData = (await dismissResp.json()) as { ok: boolean; item: { status: string } };
    expect(dismissData.item.status).toBe("dismissed");

    // New turn 4 reopens, then moving back to running auto-resolves
    mockTerminals = [
      {
        address: "main/0",
        name: "claude-refactor",
        agent: "claude",
        state: "errored",
        turn: 4,
        cwd: workDir,
      },
    ];
    mockTailOutput = "Command exited with code 2";
    await agent.pollTerminalStatusNow();

    await waitFor(
      async () =>
        (await (await fetch(`${hubInfo.baseUrl}/api/v1/inbox`, { headers: authHeaders })).json()) as {
          pendingTerminalAttention: unknown[];
        },
      (d) => d.pendingTerminalAttention.length === 1,
    );

    mockTerminals = [
      {
        address: "main/0",
        name: "claude-refactor",
        agent: "claude",
        state: "running",
        turn: 4,
        cwd: workDir,
      },
    ];
    await agent.pollTerminalStatusNow();

    const inboxResolved = await waitFor(
      async () =>
        (await (await fetch(`${hubInfo.baseUrl}/api/v1/inbox`, { headers: authHeaders })).json()) as {
          pendingTerminalAttention: unknown[];
          totalCount: number;
        },
      (d) => d.pendingTerminalAttention.length === 0,
    );
    expect(inboxResolved.totalCount).toBe(0);

    const allItems = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/terminal-attention?status=all`, { headers: authHeaders })
    ).json()) as { items: Array<{ id: string; status: string }> };
    expect(allItems.items[0]).toMatchObject({ id: attn.id, status: "resolved" });
  }, 20_000);
});
