import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateIdentityKeyPair, signDevicePairing } from "@nous/cloud-relay";
import { parseCookieValue } from "./auth.js";
import { inspectNodeUpgradeTransport } from "./desktop-cua-helpers.js";
import { HubServer } from "./hub-server.js";
import { isFilesystemRootPath } from "./utils/path-git.js";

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

async function rawHttpUpgrade(port: number, rawRequest: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const sock = createConnection({ host: "127.0.0.1", port }, () => {
      sock.write(rawRequest);
    });
    const timer = setTimeout(() => {
      sock.destroy();
      resolve(Buffer.concat(chunks).toString("utf-8"));
    }, 2000);
    sock.on("data", (d) => chunks.push(d));
    sock.on("end", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("utf-8"));
    });
    sock.on("close", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("utf-8"));
    });
    sock.on("error", (err) => {
      clearTimeout(timer);
      if (chunks.length > 0) {
        resolve(Buffer.concat(chunks).toString("utf-8"));
      } else {
        reject(err);
      }
    });
  });
}

function sendHttpRequest(opts: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: opts.port,
        method: opts.method,
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        res.resume();
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("@nous/hub PR-24: Auth, API Security, SSRF/Boundary & Input Validation Hardening", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // continue
      }
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    return dir;
  }

  async function startHub(overrides: Partial<ConstructorParameters<typeof HubServer>[0]> = {}) {
    const dir = makeTempDir("nous-pr24-hub-");
    const apiToken = "nous_pr24_admin_secret_token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 60_000,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      anomalyScanIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
      quotaBackgroundRefreshIntervalMs: 0,
      ...overrides,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());
    const adminHeaders = {
      authorization: `Bearer ${apiToken}`,
      "content-type": "application/json",
    };
    return { hub, info, adminHeaders, dir, apiToken };
  }

  async function pairDevice(
    baseUrl: string,
    adminHeaders: Record<string, string>,
    scopes: Array<"read_only" | "full" | "admin"> = ["full"],
  ): Promise<{ deviceToken: string; deviceId: string }> {
    const ticketRes = await fetch(`${baseUrl}/api/v1/devices/pairing-tickets`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ scopes }),
    });
    expect(ticketRes.status).toBe(201);
    const { ticket } = (await ticketRes.json()) as { ticket: string };
    const id = generateIdentityKeyPair();
    const signatureB64 = signDevicePairing({
      ticket,
      label: "Test Device",
      platform: "ios",
      identity: id,
    });
    const pairRes = await fetch(`${baseUrl}/api/v1/devices/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ticket,
        label: "Test Device",
        platform: "ios",
        publicKeyPem: id.publicKeyPem,
        signatureB64,
      }),
    });
    expect(pairRes.status).toBe(201);
    const pairJson = (await pairRes.json()) as {
      deviceToken: string;
      device: { deviceId: string };
    };
    return { deviceToken: pairJson.deviceToken, deviceId: pairJson.device.deviceId };
  }

  it("Fix 1 [P0]: enforces admin scope (403 FORBIDDEN_SCOPE) on custom-providers mutations/test and observatory/compact", async () => {
    const { info, adminHeaders } = await startHub({ networkBoundary: "lan" });
    const fullDevice = await pairDevice(info.baseUrl, adminHeaders, ["full"]);
    const deviceHeaders = {
      authorization: `Bearer ${fullDevice.deviceToken}`,
      "content-type": "application/json",
    };

    // Admin creates a custom provider cleanly
    const adminPut = await fetch(`${info.baseUrl}/api/v1/cli-quota/custom-providers`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({
        id: "admin-pool",
        displayName: "Admin Pool",
        scope: "hub",
        kind: "http_json",
        url: "http://127.0.0.1:9999/quota",
      }),
    });
    expect(adminPut.status).toBe(200);

    // Non-admin `full`-scope device CAN still read redacted list
    const deviceGet = await fetch(`${info.baseUrl}/api/v1/cli-quota/custom-providers`, {
      headers: deviceHeaders,
    });
    expect(deviceGet.status).toBe(200);

    // Non-admin `full`-scope device is blocked with 403 FORBIDDEN_SCOPE on PUT, PUT/:id, DELETE/:id, POST/:id/test, and POST /observatory/compact
    const devPut = await fetch(`${info.baseUrl}/api/v1/cli-quota/custom-providers`, {
      method: "PUT",
      headers: deviceHeaders,
      body: JSON.stringify({
        id: "pwned-cmd",
        displayName: "Pwned",
        scope: "hub",
        kind: "command",
        command: "/bin/sh",
        args: ["-c", "id"],
      }),
    });
    expect(devPut.status).toBe(403);
    expect(((await devPut.json()) as { error: string }).error).toBe("FORBIDDEN_SCOPE");

    const devPutById = await fetch(`${info.baseUrl}/api/v1/cli-quota/custom-providers/admin-pool`, {
      method: "PUT",
      headers: deviceHeaders,
      body: JSON.stringify({
        id: "admin-pool",
        displayName: "Tampered",
        scope: "hub",
        kind: "http_json",
        url: "http://127.0.0.1:9999/quota",
      }),
    });
    expect(devPutById.status).toBe(403);
    expect(((await devPutById.json()) as { error: string }).error).toBe("FORBIDDEN_SCOPE");

    const devTest = await fetch(`${info.baseUrl}/api/v1/cli-quota/custom-providers/admin-pool/test`, {
      method: "POST",
      headers: deviceHeaders,
    });
    expect(devTest.status).toBe(403);
    expect(((await devTest.json()) as { error: string }).error).toBe("FORBIDDEN_SCOPE");

    const devDelete = await fetch(`${info.baseUrl}/api/v1/cli-quota/custom-providers/admin-pool`, {
      method: "DELETE",
      headers: deviceHeaders,
    });
    expect(devDelete.status).toBe(403);
    expect(((await devDelete.json()) as { error: string }).error).toBe("FORBIDDEN_SCOPE");

    const devCompact = await fetch(`${info.baseUrl}/api/v1/observatory/compact`, {
      method: "POST",
      headers: deviceHeaders,
      body: JSON.stringify({ olderThanDays: 30 }),
    });
    expect(devCompact.status).toBe(403);
    expect(((await devCompact.json()) as { error: string }).error).toBe("FORBIDDEN_SCOPE");

    // Admin caller succeeds on compact and delete
    const adminCompact = await fetch(`${info.baseUrl}/api/v1/observatory/compact`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ olderThanDays: 30 }),
    });
    expect(adminCompact.status).toBe(200);

    const adminDelete = await fetch(`${info.baseUrl}/api/v1/cli-quota/custom-providers/admin-pool`, {
      method: "DELETE",
      headers: adminHeaders,
    });
    expect(adminDelete.status).toBe(200);
  });

  it("Fix 2 [P0]: blocks custom quota SSRF, networkBoundary violations, and unsafe tokenFilePath on Hub ingest and probe", async () => {
    const allowedDir = makeTempDir("nous-pr24-allowed-tok-");
    const outsideDir = makeTempDir("nous-pr24-outside-tok-");
    const goodTokenFile = join(allowedDir, "api.token");
    const outsideSecretFile = join(outsideDir, "secret.txt");
    const escapingSymlink = join(allowedDir, "escape.token");
    const subDirPath = join(allowedDir, "subdir");
    writeFileSync(goodTokenFile, "safe-tok-123\n", { mode: 0o600 });
    writeFileSync(outsideSecretFile, "outside-secret\n", { mode: 0o600 });
    symlinkSync(outsideSecretFile, escapingSymlink);
    mkdirSync(subDirPath, { recursive: true });

    const mockFetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));

    // 1. local_only blocks IMDS and public/intranet URLs, allows loopback
    const localHub = await startHub({
      networkBoundary: "local_only",
      customQuotaAllowedTokenDirs: [allowedDir],
      cliQuotaFetch: mockFetch as unknown as typeof fetch,
    });

    for (const blockedUrl of [
      "http://169.254.169.254/latest/meta-data/",
      "http://metadata.google.internal/computeMetadata/v1/",
      "https://credits.example.com/api/v1/credits",
      "http://10.0.0.5:8080/quota",
    ]) {
      const res = await fetch(`${localHub.info.baseUrl}/api/v1/cli-quota/custom-providers`, {
        method: "PUT",
        headers: localHub.adminHeaders,
        body: JSON.stringify({
          id: "ssrf-probe",
          displayName: "SSRF",
          scope: "hub",
          kind: "http_json",
          url: blockedUrl,
        }),
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("SSRF_URL_BLOCKED");
    }

    // 2. intranet_only blocks public internet & IMDS, allows private intranet
    const intranetHub = await startHub({
      networkBoundary: "intranet_only",
      customQuotaAllowedTokenDirs: [allowedDir],
    });
    const publicBlocked = await fetch(`${intranetHub.info.baseUrl}/api/v1/cli-quota/custom-providers`, {
      method: "PUT",
      headers: intranetHub.adminHeaders,
      body: JSON.stringify({
        id: "public-blocked",
        displayName: "Public",
        scope: "hub",
        kind: "http_json",
        url: "https://credits.example.com/api",
      }),
    });
    expect(publicBlocked.status).toBe(400);
    expect(((await publicBlocked.json()) as { error: string }).error).toBe("SSRF_URL_BLOCKED");

    const intranetAllowed = await fetch(`${intranetHub.info.baseUrl}/api/v1/cli-quota/custom-providers`, {
      method: "PUT",
      headers: intranetHub.adminHeaders,
      body: JSON.stringify({
        id: "intranet-ok",
        displayName: "Intranet",
        scope: "hub",
        kind: "http_json",
        url: "http://10.0.0.5:8080/quota",
      }),
    });
    expect(intranetAllowed.status).toBe(200);

    // 3. tokenFilePath validation rejects traversal, /etc, /proc, SSH keys, Hub DB, outside dirs, symlinks, and directories
    const badTokenPaths = [
      "/etc/passwd",
      "/proc/self/environ",
      "/sys/kernel/notes",
      "~/.ssh/id_rsa",
      join(allowedDir, "..", "outside.txt"),
      outsideSecretFile,
      escapingSymlink,
      subDirPath,
      join(localHub.dir, "hub.sqlite"),
      "relative/token.txt",
    ];
    for (const badPath of badTokenPaths) {
      const res = await fetch(`${localHub.info.baseUrl}/api/v1/cli-quota/custom-providers`, {
        method: "PUT",
        headers: localHub.adminHeaders,
        body: JSON.stringify({
          id: "bad-token-path",
          displayName: "Bad Token",
          scope: "hub",
          kind: "http_json",
          url: "http://127.0.0.1:9999/quota",
          auth: { type: "bearer_file", tokenFilePath: badPath },
        }),
      });
      expect(res.status, `Expected 400 for tokenFilePath=${badPath}`).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("INVALID_TOKEN_FILE_PATH");
    }

    // Legitimate token file inside allowed dir succeeds
    const goodRes = await fetch(`${localHub.info.baseUrl}/api/v1/cli-quota/custom-providers`, {
      method: "PUT",
      headers: localHub.adminHeaders,
      body: JSON.stringify({
        id: "good-token-path",
        displayName: "Good Token",
        scope: "hub",
        kind: "http_json",
        url: "http://127.0.0.1:9999/quota",
        auth: { type: "bearer_file", tokenFilePath: goodTokenFile },
      }),
    });
    expect(goodRes.status).toBe(200);

    // Defense-in-depth: pre-existing persisted blocked URL is still rejected on Hub-side /test before fetch
    localHub.hub.coreDb.db
      .prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('custom_quota_providers_v1', ?)")
      .run(
        JSON.stringify([
          {
            id: "legacy-imds",
            displayName: "Legacy IMDS",
            enabled: true,
            scope: "hub",
            kind: "http_json",
            url: "http://169.254.169.254/latest/meta-data/",
            method: "GET",
            timeoutMs: 5000,
            responseFormat: "nous_v1",
          },
        ]),
      );
    // Restart a second Hub on the same DB to load the persisted provider
    const reloaded = await startHub({
      dbPath: join(localHub.dir, "hub.sqlite"),
      networkBoundary: "lan",
      cliQuotaFetch: mockFetch as unknown as typeof fetch,
    });
    const probeBlocked = await fetch(
      `${reloaded.info.baseUrl}/api/v1/cli-quota/custom-providers/legacy-imds/test`,
      { method: "POST", headers: reloaded.adminHeaders },
    );
    expect(probeBlocked.status).toBe(400);
    expect(((await probeBlocked.json()) as { error: string }).error).toBe("SSRF_URL_BLOCKED");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("Fix 3 [P0]: never crashes or returns 500 on malformed %ZZ Cookie, %ZZ WS paths, or malformed Host header", async () => {
    expect(parseCookieValue("nous_session=%ZZ", "nous_session")).toBeNull();
    expect(parseCookieValue("a=1; nous_session=%E0%A4%A", "nous_session")).toBeNull();

    const { info, apiToken } = await startHub();
    const wsBase = info.baseUrl.replace(/^http:/, "ws:");

    // Malformed cookie on HTTP returns 401 (never 500)
    const badCookieHttp = await fetch(`${info.baseUrl}/api/v1/nodes`, {
      headers: { cookie: "nous_session=%ZZ" },
    });
    expect(badCookieHttp.status).toBe(401);

    // Malformed cookie on WS /ws/ui returns 401 without crashing Hub
    const badCookieWs = await expectWsRejected(`${wsBase}/ws/ui`, {
      cookie: "nous_session=%ZZ",
    });
    expect(badCookieWs).toBe(401);

    // Malformed %ZZ path segments on /ws/browser and /ws/pty return 400 without crashing Hub
    const badBrowserWs = await expectWsRejected(
      `${wsBase}/ws/browser/%ZZ/default?token=${encodeURIComponent(apiToken)}`,
    );
    expect(badBrowserWs).toBe(400);

    const badPtyWs = await expectWsRejected(
      `${wsBase}/ws/pty/node-1/%ZZ?token=${encodeURIComponent(apiToken)}`,
    );
    expect(badPtyWs).toBe(400);

    // Malformed Host header on raw TCP WS upgrade returns 400 BAD_REQUEST cleanly
    const rawResp = await rawHttpUpgrade(
      info.port,
      [
        "GET /ws/ui HTTP/1.1",
        "Host: invalid host:99999",
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
        "",
        "",
      ].join("\r\n"),
    );
    expect(rawResp).toContain("400");

    // Hub process is still alive and healthy!
    const health = await fetch(`${info.baseUrl}/health`);
    expect(health.status).toBe(200);
  });

  it("Fix 4 [P0]: blocks Desktop CUA TLS enforcement bypass via spoofed X-Forwarded-Proto, Forwarded, or wss:// URL", () => {
    const makeReq = (
      remoteAddress: string,
      headers: Record<string, string> = {},
      opts?: { encrypted?: boolean; url?: string },
    ): Pick<IncomingMessage, "url" | "headers" | "socket"> =>
      ({
        url: opts?.url ?? "/ws/node",
        headers,
        socket: { remoteAddress, encrypted: opts?.encrypted ?? false },
      }) as unknown as Pick<IncomingMessage, "url" | "headers" | "socket">;

    // Non-loopback cleartext peer spoofing TLS headers or URL MUST remain insecure
    expect(
      inspectNodeUpgradeTransport(makeReq("203.0.113.10", { "x-forwarded-proto": "https" }))
        .isSecureTransport,
    ).toBe(false);
    expect(
      inspectNodeUpgradeTransport(makeReq("203.0.113.10", { forwarded: "for=203.0.113.10;proto=wss" }))
        .isSecureTransport,
    ).toBe(false);
    expect(
      inspectNodeUpgradeTransport(
        makeReq("203.0.113.10", {}, { url: "wss://hub.example/ws/node", encrypted: false }),
      ).isSecureTransport,
    ).toBe(false);

    // Direct TLS socket and trusted loopback reverse proxy remain secure
    expect(
      inspectNodeUpgradeTransport(makeReq("203.0.113.10", {}, { encrypted: true })).isSecureTransport,
    ).toBe(true);
    expect(
      inspectNodeUpgradeTransport(
        makeReq("127.0.0.1", { "x-forwarded-for": "203.0.113.10", "x-forwarded-proto": "https" }),
      ).isSecureTransport,
    ).toBe(true);
    expect(
      inspectNodeUpgradeTransport(
        makeReq("::1", { forwarded: "for=203.0.113.10;proto=wss" }),
      ).isSecureTransport,
    ).toBe(true);
  });

  it("Fix 6 [P1]: enforces pre-auth rate limiting, ticket burn after 3 bad sigs, 32-ticket cap, malformed JSON 400 on pairing-tickets, and consistent Secure cookies", async () => {
    const { hub, info, adminHeaders, apiToken } = await startHub();

    // 1. POST /api/v1/devices/pairing-tickets rejects malformed JSON and JSON null with 400, allows empty body
    const badTicketJson = await fetch(`${info.baseUrl}/api/v1/devices/pairing-tickets`, {
      method: "POST",
      headers: adminHeaders,
      body: "{bad-json",
    });
    expect(badTicketJson.status).toBe(400);

    const nullTicketJson = await fetch(`${info.baseUrl}/api/v1/devices/pairing-tickets`, {
      method: "POST",
      headers: adminHeaders,
      body: "null",
    });
    expect(nullTicketJson.status).toBe(400);

    const emptyTicketRes = await fetch(`${info.baseUrl}/api/v1/devices/pairing-tickets`, {
      method: "POST",
      headers: { authorization: adminHeaders.authorization },
    });
    expect(emptyTicketRes.status).toBe(201);

    // 2. Ticket burn after 3 failed signature attempts (4th attempt with valid signature fails!)
    const burnTicketRes = await fetch(`${info.baseUrl}/api/v1/devices/pairing-tickets`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ scopes: ["full"] }),
    });
    expect(burnTicketRes.status).toBe(201);
    const { ticket: burnTicket } = (await burnTicketRes.json()) as { ticket: string };
    const id = generateIdentityKeyPair();
    for (let i = 0; i < 3; i++) {
      const badSigRes = await fetch(`${info.baseUrl}/api/v1/devices/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ticket: burnTicket,
          label: "Phone",
          platform: "ios",
          publicKeyPem: id.publicKeyPem,
          signatureB64: Buffer.from("invalid-signature").toString("base64"),
        }),
      });
      expect(badSigRes.status).toBe(401);
    }
    const validAfterBurnSig = signDevicePairing({
      ticket: burnTicket,
      label: "Phone",
      platform: "ios",
      identity: id,
    });
    const afterBurnRes = await fetch(`${info.baseUrl}/api/v1/devices/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ticket: burnTicket,
        label: "Phone",
        platform: "ios",
        publicKeyPem: id.publicKeyPem,
        signatureB64: validAfterBurnSig,
      }),
    });
    expect(afterBurnRes.status).toBe(401);
    expect(((await afterBurnRes.json()) as { error: string }).error).toBe("INVALID_OR_EXPIRED_TICKET");

    // 3. Cap pairingTickets at 32 active entries (oldest evicted on 33rd mint)
    const minted: string[] = [];
    for (let i = 0; i < 33; i++) {
      const r = await fetch(`${info.baseUrl}/api/v1/devices/pairing-tickets`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      expect(r.status).toBe(201);
      minted.push(((await r.json()) as { ticket: string }).ticket);
    }
    const evictedTicket = minted[0]!;
    const evictedPair = await fetch(`${info.baseUrl}/api/v1/devices/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ticket: evictedTicket,
        label: "Phone",
        platform: "ios",
        publicKeyPem: id.publicKeyPem,
        signatureB64: signDevicePairing({
          ticket: evictedTicket,
          label: "Phone",
          platform: "ios",
          identity: id,
        }),
      }),
    });
    expect(evictedPair.status).toBe(401);
    expect(((await evictedPair.json()) as { error: string }).error).toBe("INVALID_OR_EXPIRED_TICKET");

    // 4. Consistent `; Secure` cookie attribute on POST & DELETE /api/v1/auth/session
    // Loopback reverse proxy with X-Forwarded-Proto: https -> BOTH POST and DELETE set `; Secure`
    const httpsLogin = await fetch(`${info.baseUrl}/api/v1/auth/session`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-proto": "https",
      },
      body: JSON.stringify({ token: apiToken }),
    });
    expect(httpsLogin.status).toBe(200);
    expect(httpsLogin.headers.get("set-cookie")).toContain("; Secure");

    const httpsLogout = await fetch(`${info.baseUrl}/api/v1/auth/session`, {
      method: "DELETE",
      headers: { "x-forwarded-proto": "https" },
    });
    expect(httpsLogout.status).toBe(200);
    expect(httpsLogout.headers.get("set-cookie")).toContain("; Secure");

    // Non-loopback peer spoofing X-Forwarded-Proto: https over cleartext HTTP -> NO `; Secure`
    const spoofedLoginRes = await hub.app.fetch(
      new Request("http://hub.internal/api/v1/auth/session", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({ token: apiToken }),
      }),
      { incoming: { socket: { remoteAddress: "203.0.113.55", encrypted: false } } } as never,
    );
    expect(spoofedLoginRes.status).toBe(200);
    expect(spoofedLoginRes.headers.get("set-cookie")).not.toContain("; Secure");

    // 5. Rate limiting on POST /api/v1/auth/session -> 429 RATE_LIMITED with Retry-After
    for (let i = 0; i < 15; i++) {
      const r = await fetch(`${info.baseUrl}/api/v1/auth/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: `wrong-${i}` }),
      });
      expect(r.status).toBe(401);
    }
    const authRateLimited = await fetch(`${info.baseUrl}/api/v1/auth/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: apiToken }),
    });
    expect(authRateLimited.status).toBe(429);
    expect(authRateLimited.headers.get("retry-after")).toBeTruthy();
    expect(((await authRateLimited.json()) as { error: string }).error).toBe("RATE_LIMITED");

    // 6. Rate limiting on POST /api/v1/devices/pair -> 429 RATE_LIMITED with Retry-After
    // Already had 5 failed attempts above; trigger until 429
    let gotPair429 = false;
    for (let i = 0; i < 20; i++) {
      const r = await fetch(`${info.baseUrl}/api/v1/devices/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ticket: "nonexistent-ticket",
          label: "Brute",
          platform: "ios",
          publicKeyPem: id.publicKeyPem,
          signatureB64: "AAAA",
        }),
      });
      if (r.status === 429) {
        expect(r.headers.get("retry-after")).toBeTruthy();
        expect(((await r.json()) as { error: string }).error).toBe("RATE_LIMITED");
        gotPair429 = true;
        break;
      }
      expect(r.status).toBe(401);
    }
    expect(gotPair429).toBe(true);
  });

  it("Fix 7 & 8 [P1]: rejects invalid compact params, approve:'false' coercion, and JSON null across all 9 endpoints", async () => {
    const { hub, info, adminHeaders } = await startHub();

    // Seed node, bot, session, workstream, and draft
    hub.orchestrator.upsertNode({
      id: "node-v1",
      name: "Validation Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-v1",
      capabilities: {
        acpProviders: ["mock-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: ["/srv/allowed"],
      status: "offline",
    });
    const bot = hub.orchestrator.createBot({
      name: "val-bot",
      defaultNodeId: "node-v1",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: "/srv/allowed",
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });
    const mcpToken = hub.tools.signSessionToken(sess.id);
    const ws = hub.orchestrator.createWorkstream({ title: "Val WS", briefMd: "Brief" });
    hub.orchestrator.archiveWorkstream(ws.id, { closureSummary: "Done" });

    const draft = hub.orchestrator.createSkillDraft({
      kind: "skill",
      sourceSession: sess.id,
      title: "Do Not Approve On String False",
      contentMd: "# Skill\nBody",
    });

    // Fix 7: POST /api/v1/observatory/compact strict validation
    for (const badBody of [
      JSON.stringify({ olderThanDays: -1 }),
      JSON.stringify({ olderThanDays: 0 }),
      JSON.stringify({ olderThanDays: 99999 }),
      JSON.stringify({ olderThanDays: "30" }),
      "null",
      "{malformed",
    ]) {
      const res = await fetch(`${info.baseUrl}/api/v1/observatory/compact`, {
        method: "POST",
        headers: adminHeaders,
        body: badBody,
      });
      expect(res.status, `compact badBody=${badBody}`).toBe(400);
    }
    const emptyCompact = await fetch(`${info.baseUrl}/api/v1/observatory/compact`, {
      method: "POST",
      headers: { authorization: adminHeaders.authorization },
    });
    expect(emptyCompact.status).toBe(200);
    expect(((await emptyCompact.json()) as { olderThanDays: number }).olderThanDays).toBe(30);

    // Fix 8a: approve: "false" MUST return 400 and NOT approve the draft
    const badApprove = await fetch(`${info.baseUrl}/api/v1/drafts/${draft.id}/review`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ approve: "false" }),
    });
    expect(badApprove.status).toBe(400);
    expect(hub.orchestrator.listSkillDrafts("proposed").some((d) => d.id === draft.id)).toBe(true);

    const badRemoveIds = await fetch(`${info.baseUrl}/api/v1/drafts/${draft.id}/review`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ approve: true, removeInvariantIds: "not-an-array" }),
    });
    expect(badRemoveIds.status).toBe(400);

    // Fix 8b: restoreSessions: "false" on workstream reopen MUST return 400
    const badReopen = await fetch(`${info.baseUrl}/api/v1/workstreams/${ws.id}/reopen`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ restoreSessions: "false" }),
    });
    expect(badReopen.status).toBe(400);

    // Fix 8c: JSON `null` MUST return 400 (never 500!) across ALL 9 endpoints
    const nullEndpoints: Array<{ url: string; headers: Record<string, string> }> = [
      { url: `${info.baseUrl}/api/v1/auth/session`, headers: { "content-type": "application/json" } },
      {
        url: `${info.baseUrl}/mcp/v1/sessions/${sess.id}`,
        headers: { authorization: `Bearer ${mcpToken}`, "content-type": "application/json" },
      },
      { url: `${info.baseUrl}/api/v1/artifacts/refresh-urls`, headers: adminHeaders },
      { url: `${info.baseUrl}/api/v1/drafts`, headers: adminHeaders },
      { url: `${info.baseUrl}/api/v1/knowledge/drafts`, headers: adminHeaders },
      { url: `${info.baseUrl}/api/v1/drafts/${draft.id}/review`, headers: adminHeaders },
      { url: `${info.baseUrl}/api/v1/workstreams/${ws.id}/generate-closure-summary`, headers: adminHeaders },
      { url: `${info.baseUrl}/api/v1/workstreams/${ws.id}/reopen`, headers: adminHeaders },
      { url: `${info.baseUrl}/api/v1/nodes/node-v1/files/open`, headers: adminHeaders },
      { url: `${info.baseUrl}/api/v1/sessions/${sess.id}/files/open`, headers: adminHeaders },
    ];
    for (const ep of nullEndpoints) {
      const res = await fetch(ep.url, {
        method: "POST",
        headers: ep.headers,
        body: "null",
      });
      expect(res.status, `Expected 400 for JSON null on ${ep.url}`).toBe(400);
    }

    // MCP also rejects `[null]` and `[]` with 400
    for (const badMcp of ["[null]", "[]", "123", "{bad"]) {
      const res = await fetch(`${info.baseUrl}/mcp/v1/sessions/${sess.id}`, {
        method: "POST",
        headers: { authorization: `Bearer ${mcpToken}`, "content-type": "application/json" },
        body: badMcp,
      });
      expect(res.status, `Expected 400 for MCP body=${badMcp}`).toBe(400);
    }
  });

  it("Fix 9 [P1]: blocks filesystem root projects, non-admin offline project bypass, root promotion in files-preview, and relative cwd", async () => {
    expect(isFilesystemRootPath("linux", "/")).toBe(true);
    expect(isFilesystemRootPath("linux", "///")).toBe(true);
    expect(isFilesystemRootPath("linux", "/a/..")).toBe(true);
    expect(isFilesystemRootPath("win32", "C:\\")).toBe(true);
    expect(isFilesystemRootPath("win32", "C:/")).toBe(true);
    expect(isFilesystemRootPath("win32", "\\\\server\\share")).toBe(true);
    expect(isFilesystemRootPath("linux", "/srv/repo")).toBe(false);
    expect(isFilesystemRootPath("win32", "C:\\Users\\dev\\repo")).toBe(false);

    const { hub, info, adminHeaders } = await startHub();
    const fullDevice = await pairDevice(info.baseUrl, adminHeaders, ["full"]);
    const deviceHeaders = {
      authorization: `Bearer ${fullDevice.deviceToken}`,
      "content-type": "application/json",
    };

    hub.orchestrator.upsertNode({
      id: "node-empty-roots",
      name: "Offline Empty Roots",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-empty",
      capabilities: {
        acpProviders: ["mock-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [],
      status: "offline",
    });

    hub.orchestrator.upsertNode({
      id: "node-win-empty",
      name: "Offline Win Empty",
      platform: "win32",
      arch: "x64",
      publicKey: "pk-win",
      capabilities: {
        acpProviders: ["mock-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [],
      status: "offline",
    });

    // 1. Filesystem root repoPath rejected with 400 INVALID_PATH even for admin
    for (const [nodeId, repoPath] of [
      ["node-empty-roots", "/"],
      ["node-empty-roots", "///"],
      ["node-empty-roots", "/tmp/.."],
      ["node-win-empty", "C:\\"],
      ["node-win-empty", "C:/"],
      ["node-win-empty", "\\\\server\\share"],
    ] as const) {
      const res = await fetch(`${info.baseUrl}/api/v1/projects`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ name: "Root Bypass", nodeId, repoPath }),
      });
      expect(res.status, `Expected 400 for ${nodeId}:${repoPath}`).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("INVALID_PATH");
    }

    // 2. Non-admin device cannot register project on offline node with empty allowedRoots
    const devProjRes = await fetch(`${info.baseUrl}/api/v1/projects`, {
      method: "POST",
      headers: deviceHeaders,
      body: JSON.stringify({
        name: "Offline Unverified",
        nodeId: "node-empty-roots",
        repoPath: "/srv/some-repo",
      }),
    });
    expect(devProjRes.status).toBe(403);
    expect(((await devProjRes.json()) as { error: string }).error).toBe("FORBIDDEN_SCOPE");

    // 3. When node.allowedRoots is empty (unrestricted default), files-preview forwards to the node
    //    (which is offline in this unit test -> 503 NODE_OFFLINE, while sensitive paths remain hard-blocked on node)
    hub.orchestrator.createProject({
      name: "Legacy Root Row",
      nodeId: "node-empty-roots",
      repoPath: "/",
      defaultBranch: "main",
    });
    const rootBypassPreview = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-empty-roots/files/preview?path=${encodeURIComponent("/etc/passwd")}`,
      { headers: adminHeaders },
    );
    expect(rootBypassPreview.status).toBe(503);
    expect(((await rootBypassPreview.json()) as { error: string }).error).toBe(
      "NODE_OFFLINE",
    );

    // 4. Relative cwd on /files/preview is rejected with 400 INVALID_PATH
    const relCwdRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-empty-roots/files/preview?path=README.md&cwd=relative/subdir`,
      { headers: adminHeaders },
    );
    expect(relCwdRes.status).toBe(400);
    expect(((await relCwdRes.json()) as { error: string }).error).toBe("INVALID_PATH");
  });

  it("Fix 10 [P1]: blocks cross-scheme CORS, validates Host in resolveRequestBaseUrl, omits artifact storagePath, returns 404 on missing .blob, and 401 on .extra token", async () => {
    const { hub, info, adminHeaders } = await startHub({ host: "0.0.0.0" });

    // 1. Cross-scheme CORS rejection
    expect(hub.isOriginAllowed("http://hub.internal:8787", "hub.internal:8787", "https:")).toBe(false);
    expect(hub.isOriginAllowed("https://hub.internal:8787", "hub.internal:8787", "http:")).toBe(false);
    expect(hub.isOriginAllowed("https://hub.internal:8787", "hub.internal:8787", "https:")).toBe(true);
    expect(hub.isOriginAllowed("http://hub.internal:8787", "hub.internal:8787", "http:")).toBe(true);
    expect(hub.isOriginAllowed(`http://127.0.0.1:${info.port}`, `127.0.0.1:${info.port}`, "https:")).toBe(false);
    expect(hub.isOriginAllowed("tauri://localhost", "hub.internal:8787", "https:")).toBe(true);

    // Live HTTP OPTIONS preflight with cross-scheme Origin (http:// against loopback https proxy) -> 403
    const crossSchemeOpt = await sendHttpRequest({
      port: info.port,
      method: "OPTIONS",
      path: "/api/v1/nodes",
      headers: {
        host: "hub.internal.local",
        origin: "http://hub.internal.local",
        "x-forwarded-proto": "https",
      },
    });
    expect(crossSchemeOpt.status).toBe(403);
    expect(crossSchemeOpt.headers["access-control-allow-origin"]).toBeUndefined();

    // Matching scheme (https:// against loopback https proxy) -> 204 allowed
    const sameSchemeOpt = await sendHttpRequest({
      port: info.port,
      method: "OPTIONS",
      path: "/api/v1/nodes",
      headers: {
        host: "hub.internal.local",
        origin: "https://hub.internal.local",
        "x-forwarded-proto": "https",
      },
    });
    expect(sameSchemeOpt.status).toBe(204);
    expect(sameSchemeOpt.headers["access-control-allow-origin"]).toBe("https://hub.internal.local");

    // 2. Host header URL validation in resolveRequestBaseUrl
    expect(
      hub.resolveRequestBaseUrl({ host: "198.51.100.22:8787", xForwardedProto: "https" }),
    ).toBe("https://198.51.100.22:8787");
    for (const badHost of [
      "evil.example/injected",
      "user:pass@evil.example",
      "evil.example?foo=bar",
      "evil.example#frag",
      "bad host:8787",
      "evil.example:99999",
    ]) {
      expect(hub.resolveRequestBaseUrl({ host: badHost })).toBe(hub.baseUrl);
    }

    // 3. POST /api/v1/artifacts omits storagePath
    const uploadRes = await fetch(`${info.baseUrl}/api/v1/artifacts`, {
      method: "POST",
      headers: {
        authorization: adminHeaders.authorization,
        "content-type": "text/plain",
      },
      body: "hello artifact",
    });
    expect(uploadRes.status).toBe(201);
    const uploadJson = (await uploadRes.json()) as {
      artifact: Record<string, unknown> & { id: string };
      token: string;
    };
    expect(uploadJson.artifact.storagePath).toBeUndefined();
    expect("storagePath" in uploadJson.artifact).toBe(false);

    // 4. Trailing .extra artifact token returns 401
    const extraTokenRes = await fetch(
      `${info.baseUrl}/api/v1/artifacts/${encodeURIComponent(uploadJson.artifact.id)}?token=${encodeURIComponent(`${uploadJson.token}.extra`)}`,
    );
    expect(extraTokenRes.status).toBe(401);

    // 5. Missing backing .blob file returns 404 (never 500)
    const meta = hub.artifacts.getMeta(uploadJson.artifact.id);
    expect(meta).not.toBeNull();
    rmSync(meta!.storagePath, { force: true });
    const missingBlobRes = await fetch(
      `${info.baseUrl}/api/v1/artifacts/${encodeURIComponent(uploadJson.artifact.id)}?token=${encodeURIComponent(uploadJson.token)}`,
    );
    expect(missingBlobRes.status).toBe(404);
  });

  it("permits real loopback HTTP custom quota gateway on PUT + POST /test + refresh under local_only/intranet_only/lan_with_relay while still blocking IMDS", async () => {
    const { createServer } = await import("node:http");
    const quotaGateway = createServer((req, res) => {
      if (req.url === "/v1/quota") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            planType: "LocalGateway",
            windows: [{ id: "main", label: "Gateway Credits", remainingPercent: 77.5 }],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => quotaGateway.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          quotaGateway.close(() => resolve());
          quotaGateway.closeAllConnections?.();
        }),
    );
    const addr = quotaGateway.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const loopbackUrl = `http://127.0.0.1:${port}/v1/quota`;

    for (const boundary of ["local_only", "intranet_only", "lan_with_relay"] as const) {
      const { info, adminHeaders } = await startHub({ networkBoundary: boundary });
      const putRes = await fetch(`${info.baseUrl}/api/v1/cli-quota/custom-providers`, {
        method: "PUT",
        headers: adminHeaders,
        body: JSON.stringify({
          id: "local-gw",
          displayName: "Local Gateway",
          enabled: true,
          scope: "hub",
          kind: "http_json",
          url: loopbackUrl,
          method: "GET",
          responseFormat: "nous_v1",
        }),
      });
      expect(putRes.status, `PUT failed under ${boundary}`).toBe(200);

      const testRes = await fetch(
        `${info.baseUrl}/api/v1/cli-quota/custom-providers/local-gw/test`,
        { method: "POST", headers: adminHeaders },
      );
      expect(testRes.status, `POST /test failed under ${boundary}`).toBe(200);
      const testJson = (await testRes.json()) as {
        ok: boolean;
        reading: { status: string; windows: Array<{ remainingPercent: number }> };
      };
      expect(testJson.ok, `probe ok expected under ${boundary}`).toBe(true);
      expect(testJson.reading.status).toBe("ok");
      expect(testJson.reading.windows[0]?.remainingPercent).toBe(77.5);

      const refreshRes = await fetch(`${info.baseUrl}/api/v1/providers/quota/refresh`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ nodeId: "hub", provider: "local-gw", force: true }),
      });
      expect(refreshRes.status, `refresh failed under ${boundary}`).toBe(200);
      const refreshJson = (await refreshRes.json()) as {
        readings: Array<{ provider: string; status: string }>;
      };
      expect(refreshJson.readings.find((r) => r.provider === "local-gw")?.status).toBe("ok");

      // Cloud IMDS MUST remain hard-blocked even under lan_with_relay
      for (const imdsUrl of [
        "http://169.254.169.254/latest/meta-data/",
        "http://100.100.100.200/latest/meta-data/",
        "http://metadata.google.internal/computeMetadata/v1/",
      ]) {
        const blocked = await fetch(`${info.baseUrl}/api/v1/cli-quota/custom-providers`, {
          method: "PUT",
          headers: adminHeaders,
          body: JSON.stringify({
            id: "imds-bad",
            displayName: "IMDS",
            scope: "hub",
            kind: "http_json",
            url: imdsUrl,
          }),
        });
        expect(blocked.status).toBe(400);
        expect(((await blocked.json()) as { error: string }).error).toBe("SSRF_URL_BLOCKED");
      }
    }
  });
});
