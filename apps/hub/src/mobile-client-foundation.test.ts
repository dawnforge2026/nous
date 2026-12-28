import { createDecipheriv, createHmac, randomBytes } from "node:crypto";
import net, { type AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  createBlindRelayServer,
  E2eeRelayPeerClient,
  generateIdentityKeyPair,
  signDevicePairing,
  type BlindRelayObservedFrame,
} from "@nous/cloud-relay";
import { CLOUD_PORT_FORBIDDEN_BY_BOUNDARY } from "@nous/protocol";
import { HubServer } from "./hub-server.js";
import { buildPairingDirectUrls } from "./routes/devices-and-sync.js";

const cleanupCallbacks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanupCallbacks.splice(0).reverse()) {
    await fn();
  }
});

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

function seedCluster(hub: HubServer) {
  const node = hub.orchestrator.upsertNode({
    id: "node_mobile_1",
    name: "Mobile Test Node",
    platform: "linux",
    arch: "x64",
    publicKey: "pub_mobile_test",
    capabilities: {
      acpProviders: ["codex-acp"],
      herdrCore: false,
      agentBrowser: false,
      osSandbox: "none",
      cow: "none",
    },
    status: "online",
  });
  const bot = hub.orchestrator.createBot({
    name: "MobileBot",
    defaultNodeId: node.id,
    defaultProvider: "codex-acp",
    defaultModel: "gpt-5.4",
    homeDir: "/tmp/nous-mobile-test-bot",
  });
  const sessA = hub.orchestrator.createSession({
    botId: bot.id,
    title: "Session Alpha",
    continuityBrief: "HEAVY_CONTINUITY_BRIEF_".repeat(400),
  });
  const sessB = hub.orchestrator.createSession({
    botId: bot.id,
    title: "Session Beta",
  });
  return { node, bot, sessA, sessB };
}

describe("@nous/hub Mobile Client Foundation: Dual Opt-In, QR Pairing, Delta Sync, Selective /ws/ui, E2EE Tunnel & Push", () => {
  it("enforces explicit dual opt-in on work profile while intranet_only ALWAYS fails closed", async () => {
    const relay = createBlindRelayServer({ host: "127.0.0.1", port: 0 });
    const relayInfo = await relay.start();
    cleanupCallbacks.push(() => relay.stop());

    // work + intranet_only + allowManagedProfileRelay: true -> MUST THROW
    expect(
      () =>
        new HubServer({
          dbPath: ":memory:",
          profileName: "work",
          networkBoundary: "intranet_only",
          relay: {
            enabled: true,
            relayUrl: relayInfo.url,
            allowLocalInsecureWs: true,
            allowManagedProfileRelay: true,
          },
        }),
    ).toThrow(new RegExp(CLOUD_PORT_FORBIDDEN_BY_BOUNDARY));

    // work + lan_with_relay WITHOUT allowManagedProfileRelay -> MUST THROW
    expect(
      () =>
        new HubServer({
          dbPath: ":memory:",
          profileName: "work",
          networkBoundary: "lan_with_relay",
          relay: {
            enabled: true,
            relayUrl: relayInfo.url,
            allowLocalInsecureWs: true,
          },
        }),
    ).toThrow(new RegExp(CLOUD_PORT_FORBIDDEN_BY_BOUNDARY));

    // work + lan_with_relay + allowManagedProfileRelay: true -> ALLOWED!
    const dualOptInHub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: "dual-optin-token",
      profileName: "work",
      networkBoundary: "lan_with_relay",
      relay: {
        enabled: true,
        relayUrl: relayInfo.url,
        allowLocalInsecureWs: true,
        allowManagedProfileRelay: true,
      },
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    await dualOptInHub.start();
    cleanupCallbacks.push(() => dualOptInHub.stop());
    expect(dualOptInHub.cloudPortAllowed).toBe(true);
    expect(dualOptInHub.cloudPort.kind).toBe("e2ee_relay");
    expect(dualOptInHub.cloudPort.getStatus().state).toBe("connected");

    // intranet_only Hub issues QR ticket with relay === null
    const intranetHub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: "intranet-token",
      profileName: "work",
      networkBoundary: "intranet_only",
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    const intranetInfo = await intranetHub.start();
    cleanupCallbacks.push(() => intranetHub.stop());
    const ticketRes = await fetch(`${intranetInfo.baseUrl}/api/v1/devices/pairing-tickets`, {
      method: "POST",
      headers: { authorization: "Bearer intranet-token", "content-type": "application/json" },
      body: JSON.stringify({ ttlSec: 60 }),
    });
    expect(ticketRes.status).toBe(201);
    const ticketJson = (await ticketRes.json()) as { qrPayload: { relay: unknown; networkBoundary: string } };
    expect(ticketJson.qrPayload.relay).toBeNull();
    expect(ticketJson.qrPayload.networkBoundary).toBe("intranet_only");
  });

  it("runs full E2EE Business Tunnel E2E: QR pairing, single-use guard, mobile bootstrap, delta sync, selective /ws/ui, >512 KiB HTTP chunking, 600 KiB blob upload, and instant revoke", async () => {
    const observedFrames: BlindRelayObservedFrame[] = [];
    const relay = createBlindRelayServer({
      host: "127.0.0.1",
      port: 0,
      onOpaqueFrame: (f) => observedFrames.push(f),
    });
    const relayInfo = await relay.start();
    cleanupCallbacks.push(() => relay.stop());

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: "admin-mobile-e2e-token",
      profileName: "home",
      networkBoundary: "lan_with_relay",
      relay: {
        enabled: true,
        relayUrl: relayInfo.url,
        allowLocalInsecureWs: true,
      },
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    const hubInfo = await hub.start();
    cleanupCallbacks.push(() => hub.stop());
    const adminHeaders = {
      authorization: "Bearer admin-mobile-e2e-token",
      "content-type": "application/json",
    };

    const { sessA, sessB } = seedCluster(hub);

    // 1. Issue 60s QR Pairing Ticket
    const ticketRes = await fetch(`${hubInfo.baseUrl}/api/v1/devices/pairing-tickets`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ ttlSec: 60, hubName: "Home Mobile Hub" }),
    });
    expect(ticketRes.status).toBe(201);
    const ticketJson = (await ticketRes.json()) as {
      ticket: string;
      expiresAt: number;
      qrPayload: {
        v: number;
        hubName: string;
        relay: { url: string; roomId: string; hubFingerprint: string; hubPublicKeyPem: string };
      };
    };
    expect(ticketJson.qrPayload.v).toBe(1);
    expect(ticketJson.qrPayload.relay.url).toBe(relayInfo.url);

    // 2. Pair mobile device via pre-auth POST /api/v1/devices/pair (no bearer token!)
    const phoneIdentity = generateIdentityKeyPair();
    const pairSig = signDevicePairing({
      identity: phoneIdentity,
      ticket: ticketJson.ticket,
      label: "iPhone 16 Pro",
      platform: "ios",
    });

    // Wrong signature rejected first (does not consume ticket)
    const badSigRes = await fetch(`${hubInfo.baseUrl}/api/v1/devices/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ticket: ticketJson.ticket,
        label: "iPhone 16 Pro",
        platform: "ios",
        publicKeyPem: phoneIdentity.publicKeyPem,
        signatureB64: Buffer.alloc(64, 0x11).toString("base64"),
      }),
    });
    expect(badSigRes.status).toBe(401);

    // Valid pair succeeds and activates both client_devices and relay_peers in 1 step!
    const pairRes = await fetch(`${hubInfo.baseUrl}/api/v1/devices/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ticket: ticketJson.ticket,
        label: "iPhone 16 Pro",
        platform: "ios",
        publicKeyPem: phoneIdentity.publicKeyPem,
        signatureB64: pairSig,
      }),
    });
    expect(pairRes.status).toBe(201);
    const pairJson = (await pairRes.json()) as {
      device: { deviceId: string; label: string; platform: string; status: string };
      deviceToken: string;
      hubFingerprint: string;
      latestSyncSeq: number;
    };
    expect(pairJson.device.status).toBe("active");
    expect(pairJson.deviceToken).toMatch(/^nous_dev_/);
    expect(pairJson.hubFingerprint).toBe(ticketJson.qrPayload.relay.hubFingerprint);
    expect(pairJson.latestSyncSeq).toBeGreaterThan(0);

    // Reusing the same ticket MUST fail!
    const reuseRes = await fetch(`${hubInfo.baseUrl}/api/v1/devices/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ticket: ticketJson.ticket,
        label: "iPhone 16 Pro",
        platform: "ios",
        publicKeyPem: phoneIdentity.publicKeyPem,
        signatureB64: pairSig,
      }),
    });
    expect(reuseRes.status).toBe(401);

    // Device token works on control-plane read APIs, but CANNOT mint pairing tickets or revoke devices!
    const devHeaders = {
      authorization: `Bearer ${pairJson.deviceToken}`,
      "content-type": "application/json",
    };
    const devBootRes = await fetch(`${hubInfo.baseUrl}/api/v1/bootstrap?view=mobile`, {
      headers: devHeaders,
    });
    expect(devBootRes.status).toBe(200);
    const devMintAttempt = await fetch(`${hubInfo.baseUrl}/api/v1/devices/pairing-tickets`, {
      method: "POST",
      headers: devHeaders,
      body: JSON.stringify({}),
    });
    expect(devMintAttempt.status).toBe(403);
    const devRevokeAttempt = await fetch(
      `${hubInfo.baseUrl}/api/v1/devices/${pairJson.device.deviceId}/revoke`,
      { method: "POST", headers: devHeaders },
    );
    expect(devRevokeAttempt.status).toBe(403);

    // Open a direct /ws/ui socket authenticated with the device token to verify revoke code 4001
    const directWsUrl = `${hubInfo.baseUrl.replace("http://", "ws://")}/ws/ui?token=${encodeURIComponent(pairJson.deviceToken)}`;
    const directWs = new WebSocket(directWsUrl);
    const directWsMessages: Array<Record<string, unknown>> = [];
    let directWsCloseInfo: { code: number; reason: string } | null = null;
    directWs.on("message", (raw) => {
      directWsMessages.push(JSON.parse(raw.toString()) as Record<string, unknown>);
    });
    directWs.on("close", (code, reason) => {
      directWsCloseInfo = { code, reason: reason.toString() };
    });
    await waitFor(() => directWsMessages.some((m) => (m.event as { type?: string })?.type === "hello"));
    cleanupCallbacks.push(() => {
      try {
        directWs.close();
      } catch {
        // ignore
      }
    });

    // 3. Connect phone over E2EE Blind Relay (zero static apiToken crosses relay!)
    const peerClient = new E2eeRelayPeerClient({
      relayUrl: ticketJson.qrPayload.relay.url,
      allowLocalInsecureWs: true,
      peerIdentity: phoneIdentity,
      hubPublicKeyPem: ticketJson.qrPayload.relay.hubPublicKeyPem,
      roomId: ticketJson.qrPayload.relay.roomId,
    });
    const peerDisconnects: string[] = [];
    peerClient.onDisconnected((reason) => peerDisconnects.push(reason));
    await peerClient.connect();
    cleanupCallbacks.push(() => peerClient.close());

    // 3a. Tunnel ping/pong
    const pong = await peerClient.pingTunnel();
    expect(pong.serverTimestamp).toBeGreaterThan(0);

    // 3b. Mobile bootstrap over E2EE relay
    const bootRes = await peerClient.requestHttp("GET", "/api/v1/bootstrap?view=mobile");
    expect(bootRes.status).toBe(200);
    const bootJson = bootRes.json<{
      latestSyncSeq: number;
      networkBoundary: string;
      sessions: Array<{ id: string; continuityBrief: string | null }>;
    }>();
    expect(bootJson.networkBoundary).toBe("lan_with_relay");
    expect(bootJson.latestSyncSeq).toBeGreaterThan(0);
    const mobileSessA = bootJson.sessions.find((s) => s.id === sessA.id);
    expect(mobileSessA?.continuityBrief).toBeNull(); // Trimmed in ?view=mobile!

    // 3c. Delta Sync over E2EE relay
    const syncCursor = bootJson.latestSyncSeq;
    const newWs = hub.orchestrator.createWorkstream({ title: "Delta Sync Workstream" });
    hub.orchestrator.createDecisionRequest({
      sessionId: sessA.id,
      title: "Deploy target",
      question: "Which env?",
      options: [
        { id: "staging", label: "Staging" },
        { id: "prod", label: "Production" },
      ],
    });
    const deltaRes = await peerClient.requestHttp(
      "GET",
      `/api/v1/sync/delta?afterSyncSeq=${syncCursor}&limit=100`,
    );
    expect(deltaRes.status).toBe(200);
    const deltaJson = deltaRes.json<{
      reset: boolean;
      latestSyncSeq: number;
      upserts: { workstreams: Array<{ id: string }> };
      inbox: { pendingDecisions: Array<{ title: string }> } | null;
    }>();
    expect(deltaJson.reset).toBe(false);
    expect(deltaJson.latestSyncSeq).toBeGreaterThan(syncCursor);
    expect(deltaJson.upserts.workstreams.some((w) => w.id === newWs.id)).toBe(true);
    expect(deltaJson.inbox?.pendingDecisions.some((d) => d.title === "Deploy target")).toBe(true);

    // 3d. Virtual /ws/ui over E2EE relay with `active_only` ephemeral filtering
    const vwsMessages: Array<Record<string, unknown>> = [];
    const vws = await peerClient.openVirtualWs("/ws/ui");
    vws.onMessage((data) => {
      vwsMessages.push(JSON.parse(data) as Record<string, unknown>);
    });
    await waitFor(() => vwsMessages.some((m) => (m.event as { type?: string })?.type === "hello"));

    vws.send({ type: "subscribe", activeSessionId: sessA.id, ephemeralMode: "active_only" });
    await waitFor(() =>
      vwsMessages.some((m) => (m.event as { type?: string })?.type === "subscribed"),
    );

    // Emit ephemeral deltas on sessA (SHOULD arrive) and sessB (MUST BE FILTERED OUT)
    hub.eventBus.emitDelta({
      sessionId: sessB.id,
      runId: "run_b",
      generation: 1,
      delta: { type: "text_delta", text: "FILTERED_OUT_SESSION_B_TEXT" },
      timestamp: Date.now(),
    });
    hub.eventBus.emitDelta({
      sessionId: sessA.id,
      runId: "run_a",
      generation: 1,
      delta: { type: "text_delta", text: "DELIVERED_SESSION_A_TEXT" },
      timestamp: Date.now(),
    });
    // Durable event on sessB MUST STILL be delivered (annotated with syncSeq)!
    hub.eventBus.emitDurable({
      seq: 999,
      eventId: "evt_dur_b",
      sessionId: sessB.id,
      turnIndex: 1,
      generation: 1,
      kind: "assistant_final",
      payload: { finalText: "DURABLE_SESSION_B_FINAL" },
      createdAt: Date.now(),
    });

    await waitFor(
      () =>
        vwsMessages.some(
          (m) => m.scope === "ephemeral" && JSON.stringify(m).includes("DELIVERED_SESSION_A_TEXT"),
        ) &&
        vwsMessages.some(
          (m) => m.scope === "durable" && JSON.stringify(m).includes("DURABLE_SESSION_B_FINAL"),
        ),
    );
    expect(
      vwsMessages.some((m) => JSON.stringify(m).includes("FILTERED_OUT_SESSION_B_TEXT")),
    ).toBe(false);
    const durableB = vwsMessages.find(
      (m) => m.scope === "durable" && JSON.stringify(m).includes("DURABLE_SESSION_B_FINAL"),
    );
    expect(typeof durableB?.syncSeq).toBe("number");

    // 3e. 600 KiB Artifact chunked `blob_chunk` upload over E2EE relay + >512 KiB chunked HTTP download!
    const bigPayload = randomBytes(600 * 1024);
    const uploadRes = await peerClient.uploadBlob({
      data: bigPayload,
      mimeType: "image/png",
      sessionId: sessA.id,
      filename: "mobile-capture.png",
    });
    expect(uploadRes.artifact.byteSize).toBe(bigPayload.byteLength);
    const stored = hub.artifacts.readBytes(uploadRes.artifact.id);
    expect(stored?.data.equals(bigPayload)).toBe(true);

    // Download that same 600 KiB artifact via E2EE HTTP tunnel -> exercises >256 KiB `http_res_chunk` reassembly!
    const dlUrl = new URL(uploadRes.downloadUrl);
    const dlRes = await peerClient.requestHttp("GET", `${dlUrl.pathname}${dlUrl.search}`);
    expect(dlRes.status).toBe(200);
    expect(dlRes.body.equals(bigPayload)).toBe(true);

    // Confirm blind relay NEVER saw plaintext secrets or static API token
    for (const frame of observedFrames) {
      expect(frame.rawPayload).not.toContain("admin-mobile-e2e-token");
      expect(frame.rawPayload).not.toContain("DELIVERED_SESSION_A_TEXT");
      expect(frame.rawPayload).not.toContain("Delta Sync Workstream");
    }

    // 4. Instant revocation severs BOTH direct /ws/ui (code 4001) AND E2EE relay tunnel + rejects subsequent requests
    const revokeRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/devices/${pairJson.device.deviceId}/revoke`,
      { method: "POST", headers: adminHeaders },
    );
    expect(revokeRes.status).toBe(200);
    const revokeJson = (await revokeRes.json()) as { ok: boolean; closedUiSockets: number; relayPeerRevoked: boolean };
    expect(revokeJson.ok).toBe(true);
    expect(revokeJson.closedUiSockets).toBeGreaterThanOrEqual(1);
    expect(revokeJson.relayPeerRevoked).toBe(true);

    await waitFor(() => directWsCloseInfo !== null);
    expect(directWsCloseInfo!.code).toBe(4001);
    expect(directWsCloseInfo!.reason).toBe("DEVICE_REVOKED");

    await waitFor(() => peerDisconnects.includes("DEVICE_REVOKED"));

    // Subsequent HTTP with revoked deviceToken MUST return 401
    const postRevokeHttp = await fetch(`${hubInfo.baseUrl}/api/v1/bootstrap?view=mobile`, {
      headers: devHeaders,
    });
    expect(postRevokeHttp.status).toBe(401);

    // Reconnecting E2EE relay with revoked identity MUST fail
    const reconnectClient = new E2eeRelayPeerClient({
      relayUrl: ticketJson.qrPayload.relay.url,
      allowLocalInsecureWs: true,
      peerIdentity: phoneIdentity,
      hubPublicKeyPem: ticketJson.qrPayload.relay.hubPublicKeyPem,
      roomId: ticketJson.qrPayload.relay.roomId,
    });
    await expect(reconnectClient.connect()).rejects.toThrow(/HANDSHAKE_REJECTED:PEER_REVOKED/);
    await reconnectClient.close();
  }, 20_000);

  it("dispatches AES-256-CBC encrypted Bark pushes, signed Webhooks, APNs stub, and redacts secrets on GET", async () => {
    const pushRequests: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const mockPushFetch: typeof fetch = async (input, init) => {
      const headersObj: Record<string, string> = {};
      if (init?.headers) {
        new Headers(init.headers).forEach((v, k) => {
          headersObj[k.toLowerCase()] = v;
        });
      }
      pushRequests.push({
        url: String(input),
        headers: headersObj,
        body: typeof init?.body === "string" ? init.body : "",
      });
      return new Response(JSON.stringify({ code: 200, message: "success" }), { status: 200 });
    };

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: "push-admin-token",
      profileName: "home",
      networkBoundary: "lan_with_relay",
      pushFetch: mockPushFetch,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    const info = await hub.start();
    cleanupCallbacks.push(() => hub.stop());
    const adminHeaders = {
      authorization: "Bearer push-admin-token",
      "content-type": "application/json",
    };

    const { sessA } = seedCluster(hub);

    // Pair a Bark device
    const barkId = generateIdentityKeyPair();
    const ticketRes = await fetch(`${info.baseUrl}/api/v1/devices/pairing-tickets`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ ttlSec: 60 }),
    });
    const { ticket } = (await ticketRes.json()) as { ticket: string };
    const pairRes = await fetch(`${info.baseUrl}/api/v1/devices/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ticket,
        label: "Bark iPhone",
        platform: "ios",
        publicKeyPem: barkId.publicKeyPem,
        signatureB64: signDevicePairing({
          identity: barkId,
          ticket,
          label: "Bark iPhone",
          platform: "ios",
        }),
      }),
    });
    const { device: barkDevice, deviceToken: barkDevToken } = (await pairRes.json()) as {
      device: { deviceId: string };
      deviceToken: string;
    };

    const aesKeyBuf = randomBytes(32);
    const aesKeyB64 = aesKeyBuf.toString("base64");
    const barkDeviceKey = "secret_bark_key_9988";

    // Device configures its own Bark push channel using its own deviceToken
    const putPushRes = await fetch(
      `${info.baseUrl}/api/v1/devices/${barkDevice.deviceId}/push`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${barkDevToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          provider: "bark",
          endpointUrl: "https://bark.example.org",
          deviceKeyOrToken: barkDeviceKey,
          encryptionKeyB64: aesKeyB64,
          events: ["turn_completed", "approval_req", "decision_requested"],
          deepLinkScheme: "nous",
          enabled: true,
        }),
      },
    );
    expect(putPushRes.status).toBe(200);

    // GET /push MUST redact secrets!
    const getPushRes = await fetch(
      `${info.baseUrl}/api/v1/devices/${barkDevice.deviceId}/push`,
      { headers: adminHeaders },
    );
    expect(getPushRes.status).toBe(200);
    const getPushRaw = await getPushRes.text();
    expect(getPushRaw).not.toContain(barkDeviceKey);
    expect(getPushRaw).not.toContain(aesKeyB64);
    const getPushJson = JSON.parse(getPushRaw) as {
      configured: boolean;
      channel: { hasDeviceKeyOrToken: boolean; deviceKeyHint: string; hasEncryptionKey: boolean };
    };
    expect(getPushJson.configured).toBe(true);
    expect(getPushJson.channel.hasDeviceKeyOrToken).toBe(true);
    expect(getPushJson.channel.deviceKeyHint).toBe("****9988");
    expect(getPushJson.channel.hasEncryptionKey).toBe(true);

    // Trigger live approval_req durable event -> verify Bark AES-256-CBC encrypted delivery!
    hub.orchestrator.recordApprovalRequest({
      approvalId: "appr_push_1",
      sessionId: sessA.id,
      runId: "run_push_1",
      generation: 1,
      source: "hub_controlled_tool",
      level: "L2",
      toolName: "nous_channel_send",
      summary: "CONFIDENTIAL_PUSH_SECRET_BODY",
      createdAt: Date.now(),
    });

    await waitFor(() => pushRequests.length === 1);
    const barkCall = pushRequests[0]!;
    expect(barkCall.url).toBe("https://bark.example.org/push");
    // Plaintext MUST NEVER appear on the wire!
    expect(barkCall.body).not.toContain("CONFIDENTIAL_PUSH_SECRET_BODY");
    expect(barkCall.body).not.toContain("nous://open");

    const barkWire = JSON.parse(barkCall.body) as {
      device_key: string;
      ciphertext: string;
      iv: string;
    };
    expect(barkWire.device_key).toBe(barkDeviceKey);
    expect(Buffer.from(barkWire.iv, "utf8").byteLength).toBe(16);

    // Decrypt AES-256-CBC PKCS7 payload and verify exact Bark fields & deep link
    const decipher = createDecipheriv("aes-256-cbc", aesKeyBuf, Buffer.from(barkWire.iv, "utf8"));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(barkWire.ciphertext, "base64")),
      decipher.final(),
    ]).toString("utf8");
    const decryptedJson = JSON.parse(decrypted) as {
      title: string;
      body: string;
      group: string;
      level: string;
      url: string;
    };
    expect(decryptedJson.group).toBe("Nous");
    expect(decryptedJson.level).toBe("timeSensitive");
    expect(decryptedJson.body).toContain("CONFIDENTIAL_PUSH_SECRET_BODY");
    expect(decryptedJson.url).toContain(`nous://open?`);
    expect(decryptedJson.url).toContain(`session=${sessA.id}`);
    expect(decryptedJson.url).toContain("kind=approval_req");

    // Verify signed Webhook provider via POST /push/test
    const webhookSecret = "whsec_test_1234";
    await fetch(`${info.baseUrl}/api/v1/devices/${barkDevice.deviceId}/push`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({
        provider: "webhook",
        endpointUrl: "https://hooks.example.org/mobile",
        deviceKeyOrToken: webhookSecret,
        encryptionKeyB64: null,
      }),
    });
    const testWebhookRes = await fetch(
      `${info.baseUrl}/api/v1/devices/${barkDevice.deviceId}/push/test`,
      { method: "POST", headers: adminHeaders },
    );
    expect(testWebhookRes.status).toBe(200);
    expect(pushRequests.length).toBe(2);
    const whCall = pushRequests[1]!;
    const expectedSig = `sha256=${createHmac("sha256", webhookSecret).update(whCall.body, "utf8").digest("hex")}`;
    expect(whCall.headers["x-nous-signature"]).toBe(expectedSig);

    // Verify APNs stub returns clean typed interface error
    await fetch(`${info.baseUrl}/api/v1/devices/${barkDevice.deviceId}/push`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({
        provider: "apns",
        endpointUrl: null,
        deviceKeyOrToken: "apns_device_token_hex",
      }),
    });
    const apnsTestRes = await fetch(
      `${info.baseUrl}/api/v1/devices/${barkDevice.deviceId}/push/test`,
      { method: "POST", headers: adminHeaders },
    );
    expect(apnsTestRes.status).toBe(200);
    const apnsJson = (await apnsTestRes.json()) as { ok: boolean; provider: string; stub: boolean; error: string };
    expect(apnsJson).toMatchObject({
      ok: false,
      provider: "apns",
      stub: true,
      error: "APNS_PROVIDER_NOT_CONFIGURED",
    });
  });

  it("does not crash HubServer.start() when relayUrl is offline at boot, serves /api/v1/health, reports lastError, and reconnects automatically when relay comes online", async () => {
    // Reserve an ephemeral loopback port that is currently offline
    const probe = net.createServer();
    await new Promise<void>((resolveListen) => probe.listen(0, "127.0.0.1", resolveListen));
    const offlinePort = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolveClose) => probe.close(() => resolveClose()));

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: "resilient-boot-token",
      profileName: "home",
      networkBoundary: "lan_with_relay",
      relay: {
        enabled: true,
        relayUrl: `ws://127.0.0.1:${offlinePort}`,
        allowLocalInsecureWs: true,
        reconnectIntervalMs: 200,
      },
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });

    // HubServer.start() MUST succeed even though relay is unreachable at boot
    const hubInfo = await hub.start();
    cleanupCallbacks.push(() => hub.stop());

    const authHeaders = { authorization: "Bearer resilient-boot-token" };

    // Local control plane /api/v1/health MUST remain 200 OK
    const healthRes = await fetch(`${hubInfo.baseUrl}/api/v1/health`, { headers: authHeaders });
    expect(healthRes.status).toBe(200);

    // /api/v1/relay/status MUST report degraded state + non-empty lastError
    const statusBeforeRes = await fetch(`${hubInfo.baseUrl}/api/v1/relay/status`, {
      headers: authHeaders,
    });
    expect(statusBeforeRes.status).toBe(200);
    const statusBefore = (await statusBeforeRes.json()) as {
      state: string;
      lastError: string | null;
      enabled: boolean;
    };
    expect(statusBefore.enabled).toBe(true);
    expect(["disconnected", "error", "connecting"]).toContain(statusBefore.state);
    expect(typeof statusBefore.lastError).toBe("string");
    expect(statusBefore.lastError!.length).toBeGreaterThan(0);

    // Bring the blind relay online on the previously offline port -> CloudPort MUST reconnect automatically
    const lateRelay = createBlindRelayServer({ host: "127.0.0.1", port: offlinePort });
    await lateRelay.start();
    cleanupCallbacks.push(() => lateRelay.stop());

    await waitFor(() => hub.cloudPort.getStatus().state === "connected", 6_000);

    const statusAfterRes = await fetch(`${hubInfo.baseUrl}/api/v1/relay/status`, {
      headers: authHeaders,
    });
    expect(statusAfterRes.status).toBe(200);
    const statusAfter = (await statusAfterRes.json()) as {
      state: string;
      lastError: string | null;
    };
    expect(statusAfter.state).toBe("connected");
    expect(statusAfter.lastError).toBeNull();
  }, 15_000);

  it("orders non-loopback LAN directUrls ahead of loopback URLs in pairing tickets", async () => {
    // 1. Deterministic unit test of buildPairingDirectUrls with synthetic network interfaces
    const ordered = buildPairingDirectUrls(
      ["http://127.0.0.1:8788", "http://localhost:8788"],
      {
        lo0: [
          {
            address: "127.0.0.1",
            netmask: "255.0.0.0",
            family: "IPv4",
            mac: "00:00:00:00:00:00",
            internal: true,
            cidr: "127.0.0.1/8",
          },
        ],
        en0: [
          {
            address: "192.168.1.42",
            netmask: "255.255.255.0",
            family: "IPv4",
            mac: "aa:bb:cc:dd:ee:ff",
            internal: false,
            cidr: "192.168.1.42/24",
          },
          {
            address: "169.254.10.20",
            netmask: "255.255.0.0",
            family: "IPv4",
            mac: "aa:bb:cc:dd:ee:ff",
            internal: false,
            cidr: "169.254.10.20/16",
          },
          {
            address: "fe80::1",
            netmask: "ffff:ffff:ffff:ffff::",
            family: "IPv6",
            mac: "aa:bb:cc:dd:ee:ff",
            internal: false,
            cidr: "fe80::1/64",
            scopeid: 4,
          },
        ],
      },
    );
    expect(ordered).toEqual([
      "http://192.168.1.42:8788",
      "http://127.0.0.1:8788",
      "http://localhost:8788",
    ]);

    // 2. Explicit non-loopback publicBaseUrl stays first, followed by LAN interfaces, then loopback
    const withPublic = buildPairingDirectUrls(
      ["http://127.0.0.1:8788", "https://hub.example.org"],
      {
        en0: [
          {
            address: "192.168.1.42",
            netmask: "255.255.255.0",
            family: "IPv4",
            mac: "aa:bb:cc:dd:ee:ff",
            internal: false,
            cidr: "192.168.1.42/24",
          },
        ],
      },
    );
    expect(withPublic[0]).toBe("https://hub.example.org");
    expect(withPublic[1]).toBe("http://192.168.1.42:8788");
    expect(withPublic[2]).toBe("http://127.0.0.1:8788");

    // 3. Live Hub POST /api/v1/devices/pairing-tickets places any non-loopback URLs strictly before loopback URLs
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: "lan-order-token",
      profileName: "home",
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    const info = await hub.start();
    cleanupCallbacks.push(() => hub.stop());

    const res = await fetch(`${info.baseUrl}/api/v1/devices/pairing-tickets`, {
      method: "POST",
      headers: {
        authorization: "Bearer lan-order-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ ttlSec: 60 }),
    });
    expect(res.status).toBe(201);
    const json = (await res.json()) as { qrPayload: { directUrls: string[] } };
    expect(json.qrPayload.directUrls.length).toBeGreaterThan(0);

    let seenLoopback = false;
    for (const u of json.qrPayload.directUrls) {
      const host = new URL(u).hostname;
      const isLoop = host === "127.0.0.1" || host === "localhost" || host === "::1";
      if (isLoop) {
        seenLoopback = true;
      } else {
        expect(seenLoopback).toBe(false);
      }
    }
  });
});
