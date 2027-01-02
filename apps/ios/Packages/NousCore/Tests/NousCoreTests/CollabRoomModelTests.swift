import Foundation
import XCTest
@testable import NousCore

private final class MockCollabRoomTransport: HubTransport, @unchecked Sendable {
    let transportKind: ConnectionBadge = .directLan
    let endpointDescription: String = "http://127.0.0.1:8787"

    private let lock = NSLock()
    private var _requests: [(method: String, path: String, bodyText: String)] = []
    private let handler: @Sendable (String, String, Data?) throws -> HubHttpResponse

    var recordedRequests: [(method: String, path: String, bodyText: String)] {
        lock.withLock { _requests }
    }

    init(handler: @escaping @Sendable (String, String, Data?) throws -> HubHttpResponse) {
        self.handler = handler
    }

    func request(
        method: String,
        path: String,
        headers: [String: String],
        body: Data?,
        timeoutSeconds: TimeInterval
    ) async throws -> HubHttpResponse {
        let bodyText = body.flatMap { String(data: $0, encoding: .utf8) } ?? ""
        lock.withLock { _requests.append((method, path, bodyText)) }
        return try handler(method, path, body)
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

    func ping(timeoutSeconds: TimeInterval) async throws -> Int { 2 }
    func close() async {}
}

final class CollabRoomModelTests: XCTestCase {
    // MARK: - 1. Core Schema Round-Trip Decoding & Encoding

    func testCollabRoomDetailAndSummaryRoundTrip() throws {
        let detailJSON = """
        {
          "room": {
            "id": "room_abc123",
            "kind": "council",
            "title": "Architecture Council",
            "floorPolicy": "council",
            "status": "active",
            "councilStage": "critique",
            "activeBlindRoundId": "round_01",
            "workstreamId": "ws_1",
            "projectId": "proj_1",
            "parentSessionId": "sess_root",
            "goal": {
              "title": "Ship Unified CollabRoom",
              "objective": "Design cross-platform room UI",
              "acceptanceCriteria": ["Swift 6 strict concurrency", "Zero regressions"],
              "decisions": [
                {
                  "id": "dec_1",
                  "summary": "Use UIKit-backed List for board stream",
                  "decidedBy": "owner",
                  "atSeq": 3,
                  "createdAt": 1798350001000
                }
              ],
              "openQuestions": [
                {
                  "id": "q_1",
                  "question": "Should iPad sidebar show paused rooms?",
                  "raisedBy": "architect",
                  "resolved": false
                }
              ],
              "tasks": [
                {
                  "taskId": "t1",
                  "title": "Protocol models",
                  "assigneeHandle": "coder",
                  "dependsOn": [],
                  "status": "done",
                  "executionRef": {
                    "sessionId": "sess_t1",
                    "runId": "run_1",
                    "worktreeBranch": "feat/models",
                    "commitSha": "abc1234"
                  },
                  "verifyCommand": "swift test",
                  "verifyPassed": true,
                  "summary": "All schemas verified"
                },
                {
                  "taskId": "t2",
                  "title": "SwiftUI CollabRoomView",
                  "assigneeHandle": "coder",
                  "dependsOn": ["t1"],
                  "status": "todo"
                },
                {
                  "taskId": "t3",
                  "title": "Final review",
                  "assigneeHandle": "reviewer",
                  "dependsOn": ["t2"],
                  "status": "todo"
                }
              ],
              "revision": 4
            },
            "config": {
              "maxAutoHops": 5,
              "maxBotTurnsSinceOwner": 12,
              "stallThresholdMs": 180000,
              "maxStallNudges": 3,
              "maxHeldRetries": 4,
              "dedupLcsRatio": 0.6,
              "dedupMinChars": 6,
              "spokenYieldMinMs": 1000,
              "spokenYieldMaxMs": 4000,
              "tokenBudget": 500000,
              "costBudgetUsd": 4.5
            },
            "nextSeq": 4,
            "botTurnsSinceOwner": 2,
            "autoHopsSinceOwner": 1,
            "createdAt": 1798350000000,
            "updatedAt": 1798350005000
          },
          "members": [
            {
              "memberId": "mem_owner",
              "roomId": "room_abc123",
              "handle": "owner",
              "displayName": "Owner",
              "role": "owner",
              "runtimeKind": "owner",
              "workspaceMode": "inherit",
              "channels": ["main"],
              "state": "idle",
              "lastReadSeq": 3,
              "lastPostSeq": 1,
              "lastActivityAt": 1798350000000
            },
            {
              "memberId": "mem_coder",
              "roomId": "room_abc123",
              "handle": "coder",
              "displayName": "Coder Bot",
              "role": "coder",
              "runtimeKind": "nous_bot",
              "botId": "bot_coder",
              "nodeId": "node_linux",
              "privateSessionId": "sess_priv_1",
              "provider": "codex-acp",
              "model": "gpt-5.4",
              "effort": "high",
              "workspaceMode": "worktree_cow",
              "worktreeBranch": "feat/collab",
              "channels": ["main", "impl"],
              "state": "working",
              "lastReadSeq": 3,
              "lastPostSeq": 3,
              "lastActivityAt": 1798350004000,
              "usage": {
                "inputTokens": 12000,
                "cachedTokens": 4000,
                "outputTokens": 2500,
                "costUsd": 0.14
              }
            }
          ],
          "posts": [
            {
              "seq": 1,
              "roomId": "room_abc123",
              "channel": "main",
              "authorId": "mem_owner",
              "authorHandle": "owner",
              "authorDisplayName": "Owner",
              "kind": "brief",
              "mentions": ["coder"],
              "revealed": true,
              "content": "Kickoff @coder please inspect protocol schemas.",
              "createdAt": 1798350001000
            },
            {
              "seq": 2,
              "roomId": "room_abc123",
              "channel": "main",
              "authorId": "mem_coder",
              "authorHandle": "coder",
              "authorDisplayName": "Coder Bot",
              "authorModelBadge": "gpt-5.4",
              "kind": "finding",
              "mentions": [],
              "blindRoundId": "round_01",
              "revealed": true,
              "content": "Checked all 9 event variants.",
              "privateTraceRef": {
                "sessionId": "sess_priv_1",
                "subagentId": "sub_42",
                "turnIndex": 1,
                "stepCount": 5,
                "durationMs": 4200
              },
              "createdAt": 1798350002000
            }
          ],
          "tasks": [
            {
              "taskId": "t1",
              "title": "Protocol models",
              "assigneeHandle": "coder",
              "dependsOn": [],
              "status": "done"
            }
          ],
          "usageTotals": {
            "inputTokens": 12000,
            "cachedTokens": 4000,
            "outputTokens": 2500,
            "totalTokens": 14500,
            "costUsd": 0.14
          }
        }
        """

        let decoded = try JSONDecoder().decode(CollabRoomDetailResponse.self, from: Data(detailJSON.utf8))
        XCTAssertEqual(decoded.room.id, "room_abc123")
        XCTAssertEqual(decoded.room.kind, .council)
        XCTAssertEqual(decoded.room.floorPolicy, .council)
        XCTAssertEqual(decoded.room.councilStage, .critique)
        XCTAssertEqual(decoded.room.activeBlindRoundId, "round_01")
        XCTAssertEqual(decoded.room.goal.completedTaskCount, 1)
        XCTAssertEqual(decoded.room.goal.openQuestionCount, 1)
        XCTAssertEqual(decoded.room.goal.readyTasks.map(\.taskId), ["t2"])
        XCTAssertEqual(decoded.members.count, 2)
        XCTAssertTrue(decoded.members[0].isOwner)
        XCTAssertEqual(decoded.members[1].workspaceMode, .worktreeCow)
        XCTAssertEqual(decoded.posts.count, 2)
        XCTAssertEqual(decoded.posts[1].privateTraceRef?.subagentId, "sub_42")
        XCTAssertEqual(decoded.usageTotals.totalTokens, 14_500)

        let reencoded = try JSONEncoder().encode(decoded)
        let roundTripped = try JSONDecoder().decode(CollabRoomDetailResponse.self, from: reencoded)
        XCTAssertEqual(roundTripped, decoded)

        // Verify CollabRoomSummary flattened decoding (extends CollabRoomRecord with counts)
        let summaryJSON = """
        {
          "rooms": [
            {
              "id": "room_sum_1",
              "kind": "swarm",
              "title": "Parallel PR Swarm",
              "floorPolicy": "directed",
              "status": "active",
              "councilStage": "idle",
              "goal": { "revision": 1 },
              "config": {},
              "nextSeq": 8,
              "botTurnsSinceOwner": 3,
              "autoHopsSinceOwner": 1,
              "createdAt": 1798350000000,
              "updatedAt": 1798350010000,
              "memberCount": 4,
              "postCount": 7,
              "openTaskCount": 2
            }
          ]
        }
        """
        let listRes = try JSONDecoder().decode(CollabRoomsListResponse.self, from: Data(summaryJSON.utf8))
        XCTAssertEqual(listRes.rooms.count, 1)
        XCTAssertEqual(listRes.rooms[0].id, "room_sum_1")
        XCTAssertEqual(listRes.rooms[0].room.kind, .swarm)
        XCTAssertEqual(listRes.rooms[0].memberCount, 4)
        XCTAssertEqual(listRes.rooms[0].postCount, 7)
        XCTAssertEqual(listRes.rooms[0].openTaskCount, 2)
        XCTAssertTrue(listRes.rooms[0].isLiveActive)

        let summaryData = try JSONEncoder().encode(listRes.rooms[0])
        let summaryRoundTrip = try JSONDecoder().decode(CollabRoomSummary.self, from: summaryData)
        XCTAssertEqual(summaryRoundTrip, listRes.rooms[0])
    }

    func testForwardCompatibleUnknownEnums() throws {
        let json = """
        {
          "id": "room_future",
          "kind": "debate_v2",
          "title": "Future Room",
          "floorPolicy": "auction",
          "status": "cooldown",
          "councilStage": "runoff",
          "goal": { "tasks": [{ "taskId": "x1", "title": "Future task", "status": "queued_remote" }] },
          "config": {},
          "createdAt": 1,
          "updatedAt": 2
        }
        """
        let decoded = try JSONDecoder().decode(CollabRoomRecord.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.kind, .unknown("debate_v2"))
        XCTAssertEqual(decoded.floorPolicy, .unknown("auction"))
        XCTAssertEqual(decoded.status, .unknown("cooldown"))
        XCTAssertEqual(decoded.councilStage, .unknown("runoff"))
        XCTAssertEqual(decoded.goal.tasks.first?.status, .unknown("queued_remote"))
    }

    // MARK: - 2. Discriminated Union `CollabRoomEvent` Decoding & Round-Trip

    func testAllCollabRoomEventVariantsRoundTrip() throws {
        let eventsJSON = """
        [
          {
            "type": "room_state",
            "room": { "id": "r1", "kind": "group", "title": "R1", "floorPolicy": "directed", "goal": {}, "config": {}, "createdAt": 1, "updatedAt": 2 },
            "members": [
              { "memberId": "m1", "roomId": "r1", "handle": "owner", "displayName": "Owner", "role": "owner", "runtimeKind": "owner", "lastActivityAt": 1 }
            ],
            "timestamp": 100
          },
          {
            "type": "member_upsert",
            "member": { "memberId": "m2", "roomId": "r1", "handle": "scout", "displayName": "Scout", "role": "researcher", "runtimeKind": "nous_bot", "state": "working", "lastActivityAt": 101 },
            "timestamp": 101
          },
          {
            "type": "member_removed",
            "roomId": "r1",
            "memberId": "m2",
            "handle": "scout",
            "reason": "done",
            "timestamp": 102
          },
          {
            "type": "board_post",
            "post": {
              "seq": 5,
              "roomId": "r1",
              "channel": "main",
              "authorId": "m2",
              "authorHandle": "scout",
              "authorDisplayName": "Scout",
              "kind": "task_report",
              "mentions": ["owner"],
              "revealed": true,
              "content": "Completed scan @owner",
              "createdAt": 103
            },
            "timestamp": 103
          },
          {
            "type": "council_revealed",
            "roomId": "r1",
            "blindRoundId": "round_7",
            "revealedSeqs": [2, 3, 4],
            "councilStage": "critique",
            "timestamp": 104
          },
          {
            "type": "goal_updated",
            "roomId": "r1",
            "goal": { "title": "Updated", "objective": "Ship fast", "revision": 5 },
            "timestamp": 105
          },
          {
            "type": "task_updated",
            "roomId": "r1",
            "task": { "taskId": "t9", "title": "Run tests", "status": "running" },
            "revision": 6,
            "timestamp": 106
          },
          {
            "type": "stall_nudge",
            "roomId": "r1",
            "targetHandle": "scout",
            "cause": "unanswered_mention",
            "citedSeqs": [5],
            "message": "Please reply to #5",
            "nudgeCount": 2,
            "escalatedToOwner": false,
            "timestamp": 107
          },
          {
            "type": "room_closed",
            "roomId": "r1",
            "status": "archived",
            "reason": "complete",
            "timestamp": 108
          },
          {
            "type": "future_room_event_v9",
            "roomId": "r1"
          }
        ]
        """

        let events = try JSONDecoder().decode([CollabRoomEvent].self, from: Data(eventsJSON.utf8))
        XCTAssertEqual(events.count, 10)

        guard case .roomState(let r, let ms, let ts0) = events[0] else { return XCTFail("Expected roomState") }
        XCTAssertEqual(r.id, "r1")
        XCTAssertEqual(ms?.count, 1)
        XCTAssertEqual(ts0, 100)

        guard case .memberUpsert(let m, _) = events[1] else { return XCTFail("Expected memberUpsert") }
        XCTAssertEqual(m.handle, "scout")
        XCTAssertEqual(m.state, .working)

        guard case .memberRemoved(let rid2, let mid2, let h2, let reason2, _) = events[2] else { return XCTFail("Expected memberRemoved") }
        XCTAssertEqual(rid2, "r1")
        XCTAssertEqual(mid2, "m2")
        XCTAssertEqual(h2, "scout")
        XCTAssertEqual(reason2, "done")

        guard case .boardPost(let post, _) = events[3] else { return XCTFail("Expected boardPost") }
        XCTAssertEqual(post.seq, 5)
        XCTAssertEqual(post.kind, .taskReport)

        guard case .councilRevealed(_, let br, let seqs, let stage, _) = events[4] else { return XCTFail("Expected councilRevealed") }
        XCTAssertEqual(br, "round_7")
        XCTAssertEqual(seqs, [2, 3, 4])
        XCTAssertEqual(stage, .critique)

        guard case .goalUpdated(_, let goal, _) = events[5] else { return XCTFail("Expected goalUpdated") }
        XCTAssertEqual(goal.revision, 5)

        guard case .taskUpdated(_, let task, let rev, _) = events[6] else { return XCTFail("Expected taskUpdated") }
        XCTAssertEqual(task.taskId, "t9")
        XCTAssertEqual(rev, 6)

        guard case .stallNudge(_, let th, let cause, let cited, _, let count, let esc, _) = events[7] else { return XCTFail("Expected stallNudge") }
        XCTAssertEqual(th, "scout")
        XCTAssertEqual(cause, .unansweredMention)
        XCTAssertEqual(cited, [5])
        XCTAssertEqual(count, 2)
        XCTAssertFalse(esc)

        guard case .roomClosed(_, let status, let reason, _) = events[8] else { return XCTFail("Expected roomClosed") }
        XCTAssertEqual(status, .archived)
        XCTAssertEqual(reason, "complete")

        guard case .unknown(let futureType) = events[9] else { return XCTFail("Expected unknown") }
        XCTAssertEqual(futureType, "future_room_event_v9")

        // Round-trip all 10 events
        let encoded = try JSONEncoder().encode(events)
        let decodedAgain = try JSONDecoder().decode([CollabRoomEvent].self, from: encoded)
        XCTAssertEqual(decodedAgain, events)
    }

    // MARK: - 3. Mention & Handle Helpers

    func testCollabMentionHelperSanitizeAllocateAndExtract() {
        XCTAssertEqual(CollabMentionHelper.sanitizeHandle("  GPT-5.4 / Pro!! "), "gpt-5-4-pro")
        XCTAssertEqual(CollabMentionHelper.sanitizeHandle("___"), "member")

        var used: Set<String> = ["coder"]
        let h1 = CollabMentionHelper.allocateUniqueHandle("Coder", used: &used)
        let h2 = CollabMentionHelper.allocateUniqueHandle("Coder", used: &used)
        XCTAssertEqual(h1, "coder_2")
        XCTAssertEqual(h2, "coder_3")

        let mentions = CollabMentionHelper.extractMentions(
            from: "Hey @Architect and @qa_bot! Skip foo@bar.com, ping @architect again."
        )
        XCTAssertEqual(mentions, ["architect", "qa_bot"])
    }

    // MARK: - 4. All 17 `HubClient+CollabRooms` REST Endpoints Serialization

    func testHubClientCollabRoomsAllEndpoints() async throws {
        let sampleRoomJSON = """
        {
          "id": "room_1",
          "kind": "council",
          "title": "Council Room",
          "floorPolicy": "council",
          "status": "active",
          "councilStage": "idle",
          "goal": { "title": "Goal", "objective": "Obj", "tasks": [], "revision": 1 },
          "config": {},
          "nextSeq": 2,
          "botTurnsSinceOwner": 0,
          "autoHopsSinceOwner": 0,
          "createdAt": 1000,
          "updatedAt": 2000
        }
        """
        let sampleMemberJSON = """
        {
          "memberId": "mem_1",
          "roomId": "room_1",
          "handle": "alpha",
          "displayName": "Alpha",
          "role": "specialist",
          "runtimeKind": "nous_bot",
          "lastActivityAt": 1000
        }
        """
        let samplePostJSON = """
        {
          "seq": 1,
          "roomId": "room_1",
          "channel": "main",
          "authorId": "mem_owner",
          "authorHandle": "owner",
          "authorDisplayName": "Owner",
          "kind": "chat",
          "mentions": ["alpha"],
          "revealed": true,
          "content": "Hello @alpha",
          "createdAt": 1000
        }
        """

        let transport = MockCollabRoomTransport { method, path, _ in
            let body: String
            switch (method, path) {
            case ("GET", let p) where p.hasPrefix("/api/v1/rooms?"):
                body = "{\"rooms\":[{\"id\":\"room_1\",\"kind\":\"council\",\"title\":\"Council Room\",\"floorPolicy\":\"council\",\"status\":\"active\",\"councilStage\":\"idle\",\"goal\":{},\"config\":{},\"createdAt\":1000,\"updatedAt\":2000,\"memberCount\":2,\"postCount\":1,\"openTaskCount\":0}]}"
            case ("POST", "/api/v1/rooms"):
                body = "{\"room\":\(sampleRoomJSON),\"members\":[\(sampleMemberJSON)]}"
            case ("GET", let p) where p.hasPrefix("/api/v1/rooms/room_1/posts"):
                body = "{\"posts\":[\(samplePostJSON)]}"
            case ("GET", let p) where p.hasPrefix("/api/v1/rooms/room_1"):
                body = "{\"room\":\(sampleRoomJSON),\"members\":[\(sampleMemberJSON)],\"posts\":[\(samplePostJSON)],\"tasks\":[],\"usageTotals\":{\"inputTokens\":10,\"cachedTokens\":0,\"outputTokens\":5,\"totalTokens\":15,\"costUsd\":0.01}}"
            case ("PATCH", "/api/v1/rooms/room_1"):
                body = "{\"room\":\(sampleRoomJSON)}"
            case ("POST", "/api/v1/rooms/room_1/members"):
                body = "{\"member\":\(sampleMemberJSON)}"
            case ("DELETE", let p) where p.hasPrefix("/api/v1/rooms/room_1/members/mem_1"):
                body = "{\"ok\":true,\"removed\":\(sampleMemberJSON)}"
            case ("POST", "/api/v1/rooms/room_1/posts"):
                body = "{\"accepted\":true,\"post\":\(samplePostJSON),\"wakeTargetHandles\":[\"alpha\"],\"room\":\(sampleRoomJSON)}"
            case ("POST", "/api/v1/rooms/room_1/council/advance"):
                body = "{\"room\":\(sampleRoomJSON),\"councilStage\":\"critique\",\"wakeTargetHandles\":[\"alpha\"],\"revealedSeqs\":[1]}"
            case ("PATCH", "/api/v1/rooms/room_1/goal"):
                body = "{\"room\":\(sampleRoomJSON),\"goal\":{\"objective\":\"Updated\",\"revision\":2}}"
            case ("POST", "/api/v1/rooms/room_1/tasks"):
                body = "{\"room\":\(sampleRoomJSON),\"task\":{\"taskId\":\"t1\",\"title\":\"Task 1\",\"status\":\"todo\"},\"readyTasks\":[],\"transitionedToReview\":false}"
            case ("POST", "/api/v1/rooms/room_1/tasks/dispatch"):
                body = "{\"room\":\(sampleRoomJSON),\"dispatched\":[{\"taskId\":\"t1\",\"title\":\"Task 1\",\"assigneeHandle\":\"alpha\",\"sessionId\":\"sess_1\",\"runId\":\"run_1\"}],\"skipped\":[]}"
            case ("POST", "/api/v1/rooms/room_1/pause"),
                 ("POST", "/api/v1/rooms/room_1/resume"),
                 ("POST", "/api/v1/rooms/room_1/archive"):
                body = "{\"room\":\(sampleRoomJSON)}"
            case ("POST", "/api/v1/sessions/sess_1/promote-to-room"):
                body = "{\"room\":\(sampleRoomJSON),\"members\":[\(sampleMemberJSON)],\"sourceSessionId\":\"sess_1\",\"briefPost\":\(samplePostJSON)}"
            case ("POST", "/api/v1/races/race_1/promote-to-council"):
                body = "{\"room\":\(sampleRoomJSON),\"members\":[\(sampleMemberJSON)],\"seededPosts\":[\(samplePostJSON)],\"raceId\":\"race_1\"}"
            default:
                XCTFail("Unexpected request: \(method) \(path)")
                body = "{}"
            }
            return HubHttpResponse(status: 200, headers: [:], body: Data(body.utf8))
        }

        let rooms = try await transport.listRooms(status: "active", kind: .council, limit: 20)
        XCTAssertEqual(rooms.count, 1)

        let created = try await transport.createRoom(CreateCollabRoomInput(
            kind: .council,
            title: "Council Room",
            floorPolicy: .council,
            members: [AddCollabMemberInput(handle: "alpha", displayName: "Alpha", role: .specialist, runtimeKind: .nousBot)]
        ))
        XCTAssertEqual(created.room.id, "room_1")

        let detail = try await transport.getRoom(roomId: "room_1", includeUnrevealed: true)
        XCTAssertEqual(detail.posts.count, 1)

        _ = try await transport.updateRoom(roomId: "room_1", patch: UpdateCollabRoomInput(floorPolicy: .open))
        _ = try await transport.addMember(roomId: "room_1", member: AddCollabMemberInput(handle: "alpha"))
        let removed = try await transport.removeMember(roomId: "room_1", memberId: "mem_1", reason: "done")
        XCTAssertTrue(removed.ok)

        let posts = try await transport.listPosts(roomId: "room_1", channel: "main", afterSeq: 0, limit: 50)
        XCTAssertEqual(posts.count, 1)

        let posted = try await transport.postMessage(roomId: "room_1", input: PostCollabBoardInput(content: "Hello @alpha"))
        XCTAssertTrue(posted.accepted)
        XCTAssertEqual(posted.wakeTargetHandles, ["alpha"])

        let advanced = try await transport.advanceCouncil(roomId: "room_1", input: .reveal(roundId: "r1", wake: true))
        XCTAssertEqual(advanced.councilStage, .critique)
        XCTAssertEqual(advanced.revealedSeqs, [1])

        let goalUpdated = try await transport.updateGoal(roomId: "room_1", input: UpdateCollabGoalInput(objective: "Updated"))
        XCTAssertEqual(goalUpdated.goal.revision, 2)

        let taskRes = try await transport.upsertTask(roomId: "room_1", input: UpsertCollabTaskInput(taskId: "t1", title: "Task 1"))
        XCTAssertEqual(taskRes.task.taskId, "t1")

        let dispatched = try await transport.dispatchTasks(roomId: "room_1", taskIds: ["t1"])
        XCTAssertEqual(dispatched.dispatched.count, 1)

        _ = try await transport.pauseRoom(roomId: "room_1")
        _ = try await transport.resumeRoom(roomId: "room_1")
        _ = try await transport.archiveRoom(roomId: "room_1", reason: "finished")

        let promotedSession = try await transport.promoteSessionToRoom(
            sessionId: "sess_1",
            input: PromoteSessionToRoomInput(kind: .group, title: "Promoted", bots: ["bot_2"])
        )
        XCTAssertEqual(promotedSession.sourceSessionId, "sess_1")

        let promotedRace = try await transport.promoteRaceToCouncil(
            raceId: "race_1",
            input: PromoteRaceToCouncilInput(includeDiffs: true, autoWakeCritique: true)
        )
        XCTAssertEqual(promotedRace.raceId, "race_1")

        XCTAssertEqual(transport.recordedRequests.count, 17)
        // Verify AdvanceCouncilInput serialized `"action":"reveal"`
        let councilReq = transport.recordedRequests.first(where: { $0.path.contains("/council/advance") })
        XCTAssertTrue(councilReq?.bodyText.contains("\"action\":\"reveal\"") == true)
    }

    // MARK: - 5. Live `MultiHubStore` `collab_room_event` Reducer

    @MainActor
    func testMultiHubStoreLiveCollabRoomEventReducer() {
        let store = MultiHubStore(
            keychain: KeychainStore(backing: InMemoryKeychainBacking()),
            userDefaults: UserDefaults(suiteName: "nous.test.collab.\(UUID().uuidString)") ?? .standard
        )
        let baseRoom = CollabRoomRecord(
            id: "room_live",
            kind: .council,
            title: "Live Room",
            floorPolicy: .council,
            status: .active,
            councilStage: .blind,
            createdAt: 100,
            updatedAt: 100
        )
        let memberA = CollabMemberRecord(memberId: "m1", roomId: "room_live", handle: "alpha", displayName: "Alpha")
        let hiddenPost = CollabBoardPost(
            seq: 1,
            roomId: "room_live",
            authorId: "m1",
            authorHandle: "alpha",
            authorDisplayName: "Alpha",
            kind: .finding,
            blindRoundId: "round_1",
            revealed: false,
            content: "Blind proposal"
        )

        store.syncEngineDidReceiveCollabRoomEvent(
            CollabRoomWsNotification(roomId: "room_live", event: .roomState(room: baseRoom, members: [memberA], timestamp: 101))
        )
        XCTAssertEqual(store.collabRooms.count, 1)
        XCTAssertEqual(store.collabRoomDetailsById["room_live"]?.members.count, 1)

        store.syncEngineDidReceiveCollabRoomEvent(
            CollabRoomWsNotification(roomId: "room_live", event: .boardPost(post: hiddenPost, timestamp: 102))
        )
        XCTAssertEqual(store.collabRoomDetailsById["room_live"]?.posts.first?.revealed, false)

        store.syncEngineDidReceiveCollabRoomEvent(
            CollabRoomWsNotification(
                roomId: "room_live",
                event: .councilRevealed(roomId: "room_live", blindRoundId: "round_1", revealedSeqs: [1], councilStage: .critique, timestamp: 103)
            )
        )
        XCTAssertEqual(store.collabRoomDetailsById["room_live"]?.room.councilStage, .critique)
        XCTAssertEqual(store.collabRoomDetailsById["room_live"]?.posts.first?.revealed, true)

        let task = CollabTaskNode(taskId: "t1", title: "Verify UI", status: .running)
        store.syncEngineDidReceiveCollabRoomEvent(
            CollabRoomWsNotification(roomId: "room_live", event: .taskUpdated(roomId: "room_live", task: task, revision: 3, timestamp: 104))
        )
        XCTAssertEqual(store.collabRoomDetailsById["room_live"]?.tasks.count, 1)
        XCTAssertEqual(store.collabRoomDetailsById["room_live"]?.room.goal.revision, 3)

        store.syncEngineDidReceiveCollabRoomEvent(
            CollabRoomWsNotification(roomId: "room_live", event: .roomClosed(roomId: "room_live", status: .archived, reason: "done", timestamp: 105))
        )
        XCTAssertEqual(store.collabRoomDetailsById["room_live"]?.room.status, .archived)
        XCTAssertEqual(store.collabRooms.first?.room.status, .archived)
    }
}
