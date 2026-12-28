import Foundation
import XCTest
@testable import NousCore

final class MermaidDiagramHelperTests: XCTestCase {
    func testLanguageDetection() {
        XCTAssertTrue(MermaidDiagramHelper.isMermaidLanguage("mermaid"))
        XCTAssertTrue(MermaidDiagramHelper.isMermaidLanguage("MERMAID"))
        XCTAssertTrue(MermaidDiagramHelper.isMermaidLanguage(" mmd "))
        XCTAssertFalse(MermaidDiagramHelper.isMermaidLanguage("swift"))
        XCTAssertFalse(MermaidDiagramHelper.isMermaidLanguage(""))
    }

    func testDiagramKindClassificationIncludingPreamble() {
        XCTAssertEqual(MermaidDiagramHelper.detectDiagramKind(from: "flowchart TD\n  A --> B"), .flowchart)
        XCTAssertEqual(MermaidDiagramHelper.detectDiagramKind(from: "graph LR\n  A --> B"), .flowchart)
        XCTAssertEqual(MermaidDiagramHelper.detectDiagramKind(from: "sequenceDiagram\n  A->>B: hi"), .sequence)
        XCTAssertEqual(MermaidDiagramHelper.detectDiagramKind(from: "stateDiagram-v2\n  [*] --> Ready"), .state)
        XCTAssertEqual(MermaidDiagramHelper.detectDiagramKind(from: "classDiagram\n  class Hub"), .classDiagram)
        XCTAssertEqual(MermaidDiagramHelper.detectDiagramKind(from: "erDiagram\n  A ||--o{ B : rel"), .er)
        XCTAssertEqual(MermaidDiagramHelper.detectDiagramKind(from: "gantt\n  title Roadmap"), .gantt)
        XCTAssertEqual(MermaidDiagramHelper.detectDiagramKind(from: "pie\n  \"A\" : 10"), .pie)
        XCTAssertEqual(MermaidDiagramHelper.detectDiagramKind(from: "mindmap\n  root((Nous))"), .mindmap)
        XCTAssertEqual(MermaidDiagramHelper.detectDiagramKind(from: "gitGraph\n  commit"), .gitGraph)
        XCTAssertEqual(MermaidDiagramHelper.detectDiagramKind(from: "C4Container\n  Person(u, \"User\")"), .architecture)
        XCTAssertEqual(MermaidDiagramHelper.detectDiagramKind(from: "customThing\n  x"), .diagram)

        let withFrontmatterAndDirectives = """
        ---
        title: 系统流程
        ---
        %%{init: {'theme': 'base'}}%%
        %% 注释行
        sequenceDiagram
          用户->>Hub: 创建会话
        """
        XCTAssertEqual(MermaidDiagramHelper.detectDiagramKind(from: withFrontmatterAndDirectives), .sequence)
        XCTAssertEqual(MermaidDiagramKind.flowchart.chineseBadgeTitle, "Mermaid · 流程图")
        XCTAssertEqual(MermaidDiagramKind.flowchart.englishBadgeTitle, "Mermaid · Flowchart")
        XCTAssertEqual(MermaidDiagramKind.diagram.chineseBadgeTitle, "Mermaid 图表")
    }

    func testCacheKeyNormalizationAndWidthBucketing() {
        let keyA = MermaidDiagramHelper.cacheKey(
            source: "\r\n  \nflowchart TD\r\n  A --> B\n\n",
            theme: .light,
            widthBucket: MermaidDiagramHelper.widthBucket(for: 358)
        )
        let keyB = MermaidDiagramHelper.cacheKey(
            source: "flowchart TD\n  A --> B",
            theme: .light,
            widthBucket: MermaidDiagramHelper.widthBucket(for: 372)
        )
        let keyDark = MermaidDiagramHelper.cacheKey(
            source: "flowchart TD\n  A --> B",
            theme: .dark,
            widthBucket: MermaidDiagramHelper.widthBucket(for: 360)
        )
        XCTAssertEqual(MermaidDiagramHelper.widthBucket(for: 358), 360)
        XCTAssertEqual(MermaidDiagramHelper.widthBucket(for: 372), 360)
        XCTAssertEqual(MermaidDiagramHelper.widthBucket(for: 180), 320)
        XCTAssertEqual(MermaidDiagramHelper.widthBucket(for: 2000), 1200)
        XCTAssertEqual(keyA, keyB)
        XCTAssertNotEqual(keyA, keyDark)
    }

    func testSafeJavaScriptStringEscaping() {
        let dangerous = "U[\"用户入口\"] --> </script>\n'quote' \"dbl\" \\ \u{2028}\u{2029}"
        let escaped = MermaidDiagramHelper.escapeForJavaScriptStringLiteral(dangerous)
        XCTAssertTrue(escaped.hasPrefix("\""))
        XCTAssertTrue(escaped.hasSuffix("\""))
        XCTAssertFalse(escaped.contains("</script>"))
        XCTAssertTrue(escaped.contains("\\u003C/script\\u003E"))
        XCTAssertTrue(escaped.contains("\\n"))
        XCTAssertTrue(escaped.contains("\\u2028"))
        XCTAssertTrue(escaped.contains("\\u2029"))
        XCTAssertTrue(escaped.contains("用户入口"))
    }

    func testInitializeConfigAndZeroNetworkHostHTML() throws {
        let lightJson = MermaidDiagramHelper.buildInitializeConfigJSON(theme: .light)
        let darkJson = MermaidDiagramHelper.buildInitializeConfigJSON(theme: .dark)

        let lightObj = try XCTUnwrap(
            JSONSerialization.jsonObject(with: Data(lightJson.utf8)) as? [String: Any]
        )
        let darkObj = try XCTUnwrap(
            JSONSerialization.jsonObject(with: Data(darkJson.utf8)) as? [String: Any]
        )

        XCTAssertEqual(lightObj["securityLevel"] as? String, "strict")
        XCTAssertEqual(lightObj["startOnLoad"] as? Bool, false)
        XCTAssertEqual(lightObj["theme"] as? String, "base")
        XCTAssertEqual(darkObj["securityLevel"] as? String, "strict")

        let lightVars = try XCTUnwrap(lightObj["themeVariables"] as? [String: Any])
        let darkVars = try XCTUnwrap(darkObj["themeVariables"] as? [String: Any])
        XCTAssertEqual(lightVars["darkMode"] as? Bool, false)
        XCTAssertEqual(darkVars["darkMode"] as? Bool, true)
        XCTAssertEqual(lightVars["nodeTextColor"] as? String, "#111827")
        XCTAssertEqual(darkVars["nodeTextColor"] as? String, "#F3F4F6")

        // Ensure zero external HTTP/CDN URLs in config or host HTML
        XCTAssertFalse(lightJson.contains("http://"))
        XCTAssertFalse(lightJson.contains("https://"))
        XCTAssertFalse(darkJson.contains("https://"))

        let html = MermaidDiagramHelper.buildRenderHostHTML()
        XCTAssertTrue(html.contains("Content-Security-Policy"))
        XCTAssertTrue(html.contains("connect-src 'none'"))
        XCTAssertTrue(html.contains(#"src="mermaid.min.js""#))
        XCTAssertTrue(html.contains("__nousRenderMermaid"))
        XCTAssertFalse(html.contains("https://"))
    }

    func testUnclosedTrailingMermaidFenceDetectionForStreaming() {
        let streamingOpen = "正在生成架构图：\n\n```mermaid\nflowchart TD\n  A[\"入口\"] --> B"
        XCTAssertEqual(
            MermaidDiagramHelper.extractUnclosedTrailingMermaidSource(from: streamingOpen),
            "flowchart TD\n  A[\"入口\"] --> B"
        )

        let streamingClosedFollowedByText = "```mermaid\nflowchart TD\n  A --> B\n```\n\n后续总结中…"
        XCTAssertNil(MermaidDiagramHelper.extractUnclosedTrailingMermaidSource(from: streamingClosedFollowedByText))

        let streamingSwiftOpen = "```swift\nstruct Foo {"
        XCTAssertNil(MermaidDiagramHelper.extractUnclosedTrailingMermaidSource(from: streamingSwiftOpen))
    }
}
