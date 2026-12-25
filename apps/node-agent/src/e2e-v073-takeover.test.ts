import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import type { ChannelAdapter } from "@nous/channel-sdk";
import { HubServer } from "@nous/hub";
import {
  BrowserBridge,
  type BrowserCliExecutor,
  type BrowserCliRunOptions,
} from "@nous/node-runtimes";
import type { OutboundResponse } from "@nous/protocol";
import { NodeAgent } from "./index.js";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const TSX_CLI = require.resolve("tsx/cli");
const MOCK_AGENT = join(__dirname, "..", "..", "..", "spikes", "src", "mock-acp-agent.ts");

const FAKE_JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

async function waitFor<T>(
  fn: () => T | Promise<T | null | undefined | false> | null | undefined | false,
  timeoutMs = 15_000,
  label = "condition",
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`waitFor(${label}) timed out after ${timeoutMs}ms`);
}

interface MockTab {
  tabId: string;
  targetId: string;
  label: string | null;
  title: string;
  url: string;
  active: boolean;
}

interface MockSessionState {
  running: boolean;
  tabs: MockTab[];
  seq: number;
}

interface RecordedCliCall {
  args: string[];
  stdin?: string;
}

function stripGlobalPrefix(args: string[]): {
  sessionName: string;
  cmdArgs: string[];
} {
  let sessionName = "default";
  let i = 0;
  while (i < args.length) {
    const token = args[i]!;
    if (token === "--session" && i + 1 < args.length) {
      sessionName = args[i + 1]!;
      i += 2;
      continue;
    }
    if ((token === "--profile" || token === "--allowed-domains") && i + 1 < args.length) {
      i += 2;
      continue;
    }
    if (token === "--observe") {
      i += 1;
      continue;
    }
    break;
  }
  return { sessionName, cmdArgs: args.slice(i) };
}

function createMockBrowserExecutor(opts: {
  streamPort?: number;
  onCommand?: (
    cmdArgs: string[],
    state: MockSessionState,
    runOpts?: BrowserCliRunOptions,
  ) => Promise<{ stdout: string; stderr: string } | null> | { stdout: string; stderr: string } | null;
} = {}): {
  executor: BrowserCliExecutor;
  calls: RecordedCliCall[];
  sessions: Map<string, MockSessionState>;
  getAllTabs: () => MockTab[];
} {
  const calls: RecordedCliCall[] = [];
  const sessions = new Map<string, MockSessionState>();
  let streamEnabled = Boolean(opts.streamPort);

  const getState = (sessionName: string): MockSessionState => {
    let state = sessions.get(sessionName);
    if (!state) {
      state = { running: false, tabs: [], seq: 0 };
      sessions.set(sessionName, state);
    }
    return state;
  };

  const executor: BrowserCliExecutor = {
    async run(args, _env, runOpts) {
      calls.push({ args: [...args], ...(runOpts?.stdin !== undefined ? { stdin: runOpts.stdin } : {}) });
      const { sessionName, cmdArgs } = stripGlobalPrefix(args);
      const state = getState(sessionName);

      if (opts.onCommand) {
        const overridden = await opts.onCommand(cmdArgs, state, runOpts);
        if (overridden !== null) {
          return overridden;
        }
      }

      if (cmdArgs[0] === "stream" && cmdArgs[1] === "status") {
        return {
          stdout: JSON.stringify({
            success: true,
            data: { enabled: streamEnabled, port: opts.streamPort ?? null },
          }),
          stderr: "",
        };
      }

      if (cmdArgs[0] === "stream" && cmdArgs[1] === "enable") {
        streamEnabled = true;
        return { stdout: "OK", stderr: "" };
      }

      if (cmdArgs[0] === "stream" && cmdArgs[1] === "disable") {
        streamEnabled = false;
        return { stdout: "OK", stderr: "" };
      }

      if (cmdArgs[0] === "batch") {
        return {
          stdout: JSON.stringify({ success: true, data: [{ success: true, data: { inserted: true } }] }),
          stderr: "",
        };
      }

      if (cmdArgs[0] === "get" && cmdArgs[1] === "cdp-url") {
        if (!state.running) {
          return {
            stdout: JSON.stringify({ success: false, data: null, error: "Browser not launched" }),
            stderr: "",
          };
        }
        return {
          stdout: JSON.stringify({
            success: true,
            data: { cdpUrl: `ws://127.0.0.1:9222/devtools/browser/${sessionName}` },
          }),
          stderr: "",
        };
      }

      if (cmdArgs[0] === "open") {
        const url = cmdArgs[cmdArgs.length - 1] ?? "about:blank";
        state.running = true;
        const active = state.tabs.find((t) => t.active);
        if (active) {
          active.url = url;
        } else {
          state.seq += 1;
          state.tabs.push({
            tabId: `t${state.seq}`,
            targetId: `tgt-${state.seq}`,
            label: null,
            title: "Initial",
            url,
            active: true,
          });
        }
        return { stdout: `Opened ${url}`, stderr: "" };
      }

      if (cmdArgs[0] === "back" || cmdArgs[0] === "forward" || cmdArgs[0] === "reload") {
        return { stdout: `OK:${cmdArgs[0]}`, stderr: "" };
      }

      if (cmdArgs[0] === "tab" && cmdArgs[1] === "new") {
        state.running = true;
        const labelIdx = cmdArgs.indexOf("--label");
        const label = labelIdx >= 0 ? (cmdArgs[labelIdx + 1] ?? null) : null;
        const url = cmdArgs[cmdArgs.length - 1] ?? "about:blank";
        for (const t of state.tabs) t.active = false;
        state.seq += 1;
        state.tabs.push({
          tabId: `t${state.seq}`,
          targetId: `tgt-${state.seq}`,
          label,
          title: `Tab ${label ?? state.seq}`,
          url,
          active: true,
        });
        return { stdout: "OK", stderr: "" };
      }

      if (cmdArgs[0] === "tab" && cmdArgs[1] === "list") {
        return {
          stdout: JSON.stringify({ success: true, data: { tabs: state.tabs } }),
          stderr: "",
        };
      }

      if (cmdArgs[0] === "tab" && cmdArgs[1] === "close") {
        const handle = cmdArgs[2];
        state.tabs = state.tabs.filter(
          (t) => t.targetId !== handle && t.tabId !== handle && t.label !== handle,
        );
        if (state.tabs.length > 0 && !state.tabs.some((t) => t.active)) {
          state.tabs[state.tabs.length - 1]!.active = true;
        }
        return { stdout: "OK", stderr: "" };
      }

      if (cmdArgs[0] === "tab" && cmdArgs.length === 2) {
        const handle = cmdArgs[1];
        for (const t of state.tabs) {
          t.active = t.label === handle || t.targetId === handle || t.tabId === handle;
        }
        return { stdout: "OK", stderr: "" };
      }

      if (cmdArgs[0] === "close") {
        state.running = false;
        state.tabs = [];
        return { stdout: "Closed", stderr: "" };
      }

      if (cmdArgs[0] === "get" && cmdArgs[1] === "url") {
        const active = state.tabs.find((t) => t.active) ?? state.tabs[0];
        return { stdout: active?.url ?? "about:blank", stderr: "" };
      }

      if (cmdArgs[0] === "snapshot") {
        return {
          stdout: '[button @e1 "Sign In"] [textbox @e2 "OTP Code"]',
          stderr: "",
        };
      }

      if (cmdArgs[0] === "screenshot") {
        const outPath = cmdArgs[cmdArgs.length - 1]!;
        writeFileSync(outPath, FAKE_JPEG_BYTES);
        return {
          stdout: JSON.stringify({ success: true, data: { path: outPath } }),
          stderr: "",
        };
      }

      return { stdout: `OK:${cmdArgs[0] ?? "noop"}`, stderr: "" };
    },
  };

  const getAllTabs = (): MockTab[] => {
    const out: MockTab[] = [];
    for (const s of sessions.values()) {
      out.push(...s.tabs);
    }
    return out;
  };

  return { executor, calls, sessions, getAllTabs };
}

interface FakeStreamConnection {
  id: number;
  ws: WebSocket;
  url: string;
  received: Array<Record<string, unknown>>;
  framesSent: number[];
  closed: boolean;
}

async function createFakeStreamServer(opts: {
  getTabs: () => MockTab[];
  getCurrentUrl: () => string;
  injectSecretBroadcasts?: boolean;
}): Promise<{
  port: number;
  connections: FakeStreamConnection[];
  close: () => Promise<void>;
}> {
  const connections: FakeStreamConnection[] = [];
  let nextId = 1;
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((r) => wss.once("listening", () => r()));
  const port = (wss.address() as { port: number }).port;

  wss.on("connection", (ws, req) => {
    const conn: FakeStreamConnection = {
      id: nextId++,
      ws,
      url: req.url ?? "/",
      received: [],
      framesSent: [],
      closed: false,
    };
    connections.push(conn);

    // Emit initial agent-browser@0.45.1 sequence: status, tabs, url, (optional secret noise), frame(1)
    ws.send(
      JSON.stringify({
        type: "status",
        connected: true,
        screencasting: true,
        recording: false,
        viewportWidth: 1280,
        viewportHeight: 720,
        engine: "chrome",
      }),
    );
    ws.send(
      JSON.stringify({
        type: "tabs",
        timestamp: Date.now(),
        tabs: opts.getTabs().map((t) => ({
          ...t,
          type: "page",
          keep: "live",
        })),
      }),
    );
    ws.send(
      JSON.stringify({
        type: "url",
        url: opts.getCurrentUrl(),
        timestamp: Date.now(),
      }),
    );

    if (opts.injectSecretBroadcasts) {
      // Security probe: agent-browser broadcasts `command`/`clipboard`/`result` to all clients;
      // BrowserBridge MUST strictly drop these so secrets never reach Web viewers!
      ws.send(
        JSON.stringify({
          type: "command",
          action: "keyboard",
          params: { subaction: "insertText", text: "UPSTREAM_LEAKED_CMD_SECRET_999" },
        }),
      );
      ws.send(
        JSON.stringify({
          type: "clipboard",
          text: "UPSTREAM_LEAKED_CLIPBOARD_SECRET_888",
        }),
      );
      ws.send(
        JSON.stringify({
          type: "result",
          data: { secret: "UPSTREAM_LEAKED_RESULT_SECRET_777" },
        }),
      );
    }

    conn.framesSent.push(1);
    ws.send(
      JSON.stringify({
        type: "frame",
        seq: 1,
        data: Buffer.from(`jpeg-conn-${conn.id}-frame-1`).toString("base64"),
        metadata: { deviceWidth: 1280, deviceHeight: 720, timestamp: Date.now() },
      }),
    );

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf-8")) as Record<string, unknown>;
      conn.received.push(msg);
      // STRICT per-connection real-ack pacing: advance ONLY THIS viewer on its own ack!
      if (msg.type === "ack" && typeof msg.seq === "number") {
        const nextSeq = msg.seq + 1;
        conn.framesSent.push(nextSeq);
        ws.send(
          JSON.stringify({
            type: "frame",
            seq: nextSeq,
            data: Buffer.from(`jpeg-conn-${conn.id}-frame-${nextSeq}`).toString("base64"),
            metadata: { deviceWidth: 1280, deviceHeight: 720, timestamp: Date.now() },
          }),
        );
      }
    });

    ws.on("close", () => {
      conn.closed = true;
    });
  });

  return {
    port,
    connections,
    close: async () => {
      for (const c of connections) {
        try {
          c.ws.close();
        } catch {
          // ignore
        }
      }
      await new Promise<void>((r) => wss.close(() => r()));
    },
  };
}

async function connectWsWithBuffer(
  url: string,
  headers: Record<string, string>,
): Promise<{
  ws: WebSocket;
  messages: Array<Record<string, unknown>>;
}> {
  const messages: Array<Record<string, unknown>> = [];
  const ws = new WebSocket(url, { headers });
  // CRITICAL (`AGENTS.md` §5): attach `message` listener BEFORE awaiting `open`!
  ws.on("message", (raw) => {
    try {
      messages.push(JSON.parse(raw.toString("utf-8")) as Record<string, unknown>);
    } catch {
      // ignore non-JSON
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  return { ws, messages };
}

async function callMcpTool(
  hub: HubServer,
  baseUrl: string,
  sessionId: string,
  toolName: string,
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
      id: `mcp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });
  expect(res.status).toBe(200);
  const payload = (await res.json()) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
    error?: { message?: string };
  };
  if (payload.error) {
    return { isError: true, text: payload.error.message ?? JSON.stringify(payload.error) };
  }
  const text = payload.result?.content?.[0]?.text ?? "";
  let data: Record<string, unknown> | undefined;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      data = parsed as Record<string, unknown>;
    }
  } catch {
    data = undefined;
  }
  return {
    isError: Boolean(payload.result?.isError),
    text,
    data,
  };
}

async function listMcpTools(
  hub: HubServer,
  baseUrl: string,
  sessionId: string,
): Promise<Array<{ name: string }>> {
  const token = hub.tools.signSessionToken(sessionId);
  const res = await fetch(`${baseUrl}/mcp/v1/sessions/${encodeURIComponent(sessionId)}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: `mcp_list_${Date.now()}`,
      method: "tools/list",
      params: {},
    }),
  });
  expect(res.status).toBe(200);
  const payload = (await res.json()) as {
    result?: { tools?: Array<{ name: string }> };
  };
  return payload.result?.tools ?? [];
}

describe("v0.7.3 PR-2 Multi-Component E2E: Browser Takeover Center, Multi-Viewer Real-Ack, Human Interrupt, Restart Survival & Doctor Sync", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // Ensure all cleanups execute
      }
    }
  });

  function makeWorkRoot(prefix: string): string {
    const raw = join(
      tmpdir(),
      `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    );
    mkdirSync(raw, { recursive: true });
    const real = realpathSync(raw);
    cleanups.push(() =>
      rmSync(real, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }),
    );
    return real;
  }

  it("1. Full Bot Takeover Loop: async handoff -> paused session + Needs You + IM card (no apiToken) -> spectate/interactive lock -> zero-argv CJK/secret insert_text -> complete + idempotent continuation turn", async () => {
    const workRoot = makeWorkRoot("nous-v073-pr2-loop");
    const profilesDir = join(workRoot, "profiles");
    let currentTabUrl = "https://sso.corp.test/login";
    let failInsertTextOnce = false;

    let getTabsRef: () => MockTab[] = () => [];
    const fakeStream = await createFakeStreamServer({
      getTabs: () => getTabsRef(),
      getCurrentUrl: () => currentTabUrl,
      injectSecretBroadcasts: true,
    });
    cleanups.push(() => fakeStream.close());

    const mock = createMockBrowserExecutor({
      streamPort: fakeStream.port,
      onCommand(cmdArgs, _state, runOpts) {
        if (cmdArgs[0] === "batch" && failInsertTextOnce) {
          failInsertTextOnce = false;
          throw new Error(
            `batch inserttext failed with stdin=${runOpts?.stdin ?? ""} secret=LEAKED_BATCH_SECRET`,
          );
        }
        return null;
      },
    });
    getTabsRef = mock.getAllTabs;

    const sentImMessages: OutboundResponse[] = [];
    const mockChannel: ChannelAdapter = {
      id: "mock-im",
      capabilities: {
        streamingEdit: false,
        richCards: true,
        interactiveButtons: true,
        threads: true,
        attachments: false,
        recall: false,
        maxMessageBytes: 4000,
      },
      start: async () => undefined,
      stop: async () => undefined,
      send: async (resp) => {
        sentImMessages.push(resp);
        return { externalMessageId: `im_${sentImMessages.length}` };
      },
    };

    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      port: 0,
      outboxPollMs: 20,
      defaultCwd: workRoot,
      defaultUseSandbox: false,
    });
    hub.registerChannel(mockChannel);
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const browserBridge = new BrowserBridge({
      binaryPath: "mock-agent-browser",
      profilesDir,
      executor: mock.executor,
    });
    const agent = new NodeAgent({
      nodeId: "node-pr2-loop",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir: join(workRoot, "keys"),
      allowedRoots: [workRoot],
      browserBridge,
      providers: [
        {
          id: "mock-acp",
          command: process.execPath,
          args: [TSX_CLI, MOCK_AGENT],
        },
      ],
    });
    await agent.start();
    cleanups.push(() => agent.stop());

    const authHeaders = { authorization: `Bearer ${hub.apiToken}` };
    const botA = hub.orchestrator.createBot({
      name: "takeover-bot-a",
      defaultNodeId: "node-pr2-loop",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: workRoot,
    });
    const botB = hub.orchestrator.createBot({
      name: "sibling-bot-b",
      defaultNodeId: "node-pr2-loop",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: workRoot,
    });
    const sessA = hub.orchestrator.createSession({ botId: botA.id });
    const sessB = hub.orchestrator.createSession({ botId: botB.id });

    // Bind mock IM channel to Bot A's session so takeover card is dispatched
    hub.orchestrator.upsertChannelBinding("mock-im", "conv-takeover-1", sessA.id, {
      conversationKey: "conv-takeover-1",
    });

    // Bot A and sibling Bot B both open leases on the same persistent profile `work-sso`
    const openA = await callMcpTool(hub, hubInfo.baseUrl, sessA.id, "nous_browser_open", {
      profileId: "work-sso",
      url: "https://sso.corp.test/login",
    });
    expect(openA.isError).toBe(false);
    const leaseA = String(openA.data?.leaseId ?? "");
    expect(leaseA).toBeTruthy();

    const openB = await callMcpTool(hub, hubInfo.baseUrl, sessB.id, "nous_browser_open", {
      profileId: "work-sso",
      url: "https://docs.corp.test/page",
    });
    expect(openB.isError).toBe(false);
    const leaseB = String(openB.data?.leaseId ?? "");
    expect(leaseB).toBeTruthy();

    // Bot A runs Turn 1 and invokes `nous_browser_request_takeover` via real Hub MCP over HTTP
    const takeoverToolArgs = {
      profileId: "work-sso",
      leaseId: leaseA,
      reason: "Corporate SSO session expired; please scan QR code",
      hintUrl: "https://sso.corp.test/login?token=HINT_URL_SECRET_555",
      checkUrl: "https://app.corp.test/dashboard",
      loginUrlPattern: "/login",
    };
    const turn1Res = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sessA.id}/turns`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": "pr2-loop-t1",
        "x-caller-id": "e2e-pr2",
        ...authHeaders,
      },
      body: JSON.stringify({
        userPrompt: `Need login [MCP_CALL:nous_browser_request_takeover|${JSON.stringify(takeoverToolArgs)}]`,
        cwd: workRoot,
        useSandbox: false,
      }),
    });
    expect(turn1Res.status).toBe(202);

    // Wait for Turn 1 to finish and session to cleanly enter `paused` state
    await waitFor(() => {
      const s = hub.orchestrator.getSession(sessA.id);
      return s?.status === "paused" ? s : null;
    }, 15_000, "sessA paused after takeover request");

    // Verify durable `browser_takeover_req` event on sessA
    const eventsAfterReq = hub.orchestrator.listSessionEvents(sessA.id);
    const reqEvent = eventsAfterReq.find((e) => e.kind === "browser_takeover_req");
    expect(reqEvent).toBeDefined();

    // Verify Needs You / Inbox includes pendingTakeovers & counts it in totalCount
    const needsYou = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/needs-you`, { headers: authHeaders })
    ).json()) as {
      totalCount: number;
      pendingTakeovers: Array<{
        id: string;
        sessionId: string;
        profileId: string;
        leaseId?: string | null;
        status: string;
      }>;
    };
    expect(needsYou.pendingTakeovers.length).toBeGreaterThanOrEqual(1);
    const takeover = needsYou.pendingTakeovers.find((t) => t.sessionId === sessA.id)!;
    expect(takeover).toBeDefined();
    expect(takeover.profileId).toBe("work-sso");
    expect(takeover.leaseId).toBe(leaseA);
    expect(takeover.status).toBe("waiting_human");
    expect(needsYou.totalCount).toBeGreaterThanOrEqual(needsYou.pendingTakeovers.length);

    // Verify NodeAgent paused `leaseA`
    expect(agent.browser.isLeasePaused(leaseA)).toBe(true);

    // Verify mock IM channel received takeover card WITHOUT leaking apiToken or hint secret
    const imCard = await waitFor(
      () => sentImMessages.find((m) => JSON.stringify(m).includes(takeover.id)),
      10_000,
      "IM takeover card sent",
    );
    const imSerialized = JSON.stringify(imCard);
    expect(imSerialized).toContain("#/browser");
    expect(imSerialized).not.toContain(hub.apiToken);
    expect(imSerialized).not.toContain("HINT_URL_SECRET_555");

    // Connect `/ws/browser` in `spectate` mode first
    const { ws: viewerWs, messages: viewerMsgs } = await connectWsWithBuffer(
      `ws://127.0.0.1:${hubInfo.port}/ws/browser/node-pr2-loop/work-sso?maxFps=15&mode=spectate&lease=${encodeURIComponent(
        leaseA,
      )}&takeover=${encodeURIComponent(takeover.id)}`,
      authHeaders,
    );
    cleanups.push(() => viewerWs.close());

    // Wait for stream_ready, status, tabs, url, and frame(1)
    await waitFor(
      () =>
        viewerMsgs.some((m) => m.type === "stream_ready") &&
        viewerMsgs.some((m) => m.type === "status") &&
        viewerMsgs.some((m) => m.type === "tabs") &&
        viewerMsgs.some((m) => m.type === "url") &&
        viewerMsgs.some((m) => m.type === "frame" && m.seq === 1),
      10_000,
      "initial spectate stream events",
    );

    // Verify `tabs` event is enriched with `owner: "bot"` and `paused: true` for leaseA
    const tabsEvent = viewerMsgs.find((m) => m.type === "tabs") as {
      tabs: Array<{ leaseId?: string | null; owner?: string; paused?: boolean }>;
    };
    const botTab = tabsEvent.tabs.find((t) => t.leaseId === leaseA);
    expect(botTab).toBeDefined();
    expect(botTab?.owner).toBe("bot");
    expect(botTab?.paused).toBe(true);

    // CRITICAL SECURITY CHECK: Upstream `command`/`clipboard`/`result` secrets were STRICTLY DROPPED!
    const allViewerJson = JSON.stringify(viewerMsgs);
    expect(allViewerJson).not.toContain("UPSTREAM_LEAKED_CMD_SECRET_999");
    expect(allViewerJson).not.toContain("UPSTREAM_LEAKED_CLIPBOARD_SECRET_888");
    expect(allViewerJson).not.toContain("UPSTREAM_LEAKED_RESULT_SECRET_777");

    // Spectate mode MUST reject mouse input with READ_ONLY_SPECTATE
    viewerWs.send(
      JSON.stringify({
        type: "input_mouse",
        eventType: "mousePressed",
        x: 200,
        y: 120,
        button: "left",
        clickCount: 1,
      }),
    );
    await waitFor(
      () => viewerMsgs.find((m) => m.type === "error" && m.code === "READ_ONLY_SPECTATE"),
      5_000,
      "READ_ONLY_SPECTATE error",
    );
    expect(
      fakeStream.connections.every((c) => !c.received.some((m) => m.type === "input_mouse")),
    ).toBe(true);

    // Upgrade same WS to `interactive` mode -> acquires `interactiveProfileLock`
    viewerWs.send(
      JSON.stringify({
        type: "set_mode",
        mode: "interactive",
        leaseId: leaseA,
        takeoverId: takeover.id,
      }),
    );
    await waitFor(
      () => viewerMsgs.find((m) => (m.type === "status" || m.type === "stream_ready") && m.mode === "interactive"),
      5_000,
      "interactive mode acknowledgement",
    );

    // Sibling Bot B on the SAME profile MUST fail fast with PROFILE_IN_HUMAN_TAKEOVER
    const siblingStart = Date.now();
    const siblingAct = await callMcpTool(hub, hubInfo.baseUrl, sessB.id, "nous_browser_act", {
      leaseId: leaseB,
      action: "click",
      target: "@e1",
    });
    expect(Date.now() - siblingStart).toBeLessThan(3_000);
    expect(siblingAct.text).toContain("PROFILE_IN_HUMAN_TAKEOVER");

    // Interactive CJK/secret single-line `insert_text` flows as code-point WS `char` frames with ZERO argv exposure
    const cjkSecret = "秘密密码9527";
    viewerWs.send(JSON.stringify({ type: "insert_text", text: cjkSecret }));
    const upstreamConn = fakeStream.connections[0]!;
    await waitFor(() => {
      const chars = upstreamConn.received
        .filter((m) => m.type === "input_keyboard" && m.eventType === "char")
        .map((m) => String(m.text ?? ""))
        .join("");
      return chars === cjkSecret ? chars : null;
    }, 5_000, "CJK insert_text WS char frames");
    expect(mock.calls.some((c) => c.args.some((a) => a.includes(cjkSecret)))).toBe(false);

    // Multi-line secret `insert_text` uses `batch --json --omit-command` via stdin (ZERO argv exposure)
    const multilineSecret = "SuperSecretPass_LINE1\nLine2_Token";
    const expectedBatchStdin = JSON.stringify([["keyboard", "inserttext", "--", multilineSecret]]);
    viewerWs.send(JSON.stringify({ type: "insert_text", text: multilineSecret }));
    await waitFor(
      () => mock.calls.find((c) => c.args.includes("batch") && c.stdin === expectedBatchStdin),
      5_000,
      "multiline batch stdin insert_text",
    );
    expect(mock.calls.some((c) => c.args.some((a) => a.includes("SuperSecretPass_LINE1")))).toBe(false);

    // Failing `insert_text` RPC MUST scrub all sensitive text from thrown error
    failInsertTextOnce = true;
    await expect(
      hub.callNodeRpc("node-pr2-loop", "browser.stream_input", {
        profileId: "work-sso",
        event: { type: "insert_text", text: "FAIL_SECRET_XYZ\nline2" },
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const msg = String(err);
      return (
        msg.includes("Browser text input failed") &&
        !msg.includes("FAIL_SECRET_XYZ") &&
        !msg.includes("LEAKED_BATCH_SECRET")
      );
    });

    // Simulate human finishing SSO login so active tab URL is now the authenticated dashboard
    currentTabUrl = "https://app.corp.test/dashboard";
    for (const s of mock.sessions.values()) {
      for (const t of s.tabs) {
        if (t.url.includes("sso.corp.test")) t.url = currentTabUrl;
      }
    }

    // Complete takeover -> CAS resolves, runs same-tab SSO probe, releases lock/pause, wakes Bot A with continuation turn
    const finalsBeforeComplete = hub.orchestrator
      .listSessionEvents(sessA.id)
      .filter((e) => e.kind === "assistant_final").length;

    const completeRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/browser/takeovers/${encodeURIComponent(takeover.id)}/complete`,
      {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders },
        body: JSON.stringify({ runSsoProbe: true, note: "QR code scanned [ECHO_PROMPT]" }),
      },
    );
    expect(completeRes.status).toBe(200);
    const completeBody = (await completeRes.json()) as {
      ok: boolean;
      takeover: { status: string; ssoStatus?: string | null; resolvedUrl?: string | null };
      resumed: boolean;
    };
    expect(completeBody.ok).toBe(true);
    expect(completeBody.takeover.status).toBe("completed");
    expect(completeBody.takeover.ssoStatus).toBe("healthy");
    expect(completeBody.takeover.resolvedUrl).toContain("https://app.corp.test/dashboard");
    expect(agent.browser.isLeasePaused(leaseA)).toBe(false);

    // Duplicate complete MUST fail CAS with 409 TAKEOVER_ALREADY_RESOLVED
    const dupRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/browser/takeovers/${encodeURIComponent(takeover.id)}/complete`,
      {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders },
        body: JSON.stringify({ note: "duplicate click" }),
      },
    );
    expect(dupRes.status).toBe(409);

    // Wait for Hub to wake Bot A with idempotent continuation turn and finish Turn 2
    await waitFor(() => {
      const finals = hub.orchestrator
        .listSessionEvents(sessA.id)
        .filter((e) => e.kind === "assistant_final");
      return finals.length > finalsBeforeComplete ? finals[finals.length - 1] : null;
    }, 15_000, "Bot A continuation turn assistant_final");

    const allEventsA = hub.orchestrator.listSessionEvents(sessA.id);
    expect(allEventsA.some((e) => e.kind === "browser_takeover_res")).toBe(true);
    const continuationMsg = allEventsA
      .filter((e) => e.kind === "user_msg")
      .map((e) => JSON.stringify(e.payload))
      .find((p) => p.includes(takeover.id));
    expect(continuationMsg).toBeDefined();
    expect(continuationMsg).toContain("work-sso");
    expect(continuationMsg).toContain(leaseA);
    expect(continuationMsg).toContain("QR code scanned");

    // Sibling Bot B is unblocked once takeover completes and lock is released
    const siblingRetry = await callMcpTool(hub, hubInfo.baseUrl, sessB.id, "nous_browser_act", {
      leaseId: leaseB,
      action: "get_url",
    });
    expect(siblingRetry.isError).toBe(false);
  }, 40_000);

  it("2. Multi-Viewer Independent Real-Ack: 2 concurrent /ws/browser clients advance strictly on their own real ack (0 fabricated acks) and stream disable runs only after last viewer leaves", async () => {
    const workRoot = makeWorkRoot("nous-v073-pr2-multiview");
    let getTabsRef: () => MockTab[] = () => [];
    const fakeStream = await createFakeStreamServer({
      getTabs: () => getTabsRef(),
      getCurrentUrl: () => "https://app.corp.test/live",
    });
    cleanups.push(() => fakeStream.close());

    const mock = createMockBrowserExecutor({ streamPort: fakeStream.port });
    getTabsRef = mock.getAllTabs;

    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      port: 0,
      outboxPollMs: 50,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const browserBridge = new BrowserBridge({
      binaryPath: "mock-agent-browser",
      profilesDir: join(workRoot, "profiles"),
      executor: mock.executor,
    });
    const agent = new NodeAgent({
      nodeId: "node-pr2-mv",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir: join(workRoot, "keys"),
      browserBridge,
    });
    await agent.start();
    cleanups.push(() => agent.stop());

    const authHeaders = { authorization: `Bearer ${hub.apiToken}` };
    const wsUrl = `ws://127.0.0.1:${hubInfo.port}/ws/browser/node-pr2-mv/work-sso?maxFps=15&mode=spectate`;

    // Connect Viewer 1 and Viewer 2 concurrently
    const v1 = await connectWsWithBuffer(wsUrl, authHeaders);
    cleanups.push(() => v1.ws.close());
    const v2 = await connectWsWithBuffer(wsUrl, authHeaders);
    cleanups.push(() => v2.ws.close());

    const v1Frames = () =>
      v1.messages.filter((m) => m.type === "frame").map((m) => Number(m.seq));
    const v2Frames = () =>
      v2.messages.filter((m) => m.type === "frame").map((m) => Number(m.seq));

    await waitFor(
      () =>
        fakeStream.connections.length === 2 &&
        v1.messages.some((m) => m.type === "status") &&
        v1.messages.some((m) => m.type === "tabs") &&
        v1Frames().includes(1) &&
        v2.messages.some((m) => m.type === "status") &&
        v2.messages.some((m) => m.type === "tabs") &&
        v2Frames().includes(1),
      10_000,
      "both viewers receive initial status/tabs/frame(1)",
    );

    // STRICT CHECK: ZERO fabricated acks before clients ack!
    await new Promise((r) => setTimeout(r, 150));
    expect(fakeStream.connections[0]!.received.filter((m) => m.type === "ack")).toHaveLength(0);
    expect(fakeStream.connections[1]!.received.filter((m) => m.type === "ack")).toHaveLength(0);
    expect(v1Frames()).toEqual([1]);
    expect(v2Frames()).toEqual([1]);

    // Ack ONLY Viewer 1 twice -> Viewer 1 advances to [1, 2, 3] while Viewer 2 stays paused at [1]
    v1.ws.send(JSON.stringify({ type: "ack", seq: 1 }));
    await waitFor(() => v1Frames().includes(2), 5_000, "v1 frame 2");
    v1.ws.send(JSON.stringify({ type: "ack", seq: 2 }));
    await waitFor(() => v1Frames().includes(3), 5_000, "v1 frame 3");

    await new Promise((r) => setTimeout(r, 120));
    expect(v1Frames()).toEqual([1, 2, 3]);
    expect(v2Frames()).toEqual([1]);
    const ackCountsByConn = fakeStream.connections.map(
      (c) => c.received.filter((m) => m.type === "ack").length,
    );
    expect(ackCountsByConn.sort((a, b) => a - b)).toEqual([0, 2]);

    // Now Viewer 2 sends its own real ack -> Viewer 2 advances to [1, 2]
    v2.ws.send(JSON.stringify({ type: "ack", seq: 1 }));
    await waitFor(() => v2Frames().includes(2), 5_000, "v2 frame 2");
    expect(v2Frames()).toEqual([1, 2]);

    // Closing Viewer 1 MUST NOT disable upstream stream while Viewer 2 is still connected
    v1.ws.close();
    await waitFor(
      () => fakeStream.connections.filter((c) => c.closed).length === 1,
      5_000,
      "v1 upstream stream closed",
    );
    expect(mock.calls.some((c) => c.args.includes("stream") && c.args.includes("disable"))).toBe(
      false,
    );

    // Viewer 2 continues advancing independently
    v2.ws.send(JSON.stringify({ type: "ack", seq: 2 }));
    await waitFor(() => v2Frames().includes(3), 5_000, "v2 frame 3 after v1 closed");

    // Closing last viewer triggers upstream `stream disable`
    v2.ws.close();
    await waitFor(
      () => mock.calls.some((c) => c.args.includes("stream") && c.args.includes("disable")),
      5_000,
      "upstream stream disabled after last viewer closed",
    );
  }, 30_000);

  it("3. Mid-Run Human Interrupt: POST /api/v1/browser/takeovers pauses active Bot lease -> next nous_browser_act/inspect fails fast with paused receipt -> tab/navigate/meta REST work -> complete resumes Bot", async () => {
    const workRoot = makeWorkRoot("nous-v073-pr2-interrupt");
    const mock = createMockBrowserExecutor();

    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      port: 0,
      outboxPollMs: 20,
      defaultCwd: workRoot,
      defaultUseSandbox: false,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const browserBridge = new BrowserBridge({
      binaryPath: "mock-agent-browser",
      profilesDir: join(workRoot, "profiles"),
      executor: mock.executor,
    });
    const agent = new NodeAgent({
      nodeId: "node-pr2-int",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir: join(workRoot, "keys"),
      allowedRoots: [workRoot],
      browserBridge,
      providers: [
        {
          id: "mock-acp",
          command: process.execPath,
          args: [TSX_CLI, MOCK_AGENT],
        },
      ],
    });
    await agent.start();
    cleanups.push(() => agent.stop());

    const authHeaders = { authorization: `Bearer ${hub.apiToken}` };
    const bot = hub.orchestrator.createBot({
      name: "interrupt-bot",
      defaultNodeId: "node-pr2-int",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: workRoot,
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });

    // Bot opens 2 tabs on `work-sso`
    const open1 = await callMcpTool(hub, hubInfo.baseUrl, sess.id, "nous_browser_open", {
      profileId: "work-sso",
      url: "https://app.corp.test/step1",
    });
    expect(open1.isError).toBe(false);
    const lease1 = String(open1.data?.leaseId ?? "");
    expect(lease1).toBeTruthy();

    // Human clicks "✋ 暂停 Bot 并接管" mid-run
    const createRes = await fetch(`${hubInfo.baseUrl}/api/v1/browser/takeovers`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders },
      body: JSON.stringify({
        sessionId: sess.id,
        nodeId: "node-pr2-int",
        profileId: "work-sso",
        leaseId: lease1,
        reason: "Human interrupting to enter hardware MFA key",
        origin: "human_interrupt",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      takeover: { id: string; origin: string; status: string };
    };
    expect(created.takeover.origin).toBe("human_interrupt");
    expect(created.takeover.status).toBe("in_progress");
    expect(agent.browser.isLeasePaused(lease1)).toBe(true);

    // Next Bot `nous_browser_act` and `nous_browser_inspect` MUST fail fast with paused handoff receipt
    const actStart = Date.now();
    const pausedAct = await callMcpTool(hub, hubInfo.baseUrl, sess.id, "nous_browser_act", {
      leaseId: lease1,
      action: "click",
      target: "@e1",
    });
    expect(Date.now() - actStart).toBeLessThan(2_000);
    expect(pausedAct.data?.paused).toBe(true);
    expect(pausedAct.data?.takeoverId).toBe(created.takeover.id);

    const pausedInspect = await callMcpTool(hub, hubInfo.baseUrl, sess.id, "nous_browser_inspect", {
      leaseId: lease1,
      kind: "snapshot",
    });
    expect(pausedInspect.data?.paused).toBe(true);
    expect(pausedInspect.data?.takeoverId).toBe(created.takeover.id);

    // While paused, human uses navigate / focus / profile meta REST endpoints without deadlock
    const navRes = await fetch(`${hubInfo.baseUrl}/api/v1/nodes/node-pr2-int/browser/navigate`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders },
      body: JSON.stringify({
        profileId: "work-sso",
        leaseId: lease1,
        action: "open",
        url: "https://app.corp.test/mfa-done",
      }),
    });
    expect(navRes.status).toBe(200);
    const navBody = (await navRes.json()) as { url?: string };
    expect(navBody.url).toBe("https://app.corp.test/mfa-done");

    const focusRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-pr2-int/browser/tabs/focus`,
      {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders },
        body: JSON.stringify({ profileId: "work-sso", target: lease1 }),
      },
    );
    expect(focusRes.status).toBe(200);
    expect(((await focusRes.json()) as { focused?: boolean }).focused).toBe(true);

    const metaRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-pr2-int/browser/profiles/work-sso/meta`,
      {
        method: "PUT",
        headers: { "content-type": "application/json", ...authHeaders },
        body: JSON.stringify({
          checkUrl: "https://app.corp.test/mfa-done",
          loginUrlPattern: "/login",
        }),
      },
    );
    expect(metaRes.status).toBe(200);

    const profilesRes = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/nodes/node-pr2-int/browser/profiles`, {
        headers: authHeaders,
      })
    ).json()) as {
      profiles: Array<{ profileId: string; meta?: { checkUrl?: string | null } | null }>;
    };
    const workProfile = profilesRes.profiles.find((p) => p.profileId === "work-sso");
    expect(workProfile?.meta?.checkUrl).toBe("https://app.corp.test/mfa-done");

    // Human completes takeover -> unpauses lease & dispatches continuation turn waking Bot
    const completeRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/browser/takeovers/${encodeURIComponent(created.takeover.id)}/complete`,
      {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders },
        body: JSON.stringify({ note: "MFA completed [ECHO_PROMPT]" }),
      },
    );
    expect(completeRes.status).toBe(200);
    expect(agent.browser.isLeasePaused(lease1)).toBe(false);

    await waitFor(
      () =>
        hub.orchestrator
          .listSessionEvents(sess.id)
          .some((e) => e.kind === "assistant_final"),
      15_000,
      "Bot resumed after human_interrupt complete",
    );

    // Bot can act on lease1 again seamlessly
    const resumedAct = await callMcpTool(hub, hubInfo.baseUrl, sess.id, "nous_browser_act", {
      leaseId: lease1,
      action: "get_url",
    });
    expect(resumedAct.isError).toBe(false);
    expect(resumedAct.text).toContain("https://app.corp.test/mfa-done");

    // Close tab via REST -> closes tab and releases lease cleanly
    const closeRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-pr2-int/browser/tabs/close`,
      {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders },
        body: JSON.stringify({ profileId: "work-sso", target: lease1 }),
      },
    );
    expect(closeRes.status).toBe(200);
    const closeBody = (await closeRes.json()) as { closed: boolean; releasedLeaseId?: string };
    expect(closeBody.closed).toBe(true);
    expect(closeBody.releasedLeaseId).toBe(lease1);
    expect(agent.browser.listLeases("work-sso")).toHaveLength(0);
  }, 35_000);

  it("4. Hub + NodeAgent Restart Survival: lost in-memory leaseId is automatically re-acquired on (nodeId, profileId, resolvedUrl) during complete and Bot resumes", async () => {
    const workRoot = makeWorkRoot("nous-v073-pr2-restart");
    const dbPath = join(workRoot, "hub.sqlite");
    const artifactDir = join(workRoot, "artifacts");
    const knowledgeDir = join(workRoot, "knowledge");
    const keyDir = join(workRoot, "keys");
    const profilesDir = join(workRoot, "profiles");

    // --- Boot 1: Hub 1 + NodeAgent 1 ---
    const mock1 = createMockBrowserExecutor();
    const hub1 = new HubServer({
      dbPath,
      artifactDir,
      knowledgeDir,
      port: 0,
      outboxPollMs: 20,
      defaultCwd: workRoot,
      defaultUseSandbox: false,
    });
    const hub1Info = await hub1.start();

    const agent1 = new NodeAgent({
      nodeId: "node-pr2-restart",
      hubWsUrl: hub1Info.wsNodeUrl,
      keyDir,
      allowedRoots: [workRoot],
      browserBridge: new BrowserBridge({
        binaryPath: "mock-agent-browser",
        profilesDir,
        executor: mock1.executor,
      }),
      providers: [
        {
          id: "mock-acp",
          command: process.execPath,
          args: [TSX_CLI, MOCK_AGENT],
        },
      ],
    });
    await agent1.start();

    const bot = hub1.orchestrator.createBot({
      name: "restart-bot",
      defaultNodeId: "node-pr2-restart",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: workRoot,
    });
    const sess = hub1.orchestrator.createSession({ botId: bot.id });

    const open1 = await callMcpTool(hub1, hub1Info.baseUrl, sess.id, "nous_browser_open", {
      profileId: "work-sso",
      url: "https://sso.corp.test/login",
    });
    expect(open1.isError).toBe(false);
    const oldLeaseId = String(open1.data?.leaseId ?? "");
    expect(oldLeaseId).toBeTruthy();

    // Turn 1 requests takeover and finishes -> session paused, takeover persisted in SQLite
    const auth1 = { authorization: `Bearer ${hub1.apiToken}` };
    const reqArgs = {
      profileId: "work-sso",
      leaseId: oldLeaseId,
      reason: "Please re-authenticate SSO before restart",
      hintUrl: "https://sso.corp.test/login",
      checkUrl: "https://app.corp.test/home",
      loginUrlPattern: "/login",
    };
    const t1Res = await fetch(`${hub1Info.baseUrl}/api/v1/sessions/${sess.id}/turns`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": "restart-t1",
        "x-caller-id": "e2e-restart",
        ...auth1,
      },
      body: JSON.stringify({
        userPrompt: `Requesting login [MCP_CALL:nous_browser_request_takeover|${JSON.stringify(reqArgs)}]`,
        cwd: workRoot,
        useSandbox: false,
      }),
    });
    expect(t1Res.status).toBe(202);

    await waitFor(() => {
      const s = hub1.orchestrator.getSession(sess.id);
      return s?.status === "paused" ? s : null;
    }, 15_000, "sess paused before restart");

    const pendingBefore = hub1.orchestrator.listPendingBrowserTakeovers({ sessionId: sess.id });
    expect(pendingBefore).toHaveLength(1);
    const takeoverId = pendingBefore[0]!.id;

    // --- Full Restart: shut down BOTH NodeAgent 1 and Hub 1 (all in-memory leases lost!) ---
    await agent1.stop();
    await hub1.stop();

    // --- Boot 2: Fresh Hub 2 (same SQLite) + Fresh NodeAgent 2 (empty in-memory BrowserBridge!) ---
    const mock2 = createMockBrowserExecutor();
    const hub2 = new HubServer({
      dbPath,
      artifactDir,
      knowledgeDir,
      port: 0,
      outboxPollMs: 20,
      defaultCwd: workRoot,
      defaultUseSandbox: false,
    });
    const hub2Info = await hub2.start();
    cleanups.push(() => hub2.stop());

    const browserBridge2 = new BrowserBridge({
      binaryPath: "mock-agent-browser",
      profilesDir,
      executor: mock2.executor,
    });
    const agent2 = new NodeAgent({
      nodeId: "node-pr2-restart",
      hubWsUrl: hub2Info.wsNodeUrl,
      keyDir,
      allowedRoots: [workRoot],
      browserBridge: browserBridge2,
      providers: [
        {
          id: "mock-acp",
          command: process.execPath,
          args: [TSX_CLI, MOCK_AGENT],
        },
      ],
    });
    await agent2.start();
    cleanups.push(() => agent2.stop());

    // Confirm old lease is completely gone in memory on agent2
    expect(agent2.browser.listLeases()).toHaveLength(0);

    const auth2 = { authorization: `Bearer ${hub2.apiToken}` };
    const listAfterRestart = (await (
      await fetch(`${hub2Info.baseUrl}/api/v1/browser/takeovers?status=open`, { headers: auth2 })
    ).json()) as { takeovers: Array<{ id: string; leaseId?: string | null }> };
    expect(listAfterRestart.takeovers.some((t) => t.id === takeoverId)).toBe(true);

    const finalsBefore = hub2.orchestrator
      .listSessionEvents(sess.id)
      .filter((e) => e.kind === "assistant_final").length;

    // Human completes takeover on Hub 2 -> Hub re-acquires fresh lease on (nodeId, work-sso, resolvedUrl) & wakes Bot
    const completeRes = await fetch(
      `${hub2Info.baseUrl}/api/v1/browser/takeovers/${encodeURIComponent(takeoverId)}/complete`,
      {
        method: "POST",
        headers: { "content-type": "application/json", ...auth2 },
        body: JSON.stringify({
          runSsoProbe: true,
          checkUrl: "https://app.corp.test/home",
          note: "Completed after full restart [ECHO_PROMPT]",
        }),
      },
    );
    expect(completeRes.status).toBe(200);

    // Wait for Bot continuation turn to complete on Hub 2
    await waitFor(() => {
      const finals = hub2.orchestrator
        .listSessionEvents(sess.id)
        .filter((e) => e.kind === "assistant_final");
      return finals.length > finalsBefore ? finals[finals.length - 1] : null;
    }, 15_000, "Bot resumed on Hub 2 after restart");

    // Verify a brand-new lease was automatically acquired on agent2 for persistent profile `work-sso`
    const freshLeases = agent2.browser.listLeases("work-sso");
    expect(freshLeases.length).toBeGreaterThanOrEqual(1);
    const reacquiredLease = freshLeases[0]!;
    expect(reacquiredLease.leaseId).not.toBe(oldLeaseId);
    expect(reacquiredLease.sessionId).toBe(sess.id);

    // Continuation turn prompt references the newly re-acquired leaseId & resolved URL
    const resumeMsg = hub2.orchestrator
      .listSessionEvents(sess.id)
      .filter((e) => e.kind === "user_msg")
      .map((e) => JSON.stringify(e.payload))
      .find((p) => p.includes(takeoverId));
    expect(resumeMsg).toBeDefined();
    expect(resumeMsg).toContain(reacquiredLease.leaseId);
    expect(resumeMsg).toContain("https://app.corp.test/home");
  }, 45_000);

  it("5. Owner-Only POST /api/v1/nodes/:nodeId/doctor/sync (dry-run): refreshes capabilities via node.capabilities_update and is NEVER exposed in MCP tool registry", async () => {
    const workRoot = makeWorkRoot("nous-v073-pr2-doctor");
    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      port: 0,
      outboxPollMs: 50,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const agent = new NodeAgent({
      nodeId: "node-pr2-doctor",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir: join(workRoot, "keys"),
      allowedRoots: [workRoot],
    });
    await agent.start();
    cleanups.push(() => agent.stop());

    const authHeaders = { authorization: `Bearer ${hub.apiToken}` };
    const bot = hub.orchestrator.createBot({
      name: "doctor-check-bot",
      defaultNodeId: "node-pr2-doctor",
      defaultProvider: "mock",
      defaultModel: "m1",
      homeDir: workRoot,
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });

    // 1. Security invariant: `doctor/sync` MUST NEVER be exposed in MCP tools/list!
    const mcpTools = await listMcpTools(hub, hubInfo.baseUrl, sess.id);
    const toolNames = mcpTools.map((t) => t.name);
    expect(toolNames).toContain("nous_browser_request_takeover");
    expect(toolNames.some((n) => n.toLowerCase().includes("doctor"))).toBe(false);

    // 2. Security invariant: unauthenticated caller is rejected with 401
    const unauthRes = await fetch(`${hubInfo.baseUrl}/api/v1/nodes/node-pr2-doctor/doctor/sync`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scope: "browser", dryRun: true }),
    });
    expect(unauthRes.status).toBe(401);

    // 3. Connect `/ws/ui` to observe `nodes_updated` broadcast triggered by `node.capabilities_update`
    const { ws: uiWs, messages: uiMsgs } = await connectWsWithBuffer(
      `ws://127.0.0.1:${hubInfo.port}/ws/ui`,
      authHeaders,
    );
    cleanups.push(() => uiWs.close());

    // 4. Owner triggers dry-run browser doctor sync
    const syncRes = await fetch(`${hubInfo.baseUrl}/api/v1/nodes/node-pr2-doctor/doctor/sync`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders },
      body: JSON.stringify({ scope: "browser", dryRun: true }),
    });
    expect(syncRes.status).toBe(200);
    const syncBody = (await syncRes.json()) as {
      ok: boolean;
      report: {
        scope?: string;
        dryRun: boolean;
        allSynced: boolean;
        actions: Array<{ name: string; kind: string; status: string }>;
      };
      capabilities: {
        agentBrowser: boolean;
        chromiumAvailable?: boolean;
        agentBrowserVersion?: string;
      };
    };
    expect(syncBody.ok).toBe(true);
    expect(syncBody.report.scope).toBe("browser");
    expect(syncBody.report.dryRun).toBe(true);
    expect(syncBody.report.allSynced).toBe(true);
    expect(syncBody.report.actions.some((a) => a.name === "agent-browser")).toBe(true);
    expect(syncBody.capabilities.agentBrowser).toBe(true);
    expect(syncBody.capabilities.agentBrowserVersion).toBe("0.45.1");

    // 5. Verify Hub received `node.capabilities_update`, refreshed persisted node record, and broadcast `nodes_updated`
    await waitFor(
      () =>
        uiMsgs.some((m) => {
          const evt = m.event as { kind?: string; payload?: { nodeId?: string } } | undefined;
          return evt?.kind === "nodes_updated" && evt.payload?.nodeId === "node-pr2-doctor";
        }),
      5_000,
      "nodes_updated broadcast on /ws/ui",
    );

    const nodesRes = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/nodes`, { headers: authHeaders })
    ).json()) as {
      nodes: Array<{ id: string; capabilities: { agentBrowser?: boolean; agentBrowserVersion?: string } }>;
    };
    const node = nodesRes.nodes.find((n) => n.id === "node-pr2-doctor");
    expect(node?.capabilities.agentBrowser).toBe(true);
    expect(node?.capabilities.agentBrowserVersion).toBe("0.45.1");
  }, 30_000);
});
