import CryptoKit
import Foundation

/// A single idempotent user mutation queued while offline (or on transient network drop)
/// for deterministic FIFO replay upon reconnection.
public struct OfflineQueuedMutation: Codable, Sendable, Equatable, Identifiable {
    public enum Kind: Codable, Sendable, Equatable {
        case sendTurn(sessionId: String, text: String)
        case answerDecision(
            sessionId: String?,
            decisionId: String,
            selectedOptionIds: [String],
            customText: String?
        )
        case resolveSoftApproval(
            approvalId: String,
            sessionId: String?,
            decision: ApprovalDecision
        )
    }

    public let id: UUID
    public let hubId: String
    public let kind: Kind
    public let idempotencyKey: String
    public let createdAtMs: Int64
    public var attempts: Int
    public var lastError: String?

    public init(
        id: UUID = UUID(),
        hubId: String,
        kind: Kind,
        idempotencyKey: String = UUID().uuidString,
        createdAtMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
        attempts: Int = 0,
        lastError: String? = nil
    ) {
        self.id = id
        self.hubId = hubId
        self.kind = kind
        self.idempotencyKey = idempotencyKey
        self.createdAtMs = createdAtMs
        self.attempts = attempts
        self.lastError = lastError
    }

    /// Target session ID associated with this mutation, when applicable.
    public var sessionId: String? {
        switch kind {
        case .sendTurn(let sessionId, _):
            return sessionId
        case .answerDecision(let sessionId, _, _, _):
            return sessionId
        case .resolveSoftApproval(_, let sessionId, _):
            return sessionId
        }
    }

    /// Short human-readable preview for UI bubbles.
    public var previewText: String {
        switch kind {
        case .sendTurn(_, let text):
            return text
        case .answerDecision(_, _, let optionIds, let customText):
            if let customText, !customText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return customText
            }
            return optionIds.joined(separator: ", ")
        case .resolveSoftApproval(let approvalId, _, let decision):
            return "\(decision.rawValue) (\(approvalId))"
        }
    }
}

public enum EncryptedOfflineOutboxError: Error, Sendable, LocalizedError {
    case encryptionFailed
    case decryptionFailed

    public var errorDescription: String? {
        switch self {
        case .encryptionFailed: return "Failed to encrypt offline outbox payload"
        case .decryptionFailed: return "Failed to decrypt offline outbox payload"
        }
    }
}

/// Per-Hub encrypted offline mutation outbox with strict security invariants:
/// - Encrypts queued mutations at rest with AES-256-GCM using the Keychain-managed per-Hub key
///   (`KeychainStore.loadOrCreateCacheKey(hubId:)`) and marks files `isExcludedFromBackup = true`.
/// - Strictly respects `StoragePolicy.memoryOnly` ("Zero Disk"): keeps queued mutations strictly in RAM,
///   writing 0 bytes to disk and purging any prior disk file if the Hub transitions to `.memoryOnly`.
/// - Bounded per Hub (`maxPendingPerHub = 50`), deduplicated by `id` / `idempotencyKey`, FIFO ordered.
/// - `wipe(hubId:)` permanently erases RAM and disk state on Hub removal or `401`/`4001` revocation.
public actor EncryptedOfflineOutbox {
    public static let maxPendingPerHub = 50

    private let baseDirectory: URL
    private let keychain: KeychainStore
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    private var memoryQueues: [String: [OfflineQueuedMutation]] = [:]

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

    public nonisolated func outboxFileURL(for hubId: String) -> URL {
        let safeId = hubId.replacingOccurrences(of: "[^a-zA-Z0-9._-]", with: "_", options: .regularExpression)
        return baseDirectory
            .appendingPathComponent("outbox", isDirectory: true)
            .appendingPathComponent("\(safeId).outbox.enc", isDirectory: false)
    }

    // MARK: - Queue Operations

    @discardableResult
    public func enqueue(
        _ mutation: OfflineQueuedMutation,
        policy: StoragePolicy
    ) throws -> [OfflineQueuedMutation] {
        var queue = try loadQueue(hubId: mutation.hubId, policy: policy)

        // Deduplicate by UUID or Idempotency-Key so retries never enqueue duplicates
        if queue.contains(where: { $0.id == mutation.id || $0.idempotencyKey == mutation.idempotencyKey }) {
            if policy != .memoryOnly && !FileManager.default.fileExists(atPath: outboxFileURL(for: mutation.hubId).path) {
                try persistQueue(queue, hubId: mutation.hubId, policy: policy)
            }
            return queue
        }

        queue.append(mutation)
        queue = queue.enumerated()
            .sorted { lhs, rhs in
                if lhs.element.createdAtMs != rhs.element.createdAtMs {
                    return lhs.element.createdAtMs < rhs.element.createdAtMs
                }
                return lhs.offset < rhs.offset
            }
            .map(\.element)
        if queue.count > Self.maxPendingPerHub {
            queue = Array(queue.suffix(Self.maxPendingPerHub))
        }

        try persistQueue(queue, hubId: mutation.hubId, policy: policy)
        return queue
    }

    public func list(hubId: String, policy: StoragePolicy) throws -> [OfflineQueuedMutation] {
        try loadQueue(hubId: hubId, policy: policy)
    }

    @discardableResult
    public func remove(
        id: UUID,
        hubId: String,
        policy: StoragePolicy
    ) throws -> [OfflineQueuedMutation] {
        var queue = try loadQueue(hubId: hubId, policy: policy)
        queue.removeAll(where: { $0.id == id })
        try persistQueue(queue, hubId: hubId, policy: policy)
        return queue
    }

    @discardableResult
    public func recordFailure(
        id: UUID,
        hubId: String,
        error: String,
        policy: StoragePolicy
    ) throws -> [OfflineQueuedMutation] {
        var queue = try loadQueue(hubId: hubId, policy: policy)
        if let idx = queue.firstIndex(where: { $0.id == id }) {
            queue[idx].attempts += 1
            queue[idx].lastError = String(error.prefix(240))
            try persistQueue(queue, hubId: hubId, policy: policy)
        }
        return queue
    }

    /// Enforces `.memoryOnly` zero-disk policy immediately (removes any prior disk file while retaining RAM queue).
    public func enforceMemoryOnly(hubId: String) throws {
        try removeDiskFile(hubId: hubId)
    }

    /// Clears in-memory queue (e.g. after background timeout on `.memoryOnly` Hubs or cold-reload tests).
    public func clearMemory(hubId: String) {
        memoryQueues.removeValue(forKey: hubId)
    }

    /// Permanently wipes both in-memory queue and on-disk encrypted outbox file for `hubId`.
    /// Must be invoked on Hub removal and on `401`/`4001` device revocation self-destruct.
    public func wipe(hubId: String) throws {
        memoryQueues.removeValue(forKey: hubId)
        try removeDiskFile(hubId: hubId)
    }

    // MARK: - Private Encrypted Persistence

    private func loadQueue(hubId: String, policy: StoragePolicy) throws -> [OfflineQueuedMutation] {
        if let cached = memoryQueues[hubId] {
            return cached
        }
        if policy == .memoryOnly {
            return []
        }

        let fileURL = outboxFileURL(for: hubId)
        guard FileManager.default.fileExists(atPath: fileURL.path) else {
            return []
        }
        guard let key = try keychain.loadCacheKey(hubId: hubId) else {
            return []
        }

        let encrypted = try Data(contentsOf: fileURL)
        guard !encrypted.isEmpty else { return [] }
        let box = try AES.GCM.SealedBox(combined: encrypted)
        let plaintext: Data
        do {
            plaintext = try AES.GCM.open(box, using: key)
        } catch {
            throw EncryptedOfflineOutboxError.decryptionFailed
        }
        let decoded = try decoder.decode([OfflineQueuedMutation].self, from: plaintext)
        let sorted = decoded.sorted { lhs, rhs in
            if lhs.createdAtMs != rhs.createdAtMs { return lhs.createdAtMs < rhs.createdAtMs }
            return lhs.id.uuidString < rhs.id.uuidString
        }
        memoryQueues[hubId] = sorted
        return sorted
    }

    private func persistQueue(
        _ queue: [OfflineQueuedMutation],
        hubId: String,
        policy: StoragePolicy
    ) throws {
        memoryQueues[hubId] = queue

        if policy == .memoryOnly {
            // Strictly ZERO disk files for `.memoryOnly` Hubs
            try? removeDiskFile(hubId: hubId)
            return
        }

        if queue.isEmpty {
            try? removeDiskFile(hubId: hubId)
            return
        }

        let outboxDir = baseDirectory.appendingPathComponent("outbox", isDirectory: true)
        try FileManager.default.createDirectory(at: outboxDir, withIntermediateDirectories: true)
        excludeFromBackup(url: baseDirectory)
        excludeFromBackup(url: outboxDir)

        let key = try keychain.loadOrCreateCacheKey(hubId: hubId)
        let plain = try encoder.encode(queue)
        guard let combined = try AES.GCM.seal(plain, using: key).combined else {
            throw EncryptedOfflineOutboxError.encryptionFailed
        }

        let fileURL = outboxFileURL(for: hubId)
        try combined.write(to: fileURL, options: [.atomic])
        excludeFromBackup(url: fileURL)
    }

    private func removeDiskFile(hubId: String) throws {
        let fileURL = outboxFileURL(for: hubId)
        if FileManager.default.fileExists(atPath: fileURL.path) {
            try FileManager.default.removeItem(at: fileURL)
        }
    }

    private func excludeFromBackup(url: URL) {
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
}
