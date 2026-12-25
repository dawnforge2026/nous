import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import type { ChannelAdapter } from "@nous/channel-sdk";
import type {
  BrowserTabLease,
  InboundEnvelope,
  NodeCapabilities,
  OutboundResponse,
} from "@nous/protocol";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer, MAX_BROWSER_VIEWERS_PER_PROFILE } from "./hub-server.js";

const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

interface MockNodeConnection {
  ws: WebSocket;
  keyPair: { publicKeyPem: string; privateKeyPem: string };
  calls: Array<{ method: string; params: Record<string, unknown> }>;
  notifications: Array<{ method: string; params: Record<string, unknown> }>;
  sendNotification: (method: string, params: Record<string, unknown>, priority?: "control" | "normal" | "stream") => void;
}

describe("v0.7.3 PR-2 Hub Browser Takeover Center, Multi-Viewer Real-ack Proxy, Profile Meta & Doctor Sync", () => {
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
    capabilities?: Partial<NodeCapabilities>;
    activeBrowserLeases?: BrowserTabLease[];
    keyPair?: { publicKeyPem: string; privateKeyPem: string };
    onRpc?: (method: string, params: Record<string, unknown>) => unknown | Promise<unknown>;
  }): Promise<MockNodeConnection> {
    const keyPair = opts.keyPair ?? generateEd25519KeyPair();
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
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
                activeBrowserLeases: opts.activeBrowserLeases ?? [],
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
          return;
        }
        if (msg.method && msg.id === undefined) {
          notifications.push({ method: msg.method, params: msg.params ?? {} });
        }
      });
      ws.on("error", reject);
    });

    return {
      ws,
      keyPair,
      calls,
      notifications,
      sendNotification: (method, params, priority = "control") => {
        ws.send(JSON.stringify({ jsonrpc: "2.0", priority, method, params }));
      },
    };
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

  function connectWs(url: string): {
    ws: WebSocket;
    messages: Array<Record<string, unknown>>;
    waitForOpen: () => Promise<void>;
    waitForMessage: (pred: (m: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>;
  } {
    const ws = new WebSocket(url);
    const messages: Array<Record<string, unknown>> = [];
    const waiters: Array<{
      pred: (m: Record<string, unknown>) => boolean;
      resolve: (m: Record<string, unknown>) => void;
    }> = [];
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });
    // AGENTS.md §5: attach message listener BEFORE awaiting open
    ws.on("message", (raw) => {
      const parsed = JSON.parse(raw.toString("utf-8")) as Record<string, unknown>;
      messages.push(parsed);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i]!.pred(parsed)) {
          const w = waiters.splice(i, 1)[0]!;
          w.resolve(parsed);
        }
      }
    });
    const waitForOpen = () =>
      new Promise<void>((resolve, reject) => {
        if (ws.readyState === ws.OPEN) {
          resolve();
          return;
        }
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
    const waitForMessage = (
      pred: (m: Record<string, unknown>) => boolean,
      timeoutMs = 3000,
    ): Promise<Record<string, unknown>> => {
      const existing = messages.find(pred);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for WS message")), timeoutMs);
        waiters.push({
          pred,
          resolve: (m) => {
            clearTimeout(timer);
            resolve(m);
          },
        });
      });
    };
    return { ws, messages, waitForOpen, waitForMessage };
  }

  async function waitUntil(cond: () => boolean, timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (cond()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("Timed out waiting for condition");
  }

  it("handles durable async nous_browser_request_takeover, L0 deny, thumbnail artifact, Needs You, IM card (no apiToken), paused session transition & idle reaper skip", async () => {
    const dir = makeDir("nous-pr2-takeover-mcp");
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "secret-hub-api-token-must-never-leak",
      browserLeaseSweepIntervalMs: 0,
      outboxPollMs: 15,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    const sentChannelCards: OutboundResponse[] = [];
    let inboundHandler: ((env: InboundEnvelope) => Promise<void>) | null = null;
    const mockAdapter: ChannelAdapter = {
      id: "im-mock",
      capabilities: {
        streamingEdit: false,
        richCards: true,
        interactiveButtons: true,
        threads: true,
        attachments: true,
        recall: false,
        maxMessageBytes: 16_000,
      },
      async start(onInbound) {
        inboundHandler = onInbound;
      },
      async stop() {},
      async send(res) {
        sentChannelCards.push(res);
        return { externalMessageId: `msg_${sentChannelCards.length}` };
      },
    };
    hub.channels.register(mockAdapter);
    await mockAdapter.start(async (env) => {
      await hub.channels.handleInbound(env);
    });

    const fakeJpegBase64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]).toString("base64");
    let leaseSeq = 0;
    const node = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-tk-1",
      allowedRoots: [dir],
      onRpc: (method, params) => {
        if (method === "browser.acquire") {
          leaseSeq += 1;
          return {
            lease: {
              leaseId: `lease_${leaseSeq}`,
              profileId: params.profileId,
              sessionId: params.sessionId,
              tabIndex: leaseSeq,
              url: params.initialUrl,
              createdAt: Date.now(),
              owner: "bot",
            },
          };
        }
        if (method === "browser.action") {
          if (params.action === "screenshot") {
            return {
              leaseId: params.leaseId,
              action: "screenshot",
              screenshot: { mimeType: "image/jpeg", base64: fakeJpegBase64, byteSize: 8 },
            };
          }
          if (params.action === "snapshot") {
            return { leaseId: params.leaseId, action: "snapshot", output: "Login button @e1" };
          }
          return { leaseId: params.leaseId, action: params.action, output: "ok" };
        }
        if (method === "browser.pause_lease") {
          return { leaseId: params.leaseId, paused: true, takeoverId: params.takeoverId };
        }
        if (method === "browser.resume_lease") {
          return { leaseId: params.leaseId, paused: false };
        }
        return { ok: true };
      },
    });

    const bot = hub.orchestrator.createBot({
      name: "SSO-Helper-Bot",
      defaultNodeId: "node-tk-1",
      defaultProvider: "mock-acp",
      defaultModel: "mock-model",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const sess = hub.orchestrator.createSession({
      botId: bot.id,
      title: "Deploy Prod Dashboard",
    });
    hub.orchestrator.upsertChannelBinding("im-mock", "chat-ops", sess.id, {
      conversationKey: "chat-ops",
      threadKey: "thread-1",
    });
    // Start a running turn so we can test assistant_final -> paused transition
    const turnReceipt = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "req-tk-1",
      sessionId: sess.id,
      userPrompt: "Open internal dashboard",
      cwd: dir,
    });

    // L0 session is strictly denied on nous_browser_request_takeover
    const sessL0 = hub.orchestrator.createSession({ botId: bot.id });
    hub.orchestrator.submitTurn({
      callerId: "channel:im-mock",
      requestId: "req-l0-tk",
      sessionId: sessL0.id,
      userPrompt: "guest",
      cwd: dir,
      permissionLevel: "L0",
    });
    const l0Blocked = await callMcpTool(info.baseUrl, hub, sessL0.id, "nous_browser_request_takeover", {
      profileId: "work-sso",
      reason: "Unauthorized attempt",
    });
    expect(l0Blocked.isError).toBe(true);
    expect(l0Blocked.text).toContain("FORBIDDEN_BY_L0_POLICY");

    // Attach /ws/ui to verify real-time broadcasts
    const ui = connectWs(
      `${info.baseUrl.replace(/^http:/, "ws:")}/ws/ui?token=${encodeURIComponent(hub.apiToken)}`,
    );
    await ui.waitForOpen();

    // Bot opens a tab lease
    const openRes = await callMcpTool(info.baseUrl, hub, sess.id, "nous_browser_open", {
      profileId: "work-sso",
      url: "https://sso.corp.example.com/login?next=/dash",
    });
    expect(openRes.isError).toBe(false);
    const leaseId = (openRes.data as { leaseId: string }).leaseId;

    // Cross-session leaseId is rejected
    const otherSess = hub.orchestrator.createSession({ botId: bot.id });
    const crossLease = await callMcpTool(info.baseUrl, hub, otherSess.id, "nous_browser_request_takeover", {
      profileId: "work-sso",
      leaseId,
      reason: "Steal lease",
    });
    expect(crossLease.isError).toBe(true);
    expect(crossLease.text).toContain("BROWSER_LEASE_FORBIDDEN");

    // Bot requests durable async human takeover
    const reqRes = await callMcpTool(info.baseUrl, hub, sess.id, "nous_browser_request_takeover", {
      profileId: "work-sso",
      leaseId,
      reason: "Please scan QR code to sign in",
      hintUrl: "https://sso.corp.example.com/login?token=super_secret_tok&next=%2Fdash",
      checkUrl: "https://dash.corp.example.com/home",
      loginUrlPattern: "/login",
    });
    expect(reqRes.isError).toBe(false);
    const receipt = reqRes.data as {
      takeoverId: string;
      status: string;
      leaseId: string;
      nodeId: string;
      profileId: string;
      mode: string;
      screenshotArtifactId?: string;
      instruction: string;
    };
    expect(receipt.takeoverId).toMatch(/^btk_/);
    expect(receipt.status).toBe("waiting_human");
    expect(receipt.leaseId).toBe(leaseId);
    expect(receipt.nodeId).toBe("node-tk-1");
    expect(receipt.profileId).toBe("work-sso");
    expect(receipt.mode).toBe("async_handoff");
    expect(receipt.instruction).toContain("Stop calling browser tools");
    expect(receipt.screenshotArtifactId).toBeTruthy();

    // Verify thumbnail stored in ArtifactStore
    const storedArtifact = hub.artifacts.getMeta(receipt.screenshotArtifactId!);
    expect(storedArtifact).toBeTruthy();
    expect(storedArtifact?.mimeType).toBe("image/jpeg");

    // Verify Node received browser.pause_lease with matching takeoverId
    expect(
      node.calls.some(
        (c) =>
          c.method === "browser.pause_lease" &&
          c.params.leaseId === leaseId &&
          c.params.takeoverId === receipt.takeoverId,
      ),
    ).toBe(true);

    // Verify hintUrl redacted secret query param & browser_profiles_meta upserted
    const dbTakeover = hub.orchestrator.getBrowserTakeover(receipt.takeoverId);
    expect(dbTakeover?.hintUrl).not.toContain("super_secret_tok");
    expect(dbTakeover?.hintUrl).toContain("next=%2Fdash");
    const meta = hub.orchestrator.getBrowserProfileMeta("node-tk-1", "work-sso");
    expect(meta?.checkUrl).toBe("https://dash.corp.example.com/home");
    expect(meta?.loginUrlPattern).toBe("/login");

    // Verify /ws/ui received browser_takeover_req (with signed screenshotUrl) and browser_takeovers_updated
    const uiTakeoverReq = await ui.waitForMessage(
      (m) => (m.event as { kind?: string } | undefined)?.kind === "browser_takeover_req",
    );
    const uiTakeoverReqPayload = (uiTakeoverReq.event as { payload?: { screenshotUrl?: string } }).payload;
    expect(uiTakeoverReqPayload?.screenshotUrl).toMatch(/^\/api\/v1\/artifacts\/.+\?token=/);
    expect(uiTakeoverReqPayload?.screenshotUrl).not.toContain(hub.apiToken);
    await ui.waitForMessage(
      (m) => (m.event as { kind?: string } | undefined)?.kind === "browser_takeovers_updated",
    );

    // Verify IM channel card delivered via outbox without apiToken
    await waitUntil(() => sentChannelCards.length >= 1);
    const card = sentChannelCards[0]!;
    const cardJson = JSON.stringify(card);
    expect(cardJson).not.toContain(hub.apiToken);
    expect(cardJson).not.toContain("super_secret_tok");
    expect(card.artifactIds).toEqual([receipt.screenshotArtifactId]);
    const openAction = card.actions?.find((a) => a.id === "open_takeover");
    expect(openAction?.url).toContain("/#/browser?");
    expect(openAction?.url).toContain(`node=node-tk-1`);
    expect(openAction?.url).toContain(`profile=work-sso`);
    expect(openAction?.url).toContain(`lease=${leaseId}`);
    expect(openAction?.url).toContain(`takeover=${receipt.takeoverId}`);

    // Verify Needs You / Inbox includes enriched pendingTakeovers with signed screenshotUrl & counts them in totalCount
    const headers = { authorization: `Bearer ${hub.apiToken}` };
    const inboxRes = await fetch(`${info.baseUrl}/api/v1/needs-you`, { headers });
    expect(inboxRes.status).toBe(200);
    const inbox = (await inboxRes.json()) as {
      pendingTakeovers: Array<{
        id: string;
        botName?: string;
        sessionTitle?: string;
        nodeName?: string;
        screenshotUrl?: string;
      }>;
      totalCount: number;
    };
    expect(inbox.pendingTakeovers).toHaveLength(1);
    expect(inbox.pendingTakeovers[0]?.id).toBe(receipt.takeoverId);
    expect(inbox.pendingTakeovers[0]?.botName).toBe("SSO-Helper-Bot");
    expect(inbox.pendingTakeovers[0]?.sessionTitle).toBe("Deploy Prod Dashboard");
    expect(inbox.pendingTakeovers[0]?.nodeName).toBe("node-tk-1");
    const signedShotUrl = inbox.pendingTakeovers[0]?.screenshotUrl;
    expect(signedShotUrl).toMatch(/^\/api\/v1\/artifacts\/.+\?token=/);
    expect(signedShotUrl).not.toContain(hub.apiToken);
    expect(inbox.totalCount).toBeGreaterThanOrEqual(1);

    // Verify signed screenshotUrl downloads 200 WITHOUT Bearer auth (cross-origin Tauri <img> support),
    // while unsigned /api/v1/artifacts/:id still returns 401 without auth
    const signedDl = await fetch(`${info.baseUrl}${signedShotUrl!}`);
    expect(signedDl.status).toBe(200);
    expect(signedDl.headers.get("content-type")).toContain("image/jpeg");
    const unsignedDl = await fetch(
      `${info.baseUrl}/api/v1/artifacts/${encodeURIComponent(receipt.screenshotArtifactId!)}`,
    );
    expect(unsignedDl.status).toBe(401);

    // Verify GET /api/v1/browser/takeovers returns enriched takeover with signed screenshotUrl
    const listRes = await fetch(`${info.baseUrl}/api/v1/browser/takeovers?status=open`, { headers });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      takeovers: Array<{ id: string; botName?: string; screenshotUrl?: string }>;
    };
    expect(listBody.takeovers).toHaveLength(1);
    expect(listBody.takeovers[0]?.botName).toBe("SSO-Helper-Bot");
    expect(listBody.takeovers[0]?.screenshotUrl).toMatch(/^\/api\/v1\/artifacts\/.+\?token=/);
    expect(listBody.takeovers[0]?.screenshotUrl).not.toContain(hub.apiToken);

    // Verify GET /api/v1/sessions/:id/events enriches browser_takeover_req with signed screenshotUrl
    // WITHOUT persisting any token into SQLite session_events
    const eventsRes = await fetch(`${info.baseUrl}/api/v1/sessions/${sess.id}/events`, { headers });
    expect(eventsRes.status).toBe(200);
    const eventsBody = (await eventsRes.json()) as {
      events: Array<{ kind: string; payload?: { screenshotUrl?: string } }>;
    };
    const apiTakeoverEvt = eventsBody.events.find((e) => e.kind === "browser_takeover_req");
    expect(apiTakeoverEvt?.payload?.screenshotUrl).toMatch(/^\/api\/v1\/artifacts\/.+\?token=/);
    expect(apiTakeoverEvt?.payload?.screenshotUrl).not.toContain(hub.apiToken);
    const rawDbTakeoverEvt = hub.orchestrator
      .listSessionEvents(sess.id)
      .find((e) => e.kind === "browser_takeover_req");
    expect((rawDbTakeoverEvt?.payload as { screenshotUrl?: unknown } | undefined)?.screenshotUrl).toBeUndefined();

    // Verify assistant_final commits -> session cleanly enters existing 'paused' status
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: turnReceipt.runId,
      generation: turnReceipt.generation,
      event: { type: "done", finalText: "Waiting for you to sign in." },
    });
    expect(hub.orchestrator.getSession(sess.id)?.status).toBe("paused");
    await ui.waitForMessage(
      (m) =>
        (m.event as { kind?: string; payload?: { status?: string } } | undefined)?.kind === "session_status" &&
        (m.event as { payload?: { status?: string } }).payload?.status === "paused",
    );

    // Verify 30m idle browser lease reaper skips lease with open takeover
    hub.browserLeases.touch(leaseId, { now: Date.now() - 40 * 60_000 });
    const reaped = await hub.reapIdleBrowserLeases(Date.now());
    expect(reaped).not.toContain(leaseId);
    expect(hub.browserLeases.get(leaseId)).toBeTruthy();

    // Verify IM owner-gating: non-owner cannot resolve, owner CAN resolve via callback
    expect(inboundHandler).toBeTruthy();
    const nonOwnerOutcome = await hub.channels.handleInbound({
      channelId: "im-mock",
      conversationKey: "chat-ops",
      threadKey: "thread-1",
      idempotencyKey: "im-non-owner-1",
      sender: { id: "guest-1", name: "Guest", isOwner: false },
      text: "",
      attachments: [],
      actionCallback: {
        actionId: "complete_takeover",
        payload: { kind: "browser_takeover", decision: "complete", takeoverId: receipt.takeoverId },
      },
      timestamp: Date.now(),
    });
    expect(nonOwnerOutcome.status).toBe("non_owner_action_blocked");
    expect(hub.orchestrator.getBrowserTakeover(receipt.takeoverId)?.status).toBe("waiting_human");

    const nonOwnerSlashOutcome = await hub.channels.handleInbound({
      channelId: "im-mock",
      conversationKey: "chat-ops",
      threadKey: "thread-1",
      idempotencyKey: "im-non-owner-slash-1",
      sender: { id: "guest-1", name: "Guest", isOwner: false },
      text: `/takeover complete ${receipt.takeoverId}`,
      attachments: [],
      timestamp: Date.now(),
    });
    expect(["non_owner_action_blocked", "non_owner_ignored"]).toContain(nonOwnerSlashOutcome.status);
    expect(hub.orchestrator.getBrowserTakeover(receipt.takeoverId)?.status).toBe("waiting_human");

    const ownerOutcome = await hub.channels.handleInbound({
      channelId: "im-mock",
      conversationKey: "chat-ops",
      threadKey: "thread-1",
      idempotencyKey: "im-owner-1",
      sender: { id: "owner-1", name: "Owner", isOwner: true },
      text: `/takeover complete ${receipt.takeoverId} Signed in from phone`,
      attachments: [],
      timestamp: Date.now(),
    });
    expect(ownerOutcome.status).toBe("action_handled");
    expect(hub.orchestrator.getBrowserTakeover(receipt.takeoverId)?.status).toBe("completed");
    expect(hub.orchestrator.getBrowserTakeover(receipt.takeoverId)?.resolvedBy).toBe("im-mock:owner-1");
    expect(hub.orchestrator.getSession(sess.id)?.status).toBe("running");
  });

  it("enforces fail-fast paused lease & interactiveProfileLock sibling-Bot blocking with auto-release on spectate, WS close, and TTL expiry", async () => {
    const dir = makeDir("nous-pr2-locks");
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      browserLeaseSweepIntervalMs: 0,
      interactiveProfileLockTtlMs: 120,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    let leaseSeq = 0;
    const node = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-lock-1",
      allowedRoots: [dir],
      onRpc: (method, params) => {
        if (method === "browser.acquire") {
          leaseSeq += 1;
          return {
            lease: {
              leaseId: `lease_${leaseSeq}`,
              profileId: params.profileId,
              sessionId: params.sessionId,
              tabIndex: leaseSeq,
              url: params.initialUrl,
              createdAt: Date.now(),
              owner: "bot",
            },
          };
        }
        if (method === "browser.action") {
          return { leaseId: params.leaseId, action: params.action, output: "action-ok" };
        }
        if (method === "browser.stream_start") {
          return {
            profileId: params.profileId,
            viewerId: params.viewerId,
            streamPort: 9333,
            maxFps: params.maxFps,
          };
        }
        return { ok: true };
      },
    });

    const bot = hub.orchestrator.createBot({
      name: "Lock-Bot",
      defaultNodeId: "node-lock-1",
      defaultProvider: "mock-acp",
      defaultModel: "mock-model",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const sessA = hub.orchestrator.createSession({ botId: bot.id });
    const sessB = hub.orchestrator.createSession({ botId: bot.id });

    const openA = await callMcpTool(info.baseUrl, hub, sessA.id, "nous_browser_open", {
      profileId: "work-sso",
      url: "https://app.example.com/a",
    });
    const leaseA = (openA.data as { leaseId: string }).leaseId;
    const openB = await callMcpTool(info.baseUrl, hub, sessB.id, "nous_browser_open", {
      profileId: "work-sso",
      url: "https://app.example.com/b",
    });
    const leaseB = (openB.data as { leaseId: string }).leaseId;

    // 1. Human interrupts Bot A via POST /api/v1/browser/takeovers (human_interrupt -> in_progress)
    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };
    const createRes = await fetch(`${info.baseUrl}/api/v1/browser/takeovers`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        sessionId: sessA.id,
        profileId: "work-sso",
        leaseId: leaseA,
        reason: "Human paused Bot A to enter 2FA",
        origin: "human_interrupt",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { takeover: { id: string; status: string } };
    expect(created.takeover.status).toBe("in_progress");

    const actionCallsBefore = node.calls.filter((c) => c.method === "browser.action").length;

    // Bot A fails fast with paused async_handoff receipt (ZERO browser.action RPC!)
    const pausedAct = await callMcpTool(info.baseUrl, hub, sessA.id, "nous_browser_act", {
      leaseId: leaseA,
      action: "click",
      target: "@e1",
    });
    expect(pausedAct.isError).toBe(false);
    expect(pausedAct.data).toMatchObject({
      paused: true,
      takeoverId: created.takeover.id,
      mode: "async_handoff",
    });

    const pausedInspect = await callMcpTool(info.baseUrl, hub, sessA.id, "nous_browser_inspect", {
      leaseId: leaseA,
      kind: "url",
    });
    expect(pausedInspect.isError).toBe(false);
    expect(pausedInspect.data).toMatchObject({
      paused: true,
      takeoverId: created.takeover.id,
      mode: "async_handoff",
    });

    // Sibling Bot B on the same profile is blocked by interactiveProfileLock (ZERO browser.action RPC!)
    const siblingBlockedAct = await callMcpTool(info.baseUrl, hub, sessB.id, "nous_browser_act", {
      leaseId: leaseB,
      action: "click",
      target: "@e2",
    });
    expect(siblingBlockedAct.isError).toBe(true);
    expect(siblingBlockedAct.text).toContain("PROFILE_IN_HUMAN_TAKEOVER");

    const siblingBlockedInspect = await callMcpTool(info.baseUrl, hub, sessB.id, "nous_browser_inspect", {
      leaseId: leaseB,
      kind: "snapshot",
    });
    expect(siblingBlockedInspect.isError).toBe(true);
    expect(siblingBlockedInspect.text).toContain("PROFILE_IN_HUMAN_TAKEOVER");

    expect(node.calls.filter((c) => c.method === "browser.action").length).toBe(actionCallsBefore);

    // Ephemeral open on sibling Bot B does NOT touch the persistent profile so it is NOT blocked
    const ephemOpen = await callMcpTool(info.baseUrl, hub, sessB.id, "nous_browser_open", {
      profileId: "work-sso",
      url: "https://public.example.com",
      ephemeral: true,
    });
    expect(ephemOpen.isError).toBe(false);

    // Complete takeover -> releases pause & lock -> both Bot A and Bot B can act again
    const compRes = await fetch(
      `${info.baseUrl}/api/v1/browser/takeovers/${encodeURIComponent(created.takeover.id)}/complete`,
      { method: "POST", headers, body: JSON.stringify({ runSsoProbe: false }) },
    );
    expect(compRes.status).toBe(200);
    const afterActB = await callMcpTool(info.baseUrl, hub, sessB.id, "nous_browser_act", {
      leaseId: leaseB,
      action: "get_url",
    });
    expect(afterActB.isError).toBe(false);

    // 2. Spectate WS does NOT lock profile; set_mode("interactive") acquires lock; set_mode("spectate") releases
    const viewer = connectWs(
      `${info.baseUrl.replace(/^http:/, "ws:")}/ws/browser/node-lock-1/work-sso?mode=spectate&token=${encodeURIComponent(hub.apiToken)}`,
    );
    await viewer.waitForOpen();
    await viewer.waitForMessage((m) => m.type === "stream_ready");
    expect(hub.getActiveInteractiveProfileLock("node-lock-1", "work-sso")).toBeUndefined();

    // Sibling Bot B works freely while viewer is spectating
    const spectateOk = await callMcpTool(info.baseUrl, hub, sessB.id, "nous_browser_act", {
      leaseId: leaseB,
      action: "get_url",
    });
    expect(spectateOk.isError).toBe(false);

    // Upgrade to interactive -> acquires interactiveProfileLock
    viewer.ws.send(JSON.stringify({ type: "set_mode", mode: "interactive" }));
    const modeStatus = await viewer.waitForMessage((m) => m.type === "status" && m.mode === "interactive");
    expect(modeStatus.pausedBotCount).toBe(2);
    expect(hub.getActiveInteractiveProfileLock("node-lock-1", "work-sso")).toBeTruthy();

    const blockedNow = await callMcpTool(info.baseUrl, hub, sessB.id, "nous_browser_act", {
      leaseId: leaseB,
      action: "get_url",
    });
    expect(blockedNow.isError).toBe(true);
    expect(blockedNow.text).toContain("PROFILE_IN_HUMAN_TAKEOVER");

    // Downgrade to spectate -> releases lock immediately
    viewer.ws.send(JSON.stringify({ type: "set_mode", mode: "spectate" }));
    await viewer.waitForMessage((m) => m.type === "status" && m.mode === "spectate");
    expect(hub.getActiveInteractiveProfileLock("node-lock-1", "work-sso")).toBeUndefined();

    // Upgrade again -> close WS -> auto-releases lock
    viewer.ws.send(JSON.stringify({ type: "set_mode", mode: "interactive" }));
    await viewer.waitForMessage((m) => m.type === "status" && m.mode === "interactive" && viewer.messages.length >= 4);
    expect(hub.getActiveInteractiveProfileLock("node-lock-1", "work-sso")).toBeTruthy();
    viewer.ws.close();
    await waitUntil(() => hub.getActiveInteractiveProfileLock("node-lock-1", "work-sso") === undefined);

    // 3. Inactivity TTL auto-releases lock (even while interactive WS stays open & idle)
    const idleViewer = connectWs(
      `${info.baseUrl.replace(/^http:/, "ws:")}/ws/browser/node-lock-1/work-sso?mode=interactive&token=${encodeURIComponent(hub.apiToken)}`,
    );
    await idleViewer.waitForOpen();
    await idleViewer.waitForMessage((m) => m.type === "stream_ready");
    expect(hub.getActiveInteractiveProfileLock("node-lock-1", "work-sso")).toBeTruthy();

    await new Promise((r) => setTimeout(r, 150));
    // Auto-release on access
    const afterTtlAct = await callMcpTool(info.baseUrl, hub, sessB.id, "nous_browser_act", {
      leaseId: leaseB,
      action: "get_url",
    });
    expect(afterTtlAct.isError).toBe(false);
    expect(hub.getActiveInteractiveProfileLock("node-lock-1", "work-sso")).toBeUndefined();
    idleViewer.ws.close();
  });

  it("enforces complete/cancel CAS 409, pre-complete SSO probe, generation fencing, Node restart lease re-acquire, early complete before assistant_final, and rollback/cancel/delete/expire cleanup", async () => {
    const dir = makeDir("nous-pr2-lifecycle");
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      browserLeaseSweepIntervalMs: 0,
      outboxPollMs: 15,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    let leaseSeq = 0;
    const node = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-lc-1",
      allowedRoots: [dir],
      onRpc: (method, params) => {
        if (method === "browser.acquire") {
          leaseSeq += 1;
          return {
            lease: {
              leaseId: `lease_${leaseSeq}`,
              profileId: params.profileId,
              sessionId: params.sessionId,
              tabIndex: leaseSeq,
              url: params.initialUrl,
              createdAt: Date.now(),
              owner: "bot",
            },
          };
        }
        if (method === "browser.sso_probe") {
          return {
            health: {
              profileId: params.profileId,
              status: "healthy",
              currentUrl: "https://dash.corp.example.com/home",
              checkedAt: Date.now(),
              detail: "Authenticated",
            },
          };
        }
        if (method === "browser.action") {
          return { leaseId: params.leaseId, action: params.action, output: "ok" };
        }
        return { ok: true };
      },
    });

    const bot = hub.orchestrator.createBot({
      name: "Lifecycle-Bot",
      defaultNodeId: "node-lc-1",
      defaultProvider: "mock-acp",
      defaultModel: "mock-model",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    // 1. Claim + Complete with same-tab SSO probe + CAS 409 + Idempotent continuation turn
    const sess1 = hub.orchestrator.createSession({ botId: bot.id });
    const open1 = await callMcpTool(info.baseUrl, hub, sess1.id, "nous_browser_open", {
      profileId: "work-sso",
      url: "https://sso.corp.example.com/login",
    });
    const lease1 = (open1.data as { leaseId: string }).leaseId;

    const req1 = await callMcpTool(info.baseUrl, hub, sess1.id, "nous_browser_request_takeover", {
      profileId: "work-sso",
      leaseId: lease1,
      reason: "Login needed",
      checkUrl: "https://dash.corp.example.com/home",
    });
    const tk1 = (req1.data as { takeoverId: string }).takeoverId;

    // Claim 404 on unknown id, 200 on real id
    const claim404 = await fetch(`${info.baseUrl}/api/v1/browser/takeovers/btk_missing/claim`, {
      method: "POST",
      headers,
    });
    expect(claim404.status).toBe(404);

    const claimOk = await fetch(`${info.baseUrl}/api/v1/browser/takeovers/${tk1}/claim`, {
      method: "POST",
      headers,
    });
    expect(claimOk.status).toBe(200);
    expect(((await claimOk.json()) as { takeover: { status: string } }).takeover.status).toBe("in_progress");

    const comp1 = await fetch(`${info.baseUrl}/api/v1/browser/takeovers/${tk1}/complete`, {
      method: "POST",
      headers,
      body: JSON.stringify({ runSsoProbe: true, note: "QR code scanned" }),
    });
    expect(comp1.status).toBe(200);
    const comp1Body = (await comp1.json()) as {
      ok: boolean;
      resumed: boolean;
      takeover: { status: string; ssoStatus?: string; resolvedUrl?: string; resumeDispatchedAt?: number };
      sso?: { status: string };
    };
    expect(comp1Body.ok).toBe(true);
    expect(comp1Body.resumed).toBe(true);
    expect(comp1Body.takeover.status).toBe("completed");
    expect(comp1Body.takeover.ssoStatus).toBe("healthy");
    expect(comp1Body.takeover.resolvedUrl).toBe("https://dash.corp.example.com/home");
    expect(comp1Body.sso?.status).toBe("healthy");
    expect(
      node.calls.some(
        (c) => c.method === "browser.sso_probe" && c.params.leaseId === lease1,
      ),
    ).toBe(true);
    expect(
      node.calls.some(
        (c) => c.method === "browser.resume_lease" && c.params.leaseId === lease1,
      ),
    ).toBe(true);

    // Continuation turn prompt & idempotency
    const sess1Events = hub.orchestrator.listSessionEvents(sess1.id);
    const resumeMsg = sess1Events.find(
      (e) => e.kind === "user_msg" && String((e.payload as { text?: string }).text).includes("[BROWSER_TAKEOVER_COMPLETED"),
    );
    expect(resumeMsg).toBeTruthy();
    expect(String((resumeMsg!.payload as { text: string }).text)).toContain(lease1);
    expect(String((resumeMsg!.payload as { text: string }).text)).toContain("QR code scanned");
    expect(hub.orchestrator.getBrowserTakeover(tk1)?.resumeDispatchedAt).toBeTruthy();
    // Second dispatch call is a strict no-op
    expect(await hub.dispatchPendingTakeoverResumes(sess1.id)).toBe(false);

    // CAS 409 on duplicate complete or cancel
    const dupComp = await fetch(`${info.baseUrl}/api/v1/browser/takeovers/${tk1}/complete`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(dupComp.status).toBe(409);
    expect(((await dupComp.json()) as { error: string }).error).toBe("TAKEOVER_ALREADY_RESOLVED");

    const dupCancel = await fetch(`${info.baseUrl}/api/v1/browser/takeovers/${tk1}/cancel`, {
      method: "POST",
      headers,
      body: JSON.stringify({ reason: "too late" }),
    });
    expect(dupCancel.status).toBe(409);

    // 2. Simulated NodeAgent restart: original lease disappears -> complete auto-reacquires fresh lease
    const sess2 = hub.orchestrator.createSession({ botId: bot.id });
    const open2 = await callMcpTool(info.baseUrl, hub, sess2.id, "nous_browser_open", {
      profileId: "work-sso",
      url: "https://dash.corp.example.com/start",
    });
    const oldLeaseId = (open2.data as { leaseId: string }).leaseId;
    const req2 = await callMcpTool(info.baseUrl, hub, sess2.id, "nous_browser_request_takeover", {
      profileId: "work-sso",
      leaseId: oldLeaseId,
      reason: "Re-login before restart",
      hintUrl: "https://dash.corp.example.com/start",
    });
    const tk2 = (req2.data as { takeoverId: string }).takeoverId;

    // Simulate Node restart reconnecting with empty activeBrowserLeases
    await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-lc-1",
      allowedRoots: [dir],
      keyPair: node.keyPair,
      activeBrowserLeases: [],
      onRpc: (method, params) => {
        if (method === "browser.acquire") {
          leaseSeq += 1;
          return {
            lease: {
              leaseId: `lease_reacquired_${leaseSeq}`,
              profileId: params.profileId,
              sessionId: params.sessionId,
              tabIndex: leaseSeq,
              url: params.initialUrl,
              createdAt: Date.now(),
              owner: "bot",
            },
          };
        }
        return { ok: true };
      },
    });
    expect(hub.browserLeases.get(oldLeaseId)).toBeUndefined();

    const comp2 = await fetch(`${info.baseUrl}/api/v1/browser/takeovers/${tk2}/complete`, {
      method: "POST",
      headers,
      body: JSON.stringify({ runSsoProbe: false }),
    });
    expect(comp2.status).toBe(200);
    const comp2Body = (await comp2.json()) as { resumed: boolean };
    expect(comp2Body.resumed).toBe(true);
    const reacquiredLeases = hub.browserLeases.listBySession(sess2.id);
    expect(reacquiredLeases).toHaveLength(1);
    expect(reacquiredLeases[0]!.leaseId).toMatch(/^lease_reacquired_/);
    const sess2Events = hub.orchestrator.listSessionEvents(sess2.id);
    const resumeMsg2 = sess2Events.find(
      (e) => e.kind === "user_msg" && String((e.payload as { text?: string }).text).includes(reacquiredLeases[0]!.leaseId),
    );
    expect(resumeMsg2).toBeTruthy();

    // 3. Human completes BEFORE assistant_final commits -> assistant_final flushes continuation turn (does NOT pause)
    const sess3 = hub.orchestrator.createSession({ botId: bot.id });
    const turn3 = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "req-early-1",
      sessionId: sess3.id,
      userPrompt: "Do task",
      cwd: dir,
    });
    const req3 = await callMcpTool(info.baseUrl, hub, sess3.id, "nous_browser_request_takeover", {
      profileId: "work-sso",
      reason: "Early takeover",
    });
    const tk3 = (req3.data as { takeoverId: string }).takeoverId;
    const compEarly = await fetch(`${info.baseUrl}/api/v1/browser/takeovers/${tk3}/complete`, {
      method: "POST",
      headers,
      body: JSON.stringify({ runSsoProbe: false }),
    });
    expect(compEarly.status).toBe(200);
    expect(((await compEarly.json()) as { resumed: boolean }).resumed).toBe(false);
    expect(hub.orchestrator.getBrowserTakeover(tk3)?.resumeDispatchedAt).toBeNull();

    // Now assistant_final commits -> immediately dispatches continuation turn!
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess3.id,
      runId: turn3.runId,
      generation: turn3.generation,
      event: { type: "done", finalText: "Done requesting." },
    });
    await waitUntil(() => Boolean(hub.orchestrator.getBrowserTakeover(tk3)?.resumeDispatchedAt));
    expect(hub.orchestrator.getSession(sess3.id)?.status).toBe("running");

    // 4. Generation fencing -> superseded, zero resume
    const sess4 = hub.orchestrator.createSession({ botId: bot.id });
    const tk4 = hub.orchestrator.createBrowserTakeover({
      sessionId: sess4.id,
      botId: bot.id,
      nodeId: "node-lc-1",
      profileId: "work-sso",
      origin: "bot_request",
      reason: "Stale generation takeover",
    });
    hub.coreDb.db.prepare("UPDATE sessions SET generation = generation + 1 WHERE id = ?").run(sess4.id);
    const compFenced = await fetch(`${info.baseUrl}/api/v1/browser/takeovers/${tk4.id}/complete`, {
      method: "POST",
      headers,
      body: JSON.stringify({ runSsoProbe: false }),
    });
    expect(compFenced.status).toBe(200);
    const fencedBody = (await compFenced.json()) as {
      resumed: boolean;
      supersededReason?: string;
      takeover: { status: string };
    };
    expect(fencedBody.takeover.status).toBe("superseded");
    expect(fencedBody.resumed).toBe(false);
    expect(fencedBody.supersededReason).toBe("generation_advanced");

    // 5. Cancel takeover -> dispatches [BROWSER_TAKEOVER_CANCELLED ...]
    const sess5 = hub.orchestrator.createSession({ botId: bot.id });
    const tk5 = hub.orchestrator.createBrowserTakeover({
      sessionId: sess5.id,
      botId: bot.id,
      nodeId: "node-lc-1",
      profileId: "work-sso",
      origin: "bot_request",
      reason: "Cancel test",
    });
    const cancelRes = await fetch(`${info.baseUrl}/api/v1/browser/takeovers/${tk5.id}/cancel`, {
      method: "POST",
      headers,
      body: JSON.stringify({ reason: "No credentials available" }),
    });
    expect(cancelRes.status).toBe(200);
    const cancelBody = (await cancelRes.json()) as { resumed: boolean; takeover: { status: string } };
    expect(cancelBody.takeover.status).toBe("cancelled");
    expect(cancelBody.resumed).toBe(true);
    const sess5Events = hub.orchestrator.listSessionEvents(sess5.id);
    expect(
      sess5Events.some(
        (e) =>
          e.kind === "user_msg" &&
          String((e.payload as { text?: string }).text).includes("[BROWSER_TAKEOVER_CANCELLED") &&
          String((e.payload as { text?: string }).text).includes("No credentials available"),
      ),
    ).toBe(true);

    // 6. Rollback, Cancel, Delete & Stale Sweeper cleanup
    const ui = connectWs(
      `${info.baseUrl.replace(/^http:/, "ws:")}/ws/ui?token=${encodeURIComponent(hub.apiToken)}`,
    );
    await ui.waitForOpen();

    // 6a. Rollback supersedes turn-1 takeover & releases lock
    const sessRb = hub.orchestrator.createSession({ botId: bot.id });
    const rbTurn = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "req-rb-1",
      sessionId: sessRb.id,
      userPrompt: "Turn 1",
      cwd: dir,
    });
    const rbCreate = await fetch(`${info.baseUrl}/api/v1/browser/takeovers`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        sessionId: sessRb.id,
        profileId: "rb-prof",
        origin: "human_interrupt",
      }),
    });
    const rbTkId = ((await rbCreate.json()) as { takeover: { id: string } }).takeover.id;
    expect(hub.getActiveInteractiveProfileLock("node-lc-1", "rb-prof")).toBeTruthy();
    hub.orchestrator.ingestTurnEvent({
      sessionId: sessRb.id,
      runId: rbTurn.runId,
      generation: rbTurn.generation,
      event: { type: "done", finalText: "Done turn 1" },
    });

    const rbRes = await fetch(`${info.baseUrl}/api/v1/sessions/${sessRb.id}/rollback`, {
      method: "POST",
      headers,
      body: JSON.stringify({ targetTurnIndex: 0, chatOnly: true }),
    });
    expect(rbRes.status).toBe(200);
    expect(hub.orchestrator.getBrowserTakeover(rbTkId)?.status).toBe("superseded");
    expect(hub.getActiveInteractiveProfileLock("node-lc-1", "rb-prof")).toBeUndefined();
    await ui.waitForMessage(
      (m) =>
        (m.event as { kind?: string; payload?: { reason?: string } } | undefined)?.kind ===
          "browser_takeovers_updated" &&
        (m.event as { payload?: { reason?: string } }).payload?.reason === "rollback",
    );

    // 6b. Session cancel cleans up takeover & lock
    const sessCan = hub.orchestrator.createSession({ botId: bot.id });
    await fetch(`${info.baseUrl}/api/v1/browser/takeovers`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        sessionId: sessCan.id,
        profileId: "can-prof",
        origin: "human_interrupt",
      }),
    });
    expect(hub.getActiveInteractiveProfileLock("node-lc-1", "can-prof")).toBeTruthy();
    const canSessRes = await fetch(`${info.baseUrl}/api/v1/sessions/${sessCan.id}/cancel`, {
      method: "POST",
      headers,
      body: JSON.stringify({ reason: "user_cancelled" }),
    });
    expect(canSessRes.status).toBe(200);
    expect(hub.getActiveInteractiveProfileLock("node-lc-1", "can-prof")).toBeUndefined();

    // 6c. Session delete removes takeover & lock
    const sessDel = hub.orchestrator.createSession({ botId: bot.id });
    const delCreate = await fetch(`${info.baseUrl}/api/v1/browser/takeovers`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        sessionId: sessDel.id,
        profileId: "del-prof",
        origin: "human_interrupt",
      }),
    });
    const delTkId = ((await delCreate.json()) as { takeover: { id: string } }).takeover.id;
    expect(hub.getActiveInteractiveProfileLock("node-lc-1", "del-prof")).toBeTruthy();
    const delRes = await fetch(`${info.baseUrl}/api/v1/sessions/${sessDel.id}`, {
      method: "DELETE",
      headers,
    });
    expect(delRes.status).toBe(200);
    expect(hub.orchestrator.getBrowserTakeover(delTkId)).toBeNull();
    expect(hub.getActiveInteractiveProfileLock("node-lc-1", "del-prof")).toBeUndefined();

    // 6d. Periodic sweeper expires stale takeovers & unpauses paused sessions
    const sessExp = hub.orchestrator.createSession({ botId: bot.id });
    const expTk = hub.orchestrator.createBrowserTakeover({
      sessionId: sessExp.id,
      botId: bot.id,
      nodeId: "node-lc-1",
      profileId: "exp-prof",
      origin: "bot_request",
      reason: "Will expire",
      expiresInMs: 1000,
    });
    hub.orchestrator.transitionSessionToPausedIfTakeoverOpen(sessExp.id);
    expect(hub.orchestrator.getSession(sessExp.id)?.status).toBe("paused");

    const sweepRes = await hub.sweepBrowserTakeoversAndLocks(Date.now() + 5000);
    expect(sweepRes.expiredTakeoverIds).toContain(expTk.id);
    expect(hub.orchestrator.getBrowserTakeover(expTk.id)?.status).toBe("expired");
    expect(hub.orchestrator.getSession(sessExp.id)?.status).toBe("idle");
  });

  it("supports multi-viewer real-ack /ws/browser proxy, strict spectate READ_ONLY_SPECTATE, set_mode upgrade, tabs/status/url routing, disconnect-during-stream_start stop, and 8-viewer cap", async () => {
    const dir = makeDir("nous-pr2-ws-proxy");
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      browserLeaseSweepIntervalMs: 0,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    let delayNextStreamStartResolve: (() => void) | null = null;
    let delayNextStreamStart = false;

    const node = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-ws-1",
      allowedRoots: [dir],
      onRpc: async (method, params) => {
        if (method === "browser.stream_start") {
          if (delayNextStreamStart) {
            delayNextStreamStart = false;
            await new Promise<void>((resolve) => {
              delayNextStreamStartResolve = resolve;
            });
          }
          return {
            profileId: params.profileId,
            viewerId: params.viewerId,
            streamPort: 9444,
            maxFps: params.maxFps,
          };
        }
        return { ok: true };
      },
    });

    // 1. Two concurrent viewers: v1 in spectate, v2 in interactive
    const v1 = connectWs(
      `${info.baseUrl.replace(/^http:/, "ws:")}/ws/browser/node-ws-1/work-sso?mode=spectate&maxFps=10&token=${encodeURIComponent(hub.apiToken)}`,
    );
    const v2 = connectWs(
      `${info.baseUrl.replace(/^http:/, "ws:")}/ws/browser/node-ws-1/work-sso?mode=interactive&maxFps=20&token=${encodeURIComponent(hub.apiToken)}`,
    );
    await Promise.all([v1.waitForOpen(), v2.waitForOpen()]);
    const ready1 = await v1.waitForMessage((m) => m.type === "stream_ready");
    const ready2 = await v2.waitForMessage((m) => m.type === "stream_ready");
    const vid1 = String(ready1.viewerId);
    const vid2 = String(ready2.viewerId);
    expect(vid1).toMatch(/^vw_/);
    expect(vid2).toMatch(/^vw_/);
    expect(vid1).not.toBe(vid2);
    expect(ready1.mode).toBe("spectate");
    expect(ready2.mode).toBe("interactive");
    expect(ready1.nodePlatform).toBe(HOST_PLATFORM);

    // Zero fabricated acks before clients send ack!
    expect(node.notifications.filter((n) => n.method === "browser.stream_ack")).toHaveLength(0);

    // Frame routing strictly per viewerId
    node.sendNotification(
      "browser.stream_frame",
      {
        type: "frame",
        profileId: "work-sso",
        viewerId: vid1,
        seq: 1,
        data: "ZnJhbWUx",
        mimeType: "image/jpeg",
        metadata: { deviceWidth: 1280, deviceHeight: 800 },
      },
      "stream",
    );
    node.sendNotification(
      "browser.stream_frame",
      {
        type: "frame",
        profileId: "work-sso",
        viewerId: vid2,
        seq: 1,
        data: "ZnJhbWUy",
        mimeType: "image/jpeg",
        metadata: { deviceWidth: 1280, deviceHeight: 800 },
      },
      "stream",
    );

    const f1 = await v1.waitForMessage((m) => m.type === "frame");
    const f2 = await v2.waitForMessage((m) => m.type === "frame");
    expect(f1.data).toBe("ZnJhbWUx");
    expect(f2.data).toBe("ZnJhbWUy");
    expect(v1.messages.filter((m) => m.type === "frame")).toHaveLength(1);
    expect(v2.messages.filter((m) => m.type === "frame")).toHaveLength(1);

    // Real ack from v1 ONLY forwards ack for vid1 (never vid2)
    v1.ws.send(JSON.stringify({ type: "ack", seq: 1 }));
    await waitUntil(
      () =>
        node.notifications.some(
          (n) => n.method === "browser.stream_ack" && n.params.viewerId === vid1 && n.params.seq === 1,
        ),
    );
    expect(
      node.notifications.filter((n) => n.method === "browser.stream_ack" && n.params.viewerId === vid2),
    ).toHaveLength(0);

    // browser.stream_event routing for tabs, status, url
    node.sendNotification("browser.stream_event", {
      profileId: "work-sso",
      viewerId: vid1,
      event: {
        type: "tabs",
        tabs: [
          { tabId: "t1", title: "Login", url: "https://sso.example.com", active: true, owner: "bot" },
        ],
      },
    });
    node.sendNotification("browser.stream_event", {
      profileId: "work-sso",
      viewerId: vid1,
      event: { type: "url", url: "https://sso.example.com/qr" },
    });
    node.sendNotification("browser.stream_event", {
      profileId: "work-sso",
      viewerId: vid1,
      event: { type: "status", connected: true, screencasting: true, viewportWidth: 1280, viewportHeight: 800 },
    });

    const tabsMsg = await v1.waitForMessage((m) => m.type === "tabs");
    expect((tabsMsg.tabs as Array<{ tabId: string }>)[0]?.tabId).toBe("t1");
    const urlMsg = await v1.waitForMessage((m) => m.type === "url");
    expect(urlMsg.url).toBe("https://sso.example.com/qr");
    const statusMsg = await v1.waitForMessage((m) => m.type === "status");
    expect(statusMsg.mode).toBe("spectate");
    expect(statusMsg.interactiveLockedByOther).toBe(true);
    expect(v2.messages.filter((m) => m.type === "url")).toHaveLength(0);

    // Spectate rejects input_mouse & insert_text with READ_ONLY_SPECTATE (ZERO forwarded!)
    v1.ws.send(
      JSON.stringify({ type: "input_mouse", eventType: "mousePressed", x: 100, y: 200, button: "left" }),
    );
    const roErr = await v1.waitForMessage((m) => m.type === "error" && m.code === "READ_ONLY_SPECTATE");
    expect(roErr.code).toBe("READ_ONLY_SPECTATE");
    expect(node.notifications.filter((n) => n.method === "browser.stream_input")).toHaveLength(0);

    // Runtime set_mode("interactive") allows ordered browser.stream_input notifications
    v1.ws.send(JSON.stringify({ type: "set_mode", mode: "interactive" }));
    await v1.waitForMessage((m) => m.type === "status" && m.mode === "interactive");
    v1.ws.send(JSON.stringify({ type: "insert_text", text: "密码123" }));
    await waitUntil(
      () =>
        node.notifications.some(
          (n) =>
            n.method === "browser.stream_input" &&
            n.params.viewerId === vid1 &&
            (n.params.event as { type?: string }).type === "insert_text",
        ),
    );

    // 2. Disconnect while browser.stream_start is in-flight -> immediately sends browser.stream_stop
    delayNextStreamStart = true;
    const vRace = connectWs(
      `${info.baseUrl.replace(/^http:/, "ws:")}/ws/browser/node-ws-1/race-prof?mode=spectate&token=${encodeURIComponent(hub.apiToken)}`,
    );
    await vRace.waitForOpen();
    await waitUntil(() =>
      node.calls.some((c) => c.method === "browser.stream_start" && c.params.profileId === "race-prof"),
    );
    const raceStartCall = node.calls.find(
      (c) => c.method === "browser.stream_start" && c.params.profileId === "race-prof",
    )!;
    const raceViewerId = String(raceStartCall.params.viewerId);

    // Close client BEFORE stream_start resolves
    vRace.ws.close();
    await new Promise((r) => setTimeout(r, 40));
    const releaseStart = delayNextStreamStartResolve as (() => void) | null;
    releaseStart?.();

    await waitUntil(() =>
      node.calls.some(
        (c) =>
          c.method === "browser.stream_stop" &&
          c.params.profileId === "race-prof" &&
          c.params.viewerId === raceViewerId,
      ),
    );

    // 3. Viewer cap (8/profile): 9th client gets TOO_MANY_VIEWERS & close 1013
    const capClients: WebSocket[] = [];
    for (let i = 0; i < MAX_BROWSER_VIEWERS_PER_PROFILE; i += 1) {
      const c = connectWs(
        `${info.baseUrl.replace(/^http:/, "ws:")}/ws/browser/node-ws-1/cap-prof?mode=spectate&token=${encodeURIComponent(hub.apiToken)}`,
      );
      await c.waitForOpen();
      await c.waitForMessage((m) => m.type === "stream_ready");
      capClients.push(c.ws);
    }

    const overflow = connectWs(
      `${info.baseUrl.replace(/^http:/, "ws:")}/ws/browser/node-ws-1/cap-prof?mode=spectate&token=${encodeURIComponent(hub.apiToken)}`,
    );
    const closeCodePromise = new Promise<number>((resolve) => {
      overflow.ws.once("close", (code) => resolve(code));
    });
    const overflowErr = await overflow.waitForMessage((m) => m.type === "error");
    expect(overflowErr.code).toBe("TOO_MANY_VIEWERS");
    expect(await closeCodePromise).toBe(1013);

    for (const c of capClients) c.close();
    v1.ws.close();
    v2.ws.close();
  });

  it("exposes tabs focus/close, navigate (scheme guard), profile meta merging, SSO meta persistence, owner-only doctor/sync with 409 mutex, and node.capabilities_update", async () => {
    const dir = makeDir("nous-pr2-rest");
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      browserLeaseSweepIntervalMs: 0,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    // Owner-only control plane: doctor sync MUST NEVER be registered in ControlledToolGateway / MCP!
    expect(hub.tools.listTools().some((t) => t.name.includes("doctor"))).toBe(false);

    let resolveDoctorSync: (() => void) | null = null;
    const node = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-ops-1",
      allowedRoots: [dir],
      capabilities: {
        agentBrowser: false,
        chromiumAvailable: true,
      },
      onRpc: async (method, params) => {
        if (method === "browser.list_profiles") {
          return {
            profiles: [
              {
                profileId: "work-sso",
                activeLeaseCount: 1,
                streamActive: false,
                daemonRunning: true,
              },
            ],
          };
        }
        if (method === "browser.focus_tab") {
          return { profileId: params.profileId, target: params.target, focused: true };
        }
        if (method === "browser.close_tab") {
          return {
            profileId: params.profileId,
            target: params.target,
            closed: true,
            releasedLeaseId: "lease_closed_by_tab",
          };
        }
        if (method === "browser.navigate") {
          return { profileId: params.profileId, action: params.action, url: params.url, output: "navigated" };
        }
        if (method === "browser.sso_probe") {
          return {
            profileId: params.profileId,
            status: "expired",
            currentUrl: "https://sso.corp.example.com/login?token=secret123",
            checkedAt: 1_760_000_000_000,
            detail: "Redirected to SSO login",
          };
        }
        if (method === "node.doctor_sync") {
          await new Promise<void>((resolve) => {
            resolveDoctorSync = resolve;
          });
          const updatedCaps: NodeCapabilities = {
            acpProviders: ["mock-acp"],
            herdrCore: false,
            agentBrowser: true,
            chromiumAvailable: true,
            agentBrowserVersion: "0.45.1",
            osSandbox: "none",
            cow: "none",
          };
          return {
            report: {
              scope: params.scope,
              platform: HOST_PLATFORM,
              arch: "x64",
              targetKey: `${HOST_PLATFORM}-x64`,
              dryRun: Boolean(params.dryRun),
              actions: [
                {
                  name: "agent-browser",
                  kind: "npm_package",
                  version: "0.45.1",
                  status: "installed",
                },
              ],
              allSynced: true,
              doctor: {
                platform: HOST_PLATFORM,
                arch: "x64",
                nodeVersion: process.version,
                osSandbox: "none",
                checks: [],
                capabilities: updatedCaps,
                healthy: true,
              },
              capabilities: updatedCaps,
            },
            capabilities: updatedCaps,
          };
        }
        return { ok: true };
      },
    });

    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    // 1. PUT profile meta + meta-only profile merging in GET /browser/profiles
    const putMeta1 = await fetch(`${info.baseUrl}/api/v1/nodes/node-ops-1/browser/profiles/work-sso/meta`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        checkUrl: "https://dash.corp.example.com/home",
        loginUrlPattern: "/login",
      }),
    });
    expect(putMeta1.status).toBe(200);
    const putMeta2 = await fetch(`${info.baseUrl}/api/v1/nodes/node-ops-1/browser/profiles/staging-sso/meta`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        checkUrl: "https://staging.corp.example.com",
      }),
    });
    expect(putMeta2.status).toBe(200);

    // SSO probe persists lastSsoStatus / redacted URL into browser_profiles_meta
    const probeRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-ops-1/browser/sso-probe`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        profileId: "work-sso",
        checkUrl: "https://dash.corp.example.com/home",
      }),
    });
    expect(probeRes.status).toBe(200);

    const profRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-ops-1/browser/profiles`, { headers });
    expect(profRes.status).toBe(200);
    const profBody = (await profRes.json()) as {
      profiles: Array<{
        profileId: string;
        meta?: { checkUrl?: string | null; lastSsoStatus?: string | null; lastSsoUrl?: string | null } | null;
        lastSsoHealth?: { status: string } | null;
      }>;
    };
    expect(profBody.profiles.map((p) => p.profileId)).toEqual(["work-sso", "staging-sso"]);
    const workProfile = profBody.profiles.find((p) => p.profileId === "work-sso")!;
    expect(workProfile.meta?.checkUrl).toBe("https://dash.corp.example.com/home");
    expect(workProfile.meta?.lastSsoStatus).toBe("expired");
    expect(workProfile.meta?.lastSsoUrl).not.toContain("secret123");
    expect(workProfile.lastSsoHealth?.status).toBe("expired");

    // 2. tabs/focus, tabs/close (drops releasedLeaseId), navigate (+ scheme guard)
    const focusRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-ops-1/browser/tabs/focus`, {
      method: "POST",
      headers,
      body: JSON.stringify({ profileId: "work-sso", target: "t1" }),
    });
    expect(focusRes.status).toBe(200);
    expect(((await focusRes.json()) as { focused: boolean }).focused).toBe(true);

    hub.browserLeases.register({
      leaseId: "lease_closed_by_tab",
      nodeId: "node-ops-1",
      profileId: "work-sso",
      sessionId: "web-takeover",
      allowedDomains: [],
      ephemeral: false,
      lastUsedAt: Date.now(),
      source: "api",
    });
    const closeTabRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-ops-1/browser/tabs/close`, {
      method: "POST",
      headers,
      body: JSON.stringify({ profileId: "work-sso", target: "t1" }),
    });
    expect(closeTabRes.status).toBe(200);
    expect(hub.browserLeases.get("lease_closed_by_tab")).toBeUndefined();

    const badNavRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-ops-1/browser/navigate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ profileId: "work-sso", action: "open", url: "file:///etc/passwd" }),
    });
    expect(badNavRes.status).toBe(400);
    expect(((await badNavRes.json()) as { error: string }).error).toBe("BROWSER_SCHEME_BLOCKED");

    const navRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-ops-1/browser/navigate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        profileId: "work-sso",
        action: "open",
        url: "https://dash.corp.example.com/settings",
      }),
    });
    expect(navRes.status).toBe(200);

    // 3. POST /api/v1/nodes/:nodeId/doctor/sync: 409 mutex, capabilities update, nodes_updated broadcast
    const ui = connectWs(
      `${info.baseUrl.replace(/^http:/, "ws:")}/ws/ui?token=${encodeURIComponent(hub.apiToken)}`,
    );
    await ui.waitForOpen();

    const sync1Promise = fetch(`${info.baseUrl}/api/v1/nodes/node-ops-1/doctor/sync`, {
      method: "POST",
      headers,
      body: JSON.stringify({ scope: "browser", dryRun: false }),
    });
    await waitUntil(() => resolveDoctorSync !== null);

    // Concurrent request hits 409 DOCTOR_SYNC_IN_PROGRESS
    const sync2Res = await fetch(`${info.baseUrl}/api/v1/nodes/node-ops-1/doctor/sync`, {
      method: "POST",
      headers,
      body: JSON.stringify({ scope: "browser" }),
    });
    expect(sync2Res.status).toBe(409);
    expect(((await sync2Res.json()) as { error: string }).error).toBe("DOCTOR_SYNC_IN_PROGRESS");

    const releaseSync = resolveDoctorSync as (() => void) | null;
    releaseSync?.();
    const sync1Res = await sync1Promise;
    expect(sync1Res.status).toBe(200);
    const sync1Body = (await sync1Res.json()) as {
      ok: boolean;
      capabilities: { agentBrowser: boolean; agentBrowserVersion?: string };
    };
    expect(sync1Body.ok).toBe(true);
    expect(sync1Body.capabilities.agentBrowser).toBe(true);
    expect(hub.orchestrator.getNode("node-ops-1")?.capabilities.agentBrowser).toBe(true);

    const nodesUpdatedEvt = await ui.waitForMessage(
      (m) => (m.event as { kind?: string } | undefined)?.kind === "nodes_updated",
    );
    expect(
      (nodesUpdatedEvt.event as { payload?: { capabilities?: { agentBrowser?: boolean } } }).payload
        ?.capabilities?.agentBrowser,
    ).toBe(true);

    // 4. Inbound node.capabilities_update notification refreshes persisted capabilities & broadcasts nodes_updated
    node.sendNotification("node.capabilities_update", {
      nodeId: "node-ops-1",
      capabilities: {
        acpProviders: ["mock-acp", "claude-code-acp"],
        herdrCore: true,
        agentBrowser: true,
        chromiumAvailable: true,
        agentBrowserVersion: "0.45.1",
        osSandbox: "none",
        cow: "none",
      },
      timestamp: Date.now(),
    });
    await waitUntil(() => hub.orchestrator.getNode("node-ops-1")?.capabilities.herdrCore === true);
    expect(hub.orchestrator.getNode("node-ops-1")?.capabilities.acpProviders).toContain("claude-code-acp");
  });
});
