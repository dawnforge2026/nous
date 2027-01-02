import Foundation

// MARK: - Generic JSON Value for Flexible Event Payloads

public enum JSONValue: Codable, Sendable, Equatable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case object([String: JSONValue])
    case array([JSONValue])
    case null

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let b = try? container.decode(Bool.self) {
            self = .bool(b)
        } else if let n = try? container.decode(Double.self) {
            self = .number(n)
        } else if let s = try? container.decode(String.self) {
            self = .string(s)
        } else if let a = try? container.decode([JSONValue].self) {
            self = .array(a)
        } else if let o = try? container.decode([String: JSONValue].self) {
            self = .object(o)
        } else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unsupported JSON value")
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .string(let s): try container.encode(s)
        case .number(let n): try container.encode(n)
        case .bool(let b): try container.encode(b)
        case .object(let o): try container.encode(o)
        case .array(let a): try container.encode(a)
        case .null: try container.encodeNil()
        }
    }

    public var stringValue: String? {
        if case .string(let s) = self { return s }
        return nil
    }

    public var intValue: Int? {
        guard case .number(let n) = self,
              n.isFinite,
              n >= Double(Int.min),
              n < Double(Int.max) else {
            return nil
        }
        return Int(n)
    }

    public var int64Value: Int64? {
        guard case .number(let n) = self,
              n.isFinite,
              n >= Double(Int64.min),
              n < Double(Int64.max) else {
            return nil
        }
        return Int64(n)
    }

    public var boolValue: Bool? {
        if case .bool(let b) = self { return b }
        return nil
    }

    public var objectValue: [String: JSONValue]? {
        if case .object(let o) = self { return o }
        return nil
    }

    public var arrayValue: [JSONValue]? {
        if case .array(let a) = self { return a }
        return nil
    }

    public subscript(key: String) -> JSONValue? {
        objectValue?[key]
    }
}

// MARK: - Hub Profile, Boundary & Storage Policy

public enum NetworkBoundary: String, Codable, Sendable, Equatable {
    case intranetOnly = "intranet_only"
    case localOnly = "local_only"
    case lan = "lan"
    case lanWithRelay = "lan_with_relay"

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = (try? container.decode(String.self))?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() ?? ""
        self = NetworkBoundary(rawValue: raw) ?? .localOnly
    }

    public var allowsRelay: Bool {
        self != .intranetOnly
    }
}

public enum StoragePolicy: String, Codable, Sendable, Equatable, CaseIterable {
    /// Default: Per-Hub encrypted SQLite cache excluded from iCloud backup, bounded & auto-purged.
    case ephemeralEncrypted = "ephemeral_encrypted"
    /// Zero disk writes for session/event payloads; cleared on background timeout or app exit.
    case memoryOnly = "memory_only"

    public var displayName: String {
        switch self {
        case .ephemeralEncrypted: return "Ephemeral Encrypted Cache · No iCloud"
        case .memoryOnly: return "Memory Only · Zero Disk"
        }
    }
}

public struct PairingQrRelayInfo: Codable, Sendable, Equatable {
    public let url: String
    public let roomId: String
    public let hubFingerprint: String
    public let hubPublicKeyPem: String

    public init(url: String, roomId: String, hubFingerprint: String, hubPublicKeyPem: String) {
        self.url = url
        self.roomId = roomId
        self.hubFingerprint = hubFingerprint
        self.hubPublicKeyPem = hubPublicKeyPem
    }
}

public enum PairingPayloadError: Error, Sendable, Equatable, LocalizedError {
    case emptyInput
    case invalidPairingUri
    case missingDataParameter
    case invalidBase64Url
    case unsupportedVersion(Int)
    case invalidJson(String)
    case expired(expiredAtMs: Int64)

    public var errorDescription: String? {
        switch self {
        case .emptyInput:
            return "Pairing payload is empty."
        case .invalidPairingUri:
            return "Expected a nous://pair?v=1&data=... URI or raw JSON payload."
        case .missingDataParameter:
            return "Pairing URI is missing the required 'data' query parameter."
        case .invalidBase64Url:
            return "Pairing URI contains invalid base64url data."
        case .unsupportedVersion(let v):
            return "Unsupported pairing payload version (v=\(v))."
        case .invalidJson(let detail):
            return "Invalid pairing payload JSON: \(detail)"
        case .expired:
            return "Pairing QR code has expired. Generate a fresh QR code on your Hub."
        }
    }
}

public struct PairingQrPayload: Codable, Sendable, Equatable {
    public let v: Int
    public let hubName: String
    public let profile: String
    public let networkBoundary: NetworkBoundary
    public let directUrls: [String]
    public let relay: PairingQrRelayInfo?
    public let ticket: String
    public let exp: Int64

    public init(
        v: Int = 1,
        hubName: String,
        profile: String,
        networkBoundary: NetworkBoundary,
        directUrls: [String],
        relay: PairingQrRelayInfo?,
        ticket: String,
        exp: Int64
    ) {
        self.v = v
        self.hubName = hubName
        self.profile = profile
        self.networkBoundary = networkBoundary
        self.directUrls = directUrls
        self.relay = relay
        self.ticket = ticket
        self.exp = exp
    }

    /// Parses either a `nous://pair?v=1&data=<base64url>` URI (emitted by Desktop QR & Copy URI)
    /// or a raw JSON `PairingQrPayload` string.
    public static func parse(from rawInput: String) throws -> PairingQrPayload {
        let trimmed = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw PairingPayloadError.emptyInput
        }

        let jsonData: Data
        if trimmed.lowercased().hasPrefix("nous://") {
            guard let components = URLComponents(string: trimmed) else {
                throw PairingPayloadError.invalidPairingUri
            }
            let host = (components.host ?? "").lowercased()
            let path = components.path.lowercased()
            guard host == "pair" || path == "/pair" else {
                throw PairingPayloadError.invalidPairingUri
            }
            let items = components.queryItems ?? []
            if let vRaw = items.first(where: { $0.name == "v" })?.value?.trimmingCharacters(in: .whitespacesAndNewlines),
               !vRaw.isEmpty {
                guard let vNum = Int(vRaw), vNum == 1 else {
                    throw PairingPayloadError.unsupportedVersion(Int(vRaw) ?? -1)
                }
            }
            guard let b64Url = items.first(where: { $0.name == "data" })?.value?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !b64Url.isEmpty else {
                throw PairingPayloadError.missingDataParameter
            }
            jsonData = try decodeBase64Url(b64Url)
        } else {
            guard let raw = trimmed.data(using: .utf8) else {
                throw PairingPayloadError.invalidJson("Invalid UTF-8")
            }
            jsonData = raw
        }

        let decoded: PairingQrPayload
        do {
            decoded = try JSONDecoder().decode(PairingQrPayload.self, from: jsonData)
        } catch {
            throw PairingPayloadError.invalidJson(error.localizedDescription)
        }
        guard decoded.v == 1 else {
            throw PairingPayloadError.unsupportedVersion(decoded.v)
        }
        return decoded
    }

    public static func decodeBase64Url(_ input: String) throws -> Data {
        var standard = input
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
            .replacingOccurrences(of: "\r", with: "")
            .replacingOccurrences(of: "\n", with: "")
            .trimmingCharacters(in: .whitespaces)
        let rem = standard.count % 4
        if rem == 1 {
            throw PairingPayloadError.invalidBase64Url
        }
        if rem > 0 {
            standard.append(String(repeating: "=", count: 4 - rem))
        }
        guard let decoded = Data(base64Encoded: standard) else {
            throw PairingPayloadError.invalidBase64Url
        }
        return decoded
    }

    /// Returns `directUrls` with non-loopback LAN/VPN URLs strictly prioritized before loopback URLs
    /// (preserving loopback URLs as fallback for iOS Simulator).
    public var orderedDirectUrls: [String] {
        var nonLoopback: [String] = []
        var loopback: [String] = []
        var seen = Set<String>()
        for raw in directUrls {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, seen.insert(trimmed).inserted else { continue }
            if Self.isLoopbackUrlString(trimmed) {
                loopback.append(trimmed)
            } else {
                nonLoopback.append(trimmed)
            }
        }
        return nonLoopback + loopback
    }

    public static func isLoopbackUrlString(_ urlString: String) -> Bool {
        guard let host = URL(string: urlString)?.host?.lowercased() else { return false }
        let normalized = host.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        return normalized == "127.0.0.1" || normalized == "localhost" || normalized == "::1"
    }

    public func isExpired(nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> Bool {
        exp > 0 && nowMs > exp
    }

    public func remainingSeconds(nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> Int {
        guard exp > 0 else { return 0 }
        return max(0, Int((exp - nowMs) / 1000))
    }

    public func validateNotExpired(nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) throws {
        if isExpired(nowMs: nowMs) {
            throw PairingPayloadError.expired(expiredAtMs: exp)
        }
    }
}

public struct HubProfile: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public var name: String
    public var profileName: String
    public var networkBoundary: NetworkBoundary
    public var directUrls: [String]
    public var relay: PairingQrRelayInfo?
    public var deviceId: String
    public var deviceFingerprint: String
    public var hubFingerprint: String?
    public var storagePolicy: StoragePolicy
    public var cacheTtlDays: Int
    public var allowLocalInsecureRelayWs: Bool
    public var pairedAt: Int64

    public init(
        id: String,
        name: String,
        profileName: String,
        networkBoundary: NetworkBoundary,
        directUrls: [String],
        relay: PairingQrRelayInfo?,
        deviceId: String,
        deviceFingerprint: String,
        hubFingerprint: String?,
        storagePolicy: StoragePolicy = .ephemeralEncrypted,
        cacheTtlDays: Int = 7,
        allowLocalInsecureRelayWs: Bool = false,
        pairedAt: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) {
        self.id = id
        self.name = name
        self.profileName = profileName
        self.networkBoundary = networkBoundary
        self.directUrls = directUrls
        self.relay = relay
        self.deviceId = deviceId
        self.deviceFingerprint = deviceFingerprint
        self.hubFingerprint = hubFingerprint
        self.storagePolicy = storagePolicy
        self.cacheTtlDays = cacheTtlDays
        self.allowLocalInsecureRelayWs = allowLocalInsecureRelayWs
        self.pairedAt = pairedAt
    }

    public var effectiveRelay: PairingQrRelayInfo? {
        guard networkBoundary != .intranetOnly else { return nil }
        return relay
    }

    /// Detects raw `IP:port`, `[IPv6]:port`, `host:port`, or URL strings that should not be shown as Hub names.
    public static func isRawHostPortName(_ value: String) -> Bool {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return true }
        let lower = trimmed.lowercased()
        if lower.hasPrefix("http://") || lower.hasPrefix("https://") {
            return true
        }
        // IPv4 with optional :port
        if trimmed.range(of: #"^\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?$"#, options: .regularExpression) != nil {
            return true
        }
        // [IPv6] with optional :port
        if trimmed.range(of: #"^\[[0-9a-fA-F:]+\](?::\d{1,5})?$"#, options: .regularExpression) != nil {
            return true
        }
        // hostname:port (e.g. localhost:8787, mac-mini.local:8787)
        if trimmed.range(of: #"^[A-Za-z0-9.-]+:\d{1,5}$"#, options: .regularExpression) != nil {
            return true
        }
        return false
    }

    /// Friendly display name falling back to `Nous (<profileName>)` when `name` is empty or raw `IP:port`.
    public var cleanDisplayName: String {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty && !Self.isRawHostPortName(trimmed) {
            return trimmed
        }
        let cleanProfile = profileName.trimmingCharacters(in: .whitespacesAndNewlines)
        return cleanProfile.isEmpty ? "Nous Hub" : "Nous (\(cleanProfile))"
    }
}

// MARK: - Device Pairing & Push Contracts

public struct PairDeviceInput: Codable, Sendable, Equatable {
    public let ticket: String
    public let label: String
    public let platform: String
    public let publicKeyPem: String
    public let signatureB64: String

    public init(ticket: String, label: String, platform: String = "ios", publicKeyPem: String, signatureB64: String) {
        self.ticket = ticket
        self.label = label
        self.platform = platform
        self.publicKeyPem = publicKeyPem
        self.signatureB64 = signatureB64
    }
}

public struct ClientDeviceRecord: Codable, Sendable, Equatable, Identifiable {
    public var id: String { deviceId }
    public let deviceId: String
    public let label: String
    public let platform: String
    public let publicKeyPem: String
    public let fingerprint: String
    public let scopes: [String]
    public var status: String
    public let pairedAt: Int64
    public let lastSeenAt: Int64?
    public var revokedAt: Int64?

    public init(
        deviceId: String,
        label: String,
        platform: String,
        publicKeyPem: String = "",
        fingerprint: String = "",
        scopes: [String] = [],
        status: String = "active",
        pairedAt: Int64 = 0,
        lastSeenAt: Int64? = nil,
        revokedAt: Int64? = nil
    ) {
        self.deviceId = deviceId
        self.label = label
        self.platform = platform
        self.publicKeyPem = publicKeyPem
        self.fingerprint = fingerprint
        self.scopes = scopes
        self.status = status
        self.pairedAt = pairedAt
        self.lastSeenAt = lastSeenAt
        self.revokedAt = revokedAt
    }
}

public struct PairDeviceResponse: Codable, Sendable, Equatable {
    public let device: ClientDeviceRecord
    public let deviceToken: String
    public let hubFingerprint: String?
    public let hubName: String?
    public let profileName: String?
    public let hubInstanceId: String?
    public let latestSyncSeq: Int
}

public enum DevicePushProvider: String, Codable, Sendable, CaseIterable {
    case bark
    case webhook
    case apns

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = (try? container.decode(String.self))?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() ?? ""
        self = DevicePushProvider(rawValue: raw) ?? .webhook
    }
}

public enum MobilePushEventKind: String, Codable, Sendable, CaseIterable, Identifiable {
    case turnCompleted = "turn_completed"
    case turnFailed = "turn_failed"
    case approvalReq = "approval_req"
    case decisionRequested = "decision_requested"
    case anomalyCritical = "anomaly_critical"
    case browserTakeoverReq = "browser_takeover_req"
    case terminalAttentionOpened = "terminal_attention_opened"

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .turnCompleted: return "Turn Completed"
        case .turnFailed: return "Turn Failed"
        case .approvalReq: return "L2 Approval Needed"
        case .decisionRequested: return "Decision Card"
        case .anomalyCritical: return "Critical Anomaly"
        case .browserTakeoverReq: return "Browser Takeover"
        case .terminalAttentionOpened: return "Terminal Attention"
        }
    }

    public static func decodeResilient(from rawValues: [String]) -> (known: [MobilePushEventKind], unknown: [String]) {
        var known: [MobilePushEventKind] = []
        var unknown: [String] = []
        for raw in rawValues {
            if let parsed = MobilePushEventKind(rawValue: raw) {
                if !known.contains(parsed) { known.append(parsed) }
            } else if !raw.isEmpty {
                if !unknown.contains(raw) { unknown.append(raw) }
            }
        }
        return (known, unknown)
    }
}

public struct MobileQuietHours: Codable, Sendable, Equatable {
    public var enabled: Bool
    public var startHour: Int
    public var startMinute: Int
    public var endHour: Int
    public var endMinute: Int
    public var timezone: String
    public var bypassHardL2: Bool

    public init(
        enabled: Bool = false,
        startHour: Int = 23,
        startMinute: Int = 0,
        endHour: Int = 8,
        endMinute: Int = 0,
        timezone: String = TimeZone.current.identifier,
        bypassHardL2: Bool = true
    ) {
        self.enabled = enabled
        self.startHour = min(23, max(0, startHour))
        self.startMinute = min(59, max(0, startMinute))
        self.endHour = min(23, max(0, endHour))
        self.endMinute = min(59, max(0, endMinute))
        self.timezone = timezone
        self.bypassHardL2 = bypassHardL2
    }

    enum CodingKeys: String, CodingKey {
        case enabled, startHour, startMinute, endHour, endMinute, timezone, bypassHardL2
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        enabled = try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? false
        startHour = min(23, max(0, try c.decodeIfPresent(Int.self, forKey: .startHour) ?? 23))
        startMinute = min(59, max(0, try c.decodeIfPresent(Int.self, forKey: .startMinute) ?? 0))
        endHour = min(23, max(0, try c.decodeIfPresent(Int.self, forKey: .endHour) ?? 8))
        endMinute = min(59, max(0, try c.decodeIfPresent(Int.self, forKey: .endMinute) ?? 0))
        timezone = try c.decodeIfPresent(String.self, forKey: .timezone) ?? TimeZone.current.identifier
        bypassHardL2 = try c.decodeIfPresent(Bool.self, forKey: .bypassHardL2) ?? true
    }

    public var formattedWindow: String {
        String(format: "%02d:%02d – %02d:%02d", startHour, startMinute, endHour, endMinute)
    }
}

public struct DevicePushChannelConfig: Codable, Sendable, Equatable {
    public var provider: DevicePushProvider
    public var endpointUrl: String?
    public var deviceKeyOrToken: String?
    public var encryptionKeyB64: String?
    public var clearEncryptionKey: Bool?
    public var events: [MobilePushEventKind]
    public var deepLinkScheme: String
    public var enabled: Bool
    public var quietHours: MobileQuietHours?

    public init(
        provider: DevicePushProvider = .bark,
        endpointUrl: String? = nil,
        deviceKeyOrToken: String? = nil,
        encryptionKeyB64: String? = nil,
        clearEncryptionKey: Bool? = nil,
        events: [MobilePushEventKind] = MobilePushEventKind.allCases,
        deepLinkScheme: String = "nous",
        enabled: Bool = true,
        quietHours: MobileQuietHours? = nil
    ) {
        self.provider = provider
        self.endpointUrl = endpointUrl
        self.deviceKeyOrToken = deviceKeyOrToken
        self.encryptionKeyB64 = encryptionKeyB64
        self.clearEncryptionKey = clearEncryptionKey
        self.events = events
        self.deepLinkScheme = deepLinkScheme
        self.enabled = enabled
        self.quietHours = quietHours
    }

    enum CodingKeys: String, CodingKey {
        case provider, endpointUrl, deviceKeyOrToken, encryptionKeyB64, clearEncryptionKey, events, deepLinkScheme, enabled, quietHours
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        provider = try c.decodeIfPresent(DevicePushProvider.self, forKey: .provider) ?? .bark
        endpointUrl = try c.decodeIfPresent(String.self, forKey: .endpointUrl)
        deviceKeyOrToken = try c.decodeIfPresent(String.self, forKey: .deviceKeyOrToken)
        encryptionKeyB64 = try c.decodeIfPresent(String.self, forKey: .encryptionKeyB64)
        clearEncryptionKey = try c.decodeIfPresent(Bool.self, forKey: .clearEncryptionKey)
        if let rawEvents = try c.decodeIfPresent([String].self, forKey: .events) {
            events = MobilePushEventKind.decodeResilient(from: rawEvents).known
        } else {
            events = MobilePushEventKind.allCases
        }
        deepLinkScheme = try c.decodeIfPresent(String.self, forKey: .deepLinkScheme) ?? "nous"
        enabled = try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? true
        quietHours = try c.decodeIfPresent(MobileQuietHours.self, forKey: .quietHours)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(provider, forKey: .provider)
        try c.encodeIfPresent(endpointUrl, forKey: .endpointUrl)
        try c.encodeIfPresent(deviceKeyOrToken, forKey: .deviceKeyOrToken)
        try c.encodeIfPresent(encryptionKeyB64, forKey: .encryptionKeyB64)
        try c.encodeIfPresent(clearEncryptionKey, forKey: .clearEncryptionKey)
        try c.encode(events, forKey: .events)
        try c.encode(deepLinkScheme, forKey: .deepLinkScheme)
        try c.encode(enabled, forKey: .enabled)
        try c.encodeIfPresent(quietHours, forKey: .quietHours)
    }
}

public struct DevicePushChannelSummary: Codable, Sendable, Equatable {
    public let deviceId: String
    public let provider: DevicePushProvider
    public let endpointUrl: String?
    public let hasDeviceKeyOrToken: Bool
    public let deviceKeyHint: String?
    public let hasEncryptionKey: Bool
    public let events: [MobilePushEventKind]
    public let unknownEventKinds: [String]
    public let deepLinkScheme: String
    public let enabled: Bool
    public let updatedAt: Int64
    public let quietHours: MobileQuietHours?
    public let mutedSessionIds: [String]

    public init(
        deviceId: String,
        provider: DevicePushProvider,
        endpointUrl: String? = nil,
        hasDeviceKeyOrToken: Bool = false,
        deviceKeyHint: String? = nil,
        hasEncryptionKey: Bool = false,
        events: [MobilePushEventKind] = MobilePushEventKind.allCases,
        unknownEventKinds: [String] = [],
        deepLinkScheme: String = "nous",
        enabled: Bool = true,
        updatedAt: Int64 = 0,
        quietHours: MobileQuietHours? = nil,
        mutedSessionIds: [String] = []
    ) {
        self.deviceId = deviceId
        self.provider = provider
        self.endpointUrl = endpointUrl
        self.hasDeviceKeyOrToken = hasDeviceKeyOrToken
        self.deviceKeyHint = deviceKeyHint
        self.hasEncryptionKey = hasEncryptionKey
        self.events = events
        self.unknownEventKinds = unknownEventKinds
        self.deepLinkScheme = deepLinkScheme
        self.enabled = enabled
        self.updatedAt = updatedAt
        self.quietHours = quietHours
        self.mutedSessionIds = mutedSessionIds
    }

    enum CodingKeys: String, CodingKey {
        case deviceId, provider, endpointUrl, hasDeviceKeyOrToken, deviceKeyHint, hasEncryptionKey, events, deepLinkScheme, enabled, updatedAt, quietHours, mutedSessionIds
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        deviceId = try c.decode(String.self, forKey: .deviceId)
        provider = try c.decode(DevicePushProvider.self, forKey: .provider)
        endpointUrl = try c.decodeIfPresent(String.self, forKey: .endpointUrl)
        hasDeviceKeyOrToken = try c.decodeIfPresent(Bool.self, forKey: .hasDeviceKeyOrToken) ?? false
        deviceKeyHint = try c.decodeIfPresent(String.self, forKey: .deviceKeyHint)
        hasEncryptionKey = try c.decodeIfPresent(Bool.self, forKey: .hasEncryptionKey) ?? false
        if let rawEvents = try c.decodeIfPresent([String].self, forKey: .events) {
            let parsed = MobilePushEventKind.decodeResilient(from: rawEvents)
            events = parsed.known
            unknownEventKinds = parsed.unknown
        } else {
            events = MobilePushEventKind.allCases
            unknownEventKinds = []
        }
        deepLinkScheme = try c.decodeIfPresent(String.self, forKey: .deepLinkScheme) ?? "nous"
        enabled = try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? true
        updatedAt = try c.decodeIfPresent(Int64.self, forKey: .updatedAt) ?? 0
        quietHours = try c.decodeIfPresent(MobileQuietHours.self, forKey: .quietHours)
        mutedSessionIds = try c.decodeIfPresent([String].self, forKey: .mutedSessionIds) ?? []
    }
}

public struct RevokeDeviceResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let device: ClientDeviceRecord
    public let closedUiSockets: Int?
    public let relayPeerRevoked: Bool?
}

public struct DevicePushGetResponse: Codable, Sendable, Equatable {
    public let configured: Bool
    public let channel: DevicePushChannelSummary?
}

public struct DevicePushTestResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let provider: DevicePushProvider
    public let status: Int?
    public let encrypted: Bool?
    public let deepLinkUrl: String
    public let stub: Bool?
    public let error: String?
}

// MARK: - Core Control Plane Models (Bots, Nodes, Projects, Sessions, Events)

public struct DesktopCuaCapabilities: Codable, Sendable, Equatable {
    public let available: Bool
    public let backend: String?

    public init(available: Bool = false, backend: String? = nil) {
        self.available = available
        self.backend = backend
    }
}

public struct NodeCapabilities: Codable, Sendable, Equatable {
    public let acpProviders: [String]
    public let herdrCore: Bool
    public let agentBrowser: Bool
    public let chromiumAvailable: Bool?
    public let agentBrowserVersion: String?
    public let desktopCua: DesktopCuaCapabilities?
    public let osSandbox: String?
    public let cow: String?

    public init(
        acpProviders: [String] = [],
        herdrCore: Bool = false,
        agentBrowser: Bool = false,
        chromiumAvailable: Bool? = nil,
        agentBrowserVersion: String? = nil,
        desktopCua: DesktopCuaCapabilities? = nil,
        osSandbox: String? = nil,
        cow: String? = nil
    ) {
        self.acpProviders = acpProviders
        self.herdrCore = herdrCore
        self.agentBrowser = agentBrowser
        self.chromiumAvailable = chromiumAvailable
        self.agentBrowserVersion = agentBrowserVersion
        self.desktopCua = desktopCua
        self.osSandbox = osSandbox
        self.cow = cow
    }

    enum CodingKeys: String, CodingKey {
        case acpProviders, herdrCore, agentBrowser, chromiumAvailable, agentBrowserVersion, desktopCua, osSandbox, cow
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        acpProviders = try c.decodeIfPresent([String].self, forKey: .acpProviders) ?? []
        herdrCore = try c.decodeIfPresent(Bool.self, forKey: .herdrCore) ?? false
        agentBrowser = try c.decodeIfPresent(Bool.self, forKey: .agentBrowser) ?? false
        chromiumAvailable = try c.decodeIfPresent(Bool.self, forKey: .chromiumAvailable)
        agentBrowserVersion = try c.decodeIfPresent(String.self, forKey: .agentBrowserVersion)
        desktopCua = try c.decodeIfPresent(DesktopCuaCapabilities.self, forKey: .desktopCua)
        osSandbox = try c.decodeIfPresent(String.self, forKey: .osSandbox)
        cow = try c.decodeIfPresent(String.self, forKey: .cow)
    }
}

public struct NodeSummary: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let platform: String
    public let arch: String
    public let status: String
    public let capabilities: NodeCapabilities?
    public let lastHeartbeat: Int64
    public let cpuLoadPct: Double?
    public let memoryUsedMb: Double?
    public let agentVersion: String?

    public init(
        id: String,
        name: String,
        platform: String,
        arch: String,
        status: String,
        capabilities: NodeCapabilities? = nil,
        lastHeartbeat: Int64,
        cpuLoadPct: Double? = nil,
        memoryUsedMb: Double? = nil,
        agentVersion: String? = nil
    ) {
        self.id = id
        self.name = name
        self.platform = platform
        self.arch = arch
        self.status = status
        self.capabilities = capabilities
        self.lastHeartbeat = lastHeartbeat
        self.cpuLoadPct = cpuLoadPct
        self.memoryUsedMb = memoryUsedMb
        self.agentVersion = agentVersion
    }
}

public struct BotSummary: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let slug: String
    public let description: String?
    public let defaultProjectId: String?
    public let defaultNodeId: String
    public let defaultProvider: String
    public let defaultModel: String
    public let defaultEffort: String?
    public let permissionMode: String?
    public let permissionPolicy: String?
    public let acpPermissionPolicy: String?
    public let homeDir: String?
    public let updatedAt: Int64?

    public init(
        id: String,
        name: String,
        slug: String,
        description: String? = nil,
        defaultProjectId: String? = nil,
        defaultNodeId: String = "",
        defaultProvider: String = "",
        defaultModel: String = "",
        defaultEffort: String? = nil,
        permissionMode: String? = nil,
        permissionPolicy: String? = nil,
        acpPermissionPolicy: String? = nil,
        homeDir: String? = nil,
        updatedAt: Int64? = nil
    ) {
        self.id = id
        self.name = name
        self.slug = slug
        self.description = description
        self.defaultProjectId = defaultProjectId
        self.defaultNodeId = defaultNodeId
        self.defaultProvider = defaultProvider
        self.defaultModel = defaultModel
        self.defaultEffort = defaultEffort
        self.permissionMode = permissionMode
        self.permissionPolicy = permissionPolicy
        self.acpPermissionPolicy = acpPermissionPolicy
        self.homeDir = homeDir
        self.updatedAt = updatedAt
    }

    private enum CodingKeys: String, CodingKey {
        case id, name, slug, description, defaultProjectId, defaultNodeId
        case defaultProvider, defaultModel, defaultEffort
        case permissionMode, permissionPolicy, acpPermissionPolicy
        case homeDir, updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.name = try c.decode(String.self, forKey: .name)
        self.slug = try c.decode(String.self, forKey: .slug)
        self.description = try c.decodeIfPresent(String.self, forKey: .description)
        self.defaultProjectId = try c.decodeIfPresent(String.self, forKey: .defaultProjectId)
        self.defaultNodeId = try c.decodeIfPresent(String.self, forKey: .defaultNodeId) ?? ""
        self.defaultProvider = try c.decodeIfPresent(String.self, forKey: .defaultProvider) ?? ""
        self.defaultModel = try c.decodeIfPresent(String.self, forKey: .defaultModel) ?? ""
        self.defaultEffort = try c.decodeIfPresent(String.self, forKey: .defaultEffort)
        let rawMode = try c.decodeIfPresent(String.self, forKey: .permissionMode)
        let rawPolicy = try c.decodeIfPresent(String.self, forKey: .permissionPolicy)
        let rawAcp = try c.decodeIfPresent(String.self, forKey: .acpPermissionPolicy)
        self.permissionPolicy = rawPolicy
        self.acpPermissionPolicy = rawAcp
        self.permissionMode = SessionPermissionMode.resolve(
            permissionMode: rawMode,
            permissionPolicy: rawPolicy,
            acpPermissionPolicy: rawAcp,
            fallback: .fullAccess
        ).rawValue
        self.homeDir = try c.decodeIfPresent(String.self, forKey: .homeDir)
        self.updatedAt = try c.decodeIfPresent(Int64.self, forKey: .updatedAt)
    }

    /// Canonical effective `SessionPermissionMode`, with backward-compatible derivation
    /// from legacy `permissionPolicy` / `acpPermissionPolicy` (defaulting to `.fullAccess`).
    public var effectivePermissionMode: SessionPermissionMode {
        SessionPermissionMode.resolve(
            permissionMode: permissionMode,
            permissionPolicy: permissionPolicy,
            acpPermissionPolicy: acpPermissionPolicy,
            fallback: .fullAccess
        )
    }
}

public struct ProjectSummary: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let nodeId: String
    public let repoPath: String
    public let defaultBranch: String?
    public let defaultBotId: String?
    public let nodeName: String?
    public let nodeOnline: Bool?
    public let activeSessionCount: Int?

    public init(
        id: String,
        name: String,
        nodeId: String = "",
        repoPath: String = "",
        defaultBranch: String? = "main",
        defaultBotId: String? = nil,
        nodeName: String? = nil,
        nodeOnline: Bool? = nil,
        activeSessionCount: Int? = nil
    ) {
        self.id = id
        self.name = name
        self.nodeId = nodeId
        self.repoPath = repoPath
        self.defaultBranch = defaultBranch
        self.defaultBotId = defaultBotId
        self.nodeName = nodeName
        self.nodeOnline = nodeOnline
        self.activeSessionCount = activeSessionCount
    }
}

public struct PlanEntry: Codable, Sendable, Equatable, Identifiable {
    public var id: String { "\(status)-\(priority ?? "")-\(activeForm ?? "")-\(content)" }
    public let content: String
    public let status: String // pending | in_progress | completed
    public let priority: String?
    public let activeForm: String?

    public init(content: String, status: String, priority: String? = nil, activeForm: String? = nil) {
        self.content = content
        self.status = status
        self.priority = priority
        self.activeForm = activeForm
    }
}

public struct SessionPlanSnapshot: Codable, Sendable, Equatable {
    public let planId: String?
    public let entries: [PlanEntry]
    public let markdown: String?
    public let source: String?
    public let turnIndex: Int
    public let updatedAt: Int64
    public let priorCompletedCount: Int?

    public init(
        planId: String? = nil,
        entries: [PlanEntry],
        markdown: String? = nil,
        source: String? = nil,
        turnIndex: Int = 1,
        updatedAt: Int64 = 0,
        priorCompletedCount: Int? = nil
    ) {
        self.planId = planId
        self.entries = entries
        self.markdown = markdown
        self.source = source
        self.turnIndex = turnIndex
        self.updatedAt = updatedAt
        self.priorCompletedCount = priorCompletedCount
    }
}

public struct MobilePlanSummary: Codable, Sendable, Equatable {
    public let completed: Int
    public let total: Int

    public init(completed: Int, total: Int) {
        self.completed = max(0, completed)
        self.total = max(0, total)
    }
}

public enum SessionDerivedState: String, Codable, Sendable, Equatable {
    case running
    case needsYou = "needs_you"
    case waitingWakeup = "waiting_wakeup"
    case waitingDelegation = "waiting_delegation"
    case idle
    case error
    case closed

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = (try? container.decode(String.self))?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() ?? ""
        self = SessionDerivedState(rawValue: raw) ?? .idle
    }
}

public enum SessionPermissionMode: String, Codable, Sendable, Equatable, CaseIterable {
    case fullAccess = "full_access"
    case autoEdit = "auto_edit"
    case ask = "ask"
    case readOnly = "read_only"

    public static let defaultOwnerMode: SessionPermissionMode = .fullAccess

    public var rank: Int {
        switch self {
        case .fullAccess: return 3
        case .autoEdit: return 2
        case .ask: return 1
        case .readOnly: return 0
        }
    }

    public static func from(_ raw: String?, fallback: SessionPermissionMode = .fullAccess) -> SessionPermissionMode {
        guard let normalized = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !normalized.isEmpty else {
            return fallback
        }
        return SessionPermissionMode(rawValue: normalized) ?? fallback
    }

    /// Backward-compatible derivation of canonical `SessionPermissionMode` from legacy
    /// `permissionPolicy` / `permissionLevel` (`L0`/`L1`/`L2`) + `acpPermissionPolicy`
    /// (`auto_l1`/`strict_ask`/`bypass`), matching `@nous/protocol`'s `resolveLegacyPermissionMode`.
    public static func resolve(
        permissionMode: String? = nil,
        permissionPolicy: String? = nil,
        acpPermissionPolicy: String? = nil,
        ownerLockedReadonly: Bool? = nil,
        fallback: SessionPermissionMode = .fullAccess
    ) -> SessionPermissionMode {
        if ownerLockedReadonly == true {
            return .readOnly
        }
        let normalizedPolicy = permissionPolicy?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        if normalizedPolicy == "L0" {
            return .readOnly
        }
        if let normalizedMode = permissionMode?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           let parsed = SessionPermissionMode(rawValue: normalizedMode) {
            return parsed
        }
        let normalizedAcp = acpPermissionPolicy?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if normalizedAcp == "strict_ask" {
            return .ask
        }
        return fallback
    }
}

public struct PendingSidechatRoute: Equatable, Sendable {
    public let parentSessionId: String
    public let sidechatId: String

    public init(parentSessionId: String, sidechatId: String) {
        self.parentSessionId = parentSessionId
        self.sidechatId = sidechatId
    }
}

public struct SessionSummary: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let botId: String
    public let nodeId: String
    public let parentSessionId: String?
    public let rootSessionId: String
    public let edgeKind: String?
    public let logicalLaneId: String?
    public let delegationDepth: Int?
    public var title: String?
    public let projectId: String?
    public let workstreamId: String?
    public let worktreePath: String?
    public let branchName: String?
    public var provider: String
    public var model: String
    public var effort: String?
    public var currentModeId: String?
    public var permissionMode: String?
    public var ownerLockedReadonly: Bool?
    public var extraConfigOptions: [String: String]?
    public let contextWindowTokens: Int?
    public let lastTurnInputTokens: Int?
    public var lastTurnContextTokens: Int?
    public var peakContextTokens: Int?
    public let generation: Int
    public var status: String
    public var derivedState: SessionDerivedState?
    public var pendingWakeupsCount: Int?
    public var nextWakeupAt: Int64?
    public var activeDelegationsCount: Int?
    public var activeSidechatsCount: Int?
    public var pendingAttentionCount: Int?
    public var turnCount: Int
    public var stepCount: Int
    public var totalInputTokens: Int
    public var totalCachedTokens: Int
    public var totalOutputTokens: Int
    public var rolledOverTo: String?
    public var latestPlan: SessionPlanSnapshot?
    public var planSummary: MobilePlanSummary?
    public var archived: Bool
    public var pinned: Bool
    public var firstUserPreview: String?
    public var lastMessagePreview: String?
    public var activeTurnStartedAt: Int64?
    public let createdAt: Int64
    public var updatedAt: Int64

    public init(
        id: String,
        botId: String,
        nodeId: String,
        parentSessionId: String? = nil,
        rootSessionId: String? = nil,
        edgeKind: String? = "root",
        logicalLaneId: String? = nil,
        delegationDepth: Int? = 0,
        title: String? = nil,
        projectId: String? = nil,
        workstreamId: String? = nil,
        worktreePath: String? = nil,
        branchName: String? = nil,
        provider: String = "codex-acp",
        model: String = "gpt-5.4",
        effort: String? = nil,
        currentModeId: String? = nil,
        permissionMode: String? = nil,
        ownerLockedReadonly: Bool? = nil,
        extraConfigOptions: [String: String]? = nil,
        contextWindowTokens: Int? = nil,
        lastTurnInputTokens: Int? = nil,
        lastTurnContextTokens: Int? = nil,
        peakContextTokens: Int? = nil,
        generation: Int = 1,
        status: String = "idle",
        derivedState: SessionDerivedState? = nil,
        pendingWakeupsCount: Int? = nil,
        nextWakeupAt: Int64? = nil,
        activeDelegationsCount: Int? = nil,
        activeSidechatsCount: Int? = nil,
        pendingAttentionCount: Int? = nil,
        turnCount: Int = 0,
        stepCount: Int = 0,
        totalInputTokens: Int = 0,
        totalCachedTokens: Int = 0,
        totalOutputTokens: Int = 0,
        rolledOverTo: String? = nil,
        latestPlan: SessionPlanSnapshot? = nil,
        planSummary: MobilePlanSummary? = nil,
        archived: Bool = false,
        pinned: Bool = false,
        firstUserPreview: String? = nil,
        lastMessagePreview: String? = nil,
        activeTurnStartedAt: Int64? = nil,
        createdAt: Int64 = 0,
        updatedAt: Int64 = 0
    ) {
        self.id = id
        self.botId = botId
        self.nodeId = nodeId
        self.parentSessionId = parentSessionId
        self.rootSessionId = rootSessionId ?? id
        self.edgeKind = edgeKind
        self.logicalLaneId = logicalLaneId ?? id
        self.delegationDepth = delegationDepth
        self.title = title
        self.projectId = projectId
        self.workstreamId = workstreamId
        self.worktreePath = worktreePath
        self.branchName = branchName
        self.provider = provider
        self.model = model
        self.effort = effort
        self.currentModeId = currentModeId
        self.permissionMode = permissionMode
        self.ownerLockedReadonly = ownerLockedReadonly
        self.extraConfigOptions = extraConfigOptions
        self.contextWindowTokens = contextWindowTokens
        self.lastTurnInputTokens = lastTurnInputTokens
        self.lastTurnContextTokens = lastTurnContextTokens
        self.peakContextTokens = peakContextTokens
        self.generation = generation
        self.status = status
        self.derivedState = derivedState
        self.pendingWakeupsCount = pendingWakeupsCount
        self.nextWakeupAt = nextWakeupAt
        self.activeDelegationsCount = activeDelegationsCount
        self.activeSidechatsCount = activeSidechatsCount
        self.pendingAttentionCount = pendingAttentionCount
        self.turnCount = turnCount
        self.stepCount = stepCount
        self.totalInputTokens = totalInputTokens
        self.totalCachedTokens = totalCachedTokens
        self.totalOutputTokens = totalOutputTokens
        self.rolledOverTo = rolledOverTo
        self.latestPlan = latestPlan
        self.planSummary = planSummary
        self.archived = archived
        self.pinned = pinned
        self.firstUserPreview = firstUserPreview
        self.lastMessagePreview = lastMessagePreview
        self.activeTurnStartedAt = activeTurnStartedAt
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    private enum CodingKeys: String, CodingKey {
        case id, botId, nodeId, parentSessionId, rootSessionId, edgeKind
        case logicalLaneId, delegationDepth, title, projectId, workstreamId
        case worktreePath, branchName, provider, model, effort, currentModeId
        case permissionMode, ownerLockedReadonly, extraConfigOptions
        case contextWindowTokens, lastTurnInputTokens, lastTurnContextTokens, peakContextTokens
        case generation, status, derivedState
        case pendingWakeupsCount, nextWakeupAt, activeDelegationsCount, activeSidechatsCount, pendingAttentionCount
        case turnCount, stepCount, totalInputTokens, totalCachedTokens, totalOutputTokens
        case rolledOverTo, latestPlan, planSummary, archived, pinned
        case firstUserPreview, lastMessagePreview, activeTurnStartedAt, createdAt, updatedAt
    }

    private enum LegacyPermissionKeys: String, CodingKey {
        case permissionPolicy
        case permissionLevel
        case acpPermissionPolicy
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let id = try c.decode(String.self, forKey: .id)
        self.id = id
        self.botId = try c.decode(String.self, forKey: .botId)
        self.nodeId = try c.decode(String.self, forKey: .nodeId)
        self.parentSessionId = try c.decodeIfPresent(String.self, forKey: .parentSessionId)
        self.rootSessionId = try c.decodeIfPresent(String.self, forKey: .rootSessionId) ?? id
        self.edgeKind = try c.decodeIfPresent(String.self, forKey: .edgeKind)
        self.logicalLaneId = try c.decodeIfPresent(String.self, forKey: .logicalLaneId)
        self.delegationDepth = try c.decodeIfPresent(Int.self, forKey: .delegationDepth)
        self.title = try c.decodeIfPresent(String.self, forKey: .title)
        self.projectId = try c.decodeIfPresent(String.self, forKey: .projectId)
        self.workstreamId = try c.decodeIfPresent(String.self, forKey: .workstreamId)
        self.worktreePath = try c.decodeIfPresent(String.self, forKey: .worktreePath)
        self.branchName = try c.decodeIfPresent(String.self, forKey: .branchName)
        self.provider = try c.decode(String.self, forKey: .provider)
        self.model = try c.decode(String.self, forKey: .model)
        self.effort = try c.decodeIfPresent(String.self, forKey: .effort)
        self.currentModeId = try c.decodeIfPresent(String.self, forKey: .currentModeId)
        let ownerLocked = try c.decodeIfPresent(Bool.self, forKey: .ownerLockedReadonly)
        self.ownerLockedReadonly = ownerLocked
        let decodedMode = try c.decodeIfPresent(String.self, forKey: .permissionMode)
        if ownerLocked == true {
            self.permissionMode = SessionPermissionMode.readOnly.rawValue
        } else if let decodedMode, SessionPermissionMode(rawValue: decodedMode.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()) != nil {
            self.permissionMode = decodedMode.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        } else {
            let legacy = try decoder.container(keyedBy: LegacyPermissionKeys.self)
            let legacyPolicy = (try? legacy.decodeIfPresent(String.self, forKey: .permissionLevel))
                ?? (try? legacy.decodeIfPresent(String.self, forKey: .permissionPolicy))
            let legacyAcp = try? legacy.decodeIfPresent(String.self, forKey: .acpPermissionPolicy)
            if legacyPolicy != nil || legacyAcp != nil {
                self.permissionMode = SessionPermissionMode.resolve(
                    permissionMode: nil,
                    permissionPolicy: legacyPolicy,
                    acpPermissionPolicy: legacyAcp,
                    ownerLockedReadonly: ownerLocked,
                    fallback: .fullAccess
                ).rawValue
            } else {
                self.permissionMode = nil
            }
        }
        self.extraConfigOptions = try c.decodeIfPresent([String: String].self, forKey: .extraConfigOptions)
        self.contextWindowTokens = try c.decodeIfPresent(Int.self, forKey: .contextWindowTokens)
        self.lastTurnInputTokens = try c.decodeIfPresent(Int.self, forKey: .lastTurnInputTokens)
        self.lastTurnContextTokens = try c.decodeIfPresent(Int.self, forKey: .lastTurnContextTokens)
        self.peakContextTokens = try c.decodeIfPresent(Int.self, forKey: .peakContextTokens)
        self.generation = try c.decodeIfPresent(Int.self, forKey: .generation) ?? 1
        self.status = try c.decodeIfPresent(String.self, forKey: .status) ?? "idle"
        self.derivedState = try c.decodeIfPresent(SessionDerivedState.self, forKey: .derivedState)
        self.pendingWakeupsCount = try c.decodeIfPresent(Int.self, forKey: .pendingWakeupsCount)
        self.nextWakeupAt = try c.decodeIfPresent(Int64.self, forKey: .nextWakeupAt)
        self.activeDelegationsCount = try c.decodeIfPresent(Int.self, forKey: .activeDelegationsCount)
        self.activeSidechatsCount = try c.decodeIfPresent(Int.self, forKey: .activeSidechatsCount)
        self.pendingAttentionCount = try c.decodeIfPresent(Int.self, forKey: .pendingAttentionCount)
        self.turnCount = try c.decodeIfPresent(Int.self, forKey: .turnCount) ?? 0
        self.stepCount = try c.decodeIfPresent(Int.self, forKey: .stepCount) ?? 0
        self.totalInputTokens = try c.decodeIfPresent(Int.self, forKey: .totalInputTokens) ?? 0
        self.totalCachedTokens = try c.decodeIfPresent(Int.self, forKey: .totalCachedTokens) ?? 0
        self.totalOutputTokens = try c.decodeIfPresent(Int.self, forKey: .totalOutputTokens) ?? 0
        self.rolledOverTo = try c.decodeIfPresent(String.self, forKey: .rolledOverTo)
        self.latestPlan = try c.decodeIfPresent(SessionPlanSnapshot.self, forKey: .latestPlan)
        self.planSummary = try c.decodeIfPresent(MobilePlanSummary.self, forKey: .planSummary)
        self.archived = try c.decodeIfPresent(Bool.self, forKey: .archived) ?? false
        self.pinned = try c.decodeIfPresent(Bool.self, forKey: .pinned) ?? false
        self.firstUserPreview = try c.decodeIfPresent(String.self, forKey: .firstUserPreview)
        self.lastMessagePreview = try c.decodeIfPresent(String.self, forKey: .lastMessagePreview)
        self.activeTurnStartedAt = try c.decodeIfPresent(Int64.self, forKey: .activeTurnStartedAt)
        self.createdAt = try c.decodeIfPresent(Int64.self, forKey: .createdAt) ?? 0
        self.updatedAt = try c.decodeIfPresent(Int64.self, forKey: .updatedAt) ?? 0
    }

    /// Canonical effective permission mode for this session, respecting non-owner read-only locks
    /// and falling back to the Bot's effective permission mode (or `.fullAccess` owner default).
    public func effectivePermissionMode(bot: BotSummary? = nil) -> SessionPermissionMode {
        if ownerLockedReadonly == true {
            return .readOnly
        }
        let fallback = bot?.effectivePermissionMode ?? .fullAccess
        return SessionPermissionMode.from(permissionMode, fallback: fallback)
    }

    public var effectiveDerivedState: SessionDerivedState {
        if let d = derivedState { return d }
        switch status {
        case "running", "checkpointing": return .running
        case "awaiting_approval": return .needsYou
        case "closed": return .closed
        case "interrupted_unknown": return .error
        default: return .idle
        }
    }

    public var displayTitle: String {
        if let t = title?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty {
            let clean = SessionTitleSanitizer.sanitize(t, maxChars: 64)
            if !clean.isEmpty { return clean }
        }
        if let preview = firstUserPreview?.trimmingCharacters(in: .whitespacesAndNewlines), !preview.isEmpty {
            let clean = SessionTitleSanitizer.sanitize(preview, maxChars: 64)
            if !clean.isEmpty { return clean }
        }
        return SessionTitleSanitizer.formatFallbackTitle(sessionId: id)
    }

    /// True for contextual sidechat threads (`side_*` ID or `edgeKind == "sidechat"`) that must stay
    /// isolated from the main Sessions list.
    public var isSidechatSession: Bool {
        let lowerId = id.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if lowerId.hasPrefix("side_") { return true }
        let lowerEdge = edgeKind?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return lowerEdge == "sidechat"
    }

    /// True when one or more contextual SideChats attached to this parent session are actively running.
    public var hasActiveSidechats: Bool {
        (activeSidechatsCount ?? 0) > 0
    }

    /// Sanitized single-line preview for session lists, stripping raw system envelopes
    /// (`[EXTERNAL_DELEGATION_UPDATE]`, `[SCHEDULED_WAKEUP]`, `[TIER:*]`, etc.).
    public var displayPreview: String? {
        for raw in [lastMessagePreview, firstUserPreview] {
            guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
                continue
            }
            let clean = SessionTitleSanitizer.sanitize(trimmed, maxChars: 140)
            if !clean.isEmpty {
                return clean
            }
        }
        return nil
    }

    /// Returns the session plan to display in the bottom floating tray, hiding both stale incomplete
    /// plans and already-completed (`done == total`) plans on idle/closed sessions.
    public var activeTrayPlan: SessionPlanSnapshot? {
        guard let plan = latestPlan, !plan.entries.isEmpty else {
            return nil
        }
        let isIdleOrClosed = status == "idle" || status == "closed"
        let derived = effectiveDerivedState
        let isProtectedDerived = derived == .waitingDelegation || derived == .waitingWakeup || derived == .error
        let done = plan.entries.filter { $0.status == "completed" }.count
        if isIdleOrClosed && !isProtectedDerived {
            if done == plan.entries.count {
                return nil
            }
            if turnCount - plan.turnIndex >= 2 {
                return nil
            }
        }
        return plan
    }

    public var isActiveTurn: Bool {
        status == "running" || status == "awaiting_approval" || status == "checkpointing"
    }

    public var effectivePlanProgress: MobilePlanSummary? {
        if let plan = latestPlan, !plan.entries.isEmpty {
            let prior = max(0, plan.priorCompletedCount ?? 0)
            let done = prior + plan.entries.filter { $0.status == "completed" }.count
            return MobilePlanSummary(completed: done, total: prior + plan.entries.count)
        }
        if let summary = planSummary, summary.total > 0 {
            return summary
        }
        return nil
    }
}

public struct ArtifactRef: Codable, Sendable, Equatable, Identifiable {
    public static let supportedVideoMimeTypes: Set<String> = [
        "video/mp4",
        "video/quicktime",
        "video/webm",
    ]

    public static let supportedVideoExtensions: Set<String> = [
        "mp4",
        "mov",
        "webm",
    ]

    public var id: String { artifactId }
    public let artifactId: String
    public let mime: String
    public let byteSize: Int
    public let sha256: String
    public let filename: String?
    public let downloadUrl: String?

    public var normalizedMimeBase: String {
        let base = mime.split(separator: ";", maxSplits: 1).first.map(String.init) ?? mime
        return base.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    public var isImage: Bool {
        normalizedMimeBase.hasPrefix("image/")
    }

    public var isVideo: Bool {
        let base = normalizedMimeBase
        if Self.supportedVideoMimeTypes.contains(base) {
            return true
        }
        guard base.isEmpty || base == "application/octet-stream" || base == "binary/octet-stream" else {
            return false
        }
        guard let rawName = filename?.trimmingCharacters(in: .whitespacesAndNewlines), !rawName.isEmpty else {
            return false
        }
        let ext = (rawName as NSString).pathExtension.lowercased()
        return Self.supportedVideoExtensions.contains(ext)
    }

    /// Preferred file extension (`mp4`, `mov`, `webm`) for local temporary playback/share files.
    public var videoFileExtension: String {
        switch normalizedMimeBase {
        case "video/quicktime": return "mov"
        case "video/webm": return "webm"
        case "video/mp4": return "mp4"
        default:
            if let rawName = filename?.trimmingCharacters(in: .whitespacesAndNewlines), !rawName.isEmpty {
                let ext = (rawName as NSString).pathExtension.lowercased()
                if Self.supportedVideoExtensions.contains(ext) {
                    return ext
                }
            }
            return "mp4"
        }
    }

    public init(
        artifactId: String,
        mime: String,
        byteSize: Int,
        sha256: String,
        filename: String? = nil,
        downloadUrl: String? = nil
    ) {
        self.artifactId = artifactId
        self.mime = mime
        self.byteSize = byteSize
        self.sha256 = sha256
        self.filename = filename
        self.downloadUrl = downloadUrl
    }
}

public struct ArtifactSignResponse: Codable, Sendable, Equatable {
    public let artifactId: String
    public let mime: String
    public let byteSize: Int
    public let sha256: String
    public let token: String
    public let relativeDownloadPath: String?
    public let downloadUrl: String

    public init(
        artifactId: String,
        mime: String,
        byteSize: Int,
        sha256: String,
        token: String,
        relativeDownloadPath: String? = nil,
        downloadUrl: String
    ) {
        self.artifactId = artifactId
        self.mime = mime
        self.byteSize = byteSize
        self.sha256 = sha256
        self.token = token
        self.relativeDownloadPath = relativeDownloadPath
        self.downloadUrl = downloadUrl
    }
}

public struct SessionEvent: Codable, Sendable, Equatable, Identifiable {
    public var id: String { eventId ?? "\(sessionId)-\(seq)" }
    public let seq: Int
    public let eventId: String?
    public let sessionId: String
    public let turnIndex: Int
    public let generation: Int
    public let kind: String
    public let payload: JSONValue
    public let createdAt: Int64

    public init(
        seq: Int,
        eventId: String? = nil,
        sessionId: String,
        turnIndex: Int,
        generation: Int,
        kind: String,
        payload: JSONValue,
        createdAt: Int64
    ) {
        self.seq = seq
        self.eventId = eventId
        self.sessionId = sessionId
        self.turnIndex = turnIndex
        self.generation = generation
        self.kind = kind
        self.payload = payload
        self.createdAt = createdAt
    }

    public var isInterruptedUnknownJobState: Bool {
        kind == "job_state" && payload["state"]?.stringValue?.lowercased() == "interrupted_unknown"
    }

    public var textContent: String? {
        if let s = payload["finalText"]?.stringValue { return s }
        if let s = payload["text"]?.stringValue { return s }
        if let s = payload["userPrompt"]?.stringValue { return s }
        if let s = payload["message"]?.stringValue { return s }
        if let s = payload["summary"]?.stringValue { return s }
        if isInterruptedUnknownJobState {
            return "Node reconnected without active run; retired without blind replay"
        }
        return nil
    }

    public var partialText: String? {
        guard let raw = payload["partialText"]?.stringValue,
              !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return nil
        }
        return raw
    }

    public var artifacts: [ArtifactRef] {
        guard case .array(let arr) = payload["artifacts"] else { return [] }
        return arr.compactMap { item -> ArtifactRef? in
            guard let id = item["artifactId"]?.stringValue,
                  let mime = item["mime"]?.stringValue,
                  let sha256 = item["sha256"]?.stringValue else { return nil }
            return ArtifactRef(
                artifactId: id,
                mime: mime,
                byteSize: item["byteSize"]?.intValue ?? 0,
                sha256: sha256,
                filename: item["filename"]?.stringValue,
                downloadUrl: item["downloadUrl"]?.stringValue
            )
        }
    }
    public var isConversationalVisible: Bool {
        switch kind {
        case "user_msg", "user_steer", "assistant_final", "assistant_narration", "assistant_segment",
             "thinking", "reasoning", "error", "cancelled",
             "child_report", "approval_req", "approval_res",
             "decision_requested", "decision_answered", "browser_takeover_req",
             "provider_failover", "model_switch", "session_rolled_over":
            return true
        case "job_state":
            return isInterruptedUnknownJobState
        default:
            return false
        }
    }

    public var isToolEvent: Bool {
        kind == "tool_call" || kind == "tool_result" || kind == "tool_start" || kind == "tool_end"
    }
}

public struct SessionEventsResponse: Codable, Sendable, Equatable {
    public let session: SessionSummary?
    public let events: [SessionEvent]
    public let hasMore: Bool
    public let liveText: String?
    public let liveThinking: String?
    public let activeTurnStartedAt: Int64?
    public let subagentSummaries: [SubagentSummaryRecord]?

    public init(
        session: SessionSummary? = nil,
        events: [SessionEvent] = [],
        hasMore: Bool = false,
        liveText: String? = nil,
        liveThinking: String? = nil,
        activeTurnStartedAt: Int64? = nil,
        subagentSummaries: [SubagentSummaryRecord]? = nil
    ) {
        self.session = session
        self.events = events
        self.hasMore = hasMore
        self.liveText = liveText
        self.liveThinking = liveThinking
        self.activeTurnStartedAt = activeTurnStartedAt
        self.subagentSummaries = subagentSummaries
    }
}

public struct RolloverChainGeneration: Codable, Sendable, Equatable, Identifiable {
    public var id: String { sessionId }
    public let generationIndex: Int
    public let sessionId: String
    public let title: String?
    public let status: String
    public let turnCount: Int
    public let stepCount: Int
    public let rolledOverTo: String?
    public let rolloverReason: String?
    public let continuityBrief: String?
    public let createdAt: Int64
    public let updatedAt: Int64

    public init(
        generationIndex: Int,
        sessionId: String,
        title: String? = nil,
        status: String = "closed",
        turnCount: Int = 0,
        stepCount: Int = 0,
        rolledOverTo: String? = nil,
        rolloverReason: String? = nil,
        continuityBrief: String? = nil,
        createdAt: Int64 = 0,
        updatedAt: Int64 = 0
    ) {
        self.generationIndex = generationIndex
        self.sessionId = sessionId
        self.title = title
        self.status = status
        self.turnCount = turnCount
        self.stepCount = stepCount
        self.rolledOverTo = rolledOverTo
        self.rolloverReason = rolloverReason
        self.continuityBrief = continuityBrief
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case generationIndex, sessionId, title, status, turnCount, stepCount, rolledOverTo, rolloverReason, continuityBrief, createdAt, updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        generationIndex = try c.decodeIfPresent(Int.self, forKey: .generationIndex) ?? 1
        sessionId = try c.decode(String.self, forKey: .sessionId)
        title = try c.decodeIfPresent(String.self, forKey: .title)
        status = try c.decodeIfPresent(String.self, forKey: .status) ?? "closed"
        turnCount = try c.decodeIfPresent(Int.self, forKey: .turnCount) ?? 0
        stepCount = try c.decodeIfPresent(Int.self, forKey: .stepCount) ?? 0
        rolledOverTo = try c.decodeIfPresent(String.self, forKey: .rolledOverTo)
        rolloverReason = try c.decodeIfPresent(String.self, forKey: .rolloverReason)
        continuityBrief = try c.decodeIfPresent(String.self, forKey: .continuityBrief)
        createdAt = try c.decodeIfPresent(Int64.self, forKey: .createdAt) ?? 0
        updatedAt = try c.decodeIfPresent(Int64.self, forKey: .updatedAt) ?? 0
    }
}

public struct RolloverChainResponse: Codable, Sendable, Equatable {
    public let logicalLaneId: String
    public let currentSessionId: String
    public let latestSessionId: String
    public let rolloverCount: Int
    public let generations: [RolloverChainGeneration]

    public init(
        logicalLaneId: String,
        currentSessionId: String,
        latestSessionId: String,
        rolloverCount: Int = 0,
        generations: [RolloverChainGeneration] = []
    ) {
        self.logicalLaneId = logicalLaneId
        self.currentSessionId = currentSessionId
        self.latestSessionId = latestSessionId
        self.rolloverCount = rolloverCount
        self.generations = generations
    }
}

public struct SearchSnippetSpan: Sendable, Equatable {
    public let text: String
    public let isHighlighted: Bool

    public init(text: String, isHighlighted: Bool) {
        self.text = text
        self.isHighlighted = isHighlighted
    }
}

/// Parses FTS5 `<mark>...</mark>` highlight tags into clean spans (never exposing raw HTML tags in UI).
public enum SearchSnippetParser {
    public static func containsMarkTags(_ snippet: String) -> Bool {
        snippet.range(of: "<mark>", options: .caseInsensitive) != nil
            || snippet.range(of: "</mark>", options: .caseInsensitive) != nil
    }

    public static func parse(_ snippet: String) -> [SearchSnippetSpan] {
        guard !snippet.isEmpty else { return [] }
        var spans: [SearchSnippetSpan] = []
        var cursor = snippet.startIndex
        var isHighlighted = false

        while cursor < snippet.endIndex {
            let openRange = snippet.range(of: "<mark>", options: .caseInsensitive, range: cursor..<snippet.endIndex)
            let closeRange = snippet.range(of: "</mark>", options: .caseInsensitive, range: cursor..<snippet.endIndex)

            let nextTag: (range: Range<String.Index>, nextHighlight: Bool)?
            switch (openRange, closeRange) {
            case let (o?, c?):
                nextTag = o.lowerBound <= c.lowerBound ? (o, true) : (c, false)
            case let (o?, nil):
                nextTag = (o, true)
            case let (nil, c?):
                nextTag = (c, false)
            case (nil, nil):
                nextTag = nil
            }

            if let tag = nextTag {
                if cursor < tag.range.lowerBound {
                    let chunk = decodeBasicEntities(String(snippet[cursor..<tag.range.lowerBound]))
                    if !chunk.isEmpty {
                        spans.append(SearchSnippetSpan(text: chunk, isHighlighted: isHighlighted))
                    }
                }
                isHighlighted = tag.nextHighlight
                cursor = tag.range.upperBound
            } else {
                let tail = decodeBasicEntities(String(snippet[cursor..<snippet.endIndex]))
                if !tail.isEmpty {
                    spans.append(SearchSnippetSpan(text: tail, isHighlighted: isHighlighted))
                }
                break
            }
        }
        return spans
    }

    public static func plainText(_ snippet: String) -> String {
        parse(snippet).map(\.text).joined()
    }

    private static func decodeBasicEntities(_ input: String) -> String {
        input
            .replacingOccurrences(of: "&amp;", with: "&")
            .replacingOccurrences(of: "&lt;", with: "<")
            .replacingOccurrences(of: "&gt;", with: ">")
            .replacingOccurrences(of: "&quot;", with: "\"")
            .replacingOccurrences(of: "&#39;", with: "'")
    }
}

public struct SessionSearchHit: Codable, Sendable, Equatable, Identifiable {
    public var id: String {
        let seqPart = seq.map(String.init) ?? "n"
        let digest = Self.stableFNV1aHex("\(snippet)\u{0}\(content)")
        return "\(sessionId)-\(turnIndex)-\(role)-\(seqPart)-\(digest)"
    }
    public let sessionId: String
    public let botId: String
    public let sessionTitle: String?
    public let turnIndex: Int
    public let role: String
    public let snippet: String
    public let content: String
    public let seq: Int?

    public init(
        sessionId: String,
        botId: String,
        sessionTitle: String? = nil,
        turnIndex: Int,
        role: String,
        snippet: String,
        content: String,
        seq: Int? = nil
    ) {
        self.sessionId = sessionId
        self.botId = botId
        self.sessionTitle = sessionTitle
        self.turnIndex = turnIndex
        self.role = role
        self.snippet = snippet
        self.content = content
        self.seq = seq
    }

    private static func stableFNV1aHex(_ value: String) -> String {
        var hash: UInt64 = 14695981039346656037
        for byte in value.utf8 {
            hash ^= UInt64(byte)
            hash &*= 1099511628211
        }
        return String(hash, radix: 16)
    }
}

public struct SessionSearchResponse: Codable, Sendable, Equatable {
    public let hits: [SessionSearchHit]
}

// MARK: - Inbox ("Needs You") Models

public enum ApprovalRiskTier: String, Codable, Sendable, Equatable {
    case hardL2 = "hard_l2"
    case softL2 = "soft_l2"

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = (try? container.decode(String.self))?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() ?? ""
        self = ApprovalRiskTier(rawValue: raw) ?? .hardL2
    }
}

public enum ApprovalDecision: String, Codable, Sendable, Equatable, CaseIterable {
    case allowOnce = "allow_once"
    case allowSession = "allow_session"
    case reject = "reject"

    /// Legacy alias coerced to `.allowSession` for backward compatibility.
    public static let allowTree: ApprovalDecision = .allowSession

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = (try container.decode(String.self))
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        if raw == "allow_tree" {
            self = .allowSession
            return
        }
        guard let parsed = ApprovalDecision(rawValue: raw) else {
            throw DecodingError.dataCorruptedError(
                in: container,
                debugDescription: "Invalid ApprovalDecision value: \(raw)"
            )
        }
        self = parsed
    }
}

public struct ApprovalRequest: Codable, Sendable, Equatable, Identifiable {
    public var id: String { approvalId }
    public let approvalId: String
    public let sessionId: String
    public let botId: String?
    public let nodeId: String?
    public let sessionTitle: String?
    public let edgeKind: String?
    public let parentSessionId: String?
    public let toolName: String
    public let summary: String
    public let commandPreview: String?
    public let matchedRule: String?
    public let matchedSnippet: String?
    public let denyAllowSession: Bool?
    public let riskTier: ApprovalRiskTier?
    public let grantScopeHint: String?
    public let level: String
    public let source: String?
    public let createdAt: Int64
    public let expiresAt: Int64?

    public init(
        approvalId: String,
        sessionId: String,
        botId: String? = nil,
        nodeId: String? = nil,
        sessionTitle: String? = nil,
        edgeKind: String? = nil,
        parentSessionId: String? = nil,
        toolName: String,
        summary: String,
        commandPreview: String? = nil,
        matchedRule: String? = nil,
        matchedSnippet: String? = nil,
        denyAllowSession: Bool? = nil,
        riskTier: ApprovalRiskTier? = nil,
        grantScopeHint: String? = nil,
        level: String = "L2",
        source: String? = nil,
        createdAt: Int64,
        expiresAt: Int64? = nil
    ) {
        self.approvalId = approvalId
        self.sessionId = sessionId
        self.botId = botId
        self.nodeId = nodeId
        self.sessionTitle = sessionTitle
        self.edgeKind = edgeKind
        self.parentSessionId = parentSessionId
        self.toolName = toolName
        self.summary = summary
        self.commandPreview = commandPreview
        self.matchedRule = matchedRule
        self.matchedSnippet = matchedSnippet
        self.denyAllowSession = denyAllowSession
        self.riskTier = riskTier
        self.grantScopeHint = grantScopeHint
        self.level = level
        self.source = source
        self.createdAt = createdAt
        self.expiresAt = expiresAt
    }

    /// True when this confirmation is a non-cacheable Hub security redline (`denyAllowSession == true`
    /// or legacy `riskTier == .hardL2`), requiring single-use Owner confirmation (and Face ID when enabled).
    public var isNonCacheableRedline: Bool {
        denyAllowSession == true || riskTier == .hardL2
    }

    public var isHardL2: Bool {
        isNonCacheableRedline
    }

    public var isSidechat: Bool {
        edgeKind == "sidechat" && parentSessionId != nil
    }

    /// Server-provided expiration timestamp, falling back to NodeAgent's 300s (5 minute) default timeout.
    public var expiresAtMs: Int64 {
        expiresAt ?? (createdAt + 300_000)
    }
}

public struct DecisionOption: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let label: String
    public let description: String?
    public let recommended: Bool?

    public init(id: String, label: String, description: String? = nil, recommended: Bool? = nil) {
        self.id = id
        self.label = label
        self.description = description
        self.recommended = recommended
    }
}

public struct DecisionRequest: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let sessionId: String
    public let botId: String
    public let botName: String?
    public let sessionTitle: String?
    public let edgeKind: String?
    public let parentSessionId: String?
    public let title: String
    public let contextMd: String?
    public let question: String
    public let options: [DecisionOption]
    public let multiSelect: Bool
    public let allowCustomText: Bool
    public let status: String
    public let createdAt: Int64

    public init(
        id: String,
        sessionId: String,
        botId: String,
        botName: String? = nil,
        sessionTitle: String? = nil,
        edgeKind: String? = nil,
        parentSessionId: String? = nil,
        title: String,
        contextMd: String? = nil,
        question: String,
        options: [DecisionOption],
        multiSelect: Bool = false,
        allowCustomText: Bool = true,
        status: String = "pending",
        createdAt: Int64
    ) {
        self.id = id
        self.sessionId = sessionId
        self.botId = botId
        self.botName = botName
        self.sessionTitle = sessionTitle
        self.edgeKind = edgeKind
        self.parentSessionId = parentSessionId
        self.title = title
        self.contextMd = contextMd
        self.question = question
        self.options = options
        self.multiSelect = multiSelect
        self.allowCustomText = allowCustomText
        self.status = status
        self.createdAt = createdAt
    }

    public var isSidechat: Bool {
        edgeKind == "sidechat" && parentSessionId != nil
    }
}

public struct FailedJob: Codable, Sendable, Equatable, Identifiable {
    public var id: String { jobId }
    public let jobId: String
    public let runId: String
    public let sessionId: String
    public let botId: String
    public let nodeId: String
    public let cronJobId: String?
    public let sessionTitle: String?
    public let errorText: String?
    public let finishedAt: Int64?
    public let createdAt: Int64

    public init(
        jobId: String,
        runId: String,
        sessionId: String,
        botId: String,
        nodeId: String,
        cronJobId: String? = nil,
        sessionTitle: String? = nil,
        errorText: String? = nil,
        finishedAt: Int64? = nil,
        createdAt: Int64
    ) {
        self.jobId = jobId
        self.runId = runId
        self.sessionId = sessionId
        self.botId = botId
        self.nodeId = nodeId
        self.cronJobId = cronJobId
        self.sessionTitle = sessionTitle
        self.errorText = errorText
        self.finishedAt = finishedAt
        self.createdAt = createdAt
    }
}

public typealias BrowserTakeoverRecord = BrowserTakeover

public struct BrowserTakeover: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let sessionId: String
    public let botId: String?
    public let botName: String?
    public let sessionTitle: String?
    public let nodeId: String
    public let nodeName: String?
    public let profileId: String
    public let tabLabel: String?
    public let reason: String
    public let hintUrl: String?
    public let screenshotUrl: String?
    public let createdAt: Int64?

    public init(
        id: String,
        sessionId: String,
        botId: String? = nil,
        botName: String? = nil,
        sessionTitle: String? = nil,
        nodeId: String,
        nodeName: String? = nil,
        profileId: String,
        tabLabel: String? = nil,
        reason: String,
        hintUrl: String? = nil,
        screenshotUrl: String? = nil,
        createdAt: Int64? = nil
    ) {
        self.id = id
        self.sessionId = sessionId
        self.botId = botId
        self.botName = botName
        self.sessionTitle = sessionTitle
        self.nodeId = nodeId
        self.nodeName = nodeName
        self.profileId = profileId
        self.tabLabel = tabLabel
        self.reason = reason
        self.hintUrl = hintUrl
        self.screenshotUrl = screenshotUrl
        self.createdAt = createdAt
    }
}

public struct TerminalAttention: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let nodeId: String
    public let nodeName: String?
    public let terminalAddress: String
    public let terminalName: String?
    public let agentKind: String?
    public let state: String
    public let snippet: String?
    public let lastSeenAt: Int64

    public init(
        id: String,
        nodeId: String,
        nodeName: String? = nil,
        terminalAddress: String,
        terminalName: String? = nil,
        agentKind: String? = nil,
        state: String,
        snippet: String? = nil,
        lastSeenAt: Int64
    ) {
        self.id = id
        self.nodeId = nodeId
        self.nodeName = nodeName
        self.terminalAddress = terminalAddress
        self.terminalName = terminalName
        self.agentKind = agentKind
        self.state = state
        self.snippet = snippet
        self.lastSeenAt = lastSeenAt
    }
}

public struct SkillDraftSummary: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let kind: String
    public let sourceSession: String
    public let title: String
    public let contentMd: String
    public let status: String
    public let sourceKind: String?
    public let sourceBotName: String?
    public let anomalyId: String?
    public let createdAt: Int64

    public init(
        id: String,
        kind: String = "skill",
        sourceSession: String,
        title: String,
        contentMd: String,
        status: String = "proposed",
        sourceKind: String? = nil,
        sourceBotName: String? = nil,
        anomalyId: String? = nil,
        createdAt: Int64
    ) {
        self.id = id
        self.kind = kind
        self.sourceSession = sourceSession
        self.title = title
        self.contentMd = contentMd
        self.status = status
        self.sourceKind = sourceKind
        self.sourceBotName = sourceBotName
        self.anomalyId = anomalyId
        self.createdAt = createdAt
    }
}

public struct WorkstreamSummary: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let title: String
    public let status: String
    public let phase: String
    public let coordinatorBotId: String?
    public let briefMd: String
    public let closureSummary: String?
    public let tags: [String]
    public let activeSessionCount: Int
    public let totalSessionCount: Int
    public let activeWorktreeCount: Int
    public let docCount: Int
    public let createdAt: Int64
    public let updatedAt: Int64

    public init(
        id: String,
        title: String,
        status: String = "active",
        phase: String = "in_progress",
        coordinatorBotId: String? = nil,
        briefMd: String = "",
        closureSummary: String? = nil,
        tags: [String] = [],
        activeSessionCount: Int = 0,
        totalSessionCount: Int = 0,
        activeWorktreeCount: Int = 0,
        docCount: Int = 0,
        createdAt: Int64 = 0,
        updatedAt: Int64 = 0
    ) {
        self.id = id
        self.title = title
        self.status = status
        self.phase = phase
        self.coordinatorBotId = coordinatorBotId
        self.briefMd = briefMd
        self.closureSummary = closureSummary
        self.tags = tags
        self.activeSessionCount = activeSessionCount
        self.totalSessionCount = totalSessionCount
        self.activeWorktreeCount = activeWorktreeCount
        self.docCount = docCount
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case id, title, status, phase, coordinatorBotId, briefMd, closureSummary, tags
        case activeSessionCount, totalSessionCount, activeWorktreeCount, docCount, createdAt, updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = try c.decode(String.self, forKey: .title)
        status = try c.decodeIfPresent(String.self, forKey: .status) ?? "active"
        phase = try c.decodeIfPresent(String.self, forKey: .phase) ?? "in_progress"
        coordinatorBotId = try c.decodeIfPresent(String.self, forKey: .coordinatorBotId)
        briefMd = try c.decodeIfPresent(String.self, forKey: .briefMd) ?? ""
        closureSummary = try c.decodeIfPresent(String.self, forKey: .closureSummary)
        tags = try c.decodeIfPresent([String].self, forKey: .tags) ?? []
        activeSessionCount = try c.decodeIfPresent(Int.self, forKey: .activeSessionCount) ?? 0
        totalSessionCount = try c.decodeIfPresent(Int.self, forKey: .totalSessionCount) ?? 0
        activeWorktreeCount = try c.decodeIfPresent(Int.self, forKey: .activeWorktreeCount) ?? 0
        docCount = try c.decodeIfPresent(Int.self, forKey: .docCount) ?? 0
        createdAt = try c.decodeIfPresent(Int64.self, forKey: .createdAt) ?? 0
        updatedAt = try c.decodeIfPresent(Int64.self, forKey: .updatedAt) ?? 0
    }
}

public struct WorkstreamDocSummary: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let workstreamId: String
    public let slug: String
    public let title: String
    public let authorBotId: String?
    public let byteSize: Int
    public let updatedAt: Int64

    public var filename: String {
        slug.hasSuffix(".md") ? slug : "\(slug).md"
    }

    public init(
        id: String,
        workstreamId: String,
        slug: String,
        title: String,
        authorBotId: String? = nil,
        byteSize: Int = 0,
        updatedAt: Int64 = 0
    ) {
        self.id = id
        self.workstreamId = workstreamId
        self.slug = slug
        self.title = title
        self.authorBotId = authorBotId
        self.byteSize = byteSize
        self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case id, workstreamId, slug, title, authorBotId, byteSize, updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        slug = try c.decode(String.self, forKey: .slug)
        id = try c.decodeIfPresent(String.self, forKey: .id) ?? slug
        workstreamId = try c.decodeIfPresent(String.self, forKey: .workstreamId) ?? ""
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? slug
        authorBotId = try c.decodeIfPresent(String.self, forKey: .authorBotId)
        byteSize = try c.decodeIfPresent(Int.self, forKey: .byteSize) ?? 0
        updatedAt = try c.decodeIfPresent(Int64.self, forKey: .updatedAt) ?? 0
    }
}

public struct WorkstreamDoc: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let workstreamId: String
    public let slug: String
    public let title: String
    public let authorBotId: String?
    public let byteSize: Int
    public let updatedAt: Int64
    public let contentMd: String

    public var filename: String {
        slug.hasSuffix(".md") ? slug : "\(slug).md"
    }

    public init(
        id: String,
        workstreamId: String,
        slug: String,
        title: String,
        authorBotId: String? = nil,
        byteSize: Int? = nil,
        updatedAt: Int64 = 0,
        contentMd: String
    ) {
        self.id = id
        self.workstreamId = workstreamId
        self.slug = slug
        self.title = title
        self.authorBotId = authorBotId
        self.byteSize = byteSize ?? contentMd.utf8.count
        self.updatedAt = updatedAt
        self.contentMd = contentMd
    }

    enum CodingKeys: String, CodingKey {
        case id, workstreamId, slug, title, authorBotId, byteSize, updatedAt, contentMd
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        slug = try c.decode(String.self, forKey: .slug)
        id = try c.decodeIfPresent(String.self, forKey: .id) ?? slug
        workstreamId = try c.decodeIfPresent(String.self, forKey: .workstreamId) ?? ""
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? slug
        authorBotId = try c.decodeIfPresent(String.self, forKey: .authorBotId)
        contentMd = try c.decodeIfPresent(String.self, forKey: .contentMd) ?? ""
        byteSize = try c.decodeIfPresent(Int.self, forKey: .byteSize) ?? contentMd.utf8.count
        updatedAt = try c.decodeIfPresent(Int64.self, forKey: .updatedAt) ?? 0
    }
}

public struct WorkstreamDocResponse: Codable, Sendable, Equatable {
    public let doc: WorkstreamDoc
}

public struct WorkstreamDetail: Codable, Sendable, Equatable {
    public let workstream: WorkstreamSummary
    public let docs: [WorkstreamDocSummary]
    public let sessions: [SessionSummary]

    public init(
        workstream: WorkstreamSummary,
        docs: [WorkstreamDocSummary] = [],
        sessions: [SessionSummary] = []
    ) {
        self.workstream = workstream
        self.docs = docs
        self.sessions = sessions
    }

    enum CodingKeys: String, CodingKey {
        case workstream, docs, sessions
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        workstream = try c.decode(WorkstreamSummary.self, forKey: .workstream)
        docs = try c.decodeIfPresent([WorkstreamDocSummary].self, forKey: .docs) ?? []
        sessions = try c.decodeIfPresent([SessionSummary].self, forKey: .sessions) ?? []
    }
}

public struct ArchiveLeakGuardSummary: Codable, Sendable, Equatable {
    public let hasRisks: Bool
    public let pendingWakeupsCount: Int
    public let pendingDecisionsCount: Int
    public let activeDelegationsCount: Int
    public let pendingApprovalsCount: Int

    public init(
        hasRisks: Bool = false,
        pendingWakeupsCount: Int = 0,
        pendingDecisionsCount: Int = 0,
        activeDelegationsCount: Int = 0,
        pendingApprovalsCount: Int = 0
    ) {
        self.hasRisks = hasRisks
        self.pendingWakeupsCount = pendingWakeupsCount
        self.pendingDecisionsCount = pendingDecisionsCount
        self.activeDelegationsCount = activeDelegationsCount
        self.pendingApprovalsCount = pendingApprovalsCount
    }

    enum CodingKeys: String, CodingKey {
        case hasRisks, pendingWakeupsCount, pendingDecisionsCount, activeDelegationsCount, pendingApprovalsCount
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        hasRisks = try c.decodeIfPresent(Bool.self, forKey: .hasRisks) ?? false
        pendingWakeupsCount = try c.decodeIfPresent(Int.self, forKey: .pendingWakeupsCount) ?? 0
        pendingDecisionsCount = try c.decodeIfPresent(Int.self, forKey: .pendingDecisionsCount) ?? 0
        activeDelegationsCount = try c.decodeIfPresent(Int.self, forKey: .activeDelegationsCount) ?? 0
        pendingApprovalsCount = try c.decodeIfPresent(Int.self, forKey: .pendingApprovalsCount) ?? 0
    }
}

public struct ProviderModelOption: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let label: String
    public let contextWindowTokens: Int?
    public let supportedEfforts: [String]?
    public let supportsEffort: Bool?

    public init(
        id: String,
        label: String,
        contextWindowTokens: Int? = nil,
        supportedEfforts: [String]? = nil,
        supportsEffort: Bool? = nil
    ) {
        self.id = id
        self.label = label
        self.contextWindowTokens = contextWindowTokens
        self.supportedEfforts = supportedEfforts
        self.supportsEffort = supportsEffort
    }

    enum CodingKeys: String, CodingKey {
        case id, label, contextWindowTokens, supportedEfforts, supportsEffort
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        label = try c.decodeIfPresent(String.self, forKey: .label) ?? id
        contextWindowTokens = try c.decodeIfPresent(Int.self, forKey: .contextWindowTokens)
        supportedEfforts = try c.decodeIfPresent([String].self, forKey: .supportedEfforts)
        supportsEffort = try c.decodeIfPresent(Bool.self, forKey: .supportsEffort)
    }
}

public struct ProviderCatalogEntry: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let label: String
    public let defaultModel: String
    public let models: [ProviderModelOption]
    public let availableOnNodes: [String]
    public let availableEfforts: [String]?
    public let supportsEffort: Bool?

    public init(
        id: String,
        label: String,
        defaultModel: String,
        models: [ProviderModelOption],
        availableOnNodes: [String] = [],
        availableEfforts: [String]? = nil,
        supportsEffort: Bool? = nil
    ) {
        self.id = id
        self.label = label
        self.defaultModel = defaultModel
        self.models = models
        self.availableOnNodes = availableOnNodes
        self.availableEfforts = availableEfforts
        self.supportsEffort = supportsEffort
    }

    enum CodingKeys: String, CodingKey {
        case id, label, defaultModel, models, availableOnNodes, availableEfforts, supportsEffort
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        label = try c.decodeIfPresent(String.self, forKey: .label) ?? id
        defaultModel = try c.decodeIfPresent(String.self, forKey: .defaultModel) ?? ""
        models = try c.decodeIfPresent([ProviderModelOption].self, forKey: .models) ?? []
        availableOnNodes = try c.decodeIfPresent([String].self, forKey: .availableOnNodes) ?? []
        availableEfforts = try c.decodeIfPresent([String].self, forKey: .availableEfforts)
        supportsEffort = try c.decodeIfPresent(Bool.self, forKey: .supportsEffort)
    }
}

public struct ProviderModelsResponse: Codable, Sendable, Equatable {
    public let providers: [ProviderCatalogEntry]
}

public struct CronJobRecord: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let scheduleMode: String // recurring | once
    public let cronExpr: String
    public let timezone: String?
    public let runAt: Int64?
    public let autoDelete: Bool
    public let firedAt: Int64?
    public let kind: String // turn | compaction | webhook_ping
    public let botId: String?
    public let sessionId: String?
    public let prompt: String?
    public var enabled: Bool
    public var lastRunAt: Int64?
    public let createdAt: Int64

    public init(
        id: String,
        name: String,
        scheduleMode: String = "recurring",
        cronExpr: String = "",
        timezone: String? = nil,
        runAt: Int64? = nil,
        autoDelete: Bool = false,
        firedAt: Int64? = nil,
        kind: String = "turn",
        botId: String? = nil,
        sessionId: String? = nil,
        prompt: String? = nil,
        enabled: Bool = true,
        lastRunAt: Int64? = nil,
        createdAt: Int64 = 0
    ) {
        self.id = id
        self.name = name
        self.scheduleMode = scheduleMode
        self.cronExpr = cronExpr
        self.timezone = timezone
        self.runAt = runAt
        self.autoDelete = autoDelete
        self.firedAt = firedAt
        self.kind = kind
        self.botId = botId
        self.sessionId = sessionId
        self.prompt = prompt
        self.enabled = enabled
        self.lastRunAt = lastRunAt
        self.createdAt = createdAt
    }

    enum CodingKeys: String, CodingKey {
        case id, name, scheduleMode, cronExpr, timezone, runAt, autoDelete, firedAt, kind, botId, sessionId, prompt, enabled, lastRunAt, createdAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        scheduleMode = try c.decodeIfPresent(String.self, forKey: .scheduleMode) ?? "recurring"
        cronExpr = try c.decodeIfPresent(String.self, forKey: .cronExpr) ?? ""
        timezone = try c.decodeIfPresent(String.self, forKey: .timezone)
        runAt = try c.decodeIfPresent(Int64.self, forKey: .runAt)
        autoDelete = try c.decodeIfPresent(Bool.self, forKey: .autoDelete) ?? false
        firedAt = try c.decodeIfPresent(Int64.self, forKey: .firedAt)
        kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? "turn"
        botId = try c.decodeIfPresent(String.self, forKey: .botId)
        sessionId = try c.decodeIfPresent(String.self, forKey: .sessionId)
        prompt = try c.decodeIfPresent(String.self, forKey: .prompt)
        enabled = try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? true
        lastRunAt = try c.decodeIfPresent(Int64.self, forKey: .lastRunAt)
        createdAt = try c.decodeIfPresent(Int64.self, forKey: .createdAt) ?? 0
    }
}

public struct CronJobsResponse: Codable, Sendable, Equatable {
    public let jobs: [CronJobRecord]
}

public struct CreateCronJobInput: Codable, Sendable, Equatable {
    public let name: String
    public let scheduleMode: String // "once" | "recurring"
    public let cronExpr: String
    public let timezone: String?
    public let runAt: Int64?
    public let delaySeconds: Int?
    public let autoDelete: Bool?
    public let kind: String
    public let botId: String?
    public let sessionId: String?
    public let prompt: String?
    public let enabled: Bool

    public init(
        name: String,
        scheduleMode: String,
        cronExpr: String = "",
        timezone: String? = nil,
        runAt: Int64? = nil,
        delaySeconds: Int? = nil,
        autoDelete: Bool? = nil,
        kind: String = "turn",
        botId: String? = nil,
        sessionId: String? = nil,
        prompt: String? = nil,
        enabled: Bool = true
    ) {
        self.name = name
        self.scheduleMode = scheduleMode
        self.cronExpr = cronExpr
        self.timezone = timezone
        self.runAt = runAt
        self.delaySeconds = delaySeconds
        self.autoDelete = autoDelete
        self.kind = kind
        self.botId = botId
        self.sessionId = sessionId
        self.prompt = prompt
        self.enabled = enabled
    }
}

public struct UpdateCronJobInput: Codable, Sendable, Equatable {
    public let name: String?
    public let enabled: Bool?
    public let cronExpr: String?
    public let timezone: String?
    public let runAt: Int64?
    public let prompt: String?

    public init(
        name: String? = nil,
        enabled: Bool? = nil,
        cronExpr: String? = nil,
        timezone: String? = nil,
        runAt: Int64? = nil,
        prompt: String? = nil
    ) {
        self.name = name
        self.enabled = enabled
        self.cronExpr = cronExpr
        self.timezone = timezone
        self.runAt = runAt
        self.prompt = prompt
    }
}

public struct CronJobMutationResponse: Codable, Sendable, Equatable {
    public let job: CronJobRecord
}

public struct DevicesListResponse: Codable, Sendable, Equatable {
    public let devices: [ClientDeviceRecord]
}

public struct InboxPayload: Codable, Sendable, Equatable {
    public let generatedAt: Int64
    public let pendingApprovals: [ApprovalRequest]
    public let pendingDecisions: [DecisionRequest]
    public let pendingDrafts: [SkillDraftSummary]
    public let pendingTakeovers: [BrowserTakeover]
    public let pendingTerminalAttention: [TerminalAttention]
    public let offlineNodes: [NodeSummary]
    public let failedJobs: [FailedJob]
    public let serverActionableCount: Int?
    public let totalCount: Int

    public static let empty = InboxPayload(
        generatedAt: 0,
        pendingApprovals: [],
        pendingDecisions: [],
        pendingDrafts: [],
        pendingTakeovers: [],
        pendingTerminalAttention: [],
        offlineNodes: [],
        failedJobs: [],
        totalCount: 0
    )

    public var actionableCount: Int {
        if let serverActionableCount {
            return serverActionableCount
        }
        return pendingApprovals.count
            + pendingDecisions.count
            + pendingDrafts.count
            + pendingTakeovers.count
            + pendingTerminalAttention.count
            + failedJobs.count
    }

    public var visibleItemCount: Int {
        pendingApprovals.count
            + pendingDecisions.count
            + failedJobs.count
            + pendingDrafts.count
            + offlineNodes.count
            + pendingTakeovers.count
            + pendingTerminalAttention.count
    }

    public init(
        generatedAt: Int64,
        pendingApprovals: [ApprovalRequest],
        pendingDecisions: [DecisionRequest],
        pendingDrafts: [SkillDraftSummary] = [],
        pendingTakeovers: [BrowserTakeover],
        pendingTerminalAttention: [TerminalAttention],
        offlineNodes: [NodeSummary] = [],
        failedJobs: [FailedJob],
        actionableCount: Int? = nil,
        totalCount: Int? = nil
    ) {
        self.generatedAt = generatedAt
        self.pendingApprovals = pendingApprovals
        self.pendingDecisions = pendingDecisions
        self.pendingDrafts = pendingDrafts
        self.pendingTakeovers = pendingTakeovers
        self.pendingTerminalAttention = pendingTerminalAttention
        self.offlineNodes = offlineNodes
        self.failedJobs = failedJobs
        self.serverActionableCount = actionableCount
        self.totalCount = totalCount ?? (
            pendingApprovals.count
                + pendingDecisions.count
                + pendingDrafts.count
                + pendingTakeovers.count
                + pendingTerminalAttention.count
                + offlineNodes.count
                + failedJobs.count
        )
    }

    enum CodingKeys: String, CodingKey {
        case generatedAt, pendingApprovals, pendingDecisions, pendingDrafts, pendingTakeovers, pendingTerminalAttention, offlineNodes, failedJobs, totalCount
        case serverActionableCount = "actionableCount"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        generatedAt = try c.decodeIfPresent(Int64.self, forKey: .generatedAt) ?? 0
        pendingApprovals = try c.decodeIfPresent([ApprovalRequest].self, forKey: .pendingApprovals) ?? []
        pendingDecisions = try c.decodeIfPresent([DecisionRequest].self, forKey: .pendingDecisions) ?? []
        pendingDrafts = try c.decodeIfPresent([SkillDraftSummary].self, forKey: .pendingDrafts) ?? []
        pendingTakeovers = try c.decodeIfPresent([BrowserTakeover].self, forKey: .pendingTakeovers) ?? []
        pendingTerminalAttention = try c.decodeIfPresent([TerminalAttention].self, forKey: .pendingTerminalAttention) ?? []
        offlineNodes = try c.decodeIfPresent([NodeSummary].self, forKey: .offlineNodes) ?? []
        failedJobs = try c.decodeIfPresent([FailedJob].self, forKey: .failedJobs) ?? []
        serverActionableCount = try c.decodeIfPresent(Int.self, forKey: .serverActionableCount)
        totalCount = try c.decodeIfPresent(Int.self, forKey: .totalCount) ?? (
            pendingApprovals.count + pendingDecisions.count + pendingDrafts.count + pendingTakeovers.count + pendingTerminalAttention.count + offlineNodes.count + failedJobs.count
        )
    }
}

// MARK: - Bootstrap & Delta Sync Responses

public struct HubBootstrapMetadata: Sendable, Equatable {
    public let hubName: String?
    public let profileName: String?
    public let hubInstanceId: String?
    public let hubFingerprint: String?

    public init(
        hubName: String? = nil,
        profileName: String? = nil,
        hubInstanceId: String? = nil,
        hubFingerprint: String? = nil
    ) {
        self.hubName = hubName
        self.profileName = profileName
        self.hubInstanceId = hubInstanceId
        self.hubFingerprint = hubFingerprint
    }
}

public struct MobileBootstrapResponse: Codable, Sendable, Equatable {
    public let authenticated: Bool
    public let hubName: String?
    public let profileName: String?
    public let hubInstanceId: String?
    public let hubFingerprint: String?
    public let latestSyncSeq: Int
    public let networkBoundary: NetworkBoundary?
    public let nodes: [NodeSummary]
    public let bots: [BotSummary]
    public let sessions: [SessionSummary]
    public let projects: [ProjectSummary]
    public let workstreams: [WorkstreamSummary]
    public let inbox: InboxPayload

    enum CodingKeys: String, CodingKey {
        case authenticated, hubName, profileName, hubInstanceId, hubFingerprint, latestSyncSeq, networkBoundary, nodes, bots, sessions, projects, workstreams, inbox
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        authenticated = try c.decodeIfPresent(Bool.self, forKey: .authenticated) ?? true
        hubName = try c.decodeIfPresent(String.self, forKey: .hubName)
        profileName = try c.decodeIfPresent(String.self, forKey: .profileName)
        hubInstanceId = try c.decodeIfPresent(String.self, forKey: .hubInstanceId)
        hubFingerprint = try c.decodeIfPresent(String.self, forKey: .hubFingerprint)
        latestSyncSeq = try c.decodeIfPresent(Int.self, forKey: .latestSyncSeq) ?? 0
        networkBoundary = try c.decodeIfPresent(NetworkBoundary.self, forKey: .networkBoundary)
        nodes = try c.decodeIfPresent([NodeSummary].self, forKey: .nodes) ?? []
        bots = try c.decodeIfPresent([BotSummary].self, forKey: .bots) ?? []
        sessions = try c.decodeIfPresent([SessionSummary].self, forKey: .sessions) ?? []
        projects = try c.decodeIfPresent([ProjectSummary].self, forKey: .projects) ?? []
        workstreams = try c.decodeIfPresent([WorkstreamSummary].self, forKey: .workstreams) ?? []
        inbox = try c.decodeIfPresent(InboxPayload.self, forKey: .inbox) ?? .empty
    }
}

public struct CronPreviewResponse: Codable, Sendable, Equatable {
    public let valid: Bool
    public let expr: String?
    public let timezone: String?
    public let nextRuns: [Int64]
    public let error: String?

    enum CodingKeys: String, CodingKey {
        case valid, expr, timezone, nextRuns, error
    }

    public init(valid: Bool, expr: String? = nil, timezone: String? = nil, nextRuns: [Int64] = [], error: String? = nil) {
        self.valid = valid
        self.expr = expr
        self.timezone = timezone
        self.nextRuns = nextRuns
        self.error = error
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        valid = try c.decodeIfPresent(Bool.self, forKey: .valid) ?? false
        expr = try c.decodeIfPresent(String.self, forKey: .expr)
        timezone = try c.decodeIfPresent(String.self, forKey: .timezone)
        nextRuns = try c.decodeIfPresent([Int64].self, forKey: .nextRuns) ?? []
        error = try c.decodeIfPresent(String.self, forKey: .error)
    }
}

public struct CronRunHistoryItem: Codable, Sendable, Equatable, Identifiable {
    public var id: String { jobId }
    public let jobId: String
    public let runId: String
    public let sessionId: String
    public let state: String
    public let createdAt: Int64
    public let startedAt: Int64?
    public let finishedAt: Int64?
    public let durationMs: Int?
    public let errorText: String?

    public init(
        jobId: String,
        runId: String,
        sessionId: String,
        state: String,
        createdAt: Int64,
        startedAt: Int64? = nil,
        finishedAt: Int64? = nil,
        durationMs: Int? = nil,
        errorText: String? = nil
    ) {
        self.jobId = jobId
        self.runId = runId
        self.sessionId = sessionId
        self.state = state
        self.createdAt = createdAt
        self.startedAt = startedAt
        self.finishedAt = finishedAt
        self.durationMs = durationMs
        self.errorText = errorText
    }
}

public struct CronRunsResponse: Codable, Sendable, Equatable {
    public let cronJobId: String
    public let runs: [CronRunHistoryItem]
}

public struct RotateDeviceTokenResponse: Codable, Sendable, Equatable {
    public let device: ClientDeviceRecord
    public let deviceToken: String
}

public struct SessionForkResponse: Codable, Sendable, Equatable {
    public let session: SessionSummary
    public let strategy: String?
    public let copiedTurns: Int?
    public let copiedCheckpoints: Int?
}

public struct SyncDeleteEntry: Codable, Sendable, Equatable {
    public let entityType: String
    public let entityId: String
}

public struct SyncUpserts: Codable, Sendable, Equatable {
    public let bots: [BotSummary]
    public let nodes: [NodeSummary]
    public let sessions: [SessionSummary]
    public let workstreams: [WorkstreamSummary]

    public static let empty = SyncUpserts(bots: [], nodes: [], sessions: [], workstreams: [])

    public init(
        bots: [BotSummary],
        nodes: [NodeSummary],
        sessions: [SessionSummary],
        workstreams: [WorkstreamSummary] = []
    ) {
        self.bots = bots
        self.nodes = nodes
        self.sessions = sessions
        self.workstreams = workstreams
    }

    enum CodingKeys: String, CodingKey {
        case bots, nodes, sessions, workstreams
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        bots = try c.decodeIfPresent([BotSummary].self, forKey: .bots) ?? []
        nodes = try c.decodeIfPresent([NodeSummary].self, forKey: .nodes) ?? []
        sessions = try c.decodeIfPresent([SessionSummary].self, forKey: .sessions) ?? []
        workstreams = try c.decodeIfPresent([WorkstreamSummary].self, forKey: .workstreams) ?? []
    }
}

public struct SyncDeltaResponse: Codable, Sendable, Equatable {
    public let reset: Bool
    public let latestSyncSeq: Int
    public let hasMore: Bool?
    public let upserts: SyncUpserts?
    public let deletes: [SyncDeleteEntry]?
    public let inbox: InboxPayload?
}

// MARK: - Artifact Upload & Turn Receipts

public struct ArtifactMeta: Codable, Sendable, Equatable {
    public let id: String
    public let mimeType: String
    public let byteSize: Int
    public let sha256: String
    public let sessionId: String?
    public let createdAt: Int64
}

public struct ArtifactUploadResponse: Codable, Sendable, Equatable {
    public let artifact: ArtifactMeta
    public let token: String
    public let downloadUrl: String
}

public struct SubmitTurnResponse: Codable, Sendable, Equatable {
    public let deduplicated: Bool
    public let sessionId: String
    public let rolledOverFrom: String?
    public let runId: String
    public let jobId: String
    public let turnIndex: Int
    public let generation: Int
}

public struct CreateSessionResponse: Codable, Sendable, Equatable {
    public let session: SessionSummary
}

// MARK: - Universal File Preview & Workspace Tree Contracts

public enum FilePreviewKind: String, Codable, Sendable, Equatable, CaseIterable {
    case markdown
    case text
    case image
    case pdf
    case video
    case audio
    case binary

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = (try? container.decode(String.self))?.lowercased() ?? ""
        self = FilePreviewKind(rawValue: raw) ?? .binary
    }
}

public struct FilePreviewResponse: Codable, Sendable, Equatable {
    public let nodeId: String
    public let path: String
    public let name: String
    public let ext: String
    public let kind: FilePreviewKind
    public let mimeType: String
    public let language: String?
    public let size: Int
    public let mtimeMs: Int64?
    public let truncated: Bool
    public let tooLarge: Bool
    public let maxBytes: Int
    public let lineCount: Int?
    public let content: String?
    public let rawUrl: String?
    public let streamUrl: String?
    public let streamable: Bool

    public init(
        nodeId: String,
        path: String,
        name: String,
        ext: String = "",
        kind: FilePreviewKind,
        mimeType: String = "application/octet-stream",
        language: String? = nil,
        size: Int = 0,
        mtimeMs: Int64? = nil,
        truncated: Bool = false,
        tooLarge: Bool = false,
        maxBytes: Int = 0,
        lineCount: Int? = nil,
        content: String? = nil,
        rawUrl: String? = nil,
        streamUrl: String? = nil,
        streamable: Bool = false
    ) {
        self.nodeId = nodeId
        self.path = path
        self.name = name
        self.ext = ext
        self.kind = kind
        self.mimeType = mimeType
        self.language = language
        self.size = size
        self.mtimeMs = mtimeMs
        self.truncated = truncated
        self.tooLarge = tooLarge
        self.maxBytes = maxBytes
        self.lineCount = lineCount
        self.content = content
        self.rawUrl = rawUrl
        self.streamUrl = streamUrl
        self.streamable = streamable
    }

    enum CodingKeys: String, CodingKey {
        case nodeId, path, name, ext, kind, mimeType, language, size, mtimeMs
        case truncated, tooLarge, maxBytes, lineCount, content, rawUrl, streamUrl, streamable
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        nodeId = try c.decodeIfPresent(String.self, forKey: .nodeId) ?? ""
        path = try c.decode(String.self, forKey: .path)
        name = try c.decodeIfPresent(String.self, forKey: .name)
            ?? (path as NSString).lastPathComponent
        ext = try c.decodeIfPresent(String.self, forKey: .ext) ?? ""
        kind = try c.decodeIfPresent(FilePreviewKind.self, forKey: .kind) ?? .binary
        mimeType = try c.decodeIfPresent(String.self, forKey: .mimeType) ?? "application/octet-stream"
        language = try c.decodeIfPresent(String.self, forKey: .language)
        size = c.decodeResilientIntIfPresent(forKey: .size) ?? 0
        mtimeMs = c.decodeResilientInt64IfPresent(forKey: .mtimeMs)
        truncated = try c.decodeIfPresent(Bool.self, forKey: .truncated) ?? false
        tooLarge = try c.decodeIfPresent(Bool.self, forKey: .tooLarge) ?? false
        maxBytes = c.decodeResilientIntIfPresent(forKey: .maxBytes) ?? 0
        lineCount = c.decodeResilientIntIfPresent(forKey: .lineCount)
        content = try c.decodeIfPresent(String.self, forKey: .content)
        rawUrl = try c.decodeIfPresent(String.self, forKey: .rawUrl)
        streamUrl = try c.decodeIfPresent(String.self, forKey: .streamUrl)
        streamable = try c.decodeIfPresent(Bool.self, forKey: .streamable) ?? false
    }

    /// Best-effort lowercase media file extension (without leading dot) for AVPlayer temp files and UI format badges.
    public var mediaFileExtension: String {
        let normalizedExt = ext
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "."))
            .lowercased()
        let knownMediaExts: Set<String> = [
            "mp4", "m4v", "webm", "mov", "mkv", "avi",
            "mp3", "wav", "m4a", "ogg", "aac", "flac",
        ]
        if knownMediaExts.contains(normalizedExt) {
            return normalizedExt
        }
        if normalizedExt.isEmpty {
            let pathExt = (path as NSString).pathExtension.lowercased()
            if knownMediaExts.contains(pathExt) {
                return pathExt
            }
        }
        let baseMime = mimeType
            .split(separator: ";", maxSplits: 1)
            .first
            .map { String($0).trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
            ?? ""
        switch baseMime {
        case "video/mp4": return "mp4"
        case "video/x-m4v": return "m4v"
        case "video/webm": return "webm"
        case "video/quicktime": return "mov"
        case "video/x-matroska": return "mkv"
        case "video/x-msvideo", "video/avi": return "avi"
        case "audio/mpeg", "audio/mp3": return "mp3"
        case "audio/wav", "audio/x-wav", "audio/wave": return "wav"
        case "audio/mp4", "audio/x-m4a", "audio/m4a": return "m4a"
        case "audio/ogg", "application/ogg": return "ogg"
        case "audio/aac", "audio/x-aac": return "aac"
        case "audio/flac", "audio/x-flac": return "flac"
        default:
            break
        }
        if !normalizedExt.isEmpty,
           normalizedExt.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber) }) {
            return normalizedExt
        }
        return kind == .audio ? "mp3" : "mp4"
    }

    /// Parses total byte length from an HTTP `Content-Range` header (`bytes <start>-<end>/<total>` or `bytes */<total>`).
    public static func parseContentRangeTotalBytes(_ headerValue: String?) -> Int? {
        guard let raw = headerValue?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        guard let slashIdx = raw.lastIndex(of: "/") else { return nil }
        let prefix = raw[..<slashIdx].trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard prefix.hasPrefix("bytes ") else { return nil }
        let totalStr = raw[raw.index(after: slashIdx)...].trimmingCharacters(in: .whitespacesAndNewlines)
        guard !totalStr.isEmpty, totalStr != "*", let total = Int(totalStr), total >= 0 else {
            return nil
        }
        return total
    }
}

public struct FilePreviewTarget: Sendable, Equatable, Hashable {
    public let sessionId: String?
    public let nodeId: String?
    public let cwd: String?

    public init(sessionId: String? = nil, nodeId: String? = nil, cwd: String? = nil) {
        self.sessionId = sessionId?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        self.nodeId = nodeId?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        self.cwd = cwd?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
    }

    public var isResolvable: Bool {
        sessionId != nil || nodeId != nil
    }
}

public struct FilePreviewOpenExternalResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let opened: Bool
    public let path: String
    public let app: String
    public let command: String?
    public let reason: String?
    public let message: String?

    public init(
        ok: Bool,
        opened: Bool,
        path: String,
        app: String,
        command: String? = nil,
        reason: String? = nil,
        message: String? = nil
    ) {
        self.ok = ok
        self.opened = opened
        self.path = path
        self.app = app
        self.command = command
        self.reason = reason
        self.message = message
    }

    enum CodingKeys: String, CodingKey {
        case ok, opened, path, app, command, reason, message
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? false
        opened = try c.decodeIfPresent(Bool.self, forKey: .opened) ?? false
        path = try c.decodeIfPresent(String.self, forKey: .path) ?? ""
        app = try c.decodeIfPresent(String.self, forKey: .app) ?? "default"
        command = try c.decodeIfPresent(String.self, forKey: .command)
        reason = try c.decodeIfPresent(String.self, forKey: .reason)
        message = try c.decodeIfPresent(String.self, forKey: .message)
    }
}

public enum FilePreviewErrorCode: String, Sendable, Equatable {
    case nodeOffline = "NODE_OFFLINE"
    case fileNotFound = "FILE_NOT_FOUND"
    case sessionNotFound = "SESSION_NOT_FOUND"
    case nodeNotFound = "NODE_NOT_FOUND"
    case pathOutsideAllowedRoots = "PATH_OUTSIDE_ALLOWED_ROOTS"
    case sensitiveFileBlocked = "SENSITIVE_FILE_BLOCKED"
    case fileTooLarge = "FILE_TOO_LARGE"
    case notAFile = "NOT_A_FILE"
    case missingPath = "MISSING_PATH"
    case invalidPath = "INVALID_PATH"
    case missingCwd = "MISSING_CWD"
    case missingTarget = "MISSING_TARGET"
    case unknown = "UNKNOWN"
}

public struct FilePreviewError: Error, Sendable, Equatable, LocalizedError {
    public let code: FilePreviewErrorCode
    public let status: Int?
    public let message: String

    public init(code: FilePreviewErrorCode, status: Int? = nil, message: String) {
        self.code = code
        self.status = status
        self.message = message
    }

    public var errorDescription: String? {
        message
    }

    public static func fromHttpResponse(status: Int, body: String) -> FilePreviewError {
        struct HubErrBody: Decodable {
            let error: String?
            let message: String?
        }
        var rawCode: String? = nil
        var rawMessage: String? = nil
        if let data = body.data(using: .utf8),
           let decoded = try? JSONDecoder().decode(HubErrBody.self, from: data) {
            rawCode = decoded.error
            rawMessage = decoded.message
        }
        let msg = (rawMessage?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty)
            ?? (body.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty)
            ?? "HTTP \(status)"

        if let rawCode, let matched = FilePreviewErrorCode(rawValue: rawCode.uppercased()) {
            return FilePreviewError(code: matched, status: status, message: msg)
        }
        let fallbackCode: FilePreviewErrorCode = switch status {
        case 503: .nodeOffline
        case 413: .fileTooLarge
        case 404: .fileNotFound
        case 403: .pathOutsideAllowedRoots
        case 400: .invalidPath
        default: .unknown
        }
        return FilePreviewError(code: fallbackCode, status: status, message: msg)
    }
}

public enum WorkspaceTreeEntryKind: String, Codable, Sendable, Equatable {
    case dir
    case file

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = (try? container.decode(String.self))?.lowercased() ?? ""
        self = WorkspaceTreeEntryKind(rawValue: raw) ?? .file
    }
}

public struct WorkspaceTreeEntry: Codable, Sendable, Equatable, Identifiable {
    public var id: String { path }
    public let name: String
    public let path: String
    public let kind: WorkspaceTreeEntryKind
    public let size: Int?

    public init(name: String, path: String, kind: WorkspaceTreeEntryKind, size: Int? = nil) {
        self.name = name
        self.path = path
        self.kind = kind
        self.size = size
    }

    enum CodingKeys: String, CodingKey {
        case name, path, kind, size
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decode(String.self, forKey: .name)
        path = try c.decode(String.self, forKey: .path)
        kind = try c.decodeIfPresent(WorkspaceTreeEntryKind.self, forKey: .kind) ?? .file
        size = c.decodeResilientIntIfPresent(forKey: .size)
    }
}

public struct WorkspaceTreeResponse: Codable, Sendable, Equatable {
    public let relPath: String
    public let entries: [WorkspaceTreeEntry]
    public let truncated: Bool

    public init(relPath: String = "", entries: [WorkspaceTreeEntry] = [], truncated: Bool = false) {
        self.relPath = relPath
        self.entries = entries
        self.truncated = truncated
    }

    enum CodingKeys: String, CodingKey {
        case relPath, entries, truncated
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        relPath = try c.decodeIfPresent(String.self, forKey: .relPath) ?? ""
        entries = try c.decodeIfPresent([WorkspaceTreeEntry].self, forKey: .entries) ?? []
        truncated = try c.decodeIfPresent(Bool.self, forKey: .truncated) ?? false
    }
}

private extension KeyedDecodingContainer {
    /// Decodes an optional Int64 while tolerating finite floating-point numbers (such as Node.js `fs.statSync().mtimeMs`).
    func decodeResilientInt64IfPresent(forKey key: Key) -> Int64? {
        if let value = try? decodeIfPresent(Int64.self, forKey: key) {
            return value
        }
        if let d = try? decodeIfPresent(Double.self, forKey: key), d.isFinite {
            let rounded = d.rounded()
            if rounded >= Double(Int64.min) && rounded < Double(Int64.max) {
                return Int64(rounded)
            }
        }
        return nil
    }

    /// Decodes an optional Int while tolerating finite floating-point numbers from JSON backends.
    func decodeResilientIntIfPresent(forKey key: Key) -> Int? {
        if let value = try? decodeIfPresent(Int.self, forKey: key) {
            return value
        }
        if let d = try? decodeIfPresent(Double.self, forKey: key), d.isFinite {
            let rounded = d.rounded()
            if rounded >= Double(Int.min) && rounded < Double(Int.max) {
                return Int(rounded)
            }
        }
        return nil
    }
}

private extension String {
    var nilIfEmpty: String? {
        isEmpty ? nil : self
    }
}
