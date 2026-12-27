import Foundation
import XCTest
@testable import NousCore

final class StorageAndCacheTests: XCTestCase {
    private func makeTempDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("nous-ios-cache-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock {
            try? FileManager.default.removeItem(at: dir)
        }
        return dir
    }

    private func makeSession(id: String, title: String, updatedAt: Int64) -> SessionSummary {
        SessionSummary(
            id: id,
            botId: "bot_1",
            nodeId: "node_1",
            parentSessionId: nil,
            rootSessionId: id,
            edgeKind: "root",
            logicalLaneId: id,
            delegationDepth: 0,
            title: title,
            projectId: nil,
            workstreamId: nil,
            worktreePath: nil,
            branchName: nil,
            provider: "codex-acp",
            model: "gpt-5.4",
            effort: "high",
            contextWindowTokens: 200_000,
            lastTurnInputTokens: 100,
            lastTurnContextTokens: 100,
            peakContextTokens: 100,
            generation: 1,
            status: "idle",
            derivedState: .idle,
            pendingWakeupsCount: 0,
            nextWakeupAt: nil,
            activeDelegationsCount: 0,
            pendingAttentionCount: 0,
            turnCount: 1,
            stepCount: 2,
            totalInputTokens: 100,
            totalCachedTokens: 0,
            totalOutputTokens: 50,
            rolledOverTo: nil,
            latestPlan: nil,
            archived: false,
            pinned: false,
            firstUserPreview: title,
            lastMessagePreview: "Reply for \(title)",
            activeTurnStartedAt: nil,
            createdAt: updatedAt - 1000,
            updatedAt: updatedAt
        )
    }

    func testEncryptedSqliteBackupExclusionEncryptionAtRestCapsTtlAndSelfDestruct() async throws {
        let tmpDir = try makeTempDir()
        let backing = InMemoryKeychainBacking()
        let keychain = KeychainStore(backing: backing)
        let store = EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain)
        let hubId = "hub_test_sec"

        // Save secrets into Keychain
        let identity = NousIdentity()
        try keychain.saveIdentity(identity, hubId: hubId)
        try keychain.saveDeviceToken("nous_dev_secret_token_xyz", hubId: hubId)

        let baseNow: Int64 = 1_700_000_000_000

        // 1. Save 45 sessions -> MUST cap at 30 most recent & encrypt at rest
        let secretMarker = "TOP_SECRET_CONVERSATION_CANARY_987654"
        let sessions = (1...45).map { idx in
            makeSession(
                id: "sess_\(idx)",
                title: idx == 45 ? secretMarker : "Session \(idx)",
                updatedAt: baseNow + Int64(idx * 1000)
            )
        }
        let snapshot = CachedHubSnapshot(
            latestSyncSeq: 42,
            bots: [BotSummary(id: "bot_1", name: "Builder", slug: "builder")],
            nodes: [],
            projects: [ProjectSummary(id: "proj_1", name: "Nous")],
            sessions: sessions,
            inbox: .empty,
            savedAtMs: baseNow
        )

        try await store.saveSnapshot(snapshot, hubId: hubId, policy: .ephemeralEncrypted, nowMs: baseNow)

        // Verify SQLite file exists & is excluded from iCloud/iTunes backup
        let dbUrl = store.databaseURL(for: hubId)
        XCTAssertTrue(FileManager.default.fileExists(atPath: dbUrl.path))
        let resourceValues = try dbUrl.resourceValues(forKeys: [.isExcludedFromBackupKey])
        XCTAssertEqual(resourceValues.isExcludedFromBackup, true, "SQLite DB MUST have isExcludedFromBackup == true")

        // Verify AES-256-GCM at rest: plaintext canary MUST NOT appear anywhere in DB or WAL bytes
        for suffix in ["", "-wal", "-shm"] {
            let candidate = URL(fileURLWithPath: dbUrl.path + suffix)
            if let rawBytes = try? Data(contentsOf: candidate) {
                let rawLatin1 = String(data: rawBytes, encoding: .isoLatin1) ?? ""
                XCTAssertFalse(rawLatin1.contains(secretMarker), "Plaintext secret leaked into \(candidate.lastPathComponent)")
                XCTAssertFalse(rawLatin1.contains("Builder"), "Plaintext bot name leaked into \(candidate.lastPathComponent)")
            }
        }

        // Clear RAM cache and reload from encrypted SQLite -> verify 30-session cap
        await store.clearMemoryCache(hubId: hubId)
        let loadedOpt = try await store.loadSnapshot(hubId: hubId, policy: .ephemeralEncrypted, ttlDays: 7, nowMs: baseNow + 5_000)
        let loaded = try XCTUnwrap(loadedOpt)
        XCTAssertEqual(loaded.latestSyncSeq, 42)
        XCTAssertEqual(loaded.sessions.count, 30)
        XCTAssertEqual(loaded.sessions.first?.id, "sess_45")
        XCTAssertEqual(loaded.sessions.last?.id, "sess_16")

        // 2. Save 150 events across 5 sessions -> MUST retain only 3 most recently opened sessions x last 100 events
        for sIdx in 1...5 {
            let events = (1...150).map { seq in
                SessionEvent(
                    seq: seq,
                    eventId: "ev_\(sIdx)_\(seq)",
                    sessionId: "sess_\(sIdx)",
                    turnIndex: 1,
                    generation: 1,
                    kind: "assistant_final",
                    payload: .object(["finalText": .string("EVENT_CANARY_\(sIdx)_\(seq)")]),
                    createdAt: baseNow + Int64(seq)
                )
            }
            try await store.saveSessionEvents(
                events,
                sessionId: "sess_\(sIdx)",
                hubId: hubId,
                policy: .ephemeralEncrypted,
                openedAtMs: baseNow + Int64(sIdx * 10_000)
            )
        }

        let retainedIds = try await store.listCachedEventSessionIds(hubId: hubId, policy: .ephemeralEncrypted)
        XCTAssertEqual(retainedIds, ["sess_5", "sess_4", "sess_3"])

        await store.clearMemoryCache(hubId: hubId)
        let loadedEvents = try await store.loadSessionEvents(sessionId: "sess_5", hubId: hubId, policy: .ephemeralEncrypted, ttlDays: 7, nowMs: baseNow + 100_000)
        XCTAssertEqual(loadedEvents.count, 100)
        XCTAssertEqual(loadedEvents.first?.seq, 51)
        XCTAssertEqual(loadedEvents.last?.seq, 150)

        let evictedEvents = try await store.loadSessionEvents(sessionId: "sess_1", hubId: hubId, policy: .ephemeralEncrypted, ttlDays: 7, nowMs: baseNow + 100_000)
        XCTAssertTrue(evictedEvents.isEmpty)

        // 3. TTL auto-purge after 8 days (ttlDays = 7)
        let eightDaysLater = baseNow + Int64(8) * 86_400_000
        await store.clearMemoryCache(hubId: hubId)
        let expiredSnapshot = try await store.loadSnapshot(hubId: hubId, policy: .ephemeralEncrypted, ttlDays: 7, nowMs: eightDaysLater)
        XCTAssertNil(expiredSnapshot)

        // 4. Self-destruct on 401/4001 wipes DB files AND Keychain secrets
        try await store.saveSnapshot(snapshot, hubId: hubId, policy: .ephemeralEncrypted, nowMs: baseNow)
        XCTAssertTrue(FileManager.default.fileExists(atPath: dbUrl.path))

        try await store.selfDestruct(hubId: hubId)
        XCTAssertFalse(FileManager.default.fileExists(atPath: dbUrl.path))
        XCTAssertNil(try keychain.loadDeviceToken(hubId: hubId))
        XCTAssertNil(try keychain.loadIdentity(hubId: hubId))
        XCTAssertNil(try keychain.loadCacheKey(hubId: hubId))
    }

    func testMemoryOnlyPolicyWritesZeroDiskFiles() async throws {
        let tmpDir = try makeTempDir()
        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let store = EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain)
        let hubId = "hub_mem_only"

        let snapshot = CachedHubSnapshot(
            latestSyncSeq: 7,
            bots: [BotSummary(id: "bot_m", name: "MemBot", slug: "membot")],
            sessions: [makeSession(id: "s1", title: "RAM Only", updatedAt: 1_700_000_000_000)]
        )
        try await store.saveSnapshot(snapshot, hubId: hubId, policy: .memoryOnly)
        try await store.saveSessionEvents(
            [SessionEvent(seq: 1, sessionId: "s1", turnIndex: 1, generation: 1, kind: "user_msg", payload: .object(["text": .string("hi")]), createdAt: 1)],
            sessionId: "s1",
            hubId: hubId,
            policy: .memoryOnly
        )

        let dbUrl = store.databaseURL(for: hubId)
        XCTAssertFalse(FileManager.default.fileExists(atPath: dbUrl.path), "memoryOnly policy MUST NOT write any SQLite file to disk")

        let loaded = try await store.loadSnapshot(hubId: hubId, policy: .memoryOnly)
        XCTAssertEqual(loaded?.latestSyncSeq, 7)

        await store.clearMemoryCache(hubId: hubId)
        let afterClear = try await store.loadSnapshot(hubId: hubId, policy: .memoryOnly)
        XCTAssertNil(afterClear)
    }
}
