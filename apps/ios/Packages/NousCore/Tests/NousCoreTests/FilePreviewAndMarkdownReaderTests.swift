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
        }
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
}
