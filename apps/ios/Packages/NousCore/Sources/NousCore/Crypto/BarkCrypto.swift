import CommonCrypto
import Foundation

public struct BarkEncryptedPayload: Sendable, Equatable {
    public let ciphertextB64: String
    public let ivAscii16: String
}

/// AES-256-CBC (PKCS7 padding) helper matching Bark's official E2EE push notification format
/// and Nous Hub's `encryptBarkPayloadAes256Cbc`.
/// Supports BOTH official Bark iOS 32-char UTF-8 ASCII keys and 44-char Base64 encodings of 32 bytes.
public enum BarkCrypto {
    private static let asciiKeyAlphabet: [Character] = Array(
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
    )

    /// Generates a 32-character printable alphanumeric ASCII key (32 UTF-8 bytes),
    /// 100% compatible with official Bark iOS app's AES-256-CBC key input.
    public static func generateRandomBarkAsciiKey32() -> String {
        var chars: [Character] = []
        chars.reserveCapacity(32)
        for _ in 0..<32 {
            let idx = Int.random(in: 0..<asciiKeyAlphabet.count)
            chars.append(asciiKeyAlphabet[idx])
        }
        return String(chars)
    }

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

    /// Resolves a 32-byte AES-256 key from either a 32-byte UTF-8 ASCII string (Bark iOS format)
    /// or a 43–44 char Base64 encoding of 32 raw bytes.
    public static func resolveKeyData(_ rawKey: String) throws -> Data {
        let trimmed = rawKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw NousCryptoError.invalidEncryptionKeyLength
        }
        let utf8Data = Data(trimmed.utf8)
        if utf8Data.count == 32 {
            return utf8Data
        }
        if let decoded = Data(base64Encoded: trimmed), decoded.count == 32 {
            return decoded
        }
        throw NousCryptoError.invalidEncryptionKeyLength
    }

    public static func encrypt(
        plaintext: Data,
        encryptionKeyB64: String,
        fixedIvAscii16: String? = nil
    ) throws -> BarkEncryptedPayload {
        let keyData = try resolveKeyData(encryptionKeyB64)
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
        let keyData = try resolveKeyData(encryptionKeyB64)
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

/// Parses a Bark push URL (or full copied `curl` snippet, quoted URL, CJK/unencoded URL,
/// subpath reverse proxy, or `/push?device_key=<KEY>`) into its base server `endpointUrl`
/// and extracted `deviceKey`.
public enum BarkUrlParser {
    private static let reservedPathSegments: Set<String> = [
        "push",
        "ping",
        "register",
        "healthz",
        "info",
    ]

    private static let commonProxyPrefixes: Set<String> = [
        "bark",
        "api",
        "notify",
        "notification",
        "notifications",
        "v1",
        "v2",
        "bark-server",
        "bark-api",
    ]

    private static let wrapperQuotePairs: [(Character, Character)] = [
        ("'", "'"),
        ("\"", "\""),
        ("‘", "’"),
        ("“", "”"),
        ("`", "`"),
        ("<", ">"),
    ]

    private static let wrapperCharacters = CharacterSet(charactersIn: "'\"‘’“”`<>")

    public static func parse(_ rawInput: String) -> ParsedBarkUrl? {
        guard let extracted = extractCandidateUrl(from: rawInput),
              let encodedUrlString = percentEncodePathAndQueryIfNeeded(extracted),
              let components = URLComponents(string: encodedUrlString),
              let scheme = components.scheme?.lowercased(),
              (scheme == "http" || scheme == "https"),
              let host = components.host,
              !host.isEmpty else {
            return nil
        }

        var origin = "\(scheme)://\(host)"
        if let port = components.port {
            origin += ":\(port)"
        }

        let segments = components.path
            .split(separator: "/")
            .map(String.init)
            .filter { !$0.isEmpty }

        // Case 1: `/push?device_key=<KEY>` or `/subpath/push?device_key=<KEY>`
        if let last = segments.last, last.lowercased() == "push" {
            let queryKey = components.queryItems?.first(where: {
                let lower = $0.name.lowercased()
                return lower == "device_key" || lower == "devicekey"
            })?.value?.trimmingCharacters(in: .whitespacesAndNewlines)

            guard let deviceKey = queryKey, deviceKey.count >= 6 else {
                return nil
            }
            let prefixSegments = segments.dropLast()
            let endpoint = prefixSegments.isEmpty
                ? origin
                : "\(origin)/\(prefixSegments.joined(separator: "/"))"
            return ParsedBarkUrl(endpointUrl: endpoint, deviceKey: deviceKey)
        }

        guard !segments.isEmpty else {
            return nil
        }

        // Case 2: Path-based Bark URL (`/<KEY>/...` or `/<subpath>/<KEY>/...`)
        // Detect leading subpath proxy segments (e.g. `/bark/<KEY>/...` or `/api/bark/<KEY>/...`)
        var keyIndex = 0
        while keyIndex + 1 < segments.count && isLikelyProxySubpathSegment(segments[keyIndex]) {
            keyIndex += 1
        }

        let candidateKey = segments[keyIndex]
        guard !reservedPathSegments.contains(candidateKey.lowercased()),
              candidateKey.count >= 6 else {
            return nil
        }

        let prefixSegments = segments[0..<keyIndex]
        let endpoint = prefixSegments.isEmpty
            ? origin
            : "\(origin)/\(prefixSegments.joined(separator: "/"))"
        return ParsedBarkUrl(endpointUrl: endpoint, deviceKey: candidateKey)
    }

    private static func isLikelyProxySubpathSegment(_ segment: String) -> Bool {
        let lower = segment.lowercased()
        if commonProxyPrefixes.contains(lower) {
            return true
        }
        if segment.count < 6 {
            return true
        }
        return false
    }

    private static func stripWrappingQuotes(_ input: String) -> String {
        var s = input.trimmingCharacters(in: .whitespacesAndNewlines)
        while s.count >= 2 {
            var matched = false
            for (open, close) in wrapperQuotePairs {
                if s.first == open && s.last == close {
                    s = String(s.dropFirst().dropLast()).trimmingCharacters(in: .whitespacesAndNewlines)
                    matched = true
                    break
                }
            }
            if !matched { break }
        }
        return s.trimmingCharacters(in: wrapperCharacters)
    }

    private static func extractCandidateUrl(from rawInput: String) -> String? {
        let trimmed = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        // Collapse bash line continuations from pasted multi-line curl commands
        let normalized = trimmed
            .replacingOccurrences(of: "\\\r\n", with: " ")
            .replacingOccurrences(of: "\\\n", with: " ")

        let unwrapped = stripWrappingQuotes(normalized)
        let lowerUnwrapped = unwrapped.lowercased()

        // Direct URL input (may include unencoded spaces/CJK in title/body path)
        if lowerUnwrapped.hasPrefix("http://") || lowerUnwrapped.hasPrefix("https://") {
            return unwrapped
        }

        // Embedded URL (e.g. `curl -X GET 'https://...'` or `curl "https://..."` or prose containing a URL)
        let searchRange = normalized.startIndex..<normalized.endIndex
        let httpRange = normalized.range(of: "https://", options: .caseInsensitive, range: searchRange)
            ?? normalized.range(of: "http://", options: .caseInsensitive, range: searchRange)
        guard let urlStart = httpRange?.lowerBound else {
            return nil
        }

        // If preceded immediately by an opening quote/delimiter, read up to matching closing delimiter
        if urlStart > normalized.startIndex {
            let prevIdx = normalized.index(before: urlStart)
            let openChar = normalized[prevIdx]
            if let pair = wrapperQuotePairs.first(where: { $0.0 == openChar }) {
                if let closeIdx = normalized[urlStart...].firstIndex(of: pair.1) {
                    let inside = String(normalized[urlStart..<closeIdx]).trimmingCharacters(in: .whitespacesAndNewlines)
                    return inside.isEmpty ? nil : inside
                }
            }
        }

        // Otherwise read until whitespace or closing wrapper quote/newline
        var endIdx = urlStart
        while endIdx < normalized.endIndex {
            let ch = normalized[endIdx]
            if ch.isWhitespace || ch == "'" || ch == "\"" || ch == "`" || ch == ">" || ch == "’" || ch == "”" {
                break
            }
            endIdx = normalized.index(after: endIdx)
        }
        let token = String(normalized[urlStart..<endIdx]).trimmingCharacters(in: wrapperCharacters)
        return token.isEmpty ? nil : token
    }

    /// Percent-encodes spaces and non-ASCII/CJK characters in the path and query without double-encoding `%XX`.
    private static func percentEncodePathAndQueryIfNeeded(_ urlString: String) -> String? {
        guard let schemeRange = urlString.range(of: "://") else { return nil }
        let afterScheme = schemeRange.upperBound
        let pathStart = urlString[afterScheme...].firstIndex(of: "/") ?? urlString.endIndex
        let authorityPart = String(urlString[..<pathStart])
        let rest = String(urlString[pathStart...])
        if rest.isEmpty {
            return authorityPart
        }

        // Split fragment `#`
        let fragmentSplit = rest.split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false)
        let beforeFragment = String(fragmentSplit[0])

        // Split query `?`
        let querySplit = beforeFragment.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        let rawPath = String(querySplit[0])
        let rawQuery: String? = querySplit.count > 1 ? String(querySplit[1]) : nil

        let encodedPath = encodePreservingPercentEscapes(rawPath, allowed: pathAllowedCharacters)
        var result = authorityPart + encodedPath
        if let rawQuery {
            let encodedQuery = encodePreservingPercentEscapes(rawQuery, allowed: queryAllowedCharacters)
            result += "?\(encodedQuery)"
        }
        return result
    }

    private static let pathAllowedCharacters: CharacterSet = {
        var set = CharacterSet.urlPathAllowed
        set.insert(charactersIn: "/")
        return set
    }()

    private static let queryAllowedCharacters: CharacterSet = {
        var set = CharacterSet.urlQueryAllowed
        set.insert(charactersIn: "&=+/?:@")
        return set
    }()

    private static func encodePreservingPercentEscapes(_ input: String, allowed: CharacterSet) -> String {
        var out = ""
        out.reserveCapacity(input.utf8.count)
        var idx = input.startIndex
        while idx < input.endIndex {
            let ch = input[idx]
            if ch == "%",
               let i1 = input.index(idx, offsetBy: 1, limitedBy: input.endIndex),
               let i2 = input.index(idx, offsetBy: 2, limitedBy: input.endIndex),
               i2 < input.endIndex,
               input[i1].isHexDigit,
               input[i2].isHexDigit {
                let end = input.index(after: i2)
                out.append(contentsOf: input[idx..<end])
                idx = end
                continue
            }
            let str = String(ch)
            if ch.unicodeScalars.allSatisfy({ allowed.contains($0) }) {
                out.append(str)
            } else {
                for byte in str.utf8 {
                    out.append(String(format: "%%%02X", byte))
                }
            }
            idx = input.index(after: idx)
        }
        return out
    }
}
