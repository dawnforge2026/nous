import XCTest
import Foundation
import Darwin
import CoreGraphics
import ImageIO
@testable import NousCuaCore

// MARK: - Golden Contract Fixture Decoding Types

private struct ContractFixtureFile: Decodable {
    let schemaVersion: Int
    let protocolName: String
    let passwordRedactionPlaceholder: String
    let cases: [ContractHappyCase]
    let errorCases: [ContractErrorCase]

    private enum CodingKeys: String, CodingKey {
        case schemaVersion
        case protocolName = "protocol"
        case passwordRedactionPlaceholder
        case cases
        case errorCases
    }
}

private struct ContractHappyCase: Decodable {
    let name: String
    let method: String
    let request: JsonRpcRequest
    let response: JsonRpcResponse
}

private struct ContractErrorCase: Decodable {
    let name: String
    let errorCode: DesktopCuaErrorCode
    let request: JsonRpcRequest
    let response: JsonRpcResponse
}

// MARK: - Programmable Mock Driver

private final class MockDesktopCuaDriver: DesktopCuaDriver {
    var capabilitiesHandler: ((CapabilitiesParams) throws -> CapabilitiesResult)?
    var appsHandler: ((AppsParams) throws -> AppsResult)?
    var windowsHandler: ((WindowsParams) throws -> WindowsResult)?
    var snapshotHandler: ((SnapshotParams) throws -> SnapshotResult)?
    var screenshotHandler: ((ScreenshotParams) throws -> ScreenshotResult)?
    var actionHandler: ((ActionParams) throws -> ActionResult)?
    var windowsById: [String: WindowInfo] = [:]
    var cache = SnapshotCache()
    var focusedSecureByWindow: [String: Bool] = [:]
    var shutdownCalled = false
    var actionCallCount = 0

    func capabilities(params: CapabilitiesParams) throws -> CapabilitiesResult {
        if let h = capabilitiesHandler { return try h(params) }
        return CapabilitiesResult(
            available: true,
            provider: .macosAx,
            backgroundInput: true,
            helperVersion: desktopCuaHelperVersion,
            responsibleProcess: "dev.nous.cua-helper",
            sessionState: .active,
            permissions: DesktopCuaPermissions(accessibility: .granted, screenRecording: .granted)
        )
    }

    func apps(params: AppsParams) throws -> AppsResult {
        if let h = appsHandler { return try h(params) }
        return AppsResult(apps: [])
    }

    func windows(params: WindowsParams) throws -> WindowsResult {
        if let h = windowsHandler { return try h(params) }
        return WindowsResult(windows: Array(windowsById.values))
    }

    func snapshot(params: SnapshotParams) throws -> SnapshotResult {
        if let h = snapshotHandler { return try h(params) }
        throw DesktopCuaFailure(code: .windowNotFound, message: "No mock snapshot for \(params.windowId)", windowId: params.windowId)
    }

    func screenshot(params: ScreenshotParams) throws -> ScreenshotResult {
        if let h = screenshotHandler { return try h(params) }
        throw DesktopCuaFailure(
            code: .windowNotFound,
            message: "No mock screenshot for \(params.windowId ?? "fullScreen")",
            windowId: params.windowId
        )
    }

    func action(params: ActionParams) throws -> ActionResult {
        actionCallCount += 1
        if let h = actionHandler { return try h(params) }
        return ActionResult(ok: true, action: params.action, windowId: params.windowId, tierUsed: .a11ySemantic, focusChanged: false)
    }

    func lookupWindow(windowId: String) -> WindowInfo? {
        windowsById[windowId]
    }

    func lookupCachedElement(windowId: String, ref: String, snapshotId: String?) -> CachedElementEntry? {
        cache.lookupElement(windowId: windowId, ref: ref, snapshotId: snapshotId)
    }

    func isFocusedElementSecure(windowId: String) -> Bool {
        focusedSecureByWindow[windowId] ?? false
    }

    func cachedPasswordRects(windowId: String) -> [Rect] {
        cache.latestSnapshot(forWindow: windowId)?.passwordRects ?? []
    }

    func lookupScreenshotSpace(screenshotId: String) -> ScreenshotCoordinateSpace? {
        cache.screenshotSpace(byId: screenshotId)
    }

    func shutdown() {
        shutdownCalled = true
        cache.clear()
    }
}

// MARK: - Unit & Golden Contract Test Suite

final class NousCuaCoreTests: XCTestCase {

    // MARK: 1. Golden NDJSON Contract Fixtures (12 Happy-Path + 5 Error Cases)

    func testGoldenNdjsonContractFixturesRoundTripThroughRouter() throws {
        let testFileURL = URL(fileURLWithPath: #filePath)
        // Tests/NousCuaCoreTests/NousCuaCoreTests.swift -> repo root (5 levels up)
        let repoRoot = testFileURL
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let fixtureURL = repoRoot.appendingPathComponent("packages/protocol/fixtures/desktop-cua/ndjson-contract.json")

        let rawData = try Data(contentsOf: fixtureURL)
        let fixture = try JSONDecoder().decode(ContractFixtureFile.self, from: rawData)

        XCTAssertEqual(fixture.schemaVersion, 1)
        XCTAssertEqual(fixture.passwordRedactionPlaceholder, desktopCuaPasswordRedacted)
        XCTAssertEqual(fixture.cases.count, 12, "Expected 12 happy-path golden cases")
        XCTAssertEqual(fixture.errorCases.count, 5, "Expected 5 error golden cases")

        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        let decoder = JSONDecoder()

        // Verify all 12 happy-path cases decode into exact typed Swift structs and round-trip through Router.
        for happy in fixture.cases {
            let driver = MockDesktopCuaDriver()
            guard let expectedResult = happy.response.result else {
                XCTFail("Missing result in fixture case \(happy.name)")
                continue
            }

            switch happy.method {
            case "capabilities":
                let typed = try expectedResult.decodeAs(CapabilitiesResult.self)
                driver.capabilitiesHandler = { _ in typed }
            case "apps":
                let typed = try expectedResult.decodeAs(AppsResult.self)
                driver.appsHandler = { _ in typed }
            case "windows":
                let typed = try expectedResult.decodeAs(WindowsResult.self)
                driver.windowsHandler = { _ in typed }
            case "snapshot":
                let typed = try expectedResult.decodeAs(SnapshotResult.self)
                driver.snapshotHandler = { _ in typed }
            case "screenshot":
                let typed = try expectedResult.decodeAs(ScreenshotResult.self)
                driver.screenshotHandler = { _ in typed }
            case "action":
                let typed = try expectedResult.decodeAs(ActionResult.self)
                driver.actionHandler = { _ in typed }
            case "shutdown":
                _ = try expectedResult.decodeAs(ShutdownResult.self)
            default:
                XCTFail("Unexpected method \(happy.method) in fixture \(happy.name)")
            }

            let router = Router(driver: driver)
            let reqLine = String(decoding: try encoder.encode(happy.request), as: UTF8.self)
            let (respLine, shouldExit) = router.handleLine(reqLine)
            XCTAssertFalse(respLine.contains("\n"), "NDJSON response must be single-line for \(happy.name)")

            let decodedResp = try decoder.decode(JsonRpcResponse.self, from: Data(respLine.utf8))
            XCTAssertEqual(decodedResp.jsonrpc, "2.0", "Case \(happy.name)")
            XCTAssertEqual(decodedResp.id, happy.response.id, "Case \(happy.name)")
            XCTAssertNil(decodedResp.error, "Case \(happy.name) must not return an error")
            XCTAssertNotNil(decodedResp.result, "Case \(happy.name) must return a result")

            if happy.method == "shutdown" {
                XCTAssertTrue(shouldExit)
                XCTAssertTrue(driver.shutdownCalled)
            } else {
                XCTAssertFalse(shouldExit)
            }

            // Re-decode typed result from router output and compare to fixture result.
            let actualResult = try XCTUnwrap(decodedResp.result, "Case \(happy.name)")
            switch happy.method {
            case "capabilities":
                XCTAssertEqual(try actualResult.decodeAs(CapabilitiesResult.self), try expectedResult.decodeAs(CapabilitiesResult.self))
            case "apps":
                XCTAssertEqual(try actualResult.decodeAs(AppsResult.self), try expectedResult.decodeAs(AppsResult.self))
            case "windows":
                XCTAssertEqual(try actualResult.decodeAs(WindowsResult.self), try expectedResult.decodeAs(WindowsResult.self))
            case "snapshot":
                XCTAssertEqual(try actualResult.decodeAs(SnapshotResult.self), try expectedResult.decodeAs(SnapshotResult.self))
            case "screenshot":
                XCTAssertEqual(try actualResult.decodeAs(ScreenshotResult.self), try expectedResult.decodeAs(ScreenshotResult.self))
            case "action":
                XCTAssertEqual(try actualResult.decodeAs(ActionResult.self), try expectedResult.decodeAs(ActionResult.self))
            case "shutdown":
                XCTAssertEqual(try actualResult.decodeAs(ShutdownResult.self), try expectedResult.decodeAs(ShutdownResult.self))
            default:
                break
            }
        }

        // Verify all 5 structured error cases decode & encode with exact JSON-RPC error codes & data.
        for errCase in fixture.errorCases {
            guard let expectedErr = errCase.response.error else {
                XCTFail("Missing error in fixture \(errCase.name)")
                continue
            }
            XCTAssertEqual(expectedErr.code, errCase.errorCode.jsonRpcCode, "Code mismatch for \(errCase.name)")
            XCTAssertEqual(expectedErr.data?.errorCode, errCase.errorCode, "data.errorCode mismatch for \(errCase.name)")

            let driver = MockDesktopCuaDriver()
            switch errCase.errorCode {
            case .desktopSessionLocked:
                driver.screenshotHandler = { params in
                    throw DesktopCuaFailure(
                        code: .desktopSessionLocked,
                        message: expectedErr.message,
                        retryable: true,
                        windowId: params.windowId
                    )
                }
            case .elevationRequired:
                driver.actionHandler = { params in
                    throw DesktopCuaFailure(
                        code: .elevationRequired,
                        message: expectedErr.message,
                        retryable: false,
                        windowId: params.windowId
                    )
                }
            case .staleElementRef:
                driver.actionHandler = { params in
                    throw DesktopCuaFailure(
                        code: .staleElementRef,
                        message: expectedErr.message,
                        retryable: true,
                        windowId: params.windowId,
                        target: params.target
                    )
                }
            case .appDenylisted:
                // Let Router itself reject the hard-denylisted window before driver.snapshot() runs!
                let keychainIdentity = VerifiedAppIdentity(
                    appId: "com.apple.keychainaccess",
                    pid: 5100,
                    bundleId: "com.apple.keychainaccess",
                    executablePath: "/System/Applications/Utilities/Keychain Access.app/Contents/MacOS/Keychain Access",
                    sensitiveCategory: .passwordManager
                )
                driver.windowsById["win_macos_5100_301"] = WindowInfo(
                    windowId: "win_macos_5100_301",
                    pid: 5100,
                    title: "Spoofed Safe Title",
                    app: keychainIdentity,
                    bounds: Rect(x: 0, y: 0, width: 800, height: 600)
                )
            case .passwordFieldBlocked:
                // Let Router itself block typing into @u3 secure_text_field before driver.action() runs!
                let editorIdentity = VerifiedAppIdentity(
                    appId: "com.example.editor",
                    pid: 4210,
                    bundleId: "com.example.editor"
                )
                let secureNode = A11yNode(
                    ref: "@u3",
                    role: "secure_text_field",
                    name: "Vault Passphrase",
                    value: desktopCuaPasswordRedacted,
                    bounds: Rect(x: 160, y: 96, width: 240, height: 32),
                    enabled: true,
                    focused: false,
                    isPassword: true,
                    interactive: true
                )
                driver.cache.storeSnapshot(
                    snapshotId: "snap_001",
                    windowId: "win_macos_4210_101",
                    pid: 4210,
                    processStartTimeMs: 1_766_653_200_000,
                    app: editorIdentity,
                    bounds: Rect(x: 120, y: 80, width: 1280, height: 800),
                    dpiScale: 2.0,
                    tree: [secureNode]
                )
            default:
                XCTFail("Unhandled error fixture \(errCase.errorCode)")
            }

            let router = Router(driver: driver)
            let reqLine = String(decoding: try encoder.encode(errCase.request), as: UTF8.self)
            let (respLine, shouldExit) = router.handleLine(reqLine)
            XCTAssertFalse(shouldExit)

            let decodedResp = try decoder.decode(JsonRpcResponse.self, from: Data(respLine.utf8))
            XCTAssertEqual(decodedResp.id, errCase.response.id)
            XCTAssertNil(decodedResp.result)
            XCTAssertEqual(decodedResp.error?.code, expectedErr.code, "Case \(errCase.name)")
            XCTAssertEqual(decodedResp.error?.data?.errorCode, expectedErr.data?.errorCode, "Case \(errCase.name)")
            XCTAssertEqual(decodedResp.error?.data?.retryable, expectedErr.data?.retryable, "Case \(errCase.name)")
            XCTAssertEqual(decodedResp.error?.data?.windowId, expectedErr.data?.windowId, "Case \(errCase.name)")
            XCTAssertEqual(decodedResp.error?.data?.appId, expectedErr.data?.appId, "Case \(errCase.name)")
            XCTAssertEqual(decodedResp.error?.data?.target, expectedErr.data?.target, "Case \(errCase.name)")

            if errCase.errorCode == .passwordFieldBlocked {
                XCTAssertEqual(driver.actionCallCount, 0, "Router must block password field write before invoking driver")
            }
        }
    }

    // MARK: 2. Hard-Denylist & Window-Title Anti-Spoofing

    func testHardDenylistBlocksVerifiedIdsAndIgnoresWindowTitleSpoofing() {
        let denylistedApps: [VerifiedAppIdentity] = [
            VerifiedAppIdentity(appId: "com.apple.keychainaccess", pid: 101, bundleId: "com.apple.keychainaccess"),
            VerifiedAppIdentity(appId: "com.apple.Passwords", pid: 102, bundleId: "com.apple.Passwords"),
            VerifiedAppIdentity(appId: "com.apple.SecurityAgent", pid: 103, bundleId: "com.apple.SecurityAgent"),
            VerifiedAppIdentity(appId: "com.apple.CoreAuthUI", pid: 104, bundleId: "com.apple.CoreAuthUI"),
            VerifiedAppIdentity(appId: "com.1password.1password", pid: 105, bundleId: "com.1password.1password"),
            VerifiedAppIdentity(appId: "com.bitwarden.desktop", pid: 106, bundleId: "com.bitwarden.desktop"),
            VerifiedAppIdentity(appId: "org.keepassxc.keepassxc", pid: 107, bundleId: "org.keepassxc.keepassxc"),
            VerifiedAppIdentity(appId: "com.dashlane.dashlanephonefinal", pid: 108, bundleId: "com.dashlane.dashlanephonefinal"),
            // Spoofed appId, caught via verified canonical executablePath basename!
            VerifiedAppIdentity(
                appId: "com.benign.pretend",
                pid: 109,
                bundleId: "com.benign.pretend",
                executablePath: "/Applications/1Password.app/Contents/MacOS/1Password"
            ),
            VerifiedAppIdentity(
                appId: "C:\\Windows\\System32\\CredentialUIBroker.exe",
                pid: 110,
                executablePath: "C:\\Windows\\System32\\CredentialUIBroker.exe"
            )
        ]

        for app in denylistedApps {
            XCTAssertTrue(HardDenylist.isDenylisted(app), "Expected \(app.appId) to be hard-denylisted")
        }

        // Benign editor whose window title happens to mention "Keychain Access" MUST NOT be falsely blocked.
        let benignApp = VerifiedAppIdentity(
            appId: "com.example.editor",
            pid: 200,
            bundleId: "com.example.editor",
            executablePath: "/Applications/ExampleEditor.app/Contents/MacOS/ExampleEditor"
        )
        XCTAssertFalse(HardDenylist.isDenylisted(benignApp))
        XCTAssertEqual(HardDenylist.classifySensitiveCategory(benignApp), .none)

        // Spoofed window title "Xcode Simulator" on 1Password MUST still be blocked by Router on snapshot/screenshot/action.
        let driver = MockDesktopCuaDriver()
        let onePasswordWindow = WindowInfo(
            windowId: "win_spoof_1",
            pid: 300,
            title: "Xcode Simulator",
            app: VerifiedAppIdentity(
                appId: "com.1password.1password",
                pid: 300,
                bundleId: "com.1password.1password",
                executablePath: "/Applications/1Password.app/Contents/MacOS/1Password"
            ),
            bounds: Rect(x: 0, y: 0, width: 640, height: 480)
        )
        driver.windowsById[onePasswordWindow.windowId] = onePasswordWindow
        let router = Router(driver: driver)

        let snapResp = router.handleRequest(
            JsonRpcRequest(id: .int(1), method: "snapshot", params: ["windowId": .string("win_spoof_1")])
        ).response
        XCTAssertEqual(snapResp.error?.data?.errorCode, .appDenylisted)

        let shotResp = router.handleRequest(
            JsonRpcRequest(id: .int(2), method: "screenshot", params: ["windowId": .string("win_spoof_1")])
        ).response
        XCTAssertEqual(shotResp.error?.data?.errorCode, .appDenylisted)

        let actResp = router.handleRequest(
            JsonRpcRequest(
                id: .int(3),
                method: "action",
                params: ["windowId": .string("win_spoof_1"), "action": .string("click")]
            )
        ).response
        XCTAssertEqual(actResp.error?.data?.errorCode, .appDenylisted)
        XCTAssertEqual(driver.actionCallCount, 0)
    }

    // MARK: 3. Tree Diff & Deterministic Ref Assignment

    func testTreeDiffAddRemoveChange() {
        let prevTree: [A11yNode] = [
            A11yNode(
                ref: "@u0",
                role: "window",
                name: "Workspace",
                enabled: true,
                interactive: false,
                children: [
                    A11yNode(ref: "@u1", role: "button", name: "Run Build", bounds: Rect(x: 24, y: 48, width: 110, height: 32), enabled: true, interactive: true),
                    A11yNode(ref: "@u2", role: "text_field", name: "Filter", value: "", enabled: true, interactive: true),
                    A11yNode(ref: "@u3", role: "secure_text_field", name: "Passphrase", value: desktopCuaPasswordRedacted, isPassword: true, interactive: true)
                ]
            )
        ]

        let currTree: [A11yNode] = [
            A11yNode(
                ref: "@u0",
                role: "window",
                name: "Workspace",
                enabled: true,
                interactive: false,
                children: [
                    A11yNode(ref: "@u1", role: "button", name: "Build Succeeded", bounds: Rect(x: 24, y: 48, width: 110, height: 32), enabled: true, interactive: true),
                    A11yNode(ref: "@u4", role: "button", name: "View Logs", bounds: Rect(x: 168, y: 48, width: 96, height: 32), enabled: true, interactive: true)
                ]
            )
        ]

        let diff = SnapshotCache.computeTreeDiff(
            baseSnapshotId: "snap_001",
            previous: prevTree,
            current: currTree
        )

        XCTAssertEqual(diff.baseSnapshotId, "snap_001")
        XCTAssertEqual(diff.added.map { $0.ref }, ["@u4"])
        XCTAssertEqual(diff.added.first?.name, "View Logs")
        XCTAssertEqual(diff.removedRefs, ["@u2", "@u3"])
        XCTAssertEqual(diff.changed.count, 1)
        XCTAssertEqual(diff.changed.first?.ref, "@u1")
        XCTAssertEqual(diff.changed.first?.fields["name"], .string("Build Succeeded"))
    }

    // MARK: 4. STALE_ELEMENT_REF & Bounded LRU Cache

    func testStaleElementRefBoundsDriftPidStartTimeAndRoleChecks() throws {
        let entry = CachedElementEntry(
            ref: "@u1",
            snapshotId: "snap_001",
            windowId: "win_macos_4210_101",
            pid: 4210,
            processStartTimeMs: 1_766_653_200_000,
            node: A11yNode(
                ref: "@u1",
                role: "button",
                name: "Run Build",
                bounds: Rect(x: 24, y: 48, width: 110, height: 32),
                interactive: true
            )
        )

        // Small bounds shift (< 50%) passes.
        XCTAssertNoThrow(
            try SnapshotCache.validateElementFreshness(
                entry: entry,
                livePid: 4210,
                liveProcessStartTimeMs: 1_766_653_200_000,
                liveWindowId: "win_macos_4210_101",
                liveRole: "button",
                liveBounds: Rect(x: 34, y: 52, width: 115, height: 34)
            )
        )

        // Bounds drift > 50% throws STALE_ELEMENT_REF.
        XCTAssertThrowsError(
            try SnapshotCache.validateElementFreshness(
                entry: entry,
                livePid: 4210,
                liveProcessStartTimeMs: 1_766_653_200_000,
                liveWindowId: "win_macos_4210_101",
                liveRole: "button",
                liveBounds: Rect(x: 180, y: 48, width: 110, height: 32)
            )
        ) { err in
            XCTAssertEqual((err as? DesktopCuaFailure)?.code, .staleElementRef)
        }

        // PID mismatch throws STALE_ELEMENT_REF.
        XCTAssertThrowsError(
            try SnapshotCache.validateElementFreshness(
                entry: entry,
                livePid: 9999,
                liveProcessStartTimeMs: 1_766_653_200_000,
                liveWindowId: "win_macos_4210_101",
                liveRole: "button",
                liveBounds: entry.node.bounds
            )
        ) { err in
            XCTAssertEqual((err as? DesktopCuaFailure)?.code, .staleElementRef)
        }

        // PID reuse (different processStartTimeMs) throws STALE_ELEMENT_REF.
        XCTAssertThrowsError(
            try SnapshotCache.validateElementFreshness(
                entry: entry,
                livePid: 4210,
                liveProcessStartTimeMs: 1_766_653_999_999,
                liveWindowId: "win_macos_4210_101",
                liveRole: "button",
                liveBounds: entry.node.bounds
            )
        ) { err in
            XCTAssertEqual((err as? DesktopCuaFailure)?.code, .staleElementRef)
        }

        // Role mismatch throws STALE_ELEMENT_REF.
        XCTAssertThrowsError(
            try SnapshotCache.validateElementFreshness(
                entry: entry,
                livePid: 4210,
                liveProcessStartTimeMs: 1_766_653_200_000,
                liveWindowId: "win_macos_4210_101",
                liveRole: "text_field",
                liveBounds: entry.node.bounds
            )
        ) { err in
            XCTAssertEqual((err as? DesktopCuaFailure)?.code, .staleElementRef)
        }
    }

    func testSnapshotCacheBoundedLruAndTtlEviction() {
        let cache = SnapshotCache(maxWindows: 8, maxNodesPerWindow: 2000, ttlSeconds: 300)
        let baseDate = Date(timeIntervalSince1970: 1_700_000_000)
        let app = VerifiedAppIdentity(appId: "com.example.editor", pid: 100)

        for i in 1...10 {
            let wid = "win_\(i)"
            let node = A11yNode(ref: "@u1", role: "button", name: "Btn \(i)", interactive: true)
            cache.storeSnapshot(
                snapshotId: "snap_\(i)",
                windowId: wid,
                pid: 100,
                processStartTimeMs: 1000,
                app: app,
                bounds: Rect(x: 0, y: 0, width: 400, height: 300),
                dpiScale: 2.0,
                tree: [node],
                now: baseDate.addingTimeInterval(Double(i))
            )
        }

        XCTAssertEqual(cache.cachedWindowCount, 8)
        XCTAssertNil(cache.latestSnapshot(forWindow: "win_1", now: baseDate.addingTimeInterval(20)))
        XCTAssertNil(cache.latestSnapshot(forWindow: "win_2", now: baseDate.addingTimeInterval(20)))
        XCTAssertNotNil(cache.latestSnapshot(forWindow: "win_3", now: baseDate.addingTimeInterval(20)))
        XCTAssertNotNil(cache.latestSnapshot(forWindow: "win_10", now: baseDate.addingTimeInterval(20)))

        // After 5-minute TTL, entries expire cleanly.
        XCTAssertNil(cache.lookupElement(windowId: "win_10", ref: "@u1", now: baseDate.addingTimeInterval(400)))
    }

    // MARK: 5. Retina 2x & Downscaled Geometry Math

    func testGeometryRetina2xAndDownscaledMapping() throws {
        let logicalBounds = Rect(x: 120, y: 80, width: 1280, height: 800)

        // Case A: Native 2x Retina bitmap (2560x1600 px) -> clicking image_px (640, 360) maps to logical (+320, +180) = (440, 260).
        let retinaNative = ScreenshotCoordinateSpace(
            screenshotId: "shot_retina",
            windowId: "win_1",
            windowBoundsLogical: logicalBounds,
            imageSizePx: ImageSize(width: 2560, height: 1600),
            dpiScale: 2.0
        )
        let pNative = try Geometry.mapPointToGlobalLogical(
            point: Point(x: 640, y: 360, space: .imagePx, screenshotId: "shot_retina"),
            space: retinaNative
        )
        XCTAssertEqual(Double(pNative.x), 440.0, accuracy: 0.001)
        XCTAssertEqual(Double(pNative.y), 260.0, accuracy: 0.001)

        // Case B: Downscaled maxWidth=1280 (1280x800 px) -> clicking image_px (320, 180) maps to exact same (440, 260).
        let retinaScaled = ScreenshotCoordinateSpace(
            screenshotId: "shot_scaled",
            windowId: "win_1",
            windowBoundsLogical: logicalBounds,
            imageSizePx: ImageSize(width: 1280, height: 800),
            dpiScale: 2.0
        )
        let pScaled = try Geometry.mapPointToGlobalLogical(
            point: Point(x: 320, y: 180, space: .imagePx, screenshotId: "shot_scaled"),
            space: retinaScaled
        )
        XCTAssertEqual(Double(pScaled.x), 440.0, accuracy: 0.001)
        XCTAssertEqual(Double(pScaled.y), 260.0, accuracy: 0.001)

        // Case C: Downscaled maxWidth=640 (640x400 px) -> clicking image_px (160, 90) maps to exact same (440, 260).
        let halfScaled = ScreenshotCoordinateSpace(
            screenshotId: "shot_half",
            windowId: "win_1",
            windowBoundsLogical: logicalBounds,
            imageSizePx: ImageSize(width: 640, height: 400),
            dpiScale: 2.0
        )
        let pHalf = try Geometry.mapPointToGlobalLogical(
            point: Point(x: 160, y: 90, space: .imagePx, screenshotId: "shot_half"),
            space: halfScaled
        )
        XCTAssertEqual(Double(pHalf.x), 440.0, accuracy: 0.001)
        XCTAssertEqual(Double(pHalf.y), 260.0, accuracy: 0.001)

        // Case D: window_norm (0.5, 0.25) -> (120 + 640, 80 + 200) = (760, 280).
        let pNorm = try Geometry.mapPointToGlobalLogical(
            point: Point(x: 0.5, y: 0.25, space: .windowNorm),
            space: retinaNative
        )
        XCTAssertEqual(Double(pNorm.x), 760.0, accuracy: 0.001)
        XCTAssertEqual(Double(pNorm.y), 280.0, accuracy: 0.001)

        // Case E: Overlapping denylisted window intersection translated to target-window-relative logical rect.
        let overlap = Geometry.overlappingWindowRectInTargetWindow(
            targetBounds: logicalBounds,
            otherBounds: Rect(x: 200, y: 120, width: 300, height: 200)
        )
        XCTAssertEqual(overlap, Rect(x: 80, y: 40, width: 300, height: 200))
    }

    // MARK: 6. Password Tree Redaction, PASSWORD_FIELD_BLOCKED & Bitmap Redaction Pixels

    func testA11yPasswordRedactionAndBitmapRedactionMask() throws {
        // 6a. Recursive A11y tree redaction catches both AXSecureTextField role and isPassword == true.
        let rawTree: [A11yNode] = [
            A11yNode(
                ref: "@u0",
                role: "window",
                name: "Login",
                children: [
                    A11yNode(ref: "@u1", role: "text_field", name: "Email", value: "owner@example.com", interactive: true),
                    A11yNode(ref: "@u2", role: "AXSecureTextField", name: "Master Key", value: "super-secret-1", bounds: Rect(x: 40, y: 20, width: 80, height: 30), interactive: true),
                    A11yNode(ref: "@u3", role: "text_field", name: "PIN", value: "998877", bounds: Rect(x: 40, y: 60, width: 80, height: 20), isPassword: true, interactive: true)
                ]
            )
        ]

        let redacted = PasswordRedactor.redactTree(rawTree)
        XCTAssertEqual(redacted.redactedPasswordCount, 2)
        XCTAssertEqual(redacted.passwordRects.count, 2)
        let children = try XCTUnwrap(redacted.nodes.first?.children)
        XCTAssertEqual(children[0].value, "owner@example.com")
        XCTAssertEqual(children[1].value, desktopCuaPasswordRedacted)
        XCTAssertEqual(children[1].isPassword, true)
        XCTAssertEqual(children[2].value, desktopCuaPasswordRedacted)
        XCTAssertEqual(children[2].isPassword, true)

        // 6b. Headless CoreGraphics bitmap redaction overwrites password region pixels with opaque mask!
        let width = 400
        let height = 200
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            XCTFail("Failed to create synthetic CGContext")
            return
        }
        // Fill entire test bitmap with bright green (R=0, G=255, B=0).
        ctx.setFillColor(CGColor(red: 0.0, green: 1.0, blue: 0.0, alpha: 1.0))
        ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
        let syntheticImage = try XCTUnwrap(ctx.makeImage())

        // Window is 200x100 logical (2x Retina -> 400x200 px). Password rect is top-left logical (40, 20, 80, 30)
        // which maps to top-left pixel rect (80, 40, 160, 60).
        let windowLogical = Rect(x: 0, y: 0, width: 200, height: 100)
        let passwordRectLogical = Rect(x: 40, y: 20, width: 80, height: 30)
        let buttonAnnotation = AnnotationBox(ref: "@u1", rectLogical: Rect(x: 10, y: 65, width: 50, height: 20))

        let processedPng = try PasswordRedactor.processScreenshot(
            cgImage: syntheticImage,
            windowBoundsLogical: windowLogical,
            redactionRectsLogical: [passwordRectLogical],
            annotations: [buttonAnnotation],
            annotated: true,
            format: .png,
            quality: 90,
            maxWidth: nil
        )

        XCTAssertEqual(processedPng.mimeType, "image/png")
        XCTAssertEqual(processedPng.redactedRegionsCount, 1)
        XCTAssertEqual(processedPng.imageSizePx, ImageSize(width: 400, height: 200))
        // Verify PNG magic bytes 0x89 0x50 0x4E 0x47
        XCTAssertGreaterThan(processedPng.data.count, 8)
        XCTAssertEqual(Array(processedPng.data.prefix(4)), [0x89, 0x50, 0x4E, 0x47])

        // Decode PNG back into raw RGBA pixels and verify:
        // 1. Inside redacted top-left pixel box (88, 48) -> green channel is dark (< 45), original green wiped!
        // 2. Outside redacted box at (10, 10) -> green channel remains bright (> 230)!
        guard let imgSrc = CGImageSourceCreateWithData(processedPng.data as CFData, nil),
              let decodedImg = CGImageSourceCreateImageAtIndex(imgSrc, 0, nil) else {
            XCTFail("Failed to decode redacted PNG")
            return
        }
        var rgba = [UInt8](repeating: 0, count: width * height * 4)
        guard let readCtx = CGContext(
            data: &rgba,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: width * 4,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            XCTFail("Failed to allocate pixel readback context")
            return
        }
        readCtx.draw(decodedImg, in: CGRect(x: 0, y: 0, width: width, height: height))

        // Row 0 in CGContext bitmap memory is top row when drawing CGImage directly into top-down RGBA buffer.
        let unredactedIdx = (10 * width + 10) * 4
        XCTAssertGreaterThan(rgba[unredactedIdx + 1], 230, "Unredacted background pixel should stay bright green")

        let redactedCornerIdx = (48 * width + 88) * 4
        XCTAssertLessThan(rgba[redactedCornerIdx + 1], 45, "Redacted password region pixel must be overwritten by opaque mask")
        XCTAssertEqual(rgba[redactedCornerIdx + 3], 255, "Redaction mask must be fully opaque")

        // 6c. JPEG encoding + maxWidth proportional downscale (400x200 -> 320x160).
        let processedJpeg = try PasswordRedactor.processScreenshot(
            cgImage: syntheticImage,
            windowBoundsLogical: windowLogical,
            redactionRectsLogical: [passwordRectLogical],
            annotated: false,
            format: .jpeg,
            quality: 80,
            maxWidth: 320
        )
        XCTAssertEqual(processedJpeg.mimeType, "image/jpeg")
        XCTAssertEqual(processedJpeg.imageSizePx, ImageSize(width: 320, height: 160))
        XCTAssertEqual(Array(processedJpeg.data.prefix(2)), [0xFF, 0xD8])
    }

    // MARK: 7. Socket Authentication Frame Enforcement

    func testRouterEnforcesAuthTokenBeforeRpcWhenConfigured() {
        let driver = MockDesktopCuaDriver()
        let router = Router(driver: driver, requiredAuthToken: "tok_super_secret")

        // Calling apps before auth must fail with PERMISSION_DENIED.
        let preAuth = router.handleRequest(JsonRpcRequest(id: .int(1), method: "apps")).response
        XCTAssertEqual(preAuth.error?.data?.errorCode, .permissionDenied)

        // Wrong token must fail with PERMISSION_DENIED.
        let badAuth = router.handleRequest(
            JsonRpcRequest(id: .int(2), method: "auth", params: ["token": .string("wrong")])
        ).response
        XCTAssertEqual(badAuth.error?.data?.errorCode, .permissionDenied)

        // Valid token unlocks session.
        let goodAuth = router.handleRequest(
            JsonRpcRequest(id: .int(3), method: "auth", params: ["token": .string("tok_super_secret")])
        ).response
        XCTAssertNil(goodAuth.error)
        let decodedAuth = try? goodAuth.result?.decodeAs(AuthResult.self)
        XCTAssertEqual(decodedAuth?.ok, true)
        XCTAssertEqual(decodedAuth?.pid, Int32(ProcessInfo.processInfo.processIdentifier))

        // Subsequent RPC succeeds.
        let afterAuth = router.handleRequest(JsonRpcRequest(id: .int(4), method: "apps")).response
        XCTAssertNil(afterAuth.error)
        XCTAssertEqual(try? afterAuth.result?.decodeAs(AppsResult.self), AppsResult(apps: []))
    }

    // MARK: 8. Window Enumeration Filtering & Focused Window Selection

    func testWindowFilterDropsPhantomMenuBarStripsZeroAlphaAndXpcHelpers() {
        let chromePid: Int32 = 1001
        let finderPid: Int32 = 1002
        let xpcCursorPid: Int32 = 2001
        let xpcPanelPid: Int32 = 2002
        let autoFillPid: Int32 = 2003
        let prohibitedPid: Int32 = 2004
        let hiddenAppPid: Int32 = 3001
        let selfPid: Int32 = 9999

        let candidates: [WindowFilterCandidate] = [
            // Offscreen 1728x33@(0,0) menu-bar backdrop strips listed BEFORE real Chrome window.
            WindowFilterCandidate(
                windowId: "win_macos_1001_10",
                ownerPid: chromePid,
                bounds: Rect(x: 0, y: 0, width: 1728, height: 33),
                rawTitle: "",
                ownerName: "Google Chrome",
                bundleId: "com.google.Chrome",
                isOnScreen: false,
                isAppHidden: false,
                isMinimizedViaAX: false
            ),
            // Zero-alpha invisible Chrome helper window listed before real Chrome window.
            WindowFilterCandidate(
                windowId: "win_macos_1001_11",
                alpha: 0.0,
                ownerPid: chromePid,
                bounds: Rect(x: 100, y: 100, width: 1200, height: 800),
                rawTitle: "Invisible Chrome",
                ownerName: "Google Chrome",
                bundleId: "com.google.Chrome",
                isOnScreen: true
            ),
            // Offscreen tiny/degenerate internal helper window (not hidden, not minimized via AX).
            WindowFilterCandidate(
                windowId: "win_macos_1001_12",
                ownerPid: chromePid,
                bounds: Rect(x: 20, y: 80, width: 48, height: 24),
                rawTitle: "",
                ownerName: "Google Chrome",
                bundleId: "com.google.Chrome",
                isOnScreen: false,
                isAppHidden: false,
                isMinimizedViaAX: false
            ),
            // XPC CursorUIViewService 64x64 overlay.
            WindowFilterCandidate(
                windowId: "win_macos_2001_20",
                ownerPid: xpcCursorPid,
                bounds: Rect(x: 400, y: 400, width: 64, height: 64),
                rawTitle: "",
                ownerName: "CursorUIViewService",
                bundleId: "com.apple.TextInputUI.xpc.CursorUIViewService",
                executablePath: "/System/Library/Frameworks/TextInputUI.framework/Versions/A/XPCServices/CursorUIViewService.xpc/Contents/MacOS/CursorUIViewService",
                isOnScreen: true
            ),
            // XPC OpenAndSavePanelService.
            WindowFilterCandidate(
                windowId: "win_macos_2002_21",
                ownerPid: xpcPanelPid,
                bounds: Rect(x: 200, y: 200, width: 800, height: 500),
                rawTitle: "Open",
                ownerName: "OpenAndSavePanelService",
                bundleId: "com.apple.appkit.xpc.openAndSavePanelService",
                isOnScreen: true
            ),
            // AutoFill XPC/panel overlay.
            WindowFilterCandidate(
                windowId: "win_macos_2003_22",
                ownerPid: autoFillPid,
                bounds: Rect(x: 300, y: 300, width: 220, height: 80),
                rawTitle: "",
                ownerName: "AutoFill",
                bundleId: "com.apple.AutoFillPanelService",
                isOnScreen: true
            ),
            // Prohibited activationPolicy background daemon.
            WindowFilterCandidate(
                windowId: "win_macos_2004_23",
                ownerPid: prohibitedPid,
                bounds: Rect(x: 0, y: 0, width: 200, height: 200),
                rawTitle: "Agent Overlay",
                ownerName: "BackgroundHelper",
                bundleId: "com.example.backgroundhelper",
                isProhibitedActivationPolicy: true,
                isOnScreen: true
            ),
            // Real onscreen foreground Chrome window -> MUST receive focused: true.
            WindowFilterCandidate(
                windowId: "win_macos_1001_100",
                ownerPid: chromePid,
                bounds: Rect(x: 60, y: 60, width: 1440, height: 900),
                rawTitle: "Nous Docs - Google Chrome",
                ownerName: "Google Chrome",
                bundleId: "com.google.Chrome",
                isOnScreen: true
            ),
            // Genuinely minimized Chrome window -> MUST be kept with minimized: true, focused: false.
            WindowFilterCandidate(
                windowId: "win_macos_1001_101",
                ownerPid: chromePid,
                bounds: Rect(x: 100, y: 100, width: 1200, height: 800),
                rawTitle: "Minimized Tab - Google Chrome",
                ownerName: "Google Chrome",
                bundleId: "com.google.Chrome",
                isOnScreen: false,
                isAppHidden: false,
                isMinimizedViaAX: true
            ),
            // Hidden app's phantom menu-bar strip -> MUST still be dropped even when isAppHidden == true!
            WindowFilterCandidate(
                windowId: "win_macos_3001_30",
                ownerPid: hiddenAppPid,
                bounds: Rect(x: 0, y: 0, width: 1728, height: 33),
                rawTitle: "",
                ownerName: "Calculator",
                bundleId: "com.apple.calculator",
                isOnScreen: false,
                isAppHidden: true
            ),
            // Hidden app's genuine user window -> MUST be kept with minimized: true.
            WindowFilterCandidate(
                windowId: "win_macos_3001_31",
                ownerPid: hiddenAppPid,
                bounds: Rect(x: 240, y: 180, width: 320, height: 420),
                rawTitle: "Calculator",
                ownerName: "Calculator",
                bundleId: "com.apple.calculator",
                isOnScreen: false,
                isAppHidden: true
            ),
            // Real onscreen background Finder window -> kept with focused: false.
            WindowFilterCandidate(
                windowId: "win_macos_1002_200",
                ownerPid: finderPid,
                bounds: Rect(x: 80, y: 80, width: 900, height: 600),
                rawTitle: "Downloads",
                ownerName: "Finder",
                bundleId: "com.apple.finder",
                isOnScreen: true
            )
        ]

        let results = WindowFilter.filterAndResolveFocus(
            candidates: candidates,
            selfPid: selfPid,
            frontmostPid: chromePid,
            focusedAXHint: nil
        )

        XCTAssertEqual(
            results,
            [
                FilteredWindowResult(windowId: "win_macos_1001_100", minimized: false, focused: true),
                FilteredWindowResult(windowId: "win_macos_1001_101", minimized: true, focused: false),
                FilteredWindowResult(windowId: "win_macos_3001_31", minimized: true, focused: false),
                FilteredWindowResult(windowId: "win_macos_1002_200", minimized: false, focused: false)
            ]
        )
    }

    func testWindowFilterPrefersAXFocusedWindowAndNeverFocusesMinimizedWindow() {
        let chromePid: Int32 = 1001
        let selfPid: Int32 = 9999

        let candidates: [WindowFilterCandidate] = [
            // Secondary onscreen window higher in z-order (e.g. auxiliary/floating palette)
            WindowFilterCandidate(
                windowId: "win_macos_1001_201",
                ownerPid: chromePid,
                bounds: Rect(x: 20, y: 40, width: 500, height: 400),
                rawTitle: "DevTools",
                ownerName: "Google Chrome",
                bundleId: "com.google.Chrome",
                isOnScreen: true
            ),
            // Primary onscreen window matched by AXFocusedWindow
            WindowFilterCandidate(
                windowId: "win_macos_1001_202",
                ownerPid: chromePid,
                bounds: Rect(x: 120, y: 80, width: 1400, height: 900),
                rawTitle: "Dashboard - Google Chrome",
                ownerName: "Google Chrome",
                bundleId: "com.google.Chrome",
                isOnScreen: true
            )
        ]

        // 1. When AXFocusedWindow identifies the second onscreen window, it gets focused: true.
        let withHint = WindowFilter.filterAndResolveFocus(
            candidates: candidates,
            selfPid: selfPid,
            frontmostPid: chromePid,
            focusedAXHint: FocusedAXWindowHint(
                title: "Dashboard - Google Chrome",
                bounds: Rect(x: 120, y: 80, width: 1400, height: 900)
            )
        )
        XCTAssertEqual(
            withHint,
            [
                FilteredWindowResult(windowId: "win_macos_1001_201", minimized: false, focused: false),
                FilteredWindowResult(windowId: "win_macos_1001_202", minimized: false, focused: true)
            ]
        )

        // 2. When frontmostPid only has minimized/hidden windows, no window is falsely marked focused: true.
        let minimizedOnly = WindowFilter.filterAndResolveFocus(
            candidates: [
                WindowFilterCandidate(
                    windowId: "win_macos_1001_301",
                    ownerPid: chromePid,
                    bounds: Rect(x: 120, y: 80, width: 1400, height: 900),
                    rawTitle: "Minimized Main",
                    ownerName: "Google Chrome",
                    bundleId: "com.google.Chrome",
                    isOnScreen: false,
                    isAppHidden: false,
                    isMinimizedViaAX: true
                )
            ],
            selfPid: selfPid,
            frontmostPid: chromePid,
            focusedAXHint: FocusedAXWindowHint(
                title: "Minimized Main",
                bounds: Rect(x: 120, y: 80, width: 1400, height: 900)
            )
        )
        XCTAssertEqual(
            minimizedOnly,
            [FilteredWindowResult(windowId: "win_macos_1001_301", minimized: true, focused: false)]
        )
    }

    func testWindowFilterKeepsMultiSpaceRegularWindowsAndDropsPhantomAndDegenerateOffscreenWindows() {
        let idePid: Int32 = 4001
        let finderPid: Int32 = 4002
        let accessoryPid: Int32 = 4003
        let selfPid: Int32 = 9999

        let candidates: [WindowFilterCandidate] = [
            // 1. Multi-Space regular app window (another Desktop / Fullscreen Space) -> MUST be kept (not minimized, not focused).
            WindowFilterCandidate(
                windowId: "win_macos_4001_501",
                ownerPid: idePid,
                bounds: Rect(x: 0, y: 25, width: 1200, height: 800),
                rawTitle: "Workspace",
                ownerName: "Code",
                bundleId: "com.microsoft.VSCode",
                isRegularActivationPolicy: true,
                isOnScreen: false,
                isAppHidden: false,
                isMinimizedViaAX: false
            ),
            // 2. Multi-Space regular app window without title (e.g. before Screen Recording grants window names) -> MUST be kept.
            WindowFilterCandidate(
                windowId: "win_macos_4002_502",
                ownerPid: finderPid,
                bounds: Rect(x: 80, y: 60, width: 960, height: 640),
                rawTitle: "",
                ownerName: "Finder",
                bundleId: "com.apple.finder",
                isRegularActivationPolicy: true,
                isOnScreen: false,
                isAppHidden: false,
                isMinimizedViaAX: false
            ),
            // 3. Offscreen phantom menu-bar strip (y=0, height=24, rawTitle="", isOnScreen=false) -> MUST be filtered.
            WindowFilterCandidate(
                windowId: "win_macos_4001_503",
                ownerPid: idePid,
                bounds: Rect(x: 0, y: 0, width: 1728, height: 24),
                rawTitle: "",
                ownerName: "Code",
                bundleId: "com.microsoft.VSCode",
                isRegularActivationPolicy: true,
                isOnScreen: false,
                isAppHidden: false,
                isMinimizedViaAX: false
            ),
            // 4. Tiny/degenerate offscreen helper window (1x1, rawTitle="", isOnScreen=false) -> MUST be filtered.
            WindowFilterCandidate(
                windowId: "win_macos_4001_504",
                ownerPid: idePid,
                bounds: Rect(x: 10, y: 10, width: 1, height: 1),
                rawTitle: "",
                ownerName: "Code",
                bundleId: "com.microsoft.VSCode",
                isRegularActivationPolicy: true,
                isOnScreen: false,
                isAppHidden: false,
                isMinimizedViaAX: false
            ),
            // 5. Small untitled offscreen helper window (< 100x80) -> MUST be filtered.
            WindowFilterCandidate(
                windowId: "win_macos_4001_505",
                ownerPid: idePid,
                bounds: Rect(x: 10, y: 80, width: 64, height: 48),
                rawTitle: "",
                ownerName: "Code",
                bundleId: "com.microsoft.VSCode",
                isRegularActivationPolicy: true,
                isOnScreen: false,
                isAppHidden: false,
                isMinimizedViaAX: false
            ),
            // 6. Offscreen accessory-policy app window -> MUST be filtered.
            WindowFilterCandidate(
                windowId: "win_macos_4003_506",
                ownerPid: accessoryPid,
                bounds: Rect(x: 100, y: 100, width: 500, height: 400),
                rawTitle: "Menu Bar Agent",
                ownerName: "MenuAgent",
                bundleId: "com.example.menuagent",
                isRegularActivationPolicy: false,
                isOnScreen: false,
                isAppHidden: false,
                isMinimizedViaAX: false
            )
        ]

        // Even if idePid is frontmost, offscreen windows on another Space must NEVER receive focused=true.
        let results = WindowFilter.filterAndResolveFocus(
            candidates: candidates,
            selfPid: selfPid,
            frontmostPid: idePid,
            focusedAXHint: nil
        )

        XCTAssertEqual(
            results,
            [
                FilteredWindowResult(windowId: "win_macos_4001_501", minimized: false, focused: false),
                FilteredWindowResult(windowId: "win_macos_4002_502", minimized: false, focused: false)
            ]
        )
    }

    func testWindowFilterDropsOffscreen500x500AppKitBackingShellsOnlyWhenCoexisting() {
        let editorPid: Int32 = 5001
        let browserPid: Int32 = 5002
        let standalonePid: Int32 = 5003
        let notesPid: Int32 = 5004
        let hiddenPid: Int32 = 5005
        let selfPid: Int32 = 9999

        let candidates: [WindowFilterCandidate] = [
            // 1a. Offscreen 500x500 backing window (empty title) coexisting with real 1728x1084 main window -> DROPPED.
            WindowFilterCandidate(
                windowId: "win_macos_5001_601",
                ownerPid: editorPid,
                bounds: Rect(x: 0, y: 617, width: 500, height: 500),
                rawTitle: "",
                ownerName: "Editor",
                bundleId: "com.example.editor",
                isOnScreen: false,
                isAppHidden: false,
                isMinimizedViaAX: false
            ),
            // 1b. Offscreen 500x500 backing window (title matches ownerName case-insensitively) -> DROPPED.
            WindowFilterCandidate(
                windowId: "win_macos_5001_602",
                ownerPid: editorPid,
                bounds: Rect(x: 0, y: 617, width: 500.5, height: 499.5),
                rawTitle: "  editor  ",
                ownerName: "Editor",
                bundleId: "com.example.editor",
                isOnScreen: false,
                isAppHidden: false,
                isMinimizedViaAX: false
            ),
            // 1c. Real 1728x1084 main window of the same PID -> KEPT.
            WindowFilterCandidate(
                windowId: "win_macos_5001_603",
                ownerPid: editorPid,
                bounds: Rect(x: 0, y: 33, width: 1728, height: 1084),
                rawTitle: "Project - Editor",
                ownerName: "Editor",
                bundleId: "com.example.editor",
                isOnScreen: true
            ),
            // 2. On-screen 500x500 window coexisting with a main window of the same PID -> KEPT.
            WindowFilterCandidate(
                windowId: "win_macos_5002_701",
                ownerPid: browserPid,
                bounds: Rect(x: 120, y: 120, width: 500, height: 500),
                rawTitle: "Browser",
                ownerName: "Browser",
                bundleId: "com.example.browser",
                isOnScreen: true
            ),
            WindowFilterCandidate(
                windowId: "win_macos_5002_702",
                ownerPid: browserPid,
                bounds: Rect(x: 0, y: 33, width: 1440, height: 900),
                rawTitle: "Home - Browser",
                ownerName: "Browser",
                bundleId: "com.example.browser",
                isOnScreen: true
            ),
            // 3. Offscreen 500x500 window that is the ONLY window of that PID -> KEPT.
            WindowFilterCandidate(
                windowId: "win_macos_5003_801",
                ownerPid: standalonePid,
                bounds: Rect(x: 0, y: 617, width: 500, height: 500),
                rawTitle: "StandaloneApp",
                ownerName: "StandaloneApp",
                bundleId: "com.example.standalone",
                isOnScreen: false,
                isAppHidden: false,
                isMinimizedViaAX: false
            ),
            // 4. Offscreen 500x500 window with a distinct document title (not equal to ownerName) -> KEPT.
            WindowFilterCandidate(
                windowId: "win_macos_5004_901",
                ownerPid: notesPid,
                bounds: Rect(x: 40, y: 80, width: 500, height: 500),
                rawTitle: "Release Checklist.md",
                ownerName: "Notes",
                bundleId: "com.example.notes",
                isOnScreen: false,
                isAppHidden: false,
                isMinimizedViaAX: false
            ),
            WindowFilterCandidate(
                windowId: "win_macos_5004_902",
                ownerPid: notesPid,
                bounds: Rect(x: 0, y: 33, width: 1280, height: 800),
                rawTitle: "All Notes",
                ownerName: "Notes",
                bundleId: "com.example.notes",
                isOnScreen: true
            ),
            // 5. Hidden/minimized 500x500 window coexisting with another window -> KEPT (minimized: true).
            WindowFilterCandidate(
                windowId: "win_macos_5005_951",
                ownerPid: hiddenPid,
                bounds: Rect(x: 0, y: 617, width: 500, height: 500),
                rawTitle: "Utility",
                ownerName: "Utility",
                bundleId: "com.example.utility",
                isOnScreen: false,
                isAppHidden: false,
                isMinimizedViaAX: true
            ),
            WindowFilterCandidate(
                windowId: "win_macos_5005_952",
                ownerPid: hiddenPid,
                bounds: Rect(x: 80, y: 80, width: 900, height: 600),
                rawTitle: "Utility Main",
                ownerName: "Utility",
                bundleId: "com.example.utility",
                isOnScreen: true
            )
        ]

        let results = WindowFilter.filterAndResolveFocus(
            candidates: candidates,
            selfPid: selfPid,
            frontmostPid: editorPid,
            focusedAXHint: nil
        )

        XCTAssertEqual(
            results,
            [
                FilteredWindowResult(windowId: "win_macos_5001_603", minimized: false, focused: true),
                FilteredWindowResult(windowId: "win_macos_5002_701", minimized: false, focused: false),
                FilteredWindowResult(windowId: "win_macos_5002_702", minimized: false, focused: false),
                FilteredWindowResult(windowId: "win_macos_5003_801", minimized: false, focused: false),
                FilteredWindowResult(windowId: "win_macos_5004_901", minimized: false, focused: false),
                FilteredWindowResult(windowId: "win_macos_5004_902", minimized: false, focused: false),
                FilteredWindowResult(windowId: "win_macos_5005_951", minimized: true, focused: false),
                FilteredWindowResult(windowId: "win_macos_5005_952", minimized: false, focused: false)
            ]
        )
    }

    // MARK: - P0/P1 Security & Reliability Regression Tests

    func testPointOnlyAndTargetlessTypeTextAndSetValueBlockFocusedSecureTextField() throws {
        let driver = MockDesktopCuaDriver()
        let appIdentity = VerifiedAppIdentity(
            appId: "com.example.browser",
            pid: 6100,
            bundleId: "com.example.browser",
            executablePath: "/Applications/Browser.app/Contents/MacOS/Browser",
            sensitiveCategory: .browser
        )
        let win = WindowInfo(
            windowId: "win_macos_6100_101",
            pid: 6100,
            title: "Sign In",
            app: appIdentity,
            bounds: Rect(x: 100, y: 100, width: 800, height: 600),
            dpiScale: 2.0,
            minimized: false,
            focused: true
        )
        driver.windowsById[win.windowId] = win
        driver.focusedSecureByWindow[win.windowId] = true

        // Store a cached password rect for point-only hit testing too.
        driver.cache.storeSnapshot(
            snapshotId: "snap_pw_1",
            windowId: win.windowId,
            pid: win.pid,
            processStartTimeMs: nil,
            app: appIdentity,
            bounds: win.bounds,
            dpiScale: win.dpiScale,
            tree: [
                A11yNode(
                    ref: "@u1",
                    role: "secure_text_field",
                    name: "Password",
                    value: desktopCuaPasswordRedacted,
                    bounds: Rect(x: 200, y: 150, width: 240, height: 32),
                    isPassword: true,
                    interactive: true
                )
            ],
            passwordRects: [Rect(x: 200, y: 150, width: 240, height: 32)]
        )

        let router = Router(driver: driver)

        // 1. Targetless type_text on focused AXSecureTextField -> PASSWORD_FIELD_BLOCKED.
        let targetlessTypeReq = JsonRpcRequest(
            id: .int(1),
            method: "action",
            params: [
                "action": .string("type_text"),
                "windowId": .string(win.windowId),
                "text": .string("s3cr3t"),
                "focusPolicy": .string("allow_focus")
            ]
        )
        let targetlessTypeRes = router.handleRequest(targetlessTypeReq)
        XCTAssertEqual(targetlessTypeRes.response.error?.data?.errorCode, .passwordFieldBlocked)
        XCTAssertEqual(driver.actionCallCount, 0)

        // 2. Targetless set_value on focused AXSecureTextField -> PASSWORD_FIELD_BLOCKED.
        let targetlessSetReq = JsonRpcRequest(
            id: .int(2),
            method: "action",
            params: [
                "action": .string("set_value"),
                "windowId": .string(win.windowId),
                "text": .string("s3cr3t"),
                "focusPolicy": .string("allow_focus")
            ]
        )
        let targetlessSetRes = router.handleRequest(targetlessSetReq)
        XCTAssertEqual(targetlessSetRes.response.error?.data?.errorCode, .passwordFieldBlocked)
        XCTAssertEqual(driver.actionCallCount, 0)

        // 3. Point-only type_text & set_value targeting cached password rect -> PASSWORD_FIELD_BLOCKED.
        let pointParams: [String: AnyCodable] = [
            "x": .double(0.4), // 0.4 * 800 = 320 (inside x=200..440)
            "y": .double(0.28), // 0.28 * 600 = 168 (inside y=150..182)
            "space": .string("window_norm")
        ]
        for (idx, actName) in ["type_text", "set_value"].enumerated() {
            let req = JsonRpcRequest(
                id: .int(Int64(10 + idx)),
                method: "action",
                params: [
                    "action": .string(actName),
                    "windowId": .string(win.windowId),
                    "point": .object(pointParams),
                    "text": .string("s3cr3t"),
                    "focusPolicy": .string("allow_focus")
                ]
            )
            let res = router.handleRequest(req)
            XCTAssertEqual(res.response.error?.data?.errorCode, .passwordFieldBlocked, "Expected block for point-only \(actName)")
        }
        XCTAssertEqual(driver.actionCallCount, 0)

        // 4. Point-only background_only when focused element is secure -> PASSWORD_FIELD_BLOCKED.
        let bgPointReq = JsonRpcRequest(
            id: .int(20),
            method: "action",
            params: [
                "action": .string("type_text"),
                "windowId": .string(win.windowId),
                "point": .object(["x": .double(0.05), "y": .double(0.05), "space": .string("window_norm")]),
                "text": .string("s3cr3t"),
                "focusPolicy": .string("background_only")
            ]
        )
        let bgPointRes = router.handleRequest(bgPointReq)
        XCTAssertEqual(bgPointRes.response.error?.data?.errorCode, .passwordFieldBlocked)
        XCTAssertEqual(driver.actionCallCount, 0)

        // 5. Direct FocusedElementSecurityGuard check (invoked post-click by MacOSDriver.assertFocusedElementNotSecure).
        XCTAssertThrowsError(
            try FocusedElementSecurityGuard.assertFocusedElementNotSecure(
                role: "AXSecureTextField",
                subrole: nil,
                windowId: win.windowId
            )
        ) { err in
            let failure = err as? DesktopCuaFailure
            XCTAssertEqual(failure?.code, .passwordFieldBlocked)
            XCTAssertEqual(failure?.retryable, false)
        }
        XCTAssertThrowsError(
            try FocusedElementSecurityGuard.assertFocusedElementNotSecure(
                role: "AXTextField",
                subrole: "AXSecureTextField",
                windowId: win.windowId
            )
        ) { err in
            let failure = err as? DesktopCuaFailure
            XCTAssertEqual(failure?.code, .passwordFieldBlocked)
        }
        XCTAssertNoThrow(
            try FocusedElementSecurityGuard.assertFocusedElementNotSecure(
                role: "AXTextField",
                subrole: "AXSearchField",
                windowId: win.windowId
            )
        )
    }

    func testNdjsonFrameBufferRejectsOversized16MiBFrames() throws {
        var buffer = NdjsonFrameBuffer()
        XCTAssertEqual(buffer.maxBufferBytes, 16 * 1024 * 1024)

        // Normal multi-chunk frame under limit succeeds.
        let part1 = try buffer.append(Data("{\"jsonrpc\":\"2.0\",\"id\":1,".utf8))
        XCTAssertTrue(part1.isEmpty)
        let part2 = try buffer.append(Data("\"method\":\"ping\"}\n".utf8))
        XCTAssertEqual(part2, ["{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}"])
        XCTAssertEqual(buffer.bufferedByteCount, 0)

        // Exceeding 16 MiB without newline throws .frameTooLarge and clears buffer.
        let chunk4MiB = Data(repeating: 0x61, count: 4 * 1024 * 1024)
        for _ in 0..<4 {
            let lines = try buffer.append(chunk4MiB)
            XCTAssertTrue(lines.isEmpty)
        }
        XCTAssertEqual(buffer.bufferedByteCount, 16 * 1024 * 1024)

        XCTAssertThrowsError(try buffer.append(Data([0x61]))) { err in
            XCTAssertEqual(
                err as? NdjsonFrameBuffer.FrameBufferError,
                .frameTooLarge(maxBytes: 16 * 1024 * 1024)
            )
        }
        XCTAssertEqual(buffer.bufferedByteCount, 0)
    }

    func testMoveResizeGuardSkipsUnchangedSizeAndToleratesAspectLockedErrors() throws {
        // 1. Exact position + size success
        let applied = try MoveResizeStatusGuard.validateMoveResize(
            positionErrorRaw: 0,
            sizeErrorRaw: 0,
            windowId: "win_macos_1_1"
        )
        XCTAssertEqual(applied, .applied)

        // 2. Skip size write when width/height match within 2pt tolerance
        let current = Rect(x: 100, y: 120, width: 420, height: 860)
        XCTAssertTrue(
            MoveResizeStatusGuard.shouldSkipSizeWrite(
                currentBounds: current,
                targetBounds: Rect(x: 300, y: 200, width: 421.5, height: 858.5)
            )
        )
        XCTAssertFalse(
            MoveResizeStatusGuard.shouldSkipSizeWrite(
                currentBounds: current,
                targetBounds: Rect(x: 300, y: 200, width: 500, height: 860)
            )
        )
        let skipped = try MoveResizeStatusGuard.validateMoveResize(
            positionErrorRaw: 0,
            sizeErrorRaw: nil,
            windowId: "win_macos_1_1"
        )
        XCTAssertEqual(skipped, .positionAppliedSizeSkipped)

        // 3. Aspect-locked / fixed-size windows (e.g. iOS Simulator): position=0 + tolerated size error succeeds
        for toleratedErr: Int32 in [-25200, -25201, -25204, -25205] {
            let outcome = try MoveResizeStatusGuard.validateMoveResize(
                positionErrorRaw: 0,
                sizeErrorRaw: toleratedErr,
                windowId: "win_macos_sim_1"
            )
            XCTAssertEqual(outcome, .positionAppliedAspectLocked(sizeErrorRaw: toleratedErr))
        }

        // 4. Position error ALWAYS fails as retryable helperUnavailable
        XCTAssertThrowsError(
            try MoveResizeStatusGuard.validateMoveResize(
                positionErrorRaw: -25205, // kAXErrorAttributeUnsupported
                sizeErrorRaw: 0,
                windowId: "win_macos_1_1"
            )
        ) { err in
            let failure = err as? DesktopCuaFailure
            XCTAssertEqual(failure?.code, .helperUnavailable)
            XCTAssertEqual(failure?.retryable, true)
            XCTAssertEqual(failure?.windowId, "win_macos_1_1")
            XCTAssertTrue(failure?.message.contains("-25205") ?? false)
        }

        // 5. Hard non-aspect-locked size errors (e.g. invalidUIElement -25202 / apiDisabled -25211) still fail
        XCTAssertThrowsError(
            try MoveResizeStatusGuard.validateMoveResize(
                positionErrorRaw: 0,
                sizeErrorRaw: -25202, // kAXErrorInvalidUIElement
                windowId: "win_macos_1_2"
            )
        ) { err in
            let failure = err as? DesktopCuaFailure
            XCTAssertEqual(failure?.code, .helperUnavailable)
            XCTAssertEqual(failure?.retryable, true)
            XCTAssertEqual(failure?.windowId, "win_macos_1_2")
            XCTAssertTrue(failure?.message.contains("-25202") ?? false)
        }
    }

    func testWindowActivationGuardShortCircuitsPrimaryFallbackAndFocusDenied() throws {
        // 1. Short-circuit immediately when target PID is already frontmost (0 sleeps, 0 activate calls)
        var primaryCalls = 0
        var fallbackCalls = 0
        var sleepCalls = 0
        var raiseCalls = 0
        var axFrontmostCalls = 0

        let already = try WindowActivationGuard.activateAndVerify(
            targetPid: 4242,
            windowId: "win_macos_4242_1",
            frontmostPid: { 4242 },
            prepareAndRaiseWindow: { raiseCalls += 1 },
            setAXFrontmost: { axFrontmostCalls += 1 },
            activatePrimary: { primaryCalls += 1 },
            activateFallback: { fallbackCalls += 1 },
            sleep: { _ in sleepCalls += 1 }
        )
        XCTAssertEqual(already, .alreadyFrontmost)
        XCTAssertEqual(raiseCalls, 1)
        XCTAssertEqual(axFrontmostCalls, 0)
        XCTAssertEqual(primaryCalls, 0)
        XCTAssertEqual(fallbackCalls, 0)
        XCTAssertEqual(sleepCalls, 0)

        // 2. Primary activation succeeds within first few polls without needing fallback
        primaryCalls = 0
        fallbackCalls = 0
        sleepCalls = 0
        axFrontmostCalls = 0
        var currentFrontPid: pid_t = 100
        let primaryOutcome = try WindowActivationGuard.activateAndVerify(
            targetPid: 4242,
            windowId: "win_macos_4242_1",
            frontmostPid: { currentFrontPid },
            prepareAndRaiseWindow: {},
            setAXFrontmost: { axFrontmostCalls += 1 },
            activatePrimary: { primaryCalls += 1 },
            activateFallback: { fallbackCalls += 1 },
            sleep: { _ in
                sleepCalls += 1
                if sleepCalls == 2 { currentFrontPid = 4242 }
            }
        )
        XCTAssertEqual(primaryOutcome, .activatedPrimary(polls: 3))
        XCTAssertEqual(primaryCalls, 1)
        XCTAssertEqual(fallbackCalls, 0)
        XCTAssertEqual(axFrontmostCalls, 1)

        // 3. macOS 14+ cooperative activation ignores primary -> triggers fallback and succeeds
        primaryCalls = 0
        fallbackCalls = 0
        sleepCalls = 0
        axFrontmostCalls = 0
        currentFrontPid = 100
        let fallbackOutcome = try WindowActivationGuard.activateAndVerify(
            targetPid: 4242,
            windowId: "win_macos_4242_1",
            frontmostPid: { currentFrontPid },
            prepareAndRaiseWindow: {},
            setAXFrontmost: { axFrontmostCalls += 1 },
            activatePrimary: { primaryCalls += 1 },
            activateFallback: {
                fallbackCalls += 1
                currentFrontPid = 4242
            },
            sleep: { _ in sleepCalls += 1 }
        )
        XCTAssertEqual(fallbackOutcome, .activatedWithFallback(polls: WindowActivationGuard.defaultFallbackTriggerAttempt + 1))
        XCTAssertEqual(primaryCalls, 1)
        XCTAssertEqual(fallbackCalls, 1)
        XCTAssertEqual(axFrontmostCalls, 2)

        // 4. Exhausting all 50 polls (500ms) throws retryable FOCUS_DENIED
        primaryCalls = 0
        fallbackCalls = 0
        sleepCalls = 0
        XCTAssertThrowsError(
            try WindowActivationGuard.activateAndVerify(
                targetPid: 4242,
                windowId: "win_macos_4242_9",
                frontmostPid: { 9999 },
                prepareAndRaiseWindow: {},
                setAXFrontmost: {},
                activatePrimary: { primaryCalls += 1 },
                activateFallback: { fallbackCalls += 1 },
                sleep: { _ in sleepCalls += 1 }
            )
        ) { err in
            let failure = err as? DesktopCuaFailure
            XCTAssertEqual(failure?.code, .focusDenied)
            XCTAssertEqual(failure?.retryable, true)
            XCTAssertEqual(failure?.windowId, "win_macos_4242_9")
        }
        XCTAssertEqual(primaryCalls, 1)
        XCTAssertEqual(fallbackCalls, 1)
        XCTAssertEqual(sleepCalls, WindowActivationGuard.defaultMaxPollAttempts)
        XCTAssertEqual(WindowActivationGuard.defaultMaxPollAttempts, 50)
    }

    func testPasteboardSnapshotFilterCapsBytesAndSkipsBinaryAndFilePromiseUTIs() {
        XCTAssertEqual(PasteboardSnapshotFilter.defaultMaxSavedBytes, 4 * 1024 * 1024)
        XCTAssertEqual(PasteboardSnapshotFilter.postPasteSettleInterval, 0.22, accuracy: 0.001)

        XCTAssertTrue(PasteboardSnapshotFilter.shouldSkipType("com.apple.NSFilePromiseItemMetaData"))
        XCTAssertTrue(PasteboardSnapshotFilter.shouldSkipType("public.file-url"))
        XCTAssertTrue(PasteboardSnapshotFilter.shouldSkipType("public.tiff"))
        XCTAssertTrue(PasteboardSnapshotFilter.shouldSkipType("public.png"))
        XCTAssertFalse(PasteboardSnapshotFilter.shouldSkipType("public.utf8-plain-text"))
        XCTAssertFalse(PasteboardSnapshotFilter.shouldSkipType("public.html"))

        let items: [[PasteboardSnapshotFilter.Representation]] = [
            [
                .init(typeIdentifier: "public.tiff", data: Data(repeating: 0xFF, count: 1024)),
                .init(typeIdentifier: "com.apple.pasteboard.promised-file-url", data: Data(repeating: 0xAA, count: 128)),
                .init(typeIdentifier: "public.utf8-plain-text", data: Data(repeating: 0x41, count: 2 * 1024 * 1024)),
                .init(typeIdentifier: "public.rtf", data: Data(repeating: 0x42, count: 1_500_000)),
                // Adding 1 MiB more would exceed 4 MiB total cap (2 MiB + 1.5 MiB + 1 MiB > 4 MiB) -> skipped!
                .init(typeIdentifier: "public.html", data: Data(repeating: 0x43, count: 1024 * 1024))
            ]
        ]

        let filtered = PasteboardSnapshotFilter.filterItems(items)
        XCTAssertEqual(filtered.count, 1)
        XCTAssertEqual(
            filtered[0].map(\.typeIdentifier),
            ["public.utf8-plain-text", "public.rtf"]
        )
        let savedBytes = filtered.flatMap { $0 }.reduce(0) { $0 + $1.data.count }
        XCTAssertLessThanOrEqual(savedBytes, PasteboardSnapshotFilter.defaultMaxSavedBytes)
    }

    // MARK: - Focus, MoveResize, Crop, Compaction & Human-Input Preemption Hardening Tests

    func testWindowActivationGuardCrossSpaceBudgetAndPostActivationRaiseOrder() throws {
        XCTAssertEqual(WindowActivationGuard.defaultCrossSpaceMaxPollAttempts, 120)

        var events: [String] = []
        var liveAxFrontPid: pid_t = 100
        var polls = 0

        let outcome = try WindowActivationGuard.activateAndVerify(
            targetPid: 7777,
            windowId: "win_macos_7777_1",
            maxPollAttempts: WindowActivationGuard.defaultCrossSpaceMaxPollAttempts,
            frontmostPid: { liveAxFrontPid },
            prepareAndRaiseWindow: { events.append("prepare") },
            setAXFrontmost: { events.append("setAXFrontmost") },
            activatePrimary: { events.append("activatePrimary") },
            activateFallback: { events.append("activateFallback") },
            postActivateRaiseWindow: { events.append("postActivateRaise") },
            sleep: { _ in
                polls += 1
                if polls == 12 {
                    liveAxFrontPid = 7777
                }
            }
        )

        XCTAssertEqual(outcome, .activatedWithFallback(polls: 13))
        XCTAssertEqual(events.last, "postActivateRaise", "Post-activation window raise must run AFTER activation succeeds")
        XCTAssertTrue(events.contains("activatePrimary"))
        XCTAssertTrue(events.contains("activateFallback"))
    }

    func testMoveResizeStatusGuardFullScreenErrorClampedConvergenceAndSizeOrdering() throws {
        // 1. AXFullScreen=true returns structured WINDOW_FULLSCREEN (non-retryable, NOT opaque HELPER_UNAVAILABLE)
        XCTAssertThrowsError(
            try MoveResizeStatusGuard.validateMoveResize(
                positionErrorRaw: -25205,
                sizeErrorRaw: nil,
                windowId: "win_macos_fs_1",
                isFullScreen: true
            )
        ) { err in
            let failure = err as? DesktopCuaFailure
            XCTAssertEqual(failure?.code, .windowFullscreen)
            XCTAssertEqual(failure?.retryable, false)
            XCTAssertEqual(failure?.windowId, "win_macos_fs_1")
            XCTAssertTrue(failure?.message.contains("AXFullScreen") ?? false)
        }

        // 2. Clamped position AXError (-25200 / -25204) accepted when post-read bounds converge within ±8pt
        let workArea = Rect(x: 0, y: 25, width: 1440, height: 875)
        let requested = Rect(x: -50, y: 0, width: 800, height: 600)
        let clampedExpected = MoveResizeStatusGuard.clampBoundsToWorkArea(
            target: requested,
            actualSize: (width: 800, height: 600),
            workArea: workArea
        )
        XCTAssertEqual(clampedExpected, Rect(x: 0, y: 25, width: 800, height: 600))

        let converged = try MoveResizeStatusGuard.validateMoveResize(
            positionErrorRaw: -25200,
            sizeErrorRaw: 0,
            windowId: "win_macos_clamp_1",
            targetBounds: requested,
            actualBounds: Rect(x: 4, y: 31, width: 800, height: 600), // within ±8pt of (0, 25)
            clampedTargetBounds: clampedExpected
        )
        XCTAssertEqual(converged, .clampedConverged(positionErrorRaw: -25200, sizeErrorRaw: 0))

        // 3. Position error outside ±8pt tolerance still fails
        XCTAssertThrowsError(
            try MoveResizeStatusGuard.validateMoveResize(
                positionErrorRaw: -25200,
                sizeErrorRaw: 0,
                windowId: "win_macos_clamp_2",
                targetBounds: requested,
                actualBounds: Rect(x: 80, y: 120, width: 800, height: 600),
                clampedTargetBounds: clampedExpected
            )
        ) { err in
            XCTAssertEqual((err as? DesktopCuaFailure)?.code, .helperUnavailable)
        }

        // 4. size -> position -> size ordering triggers when shrinking or crossing displays
        let cur = Rect(x: 0, y: 25, width: 1200, height: 800)
        XCTAssertTrue(
            MoveResizeStatusGuard.shouldOrderSizeBeforePosition(
                currentBounds: cur,
                targetBounds: Rect(x: 100, y: 100, width: 800, height: 600),
                crossingDisplays: false
            )
        )
        XCTAssertTrue(
            MoveResizeStatusGuard.shouldOrderSizeBeforePosition(
                currentBounds: cur,
                targetBounds: Rect(x: 1600, y: 100, width: 1400, height: 900),
                crossingDisplays: true
            )
        )
        XCTAssertFalse(
            MoveResizeStatusGuard.shouldOrderSizeBeforePosition(
                currentBounds: cur,
                targetBounds: Rect(x: 100, y: 100, width: 1300, height: 900),
                crossingDisplays: false
            )
        )
    }

    func testCropCoordinateRoundTripAndRedactionStrictlyBeforeCropAndInlineBudget() throws {
        let winLogical = Rect(x: 100, y: 50, width: 400, height: 200)
        // 2x Retina synthetic bitmap: 800x400 px filled with bright green "secret" pixels.
        let srcW = 800
        let srcH = 400
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: nil,
            width: srcW,
            height: srcH,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            XCTFail("Failed to create CGContext")
            return
        }
        ctx.setFillColor(CGColor(red: 0.0, green: 1.0, blue: 0.0, alpha: 1.0))
        ctx.fill(CGRect(x: 0, y: 0, width: srcW, height: srcH))
        let img = try XCTUnwrap(ctx.makeImage())

        // Password box sits at window-relative logical (120, 60, 80, 40) -> inside crop (100, 50, 200, 100).
        let passwordRect = Rect(x: 120, y: 60, width: 80, height: 40)
        let normCrop = CropRect(x: 0.25, y: 0.25, width: 0.5, height: 0.5, space: .windowNorm)
        let resolvedCrop = try Geometry.resolveCropRect(
            crop: normCrop,
            windowBoundsLogical: winLogical,
            windowId: "win_crop_1"
        )
        XCTAssertEqual(resolvedCrop.relativeLogical, Rect(x: 100, y: 50, width: 200, height: 100))
        XCTAssertEqual(resolvedCrop.globalLogical, Rect(x: 200, y: 100, width: 200, height: 100))

        // Redact BEFORE crop -> cropped PNG must be 400x200 px (2x Retina of 200x100 logical crop),
        // and password region at crop-relative px (40..200, 20..100) MUST be masked dark!
        let croppedPng = try PasswordRedactor.processScreenshot(
            cgImage: img,
            windowBoundsLogical: winLogical,
            redactionRectsLogical: [passwordRect],
            annotated: false,
            format: .png,
            quality: 90,
            maxWidth: 1280,
            cropRelLogical: resolvedCrop.relativeLogical,
            inlineImage: false
        )
        XCTAssertEqual(croppedPng.imageSizePx, ImageSize(width: 400, height: 200))
        XCTAssertEqual(croppedPng.redactedRegionsCount, 1)

        guard let imgSrc = CGImageSourceCreateWithData(croppedPng.data as CFData, nil),
              let decodedImg = CGImageSourceCreateImageAtIndex(imgSrc, 0, nil) else {
            XCTFail("Failed to decode cropped PNG")
            return
        }
        var rgba = [UInt8](repeating: 0, count: 400 * 200 * 4)
        guard let readCtx = CGContext(
            data: &rgba,
            width: 400,
            height: 200,
            bitsPerComponent: 8,
            bytesPerRow: 400 * 4,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            XCTFail("Failed to allocate readback context")
            return
        }
        readCtx.draw(decodedImg, in: CGRect(x: 0, y: 0, width: 400, height: 200))

        // Unredacted corner (5, 5) of crop stays bright green; password interior (60, 40) is masked dark!
        let okIdx = (5 * 400 + 5) * 4
        XCTAssertGreaterThan(rgba[okIdx + 1], 230)
        let maskedIdx = (40 * 400 + 60) * 4
        XCTAssertLessThan(rgba[maskedIdx + 1], 45, "Password pixel inside crop must be redacted before slicing")

        // Round-trip click mapping on cropped screenshot:
        // Clicking image_px (200, 100) (center of 400x200 cropped shot) MUST map to center of
        // cropBoundsLogical (200, 100, 200, 100) => global logical (300, 150)!
        let cropSpace = ScreenshotCoordinateSpace(
            screenshotId: "shot_crop_1",
            windowId: "win_crop_1",
            windowBoundsLogical: winLogical,
            cropBoundsLogical: resolvedCrop.globalLogical,
            imageSizePx: croppedPng.imageSizePx,
            dpiScale: 2.0
        )
        let mappedClick = try Geometry.mapPointToGlobalLogical(
            point: Point(x: 200, y: 100, space: .imagePx, screenshotId: "shot_crop_1"),
            space: cropSpace
        )
        XCTAssertEqual(Double(mappedClick.x), 300.0, accuracy: 0.01)
        XCTAssertEqual(Double(mappedClick.y), 150.0, accuracy: 0.01)

        // Meanwhile window_norm (0.0, 0.0) STILL maps to full window origin (100, 50)!
        let mappedNorm = try Geometry.mapPointToGlobalLogical(
            point: Point(x: 0.0, y: 0.0, space: .windowNorm),
            space: cropSpace
        )
        XCTAssertEqual(Double(mappedNorm.x), 100.0, accuracy: 0.01)
        XCTAssertEqual(Double(mappedNorm.y), 50.0, accuracy: 0.01)

        // Inline JPEG compaction keeps noisy large image <= 512 KiB
        let noisyW = 1600
        let noisyH = 1200
        var noiseBytes = [UInt8](repeating: 255, count: noisyW * noisyH * 4)
        var rng: UInt64 = 0x1234_5678_9ABC_DEF0
        for i in stride(from: 0, to: noiseBytes.count, by: 4) {
            rng = rng &* 6364136223846793005 &+ 1442695040888963407
            noiseBytes[i] = UInt8((rng >> 24) & 0xFF)
            noiseBytes[i + 1] = UInt8((rng >> 32) & 0xFF)
            noiseBytes[i + 2] = UInt8((rng >> 40) & 0xFF)
            noiseBytes[i + 3] = 255
        }
        let noisyImg: CGImage = try noiseBytes.withUnsafeMutableBytes { buf in
            let nCtx = try XCTUnwrap(CGContext(
                data: buf.baseAddress,
                width: noisyW,
                height: noisyH,
                bitsPerComponent: 8,
                bytesPerRow: noisyW * 4,
                space: colorSpace,
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            ))
            return try XCTUnwrap(nCtx.makeImage())
        }
        let compacted = try PasswordRedactor.processScreenshot(
            cgImage: noisyImg,
            windowBoundsLogical: Rect(x: 0, y: 0, width: 1600, height: 1200),
            redactionRectsLogical: [],
            format: .jpeg,
            quality: 95,
            maxWidth: 1600,
            inlineImage: true
        )
        XCTAssertLessThanOrEqual(compacted.data.count, desktopCuaInlineImageMaxBytes)
    }

    func testHumanInputPreemptionGuardDistinguishesSyntheticVsGenuinePhysicalInput() throws {
        let guardState = HumanInputPreemptionGuard()
        guardState.arm(anchorPoint: CGPoint(x: 100, y: 100), deadbandPt: 12.0)

        // 1. Synthetic Nous-tagged event moving far away MUST NOT preempt (and updates anchor!)
        guardState.observeTapEvent(
            kind: .mouseMoved,
            userData: HumanInputPreemptionGuard.nousInjectedEventUserData,
            location: CGPoint(x: 600, y: 400)
        )
        XCTAssertFalse(guardState.status(supported: true).preempted)
        XCTAssertNoThrow(try guardState.assertNotPreempted(windowId: "win_1"))

        // 2. Genuine physical micro-jitter inside 12pt deadband MUST NOT preempt
        guardState.observeTapEvent(
            kind: .mouseMoved,
            userData: 0,
            location: CGPoint(x: 605, y: 404)
        )
        XCTAssertFalse(guardState.status(supported: true).preempted)

        // 3. Genuine physical mouse move beyond deadband -> HUMAN_INPUT_PREEMPTED (mouse_move)
        guardState.observeTapEvent(
            kind: .mouseMoved,
            userData: 0,
            location: CGPoint(x: 640, y: 400)
        )
        let moveStatus = guardState.status(supported: true)
        XCTAssertTrue(moveStatus.preempted)
        XCTAssertEqual(moveStatus.reason, .mouseMove)
        XCTAssertThrowsError(try guardState.assertNotPreempted(windowId: "win_1")) { err in
            let failure = err as? DesktopCuaFailure
            XCTAssertEqual(failure?.code, .humanInputPreempted)
            XCTAssertEqual(failure?.retryable, true)
        }

        // 4. Re-arm and verify Escape key triggers HUMAN_INPUT_PREEMPTED (escape_key), while synthetic Escape does not
        guardState.arm(anchorPoint: CGPoint(x: 200, y: 200))
        guardState.observeTapEvent(
            kind: .keyDown,
            userData: HumanInputPreemptionGuard.nousInjectedEventUserData,
            keyCode: HumanInputPreemptionGuard.escapeKeyCode
        )
        XCTAssertFalse(guardState.status(supported: true).preempted)

        guardState.observeTapEvent(
            kind: .keyDown,
            userData: 0,
            keyCode: HumanInputPreemptionGuard.escapeKeyCode
        )
        XCTAssertTrue(guardState.status(supported: true).preempted)
        XCTAssertEqual(guardState.status(supported: true).reason, .escapeKey)
    }

    func testParseCliArgumentsSupportsTokenFileAndLegacyToken() {
        let separate = parseCliArguments([
            "nous-cua-macos",
            "--socket", "/tmp/nous-cua/cua.sock",
            "--token-file", "/tmp/nous-cua/helper.token",
            "--parent-pid", "12345",
        ])
        XCTAssertEqual(separate.socketPath, "/tmp/nous-cua/cua.sock")
        XCTAssertEqual(separate.socketTokenFile, "/tmp/nous-cua/helper.token")
        XCTAssertNil(separate.socketToken)
        XCTAssertEqual(separate.parentPid, 12345)

        let equalsForm = parseCliArguments([
            "nous-cua-macos",
            "--socket=/tmp/nous-cua/cua2.sock",
            "--token-file=/tmp/nous-cua/helper2.token",
            "--token=legacy-fallback",
            "--parent-pid=9876",
        ])
        XCTAssertEqual(equalsForm.socketPath, "/tmp/nous-cua/cua2.sock")
        XCTAssertEqual(equalsForm.socketTokenFile, "/tmp/nous-cua/helper2.token")
        XCTAssertEqual(equalsForm.socketToken, "legacy-fallback")
        XCTAssertEqual(equalsForm.parentPid, 9876)
    }

    func testSocketAuthTokenLoaderConsumesAndImmediatelyUnlinksTokenFile() throws {
        let fm = FileManager.default
        let tempDir = fm.temporaryDirectory.appendingPathComponent(
            "nous-cua-token-test-\(UUID().uuidString)",
            isDirectory: true
        )
        try fm.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: tempDir) }

        // 1. Valid token file is read, trimmed, and immediately unlinked.
        let validFile = tempDir.appendingPathComponent("valid.token")
        try "  tok_single_use_abc123 \r\n".write(to: validFile, atomically: true, encoding: .utf8)
        let resolved = try SocketAuthTokenLoader.resolveSocketToken(
            tokenFilePath: validFile.path,
            legacyToken: "should-not-be-used"
        )
        XCTAssertEqual(resolved, "tok_single_use_abc123")
        XCTAssertFalse(fm.fileExists(atPath: validFile.path), "Token file must be unlinked immediately after reading")

        // 2. Whitespace-only token file throws emptyToken and is STILL immediately unlinked.
        let emptyFile = tempDir.appendingPathComponent("empty.token")
        try "   \n\t  ".write(to: emptyFile, atomically: true, encoding: .utf8)
        XCTAssertThrowsError(
            try SocketAuthTokenLoader.resolveSocketToken(
                tokenFilePath: emptyFile.path,
                legacyToken: "legacy-ignored-when-token-file-provided"
            )
        ) { err in
            XCTAssertEqual(err as? SocketAuthTokenError, .emptyToken)
        }
        XCTAssertFalse(fm.fileExists(atPath: emptyFile.path), "Empty token file must still be unlinked")

        // 3. Invalid UTF-8 token file throws unreadableTokenFile and is STILL immediately unlinked.
        let binaryFile = tempDir.appendingPathComponent("invalid-utf8.token")
        try Data([0xFF, 0xFE, 0x80, 0x81]).write(to: binaryFile)
        XCTAssertThrowsError(
            try SocketAuthTokenLoader.consumeTokenFile(atPath: binaryFile.path)
        ) { err in
            XCTAssertEqual(err as? SocketAuthTokenError, .unreadableTokenFile(binaryFile.path))
        }
        XCTAssertFalse(fm.fileExists(atPath: binaryFile.path), "Unreadable token file must still be unlinked")

        // 4. Legacy --token fallback works ONLY when --token-file was not provided.
        let legacy = try SocketAuthTokenLoader.resolveSocketToken(
            tokenFilePath: nil,
            legacyToken: "  legacy_tok_456\n"
        )
        XCTAssertEqual(legacy, "legacy_tok_456")

        // 5. Missing both throws missingToken.
        XCTAssertThrowsError(
            try SocketAuthTokenLoader.resolveSocketToken(tokenFilePath: nil, legacyToken: nil)
        ) { err in
            XCTAssertEqual(err as? SocketAuthTokenError, .missingToken)
        }
        XCTAssertThrowsError(
            try SocketAuthTokenLoader.resolveSocketToken(tokenFilePath: nil, legacyToken: "   ")
        ) { err in
            XCTAssertEqual(err as? SocketAuthTokenError, .missingToken)
        }
    }

    func testSocketPermissionGuardRestrictsUmaskAtomicallyAndRestoresOnReturnAndThrow() throws {
        let fm = FileManager.default
        let sockPath = "/tmp/nous-cua-umask-\(Darwin.getpid())-\(UUID().uuidString.prefix(8)).sock"
        defer { _ = Darwin.unlink(sockPath) }

        let savedUmask = Darwin.umask(0o022)
        defer { _ = Darwin.umask(savedUmask) }

        let serverFd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        XCTAssertGreaterThanOrEqual(serverFd, 0)
        defer {
            if serverFd >= 0 {
                Darwin.close(serverFd)
            }
        }

        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        addr.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        let pathBytes = Array(sockPath.utf8)
        withUnsafeMutableBytes(of: &addr.sun_path) { rawBuf in
            for i in 0..<pathBytes.count {
                rawBuf[i] = pathBytes[i]
            }
            rawBuf[pathBytes.count] = 0
        }

        let addrLen = socklen_t(MemoryLayout<sockaddr_un>.size)
        let bindStatus: Int32 = SocketPermissionGuard.withRestrictedUmask(0o077) {
            withUnsafePointer(to: &addr) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                    Darwin.bind(serverFd, sockPtr, addrLen)
                }
            }
        }
        XCTAssertEqual(bindStatus, 0, "Binding test Unix domain socket should succeed")

        let attrs = try fm.attributesOfItem(atPath: sockPath)
        let posixMode = try XCTUnwrap(attrs[.posixPermissions] as? NSNumber).uint16Value
        XCTAssertEqual(posixMode & 0o077, 0, "Socket created under 0o077 umask must not grant group/other permissions")

        let umaskAfterReturn = Darwin.umask(0o022)
        XCTAssertEqual(umaskAfterReturn, 0o022, "Previous umask must be restored after normal return")

        enum SyntheticError: Error { case boom }
        XCTAssertThrowsError(
            try SocketPermissionGuard.withRestrictedUmask(0o077) { () throws -> Int in
                throw SyntheticError.boom
            }
        )
        let umaskAfterThrow = Darwin.umask(0o022)
        XCTAssertEqual(umaskAfterThrow, 0o022, "Previous umask must be restored after throwing")
    }

    // MARK: - Bounded Stdio NDJSON & 3-OS Protocol Consolidation Tests

    func testStdioNdjsonProcessorBoundedReadsOversizedRecoveryAndTrailingEof() throws {
        let driver = MockDesktopCuaDriver()
        let router = Router(driver: driver)
        let decoder = JSONDecoder()

        var processor = StdioNdjsonProcessor(maxBufferBytes: 128)
        XCTAssertEqual(processor.maxBufferBytes, 128)

        // 1. Valid multi-chunk frame under limit succeeds cleanly.
        let (r1, exit1) = processor.processChunk(Data("{\"jsonrpc\":\"2.0\",\"id\":1,".utf8), router: router)
        XCTAssertTrue(r1.isEmpty)
        XCTAssertFalse(exit1)
        XCTAssertGreaterThan(processor.bufferedByteCount, 0)

        let (r2, exit2) = processor.processChunk(Data("\"method\":\"ping\"}\n".utf8), router: router)
        XCTAssertFalse(exit2)
        XCTAssertEqual(r2.count, 1)
        XCTAssertEqual(processor.bufferedByteCount, 0)
        let ping1 = try decoder.decode(JsonRpcResponse.self, from: Data(r2[0].utf8))
        XCTAssertEqual(ping1.id, .int(1))
        XCTAssertNil(ping1.error)
        XCTAssertEqual(try ping1.result?.decodeAs(PingResult.self).ok, true)

        // 2. Oversized frame spanning multiple chunks discards without growing buffer.
        let chunk90 = Data(repeating: 0x61, count: 90)
        let (over1, _) = processor.processChunk(chunk90, router: router)
        XCTAssertTrue(over1.isEmpty)
        XCTAssertEqual(processor.bufferedByteCount, 90)
        XCTAssertFalse(processor.isDiscardingOversizedLine)

        let (over2, _) = processor.processChunk(chunk90, router: router)
        XCTAssertTrue(over2.isEmpty)
        XCTAssertEqual(processor.bufferedByteCount, 0, "Oversized frame must clear buffer immediately without growing RAM")
        XCTAssertTrue(processor.isDiscardingOversizedLine)

        let (over3, _) = processor.processChunk(chunk90, router: router)
        XCTAssertTrue(over3.isEmpty)
        XCTAssertEqual(processor.bufferedByteCount, 0, "Continued oversized chunks must not allocate into buffer")
        XCTAssertTrue(processor.isDiscardingOversizedLine)

        // 3. Newline terminates oversized line -> emits -32600 error, then recovers on next valid frame in same chunk!
        let recoveryChunk = Data("tail-discard\n{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"ping\"}\n".utf8)
        let (r3, exit3) = processor.processChunk(recoveryChunk, router: router)
        XCTAssertFalse(exit3)
        XCTAssertFalse(processor.isDiscardingOversizedLine)
        XCTAssertEqual(processor.bufferedByteCount, 0)
        XCTAssertEqual(r3.count, 2)

        let oversizedErr = try decoder.decode(JsonRpcResponse.self, from: Data(r3[0].utf8))
        XCTAssertEqual(oversizedErr.id, .null)
        XCTAssertNil(oversizedErr.result)
        XCTAssertEqual(oversizedErr.error?.code, -32600)
        XCTAssertTrue(oversizedErr.error?.message.contains("128") ?? false)

        let ping2 = try decoder.decode(JsonRpcResponse.self, from: Data(r3[1].utf8))
        XCTAssertEqual(ping2.id, .int(2))
        XCTAssertNil(ping2.error)
        XCTAssertEqual(try ping2.result?.decodeAs(PingResult.self).ok, true)

        // 4. Valid trailing line without newline is processed at EOF.
        let (r4, _) = processor.processChunk(Data("{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"ping\"}".utf8), router: router)
        XCTAssertTrue(r4.isEmpty)
        XCTAssertGreaterThan(processor.bufferedByteCount, 0)

        let (eofValid, eofExit) = processor.finish(router: router)
        XCTAssertFalse(eofExit)
        XCTAssertEqual(processor.bufferedByteCount, 0)
        XCTAssertEqual(eofValid.count, 1)
        let ping3 = try decoder.decode(JsonRpcResponse.self, from: Data(eofValid[0].utf8))
        XCTAssertEqual(ping3.id, .int(3))
        XCTAssertNil(ping3.error)
        XCTAssertEqual(try ping3.result?.decodeAs(PingResult.self).ok, true)

        // 5. Oversized trailing line without newline emits -32600 at EOF.
        let oversizedTail = Data(repeating: 0x7A, count: 200)
        let (r5, _) = processor.processChunk(oversizedTail, router: router)
        XCTAssertTrue(r5.isEmpty)
        XCTAssertTrue(processor.isDiscardingOversizedLine)
        XCTAssertEqual(processor.bufferedByteCount, 0)

        let (eofErr, _) = processor.finish(router: router)
        XCTAssertFalse(processor.isDiscardingOversizedLine)
        XCTAssertEqual(eofErr.count, 1)
        let tailErrResp = try decoder.decode(JsonRpcResponse.self, from: Data(eofErr[0].utf8))
        XCTAssertEqual(tailErrResp.id, .null)
        XCTAssertEqual(tailErrResp.error?.code, -32600)

        // 6. Direct NdjsonFrameBuffer.drainTrailingLine() coverage.
        var frameBuf = NdjsonFrameBuffer(maxBufferBytes: 64)
        XCTAssertNil(try frameBuf.drainTrailingLine())
        let noComplete = try frameBuf.append(Data("partial-line".utf8))
        XCTAssertTrue(noComplete.isEmpty)
        XCTAssertEqual(try frameBuf.drainTrailingLine(), "partial-line")
        XCTAssertEqual(frameBuf.bufferedByteCount, 0)
    }

    func testActionNameMoveAndDragAndActionParamsToPointCodable() throws {
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

        let allExpectedRaw: [(DesktopCuaActionName, String)] = [
            (.click, "click"),
            (.doubleClick, "double_click"),
            (.rightClick, "right_click"),
            (.move, "move"),
            (.drag, "drag"),
            (.setValue, "set_value"),
            (.typeText, "type_text"),
            (.pressKey, "press_key"),
            (.scroll, "scroll"),
            (.focus, "focus"),
            (.moveResize, "move_resize"),
            (.launchApp, "launch_app")
        ]
        for (action, expectedRaw) in allExpectedRaw {
            XCTAssertEqual(action.rawValue, expectedRaw)
            let encoded = try encoder.encode(action)
            XCTAssertEqual(String(decoding: encoded, as: UTF8.self), "\"\(expectedRaw)\"")
            let decoded = try decoder.decode(DesktopCuaActionName.self, from: encoded)
            XCTAssertEqual(decoded, action)
        }

        // Decode drag ActionParams with both point and toPoint from wire JSON.
        let dragJson = """
        {
            "windowId": "win_macos_100_1",
            "action": "drag",
            "point": { "x": 0.2, "y": 0.3, "space": "window_norm" },
            "toPoint": { "x": 420, "y": 310, "space": "image_px", "screenshotId": "shot_0001" },
            "focusPolicy": "allow_focus"
        }
        """
        let decodedDrag = try decoder.decode(ActionParams.self, from: Data(dragJson.utf8))
        XCTAssertEqual(decodedDrag.windowId, "win_macos_100_1")
        XCTAssertEqual(decodedDrag.action, .drag)
        XCTAssertEqual(decodedDrag.point, Point(x: 0.2, y: 0.3, space: .windowNorm))
        XCTAssertEqual(decodedDrag.toPoint, Point(x: 420, y: 310, space: .imagePx, screenshotId: "shot_0001"))
        XCTAssertEqual(decodedDrag.focusPolicy, .allowFocus)

        let roundTripped = try decoder.decode(ActionParams.self, from: try encoder.encode(decodedDrag))
        XCTAssertEqual(roundTripped, decodedDrag)

        // Default toPoint is nil for non-drag actions.
        let moveParams = ActionParams(
            windowId: "win_macos_100_1",
            action: .move,
            point: Point(x: 0.5, y: 0.5, space: .windowNorm)
        )
        XCTAssertNil(moveParams.toPoint)
        XCTAssertEqual(moveParams.action, .move)
    }

    func testRouterListAppsAndListWindowsAliases() throws {
        let driver = MockDesktopCuaDriver()
        let appIdentity = VerifiedAppIdentity(
            appId: "com.example.editor",
            pid: 4210,
            bundleId: "com.example.editor"
        )
        let appInfo = AppInfo(app: appIdentity, name: "Example Editor", active: true, windowCount: 1)
        let winInfo = WindowInfo(
            windowId: "win_macos_4210_1",
            pid: 4210,
            title: "Document.swift",
            app: appIdentity,
            bounds: Rect(x: 40, y: 60, width: 1000, height: 700),
            dpiScale: 2.0,
            minimized: false,
            focused: true
        )
        driver.appsHandler = { _ in AppsResult(apps: [appInfo]) }
        driver.windowsById[winInfo.windowId] = winInfo

        let router = Router(driver: driver)
        let decoder = JSONDecoder()

        let (appsLine, _) = router.handleLine("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"apps\",\"params\":{}}")
        let (listAppsLine, _) = router.handleLine("{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"list_apps\",\"params\":{}}")
        let appsResp = try decoder.decode(JsonRpcResponse.self, from: Data(appsLine.utf8))
        let listAppsResp = try decoder.decode(JsonRpcResponse.self, from: Data(listAppsLine.utf8))
        XCTAssertNil(appsResp.error)
        XCTAssertNil(listAppsResp.error)
        XCTAssertEqual(
            try appsResp.result?.decodeAs(AppsResult.self),
            try listAppsResp.result?.decodeAs(AppsResult.self)
        )
        XCTAssertEqual(try listAppsResp.result?.decodeAs(AppsResult.self).apps.count, 1)

        let (winsLine, _) = router.handleLine("{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"windows\",\"params\":{}}")
        let (listWinsLine, _) = router.handleLine("{\"jsonrpc\":\"2.0\",\"id\":4,\"method\":\"list_windows\",\"params\":{}}")
        let winsResp = try decoder.decode(JsonRpcResponse.self, from: Data(winsLine.utf8))
        let listWinsResp = try decoder.decode(JsonRpcResponse.self, from: Data(listWinsLine.utf8))
        XCTAssertNil(winsResp.error)
        XCTAssertNil(listWinsResp.error)
        XCTAssertEqual(
            try winsResp.result?.decodeAs(WindowsResult.self),
            try listWinsResp.result?.decodeAs(WindowsResult.self)
        )
        XCTAssertEqual(try listWinsResp.result?.decodeAs(WindowsResult.self).windows.first?.windowId, "win_macos_4210_1")
    }

    func testRouterScreenshotOptionalWindowIdAndFullScreen() throws {
        let driver = MockDesktopCuaDriver()
        var screenshotCalls = 0
        var capturedParams: ScreenshotParams?
        let displayApp = VerifiedAppIdentity(
            appId: "macos.display",
            pid: 0,
            sensitiveCategory: DesktopCuaSensitiveCategory.none
        )
        driver.screenshotHandler = { params in
            screenshotCalls += 1
            capturedParams = params
            return ScreenshotResult(
                screenshotId: "shot_display_1",
                windowId: params.windowId ?? "display_main",
                app: displayApp,
                mimeType: "image/jpeg",
                base64: "AAAA",
                byteSize: 3,
                imageSizePx: ImageSize(width: 1280, height: 800),
                windowBoundsLogical: Rect(x: 0, y: 0, width: 1440, height: 900),
                dpiScale: 2.0,
                redactedRegionsCount: 0,
                borderShown: false,
                captureBackend: "ScreenCaptureKit"
            )
        }

        let router = Router(driver: driver)
        let decoder = JSONDecoder()

        // 1. Empty params `{}` rejected with JSON-RPC -32602 without calling driver.
        let (emptyLine, _) = router.handleLine("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"screenshot\",\"params\":{}}")
        let emptyResp = try decoder.decode(JsonRpcResponse.self, from: Data(emptyLine.utf8))
        XCTAssertNil(emptyResp.result)
        XCTAssertEqual(emptyResp.error?.code, -32602)
        XCTAssertEqual(emptyResp.error?.message, "screenshot requires windowId (or fullScreen=true)")
        XCTAssertEqual(screenshotCalls, 0)

        // 2. Explicit `fullScreen: false` without windowId also rejected with -32602.
        let (falseLine, _) = router.handleLine("{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"screenshot\",\"params\":{\"fullScreen\":false}}")
        let falseResp = try decoder.decode(JsonRpcResponse.self, from: Data(falseLine.utf8))
        XCTAssertEqual(falseResp.error?.code, -32602)
        XCTAssertEqual(screenshotCalls, 0)

        // 3. `fullScreen: true` without windowId succeeds and returns display_main screenshot.
        let (fullLine, _) = router.handleLine("{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"screenshot\",\"params\":{\"fullScreen\":true,\"format\":\"jpeg\"}}")
        let fullResp = try decoder.decode(JsonRpcResponse.self, from: Data(fullLine.utf8))
        XCTAssertNil(fullResp.error)
        XCTAssertEqual(screenshotCalls, 1)
        XCTAssertNil(capturedParams?.windowId)
        XCTAssertEqual(capturedParams?.fullScreen, true)
        let result = try XCTUnwrap(fullResp.result?.decodeAs(ScreenshotResult.self))
        XCTAssertEqual(result.windowId, "display_main")
        XCTAssertEqual(result.app, displayApp)

        // 4. Post-guard still blocks if driver returns a denylisted app identity.
        driver.screenshotHandler = { _ in
            ScreenshotResult(
                screenshotId: "shot_denied",
                windowId: "display_main",
                app: VerifiedAppIdentity(appId: "com.1password.1password", pid: 900, bundleId: "com.1password.1password"),
                mimeType: "image/jpeg",
                base64: "AAAA",
                byteSize: 3,
                imageSizePx: ImageSize(width: 100, height: 100),
                windowBoundsLogical: Rect(x: 0, y: 0, width: 100, height: 100),
                dpiScale: 1.0,
                redactedRegionsCount: 0
            )
        }
        let (deniedLine, _) = router.handleLine("{\"jsonrpc\":\"2.0\",\"id\":4,\"method\":\"screenshot\",\"params\":{\"fullScreen\":true}}")
        let deniedResp = try decoder.decode(JsonRpcResponse.self, from: Data(deniedLine.utf8))
        XCTAssertEqual(deniedResp.error?.data?.errorCode, .appDenylisted)
    }
}
