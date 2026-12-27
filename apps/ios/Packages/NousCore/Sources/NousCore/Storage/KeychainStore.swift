import CryptoKit
import Foundation
import Security

public protocol KeychainBacking: Sendable {
    func set(_ data: Data, forKey key: String) throws
    func get(forKey key: String) throws -> Data?
    func delete(forKey key: String) throws
}

public enum KeychainStoreError: Error, Sendable, LocalizedError {
    case osStatus(OSStatus)
    case encodingFailed

    public var errorDescription: String? {
        switch self {
        case .osStatus(let status): return "Keychain error (OSStatus \(status))"
        case .encodingFailed: return "Failed to encode secret for Keychain"
        }
    }
}

/// Real Apple Keychain backing strictly using `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`
/// so Hub credentials, identity keys, and cache keys NEVER sync to iCloud Keychain.
public final class SecurityKeychainBacking: KeychainBacking, Sendable {
    private let service: String

    public init(service: String = "org.nous.ios.secrets") {
        self.service = service
    }

    public func set(_ data: Data, forKey key: String) throws {
        let baseQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
        ]
        SecItemDelete(baseQuery as CFDictionary)

        var addQuery = baseQuery
        addQuery[kSecValueData as String] = data
        addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        addQuery[kSecAttrSynchronizable as String] = kCFBooleanFalse!

        let status = SecItemAdd(addQuery as CFDictionary, nil)
        guard status == errSecSuccess else {
            throw KeychainStoreError.osStatus(status)
        }
    }

    public func get(forKey key: String) throws -> Data? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
            kSecAttrSynchronizable as String: kCFBooleanFalse!,
            kSecReturnData as String: kCFBooleanTrue!,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound {
            return nil
        }
        guard status == errSecSuccess else {
            throw KeychainStoreError.osStatus(status)
        }
        return result as? Data
    }

    public func delete(forKey key: String) throws {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
            kSecAttrSynchronizable as String: kCFBooleanFalse!,
        ]
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw KeychainStoreError.osStatus(status)
        }
    }
}

/// Deterministic in-memory Keychain backing for unit tests & headless Swift test runners.
public final class InMemoryKeychainBacking: KeychainBacking, @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [String: Data] = [:]

    public init() {}

    public func set(_ data: Data, forKey key: String) throws {
        lock.lock()
        defer { lock.unlock() }
        storage[key] = data
    }

    public func get(forKey key: String) throws -> Data? {
        lock.lock()
        defer { lock.unlock() }
        return storage[key]
    }

    public func delete(forKey key: String) throws {
        lock.lock()
        defer { lock.unlock() }
        storage.removeValue(forKey: key)
    }

    public var count: Int {
        lock.lock()
        defer { lock.unlock() }
        return storage.count
    }
}

/// Manages per-Hub secrets (Ed25519 identity private key, deviceToken, and 256-bit local cache AES-GCM key).
public final class KeychainStore: Sendable {
    private let backing: any KeychainBacking

    public init(backing: any KeychainBacking = SecurityKeychainBacking()) {
        self.backing = backing
    }

    private func identityKey(_ hubId: String) -> String { "nous.hub.\(hubId).identity.ed25519" }
    private func tokenKey(_ hubId: String) -> String { "nous.hub.\(hubId).deviceToken" }
    private func cacheKeyName(_ hubId: String) -> String { "nous.hub.\(hubId).cacheKey.aes256" }

    public func saveIdentity(_ identity: NousIdentity, hubId: String) throws {
        try backing.set(identity.rawPrivateKey, forKey: identityKey(hubId))
    }

    public func loadIdentity(hubId: String) throws -> NousIdentity? {
        guard let raw = try backing.get(forKey: identityKey(hubId)) else { return nil }
        return try NousIdentity(rawPrivateKey: raw)
    }

    public func saveDeviceToken(_ token: String, hubId: String) throws {
        guard let data = token.data(using: .utf8) else {
            throw KeychainStoreError.encodingFailed
        }
        try backing.set(data, forKey: tokenKey(hubId))
    }

    public func loadDeviceToken(hubId: String) throws -> String? {
        guard let data = try backing.get(forKey: tokenKey(hubId)) else { return nil }
        return String(data: data, encoding: .utf8)
    }

    public func loadOrCreateCacheKey(hubId: String) throws -> SymmetricKey {
        if let existing = try backing.get(forKey: cacheKeyName(hubId)), existing.count == 32 {
            return SymmetricKey(data: existing)
        }
        let key = SymmetricKey(size: .bits256)
        let raw = key.withUnsafeBytes { Data($0) }
        try backing.set(raw, forKey: cacheKeyName(hubId))
        return key
    }

    public func loadCacheKey(hubId: String) throws -> SymmetricKey? {
        guard let existing = try backing.get(forKey: cacheKeyName(hubId)), existing.count == 32 else {
            return nil
        }
        return SymmetricKey(data: existing)
    }

    /// Permanently erases all secrets bound to `hubId` (used on hub removal and `401`/`4001` self-destruct).
    public func wipeHub(hubId: String) throws {
        try backing.delete(forKey: identityKey(hubId))
        try backing.delete(forKey: tokenKey(hubId))
        try backing.delete(forKey: cacheKeyName(hubId))
    }
}
