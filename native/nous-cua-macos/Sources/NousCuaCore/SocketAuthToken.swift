import Foundation
import Darwin

/// Parsed command-line options for the `nous-cua-macos` helper executable.
public struct CliOptions: Equatable, Sendable {
    public var showVersion: Bool
    public var probe: Bool
    public var requestPermission: String?
    public var socketPath: String?
    public var socketToken: String?
    public var socketTokenFile: String?
    public var parentPid: pid_t?

    public init(
        showVersion: Bool = false,
        probe: Bool = false,
        requestPermission: String? = nil,
        socketPath: String? = nil,
        socketToken: String? = nil,
        socketTokenFile: String? = nil,
        parentPid: pid_t? = nil
    ) {
        self.showVersion = showVersion
        self.probe = probe
        self.requestPermission = requestPermission
        self.socketPath = socketPath
        self.socketToken = socketToken
        self.socketTokenFile = socketTokenFile
        self.parentPid = parentPid
    }
}

/// Parses CLI arguments passed to `nous-cua-macos` (including `argv[0]`).
public func parseCliArguments(_ args: [String]) -> CliOptions {
    var options = CliOptions()
    var i = 1
    while i < args.count {
        let arg = args[i]
        switch arg {
        case "--version", "-v":
            options.showVersion = true
        case "--probe":
            options.probe = true
        case "--request-permission":
            if i + 1 < args.count {
                options.requestPermission = args[i + 1]
                i += 1
            }
        case "--socket":
            if i + 1 < args.count {
                options.socketPath = args[i + 1]
                i += 1
            }
        case "--token-file":
            if i + 1 < args.count {
                options.socketTokenFile = args[i + 1]
                i += 1
            }
        case "--token":
            if i + 1 < args.count {
                options.socketToken = args[i + 1]
                i += 1
            }
        case "--parent-pid":
            if i + 1 < args.count {
                if let parsed = Int32(args[i + 1]), parsed > 0 {
                    options.parentPid = pid_t(parsed)
                }
                i += 1
            }
        default:
            if arg.hasPrefix("--request-permission=") {
                options.requestPermission = String(arg.dropFirst("--request-permission=".count))
            } else if arg.hasPrefix("--socket=") {
                options.socketPath = String(arg.dropFirst("--socket=".count))
            } else if arg.hasPrefix("--token-file=") {
                options.socketTokenFile = String(arg.dropFirst("--token-file=".count))
            } else if arg.hasPrefix("--token=") {
                options.socketToken = String(arg.dropFirst("--token=".count))
            } else if arg.hasPrefix("--parent-pid=") {
                let raw = String(arg.dropFirst("--parent-pid=".count))
                if let parsed = Int32(raw), parsed > 0 {
                    options.parentPid = pid_t(parsed)
                }
            }
        }
        i += 1
    }
    return options
}

public enum SocketAuthTokenError: Error, Equatable, Sendable {
    case missingToken
    case emptyToken
    case unreadableTokenFile(String)
}

/// Loads and immediately unlinks a single-use UTF-8 socket authentication token file so
/// secrets never appear in OS `argv` (`ps aux`) and never linger on disk after startup.
public enum SocketAuthTokenLoader {
    /// Reads UTF-8 contents from `path`, trims whitespace/newlines, and unconditionally
    /// best-effort unlinks `path` via `Darwin.unlink` before returning or throwing.
    public static func consumeTokenFile(atPath path: String) throws -> String {
        defer {
            if !path.isEmpty {
                _ = Darwin.unlink(path)
            }
        }
        guard !path.isEmpty else {
            throw SocketAuthTokenError.unreadableTokenFile(path)
        }
        let raw: String
        do {
            raw = try String(contentsOfFile: path, encoding: .utf8)
        } catch {
            throw SocketAuthTokenError.unreadableTokenFile(path)
        }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw SocketAuthTokenError.emptyToken
        }
        return trimmed
    }

    /// Resolves the socket bearer token from `--token-file` (preferred, single-use) or
    /// falls back to the deprecated `--token` argument ONLY when `--token-file` was not provided.
    public static func resolveSocketToken(
        tokenFilePath: String?,
        legacyToken: String?
    ) throws -> String {
        if let filePath = tokenFilePath {
            return try consumeTokenFile(atPath: filePath)
        }
        if let legacy = legacyToken?.trimmingCharacters(in: .whitespacesAndNewlines),
           !legacy.isEmpty {
            return legacy
        }
        throw SocketAuthTokenError.missingToken
    }
}

/// Scoped POSIX `umask` guard for creating owner-only Unix domain sockets atomically
/// with zero TOCTOU permission window before `bind()`.
public enum SocketPermissionGuard {
    public static func withRestrictedUmask<T>(
        _ mask: mode_t = 0o077,
        _ body: () throws -> T
    ) rethrows -> T {
        let previousUmask = Darwin.umask(mask)
        defer {
            _ = Darwin.umask(previousUmask)
        }
        return try body()
    }
}
