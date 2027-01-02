import Foundation
#if canImport(os)
import os
#endif

/// Sanitized diagnostic payload emitted whenever an incoming `/ws/ui` WebSocket frame fails to decode.
/// Never contains raw frame content, device tokens, or secrets.
public struct DirectTransportFrameDecodeError: Sendable, Equatable {
    public let byteCount: Int
    public let reason: String

    public init(byteCount: Int, reason: String) {
        self.byteCount = byteCount
        self.reason = reason
    }
}

/// Internal seam over `URLSessionWebSocketTask` enabling deterministic unit tests for
/// initial `subscribe` error propagation and `/ws/ui` frame decode error reporting.
internal protocol DirectWebSocketTask: AnyObject, Sendable {
    var closeCodeRawValue: Int { get }
    var closeReasonData: Data? { get }
    func resume()
    func send(_ message: URLSessionWebSocketTask.Message) async throws
    func receive() async throws -> URLSessionWebSocketTask.Message
    func cancel(with closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?)
}

internal struct DirectWebSocketConnection: Sendable {
    let task: any DirectWebSocketTask
    let invalidate: @Sendable () -> Void
}

internal typealias DirectWebSocketFactory = @Sendable (URLRequest, WebSocketCloseDelegate) -> DirectWebSocketConnection

private final class URLSessionWebSocketTaskAdapter: DirectWebSocketTask, @unchecked Sendable {
    private let task: URLSessionWebSocketTask

    init(_ task: URLSessionWebSocketTask) {
        self.task = task
    }

    var closeCodeRawValue: Int { task.closeCode.rawValue }
    var closeReasonData: Data? { task.closeReason }
    func resume() { task.resume() }
    func send(_ message: URLSessionWebSocketTask.Message) async throws { try await task.send(message) }
    func receive() async throws -> URLSessionWebSocketTask.Message { try await task.receive() }
    func cancel(with closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        task.cancel(with: closeCode, reason: reason)
    }
}

/// WebSocket delegate capturing exact RFC 6455 close codes (including `4001 DEVICE_REVOKED`).
final class WebSocketCloseDelegate: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var _onOpen: (@Sendable () -> Void)?
    private var _onClose: (@Sendable (Int, String) -> Void)?
    private var closedReported = false

    func configure(
        onOpen: (@Sendable () -> Void)? = nil,
        onClose: @escaping @Sendable (Int, String) -> Void
    ) {
        lock.lock()
        _onOpen = onOpen
        _onClose = onClose
        closedReported = false
        lock.unlock()
    }

    func suppressClose() {
        lock.lock()
        closedReported = true
        _onClose = nil
        _onOpen = nil
        lock.unlock()
    }

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
        lock.lock()
        let cb = _onOpen
        lock.unlock()
        cb?()
    }

    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
        reason: Data?
    ) {
        let reasonStr = reason.flatMap { String(data: $0, encoding: .utf8) } ?? ""
        reportClose(code: closeCode.rawValue, reason: reasonStr)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let error {
            reportClose(code: 1006, reason: error.localizedDescription)
        }
    }

    func reportClose(code: Int, reason: String) {
        lock.lock()
        guard !closedReported else {
            lock.unlock()
            return
        }
        closedReported = true
        let cb = _onClose
        lock.unlock()
        cb?(code, reason)
    }
}

/// Direct LAN/VPN Hub transport over HTTP(S) REST + `/ws/ui` WebSocket.
public final class DirectTransport: HubTransport, @unchecked Sendable {
    #if canImport(os)
    private static let logger = Logger(subsystem: "org.nous.ios.core", category: "DirectTransport")
    #endif

    public let baseUrl: URL
    public let deviceToken: String
    public let transportKind: ConnectionBadge
    public let endpointDescription: String

    private let session: URLSession
    private let stateLock = NSLock()
    private var isClosed = false
    private let onRevoked: (@Sendable (String) -> Void)?
    private let onFrameDecodeError: (@Sendable (DirectTransportFrameDecodeError) -> Void)?
    private let heartbeatIntervalSeconds: TimeInterval
    private let webSocketFactory: DirectWebSocketFactory?

    public convenience init(
        baseUrl: URL,
        deviceToken: String,
        transportKind: ConnectionBadge = .directLan,
        heartbeatIntervalSeconds: TimeInterval = 25,
        onRevoked: (@Sendable (String) -> Void)? = nil,
        onFrameDecodeError: (@Sendable (DirectTransportFrameDecodeError) -> Void)? = nil
    ) {
        self.init(
            baseUrl: baseUrl,
            deviceToken: deviceToken,
            transportKind: transportKind,
            heartbeatIntervalSeconds: heartbeatIntervalSeconds,
            onRevoked: onRevoked,
            onFrameDecodeError: onFrameDecodeError,
            webSocketFactory: nil
        )
    }

    internal init(
        baseUrl: URL,
        deviceToken: String,
        transportKind: ConnectionBadge = .directLan,
        heartbeatIntervalSeconds: TimeInterval = 25,
        onRevoked: (@Sendable (String) -> Void)? = nil,
        onFrameDecodeError: (@Sendable (DirectTransportFrameDecodeError) -> Void)? = nil,
        webSocketFactory: DirectWebSocketFactory? = nil
    ) {
        self.baseUrl = baseUrl
        self.deviceToken = deviceToken
        self.transportKind = transportKind
        self.endpointDescription = baseUrl.absoluteString
        self.heartbeatIntervalSeconds = heartbeatIntervalSeconds
        self.onRevoked = onRevoked
        self.onFrameDecodeError = onFrameDecodeError
        self.webSocketFactory = webSocketFactory

        let config = URLSessionConfiguration.ephemeral
        config.waitsForConnectivity = false
        config.timeoutIntervalForRequest = 20
        self.session = URLSession(configuration: config)
    }

    private static func codingPathString(_ path: [any CodingKey]) -> String {
        guard !path.isEmpty else { return "<root>" }
        return path.map { key in
            if let intVal = key.intValue {
                return "[\(intVal)]"
            }
            return key.stringValue
        }.joined(separator: ".")
    }

    internal static func sanitizedDecodeErrorReason(_ error: Error) -> String {
        switch error {
        case DecodingError.typeMismatch(let expectedType, let context):
            return "typeMismatch(\(expectedType)) at \(codingPathString(context.codingPath))"
        case DecodingError.valueNotFound(let expectedType, let context):
            return "valueNotFound(\(expectedType)) at \(codingPathString(context.codingPath))"
        case DecodingError.keyNotFound(let key, let context):
            return "keyNotFound(\(key.stringValue)) at \(codingPathString(context.codingPath))"
        case DecodingError.dataCorrupted(let context):
            // Omit context.debugDescription so malformed payloads containing tokens/secrets are never logged.
            return "dataCorrupted at \(codingPathString(context.codingPath))"
        default:
            return "decodeError(\(String(describing: type(of: error))))"
        }
    }

    private static func logFrameDecodeError(_ error: DirectTransportFrameDecodeError) {
        #if canImport(os)
        logger.error("Failed to decode /ws/ui frame (bytes=\(error.byteCount, privacy: .public), reason=\(error.reason, privacy: .public))")
        #endif
    }

    deinit {
        session.invalidateAndCancel()
    }

    public var isTransportClosed: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return isClosed
    }

    private func performDataRequest(_ req: URLRequest) async throws -> (Data, URLResponse) {
        let cancelState = CancellableDataTaskState()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<(Data, URLResponse), Error>) in
                let resumeOnce = OnceContinuation(continuation)

                self.stateLock.lock()
                if self.isClosed {
                    self.stateLock.unlock()
                    resumeOnce.resume(throwing: HubTransportError.disconnected("DirectTransport is closed"))
                    return
                }
                let task = self.session.dataTask(with: req) { [weak self] data, response, error in
                    if let error {
                        if let self, self.isTransportClosed {
                            resumeOnce.resume(throwing: HubTransportError.disconnected("DirectTransport closed during request"))
                            return
                        }
                        if let urlErr = error as? URLError, urlErr.code == .cancelled {
                            resumeOnce.resume(throwing: HubTransportError.disconnected("Request cancelled"))
                            return
                        }
                        resumeOnce.resume(throwing: error)
                        return
                    }
                    guard let data, let response else {
                        resumeOnce.resume(throwing: HubTransportError.disconnected("Empty response"))
                        return
                    }
                    resumeOnce.resume(returning: (data, response))
                }
                let shouldCancelImmediately = cancelState.attach(task)
                if shouldCancelImmediately {
                    task.cancel()
                } else {
                    task.resume()
                }
                self.stateLock.unlock()
            }
        } onCancel: {
            cancelState.cancel()
        }
    }

    public static func inferBadge(for url: URL) -> ConnectionBadge {
        let host = (url.host ?? "").lowercased()
        if host.hasPrefix("100.") || host.hasSuffix(".ts.net") || host.contains("vpn") || host.hasPrefix("10.") {
            return .directVpn
        }
        return .directLan
    }

    private func buildUrl(path: String) throws -> URL {
        let baseStr = baseUrl.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let normalizedPath = path.hasPrefix("/") ? path : "/\(path)"
        guard let url = URL(string: baseStr + normalizedPath) else {
            throw HubTransportError.invalidUrl(baseStr + normalizedPath)
        }
        return url
    }

    private func buildWsUrl(path: String) throws -> URL {
        let httpUrl = try buildUrl(path: path)
        guard var comps = URLComponents(url: httpUrl, resolvingAgainstBaseURL: false) else {
            throw HubTransportError.invalidUrl(httpUrl.absoluteString)
        }
        comps.scheme = (comps.scheme?.lowercased() == "https") ? "wss" : "ws"
        guard let wsUrl = comps.url else {
            throw HubTransportError.invalidUrl(httpUrl.absoluteString)
        }
        return wsUrl
    }

    public func request(
        method: String,
        path: String,
        headers: [String: String] = [:],
        body: Data? = nil,
        timeoutSeconds: TimeInterval = 15
    ) async throws -> HubHttpResponse {
        let url = try buildUrl(path: path)
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeoutSeconds)
        req.httpMethod = method.uppercased()
        req.httpBody = body
        if !deviceToken.isEmpty {
            req.setValue("Bearer \(deviceToken)", forHTTPHeaderField: "Authorization")
        }
        for (k, v) in headers {
            req.setValue(v, forHTTPHeaderField: k)
        }

        let (data, rawRes) = try await performDataRequest(req)
        guard let httpRes = rawRes as? HTTPURLResponse else {
            throw HubTransportError.disconnected("Non-HTTP response")
        }

        // Throw `.unauthorized` for post-auth HTTP 401 so SyncEngine can verify revocation against
        // `GET /api/v1/devices/me` before wiping credentials (transient 401s never self-destruct).
        if httpRes.statusCode == 401 && !deviceToken.isEmpty {
            throw HubTransportError.unauthorized
        }

        var normalizedHeaders: [String: String] = [:]
        for (k, v) in httpRes.allHeaderFields {
            normalizedHeaders[String(describing: k).lowercased()] = String(describing: v)
        }
        return HubHttpResponse(status: httpRes.statusCode, headers: normalizedHeaders, body: data)
    }

    public func uploadArtifact(
        data: Data,
        mimeType: String,
        sessionId: String?,
        filename: String?
    ) async throws -> ArtifactUploadResponse {
        var headers = ["content-type": mimeType]
        if let sessionId, !sessionId.isEmpty {
            headers["x-session-id"] = sessionId
        }
        let uploadTimeout = ArtifactUploadTimeoutPolicy.timeoutSeconds(forByteCount: data.count)
        let res = try await request(
            method: "POST",
            path: "/api/v1/artifacts",
            headers: headers,
            body: data,
            timeoutSeconds: uploadTimeout
        )
        guard (200..<300).contains(res.status) else {
            throw HubTransportError.uploadFailed("HTTP \(res.status): \(res.text)")
        }
        return try res.decode(ArtifactUploadResponse.self)
    }

    public func ping(timeoutSeconds: TimeInterval = 3) async throws -> Int {
        let start = Date()
        let res = try await request(method: "GET", path: "/api/v1/auth/status", headers: [:], body: nil, timeoutSeconds: timeoutSeconds)
        guard (200..<300).contains(res.status) else {
            throw HubTransportError.httpError(status: res.status, body: res.text)
        }
        return max(1, Int(Date().timeIntervalSince(start) * 1000))
    }

    public func openUiEventStream(
        activeSessionId: String?,
        ephemeralMode: UiWsEphemeralMode = .activeOnly,
        onFrame: @escaping @Sendable (UiWsFrame) -> Void,
        onClose: @escaping @Sendable (Int, String) -> Void
    ) async throws -> UiEventStreamHandle {
        guard !isTransportClosed else {
            throw HubTransportError.disconnected("DirectTransport is closed")
        }
        let wsUrl = try buildWsUrl(path: "/ws/ui")
        var req = URLRequest(url: wsUrl)
        if !deviceToken.isEmpty {
            req.setValue("Bearer \(deviceToken)", forHTTPHeaderField: "Authorization")
        }

        let delegate = WebSocketCloseDelegate()
        let connection: DirectWebSocketConnection
        if let customFactory = webSocketFactory {
            connection = customFactory(req, delegate)
        } else {
            let wsConfig = URLSessionConfiguration.ephemeral
            wsConfig.waitsForConnectivity = false
            let wsSession = URLSession(configuration: wsConfig, delegate: delegate, delegateQueue: nil)
            let urlTask = wsSession.webSocketTask(with: req)
            connection = DirectWebSocketConnection(
                task: URLSessionWebSocketTaskAdapter(urlTask),
                invalidate: { wsSession.invalidateAndCancel() }
            )
        }
        let task = connection.task
        let invalidateSession = connection.invalidate

        let heartbeatTracker = HeartbeatTracker()
        let revokedCallback = self.onRevoked
        let decodeErrorCallback = self.onFrameDecodeError
        let hbInterval = self.heartbeatIntervalSeconds

        let heartbeatTask = Task {
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: UInt64(hbInterval * 1_000_000_000))
                if Task.isCancelled { break }
                if !heartbeatTracker.consumeAliveOrFail() {
                    task.cancel(with: .goingAway, reason: Data("HEARTBEAT_TIMEOUT".utf8))
                    delegate.reportClose(code: 1001, reason: "HEARTBEAT_TIMEOUT")
                    break
                }
                try? await task.send(.string(#"{"type":"ping"}"#))
            }
        }

        delegate.configure(
            onOpen: nil,
            onClose: { code, reason in
                heartbeatTask.cancel()
                if code == 4001 || reason == "DEVICE_REVOKED" {
                    revokedCallback?(reason.isEmpty ? "DEVICE_REVOKED" : reason)
                }
                onClose(code, reason)
                invalidateSession()
            }
        )

        // Start receive loop immediately on resume so immediate server `hello` frame is never dropped
        let receiveTask = Task {
            let decoder = JSONDecoder()
            while !Task.isCancelled {
                do {
                    let message = try await task.receive()
                    heartbeatTracker.markAlive()
                    let frameData: Data?
                    switch message {
                    case .string(let s):
                        frameData = Data(s.utf8)
                    case .data(let d):
                        frameData = d
                    @unknown default:
                        frameData = nil
                    }
                    if let data = frameData {
                        do {
                            let frame = try decoder.decode(UiWsFrame.self, from: data)
                            onFrame(frame)
                        } catch {
                            let diagnostic = DirectTransportFrameDecodeError(
                                byteCount: data.count,
                                reason: Self.sanitizedDecodeErrorReason(error)
                            )
                            Self.logFrameDecodeError(diagnostic)
                            decodeErrorCallback?(diagnostic)
                        }
                    } else {
                        let diagnostic = DirectTransportFrameDecodeError(
                            byteCount: 0,
                            reason: "unsupportedWebSocketMessageKind"
                        )
                        Self.logFrameDecodeError(diagnostic)
                        decodeErrorCallback?(diagnostic)
                    }
                } catch {
                    let closeCode = task.closeCodeRawValue
                    let closeReason = task.closeReasonData.flatMap { String(data: $0, encoding: .utf8) } ?? error.localizedDescription
                    delegate.reportClose(code: closeCode > 0 ? closeCode : 1006, reason: closeReason)
                    break
                }
            }
        }

        let teardownOnce = TeardownOnceFlag()
        let teardownBeforeReturningHandle: @Sendable (URLSessionWebSocketTask.CloseCode, String) -> Void = { closeCode, reason in
            guard teardownOnce.claim() else { return }
            delegate.suppressClose()
            heartbeatTask.cancel()
            receiveTask.cancel()
            task.cancel(with: closeCode, reason: Data(reason.utf8))
            invalidateSession()
        }

        task.resume()

        // If caller was cancelled while opening, clean up immediately so wsSession/tasks never leak
        if Task.isCancelled {
            teardownBeforeReturningHandle(.normalClosure, "CLIENT_CANCELLED")
            throw CancellationError()
        }

        // Send initial selective subscription frame; propagate failures and tear down cleanly so callers retry.
        let subMsg = UiWsSubscribeMessage(activeSessionId: activeSessionId, ephemeralMode: ephemeralMode)
        do {
            let encoded = try JSONEncoder().encode(subMsg)
            guard let subText = String(data: encoded, encoding: .utf8) else {
                throw HubTransportError.disconnected("Failed to encode initial /ws/ui subscribe frame")
            }
            try await withTaskCancellationHandler {
                try await task.send(.string(subText))
            } onCancel: {
                teardownBeforeReturningHandle(.normalClosure, "CLIENT_CANCELLED")
            }
        } catch {
            let isCancelled = error is CancellationError || Task.isCancelled
            teardownBeforeReturningHandle(
                isCancelled ? .normalClosure : .goingAway,
                isCancelled ? "CLIENT_CANCELLED" : "SUBSCRIBE_FAILED"
            )
            throw error
        }

        if Task.isCancelled {
            teardownBeforeReturningHandle(.normalClosure, "CLIENT_CANCELLED")
            throw CancellationError()
        }

        return UiEventStreamHandle(
            updateSubscription: { nextSessionId, nextMode in
                let msg = UiWsSubscribeMessage(activeSessionId: nextSessionId, ephemeralMode: nextMode)
                if let encoded = try? JSONEncoder().encode(msg), let str = String(data: encoded, encoding: .utf8) {
                    try? await task.send(.string(str))
                }
            },
            close: {
                heartbeatTask.cancel()
                receiveTask.cancel()
                task.cancel(with: .normalClosure, reason: Data("CLIENT_CLOSED".utf8))
                invalidateSession()
            }
        )
    }

    public func close() async {
        let shouldInvalidate: Bool = stateLock.withLock {
            if isClosed { return false }
            isClosed = true
            return true
        }
        if shouldInvalidate {
            session.invalidateAndCancel()
        }
    }
}

private final class OnceContinuation<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<T, Error>?

    init(_ continuation: CheckedContinuation<T, Error>) {
        self.continuation = continuation
    }

    func resume(returning value: T) {
        let cont: CheckedContinuation<T, Error>? = lock.withLock {
            let c = continuation
            continuation = nil
            return c
        }
        cont?.resume(returning: value)
    }

    func resume(throwing error: Error) {
        let cont: CheckedContinuation<T, Error>? = lock.withLock {
            let c = continuation
            continuation = nil
            return c
        }
        cont?.resume(throwing: error)
    }
}

private final class CancellableDataTaskState: @unchecked Sendable {
    private let lock = NSLock()
    private var task: URLSessionDataTask?
    private var isCancelled = false

    func attach(_ dataTask: URLSessionDataTask) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        task = dataTask
        return isCancelled
    }

    func cancel() {
        let existing: URLSessionDataTask? = lock.withLock {
            isCancelled = true
            return task
        }
        existing?.cancel()
    }
}

private final class TeardownOnceFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var claimed = false

    func claim() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if claimed { return false }
        claimed = true
        return true
    }
}

private final class HeartbeatTracker: @unchecked Sendable {
    private let lock = NSLock()
    private var alive = true

    func markAlive() {
        lock.lock()
        alive = true
        lock.unlock()
    }

    func consumeAliveOrFail() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if !alive { return false }
        alive = false
        return true
    }
}
