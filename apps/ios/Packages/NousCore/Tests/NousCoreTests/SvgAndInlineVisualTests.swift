import Foundation
import XCTest
@testable import NousCore

final class SvgAndInlineVisualTests: XCTestCase {
    func testSvgCodeBlockAndFileDetection() {
        XCTAssertTrue(SvgDiagramHelper.isSvgCodeBlock(language: "svg", code: "<svg viewBox='0 0 10 10'></svg>"))
        XCTAssertTrue(SvgDiagramHelper.isSvgCodeBlock(language: "SVG", code: "<svg></svg>"))
        XCTAssertTrue(SvgDiagramHelper.isSvgCodeBlock(language: "xml", code: "<svg width=\"120\" height=\"80\"><rect/></svg>"))
        XCTAssertTrue(
            SvgDiagramHelper.isSvgCodeBlock(
                language: "xml",
                code: "<?xml version=\"1.0\"?>\n<!-- note -->\n<svg viewBox=\"0 0 20 20\"></svg>"
            )
        )
        XCTAssertFalse(SvgDiagramHelper.isSvgCodeBlock(language: "xml", code: "<config><port>8787</port></config>"))
        XCTAssertFalse(SvgDiagramHelper.isSvgCodeBlock(language: "swift", code: "<svg></svg>"))

        XCTAssertTrue(SvgDiagramHelper.isSvgFile(mimeType: "image/svg+xml", fileNameOrPath: "logo.svg"))
        XCTAssertTrue(SvgDiagramHelper.isSvgFile(mimeType: "image/svg+xml; charset=utf-8", fileNameOrPath: nil))
        XCTAssertTrue(SvgDiagramHelper.isSvgFile(mimeType: nil, fileNameOrPath: "/workspace/docs/arch.SVG"))
        XCTAssertFalse(SvgDiagramHelper.isSvgFile(mimeType: "image/png", fileNameOrPath: "shot.png"))
    }

    func testSvgSanitizationStripsXssAndExternalRefsWhilePreservingSafeVector() {
        let malicious = """
        <?xml version="1.0"?>
        <svg viewBox="0 0 240 120" onload="alert(1)">
          <defs>
            <linearGradient id="accentGrad"><stop offset="0%" stop-color="#2563eb"/></linearGradient>
          </defs>
          <style>
            @import url("https://evil.example/x.css");
            .card { fill: url(#accentGrad); background: url(https://evil.example/leak.png); width: expression(alert(1)); }
          </style>
          <script>alert('xss')</script>
          <foreignObject width="100" height="100"><div>bad</div></foreignObject>
          <iframe src="https://evil.example"></iframe>
          <use href="https://evil.example/a.svg#x" />
          <use href="#accentGrad" />
          <a href="javascript:alert(1)"><rect class="card" width="120" height="60" onclick="steal()" /></a>
          <text x="12" y="34">安全矢量图 Safe SVG</text>
        </svg>
        """

        let res = SvgDiagramHelper.sanitizeSvgMarkup(malicious)
        XCTAssertTrue(res.ok)
        let svg = res.svg ?? ""
        XCTAssertTrue(svg.contains(#"xmlns="http://www.w3.org/2000/svg""#))
        XCTAssertTrue(svg.contains("安全矢量图 Safe SVG"))
        XCTAssertTrue(svg.contains("url(#accentGrad)"))
        XCTAssertTrue(svg.contains(##"<use href="#accentGrad" />"##))
        XCTAssertEqual(res.width, 240)
        XCTAssertEqual(res.height, 120)

        XCTAssertFalse(svg.localizedCaseInsensitiveContains("<script"))
        XCTAssertFalse(svg.localizedCaseInsensitiveContains("<foreignObject"))
        XCTAssertFalse(svg.localizedCaseInsensitiveContains("<iframe"))
        XCTAssertFalse(svg.localizedCaseInsensitiveContains("onload="))
        XCTAssertFalse(svg.localizedCaseInsensitiveContains("onclick="))
        XCTAssertFalse(svg.localizedCaseInsensitiveContains("javascript:"))
        XCTAssertFalse(svg.localizedCaseInsensitiveContains("@import"))
        XCTAssertFalse(svg.localizedCaseInsensitiveContains("evil.example"))
        XCTAssertFalse(svg.localizedCaseInsensitiveContains("expression("))
        XCTAssertFalse(res.strippedFeatures.isEmpty)

        // Malformed / empty rejected cleanly
        XCTAssertFalse(SvgDiagramHelper.sanitizeSvgMarkup("").ok)
        XCTAssertFalse(SvgDiagramHelper.sanitizeSvgMarkup("<div>not svg</div>").ok)
        XCTAssertFalse(SvgDiagramHelper.sanitizeSvgMarkup("<svg><rect/>").ok)
    }

    func testUnclosedTrailingSvgFenceDetectionForStreaming() {
        let openSvg = "说明：\n\n```svg\n<svg viewBox=\"0 0 100 50\"><rect"
        XCTAssertEqual(
            SvgDiagramHelper.extractUnclosedTrailingSvgSource(from: openSvg),
            "<svg viewBox=\"0 0 100 50\"><rect"
        )
        let closedSvg = "```svg\n<svg viewBox=\"0 0 10 10\"></svg>\n```\n完成"
        XCTAssertNil(SvgDiagramHelper.extractUnclosedTrailingSvgSource(from: closedSvg))
        let openPlainXml = "```xml\n<settings><item/>"
        XCTAssertNil(SvgDiagramHelper.extractUnclosedTrailingSvgSource(from: openPlainXml))
    }

    func testMarkdownBlockParserExtractsInlineVisualBlocksWithStrictCSP() {
        let md = """
        Intro paragraph.

        ```nous-visual Cluster Throughput
        <div class="metric">42 req/s</div>
        ```

        ```html-visual
        <div>Untitled Widget</div>
        ```
        """
        let blocks = MarkdownBlockParser.parse(md)
        XCTAssertEqual(blocks.count, 3)

        if case .inlineVisual(let title1, let html1) = blocks[1].kind {
            XCTAssertEqual(title1, "Cluster Throughput")
            XCTAssertTrue(html1.contains("42 req/s"))
        } else {
            XCTFail("Expected .inlineVisual for nous-visual fence")
        }

        if case .inlineVisual(let title2, let html2) = blocks[2].kind {
            XCTAssertEqual(title2, "Interactive Visual")
            XCTAssertTrue(html2.contains("Untitled Widget"))
        } else {
            XCTFail("Expected .inlineVisual for html-visual fence")
        }

        let attackerHtml = """
        <meta http-equiv="Content-Security-Policy" content="default-src *">
        <base href="https://evil.example/">
        <div>Safe Content</div>
        """
        let doc = SvgDiagramHelper.buildSandboxedInlineVisualHTML(rawHtml: attackerHtml, theme: .dark)
        XCTAssertTrue(doc.contains(SvgDiagramHelper.inlineVisualCSP))
        XCTAssertTrue(doc.contains("Safe Content"))
        XCTAssertFalse(doc.contains("default-src *"))
        XCTAssertFalse(doc.contains("evil.example"))
        XCTAssertTrue(doc.contains("nousVisualResize"))
    }
}
