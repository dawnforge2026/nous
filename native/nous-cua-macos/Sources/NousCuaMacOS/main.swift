import Foundation
import Darwin
import NousCuaCore

private func writeJsonLine<T: Encodable>(_ value: T) {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.withoutEscapingSlashes]
    guard let data = try? encoder.encode(value),
          var line = String(data: data, encoding: .utf8) else {
        logStderr("Failed to encode JSON output")
        exit(1)
    }
    line.append("\n")
    _ = writeAll(fd: STDOUT_FILENO, data: Data(line.utf8))
}

private struct CliOptions {
    var showVersion = false
    var probe = false
    var requestPermission: String?
    var socketPath: String?
    var socketToken: String?
    var parentPid: pid_t?
}

private struct RequestPermissionResponse: Encodable {
    let ok: Bool
    let kind: String
    let granted: Bool
    let responsibleProcess: String
}

private func parseCliArguments(_ args: [String]) -> CliOptions {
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

private func runStdioLoop(driver: DesktopCuaDriver) -> Int32 {
    _ = Darwin.signal(SIGPIPE, SIG_IGN)
    let router = Router(driver: driver)
    var readBuffer = Data()
    var chunk = [UInt8](repeating: 0, count: 4096)

    while true {
        while let newlineIndex = readBuffer.firstIndex(of: 0x0A) {
            let lineData = Data(readBuffer[readBuffer.startIndex..<newlineIndex])
            readBuffer.removeSubrange(readBuffer.startIndex...newlineIndex)

            guard let rawLine = String(data: lineData, encoding: .utf8) else {
                continue
            }
            let trimmed = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty { continue }

            let (responseLine, shouldExit) = router.handleLine(trimmed)
            let outData = Data((responseLine + "\n").utf8)
            if !writeAll(fd: STDOUT_FILENO, data: outData) {
                return 0
            }
            if shouldExit {
                return 0
            }
        }

        let bytesRead = Darwin.read(STDIN_FILENO, &chunk, chunk.count)
        if bytesRead > 0 {
            readBuffer.append(contentsOf: chunk[0..<bytesRead])
        } else if bytesRead == 0 {
            // Process any trailing line without newline before EOF exit.
            if !readBuffer.isEmpty,
               let trailing = String(data: readBuffer, encoding: .utf8)?
                   .trimmingCharacters(in: .whitespacesAndNewlines),
               !trailing.isEmpty {
                let (responseLine, _) = router.handleLine(trailing)
                _ = writeAll(fd: STDOUT_FILENO, data: Data((responseLine + "\n").utf8))
            }
            return 0
        } else if errno == EINTR {
            continue
        } else {
            return 1
        }
    }
}

private func runMain() -> Int32 {
    let cli = parseCliArguments(CommandLine.arguments)

    // 1. `--version`: zero GUI initialization, instant JSON output.
    if cli.showVersion {
        writeJsonLine(VersionInfo())
        return 0
    }

    let driver = MacOSDriver()

    // 2. `--request-permission <accessibility|screen_recording>`: trigger native macOS TCC registration/prompt.
    if let permKind = cli.requestPermission {
        let (ok, granted) = driver.requestPermission(kind: permKind)
        let responsible = Bundle.main.bundleIdentifier ?? ProcessInfo.processInfo.processName
        writeJsonLine(
            RequestPermissionResponse(
                ok: ok,
                kind: permKind,
                granted: granted,
                responsibleProcess: responsible
            )
        )
        return ok ? 0 : 2
    }

    // 3. `--probe`: stateless capability probe, zero GUI prompt dialogs, exits 0 immediately.
    if cli.probe {
        do {
            let caps = try driver.capabilities(params: CapabilitiesParams(refresh: true))
            writeJsonLine(caps)
            return 0
        } catch {
            let fallback = CapabilitiesResult(
                available: false,
                provider: .macosAx,
                backgroundInput: false,
                helperVersion: desktopCuaHelperVersion,
                responsibleProcess: Bundle.main.bundleIdentifier ?? ProcessInfo.processInfo.processName,
                sessionState: .unknown,
                permissions: DesktopCuaPermissions(accessibility: .unknown, screenRecording: .unknown),
                unavailableReason: .helperUnavailable
            )
            writeJsonLine(fallback)
            return 0
        }
    }

    // 4. `--socket <path> --token <token> [--parent-pid <pid>]`: 0600 Unix socket mode with peer UID + auth handshake.
    if let socketPath = cli.socketPath {
        guard let token = cli.socketToken, !token.isEmpty else {
            logStderr("--socket requires a non-empty --token argument")
            return 2
        }
        let server = UnixSocketServer(
            socketPath: socketPath,
            expectedToken: token,
            driver: driver,
            parentPid: cli.parentPid
        )
        return server.run()
    }

    // 4. Default stdio NDJSON JSON-RPC 2.0 loop.
    return runStdioLoop(driver: driver)
}

exit(runMain())
