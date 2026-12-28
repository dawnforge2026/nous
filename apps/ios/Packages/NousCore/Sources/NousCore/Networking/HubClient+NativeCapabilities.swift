import Foundation

private struct SessionSetModeBody: Encodable, Sendable {
    let modeId: String
}

private struct SessionSetConfigOptionBody: Encodable, Sendable {
    let configId: String
    let value: String
}

private struct SessionCompactEmptyBody: Encodable, Sendable {}

// MARK: - HubTransport Native Capabilities REST Extensions

public extension HubTransport {
    /// Fetches merged session + `(nodeId, provider)` cached ACP native capabilities (`GET /api/v1/sessions/:id/native-capabilities`).
    func fetchSessionNativeCapabilities(
        sessionId: String
    ) async throws -> ProviderNativeCapabilitiesSnapshot {
        let escaped = Self.escapeNativePathSegment(sessionId)
        return try await getJSON(
            path: "/api/v1/sessions/\(escaped)/native-capabilities",
            as: ProviderNativeCapabilitiesSnapshot.self
        )
    }

    /// Persists and applies a provider-native mode live (`POST /api/v1/sessions/:id/mode`).
    func setSessionMode(
        sessionId: String,
        modeId: String
    ) async throws -> SessionSetModeResponse {
        let escaped = Self.escapeNativePathSegment(sessionId)
        return try await requestJSON(
            method: "POST",
            path: "/api/v1/sessions/\(escaped)/mode",
            body: SessionSetModeBody(modeId: modeId),
            as: SessionSetModeResponse.self
        )
    }

    /// Persists and applies a provider-native extra config option live (`POST /api/v1/sessions/:id/config-option`).
    func setSessionConfigOption(
        sessionId: String,
        configId: String,
        value: String
    ) async throws -> SessionSetConfigOptionResponse {
        let escaped = Self.escapeNativePathSegment(sessionId)
        return try await requestJSON(
            method: "POST",
            path: "/api/v1/sessions/\(escaped)/config-option",
            body: SessionSetConfigOptionBody(configId: configId, value: value),
            as: SessionSetConfigOptionResponse.self
        )
    }

    /// Triggers native in-place compaction (`POST /api/v1/sessions/:id/compact`).
    func triggerSessionCompact(
        sessionId: String
    ) async throws -> SessionCompactResponse {
        let escaped = Self.escapeNativePathSegment(sessionId)
        return try await requestJSON(
            method: "POST",
            path: "/api/v1/sessions/\(escaped)/compact",
            body: SessionCompactEmptyBody(),
            idempotencyKey: "ios_compact_\(UUID().uuidString.lowercased())",
            as: SessionCompactResponse.self
        )
    }

    private static func escapeNativePathSegment(_ raw: String) -> String {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/?#")
        return raw.addingPercentEncoding(withAllowedCharacters: allowed) ?? raw
    }
}

// MARK: - SyncEngine Native Capabilities Helpers

public extension SyncEngine {
    func fetchSessionNativeCapabilities(
        sessionId: String
    ) async throws -> ProviderNativeCapabilitiesSnapshot {
        let transport = try await resolveNativeCapabilitiesTransport()
        defer { Task { await transport.close() } }
        return try await transport.fetchSessionNativeCapabilities(sessionId: sessionId)
    }

    func setSessionMode(
        sessionId: String,
        modeId: String
    ) async throws -> SessionSetModeResponse {
        let transport = try await resolveNativeCapabilitiesTransport()
        defer { Task { await transport.close() } }
        return try await transport.setSessionMode(sessionId: sessionId, modeId: modeId)
    }

    func setSessionConfigOption(
        sessionId: String,
        configId: String,
        value: String
    ) async throws -> SessionSetConfigOptionResponse {
        let transport = try await resolveNativeCapabilitiesTransport()
        defer { Task { await transport.close() } }
        return try await transport.setSessionConfigOption(
            sessionId: sessionId,
            configId: configId,
            value: value
        )
    }

    func triggerSessionCompact(
        sessionId: String
    ) async throws -> SessionCompactResponse {
        let transport = try await resolveNativeCapabilitiesTransport()
        defer { Task { await transport.close() } }
        return try await transport.triggerSessionCompact(sessionId: sessionId)
    }

    private func resolveNativeCapabilitiesTransport() async throws -> any HubTransport {
        let keychain = KeychainStore()
        let token = (try? keychain.loadDeviceToken(hubId: hub.id)) ?? ""
        let identity = try? keychain.loadIdentity(hubId: hub.id)
        let r = SmartRouter(hub: hub, deviceToken: token, identity: identity)
        return try await r.resolveTransport()
    }
}
