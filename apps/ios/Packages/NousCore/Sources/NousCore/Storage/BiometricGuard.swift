import Foundation
import LocalAuthentication

public enum BiometricAuthResult: Sendable, Equatable {
    case authenticated
    case unavailableFallbackAllowed
    case cancelled
    case failed(String)

    public var isAuthorized: Bool {
        switch self {
        case .authenticated, .unavailableFallbackAllowed: return true
        case .cancelled, .failed: return false
        }
    }
}

/// Guards Hard L2 approvals with Face ID / Touch ID via `LAContext`,
/// gracefully falling back on Simulator, unit-test hosts (`XCTest`), or devices without biometrics configured.
public final class BiometricGuard: Sendable {
    public typealias Evaluator = @Sendable (String) async -> BiometricAuthResult
    private let customEvaluator: Evaluator?

    public init(evaluator: Evaluator? = nil) {
        self.customEvaluator = evaluator
    }

    /// Detects active unit-test host runtimes (e.g. `swift test` / `xctest` executing natively on macOS)
    /// so default `BiometricGuard()` never triggers an interactive Touch ID / password dialog during unattended tests.
    public static func isRunningUnderUnitTests(
        environment: [String: String] = ProcessInfo.processInfo.environment,
        hasXCTestClass: Bool = (NSClassFromString("XCTestCase") != nil)
    ) -> Bool {
        if let configPath = environment["XCTestConfigurationFilePath"], !configPath.isEmpty {
            return true
        }
        return hasXCTestClass
    }

    /// Selects the preferred `LAPolicy`, prioritizing `.deviceOwnerAuthentication` so iOS
    /// prompts Face ID / Touch ID first and seamlessly allows device passcode fallback
    /// (instead of failing on `LAError.userFallback` or biometric lockout).
    public static func selectPolicy(canEvaluate: (LAPolicy) -> Bool) -> LAPolicy? {
        if canEvaluate(.deviceOwnerAuthentication) {
            return .deviceOwnerAuthentication
        }
        if canEvaluate(.deviceOwnerAuthenticationWithBiometrics) {
            return .deviceOwnerAuthenticationWithBiometrics
        }
        return nil
    }

    /// Maps `LocalAuthentication` errors cleanly into `.cancelled` vs `.failed(detail)`.
    public static func classifyError(_ error: Error) -> BiometricAuthResult {
        if let laError = error as? LAError {
            if laError.code == .userCancel || laError.code == .appCancel || laError.code == .systemCancel {
                return .cancelled
            }
            return .failed(laError.localizedDescription)
        }
        return .failed(error.localizedDescription)
    }

    public func authorizeHardL2Approval(reason: String) async -> BiometricAuthResult {
        if let customEvaluator {
            return await customEvaluator(reason)
        }
        #if targetEnvironment(simulator)
        return .unavailableFallbackAllowed
        #else
        if Self.isRunningUnderUnitTests() {
            return .unavailableFallbackAllowed
        }
        let context = LAContext()
        guard let policy = Self.selectPolicy(canEvaluate: { candidate in
            var authError: NSError?
            return context.canEvaluatePolicy(candidate, error: &authError)
        }) else {
            return .unavailableFallbackAllowed
        }

        do {
            let ok = try await context.evaluatePolicy(policy, localizedReason: reason)
            return ok ? .authenticated : .failed("Biometric verification rejected")
        } catch {
            return Self.classifyError(error)
        }
        #endif
    }
}
