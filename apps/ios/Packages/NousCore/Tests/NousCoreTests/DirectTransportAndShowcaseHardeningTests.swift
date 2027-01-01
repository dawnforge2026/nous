import Foundation
import XCTest
@testable import NousCore

private final class RecordedSendState: @unchecked Sendable {
    private let lock = NSLock()
    var sentStrings: [String] = []
    var cancelCalls: [(code: URLSessionWebSocketTask.CloseCode, reason: String)] = []
    var invalidateCount: Int = 0
    var resumeCount: Int = 0

    func recordResume() {
        lock.lock()
        resumeCount += 1
        lock.unlock()
    }

    func recordSent(_ text: String) {
        lock.lock()
        sentStrings.append(text)
        lock.unlock()
    }

    func recordCancel(code: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        let text = reason.flatMap { String(data: $0, encoding: .utf8) } ?? ""
        lock.lock()
        cancelCalls.append((code, text))
        lock.unlock()
    }

    func recordInvalidate() {
        lock.lock()
        invalidateCount += 1
        lock.unlock()
    }

    func snapshot() -> (sent: [String], cancels: [(code: URLSessionWebSocketTask.CloseCode, reason: String)], invalidates: Int, resumes: Int) {
        lock.lock()
        defer { lock.unlock() }
        return (sentStrings, cancelCalls, invalidateCount, resumeCount)
    }
}

private final class MockDirectWebSocketTask: DirectWebSocketTask, @unchecked Sendable {
    let state: RecordedSendState
    private let lock = NSLock()
    private let sendError: Error?
    private var queuedMessages: [URLSessionWebSocketTask.Message]
    private var cancelled = false
    private var waitingContinuation: CheckedContinuation<URLSessionWebSocketTask.Message, Error>?
    private var _closeCodeRawValue: Int = 0
    private var _closeReasonData: Data? = nil

    init(
        state: RecordedSendState,
        sendError: Error? = nil,
        queuedMessages: [URLSessionWebSocketTask.Message] = []
    ) {
        self.state = state
        self.sendError = sendError
        self.queuedMessages = queuedMessages
    }

    var closeCodeRawValue: Int {
        lock.lock()
        defer { lock.unlock() }
        return _closeCodeRawValue
    }

    var closeReasonData: Data? {
        lock.lock()
        defer { lock.unlock() }
        return _closeReasonData
    }

    func resume() {
        state.recordResume()
    }

    func send(_ message: URLSessionWebSocketTask.Message) async throws {
        if case .string(let text) = message {
            state.recordSent(text)
        }
        if let sendError {
            throw sendError
        }
    }

    func receive() async throws -> URLSessionWebSocketTask.Message {
        return try await withCheckedThrowingContinuation { continuation in
            lock.lock()
            if !queuedMessages.isEmpty {
                let next = queuedMessages.removeFirst()
                lock.unlock()
                continuation.resume(returning: next)
                return
            }
            if cancelled {
                lock.unlock()
                continuation.resume(throwing: URLError(.cancelled))
                return
            }
            waitingContinuation = continuation
            lock.unlock()
        }
    }

    func cancel(with closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        state.recordCancel(code: closeCode, reason: reason)
        let cont: CheckedContinuation<URLSessionWebSocketTask.Message, Error>?
        lock.lock()
        cancelled = true
        _closeCodeRawValue = closeCode.rawValue
        _closeReasonData = reason
        cont = waitingContinuation
        waitingContinuation = nil
        lock.unlock()
        cont?.resume(throwing: URLError(.cancelled))
    }
}

private final class LockedCollector<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [T] = []

    func append(_ value: T) {
        lock.lock()
        items.append(value)
        lock.unlock()
    }

    func all() -> [T] {
        lock.lock()
        defer { lock.unlock() }
        return items
    }
}

final class DirectTransportAndShowcaseHardeningTests: XCTestCase {
    func testDirectTransportInitialSubscribeFailurePropagatesErrorAndTearsDownCleanly() async {
        let recorded = RecordedSendState()
        let expectedError = HubTransportError.disconnected("simulated subscribe write failure")

        let transport = DirectTransport(
            baseUrl: URL(string: "http://127.0.0.1:8788")!,
            deviceToken: "dev-tok-test",
            heartbeatIntervalSeconds: 60,
            webSocketFactory: { _, _ in
                let mockTask = MockDirectWebSocketTask(state: recorded, sendError: expectedError)
                return DirectWebSocketConnection(
                    task: mockTask,
                    invalidate: { recorded.recordInvalidate() }
                )
            }
        )

        let receivedFrames = LockedCollector<UiWsFrame>()
        let closeEvents = LockedCollector<String>()

        do {
            _ = try await transport.openUiEventStream(
                activeSessionId: "sess_fail",
                ephemeralMode: .activeOnly,
                onFrame: { receivedFrames.append($0) },
                onClose: { code, reason in closeEvents.append("\(code):\(reason)") }
            )
            XCTFail("Expected initial subscribe send failure to propagate instead of being swallowed")
        } catch let err as HubTransportError {
            guard case .disconnected(let detail) = err else {
                XCTFail("Expected HubTransportError.disconnected, got \(err)")
                return
            }
            XCTAssertEqual(detail, "simulated subscribe write failure")
        } catch {
            XCTFail("Unexpected error type: \(error)")
        }

        // Allow any cancelled receiveTask to settle briefly
        try? await Task.sleep(nanoseconds: 30_000_000)

        let snap = recorded.snapshot()
        XCTAssertEqual(snap.resumes, 1)
        XCTAssertEqual(snap.sent.count, 1)
        XCTAssertEqual(snap.cancels.count, 1)
        XCTAssertEqual(snap.cancels.first?.code, .goingAway)
        XCTAssertEqual(snap.cancels.first?.reason, "SUBSCRIBE_FAILED")
        XCTAssertEqual(snap.invalidates, 1)
        XCTAssertTrue(closeEvents.all().isEmpty, "Failed open must suppress onClose so caller retries cleanly from thrown error")
        XCTAssertTrue(receivedFrames.all().isEmpty)

        await transport.close()
    }

    func testDirectTransportMalformedFramesReportSanitizedDecodeErrorsAndKeepStreamAlive() async throws {
        let recorded = RecordedSendState()
        let decodeErrors = LockedCollector<DirectTransportFrameDecodeError>()
        let receivedFrames = LockedCollector<UiWsFrame>()

        let validHello = #"{"scope":"system","event":{"type":"hello"}}"#
        let malformedWithSecret = #"{not-json "token":"redacted-credential-sentinel-9999"}"#
        let typeMismatchFrame = #"{"syncSeq":"not-an-int","scope":"durable"}"#
        let validPong = #"{"type":"pong"}"#

        let transport = DirectTransport(
            baseUrl: URL(string: "http://127.0.0.1:8788")!,
            deviceToken: "dev-tok-test",
            heartbeatIntervalSeconds: 60,
            onFrameDecodeError: { err in
                decodeErrors.append(err)
            },
            webSocketFactory: { _, _ in
                let mockTask = MockDirectWebSocketTask(
                    state: recorded,
                    sendError: nil,
                    queuedMessages: [
                        .string(validHello),
                        .string(malformedWithSecret),
                        .data(Data(typeMismatchFrame.utf8)),
                        .string(validPong),
                    ]
                )
                return DirectWebSocketConnection(
                    task: mockTask,
                    invalidate: { recorded.recordInvalidate() }
                )
            }
        )

        let handle = try await transport.openUiEventStream(
            activeSessionId: "sess_alpha",
            ephemeralMode: .activeOnly,
            onFrame: { receivedFrames.append($0) },
            onClose: { _, _ in }
        )

        // Wait up to 1s for all 4 queued messages (2 valid + 2 invalid) to be processed
        let deadline = Date().addingTimeInterval(1.0)
        while (receivedFrames.all().count < 2 || decodeErrors.all().count < 2) && Date() < deadline {
            try await Task.sleep(nanoseconds: 10_000_000)
        }

        let frames = receivedFrames.all()
        XCTAssertEqual(frames.count, 2)
        XCTAssertTrue(frames.first?.isSystemHello == true)
        XCTAssertTrue(frames.last?.isPong == true)

        let errors = decodeErrors.all()
        XCTAssertEqual(errors.count, 2)
        XCTAssertEqual(errors[0].byteCount, Data(malformedWithSecret.utf8).count)
        XCTAssertTrue(errors[0].reason.hasPrefix("dataCorrupted"), "Unexpected reason: \(errors[0].reason)")
        XCTAssertFalse(errors[0].reason.contains("redacted-credential-sentinel-9999"))

        XCTAssertEqual(errors[1].byteCount, Data(typeMismatchFrame.utf8).count)
        XCTAssertTrue(errors[1].reason.hasPrefix("typeMismatch"), "Unexpected reason: \(errors[1].reason)")
        XCTAssertTrue(errors[1].reason.contains("syncSeq"), "Expected coding path in reason: \(errors[1].reason)")

        // Verify initial subscribe JSON payload sent over the wire
        let snap = recorded.snapshot()
        XCTAssertEqual(snap.sent.count, 1)
        let subData = try XCTUnwrap(snap.sent.first?.data(using: .utf8))
        let decodedSub = try JSONDecoder().decode(UiWsSubscribeMessage.self, from: subData)
        XCTAssertEqual(decodedSub.type, "subscribe")
        XCTAssertEqual(decodedSub.activeSessionId, "sess_alpha")
        XCTAssertEqual(decodedSub.ephemeralMode, .activeOnly)

        await handle.close()
        let postClose = recorded.snapshot()
        XCTAssertEqual(postClose.cancels.last?.code, .normalClosure)
        XCTAssertGreaterThanOrEqual(postClose.invalidates, 1)

        await transport.close()
    }

    func testSanitizedDecodeErrorReasonOmitsSensitivePayloadContent() {
        let corrupted = DecodingError.dataCorrupted(
            DecodingError.Context(
                codingPath: [],
                debugDescription: "Unexpected char near secret=Bearer_top_secret_123"
            )
        )
        let reason = DirectTransport.sanitizedDecodeErrorReason(corrupted)
        XCTAssertEqual(reason, "dataCorrupted at <root>")
        XCTAssertFalse(reason.contains("Bearer_top_secret_123"))
    }

    func testUiWsProtocolFramesAndSubscribeModesRoundTrip() throws {
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

        for mode in [UiWsEphemeralMode.all, .activeOnly, .none] {
            let sub = UiWsSubscribeMessage(activeSessionId: "sess_proto_1", ephemeralMode: mode)
            let data = try encoder.encode(sub)
            let decoded = try decoder.decode(UiWsSubscribeMessage.self, from: data)
            XCTAssertEqual(decoded.type, "subscribe")
            XCTAssertEqual(decoded.activeSessionId, "sess_proto_1")
            XCTAssertEqual(decoded.ephemeralMode, mode)
        }

        let helloFrame = try decoder.decode(UiWsFrame.self, from: Data(#"{"scope":"system","event":{"type":"hello"},"syncSeq":42}"#.utf8))
        XCTAssertTrue(helloFrame.isSystemHello)
        XCTAssertEqual(helloFrame.syncSeq, 42)

        let subscribedFrame = try decoder.decode(UiWsFrame.self, from: Data(#"{"scope":"system","event":{"type":"subscribed"}}"#.utf8))
        XCTAssertTrue(subscribedFrame.isSystemSubscribed)

        let ephemeralFrame = try decoder.decode(UiWsFrame.self, from: Data(#"{"scope":"ephemeral","event":{"kind":"text_delta","delta":"hi"}}"#.utf8))
        XCTAssertTrue(ephemeralFrame.isEphemeral)

        let durableFrame = try decoder.decode(UiWsFrame.self, from: Data(#"{"scope":"durable","event":{"kind":"assistant_final"},"syncSeq":43}"#.utf8))
        XCTAssertTrue(durableFrame.isDurable)
        XCTAssertEqual(durableFrame.syncSeq, 43)
    }

    #if DEBUG
    @MainActor
    func testDebugShowcaseStateHydrationIsIsolatedFromPersistence() async throws {
        let suiteName = "org.nous.ios.tests.showcase.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let store = MultiHubStore(
            keychain: keychain,
            cacheStore: EncryptedCacheStore(keychain: keychain),
            userDefaults: defaults
        )

        XCTAssertFalse(store.isShowcaseMode)
        XCTAssertFalse(store.isDemoMode)

        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let hub = HubProfile(
            id: "hub_showcase_test",
            name: "Showcase Test Hub",
            profileName: "demo",
            networkBoundary: .lanWithRelay,
            directUrls: ["http://127.0.0.1:8788"],
            relay: nil,
            deviceId: "dev_showcase_1",
            deviceFingerprint: "fp_dev",
            hubFingerprint: "fp_hub",
            storagePolicy: .memoryOnly
        )
        let session = SessionSummary(
            id: "sess_showcase_1",
            botId: "bot_1",
            nodeId: "node_1",
            title: "Protocol Hardening",
            provider: "codex-acp",
            model: "gpt-5.4",
            status: "idle",
            derivedState: .idle,
            createdAt: nowMs,
            updatedAt: nowMs
        )
        let initialEvent = SessionEvent(
            seq: 2,
            sessionId: session.id,
            turnIndex: 2,
            generation: 1,
            kind: "assistant_final",
            payload: .object(["text": .string("Ready.")]),
            createdAt: nowMs
        )
        let earlierEvent = SessionEvent(
            seq: 1,
            sessionId: session.id,
            turnIndex: 1,
            generation: 1,
            kind: "user_msg",
            payload: .object(["text": .string("Check transport")]),
            createdAt: nowMs - 1_000
        )
        let preview = FilePreviewResponse(
            nodeId: "node_1",
            path: "/workspace/README.md",
            name: "README.md",
            ext: ".md",
            kind: .markdown,
            mimeType: "text/markdown",
            language: "markdown",
            size: 12,
            mtimeMs: nowMs,
            truncated: false,
            tooLarge: false,
            maxBytes: 262_144,
            lineCount: 1,
            content: "# Showcase\n",
            rawUrl: nil
        )
        let ws = WorkstreamSummary(
            id: "ws_showcase_1",
            title: "Hardening Track",
            status: "active",
            phase: "verifying",
            coordinatorBotId: "bot_1",
            briefMd: "Verify iOS protocol hardening.",
            closureSummary: nil,
            tags: ["ios"],
            activeSessionCount: 1,
            totalSessionCount: 1,
            activeWorktreeCount: 1,
            docCount: 0,
            createdAt: nowMs,
            updatedAt: nowMs
        )
        let wsDetail = WorkstreamDetail(workstream: ws, docs: [], sessions: [session])
        let snapshot = CachedHubSnapshot(
            latestSyncSeq: 2,
            bots: [],
            nodes: [],
            projects: [],
            workstreams: [ws],
            sessions: [session],
            inbox: .empty,
            savedAtMs: nowMs
        )

        store.loadShowcaseState(
            hubs: [hub],
            activeHubId: hub.id,
            connectionStatus: ConnectionStatus(badge: .directLan, rttMs: 5),
            snapshot: snapshot,
            eventsBySessionId: [session.id: [initialEvent]],
            earlierPagesBySessionId: [session.id: [[earlierEvent]]],
            workstreamDetailsById: [ws.id: wsDetail],
            filePreviewsByPath: ["README.md": preview],
            selectedTab: .sessions,
            selectedSessionId: session.id
        )

        XCTAssertTrue(store.isShowcaseMode)
        XCTAssertTrue(store.isDemoMode)
        XCTAssertEqual(store.activeSessionEvents.map(\.seq), [2])

        await store.loadEarlierSessionEvents(sessionId: session.id)
        XCTAssertEqual(store.activeSessionEvents.map(\.seq), [1, 2])
        XCTAssertFalse(store.hasMoreSessionEvents)

        let fetchedPreview = try await store.fetchFilePreview(
            target: FilePreviewTarget(sessionId: session.id),
            path: "./README.md"
        )
        XCTAssertEqual(fetchedPreview.content, "# Showcase\n")

        let fetchedDetail = try await store.fetchWorkstreamDetail(workstreamId: ws.id)
        XCTAssertEqual(fetchedDetail.workstream.title, "Hardening Track")

        // Showcase mode must never write hubs to persisted UserDefaults
        XCTAssertNil(defaults.data(forKey: "nous.ios.hubs.v1"))
    }
    #endif
}
