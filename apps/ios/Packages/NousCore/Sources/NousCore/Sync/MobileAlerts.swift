import Foundation

/// Structured local/in-app alert produced from live Hub durable events or inbox deltas.
public struct MobileAlertItem: Sendable, Equatable, Identifiable {
    public let id: String
    public let dedupeKey: String
    public let kind: MobilePushEventKind
    public let hubId: String
    public let sessionId: String
    public let title: String
    public let body: String
    public let isUrgent: Bool
    public let deepLinkUrl: String
    public let timestampMs: Int64

    public init(
        id: String = UUID().uuidString,
        dedupeKey: String,
        kind: MobilePushEventKind,
        hubId: String,
        sessionId: String,
        title: String,
        body: String,
        isUrgent: Bool,
        deepLinkUrl: String,
        timestampMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) {
        self.id = id
        self.dedupeKey = dedupeKey
        self.kind = kind
        self.hubId = hubId
        self.sessionId = sessionId
        self.title = title
        self.body = body
        self.isUrgent = isUrgent
        self.deepLinkUrl = deepLinkUrl
        self.timestampMs = timestampMs
    }

    public var prefersNeedsYouTab: Bool {
        kind == .approvalReq || kind == .decisionRequested
    }

    public static func buildDeepLink(
        scheme: String = "nous",
        hubId: String,
        sessionId: String,
        kind: MobilePushEventKind
    ) -> String {
        var comps = URLComponents()
        comps.scheme = scheme
        comps.host = "open"
        var items: [URLQueryItem] = []
        if !hubId.isEmpty {
            items.append(URLQueryItem(name: "hub", value: hubId))
        }
        if !sessionId.isEmpty {
            items.append(URLQueryItem(name: "session", value: sessionId))
        }
        items.append(URLQueryItem(name: "kind", value: kind.rawValue))
        comps.queryItems = items
        return comps.url?.absoluteString ?? "\(scheme)://open?kind=\(kind.rawValue)"
    }
}

/// Stateful, bounded deduplicator and alert builder for live WS durable events and inbox snapshots.
/// Seeds already-pending items on first hydration per Hub so cold-launch/reconnect never spams stale alerts.
public struct MobileAlertTracker: Sendable {
    private let maxTrackedKeys: Int
    private var seededHubId: String?
    private var seenKeySet: Set<String> = []
    private var seenKeyOrder: [String] = []

    public init(maxTrackedKeys: Int = 256) {
        self.maxTrackedKeys = max(32, maxTrackedKeys)
    }

    public mutating func reset(for hubId: String? = nil) {
        seededHubId = nil
        seenKeySet.removeAll()
        seenKeyOrder.removeAll()
        if let hubId, hubId.isEmpty {
            seededHubId = nil
        }
    }

    /// Evaluates a freshly synced snapshot. On the first snapshot for `hubId`, seeds existing
    /// pending approvals/decisions silently; on subsequent snapshots, returns newly arrived items.
    public mutating func ingestSnapshot(
        _ snapshot: CachedHubSnapshot,
        hubId: String
    ) -> [MobileAlertItem] {
        guard !hubId.isEmpty else { return [] }

        if seededHubId != hubId {
            seededHubId = hubId
            for appr in snapshot.inbox.pendingApprovals {
                _ = markSeen("approval:\(appr.approvalId)")
            }
            for dec in snapshot.inbox.pendingDecisions {
                _ = markSeen("decision:\(dec.id)")
            }
            return []
        }

        var emitted: [MobileAlertItem] = []
        let botsById = Dictionary(snapshot.bots.map { ($0.id, $0) }, uniquingKeysWith: { _, newer in newer })

        for appr in snapshot.inbox.pendingApprovals {
            let key = "approval:\(appr.approvalId)"
            guard markSeen(key) else { continue }
            let botName = appr.botId.flatMap { botsById[$0]?.name } ?? "Nous"
            let title = appr.isHardL2
                ? "Hard L2 Approval · \(botName)"
                : "Approval Needed · \(botName)"
            let body = sanitizePreview(appr.summary.isEmpty ? "Approval required for \(appr.toolName)" : appr.summary)
            emitted.append(MobileAlertItem(
                dedupeKey: key,
                kind: .approvalReq,
                hubId: hubId,
                sessionId: appr.sessionId,
                title: sanitizePreview(title, maxLength: 90),
                body: body,
                isUrgent: true,
                deepLinkUrl: MobileAlertItem.buildDeepLink(hubId: hubId, sessionId: appr.sessionId, kind: .approvalReq),
                timestampMs: appr.createdAt
            ))
        }

        for dec in snapshot.inbox.pendingDecisions {
            let key = "decision:\(dec.id)"
            guard markSeen(key) else { continue }
            let botName = dec.botName ?? botsById[dec.botId]?.name ?? "Nous"
            let title = "\(dec.title.isEmpty ? "Decision Needed" : dec.title) · \(botName)"
            let body = sanitizePreview(dec.question.isEmpty ? "An agent is waiting for your decision." : dec.question)
            emitted.append(MobileAlertItem(
                dedupeKey: key,
                kind: .decisionRequested,
                hubId: hubId,
                sessionId: dec.sessionId,
                title: sanitizePreview(title, maxLength: 90),
                body: body,
                isUrgent: true,
                deepLinkUrl: MobileAlertItem.buildDeepLink(hubId: hubId, sessionId: dec.sessionId, kind: .decisionRequested),
                timestampMs: dec.createdAt
            ))
        }

        return emitted
    }

    /// Evaluates a single live durable event received over `/ws/ui`.
    public mutating func ingestDurableEvent(
        _ event: SessionEvent,
        hubId: String,
        sessions: [SessionSummary],
        bots: [BotSummary]
    ) -> MobileAlertItem? {
        guard !hubId.isEmpty else { return nil }
        let session = sessions.first(where: { $0.id == event.sessionId })
        let botName = session.flatMap { s in bots.first(where: { $0.id == s.botId })?.name } ?? "Nous"
        let sessionLabel = session?.title.flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : "\(botName) · \($0)" } ?? botName

        switch event.kind {
        case "approval_req":
            let approvalId = event.payload["approvalId"]?.stringValue
            let key = approvalId.map { "approval:\($0)" } ?? "event:\(event.id)"
            guard markSeen(key) else { return nil }
            let tool = event.payload["toolName"]?.stringValue ?? "Tool"
            let rawSummary = event.payload["summary"]?.stringValue ?? "Approval required for \(tool)"
            let isHardL2 = (event.payload["riskTier"]?.stringValue == "hard_l2")
                || (event.payload["denyAllowSession"]?.boolValue == true)
            return MobileAlertItem(
                dedupeKey: key,
                kind: .approvalReq,
                hubId: hubId,
                sessionId: event.sessionId,
                title: sanitizePreview(isHardL2 ? "Hard L2 Approval · \(botName)" : "Approval Needed · \(botName)", maxLength: 90),
                body: sanitizePreview(rawSummary),
                isUrgent: true,
                deepLinkUrl: MobileAlertItem.buildDeepLink(hubId: hubId, sessionId: event.sessionId, kind: .approvalReq),
                timestampMs: event.createdAt
            )

        case "decision_requested":
            let decisionId = event.payload["decisionId"]?.stringValue ?? event.payload["id"]?.stringValue
            let key = decisionId.map { "decision:\($0)" } ?? "event:\(event.id)"
            guard markSeen(key) else { return nil }
            let rawTitle = event.payload["title"]?.stringValue ?? "Decision Needed"
            let rawQuestion = event.payload["question"]?.stringValue ?? "An agent is waiting for your decision."
            return MobileAlertItem(
                dedupeKey: key,
                kind: .decisionRequested,
                hubId: hubId,
                sessionId: event.sessionId,
                title: sanitizePreview("\(rawTitle) · \(botName)", maxLength: 90),
                body: sanitizePreview(rawQuestion),
                isUrgent: true,
                deepLinkUrl: MobileAlertItem.buildDeepLink(hubId: hubId, sessionId: event.sessionId, kind: .decisionRequested),
                timestampMs: event.createdAt
            )

        case "assistant_final":
            let rawText = (event.textContent ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !rawText.isEmpty, !Self.isSilentNoReply(rawText) else { return nil }
            let key = "event:\(event.eventId ?? "\(event.sessionId)-\(event.seq)-assistant_final")"
            guard markSeen(key) else { return nil }
            return MobileAlertItem(
                dedupeKey: key,
                kind: .turnCompleted,
                hubId: hubId,
                sessionId: event.sessionId,
                title: sanitizePreview(sessionLabel, maxLength: 90),
                body: sanitizePreview(rawText),
                isUrgent: false,
                deepLinkUrl: MobileAlertItem.buildDeepLink(hubId: hubId, sessionId: event.sessionId, kind: .turnCompleted),
                timestampMs: event.createdAt
            )

        case "error":
            let rawMsg = (event.textContent ?? "Turn failed.").trimmingCharacters(in: .whitespacesAndNewlines)
            let key = "event:\(event.eventId ?? "\(event.sessionId)-\(event.seq)-error")"
            guard markSeen(key) else { return nil }
            return MobileAlertItem(
                dedupeKey: key,
                kind: .turnFailed,
                hubId: hubId,
                sessionId: event.sessionId,
                title: sanitizePreview("\(sessionLabel) (Error)", maxLength: 90),
                body: sanitizePreview(rawMsg.isEmpty ? "Turn failed." : rawMsg),
                isUrgent: true,
                deepLinkUrl: MobileAlertItem.buildDeepLink(hubId: hubId, sessionId: event.sessionId, kind: .turnFailed),
                timestampMs: event.createdAt
            )

        default:
            return nil
        }
    }

    public static func isSilentNoReply(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed == "NO_REPLY" || trimmed == "SILENT_REPLY"
    }

    /// Suppresses foreground in-app banner ONLY when the user is already foregrounded and actively
    /// reading the exact target session for a conversational completion/error alert.
    public static func shouldSuppressForegroundBanner(
        alert: MobileAlertItem,
        isAppActive: Bool,
        selectedTab: CockpitTab,
        selectedSessionId: String?
    ) -> Bool {
        guard isAppActive else { return false }
        if selectedTab == .sessions && selectedSessionId == alert.sessionId {
            return alert.kind == .turnCompleted || alert.kind == .turnFailed
        }
        return false
    }

    private mutating func markSeen(_ key: String) -> Bool {
        guard seenKeySet.insert(key).inserted else { return false }
        seenKeyOrder.append(key)
        while seenKeyOrder.count > maxTrackedKeys {
            let evicted = seenKeyOrder.removeFirst()
            seenKeySet.remove(evicted)
        }
        return true
    }

    private func sanitizePreview(_ text: String, maxLength: Int = 140) -> String {
        let redacted = TranscriptExporter.sanitizeSecrets(text)
        let compact = redacted
            .replacingOccurrences(of: "\n", with: " ")
            .replacingOccurrences(of: "\r", with: " ")
            .split(whereSeparator: \.isWhitespace)
            .joined(separator: " ")
        if compact.count <= maxLength { return compact }
        return String(compact.prefix(max(1, maxLength - 1))) + "…"
    }
}
