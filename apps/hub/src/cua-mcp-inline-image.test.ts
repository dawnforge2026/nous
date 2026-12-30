import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { ArtifactRefSchema } from "@nous/protocol";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { MCP_INLINE_IMAGE_MAX_BYTES } from "./controlled-tools.js";
import { HubServer } from "./hub-server.js";

const HOST_PLATFORM: "macos" | "windows" | "linux" =
  process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";

const SMALL_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+8jQAAAAASUVORK5CYII=",
  "base64",
);
const SMALL_PNG_BASE64 = SMALL_PNG_BYTES.toString("base64");

const OVERSIZED_BYTES = Buffer.alloc(MCP_INLINE_IMAGE_MAX_BYTES + 1024, 0xab);
const OVERSIZED_BASE64 = OVERSIZED_BYTES.toString("base64");

interface McpRawCallResult {
  isError: boolean;
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  text: string;
  data?: Record<string, unknown>;
}

async function callMcpRaw(
  baseUrl: string,
  hub: HubServer,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<McpRawCallResult> {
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
  const json = (await res.json()) as {
    result: {
      isError?: boolean;
      content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    };
  };
  const content = json.result.content ?? [];
  const text = content[0]?.text ?? "";
  let data: Record<string, unknown> | undefined;
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    data = undefined;
  }
  return {
    isError: Boolean(json.result.isError),
    content,
    text,
    data,
  };
}

describe("MCP CUA Inline Image Content Blocks & Zero-Base64 Persistence", () => {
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

  function makeDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return dir;
  }

  async function setupHubAndNode(
    onRpc: (method: string, params: Record<string, unknown>) => unknown | Promise<unknown>,
  ) {
    const dir = makeDir("nous-mcp-inline-img");
    const apiToken = "test-inline-image-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken,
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
    const ws = new WebSocket(started.wsNodeUrl);
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Mock node handshake timeout")), 5_000);
      ws.on("message", async (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as {
          id?: string;
          method?: string;
          params?: Record<string, unknown>;
          result?: { ok?: boolean };
        };
        if (msg.method === "node.challenge" && typeof msg.params?.nonce === "string") {
          const sig = signChallenge(msg.params.nonce, "node-cua-1", keyPair.privateKeyPem);
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: "reg-node-cua-1",
              priority: "control",
              method: "node.register",
              params: {
                nodeId: "node-cua-1",
                name: "node-cua-1",
                platform: HOST_PLATFORM,
                arch: "x64",
                publicKey: keyPair.publicKeyPem,
                challengeSignature: sig,
                capabilities: {
                  acpProviders: ["mock-acp"],
                  herdrCore: false,
                  agentBrowser: true,
                  osSandbox: "none",
                  cow: "none",
                  desktopCua: {
                    available: true,
                    provider: "macos-ax",
                    backgroundInput: true,
                    sessionState: "active",
                  },
                  mobileCua: {
                    available: true,
                    androidAvailable: true,
                    iosAvailable: true,
                    harmonyAvailable: true,
                    adbWireAvailable: true,
                    simctlAvailable: true,
                    devicectlAvailable: false,
                    idbAvailable: true,
                    hdcAvailable: true,
                  },
                },
                allowedRoots: [dir],
                activeRuns: [],
              },
            }),
          );
          return;
        }
        if (msg.id === "reg-node-cua-1" && msg.result?.ok) {
          clearTimeout(timer);
          resolve();
          return;
        }
        if (msg.method && msg.id) {
          try {
            const result = await onRpc(msg.method, msg.params ?? {});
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
      ws.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const bot = hub.orchestrator.createBot({
      name: "cua-vision-bot",
      defaultNodeId: "node-cua-1",
      defaultProvider: "mock-acp",
      defaultModel: "mock-model",
      homeDir: join(dir, "bot-home"),
      permissionPolicy: "L1",
      toolGroups: ["core", "computer", "mobile", "browser"],
    });
    const sess = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId: "node-cua-1",
      title: "CUA Inline Image Test",
    });

    return { hub, baseUrl: started.baseUrl, apiToken, ws, bot, sess };
  }

  it("emits [text, image] MCP content blocks for desktop, mobile, and browser screenshot tools when <= 512 KiB, skips cleanly when disabled or oversized, and keeps REST/SQLite zero-base64", async () => {
    let shotPayloadBase64 = SMALL_PNG_BASE64;
    let shotPayloadBytes = SMALL_PNG_BYTES.byteLength;

    const simApp = {
      appId: "com.apple.iphonesimulator",
      pid: 1234,
      bundleId: "com.apple.iphonesimulator",
      sensitiveCategory: "none" as const,
    };

    const makeDesktopShot = () => ({
      screenshotId: "dshot_1",
      windowId: "win_sim_1",
      app: simApp,
      mimeType: "image/png" as const,
      base64: shotPayloadBase64,
      byteSize: shotPayloadBytes,
      imageSizePx: { width: 400, height: 800 },
      windowBoundsLogical: { x: 0, y: 0, width: 400, height: 800 },
      dpiScale: 2,
      redactedRegionsCount: 0,
    });

    const makeMobileShot = (deviceId = "SIM-UDID-1") =>
      deviceId === "127.0.0.1:5555"
        ? {
            screenshotId: "mshot_hmos_1",
            deviceId: "127.0.0.1:5555",
            platform: "harmony" as const,
            mimeType: "image/png" as const,
            base64: shotPayloadBase64,
            byteSize: shotPayloadBytes,
            imageSizePx: { width: 1260, height: 2720 },
            screenSize: { width: 1260, height: 2720 },
            driverUsed: "harmony_hdc" as const,
          }
        : {
            screenshotId: "mshot_1",
            deviceId: "SIM-UDID-1",
            platform: "ios" as const,
            mimeType: "image/png" as const,
            base64: shotPayloadBase64,
            byteSize: shotPayloadBytes,
            imageSizePx: { width: 390, height: 844 },
            screenSize: { width: 390, height: 844 },
            driverUsed: "ios_simctl" as const,
          };

    const { hub, baseUrl, apiToken, ws, sess } = await setupHubAndNode((method, params) => {
      const mobileDevId =
        typeof params.deviceId === "string" && params.deviceId.trim()
          ? params.deviceId.trim()
          : "SIM-UDID-1";
      switch (method) {
        case "computer.preflight":
          return { allowed: true, policyDecision: "allow_l1", denyAllowSession: false, app: simApp };
        case "computer.screenshot":
          return makeDesktopShot();
        case "computer.script":
          return {
            ok: true,
            windowId: "win_sim_1",
            app: simApp,
            logs: [],
            stateSummary: {
              windowId: "win_sim_1",
              appId: simApp.appId,
              opsExecuted: 1,
              helperCalls: 1,
              durationMs: 12,
            },
            finalScreenshot: makeDesktopShot(),
          };
        case "computer.flow_run":
          return {
            status: "completed",
            slug: "desk-flow",
            version: 1,
            windowId: "win_sim_1",
            app: simApp,
            stepsExecuted: 1,
            totalSteps: 1,
            assertionsPassed: 0,
            totalAssertions: 0,
            helperCalls: 1,
            durationMs: 15,
            outputs: {},
            stateSummary: {
              windowId: "win_sim_1",
              appId: simApp.appId,
              opsExecuted: 1,
              helperCalls: 1,
              durationMs: 15,
            },
            finalScreenshot: makeDesktopShot(),
          };
        case "mobile.preflight":
          return mobileDevId === "127.0.0.1:5555"
            ? {
                allowed: true,
                policyDecision: "allow_l1",
                denyAllowSession: false,
                sensitiveCategory: "none",
                device: {
                  deviceId: "127.0.0.1:5555",
                  name: "Mate 70 Emulator",
                  platform: "harmony",
                  kind: "emulator",
                  state: "online",
                  driver: "harmony_hdc",
                },
              }
            : {
                allowed: true,
                policyDecision: "allow_l1",
                denyAllowSession: false,
                sensitiveCategory: "none",
                device: {
                  deviceId: "SIM-UDID-1",
                  name: "iPhone 16",
                  platform: "ios",
                  kind: "simulator",
                  state: "booted",
                  driver: "ios_idb",
                },
              };
        case "mobile.screenshot":
          return makeMobileShot(mobileDevId);
        case "mobile.action":
          return {
            ok: true,
            action: "tap",
            deviceId: "SIM-UDID-1",
            platform: "ios",
            driverUsed: "ios_idb",
            finalScreenshot: makeMobileShot(),
          };
        case "mobile.script":
          return {
            ok: true,
            deviceId: "SIM-UDID-1",
            platform: "ios",
            kind: "simulator",
            logs: [],
            stateSummary: {
              deviceId: "SIM-UDID-1",
              platform: "ios",
              kind: "simulator",
              driverUsed: "ios_idb",
              opsExecuted: 1,
              driverCalls: 1,
              durationMs: 20,
            },
            finalScreenshot: makeMobileShot(),
          };
        case "mobile.flow_run":
          return {
            status: "completed",
            slug: "mob-flow",
            version: 1,
            deviceId: "SIM-UDID-1",
            platform: "ios",
            kind: "simulator",
            stepsExecuted: 1,
            totalSteps: 1,
            assertionsPassed: 0,
            totalAssertions: 0,
            driverCalls: 1,
            durationMs: 22,
            outputs: {},
            stateSummary: {
              deviceId: "SIM-UDID-1",
              platform: "ios",
              kind: "simulator",
              driverUsed: "ios_idb",
              opsExecuted: 1,
              driverCalls: 1,
              durationMs: 22,
            },
            finalScreenshot: makeMobileShot(),
          };
        case "browser.action":
          return {
            ok: true,
            screenshot: {
              mimeType: "image/png",
              base64: shotPayloadBase64,
              byteSize: shotPayloadBytes,
            },
          };
        default:
          return { ok: true };
      }
    });

    await hub.knowledge.saveDesktopFlow({
      slug: "desk-flow",
      version: 1,
      title: "Desk Flow",
      appId: simApp.appId,
      platform: "darwin",
      inputs: [],
      steps: [{ id: "s1", op: "focus" }],
      assertions: [],
    });
    await hub.knowledge.saveMobileFlow({
      slug: "mob-flow",
      version: 1,
      title: "Mob Flow",
      platform: "ios",
      inputs: [],
      steps: [{ id: "s1", op: "home" }],
      assertions: [],
    });

    hub.browserLeases.register({
      leaseId: "lease_inline_1",
      nodeId: "node-cua-1",
      profileId: "default",
      sessionId: sess.id,
      tabIndex: 0,
      allowedDomains: [],
      ephemeral: true,
      lastUsedAt: Date.now(),
      source: "mcp",
    });

    // 1. Default inlineImage (true) within 512 KiB -> returns [text(ArtifactRef, ZERO base64), image(base64, mimeType)]
    const desktopShot = await callMcpRaw(baseUrl, hub, sess.id, "nous_computer_screenshot", {
      windowId: "win_sim_1",
      format: "png",
    });
    expect(desktopShot.isError).toBe(false);
    expect(desktopShot.text).not.toContain(SMALL_PNG_BASE64);
    expect(ArtifactRefSchema.safeParse(desktopShot.data?.artifact).success).toBe(true);
    expect(desktopShot.content).toHaveLength(2);
    expect(desktopShot.content[1]).toEqual({
      type: "image",
      data: SMALL_PNG_BASE64,
      mimeType: "image/png",
    });

    const mobileShot = await callMcpRaw(baseUrl, hub, sess.id, "nous_mobile_screenshot", {
      deviceId: "SIM-UDID-1",
      format: "png",
    });
    expect(mobileShot.isError).toBe(false);
    expect(mobileShot.text).not.toContain(SMALL_PNG_BASE64);
    expect(mobileShot.content).toHaveLength(2);
    expect(mobileShot.content[1]).toEqual({
      type: "image",
      data: SMALL_PNG_BASE64,
      mimeType: "image/png",
    });

    for (const [tool, args] of [
      [
        "nous_computer_script",
        { windowId: "win_sim_1", script: "await win.focus();", finalObserve: "screenshot" },
      ],
      [
        "nous_computer_flow",
        { action: "run", slug: "desk-flow", windowId: "win_sim_1", finalObserve: "screenshot" },
      ],
      [
        "nous_mobile_act",
        {
          deviceId: "SIM-UDID-1",
          action: "tap",
          point: { x: 0.5, y: 0.5, space: "screen_norm" },
          finalObserve: "screenshot",
        },
      ],
      [
        "nous_mobile_script",
        { deviceId: "SIM-UDID-1", script: "await dev.home();", finalObserve: "screenshot" },
      ],
      [
        "nous_mobile_flow",
        { action: "run", slug: "mob-flow", deviceId: "SIM-UDID-1", finalObserve: "screenshot" },
      ],
      [
        "nous_mobile_screenshot",
        { deviceId: "127.0.0.1:5555", format: "png" },
      ],
      ["nous_browser_inspect", { leaseId: "lease_inline_1", kind: "screenshot" }],
      ["nous_browser_act", { leaseId: "lease_inline_1", action: "screenshot" }],
    ] as Array<[string, Record<string, unknown>]>) {
      const res = await callMcpRaw(baseUrl, hub, sess.id, tool, args);
      expect(res.isError, `${tool} should succeed`).toBe(false);
      expect(res.text, `${tool} text block must contain zero raw base64`).not.toContain(
        SMALL_PNG_BASE64,
      );
      expect(res.content, `${tool} should emit [text, image]`).toHaveLength(2);
      expect(res.content[1]).toEqual({
        type: "image",
        data: SMALL_PNG_BASE64,
        mimeType: "image/png",
      });
    }

    // 2. inlineImage: false -> strictly 1 text block with ArtifactRef, zero image block
    const disabledShot = await callMcpRaw(baseUrl, hub, sess.id, "nous_computer_screenshot", {
      windowId: "win_sim_1",
      format: "png",
      inlineImage: false,
    });
    expect(disabledShot.isError).toBe(false);
    expect(disabledShot.content).toHaveLength(1);
    expect(disabledShot.text).not.toContain(SMALL_PNG_BASE64);
    expect(ArtifactRefSchema.safeParse(disabledShot.data?.artifact).success).toBe(true);

    // 3. Oversized (> 512 KiB) -> skips inline image gracefully with compact note & ArtifactRef
    shotPayloadBase64 = OVERSIZED_BASE64;
    shotPayloadBytes = OVERSIZED_BYTES.byteLength;
    const oversizedShot = await callMcpRaw(baseUrl, hub, sess.id, "nous_mobile_screenshot", {
      deviceId: "SIM-UDID-1",
      format: "png",
    });
    expect(oversizedShot.isError).toBe(false);
    expect(oversizedShot.content).toHaveLength(1);
    expect(oversizedShot.text).not.toContain(OVERSIZED_BASE64);
    expect(ArtifactRefSchema.safeParse(oversizedShot.data?.artifact).success).toBe(true);
    expect(String(oversizedShot.data?.inlineImageNote ?? "")).toContain("exceeds");

    // 4. REST APIs remain 100% ArtifactRef-only with zero raw base64
    shotPayloadBase64 = SMALL_PNG_BASE64;
    shotPayloadBytes = SMALL_PNG_BYTES.byteLength;
    const restDesktop = await fetch(`${baseUrl}/api/v1/nodes/node-cua-1/computer/screenshot`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ windowId: "win_sim_1", format: "png" }),
    });
    expect(restDesktop.status).toBe(200);
    const restDesktopText = await restDesktop.text();
    expect(restDesktopText).not.toContain(SMALL_PNG_BASE64);
    expect(ArtifactRefSchema.safeParse(JSON.parse(restDesktopText).artifact).success).toBe(true);

    const restMobile = await fetch(`${baseUrl}/api/v1/nodes/node-cua-1/mobile/screenshot`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ deviceId: "SIM-UDID-1", format: "png" }),
    });
    expect(restMobile.status).toBe(200);
    const restMobileText = await restMobile.text();
    expect(restMobileText).not.toContain(SMALL_PNG_BASE64);
    expect(ArtifactRefSchema.safeParse(JSON.parse(restMobileText).artifact).success).toBe(true);

    // 5. SQLite session_events persistence strips raw base64 from incoming tool_end events
    const fakePayload = Buffer.from("secret-pixel-buffer-never-in-sqlite-0123456789");
    const fakeBase64 = fakePayload.toString("base64");
    const receipt = hub.orchestrator.submitTurn({
      requestId: "req-inline-persist-1",
      sessionId: sess.id,
      userPrompt: "Take a screenshot",
      callerId: "test",
    });

    ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        priority: "normal",
        method: "session.event",
        params: {
          sessionId: sess.id,
          runId: receipt.runId,
          generation: receipt.generation,
          seq: 1,
          event: {
            type: "tool_end",
            callId: "call_shot_1",
            output: JSON.stringify({
              isError: false,
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    artifactId: "art_persist_1",
                    downloadUrl: `${baseUrl}/api/v1/artifacts/art_persist_1?token=t`,
                  }),
                },
                {
                  type: "image",
                  data: fakeBase64,
                  mimeType: "image/jpeg",
                },
              ],
            }),
            isError: false,
            durationMs: 45,
          },
        },
      }),
    );

    // Wait briefly for Hub WS handler to persist tool_result into SQLite & FTS5
    let toolResultRow: { kind: string; payload_json: string } | undefined;
    for (let i = 0; i < 40; i += 1) {
      const rows = hub.coreDb.db
        .prepare(`SELECT kind, payload_json FROM session_events WHERE session_id = ? AND kind = 'tool_result'`)
        .all(sess.id) as Array<{ kind: string; payload_json: string }>;
      toolResultRow = rows[0];
      if (toolResultRow) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    expect(toolResultRow).toBeDefined();
    expect(toolResultRow!.payload_json).toContain("art_persist_1");
    expect(toolResultRow!.payload_json).toContain(`[image: image/jpeg, ${fakePayload.byteLength}B]`);
    expect(toolResultRow!.payload_json).not.toContain(fakeBase64);

    const ftsRows = hub.coreDb.db
      .prepare(`SELECT content FROM session_fts WHERE session_id = ?`)
      .all(sess.id) as Array<{ content: string }>;
    for (const row of ftsRows) {
      expect(row.content).not.toContain(fakeBase64);
    }
  });
});
