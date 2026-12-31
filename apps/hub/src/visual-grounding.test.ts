import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "./hub-server.js";

function makeSyntheticPng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 2;
  return buf;
}

async function callMcpTool(
  baseUrl: string,
  hub: HubServer,
  sessionId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string; json?: Record<string, unknown> }> {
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
      params: { name: toolName, arguments: args },
    }),
  });
  const payload = (await res.json()) as {
    result?: { isError?: boolean; content?: Array<{ type: string; text?: string }> };
    error?: { message?: string };
  };
  const text = payload.result?.content?.[0]?.text ?? payload.error?.message ?? "";
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    parsed = undefined;
  }
  return {
    isError: Boolean(payload.result?.isError || payload.error),
    text,
    json: parsed,
  };
}

describe("Hub System 1 Visual Grounding (MCP nous_cua_ground_visual + REST /api/v1/cua/ground-visual)", () => {
  const hubs: HubServer[] = [];
  const tempDirs: string[] = [];
  const mockServers: Server[] = [];

  afterEach(async () => {
    for (const h of hubs.splice(0)) {
      await h.stop().catch(() => undefined);
    }
    for (const s of mockServers.splice(0)) {
      await new Promise<void>((r) => s.close(() => r()));
    }
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("fails closed when disabled by default on both MCP and REST endpoints", async () => {
    const dir = makeTempDir("nous-vg-hub-disabled-");
    const hub = new HubServer({
      dbPath: join(dir, "hub.db"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "test-hub-token",
      artifactPruneIntervalMs: 0,
      dbMaintenanceIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      anomalyScanIntervalMs: 0,
      cronTickMs: 0,
    });
    hubs.push(hub);
    const info = await hub.start();

    hub.orchestrator.upsertNode({
      id: "node-1",
      name: "Local",
      publicKey: "test-pubkey-1",
      platform: "linux",
      arch: "x64",
      status: "online",
      capabilities: { acpProviders: ["codex-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
    });
    const bot = hub.orchestrator.createBot({
      name: "cua-bot",
      slug: "cua-bot",
      defaultNodeId: "node-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: dir,
      permissionPolicy: "L0",
    });
    const l0Sess = hub.orchestrator.createSession({ botId: bot.id, title: "L0 Visual" });

    // Tool is registered as L0 read-only in core group
    const l0Tools = hub.tools.listToolsForSession(l0Sess.id).map((t) => t.name);
    expect(l0Tools).toContain("nous_cua_ground_visual");

    const art = hub.artifacts.put({
      data: makeSyntheticPng(800, 600),
      mimeType: "image/png",
      sessionId: l0Sess.id,
    });

    // MCP fails closed with VISUAL_GROUNDING_DISABLED
    const mcpRes = await callMcpTool(info.baseUrl, hub, l0Sess.id, "nous_cua_ground_visual", {
      artifactId: art.id,
      query: "Submit button",
    });
    expect(mcpRes.isError).toBe(true);
    expect(mcpRes.text).toContain("VISUAL_GROUNDING_DISABLED");

    // REST fails closed with HTTP 403 and VISUAL_GROUNDING_DISABLED
    const restRes = await fetch(`${info.baseUrl}/api/v1/cua/ground-visual`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-hub-token",
      },
      body: JSON.stringify({ artifactId: art.id, query: "Submit button" }),
    });
    expect(restRes.status).toBe(403);
    const restJson = (await restRes.json()) as {
      ok: boolean;
      errorCode: string;
      untrustedVisualHint: boolean;
    };
    expect(restJson.ok).toBe(false);
    expect(restJson.errorCode).toBe("VISUAL_GROUNDING_DISABLED");
    expect(restJson.untrustedVisualHint).toBe(true);
  });

  it("grounds ArtifactStore screenshots via local OCR fast-path and 2-stage VLM without leaking API keys", async () => {
    const secretApiKey = "vg_live_hub_secret_987654321";
    let vlmCalls = 0;
    const mockVlm = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => {
        raw += c;
      });
      req.on("end", () => {
        const call = vlmCalls++;
        expect(req.headers.authorization).toBe(`Bearer ${secretApiKey}`);
        res.writeHead(200, { "content-type": "application/json" });
        if (call === 0) {
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      found: true,
                      x_norm: 0.4,
                      y_norm: 0.6,
                      confidence: 0.85,
                      label: "Gear icon",
                    }),
                  },
                },
              ],
              usage: { prompt_tokens: 700, completion_tokens: 35 },
            }),
          );
          return;
        }
        // Stage 2 inside 35% crop [0.225..0.575] x [0.425..0.775]:
        // (0.5, 0.5) => (0.4, 0.6), (0.8, 0.2) => x=0.225+0.28=0.505, y=0.425+0.07=0.495
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    found: true,
                    x_norm: 0.8,
                    y_norm: 0.2,
                    confidence: 0.94,
                    label: "Gear icon",
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 500, completion_tokens: 35 },
          }),
        );
      });
    });
    mockServers.push(mockVlm);
    await new Promise<void>((r) => mockVlm.listen(0, "127.0.0.1", () => r()));
    const vlmPort = (mockVlm.address() as { port: number }).port;

    const dir = makeTempDir("nous-vg-hub-enabled-");
    const hub = new HubServer({
      dbPath: join(dir, "hub.db"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "test-hub-token",
      artifactPruneIntervalMs: 0,
      dbMaintenanceIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      anomalyScanIntervalMs: 0,
      cronTickMs: 0,
      visualGrounding: {
        enabled: true,
        baseUrl: `http://127.0.0.1:${vlmPort}/v1`,
        model: "Holo1.5-7B",
        apiKeyEnvVar: "HUB_VG_SECRET_KEY",
        preferLocalOcr: true,
        enableTwoStageCropZoom: true,
        maxMicroUsdPerCall: 5_000,
      },
      visualGroundingCredentials: {
        HUB_VG_SECRET_KEY: secretApiKey,
      },
      visualGroundingDeps: {
        localOcrRunner: async () => [
          {
            text: "Confirm Order",
            confidence: 0.97,
            boundingBoxNorm: { x: 0.2, y: 0.7, width: 0.4, height: 0.1 },
          },
        ],
        imageCropper: async ({ rectPx }) => ({
          data: makeSyntheticPng(rectPx.width, rectPx.height),
          mimeType: "image/png",
        }),
      },
    });
    hubs.push(hub);
    const info = await hub.start();

    hub.orchestrator.upsertNode({
      id: "node-1",
      name: "Local",
      publicKey: "test-pubkey-1",
      platform: "linux",
      arch: "x64",
      status: "online",
      capabilities: { acpProviders: ["codex-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
    });
    const bot = hub.orchestrator.createBot({
      name: "cua-bot",
      slug: "cua-bot",
      defaultNodeId: "node-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id, title: "Visual Test" });

    const art = hub.artifacts.put({
      data: makeSyntheticPng(1000, 2000),
      mimeType: "image/png",
      sessionId: sess.id,
    });

    // 1. Config endpoint returns sanitized metadata with ZERO secrets or baseUrl
    const cfgRes = await fetch(`${info.baseUrl}/api/v1/cua/ground-visual/config`, {
      headers: { authorization: "Bearer test-hub-token" },
    });
    expect(cfgRes.status).toBe(200);
    const cfgText = await cfgRes.text();
    expect(cfgText).not.toContain(secretApiKey);
    expect(cfgText).not.toContain(`127.0.0.1:${vlmPort}`);
    const cfgJson = JSON.parse(cfgText) as {
      ok: boolean;
      config: {
        enabled: boolean;
        model: string;
        apiKeyEnvVar: string;
        hasApiKey: boolean;
        hasBaseUrl: boolean;
        localOcrCapabilities: {
          darwinVision: boolean;
          tesseract: boolean;
          tesseractLangs: string[];
        };
      };
    };
    expect(cfgJson.config).toMatchObject({
      enabled: true,
      model: "Holo1.5-7B",
      apiKeyEnvVar: "HUB_VG_SECRET_KEY",
      hasApiKey: true,
      hasBaseUrl: true,
    });
    expect(typeof cfgJson.config.localOcrCapabilities.darwinVision).toBe("boolean");
    expect(typeof cfgJson.config.localOcrCapabilities.tesseract).toBe("boolean");
    expect(Array.isArray(cfgJson.config.localOcrCapabilities.tesseractLangs)).toBe(true);

    // 2. MCP local OCR fast-path (0 VLM calls, estimatedMicroUsd = 0, untrustedVisualHint = true)
    const ocrMcp = await callMcpTool(info.baseUrl, hub, sess.id, "nous_cua_ground_visual", {
      artifactId: art.id,
      query: "Confirm Order button",
      logicalScreenSize: { width: 500, height: 1000 },
      a11yNodeCount: 1,
    });
    expect(ocrMcp.isError).toBe(false);
    expect(ocrMcp.json).toMatchObject({
      ok: true,
      backend: "local_ocr",
      pointNorm: { x: 0.4, y: 0.75 },
      pointLogical: { x: 200, y: 750 },
      estimatedMicroUsd: 0,
      untrustedVisualHint: true,
    });
    expect(vlmCalls).toBe(0);

    // 3. MCP 2-stage crop-zoom VLM fallback when OCR does not match icon
    const vlmMcp = await callMcpTool(info.baseUrl, hub, sess.id, "nous_cua_ground_visual", {
      artifactId: art.id,
      query: "Settings gear icon",
      logicalScreenSize: { width: 400, height: 800 },
      a11yNodeCount: 0,
      twoStageZoom: true,
    });
    expect(vlmMcp.isError).toBe(false);
    expect(vlmMcp.text).not.toContain(secretApiKey);
    expect(vlmMcp.json).toMatchObject({
      ok: true,
      backend: "vlm_two_stage_crop_zoom",
      pointNorm: { x: 0.505, y: 0.495 },
      pointLogical: { x: 202, y: 396 },
      confidence: 0.94,
      untrustedVisualHint: true,
    });
    expect(vlmCalls).toBe(2);

    // 4. Rejects filesystem paths instead of ArtifactStore IDs
    const badPathRes = await fetch(`${info.baseUrl}/api/v1/cua/ground-visual`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-hub-token",
      },
      body: JSON.stringify({ artifactId: "/etc/passwd", query: "Submit" }),
    });
    expect(badPathRes.status).toBe(400);

    // 5. Rejects missing artifact cleanly with 404
    const missingRes = await fetch(`${info.baseUrl}/api/v1/cua/ground-visual`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-hub-token",
      },
      body: JSON.stringify({ artifactId: "art_does_not_exist", query: "Submit" }),
    });
    expect(missingRes.status).toBe(404);
    const missingJson = (await missingRes.json()) as { errorCode: string };
    expect(missingJson.errorCode).toBe("VISUAL_GROUNDING_ARTIFACT_NOT_FOUND");

    // 6. Verify session events contain ZERO secret material
    const events = hub.coreDb.db
      .prepare("SELECT * FROM session_events WHERE session_id = ?")
      .all(sess.id);
    expect(JSON.stringify(events)).not.toContain(secretApiKey);
  });
});
