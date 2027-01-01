import { afterEach, describe, expect, it } from "vitest";
import {
  createBlindRelayServer,
  E2eeRelayPeerClient,
  generateIdentityKeyPair,
  signDevicePairing,
} from "@nous/cloud-relay";
import {
  CLOUD_PORT_FORBIDDEN_BY_BOUNDARY,
  type ClientDeviceScope,
  type RelayPeerRecord,
} from "@nous/protocol";
import { HubServer } from "./hub-server.js";
import {
  INTERNAL_RELAY_PEER_HEADER,
  INTERNAL_RELAY_SECRET_HEADER,
} from "./services/relay-tunnel.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

async function pairClientDevice(
  baseUrl: string,
  adminToken: string,
  label: string,
  scopes: ClientDeviceScope[],
) {
  const identity = generateIdentityKeyPair();
  const ticketRes = await fetch(`${baseUrl}/api/v1/devices/pairing-tickets`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ ttlSec: 60, scopes }),
  });
  expect(ticketRes.status).toBe(201);
  const { ticket } = (await ticketRes.json()) as { ticket: string };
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
  const pairJson = (await pairRes.json()) as {
    device: { deviceId: string; scopes: ClientDeviceScope[]; fingerprint: string };
    deviceToken: string;
  };
  return { identity, device: pairJson.device, deviceToken: pairJson.deviceToken };
}

describe("@nous/hub: Relay Peer Opt-In Admin Scopes & Boundary Guards", () => {
  it("enforces opt-in admin scopes for standalone relay_peers, immediate revoke/downgrade, and PATCH validation", async () => {
    const relay = createBlindRelayServer({ host: "127.0.0.1", port: 0 });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.stop());

    const adminToken = "relay-scope-admin-token";
    const adminHeaders = {
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
    };

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: adminToken,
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
      dbMaintenanceIntervalMs: 0,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    const cloudStatus = hub.cloudPort.getStatus();
    expect(cloudStatus.state).toBe("connected");
    const hubPubPem = cloudStatus.hubPublicKeyPem!;
    const roomId = cloudStatus.roomId!;

    // 1. Pair a standalone relay_peers entry (no client_devices row) with default scopes -> ["full"]
    const standaloneId = generateIdentityKeyPair();
    const createPeerRes = await fetch(`${info.baseUrl}/api/v1/relay/peers`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        peerId: "peer_standalone_proxy",
        label: "Standalone Relay Proxy",
        publicKeyPem: standaloneId.publicKeyPem,
      }),
    });
    expect(createPeerRes.status).toBe(201);
    const createdPeerJson = (await createPeerRes.json()) as { peer: RelayPeerRecord };
    expect(createdPeerJson.peer.scopes).toEqual(["full"]);

    // Connect standalone peer over E2EE Blind Relay tunnel
    const peerClient = new E2eeRelayPeerClient({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      roomId,
      hubPublicKeyPem: hubPubPem,
      peerIdentity: standaloneId,
    });
    cleanups.push(() => peerClient.close());
    await peerClient.connect();

    // Default ["full"] standalone peer gets 403 on admin routes
    const deniedTicketRes = await peerClient.requestHttp("POST", "/api/v1/devices/pairing-tickets", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ttlSec: 60 }),
    });
    expect(deniedTicketRes.status).toBe(403);
    expect(deniedTicketRes.json<{ error: string }>().error).toBe("FORBIDDEN_SCOPE");

    const deniedCliUpdateRes = await peerClient.requestHttp(
      "POST",
      "/api/v1/nodes/node_offline_1/cli-versions/update",
      {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "codex" }),
      },
    );
    expect(deniedCliUpdateRes.status).toBe(403);
    expect(deniedCliUpdateRes.json<{ error: string }>().error).toBe("FORBIDDEN_SCOPE");

    // Non-admin peer cannot self-elevate via PATCH /api/v1/relay/peers/:peerId
    const selfElevateRes = await peerClient.requestHttp(
      "PATCH",
      "/api/v1/relay/peers/peer_standalone_proxy",
      {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scopes: ["full", "admin"] }),
      },
    );
    expect(selfElevateRes.status).toBe(403);
    expect(selfElevateRes.json<{ error: string }>().error).toBe("FORBIDDEN_SCOPE");

    // 2. Grant ["full", "admin"] via admin PATCH /api/v1/relay/peers/:peerId
    const grantRes = await fetch(`${info.baseUrl}/api/v1/relay/peers/peer_standalone_proxy`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({ label: "Admin Relay Proxy", scopes: ["full", "admin"] }),
    });
    expect(grantRes.status).toBe(200);
    const grantedJson = (await grantRes.json()) as { ok: boolean; peer: RelayPeerRecord };
    expect(grantedJson.ok).toBe(true);
    expect(grantedJson.peer.label).toBe("Admin Relay Proxy");
    expect(grantedJson.peer.scopes).toEqual(["full", "admin"]);

    // Standalone peer now succeeds on POST /api/v1/devices/pairing-tickets
    const allowedTicketRes = await peerClient.requestHttp("POST", "/api/v1/devices/pairing-tickets", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ttlSec: 60 }),
    });
    expect(allowedTicketRes.status).toBe(201);
    expect(allowedTicketRes.json<{ ticket: string }>().ticket).toMatch(/^[a-f0-9]{64}$/);

    // Standalone peer passes auth (not 403!) on POST /api/v1/nodes/:nodeId/cli-versions/update
    const allowedCliUpdateRes = await peerClient.requestHttp(
      "POST",
      "/api/v1/nodes/node_offline_1/cli-versions/update",
      {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "codex" }),
      },
    );
    expect(allowedCliUpdateRes.status).not.toBe(403);
    expect(allowedCliUpdateRes.status).not.toBe(401);

    // 3. Remove admin (back to ["full"]) -> immediately returns 403 again
    const downgradeRes = await fetch(`${info.baseUrl}/api/v1/relay/peers/peer_standalone_proxy`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({ scopes: ["full"] }),
    });
    expect(downgradeRes.status).toBe(200);
    expect(((await downgradeRes.json()) as { peer: RelayPeerRecord }).peer.scopes).toEqual(["full"]);

    const deniedAgainTicket = await peerClient.requestHttp(
      "POST",
      "/api/v1/devices/pairing-tickets",
      {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ttlSec: 60 }),
      },
    );
    expect(deniedAgainTicket.status).toBe(403);

    const deniedAgainCliUpdate = await peerClient.requestHttp(
      "POST",
      "/api/v1/nodes/node_offline_1/cli-versions/update",
      {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "codex" }),
      },
    );
    expect(deniedAgainCliUpdate.status).toBe(403);

    // 4. PATCH validation & 404 cases
    const unknownPatch = await fetch(`${info.baseUrl}/api/v1/relay/peers/peer_does_not_exist`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({ label: "Nope" }),
    });
    expect(unknownPatch.status).toBe(404);
    expect(((await unknownPatch.json()) as { error: string }).error).toBe("RELAY_PEER_NOT_FOUND");

    const emptyPatch = await fetch(`${info.baseUrl}/api/v1/relay/peers/peer_standalone_proxy`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    expect(emptyPatch.status).toBe(400);
    expect(((await emptyPatch.json()) as { error: string }).error).toBe("VALIDATION_ERROR");

    const malformedJsonPatch = await fetch(
      `${info.baseUrl}/api/v1/relay/peers/peer_standalone_proxy`,
      {
        method: "PATCH",
        headers: adminHeaders,
        body: "{bad json",
      },
    );
    expect(malformedJsonPatch.status).toBe(400);
    expect(((await malformedJsonPatch.json()) as { error: string }).error).toBe("VALIDATION_ERROR");

    // 5. Revoke peer -> immediate 401 on internal relay dispatch, handshake rejected, and PATCH returns 400 RELAY_PEER_REVOKED
    const revokeRes = await fetch(
      `${info.baseUrl}/api/v1/relay/peers/peer_standalone_proxy/revoke`,
      { method: "POST", headers: adminHeaders },
    );
    expect(revokeRes.status).toBe(200);
    await peerClient.close();

    // Verify internal relay auth immediately rejects revoked peer with 401
    const internalSecret = (
      hub as unknown as { internalRelayDispatchSecret: string }
    ).internalRelayDispatchSecret;
    const revokedDispatchRes = await hub.app.request("http://127.0.0.1/api/v1/devices", {
      method: "GET",
      headers: {
        [INTERNAL_RELAY_SECRET_HEADER]: internalSecret,
        [INTERNAL_RELAY_PEER_HEADER]: "peer_standalone_proxy",
      },
    });
    expect(revokedDispatchRes.status).toBe(401);

    // Reconnecting over E2EE relay is also rejected
    const reconnectClient = new E2eeRelayPeerClient({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      roomId,
      hubPublicKeyPem: hubPubPem,
      peerIdentity: standaloneId,
    });
    cleanups.push(() => reconnectClient.close());
    await expect(reconnectClient.connect()).rejects.toThrow("HANDSHAKE_REJECTED:PEER_REVOKED");

    // PATCH on revoked peer returns 400 RELAY_PEER_REVOKED
    const patchRevokedRes = await fetch(
      `${info.baseUrl}/api/v1/relay/peers/peer_standalone_proxy`,
      {
        method: "PATCH",
        headers: adminHeaders,
        body: JSON.stringify({ scopes: ["full", "admin"] }),
      },
    );
    expect(patchRevokedRes.status).toBe(400);
    expect(((await patchRevokedRes.json()) as { error: string }).error).toBe("RELAY_PEER_REVOKED");
  });

  it("enforces CLOUD_PORT_FORBIDDEN_BY_BOUNDARY on PATCH /api/v1/relay/peers/:peerId for intranet_only and work profiles", async () => {
    const cases: Array<{ profileName: string; networkBoundary: "intranet_only" | "local_only" }> = [
      { profileName: "home", networkBoundary: "intranet_only" },
      { profileName: "work", networkBoundary: "local_only" },
    ];

    for (const tc of cases) {
      const token = `boundary-${tc.profileName}-${tc.networkBoundary}`;
      const hub = new HubServer({
        host: "127.0.0.1",
        port: 0,
        dbPath: ":memory:",
        apiToken: token,
        profileName: tc.profileName,
        networkBoundary: tc.networkBoundary,
        artifactPruneIntervalMs: 0,
        browserLeaseSweepIntervalMs: 0,
        lifecycleResumeDelayMs: 0,
        dbMaintenanceIntervalMs: 0,
      });
      const info = await hub.start();
      cleanups.push(() => hub.stop());

      const res = await fetch(`${info.baseUrl}/api/v1/relay/peers/peer_any`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ scopes: ["full", "admin"] }),
      });
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe(
        CLOUD_PORT_FORBIDDEN_BY_BOUNDARY,
      );
    }
  });

  it("keeps client_devices with ['full', 'admin'] working over direct bearer and E2EE relay and aligns relay_peers.scopes on pair", async () => {
    const relay = createBlindRelayServer({ host: "127.0.0.1", port: 0 });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.stop());

    const adminToken = "device-admin-parity-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: adminToken,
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
      dbMaintenanceIntervalMs: 0,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    const cloudStatus = hub.cloudPort.getStatus();
    expect(cloudStatus.state).toBe("connected");

    const adminDevice = await pairClientDevice(info.baseUrl, adminToken, "Admin iPhone", [
      "full",
      "admin",
    ]);
    expect(adminDevice.device.scopes).toEqual(["full", "admin"]);

    // Verify paired relay_peers row stays aligned with entry.scopes
    const syncedPeer = hub.orchestrator.getRelayPeerByFingerprint(adminDevice.device.fingerprint);
    expect(syncedPeer).not.toBeNull();
    expect(syncedPeer?.scopes).toEqual(["full", "admin"]);

    // 1. Direct bearer token succeeds on admin routes
    const directTicketRes = await fetch(`${info.baseUrl}/api/v1/devices/pairing-tickets`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${adminDevice.deviceToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ ttlSec: 60 }),
    });
    expect(directTicketRes.status).toBe(201);

    const directCliUpdateRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node_offline_2/cli-versions/update`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminDevice.deviceToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ provider: "codex" }),
      },
    );
    expect(directCliUpdateRes.status).not.toBe(403);
    expect(directCliUpdateRes.status).not.toBe(401);

    // 2. Relay-dispatched requests for the paired device also succeed on admin routes
    const deviceRelayClient = new E2eeRelayPeerClient({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      roomId: cloudStatus.roomId!,
      hubPublicKeyPem: cloudStatus.hubPublicKeyPem!,
      peerIdentity: adminDevice.identity,
    });
    cleanups.push(() => deviceRelayClient.close());
    await deviceRelayClient.connect();

    const relayTicketRes = await deviceRelayClient.requestHttp(
      "POST",
      "/api/v1/devices/pairing-tickets",
      {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ttlSec: 60 }),
      },
    );
    expect(relayTicketRes.status).toBe(201);

    const relayCliUpdateRes = await deviceRelayClient.requestHttp(
      "POST",
      "/api/v1/nodes/node_offline_2/cli-versions/update",
      {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "codex" }),
      },
    );
    expect(relayCliUpdateRes.status).not.toBe(403);
    expect(relayCliUpdateRes.status).not.toBe(401);
  });
});
