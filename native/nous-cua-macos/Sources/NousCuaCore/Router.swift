import Foundation
import CoreGraphics

/// Driver abstraction implemented by `MacOSDriver` (live macOS APIs) and mock drivers in unit tests.
public protocol DesktopCuaDriver: AnyObject {
    func capabilities(params: CapabilitiesParams) throws -> CapabilitiesResult
    func apps(params: AppsParams) throws -> AppsResult
    func windows(params: WindowsParams) throws -> WindowsResult
    func snapshot(params: SnapshotParams) throws -> SnapshotResult
    func screenshot(params: ScreenshotParams) throws -> ScreenshotResult
    func action(params: ActionParams) throws -> ActionResult
    func inputMonitor(params: InputMonitorParams) throws -> InputMonitorResult
    func lookupWindow(windowId: String) -> WindowInfo?
    func lookupCachedElement(windowId: String, ref: String, snapshotId: String?) -> CachedElementEntry?
    func isFocusedElementSecure(windowId: String) -> Bool
    func cachedPasswordRects(windowId: String) -> [Rect]
    func lookupScreenshotSpace(screenshotId: String) -> ScreenshotCoordinateSpace?
    func shutdown()
}

public extension DesktopCuaDriver {
    func isFocusedElementSecure(windowId: String) -> Bool {
        false
    }

    func cachedPasswordRects(windowId: String) -> [Rect] {
        []
    }

    func lookupScreenshotSpace(screenshotId: String) -> ScreenshotCoordinateSpace? {
        nil
    }

    func inputMonitor(params: InputMonitorParams) throws -> InputMonitorResult {
        InputMonitorResult(supported: false, armed: false, preempted: false)
    }
}

public struct RouteResult: Sendable {
    public let response: JsonRpcResponse
    public let shouldExit: Bool

    public init(response: JsonRpcResponse, shouldExit: Bool) {
        self.response = response
        self.shouldExit = shouldExit
    }
}

/// JSON-RPC 2.0 NDJSON line router that enforces defense-in-depth security invariants
/// (immutable hard-denylist, `PASSWORD_FIELD_BLOCKED`, A11y password value scrubbing, and optional
/// Unix socket auth handshake) before and after calling `DesktopCuaDriver`.
public final class Router {
    private let driver: DesktopCuaDriver
    private let requiredAuthToken: String?
    private let onShutdown: (() -> Void)?
    private var authenticated: Bool
    private let encoder: JSONEncoder
    private let decoder: JSONDecoder

    public var isAuthenticated: Bool {
        authenticated
    }

    public init(
        driver: DesktopCuaDriver,
        requiredAuthToken: String? = nil,
        onShutdown: (() -> Void)? = nil
    ) {
        self.driver = driver
        self.requiredAuthToken = requiredAuthToken
        self.onShutdown = onShutdown
        self.authenticated = (requiredAuthToken == nil)
        let enc = JSONEncoder()
        enc.outputFormatting = [.withoutEscapingSlashes]
        self.encoder = enc
        self.decoder = JSONDecoder()
    }

    public func handleLine(_ line: String) -> (responseLine: String, shouldExit: Bool) {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let data = trimmed.data(using: .utf8) else {
            let err = JsonRpcResponse.failure(
                id: .null,
                error: JsonRpcError(code: -32700, message: "Parse error: invalid UTF-8 input")
            )
            return (encodeResponse(err), false)
        }

        let request: JsonRpcRequest
        do {
            request = try decoder.decode(JsonRpcRequest.self, from: data)
        } catch {
            let err = JsonRpcResponse.failure(
                id: .null,
                error: JsonRpcError(code: -32700, message: "Parse error: malformed JSON-RPC 2.0 request")
            )
            return (encodeResponse(err), false)
        }

        let result = handleRequest(request)
        return (encodeResponse(result.response), result.shouldExit)
    }

    public func handleRequest(_ request: JsonRpcRequest) -> RouteResult {
        guard request.jsonrpc == "2.0" else {
            return RouteResult(
                response: .failure(
                    id: request.id,
                    error: JsonRpcError(code: -32600, message: "Invalid Request: jsonrpc must be \"2.0\"")
                ),
                shouldExit: false
            )
        }

        if let expectedToken = requiredAuthToken, !authenticated {
            if request.method != "auth" {
                let failure = DesktopCuaFailure(
                    code: .permissionDenied,
                    message: "Socket client must authenticate with an auth frame before invoking \(request.method).",
                    retryable: false
                )
                return RouteResult(
                    response: .failure(id: request.id, error: failure.toJsonRpcError()),
                    shouldExit: false
                )
            }
            do {
                let authParams: AuthParams = try decodeParams(request.params, required: true)
                if !Router.constantTimeEquals(authParams.token, expectedToken) {
                    let failure = DesktopCuaFailure(
                        code: .permissionDenied,
                        message: "Invalid socket authentication token.",
                        retryable: false
                    )
                    return RouteResult(
                        response: .failure(id: request.id, error: failure.toJsonRpcError()),
                        shouldExit: false
                    )
                }
                authenticated = true
                let resp = try JsonRpcResponse.success(
                    id: request.id,
                    result: AuthResult(ok: true, pid: Int32(ProcessInfo.processInfo.processIdentifier))
                )
                return RouteResult(response: resp, shouldExit: false)
            } catch let failure as DesktopCuaFailure {
                return RouteResult(
                    response: .failure(id: request.id, error: failure.toJsonRpcError()),
                    shouldExit: false
                )
            } catch {
                return RouteResult(
                    response: .failure(
                        id: request.id,
                        error: JsonRpcError(code: -32602, message: "Invalid params for auth")
                    ),
                    shouldExit: false
                )
            }
        }

        do {
            switch request.method {
            case "auth":
                if let expectedToken = requiredAuthToken {
                    let authParams: AuthParams = try decodeParams(request.params, required: true)
                    guard Router.constantTimeEquals(authParams.token, expectedToken) else {
                        throw DesktopCuaFailure(
                            code: .permissionDenied,
                            message: "Invalid socket authentication token.",
                            retryable: false
                        )
                    }
                }
                return RouteResult(
                    response: try JsonRpcResponse.success(
                        id: request.id,
                        result: AuthResult(ok: true, pid: Int32(ProcessInfo.processInfo.processIdentifier))
                    ),
                    shouldExit: false
                )

            case "ping":
                return RouteResult(
                    response: try JsonRpcResponse.success(
                        id: request.id,
                        result: PingResult(
                            ok: true,
                            version: desktopCuaHelperVersion,
                            pid: Int32(ProcessInfo.processInfo.processIdentifier)
                        )
                    ),
                    shouldExit: false
                )

            case "capabilities":
                let params: CapabilitiesParams = try decodeParams(request.params, required: false)
                let result = try driver.capabilities(params: params)
                return RouteResult(
                    response: try JsonRpcResponse.success(id: request.id, result: result),
                    shouldExit: false
                )

            case "apps", "list_apps":
                let params: AppsParams = try decodeParams(request.params, required: false)
                let result = try driver.apps(params: params)
                return RouteResult(
                    response: try JsonRpcResponse.success(id: request.id, result: result),
                    shouldExit: false
                )

            case "windows", "list_windows":
                let params: WindowsParams = try decodeParams(request.params, required: false)
                let result = try driver.windows(params: params)
                return RouteResult(
                    response: try JsonRpcResponse.success(id: request.id, result: result),
                    shouldExit: false
                )

            case "snapshot":
                let params: SnapshotParams = try decodeParams(request.params, required: true)
                try assertWindowNotDenylisted(windowId: params.windowId)
                let rawResult = try driver.snapshot(params: params)
                try assertAppNotDenylisted(rawResult.app, windowId: rawResult.windowId)

                // Defense-in-depth A11y password value scrubbing.
                let redacted = PasswordRedactor.redactTree(rawResult.tree)
                let safeResult = SnapshotResult(
                    snapshotId: rawResult.snapshotId,
                    windowId: rawResult.windowId,
                    app: rawResult.app,
                    bounds: rawResult.bounds,
                    dpiScale: rawResult.dpiScale,
                    tree: redacted.nodes,
                    diff: rawResult.diff,
                    redactedPasswordCount: max(rawResult.redactedPasswordCount, redacted.redactedPasswordCount),
                    nodeCount: rawResult.nodeCount
                )
                return RouteResult(
                    response: try JsonRpcResponse.success(id: request.id, result: safeResult),
                    shouldExit: false
                )

            case "screenshot":
                let params: ScreenshotParams = try decodeParams(request.params, required: true)
                let normalizedWindowId = params.windowId?.trimmingCharacters(in: .whitespacesAndNewlines)
                let effectiveWindowId = (normalizedWindowId?.isEmpty == false) ? normalizedWindowId : nil
                if effectiveWindowId == nil && params.fullScreen != true {
                    return RouteResult(
                        response: .failure(
                            id: request.id,
                            error: JsonRpcError(
                                code: -32602,
                                message: "screenshot requires windowId (or fullScreen=true)"
                            )
                        ),
                        shouldExit: false
                    )
                }
                if let wid = effectiveWindowId {
                    try assertWindowNotDenylisted(windowId: wid)
                }
                let result = try driver.screenshot(params: params)
                try assertAppNotDenylisted(result.app, windowId: result.windowId)
                return RouteResult(
                    response: try JsonRpcResponse.success(id: request.id, result: result),
                    shouldExit: false
                )

            case "action":
                let params: ActionParams = try decodeParams(request.params, required: true)
                try enforceActionPreGuards(params: params)
                let result = try driver.action(params: params)
                return RouteResult(
                    response: try JsonRpcResponse.success(id: request.id, result: result),
                    shouldExit: false
                )

            case "input_monitor":
                let params: InputMonitorParams = try decodeParams(request.params, required: true)
                let result = try driver.inputMonitor(params: params)
                return RouteResult(
                    response: try JsonRpcResponse.success(id: request.id, result: result),
                    shouldExit: false
                )

            case "shutdown":
                driver.shutdown()
                onShutdown?()
                return RouteResult(
                    response: try JsonRpcResponse.success(id: request.id, result: ShutdownResult(ok: true)),
                    shouldExit: true
                )

            default:
                return RouteResult(
                    response: .failure(
                        id: request.id,
                        error: JsonRpcError(code: -32601, message: "Method not found: \(request.method)")
                    ),
                    shouldExit: false
                )
            }
        } catch let failure as DesktopCuaFailure {
            return RouteResult(
                response: .failure(id: request.id, error: failure.toJsonRpcError()),
                shouldExit: false
            )
        } catch is DecodingError {
            return RouteResult(
                response: .failure(
                    id: request.id,
                    error: JsonRpcError(code: -32602, message: "Invalid params for method \(request.method)")
                ),
                shouldExit: false
            )
        } catch {
            // Never echo raw exception descriptions for write actions in case they contain typed text.
            let safeMessage: String = (request.method == "action")
                ? "Internal error executing desktop CUA action"
                : "Internal error handling \(request.method)"
            return RouteResult(
                response: .failure(
                    id: request.id,
                    error: JsonRpcError(code: -32603, message: safeMessage)
                ),
                shouldExit: false
            )
        }
    }

    // MARK: - Defense-in-Depth Guards

    private func assertWindowNotDenylisted(windowId: String) throws {
        if let window = driver.lookupWindow(windowId: windowId) {
            try assertAppNotDenylisted(window.app, windowId: windowId)
        }
    }

    private func assertAppNotDenylisted(_ app: VerifiedAppIdentity, windowId: String?) throws {
        if HardDenylist.isDenylisted(app) {
            throw DesktopCuaFailure(
                code: .appDenylisted,
                message: "Target application is blocked by the immutable desktop CUA security denylist.",
                retryable: false,
                windowId: windowId,
                appId: normalizeDesktopCuaAppId(app.bundleId ?? app.appId)
            )
        }
    }

    private func enforceActionPreGuards(params: ActionParams) throws {
        if params.action == .launchApp {
            if let appId = params.appId, HardDenylist.isDenylistedAppId(appId) {
                throw DesktopCuaFailure(
                    code: .appDenylisted,
                    message: "Target application is blocked by the immutable desktop CUA security denylist.",
                    retryable: false,
                    appId: normalizeDesktopCuaAppId(appId)
                )
            }
            return
        }

        if let wid = params.windowId {
            try assertWindowNotDenylisted(windowId: wid)

            // Block typing or setting value into password / secure fields before reaching driver,
            // covering ref-targeted, point-only, and targetless invocations.
            if params.action == .typeText || params.action == .setValue {
                if let target = params.target {
                    if let cached = driver.lookupCachedElement(
                        windowId: wid,
                        ref: target,
                        snapshotId: params.snapshotId
                    ),
                    PasswordRedactor.isPasswordNode(cached.node) {
                        throw DesktopCuaFailure(
                            code: .passwordFieldBlocked,
                            message: "Typing into secure/password fields via desktop CUA is blocked.",
                            retryable: false,
                            windowId: wid,
                            target: target
                        )
                    }
                } else if let pt = params.point {
                    if isPointInsideCachedPasswordRect(windowId: wid, point: pt) {
                        throw DesktopCuaFailure(
                            code: .passwordFieldBlocked,
                            message: "Typing into secure/password fields via desktop CUA is blocked.",
                            retryable: false,
                            windowId: wid
                        )
                    }
                    // In background_only mode, point clicks do not move focus so typing targets
                    // the currently focused element directly.
                    if (params.focusPolicy ?? .backgroundOnly) == .backgroundOnly,
                       driver.isFocusedElementSecure(windowId: wid) {
                        throw DesktopCuaFailure(
                            code: .passwordFieldBlocked,
                            message: "Typing into secure/password fields via desktop CUA is blocked.",
                            retryable: false,
                            windowId: wid
                        )
                    }
                } else if driver.isFocusedElementSecure(windowId: wid) {
                    // Targetless type_text / set_value targets the currently focused element.
                    throw DesktopCuaFailure(
                        code: .passwordFieldBlocked,
                        message: "Typing into secure/password fields via desktop CUA is blocked.",
                        retryable: false,
                        windowId: wid
                    )
                }
            }
        }
    }

    private func isPointInsideCachedPasswordRect(windowId: String, point: Point) -> Bool {
        let passwordRects = driver.cachedPasswordRects(windowId: windowId)
        guard !passwordRects.isEmpty else { return false }

        let space: ScreenshotCoordinateSpace
        if let shotId = point.screenshotId, let recorded = driver.lookupScreenshotSpace(screenshotId: shotId) {
            space = recorded
        } else if let win = driver.lookupWindow(windowId: windowId) {
            let fallbackImgW = max(1, Int((win.bounds.width * win.dpiScale).rounded()))
            let fallbackImgH = max(1, Int((win.bounds.height * win.dpiScale).rounded()))
            space = ScreenshotCoordinateSpace(
                screenshotId: point.screenshotId ?? "fallback",
                windowId: windowId,
                windowBoundsLogical: win.bounds,
                imageSizePx: ImageSize(width: fallbackImgW, height: fallbackImgH),
                dpiScale: win.dpiScale
            )
        } else {
            return false
        }

        guard let globalPt = try? Geometry.mapPointToGlobalLogical(point: point, space: space) else {
            return false
        }
        let relX = Double(globalPt.x) - space.windowBoundsLogical.x
        let relY = Double(globalPt.y) - space.windowBoundsLogical.y
        return passwordRects.contains { rect in
            relX >= rect.x
                && relX <= rect.x + rect.width
                && relY >= rect.y
                && relY <= rect.y + rect.height
        }
    }

    private func decodeParams<T: Decodable>(_ params: [String: AnyCodable]?, required: Bool) throws -> T {
        let obj: AnyCodable
        if let params = params {
            obj = .object(params)
        } else if !required {
            obj = .object([:])
        } else {
            throw DecodingError.valueNotFound(
                T.self,
                DecodingError.Context(codingPath: [], debugDescription: "Missing required params object")
            )
        }
        return try obj.decodeAs(T.self)
    }

    private func encodeResponse(_ response: JsonRpcResponse) -> String {
        guard let data = try? encoder.encode(response),
              let str = String(data: data, encoding: .utf8) else {
            return "{\"jsonrpc\":\"2.0\",\"id\":null,\"error\":{\"code\":-32603,\"message\":\"Failed to encode JSON-RPC response\"}}"
        }
        return str
    }

    public static func constantTimeEquals(_ lhs: String, _ rhs: String) -> Bool {
        let a = Array(lhs.utf8)
        let b = Array(rhs.utf8)
        let maxLen = max(a.count, b.count)
        var diff: UInt8 = (a.count == b.count) ? 0 : 1
        for i in 0..<maxLen {
            let byteA: UInt8 = i < a.count ? a[i] : 0
            let byteB: UInt8 = i < b.count ? b[i] : 0
            diff |= (byteA ^ byteB)
        }
        return diff == 0
    }
}
