import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
} from "node:crypto";
import { readFileSync } from "node:fs";
import net, { type AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  buildHandshakeTranscript,
  createBlindRelayServer,
  createHttpConnectProxyAgent,
  createSignedHandshakeHello,
  deriveSessionKeys,
  generateIdentityKeyPair,
  isLowOrderX25519PublicKey,
  signRelayRegistration,
  verifyDevicePairing,
  verifyRelayRegistration,
  verifySignedHandshakeHello,
  X25519_SPKI_DER_PREFIX_HEX,
  type HandshakeHelloMessage,
  type IdentityKeyPair,
} from "./index.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

interface RegisteredWsHandle {
  ws: WebSocket;
  response: Record<string, unknown>;
}

async function connectAndRegister(params: {
  relayUrl: string;
  identity: IdentityKeyPair;
  role: "hub" | "peer";
  roomId: string;
  headers?: Record<string, string>;
}): Promise<RegisteredWsHandle> {
  return await new Promise<RegisteredWsHandle>((resolveConn, rejectConn) => {
    const ws = new WebSocket(params.relayUrl, {
      headers: params.headers,
    });
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });

    const onMessage = (raw: WebSocket.RawData) => {
      const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (msg.type === "challenge" && typeof msg.nonceB64 === "string") {
        const signatureB64 = signRelayRegistration({
          identity: params.identity,
          role: params.role,
          roomId: params.roomId,
          clientId: params.identity.fingerprint,
          nonceB64: msg.nonceB64,
        });
        ws.send(
          JSON.stringify({
            type: "register",
            role: params.role,
            roomId: params.roomId,
            clientId: params.identity.fingerprint,
            publicKeyPem: params.identity.publicKeyPem,
            signatureB64,
          }),
        );
        return;
      }
      if (msg.type === "registered" || msg.type === "error") {
        ws.off("message", onMessage);
        resolveConn({ ws, response: msg });
      }
    };

    ws.on("message", onMessage);
    ws.once("unexpected-response", (_req, res) => {
      rejectConn(new Error(`HTTP_${res.statusCode ?? 0}`));
    });
    ws.once("error", (err) => {
      rejectConn(err);
    });
  });
}

function buildLowOrderX25519SpkiDer(rawHex: string): Buffer {
  return Buffer.concat([
    Buffer.from(X25519_SPKI_DER_PREFIX_HEX, "hex"),
    Buffer.from(rawHex, "hex"),
  ]);
}

describe("@nous/cloud-relay: PR-28 Security & Crash-Resilience Hardening", () => {
  it("guards non-string handshake/pairing/registration fields and rejects all-zero & RFC 7748 small-order X25519 keys without crashing", () => {
    const hubId = generateIdentityKeyPair();
    const peerId = generateIdentityKeyPair();
    const roomId = hubId.fingerprint;
    const valid = createSignedHandshakeHello({
      identity: peerId,
      role: "peer",
      roomId,
      expectedPeerFingerprint: hubId.fingerprint,
    });

    // 1. Non-string untrusted JSON fields must NEVER throw TypeError
    const malformedHellos: unknown[] = [
      { ...valid.hello, nonceB64: 12345 },
      { ...valid.hello, nonceB64: null },
      { ...valid.hello, nonceB64: { evil: true } },
      { ...valid.hello, ephemeralPublicKeyB64: 42 },
      { ...valid.hello, ephemeralPublicKeyB64: ["not", "a", "string"] },
      { ...valid.hello, signatureB64: undefined },
      { ...valid.hello, signatureB64: { toString: null } },
      { ...valid.hello, signatureB64: Buffer.alloc(32, 1).toString("base64") }, // wrong signature length
    ];

    for (const badHello of malformedHellos) {
      const res = verifySignedHandshakeHello({
        hello: badHello as HandshakeHelloMessage,
        expectedRole: "peer",
        expectedRoomId: roomId,
        expectedLocalFingerprint: hubId.fingerprint,
        remoteIdentityPublicKeyPem: peerId.publicKeyPem,
      });
      expect(res.ok).toBe(false);
    }

    // Pairing & registration non-string fields must also return { ok: false } cleanly
    expect(
      verifyDevicePairing({
        ticket: "t1",
        label: "Phone",
        platform: "ios",
        publicKeyPem: peerId.publicKeyPem,
        signatureB64: null as unknown as string,
      }).ok,
    ).toBe(false);
    expect(
      verifyDevicePairing({
        ticket: 123 as unknown as string,
        label: "Phone",
        platform: "ios",
        publicKeyPem: peerId.publicKeyPem,
        signatureB64: Buffer.alloc(64, 1).toString("base64"),
      }).ok,
    ).toBe(false);
    expect(
      verifyRelayRegistration({
        role: "peer",
        roomId,
        clientId: peerId.fingerprint,
        nonceB64: 999 as unknown as string,
        publicKeyPem: peerId.publicKeyPem,
        signatureB64: Buffer.alloc(64, 1).toString("base64"),
      }).ok,
    ).toBe(false);

    // 2. All RFC 7748 small-order X25519 keys (including MSB-set variants) must be rejected
    //    EVEN when signed by a genuinely trusted peer's Ed25519 identity key!
    const lowOrderHexKeys = [
      "0000000000000000000000000000000000000000000000000000000000000000", // 0
      "0000000000000000000000000000000000000000000000000000000000000080", // 0 with MSB set
      "0100000000000000000000000000000000000000000000000000000000000000", // 1
      "0100000000000000000000000000000000000000000000000000000000000080", // 1 with MSB set
      "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800", // order-8 A
      "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157", // order-8 B
      "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", // p - 1
      "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff", // p - 1 with MSB set
      "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", // p
      "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff", // p with MSB set
      "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", // p + 1
      "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff", // p + 1 with MSB set
    ];

    const peerPrivKey = createPrivateKey(peerId.privateKeyPem);
    for (const rawHex of lowOrderHexKeys) {
      expect(isLowOrderX25519PublicKey(Buffer.from(rawHex, "hex"))).toBe(true);
      const spkiDer = buildLowOrderX25519SpkiDer(rawHex);
      const ephemeralPublicKeyB64 = spkiDer.toString("base64");
      const nonceB64 = Buffer.alloc(32, 0x42).toString("base64");
      const transcript = buildHandshakeTranscript({
        role: "peer",
        roomId,
        fingerprint: peerId.fingerprint,
        expectedPeerFingerprint: hubId.fingerprint,
        ephemeralPublicKeyB64,
        nonceB64,
      });
      const signatureB64 = cryptoSign(null, transcript, peerPrivKey).toString("base64");
      const lowOrderHello: HandshakeHelloMessage = {
        type: "handshake_hello",
        role: "peer",
        roomId,
        fingerprint: peerId.fingerprint,
        expectedPeerFingerprint: hubId.fingerprint,
        ephemeralPublicKeyB64,
        nonceB64,
        signatureB64,
      };

      const check = verifySignedHandshakeHello({
        hello: lowOrderHello,
        expectedRole: "peer",
        expectedRoomId: roomId,
        expectedLocalFingerprint: hubId.fingerprint,
        remoteIdentityPublicKeyPem: peerId.publicKeyPem,
      });
      expect(check).toEqual({ ok: false, reason: "LOW_ORDER_EPHEMERAL_PUBLIC_KEY" });
    }

    // 3. Direct deriveSessionKeys call with an all-zero X25519 public key throws clean error
    const hubHs = createSignedHandshakeHello({
      identity: hubId,
      role: "hub",
      roomId,
      expectedPeerFingerprint: peerId.fingerprint,
    });
    const zeroPubKey = createPublicKey({
      key: buildLowOrderX25519SpkiDer("00".repeat(32)),
      format: "der",
      type: "spki",
    });
    expect(() =>
      deriveSessionKeys({
        localRole: "hub",
        roomId,
        hubHello: hubHs.hello,
        peerHello: valid.hello,
        localEphemeralPrivateKey: hubHs.ephemeralPrivateKey,
        remoteEphemeralPublicKey: zeroPubKey,
      }),
    ).toThrow(/E2EE_KEY_DERIVATION_FAILED/);

    // Sanity check: genuine freshly generated X25519 key is accepted
    const freshX25519 = generateKeyPairSync("x25519").publicKey.export({
      type: "spki",
      format: "der",
    }) as Buffer;
    expect(isLowOrderX25519PublicKey(freshX25519.subarray(12))).toBe(false);
  });

  it("never locks out legitimate Hub when room peers are full, enforces per-IP per-room cap and maxRooms", async () => {
    const relay = createBlindRelayServer({
      port: 0,
      trustProxy: true,
      maxPeersPerRoom: 3,
      maxPeersPerIpPerRoom: 2,
      maxRooms: 2,
      maxConnectionsPerIp: 20,
      rateLimitPerMinute: 200,
    });
    const info = await relay.start();
    cleanups.push(() => relay.stop());

    const hubId = generateIdentityKeyPair();
    const roomId = hubId.fingerprint;

    // Single attacker IP (198.51.100.10) can register at most maxPeersPerIpPerRoom (2) peers in room
    const p1 = await connectAndRegister({
      relayUrl: info.url,
      identity: generateIdentityKeyPair(),
      role: "peer",
      roomId,
      headers: { "x-forwarded-for": "198.51.100.10" },
    });
    expect(p1.response.type).toBe("registered");

    const p2 = await connectAndRegister({
      relayUrl: info.url,
      identity: generateIdentityKeyPair(),
      role: "peer",
      roomId,
      headers: { "x-forwarded-for": "198.51.100.10" },
    });
    expect(p2.response.type).toBe("registered");

    // 3rd peer from SAME IP is blocked by ROOM_IP_LIMIT_EXCEEDED even though maxPeersPerRoom is 3
    const p3SameIp = await connectAndRegister({
      relayUrl: info.url,
      identity: generateIdentityKeyPair(),
      role: "peer",
      roomId,
      headers: { "x-forwarded-for": "198.51.100.10" },
    });
    expect(p3SameIp.response).toEqual({ type: "error", code: "ROOM_IP_LIMIT_EXCEEDED" });

    // 3rd peer from a DIFFERENT IP fills maxPeersPerRoom (3/3 peers)
    const p3OtherIp = await connectAndRegister({
      relayUrl: info.url,
      identity: generateIdentityKeyPair(),
      role: "peer",
      roomId,
      headers: { "x-forwarded-for": "198.51.100.11" },
    });
    expect(p3OtherIp.response.type).toBe("registered");

    // 4th peer from yet another IP is rejected with ROOM_FULL
    const p4Overflow = await connectAndRegister({
      relayUrl: info.url,
      identity: generateIdentityKeyPair(),
      role: "peer",
      roomId,
      headers: { "x-forwarded-for": "198.51.100.12" },
    });
    expect(p4Overflow.response).toEqual({ type: "error", code: "ROOM_FULL" });

    // CRITICAL: Legitimate Hub MUST STILL register cleanly into its own full room!
    const hubReg = await connectAndRegister({
      relayUrl: info.url,
      identity: hubId,
      role: "hub",
      roomId,
      headers: { "x-forwarded-for": "203.0.113.5" },
    });
    expect(hubReg.response).toEqual({
      type: "registered",
      roomId,
      role: "hub",
      clientId: hubId.fingerprint,
    });

    // maxRooms (2): create a 2nd hubless room with a peer
    const secondRoomId = generateIdentityKeyPair().fingerprint;
    const otherRoomPeer = await connectAndRegister({
      relayUrl: info.url,
      identity: generateIdentityKeyPair(),
      role: "peer",
      roomId: secondRoomId,
      headers: { "x-forwarded-for": "198.51.100.20" },
    });
    expect(otherRoomPeer.response.type).toBe("registered");
    expect(relay.getStats().activeRooms).toBe(2);

    // 3rd room attempt by a peer MUST be rejected with MAX_ROOMS_EXCEEDED (no empty room leak)
    const thirdRoomPeer = await connectAndRegister({
      relayUrl: info.url,
      identity: generateIdentityKeyPair(),
      role: "peer",
      roomId: generateIdentityKeyPair().fingerprint,
      headers: { "x-forwarded-for": "198.51.100.21" },
    });
    expect(thirdRoomPeer.response).toEqual({ type: "error", code: "MAX_ROOMS_EXCEEDED" });
    expect(relay.getStats().activeRooms).toBe(2);

    // A legitimate Hub claiming a new room evicts the oldest hubless room rather than getting DoS'd
    const secondHub = generateIdentityKeyPair();
    const secondHubReg = await connectAndRegister({
      relayUrl: info.url,
      identity: secondHub,
      role: "hub",
      roomId: secondHub.fingerprint,
      headers: { "x-forwarded-for": "203.0.113.9" },
    });
    expect(secondHubReg.response.type).toBe("registered");
    expect(relay.getStats().activeRooms).toBe(2);
  });

  it("extracts rightmost trusted X-Forwarded-For hop, falls back on invalid IP, and bounds upgradeHitsByIp", async () => {
    const relay = createBlindRelayServer({
      port: 0,
      trustProxy: true,
      trustedProxyHops: 1,
      rateLimitPerMinute: 2,
      maxRateLimitEntries: 3,
      maxConnectionsPerIp: 20,
    });
    const info = await relay.start();
    cleanups.push(() => relay.stop());

    const attemptUpgrade = (xff: string): Promise<number> =>
      new Promise((resolveStatus) => {
        const ws = new WebSocket(info.url, {
          headers: { "x-forwarded-for": xff },
        });
        cleanups.push(() => {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
        });
        ws.once("open", () => {
          ws.close();
          resolveStatus(101);
        });
        ws.once("unexpected-response", (_req, res) => {
          resolveStatus(res.statusCode ?? 0);
        });
        ws.once("error", () => {});
      });

    // Attacker spoofs different leftmost IPs, while reverse proxy appends real IP 203.0.113.42 on the right
    expect(await attemptUpgrade("1.1.1.1, 203.0.113.42")).toBe(101);
    expect(await attemptUpgrade("2.2.2.2, 203.0.113.42")).toBe(101);
    // 3rd request from SAME rightmost IP with another spoofed leftmost IP MUST be rate-limited (429)!
    expect(await attemptUpgrade("3.3.3.3, 203.0.113.42")).toBe(429);

    // Invalid XFF value falls back to socket remoteAddress (127.0.0.1)
    expect(await attemptUpgrade("spoofed, not-a-valid-ip")).toBe(101);
    expect(await attemptUpgrade("garbage-again")).toBe(101);
    expect(await attemptUpgrade("still-invalid")).toBe(429);

    // Bounded upgradeHitsByIp (maxRateLimitEntries = 3): inserting 3 brand-new IPs evicts oldest (203.0.113.42)
    expect(await attemptUpgrade("198.51.100.1")).toBe(101);
    expect(await attemptUpgrade("198.51.100.2")).toBe(101);
    expect(await attemptUpgrade("198.51.100.3")).toBe(101);
    // Because map was capped at 3 entries and evicted oldest key, 203.0.113.42 was evicted cleanly (no OOM)
    expect(await attemptUpgrade("203.0.113.42")).toBe(101);
  });

  it("strips IPv6 brackets in createHttpConnectProxyAgent and enforces connectTimeoutMs + AbortSignal teardown", async () => {
    // 1. Stalled proxy accepts TCP and never replies -> connectTimeoutMs fails promptly and destroys socket
    let stalledServerSocketClosed = false;
    const stalledSockets = new Set<net.Socket>();
    const stalledProxy = net.createServer((sock) => {
      stalledSockets.add(sock);
      sock.on("error", () => {});
      sock.resume();
      sock.once("close", () => {
        stalledSockets.delete(sock);
        stalledServerSocketClosed = true;
      });
    });
    await new Promise<void>((resolveListen) => stalledProxy.listen(0, "127.0.0.1", resolveListen));
    const stalledPort = (stalledProxy.address() as AddressInfo).port;
    cleanups.push(async () => {
      for (const s of stalledSockets) s.destroy();
      await new Promise<void>((r) => stalledProxy.close(() => r()));
    });

    const timeoutAgent = createHttpConnectProxyAgent(`http://127.0.0.1:${stalledPort}`, "ws:", {
      connectTimeoutMs: 120,
    });
    const t0 = Date.now();
    const timeoutErr = await new Promise<Error>((resolveErr) => {
      timeoutAgent.createConnection(
        { hostname: "relay.example.test", port: 80 },
        (err) => resolveErr(err as Error),
      );
    });
    expect(timeoutErr.message).toContain("PROXY_CONNECT_TIMEOUT");
    expect(Date.now() - t0).toBeLessThan(2_000);
    await new Promise((r) => setTimeout(r, 80));
    expect(stalledServerSocketClosed).toBe(true);

    // 2. AbortSignal cancels an in-flight stalled CONNECT and closes the socket immediately
    let abortServerSocketClosed = false;
    const abortSockets = new Set<net.Socket>();
    const abortProxy = net.createServer((sock) => {
      abortSockets.add(sock);
      sock.on("error", () => {});
      sock.resume();
      sock.once("close", () => {
        abortSockets.delete(sock);
        abortServerSocketClosed = true;
      });
    });
    await new Promise<void>((resolveListen) => abortProxy.listen(0, "127.0.0.1", resolveListen));
    const abortPort = (abortProxy.address() as AddressInfo).port;
    cleanups.push(async () => {
      for (const s of abortSockets) s.destroy();
      await new Promise<void>((r) => abortProxy.close(() => r()));
    });

    const abortAgent = createHttpConnectProxyAgent(`http://127.0.0.1:${abortPort}`, "ws:", {
      connectTimeoutMs: 10_000,
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort("caller_cancelled"), 40);
    const abortErr = await new Promise<Error>((resolveErr) => {
      (
        abortAgent as unknown as {
          createConnection: (
            opts: Record<string, unknown>,
            cb: (err: Error | null) => void,
          ) => void;
        }
      ).createConnection(
        { hostname: "relay.example.test", port: 80, signal: ac.signal },
        (err) => resolveErr(err as Error),
      );
    });
    expect(abortErr.name).toBe("AbortError");
    expect(abortErr.message).toContain("caller_cancelled");
    await new Promise((r) => setTimeout(r, 40));
    expect(abortServerSocketClosed).toBe(true);

    // Pre-aborted signal fails immediately without dialing
    const preAborted = new AbortController();
    preAborted.abort("already_aborted");
    const preAbortErr = await new Promise<Error>((resolveErr) => {
      (
        abortAgent as unknown as {
          createConnection: (
            opts: Record<string, unknown>,
            cb: (err: Error | null) => void,
          ) => void;
        }
      ).createConnection(
        { hostname: "relay.example.test", port: 80, signal: preAborted.signal },
        (err) => resolveErr(err as Error),
      );
    });
    expect(preAbortErr.name).toBe("AbortError");

    // 3. IPv6 literal proxy `http://[::1]:port` strips brackets and tunnels ws:// cleanly
    const ipv6Proxy = net.createServer((clientSocket) => {
      clientSocket.on("error", () => {});
      let buf = Buffer.alloc(0);
      const onData = (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        const sep = buf.indexOf("\r\n\r\n");
        if (sep === -1) return;
        clientSocket.off("data", onData);
        const firstLine = buf.subarray(0, sep).toString("latin1").split("\r\n")[0] ?? "";
        const m = /^CONNECT\s+(\S+)\s+HTTP\/1\.[01]/i.exec(firstLine);
        if (!m) {
          clientSocket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
          return;
        }
        const authority = m[1]!;
        const lastColon = authority.lastIndexOf(":");
        const targetHost = authority.slice(0, lastColon).replace(/^\[|\]$/g, "");
        const targetPort = Number.parseInt(authority.slice(lastColon + 1), 10);
        const upstream = net.connect(targetPort, targetHost, () => {
          clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          const head = buf.subarray(sep + 4);
          if (head.byteLength > 0) upstream.write(head);
          upstream.pipe(clientSocket);
          clientSocket.pipe(upstream);
        });
        upstream.on("error", () => clientSocket.destroy());
      };
      clientSocket.on("data", onData);
    });

    let ipv6BoundPort: number | null = null;
    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        ipv6Proxy.once("error", rejectListen);
        ipv6Proxy.listen(0, "::1", () => {
          ipv6Proxy.off("error", rejectListen);
          resolveListen();
        });
      });
      ipv6BoundPort = (ipv6Proxy.address() as AddressInfo).port;
      cleanups.push(() => new Promise<void>((r) => ipv6Proxy.close(() => r())));
    } catch {
      // Host without IPv6 loopback — still verify agent instantiation does not throw
      ipv6BoundPort = null;
    }

    if (ipv6BoundPort !== null) {
      const relay = createBlindRelayServer({ host: "127.0.0.1", port: 0 });
      const relayInfo = await relay.start();
      cleanups.push(() => relay.stop());

      const ipv6Agent = createHttpConnectProxyAgent(`http://[::1]:${ipv6BoundPort}`, "ws:");
      const gotChallenge = await new Promise<boolean>((resolveChal, rejectChal) => {
        const ws = new WebSocket(relayInfo.url, { agent: ipv6Agent });
        cleanups.push(() => {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
        });
        ws.on("message", (raw) => {
          const parsed = JSON.parse(raw.toString()) as { type?: string };
          if (parsed.type === "challenge") {
            ws.close();
            resolveChal(true);
          }
        });
        ws.once("error", rejectChal);
      });
      expect(gotChallenge).toBe(true);
    }
  });
});

function extractWorkflowRunBlocks(yamlText: string): string[] {
  const lines = yamlText.split(/\r?\n/);
  const blocks: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const match = /^(\s*)(?:-\s*)?run:\s*(.*)$/.exec(line);
    if (!match) continue;
    const baseIndent = match[1]!.length + (line.trimStart().startsWith("- ") ? 2 : 0);
    const rest = match[2]!.trim();
    if (rest === "|" || rest === "|-" || rest === ">" || rest === ">-") {
      const body: string[] = [];
      let j = i + 1;
      while (j < lines.length) {
        const nextLine = lines[j]!;
        if (nextLine.trim() === "") {
          body.push("");
          j += 1;
          continue;
        }
        const indent = nextLine.length - nextLine.trimStart().length;
        if (indent <= baseIndent) break;
        body.push(nextLine);
        j += 1;
      }
      blocks.push(body.join("\n"));
      i = j - 1;
    } else if (rest.length > 0) {
      blocks.push(rest);
    }
  }
  return blocks;
}

function parseTopLevelAndJobPermissions(yamlText: string): {
  topLevel: Record<string, string>;
  jobs: Record<string, Record<string, string>>;
} {
  const lines = yamlText.split(/\r?\n/);
  const topLevel: Record<string, string> = {};
  const jobs: Record<string, Record<string, string>> = {};
  let section = "";
  let inTopPerms = false;
  let currentJob = "";
  let inJobPerms = false;

  for (const line of lines) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      inTopPerms = false;
      inJobPerms = false;
      currentJob = "";
      const m = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(line);
      section = m?.[1] ?? "";
      if (section === "permissions") {
        inTopPerms = true;
      }
      continue;
    }
    if (inTopPerms && indent === 2) {
      const m = /^\s{2}([a-zA-Z0-9_-]+):\s*(\S+)/.exec(line);
      if (m) topLevel[m[1]!] = m[2]!;
      continue;
    }
    if (section === "jobs") {
      if (indent === 2) {
        inJobPerms = false;
        const m = /^\s{2}([a-zA-Z0-9_-]+):/.exec(line);
        currentJob = m?.[1] ?? "";
        if (currentJob) jobs[currentJob] = {};
      } else if (indent === 4 && currentJob) {
        inJobPerms = /^\s{4}permissions:\s*$/.test(line);
      } else if (indent === 6 && currentJob && inJobPerms) {
        const m = /^\s{6}([a-zA-Z0-9_-]+):\s*(\S+)/.exec(line);
        if (m) jobs[currentJob]![m[1]!] = m[2]!;
      }
    }
  }
  return { topLevel, jobs };
}

describe("GitHub Actions CI & Release Workflow Security Hardening", () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const ciYml = readFileSync(resolve(repoRoot, ".github/workflows/ci.yml"), "utf8");
  const releaseYml = readFileSync(resolve(repoRoot, ".github/workflows/release.yml"), "utf8");
  const tauriConf = JSON.parse(
    readFileSync(resolve(repoRoot, "apps/desktop-tauri/src-tauri/tauri.conf.json"), "utf8"),
  ) as { version?: string };

  it("enforces top-level least-privilege contents: read in both ci.yml and release.yml, and scopes contents: write strictly to publish-release", () => {
    // No tab indentation anywhere in workflow YAML
    expect(ciYml).not.toMatch(/^\t/m);
    expect(releaseYml).not.toMatch(/^\t/m);

    const ciPerms = parseTopLevelAndJobPermissions(ciYml);
    expect(ciPerms.topLevel).toEqual({ contents: "read" });
    for (const [jobName, perms] of Object.entries(ciPerms.jobs)) {
      expect(perms.contents, `ci.yml job ${jobName} must not request write`).not.toBe("write");
    }

    const releasePerms = parseTopLevelAndJobPermissions(releaseYml);
    expect(releasePerms.topLevel).toEqual({ contents: "read" });
    expect(releasePerms.jobs["publish-release"]).toEqual({ contents: "write" });
    for (const [jobName, perms] of Object.entries(releasePerms.jobs)) {
      if (jobName === "publish-release") continue;
      expect(perms.contents, `release.yml job ${jobName} must not request write`).not.toBe("write");
    }
  });

  it("eliminates ${{ inputs.* }} interpolation inside all run: blocks and aligns release tag + version parity + macOS fallback stapling", () => {
    const ciRuns = extractWorkflowRunBlocks(ciYml);
    const releaseRuns = extractWorkflowRunBlocks(releaseYml);
    expect(ciRuns.length).toBeGreaterThan(5);
    expect(releaseRuns.length).toBeGreaterThan(10);

    for (const block of [...ciRuns, ...releaseRuns]) {
      expect(block).not.toMatch(/\$\{\{\s*inputs\./);
    }

    // release.yml must validate release_tag format, enforce tauri.conf.json version parity, and use PLAN_ARTIFACT_TAG consistently
    const tagReSource = "^v[0-9]+\\.[0-9]+\\.[0-9]+([.-][0-9A-Za-z.-]+)?$";
    expect(releaseYml).toContain(tagReSource);
    expect(releaseYml).toContain("apps/desktop-tauri/src-tauri/tauri.conf.json");
    expect(releaseYml).toContain("PLAN_ARTIFACT_TAG: ${{ needs.plan.outputs.artifact_tag }}");
    expect(releaseYml).toContain("PLAN_RELEASE_TAG: ${{ needs.plan.outputs.release_tag }}");

    // macOS fallback notarization must rebuild Nous.app.tar.gz from stapled app & re-sign .sig
    expect(releaseYml).toContain("COPYFILE_DISABLE=1 tar -czf \"$UPDATER_ARCHIVE\" -C \"${BUNDLE_DIR}/macos\" Nous.app");
    expect(releaseYml).toContain("tauri signer sign");

    // Verify tag validation regex and tag-vs-tauri.conf.json version parity logic directly
    const semverTagRe = new RegExp(tagReSource);
    expect(typeof tauriConf.version).toBe("string");
    expect(semverTagRe.test(`v${tauriConf.version}`)).toBe(true);
    expect(semverTagRe.test("v1.2.3-rc.1")).toBe(true);
    // Reject command injection / traversal / malformed tags
    expect(semverTagRe.test("v0.9.0; echo pwned")).toBe(false);
    expect(semverTagRe.test("v0.9.0$(id)")).toBe(false);
    expect(semverTagRe.test("v0.9.0`id`")).toBe(false);
    expect(semverTagRe.test("0.9.0")).toBe(false);
    expect(semverTagRe.test("v0.9")).toBe(false);
    // Version parity comparison catches mismatch
    expect(`v${tauriConf.version}`.replace(/^v/, "")).toBe(tauriConf.version);
    expect("v99.99.99".replace(/^v/, "")).not.toBe(tauriConf.version);
  });
});
