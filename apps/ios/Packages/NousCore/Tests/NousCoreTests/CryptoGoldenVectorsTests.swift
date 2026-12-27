import CryptoKit
import Foundation
import XCTest
@testable import NousCore

final class CryptoGoldenVectorsTests: XCTestCase {
    private struct GoldenVectors: Decodable {
        struct DerPrefixes: Decodable {
            let ed25519SpkiDerPrefixHex: String
            let x25519SpkiDerPrefixHex: String
        }
        struct KeyFixture: Decodable {
            let rawPrivateKeyHex: String
            let rawPublicKeyHex: String
            let spkiDerHex: String
            let spkiDerB64: String
            let publicKeyPem: String
            let fingerprint: String?
        }
        struct Identities: Decodable {
            let hubEd25519: KeyFixture
            let peerEd25519: KeyFixture
        }
        struct EphemeralKeys: Decodable {
            let hubX25519: KeyFixture
            let peerX25519: KeyFixture
        }
        struct Registration: Decodable {
            let challengeNonceB64: String
            let hubTranscriptUtf8: String
            let hubSignatureB64: String
            let peerTranscriptUtf8: String
            let peerSignatureB64: String
        }
        struct DevicePairing: Decodable {
            let ticket: String
            let label: String
            let platform: String
            let transcriptUtf8: String
            let signatureB64: String
        }
        struct Handshake: Decodable {
            let roomId: String
            let hubHello: HandshakeHelloMessage
            let hubTranscriptUtf8: String
            let peerHello: HandshakeHelloMessage
            let peerTranscriptUtf8: String
        }
        struct KeyDerivation: Decodable {
            let sharedSecretHex: String
            let saltHex: String
            let sessionId: String
            let hubToPeerKeyHex: String
            let peerToHubKeyHex: String
            let hubToPeerNoncePrefixHex: String
            let peerToHubNoncePrefixHex: String
        }
        struct FrameVector: Decodable {
            let seq: UInt64
            let direction: CipherDirection
            let nonceHex: String
            let aadUtf8: String
            let plaintextUtf8: String
            let frame: EncryptedRelayFrame
            let ciphertextHex: String
            let authTagHex: String
        }
        struct NegativeCases: Decodable {
            let tamperedCiphertextFrame: EncryptedRelayFrame
            let tamperedAuthTagFrame: EncryptedRelayFrame
            let wrongDirectionFrame: EncryptedRelayFrame
            let replayedSeqFrame: EncryptedRelayFrame
        }

        let specVersion: Int
        let protocolDomain: String
        let relayRegistrationDomain: String
        let devicePairingDomain: String
        let derPrefixes: DerPrefixes
        let identities: Identities
        let ephemeralKeys: EphemeralKeys
        let registration: Registration
        let devicePairing: DevicePairing
        let handshake: Handshake
        let keyDerivation: KeyDerivation
        let frames: [FrameVector]
        let negativeCases: NegativeCases
    }

    private func loadGoldenVectors() throws -> GoldenVectors {
        // Resolve repo root relative to this test file:
        // apps/ios/Packages/NousCore/Tests/NousCoreTests/CryptoGoldenVectorsTests.swift -> 6 parents up
        var url = URL(fileURLWithPath: #filePath)
        for _ in 0..<7 {
            url.deleteLastPathComponent()
        }
        let fixtureUrl = url
            .appendingPathComponent("packages")
            .appendingPathComponent("cloud-relay")
            .appendingPathComponent("fixtures")
            .appendingPathComponent("e2ee-v1-golden-vectors.json")
        let data = try Data(contentsOf: fixtureUrl)
        return try JSONDecoder().decode(GoldenVectors.self, from: data)
    }

    func testNodeSwiftCryptoGoldenVectorsByteForByte() throws {
        let vec = try loadGoldenVectors()
        XCTAssertEqual(vec.specVersion, 1)
        XCTAssertEqual(vec.protocolDomain, NousCryptoConstants.protocolDomain)
        XCTAssertEqual(vec.relayRegistrationDomain, NousCryptoConstants.relayRegDomain)
        XCTAssertEqual(vec.devicePairingDomain, NousCryptoConstants.devicePairDomain)
        XCTAssertEqual(vec.derPrefixes.ed25519SpkiDerPrefixHex, NousCryptoConstants.ed25519SpkiDerPrefixHex)
        XCTAssertEqual(vec.derPrefixes.x25519SpkiDerPrefixHex, NousCryptoConstants.x25519SpkiDerPrefixHex)

        // 1. Ed25519 Identity key encoding, PEM, and SHA-256 SPKI fingerprints
        let hubId = try NousIdentity(rawPrivateKey: XCTUnwrap(Data(hexString: vec.identities.hubEd25519.rawPrivateKeyHex)))
        let peerId = try NousIdentity(rawPrivateKey: XCTUnwrap(Data(hexString: vec.identities.peerEd25519.rawPrivateKeyHex)))

        XCTAssertEqual(hubId.rawPublicKey.lowercaseHexString, vec.identities.hubEd25519.rawPublicKeyHex)
        XCTAssertEqual(hubId.spkiDer.lowercaseHexString, vec.identities.hubEd25519.spkiDerHex)
        XCTAssertEqual(hubId.spkiDer.base64EncodedString(), vec.identities.hubEd25519.spkiDerB64)
        XCTAssertEqual(hubId.publicKeyPem, vec.identities.hubEd25519.publicKeyPem)
        XCTAssertEqual(hubId.fingerprint, vec.identities.hubEd25519.fingerprint)

        XCTAssertEqual(peerId.rawPublicKey.lowercaseHexString, vec.identities.peerEd25519.rawPublicKeyHex)
        XCTAssertEqual(peerId.spkiDer.lowercaseHexString, vec.identities.peerEd25519.spkiDerHex)
        XCTAssertEqual(peerId.spkiDer.base64EncodedString(), vec.identities.peerEd25519.spkiDerB64)
        XCTAssertEqual(peerId.publicKeyPem, vec.identities.peerEd25519.publicKeyPem)
        XCTAssertEqual(peerId.fingerprint, vec.identities.peerEd25519.fingerprint)

        XCTAssertEqual(try NousIdentity.computePublicKeyFingerprint(publicKeyPem: vec.identities.hubEd25519.publicKeyPem), hubId.fingerprint)
        XCTAssertEqual(try NousIdentity.computePublicKeyFingerprint(publicKeyPem: vec.identities.peerEd25519.publicKeyPem), peerId.fingerprint)

        // 2. X25519 Ephemeral SPKI DER encoding
        let hubEphPriv = try Curve25519.KeyAgreement.PrivateKey(
            rawRepresentation: XCTUnwrap(Data(hexString: vec.ephemeralKeys.hubX25519.rawPrivateKeyHex))
        )
        let peerEphPriv = try Curve25519.KeyAgreement.PrivateKey(
            rawRepresentation: XCTUnwrap(Data(hexString: vec.ephemeralKeys.peerX25519.rawPrivateKeyHex))
        )
        let hubEphSpki = NousIdentity.encodeX25519SpkiDer(rawPublicKey: hubEphPriv.publicKey.rawRepresentation)
        let peerEphSpki = NousIdentity.encodeX25519SpkiDer(rawPublicKey: peerEphPriv.publicKey.rawRepresentation)
        XCTAssertEqual(hubEphSpki.lowercaseHexString, vec.ephemeralKeys.hubX25519.spkiDerHex)
        XCTAssertEqual(hubEphSpki.base64EncodedString(), vec.ephemeralKeys.hubX25519.spkiDerB64)
        XCTAssertEqual(peerEphSpki.lowercaseHexString, vec.ephemeralKeys.peerX25519.spkiDerHex)
        XCTAssertEqual(peerEphSpki.base64EncodedString(), vec.ephemeralKeys.peerX25519.spkiDerB64)

        // 3. Relay Registration Transcripts & Ed25519 Signatures
        // Note: Apple CryptoKit uses hedged/randomized Ed25519 nonces (RFC 8032 / NIST SP 800-186),
        // so we verify BOTH Node's golden signatures AND Swift's freshly signed transcripts.
        let hubRegTranscript = NousIdentity.buildRelayRegistrationTranscript(
            role: .hub,
            roomId: vec.handshake.roomId,
            clientId: hubId.fingerprint,
            nonceB64: vec.registration.challengeNonceB64
        )
        XCTAssertEqual(String(data: hubRegTranscript, encoding: .utf8), vec.registration.hubTranscriptUtf8)
        XCTAssertEqual(
            try NousIdentity.verifyRelayRegistration(
                role: .hub,
                roomId: vec.handshake.roomId,
                clientId: hubId.fingerprint,
                nonceB64: vec.registration.challengeNonceB64,
                publicKeyPem: hubId.publicKeyPem,
                signatureB64: vec.registration.hubSignatureB64
            ),
            hubId.fingerprint
        )
        let hubRegSig = try hubId.signRelayRegistration(
            role: .hub,
            roomId: vec.handshake.roomId,
            clientId: hubId.fingerprint,
            nonceB64: vec.registration.challengeNonceB64
        )
        XCTAssertEqual(
            try NousIdentity.verifyRelayRegistration(
                role: .hub,
                roomId: vec.handshake.roomId,
                clientId: hubId.fingerprint,
                nonceB64: vec.registration.challengeNonceB64,
                publicKeyPem: hubId.publicKeyPem,
                signatureB64: hubRegSig
            ),
            hubId.fingerprint
        )

        let peerRegTranscript = NousIdentity.buildRelayRegistrationTranscript(
            role: .peer,
            roomId: vec.handshake.roomId,
            clientId: peerId.fingerprint,
            nonceB64: vec.registration.challengeNonceB64
        )
        XCTAssertEqual(String(data: peerRegTranscript, encoding: .utf8), vec.registration.peerTranscriptUtf8)
        XCTAssertEqual(
            try NousIdentity.verifyRelayRegistration(
                role: .peer,
                roomId: vec.handshake.roomId,
                clientId: peerId.fingerprint,
                nonceB64: vec.registration.challengeNonceB64,
                publicKeyPem: peerId.publicKeyPem,
                signatureB64: vec.registration.peerSignatureB64
            ),
            peerId.fingerprint
        )
        let peerRegSig = try peerId.signRelayRegistration(
            role: .peer,
            roomId: vec.handshake.roomId,
            clientId: peerId.fingerprint,
            nonceB64: vec.registration.challengeNonceB64
        )
        XCTAssertEqual(
            try NousIdentity.verifyRelayRegistration(
                role: .peer,
                roomId: vec.handshake.roomId,
                clientId: peerId.fingerprint,
                nonceB64: vec.registration.challengeNonceB64,
                publicKeyPem: peerId.publicKeyPem,
                signatureB64: peerRegSig
            ),
            peerId.fingerprint
        )

        // 4. Device Pairing Transcript & Signature (`nous-pair-v1`)
        let pairTranscript = NousIdentity.buildDevicePairingTranscript(
            ticket: vec.devicePairing.ticket,
            fingerprint: peerId.fingerprint,
            label: vec.devicePairing.label,
            platform: vec.devicePairing.platform
        )
        XCTAssertEqual(String(data: pairTranscript, encoding: .utf8), vec.devicePairing.transcriptUtf8)
        XCTAssertEqual(
            try NousIdentity.verifyDevicePairing(
                ticket: vec.devicePairing.ticket,
                label: vec.devicePairing.label,
                platform: vec.devicePairing.platform,
                publicKeyPem: peerId.publicKeyPem,
                signatureB64: vec.devicePairing.signatureB64
            ),
            peerId.fingerprint
        )
        let pairSig = try peerId.signDevicePairing(
            ticket: vec.devicePairing.ticket,
            label: vec.devicePairing.label,
            platform: vec.devicePairing.platform
        )
        XCTAssertEqual(
            try NousIdentity.verifyDevicePairing(
                ticket: vec.devicePairing.ticket,
                label: vec.devicePairing.label,
                platform: vec.devicePairing.platform,
                publicKeyPem: peerId.publicKeyPem,
                signatureB64: pairSig
            ),
            peerId.fingerprint
        )

        // 5. Handshake Hello Transcripts, Signatures, and Verification
        let hubHsState = try E2eeHandshake.createSignedHandshakeHello(
            identity: hubId,
            role: .hub,
            roomId: vec.handshake.roomId,
            expectedPeerFingerprint: peerId.fingerprint,
            ephemeralPrivateKeyRaw: hubEphPriv.rawRepresentation,
            nonce: XCTUnwrap(Data(base64Encoded: vec.handshake.hubHello.nonceB64))
        )
        XCTAssertEqual(hubHsState.hello.type, vec.handshake.hubHello.type)
        XCTAssertEqual(hubHsState.hello.role, vec.handshake.hubHello.role)
        XCTAssertEqual(hubHsState.hello.roomId, vec.handshake.hubHello.roomId)
        XCTAssertEqual(hubHsState.hello.fingerprint, vec.handshake.hubHello.fingerprint)
        XCTAssertEqual(hubHsState.hello.expectedPeerFingerprint, vec.handshake.hubHello.expectedPeerFingerprint)
        XCTAssertEqual(hubHsState.hello.ephemeralPublicKeyB64, vec.handshake.hubHello.ephemeralPublicKeyB64)
        XCTAssertEqual(hubHsState.hello.nonceB64, vec.handshake.hubHello.nonceB64)
        _ = try E2eeHandshake.verifySignedHandshakeHello(
            hello: hubHsState.hello,
            expectedRole: .hub,
            expectedRoomId: vec.handshake.roomId,
            expectedLocalFingerprint: peerId.fingerprint,
            remoteIdentityPublicKeyPem: hubId.publicKeyPem
        )

        let peerHsState = try E2eeHandshake.createSignedHandshakeHello(
            identity: peerId,
            role: .peer,
            roomId: vec.handshake.roomId,
            expectedPeerFingerprint: hubId.fingerprint,
            ephemeralPrivateKeyRaw: peerEphPriv.rawRepresentation,
            nonce: XCTUnwrap(Data(base64Encoded: vec.handshake.peerHello.nonceB64))
        )
        XCTAssertEqual(peerHsState.hello.type, vec.handshake.peerHello.type)
        XCTAssertEqual(peerHsState.hello.role, vec.handshake.peerHello.role)
        XCTAssertEqual(peerHsState.hello.roomId, vec.handshake.peerHello.roomId)
        XCTAssertEqual(peerHsState.hello.fingerprint, vec.handshake.peerHello.fingerprint)
        XCTAssertEqual(peerHsState.hello.expectedPeerFingerprint, vec.handshake.peerHello.expectedPeerFingerprint)
        XCTAssertEqual(peerHsState.hello.ephemeralPublicKeyB64, vec.handshake.peerHello.ephemeralPublicKeyB64)
        XCTAssertEqual(peerHsState.hello.nonceB64, vec.handshake.peerHello.nonceB64)
        _ = try E2eeHandshake.verifySignedHandshakeHello(
            hello: peerHsState.hello,
            expectedRole: .peer,
            expectedRoomId: vec.handshake.roomId,
            expectedLocalFingerprint: hubId.fingerprint,
            remoteIdentityPublicKeyPem: peerId.publicKeyPem
        )

        let verifiedHubEph = try E2eeHandshake.verifySignedHandshakeHello(
            hello: vec.handshake.hubHello,
            expectedRole: .hub,
            expectedRoomId: vec.handshake.roomId,
            expectedLocalFingerprint: peerId.fingerprint,
            remoteIdentityPublicKeyPem: hubId.publicKeyPem
        )
        let verifiedPeerEph = try E2eeHandshake.verifySignedHandshakeHello(
            hello: vec.handshake.peerHello,
            expectedRole: .peer,
            expectedRoomId: vec.handshake.roomId,
            expectedLocalFingerprint: hubId.fingerprint,
            remoteIdentityPublicKeyPem: peerId.publicKeyPem
        )

        // 6. ECDH + HKDF-SHA256 Directional Session Key Derivation
        let peerKeys = try E2eeHandshake.deriveSessionKeys(
            localRole: .peer,
            roomId: vec.handshake.roomId,
            hubHello: vec.handshake.hubHello,
            peerHello: vec.handshake.peerHello,
            localEphemeralPrivateKeyRaw: peerEphPriv.rawRepresentation,
            remoteEphemeralPublicKey: verifiedHubEph
        )
        let hubKeys = try E2eeHandshake.deriveSessionKeys(
            localRole: .hub,
            roomId: vec.handshake.roomId,
            hubHello: vec.handshake.hubHello,
            peerHello: vec.handshake.peerHello,
            localEphemeralPrivateKeyRaw: hubEphPriv.rawRepresentation,
            remoteEphemeralPublicKey: verifiedPeerEph
        )

        XCTAssertEqual(peerKeys.sharedSecret.lowercaseHexString, vec.keyDerivation.sharedSecretHex)
        XCTAssertEqual(peerKeys.salt.lowercaseHexString, vec.keyDerivation.saltHex)
        XCTAssertEqual(peerKeys.sessionId, vec.keyDerivation.sessionId)
        XCTAssertEqual(peerKeys.sendKey.lowercaseHexString, vec.keyDerivation.peerToHubKeyHex)
        XCTAssertEqual(peerKeys.recvKey.lowercaseHexString, vec.keyDerivation.hubToPeerKeyHex)
        XCTAssertEqual(peerKeys.sendNoncePrefix.lowercaseHexString, vec.keyDerivation.peerToHubNoncePrefixHex)
        XCTAssertEqual(peerKeys.recvNoncePrefix.lowercaseHexString, vec.keyDerivation.hubToPeerNoncePrefixHex)

        XCTAssertEqual(hubKeys.sessionId, vec.keyDerivation.sessionId)
        XCTAssertEqual(hubKeys.sendKey, peerKeys.recvKey)
        XCTAssertEqual(hubKeys.recvKey, peerKeys.sendKey)

        // 7. AES-256-GCM Frame Encryption & Decryption byte-for-byte match
        let peerCipher = E2eeTunnelCipher(keys: peerKeys)
        let hubCipher = E2eeTunnelCipher(keys: hubKeys)

        for fv in vec.frames {
            let expectedNonce = E2eeHandshake.deriveGcmNonce(prefix: peerKeys.sendNoncePrefix, seq: fv.seq)
            XCTAssertEqual(expectedNonce.lowercaseHexString, fv.nonceHex)

            let expectedAad = E2eeHandshake.buildFrameAad(sessionId: vec.keyDerivation.sessionId, direction: fv.direction, seq: fv.seq)
            XCTAssertEqual(String(data: expectedAad, encoding: .utf8), fv.aadUtf8)

            // Encrypt from Peer -> must match golden ciphertext & tag byte-for-byte
            let encrypted = try peerCipher.encryptString(fv.plaintextUtf8)
            XCTAssertEqual(encrypted, fv.frame)
            XCTAssertEqual(try XCTUnwrap(Data(base64Encoded: encrypted.ciphertextB64)).lowercaseHexString, fv.ciphertextHex)
            XCTAssertEqual(try XCTUnwrap(Data(base64Encoded: encrypted.authTagB64)).lowercaseHexString, fv.authTagHex)

            // Decrypt on Hub -> must match golden plaintext byte-for-byte
            let decrypted = try hubCipher.decrypt(fv.frame)
            XCTAssertEqual(String(data: decrypted, encoding: .utf8), fv.plaintextUtf8)
        }

        // 8. Negative Cases: Tamper, Wrong Direction, Replay & Anti-Desync High-Water Mark
        let freshHubCipher = E2eeTunnelCipher(keys: hubKeys)
        XCTAssertThrowsError(try freshHubCipher.decrypt(vec.negativeCases.tamperedCiphertextFrame)) { err in
            XCTAssertEqual(err as? NousCryptoError, .decryptionFailed)
        }
        XCTAssertEqual(freshHubCipher.currentRecvSeq, 0, "Forged ciphertext must NOT advance recv high-water mark")

        XCTAssertThrowsError(try freshHubCipher.decrypt(vec.negativeCases.tamperedAuthTagFrame)) { err in
            XCTAssertEqual(err as? NousCryptoError, .decryptionFailed)
        }
        XCTAssertEqual(freshHubCipher.currentRecvSeq, 0)

        XCTAssertThrowsError(try freshHubCipher.decrypt(vec.negativeCases.wrongDirectionFrame)) { err in
            guard case .directionMismatch = err as? NousCryptoError else {
                return XCTFail("Expected directionMismatch, got \(err)")
            }
        }

        // Valid seq=1 succeeds, then replayed seq=1 MUST fail!
        let okPlain = try freshHubCipher.decrypt(vec.frames[0].frame)
        XCTAssertEqual(String(data: okPlain, encoding: .utf8), vec.frames[0].plaintextUtf8)
        XCTAssertEqual(freshHubCipher.currentRecvSeq, 1)

        XCTAssertThrowsError(try freshHubCipher.decrypt(vec.negativeCases.replayedSeqFrame)) { err in
            guard case .replayOrOutOfOrder(let seq, let last) = err as? NousCryptoError else {
                return XCTFail("Expected replayOrOutOfOrder, got \(err)")
            }
            XCTAssertEqual(seq, 1)
            XCTAssertEqual(last, 1)
        }
    }

    func testBarkAes256CbcRoundTrip() throws {
        let keyB64 = BarkCrypto.generateRandomKeyBase64()
        let iv = "0123456789abcdef"
        let payload = Data(#"{"title":"Nous","body":"Approval needed","url":"nous://open?hub=h1&session=s1&kind=approval_req"}"#.utf8)
        let encrypted = try BarkCrypto.encrypt(plaintext: payload, encryptionKeyB64: keyB64, fixedIvAscii16: iv)
        XCTAssertEqual(encrypted.ivAscii16, iv)
        XCTAssertFalse(encrypted.ciphertextB64.contains("Approval"))

        let decrypted = try BarkCrypto.decrypt(
            ciphertextB64: encrypted.ciphertextB64,
            ivAscii16: encrypted.ivAscii16,
            encryptionKeyB64: keyB64
        )
        XCTAssertEqual(decrypted, payload)
    }
}
