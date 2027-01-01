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

// MARK: - SyncEngine Subagent Helpers

public extension SyncEngine {
    /// Fetches turn-scoped or session-wide subagent summaries via the shared active transport.
    func fetchSessionSubagents(
        sessionId: String,
        turnIndex: Int? = nil
    ) async throws -> SessionSubagentsResponse {
        try await withTransportRetry { transport in
            try await transport.fetchSessionSubagents(sessionId: sessionId, turnIndex: turnIndex)
        }
    }

    /// Lazy-loads subagent internal execution trace events via the shared active transport.
    func fetchSubagentEvents(
        sessionId: String,
        subagentId: String,
        onlyErrors: Bool = false,
        limit: Int? = 120,
        beforeSeq: Int? = nil,
        afterSeq: Int? = nil,
        tail: Int? = nil
    ) async throws -> SubagentEventsResponse {
        try await withTransportRetry { transport in
            try await transport.fetchSubagentEvents(
                sessionId: sessionId,
                subagentId: subagentId,
                onlyErrors: onlyErrors,
                limit: limit,
                beforeSeq: beforeSeq,
                afterSeq: afterSeq,
                tail: tail
            )
        }
    }
}

// MARK: - MultiHubStore Convenience Helpers (Reusing Shared Active Transport)

public extension MultiHubStore {
    /// Queries subagent summaries via `activeEngine` reusing the shared active transport.
    func fetchSessionSubagents(
        sessionId: String,
        turnIndex: Int? = nil
    ) async throws -> SessionSubagentsResponse {
        #if DEBUG
        if isShowcaseMode {
            return SessionSubagentsResponse(sessionId: sessionId, subagents: [])
        }
        #endif
        guard let engine = activeEngine else {
            throw HubTransportError.disconnected("Hub is offline")
        }
        return try await engine.fetchSessionSubagents(sessionId: sessionId, turnIndex: turnIndex)
    }

    /// Lazy-loads subagent trace events via `activeEngine` reusing the shared active transport.
    func fetchSubagentEvents(
        sessionId: String,
        subagentId: String,
        onlyErrors: Bool = false,
        limit: Int? = 120,
        beforeSeq: Int? = nil,
        afterSeq: Int? = nil,
        tail: Int? = nil
    ) async throws -> SubagentEventsResponse {
        #if DEBUG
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
        #endif
        guard let engine = activeEngine else {
            throw HubTransportError.disconnected("Hub is offline")
        }
        return try await engine.fetchSubagentEvents(
            sessionId: sessionId,
            subagentId: subagentId,
            onlyErrors: onlyErrors,
            limit: limit,
            beforeSeq: beforeSeq,
            afterSeq: afterSeq,
            tail: tail
        )
    }
}
