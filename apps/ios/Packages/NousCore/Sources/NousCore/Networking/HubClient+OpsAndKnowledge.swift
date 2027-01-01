import Foundation

// MARK: - Private Request Payloads

private struct AnomalyScanBody: Encodable, Sendable {
    let windowHours: Double?
    let botId: String?
    let sessionId: String?
}

private struct AnomalyStatusUpdateBody: Encodable, Sendable {
    let status: AgentAnomalyStatus
    let note: String?
}

private extension HubTransportError {
    var isHttpNotFound: Bool {
        if case .httpError(let status, _) = self {
            return status == 404
        }
        return false
    }
}

// MARK: - HubTransport REST Extensions (Observatory, Anomalies, Prompt Templates, L4 Memory Cards)

public extension HubTransport {
    // 1. Observatory & Anomalies

    func fetchObservatoryOverview(
        range: ObservatoryRange = .h24,
        botId: String? = nil
    ) async throws -> ObservatoryOverview {
        var queryItems = [URLQueryItem(name: "range", value: range.rawValue)]
        if let botId = botId?.trimmingCharacters(in: .whitespacesAndNewlines), !botId.isEmpty {
            queryItems.append(URLQueryItem(name: "botId", value: botId))
        }
        let path = SyncEngine.buildPath("/api/v1/observatory", queryItems: queryItems)
        return try await getJSON(path: path, as: ObservatoryOverview.self)
    }

    func fetchAnomalies(
        status: String? = nil,
        severity: AgentAnomalySeverity? = nil,
        botId: String? = nil,
        sessionId: String? = nil,
        limit: Int? = nil
    ) async throws -> AgentAnomalyListResponse {
        var queryItems: [URLQueryItem] = []
        if let status = status?.trimmingCharacters(in: .whitespacesAndNewlines), !status.isEmpty {
            queryItems.append(URLQueryItem(name: "status", value: status))
        }
        if let severity {
            queryItems.append(URLQueryItem(name: "severity", value: severity.rawValue))
        }
        if let botId = botId?.trimmingCharacters(in: .whitespacesAndNewlines), !botId.isEmpty {
            queryItems.append(URLQueryItem(name: "botId", value: botId))
        }
        if let sessionId = sessionId?.trimmingCharacters(in: .whitespacesAndNewlines), !sessionId.isEmpty {
            queryItems.append(URLQueryItem(name: "sessionId", value: sessionId))
        }
        if let limit, limit > 0 {
            queryItems.append(URLQueryItem(name: "limit", value: "\(limit)"))
        }
        let path = SyncEngine.buildPath("/api/v1/observatory/anomalies", queryItems: queryItems)
        return try await getJSON(path: path, as: AgentAnomalyListResponse.self)
    }

    func triggerAnomalyScan(
        windowHours: Double? = nil,
        botId: String? = nil,
        sessionId: String? = nil
    ) async throws -> AgentAnomalyScanResponse {
        try await requestJSON(
            method: "POST",
            path: "/api/v1/observatory/anomalies/scan",
            body: AnomalyScanBody(windowHours: windowHours, botId: botId, sessionId: sessionId),
            idempotencyKey: "ios_anom_scan_\(UUID().uuidString.lowercased())",
            as: AgentAnomalyScanResponse.self,
            timeoutSeconds: 25
        )
    }

    func updateAnomalyStatus(
        id: String,
        status: AgentAnomalyStatus,
        note: String? = nil
    ) async throws -> AgentAnomalyStatusUpdateResponse {
        let escaped = SyncEngine.escapePathSegment(id)
        let cleanedNote = note?.trimmingCharacters(in: .whitespacesAndNewlines)
        return try await requestJSON(
            method: "POST",
            path: "/api/v1/observatory/anomalies/\(escaped)/status",
            body: AnomalyStatusUpdateBody(
                status: status,
                note: (cleanedNote?.isEmpty == false) ? cleanedNote : nil
            ),
            idempotencyKey: "ios_anom_status_\(UUID().uuidString.lowercased())",
            as: AgentAnomalyStatusUpdateResponse.self
        )
    }

    // 2. Prompt Templates

    func fetchPromptTemplates(
        botId: String? = nil,
        category: PromptTemplateCategory? = nil
    ) async throws -> PromptTemplateListResponse {
        var queryItems: [URLQueryItem] = []
        if let botId = botId?.trimmingCharacters(in: .whitespacesAndNewlines), !botId.isEmpty {
            queryItems.append(URLQueryItem(name: "botId", value: botId))
        }
        if let category {
            queryItems.append(URLQueryItem(name: "category", value: category.rawValue))
        }
        let path = SyncEngine.buildPath("/api/v1/knowledge/templates", queryItems: queryItems)
        return try await getJSON(path: path, as: PromptTemplateListResponse.self)
    }

    func fetchPromptTemplateDetail(
        slug: String,
        botId: String? = nil
    ) async throws -> PromptTemplateDetail? {
        let escaped = SyncEngine.escapePathSegment(slug)
        var queryItems: [URLQueryItem] = []
        if let botId = botId?.trimmingCharacters(in: .whitespacesAndNewlines), !botId.isEmpty {
            queryItems.append(URLQueryItem(name: "botId", value: botId))
        }
        let path = SyncEngine.buildPath("/api/v1/knowledge/templates/\(escaped)", queryItems: queryItems)
        let response = try await getJSON(path: path, as: PromptTemplateDetailResponse.self)
        return response.template
    }

    // 3. L4 Bounded State Memory Cards

    func fetchMemoryCards(
        scope: MemoryCardScope? = nil,
        botId: String? = nil,
        projectId: String? = nil,
        category: MemoryCardCategory? = nil,
        includeExpired: Bool = false
    ) async throws -> MemoryListResponse {
        var queryItems: [URLQueryItem] = []
        queryItems.append(URLQueryItem(name: "scope", value: scope?.rawValue ?? "all"))
        if let botId = botId?.trimmingCharacters(in: .whitespacesAndNewlines), !botId.isEmpty {
            queryItems.append(URLQueryItem(name: "botId", value: botId))
        }
        if let projectId = projectId?.trimmingCharacters(in: .whitespacesAndNewlines), !projectId.isEmpty {
            queryItems.append(URLQueryItem(name: "projectId", value: projectId))
        }
        if let category {
            queryItems.append(URLQueryItem(name: "category", value: category.rawValue))
        }
        if includeExpired {
            queryItems.append(URLQueryItem(name: "includeExpired", value: "true"))
        }
        let path = SyncEngine.buildPath("/api/v1/knowledge/memory", queryItems: queryItems)
        return try await getJSON(path: path, as: MemoryListResponse.self)
    }

    func fetchMemoryCardDetail(
        scope: MemoryCardScope,
        category: MemoryCardCategory,
        key: String,
        botId: String? = nil,
        projectId: String? = nil
    ) async throws -> MemoryCardDetail? {
        var queryItems: [URLQueryItem] = [
            URLQueryItem(name: "scope", value: scope.rawValue),
            URLQueryItem(name: "category", value: category.rawValue),
            URLQueryItem(name: "key", value: key),
        ]
        if let botId = botId?.trimmingCharacters(in: .whitespacesAndNewlines), !botId.isEmpty {
            queryItems.append(URLQueryItem(name: "botId", value: botId))
        }
        if let projectId = projectId?.trimmingCharacters(in: .whitespacesAndNewlines), !projectId.isEmpty {
            queryItems.append(URLQueryItem(name: "projectId", value: projectId))
        }
        let path = SyncEngine.buildPath("/api/v1/knowledge/memory/card", queryItems: queryItems)
        let response = try await getJSON(path: path, as: MemoryCardDetailResponse.self)
        return response.card
    }

    func upsertMemoryCard(
        _ input: MemoryCardUpsertRequest
    ) async throws -> MemoryCardUpsertResponse {
        try await requestJSON(
            method: "PUT",
            path: "/api/v1/knowledge/memory/card",
            body: input,
            idempotencyKey: "ios_mem_upsert_\(UUID().uuidString.lowercased())",
            as: MemoryCardUpsertResponse.self
        )
    }

    func deleteMemoryCard(
        scope: MemoryCardScope,
        category: MemoryCardCategory,
        key: String,
        botId: String? = nil,
        projectId: String? = nil,
        reason: String? = nil
    ) async throws -> MemoryCardDeleteResponse {
        var queryItems: [URLQueryItem] = [
            URLQueryItem(name: "scope", value: scope.rawValue),
            URLQueryItem(name: "category", value: category.rawValue),
            URLQueryItem(name: "key", value: key),
        ]
        if let botId = botId?.trimmingCharacters(in: .whitespacesAndNewlines), !botId.isEmpty {
            queryItems.append(URLQueryItem(name: "botId", value: botId))
        }
        if let projectId = projectId?.trimmingCharacters(in: .whitespacesAndNewlines), !projectId.isEmpty {
            queryItems.append(URLQueryItem(name: "projectId", value: projectId))
        }
        if let reason = reason?.trimmingCharacters(in: .whitespacesAndNewlines), !reason.isEmpty {
            queryItems.append(URLQueryItem(name: "reason", value: reason))
        }
        let path = SyncEngine.buildPath("/api/v1/knowledge/memory/card", queryItems: queryItems)
        let res = try await request(
            method: "DELETE",
            path: path,
            headers: [:],
            body: nil,
            timeoutSeconds: 15
        )
        if res.status == 401 {
            throw HubTransportError.unauthorized
        }
        guard (200..<300).contains(res.status) else {
            throw HubTransportError.httpError(status: res.status, body: res.text)
        }
        if res.body.isEmpty {
            return MemoryCardDeleteResponse(ok: true)
        }
        return try res.decode(MemoryCardDeleteResponse.self)
    }
}

// MARK: - SyncEngine Methods (Reuses Shared Retry & Revocation Pipeline)

public extension SyncEngine {
    // 1. Observatory & Anomalies

    /// Fetches Observatory overview for `range` (`24h` / `7d`). Returns `nil` gracefully on HTTP 404.
    func fetchObservatoryOverview(
        range: ObservatoryRange = .h24,
        botId: String? = nil
    ) async throws -> ObservatoryOverview? {
        do {
            return try await withTransportRetry { transport in
                try await transport.fetchObservatoryOverview(range: range, botId: botId)
            }
        } catch let err as HubTransportError where err.isHttpNotFound {
            return nil
        }
    }

    /// Fetches AgentOps anomalies with optional status/severity filters. Returns `.unsupportedEmpty` on HTTP 404.
    func fetchAnomalies(
        status: String? = nil,
        severity: AgentAnomalySeverity? = nil,
        botId: String? = nil,
        sessionId: String? = nil,
        limit: Int? = nil
    ) async throws -> AgentAnomalyListResponse {
        do {
            return try await withTransportRetry { transport in
                try await transport.fetchAnomalies(
                    status: status,
                    severity: severity,
                    botId: botId,
                    sessionId: sessionId,
                    limit: limit
                )
            }
        } catch let err as HubTransportError where err.isHttpNotFound {
            return .unsupportedEmpty
        }
    }

    /// Triggers an on-demand Hub anomaly scan. Returns `nil` gracefully on HTTP 404.
    func triggerAnomalyScan(
        windowHours: Double? = nil,
        botId: String? = nil,
        sessionId: String? = nil
    ) async throws -> AgentAnomalyScanResponse? {
        do {
            return try await executeWithRevocationGuard { transport in
                try await transport.triggerAnomalyScan(
                    windowHours: windowHours,
                    botId: botId,
                    sessionId: sessionId
                )
            }
        } catch let err as HubTransportError where err.isHttpNotFound {
            return nil
        }
    }

    /// Updates an anomaly's lifecycle status (`acknowledged`, `resolved`, `dismissed`). Returns `nil` gracefully on HTTP 404.
    func updateAnomalyStatus(
        id: String,
        status: AgentAnomalyStatus,
        note: String? = nil
    ) async throws -> AgentAnomalyRecord? {
        do {
            let response = try await executeWithRevocationGuard { transport in
                try await transport.updateAnomalyStatus(id: id, status: status, note: note)
            }
            return response.anomaly
        } catch let err as HubTransportError where err.isHttpNotFound {
            return nil
        }
    }

    // 2. Prompt Templates

    /// Fetches available prompt templates. Returns `.unsupportedEmpty` gracefully on HTTP 404.
    func fetchPromptTemplates(
        botId: String? = nil,
        category: PromptTemplateCategory? = nil
    ) async throws -> PromptTemplateListResponse {
        do {
            return try await withTransportRetry { transport in
                try await transport.fetchPromptTemplates(botId: botId, category: category)
            }
        } catch let err as HubTransportError where err.isHttpNotFound {
            return .unsupportedEmpty
        }
    }

    /// Fetches full prompt template detail by slug. Returns `nil` gracefully on HTTP 404.
    func fetchPromptTemplateDetail(
        slug: String,
        botId: String? = nil
    ) async throws -> PromptTemplateDetail? {
        do {
            return try await withTransportRetry { transport in
                try await transport.fetchPromptTemplateDetail(slug: slug, botId: botId)
            }
        } catch let err as HubTransportError where err.isHttpNotFound {
            return nil
        }
    }

    // 3. L4 Bounded State Memory Cards

    /// Lists L4 memory cards for the requested scope. Returns `.unsupportedEmpty` gracefully on HTTP 404.
    func fetchMemoryCards(
        scope: MemoryCardScope? = nil,
        botId: String? = nil,
        projectId: String? = nil,
        category: MemoryCardCategory? = nil,
        includeExpired: Bool = false
    ) async throws -> MemoryListResponse {
        do {
            return try await withTransportRetry { transport in
                try await transport.fetchMemoryCards(
                    scope: scope,
                    botId: botId,
                    projectId: projectId,
                    category: category,
                    includeExpired: includeExpired
                )
            }
        } catch let err as HubTransportError where err.isHttpNotFound {
            return .unsupportedEmpty
        }
    }

    /// Reads full Markdown detail for a single L4 memory card. Returns `nil` gracefully on HTTP 404.
    func fetchMemoryCardDetail(
        scope: MemoryCardScope,
        category: MemoryCardCategory,
        key: String,
        botId: String? = nil,
        projectId: String? = nil
    ) async throws -> MemoryCardDetail? {
        do {
            return try await withTransportRetry { transport in
                try await transport.fetchMemoryCardDetail(
                    scope: scope,
                    category: category,
                    key: key,
                    botId: botId,
                    projectId: projectId
                )
            }
        } catch let err as HubTransportError where err.isHttpNotFound {
            return nil
        }
    }

    /// Creates or updates an L4 memory card. Returns `nil` gracefully on HTTP 404.
    func upsertMemoryCard(
        _ input: MemoryCardUpsertRequest
    ) async throws -> MemoryCardDetail? {
        do {
            let response = try await executeWithRevocationGuard { transport in
                try await transport.upsertMemoryCard(input)
            }
            return response.card
        } catch let err as HubTransportError where err.isHttpNotFound {
            return nil
        }
    }

    /// Deletes an L4 memory card. Returns `false` gracefully on HTTP 404.
    func deleteMemoryCard(
        scope: MemoryCardScope,
        category: MemoryCardCategory,
        key: String,
        botId: String? = nil,
        projectId: String? = nil,
        reason: String? = nil
    ) async throws -> Bool {
        do {
            let response = try await executeWithRevocationGuard { transport in
                try await transport.deleteMemoryCard(
                    scope: scope,
                    category: category,
                    key: key,
                    botId: botId,
                    projectId: projectId,
                    reason: reason
                )
            }
            return response.ok
        } catch let err as HubTransportError where err.isHttpNotFound {
            return false
        }
    }
}

// MARK: - MultiHubStore Methods (Observatory, Anomalies, Prompt Templates, L4 Memory Cards)

public extension MultiHubStore {
    internal func resetOpsAndKnowledgeState() {
        observatoryOverview = nil
        observatoryRange = .h24
        anomalies = []
        anomalySummary = nil
        promptTemplates = []
        memoryCards = []
        memoryQuotas = nil
        observatoryUnsupportedByHub = false
        anomaliesUnsupportedByHub = false
        promptTemplatesUnsupportedByHub = false
        memoryCardsUnsupportedByHub = false
    }

    // MARK: 1. Observatory & Anomalies

    @discardableResult
    func fetchObservatoryOverview(
        range: ObservatoryRange = .h24,
        botId: String? = nil
    ) async -> ObservatoryOverview? {
        observatoryRange = range
        #if DEBUG
        if isShowcaseMode {
            let overview = showcaseObservatoryByRange[range] ?? showcaseObservatoryByRange[.h24]
            observatoryOverview = overview
            observatoryUnsupportedByHub = false
            return overview
        }
        #endif
        guard let engine = activeEngine else { return observatoryOverview }
        do {
            if let overview = try await engine.fetchObservatoryOverview(range: range, botId: botId) {
                observatoryOverview = overview
                observatoryUnsupportedByHub = false
                return overview
            } else {
                observatoryOverview = nil
                observatoryUnsupportedByHub = true
                return nil
            }
        } catch {
            return observatoryOverview
        }
    }

    @discardableResult
    func fetchAnomalies(
        status: String? = nil,
        severity: AgentAnomalySeverity? = nil,
        botId: String? = nil,
        sessionId: String? = nil
    ) async -> [AgentAnomalyRecord] {
        #if DEBUG
        if isShowcaseMode {
            var filtered = showcaseAnomalies
            if let status, status != "all" {
                filtered = filtered.filter { $0.status.rawValue == status }
            }
            if let severity {
                filtered = filtered.filter { $0.severity == severity }
            }
            if let botId, !botId.isEmpty {
                filtered = filtered.filter { $0.botId == botId }
            }
            if let sessionId, !sessionId.isEmpty {
                filtered = filtered.filter { $0.sessionId == sessionId }
            }
            anomalies = filtered
            anomalySummary = AgentAnomalySummary.computed(from: showcaseAnomalies)
            anomaliesUnsupportedByHub = false
            return filtered
        }
        #endif
        guard let engine = activeEngine else { return anomalies }
        do {
            let response = try await engine.fetchAnomalies(
                status: status,
                severity: severity,
                botId: botId,
                sessionId: sessionId
            )
            anomaliesUnsupportedByHub = response.unsupportedByHub
            anomalies = response.anomalies
            anomalySummary = response.summary
            return response.anomalies
        } catch {
            return anomalies
        }
    }

    @discardableResult
    func triggerAnomalyScan() async -> AgentAnomalyScanResponse? {
        #if DEBUG
        if isShowcaseMode {
            let summary = AgentAnomalySummary.computed(from: showcaseAnomalies)
            anomalies = showcaseAnomalies
            anomalySummary = summary
            return AgentAnomalyScanResponse(
                scannedSessions: snapshot.sessions.count,
                detectedCount: showcaseAnomalies.filter { $0.status == .open }.count,
                created: [],
                updated: [],
                autoResolved: [],
                anomalies: showcaseAnomalies,
                summary: summary
            )
        }
        #endif
        guard let engine = activeEngine else {
            lastErrorMessage = "Hub is offline"
            return nil
        }
        do {
            if let scan = try await engine.triggerAnomalyScan() {
                anomaliesUnsupportedByHub = false
                anomalies = scan.anomalies
                anomalySummary = scan.summary
                lastErrorMessage = nil
                return scan
            } else {
                anomaliesUnsupportedByHub = true
                return nil
            }
        } catch {
            lastErrorMessage = error.localizedDescription
            return nil
        }
    }

    @discardableResult
    func updateAnomalyStatus(
        id: String,
        status: AgentAnomalyStatus,
        note: String? = nil
    ) async -> Bool {
        // Optimistic update for snappy UI feedback
        let previousAnomalies = anomalies
        let previousSummary = anomalySummary
        #if DEBUG
        let previousShowcase = showcaseAnomalies
        #endif

        if let idx = anomalies.firstIndex(where: { $0.id == id }) {
            anomalies[idx].status = status
        }
        #if DEBUG
        if isShowcaseMode {
            if let idx = showcaseAnomalies.firstIndex(where: { $0.id == id }) {
                showcaseAnomalies[idx].status = status
            }
            anomalySummary = AgentAnomalySummary.computed(from: showcaseAnomalies)
            return true
        }
        #endif
        anomalySummary = AgentAnomalySummary.computed(from: anomalies)

        guard let engine = activeEngine else {
            anomalies = previousAnomalies
            anomalySummary = previousSummary
            #if DEBUG
            showcaseAnomalies = previousShowcase
            #endif
            lastErrorMessage = "Hub is offline"
            return false
        }
        do {
            if let updated = try await engine.updateAnomalyStatus(id: id, status: status, note: note) {
                if let idx = anomalies.firstIndex(where: { $0.id == id }) {
                    anomalies[idx] = updated
                }
                // Refresh authoritative list & summary in background
                _ = await fetchAnomalies(status: "all")
                lastErrorMessage = nil
                return true
            } else {
                anomalies = previousAnomalies
                anomalySummary = previousSummary
                return false
            }
        } catch {
            anomalies = previousAnomalies
            anomalySummary = previousSummary
            lastErrorMessage = error.localizedDescription
            return false
        }
    }

    // MARK: 2. Prompt Templates

    @discardableResult
    func fetchPromptTemplates(
        botId: String? = nil,
        category: PromptTemplateCategory? = nil
    ) async -> [PromptTemplateSummary] {
        #if DEBUG
        if isShowcaseMode {
            var filtered = showcasePromptTemplates.map { $0.toSummary() }
            if let category {
                filtered = filtered.filter { $0.category == category }
            }
            promptTemplates = filtered
            promptTemplatesUnsupportedByHub = false
            return filtered
        }
        #endif
        guard let engine = activeEngine else { return promptTemplates }
        do {
            let response = try await engine.fetchPromptTemplates(botId: botId, category: category)
            promptTemplatesUnsupportedByHub = response.unsupportedByHub
            promptTemplates = response.templates
            return response.templates
        } catch {
            return promptTemplates
        }
    }

    func fetchPromptTemplateDetail(
        slug: String,
        botId: String? = nil
    ) async -> PromptTemplateDetail? {
        #if DEBUG
        if isShowcaseMode {
            return showcasePromptTemplates.first(where: { $0.slug == slug })
        }
        #endif
        if let existing = promptTemplates.first(where: { $0.slug == slug })?.toDetail() {
            // Still try live refresh if connected, fall back cleanly to cached body
            if let engine = activeEngine,
               let live = try? await engine.fetchPromptTemplateDetail(slug: slug, botId: botId) {
                return live
            }
            return existing
        }
        guard let engine = activeEngine else { return nil }
        return try? await engine.fetchPromptTemplateDetail(slug: slug, botId: botId)
    }

    // MARK: 3. L4 Bounded State Memory Cards

    @discardableResult
    func fetchMemoryCards(
        scope: MemoryCardScope? = nil,
        botId: String? = nil,
        projectId: String? = nil,
        category: MemoryCardCategory? = nil
    ) async -> [MemoryCardSummary] {
        #if DEBUG
        if isShowcaseMode {
            var filtered = showcaseMemoryCards.map { $0.summaryRecord }
            if let scope {
                filtered = filtered.filter { $0.scope == scope }
            }
            if let botId, !botId.isEmpty {
                filtered = filtered.filter { $0.botId == botId || $0.scopeId == botId }
            }
            if let projectId, !projectId.isEmpty {
                filtered = filtered.filter { $0.projectId == projectId || $0.scopeId == projectId }
            }
            if let category {
                filtered = filtered.filter { $0.category == category }
            }
            memoryCards = filtered
            memoryQuotas = showcaseMemoryQuotas
            memoryCardsUnsupportedByHub = false
            return filtered
        }
        #endif
        guard let engine = activeEngine else { return memoryCards }
        do {
            let response = try await engine.fetchMemoryCards(
                scope: scope,
                botId: botId,
                projectId: projectId,
                category: category
            )
            memoryCardsUnsupportedByHub = response.unsupportedByHub
            memoryCards = response.cards
            memoryQuotas = response.quotas
            return response.cards
        } catch {
            return memoryCards
        }
    }

    func fetchMemoryCardDetail(
        scope: MemoryCardScope,
        category: MemoryCardCategory,
        key: String,
        botId: String? = nil,
        projectId: String? = nil
    ) async -> MemoryCardDetail? {
        #if DEBUG
        if isShowcaseMode {
            return showcaseMemoryCards.first {
                $0.scope == scope
                    && $0.category == category
                    && $0.key == key
                    && (scope != .bot || botId == nil || $0.botId == botId || $0.scopeId == botId)
                    && (scope != .project || projectId == nil || $0.projectId == projectId || $0.scopeId == projectId)
            }
        }
        #endif
        guard let engine = activeEngine else { return nil }
        return try? await engine.fetchMemoryCardDetail(
            scope: scope,
            category: category,
            key: key,
            botId: botId,
            projectId: projectId
        )
    }

    @discardableResult
    func upsertMemoryCard(_ input: MemoryCardUpsertRequest) async -> MemoryCardDetail? {
        #if DEBUG
        if isShowcaseMode {
            let fmt = ISO8601DateFormatter()
            fmt.formatOptions = [.withFullDate]
            let today = fmt.string(from: Date())

            let scopeId: String?
            let scopeLabel: String
            switch input.scope {
            case .global:
                scopeId = nil
                scopeLabel = "global"
            case .bot:
                let bot = snapshot.bots.first { $0.id == input.botId || $0.slug == input.botId }
                scopeId = bot?.slug ?? input.botId
                scopeLabel = bot?.name ?? input.botId ?? "bot"
            case .project:
                let proj = snapshot.projects.first { $0.id == input.projectId || $0.name == input.projectId }
                scopeId = proj?.id ?? input.projectId
                scopeLabel = proj?.name ?? input.projectId ?? "project"
            case .unknown(let raw):
                scopeId = nil
                scopeLabel = raw
            }

            let detail = MemoryCardDetail(
                scope: input.scope,
                scopeId: scopeId,
                scopeLabel: scopeLabel,
                category: input.category,
                key: input.key,
                summary: input.summary,
                content: input.content,
                tags: input.stageTags ?? [],
                updatedAt: today,
                verifiedAt: today,
                ttlDays: input.ttlDays,
                byteSize: input.content.utf8.count,
                botId: input.scope == .bot ? scopeId : nil,
                projectId: input.scope == .project ? scopeId : nil
            )
            showcaseMemoryCards.removeAll { $0.id == detail.id }
            showcaseMemoryCards.insert(detail, at: 0)
            memoryCards = showcaseMemoryCards.map { $0.summaryRecord }
            return detail
        }
        #endif
        guard let engine = activeEngine else {
            lastErrorMessage = "Hub is offline"
            return nil
        }
        do {
            if let saved = try await engine.upsertMemoryCard(input) {
                memoryCardsUnsupportedByHub = false
                let summary = saved.summaryRecord
                memoryCards.removeAll { $0.id == summary.id }
                memoryCards.insert(summary, at: 0)
                lastErrorMessage = nil
                return saved
            } else {
                memoryCardsUnsupportedByHub = true
                return nil
            }
        } catch {
            lastErrorMessage = error.localizedDescription
            return nil
        }
    }

    @discardableResult
    func deleteMemoryCard(
        scope: MemoryCardScope,
        category: MemoryCardCategory,
        key: String,
        botId: String? = nil,
        projectId: String? = nil,
        reason: String? = nil
    ) async -> Bool {
        #if DEBUG
        if isShowcaseMode {
            showcaseMemoryCards.removeAll {
                $0.scope == scope
                    && $0.category == category
                    && $0.key == key
                    && (scope != .bot || botId == nil || $0.botId == botId || $0.scopeId == botId)
                    && (scope != .project || projectId == nil || $0.projectId == projectId || $0.scopeId == projectId)
            }
            memoryCards = showcaseMemoryCards.map { $0.summaryRecord }
            return true
        }
        #endif
        guard let engine = activeEngine else {
            lastErrorMessage = "Hub is offline"
            return false
        }
        do {
            let ok = try await engine.deleteMemoryCard(
                scope: scope,
                category: category,
                key: key,
                botId: botId,
                projectId: projectId,
                reason: reason
            )
            if ok {
                memoryCards.removeAll {
                    $0.scope == scope
                        && $0.category == category
                        && $0.key == key
                        && (scope != .bot || botId == nil || $0.botId == botId || $0.scopeId == botId)
                        && (scope != .project || projectId == nil || $0.projectId == projectId || $0.scopeId == projectId)
                }
                lastErrorMessage = nil
            }
            return ok
        } catch {
            lastErrorMessage = error.localizedDescription
            return false
        }
    }
}
