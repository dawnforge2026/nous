import Foundation
import Darwin
import NousCuaCore

/// Reliable POSIX write helper handling partial writes and `EINTR`.
func writeAll(fd: Int32, data: Data) -> Bool {
    guard !data.isEmpty else { return true }
    return data.withUnsafeBytes { rawBuffer -> Bool in
        guard let base = rawBuffer.baseAddress else { return false }
        var totalWritten = 0
        while totalWritten < rawBuffer.count {
            let written = Darwin.write(
                fd,
                base.advanced(by: totalWritten),
                rawBuffer.count - totalWritten
            )
            if written > 0 {
                totalWritten += written
            } else if written < 0 && errno == EINTR {
                continue
            } else {
                return false
            }
        }
        return true
    }
}

func logStderr(_ message: String) {
    let line = "[nous-cua-macos] \(message)\n"
    _ = writeAll(fd: STDERR_FILENO, data: Data(line.utf8))
}

/// `0600` Unix domain socket server with strict peer UID verification (`getpeereid`)
/// and mandatory initial `auth` JSON-RPC frame before accepting desktop CUA RPCs.
final class UnixSocketServer {
    private let socketPath: String
    private let expectedToken: String
    private let driver: DesktopCuaDriver
    private let parentPid: pid_t?

    init(socketPath: String, expectedToken: String, driver: DesktopCuaDriver, parentPid: pid_t? = nil) {
        self.socketPath = socketPath
        self.expectedToken = expectedToken
        self.driver = driver
        self.parentPid = parentPid
    }

    private func startParentWatchdogIfNeeded() {
        guard let monitoredPid = parentPid, monitoredPid > 1 else { return }
        let sockPath = socketPath
        DispatchQueue.global(qos: .utility).async {
            while true {
                usleep(1_000_000) // 1s poll
                if Darwin.kill(monitoredPid, 0) != 0 && errno == ESRCH {
                    _ = Darwin.unlink(sockPath)
                    Darwin._exit(0)
                }
            }
        }
    }

    func run() -> Int32 {
        _ = Darwin.signal(SIGPIPE, SIG_IGN)

        let serverFd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard serverFd >= 0 else {
            logStderr("Failed to create Unix domain socket (errno=\(errno))")
            return 1
        }
        defer {
            Darwin.close(serverFd)
            _ = Darwin.unlink(socketPath)
        }

        _ = Darwin.unlink(socketPath)

        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        addr.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)

        let pathBytes = Array(socketPath.utf8)
        let maxPathLen = MemoryLayout.size(ofValue: addr.sun_path) - 1
        guard !pathBytes.isEmpty && pathBytes.count <= maxPathLen else {
            logStderr("Unix socket path length invalid (must be 1..\(maxPathLen) bytes)")
            return 1
        }

        withUnsafeMutableBytes(of: &addr.sun_path) { rawBuf in
            for i in 0..<pathBytes.count {
                rawBuf[i] = pathBytes[i]
            }
            rawBuf[pathBytes.count] = 0
        }

        let addrLen = socklen_t(MemoryLayout<sockaddr_un>.size)
        let (bindStatus, bindErrno): (Int32, Int32) = SocketPermissionGuard.withRestrictedUmask(0o077) {
            let status = withUnsafePointer(to: &addr) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                    Darwin.bind(serverFd, sockPtr, addrLen)
                }
            }
            return (status, errno)
        }
        guard bindStatus == 0 else {
            logStderr("Failed to bind Unix domain socket at \(socketPath) (errno=\(bindErrno))")
            return 1
        }

        guard Darwin.chmod(socketPath, mode_t(0o600)) == 0 else {
            logStderr("Failed to chmod 0600 on socket \(socketPath) (errno=\(errno))")
            return 1
        }

        guard Darwin.listen(serverFd, 16) == 0 else {
            logStderr("Failed to listen on Unix domain socket (errno=\(errno))")
            return 1
        }

        startParentWatchdogIfNeeded()

        let myUid = Darwin.getuid()
        var shouldShutdownServer = false

        while !shouldShutdownServer {
            let clientFd = Darwin.accept(serverFd, nil, nil)
            if clientFd < 0 {
                if errno == EINTR { continue }
                logStderr("accept() failed (errno=\(errno))")
                break
            }

            var peerUid: uid_t = 0
            var peerGid: gid_t = 0
            if getpeereid(clientFd, &peerUid, &peerGid) != 0 || peerUid != myUid {
                logStderr("Rejected socket client with mismatched peer UID")
                Darwin.close(clientFd)
                continue
            }

            shouldShutdownServer = handleClient(clientFd: clientFd)
            Darwin.close(clientFd)
        }

        return 0
    }

    private static let authReceiveTimeoutSeconds = 5
    private static let idleReceiveTimeoutSeconds = 60

    private func setReceiveTimeout(fd: Int32, seconds: Int) {
        var tv = timeval(tv_sec: seconds, tv_usec: 0)
        _ = withUnsafePointer(to: &tv) { ptr in
            Darwin.setsockopt(
                fd,
                SOL_SOCKET,
                SO_RCVTIMEO,
                ptr,
                socklen_t(MemoryLayout<timeval>.size)
            )
        }
    }

    private func handleClient(clientFd: Int32) -> Bool {
        // Fresh Router per connection so every client MUST authenticate with `auth` frame first.
        let router = Router(driver: driver, requiredAuthToken: expectedToken)
        setReceiveTimeout(fd: clientFd, seconds: Self.authReceiveTimeoutSeconds)

        var frameBuffer = NdjsonFrameBuffer(maxBufferBytes: NdjsonFrameBuffer.defaultMaxBufferBytes)
        var chunk = [UInt8](repeating: 0, count: 4096)

        while true {
            let bytesRead = Darwin.read(clientFd, &chunk, chunk.count)
            if bytesRead > 0 {
                let lines: [String]
                do {
                    lines = try frameBuffer.append(chunk[0..<bytesRead])
                } catch NdjsonFrameBuffer.FrameBufferError.frameTooLarge(let maxBytes) {
                    logStderr("Closing socket client after NDJSON frame exceeded \(maxBytes) bytes")
                    return false
                } catch {
                    return false
                }

                for rawLine in lines {
                    let trimmed = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
                    if trimmed.isEmpty { continue }

                    let wasAuthenticated = router.isAuthenticated
                    let (responseLine, shouldExit) = router.handleLine(trimmed)
                    let outData = Data((responseLine + "\n").utf8)
                    if !writeAll(fd: clientFd, data: outData) {
                        return shouldExit
                    }

                    // Close connection immediately if the initial auth frame failed.
                    if !wasAuthenticated && !router.isAuthenticated {
                        return false
                    }

                    // Upgrade socket receive timeout from short auth timeout to standard idle timeout.
                    if !wasAuthenticated && router.isAuthenticated {
                        setReceiveTimeout(fd: clientFd, seconds: Self.idleReceiveTimeoutSeconds)
                    }

                    if shouldExit {
                        return true
                    }
                }
            } else if bytesRead == 0 {
                return false
            } else if errno == EINTR {
                continue
            } else {
                return false
            }
        }
    }
}
