import { createServer, type Server, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  compactMobileScreenshotBuffer,
  DEFAULT_WDA_SNAPSHOT_MAX_DEPTH,
  deriveWdaMjpegUrl,
  WdaHttpClient,
  WdaMjpegFrameClient,
} from "../mobile-hot-driver.js";

function makeMinimalJpeg(width: number, height: number, fillByte = 0x33): Buffer {
  const buf = Buffer.alloc(24, fillByte);
  buf[0] = 0xff;
  buf[1] = 0xd8; // SOI
  buf[2] = 0xff;
  buf[3] = 0xc0; // SOF0
  buf.writeUInt16BE(17, 4);
  buf[6] = 8;
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[buf.length - 2] = 0xff;
  buf[buf.length - 1] = 0xd9; // EOI
  return buf;
}

describe("WdaMjpegFrameClient & WdaHttpClient Wave 3 Enhancements", () => {
  const servers: Server[] = [];
  const activeClients: Array<{ disconnect?: () => void; dispose?: () => void }> = [];

  afterEach(async () => {
    for (const client of activeClients.splice(0)) {
      client.disconnect?.();
      client.dispose?.();
    }
    for (const srv of servers.splice(0)) {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  async function startMjpegServer(
    onStream: (res: ServerResponse) => void,
  ): Promise<{ url: string; getConnections: () => number; getClosed: () => number }> {
    let connections = 0;
    let closed = 0;
    const server = createServer((_req, res) => {
      connections += 1;
      res.on("close", () => {
        closed += 1;
      });
      onStream(res);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind MJPEG mock");
    return {
      url: `http://127.0.0.1:${addr.port}`,
      getConnections: () => connections,
      getClosed: () => closed,
    };
  }

  async function startWdaMock(
    handler: (
      req: { method: string; url: string; body: Record<string, unknown> },
      reply: (status: number, payload: unknown) => void,
    ) => void,
  ): Promise<string> {
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => {
        raw += c;
      });
      req.on("end", () => {
        let body: Record<string, unknown> = {};
        if (raw.trim()) {
          try {
            body = JSON.parse(raw) as Record<string, unknown>;
          } catch {
            body = {};
          }
        }
        handler(
          { method: req.method ?? "GET", url: req.url ?? "/", body },
          (status, payload) => {
            res.writeHead(status, { "content-type": "application/json" });
            res.end(JSON.stringify(payload));
          },
        );
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind WDA mock");
    return `http://127.0.0.1:${addr.port}`;
  }

  it("derives default loopback MJPEG URL (:8100 -> :9100) and blocks non-loopback hosts", () => {
    expect(deriveWdaMjpegUrl("http://127.0.0.1:8100")).toBe("http://127.0.0.1:9100");
    expect(deriveWdaMjpegUrl("http://localhost:8105")).toBe("http://localhost:9105");
    expect(deriveWdaMjpegUrl("http://[::1]:8100")).toBe("http://[::1]:9100");

    expect(() => deriveWdaMjpegUrl("http://192.168.1.50:8100")).toThrow(
      /INSECURE_DRIVER_URL_BLOCKED/,
    );
    expect(() => new WdaMjpegFrameClient({ mjpegUrl: "http://10.0.0.2:9100" })).toThrow(
      /INSECURE_DRIVER_URL_BLOCKED/,
    );
    expect(() => new WdaMjpegFrameClient({ mjpegUrl: "http://user:pass@127.0.0.1:9100" })).toThrow(
      /INSECURE_DRIVER_URL_BLOCKED/,
    );
  });

  it("extracts multipart JPEG frames across fragmented chunks, serves hot cache hits, and auto-disconnects after idle TTL", async () => {
    const frame1 = makeMinimalJpeg(390, 844, 0x11);
    const frame2 = makeMinimalJpeg(390, 844, 0x22);
    const boundary = "BoundaryString";

    const mock = await startMjpegServer((res) => {
      res.writeHead(200, {
        "content-type": `multipart/x-mixed-replace; boundary=${boundary}`,
        "cache-control": "no-cache",
      });
      const part1Header = Buffer.from(
        `--${boundary}\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame1.byteLength}\r\n\r\n`,
        "ascii",
      );
      // Fragment frame1 across two writes to test incremental parsing
      res.write(Buffer.concat([part1Header, frame1.subarray(0, 10)]));
      setTimeout(() => {
        if (!res.destroyed) {
          res.write(Buffer.concat([frame1.subarray(10), Buffer.from("\r\n", "ascii")]));
        }
      }, 15);
      setTimeout(() => {
        if (!res.destroyed) {
          const part2Header = Buffer.from(
            `--${boundary}\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame2.byteLength}\r\n\r\n`,
            "ascii",
          );
          res.write(Buffer.concat([part2Header, frame2, Buffer.from("\r\n", "ascii")]));
        }
      }, 55);
    });

    let nowMs = 1_000;
    const client = new WdaMjpegFrameClient({
      mjpegUrl: mock.url,
      idleTtlMs: 120,
      maxCachedFrameAgeMs: 100,
      now: () => nowMs,
    });
    activeClients.push(client);

    const got1 = await client.getLatestFrame({ timeoutMs: 1_000 });
    expect(got1.equals(frame1)).toBe(true);
    expect(client.isConnected()).toBe(true);
    expect(mock.getConnections()).toBe(1);

    // Within maxCachedFrameAgeMs -> returns immediately without reconnecting
    nowMs += 20;
    const cached = await client.getLatestFrame({ timeoutMs: 500 });
    expect(cached.equals(frame1)).toBe(true);
    expect(mock.getConnections()).toBe(1);

    // Wait for frame2 to arrive and advance clock past cache age
    await new Promise((r) => setTimeout(r, 70));
    const got2 = await client.getLatestFrame({ timeoutMs: 500 });
    expect(got2.equals(frame2)).toBe(true);

    // Wait past idleTtlMs -> stream auto-disconnects
    await new Promise((r) => setTimeout(r, 180));
    expect(client.isConnected()).toBe(false);
    expect(mock.getClosed()).toBe(1);
  });

  it("prefers MJPEG in WdaHttpClient.screenshot() and falls back seamlessly to GET /screenshot on timeout or error", async () => {
    const mjpegFrame = makeMinimalJpeg(402, 874, 0x55);
    const httpPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    let mjpegMode: "ok" | "error" | "hang" = "ok";
    let httpScreenshotCalls = 0;

    const mjpegSrv = await startMjpegServer((res) => {
      if (mjpegMode === "error") {
        res.writeHead(503);
        res.end("unavailable");
        return;
      }
      res.writeHead(200, {
        "content-type": "multipart/x-mixed-replace; boundary=frame",
      });
      if (mjpegMode === "hang") {
        return; // Intentionally never emit a frame
      }
      res.write(
        Buffer.concat([
          Buffer.from("--frame\r\nContent-Type: image/jpeg\r\n\r\n", "ascii"),
          mjpegFrame,
          Buffer.from("\r\n--frame\r\n", "ascii"),
        ]),
      );
    });

    const wdaBaseUrl = await startWdaMock((req, reply) => {
      if (req.url === "/screenshot") {
        httpScreenshotCalls += 1;
        reply(200, { value: httpPng.toString("base64") });
        return;
      }
      reply(200, { value: null });
    });

    const wda = new WdaHttpClient({
      baseUrl: wdaBaseUrl,
      mjpegUrl: mjpegSrv.url,
      mjpegTimeoutMs: 120,
    });
    activeClients.push(wda);

    // 1. MJPEG fast path succeeds without hitting GET /screenshot
    const fast = await wda.screenshotBuffer();
    expect(fast.source).toBe("mjpeg");
    expect(fast.mimeType).toBe("image/jpeg");
    expect(fast.data.equals(mjpegFrame)).toBe(true);
    expect(httpScreenshotCalls).toBe(0);

    // Verify compactMobileScreenshotBuffer sniffs JPEG magic even when nominal mime is image/png
    const compacted = await compactMobileScreenshotBuffer(fast.data, "image/png", {
      format: "jpeg",
      inlineImage: true,
    });
    expect(compacted.mimeType).toBe("image/jpeg");
    expect(compacted.rawImageSizePx).toEqual({ width: 402, height: 874 });

    // 2. MJPEG HTTP 503 error -> seamless fallback to GET /screenshot
    wda.getMjpegClient()?.disconnect();
    mjpegMode = "error";
    const fbErr = await wda.screenshotBuffer();
    expect(fbErr.source).toBe("http");
    expect(fbErr.mimeType).toBe("image/png");
    expect(fbErr.data.equals(httpPng)).toBe(true);
    expect(httpScreenshotCalls).toBe(1);

    // 3. MJPEG hang/timeout -> seamless fallback to GET /screenshot
    wda.getMjpegClient()?.disconnect();
    mjpegMode = "hang";
    const fbTimeoutB64 = await wda.screenshot();
    expect(Buffer.from(fbTimeoutB64, "base64").equals(httpPng)).toBe(true);
    expect(httpScreenshotCalls).toBe(2);
  });

  it("caches windowSize on WdaHttpClient, invalidates on orientation/reconnect, and applies snapshotMaxDepth safely", async () => {
    let sessionSeq = 0;
    let currentSize = { width: 393, height: 852 };
    let windowSizeCalls = 0;
    const appliedSettings: Array<Record<string, unknown>> = [];
    let settingsReturns404 = false;

    const baseUrl = await startWdaMock((req, reply) => {
      if (req.method === "POST" && req.url === "/session") {
        sessionSeq += 1;
        return reply(200, { sessionId: `sess-${sessionSeq}`, value: {} });
      }
      if (req.method === "POST" && req.url.endsWith("/appium/settings")) {
        if (settingsReturns404) {
          return reply(404, { value: { error: "unknown command" } });
        }
        appliedSettings.push((req.body.settings as Record<string, unknown>) ?? {});
        return reply(200, { value: null });
      }
      if (req.method === "GET" && req.url.endsWith("/window/size")) {
        windowSizeCalls += 1;
        return reply(200, { value: currentSize });
      }
      if (req.method === "POST" && req.url.endsWith("/orientation")) {
        currentSize = { width: 852, height: 393 };
        return reply(200, { value: null });
      }
      if (req.method === "GET" && req.url === "/source") {
        return reply(200, { value: "<XCUIElementTypeApplication />" });
      }
      return reply(200, { value: null });
    });

    let nowMs = 5_000;
    const wda = new WdaHttpClient({
      baseUrl,
      mjpegUrl: false,
      windowSizeCacheTtlMs: 10_000,
      now: () => nowMs,
    });
    activeClients.push(wda);

    // First windowSize call creates session + applies default snapshotMaxDepth=40 + fetches /window/size
    expect(await wda.windowSize()).toEqual({ width: 393, height: 852 });
    expect(windowSizeCalls).toBe(1);
    expect(appliedSettings).toEqual([{ snapshotMaxDepth: DEFAULT_WDA_SNAPSHOT_MAX_DEPTH }]);

    // Repeated calls within TTL hit cache (zero extra HTTP requests)
    nowMs += 2_000;
    expect(await wda.windowSize()).toEqual({ width: 393, height: 852 });
    expect(windowSizeCalls).toBe(1);

    // Orientation change invalidates cached windowSize
    await wda.setOrientation("LANDSCAPE");
    expect(await wda.windowSize()).toEqual({ width: 852, height: 393 });
    expect(windowSizeCalls).toBe(2);

    // Explicit source() override sends updated snapshotMaxDepth
    await wda.source({ snapshotMaxDepth: 25 });
    expect(appliedSettings).toContainEqual({ snapshotMaxDepth: 25 });

    // TTL expiry triggers refresh
    nowMs += 15_000;
    expect(await wda.windowSize()).toEqual({ width: 852, height: 393 });
    expect(windowSizeCalls).toBe(3);

    // Clear session (reconnect) invalidates cache; 404 on /appium/settings MUST NOT break session creation
    settingsReturns404 = true;
    wda.clearSession();
    expect(await wda.windowSize()).toEqual({ width: 852, height: 393 });
    expect(wda.getCachedSessionId()).toBe("sess-2");
    expect(windowSizeCalls).toBe(4);
  });
});
