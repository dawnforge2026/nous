import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import {
  BROWSER_DOWNLOAD_INLINE_MAX_BYTES,
  BrowserBridge,
  BrowserCdpHotChannelPool,
  detectBrowserDownloadMimeType,
  sanitizeBrowserDownloadFilename,
} from "./index.js";

// Valid minimal 1x1 PNG
const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6z8AAAAASUVORK5CYII=",
  "base64",
);

// Valid ISO BMFF MP4 header (`ftypisom`) + payload
function makeSyntheticMp4(sizeBytes: number): Buffer {
  const buf = Buffer.alloc(Math.max(32, sizeBytes), 0x41);
  // Box size = 20, type = 'ftyp', major = 'isom', minor = 512, compat = 'isom'
  buf.writeUInt32BE(20, 0);
  buf.write("ftypisom", 4, "ascii");
  buf.writeUInt32BE(0x00000200, 12);
  buf.write("isom", 16, "ascii");
  return buf;
}

describe("Browser download utilities (sanitization & magic-byte MIME detection)", () => {
  it("sanitizes path traversal, Windows paths, NUL/control chars, hidden dotfiles, flags, and reserved device names", () => {
    expect(sanitizeBrowserDownloadFilename("../../etc/passwd")).toBe("passwd");
    expect(sanitizeBrowserDownloadFilename("C:\\Windows\\System32\\evil.exe")).toBe("evil.exe");
    expect(sanitizeBrowserDownloadFilename("foo/bar/../../report.csv")).toBe("report.csv");
    expect(sanitizeBrowserDownloadFilename("bad\0name\r\n.png")).toBe("badname.png");
    expect(sanitizeBrowserDownloadFilename(".env")).toBe("env");
    expect(sanitizeBrowserDownloadFilename("--flag-name.mp4")).toBe("flag-name.mp4");
    expect(sanitizeBrowserDownloadFilename("CON.txt")).toBe("file_CON.txt");
    expect(sanitizeBrowserDownloadFilename("NUL")).toBe("file_NUL");
    expect(sanitizeBrowserDownloadFilename("../../../")).toBe("download.bin");
    expect(sanitizeBrowserDownloadFilename("")).toBe("download.bin");
    const longName = `${"a".repeat(200)}.mp4`;
    const truncated = sanitizeBrowserDownloadFilename(longName);
    expect(truncated.length).toBeLessThanOrEqual(128);
    expect(truncated.endsWith(".mp4")).toBe(true);
  });

  it("detects accurate MIME types from magic bytes with extension fallback", () => {
    expect(detectBrowserDownloadMimeType(PNG_BYTES, "opaque.bin")).toBe("image/png");
    expect(detectBrowserDownloadMimeType(makeSyntheticMp4(64), "blob-no-ext")).toBe("video/mp4");

    const movBuf = Buffer.alloc(24);
    movBuf.write("ftypqt  ", 4, "ascii");
    expect(detectBrowserDownloadMimeType(movBuf, "clip.bin")).toBe("video/quicktime");

    const webmBuf = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from("...webm...")]);
    expect(detectBrowserDownloadMimeType(webmBuf, "clip.bin")).toBe("video/webm");

    expect(detectBrowserDownloadMimeType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), "img.bin")).toBe(
      "image/jpeg",
    );
    expect(detectBrowserDownloadMimeType(Buffer.from("RIFF1234WEBP"), "img.bin")).toBe("image/webp");
    expect(detectBrowserDownloadMimeType(Buffer.from("%PDF-1.7\n"), "doc.bin")).toBe(
      "application/pdf",
    );
    expect(detectBrowserDownloadMimeType(Buffer.from([0x50, 0x4b, 0x03, 0x04]), "archive.bin")).toBe(
      "application/zip",
    );
    expect(detectBrowserDownloadMimeType(Buffer.from([0x50, 0x4b, 0x03, 0x04]), "sheet.xlsx")).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    expect(detectBrowserDownloadMimeType(Buffer.from("a,b,c\n1,2,3\n"), "export.csv")).toBe(
      "text/csv",
    );
    expect(detectBrowserDownloadMimeType(Buffer.from('{"ok":true}'), "data.json")).toBe(
      "application/json",
    );
  });
});

describe("BrowserCdpHotChannelPool.captureDownload (mock CDP events & filesystem fallback)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    return dir;
  }

  async function startMockCdpServer(
    onCommand: (
      msg: { id: number; method: string; params?: Record<string, unknown>; sessionId?: string },
      send: (payload: Record<string, unknown>) => void,
    ) => void,
  ): Promise<{ wsUrl: string }> {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          for (const client of wss.clients) client.terminate();
          wss.close(() => resolve());
        }),
    );
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const port = (wss.address() as AddressInfo).port;
    wss.on("connection", (ws) => {
      const send = (payload: Record<string, unknown>) => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(payload));
      };
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf-8")) as {
          id: number;
          method: string;
          params?: Record<string, unknown>;
          sessionId?: string;
        };
        onCommand(msg, send);
      });
    });
    return { wsUrl: `ws://127.0.0.1:${port}/devtools/browser/mock` };
  }

  it("captures CDP downloadWillBegin + downloadProgress(completed), enforces maxBytes & canceled, and falls back to filesystem stabilization", async () => {
    const dlDir = makeTempDir("nous-cdp-dl-test-");
    let downloadPathConfigured = "";
    let canceledGuids: string[] = [];
    let emitEvents: ((payload: Record<string, unknown>) => void) | null = null;

    const { wsUrl } = await startMockCdpServer((msg, send) => {
      emitEvents = send;
      if (msg.method === "Browser.setDownloadBehavior") {
        downloadPathConfigured = String(msg.params?.downloadPath ?? "");
        send({ id: msg.id, result: {} });
        return;
      }
      if (msg.method === "Browser.cancelDownload") {
        canceledGuids.push(String(msg.params?.guid ?? ""));
        send({ id: msg.id, result: {} });
        return;
      }
      send({ id: msg.id, result: {} });
    });

    const pool = new BrowserCdpHotChannelPool();
    cleanups.push(() => pool.dispose());
    const conn = await pool.getOrConnect("mock-sess", wsUrl);

    // 1. Standard CDP event flow (`allowAndName` writes `<guid>` file)
    const captured1 = await pool.captureDownload(conn, {
      downloadPath: dlDir,
      maxBytes: 1024 * 1024,
      timeoutMs: 5_000,
      trigger: async () => {
        const guid = "guid-png-1";
        writeFileSync(join(dlDir, guid), PNG_BYTES);
        emitEvents?.({
          method: "Browser.downloadWillBegin",
          params: { guid, url: "http://127.0.0.1/img.png", suggestedFilename: "../../evil/pic.png" },
        });
        emitEvents?.({
          method: "Browser.downloadProgress",
          params: { guid, totalBytes: PNG_BYTES.byteLength, receivedBytes: PNG_BYTES.byteLength, state: "completed" },
        });
      },
    });
    expect(downloadPathConfigured).toBe(dlDir);
    expect(captured1.suggestedFilename).toBe("pic.png");
    expect(captured1.byteSize).toBe(PNG_BYTES.byteLength);
    expect(captured1.usedFilesystemFallback).toBe(false);
    rmSync(captured1.filePath, { force: true });

    // 2. maxBytes overflow mid-progress triggers cancelDownload & rejects with DOWNLOAD_FILE_TOO_LARGE
    await expect(
      pool.captureDownload(conn, {
        downloadPath: dlDir,
        maxBytes: 100,
        timeoutMs: 5_000,
        trigger: async () => {
          const guid = "guid-big-2";
          emitEvents?.({
            method: "Browser.downloadWillBegin",
            params: { guid, url: "http://127.0.0.1/big.mp4", suggestedFilename: "big.mp4" },
          });
          emitEvents?.({
            method: "Browser.downloadProgress",
            params: { guid, totalBytes: 500, receivedBytes: 250, state: "inProgress" },
          });
        },
      }),
    ).rejects.toThrow(/DOWNLOAD_FILE_TOO_LARGE/);
    await new Promise((r) => setTimeout(r, 20));
    expect(canceledGuids).toContain("guid-big-2");

    // 3. Filesystem stabilization fallback when attached target omits CDP progress events
    const capturedFallback = await pool.captureDownload(conn, {
      downloadPath: dlDir,
      maxBytes: 1024 * 1024,
      timeoutMs: 5_000,
      trigger: async () => {
        const crPath = join(dlDir, "report.csv.crdownload");
        writeFileSync(crPath, "col1,col2\n", "utf-8");
        setTimeout(() => {
          rmSync(crPath, { force: true });
          writeFileSync(join(dlDir, "report.csv"), "col1,col2\n1,2\n", "utf-8");
        }, 80);
      },
    });
    expect(capturedFallback.usedFilesystemFallback).toBe(true);
    expect(capturedFallback.suggestedFilename).toBe("report.csv");
    expect(capturedFallback.byteSize).toBe(Buffer.byteLength("col1,col2\n1,2\n"));
    rmSync(capturedFallback.filePath, { force: true });

    // 4. checkDownloadUrl blocks disallowed domains while allowing blob: / data:
    await expect(
      pool.captureDownload(conn, {
        downloadPath: dlDir,
        maxBytes: 1024 * 1024,
        timeoutMs: 5_000,
        checkDownloadUrl: (u) => {
          if (u.includes("evil.example")) {
            throw new Error("BROWSER_DOMAIN_BLOCKED: disallowed download domain");
          }
        },
        trigger: async () => {
          emitEvents?.({
            method: "Browser.downloadWillBegin",
            params: { guid: "guid-evil-3", url: "https://evil.example/a.bin", suggestedFilename: "a.bin" },
          });
        },
      }),
    ).rejects.toThrow(/BROWSER_DOMAIN_BLOCKED/);
  });
});

describe("BrowserBridge controlled download & BrowserFlow upload/download (live Chromium)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return dir;
  }

  async function startFixtureServer(largeMp4Buf: Buffer): Promise<{ baseUrl: string }> {
    let lastUploadedBody = "";
    const server: Server = createServer((req, res) => {
      const url = req.url ?? "/";
      if (url === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
<html>
<body>
  <a id="dl-png" href="/files/sample.png" download="pixel.png">Download PNG</a>
  <a id="dl-mp4" href="/files/large.mp4">Download Large MP4</a>
  <a id="dl-traversal" href="/files/traversal.csv">Download Traversal CSV</a>
  <button id="dl-delayed" onclick="setTimeout(() => { const a = document.createElement('a'); a.href='/files/delayed.csv'; a.download='delayed.csv'; document.body.appendChild(a); a.click(); }, 180)">Delayed Download</button>
  <form id="upload-form">
    <input id="file-input" type="file" />
    <div id="upload-status">none</div>
  </form>
  <script>
    document.getElementById('file-input').addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      document.getElementById('upload-status').textContent = f ? ('uploaded:' + f.name) : 'none';
    });
  </script>
</body>
</html>`);
        return;
      }
      if (url === "/files/sample.png") {
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-disposition": 'attachment; filename="pixel.png"',
        });
        res.end(PNG_BYTES);
        return;
      }
      if (url === "/files/large.mp4") {
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-disposition": 'attachment; filename="render.mp4"',
          "content-length": String(largeMp4Buf.byteLength),
        });
        res.end(largeMp4Buf);
        return;
      }
      if (url === "/files/traversal.csv") {
        res.writeHead(200, {
          "content-type": "text/csv",
          "content-disposition": 'attachment; filename="../../etc/quarterly.csv"',
        });
        res.end("quarter,value\nQ1,42\n");
        return;
      }
      if (url === "/files/delayed.csv") {
        res.writeHead(200, {
          "content-type": "text/csv",
          "content-disposition": 'attachment; filename="delayed.csv"',
        });
        res.end("status\nok\n");
        return;
      }
      if (url === "/upload-echo" && req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          lastUploadedBody = Buffer.concat(chunks).toString("utf-8");
          res.writeHead(200, { "content-type": "text/plain" });
          res.end(lastUploadedBody);
        });
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        }),
    );
    const port = (server.address() as AddressInfo).port;
    return { baseUrl: `http://127.0.0.1:${port}` };
  }

  it("captures PNG, >2MiB chunked MP4, omit-target delayed CSV, traversal sanitization, and BrowserFlow upload+download against real Chrome", async () => {
    const profilesDir = makeTempDir("nous-dl-profiles-");
    const scratchDir = makeTempDir("nous-dl-scratch-");
    const bridge = new BrowserBridge({ profilesDir });
    cleanups.push(() => bridge.dispose());

    if (!bridge.isAvailable) {
      return;
    }

    const largeMp4 = makeSyntheticMp4(BROWSER_DOWNLOAD_INLINE_MAX_BYTES + 256 * 1024); // ~2.25 MiB -> triggers chunked transferId
    const expectedMp4Sha = createHash("sha256").update(largeMp4).digest("hex");
    const expectedPngSha = createHash("sha256").update(PNG_BYTES).digest("hex");
    const { baseUrl } = await startFixtureServer(largeMp4);

    const acquired = await bridge.acquireTabLease({
      profileId: "dl-live",
      sessionId: "sess-dl-live",
      initialUrl: `${baseUrl}/`,
      allowedDomains: ["127.0.0.1"],
    });
    const leaseId = acquired.leaseId;

    // 1. Target-triggered PNG download + local savePath
    const savedPngPath = join(scratchDir, "saved-pixel.png");
    const pngRes = await bridge.executeAction({
      leaseId,
      action: "download",
      target: "#dl-png",
      savePath: savedPngPath,
      timeoutMs: 20_000,
    });
    expect(pngRes.ok).toBe(true);
    expect(pngRes.download?.suggestedFilename).toBe("pixel.png");
    expect(pngRes.download?.mimeType).toBe("image/png");
    expect(pngRes.download?.byteSize).toBe(PNG_BYTES.byteLength);
    expect(pngRes.download?.sha256).toBe(expectedPngSha);
    expect(pngRes.download?.localPath).toBe(savedPngPath);
    expect(pngRes.download?.inlineBase64).toBe(PNG_BYTES.toString("base64"));
    expect(pngRes.download?.transferId).toBeUndefined();
    expect(readFileSync(savedPngPath).equals(PNG_BYTES)).toBe(true);

    // 2. Large (>2 MiB) MP4 download -> uses chunked transferId (zero inlineBase64!)
    const mp4Res = await bridge.executeAction({
      leaseId,
      action: "download",
      target: "#dl-mp4",
      timeoutMs: 30_000,
    });
    expect(mp4Res.download?.suggestedFilename).toBe("render.mp4");
    expect(mp4Res.download?.mimeType).toBe("video/mp4");
    expect(mp4Res.download?.byteSize).toBe(largeMp4.byteLength);
    expect(mp4Res.download?.sha256).toBe(expectedMp4Sha);
    expect(mp4Res.download?.inlineBase64).toBeUndefined();
    expect(mp4Res.download?.transferId).toMatch(/^bdl_/);

    // Stream chunks and verify automatic cleanup after eof
    const transferId = mp4Res.download!.transferId!;
    const assembled: Buffer[] = [];
    let offset = 0;
    let eof = false;
    while (!eof) {
      const chunk = bridge.readDownloadTransferChunk({
        transferId,
        offset,
        length: 512 * 1024,
      });
      const buf = Buffer.from(chunk.chunkBase64, "base64");
      assembled.push(buf);
      offset += buf.byteLength;
      eof = chunk.eof;
    }
    const reassembled = Buffer.concat(assembled);
    expect(reassembled.byteLength).toBe(largeMp4.byteLength);
    expect(createHash("sha256").update(reassembled).digest("hex")).toBe(expectedMp4Sha);
    // Transfer handle was cleaned up on eof
    expect(bridge.cleanupDownloadTransfer(transferId).cleaned).toBe(false);

    // 3. Omit-target wait after triggering a delayed download via normal click
    await bridge.executeAction({
      leaseId,
      action: "click",
      target: "#dl-delayed",
      observe: false,
    });
    const delayedRes = await bridge.executeAction({
      leaseId,
      action: "download",
      timeoutMs: 15_000,
    });
    expect(delayedRes.download?.suggestedFilename).toBe("delayed.csv");
    expect(delayedRes.download?.mimeType).toBe("text/csv");
    expect(Buffer.from(delayedRes.download!.inlineBase64!, "base64").toString("utf-8")).toBe(
      "status\nok\n",
    );

    // 4. Path traversal filename in Content-Disposition is sanitized (no /, \, or ..)
    const travRes = await bridge.executeAction({
      leaseId,
      action: "download",
      target: "#dl-traversal",
      timeoutMs: 15_000,
    });
    expect(travRes.download?.suggestedFilename).not.toContain("..");
    expect(travRes.download?.suggestedFilename).not.toMatch(/[\\/]/);
    expect(travRes.download?.suggestedFilename).toMatch(/quarterly\.csv$/);
    expect(travRes.download?.mimeType).toBe("text/csv");

    // 5. BrowserFlow executing upload + download + saveAs
    const uploadFixture = join(scratchDir, "flow-upload.txt");
    writeFileSync(uploadFixture, "hello from flow", "utf-8");
    const flowRes = await bridge.runFlow({
      leaseId,
      flow: {
        slug: "upload-and-download",
        name: "Upload and Download Flow",
        description: "Tests controlled upload and download steps in BrowserFlow",
        version: 1,
        allowedDomains: ["127.0.0.1"],
        inputs: [{ key: "uploadFile", label: "Upload File", type: "string", required: true }],
        steps: [
          {
            id: "step-upload",
            op: "upload",
            locators: ["#file-input"],
            files: ["{{inputs.uploadFile}}"],
          },
          {
            id: "step-check-upload",
            op: "text",
            locators: ["#upload-status"],
            saveAs: "uploadStatus",
          },
          {
            id: "step-download",
            op: "download",
            locators: ["#dl-png"],
            saveAs: "capturedPng",
          },
        ],
        assertions: [
          { type: "text_contains", locators: ["#upload-status"], value: "uploaded:flow-upload.txt" },
        ],
        tags: [],
        selfHealCount: 0,
      },
      inputs: { uploadFile: uploadFixture },
      timeoutMs: 30_000,
    });

    expect(flowRes.status).toBe("completed");
    expect(flowRes.outputs.uploadStatus).toBe("uploaded:flow-upload.txt");
    const capturedFlowDl = flowRes.outputs.capturedPng as {
      suggestedFilename?: string;
      mimeType?: string;
      sha256?: string;
    };
    expect(capturedFlowDl?.suggestedFilename).toBe("pixel.png");
    expect(capturedFlowDl?.mimeType).toBe("image/png");
    expect(capturedFlowDl?.sha256).toBe(expectedPngSha);

    // 6. Release lease cleanly removes isolated temp download dir
    const released = await bridge.releaseTabLease(leaseId, true);
    expect(released).toBe(true);
    expect(existsSync(savedPngPath)).toBe(true);
  }, 60_000);
});
