import Foundation

public let desktopCuaHelperName = "nous-cua-macos"
public let desktopCuaHelperVersion = "0.9.0"
public let desktopCuaPasswordRedacted = "[REDACTED_PASSWORD]"
public let desktopCuaMaxPayloadBytes = 4 * 1024 * 1024
public let desktopCuaInlineImageMaxBytes = 512 * 1024

/// Normalizes a verified Desktop CUA application identifier (`bundleId`, `packageFamilyName`,
/// or canonical executable path) matching `normalizeDesktopCuaAppId` in `@nous/protocol`.
public func normalizeDesktopCuaAppId(_ appId: String) -> String {
    var normalized = appId
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .replacingOccurrences(of: "\\", with: "/")
    while normalized.hasSuffix("/") {
        normalized.removeLast()
    }
    return normalized.lowercased()
}

// MARK: - Protocol Enums

public enum DesktopCuaProvider: String, Codable, Equatable, Hashable, Sendable {
    case macosAx = "macos-ax"
    case windowsUia = "windows-uia"
    case linuxAtspi = "linux-atspi"
    case none = "none"
}

public enum DesktopCuaPermissionState: String, Codable, Equatable, Hashable, Sendable {
    case granted = "granted"
    case denied = "denied"
    case unknown = "unknown"
}

public enum DesktopCuaSessionState: String, Codable, Equatable, Hashable, Sendable {
    case active = "active"
    case locked = "locked"
    case disconnected = "disconnected"
    case session0 = "session0"
    case unknown = "unknown"
}

public enum DesktopCuaFocusPolicy: String, Codable, Equatable, Hashable, Sendable {
    case backgroundOnly = "background_only"
    case allowFocus = "allow_focus"
}

public enum DesktopCuaSensitiveCategory: String, Codable, Equatable, Hashable, Sendable {
    case passwordManager = "password_manager"
    case securityAgent = "security_agent"
    case terminal = "terminal"
    case browser = "browser"
    case imMail = "im_mail"
    case systemSettings = "system_settings"
    case none = "none"
}

public enum DesktopCuaPointSpace: String, Codable, Equatable, Hashable, Sendable {
    case imagePx = "image_px"
    case windowNorm = "window_norm"
}

public enum DesktopCuaActionName: String, Codable, Equatable, Hashable, Sendable {
    case click = "click"
    case doubleClick = "double_click"
    case rightClick = "right_click"
    case move = "move"
    case drag = "drag"
    case setValue = "set_value"
    case typeText = "type_text"
    case pressKey = "press_key"
    case scroll = "scroll"
    case focus = "focus"
    case moveResize = "move_resize"
    case launchApp = "launch_app"
}

public enum DesktopCuaActionTier: String, Codable, Equatable, Hashable, Sendable {
    case a11ySemantic = "a11y_semantic"
    case backgroundEvent = "background_event"
    case foregroundInput = "foreground_input"
    case windowApi = "window_api"
}

public enum DesktopCuaScrollDirection: String, Codable, Equatable, Hashable, Sendable {
    case up = "up"
    case down = "down"
    case left = "left"
    case right = "right"
}

public enum DesktopCuaScreenshotFormat: String, Codable, Equatable, Hashable, Sendable {
    case jpeg = "jpeg"
    case png = "png"
}

public enum DesktopCuaErrorCode: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case desktopCuaDisabled = "DESKTOP_CUA_DISABLED"
    case permissionDenied = "PERMISSION_DENIED"
    case desktopSessionLocked = "DESKTOP_SESSION_LOCKED"
    case desktopSessionDisconnected = "DESKTOP_SESSION_DISCONNECTED"
    case secureDesktopActive = "SECURE_DESKTOP_ACTIVE"
    case secureInputActive = "SECURE_INPUT_ACTIVE"
    case noActiveDisplay = "NO_ACTIVE_DISPLAY"
    case windowMinimized = "WINDOW_MINIMIZED"
    case captureProtected = "CAPTURE_PROTECTED"
    case elevationRequired = "ELEVATION_REQUIRED"
    case foregroundFocusRequired = "FOREGROUND_FOCUS_REQUIRED"
    case focusDenied = "FOCUS_DENIED"
    case staleElementRef = "STALE_ELEMENT_REF"
    case appDenylisted = "APP_DENYLISTED"
    case appNotAllowlisted = "APP_NOT_ALLOWLISTED"
    case passwordFieldBlocked = "PASSWORD_FIELD_BLOCKED"
    case windowsSession0Unsupported = "WINDOWS_SESSION_0_UNSUPPORTED"
    case insecureTransportBlocked = "INSECURE_TRANSPORT_BLOCKED"
    case helperUnavailable = "HELPER_UNAVAILABLE"
    case windowNotFound = "WINDOW_NOT_FOUND"
    case humanInputPreempted = "HUMAN_INPUT_PREEMPTED"
    case windowFullscreen = "WINDOW_FULLSCREEN"

    /// Deterministic JSON-RPC 2.0 server error codes matching `DESKTOP_CUA_JSONRPC_ERROR_CODES`.
    public var jsonRpcCode: Int {
        switch self {
        case .desktopCuaDisabled: return -32000
        case .permissionDenied: return -32001
        case .desktopSessionLocked: return -32002
        case .desktopSessionDisconnected: return -32003
        case .secureDesktopActive: return -32004
        case .secureInputActive: return -32005
        case .noActiveDisplay: return -32006
        case .windowMinimized: return -32007
        case .captureProtected: return -32008
        case .elevationRequired: return -32009
        case .foregroundFocusRequired: return -32010
        case .focusDenied: return -32011
        case .staleElementRef: return -32012
        case .appDenylisted: return -32013
        case .appNotAllowlisted: return -32014
        case .passwordFieldBlocked: return -32015
        case .windowsSession0Unsupported: return -32016
        case .insecureTransportBlocked: return -32017
        case .helperUnavailable: return -32018
        case .windowNotFound: return -32019
        case .humanInputPreempted: return -32020
        case .windowFullscreen: return -32021
        }
    }

    public var defaultRetryable: Bool {
        switch self {
        case .desktopSessionLocked,
             .desktopSessionDisconnected,
             .secureDesktopActive,
             .secureInputActive,
             .noActiveDisplay,
             .windowMinimized,
             .foregroundFocusRequired,
             .focusDenied,
             .staleElementRef,
             .helperUnavailable,
             .windowNotFound,
             .humanInputPreempted:
            return true
        case .desktopCuaDisabled,
             .permissionDenied,
             .captureProtected,
             .elevationRequired,
             .appDenylisted,
             .appNotAllowlisted,
             .passwordFieldBlocked,
             .windowsSession0Unsupported,
             .insecureTransportBlocked,
             .windowFullscreen:
            return false
        }
    }
}

// MARK: - Dynamic JSON Helpers

public enum JsonRpcId: Codable, Equatable, Hashable, Sendable {
    case string(String)
    case int(Int64)
    case null

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let intVal = try? container.decode(Int64.self) {
            self = .int(intVal)
        } else if let strVal = try? container.decode(String.self) {
            self = .string(strVal)
        } else {
            throw DecodingError.typeMismatch(
                JsonRpcId.self,
                DecodingError.Context(
                    codingPath: decoder.codingPath,
                    debugDescription: "JSON-RPC id must be a string, integer, or null"
                )
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .string(let s):
            try container.encode(s)
        case .int(let n):
            try container.encode(n)
        case .null:
            try container.encodeNil()
        }
    }
}

public enum AnyCodable: Codable, Equatable, Sendable {
    case null
    case bool(Bool)
    case int(Int64)
    case double(Double)
    case string(String)
    case array([AnyCodable])
    case object([String: AnyCodable])

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let boolVal = try? container.decode(Bool.self) {
            self = .bool(boolVal)
        } else if let intVal = try? container.decode(Int64.self) {
            self = .int(intVal)
        } else if let doubleVal = try? container.decode(Double.self) {
            self = .double(doubleVal)
        } else if let strVal = try? container.decode(String.self) {
            self = .string(strVal)
        } else if let arrVal = try? container.decode([AnyCodable].self) {
            self = .array(arrVal)
        } else if let objVal = try? container.decode([String: AnyCodable].self) {
            self = .object(objVal)
        } else {
            throw DecodingError.dataCorruptedError(
                in: container,
                debugDescription: "Unsupported JSON value"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null:
            try container.encodeNil()
        case .bool(let b):
            try container.encode(b)
        case .int(let n):
            try container.encode(n)
        case .double(let d):
            try container.encode(d)
        case .string(let s):
            try container.encode(s)
        case .array(let arr):
            try container.encode(arr)
        case .object(let obj):
            try container.encode(obj)
        }
    }

    public static func fromEncodable<T: Encodable>(_ value: T) throws -> AnyCodable {
        let data = try JSONEncoder().encode(value)
        return try JSONDecoder().decode(AnyCodable.self, from: data)
    }

    public func decodeAs<T: Decodable>(_ type: T.Type) throws -> T {
        let data = try JSONEncoder().encode(self)
        return try JSONDecoder().decode(type, from: data)
    }

    public var stringValue: String? {
        if case .string(let s) = self { return s }
        return nil
    }

    public var boolValue: Bool? {
        if case .bool(let b) = self { return b }
        return nil
    }

    public var intValue: Int64? {
        if case .int(let n) = self { return n }
        return nil
    }
}

// MARK: - JSON-RPC 2.0 Envelopes & Structured Errors

public struct JsonRpcRequest: Codable, Equatable, Sendable {
    public let jsonrpc: String
    public let id: JsonRpcId
    public let method: String
    public let params: [String: AnyCodable]?

    public init(
        jsonrpc: String = "2.0",
        id: JsonRpcId,
        method: String,
        params: [String: AnyCodable]? = nil
    ) {
        self.jsonrpc = jsonrpc
        self.id = id
        self.method = method
        self.params = params
    }
}

public struct JsonRpcErrorData: Codable, Equatable, Sendable {
    public let errorCode: DesktopCuaErrorCode?
    public let retryable: Bool?
    public let detail: String?
    public let windowId: String?
    public let appId: String?
    public let target: String?

    public init(
        errorCode: DesktopCuaErrorCode? = nil,
        retryable: Bool? = nil,
        detail: String? = nil,
        windowId: String? = nil,
        appId: String? = nil,
        target: String? = nil
    ) {
        self.errorCode = errorCode
        self.retryable = retryable
        self.detail = detail
        self.windowId = windowId
        self.appId = appId
        self.target = target
    }
}

public struct JsonRpcError: Codable, Equatable, Sendable {
    public let code: Int
    public let message: String
    public let data: JsonRpcErrorData?

    public init(code: Int, message: String, data: JsonRpcErrorData? = nil) {
        self.code = code
        self.message = message
        self.data = data
    }
}

public struct JsonRpcResponse: Codable, Equatable, Sendable {
    public let jsonrpc: String
    public let id: JsonRpcId
    public let result: AnyCodable?
    public let error: JsonRpcError?

    public init(
        jsonrpc: String = "2.0",
        id: JsonRpcId,
        result: AnyCodable? = nil,
        error: JsonRpcError? = nil
    ) {
        self.jsonrpc = jsonrpc
        self.id = id
        self.result = result
        self.error = error
    }

    public static func success<T: Encodable>(id: JsonRpcId, result: T) throws -> JsonRpcResponse {
        let encoded = try AnyCodable.fromEncodable(result)
        return JsonRpcResponse(jsonrpc: "2.0", id: id, result: encoded, error: nil)
    }

    public static func failure(id: JsonRpcId, error: JsonRpcError) -> JsonRpcResponse {
        JsonRpcResponse(jsonrpc: "2.0", id: id, result: nil, error: error)
    }
}

public struct DesktopCuaFailure: Error, Equatable, Sendable {
    public let code: DesktopCuaErrorCode
    public let message: String
    public let retryable: Bool
    public let detail: String?
    public let windowId: String?
    public let appId: String?
    public let target: String?

    public init(
        code: DesktopCuaErrorCode,
        message: String,
        retryable: Bool? = nil,
        detail: String? = nil,
        windowId: String? = nil,
        appId: String? = nil,
        target: String? = nil
    ) {
        self.code = code
        self.message = message
        self.retryable = retryable ?? code.defaultRetryable
        self.detail = detail
        self.windowId = windowId
        self.appId = appId
        self.target = target
    }

    public func toJsonRpcError() -> JsonRpcError {
        JsonRpcError(
            code: code.jsonRpcCode,
            message: message,
            data: JsonRpcErrorData(
                errorCode: code,
                retryable: retryable,
                detail: detail,
                windowId: windowId,
                appId: appId,
                target: target
            )
        )
    }
}

// MARK: - Domain & RPC Structs

public struct DesktopCuaPermissions: Codable, Equatable, Sendable {
    public let accessibility: DesktopCuaPermissionState?
    public let screenRecording: DesktopCuaPermissionState?

    public init(
        accessibility: DesktopCuaPermissionState? = nil,
        screenRecording: DesktopCuaPermissionState? = nil
    ) {
        self.accessibility = accessibility
        self.screenRecording = screenRecording
    }
}

public struct CapabilitiesParams: Codable, Equatable, Sendable {
    public let refresh: Bool?

    public init(refresh: Bool? = nil) {
        self.refresh = refresh
    }
}

public struct CapabilitiesResult: Codable, Equatable, Sendable {
    public let available: Bool
    public let provider: DesktopCuaProvider
    public let backgroundInput: Bool
    public let helperVersion: String?
    public let responsibleProcess: String?
    public let sessionState: DesktopCuaSessionState?
    public let permissions: DesktopCuaPermissions?
    public let unavailableReason: DesktopCuaErrorCode?

    public init(
        available: Bool,
        provider: DesktopCuaProvider,
        backgroundInput: Bool,
        helperVersion: String? = nil,
        responsibleProcess: String? = nil,
        sessionState: DesktopCuaSessionState? = nil,
        permissions: DesktopCuaPermissions? = nil,
        unavailableReason: DesktopCuaErrorCode? = nil
    ) {
        self.available = available
        self.provider = provider
        self.backgroundInput = backgroundInput
        self.helperVersion = helperVersion
        self.responsibleProcess = responsibleProcess
        self.sessionState = sessionState
        self.permissions = permissions
        self.unavailableReason = unavailableReason
    }
}

public typealias DesktopCuaCapabilities = CapabilitiesResult

public struct VerifiedAppIdentity: Codable, Equatable, Hashable, Sendable {
    public let appId: String
    public let pid: Int32
    public let processStartTimeMs: Int64?
    public let bundleId: String?
    public let executablePath: String?
    public let packageFamilyName: String?
    public let signingTeamId: String?
    public let codeSignValid: Bool?
    public let elevated: Bool?
    public let sensitiveCategory: DesktopCuaSensitiveCategory?

    public init(
        appId: String,
        pid: Int32,
        processStartTimeMs: Int64? = nil,
        bundleId: String? = nil,
        executablePath: String? = nil,
        packageFamilyName: String? = nil,
        signingTeamId: String? = nil,
        codeSignValid: Bool? = nil,
        elevated: Bool? = nil,
        sensitiveCategory: DesktopCuaSensitiveCategory? = nil
    ) {
        self.appId = appId
        self.pid = pid
        self.processStartTimeMs = processStartTimeMs
        self.bundleId = bundleId
        self.executablePath = executablePath
        self.packageFamilyName = packageFamilyName
        self.signingTeamId = signingTeamId
        self.codeSignValid = codeSignValid
        self.elevated = elevated
        self.sensitiveCategory = sensitiveCategory
    }
}

public struct Rect: Codable, Equatable, Hashable, Sendable {
    public let x: Double
    public let y: Double
    public let width: Double
    public let height: Double

    public init(x: Double, y: Double, width: Double, height: Double) {
        self.x = x
        self.y = y
        self.width = max(0, width)
        self.height = max(0, height)
    }
}

public struct AppInfo: Codable, Equatable, Sendable {
    public let app: VerifiedAppIdentity
    public let name: String
    public let active: Bool
    public let windowCount: Int

    public init(app: VerifiedAppIdentity, name: String, active: Bool, windowCount: Int) {
        self.app = app
        self.name = name
        self.active = active
        self.windowCount = windowCount
    }
}

public struct AppsParams: Codable, Equatable, Sendable {
    public let includeBackground: Bool?

    public init(includeBackground: Bool? = nil) {
        self.includeBackground = includeBackground
    }
}

public struct AppsResult: Codable, Equatable, Sendable {
    public let apps: [AppInfo]

    public init(apps: [AppInfo]) {
        self.apps = apps
    }
}

public struct WindowInfo: Codable, Equatable, Sendable {
    public let windowId: String
    public let pid: Int32
    public let processStartTimeMs: Int64?
    public let title: String
    public let app: VerifiedAppIdentity
    public let bounds: Rect
    public let dpiScale: Double
    public let minimized: Bool
    public let focused: Bool
    public let elevated: Bool

    public init(
        windowId: String,
        pid: Int32,
        processStartTimeMs: Int64? = nil,
        title: String,
        app: VerifiedAppIdentity,
        bounds: Rect,
        dpiScale: Double = 1.0,
        minimized: Bool = false,
        focused: Bool = false,
        elevated: Bool = false
    ) {
        self.windowId = windowId
        self.pid = pid
        self.processStartTimeMs = processStartTimeMs
        self.title = title
        self.app = app
        self.bounds = bounds
        self.dpiScale = dpiScale
        self.minimized = minimized
        self.focused = focused
        self.elevated = elevated
    }

    private enum CodingKeys: String, CodingKey {
        case windowId, pid, processStartTimeMs, title, app, bounds, dpiScale, minimized, focused, elevated
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.windowId = try c.decode(String.self, forKey: .windowId)
        self.pid = try c.decode(Int32.self, forKey: .pid)
        self.processStartTimeMs = try c.decodeIfPresent(Int64.self, forKey: .processStartTimeMs)
        self.title = try c.decode(String.self, forKey: .title)
        self.app = try c.decode(VerifiedAppIdentity.self, forKey: .app)
        self.bounds = try c.decode(Rect.self, forKey: .bounds)
        self.dpiScale = try c.decodeIfPresent(Double.self, forKey: .dpiScale) ?? 1.0
        self.minimized = try c.decodeIfPresent(Bool.self, forKey: .minimized) ?? false
        self.focused = try c.decodeIfPresent(Bool.self, forKey: .focused) ?? false
        self.elevated = try c.decodeIfPresent(Bool.self, forKey: .elevated) ?? false
    }
}

public struct WindowsParams: Codable, Equatable, Sendable {
    public let appId: String?
    public let includeMinimized: Bool?

    public init(appId: String? = nil, includeMinimized: Bool? = nil) {
        self.appId = appId
        self.includeMinimized = includeMinimized
    }
}

public struct WindowsResult: Codable, Equatable, Sendable {
    public let windows: [WindowInfo]

    public init(windows: [WindowInfo]) {
        self.windows = windows
    }
}

public struct A11yNode: Codable, Equatable, Sendable {
    public var ref: String
    public var role: String
    public var name: String?
    public var value: String?
    public var description: String?
    public var bounds: Rect?
    public var enabled: Bool?
    public var focused: Bool?
    public var isPassword: Bool?
    public var interactive: Bool?
    public var children: [A11yNode]?

    public init(
        ref: String,
        role: String,
        name: String? = nil,
        value: String? = nil,
        description: String? = nil,
        bounds: Rect? = nil,
        enabled: Bool? = nil,
        focused: Bool? = nil,
        isPassword: Bool? = nil,
        interactive: Bool? = nil,
        children: [A11yNode]? = nil
    ) {
        self.ref = ref
        self.role = role
        self.name = name
        self.value = value
        self.description = description
        self.bounds = bounds
        self.enabled = enabled
        self.focused = focused
        self.isPassword = isPassword
        self.interactive = interactive
        self.children = children
    }
}

public struct TreeDiffChange: Codable, Equatable, Sendable {
    public let ref: String
    public let fields: [String: AnyCodable]

    public init(ref: String, fields: [String: AnyCodable]) {
        self.ref = ref
        self.fields = fields
    }
}

public struct TreeDiff: Codable, Equatable, Sendable {
    public let baseSnapshotId: String
    public let added: [A11yNode]
    public let removedRefs: [String]
    public let changed: [TreeDiffChange]

    public init(
        baseSnapshotId: String,
        added: [A11yNode],
        removedRefs: [String],
        changed: [TreeDiffChange]
    ) {
        self.baseSnapshotId = baseSnapshotId
        self.added = added
        self.removedRefs = removedRefs
        self.changed = changed
    }
}

public struct SnapshotParams: Codable, Equatable, Sendable {
    public let windowId: String
    public let maxDepth: Int?
    public let interactiveOnly: Bool?
    public let delta: Bool?
    public let baseSnapshotId: String?

    public init(
        windowId: String,
        maxDepth: Int? = nil,
        interactiveOnly: Bool? = nil,
        delta: Bool? = nil,
        baseSnapshotId: String? = nil
    ) {
        self.windowId = windowId
        self.maxDepth = maxDepth
        self.interactiveOnly = interactiveOnly
        self.delta = delta
        self.baseSnapshotId = baseSnapshotId
    }
}

public struct SnapshotResult: Codable, Equatable, Sendable {
    public let snapshotId: String
    public let windowId: String
    public let app: VerifiedAppIdentity
    public let bounds: Rect
    public let dpiScale: Double
    public let tree: [A11yNode]
    public let diff: TreeDiff?
    public let redactedPasswordCount: Int
    public let nodeCount: Int

    public init(
        snapshotId: String,
        windowId: String,
        app: VerifiedAppIdentity,
        bounds: Rect,
        dpiScale: Double,
        tree: [A11yNode],
        diff: TreeDiff? = nil,
        redactedPasswordCount: Int,
        nodeCount: Int
    ) {
        self.snapshotId = snapshotId
        self.windowId = windowId
        self.app = app
        self.bounds = bounds
        self.dpiScale = dpiScale
        self.tree = tree
        self.diff = diff
        self.redactedPasswordCount = redactedPasswordCount
        self.nodeCount = nodeCount
    }
}

public struct ImageSize: Codable, Equatable, Hashable, Sendable {
    public let width: Int
    public let height: Int

    public init(width: Int, height: Int) {
        self.width = width
        self.height = height
    }
}

public struct CropRect: Codable, Equatable, Sendable {
    public let x: Double
    public let y: Double
    public let width: Double
    public let height: Double
    public let space: DesktopCuaPointSpace
    public let screenshotId: String?

    public init(
        x: Double,
        y: Double,
        width: Double,
        height: Double,
        space: DesktopCuaPointSpace,
        screenshotId: String? = nil
    ) {
        self.x = x
        self.y = y
        self.width = width
        self.height = height
        self.space = space
        self.screenshotId = screenshotId
    }
}

public struct ScreenshotParams: Codable, Equatable, Sendable {
    public let windowId: String?
    public let fullScreen: Bool?
    public let annotated: Bool?
    public let format: DesktopCuaScreenshotFormat?
    public let quality: Int?
    public let maxWidth: Int?
    public let crop: CropRect?
    public let inlineImage: Bool?

    public init(
        windowId: String? = nil,
        fullScreen: Bool? = nil,
        annotated: Bool? = nil,
        format: DesktopCuaScreenshotFormat? = nil,
        quality: Int? = nil,
        maxWidth: Int? = nil,
        crop: CropRect? = nil,
        inlineImage: Bool? = nil
    ) {
        self.windowId = windowId
        self.fullScreen = fullScreen
        self.annotated = annotated
        self.format = format
        self.quality = quality
        self.maxWidth = maxWidth
        self.crop = crop
        self.inlineImage = inlineImage
    }
}

public struct ScreenshotResult: Codable, Equatable, Sendable {
    public let screenshotId: String
    public let windowId: String
    public let app: VerifiedAppIdentity
    public let mimeType: String
    public let base64: String
    public let byteSize: Int
    public let imageSizePx: ImageSize
    public let windowBoundsLogical: Rect
    public let cropBoundsLogical: Rect?
    public let dpiScale: Double
    public let redactedRegionsCount: Int
    public let borderShown: Bool?
    public let captureBackend: String?

    public init(
        screenshotId: String,
        windowId: String,
        app: VerifiedAppIdentity,
        mimeType: String,
        base64: String,
        byteSize: Int,
        imageSizePx: ImageSize,
        windowBoundsLogical: Rect,
        cropBoundsLogical: Rect? = nil,
        dpiScale: Double,
        redactedRegionsCount: Int,
        borderShown: Bool? = nil,
        captureBackend: String? = nil
    ) {
        self.screenshotId = screenshotId
        self.windowId = windowId
        self.app = app
        self.mimeType = mimeType
        self.base64 = base64
        self.byteSize = byteSize
        self.imageSizePx = imageSizePx
        self.windowBoundsLogical = windowBoundsLogical
        self.cropBoundsLogical = cropBoundsLogical
        self.dpiScale = dpiScale
        self.redactedRegionsCount = redactedRegionsCount
        self.borderShown = borderShown
        self.captureBackend = captureBackend
    }
}

public struct Point: Codable, Equatable, Sendable {
    public let x: Double
    public let y: Double
    public let space: DesktopCuaPointSpace
    public let screenshotId: String?

    public init(x: Double, y: Double, space: DesktopCuaPointSpace, screenshotId: String? = nil) {
        self.x = x
        self.y = y
        self.space = space
        self.screenshotId = screenshotId
    }
}

public struct ActionParams: Codable, Equatable, Sendable {
    public let windowId: String?
    public let action: DesktopCuaActionName
    public let target: String?
    public let snapshotId: String?
    public let point: Point?
    public let toPoint: Point?
    public let text: String?
    public let keys: [String]?
    public let direction: DesktopCuaScrollDirection?
    public let amount: Int?
    public let bounds: Rect?
    public let appId: String?
    public let focusPolicy: DesktopCuaFocusPolicy?

    public init(
        windowId: String? = nil,
        action: DesktopCuaActionName,
        target: String? = nil,
        snapshotId: String? = nil,
        point: Point? = nil,
        toPoint: Point? = nil,
        text: String? = nil,
        keys: [String]? = nil,
        direction: DesktopCuaScrollDirection? = nil,
        amount: Int? = nil,
        bounds: Rect? = nil,
        appId: String? = nil,
        focusPolicy: DesktopCuaFocusPolicy? = nil
    ) {
        self.windowId = windowId
        self.action = action
        self.target = target
        self.snapshotId = snapshotId
        self.point = point
        self.toPoint = toPoint
        self.text = text
        self.keys = keys
        self.direction = direction
        self.amount = amount
        self.bounds = bounds
        self.appId = appId
        self.focusPolicy = focusPolicy
    }
}

public struct ActionResult: Codable, Equatable, Sendable {
    public let ok: Bool
    public let action: DesktopCuaActionName
    public let windowId: String?
    public let tierUsed: DesktopCuaActionTier?
    public let focusChanged: Bool?
    public let detail: String?

    public init(
        ok: Bool,
        action: DesktopCuaActionName,
        windowId: String? = nil,
        tierUsed: DesktopCuaActionTier? = nil,
        focusChanged: Bool? = nil,
        detail: String? = nil
    ) {
        self.ok = ok
        self.action = action
        self.windowId = windowId
        self.tierUsed = tierUsed
        self.focusChanged = focusChanged
        self.detail = detail
    }
}

public struct ShutdownResult: Codable, Equatable, Sendable {
    public let ok: Bool

    public init(ok: Bool = true) {
        self.ok = ok
    }
}

public struct PingResult: Codable, Equatable, Sendable {
    public let ok: Bool
    public let version: String
    public let pid: Int32?

    public init(ok: Bool = true, version: String = desktopCuaHelperVersion, pid: Int32? = nil) {
        self.ok = ok
        self.version = version
        self.pid = pid
    }
}

public struct AuthParams: Codable, Equatable, Sendable {
    public let token: String

    public init(token: String) {
        self.token = token
    }
}

public struct AuthResult: Codable, Equatable, Sendable {
    public let ok: Bool
    public let pid: Int32?

    public init(ok: Bool = true, pid: Int32? = nil) {
        self.ok = ok
        self.pid = pid
    }
}

public enum InputMonitorAction: String, Codable, Equatable, Hashable, Sendable {
    case arm = "arm"
    case check = "check"
    case disarm = "disarm"
}

public enum InputMonitorReason: String, Codable, Equatable, Hashable, Sendable {
    case mouseMove = "mouse_move"
    case mouseClick = "mouse_click"
    case escapeKey = "escape_key"
    case physicalInput = "physical_input"
}

public struct InputMonitorParams: Codable, Equatable, Sendable {
    public let action: InputMonitorAction
    public let deadbandPx: Double?

    public init(action: InputMonitorAction, deadbandPx: Double? = nil) {
        self.action = action
        self.deadbandPx = deadbandPx
    }
}

public struct InputMonitorResult: Codable, Equatable, Sendable {
    public let supported: Bool
    public let armed: Bool
    public let preempted: Bool
    public let reason: InputMonitorReason?
    public let timestampMs: Int64?

    public init(
        supported: Bool,
        armed: Bool,
        preempted: Bool,
        reason: InputMonitorReason? = nil,
        timestampMs: Int64? = nil
    ) {
        self.supported = supported
        self.armed = armed
        self.preempted = preempted
        self.reason = reason
        self.timestampMs = timestampMs
    }
}

public struct VersionInfo: Codable, Equatable, Sendable {
    public let name: String
    public let version: String

    public init(name: String = desktopCuaHelperName, version: String = desktopCuaHelperVersion) {
        self.name = name
        self.version = version
    }
}
