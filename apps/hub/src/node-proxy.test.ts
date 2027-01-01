import http from "node:http";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";
import {
  enforceProxyDocumentCsp,
  isProxiedDocumentContentType,
  NODE_PROXY_DOCUMENT_CSP_SANDBOX,
  NODE_PROXY_TICKET_QUERY_PARAM,
  rewriteProxyLocationHeader,
  signNodeProxyTicket,
  validateProxyPort,
  verifyNodeProxyTicket,
} from "./routes/node-proxy.js";

const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

describe("@nous/hub remote-node localhost reverse proxy", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // continue cleaning up
      }
    }
  });

  function makeDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    return realpathSync(dir);
  }

  async function startHub() {
    const dir = makeDir("nous-proxy-hub");
    const apiToken = "hub-proxy-test-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 40,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());
    return { hub, info, apiToken };
  }

  async function connectMockProxyNode(opts: {
    wsUrl: string;
    nodeId: string;
    onProxyRpc: (params: Record<string, unknown>) => Promise<unknown> | unknown;
  }) {
    const keyPair = generateEd25519KeyPair();
    const ws = new WebSocket(opts.wsUrl);
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("mock node handshake timeout")), 5000);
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
              id: "reg-1",
              priority: "control",
              method: "node.register",
              params: {
                nodeId: opts.nodeId,
                name: opts.nodeId,
                platform: HOST_PLATFORM,
                arch: "x64",
                publicKey: keyPair.publicKeyPem,
                challengeSignature: sig,
                allowedRoots: [],
                activeRuns: [],
                capabilities: {
                  acpProviders: [],
                  herdrCore: false,
                  agentBrowser: false,
                  osSandbox: "none",
                  cow: "none",
                },
              },
            }),
          );
          return;
        }
        if (msg.id === "reg-1" && msg.result?.ok) {
          clearTimeout(timer);
          resolve();
          return;
        }
        if (msg.id && msg.method === "node.http_proxy") {
          try {
            const result = await opts.onProxyRpc(msg.params ?? {});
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
      ws.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  it("validates proxy ports, signs/verifies scoped HMAC tickets, and rewrites redirects safely", () => {
    expect(validateProxyPort(1024)).toBe(1024);
    expect(validateProxyPort("5173")).toBe(5173);
    expect(validateProxyPort(65535)).toBe(65535);
    expect(validateProxyPort(80)).toBeNull();
    expect(validateProxyPort(1023)).toBeNull();
    expect(validateProxyPort(65536)).toBeNull();
    expect(validateProxyPort("80")).toBeNull();
    expect(validateProxyPort("abc")).toBeNull();
    expect(validateProxyPort(3000.5)).toBeNull();

    const secret = "test-cookie-secret";
    const now = 1_750_000_000_000;
    const ticket = signNodeProxyTicket(secret, "node-a", 5173, now + 60_000);
    expect(verifyNodeProxyTicket(secret, ticket, "node-a", 5173, now)).toEqual({
      valid: true,
      expiresAtMs: now + 60_000,
    });
    expect(verifyNodeProxyTicket(secret, ticket, "node-b", 5173, now).valid).toBe(false);
    expect(verifyNodeProxyTicket(secret, ticket, "node-a", 3000, now).valid).toBe(false);
    expect(verifyNodeProxyTicket(secret, ticket, "node-a", 5173, now + 60_001).valid).toBe(false);
    expect(verifyNodeProxyTicket("wrong-secret", ticket, "node-a", 5173, now).valid).toBe(false);

    // Redirect rewriting
    expect(rewriteProxyLocationHeader("http://127.0.0.1:5173/login?next=/app", "node-a", 5173)).toBe(
      "/api/v1/nodes/node-a/proxy/5173/login?next=/app",
    );
    expect(rewriteProxyLocationHeader("http://localhost:5173/home#top", "node-a", 5173)).toBe(
      "/api/v1/nodes/node-a/proxy/5173/home#top",
    );
    expect(rewriteProxyLocationHeader("/dashboard", "node-a", 5173)).toBe(
      "/api/v1/nodes/node-a/proxy/5173/dashboard",
    );
    // Different port or external host stays untouched
    expect(rewriteProxyLocationHeader("http://127.0.0.1:8080/other", "node-a", 5173)).toBe(
      "http://127.0.0.1:8080/other",
    );
    expect(rewriteProxyLocationHeader("https://sso.example.com/auth", "node-a", 5173)).toBe(
      "https://sso.example.com/auth",
    );

    // Document Content-Type classification & CSP sandbox enforcement
    expect(isProxiedDocumentContentType("text/html")).toBe(true);
    expect(isProxiedDocumentContentType("text/html; charset=utf-8")).toBe(true);
    expect(isProxiedDocumentContentType("application/xhtml+xml")).toBe(true);
    expect(isProxiedDocumentContentType("image/svg+xml")).toBe(true);
    expect(isProxiedDocumentContentType("application/xml")).toBe(true);
    expect(isProxiedDocumentContentType("text/css")).toBe(false);
    expect(isProxiedDocumentContentType("application/javascript")).toBe(false);
    expect(isProxiedDocumentContentType("text/javascript; charset=utf-8")).toBe(false);
    expect(isProxiedDocumentContentType("application/json")).toBe(false);
    expect(isProxiedDocumentContentType("image/png")).toBe(false);
    expect(isProxiedDocumentContentType("font/woff2")).toBe(false);
    expect(isProxiedDocumentContentType("application/wasm")).toBe(false);
    expect(isProxiedDocumentContentType(null)).toBe(false);

    expect(enforceProxyDocumentCsp(null)).toBe(NODE_PROXY_DOCUMENT_CSP_SANDBOX);
    expect(enforceProxyDocumentCsp("sandbox allow-same-origin allow-scripts")).toBe(
      NODE_PROXY_DOCUMENT_CSP_SANDBOX,
    );
    const mergedCsp = enforceProxyDocumentCsp(
      "default-src 'self'; sandbox allow-same-origin allow-scripts; style-src 'unsafe-inline'",
    );
    expect(mergedCsp).toContain("default-src 'self'");
    expect(mergedCsp).toContain("style-src 'unsafe-inline'");
    expect(mergedCsp).toContain(NODE_PROXY_DOCUMENT_CSP_SANDBOX);
    expect(mergedCsp).not.toContain("allow-same-origin");
  });

  it("enforces Hub auth/ticket scoping, rejects privileged ports, and proxies HTML, assets, and redirects", async () => {
    const { info, apiToken } = await startHub();

    // Real local HTTP server simulating a remote node's dev server
    const server = http.createServer((req, res) => {
      if (req.url === "/redirect-local") {
        res.writeHead(302, { Location: `http://127.0.0.1:${devPort}/landing?ok=1` });
        res.end();
        return;
      }
      if (req.url === "/style.css") {
        res.writeHead(200, { "Content-Type": "text/css" });
        res.end("body { color: #111; }");
        return;
      }
      if (req.url === "/app.js") {
        res.writeHead(200, { "Content-Type": "application/javascript" });
        res.end("console.log('ok');");
        return;
      }
      if (req.url === "/data.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"ok":true}');
        return;
      }
      if (req.url === "/icon.svg") {
        res.writeHead(200, { "Content-Type": "image/svg+xml" });
        res.end("<svg xmlns='http://www.w3.org/2000/svg'></svg>");
        return;
      }
      if (req.url === "/upstream-csp") {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy":
            "default-src 'self'; sandbox allow-same-origin allow-scripts; img-src data:",
        });
        res.end("<html><body>Upstream CSP</body></html>");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<html><body>Hello Proxy</body></html>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected numeric port");
    const devPort = addr.port;

    await connectMockProxyNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-proxy-1",
      onProxyRpc: async (params) => {
        const targetPort = Number(params.port);
        const pathAndQuery = String(params.pathAndQuery || "/");
        const upstreamRes = await fetch(`http://127.0.0.1:${targetPort}${pathAndQuery}`, {
          method: String(params.method || "GET"),
          redirect: "manual",
        });
        const buf = Buffer.from(await upstreamRes.arrayBuffer());
        const headers: Record<string, string> = {};
        upstreamRes.headers.forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
        return {
          status: upstreamRes.status,
          headers,
          bodyBase64: buf.toString("base64"),
        };
      },
    });

    // Unauthenticated proxy & ticket calls fail with 401
    expect((await fetch(`${info.baseUrl}/api/v1/nodes/node-proxy-1/proxy/${devPort}`)).status).toBe(401);
    expect(
      (
        await fetch(`${info.baseUrl}/api/v1/nodes/node-proxy-1/proxy-ticket`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ port: devPort }),
        })
      ).status,
    ).toBe(401);

    // Privileged port rejected with 400
    expect(
      (
        await fetch(`${info.baseUrl}/api/v1/nodes/node-proxy-1/proxy-ticket`, {
          method: "POST",
          headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
          body: JSON.stringify({ port: 80 }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(`${info.baseUrl}/api/v1/nodes/node-proxy-1/proxy/443/`, {
          headers: { authorization: `Bearer ${apiToken}` },
        })
      ).status,
    ).toBe(400);

    // Issue scoped ticket
    const ticketRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-proxy-1/proxy-ticket`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
      body: JSON.stringify({ port: devPort, ttlSeconds: 300 }),
    });
    expect(ticketRes.status).toBe(200);
    const { ticket, proxyBaseUrl } = (await ticketRes.json()) as {
      ticket: string;
      proxyBaseUrl: string;
    };

    // First hit with ticket sets scoped HttpOnly cookie, serves HTML, and enforces CSP sandbox
    const htmlRes = await fetch(
      `${proxyBaseUrl}/?${NODE_PROXY_TICKET_QUERY_PARAM}=${encodeURIComponent(ticket)}`,
    );
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-security-policy")).toBe(NODE_PROXY_DOCUMENT_CSP_SANDBOX);
    expect(htmlRes.headers.get("content-security-policy")).not.toContain("allow-same-origin");
    expect(await htmlRes.text()).toContain("Hello Proxy");
    const cookieHeader = (htmlRes.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect(cookieHeader).toMatch(/^nous_node_proxy=/);

    // SVG documents also receive the strict CSP sandbox header
    const svgRes = await fetch(`${proxyBaseUrl}/icon.svg`, {
      headers: { cookie: cookieHeader },
    });
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get("content-security-policy")).toBe(NODE_PROXY_DOCUMENT_CSP_SANDBOX);

    // Upstream HTML with existing CSP (even with sandbox allow-same-origin) is hardened without allow-same-origin
    const upstreamCspRes = await fetch(`${proxyBaseUrl}/upstream-csp`, {
      headers: { cookie: cookieHeader },
    });
    expect(upstreamCspRes.status).toBe(200);
    const hardenedCsp = upstreamCspRes.headers.get("content-security-policy") ?? "";
    expect(hardenedCsp).toContain("default-src 'self'");
    expect(hardenedCsp).toContain("img-src data:");
    expect(hardenedCsp).toContain(NODE_PROXY_DOCUMENT_CSP_SANDBOX);
    expect(hardenedCsp).not.toContain("allow-same-origin");

    // Static assets (CSS, JS, JSON) succeed using scoped cookie alone and do NOT receive document sandbox CSP
    const cssRes = await fetch(`${proxyBaseUrl}/style.css`, {
      headers: { cookie: cookieHeader },
    });
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get("content-security-policy")).toBeNull();
    expect(await cssRes.text()).toBe("body { color: #111; }");

    const jsRes = await fetch(`${proxyBaseUrl}/app.js`, {
      headers: { cookie: cookieHeader },
    });
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-security-policy")).toBeNull();
    expect(await jsRes.text()).toBe("console.log('ok');");

    const jsonRes = await fetch(`${proxyBaseUrl}/data.json`, {
      headers: { cookie: cookieHeader },
    });
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers.get("content-security-policy")).toBeNull();
    expect(await jsonRes.json()).toEqual({ ok: true });

    // Redirect rewritten into proxy prefix
    const redirRes = await fetch(`${proxyBaseUrl}/redirect-local`, {
      headers: { cookie: cookieHeader },
      redirect: "manual",
    });
    expect(redirRes.status).toBe(302);
    expect(redirRes.headers.get("location")).toBe(
      `/api/v1/nodes/node-proxy-1/proxy/${devPort}/landing?ok=1`,
    );
  });
});
