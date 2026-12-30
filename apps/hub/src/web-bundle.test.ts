import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { HUB_VERSION, HubServer } from "./hub-server.js";
import {
  computeCanonicalBundleId,
  validateWebBundleRelPath,
  WebBundleLimitError,
  WebBundleRegistry,
} from "./web-bundle.js";

function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function rawHttpGet(
  url: string,
  headers: Record<string, string>,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; rawBody: Buffer }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = http.get(url, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        resolvePromise({
          status: res.statusCode ?? 0,
          headers: res.headers,
          rawBody: Buffer.concat(chunks),
        });
      });
    });
    req.on("error", rejectPromise);
  });
}

describe("Hub Web Bundle manifest & file distribution endpoints", () => {
  const dirs: string[] = [];
  const servers: HubServer[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await s.stop().catch(() => undefined);
    }
    for (const d of dirs.splice(0)) {
      try {
        rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // ignore
      }
    }
  });

  async function startHub(opts?: { webDistDir?: string }) {
    const dir = mkdtempSync(join(tmpdir(), "nous-web-bundle-hub-"));
    dirs.push(dir);
    const token = "web_bundle_test_token";
    const hub = new HubServer({
      port: 0,
      host: "127.0.0.1",
      dbPath: join(dir, "hub.db"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: token,
      webDistDir: opts?.webDistDir,
    });
    servers.push(hub);
    const info = await hub.start();
    return { dir, hub, info, token };
  }

  it("requires authentication on both /api/v1/web-bundle/manifest and /api/v1/web-bundle/file", async () => {
    const distDir = mkdtempSync(join(tmpdir(), "nous-web-bundle-dist-"));
    dirs.push(distDir);
    writeFileSync(join(distDir, "index.html"), "<!doctype html><html><body>Hi</body></html>");

    const { info } = await startHub({ webDistDir: distDir });

    const unauthManifest = await fetch(`${info.baseUrl}/api/v1/web-bundle/manifest`);
    expect(unauthManifest.status).toBe(401);

    const unauthFile = await fetch(`${info.baseUrl}/api/v1/web-bundle/file?path=index.html`);
    expect(unauthFile.status).toBe(401);
  });

  it("returns { available: false } when webDistDir is not configured or missing index.html", async () => {
    // 1. No webDistDir configured
    const hubNoDist = await startHub();
    const res1 = await fetch(`${hubNoDist.info.baseUrl}/api/v1/web-bundle/manifest`, {
      headers: { authorization: `Bearer ${hubNoDist.token}` },
    });
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({ available: false });

    const file1 = await fetch(`${hubNoDist.info.baseUrl}/api/v1/web-bundle/file?path=index.html`, {
      headers: { authorization: `Bearer ${hubNoDist.token}` },
    });
    expect(file1.status).toBe(404);

    // 2. webDistDir exists but lacks index.html
    const distWithoutIndex = mkdtempSync(join(tmpdir(), "nous-web-bundle-noindex-"));
    dirs.push(distWithoutIndex);
    writeFileSync(join(distWithoutIndex, "app.js"), "console.log('no index');");
    const hubNoIndex = await startHub({ webDistDir: distWithoutIndex });
    const res2 = await fetch(`${hubNoIndex.info.baseUrl}/api/v1/web-bundle/manifest`, {
      headers: { authorization: `Bearer ${hubNoIndex.token}` },
    });
    expect(res2.status).toBe(200);
    expect(await res2.json()).toEqual({ available: false });
  });

  it("generates deterministic bundleId, skips hidden/escaping entries, auto-refreshes cache on disk updates, and serves raw files with X-Nous-File-Sha256", async () => {
    const distDir = mkdtempSync(join(tmpdir(), "nous-web-bundle-dist-"));
    const outsideDir = mkdtempSync(join(tmpdir(), "nous-web-bundle-outside-"));
    dirs.push(distDir, outsideDir);

    const indexHtml = "<!doctype html><html><body><div id='root'></div></body></html>";
    const appJs = "export const version = 1;\n";
    const appCss = "body { margin: 0; }\n";
    // Large JSON (> 2 KB) to verify /api/v1/web-bundle/file is NOT gzip-rewritten by JSON middleware
    const largeJson = JSON.stringify({ items: Array.from({ length: 120 }, (_, i) => ({ id: i, label: `entry-${i}` })) });
    expect(Buffer.byteLength(largeJson)).toBeGreaterThan(2048);

    mkdirSync(join(distDir, "assets"), { recursive: true });
    mkdirSync(join(distDir, ".hidden-dir"), { recursive: true });
    writeFileSync(join(distDir, "index.html"), indexHtml);
    writeFileSync(join(distDir, "assets", "app.js"), appJs);
    writeFileSync(join(distDir, "assets", "style.css"), appCss);
    writeFileSync(join(distDir, "assets", "data.json"), largeJson);
    writeFileSync(join(distDir, ".DS_Store"), "ignore-me");
    writeFileSync(join(distDir, ".hidden-dir", "secret.js"), "ignore-me-too");

    const outsideSecret = join(outsideDir, "secret.txt");
    writeFileSync(outsideSecret, "TOP_SECRET_OUTSIDE");
    if (process.platform !== "win32") {
      symlinkSync(outsideSecret, join(distDir, "escape-link.txt"));
      symlinkSync(outsideDir, join(distDir, "escape-dir"));
      symlinkSync(join(outsideDir, "nonexistent.txt"), join(distDir, "dangling-escape.txt"));
    }

    const { info, token } = await startHub({ webDistDir: distDir });
    const authHeaders = { authorization: `Bearer ${token}` };

    // 1. Fetch manifest and verify deterministic SHA-256 bundleId + sorted files
    const mRes1 = await fetch(`${info.baseUrl}/api/v1/web-bundle/manifest`, { headers: authHeaders });
    expect(mRes1.status).toBe(200);
    const m1 = (await mRes1.json()) as {
      available: true;
      bundleId: string;
      shortId: string;
      hubVersion: string;
      fileCount: number;
      totalBytes: number;
      builtAt: string;
      files: Array<{ path: string; sha256: string; size: number }>;
    };

    expect(m1.available).toBe(true);
    expect(m1.hubVersion).toBe(HUB_VERSION);
    expect(m1.fileCount).toBe(4);
    expect(m1.files.map((f) => f.path)).toEqual([
      "assets/app.js",
      "assets/data.json",
      "assets/style.css",
      "index.html",
    ]);
    expect(m1.totalBytes).toBe(
      Buffer.byteLength(indexHtml) +
        Buffer.byteLength(appJs) +
        Buffer.byteLength(appCss) +
        Buffer.byteLength(largeJson),
    );
    expect(m1.bundleId).toMatch(/^[0-9a-f]{64}$/);
    expect(m1.shortId).toBe(m1.bundleId.slice(0, 12));
    expect(m1.bundleId).toBe(computeCanonicalBundleId(m1.files));
    expect(Date.parse(m1.builtAt)).not.toBeNaN();

    // Repeat fetch hits in-memory fingerprint cache and produces identical bundleId
    const mRes2 = await fetch(`${info.baseUrl}/api/v1/web-bundle/manifest`, { headers: authHeaders });
    const m2 = (await mRes2.json()) as typeof m1;
    expect(m2).toEqual(m1);

    // 2. Serve raw files with accurate Content-Type, X-Nous-File-Sha256, and zero gzip mutation
    const htmlRes = await fetch(`${info.baseUrl}/api/v1/web-bundle/file?path=index.html`, {
      headers: authHeaders,
    });
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(htmlRes.headers.get("x-nous-file-sha256")).toBe(sha256Hex(indexHtml));
    expect(await htmlRes.text()).toBe(indexHtml);

    const jsRes = await fetch(
      `${info.baseUrl}/api/v1/web-bundle/file?path=${encodeURIComponent("assets/app.js")}`,
      { headers: authHeaders },
    );
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
    expect(jsRes.headers.get("x-nous-file-sha256")).toBe(sha256Hex(appJs));
    expect(await jsRes.text()).toBe(appJs);

    // Even with Accept-Encoding: gzip, /api/v1/web-bundle/file MUST return raw uncompressed JSON bytes
    const rawJsonRes = await rawHttpGet(
      `${info.baseUrl}/api/v1/web-bundle/file?path=${encodeURIComponent("assets/data.json")}`,
      { authorization: `Bearer ${token}`, "accept-encoding": "gzip, deflate" },
    );
    expect(rawJsonRes.status).toBe(200);
    expect(rawJsonRes.headers["content-encoding"]).toBeUndefined();
    expect(rawJsonRes.headers["x-nous-file-sha256"]).toBe(sha256Hex(largeJson));
    expect(rawJsonRes.rawBody.toString("utf8")).toBe(largeJson);

    // 3. Mutate a file on disk (simulating `pnpm --filter @nous/web build`) -> manifest auto-refreshes without restarting Hub
    const updatedJs = "export const version = 2; // hot rebuilt\n";
    const appJsPath = join(distDir, "assets", "app.js");
    writeFileSync(appJsPath, updatedJs);
    const futureTime = new Date(Date.now() + 5_000);
    utimesSync(appJsPath, futureTime, futureTime);

    const mRes3 = await fetch(`${info.baseUrl}/api/v1/web-bundle/manifest`, { headers: authHeaders });
    const m3 = (await mRes3.json()) as typeof m1;
    expect(m3.available).toBe(true);
    expect(m3.bundleId).not.toBe(m1.bundleId);
    expect(m3.files.find((f) => f.path === "assets/app.js")?.sha256).toBe(sha256Hex(updatedJs));

    // 4. Reject path traversal, NUL bytes, absolute paths, hidden files, and escaping symlinks with 400
    const badPaths = [
      "",
      "../secret.txt",
      "assets/../../secret.txt",
      "/etc/passwd",
      "assets\\app.js",
      "index.html\0.js",
      ".DS_Store",
      ".hidden-dir/secret.js",
      "assets//app.js",
      "C:/Windows/win.ini",
    ];
    for (const bad of badPaths) {
      const res = await fetch(
        `${info.baseUrl}/api/v1/web-bundle/file?path=${encodeURIComponent(bad)}`,
        { headers: authHeaders },
      );
      expect(res.status, `expected 400 for path=${JSON.stringify(bad)}`).toBe(400);
    }

    if (process.platform !== "win32") {
      for (const symlinkPath of ["escape-link.txt", "escape-dir/secret.txt", "dangling-escape.txt"]) {
        const res = await fetch(
          `${info.baseUrl}/api/v1/web-bundle/file?path=${encodeURIComponent(symlinkPath)}`,
          { headers: authHeaders },
        );
        expect(res.status, `expected 400 for escaping symlink=${symlinkPath}`).toBe(400);
      }
    }

    // Missing safe path returns 404
    const missingRes = await fetch(
      `${info.baseUrl}/api/v1/web-bundle/file?path=${encodeURIComponent("assets/does-not-exist.js")}`,
      { headers: authHeaders },
    );
    expect(missingRes.status).toBe(404);
  });

  it("allows nous-app desktop custom protocol origins in Hub CORS / WS origin allowlist", async () => {
    const { hub } = await startHub();
    expect(hub.isOriginAllowed("nous-app://localhost")).toBe(true);
    expect(hub.isOriginAllowed("http://nous-app.localhost")).toBe(true);
    expect(hub.isOriginAllowed("https://nous-app.localhost")).toBe(true);
    expect(hub.isOriginAllowed("tauri://localhost")).toBe(true);
    expect(hub.isOriginAllowed("http://tauri.localhost")).toBe(true);
    expect(hub.isOriginAllowed("https://evil.example")).toBe(false);
    expect(hub.isOriginAllowed("http://nous-app.evil.example")).toBe(false);
  });

  it("enforces file-count and total-byte limits cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-web-bundle-limits-"));
    dirs.push(dir);
    writeFileSync(join(dir, "index.html"), "<html></html>");
    writeFileSync(join(dir, "a.js"), "a");
    writeFileSync(join(dir, "b.js"), "b");

    const tooManyFiles = new WebBundleRegistry({
      webDistDir: dir,
      hubVersion: HUB_VERSION,
      maxFiles: 2,
    });
    expect(() => tooManyFiles.getManifest()).toThrow(WebBundleLimitError);

    const tooLarge = new WebBundleRegistry({
      webDistDir: dir,
      hubVersion: HUB_VERSION,
      maxTotalBytes: 8,
    });
    expect(() => tooLarge.getManifest()).toThrow(WebBundleLimitError);

    expect(validateWebBundleRelPath("assets/main.js")).toEqual({ ok: true, relPath: "assets/main.js" });
    expect(validateWebBundleRelPath("../escape").ok).toBe(false);
  });

  it("exposes webBundleId in GET /api/v1/bootstrap matching /api/v1/web-bundle/manifest and refreshes live on rebuild", async () => {
    // 1. Hub without webDistDir exposes webBundleId: null
    const hubNoDist = await startHub();
    const bootNoDist = (await (
      await fetch(`${hubNoDist.info.baseUrl}/api/v1/bootstrap`, {
        headers: { authorization: `Bearer ${hubNoDist.token}` },
      })
    ).json()) as { authenticated: boolean; webBundleId: string | null };
    expect(bootNoDist.authenticated).toBe(true);
    expect(bootNoDist.webBundleId).toBeNull();

    // 2. Hub with webDistDir exposes exact bundleId from manifest and updates live after file rebuild
    const distDir = mkdtempSync(join(tmpdir(), "nous-bootstrap-bundle-dist-"));
    dirs.push(distDir);
    writeFileSync(join(distDir, "index.html"), "<!doctype html><html><body>v1</body></html>");
    writeFileSync(join(distDir, "main.js"), "console.log('v1');\n");

    const { info, token } = await startHub({ webDistDir: distDir });
    const authHeaders = { authorization: `Bearer ${token}` };

    const manifest1 = (await (
      await fetch(`${info.baseUrl}/api/v1/web-bundle/manifest`, { headers: authHeaders })
    ).json()) as { available: true; bundleId: string };
    const boot1 = (await (
      await fetch(`${info.baseUrl}/api/v1/bootstrap`, { headers: authHeaders })
    ).json()) as { authenticated: boolean; webBundleId: string | null };
    expect(boot1.authenticated).toBe(true);
    expect(boot1.webBundleId).toBe(manifest1.bundleId);

    // Rebuild a file on disk without restarting Hub -> bootstrap webBundleId updates automatically
    const mainJsPath = join(distDir, "main.js");
    writeFileSync(mainJsPath, "console.log('v2-hot-rebuilt');\n");
    const futureTime = new Date(Date.now() + 5_000);
    utimesSync(mainJsPath, futureTime, futureTime);

    const manifest2 = (await (
      await fetch(`${info.baseUrl}/api/v1/web-bundle/manifest`, { headers: authHeaders })
    ).json()) as { available: true; bundleId: string };
    const boot2 = (await (
      await fetch(`${info.baseUrl}/api/v1/bootstrap`, { headers: authHeaders })
    ).json()) as { authenticated: boolean; webBundleId: string | null };
    expect(manifest2.bundleId).not.toBe(manifest1.bundleId);
    expect(boot2.webBundleId).toBe(manifest2.bundleId);
  });

  it("refreshes manifest from disk (even same-size/same-mtime edits) and broadcasts web_bundle_updated over /ws/ui without restarting Hub", async () => {
    const distDir = mkdtempSync(join(tmpdir(), "nous-refresh-bundle-dist-"));
    dirs.push(distDir);
    const indexPath = join(distDir, "index.html");
    const appPath = join(distDir, "app.js");
    writeFileSync(indexPath, "<!doctype html><html><body>v1</body></html>");
    writeFileSync(appPath, "export const v = '1111';\n");
    const fixedTime = new Date(Date.now() - 10_000);
    utimesSync(appPath, fixedTime, fixedTime);

    const { info, token } = await startHub({ webDistDir: distDir });
    const authHeaders = { authorization: `Bearer ${token}` };

    // Unauthenticated refresh is rejected with 401
    const unauth = await fetch(`${info.baseUrl}/api/v1/web-bundle/refresh`, { method: "POST" });
    expect(unauth.status).toBe(401);

    // Prime cache with initial manifest
    const initialManifest = (await (
      await fetch(`${info.baseUrl}/api/v1/web-bundle/manifest`, { headers: authHeaders })
    ).json()) as { available: true; bundleId: string };
    expect(initialManifest.available).toBe(true);

    // Connect /ws/ui client BEFORE triggering refresh (attach message handler before open!)
    const receivedFrames: Array<{ scope?: string; event?: Record<string, unknown> }> = [];
    const uiWs = new WebSocket(`${info.baseUrl.replace(/^http/, "ws")}/ws/ui?token=${encodeURIComponent(token)}`);
    uiWs.on("message", (raw) => {
      try {
        receivedFrames.push(JSON.parse(raw.toString("utf-8")) as { scope?: string; event?: Record<string, unknown> });
      } catch {
        // ignore
      }
    });
    await new Promise<void>((resolve, reject) => {
      uiWs.once("open", () => resolve());
      uiWs.once("error", reject);
    });

    try {
      // Write same-size content with identical mtime to verify cache clearing forces fresh SHA-256 disk scan
      writeFileSync(appPath, "export const v = '2222';\n");
      utimesSync(appPath, fixedTime, fixedTime);

      const refreshRes = await fetch(`${info.baseUrl}/api/v1/web-bundle/refresh`, {
        method: "POST",
        headers: authHeaders,
      });
      expect(refreshRes.status).toBe(200);
      const refreshBody = (await refreshRes.json()) as {
        ok: boolean;
        available: boolean;
        bundleId: string | null;
        updatedAt: number;
      };
      expect(refreshBody.ok).toBe(true);
      expect(refreshBody.available).toBe(true);
      expect(refreshBody.bundleId).toBeTruthy();
      expect(refreshBody.bundleId).not.toBe(initialManifest.bundleId);
      expect(typeof refreshBody.updatedAt).toBe("number");

      // Wait for web_bundle_updated WS broadcast
      const deadline = Date.now() + 5_000;
      let matchedFrame: { scope?: string; event?: Record<string, unknown> } | undefined;
      while (Date.now() < deadline) {
        matchedFrame = receivedFrames.find(
          (f) => f.scope === "durable" && f.event?.kind === "web_bundle_updated",
        );
        if (matchedFrame) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(matchedFrame).toBeDefined();
      expect(matchedFrame?.event?.payload).toEqual({
        bundleId: refreshBody.bundleId,
        updatedAt: refreshBody.updatedAt,
      });

      // Subsequent /manifest reflects new bundleId immediately without Hub restart
      const refreshedManifest = (await (
        await fetch(`${info.baseUrl}/api/v1/web-bundle/manifest`, { headers: authHeaders })
      ).json()) as { available: true; bundleId: string };
      expect(refreshedManifest.bundleId).toBe(refreshBody.bundleId);
    } finally {
      uiWs.close();
    }

    // Also verify refresh when webDistDir is not configured
    const hubNoDist = await startHub();
    const noDistRes = await fetch(`${hubNoDist.info.baseUrl}/api/v1/web-bundle/refresh`, {
      method: "POST",
      headers: { authorization: `Bearer ${hubNoDist.token}` },
    });
    expect(noDistRes.status).toBe(200);
    const noDistBody = (await noDistRes.json()) as {
      ok: boolean;
      available: boolean;
      bundleId: string | null;
      updatedAt: number;
    };
    expect(noDistBody.ok).toBe(true);
    expect(noDistBody.available).toBe(false);
    expect(noDistBody.bundleId).toBeNull();
  });
});
