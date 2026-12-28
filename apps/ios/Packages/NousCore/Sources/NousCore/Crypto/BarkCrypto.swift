import CommonCrypto
import Foundation

public struct BarkEncryptedPayload: Sendable, Equatable {
    public let ciphertextB64: String
    public let ivAscii16: String
}

/// AES-256-CBC (PKCS7 padding) helper matching Bark's official E2EE push notification format
/// and Nous Hub's `encryptBarkPayloadAes256Cbc`.
public enum BarkCrypto {
    public static func generateRandomKeyBase64() -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        for i in 0..<bytes.count {
            bytes[i] = UInt8.random(in: 0...255)
        }
        return Data(bytes).base64EncodedString()
    }

    public static func generateRandomIvAscii16() -> String {
        var bytes = [UInt8](repeating: 0, count: 8)
        for i in 0..<bytes.count {
            bytes[i] = UInt8.random(in: 0...255)
        }
        return Data(bytes).lowercaseHexString
    }

    public static func encrypt(
        plaintext: Data,
        encryptionKeyB64: String,
        fixedIvAscii16: String? = nil
    ) throws -> BarkEncryptedPayload {
        guard let keyData = Data(base64Encoded: encryptionKeyB64), keyData.count == 32 else {
            throw NousCryptoError.invalidEncryptionKeyLength
        }
        let iv = fixedIvAscii16 ?? generateRandomIvAscii16()
        let ivData = Data(iv.utf8)
        guard ivData.count == 16 else {
            throw NousCryptoError.invalidIvLength
        }

        let outputCapacity = plaintext.count + kCCBlockSizeAES128
        var outputBytes = [UInt8](repeating: 0, count: outputCapacity)
        var numBytesEncrypted: size_t = 0

        let status = keyData.withUnsafeBytes { keyPtr in
            ivData.withUnsafeBytes { ivPtr in
                plaintext.withUnsafeBytes { dataPtr in
                    CCCrypt(
                        CCOperation(kCCEncrypt),
                        CCAlgorithm(kCCAlgorithmAES),
                        CCOptions(kCCOptionPKCS7Padding),
                        keyPtr.baseAddress,
                        keyData.count,
                        ivPtr.baseAddress,
                        dataPtr.baseAddress,
                        plaintext.count,
                        &outputBytes,
                        outputCapacity,
                        &numBytesEncrypted
                    )
                }
            }
        }

        guard status == kCCSuccess else {
            throw NousCryptoError.commonCryptoFailure(status)
        }
        let encrypted = Data(outputBytes.prefix(numBytesEncrypted))
        return BarkEncryptedPayload(ciphertextB64: encrypted.base64EncodedString(), ivAscii16: iv)
    }

    public static func decrypt(
        ciphertextB64: String,
        ivAscii16: String,
        encryptionKeyB64: String
    ) throws -> Data {
        guard let keyData = Data(base64Encoded: encryptionKeyB64), keyData.count == 32 else {
            throw NousCryptoError.invalidEncryptionKeyLength
        }
        guard let ciphertext = Data(base64Encoded: ciphertextB64) else {
            throw NousCryptoError.invalidBase64
        }
        let ivData = Data(ivAscii16.utf8)
        guard ivData.count == 16 else {
            throw NousCryptoError.invalidIvLength
        }

        let outputCapacity = ciphertext.count + kCCBlockSizeAES128
        var outputBytes = [UInt8](repeating: 0, count: outputCapacity)
        var numBytesDecrypted: size_t = 0

        let status = keyData.withUnsafeBytes { keyPtr in
            ivData.withUnsafeBytes { ivPtr in
                ciphertext.withUnsafeBytes { dataPtr in
                    CCCrypt(
                        CCOperation(kCCDecrypt),
                        CCAlgorithm(kCCAlgorithmAES),
                        CCOptions(kCCOptionPKCS7Padding),
                        keyPtr.baseAddress,
                        keyData.count,
                        ivPtr.baseAddress,
                        dataPtr.baseAddress,
                        ciphertext.count,
                        &outputBytes,
                        outputCapacity,
                        &numBytesDecrypted
                    )
                }
            }
        }

        guard status == kCCSuccess else {
            throw NousCryptoError.commonCryptoFailure(status)
        }
        return Data(outputBytes.prefix(numBytesDecrypted))
    }
}

public struct ParsedBarkUrl: Sendable, Equatable {
    public let endpointUrl: String
    public let deviceKey: String

    public init(endpointUrl: String, deviceKey: String) {
        self.endpointUrl = endpointUrl
        self.deviceKey = deviceKey
    }
}

/// Parses a full Bark push URL (e.g. `https://push.example.org/<deviceKey>/...`) into
/// its base server `endpointUrl` and extracted `deviceKey`.
public enum BarkUrlParser {
    private static let reservedPathSegments: Set<String> = [
        "push",
        "ping",
        "register",
        "healthz",
        "info",
    ]

    public static func parse(_ rawInput: String) -> ParsedBarkUrl? {
        let trimmed = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              (scheme == "http" || scheme == "https"),
              let host = components.host,
              !host.isEmpty else {
            return nil
        }

        let segments = components.path
            .split(separator: "/")
            .map(String.init)
            .filter { !$0.isEmpty }
        guard let firstSegment = segments.first,
              !reservedPathSegments.contains(firstSegment.lowercased()),
              firstSegment.count >= 6 else {
            return nil
        }

        var base = "\(scheme)://\(host)"
        if let port = components.port {
            base += ":\(port)"
        }
        return ParsedBarkUrl(endpointUrl: base, deviceKey: firstSegment)
    }
}
