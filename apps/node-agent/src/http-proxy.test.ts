import http from "node:http";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "@nous/hub";
import {
  executeLocalHttpProxy,
  LocalHttpProxyError,
  validateLocalHttpProxyParams,
} from "./http-proxy.js";
import { NodeAgent } from "./node-agent.js";

describe("@nous/node-agent node.http_proxy SSRF hardening & live Hub E2E", () => {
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

  async function startLocalTestServer(
    handler: http.RequestListener,
  ): Promise<{ port: number; close: () => Promise<void> }> {
    const server = http.createServer(handler);
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Expected numeric listening port");
    }
    const close = () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    cleanups.push(close);
    return { port: addr.port, close };
  }

  it("strictly rejects non-loopback host attempts, privileged/invalid ports, bad methods, and bad paths", () => {
    // Reject arbitrary hosts / cloud metadata IPs
    for (const payload of [
      { port: 3000, method: "GET", pathAndQuery: "/", host: "169.254.169.254" },
      { port: 3000, method: "GET", pathAndQuery: "/", hostname: "metadata.google.internal" },
      { port: 3000, method: "GET", pathAndQuery: "/", ip: "10.0.0.1" },
      { port: 3000, method: "GET", pathAndQuery: "/", url: "http://169.254.169.254/latest/meta-data" },
    ]) {
      expect(() => validateLocalHttpProxyParams(payload)).toThrow(LocalHttpProxyError);
      expect(() => validateLocalHttpProxyParams(payload)).toThrow(/FORBIDDEN_HOST/);
    }

    // Reject privileged (<1024), out-of-range, non-integer, and non-numeric ports
    for (const badPort of [0, 22, 80, 443, 1023, 65536, -1, 3000.5, Number.NaN, "3000", null]) {
      expect(() =>
        validateLocalHttpProxyParams({ port: badPort, method: "GET", pathAndQuery: "/" }),
      ).toThrow(/INVALID_PORT/);
    }

    // Reject disallowed methods
    for (const badMethod of ["CONNECT", "TRACE", "PROPFIND", ""]) {
      expect(() =>
        validateLocalHttpProxyParams({ port: 3000, method: badMethod, pathAndQuery: "/" }),
      ).toThrow(/INVALID_METHOD/);
    }

    // Reject protocol-relative / CRLF paths
    for (const badPath of ["//169.254.169.254/", "http://evil.com/", "/foo\r\nHost: evil", "/\\evil"]) {
      expect(() =>
        validateLocalHttpProxyParams({ port: 3000, method: "GET", pathAndQuery: badPath }),
      ).toThrow(/INVALID_PATH/);
    }

    // Reject CRLF header injection
    expect(() =>
      validateLocalHttpProxyParams({
        port: 3000,
        method: "GET",
        pathAndQuery: "/",
        headers: { "x-test": "ok\r\nX-Evil: 1" },
      }),
    ).toThrow(/INVALID_HEADER/);
  });

  it("strips hop-by-hop headers, Hub authorization, and Nous auth cookies while preserving app cookies", () => {
    const validated = validateLocalHttpProxyParams({
      port: 5173,
      method: "get",
      pathAndQuery: "/app?v=1",
      headers: {
        Host: "evil.example.com",
        Connection: "keep-alive, x-custom-hop",
        "X-Custom-Hop": "drop-me",
        "Transfer-Encoding": "chunked",
        Authorization: "Bearer super-secret-hub-token",
        Cookie: "nous_session=secret1; nous_node_proxy=secret2; dev_theme=dark",
        "X-Request-Id": "req-123",
      },
    });

    expect(validated.method).toBe("GET");
    expect(validated.headers.host).toBe("127.0.0.1:5173");
    expect(validated.headers.authorization).toBeUndefined();
    expect(validated.headers.connection).toBeUndefined();
    expect(validated.headers["x-custom-hop"]).toBeUndefined();
    expect(validated.headers["transfer-encoding"]).toBeUndefined();
    expect(validated.headers.cookie).toBe("dev_theme=dark");
    expect(validated.headers["x-request-id"]).toBe("req-123");
  });

  it("proxies local HTTP requests and enforces response size cap & timeout", async () => {
    const { port } = await startLocalTestServer((req, res) => {
      if (req.url === "/huge") {
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.end(Buffer.alloc(4096, 0x41));
        return;
      }
      if (req.url === "/slow") {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200);
            res.end("late");
          }
        }, 500);
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "X-App": "local-dev",
      });
      res.end("hello-loopback");
    });

    const okRes = await executeLocalHttpProxy({
      port,
      method: "GET",
      pathAndQuery: "/hello",
    });
    expect(okRes.status).toBe(200);
    expect(okRes.headers["x-app"]).toBe("local-dev");
    expect(Buffer.from(okRes.bodyBase64, "base64").toString("utf-8")).toBe("hello-loopback");

    await expect(
      executeLocalHttpProxy(
        { port, method: "GET", pathAndQuery: "/huge" },
        { maxResponseBytes: 1024 },
      ),
    ).rejects.toThrow(/RESPONSE_TOO_LARGE/);

    await expect(
      executeLocalHttpProxy(
        { port, method: "GET", pathAndQuery: "/slow" },
        { timeoutMs: 120 },
      ),
    ).rejects.toThrow(/PROXY_TIMEOUT/);
  });

  it("wires full live HubServer <-> NodeAgent <-> local dev server reverse proxy with ticket cookie & redirect rewrite", async () => {
    const base = makeDir("nous-live-proxy-e2e");
    const keyDir = join(base, "keys");
    const observedRequests: Array<{ url: string; method: string; auth?: string; cookie?: string }> = [];

    const devServer = await startLocalTestServer((req, res) => {
      observedRequests.push({
        url: req.url ?? "",
        method: req.method ?? "GET",
        auth: req.headers.authorization,
        cookie: req.headers.cookie,
      });

      if (req.url === "/" || req.url?.startsWith("/?")) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end('<!doctype html><script src="./assets/app.js"></script><h1>Remote Dev App</h1>');
        return;
      }
      if (req.url === "/assets/app.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
        res.end("window.__REMOTE_APP__ = true;");
        return;
      }
      if (req.url === "/go-dashboard") {
        res.writeHead(302, { Location: `http://127.0.0.1:${devServer.port}/dashboard?tab=overview` });
        res.end();
        return;
      }
      if (req.url === "/api/echo" && req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ echoed: Buffer.concat(chunks).toString("utf-8") }));
        });
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    const apiToken = "live-proxy-hub-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(base, "hub.sqlite"),
      artifactDir: join(base, "artifacts"),
      knowledgeDir: join(base, "knowledge"),
      apiToken,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 50,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const node = new NodeAgent({
      nodeId: "node-cloud-dev",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir,
      allowedRoots: [base],
      herdrStatusWatcherOptions: { enabled: false },
      pingIntervalMs: 0,
      heartbeatIntervalMs: 60_000,
    });
    await node.start(10_000);
    cleanups.push(() => node.stop());

    // 1. Unauthenticated request is rejected with 401
    const unauthRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-cloud-dev/proxy/${devServer.port}/`,
    );
    expect(unauthRes.status).toBe(401);

    // 2. Privileged port (<1024) is rejected with 400 even when authenticated
    const badPortRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-cloud-dev/proxy/22/`,
      { headers: { authorization: `Bearer ${apiToken}` } },
    );
    expect(badPortRes.status).toBe(400);

    // 3. Mint short-lived scoped proxy ticket
    const ticketRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-cloud-dev/proxy-ticket`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ port: devServer.port }),
      },
    );
    expect(ticketRes.status).toBe(200);
    const ticketBody = (await ticketRes.json()) as {
      ok: boolean;
      ticket: string;
      proxyEntryUrl: string;
      proxyBaseUrl: string;
    };
    expect(ticketBody.ok).toBe(true);
    expect(ticketBody.ticket).toBeTruthy();

    // 4. Open entry URL in system-browser style (no Authorization header, only ticket query param)
    const entryRes = await fetch(ticketBody.proxyEntryUrl);
    expect(entryRes.status).toBe(200);
    expect(entryRes.headers.get("content-type")).toContain("text/html");
    expect(entryRes.headers.get("x-nous-proxied-node")).toBe("node-cloud-dev");
    expect(entryRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await entryRes.text()).toContain("Remote Dev App");

    const setCookie = entryRes.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("nous_node_proxy=");
    expect(setCookie).toContain(`Path=/api/v1/nodes/node-cloud-dev/proxy/${devServer.port}`);
    const cookiePair = setCookie.split(";")[0]!;

    // 5. Subsequent static asset request works using ONLY the scoped proxy cookie
    const assetRes = await fetch(`${ticketBody.proxyBaseUrl}/assets/app.js`, {
      headers: { cookie: cookiePair },
    });
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get("content-type")).toContain("javascript");
    expect(await assetRes.text()).toBe("window.__REMOTE_APP__ = true;");

    // 6. Scoped cookie MUST NOT authorize a different port
    const wrongPortRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-cloud-dev/proxy/${devServer.port === 65000 ? 65001 : devServer.port + 1}/`,
      { headers: { cookie: cookiePair } },
    );
    expect(wrongPortRes.status).toBe(401);

    // 7. Redirect on 127.0.0.1:<port> is rewritten cleanly into the proxy prefix
    const redirectRes = await fetch(`${ticketBody.proxyBaseUrl}/go-dashboard`, {
      headers: { cookie: cookiePair },
      redirect: "manual",
    });
    expect(redirectRes.status).toBe(302);
    expect(redirectRes.headers.get("location")).toBe(
      `/api/v1/nodes/node-cloud-dev/proxy/${devServer.port}/dashboard?tab=overview`,
    );

    // 8. POST body forwarding works
    const postRes = await fetch(`${ticketBody.proxyBaseUrl}/api/echo`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ hello: "cloud" }),
    });
    expect(postRes.status).toBe(200);
    expect(await postRes.json()).toEqual({ echoed: JSON.stringify({ hello: "cloud" }) });

    // 9. Verify upstream dev server NEVER received Hub Authorization, ticket query param, or nous_node_proxy cookie
    for (const seen of observedRequests) {
      expect(seen.auth).toBeUndefined();
      expect(seen.url).not.toContain("__nous_proxy_ticket");
      expect(seen.cookie ?? "").not.toContain("nous_node_proxy");
      expect(seen.cookie ?? "").not.toContain("nous_session");
    }
  });
});
