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
        if case .number(let n) = self { return Int(n) }
        return nil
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
    public let status: String
    public let pairedAt: Int64
    public let lastSeenAt: Int64?
    public let revokedAt: Int64?
}

public struct PairDeviceResponse: Codable, Sendable, Equatable {
    public let device: ClientDeviceRecord
    public let deviceToken: String
    public let hubFingerprint: String?
    public let latestSyncSeq: Int
}

public enum DevicePushProvider: String, Codable, Sendable, CaseIterable {
    case bark
    case webhook
    case apns
}

public enum MobilePushEventKind: String, Codable, Sendable, CaseIterable, Identifiable {
    case turnCompleted = "turn_completed"
    case turnFailed = "turn_failed"
    case approvalReq = "approval_req"
    case decisionRequested = "decision_requested"

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .turnCompleted: return "Turn Completed"
        case .turnFailed: return "Turn Failed"
        case .approvalReq: return "L2 Approval Needed"
        case .decisionRequested: return "Decision Card"
        }
    }
}

public struct DevicePushChannelConfig: Codable, Sendable, Equatable {
    public var provider: DevicePushProvider
    public var endpointUrl: String?
    public var deviceKeyOrToken: String?
    public var encryptionKeyB64: String?
    public var events: [MobilePushEventKind]
    public var deepLinkScheme: String
    public var enabled: Bool

    public init(
        provider: DevicePushProvider = .bark,
        endpointUrl: String? = nil,
        deviceKeyOrToken: String? = nil,
        encryptionKeyB64: String? = nil,
        events: [MobilePushEventKind] = MobilePushEventKind.allCases,
        deepLinkScheme: String = "nous",
        enabled: Bool = true
    ) {
        self.provider = provider
        self.endpointUrl = endpointUrl
        self.deviceKeyOrToken = deviceKeyOrToken
        self.encryptionKeyB64 = encryptionKeyB64
        self.events = events
        self.deepLinkScheme = deepLinkScheme
        self.enabled = enabled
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
    public let deepLinkScheme: String
    public let enabled: Bool
    public let updatedAt: Int64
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

public struct NodeSummary: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let platform: String
    public let arch: String
    public let status: String
    public let lastHeartbeat: Int64
    public let cpuLoadPct: Double?
    public let memoryUsedMb: Double?
    public let agentVersion: String?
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
    public let permissionPolicy: String?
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
        permissionPolicy: String? = nil,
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
        self.permissionPolicy = permissionPolicy
        self.homeDir = homeDir
        self.updatedAt = updatedAt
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
    public var id: String { "\(status)-\(content)" }
    public let content: String
    public let status: String // pending | in_progress | completed
    public let priority: String?
    public let activeForm: String?
}

public struct SessionPlanSnapshot: Codable, Sendable, Equatable {
    public let planId: String?
    public let entries: [PlanEntry]
    public let markdown: String?
    public let source: String?
    public let turnIndex: Int
    public let updatedAt: Int64
    public let priorCompletedCount: Int?
}

public enum SessionDerivedState: String, Codable, Sendable, Equatable {
    case running
    case needsYou = "needs_you"
    case waitingWakeup = "waiting_wakeup"
    case waitingDelegation = "waiting_delegation"
    case idle
    case error
    case closed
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
    public let provider: String
    public let model: String
    public let effort: String?
    public let contextWindowTokens: Int?
    public let lastTurnInputTokens: Int?
    public let lastTurnContextTokens: Int?
    public let peakContextTokens: Int?
    public let generation: Int
    public var status: String
    public var derivedState: SessionDerivedState?
    public var pendingWakeupsCount: Int?
    public var nextWakeupAt: Int64?
    public var activeDelegationsCount: Int?
    public var pendingAttentionCount: Int?
    public var turnCount: Int
    public var stepCount: Int
    public var totalInputTokens: Int
    public var totalCachedTokens: Int
    public var totalOutputTokens: Int
    public var rolledOverTo: String?
    public var latestPlan: SessionPlanSnapshot?
    public var archived: Bool
    public var pinned: Bool
    public var firstUserPreview: String?
    public var lastMessagePreview: String?
    public var activeTurnStartedAt: Int64?
    public let createdAt: Int64
    public var updatedAt: Int64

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
            return t
        }
        if let preview = firstUserPreview?.trimmingCharacters(in: .whitespacesAndNewlines), !preview.isEmpty {
            return String(preview.prefix(64))
        }
        return "Session \(id.prefix(8))"
    }

    public var isActiveTurn: Bool {
        status == "running" || status == "awaiting_approval" || status == "checkpointing"
    }
}

public struct ArtifactRef: Codable, Sendable, Equatable, Identifiable {
    public var id: String { artifactId }
    public let artifactId: String
    public let mime: String
    public let byteSize: Int
    public let sha256: String
    public let filename: String?
    public let downloadUrl: String?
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

    public var textContent: String? {
        if let s = payload["finalText"]?.stringValue { return s }
        if let s = payload["text"]?.stringValue { return s }
        if let s = payload["userPrompt"]?.stringValue { return s }
        if let s = payload["message"]?.stringValue { return s }
        if let s = payload["summary"]?.stringValue { return s }
        return nil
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
}

public struct SessionEventsResponse: Codable, Sendable, Equatable {
    public let session: SessionSummary?
    public let events: [SessionEvent]
    public let hasMore: Bool
    public let liveThinking: String?
    public let activeTurnStartedAt: Int64?
}

public struct SessionSearchHit: Codable, Sendable, Equatable, Identifiable {
    public var id: String { "\(sessionId)-\(turnIndex)-\(role)" }
    public let sessionId: String
    public let botId: String
    public let sessionTitle: String?
    public let turnIndex: Int
    public let role: String
    public let snippet: String
    public let content: String
}

public struct SessionSearchResponse: Codable, Sendable, Equatable {
    public let hits: [SessionSearchHit]
}

// MARK: - Inbox ("Needs You") Models

public enum ApprovalRiskTier: String, Codable, Sendable, Equatable {
    case hardL2 = "hard_l2"
    case softL2 = "soft_l2"
}

public enum ApprovalDecision: String, Codable, Sendable, Equatable {
    case allowOnce = "allow_once"
    case allowSession = "allow_session"
    case allowTree = "allow_tree"
    case reject = "reject"
}

public struct ApprovalRequest: Codable, Sendable, Equatable, Identifiable {
    public var id: String { approvalId }
    public let approvalId: String
    public let sessionId: String
    public let botId: String?
    public let nodeId: String?
    public let sessionTitle: String?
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

    public var isHardL2: Bool {
        riskTier == .hardL2 || denyAllowSession == true
    }

    /// Approval wait timeout on NodeAgent is 300s (5 minutes).
    public var expiresAtMs: Int64 {
        createdAt + 300_000
    }
}

public struct DecisionOption: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let label: String
    public let description: String?
    public let recommended: Bool?
}

public struct DecisionRequest: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let sessionId: String
    public let botId: String
    public let botName: String?
    public let sessionTitle: String?
    public let title: String
    public let contextMd: String?
    public let question: String
    public let options: [DecisionOption]
    public let multiSelect: Bool
    public let allowCustomText: Bool
    public let status: String
    public let createdAt: Int64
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
}

public struct BrowserTakeover: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let sessionId: String
    public let botId: String?
    public let nodeId: String
    public let profileId: String
    public let tabLabel: String?
    public let reason: String
    public let hintUrl: String?
    public let createdAt: Int64?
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
}

public struct InboxPayload: Codable, Sendable, Equatable {
    public let generatedAt: Int64
    public let pendingApprovals: [ApprovalRequest]
    public let pendingDecisions: [DecisionRequest]
    public let pendingTakeovers: [BrowserTakeover]
    public let pendingTerminalAttention: [TerminalAttention]
    public let failedJobs: [FailedJob]
    public let totalCount: Int

    public static let empty = InboxPayload(
        generatedAt: 0,
        pendingApprovals: [],
        pendingDecisions: [],
        pendingTakeovers: [],
        pendingTerminalAttention: [],
        failedJobs: [],
        totalCount: 0
    )

    public var actionableCount: Int {
        pendingApprovals.count + pendingDecisions.count + failedJobs.count
    }

    public init(
        generatedAt: Int64,
        pendingApprovals: [ApprovalRequest],
        pendingDecisions: [DecisionRequest],
        pendingTakeovers: [BrowserTakeover],
        pendingTerminalAttention: [TerminalAttention],
        failedJobs: [FailedJob],
        totalCount: Int
    ) {
        self.generatedAt = generatedAt
        self.pendingApprovals = pendingApprovals
        self.pendingDecisions = pendingDecisions
        self.pendingTakeovers = pendingTakeovers
        self.pendingTerminalAttention = pendingTerminalAttention
        self.failedJobs = failedJobs
        self.totalCount = totalCount
    }

    enum CodingKeys: String, CodingKey {
        case generatedAt, pendingApprovals, pendingDecisions, pendingTakeovers, pendingTerminalAttention, failedJobs, totalCount
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        generatedAt = try c.decodeIfPresent(Int64.self, forKey: .generatedAt) ?? 0
        pendingApprovals = try c.decodeIfPresent([ApprovalRequest].self, forKey: .pendingApprovals) ?? []
        pendingDecisions = try c.decodeIfPresent([DecisionRequest].self, forKey: .pendingDecisions) ?? []
        pendingTakeovers = try c.decodeIfPresent([BrowserTakeover].self, forKey: .pendingTakeovers) ?? []
        pendingTerminalAttention = try c.decodeIfPresent([TerminalAttention].self, forKey: .pendingTerminalAttention) ?? []
        failedJobs = try c.decodeIfPresent([FailedJob].self, forKey: .failedJobs) ?? []
        totalCount = try c.decodeIfPresent(Int.self, forKey: .totalCount) ?? (
            pendingApprovals.count + pendingDecisions.count + pendingTakeovers.count + pendingTerminalAttention.count + failedJobs.count
        )
    }
}

// MARK: - Bootstrap & Delta Sync Responses

public struct MobileBootstrapResponse: Codable, Sendable, Equatable {
    public let authenticated: Bool
    public let latestSyncSeq: Int
    public let networkBoundary: NetworkBoundary?
    public let nodes: [NodeSummary]
    public let bots: [BotSummary]
    public let sessions: [SessionSummary]
    public let projects: [ProjectSummary]
    public let inbox: InboxPayload

    enum CodingKeys: String, CodingKey {
        case authenticated, latestSyncSeq, networkBoundary, nodes, bots, sessions, projects, inbox
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        authenticated = try c.decodeIfPresent(Bool.self, forKey: .authenticated) ?? true
        latestSyncSeq = try c.decodeIfPresent(Int.self, forKey: .latestSyncSeq) ?? 0
        networkBoundary = try c.decodeIfPresent(NetworkBoundary.self, forKey: .networkBoundary)
        nodes = try c.decodeIfPresent([NodeSummary].self, forKey: .nodes) ?? []
        bots = try c.decodeIfPresent([BotSummary].self, forKey: .bots) ?? []
        sessions = try c.decodeIfPresent([SessionSummary].self, forKey: .sessions) ?? []
        projects = try c.decodeIfPresent([ProjectSummary].self, forKey: .projects) ?? []
        inbox = try c.decodeIfPresent(InboxPayload.self, forKey: .inbox) ?? .empty
    }
}

public struct SyncDeleteEntry: Codable, Sendable, Equatable {
    public let entityType: String
    public let entityId: String
}

public struct SyncUpserts: Codable, Sendable, Equatable {
    public let bots: [BotSummary]
    public let nodes: [NodeSummary]
    public let sessions: [SessionSummary]

    public static let empty = SyncUpserts(bots: [], nodes: [], sessions: [])

    public init(bots: [BotSummary], nodes: [NodeSummary], sessions: [SessionSummary]) {
        self.bots = bots
        self.nodes = nodes
        self.sessions = sessions
    }

    enum CodingKeys: String, CodingKey {
        case bots, nodes, sessions
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        bots = try c.decodeIfPresent([BotSummary].self, forKey: .bots) ?? []
        nodes = try c.decodeIfPresent([NodeSummary].self, forKey: .nodes) ?? []
        sessions = try c.decodeIfPresent([SessionSummary].self, forKey: .sessions) ?? []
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
