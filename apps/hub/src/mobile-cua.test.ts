import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";
import {
  MOBILE_CUA_ERROR_HTTP_STATUS,
  MobileCuaPreflightCache,
  MobileDeviceRouteTable,
  sanitizeMobileCuaToolInput,
} from "./mobile-cua-helpers.js";
import {
  MOBILE_CUA_JSONRPC_ERROR_CODES,
  MobileCuaErrorCodeSchema,
  type MobileCuaDeviceInfo,
} from "@nous/protocol";

const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

describe("Mobile CUA PR-1 Hub MCP, Preflight Cache, Transport Guard & REST Routes", () => {
  const hubs: HubServer[] = [];
  const sockets: WebSocket[] = [];
  const dirs: string[] = [];

  afterEach(async () => {
    for (const ws of sockets.splice(0)) {
      ws.close();
    }
    for (const hub of hubs.splice(0)) {
      await hub.stop().catch(() => undefined);
    }
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  async function startHub(extra: Partial<ConstructorParameters<typeof HubServer>[0]> = {}) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "nous-hub-mobile-cua-")));
    dirs.push(dir);
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 50,
      ...extra,
    });
    hubs.push(hub);
    const info = await hub.start();
    return { hub, dir, ...info };
  }

  async function connectMockMobileNode(opts: {
    wsUrl: string;
    nodeId: string;
    headers?: Record<string, string>;
    onRpc: (method: string, params: Record<string, unknown>) => { result?: unknown; error?: { code: number; message: string; data?: Record<string, unknown> } };
  }) {
    const keys = generateEd25519KeyPair();
    const ws = new WebSocket(opts.wsUrl, {
      ...(opts.headers ? { headers: opts.headers } : {}),
    });
    sockets.push(ws);

    await new Promise<void>((resolveReady, rejectReady) => {
      ws.on("error", rejectReady);
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        if (msg.method === "node.challenge") {
          const nonce = (msg.params as { nonce: string }).nonce;
          const sig = signChallenge(nonce, opts.nodeId, keys.privateKeyPem);
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: "reg-1",
              method: "node.register",
              params: {
                nodeId: opts.nodeId,
                name: opts.nodeId,
                platform: "linux",
                arch: "x64",
                publicKey: keys.publicKeyPem,
                challengeSignature: sig,
                capabilities: {
                  mobileCua: {
                    available: true,
                    androidAvailable: true,
                    iosAvailable: false,
                    adbWireAvailable: true,
                    simctlAvailable: false,
                    devicectlAvailable: false,
                    idbAvailable: false,
                  },
                },
                allowedRoots: [],
              },
            }),
          );
          return;
        }
        if (msg.id === "reg-1") {
          resolveReady();
          return;
        }
        if (typeof msg.id === "string" && typeof msg.method === "string") {
          const res = opts.onRpc(msg.method, (msg.params ?? {}) as Record<string, unknown>);
          if (res.error) {
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: res.error }));
          } else {
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: res.result }));
          }
        }
      });
    });

    return ws;
  }

  async function callMcp(hub: HubServer, baseUrl: string, sessionId: string, name: string, args: Record<string, unknown>) {
    const token = hub.tools.signSessionToken(sessionId);
    const res = await fetch(`${baseUrl}/mcp/v1/sessions/${encodeURIComponent(sessionId)}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const json = (await res.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
      error?: { message?: string };
    };
    const text = json.result?.content?.[0]?.text ?? json.error?.message ?? "";
    return { status: res.status, isError: Boolean(json.result?.isError || json.error), text };
  }

  it("covers exhaustive HTTP status mapping, input scrubbing, and fail-closed MobileCuaPreflightCache", () => {
    expect(Object.keys(MOBILE_CUA_ERROR_HTTP_STATUS).sort()).toEqual(
      [...MobileCuaErrorCodeSchema.options].sort(),
    );

    // Input scrubbing redacts `text` in nous_mobile_act and `script` in nous_mobile_script
    expect(
      sanitizeMobileCuaToolInput("nous_mobile_act", {
        deviceId: "emulator-5554",
        action: "type_text",
        text: "secret-otp-1234",
      }),
    ).toEqual({
      deviceId: "emulator-5554",
      action: "type_text",
      text: "[redacted text, 15 chars]",
    });
    expect(
      sanitizeMobileCuaToolInput("mcp__nous-hub__nous_mobile_script", {
        deviceId: "emulator-5554",
        script: "await dev.typeText({ text: 'secret' });",
      }),
    ).toEqual({
      deviceId: "emulator-5554",
      script: "[redacted script, 39 chars]",
    });
    expect(
      sanitizeMobileCuaToolInput("nous_mobile_flow", {
        action: "run",
        slug: "shop-search",
        deviceId: "emulator-5554",
        inputs: { query: "secret-order-991", count: 3 },
      }),
    ).toEqual({
      action: "run",
      slug: "shop-search",
      deviceId: "emulator-5554",
      inputs: {
        query: "[redacted input, 16 chars]",
        count: "[redacted input, 1 chars]",
      },
    });
    expect(sanitizeMobileCuaToolInput("nous_knowledge_search", { text: "keep" })).toEqual({
      text: "keep",
    });

    // MobileCuaPreflightCache: ONLY caches non-sensitive allow_l1; never caches L2, deny, or sensitive
    const cache = new MobileCuaPreflightCache({ ttlMs: 5_000 });
    const allowRes = {
      allowed: true,
      policyDecision: "allow_l1" as const,
      denyAllowSession: false,
      sensitiveCategory: "none" as const,
    };
    expect(cache.set("n1", 1, "emu-1", "write", allowRes, 1000)).toBe(true);
    expect(cache.get("n1", 1, "emu-1", "write", 2000)).toEqual(allowRes);
    // Connection gen change auto-invalidates
    expect(cache.get("n1", 2, "emu-1", "write", 2000)).toBeUndefined();

    // L2, deny, and sensitive are NEVER cached
    expect(
      cache.set(
        "n1",
        1,
        "emu-2",
        "write",
        { allowed: true, policyDecision: "require_l2", denyAllowSession: true, sensitiveCategory: "none" },
        1000,
      ),
    ).toBe(false);
    expect(
      cache.set(
        "n1",
        1,
        "emu-3",
        "write",
        { allowed: false, policyDecision: "deny", reason: "APP_DENYLISTED", denyAllowSession: true },
        1000,
      ),
    ).toBe(false);
    expect(
      cache.set(
        "n1",
        1,
        "real-1",
        "write",
        { allowed: true, policyDecision: "allow_l1", denyAllowSession: false, sensitiveCategory: "banking" },
        1000,
      ),
    ).toBe(false);
  });

  it("enforces 7 MCP tools, L0 hard-block (0 preflight RPC), MOBILE_CUA_DISABLED, REAL_DEVICE_NOT_ALLOWED, APP_DENYLISTED, L2 redaction, 15m ArtifactRef, preflight cache & REST/CORS", async () => {
    const { hub, baseUrl, wsNodeUrl, dir } = await startHub();

    const mobileSpecs = hub.tools.listTools().filter((t) => t.name.startsWith("nous_mobile_"));
    expect(mobileSpecs.map((t) => t.name).sort()).toEqual([
      "nous_mobile_act",
      "nous_mobile_capabilities",
      "nous_mobile_devices",
      "nous_mobile_flow",
      "nous_mobile_screenshot",
      "nous_mobile_script",
      "nous_mobile_snapshot",
    ]);
    for (const spec of mobileSpecs) {
      expect(spec.group).toBe("mobile");
      expect(spec.level).toBe("L1");
    }

    let preflightCalls = 0;
    let mode: "disabled" | "allow_l1" | "require_l2" | "real_blocked" | "app_denied" = "disabled";

    const sampleDevice: MobileCuaDeviceInfo = {
      deviceId: "emulator-5554",
      name: "Pixel 8",
      platform: "android",
      kind: "emulator",
      state: "online",
      foregroundApp: "com.example.demo",
      driver: "adb_wire",
    };

    await connectMockMobileNode({
      wsUrl: wsNodeUrl,
      nodeId: "node-mob-1",
      onRpc: (method, params) => {
        if (method === "mobile.capabilities") {
          return {
            result: {
              available: mode !== "disabled",
              androidAvailable: mode !== "disabled",
              iosAvailable: false,
              adbWireAvailable: mode !== "disabled",
              simctlAvailable: false,
              devicectlAvailable: false,
              idbAvailable: false,
              ...(mode === "disabled" ? { unavailableReason: "MOBILE_CUA_DISABLED" } : {}),
            },
          };
        }
        if (method === "mobile.devices") {
          if (mode === "disabled") {
            return {
              error: {
                code: MOBILE_CUA_JSONRPC_ERROR_CODES.MOBILE_CUA_DISABLED,
                message: "[MOBILE_CUA_DISABLED] Mobile CUA disabled",
                data: { errorCode: "MOBILE_CUA_DISABLED" },
              },
            };
          }
          return { result: { devices: [sampleDevice] } };
        }
        if (method === "mobile.preflight") {
          preflightCalls += 1;
          if (mode === "disabled") {
            return {
              result: {
                allowed: false,
                reason: "MOBILE_CUA_DISABLED",
                policyDecision: "deny",
                denyAllowSession: true,
              },
            };
          }
          if (mode === "real_blocked") {
            return {
              result: {
                allowed: false,
                reason: "REAL_DEVICE_NOT_ALLOWED",
                policyDecision: "deny",
                denyAllowSession: true,
              },
            };
          }
          if (mode === "app_denied") {
            return {
              result: {
                allowed: false,
                reason: "APP_DENYLISTED",
                policyDecision: "deny",
                denyAllowSession: true,
              },
            };
          }
          if (mode === "require_l2") {
            return {
              result: {
                allowed: true,
                policyDecision: "require_l2",
                denyAllowSession: true,
                device: sampleDevice,
                foregroundApp: "com.example.demo",
                sensitiveCategory: "none",
              },
            };
          }
          return {
            result: {
              allowed: true,
              policyDecision: "allow_l1",
              denyAllowSession: false,
              device: sampleDevice,
              foregroundApp: "com.example.demo",
              sensitiveCategory: "none",
            },
          };
        }
        if (method === "mobile.snapshot") {
          return {
            result: {
              snapshotId: "msnap_hub1",
              deviceId: String(params.deviceId),
              platform: "android",
              foregroundApp: "com.example.demo",
              driverUsed: "adb_wire",
              tree: [{ ref: "@m1", role: "button", text: "OK", interactive: true }],
              redactedPasswordCount: 0,
              nodeCount: 1,
            },
          };
        }
        if (method === "mobile.screenshot") {
          return {
            result: {
              screenshotId: "mshot_hub1",
              deviceId: String(params.deviceId),
              platform: "android",
              foregroundApp: "com.example.demo",
              mimeType: "image/png",
              base64: PNG_1X1_BASE64,
              byteSize: Buffer.from(PNG_1X1_BASE64, "base64").byteLength,
              imageSizePx: { width: 1, height: 1 },
              driverUsed: "adb_wire",
            },
          };
        }
        if (method === "mobile.action") {
          return {
            result: {
              ok: true,
              action: String(params.action),
              deviceId: String(params.deviceId),
              platform: "android",
              driverUsed: "adb_wire",
              ...(params.finalObserve === "screenshot"
                ? {
                    finalScreenshot: {
                      screenshotId: "mshot_act1",
                      deviceId: String(params.deviceId),
                      platform: "android",
                      mimeType: "image/png",
                      base64: PNG_1X1_BASE64,
                      byteSize: Buffer.from(PNG_1X1_BASE64, "base64").byteLength,
                      driverUsed: "adb_wire",
                    },
                  }
                : {}),
            },
          };
        }
        if (method === "mobile.script") {
          return {
            result: {
              ok: true,
              deviceId: String(params.deviceId),
              platform: "android",
              kind: "emulator",
              result: { steps: 3 },
              logs: ["done"],
              stateSummary: {
                deviceId: String(params.deviceId),
                platform: "android",
                kind: "emulator",
                driverUsed: "adb_wire",
                opsExecuted: 3,
                driverCalls: 3,
                durationMs: 12,
              },
              finalScreenshot: {
                screenshotId: "mshot_scr1",
                deviceId: String(params.deviceId),
                platform: "android",
                mimeType: "image/png",
                base64: PNG_1X1_BASE64,
                byteSize: Buffer.from(PNG_1X1_BASE64, "base64").byteLength,
                driverUsed: "adb_wire",
              },
            },
          };
        }
        return { result: {} };
      },
    });

    const botL1 = hub.orchestrator.createBot({
      name: "mobile-l1",
      defaultNodeId: "node-mob-1",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const botL0 = hub.orchestrator.createBot({
      name: "mobile-l0",
      defaultNodeId: "node-mob-1",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L0",
    });
    const sessL1 = hub.orchestrator.createSession({ botId: botL1.id });
    const sessL0 = hub.orchestrator.createSession({ botId: botL0.id });

    // 1. L0 hard-blocked with ZERO preflight RPC
    const l0Res = await callMcp(hub, baseUrl, sessL0.id, "nous_mobile_snapshot", {
      deviceId: "emulator-5554",
    });
    expect(l0Res.isError).toBe(true);
    expect(preflightCalls).toBe(0);

    // 2. MOBILE_CUA_DISABLED default
    const disabledRes = await callMcp(hub, baseUrl, sessL1.id, "nous_mobile_snapshot", {
      deviceId: "emulator-5554",
    });
    expect(disabledRes.isError).toBe(true);
    expect(disabledRes.text).toContain("MOBILE_CUA_DISABLED");

    // 3. allowRealDevices: false -> REAL_DEVICE_NOT_ALLOWED
    mode = "real_blocked";
    const realBlocked = await callMcp(hub, baseUrl, sessL1.id, "nous_mobile_snapshot", {
      deviceId: "real-phone-1",
    });
    expect(realBlocked.isError).toBe(true);
    expect(realBlocked.text).toContain("REAL_DEVICE_NOT_ALLOWED");

    // 4. APP_DENYLISTED hard-deny
    mode = "app_denied";
    const appDenied = await callMcp(hub, baseUrl, sessL1.id, "nous_mobile_act", {
      deviceId: "emulator-5554",
      action: "back",
    });
    expect(appDenied.isError).toBe(true);
    expect(appDenied.text).toContain("APP_DENYLISTED");

    // 5. allow_l1 preflight cache hits on repeated writes + screenshot returns 15m TTL ArtifactRef with ZERO base64
    mode = "allow_l1";
    preflightCalls = 0;
    const shotRes = await callMcp(hub, baseUrl, sessL1.id, "nous_mobile_screenshot", {
      deviceId: "emulator-5554",
    });
    expect(shotRes.isError).toBe(false);
    expect(shotRes.text).not.toContain(PNG_1X1_BASE64);
    const shotParsed = JSON.parse(shotRes.text) as { artifactId: string; downloadUrl: string; expiresAt: number };
    expect(shotParsed.artifactId).toBeTruthy();
    expect(shotParsed.downloadUrl).toContain("/api/v1/artifacts/");
    expect(shotParsed.expiresAt).toBeGreaterThan(Date.now() + 60_000);

    // Two consecutive writes -> only 1 mobile.preflight RPC (second is cache hit!)
    preflightCalls = 0;
    const act1 = await callMcp(hub, baseUrl, sessL1.id, "nous_mobile_act", {
      deviceId: "emulator-5554",
      action: "back",
    });
    const act2 = await callMcp(hub, baseUrl, sessL1.id, "nous_mobile_script", {
      deviceId: "emulator-5554",
      script: "await dev.back();",
      finalObserve: "screenshot",
    });
    expect(act1.isError).toBe(false);
    expect(act2.isError).toBe(false);
    expect(act2.text).not.toContain(PNG_1X1_BASE64);
    expect(preflightCalls).toBe(1);

    // 6. Per-device L2 approval redacts raw text in approval summary!
    mode = "require_l2";
    hub.mobileCuaPreflightCache.clear();
    const secretTyped = "TopSecretPin_778899";
    const pendingAct = callMcp(hub, baseUrl, sessL1.id, "nous_mobile_act", {
      deviceId: "emulator-5554",
      action: "type_text",
      text: secretTyped,
    });
    // Wait briefly for pending approval to be recorded
    await new Promise((r) => setTimeout(r, 80));
    const pendingApprovals = hub.orchestrator.listPendingApprovals(10);
    expect(pendingApprovals).toHaveLength(1);
    expect(pendingApprovals[0]!.summary).not.toContain(secretTyped);
    expect(pendingApprovals[0]!.summary).toContain("[redacted text, 19 chars]");
    expect(JSON.stringify(pendingApprovals[0]!.rawInput)).not.toContain(secretTyped);
    hub.orchestrator.resolveApproval({
      approvalId: pendingApprovals[0]!.approvalId,
      sessionId: sessL1.id,
      decision: "allow_once",
      resolvedBy: "owner",
    });
    const approvedAct = await pendingAct;
    expect(approvedAct.isError).toBe(false);

    // 7. REST endpoints + CORS headers for nous-app://localhost and http://tauri.localhost
    mode = "allow_l1";
    for (const origin of ["nous-app://localhost", "http://tauri.localhost"]) {
      const capRes = await fetch(`${baseUrl}/api/v1/nodes/node-mob-1/mobile/capabilities`, {
        headers: {
          authorization: `Bearer ${hub.apiToken}`,
          origin,
        },
      });
      expect(capRes.status).toBe(200);
      expect(capRes.headers.get("access-control-allow-origin")).toBe(origin);
    }

    const devRes = await fetch(`${baseUrl}/api/v1/nodes/node-mob-1/mobile/devices`, {
      headers: { authorization: `Bearer ${hub.apiToken}` },
    });
    expect(devRes.status).toBe(200);
    expect(((await devRes.json()) as { devices: unknown[] }).devices).toHaveLength(1);

    const restShot = await fetch(`${baseUrl}/api/v1/nodes/node-mob-1/mobile/screenshot`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${hub.apiToken}`,
      },
      body: JSON.stringify({ deviceId: "emulator-5554" }),
    });
    expect(restShot.status).toBe(200);
    const restShotText = await restShot.text();
    expect(restShotText).not.toContain(PNG_1X1_BASE64);
    expect(JSON.parse(restShotText).artifactId).toBeTruthy();
  });

  it("blocks non-loopback cleartext ws:// mobile.* RPCs with INSECURE_TRANSPORT_BLOCKED while allowing mobile.capabilities", async () => {
    const { hub, baseUrl, wsNodeUrl } = await startHub({
      allowInsecureMobileCuaTransport: false,
    });

    await connectMockMobileNode({
      wsUrl: wsNodeUrl,
      nodeId: "node-remote-cleartext",
      headers: {
        "x-forwarded-for": "203.0.113.55",
        "x-forwarded-proto": "http",
      },
      onRpc: (method) => {
        if (method === "mobile.capabilities") {
          return {
            result: {
              available: true,
              androidAvailable: true,
              iosAvailable: false,
              adbWireAvailable: true,
              simctlAvailable: false,
              devicectlAvailable: false,
              idbAvailable: false,
            },
          };
        }
        return { result: { devices: [] } };
      },
    });

    // Diagnostics mobile.capabilities remains allowed
    const capRes = await fetch(
      `${baseUrl}/api/v1/nodes/node-remote-cleartext/mobile/capabilities`,
      { headers: { authorization: `Bearer ${hub.apiToken}` } },
    );
    expect(capRes.status).toBe(200);

    // Operational mobile.devices is hard-blocked with 403 INSECURE_TRANSPORT_BLOCKED
    const devRes = await fetch(`${baseUrl}/api/v1/nodes/node-remote-cleartext/mobile/devices`, {
      headers: { authorization: `Bearer ${hub.apiToken}` },
    });
    expect(devRes.status).toBe(403);
    const devBody = (await devRes.json()) as { error: string };
    expect(devBody.error).toBe("INSECURE_TRANSPORT_BLOCKED");

    // /ws/mobile/:nodeId/:deviceId is ALSO blocked on non-loopback cleartext node transport
    const wsStreamUrl = `${baseUrl.replace(/^http:/, "ws:")}/ws/mobile/node-remote-cleartext/emulator-5554?token=${encodeURIComponent(hub.apiToken)}`;
    const wsMessages: Array<Record<string, unknown>> = [];
    const ws = new WebSocket(wsStreamUrl);
    const closedCode = await new Promise<number>((resolveClose, rejectClose) => {
      ws.on("message", (raw) => {
        wsMessages.push(JSON.parse(raw.toString("utf8")) as Record<string, unknown>);
      });
      ws.on("close", (code) => resolveClose(code));
      ws.on("error", rejectClose);
    });
    expect(closedCode).toBe(4003);
    expect(wsMessages[0]?.code).toBe("INSECURE_TRANSPORT_BLOCKED");
  });

  it("supports nous_mobile_flow MCP & REST CRUD, L0 hard-block, L2 input redaction, 409 expectedVersion, 15m ArtifactRef finalScreenshot, and CORS", async () => {
    const { hub, baseUrl, wsNodeUrl, dir } = await startHub();
    let preflightCalls = 0;
    let flowMode: "allow_l1" | "require_l2" = "allow_l1";

    await connectMockMobileNode({
      wsUrl: wsNodeUrl,
      nodeId: "node-mob-flow",
      onRpc: (method, params) => {
        if (method === "mobile.preflight") {
          preflightCalls += 1;
          return {
            result: {
              allowed: true,
              policyDecision: flowMode,
              denyAllowSession: flowMode === "require_l2",
              sensitiveCategory: "none",
              device: {
                deviceId: "emulator-5554",
                name: "Pixel 8",
                platform: "android",
                kind: "emulator",
                state: "online",
                foregroundApp: "com.example.demo",
                driver: "adb_wire",
              },
            },
          };
        }
        if (method === "mobile.flow_compile") {
          const p = params as { slug: string; title?: string };
          return {
            result: {
              slug: p.slug,
              version: 1,
              title: p.title ?? p.slug,
              platform: "android",
              appId: "com.example.demo",
              inputs: [{ key: "query", type: "string", required: true }],
              steps: [
                {
                  id: "step_1_tap",
                  op: "tap",
                  locators: [{ strategy: "resource_id", resourceId: "com.example.demo:id/btn_go" }],
                  optional: false,
                },
              ],
              assertions: [],
            },
          };
        }
        if (method === "mobile.flow_run") {
          const p = params as { flow: { slug: string; version: number; steps: unknown[] } };
          return {
            result: {
              status: "completed",
              slug: p.flow.slug,
              version: p.flow.version,
              deviceId: "emulator-5554",
              platform: "android",
              kind: "emulator",
              foregroundApp: "com.example.demo",
              stepsExecuted: p.flow.steps.length,
              totalSteps: p.flow.steps.length,
              assertionsPassed: 0,
              totalAssertions: 0,
              driverCalls: 2,
              durationMs: 12,
              outputs: {},
              stateSummary: {
                deviceId: "emulator-5554",
                platform: "android",
                kind: "emulator",
                foregroundApp: "com.example.demo",
                driverUsed: "adb_wire",
                opsExecuted: p.flow.steps.length,
                driverCalls: 2,
                durationMs: 12,
              },
              finalScreenshot: {
                screenshotId: "mshot_flow_1",
                deviceId: "emulator-5554",
                platform: "android",
                foregroundApp: "com.example.demo",
                mimeType: "image/png",
                base64: PNG_1X1_BASE64,
                byteSize: Buffer.from(PNG_1X1_BASE64, "base64").byteLength,
                driverUsed: "adb_wire",
              },
            },
          };
        }
        return { result: { ok: true } };
      },
    });

    const botL0 = hub.orchestrator.createBot({
      name: "MobFlowL0",
      defaultNodeId: "node-mob-flow",
      defaultProvider: "mock-acp",
      defaultModel: "mock-model",
      homeDir: dir,
      permissionPolicy: "L0",
    });
    const sessL0 = hub.orchestrator.createSession({ botId: botL0.id, nodeId: "node-mob-flow" });
    const botL1 = hub.orchestrator.createBot({
      name: "MobFlowL1",
      defaultNodeId: "node-mob-flow",
      defaultProvider: "mock-acp",
      defaultModel: "mock-model",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const sessL1 = hub.orchestrator.createSession({ botId: botL1.id, nodeId: "node-mob-flow" });

    // L0 hard-block with ZERO preflight RPC
    const l0Blocked = await callMcp(hub, baseUrl, sessL0.id, "nous_mobile_flow", {
      action: "run",
      slug: "demo-flow",
      deviceId: "emulator-5554",
    });
    expect(l0Blocked.isError).toBe(true);
    expect(preflightCalls).toBe(0);

    // Compile + save via MCP
    const compiled = await callMcp(hub, baseUrl, sessL1.id, "nous_mobile_flow", {
      action: "compile",
      deviceId: "emulator-5554",
      slug: "demo-flow",
      title: "Demo Flow",
      save: true,
    });
    expect(compiled.isError).toBe(false);
    expect(JSON.parse(compiled.text).saved).toBe(true);

    // Run via MCP returns 15m TTL ArtifactRef (zero raw base64)
    const runRes = await callMcp(hub, baseUrl, sessL1.id, "nous_mobile_flow", {
      action: "run",
      slug: "demo-flow",
      deviceId: "emulator-5554",
      inputs: { query: "hello" },
      finalObserve: "screenshot",
    });
    expect(runRes.isError).toBe(false);
    expect(runRes.text).not.toContain(PNG_1X1_BASE64);
    expect(JSON.parse(runRes.text).finalScreenshot.artifactId).toBeTruthy();

    // L2 approval redacts `inputs`
    flowMode = "require_l2";
    hub.mobileCuaPreflightCache.clear();
    const secretVal = "TopSecretFlowVal#88";
    const pendingRun = callMcp(hub, baseUrl, sessL1.id, "nous_mobile_flow", {
      action: "run",
      slug: "demo-flow",
      deviceId: "emulator-5554",
      inputs: { query: secretVal },
    });
    await new Promise((r) => setTimeout(r, 80));
    const approvals = hub.orchestrator.listPendingApprovals(10);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]!.summary).not.toContain(secretVal);
    expect(JSON.stringify(approvals[0]!.rawInput)).not.toContain(secretVal);
    hub.orchestrator.resolveApproval({
      approvalId: approvals[0]!.approvalId,
      sessionId: sessL1.id,
      decision: "allow_once",
      resolvedBy: "owner",
    });
    const approvedRun = await pendingRun;
    expect(approvedRun.isError).toBe(false);

    // REST CRUD + CORS + 409 optimistic version conflict
    flowMode = "allow_l1";
    for (const origin of ["nous-app://localhost", "http://tauri.localhost"]) {
      const listRes = await fetch(`${baseUrl}/api/v1/mobile/flows`, {
        headers: { authorization: `Bearer ${hub.apiToken}`, origin },
      });
      expect(listRes.status).toBe(200);
      expect(listRes.headers.get("access-control-allow-origin")).toBe(origin);
    }

    const conflictHeal = await fetch(
      `${baseUrl}/api/v1/nodes/node-mob-flow/mobile/flows/demo-flow/heal`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${hub.apiToken}`,
        },
        body: JSON.stringify({
          stepId: "step_1_tap",
          locators: [{ strategy: "resource_id", resourceId: "com.example.demo:id/btn_go_v2" }],
          expectedVersion: 99,
        }),
      },
    );
    expect(conflictHeal.status).toBe(409);
    expect(((await conflictHeal.json()) as { error: string }).error).toBe(
      "MOBILE_FLOW_VERSION_CONFLICT",
    );
  });

  it("supports unified Soft L2 device grant with bounded TTL, instant revocation, POLICY_ESCALATION_REQUIRED live Hard L2 re-escalation, protectedDevices immunity, fleet discovery & auto-routing, and inlineImage forwarding", async () => {
    const { hub, baseUrl, wsNodeUrl, dir } = await startHub();

    const cloudDevice: MobileCuaDeviceInfo = {
      deviceId: "10.0.1.50:39123",
      name: "Cloud Android #1",
      platform: "android",
      kind: "real",
      transport: "tcp",
      state: "online",
      foregroundApp: "com.example.demo",
      driver: "adb_wire",
    };
    const iosSimDevice: MobileCuaDeviceInfo = {
      deviceId: "IOS-SIM-UNIQUE-99",
      name: "iPhone 17 Sim",
      platform: "ios",
      kind: "simulator",
      transport: "simulator",
      state: "booted",
      foregroundApp: "com.example.ios",
      driver: "ios_simctl",
    };
    const sharedDevice: MobileCuaDeviceInfo = {
      deviceId: "emulator-5554",
      name: "Shared Emulator",
      platform: "android",
      kind: "emulator",
      transport: "emulator",
      state: "online",
      foregroundApp: "com.example.demo",
      driver: "adb_wire",
    };

    let sensitiveAppActive = false;
    let protectedMode = false;
    let preflightCallsNodeA = 0;
    const forwardedInlineFlags: Record<string, unknown> = {};
    let forwardedScriptQuality: unknown;

    await connectMockMobileNode({
      wsUrl: wsNodeUrl,
      nodeId: "node-fleet-a",
      onRpc: (method, params) => {
        if (method === "mobile.devices") {
          return { result: { devices: [cloudDevice, sharedDevice] } };
        }
        if (method === "mobile.preflight") {
          preflightCallsNodeA += 1;
          if (protectedMode) {
            return {
              result: {
                allowed: true,
                policyDecision: "require_l2",
                denyAllowSession: true,
                device: cloudDevice,
                foregroundApp: "com.example.demo",
                sensitiveCategory: "none",
                approvalRuleId: "mobile_protected_device",
                deviceProtected: true,
                policyRevision: "rev-protected",
              },
            };
          }
          if (sensitiveAppActive) {
            return {
              result: {
                allowed: true,
                policyDecision: "require_l2",
                denyAllowSession: true,
                device: { ...cloudDevice, foregroundApp: "com.chase.mobile" },
                foregroundApp: "com.chase.mobile",
                sensitiveCategory: "banking",
                approvalRuleId: "mobile_sensitive_app",
                policyRevision: "rev-1",
              },
            };
          }
          return {
            result: {
              allowed: true,
              policyDecision: "require_l2",
              denyAllowSession: false,
              device: cloudDevice,
              foregroundApp: "com.example.demo",
              sensitiveCategory: "none",
              matchedRuleId: "cloud-android",
              approvalRuleId:
                params.operation === "write" ? "mobile_device_write" : "mobile_device_read",
              grantTtlMs: 7_200_000,
              policyRevision: "rev-1",
              readDecision: "require_l2",
              screenshotDecision: "require_l2",
              writeDecision: "require_l2",
              readDenyAllowSession: false,
              writeDenyAllowSession: false,
            },
          };
        }
        // Live sensitive app shift triggers POLICY_ESCALATION_REQUIRED when Hub sent soft_l2/allow_l1
        if (sensitiveAppActive && params.policyAssumedTier !== "hard_l2") {
          return {
            error: {
              code: MOBILE_CUA_JSONRPC_ERROR_CODES.POLICY_ESCALATION_REQUIRED,
              message: "[POLICY_ESCALATION_REQUIRED] Foreground shifted to banking app",
              data: { errorCode: "POLICY_ESCALATION_REQUIRED" },
            },
          };
        }
        if (method === "mobile.snapshot") {
          return {
            result: {
              snapshotId: "msnap_f1",
              deviceId: String(params.deviceId),
              platform: "android",
              foregroundApp: sensitiveAppActive ? "com.chase.mobile" : "com.example.demo",
              driverUsed: "adb_wire",
              tree: [{ ref: "@m1", role: "button", text: "OK", interactive: true }],
              redactedPasswordCount: 0,
              nodeCount: 1,
            },
          };
        }
        if (method === "mobile.screenshot") {
          forwardedInlineFlags.screenshot = params.inlineImage;
          return {
            result: {
              screenshotId: "mshot_f1",
              deviceId: String(params.deviceId),
              platform: "android",
              mimeType: "image/png",
              base64: PNG_1X1_BASE64,
              byteSize: Buffer.from(PNG_1X1_BASE64, "base64").byteLength,
              driverUsed: "adb_wire",
            },
          };
        }
        if (method === "mobile.action") {
          forwardedInlineFlags.action = params.inlineImage;
          return {
            result: {
              ok: true,
              action: String(params.action),
              deviceId: String(params.deviceId),
              platform: "android",
              driverUsed: "adb_wire",
              ...(params.finalObserve === "screenshot"
                ? {
                    finalScreenshot: {
                      screenshotId: "mshot_act1",
                      deviceId: String(params.deviceId),
                      platform: "android",
                      mimeType: "image/png",
                      base64: PNG_1X1_BASE64,
                      byteSize: Buffer.from(PNG_1X1_BASE64, "base64").byteLength,
                      driverUsed: "adb_wire",
                    },
                  }
                : {}),
            },
          };
        }
        if (method === "mobile.script") {
          forwardedInlineFlags.script = params.inlineImage;
          forwardedScriptQuality = params.screenshotQuality;
          return {
            result: {
              ok: true,
              deviceId: String(params.deviceId),
              platform: "android",
              kind: "real",
              logs: [],
              stateSummary: {
                deviceId: String(params.deviceId),
                platform: "android",
                kind: "real",
                driverUsed: "adb_wire",
                opsExecuted: 1,
                driverCalls: 1,
                durationMs: 5,
              },
              finalScreenshot: {
                screenshotId: "mshot_scr1",
                deviceId: String(params.deviceId),
                platform: "android",
                mimeType: "image/png",
                base64: PNG_1X1_BASE64,
                byteSize: Buffer.from(PNG_1X1_BASE64, "base64").byteLength,
                driverUsed: "adb_wire",
              },
            },
          };
        }
        if (method === "mobile.flow_run") {
          forwardedInlineFlags.flow_run = params.inlineImage;
          return {
            result: {
              status: "completed",
              slug: "fleet-flow",
              version: 1,
              deviceId: String(params.deviceId),
              platform: "android",
              kind: "real",
              stepsExecuted: 1,
              totalSteps: 1,
              assertionsPassed: 0,
              totalAssertions: 0,
              driverCalls: 1,
              durationMs: 4,
              outputs: {},
              stateSummary: {
                deviceId: String(params.deviceId),
                platform: "android",
                kind: "real",
                driverUsed: "adb_wire",
                opsExecuted: 1,
                driverCalls: 1,
                durationMs: 4,
              },
              finalScreenshot: {
                screenshotId: "mshot_flw1",
                deviceId: String(params.deviceId),
                platform: "android",
                mimeType: "image/png",
                base64: PNG_1X1_BASE64,
                byteSize: Buffer.from(PNG_1X1_BASE64, "base64").byteLength,
                driverUsed: "adb_wire",
              },
            },
          };
        }
        return { result: {} };
      },
    });

    await connectMockMobileNode({
      wsUrl: wsNodeUrl,
      nodeId: "node-fleet-b",
      onRpc: (method, params) => {
        if (method === "mobile.devices") {
          return { result: { devices: [iosSimDevice, sharedDevice] } };
        }
        if (method === "mobile.preflight") {
          return {
            result: {
              allowed: true,
              policyDecision: "allow_l1",
              denyAllowSession: false,
              device: iosSimDevice,
              foregroundApp: "com.example.ios",
              sensitiveCategory: "none",
              policyRevision: "rev-b",
            },
          };
        }
        if (method === "mobile.snapshot") {
          return {
            result: {
              snapshotId: "msnap_ios_b",
              deviceId: String(params.deviceId),
              platform: "ios",
              foregroundApp: "com.example.ios",
              driverUsed: "ios_simctl",
              tree: [{ ref: "@m1", role: "button", text: "Hello iOS", interactive: true }],
              redactedPasswordCount: 0,
              nodeCount: 1,
            },
          };
        }
        return { result: {} };
      },
    });

    // Bot attempting to downgrade immutable Hard L2 mobile rules via ruleOverrides MUST be rejected fail-closed!
    expect(() =>
      hub.orchestrator.createBot({
        name: "BadOverrideBot",
        defaultNodeId: "node-fleet-a",
        defaultProvider: "mock-acp",
        defaultModel: "mock-model",
        homeDir: dir,
        permissionPolicy: "L1",
        approvalRules: {
          ruleOverrides: {
            mobile_protected_device: "allow_l1",
            mobile_sensitive_app: "allow_l1",
          },
        },
      }),
    ).toThrow(/Cannot downgrade immutable Hard L2 rule/);

    const bot = hub.orchestrator.createBot({
      name: "FleetMobileBot",
      defaultNodeId: "node-fleet-a",
      defaultProvider: "mock-acp",
      defaultModel: "mock-model",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id, nodeId: "node-fleet-a" });

    // Save a minimal flow in KnowledgeRepo for unified grant testing
    await hub.knowledge.saveMobileFlow({
      slug: "fleet-flow",
      version: 1,
      title: "Fleet Flow",
      platform: "android",
      inputs: [],
      steps: [{ id: "s1", op: "back", optional: false }],
      assertions: [],
    });

    // 1. Fleet-wide REST GET /api/v1/mobile/devices & MCP nous_mobile_devices
    const fleetRest = await fetch(`${baseUrl}/api/v1/mobile/devices`, {
      headers: { authorization: `Bearer ${hub.apiToken}` },
    });
    expect(fleetRest.status).toBe(200);
    const fleetBody = (await fleetRest.json()) as {
      scope: string;
      nodesScanned: string[];
      devices: Array<{ deviceId: string; nodeId: string; nodeName: string; policySummary: unknown }>;
    };
    expect(fleetBody.scope).toBe("fleet");
    expect(fleetBody.nodesScanned).toEqual(["node-fleet-a", "node-fleet-b"]);
    expect(fleetBody.devices.find((d) => d.deviceId === "IOS-SIM-UNIQUE-99")?.nodeId).toBe(
      "node-fleet-b",
    );
    expect(fleetBody.devices.find((d) => d.deviceId === "10.0.1.50:39123")?.policySummary).toMatchObject({
      platform: "android",
      kind: "real",
      transport: "tcp",
    });

    // Auto-route unique deviceId ("IOS-SIM-UNIQUE-99") without explicit nodeId -> routes to node-fleet-b!
    const autoRoutedSnap = await callMcp(hub, baseUrl, sess.id, "nous_mobile_snapshot", {
      deviceId: "IOS-SIM-UNIQUE-99",
    });
    expect(autoRoutedSnap.isError).toBe(false);
    expect(JSON.parse(autoRoutedSnap.text).nodeId).toBe("node-fleet-b");

    // Multi-node collision ("emulator-5554" on both node-fleet-a and node-fleet-b) -> fail-closed AMBIGUOUS_DEVICE_NODE!
    const ambiguousSnap = await callMcp(hub, baseUrl, sess.id, "nous_mobile_snapshot", {
      deviceId: "emulator-5554",
    });
    expect(ambiguousSnap.isError).toBe(true);
    expect(ambiguousSnap.text).toContain("AMBIGUOUS_DEVICE_NODE");

    // Route table unit check
    const rt = new MobileDeviceRouteTable();
    rt.recordDevice("n1", "dev-x");
    rt.recordDevice("n2", "dev-x");
    expect(rt.resolveNodeForDevice("dev-x", new Set(["n1", "n2"]))).toEqual({
      status: "ambiguous",
      nodeIds: ["n1", "n2"],
    });
    expect(rt.resolveNodeForDevice("dev-x", new Set(["n2"]))).toMatchObject({
      status: "unique",
      nodeId: "n2",
    });

    // 2. Unified Soft L2 grant on real TCP cloud device (NO blanket kind === "real" Hard L2 override!)
    const actPending = callMcp(hub, baseUrl, sess.id, "nous_mobile_act", {
      deviceId: "10.0.1.50:39123",
      action: "back",
      finalObserve: "screenshot",
      inlineImage: true,
    });
    await new Promise((r) => setTimeout(r, 80));
    const pending1 = hub.orchestrator.listPendingApprovals(10);
    expect(pending1).toHaveLength(1);
    expect(pending1[0]!.matchedRule).toBe("mobile_device_write");
    expect(pending1[0]!.denyAllowSession).toBe(false);
    expect(pending1[0]!.grantScopeHint).toBe("rule:mobile_device_write:mobile:node-fleet-a:10.0.1.50:39123");
    const resolvedGrant = hub.orchestrator.resolveApproval({
      approvalId: pending1[0]!.approvalId,
      sessionId: sess.id,
      decision: "allow_session",
      resolvedBy: "owner",
    });
    expect(resolvedGrant.grant?.expiresAt).toBeGreaterThan(Date.now());
    const actDone = await actPending;
    expect(actDone.isError).toBe(false);
    expect(forwardedInlineFlags.action).toBe(true);

    // Subsequent snapshot, screenshot, script (with screenshotQuality), and flow ALL reuse the ONE unified grant with ZERO extra L2 prompts!
    const preflightBeforeBurst = preflightCallsNodeA;
    const snap2 = await callMcp(hub, baseUrl, sess.id, "nous_mobile_snapshot", {
      deviceId: "10.0.1.50:39123",
    });
    expect(snap2.isError).toBe(false);
    const shot2 = await callMcp(hub, baseUrl, sess.id, "nous_mobile_screenshot", {
      deviceId: "10.0.1.50:39123",
      inlineImage: false,
    });
    expect(shot2.isError).toBe(false);
    expect(forwardedInlineFlags.screenshot).toBe(false);
    const script2 = await callMcp(hub, baseUrl, sess.id, "nous_mobile_script", {
      deviceId: "10.0.1.50:39123",
      script: "await dev.back();",
      finalObserve: "screenshot",
      screenshotQuality: 65,
      inlineImage: true,
    });
    expect(script2.isError).toBe(false);
    expect(forwardedInlineFlags.script).toBe(true);
    expect(forwardedScriptQuality).toBe(65);
    const flow2 = await callMcp(hub, baseUrl, sess.id, "nous_mobile_flow", {
      action: "run",
      slug: "fleet-flow",
      deviceId: "10.0.1.50:39123",
      finalObserve: "screenshot",
      inlineImage: true,
    });
    expect(flow2.isError).toBe(false);
    expect(forwardedInlineFlags.flow_run).toBe(true);
    // Lease-aware Soft L2 cache avoided redundant preflight scans across all 4 calls!
    expect(preflightCallsNodeA - preflightBeforeBurst).toBeLessThanOrEqual(1);

    // 3. Live sensitive app shift -> Node throws POLICY_ESCALATION_REQUIRED (-32118) ->
    //    Hub invalidates cache and immediately triggers Hard L2 (`mobile_sensitive_app`, immune to ruleOverrides & allow_session)!
    sensitiveAppActive = true;
    const escalatedCall = callMcp(hub, baseUrl, sess.id, "nous_mobile_act", {
      deviceId: "10.0.1.50:39123",
      action: "back",
    });
    await new Promise((r) => setTimeout(r, 100));
    const pendingEsc = hub.orchestrator.listPendingApprovals(10);
    expect(pendingEsc).toHaveLength(1);
    expect(pendingEsc[0]!.matchedRule).toBe("mobile_sensitive_app");
    expect(pendingEsc[0]!.denyAllowSession).toBe(true);
    hub.orchestrator.resolveApproval({
      approvalId: pendingEsc[0]!.approvalId,
      sessionId: sess.id,
      decision: "allow_once",
      resolvedBy: "owner",
    });
    const escalatedDone = await escalatedCall;
    expect(escalatedDone.isError).toBe(false);
    sensitiveAppActive = false;

    // 4. Instant revocation invalidation: revoking the grant forces L2 prompt on next call
    expect(resolvedGrant.grant?.id).toBeTruthy();
    hub.orchestrator.revokeApprovalGrant(resolvedGrant.grant!.id);
    const afterRevokeCall = callMcp(hub, baseUrl, sess.id, "nous_mobile_act", {
      deviceId: "10.0.1.50:39123",
      action: "back",
    });
    await new Promise((r) => setTimeout(r, 80));
    const pendingAfterRevoke = hub.orchestrator.listPendingApprovals(10);
    expect(pendingAfterRevoke).toHaveLength(1);
    hub.orchestrator.resolveApproval({
      approvalId: pendingAfterRevoke[0]!.approvalId,
      sessionId: sess.id,
      decision: "reject",
      resolvedBy: "owner",
    });
    const revokedRes = await afterRevokeCall;
    expect(revokedRes.isError).toBe(true);
    expect(revokedRes.text).toContain("L2_APPROVAL_REJECTED");

    // 5. `protectedDevices` (`mobile_protected_device`) stays Hard L2 despite bot `ruleOverrides: { mobile_protected_device: "allow_l1" }`
    protectedMode = true;
    hub.mobileCuaPreflightCache.clear();
    const protCall = callMcp(hub, baseUrl, sess.id, "nous_mobile_snapshot", {
      deviceId: "10.0.1.50:39123",
    });
    await new Promise((r) => setTimeout(r, 80));
    const pendingProt = hub.orchestrator.listPendingApprovals(10);
    expect(pendingProt).toHaveLength(1);
    expect(pendingProt[0]!.matchedRule).toBe("mobile_protected_device");
    expect(pendingProt[0]!.denyAllowSession).toBe(true);
    hub.orchestrator.resolveApproval({
      approvalId: pendingProt[0]!.approvalId,
      sessionId: sess.id,
      decision: "reject",
      resolvedBy: "owner",
    });
    const protRes = await protCall;
    expect(protRes.isError).toBe(true);
  });
});
