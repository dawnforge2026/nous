import Foundation

// MARK: - HubTransport Subagent REST Extensions

public extension HubTransport {
    /// Fetches turn-scoped or session-wide subagent summary records (`GET /api/v1/sessions/:id/subagents`).
    func fetchSessionSubagents(
        sessionId: String,
        turnIndex: Int? = nil
    ) async throws -> SessionSubagentsResponse {
        let escapedSession = Self.escapeSubagentPathSegment(sessionId)
        var path = "/api/v1/sessions/\(escapedSession)/subagents"
        if let turnIndex, turnIndex >= 0 {
            path += "?turnIndex=\(turnIndex)"
        }
        return try await getJSON(path: path, as: SessionSubagentsResponse.self)
    }

    /// Fetches lazy-loaded subagent internal execution trace events (`GET /api/v1/sessions/:id/subagents/:subagentId/events`).
    func fetchSubagentEvents(
        sessionId: String,
        subagentId: String,
        onlyErrors: Bool = false,
        limit: Int? = nil,
        beforeSeq: Int? = nil,
        afterSeq: Int? = nil,
        tail: Int? = nil
    ) async throws -> SubagentEventsResponse {
        let escapedSession = Self.escapeSubagentPathSegment(sessionId)
        let escapedSubagent = Self.escapeSubagentPathSegment(subagentId)
        var queryItems: [String] = []
        if onlyErrors {
            queryItems.append("onlyErrors=1")
        }
        if let limit, limit > 0 {
            queryItems.append("limit=\(limit)")
        }
        if let beforeSeq, beforeSeq > 0 {
            queryItems.append("beforeSeq=\(beforeSeq)")
        }
        if let afterSeq, afterSeq > 0 {
            queryItems.append("afterSeq=\(afterSeq)")
        }
        if let tail, tail > 0 {
            queryItems.append("tail=\(tail)")
        }
        let suffix = queryItems.isEmpty ? "" : "?\(queryItems.joined(separator: "&"))"
        let path = "/api/v1/sessions/\(escapedSession)/subagents/\(escapedSubagent)/events\(suffix)"
        return try await getJSON(path: path, as: SubagentEventsResponse.self)
    }

    private static func escapeSubagentPathSegment(_ raw: String) -> String {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/?#")
        return raw.addingPercentEncoding(withAllowedCharacters: allowed) ?? raw
    }
}

// MARK: - MultiHubStore Convenience Helpers (Zero Edits to MultiHubStore.swift)

public extension MultiHubStore {
    /// Resolves a short-lived transport for the active Hub to query subagent summaries without touching `MultiHubStore` internals.
    func fetchSessionSubagents(
        sessionId: String,
        turnIndex: Int? = nil
    ) async throws -> SessionSubagentsResponse {
        if isShowcaseMode {
            return SessionSubagentsResponse(sessionId: sessionId, subagents: [])
        }
        let transport = try await resolveSubagentTransport()
        defer { Task { await transport.close() } }
        return try await transport.fetchSessionSubagents(sessionId: sessionId, turnIndex: turnIndex)
    }

    /// Resolves a short-lived transport for the active Hub to lazy-load subagent trace events.
    func fetchSubagentEvents(
        sessionId: String,
        subagentId: String,
        onlyErrors: Bool = false,
        limit: Int? = 120,
        beforeSeq: Int? = nil,
        afterSeq: Int? = nil,
        tail: Int? = nil
    ) async throws -> SubagentEventsResponse {
        if isShowcaseMode {
            return SubagentEventsResponse(
                sessionId: sessionId,
                subagentId: subagentId,
                summary: nil,
                events: [],
                hasMore: false,
                totalCount: 0,
                errorCount: 0
            )
        }
        let transport = try await resolveSubagentTransport()
        defer { Task { await transport.close() } }
        return try await transport.fetchSubagentEvents(
            sessionId: sessionId,
            subagentId: subagentId,
            onlyErrors: onlyErrors,
            limit: limit,
            beforeSeq: beforeSeq,
            afterSeq: afterSeq,
            tail: tail
        )
    }

    private func resolveSubagentTransport() async throws -> any HubTransport {
        guard let hub = activeHub else {
            throw HubTransportError.disconnected("No active Hub configured")
        }
        let keychain = KeychainStore()
        let token = (try? keychain.loadDeviceToken(hubId: hub.id)) ?? ""
        let identity = try? keychain.loadIdentity(hubId: hub.id)
        let router = SmartRouter(hub: hub, deviceToken: token, identity: identity)
        return try await router.resolveTransport()
    }
}
