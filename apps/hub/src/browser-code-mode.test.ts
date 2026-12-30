import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";

const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

describe("Hub Browser Efficiency PR-1 (Merged Acquire Snapshot, Code-Mode script, Extract, StateSummary)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // ignore teardown errors
      }
    }
  });

  function makeDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return dir;
  }

  async function connectMockNode(opts: {
    wsUrl: string;
    nodeId: string;
    allowedRoots: string[];
    onRpc: (method: string, params: Record<string, unknown>) => unknown;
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
        if (msg.method && msg.id) {
          const params = msg.params ?? {};
          calls.push({ method: msg.method, params });
          try {
            const result = await opts.onRpc(msg.method, params);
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
  ): Promise<{ isError: boolean; text: string; data: unknown }> {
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
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
      error?: { message?: string };
    };
    if (body.error) {
      return { isError: true, text: body.error.message ?? "RPC error", data: body.error };
    }
    const text = body.result?.content?.[0]?.text ?? "";
    let data: unknown = text;
    try {
      data = JSON.parse(text);
    } catch {
      // keep raw text
    }
    return { isError: Boolean(body.result?.isError), text, data };
  }

  it("issues 1 Node RPC (not 2) on nous_browser_open when node returns merged initialSnapshot, falls back when omitted, and enforces L1/L0 + script/extract validation & redaction", async () => {
    const dir = makeDir("nous-hub-cm");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      browserLeaseSweepIntervalMs: 0,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    let leaseSeq = 0;
    let returnMergedSnapshot = true;

    const node = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-cm-1",
      allowedRoots: [dir],
      onRpc: (method, params) => {
        if (method === "browser.acquire") {
          leaseSeq += 1;
          const lease = {
            leaseId: `lease_${leaseSeq}`,
            profileId: String(params.profileId ?? "default"),
            sessionId: String(params.sessionId ?? "s"),
            tabIndex: leaseSeq,
            url: String(params.initialUrl ?? "about:blank"),
            createdAt: Date.now(),
            owner: "bot",
          };
          if (returnMergedSnapshot && params.includeInitialSnapshot === true) {
            return {
              lease,
              initialSnapshot: '- button "Merged Snapshot" [ref=e1]',
              stateSummary: {
                currentUrl: lease.url,
                tabCount: 1,
                refsInvalidated: false,
                paused: false,
                durationMs: 42,
              },
            };
          }
          return { lease };
        }
        if (method === "browser.action") {
          if (params.action === "snapshot") {
            return {
              leaseId: params.leaseId,
              action: "snapshot",
              output: '- button "Fallback Snapshot" [ref=e1]',
              stateSummary: { currentUrl: "https://legacy.example.com", refsInvalidated: false, paused: false },
            };
          }
          if (params.action === "script") {
            return {
              leaseId: params.leaseId,
              action: "script",
              output: "- heading 'Done'",
              logs: ["step1 Bearer sk-ant-secret1234567890"],
              result: { rows: [{ text: "ok" }] },
              stateSummary: {
                currentUrl: "https://app.example.com/done",
                refsInvalidated: true,
                paused: false,
                opsExecuted: 5,
                durationMs: 120,
              },
            };
          }
          if (params.action === "extract") {
            return {
              leaseId: params.leaseId,
              action: "extract",
              output: JSON.stringify([{ text: "Row A" }]),
              extracted: [{ text: "Row A" }],
              stateSummary: { currentUrl: "https://app.example.com/done", refsInvalidated: false, paused: false },
            };
          }
          return { leaseId: params.leaseId, action: params.action, output: "ok" };
        }
        return { ok: true };
      },
    });

    const botL1 = hub.orchestrator.createBot({
      name: "cm-bot",
      defaultNodeId: "node-cm-1",
      defaultProvider: "mock-acp",
      defaultModel: "m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const botL0 = hub.orchestrator.createBot({
      name: "cm-bot-l0",
      defaultNodeId: "node-cm-1",
      defaultProvider: "mock-acp",
      defaultModel: "m1",
      homeDir: dir,
      permissionPolicy: "L0",
    });
    const sess1 = hub.orchestrator.createSession({ botId: botL1.id });
    const sess2 = hub.orchestrator.createSession({ botId: botL1.id });
    const sessL0 = hub.orchestrator.createSession({ botId: botL0.id });

    // 0. L0 sessions are blocked from calling browser script/extract
    const l0Blocked = await callMcpTool(info.baseUrl, hub, sessL0.id, "nous_browser_act", {
      action: "script",
      script: "return 1;",
    });
    expect(l0Blocked.isError).toBe(true);

    // 1. Fresh open with merged snapshot -> strictly 1 Node RPC (browser.acquire only, ZERO browser.action!)
    node.calls.length = 0;
    const openMerged = await callMcpTool(info.baseUrl, hub, sess1.id, "nous_browser_open", {
      profileId: "work",
      url: "https://app.example.com/start",
    });
    expect(openMerged.isError).toBe(false);
    expect(node.calls.map((c) => c.method)).toEqual(["browser.acquire"]);
    expect(node.calls[0]?.params.includeInitialSnapshot).toBe(true);
    expect(openMerged.data).toMatchObject({
      snapshot: '- button "Merged Snapshot" [ref=e1]',
      stateSummary: {
        currentUrl: "https://app.example.com/start",
        tabCount: 1,
        refsInvalidated: false,
      },
    });

    // 2. Backward-compatible fallback when older node omits initialSnapshot -> 2 RPCs (acquire + snapshot)
    returnMergedSnapshot = false;
    node.calls.length = 0;
    const openLegacy = await callMcpTool(info.baseUrl, hub, sess2.id, "nous_browser_open", {
      profileId: "legacy",
      url: "https://legacy.example.com",
    });
    expect(openLegacy.isError).toBe(false);
    expect(node.calls.map((c) => c.method)).toEqual(["browser.acquire", "browser.action"]);
    expect(openLegacy.data).toMatchObject({
      snapshot: '- button "Fallback Snapshot" [ref=e1]',
    });

    // 3. nous_browser_act(action="script") & action="extract" validation + secret redaction + stateSummary
    const badScript = await callMcpTool(info.baseUrl, hub, sess1.id, "nous_browser_act", {
      action: "script",
    });
    expect(badScript.isError).toBe(true);
    expect(badScript.text).toContain("requires non-empty `script`");

    const badExtract = await callMcpTool(info.baseUrl, hub, sess1.id, "nous_browser_act", {
      action: "extract",
    });
    expect(badExtract.isError).toBe(true);
    expect(badExtract.text).toContain("requires `extract.selector`");

    const scriptCall = await callMcpTool(info.baseUrl, hub, sess1.id, "nous_browser_act", {
      action: "script",
      script: "await page.click('#go'); return { ok: true };",
      maxOps: 30,
      finalObserve: "delta_snapshot",
    });
    expect(scriptCall.isError).toBe(false);
    expect(scriptCall.data).toMatchObject({
      action: "script",
      result: { rows: [{ text: "ok" }] },
      stateSummary: {
        currentUrl: "https://app.example.com/done",
        refsInvalidated: true,
        opsExecuted: 5,
      },
    });
    expect(JSON.stringify(scriptCall.data)).not.toContain("sk-ant-secret1234567890");

    const extractCall = await callMcpTool(info.baseUrl, hub, sess1.id, "nous_browser_act", {
      action: "extract",
      extract: { selector: "table tr", fields: ["text"], limit: 10 },
    });
    expect(extractCall.isError).toBe(false);
    expect(extractCall.data).toMatchObject({
      action: "extract",
      extracted: [{ text: "Row A" }],
    });

    // 4. REST route validation for script/extract
    const restBadScript = await fetch(`${info.baseUrl}/api/v1/nodes/node-cm-1/browser/action`, {
      method: "POST",
      headers: { authorization: `Bearer ${hub.apiToken}`, "content-type": "application/json" },
      body: JSON.stringify({ leaseId: "lease_1", action: "script" }),
    });
    expect(restBadScript.status).toBe(400);

    const restGoodExtract = await fetch(`${info.baseUrl}/api/v1/nodes/node-cm-1/browser/action`, {
      method: "POST",
      headers: { authorization: `Bearer ${hub.apiToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        leaseId: "lease_1",
        action: "extract",
        extract: { selector: "table tr", fields: ["text"] },
      }),
    });
    expect(restGoodExtract.status).toBe(200);
    const restBody = (await restGoodExtract.json()) as { extracted?: unknown[] };
    expect(restBody.extracted).toEqual([{ text: "Row A" }]);

    // 5. MCP tool schema exposes compact page.* API cheat sheet, screenshot crop/format/quality/maxWidth, and finalObserve='screenshot'
    const token = hub.tools.signSessionToken(sess1.id);
    const listRes = await fetch(`${info.baseUrl}/mcp/v1/sessions/${encodeURIComponent(sess1.id)}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      result: { tools: Array<{ name: string; inputSchema: { properties: Record<string, { description?: string; enum?: string[] }> } }> };
    };
    const actTool = listJson.result.tools.find((t) => t.name === "nous_browser_act");
    const inspectTool = listJson.result.tools.find((t) => t.name === "nous_browser_inspect");
    expect(actTool?.inputSchema.properties.script?.description).toContain("page.open(url)");
    expect(actTool?.inputSchema.properties.script?.description).toContain("page.screenshot(");
    expect(actTool?.inputSchema.properties.script?.description).toContain("page.assert(");
    expect(actTool?.inputSchema.properties.finalObserve?.enum).toContain("screenshot");
    expect(actTool?.inputSchema.properties.crop).toBeDefined();
    expect(actTool?.inputSchema.properties.maxWidth).toBeDefined();
    expect(inspectTool?.inputSchema.properties.crop).toBeDefined();
    expect(inspectTool?.inputSchema.properties.quality).toBeDefined();
  });

  it("materializes script finalObserve='screenshot' and keyframes into ArtifactRefs + inline MCP image blocks (zero raw base64 in JSON) and forwards crop/maxWidth/quality/format", async () => {
    const dir = makeDir("nous-hub-script-shot");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      browserLeaseSweepIntervalMs: 0,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    const tinyPngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+8jQAAAAASUVORK5CYII=";
    const tinyPngBytes = Buffer.from(tinyPngBase64, "base64").byteLength;

    const node = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-shot-1",
      allowedRoots: [dir],
      onRpc: (method, params) => {
        if (method === "browser.acquire") {
          return {
            lease: {
              leaseId: "lease_shot_1",
              profileId: "work",
              sessionId: String(params.sessionId ?? "s"),
              tabIndex: 0,
              url: "https://app.example.com",
              createdAt: Date.now(),
              owner: "bot",
            },
            initialSnapshot: '- button "Go" [ref=e1]',
          };
        }
        if (method === "browser.action") {
          if (params.action === "script") {
            return {
              leaseId: params.leaseId,
              action: "script",
              ok: true,
              output: JSON.stringify({ mimeType: "image/png", byteSize: tinyPngBytes }),
              screenshot: {
                mimeType: "image/png",
                base64: tinyPngBase64,
                byteSize: tinyPngBytes,
              },
              keyframes: [
                {
                  mimeType: "image/png",
                  base64: tinyPngBase64,
                  byteSize: tinyPngBytes,
                  label: "step-1",
                },
              ],
              stateSummary: {
                currentUrl: "https://app.example.com",
                opsExecuted: 2,
                hotChannelOps: 2,
                cliFallbackOps: 0,
              },
            };
          }
          if (params.action === "screenshot") {
            return {
              leaseId: params.leaseId,
              action: "screenshot",
              output: JSON.stringify({ mimeType: "image/jpeg", byteSize: tinyPngBytes }),
              screenshot: {
                mimeType: "image/jpeg",
                base64: tinyPngBase64,
                byteSize: tinyPngBytes,
              },
            };
          }
        }
        return { ok: true };
      },
    });

    const bot = hub.orchestrator.createBot({
      name: "shot-bot",
      defaultNodeId: "node-shot-1",
      defaultProvider: "mock-acp",
      defaultModel: "m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });
    const token = hub.tools.signSessionToken(sess.id);

    await callMcpTool(info.baseUrl, hub, sess.id, "nous_browser_open", {
      profileId: "work",
      url: "https://app.example.com",
    });

    // 1. script with keyframes + finalObserve='screenshot' emits [text, image(keyframe), image(final)] and zero raw base64 in JSON
    const rawScriptRes = await fetch(`${info.baseUrl}/mcp/v1/sessions/${encodeURIComponent(sess.id)}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "nous_browser_act",
          arguments: {
            action: "script",
            script: 'await page.screenshot({ label: "step-1" });',
            finalObserve: "screenshot",
          },
        },
      }),
    });
    const rawScriptJson = (await rawScriptRes.json()) as {
      result: { isError?: boolean; content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> };
    };
    expect(rawScriptJson.result.isError).not.toBe(true);
    const textBlock = rawScriptJson.result.content[0]?.text ?? "";
    expect(textBlock).not.toContain(tinyPngBase64);
    const parsedData = JSON.parse(textBlock) as {
      artifact?: { artifactId?: string };
      keyframes?: Array<{ artifactId?: string; label?: string }>;
    };
    expect(parsedData.artifact?.artifactId).toBeTruthy();
    expect(parsedData.keyframes).toHaveLength(1);
    expect(parsedData.keyframes?.[0]?.label).toBe("step-1");
    expect(parsedData.keyframes?.[0]?.artifactId).toBeTruthy();
    const imgBlocks = rawScriptJson.result.content.filter((b) => b.type === "image");
    expect(imgBlocks).toHaveLength(2);
    expect(imgBlocks[0]?.data).toBe(tinyPngBase64);

    // 2. nous_browser_inspect forwards crop/maxWidth/quality/format cleanly
    node.calls.length = 0;
    const inspectRes = await callMcpTool(info.baseUrl, hub, sess.id, "nous_browser_inspect", {
      kind: "screenshot",
      format: "jpeg",
      quality: 65,
      maxWidth: 960,
      crop: { x: 5, y: 10, width: 320, height: 240 },
    });
    expect(inspectRes.isError).toBe(false);
    const rpcCall = node.calls.find((c) => c.method === "browser.action");
    expect(rpcCall?.params).toMatchObject({
      action: "screenshot",
      format: "jpeg",
      quality: 65,
      maxWidth: 960,
      crop: { x: 5, y: 10, width: 320, height: 240 },
    });
  });
});
