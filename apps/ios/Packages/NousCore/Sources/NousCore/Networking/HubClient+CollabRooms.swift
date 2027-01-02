import Foundation

// MARK: - Private Request Bodies

private struct CollabEmptyBody: Encodable, Sendable {}

private struct CollabArchiveRoomBody: Encodable, Sendable {
    let reason: String?
}

private struct CollabDispatchTasksBody: Encodable, Sendable {
    let taskIds: [String]?
}

private func isCollabNotFoundError(_ error: Error) -> Bool {
    if case HubTransportError.httpError(let status, _) = error, status == 404 {
        return true
    }
    return false
}

// MARK: - HubTransport REST Extensions (Unified CollabRooms)

public extension HubTransport {
    /// `GET /api/v1/rooms`
    func listRooms(
        status: String? = nil,
        kind: CollabRoomKind? = nil,
        workstreamId: String? = nil,
        projectId: String? = nil,
        parentSessionId: String? = nil,
        limit: Int? = 50
    ) async throws -> [CollabRoomSummary] {
        var queryItems: [URLQueryItem] = []
        if let status, !status.isEmpty {
            queryItems.append(URLQueryItem(name: "status", value: status))
        }
        if let kind {
            queryItems.append(URLQueryItem(name: "kind", value: kind.rawValue))
        }
        if let workstreamId, !workstreamId.isEmpty {
            queryItems.append(URLQueryItem(name: "workstreamId", value: workstreamId))
        }
        if let projectId, !projectId.isEmpty {
            queryItems.append(URLQueryItem(name: "projectId", value: projectId))
        }
        if let parentSessionId, !parentSessionId.isEmpty {
            queryItems.append(URLQueryItem(name: "parentSessionId", value: parentSessionId))
        }
        if let limit, limit > 0 {
            queryItems.append(URLQueryItem(name: "limit", value: "\(limit)"))
        }
        let path = SyncEngine.buildPath("/api/v1/rooms", queryItems: queryItems)
        let res = try await getJSON(path: path, as: CollabRoomsListResponse.self)
        return res.rooms
    }

    /// `POST /api/v1/rooms`
    func createRoom(_ input: CreateCollabRoomInput) async throws -> CreateCollabRoomResponse {
        try await requestJSON(
            method: "POST",
            path: "/api/v1/rooms",
            body: input,
            idempotencyKey: "ios_room_create_\(UUID().uuidString.lowercased())",
            as: CreateCollabRoomResponse.self
        )
    }

    /// `GET /api/v1/rooms/:id`
    func getRoom(
        roomId: String,
        viewerMemberId: String? = nil,
        includeUnrevealed: Bool? = nil
    ) async throws -> CollabRoomDetailResponse {
        let escaped = SyncEngine.escapePathSegment(roomId)
        var queryItems: [URLQueryItem] = []
        if let viewerMemberId, !viewerMemberId.isEmpty {
            queryItems.append(URLQueryItem(name: "viewerMemberId", value: viewerMemberId))
        }
        if let includeUnrevealed {
            queryItems.append(URLQueryItem(name: "includeUnrevealed", value: includeUnrevealed ? "1" : "0"))
        }
        let path = SyncEngine.buildPath("/api/v1/rooms/\(escaped)", queryItems: queryItems)
        return try await getJSON(path: path, as: CollabRoomDetailResponse.self)
    }

    /// `PATCH /api/v1/rooms/:id`
    func updateRoom(
        roomId: String,
        patch: UpdateCollabRoomInput
    ) async throws -> CollabRoomRecord {
        let escaped = SyncEngine.escapePathSegment(roomId)
        let res = try await requestJSON(
            method: "PATCH",
            path: "/api/v1/rooms/\(escaped)",
            body: patch,
            as: CollabRoomMutationResponse.self
        )
        return res.room
    }

    /// `POST /api/v1/rooms/:id/members`
    func addMember(
        roomId: String,
        member: AddCollabMemberInput
    ) async throws -> CollabMemberRecord {
        let escaped = SyncEngine.escapePathSegment(roomId)
        let res = try await requestJSON(
            method: "POST",
            path: "/api/v1/rooms/\(escaped)/members",
            body: member,
            idempotencyKey: "ios_room_add_mem_\(UUID().uuidString.lowercased())",
            as: CollabMemberMutationResponse.self
        )
        return res.member
    }

    /// `DELETE /api/v1/rooms/:id/members/:memberId`
    func removeMember(
        roomId: String,
        memberId: String,
        reason: String? = nil
    ) async throws -> RemoveCollabMemberResponse {
        let escapedRoom = SyncEngine.escapePathSegment(roomId)
        let escapedMember = SyncEngine.escapePathSegment(memberId)
        var queryItems: [URLQueryItem] = []
        if let reason = reason?.trimmingCharacters(in: .whitespacesAndNewlines), !reason.isEmpty {
            queryItems.append(URLQueryItem(name: "reason", value: reason))
        }
        let path = SyncEngine.buildPath("/api/v1/rooms/\(escapedRoom)/members/\(escapedMember)", queryItems: queryItems)
        let res = try await request(
            method: "DELETE",
            path: path,
            headers: [:],
            body: nil,
            timeoutSeconds: 15
        )
        if res.status == 401 {
            throw HubTransportError.unauthorized
        }
        guard (200..<300).contains(res.status) else {
            throw HubTransportError.httpError(status: res.status, body: res.text)
        }
        return try res.decode(RemoveCollabMemberResponse.self)
    }

    /// `GET /api/v1/rooms/:id/posts`
    func listPosts(
        roomId: String,
        channel: String? = nil,
        afterSeq: Int? = nil,
        limit: Int? = nil,
        includeUnrevealed: Bool? = nil,
        viewerMemberId: String? = nil
    ) async throws -> [CollabBoardPost] {
        let escaped = SyncEngine.escapePathSegment(roomId)
        var queryItems: [URLQueryItem] = []
        if let channel, !channel.isEmpty {
            queryItems.append(URLQueryItem(name: "channel", value: channel))
        }
        if let afterSeq, afterSeq >= 0 {
            queryItems.append(URLQueryItem(name: "afterSeq", value: "\(afterSeq)"))
        }
        if let limit, limit > 0 {
            queryItems.append(URLQueryItem(name: "limit", value: "\(limit)"))
        }
        if includeUnrevealed == true {
            queryItems.append(URLQueryItem(name: "includeUnrevealed", value: "1"))
        }
        if let viewerMemberId, !viewerMemberId.isEmpty {
            queryItems.append(URLQueryItem(name: "viewerMemberId", value: viewerMemberId))
        }
        let path = SyncEngine.buildPath("/api/v1/rooms/\(escaped)/posts", queryItems: queryItems)
        let res = try await getJSON(path: path, as: CollabPostsListResponse.self)
        return res.posts
    }

    /// `POST /api/v1/rooms/:id/posts`
    func postMessage(
        roomId: String,
        input: PostCollabBoardInput
    ) async throws -> PostCollabBoardResponse {
        let escaped = SyncEngine.escapePathSegment(roomId)
        return try await requestJSON(
            method: "POST",
            path: "/api/v1/rooms/\(escaped)/posts",
            body: input,
            idempotencyKey: "ios_room_post_\(UUID().uuidString.lowercased())",
            as: PostCollabBoardResponse.self
        )
    }

    /// `POST /api/v1/rooms/:id/council/advance`
    func advanceCouncil(
        roomId: String,
        input: AdvanceCouncilInput
    ) async throws -> AdvanceCouncilResponse {
        let escaped = SyncEngine.escapePathSegment(roomId)
        return try await requestJSON(
            method: "POST",
            path: "/api/v1/rooms/\(escaped)/council/advance",
            body: input,
            idempotencyKey: "ios_room_council_\(UUID().uuidString.lowercased())",
            as: AdvanceCouncilResponse.self
        )
    }

    /// `PATCH /api/v1/rooms/:id/goal`
    func updateGoal(
        roomId: String,
        input: UpdateCollabGoalInput
    ) async throws -> UpdateCollabGoalResponse {
        let escaped = SyncEngine.escapePathSegment(roomId)
        return try await requestJSON(
            method: "PATCH",
            path: "/api/v1/rooms/\(escaped)/goal",
            body: input,
            as: UpdateCollabGoalResponse.self
        )
    }

    /// `POST /api/v1/rooms/:id/tasks`
    func upsertTask(
        roomId: String,
        input: UpsertCollabTaskInput
    ) async throws -> UpsertCollabTaskResponse {
        let escaped = SyncEngine.escapePathSegment(roomId)
        return try await requestJSON(
            method: "POST",
            path: "/api/v1/rooms/\(escaped)/tasks",
            body: input,
            as: UpsertCollabTaskResponse.self
        )
    }

    /// `POST /api/v1/rooms/:id/tasks/dispatch`
    func dispatchTasks(
        roomId: String,
        taskIds: [String]? = nil
    ) async throws -> DispatchCollabTasksResponse {
        let escaped = SyncEngine.escapePathSegment(roomId)
        let cleaned = taskIds?.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        return try await requestJSON(
            method: "POST",
            path: "/api/v1/rooms/\(escaped)/tasks/dispatch",
            body: CollabDispatchTasksBody(taskIds: (cleaned?.isEmpty == false) ? cleaned : nil),
            idempotencyKey: "ios_room_dispatch_\(UUID().uuidString.lowercased())",
            as: DispatchCollabTasksResponse.self
        )
    }

    /// `POST /api/v1/rooms/:id/pause`
    func pauseRoom(roomId: String) async throws -> CollabRoomRecord {
        let escaped = SyncEngine.escapePathSegment(roomId)
        let res = try await requestJSON(
            method: "POST",
            path: "/api/v1/rooms/\(escaped)/pause",
            body: CollabEmptyBody(),
            as: CollabRoomMutationResponse.self
        )
        return res.room
    }

    /// `POST /api/v1/rooms/:id/resume`
    func resumeRoom(roomId: String) async throws -> CollabRoomRecord {
        let escaped = SyncEngine.escapePathSegment(roomId)
        let res = try await requestJSON(
            method: "POST",
            path: "/api/v1/rooms/\(escaped)/resume",
            body: CollabEmptyBody(),
            as: CollabRoomMutationResponse.self
        )
        return res.room
    }

    /// `POST /api/v1/rooms/:id/archive`
    func archiveRoom(roomId: String, reason: String? = nil) async throws -> CollabRoomRecord {
        let escaped = SyncEngine.escapePathSegment(roomId)
        let trimmed = reason?.trimmingCharacters(in: .whitespacesAndNewlines)
        let res = try await requestJSON(
            method: "POST",
            path: "/api/v1/rooms/\(escaped)/archive",
            body: CollabArchiveRoomBody(reason: (trimmed?.isEmpty == false) ? trimmed : nil),
            as: CollabRoomMutationResponse.self
        )
        return res.room
    }

    /// `POST /api/v1/sessions/:id/promote-to-room`
    func promoteSessionToRoom(
        sessionId: String,
        input: PromoteSessionToRoomInput = PromoteSessionToRoomInput()
    ) async throws -> PromoteSessionToRoomResponse {
        let escaped = SyncEngine.escapePathSegment(sessionId)
        return try await requestJSON(
            method: "POST",
            path: "/api/v1/sessions/\(escaped)/promote-to-room",
            body: input,
            idempotencyKey: "ios_promote_room_\(UUID().uuidString.lowercased())",
            as: PromoteSessionToRoomResponse.self
        )
    }

    /// `POST /api/v1/races/:id/promote-to-council`
    func promoteRaceToCouncil(
        raceId: String,
        input: PromoteRaceToCouncilInput = PromoteRaceToCouncilInput()
    ) async throws -> PromoteRaceToCouncilResponse {
        let escaped = SyncEngine.escapePathSegment(raceId)
        return try await requestJSON(
            method: "POST",
            path: "/api/v1/races/\(escaped)/promote-to-council",
            body: input,
            idempotencyKey: "ios_promote_council_\(UUID().uuidString.lowercased())",
            as: PromoteRaceToCouncilResponse.self
        )
    }
}

// MARK: - SyncEngine Shared-Transport Extensions

public extension SyncEngine {
    func listRooms(
        status: String? = nil,
        kind: CollabRoomKind? = nil,
        workstreamId: String? = nil,
        projectId: String? = nil,
        parentSessionId: String? = nil,
        limit: Int? = 50
    ) async throws -> [CollabRoomSummary] {
        try await withTransportRetry { transport in
            try await transport.listRooms(
                status: status,
                kind: kind,
                workstreamId: workstreamId,
                projectId: projectId,
                parentSessionId: parentSessionId,
                limit: limit
            )
        }
    }

    func createRoom(_ input: CreateCollabRoomInput) async throws -> CreateCollabRoomResponse {
        try await executeWithRevocationGuard { transport in
            try await transport.createRoom(input)
        }
    }

    func getRoom(
        roomId: String,
        viewerMemberId: String? = nil,
        includeUnrevealed: Bool? = nil
    ) async throws -> CollabRoomDetailResponse {
        try await withTransportRetry { transport in
            try await transport.getRoom(
                roomId: roomId,
                viewerMemberId: viewerMemberId,
                includeUnrevealed: includeUnrevealed
            )
        }
    }

    func updateRoom(
        roomId: String,
        patch: UpdateCollabRoomInput
    ) async throws -> CollabRoomRecord {
        try await executeWithRevocationGuard { transport in
            try await transport.updateRoom(roomId: roomId, patch: patch)
        }
    }

    func addMember(
        roomId: String,
        member: AddCollabMemberInput
    ) async throws -> CollabMemberRecord {
        try await executeWithRevocationGuard { transport in
            try await transport.addMember(roomId: roomId, member: member)
        }
    }

    func removeMember(
        roomId: String,
        memberId: String,
        reason: String? = nil
    ) async throws -> RemoveCollabMemberResponse {
        try await executeWithRevocationGuard { transport in
            try await transport.removeMember(roomId: roomId, memberId: memberId, reason: reason)
        }
    }

    func listPosts(
        roomId: String,
        channel: String? = nil,
        afterSeq: Int? = nil,
        limit: Int? = nil,
        includeUnrevealed: Bool? = nil,
        viewerMemberId: String? = nil
    ) async throws -> [CollabBoardPost] {
        try await withTransportRetry { transport in
            try await transport.listPosts(
                roomId: roomId,
                channel: channel,
                afterSeq: afterSeq,
                limit: limit,
                includeUnrevealed: includeUnrevealed,
                viewerMemberId: viewerMemberId
            )
        }
    }

    func postMessage(
        roomId: String,
        input: PostCollabBoardInput
    ) async throws -> PostCollabBoardResponse {
        try await executeWithRevocationGuard { transport in
            try await transport.postMessage(roomId: roomId, input: input)
        }
    }

    func advanceCouncil(
        roomId: String,
        input: AdvanceCouncilInput
    ) async throws -> AdvanceCouncilResponse {
        try await executeWithRevocationGuard { transport in
            try await transport.advanceCouncil(roomId: roomId, input: input)
        }
    }

    func updateGoal(
        roomId: String,
        input: UpdateCollabGoalInput
    ) async throws -> UpdateCollabGoalResponse {
        try await executeWithRevocationGuard { transport in
            try await transport.updateGoal(roomId: roomId, input: input)
        }
    }

    func upsertTask(
        roomId: String,
        input: UpsertCollabTaskInput
    ) async throws -> UpsertCollabTaskResponse {
        try await executeWithRevocationGuard { transport in
            try await transport.upsertTask(roomId: roomId, input: input)
        }
    }

    func dispatchTasks(
        roomId: String,
        taskIds: [String]? = nil
    ) async throws -> DispatchCollabTasksResponse {
        try await executeWithRevocationGuard { transport in
            try await transport.dispatchTasks(roomId: roomId, taskIds: taskIds)
        }
    }

    func pauseRoom(roomId: String) async throws -> CollabRoomRecord {
        try await executeWithRevocationGuard { transport in
            try await transport.pauseRoom(roomId: roomId)
        }
    }

    func resumeRoom(roomId: String) async throws -> CollabRoomRecord {
        try await executeWithRevocationGuard { transport in
            try await transport.resumeRoom(roomId: roomId)
        }
    }

    func archiveRoom(roomId: String, reason: String? = nil) async throws -> CollabRoomRecord {
        try await executeWithRevocationGuard { transport in
            try await transport.archiveRoom(roomId: roomId, reason: reason)
        }
    }

    func promoteSessionToRoom(
        sessionId: String,
        input: PromoteSessionToRoomInput = PromoteSessionToRoomInput()
    ) async throws -> PromoteSessionToRoomResponse {
        try await executeWithRevocationGuard { transport in
            try await transport.promoteSessionToRoom(sessionId: sessionId, input: input)
        }
    }

    func promoteRaceToCouncil(
        raceId: String,
        input: PromoteRaceToCouncilInput = PromoteRaceToCouncilInput()
    ) async throws -> PromoteRaceToCouncilResponse {
        try await executeWithRevocationGuard { transport in
            try await transport.promoteRaceToCouncil(raceId: raceId, input: input)
        }
    }
}

// MARK: - MultiHubStore Unified CollabRooms State & Live Reducer Extensions

public extension MultiHubStore {
    internal func resetCollabRoomsState() {
        collabRooms = []
        collabRoomDetailsById = [:]
        selectedCollabRoomId = nil
        collabRoomsUnsupportedByHub = false
    }

    /// Hydrates active CollabRooms during connect / pull-to-refresh, degrading cleanly on 404 for older Hubs.
    func refreshCollabRoomsAuxiliary() async {
        #if DEBUG
        guard !isShowcaseMode else { return }
        #endif
        guard let engine = currentActiveEngine else { return }
        do {
            let list = try await engine.listRooms(status: "all", limit: 60)
            self.collabRooms = list.sorted { $0.room.updatedAt > $1.room.updatedAt }
            self.collabRoomsUnsupportedByHub = false
        } catch {
            if isCollabNotFoundError(error) {
                self.collabRooms = []
                self.collabRoomsUnsupportedByHub = true
            }
        }
    }

    @discardableResult
    func fetchCollabRooms(
        status: String? = "all",
        kind: CollabRoomKind? = nil,
        limit: Int? = 60
    ) async -> [CollabRoomSummary] {
        #if DEBUG
        if isShowcaseMode {
            return collabRooms
        }
        #endif
        guard let engine = currentActiveEngine else { return collabRooms }
        do {
            let list = try await engine.listRooms(status: status, kind: kind, limit: limit)
            self.collabRooms = list.sorted { $0.room.updatedAt > $1.room.updatedAt }
            self.collabRoomsUnsupportedByHub = false
            return self.collabRooms
        } catch {
            if isCollabNotFoundError(error) {
                self.collabRoomsUnsupportedByHub = true
            } else {
                setLastErrorMessage(error.localizedDescription)
            }
            return collabRooms
        }
    }

    @discardableResult
    func fetchCollabRoomDetail(
        roomId: String,
        includeUnrevealed: Bool? = true
    ) async -> CollabRoomDetailResponse? {
        #if DEBUG
        if isShowcaseMode {
            return collabRoomDetailsById[roomId]
        }
        #endif
        guard let engine = currentActiveEngine else {
            return collabRoomDetailsById[roomId]
        }
        do {
            let detail = try await engine.getRoom(roomId: roomId, includeUnrevealed: includeUnrevealed)
            collabRoomDetailsById[roomId] = detail
            upsertCollabRoomSummary(from: detail)
            setLastErrorMessage(nil)
            return detail
        } catch {
            if !isCollabNotFoundError(error) {
                setLastErrorMessage(error.localizedDescription)
            }
            return collabRoomDetailsById[roomId]
        }
    }

    @discardableResult
    func createCollabRoom(_ input: CreateCollabRoomInput) async -> CreateCollabRoomResponse? {
        guard let engine = currentActiveEngine else {
            setLastErrorMessage("Hub is offline")
            return nil
        }
        do {
            let res = try await engine.createRoom(input)
            let detail = CollabRoomDetailResponse(
                room: res.room,
                members: res.members,
                posts: [],
                tasks: res.room.goal.tasks,
                usageTotals: CollabRoomUsageTotals()
            )
            collabRoomDetailsById[res.room.id] = detail
            upsertCollabRoomSummary(from: detail)
            setLastErrorMessage(nil)
            return res
        } catch {
            setLastErrorMessage(error.localizedDescription)
            return nil
        }
    }

    @discardableResult
    func updateCollabRoom(roomId: String, patch: UpdateCollabRoomInput) async -> CollabRoomRecord? {
        guard let engine = currentActiveEngine else {
            setLastErrorMessage("Hub is offline")
            return nil
        }
        do {
            let updated = try await engine.updateRoom(roomId: roomId, patch: patch)
            applyUpdatedRoomRecord(updated)
            setLastErrorMessage(nil)
            return updated
        } catch {
            setLastErrorMessage(error.localizedDescription)
            return nil
        }
    }

    @discardableResult
    func addCollabRoomMember(roomId: String, member: AddCollabMemberInput) async -> CollabMemberRecord? {
        guard let engine = currentActiveEngine else {
            setLastErrorMessage("Hub is offline")
            return nil
        }
        do {
            let added = try await engine.addMember(roomId: roomId, member: member)
            applyMemberUpsert(added)
            setLastErrorMessage(nil)
            return added
        } catch {
            setLastErrorMessage(error.localizedDescription)
            return nil
        }
    }

    @discardableResult
    func removeCollabRoomMember(roomId: String, memberId: String, reason: String? = nil) async -> Bool {
        guard let engine = currentActiveEngine else {
            setLastErrorMessage("Hub is offline")
            return false
        }
        do {
            _ = try await engine.removeMember(roomId: roomId, memberId: memberId, reason: reason)
            applyMemberRemoved(roomId: roomId, memberId: memberId)
            setLastErrorMessage(nil)
            return true
        } catch {
            setLastErrorMessage(error.localizedDescription)
            return false
        }
    }

    @discardableResult
    func postCollabRoomMessage(
        roomId: String,
        content: String,
        channel: String = "main",
        kind: CollabBoardPostKind = .chat,
        mentions: [String]? = nil
    ) async -> PostCollabBoardResponse? {
        let trimmed = content.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        guard let engine = currentActiveEngine else {
            setLastErrorMessage("Hub is offline")
            return nil
        }
        do {
            let res = try await engine.postMessage(
                roomId: roomId,
                input: PostCollabBoardInput(
                    channel: channel,
                    kind: kind,
                    content: trimmed,
                    mentions: mentions
                )
            )
            applyUpdatedRoomRecord(res.room)
            if let post = res.post {
                applyBoardPost(post)
            }
            setLastErrorMessage(nil)
            return res
        } catch {
            setLastErrorMessage(error.localizedDescription)
            return nil
        }
    }

    @discardableResult
    func advanceCollabCouncil(roomId: String, input: AdvanceCouncilInput) async -> AdvanceCouncilResponse? {
        guard let engine = currentActiveEngine else {
            setLastErrorMessage("Hub is offline")
            return nil
        }
        do {
            let res = try await engine.advanceCouncil(roomId: roomId, input: input)
            applyUpdatedRoomRecord(res.room)
            if let revealedSeqs = res.revealedSeqs, !revealedSeqs.isEmpty {
                applyCouncilRevealed(roomId: roomId, revealedSeqs: revealedSeqs, stage: res.councilStage)
            }
            setLastErrorMessage(nil)
            return res
        } catch {
            setLastErrorMessage(error.localizedDescription)
            return nil
        }
    }

    @discardableResult
    func updateCollabRoomGoal(roomId: String, input: UpdateCollabGoalInput) async -> UpdateCollabGoalResponse? {
        guard let engine = currentActiveEngine else {
            setLastErrorMessage("Hub is offline")
            return nil
        }
        do {
            let res = try await engine.updateGoal(roomId: roomId, input: input)
            applyUpdatedRoomRecord(res.room)
            applyGoalUpdated(roomId: roomId, goal: res.goal)
            setLastErrorMessage(nil)
            return res
        } catch {
            setLastErrorMessage(error.localizedDescription)
            return nil
        }
    }

    @discardableResult
    func upsertCollabRoomTask(roomId: String, input: UpsertCollabTaskInput) async -> UpsertCollabTaskResponse? {
        guard let engine = currentActiveEngine else {
            setLastErrorMessage("Hub is offline")
            return nil
        }
        do {
            let res = try await engine.upsertTask(roomId: roomId, input: input)
            applyUpdatedRoomRecord(res.room)
            applyTaskUpdated(roomId: roomId, task: res.task, revision: res.room.goal.revision)
            setLastErrorMessage(nil)
            return res
        } catch {
            setLastErrorMessage(error.localizedDescription)
            return nil
        }
    }

    @discardableResult
    func dispatchCollabRoomTasks(roomId: String, taskIds: [String]? = nil) async -> DispatchCollabTasksResponse? {
        guard let engine = currentActiveEngine else {
            setLastErrorMessage("Hub is offline")
            return nil
        }
        do {
            let res = try await engine.dispatchTasks(roomId: roomId, taskIds: taskIds)
            applyUpdatedRoomRecord(res.room)
            setLastErrorMessage(nil)
            return res
        } catch {
            setLastErrorMessage(error.localizedDescription)
            return nil
        }
    }

    @discardableResult
    func pauseCollabRoom(roomId: String) async -> CollabRoomRecord? {
        guard let engine = currentActiveEngine else {
            setLastErrorMessage("Hub is offline")
            return nil
        }
        do {
            let room = try await engine.pauseRoom(roomId: roomId)
            applyUpdatedRoomRecord(room)
            setLastErrorMessage(nil)
            return room
        } catch {
            setLastErrorMessage(error.localizedDescription)
            return nil
        }
    }

    @discardableResult
    func resumeCollabRoom(roomId: String) async -> CollabRoomRecord? {
        guard let engine = currentActiveEngine else {
            setLastErrorMessage("Hub is offline")
            return nil
        }
        do {
            let room = try await engine.resumeRoom(roomId: roomId)
            applyUpdatedRoomRecord(room)
            setLastErrorMessage(nil)
            return room
        } catch {
            setLastErrorMessage(error.localizedDescription)
            return nil
        }
    }

    @discardableResult
    func archiveCollabRoom(roomId: String, reason: String? = nil) async -> CollabRoomRecord? {
        guard let engine = currentActiveEngine else {
            setLastErrorMessage("Hub is offline")
            return nil
        }
        do {
            let room = try await engine.archiveRoom(roomId: roomId, reason: reason)
            applyUpdatedRoomRecord(room)
            setLastErrorMessage(nil)
            return room
        } catch {
            setLastErrorMessage(error.localizedDescription)
            return nil
        }
    }

    @discardableResult
    func promoteSessionToCollabRoom(
        sessionId: String,
        input: PromoteSessionToRoomInput = PromoteSessionToRoomInput()
    ) async -> PromoteSessionToRoomResponse? {
        guard let engine = currentActiveEngine else {
            setLastErrorMessage("Hub is offline")
            return nil
        }
        do {
            let res = try await engine.promoteSessionToRoom(sessionId: sessionId, input: input)
            let detail = CollabRoomDetailResponse(
                room: res.room,
                members: res.members,
                posts: [res.briefPost],
                tasks: res.room.goal.tasks,
                usageTotals: CollabRoomUsageTotals()
            )
            collabRoomDetailsById[res.room.id] = detail
            upsertCollabRoomSummary(from: detail)
            setLastErrorMessage(nil)
            return res
        } catch {
            setLastErrorMessage(error.localizedDescription)
            return nil
        }
    }

    @discardableResult
    func promoteRaceToCollabCouncil(
        raceId: String,
        input: PromoteRaceToCouncilInput = PromoteRaceToCouncilInput()
    ) async -> PromoteRaceToCouncilResponse? {
        guard let engine = currentActiveEngine else {
            setLastErrorMessage("Hub is offline")
            return nil
        }
        do {
            let res = try await engine.promoteRaceToCouncil(raceId: raceId, input: input)
            let detail = CollabRoomDetailResponse(
                room: res.room,
                members: res.members,
                posts: res.seededPosts,
                tasks: res.room.goal.tasks,
                usageTotals: CollabRoomUsageTotals()
            )
            collabRoomDetailsById[res.room.id] = detail
            upsertCollabRoomSummary(from: detail)
            setLastErrorMessage(nil)
            return res
        } catch {
            setLastErrorMessage(error.localizedDescription)
            return nil
        }
    }

    /// Selects a CollabRoom and clears mutually exclusive detail selections (1v1 session / workstream / plugin).
    func openCollabRoom(_ roomId: String) {
        selectedSessionId = nil
        selectedWorkstreamId = nil
        selectedPluginTarget = nil
        selectedCollabRoomId = roomId
    }

    /// Fetches private lane session events for read-only inspection without mutating `activeSessionEvents`.
    func fetchCollabPrivateLaneEvents(sessionId: String, tail: Int = 80) async throws -> [SessionEvent] {
        #if DEBUG
        if isShowcaseMode {
            return []
        }
        #endif
        guard let engine = currentActiveEngine else {
            throw HubTransportError.disconnected("Hub is offline")
        }
        let res = try await engine.fetchSessionEvents(
            sessionId: sessionId,
            tail: tail,
            turnsLimit: 12
        )
        return res.events
    }

    // MARK: - Live WebSocket `collab_room_event` Reducer

    func handleCollabRoomWsNotification(_ notification: CollabRoomWsNotification) {
        switch notification.event {
        case .roomState(let room, let members, _):
            if var detail = collabRoomDetailsById[room.id] {
                detail.room = room
                if let members {
                    detail.members = members
                }
                detail.tasks = room.goal.tasks
                collabRoomDetailsById[room.id] = detail
                upsertCollabRoomSummary(from: detail)
            } else if let members {
                let detail = CollabRoomDetailResponse(
                    room: room,
                    members: members,
                    posts: [],
                    tasks: room.goal.tasks,
                    usageTotals: Self.computeCollabUsageTotals(members)
                )
                collabRoomDetailsById[room.id] = detail
                upsertCollabRoomSummary(from: detail)
            } else {
                applyUpdatedRoomRecord(room)
            }

        case .memberUpsert(let member, _):
            applyMemberUpsert(member)

        case .memberRemoved(let roomId, let memberId, _, _, _):
            applyMemberRemoved(roomId: roomId, memberId: memberId)

        case .boardPost(let post, _):
            applyBoardPost(post)

        case .councilRevealed(let roomId, _, let revealedSeqs, let stage, _):
            applyCouncilRevealed(roomId: roomId, revealedSeqs: revealedSeqs, stage: stage)

        case .goalUpdated(let roomId, let goal, _):
            applyGoalUpdated(roomId: roomId, goal: goal)

        case .taskUpdated(let roomId, let task, let revision, _):
            applyTaskUpdated(roomId: roomId, task: task, revision: revision)

        case .stallNudge:
            // Watchdog also broadcasts the corresponding `stall_nudge` `board_post`; no duplicate mutation needed.
            break

        case .roomClosed(let roomId, let status, _, let ts):
            if var detail = collabRoomDetailsById[roomId] {
                detail.room = detail.room.withStatus(status, updatedAt: ts ?? notification.createdAt)
                collabRoomDetailsById[roomId] = detail
                upsertCollabRoomSummary(from: detail)
            } else if let idx = collabRooms.firstIndex(where: { $0.id == roomId }) {
                let existing = collabRooms[idx]
                let updatedRoom = existing.room.withStatus(status, updatedAt: ts ?? notification.createdAt)
                collabRooms[idx] = CollabRoomSummary(
                    room: updatedRoom,
                    memberCount: existing.memberCount,
                    postCount: existing.postCount,
                    openTaskCount: existing.openTaskCount
                )
            }

        case .unknown:
            break
        }
    }

    // MARK: - Internal State Reducers

    private func applyUpdatedRoomRecord(_ room: CollabRoomRecord) {
        if var detail = collabRoomDetailsById[room.id] {
            detail.room = room
            detail.tasks = room.goal.tasks
            collabRoomDetailsById[room.id] = detail
            upsertCollabRoomSummary(from: detail)
        } else {
            let existing = collabRooms.first(where: { $0.id == room.id })
            let openTasks = room.goal.tasks.filter { $0.status != .done && $0.status != .cancelled }.count
            let summary = CollabRoomSummary(
                room: room,
                memberCount: existing?.memberCount ?? 0,
                postCount: existing?.postCount ?? max(0, room.nextSeq - 1),
                openTaskCount: openTasks
            )
            upsertCollabRoomSummary(summary)
        }
    }

    private func applyMemberUpsert(_ member: CollabMemberRecord) {
        let roomId = member.roomId
        if var detail = collabRoomDetailsById[roomId] {
            if let idx = detail.members.firstIndex(where: { $0.memberId == member.memberId }) {
                detail.members[idx] = member
            } else {
                detail.members.append(member)
            }
            detail.usageTotals = Self.computeCollabUsageTotals(detail.members)
            collabRoomDetailsById[roomId] = detail
            upsertCollabRoomSummary(from: detail)
        } else if let idx = collabRooms.firstIndex(where: { $0.id == roomId }) {
            let existing = collabRooms[idx]
            collabRooms[idx] = CollabRoomSummary(
                room: existing.room,
                memberCount: max(existing.memberCount, 1),
                postCount: existing.postCount,
                openTaskCount: existing.openTaskCount
            )
        }
    }

    private func applyMemberRemoved(roomId: String, memberId: String) {
        if var detail = collabRoomDetailsById[roomId] {
            detail.members.removeAll(where: { $0.memberId == memberId })
            detail.usageTotals = Self.computeCollabUsageTotals(detail.members)
            collabRoomDetailsById[roomId] = detail
            upsertCollabRoomSummary(from: detail)
        } else if let idx = collabRooms.firstIndex(where: { $0.id == roomId }) {
            let existing = collabRooms[idx]
            collabRooms[idx] = CollabRoomSummary(
                room: existing.room,
                memberCount: max(0, existing.memberCount - 1),
                postCount: existing.postCount,
                openTaskCount: existing.openTaskCount
            )
        }
    }

    private func applyBoardPost(_ post: CollabBoardPost) {
        let roomId = post.roomId
        if var detail = collabRoomDetailsById[roomId] {
            if let idx = detail.posts.firstIndex(where: { $0.seq == post.seq }) {
                detail.posts[idx] = post
            } else {
                detail.posts.append(post)
                detail.posts.sort { $0.seq < $1.seq }
            }
            collabRoomDetailsById[roomId] = detail
            upsertCollabRoomSummary(from: detail)
        } else if let idx = collabRooms.firstIndex(where: { $0.id == roomId }) {
            let existing = collabRooms[idx]
            collabRooms[idx] = CollabRoomSummary(
                room: existing.room,
                memberCount: existing.memberCount,
                postCount: max(existing.postCount + 1, post.seq),
                openTaskCount: existing.openTaskCount
            )
        }
    }

    private func applyCouncilRevealed(roomId: String, revealedSeqs: [Int], stage: CollabCouncilStage) {
        let seqSet = Set(revealedSeqs)
        if var detail = collabRoomDetailsById[roomId] {
            detail.room = detail.room.withCouncilStage(stage)
            detail.posts = detail.posts.map { post in
                seqSet.contains(post.seq) ? post.withRevealed(true) : post
            }
            collabRoomDetailsById[roomId] = detail
            upsertCollabRoomSummary(from: detail)
        } else if let idx = collabRooms.firstIndex(where: { $0.id == roomId }) {
            let existing = collabRooms[idx]
            collabRooms[idx] = CollabRoomSummary(
                room: existing.room.withCouncilStage(stage),
                memberCount: existing.memberCount,
                postCount: existing.postCount,
                openTaskCount: existing.openTaskCount
            )
        }
    }

    private func applyGoalUpdated(roomId: String, goal: CollabGoalBlackboard) {
        if var detail = collabRoomDetailsById[roomId] {
            detail.room = detail.room.withGoal(goal)
            detail.tasks = goal.tasks
            collabRoomDetailsById[roomId] = detail
            upsertCollabRoomSummary(from: detail)
        } else if let idx = collabRooms.firstIndex(where: { $0.id == roomId }) {
            let existing = collabRooms[idx]
            let openTasks = goal.tasks.filter { $0.status != .done && $0.status != .cancelled }.count
            collabRooms[idx] = CollabRoomSummary(
                room: existing.room.withGoal(goal),
                memberCount: existing.memberCount,
                postCount: existing.postCount,
                openTaskCount: openTasks
            )
        }
    }

    private func applyTaskUpdated(roomId: String, task: CollabTaskNode, revision: Int) {
        if var detail = collabRoomDetailsById[roomId] {
            let nextGoal = detail.room.goal.withUpdatedTask(task, revision: revision)
            detail.room = detail.room.withGoal(nextGoal)
            detail.tasks = nextGoal.tasks
            collabRoomDetailsById[roomId] = detail
            upsertCollabRoomSummary(from: detail)
        } else if let idx = collabRooms.firstIndex(where: { $0.id == roomId }) {
            let existing = collabRooms[idx]
            let nextGoal = existing.room.goal.withUpdatedTask(task, revision: revision)
            let openTasks = nextGoal.tasks.filter { $0.status != .done && $0.status != .cancelled }.count
            collabRooms[idx] = CollabRoomSummary(
                room: existing.room.withGoal(nextGoal),
                memberCount: existing.memberCount,
                postCount: existing.postCount,
                openTaskCount: openTasks
            )
        }
    }

    private func upsertCollabRoomSummary(from detail: CollabRoomDetailResponse) {
        let activeMembers = detail.members.filter { $0.state != .killed }.count
        let openTasks = detail.tasks.filter { $0.status != .done && $0.status != .cancelled }.count
        let summary = CollabRoomSummary(
            room: detail.room,
            memberCount: activeMembers,
            postCount: detail.posts.count,
            openTaskCount: openTasks
        )
        upsertCollabRoomSummary(summary)
    }

    private func upsertCollabRoomSummary(_ summary: CollabRoomSummary) {
        if let idx = collabRooms.firstIndex(where: { $0.id == summary.id }) {
            collabRooms[idx] = summary
        } else {
            collabRooms.insert(summary, at: 0)
        }
        collabRooms.sort { $0.room.updatedAt > $1.room.updatedAt }
    }

    private static func computeCollabUsageTotals(_ members: [CollabMemberRecord]) -> CollabRoomUsageTotals {
        var inp = 0
        var cached = 0
        var out = 0
        var cost = 0.0
        for m in members {
            guard let u = m.usage else { continue }
            inp += u.inputTokens
            cached += u.cachedTokens
            out += u.outputTokens
            cost += u.costUsd
        }
        return CollabRoomUsageTotals(
            inputTokens: inp,
            cachedTokens: cached,
            outputTokens: out,
            totalTokens: inp + out,
            costUsd: cost
        )
    }
}
