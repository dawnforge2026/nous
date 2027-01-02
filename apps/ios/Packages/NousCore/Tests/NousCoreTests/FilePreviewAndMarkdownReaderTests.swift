import Foundation
import XCTest
@testable import NousCore

final class FilePreviewAndMarkdownReaderTests: XCTestCase {
    // MARK: - 1. ClickableFileRefParser Tests

    func testParsesFileUrlsPosixLocalhostWindowsAndEncodedCJK() {
        let posix = ClickableFileRefParser.parse("file:///workspace/docs/plan.md#L12-L34")
        XCTAssertEqual(
            posix,
            ClickableFileRef(path: "/workspace/docs/plan.md", isAbsolute: true, startLine: 12, endLine: 34)
        )
        XCTAssertEqual(posix?.formatted, "/workspace/docs/plan.md#L12-L34")
        XCTAssertEqual(posix?.fileName, "plan.md")
        XCTAssertEqual(posix?.lineRangeLabel, "L12-L34")

        let localhost = ClickableFileRefParser.parse("file://localhost/tmp/report.swift#L7")
        XCTAssertEqual(
            localhost,
            ClickableFileRef(path: "/tmp/report.swift", isAbsolute: true, startLine: 7, endLine: nil)
        )

        let windows = ClickableFileRefParser.parse("file:///C:/Users/dev/project/README.md#L10-20")
        XCTAssertEqual(
            windows,
            ClickableFileRef(path: "C:/Users/dev/project/README.md", isAbsolute: true, startLine: 10, endLine: 20)
        )

        let cjk = ClickableFileRefParser.parse("file:///workspace/%E8%AE%BE%E8%AE%A1%20%E6%96%87%E6%A1%A3/rfc.md#L3")
        XCTAssertEqual(
            cjk,
            ClickableFileRef(path: "/workspace/设计 文档/rfc.md", isAbsolute: true, startLine: 3, endLine: nil)
        )

        let sectionHash = ClickableFileRefParser.parse("file:///workspace/docs/guide.md#architecture")
        XCTAssertEqual(
            sectionHash,
            ClickableFileRef(path: "/workspace/docs/guide.md", isAbsolute: true, startLine: nil, endLine: nil)
        )
    }

    func testParsesAbsolutePosixAndWindowsPathsWithLineRanges() {
        let posixColon = ClickableFileRefParser.parse("/path/to/file.swift:42")
        XCTAssertEqual(
            posixColon,
            ClickableFileRef(path: "/path/to/file.swift", isAbsolute: true, startLine: 42, endLine: nil)
        )

        let posixCol = ClickableFileRefParser.parse("/path/to/file.ts:42:10")
        XCTAssertEqual(
            posixCol,
            ClickableFileRef(path: "/path/to/file.ts", isAbsolute: true, startLine: 42, endLine: nil)
        )

        let posixRange = ClickableFileRefParser.parse("/path/to/file.md#L10-L20")
        XCTAssertEqual(
            posixRange,
            ClickableFileRef(path: "/path/to/file.md", isAbsolute: true, startLine: 10, endLine: 20)
        )

        let winBackslash = ClickableFileRefParser.parse(#"C:\repo\src\main.rs:99"#)
        XCTAssertEqual(
            winBackslash,
            ClickableFileRef(path: "C:/repo/src/main.rs", isAbsolute: true, startLine: 99, endLine: nil)
        )

        let winForward = ClickableFileRefParser.parse("D:/workspace/nous/AGENTS.md#L5")
        XCTAssertEqual(
            winForward,
            ClickableFileRef(path: "D:/workspace/nous/AGENTS.md", isAbsolute: true, startLine: 5, endLine: nil)
        )
    }

    func testParsesRepoRelativeAndKnownRootPaths() {
        XCTAssertEqual(
            ClickableFileRefParser.parse("docs/rfc.md"),
            ClickableFileRef(path: "docs/rfc.md", isAbsolute: false)
        )
        XCTAssertEqual(
            ClickableFileRefParser.parse("./apps/ios/NousApp/NousApp.swift#L10"),
            ClickableFileRef(path: "apps/ios/NousApp/NousApp.swift", isAbsolute: false, startLine: 10)
        )
        XCTAssertEqual(
            ClickableFileRefParser.parse("./other.md"),
            ClickableFileRef(path: "other.md", isAbsolute: false)
        )
        for known in ["AGENTS.md", "Cargo.toml", "package.json", "README.md"] {
            let parsed = ClickableFileRefParser.parse(known)
            XCTAssertEqual(parsed, ClickableFileRef(path: known, isAbsolute: false), "Expected \(known) to parse")
        }

        // Bare single-segment filenames require explicit opt-in so code expressions like `store.snapshot` aren't hijacked
        XCTAssertNil(ClickableFileRefParser.parse("store.snapshot", allowBareRelativeFilename: false))
        XCTAssertEqual(
            ClickableFileRefParser.parse("other.md", allowBareRelativeFilename: true),
            ClickableFileRef(path: "other.md", isAbsolute: false)
        )
    }

    func testStrictlyRejectsDangerousSchemesTraversalRemoteHostsAndControlChars() {
        let rejected = [
            "javascript:alert(1)",
            "JAVASCRIPT:void(0)",
            "data:text/html,<script>alert(1)</script>",
            "vbscript:msgbox(1)",
            "https://example.com/docs/plan.md",
            "http://localhost:8787/api/v1/health",
            "mailto:dev@example.com",
            "tel:+1234567890",
            "#heading-anchor",
            "../secret.env",
            "docs/../../etc/passwd",
            "/workspace/../etc/passwd",
            "file:///workspace/../etc/passwd",
            "file://evil.example.com/share/a.txt",
            "//cdn.example.com/app.js",
            #"\\server\share\file.txt"#,
            "docs/file\u{0000}.md",
            "docs/file\n.md",
            "custom:payload/a.md",
            "just some prose.md",
            "",
        ]
        for candidate in rejected {
            XCTAssertNil(
                ClickableFileRefParser.parse(candidate, allowBareRelativeFilename: true),
                "Expected parser to reject: \(candidate)"
            )
        }
    }

    func testDispatchURLRoundTripAndRelativeResolution() {
        let ref = ClickableFileRef(
            path: "/workspace/设计/plan.md",
            isAbsolute: true,
            startLine: 18,
            endLine: 32
        )
        let url = ClickableFileRefParser.encodeDispatchURL(for: ref)
        XCTAssertNotNil(url)
        XCTAssertEqual(url.flatMap(ClickableFileRefParser.decodeDispatchURL), ref)

        let sibling = ClickableFileRef(path: "other.md", isAbsolute: false)
        XCTAssertEqual(
            ClickableFileRefParser.resolvePath(sibling, relativeToFile: "/workspace/nous/docs/plan.md"),
            "/workspace/nous/docs/other.md"
        )
        XCTAssertEqual(
            ClickableFileRefParser.resolvePath(ref, relativeToFile: "/workspace/nous/docs/plan.md"),
            "/workspace/设计/plan.md"
        )
    }

    // MARK: - 2. MarkdownBlockParser Callouts & TOC Heading Extraction

    func testParsesAllFiveGitHubAlertCallouts() {
        let md = """
        > [!NOTE]
        > Background implementation detail with `code`.

        > [!tip] Quick inline tip
        > - Bullet inside tip

        > [!IMPORTANT]
        > Critical architectural invariant.

        > [!WARNING]
        > Watch out for edge cases.

        > [!CAUTION]
        > Destructive operation ahead.

        > Standard blockquote without alert marker.
        """
        let blocks = MarkdownBlockParser.parse(md)
        XCTAssertEqual(blocks.count, 6)

        if case .callout(let kind, let inner) = blocks[0].kind {
            XCTAssertEqual(kind, .note)
            XCTAssertEqual(inner.count, 1)
        } else {
            XCTFail("Expected .callout(.note), got \(blocks[0].kind)")
        }

        if case .callout(let kind, let inner) = blocks[1].kind {
            XCTAssertEqual(kind, .tip)
            XCTAssertEqual(inner.count, 2)
        } else {
            XCTFail("Expected .callout(.tip), got \(blocks[1].kind)")
        }

        if case .callout(let kind, _) = blocks[2].kind {
            XCTAssertEqual(kind, .important)
        } else {
            XCTFail("Expected .callout(.important)")
        }

        if case .callout(let kind, _) = blocks[3].kind {
            XCTAssertEqual(kind, .warning)
        } else {
            XCTFail("Expected .callout(.warning)")
        }

        if case .callout(let kind, _) = blocks[4].kind {
            XCTAssertEqual(kind, .caution)
        } else {
            XCTFail("Expected .callout(.caution)")
        }

        if case .blockquote(let text) = blocks[5].kind {
            XCTAssertEqual(text, "Standard blockquote without alert marker.")
        } else {
            XCTFail("Expected plain .blockquote, got \(blocks[5].kind)")
        }
    }

    func testExtractsDocumentOutlineHeadingsCleanly() {
        let md = """
        # **Nous** Reader RFC

        Intro paragraph.

        ## `SyncEngine` & [Transport](docs/transport.md)

        ### Edge Cases
        """
        let blocks = MarkdownBlockParser.parse(md)
        let headings = MarkdownBlockParser.extractHeadings(from: blocks)
        XCTAssertEqual(headings.count, 3)
        XCTAssertEqual(headings[0].level, 1)
        XCTAssertEqual(headings[0].title, "Nous Reader RFC")
        XCTAssertEqual(headings[1].level, 2)
        XCTAssertEqual(headings[1].title, "SyncEngine & Transport")
        XCTAssertEqual(headings[2].level, 3)
        XCTAssertEqual(headings[2].title, "Edge Cases")
        XCTAssertEqual(headings[0].id, blocks[0].id)
    }

    // MARK: - 3. FilePreviewResponse & WorkspaceTreeResponse Decoding

    func testDecodesAllFilePreviewKindsAndUnknownFallback() throws {
        let kinds: [(String, FilePreviewKind)] = [
            ("markdown", .markdown),
            ("text", .text),
            ("image", .image),
            ("pdf", .pdf),
            ("video", .video),
            ("audio", .audio),
            ("binary", .binary),
            ("unknown_future_kind", .binary),
        ]
        for (raw, expected) in kinds {
            let json = """
            {
              "nodeId": "node_mac_studio",
              "path": "/workspace/nous/docs/sample.\(raw)",
              "name": "sample.\(raw)",
              "ext": ".\(raw)",
              "kind": "\(raw)",
              "mimeType": "text/plain",
              "language": "swift",
              "size": 2048,
              "mtimeMs": 1735000000000,
              "truncated": false,
              "tooLarge": false,
              "maxBytes": 262144,
              "lineCount": 42,
              "content": "# Hello",
              "rawUrl": "/api/v1/sessions/s1/files/raw?path=%2Fworkspace%2Fnous%2Fdocs%2Fsample"
            }
            """
            let decoded = try JSONDecoder().decode(FilePreviewResponse.self, from: Data(json.utf8))
            XCTAssertEqual(decoded.kind, expected)
            XCTAssertEqual(decoded.nodeId, "node_mac_studio")
            XCTAssertEqual(decoded.size, 2048)
            XCTAssertEqual(decoded.lineCount, 42)
            XCTAssertNil(decoded.streamUrl)
            XCTAssertFalse(decoded.streamable)
        }
    }

    func testDecodesStreamableVideoAndAudioPreviewWithBackwardCompatibility() throws {
        let videoJson = """
        {
          "nodeId": "node_mac_studio",
          "path": "/workspace/nous/demo.mp4",
          "name": "demo.mp4",
          "ext": ".mp4",
          "kind": "video",
          "mimeType": "video/mp4",
          "size": 10485760,
          "truncated": false,
          "tooLarge": false,
          "maxBytes": 536870912,
          "rawUrl": "/api/v1/nodes/node_mac_studio/files/raw?path=%2Fworkspace%2Fnous%2Fdemo.mp4",
          "streamUrl": "/api/v1/nodes/node_mac_studio/files/raw?path=%2Fworkspace%2Fnous%2Fdemo.mp4&mediaToken=sig_abc123",
          "streamable": true
        }
        """
        let video = try JSONDecoder().decode(FilePreviewResponse.self, from: Data(videoJson.utf8))
        XCTAssertEqual(video.kind, .video)
        XCTAssertTrue(video.streamable)
        XCTAssertEqual(
            video.streamUrl,
            "/api/v1/nodes/node_mac_studio/files/raw?path=%2Fworkspace%2Fnous%2Fdemo.mp4&mediaToken=sig_abc123"
        )
        XCTAssertEqual(video.mediaFileExtension, "mp4")

        let legacyAudioJson = """
        {
          "nodeId": "node_mac_studio",
          "path": "/workspace/nous/podcast",
          "name": "podcast",
          "ext": "",
          "kind": "audio",
          "mimeType": "audio/mp4; codecs=mp4a.40.2",
          "size": 4096
        }
        """
        let audio = try JSONDecoder().decode(FilePreviewResponse.self, from: Data(legacyAudioJson.utf8))
        XCTAssertEqual(audio.kind, .audio)
        XCTAssertFalse(audio.streamable)
        XCTAssertNil(audio.streamUrl)
        XCTAssertEqual(audio.mediaFileExtension, "m4a")
    }

    func testMediaFileExtensionAndParseContentRangeTotalBytes() {
        let byExt = FilePreviewResponse(
            nodeId: "n1",
            path: "/workspace/clip.MOV",
            name: "clip.MOV",
            ext: ".MOV",
            kind: .video,
            mimeType: "application/octet-stream"
        )
        XCTAssertEqual(byExt.mediaFileExtension, "mov")

        let byMimeVideo = FilePreviewResponse(
            nodeId: "n1",
            path: "/workspace/stream",
            name: "stream",
            ext: "",
            kind: .video,
            mimeType: "video/webm; codecs=vp9"
        )
        XCTAssertEqual(byMimeVideo.mediaFileExtension, "webm")

        let byMimeAudio = FilePreviewResponse(
            nodeId: "n1",
            path: "/workspace/voice",
            name: "voice",
            ext: "",
            kind: .audio,
            mimeType: "audio/flac"
        )
        XCTAssertEqual(byMimeAudio.mediaFileExtension, "flac")

        let fallbackVideo = FilePreviewResponse(
            nodeId: "n1",
            path: "/workspace/blob",
            name: "blob",
            ext: "",
            kind: .video,
            mimeType: "application/octet-stream"
        )
        XCTAssertEqual(fallbackVideo.mediaFileExtension, "mp4")

        let fallbackAudio = FilePreviewResponse(
            nodeId: "n1",
            path: "/workspace/blob",
            name: "blob",
            ext: "",
            kind: .audio,
            mimeType: "application/octet-stream"
        )
        XCTAssertEqual(fallbackAudio.mediaFileExtension, "mp3")

        XCTAssertEqual(FilePreviewResponse.parseContentRangeTotalBytes("bytes 0-1048575/5242880"), 5_242_880)
        XCTAssertEqual(FilePreviewResponse.parseContentRangeTotalBytes("BYTES */2048"), 2048)
        XCTAssertEqual(FilePreviewResponse.parseContentRangeTotalBytes("bytes 0-0/1"), 1)
        XCTAssertNil(FilePreviewResponse.parseContentRangeTotalBytes("bytes 0-99/*"))
        XCTAssertNil(FilePreviewResponse.parseContentRangeTotalBytes(nil))
        XCTAssertNil(FilePreviewResponse.parseContentRangeTotalBytes(""))
        XCTAssertNil(FilePreviewResponse.parseContentRangeTotalBytes("items 0-9/10"))
    }

    func testDecodesFractionalMtimeMsAndNumericFieldsFromNodeHub() throws {
        // Real Node.js Hub responses emit fractional fs.statSync().mtimeMs values on Linux/macOS.
        let realisticHubJson = """
        {
          "nodeId": "node-linux-01",
          "path": "/workspace/nous/README.md",
          "name": "README.md",
          "ext": ".md",
          "kind": "markdown",
          "mimeType": "text/markdown",
          "language": "markdown",
          "size": 4096.0,
          "mtimeMs": 1798458284414.8572,
          "truncated": false,
          "tooLarge": false,
          "maxBytes": 262144.0,
          "lineCount": 128.0,
          "content": "# Nous\\n\\nHello world.",
          "rawUrl": "/api/v1/sessions/s1/files/raw?path=%2Fworkspace%2Fnous%2FREADME.md"
        }
        """
        let decoded = try JSONDecoder().decode(FilePreviewResponse.self, from: Data(realisticHubJson.utf8))
        XCTAssertEqual(decoded.nodeId, "node-linux-01")
        XCTAssertEqual(decoded.path, "/workspace/nous/README.md")
        XCTAssertEqual(decoded.kind, .markdown)
        XCTAssertEqual(decoded.mtimeMs, 1798458284415)
        XCTAssertEqual(decoded.size, 4096)
        XCTAssertEqual(decoded.maxBytes, 262144)
        XCTAssertEqual(decoded.lineCount, 128)

        let nullMtimeJson = """
        {
          "nodeId": "node-linux-01",
          "path": "/workspace/nous/empty.txt",
          "kind": "text",
          "mtimeMs": null
        }
        """
        let nullMtime = try JSONDecoder().decode(FilePreviewResponse.self, from: Data(nullMtimeJson.utf8))
        XCTAssertNil(nullMtime.mtimeMs)
        XCTAssertEqual(nullMtime.size, 0)
        XCTAssertEqual(nullMtime.name, "empty.txt")

        let floatTreeJson = """
        {
          "relPath": "docs",
          "entries": [
            { "name": "plan.md", "path": "docs/plan.md", "kind": "file", "size": 9520.4 }
          ],
          "truncated": false
        }
        """
        let tree = try JSONDecoder().decode(WorkspaceTreeResponse.self, from: Data(floatTreeJson.utf8))
        XCTAssertEqual(tree.entries.first?.size, 9520)
    }

    func testDecodesWorkspaceTreeResponseAndErrorMapping() throws {
        let treeJson = """
        {
          "relPath": "docs",
          "entries": [
            { "name": "rfcs", "path": "docs/rfcs", "kind": "dir" },
            { "name": "plan.md", "path": "docs/plan.md", "kind": "file", "size": 9520 }
          ],
          "truncated": false
        }
        """
        let tree = try JSONDecoder().decode(WorkspaceTreeResponse.self, from: Data(treeJson.utf8))
        XCTAssertEqual(tree.relPath, "docs")
        XCTAssertEqual(tree.entries.count, 2)
        XCTAssertEqual(tree.entries[0].kind, .dir)
        XCTAssertEqual(tree.entries[1].size, 9520)

        let err403 = FilePreviewError.fromHttpResponse(
            status: 403,
            body: #"{"error":"SENSITIVE_FILE_BLOCKED","message":"Blocked .env"}"#
        )
        XCTAssertEqual(err403.code, .sensitiveFileBlocked)
        XCTAssertEqual(err403.message, "Blocked .env")

        let err503 = FilePreviewError.fromHttpResponse(
            status: 503,
            body: #"{"error":"NODE_OFFLINE","message":"Node offline"}"#
        )
        XCTAssertEqual(err503.code, .nodeOffline)

        let err413 = FilePreviewError.fromHttpResponse(
            status: 413,
            body: #"{"error":"FILE_TOO_LARGE","message":"Too large"}"#
        )
        XCTAssertEqual(err413.code, .fileTooLarge)
    }

    // MARK: - 4. SyncEngine URL Construction

    func testSyncEngineFilePreviewRawOpenAndTreeUrlConstruction() throws {
        let sessionTarget = FilePreviewTarget(
            sessionId: "sess_123",
            nodeId: "node_mac",
            cwd: "/workspace/nous"
        )
        let previewSessionUrl = try SyncEngine.filePreviewPath(
            target: sessionTarget,
            path: "docs/C++ & 设计.md"
        )
        XCTAssertTrue(previewSessionUrl.hasPrefix("/api/v1/sessions/sess_123/files/preview?"))
        XCTAssertTrue(previewSessionUrl.contains("path=docs/C%2B%2B%20%26%20%E8%AE%BE%E8%AE%A1.md"))
        XCTAssertTrue(previewSessionUrl.contains("cwd=/workspace/nous"))

        let rawNodeTarget = FilePreviewTarget(sessionId: nil, nodeId: "node/mac", cwd: nil)
        let rawNodeUrl = try SyncEngine.fileRawPath(target: rawNodeTarget, path: "/workspace/img.png")
        XCTAssertEqual(rawNodeUrl, "/api/v1/nodes/node%2Fmac/files/raw?path=/workspace/img.png")

        let openUrl = try SyncEngine.fileOpenExternalPath(target: sessionTarget)
        XCTAssertEqual(openUrl, "/api/v1/sessions/sess_123/files/open")

        let treeUrl = SyncEngine.workspaceFileTreePath(
            nodeId: "node_mac",
            cwd: "/workspace/nous",
            relPath: "apps/ios",
            maxEntries: 200
        )
        XCTAssertEqual(
            treeUrl,
            "/api/v1/nodes/node_mac/files/tree?cwd=/workspace/nous&path=apps/ios&maxEntries=200"
        )

        XCTAssertThrowsError(
            try SyncEngine.filePreviewPath(target: FilePreviewTarget(), path: "README.md")
        ) { error in
            XCTAssertEqual((error as? FilePreviewError)?.code, .missingTarget)
        }
    }

    // MARK: - 5. Direct Stream URL Resolution & Chunked Range Download

    func testSyncEngineResolveDirectUrlHandlesRelativeTrailingSlashesAndAbsoluteUrls() throws {
        let baseNoSlash = try XCTUnwrap(URL(string: "http://127.0.0.1:8787"))
        let baseWithSlash = try XCTUnwrap(URL(string: "https://hub.example.test/nous/"))

        let relLeading = SyncEngine.resolveDirectUrl(
            baseUrl: baseNoSlash,
            relativeOrAbsolute: "/api/v1/nodes/n1/files/raw?path=%2Fvideo.mp4&mediaToken=tok123"
        )
        XCTAssertEqual(
            relLeading?.absoluteString,
            "http://127.0.0.1:8787/api/v1/nodes/n1/files/raw?path=%2Fvideo.mp4&mediaToken=tok123"
        )

        let relNoLeading = SyncEngine.resolveDirectUrl(
            baseUrl: baseWithSlash,
            relativeOrAbsolute: "api/v1/nodes/n1/files/raw?path=%2Faudio.mp3&mediaToken=tok456"
        )
        XCTAssertEqual(
            relNoLeading?.absoluteString,
            "https://hub.example.test/nous/api/v1/nodes/n1/files/raw?path=%2Faudio.mp3&mediaToken=tok456"
        )

        let relDoubleSlashNormalized = SyncEngine.resolveDirectUrl(
            baseUrl: baseWithSlash,
            relativeOrAbsolute: "/api/v1/nodes/n1/files/raw?path=a.mp4"
        )
        XCTAssertEqual(
            relDoubleSlashNormalized?.absoluteString,
            "https://hub.example.test/nous/api/v1/nodes/n1/files/raw?path=a.mp4"
        )

        let absUrl = SyncEngine.resolveDirectUrl(
            baseUrl: baseNoSlash,
            relativeOrAbsolute: "https://cdn.example.test/media/clip.mp4?token=xyz"
        )
        XCTAssertEqual(absUrl?.absoluteString, "https://cdn.example.test/media/clip.mp4?token=xyz")

        XCTAssertNil(SyncEngine.resolveDirectUrl(baseUrl: baseNoSlash, relativeOrAbsolute: "   "))
        XCTAssertNil(SyncEngine.resolveDirectUrl(baseUrl: baseNoSlash, relativeOrAbsolute: "javascript:alert(1)"))
    }

    func testDownloadFileChunkedToURLAssemblesMultiChunk206AndCleansUpOnError() async throws {
        // 160 KiB synthetic payload fetched in 64 KiB chunks (3 chunks: 64K + 64K + 32K).
        let totalSize = 160 * 1024
        let expectedBytes = Data((0..<totalSize).map { UInt8($0 & 0xFF) })
        let chunkSize = 64 * 1024

        let transport = FilePreviewRangeMockTransport(kind: .e2eeRelay) { _, _, headers in
            guard let rangeVal = headers.first(where: { $0.key.lowercased() == "range" })?.value,
                  rangeVal.hasPrefix("bytes=") else {
                return HubHttpResponse(status: 400, headers: [:], body: Data())
            }
            let parts = rangeVal.dropFirst("bytes=".count).split(separator: "-")
            guard parts.count == 2,
                  let start = Int(parts[0]),
                  let requestedEnd = Int(parts[1]),
                  start >= 0, start < expectedBytes.count else {
                return HubHttpResponse(status: 416, headers: ["Content-Range": "bytes */\(expectedBytes.count)"], body: Data())
            }
            let end = min(requestedEnd, expectedBytes.count - 1)
            let slice = expectedBytes.subdata(in: start..<(end + 1))
            return HubHttpResponse(
                status: 206,
                headers: ["Content-Range": "bytes \(start)-\(end)/\(expectedBytes.count)"],
                body: slice
            )
        }

        let engine = makeFilePreviewTestSyncEngine(transport: transport)
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("nous-chunked-download-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }
        let destURL = tmpDir.appendingPathComponent("demo.mp4")

        let progressRecorder = ProgressRecorder()
        let resultURL = try await engine.downloadFileChunkedToURL(
            target: FilePreviewTarget(nodeId: "node_1"),
            path: "/workspace/demo.mp4",
            expectedByteSize: nil,
            destinationURL: destURL,
            chunkSizeBytes: chunkSize,
            onProgress: { value in
                progressRecorder.record(value)
            }
        )

        XCTAssertEqual(resultURL, destURL)
        let assembled = try Data(contentsOf: resultURL)
        XCTAssertEqual(assembled, expectedBytes)
        XCTAssertEqual(
            transport.recordedRanges,
            [
                "bytes=0-65535",
                "bytes=65536-131071",
                "bytes=131072-163839",
            ]
        )
        let recordedProgress = progressRecorder.values
        XCTAssertEqual(recordedProgress.count, 3)
        XCTAssertEqual(recordedProgress.last ?? 0, 1.0, accuracy: 0.0001)

        // Relay active transport must return nil from resolveDirectFileStreamUrl (AVPlayer cannot dial Relay directly).
        let relayPreview = FilePreviewResponse(
            nodeId: "node_1",
            path: "/workspace/demo.mp4",
            name: "demo.mp4",
            ext: ".mp4",
            kind: .video,
            mimeType: "video/mp4",
            size: totalSize,
            streamUrl: "/api/v1/nodes/node_1/files/raw?path=%2Fworkspace%2Fdemo.mp4&mediaToken=sig",
            streamable: true
        )
        let directUrlOverRelay = await engine.resolveDirectFileStreamUrl(preview: relayPreview)
        XCTAssertNil(directUrlOverRelay)

        // Error case: fail on second chunk and assert partial temp file is removed.
        let failingTransport = FilePreviewRangeMockTransport(kind: .e2eeRelay) { callIndex, _, _ in
            if callIndex == 1 {
                return HubHttpResponse(
                    status: 206,
                    headers: ["Content-Range": "bytes 0-65535/\(expectedBytes.count)"],
                    body: expectedBytes.subdata(in: 0..<chunkSize)
                )
            }
            return HubHttpResponse(
                status: 503,
                headers: [:],
                body: Data(#"{"error":"NODE_OFFLINE","message":"Node went offline mid-stream"}"#.utf8)
            )
        }

        let failingEngine = makeFilePreviewTestSyncEngine(transport: failingTransport)
        let failedDestURL = tmpDir.appendingPathComponent("broken.mp4")
        do {
            _ = try await failingEngine.downloadFileChunkedToURL(
                target: FilePreviewTarget(nodeId: "node_1"),
                path: "/workspace/broken.mp4",
                expectedByteSize: expectedBytes.count,
                destinationURL: failedDestURL,
                chunkSizeBytes: chunkSize
            )
            XCTFail("Expected chunked download to throw when second chunk returns 503")
        } catch let err as FilePreviewError {
            XCTAssertEqual(err.code, .nodeOffline)
        }
        XCTAssertFalse(
            FileManager.default.fileExists(atPath: failedDestURL.path),
            "Partial temp file must be removed when chunked download fails"
        )
    }

    private func makeFilePreviewTestSyncEngine(transport: any HubTransport) -> SyncEngine {
        let hub = HubProfile(
            id: "hub_file_media_test",
            name: "Media Test Hub",
            profileName: "home",
            networkBoundary: .lan,
            directUrls: ["http://127.0.0.1:8787"],
            relay: nil,
            deviceId: "dev_media_01",
            deviceFingerprint: "dev_fp_media",
            hubFingerprint: "hub_fp_media",
            storagePolicy: .memoryOnly
        )
        let router = SmartRouter(
            hub: hub,
            deviceToken: "tok_media_test",
            identity: nil,
            enablePathMonitor: false,
            directFactory: { _, _, _ in transport }
        )
        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("nous-media-sync-cache-\(UUID().uuidString)", isDirectory: true)
        let cache = EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain)
        return SyncEngine(hub: hub, router: router, cacheStore: cache)
    }
}

private final class ProgressRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var _values: [Double] = []

    var values: [Double] {
        lock.withLock { _values }
    }

    func record(_ value: Double) {
        lock.withLock {
            _values.append(value)
        }
    }
}

private final class FilePreviewRangeMockTransport: HubTransport, @unchecked Sendable {
    let transportKind: ConnectionBadge
    let endpointDescription: String = "http://127.0.0.1:8787"

    private let lock = NSLock()
    private var callCount = 0
    private var _recordedRanges: [String] = []
    private let handler: @Sendable (Int, String, [String: String]) throws -> HubHttpResponse

    var recordedRanges: [String] {
        lock.withLock { _recordedRanges }
    }

    init(
        kind: ConnectionBadge,
        handler: @escaping @Sendable (Int, String, [String: String]) throws -> HubHttpResponse
    ) {
        self.transportKind = kind
        self.handler = handler
    }

    func request(
        method: String,
        path: String,
        headers: [String: String],
        body: Data?,
        timeoutSeconds: TimeInterval
    ) async throws -> HubHttpResponse {
        let index: Int = lock.withLock {
            callCount += 1
            if let range = headers.first(where: { $0.key.lowercased() == "range" })?.value {
                _recordedRanges.append(range)
            }
            return callCount
        }
        return try handler(index, path, headers)
    }

    func openUiEventStream(
        activeSessionId: String?,
        ephemeralMode: UiWsEphemeralMode,
        onFrame: @escaping @Sendable (UiWsFrame) -> Void,
        onClose: @escaping @Sendable (Int, String) -> Void
    ) async throws -> UiEventStreamHandle {
        UiEventStreamHandle(updateSubscription: { _, _ in }, close: {})
    }

    func uploadArtifact(
        data: Data,
        mimeType: String,
        sessionId: String?,
        filename: String?
    ) async throws -> ArtifactUploadResponse {
        throw HubTransportError.uploadFailed("Unused in range mock")
    }

    func ping(timeoutSeconds: TimeInterval) async throws -> Int { 5 }
    func close() async {}
}
