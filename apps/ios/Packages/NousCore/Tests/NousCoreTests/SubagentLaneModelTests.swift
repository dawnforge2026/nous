import Foundation
import XCTest
@testable import NousCore

private final class MockSubagentTransport: HubTransport, @unchecked Sendable {
    let transportKind: ConnectionBadge = .directLan
    let endpointDescription: String = "http://127.0.0.1:8787"

    private let lock = NSLock()
    private(set) var recordedPaths: [String] = []
    private let responder: @Sendable (String) -> HubHttpResponse

    init(responder: @escaping @Sendable (String) -> HubHttpResponse) {
        self.responder = responder
    }

    private func record(_ entry: String) {
        lock.lock()
        recordedPaths.append(entry)
        lock.unlock()
    }

    func request(
        method: String,
        path: String,
        headers: [String: String],
        body: Data?,
        timeoutSeconds: TimeInterval
    ) async throws -> HubHttpResponse {
        record("\(method) \(path)")
        return responder(path)
    }

    func openUiEventStream(
        activeSessionId: String?,
        ephemeralMode: UiWsEphemeralMode,
        onFrame: @escaping @Sendable (UiWsFrame) -> Void,
        onClose: @escaping @Sendable (Int, String) -> Void
    ) async throws -> UiEventStreamHandle {
        UiEventStreamHandle(updateSubscription: { _, _ in }, close: {})
    }

    func uploadArtifact(
        data: Data,
        mimeType: String,
        sessionId: String?,
        filename: String?
    ) async throws -> ArtifactUploadResponse {
        throw HubTransportError.uploadFailed("unused")
    }

    func ping(timeoutSeconds: TimeInterval) async throws -> Int { 1 }
    func close() async {}
}

final class SubagentLaneModelTests: XCTestCase {
    func testSanitizeInternalIdsAndCleanRoleResolution() {
        XCTAssertEqual(SubagentTimelineParser.sanitizeInternalIds("Subagent 2c1f07ac"), "Subagent")
        XCTAssertEqual(SubagentTimelineParser.sanitizeInternalIds("Agent a1b2c3d4"), "Agent")
        XCTAssertEqual(SubagentTimelineParser.sanitizeInternalIds("ws_98b7a1c2 · Code Audit"), "Code Audit")
        XCTAssertEqual(
            SubagentTimelineParser.sanitizeInternalIds("Subagent 123e4567-e89b-12d3-a456-426614174000"),
            "Subagent"
        )
        XCTAssertEqual(SubagentTimelineParser.sanitizeInternalIds("Agent helper"), "Agent helper")

        XCTAssertEqual(SubagentTimelineParser.resolveCleanRole("Subagent 2c1f07ac", index: 0), "子代理 #1")
        XCTAssertEqual(SubagentTimelineParser.resolveCleanRole("Agent a1b2c3d4", index: 1), "子代理 #2")
        XCTAssertEqual(SubagentTimelineParser.resolveCleanRole("Backend Auditor", index: 0), "Backend Auditor")
    }

    func testIsSubagentInternalEventIsolatesLifecycleAndPrefixedToolCalls() {
        let subId = "11111111-2222-4333-8444-555555555555"
        let spawn = SessionEvent(
            seq: 1,
            sessionId: "sess_1",
            turnIndex: 1,
            generation: 1,
            kind: "subagent_spawn",
            payload: .object(["subagentId": .string(subId)]),
            createdAt: 1000
        )
        let progress = SessionEvent(
            seq: 2,
            sessionId: "sess_1",
            turnIndex: 1,
            generation: 1,
            kind: "subagent_progress",
            payload: .object(["subagentId": .string(subId), "stepCount": .number(3)]),
            createdAt: 1100
        )
        let childExplicit = SessionEvent(
            seq: 3,
            sessionId: "sess_1",
            turnIndex: 1,
            generation: 1,
            kind: "tool_call",
            payload: .object([
                "callId": .string("inner_1"),
                "name": .string("read_file"),
                "isSubagentTool": .bool(true),
                "subagentId": .string(subId),
            ]),
            createdAt: 1200
        )
        let childPrefixed = SessionEvent(
            seq: 4,
            sessionId: "sess_1",
            turnIndex: 1,
            generation: 1,
            kind: "tool_call",
            payload: .object([
                "callId": .string("\(subId):read_2"),
                "name": .string("read_file"),
            ]),
            createdAt: 1300
        )
        let parentTool = SessionEvent(
            seq: 5,
            sessionId: "sess_1",
            turnIndex: 1,
            generation: 1,
            kind: "tool_call",
            payload: .object([
                "callId": .string("call_parent_1"),
                "name": .string("invoke_subagent"),
            ]),
            createdAt: 1400
        )

        XCTAssertTrue(SubagentTimelineParser.isSubagentInternalEvent(spawn))
        XCTAssertTrue(SubagentTimelineParser.isSubagentInternalEvent(progress))
        XCTAssertTrue(SubagentTimelineParser.isSubagentInternalEvent(childExplicit))
        XCTAssertTrue(SubagentTimelineParser.isSubagentInternalEvent(childPrefixed))
        XCTAssertFalse(SubagentTimelineParser.isSubagentInternalEvent(parentTool))
    }

    func testBuildLanesByTurnMergesSummariesLifecycleAndHonestHighErrorRate() {
        let summary = SubagentSummaryRecord(
            subagentId: "2c1f07ac-1111-4222-8333-444444444444",
            turnIndex: 1,
            role: "Subagent 2c1f07ac",
            agentType: "research",
            model: "claude-sonnet-4",
            status: .completed,
            promptPreview: "Audit missing files",
            summaryPreview: "Completed with 38 missing file errors.",
            finalReport: "## Report\nChecked 40 files.",
            workspaceUris: ["file:///workspace/nous"],
            startedAt: 10_000,
            completedAt: 130_000,
            durationMs: 120_000,
            stepCount: 40,
            successCount: 2,
            errorCount: 38,
            highErrorRate: true,
            errorGroups: [
                SubagentErrorGroup(
                    key: "read_file: file does not exist",
                    toolName: "read_file",
                    count: 38,
                    sampleMessage: "file does not exist"
                )
            ],
            usage: SubagentUsageMetrics(inputTokens: 12_000, outputTokens: 2_000, cachedTokens: 4_000)
        )

        let liveSubId = "sub_live_2"
        let events: [SessionEvent] = [
            SessionEvent(
                seq: 1,
                sessionId: "sess_1",
                turnIndex: 1,
                generation: 1,
                kind: "subagent_spawn",
                payload: .object([
                    "subagentId": .string(liveSubId),
                    "role": .string("iOS Reviewer"),
                    "agentType": .string("Explore"),
                    "promptPreview": .string("Check Sendable conformance"),
                    "startedAt": .number(15_000),
                ]),
                createdAt: 15_000
            ),
            SessionEvent(
                seq: 2,
                sessionId: "sess_1",
                turnIndex: 1,
                generation: 1,
                kind: "subagent_progress",
                payload: .object([
                    "subagentId": .string(liveSubId),
                    "stepCount": .number(6),
                    "successCount": .number(1),
                    "errorCount": .number(5),
                    "consecutiveErrorCount": .number(5),
                    "currentAction": .string("grep_search · Sendable"),
                ]),
                createdAt: 25_000
            ),
        ]

        let byTurn = SubagentTimelineParser.buildLanesByTurn(events: events, summaries: [summary])
        let lanes = byTurn[1] ?? []
        XCTAssertEqual(lanes.count, 2)

        let first = lanes[0]
        XCTAssertEqual(first.displayRole, "子代理 #1")
        XCTAssertTrue(first.highErrorRate)
        XCTAssertEqual(first.errorCount, 38)
        XCTAssertEqual(first.successCount, 2)
        XCTAssertEqual(first.usage?.totalTokens, 14_000)
        XCTAssertEqual(first.workspaceUris, ["file:///workspace/nous"])

        let second = lanes[1]
        XCTAssertEqual(second.displayRole, "iOS Reviewer")
        XCTAssertEqual(second.status, .running)
        XCTAssertTrue(second.highErrorRate)
        XCTAssertEqual(second.currentAction, "grep_search · Sendable")
    }

    func testBuildTraceItemsClustersRepeatedErrorsAndSupportsOnlyErrorsToggle() {
        var events: [SessionEvent] = [
            SessionEvent(
                seq: 1,
                sessionId: "sess_1",
                turnIndex: 1,
                generation: 1,
                kind: "tool_call",
                payload: .object(["callId": .string("c_ok"), "name": .string("read_file"), "input": .object(["path": .string("README.md")])]),
                createdAt: 100
            ),
            SessionEvent(
                seq: 2,
                sessionId: "sess_1",
                turnIndex: 1,
                generation: 1,
                kind: "tool_result",
                payload: .object(["callId": .string("c_ok"), "output": .string("ok"), "isError": .bool(false), "durationMs": .number(15)]),
                createdAt: 115
            ),
        ]

        for idx in 0..<6 {
            let cid = "c_err_\(idx)"
            events.append(
                SessionEvent(
                    seq: 10 + idx * 2,
                    sessionId: "sess_1",
                    turnIndex: 1,
                    generation: 1,
                    kind: "tool_call",
                    payload: .object(["callId": .string(cid), "name": .string("read_file"), "input": .object(["path": .string("/tmp/missing_\(idx).swift")])]),
                    createdAt: Int64(200 + idx * 10)
                )
            )
            events.append(
                SessionEvent(
                    seq: 11 + idx * 2,
                    sessionId: "sess_1",
                    turnIndex: 1,
                    generation: 1,
                    kind: "tool_result",
                    payload: .object(["callId": .string(cid), "output": .string("ENOENT: no such file or directory /tmp/missing_\(idx).swift"), "isError": .bool(true)]),
                    createdAt: Int64(205 + idx * 10)
                )
            )
        }

        let allItems = SubagentTimelineParser.buildTraceItems(from: events, onlyErrors: false)
        XCTAssertEqual(allItems.count, 2)
        if case .step(let s) = allItems[0] {
            XCTAssertFalse(s.isError)
        } else {
            XCTFail("Expected first item to be non-error step")
        }
        if case .errorCluster(let cluster) = allItems[1] {
            XCTAssertEqual(cluster.toolName, "read_file")
            XCTAssertEqual(cluster.count, 6)
            XCTAssertEqual(cluster.signature, "read_file: file does not exist")
        } else {
            XCTFail("Expected second item to be collapsed error cluster")
        }

        let onlyErrorItems = SubagentTimelineParser.buildTraceItems(from: events, onlyErrors: true)
        XCTAssertEqual(onlyErrorItems.count, 1)
        if case .errorCluster(let cluster) = onlyErrorItems[0] {
            XCTAssertEqual(cluster.count, 6)
        } else {
            XCTFail("Expected collapsed error cluster when onlyErrors is true")
        }
    }

    func testHubTransportSubagentEndpointsEncodePathsAndDecodeContract() async throws {
        let subagentsJSON = """
        {
          "sessionId": "sess_abc",
          "subagents": [
            {
              "subagentId": "sub_1",
              "turnIndex": 2,
              "role": "Researcher",
              "agentType": "research",
              "status": "completed",
              "startedAt": 1000,
              "completedAt": 9000,
              "durationMs": 8000,
              "stepCount": 10,
              "successCount": 10,
              "errorCount": 0,
              "highErrorRate": false,
              "errorGroups": []
            }
          ]
        }
        """
        let eventsJSON = """
        {
          "sessionId": "sess_abc",
          "subagentId": "sub_1",
          "summary": null,
          "events": [],
          "hasMore": true,
          "totalCount": 42,
          "errorCount": 3
        }
        """

        let transport = MockSubagentTransport { path in
            if path.contains("/events") {
                return HubHttpResponse(status: 200, headers: [:], body: Data(eventsJSON.utf8))
            }
            return HubHttpResponse(status: 200, headers: [:], body: Data(subagentsJSON.utf8))
        }

        let listRes = try await transport.fetchSessionSubagents(sessionId: "sess_abc", turnIndex: 2)
        XCTAssertEqual(listRes.sessionId, "sess_abc")
        XCTAssertEqual(listRes.subagents.count, 1)
        XCTAssertEqual(listRes.subagents[0].role, "Researcher")

        let evtRes = try await transport.fetchSubagentEvents(
            sessionId: "sess_abc",
            subagentId: "sub_1",
            onlyErrors: true,
            limit: 50,
            beforeSeq: 99
        )
        XCTAssertTrue(evtRes.hasMore)
        XCTAssertEqual(evtRes.totalCount, 42)
        XCTAssertEqual(evtRes.errorCount, 3)

        XCTAssertEqual(
            transport.recordedPaths,
            [
                "GET /api/v1/sessions/sess_abc/subagents?turnIndex=2",
                "GET /api/v1/sessions/sess_abc/subagents/sub_1/events?onlyErrors=1&limit=50&beforeSeq=99",
            ]
        )
    }

    func testConversationalTraceInterleavingAndFilePathErrorNormalization() {
        let events: [SessionEvent] = [
            SessionEvent(
                seq: 1,
                eventId: "th_1",
                sessionId: "sess_conv",
                turnIndex: 1,
                generation: 1,
                kind: "subagent_thought",
                payload: .object([
                    "subagentId": .string("sub_c1"),
                    "text": .string("Checking Swift views before editing"),
                    "stepIndex": .number(1),
                ]),
                createdAt: 1_000
            ),
            SessionEvent(
                seq: 2,
                eventId: "tc_1",
                sessionId: "sess_conv",
                turnIndex: 1,
                generation: 1,
                kind: "tool_call",
                payload: .object([
                    "callId": .string("sub_c1:f1"),
                    "name": .string("File ../../../apps/ios/Foo.swift"),
                ]),
                createdAt: 1_100
            ),
            SessionEvent(
                seq: 3,
                eventId: "tr_1",
                sessionId: "sess_conv",
                turnIndex: 1,
                generation: 1,
                kind: "tool_result",
                payload: .object([
                    "callId": .string("sub_c1:f1"),
                    "output": .string("ENOENT: file does not exist ../../../apps/ios/Foo.swift"),
                    "isError": .bool(true),
                ]),
                createdAt: 1_150
            ),
            SessionEvent(
                seq: 4,
                eventId: "tc_2",
                sessionId: "sess_conv",
                turnIndex: 1,
                generation: 1,
                kind: "tool_call",
                payload: .object([
                    "callId": .string("sub_c1:f2"),
                    "name": .string("File ../../../apps/ios/Bar.swift"),
                ]),
                createdAt: 1_200
            ),
            SessionEvent(
                seq: 5,
                eventId: "tr_2",
                sessionId: "sess_conv",
                turnIndex: 1,
                generation: 1,
                kind: "tool_result",
                payload: .object([
                    "callId": .string("sub_c1:f2"),
                    "output": .string("ENOENT: file does not exist ../../../apps/ios/Bar.swift"),
                    "isError": .bool(true),
                ]),
                createdAt: 1_250
            ),
            SessionEvent(
                seq: 6,
                eventId: "msg_1",
                sessionId: "sess_conv",
                turnIndex: 1,
                generation: 1,
                kind: "subagent_message",
                payload: .object([
                    "subagentId": .string("sub_c1"),
                    "text": .string("### Final Report\nVerified both paths."),
                    "isFinalReport": .bool(true),
                    "stepIndex": .number(2),
                ]),
                createdAt: 1_300
            ),
        ]

        let allItems = SubagentTimelineParser.buildTraceItems(from: events, onlyErrors: false)
        XCTAssertEqual(allItems.count, 3)
        if case .thought(let t) = allItems[0] {
            XCTAssertTrue(t.text.contains("Checking Swift views"))
        } else {
            XCTFail("Expected thought first")
        }
        if case .errorCluster(let cluster) = allItems[1] {
            XCTAssertEqual(cluster.toolName, "read_file")
            XCTAssertEqual(cluster.count, 2)
            XCTAssertEqual(cluster.signature, "read_file: file does not exist")
        } else {
            XCTFail("Expected normalized read_file error cluster second")
        }
        if case .message(let m) = allItems[2] {
            XCTAssertTrue(m.isFinalReport)
            XCTAssertTrue(m.text.contains("Final Report"))
        } else {
            XCTFail("Expected final report message third")
        }

        // onlyErrors excludes thought & message items
        let errItems = SubagentTimelineParser.buildTraceItems(from: events, onlyErrors: true)
        XCTAssertEqual(errItems.count, 1)
        if case .errorCluster(let cluster) = errItems[0] {
            XCTAssertEqual(cluster.toolName, "read_file")
            XCTAssertEqual(cluster.count, 2)
        } else {
            XCTFail("Expected only normalized read_file error cluster when onlyErrors=true")
        }
    }
}
