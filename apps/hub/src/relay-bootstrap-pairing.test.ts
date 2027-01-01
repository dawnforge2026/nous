import { describe, expect, it } from "vitest";
import {
  createBlindRelayServer,
  E2eeRelayPeerClient,
  generateIdentityKeyPair,
  pairDeviceViaRelay,
  signDevicePairing,
  type BlindRelayObservedFrame,
} from "@nous/cloud-relay";
import type { PairDeviceResponse, PairingTicketResponse } from "@nous/protocol";
import { HubServer } from "./hub-server.js";

describe("Hub E2EE Relay-Bootstrap Device Pairing (Zero-LAN / Off-VPN)", () => {
  it("completes zero-LAN relay pairing, enforces single-route + one-shot + opacity, and upgrades to normal E2EE session", async () => {
    const observedFrames: BlindRelayObservedFrame[] = [];
    const relay = createBlindRelayServer({
      host: "127.0.0.1",
      port: 0,
      onOpaqueFrame: (frame) => observedFrames.push(frame),
    });
    const relayInfo = await relay.start();

    const adminToken = "hub-relay-bootstrap-admin-token";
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
    });

    try {
      const hubInfo = await hub.start();
      const cloudStatus = hub.cloudPort.getStatus();
      expect(cloudStatus.enabled).toBe(true);
      expect(cloudStatus.state).toBe("connected");
      const hubPubPem = cloudStatus.hubPublicKeyPem!;
      const roomId = cloudStatus.roomId!;

      // 1. Before any pairing ticket is minted, pairing bootstrap handshake is rejected immediately
      const idleIdentity = generateIdentityKeyPair();
      const idleClient = new E2eeRelayPeerClient({
        relayUrl: relayInfo.url,
        roomId,
        hubPublicKeyPem: hubPubPem,
        peerIdentity: idleIdentity,
        allowLocalInsecureWs: true,
        pairingMode: true,
      });
      await expect(idleClient.connect()).rejects.toThrow("HANDSHAKE_REJECTED:PAIRING_UNAVAILABLE");
      await idleClient.close();

      // 2. Mint a 60s single-use pairing ticket via Hub admin API
      const ticketRes = await fetch(`${hubInfo.baseUrl}/api/v1/devices/pairing-tickets`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ ttlSec: 60, hubName: "Home Studio Hub" }),
      });
      expect(ticketRes.status).toBe(201);
      const { ticket, qrPayload } = (await ticketRes.json()) as PairingTicketResponse;
      expect(qrPayload.relay).not.toBeNull();
      expect(qrPayload.relay?.url).toBe(relayInfo.url);

      // 3. Normal unpaired client (pairingMode: false) is STILL rejected with PEER_NOT_PAIRED
      const normalUnpaired = new E2eeRelayPeerClient({
        relayUrl: relayInfo.url,
        roomId,
        hubPublicKeyPem: hubPubPem,
        peerIdentity: generateIdentityKeyPair(),
        allowLocalInsecureWs: true,
      });
      await expect(normalUnpaired.connect()).rejects.toThrow("HANDSHAKE_REJECTED:PEER_NOT_PAIRED");
      await normalUnpaired.close();

      // 4. Ephemeral pairing tunnel rejects non-pairing routes (403) and non-HTTP envelopes
      const evilClient = new E2eeRelayPeerClient({
        relayUrl: relayInfo.url,
        roomId,
        hubPublicKeyPem: hubPubPem,
        peerIdentity: generateIdentityKeyPair(),
        allowLocalInsecureWs: true,
        pairingMode: true,
      });
      await evilClient.connect();
      const forbiddenRes = await evilClient.requestHttp("GET", "/api/v1/bootstrap");
      expect(forbiddenRes.status).toBe(403);
      expect(forbiddenRes.json<{ error: string }>().error).toBe("PAIRING_ROUTE_FORBIDDEN");
      await evilClient.close();

      const traversalClient = new E2eeRelayPeerClient({
        relayUrl: relayInfo.url,
        roomId,
        hubPublicKeyPem: hubPubPem,
        peerIdentity: generateIdentityKeyPair(),
        allowLocalInsecureWs: true,
        pairingMode: true,
      });
      await traversalClient.connect();
      const traversalRes = await traversalClient.requestHttp(
        "POST",
        "/api/v1/devices/pair/../bootstrap",
      );
      expect(traversalRes.status).toBe(403);
      await traversalClient.close();

      // 5. Invalid ticket returns 401 and destroys ephemeral pairing tunnel immediately
      const wrongTicketIdentity = generateIdentityKeyPair();
      const wrongTicketRes = await pairDeviceViaRelay({
        relayUrl: relayInfo.url,
        roomId,
        hubPublicKeyPem: hubPubPem,
        peerIdentity: wrongTicketIdentity,
        ticket: "0".repeat(64),
        label: "Wrong Ticket Phone",
        platform: "ios",
        allowLocalInsecureWs: true,
      });
      expect(wrongTicketRes.status).toBe(401);
      expect(wrongTicketRes.json<{ error: string }>().error).toBe("INVALID_OR_EXPIRED_TICKET");

      // 6. Mismatched body publicKeyPem vs relay peer identity returns 401 PAIRING_FINGERPRINT_MISMATCH
      const tunnelIdentity = generateIdentityKeyPair();
      const otherIdentity = generateIdentityKeyPair();
      const mismatchClient = new E2eeRelayPeerClient({
        relayUrl: relayInfo.url,
        roomId,
        hubPublicKeyPem: hubPubPem,
        peerIdentity: tunnelIdentity,
        allowLocalInsecureWs: true,
        pairingMode: true,
      });
      await mismatchClient.connect();
      const mismatchRes = await mismatchClient.requestHttp("POST", "/api/v1/devices/pair", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ticket,
          label: "Spoofed Body Key",
          platform: "ios",
          publicKeyPem: otherIdentity.publicKeyPem,
          signatureB64: signDevicePairing({
            identity: otherIdentity,
            ticket,
            label: "Spoofed Body Key",
            platform: "ios",
          }),
        }),
      });
      expect(mismatchRes.status).toBe(401);
      expect(mismatchRes.json<{ error: string }>().error).toBe("PAIRING_FINGERPRINT_MISMATCH");
      await mismatchClient.close();

      // 7. Valid zero-LAN relay pairing succeeds with 201, consumes ticket, activates relay_peers
      const mobileIdentity = generateIdentityKeyPair();
      const pairRes = await pairDeviceViaRelay({
        relayUrl: relayInfo.url,
        roomId,
        hubPublicKeyPem: hubPubPem,
        peerIdentity: mobileIdentity,
        ticket,
        label: "Off-LAN iPad Pro",
        platform: "ios",
        allowLocalInsecureWs: true,
      });
      expect(pairRes.status).toBe(201);
      const pairBody = pairRes.json<PairDeviceResponse>();
      expect(pairBody.device.label).toBe("Off-LAN iPad Pro");
      expect(pairBody.device.fingerprint).toBe(mobileIdentity.fingerprint);
      expect(pairBody.device.status).toBe("active");
      expect(pairBody.deviceToken).toMatch(/^nous_dev_/);
      expect(pairBody.hubName).toBe("Home Studio Hub");

      // Single-use ticket consumed -> Hub now has zero active tickets -> pairing handshake immediately closed
      const replayIdentity = generateIdentityKeyPair();
      await expect(
        pairDeviceViaRelay({
          relayUrl: relayInfo.url,
          roomId,
          hubPublicKeyPem: hubPubPem,
          peerIdentity: replayIdentity,
          ticket,
          label: "Replay Attempt",
          platform: "ios",
          allowLocalInsecureWs: true,
        }),
      ).rejects.toThrow("HANDSHAKE_REJECTED:PAIRING_UNAVAILABLE");

      // Even if a second ticket is minted, replaying the first consumed ticket returns 401
      const secondTicketRes = await fetch(`${hubInfo.baseUrl}/api/v1/devices/pairing-tickets`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ ttlSec: 60 }),
      });
      expect(secondTicketRes.status).toBe(201);
      const replayedTicketRes = await pairDeviceViaRelay({
        relayUrl: relayInfo.url,
        roomId,
        hubPublicKeyPem: hubPubPem,
        peerIdentity: generateIdentityKeyPair(),
        ticket,
        label: "Stale Ticket Attempt",
        platform: "ios",
        allowLocalInsecureWs: true,
      });
      expect(replayedTicketRes.status).toBe(401);
      expect(replayedTicketRes.json<{ error: string }>().error).toBe("INVALID_OR_EXPIRED_TICKET");

      // 8. Subsequent normal paired E2eeRelayPeerClient session immediately succeeds without re-pairing!
      const pairedClient = new E2eeRelayPeerClient({
        relayUrl: relayInfo.url,
        roomId,
        hubPublicKeyPem: hubPubPem,
        peerIdentity: mobileIdentity,
        allowLocalInsecureWs: true,
      });
      const connected = await pairedClient.connect();
      expect(connected.sessionId).toHaveLength(32);

      const bootRes = await pairedClient.requestHttp("GET", "/api/v1/bootstrap?view=mobile");
      expect(bootRes.status).toBe(200);
      expect(bootRes.json<{ authenticated: boolean }>().authenticated).toBe(true);

      const meRes = await pairedClient.requestHttp("GET", "/api/v1/devices/me");
      expect(meRes.status).toBe(200);
      expect(meRes.json<{ device: { deviceId: string } }>().device.deviceId).toBe(
        pairBody.device.deviceId,
      );
      await pairedClient.close();

      // 9. Zero-knowledge blind relay opacity: ticket, deviceToken, and adminToken NEVER appear on wire
      const leaked = observedFrames.some(
        (f) =>
          f.rawPayload.includes(ticket) ||
          f.rawPayload.includes(pairBody.deviceToken) ||
          f.rawPayload.includes(adminToken),
      );
      expect(leaked).toBe(false);
    } finally {
      await hub.stop();
      await relay.stop();
    }
  });

  it("keys relay pairing rate limiting per peer fingerprint so one abusive peer cannot block another", async () => {
    const relay = createBlindRelayServer({ host: "127.0.0.1", port: 0 });
    const relayInfo = await relay.start();

    const adminToken = "hub-relay-ratelimit-admin-token";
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
    });

    try {
      const hubInfo = await hub.start();
      const cloudStatus = hub.cloudPort.getStatus();
      const hubPubPem = cloudStatus.hubPublicKeyPem!;
      const roomId = cloudStatus.roomId!;

      const ticketRes = await fetch(`${hubInfo.baseUrl}/api/v1/devices/pairing-tickets`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ ttlSec: 60 }),
      });
      expect(ticketRes.status).toBe(201);
      const { ticket } = (await ticketRes.json()) as PairingTicketResponse;

      // Abusive peer A triggers CloudPort per-peer handshake rate limit (10/min)
      const peerA = generateIdentityKeyPair();
      let gotRateLimited = false;
      for (let i = 0; i < 12; i += 1) {
        try {
          const r = await pairDeviceViaRelay({
            relayUrl: relayInfo.url,
            roomId,
            hubPublicKeyPem: hubPubPem,
            peerIdentity: peerA,
            ticket: "f".repeat(64),
            label: "Abusive Peer",
            platform: "ios",
            allowLocalInsecureWs: true,
          });
          expect([401, 429]).toContain(r.status);
          if (r.status === 429) {
            gotRateLimited = true;
            break;
          }
        } catch (err) {
          if (err instanceof Error && err.message.includes("PAIRING_RATE_LIMITED")) {
            gotRateLimited = true;
            break;
          }
          throw err;
        }
      }
      expect(gotRateLimited).toBe(true);

      // Legitimate peer B with a different fingerprint still pairs cleanly with the valid ticket!
      const peerB = generateIdentityKeyPair();
      const okRes = await pairDeviceViaRelay({
        relayUrl: relayInfo.url,
        roomId,
        hubPublicKeyPem: hubPubPem,
        peerIdentity: peerB,
        ticket,
        label: "Legitimate Peer B",
        platform: "ios",
        allowLocalInsecureWs: true,
      });
      expect(okRes.status).toBe(201);
      expect(okRes.json<PairDeviceResponse>().device.fingerprint).toBe(peerB.fingerprint);
    } finally {
      await hub.stop();
      await relay.stop();
    }
  });

  it("never enables relay pairing on intranet_only Hubs", async () => {
    const adminToken = "intranet-admin-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: adminToken,
      profileName: "work",
      networkBoundary: "intranet_only",
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });

    try {
      const info = await hub.start();
      expect(hub.cloudPortAllowed).toBe(false);
      expect(hub.cloudPort.kind).toBe("null");
      expect(hub.cloudPort.isEnabled()).toBe(false);

      const ticketRes = await fetch(`${info.baseUrl}/api/v1/devices/pairing-tickets`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ ttlSec: 60 }),
      });
      expect(ticketRes.status).toBe(201);
      const { qrPayload } = (await ticketRes.json()) as PairingTicketResponse;
      expect(qrPayload.networkBoundary).toBe("intranet_only");
      expect(qrPayload.relay).toBeNull();
    } finally {
      await hub.stop();
    }
  });
});
