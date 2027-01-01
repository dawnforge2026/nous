#if os(macOS)
import Foundation
import XCTest
@testable import NousCore

private final class LockedFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var _frames: [UiWsFrame] = []
    private var _revokedReason: String?
    private var _closeCode: Int?

    func appendFrame(_ f: UiWsFrame) {
        lock.lock()
        _frames.append(f)
        lock.unlock()
    }

    var frames: [UiWsFrame] {
        lock.lock()
        defer { lock.unlock() }
        return _frames
    }

    func setRevoked(_ reason: String) {
        lock.lock()
        _revokedReason = reason
        lock.unlock()
    }

    var revokedReason: String? {
        lock.lock()
        defer { lock.unlock() }
        return _revokedReason
    }

    func setCloseCode(_ code: Int) {
        lock.lock()
        _closeCode = code
        lock.unlock()
    }

    var closeCode: Int? {
        lock.lock()
        defer { lock.unlock() }
        return _closeCode
    }
}

final class LiveNodeInteropTests: XCTestCase {
    private struct HarnessReady: Decodable {
        let ready: Bool
        let hubUrl: String
        let relayUrl: String
        let adminToken: String
        let sessionId: String
        let backgroundSessionId: String
        let botId: String
        let qrPayload: PairingQrPayload
    }

    private func repoRootURL() -> URL {
        var url = URL(fileURLWithPath: #filePath)
        for _ in 0..<7 {
            url.deleteLastPathComponent()
        }
        return url
    }

    private func findNodeBinary() -> String? {
        let envPath = ProcessInfo.processInfo.environment["NOUS_NODE_BIN"]
        if let envPath, FileManager.default.isExecutableFile(atPath: envPath) {
            return envPath
        }
        let candidates = [
            "/usr/local/bin/node",
            "/opt/homebrew/bin/node",
            "/usr/bin/node",
        ]
        for c in candidates where FileManager.default.isExecutableFile(atPath: c) {
            return c
        }
        let which = Process()
        which.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        which.arguments = ["which", "node"]
        let pipe = Pipe()
        which.standardOutput = pipe
        try? which.run()
        which.waitUntilExit()
        if which.terminationStatus == 0 {
            let out = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if let out, !out.isEmpty, FileManager.default.isExecutableFile(atPath: out) {
                return out
            }
        }
        return nil
    }

    private func readLine(from handle: FileHandle, buffer: inout Data) throws -> String {
        while true {
            if let newlineIdx = buffer.firstIndex(of: 0x0A) {
                let lineData = buffer.subdata(in: 0..<newlineIdx)
                buffer.removeSubrange(0...newlineIdx)
                return String(data: lineData, encoding: .utf8) ?? ""
            }
            let chunk = handle.availableData
            if chunk.isEmpty {
                throw NSError(domain: "LiveNodeInteropTests", code: 1, userInfo: [NSLocalizedDescriptionKey: "Harness stdout closed unexpectedly"])
            }
            buffer.append(chunk)
        }
    }

    private func sendCommand(_ obj: [String: Any], to stdinHandle: FileHandle) throws {
        var data = try JSONSerialization.data(withJSONObject: obj)
        data.append(0x0A)
        try stdinHandle.write(contentsOf: data)
    }

    private func waitUntil(timeoutSeconds: TimeInterval = 5, _ predicate: @escaping @Sendable () -> Bool) async throws {
        let deadline = Date().addingTimeInterval(timeoutSeconds)
        while Date() < deadline {
            if predicate() { return }
            try await Task.sleep(nanoseconds: 25_000_000)
        }
        XCTFail("Timed out waiting for async condition")
    }

    /// Full real Swift <-> Node E2EE interop:
    /// QR Pairing -> E2EE Relay Handshake -> bootstrap?view=mobile -> sync/delta ->
    /// virtual /ws/ui live events -> >300 KiB multi-chunk blob_chunk upload + chunked download ->
    /// device revocation (4001 immediate disconnect + encrypted SQLite cache & Keychain self-destruct).
    func testLiveSwiftNodeE2eeFullLifecycle() async throws {
        let root = repoRootURL()
        let hubDist = root.appendingPathComponent("apps/hub/dist/hub-server.js")
        let relayDist = root.appendingPathComponent("packages/cloud-relay/dist/index.js")
        let requireLive = ProcessInfo.processInfo.environment["NOUS_REQUIRE_LIVE_INTEROP"] == "1"

        guard FileManager.default.fileExists(atPath: hubDist.path),
              FileManager.default.fileExists(atPath: relayDist.path),
              let nodeBin = findNodeBinary() else {
            if requireLive {
                XCTFail("Live interop required but Node or compiled Hub/CloudRelay dist is missing at \(root.path)")
            } else {
                throw XCTSkip("Skipping live Node-Swift E2EE interop (build packages/cloud-relay & apps/hub first or set NOUS_REQUIRE_LIVE_INTEROP=1)")
            }
            return
        }

        let harnessScript = root.appendingPathComponent("apps/ios/Scripts/live-interop-harness.mjs")
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: nodeBin)
        proc.arguments = [harnessScript.path]
        proc.currentDirectoryURL = root

        let stdinPipe = Pipe()
        let stdoutPipe = Pipe()
        let stderrPipe = Pipe()
        proc.standardInput = stdinPipe
        proc.standardOutput = stdoutPipe
        proc.standardError = stderrPipe
        try proc.run()

        defer {
            try? sendCommand(["op": "shutdown"], to: stdinPipe.fileHandleForWriting)
            proc.terminate()
            proc.waitUntilExit()
        }

        var readBuffer = Data()
        let readyLine = try readLine(from: stdoutPipe.fileHandleForReading, buffer: &readBuffer)
        let ready = try JSONDecoder().decode(HarnessReady.self, from: XCTUnwrap(readyLine.data(using: .utf8)))
        XCTAssertTrue(ready.ready)
        let relayInfo = try XCTUnwrap(ready.qrPayload.relay)

        // Isolated temp cache + Keychain
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("nous-ios-interop-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let cacheStore = EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain)

        // 1. QR Pairing (`POST /api/v1/devices/pair`) signed by Swift `NousIdentity`
        let phoneIdentity = NousIdentity()
        let pairSig = try phoneIdentity.signDevicePairing(
            ticket: ready.qrPayload.ticket,
            label: "Swift Interop iPhone",
            platform: "ios"
        )
        let pairBody = try JSONEncoder().encode(
            PairDeviceInput(
                ticket: ready.qrPayload.ticket,
                label: "Swift Interop iPhone",
                platform: "ios",
                publicKeyPem: phoneIdentity.publicKeyPem,
                signatureB64: pairSig
            )
        )
        let directClient = DirectTransport(baseUrl: try XCTUnwrap(URL(string: ready.hubUrl)), deviceToken: "")
        let pairHttp = try await directClient.request(
            method: "POST",
            path: "/api/v1/devices/pair",
            headers: ["content-type": "application/json"],
            body: pairBody
        )
        XCTAssertEqual(pairHttp.status, 201, "Pairing failed: \(pairHttp.text)")
        let pairRes = try pairHttp.decode(PairDeviceResponse.self)
        XCTAssertEqual(pairRes.device.status, "active")
        XCTAssertTrue(pairRes.deviceToken.hasPrefix("nous_dev_"))
        await directClient.close()

        let hubId = String(relayInfo.hubFingerprint.prefix(16))
        try keychain.saveIdentity(phoneIdentity, hubId: hubId)
        try keychain.saveDeviceToken(pairRes.deviceToken, hubId: hubId)

        // 2. Connect Swift `RelayTransport` to real Node `createBlindRelayServer` + `HubServer`
        let observer = LockedFlag()
        let relayTransport = try RelayTransport(
            relayUrl: relayInfo.url,
            roomId: relayInfo.roomId,
            peerIdentity: phoneIdentity,
            hubPublicKeyPem: relayInfo.hubPublicKeyPem,
            allowLocalInsecureWs: true,
            keepaliveIntervalSeconds: 0,
            onRevoked: { reason in
                observer.setRevoked(reason)
            }
        )
        let e2eeSessionId = try await relayTransport.connect(timeoutSeconds: 8)
        XCTAssertEqual(e2eeSessionId.count, 32)

        // Tunnel ping/pong
        let rtt = try await relayTransport.ping(timeoutSeconds: 5)
        XCTAssertGreaterThan(rtt, 0)

        // 3. `bootstrap?view=mobile` over E2EE Relay + save to EncryptedCacheStore
        let boot = try await relayTransport.getJSON(path: "/api/v1/bootstrap?view=mobile", as: MobileBootstrapResponse.self)
        XCTAssertTrue(boot.authenticated)
        XCTAssertEqual(boot.networkBoundary, .lanWithRelay)
        XCTAssertTrue(boot.bots.contains(where: { $0.id == ready.botId }))
        XCTAssertTrue(boot.sessions.contains(where: { $0.id == ready.sessionId }))

        try await cacheStore.saveSnapshot(
            CachedHubSnapshot(
                latestSyncSeq: boot.latestSyncSeq,
                bots: boot.bots,
                nodes: boot.nodes,
                projects: boot.projects,
                sessions: boot.sessions,
                inbox: boot.inbox
            ),
            hubId: hubId,
            policy: .ephemeralEncrypted
        )
        let dbUrl = cacheStore.databaseURL(for: hubId)
        XCTAssertTrue(FileManager.default.fileExists(atPath: dbUrl.path))

        // 4. `sync/delta` over E2EE Relay
        try sendCommand(["op": "create_decision"], to: stdinPipe.fileHandleForWriting)
        _ = try readLine(from: stdoutPipe.fileHandleForReading, buffer: &readBuffer)

        let delta = try await relayTransport.getJSON(
            path: "/api/v1/sync/delta?afterSyncSeq=\(boot.latestSyncSeq)&view=mobile&limit=100",
            as: SyncDeltaResponse.self
        )
        XCTAssertFalse(delta.reset)
        XCTAssertGreaterThan(delta.latestSyncSeq, boot.latestSyncSeq)
        XCTAssertTrue(delta.inbox?.pendingDecisions.contains(where: { $0.title == "Interop Decision Card" }) == true)

        // 5. Virtual `/ws/ui` live event reception with `active_only` ephemeral filtering
        let vws = try await relayTransport.openUiEventStream(
            activeSessionId: ready.sessionId,
            ephemeralMode: .activeOnly,
            onFrame: { frame in observer.appendFrame(frame) },
            onClose: { code, _ in observer.setCloseCode(code) }
        )
        try await waitUntil {
            observer.frames.contains(where: { $0.isSystemSubscribed })
        }

        try sendCommand(["op": "emit_events"], to: stdinPipe.fileHandleForWriting)
        _ = try readLine(from: stdoutPipe.fileHandleForReading, buffer: &readBuffer)

        try await waitUntil {
            let all = observer.frames
            let hasEphemeral = all.contains { f in
                f.isEphemeral && f.event?["delta"]?["text"]?.stringValue == "SWIFT_LIVE_EPHEMERAL_DELTA"
            }
            let hasDurable = all.contains { f in
                f.isDurable && f.event?["payload"]?["finalText"]?.stringValue == "SWIFT_LIVE_DURABLE_FINAL"
            }
            return hasEphemeral && hasDurable
        }

        // Background session ephemeral delta MUST be filtered out!
        XCTAssertFalse(
            observer.frames.contains { f in
                f.isEphemeral && f.event?["delta"]?["text"]?.stringValue == "FILTERED_BG_DELTA"
            }
        )

        // 6. Multi-chunk `blob_chunk` image upload (350 KiB -> 2 chunks) + chunked HTTP download reassembly!
        var bigImage = Data(count: 350 * 1024)
        for i in 0..<bigImage.count {
            bigImage[i] = UInt8((i * 31 + 17) & 0xFF)
        }
        let uploadRes = try await relayTransport.uploadArtifact(
            data: bigImage,
            mimeType: "image/png",
            sessionId: ready.sessionId,
            filename: "interop-photo.png"
        )
        XCTAssertEqual(uploadRes.artifact.byteSize, bigImage.count)
        XCTAssertEqual(uploadRes.artifact.sha256, NousIdentity.sha256Hex(bigImage))

        let dlUrl = try XCTUnwrap(URL(string: uploadRes.downloadUrl))
        let dlPath = dlUrl.path + (dlUrl.query.map { "?\($0)" } ?? "")
        let dlRes = try await relayTransport.request(method: "GET", path: dlPath)
        XCTAssertEqual(dlRes.status, 200)
        XCTAssertEqual(dlRes.body, bigImage, "Chunked HTTP download over E2EE relay must match uploaded bytes")

        // Verify Blind Relay NEVER saw plaintext secrets or app payloads
        try sendCommand(["op": "verify_opaque_relay"], to: stdinPipe.fileHandleForWriting)
        let opaqueLine = try readLine(from: stdoutPipe.fileHandleForReading, buffer: &readBuffer)
        let opaqueJson = try XCTUnwrap(
            try JSONSerialization.jsonObject(with: XCTUnwrap(opaqueLine.data(using: .utf8))) as? [String: Any]
        )
        XCTAssertEqual(opaqueJson["ok"] as? Bool, true)
        XCTAssertEqual(opaqueJson["leaked"] as? Bool, false)

        // 7. Device Revocation -> 4001 immediate disconnect + local encrypted cache & Keychain self-destruct!
        try sendCommand(["op": "revoke_device", "deviceId": pairRes.device.deviceId], to: stdinPipe.fileHandleForWriting)
        _ = try readLine(from: stdoutPipe.fileHandleForReading, buffer: &readBuffer)

        try await waitUntil {
            observer.revokedReason != nil && observer.closeCode == 4001
        }
        XCTAssertEqual(observer.closeCode, 4001)

        // Trigger self-destruct (as SyncEngine does on 4001/DEVICE_REVOKED) and verify zero residue
        try await cacheStore.selfDestruct(hubId: hubId)
        XCTAssertFalse(FileManager.default.fileExists(atPath: dbUrl.path))
        XCTAssertNil(try keychain.loadDeviceToken(hubId: hubId))
        XCTAssertNil(try keychain.loadIdentity(hubId: hubId))
        XCTAssertNil(try keychain.loadCacheKey(hubId: hubId))

        await vws.close()
        await relayTransport.close()
    }

    /// Live cross-runtime Zero-LAN / Off-VPN E2EE Relay-Bootstrap Pairing interop:
    /// Swift `RelayTransport(pairingMode: true)` -> real Node Blind Relay + `HubServer` ->
    /// `POST /api/v1/devices/pair` -> ticket consumed & `relay_peers` activated ->
    /// subsequent normal paired `RelayTransport(pairingMode: false)` fetches `/api/v1/bootstrap?view=mobile`.
    func testLiveSwiftNodeRelayBootstrapPairingZeroLan() async throws {
        let root = repoRootURL()
        let hubDist = root.appendingPathComponent("apps/hub/dist/hub-server.js")
        let relayDist = root.appendingPathComponent("packages/cloud-relay/dist/index.js")
        let requireLive = ProcessInfo.processInfo.environment["NOUS_REQUIRE_LIVE_INTEROP"] == "1"

        guard FileManager.default.fileExists(atPath: hubDist.path),
              FileManager.default.fileExists(atPath: relayDist.path),
              let nodeBin = findNodeBinary() else {
            if requireLive {
                XCTFail("Live interop required but Node or compiled Hub/CloudRelay dist is missing at \(root.path)")
            } else {
                throw XCTSkip("Skipping live Node-Swift relay pairing interop (build packages/cloud-relay & apps/hub first or set NOUS_REQUIRE_LIVE_INTEROP=1)")
            }
            return
        }

        let harnessScript = root.appendingPathComponent("apps/ios/Scripts/live-interop-harness.mjs")
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: nodeBin)
        proc.arguments = [harnessScript.path]
        proc.currentDirectoryURL = root

        let stdinPipe = Pipe()
        let stdoutPipe = Pipe()
        let stderrPipe = Pipe()
        proc.standardInput = stdinPipe
        proc.standardOutput = stdoutPipe
        proc.standardError = stderrPipe
        try proc.run()

        defer {
            try? sendCommand(["op": "shutdown"], to: stdinPipe.fileHandleForWriting)
            proc.terminate()
            proc.waitUntilExit()
        }

        var readBuffer = Data()
        let readyLine = try readLine(from: stdoutPipe.fileHandleForReading, buffer: &readBuffer)
        let ready = try JSONDecoder().decode(HarnessReady.self, from: XCTUnwrap(readyLine.data(using: .utf8)))
        XCTAssertTrue(ready.ready)
        let relayInfo = try XCTUnwrap(ready.qrPayload.relay)

        // 1. Pair 100% over Blind Relay (zero direct HTTP calls!) using RelayTransport(pairingMode: true)
        let phoneIdentity = NousIdentity()
        let pairSig = try phoneIdentity.signDevicePairing(
            ticket: ready.qrPayload.ticket,
            label: "Swift Zero-LAN iPad",
            platform: "ios"
        )
        let pairBody = try JSONEncoder().encode(
            PairDeviceInput(
                ticket: ready.qrPayload.ticket,
                label: "Swift Zero-LAN iPad",
                platform: "ios",
                publicKeyPem: phoneIdentity.publicKeyPem,
                signatureB64: pairSig
            )
        )

        let pairingTransport = try RelayTransport(
            relayUrl: relayInfo.url,
            roomId: relayInfo.roomId,
            peerIdentity: phoneIdentity,
            hubPublicKeyPem: relayInfo.hubPublicKeyPem,
            allowLocalInsecureWs: true,
            keepaliveIntervalSeconds: 0,
            pairingMode: true
        )
        let pairResHttp = try await pairingTransport.request(
            method: "POST",
            path: "/api/v1/devices/pair",
            headers: ["content-type": "application/json"],
            body: pairBody,
            timeoutSeconds: 10
        )
        await pairingTransport.close()

        XCTAssertEqual(pairResHttp.status, 201, "Relay bootstrap pairing failed: \(pairResHttp.text)")
        let pairRes = try pairResHttp.decode(PairDeviceResponse.self)
        XCTAssertEqual(pairRes.device.label, "Swift Zero-LAN iPad")
        XCTAssertEqual(pairRes.device.status, "active")
        XCTAssertTrue(pairRes.deviceToken.hasPrefix("nous_dev_"))

        // 2. Immediately open a normal paired E2EE RelayTransport session and fetch bootstrap!
        let pairedTransport = try RelayTransport(
            relayUrl: relayInfo.url,
            roomId: relayInfo.roomId,
            peerIdentity: phoneIdentity,
            hubPublicKeyPem: relayInfo.hubPublicKeyPem,
            allowLocalInsecureWs: true,
            keepaliveIntervalSeconds: 0
        )
        let sid = try await pairedTransport.connect(timeoutSeconds: 8)
        XCTAssertEqual(sid.count, 32)

        let boot = try await pairedTransport.getJSON(
            path: "/api/v1/bootstrap?view=mobile",
            as: MobileBootstrapResponse.self
        )
        XCTAssertTrue(boot.authenticated)
        XCTAssertTrue(boot.bots.contains(where: { $0.id == ready.botId }))
        await pairedTransport.close()
    }
}
#endif
