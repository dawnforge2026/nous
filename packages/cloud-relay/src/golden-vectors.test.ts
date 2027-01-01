import { createPrivateKey, createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import type { RelayPeerRecord } from "@nous/protocol";
import {
  createBlindRelayServer,
  deriveSessionKeys,
  E2eeRelayCloudPort,
  E2eeRelayPeerClient,
  E2eeSessionCipher,
  generateE2eeV1GoldenVectors,
  generateIdentityKeyPair,
  signRelayRegistration,
  verifyDevicePairing,
  verifyRelayRegistration,
  verifySignedHandshakeHello,
  type E2eeV1GoldenVectors,
} from "./index.js";

const cleanupCallbacks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanupCallbacks.splice(0).reverse()) {
    await fn();
  }
});

describe("@nous/cloud-relay: Hardening, Proxy Support & Cross-Language Golden Vectors", () => {
  it("matches checked-in fixtures/e2ee-v1-golden-vectors.json byte-for-byte and verifies all positive & negative cases", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const fixturePath = resolve(here, "..", "fixtures", "e2ee-v1-golden-vectors.json");
    const checkedIn = JSON.parse(readFileSync(fixturePath, "utf8")) as E2eeV1GoldenVectors;
    const generated = generateE2eeV1GoldenVectors();

    expect(generated).toEqual(checkedIn);

    // Verify DER SPKI headers match RFC 8410 Ed25519 & X25519
    expect(checkedIn.identities.hubEd25519.spkiDerHex.startsWith(checkedIn.derPrefixes.ed25519SpkiDerPrefixHex)).toBe(true);
    expect(checkedIn.ephemeralKeys.hubX25519.spkiDerHex.startsWith(checkedIn.derPrefixes.x25519SpkiDerPrefixHex)).toBe(true);

    // Verify registration challenge signatures
    const hubRegCheck = verifyRelayRegistration({
      role: "hub",
      roomId: checkedIn.handshake.roomId,
      clientId: checkedIn.identities.hubEd25519.fingerprint!,
      nonceB64: checkedIn.registration.challengeNonceB64,
      publicKeyPem: checkedIn.identities.hubEd25519.publicKeyPem,
      signatureB64: checkedIn.registration.hubSignatureB64,
    });
    expect(hubRegCheck.ok).toBe(true);

    const peerRegCheck = verifyRelayRegistration({
      role: "peer",
      roomId: checkedIn.handshake.roomId,
      clientId: checkedIn.identities.peerEd25519.fingerprint!,
      nonceB64: checkedIn.registration.challengeNonceB64,
      publicKeyPem: checkedIn.identities.peerEd25519.publicKeyPem,
      signatureB64: checkedIn.registration.peerSignatureB64,
    });
    expect(peerRegCheck.ok).toBe(true);

    // Verify device pairing signature
    const pairCheck = verifyDevicePairing({
      ticket: checkedIn.devicePairing.ticket,
      label: checkedIn.devicePairing.label,
      platform: checkedIn.devicePairing.platform,
      publicKeyPem: checkedIn.identities.peerEd25519.publicKeyPem,
      signatureB64: checkedIn.devicePairing.signatureB64,
    });
    expect(pairCheck.ok).toBe(true);

    // Verify handshake hellos from both sides
    const verifiedPeer = verifySignedHandshakeHello({
      hello: checkedIn.handshake.peerHello,
      expectedRole: "peer",
      expectedRoomId: checkedIn.handshake.roomId,
      expectedLocalFingerprint: checkedIn.identities.hubEd25519.fingerprint!,
      remoteIdentityPublicKeyPem: checkedIn.identities.peerEd25519.publicKeyPem,
    });
    expect(verifiedPeer.ok).toBe(true);
    if (!verifiedPeer.ok) return;

    const verifiedHub = verifySignedHandshakeHello({
      hello: checkedIn.handshake.hubHello,
      expectedRole: "hub",
      expectedRoomId: checkedIn.handshake.roomId,
      expectedLocalFingerprint: checkedIn.identities.peerEd25519.fingerprint!,
      remoteIdentityPublicKeyPem: checkedIn.identities.hubEd25519.publicKeyPem,
    });
    expect(verifiedHub.ok).toBe(true);

    // Reconstruct Hub ephemeral private key from raw hex + PKCS8 prefix and derive identical keys
    const hubXPrivDer = Buffer.concat([
      Buffer.from(checkedIn.derPrefixes.x25519Pkcs8DerPrefixHex, "hex"),
      Buffer.from(checkedIn.ephemeralKeys.hubX25519.rawPrivateKeyHex, "hex"),
    ]);
    const hubXPriv = createPrivateKey({ key: hubXPrivDer, format: "der", type: "pkcs8" });
    const peerXPub = createPublicKey({
      key: Buffer.from(checkedIn.ephemeralKeys.peerX25519.spkiDerHex, "hex"),
      format: "der",
      type: "spki",
    });

    const hubKeys = deriveSessionKeys({
      localRole: "hub",
      roomId: checkedIn.handshake.roomId,
      hubHello: checkedIn.handshake.hubHello,
      peerHello: checkedIn.handshake.peerHello,
      localEphemeralPrivateKey: hubXPriv,
      remoteEphemeralPublicKey: peerXPub,
    });

    expect(hubKeys.sessionId).toBe(checkedIn.keyDerivation.sessionId);
    expect(hubKeys.sendKey.toString("hex")).toBe(checkedIn.keyDerivation.hubToPeerKeyHex);
    expect(hubKeys.recvKey.toString("hex")).toBe(checkedIn.keyDerivation.peerToHubKeyHex);
    expect(hubKeys.sendNoncePrefix.toString("hex")).toBe(checkedIn.keyDerivation.hubToPeerNoncePrefixHex);
    expect(hubKeys.recvNoncePrefix.toString("hex")).toBe(checkedIn.keyDerivation.peerToHubNoncePrefixHex);

    const hubCipher = new E2eeSessionCipher(hubKeys);

    // Negative cases before valid decryptions must NOT desync seq
    expect(() => hubCipher.decrypt(checkedIn.negativeCases.tamperedCiphertextFrame)).toThrow(
      /E2EE_DECRYPTION_FAILED/,
    );
    expect(() => hubCipher.decrypt(checkedIn.negativeCases.tamperedAuthTagFrame)).toThrow(
      /E2EE_DECRYPTION_FAILED/,
    );
    expect(() => hubCipher.decrypt(checkedIn.negativeCases.wrongDirectionFrame)).toThrow(
      /E2EE_DIRECTION_MISMATCH/,
    );
    expect(hubCipher.currentRecvSeq).toBe(0);

    // Decrypt all 3 golden frames cleanly
    expect(checkedIn.frames).toHaveLength(3);
    for (const vec of checkedIn.frames) {
      const decrypted = hubCipher.decrypt(vec.frame).toString("utf8");
      expect(decrypted).toBe(vec.plaintextUtf8);
    }
    expect(hubCipher.currentRecvSeq).toBe(3);

    // Replay frame 1 MUST fail
    expect(() => hubCipher.decrypt(checkedIn.negativeCases.replayedSeqFrame)).toThrow(
      /E2EE_REPLAY_OR_OUT_OF_ORDER/,
    );

    hubCipher.destroy();
  });

  it("enforces challenge-response anti-hijack registration, room caps, and GET /healthz on blind relay server", async () => {
    const relay = createBlindRelayServer({
      host: "127.0.0.1",
      port: 0,
      maxPeersPerRoom: 1,
    });
    const info = await relay.start();
    cleanupCallbacks.push(() => relay.stop());

    // 1. /healthz returns JSON 200
    const healthRes = await fetch(info.healthUrl);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { ok: boolean; activeRooms: number };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.activeRooms).toBe(0);

    const victimHub = generateIdentityKeyPair();
    const attacker = generateIdentityKeyPair();

    // 2. Spoofed clientId / room hijack attempt MUST be rejected
    const hijackRes = await new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
      const ws = new WebSocket(info.url);
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (msg.type === "challenge" && typeof msg.nonceB64 === "string") {
          // Attacker signs with attacker key while claiming victimHub's fingerprint
          const sig = signRelayRegistration({
            identity: attacker,
            role: "hub",
            roomId: victimHub.fingerprint,
            clientId: victimHub.fingerprint,
            nonceB64: msg.nonceB64,
          });
          ws.send(
            JSON.stringify({
              type: "register",
              role: "hub",
              roomId: victimHub.fingerprint,
              clientId: victimHub.fingerprint,
              publicKeyPem: attacker.publicKeyPem,
              signatureB64: sig,
            }),
          );
          return;
        }
        ws.close();
        resolveMsg(msg);
      });
      ws.on("error", rejectMsg);
    });
    expect(hijackRes.type).toBe("error");
    expect(hijackRes.code).toBe("CLIENT_ID_FINGERPRINT_MISMATCH");

    // 3. Hub trying to claim a roomId different from its own fingerprint MUST be rejected
    const wrongRoomRes = await new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
      const ws = new WebSocket(info.url);
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (msg.type === "challenge" && typeof msg.nonceB64 === "string") {
          const sig = signRelayRegistration({
            identity: attacker,
            role: "hub",
            roomId: victimHub.fingerprint,
            clientId: attacker.fingerprint,
            nonceB64: msg.nonceB64,
          });
          ws.send(
            JSON.stringify({
              type: "register",
              role: "hub",
              roomId: victimHub.fingerprint,
              clientId: attacker.fingerprint,
              publicKeyPem: attacker.publicKeyPem,
              signatureB64: sig,
            }),
          );
          return;
        }
        ws.close();
        resolveMsg(msg);
      });
      ws.on("error", rejectMsg);
    });
    expect(wrongRoomRes.type).toBe("error");
    expect(wrongRoomRes.code).toBe("HUB_ROOM_ID_MISMATCH");

    // 4. Forged signature with victim's public key MUST be rejected
    const forgedSigRes = await new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
      const ws = new WebSocket(info.url);
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (msg.type === "challenge") {
          ws.send(
            JSON.stringify({
              type: "register",
              role: "hub",
              roomId: victimHub.fingerprint,
              clientId: victimHub.fingerprint,
              publicKeyPem: victimHub.publicKeyPem,
              signatureB64: Buffer.alloc(64, 0xaa).toString("base64"),
            }),
          );
          return;
        }
        ws.close();
        resolveMsg(msg);
      });
      ws.on("error", rejectMsg);
    });
    expect(forgedSigRes.type).toBe("error");
    expect(forgedSigRes.code).toBe("INVALID_REGISTRATION_SIGNATURE");

    // 5. Enforce maxPeersPerRoom = 1 (Hub slot is reserved + 1 peer succeeds; 2nd peer hits ROOM_FULL)
    const peer1 = generateIdentityKeyPair();
    const peer2 = generateIdentityKeyPair();
    const peersMap = new Map<string, RelayPeerRecord>([
      [
        "peer1",
        {
          peerId: "peer1",
          label: "Peer 1",
          publicKeyPem: peer1.publicKeyPem,
          fingerprint: peer1.fingerprint,
          scopes: ["full"],
          status: "active",
          pairedAt: Date.now(),
          lastSeenAt: null,
          revokedAt: null,
        },
      ],
      [
        "peer2",
        {
          peerId: "peer2",
          label: "Peer 2",
          publicKeyPem: peer2.publicKeyPem,
          fingerprint: peer2.fingerprint,
          scopes: ["full"],
          status: "active",
          pairedAt: Date.now(),
          lastSeenAt: null,
          revokedAt: null,
        },
      ],
    ]);
    const hubPort = new E2eeRelayCloudPort({
      relayUrl: info.url,
      allowLocalInsecureWs: true,
      identity: victimHub,
      resolvePeer: (idOrFp) =>
        peersMap.get(idOrFp) ?? [...peersMap.values()].find((p) => p.fingerprint === idOrFp) ?? null,
      listPeers: () => [...peersMap.values()],
    });
    await hubPort.start();
    cleanupCallbacks.push(() => hubPort.stop());

    const client1 = new E2eeRelayPeerClient({
      relayUrl: info.url,
      allowLocalInsecureWs: true,
      peerIdentity: peer1,
      hubPublicKeyPem: victimHub.publicKeyPem,
    });
    await client1.connect();
    cleanupCallbacks.push(() => client1.close());

    const client2 = new E2eeRelayPeerClient({
      relayUrl: info.url,
      allowLocalInsecureWs: true,
      peerIdentity: peer2,
      hubPublicKeyPem: victimHub.publicKeyPem,
    });
    await expect(client2.connect()).rejects.toThrow(/RELAY_ERROR:ROOM_FULL/);
    await client2.close();
  });

  it("supports outbound HTTP CONNECT proxyUrl on E2eeRelayCloudPort", async () => {
    const relay = createBlindRelayServer({ host: "127.0.0.1", port: 0 });
    const relayInfo = await relay.start();
    cleanupCallbacks.push(() => relay.stop());

    let connectCount = 0;
    const proxyServer = createHttpServer();
    proxyServer.on("connect", (req, clientSocket, head) => {
      connectCount += 1;
      const [host, portStr] = (req.url ?? "").split(":");
      const targetSocket = net.connect(Number(portStr), host || "127.0.0.1", () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) targetSocket.write(head);
        targetSocket.pipe(clientSocket);
        clientSocket.pipe(targetSocket);
      });
      targetSocket.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => targetSocket.destroy());
    });
    await new Promise<void>((resolveListen) => proxyServer.listen(0, "127.0.0.1", () => resolveListen()));
    cleanupCallbacks.push(() => new Promise<void>((r) => proxyServer.close(() => r())));

    const proxyPort = (proxyServer.address() as AddressInfo).port;
    const proxyUrl = `http://127.0.0.1:${proxyPort}`;

    const hubIdentity = generateIdentityKeyPair();
    const peerIdentity = generateIdentityKeyPair();
    const peerRec: RelayPeerRecord = {
      peerId: "peer_via_proxy",
      label: "Proxy Peer",
      publicKeyPem: peerIdentity.publicKeyPem,
      fingerprint: peerIdentity.fingerprint,
      scopes: ["full"],
      status: "active",
      pairedAt: Date.now(),
      lastSeenAt: null,
      revokedAt: null,
    };

    const hubPort = new E2eeRelayCloudPort({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      proxyUrl,
      identity: hubIdentity,
      resolvePeer: (idOrFp) =>
        idOrFp === peerRec.peerId || idOrFp === peerRec.fingerprint ? peerRec : null,
      listPeers: () => [peerRec],
    });
    await hubPort.start();
    cleanupCallbacks.push(() => hubPort.stop());

    expect(connectCount).toBe(1);
    expect(hubPort.getStatus().state).toBe("connected");

    const client = new E2eeRelayPeerClient({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      proxyUrl,
      peerIdentity,
      hubPublicKeyPem: hubIdentity.publicKeyPem,
    });
    const { sessionId } = await client.connect();
    cleanupCallbacks.push(() => client.close());
    expect(sessionId).toMatch(/^[a-f0-9]{32}$/);
    expect(connectCount).toBe(2);
  });
});
