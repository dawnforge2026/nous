import Foundation

/// Detected Mermaid diagram category for localized badge display & export filenames.
public enum MermaidDiagramKind: String, Sendable, Equatable, CaseIterable {
    case flowchart
    case sequence
    case state
    case classDiagram
    case er
    case gantt
    case pie
    case mindmap
    case gitGraph
    case timeline
    case journey
    case quadrant
    case xychart
    case sankey
    case architecture
    case diagram

    public var englishShortLabel: String {
        switch self {
        case .flowchart: return "Flowchart"
        case .sequence: return "Sequence"
        case .state: return "State"
        case .classDiagram: return "Class"
        case .er: return "ER Diagram"
        case .gantt: return "Gantt"
        case .pie: return "Pie Chart"
        case .mindmap: return "Mindmap"
        case .gitGraph: return "Git Graph"
        case .timeline: return "Timeline"
        case .journey: return "Journey"
        case .quadrant: return "Quadrant"
        case .xychart: return "XY Chart"
        case .sankey: return "Sankey"
        case .architecture: return "Architecture"
        case .diagram: return "Mermaid"
        }
    }

    public var chineseShortLabel: String {
        switch self {
        case .flowchart: return "流程图"
        case .sequence: return "时序图"
        case .state: return "状态图"
        case .classDiagram: return "类图"
        case .er: return "ER 图"
        case .gantt: return "甘特图"
        case .pie: return "饼图"
        case .mindmap: return "思维导图"
        case .gitGraph: return "Git 图"
        case .timeline: return "时间线"
        case .journey: return "旅程图"
        case .quadrant: return "象限图"
        case .xychart: return "XY 图表"
        case .sankey: return "桑基图"
        case .architecture: return "架构图"
        case .diagram: return "图表"
        }
    }

    public var englishBadgeTitle: String {
        self == .diagram ? "Mermaid Diagram" : "Mermaid · \(englishShortLabel)"
    }

    public var chineseBadgeTitle: String {
        self == .diagram ? "Mermaid 图表" : "Mermaid · \(chineseShortLabel)"
    }

    public var fileStem: String {
        switch self {
        case .flowchart: return "mermaid-flowchart"
        case .sequence: return "mermaid-sequence"
        case .state: return "mermaid-state"
        case .classDiagram: return "mermaid-class"
        case .er: return "mermaid-er"
        case .gantt: return "mermaid-gantt"
        case .pie: return "mermaid-pie"
        case .mindmap: return "mermaid-mindmap"
        case .gitGraph: return "mermaid-gitgraph"
        case .timeline: return "mermaid-timeline"
        case .journey: return "mermaid-journey"
        case .quadrant: return "mermaid-quadrant"
        case .xychart: return "mermaid-xychart"
        case .sankey: return "mermaid-sankey"
        case .architecture: return "mermaid-architecture"
        case .diagram: return "mermaid-diagram"
        }
    }
}

public enum MermaidRenderTheme: String, Sendable, Equatable, CaseIterable {
    case light
    case dark
}

public struct MermaidRGB: Sendable, Equatable {
    public let r: UInt8
    public let g: UInt8
    public let b: UInt8

    public init(r: UInt8, g: UInt8, b: UInt8) {
        self.r = r
        self.g = g
        self.b = b
    }
}

/// Pure-Foundation Mermaid helpers shared across `NousCore` and `NousApp`:
/// - Language detection (`mermaid` / `mmd`)
/// - Diagram type classification (skipping YAML frontmatter, directives, comments)
/// - Calm Precision v2 Light & Dark `themeVariables` & strict zero-network HTML host builder
/// - Deterministic cache key normalization and safe JS string literal escaping
public enum MermaidDiagramHelper {
    public static let systemFontStack =
        #"-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Helvetica Neue", sans-serif"#

    public static func isMermaidLanguage(_ language: String) -> Bool {
        let normalized = language.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return normalized == "mermaid" || normalized == "mmd"
    }

    public static func normalizeSource(_ raw: String) -> String {
        let lf = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        var lines = lf.components(separatedBy: "\n")
        while let first = lines.first, first.trimmingCharacters(in: .whitespaces).isEmpty {
            lines.removeFirst()
        }
        while let last = lines.last, last.trimmingCharacters(in: .whitespaces).isEmpty {
            lines.removeLast()
        }
        return lines.joined(separator: "\n")
    }

    public static func detectDiagramKind(from source: String) -> MermaidDiagramKind {
        let firstLine = extractFirstDiagramLine(from: source)
        guard !firstLine.isEmpty else { return .diagram }

        let separators = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ":(;{"))
        let token = firstLine.components(separatedBy: separators).first?.lowercased() ?? ""

        switch token {
        case "flowchart", "graph", "flowchart-v2", "flowchart-elk":
            return .flowchart
        case "sequencediagram":
            return .sequence
        case "statediagram", "statediagram-v2":
            return .state
        case "classdiagram", "classdiagram-v2":
            return .classDiagram
        case "erdiagram":
            return .er
        case "gantt":
            return .gantt
        case "pie":
            return .pie
        case "mindmap":
            return .mindmap
        case "gitgraph":
            return .gitGraph
        case "timeline":
            return .timeline
        case "journey":
            return .journey
        case "quadrantchart":
            return .quadrant
        case "xychart", "xychart-beta":
            return .xychart
        case "sankey", "sankey-beta":
            return .sankey
        case "architecture", "architecture-beta", "block", "block-beta":
            return .architecture
        default:
            if token.hasPrefix("c4") {
                return .architecture
            }
            return .diagram
        }
    }

    private static func extractFirstDiagramLine(from source: String) -> String {
        let lines = normalizeSource(source).components(separatedBy: "\n")
        var idx = 0

        // Skip leading YAML frontmatter (`--- ... ---`)
        if idx < lines.count, lines[idx].trimmingCharacters(in: .whitespaces) == "---" {
            idx += 1
            while idx < lines.count, lines[idx].trimmingCharacters(in: .whitespaces) != "---" {
                idx += 1
            }
            if idx < lines.count, lines[idx].trimmingCharacters(in: .whitespaces) == "---" {
                idx += 1
            }
        }

        var inDirectiveBlock = false
        while idx < lines.count {
            let trimmed = lines[idx].trimmingCharacters(in: .whitespaces)
            idx += 1
            if trimmed.isEmpty { continue }
            if inDirectiveBlock {
                if trimmed.contains("}%%") {
                    inDirectiveBlock = false
                }
                continue
            }
            if trimmed.hasPrefix("%%{") {
                if !trimmed.contains("}%%") {
                    inDirectiveBlock = true
                }
                continue
            }
            if trimmed.hasPrefix("%%") { continue }
            return trimmed
        }
        return ""
    }

    /// Detects whether raw streaming Markdown currently ends inside an unclosed `mermaid` / `mmd` fence.
    /// Returns the normalized partial source when unclosed, or `nil` when all Mermaid fences are closed.
    public static func extractUnclosedTrailingMermaidSource(from rawMarkdown: String) -> String? {
        guard !rawMarkdown.isEmpty else { return nil }
        let lines = rawMarkdown
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .components(separatedBy: "\n")

        var openFenceChar: Character? = nil
        var openFenceLen = 0
        var openLang = ""
        var blockLines: [String] = []

        for line in lines {
            let trimmedStart = dropUpToThreeLeadingSpaces(line)
            if let fenceChar = openFenceChar {
                if isClosingFence(trimmedStart, char: fenceChar, minLength: openFenceLen) {
                    openFenceChar = nil
                    openFenceLen = 0
                    openLang = ""
                    blockLines = []
                } else {
                    blockLines.append(line)
                }
            } else if let opening = parseOpeningFence(trimmedStart) {
                openFenceChar = opening.char
                openFenceLen = opening.length
                openLang = opening.language
                blockLines = []
            }
        }

        if openFenceChar != nil && isMermaidLanguage(openLang) {
            return normalizeSource(blockLines.joined(separator: "\n"))
        }
        return nil
    }

    private static func dropUpToThreeLeadingSpaces(_ line: String) -> String {
        var idx = line.startIndex
        var dropped = 0
        while idx < line.endIndex && dropped < 3 && (line[idx] == " " || line[idx] == "\t") {
            idx = line.index(after: idx)
            dropped += 1
        }
        return String(line[idx...])
    }

    private static func parseOpeningFence(_ line: String) -> (char: Character, length: Int, language: String)? {
        guard let first = line.first, first == "`" || first == "~" else { return nil }
        var count = 0
        var idx = line.startIndex
        while idx < line.endIndex && line[idx] == first {
            count += 1
            idx = line.index(after: idx)
        }
        guard count >= 3 else { return nil }
        let rest = String(line[idx...]).trimmingCharacters(in: .whitespaces)
        if first == "`" && rest.contains("`") { return nil }
        let lang = rest.components(separatedBy: .whitespaces).first ?? ""
        return (first, count, lang)
    }

    private static func isClosingFence(_ line: String, char: Character, minLength: Int) -> Bool {
        var count = 0
        var idx = line.startIndex
        while idx < line.endIndex && line[idx] == char {
            count += 1
            idx = line.index(after: idx)
        }
        guard count >= minLength else { return false }
        return line[idx...].trimmingCharacters(in: .whitespaces).isEmpty
    }

    /// Quantizes layout widths into 60pt buckets clamped to `[320, 1200]` for efficient cache reuse.
    public static func widthBucket(for width: Double) -> Int {
        guard width.isFinite && width > 0 else { return 360 }
        let clamped = max(320.0, min(1200.0, width))
        let rounded = Int((clamped / 60.0).rounded()) * 60
        return max(320, min(1200, rounded))
    }

    public static func cacheKey(
        source: String,
        theme: MermaidRenderTheme,
        widthBucket: Int
    ) -> String {
        let normalized = normalizeSource(source)
        return "\(theme.rawValue)\u{0}\(widthBucket)\u{0}\(normalized)"
    }

    /// Produces a safe JavaScript double-quoted string literal escaping control chars, quotes,
    /// line/paragraph separators (`\u2028`/`\u2029`), and `<`/`>` to prevent script breakout.
    public static func escapeForJavaScriptStringLiteral(_ input: String) -> String {
        var out = "\""
        out.reserveCapacity(input.count + 16)
        for scalar in input.unicodeScalars {
            switch scalar.value {
            case 0x5C: out.append("\\\\") // \
            case 0x22: out.append("\\\"") // "
            case 0x27: out.append("\\'")  // '
            case 0x0A: out.append("\\n")  // \n
            case 0x0D: out.append("\\r")  // \r
            case 0x09: out.append("\\t")  // \t
            case 0x3C: out.append("\\u003C") // <
            case 0x3E: out.append("\\u003E") // >
            case 0x2028: out.append("\\u2028")
            case 0x2029: out.append("\\u2029")
            default:
                if scalar.value < 0x20 {
                    out.append(String(format: "\\u%04X", scalar.value))
                } else {
                    out.unicodeScalars.append(scalar)
                }
            }
        }
        out.append("\"")
        return out
    }

    /// Calm Precision v2 palette matching `NousTheme` (Light Warm Neutral & Dark Obsidian Neutral).
    public static func themeVariables(for theme: MermaidRenderTheme) -> [String: String] {
        switch theme {
        case .dark:
            return [
                "fontFamily": systemFontStack,
                "fontSize": "14px",
                "background": "#131519",
                "mainBkg": "#1C2028",
                "primaryColor": "#1C2028",
                "primaryTextColor": "#F3F4F6",
                "primaryBorderColor": "#3A4252",
                "nodeBkg": "#1C2028",
                "nodeBorder": "#3A4252",
                "nodeTextColor": "#F3F4F6",
                "secondaryColor": "#181D27",
                "secondaryTextColor": "#E5E7EB",
                "secondaryBorderColor": "#374151",
                "tertiaryColor": "#1F2430",
                "tertiaryTextColor": "#F3F4F6",
                "tertiaryBorderColor": "#4B5563",
                "clusterBkg": "#161920",
                "clusterBorder": "#323948",
                "defaultLinkColor": "#8B98AD",
                "lineColor": "#8B98AD",
                "arrowheadColor": "#93A3BA",
                "textColor": "#F3F4F6",
                "titleColor": "#F3F4F6",
                "edgeLabelBackground": "#181A20",
                "flowchartEdgeLabelBackground": "#181A20",
                "flowchartEdgeLabelColor": "#E5E7EB",
                "actorBkg": "#1C2028",
                "actorBorder": "#4B5563",
                "actorTextColor": "#F3F4F6",
                "actorLineColor": "#4B5563",
                "signalColor": "#93A3BA",
                "signalTextColor": "#F3F4F6",
                "labelBoxBkgColor": "#181A20",
                "labelBoxBorderColor": "#3A4252",
                "labelTextColor": "#E5E7EB",
                "loopTextColor": "#E5E7EB",
                "activationBkgColor": "#1E293B",
                "activationBorderColor": "#60A5FA",
                "noteBkgColor": "#1E2536",
                "noteBorderColor": "#3B82F6",
                "noteTextColor": "#E5E7EB",
                "sectionBkgColor": "#181A20",
                "altSectionBkgColor": "#1C1F26",
                "gridColor": "#2D3340",
                "todayLineColor": "#60A5FA",
                "taskBkgColor": "#2563EB",
                "taskBorderColor": "#60A5FA",
                "taskTextColor": "#F8FAFC",
                "activeTaskBkgColor": "#1D4ED8",
                "doneTaskBkgColor": "#0F766E",
                "critBkgColor": "#B91C1C",
                "pie1": "#60A5FA",
                "pie2": "#2DD4BF",
                "pie3": "#A78BFA",
                "pie4": "#F59E0B",
                "pie5": "#F87171",
                "pie6": "#38BDF8",
                "pieTitleTextColor": "#F3F4F6",
                "pieSectionTextColor": "#0E0F12",
                "pieLegendTextColor": "#E5E7EB",
                "pieStrokeColor": "#181A20",
                "strokeWidth": "1.25px",
            ]

        case .light:
            return [
                "fontFamily": systemFontStack,
                "fontSize": "14px",
                "background": "#FFFFFF",
                "mainBkg": "#F7F7F8",
                "primaryColor": "#F7F7F8",
                "primaryTextColor": "#111827",
                "primaryBorderColor": "#CBD5E1",
                "nodeBkg": "#F7F7F8",
                "nodeBorder": "#CBD5E1",
                "nodeTextColor": "#111827",
                "secondaryColor": "#EFF6FF",
                "secondaryTextColor": "#1E3A8A",
                "secondaryBorderColor": "#93C5FD",
                "tertiaryColor": "#F3F4F6",
                "tertiaryTextColor": "#111827",
                "tertiaryBorderColor": "#D1D5DB",
                "clusterBkg": "#FAFAFA",
                "clusterBorder": "#D4D4D8",
                "defaultLinkColor": "#64748B",
                "lineColor": "#64748B",
                "arrowheadColor": "#475569",
                "textColor": "#111827",
                "titleColor": "#111827",
                "edgeLabelBackground": "#FFFFFF",
                "flowchartEdgeLabelBackground": "#FFFFFF",
                "flowchartEdgeLabelColor": "#334155",
                "actorBkg": "#F7F7F8",
                "actorBorder": "#CBD5E1",
                "actorTextColor": "#111827",
                "actorLineColor": "#CBD5E1",
                "signalColor": "#475569",
                "signalTextColor": "#111827",
                "labelBoxBkgColor": "#FFFFFF",
                "labelBoxBorderColor": "#CBD5E1",
                "labelTextColor": "#334155",
                "loopTextColor": "#334155",
                "activationBkgColor": "#DBEAFE",
                "activationBorderColor": "#2563EB",
                "noteBkgColor": "#EFF6FF",
                "noteBorderColor": "#93C5FD",
                "noteTextColor": "#1E3A8A",
                "sectionBkgColor": "#F7F7F8",
                "altSectionBkgColor": "#FFFFFF",
                "gridColor": "#E4E4E7",
                "todayLineColor": "#2563EB",
                "taskBkgColor": "#2563EB",
                "taskBorderColor": "#1D4ED8",
                "taskTextColor": "#FFFFFF",
                "activeTaskBkgColor": "#1D4ED8",
                "doneTaskBkgColor": "#0F766E",
                "critBkgColor": "#B91C1C",
                "pie1": "#2563EB",
                "pie2": "#0F766E",
                "pie3": "#7C3AED",
                "pie4": "#D97706",
                "pie5": "#DC2626",
                "pie6": "#0284C7",
                "pieTitleTextColor": "#111827",
                "pieSectionTextColor": "#FFFFFF",
                "pieLegendTextColor": "#334155",
                "pieStrokeColor": "#FFFFFF",
                "strokeWidth": "1.25px",
            ]
        }
    }

    public static func buildInitializeConfigJSON(theme: MermaidRenderTheme) -> String {
        var vars: [String: Any] = themeVariables(for: theme)
        vars["darkMode"] = (theme == .dark)

        let payload: [String: Any] = [
            "startOnLoad": false,
            "securityLevel": "strict",
            "theme": "base",
            "fontFamily": systemFontStack,
            "suppressErrorRendering": true,
            "themeVariables": vars,
            "flowchart": [
                "htmlLabels": false,
                "useMaxWidth": true,
                "curve": "basis",
                "padding": 14,
            ] as [String: Any],
            "sequence": [
                "useMaxWidth": true,
                "wrap": true,
                "actorMargin": 44,
                "messageMargin": 36,
            ] as [String: Any],
            "state": ["useMaxWidth": true],
            "er": ["useMaxWidth": true],
            "gantt": ["useMaxWidth": true],
        ]

        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]),
              let str = String(data: data, encoding: .utf8) else {
            return #"{"startOnLoad":false,"securityLevel":"strict","theme":"base","suppressErrorRendering":true}"#
        }
        return str
    }

    public static func surfaceBackgroundHex(for theme: MermaidRenderTheme) -> String {
        theme == .dark ? "#131519" : "#FFFFFF"
    }

    public static func surfaceBackgroundRGB(for theme: MermaidRenderTheme) -> MermaidRGB {
        theme == .dark ? MermaidRGB(r: 0x13, g: 0x15, b: 0x19) : MermaidRGB(r: 0xFF, g: 0xFF, b: 0xFF)
    }

    /// Verifies that an RGBA8888 bitmap contains real visible diagram pixels distinct from
    /// transparency and the uniform surface background color. Prevents caching blank or
    /// failed offscreen snapshots on real iOS devices and Simulator.
    public static func isRenderedBitmapNonBlank(
        rgbaBytes: Data,
        width: Int,
        height: Int,
        background: MermaidRGB,
        minDistinctPixels: Int = 4,
        colorDeltaThreshold: Int = 18
    ) -> Bool {
        guard width > 0, height > 0 else { return false }
        let expectedBytes = width * height * 4
        guard rgbaBytes.count >= expectedBytes else { return false }

        let stepX = max(1, width / 24)
        let stepY = max(1, height / 24)
        let bgR = Int(background.r)
        let bgG = Int(background.g)
        let bgB = Int(background.b)

        return rgbaBytes.withUnsafeBytes { rawBuffer -> Bool in
            guard let ptr = rawBuffer.baseAddress?.assumingMemoryBound(to: UInt8.self) else {
                return false
            }
            var distinctCount = 0
            var y = 0
            while y < height {
                var x = 0
                while x < width {
                    let offset = (y * width + x) * 4
                    let alpha = Int(ptr[offset + 3])
                    if alpha > 16 {
                        let r = Int(ptr[offset])
                        let g = Int(ptr[offset + 1])
                        let b = Int(ptr[offset + 2])
                        let delta = abs(r - bgR) + abs(g - bgG) + abs(b - bgB)
                        if delta >= colorDeltaThreshold {
                            distinctCount += 1
                            if distinctCount >= minDistinctPixels {
                                return true
                            }
                        }
                    }
                    x += stepX
                }
                y += stepY
            }
            return false
        }
    }

    /// Builds the zero-network offline HTML host document loaded into the offscreen `WKWebView`.
    /// Exposes:
    /// - `window.__nousRenderMermaid(renderId, source, configJson, bgHex, minTargetWidth, pixelScale)`
    ///   which renders SVG with `htmlLabels: false`, attempts zero-network SVG-to-Canvas Retina PNG
    ///   export (verified non-blank) as the primary crisp path, and falls back cleanly to Swift's
    ///   attached-window `WKWebView.takeSnapshot` whenever `<foreignObject>` or canvas export fails.
    /// - `window.__nousWaitForPaint()` for deterministic 2-RAF compositor settle before snapshots.
    public static func buildRenderHostHTML(mermaidScriptSrc: String = "mermaid.min.js") -> String {
        """
        <!doctype html>
        <html lang="en">
        <head>
          <meta charset="utf-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0" />
          <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src 'self' data:; connect-src 'none';" />
          <style>
            * { box-sizing: border-box; }
            html, body {
              margin: 0;
              padding: 0;
              background: #FFFFFF;
              font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Helvetica Neue", sans-serif;
              -webkit-font-smoothing: antialiased;
              overflow: hidden;
            }
            #stage {
              display: inline-block;
              padding: 16px;
              line-height: 0;
            }
            #stage svg {
              display: block;
              max-width: none !important;
            }
          </style>
          <script src="\(mermaidScriptSrc)"></script>
        </head>
        <body>
          <div id="stage"></div>
          <script>
            window.__nousWaitForPaint = function() {
              return new Promise(function(resolve) {
                requestAnimationFrame(function() {
                  requestAnimationFrame(function() { resolve(true); });
                });
              });
            };

            function __nousDrawCheckerboard(ctx, width, height, isDark) {
              var tile = 16;
              ctx.fillStyle = isDark ? "#1A1D24" : "#F3F4F6";
              ctx.fillRect(0, 0, width, height);
              ctx.fillStyle = isDark ? "rgba(255,255,255,0.08)" : "rgba(15,23,42,0.08)";
              for (var y = 0; y < height; y += tile) {
                for (var x = 0; x < width; x += tile) {
                  if (((x / tile) + (y / tile)) % 2 === 1) {
                    ctx.fillRect(x, y, tile, tile);
                  }
                }
              }
            }

            function __nousExportSvgToPng(svg, renderW, renderH, bgHex, pixelScale, isCheckerboard, isDark) {
              return new Promise(function(resolve) {
                try {
                  if (!svg || svg.querySelector("foreignObject")) {
                    resolve(null);
                    return;
                  }
                  var pad = 16;
                  var totalW = renderW + pad * 2;
                  var totalH = renderH + pad * 2;
                  var dpr = Math.min(3, Math.max(2, Number(pixelScale) || 2));
                  var maxEdge = 2800;
                  if (totalW * dpr > maxEdge || totalH * dpr > maxEdge) {
                    dpr = Math.max(1, Math.min(maxEdge / totalW, maxEdge / totalH));
                  }

                  var clone = svg.cloneNode(true);
                  if (!clone.getAttribute("xmlns")) {
                    clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
                  }
                  clone.setAttribute("width", String(renderW));
                  clone.setAttribute("height", String(renderH));
                  var xml = new XMLSerializer().serializeToString(clone);
                  var utf8Bytes = new TextEncoder().encode(xml);
                  var bin = "";
                  for (var i = 0; i < utf8Bytes.length; i++) {
                    bin += String.fromCharCode(utf8Bytes[i]);
                  }
                  var dataUrl = "data:image/svg+xml;base64," + btoa(bin);

                  var img = new Image();
                  img.onload = function() {
                    try {
                      var canvas = document.createElement("canvas");
                      canvas.width = Math.ceil(totalW * dpr);
                      canvas.height = Math.ceil(totalH * dpr);
                      var ctx = canvas.getContext("2d");
                      if (!ctx) {
                        resolve(null);
                        return;
                      }
                      if (isCheckerboard) {
                        __nousDrawCheckerboard(ctx, canvas.width, canvas.height, !!isDark);
                      } else {
                        ctx.fillStyle = bgHex;
                        ctx.fillRect(0, 0, canvas.width, canvas.height);
                      }
                      ctx.drawImage(img, pad * dpr, pad * dpr, renderW * dpr, renderH * dpr);
                      var pngUrl = canvas.toDataURL("image/png");
                      var prefix = "data:image/png;base64,";
                      if (pngUrl && pngUrl.indexOf(prefix) === 0 && pngUrl.length > prefix.length + 32) {
                        resolve({ pngBase64: pngUrl.slice(prefix.length), scale: dpr });
                      } else {
                        resolve(null);
                      }
                    } catch (_e) {
                      resolve(null);
                    }
                  };
                  img.onerror = function() { resolve(null); };
                  img.src = dataUrl;
                } catch (_e) {
                  resolve(null);
                }
              });
            }

            window.__nousRenderSvg = async function(svgMarkup, bgHex, isCheckerboard, isDark, minTargetWidth, pixelScale) {
              try {
                document.documentElement.style.background = bgHex;
                document.body.style.background = bgHex;
                var stage = document.getElementById("stage");
                stage.style.background = bgHex;
                stage.innerHTML = svgMarkup;

                var svg = stage.querySelector("svg");
                if (!svg) {
                  return { ok: false, error: "Invalid SVG element" };
                }

                var naturalW = 0;
                var naturalH = 0;
                var vb = svg.getAttribute("viewBox");
                if (vb) {
                  var parts = vb.trim().split(/[\\s,]+/).map(Number);
                  if (parts.length === 4 && Number.isFinite(parts[2]) && Number.isFinite(parts[3]) && parts[2] > 0 && parts[3] > 0) {
                    naturalW = parts[2];
                    naturalH = parts[3];
                  }
                }
                if (!(naturalW > 0 && naturalH > 0)) {
                  var attrW = parseFloat(svg.getAttribute("width") || "0");
                  var attrH = parseFloat(svg.getAttribute("height") || "0");
                  if (attrW > 0 && attrH > 0) {
                    naturalW = attrW;
                    naturalH = attrH;
                  } else {
                    var rect = svg.getBoundingClientRect();
                    naturalW = Math.max(rect.width || 320, 120);
                    naturalH = Math.max(rect.height || 180, 80);
                  }
                }

                var maxDim = 1800;
                var renderW = naturalW;
                var renderH = naturalH;
                if (minTargetWidth > 0 && renderW < minTargetWidth && renderW > 0) {
                  var boost = Math.min(2.0, minTargetWidth / renderW);
                  renderW = renderW * boost;
                  renderH = renderH * boost;
                }
                if (renderW > maxDim || renderH > maxDim) {
                  var down = Math.min(maxDim / renderW, maxDim / renderH);
                  renderW = renderW * down;
                  renderH = renderH * down;
                }

                renderW = Math.ceil(renderW);
                renderH = Math.ceil(renderH);
                svg.style.maxWidth = "none";
                svg.setAttribute("width", String(renderW));
                svg.setAttribute("height", String(renderH));

                var totalW = renderW + 32;
                var totalH = renderH + 32;
                var canvasExport = await __nousExportSvgToPng(svg, renderW, renderH, bgHex, pixelScale, !!isCheckerboard, !!isDark);
                return {
                  ok: true,
                  width: totalW,
                  height: totalH,
                  pngBase64: canvasExport ? canvasExport.pngBase64 : null,
                  scale: canvasExport ? canvasExport.scale : (Number(pixelScale) || 2)
                };
              } catch (err) {
                var msg = (err && err.message) ? String(err.message) : String(err || "SVG render error");
                return { ok: false, error: msg.slice(0, 400) };
              }
            };

            window.__nousRenderMermaid = async function(renderId, source, configJson, bgHex, minTargetWidth, pixelScale) {
              try {
                if (!window.mermaid) {
                  return { ok: false, error: "Mermaid runtime unavailable" };
                }
                var cfg = JSON.parse(configJson);
                document.documentElement.style.background = bgHex;
                document.body.style.background = bgHex;
                var stage = document.getElementById("stage");
                stage.style.background = bgHex;
                stage.innerHTML = "";

                window.mermaid.initialize(cfg);
                var result = await window.mermaid.render(renderId, source);
                stage.innerHTML = result.svg;

                var svg = stage.querySelector("svg");
                if (!svg) {
                  return { ok: false, error: "Mermaid did not produce an SVG element" };
                }

                var naturalW = 0;
                var naturalH = 0;
                var vb = svg.getAttribute("viewBox");
                if (vb) {
                  var parts = vb.trim().split(/[\\s,]+/).map(Number);
                  if (parts.length === 4 && Number.isFinite(parts[2]) && Number.isFinite(parts[3]) && parts[2] > 0 && parts[3] > 0) {
                    naturalW = parts[2];
                    naturalH = parts[3];
                  }
                }
                if (!(naturalW > 0 && naturalH > 0)) {
                  var rect = svg.getBoundingClientRect();
                  naturalW = Math.max(rect.width || 320, 120);
                  naturalH = Math.max(rect.height || 180, 80);
                }

                var maxDim = 1800;
                var renderW = naturalW;
                var renderH = naturalH;
                if (minTargetWidth > 0 && renderW < minTargetWidth && renderW > 0) {
                  var boost = Math.min(1.35, minTargetWidth / renderW);
                  renderW = renderW * boost;
                  renderH = renderH * boost;
                }
                if (renderW > maxDim || renderH > maxDim) {
                  var down = Math.min(maxDim / renderW, maxDim / renderH);
                  renderW = renderW * down;
                  renderH = renderH * down;
                }

                renderW = Math.ceil(renderW);
                renderH = Math.ceil(renderH);
                svg.style.maxWidth = "none";
                svg.setAttribute("width", String(renderW));
                svg.setAttribute("height", String(renderH));

                var totalW = renderW + 32;
                var totalH = renderH + 32;

                var canvasExport = await __nousExportSvgToPng(svg, renderW, renderH, bgHex, pixelScale);
                return {
                  ok: true,
                  width: totalW,
                  height: totalH,
                  pngBase64: canvasExport ? canvasExport.pngBase64 : null,
                  scale: canvasExport ? canvasExport.scale : (Number(pixelScale) || 2)
                };
              } catch (err) {
                var stray = document.getElementById(renderId);
                if (stray && stray.parentNode === document.body) { stray.remove(); }
                var strayD = document.getElementById("d" + renderId);
                if (strayD && strayD.parentNode === document.body) { strayD.remove(); }
                var msg = (err && err.message) ? String(err.message) : String(err || "Mermaid syntax error");
                return { ok: false, error: msg.slice(0, 400) };
              }
            };
          </script>
        </body>
        </html>
        """
    }
}
