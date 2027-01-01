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

private struct RequestPermissionResponse: Encodable {
    let ok: Bool
    let kind: String
    let granted: Bool
    let responsibleProcess: String
}

private func runStdioLoop(driver: DesktopCuaDriver) -> Int32 {
    _ = Darwin.signal(SIGPIPE, SIG_IGN)
    let router = Router(driver: driver)
    var processor = StdioNdjsonProcessor(maxBufferBytes: NdjsonFrameBuffer.defaultMaxBufferBytes)
    var chunk = [UInt8](repeating: 0, count: 4096)

    while true {
        let bytesRead = Darwin.read(STDIN_FILENO, &chunk, chunk.count)
        if bytesRead > 0 {
            let (responses, shouldExit) = processor.processChunk(chunk[0..<bytesRead], router: router)
            for responseLine in responses {
                let outData = Data((responseLine + "\n").utf8)
                if !writeAll(fd: STDOUT_FILENO, data: outData) {
                    return 0
                }
            }
            if shouldExit {
                return 0
            }
        } else if bytesRead == 0 {
            // Process any trailing line (or oversized trailing frame error) before EOF exit.
            let (responses, _) = processor.finish(router: router)
            for responseLine in responses {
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

    // 4. `--socket <path> --token-file <file> [--parent-pid <pid>]`: 0600 Unix socket mode with peer UID + auth handshake.
    if let socketPath = cli.socketPath {
        let token: String
        do {
            token = try SocketAuthTokenLoader.resolveSocketToken(
                tokenFilePath: cli.socketTokenFile,
                legacyToken: cli.socketToken
            )
        } catch {
            logStderr("--socket requires a non-empty --token-file (or legacy --token) argument")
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
