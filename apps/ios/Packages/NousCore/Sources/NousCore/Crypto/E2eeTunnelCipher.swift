import CryptoKit
import Foundation

public struct HandshakeHelloMessage: Codable, Sendable, Equatable {
    public let type: String
    public let role: RelayParticipantRole
    public let roomId: String
    public let fingerprint: String
    public let expectedPeerFingerprint: String
    public let ephemeralPublicKeyB64: String
    public let nonceB64: String
    public let signatureB64: String
    public let pairing: Bool?
    public let publicKeyPem: String?

    public init(
        type: String = "handshake_hello",
        role: RelayParticipantRole,
        roomId: String,
        fingerprint: String,
        expectedPeerFingerprint: String,
        ephemeralPublicKeyB64: String,
        nonceB64: String,
        signatureB64: String,
        pairing: Bool? = nil,
        publicKeyPem: String? = nil
    ) {
        self.type = type
        self.role = role
        self.roomId = roomId
        self.fingerprint = fingerprint
        self.expectedPeerFingerprint = expectedPeerFingerprint
        self.ephemeralPublicKeyB64 = ephemeralPublicKeyB64
        self.nonceB64 = nonceB64
        self.signatureB64 = signatureB64
        self.pairing = pairing
        self.publicKeyPem = publicKeyPem
    }
}

public struct LocalHandshakeState: Sendable {
    public let hello: HandshakeHelloMessage
    public let ephemeralPrivateKeyRaw: Data
    public let ephemeralPublicDer: Data
}

public struct EncryptedRelayFrame: Codable, Sendable, Equatable {
    public let type: String
    public let sessionId: String
    public let direction: CipherDirection
    public let seq: UInt64
    public let ciphertextB64: String
    public let authTagB64: String

    public init(
        type: String = "cipher",
        sessionId: String,
        direction: CipherDirection,
        seq: UInt64,
        ciphertextB64: String,
        authTagB64: String
    ) {
        self.type = type
        self.sessionId = sessionId
        self.direction = direction
        self.seq = seq
        self.ciphertextB64 = ciphertextB64
        self.authTagB64 = authTagB64
    }
}

public struct DerivedSessionKeys: Sendable, Equatable {
    public let sessionId: String
    public let sendDirection: CipherDirection
    public let recvDirection: CipherDirection
    public let sendKey: Data
    public let recvKey: Data
    public let sendNoncePrefix: Data
    public let recvNoncePrefix: Data
    public let sharedSecret: Data
    public let salt: Data
}

public enum E2eeHandshake {
    public static func createSignedHandshakeHello(
        identity: NousIdentity,
        role: RelayParticipantRole,
        roomId: String,
        expectedPeerFingerprint: String,
        ephemeralPrivateKeyRaw: Data? = nil,
        nonce: Data? = nil,
        pairing: Bool = false
    ) throws -> LocalHandshakeState {
        let ephPriv: Curve25519.KeyAgreement.PrivateKey
        if let raw = ephemeralPrivateKeyRaw {
            guard raw.count == 32 else {
                throw NousCryptoError.invalidKeyLength(expected: 32, actual: raw.count)
            }
            ephPriv = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: raw)
        } else {
            ephPriv = Curve25519.KeyAgreement.PrivateKey()
        }

        let ephPubDer = NousIdentity.encodeX25519SpkiDer(rawPublicKey: ephPriv.publicKey.rawRepresentation)
        let ephPubB64 = ephPubDer.base64EncodedString()

        let nonceData: Data
        if let provided = nonce {
            nonceData = provided
        } else {
            var randomBytes = [UInt8](repeating: 0, count: 32)
            for i in 0..<randomBytes.count {
                randomBytes[i] = UInt8.random(in: 0...255)
            }
            nonceData = Data(randomBytes)
        }
        let nonceB64 = nonceData.base64EncodedString()

        let transcript = NousIdentity.buildHandshakeTranscript(
            role: role,
            roomId: roomId,
            fingerprint: identity.fingerprint,
            expectedPeerFingerprint: expectedPeerFingerprint,
            ephemeralPublicKeyB64: ephPubB64,
            nonceB64: nonceB64
        )
        let sigB64 = try identity.signBase64(transcript)

        let hello = HandshakeHelloMessage(
            role: role,
            roomId: roomId,
            fingerprint: identity.fingerprint,
            expectedPeerFingerprint: expectedPeerFingerprint,
            ephemeralPublicKeyB64: ephPubB64,
            nonceB64: nonceB64,
            signatureB64: sigB64,
            pairing: pairing ? true : nil,
            publicKeyPem: pairing ? identity.publicKeyPem : nil
        )
        return LocalHandshakeState(
            hello: hello,
            ephemeralPrivateKeyRaw: ephPriv.rawRepresentation,
            ephemeralPublicDer: ephPubDer
        )
    }

    public static func verifySignedHandshakeHello(
        hello: HandshakeHelloMessage,
        expectedRole: RelayParticipantRole,
        expectedRoomId: String,
        expectedLocalFingerprint: String,
        remoteIdentityPublicKeyPem: String
    ) throws -> Curve25519.KeyAgreement.PublicKey {
        guard hello.type == "handshake_hello" else {
            throw NousCryptoError.invalidHandshake("INVALID_HANDSHAKE_TYPE")
        }
        guard hello.role == expectedRole else {
            throw NousCryptoError.invalidHandshake("UNEXPECTED_ROLE:\(hello.role.rawValue)")
        }
        guard hello.roomId == expectedRoomId else {
            throw NousCryptoError.invalidHandshake("ROOM_MISMATCH")
        }
        guard hello.expectedPeerFingerprint == expectedLocalFingerprint else {
            throw NousCryptoError.invalidHandshake("TARGET_FINGERPRINT_MISMATCH")
        }

        let remoteIdentityDer = try NousIdentity.decodePublicKeyPem(remoteIdentityPublicKeyPem)
        let remoteIdentityPub = try NousIdentity.decodeEd25519SpkiDer(remoteIdentityDer)
        let expectedRemoteFp = NousIdentity.sha256Hex(remoteIdentityDer)
        guard hello.fingerprint == expectedRemoteFp else {
            throw NousCryptoError.invalidHandshake("SENDER_FINGERPRINT_MISMATCH")
        }

        guard let nonceData = Data(base64Encoded: hello.nonceB64),
              nonceData.count >= 16 && nonceData.count <= 64 else {
            throw NousCryptoError.invalidHandshake("INVALID_NONCE_LENGTH")
        }

        guard let ephDer = Data(base64Encoded: hello.ephemeralPublicKeyB64) else {
            throw NousCryptoError.invalidHandshake("INVALID_EPHEMERAL_PUBLIC_KEY")
        }
        let remoteEphPub = try NousIdentity.decodeX25519SpkiDer(ephDer)

        guard let sigData = Data(base64Encoded: hello.signatureB64) else {
            throw NousCryptoError.invalidBase64
        }
        let transcript = NousIdentity.buildHandshakeTranscript(
            role: hello.role,
            roomId: hello.roomId,
            fingerprint: hello.fingerprint,
            expectedPeerFingerprint: hello.expectedPeerFingerprint,
            ephemeralPublicKeyB64: hello.ephemeralPublicKeyB64,
            nonceB64: hello.nonceB64
        )
        guard remoteIdentityPub.isValidSignature(sigData, for: transcript) else {
            throw NousCryptoError.invalidHandshake("INVALID_ED25519_SIGNATURE")
        }
        return remoteEphPub
    }

    public static func deriveSessionKeys(
        localRole: RelayParticipantRole,
        roomId: String,
        hubHello: HandshakeHelloMessage,
        peerHello: HandshakeHelloMessage,
        localEphemeralPrivateKeyRaw: Data,
        remoteEphemeralPublicKey: Curve25519.KeyAgreement.PublicKey
    ) throws -> DerivedSessionKeys {
        let localPriv = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: localEphemeralPrivateKeyRaw)
        let shared = try localPriv.sharedSecretFromKeyAgreement(with: remoteEphemeralPublicKey)
        let sharedData = shared.withUnsafeBytes { Data($0) }

        let saltPreimage = [
            NousCryptoConstants.protocolDomain,
            "salt",
            roomId,
            hubHello.fingerprint,
            peerHello.fingerprint,
            hubHello.nonceB64,
            peerHello.nonceB64,
            hubHello.ephemeralPublicKeyB64,
            peerHello.ephemeralPublicKeyB64,
        ].joined(separator: "|")

        let salt = Data(SHA256.hash(data: Data(saltPreimage.utf8)))
        var sessionIdInput = Data(salt)
        sessionIdInput.append(Data(":session-id".utf8))
        let sessionId = String(NousIdentity.sha256Hex(sessionIdInput).prefix(32))

        let ikm = SymmetricKey(data: sharedData)
        let hubToPeerKey = HKDF<SHA256>.deriveKey(
            inputKeyMaterial: ikm,
            salt: salt,
            info: Data("\(NousCryptoConstants.protocolDomain):key:hub_to_peer".utf8),
            outputByteCount: 32
        ).withUnsafeBytes { Data($0) }

        let peerToHubKey = HKDF<SHA256>.deriveKey(
            inputKeyMaterial: ikm,
            salt: salt,
            info: Data("\(NousCryptoConstants.protocolDomain):key:peer_to_hub".utf8),
            outputByteCount: 32
        ).withUnsafeBytes { Data($0) }

        let hubToPeerNoncePrefix = HKDF<SHA256>.deriveKey(
            inputKeyMaterial: ikm,
            salt: salt,
            info: Data("\(NousCryptoConstants.protocolDomain):nonce:hub_to_peer".utf8),
            outputByteCount: 4
        ).withUnsafeBytes { Data($0) }

        let peerToHubNoncePrefix = HKDF<SHA256>.deriveKey(
            inputKeyMaterial: ikm,
            salt: salt,
            info: Data("\(NousCryptoConstants.protocolDomain):nonce:peer_to_hub".utf8),
            outputByteCount: 4
        ).withUnsafeBytes { Data($0) }

        if localRole == .hub {
            return DerivedSessionKeys(
                sessionId: sessionId,
                sendDirection: .hubToPeer,
                recvDirection: .peerToHub,
                sendKey: hubToPeerKey,
                recvKey: peerToHubKey,
                sendNoncePrefix: hubToPeerNoncePrefix,
                recvNoncePrefix: peerToHubNoncePrefix,
                sharedSecret: sharedData,
                salt: salt
            )
        } else {
            return DerivedSessionKeys(
                sessionId: sessionId,
                sendDirection: .peerToHub,
                recvDirection: .hubToPeer,
                sendKey: peerToHubKey,
                recvKey: hubToPeerKey,
                sendNoncePrefix: peerToHubNoncePrefix,
                recvNoncePrefix: hubToPeerNoncePrefix,
                sharedSecret: sharedData,
                salt: salt
            )
        }
    }

    public static func deriveGcmNonce(prefix: Data, seq: UInt64) -> Data {
        var nonce = Data(capacity: 12)
        nonce.append(prefix.prefix(4))
        var bigEndianSeq = seq.bigEndian
        withUnsafeBytes(of: &bigEndianSeq) { nonce.append(contentsOf: $0) }
        return nonce
    }

    public static func buildFrameAad(sessionId: String, direction: CipherDirection, seq: UInt64) -> Data {
        Data("\(NousCryptoConstants.protocolDomain)|frame|\(sessionId)|\(direction.rawValue)|\(seq)".utf8)
    }
}

/// Thread-safe stateful directional AES-256-GCM cipher with strict monotonic anti-replay.
/// High-water mark `lastReceivedSeq` advances ONLY after authenticated decryption succeeds.
public final class E2eeTunnelCipher: @unchecked Sendable {
    public static let maxSafeSeq: UInt64 = 0xFFFF_FFFF

    public let sessionId: String
    public let sendDirection: CipherDirection
    public let recvDirection: CipherDirection

    private let lock = NSLock()
    private var sendKey: Data
    private var recvKey: Data
    private var sendNoncePrefix: Data
    private var recvNoncePrefix: Data
    private var sendSeq: UInt64 = 0
    private var lastReceivedSeq: UInt64 = 0
    private var destroyed: Bool = false

    public init(keys: DerivedSessionKeys) {
        self.sessionId = keys.sessionId
        self.sendDirection = keys.sendDirection
        self.recvDirection = keys.recvDirection
        self.sendKey = keys.sendKey
        self.recvKey = keys.recvKey
        self.sendNoncePrefix = keys.sendNoncePrefix
        self.recvNoncePrefix = keys.recvNoncePrefix
    }

    public var currentSendSeq: UInt64 {
        lock.lock()
        defer { lock.unlock() }
        return sendSeq
    }

    public var currentRecvSeq: UInt64 {
        lock.lock()
        defer { lock.unlock() }
        return lastReceivedSeq
    }

    public func encrypt(_ plaintext: Data) throws -> EncryptedRelayFrame {
        lock.lock()
        defer { lock.unlock() }

        guard !destroyed else { throw NousCryptoError.sessionDestroyed }
        guard sendSeq < Self.maxSafeSeq else { throw NousCryptoError.sequenceExhausted }

        let nextSeq = sendSeq + 1
        let nonceData = E2eeHandshake.deriveGcmNonce(prefix: sendNoncePrefix, seq: nextSeq)
        let nonce = try AES.GCM.Nonce(data: nonceData)
        let aad = E2eeHandshake.buildFrameAad(sessionId: sessionId, direction: sendDirection, seq: nextSeq)
        let sealed = try AES.GCM.seal(plaintext, using: SymmetricKey(data: sendKey), nonce: nonce, authenticating: aad)

        sendSeq = nextSeq
        return EncryptedRelayFrame(
            type: "cipher",
            sessionId: sessionId,
            direction: sendDirection,
            seq: nextSeq,
            ciphertextB64: sealed.ciphertext.base64EncodedString(),
            authTagB64: sealed.tag.base64EncodedString()
        )
    }

    public func encryptString(_ plaintext: String) throws -> EncryptedRelayFrame {
        try encrypt(Data(plaintext.utf8))
    }

    public func decrypt(_ frame: EncryptedRelayFrame) throws -> Data {
        lock.lock()
        defer { lock.unlock() }

        guard !destroyed else { throw NousCryptoError.sessionDestroyed }
        guard frame.type == "cipher" else { throw NousCryptoError.invalidFrameType }
        guard frame.sessionId == sessionId else { throw NousCryptoError.sessionMismatch }
        guard frame.direction == recvDirection else {
            throw NousCryptoError.directionMismatch(expected: recvDirection.rawValue, actual: frame.direction.rawValue)
        }
        guard frame.seq > 0 && frame.seq <= Self.maxSafeSeq else {
            throw NousCryptoError.invalidSequence
        }
        guard frame.seq > lastReceivedSeq else {
            throw NousCryptoError.replayOrOutOfOrder(seq: frame.seq, lastReceivedSeq: lastReceivedSeq)
        }

        guard let authTag = Data(base64Encoded: frame.authTagB64) else {
            throw NousCryptoError.invalidBase64
        }
        guard authTag.count == 16 else {
            throw NousCryptoError.invalidAuthTagLength(actual: authTag.count)
        }
        guard let ciphertext = Data(base64Encoded: frame.ciphertextB64) else {
            throw NousCryptoError.invalidBase64
        }

        let nonceData = E2eeHandshake.deriveGcmNonce(prefix: recvNoncePrefix, seq: frame.seq)
        let nonce = try AES.GCM.Nonce(data: nonceData)
        let aad = E2eeHandshake.buildFrameAad(sessionId: sessionId, direction: recvDirection, seq: frame.seq)
        let box = try AES.GCM.SealedBox(nonce: nonce, ciphertext: ciphertext, tag: authTag)

        let plaintext: Data
        do {
            plaintext = try AES.GCM.open(box, using: SymmetricKey(data: recvKey), authenticating: aad)
        } catch {
            throw NousCryptoError.decryptionFailed
        }

        // Advance monotonic high-water mark ONLY after GCM tag verification succeeds
        lastReceivedSeq = frame.seq
        return plaintext
    }

    public func destroy() {
        lock.lock()
        defer { lock.unlock() }
        if destroyed { return }
        destroyed = true
        sendKey.resetBytes(in: 0..<sendKey.count)
        recvKey.resetBytes(in: 0..<recvKey.count)
        sendNoncePrefix.resetBytes(in: 0..<sendNoncePrefix.count)
        recvNoncePrefix.resetBytes(in: 0..<recvNoncePrefix.count)
    }
}
