import Foundation
#if canImport(CoreFoundation)
import CoreFoundation
#endif
#if canImport(Security)
import Security
#endif

// MARK: - Plugin Surface Theme & Context Types

public enum PluginThemeMode: String, Codable, Sendable, Equatable {
    case light
    case dark
}

public enum PluginDensityMode: String, Codable, Sendable, Equatable {
    case comfortable
    case compact
}

public struct PluginSurfaceContextSource: Codable, Sendable, Equatable {
    public let id: String
    public let kind: String

    public init(id: String, kind: String) {
        self.id = id
        self.kind = kind
    }
}

public struct PluginSurfaceContext: Codable, Sendable, Equatable {
    public let pluginId: String
    public let surfaceId: String
    public let slot: String
    public let theme: PluginThemeMode
    public let density: PluginDensityMode
    public let isMobile: Bool
    public let workstreamId: String?
    public let config: [String: JSONValue]
    public let sources: [PluginSurfaceContextSource]

    public init(
        pluginId: String,
        surfaceId: String,
        slot: String,
        theme: PluginThemeMode,
        density: PluginDensityMode = .comfortable,
        isMobile: Bool = true,
        workstreamId: String? = nil,
        config: [String: JSONValue] = [:],
        sources: [PluginSurfaceContextSource] = []
    ) {
        self.pluginId = pluginId
        self.surfaceId = surfaceId
        self.slot = slot
        self.theme = theme
        self.density = density
        self.isMobile = isMobile
        self.workstreamId = workstreamId
        self.config = config
        self.sources = sources
    }

    public func toJSONValue() -> JSONValue {
        .object([
            "pluginId": .string(pluginId),
            "surfaceId": .string(surfaceId),
            "slot": .string(slot),
            "theme": .string(theme.rawValue),
            "density": .string(density.rawValue),
            "isMobile": .bool(isMobile),
            "workstreamId": workstreamId.map { .string($0) } ?? .null,
            "config": .object(config),
            "sources": .array(sources.map { .object(["id": .string($0.id), "kind": .string($0.kind)]) }),
        ])
    }
}

public enum PluginExternalUrlValidation: Sendable, Equatable {
    case allowed(URL)
    case denied(code: String, message: String)
}

public struct PluginValidatedRpcRequest: Sendable, Equatable {
    public let reqId: String
    public let method: String
    public let params: JSONValue

    public init(reqId: String, method: String, params: JSONValue) {
        self.reqId = reqId
        self.method = method
        self.params = params
    }
}

public struct PluginBridgeError: Error, Sendable, Equatable, LocalizedError {
    public let code: String
    public let message: String

    public init(code: String, message: String) {
        self.code = code
        self.message = message
    }

    public var errorDescription: String? { message }
}

// MARK: - Zero-Network Plugin Bridge Security & Document Builder

/// Pure-Foundation security, HTML sanitization, Craft 3.0 CSS token injection, and `window.nous`
/// SDK bridge helpers shared between `NousApp`'s `WKWebView` host and `NousCoreTests`.
public enum PluginBridgeSecurity {
    /// Strict zero-network CSP matching `apps/web/src/lib/plugin-bridge.ts`.
    public static let zeroNetworkCSP =
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:;"

    public static let rpcProtocol = "nous-plugin-rpc-v1"
    public static let wkMessageHandlerName = "nousPluginRpc"
    public static let hostReceiveFunctionName = "__nousPluginHostReceive"

    private static let metaCspRegex = try! NSRegularExpression(
        pattern: #"<meta\b[^>]*\bhttp-equiv\s*=\s*(?:"\s*content-security-policy\s*"|'\s*content-security-policy\s*'|content-security-policy\b)[^>]*>"#,
        options: [.caseInsensitive]
    )
    private static let baseTagRegex = try! NSRegularExpression(
        pattern: #"<base\b[^>]*>"#,
        options: [.caseInsensitive]
    )
    private static let headTagRegex = try! NSRegularExpression(
        pattern: #"<head\b[^>]*>([\s\S]*?)<\/head\s*>"#,
        options: [.caseInsensitive]
    )
    private static let bodyTagRegex = try! NSRegularExpression(
        pattern: #"<body\b[^>]*>([\s\S]*?)<\/body\s*>"#,
        options: [.caseInsensitive]
    )
    private static let doctypeRegex = try! NSRegularExpression(
        pattern: #"<!doctype[^>]*>"#,
        options: [.caseInsensitive]
    )
    private static let htmlOpenTagRegex = try! NSRegularExpression(
        pattern: #"<html\b[^>]*>"#,
        options: [.caseInsensitive]
    )
    private static let htmlCloseTagRegex = try! NSRegularExpression(
        pattern: #"<\/html\s*>"#,
        options: [.caseInsensitive]
    )

    // MARK: - Cryptographic Channel Token

    /// Generates a fresh per-load 24-byte (48-hex-char) cryptographic channel token.
    public static func generateChannelToken() -> String {
        var bytes = [UInt8](repeating: 0, count: 24)
        #if canImport(Security)
        let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        if status != errSecSuccess {
            var rng = SystemRandomNumberGenerator()
            for idx in bytes.indices {
                bytes[idx] = UInt8.random(in: 0...255, using: &rng)
            }
        }
        #else
        var rng = SystemRandomNumberGenerator()
        for idx in bytes.indices {
            bytes[idx] = UInt8.random(in: 0...255, using: &rng)
        }
        #endif
        return bytes.map { String(format: "%02x", $0) }.joined()
    }

    /// Constant-time UTF-8 byte comparison to avoid timing leaks on `channelToken` checks.
    public static func constantTimeEqual(_ lhs: String, _ rhs: String) -> Bool {
        let a = Array(lhs.utf8)
        let b = Array(rhs.utf8)
        guard !a.isEmpty, a.count == b.count else { return false }
        var diff: UInt8 = 0
        for i in 0..<a.count {
            diff |= (a[i] ^ b[i])
        }
        return diff == 0
    }

    // MARK: - HTML Sanitization

    /// Belt-and-suspenders client-side HTML sanitization on top of Hub bundle sanitization:
    /// strips any `<meta http-equiv="content-security-policy">` and `<base>` tags.
    public static func sanitizeBundleHtml(_ rawHtml: String) -> String {
        let withoutMeta = replaceRegex(rawHtml, regex: metaCspRegex, with: "")
        return replaceRegex(withoutMeta, regex: baseTagRegex, with: "")
    }

    // MARK: - External Link Domain & Host Action Security Policies

    private static func normalizeDomainPart(_ raw: String) -> String {
        var value = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        while value.hasSuffix(".") {
            value.removeLast()
        }
        return value
    }

    /// Matches a URL hostname against an allowlisted domain pattern (exact match or `*.domain` wildcard).
    /// Rejects bare wildcards (`*`, `*.`), single-label wildcards (`*.com`), mid-pattern wildcards,
    /// apex domains against `*.domain`, and suffix confusion (`evil-example.com`).
    public static func matchesExternalLinkDomain(hostname: String, pattern: String) -> Bool {
        let host = normalizeDomainPart(hostname)
        let pat = normalizeDomainPart(pattern)
        guard !host.isEmpty, !pat.isEmpty else { return false }
        guard pat != "*", pat != "*." else { return false }

        if pat.hasPrefix("*.") {
            let suffix = String(pat.dropFirst(2))
            guard !suffix.isEmpty, !suffix.contains("*"), suffix.contains(".") else {
                return false
            }
            let dottedSuffix = ".\(suffix)"
            return host.count > dottedSuffix.count && host.hasSuffix(dottedSuffix)
        }

        if pat.contains("*") {
            return false
        }
        return host == pat
    }

    /// Validates that a plugin-requested external URL uses `http:` or `https:` AND matches the
    /// plugin's `permissions.externalLinkDomains` allowlist.
    public static func validateExternalUrl(
        _ rawUrl: String,
        allowedDomains: [String]
    ) -> PluginExternalUrlValidation {
        let trimmed = rawUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return .denied(code: "INVALID_PARAMS", message: "External URL must be a non-empty string")
        }
        guard let components = URLComponents(string: trimmed),
              let url = components.url,
              let scheme = components.scheme?.lowercased(),
              !scheme.isEmpty else {
            return .denied(code: "INVALID_URL", message: "Invalid external URL: \"\(rawUrl)\"")
        }
        guard scheme == "http" || scheme == "https" else {
            return .denied(
                code: "PERMISSION_DENIED",
                message: "Disallowed URL protocol \"\(scheme):\"; only http: and https: are permitted"
            )
        }
        guard let host = components.host?.trimmingCharacters(in: .whitespacesAndNewlines), !host.isEmpty else {
            return .denied(code: "INVALID_URL", message: "External URL is missing hostname")
        }
        let matched = allowedDomains.contains { matchesExternalLinkDomain(hostname: host, pattern: $0) }
        guard matched else {
            return .denied(
                code: "PERMISSION_DENIED",
                message: "Domain \"\(host)\" is not declared in plugin permissions.externalLinkDomains"
            )
        }
        return .allowed(url)
    }

    /// Strict allowlist check verifying a host action is declared in `plugin.permissions.hostActions`.
    public static func isHostActionAllowed(
        _ actionName: String,
        allowedHostActions: [String]
    ) -> Bool {
        let clean = actionName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return false }
        return allowedHostActions.contains(clean)
    }

    // MARK: - Incoming RPC Message Validation

    /// Validates an incoming `WKScriptMessage` payload converted to `JSONValue`.
    /// Enforces `protocol`, `kind`, constant-time `channelToken`, bounded `reqId`, and `method`.
    public static func validateIncomingRpcPayload(
        _ payload: JSONValue,
        expectedToken: String
    ) -> PluginValidatedRpcRequest? {
        guard !expectedToken.isEmpty,
              let dict = payload.objectValue,
              dict["protocol"]?.stringValue == rpcProtocol,
              dict["kind"]?.stringValue == "rpc_request",
              let token = dict["channelToken"]?.stringValue,
              constantTimeEqual(token, expectedToken),
              let reqId = dict["reqId"]?.stringValue,
              !reqId.isEmpty, reqId.count <= 128,
              let method = dict["method"]?.stringValue,
              !method.isEmpty, method.count <= 64 else {
            return nil
        }
        return PluginValidatedRpcRequest(
            reqId: reqId,
            method: method,
            params: dict["params"] ?? .object([:])
        )
    }

    /// Converts an Objective-C/WebKit `WKScriptMessage.body` dictionary into `JSONValue` and validates it.
    public static func validateIncomingRpcBody(
        _ body: Any,
        expectedToken: String
    ) -> PluginValidatedRpcRequest? {
        guard let payload = jsonValue(fromBridgeObject: body) else {
            return nil
        }
        return validateIncomingRpcPayload(payload, expectedToken: expectedToken)
    }

    /// Converts Foundation JSON objects (`NSDictionary`, `NSArray`, `NSString`, `NSNumber`, `NSNull`)
    /// delivered by `WKScriptMessage.body` into a `Sendable` `JSONValue`.
    public static func jsonValue(fromBridgeObject raw: Any?) -> JSONValue? {
        guard let raw else { return .null }
        if raw is NSNull { return .null }
        if let s = raw as? String { return .string(s) }
        if let num = raw as? NSNumber {
            // Distinguish Bool bridged as CFBoolean from numeric NSNumber
            if CFGetTypeID(num) == CFBooleanGetTypeID() {
                return .bool(num.boolValue)
            }
            let d = num.doubleValue
            return d.isFinite ? .number(d) : .null
        }
        if let b = raw as? Bool { return .bool(b) }
        if let dict = raw as? [String: Any] {
            var out: [String: JSONValue] = [:]
            out.reserveCapacity(dict.count)
            for (k, v) in dict {
                out[k] = jsonValue(fromBridgeObject: v) ?? .null
            }
            return .object(out)
        }
        if let arr = raw as? [Any] {
            return .array(arr.map { jsonValue(fromBridgeObject: $0) ?? .null })
        }
        return nil
    }

    // MARK: - Craft 3.0 CSS Tokens & Zero-Network HTML Document Builder

    public static func craft3ThemeVars(
        theme: PluginThemeMode,
        density: PluginDensityMode = .comfortable
    ) -> [String: String] {
        var vars: [String: String] = [
            "--bg-canvas": "#f8f8fa",
            "--bg-sidebar": "#f1f2f5",
            "--bg-surface": "#ffffff",
            "--bg-elevated": "#ffffff",
            "--bg-subtle": "#eceef2",
            "--bg-hover": "rgba(15, 23, 42, 0.045)",
            "--bg-active": "rgba(15, 23, 42, 0.075)",
            "--bg-code": "#f5f6f9",
            "--bg-user-bubble": "#eef2fa",
            "--text-primary": "#18181b",
            "--text-secondary": "#52525b",
            "--text-muted": "#71717a",
            "--text-faint": "#a1a1aa",
            "--border-hairline": "rgba(15, 23, 42, 0.068)",
            "--border-strong": "rgba(15, 23, 42, 0.125)",
            "--accent-primary": "#2563eb",
            "--accent-primary-hover": "#1d4ed8",
            "--accent-primary-fg": "#ffffff",
            "--accent-btn-bg": "#18181b",
            "--accent-btn-hover": "#27272a",
            "--accent-btn-fg": "#ffffff",
            "--accent-soft": "rgba(37, 99, 235, 0.09)",
            "--accent-teal": "#0f766e",
            "--accent-teal-soft": "rgba(15, 118, 110, 0.09)",
            "--accent-info": "#0284c7",
            "--accent-delegation": "#7c3aed",
            "--status-ok": "#0f766e",
            "--status-ok-solid": "#0f766e",
            "--status-ok-bg": "rgba(15, 118, 110, 0.09)",
            "--status-warn": "#b45309",
            "--status-warn-fg": "#ffffff",
            "--status-warn-bg": "rgba(180, 83, 9, 0.09)",
            "--status-danger": "#b91c1c",
            "--status-danger-solid": "#b91c1c",
            "--status-danger-bg": "rgba(185, 28, 28, 0.08)",
            "--radius-sm": "6px",
            "--radius-md": "10px",
            "--radius-lg": "14px",
            "--space-1": "4px",
            "--space-2": "8px",
            "--space-3": "12px",
            "--space-4": "16px",
            "--space-5": "24px",
            "--space-6": "32px",
            "--font-size-xs": "11px",
            "--font-size-sm": "12px",
            "--font-size-base": "13px",
            "--font-size-md": "14.5px",
            "--font-size-lg": "17px",
            "--font-sans": "-apple-system, BlinkMacSystemFont, \"PingFang SC\", \"Hiragino Sans GB\", system-ui, sans-serif",
            "--font-mono": "\"SF Mono\", Menlo, ui-monospace, monospace",
            "--shadow-xs": "0 1px 2px rgba(15, 23, 42, 0.045), 0 0 0 1px rgba(15, 23, 42, 0.04)",
            "--shadow-sm": "0 2px 8px rgba(15, 23, 42, 0.065), 0 1px 2px rgba(15, 23, 42, 0.04)",
            "--shadow-md": "0 10px 28px rgba(15, 23, 42, 0.095), 0 2px 6px rgba(15, 23, 42, 0.045)",
        ]

        if theme == .dark {
            let darkOverrides: [String: String] = [
                "--bg-canvas": "#090a0d",
                "--bg-sidebar": "#0e1015",
                "--bg-surface": "#14171f",
                "--bg-elevated": "#1b1f2b",
                "--bg-subtle": "#11141b",
                "--bg-hover": "rgba(255, 255, 255, 0.055)",
                "--bg-active": "rgba(255, 255, 255, 0.09)",
                "--bg-code": "#0d0f14",
                "--bg-user-bubble": "#181d29",
                "--text-primary": "#f2f3f5",
                "--text-secondary": "#a6acb8",
                "--text-muted": "#7b8291",
                "--text-faint": "#585e6b",
                "--border-hairline": "rgba(255, 255, 255, 0.065)",
                "--border-strong": "rgba(255, 255, 255, 0.12)",
                "--accent-primary": "#5e9bff",
                "--accent-primary-hover": "#8cb8ff",
                "--accent-primary-fg": "#090a0d",
                "--accent-btn-bg": "#f2f3f5",
                "--accent-btn-hover": "#ffffff",
                "--accent-btn-fg": "#090a0d",
                "--accent-soft": "rgba(94, 155, 255, 0.14)",
                "--accent-teal": "#2dd4bf",
                "--accent-teal-soft": "rgba(45, 212, 191, 0.12)",
                "--accent-info": "#38bdf8",
                "--accent-delegation": "#c4b5fd",
                "--status-ok": "#2dd4bf",
                "--status-ok-solid": "#0f766e",
                "--status-ok-bg": "rgba(45, 212, 191, 0.12)",
                "--status-warn": "#f59e0b",
                "--status-warn-fg": "#090a0d",
                "--status-warn-bg": "rgba(245, 158, 11, 0.13)",
                "--status-danger": "#f87171",
                "--status-danger-solid": "#dc2626",
                "--status-danger-bg": "rgba(248, 113, 113, 0.14)",
                "--shadow-xs": "0 1px 2px rgba(0, 0, 0, 0.34)",
                "--shadow-sm": "0 3px 10px rgba(0, 0, 0, 0.42), 0 1px 2px rgba(0, 0, 0, 0.28)",
                "--shadow-md": "0 12px 32px rgba(0, 0, 0, 0.54), 0 2px 8px rgba(0, 0, 0, 0.32)",
            ]
            for (k, v) in darkOverrides {
                vars[k] = v
            }
        }

        if density == .compact {
            vars["--space-1"] = "3px"
            vars["--space-2"] = "6px"
            vars["--space-3"] = "9px"
            vars["--space-4"] = "12px"
            vars["--space-5"] = "18px"
            vars["--space-6"] = "24px"
        }

        return vars
    }

    public static func themePayloadJSON(
        theme: PluginThemeMode,
        density: PluginDensityMode = .comfortable
    ) -> JSONValue {
        let vars = craft3ThemeVars(theme: theme, density: density)
        var varsObj: [String: JSONValue] = [:]
        for (k, v) in vars {
            varsObj[k] = .string(v)
        }
        return .object([
            "theme": .string(theme.rawValue),
            "density": .string(density.rawValue),
            "vars": .object(varsObj),
        ])
    }

    public static func buildCraft3ThemeCssBlock(
        theme: PluginThemeMode,
        density: PluginDensityMode = .comfortable
    ) -> String {
        let vars = craft3ThemeVars(theme: theme, density: density)
        var lines = ["color-scheme: \(theme.rawValue);"]
        for key in vars.keys.sorted() {
            if let value = vars[key] {
                lines.append("\(key): \(escapeCssValue(value));")
            }
        }
        return """
        :root, :root[data-theme="\(theme.rawValue)"] {
          \(lines.joined(separator: "\n  "))
        }
        *, *::before, *::after { box-sizing: border-box; }
        html, body {
          margin: 0;
          padding: 0;
          min-height: 100%;
          background: var(--bg-canvas);
          color: var(--text-primary);
          font-family: var(--font-sans);
          font-size: var(--font-size-base);
          line-height: 1.5;
          -webkit-font-smoothing: antialiased;
          -webkit-text-size-adjust: 100%;
        }
        """
    }

    /// Generates the synchronous `WKUserScript` (`.atDocumentStart`) that injects Craft 3.0 CSS
    /// variables onto `document.documentElement` and defines the frozen `window.nous` SDK shim
    /// communicating via `window.webkit.messageHandlers.nousPluginRpc`.
    public static func buildBootstrapUserScript(
        channelToken: String,
        initialContext: PluginSurfaceContext,
        theme: PluginThemeMode,
        density: PluginDensityMode = .comfortable
    ) -> String {
        let protoJson = safeInlineJson(.string(rpcProtocol))
        let tokenJson = safeInlineJson(.string(channelToken))
        let ctxJson = safeInlineJson(initialContext.toJSONValue())
        let themeJson = safeInlineJson(themePayloadJSON(theme: theme, density: density))
        let handlerJson = safeInlineJson(.string(wkMessageHandlerName))
        let recvFnJson = safeInlineJson(.string(hostReceiveFunctionName))

        return """
        (function(){
          if (window.nous && window[\(recvFnJson)]) return;
          var PROTOCOL = \(protoJson);
          var CHANNEL_TOKEN = \(tokenJson);
          var HANDLER_NAME = \(handlerJson);
          var currentContext = \(ctxJson);
          var initialTheme = \(themeJson);
          var reqSeq = 0;
          var pending = Object.create(null);
          var listeners = { data: [], theme: [], context: [] };

          function cloneContext() {
            return Object.assign({}, currentContext, {
              config: currentContext && currentContext.config ? Object.assign({}, currentContext.config) : {},
              sources: Array.isArray(currentContext && currentContext.sources) ? currentContext.sources.slice() : []
            });
          }

          function emit(eventName, payload) {
            var list = listeners[eventName];
            if (!list || list.length === 0) return;
            var snapshot = list.slice();
            for (var i = 0; i < snapshot.length; i++) {
              try { snapshot[i](payload); } catch (_err) {}
            }
          }

          function applyThemePayload(payload) {
            if (!payload || typeof payload !== "object") return;
            var root = document.documentElement;
            if (!root) return;
            if (payload.theme === "dark" || payload.theme === "light") {
              root.setAttribute("data-theme", payload.theme);
              root.style.colorScheme = payload.theme;
              currentContext.theme = payload.theme;
            }
            if (payload.density === "compact" || payload.density === "comfortable") {
              root.setAttribute("data-density", payload.density);
              currentContext.density = payload.density;
            }
            if (payload.vars && typeof payload.vars === "object") {
              var keys = Object.keys(payload.vars);
              for (var i = 0; i < keys.length; i++) {
                var k = keys[i];
                var v = payload.vars[k];
                if (typeof v === "string" && k.indexOf("--") === 0) {
                  root.style.setProperty(k, v);
                }
              }
            }
          }

          applyThemePayload(initialTheme);
          if (document.readyState === "loading") {
            document.addEventListener("DOMContentLoaded", function() {
              applyThemePayload(initialTheme);
            }, { once: true });
          }

          function rpcCall(method, params) {
            return new Promise(function(resolve, reject) {
              var handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers[HANDLER_NAME];
              if (!handler || typeof handler.postMessage !== "function") {
                var unavailable = new Error("Nous native plugin bridge is unavailable");
                unavailable.code = "BRIDGE_UNAVAILABLE";
                reject(unavailable);
                return;
              }
              reqSeq += 1;
              var reqId = "rpc_" + reqSeq + "_" + Date.now();
              var timer = setTimeout(function() {
                if (pending[reqId]) {
                  delete pending[reqId];
                  var err = new Error("Plugin host RPC timed out: " + method);
                  err.code = "RPC_TIMEOUT";
                  reject(err);
                }
              }, 30000);
              pending[reqId] = { resolve: resolve, reject: reject, timer: timer };
              handler.postMessage({
                protocol: PROTOCOL,
                kind: "rpc_request",
                channelToken: CHANNEL_TOKEN,
                reqId: reqId,
                method: method,
                params: params === undefined ? {} : params
              });
            });
          }

          function handleHostMessage(msg) {
            if (!msg || typeof msg !== "object") return;
            if (msg.protocol !== PROTOCOL || msg.channelToken !== CHANNEL_TOKEN) return;

            if (msg.kind === "rpc_response") {
              var entry = pending[msg.reqId];
              if (!entry) return;
              delete pending[msg.reqId];
              clearTimeout(entry.timer);
              if (msg.ok) {
                entry.resolve(msg.result);
              } else {
                var errMsg = (msg.error && msg.error.message) ? String(msg.error.message) : "Plugin RPC failed";
                var err = new Error(errMsg);
                err.code = (msg.error && msg.error.code) ? String(msg.error.code) : "RPC_ERROR";
                entry.reject(err);
              }
              return;
            }

            if (msg.kind === "event") {
              if (msg.event === "theme") {
                applyThemePayload(msg.payload);
                emit("theme", msg.payload);
                emit("context", cloneContext());
              } else if (msg.event === "context") {
                if (msg.payload && typeof msg.payload === "object") {
                  currentContext = Object.assign({}, currentContext, msg.payload);
                }
                emit("context", cloneContext());
              } else if (msg.event === "data") {
                emit("data", msg.payload);
              }
            }
          }

          try {
            Object.defineProperty(window, \(recvFnJson), {
              value: handleHostMessage,
              writable: false,
              configurable: false,
              enumerable: false
            });
          } catch (_err) {
            window[\(recvFnJson)] = handleHostMessage;
          }

          var storageApi = Object.freeze({
            get: function(key) { return rpcCall("storage.get", { key: key }); },
            set: function(key, value) { return rpcCall("storage.set", { key: key, value: value }); },
            delete: function(key) { return rpcCall("storage.delete", { key: key }); }
          });

          var nousApi = Object.freeze({
            getContext: function() { return cloneContext(); },
            getData: function(sourceId, opts) {
              return rpcCall("getData", {
                sourceId: sourceId,
                refresh: Boolean(opts && opts.refresh),
                scopeKey: (opts && typeof opts.scopeKey === "string") ? opts.scopeKey : ""
              });
            },
            refresh: function(sourceId, opts) {
              return rpcCall("refresh", {
                sourceId: typeof sourceId === "string" ? sourceId : undefined,
                scopeKey: (opts && typeof opts.scopeKey === "string") ? opts.scopeKey : ""
              });
            },
            subscribe: function(eventName, handler) {
              if (typeof handler !== "function" || !listeners[eventName]) {
                return function() {};
              }
              listeners[eventName].push(handler);
              return function unsubscribe() {
                var arr = listeners[eventName];
                if (!arr) return;
                var idx = arr.indexOf(handler);
                if (idx >= 0) arr.splice(idx, 1);
              };
            },
            action: function(name, payload) {
              return rpcCall("action", { name: name, payload: payload });
            },
            storage: storageApi
          });

          try {
            Object.defineProperty(window, "nous", {
              value: nousApi,
              writable: false,
              configurable: false,
              enumerable: true
            });
          } catch (_err) {
            window.nous = nousApi;
          }
        })();
        """
    }

    /// Wraps sanitized bundle HTML into a strict zero-network HTML document with enforced CSP meta
    /// tag and Craft 3.0 CSS variables. The `window.nous` SDK shim is injected via `WKUserScript`
    /// at `.atDocumentStart` (or can optionally be inlined for standalone inspection/testing).
    public static func buildPluginSurfaceDocument(
        rawHtml: String,
        theme: PluginThemeMode,
        density: PluginDensityMode = .comfortable,
        inlineBootstrapScript: String? = nil
    ) -> String {
        let sanitized = sanitizeBundleHtml(rawHtml)
        let (headExtra, bodyContent) = splitHtmlDocumentParts(sanitized)
        let themeCss = buildCraft3ThemeCssBlock(theme: theme, density: density)
        let scriptTag = inlineBootstrapScript.map { "\n  <script>\($0)</script>" } ?? ""

        return """
        <!doctype html>
        <html lang="en" data-theme="\(theme.rawValue)" data-density="\(density.rawValue)">
        <head>
          <meta charset="UTF-8" />
          <meta http-equiv="Content-Security-Policy" content="\(zeroNetworkCSP)" />
          <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, viewport-fit=cover" />
          <style id="nous-craft3-theme">\(themeCss)</style>\(scriptTag)
        \(headExtra)
        </head>
        <body>
        \(bodyContent)
        </body>
        </html>
        """
    }

    /// Builds a safely escaped JavaScript snippet to deliver a host RPC response or push event
    /// (`theme` / `data` / `context`) into the `WKWebView`.
    public static func buildHostDispatchScript(message: JSONValue) -> String {
        let payloadJson = safeInlineJson(message)
        return "window[\(safeInlineJson(.string(hostReceiveFunctionName)))] && window[\(safeInlineJson(.string(hostReceiveFunctionName)))](\(payloadJson));"
    }

    public static func rpcSuccessMessage(
        channelToken: String,
        reqId: String,
        result: JSONValue
    ) -> JSONValue {
        .object([
            "protocol": .string(rpcProtocol),
            "kind": .string("rpc_response"),
            "channelToken": .string(channelToken),
            "reqId": .string(reqId),
            "ok": .bool(true),
            "result": result,
        ])
    }

    public static func rpcErrorMessage(
        channelToken: String,
        reqId: String,
        code: String,
        message: String
    ) -> JSONValue {
        .object([
            "protocol": .string(rpcProtocol),
            "kind": .string("rpc_response"),
            "channelToken": .string(channelToken),
            "reqId": .string(reqId),
            "ok": .bool(false),
            "error": .object([
                "code": .string(code),
                "message": .string(message),
            ]),
        ])
    }

    public static func hostEventMessage(
        channelToken: String,
        event: String,
        payload: JSONValue
    ) -> JSONValue {
        .object([
            "protocol": .string(rpcProtocol),
            "kind": .string("event"),
            "channelToken": .string(channelToken),
            "event": .string(event),
            "payload": payload,
        ])
    }

    public static func safeInlineJson(_ value: JSONValue) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        guard let data = try? encoder.encode(value),
              let raw = String(data: data, encoding: .utf8) else {
            return "null"
        }
        return raw
            .replacingOccurrences(of: "<", with: "\\u003c")
            .replacingOccurrences(of: ">", with: "\\u003e")
            .replacingOccurrences(of: "&", with: "\\u0026")
            .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
            .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
    }

    // MARK: - Private Helpers

    private static func escapeCssValue(_ value: String) -> String {
        let withoutClose = value.replacingOccurrences(
            of: #"</style"#,
            with: #"<\\/style"#,
            options: [.regularExpression, .caseInsensitive]
        )
        return withoutClose
            .replacingOccurrences(of: "\r", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
    }

    private static func splitHtmlDocumentParts(_ sanitizedHtml: String) -> (headExtra: String, bodyContent: String) {
        let ns = sanitizedHtml as NSString
        let fullRange = NSRange(location: 0, length: ns.length)
        let headMatch = headTagRegex.firstMatch(in: sanitizedHtml, range: fullRange)
        let bodyMatch = bodyTagRegex.firstMatch(in: sanitizedHtml, range: fullRange)

        if headMatch != nil || bodyMatch != nil {
            let headExtra: String
            if let headMatch, let r = Range(headMatch.range(at: 1), in: sanitizedHtml) {
                headExtra = String(sanitizedHtml[r])
            } else {
                headExtra = ""
            }

            let bodyContent: String
            if let bodyMatch, let r = Range(bodyMatch.range(at: 1), in: sanitizedHtml) {
                bodyContent = String(sanitizedHtml[r])
            } else {
                var stripped = replaceRegex(sanitizedHtml, regex: doctypeRegex, with: "")
                stripped = replaceRegex(stripped, regex: htmlOpenTagRegex, with: "")
                stripped = replaceRegex(stripped, regex: htmlCloseTagRegex, with: "")
                stripped = replaceRegex(stripped, regex: headTagRegex, with: "")
                bodyContent = stripped.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            return (headExtra, bodyContent)
        }

        var stripped = replaceRegex(sanitizedHtml, regex: doctypeRegex, with: "")
        stripped = replaceRegex(stripped, regex: htmlOpenTagRegex, with: "")
        stripped = replaceRegex(stripped, regex: htmlCloseTagRegex, with: "")
        return ("", stripped)
    }

    private static func replaceRegex(
        _ input: String,
        regex: NSRegularExpression,
        with template: String
    ) -> String {
        let ns = input as NSString
        return regex.stringByReplacingMatches(
            in: input,
            range: NSRange(location: 0, length: ns.length),
            withTemplate: template
        )
    }
}
