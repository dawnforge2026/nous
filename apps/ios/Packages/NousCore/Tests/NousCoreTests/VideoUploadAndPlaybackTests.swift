import Foundation
import XCTest
@testable import NousCore

final class VideoUploadAndPlaybackTests: XCTestCase {
    // MARK: - 1. ArtifactRef.isVideo & Extension Resolution

    func testArtifactRefIsVideoMatchesSupportedMimesAndFilenameFallbacks() {
        let mp4 = ArtifactRef(artifactId: "v1", mime: "video/mp4", byteSize: 1_000, sha256: "a", filename: "clip.mp4")
        let mp4WithCodec = ArtifactRef(artifactId: "v2", mime: "  VIDEO/MP4; codecs=\"avc1.42E01E\" ", byteSize: 1_000, sha256: "b")
        let mov = ArtifactRef(artifactId: "v3", mime: "video/quicktime", byteSize: 2_000, sha256: "c", filename: "IMG_001.MOV")
        let webm = ArtifactRef(artifactId: "v4", mime: "video/webm", byteSize: 3_000, sha256: "d")

        let octetMp4 = ArtifactRef(artifactId: "v5", mime: "application/octet-stream", byteSize: 4_000, sha256: "e", filename: "screen.MP4")
        let emptyMimeMov = ArtifactRef(artifactId: "v6", mime: "", byteSize: 5_000, sha256: "f", filename: "recording.mov")
        let binaryWebm = ArtifactRef(artifactId: "v7", mime: "binary/octet-stream", byteSize: 6_000, sha256: "g", filename: "demo.webm")

        XCTAssertTrue(mp4.isVideo)
        XCTAssertTrue(mp4WithCodec.isVideo)
        XCTAssertTrue(mov.isVideo)
        XCTAssertTrue(webm.isVideo)
        XCTAssertTrue(octetMp4.isVideo)
        XCTAssertTrue(emptyMimeMov.isVideo)
        XCTAssertTrue(binaryWebm.isVideo)

        XCTAssertEqual(mp4.videoFileExtension, "mp4")
        XCTAssertEqual(mov.videoFileExtension, "mov")
        XCTAssertEqual(webm.videoFileExtension, "webm")
        XCTAssertEqual(octetMp4.videoFileExtension, "mp4")
        XCTAssertEqual(emptyMimeMov.videoFileExtension, "mov")
        XCTAssertEqual(binaryWebm.videoFileExtension, "webm")
    }

    func testArtifactRefIsVideoExcludesNonVideosAndSpoofedExtensions() {
        let imageWithMp4Name = ArtifactRef(artifactId: "n1", mime: "image/png", byteSize: 512, sha256: "a", filename: "fake.mp4")
        let textWithMovName = ArtifactRef(artifactId: "n2", mime: "text/plain", byteSize: 512, sha256: "b", filename: "notes.mov")
        let pdf = ArtifactRef(artifactId: "n3", mime: "application/pdf", byteSize: 512, sha256: "c", filename: "report.pdf")
        let audio = ArtifactRef(artifactId: "n4", mime: "audio/mp4", byteSize: 512, sha256: "d", filename: "voice.m4a")
        let avi = ArtifactRef(artifactId: "n5", mime: "video/x-msvideo", byteSize: 512, sha256: "e", filename: "legacy.avi")
        let genericZip = ArtifactRef(artifactId: "n6", mime: "application/octet-stream", byteSize: 512, sha256: "f", filename: "archive.zip")
        let genericNoName = ArtifactRef(artifactId: "n7", mime: "application/octet-stream", byteSize: 512, sha256: "g", filename: nil)

        XCTAssertFalse(imageWithMp4Name.isVideo)
        XCTAssertTrue(imageWithMp4Name.isImage)
        XCTAssertFalse(textWithMovName.isVideo)
        XCTAssertFalse(pdf.isVideo)
        XCTAssertFalse(audio.isVideo)
        XCTAssertFalse(avi.isVideo)
        XCTAssertFalse(genericZip.isVideo)
        XCTAssertFalse(genericNoName.isVideo)
    }

    // MARK: - 2. Video Transcoding Policy & 50 MiB Guard

    func testVideoUploadPolicyPassthroughFastPath() {
        let landscape720p = VideoUploadPolicy.VideoAssetDescriptor(
            mimeType: "video/mp4",
            fileExtension: "mp4",
            width: 1280,
            height: 720,
            byteSize: 12 * 1024 * 1024,
            durationSeconds: 18.5
        )
        let portrait720pExactBoundary = VideoUploadPolicy.VideoAssetDescriptor(
            mimeType: "video/mp4",
            fileExtension: "MP4",
            width: 720,
            height: 1280,
            byteSize: VideoUploadPolicy.passthroughMaxBytes,
            durationSeconds: 45
        )
        let extOnlyMp4 = VideoUploadPolicy.VideoAssetDescriptor(
            mimeType: nil,
            fileExtension: ".mp4",
            width: 640,
            height: 480,
            byteSize: 2 * 1024 * 1024,
            durationSeconds: 5
        )

        XCTAssertEqual(VideoUploadPolicy.evaluatePreparation(landscape720p), .passthrough)
        XCTAssertEqual(VideoUploadPolicy.evaluatePreparation(portrait720pExactBoundary), .passthrough)
        XCTAssertEqual(VideoUploadPolicy.evaluatePreparation(extOnlyMp4), .passthrough)
    }

    func testVideoUploadPolicyRequiresTranscodeForMovOversizeOrHighRes() {
        let quickTimeMov = VideoUploadPolicy.VideoAssetDescriptor(
            mimeType: "video/quicktime",
            fileExtension: "mov",
            width: 1280,
            height: 720,
            byteSize: 4 * 1024 * 1024,
            durationSeconds: 10
        )
        let fullHdMp4 = VideoUploadPolicy.VideoAssetDescriptor(
            mimeType: "video/mp4",
            fileExtension: "mp4",
            width: 1920,
            height: 1080,
            byteSize: 10 * 1024 * 1024,
            durationSeconds: 12
        )
        let portrait4kMp4 = VideoUploadPolicy.VideoAssetDescriptor(
            mimeType: "video/mp4",
            fileExtension: "mp4",
            width: 1080,
            height: 1920,
            byteSize: 10 * 1024 * 1024,
            durationSeconds: 12
        )
        let over45MiBMp4 = VideoUploadPolicy.VideoAssetDescriptor(
            mimeType: "video/mp4",
            fileExtension: "mp4",
            width: 1280,
            height: 720,
            byteSize: VideoUploadPolicy.passthroughMaxBytes + 1,
            durationSeconds: 120
        )
        let webmClip = VideoUploadPolicy.VideoAssetDescriptor(
            mimeType: "video/webm",
            fileExtension: "webm",
            width: 1280,
            height: 720,
            byteSize: 3 * 1024 * 1024,
            durationSeconds: 8
        )
        let unknownDimensions = VideoUploadPolicy.VideoAssetDescriptor(
            mimeType: "video/mp4",
            fileExtension: "mp4",
            width: 0,
            height: 0,
            byteSize: 1 * 1024 * 1024,
            durationSeconds: 4
        )

        XCTAssertEqual(VideoUploadPolicy.evaluatePreparation(quickTimeMov), .transcodeTo720pH264)
        XCTAssertEqual(VideoUploadPolicy.evaluatePreparation(fullHdMp4), .transcodeTo720pH264)
        XCTAssertEqual(VideoUploadPolicy.evaluatePreparation(portrait4kMp4), .transcodeTo720pH264)
        XCTAssertEqual(VideoUploadPolicy.evaluatePreparation(over45MiBMp4), .transcodeTo720pH264)
        XCTAssertEqual(VideoUploadPolicy.evaluatePreparation(webmClip), .transcodeTo720pH264)
        XCTAssertEqual(VideoUploadPolicy.evaluatePreparation(unknownDimensions), .transcodeTo720pH264)
    }

    func testVideoUploadPolicyFinalSizeGuardAt50MiB() {
        let exactLimit = VideoUploadPolicy.maxUploadBytes
        XCTAssertEqual(exactLimit, 50 * 1024 * 1024)
        XCTAssertEqual(VideoUploadPolicy.validateFinalUploadSize(byteCount: 1024), .accepted)
        XCTAssertEqual(VideoUploadPolicy.validateFinalUploadSize(byteCount: exactLimit), .accepted)
        XCTAssertEqual(
            VideoUploadPolicy.validateFinalUploadSize(byteCount: exactLimit + 1),
            .exceedsMaxSize(actualBytes: exactLimit + 1, limitBytes: exactLimit)
        )
        XCTAssertEqual(
            VideoUploadPolicy.validateFinalUploadSize(byteCount: 72 * 1024 * 1024),
            .exceedsMaxSize(actualBytes: 72 * 1024 * 1024, limitBytes: exactLimit)
        )
    }

    func testVideoDurationFormatter() {
        XCTAssertEqual(VideoUploadPolicy.formatDuration(0), "0:00")
        XCTAssertEqual(VideoUploadPolicy.formatDuration(-3), "0:00")
        XCTAssertEqual(VideoUploadPolicy.formatDuration(.nan), "0:00")
        XCTAssertEqual(VideoUploadPolicy.formatDuration(7.2), "0:07")
        XCTAssertEqual(VideoUploadPolicy.formatDuration(65), "1:05")
        XCTAssertEqual(VideoUploadPolicy.formatDuration(3661), "1:01:01")
    }

    // MARK: - 3. Dynamic Upload Timeout Calculation

    func testArtifactUploadTimeoutPolicyScalesWithPayloadSize() {
        // Small payloads clamp at 60s floor
        XCTAssertEqual(ArtifactUploadTimeoutPolicy.timeoutSeconds(forByteCount: -100), 60, accuracy: 0.001)
        XCTAssertEqual(ArtifactUploadTimeoutPolicy.timeoutSeconds(forByteCount: 0), 60, accuracy: 0.001)
        XCTAssertEqual(ArtifactUploadTimeoutPolicy.timeoutSeconds(forByteCount: 256 * 1024), 60, accuracy: 0.001)
        XCTAssertEqual(ArtifactUploadTimeoutPolicy.timeoutSeconds(forByteCount: 1 * 1024 * 1024), 60, accuracy: 0.001)

        // Medium payloads scale linearly: 45 + bytes / 128 KiB
        XCTAssertEqual(ArtifactUploadTimeoutPolicy.timeoutSeconds(forByteCount: 5 * 1024 * 1024), 85, accuracy: 0.001)
        XCTAssertEqual(ArtifactUploadTimeoutPolicy.timeoutSeconds(forByteCount: 10 * 1024 * 1024), 125, accuracy: 0.001)

        // Large payloads clamp at 180s ceiling
        XCTAssertEqual(ArtifactUploadTimeoutPolicy.timeoutSeconds(forByteCount: 20 * 1024 * 1024), 180, accuracy: 0.001)
        XCTAssertEqual(ArtifactUploadTimeoutPolicy.timeoutSeconds(forByteCount: 45 * 1024 * 1024), 180, accuracy: 0.001)
        XCTAssertEqual(ArtifactUploadTimeoutPolicy.timeoutSeconds(forByteCount: 50 * 1024 * 1024), 180, accuracy: 0.001)
    }

    // MARK: - 4. Artifact Partitioning (Images / Videos / Files)

    func testArtifactPartitioningSplitsDisjointBucketsInOrder() {
        let img1 = ArtifactRef(artifactId: "img1", mime: "image/jpeg", byteSize: 10_000, sha256: "h1", filename: "a.jpg")
        let vid1 = ArtifactRef(artifactId: "vid1", mime: "video/mp4", byteSize: 5_000_000, sha256: "h2", filename: "demo.mp4")
        let doc1 = ArtifactRef(artifactId: "doc1", mime: "application/pdf", byteSize: 200_000, sha256: "h3", filename: "spec.pdf")
        let img2 = ArtifactRef(artifactId: "img2", mime: "image/png", byteSize: 20_000, sha256: "h4", filename: "spoof.mp4")
        let vid2 = ArtifactRef(artifactId: "vid2", mime: "application/octet-stream", byteSize: 3_000_000, sha256: "h5", filename: "capture.MOV")
        let doc2 = ArtifactRef(artifactId: "doc2", mime: "text/plain", byteSize: 400, sha256: "h6", filename: "log.txt")

        let all = [img1, vid1, doc1, img2, vid2, doc2]
        let partitioned = all.partitioned()

        XCTAssertEqual(partitioned.images.map(\.artifactId), ["img1", "img2"])
        XCTAssertEqual(partitioned.videos.map(\.artifactId), ["vid1", "vid2"])
        XCTAssertEqual(partitioned.files.map(\.artifactId), ["doc1", "doc2"])
        XCTAssertEqual(
            partitioned.images.count + partitioned.videos.count + partitioned.files.count,
            all.count
        )
    }

    // MARK: - 5. RelayTransport Chunked Upload Ordering & Cooperative Pacing

    func testRelayTransportMultiChunkVideoUploadPreservesOrderAndResolves() async throws {
        let peerId = NousIdentity()
        let hubId = NousIdentity()
        let roomId = hubId.fingerprint

        let peerHs = try E2eeHandshake.createSignedHandshakeHello(
            identity: peerId,
            role: .peer,
            roomId: roomId,
            expectedPeerFingerprint: hubId.fingerprint
        )
        let hubHs = try E2eeHandshake.createSignedHandshakeHello(
            identity: hubId,
            role: .hub,
            roomId: roomId,
            expectedPeerFingerprint: peerId.fingerprint
        )
        let remoteHubEph = try E2eeHandshake.verifySignedHandshakeHello(
            hello: hubHs.hello,
            expectedRole: .hub,
            expectedRoomId: roomId,
            expectedLocalFingerprint: peerId.fingerprint,
            remoteIdentityPublicKeyPem: hubId.publicKeyPem
        )
        let keys = try E2eeHandshake.deriveSessionKeys(
            localRole: .peer,
            roomId: roomId,
            hubHello: hubHs.hello,
            peerHello: peerHs.hello,
            localEphemeralPrivateKeyRaw: peerHs.ephemeralPrivateKeyRaw,
            remoteEphemeralPublicKey: remoteHubEph
        )

        let transport = try RelayTransport(
            relayUrl: "wss://relay.example.com/ws",
            roomId: roomId,
            peerIdentity: peerId,
            hubPublicKeyPem: hubId.publicKeyPem,
            keepaliveIntervalSeconds: 0
        )
        await transport.installCipherForTesting(E2eeTunnelCipher(keys: keys))

        final class FrameCollector: @unchecked Sendable {
            private let lock = NSLock()
            var envelopes: [CloudPortEnvelope] = []
            func append(_ env: CloudPortEnvelope) {
                lock.withLock { envelopes.append(env) }
            }
            func snapshot() -> [CloudPortEnvelope] {
                lock.withLock { envelopes }
            }
        }

        let collector = FrameCollector()
        let payloadSize = (RelayTransport.blobChunkSizeBytes * 2) + 4096 // 3 chunks
        let videoBytes = Data(repeating: 0xAB, count: payloadSize)

        await transport.installTestEnvelopeSender { env in
            collector.append(env)
            if env.type == "blob_done", let uploadId = env.payload["uploadId"]?.stringValue {
                Task {
                    await transport.injectDecryptedEnvelopeForTesting(
                        CloudPortEnvelope(
                            type: "blob_result",
                            id: uploadId,
                            payload: .object([
                                "uploadId": .string(uploadId),
                                "artifact": .object([
                                    "id": .string("art_vid_123"),
                                    "mimeType": .string("video/mp4"),
                                    "byteSize": .number(Double(payloadSize)),
                                    "sha256": .string(NousIdentity.sha256Hex(videoBytes)),
                                    "createdAt": .number(1_700_000_000_000),
                                ]),
                                "token": .string("tok_abc"),
                                "downloadUrl": .string("http://127.0.0.1:8787/api/v1/artifacts/art_vid_123?token=tok_abc"),
                            ])
                        )
                    )
                }
            }
        }

        let response = try await transport.uploadArtifact(
            data: videoBytes,
            mimeType: "video/mp4",
            sessionId: "sess_1",
            filename: "clip.mp4"
        )

        XCTAssertEqual(response.artifact.id, "art_vid_123")
        XCTAssertEqual(response.artifact.byteSize, payloadSize)

        let frames = collector.snapshot()
        XCTAssertEqual(frames.map(\.type), ["blob_init", "blob_chunk", "blob_chunk", "blob_chunk", "blob_done"])
        let chunkSeqs = frames.filter { $0.type == "blob_chunk" }.compactMap { $0.payload["seq"]?.intValue }
        XCTAssertEqual(chunkSeqs, [0, 1, 2])
        XCTAssertEqual(frames.last?.payload["totalChunks"]?.intValue, 3)

        await transport.close()
    }

    // MARK: - 6. Draft Attachment Duration Persistence Across Session Switches

    @MainActor
    func testComposerDraftAttachmentRetainsVideoDurationAcrossSessions() {
        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let suite = "org.nous.tests.videoDraft.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        let store = MultiHubStore(keychain: keychain, userDefaults: defaults)
        let videoRef = ArtifactRef(
            artifactId: "art_vid_01",
            mime: "video/mp4",
            byteSize: 4_500_000,
            sha256: "deadbeef",
            filename: "demo.mp4"
        )
        let draft = ComposerDraftAttachment(
            ref: videoRef,
            thumbnailData: Data([0xFF, 0xD8, 0xFF, 0xE0]),
            durationSeconds: 14.5
        )
        store.appendComposerDraftAttachment(draft, for: "sess_video")
        let restored = store.composerDraftAttachments(for: "sess_video")
        XCTAssertEqual(restored.count, 1)
        XCTAssertEqual(restored.first?.durationSeconds, 14.5)
        XCTAssertTrue(restored.first?.ref.isVideo == true)
    }
}
