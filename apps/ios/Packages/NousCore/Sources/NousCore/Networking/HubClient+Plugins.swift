import Foundation

// MARK: - Private Request Payloads

private struct PluginApproveBody: Encodable, Sendable {
    let enable: Bool?
    let permissionsHash: String?
}

private struct PluginStatePatchBody: Encodable, Sendable {
    let enabled: Bool?
    let config: [String: JSONValue]?
    let slotDefaults: [String: JSONValue]?
}

private struct PluginKvPutBody: Encodable, Sendable {
    let value: JSONValue
}

private struct PluginCreateWorkstreamBody: Encodable, Sendable {
    let title: String
    let briefMd: String?
    let phase: String?
    let coordinatorBotId: String?
    let projectId: String?
}

private struct PluginCreateSessionBody: Encodable, Sendable {
    let botId: String
    let workstreamId: String?
    let title: String?
    let source: String
}

private struct PluginSendTurnBody: Encodable, Sendable {
    let userPrompt: String
    let ephemeralContext: String?
    let displayPreview: String?
}

private struct PluginUpsertStateBoardBody: Encodable, Sendable {
    let scope: String
    let scopeId: String?
    let key: String
    let summary: String
    let content: String
    let ttlDays: Int?
}

private extension HubTransportError {
    var isPluginHttpNotFound: Bool {
        if case .httpError(let status, _) = self {
            return status == 404
        }
        return false
    }

    var isPluginPermissionsHashConflict: Bool {
        if case .httpError(let status, _) = self {
            return status == 409
        }
        return false
    }
}

public enum PluginApprovalOutcome: Sendable, Equatable {
    case approved(PluginSummaryItem)
    case permissionsHashMismatch(String)
    case failed(String)
}

// MARK: - HubAPIClient Wrapper (Thin Sendable Facade over HubTransport)

/// Dedicated `Sendable` REST client facade for Hub Plugin endpoints (`HubTransport`-backed so it
/// transparently works over Direct LAN, Direct VPN, and E2EE Cloud Relay).
public struct HubAPIClient: Sendable {
    public let transport: any HubTransport

    public init(transport: any HubTransport) {
        self.transport = transport
    }

    public func fetchPlugins() async throws -> PluginListResponse {
        try await transport.fetchPlugins()
    }

    public func reloadPlugins() async throws -> PluginReloadResponse {
        try await transport.reloadPlugins()
    }

    public func approvePlugin(
        id: String,
        enable: Bool = true,
        permissionsHash: String? = nil
    ) async throws -> PluginMutationResponse {
        try await transport.approvePlugin(id: id, enable: enable, permissionsHash: permissionsHash)
    }

    public func updatePluginState(
        id: String,
        enabled: Bool? = nil,
        config: [String: JSONValue]? = nil,
        slotDefaults: [String: String?]? = nil
    ) async throws -> PluginMutationResponse {
        try await transport.updatePluginState(
            id: id,
            enabled: enabled,
            config: config,
            slotDefaults: slotDefaults
        )
    }

    public func fetchPluginSourceSnapshot(
        pluginId: String,
        sourceId: String,
        refresh: Bool = false,
        scopeKey: String? = nil
    ) async throws -> PluginSnapshotResponse {
        try await transport.fetchPluginSourceSnapshot(
            pluginId: pluginId,
            sourceId: sourceId,
            refresh: refresh,
            scopeKey: scopeKey
        )
    }

    public func fetchPluginSurfaceBundle(
        pluginId: String,
        surfaceId: String
    ) async throws -> PluginSurfaceBundleResponse {
        try await transport.fetchPluginSurfaceBundle(pluginId: pluginId, surfaceId: surfaceId)
    }

    public func getPluginKv(pluginId: String, key: String) async throws -> PluginKvResponse {
        try await transport.getPluginKv(pluginId: pluginId, key: key)
    }

    public func setPluginKv(pluginId: String, key: String, value: JSONValue) async throws -> PluginKvResponse {
        try await transport.setPluginKv(pluginId: pluginId, key: key, value: value)
    }

    public func deletePluginKv(pluginId: String, key: String) async throws -> PluginKvDeleteResponse {
        try await transport.deletePluginKv(pluginId: pluginId, key: key)
    }
}

// MARK: - HubTransport REST Extensions (Plugins & Host Actions)

public extension HubTransport {
    func fetchPlugins() async throws -> PluginListResponse {
        try await getJSON(path: "/api/v1/plugins", as: PluginListResponse.self)
    }

    func reloadPlugins() async throws -> PluginReloadResponse {
        let res = try await request(
            method: "POST",
            path: "/api/v1/plugins/reload",
            headers: ["content-type": "application/json"],
            body: Data("{}".utf8),
            timeoutSeconds: 20
        )
        if res.status == 401 {
            throw HubTransportError.unauthorized
        }
        guard (200..<300).contains(res.status) else {
            throw HubTransportError.httpError(status: res.status, body: res.text)
        }
        return try res.decode(PluginReloadResponse.self)
    }

    func approvePlugin(
        id: String,
        enable: Bool = true,
        permissionsHash: String? = nil
    ) async throws -> PluginMutationResponse {
        let escapedId = SyncEngine.escapePathSegment(id)
        let cleanHash = permissionsHash?.trimmingCharacters(in: .whitespacesAndNewlines)
        return try await requestJSON(
            method: "POST",
            path: "/api/v1/plugins/\(escapedId)/approve",
            body: PluginApproveBody(
                enable: enable,
                permissionsHash: (cleanHash?.isEmpty == false) ? cleanHash : nil
            ),
            idempotencyKey: "ios_plugin_approve_\(UUID().uuidString.lowercased())",
            as: PluginMutationResponse.self
        )
    }

    func updatePluginState(
        id: String,
        enabled: Bool? = nil,
        config: [String: JSONValue]? = nil,
        slotDefaults: [String: String?]? = nil
    ) async throws -> PluginMutationResponse {
        let escapedId = SyncEngine.escapePathSegment(id)
        let mappedSlotDefaults: [String: JSONValue]? = slotDefaults.map { dict in
            var out: [String: JSONValue] = [:]
            for (k, v) in dict {
                out[k] = v.map { .string($0) } ?? .null
            }
            return out
        }
        return try await requestJSON(
            method: "PATCH",
            path: "/api/v1/plugins/\(escapedId)/state",
            body: PluginStatePatchBody(
                enabled: enabled,
                config: config,
                slotDefaults: mappedSlotDefaults
            ),
            idempotencyKey: "ios_plugin_state_\(UUID().uuidString.lowercased())",
            as: PluginMutationResponse.self
        )
    }

    func fetchPluginSourceSnapshot(
        pluginId: String,
        sourceId: String,
        refresh: Bool = false,
        scopeKey: String? = nil
    ) async throws -> PluginSnapshotResponse {
        let escapedPluginId = SyncEngine.escapePathSegment(pluginId)
        let escapedSourceId = SyncEngine.escapePathSegment(sourceId)
        var queryItems: [URLQueryItem] = []
        if refresh {
            queryItems.append(URLQueryItem(name: "refresh", value: "1"))
        }
        if let cleanScope = scopeKey?.trimmingCharacters(in: .whitespacesAndNewlines), !cleanScope.isEmpty {
            queryItems.append(URLQueryItem(name: "scopeKey", value: cleanScope))
        }
        let path = SyncEngine.buildPath(
            "/api/v1/plugins/\(escapedPluginId)/sources/\(escapedSourceId)",
            queryItems: queryItems
        )
        return try await getJSON(path: path, as: PluginSnapshotResponse.self, timeoutSeconds: refresh ? 30 : 15)
    }

    func fetchPluginSurfaceBundle(
        pluginId: String,
        surfaceId: String
    ) async throws -> PluginSurfaceBundleResponse {
        let escapedPluginId = SyncEngine.escapePathSegment(pluginId)
        let escapedSurfaceId = SyncEngine.escapePathSegment(surfaceId)
        return try await getJSON(
            path: "/api/v1/plugins/\(escapedPluginId)/surfaces/\(escapedSurfaceId)/bundle",
            as: PluginSurfaceBundleResponse.self
        )
    }

    func getPluginKv(pluginId: String, key: String) async throws -> PluginKvResponse {
        let escapedPluginId = SyncEngine.escapePathSegment(pluginId)
        let escapedKey = SyncEngine.escapePathSegment(key)
        return try await getJSON(
            path: "/api/v1/plugins/\(escapedPluginId)/kv/\(escapedKey)",
            as: PluginKvResponse.self
        )
    }

    func setPluginKv(pluginId: String, key: String, value: JSONValue) async throws -> PluginKvResponse {
        let escapedPluginId = SyncEngine.escapePathSegment(pluginId)
        let escapedKey = SyncEngine.escapePathSegment(key)
        return try await requestJSON(
            method: "PUT",
            path: "/api/v1/plugins/\(escapedPluginId)/kv/\(escapedKey)",
            body: PluginKvPutBody(value: value),
            as: PluginKvResponse.self
        )
    }

    func deletePluginKv(pluginId: String, key: String) async throws -> PluginKvDeleteResponse {
        let escapedPluginId = SyncEngine.escapePathSegment(pluginId)
        let escapedKey = SyncEngine.escapePathSegment(key)
        let res = try await request(
            method: "DELETE",
            path: "/api/v1/plugins/\(escapedPluginId)/kv/\(escapedKey)",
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
            return PluginKvDeleteResponse(ok: true, pluginId: pluginId, key: key, deleted: true)
        }
        return try res.decode(PluginKvDeleteResponse.self)
    }

    // MARK: - L1 Plugin Host Action REST Helpers

    func pluginCreateWorkstream(
        title: String,
        briefMd: String? = nil,
        phase: String? = nil,
        coordinatorBotId: String? = nil,
        projectId: String? = nil
    ) async throws -> JSONValue {
        try await requestJSON(
            method: "POST",
            path: "/api/v1/workstreams",
            body: PluginCreateWorkstreamBody(
                title: title,
                briefMd: briefMd,
                phase: phase,
                coordinatorBotId: coordinatorBotId,
                projectId: projectId
            ),
            idempotencyKey: "ios_plugin_ws_create_\(UUID().uuidString.lowercased())",
            as: JSONValue.self
        )
    }

    func pluginCreateSessionAndSendTurn(
        botId: String,
        prompt: String,
        workstreamId: String? = nil,
        title: String? = nil,
        ephemeralContext: String? = nil,
        displayPreview: String? = nil
    ) async throws -> JSONValue {
        let created = try await requestJSON(
            method: "POST",
            path: "/api/v1/sessions",
            body: PluginCreateSessionBody(
                botId: botId,
                workstreamId: workstreamId,
                title: title,
                source: "ios"
            ),
            idempotencyKey: "ios_plugin_sess_create_\(UUID().uuidString.lowercased())",
            as: JSONValue.self
        )
        guard let sessionObj = created["session"],
              let sessionId = sessionObj["id"]?.stringValue,
              !sessionId.isEmpty else {
            throw PluginBridgeError(code: "INVALID_RESPONSE", message: "Hub did not return a created session id")
        }

        let escapedSessionId = SyncEngine.escapePathSegment(sessionId)
        let turnBodyData = try JSONEncoder().encode(
            PluginSendTurnBody(
                userPrompt: prompt,
                ephemeralContext: ephemeralContext,
                displayPreview: displayPreview
            )
        )
        let turnRes = try await request(
            method: "POST",
            path: "/api/v1/sessions/\(escapedSessionId)/turns",
            headers: [
                "content-type": "application/json",
                "x-caller-id": "nous-plugin-host",
                "idempotency-key": "ios_plugin_turn_\(UUID().uuidString.lowercased())",
            ],
            body: turnBodyData,
            timeoutSeconds: 20
        )
        if turnRes.status == 401 {
            throw HubTransportError.unauthorized
        }
        guard (200..<300).contains(turnRes.status) else {
            throw HubTransportError.httpError(status: turnRes.status, body: turnRes.text)
        }
        let receipt = (try? turnRes.decode(JSONValue.self)) ?? .object([:])
        return .object([
            "session": sessionObj,
            "receipt": receipt,
        ])
    }

    func pluginUpsertLiveStateBoard(
        scope: String,
        scopeId: String? = nil,
        key: String,
        summary: String,
        content: String,
        ttlDays: Int? = nil
    ) async throws -> JSONValue {
        try await requestJSON(
            method: "PUT",
            path: "/api/v1/knowledge/state-boards/board",
            body: PluginUpsertStateBoardBody(
                scope: scope,
                scopeId: scopeId,
                key: key,
                summary: summary,
                content: content,
                ttlDays: ttlDays
            ),
            idempotencyKey: "ios_plugin_sb_\(UUID().uuidString.lowercased())",
            as: JSONValue.self
        )
    }
}

// MARK: - SyncEngine Plugin Methods

public extension SyncEngine {
    /// Fetches discovered Hub plugins. Gracefully returns `.unsupportedEmpty` on HTTP 404 (older Hubs).
    func fetchPlugins() async throws -> PluginListResponse {
        do {
            return try await withTransportRetry { transport in
                try await transport.fetchPlugins()
            }
        } catch let err as HubTransportError where err.isPluginHttpNotFound {
            return .unsupportedEmpty
        }
    }

    func reloadPlugins() async throws -> PluginReloadResponse {
        try await executeWithRevocationGuard { transport in
            try await transport.reloadPlugins()
        }
    }

    func approvePlugin(
        id: String,
        enable: Bool = true,
        permissionsHash: String? = nil
    ) async throws -> PluginMutationResponse {
        try await executeWithRevocationGuard { transport in
            try await transport.approvePlugin(id: id, enable: enable, permissionsHash: permissionsHash)
        }
    }

    func updatePluginState(
        id: String,
        enabled: Bool? = nil,
        config: [String: JSONValue]? = nil,
        slotDefaults: [String: String?]? = nil
    ) async throws -> PluginMutationResponse {
        try await executeWithRevocationGuard { transport in
            try await transport.updatePluginState(
                id: id,
                enabled: enabled,
                config: config,
                slotDefaults: slotDefaults
            )
        }
    }

    func fetchPluginSourceSnapshot(
        pluginId: String,
        sourceId: String,
        refresh: Bool = false,
        scopeKey: String? = nil
    ) async throws -> PluginSnapshotResponse {
        try await withTransportRetry { transport in
            try await transport.fetchPluginSourceSnapshot(
                pluginId: pluginId,
                sourceId: sourceId,
                refresh: refresh,
                scopeKey: scopeKey
            )
        }
    }

    func fetchPluginSurfaceBundle(
        pluginId: String,
        surfaceId: String
    ) async throws -> PluginSurfaceBundleResponse {
        try await withTransportRetry { transport in
            try await transport.fetchPluginSurfaceBundle(pluginId: pluginId, surfaceId: surfaceId)
        }
    }

    func getPluginKv(pluginId: String, key: String) async throws -> PluginKvResponse {
        try await withTransportRetry { transport in
            try await transport.getPluginKv(pluginId: pluginId, key: key)
        }
    }

    func setPluginKv(pluginId: String, key: String, value: JSONValue) async throws -> PluginKvResponse {
        try await executeWithRevocationGuard { transport in
            try await transport.setPluginKv(pluginId: pluginId, key: key, value: value)
        }
    }

    func deletePluginKv(pluginId: String, key: String) async throws -> PluginKvDeleteResponse {
        try await executeWithRevocationGuard { transport in
            try await transport.deletePluginKv(pluginId: pluginId, key: key)
        }
    }

    func pluginCreateWorkstream(
        title: String,
        briefMd: String? = nil,
        phase: String? = nil,
        coordinatorBotId: String? = nil,
        projectId: String? = nil
    ) async throws -> JSONValue {
        try await executeWithRevocationGuard { transport in
            try await transport.pluginCreateWorkstream(
                title: title,
                briefMd: briefMd,
                phase: phase,
                coordinatorBotId: coordinatorBotId,
                projectId: projectId
            )
        }
    }

    func pluginCreateSessionAndSendTurn(
        botId: String,
        prompt: String,
        workstreamId: String? = nil,
        title: String? = nil,
        ephemeralContext: String? = nil,
        displayPreview: String? = nil
    ) async throws -> JSONValue {
        try await executeWithRevocationGuard { transport in
            try await transport.pluginCreateSessionAndSendTurn(
                botId: botId,
                prompt: prompt,
                workstreamId: workstreamId,
                title: title,
                ephemeralContext: ephemeralContext,
                displayPreview: displayPreview
            )
        }
    }

    func pluginUpsertLiveStateBoard(
        scope: String,
        scopeId: String? = nil,
        key: String,
        summary: String,
        content: String,
        ttlDays: Int? = nil
    ) async throws -> JSONValue {
        try await executeWithRevocationGuard { transport in
            try await transport.pluginUpsertLiveStateBoard(
                scope: scope,
                scopeId: scopeId,
                key: key,
                summary: summary,
                content: content,
                ttlDays: ttlDays
            )
        }
    }
}

// MARK: - MultiHubStore Plugin State & Actions

public extension MultiHubStore {
    internal func resetPluginsState() {
        plugins = []
        pluginsDir = ""
        isLoadingPlugins = false
        pluginsUnsupportedByHub = false
        lastPluginsUpdatedEvent = nil
        lastPluginSnapshotEvent = nil
        selectedPluginTarget = nil
        pluginBadgeRefreshTask?.cancel()
        pluginBadgeRefreshTask = nil
    }

    func upsertPluginSummary(_ plugin: PluginSummaryItem) {
        if let idx = plugins.firstIndex(where: { $0.id == plugin.id }) {
            plugins[idx] = plugin
        } else {
            plugins.append(plugin)
        }
    }

    @discardableResult
    func fetchPlugins() async -> [PluginSummaryItem] {
        #if DEBUG
        if isShowcaseMode {
            pluginsUnsupportedByHub = false
            return plugins
        }
        #endif
        guard let engine = activeEngine else { return plugins }
        isLoadingPlugins = true
        defer { isLoadingPlugins = false }
        do {
            let response = try await engine.fetchPlugins()
            pluginsUnsupportedByHub = response.unsupportedByHub
            plugins = response.plugins
            pluginsDir = response.pluginsDir
            return response.plugins
        } catch {
            return plugins
        }
    }

    @discardableResult
    func reloadPlugins() async throws -> [PluginSummaryItem] {
        #if DEBUG
        if isShowcaseMode {
            pluginsUpdatedEpoch &+= 1
            return plugins
        }
        #endif
        guard let engine = activeEngine else {
            throw PluginBridgeError(code: "HUB_OFFLINE", message: "Hub is offline")
        }
        let response = try await engine.reloadPlugins()
        pluginsUnsupportedByHub = false
        plugins = response.plugins
        pluginsDir = response.pluginsDir
        pluginsUpdatedEpoch &+= 1
        return response.plugins
    }

    @discardableResult
    func approvePlugin(
        id: String,
        enable: Bool = true,
        permissionsHash: String? = nil
    ) async -> PluginApprovalOutcome {
        guard let engine = activeEngine else {
            return .failed("Hub is offline")
        }
        do {
            let response = try await engine.approvePlugin(
                id: id,
                enable: enable,
                permissionsHash: permissionsHash
            )
            upsertPluginSummary(response.plugin)
            pluginsUpdatedEpoch &+= 1
            lastErrorMessage = nil
            return .approved(response.plugin)
        } catch let err as HubTransportError where err.isPluginPermissionsHashConflict {
            _ = try? await reloadPlugins()
            return .permissionsHashMismatch(err.localizedDescription)
        } catch {
            return .failed(error.localizedDescription)
        }
    }

    @discardableResult
    func updatePluginState(
        id: String,
        enabled: Bool? = nil,
        config: [String: JSONValue]? = nil,
        slotDefaults: [String: String?]? = nil
    ) async throws -> PluginSummaryItem {
        guard let engine = activeEngine else {
            throw PluginBridgeError(code: "HUB_OFFLINE", message: "Hub is offline")
        }
        let response = try await engine.updatePluginState(
            id: id,
            enabled: enabled,
            config: config,
            slotDefaults: slotDefaults
        )
        upsertPluginSummary(response.plugin)
        pluginsUpdatedEpoch &+= 1
        return response.plugin
    }

    func fetchPluginSourceSnapshot(
        pluginId: String,
        sourceId: String,
        refresh: Bool = false,
        scopeKey: String? = nil
    ) async throws -> PluginSnapshotResponse {
        guard let engine = activeEngine else {
            throw PluginBridgeError(code: "HUB_OFFLINE", message: "Hub is offline")
        }
        let snapshot = try await engine.fetchPluginSourceSnapshot(
            pluginId: pluginId,
            sourceId: sourceId,
            refresh: refresh,
            scopeKey: scopeKey
        )
        if let summary = snapshot.summary,
           let idx = plugins.firstIndex(where: { $0.id == pluginId }),
           plugins[idx].dataSources.count <= 1 {
            plugins[idx].summaryBadges = summary
        }
        return snapshot
    }

    func fetchPluginSurfaceBundle(
        pluginId: String,
        surfaceId: String
    ) async throws -> PluginSurfaceBundleResponse {
        guard let engine = activeEngine else {
            throw PluginBridgeError(code: "HUB_OFFLINE", message: "Hub is offline")
        }
        return try await engine.fetchPluginSurfaceBundle(pluginId: pluginId, surfaceId: surfaceId)
    }

    func getPluginKv(pluginId: String, key: String) async throws -> PluginKvResponse {
        guard let engine = activeEngine else {
            throw PluginBridgeError(code: "HUB_OFFLINE", message: "Hub is offline")
        }
        return try await engine.getPluginKv(pluginId: pluginId, key: key)
    }

    func setPluginKv(pluginId: String, key: String, value: JSONValue) async throws -> PluginKvResponse {
        guard let engine = activeEngine else {
            throw PluginBridgeError(code: "HUB_OFFLINE", message: "Hub is offline")
        }
        return try await engine.setPluginKv(pluginId: pluginId, key: key, value: value)
    }

    func deletePluginKv(pluginId: String, key: String) async throws -> PluginKvDeleteResponse {
        guard let engine = activeEngine else {
            throw PluginBridgeError(code: "HUB_OFFLINE", message: "Hub is offline")
        }
        return try await engine.deletePluginKv(pluginId: pluginId, key: key)
    }

    func pluginCreateWorkstream(
        title: String,
        briefMd: String? = nil,
        phase: String? = nil,
        coordinatorBotId: String? = nil,
        projectId: String? = nil
    ) async throws -> JSONValue {
        guard let engine = activeEngine else {
            throw PluginBridgeError(code: "HUB_OFFLINE", message: "Hub is offline")
        }
        let result = try await engine.pluginCreateWorkstream(
            title: title,
            briefMd: briefMd,
            phase: phase,
            coordinatorBotId: coordinatorBotId,
            projectId: projectId
        )
        Task { [weak self] in
            await self?.refreshActiveHub()
        }
        return result
    }

    func pluginCreateSessionAndSendTurn(
        botId: String,
        prompt: String,
        workstreamId: String? = nil,
        title: String? = nil,
        ephemeralContext: String? = nil,
        displayPreview: String? = nil
    ) async throws -> JSONValue {
        guard let engine = activeEngine else {
            throw PluginBridgeError(code: "HUB_OFFLINE", message: "Hub is offline")
        }
        let result = try await engine.pluginCreateSessionAndSendTurn(
            botId: botId,
            prompt: prompt,
            workstreamId: workstreamId,
            title: title,
            ephemeralContext: ephemeralContext,
            displayPreview: displayPreview
        )
        Task { [weak self] in
            await self?.refreshActiveHub()
        }
        return result
    }

    func pluginUpsertLiveStateBoard(
        scope: String,
        scopeId: String? = nil,
        key: String,
        summary: String,
        content: String,
        ttlDays: Int? = nil
    ) async throws -> JSONValue {
        guard let engine = activeEngine else {
            throw PluginBridgeError(code: "HUB_OFFLINE", message: "Hub is offline")
        }
        return try await engine.pluginUpsertLiveStateBoard(
            scope: scope,
            scopeId: scopeId,
            key: key,
            summary: summary,
            content: content,
            ttlDays: ttlDays
        )
    }

    // MARK: - `/ws/ui` Plugin Event Helpers

    internal func handlePluginsUpdatedWsEvent(_ event: PluginsUpdatedEvent) {
        lastPluginsUpdatedEvent = event
        pluginsUpdatedEpoch &+= 1
        #if DEBUG
        guard !isShowcaseMode else { return }
        #endif
        Task { [weak self] in
            guard let self else { return }
            _ = await self.fetchPlugins()
        }
    }

    internal func handlePluginSnapshotUpdatedWsEvent(_ event: PluginSnapshotUpdatedEvent) {
        lastPluginSnapshotEvent = event
        pluginSnapshotEventRevision &+= 1

        // Immediate optimistic badge update when single-source plugin delivers summary directly
        if let summary = event.summary,
           let idx = plugins.firstIndex(where: { $0.id == event.pluginId }),
           plugins[idx].dataSources.count <= 1 {
            plugins[idx].summaryBadges = summary
        }

        #if DEBUG
        guard !isShowcaseMode else { return }
        #endif
        // Coalesce multi-source snapshot bursts into a single authoritative catalog refresh (350ms)
        pluginBadgeRefreshTask?.cancel()
        pluginBadgeRefreshTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(350))
            guard !Task.isCancelled, let self else { return }
            _ = await self.fetchPlugins()
        }
    }
}
