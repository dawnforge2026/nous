import Foundation

// MARK: - /ws/ui Real-Time Event Frames

public enum UiWsEphemeralMode: String, Codable, Sendable {
    case all
    case activeOnly = "active_only"
    case none
}

public struct UiWsSubscribeMessage: Codable, Sendable {
    public let type: String
    public let activeSessionId: String?
    public let ephemeralMode: UiWsEphemeralMode?

    public init(activeSessionId: String?, ephemeralMode: UiWsEphemeralMode = .activeOnly) {
        self.type = "subscribe"
        self.activeSessionId = activeSessionId
        self.ephemeralMode = ephemeralMode
    }
}

public struct UiWsFrame: Codable, Sendable, Equatable {
    public let scope: String?
    public let event: JSONValue?
    public let syncSeq: Int?
    public let type: String?

    public var isPong: Bool { type == "pong" }
    public var isSystemHello: Bool { scope == "system" && event?["type"]?.stringValue == "hello" }
    public var isSystemSubscribed: Bool { scope == "system" && event?["type"]?.stringValue == "subscribed" }
    public var isEphemeral: Bool { scope == "ephemeral" }
    public var isDurable: Bool { scope == "durable" }
}

// MARK: - E2EE Business Tunnel Multiplexer Envelopes

public struct CloudPortEnvelope: Codable, Sendable, Equatable {
    public let type: String
    public let id: String?
    public let payload: JSONValue
    public let timestamp: Int64

    public init(type: String, id: String? = nil, payload: JSONValue, timestamp: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) {
        self.type = type
        self.id = id
        self.payload = payload
        self.timestamp = timestamp
    }
}

public struct RelayTunnelHttpReqPayload: Codable, Sendable, Equatable {
    public let method: String
    public let path: String
    public let headers: [String: String]?
    public let bodyB64: String?

    public init(method: String, path: String, headers: [String: String]? = nil, bodyB64: String? = nil) {
        self.method = method
        self.path = path
        self.headers = headers
        self.bodyB64 = bodyB64
    }
}

public struct RelayTunnelHttpResPayload: Codable, Sendable, Equatable {
    public let status: Int
    public let headers: [String: String]
    public let bodyB64: String?
    public let bodyEncoding: String?
    public let chunked: Bool
    public let totalBytes: Int?
    public let totalChunks: Int?

    public init(
        status: Int,
        headers: [String: String],
        bodyB64: String? = nil,
        bodyEncoding: String? = nil,
        chunked: Bool = false,
        totalBytes: Int? = nil,
        totalChunks: Int? = nil
    ) {
        self.status = status
        self.headers = headers
        self.bodyB64 = bodyB64
        self.bodyEncoding = bodyEncoding
        self.chunked = chunked
        self.totalBytes = totalBytes
        self.totalChunks = totalChunks
    }
}

public struct RelayTunnelHttpResChunkPayload: Codable, Sendable, Equatable {
    public let seq: Int
    public let dataB64: String
    public let final: Bool
}

public struct RelayTunnelBlobResultPayload: Codable, Sendable, Equatable {
    public let uploadId: String
    public let artifact: ArtifactMeta
    public let token: String
    public let downloadUrl: String
}
