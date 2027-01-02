import Foundation

// MARK: - Plugin Enumerations (Forward-Compatible)

public enum PluginSummaryBadgeTone: RawRepresentable, Codable, Sendable, Equatable, Hashable {
    case neutral
    case accent
    case ok
    case warn
    case danger
    case unknown(String)

    public var rawValue: String {
        switch self {
        case .neutral: return "neutral"
        case .accent: return "accent"
        case .ok: return "ok"
        case .warn: return "warn"
        case .danger: return "danger"
        case .unknown(let raw): return raw
        }
    }

    public init(rawValue: String) {
        switch rawValue.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "neutral": self = .neutral
        case "accent": self = .accent
        case "ok": self = .ok
        case "warn": self = .warn
        case "danger": self = .danger
        default: self = .unknown(rawValue)
        }
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = (try? container.decode(String.self)) ?? "neutral"
        self = PluginSummaryBadgeTone(rawValue: raw)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

public enum PluginSurfaceSlot: RawRepresentable, Codable, Sendable, Equatable, Hashable {
    case workstreamsTab
    case workstreamSubtab
    case sidebarNav
    case homeWidget
    case inspectorPane
    case unknown(String)

    public var rawValue: String {
        switch self {
        case .workstreamsTab: return "workstreams.tab"
        case .workstreamSubtab: return "workstream.subtab"
        case .sidebarNav: return "sidebar.nav"
        case .homeWidget: return "home.widget"
        case .inspectorPane: return "inspector.pane"
        case .unknown(let raw): return raw
        }
    }

    public init(rawValue: String) {
        switch rawValue.trimmingCharacters(in: .whitespacesAndNewlines) {
        case "workstreams.tab": self = .workstreamsTab
        case "workstream.subtab": self = .workstreamSubtab
        case "sidebar.nav": self = .sidebarNav
        case "home.widget": self = .homeWidget
        case "inspector.pane": self = .inspectorPane
        default: self = .unknown(rawValue)
        }
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = (try? container.decode(String.self)) ?? ""
        self = PluginSurfaceSlot(rawValue: raw)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

public enum PluginMobileMode: RawRepresentable, Codable, Sendable, Equatable, Hashable {
    case webview
    case summaryOnly
    case unknown(String)

    public var rawValue: String {
        switch self {
        case .webview: return "webview"
        case .summaryOnly: return "summary_only"
        case .unknown(let raw): return raw
        }
    }

    public init(rawValue: String) {
        switch rawValue.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "webview": self = .webview
        case "summary_only": self = .summaryOnly
        default: self = .unknown(rawValue)
        }
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = (try? container.decode(String.self)) ?? "webview"
        self = PluginMobileMode(rawValue: raw)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

public enum PluginStatus: RawRepresentable, Codable, Sendable, Equatable, Hashable {
    case invalid
    case pendingApproval
    case disabled
    case enabled
    case unknown(String)

    public var rawValue: String {
        switch self {
        case .invalid: return "invalid"
        case .pendingApproval: return "pending_approval"
        case .disabled: return "disabled"
        case .enabled: return "enabled"
        case .unknown(let raw): return raw
        }
    }

    public init(rawValue: String) {
        switch rawValue.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "invalid": self = .invalid
        case "pending_approval": self = .pendingApproval
        case "disabled": self = .disabled
        case "enabled": self = .enabled
        default: self = .unknown(rawValue)
        }
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = (try? container.decode(String.self)) ?? "disabled"
        self = PluginStatus(rawValue: raw)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

public enum PluginSnapshotStatus: RawRepresentable, Codable, Sendable, Equatable, Hashable {
    case ok
    case error
    case unknown(String)

    public var rawValue: String {
        switch self {
        case .ok: return "ok"
        case .error: return "error"
        case .unknown(let raw): return raw
        }
    }

    public init(rawValue: String) {
        switch rawValue.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "ok": self = .ok
        case "error": self = .error
        default: self = .unknown(rawValue)
        }
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = (try? container.decode(String.self)) ?? "error"
        self = PluginSnapshotStatus(rawValue: raw)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

// MARK: - Core Plugin Models

public struct PluginSummaryBadge: Codable, Sendable, Equatable, Hashable {
    public let label: String
    public let count: Int?
    public let tone: PluginSummaryBadgeTone?

    public init(label: String, count: Int? = nil, tone: PluginSummaryBadgeTone? = nil) {
        self.label = label
        self.count = count
        self.tone = tone
    }

    public var effectiveTone: PluginSummaryBadgeTone {
        tone ?? .neutral
    }
}

public struct PluginSurface: Codable, Sendable, Equatable, Hashable, Identifiable {
    public let id: String
    public let title: String
    public let slot: PluginSurfaceSlot
    public let entry: String
    public let defaultOrder: Int?
    public let allowSetAsSlotDefault: Bool?
    public let mobileMode: PluginMobileMode?
    public let icon: String?

    public init(
        id: String,
        title: String,
        slot: PluginSurfaceSlot,
        entry: String,
        defaultOrder: Int? = nil,
        allowSetAsSlotDefault: Bool? = nil,
        mobileMode: PluginMobileMode? = nil,
        icon: String? = nil
    ) {
        self.id = id
        self.title = title
        self.slot = slot
        self.entry = entry
        self.defaultOrder = defaultOrder
        self.allowSetAsSlotDefault = allowSetAsSlotDefault
        self.mobileMode = mobileMode
        self.icon = icon
    }

    public var effectiveMobileMode: PluginMobileMode {
        mobileMode ?? .webview
    }
}

public struct PluginPermissions: Codable, Sendable, Equatable, Hashable {
    public let hostActions: [String]
    public let execNodes: [String]
    public let execCommands: [String]
    public let httpDomains: [String]
    public let externalLinkDomains: [String]

    public init(
        hostActions: [String] = [],
        execNodes: [String] = [],
        execCommands: [String] = [],
        httpDomains: [String] = [],
        externalLinkDomains: [String] = []
    ) {
        self.hostActions = hostActions
        self.execNodes = execNodes
        self.execCommands = execCommands
        self.httpDomains = httpDomains
        self.externalLinkDomains = externalLinkDomains
    }

    private enum CodingKeys: String, CodingKey {
        case hostActions, execNodes, execCommands, httpDomains, externalLinkDomains
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.hostActions = (try? c.decodeIfPresent([String].self, forKey: .hostActions)) ?? []
        self.execNodes = (try? c.decodeIfPresent([String].self, forKey: .execNodes)) ?? []
        self.execCommands = (try? c.decodeIfPresent([String].self, forKey: .execCommands)) ?? []
        self.httpDomains = (try? c.decodeIfPresent([String].self, forKey: .httpDomains)) ?? []
        self.externalLinkDomains = (try? c.decodeIfPresent([String].self, forKey: .externalLinkDomains)) ?? []
    }

    public var isEmpty: Bool {
        hostActions.isEmpty
            && execNodes.isEmpty
            && execCommands.isEmpty
            && httpDomains.isEmpty
            && externalLinkDomains.isEmpty
    }
}

public struct PluginExecTarget: Codable, Sendable, Equatable, Hashable {
    public let scope: String
    public let nodeId: String?

    public init(scope: String, nodeId: String? = nil) {
        self.scope = scope
        self.nodeId = nodeId
    }
}

public struct PluginDataSourceSummary: Codable, Sendable, Equatable, Hashable, Identifiable {
    public let id: String
    public let kind: String
    public let query: String?
    public let target: PluginExecTarget?
    public let command: String?
    public let url: String?
    public let method: String?
    public let runtime: String?
    public let script: String?
    public let refreshIntervalSec: Int?
    public let staleTtlSec: Int?

    public init(
        id: String,
        kind: String,
        query: String? = nil,
        target: PluginExecTarget? = nil,
        command: String? = nil,
        url: String? = nil,
        method: String? = nil,
        runtime: String? = nil,
        script: String? = nil,
        refreshIntervalSec: Int? = nil,
        staleTtlSec: Int? = nil
    ) {
        self.id = id
        self.kind = kind
        self.query = query
        self.target = target
        self.command = command
        self.url = url
        self.method = method
        self.runtime = runtime
        self.script = script
        self.refreshIntervalSec = refreshIntervalSec
        self.staleTtlSec = staleTtlSec
    }
}

public struct PluginActionSummary: Codable, Sendable, Equatable, Hashable, Identifiable {
    public let id: String
    public let label: String
    public let level: String
    public let kind: String
    public let confirmPrompt: String?

    public init(
        id: String,
        label: String,
        level: String,
        kind: String,
        confirmPrompt: String? = nil
    ) {
        self.id = id
        self.label = label
        self.level = level
        self.kind = kind
        self.confirmPrompt = confirmPrompt
    }
}

public struct PluginSummaryItem: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let version: String?
    public let description: String?
    public let icon: String?
    public let status: PluginStatus
    public let error: String?
    public let enabled: Bool
    public let approved: Bool
    public let permissionsHash: String?
    public let approvedPermissionsHash: String?
    public let permissions: PluginPermissions?
    public let surfaces: [PluginSurface]
    public let dataSources: [PluginDataSourceSummary]
    public let actions: [PluginActionSummary]
    public let config: [String: JSONValue]
    public let slotDefaults: [String: String]
    public var summaryBadges: [PluginSummaryBadge]
    public let configSchema: [String: JSONValue]?
    public let installedAt: Int64?
    public let updatedAt: Int64?

    public init(
        id: String,
        name: String,
        version: String? = nil,
        description: String? = nil,
        icon: String? = nil,
        status: PluginStatus,
        error: String? = nil,
        enabled: Bool,
        approved: Bool,
        permissionsHash: String? = nil,
        approvedPermissionsHash: String? = nil,
        permissions: PluginPermissions? = nil,
        surfaces: [PluginSurface] = [],
        dataSources: [PluginDataSourceSummary] = [],
        actions: [PluginActionSummary] = [],
        config: [String: JSONValue] = [:],
        slotDefaults: [String: String] = [:],
        summaryBadges: [PluginSummaryBadge] = [],
        configSchema: [String: JSONValue]? = nil,
        installedAt: Int64? = nil,
        updatedAt: Int64? = nil
    ) {
        self.id = id
        self.name = name
        self.version = version
        self.description = description
        self.icon = icon
        self.status = status
        self.error = error
        self.enabled = enabled
        self.approved = approved
        self.permissionsHash = permissionsHash
        self.approvedPermissionsHash = approvedPermissionsHash
        self.permissions = permissions
        self.surfaces = surfaces
        self.dataSources = dataSources
        self.actions = actions
        self.config = config
        self.slotDefaults = slotDefaults
        self.summaryBadges = summaryBadges
        self.configSchema = configSchema
        self.installedAt = installedAt
        self.updatedAt = updatedAt
    }

    private enum CodingKeys: String, CodingKey {
        case id, name, version, description, icon, status, error, enabled, approved
        case permissionsHash, approvedPermissionsHash, permissions
        case surfaces, dataSources, actions, config, slotDefaults
        case summaryBadges, configSchema, installedAt, updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.name = (try? c.decode(String.self, forKey: .name)) ?? self.id
        self.version = try? c.decodeIfPresent(String.self, forKey: .version)
        self.description = try? c.decodeIfPresent(String.self, forKey: .description)
        self.icon = try? c.decodeIfPresent(String.self, forKey: .icon)
        self.status = (try? c.decode(PluginStatus.self, forKey: .status)) ?? .disabled
        self.error = try? c.decodeIfPresent(String.self, forKey: .error)
        self.enabled = (try? c.decodeIfPresent(Bool.self, forKey: .enabled)) ?? (self.status == .enabled)
        self.approved = (try? c.decodeIfPresent(Bool.self, forKey: .approved)) ?? (self.status == .enabled)
        self.permissionsHash = try? c.decodeIfPresent(String.self, forKey: .permissionsHash)
        self.approvedPermissionsHash = try? c.decodeIfPresent(String.self, forKey: .approvedPermissionsHash)
        self.permissions = try? c.decodeIfPresent(PluginPermissions.self, forKey: .permissions)
        self.surfaces = (try? c.decodeIfPresent([PluginSurface].self, forKey: .surfaces)) ?? []
        self.dataSources = (try? c.decodeIfPresent([PluginDataSourceSummary].self, forKey: .dataSources)) ?? []
        self.actions = (try? c.decodeIfPresent([PluginActionSummary].self, forKey: .actions)) ?? []
        self.config = (try? c.decodeIfPresent([String: JSONValue].self, forKey: .config)) ?? [:]
        self.slotDefaults = (try? c.decodeIfPresent([String: String].self, forKey: .slotDefaults)) ?? [:]
        self.summaryBadges = (try? c.decodeIfPresent([PluginSummaryBadge].self, forKey: .summaryBadges)) ?? []
        self.configSchema = try? c.decodeIfPresent([String: JSONValue].self, forKey: .configSchema)
        self.installedAt = try? c.decodeIfPresent(Int64.self, forKey: .installedAt)
        self.updatedAt = try? c.decodeIfPresent(Int64.self, forKey: .updatedAt)
    }

    public var truncatedPermissionsHash: String? {
        guard let hash = permissionsHash?.trimmingCharacters(in: .whitespacesAndNewlines),
              !hash.isEmpty else { return nil }
        if hash.count <= 16 { return hash }
        return "\(hash.prefix(12))…\(hash.suffix(4))"
    }
}

// MARK: - REST Responses & Requests

public struct PluginListResponse: Codable, Sendable, Equatable {
    public let plugins: [PluginSummaryItem]
    public let pluginsDir: String
    public let generatedAt: Int64
    public let unsupportedByHub: Bool

    public static let unsupportedEmpty = PluginListResponse(
        plugins: [],
        pluginsDir: "",
        generatedAt: 0,
        unsupportedByHub: true
    )

    public init(
        plugins: [PluginSummaryItem],
        pluginsDir: String,
        generatedAt: Int64,
        unsupportedByHub: Bool = false
    ) {
        self.plugins = plugins
        self.pluginsDir = pluginsDir
        self.generatedAt = generatedAt
        self.unsupportedByHub = unsupportedByHub
    }

    private enum CodingKeys: String, CodingKey {
        case plugins, pluginsDir, generatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.plugins = (try? c.decodeIfPresent([PluginSummaryItem].self, forKey: .plugins)) ?? []
        self.pluginsDir = (try? c.decodeIfPresent(String.self, forKey: .pluginsDir)) ?? ""
        self.generatedAt = (try? c.decodeIfPresent(Int64.self, forKey: .generatedAt)) ?? 0
        self.unsupportedByHub = false
    }
}

public struct PluginReloadResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let plugins: [PluginSummaryItem]
    public let pluginsDir: String
    public let reloadedAt: Int64

    public init(ok: Bool = true, plugins: [PluginSummaryItem], pluginsDir: String, reloadedAt: Int64) {
        self.ok = ok
        self.plugins = plugins
        self.pluginsDir = pluginsDir
        self.reloadedAt = reloadedAt
    }

    private enum CodingKeys: String, CodingKey {
        case ok, plugins, pluginsDir, reloadedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? true
        self.plugins = (try? c.decodeIfPresent([PluginSummaryItem].self, forKey: .plugins)) ?? []
        self.pluginsDir = (try? c.decodeIfPresent(String.self, forKey: .pluginsDir)) ?? ""
        self.reloadedAt = (try? c.decodeIfPresent(Int64.self, forKey: .reloadedAt)) ?? 0
    }
}

public struct PluginMutationResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let plugin: PluginSummaryItem

    public init(ok: Bool = true, plugin: PluginSummaryItem) {
        self.ok = ok
        self.plugin = plugin
    }
}

public struct PluginSnapshotResponse: Codable, Sendable, Equatable {
    public let pluginId: String
    public let sourceId: String
    public let scopeKey: String
    public let status: PluginSnapshotStatus
    public let payload: JSONValue?
    public let summary: [PluginSummaryBadge]?
    public let error: String?
    public let fetchedAt: Int64
    public let expiresAt: Int64?
    public let durationMs: Int?
    public let stale: Bool
    public let staleReason: String?
    public let refreshing: Bool?

    public init(
        pluginId: String,
        sourceId: String,
        scopeKey: String = "",
        status: PluginSnapshotStatus,
        payload: JSONValue? = nil,
        summary: [PluginSummaryBadge]? = nil,
        error: String? = nil,
        fetchedAt: Int64,
        expiresAt: Int64? = nil,
        durationMs: Int? = nil,
        stale: Bool = false,
        staleReason: String? = nil,
        refreshing: Bool? = nil
    ) {
        self.pluginId = pluginId
        self.sourceId = sourceId
        self.scopeKey = scopeKey
        self.status = status
        self.payload = payload
        self.summary = summary
        self.error = error
        self.fetchedAt = fetchedAt
        self.expiresAt = expiresAt
        self.durationMs = durationMs
        self.stale = stale
        self.staleReason = staleReason
        self.refreshing = refreshing
    }

    private enum CodingKeys: String, CodingKey {
        case pluginId, sourceId, scopeKey, status, payload, summary, error
        case fetchedAt, expiresAt, durationMs, stale, staleReason, refreshing
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.pluginId = try c.decode(String.self, forKey: .pluginId)
        self.sourceId = try c.decode(String.self, forKey: .sourceId)
        self.scopeKey = (try? c.decodeIfPresent(String.self, forKey: .scopeKey)) ?? ""
        self.status = (try? c.decode(PluginSnapshotStatus.self, forKey: .status)) ?? .ok
        self.payload = try? c.decodeIfPresent(JSONValue.self, forKey: .payload)
        self.summary = try? c.decodeIfPresent([PluginSummaryBadge].self, forKey: .summary)
        self.error = try? c.decodeIfPresent(String.self, forKey: .error)
        self.fetchedAt = (try? c.decodeIfPresent(Int64.self, forKey: .fetchedAt)) ?? 0
        self.expiresAt = try? c.decodeIfPresent(Int64.self, forKey: .expiresAt)
        self.durationMs = try? c.decodeIfPresent(Int.self, forKey: .durationMs)
        self.stale = (try? c.decodeIfPresent(Bool.self, forKey: .stale)) ?? false
        self.staleReason = try? c.decodeIfPresent(String.self, forKey: .staleReason)
        self.refreshing = try? c.decodeIfPresent(Bool.self, forKey: .refreshing)
    }

    public func toJSONValue() -> JSONValue {
        var obj: [String: JSONValue] = [
            "pluginId": .string(pluginId),
            "sourceId": .string(sourceId),
            "scopeKey": .string(scopeKey),
            "status": .string(status.rawValue),
            "payload": payload ?? .null,
            "error": error.map { .string($0) } ?? .null,
            "fetchedAt": .number(Double(fetchedAt)),
            "stale": .bool(stale),
        ]
        if let summary {
            obj["summary"] = .array(summary.map { badge in
                var bObj: [String: JSONValue] = ["label": .string(badge.label)]
                if let count = badge.count { bObj["count"] = .number(Double(count)) }
                if let tone = badge.tone { bObj["tone"] = .string(tone.rawValue) }
                return .object(bObj)
            })
        } else {
            obj["summary"] = .null
        }
        obj["expiresAt"] = expiresAt.map { .number(Double($0)) } ?? .null
        obj["durationMs"] = durationMs.map { .number(Double($0)) } ?? .null
        if let staleReason {
            obj["staleReason"] = .string(staleReason)
        }
        if let refreshing {
            obj["refreshing"] = .bool(refreshing)
        }
        return .object(obj)
    }
}

public struct PluginSurfaceBundleResponse: Codable, Sendable, Equatable {
    public let pluginId: String
    public let surfaceId: String
    public let slot: PluginSurfaceSlot
    public let title: String
    public let entry: String
    public let version: String
    public let permissionsHash: String
    public let externalLinkDomains: [String]
    public let html: String
    public let sha256: String
    public let fetchedAt: Int64

    public init(
        pluginId: String,
        surfaceId: String,
        slot: PluginSurfaceSlot,
        title: String,
        entry: String,
        version: String,
        permissionsHash: String,
        externalLinkDomains: [String] = [],
        html: String,
        sha256: String,
        fetchedAt: Int64
    ) {
        self.pluginId = pluginId
        self.surfaceId = surfaceId
        self.slot = slot
        self.title = title
        self.entry = entry
        self.version = version
        self.permissionsHash = permissionsHash
        self.externalLinkDomains = externalLinkDomains
        self.html = html
        self.sha256 = sha256
        self.fetchedAt = fetchedAt
    }

    private enum CodingKeys: String, CodingKey {
        case pluginId, surfaceId, slot, title, entry, version
        case permissionsHash, externalLinkDomains, html, sha256, fetchedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.pluginId = try c.decode(String.self, forKey: .pluginId)
        self.surfaceId = try c.decode(String.self, forKey: .surfaceId)
        self.slot = (try? c.decode(PluginSurfaceSlot.self, forKey: .slot)) ?? .workstreamsTab
        self.title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? self.surfaceId
        self.entry = (try? c.decodeIfPresent(String.self, forKey: .entry)) ?? ""
        self.version = (try? c.decodeIfPresent(String.self, forKey: .version)) ?? ""
        self.permissionsHash = (try? c.decodeIfPresent(String.self, forKey: .permissionsHash)) ?? ""
        self.externalLinkDomains = (try? c.decodeIfPresent([String].self, forKey: .externalLinkDomains)) ?? []
        self.html = try c.decode(String.self, forKey: .html)
        self.sha256 = (try? c.decodeIfPresent(String.self, forKey: .sha256)) ?? ""
        self.fetchedAt = (try? c.decodeIfPresent(Int64.self, forKey: .fetchedAt)) ?? 0
    }
}

public struct PluginKvResponse: Codable, Sendable, Equatable {
    public let pluginId: String
    public let key: String
    public let found: Bool
    public let value: JSONValue?
    public let updatedAt: Int64?

    public init(
        pluginId: String,
        key: String,
        found: Bool,
        value: JSONValue? = nil,
        updatedAt: Int64? = nil
    ) {
        self.pluginId = pluginId
        self.key = key
        self.found = found
        self.value = value
        self.updatedAt = updatedAt
    }

    private enum CodingKeys: String, CodingKey {
        case pluginId, key, found, value, updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.pluginId = (try? c.decodeIfPresent(String.self, forKey: .pluginId)) ?? ""
        self.key = (try? c.decodeIfPresent(String.self, forKey: .key)) ?? ""
        self.found = (try? c.decodeIfPresent(Bool.self, forKey: .found)) ?? false
        self.value = try? c.decodeIfPresent(JSONValue.self, forKey: .value)
        self.updatedAt = try? c.decodeIfPresent(Int64.self, forKey: .updatedAt)
    }
}

public struct PluginKvDeleteResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let pluginId: String?
    public let key: String?
    public let deleted: Bool?

    public init(ok: Bool = true, pluginId: String? = nil, key: String? = nil, deleted: Bool? = nil) {
        self.ok = ok
        self.pluginId = pluginId
        self.key = key
        self.deleted = deleted
    }

    private enum CodingKeys: String, CodingKey {
        case ok, pluginId, key, deleted
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? true
        self.pluginId = try? c.decodeIfPresent(String.self, forKey: .pluginId)
        self.key = try? c.decodeIfPresent(String.self, forKey: .key)
        self.deleted = try? c.decodeIfPresent(Bool.self, forKey: .deleted)
    }
}

// MARK: - `/ws/ui` Real-Time Plugin Events

public struct PluginsUpdatedEvent: Sendable, Equatable {
    public let action: String?
    public let pluginId: String?
    public let pluginIds: [String]?
    public let status: String?
    public let updatedAt: Int64?

    public init(
        action: String? = nil,
        pluginId: String? = nil,
        pluginIds: [String]? = nil,
        status: String? = nil,
        updatedAt: Int64? = nil
    ) {
        self.action = action
        self.pluginId = pluginId
        self.pluginIds = pluginIds
        self.status = status
        self.updatedAt = updatedAt
    }

    public static func parse(from payload: JSONValue?) -> PluginsUpdatedEvent {
        let ids: [String]? = payload?["pluginIds"]?.arrayValue?.compactMap(\.stringValue)
        return PluginsUpdatedEvent(
            action: payload?["action"]?.stringValue,
            pluginId: payload?["pluginId"]?.stringValue,
            pluginIds: ids,
            status: payload?["status"]?.stringValue,
            updatedAt: payload?["updatedAt"]?.int64Value
        )
    }
}

public struct PluginSnapshotUpdatedEvent: Sendable, Equatable {
    public let pluginId: String
    public let sourceId: String
    public let scopeKey: String
    public let status: PluginSnapshotStatus
    public let fetchedAt: Int64
    public let expiresAt: Int64?
    public let durationMs: Int?
    public let summary: [PluginSummaryBadge]?

    public init(
        pluginId: String,
        sourceId: String,
        scopeKey: String = "",
        status: PluginSnapshotStatus = .ok,
        fetchedAt: Int64 = 0,
        expiresAt: Int64? = nil,
        durationMs: Int? = nil,
        summary: [PluginSummaryBadge]? = nil
    ) {
        self.pluginId = pluginId
        self.sourceId = sourceId
        self.scopeKey = scopeKey
        self.status = status
        self.fetchedAt = fetchedAt
        self.expiresAt = expiresAt
        self.durationMs = durationMs
        self.summary = summary
    }

    public static func parse(from payload: JSONValue?) -> PluginSnapshotUpdatedEvent? {
        guard let payload,
              let rawPluginId = payload["pluginId"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
              !rawPluginId.isEmpty,
              let rawSourceId = payload["sourceId"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
              !rawSourceId.isEmpty else {
            return nil
        }

        let parsedSummary: [PluginSummaryBadge]? = payload["summary"]?.arrayValue.map { arr in
            arr.compactMap { item -> PluginSummaryBadge? in
                guard let label = item["label"]?.stringValue, !label.isEmpty else { return nil }
                let count = item["count"]?.intValue
                let tone = item["tone"]?.stringValue.map { PluginSummaryBadgeTone(rawValue: $0) }
                return PluginSummaryBadge(label: label, count: count, tone: tone)
            }
        }

        return PluginSnapshotUpdatedEvent(
            pluginId: rawPluginId,
            sourceId: rawSourceId,
            scopeKey: payload["scopeKey"]?.stringValue ?? "",
            status: PluginSnapshotStatus(rawValue: payload["status"]?.stringValue ?? "ok"),
            fetchedAt: payload["fetchedAt"]?.int64Value ?? Int64(Date().timeIntervalSince1970 * 1000),
            expiresAt: payload["expiresAt"]?.int64Value,
            durationMs: payload["durationMs"]?.intValue,
            summary: parsedSummary
        )
    }
}

// MARK: - Surface Discovery & Navigation Helpers

public struct PluginSlotSurfaceEntry: Sendable, Equatable, Identifiable {
    public var id: String { "\(plugin.id)::\(surface.id)" }
    public let plugin: PluginSummaryItem
    public let surface: PluginSurface
    public let isDefault: Bool
    public let isEnabled: Bool
    public let isPendingApproval: Bool
    public let isDisabled: Bool

    public init(
        plugin: PluginSummaryItem,
        surface: PluginSurface,
        isDefault: Bool,
        isEnabled: Bool,
        isPendingApproval: Bool,
        isDisabled: Bool
    ) {
        self.plugin = plugin
        self.surface = surface
        self.isDefault = isDefault
        self.isEnabled = isEnabled
        self.isPendingApproval = isPendingApproval
        self.isDisabled = isDisabled
    }
}

public struct PluginNavigationTarget: Sendable, Equatable, Hashable, Identifiable {
    public var id: String {
        "\(pluginId)::\(surfaceId)::\(slot.rawValue)::\(workstreamId ?? "")"
    }
    public let pluginId: String
    public let surfaceId: String
    public let slot: PluginSurfaceSlot
    public let workstreamId: String?

    public init(
        pluginId: String,
        surfaceId: String,
        slot: PluginSurfaceSlot = .workstreamsTab,
        workstreamId: String? = nil
    ) {
        self.pluginId = pluginId
        self.surfaceId = surfaceId
        self.slot = slot
        self.workstreamId = workstreamId
    }
}

public enum PluginCatalogHelper {
    private static func sortEntries(_ entries: [PluginSlotSurfaceEntry]) -> [PluginSlotSurfaceEntry] {
        entries.sorted { lhs, rhs in
            let orderA = lhs.surface.defaultOrder ?? 0
            let orderB = rhs.surface.defaultOrder ?? 0
            if orderA != orderB { return orderA < orderB }
            if lhs.plugin.id != rhs.plugin.id {
                return lhs.plugin.id.localizedStandardCompare(rhs.plugin.id) == .orderedAscending
            }
            return lhs.surface.id.localizedStandardCompare(rhs.surface.id) == .orderedAscending
        }
    }

    /// Discovers all `workstreams.tab` plugin surfaces ordered by `defaultOrder`, then `plugin.id`, then `surface.id`.
    /// Excludes `invalid` plugins.
    public static func workstreamsTabSurfaces(from plugins: [PluginSummaryItem]) -> [PluginSlotSurfaceEntry] {
        var entries: [PluginSlotSurfaceEntry] = []
        for plugin in plugins {
            guard plugin.status != .invalid else { continue }
            for surface in plugin.surfaces where surface.slot == .workstreamsTab {
                let isEnabled = plugin.status == .enabled
                let isDefault = isEnabled && plugin.slotDefaults[PluginSurfaceSlot.workstreamsTab.rawValue] == surface.id
                entries.append(PluginSlotSurfaceEntry(
                    plugin: plugin,
                    surface: surface,
                    isDefault: isDefault,
                    isEnabled: isEnabled,
                    isPendingApproval: plugin.status == .pendingApproval,
                    isDisabled: plugin.status == .disabled
                ))
            }
        }
        return sortEntries(entries)
    }

    /// Discovers enabled `workstream.subtab` plugin surfaces ordered by `defaultOrder`, then `plugin.id`, then `surface.id`.
    public static func workstreamSubtabSurfaces(from plugins: [PluginSummaryItem]) -> [PluginSlotSurfaceEntry] {
        var entries: [PluginSlotSurfaceEntry] = []
        for plugin in plugins where plugin.status == .enabled {
            for surface in plugin.surfaces where surface.slot == .workstreamSubtab {
                let isDefault = plugin.slotDefaults[PluginSurfaceSlot.workstreamSubtab.rawValue] == surface.id
                entries.append(PluginSlotSurfaceEntry(
                    plugin: plugin,
                    surface: surface,
                    isDefault: isDefault,
                    isEnabled: true,
                    isPendingApproval: false,
                    isDisabled: false
                ))
            }
        }
        return sortEntries(entries)
    }
}
