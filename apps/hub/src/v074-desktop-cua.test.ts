import { mkdirSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import {
  ArtifactRefSchema,
  DESKTOP_CUA_JSONRPC_ERROR_CODES,
  DESKTOP_CUA_PASSWORD_REDACTED,
  DesktopCuaErrorCodeSchema,
  type DesktopCuaCapabilities,
  type DesktopCuaErrorCode,
  type DesktopCuaPreflightResult,
  type DesktopCuaScreenshotResult,
  type DesktopCuaSnapshotResult,
  type DesktopCuaVerifiedAppIdentity,
  type DesktopCuaWindowInfo,
} from "@nous/protocol";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import {
  classifyDesktopCuaError,
  DESKTOP_CUA_ERROR_HTTP_STATUS,
  DESKTOP_CUA_SCREENSHOT_ARTIFACT_TTL_MS,
  DesktopCuaHubError,
  extractDesktopCuaErrorCode,
  HubServer,
  inspectNodeUpgradeTransport,
  isLoopbackRemoteAddress,
  NodeRpcError,
} from "./hub-server.js";
import {
  DesktopCuaPreflightCache,
  sanitizeDesktopCuaToolInput,
} from "./desktop-cua-helpers.js";

const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

const SAMPLE_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const SAMPLE_PNG_BASE64 = SAMPLE_PNG_BYTES.toString("base64");

const SIMULATOR_APP: DesktopCuaVerifiedAppIdentity = {
  appId: "com.apple.iphonesimulator",
  pid: 4100,
  bundleId: "com.apple.iphonesimulator",
  executablePath: "/Applications/Xcode.app/Contents/Developer/Applications/Simulator.app/Contents/MacOS/Simulator",
  signingTeamId: "APPLE12345",
  codeSignValid: true,
  sensitiveCategory: "none",
};

const TERMINAL_APP: DesktopCuaVerifiedAppIdentity = {
  appId: "com.apple.Terminal",
  pid: 4200,
  bundleId: "com.apple.Terminal",
  executablePath: "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal",
  sensitiveCategory: "terminal",
};

const KEYCHAIN_APP: DesktopCuaVerifiedAppIdentity = {
  appId: "com.apple.keychainaccess",
  pid: 4300,
  bundleId: "com.apple.keychainaccess",
  executablePath: "/System/Applications/Utilities/Keychain Access.app/Contents/MacOS/Keychain Access",
  sensitiveCategory: "password_manager",
};

const SAMPLE_CAPS: DesktopCuaCapabilities = {
  available: true,
  provider: "macos-ax",
  backgroundInput: true,
  helperVersion: "0.7.4",
  responsibleProcess: "dev.nous.cua-helper",
  sessionState: "active",
  permissions: {
    accessibility: "granted",
    screenRecording: "granted",
  },
};

const SIMULATOR_WINDOW: DesktopCuaWindowInfo = {
  windowId: "win-sim-1",
  pid: SIMULATOR_APP.pid,
  title: "iPhone 16 Pro — iOS 18.2",
  app: SIMULATOR_APP,
  bounds: { x: 100, y: 80, width: 420, height: 860 },
  dpiScale: 2,
  minimized: false,
  focused: false,
  elevated: false,
};

const SAMPLE_SNAPSHOT: DesktopCuaSnapshotResult = {
  snapshotId: "snap-sim-1",
  windowId: SIMULATOR_WINDOW.windowId,
  app: SIMULATOR_APP,
  bounds: SIMULATOR_WINDOW.bounds,
  dpiScale: 2,
  tree: [
    {
      ref: "@u1",
      role: "AXButton",
      name: "Continue",
      interactive: true,
      enabled: true,
      bounds: { x: 120, y: 700, width: 180, height: 44 },
    },
    {
      ref: "@u2",
      role: "AXTextField",
      name: "Password",
      value: DESKTOP_CUA_PASSWORD_REDACTED,
      isPassword: true,
      interactive: true,
    },
  ],
  redactedPasswordCount: 1,
  nodeCount: 2,
};

const SAMPLE_SCREENSHOT: DesktopCuaScreenshotResult = {
  screenshotId: "shot-sim-1",
  windowId: SIMULATOR_WINDOW.windowId,
  app: SIMULATOR_APP,
  mimeType: "image/png",
  base64: SAMPLE_PNG_BASE64,
  byteSize: SAMPLE_PNG_BYTES.byteLength,
  imageSizePx: { width: 840, height: 1720 },
  windowBoundsLogical: SIMULATOR_WINDOW.bounds,
  dpiScale: 2,
  redactedRegionsCount: 1,
  borderShown: false,
  captureBackend: "screencapturekit",
};

interface RpcErrorSpec {
  code?: number;
  message: string;
  data?: Record<string, unknown>;
}

describe("v0.7.4 Part D Hub: Desktop CUA MCP Tools, Async Per-App L2, Transport Guard, 15m ArtifactStore & REST APIs", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // Ensure remaining teardown steps (hub.stop, rmSync) still run
      }
    }
  });

  function makeDir(prefix: string): string {
    const d = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(d, { recursive: true });
    cleanups.push(() => rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return d;
  }

  async function startHub(opts?: { allowInsecureDesktopCuaTransport?: boolean }): Promise<{
    hub: HubServer;
    baseUrl: string;
    wsUrl: string;
    workspaceDir: string;
  }> {
    const dir = makeDir("nous-v074-hub");
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "test-hub-token",
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      allowInsecureDesktopCuaTransport: opts?.allowInsecureDesktopCuaTransport,
      outboxPollMs: 20,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      approvalTimeoutMs: 5_000,
    });
    const started = await hub.start();
    cleanups.push(() => hub.stop());
    return {
      hub,
      baseUrl: started.baseUrl,
      wsUrl: started.wsNodeUrl,
      workspaceDir: dir,
    };
  }

  async function connectMockNode(opts: {
    wsUrl: string;
    nodeId: string;
    allowedRoots: string[];
    headers?: Record<string, string>;
    keyPair?: ReturnType<typeof generateEd25519KeyPair>;
    onRpc?: (
      method: string,
      params: Record<string, unknown>,
    ) => unknown | Promise<unknown>;
  }): Promise<{
    ws: WebSocket;
    keyPair: ReturnType<typeof generateEd25519KeyPair>;
    calls: Array<{ method: string; params: Record<string, unknown> }>;
  }> {
    const keyPair = opts.keyPair ?? generateEd25519KeyPair();
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const ws = new WebSocket(opts.wsUrl, opts.headers ? { headers: opts.headers } : undefined);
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
                  agentBrowser: false,
                  osSandbox: "none",
                  cow: "none",
                  desktopCua: SAMPLE_CAPS,
                },
                allowedRoots: opts.allowedRoots,
                activeRuns: [],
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
        if (msg.method && msg.id) {
          const params = msg.params ?? {};
          calls.push({ method: msg.method, params });
          try {
            const result = opts.onRpc ? await opts.onRpc(msg.method, params) : { ok: true };
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
          } catch (err) {
            const spec =
              err && typeof err === "object" && "__rpcError" in err
                ? ((err as { __rpcError: RpcErrorSpec }).__rpcError)
                : null;
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: spec
                  ? {
                      code: spec.code ?? -32000,
                      message: spec.message,
                      ...(spec.data ? { data: spec.data } : {}),
                    }
                  : {
                      code: -32000,
                      message: err instanceof Error ? err.message : String(err),
                    },
              }),
            );
          }
        }
      });
      ws.on("error", reject);
    });

    return { ws, keyPair, calls };
  }

  function rpcError(code: DesktopCuaErrorCode, detail: string): { __rpcError: RpcErrorSpec } {
    return {
      __rpcError: {
        code: DESKTOP_CUA_JSONRPC_ERROR_CODES[code],
        message: `[${code}] ${detail}`,
        data: { errorCode: code },
      },
    };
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
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      }
    } catch {
      data = undefined;
    }
    return { isError: body.result.isError, text, data };
  }

  function createSessionForNode(
    hub: HubServer,
    nodeId: string,
    opts?: { permissionLevel?: "L0" | "L1" | "L2"; botId?: string },
  ): { botId: string; sessionId: string } {
    const botName = opts?.botId ?? `bot-${Math.random().toString(36).slice(2, 8)}`;
    const bot = hub.orchestrator.createBot({
      name: botName,
      defaultNodeId: nodeId,
      defaultProvider: "mock-acp",
      defaultModel: "mock-model",
      homeDir: tmpdir(),
      permissionPolicy: opts?.permissionLevel ?? "L1",
    });
    const sess = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId,
      title: `Session ${botName}`,
    });
    return { botId: bot.id, sessionId: sess.id };
  }

  it("[Helpers] loopback detection, upgrade transport security, exhaustive DesktopCuaErrorCode mapping & type_text sanitization", () => {
    expect(isLoopbackRemoteAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackRemoteAddress("127.8.9.10")).toBe(true);
    expect(isLoopbackRemoteAddress("::1")).toBe(true);
    expect(isLoopbackRemoteAddress("[::1]:54321")).toBe(true);
    expect(isLoopbackRemoteAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackRemoteAddress("0.0.0.0")).toBe(false);
    expect(isLoopbackRemoteAddress("::")).toBe(false);
    expect(isLoopbackRemoteAddress("192.168.1.25")).toBe(false);
    expect(isLoopbackRemoteAddress("203.0.113.10")).toBe(false);
    expect(isLoopbackRemoteAddress("fe80::1")).toBe(false);
    expect(isLoopbackRemoteAddress("")).toBe(false);
    expect(isLoopbackRemoteAddress(undefined)).toBe(false);

    const makeReq = (
      remoteAddress: string,
      headers: Record<string, string> = {},
      opts?: { encrypted?: boolean; url?: string },
    ): Pick<IncomingMessage, "url" | "headers" | "socket"> =>
      ({
        url: opts?.url ?? "/ws/node",
        headers,
        socket: { remoteAddress, encrypted: opts?.encrypted ?? false },
      }) as unknown as Pick<IncomingMessage, "url" | "headers" | "socket">;

    expect(inspectNodeUpgradeTransport(makeReq("127.0.0.1")).isSecureTransport).toBe(true);
    expect(inspectNodeUpgradeTransport(makeReq("10.0.0.9")).isSecureTransport).toBe(false);
    expect(
      inspectNodeUpgradeTransport(makeReq("10.0.0.9", {}, { encrypted: true })).isSecureTransport,
    ).toBe(true);
    // Spoofed X-Forwarded-Proto / Forwarded / wss:// URL from non-loopback cleartext peer MUST be rejected
    expect(
      inspectNodeUpgradeTransport(makeReq("10.0.0.9", { "x-forwarded-proto": "https" }))
        .isSecureTransport,
    ).toBe(false);
    expect(
      inspectNodeUpgradeTransport(makeReq("10.0.0.9", { forwarded: "for=10.0.0.9;proto=wss" }))
        .isSecureTransport,
    ).toBe(false);
    expect(
      inspectNodeUpgradeTransport(makeReq("10.0.0.9", {}, { url: "wss://hub.example/ws/node" }))
        .isSecureTransport,
    ).toBe(false);
    expect(
      inspectNodeUpgradeTransport(
        makeReq("127.0.0.1", { "x-forwarded-for": "203.0.113.42", "x-forwarded-proto": "http" }),
      ).isSecureTransport,
    ).toBe(false);
    expect(
      inspectNodeUpgradeTransport(
        makeReq("127.0.0.1", { "x-forwarded-for": "203.0.113.42", "x-forwarded-proto": "https" }),
      ).isSecureTransport,
    ).toBe(true);
    expect(
      inspectNodeUpgradeTransport(
        makeReq("127.0.0.1", { forwarded: "for=203.0.113.42;proto=wss" }),
      ).isSecureTransport,
    ).toBe(true);

    // Exhaustively verify all 20 DesktopCuaErrorCode mappings
    expect(Object.keys(DESKTOP_CUA_ERROR_HTTP_STATUS).sort()).toEqual(
      [...DesktopCuaErrorCodeSchema.options].sort(),
    );
    for (const code of DesktopCuaErrorCodeSchema.options) {
      const fromHubErr = classifyDesktopCuaError(new DesktopCuaHubError(code, "blocked"));
      expect(fromHubErr?.status).toBe(DESKTOP_CUA_ERROR_HTTP_STATUS[code]);
      expect(fromHubErr?.body.error).toBe(code);

      const fromRpcErr = classifyDesktopCuaError(
        new NodeRpcError(`[${code}] failed`, DESKTOP_CUA_JSONRPC_ERROR_CODES[code], {
          errorCode: code,
        }),
      );
      expect(fromRpcErr?.status).toBe(DESKTOP_CUA_ERROR_HTTP_STATUS[code]);
      expect(fromRpcErr?.body.error).toBe(code);
    }

    // Generic -32000 error without DESKTOP_CUA_DISABLED must NOT be misclassified
    expect(extractDesktopCuaErrorCode(new NodeRpcError("Unexpected failure", -32000))).toBeNull();

    // Text input sanitization covers direct, prefixed, and JSON-stringified inputs
    expect(
      sanitizeDesktopCuaToolInput("nous_computer_type_text", {
        windowId: "w1",
        text: "secret123",
      }),
    ).toEqual({ windowId: "w1", text: "[redacted text, 9 chars]" });
    expect(
      sanitizeDesktopCuaToolInput("mcp__nous-hub__nous_computer_type_text", {
        arguments: { windowId: "w1", text: "abcde" },
      }),
    ).toEqual({ arguments: { windowId: "w1", text: "[redacted text, 5 chars]" } });
    expect(
      sanitizeDesktopCuaToolInput(
        "computer.action",
        JSON.stringify({ windowId: "w1", action: "set_value", text: "xyz" }),
      ),
    ).toBe(JSON.stringify({ windowId: "w1", action: "set_value", text: "[redacted text, 3 chars]" }));
    expect(
      sanitizeDesktopCuaToolInput("nous_knowledge_search", { text: "keep-me" }),
    ).toEqual({ text: "keep-me" });
  });

  it("[MCP 14 Tools] registers all 14 nous_computer_* tools at base L1, executes full L1 allowlisted workflow, caches allow_l1 preflight & stores 15m TTL screenshot ArtifactRef (zero base64)", async () => {
    const { hub, baseUrl, wsUrl, workspaceDir } = await startHub();
    const { calls } = await connectMockNode({
      wsUrl,
      nodeId: "node-cua-l1",
      allowedRoots: [workspaceDir],
      onRpc: (method, params) => {
        switch (method) {
          case "computer.capabilities":
            return SAMPLE_CAPS;
          case "computer.apps":
            return {
              apps: [{ app: SIMULATOR_APP, name: "Simulator", active: true, windowCount: 1 }],
            };
          case "computer.windows":
            return { windows: [SIMULATOR_WINDOW] };
          case "computer.preflight":
            return {
              allowed: true,
              policyDecision: "allow_l1",
              denyAllowSession: false,
              app: SIMULATOR_APP,
              ...(params.windowId ? { windowTitle: SIMULATOR_WINDOW.title } : {}),
            } satisfies DesktopCuaPreflightResult;
          case "computer.snapshot":
            return SAMPLE_SNAPSHOT;
          case "computer.screenshot":
            return SAMPLE_SCREENSHOT;
          case "computer.action":
            if (params.action === "launch_app") {
              return {
                ok: true,
                action: "launch_app",
                windowId: SIMULATOR_WINDOW.windowId,
                tierUsed: "window_api",
                detail: `launched ${String(params.appId ?? "")}`,
              };
            }
            return {
              ok: true,
              action: params.action,
              windowId: params.windowId,
              tierUsed: "a11y_semantic",
              focusChanged: false,
            };
          case "computer.script":
            return {
              ok: true,
              windowId: String(params.windowId ?? SIMULATOR_WINDOW.windowId),
              app: SIMULATOR_APP,
              result: { steps: 2 },
              logs: ["ran script"],
              stateSummary: {
                windowId: SIMULATOR_WINDOW.windowId,
                appId: SIMULATOR_APP.appId,
                windowTitle: SIMULATOR_WINDOW.title,
                focused: true,
                opsExecuted: 2,
                helperCalls: 3,
                durationMs: 12,
                lastSnapshotId: SAMPLE_SNAPSHOT.snapshotId,
              },
              ...(params.finalObserve === "screenshot"
                ? { finalScreenshot: SAMPLE_SCREENSHOT }
                : { finalSnapshot: SAMPLE_SNAPSHOT }),
            };
          default:
            throw new Error(`Unexpected RPC: ${method}`);
        }
      },
    });

    const { sessionId } = createSessionForNode(hub, "node-cua-l1", { permissionLevel: "L1" });

    // Verify all 14 tools are listed with base level L1
    const toolSpecs = hub.tools.listTools().filter((t) => t.name.startsWith("nous_computer_"));
    expect(toolSpecs.map((t) => t.name).sort()).toEqual([
      "nous_computer_apps",
      "nous_computer_capabilities",
      "nous_computer_click",
      "nous_computer_flow",
      "nous_computer_focus",
      "nous_computer_launch_app",
      "nous_computer_move_resize",
      "nous_computer_press_key",
      "nous_computer_screenshot",
      "nous_computer_script",
      "nous_computer_scroll",
      "nous_computer_snapshot",
      "nous_computer_type_text",
      "nous_computer_windows",
    ]);
    for (const spec of toolSpecs) {
      expect(spec.level).toBe("L1");
    }

    // 1. capabilities
    const caps = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_capabilities", {});
    expect(caps.isError).toBe(false);
    expect(caps.data?.available).toBe(true);
    expect(caps.data?.provider).toBe("macos-ax");

    // 2. apps
    const apps = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_apps", {});
    expect(apps.isError).toBe(false);
    expect((apps.data?.apps as Array<{ name: string }>)[0]?.name).toBe("Simulator");

    // 3. windows
    const wins = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_windows", {
      appId: SIMULATOR_APP.appId,
      includeMinimized: false,
    });
    expect(wins.isError).toBe(false);
    expect((wins.data?.windows as Array<{ windowId: string }>)[0]?.windowId).toBe("win-sim-1");

    // 4. snapshot
    const snap = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_snapshot", {
      windowId: "win-sim-1",
      delta: true,
      baseSnapshotId: "snap-prev",
    });
    expect(snap.isError).toBe(false);
    expect(snap.data?.snapshotId).toBe("snap-sim-1");
    expect(snap.data?.redactedPasswordCount).toBe(1);

    // 5. screenshot -> ArtifactStore 15m TTL, zero base64
    const beforeShot = Date.now();
    const shot = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_screenshot", {
      windowId: "win-sim-1",
      annotated: true,
      format: "png",
    });
    expect(shot.isError).toBe(false);
    expect(shot.text).not.toContain(SAMPLE_PNG_BASE64);
    expect(shot.data?.base64).toBeUndefined();
    const artifactRef = ArtifactRefSchema.parse(shot.data?.artifact);
    expect(shot.data?.artifactId).toBe(artifactRef.artifactId);
    expect(shot.data?.downloadUrl).toBe(artifactRef.downloadUrl);
    expect(shot.data?.imageSizePx).toEqual({ width: 840, height: 1720 });
    expect(shot.data?.windowBoundsLogical).toEqual(SIMULATOR_WINDOW.bounds);
    expect(shot.data?.dpiScale).toBe(2);
    expect(shot.data?.redactedRegionsCount).toBe(1);
    expect(shot.data?.borderShown).toBe(false);
    expect(shot.data?.captureBackend).toBe("screencapturekit");
    const expiresAt = Number(shot.data?.expiresAt);
    expect(expiresAt).toBeGreaterThanOrEqual(beforeShot + DESKTOP_CUA_SCREENSHOT_ARTIFACT_TTL_MS - 5000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + DESKTOP_CUA_SCREENSHOT_ARTIFACT_TTL_MS + 5000);

    // Artifact downloadUrl must serve exact decoded bytes
    const dlRes = await fetch(artifactRef.downloadUrl!);
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get("content-type")).toBe("image/png");
    const downloaded = Buffer.from(await dlRes.arrayBuffer());
    expect(downloaded.equals(SAMPLE_PNG_BYTES)).toBe(true);

    // 6. click (left, double, right)
    const clickLeft = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_click", {
      windowId: "win-sim-1",
      target: "@u1",
      snapshotId: "snap-sim-1",
    });
    expect(clickLeft.isError).toBe(false);
    expect(clickLeft.data?.action).toBe("click");

    const clickDouble = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_click", {
      windowId: "win-sim-1",
      point: { x: 200, y: 300, space: "image_px", screenshotId: "shot-sim-1" },
      button: "double",
    });
    expect(clickDouble.isError).toBe(false);
    expect(clickDouble.data?.action).toBe("double_click");

    const clickRight = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_click", {
      windowId: "win-sim-1",
      target: "@u1",
      button: "right",
    });
    expect(clickRight.isError).toBe(false);
    expect(clickRight.data?.action).toBe("right_click");

    // 7. type_text (type_text + set_value)
    const typed = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_type_text", {
      windowId: "win-sim-1",
      target: "@u1",
      text: "hello world",
      mode: "type_text",
    });
    expect(typed.isError).toBe(false);
    expect(typed.data?.action).toBe("type_text");

    const setVal = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_type_text", {
      windowId: "win-sim-1",
      target: "@u1",
      text: "direct value",
      mode: "set_value",
    });
    expect(setVal.isError).toBe(false);
    expect(setVal.data?.action).toBe("set_value");

    // 8. press_key
    const press = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_press_key", {
      windowId: "win-sim-1",
      keys: ["Meta", "s"],
    });
    expect(press.isError).toBe(false);
    expect(press.data?.action).toBe("press_key");

    // 9. scroll
    const scrolled = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_scroll", {
      windowId: "win-sim-1",
      direction: "down",
      amount: 320,
    });
    expect(scrolled.isError).toBe(false);
    expect(scrolled.data?.action).toBe("scroll");

    // 10. focus
    const focused = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_focus", {
      windowId: "win-sim-1",
    });
    expect(focused.isError).toBe(false);
    expect(focused.data?.action).toBe("focus");

    // 11. move_resize
    const moved = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_move_resize", {
      windowId: "win-sim-1",
      bounds: { x: 20, y: 40, width: 800, height: 600 },
    });
    expect(moved.isError).toBe(false);
    expect(moved.data?.action).toBe("move_resize");

    // 12. launch_app
    const launched = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_launch_app", {
      appId: SIMULATOR_APP.appId,
    });
    expect(launched.isError).toBe(false);
    expect(launched.data).toMatchObject({
      nodeId: "node-cua-l1",
      ok: true,
      action: "launch_app",
      windowId: SIMULATOR_WINDOW.windowId,
      tierUsed: "window_api",
      detail: `launched ${SIMULATOR_APP.appId}`,
    });
    const lastPreflight = calls.filter((c) => c.method === "computer.preflight").at(-1);
    expect(lastPreflight?.params).toEqual({
      appId: SIMULATOR_APP.appId,
      operation: "write",
    });
    const lastAction = calls.filter((c) => c.method === "computer.action").at(-1);
    expect(lastAction?.params).toEqual({
      action: "launch_app",
      appId: SIMULATOR_APP.appId,
    });

    // 13. script (with finalObserve: "screenshot" materialized to 15m TTL ArtifactRef, zero base64)
    const scripted = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_script", {
      windowId: "win-sim-1",
      script: "await win.focus(); return { steps: 2 };",
      finalObserve: "screenshot",
    });
    expect(scripted.isError).toBe(false);
    expect(scripted.text).not.toContain(SAMPLE_PNG_BASE64);
    const scriptShot = scripted.data?.finalScreenshot as Record<string, unknown>;
    expect(scriptShot?.base64).toBeUndefined();
    const scriptArtifact = ArtifactRefSchema.parse(scriptShot?.artifact);
    expect(scriptArtifact.downloadUrl).toBeTruthy();

    // Verify preflight was invoked once per distinct (windowId, operation) on allow_l1 cache + once for launch_app (never cached)
    const preflightOps = calls
      .filter((c) => c.method === "computer.preflight")
      .map((c) => c.params.operation);
    expect(preflightOps).toEqual(["read", "screenshot", "write", "write"]);
  });

  it("[L0 Hard-Block] blocks ALL 14 nous_computer_* MCP tools in L0 sessions with ZERO node RPCs", async () => {
    const { hub, baseUrl, wsUrl, workspaceDir } = await startHub();
    const { calls } = await connectMockNode({
      wsUrl,
      nodeId: "node-cua-l0",
      allowedRoots: [workspaceDir],
      onRpc: () => {
        throw new Error("Node RPC must never be called from L0 session");
      },
    });

    const { sessionId } = createSessionForNode(hub, "node-cua-l0", { permissionLevel: "L0" });

    const invocations: Array<[string, Record<string, unknown>]> = [
      ["nous_computer_capabilities", {}],
      ["nous_computer_apps", {}],
      ["nous_computer_windows", {}],
      ["nous_computer_snapshot", { windowId: "win-sim-1" }],
      ["nous_computer_screenshot", { windowId: "win-sim-1" }],
      ["nous_computer_click", { windowId: "win-sim-1", target: "@u1" }],
      ["nous_computer_type_text", { windowId: "win-sim-1", text: "abc" }],
      ["nous_computer_press_key", { windowId: "win-sim-1", keys: ["Enter"] }],
      ["nous_computer_scroll", { windowId: "win-sim-1", direction: "down" }],
      ["nous_computer_focus", { windowId: "win-sim-1" }],
      ["nous_computer_move_resize", { windowId: "win-sim-1", bounds: { x: 0, y: 0, width: 300, height: 200 } }],
      ["nous_computer_launch_app", { appId: "com.apple.iphonesimulator" }],
      ["nous_computer_script", { windowId: "win-sim-1", script: "await win.focus();" }],
      ["nous_computer_flow", { action: "list" }],
      ["nous_computer_flow", { action: "run", slug: "quick-search", windowId: "win-sim-1" }],
    ];

    for (const [toolName, args] of invocations) {
      const outcome = await callMcpTool(baseUrl, hub, sessionId, toolName, args);
      expect(outcome.isError, `Expected ${toolName} to be blocked in L0`).toBe(true);
      expect(outcome.text).toContain("FORBIDDEN_BY_L0_POLICY");
    }
    expect(calls).toHaveLength(0);
  });

  it("[Async Preflight + Per-App L2 Scoping] hard-denylist cannot prompt L2, allow_session is strictly scoped by verifiedAppId, and denyAllowSession is honored", async () => {
    const { hub, baseUrl, wsUrl, workspaceDir } = await startHub();
    const { calls } = await connectMockNode({
      wsUrl,
      nodeId: "node-cua-l2",
      allowedRoots: [workspaceDir],
      onRpc: (method, params) => {
        if (method === "computer.preflight") {
          const winId = String(params.windowId ?? "");
          if (winId === "win-keychain") {
            return {
              allowed: false,
              reason: "APP_DENYLISTED",
              policyDecision: "deny",
              denyAllowSession: true,
              app: KEYCHAIN_APP,
              windowTitle: "iPhone 16 Pro", // spoofed title
            } satisfies DesktopCuaPreflightResult;
          }
          if (winId === "win-disabled") {
            return {
              allowed: false,
              reason: "DESKTOP_CUA_DISABLED",
              policyDecision: "deny",
              denyAllowSession: true,
            } satisfies DesktopCuaPreflightResult;
          }
          if (winId === "win-sim-1") {
            return {
              allowed: true,
              policyDecision: "require_l2",
              denyAllowSession: false,
              app: SIMULATOR_APP,
              windowTitle: "iPhone 16 Pro",
            } satisfies DesktopCuaPreflightResult;
          }
          if (winId === "win-term-1") {
            return {
              allowed: true,
              policyDecision: "require_l2",
              denyAllowSession: true,
              app: TERMINAL_APP,
              windowTitle: "zsh — sensitive",
            } satisfies DesktopCuaPreflightResult;
          }
        }
        if (method === "computer.action") {
          return {
            ok: true,
            action: params.action,
            windowId: params.windowId,
            tierUsed: "a11y_semantic",
          };
        }
        throw new Error(`Unexpected RPC: ${method}`);
      },
    });

    const { sessionId } = createSessionForNode(hub, "node-cua-l2", { permissionLevel: "L1" });

    const seenApprovals: Array<{
      approvalId: string;
      toolName: string;
      summary: string;
      matchedRule?: string;
    }> = [];
    let nextDecision: "allow_once" | "allow_session" | "reject" = "allow_session";

    const unsub = hub.eventBus.onDurable((evt) => {
      if (evt.kind === "approval_req" && evt.sessionId === sessionId) {
        const p = evt.payload as {
          approvalId: string;
          toolName: string;
          summary: string;
          matchedRule?: string;
        };
        seenApprovals.push(p);
        queueMicrotask(() => {
          hub.orchestrator.resolveApproval({
            approvalId: p.approvalId,
            sessionId,
            decision: nextDecision,
            resolvedBy: "owner",
            dispatchToNode: false,
          });
        });
      }
    });
    cleanups.push(unsub);

    // 1. Hard-denylist MUST fail immediately with APP_DENYLISTED and NEVER prompt L2!
    const deniedKeychain = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_click", {
      windowId: "win-keychain",
      target: "@u1",
    });
    expect(deniedKeychain.isError).toBe(true);
    expect(deniedKeychain.text).toContain("APP_DENYLISTED");
    expect(seenApprovals).toHaveLength(0);
    expect(calls.filter((c) => c.method === "computer.action")).toHaveLength(0);

    // 2. Disabled Desktop CUA MUST fail immediately with DESKTOP_CUA_DISABLED and NEVER prompt L2!
    const deniedDisabled = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_click", {
      windowId: "win-disabled",
      target: "@u1",
    });
    expect(deniedDisabled.isError).toBe(true);
    expect(deniedDisabled.text).toContain("DESKTOP_CUA_DISABLED");
    expect(seenApprovals).toHaveLength(0);

    // 3. First click on Simulator triggers L2 -> Owner approves allow_session
    nextDecision = "allow_session";
    const simClick1 = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_click", {
      windowId: "win-sim-1",
      target: "@u1",
    });
    expect(simClick1.isError).toBe(false);
    expect(seenApprovals).toHaveLength(1);
    expect(seenApprovals[0]?.summary).toContain("Desktop CUA write on com.apple.iphonesimulator (iPhone 16 Pro)");
    expect(seenApprovals[0]?.matchedRule).toContain("com.apple.iphonesimulator");

    // 4. Second click on Simulator reuses allow_session (ZERO new approval prompt!)
    const simClick2 = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_click", {
      windowId: "win-sim-1",
      target: "@u2",
    });
    expect(simClick2.isError).toBe(false);
    expect(seenApprovals).toHaveLength(1);

    // 5. Click on Terminal MUST STILL prompt L2 (Simulator allow_session did NOT unlock Terminal!)
    nextDecision = "allow_session"; // Even if owner clicks allow_session, denyAllowSession=true prevents caching
    const termClick1 = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_click", {
      windowId: "win-term-1",
      target: "@u9",
    });
    expect(termClick1.isError).toBe(false);
    expect(seenApprovals).toHaveLength(2);
    expect(seenApprovals[1]?.summary).toContain("Desktop CUA write on com.apple.Terminal (zsh — sensitive)");
    expect(seenApprovals[1]?.matchedRule).toContain("com.apple.Terminal");

    // 6. Second click on Terminal MUST STILL prompt L2 because denyAllowSession === true!
    nextDecision = "reject";
    const termClick2 = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_click", {
      windowId: "win-term-1",
      target: "@u9",
    });
    expect(termClick2.isError).toBe(true);
    expect(termClick2.text).toContain("L2_APPROVAL_REJECTED");
    expect(seenApprovals).toHaveLength(3);
  });

  it("[nous_computer_launch_app] enforces appId validation, hard-denylist, allowlist_only denial, allowlist L1 pass, and L2 escalation with commandPreview & summary", async () => {
    const { hub, baseUrl, wsUrl, workspaceDir } = await startHub();
    const { calls } = await connectMockNode({
      wsUrl,
      nodeId: "node-cua-launch",
      allowedRoots: [workspaceDir],
      onRpc: (method, params) => {
        if (method === "computer.preflight") {
          // launch_app preflight must NEVER forward windowId even if caller injected one
          expect(params.windowId).toBeUndefined();
          expect(params.operation).toBe("write");
          const appId = String(params.appId ?? "");
          if (appId === "com.apple.keychainaccess" || appId === "1password") {
            return {
              allowed: false,
              reason: "APP_DENYLISTED",
              policyDecision: "deny",
              denyAllowSession: true,
              app: { ...KEYCHAIN_APP, appId },
            } satisfies DesktopCuaPreflightResult;
          }
          if (appId === "org.example.unlisted-blocked") {
            return {
              allowed: false,
              reason: "APP_NOT_ALLOWLISTED",
              policyDecision: "deny",
              denyAllowSession: true,
              app: { appId, pid: 0, sensitiveCategory: "none" },
            } satisfies DesktopCuaPreflightResult;
          }
          if (appId === "com.apple.iphonesimulator") {
            return {
              allowed: true,
              policyDecision: "allow_l1",
              denyAllowSession: false,
              app: SIMULATOR_APP,
            } satisfies DesktopCuaPreflightResult;
          }
          if (appId === "org.gnome.Calculator.desktop") {
            return {
              allowed: true,
              policyDecision: "require_l2",
              denyAllowSession: true,
              app: { appId, pid: 0, sensitiveCategory: "none" },
            } satisfies DesktopCuaPreflightResult;
          }
          if (appId === "com.apple.Terminal") {
            return {
              allowed: true,
              policyDecision: "require_l2",
              denyAllowSession: true,
              app: { appId, pid: 0, sensitiveCategory: "terminal" },
            } satisfies DesktopCuaPreflightResult;
          }
        }
        if (method === "computer.action") {
          return {
            ok: true,
            action: params.action,
            windowId: "win-launched-1",
            tierUsed: "window_api",
            detail: `launched ${String(params.appId ?? "")}`,
          };
        }
        throw new Error(`Unexpected RPC: ${method}`);
      },
    });

    const { sessionId } = createSessionForNode(hub, "node-cua-launch", { permissionLevel: "L1" });

    const seenApprovals: Array<{
      approvalId: string;
      toolName: string;
      summary: string;
      commandPreview?: string;
      matchedRule?: string;
    }> = [];
    let nextDecision: "allow_once" | "allow_session" | "reject" = "allow_once";

    const unsub = hub.eventBus.onDurable((evt) => {
      if (evt.kind === "approval_req" && evt.sessionId === sessionId) {
        const p = evt.payload as {
          approvalId: string;
          toolName: string;
          summary: string;
          commandPreview?: string;
          matchedRule?: string;
        };
        seenApprovals.push(p);
        queueMicrotask(() => {
          hub.orchestrator.resolveApproval({
            approvalId: p.approvalId,
            sessionId,
            decision: nextDecision,
            resolvedBy: "owner",
            dispatchToNode: false,
          });
        });
      }
    });
    cleanups.push(unsub);

    // 1. Missing/empty appId rejected before any Node RPC
    const emptyArg = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_launch_app", {
      appId: "   ",
    });
    expect(emptyArg.isError).toBe(true);
    expect(emptyArg.text).toContain("INVALID_ARGUMENT");
    expect(calls).toHaveLength(0);

    // 2. Hard-denylist blocked immediately with APP_DENYLISTED (0 L2 prompts, 0 computer.action RPCs)
    const deniedPassMgr = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_launch_app", {
      appId: "com.apple.keychainaccess",
      windowId: "win-sim-1", // spoofed extra field must NOT override appId preflight
    });
    expect(deniedPassMgr.isError).toBe(true);
    expect(deniedPassMgr.text).toContain("APP_DENYLISTED");
    expect(seenApprovals).toHaveLength(0);
    expect(calls.filter((c) => c.method === "computer.action")).toHaveLength(0);

    // 3. allowlist_only unlisted app blocked with APP_NOT_ALLOWLISTED (0 L2 prompts, 0 computer.action RPCs)
    const deniedUnlisted = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_launch_app", {
      appId: "org.example.unlisted-blocked",
    });
    expect(deniedUnlisted.isError).toBe(true);
    expect(deniedUnlisted.text).toContain("APP_NOT_ALLOWLISTED");
    expect(seenApprovals).toHaveLength(0);
    expect(calls.filter((c) => c.method === "computer.action")).toHaveLength(0);

    // 4. Allowlisted allowWrite=true app passes directly at L1 (0 L2 prompts)
    const allowedL1 = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_launch_app", {
      appId: "com.apple.iphonesimulator",
    });
    expect(allowedL1.isError).toBe(false);
    expect(allowedL1.data).toMatchObject({
      nodeId: "node-cua-launch",
      ok: true,
      action: "launch_app",
      windowId: "win-launched-1",
      tierUsed: "window_api",
      detail: "launched com.apple.iphonesimulator",
    });
    expect(seenApprovals).toHaveLength(0);

    // 5. Unlisted / non-allowWrite app in allowlist_with_l2 escalates to L2 with clear commandPreview & summary
    nextDecision = "allow_once";
    const escalatedOk = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_launch_app", {
      appId: "org.gnome.Calculator.desktop",
    });
    expect(escalatedOk.isError).toBe(false);
    expect(escalatedOk.data).toMatchObject({
      ok: true,
      action: "launch_app",
      windowId: "win-launched-1",
      tierUsed: "window_api",
      detail: "launched org.gnome.Calculator.desktop",
    });
    expect(seenApprovals).toHaveLength(1);
    expect(seenApprovals[0]?.toolName).toBe("nous_computer_launch_app");
    expect(seenApprovals[0]?.commandPreview).toBe(
      "nous_computer_launch_app(appId=org.gnome.Calculator.desktop)",
    );
    expect(seenApprovals[0]?.summary).toContain(
      "Desktop CUA write on org.gnome.Calculator.desktop — launch_app",
    );
    expect(seenApprovals[0]?.matchedRule).toContain("org.gnome.Calculator.desktop");

    // 6. Rejecting L2 approval blocks launch_app without invoking computer.action
    const actionCountBeforeReject = calls.filter((c) => c.method === "computer.action").length;
    nextDecision = "reject";
    const escalatedRejected = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_launch_app", {
      appId: "org.gnome.Calculator.desktop",
    });
    expect(escalatedRejected.isError).toBe(true);
    expect(escalatedRejected.text).toContain("L2_APPROVAL_REJECTED");
    expect(seenApprovals).toHaveLength(2);
    expect(calls.filter((c) => c.method === "computer.action")).toHaveLength(actionCountBeforeReject);

    // 7. Benign unlisted `nous_computer_launch_app` escalates as Soft L2 (`denyAllowSession: false`),
    // so `allow_session` caches subsequent launches AND Bot `ruleOverrides["hub_tool:nous_computer_launch_app"] = "allow_l1"` works,
    // while sensitive apps (Terminal) remain strictly Hard L2 (`denyAllowSession: true`)!
    nextDecision = "allow_session";
    const allowSessLaunch = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_launch_app", {
      appId: "org.gnome.Calculator.desktop",
    });
    expect(allowSessLaunch.isError).toBe(false);
    expect(seenApprovals).toHaveLength(3);
    const cachedLaunch = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_launch_app", {
      appId: "org.gnome.Calculator.desktop",
    });
    expect(cachedLaunch.isError).toBe(false);
    expect(seenApprovals).toHaveLength(3); // Reused Soft L2 allow_session grant

    const autoLaunchBot = hub.orchestrator.createBot({
      name: "AutoLaunchBot",
      defaultNodeId: "node-cua-launch",
      defaultProvider: "mock-acp",
      defaultModel: "mock-model",
      homeDir: workspaceDir,
      permissionPolicy: "L1",
      toolGroups: ["core", "computer"],
      approvalRules: {
        ruleOverrides: {
          "hub_tool:nous_computer_launch_app": "allow_l1",
        },
      },
    });
    const autoLaunchSess = hub.orchestrator.createSession({ botId: autoLaunchBot.id });
    const autoLaunchOk = await callMcpTool(baseUrl, hub, autoLaunchSess.id, "nous_computer_launch_app", {
      appId: "org.gnome.Calculator.desktop",
    });
    expect(autoLaunchOk.isError).toBe(false);
    expect(hub.orchestrator.listPendingApprovals(10)).toHaveLength(0);

    // Sensitive app (Terminal) MUST STILL require Hard L2 even with `ruleOverrides["hub_tool:nous_computer_launch_app"] = "allow_l1"`!
    const termPendingSeen: Array<{ approvalId: string; denyAllowSession?: boolean; riskTier?: string }> = [];
    const unsubAuto = hub.eventBus.onDurable((evt) => {
      if (evt.kind === "approval_req" && evt.sessionId === autoLaunchSess.id) {
        const p = evt.payload as { approvalId: string; denyAllowSession?: boolean; riskTier?: string };
        termPendingSeen.push(p);
        queueMicrotask(() => {
          hub.orchestrator.resolveApproval({
            approvalId: p.approvalId,
            sessionId: autoLaunchSess.id,
            decision: "reject",
            resolvedBy: "owner",
            dispatchToNode: false,
          });
        });
      }
    });
    cleanups.push(unsubAuto);
    const termBlocked = await callMcpTool(baseUrl, hub, autoLaunchSess.id, "nous_computer_launch_app", {
      appId: "com.apple.Terminal",
    });
    expect(termBlocked.isError).toBe(true);
    expect(termBlocked.text).toContain("L2_APPROVAL_REJECTED");
    expect(termPendingSeen).toHaveLength(1);
    expect(termPendingSeen[0]?.denyAllowSession).toBe(true);
    expect(termPendingSeen[0]?.riskTier).toBe("hard_l2");
  });

  it("[type_text Redaction] redacts raw text from L2 approval summaries, approval_req.rawInput, tool_start.input SQLite events, and error messages", async () => {
    const { hub, baseUrl, wsUrl, workspaceDir } = await startHub();
    const secretText = "MyUltraPrivateInput!9876";
    const receivedTexts: string[] = [];

    const { ws } = await connectMockNode({
      wsUrl,
      nodeId: "node-cua-redact",
      allowedRoots: [workspaceDir],
      onRpc: (method, params) => {
        if (method === "computer.preflight") {
          return {
            allowed: true,
            policyDecision: "require_l2",
            denyAllowSession: true,
            app: SIMULATOR_APP,
            windowTitle: "Notes Window",
          } satisfies DesktopCuaPreflightResult;
        }
        if (method === "session.run_turn") {
          return { accepted: true };
        }
        if (method === "computer.action") {
          if (params.target === "@u-fail") {
            throw new Error(`Failed typing "${String(params.text)}" into element`);
          }
          receivedTexts.push(String(params.text ?? ""));
          return { ok: true, action: params.action, windowId: params.windowId };
        }
        throw new Error(`Unexpected RPC: ${method}`);
      },
    });

    const { sessionId } = createSessionForNode(hub, "node-cua-redact", { permissionLevel: "L1" });

    const unsub = hub.eventBus.onDurable((evt) => {
      if (evt.kind === "approval_req" && evt.sessionId === sessionId) {
        const p = evt.payload as { approvalId: string };
        queueMicrotask(() => {
          hub.orchestrator.resolveApproval({
            approvalId: p.approvalId,
            sessionId,
            decision: "allow_once",
            resolvedBy: "owner",
            dispatchToNode: false,
          });
        });
      }
    });
    cleanups.push(unsub);

    // 1. Call nous_computer_type_text through L2 approval
    const typed = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_type_text", {
      windowId: "win-sim-1",
      target: "@u5",
      text: secretText,
      mode: "type_text",
    });
    expect(typed.isError).toBe(false);
    // Real text still reaches the Node over secure transport
    expect(receivedTexts).toEqual([secretText]);

    // 2. Error message echoing raw text must be scrubbed before returning to MCP caller
    const failedType = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_type_text", {
      windowId: "win-sim-1",
      target: "@u-fail",
      text: secretText,
    });
    expect(failedType.isError).toBe(true);
    expect(failedType.text).not.toContain(secretText);
    expect(failedType.text).toContain(`[redacted text, ${secretText.length} chars]`);

    // 3. Node pushing tool_start event for nous_computer_type_text must have input.text redacted before SQLite persistence
    const turnSecret = "TurnEventTypedSecret456";
    const turnSecret2 = "PrefixedMcpTypedSecret789";
    const sub = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "cua-redact-turn-1",
      sessionId,
      userPrompt: "Type text into simulator",
      cwd: workspaceDir,
    });
    ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        priority: "normal",
        method: "session.event",
        params: {
          sessionId,
          runId: sub.runId,
          generation: sub.generation,
          seq: 1,
          event: {
            type: "tool_start",
            callId: "call-type-1",
            name: "nous_computer_type_text",
            input: { windowId: "win-sim-1", target: "@u5", text: turnSecret },
          },
        },
      }),
    );
    ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        priority: "normal",
        method: "session.event",
        params: {
          sessionId,
          runId: sub.runId,
          generation: sub.generation,
          seq: 2,
          event: {
            type: "tool_start",
            callId: "call-type-2",
            name: "mcp__nous-hub__nous_computer_type_text",
            input: { windowId: "win-sim-1", target: "@u6", text: turnSecret2 },
          },
        },
      }),
    );

    // Wait briefly for event ingestion
    await new Promise((r) => setTimeout(r, 80));

    // Audit EVERY row in SQLite session_events and session_fts for zero raw text leakage
    const rows = hub.coreDb.db
      .prepare("SELECT kind, payload_json FROM session_events WHERE session_id = ?")
      .all(sessionId) as Array<{ kind: string; payload_json: string }>;
    const ftsRows = hub.coreDb.db
      .prepare("SELECT content FROM session_fts WHERE session_id = ?")
      .all(sessionId) as Array<{ content: string }>;

    const allPersisted = [
      ...rows.map((r) => r.payload_json),
      ...ftsRows.map((r) => r.content),
    ].join("\n");
    expect(allPersisted).not.toContain(secretText);
    expect(allPersisted).not.toContain(turnSecret);
    expect(allPersisted).not.toContain(turnSecret2);

    const approvalRows = rows.filter((r) => r.kind === "approval_req");
    expect(approvalRows.length).toBeGreaterThanOrEqual(1);
    for (const row of approvalRows) {
      expect(row.payload_json).not.toContain(secretText);
      expect(row.payload_json).toContain(`[redacted text, ${secretText.length} chars]`);
    }

    const toolCallRows = rows.filter((r) => r.kind === "tool_call");
    expect(toolCallRows).toHaveLength(2);
    const parsedToolStart1 = JSON.parse(toolCallRows[0]!.payload_json) as {
      toolCategory?: string;
      input?: { text?: string };
    };
    expect(parsedToolStart1.toolCategory).toBe("computer");
    expect(parsedToolStart1.input?.text).toBe(`[redacted text, ${turnSecret.length} chars]`);
    const parsedToolStart2 = JSON.parse(toolCallRows[1]!.payload_json) as {
      toolCategory?: string;
      input?: { text?: string };
    };
    expect(parsedToolStart2.toolCategory).toBe("computer");
    expect(parsedToolStart2.input?.text).toBe(`[redacted text, ${turnSecret2.length} chars]`);
  });

  it("[Transport Security Guard] blocks non-loopback cleartext ws:// with INSECURE_TRANSPORT_BLOCKED (except computer.capabilities), allows wss/https proxy and explicit opt-in", async () => {
    const { hub, baseUrl, wsUrl, workspaceDir } = await startHub();

    // Node A: simulated non-loopback cleartext ws:// via reverse-proxy headers (XFF non-loopback + http)
    const insecureNode = await connectMockNode({
      wsUrl,
      nodeId: "node-insecure-lan",
      allowedRoots: [workspaceDir],
      headers: {
        "x-forwarded-for": "203.0.113.55",
        "x-forwarded-proto": "http",
      },
      onRpc: (method) => {
        if (method === "computer.capabilities") return SAMPLE_CAPS;
        throw new Error(`Insecure node must not receive ${method}`);
      },
    });

    // Node B: non-loopback behind TLS reverse proxy (x-forwarded-proto: https)
    await connectMockNode({
      wsUrl,
      nodeId: "node-tls-lan",
      allowedRoots: [workspaceDir],
      headers: {
        "x-forwarded-for": "203.0.113.56",
        "x-forwarded-proto": "https",
      },
      onRpc: (method) => {
        if (method === "computer.capabilities") return SAMPLE_CAPS;
        if (method === "computer.apps") return { apps: [] };
        throw new Error(`Unexpected RPC ${method}`);
      },
    });

    const authHeaders = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    // 1. computer.capabilities IS allowed on insecure node so status can still be inspected
    const capsRes = await fetch(`${baseUrl}/api/v1/nodes/node-insecure-lan/computer/capabilities`, {
      headers: authHeaders,
    });
    expect(capsRes.status).toBe(200);
    expect(((await capsRes.json()) as { available: boolean }).available).toBe(true);

    // 2. All other REST computer.* endpoints are blocked with 403 INSECURE_TRANSPORT_BLOCKED
    const blockedRestCalls = [
      fetch(`${baseUrl}/api/v1/nodes/node-insecure-lan/computer/apps`, { headers: authHeaders }),
      fetch(`${baseUrl}/api/v1/nodes/node-insecure-lan/computer/windows`, { headers: authHeaders }),
      fetch(`${baseUrl}/api/v1/nodes/node-insecure-lan/computer/snapshot`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ windowId: "win-sim-1" }),
      }),
      fetch(`${baseUrl}/api/v1/nodes/node-insecure-lan/computer/screenshot`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ windowId: "win-sim-1" }),
      }),
      fetch(`${baseUrl}/api/v1/nodes/node-insecure-lan/computer/action`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ windowId: "win-sim-1", action: "focus" }),
      }),
    ];
    for (const promise of blockedRestCalls) {
      const res = await promise;
      expect(res.status).toBe(403);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("INSECURE_TRANSPORT_BLOCKED");
    }

    // 3. MCP tools on insecure node: capabilities allowed, apps/snapshot/click blocked with INSECURE_TRANSPORT_BLOCKED
    const { sessionId } = createSessionForNode(hub, "node-insecure-lan", { permissionLevel: "L1" });
    const mcpCaps = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_capabilities", {});
    expect(mcpCaps.isError).toBe(false);

    for (const [tool, args] of [
      ["nous_computer_apps", {}],
      ["nous_computer_windows", {}],
      ["nous_computer_snapshot", { windowId: "win-sim-1" }],
      ["nous_computer_screenshot", { windowId: "win-sim-1" }],
      ["nous_computer_click", { windowId: "win-sim-1", target: "@u1" }],
      ["nous_computer_launch_app", { appId: "com.apple.iphonesimulator" }],
      ["nous_computer_script", { windowId: "win-sim-1", script: "await win.focus();" }],
      ["nous_computer_flow", { action: "compile", windowId: "win-sim-1", slug: "demo-flow" }],
    ] as Array<[string, Record<string, unknown>]>) {
      const res = await callMcpTool(baseUrl, hub, sessionId, tool, args);
      expect(res.isError).toBe(true);
      expect(res.text).toContain("INSECURE_TRANSPORT_BLOCKED");
    }
    // Only computer.capabilities RPCs should have hit insecureNode
    expect(insecureNode.calls.every((c) => c.method === "computer.capabilities")).toBe(true);

    // 4. TLS-proxied node IS allowed
    const tlsAppsRes = await fetch(`${baseUrl}/api/v1/nodes/node-tls-lan/computer/apps`, {
      headers: authHeaders,
    });
    expect(tlsAppsRes.status).toBe(200);
    expect(await tlsAppsRes.json()).toEqual({ apps: [] });

    // 5. Explicit HubServer allowInsecureDesktopCuaTransport: true permits non-loopback cleartext
    const optIn = await startHub({ allowInsecureDesktopCuaTransport: true });
    await connectMockNode({
      wsUrl: optIn.wsUrl,
      nodeId: "node-insecure-optin",
      allowedRoots: [optIn.workspaceDir],
      headers: {
        "x-forwarded-for": "203.0.113.99",
        "x-forwarded-proto": "http",
      },
      onRpc: (method) => {
        if (method === "computer.apps") return { apps: [] };
        return SAMPLE_CAPS;
      },
    });
    const optInRes = await fetch(`${optIn.baseUrl}/api/v1/nodes/node-insecure-optin/computer/apps`, {
      headers: { authorization: `Bearer ${optIn.hub.apiToken}` },
    });
    expect(optInRes.status).toBe(200);
    expect(await optInRes.json()).toEqual({ apps: [] });
  });

  it("[REST APIs + Error Mapping] supports all 6 /computer/* routes, validates inputs (400 INVALID_REQUEST), and maps all 20 DesktopCuaErrorCode values accurately", async () => {
    const { hub, baseUrl, wsUrl, workspaceDir } = await startHub();
    let forcedErrorCode: DesktopCuaErrorCode | null = null;

    await connectMockNode({
      wsUrl,
      nodeId: "node-cua-rest",
      allowedRoots: [workspaceDir],
      onRpc: (method, params) => {
        if (forcedErrorCode) {
          throw rpcError(forcedErrorCode, `Simulated ${forcedErrorCode}`);
        }
        switch (method) {
          case "computer.capabilities":
            return SAMPLE_CAPS;
          case "computer.apps":
            return {
              apps: [{ app: SIMULATOR_APP, name: "Simulator", active: true, windowCount: 1 }],
            };
          case "computer.windows":
            return { windows: [SIMULATOR_WINDOW] };
          case "computer.snapshot":
            return SAMPLE_SNAPSHOT;
          case "computer.screenshot":
            return SAMPLE_SCREENSHOT;
          case "computer.action":
            return { ok: true, action: params.action, windowId: params.windowId };
          default:
            throw new Error(`Unexpected RPC ${method}`);
        }
      },
    });

    const authHeaders = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    // Unauthenticated request -> 401
    const unauth = await fetch(`${baseUrl}/api/v1/nodes/node-cua-rest/computer/capabilities`);
    expect(unauth.status).toBe(401);

    // 1. GET capabilities
    const caps = await fetch(`${baseUrl}/api/v1/nodes/node-cua-rest/computer/capabilities?refresh=true`, {
      headers: authHeaders,
    });
    expect(caps.status).toBe(200);
    expect(((await caps.json()) as DesktopCuaCapabilities).provider).toBe("macos-ax");

    // 2. GET apps
    const apps = await fetch(`${baseUrl}/api/v1/nodes/node-cua-rest/computer/apps?includeBackground=false`, {
      headers: authHeaders,
    });
    expect(apps.status).toBe(200);
    expect(((await apps.json()) as { apps: unknown[] }).apps).toHaveLength(1);

    // 3. GET windows
    const wins = await fetch(
      `${baseUrl}/api/v1/nodes/node-cua-rest/computer/windows?appId=com.apple.iphonesimulator&includeMinimized=false`,
      { headers: authHeaders },
    );
    expect(wins.status).toBe(200);
    expect(((await wins.json()) as { windows: DesktopCuaWindowInfo[] }).windows).toHaveLength(1);

    // Invalid boolean query param -> 400 INVALID_REQUEST
    const badQuery = await fetch(
      `${baseUrl}/api/v1/nodes/node-cua-rest/computer/windows?includeMinimized=maybe`,
      { headers: authHeaders },
    );
    expect(badQuery.status).toBe(400);
    expect(((await badQuery.json()) as { error: string }).error).toBe("INVALID_REQUEST");

    // 4. POST snapshot
    const snap = await fetch(`${baseUrl}/api/v1/nodes/node-cua-rest/computer/snapshot`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ windowId: "win-sim-1", maxDepth: 4, interactiveOnly: true }),
    });
    expect(snap.status).toBe(200);
    expect(((await snap.json()) as DesktopCuaSnapshotResult).snapshotId).toBe("snap-sim-1");

    // Invalid snapshot body -> 400 INVALID_REQUEST
    const badSnap = await fetch(`${baseUrl}/api/v1/nodes/node-cua-rest/computer/snapshot`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ maxDepth: 99 }),
    });
    expect(badSnap.status).toBe(400);
    expect(((await badSnap.json()) as { error: string }).error).toBe("INVALID_REQUEST");

    // 5. POST screenshot -> stored in ArtifactStore (15m TTL), zero base64
    const shot = await fetch(`${baseUrl}/api/v1/nodes/node-cua-rest/computer/screenshot`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ windowId: "win-sim-1", format: "png" }),
    });
    expect(shot.status).toBe(200);
    const shotText = await shot.text();
    expect(shotText).not.toContain(SAMPLE_PNG_BASE64);
    const shotJson = JSON.parse(shotText) as Record<string, unknown>;
    expect(shotJson.base64).toBeUndefined();
    const restRef = ArtifactRefSchema.parse(shotJson.artifact);
    const restDl = await fetch(restRef.downloadUrl!);
    expect(restDl.status).toBe(200);
    expect(Buffer.from(await restDl.arrayBuffer()).equals(SAMPLE_PNG_BYTES)).toBe(true);

    // 6. POST action
    const act = await fetch(`${baseUrl}/api/v1/nodes/node-cua-rest/computer/action`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ windowId: "win-sim-1", action: "press_key", keys: ["Enter"] }),
    });
    expect(act.status).toBe(200);
    expect(((await act.json()) as { ok: boolean }).ok).toBe(true);

    // Invalid action body -> 400 INVALID_REQUEST
    const badAct = await fetch(`${baseUrl}/api/v1/nodes/node-cua-rest/computer/action`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ action: "not_a_real_action" }),
    });
    expect(badAct.status).toBe(400);
    expect(((await badAct.json()) as { error: string }).error).toBe("INVALID_REQUEST");

    // Offline node -> 503 NODE_OFFLINE
    const offlineRes = await fetch(`${baseUrl}/api/v1/nodes/node-does-not-exist/computer/apps`, {
      headers: authHeaders,
    });
    expect(offlineRes.status).toBe(503);
    expect(((await offlineRes.json()) as { error: string }).error).toBe("NODE_OFFLINE");

    // Exhaustive over-the-wire HTTP status mapping for ALL 20 DesktopCuaErrorCode values!
    for (const code of DesktopCuaErrorCodeSchema.options) {
      forcedErrorCode = code;
      const res = await fetch(`${baseUrl}/api/v1/nodes/node-cua-rest/computer/action`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ windowId: "win-sim-1", action: "focus" }),
      });
      expect(res.status, `Expected HTTP ${DESKTOP_CUA_ERROR_HTTP_STATUS[code]} for ${code}`).toBe(
        DESKTOP_CUA_ERROR_HTTP_STATUS[code],
      );
      const errBody = (await res.json()) as { error: string; message: string };
      expect(errBody.error).toBe(code);
    }
    forcedErrorCode = null;
  });

  it("[PR-1 allow_l1 Preflight Cache, Script Redaction & REST Script ArtifactRef] caches ONLY non-sensitive allow_l1 window decisions, invalidates on error/reconnect, redacts script in L2/SQLite, and materializes REST finalScreenshot", async () => {
    // 1. Unit-level DesktopCuaPreflightCache invariants (TTL, maxEntries, strict eligibility)
    const cache = new DesktopCuaPreflightCache({ ttlMs: 1_000, maxEntries: 2 });
    const allowSafe: DesktopCuaPreflightResult = {
      allowed: true,
      policyDecision: "allow_l1",
      denyAllowSession: false,
      app: SIMULATOR_APP,
    };
    const allowSensitive: DesktopCuaPreflightResult = {
      allowed: true,
      policyDecision: "allow_l1",
      denyAllowSession: false,
      app: TERMINAL_APP,
    };
    const requireL2: DesktopCuaPreflightResult = {
      allowed: true,
      policyDecision: "require_l2",
      denyAllowSession: true,
      app: SIMULATOR_APP,
    };
    const denyResult: DesktopCuaPreflightResult = {
      allowed: false,
      reason: "APP_DENYLISTED",
      policyDecision: "deny",
      denyAllowSession: true,
      app: KEYCHAIN_APP,
    };

    expect(cache.set("n1", 1, "w1", "write", allowSensitive, 100)).toBe(false);
    expect(cache.set("n1", 1, "w1", "write", requireL2, 100)).toBe(false);
    expect(cache.set("n1", 1, "w1", "write", denyResult, 100)).toBe(false);
    expect(cache.size()).toBe(0);

    expect(cache.set("n1", 1, "w1", "write", allowSafe, 100)).toBe(true);
    expect(cache.get("n1", 1, "w1", "write", 500)).toEqual(allowSafe);
    // Different connectionGen auto-invalidates
    expect(cache.get("n1", 2, "w1", "write", 500)).toBeUndefined();
    // TTL expiry
    expect(cache.set("n1", 1, "w1", "write", allowSafe, 100)).toBe(true);
    expect(cache.get("n1", 1, "w1", "write", 1_101)).toBeUndefined();
    // Bounded maxEntries eviction
    cache.set("n1", 1, "w1", "write", allowSafe, 100);
    cache.set("n1", 1, "w2", "write", allowSafe, 100);
    cache.set("n1", 1, "w3", "write", allowSafe, 100);
    expect(cache.size()).toBe(2);
    expect(cache.get("n1", 1, "w1", "write", 200)).toBeUndefined();

    // 2. sanitizeDesktopCuaToolInput redacts raw script across MCP and RPC tool names
    const secretScript = `await win.typeText({ text: "top-secret-password-in-script" });`;
    expect(
      sanitizeDesktopCuaToolInput("nous_computer_script", {
        windowId: "win-1",
        script: secretScript,
      }),
    ).toEqual({
      windowId: "win-1",
      script: `[redacted script, ${secretScript.length} chars]`,
    });
    expect(
      sanitizeDesktopCuaToolInput("mcp__nous-hub__nous_computer_script", {
        arguments: JSON.stringify({ windowId: "win-1", script: secretScript }),
      }),
    ).toEqual({
      arguments: JSON.stringify({
        windowId: "win-1",
        script: `[redacted script, ${secretScript.length} chars]`,
      }),
    });
    expect(
      sanitizeDesktopCuaToolInput("computer.script", {
        params: { windowId: "win-1", script: secretScript },
      }),
    ).toEqual({
      params: {
        windowId: "win-1",
        script: `[redacted script, ${secretScript.length} chars]`,
      },
    });

    // 3. Live Hub integration: preflight cache hit, non-caching of sensitive/require_l2/deny,
    //    error invalidation, reconnect invalidation, L2 redacted script approval, and REST script screenshot ArtifactRef
    const { hub, baseUrl, wsUrl, workspaceDir } = await startHub();
    const authHeaders = {
      authorization: "Bearer test-hub-token",
      "content-type": "application/json",
    };

    let throwWindowNotFoundNext = false;
    let preflightCalls = 0;

    const makeRpcHandler = () => (method: string, params: Record<string, unknown>) => {
      if (method === "computer.preflight") {
        preflightCalls += 1;
        const winId = String(params.windowId ?? "");
        if (winId === "win-l1-safe") {
          return {
            allowed: true,
            policyDecision: "allow_l1",
            denyAllowSession: false,
            app: SIMULATOR_APP,
            windowTitle: "Safe Window",
          } satisfies DesktopCuaPreflightResult;
        }
        if (winId === "win-l1-sensitive") {
          return {
            allowed: true,
            policyDecision: "allow_l1",
            denyAllowSession: false,
            app: TERMINAL_APP,
            windowTitle: "Terminal",
          } satisfies DesktopCuaPreflightResult;
        }
        if (winId === "win-l2-script") {
          return {
            allowed: true,
            policyDecision: "require_l2",
            denyAllowSession: true,
            app: SIMULATOR_APP,
            windowTitle: "Approval Window",
          } satisfies DesktopCuaPreflightResult;
        }
        if (winId === "win-denied") {
          return {
            allowed: false,
            reason: "APP_DENYLISTED",
            policyDecision: "deny",
            denyAllowSession: true,
            app: KEYCHAIN_APP,
          } satisfies DesktopCuaPreflightResult;
        }
      }
      if (method === "computer.action") {
        if (throwWindowNotFoundNext) {
          throwWindowNotFoundNext = false;
          throw rpcError("WINDOW_NOT_FOUND", "Window closed");
        }
        return { ok: true, action: params.action, windowId: params.windowId };
      }
      if (method === "computer.script") {
        return {
          ok: true,
          windowId: String(params.windowId ?? "win-l1-safe"),
          app: SIMULATOR_APP,
          result: { ran: true },
          logs: ["ok"],
          stateSummary: {
            windowId: String(params.windowId ?? "win-l1-safe"),
            appId: SIMULATOR_APP.appId,
            windowTitle: "Safe Window",
            focused: true,
            opsExecuted: 1,
            helperCalls: 2,
            durationMs: 10,
          },
          ...(params.finalObserve === "screenshot"
            ? { finalScreenshot: SAMPLE_SCREENSHOT }
            : { finalSnapshot: SAMPLE_SNAPSHOT }),
        };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    };

    const conn1 = await connectMockNode({
      wsUrl,
      nodeId: "node-cua-cache",
      allowedRoots: [workspaceDir],
      onRpc: makeRpcHandler(),
    });

    const { sessionId } = createSessionForNode(hub, "node-cua-cache", { permissionLevel: "L1" });

    // Consecutive allow_l1 safe writes on same window -> ONLY 1 preflight RPC!
    await callMcpTool(baseUrl, hub, sessionId, "nous_computer_focus", { windowId: "win-l1-safe" });
    await callMcpTool(baseUrl, hub, sessionId, "nous_computer_focus", { windowId: "win-l1-safe" });
    await callMcpTool(baseUrl, hub, sessionId, "nous_computer_script", {
      windowId: "win-l1-safe",
      script: "await win.focus();",
    });
    expect(preflightCalls).toBe(1);

    // Sensitive category (terminal) is NEVER cached even when allow_l1 -> 2 calls = 2 preflights
    await callMcpTool(baseUrl, hub, sessionId, "nous_computer_focus", { windowId: "win-l1-sensitive" });
    await callMcpTool(baseUrl, hub, sessionId, "nous_computer_focus", { windowId: "win-l1-sensitive" });
    expect(preflightCalls).toBe(3);

    // Denied window is NEVER cached -> 2 calls = 2 preflights
    const denied1 = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_script", {
      windowId: "win-denied",
      script: "await win.focus();",
    });
    const denied2 = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_script", {
      windowId: "win-denied",
      script: "await win.focus();",
    });
    expect(denied1.isError).toBe(true);
    expect(denied1.text).toContain("APP_DENYLISTED");
    expect(denied2.isError).toBe(true);
    expect(preflightCalls).toBe(5);

    // WINDOW_NOT_FOUND immediately invalidates cached (nodeId, windowId)
    throwWindowNotFoundNext = true;
    const missingRes = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_focus", {
      windowId: "win-l1-safe",
    });
    expect(missingRes.isError).toBe(true);
    expect(missingRes.text).toContain("WINDOW_NOT_FOUND");
    expect(preflightCalls).toBe(5); // hit cache before action failed
    // Next call MUST re-run preflight because WINDOW_NOT_FOUND evicted the entry!
    await callMcpTool(baseUrl, hub, sessionId, "nous_computer_focus", { windowId: "win-l1-safe" });
    expect(preflightCalls).toBe(6);

    // Node disconnect + reconnect auto-invalidates cache!
    conn1.ws.close();
    await new Promise((r) => setTimeout(r, 40));
    expect(hub.desktopCuaPreflightCache.size()).toBe(0);
    await connectMockNode({
      wsUrl,
      nodeId: "node-cua-cache",
      allowedRoots: [workspaceDir],
      keyPair: conn1.keyPair,
      onRpc: makeRpcHandler(),
    });
    await callMcpTool(baseUrl, hub, sessionId, "nous_computer_focus", { windowId: "win-l1-safe" });
    expect(preflightCalls).toBe(7);

    // Per-app L2 approval for nous_computer_script redacts script body in approval payload (never raw script!)
    const seenApprovals: Array<Record<string, unknown>> = [];
    const unsub = hub.eventBus.onDurable((evt) => {
      if (evt.kind === "approval_req" && evt.sessionId === sessionId) {
        const p = evt.payload as Record<string, unknown> & { approvalId: string };
        seenApprovals.push(p);
        queueMicrotask(() => {
          hub.orchestrator.resolveApproval({
            approvalId: p.approvalId,
            sessionId,
            decision: "allow_once",
            resolvedBy: "owner",
            dispatchToNode: false,
          });
        });
      }
    });
    cleanups.push(unsub);

    const l2ScriptRes = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_script", {
      windowId: "win-l2-script",
      script: secretScript,
      finalObserve: "delta_snapshot",
    });
    expect(l2ScriptRes.isError).toBe(false);
    expect(seenApprovals).toHaveLength(1);
    const approvalSerialized = JSON.stringify(seenApprovals[0]);
    expect(approvalSerialized).not.toContain("top-secret-password-in-script");
    expect(approvalSerialized).toContain(`[redacted script, ${secretScript.length} chars]`);

    // REST POST /api/v1/nodes/:nodeId/computer/script materializes finalScreenshot into 15m TTL ArtifactRef (zero base64)
    const restScriptRes = await fetch(
      `${baseUrl}/api/v1/nodes/node-cua-cache/computer/script`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          windowId: "win-l1-safe",
          script: "await win.focus();",
          finalObserve: "screenshot",
          screenshotFormat: "png",
        }),
      },
    );
    expect(restScriptRes.status).toBe(200);
    const restScriptText = await restScriptRes.text();
    expect(restScriptText).not.toContain(SAMPLE_PNG_BASE64);
    const restScriptJson = JSON.parse(restScriptText) as {
      ok: boolean;
      finalScreenshot: Record<string, unknown>;
    };
    expect(restScriptJson.ok).toBe(true);
    expect(restScriptJson.finalScreenshot.base64).toBeUndefined();
    const restScriptArt = ArtifactRefSchema.parse(restScriptJson.finalScreenshot.artifact);
    const restShotDl = await fetch(restScriptArt.downloadUrl!);
    expect(restShotDl.status).toBe(200);
    expect(Buffer.from(await restShotDl.arrayBuffer()).equals(SAMPLE_PNG_BYTES)).toBe(true);
  });

  it("[PR-2 Compiled Flows] supports nous_computer_flow MCP & REST CRUD/compile/run/heal, redacts flow inputs in L2 approvals, and materializes 15m TTL screenshot ArtifactRef", async () => {
    // 1. sanitizeDesktopCuaToolInput redacts runtime `inputs` on nous_computer_flow & computer.flow_run
    expect(
      sanitizeDesktopCuaToolInput("nous_computer_flow", {
        action: "run",
        slug: "my-flow",
        windowId: "win-1",
        inputs: { query: "top-secret-flow-input", count: 42 },
      }),
    ).toEqual({
      action: "run",
      slug: "my-flow",
      windowId: "win-1",
      inputs: {
        query: "[redacted input, 21 chars]",
        count: "[redacted input, 2 chars]",
      },
    });
    expect(
      sanitizeDesktopCuaToolInput("computer.flow_run", {
        params: { windowId: "win-1", inputs: { token: "secret-abc" } },
      }),
    ).toEqual({
      params: { windowId: "win-1", inputs: { token: "[redacted input, 10 chars]" } },
    });

    const { hub, baseUrl, wsUrl, workspaceDir } = await startHub();
    const authHeaders = {
      authorization: "Bearer test-hub-token",
      "content-type": "application/json",
    };

    const compiledFlowSample = {
      slug: "sim-search",
      version: 1,
      title: "Simulator Search",
      appId: SIMULATOR_APP.appId,
      platform: "darwin",
      inputs: [{ key: "query", type: "string", required: true }],
      steps: [
        {
          id: "step_1_click",
          op: "click",
          locators: [{ strategy: "role_name", role: "button", name: "Search" }],
        },
        {
          id: "step_2_type",
          op: "type_text",
          locators: [{ strategy: "role_name", role: "text_field", name: "Query" }],
          value: "{{inputs.query}}",
        },
      ],
      assertions: [],
    };

    const seenFlowRuns: Array<Record<string, unknown>> = [];

    await connectMockNode({
      wsUrl,
      nodeId: "node-cua-flow",
      allowedRoots: [workspaceDir],
      onRpc: (method, params) => {
        if (method === "computer.preflight") {
          const winId = String(params.windowId ?? "");
          if (winId === "win-flow-l2") {
            return {
              allowed: true,
              policyDecision: "require_l2",
              denyAllowSession: true,
              app: SIMULATOR_APP,
              windowTitle: "L2 Flow Window",
            } satisfies DesktopCuaPreflightResult;
          }
          return {
            allowed: true,
            policyDecision: "allow_l1",
            denyAllowSession: false,
            app: SIMULATOR_APP,
            windowTitle: "Sim Window",
          } satisfies DesktopCuaPreflightResult;
        }
        if (method === "computer.flow_compile") {
          return {
            ...compiledFlowSample,
            slug: String(params.slug ?? "sim-search"),
          };
        }
        if (method === "computer.flow_run") {
          seenFlowRuns.push(params);
          const flowObj = params.flow as { slug: string; version: number; steps: unknown[] };
          return {
            status: "completed",
            slug: flowObj.slug,
            version: flowObj.version,
            windowId: String(params.windowId ?? "win-sim-1"),
            app: SIMULATOR_APP,
            stepsExecuted: flowObj.steps.length - Number(params.startStepIndex ?? 0),
            totalSteps: flowObj.steps.length,
            assertionsPassed: 0,
            totalAssertions: 0,
            helperCalls: 2,
            durationMs: 14,
            outputs: {},
            stateSummary: {
              windowId: String(params.windowId ?? "win-sim-1"),
              appId: SIMULATOR_APP.appId,
              windowTitle: "Sim Window",
              focused: true,
              opsExecuted: flowObj.steps.length - Number(params.startStepIndex ?? 0),
              helperCalls: 2,
              durationMs: 14,
            },
            ...(params.finalObserve === "screenshot"
              ? { finalScreenshot: SAMPLE_SCREENSHOT }
              : { finalSnapshot: SAMPLE_SNAPSHOT }),
          };
        }
        throw new Error(`Unexpected RPC: ${method}`);
      },
    });

    const { sessionId } = createSessionForNode(hub, "node-cua-flow", { permissionLevel: "L1" });

    // 2. Compile + save via MCP nous_computer_flow
    const compiled = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_flow", {
      action: "compile",
      windowId: "win-sim-1",
      slug: "sim-search",
      save: true,
    });
    expect(compiled.isError).toBe(false);
    expect(compiled.data?.saved).toBe(true);
    expect((compiled.data?.flow as { version: number }).version).toBe(1);

    // 3. List & Get via MCP
    const listed = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_flow", {
      action: "list",
    });
    expect(listed.isError).toBe(false);
    expect((listed.data?.flows as Array<{ slug: string }>).map((f) => f.slug)).toEqual([
      "sim-search",
    ]);

    const got = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_flow", {
      action: "get",
      slug: "sim-search",
    });
    expect(got.isError).toBe(false);
    expect((got.data?.flow as { slug: string }).slug).toBe("sim-search");

    // 4. Run with finalObserve: "screenshot" -> 15m TTL ArtifactRef (zero base64)
    const runRes = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_flow", {
      action: "run",
      slug: "sim-search",
      windowId: "win-sim-1",
      inputs: { query: "hello" },
      finalObserve: "screenshot",
      screenshotFormat: "png",
    });
    expect(runRes.isError).toBe(false);
    expect(runRes.text).not.toContain(SAMPLE_PNG_BASE64);
    const runShot = runRes.data?.finalScreenshot as Record<string, unknown>;
    expect(runShot?.base64).toBeUndefined();
    const runArt = ArtifactRefSchema.parse(runShot?.artifact);
    expect(runArt.downloadUrl).toBeTruthy();

    // 5. Heal step_1_click (v1 -> v2) with replayRemaining: true -> starts at startStepIndex=0 and bumps healCount=1
    const healed = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_flow", {
      action: "heal",
      slug: "sim-search",
      stepId: "step_1_click",
      expectedVersion: 1,
      locators: [{ strategy: "role_name", role: "button", name: "Find" }],
      replayRemaining: true,
      windowId: "win-sim-1",
      inputs: { query: "hello" },
      finalObserve: "screenshot",
    });
    expect(healed.isError).toBe(false);
    expect(healed.text).not.toContain(SAMPLE_PNG_BASE64);
    const healedFlow = healed.data?.flow as {
      version: number;
      metadata?: { healCount?: number; lastHealedStepId?: string };
    };
    expect(healedFlow.version).toBe(2);
    expect(healedFlow.metadata?.healCount).toBe(1);
    expect(healedFlow.metadata?.lastHealedStepId).toBe("step_1_click");
    expect(seenFlowRuns.at(-1)?.startStepIndex).toBe(0);

    // 6. Per-app L2 approval for nous_computer_flow redacts runtime `inputs` values!
    const seenApprovals: Array<Record<string, unknown>> = [];
    const unsub = hub.eventBus.onDurable((evt) => {
      if (evt.kind === "approval_req" && evt.sessionId === sessionId) {
        const p = evt.payload as Record<string, unknown> & { approvalId: string };
        seenApprovals.push(p);
        queueMicrotask(() => {
          hub.orchestrator.resolveApproval({
            approvalId: p.approvalId,
            sessionId,
            decision: "allow_once",
            resolvedBy: "owner",
            dispatchToNode: false,
          });
        });
      }
    });
    cleanups.push(unsub);

    const secretQuery = "SecretFlowInputValue_5599";
    const l2Run = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_flow", {
      action: "run",
      slug: "sim-search",
      windowId: "win-flow-l2",
      inputs: { query: secretQuery },
    });
    expect(l2Run.isError).toBe(false);
    expect(seenApprovals).toHaveLength(1);
    expect(JSON.stringify(seenApprovals[0])).not.toContain(secretQuery);

    // 7. REST APIs: list, get, PUT (with 409 version conflict), run, heal, delete
    const restList = await fetch(`${baseUrl}/api/v1/computer/flows`, { headers: authHeaders });
    expect(restList.status).toBe(200);
    expect(((await restList.json()) as { flows: Array<{ slug: string }> }).flows).toHaveLength(1);

    const restConflict = await fetch(`${baseUrl}/api/v1/computer/flows/sim-search`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ flow: { ...compiledFlowSample, version: 3 }, expectedVersion: 1 }),
    });
    expect(restConflict.status).toBe(409);

    const restRun = await fetch(
      `${baseUrl}/api/v1/nodes/node-cua-flow/computer/flows/sim-search/run`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          windowId: "win-sim-1",
          inputs: { query: "via-rest" },
          finalObserve: "screenshot",
        }),
      },
    );
    expect(restRun.status).toBe(200);
    const restRunText = await restRun.text();
    expect(restRunText).not.toContain(SAMPLE_PNG_BASE64);

    const restDelete = await fetch(`${baseUrl}/api/v1/computer/flows/sim-search`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(restDelete.status).toBe(200);
    const restAfterDel = await fetch(`${baseUrl}/api/v1/computer/flows/sim-search`, {
      headers: authHeaders,
    });
    expect(restAfterDel.status).toBe(404);
  });
});
