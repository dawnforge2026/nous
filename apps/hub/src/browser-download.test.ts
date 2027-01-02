import { createHash } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { ArtifactRefSchema } from "@nous/protocol";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";

const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6z8AAAAASUVORK5CYII=",
  "base64",
);

function makeSyntheticMp4(sizeBytes: number): Buffer {
  const buf = Buffer.alloc(Math.max(32, sizeBytes), 0x42);
  buf.writeUInt32BE(20, 0);
  buf.write("ftypisom", 4, "ascii");
  buf.writeUInt32BE(0x00000200, 12);
  buf.write("isom", 16, "ascii");
  return buf;
}

describe("Hub browser.download materialization, chunked >16 MiB transfer, MCP inline image, Range 206 & BrowserFlow", () => {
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
    keyPair: { publicKeyPem: string; privateKeyPem: string };
    onRpc: (method: string, params: Record<string, unknown>) => unknown | Promise<unknown>;
  }): Promise<{ ws: WebSocket; calls: Array<{ method: string; params: Record<string, unknown> }> }> {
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
      const timer = setTimeout(() => reject(new Error("Mock node handshake timeout")), 5000);
      ws.on("message", async (raw) => {
        const msg = JSON.parse(raw.toString("utf-8")) as {
          id?: string;
          method?: string;
          params?: Record<string, unknown>;
          result?: { ok?: boolean };
        };
        if (msg.method === "node.challenge" && typeof msg.params?.nonce === "string") {
          const sig = signChallenge(msg.params.nonce, opts.nodeId, opts.keyPair.privateKeyPem);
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
                challengeSignature: sig,
                capabilities: {
                  acpProviders: ["mock-acp"],
                  herdrCore: false,
                  agentBrowser: true,
                  chromiumAvailable: true,
                  osSandbox: "none",
                  cow: "none",
                },
                allowedRoots: [],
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
        if (msg.id && msg.method) {
          const params = msg.params ?? {};
          calls.push({ method: msg.method, params });
          try {
            const res = await opts.onRpc(msg.method, params);
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: res }));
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
      ws.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    return { ws, calls };
  }

  it("materializes small PNG (with inline MCP image), >16 MiB chunked MP4 (with Range 206), BrowserFlow download saveAs, and enforces error statuses & ask-mode savePath L2", async () => {
    const dir = makeDir("nous-hub-dl");
    const nodeKeys = generateEd25519KeyPair();

    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "blobs"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "test-hub-token",
      trustedNodeKeys: { "node-dl": nodeKeys.publicKeyPem },
      host: "127.0.0.1",
      port: 0,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    // Connect mock node BEFORE creating bot (bot.defaultNodeId has FK on nodes)
    // 17 MiB synthetic MP4 (> 16 MiB /ws/node maxPayload!)
    const bigMp4 = makeSyntheticMp4(17 * 1024 * 1024);
    const bigMp4Sha = createHash("sha256").update(bigMp4).digest("hex");
    const pngSha = createHash("sha256").update(PNG_BYTES).digest("hex");
    const transfers = new Map<string, Buffer>([["bdl_big_mp4_1", bigMp4]]);
    let chunkCalls = 0;

    await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-dl",
      keyPair: nodeKeys,
      onRpc: async (method, params) => {
        if (method === "browser.acquire") {
          return {
            lease: {
              leaseId: "lease_dl_1",
              profileId: String(params.profileId ?? "default"),
              sessionId: String(params.sessionId ?? "sess_pending"),
              tabIndex: 0,
              url: String(params.initialUrl ?? "http://127.0.0.1/"),
              createdAt: Date.now(),
            },
            initialSnapshot: "- link \"Download\" [ref=e1]",
          };
        }
        if (method === "browser.action" && params.action === "download") {
          if (params.target === "#png") {
            return {
              leaseId: "lease_dl_1",
              action: "download",
              ok: true,
              output: "Downloaded pixel.png",
              download: {
                suggestedFilename: "pixel.png",
                mimeType: "image/png",
                byteSize: PNG_BYTES.byteLength,
                sha256: pngSha,
                ...(typeof params.savePath === "string" ? { localPath: params.savePath } : {}),
                inlineBase64: PNG_BYTES.toString("base64"),
              },
            };
          }
          if (params.target === "#big-mp4") {
            return {
              leaseId: "lease_dl_1",
              action: "download",
              ok: true,
              output: "Downloaded render.mp4",
              download: {
                suggestedFilename: "render.mp4",
                mimeType: "video/mp4",
                byteSize: bigMp4.byteLength,
                sha256: bigMp4Sha,
                transferId: "bdl_big_mp4_1",
              },
            };
          }
          if (params.target === "#sensitive") {
            throw new Error("DOWNLOAD_SENSITIVE_PATH: cannot write inside .ssh");
          }
          if (params.target === "#too-large") {
            throw new Error("DOWNLOAD_FILE_TOO_LARGE: exceeds maxBytes limit");
          }
        }
        if (method === "browser.download_read_chunk") {
          chunkCalls += 1;
          const id = String(params.transferId);
          const buf = transfers.get(id);
          if (!buf) throw new Error("DOWNLOAD_TRANSFER_NOT_FOUND");
          const offset = Number(params.offset);
          const length = Number(params.length);
          const slice = buf.subarray(offset, Math.min(buf.byteLength, offset + length));
          const eof = offset + slice.byteLength >= buf.byteLength;
          if (eof) transfers.delete(id);
          return {
            transferId: id,
            offset,
            length: slice.byteLength,
            totalBytes: buf.byteLength,
            eof,
            chunkBase64: slice.toString("base64"),
          };
        }
        if (method === "browser.download_cleanup") {
          const cleaned = transfers.delete(String(params.transferId));
          return { cleaned };
        }
        if (method === "browser.flow_run") {
          return {
            status: "completed",
            slug: "dl-flow",
            version: 1,
            stepsExecuted: 2,
            outputs: {
              reportFile: {
                __nousDownloadPayload: true,
                suggestedFilename: "pixel.png",
                mimeType: "image/png",
                byteSize: PNG_BYTES.byteLength,
                sha256: pngSha,
                inlineBase64: PNG_BYTES.toString("base64"),
              },
            },
            assertionsPassed: 0,
            stateSummary: { opsExecuted: 2, hotChannelOps: 2, cliFallbackOps: 0, durationMs: 12 },
          };
        }
        return { ok: true };
      },
    });

    const bot = hub.orchestrator.createBot({
      name: "dl-bot",
      defaultNodeId: "node-dl",
      defaultProvider: "mock-acp",
      defaultModel: "mock-1",
      homeDir: join(dir, "bot-home"),
      permissionMode: "full_access",
      permissionPolicy: "L1",
    });
    const session = hub.orchestrator.createSession({
      botId: bot.id,
      title: "Download Test Session",
    });

    const callMcp = async (
      sessionId: string,
      name: string,
      args: Record<string, unknown>,
    ): Promise<{
      isError: boolean;
      content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
      data?: unknown;
    }> => {
      const token = hub.tools.signSessionToken(sessionId);
      const res = await fetch(`${info.baseUrl}/mcp/v1/sessions/${encodeURIComponent(sessionId)}`, {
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
        result: {
          isError: boolean;
          content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
        };
      };
      const text = body.result.content[0]?.text ?? "";
      let data: unknown;
      try {
        data = JSON.parse(text);
      } catch {
        data = undefined;
      }
      return { isError: body.result.isError, content: body.result.content, data };
    };

    const headers = {
      authorization: "Bearer test-hub-token",
      "content-type": "application/json",
    };

    // 1. Open lease via real MCP HTTP JSON-RPC
    const openRes = await callMcp(session.id, "nous_browser_open", {
      profileId: "work",
      url: "http://127.0.0.1/",
    });
    expect(openRes.isError).toBe(false);
    expect((openRes.data as { leaseId?: string }).leaseId).toBe("lease_dl_1");

    // 2. Small PNG download via MCP -> compact ArtifactRef (zero inlineBase64 in JSON) + native MCP image block
    const pngMcp = await callMcp(session.id, "nous_browser_act", {
      leaseId: "lease_dl_1",
      action: "download",
      target: "#png",
    });
    expect(pngMcp.isError).toBe(false);
    const imgBlocks = pngMcp.content.filter((c) => c.type === "image");
    expect(imgBlocks).toHaveLength(1);
    expect(imgBlocks[0]?.mimeType).toBe("image/png");
    expect(imgBlocks[0]?.data).toBe(PNG_BYTES.toString("base64"));
    const pngJson = pngMcp.data as Record<string, unknown>;
    expect(JSON.stringify(pngJson)).not.toContain("inlineBase64");
    const pngRef = ArtifactRefSchema.parse(pngJson.artifact);
    expect(pngRef.mime).toBe("image/png");
    expect(pngRef.filename).toBe("pixel.png");

    const pngHttp = await fetch(pngRef.downloadUrl!);
    expect(pngHttp.status).toBe(200);
    expect(pngHttp.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await pngHttp.arrayBuffer()).equals(PNG_BYTES)).toBe(true);

    // 3. Large 17 MiB MP4 download via REST -> chunked RPC transfer (zero 16 MiB WS blowup!) + Range 206 playback
    const mp4HttpRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-dl/browser/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        leaseId: "lease_dl_1",
        action: "download",
        target: "#big-mp4",
        timeoutMs: 120_000,
      }),
    });
    expect(mp4HttpRes.status).toBe(200);
    const mp4Json = (await mp4HttpRes.json()) as {
      ok: boolean;
      artifact: { artifactId: string; mime: string; byteSize: number; sha256: string; downloadUrl: string };
      downloadUrl: string;
      download: { suggestedFilename: string; mimeType: string; byteSize: number; sha256: string };
    };
    expect(mp4Json.ok).toBe(true);
    expect(chunkCalls).toBeGreaterThanOrEqual(9); // 17 MiB / 2 MiB chunks
    expect(transfers.has("bdl_big_mp4_1")).toBe(false); // cleaned up on eof
    expect(mp4Json.artifact.mime).toBe("video/mp4");
    expect(mp4Json.artifact.byteSize).toBe(bigMp4.byteLength);
    expect(mp4Json.artifact.sha256).toBe(bigMp4Sha);
    expect(JSON.stringify(mp4Json)).not.toContain("transferId");

    // Verify Range: bytes=0-1023 returns 206 Partial Content with video/mp4
    const rangeRes = await fetch(mp4Json.downloadUrl, {
      headers: { range: "bytes=0-1023" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("content-type")).toBe("video/mp4");
    expect(rangeRes.headers.get("content-range")).toBe(`bytes 0-1023/${bigMp4.byteLength}`);
    const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
    expect(rangeBuf.byteLength).toBe(1024);
    expect(rangeBuf.equals(bigMp4.subarray(0, 1024))).toBe(true);

    // 4. Error HTTP statuses for DOWNLOAD_SENSITIVE_PATH (403) and DOWNLOAD_FILE_TOO_LARGE (413)
    const sensRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-dl/browser/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({ leaseId: "lease_dl_1", action: "download", target: "#sensitive" }),
    });
    expect(sensRes.status).toBe(403);
    expect(((await sensRes.json()) as { error: string }).error).toBe("DOWNLOAD_SENSITIVE_PATH");

    const bigErrRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-dl/browser/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({ leaseId: "lease_dl_1", action: "download", target: "#too-large" }),
    });
    expect(bigErrRes.status).toBe(413);
    expect(((await bigErrRes.json()) as { error: string }).error).toBe("DOWNLOAD_FILE_TOO_LARGE");

    // 5. BrowserFlow save + run materializes download payload inside outputs.reportFile
    const saveFlowRes = await fetch(`${info.baseUrl}/api/v1/browser/flows`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        flow: {
          slug: "dl-flow",
          name: "Download Flow",
          allowedDomains: ["127.0.0.1"],
          steps: [{ id: "dl", op: "download", locators: ["#png"], saveAs: "reportFile" }],
        },
      }),
    });
    expect(saveFlowRes.status).toBe(200);

    const runFlowRes = await fetch(`${info.baseUrl}/api/v1/browser/flows/dl-flow/run`, {
      method: "POST",
      headers,
      body: JSON.stringify({ leaseId: "lease_dl_1" }),
    });
    expect(runFlowRes.status).toBe(200);
    const flowJson = (await runFlowRes.json()) as {
      status: string;
      outputs: { reportFile: { artifact?: { artifactId: string; downloadUrl: string }; inlineBase64?: string } };
    };
    expect(flowJson.status).toBe("completed");
    expect(flowJson.outputs.reportFile.inlineBase64).toBeUndefined();
    expect(flowJson.outputs.reportFile.artifact?.artifactId).toMatch(/^art_/);
    const flowArtRes = await fetch(flowJson.outputs.reportFile.artifact!.downloadUrl);
    expect(flowArtRes.status).toBe(200);
    expect(flowArtRes.headers.get("content-type")).toBe("image/png");

    // 6. Strict `ask` mode escalates `download` WITH `savePath` to L2 approval while artifact-only `download` stays L1
    const dlApprovals: Array<{ approvalId: string; summary: string }> = [];
    const unsubApproval = hub.eventBus.onDurable((evt) => {
      if (evt.kind === "approval_req") {
        const p = evt.payload as { approvalId?: string; summary?: string };
        if (p.approvalId) {
          dlApprovals.push({ approvalId: p.approvalId, summary: p.summary ?? "" });
        }
      }
    });
    cleanups.push(() => unsubApproval());

    hub.orchestrator.updateSession(session.id, { permissionMode: "ask" });
    const askArtifactOnly = await callMcp(session.id, "nous_browser_act", {
      leaseId: "lease_dl_1",
      action: "download",
      target: "#png",
    });
    expect(askArtifactOnly.isError).toBe(false);
    expect(dlApprovals).toHaveLength(0);

    const askSavePromise = callMcp(session.id, "nous_browser_act", {
      leaseId: "lease_dl_1",
      action: "download",
      target: "#png",
      savePath: join(dir, "approved-pixel.png"),
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(dlApprovals).toHaveLength(1);
    expect(dlApprovals[0]!.summary).toContain("Save browser download to local path:");
    hub.orchestrator.resolveApproval({
      approvalId: dlApprovals[0]!.approvalId,
      sessionId: session.id,
      decision: "allow_once",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    const askSaveRes = await askSavePromise;
    expect(askSaveRes.isError).toBe(false);
    expect((askSaveRes.data as { download?: { localPath?: string } }).download?.localPath).toBe(
      join(dir, "approved-pixel.png"),
    );
  }, 30_000);
});
