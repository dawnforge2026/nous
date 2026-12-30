import Foundation
import LocalAuthentication
import XCTest
@testable import NousCore

final class BiometricGuardAndThemeContrastTests: XCTestCase {
    // MARK: - 1. BiometricGuard Policy Preference & Error Classification

    func testBiometricGuardPrefersDeviceOwnerAuthenticationForPasscodeFallback() {
        // When both policies are available, prefer `.deviceOwnerAuthentication` so Face ID / Touch ID
        // runs first AND seamlessly supports device passcode fallback on user request or lockout.
        let bothAvailable = BiometricGuard.selectPolicy { _ in true }
        XCTAssertEqual(bothAvailable, .deviceOwnerAuthentication)

        // Fallback to biometrics-only if owner auth reports unavailable
        let biometricsOnly = BiometricGuard.selectPolicy { policy in
            policy == .deviceOwnerAuthenticationWithBiometrics
        }
        XCTAssertEqual(biometricsOnly, .deviceOwnerAuthenticationWithBiometrics)

        // Neither available -> nil (caller allows graceful fallback)
        let noneAvailable = BiometricGuard.selectPolicy { _ in false }
        XCTAssertNil(noneAvailable)
    }

    func testBiometricGuardClassifiesCancellationDistinctFromFailures() {
        let userCancel = LAError(.userCancel)
        let appCancel = LAError(.appCancel)
        let systemCancel = LAError(.systemCancel)
        XCTAssertEqual(BiometricGuard.classifyError(userCancel), .cancelled)
        XCTAssertEqual(BiometricGuard.classifyError(appCancel), .cancelled)
        XCTAssertEqual(BiometricGuard.classifyError(systemCancel), .cancelled)

        let authFailed = LAError(.authenticationFailed)
        if case .failed(let detail) = BiometricGuard.classifyError(authFailed) {
            XCTAssertFalse(detail.isEmpty)
        } else {
            XCTFail("Expected .failed for LAError.authenticationFailed")
        }

        let lockout = LAError(.biometryLockout)
        if case .failed = BiometricGuard.classifyError(lockout) {
            // Expected
        } else {
            XCTFail("Expected .failed for LAError.biometryLockout")
        }

        let generic = NSError(domain: "org.nous.test", code: 42, userInfo: [NSLocalizedDescriptionKey: "Sensor hardware fault"])
        XCTAssertEqual(BiometricGuard.classifyError(generic), .failed("Sensor hardware fault"))
    }

    func testBiometricGuardSkipsLAContextUnderUnitTestsWhilePreservingProductionAndCustomEvaluators() async {
        // Active XCTest host runtime must be detected
        XCTAssertTrue(BiometricGuard.isRunningUnderUnitTests())

        // Explicit unit-test detection signals (both Xcode env var and XCTestCase class presence)
        XCTAssertTrue(
            BiometricGuard.isRunningUnderUnitTests(
                environment: ["XCTestConfigurationFilePath": "/tmp/test.xctestconfiguration"],
                hasXCTestClass: false
            )
        )
        XCTAssertTrue(
            BiometricGuard.isRunningUnderUnitTests(
                environment: [:],
                hasXCTestClass: true
            )
        )

        // Production iOS device conditions (no XCTest env var and no XCTestCase class) must return false
        XCTAssertFalse(
            BiometricGuard.isRunningUnderUnitTests(
                environment: [:],
                hasXCTestClass: false
            )
        )
        XCTAssertFalse(
            BiometricGuard.isRunningUnderUnitTests(
                environment: ["XCTestConfigurationFilePath": ""],
                hasXCTestClass: false
            )
        )

        // Default BiometricGuard() (customEvaluator == nil) returns .unavailableFallbackAllowed without prompting LAContext
        let defaultGuard = BiometricGuard()
        let fallbackResult = await defaultGuard.authorizeHardL2Approval(reason: "Verify XCTest non-interactive guard")
        XCTAssertEqual(fallbackResult, .unavailableFallbackAllowed)
        XCTAssertTrue(fallbackResult.isAuthorized)

        // Custom evaluators always take precedence even when running under XCTest
        let cancelledGuard = BiometricGuard { _ in .cancelled }
        let cancelResult = await cancelledGuard.authorizeHardL2Approval(reason: "Verify custom evaluator precedence")
        XCTAssertEqual(cancelResult, .cancelled)
        XCTAssertFalse(cancelResult.isAuthorized)

        let authenticatedGuard = BiometricGuard { _ in .authenticated }
        let authResult = await authenticatedGuard.authorizeHardL2Approval(reason: "Verify custom evaluator authenticated")
        XCTAssertEqual(authResult, .authenticated)
        XCTAssertTrue(authResult.isAuthorized)
    }

    func testSyncEngineResolveApprovalDistinguishesCancelledVsBiometricFailure() async throws {
        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let cache = EncryptedCacheStore(keychain: keychain)
        let hub = HubProfile(
            id: "hub_bio_test",
            name: "Bio Hub",
            profileName: "work",
            networkBoundary: .lan,
            directUrls: ["http://127.0.0.1:8788"],
            relay: nil,
            deviceId: "dev_bio",
            deviceFingerprint: String(repeating: "a", count: 64),
            hubFingerprint: String(repeating: "b", count: 64)
        )
        let hardL2Approval = ApprovalRequest(
            approvalId: "apr_hard_1",
            sessionId: "sess_1",
            toolName: "shell_exec",
            summary: "Run destructive migration",
            commandPreview: "rm -rf /tmp/build",
            matchedRule: "destructive_rm",
            denyAllowSession: true,
            riskTier: .hardL2,
            createdAt: 1_750_000_000_000
        )

        // 1. User cancelled -> throws explicit cancellation message (handled calmly inline)
        let cancelEngine = SyncEngine(
            hub: hub,
            router: SmartRouter(hub: hub, deviceToken: "tok", identity: NousIdentity(), enablePathMonitor: false),
            cacheStore: cache,
            biometricGuard: BiometricGuard { _ in .cancelled }
        )
        do {
            try await cancelEngine.resolveApproval(approval: hardL2Approval, decision: .allowOnce, requireBiometricsForHardL2: true)
            XCTFail("Expected cancellation error")
        } catch let HubTransportError.httpError(status, body) {
            XCTAssertEqual(status, 403)
            XCTAssertEqual(body, "Biometric authorization cancelled")
        }

        // 2. Genuine biometric error -> throws failure message (NOT misclassified as cancelled)
        let failEngine = SyncEngine(
            hub: hub,
            router: SmartRouter(hub: hub, deviceToken: "tok", identity: NousIdentity(), enablePathMonitor: false),
            cacheStore: cache,
            biometricGuard: BiometricGuard { _ in .failed("Face ID is locked out") }
        )
        do {
            try await failEngine.resolveApproval(approval: hardL2Approval, decision: .allowOnce, requireBiometricsForHardL2: true)
            XCTFail("Expected biometric failure error")
        } catch let HubTransportError.httpError(status, body) {
            XCTAssertEqual(status, 403)
            XCTAssertTrue(body.contains("Biometric verification failed"))
            XCTAssertTrue(body.contains("Face ID is locked out"))
            XCTAssertFalse(body.lowercased().contains("cancel"), "Genuine failures must NOT be misclassified as cancellation")
        }
    }

    // MARK: - 2. NousIntentBotResolver Explicit Unmatched botName Rejection

    func testIntentBotResolverRejectsUnmatchedExplicitBotNameInsteadOfSilentFallback() {
        let bots = [
            BotSummary(id: "b1", name: "Architect", slug: "architect"),
            BotSummary(id: "b2", name: "Verifier", slug: "verifier"),
        ]

        // Explicit unmatched botName MUST NOT silently fall back to bots.first
        let unmatched = NousIntentBotResolver.resolve(
            botName: "NonExistentBot",
            prompt: "Deploy production",
            bots: bots
        )
        XCTAssertNil(unmatched.targetBot)
        XCTAssertFalse(unmatched.matchedExplicitBot)
        XCTAssertEqual(unmatched.unmatchedBotQuery, "NonExistentBot")
        XCTAssertEqual(unmatched.effectivePrompt, "Deploy production")

        // Empty/whitespace botName still uses normal hotword + default fallback
        let whitespace = NousIntentBotResolver.resolve(
            botName: "   ",
            prompt: "Check CI status",
            bots: bots
        )
        XCTAssertEqual(whitespace.targetBot?.id, "b1")
        XCTAssertNil(whitespace.unmatchedBotQuery)
    }

    @MainActor
    func testMultiHubStoreDispatchFromIntentReturnsErrorOnUnmatchedExplicitBotName() async {
        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let suite = "org.nous.tests.intent.unmatched.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        let store = MultiHubStore(
            keychain: keychain,
            cacheStore: EncryptedCacheStore(keychain: keychain),
            userDefaults: defaults
        )
        let hub = HubProfile(
            id: "hub_studio",
            name: "Studio Hub",
            profileName: "home",
            networkBoundary: .lan,
            directUrls: ["http://127.0.0.1:8788"],
            relay: nil,
            deviceId: "dev_1",
            deviceFingerprint: String(repeating: "a", count: 64),
            hubFingerprint: String(repeating: "b", count: 64)
        )
        let bots = [BotSummary(id: "bot_arch", name: "Architect", slug: "architect")]
        store.loadShowcaseState(
            hubs: [hub],
            activeHubId: hub.id,
            connectionStatus: ConnectionStatus(badge: .directLan, rttMs: 5),
            snapshot: CachedHubSnapshot(bots: bots, inbox: .empty),
            eventsBySessionId: [:]
        )

        let outcome = await store.dispatchFromIntent(prompt: "Run migration", botName: "UnknownAgent")
        if case .failed(let hubName, let message) = outcome {
            XCTAssertEqual(hubName, "Studio Hub")
            XCTAssertTrue(message.contains("UnknownAgent"))
        } else {
            XCTFail("Expected .failed outcome for unmatched explicit botName, got \(outcome)")
        }
        XCTAssertTrue(store.snapshot.sessions.isEmpty, "Must not silently create a session for bots.first")
    }

    // MARK: - 3. NousTheme WCAG AA Contrast Assertions (>= 4.5:1)

    func testNousThemeTokensMeetWCAGAAContrastInLightAndDarkModes() {
        let aaMinimum = 4.5

        // Solid button fills vs white foreground text in BOTH Light & Dark modes
        let buttonTokens: [(String, NousThemeTokens.AdaptiveHex)] = [
            ("primaryButtonBg", NousThemeTokens.primaryButtonBg),
            ("okButtonBg", NousThemeTokens.okButtonBg),
            ("warnButtonBg", NousThemeTokens.warnButtonBg),
            ("delegationButtonBg", NousThemeTokens.delegationButtonBg),
            ("dangerButtonFill", NousThemeTokens.dangerButtonFill),
        ]
        for (name, token) in buttonTokens {
            let lightRatio = NousThemeTokens.wcagContrastRatio(
                foregroundHex: NousThemeTokens.white,
                backgroundHex: token.light
            )
            let darkRatio = NousThemeTokens.wcagContrastRatio(
                foregroundHex: NousThemeTokens.white,
                backgroundHex: token.dark
            )
            XCTAssertGreaterThanOrEqual(
                lightRatio, aaMinimum,
                "\(name) Light vs white contrast \(lightRatio) < \(aaMinimum)"
            )
            XCTAssertGreaterThanOrEqual(
                darkRatio, aaMinimum,
                "\(name) Dark vs white contrast \(darkRatio) < \(aaMinimum)"
            )
        }

        // Light Mode 4-step elevation ramp: surfaceElevated (#FFFFFF) must be strictly lighter than surface (#F2F2F7),
        // which must be strictly lighter than surfaceSubtle (#EBEBEF).
        let lightElevatedLum = NousThemeTokens.relativeLuminance(hex: NousThemeTokens.surfaceElevated.light)
        let lightSurfaceLum = NousThemeTokens.relativeLuminance(hex: NousThemeTokens.surface.light)
        let lightSubtleLum = NousThemeTokens.relativeLuminance(hex: NousThemeTokens.surfaceSubtle.light)
        XCTAssertGreaterThan(
            lightElevatedLum, lightSurfaceLum,
            "Light Mode surfaceElevated must be truly elevated (lighter) than surface"
        )
        XCTAssertGreaterThan(
            lightSurfaceLum, lightSubtleLum,
            "Light Mode surface must be lighter than sunken surfaceSubtle"
        )
        XCTAssertEqual(NousThemeTokens.surfaceElevated.light, NousThemeTokens.cardBackground.light)

        // Typography inks on Light canvas/surface/surfaceSubtle and Dark canvas/cardBackground
        let inkTokens: [(String, NousThemeTokens.AdaptiveHex)] = [
            ("inkPrimary", NousThemeTokens.inkPrimary),
            ("inkSecondary", NousThemeTokens.inkSecondary),
            ("inkTertiary", NousThemeTokens.inkTertiary),
            ("inkMuted", NousThemeTokens.inkMuted),
        ]
        for (name, token) in inkTokens {
            let lightCanvas = NousThemeTokens.wcagContrastRatio(
                foregroundHex: token.light,
                foregroundAlpha: token.lightAlpha,
                backgroundHex: NousThemeTokens.canvas.light
            )
            let lightSurface = NousThemeTokens.wcagContrastRatio(
                foregroundHex: token.light,
                foregroundAlpha: token.lightAlpha,
                backgroundHex: NousThemeTokens.surface.light
            )
            let lightSubtle = NousThemeTokens.wcagContrastRatio(
                foregroundHex: token.light,
                foregroundAlpha: token.lightAlpha,
                backgroundHex: NousThemeTokens.surfaceSubtle.light
            )
            let darkCard = NousThemeTokens.wcagContrastRatio(
                foregroundHex: token.dark,
                foregroundAlpha: token.darkAlpha,
                backgroundHex: NousThemeTokens.cardBackground.dark
            )
            XCTAssertGreaterThanOrEqual(lightCanvas, aaMinimum, "\(name) Light on canvas \(lightCanvas) < \(aaMinimum)")
            XCTAssertGreaterThanOrEqual(lightSurface, aaMinimum, "\(name) Light on surface \(lightSurface) < \(aaMinimum)")
            XCTAssertGreaterThanOrEqual(lightSubtle, aaMinimum, "\(name) Light on surfaceSubtle \(lightSubtle) < \(aaMinimum)")
            XCTAssertGreaterThanOrEqual(darkCard, aaMinimum, "\(name) Dark on cardBackground \(darkCard) < \(aaMinimum)")
        }

        // Semantic status text tokens on Light canvas and Dark cardBackground
        let semanticTokens: [(String, NousThemeTokens.AdaptiveHex)] = [
            ("accent", NousThemeTokens.accent),
            ("ok", NousThemeTokens.ok),
            ("warn", NousThemeTokens.warn),
            ("danger", NousThemeTokens.danger),
            ("wakeup", NousThemeTokens.wakeup),
            ("delegation", NousThemeTokens.delegation),
        ]
        for (name, token) in semanticTokens {
            let lightRatio = NousThemeTokens.wcagContrastRatio(
                foregroundHex: token.light,
                backgroundHex: NousThemeTokens.canvas.light
            )
            let darkRatio = NousThemeTokens.wcagContrastRatio(
                foregroundHex: token.dark,
                backgroundHex: NousThemeTokens.cardBackground.dark
            )
            XCTAssertGreaterThanOrEqual(lightRatio, aaMinimum, "\(name) Light on canvas \(lightRatio) < \(aaMinimum)")
            XCTAssertGreaterThanOrEqual(darkRatio, aaMinimum, "\(name) Dark on cardBackground \(darkRatio) < \(aaMinimum)")
        }
    }
}
