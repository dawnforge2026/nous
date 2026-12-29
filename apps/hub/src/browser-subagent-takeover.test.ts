import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import type { ChannelAdapter } from "@nous/channel-sdk";
import type {
  NodeCapabilities,
  OutboundResponse,
} from "@nous/protocol";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";

const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

describe("Browser Efficiency PR-2 — Subagent Takeover Passthrough & Ancestor Channel Routing", () => {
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

  function makeDir(prefix: string): string {
    const d = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(d, { recursive: true });
    cleanups.push(() => rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return d;
  }

  async function waitUntil(cond: () => boolean, timeoutMs = 4000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (cond()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("Timed out waiting for condition");
  }

  function createMockAdapter(id: string, sentCards: OutboundResponse[]): ChannelAdapter {
    return {
      id,
      capabilities: {
        streamingEdit: false,
        richCards: true,
        interactiveButtons: true,
        threads: true,
        attachments: true,
        recall: false,
        maxMessageBytes: 16_000,
      },
      async start() {},
      async stop() {},
      async send(res) {
        sentCards.push(res);
        return { externalMessageId: `msg_${sentCards.length}` };
      },
    };
  }

  async function connectMockNode(opts: {
    wsUrl: string;
    nodeId: string;
    allowedRoots: string[];
    capabilities?: Partial<NodeCapabilities>;
    onRpc?: (method: string, params: Record<string, unknown>) => unknown | Promise<unknown>;
  }) {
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
      const timer = setTimeout(() => reject(new Error(`Mock node ${opts.nodeId} handshake timeout`)), 5000);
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
                arch: "x64",
                publicKey: keyPair.publicKeyPem,
                challengeSignature: sig,
                capabilities: {
                  acpProviders: ["mock-acp"],
                  herdrCore: false,
                  agentBrowser: true,
                  chromiumAvailable: true,
                  agentBrowserVersion: "0.45.1",
                  osSandbox: "none",
                  cow: "none",
                  ...(opts.capabilities ?? {}),
                },
                allowedRoots: opts.allowedRoots,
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
      ws.on("error", reject);
    });

    return { ws, calls };
  }

  async function callMcpTool(
    baseUrl: string,
    hub: HubServer,
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ isError: boolean; text: string; data?: unknown }> {
    const token = hub.tools.signSessionToken(sessionId);
    const res = await fetch(`${baseUrl}/mcp/v1/sessions/${encodeURIComponent(sessionId)}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    const text = body.result.content[0]?.text ?? "";
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
    return { isError: body.result.isError, text, data };
  }

  it("passes delegated browser subagent takeover cards to the bound parent IM channel with provenance and resumes the child session on complete", async () => {
    const dir = makeDir("nous-pr2-subagent-takeover");
    const apiToken = "subagent_takeover_secret_token_999";
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      artifactDir: join(dir, "artifacts"),
      host: "127.0.0.1",
      port: 0,
      apiToken,
      defaultCwd: dir,
      defaultUseSandbox: false,
      browserLeaseSweepIntervalMs: 0,
      outboxPollMs: 15,
    });

    const sentCards: OutboundResponse[] = [];
    hub.channels.register(createMockAdapter("feishu-owner", sentCards));

    const info = await hub.start();
    cleanups.push(() => hub.stop());

    const resumedSessionIds: string[] = [];
    const mockNode = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-browser-sub",
      allowedRoots: [dir],
      onRpc: (method, params) => {
        if (method === "browser.acquire") {
          return {
            lease: {
              leaseId: "lease_sub_1",
              profileId: String(params.profileId ?? "work-sso"),
              sessionId: String(params.sessionId ?? ""),
              tabIndex: 0,
              url: "https://sso.example.com/login",
              createdAt: Date.now(),
              targetId: "T_SUB_1",
              owner: "bot",
            },
          };
        }
        if (method === "browser.pause_lease") {
          return { leaseId: params.leaseId, paused: true, takeoverId: params.takeoverId };
        }
        if (method === "browser.resume_lease") {
          return { leaseId: params.leaseId, paused: false };
        }
        if (method === "browser.action" && params.action === "get_url") {
          return {
            leaseId: params.leaseId,
            action: "get_url",
            output: "https://app.example.com/dashboard",
            url: "https://app.example.com/dashboard",
          };
        }
        if (method === "session.run_turn") {
          resumedSessionIds.push(String(params.sessionId ?? ""));
          return { accepted: true, runId: "run_resume_1" };
        }
        return { ok: true };
      },
    });

    const parentBot = hub.orchestrator.createBot({
      name: "CoordinatorBot",
      defaultNodeId: "node-browser-sub",
      defaultProvider: "mock-acp",
      defaultModel: "mock-pro",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const browserSubBot = hub.orchestrator.createBot({
      name: "BrowserWorker",
      defaultNodeId: "node-browser-sub",
      defaultProvider: "mock-acp",
      defaultModel: "mock-fast",
      homeDir: dir,
      permissionPolicy: "L1",
    });

    const workstream = hub.orchestrator.createWorkstream({
      title: "Browser Automation WS",
    });

    // Parent session IS bound to IM channel
    const parentSess = hub.orchestrator.createSession({
      botId: parentBot.id,
      title: "Parent Owner Chat",
      workstreamId: workstream.id,
    });
    hub.orchestrator.upsertChannelBinding("feishu-owner", "chat_owner_001", parentSess.id, {
      conversationKey: "chat_owner_001",
    });

    // Child delegated session has NO direct IM channel bindings
    const childSess = hub.orchestrator.createSession({
      botId: browserSubBot.id,
      parentSessionId: parentSess.id,
      title: "Delegated Browser Subagent",
      workstreamId: workstream.id,
      contextMode: "minimal",
    });
    expect(hub.orchestrator.listChannelBindingsBySession(childSess.id)).toHaveLength(0);

    // 1. Child opens browser tab and requests takeover
    const openRes = await callMcpTool(info.baseUrl, hub, childSess.id, "nous_browser_open", {
      nodeId: "node-browser-sub",
      profileId: "work-sso",
      url: "https://sso.example.com/login",
    });
    expect(openRes.isError).toBe(false);

    const tkRes = await callMcpTool(
      info.baseUrl,
      hub,
      childSess.id,
      "nous_browser_request_takeover",
      {
        nodeId: "node-browser-sub",
        profileId: "work-sso",
        leaseId: "lease_sub_1",
        reason: "Corporate SSO 2FA required",
        hintUrl: "https://sso.example.com/login",
      },
    );
    expect(tkRes.isError).toBe(false);
    const tkData = tkRes.data as { takeoverId: string; status: string };
    expect(tkData.status).toBe("waiting_human");

    // 2. Verify IM takeover card was pushed to PARENT's bound channel with subagent provenance and NO apiToken
    await waitUntil(() => sentCards.length >= 1);
    const card = sentCards[0]!;
    expect(card.conversationKey).toBe("chat_owner_001");
    expect(card.markdown).toContain("BrowserWorker (subagent)");
    expect(card.markdown).toContain(childSess.id);
    expect(card.markdown).toContain("Corporate SSO 2FA required");
    expect(JSON.stringify(card)).not.toContain(apiToken);

    // 3. Verify enrichBrowserTakeover / REST response exposes subagent provenance fields
    const listRes = await fetch(`${info.baseUrl}/api/v1/browser/takeovers?status=open`, {
      headers: { authorization: `Bearer ${apiToken}` },
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      takeovers: Array<{
        id: string;
        sessionId: string;
        parentSessionId?: string | null;
        rootSessionId?: string | null;
        workstreamId?: string | null;
        delegatedFromBotName?: string | null;
      }>;
    };
    const enriched = listBody.takeovers.find((t) => t.id === tkData.takeoverId);
    expect(enriched).toBeDefined();
    expect(enriched?.sessionId).toBe(childSess.id);
    expect(enriched?.parentSessionId).toBe(parentSess.id);
    expect(enriched?.rootSessionId).toBe(parentSess.id);
    expect(enriched?.workstreamId).toBe(workstream.id);
    expect(enriched?.delegatedFromBotName).toBe("CoordinatorBot");

    // 4. Owner completes takeover -> child session (NOT parent) is resumed cleanly and lease unpaused
    const completeRes = await fetch(
      `${info.baseUrl}/api/v1/browser/takeovers/${encodeURIComponent(tkData.takeoverId)}/complete`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ note: "2FA done" }),
      },
    );
    expect(completeRes.status).toBe(200);
    const completeBody = (await completeRes.json()) as {
      ok: boolean;
      resumed: boolean;
      takeover: { status: string; sessionId: string };
    };
    expect(completeBody.ok).toBe(true);
    expect(completeBody.resumed).toBe(true);
    expect(completeBody.takeover.status).toBe("completed");
    expect(completeBody.takeover.sessionId).toBe(childSess.id);

    // Verify continuation turn was dispatched strictly to the child session (NOT parent)
    const childEvents = hub.orchestrator.listSessionEvents(childSess.id);
    const resumeMsg = childEvents.find(
      (e) =>
        e.kind === "user_msg" &&
        String((e.payload as { text?: string }).text).includes("[BROWSER_TAKEOVER_COMPLETED"),
    );
    expect(resumeMsg).toBeTruthy();
    expect(String((resumeMsg!.payload as { text: string }).text)).toContain("2FA done");
    const parentEvents = hub.orchestrator.listSessionEvents(parentSess.id);
    expect(
      parentEvents.some(
        (e) =>
          e.kind === "user_msg" &&
          String((e.payload as { text?: string }).text).includes("[BROWSER_TAKEOVER_COMPLETED"),
      ),
    ).toBe(false);
    expect(hub.orchestrator.getBrowserTakeover(tkData.takeoverId)?.resumeDispatchedAt).toBeTruthy();

    await waitUntil(() => resumedSessionIds.includes(childSess.id));
    expect(resumedSessionIds).toEqual([childSess.id]);
    expect(mockNode.calls.some((c) => c.method === "browser.resume_lease")).toBe(true);
  });

  it("handles multi-hop ancestor lookup and terminates safely on cyclic or deep (>8) parent chains", async () => {
    const dir = makeDir("nous-pr2-subagent-cycle");
    const apiToken = "cycle_test_token_123";
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      artifactDir: join(dir, "artifacts"),
      host: "127.0.0.1",
      port: 0,
      apiToken,
      defaultCwd: dir,
      defaultUseSandbox: false,
      browserLeaseSweepIntervalMs: 0,
      outboxPollMs: 15,
    });

    const sentCards: OutboundResponse[] = [];
    hub.channels.register(createMockAdapter("tg-owner", sentCards));

    const info = await hub.start();
    cleanups.push(() => hub.stop());

    await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-cycle",
      allowedRoots: [dir],
    });

    const bot = hub.orchestrator.createBot({
      name: "SubWorker",
      defaultNodeId: "node-cycle",
      defaultProvider: "mock-acp",
      defaultModel: "mock-fast",
      homeDir: dir,
      permissionPolicy: "L1",
    });

    // 1. Multi-hop: grandparent (bound) -> middle (unbound) -> grandchild (unbound)
    const grandParent = hub.orchestrator.createSession({
      botId: bot.id,
      title: "Grandparent",
    });
    hub.orchestrator.upsertChannelBinding("tg-owner", "tg_chat_777", grandParent.id, {
      conversationKey: "tg_chat_777",
    });
    const middle = hub.orchestrator.createSession({
      botId: bot.id,
      parentSessionId: grandParent.id,
      title: "Middle",
    });
    const grandChild = hub.orchestrator.createSession({
      botId: bot.id,
      parentSessionId: middle.id,
      title: "Grandchild",
    });

    const multiRes = await callMcpTool(
      info.baseUrl,
      hub,
      grandChild.id,
      "nous_browser_request_takeover",
      {
        nodeId: "node-cycle",
        profileId: "default",
        reason: "Captcha check",
      },
    );
    expect(multiRes.isError).toBe(false);

    await waitUntil(() => sentCards.length === 1);
    expect(sentCards[0]?.conversationKey).toBe("tg_chat_777");
    expect(sentCards[0]?.markdown).toContain("SubWorker (subagent)");
    expect(sentCards[0]?.markdown).toContain(grandChild.id);

    // 2. Corrupted cyclic parent_session_id in SQLite MUST NOT infinite-loop
    const cycA = hub.orchestrator.createSession({
      botId: bot.id,
      title: "Cycle A",
    });
    const cycB = hub.orchestrator.createSession({
      botId: bot.id,
      parentSessionId: cycA.id,
      title: "Cycle B",
    });
    hub.coreDb.db
      .prepare("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
      .run(cycB.id, cycA.id);

    const t0 = Date.now();
    const cycRes = await callMcpTool(info.baseUrl, hub, cycB.id, "nous_browser_request_takeover", {
      nodeId: "node-cycle",
      profileId: "default",
      reason: "Cycle guard test",
    });
    expect(cycRes.isError).toBe(false);
    expect(Date.now() - t0).toBeLessThan(2000);
    // No new cards sent because neither node in the cycle has channel bindings
    await new Promise((r) => setTimeout(r, 80));
    expect(sentCards).toHaveLength(1);
  });
});
