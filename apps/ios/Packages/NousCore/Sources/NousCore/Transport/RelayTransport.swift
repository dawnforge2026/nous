import CryptoKit
import Foundation
import zlib

/// Synchronous-enqueue, serialized FIFO outbound text frame queue ensuring monotonic E2EE `seq`
/// frames are transmitted strictly in order without concurrent `URLSessionWebSocketTask.send` races.
final class OutboundTextSendQueue: @unchecked Sendable {
    typealias Sender = @Sendable (String) async throws -> Void
    typealias FailureHandler = @Sendable (Error) async -> Void

    private struct Entry {
        let text: String
        let sender: Sender
        let onFailure: FailureHandler
    }

    private let lock = NSLock()
    private var queue: [Entry] = []
    private var isDraining = false
    private var drainTask: Task<Void, Never>?

    /// Synchronously appends `text` in strict caller order and starts the single FIFO drain loop if idle.
    func enqueue(_ text: String, sender: @escaping Sender, onFailure: @escaping FailureHandler) {
        lock.withLock {
            queue.append(Entry(text: text, sender: sender, onFailure: onFailure))
            if !isDraining {
                isDraining = true
                drainTask = Task { [weak self] in
                    await self?.drainLoop()
                }
            }
        }
    }

    private func currentDrainTask() -> Task<Void, Never>? {
        lock.withLock { drainTask }
    }

    private func popNextEntryOrStop() -> Entry? {
        lock.withLock {
            guard !queue.isEmpty else {
                isDraining = false
                drainTask = nil
                return nil
            }
            return queue.removeFirst()
        }
    }

    private func clearQueueAndStop() {
        lock.withLock {
            queue.removeAll()
            isDraining = false
            drainTask = nil
        }
    }

    func waitUntilIdle() async {
        while let task = currentDrainTask() {
            await task.value
        }
    }

    func reset() {
        let task: Task<Void, Never>? = lock.withLock {
            queue.removeAll()
            let t = drainTask
            drainTask = nil
            isDraining = false
            return t
        }
        task?.cancel()
    }

    private func drainLoop() async {
        while true {
            if Task.isCancelled {
                clearQueueAndStop()
                return
            }

            guard let next = popNextEntryOrStop() else {
                return
            }

            do {
                try await next.sender(next.text)
            } catch {
                clearQueueAndStop()
                await next.onFailure(error)
                return
            }
        }
    }
}

/// Self-hosted E2EE Blind Relay transport implementing the full Nous E2EE v1 protocol:
/// 1. Connects WebSocket to `wss://...` (loopback `ws://` ONLY with `allowLocalInsecureWs = true`)
/// 2. Responds to blind relay `challenge` with Ed25519-signed `nous-relay-reg-v1` registration
/// 3. Runs Ed25519-authenticated ephemeral X25519 handshake against pinned `hubPublicKeyPem`
/// 4. Multiplexes `http_req` (+ `http_res_chunk` reassembly), virtual `/ws/ui` (`ws_open`/`ws_frame`/`ws_close`),
///    chunked 256 KiB `blob_init`/`blob_chunk`/`blob_done` uploads, and 25s `tunnel_ping`/`tunnel_pong` keepalive.
public actor RelayTransport: HubTransport {
    public static let blobChunkSizeBytes = 256 * 1024
    public static let tunnelAcceptEncodingHeader = "x-nous-tunnel-accept-encoding"
    public static let maxDecompressedHttpBytes = 16 * 1024 * 1024 // 16 MiB

    public nonisolated let transportKind: ConnectionBadge = .e2eeRelay
    public nonisolated let endpointDescription: String

    private let relayUrl: URL
    private let roomId: String
    private let peerIdentity: NousIdentity
    private let hubPublicKeyPem: String
    private let hubFingerprint: String
    private let pairingMode: Bool
    private let keepaliveIntervalSeconds: TimeInterval
    private let pingTimeoutSeconds: TimeInterval
    private let onRevoked: (@Sendable (String) -> Void)?

    private var urlSession: URLSession?
    private var wsTask: URLSessionWebSocketTask?
    private var receiveTask: Task<Void, Never>?
    private var keepaliveTask: Task<Void, Never>?
    private var connectTask: Task<Void, Never>?
    private var connectWaiters: [UUID: CheckedContinuation<String, Error>] = [:]
    private var cancelledConnectWaiterIds: Set<UUID> = []
    private let outboundQueue = OutboundTextSendQueue()
    private var cipher: E2eeTunnelCipher?
    private var pendingHandshake: LocalHandshakeState?
    private var handshakeContinuation: CheckedContinuation<String, Error>?
    private var testEnvelopeSender: (@Sendable (CloudPortEnvelope) -> Void)?
    private var testRawRelayTextSender: (@Sendable (String) -> Void)?

    private struct PendingHttp {
        var status: Int = 0
        var headers: [String: String] = [:]
        var bodyEncoding: String? = nil
        var chunked: Bool = false
        var chunks: [Int: Data] = [:]
        let continuation: CheckedContinuation<HubHttpResponse, Error>
        var timeoutTask: Task<Void, Never>?
    }

    private struct VirtualWsState {
        let onFrame: @Sendable (UiWsFrame) -> Void
        let onClose: @Sendable (Int, String) -> Void
        var openContinuation: CheckedContinuation<Void, Error>?
        var openTimeoutTask: Task<Void, Never>?
        var pingTask: Task<Void, Never>?
        var closed: Bool = false
    }

    private struct PendingBlob {
        let continuation: CheckedContinuation<ArtifactUploadResponse, Error>
        var timeoutTask: Task<Void, Never>?
        var sendTask: Task<Void, Never>?
    }

    private struct PendingPing {
        let sentAt: Date
        let continuation: CheckedContinuation<Int, Error>
        var timeoutTask: Task<Void, Never>?
    }

    private struct RelayForwardFrame: Encodable {
        let type: String = "forward"
        let to: String
        let data: EncryptedRelayFrame
    }

    private var pendingHttp: [String: PendingHttp] = [:]
    private var virtualWs: [String: VirtualWsState] = [:]
    private var pendingBlobs: [String: PendingBlob] = [:]
    private var pendingPings: [String: PendingPing] = [:]
    private var handshakeTimeoutTask: Task<Void, Never>?
    private let virtualWsPingIntervalSeconds: TimeInterval

    public init(
        relayUrl: String,
        roomId: String?,
        peerIdentity: NousIdentity,
        hubPublicKeyPem: String,
        allowLocalInsecureWs: Bool = false,
        keepaliveIntervalSeconds: TimeInterval = 25,
        pingTimeoutSeconds: TimeInterval = 5,
        virtualWsPingIntervalSeconds: TimeInterval = 60,
        pairingMode: Bool = false,
        onRevoked: (@Sendable (String) -> Void)? = nil
    ) throws {
        guard let parsed = URL(string: relayUrl), let scheme = parsed.scheme?.lowercased() else {
            throw HubTransportError.invalidUrl(relayUrl)
        }
        if scheme == "ws" {
            let host = (parsed.host ?? "").lowercased()
            let isLoopback = host == "127.0.0.1" || host == "localhost" || host == "::1"
            guard isLoopback && allowLocalInsecureWs else {
                throw HubTransportError.relayInsecureTransport("Cleartext ws:// requires loopback host and allowLocalInsecureWs=true")
            }
        } else if scheme != "wss" {
            throw HubTransportError.relayInsecureTransport("Unsupported relay scheme: \(scheme)")
        }

        self.relayUrl = parsed
        self.endpointDescription = relayUrl
        self.peerIdentity = peerIdentity
        self.hubPublicKeyPem = hubPublicKeyPem
        self.hubFingerprint = try NousIdentity.computePublicKeyFingerprint(publicKeyPem: hubPublicKeyPem)
        if let trimmedRoom = roomId?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmedRoom.isEmpty {
            self.roomId = trimmedRoom
        } else {
            self.roomId = self.hubFingerprint
        }
        self.pairingMode = pairingMode
        self.keepaliveIntervalSeconds = pairingMode ? 0 : keepaliveIntervalSeconds
        self.pingTimeoutSeconds = pingTimeoutSeconds
        self.virtualWsPingIntervalSeconds = virtualWsPingIntervalSeconds
        self.onRevoked = onRevoked
    }

    public func connect(timeoutSeconds: TimeInterval = 8) async throws -> String {
        if let existing = cipher {
            return existing.sessionId
        }
        try Task.checkCancellation()

        let waiterId = UUID()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { cont in
                if let existing = cipher {
                    cont.resume(returning: existing.sessionId)
                    return
                }
                if cancelledConnectWaiterIds.remove(waiterId) != nil || Task.isCancelled {
                    cont.resume(throwing: CancellationError())
                    return
                }
                connectWaiters[waiterId] = cont
                if connectTask == nil {
                    connectTask = Task { [weak self] in
                        guard let self else { return }
                        await self.runSharedConnect(timeoutSeconds: timeoutSeconds)
                    }
                }
            }
        } onCancel: {
            Task { await self.cancelConnectWaiter(id: waiterId) }
        }
    }

    private func runSharedConnect(timeoutSeconds: TimeInterval) async {
        do {
            let sid = try await performConnect(timeoutSeconds: timeoutSeconds)
            let waiters = connectWaiters
            connectWaiters.removeAll()
            cancelledConnectWaiterIds.removeAll()
            connectTask = nil
            for (_, cont) in waiters {
                cont.resume(returning: sid)
            }
        } catch {
            let waiters = connectWaiters
            connectWaiters.removeAll()
            cancelledConnectWaiterIds.removeAll()
            connectTask = nil
            for (_, cont) in waiters {
                cont.resume(throwing: error)
            }
        }
    }

    private func cancelConnectWaiter(id: UUID) {
        if let cont = connectWaiters.removeValue(forKey: id) {
            cont.resume(throwing: CancellationError())
            if connectWaiters.isEmpty {
                connectTask?.cancel()
                connectTask = nil
                failHandshakeIfPending(CancellationError())
            }
        } else {
            cancelledConnectWaiterIds.insert(id)
        }
    }

    /// Test hook allowing unit tests to inspect established tunnel state.
    internal var isEstablishedForTesting: Bool {
        cipher != nil
    }

    /// Test hook allowing unit tests to establish a synthetic cipher state without live network sockets.
    internal func installCipherForTesting(_ testCipher: E2eeTunnelCipher) {
        self.cipher?.destroy()
        self.cipher = testCipher
    }

    /// Test hook allowing unit tests to inject raw relay JSON frames deterministically.
    internal func injectRawRelayTextForTesting(_ text: String) async {
        await handleRawRelayText(text)
    }

    /// Test hook allowing unit tests to intercept outbound envelopes without a live WebSocket socket.
    internal func installTestEnvelopeSender(_ sender: (@Sendable (CloudPortEnvelope) -> Void)?) {
        self.testEnvelopeSender = sender
    }

    /// Test hook allowing unit tests to intercept raw outbound relay JSON frames without a live socket.
    internal func installTestRawRelayTextSender(_ sender: (@Sendable (String) -> Void)?) {
        self.testRawRelayTextSender = sender
    }

    /// Test hook allowing unit tests to inspect pending handshake state.
    internal var pendingHandshakeHelloForTesting: HandshakeHelloMessage? {
        pendingHandshake?.hello
    }

    /// Test hook allowing unit tests to inject decrypted tunnel envelopes deterministically.
    internal func injectDecryptedEnvelopeForTesting(_ envelope: CloudPortEnvelope) {
        handleDecryptedEnvelope(envelope)
    }

    private func cleanupConnectionResources() {
        handshakeTimeoutTask?.cancel()
        handshakeTimeoutTask = nil
        keepaliveTask?.cancel()
        keepaliveTask = nil
        receiveTask?.cancel()
        receiveTask = nil
        wsTask?.cancel(with: .goingAway, reason: Data("CONNECT_CLEANUP".utf8))
        wsTask = nil
        urlSession?.invalidateAndCancel()
        urlSession = nil
        outboundQueue.reset()
        pendingHandshake = nil
    }

    private func performConnect(timeoutSeconds: TimeInterval) async throws -> String {
        if let existing = cipher {
            return existing.sessionId
        }
        try Task.checkCancellation()

        cleanupConnectionResources()

        let config = URLSessionConfiguration.ephemeral
        config.waitsForConnectivity = false
        let session = URLSession(configuration: config)
        let task = session.webSocketTask(with: relayUrl)
        self.urlSession = session
        self.wsTask = task

        do {
            let sessionId: String = try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { cont in
                    self.handshakeContinuation = cont

                    let timeoutTask = Task { [weak self] in
                        try? await Task.sleep(nanoseconds: UInt64(timeoutSeconds * 1_000_000_000))
                        guard !Task.isCancelled else { return }
                        await self?.failHandshakeIfPending(HubTransportError.timeout("E2EE_HANDSHAKE_TIMEOUT"))
                    }
                    self.handshakeTimeoutTask = timeoutTask

                    self.receiveTask = Task { [weak self] in
                        await self?.runReceiveLoop(task: task)
                        timeoutTask.cancel()
                    }

                    task.resume()
                }
            } onCancel: {
                Task { await self.failHandshakeIfPending(CancellationError()) }
            }

            handshakeTimeoutTask?.cancel()
            handshakeTimeoutTask = nil
            if !pairingMode {
                startKeepaliveLoop()
            }
            return sessionId
        } catch {
            cleanupConnectionResources()
            throw error
        }
    }

    private func startKeepaliveLoop() {
        keepaliveTask?.cancel()
        let interval = keepaliveIntervalSeconds
        let pingTimeout = pingTimeoutSeconds
        guard interval > 0 else { return }
        keepaliveTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: UInt64(interval * 1_000_000_000))
                if Task.isCancelled { break }
                guard let self else { break }
                do {
                    _ = try await self.ping(timeoutSeconds: pingTimeout)
                } catch {
                    await self.handleDisconnect(reason: "TUNNEL_KEEPALIVE_TIMEOUT", revoked: false)
                    break
                }
            }
        }
    }

    private func runReceiveLoop(task: URLSessionWebSocketTask) async {
        while !Task.isCancelled {
            do {
                let message = try await task.receive()
                let text: String?
                switch message {
                case .string(let s): text = s
                case .data(let d): text = String(data: d, encoding: .utf8)
                @unknown default: text = nil
                }
                if let text {
                    await handleRawRelayText(text)
                }
            } catch {
                guard !Task.isCancelled else { break }
                await handleDisconnect(reason: error.localizedDescription, revoked: false)
                break
            }
        }
    }

    /// Enqueues serialized wire frames synchronously in strict FIFO order so monotonic E2EE `seq` frames
    /// never race or arrive out of order during concurrent HTTP requests or multi-chunk blob uploads.
    private func enqueueOutboundText(_ text: String) {
        guard let task = wsTask else { return }
        outboundQueue.enqueue(
            text,
            sender: { frameText in
                try await task.send(.string(frameText))
            },
            onFailure: { [weak self] error in
                await self?.handleDisconnect(reason: error.localizedDescription, revoked: false)
            }
        )
    }

    private func sendRawRelayJSON(_ dict: [String: Any]) throws {
        let data = try JSONSerialization.data(withJSONObject: dict)
        guard let str = String(data: data, encoding: .utf8) else {
            throw HubTransportError.disconnected("JSON_ENCODING_FAILED")
        }
        if let testRawRelayTextSender {
            testRawRelayTextSender(str)
            return
        }
        guard wsTask != nil else {
            throw HubTransportError.disconnected("RELAY_NOT_CONNECTED")
        }
        enqueueOutboundText(str)
    }

    private func sendEncryptedEnvelope(_ envelope: CloudPortEnvelope) throws {
        if let testEnvelopeSender {
            testEnvelopeSender(envelope)
            return
        }
        guard let cipher, wsTask != nil else {
            throw HubTransportError.disconnected("E2EE_PEER_NOT_CONNECTED")
        }
        let encoder = JSONEncoder()
        let encoded = try encoder.encode(envelope)
        let frame = try cipher.encrypt(encoded)
        let wire = try encoder.encode(RelayForwardFrame(to: hubFingerprint, data: frame))
        guard let wireStr = String(data: wire, encoding: .utf8) else {
            throw HubTransportError.disconnected("WIRE_ENCODING_FAILED")
        }
        enqueueOutboundText(wireStr)
    }

    private func handleRawRelayText(_ text: String) async {
        guard let data = text.data(using: .utf8),
              let msg = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let type = msg["type"] as? String else {
            return
        }

        if type == "challenge", let nonceB64 = msg["nonceB64"] as? String {
            do {
                let sig = try peerIdentity.signRelayRegistration(
                    role: .peer,
                    roomId: roomId,
                    clientId: peerIdentity.fingerprint,
                    nonceB64: nonceB64
                )
                try sendRawRelayJSON([
                    "type": "register",
                    "roomId": roomId,
                    "role": "peer",
                    "clientId": peerIdentity.fingerprint,
                    "publicKeyPem": peerIdentity.publicKeyPem,
                    "signatureB64": sig,
                ])
            } catch {
                failHandshakeIfPending(HubTransportError.handshakeFailed(error.localizedDescription))
            }
            return
        }

        if type == "error" {
            let code = (msg["code"] as? String) ?? "RELAY_ERROR"
            failHandshakeIfPending(HubTransportError.handshakeFailed("RELAY_ERROR:\(code)"))
            return
        }

        if type == "undeliverable" {
            let reason = (msg["reason"] as? String) ?? "TARGET_OFFLINE"
            if handshakeContinuation != nil {
                failHandshakeIfPending(HubTransportError.handshakeFailed("RELAY_UNDELIVERABLE:\(reason)"))
            } else if cipher != nil {
                await handleDisconnect(reason: "RELAY_UNDELIVERABLE:\(reason)", revoked: false)
            }
            return
        }

        if type == "registered" {
            do {
                let localHs = try E2eeHandshake.createSignedHandshakeHello(
                    identity: peerIdentity,
                    role: .peer,
                    roomId: roomId,
                    expectedPeerFingerprint: hubFingerprint,
                    pairing: pairingMode
                )
                self.pendingHandshake = localHs
                let helloData = try JSONEncoder().encode(localHs.hello)
                let helloObj = try JSONSerialization.jsonObject(with: helloData)
                try sendRawRelayJSON([
                    "type": "forward",
                    "to": hubFingerprint,
                    "data": helloObj,
                ])
            } catch {
                failHandshakeIfPending(HubTransportError.handshakeFailed(error.localizedDescription))
            }
            return
        }

        guard type == "forward", let innerObj = msg["data"] as? [String: Any],
              let innerType = innerObj["type"] as? String else {
            return
        }

        if innerType == "handshake_reject" {
            let reason = (innerObj["reason"] as? String) ?? "UNKNOWN"
            let isRevoked = (reason == "PEER_REVOKED" || reason == "DEVICE_REVOKED")
            if handshakeContinuation != nil {
                if isRevoked {
                    onRevoked?(reason)
                    failHandshakeIfPending(HubTransportError.deviceRevoked(code: 4001, reason: reason))
                } else {
                    failHandshakeIfPending(HubTransportError.handshakeFailed("HANDSHAKE_REJECTED:\(reason)"))
                }
            } else if cipher != nil {
                await handleDisconnect(reason: isRevoked ? reason : "HANDSHAKE_REJECTED:\(reason)", revoked: isRevoked)
            } else if isRevoked {
                onRevoked?(reason)
            }
            return
        }

        if innerType == "peer_disconnected" {
            let reason = (innerObj["reason"] as? String) ?? "DISCONNECTED"
            let isRevoked = reason == "DEVICE_REVOKED" || reason == "PEER_REVOKED"
            await handleDisconnect(reason: reason, revoked: isRevoked)
            return
        }

        if innerType == "handshake_hello", let localHs = pendingHandshake {
            do {
                let innerData = try JSONSerialization.data(withJSONObject: innerObj)
                let hubHello = try JSONDecoder().decode(HandshakeHelloMessage.self, from: innerData)
                let remoteEphPub = try E2eeHandshake.verifySignedHandshakeHello(
                    hello: hubHello,
                    expectedRole: .hub,
                    expectedRoomId: roomId,
                    expectedLocalFingerprint: peerIdentity.fingerprint,
                    remoteIdentityPublicKeyPem: hubPublicKeyPem
                )
                let keys = try E2eeHandshake.deriveSessionKeys(
                    localRole: .peer,
                    roomId: roomId,
                    hubHello: hubHello,
                    peerHello: localHs.hello,
                    localEphemeralPrivateKeyRaw: localHs.ephemeralPrivateKeyRaw,
                    remoteEphemeralPublicKey: remoteEphPub
                )
                let newCipher = E2eeTunnelCipher(keys: keys)
                self.pendingHandshake = nil
                self.cipher?.destroy()
                self.cipher = newCipher
                self.handshakeTimeoutTask?.cancel()
                self.handshakeTimeoutTask = nil
                if let cont = handshakeContinuation {
                    handshakeContinuation = nil
                    cont.resume(returning: newCipher.sessionId)
                }
            } catch {
                failHandshakeIfPending(HubTransportError.handshakeFailed(error.localizedDescription))
            }
            return
        }

        if innerType == "cipher", let activeCipher = cipher {
            do {
                let innerData = try JSONSerialization.data(withJSONObject: innerObj)
                let frame = try JSONDecoder().decode(EncryptedRelayFrame.self, from: innerData)
                let plain = try activeCipher.decrypt(frame)
                let envelope = try JSONDecoder().decode(CloudPortEnvelope.self, from: plain)
                handleDecryptedEnvelope(envelope)
            } catch {
                // Drop invalid/tampered/replayed frames silently without desyncing cipher state
            }
        }
    }

    /// Bounded gzip decompression using Apple system `zlib` (`inflateInit2_` with `15 + 32`).
    /// Guarantees `inflateEnd` cleanup in `defer` and rejects corrupt/truncated or oversized payloads.
    internal static func gunzip(
        _ compressed: Data,
        maxOutputBytes: Int = maxDecompressedHttpBytes
    ) throws -> Data {
        guard !compressed.isEmpty else {
            throw HubTransportError.decompressionFailed("RELAY_DECOMPRESS_ERROR: empty gzip payload")
        }
        guard maxOutputBytes > 0 else {
            throw HubTransportError.decompressionFailed("RELAY_DECOMPRESS_LIMIT_EXCEEDED: invalid maxOutputBytes")
        }
        guard compressed.count <= Int(UInt32.max) else {
            throw HubTransportError.decompressionFailed("RELAY_DECOMPRESS_LIMIT_EXCEEDED: input exceeds uInt range")
        }

        var stream = z_stream()
        let initStatus = inflateInit2_(
            &stream,
            15 + 32,
            ZLIB_VERSION,
            Int32(MemoryLayout<z_stream>.size)
        )
        guard initStatus == Z_OK else {
            throw HubTransportError.decompressionFailed("RELAY_DECOMPRESS_ERROR: inflateInit2 failed (\(initStatus))")
        }
        defer {
            inflateEnd(&stream)
        }

        var output = Data()
        let chunkSize = 64 * 1024
        var chunk = [UInt8](repeating: 0, count: chunkSize)

        return try compressed.withUnsafeBytes { rawBuf in
            guard let basePtr = rawBuf.bindMemory(to: Bytef.self).baseAddress else {
                throw HubTransportError.decompressionFailed("RELAY_DECOMPRESS_ERROR: invalid input buffer")
            }
            stream.next_in = UnsafeMutablePointer(mutating: basePtr)
            stream.avail_in = uInt(compressed.count)

            while true {
                let step: (status: Int32, have: Int) = chunk.withUnsafeMutableBufferPointer { outBuf in
                    stream.next_out = outBuf.baseAddress
                    stream.avail_out = uInt(chunkSize)
                    let status = inflate(&stream, Z_NO_FLUSH)
                    let have = chunkSize - Int(stream.avail_out)
                    return (status, have)
                }

                if step.status != Z_OK && step.status != Z_STREAM_END {
                    throw HubTransportError.decompressionFailed(
                        "RELAY_DECOMPRESS_ERROR: zlib inflate failed (\(step.status))"
                    )
                }

                if step.have > 0 {
                    if output.count + step.have > maxOutputBytes {
                        throw HubTransportError.decompressionFailed(
                            "RELAY_DECOMPRESS_LIMIT_EXCEEDED: decompressed response exceeds \(maxOutputBytes) bytes"
                        )
                    }
                    output.append(chunk, count: step.have)
                }

                if step.status == Z_STREAM_END {
                    return output
                }

                if step.have == 0 && stream.avail_in == 0 {
                    throw HubTransportError.decompressionFailed("RELAY_DECOMPRESS_ERROR: truncated gzip stream")
                }
            }
        }
    }

    internal static func decodeHttpResponseBody(
        _ raw: Data,
        bodyEncoding: String?,
        maxOutputBytes: Int = maxDecompressedHttpBytes
    ) throws -> Data {
        guard let bodyEncoding else {
            return raw
        }
        guard bodyEncoding == "gzip" else {
            throw HubTransportError.decompressionFailed("RELAY_UNSUPPORTED_BODY_ENCODING: \(bodyEncoding)")
        }
        return try gunzip(raw, maxOutputBytes: maxOutputBytes)
    }

    private func handleDecryptedEnvelope(_ envelope: CloudPortEnvelope) {
        let id = envelope.id ?? ""
        switch envelope.type {
        case "tunnel_pong":
            if let entry = pendingPings.removeValue(forKey: id) {
                entry.timeoutTask?.cancel()
                let rtt = max(1, Int(Date().timeIntervalSince(entry.sentAt) * 1000))
                entry.continuation.resume(returning: rtt)
            }

        case "http_res":
            guard var entry = pendingHttp[id] else { return }
            let status = envelope.payload["status"]?.intValue ?? 500
            var headers: [String: String] = [:]
            if let headerObj = envelope.payload["headers"]?.objectValue {
                for (k, v) in headerObj {
                    if let str = v.stringValue { headers[k.lowercased()] = str }
                }
            }
            var bodyEncoding: String? = nil
            if let rawEncoding = envelope.payload["bodyEncoding"], rawEncoding != .null {
                guard let encStr = rawEncoding.stringValue else {
                    pendingHttp.removeValue(forKey: id)
                    entry.timeoutTask?.cancel()
                    entry.continuation.resume(
                        throwing: HubTransportError.decompressionFailed(
                            "RELAY_UNSUPPORTED_BODY_ENCODING: non-string bodyEncoding"
                        )
                    )
                    return
                }
                bodyEncoding = encStr
            }
            let chunked = envelope.payload["chunked"]?.boolValue ?? false
            if !chunked {
                pendingHttp.removeValue(forKey: id)
                entry.timeoutTask?.cancel()
                if status == 401 && !pairingMode {
                    entry.continuation.resume(throwing: HubTransportError.unauthorized)
                } else {
                    let rawBody = envelope.payload["bodyB64"]?.stringValue.flatMap { Data(base64Encoded: $0) } ?? Data()
                    do {
                        let body = try Self.decodeHttpResponseBody(rawBody, bodyEncoding: bodyEncoding)
                        entry.continuation.resume(returning: HubHttpResponse(status: status, headers: headers, body: body))
                    } catch {
                        entry.continuation.resume(throwing: error)
                    }
                }
            } else {
                entry.status = status
                entry.headers = headers
                entry.bodyEncoding = bodyEncoding
                entry.chunked = true
                pendingHttp[id] = entry
            }

        case "http_res_chunk":
            guard var entry = pendingHttp[id], entry.chunked else { return }
            let seq = envelope.payload["seq"]?.intValue ?? 0
            let chunk = envelope.payload["dataB64"]?.stringValue.flatMap { Data(base64Encoded: $0) } ?? Data()
            entry.chunks[seq] = chunk
            let isFinal = envelope.payload["final"]?.boolValue ?? false
            if isFinal {
                pendingHttp.removeValue(forKey: id)
                entry.timeoutTask?.cancel()
                if entry.status == 401 && !pairingMode {
                    entry.continuation.resume(throwing: HubTransportError.unauthorized)
                } else {
                    var rawBody = Data()
                    for key in entry.chunks.keys.sorted() {
                        if let part = entry.chunks[key] { rawBody.append(part) }
                    }
                    do {
                        let body = try Self.decodeHttpResponseBody(rawBody, bodyEncoding: entry.bodyEncoding)
                        entry.continuation.resume(returning: HubHttpResponse(status: entry.status, headers: entry.headers, body: body))
                    } catch {
                        entry.continuation.resume(throwing: error)
                    }
                }
            } else {
                pendingHttp[id] = entry
            }

        case "ws_opened":
            if var state = virtualWs[id], let cont = state.openContinuation {
                state.openContinuation = nil
                state.openTimeoutTask?.cancel()
                state.openTimeoutTask = nil
                virtualWs[id] = state
                cont.resume(returning: ())
            }

        case "ws_frame":
            guard let state = virtualWs[id], !state.closed,
                  let dataStr = envelope.payload["data"]?.stringValue,
                  let data = dataStr.data(using: .utf8),
                  let frame = try? JSONDecoder().decode(UiWsFrame.self, from: data) else {
                return
            }
            state.onFrame(frame)

        case "ws_close":
            let code = envelope.payload["code"]?.intValue ?? 1000
            let reason = envelope.payload["reason"]?.stringValue ?? ""
            if var state = virtualWs.removeValue(forKey: id) {
                state.closed = true
                state.openTimeoutTask?.cancel()
                state.pingTask?.cancel()
                if let cont = state.openContinuation {
                    state.openContinuation = nil
                    cont.resume(throwing: HubTransportError.disconnected("VIRTUAL_WS_REJECTED:\(reason)"))
                }
                if code == 4001 || reason == "DEVICE_REVOKED" || reason == "PEER_REVOKED" {
                    onRevoked?(reason.isEmpty ? "DEVICE_REVOKED" : reason)
                }
                state.onClose(code, reason)
            }

        case "blob_result":
            let uploadId = envelope.payload["uploadId"]?.stringValue ?? id
            guard let pending = pendingBlobs.removeValue(forKey: uploadId) else { return }
            pending.timeoutTask?.cancel()
            pending.sendTask?.cancel()
            do {
                let raw = try JSONEncoder().encode(envelope.payload)
                let parsed = try JSONDecoder().decode(RelayTunnelBlobResultPayload.self, from: raw)
                pending.continuation.resume(returning: ArtifactUploadResponse(
                    artifact: parsed.artifact,
                    token: parsed.token,
                    downloadUrl: parsed.downloadUrl
                ))
            } catch {
                pending.continuation.resume(throwing: HubTransportError.uploadFailed(error.localizedDescription))
            }

        case "blob_error":
            let uploadId = envelope.payload["uploadId"]?.stringValue ?? id
            if let pending = pendingBlobs.removeValue(forKey: uploadId) {
                pending.timeoutTask?.cancel()
                pending.sendTask?.cancel()
                let errCode = envelope.payload["error"]?.stringValue ?? "BLOB_ERROR"
                let message = envelope.payload["message"]?.stringValue ?? ""
                pending.continuation.resume(throwing: HubTransportError.uploadFailed("\(errCode): \(message)"))
            }

        default:
            break
        }
    }

    private func failHandshakeIfPending(_ error: Error) {
        handshakeTimeoutTask?.cancel()
        handshakeTimeoutTask = nil
        if let cont = handshakeContinuation {
            handshakeContinuation = nil
            cont.resume(throwing: error)
        }
    }

    private func handleDisconnect(reason: String, revoked: Bool) async {
        handshakeTimeoutTask?.cancel()
        handshakeTimeoutTask = nil
        keepaliveTask?.cancel()
        keepaliveTask = nil
        receiveTask?.cancel()
        receiveTask = nil
        wsTask?.cancel(with: .goingAway, reason: Data(reason.prefix(120).utf8))
        wsTask = nil
        urlSession?.invalidateAndCancel()
        urlSession = nil
        outboundQueue.reset()
        cipher?.destroy()
        cipher = nil
        pendingHandshake = nil

        let err: HubTransportError = revoked
            ? .deviceRevoked(code: 4001, reason: reason)
            : .disconnected(reason)

        failHandshakeIfPending(err)

        for (_, p) in pendingHttp {
            p.timeoutTask?.cancel()
            p.continuation.resume(throwing: err)
        }
        pendingHttp.removeAll()

        for (_, b) in pendingBlobs {
            b.timeoutTask?.cancel()
            b.sendTask?.cancel()
            b.continuation.resume(throwing: err)
        }
        pendingBlobs.removeAll()

        for (_, p) in pendingPings {
            p.timeoutTask?.cancel()
            p.continuation.resume(throwing: err)
        }
        pendingPings.removeAll()

        let activeWs = virtualWs
        virtualWs.removeAll()
        for (_, state) in activeWs {
            state.openTimeoutTask?.cancel()
            state.pingTask?.cancel()
            if let cont = state.openContinuation {
                cont.resume(throwing: err)
            }
            if !state.closed {
                state.onClose(revoked ? 4001 : 1006, reason)
            }
        }

        if revoked {
            onRevoked?(reason)
        }
    }

    // MARK: - HubTransport Conformance

    public func request(
        method: String,
        path: String,
        headers: [String: String] = [:],
        body: Data? = nil,
        timeoutSeconds: TimeInterval = 15
    ) async throws -> HubHttpResponse {
        if cipher == nil {
            _ = try await connect(timeoutSeconds: min(timeoutSeconds, 8))
        }
        let reqId = "http_\(UUID().uuidString.prefix(12))"
        var outboundHeaders = headers
        if !outboundHeaders.keys.contains(where: { $0.caseInsensitiveCompare(Self.tunnelAcceptEncodingHeader) == .orderedSame }) {
            outboundHeaders[Self.tunnelAcceptEncodingHeader] = "gzip"
        }
        var payloadMap: [String: JSONValue] = [
            "method": .string(method.uppercased()),
            "path": .string(path),
            "headers": .object(outboundHeaders.mapValues { .string($0) }),
        ]
        if let body, !body.isEmpty {
            payloadMap["bodyB64"] = .string(body.base64EncodedString())
        }

        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { cont in
                let timeout = Task { [weak self] in
                    try? await Task.sleep(nanoseconds: UInt64(timeoutSeconds * 1_000_000_000))
                    guard !Task.isCancelled else { return }
                    await self?.timeoutHttp(reqId: reqId, label: "\(method) \(path)")
                }
                pendingHttp[reqId] = PendingHttp(continuation: cont, timeoutTask: timeout)
                do {
                    try sendEncryptedEnvelope(CloudPortEnvelope(type: "http_req", id: reqId, payload: .object(payloadMap)))
                } catch {
                    if let removed = pendingHttp.removeValue(forKey: reqId) {
                        removed.timeoutTask?.cancel()
                        removed.continuation.resume(throwing: error)
                    }
                }
            }
        } onCancel: {
            Task { await self.cancelHttp(reqId: reqId) }
        }
    }

    private func timeoutHttp(reqId: String, label: String) {
        if let removed = pendingHttp.removeValue(forKey: reqId) {
            removed.timeoutTask?.cancel()
            removed.continuation.resume(throwing: HubTransportError.timeout("TUNNEL_HTTP_TIMEOUT: \(label)"))
        }
    }

    private func cancelHttp(reqId: String) {
        if let removed = pendingHttp.removeValue(forKey: reqId) {
            removed.timeoutTask?.cancel()
            removed.continuation.resume(throwing: CancellationError())
        }
    }

    public func openUiEventStream(
        activeSessionId: String?,
        ephemeralMode: UiWsEphemeralMode = .activeOnly,
        onFrame: @escaping @Sendable (UiWsFrame) -> Void,
        onClose: @escaping @Sendable (Int, String) -> Void
    ) async throws -> UiEventStreamHandle {
        if cipher == nil {
            _ = try await connect()
        }
        let channelId = "vws_\(UUID().uuidString.prefix(12))"
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                let openTimeout = Task { [weak self] in
                    try? await Task.sleep(nanoseconds: 10_000_000_000)
                    guard !Task.isCancelled else { return }
                    await self?.timeoutWsOpen(channelId: channelId)
                }
                virtualWs[channelId] = VirtualWsState(
                    onFrame: onFrame,
                    onClose: onClose,
                    openContinuation: cont,
                    openTimeoutTask: openTimeout
                )
                do {
                    try sendEncryptedEnvelope(
                        CloudPortEnvelope(type: "ws_open", id: channelId, payload: .object(["path": .string("/ws/ui")]))
                    )
                } catch {
                    if let removed = virtualWs.removeValue(forKey: channelId) {
                        removed.openTimeoutTask?.cancel()
                        removed.openContinuation?.resume(throwing: error)
                    }
                }
            }
        } onCancel: {
            Task { await self.cancelWsOpen(channelId: channelId) }
        }

        try sendVirtualWsSubscribe(channelId: channelId, activeSessionId: activeSessionId, ephemeralMode: ephemeralMode)
        startVirtualWsPingLoop(channelId: channelId)

        return UiEventStreamHandle(
            updateSubscription: { [weak self] nextSid, nextMode in
                try? await self?.sendVirtualWsSubscribe(channelId: channelId, activeSessionId: nextSid, ephemeralMode: nextMode)
            },
            close: { [weak self] in
                await self?.closeVirtualWs(channelId: channelId)
            }
        )
    }

    private func startVirtualWsPingLoop(channelId: String) {
        let interval = virtualWsPingIntervalSeconds
        guard interval > 0, var state = virtualWs[channelId], !state.closed else { return }
        state.pingTask?.cancel()
        state.pingTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: UInt64(interval * 1_000_000_000))
                if Task.isCancelled { break }
                guard let self else { break }
                await self.sendVirtualWsPingIfOpen(channelId: channelId)
            }
        }
        virtualWs[channelId] = state
    }

    private func sendVirtualWsPingIfOpen(channelId: String) {
        guard let state = virtualWs[channelId], !state.closed else { return }
        try? sendEncryptedEnvelope(
            CloudPortEnvelope(
                type: "ws_frame",
                id: channelId,
                payload: .object(["data": .string(#"{"type":"ping"}"#)])
            )
        )
    }

    private func timeoutWsOpen(channelId: String) {
        if let removed = virtualWs.removeValue(forKey: channelId) {
            removed.openTimeoutTask?.cancel()
            removed.pingTask?.cancel()
            removed.openContinuation?.resume(throwing: HubTransportError.timeout("VIRTUAL_WS_OPEN_TIMEOUT"))
        }
    }

    private func cancelWsOpen(channelId: String) {
        if let removed = virtualWs.removeValue(forKey: channelId) {
            removed.openTimeoutTask?.cancel()
            removed.pingTask?.cancel()
            removed.openContinuation?.resume(throwing: CancellationError())
        }
    }

    private func sendVirtualWsSubscribe(
        channelId: String,
        activeSessionId: String?,
        ephemeralMode: UiWsEphemeralMode
    ) throws {
        let sub = UiWsSubscribeMessage(activeSessionId: activeSessionId, ephemeralMode: ephemeralMode)
        let encoded = try JSONEncoder().encode(sub)
        guard let str = String(data: encoded, encoding: .utf8) else { return }
        try sendEncryptedEnvelope(
            CloudPortEnvelope(type: "ws_frame", id: channelId, payload: .object(["data": .string(str)]))
        )
    }

    private func closeVirtualWs(channelId: String) {
        guard let removed = virtualWs.removeValue(forKey: channelId) else { return }
        removed.openTimeoutTask?.cancel()
        removed.pingTask?.cancel()
        try? sendEncryptedEnvelope(
            CloudPortEnvelope(
                type: "ws_close",
                id: channelId,
                payload: .object(["code": .number(1000), "reason": .string("CLIENT_CLOSED")])
            )
        )
    }

    public func uploadArtifact(
        data: Data,
        mimeType: String,
        sessionId: String?,
        filename: String?
    ) async throws -> ArtifactUploadResponse {
        if cipher == nil {
            _ = try await connect()
        }
        let uploadId = "blob_\(UUID().uuidString.prefix(12))"
        let sha256 = NousIdentity.sha256Hex(data)
        let chunkSize = Self.blobChunkSizeBytes
        let uploadTimeoutSeconds = ArtifactUploadTimeoutPolicy.timeoutSeconds(forByteCount: data.count)

        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { cont in
                let timeout = Task { [weak self] in
                    try? await Task.sleep(nanoseconds: UInt64(uploadTimeoutSeconds * 1_000_000_000))
                    guard !Task.isCancelled else { return }
                    await self?.timeoutBlob(uploadId: uploadId)
                }
                let sendTask = Task { [weak self] in
                    guard let self else { return }
                    await self.streamBlobUploadFrames(
                        uploadId: uploadId,
                        data: data,
                        mimeType: mimeType,
                        sessionId: sessionId,
                        filename: filename,
                        sha256: sha256,
                        chunkSize: chunkSize
                    )
                }
                pendingBlobs[uploadId] = PendingBlob(
                    continuation: cont,
                    timeoutTask: timeout,
                    sendTask: sendTask
                )
            }
        } onCancel: {
            Task { await self.cancelBlob(uploadId: uploadId) }
        }
    }

    private func streamBlobUploadFrames(
        uploadId: String,
        data: Data,
        mimeType: String,
        sessionId: String?,
        filename: String?,
        sha256: String,
        chunkSize: Int
    ) async {
        guard pendingBlobs[uploadId] != nil, !Task.isCancelled else { return }
        do {
            var initPayload: [String: JSONValue] = [
                "uploadId": .string(uploadId),
                "mimeType": .string(mimeType),
                "totalBytes": .number(Double(data.count)),
                "sha256": .string(sha256),
            ]
            if let sessionId { initPayload["sessionId"] = .string(sessionId) }
            if let filename { initPayload["filename"] = .string(filename) }

            try sendEncryptedEnvelope(CloudPortEnvelope(type: "blob_init", id: uploadId, payload: .object(initPayload)))

            var seq = 0
            var offset = 0
            while offset < data.count {
                guard pendingBlobs[uploadId] != nil, !Task.isCancelled else { return }
                let end = min(data.count, offset + chunkSize)
                let slice = data.subdata(in: offset..<end)
                try sendEncryptedEnvelope(
                    CloudPortEnvelope(
                        type: "blob_chunk",
                        id: uploadId,
                        payload: .object([
                            "uploadId": .string(uploadId),
                            "seq": .number(Double(seq)),
                            "dataB64": .string(slice.base64EncodedString()),
                        ])
                    )
                )
                seq += 1
                offset = end
                // Cooperatively yield between 256 KiB chunks so tunnel keepalives, WS deltas,
                // and UI interactions remain responsive during multi-megabyte video uploads.
                await Task.yield()
            }

            guard pendingBlobs[uploadId] != nil, !Task.isCancelled else { return }
            try sendEncryptedEnvelope(
                CloudPortEnvelope(
                    type: "blob_done",
                    id: uploadId,
                    payload: .object([
                        "uploadId": .string(uploadId),
                        "totalChunks": .number(Double(seq)),
                        "sha256": .string(sha256),
                    ])
                )
            )
        } catch {
            if let removed = pendingBlobs.removeValue(forKey: uploadId) {
                removed.timeoutTask?.cancel()
                removed.continuation.resume(throwing: error)
            }
        }
    }

    private func timeoutBlob(uploadId: String) {
        if let removed = pendingBlobs.removeValue(forKey: uploadId) {
            removed.timeoutTask?.cancel()
            removed.sendTask?.cancel()
            removed.continuation.resume(throwing: HubTransportError.timeout("BLOB_UPLOAD_TIMEOUT"))
        }
    }

    private func cancelBlob(uploadId: String) {
        if let removed = pendingBlobs.removeValue(forKey: uploadId) {
            removed.timeoutTask?.cancel()
            removed.sendTask?.cancel()
            removed.continuation.resume(throwing: CancellationError())
        }
    }

    public func ping(timeoutSeconds: TimeInterval = 5) async throws -> Int {
        if cipher == nil {
            _ = try await connect(timeoutSeconds: min(timeoutSeconds, 8))
        }
        let pingId = "ping_\(UUID().uuidString.prefix(12))"
        let sentAt = Date()
        let tsMs = Int64(sentAt.timeIntervalSince1970 * 1000)

        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { cont in
                let timeout = Task { [weak self] in
                    try? await Task.sleep(nanoseconds: UInt64(timeoutSeconds * 1_000_000_000))
                    guard !Task.isCancelled else { return }
                    await self?.timeoutPing(pingId: pingId)
                }
                pendingPings[pingId] = PendingPing(sentAt: sentAt, continuation: cont, timeoutTask: timeout)
                do {
                    try sendEncryptedEnvelope(
                        CloudPortEnvelope(
                            type: "tunnel_ping",
                            id: pingId,
                            payload: .object(["timestamp": .number(Double(tsMs))]),
                            timestamp: tsMs
                        )
                    )
                } catch {
                    if let removed = pendingPings.removeValue(forKey: pingId) {
                        removed.timeoutTask?.cancel()
                        removed.continuation.resume(throwing: error)
                    }
                }
            }
        } onCancel: {
            Task { await self.cancelPing(pingId: pingId) }
        }
    }

    private func timeoutPing(pingId: String) {
        if let removed = pendingPings.removeValue(forKey: pingId) {
            removed.timeoutTask?.cancel()
            removed.continuation.resume(throwing: HubTransportError.timeout("TUNNEL_PING_TIMEOUT"))
        }
    }

    private func cancelPing(pingId: String) {
        if let removed = pendingPings.removeValue(forKey: pingId) {
            removed.timeoutTask?.cancel()
            removed.continuation.resume(throwing: CancellationError())
        }
    }

    public func close() async {
        keepaliveTask?.cancel()
        keepaliveTask = nil
        receiveTask?.cancel()
        receiveTask = nil
        wsTask?.cancel(with: .normalClosure, reason: Data("PEER_CLOSED".utf8))
        wsTask = nil
        urlSession?.invalidateAndCancel()
        urlSession = nil
        await handleDisconnect(reason: "PEER_CLOSED", revoked: false)
    }
}
