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

    /// True for CLI permission-tier modes shadowed by Nous's canonical `SessionPermissionMode` (`full_access` / `auto_edit` / `ask` / `read_only`).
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

public struct ProviderCapabilityModelOption: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let label: String
    public let description: String?
    public let contextWindowTokens: Int?
    public let supportedEfforts: [String]?
    public let supportsEffort: Bool?

    public init(
        id: String,
        label: String,
        description: String? = nil,
        contextWindowTokens: Int? = nil,
        supportedEfforts: [String]? = nil,
        supportsEffort: Bool? = nil
    ) {
        self.id = id
        self.label = label
        self.description = description
        self.contextWindowTokens = contextWindowTokens
        self.supportedEfforts = supportedEfforts
        self.supportsEffort = supportsEffort
    }

    private enum CodingKeys: String, CodingKey {
        case id, label, description, contextWindowTokens, supportedEfforts, supportsEffort
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.label = (try? c.decode(String.self, forKey: .label)) ?? self.id
        self.description = try? c.decodeIfPresent(String.self, forKey: .description)
        self.contextWindowTokens = try? c.decodeIfPresent(Int.self, forKey: .contextWindowTokens)
        self.supportedEfforts = try? c.decodeIfPresent([String].self, forKey: .supportedEfforts)
        self.supportsEffort = try? c.decodeIfPresent(Bool.self, forKey: .supportsEffort)
    }
}

public struct ResolvedEffortSupport: Sendable, Equatable {
    public let supportsEffort: Bool
    public let supportedEfforts: [String]

    public init(supportsEffort: Bool, supportedEfforts: [String]) {
        self.supportsEffort = supportsEffort
        self.supportedEfforts = supportedEfforts
    }
}

public enum DirectTypedSlashAction: Sendable, Equatable {
    case compact
    case togglePlan(targetModeId: String?)
    case newSession
    case openModelMenu
    case openRename
    case sendImmediate(command: String)
    case blocked(command: String, description: String)
}

public struct ProviderNativeCapabilitiesSnapshot: Codable, Sendable, Equatable {
    public let provider: String
    public let source: String?
    public let availableCommands: [ProviderSlashCommand]
    public let availableModes: [ProviderMode]
    public var currentModeId: String?
    public var extraConfigOptions: [ProviderExtraConfigOption]
    public let availableModels: [ProviderCapabilityModelOption]?
    public let availableEfforts: [String]?
    public let supportsEffort: Bool?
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
        availableModels: [ProviderCapabilityModelOption]? = nil,
        availableEfforts: [String]? = nil,
        supportsEffort: Bool? = nil,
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
        self.availableModels = availableModels
        self.availableEfforts = availableEfforts
        self.supportsEffort = supportsEffort
        self.supportsCompact = supportsCompact
        self.goalState = goalState
        self.updatedAt = updatedAt
    }

    private enum CodingKeys: String, CodingKey {
        case provider, source, availableCommands, availableModes, currentModeId, extraConfigOptions, availableModels, availableEfforts, supportsEffort, supportsCompact, goalState, updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.provider = (try? c.decode(String.self, forKey: .provider)) ?? ""
        self.source = try? c.decodeIfPresent(String.self, forKey: .source)
        self.availableCommands = (try? c.decode([ProviderSlashCommand].self, forKey: .availableCommands)) ?? []
        self.availableModes = (try? c.decode([ProviderMode].self, forKey: .availableModes)) ?? []
        self.currentModeId = try? c.decodeIfPresent(String.self, forKey: .currentModeId)
        self.extraConfigOptions = (try? c.decode([ProviderExtraConfigOption].self, forKey: .extraConfigOptions)) ?? []
        self.availableModels = try? c.decodeIfPresent([ProviderCapabilityModelOption].self, forKey: .availableModels)
        self.availableEfforts = try? c.decodeIfPresent([String].self, forKey: .availableEfforts)
        self.supportsEffort = try? c.decodeIfPresent(Bool.self, forKey: .supportsEffort)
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

    private static let canonicalEffortOrder: [String] = [
        "off", "minimal", "low", "medium", "high", "xhigh", "max",
    ]

    public static func normalizeProviderId(_ provider: String) -> String {
        let trimmed = provider.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed == "claude-code-acp" ? "claude-acp" : trimmed
    }

    public static func normalizeEffortList(_ raw: [String]?) -> [String] {
        guard let raw, !raw.isEmpty else { return [] }
        var seen = Set<String>()
        for item in raw {
            let lower = item.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let mapped = (lower == "none") ? "off" : lower
            if canonicalEffortOrder.contains(mapped) {
                seen.insert(mapped)
            }
        }
        return canonicalEffortOrder.filter { seen.contains($0) }
    }

    public static func resolveEffortSupport(
        providerId: String,
        modelId: String,
        providerCatalog: [ProviderCatalogEntry] = [],
        nativeCapabilities: ProviderNativeCapabilitiesSnapshot? = nil
    ) -> ResolvedEffortSupport {
        let normProv = normalizeProviderId(providerId)
        let normModel = modelId.trimmingCharacters(in: .whitespacesAndNewlines)

        // 1. Prefer live native capabilities when matching the target provider
        if let caps = nativeCapabilities,
           normalizeProviderId(caps.provider) == normProv {
            if let snapModel = caps.availableModels?.first(where: { $0.id == normModel }) {
                if snapModel.supportsEffort == false ||
                    (snapModel.supportedEfforts != nil && snapModel.supportedEfforts!.isEmpty) {
                    return ResolvedEffortSupport(supportsEffort: false, supportedEfforts: [])
                }
                let efforts = normalizeEffortList(snapModel.supportedEfforts)
                if !efforts.isEmpty {
                    return ResolvedEffortSupport(supportsEffort: true, supportedEfforts: efforts)
                }
            }
            if caps.supportsEffort == false {
                return ResolvedEffortSupport(supportsEffort: false, supportedEfforts: [])
            }
            let provEfforts = normalizeEffortList(caps.availableEfforts)
            if !provEfforts.isEmpty {
                return ResolvedEffortSupport(supportsEffort: true, supportedEfforts: provEfforts)
            }
        }

        // 2. Fallback to Hub provider catalog metadata (includes per-model `supportedEfforts`/`supportsEffort`)
        if let entry = providerCatalog.first(where: { normalizeProviderId($0.id) == normProv }) {
            if let modelEntry = entry.models.first(where: { $0.id == normModel }) {
                if modelEntry.supportsEffort == false ||
                    (modelEntry.supportedEfforts != nil && modelEntry.supportedEfforts!.isEmpty) {
                    return ResolvedEffortSupport(supportsEffort: false, supportedEfforts: [])
                }
                let efforts = normalizeEffortList(modelEntry.supportedEfforts)
                if !efforts.isEmpty {
                    return ResolvedEffortSupport(supportsEffort: true, supportedEfforts: efforts)
                }
            }
            if entry.supportsEffort == false {
                return ResolvedEffortSupport(supportsEffort: false, supportedEfforts: [])
            }
            let entryEfforts = normalizeEffortList(entry.availableEfforts)
            if !entryEfforts.isEmpty {
                return ResolvedEffortSupport(supportsEffort: true, supportedEfforts: entryEfforts)
            }
        }

        // 3. Conservative provider-aware default before live discovery arrives
        let lowerProv = normProv.lowercased()
        if lowerProv == "pi" || lowerProv == "pi-acp" || lowerProv == "nous-pi-acp" {
            return ResolvedEffortSupport(
                supportsEffort: true,
                supportedEfforts: ["off", "minimal", "low", "medium", "high"]
            )
        }
        return ResolvedEffortSupport(
            supportsEffort: true,
            supportedEfforts: ["low", "medium", "high", "xhigh", "max"]
        )
    }

    /// Resolves direct-typed native slash commands (`/compact`, `/plan`, `/clear`, `/model`,
    /// `/effort`, `/rename`, or provider-advertised immediate/remap/mode commands) and Tier 4b
    /// blocked commands so tapping Send executes the native action or blocks unsafe CLI commands
    /// instead of sending literal slash text as a chat turn.
    public static func resolveDirectTypedSlashCommand(
        _ rawText: String,
        capabilities: ProviderNativeCapabilitiesSnapshot? = nil
    ) -> DirectTypedSlashAction? {
        let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("/") else { return nil }

        // Extract leading command token (for blocked Tier 4b matching even with arguments)
        let firstToken = String(trimmed.prefix(while: { !$0.isWhitespace }))
        guard firstToken.count >= 2 else { return nil }
        let cmdName = String(firstToken.dropFirst()).lowercased()
        guard cmdName.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "_" || $0 == "-") }) else {
            return nil
        }

        let matched = capabilities?.availableCommands.first(where: {
            $0.name.trimmingCharacters(in: CharacterSet(charactersIn: "/ ")).lowercased() == cmdName
        })

        // Always intercept Tier 4b blocked commands (with or without trailing arguments)
        if let matched, matched.tier == .blocked || matched.action == .blocked {
            let cleanName = matched.name.trimmingCharacters(in: CharacterSet(charactersIn: "/ "))
            return .blocked(command: "/\(cleanName)", description: matched.description)
        }

        // Single-token only for direct-typed workflow/remap/immediate commands (matching Web)
        guard firstToken == trimmed else { return nil }

        if let matched {
            switch matched.action {
            case .modeToggle:
                return .togglePlan(targetModeId: matched.targetModeId)
            case .immediate:
                if cmdName == "compact" || matched.semanticTags.contains(where: { $0.lowercased() == "compact" }) {
                    return .compact
                }
                let cleanName = matched.name.trimmingCharacters(in: CharacterSet(charactersIn: "/ "))
                return .sendImmediate(command: "/\(cleanName)")
            case .nousRemap:
                let target = (matched.remapTarget ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                if target == "/model" || target == "/effort" { return .openModelMenu }
                if target == "/rename" { return .openRename }
                if target == "/new" || target == "/clear" { return .newSession }
            case .promptPrefix, .blocked:
                break
            }
        }

        switch cmdName {
        case "compact":
            return (capabilities?.supportsCompact == false) ? nil : .compact
        case "plan":
            return (capabilities?.hasPlanMode == true) ? .togglePlan(targetModeId: nil) : nil
        case "clear":
            return .newSession
        case "model", "effort":
            return .openModelMenu
        case "rename":
            return .openRename
        default:
            return nil
        }
    }

    private static func mergeCapabilityModels(
        base: [ProviderCapabilityModelOption]?,
        incoming: [ProviderCapabilityModelOption]?
    ) -> [ProviderCapabilityModelOption]? {
        guard let incoming, !incoming.isEmpty else { return base }
        guard let base, !base.isEmpty else { return incoming }
        let baseById = Dictionary(uniqueKeysWithValues: base.map { ($0.id, $0) })
        return incoming.map { model in
            guard let prev = baseById[model.id] else { return model }
            return ProviderCapabilityModelOption(
                id: model.id,
                label: model.label,
                description: model.description ?? prev.description,
                contextWindowTokens: model.contextWindowTokens ?? prev.contextWindowTokens,
                supportedEfforts: model.supportedEfforts ?? prev.supportedEfforts,
                supportsEffort: model.supportsEffort ?? prev.supportsEffort
            )
        }
    }

    public func merged(with incoming: ProviderNativeCapabilitiesSnapshot) -> ProviderNativeCapabilitiesSnapshot {
        let incomingSource = incoming.source ?? "live"
        let upgradingFromFallback = isFallbackSource && incomingSource.lowercased() != "fallback"
        let mergedModels = upgradingFromFallback
            ? (incoming.availableModels ?? availableModels)
            : Self.mergeCapabilityModels(base: availableModels, incoming: incoming.availableModels)
        let mergedSupportsEffort: Bool? = {
            if let explicit = incoming.supportsEffort { return explicit }
            if let incomingEfforts = incoming.availableEfforts, !incomingEfforts.isEmpty { return true }
            return upgradingFromFallback ? nil : supportsEffort
        }()
        let mergedAvailableEfforts: [String]? = {
            if mergedSupportsEffort == false { return nil }
            if let incomingEfforts = incoming.availableEfforts, !incomingEfforts.isEmpty {
                return incomingEfforts
            }
            return upgradingFromFallback ? nil : availableEfforts
        }()
        return ProviderNativeCapabilitiesSnapshot(
            provider: incoming.provider.isEmpty ? provider : incoming.provider,
            source: incomingSource,
            availableCommands: (upgradingFromFallback || !incoming.availableCommands.isEmpty) ? incoming.availableCommands : availableCommands,
            availableModes: (upgradingFromFallback || !incoming.availableModes.isEmpty) ? incoming.availableModes : availableModes,
            currentModeId: incoming.currentModeId ?? currentModeId,
            extraConfigOptions: (upgradingFromFallback || !incoming.extraConfigOptions.isEmpty) ? incoming.extraConfigOptions : extraConfigOptions,
            availableModels: mergedModels,
            availableEfforts: mergedAvailableEfforts,
            supportsEffort: mergedSupportsEffort,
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
        if norm == "pi" || norm == "pi-acp" || norm == "nous-pi-acp" || norm.hasPrefix("pi-") {
            return "Pi"
        }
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
