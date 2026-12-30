import Foundation

// MARK: - APNs Token Formatting & Device Push Payload Helpers

public enum ApnsTokenFormatter {
    /// Converts raw APNs device token `Data` into a canonical lowercase hexadecimal string.
    public static func hexString(from deviceToken: Data) -> String {
        deviceToken.map { String(format: "%02x", $0) }.joined()
    }

    /// Validates that a token string is a non-empty even-length hexadecimal string.
    public static func isValidHexToken(_ token: String) -> Bool {
        let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count >= 16, trimmed.count % 2 == 0 else { return false }
        return trimmed.unicodeScalars.allSatisfy { scalar in
            (scalar.value >= 48 && scalar.value <= 57)     // 0-9
                || (scalar.value >= 65 && scalar.value <= 70) // A-F
                || (scalar.value >= 97 && scalar.value <= 102) // a-f
        }
    }

    /// Masks a hex token for safe display in Settings UI (never exposes full token in logs/UI).
    public static func maskedHint(for token: String) -> String {
        let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count > 12 else { return trimmed }
        return "\(trimmed.prefix(6))…\(trimmed.suffix(4))"
    }
}

public enum ApnsRegistrationState: Sendable, Equatable {
    case unregistered
    case registering
    case registered(tokenHint: String, syncedToHub: Bool, updatedAt: Date)
    case localFallback(reason: String)

    public var isRegistered: Bool {
        if case .registered = self { return true }
        return false
    }

    public var isSyncedToHub: Bool {
        if case .registered(_, let synced, _) = self { return synced }
        return false
    }
}

public enum ApnsCapabilityHintFormatter {
    /// Translates raw iOS / Simulator APNs registration errors into calm, non-alarming capability hints.
    public static func friendlyFallbackHint(for rawError: String, isChinese: Bool = false) -> String {
        let lower = rawError.lowercased()
        if lower.contains("simulator") {
            return isChinese
                ? "模拟器环境不支持 APNs，当前使用本地与中继实时提醒。"
                : "APNs unavailable in Simulator — using local/relay alerts."
        }
        if lower.contains("aps-environment") || lower.contains("entitlement") || lower.contains("code=3000") {
            return isChinese
                ? "当前为无签名或通配符构建（未启用 aps-environment），已自动回退至本地/中继提醒。"
                : "APNs unavailable in unsigned/wildcard build — using local/relay alerts."
        }
        return isChinese
            ? "APNs 暂不可用，已自动回退至本地/中继提醒。"
            : "APNs unavailable — using local/relay alerts."
    }
}

public enum ApnsDevicePushPayloadBuilder {
    /// Builds a `DevicePushChannelConfig` for `PUT /api/v1/devices/:deviceId/push` (`provider: .apns`).
    /// Preserves existing event preferences and quiet hours when upgrading or refreshing a token.
    public static func makeConfig(
        deviceTokenHex: String,
        existingSummary: DevicePushChannelSummary? = nil
    ) -> DevicePushChannelConfig {
        let normalizedToken = deviceTokenHex.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let events = (existingSummary?.events.isEmpty == false)
            ? existingSummary!.events
            : MobilePushEventKind.allCases
        return DevicePushChannelConfig(
            provider: .apns,
            endpointUrl: nil,
            deviceKeyOrToken: normalizedToken,
            encryptionKeyB64: nil,
            clearEncryptionKey: nil,
            events: events,
            deepLinkScheme: existingSummary?.deepLinkScheme ?? "nous",
            enabled: existingSummary?.enabled ?? true,
            quietHours: existingSummary?.quietHours
        )
    }

    /// Returns true if auto-syncing the APNs token to Hub should proceed without overwriting
    /// a user's explicitly configured Bark/Webhook push channel.
    public static func shouldAutoSync(existingResponse: DevicePushGetResponse?, forceOverride: Bool = false) -> Bool {
        if forceOverride { return true }
        guard let existingResponse, existingResponse.configured, let channel = existingResponse.channel else {
            return true
        }
        return channel.provider == .apns
    }
}
