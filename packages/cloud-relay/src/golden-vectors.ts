import {
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import {
  buildDevicePairingTranscript,
  buildFrameAad,
  buildHandshakeTranscript,
  buildRelayRegistrationTranscript,
  computePublicKeyFingerprint,
  deriveGcmNonce,
  deriveSessionKeys,
  DEVICE_PAIR_DOMAIN,
  E2eeSessionCipher,
  ED25519_PKCS8_DER_PREFIX_HEX,
  ED25519_SPKI_DER_PREFIX_HEX,
  PROTOCOL_DOMAIN,
  RELAY_REG_DOMAIN,
  X25519_PKCS8_DER_PREFIX_HEX,
  X25519_SPKI_DER_PREFIX_HEX,
  type CipherDirection,
  type EncryptedRelayFrame,
  type HandshakeHelloMessage,
  type IdentityKeyPair,
} from "./crypto.js";

export interface DeterministicKeyVector {
  rawPrivateKeyHex: string;
  rawPublicKeyHex: string;
  spkiDerHex: string;
  spkiDerB64: string;
  publicKeyPem: string;
  fingerprint?: string;
}

export interface GoldenEncryptedFrameVector {
  seq: number;
  direction: CipherDirection;
  nonceHex: string;
  aadUtf8: string;
  aadHex: string;
  plaintextUtf8: string;
  plaintextHex: string;
  frame: EncryptedRelayFrame;
  ciphertextHex: string;
  authTagHex: string;
}

export interface E2eeV1GoldenVectors {
  specVersion: 1;
  protocolDomain: string;
  relayRegistrationDomain: string;
  devicePairingDomain: string;
  derPrefixes: {
    ed25519SpkiDerPrefixHex: string;
    x25519SpkiDerPrefixHex: string;
    ed25519Pkcs8DerPrefixHex: string;
    x25519Pkcs8DerPrefixHex: string;
  };
  identities: {
    hubEd25519: DeterministicKeyVector;
    peerEd25519: DeterministicKeyVector;
  };
  ephemeralKeys: {
    hubX25519: DeterministicKeyVector;
    peerX25519: DeterministicKeyVector;
  };
  registration: {
    challengeNonceB64: string;
    hubTranscriptUtf8: string;
    hubSignatureB64: string;
    peerTranscriptUtf8: string;
    peerSignatureB64: string;
  };
  devicePairing: {
    ticket: string;
    label: string;
    platform: string;
    transcriptUtf8: string;
    signatureB64: string;
  };
  handshake: {
    roomId: string;
    hubHello: HandshakeHelloMessage;
    hubTranscriptUtf8: string;
    hubTranscriptHex: string;
    peerHello: HandshakeHelloMessage;
    peerTranscriptUtf8: string;
    peerTranscriptHex: string;
  };
  keyDerivation: {
    sharedSecretHex: string;
    saltPreimageUtf8: string;
    saltHex: string;
    sessionId: string;
    hkdfInfo: {
      hubToPeerKey: string;
      peerToHubKey: string;
      hubToPeerNoncePrefix: string;
      peerToHubNoncePrefix: string;
    };
    hubToPeerKeyHex: string;
    peerToHubKeyHex: string;
    hubToPeerNoncePrefixHex: string;
    peerToHubNoncePrefixHex: string;
  };
  frames: GoldenEncryptedFrameVector[];
  negativeCases: {
    tamperedCiphertextFrame: EncryptedRelayFrame;
    tamperedAuthTagFrame: EncryptedRelayFrame;
    wrongDirectionFrame: EncryptedRelayFrame;
    replayedSeqFrame: EncryptedRelayFrame;
  };
}

function deterministicSeed32(label: string): Buffer {
  return createHash("sha256").update(label, "utf8").digest();
}

function createDeterministicEd25519(label: string): {
  identity: IdentityKeyPair;
  vector: DeterministicKeyVector;
  privateKeyObj: KeyObject;
} {
  const seed = deterministicSeed32(label);
  const pkcs8Der = Buffer.concat([Buffer.from(ED25519_PKCS8_DER_PREFIX_HEX, "hex"), seed]);
  const privateKeyObj = createPrivateKey({ key: pkcs8Der, format: "der", type: "pkcs8" });
  const publicKeyObj = createPublicKey(privateKeyObj);
  const spkiDer = Buffer.from(publicKeyObj.export({ type: "spki", format: "der" }));
  const publicKeyPem = publicKeyObj.export({ type: "spki", format: "pem" }).toString();
  const privateKeyPem = privateKeyObj.export({ type: "pkcs8", format: "pem" }).toString();
  const fingerprint = computePublicKeyFingerprint(publicKeyPem);
  const rawPublicKey = spkiDer.subarray(spkiDer.byteLength - 32);

  return {
    identity: { publicKeyPem, privateKeyPem, fingerprint },
    privateKeyObj,
    vector: {
      rawPrivateKeyHex: seed.toString("hex"),
      rawPublicKeyHex: rawPublicKey.toString("hex"),
      spkiDerHex: spkiDer.toString("hex"),
      spkiDerB64: spkiDer.toString("base64"),
      publicKeyPem,
      fingerprint,
    },
  };
}

function createDeterministicX25519(label: string): {
  privateKeyObj: KeyObject;
  publicKeyObj: KeyObject;
  vector: DeterministicKeyVector;
} {
  const rawPriv = deterministicSeed32(label);
  const pkcs8Der = Buffer.concat([Buffer.from(X25519_PKCS8_DER_PREFIX_HEX, "hex"), rawPriv]);
  const privateKeyObj = createPrivateKey({ key: pkcs8Der, format: "der", type: "pkcs8" });
  const publicKeyObj = createPublicKey(privateKeyObj);
  const spkiDer = Buffer.from(publicKeyObj.export({ type: "spki", format: "der" }));
  const publicKeyPem = publicKeyObj.export({ type: "spki", format: "pem" }).toString();
  const rawPublicKey = spkiDer.subarray(spkiDer.byteLength - 32);

  return {
    privateKeyObj,
    publicKeyObj,
    vector: {
      rawPrivateKeyHex: rawPriv.toString("hex"),
      rawPublicKeyHex: rawPublicKey.toString("hex"),
      spkiDerHex: spkiDer.toString("hex"),
      spkiDerB64: spkiDer.toString("base64"),
      publicKeyPem,
    },
  };
}

/**
 * Generates deterministic, cross-language crypto golden test vectors for `nous-e2ee-v1`,
 * `nous-relay-reg-v1`, and `nous-pair-v1` (ready for Swift CryptoKit / Kotlin / Rust interop).
 */
export function generateE2eeV1GoldenVectors(): E2eeV1GoldenVectors {
  const hubEd = createDeterministicEd25519("nous-golden-v1:hub-ed25519-seed");
  const peerEd = createDeterministicEd25519("nous-golden-v1:peer-ed25519-seed");
  const hubX = createDeterministicX25519("nous-golden-v1:hub-x25519-ephemeral");
  const peerX = createDeterministicX25519("nous-golden-v1:peer-x25519-ephemeral");

  const roomId = hubEd.identity.fingerprint;
  const challengeNonceB64 = deterministicSeed32("nous-golden-v1:relay-challenge").toString("base64");

  const hubRegTranscript = buildRelayRegistrationTranscript({
    role: "hub",
    roomId,
    clientId: hubEd.identity.fingerprint,
    nonceB64: challengeNonceB64,
  });
  const hubRegSig = cryptoSign(null, hubRegTranscript, hubEd.privateKeyObj).toString("base64");

  const peerRegTranscript = buildRelayRegistrationTranscript({
    role: "peer",
    roomId,
    clientId: peerEd.identity.fingerprint,
    nonceB64: challengeNonceB64,
  });
  const peerRegSig = cryptoSign(null, peerRegTranscript, peerEd.privateKeyObj).toString("base64");

  const pairTicket = deterministicSeed32("nous-golden-v1:pair-ticket").toString("hex");
  const pairLabel = "Test Mobile Device";
  const pairPlatform = "ios";
  const pairTranscript = buildDevicePairingTranscript({
    ticket: pairTicket,
    fingerprint: peerEd.identity.fingerprint,
    label: pairLabel,
    platform: pairPlatform,
  });
  const pairSig = cryptoSign(null, pairTranscript, peerEd.privateKeyObj).toString("base64");

  const hubNonceB64 = deterministicSeed32("nous-golden-v1:hub-handshake-nonce").toString("base64");
  const peerNonceB64 = deterministicSeed32("nous-golden-v1:peer-handshake-nonce").toString("base64");

  const hubTranscript = buildHandshakeTranscript({
    role: "hub",
    roomId,
    fingerprint: hubEd.identity.fingerprint,
    expectedPeerFingerprint: peerEd.identity.fingerprint,
    ephemeralPublicKeyB64: hubX.vector.spkiDerB64,
    nonceB64: hubNonceB64,
  });
  const hubHello: HandshakeHelloMessage = {
    type: "handshake_hello",
    role: "hub",
    roomId,
    fingerprint: hubEd.identity.fingerprint,
    expectedPeerFingerprint: peerEd.identity.fingerprint,
    ephemeralPublicKeyB64: hubX.vector.spkiDerB64,
    nonceB64: hubNonceB64,
    signatureB64: cryptoSign(null, hubTranscript, hubEd.privateKeyObj).toString("base64"),
  };

  const peerTranscript = buildHandshakeTranscript({
    role: "peer",
    roomId,
    fingerprint: peerEd.identity.fingerprint,
    expectedPeerFingerprint: hubEd.identity.fingerprint,
    ephemeralPublicKeyB64: peerX.vector.spkiDerB64,
    nonceB64: peerNonceB64,
  });
  const peerHello: HandshakeHelloMessage = {
    type: "handshake_hello",
    role: "peer",
    roomId,
    fingerprint: peerEd.identity.fingerprint,
    expectedPeerFingerprint: hubEd.identity.fingerprint,
    ephemeralPublicKeyB64: peerX.vector.spkiDerB64,
    nonceB64: peerNonceB64,
    signatureB64: cryptoSign(null, peerTranscript, peerEd.privateKeyObj).toString("base64"),
  };

  const sharedSecret = diffieHellman({
    privateKey: peerX.privateKeyObj,
    publicKey: hubX.publicKeyObj,
  });
  const saltPreimageUtf8 = [
    PROTOCOL_DOMAIN,
    "salt",
    roomId,
    hubHello.fingerprint,
    peerHello.fingerprint,
    hubHello.nonceB64,
    peerHello.nonceB64,
    hubHello.ephemeralPublicKeyB64,
    peerHello.ephemeralPublicKeyB64,
  ].join("|");
  const salt = createHash("sha256").update(saltPreimageUtf8, "utf8").digest();

  const peerKeys = deriveSessionKeys({
    localRole: "peer",
    roomId,
    hubHello,
    peerHello,
    localEphemeralPrivateKey: peerX.privateKeyObj,
    remoteEphemeralPublicKey: hubX.publicKeyObj,
  });

  const peerCipher = new E2eeSessionCipher(peerKeys);
  const plaintexts = [
    JSON.stringify({ type: "tunnel_ping", id: "ping_1", payload: { timestamp: 1700000000000 }, timestamp: 1700000000000 }),
    JSON.stringify({ type: "http_req", id: "req_1", payload: { method: "GET", path: "/api/v1/bootstrap?view=mobile" }, timestamp: 1700000001000 }),
    JSON.stringify({ type: "ws_frame", id: "vws_1", payload: { data: "{\"type\":\"subscribe\",\"ephemeralMode\":\"active_only\"}" }, timestamp: 1700000002000 }),
  ];

  const frames: GoldenEncryptedFrameVector[] = plaintexts.map((plaintextUtf8, idx) => {
    const seq = idx + 1;
    const frame = peerCipher.encrypt(plaintextUtf8);
    const nonce = deriveGcmNonce(peerKeys.sendNoncePrefix, seq);
    const aad = buildFrameAad(peerKeys.sessionId, "peer_to_hub", seq);
    return {
      seq,
      direction: "peer_to_hub",
      nonceHex: nonce.toString("hex"),
      aadUtf8: aad.toString("utf8"),
      aadHex: aad.toString("hex"),
      plaintextUtf8,
      plaintextHex: Buffer.from(plaintextUtf8, "utf8").toString("hex"),
      frame,
      ciphertextHex: Buffer.from(frame.ciphertextB64, "base64").toString("hex"),
      authTagHex: Buffer.from(frame.authTagB64, "base64").toString("hex"),
    };
  });

  peerCipher.destroy();

  const frame1 = frames[0]!.frame;
  const tamperedCt = Buffer.from(frame1.ciphertextB64, "base64");
  tamperedCt[0] = (tamperedCt[0]! ^ 0xff) & 0xff;
  const tamperedTag = Buffer.from(frame1.authTagB64, "base64");
  tamperedTag[0] = (tamperedTag[0]! ^ 0x01) & 0xff;

  return {
    specVersion: 1,
    protocolDomain: PROTOCOL_DOMAIN,
    relayRegistrationDomain: RELAY_REG_DOMAIN,
    devicePairingDomain: DEVICE_PAIR_DOMAIN,
    derPrefixes: {
      ed25519SpkiDerPrefixHex: ED25519_SPKI_DER_PREFIX_HEX,
      x25519SpkiDerPrefixHex: X25519_SPKI_DER_PREFIX_HEX,
      ed25519Pkcs8DerPrefixHex: ED25519_PKCS8_DER_PREFIX_HEX,
      x25519Pkcs8DerPrefixHex: X25519_PKCS8_DER_PREFIX_HEX,
    },
    identities: {
      hubEd25519: hubEd.vector,
      peerEd25519: peerEd.vector,
    },
    ephemeralKeys: {
      hubX25519: hubX.vector,
      peerX25519: peerX.vector,
    },
    registration: {
      challengeNonceB64,
      hubTranscriptUtf8: hubRegTranscript.toString("utf8"),
      hubSignatureB64: hubRegSig,
      peerTranscriptUtf8: peerRegTranscript.toString("utf8"),
      peerSignatureB64: peerRegSig,
    },
    devicePairing: {
      ticket: pairTicket,
      label: pairLabel,
      platform: pairPlatform,
      transcriptUtf8: pairTranscript.toString("utf8"),
      signatureB64: pairSig,
    },
    handshake: {
      roomId,
      hubHello,
      hubTranscriptUtf8: hubTranscript.toString("utf8"),
      hubTranscriptHex: hubTranscript.toString("hex"),
      peerHello,
      peerTranscriptUtf8: peerTranscript.toString("utf8"),
      peerTranscriptHex: peerTranscript.toString("hex"),
    },
    keyDerivation: {
      sharedSecretHex: sharedSecret.toString("hex"),
      saltPreimageUtf8,
      saltHex: salt.toString("hex"),
      sessionId: peerKeys.sessionId,
      hkdfInfo: {
        hubToPeerKey: `${PROTOCOL_DOMAIN}:key:hub_to_peer`,
        peerToHubKey: `${PROTOCOL_DOMAIN}:key:peer_to_hub`,
        hubToPeerNoncePrefix: `${PROTOCOL_DOMAIN}:nonce:hub_to_peer`,
        peerToHubNoncePrefix: `${PROTOCOL_DOMAIN}:nonce:peer_to_hub`,
      },
      hubToPeerKeyHex: peerKeys.recvKey.toString("hex"),
      peerToHubKeyHex: peerKeys.sendKey.toString("hex"),
      hubToPeerNoncePrefixHex: peerKeys.recvNoncePrefix.toString("hex"),
      peerToHubNoncePrefixHex: peerKeys.sendNoncePrefix.toString("hex"),
    },
    frames,
    negativeCases: {
      tamperedCiphertextFrame: {
        ...frame1,
        ciphertextB64: tamperedCt.toString("base64"),
      },
      tamperedAuthTagFrame: {
        ...frame1,
        authTagB64: tamperedTag.toString("base64"),
      },
      wrongDirectionFrame: {
        ...frame1,
        direction: "hub_to_peer",
      },
      replayedSeqFrame: {
        ...frame1,
      },
    },
  };
}
