import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import WebSocket from "ws";
import { describe, expect, it } from "vitest";
import {
  createChallengeNonce,
  generateEd25519KeyPair,
  HubServer,
  signChallenge,
  verifyChallengeSignature,
} from "./index.js";

function expectWsRejected(
  url: string,
  headers?: Record<string, string>,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.on("unexpected-response", (_req, res) => {
      resolve(res.statusCode ?? 0);
      ws.terminate();
    });
    ws.on("open", () => {
      ws.close();
      reject(new Error(`Expected WebSocket ${url} to be rejected, but it opened`));
    });
    ws.on("error", () => {
      // handled by unexpected-response
    });
  });
}

function connectWsAndReadFirst(
  url: string,
  headers?: Record<string, string>,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    // Attach message listener BEFORE open (prevents immediate-frame race!)
    ws.once("message", (raw) => {
      const parsed = JSON.parse(raw.toString("utf-8")) as Record<string, unknown>;
      ws.close();
      resolve(parsed);
    });
    ws.once("error", reject);
  });
}

describe("@nous/hub", () => {
  it("generates Ed25519 keypairs, signs challenges, and rejects tampered signatures or wrong nodes", () => {
    const keys = generateEd25519KeyPair();
    const nonce = createChallengeNonce();
    const sig = signChallenge(nonce, "node-mac-1", keys.privateKeyPem);

    expect(verifyChallengeSignature(nonce, "node-mac-1", sig, keys.publicKeyPem)).toBe(true);
    expect(verifyChallengeSignature(nonce, "node-other", sig, keys.publicKeyPem)).toBe(false);
    expect(verifyChallengeSignature(`${nonce}x`, "node-mac-1", sig, keys.publicKeyPem)).toBe(false);

    const otherKeys = generateEd25519KeyPair();
    expect(verifyChallengeSignature(nonce, "node-mac-1", sig, otherKeys.publicKeyPem)).toBe(false);
  });

  it("enforces minimal /health, mandatory Bearer & HttpOnly cookie auth on /api/v1/* and /ws/ui, and strict CORS allowlist", async () => {
    const workRoot = mkdtempSync(join(tmpdir(), "nous-hub-auth-"));
    const hub = new HubServer({
      dbPath: ":memory:",
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      apiToken: "nous_test_secret_token_12345",
      allowedOrigins: ["http://192.168.10.20:8787"],
    });
    const info = await hub.start();
    const wsUiUrl = info.baseUrl.replace(/^http:/, "ws:") + "/ws/ui";

    try {
      // 1. Minimal /health (zero topology leak)
      const healthRes = await fetch(`${info.baseUrl}/health`);
      expect(healthRes.status).toBe(200);
      const healthBody = (await healthRes.json()) as Record<string, unknown>;
      expect(healthBody.ok).toBe(true);
      expect(typeof healthBody.timestamp).toBe("number");
      expect(healthBody.connectedNodes).toBeUndefined();
      expect(healthBody.channels).toBeUndefined();

      // 2. Unauthenticated HTTP control endpoints -> 401
      const unauthNodes = await fetch(`${info.baseUrl}/api/v1/nodes`);
      expect(unauthNodes.status).toBe(401);

      const unauthExec = await fetch(`${info.baseUrl}/api/v1/nodes/n1/exec`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ command: "echo", args: ["hi"], cwd: process.cwd() }),
      });
      expect(unauthExec.status).toBe(401);

      // 3. Unauthenticated WS /ws/ui -> 401
      const wsUnauthStatus = await expectWsRejected(wsUiUrl);
      expect(wsUnauthStatus).toBe(401);

      // 4. Evil Origin rejected by strict CORS & WS Origin guard
      const evilPreflight = await fetch(`${info.baseUrl}/api/v1/nodes`, {
        method: "OPTIONS",
        headers: { origin: "https://evil-attacker.example" },
      });
      expect(evilPreflight.status).toBe(403);
      expect(evilPreflight.headers.get("access-control-allow-origin")).toBeNull();

      const evilGet = await fetch(`${info.baseUrl}/api/v1/nodes`, {
        headers: {
          origin: "https://evil-attacker.example",
          authorization: `Bearer ${hub.apiToken}`,
        },
      });
      expect(evilGet.headers.get("access-control-allow-origin")).toBeNull();

      const wsEvilOrigin = await expectWsRejected(wsUiUrl, {
        origin: "https://evil-attacker.example",
        authorization: `Bearer ${hub.apiToken}`,
      });
      expect(wsEvilOrigin).toBe(403);

      // 5. Trusted Origins allowed (loopback, tauri://localhost, explicit allowedOrigins)
      const allowedPreflight = await fetch(`${info.baseUrl}/api/v1/nodes`, {
        method: "OPTIONS",
        headers: { origin: "http://192.168.10.20:8787" },
      });
      expect(allowedPreflight.status).toBe(204);
      expect(allowedPreflight.headers.get("access-control-allow-origin")).toBe(
        "http://192.168.10.20:8787",
      );

      const tauriPreflight = await fetch(`${info.baseUrl}/api/v1/nodes`, {
        method: "OPTIONS",
        headers: { origin: "tauri://localhost" },
      });
      expect(tauriPreflight.status).toBe(204);
      expect(tauriPreflight.headers.get("access-control-allow-origin")).toBe("tauri://localhost");

      // 6. Bearer Token auth succeeds on HTTP + WS
      const authedNodes = await fetch(`${info.baseUrl}/api/v1/nodes`, {
        headers: { authorization: `Bearer ${hub.apiToken}` },
      });
      expect(authedNodes.status).toBe(200);

      const wsHello = await connectWsAndReadFirst(wsUiUrl, {
        authorization: `Bearer ${hub.apiToken}`,
      });
      expect(wsHello.scope).toBe("system");

      // 7. One-time Token -> HttpOnly Session Cookie exchange works on HTTP + WS
      const badLogin = await fetch(`${info.baseUrl}/api/v1/auth/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: "wrong-token" }),
      });
      expect(badLogin.status).toBe(401);

      const goodLogin = await fetch(`${info.baseUrl}/api/v1/auth/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: hub.apiToken }),
      });
      expect(goodLogin.status).toBe(200);
      const setCookie = goodLogin.headers.get("set-cookie") ?? "";
      expect(setCookie).toContain("nous_session=");
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("SameSite=Strict");

      const cookiePair = setCookie.split(";")[0]!;
      const cookieNodes = await fetch(`${info.baseUrl}/api/v1/nodes`, {
        headers: { cookie: cookiePair },
      });
      expect(cookieNodes.status).toBe(200);

      const wsCookieHello = await connectWsAndReadFirst(wsUiUrl, { cookie: cookiePair });
      expect(wsCookieHello.scope).toBe("system");
    } finally {
      await hub.stop();
      rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("cleans up ephemeral :memory: artifact and knowledge temp dirs on HubServer.stop()", async () => {
    const hub = new HubServer({
      dbPath: ":memory:",
      port: 0,
      outboxPollMs: 60_000,
    });
    const knowledgeDir = hub.knowledge.rootDir;
    await hub.start();
    const stored = hub.artifacts.put({ data: Buffer.from("tmp-check"), mimeType: "text/plain" });
    const artifactDir = dirname(stored.storagePath);
    expect(existsSync(artifactDir)).toBe(true);
    expect(existsSync(knowledgeDir)).toBe(true);

    await hub.stop();
    expect(existsSync(artifactDir)).toBe(false);
    expect(existsSync(knowledgeDir)).toBe(false);
  });

  it("preserves CORS headers on raw Response routes (/api/v1/artifacts/:id and /api/v1/web-bundle/file) for desktop origins and denies untrusted origins", async () => {
    const workRoot = mkdtempSync(join(tmpdir(), "nous-hub-cors-raw-"));
    const webDistDir = join(workRoot, "web-dist");
    mkdirSync(webDistDir, { recursive: true });
    writeFileSync(join(webDistDir, "index.html"), "<!doctype html><html><body>ok</body></html>", "utf-8");

    const hub = new HubServer({
      dbPath: ":memory:",
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      webDistDir,
      apiToken: "nous_cors_raw_test_token_12345",
    });
    const info = await hub.start();

    try {
      const stored = hub.artifacts.put({
        data: Buffer.from("hello-artifact-bytes", "utf-8"),
        mimeType: "text/plain",
      });
      const artifactToken = hub.artifacts.signToken(stored.id);
      const artifactUrl = `${info.baseUrl}/api/v1/artifacts/${encodeURIComponent(stored.id)}?token=${encodeURIComponent(artifactToken)}`;
      const bundleFileUrl = `${info.baseUrl}/api/v1/web-bundle/file?path=index.html`;

      for (const trustedOrigin of ["nous-app://localhost", "http://tauri.localhost"]) {
        const artifactRes = await fetch(artifactUrl, {
          headers: { origin: trustedOrigin },
        });
        expect(artifactRes.status).toBe(200);
        expect(artifactRes.headers.get("access-control-allow-origin")).toBe(trustedOrigin);
        expect(artifactRes.headers.get("access-control-allow-credentials")).toBe("true");
        expect(artifactRes.headers.get("vary")?.toLowerCase()).toContain("origin");

        const bundleRes = await fetch(bundleFileUrl, {
          headers: {
            origin: trustedOrigin,
            authorization: `Bearer ${hub.apiToken}`,
          },
        });
        expect(bundleRes.status).toBe(200);
        expect(bundleRes.headers.get("access-control-allow-origin")).toBe(trustedOrigin);
        expect(bundleRes.headers.get("access-control-allow-credentials")).toBe("true");
        expect(bundleRes.headers.get("vary")?.toLowerCase()).toContain("origin");
      }

      // Untrusted origin must receive null Access-Control-Allow-Origin on raw Response routes too
      const evilArtifactRes = await fetch(artifactUrl, {
        headers: { origin: "https://evil-attacker.example" },
      });
      expect(evilArtifactRes.status).toBe(200);
      expect(evilArtifactRes.headers.get("access-control-allow-origin")).toBeNull();

      const evilBundleRes = await fetch(bundleFileUrl, {
        headers: {
          origin: "https://evil-attacker.example",
          authorization: `Bearer ${hub.apiToken}`,
        },
      });
      expect(evilBundleRes.status).toBe(200);
      expect(evilBundleRes.headers.get("access-control-allow-origin")).toBeNull();
    } finally {
      await hub.stop();
      rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
