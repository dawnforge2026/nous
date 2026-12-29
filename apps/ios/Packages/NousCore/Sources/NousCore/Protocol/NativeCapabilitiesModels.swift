import Foundation

// MARK: - ACP Provider-Native Capabilities Protocol Models (Swift 6 Strict Concurrency)

public enum NativeSlashCommandTier: String, Codable, Sendable, Equatable {
    case workflow
    case info
    case skill
    case blocked
}

public enum NativeSlashCommandAction: String, Codable, Sendable, Equatable {
    case modeToggle = "mode_toggle"
    case immediate
    case promptPrefix = "prompt_prefix"
    case nousRemap = "nous_remap"
    case blocked
}

public struct ProviderSlashCommand: Codable, Sendable, Equatable, Identifiable {
    public var id: String { name }
    public let name: String
    public let description: String
    public let inputHint: String?
    public let tier: NativeSlashCommandTier
    public let action: NativeSlashCommandAction
    public let semanticTags: [String]
    public let remapTarget: String?
    public let targetModeId: String?

    public init(
        name: String,
        description: String = "",
        inputHint: String? = nil,
        tier: NativeSlashCommandTier = .workflow,
        action: NativeSlashCommandAction = .promptPrefix,
        semanticTags: [String] = [],
        remapTarget: String? = nil,
        targetModeId: String? = nil
    ) {
        self.name = name
        self.description = description
        self.inputHint = inputHint
        self.tier = tier
        self.action = action
        self.semanticTags = semanticTags
        self.remapTarget = remapTarget
        self.targetModeId = targetModeId
    }

    private enum CodingKeys: String, CodingKey {
        case name, description, inputHint, tier, action, semanticTags, remapTarget, targetModeId
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.name = try c.decode(String.self, forKey: .name)
        self.description = (try? c.decode(String.self, forKey: .description)) ?? ""
        self.inputHint = try? c.decodeIfPresent(String.self, forKey: .inputHint)
        self.tier = (try? c.decode(NativeSlashCommandTier.self, forKey: .tier)) ?? .skill
        self.action = (try? c.decode(NativeSlashCommandAction.self, forKey: .action)) ?? .promptPrefix
        self.semanticTags = (try? c.decode([String].self, forKey: .semanticTags)) ?? []
        self.remapTarget = try? c.decodeIfPresent(String.self, forKey: .remapTarget)
        self.targetModeId = try? c.decodeIfPresent(String.self, forKey: .targetModeId)
    }
}

public enum ProviderModeSemantic: String, Codable, Sendable, Equatable {
    case `default`
    case plan
    case acceptEdits = "accept_edits"
    case auto
    case bypass
    case custom

    /// True for CLI permission-tier modes shadowed by Nous's L0/L1/L2 permission model.
    public var isPermissionShadowed: Bool {
        switch self {
        case .default, .acceptEdits, .auto, .bypass:
            return true
        case .plan, .custom:
            return false
        }
    }
}

public struct ProviderMode: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let description: String?
    public let semantic: ProviderModeSemantic
    public let requiresWritePermission: Bool

    public init(
        id: String,
        name: String,
        description: String? = nil,
        semantic: ProviderModeSemantic = .custom,
        requiresWritePermission: Bool = false
    ) {
        self.id = id
        self.name = name
        self.description = description
        self.semantic = semantic
        self.requiresWritePermission = requiresWritePermission
    }

    private enum CodingKeys: String, CodingKey {
        case id, name, description, semantic, requiresWritePermission
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.name = (try? c.decode(String.self, forKey: .name)) ?? self.id
        self.description = try? c.decodeIfPresent(String.self, forKey: .description)
        self.semantic = (try? c.decode(ProviderModeSemantic.self, forKey: .semantic)) ?? .custom
        self.requiresWritePermission = (try? c.decode(Bool.self, forKey: .requiresWritePermission)) ?? false
    }
}

public struct ProviderExtraConfigOptionItem: Codable, Sendable, Equatable, Identifiable {
    public var id: String { value }
    public let value: String
    public let name: String
    public let description: String?

    public init(value: String, name: String, description: String? = nil) {
        self.value = value
        self.name = name
        self.description = description
    }
}

public struct ProviderExtraConfigOption: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let description: String?
    public let category: String?
    public let type: String
    public var currentValue: String
    public let options: [ProviderExtraConfigOptionItem]

    public init(
        id: String,
        name: String,
        description: String? = nil,
        category: String? = nil,
        type: String = "select",
        currentValue: String,
        options: [ProviderExtraConfigOptionItem]
    ) {
        self.id = id
        self.name = name
        self.description = description
        self.category = category
        self.type = type
        self.currentValue = currentValue
        self.options = options
    }

    public var isNonDefaultActive: Bool {
        let lower = currentValue.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let inactive: Set<String> = ["", "off", "false", "0", "default", "normal", "standard", "disabled", "none"]
        return !inactive.contains(lower)
    }
}

public struct SessionNativeGoalState: Codable, Sendable, Equatable {
    public let objective: String
    public let status: String
    public let tokenBudget: Int?
    public let tokensUsed: Int?
    public let timeUsedSeconds: Double?
    public let updatedAt: Int64?

    public init(
        objective: String,
        status: String,
        tokenBudget: Int? = nil,
        tokensUsed: Int? = nil,
        timeUsedSeconds: Double? = nil,
        updatedAt: Int64? = nil
    ) {
        self.objective = objective
        self.status = status
        self.tokenBudget = tokenBudget
        self.tokensUsed = tokensUsed
        self.timeUsedSeconds = timeUsedSeconds
        self.updatedAt = updatedAt
    }

    public var isActiveOrPaused: Bool {
        let norm = status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !norm.isEmpty else { return false }
        let inactive: Set<String> = ["completed", "done", "cancelled", "canceled", "idle", "stopped"]
        return !inactive.contains(norm)
    }
}

public struct ProviderNativeCapabilitiesSnapshot: Codable, Sendable, Equatable {
    public let provider: String
    public let source: String?
    public let availableCommands: [ProviderSlashCommand]
    public let availableModes: [ProviderMode]
    public var currentModeId: String?
    public var extraConfigOptions: [ProviderExtraConfigOption]
    public let supportsCompact: Bool
    public let goalState: SessionNativeGoalState?
    public let updatedAt: Int64

    public init(
        provider: String,
        source: String? = "live",
        availableCommands: [ProviderSlashCommand] = [],
        availableModes: [ProviderMode] = [],
        currentModeId: String? = nil,
        extraConfigOptions: [ProviderExtraConfigOption] = [],
        supportsCompact: Bool = false,
        goalState: SessionNativeGoalState? = nil,
        updatedAt: Int64 = 0
    ) {
        self.provider = provider
        self.source = source
        self.availableCommands = availableCommands
        self.availableModes = availableModes
        self.currentModeId = currentModeId
        self.extraConfigOptions = extraConfigOptions
        self.supportsCompact = supportsCompact
        self.goalState = goalState
        self.updatedAt = updatedAt
    }

    private enum CodingKeys: String, CodingKey {
        case provider, source, availableCommands, availableModes, currentModeId, extraConfigOptions, supportsCompact, goalState, updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.provider = (try? c.decode(String.self, forKey: .provider)) ?? ""
        self.source = try? c.decodeIfPresent(String.self, forKey: .source)
        self.availableCommands = (try? c.decode([ProviderSlashCommand].self, forKey: .availableCommands)) ?? []
        self.availableModes = (try? c.decode([ProviderMode].self, forKey: .availableModes)) ?? []
        self.currentModeId = try? c.decodeIfPresent(String.self, forKey: .currentModeId)
        self.extraConfigOptions = (try? c.decode([ProviderExtraConfigOption].self, forKey: .extraConfigOptions)) ?? []
        self.supportsCompact = (try? c.decode(Bool.self, forKey: .supportsCompact)) ?? false
        self.goalState = try? c.decodeIfPresent(SessionNativeGoalState.self, forKey: .goalState)
        self.updatedAt = (try? c.decode(Int64.self, forKey: .updatedAt)) ?? 0
    }

    public var isFallbackSource: Bool {
        source?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "fallback"
    }

    public var hasPlanMode: Bool {
        availableModes.contains(where: { $0.semantic == .plan || $0.id.lowercased() == "plan" })
    }

    public var supportsPlanToggle: Bool {
        hasPlanMode && togglePlanTargetModeId != nil
    }

    /// Only orthogonal non-permission, non-plan workflow modes (`semantic == .custom`).
    public var customWorkflowModes: [ProviderMode] {
        availableModes.filter { !$0.semantic.isPermissionShadowed && $0.semantic == .custom }
    }

    public var defaultFallbackModeId: String {
        availableModes.first(where: { $0.semantic == .default })?.id
            ?? availableModes.first(where: { !$0.requiresWritePermission && $0.semantic != .plan && $0.semantic != .custom })?.id
            ?? "default"
    }

    public var currentMode: ProviderMode? {
        guard !availableModes.isEmpty else { return nil }
        if let cid = currentModeId?.trimmingCharacters(in: .whitespacesAndNewlines), !cid.isEmpty {
            if let exact = availableModes.first(where: { $0.id.caseInsensitiveCompare(cid) == .orderedSame }) {
                return exact
            }
        }
        return availableModes.first(where: { $0.semantic == .default }) ?? availableModes.first
    }

    public var isPlanMode: Bool {
        currentMode?.semantic == .plan
    }

    public var togglePlanTargetModeId: String? {
        guard let planMode = availableModes.first(where: { $0.semantic == .plan || $0.id.lowercased() == "plan" }) else {
            return nil
        }
        if isPlanMode {
            let fallback = availableModes.first(where: { $0.semantic == .default })
                ?? availableModes.first(where: { $0.id != planMode.id && !$0.requiresWritePermission })
                ?? availableModes.first(where: { $0.id != planMode.id })
            return fallback?.id ?? "default"
        }
        return planMode.id
    }

    public var hasActiveExtraConfigOption: Bool {
        extraConfigOptions.contains(where: { $0.isNonDefaultActive })
    }

    /// Filters native commands for the `/` bottom sheet:
    /// - Strictly hides `action == .blocked` and `action == .nousRemap` (unless searched).
    /// - Tier 1 (`workflow`) & Tier 2 (`info`) always show in `primary`.
    /// - Tier 3 (`skill`) is hidden when `query` is empty unless `includeSkillsWhenEmpty` is true.
    /// - Matches `name`, `description`, and `semanticTags` (e.g. "review" -> "code-review", "quota" -> "status").
    public func filteredCommands(
        query: String,
        includeSkillsWhenEmpty: Bool = false
    ) -> (primary: [ProviderSlashCommand], skills: [ProviderSlashCommand]) {
        let q = query
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            .lowercased()

        func matches(_ cmd: ProviderSlashCommand) -> Bool {
            if q.isEmpty { return true }
            if cmd.name.lowercased().contains(q) { return true }
            if cmd.description.lowercased().contains(q) { return true }
            if cmd.semanticTags.contains(where: { $0.lowercased().contains(q) || q.contains($0.lowercased()) }) {
                return true
            }
            return false
        }

        var primary: [ProviderSlashCommand] = []
        var skills: [ProviderSlashCommand] = []

        for cmd in availableCommands {
            if cmd.action == .blocked { continue }
            if cmd.action == .nousRemap {
                if !q.isEmpty && matches(cmd) {
                    primary.append(cmd)
                }
                continue
            }
            if cmd.tier == .skill {
                if (!q.isEmpty || includeSkillsWhenEmpty) && matches(cmd) {
                    skills.append(cmd)
                }
                continue
            }
            if (cmd.tier == .workflow || cmd.tier == .info) && matches(cmd) {
                primary.append(cmd)
            }
        }
        return (primary, skills)
    }

    public func filteredCommands(query: String) -> (primary: [ProviderSlashCommand], skills: [ProviderSlashCommand]) {
        filteredCommands(query: query, includeSkillsWhenEmpty: false)
    }

    /// Returns true if the given command duplicates the dedicated `/plan` mode toggle entry.
    public static func isPlanToggleCommand(_ cmd: ProviderSlashCommand) -> Bool {
        let lower = cmd.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if lower == "plan" && cmd.action == .modeToggle {
            return true
        }
        if cmd.action == .modeToggle && cmd.semanticTags.contains(where: { $0.lowercased() == "plan" }) {
            return true
        }
        return false
    }

    public func merged(with incoming: ProviderNativeCapabilitiesSnapshot) -> ProviderNativeCapabilitiesSnapshot {
        let incomingSource = incoming.source ?? "live"
        let upgradingFromFallback = isFallbackSource && incomingSource.lowercased() != "fallback"
        return ProviderNativeCapabilitiesSnapshot(
            provider: incoming.provider.isEmpty ? provider : incoming.provider,
            source: incomingSource,
            availableCommands: (upgradingFromFallback || !incoming.availableCommands.isEmpty) ? incoming.availableCommands : availableCommands,
            availableModes: (upgradingFromFallback || !incoming.availableModes.isEmpty) ? incoming.availableModes : availableModes,
            currentModeId: incoming.currentModeId ?? currentModeId,
            extraConfigOptions: (upgradingFromFallback || !incoming.extraConfigOptions.isEmpty) ? incoming.extraConfigOptions : extraConfigOptions,
            supportsCompact: upgradingFromFallback ? incoming.supportsCompact : (incoming.supportsCompact || supportsCompact),
            goalState: incoming.goalState ?? goalState,
            updatedAt: max(updatedAt, incoming.updatedAt)
        )
    }

    public var providerShortBadge: String {
        let norm = provider.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if norm.contains("antigravity") || norm == "agy" || norm.hasPrefix("agy-") || norm.contains("gemini") {
            return "AGY"
        }
        if norm.contains("claude") { return "Claude" }
        if norm.contains("codex") || norm.contains("openai") { return "Codex" }
        if norm.contains("opencode") { return "OpenCode" }
        return provider.isEmpty ? "ACP" : String(provider.prefix(12))
    }
}

public struct SessionNativeMetaUpdate: Sendable, Equatable {
    public let nodeId: String?
    public let sessionId: String?
    public let provider: String
    public let snapshot: ProviderNativeCapabilitiesSnapshot

    public init(
        nodeId: String? = nil,
        sessionId: String? = nil,
        provider: String,
        snapshot: ProviderNativeCapabilitiesSnapshot
    ) {
        self.nodeId = nodeId
        self.sessionId = sessionId
        self.provider = provider
        self.snapshot = snapshot
    }
}

public struct SessionSetModeResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let currentModeId: String
    public let appliedLive: Bool?
    public let reason: String?
    public let snapshot: ProviderNativeCapabilitiesSnapshot?
}

public struct SessionSetConfigOptionResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let configId: String
    public let value: String
    public let appliedLive: Bool?
    public let reason: String?
    public let snapshot: ProviderNativeCapabilitiesSnapshot?
}

public struct SessionCompactResponse: Codable, Sendable, Equatable {
    public let sessionId: String?
    public let turnIndex: Int?
    public let runId: String?
}
