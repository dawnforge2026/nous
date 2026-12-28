import CryptoKit
import Foundation

public enum NousCryptoError: Error, Sendable, Equatable, LocalizedError {
    case invalidHexString
    case invalidBase64
    case invalidPemFormat
    case invalidSpkiPrefix
    case invalidKeyLength(expected: Int, actual: Int)
    case invalidSignatureLength(actual: Int)
    case invalidSignature
    case invalidHandshake(String)
    case sessionDestroyed
    case sequenceExhausted
    case invalidFrameType
    case sessionMismatch
    case directionMismatch(expected: String, actual: String)
    case invalidSequence
    case replayOrOutOfOrder(seq: UInt64, lastReceivedSeq: UInt64)
    case invalidAuthTagLength(actual: Int)
    case decryptionFailed
    case invalidEnvelope
    case invalidEncryptionKeyLength
    case invalidIvLength
    case commonCryptoFailure(Int32)

    public var errorDescription: String? {
        switch self {
        case .invalidHexString: return "Invalid hexadecimal string"
        case .invalidBase64: return "Invalid base64 encoding"
        case .invalidPemFormat: return "Invalid PEM public key format"
        case .invalidSpkiPrefix: return "Invalid ASN.1 SPKI DER key prefix"
        case .invalidKeyLength(let e, let a): return "Invalid key length: expected \(e), got \(a)"
        case .invalidSignatureLength(let a): return "Invalid signature length: expected 64, got \(a)"
        case .invalidSignature: return "Ed25519 signature verification failed"
        case .invalidHandshake(let reason): return "Handshake rejected: \(reason)"
        case .sessionDestroyed: return "E2EE_SESSION_DESTROYED"
        case .sequenceExhausted: return "E2EE_SEQUENCE_EXHAUSTED"
        case .invalidFrameType: return "E2EE_INVALID_FRAME_TYPE"
        case .sessionMismatch: return "E2EE_SESSION_MISMATCH"
        case .directionMismatch(let e, let a): return "E2EE_DIRECTION_MISMATCH: expected \(e), got \(a)"
        case .invalidSequence: return "E2EE_INVALID_SEQUENCE"
        case .replayOrOutOfOrder(let seq, let last): return "E2EE_REPLAY_OR_OUT_OF_ORDER: seq=\(seq) <= last=\(last)"
        case .invalidAuthTagLength(let a): return "E2EE_INVALID_AUTH_TAG_LENGTH: \(a)"
        case .decryptionFailed: return "E2EE_DECRYPTION_FAILED"
        case .invalidEnvelope: return "E2EE_INVALID_ENVELOPE"
        case .invalidEncryptionKeyLength: return "Expected 32-byte AES-256 key"
        case .invalidIvLength: return "Expected 16-byte IV"
        case .commonCryptoFailure(let status): return "CommonCrypto failed with status \(status)"
        }
    }
}

public enum NousCryptoConstants {
    public static let protocolDomain = "nous-e2ee-v1"
    public static let relayRegDomain = "nous-relay-reg-v1"
    public static let devicePairDomain = "nous-pair-v1"

    /// 12-byte ASN.1 SPKI DER prefix for 32-byte Ed25519 public key (44 bytes total).
    public static let ed25519SpkiDerPrefixHex = "302a300506032b6570032100"
    /// 12-byte ASN.1 SPKI DER prefix for 32-byte X25519 public key (44 bytes total).
    public static let x25519SpkiDerPrefixHex = "302a300506032b656e032100"

    public static let ed25519SpkiDerPrefix = Data([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00])
    public static let x25519SpkiDerPrefix = Data([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x03, 0x21, 0x00])
}

public enum RelayParticipantRole: String, Codable, Sendable {
    case hub
    case peer
}

public enum CipherDirection: String, Codable, Sendable {
    case hubToPeer = "hub_to_peer"
    case peerToHub = "peer_to_hub"
}

public extension Data {
    init?(hexString: String) {
        let trimmed = hexString.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count % 2 == 0 else { return nil }
        var bytes = Data()
        bytes.reserveCapacity(trimmed.count / 2)
        var index = trimmed.startIndex
        while index < trimmed.endIndex {
            let nextIndex = trimmed.index(index, offsetBy: 2)
            guard let byte = UInt8(trimmed[index..<nextIndex], radix: 16) else {
                return nil
            }
            bytes.append(byte)
            index = nextIndex
        }
        self = bytes
    }

    var lowercaseHexString: String {
        map { String(format: "%02x", $0) }.joined()
    }
}

public struct NousIdentity: Sendable {
    public let rawPrivateKey: Data
    public let rawPublicKey: Data
    public let spkiDer: Data
    public let publicKeyPem: String
    public let fingerprint: String

    public init() {
        let priv = Curve25519.Signing.PrivateKey()
        let rawPriv = priv.rawRepresentation
        let rawPub = priv.publicKey.rawRepresentation
        let der = Self.encodeEd25519SpkiDer(rawPublicKey: rawPub)
        self.rawPrivateKey = rawPriv
        self.rawPublicKey = rawPub
        self.spkiDer = der
        self.publicKeyPem = Self.encodePublicKeyPem(spkiDer: der)
        self.fingerprint = Self.sha256Hex(der)
    }

    public init(rawPrivateKey: Data) throws {
        guard rawPrivateKey.count == 32 else {
            throw NousCryptoError.invalidKeyLength(expected: 32, actual: rawPrivateKey.count)
        }
        let priv = try Curve25519.Signing.PrivateKey(rawRepresentation: rawPrivateKey)
        let rawPub = priv.publicKey.rawRepresentation
        let der = Self.encodeEd25519SpkiDer(rawPublicKey: rawPub)
        self.rawPrivateKey = rawPrivateKey
        self.rawPublicKey = rawPub
        self.spkiDer = der
        self.publicKeyPem = Self.encodePublicKeyPem(spkiDer: der)
        self.fingerprint = Self.sha256Hex(der)
    }

    public func sign(_ data: Data) throws -> Data {
        let priv = try Curve25519.Signing.PrivateKey(rawRepresentation: rawPrivateKey)
        return try priv.signature(for: data)
    }

    public func signBase64(_ data: Data) throws -> String {
        try sign(data).base64EncodedString()
    }

    // MARK: - SPKI / PEM / Fingerprint Helpers

    public static func encodeEd25519SpkiDer(rawPublicKey: Data) -> Data {
        var out = Data(capacity: 44)
        out.append(NousCryptoConstants.ed25519SpkiDerPrefix)
        out.append(rawPublicKey)
        return out
    }

    public static func encodeX25519SpkiDer(rawPublicKey: Data) -> Data {
        var out = Data(capacity: 44)
        out.append(NousCryptoConstants.x25519SpkiDerPrefix)
        out.append(rawPublicKey)
        return out
    }

    public static func decodeEd25519SpkiDer(_ spkiDer: Data) throws -> Curve25519.Signing.PublicKey {
        guard spkiDer.count == 44 else {
            throw NousCryptoError.invalidKeyLength(expected: 44, actual: spkiDer.count)
        }
        guard spkiDer.prefix(12) == NousCryptoConstants.ed25519SpkiDerPrefix else {
            throw NousCryptoError.invalidSpkiPrefix
        }
        let raw = spkiDer.suffix(32)
        return try Curve25519.Signing.PublicKey(rawRepresentation: raw)
    }

    public static func decodeX25519SpkiDer(_ spkiDer: Data) throws -> Curve25519.KeyAgreement.PublicKey {
        guard spkiDer.count == 44 else {
            throw NousCryptoError.invalidKeyLength(expected: 44, actual: spkiDer.count)
        }
        guard spkiDer.prefix(12) == NousCryptoConstants.x25519SpkiDerPrefix else {
            throw NousCryptoError.invalidSpkiPrefix
        }
        let raw = spkiDer.suffix(32)
        return try Curve25519.KeyAgreement.PublicKey(rawRepresentation: raw)
    }

    public static func encodePublicKeyPem(spkiDer: Data) -> String {
        let b64 = spkiDer.base64EncodedString(options: [.lineLength64Characters, .endLineWithLineFeed])
        return "-----BEGIN PUBLIC KEY-----\n\(b64)\n-----END PUBLIC KEY-----\n"
    }

    public static func decodePublicKeyPem(_ pem: String) throws -> Data {
        let lines = pem
            .components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        guard
            let beginIdx = lines.firstIndex(of: "-----BEGIN PUBLIC KEY-----"),
            let endIdx = lines.lastIndex(of: "-----END PUBLIC KEY-----"),
            beginIdx < endIdx
        else {
            throw NousCryptoError.invalidPemFormat
        }
        let body = lines[(beginIdx + 1)..<endIdx].joined()
        guard let der = Data(base64Encoded: body) else {
            throw NousCryptoError.invalidBase64
        }
        return der
    }

    public static func computePublicKeyFingerprint(publicKeyPem: String) throws -> String {
        let der = try decodePublicKeyPem(publicKeyPem)
        _ = try decodeEd25519SpkiDer(der)
        return sha256Hex(der)
    }

    public static func sha256Hex(_ data: Data) -> String {
        Data(SHA256.hash(data: data)).lowercaseHexString
    }

    // MARK: - Canonical Transcripts & Signatures

    public static func buildRelayRegistrationTranscript(
        role: RelayParticipantRole,
        roomId: String,
        clientId: String,
        nonceB64: String
    ) -> Data {
        let text = [NousCryptoConstants.relayRegDomain, role.rawValue, roomId, clientId, nonceB64].joined(separator: "|")
        return Data(text.utf8)
    }

    public func signRelayRegistration(
        role: RelayParticipantRole,
        roomId: String,
        clientId: String,
        nonceB64: String
    ) throws -> String {
        let transcript = Self.buildRelayRegistrationTranscript(
            role: role,
            roomId: roomId,
            clientId: clientId,
            nonceB64: nonceB64
        )
        return try signBase64(transcript)
    }

    public static func verifyRelayRegistration(
        role: RelayParticipantRole,
        roomId: String,
        clientId: String,
        nonceB64: String,
        publicKeyPem: String,
        signatureB64: String
    ) throws -> String {
        let der = try decodePublicKeyPem(publicKeyPem)
        let pubKey = try decodeEd25519SpkiDer(der)
        let fp = sha256Hex(der)
        guard fp == clientId else {
            throw NousCryptoError.invalidHandshake("CLIENT_ID_FINGERPRINT_MISMATCH")
        }
        if role == .hub && clientId != roomId {
            throw NousCryptoError.invalidHandshake("HUB_ROOM_ID_MISMATCH")
        }
        guard let sig = Data(base64Encoded: signatureB64) else {
            throw NousCryptoError.invalidBase64
        }
        guard sig.count == 64 else {
            throw NousCryptoError.invalidSignatureLength(actual: sig.count)
        }
        let transcript = buildRelayRegistrationTranscript(
            role: role,
            roomId: roomId,
            clientId: clientId,
            nonceB64: nonceB64
        )
        guard pubKey.isValidSignature(sig, for: transcript) else {
            throw NousCryptoError.invalidSignature
        }
        return fp
    }

    public static func buildDevicePairingTranscript(
        ticket: String,
        fingerprint: String,
        label: String,
        platform: String
    ) -> Data {
        let text = [NousCryptoConstants.devicePairDomain, ticket, fingerprint, label, platform].joined(separator: "|")
        return Data(text.utf8)
    }

    public func signDevicePairing(ticket: String, label: String, platform: String = "ios") throws -> String {
        let transcript = Self.buildDevicePairingTranscript(
            ticket: ticket,
            fingerprint: fingerprint,
            label: label,
            platform: platform
        )
        return try signBase64(transcript)
    }

    public static func verifyDevicePairing(
        ticket: String,
        label: String,
        platform: String,
        publicKeyPem: String,
        signatureB64: String
    ) throws -> String {
        let der = try decodePublicKeyPem(publicKeyPem)
        let pubKey = try decodeEd25519SpkiDer(der)
        let fp = sha256Hex(der)
        guard let sig = Data(base64Encoded: signatureB64) else {
            throw NousCryptoError.invalidBase64
        }
        guard sig.count == 64 else {
            throw NousCryptoError.invalidSignatureLength(actual: sig.count)
        }
        let transcript = buildDevicePairingTranscript(
            ticket: ticket,
            fingerprint: fp,
            label: label,
            platform: platform
        )
        guard pubKey.isValidSignature(sig, for: transcript) else {
            throw NousCryptoError.invalidSignature
        }
        return fp
    }

    public static func buildHandshakeTranscript(
        role: RelayParticipantRole,
        roomId: String,
        fingerprint: String,
        expectedPeerFingerprint: String,
        ephemeralPublicKeyB64: String,
        nonceB64: String
    ) -> Data {
        let text = [
            NousCryptoConstants.protocolDomain,
            "handshake",
            role.rawValue,
            roomId,
            fingerprint,
            expectedPeerFingerprint,
            ephemeralPublicKeyB64,
            nonceB64,
        ].joined(separator: "|")
        return Data(text.utf8)
    }
}
