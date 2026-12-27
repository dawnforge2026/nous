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
/// gracefully falling back on Simulator or devices without biometrics configured.
public final class BiometricGuard: Sendable {
    public typealias Evaluator = @Sendable (String) async -> BiometricAuthResult
    private let customEvaluator: Evaluator?

    public init(evaluator: Evaluator? = nil) {
        self.customEvaluator = evaluator
    }

    public func authorizeHardL2Approval(reason: String) async -> BiometricAuthResult {
        if let customEvaluator {
            return await customEvaluator(reason)
        }
        #if targetEnvironment(simulator)
        return .unavailableFallbackAllowed
        #else
        let context = LAContext()
        var authError: NSError?
        let policy: LAPolicy
        if context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &authError) {
            policy = .deviceOwnerAuthenticationWithBiometrics
        } else if context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &authError) {
            policy = .deviceOwnerAuthentication
        } else {
            return .unavailableFallbackAllowed
        }

        do {
            let ok = try await context.evaluatePolicy(policy, localizedReason: reason)
            return ok ? .authenticated : .failed("Biometric verification rejected")
        } catch let error as LAError {
            if error.code == .userCancel || error.code == .appCancel || error.code == .systemCancel {
                return .cancelled
            }
            return .failed(error.localizedDescription)
        } catch {
            return .failed(error.localizedDescription)
        }
        #endif
    }
}
