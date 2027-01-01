import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import type { BrowserTabLease, NodeCapabilities } from "@nous/protocol";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";

const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

describe("Browser Headed/Attach Modes, Native-Window Takeover & Bounded Auto-Clear Poller", () => {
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
    throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
  }

  async function connectMockNode(opts: {
    wsUrl: string;
    nodeId: string;
    allowedRoots: string[];
    capabilities?: Partial<NodeCapabilities>;
    activeBrowserLeases?: BrowserTabLease[];
    keyPair?: { publicKeyPem: string; privateKeyPem: string };
    onRpc?: (method: string, params: Record<string, unknown>) => unknown | Promise<unknown>;
  }) {
    const keyPair = opts.keyPair ?? generateEd25519KeyPair();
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
      const timer = setTimeout(
        () => reject(new Error(`Mock node ${opts.nodeId} handshake timeout`)),
        5000,
      );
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
        }
      });
      ws.on("error", reject);
    });

    return { ws, keyPair, calls };
  }

  async function callMcpTool(
    baseUrl: string,
    hub: HubServer,
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ isError: boolean; text: string; data?: Record<string, unknown> }> {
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
    let data: Record<string, unknown> | undefined;
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      data = undefined;
    }
    return { isError: body.result.isError, text, data };
  }

  it("enforces Owner auth on /escalate and /focus-window, dispatches RPCs, updates lease registry, and upgrades open takeover handoff", async () => {
    const dir = makeDir("nous-headed-rest");
    const apiToken = "headed_owner_token_12345";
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
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    const mockNode = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-rest-gui",
      allowedRoots: [dir],
      capabilities: { hasGraphicalDesktop: true },
      onRpc: (method, params) => {
        if (method === "browser.acquire") {
          return {
            lease: {
              leaseId: "lease_rest_1",
              profileId: String(params.profileId ?? "work-sso"),
              sessionId: String(params.sessionId ?? ""),
              tabIndex: 0,
              url: String(params.initialUrl ?? "https://app.example.com"),
              createdAt: Date.now(),
              targetId: "T_REST_1",
              owner: "bot",
              launchMode: params.launchMode ?? "headless",
              inputMode: params.inputMode ?? "instant",
            },
          };
        }
        if (method === "browser.escalate_mode") {
          return {
            profileId: String(params.profileId),
            launchMode: "headed",
            inputMode: params.inputMode ?? "human",
            escalated: true,
            focused: Boolean(params.focusWindow),
            leaseIds: ["lease_rest_1"],
            leases: [
              {
                leaseId: "lease_rest_1",
                profileId: String(params.profileId),
                sessionId: sess.id,
                tabIndex: 0,
                url: "https://app.example.com",
                createdAt: Date.now(),
                targetId: "T_REST_1_HEADED",
                owner: "bot",
                launchMode: "headed",
                inputMode: params.inputMode ?? "human",
              },
            ],
          };
        }
        if (method === "browser.focus_window") {
          return {
            profileId: String(params.profileId),
            leaseId: typeof params.leaseId === "string" ? params.leaseId : undefined,
            focused: true,
            tabBroughtToFront: true,
            method: "osascript",
          };
        }
        if (method === "browser.pause_lease") {
          return { leaseId: params.leaseId, paused: true, takeoverId: params.takeoverId };
        }
        return { ok: true };
      },
    });

    const bot = hub.orchestrator.createBot({
      name: "rest-browser-bot",
      defaultNodeId: "node-rest-gui",
      defaultProvider: "mock-acp",
      defaultModel: "m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });
    const authHeaders = {
      authorization: `Bearer ${apiToken}`,
      "content-type": "application/json",
    };

    // 1. Unauthenticated requests are rejected with 401
    const unauthEsc = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-rest-gui/browser/profiles/work-sso/escalate`,
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) },
    );
    expect(unauthEsc.status).toBe(401);

    const unauthFocus = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-rest-gui/browser/profiles/work-sso/focus-window`,
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) },
    );
    expect(unauthFocus.status).toBe(401);

    // 2. Acquire lease via REST forwarding launchMode / inputMode / autoEscalateHeaded
    const leaseRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-rest-gui/browser/lease`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        profileId: "work-sso",
        sessionId: sess.id,
        initialUrl: "https://app.example.com",
        launchMode: "headless",
        inputMode: "smooth",
        autoEscalateHeaded: true,
      }),
    });
    expect(leaseRes.status).toBe(201);
    const acqCall = mockNode.calls.find((c) => c.method === "browser.acquire");
    expect(acqCall?.params.launchMode).toBe("headless");
    expect(acqCall?.params.inputMode).toBe("smooth");
    expect(acqCall?.params.autoEscalateHeaded).toBe(true);
    expect(hub.browserLeases.get("lease_rest_1")?.launchMode).toBe("headless");
    expect(hub.browserLeases.get("lease_rest_1")?.inputMode).toBe("smooth");

    // 3. Open takeover initially in canvas_stream / headless mode
    const tkRes = await fetch(`${info.baseUrl}/api/v1/browser/takeovers`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        sessionId: sess.id,
        nodeId: "node-rest-gui",
        profileId: "work-sso",
        leaseId: "lease_rest_1",
        reason: "Cloudflare challenge",
        origin: "bot_request",
        handoffKind: "canvas_stream",
        launchMode: "headless",
      }),
    });
    expect(tkRes.status).toBe(201);
    const tkCreated = (await tkRes.json()) as {
      takeover: { id: string; handoffKind: string; launchMode: string };
    };
    expect(tkCreated.takeover.handoffKind).toBe("canvas_stream");
    expect(tkCreated.takeover.launchMode).toBe("headless");

    // 4. Escalate via Owner REST endpoint -> updates lease registry AND upgrades open takeover handoff
    const escRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-rest-gui/browser/profiles/work-sso/escalate`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          leaseId: "lease_rest_1",
          targetMode: "headed",
          inputMode: "human",
          focusWindow: true,
        }),
      },
    );
    expect(escRes.status).toBe(200);
    const escBody = (await escRes.json()) as {
      profileId: string;
      launchMode: string;
      inputMode: string;
      escalated: boolean;
      focused: boolean;
      leaseIds: string[];
    };
    expect(escBody.launchMode).toBe("headed");
    expect(escBody.inputMode).toBe("human");
    expect(escBody.escalated).toBe(true);
    expect(escBody.focused).toBe(true);
    expect(escBody.leaseIds).toEqual(["lease_rest_1"]);

    const escRpc = mockNode.calls.find((c) => c.method === "browser.escalate_mode");
    expect(escRpc?.params).toMatchObject({
      profileId: "work-sso",
      leaseId: "lease_rest_1",
      targetMode: "headed",
      inputMode: "human",
      focusWindow: true,
    });

    // Lease registry updated to headed + human
    expect(hub.browserLeases.get("lease_rest_1")?.launchMode).toBe("headed");
    expect(hub.browserLeases.get("lease_rest_1")?.inputMode).toBe("human");

    // Open takeover upgraded to native_window + headed
    const updatedTk = hub.orchestrator.getBrowserTakeover(tkCreated.takeover.id);
    expect(updatedTk?.handoffKind).toBe("native_window");
    expect(updatedTk?.launchMode).toBe("headed");

    // 5. Focus window via Owner REST endpoint
    const focusRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-rest-gui/browser/profiles/work-sso/focus-window`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ leaseId: "lease_rest_1" }),
      },
    );
    expect(focusRes.status).toBe(200);
    const focusBody = (await focusRes.json()) as {
      profileId: string;
      leaseId: string;
      focused: boolean;
      tabBroughtToFront: boolean;
      method: string;
    };
    expect(focusBody.focused).toBe(true);
    expect(focusBody.tabBroughtToFront).toBe(true);
    expect(focusBody.method).toBe("osascript");

    const focusRpc = mockNode.calls.find((c) => c.method === "browser.focus_window");
    expect(focusRpc?.params).toEqual({ profileId: "work-sso", leaseId: "lease_rest_1" });
  });

  it("nous_browser_open forwards launchMode/inputMode/autoEscalateHeaded/cdpUrl and surfaces stateSummary.challenge with guidance", async () => {
    const dir = makeDir("nous-mcp-open-challenge");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      artifactDir: join(dir, "artifacts"),
      host: "127.0.0.1",
      port: 0,
      defaultCwd: dir,
      defaultUseSandbox: false,
      browserLeaseSweepIntervalMs: 0,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    let leaseSeq = 0;
    const mockNode = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-mcp-open",
      allowedRoots: [dir],
      capabilities: { hasGraphicalDesktop: true },
      onRpc: (method, params) => {
        if (method === "browser.acquire") {
          leaseSeq += 1;
          const isChallenge = String(params.initialUrl ?? "").includes("cf-protected");
          return {
            lease: {
              leaseId: `lease_open_${leaseSeq}`,
              profileId: String(params.profileId),
              sessionId: String(params.sessionId),
              tabIndex: leaseSeq - 1,
              url: String(params.initialUrl ?? "https://example.com"),
              createdAt: Date.now(),
              owner: "bot",
              launchMode: params.launchMode ?? "headless",
              inputMode: params.inputMode ?? "instant",
              ...(isChallenge
                ? {
                    challenge: {
                      detected: true,
                      kind: "cloudflare_turnstile",
                      url: "https://cf-protected.example.com/?__cf_chl_tk=abc",
                      title: "Just a moment...",
                      reason: "Cloudflare challenge interstitial title detected",
                      recommendedLaunchMode: "headed",
                      recommendedHandoffKind: "native_window",
                    },
                  }
                : {}),
            },
            initialSnapshot: isChallenge ? "Verify you are human" : "@e1 [button] Continue",
            stateSummary: {
              currentUrl: String(params.initialUrl ?? "https://example.com"),
              launchMode: params.launchMode ?? "headless",
              inputMode: params.inputMode ?? "instant",
              ...(isChallenge
                ? {
                    challenge: {
                      detected: true,
                      kind: "cloudflare_turnstile",
                      url: "https://cf-protected.example.com/?__cf_chl_tk=abc",
                      title: "Just a moment...",
                      reason: "Cloudflare challenge interstitial title detected",
                      recommendedLaunchMode: "headed",
                      recommendedHandoffKind: "native_window",
                    },
                  }
                : {}),
            },
          };
        }
        return { ok: true };
      },
    });

    const bot = hub.orchestrator.createBot({
      name: "open-bot",
      defaultNodeId: "node-mcp-open",
      defaultProvider: "mock-acp",
      defaultModel: "m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });

    // 1. Headless open hitting a challenge -> surfaces challenge + actionable guidance
    const res1 = await callMcpTool(info.baseUrl, hub, sess.id, "nous_browser_open", {
      profileId: "cf-profile",
      url: "https://cf-protected.example.com/",
      launchMode: "headless",
      inputMode: "smooth",
      autoEscalateHeaded: false,
    });
    expect(res1.isError).toBe(false);
    expect(res1.data?.launchMode).toBe("headless");
    expect(res1.data?.inputMode).toBe("smooth");
    expect((res1.data?.challenge as { detected?: boolean; kind?: string })?.detected).toBe(true);
    expect((res1.data?.challenge as { kind?: string })?.kind).toBe("cloudflare_turnstile");
    expect(String(res1.data?.challengeGuidance ?? "")).toContain('launchMode: "headed"');
    expect(String(res1.data?.challengeGuidance ?? "")).toContain("nous_browser_request_takeover");
    expect(String(res1.data?.challengeGuidance ?? "")).toContain("native_window");

    // 2. Attach mode forwards cdpUrl cleanly
    const res2 = await callMcpTool(info.baseUrl, hub, sess.id, "nous_browser_open", {
      profileId: "attach-profile",
      url: "https://normal.example.com/",
      launchMode: "attach",
      inputMode: "human",
      cdpUrl: "http://127.0.0.1:9222",
    });
    expect(res2.isError).toBe(false);
    expect(res2.data?.launchMode).toBe("attach");
    expect(res2.data?.inputMode).toBe("human");

    const attachAcquire = mockNode.calls.filter((c) => c.method === "browser.acquire")[1];
    expect(attachAcquire?.params).toMatchObject({
      profileId: "attach-profile",
      launchMode: "attach",
      inputMode: "human",
      cdpUrl: "http://127.0.0.1:9222",
    });

    // Verify lease registry preserves launchMode and inputMode
    expect(hub.browserLeases.get("lease_open_2")?.launchMode).toBe("attach");
    expect(hub.browserLeases.get("lease_open_2")?.inputMode).toBe("human");
  });

  it("nous_browser_request_takeover handles smart defaulting, headless->headed hot escalation on GUI node, focus_window on headed lease, and graceful fallback on non-GUI node", async () => {
    const dir = makeDir("nous-mcp-takeover-modes");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      artifactDir: join(dir, "artifacts"),
      host: "127.0.0.1",
      port: 0,
      defaultCwd: dir,
      defaultUseSandbox: false,
      browserLeaseSweepIntervalMs: 0,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    let guiLeaseSeq = 0;
    const guiNode = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-gui-1",
      allowedRoots: [dir],
      capabilities: { hasGraphicalDesktop: true },
      onRpc: (method, params) => {
        if (method === "browser.acquire") {
          guiLeaseSeq += 1;
          return {
            lease: {
              leaseId: `lease_gui_${guiLeaseSeq}`,
              profileId: String(params.profileId),
              sessionId: String(params.sessionId),
              tabIndex: guiLeaseSeq - 1,
              url: String(params.initialUrl ?? "https://example.com"),
              createdAt: Date.now(),
              owner: "bot",
              launchMode: params.launchMode ?? "headless",
              inputMode: params.inputMode ?? "instant",
            },
            initialSnapshot: "@e1 [button] Login",
          };
        }
        if (method === "browser.escalate_mode") {
          return {
            profileId: String(params.profileId),
            launchMode: "headed",
            inputMode: params.inputMode ?? "human",
            escalated: true,
            focused: Boolean(params.focusWindow),
            leaseIds: params.leaseId ? [String(params.leaseId)] : [],
          };
        }
        if (method === "browser.focus_window") {
          return {
            profileId: String(params.profileId),
            leaseId: typeof params.leaseId === "string" ? params.leaseId : undefined,
            focused: true,
            tabBroughtToFront: true,
            method: "osascript",
          };
        }
        if (method === "browser.pause_lease") {
          return { leaseId: params.leaseId, paused: true, takeoverId: params.takeoverId };
        }
        return { ok: true };
      },
    });

    const headlessNode = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-server-headless",
      allowedRoots: [dir],
      capabilities: {
        hasGraphicalDesktop: false,
        desktopCua: { available: false, provider: "none", backgroundInput: false, permissions: {} },
      },
      onRpc: (method, params) => {
        if (method === "browser.acquire") {
          return {
            lease: {
              leaseId: "lease_srv_1",
              profileId: String(params.profileId),
              sessionId: String(params.sessionId),
              tabIndex: 0,
              url: String(params.initialUrl ?? "https://example.com"),
              createdAt: Date.now(),
              owner: "bot",
              launchMode: "headless",
              inputMode: "instant",
            },
            initialSnapshot: "@e1 [button] Login",
          };
        }
        if (method === "browser.pause_lease") {
          return { leaseId: params.leaseId, paused: true, takeoverId: params.takeoverId };
        }
        return { ok: true };
      },
    });

    const botGui = hub.orchestrator.createBot({
      name: "gui-bot",
      defaultNodeId: "node-gui-1",
      defaultProvider: "mock-acp",
      defaultModel: "m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const sessGui1 = hub.orchestrator.createSession({ botId: botGui.id });
    const sessGui2 = hub.orchestrator.createSession({ botId: botGui.id });

    const botSrv = hub.orchestrator.createBot({
      name: "srv-bot",
      defaultNodeId: "node-server-headless",
      defaultProvider: "mock-acp",
      defaultModel: "m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const sessSrv = hub.orchestrator.createSession({ botId: botSrv.id });

    // Case A: Already-headed lease -> smart-defaults handoffKind to "native_window" and calls browser.focus_window
    const openHeaded = await callMcpTool(info.baseUrl, hub, sessGui1.id, "nous_browser_open", {
      profileId: "headed-prof",
      url: "https://sso.example.com/login",
      launchMode: "headed",
      inputMode: "human",
    });
    expect(openHeaded.isError).toBe(false);
    const headedLeaseId = String(openHeaded.data?.leaseId);

    const tkHeaded = await callMcpTool(
      info.baseUrl,
      hub,
      sessGui1.id,
      "nous_browser_request_takeover",
      {
        profileId: "headed-prof",
        leaseId: headedLeaseId,
        reason: "Complete 2FA in visible Chrome window",
      },
    );
    expect(tkHeaded.isError).toBe(false);
    expect(tkHeaded.data?.handoffKind).toBe("native_window");
    expect(tkHeaded.data?.launchMode).toBe("headed");
    expect(tkHeaded.data?.focusedWindow).toBe(true);
    expect(guiNode.calls.some((c) => c.method === "browser.focus_window")).toBe(true);
    expect(guiNode.calls.some((c) => c.method === "browser.escalate_mode")).toBe(false);

    const storedHeadedTk = hub.orchestrator.getBrowserTakeover(String(tkHeaded.data?.takeoverId));
    expect(storedHeadedTk?.handoffKind).toBe("native_window");
    expect(storedHeadedTk?.launchMode).toBe("headed");

    // Case B: Headless lease on GUI node + explicit handoffKind: "native_window" -> hot-escalates via browser.escalate_mode BEFORE pausing
    const openHeadless = await callMcpTool(info.baseUrl, hub, sessGui2.id, "nous_browser_open", {
      profileId: "escalate-prof",
      url: "https://cf.example.com/challenge",
      launchMode: "headless",
    });
    expect(openHeadless.isError).toBe(false);
    const headlessLeaseId = String(openHeadless.data?.leaseId);
    const callOffsetBeforeTakeover = guiNode.calls.length;

    const tkEscalated = await callMcpTool(
      info.baseUrl,
      hub,
      sessGui2.id,
      "nous_browser_request_takeover",
      {
        profileId: "escalate-prof",
        leaseId: headlessLeaseId,
        reason: "Solve Turnstile in native browser",
        handoffKind: "native_window",
      },
    );
    expect(tkEscalated.isError).toBe(false);
    expect(tkEscalated.data?.handoffKind).toBe("native_window");
    expect(tkEscalated.data?.launchMode).toBe("headed");
    expect(tkEscalated.data?.escalatedToHeaded).toBe(true);
    expect(tkEscalated.data?.focusedWindow).toBe(true);

    const takeoverCalls = guiNode.calls.slice(callOffsetBeforeTakeover).map((c) => c.method);
    const escIdx = takeoverCalls.indexOf("browser.escalate_mode");
    const pauseIdx = takeoverCalls.indexOf("browser.pause_lease");
    expect(escIdx).toBeGreaterThanOrEqual(0);
    expect(pauseIdx).toBeGreaterThan(escIdx);
    expect(hub.browserLeases.get(headlessLeaseId)?.launchMode).toBe("headed");

    // Case C: Non-GUI node + handoffKind: "native_window" -> falls back cleanly to "canvas_stream" without calling escalate_mode
    const openSrv = await callMcpTool(info.baseUrl, hub, sessSrv.id, "nous_browser_open", {
      profileId: "srv-prof",
      url: "https://login.example.com",
    });
    expect(openSrv.isError).toBe(false);

    const tkSrv = await callMcpTool(info.baseUrl, hub, sessSrv.id, "nous_browser_request_takeover", {
      profileId: "srv-prof",
      leaseId: "lease_srv_1",
      reason: "Login required on headless server",
      handoffKind: "native_window",
    });
    expect(tkSrv.isError).toBe(false);
    expect(tkSrv.data?.handoffKind).toBe("canvas_stream");
    expect(tkSrv.data?.launchMode).toBe("headless");
    expect(typeof tkSrv.data?.handoffFallbackNote).toBe("string");
    expect(headlessNode.calls.some((c) => c.method === "browser.escalate_mode")).toBe(false);
  });

  it("safe bounded auto-clear poller auto-completes via CAS on healthy SSO probe and does NOT false-positive while expired", async () => {
    const dir = makeDir("nous-autoclear-sso");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      artifactDir: join(dir, "artifacts"),
      host: "127.0.0.1",
      port: 0,
      defaultCwd: dir,
      defaultUseSandbox: false,
      browserLeaseSweepIntervalMs: 0,
      browserTakeoverAutoClearPollIntervalMs: 30,
      browserTakeoverAutoClearMaxTtlMs: 5_000,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    let probeCalls = 0;
    let ssoHealthy = false;
    const resumedRequests: Array<{ sessionId: string; userPrompt: string }> = [];

    await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-sso-poll",
      allowedRoots: [dir],
      capabilities: { hasGraphicalDesktop: true },
      onRpc: (method, params) => {
        if (method === "browser.acquire") {
          return {
            lease: {
              leaseId: "lease_sso_1",
              profileId: String(params.profileId),
              sessionId: String(params.sessionId),
              tabIndex: 0,
              url: "https://corp.example.com/login",
              createdAt: Date.now(),
              owner: "bot",
              launchMode: "headed",
              inputMode: "human",
            },
            initialSnapshot: "@e1 [button] Sign in",
          };
        }
        if (method === "browser.focus_window") {
          return { profileId: String(params.profileId), focused: true };
        }
        if (method === "browser.pause_lease") {
          return { leaseId: params.leaseId, paused: true };
        }
        if (method === "browser.resume_lease") {
          return { leaseId: params.leaseId, paused: false };
        }
        if (method === "browser.sso_probe") {
          probeCalls += 1;
          return {
            health: {
              profileId: String(params.profileId),
              status: ssoHealthy ? "healthy" : "expired",
              currentUrl: ssoHealthy
                ? "https://corp.example.com/dashboard"
                : "https://corp.example.com/login",
              checkedAt: Date.now(),
            },
          };
        }
        if (method === "session.run_turn") {
          resumedRequests.push({
            sessionId: String(params.sessionId ?? ""),
            userPrompt: String(params.userPrompt ?? ""),
          });
          return { accepted: true, runId: "run_auto_sso_1" };
        }
        return { ok: true };
      },
    });

    const bot = hub.orchestrator.createBot({
      name: "sso-auto-bot",
      defaultNodeId: "node-sso-poll",
      defaultProvider: "mock-acp",
      defaultModel: "m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });

    await callMcpTool(info.baseUrl, hub, sess.id, "nous_browser_open", {
      profileId: "corp-sso",
      url: "https://corp.example.com/login",
      launchMode: "headed",
    });

    const tkRes = await callMcpTool(info.baseUrl, hub, sess.id, "nous_browser_request_takeover", {
      profileId: "corp-sso",
      leaseId: "lease_sso_1",
      reason: "Please sign in to corp SSO",
      checkUrl: "https://corp.example.com/dashboard",
      loginUrlPattern: "/login",
      handoffKind: "native_window",
      autoResumeOnClear: true,
    });
    expect(tkRes.isError).toBe(false);
    const takeoverId = String(tkRes.data?.takeoverId);
    expect(tkRes.data?.autoResumeOnClear).toBe(true);

    // Wait for >=2 expired probes and confirm it stays waiting_human (no false positive!)
    await waitUntil(() => probeCalls >= 2, 2000);
    expect(hub.orchestrator.getBrowserTakeover(takeoverId)?.status).toBe("waiting_human");
    expect(resumedRequests.length).toBe(0);

    // Simulate user completing SSO login -> next probe returns healthy -> auto-completes + resumes!
    ssoHealthy = true;
    await waitUntil(
      () => hub.orchestrator.getBrowserTakeover(takeoverId)?.status === "completed",
      2500,
    );
    await waitUntil(() => resumedRequests.length === 1, 2500);

    const completed = hub.orchestrator.getBrowserTakeover(takeoverId);
    expect(completed?.status).toBe("completed");
    expect(completed?.resolvedBy).toBe("system:auto_clear");
    expect(completed?.ssoStatus).toBe("healthy");
    expect(completed?.resolvedUrl).toBe("https://corp.example.com/dashboard");
    expect(resumedRequests[0]?.sessionId).toBe(sess.id);
    expect(resumedRequests[0]?.userPrompt).toContain(takeoverId);

    // Ensure poller stopped and does not keep polling after completion
    const callsAfterComplete = probeCalls;
    await new Promise((r) => setTimeout(r, 120));
    expect(probeCalls).toBe(callsAfterComplete);
  });

  it("safe bounded auto-clear poller without checkUrl guards against challenge URLs/titles, auto-completes on clear, and stops on manual cancel or TTL cap", async () => {
    const dir = makeDir("nous-autoclear-challenge");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      artifactDir: join(dir, "artifacts"),
      host: "127.0.0.1",
      port: 0,
      defaultCwd: dir,
      defaultUseSandbox: false,
      browserLeaseSweepIntervalMs: 0,
      browserTakeoverAutoClearPollIntervalMs: 30,
      browserTakeoverAutoClearMaxTtlMs: 220,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    let listTabCalls = 0;
    let currentTabState: { url: string; title: string } = {
      url: "https://shop.example.com/item?__cf_chl_tk=token123",
      title: "Just a moment...",
    };
    const resumedSessionIds: string[] = [];

    await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-cf-poll",
      allowedRoots: [dir],
      capabilities: { hasGraphicalDesktop: true },
      onRpc: (method, params) => {
        if (method === "browser.acquire") {
          return {
            lease: {
              leaseId: String(params.profileId) === "ttl-prof" ? "lease_ttl_1" : "lease_cf_1",
              profileId: String(params.profileId),
              sessionId: String(params.sessionId),
              tabIndex: 0,
              url: String(params.initialUrl ?? "https://shop.example.com/item"),
              createdAt: Date.now(),
              owner: "bot",
              launchMode: "headed",
              inputMode: "human",
            },
            initialSnapshot: "Just a moment...",
          };
        }
        if (method === "browser.focus_window") {
          return { profileId: String(params.profileId), focused: true };
        }
        if (method === "browser.pause_lease") {
          return { leaseId: params.leaseId, paused: true };
        }
        if (method === "browser.resume_lease") {
          return { leaseId: params.leaseId, paused: false };
        }
        if (method === "browser.list_tabs") {
          listTabCalls += 1;
          const isTtl = String(params.profileId) === "ttl-prof";
          return {
            profileId: String(params.profileId),
            daemonRunning: true,
            tabs: [
              {
                tabId: isTtl ? "tab-ttl" : "tab-cf",
                title: isTtl ? "Verify you are human" : currentTabState.title,
                url: isTtl ? "https://blocked.example.com/captcha" : currentTabState.url,
                active: true,
                leaseId: isTtl ? "lease_ttl_1" : "lease_cf_1",
                owner: "bot",
              },
            ],
          };
        }
        if (method === "session.run_turn") {
          resumedSessionIds.push(String(params.sessionId ?? ""));
          return { accepted: true, runId: "run_cf_cleared" };
        }
        return { ok: true };
      },
    });

    const bot = hub.orchestrator.createBot({
      name: "cf-auto-bot",
      defaultNodeId: "node-cf-poll",
      defaultProvider: "mock-acp",
      defaultModel: "m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const sess1 = hub.orchestrator.createSession({ botId: bot.id });

    await callMcpTool(info.baseUrl, hub, sess1.id, "nous_browser_open", {
      profileId: "cf-prof",
      url: "https://shop.example.com/item?__cf_chl_tk=token123",
      launchMode: "headed",
    });

    const tk1 = await callMcpTool(info.baseUrl, hub, sess1.id, "nous_browser_request_takeover", {
      profileId: "cf-prof",
      leaseId: "lease_cf_1",
      reason: "Clear Cloudflare Turnstile",
      hintUrl: "https://shop.example.com/item?__cf_chl_tk=token123",
      handoffKind: "native_window",
      autoResumeOnClear: true,
    });
    const tk1Id = String(tk1.data?.takeoverId);

    // Still on challenge URL & title -> must NOT complete
    await waitUntil(() => listTabCalls >= 2, 1000);
    expect(hub.orchestrator.getBrowserTakeover(tk1Id)?.status).toBe("waiting_human");

    // URL changes to /item, but title is STILL "Access Denied" -> must NOT false-positive!
    currentTabState = {
      url: "https://shop.example.com/item",
      title: "Access Denied",
    };
    const beforeDeniedPoll = listTabCalls;
    await waitUntil(() => listTabCalls >= beforeDeniedPoll + 2, 1000);
    expect(hub.orchestrator.getBrowserTakeover(tk1Id)?.status).toBe("waiting_human");

    // Now challenge clears cleanly -> URL is clean https + title is normal + changed from challenge
    currentTabState = {
      url: "https://shop.example.com/item",
      title: "Shop Item Details",
    };
    await waitUntil(() => hub.orchestrator.getBrowserTakeover(tk1Id)?.status === "completed", 2000);
    await waitUntil(() => resumedSessionIds.includes(sess1.id), 2000);
    expect(hub.orchestrator.getBrowserTakeover(tk1Id)?.resolvedBy).toBe("system:auto_clear");

    // Now test bounded max TTL cap (220ms): poller stops automatically after TTL expires!
    const sess2 = hub.orchestrator.createSession({ botId: bot.id });
    await callMcpTool(info.baseUrl, hub, sess2.id, "nous_browser_open", {
      profileId: "ttl-prof",
      url: "https://blocked.example.com/captcha",
      launchMode: "headed",
    });
    const tk2 = await callMcpTool(info.baseUrl, hub, sess2.id, "nous_browser_request_takeover", {
      profileId: "ttl-prof",
      leaseId: "lease_ttl_1",
      reason: "Never cleared before TTL",
      handoffKind: "native_window",
      autoResumeOnClear: true,
    });
    const tk2Id = String(tk2.data?.takeoverId);
    expect(hub.orchestrator.getBrowserTakeover(tk2Id)?.status).toBe("waiting_human");

    // Wait past the 220ms max TTL cap, then ensure polling completely ceases
    await new Promise((r) => setTimeout(r, 320));
    const countAfterTtl = listTabCalls;
    await new Promise((r) => setTimeout(r, 120));
    expect(listTabCalls).toBe(countAfterTtl);
    expect(hub.orchestrator.getBrowserTakeover(tk2Id)?.status).toBe("waiting_human");

    // Manual cancel also stops any active auto-clear poller cleanly
    const sess3 = hub.orchestrator.createSession({ botId: bot.id });
    await callMcpTool(info.baseUrl, hub, sess3.id, "nous_browser_open", {
      profileId: "ttl-prof",
      url: "https://blocked.example.com/captcha",
      launchMode: "headed",
    });
    const tk3 = await callMcpTool(info.baseUrl, hub, sess3.id, "nous_browser_request_takeover", {
      profileId: "ttl-prof",
      leaseId: "lease_ttl_1",
      reason: "User will cancel manually",
      handoffKind: "native_window",
      autoResumeOnClear: true,
    });
    const tk3Id = String(tk3.data?.takeoverId);
    const cancelRes = await fetch(`${info.baseUrl}/api/v1/browser/takeovers/${encodeURIComponent(tk3Id)}/cancel`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${hub.apiToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ reason: "Cancelled by user" }),
    });
    expect(cancelRes.status).toBe(200);
    const countAfterCancel = listTabCalls;
    await new Promise((r) => setTimeout(r, 120));
    expect(listTabCalls).toBe(countAfterCancel);
    expect(hub.orchestrator.getBrowserTakeover(tk3Id)?.status).toBe("cancelled");
  });
});
