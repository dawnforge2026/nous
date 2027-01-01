import CryptoKit
import Foundation
import SQLite3

private let SQLITE_TRANSIENT = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

public struct CachedHubSnapshot: Codable, Sendable, Equatable {
    public var latestSyncSeq: Int
    public var bots: [BotSummary]
    public var nodes: [NodeSummary]
    public var projects: [ProjectSummary]
    public var workstreams: [WorkstreamSummary]
    public var sessions: [SessionSummary]
    public var inbox: InboxPayload
    public var savedAtMs: Int64
    /// True when the persisted snapshot was truncated by `EncryptedCacheStore.maxCachedSessions` (30),
    /// signaling `SyncEngine.start()` to perform a full online bootstrap hydration after 0ms cache render.
    public var isSessionListCapped: Bool

    public init(
        latestSyncSeq: Int = 0,
        bots: [BotSummary] = [],
        nodes: [NodeSummary] = [],
        projects: [ProjectSummary] = [],
        workstreams: [WorkstreamSummary] = [],
        sessions: [SessionSummary] = [],
        inbox: InboxPayload = .empty,
        savedAtMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
        isSessionListCapped: Bool = false
    ) {
        self.latestSyncSeq = latestSyncSeq
        self.bots = bots
        self.nodes = nodes
        self.projects = projects
        self.workstreams = workstreams
        self.sessions = sessions
        self.inbox = inbox
        self.savedAtMs = savedAtMs
        self.isSessionListCapped = isSessionListCapped
    }

    enum CodingKeys: String, CodingKey {
        case latestSyncSeq, bots, nodes, projects, workstreams, sessions, inbox, savedAtMs, isSessionListCapped
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        latestSyncSeq = try c.decodeIfPresent(Int.self, forKey: .latestSyncSeq) ?? 0
        bots = try c.decodeIfPresent([BotSummary].self, forKey: .bots) ?? []
        nodes = try c.decodeIfPresent([NodeSummary].self, forKey: .nodes) ?? []
        projects = try c.decodeIfPresent([ProjectSummary].self, forKey: .projects) ?? []
        workstreams = try c.decodeIfPresent([WorkstreamSummary].self, forKey: .workstreams) ?? []
        sessions = try c.decodeIfPresent([SessionSummary].self, forKey: .sessions) ?? []
        inbox = try c.decodeIfPresent(InboxPayload.self, forKey: .inbox) ?? .empty
        savedAtMs = try c.decodeIfPresent(Int64.self, forKey: .savedAtMs) ?? 0
        isSessionListCapped = try c.decodeIfPresent(Bool.self, forKey: .isSessionListCapped) ?? false
    }
}

public enum EncryptedCacheError: Error, Sendable, LocalizedError {
    case sqliteOpenFailed(String)
    case sqliteExecFailed(String)
    case encryptionFailed
    case decryptionFailed

    public var errorDescription: String? {
        switch self {
        case .sqliteOpenFailed(let m): return "SQLite open failed: \(m)"
        case .sqliteExecFailed(let m): return "SQLite execution failed: \(m)"
        case .encryptionFailed: return "Failed to encrypt cache record"
        case .decryptionFailed: return "Failed to decrypt cache record"
        }
    }
}

/// Per-Hub encrypted SQLite cache with strict security & retention invariants:
/// - Default `ephemeralEncrypted`: stores AES-256-GCM encrypted payloads under
///   `Application Support/Nous/hubs/<hubId>.sqlite` with `isExcludedFromBackup = true`
///   and `FileProtectionType.complete` (on iOS).
/// - Bounded retention: max 30 recent sessions + last 100 events of the 3 most recently opened sessions + TTL auto-purge.
/// - `memoryOnly`: zero SQLite creation or disk writes for session/event content.
/// - `selfDestruct(hubId:)`: immediately wipes local SQLite files, memory cache, and Keychain credentials.
private final class SQLiteConnectionHandle: @unchecked Sendable {
    var db: OpaquePointer?

    init(_ db: OpaquePointer) {
        self.db = db
    }

    func close() {
        if let handle = db {
            db = nil
            sqlite3_close(handle)
        }
    }

    deinit {
        close()
    }
}

public actor EncryptedCacheStore {
    public static let maxCachedSessions = 30
    public static let maxCachedEventSessions = 3
    public static let maxEventsPerSession = 300
    public static let defaultTtlDays = 7

    private let baseDirectory: URL
    private let keychain: KeychainStore
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    private var memorySnapshots: [String: CachedHubSnapshot] = [:]
    private var memoryEvents: [String: [String: [SessionEvent]]] = [:]
    private var openConnections: [String: SQLiteConnectionHandle] = [:]

    public init(
        baseDirectory: URL? = nil,
        keychain: KeychainStore = KeychainStore()
    ) {
        if let dir = baseDirectory {
            self.baseDirectory = dir
        } else {
            let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
                ?? FileManager.default.temporaryDirectory
            self.baseDirectory = appSupport.appendingPathComponent("Nous", isDirectory: true)
        }
        self.keychain = keychain
    }

    public nonisolated func databaseURL(for hubId: String) -> URL {
        let safeId = hubId.replacingOccurrences(of: "[^a-zA-Z0-9._-]", with: "_", options: .regularExpression)
        return baseDirectory
            .appendingPathComponent("hubs", isDirectory: true)
            .appendingPathComponent("\(safeId).sqlite", isDirectory: false)
    }

    // MARK: - Snapshot Persistence

    public func saveSnapshot(
        _ snapshot: CachedHubSnapshot,
        hubId: String,
        policy: StoragePolicy,
        nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) throws {
        var bounded = snapshot
        let wasCapped = snapshot.sessions.count > Self.maxCachedSessions || snapshot.isSessionListCapped
        bounded.sessions = Array(
            snapshot.sessions
                .sorted(by: { $0.updatedAt > $1.updatedAt })
                .prefix(Self.maxCachedSessions)
        )
        bounded.savedAtMs = nowMs
        bounded.isSessionListCapped = wasCapped
        memorySnapshots[hubId] = bounded

        if policy == .memoryOnly {
            // Ensure zero disk footprint if switched to memoryOnly
            try? removeDiskDatabaseFiles(hubId: hubId)
            return
        }

        let key = try keychain.loadOrCreateCacheKey(hubId: hubId)
        let db = try persistentDatabase(hubId: hubId)

        try withImmediateTransaction(db: db) { txDb in
            try upsertEncryptedKV(db: txDb, keyName: "meta.syncSeq", value: bounded.latestSyncSeq, updatedAt: nowMs, symmetricKey: key)
            try upsertEncryptedKV(db: txDb, keyName: "meta.sessionsCapped", value: wasCapped, updatedAt: nowMs, symmetricKey: key)
            try upsertEncryptedKV(db: txDb, keyName: "bots", value: bounded.bots, updatedAt: nowMs, symmetricKey: key)
            try upsertEncryptedKV(db: txDb, keyName: "nodes", value: bounded.nodes, updatedAt: nowMs, symmetricKey: key)
            try upsertEncryptedKV(db: txDb, keyName: "projects", value: bounded.projects, updatedAt: nowMs, symmetricKey: key)
            try upsertEncryptedKV(db: txDb, keyName: "workstreams", value: bounded.workstreams, updatedAt: nowMs, symmetricKey: key)
            try upsertEncryptedKV(db: txDb, keyName: "inbox", value: bounded.inbox, updatedAt: nowMs, symmetricKey: key)

            // Replace sessions table with bounded top-30 encrypted rows atomically
            try execute(db: txDb, sql: "DELETE FROM cached_sessions;")
            for session in bounded.sessions {
                let blob = try encryptCodable(session, using: key)
                try insertSessionRow(db: txDb, sessionId: session.id, updatedAt: session.updatedAt, savedAt: nowMs, blob: blob)
            }
            try pruneSessionsToCap(db: txDb, maxCount: Self.maxCachedSessions)
        }
        try applyFileProtectionAndBackupExclusion(hubId: hubId)
    }

    public func loadSnapshot(
        hubId: String,
        policy: StoragePolicy,
        ttlDays: Int = EncryptedCacheStore.defaultTtlDays,
        nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) throws -> CachedHubSnapshot? {
        if policy == .memoryOnly {
            return memorySnapshots[hubId]
        }

        let dbURL = databaseURL(for: hubId)
        guard FileManager.default.fileExists(atPath: dbURL.path) else {
            return memorySnapshots[hubId]
        }
        guard let key = try keychain.loadCacheKey(hubId: hubId) else {
            return nil
        }

        let db = try persistentDatabase(hubId: hubId)

        try purgeExpiredRows(db: db, ttlDays: ttlDays, nowMs: nowMs)

        let syncSeq: Int? = try readEncryptedKV(db: db, keyName: "meta.syncSeq", as: Int.self, symmetricKey: key)
        let savedSessionsCapped: Bool = try readEncryptedKV(db: db, keyName: "meta.sessionsCapped", as: Bool.self, symmetricKey: key) ?? false
        let bots: [BotSummary] = try readEncryptedKV(db: db, keyName: "bots", as: [BotSummary].self, symmetricKey: key) ?? []
        let nodes: [NodeSummary] = try readEncryptedKV(db: db, keyName: "nodes", as: [NodeSummary].self, symmetricKey: key) ?? []
        let projects: [ProjectSummary] = try readEncryptedKV(db: db, keyName: "projects", as: [ProjectSummary].self, symmetricKey: key) ?? []
        let workstreams: [WorkstreamSummary] = try readEncryptedKV(db: db, keyName: "workstreams", as: [WorkstreamSummary].self, symmetricKey: key) ?? []
        let inbox: InboxPayload = try readEncryptedKV(db: db, keyName: "inbox", as: InboxPayload.self, symmetricKey: key) ?? .empty
        let sessions = try readAllSessions(db: db, symmetricKey: key)

        if syncSeq == nil && bots.isEmpty && nodes.isEmpty && sessions.isEmpty {
            return nil
        }

        let loaded = CachedHubSnapshot(
            latestSyncSeq: syncSeq ?? 0,
            bots: bots,
            nodes: nodes,
            projects: projects,
            workstreams: workstreams,
            sessions: sessions,
            inbox: inbox,
            savedAtMs: nowMs,
            isSessionListCapped: savedSessionsCapped || sessions.count >= Self.maxCachedSessions
        )
        memorySnapshots[hubId] = loaded
        return loaded
    }

    // MARK: - Session Event Cache (Bounded to 3 Most Recently Opened Sessions x 100 Events)

    public func saveSessionEvents(
        _ events: [SessionEvent],
        sessionId: String,
        hubId: String,
        policy: StoragePolicy,
        openedAtMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) throws {
        let boundedEvents = Array(
            events
                .sorted(by: { $0.seq < $1.seq })
                .suffix(Self.maxEventsPerSession)
        )

        var perHub = memoryEvents[hubId] ?? [:]
        perHub[sessionId] = boundedEvents
        memoryEvents[hubId] = perHub

        if policy == .memoryOnly {
            return
        }

        let key = try keychain.loadOrCreateCacheKey(hubId: hubId)
        let db = try persistentDatabase(hubId: hubId)

        try withImmediateTransaction(db: db) { txDb in
            let blob = try encryptCodable(boundedEvents, using: key)
            try upsertSessionEventsRow(db: txDb, sessionId: sessionId, lastOpenedAt: openedAtMs, blob: blob)
            try pruneEventSessionsToCap(db: txDb, maxSessions: Self.maxCachedEventSessions)
        }
        try applyFileProtectionAndBackupExclusion(hubId: hubId)
    }

    public func removeSessionEvents(
        sessionId: String,
        hubId: String,
        policy: StoragePolicy
    ) throws {
        memoryEvents[hubId]?.removeValue(forKey: sessionId)
        if policy == .memoryOnly {
            return
        }
        let dbURL = databaseURL(for: hubId)
        guard FileManager.default.fileExists(atPath: dbURL.path) else { return }
        let db = try persistentDatabase(hubId: hubId)
        var stmt: OpaquePointer?
        defer { sqlite3_finalize(stmt) }
        guard sqlite3_prepare_v2(db, "DELETE FROM cached_session_events WHERE session_id = ?;", -1, &stmt, nil) == SQLITE_OK else {
            throw EncryptedCacheError.sqliteExecFailed(sqliteErrorMessage(db))
        }
        sqlite3_bind_text(stmt, 1, sessionId, -1, SQLITE_TRANSIENT)
        guard sqlite3_step(stmt) == SQLITE_DONE else {
            throw EncryptedCacheError.sqliteExecFailed(sqliteErrorMessage(db))
        }
    }

    public func loadSessionEvents(
        sessionId: String,
        hubId: String,
        policy: StoragePolicy,
        ttlDays: Int = EncryptedCacheStore.defaultTtlDays,
        nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) throws -> [SessionEvent] {
        if policy == .memoryOnly {
            return memoryEvents[hubId]?[sessionId] ?? []
        }

        let dbURL = databaseURL(for: hubId)
        guard FileManager.default.fileExists(atPath: dbURL.path) else {
            return memoryEvents[hubId]?[sessionId] ?? []
        }
        guard let key = try keychain.loadCacheKey(hubId: hubId) else {
            return []
        }

        let db = try persistentDatabase(hubId: hubId)

        try purgeExpiredRows(db: db, ttlDays: ttlDays, nowMs: nowMs)
        let events = try readSessionEventsRow(db: db, sessionId: sessionId, symmetricKey: key) ?? []
        if !events.isEmpty {
            var perHub = memoryEvents[hubId] ?? [:]
            perHub[sessionId] = events
            memoryEvents[hubId] = perHub
        }
        return events
    }

    public func listCachedEventSessionIds(hubId: String, policy: StoragePolicy) throws -> [String] {
        if policy == .memoryOnly {
            return Array((memoryEvents[hubId] ?? [:]).keys)
        }
        let dbURL = databaseURL(for: hubId)
        guard FileManager.default.fileExists(atPath: dbURL.path) else { return [] }
        let db = try persistentDatabase(hubId: hubId)

        var stmt: OpaquePointer?
        defer { sqlite3_finalize(stmt) }
        guard sqlite3_prepare_v2(db, "SELECT session_id FROM cached_session_events ORDER BY last_opened_at DESC;", -1, &stmt, nil) == SQLITE_OK else {
            throw EncryptedCacheError.sqliteExecFailed(sqliteErrorMessage(db))
        }
        var ids: [String] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            if let cStr = sqlite3_column_text(stmt, 0) {
                ids.append(String(cString: cStr))
            }
        }
        return ids
    }

    // MARK: - Maintenance, Purge, Clear & Self-Destruct

    public func purgeExpired(
        hubId: String,
        ttlDays: Int = EncryptedCacheStore.defaultTtlDays,
        nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) throws {
        let dbURL = databaseURL(for: hubId)
        guard FileManager.default.fileExists(atPath: dbURL.path) else { return }
        let db = try persistentDatabase(hubId: hubId)
        try purgeExpiredRows(db: db, ttlDays: ttlDays, nowMs: nowMs)
    }

    public func clearMemoryCache(hubId: String) {
        memorySnapshots.removeValue(forKey: hubId)
        memoryEvents.removeValue(forKey: hubId)
    }

    public func clearAllMemoryCaches() {
        memorySnapshots.removeAll()
        memoryEvents.removeAll()
    }

    /// One-tap clear cache: deletes cached SQLite files and memory cache while keeping device credentials intact.
    public func clearCache(hubId: String) throws {
        clearMemoryCache(hubId: hubId)
        try removeDiskDatabaseFiles(hubId: hubId)
    }

    /// Immediate security self-destruct triggered on HTTP 401 or WS 4001 (`DEVICE_REVOKED`):
    /// wipes memory cache, deletes encrypted SQLite DB + WAL/SHM, AND removes Keychain credentials & cache key.
    public func selfDestruct(hubId: String) throws {
        clearMemoryCache(hubId: hubId)
        try removeDiskDatabaseFiles(hubId: hubId)
        try keychain.wipeHub(hubId: hubId)
    }

    // MARK: - Private SQLite & Crypto Helpers

    private func ensureDirectories() throws {
        let hubsDir = baseDirectory.appendingPathComponent("hubs", isDirectory: true)
        try FileManager.default.createDirectory(at: hubsDir, withIntermediateDirectories: true)
        try excludeFromBackup(url: baseDirectory)
        try excludeFromBackup(url: hubsDir)
    }

    private func excludeFromBackup(url: URL) throws {
        var mutableUrl = url
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? mutableUrl.setResourceValues(values)
        #if os(iOS)
        try? FileManager.default.setAttributes(
            [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
            ofItemAtPath: url.path
        )
        #endif
    }

    private func applyFileProtectionAndBackupExclusion(hubId: String) throws {
        let base = databaseURL(for: hubId)
        for suffix in ["", "-wal", "-shm"] {
            let candidate = URL(fileURLWithPath: base.path + suffix)
            if FileManager.default.fileExists(atPath: candidate.path) {
                try excludeFromBackup(url: candidate)
            }
        }
    }

    private func closePersistentDatabase(hubId: String) {
        if let handle = openConnections.removeValue(forKey: hubId) {
            handle.close()
        }
    }

    private func removeDiskDatabaseFiles(hubId: String) throws {
        closePersistentDatabase(hubId: hubId)
        let base = databaseURL(for: hubId)
        for suffix in ["", "-wal", "-shm"] {
            let path = base.path + suffix
            if FileManager.default.fileExists(atPath: path) {
                try FileManager.default.removeItem(atPath: path)
            }
        }
    }

    private func persistentDatabase(hubId: String) throws -> OpaquePointer {
        if let existing = openConnections[hubId]?.db {
            return existing
        }
        let opened = try openDatabase(hubId: hubId)
        openConnections[hubId] = SQLiteConnectionHandle(opened)
        return opened
    }

    private func withImmediateTransaction(db: OpaquePointer, _ body: (OpaquePointer) throws -> Void) throws {
        try execute(db: db, sql: "BEGIN IMMEDIATE;")
        do {
            try body(db)
            try execute(db: db, sql: "COMMIT;")
        } catch {
            _ = try? execute(db: db, sql: "ROLLBACK;")
            throw error
        }
    }

    private func openDatabase(hubId: String) throws -> OpaquePointer {
        try ensureDirectories()
        let dbURL = databaseURL(for: hubId)
        var db: OpaquePointer?
        let flags = SQLITE_OPEN_CREATE | SQLITE_OPEN_READWRITE | SQLITE_OPEN_FULLMUTEX
        guard sqlite3_open_v2(dbURL.path, &db, flags, nil) == SQLITE_OK, let opened = db else {
            let msg = db.map { sqliteErrorMessage($0) } ?? "unknown error"
            if let db { sqlite3_close(db) }
            throw EncryptedCacheError.sqliteOpenFailed(msg)
        }
        try excludeFromBackup(url: dbURL)
        try execute(db: opened, sql: """
            PRAGMA busy_timeout = 5000;
            PRAGMA journal_mode = WAL;
            CREATE TABLE IF NOT EXISTS encrypted_kv (
                key TEXT PRIMARY KEY NOT NULL,
                ciphertext BLOB NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS cached_sessions (
                session_id TEXT PRIMARY KEY NOT NULL,
                updated_at INTEGER NOT NULL,
                saved_at INTEGER NOT NULL,
                ciphertext BLOB NOT NULL
            );
            CREATE TABLE IF NOT EXISTS cached_session_events (
                session_id TEXT PRIMARY KEY NOT NULL,
                last_opened_at INTEGER NOT NULL,
                ciphertext BLOB NOT NULL
            );
        """)
        return opened
    }

    private func execute(db: OpaquePointer, sql: String) throws {
        var errMsg: UnsafeMutablePointer<CChar>?
        if sqlite3_exec(db, sql, nil, nil, &errMsg) != SQLITE_OK {
            let msg: String
            if let errMsg {
                msg = String(cString: errMsg)
                sqlite3_free(errMsg)
            } else {
                msg = sqliteErrorMessage(db)
            }
            throw EncryptedCacheError.sqliteExecFailed(msg)
        }
    }

    private func sqliteErrorMessage(_ db: OpaquePointer) -> String {
        sqlite3_errmsg(db).map { String(cString: $0) } ?? "sqlite error"
    }

    private func encryptCodable<T: Encodable>(_ value: T, using key: SymmetricKey) throws -> Data {
        let plain = try encoder.encode(value)
        guard let combined = try AES.GCM.seal(plain, using: key).combined else {
            throw EncryptedCacheError.encryptionFailed
        }
        return combined
    }

    private func decryptCodable<T: Decodable>(_ blob: Data, as type: T.Type, using key: SymmetricKey) throws -> T {
        let box = try AES.GCM.SealedBox(combined: blob)
        let plain: Data
        do {
            plain = try AES.GCM.open(box, using: key)
        } catch {
            throw EncryptedCacheError.decryptionFailed
        }
        return try decoder.decode(type, from: plain)
    }

    private func upsertEncryptedKV<T: Encodable>(
        db: OpaquePointer,
        keyName: String,
        value: T,
        updatedAt: Int64,
        symmetricKey: SymmetricKey
    ) throws {
        let blob = try encryptCodable(value, using: symmetricKey)
        var stmt: OpaquePointer?
        defer { sqlite3_finalize(stmt) }
        let sql = "INSERT OR REPLACE INTO encrypted_kv (key, ciphertext, updated_at) VALUES (?, ?, ?);"
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else {
            throw EncryptedCacheError.sqliteExecFailed(sqliteErrorMessage(db))
        }
        sqlite3_bind_text(stmt, 1, keyName, -1, SQLITE_TRANSIENT)
        _ = blob.withUnsafeBytes { ptr in
            sqlite3_bind_blob(stmt, 2, ptr.baseAddress, Int32(blob.count), SQLITE_TRANSIENT)
        }
        sqlite3_bind_int64(stmt, 3, updatedAt)
        guard sqlite3_step(stmt) == SQLITE_DONE else {
            throw EncryptedCacheError.sqliteExecFailed(sqliteErrorMessage(db))
        }
    }

    private func readEncryptedKV<T: Decodable>(
        db: OpaquePointer,
        keyName: String,
        as type: T.Type,
        symmetricKey: SymmetricKey
    ) throws -> T? {
        var stmt: OpaquePointer?
        defer { sqlite3_finalize(stmt) }
        let sql = "SELECT ciphertext FROM encrypted_kv WHERE key = ? LIMIT 1;"
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else {
            throw EncryptedCacheError.sqliteExecFailed(sqliteErrorMessage(db))
        }
        sqlite3_bind_text(stmt, 1, keyName, -1, SQLITE_TRANSIENT)
        guard sqlite3_step(stmt) == SQLITE_ROW else { return nil }
        guard let bytes = sqlite3_column_blob(stmt, 0) else { return nil }
        let count = Int(sqlite3_column_bytes(stmt, 0))
        let data = Data(bytes: bytes, count: count)
        return try decryptCodable(data, as: type, using: symmetricKey)
    }

    private func insertSessionRow(
        db: OpaquePointer,
        sessionId: String,
        updatedAt: Int64,
        savedAt: Int64,
        blob: Data
    ) throws {
        var stmt: OpaquePointer?
        defer { sqlite3_finalize(stmt) }
        let sql = "INSERT OR REPLACE INTO cached_sessions (session_id, updated_at, saved_at, ciphertext) VALUES (?, ?, ?, ?);"
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else {
            throw EncryptedCacheError.sqliteExecFailed(sqliteErrorMessage(db))
        }
        sqlite3_bind_text(stmt, 1, sessionId, -1, SQLITE_TRANSIENT)
        sqlite3_bind_int64(stmt, 2, updatedAt)
        sqlite3_bind_int64(stmt, 3, savedAt)
        _ = blob.withUnsafeBytes { ptr in
            sqlite3_bind_blob(stmt, 4, ptr.baseAddress, Int32(blob.count), SQLITE_TRANSIENT)
        }
        guard sqlite3_step(stmt) == SQLITE_DONE else {
            throw EncryptedCacheError.sqliteExecFailed(sqliteErrorMessage(db))
        }
    }

    private func readAllSessions(db: OpaquePointer, symmetricKey: SymmetricKey) throws -> [SessionSummary] {
        var stmt: OpaquePointer?
        defer { sqlite3_finalize(stmt) }
        let sql = "SELECT ciphertext FROM cached_sessions ORDER BY updated_at DESC LIMIT \(Self.maxCachedSessions);"
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else {
            throw EncryptedCacheError.sqliteExecFailed(sqliteErrorMessage(db))
        }
        var results: [SessionSummary] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            if let bytes = sqlite3_column_blob(stmt, 0) {
                let count = Int(sqlite3_column_bytes(stmt, 0))
                let data = Data(bytes: bytes, count: count)
                if let decoded = try? decryptCodable(data, as: SessionSummary.self, using: symmetricKey) {
                    results.append(decoded)
                }
            }
        }
        return results
    }

    private func pruneSessionsToCap(db: OpaquePointer, maxCount: Int) throws {
        let sql = """
            DELETE FROM cached_sessions
            WHERE session_id NOT IN (
                SELECT session_id FROM cached_sessions ORDER BY updated_at DESC LIMIT \(maxCount)
            );
        """
        try execute(db: db, sql: sql)
    }

    private func upsertSessionEventsRow(
        db: OpaquePointer,
        sessionId: String,
        lastOpenedAt: Int64,
        blob: Data
    ) throws {
        var stmt: OpaquePointer?
        defer { sqlite3_finalize(stmt) }
        let sql = "INSERT OR REPLACE INTO cached_session_events (session_id, last_opened_at, ciphertext) VALUES (?, ?, ?);"
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else {
            throw EncryptedCacheError.sqliteExecFailed(sqliteErrorMessage(db))
        }
        sqlite3_bind_text(stmt, 1, sessionId, -1, SQLITE_TRANSIENT)
        sqlite3_bind_int64(stmt, 2, lastOpenedAt)
        _ = blob.withUnsafeBytes { ptr in
            sqlite3_bind_blob(stmt, 3, ptr.baseAddress, Int32(blob.count), SQLITE_TRANSIENT)
        }
        guard sqlite3_step(stmt) == SQLITE_DONE else {
            throw EncryptedCacheError.sqliteExecFailed(sqliteErrorMessage(db))
        }
    }

    private func readSessionEventsRow(
        db: OpaquePointer,
        sessionId: String,
        symmetricKey: SymmetricKey
    ) throws -> [SessionEvent]? {
        var stmt: OpaquePointer?
        defer { sqlite3_finalize(stmt) }
        let sql = "SELECT ciphertext FROM cached_session_events WHERE session_id = ? LIMIT 1;"
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else {
            throw EncryptedCacheError.sqliteExecFailed(sqliteErrorMessage(db))
        }
        sqlite3_bind_text(stmt, 1, sessionId, -1, SQLITE_TRANSIENT)
        guard sqlite3_step(stmt) == SQLITE_ROW else { return nil }
        guard let bytes = sqlite3_column_blob(stmt, 0) else { return nil }
        let count = Int(sqlite3_column_bytes(stmt, 0))
        let data = Data(bytes: bytes, count: count)
        return try decryptCodable(data, as: [SessionEvent].self, using: symmetricKey)
    }

    private func pruneEventSessionsToCap(db: OpaquePointer, maxSessions: Int) throws {
        let sql = """
            DELETE FROM cached_session_events
            WHERE session_id NOT IN (
                SELECT session_id FROM cached_session_events ORDER BY last_opened_at DESC LIMIT \(maxSessions)
            );
        """
        try execute(db: db, sql: sql)
    }

    private func purgeExpiredRows(db: OpaquePointer, ttlDays: Int, nowMs: Int64) throws {
        let clampedDays = max(1, ttlDays)
        let cutoffMs = nowMs - Int64(clampedDays) * 86_400_000
        try withImmediateTransaction(db: db) { txDb in
            try execute(db: txDb, sql: "DELETE FROM encrypted_kv WHERE updated_at < \(cutoffMs);")
            try execute(db: txDb, sql: "DELETE FROM cached_sessions WHERE saved_at < \(cutoffMs);")
            try execute(db: txDb, sql: "DELETE FROM cached_session_events WHERE last_opened_at < \(cutoffMs);")
        }
    }
}
