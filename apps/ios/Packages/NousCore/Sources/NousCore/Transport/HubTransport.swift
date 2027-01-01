import Foundation

public enum ConnectionBadge: String, Codable, Sendable, Equatable {
    case directLan = "direct_lan"
    case directVpn = "direct_vpn"
    case e2eeRelay = "e2ee_relay"
    case connecting = "connecting"
    case offline = "offline"

    public var label: String {
        switch self {
        case .directLan: return "Direct LAN"
        case .directVpn: return "Direct VPN"
        case .e2eeRelay: return "E2EE Relay"
        case .connecting: return "Connecting"
        case .offline: return "Offline"
        }
    }
}

public struct ConnectionStatus: Sendable, Equatable {
    public let badge: ConnectionBadge
    public let rttMs: Int?
    public let endpointDescription: String?

    public init(badge: ConnectionBadge, rttMs: Int? = nil, endpointDescription: String? = nil) {
        self.badge = badge
        self.rttMs = rttMs
        self.endpointDescription = endpointDescription
    }
}

public struct HubHttpResponse: Sendable {
    public let status: Int
    public let headers: [String: String]
    public let body: Data

    public init(status: Int, headers: [String: String], body: Data) {
        self.status = status
        self.headers = headers
        self.body = body
    }

    public func decode<T: Decodable>(_ type: T.Type) throws -> T {
        try JSONDecoder().decode(type, from: body)
    }

    public var text: String {
        String(data: body, encoding: .utf8) ?? ""
    }
}

public enum HubTransportError: Error, Sendable, Equatable, LocalizedError {
    case invalidUrl(String)
    case unauthorized
    case deviceRevoked(code: Int, reason: String)
    case relayForbiddenByBoundary
    case relayInsecureTransport(String)
    case httpError(status: Int, body: String)
    case handshakeFailed(String)
    case timeout(String)
    case disconnected(String)
    case uploadFailed(String)
    case decompressionFailed(String)

    public var errorDescription: String? {
        switch self {
        case .invalidUrl(let u): return "Invalid Hub URL: \(u)"
        case .unauthorized: return "HTTP 401 Unauthorized (device token revoked or invalid)"
        case .deviceRevoked(let code, let reason): return "Device revoked (\(code)): \(reason)"
        case .relayForbiddenByBoundary: return "CLOUD_PORT_FORBIDDEN_BY_BOUNDARY: Relay is strictly disabled for intranet_only Hubs"
        case .relayInsecureTransport(let msg): return "RELAY_INSECURE_TRANSPORT: \(msg)"
        case .httpError(let status, let body): return "HTTP \(status): \(body.prefix(240))"
        case .handshakeFailed(let msg): return "E2EE handshake failed: \(msg)"
        case .timeout(let msg): return "Transport timeout: \(msg)"
        case .disconnected(let msg): return "Transport disconnected: \(msg)"
        case .uploadFailed(let msg): return "Blob upload failed: \(msg)"
        case .decompressionFailed(let msg): return "Response decompression failed: \(msg)"
        }
    }

    public var triggersSelfDestruct: Bool {
        switch self {
        case .unauthorized, .deviceRevoked: return true
        default: return false
        }
    }
}

public final class UiEventStreamHandle: Sendable {
    private let _updateSubscription: @Sendable (String?, UiWsEphemeralMode) async -> Void
    private let _close: @Sendable () async -> Void

    public init(
        updateSubscription: @escaping @Sendable (String?, UiWsEphemeralMode) async -> Void,
        close: @escaping @Sendable () async -> Void
    ) {
        self._updateSubscription = updateSubscription
        self._close = close
    }

    public func updateSubscription(activeSessionId: String?, ephemeralMode: UiWsEphemeralMode = .activeOnly) async {
        await _updateSubscription(activeSessionId, ephemeralMode)
    }

    public func close() async {
        await _close()
    }
}

public protocol HubTransport: Sendable {
    var transportKind: ConnectionBadge { get }
    var endpointDescription: String { get }

    func request(
        method: String,
        path: String,
        headers: [String: String],
        body: Data?,
        timeoutSeconds: TimeInterval
    ) async throws -> HubHttpResponse

    func openUiEventStream(
        activeSessionId: String?,
        ephemeralMode: UiWsEphemeralMode,
        onFrame: @escaping @Sendable (UiWsFrame) -> Void,
        onClose: @escaping @Sendable (Int, String) -> Void
    ) async throws -> UiEventStreamHandle

    func uploadArtifact(
        data: Data,
        mimeType: String,
        sessionId: String?,
        filename: String?
    ) async throws -> ArtifactUploadResponse

    func ping(timeoutSeconds: TimeInterval) async throws -> Int

    func close() async
}

public extension HubTransport {
    func request(
        method: String,
        path: String,
        headers: [String: String] = [:],
        body: Data? = nil,
        timeoutSeconds: TimeInterval = 15
    ) async throws -> HubHttpResponse {
        try await request(method: method, path: path, headers: headers, body: body, timeoutSeconds: timeoutSeconds)
    }

    func requestJSON<Body: Encodable, Res: Decodable>(
        method: String,
        path: String,
        body: Body,
        idempotencyKey: String? = nil,
        as responseType: Res.Type,
        timeoutSeconds: TimeInterval = 15
    ) async throws -> Res {
        var headers = ["content-type": "application/json"]
        if let idempotencyKey {
            headers["idempotency-key"] = idempotencyKey
        }
        let encoded = try JSONEncoder().encode(body)
        let res = try await request(method: method, path: path, headers: headers, body: encoded, timeoutSeconds: timeoutSeconds)
        if res.status == 401 {
            throw HubTransportError.unauthorized
        }
        guard (200..<300).contains(res.status) else {
            throw HubTransportError.httpError(status: res.status, body: res.text)
        }
        return try res.decode(responseType)
    }

    func getJSON<Res: Decodable>(
        path: String,
        as responseType: Res.Type,
        timeoutSeconds: TimeInterval = 15
    ) async throws -> Res {
        let res = try await request(method: "GET", path: path, headers: [:], body: nil, timeoutSeconds: timeoutSeconds)
        if res.status == 401 {
            throw HubTransportError.unauthorized
        }
        guard (200..<300).contains(res.status) else {
            throw HubTransportError.httpError(status: res.status, body: res.text)
        }
        return try res.decode(responseType)
    }
}
