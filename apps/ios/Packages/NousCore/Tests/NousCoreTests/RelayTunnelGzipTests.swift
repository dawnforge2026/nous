import Foundation
import XCTest
import zlib
@testable import NousCore

private final class LockedEnvelopes: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [CloudPortEnvelope] = []

    func append(_ env: CloudPortEnvelope) {
        lock.withLock { items.append(env) }
    }

    var all: [CloudPortEnvelope] {
        lock.withLock { items }
    }
}

final class RelayTunnelGzipTests: XCTestCase {
    /// Test helper using Apple system zlib (`deflateInit2_` with `15 + 16`) to produce standard gzip bytes.
    private func gzipCompress(_ input: Data, level: Int32 = Z_DEFAULT_COMPRESSION) throws -> Data {
        var stream = z_stream()
        let initStatus = deflateInit2_(
            &stream,
            level,
            Z_DEFLATED,
            15 + 16,
            8,
            Z_DEFAULT_STRATEGY,
            ZLIB_VERSION,
            Int32(MemoryLayout<z_stream>.size)
        )
        guard initStatus == Z_OK else {
            throw NSError(domain: "RelayTunnelGzipTests", code: Int(initStatus), userInfo: [
                NSLocalizedDescriptionKey: "deflateInit2 failed (\(initStatus))",
            ])
        }
        defer { deflateEnd(&stream) }

        var output = Data()
        let chunkSize = 64 * 1024
        var chunk = [UInt8](repeating: 0, count: chunkSize)

        let finish: () throws -> Data = {
            while true {
                let step: (status: Int32, have: Int) = chunk.withUnsafeMutableBufferPointer { outBuf in
                    stream.next_out = outBuf.baseAddress
                    stream.avail_out = uInt(chunkSize)
                    let status = deflate(&stream, Z_FINISH)
                    let have = chunkSize - Int(stream.avail_out)
                    return (status, have)
                }
                if step.have > 0 {
                    output.append(chunk, count: step.have)
                }
                if step.status == Z_STREAM_END {
                    return output
                }
                guard step.status == Z_OK || step.status == Z_BUF_ERROR else {
                    throw NSError(domain: "RelayTunnelGzipTests", code: Int(step.status), userInfo: [
                        NSLocalizedDescriptionKey: "deflate failed (\(step.status))",
                    ])
                }
            }
        }

        if input.isEmpty {
            stream.next_in = nil
            stream.avail_in = 0
            return try finish()
        }

        return try input.withUnsafeBytes { rawBuf in
            guard let basePtr = rawBuf.bindMemory(to: Bytef.self).baseAddress else {
                throw NSError(domain: "RelayTunnelGzipTests", code: -1)
            }
            stream.next_in = UnsafeMutablePointer(mutating: basePtr)
            stream.avail_in = uInt(input.count)
            return try finish()
        }
    }

    private func makeEstablishedRelay() async throws -> (RelayTransport, LockedEnvelopes) {
        let hubIdentity = NousIdentity()
        let peerIdentity = NousIdentity()
        let roomId = hubIdentity.fingerprint

        let peerHs = try E2eeHandshake.createSignedHandshakeHello(
            identity: peerIdentity,
            role: .peer,
            roomId: roomId,
            expectedPeerFingerprint: hubIdentity.fingerprint
        )
        let hubHs = try E2eeHandshake.createSignedHandshakeHello(
            identity: hubIdentity,
            role: .hub,
            roomId: roomId,
            expectedPeerFingerprint: peerIdentity.fingerprint
        )
        let remoteHubEph = try E2eeHandshake.verifySignedHandshakeHello(
            hello: hubHs.hello,
            expectedRole: .hub,
            expectedRoomId: roomId,
            expectedLocalFingerprint: peerIdentity.fingerprint,
            remoteIdentityPublicKeyPem: hubIdentity.publicKeyPem
        )
        let keys = try E2eeHandshake.deriveSessionKeys(
            localRole: .peer,
            roomId: roomId,
            hubHello: hubHs.hello,
            peerHello: peerHs.hello,
            localEphemeralPrivateKeyRaw: peerHs.ephemeralPrivateKeyRaw,
            remoteEphemeralPublicKey: remoteHubEph
        )

        let relay = try RelayTransport(
            relayUrl: "wss://relay.example.org/ws",
            roomId: roomId,
            peerIdentity: peerIdentity,
            hubPublicKeyPem: hubIdentity.publicKeyPem,
            keepaliveIntervalSeconds: 0
        )
        await relay.installCipherForTesting(E2eeTunnelCipher(keys: keys))
        let sent = LockedEnvelopes()
        await relay.installTestEnvelopeSender { env in
            sent.append(env)
        }
        return (relay, sent)
    }

    func testRelayTunnelHttpResPayloadCodableBackwardCompatibility() throws {
        let legacyJSON = #"{"status":200,"headers":{"content-type":"application/json"},"bodyB64":"e30=","chunked":false,"totalBytes":2}"#
        let legacy = try JSONDecoder().decode(RelayTunnelHttpResPayload.self, from: Data(legacyJSON.utf8))
        XCTAssertEqual(legacy.status, 200)
        XCTAssertNil(legacy.bodyEncoding)
        XCTAssertFalse(legacy.chunked)

        let gzipJSON = #"{"status":200,"headers":{"content-type":"application/json"},"bodyB64":"H4sI","bodyEncoding":"gzip","chunked":false,"totalBytes":3}"#
        let gzipped = try JSONDecoder().decode(RelayTunnelHttpResPayload.self, from: Data(gzipJSON.utf8))
        XCTAssertEqual(gzipped.bodyEncoding, "gzip")
    }

    func testGunzipRoundTripCorruptAndZipBombBounds() throws {
        let sampleObj = Array(repeating: "Nous relay tunnel gzip payload — 你好世界 🚀", count: 80).joined(separator: "\n")
        let plain = Data(sampleObj.utf8)
        let compressed = try gzipCompress(plain)
        XCTAssertLessThan(compressed.count, plain.count / 2)

        let decoded = try RelayTransport.gunzip(compressed)
        XCTAssertEqual(decoded, plain)

        // Empty gzip stream decompresses to empty Data
        let emptyCompressed = try gzipCompress(Data())
        XCTAssertEqual(try RelayTransport.gunzip(emptyCompressed), Data())

        // Passthrough when bodyEncoding is nil
        XCTAssertEqual(try RelayTransport.decodeHttpResponseBody(plain, bodyEncoding: nil), plain)

        // Unsupported bodyEncoding rejected cleanly
        XCTAssertThrowsError(try RelayTransport.decodeHttpResponseBody(plain, bodyEncoding: "br")) { err in
            guard case HubTransportError.decompressionFailed(let msg) = err else {
                XCTFail("Expected HubTransportError.decompressionFailed, got \(err)")
                return
            }
            XCTAssertTrue(msg.contains("RELAY_UNSUPPORTED_BODY_ENCODING"))
        }

        // Empty input rejected cleanly
        XCTAssertThrowsError(try RelayTransport.gunzip(Data())) { err in
            guard case HubTransportError.decompressionFailed(let msg) = err else {
                XCTFail("Expected HubTransportError.decompressionFailed, got \(err)")
                return
            }
            XCTAssertTrue(msg.contains("RELAY_DECOMPRESS_ERROR"))
        }

        // Corrupt bytes rejected cleanly
        let corrupt = Data("not-a-valid-gzip-stream".utf8)
        XCTAssertThrowsError(try RelayTransport.gunzip(corrupt)) { err in
            guard case HubTransportError.decompressionFailed(let msg) = err else {
                XCTFail("Expected HubTransportError.decompressionFailed, got \(err)")
                return
            }
            XCTAssertTrue(msg.contains("RELAY_DECOMPRESS_ERROR"))
        }

        // Truncated gzip stream rejected cleanly
        let truncated = compressed.prefix(max(1, compressed.count / 2))
        XCTAssertThrowsError(try RelayTransport.gunzip(truncated)) { err in
            guard case HubTransportError.decompressionFailed(let msg) = err else {
                XCTFail("Expected HubTransportError.decompressionFailed, got \(err)")
                return
            }
            XCTAssertTrue(msg.contains("RELAY_DECOMPRESS_ERROR"))
        }

        // Oversized zip-bomb (>16 MiB default cap) rejected cleanly without OOM
        let bomb17MiB = Data(repeating: 0x41, count: 17 * 1024 * 1024)
        let compressedBomb = try gzipCompress(bomb17MiB, level: Z_BEST_COMPRESSION)
        XCTAssertLessThan(compressedBomb.count, 64 * 1024)
        XCTAssertThrowsError(try RelayTransport.gunzip(compressedBomb)) { err in
            guard case HubTransportError.decompressionFailed(let msg) = err else {
                XCTFail("Expected HubTransportError.decompressionFailed, got \(err)")
                return
            }
            XCTAssertTrue(msg.contains("RELAY_DECOMPRESS_LIMIT_EXCEEDED"))
        }

        // Custom tight cap boundary check
        let payload8KiB = Data(repeating: 0x42, count: 8192)
        let compressed8KiB = try gzipCompress(payload8KiB)
        XCTAssertEqual(try RelayTransport.gunzip(compressed8KiB, maxOutputBytes: 8192), payload8KiB)
        XCTAssertThrowsError(try RelayTransport.gunzip(compressed8KiB, maxOutputBytes: 8191)) { err in
            guard case HubTransportError.decompressionFailed(let msg) = err else {
                XCTFail("Expected HubTransportError.decompressionFailed, got \(err)")
                return
            }
            XCTAssertTrue(msg.contains("RELAY_DECOMPRESS_LIMIT_EXCEEDED"))
        }
    }

    func testRelayTransportAdvertisesGzipAndDecodesSingleAndChunkedResponses() async throws {
        let (relay, sent) = try await makeEstablishedRelay()

        let singlePlain = Data((0..<80).map { #"{"id":\#($0),"msg":"hello-swift-gzip"}"# }.joined(separator: ",").utf8)
        let singleGzip = try gzipCompress(singlePlain)

        // 1. Single-frame gzip response + outbound header verification
        let req1Task = Task {
            try await relay.request(method: "GET", path: "/api/v1/single", headers: ["x-trace": "t1"], timeoutSeconds: 5)
        }
        while sent.all.isEmpty {
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        let outbound1 = try XCTUnwrap(sent.all.first)
        XCTAssertEqual(outbound1.type, "http_req")
        let req1Id = try XCTUnwrap(outbound1.id)
        let req1Headers = outbound1.payload["headers"]?.objectValue
        XCTAssertEqual(req1Headers?["x-nous-tunnel-accept-encoding"]?.stringValue, "gzip")
        XCTAssertEqual(req1Headers?["x-trace"]?.stringValue, "t1")

        await relay.injectDecryptedEnvelopeForTesting(
            CloudPortEnvelope(
                type: "http_res",
                id: req1Id,
                payload: .object([
                    "status": .number(200),
                    "headers": .object(["content-type": .string("application/json")]),
                    "bodyB64": .string(singleGzip.base64EncodedString()),
                    "bodyEncoding": .string("gzip"),
                    "chunked": .bool(false),
                    "totalBytes": .number(Double(singleGzip.count)),
                ])
            )
        )
        let res1 = try await req1Task.value
        XCTAssertEqual(res1.status, 200)
        XCTAssertEqual(res1.body, singlePlain)

        // 2. Multi-chunk gzip response reassembly + single decompression
        let multiPlain = Data((0..<300).map { #"{"idx":\#($0),"text":"chunked-swift-gzip-\#($0)"}"# }.joined(separator: "\n").utf8)
        let multiGzip = try gzipCompress(multiPlain)
        let splitAt = max(1, multiGzip.count / 2)
        let part0 = multiGzip.subdata(in: 0..<splitAt)
        let part1 = multiGzip.subdata(in: splitAt..<multiGzip.count)

        let req2Task = Task {
            try await relay.request(method: "GET", path: "/api/v1/multi", timeoutSeconds: 5)
        }
        while sent.all.count < 2 {
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        let req2Id = try XCTUnwrap(sent.all[1].id)

        await relay.injectDecryptedEnvelopeForTesting(
            CloudPortEnvelope(
                type: "http_res",
                id: req2Id,
                payload: .object([
                    "status": .number(200),
                    "headers": .object(["content-type": .string("application/x-ndjson")]),
                    "bodyEncoding": .string("gzip"),
                    "chunked": .bool(true),
                    "totalBytes": .number(Double(multiGzip.count)),
                    "totalChunks": .number(2),
                ])
            )
        )
        await relay.injectDecryptedEnvelopeForTesting(
            CloudPortEnvelope(
                type: "http_res_chunk",
                id: req2Id,
                payload: .object([
                    "seq": .number(0),
                    "dataB64": .string(part0.base64EncodedString()),
                    "final": .bool(false),
                ])
            )
        )
        await relay.injectDecryptedEnvelopeForTesting(
            CloudPortEnvelope(
                type: "http_res_chunk",
                id: req2Id,
                payload: .object([
                    "seq": .number(1),
                    "dataB64": .string(part1.base64EncodedString()),
                    "final": .bool(true),
                ])
            )
        )
        let res2 = try await req2Task.value
        XCTAssertEqual(res2.status, 200)
        XCTAssertEqual(res2.body, multiPlain)

        // 3. Corrupt gzip response rejects cleanly with HubTransportError.decompressionFailed
        let req3Task = Task {
            try await relay.request(method: "GET", path: "/api/v1/corrupt", timeoutSeconds: 5)
        }
        while sent.all.count < 3 {
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        let req3Id = try XCTUnwrap(sent.all[2].id)
        let badBytes = Data("corrupt-gzip-payload".utf8)
        await relay.injectDecryptedEnvelopeForTesting(
            CloudPortEnvelope(
                type: "http_res",
                id: req3Id,
                payload: .object([
                    "status": .number(200),
                    "headers": .object(["content-type": .string("application/json")]),
                    "bodyB64": .string(badBytes.base64EncodedString()),
                    "bodyEncoding": .string("gzip"),
                    "chunked": .bool(false),
                    "totalBytes": .number(Double(badBytes.count)),
                ])
            )
        )
        do {
            _ = try await req3Task.value
            XCTFail("Expected corrupt gzip payload to throw")
        } catch let err as HubTransportError {
            if case .decompressionFailed(let msg) = err {
                XCTAssertTrue(msg.contains("RELAY_DECOMPRESS_ERROR"))
            } else {
                XCTFail("Expected HubTransportError.decompressionFailed, got \(err)")
            }
        }

        await relay.close()
    }
}
