import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import {
  ArtifactRefSchema,
  type DesktopCuaCapabilities,
  type DesktopCuaPreflightResult,
  type DesktopCuaScreenshotResult,
  type DesktopCuaScriptResult,
} from "@nous/protocol";
import { generateEd25519KeyPair, signChallenge } from "../auth.js";
import { HubServer } from "../hub-server.js";

const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

const SAMPLE_JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9,
]);
const SAMPLE_JPEG_BASE64 = SAMPLE_JPEG_BYTES.toString("base64");

const SAMPLE_CAPS: DesktopCuaCapabilities = {
  available: true,
  provider: "macos-ax",
  backgroundInput: true,
  helperVersion: "0.9.0",
  responsibleProcess: "dev.nous.cua-helper",
  sessionState: "active",
  permissions: {
    accessibility: "granted",
    screenRecording: "granted",
  },
};

const TEST_APP = {
  appId: "com.example.editor",
  pid: 4201,
  processStartTimeMs: 1_700_000_000_000,
  bundleId: "com.example.editor",
  executablePath: "/Applications/Editor.app/Contents/MacOS/Editor",
  codeSignValid: true,
  sensitiveCategory: "none" as const,
};

interface McpToolSpec {
  name: string;
  description?: string;
  inputSchema?: {
    properties?: Record<string, unknown>;
  };
}

async function listMcpTools(
  baseUrl: string,
  hub: HubServer,
  sessionId: string,
): Promise<McpToolSpec[]> {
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
      method: "tools/list",
      params: {},
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { result?: { tools?: McpToolSpec[] } };
  return body.result?.tools ?? [];
}

async function callMcpTool(
  baseUrl: string,
  hub: HubServer,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{
  isError: boolean;
  text: string;
  data?: Record<string, unknown>;
  imageBlocks: Array<{ type: "image"; data: string; mimeType: string }>;
}> {
  const token = hub.tools.signSessionToken(sessionId);
  const res = await fetch(`${baseUrl}/mcp/v1/sessions/${encodeURIComponent(sessionId)}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    result?: {
      isError?: boolean;
      content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    };
  };
  const content = body.result?.content ?? [];
  const text = content.find((c) => c.type === "text")?.text ?? "";
  const imageBlocks = content.filter(
    (c): c is { type: "image"; data: string; mimeType: string } =>
      c.type === "image" && typeof c.data === "string" && typeof c.mimeType === "string",
  );
  let data: Record<string, unknown> | undefined;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      data = parsed as Record<string, unknown>;
    }
  } catch {
    data = undefined;
  }
  return { isError: Boolean(body.result?.isError), text, data, imageBlocks };
}

describe("Hub MCP Desktop CUA Ergonomics, Crop & Keyframes", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // continue teardown
      }
    }
  });

  async function setupHubAndNode(
    onRpc: (method: string, params: Record<string, unknown>) => unknown | Promise<unknown>,
  ) {
    const dir = join(
      tmpdir(),
      `nous-hub-cua-erg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    );
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "test-hub-token",
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 20,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      approvalTimeoutMs: 5_000,
    });
    const started = await hub.start();
    cleanups.push(() => hub.stop());

    const keyPair = generateEd25519KeyPair();
    const nodeId = "node-cua-erg";
    const ws = new WebSocket(started.wsNodeUrl);
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Mock node handshake timeout")), 5000);
      ws.on("message", async (raw) => {
        const msg = JSON.parse(raw.toString("utf-8")) as {
          id?: string;
          method?: string;
          params?: Record<string, unknown>;
          result?: { ok?: boolean };
        };
        if (msg.method === "node.challenge" && typeof msg.params?.nonce === "string") {
          const sig = signChallenge(msg.params.nonce, nodeId, keyPair.privateKeyPem);
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: `reg-${nodeId}`,
              priority: "control",
              method: "node.register",
              params: {
                nodeId,
                name: nodeId,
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
                allowedRoots: [dir],
                activeRuns: [],
              },
            }),
          );
          return;
        }
        if (msg.id === `reg-${nodeId}` && msg.result?.ok) {
          clearTimeout(timer);
          resolve();
          return;
        }
        if (msg.method && msg.id) {
          const params = msg.params ?? {};
          try {
            const result = await onRpc(msg.method, params);
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
          } catch (err) {
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: {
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

    const bot = hub.orchestrator.createBot({
      name: "cua-erg-bot",
      defaultNodeId: nodeId,
      defaultProvider: "mock-acp",
      defaultModel: "mock-model",
      homeDir: tmpdir(),
      permissionPolicy: "L1",
    });
    const session = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId,
      title: "Desktop CUA Ergonomics Test",
    });

    return { hub, baseUrl: started.baseUrl, sessionId: session.id };
  }

  it("exposes win.* cheat sheet on nous_computer_script and batch-first nudges on atomic tools", async () => {
    const { hub, baseUrl, sessionId } = await setupHubAndNode(() => ({}));
    const specs = await listMcpTools(baseUrl, hub, sessionId);
    const byName = new Map(specs.map((s) => [s.name, s]));

    const scriptSpec = byName.get("nous_computer_script");
    expect(scriptSpec?.description).toContain("win.* API cheat sheet");
    expect(scriptSpec?.description).toContain("win.click('@u3'");
    expect(scriptSpec?.description).toContain("win.screenshot(");
    expect(scriptSpec?.description).toContain("win.assert(");
    expect(scriptSpec?.description).toContain("win.moveResize(");
    expect(scriptSpec?.description).toContain("HUMAN_INPUT_PREEMPTED");
    expect(scriptSpec?.description).toContain("Example:");

    for (const atomic of [
      "nous_computer_click",
      "nous_computer_type_text",
      "nous_computer_press_key",
      "nous_computer_scroll",
    ]) {
      expect(byName.get(atomic)?.description, `Missing batch-first nudge on ${atomic}`).toContain(
        "nous_computer_script",
      );
    }

    const screenshotSpec = byName.get("nous_computer_screenshot");
    expect(screenshotSpec?.inputSchema?.properties?.crop).toBeDefined();
  });

  it("forwards crop + returns cropBoundsLogical on screenshot, materializes script keyframes as inline MCP images, and preserves partial-failure logs/recoverySnapshot", async () => {
    const seenScreenshotParams: Record<string, unknown>[] = [];
    let scriptMode: "keyframes" | "partial_fail" = "keyframes";

    const { hub, baseUrl, sessionId } = await setupHubAndNode((method, params) => {
      if (method === "computer.preflight") {
        return {
          allowed: true,
          policyDecision: "allow_l1",
          denyAllowSession: false,
          app: TEST_APP,
          windowTitle: "Editor",
        } satisfies DesktopCuaPreflightResult;
      }
      if (method === "computer.screenshot") {
        seenScreenshotParams.push(params);
        return {
          screenshotId: "shot_crop_1",
          windowId: String(params.windowId),
          app: TEST_APP,
          mimeType: "image/jpeg",
          base64: SAMPLE_JPEG_BASE64,
          byteSize: SAMPLE_JPEG_BYTES.byteLength,
          imageSizePx: { width: 400, height: 240 },
          windowBoundsLogical: { x: 100, y: 50, width: 800, height: 600 },
          cropBoundsLogical: { x: 300, y: 110, width: 400, height: 240 },
          dpiScale: 2,
          redactedRegionsCount: 1,
        } satisfies DesktopCuaScreenshotResult;
      }
      if (method === "computer.script") {
        if (scriptMode === "keyframes") {
          const kfShot: DesktopCuaScreenshotResult = {
            screenshotId: "shot_kf_1",
            windowId: String(params.windowId),
            app: TEST_APP,
            mimeType: "image/jpeg",
            base64: SAMPLE_JPEG_BASE64,
            byteSize: SAMPLE_JPEG_BYTES.byteLength,
            imageSizePx: { width: 320, height: 200 },
            windowBoundsLogical: { x: 0, y: 0, width: 800, height: 600 },
            cropBoundsLogical: { x: 100, y: 100, width: 320, height: 200 },
            dpiScale: 2,
            redactedRegionsCount: 0,
          };
          return {
            ok: true,
            windowId: String(params.windowId),
            app: TEST_APP,
            result: { clicked: true },
            logs: ["captured keyframe"],
            stateSummary: {
              windowId: String(params.windowId),
              appId: TEST_APP.appId,
              opsExecuted: 3,
              helperCalls: 3,
              durationMs: 42,
            },
            keyframes: [{ label: "after-zoom", screenshot: kfShot }],
          } satisfies DesktopCuaScriptResult;
        }
        return {
          ok: false,
          windowId: String(params.windowId),
          app: TEST_APP,
          error: "win.click failed: unknown method",
          failedOp: "click",
          logs: ["step 1 ok"],
          stateSummary: {
            windowId: String(params.windowId),
            appId: TEST_APP.appId,
            opsExecuted: 2,
            helperCalls: 2,
            durationMs: 18,
          },
          recoverySnapshot: {
            snapshotId: "snap_rec_1",
            windowId: String(params.windowId),
            app: TEST_APP,
            bounds: { x: 0, y: 0, width: 800, height: 600 },
            dpiScale: 2,
            tree: [{ ref: "@u1", role: "AXButton", name: "Retry", interactive: true, enabled: true }],
            redactedPasswordCount: 0,
            nodeCount: 1,
          },
        } satisfies DesktopCuaScriptResult;
      }
      return {};
    });

    // 1. Screenshot with crop forwards crop and returns cropBoundsLogical + inline MCP image
    const cropCall = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_screenshot", {
      windowId: "win-editor-1",
      format: "jpeg",
      crop: { x: 0.25, y: 0.1, width: 0.5, height: 0.4, space: "window_norm" },
    });
    expect(cropCall.isError).toBe(false);
    expect(seenScreenshotParams[0]?.crop).toEqual({
      x: 0.25,
      y: 0.1,
      width: 0.5,
      height: 0.4,
      space: "window_norm",
    });
    expect(cropCall.data?.cropBoundsLogical).toEqual({ x: 300, y: 110, width: 400, height: 240 });
    expect(cropCall.imageBlocks).toHaveLength(1);
    expect(cropCall.imageBlocks[0]?.mimeType).toBe("image/jpeg");
    expect(cropCall.text).not.toContain(SAMPLE_JPEG_BASE64);

    // 2. Script with keyframes materializes ArtifactRefs (no base64 in JSON) + returns inline MCP image blocks
    scriptMode = "keyframes";
    const scriptRes = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_script", {
      windowId: "win-editor-1",
      script: "await win.screenshot({ label: 'after-zoom' }); return { clicked: true };",
    });
    expect(scriptRes.isError).toBe(false);
    expect(scriptRes.data?.ok).toBe(true);
    const keyframes = scriptRes.data?.keyframes as Array<Record<string, unknown>>;
    expect(keyframes).toHaveLength(1);
    expect(keyframes[0]?.label).toBe("after-zoom");
    const kfScreenshot = keyframes[0]?.screenshot as Record<string, unknown>;
    expect(ArtifactRefSchema.safeParse(kfScreenshot.artifact).success).toBe(true);
    expect(kfScreenshot.cropBoundsLogical).toEqual({ x: 100, y: 100, width: 320, height: 200 });
    expect(scriptRes.text).not.toContain(SAMPLE_JPEG_BASE64);
    expect(scriptRes.imageBlocks).toHaveLength(1);

    // 3. Script partial-failure preserves logs, failedOp, opsExecuted, and recoverySnapshot
    scriptMode = "partial_fail";
    const partialRes = await callMcpTool(baseUrl, hub, sessionId, "nous_computer_script", {
      windowId: "win-editor-1",
      script: "await win.assert({ textContains: 'missing' });",
    });
    expect(partialRes.isError).toBe(false);
    expect(partialRes.data?.ok).toBe(false);
    expect(partialRes.data?.error).toContain("win.click failed");
    expect(partialRes.data?.failedOp).toBe("click");
    expect(partialRes.data?.logs).toEqual(["step 1 ok"]);
    expect((partialRes.data?.stateSummary as Record<string, unknown>)?.opsExecuted).toBe(2);
    expect((partialRes.data?.recoverySnapshot as Record<string, unknown>)?.snapshotId).toBe(
      "snap_rec_1",
    );
  });
});
