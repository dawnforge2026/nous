import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { CloudPortEnvelope } from "@nous/protocol";

export interface IdentityKeyPair {
  publicKeyPem: string;
  privateKeyPem: string;
  fingerprint: string;
}

export type RelayParticipantRole = "hub" | "peer";
export type CipherDirection = "hub_to_peer" | "peer_to_hub";

export interface HandshakeHelloMessage {
  type: "handshake_hello";
  role: RelayParticipantRole;
  roomId: string;
  fingerprint: string;
  expectedPeerFingerprint: string;
  ephemeralPublicKeyB64: string;
  nonceB64: string;
  signatureB64: string;
  /** Opt-in ephemeral pairing bootstrap flag (strictly boolean `true` when requesting pairing-only tunnel). */
  pairing?: boolean;
  /** Self-presented Ed25519 SPKI PEM public key (required when `pairing === true`, bound to `fingerprint`). */
  publicKeyPem?: string;
}

export interface LocalHandshakeState {
  hello: HandshakeHelloMessage;
  ephemeralPrivateKey: KeyObject;
  ephemeralPublicDer: Buffer;
}

export interface EncryptedRelayFrame {
  type: "cipher";
  sessionId: string;
  direction: CipherDirection;
  seq: number;
  ciphertextB64: string;
  authTagB64: string;
}

export const PROTOCOL_DOMAIN = "nous-e2ee-v1";
export const RELAY_REG_DOMAIN = "nous-relay-reg-v1";
export const DEVICE_PAIR_DOMAIN = "nous-pair-v1";
export const ED25519_SPKI_DER_PREFIX_HEX = "302a300506032b6570032100";
export const X25519_SPKI_DER_PREFIX_HEX = "302a300506032b656e032100";
export const ED25519_PKCS8_DER_PREFIX_HEX = "302e020100300506032b657004220420";
export const X25519_PKCS8_DER_PREFIX_HEX = "302e020100300506032b656e04220420";
const AES_KEY_BYTES = 32;
const NONCE_PREFIX_BYTES = 4;
const GCM_AUTH_TAG_BYTES = 16;
const MAX_SAFE_SEQ = 0xffff_ffff; // 2^32 - 1 frames per ephemeral session before rekey
const X25519_SPKI_DER_PREFIX = Buffer.from(X25519_SPKI_DER_PREFIX_HEX, "hex");
const X25519_RAW_KEY_BYTES = 32;

/**
 * RFC 7748 Curve25519 low-order u-coordinates (with bit 255 cleared), covering all
 * small-order points (orders 1, 2, 4, 8 on Curve25519 and its twist) plus non-canonical
 * encodings p and p + 1. Clearing bit 255 before lookup rejects all MSB-set variants too.
 */
const LOW_ORDER_X25519_U_HEX = new Set<string>([
  "0000000000000000000000000000000000000000000000000000000000000000", // 0
  "0100000000000000000000000000000000000000000000000000000000000000", // 1
  "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800", // order-8 point A
  "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157", // order-8 point B
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", // p - 1
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", // p (0 mod p)
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", // p + 1 (1 mod p)
]);

export function isLowOrderX25519PublicKey(rawKey: Buffer): boolean {
  if (!Buffer.isBuffer(rawKey) || rawKey.byteLength !== X25519_RAW_KEY_BYTES) {
    return true;
  }
  const normalized = Buffer.from(rawKey);
  normalized[31] = normalized[31]! & 0x7f;
  return LOW_ORDER_X25519_U_HEX.has(normalized.toString("hex"));
}

/**
 * Generates a fresh Ed25519 long-term identity keypair with canonical SHA-256 SPKI fingerprint.
 */
export function generateIdentityKeyPair(): IdentityKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return {
    publicKeyPem: publicKey,
    privateKeyPem: privateKey,
    fingerprint: computePublicKeyFingerprint(publicKey),
  };
}

/**
 * Validates that `publicKeyPem` is an Ed25519 SPKI public key and returns its lowercase
 * 64-char SHA-256 hex fingerprint over canonical DER bytes.
 */
export function computePublicKeyFingerprint(publicKeyPem: string): string {
  const keyObj = createPublicKey(publicKeyPem);
  if (keyObj.asymmetricKeyType !== "ed25519") {
    throw new Error(
      `Expected an Ed25519 public key (got "${keyObj.asymmetricKeyType ?? "unknown"}")`,
    );
  }
  const spkiDer = keyObj.export({ type: "spki", format: "der" });
  return createHash("sha256").update(spkiDer).digest("hex");
}

/**
 * Loads an Ed25519 identity private key PEM from `keyPath` (or creates one with `0600` permissions).
 */
export function loadOrCreateIdentityKeyPair(keyPath: string): IdentityKeyPair {
  if (existsSync(keyPath)) {
    const privateKeyPem = readFileSync(keyPath, "utf8");
    const privObj = createPrivateKey(privateKeyPem);
    if (privObj.asymmetricKeyType !== "ed25519") {
      throw new Error(
        `Identity key at "${keyPath}" must be Ed25519 (got "${privObj.asymmetricKeyType ?? "unknown"}")`,
      );
    }
    const pubObj = createPublicKey(privObj);
    const publicKeyPem = pubObj.export({ type: "spki", format: "pem" }).toString();
    return {
      publicKeyPem,
      privateKeyPem,
      fingerprint: computePublicKeyFingerprint(publicKeyPem),
    };
  }

  mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
  const generated = generateIdentityKeyPair();
  writeFileSync(keyPath, generated.privateKeyPem, { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") {
    try {
      chmodSync(keyPath, 0o600);
    } catch {
      // Best-effort permission hardening
    }
  }
  return generated;
}

export function buildRelayRegistrationTranscript(params: {
  role: RelayParticipantRole;
  roomId: string;
  clientId: string;
  nonceB64: string;
}): Buffer {
  return Buffer.from(
    [RELAY_REG_DOMAIN, params.role, params.roomId, params.clientId, params.nonceB64].join("|"),
    "utf8",
  );
}

export function signRelayRegistration(params: {
  identity: IdentityKeyPair;
  role: RelayParticipantRole;
  roomId: string;
  clientId: string;
  nonceB64: string;
}): string {
  const transcript = buildRelayRegistrationTranscript({
    role: params.role,
    roomId: params.roomId,
    clientId: params.clientId,
    nonceB64: params.nonceB64,
  });
  const privKey = createPrivateKey(params.identity.privateKeyPem);
  return cryptoSign(null, transcript, privKey).toString("base64");
}

export function verifyRelayRegistration(params: {
  role: RelayParticipantRole;
  roomId: string;
  clientId: string;
  nonceB64: string;
  publicKeyPem: string;
  signatureB64: string;
}): { ok: true; fingerprint: string } | { ok: false; reason: string } {
  if (
    !params ||
    (params.role !== "hub" && params.role !== "peer") ||
    typeof params.roomId !== "string" ||
    typeof params.clientId !== "string" ||
    typeof params.nonceB64 !== "string" ||
    typeof params.publicKeyPem !== "string" ||
    typeof params.signatureB64 !== "string"
  ) {
    return { ok: false, reason: "INVALID_REGISTRATION_FIELDS" };
  }
  let fingerprint: string;
  let pubKey: KeyObject;
  try {
    fingerprint = computePublicKeyFingerprint(params.publicKeyPem);
    pubKey = createPublicKey(params.publicKeyPem);
  } catch {
    return { ok: false, reason: "INVALID_PUBLIC_KEY" };
  }
  if (fingerprint !== params.clientId) {
    return { ok: false, reason: "CLIENT_ID_FINGERPRINT_MISMATCH" };
  }
  if (params.role === "hub" && params.clientId !== params.roomId) {
    return { ok: false, reason: "HUB_ROOM_ID_MISMATCH" };
  }
  const transcript = buildRelayRegistrationTranscript({
    role: params.role,
    roomId: params.roomId,
    clientId: params.clientId,
    nonceB64: params.nonceB64,
  });
  let sigBuf: Buffer;
  try {
    sigBuf = Buffer.from(params.signatureB64, "base64");
  } catch {
    return { ok: false, reason: "INVALID_SIGNATURE_ENCODING" };
  }
  if (sigBuf.byteLength !== 64) {
    return { ok: false, reason: "INVALID_SIGNATURE_LENGTH" };
  }
  let valid = false;
  try {
    valid = cryptoVerify(null, transcript, pubKey, sigBuf);
  } catch {
    return { ok: false, reason: "INVALID_REGISTRATION_SIGNATURE" };
  }
  if (!valid) {
    return { ok: false, reason: "INVALID_REGISTRATION_SIGNATURE" };
  }
  return { ok: true, fingerprint };
}

export function buildDevicePairingTranscript(params: {
  ticket: string;
  fingerprint: string;
  label: string;
  platform: string;
}): Buffer {
  return Buffer.from(
    [DEVICE_PAIR_DOMAIN, params.ticket, params.fingerprint, params.label, params.platform].join("|"),
    "utf8",
  );
}

export function signDevicePairing(params: {
  identity: IdentityKeyPair;
  ticket: string;
  label: string;
  platform: string;
}): string {
  const transcript = buildDevicePairingTranscript({
    ticket: params.ticket,
    fingerprint: params.identity.fingerprint,
    label: params.label,
    platform: params.platform,
  });
  const privKey = createPrivateKey(params.identity.privateKeyPem);
  return cryptoSign(null, transcript, privKey).toString("base64");
}

export function verifyDevicePairing(params: {
  ticket: string;
  label: string;
  platform: string;
  publicKeyPem: string;
  signatureB64: string;
}): { ok: true; fingerprint: string } | { ok: false; reason: string } {
  if (
    !params ||
    typeof params.ticket !== "string" ||
    typeof params.label !== "string" ||
    typeof params.platform !== "string" ||
    typeof params.publicKeyPem !== "string" ||
    typeof params.signatureB64 !== "string"
  ) {
    return { ok: false, reason: "INVALID_PAIRING_FIELDS" };
  }
  let fingerprint: string;
  let pubKey: KeyObject;
  try {
    fingerprint = computePublicKeyFingerprint(params.publicKeyPem);
    pubKey = createPublicKey(params.publicKeyPem);
  } catch {
    return { ok: false, reason: "INVALID_PUBLIC_KEY" };
  }
  const transcript = buildDevicePairingTranscript({
    ticket: params.ticket,
    fingerprint,
    label: params.label,
    platform: params.platform,
  });
  let sigBuf: Buffer;
  try {
    sigBuf = Buffer.from(params.signatureB64, "base64");
  } catch {
    return { ok: false, reason: "INVALID_SIGNATURE_ENCODING" };
  }
  if (sigBuf.byteLength !== 64) {
    return { ok: false, reason: "INVALID_SIGNATURE_LENGTH" };
  }
  let valid = false;
  try {
    valid = cryptoVerify(null, transcript, pubKey, sigBuf);
  } catch {
    return { ok: false, reason: "INVALID_PAIRING_SIGNATURE" };
  }
  if (!valid) {
    return { ok: false, reason: "INVALID_PAIRING_SIGNATURE" };
  }
  return { ok: true, fingerprint };
}

export function buildHandshakeTranscript(params: {
  role: RelayParticipantRole;
  roomId: string;
  fingerprint: string;
  expectedPeerFingerprint: string;
  ephemeralPublicKeyB64: string;
  nonceB64: string;
}): Buffer {
  return Buffer.from(
    [
      PROTOCOL_DOMAIN,
      "handshake",
      params.role,
      params.roomId,
      params.fingerprint,
      params.expectedPeerFingerprint,
      params.ephemeralPublicKeyB64,
      params.nonceB64,
    ].join("|"),
    "utf8",
  );
}

/**
 * Creates a signed ephemeral X25519 handshake hello authenticated by the sender's Ed25519 identity key.
 */
export function createSignedHandshakeHello(params: {
  identity: IdentityKeyPair;
  role: RelayParticipantRole;
  roomId: string;
  expectedPeerFingerprint: string;
  pairing?: boolean;
}): LocalHandshakeState {
  const { publicKey: ephPub, privateKey: ephPriv } = generateKeyPairSync("x25519");
  const ephemeralPublicDer = Buffer.from(ephPub.export({ type: "spki", format: "der" }));
  const ephemeralPublicKeyB64 = ephemeralPublicDer.toString("base64");
  const nonceB64 = randomBytes(32).toString("base64");

  const transcript = buildHandshakeTranscript({
    role: params.role,
    roomId: params.roomId,
    fingerprint: params.identity.fingerprint,
    expectedPeerFingerprint: params.expectedPeerFingerprint,
    ephemeralPublicKeyB64,
    nonceB64,
  });

  const privKey = createPrivateKey(params.identity.privateKeyPem);
  const signature = cryptoSign(null, transcript, privKey);

  return {
    hello: {
      type: "handshake_hello",
      role: params.role,
      roomId: params.roomId,
      fingerprint: params.identity.fingerprint,
      expectedPeerFingerprint: params.expectedPeerFingerprint,
      ephemeralPublicKeyB64,
      nonceB64,
      signatureB64: signature.toString("base64"),
      ...(params.pairing === true
        ? { pairing: true, publicKeyPem: params.identity.publicKeyPem }
        : {}),
    },
    ephemeralPrivateKey: ephPriv,
    ephemeralPublicDer,
  };
}

/**
 * Verifies a remote participant's signed ephemeral X25519 handshake hello against a trusted Ed25519 public key.
 */
export function verifySignedHandshakeHello(params: {
  hello: HandshakeHelloMessage;
  expectedRole: RelayParticipantRole;
  expectedRoomId: string;
  expectedLocalFingerprint: string;
  remoteIdentityPublicKeyPem: string;
}):
  | {
      ok: true;
      remoteEphemeralPublicKey: KeyObject;
      remoteEphemeralPublicDer: Buffer;
    }
  | {
      ok: false;
      reason: string;
    } {
  const { hello } = params;
  if (!hello || hello.type !== "handshake_hello") {
    return { ok: false, reason: "INVALID_HANDSHAKE_TYPE" };
  }
  if (hello.role !== params.expectedRole) {
    return { ok: false, reason: `UNEXPECTED_ROLE:${hello.role}` };
  }
  if (hello.roomId !== params.expectedRoomId) {
    return { ok: false, reason: "ROOM_MISMATCH" };
  }
  if (hello.expectedPeerFingerprint !== params.expectedLocalFingerprint) {
    return { ok: false, reason: "TARGET_FINGERPRINT_MISMATCH" };
  }

  let expectedRemoteFingerprint: string;
  let remoteIdentityKey: KeyObject;
  try {
    expectedRemoteFingerprint = computePublicKeyFingerprint(params.remoteIdentityPublicKeyPem);
    remoteIdentityKey = createPublicKey(params.remoteIdentityPublicKeyPem);
  } catch {
    return { ok: false, reason: "INVALID_TRUSTED_IDENTITY_KEY" };
  }

  if (hello.fingerprint !== expectedRemoteFingerprint) {
    return { ok: false, reason: "SENDER_FINGERPRINT_MISMATCH" };
  }

  if (typeof hello.nonceB64 !== "string") {
    return { ok: false, reason: "INVALID_NONCE_TYPE" };
  }
  if (typeof hello.ephemeralPublicKeyB64 !== "string") {
    return { ok: false, reason: "INVALID_EPHEMERAL_PUBLIC_KEY" };
  }
  if (typeof hello.signatureB64 !== "string") {
    return { ok: false, reason: "INVALID_SIGNATURE_TYPE" };
  }

  let nonceBuf: Buffer;
  try {
    nonceBuf = Buffer.from(hello.nonceB64, "base64");
  } catch {
    return { ok: false, reason: "INVALID_NONCE_ENCODING" };
  }
  if (nonceBuf.byteLength < 16 || nonceBuf.byteLength > 64) {
    return { ok: false, reason: "INVALID_NONCE_LENGTH" };
  }

  let remoteEphemeralPublicDer: Buffer;
  let remoteEphemeralPublicKey: KeyObject;
  try {
    remoteEphemeralPublicDer = Buffer.from(hello.ephemeralPublicKeyB64, "base64");
    remoteEphemeralPublicKey = createPublicKey({
      key: remoteEphemeralPublicDer,
      format: "der",
      type: "spki",
    });
    if (remoteEphemeralPublicKey.asymmetricKeyType !== "x25519") {
      return { ok: false, reason: "EPHEMERAL_KEY_NOT_X25519" };
    }
    const canonicalSpkiDer = Buffer.from(
      remoteEphemeralPublicKey.export({ type: "spki", format: "der" }),
    );
    if (
      canonicalSpkiDer.byteLength !== X25519_SPKI_DER_PREFIX.byteLength + X25519_RAW_KEY_BYTES ||
      !canonicalSpkiDer.subarray(0, X25519_SPKI_DER_PREFIX.byteLength).equals(X25519_SPKI_DER_PREFIX)
    ) {
      return { ok: false, reason: "INVALID_EPHEMERAL_PUBLIC_KEY" };
    }
    const rawX25519Key = canonicalSpkiDer.subarray(X25519_SPKI_DER_PREFIX.byteLength);
    if (isLowOrderX25519PublicKey(rawX25519Key)) {
      return { ok: false, reason: "LOW_ORDER_EPHEMERAL_PUBLIC_KEY" };
    }
  } catch {
    return { ok: false, reason: "INVALID_EPHEMERAL_PUBLIC_KEY" };
  }

  const transcript = buildHandshakeTranscript({
    role: hello.role,
    roomId: hello.roomId,
    fingerprint: hello.fingerprint,
    expectedPeerFingerprint: hello.expectedPeerFingerprint,
    ephemeralPublicKeyB64: hello.ephemeralPublicKeyB64,
    nonceB64: hello.nonceB64,
  });
  let sigBuf: Buffer;
  try {
    sigBuf = Buffer.from(hello.signatureB64, "base64");
  } catch {
    return { ok: false, reason: "INVALID_SIGNATURE_ENCODING" };
  }
  if (sigBuf.byteLength !== 64) {
    return { ok: false, reason: "INVALID_SIGNATURE_LENGTH" };
  }
  let valid = false;
  try {
    valid = cryptoVerify(null, transcript, remoteIdentityKey, sigBuf);
  } catch {
    return { ok: false, reason: "INVALID_ED25519_SIGNATURE" };
  }
  if (!valid) {
    return { ok: false, reason: "INVALID_ED25519_SIGNATURE" };
  }

  return {
    ok: true,
    remoteEphemeralPublicKey,
    remoteEphemeralPublicDer,
  };
}

export interface DerivedSessionKeys {
  sessionId: string;
  sendDirection: CipherDirection;
  recvDirection: CipherDirection;
  sendKey: Buffer;
  recvKey: Buffer;
  sendNoncePrefix: Buffer;
  recvNoncePrefix: Buffer;
}

/**
 * Performs ephemeral X25519 ECDH + HKDF-SHA256 to derive directional AES-256-GCM keys and nonce prefixes.
 */
export function deriveSessionKeys(params: {
  localRole: RelayParticipantRole;
  roomId: string;
  hubHello: HandshakeHelloMessage;
  peerHello: HandshakeHelloMessage;
  localEphemeralPrivateKey: KeyObject;
  remoteEphemeralPublicKey: KeyObject;
}): DerivedSessionKeys {
  let sharedSecret: Buffer;
  try {
    sharedSecret = diffieHellman({
      privateKey: params.localEphemeralPrivateKey,
      publicKey: params.remoteEphemeralPublicKey,
    });
  } catch (err) {
    throw new Error(
      `E2EE_KEY_DERIVATION_FAILED: X25519 ECDH failed (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  if (sharedSecret.byteLength !== X25519_RAW_KEY_BYTES || sharedSecret.every((b) => b === 0)) {
    sharedSecret.fill(0);
    throw new Error("E2EE_KEY_DERIVATION_FAILED: low-order X25519 peer key produced all-zero shared secret");
  }

  try {
    const salt = createHash("sha256")
      .update(
        [
          PROTOCOL_DOMAIN,
          "salt",
          params.roomId,
          params.hubHello.fingerprint,
          params.peerHello.fingerprint,
          params.hubHello.nonceB64,
          params.peerHello.nonceB64,
          params.hubHello.ephemeralPublicKeyB64,
          params.peerHello.ephemeralPublicKeyB64,
        ].join("|"),
        "utf8",
      )
      .digest();

    const sessionId = createHash("sha256")
      .update(salt)
      .update(":session-id")
      .digest("hex")
      .slice(0, 32);

    const hubToPeerKey = Buffer.from(
      hkdfSync(
        "sha256",
        sharedSecret,
        salt,
        Buffer.from(`${PROTOCOL_DOMAIN}:key:hub_to_peer`, "utf8"),
        AES_KEY_BYTES,
      ),
    );
    const peerToHubKey = Buffer.from(
      hkdfSync(
        "sha256",
        sharedSecret,
        salt,
        Buffer.from(`${PROTOCOL_DOMAIN}:key:peer_to_hub`, "utf8"),
        AES_KEY_BYTES,
      ),
    );
    const hubToPeerNoncePrefix = Buffer.from(
      hkdfSync(
        "sha256",
        sharedSecret,
        salt,
        Buffer.from(`${PROTOCOL_DOMAIN}:nonce:hub_to_peer`, "utf8"),
        NONCE_PREFIX_BYTES,
      ),
    );
    const peerToHubNoncePrefix = Buffer.from(
      hkdfSync(
        "sha256",
        sharedSecret,
        salt,
        Buffer.from(`${PROTOCOL_DOMAIN}:nonce:peer_to_hub`, "utf8"),
        NONCE_PREFIX_BYTES,
      ),
    );

    if (params.localRole === "hub") {
      return {
        sessionId,
        sendDirection: "hub_to_peer",
        recvDirection: "peer_to_hub",
        sendKey: hubToPeerKey,
        recvKey: peerToHubKey,
        sendNoncePrefix: hubToPeerNoncePrefix,
        recvNoncePrefix: peerToHubNoncePrefix,
      };
    }

    return {
      sessionId,
      sendDirection: "peer_to_hub",
      recvDirection: "hub_to_peer",
      sendKey: peerToHubKey,
      recvKey: hubToPeerKey,
      sendNoncePrefix: peerToHubNoncePrefix,
      recvNoncePrefix: hubToPeerNoncePrefix,
    };
  } finally {
    sharedSecret.fill(0);
  }
}

export function deriveGcmNonce(prefix: Buffer, seq: number): Buffer {
  const nonce = Buffer.alloc(12);
  prefix.copy(nonce, 0, 0, NONCE_PREFIX_BYTES);
  nonce.writeBigUInt64BE(BigInt(seq), NONCE_PREFIX_BYTES);
  return nonce;
}

export function buildFrameAad(sessionId: string, direction: CipherDirection, seq: number): Buffer {
  return Buffer.from(`${PROTOCOL_DOMAIN}|frame|${sessionId}|${direction}|${seq}`, "utf8");
}

/**
 * Stateful directional AES-256-GCM cipher with strict monotonic sequence enforcement:
 * - Every outbound frame increments `sendSeq` monotonically (unique 96-bit GCM nonce per frame).
 * - Every inbound frame MUST have `seq > lastReceivedSeq` AND pass GCM auth-tag + AAD verification.
 * - `lastReceivedSeq` advances ONLY after authenticated decryption succeeds (forged frames cannot desync state).
 */
export class E2eeSessionCipher {
  public readonly sessionId: string;
  public readonly sendDirection: CipherDirection;
  public readonly recvDirection: CipherDirection;

  private readonly sendKey: Buffer;
  private readonly recvKey: Buffer;
  private readonly sendNoncePrefix: Buffer;
  private readonly recvNoncePrefix: Buffer;
  private sendSeq = 0;
  private lastReceivedSeq = 0;
  private destroyed = false;

  constructor(keys: DerivedSessionKeys) {
    this.sessionId = keys.sessionId;
    this.sendDirection = keys.sendDirection;
    this.recvDirection = keys.recvDirection;
    this.sendKey = Buffer.from(keys.sendKey);
    this.recvKey = Buffer.from(keys.recvKey);
    this.sendNoncePrefix = Buffer.from(keys.sendNoncePrefix);
    this.recvNoncePrefix = Buffer.from(keys.recvNoncePrefix);
  }

  public get currentSendSeq(): number {
    return this.sendSeq;
  }

  public get currentRecvSeq(): number {
    return this.lastReceivedSeq;
  }

  public encrypt(plaintext: Buffer | string): EncryptedRelayFrame {
    if (this.destroyed) {
      throw new Error("E2EE_SESSION_DESTROYED");
    }
    if (this.sendSeq >= MAX_SAFE_SEQ) {
      throw new Error("E2EE_SEQUENCE_EXHAUSTED: rekey required");
    }
    const seq = this.sendSeq + 1;
    const nonce = deriveGcmNonce(this.sendNoncePrefix, seq);
    const aad = buildFrameAad(this.sessionId, this.sendDirection, seq);
    const cipher = createCipheriv("aes-256-gcm", this.sendKey, nonce);
    cipher.setAAD(aad);
    const input = typeof plaintext === "string" ? Buffer.from(plaintext, "utf8") : plaintext;
    const ciphertext = Buffer.concat([cipher.update(input), cipher.final()]);
    const authTag = cipher.getAuthTag();
    this.sendSeq = seq;
    return {
      type: "cipher",
      sessionId: this.sessionId,
      direction: this.sendDirection,
      seq,
      ciphertextB64: ciphertext.toString("base64"),
      authTagB64: authTag.toString("base64"),
    };
  }

  public decrypt(frame: EncryptedRelayFrame): Buffer {
    if (this.destroyed) {
      throw new Error("E2EE_SESSION_DESTROYED");
    }
    if (!frame || frame.type !== "cipher") {
      throw new Error("E2EE_INVALID_FRAME_TYPE");
    }
    if (frame.sessionId !== this.sessionId) {
      throw new Error("E2EE_SESSION_MISMATCH");
    }
    if (frame.direction !== this.recvDirection) {
      throw new Error(`E2EE_DIRECTION_MISMATCH: expected ${this.recvDirection}, got ${frame.direction}`);
    }
    if (!Number.isSafeInteger(frame.seq) || frame.seq <= 0 || frame.seq > MAX_SAFE_SEQ) {
      throw new Error("E2EE_INVALID_SEQUENCE");
    }
    if (frame.seq <= this.lastReceivedSeq) {
      throw new Error(
        `E2EE_REPLAY_OR_OUT_OF_ORDER: seq=${frame.seq} <= lastReceivedSeq=${this.lastReceivedSeq}`,
      );
    }

    if (typeof frame.authTagB64 !== "string" || typeof frame.ciphertextB64 !== "string") {
      throw new Error("E2EE_INVALID_FRAME_ENCODING");
    }

    const authTag = Buffer.from(frame.authTagB64, "base64");
    if (authTag.byteLength !== GCM_AUTH_TAG_BYTES) {
      throw new Error("E2EE_INVALID_AUTH_TAG_LENGTH");
    }
    const ciphertext = Buffer.from(frame.ciphertextB64, "base64");
    const nonce = deriveGcmNonce(this.recvNoncePrefix, frame.seq);
    const aad = buildFrameAad(this.sessionId, this.recvDirection, frame.seq);

    const decipher = createDecipheriv("aes-256-gcm", this.recvKey, nonce);
    decipher.setAuthTag(authTag);
    decipher.setAAD(aad);

    let plaintext: Buffer;
    try {
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new Error("E2EE_DECRYPTION_FAILED: ciphertext or authentication tag invalid");
    }

    // Advance monotonic high-water mark ONLY after GCM tag verification succeeds
    this.lastReceivedSeq = frame.seq;
    return plaintext;
  }

  public encryptEnvelope(envelope: CloudPortEnvelope): EncryptedRelayFrame {
    return this.encrypt(JSON.stringify(envelope));
  }

  public decryptEnvelope(frame: EncryptedRelayFrame): CloudPortEnvelope {
    const raw = this.decrypt(frame).toString("utf8");
    const parsed = JSON.parse(raw) as CloudPortEnvelope;
    if (!parsed || typeof parsed !== "object" || typeof parsed.type !== "string") {
      throw new Error("E2EE_INVALID_ENVELOPE");
    }
    return parsed;
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.sendKey.fill(0);
    this.recvKey.fill(0);
    this.sendNoncePrefix.fill(0);
    this.recvNoncePrefix.fill(0);
  }
}
