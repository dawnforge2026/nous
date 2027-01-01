import { createSign, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CloudPortEnvelope, RelayPeerRecord } from "@nous/protocol";
import {
  computePublicKeyFingerprint,
  createBlindRelayServer,
  createHttpConnectProxyAgent,
  createSignedHandshakeHello,
  deriveSessionKeys,
  E2eeRelayCloudPort,
  E2eeRelayPeerClient,
  E2eeSessionCipher,
  generateIdentityKeyPair,
  loadOrCreateIdentityKeyPair,
  NullCloudPort,
  verifySignedHandshakeHello,
  type BlindRelayObservedFrame,
} from "./index.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("@nous/cloud-relay: Pure Node 22 E2EE Crypto & Zero-Knowledge Blind Relay", () => {
  it("persists Ed25519 identity keypair with 0600 permissions and stable SHA-256 fingerprint", () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-cloud-relay-key-"));
    tempDirs.push(dir);
    const keyPath = join(dir, "keys", "hub-ed25519.pem");

    const first = loadOrCreateIdentityKeyPair(keyPath);
    expect(first.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(computePublicKeyFingerprint(first.publicKeyPem)).toBe(first.fingerprint);

    if (process.platform !== "win32") {
      const mode = statSync(keyPath).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    const reloaded = loadOrCreateIdentityKeyPair(keyPath);
    expect(reloaded.fingerprint).toBe(first.fingerprint);
    expect(reloaded.publicKeyPem).toBe(first.publicKeyPem);
  });

  it("performs Ed25519-authenticated ephemeral X25519 ECDH + HKDF-SHA256 + AES-256-GCM and blocks replay & tampering", () => {
    const hubId = generateIdentityKeyPair();
    const peerId = generateIdentityKeyPair();
    const attackerId = generateIdentityKeyPair();
    const roomId = hubId.fingerprint;

    const peerHs = createSignedHandshakeHello({
      identity: peerId,
      role: "peer",
      roomId,
      expectedPeerFingerprint: hubId.fingerprint,
    });
    const hubHs = createSignedHandshakeHello({
      identity: hubId,
      role: "hub",
      roomId,
      expectedPeerFingerprint: peerId.fingerprint,
    });

    // Authentic verification succeeds
    const verifiedPeer = verifySignedHandshakeHello({
      hello: peerHs.hello,
      expectedRole: "peer",
      expectedRoomId: roomId,
      expectedLocalFingerprint: hubId.fingerprint,
      remoteIdentityPublicKeyPem: peerId.publicKeyPem,
    });
    expect(verifiedPeer.ok).toBe(true);
    if (!verifiedPeer.ok) return;

    const verifiedHub = verifySignedHandshakeHello({
      hello: hubHs.hello,
      expectedRole: "hub",
      expectedRoomId: roomId,
      expectedLocalFingerprint: peerId.fingerprint,
      remoteIdentityPublicKeyPem: hubId.publicKeyPem,
    });
    expect(verifiedHub.ok).toBe(true);
    if (!verifiedHub.ok) return;

    // Tampered signature or wrong identity key MUST fail
    const tamperedHello = { ...peerHs.hello, nonceB64: Buffer.alloc(32, 7).toString("base64") };
    const tamperedCheck = verifySignedHandshakeHello({
      hello: tamperedHello,
      expectedRole: "peer",
      expectedRoomId: roomId,
      expectedLocalFingerprint: hubId.fingerprint,
      remoteIdentityPublicKeyPem: peerId.publicKeyPem,
    });
    expect(tamperedCheck.ok).toBe(false);

    const wrongKeyCheck = verifySignedHandshakeHello({
      hello: peerHs.hello,
      expectedRole: "peer",
      expectedRoomId: roomId,
      expectedLocalFingerprint: hubId.fingerprint,
      remoteIdentityPublicKeyPem: attackerId.publicKeyPem,
    });
    expect(wrongKeyCheck.ok).toBe(false);

    // Derive directional session keys on both sides
    const hubKeys = deriveSessionKeys({
      localRole: "hub",
      roomId,
      hubHello: hubHs.hello,
      peerHello: peerHs.hello,
      localEphemeralPrivateKey: hubHs.ephemeralPrivateKey,
      remoteEphemeralPublicKey: verifiedPeer.remoteEphemeralPublicKey,
    });
    const peerKeys = deriveSessionKeys({
      localRole: "peer",
      roomId,
      hubHello: hubHs.hello,
      peerHello: peerHs.hello,
      localEphemeralPrivateKey: peerHs.ephemeralPrivateKey,
      remoteEphemeralPublicKey: verifiedHub.remoteEphemeralPublicKey,
    });
    expect(hubKeys.sessionId).toBe(peerKeys.sessionId);

    const hubCipher = new E2eeSessionCipher(hubKeys);
    const peerCipher = new E2eeSessionCipher(peerKeys);

    // Bidirectional encrypted frames work cleanly
    const frame1 = peerCipher.encrypt("secret-from-peer-1");
    expect(hubCipher.decrypt(frame1).toString("utf8")).toBe("secret-from-peer-1");

    const frame2 = peerCipher.encrypt("secret-from-peer-2");
    expect(hubCipher.decrypt(frame2).toString("utf8")).toBe("secret-from-peer-2");

    // Replay attack (seq <= lastReceivedSeq) MUST be rejected
    expect(() => hubCipher.decrypt(frame1)).toThrow(/E2EE_REPLAY_OR_OUT_OF_ORDER/);
    expect(() => hubCipher.decrypt(frame2)).toThrow(/E2EE_REPLAY_OR_OUT_OF_ORDER/);

    // Forged high-seq tampered ciphertext MUST fail AND MUST NOT advance lastReceivedSeq
    const frame3 = peerCipher.encrypt("secret-from-peer-3");
    const tamperedCipherBytes = Buffer.from(frame3.ciphertextB64, "base64");
    tamperedCipherBytes[0] = (tamperedCipherBytes[0]! ^ 0xff) & 0xff;
    expect(() =>
      hubCipher.decrypt({
        ...frame3,
        seq: 99,
        ciphertextB64: tamperedCipherBytes.toString("base64"),
      }),
    ).toThrow(/E2EE_DECRYPTION_FAILED/);
    expect(hubCipher.currentRecvSeq).toBe(2);

    // Tampered authTag MUST be rejected
    const badTag = Buffer.from(frame3.authTagB64, "base64");
    badTag[0] = (badTag[0]! ^ 0x01) & 0xff;
    expect(() =>
      hubCipher.decrypt({ ...frame3, authTagB64: badTag.toString("base64") }),
    ).toThrow(/E2EE_DECRYPTION_FAILED/);

    // Authentic frame3 still decrypts cleanly because forged frame did not desync seq!
    expect(hubCipher.decrypt(frame3).toString("utf8")).toBe("secret-from-peer-3");

    // Direction reflection attack (sending hub's own outbound frame back into hub) MUST fail
    const hubOut = hubCipher.encrypt("secret-from-hub-1");
    expect(() => hubCipher.decrypt(hubOut)).toThrow(/E2EE_DIRECTION_MISMATCH/);
    expect(peerCipher.decrypt(hubOut).toString("utf8")).toBe("secret-from-hub-1");

    hubCipher.destroy();
    peerCipher.destroy();
  });

  it("NullCloudPort guarantees zero network activity and disabled status", async () => {
    const port = new NullCloudPort({
      allowed: false,
      reason: "CLOUD_PORT_FORBIDDEN_BY_BOUNDARY",
    });
    expect(port.kind).toBe("null");
    expect(port.isEnabled()).toBe(false);
    await port.start();
    expect(port.getStatus()).toMatchObject({
      allowed: false,
      enabled: false,
      portKind: "null",
      state: "disabled",
      reason: "CLOUD_PORT_FORBIDDEN_BY_BOUNDARY",
      connectedPeerIds: [],
    });
    const sent = await port.sendToPeer("peer-1", {
      type: "ping",
      payload: {},
      timestamp: Date.now(),
    });
    expect(sent).toBe(false);
    await port.stop();
  });

  it("delivers E2EE bidirectional traffic through blind relay with zero plaintext exposure, rejects untrusted/revoked peers & replays", async () => {
    const observedFrames: BlindRelayObservedFrame[] = [];
    const relay = createBlindRelayServer({
      host: "127.0.0.1",
      port: 0,
      onOpaqueFrame: (f) => observedFrames.push(f),
    });
    const relayInfo = await relay.start();

    const hubIdentity = generateIdentityKeyPair();
    const trustedPeerIdentity = generateIdentityKeyPair();
    const untrustedPeerIdentity = generateIdentityKeyPair();

    const peers = new Map<string, RelayPeerRecord>();
    const trustedRecord: RelayPeerRecord = {
      peerId: "peer_phone_1",
      label: "Personal Phone",
      publicKeyPem: trustedPeerIdentity.publicKeyPem,
      fingerprint: trustedPeerIdentity.fingerprint,
      scopes: ["full"],
      status: "active",
      pairedAt: Date.now(),
      lastSeenAt: null,
      revokedAt: null,
    };
    peers.set(trustedRecord.peerId, trustedRecord);

    const securityRejections: Array<{ from: string; reason: string }> = [];
    const hubReceived: Array<{ peerId: string; envelope: CloudPortEnvelope }> = [];

    const cloudPort = new E2eeRelayCloudPort({
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      identity: hubIdentity,
      resolvePeer: (idOrFp) => {
        const byId = peers.get(idOrFp);
        if (byId) return byId;
        for (const p of peers.values()) {
          if (p.fingerprint === idOrFp) return p;
        }
        return null;
      },
      listPeers: () => [...peers.values()],
      onPeerSeen: (peerId, now) => {
        const rec = peers.get(peerId);
        if (rec) rec.lastSeenAt = now;
      },
      onSecurityRejection: (info) => securityRejections.push(info),
    });
    cloudPort.onPeerMessage((peerId, envelope) => hubReceived.push({ peerId, envelope }));

    try {
      await cloudPort.start();
      expect(cloudPort.getStatus().state).toBe("connected");

      // 1. Untrusted peer MUST be rejected on handshake
      const rogueClient = new E2eeRelayPeerClient({
        relayUrl: relayInfo.url,
        allowLocalInsecureWs: true,
        peerIdentity: untrustedPeerIdentity,
        hubPublicKeyPem: hubIdentity.publicKeyPem,
      });
      await expect(rogueClient.connect()).rejects.toThrow(/HANDSHAKE_REJECTED:PEER_NOT_PAIRED/);
      await rogueClient.close();

      // 2. Trusted peer establishes E2EE tunnel through blind relay
      const peerReceived: CloudPortEnvelope[] = [];
      const disconnectReasons: string[] = [];
      const peerClient = new E2eeRelayPeerClient({
        relayUrl: relayInfo.url,
        allowLocalInsecureWs: true,
        peerIdentity: trustedPeerIdentity,
        hubPublicKeyPem: hubIdentity.publicKeyPem,
      });
      peerClient.onMessage((env) => peerReceived.push(env));
      peerClient.onDisconnected((reason) => disconnectReasons.push(reason));

      const { sessionId } = await peerClient.connect();
      expect(sessionId).toMatch(/^[a-f0-9]{32}$/);
      expect(cloudPort.getStatus().connectedPeerIds).toEqual(["peer_phone_1"]);

      // 3. Exchange sensitive plaintext secrets both ways
      const peerSecretText = "TOP_SECRET_PEER_PAYLOAD_ALPHA_9981";
      const hubSecretText = "TOP_SECRET_HUB_RESPONSE_BETA_7742";

      const capturedPeerFrame = peerClient.sendEnvelope({
        type: "turn_prompt",
        id: "msg_1",
        payload: { text: peerSecretText },
        timestamp: Date.now(),
      });

      await waitFor(() => hubReceived.length === 1);
      expect(hubReceived[0]?.peerId).toBe("peer_phone_1");
      expect(hubReceived[0]?.envelope.payload).toEqual({ text: peerSecretText });

      const sent = await cloudPort.sendToPeer("peer_phone_1", {
        type: "turn_reply",
        id: "msg_2",
        payload: { text: hubSecretText },
        timestamp: Date.now(),
      });
      expect(sent).toBe(true);

      await waitFor(() => peerReceived.length === 1);
      expect(peerReceived[0]?.payload).toEqual({ text: hubSecretText });

      // 4. PROVE blind relay NEVER saw either plaintext secret!
      expect(observedFrames.length).toBeGreaterThanOrEqual(4); // 2 handshake + 2 cipher
      for (const frame of observedFrames) {
        expect(frame.rawPayload).not.toContain(peerSecretText);
        expect(frame.rawPayload).not.toContain(hubSecretText);
      }

      // 5. Replay attack through the live blind relay MUST be rejected by Hub!
      const rejBeforeReplay = securityRejections.length;
      peerClient.sendRawFrameToHub(capturedPeerFrame);
      await waitFor(() => securityRejections.length > rejBeforeReplay);
      expect(
        securityRejections.some((r) => r.reason.includes("E2EE_REPLAY_OR_OUT_OF_ORDER")),
      ).toBe(true);
      expect(hubReceived.length).toBe(1);

      // 6. Tampered ciphertext through live blind relay MUST be rejected!
      const rejBeforeTamper = securityRejections.length;
      peerClient.sendRawFrameToHub({
        ...capturedPeerFrame,
        seq: 5,
        ciphertextB64: Buffer.from("forged-ciphertext").toString("base64"),
      });
      await waitFor(() => securityRejections.length > rejBeforeTamper);
      expect(
        securityRejections.some((r) => r.reason.includes("E2EE_DECRYPTION_FAILED")),
      ).toBe(true);
      expect(hubReceived.length).toBe(1);

      // 7. Revoking peer immediately disconnects tunnel and rejects reconnection!
      trustedRecord.status = "revoked";
      trustedRecord.revokedAt = Date.now();
      cloudPort.disconnectPeer("peer_phone_1", "PEER_REVOKED");
      await waitFor(() => disconnectReasons.length === 1);
      expect(disconnectReasons[0]).toBe("PEER_REVOKED");
      expect(cloudPort.getStatus().connectedPeerIds).toEqual([]);
      await peerClient.close();

      const revokedReconnect = new E2eeRelayPeerClient({
        relayUrl: relayInfo.url,
        allowLocalInsecureWs: true,
        peerIdentity: trustedPeerIdentity,
        hubPublicKeyPem: hubIdentity.publicKeyPem,
      });
      await expect(revokedReconnect.connect()).rejects.toThrow(/HANDSHAKE_REJECTED:PEER_REVOKED/);
      await revokedReconnect.close();
    } finally {
      await cloudPort.stop();
      await relay.stop();
    }
  });

  it("tunnels wss:// blind relay traffic through an HTTP CONNECT proxy using https.Agent with SNI & rejectUnauthorized", async () => {
    // 1. Verify protocol property on returned agents
    const wssAgent = createHttpConnectProxyAgent("http://127.0.0.1:7897", "wss:");
    const wsAgent = createHttpConnectProxyAgent("http://127.0.0.1:7897", "ws:");
    expect((wssAgent as unknown as { protocol: string }).protocol).toBe("https:");
    expect((wsAgent as unknown as { protocol: string }).protocol).toBe("http:");

    // 2. Start ephemeral local TLS (wss://) blind relay + local HTTP CONNECT proxy
    const selfSigned = generateEphemeralSelfSignedCert("localhost");
    const observedFrames: BlindRelayObservedFrame[] = [];
    const tlsRelay = createBlindRelayServer({
      host: "127.0.0.1",
      port: 0,
      tls: selfSigned,
      onOpaqueFrame: (f) => observedFrames.push(f),
    });
    const relayInfo = await tlsRelay.start();
    const wssLocalhostUrl = `wss://localhost:${relayInfo.port}`;

    const connectRequests: string[] = [];
    const openProxySockets = new Set<net.Socket>();
    const proxyServer = net.createServer((clientSocket) => {
      openProxySockets.add(clientSocket);
      clientSocket.once("close", () => openProxySockets.delete(clientSocket));
      let reqBuf = Buffer.alloc(0);
      const onData = (chunk: Buffer) => {
        reqBuf = Buffer.concat([reqBuf, chunk]);
        const sep = reqBuf.indexOf("\r\n\r\n");
        if (sep === -1) return;
        clientSocket.removeListener("data", onData);
        const firstLine = reqBuf.subarray(0, sep).toString("latin1").split("\r\n")[0] ?? "";
        const head = reqBuf.subarray(sep + 4);
        const match = /^CONNECT\s+(\S+)\s+HTTP\/1\.[01]/i.exec(firstLine);
        if (!match) {
          clientSocket.end("HTTP/1.1 405 Method Not Allowed\r\n\r\n");
          return;
        }
        const authority = match[1]!;
        connectRequests.push(authority);
        const [rawHost, rawPort] = authority.split(":");
        const targetHost = rawHost === "localhost" ? "127.0.0.1" : rawHost || "127.0.0.1";
        const targetPort = Number.parseInt(rawPort || "443", 10);
        const upstream = net.connect(targetPort, targetHost, () => {
          clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.byteLength > 0) upstream.write(head);
          upstream.pipe(clientSocket);
          clientSocket.pipe(upstream);
        });
        openProxySockets.add(upstream);
        upstream.once("close", () => openProxySockets.delete(upstream));
        upstream.on("error", () => clientSocket.destroy());
        clientSocket.on("error", () => upstream.destroy());
      };
      clientSocket.on("data", onData);
    });
    await new Promise<void>((resolveListen) => proxyServer.listen(0, "127.0.0.1", resolveListen));
    const proxyPort = (proxyServer.address() as AddressInfo).port;
    const proxyUrl = `http://127.0.0.1:${proxyPort}`;

    const hubIdentity = generateIdentityKeyPair();
    const peerIdentity = generateIdentityKeyPair();
    const peerRec: RelayPeerRecord = {
      peerId: "peer_tls_proxy",
      label: "TLS Proxy Peer",
      publicKeyPem: peerIdentity.publicKeyPem,
      fingerprint: peerIdentity.fingerprint,
      scopes: ["full"],
      status: "active",
      pairedAt: Date.now(),
      lastSeenAt: null,
      revokedAt: null,
    };

    const hubReceived: Array<{ peerId: string; envelope: CloudPortEnvelope }> = [];
    const peerReceived: CloudPortEnvelope[] = [];

    const cloudPort = new E2eeRelayCloudPort({
      relayUrl: wssLocalhostUrl,
      proxyUrl,
      rejectUnauthorized: false, // Test-only for ephemeral self-signed localhost TLS cert
      identity: hubIdentity,
      resolvePeer: (k) => (k === peerRec.peerId || k === peerRec.fingerprint ? peerRec : null),
      listPeers: () => [peerRec],
    });
    cloudPort.onPeerMessage((peerId, envelope) => hubReceived.push({ peerId, envelope }));

    const peerClient = new E2eeRelayPeerClient({
      relayUrl: wssLocalhostUrl,
      proxyUrl,
      rejectUnauthorized: false,
      peerIdentity,
      hubPublicKeyPem: hubIdentity.publicKeyPem,
    });
    peerClient.onMessage((env) => peerReceived.push(env));

    try {
      // Default rejectUnauthorized (true) MUST reject self-signed cert over CONNECT tunnel
      const strictClient = new E2eeRelayPeerClient({
        relayUrl: wssLocalhostUrl,
        proxyUrl,
        peerIdentity,
        hubPublicKeyPem: hubIdentity.publicKeyPem,
        handshakeTimeoutMs: 3_000,
      });
      await expect(strictClient.connect()).rejects.toThrow();
      await strictClient.close();

      // Both Hub & Peer connect over wss:// through HTTP CONNECT proxy
      await cloudPort.start();
      expect(cloudPort.getStatus().state).toBe("connected");

      const { sessionId } = await peerClient.connect();
      expect(sessionId).toMatch(/^[a-f0-9]{32}$/);
      expect(connectRequests.filter((r) => r === `localhost:${relayInfo.port}`).length).toBeGreaterThanOrEqual(2);

      // Exchange encrypted envelopes bidirectionally
      peerClient.sendEnvelope({
        type: "ping_tls",
        id: "tls_1",
        payload: { secret: "WSS_PROXY_SECRET_FROM_PEER" },
        timestamp: Date.now(),
      });
      await waitFor(() => hubReceived.length === 1);
      expect(hubReceived[0]?.envelope.payload).toEqual({ secret: "WSS_PROXY_SECRET_FROM_PEER" });

      const ok = await cloudPort.sendToPeer(peerRec.peerId, {
        type: "pong_tls",
        id: "tls_2",
        payload: { secret: "WSS_PROXY_SECRET_FROM_HUB" },
        timestamp: Date.now(),
      });
      expect(ok).toBe(true);
      await waitFor(() => peerReceived.length === 1);
      expect(peerReceived[0]?.payload).toEqual({ secret: "WSS_PROXY_SECRET_FROM_HUB" });

      // Blind relay NEVER sees plaintext secrets
      for (const frame of observedFrames) {
        expect(frame.rawPayload).not.toContain("WSS_PROXY_SECRET_FROM_PEER");
        expect(frame.rawPayload).not.toContain("WSS_PROXY_SECRET_FROM_HUB");
      }
    } finally {
      await peerClient.close();
      await cloudPort.stop();
      await tlsRelay.stop();
      for (const sock of openProxySockets) {
        sock.destroy();
      }
      await new Promise<void>((r) => proxyServer.close(() => r()));
    }
  }, 15_000);
});

// Minimal zero-dependency ASN.1 DER encoder for ephemeral test-only self-signed X.509 v3 cert (cross-OS, no openssl CLI)
function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.byteLength), content]);
}
function derSeq(...items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}
function derSet(...items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}
function derInt(value: number | Buffer): Buffer {
  const buf = typeof value === "number" ? Buffer.from([value]) : Buffer.from(value);
  const prefixed = (buf[0]! & 0x80) !== 0 ? Buffer.concat([Buffer.from([0x00]), buf]) : buf;
  return derTag(0x02, prefixed);
}
function derOid(oid: string): Buffer {
  const parts = oid.split(".").map((p) => Number.parseInt(p, 10));
  const out: number[] = [parts[0]! * 40 + parts[1]!];
  for (let i = 2; i < parts.length; i += 1) {
    let v = parts[i]!;
    const stack: number[] = [v & 0x7f];
    v >>= 7;
    while (v > 0) {
      stack.unshift((v & 0x7f) | 0x80);
      v >>= 7;
    }
    out.push(...stack);
  }
  return derTag(0x06, Buffer.from(out));
}
function derBitString(bytes: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), bytes]));
}
function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, "0");
  const s =
    pad(date.getUTCFullYear() % 100) +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    "Z";
  return derTag(0x17, Buffer.from(s, "ascii"));
}

function generateEphemeralSelfSignedCert(commonName: string): { key: string; cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "der" },
  });
  const ecdsaWithSha256 = derSeq(derOid("1.2.840.10045.4.3.2"));
  const cnAttr = derSeq(derOid("2.5.4.3"), derTag(0x0c, Buffer.from(commonName, "utf8")));
  const name = derSeq(derSet(cnAttr));
  const notBefore = new Date(Date.now() - 60_000);
  const notAfter = new Date(Date.now() + 86_400_000);
  const validity = derSeq(derUtcTime(notBefore), derUtcTime(notAfter));
  // SAN extension: DNS:localhost + IP:127.0.0.1
  const sanValue = derSeq(
    derTag(0x82, Buffer.from(commonName, "ascii")),
    derTag(0x87, Buffer.from([127, 0, 0, 1])),
  );
  const sanExt = derSeq(derOid("2.5.29.17"), derTag(0x04, sanValue));
  const extensions = derTag(0xa3, derSeq(sanExt));

  const tbs = derSeq(
    derTag(0xa0, derInt(2)), // v3
    derInt(1),
    ecdsaWithSha256,
    name,
    validity,
    name,
    Buffer.from(publicKey),
    extensions,
  );
  const signer = createSign("SHA256");
  signer.update(tbs);
  const sig = signer.sign(privateKey);
  const certDer = derSeq(tbs, ecdsaWithSha256, derBitString(sig));
  const certB64 = certDer.toString("base64").replace(/(.{64})/g, "$1\n").trim();
  return {
    key: privateKey,
    cert: `-----BEGIN CERTIFICATE-----\n${certB64}\n-----END CERTIFICATE-----\n`,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}
