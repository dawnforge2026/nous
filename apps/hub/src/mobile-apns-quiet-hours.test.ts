import { generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as http2 from "node:http2";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { generateIdentityKeyPair, signDevicePairing } from "@nous/cloud-relay";
import {
  APNS_CATEGORY_APPROVAL_HARD_L2,
  APNS_CATEGORY_APPROVAL_SOFT_L2,
  APNS_CATEGORY_DECISION_PROMPT,
  resolveApnsInteractiveCategory,
} from "./services/apns-provider.js";
import {
  APNS_JWT_CACHE_TTL_MS,
  createApnsJwt,
  HubServer,
  isInQuietHours,
  NodeHttp2ApnsProvider,
  resolveApnsProviderConfigFromEnv,
} from "./hub-server.js";

const cleanupCallbacks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanupCallbacks.splice(0).reverse()) {
    await fn();
  }
});

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function generateEcP256PemPair(): { privateKeyPem: string; publicKeyPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  return {
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

interface CapturedApnsRequest {
  method: string;
  path: string;
  headers: http2.IncomingHttpHeaders;
  body: {
    aps: {
      alert: { title: string; subtitle?: string; body: string };
      sound: string;
      badge?: number;
      "interruption-level": string;
      "thread-id"?: string;
      category?: string;
    };
    nous: {
      deepLink: string;
      hub: string;
      sessionId: string;
      kind: string;
      entityId?: string;
      approvalId?: string;
      decisionId?: string;
      riskTier?: string;
      workstreamId?: string;
      botName?: string;
    };
  };
}

async function startMockApnsServer(
  responder?: (req: CapturedApnsRequest) => {
    status: number;
    apnsId?: string;
    body?: Record<string, unknown>;
  },
): Promise<{
  baseUrl: string;
  requests: CapturedApnsRequest[];
  close: () => Promise<void>;
}> {
  const requests: CapturedApnsRequest[] = [];
  const server = http2.createServer();
  const activeSessions = new Set<http2.ServerHttp2Session>();
  server.on("session", (sess) => {
    activeSessions.add(sess);
    sess.on("close", () => activeSessions.delete(sess));
  });
  server.on("stream", (stream, headers) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    });
    stream.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const captured: CapturedApnsRequest = {
        method: String(headers[":method"] ?? ""),
        path: String(headers[":path"] ?? ""),
        headers,
        body: JSON.parse(rawBody),
      };
      requests.push(captured);
      const reply = responder
        ? responder(captured)
        : { status: 200, apnsId: `apns-${requests.length}` };
      stream.respond({
        ":status": reply.status,
        ...(reply.apnsId ? { "apns-id": reply.apnsId } : {}),
        ...(reply.body ? { "content-type": "application/json" } : {}),
      });
      stream.end(reply.body ? JSON.stringify(reply.body) : undefined);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: async () => {
      for (const s of activeSessions) {
        s.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function pairTestDevice(baseUrl: string, adminToken: string, label: string) {
  const ticketRes = await fetch(`${baseUrl}/api/v1/devices/pairing-tickets`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ ttlSec: 60, scopes: ["full"] }),
  });
  expect(ticketRes.status).toBe(201);
  const { ticket } = (await ticketRes.json()) as { ticket: string };

  const identity = generateIdentityKeyPair();
  const pairRes = await fetch(`${baseUrl}/api/v1/devices/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      ticket,
      label,
      platform: "ios",
      publicKeyPem: identity.publicKeyPem,
      signatureB64: signDevicePairing({
        identity,
        ticket,
        label,
        platform: "ios",
      }),
    }),
  });
  expect(pairRes.status).toBe(201);
  return (await pairRes.json()) as {
    device: {
      deviceId: string;
      label: string;
      fingerprint: string;
      publicKeyPem: string;
      scopes: string[];
    };
    deviceToken: string;
  };
}

describe("Native HTTP/2 APNs Provider, Quiet Hours (DND), Rich Push & Token Rotation", () => {
  it("generates valid ES256 APNs JWTs verified via crypto.verify, caches for 50 minutes, and resolves config from env", () => {
    const { privateKeyPem, publicKeyPem } = generateEcP256PemPair();
    const { token, issuedAtSec } = createApnsJwt({
      teamId: "TEAM123456",
      keyId: "KEY9876543",
      privateKeyPem,
      issuedAtSec: 1_700_000_000,
    });

    const parts = token.split(".");
    expect(parts).toHaveLength(3);
    const [headerB64, claimsB64, sigB64] = parts as [string, string, string];
    expect(JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8"))).toEqual({
      alg: "ES256",
      kid: "KEY9876543",
    });
    expect(JSON.parse(Buffer.from(claimsB64, "base64url").toString("utf8"))).toEqual({
      iss: "TEAM123456",
      iat: 1_700_000_000,
    });
    expect(issuedAtSec).toBe(1_700_000_000);

    const rawSig = Buffer.from(sigB64, "base64url");
    expect(rawSig.byteLength).toBe(64); // IEEE P1363 raw r||s for P-256
    const verified = verify(
      "sha256",
      Buffer.from(`${headerB64}.${claimsB64}`, "utf8"),
      { key: publicKeyPem, dsaEncoding: "ieee-p1363" },
      rawSig,
    );
    expect(verified).toBe(true);

    // 50-minute JWT cache reuse
    let fakeNow = 1_700_000_000_000;
    const provider = new NodeHttp2ApnsProvider({
      teamId: "TEAM123456",
      keyId: "KEY9876543",
      privateKeyPem,
      bundleId: "dev.nous.mobile",
      now: () => fakeNow,
    });
    const jwt1 = provider.getJwt();
    fakeNow += APNS_JWT_CACHE_TTL_MS - 1_000; // 49m59s later
    expect(provider.getJwt()).toBe(jwt1);
    fakeNow += 1_000; // exactly 50m00s later -> must rotate
    const jwt2 = provider.getJwt();
    expect(jwt2).not.toBe(jwt1);

    // Env resolution from NOUS_APNS_PRIVATE_KEY_PATH
    const tmpDir = mkdtempSync(join(tmpdir(), "nous-apns-env-"));
    cleanupCallbacks.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const keyPath = join(tmpDir, "AuthKey.p8");
    writeFileSync(keyPath, privateKeyPem, "utf8");
    const envCfg = resolveApnsProviderConfigFromEnv({
      NOUS_APNS_TEAM_ID: "TEAM123456",
      NOUS_APNS_KEY_ID: "KEY9876543",
      NOUS_APNS_BUNDLE_ID: "dev.nous.mobile",
      NOUS_APNS_PRIVATE_KEY_PATH: keyPath,
      NOUS_APNS_SANDBOX: "true",
    });
    expect(envCfg).toMatchObject({
      teamId: "TEAM123456",
      keyId: "KEY9876543",
      bundleId: "dev.nous.mobile",
      sandbox: true,
    });
    expect(envCfg?.privateKeyPem).toBe(privateKeyPem.trim());
  });

  it("delivers real HTTP/2 APNs requests with Hard L2 time-sensitive interruption, badge, nous deepLink, and handles 410 Unregistered / 400 BadDeviceToken", async () => {
    const { privateKeyPem, publicKeyPem } = generateEcP256PemPair();
    const deviceTokenHex = "0123456789abcdef".repeat(4); // 64 hex chars
    const badTokenHex = "deadbeef".repeat(8);

    const mockServer = await startMockApnsServer((req) => {
      if (req.path.endsWith(badTokenHex)) {
        return {
          status: 410,
          apnsId: "apns-unreg-1",
          body: { reason: "Unregistered", timestamp: 1_700_000_123_000 },
        };
      }
      if (req.path.endsWith("bbbbbbbb")) {
        return {
          status: 400,
          apnsId: "apns-bad-1",
          body: { reason: "BadDeviceToken" },
        };
      }
      return { status: 200, apnsId: "apns-ok-1" };
    });
    cleanupCallbacks.push(() => mockServer.close());

    const provider = new NodeHttp2ApnsProvider({
      teamId: "TEAM123456",
      keyId: "KEY9876543",
      privateKeyPem,
      bundleId: "dev.nous.mobile",
      baseUrlOverride: mockServer.baseUrl,
    });
    cleanupCallbacks.push(() => provider.close());

    // 1. Hard L2 approval -> time-sensitive + priority 10 + badge + rich nous metadata
    const hardRes = await provider.send({
      deviceToken: deviceTokenHex,
      title: "Approval Needed · Coder",
      subtitle: "Deploy PR #99",
      body: "Push to protected branch main",
      badge: 3,
      deepLinkUrl: "nous://open?hub=home&session=sess_1&kind=approval_req&entityId=appr_1&workstreamId=ws_1",
      interruptionLevel: "time-sensitive",
      category: "approval_req",
      payload: {
        kind: "approval_req",
        hubId: "home",
        sessionId: "sess_1",
        title: "Approval Needed · Coder",
        subtitle: "Deploy PR #99",
        body: "Push to protected branch main",
        urgent: true,
        isHardL2: true,
        entityId: "appr_1",
        workstreamId: "ws_1",
        botName: "Coder",
        badge: 3,
        timestamp: Date.now(),
      },
    });
    expect(hardRes).toMatchObject({ ok: true, status: 200, apnsId: "apns-ok-1" });
    expect(mockServer.requests).toHaveLength(1);

    const captured = mockServer.requests[0]!;
    expect(captured.method).toBe("POST");
    expect(captured.path).toBe(`/3/device/${deviceTokenHex}`);
    expect(captured.headers["apns-topic"]).toBe("dev.nous.mobile");
    expect(captured.headers["apns-push-type"]).toBe("alert");
    expect(captured.headers["apns-priority"]).toBe("10");

    // Verify ES256 bearer JWT cryptographically on received request
    const authHeader = String(captured.headers.authorization ?? "");
    expect(authHeader.startsWith("bearer ")).toBe(true);
    const jwt = authHeader.slice("bearer ".length);
    const [h, c, s] = jwt.split(".") as [string, string, string];
    expect(
      verify(
        "sha256",
        Buffer.from(`${h}.${c}`, "utf8"),
        { key: publicKeyPem, dsaEncoding: "ieee-p1363" },
        Buffer.from(s, "base64url"),
      ),
    ).toBe(true);

    expect(captured.body.aps).toMatchObject({
      alert: {
        title: "Approval Needed · Coder",
        subtitle: "Deploy PR #99",
        body: "Push to protected branch main",
      },
      sound: "default",
      badge: 3,
      "interruption-level": "time-sensitive",
      "thread-id": "sess_1",
      category: APNS_CATEGORY_APPROVAL_HARD_L2,
    });
    expect(captured.body.nous).toEqual({
      deepLink: "nous://open?hub=home&session=sess_1&kind=approval_req&entityId=appr_1&workstreamId=ws_1",
      hub: "home",
      sessionId: "sess_1",
      kind: "approval_req",
      entityId: "appr_1",
      approvalId: "appr_1",
      riskTier: "hard_l2",
      workstreamId: "ws_1",
      botName: "Coder",
    });

    // 2. Non-urgent turn_completed -> active + priority 5
    const normalRes = await provider.send({
      deviceToken: deviceTokenHex,
      title: "Coder",
      body: "All checks passed.",
      badge: 0,
      deepLinkUrl: "nous://open?hub=home&session=sess_1&kind=turn_completed",
      interruptionLevel: "active",
      category: "turn_completed",
      payload: {
        kind: "turn_completed",
        hubId: "home",
        sessionId: "sess_1",
        title: "Coder",
        body: "All checks passed.",
        urgent: false,
        isHardL2: false,
        badge: 0,
        timestamp: Date.now(),
      },
    });
    expect(normalRes.ok).toBe(true);
    expect(mockServer.requests[1]!.headers["apns-priority"]).toBe("5");
    expect(mockServer.requests[1]!.body.aps["interruption-level"]).toBe("active");

    // 3. 410 Unregistered structured error
    const unregRes = await provider.send({
      deviceToken: badTokenHex,
      title: "Test",
      body: "Expired device",
      deepLinkUrl: "nous://open?hub=home&session=sess_1&kind=turn_completed",
      interruptionLevel: "active",
      category: "turn_completed",
      payload: {
        kind: "turn_completed",
        hubId: "home",
        sessionId: "sess_1",
        title: "Test",
        body: "Expired device",
        urgent: false,
        timestamp: Date.now(),
      },
    });
    expect(unregRes).toMatchObject({
      ok: false,
      status: 410,
      apnsId: "apns-unreg-1",
      reason: "Unregistered",
      invalidToken: true,
      unregistered: true,
      timestamp: 1_700_000_123_000,
      error: "APNS_410_Unregistered",
    });

    // 4. 400 BadDeviceToken structured error
    const badRes = await provider.send({
      deviceToken: "bbbbbbbb",
      title: "Test",
      body: "Bad device token",
      deepLinkUrl: "nous://open?hub=home&session=sess_1&kind=turn_completed",
      interruptionLevel: "active",
      category: "turn_completed",
      payload: {
        kind: "turn_completed",
        hubId: "home",
        sessionId: "sess_1",
        title: "Test",
        body: "Bad device token",
        urgent: false,
        timestamp: Date.now(),
      },
    });
    expect(badRes).toMatchObject({
      ok: false,
      status: 400,
      reason: "BadDeviceToken",
      invalidToken: true,
      unregistered: false,
      error: "APNS_400_BadDeviceToken",
    });
  });

  it("evaluates isInQuietHours accurately for daytime windows, overnight wrap-around, and IANA timezones", () => {
    // Daytime window 09:00 -> 17:00 UTC
    const daytime = {
      enabled: true,
      startHour: 9,
      startMinute: 0,
      endHour: 17,
      endMinute: 0,
      timezone: "UTC",
      bypassHardL2: true,
    };
    expect(isInQuietHours(daytime, Date.parse("2026-12-28T08:59:00Z"))).toBe(false);
    expect(isInQuietHours(daytime, Date.parse("2026-12-28T09:00:00Z"))).toBe(true);
    expect(isInQuietHours(daytime, Date.parse("2026-12-28T13:30:00Z"))).toBe(true);
    expect(isInQuietHours(daytime, Date.parse("2026-12-28T17:00:00Z"))).toBe(false);
    expect(isInQuietHours({ ...daytime, enabled: false }, Date.parse("2026-12-28T13:30:00Z"))).toBe(false);

    // Overnight wrap-around 23:00 -> 07:30 in Asia/Shanghai (UTC+8) vs UTC
    const overnightShanghai = {
      enabled: true,
      startHour: 23,
      startMinute: 0,
      endHour: 7,
      endMinute: 30,
      timezone: "Asia/Shanghai",
      bypassHardL2: true,
    };
    const overnightUtc = { ...overnightShanghai, timezone: "UTC" };

    // 15:30 UTC == 23:30 Asia/Shanghai -> quiet in Shanghai, NOT quiet in UTC
    const ts2330Shanghai = Date.parse("2026-12-28T15:30:00Z");
    expect(isInQuietHours(overnightShanghai, ts2330Shanghai)).toBe(true);
    expect(isInQuietHours(overnightUtc, ts2330Shanghai)).toBe(false);

    // 23:15 UTC == 07:15 Asia/Shanghai -> quiet in BOTH Shanghai and UTC
    const ts0715Shanghai = Date.parse("2026-12-28T23:15:00Z");
    expect(isInQuietHours(overnightShanghai, ts0715Shanghai)).toBe(true);
    expect(isInQuietHours(overnightUtc, ts0715Shanghai)).toBe(true);

    // 23:30 UTC == 07:30 Asia/Shanghai -> end boundary exclusive in Shanghai, quiet in UTC
    const ts0730Shanghai = Date.parse("2026-12-28T23:30:00Z");
    expect(isInQuietHours(overnightShanghai, ts0730Shanghai)).toBe(false);
    expect(isInQuietHours(overnightUtc, ts0730Shanghai)).toBe(true);

    // 04:00 UTC == 12:00 Asia/Shanghai -> outside in Shanghai, quiet in UTC
    const ts1200Shanghai = Date.parse("2026-12-28T04:00:00Z");
    expect(isInQuietHours(overnightShanghai, ts1200Shanghai)).toBe(false);
    expect(isInQuietHours(overnightUtc, ts1200Shanghai)).toBe(true);
  });

  it("enforces NO_REPLY suppression, secret redaction, quiet hours + Hard L2 bypass, per-session mute, and browser_takeover_req / terminal_attention_opened rich pushes", async () => {
    const { privateKeyPem } = generateEcP256PemPair();
    const mockApns = await startMockApnsServer();
    cleanupCallbacks.push(() => mockApns.close());

    // Start clock at 12:00 Asia/Shanghai (04:00 UTC) - outside 23:00 -> 07:30 Shanghai quiet window
    let currentClockMs = Date.parse("2026-12-28T04:00:00Z");

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: "rich-push-admin",
      profileName: "home",
      networkBoundary: "local_only",
      apnsConfig: {
        teamId: "TEAM123456",
        keyId: "KEY9876543",
        privateKeyPem,
        bundleId: "dev.nous.mobile",
        baseUrlOverride: mockApns.baseUrl,
      },
      pushNow: () => currentClockMs,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    const info = await hub.start();
    cleanupCallbacks.push(() => hub.stop());

    // Register node, bot, workstream, and session
    hub.orchestrator.upsertNode({
      id: "node-push-1",
      name: "Dev MacBook",
      platform: "darwin",
      arch: "arm64",
      publicKey: "pub-key",
      status: "online",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: true,
        agentBrowser: true,
        osSandbox: "none",
        cow: "none",
      },
    });
    const bot = hub.orchestrator.createBot({
      id: "bot-push-1",
      name: "Sentinel",
      defaultNodeId: "node-push-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: "/tmp/bot-sentinel",
      permissionPolicy: "L1",
    });
    const ws = hub.orchestrator.createWorkstream({
      title: "Mobile Push Launch",
      briefMd: "Ship APNs and DND",
    });
    const sess = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId: "node-push-1",
      title: "Release Audit",
      workstreamId: ws.id,
    });

    const { device, deviceToken } = await pairTestDevice(
      info.baseUrl,
      "rich-push-admin",
      "Owner iPhone",
    );
    const devHeaders = {
      authorization: `Bearer ${deviceToken}`,
      "content-type": "application/json",
    };
    const deviceHexToken = "abcdef0123456789".repeat(4);

    // Configure APNs push channel with Quiet Hours (23:00 -> 07:30 Asia/Shanghai, bypassHardL2: true)
    const putRes = await fetch(`${info.baseUrl}/api/v1/devices/${device.deviceId}/push`, {
      method: "PUT",
      headers: devHeaders,
      body: JSON.stringify({
        provider: "apns",
        deviceKeyOrToken: deviceHexToken,
        quietHours: {
          enabled: true,
          startHour: 23,
          startMinute: 0,
          endHour: 7,
          endMinute: 30,
          timezone: "Asia/Shanghai",
          bypassHardL2: true,
        },
        enabled: true,
      }),
    });
    expect(putRes.status).toBe(200);
    const putJson = (await putRes.json()) as {
      channel: {
        quietHours: { enabled: boolean; timezone: string; bypassHardL2: boolean };
        mutedSessionIds: string[];
      };
    };
    expect(putJson.channel.quietHours).toMatchObject({
      enabled: true,
      timezone: "Asia/Shanghai",
      bypassHardL2: true,
    });
    expect(putJson.channel.mutedSessionIds).toEqual([]);

    // 1. NO_REPLY MUST NEVER push
    hub.eventBus.emitDurable({
      seq: 1,
      eventId: "evt_noreply_1",
      sessionId: sess.id,
      turnIndex: 1,
      generation: 1,
      kind: "assistant_final",
      payload: { finalText: "  `NO_REPLY`  " },
      createdAt: currentClockMs,
    });
    await hub.flushMobilePush();
    expect(mockApns.requests).toHaveLength(0);

    // 2. Secret strings in body MUST be redacted before leaving Hub
    const fakeSecret = ["ghp", "1234567890abcdefghij123456"].join("_");
    const fakeSk = ["sk", "ant", "api03", "secretvalue1234567890"].join("-");
    hub.eventBus.emitDurable({
      seq: 2,
      eventId: "evt_secret_1",
      sessionId: sess.id,
      turnIndex: 2,
      generation: 1,
      kind: "assistant_final",
      payload: { finalText: `Leaked keys ${fakeSecret} and ${fakeSk} in output` },
      createdAt: currentClockMs,
    });
    await waitFor(() => mockApns.requests.length === 1);
    const redactedPush = mockApns.requests[0]!;
    expect(redactedPush.body.aps.alert.body).not.toContain(fakeSecret);
    expect(redactedPush.body.aps.alert.body).not.toContain(fakeSk);
    expect(redactedPush.body.aps.alert.body).toContain("[REDACTED");
    expect(redactedPush.body.nous.workstreamId).toBe(ws.id);
    expect(redactedPush.body.nous.botName).toBe("Sentinel");

    // 3. browser_takeover_req dispatched with entityId + live badge >= 1
    const takeover = hub.orchestrator.createBrowserTakeover({
      sessionId: sess.id,
      nodeId: "node-push-1",
      profileId: "default",
      origin: "bot_request",
      hintUrl: "https://example.org/login",
      reason: "Complete SSO sign-in",
    });
    await waitFor(() => mockApns.requests.length === 2);
    const takeoverPush = mockApns.requests[1]!;
    expect(takeoverPush.body.nous.kind).toBe("browser_takeover_req");
    expect(takeoverPush.body.nous.entityId).toBe(takeover.id);
    expect(takeoverPush.body.nous.workstreamId).toBe(ws.id);
    expect(takeoverPush.body.nous.deepLink).toContain(`entityId=${takeover.id}`);
    expect(takeoverPush.body.aps.badge).toBeGreaterThanOrEqual(1);

    // 4. terminal_attention_opened dispatched with entityId + live badge >= 2
    const taReconcile = hub.orchestrator.reconcileTerminalStatusSnapshot(
      "node-push-1",
      [
        {
          address: "term-build-1",
          name: "build-shell",
          agent: "codex",
          state: "waiting_input",
          snippet: "Confirm deployment target? [y/N]",
        },
      ],
      currentClockMs,
    );
    expect(taReconcile.opened).toHaveLength(1);
    const openedTa = taReconcile.opened[0]!;
    hub.eventBus.emitDurable({
      seq: 3,
      eventId: "evt_ta_1",
      sessionId: "",
      turnIndex: 0,
      generation: 0,
      kind: "terminal_attention_updated",
      payload: {
        nodeId: "node-push-1",
        nodeName: "Dev MacBook",
        opened: [{ ...openedTa, nodeName: "Dev MacBook" }],
        updated: [],
        resolved: [],
        openCount: 1,
      },
      createdAt: currentClockMs,
    });
    await waitFor(() => mockApns.requests.length === 3);
    const taPush = mockApns.requests[2]!;
    expect(taPush.body.nous.kind).toBe("terminal_attention_opened");
    expect(taPush.body.nous.entityId).toBe(openedTa.id);
    expect(taPush.body.nous.deepLink).toContain(`entityId=${openedTa.id}`);
    expect(taPush.body.aps.badge).toBeGreaterThanOrEqual(2);

    // 5. Mute session via REST POST /push/mute-session -> suppresses normal push, Hard L2 bypasses
    const muteRes = await fetch(
      `${info.baseUrl}/api/v1/devices/${device.deviceId}/push/mute-session`,
      {
        method: "POST",
        headers: devHeaders,
        body: JSON.stringify({ sessionId: sess.id, muted: true }),
      },
    );
    expect(muteRes.status).toBe(200);
    const muteJson = (await muteRes.json()) as { channel: { mutedSessionIds: string[] } };
    expect(muteJson.channel.mutedSessionIds).toContain(sess.id);

    hub.eventBus.emitDurable({
      seq: 4,
      eventId: "evt_muted_1",
      sessionId: sess.id,
      turnIndex: 3,
      generation: 1,
      kind: "assistant_final",
      payload: { finalText: "Should be muted" },
      createdAt: currentClockMs,
    });
    await hub.flushMobilePush();
    expect(mockApns.requests).toHaveLength(3); // suppressed!

    // Hard L2 approval bypasses mute when bypassHardL2 is true
    hub.orchestrator.recordApprovalRequest({
      approvalId: "appr_hard_bypass_1",
      sessionId: sess.id,
      runId: "run_1",
      generation: 1,
      source: "hub_controlled_tool",
      level: "L2",
      riskTier: "hard_l2",
      denyAllowSession: true,
      toolName: "nous_channel_send",
      summary: "Send external broadcast",
      createdAt: currentClockMs,
    });
    await waitFor(() => mockApns.requests.length === 4);
    expect(mockApns.requests[3]!.body.aps["interruption-level"]).toBe("time-sensitive");
    expect(mockApns.requests[3]!.body.nous.entityId).toBe("appr_hard_bypass_1");

    // Unmute session, then advance clock into Shanghai Quiet Hours (23:30 Asia/Shanghai == 15:30 UTC)
    const unmuteRes = await fetch(
      `${info.baseUrl}/api/v1/devices/${device.deviceId}/push/mute-session`,
      {
        method: "POST",
        headers: devHeaders,
        body: JSON.stringify({ sessionId: sess.id, muted: false }),
      },
    );
    expect(unmuteRes.status).toBe(200);
    currentClockMs = Date.parse("2026-12-28T15:30:00Z");

    // Normal push suppressed during Quiet Hours
    hub.eventBus.emitDurable({
      seq: 5,
      eventId: "evt_qh_suppressed",
      sessionId: sess.id,
      turnIndex: 4,
      generation: 1,
      kind: "assistant_final",
      payload: { finalText: "Nightly build complete" },
      createdAt: currentClockMs,
    });
    await hub.flushMobilePush();
    expect(mockApns.requests).toHaveLength(4);

    // Hard L2 bypasses Quiet Hours when bypassHardL2: true
    hub.orchestrator.recordApprovalRequest({
      approvalId: "appr_qh_hard_1",
      sessionId: sess.id,
      runId: "run_2",
      generation: 1,
      source: "hub_controlled_tool",
      level: "L2",
      riskTier: "hard_l2",
      denyAllowSession: true,
      toolName: "git_push_dangerous",
      summary: "Force push requested",
      createdAt: currentClockMs,
    });
    await waitFor(() => mockApns.requests.length === 5);
    expect(mockApns.requests[4]!.body.nous.entityId).toBe("appr_qh_hard_1");

    // Set bypassHardL2: false -> even Hard L2 is suppressed during Quiet Hours
    await fetch(`${info.baseUrl}/api/v1/devices/${device.deviceId}/push`, {
      method: "PUT",
      headers: devHeaders,
      body: JSON.stringify({
        provider: "apns",
        quietHours: {
          enabled: true,
          startHour: 23,
          startMinute: 0,
          endHour: 7,
          endMinute: 30,
          timezone: "Asia/Shanghai",
          bypassHardL2: false,
        },
      }),
    });
    hub.orchestrator.recordApprovalRequest({
      approvalId: "appr_qh_hard_blocked",
      sessionId: sess.id,
      runId: "run_3",
      generation: 1,
      source: "hub_controlled_tool",
      level: "L2",
      riskTier: "hard_l2",
      denyAllowSession: true,
      toolName: "git_push_dangerous",
      summary: "Should be silenced by DND",
      createdAt: currentClockMs,
    });
    await hub.flushMobilePush();
    expect(mockApns.requests).toHaveLength(5);
  });

  it("supports GET /api/v1/devices/me, PATCH /api/v1/devices/:id, and zero-downtime POST /api/v1/devices/:id/rotate-token preserving push config", async () => {
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: "rotate-admin-token",
      profileName: "home",
      networkBoundary: "lan_with_relay",
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    const info = await hub.start();
    cleanupCallbacks.push(() => hub.stop());

    const adminHeaders = {
      authorization: "Bearer rotate-admin-token",
      "content-type": "application/json",
    };

    const { device, deviceToken: oldToken } = await pairTestDevice(
      info.baseUrl,
      "rotate-admin-token",
      "Original Phone",
    );

    // Configure push channel + quiet hours + muted session before rotation
    const putPush = await fetch(`${info.baseUrl}/api/v1/devices/${device.deviceId}/push`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${oldToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        provider: "bark",
        endpointUrl: "https://bark.example.org",
        deviceKeyOrToken: "bark_key_preserve_1234",
        quietHours: {
          enabled: true,
          startHour: 22,
          startMinute: 0,
          endHour: 8,
          endMinute: 0,
          timezone: "UTC",
          bypassHardL2: true,
        },
        mutedSessionIds: ["sess_muted_preserve"],
      }),
    });
    expect(putPush.status).toBe(200);

    // GET /api/v1/devices/me rejects Hub admin token cleanly
    const adminMe = await fetch(`${info.baseUrl}/api/v1/devices/me`, {
      headers: { authorization: "Bearer rotate-admin-token" },
    });
    expect(adminMe.status).toBe(400);

    // GET /api/v1/devices/me works with device token and includes push summary
    const meBefore = await fetch(`${info.baseUrl}/api/v1/devices/me`, {
      headers: { authorization: `Bearer ${oldToken}` },
    });
    expect(meBefore.status).toBe(200);
    const meBeforeJson = (await meBefore.json()) as {
      device: { deviceId: string; label: string; fingerprint: string; scopes: string[] };
      push: { provider: string; mutedSessionIds: string[]; quietHours: { enabled: boolean } };
    };
    expect(meBeforeJson.device.deviceId).toBe(device.deviceId);
    expect(meBeforeJson.device.label).toBe("Original Phone");
    expect(meBeforeJson.push.provider).toBe("bark");
    expect(meBeforeJson.push.mutedSessionIds).toEqual(["sess_muted_preserve"]);

    // PATCH /api/v1/devices/:id: device can rename label, CANNOT change scopes
    const selfRename = await fetch(`${info.baseUrl}/api/v1/devices/${device.deviceId}`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${oldToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ label: "Renamed Phone" }),
    });
    expect(selfRename.status).toBe(200);
    expect(((await selfRename.json()) as { device: { label: string } }).device.label).toBe(
      "Renamed Phone",
    );

    const selfEscalate = await fetch(`${info.baseUrl}/api/v1/devices/${device.deviceId}`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${oldToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ scopes: ["full", "admin"] }),
    });
    expect(selfEscalate.status).toBe(403);

    // Admin CAN update device scopes
    const adminScopeRes = await fetch(`${info.baseUrl}/api/v1/devices/${device.deviceId}`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({ scopes: ["read_only"] }),
    });
    expect(adminScopeRes.status).toBe(200);
    expect(((await adminScopeRes.json()) as { device: { scopes: string[] } }).device.scopes).toEqual([
      "read_only",
    ]);

    // POST /api/v1/devices/:id/rotate-token
    const rotateRes = await fetch(
      `${info.baseUrl}/api/v1/devices/${device.deviceId}/rotate-token`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${oldToken}` },
      },
    );
    expect(rotateRes.status).toBe(200);
    const rotated = (await rotateRes.json()) as {
      device: { deviceId: string; fingerprint: string; publicKeyPem: string; label: string };
      deviceToken: string;
    };
    expect(rotated.device.deviceId).toBe(device.deviceId);
    expect(rotated.device.fingerprint).toBe(device.fingerprint);
    expect(rotated.device.publicKeyPem).toBe(device.publicKeyPem);
    expect(rotated.device.label).toBe("Renamed Phone");
    expect(rotated.deviceToken).toMatch(/^nous_dev_[a-f0-9]{64}$/);
    expect(rotated.deviceToken).not.toBe(oldToken);

    // Old token immediately gets 401
    const oldMe = await fetch(`${info.baseUrl}/api/v1/devices/me`, {
      headers: { authorization: `Bearer ${oldToken}` },
    });
    expect(oldMe.status).toBe(401);

    // New token immediately gets 200 on GET /api/v1/devices/me and push config is intact!
    const newMe = await fetch(`${info.baseUrl}/api/v1/devices/me`, {
      headers: { authorization: `Bearer ${rotated.deviceToken}` },
    });
    expect(newMe.status).toBe(200);
    const newMeJson = (await newMe.json()) as {
      device: { deviceId: string; label: string; fingerprint: string; scopes: string[] };
      push: {
        provider: string;
        deviceKeyHint: string;
        quietHours: { enabled: boolean; startHour: number };
        mutedSessionIds: string[];
      };
    };
    expect(newMeJson.device.deviceId).toBe(device.deviceId);
    expect(newMeJson.device.fingerprint).toBe(device.fingerprint);
    expect(newMeJson.device.scopes).toEqual(["read_only"]);
    expect(newMeJson.push).toMatchObject({
      provider: "bark",
      deviceKeyHint: "****1234",
      quietHours: { enabled: true, startHour: 22 },
      mutedSessionIds: ["sess_muted_preserve"],
    });
  });

  it("assigns explicit interactive aps.category for soft_l2, hard_l2, missing/unknown riskTier fail-safe, and decision_requested", async () => {
    const { privateKeyPem } = generateEcP256PemPair();
    const deviceTokenHex = "0123456789abcdef".repeat(4);

    const mockServer = await startMockApnsServer();
    cleanupCallbacks.push(() => mockServer.close());

    const provider = new NodeHttp2ApnsProvider({
      teamId: "TEAM123456",
      keyId: "KEY9876543",
      privateKeyPem,
      bundleId: "dev.nous.mobile",
      baseUrlOverride: mockServer.baseUrl,
    });
    cleanupCallbacks.push(() => provider.close());

    // 1. Soft L2 approval (explicit riskTier: "soft_l2") -> NOUS_APPROVAL_SOFT_L2
    const softRes = await provider.send({
      deviceToken: deviceTokenHex,
      title: "Approval Needed · Coder",
      body: "Run local unit tests",
      deepLinkUrl: "nous://open?hub=home&session=sess_soft&kind=approval_req&entityId=appr_soft_1",
      interruptionLevel: "active",
      category: "approval_req",
      payload: {
        kind: "approval_req",
        hubId: "home",
        sessionId: "sess_soft",
        title: "Approval Needed · Coder",
        body: "Run local unit tests",
        urgent: true,
        riskTier: "soft_l2",
        entityId: "appr_soft_1",
        timestamp: Date.now(),
      },
    });
    expect(softRes.ok).toBe(true);
    expect(mockServer.requests[0]!.body.aps.category).toBe(APNS_CATEGORY_APPROVAL_SOFT_L2);
    expect(mockServer.requests[0]!.body.nous).toMatchObject({
      approvalId: "appr_soft_1",
      sessionId: "sess_soft",
      riskTier: "soft_l2",
    });

    // 2. Soft L2 approval coming from MobilePushService (isHardL2: false, no riskTier) -> NOUS_APPROVAL_SOFT_L2
    const softFlagRes = await provider.send({
      deviceToken: deviceTokenHex,
      title: "Approval Needed · Coder",
      body: "Edit local file",
      deepLinkUrl: "nous://open?hub=home&session=sess_soft2&kind=approval_req&entityId=appr_soft_2",
      interruptionLevel: "active",
      category: "approval_req",
      payload: {
        kind: "approval_req",
        hubId: "home",
        sessionId: "sess_soft2",
        title: "Approval Needed · Coder",
        body: "Edit local file",
        urgent: true,
        isHardL2: false,
        entityId: "appr_soft_2",
        timestamp: Date.now(),
      },
    });
    expect(softFlagRes.ok).toBe(true);
    expect(mockServer.requests[1]!.body.aps.category).toBe(APNS_CATEGORY_APPROVAL_SOFT_L2);
    expect(mockServer.requests[1]!.body.nous).toMatchObject({
      approvalId: "appr_soft_2",
      sessionId: "sess_soft2",
      riskTier: "soft_l2",
    });

    // 3. Hard L2 approval -> NOUS_APPROVAL_HARD_L2
    const hardRes = await provider.send({
      deviceToken: deviceTokenHex,
      title: "Approval Needed · Coder",
      body: "Force push main",
      deepLinkUrl: "nous://open?hub=home&session=sess_hard&kind=approval_req&entityId=appr_hard_1",
      interruptionLevel: "time-sensitive",
      category: "approval_req",
      payload: {
        kind: "approval_req",
        hubId: "home",
        sessionId: "sess_hard",
        title: "Approval Needed · Coder",
        body: "Force push main",
        urgent: true,
        riskTier: "hard_l2",
        isHardL2: true,
        entityId: "appr_hard_1",
        timestamp: Date.now(),
      },
    });
    expect(hardRes.ok).toBe(true);
    expect(mockServer.requests[2]!.body.aps.category).toBe(APNS_CATEGORY_APPROVAL_HARD_L2);
    expect(mockServer.requests[2]!.body.aps["interruption-level"]).toBe("time-sensitive");
    expect(mockServer.requests[2]!.body.nous).toMatchObject({
      approvalId: "appr_hard_1",
      sessionId: "sess_hard",
      riskTier: "hard_l2",
    });

    // 4. Missing riskTier & isHardL2 on approval_req -> FAIL-SAFE NOUS_APPROVAL_HARD_L2!
    const missingTierRes = await provider.send({
      deviceToken: deviceTokenHex,
      title: "Approval Needed · Coder",
      body: "Unclassified approval",
      deepLinkUrl: "nous://open?hub=home&session=sess_unknown&kind=approval_req&entityId=appr_missing_1",
      interruptionLevel: "active",
      category: "approval_req",
      payload: {
        kind: "approval_req",
        hubId: "home",
        sessionId: "sess_unknown",
        title: "Approval Needed · Coder",
        body: "Unclassified approval",
        urgent: true,
        entityId: "appr_missing_1",
        timestamp: Date.now(),
      },
    });
    expect(missingTierRes.ok).toBe(true);
    expect(mockServer.requests[3]!.body.aps.category).toBe(APNS_CATEGORY_APPROVAL_HARD_L2);
    expect(mockServer.requests[3]!.body.aps["interruption-level"]).toBe("time-sensitive");
    expect(mockServer.requests[3]!.body.nous.riskTier).toBe("hard_l2");

    // 5. Unknown riskTier or contradictory soft_l2 + isHardL2:true -> FAIL-SAFE NOUS_APPROVAL_HARD_L2!
    expect(
      resolveApnsInteractiveCategory("approval_req", {
        kind: "approval_req",
        hubId: "home",
        sessionId: "s1",
        title: "t",
        body: "b",
        urgent: true,
        riskTier: "weird_tier",
        timestamp: 1,
      }),
    ).toEqual({
      apsCategory: APNS_CATEGORY_APPROVAL_HARD_L2,
      isHardL2: true,
      riskTier: "hard_l2",
    });
    expect(
      resolveApnsInteractiveCategory("approval_req", {
        kind: "approval_req",
        hubId: "home",
        sessionId: "s1",
        title: "t",
        body: "b",
        urgent: true,
        riskTier: "soft_l2",
        isHardL2: true,
        timestamp: 1,
      }),
    ).toEqual({
      apsCategory: APNS_CATEGORY_APPROVAL_HARD_L2,
      isHardL2: true,
      riskTier: "hard_l2",
    });

    // 6. Decision prompt -> NOUS_DECISION_PROMPT with decisionId + sessionId
    const decisionRes = await provider.send({
      deviceToken: deviceTokenHex,
      title: "Deploy Target · Coder",
      body: "Ship to staging or production?",
      deepLinkUrl: "nous://open?hub=home&session=sess_dec&kind=decision_requested&entityId=dec_42",
      interruptionLevel: "active",
      category: "decision_requested",
      payload: {
        kind: "decision_requested",
        hubId: "home",
        sessionId: "sess_dec",
        title: "Deploy Target · Coder",
        body: "Ship to staging or production?",
        urgent: true,
        entityId: "dec_42",
        timestamp: Date.now(),
      },
    });
    expect(decisionRes.ok).toBe(true);
    expect(mockServer.requests[4]!.body.aps.category).toBe(APNS_CATEGORY_DECISION_PROMPT);
    expect(mockServer.requests[4]!.body.nous).toMatchObject({
      decisionId: "dec_42",
      sessionId: "sess_dec",
    });
  });
});
