import Foundation

/// Interactive iOS `UNNotificationCategory` identifiers aligned with Hub `NodeHttp2ApnsProvider`.
public enum NousNotificationCategoryID {
    /// Soft L2 approval: exposes background `ALLOW_ONCE` and `DENY` (both `.authenticationRequired`).
    public static let approvalSoftL2 = "NOUS_APPROVAL_SOFT_L2"
    /// Hard L2 approval (and missing/unknown riskTier fail-safe): strictly foreground `REVIEW_IN_APP` only!
    public static let approvalHardL2 = "NOUS_APPROVAL_HARD_L2"
    /// Decision prompt: exposes inline text `QUICK_REPLY` and foreground `OPEN_OPTIONS`.
    public static let decisionPrompt = "NOUS_DECISION_PROMPT"
}

/// Interactive iOS `UNNotificationAction` identifiers.
public enum NousNotificationActionID {
    public static let allowOnce = "ALLOW_ONCE"
    public static let deny = "DENY"
    public static let reviewInApp = "REVIEW_IN_APP"
    public static let quickReply = "QUICK_REPLY"
    public static let openOptions = "OPEN_OPTIONS"
    /// Matches Apple `UNNotificationDefaultActionIdentifier` for pure SwiftPM testing.
    public static let defaultTap = "com.apple.UNNotificationDefaultActionIdentifier"
    /// Matches Apple `UNNotificationDismissActionIdentifier` for pure SwiftPM testing.
    public static let dismiss = "com.apple.UNNotificationDismissActionIdentifier"
}

/// Platform-neutral mirror of `UNNotificationActionOptions` so `NousCore` SwiftPM tests can verify
/// exact security flags (`.authenticationRequired`, `.destructive`, `.foreground`) without UIKit/UN imports.
public struct NousNotificationActionOptions: OptionSet, Sendable, Equatable, Hashable {
    public let rawValue: Int

    public init(rawValue: Int) {
        self.rawValue = rawValue
    }

    public static let authenticationRequired = NousNotificationActionOptions(rawValue: 1 << 0)
    public static let destructive = NousNotificationActionOptions(rawValue: 1 << 1)
    public static let foreground = NousNotificationActionOptions(rawValue: 1 << 2)
}

public struct NousNotificationActionSpec: Sendable, Equatable, Hashable {
    public let identifier: String
    public let titleEn: String
    public let titleZh: String
    public let options: NousNotificationActionOptions
    public let isTextInput: Bool
    public let textInputButtonTitleEn: String?
    public let textInputButtonTitleZh: String?
    public let textInputPlaceholderEn: String?
    public let textInputPlaceholderZh: String?

    public init(
        identifier: String,
        titleEn: String,
        titleZh: String,
        options: NousNotificationActionOptions,
        isTextInput: Bool = false,
        textInputButtonTitleEn: String? = nil,
        textInputButtonTitleZh: String? = nil,
        textInputPlaceholderEn: String? = nil,
        textInputPlaceholderZh: String? = nil
    ) {
        self.identifier = identifier
        self.titleEn = titleEn
        self.titleZh = titleZh
        self.options = options
        self.isTextInput = isTextInput
        self.textInputButtonTitleEn = textInputButtonTitleEn
        self.textInputButtonTitleZh = textInputButtonTitleZh
        self.textInputPlaceholderEn = textInputPlaceholderEn
        self.textInputPlaceholderZh = textInputPlaceholderZh
    }
}

public struct NousNotificationCategorySpec: Sendable, Equatable, Hashable {
    public let identifier: String
    public let actions: [NousNotificationActionSpec]

    public init(identifier: String, actions: [NousNotificationActionSpec]) {
        self.identifier = identifier
        self.actions = actions
    }
}

/// Normalized, `Sendable` metadata extracted from either a remote APNs `userInfo` (`userInfo["nous"]`)
/// or a local `UNNotificationContent.userInfo` dictionary.
public struct NousNotificationPayload: Sendable, Equatable {
    public let categoryId: String?
    public let hubId: String?
    public let sessionId: String?
    public let kind: String?
    public let entityId: String?
    public let approvalId: String?
    public let decisionId: String?
    public let riskTier: String?
    public let deepLink: String?

    public init(
        categoryId: String? = nil,
        hubId: String? = nil,
        sessionId: String? = nil,
        kind: String? = nil,
        entityId: String? = nil,
        approvalId: String? = nil,
        decisionId: String? = nil,
        riskTier: String? = nil,
        deepLink: String? = nil
    ) {
        self.categoryId = Self.clean(categoryId)
        self.hubId = Self.clean(hubId)
        self.sessionId = Self.clean(sessionId)
        self.kind = Self.clean(kind)
        self.entityId = Self.clean(entityId)
        self.approvalId = Self.clean(approvalId)
        self.decisionId = Self.clean(decisionId)
        self.riskTier = Self.clean(riskTier)
        self.deepLink = Self.clean(deepLink)
    }

    private static func clean(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    private static func stringValue(in dict: [AnyHashable: Any]?, key: String) -> String? {
        guard let dict else { return nil }
        if let str = dict[key] as? String {
            return clean(str)
        }
        return nil
    }

    /// Parses both remote APNs payloads (nested under `"nous"`) and local notifications (top-level keys).
    public static func parse(categoryId: String?, userInfo: [AnyHashable: Any]) -> NousNotificationPayload {
        let nested = userInfo["nous"] as? [AnyHashable: Any]

        func pick(_ keys: String...) -> String? {
            for k in keys {
                if let val = stringValue(in: nested, key: k) { return val }
                if let val = stringValue(in: userInfo, key: k) { return val }
            }
            return nil
        }

        let deepLink = pick("deepLink", "deepLinkUrl", "url")
        var hubId = pick("hubId", "hub")
        var sessionId = pick("sessionId", "session")
        var kind = pick("kind")
        var entityId = pick("entityId")

        if let deepLink, let url = URL(string: deepLink), let comps = URLComponents(url: url, resolvingAgainstBaseURL: false) {
            let items = comps.queryItems ?? []
            func queryValue(_ name: String) -> String? {
                clean(items.first(where: { $0.name == name })?.value)
            }
            hubId = hubId ?? queryValue("hub")
            sessionId = sessionId ?? queryValue("session")
            kind = kind ?? queryValue("kind")
            entityId = entityId ?? queryValue("entityId")
        }

        let explicitApprovalId = pick("approvalId")
        let explicitDecisionId = pick("decisionId")
        let resolvedCategory = clean(categoryId) ?? {
            if let aps = userInfo["aps"] as? [AnyHashable: Any],
               let cat = aps["category"] as? String {
                return clean(cat)
            }
            return nil
        }()

        let effectiveApprovalId: String? = explicitApprovalId
            ?? ((kind == "approval_req"
                || resolvedCategory == NousNotificationCategoryID.approvalSoftL2
                || resolvedCategory == NousNotificationCategoryID.approvalHardL2) ? entityId : nil)
        let effectiveDecisionId: String? = explicitDecisionId
            ?? ((kind == "decision_requested"
                || resolvedCategory == NousNotificationCategoryID.decisionPrompt) ? entityId : nil)

        return NousNotificationPayload(
            categoryId: resolvedCategory,
            hubId: hubId,
            sessionId: sessionId,
            kind: kind,
            entityId: entityId,
            approvalId: effectiveApprovalId,
            decisionId: effectiveDecisionId,
            riskTier: pick("riskTier"),
            deepLink: deepLink
        )
    }

    /// True ONLY when `riskTier` is explicitly `"soft_l2"` AND category is NOT `NOUS_APPROVAL_HARD_L2`.
    /// Fail-safe: missing, unknown, or `"hard_l2"` riskTier ALWAYS returns `false`.
    public var isExplicitSoftL2: Bool {
        guard categoryId != NousNotificationCategoryID.approvalHardL2 else {
            return false
        }
        return riskTier?.lowercased() == "soft_l2"
    }

    public var resolvedDeepLinkURL: URL? {
        if let deepLink, let url = URL(string: deepLink) {
            return url
        }
        guard hubId != nil || sessionId != nil || kind != nil else {
            return nil
        }
        var comps = URLComponents()
        comps.scheme = "nous"
        comps.host = "open"
        var items: [URLQueryItem] = []
        if let hubId { items.append(URLQueryItem(name: "hub", value: hubId)) }
        if let sessionId { items.append(URLQueryItem(name: "session", value: sessionId)) }
        if let kind { items.append(URLQueryItem(name: "kind", value: kind)) }
        if let entityId { items.append(URLQueryItem(name: "entityId", value: entityId)) }
        comps.queryItems = items
        return comps.url
    }

    public var prefersNeedsYouTab: Bool {
        if categoryId == NousNotificationCategoryID.approvalSoftL2
            || categoryId == NousNotificationCategoryID.approvalHardL2
            || categoryId == NousNotificationCategoryID.decisionPrompt {
            return true
        }
        return kind == "approval_req"
            || kind == "decision_requested"
            || kind == "browser_takeover_req"
            || kind == "terminal_attention_opened"
    }
}

/// Pure, strongly-typed outcome of handling a lock-screen or banner notification response.
public enum NousNotificationParsedAction: Sendable, Equatable {
    case resolveSoftApproval(
        hubId: String?,
        sessionId: String?,
        approvalId: String,
        decision: ApprovalDecision
    )
    case quickReplyDecision(
        hubId: String?,
        sessionId: String?,
        decisionId: String,
        text: String
    )
    case openForeground(
        hubId: String?,
        sessionId: String?,
        deepLinkUrl: URL?,
        prefersNeedsYouTab: Bool
    )
    case ignored
}

/// Pure, SwiftPM-testable specification & parser for iOS Lock-Screen interactive notification actions.
public enum NousNotificationProtocol {
    /// Declarative specification of all interactive `UNNotificationCategory` registrations.
    ///
    /// Security invariant: `NOUS_APPROVAL_HARD_L2` exposes ONLY a single foreground
    /// `.authenticationRequired` + `.foreground` action (`REVIEW_IN_APP`) and ZERO background approve actions.
    public static let categorySpecs: [NousNotificationCategorySpec] = [
        NousNotificationCategorySpec(
            identifier: NousNotificationCategoryID.approvalSoftL2,
            actions: [
                NousNotificationActionSpec(
                    identifier: NousNotificationActionID.allowOnce,
                    titleEn: "Allow Once",
                    titleZh: "单次允许",
                    options: [.authenticationRequired]
                ),
                NousNotificationActionSpec(
                    identifier: NousNotificationActionID.deny,
                    titleEn: "Deny",
                    titleZh: "拒绝",
                    options: [.destructive, .authenticationRequired]
                ),
            ]
        ),
        NousNotificationCategorySpec(
            identifier: NousNotificationCategoryID.approvalHardL2,
            actions: [
                NousNotificationActionSpec(
                    identifier: NousNotificationActionID.reviewInApp,
                    titleEn: "Review in App",
                    titleZh: "前往 App 审查",
                    options: [.authenticationRequired, .foreground]
                ),
            ]
        ),
        NousNotificationCategorySpec(
            identifier: NousNotificationCategoryID.decisionPrompt,
            actions: [
                NousNotificationActionSpec(
                    identifier: NousNotificationActionID.quickReply,
                    titleEn: "Quick Reply",
                    titleZh: "快速回复",
                    options: [.authenticationRequired],
                    isTextInput: true,
                    textInputButtonTitleEn: "Send",
                    textInputButtonTitleZh: "发送",
                    textInputPlaceholderEn: "Type decision reply…",
                    textInputPlaceholderZh: "输入决策回复…"
                ),
                NousNotificationActionSpec(
                    identifier: NousNotificationActionID.openOptions,
                    titleEn: "Open Options",
                    titleZh: "查看选项",
                    options: [.foreground]
                ),
            ]
        ),
    ]

    public static func categorySpec(for identifier: String) -> NousNotificationCategorySpec? {
        categorySpecs.first(where: { $0.identifier == identifier })
    }

    /// Maps an in-app `MobileAlertItem` to its lock-screen interactive category identifier.
    public static func categoryIdentifier(for alert: MobileAlertItem) -> String? {
        switch alert.kind {
        case .approvalReq:
            return alert.isHardL2
                ? NousNotificationCategoryID.approvalHardL2
                : NousNotificationCategoryID.approvalSoftL2
        case .decisionRequested:
            return NousNotificationCategoryID.decisionPrompt
        default:
            return nil
        }
    }

    /// Parses a notification response into a safe, typed action.
    ///
    /// Defensive invariant: even if a malformed or spoofed notification attempts to fire `ALLOW_ONCE`
    /// or `DENY` with `riskTier == "hard_l2"`, missing `riskTier`, or category `NOUS_APPROVAL_HARD_L2`,
    /// this parser strictly refuses background resolution and falls back to `.openForeground(...)`.
    public static func parseAction(
        actionIdentifier: String,
        categoryIdentifier: String?,
        userInfo: [AnyHashable: Any],
        userText: String? = nil
    ) -> NousNotificationParsedAction {
        let payload = NousNotificationPayload.parse(categoryId: categoryIdentifier, userInfo: userInfo)
        return parseAction(actionIdentifier: actionIdentifier, payload: payload, userText: userText)
    }

    public static func parseAction(
        actionIdentifier: String,
        payload: NousNotificationPayload,
        userText: String? = nil
    ) -> NousNotificationParsedAction {
        if actionIdentifier == NousNotificationActionID.dismiss {
            return .ignored
        }

        switch actionIdentifier {
        case NousNotificationActionID.allowOnce:
            guard payload.categoryId == NousNotificationCategoryID.approvalSoftL2,
                  payload.isExplicitSoftL2,
                  let approvalId = payload.approvalId else {
                // Defensive Hard L2 / unknown-tier rejection: force foreground review
                return .openForeground(
                    hubId: payload.hubId,
                    sessionId: payload.sessionId,
                    deepLinkUrl: payload.resolvedDeepLinkURL,
                    prefersNeedsYouTab: true
                )
            }
            return .resolveSoftApproval(
                hubId: payload.hubId,
                sessionId: payload.sessionId,
                approvalId: approvalId,
                decision: .allowOnce
            )

        case NousNotificationActionID.deny:
            guard payload.categoryId == NousNotificationCategoryID.approvalSoftL2,
                  payload.isExplicitSoftL2,
                  let approvalId = payload.approvalId else {
                return .openForeground(
                    hubId: payload.hubId,
                    sessionId: payload.sessionId,
                    deepLinkUrl: payload.resolvedDeepLinkURL,
                    prefersNeedsYouTab: true
                )
            }
            return .resolveSoftApproval(
                hubId: payload.hubId,
                sessionId: payload.sessionId,
                approvalId: approvalId,
                decision: .reject
            )

        case NousNotificationActionID.quickReply:
            let trimmed = userText?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard payload.categoryId == NousNotificationCategoryID.decisionPrompt,
                  let decisionId = payload.decisionId,
                  !trimmed.isEmpty else {
                return .openForeground(
                    hubId: payload.hubId,
                    sessionId: payload.sessionId,
                    deepLinkUrl: payload.resolvedDeepLinkURL,
                    prefersNeedsYouTab: true
                )
            }
            return .quickReplyDecision(
                hubId: payload.hubId,
                sessionId: payload.sessionId,
                decisionId: decisionId,
                text: trimmed
            )

        case NousNotificationActionID.reviewInApp,
             NousNotificationActionID.openOptions:
            return .openForeground(
                hubId: payload.hubId,
                sessionId: payload.sessionId,
                deepLinkUrl: payload.resolvedDeepLinkURL,
                prefersNeedsYouTab: true
            )

        default:
            return .openForeground(
                hubId: payload.hubId,
                sessionId: payload.sessionId,
                deepLinkUrl: payload.resolvedDeepLinkURL,
                prefersNeedsYouTab: payload.prefersNeedsYouTab
            )
        }
    }
}
