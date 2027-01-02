import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "@nous/hub";
import { BrowserBridge } from "@nous/node-runtimes";
import { NodeAgent } from "./index.js";

const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6z8AAAAASUVORK5CYII=",
  "base64",
);

function makeSyntheticMp4(sizeBytes: number): Buffer {
  const buf = Buffer.alloc(Math.max(32, sizeBytes), 0x55);
  buf.writeUInt32BE(20, 0);
  buf.write("ftypisom", 4, "ascii");
  buf.writeUInt32BE(0x00000200, 12);
  buf.write("isom", 16, "ascii");
  return buf;
}

async function waitFor<T>(
  fn: () => T | Promise<T | null | undefined | false> | null | undefined | false,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe("Real-Environment E2E: HubServer <-> NodeAgent (/ws/node 16 MiB cap) <-> Real Chromium browser.download", () => {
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

  it("downloads 17 MiB MP4 over /ws/node without 16 MiB blowup, streams Range 206, runs BrowserFlow upload+download, and enforces security negative cases", async () => {
    const probeBridge = new BrowserBridge();
    if (!probeBridge.isAvailable) {
      return;
    }

    const workDir = makeTempDir("nous-e2e-dl-");
    const allowedDir = join(workDir, "allowed");
    const profilesDir = join(workDir, "browser-profiles");
    mkdirSync(allowedDir, { recursive: true });
    mkdirSync(profilesDir, { recursive: true });

    // 17 MiB MP4 (> 16 MiB /ws/node WS maxPayload!)
    const bigMp4 = makeSyntheticMp4(17 * 1024 * 1024);
    const bigMp4Sha = createHash("sha256").update(bigMp4).digest("hex");
    const pngSha = createHash("sha256").update(PNG_BYTES).digest("hex");

    const server: Server = createServer((req, res) => {
      const url = req.url ?? "/";
      if (url === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
<html><body>
  <a id="dl-png" href="/png" download="sample.png">PNG</a>
  <a id="dl-mp4" href="/mp4">MP4</a>
  <a id="dl-trav" href="/trav">Traversal</a>
  <button id="dl-delay" onclick="setTimeout(()=>{ const a=document.createElement('a'); a.href='/csv'; a.download='delayed.csv'; document.body.appendChild(a); a.click(); }, 150)">Delay</button>
  <input id="file-up" type="file" />
  <span id="up-name">none</span>
  <script>
    document.getElementById('file-up').addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      document.getElementById('up-name').textContent = f ? ('ok:' + f.name) : 'none';
    });
  </script>
</body></html>`);
        return;
      }
      if (url === "/png") {
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-disposition": 'attachment; filename="sample.png"',
        });
        res.end(PNG_BYTES);
        return;
      }
      if (url === "/mp4") {
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-disposition": 'attachment; filename="big-video.mp4"',
          "content-length": String(bigMp4.byteLength),
        });
        res.end(bigMp4);
        return;
      }
      if (url === "/trav") {
        res.writeHead(200, {
          "content-type": "text/csv",
          "content-disposition": 'attachment; filename="../../etc/passwd.csv"',
        });
        res.end("k,v\n1,2\n");
        return;
      }
      if (url === "/csv") {
        res.writeHead(200, {
          "content-type": "text/csv",
          "content-disposition": 'attachment; filename="delayed.csv"',
        });
        res.end("a,b\n3,4\n");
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
    const httpPort = (server.address() as AddressInfo).port;
    const fixtureUrl = `http://127.0.0.1:${httpPort}/`;

    const hub = new HubServer({
      dbPath: join(workDir, "hub.sqlite"),
      artifactDir: join(workDir, "blobs"),
      knowledgeDir: join(workDir, "knowledge"),
      apiToken: "e2e-dl-token",
      host: "127.0.0.1",
      port: 0,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const nodeAgent = new NodeAgent({
      nodeId: "node-e2e-dl",
      name: "node-e2e-dl",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir: join(workDir, "keys"),
      allowedRoots: [allowedDir],
      browserOptions: { profilesDir },
    });
    await nodeAgent.start();
    cleanups.push(() => nodeAgent.stop());

    await waitFor(() => hub.orchestrator.getNode("node-e2e-dl")?.status === "online");

    const headers = {
      authorization: "Bearer e2e-dl-token",
      "content-type": "application/json",
    };

    const preDlDirs = new Set(
      readdirSync(tmpdir()).filter((n) => n.startsWith("nous-browser-dl-")),
    );

    // 1. Acquire lease
    const leaseRes = await fetch(`${hubInfo.baseUrl}/api/v1/nodes/node-e2e-dl/browser/lease`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        profileId: "e2e-dl",
        sessionId: "sess-e2e-dl",
        initialUrl: fixtureUrl,
        allowedDomains: ["127.0.0.1"],
      }),
    });
    expect(leaseRes.status).toBe(201);
    const leaseJson = (await leaseRes.json()) as { lease?: { leaseId: string }; leaseId?: string };
    const leaseId = leaseJson.lease?.leaseId ?? leaseJson.leaseId!;
    expect(leaseId).toBeTruthy();

    // 2. Download 17 MiB MP4 over real /ws/node (16 MiB maxPayload) -> chunked transfer -> Range 206 video/mp4
    const mp4Res = await fetch(`${hubInfo.baseUrl}/api/v1/nodes/node-e2e-dl/browser/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        leaseId,
        action: "download",
        target: "#dl-mp4",
        timeoutMs: 60_000,
      }),
    });
    expect(mp4Res.status).toBe(200);
    const mp4Body = (await mp4Res.json()) as {
      ok: boolean;
      artifact: { artifactId: string; mime: string; byteSize: number; sha256: string; downloadUrl: string };
      downloadUrl: string;
      suggestedFilename: string;
    };
    expect(mp4Body.ok).toBe(true);
    expect(mp4Body.suggestedFilename).toBe("big-video.mp4");
    expect(mp4Body.artifact.mime).toBe("video/mp4");
    expect(mp4Body.artifact.byteSize).toBe(bigMp4.byteLength);
    expect(mp4Body.artifact.sha256).toBe(bigMp4Sha);

    const rangeResp = await fetch(mp4Body.downloadUrl, { headers: { range: "bytes=0-1023" } });
    expect(rangeResp.status).toBe(206);
    expect(rangeResp.headers.get("content-type")).toBe("video/mp4");
    expect(rangeResp.headers.get("content-range")).toBe(`bytes 0-1023/${bigMp4.byteLength}`);
    const rangeSlice = Buffer.from(await rangeResp.arrayBuffer());
    expect(rangeSlice.equals(bigMp4.subarray(0, 1024))).toBe(true);

    // 3. Omit-target delayed download + traversal filename sanitization + valid local savePath
    await fetch(`${hubInfo.baseUrl}/api/v1/nodes/node-e2e-dl/browser/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({ leaseId, action: "click", target: "#dl-delay", observe: false }),
    });
    const savedCsv = join(allowedDir, "delayed-out.csv");
    const delayRes = await fetch(`${hubInfo.baseUrl}/api/v1/nodes/node-e2e-dl/browser/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({ leaseId, action: "download", savePath: savedCsv, timeoutMs: 20_000 }),
    });
    expect(delayRes.status).toBe(200);
    expect(readFileSync(savedCsv, "utf-8")).toBe("a,b\n3,4\n");

    const travRes = await fetch(`${hubInfo.baseUrl}/api/v1/nodes/node-e2e-dl/browser/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({ leaseId, action: "download", target: "#dl-trav", timeoutMs: 20_000 }),
    });
    expect(travRes.status).toBe(200);
    const travName = ((await travRes.json()) as { suggestedFilename: string }).suggestedFilename;
    expect(travName).not.toContain("..");
    expect(travName).not.toMatch(/[\\/]/);
    expect(travName).toMatch(/passwd\.csv$/);

    // 4. Security negative tests: blocked sensitive savePath & maxBytes overflow
    const badSaveRes = await fetch(`${hubInfo.baseUrl}/api/v1/nodes/node-e2e-dl/browser/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        leaseId,
        action: "download",
        target: "#dl-png",
        savePath: join(allowedDir, ".env"),
      }),
    });
    expect(badSaveRes.status).toBe(403);
    expect(((await badSaveRes.json()) as { error: string }).error).toBe("DOWNLOAD_SENSITIVE_PATH");

    const overflowRes = await fetch(`${hubInfo.baseUrl}/api/v1/nodes/node-e2e-dl/browser/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        leaseId,
        action: "download",
        target: "#dl-mp4",
        maxBytes: 1024,
      }),
    });
    expect(overflowRes.status).toBe(413);
    expect(((await overflowRes.json()) as { error: string }).error).toBe("DOWNLOAD_FILE_TOO_LARGE");

    // 5. BrowserFlow upload + download + saveAs end-to-end
    const uploadPath = join(allowedDir, "brief.txt");
    writeFileSync(uploadPath, "hello-e2e", "utf-8");
    const saveFlowRes = await fetch(`${hubInfo.baseUrl}/api/v1/browser/flows`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        flow: {
          slug: "e2e-up-dl",
          name: "E2E Upload Download",
          allowedDomains: ["127.0.0.1"],
          inputs: [{ key: "file", label: "File", type: "string", required: true }],
          steps: [
            { id: "up", op: "upload", locators: ["#file-up"], files: ["{{inputs.file}}"] },
            { id: "chk", op: "text", locators: ["#up-name"], saveAs: "upStatus" },
            { id: "dl", op: "download", locators: ["#dl-png"], saveAs: "pngAsset" },
          ],
          assertions: [{ type: "text_contains", locators: ["#up-name"], value: "ok:brief.txt" }],
        },
      }),
    });
    expect(saveFlowRes.status).toBe(200);

    const flowRunRes = await fetch(`${hubInfo.baseUrl}/api/v1/browser/flows/e2e-up-dl/run`, {
      method: "POST",
      headers,
      body: JSON.stringify({ leaseId, inputs: { file: uploadPath }, timeoutMs: 30_000 }),
    });
    expect(flowRunRes.status).toBe(200);
    const flowJson = (await flowRunRes.json()) as {
      status: string;
      outputs: {
        upStatus: string;
        pngAsset: { artifact?: { mime: string; sha256: string; downloadUrl: string } };
      };
    };
    expect(flowJson.status).toBe("completed");
    expect(flowJson.outputs.upStatus).toBe("ok:brief.txt");
    expect(flowJson.outputs.pngAsset.artifact?.mime).toBe("image/png");
    expect(flowJson.outputs.pngAsset.artifact?.sha256).toBe(pngSha);
    const flowPngFetch = await fetch(flowJson.outputs.pngAsset.artifact!.downloadUrl);
    expect(flowPngFetch.status).toBe(200);
    expect(flowPngFetch.headers.get("content-type")).toBe("image/png");

    // 6. Release lease and verify zero leaked temp download dirs
    const relRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-e2e-dl/browser/lease/${encodeURIComponent(leaseId)}`,
      { method: "DELETE", headers },
    );
    expect(relRes.status).toBe(200);

    const postDlDirs = readdirSync(tmpdir()).filter(
      (n) => n.startsWith("nous-browser-dl-") && !preDlDirs.has(n),
    );
    expect(postDlDirs).toEqual([]);
    expect(existsSync(savedCsv)).toBe(true);
  }, 90_000);
});
