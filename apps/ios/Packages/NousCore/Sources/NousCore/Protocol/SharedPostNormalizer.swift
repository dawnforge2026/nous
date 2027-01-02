import Foundation

// MARK: - Platform Detection & Normalized Shared Post

public enum SharedPostPlatform: String, Codable, Sendable, CaseIterable, Equatable, Hashable {
    case x
    case xiaohongshu
    case bilibili
    case wechat
    case youtube
    case reddit
    case github
    case hackerNews = "hn"
    case arxiv
    case web

    public var displayName: String {
        switch self {
        case .x: return "X"
        case .xiaohongshu: return "Xiaohongshu"
        case .bilibili: return "Bilibili"
        case .wechat: return "WeChat"
        case .youtube: return "YouTube"
        case .reddit: return "Reddit"
        case .github: return "GitHub"
        case .hackerNews: return "HN"
        case .arxiv: return "ArXiv"
        case .web: return "Web"
        }
    }

    public var displayNameZh: String {
        switch self {
        case .x: return "X"
        case .xiaohongshu: return "小红书"
        case .bilibili: return "B站"
        case .wechat: return "微信"
        case .youtube: return "YouTube"
        case .reddit: return "Reddit"
        case .github: return "GitHub"
        case .hackerNews: return "HN"
        case .arxiv: return "ArXiv"
        case .web: return "网页"
        }
    }

    public func badgeLabel(isChinese: Bool) -> String {
        isChinese ? displayNameZh : displayName
    }

    public var sfSymbolName: String {
        switch self {
        case .x: return "bubble.left.and.text.bubble.right"
        case .xiaohongshu: return "book.closed.fill"
        case .bilibili: return "play.rectangle.fill"
        case .wechat: return "message.fill"
        case .youtube: return "play.tv.fill"
        case .reddit: return "text.bubble.fill"
        case .github: return "chevron.left.forwardslash.chevron.right"
        case .hackerNews: return "newspaper.fill"
        case .arxiv: return "doc.text.magnifyingglass"
        case .web: return "globe"
        }
    }
}

public struct NormalizedSharedPost: Sendable, Equatable {
    public let platform: SharedPostPlatform
    public let canonicalURL: String?
    public let title: String
    public let snippet: String?
    public let userNote: String?
    public let rawInputText: String?

    public init(
        platform: SharedPostPlatform,
        canonicalURL: String? = nil,
        title: String,
        snippet: String? = nil,
        userNote: String? = nil,
        rawInputText: String? = nil
    ) {
        self.platform = platform
        self.canonicalURL = canonicalURL
        self.title = title
        self.snippet = snippet
        self.userNote = userNote
        self.rawInputText = rawInputText
    }

    public var isEmpty: Bool {
        let hasUrl = canonicalURL?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
        let hasTitle = !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let hasSnippet = snippet?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
        let hasNote = userNote?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
        return !hasUrl && !hasTitle && !hasSnippet && !hasNote
    }

    /// Bounded `[Platform] <title>` session title (<= 64 chars) suitable for isolated capture sessions.
    public var sessionTitle: String {
        SharedPostNormalizer.formatSessionTitle(platform: platform, title: title)
    }
}

// MARK: - Deterministic Dirty-Link & Copy-Paste Post Normalizer

public enum SharedPostNormalizer {
    private static let globalTrackingQueryKeys: Set<String> = [
        "spm_id_from",
        "vd_source",
        "share_token",
        "share_source",
        "share_medium",
        "share_plat",
        "share_session_id",
        "share_tag",
        "share_times",
        "share_from",
        "share_id",
        "share_from_user_hidden",
        "sharer_shareinfo",
        "sharer_shareinfo_first",
        "fbclid",
        "gclid",
        "yclid",
        "mc_cid",
        "mc_eid",
        "igshid",
        "igsh",
        "ref_src",
        "ref_url",
        "rdt_cid",
        "xhsshare",
        "appuid",
        "app_uid",
        "apptime",
        "author_share",
        "shareredid",
        "bbid",
        "buvid",
        "from_spmid",
        "is_story_h5",
        "plat_id",
        "unique_k",
        "up_id",
        "mpshare",
        "srcid",
        "poc_token",
        "chksm",
    ]

    private static let xhsPreservedKeys: Set<String> = [
        "xsec_token",
        "xsec_source",
    ]

    private static let xTrackingQueryKeys: Set<String> = [
        "s",
        "t",
        "cxt",
    ]

    private static let youtubeTrackingQueryKeys: Set<String> = [
        "si",
        "feature",
        "pp",
    ]

    private static let bilibiliTrackingQueryKeys: Set<String> = [
        "ts",
        "timestamp",
        "mid",
    ]

    private static let wechatTrackingQueryKeys: Set<String> = [
        "scene",
        "subscene",
        "clicktime",
        "enterid",
        "ascene",
        "devicetype",
        "version",
        "nettype",
        "abtest_cookie",
        "lang",
        "exportkey",
        "pass_ticket",
        "wx_header",
    ]

    private static let trailingURLPunctuation = CharacterSet(
        charactersIn: ".,!?;:)]}>\"'，。！？；：）】》」』、…"
    )

    /// Normalizes a raw URL, mixed share-copy text, and optional user note into a clean post model.
    public static func normalize(
        rawURL: String? = nil,
        rawText: String? = nil,
        userNote: String? = nil
    ) -> NormalizedSharedPost {
        let trimmedNote = cleanOptional(userNote)
        let trimmedRawText = cleanOptional(rawText)
        let extracted = extractFirstURL(rawURL: rawURL, rawText: trimmedRawText)

        let platform: SharedPostPlatform
        let canonicalURL: String?
        if let extracted {
            platform = detectPlatform(from: extracted.urlString)
            canonicalURL = cleanURL(extracted.urlString, platform: platform)
        } else {
            platform = detectPlatformHint(fromText: trimmedRawText)
            canonicalURL = nil
        }

        let cleanedBody = stripBoilerplate(
            from: trimmedRawText,
            extractedRawToken: extracted?.rawMatch,
            platform: platform
        )
        let (derivedTitle, derivedSnippet) = extractTitleAndSnippet(
            fromCleanedText: cleanedBody,
            canonicalURL: canonicalURL,
            platform: platform
        )

        return NormalizedSharedPost(
            platform: platform,
            canonicalURL: canonicalURL,
            title: derivedTitle,
            snippet: derivedSnippet,
            userNote: trimmedNote,
            rawInputText: trimmedRawText
        )
    }

    // MARK: - Platform Detection

    public static func detectPlatform(from urlString: String) -> SharedPostPlatform {
        guard let components = URLComponents(string: urlString),
              let host = components.host?.lowercased(), !host.isEmpty else {
            return .web
        }
        return detectPlatform(host: host)
    }

    private static func detectPlatform(host: String) -> SharedPostPlatform {
        let h = host.lowercased()
        if h == "x.com" || h.hasSuffix(".x.com") || h == "twitter.com" || h.hasSuffix(".twitter.com") || h == "t.co" {
            return .x
        }
        if h == "xiaohongshu.com" || h.hasSuffix(".xiaohongshu.com") || h == "xhslink.com" || h.hasSuffix(".xhslink.com") {
            return .xiaohongshu
        }
        if h == "bilibili.com" || h.hasSuffix(".bilibili.com") || h == "b23.tv" || h.hasSuffix(".b23.tv") {
            return .bilibili
        }
        if h == "mp.weixin.qq.com" || h == "weixin.qq.com" || h.hasSuffix(".weixin.qq.com") {
            return .wechat
        }
        if h == "youtube.com" || h.hasSuffix(".youtube.com") || h == "youtu.be" {
            return .youtube
        }
        if h == "reddit.com" || h.hasSuffix(".reddit.com") || h == "redd.it" {
            return .reddit
        }
        if h == "github.com" || h.hasSuffix(".github.com") {
            return .github
        }
        if h == "news.ycombinator.com" {
            return .hackerNews
        }
        if h == "arxiv.org" || h.hasSuffix(".arxiv.org") {
            return .arxiv
        }
        return .web
    }

    private static func detectPlatformHint(fromText text: String?) -> SharedPostPlatform {
        guard let text, !text.isEmpty else { return .web }
        if text.contains("小红书") || text.localizedCaseInsensitiveContains("xiaohongshu") {
            return .xiaohongshu
        }
        if text.contains("哔哩哔哩") || text.localizedCaseInsensitiveContains("bilibili") {
            return .bilibili
        }
        return .web
    }

    // MARK: - URL Extraction & Tracking Parameter Stripping

    private struct ExtractedURLMatch {
        let rawMatch: String
        let urlString: String
    }

    private static func extractFirstURL(rawURL: String?, rawText: String?) -> ExtractedURLMatch? {
        if let rawURL = cleanOptional(rawURL),
           let validated = normalizeExtractedToken(rawURL) {
            return ExtractedURLMatch(rawMatch: rawURL, urlString: validated)
        }
        guard let rawText, !rawText.isEmpty else { return nil }

        // Match full http(s) URLs first.
        let pattern = #"https?://[^\s<>\"'，。！？；：）】》」』]+"#
        if let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) {
            let range = NSRange(rawText.startIndex..., in: rawText)
            for match in regex.matches(in: rawText, options: [], range: range) {
                guard let swiftRange = Range(match.range, in: rawText) else { continue }
                let token = String(rawText[swiftRange])
                if let validated = normalizeExtractedToken(token) {
                    return ExtractedURLMatch(rawMatch: token, urlString: validated)
                }
            }
        }

        // Fallback: schemeless known short-link domains (e.g. `xhslink.com/a/abc`, `b23.tv/xyz`).
        let shortlinkPattern = #"(?:xhslink\.com|b23\.tv|youtu\.be|mp\.weixin\.qq\.com|x\.com|github\.com|arxiv\.org)/[^\s<>\"'，。！？；：）】》」』]+"#
        if let regex = try? NSRegularExpression(pattern: shortlinkPattern, options: [.caseInsensitive]) {
            let range = NSRange(rawText.startIndex..., in: rawText)
            if let match = regex.firstMatch(in: rawText, options: [], range: range),
               let swiftRange = Range(match.range, in: rawText) {
                let token = String(rawText[swiftRange])
                if let validated = normalizeExtractedToken("https://" + token) {
                    return ExtractedURLMatch(rawMatch: token, urlString: validated)
                }
            }
        }

        return nil
    }

    private static func normalizeExtractedToken(_ raw: String) -> String? {
        var trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while let lastScalar = trimmed.unicodeScalars.last, trailingURLPunctuation.contains(lastScalar) {
            // Keep balanced closing parens in Wikipedia/Markdown links (e.g., `...(Swift)`).
            if lastScalar == ")" {
                let opens = trimmed.filter { $0 == "(" }.count
                let closes = trimmed.filter { $0 == ")" }.count
                if closes <= opens { break }
            }
            trimmed.removeLast()
        }
        guard !trimmed.isEmpty,
              let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              (scheme == "http" || scheme == "https"),
              let host = components.host,
              !host.isEmpty,
              host.contains(".") else {
            return nil
        }
        return trimmed
    }

    public static func cleanURL(_ urlString: String, platform: SharedPostPlatform? = nil) -> String {
        guard var components = URLComponents(string: urlString),
              let scheme = components.scheme?.lowercased(),
              (scheme == "http" || scheme == "https"),
              let host = components.host, !host.isEmpty else {
            return urlString
        }

        let resolvedPlatform = platform ?? detectPlatform(host: host)

        // Use `percentEncodedQueryItems` to preserve exact percent-encoding of sensitive functional
        // tokens such as Xiaohongshu's `xsec_token` (which often contains `+`, `/`, `=`).
        if let items = components.percentEncodedQueryItems {
            let filtered = items.filter { item in
                let key = item.name.lowercased()
                if resolvedPlatform == .xiaohongshu && xhsPreservedKeys.contains(key) {
                    return true
                }
                if key.hasPrefix("utm_") {
                    return false
                }
                if globalTrackingQueryKeys.contains(key) {
                    return false
                }
                switch resolvedPlatform {
                case .x:
                    if xTrackingQueryKeys.contains(key) { return false }
                case .youtube:
                    if youtubeTrackingQueryKeys.contains(key) { return false }
                case .bilibili:
                    if bilibiliTrackingQueryKeys.contains(key) { return false }
                case .wechat:
                    if wechatTrackingQueryKeys.contains(key) { return false }
                default:
                    break
                }
                return true
            }
            components.percentEncodedQueryItems = filtered.isEmpty ? nil : filtered
        }

        if resolvedPlatform == .wechat && components.fragment == "rd" {
            components.fragment = nil
        }

        return components.string ?? urlString
    }

    // MARK: - Boilerplate Stripping & Title/Snippet Extraction

    private static func stripBoilerplate(
        from rawText: String?,
        extractedRawToken: String?,
        platform: SharedPostPlatform
    ) -> String {
        guard var text = rawText, !text.isEmpty else { return "" }

        if let token = extractedRawToken, !token.isEmpty {
            text = text.replacingOccurrences(of: token, with: " ")
        }

        // Remove Xiaohongshu copy-paste boilerplate wrappers.
        let boilerplatePatterns: [String] = [
            #"复制本条信息[，,\s]*打开[【\[]?小红书[】\]]?[^\n]*"#,
            #"复制后打开[【\[]?小红书[】\]]?[^\n]*"#,
            #"打开[【\[]?小红书[】\]]?App查看精彩内容[！!]?"#,
            #"😆\s*[A-Za-z0-9]{4,24}\s*😆"#,
            #"^\d{1,3}\s+\S+\s*发布了一篇小红书笔记[，,]\s*快来看吧[！!]?\s*"#,
            #"-\s*哔哩哔哩\s*$"#,
            #"来自哔哩哔哩\s*$"#,
        ]

        for pattern in boilerplatePatterns {
            if let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive, .anchorsMatchLines]) {
                let range = NSRange(text.startIndex..., in: text)
                text = regex.stringByReplacingMatches(in: text, options: [], range: range, withTemplate: "")
            }
        }

        // Clean leftover standalone punctuation/whitespace per line.
        let cleanedLines = text
            .components(separatedBy: .newlines)
            .map { line -> String in
                var s = line.trimmingCharacters(in: .whitespacesAndNewlines)
                // Trim leading/trailing stray Chinese/ASCII commas left after stripping a URL or wrapper
                s = s.trimmingCharacters(in: CharacterSet(charactersIn: "，,；;"))
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                if platform == .bilibili || platform == .xiaohongshu {
                    if s.hasPrefix("【") && s.hasSuffix("】") && s.count > 2 {
                        s = String(s.dropFirst().dropLast()).trimmingCharacters(in: .whitespacesAndNewlines)
                    }
                }
                return s
            }
            .filter { !$0.isEmpty }

        return cleanedLines.joined(separator: "\n")
    }

    private static func extractTitleAndSnippet(
        fromCleanedText cleanedText: String,
        canonicalURL: String?,
        platform: SharedPostPlatform
    ) -> (title: String, snippet: String?) {
        let lines = cleanedText
            .components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }

        if let firstLine = lines.first {
            let title = truncateCleanly(firstLine, maxLength: 80)
            let remainingLines = Array(lines.dropFirst())
            let snippet: String?
            if !remainingLines.isEmpty {
                snippet = remainingLines.joined(separator: "\n")
            } else if firstLine.count > 80 {
                snippet = firstLine
            } else {
                snippet = nil
            }
            return (title, snippet)
        }

        if let canonicalURL, let derived = deriveTitleFromURL(canonicalURL, platform: platform) {
            return (derived, nil)
        }

        return ("", nil)
    }

    private static func deriveTitleFromURL(_ urlString: String, platform: SharedPostPlatform) -> String? {
        guard let components = URLComponents(string: urlString),
              let host = components.host else {
            return nil
        }
        let cleanHost = host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
        let pathSegments = components.path
            .split(separator: "/")
            .map(String.init)
            .filter { !$0.isEmpty }

        switch platform {
        case .github where pathSegments.count >= 2:
            return truncateCleanly("\(pathSegments[0])/\(pathSegments[1])", maxLength: 64)
        case .arxiv where pathSegments.count >= 2:
            return truncateCleanly("arXiv:\(pathSegments.last ?? "")", maxLength: 64)
        case .x where pathSegments.count >= 1:
            return truncateCleanly("@\(pathSegments[0]) post", maxLength: 64)
        case .reddit where pathSegments.count >= 2 && pathSegments[0].lowercased() == "r":
            let slug = pathSegments.last?.replacingOccurrences(of: "_", with: " ") ?? pathSegments[1]
            return truncateCleanly("r/\(pathSegments[1]) · \(slug)", maxLength: 64)
        default:
            if let last = pathSegments.last, last.count >= 3, last.lowercased() != "s" {
                let readable = last
                    .replacingOccurrences(of: "-", with: " ")
                    .replacingOccurrences(of: "_", with: " ")
                return truncateCleanly("\(cleanHost) · \(readable)", maxLength: 64)
            }
            return cleanHost
        }
    }

    // MARK: - Titles & Daily Inbox Naming

    public static func formatSessionTitle(
        platform: SharedPostPlatform,
        title: String,
        maxLength: Int = 64
    ) -> String {
        let prefix = "[\(platform.displayName)] "
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let body = cleanTitle.isEmpty ? "Shared Capture" : cleanTitle
        let available = max(8, maxLength - prefix.count)
        return prefix + truncateCleanly(body, maxLength: available)
    }

    public static func dailyInboxTitle(
        for date: Date = Date(),
        calendar: Calendar = .current
    ) -> String {
        let comps = calendar.dateComponents([.year, .month, .day], from: date)
        let y = comps.year ?? 2027
        let m = comps.month ?? 1
        let d = comps.day ?? 1
        return String(format: "Inbox · %04d-%02d-%02d", y, m, d)
    }

    // MARK: - Bilingual Prompt Template Composer

    public static func composePrompt(
        post: NormalizedSharedPost,
        action: QuickForwardAction,
        isChinese: Bool
    ) -> String {
        var sourceLines: [String] = []
        if let url = post.canonicalURL, !url.isEmpty {
            sourceLines.append(isChinese ? "链接：\(url)" : "Link: \(url)")
        }
        if !post.title.isEmpty {
            sourceLines.append(isChinese ? "标题：\(post.title)" : "Title: \(post.title)")
        }
        if let snippet = post.snippet, !snippet.isEmpty {
            sourceLines.append(isChinese ? "摘录：\n\(snippet)" : "Excerpt:\n\(snippet)")
        }
        if let note = post.userNote, !note.isEmpty {
            sourceLines.append(isChinese ? "我的备注：\(note)" : "My note: \(note)")
        }
        let sourceBlock = sourceLines.joined(separator: "\n")

        switch action {
        case .raw:
            var parts: [String] = []
            if let note = post.userNote, !note.isEmpty {
                parts.append(note)
            }
            if let url = post.canonicalURL, !url.isEmpty {
                parts.append(url)
            }
            if let snippet = post.snippet, !snippet.isEmpty {
                parts.append(snippet)
            } else if !post.title.isEmpty, post.canonicalURL == nil {
                parts.append(post.title)
            } else if !post.title.isEmpty, let raw = post.rawInputText, !raw.isEmpty,
                      post.title != post.canonicalURL {
                parts.append(post.title)
            }
            return parts.joined(separator: "\n\n")

        case .quickSummary:
            let instruction = isChinese
                ? """
                  请快速阅读并提炼以下来自 \(post.platform.displayNameZh) 的内容（总字数控制在 300 字以内）：
                  1. **3 行 TL;DR**：只保留最核心的事实与结论。
                  2. **信息置信度分级**：明确标注属于「一手证据 / 二手观点 / 情绪噪音」哪一类及依据。
                  3. **1 个反直觉视角或盲区**：指出作者最容易忽略的关键变量或反例。
                  """
                : """
                  Read and distill this \(post.platform.displayName) capture (keep total response <= 300 words):
                  1. **3-line TL;DR**: core facts and takeaways only.
                  2. **Epistemic Confidence**: classify clearly as Primary Evidence, Secondary Opinion, or Fluff/Noise with rationale.
                  3. **1 Counter-Intuitive Angle / Blindspot**: surface the biggest unexamined variable or counterpoint.
                  """
            return "\(instruction)\n\n\(sourceBlock)"

        case .deepDive:
            let instruction = isChinese
                ? """
                  请对以下来自 \(post.platform.displayNameZh) 的内容做多源深挖：
                  1. **溯源核查**：追踪一手来源（原始论文 / 官方文档 / 代码仓库 / 数据源）并核验核心论断。
                  2. **社区反方声音**：检索并整理高质量的反驳观点、边界条件与失效场景。
                  3. **可归档摘要**：输出结构化结论要点，便于后续检索复用。
                  4. **15 分钟实操验证微实验**：设计一个我可在 15 分钟内亲手跑通的最小验证实验。
                  """
                : """
                  Run a multi-source deep dive on this \(post.platform.displayName) capture:
                  1. **Primary Source Verification**: trace claims back to original docs, papers, repos, or datasets.
                  2. **Community Counter-Arguments**: gather strong critiques, edge cases, and failure modes.
                  3. **Archived Summary**: produce a clean, structured synthesis for future reference.
                  4. **15-Minute Hands-On Verification Micro-Experiment**: design a concrete test I can run in 15 minutes.
                  """
            return "\(instruction)\n\n\(sourceBlock)"

        case .devilsAdvocate:
            let instruction = isChinese
                ? """
                  请以严格反方视角（Devil's Advocate）审视以下 \(post.platform.displayNameZh) 内容：
                  找出其中**最脆弱的 2 个隐含前提**，并分别用**一手反例、实证数据或工程约束**进行正面拆解与反驳。
                  """
                : """
                  Play Devil's Advocate on this \(post.platform.displayName) capture:
                  Identify the **2 weakest implicit assumptions** and attack each with concrete **primary counter-examples**, empirical evidence, or engineering constraints.
                  """
            return "\(instruction)\n\n\(sourceBlock)"

        case .saveOnly:
            let instruction = isChinese
                ? """
                  仅抓取并归档以下 \(post.platform.displayNameZh) 内容：
                  请提取关键信息后仅回复 **2 句话的索引摘要**（主题 + 核心价值），无需展开长篇讨论。
                  """
                : """
                  Fetch and archive this \(post.platform.displayName) capture cleanly:
                  Reply with a brief **2-sentence index summary only** (topic + core takeaway), no long discussion.
                  """
            return "\(instruction)\n\n\(sourceBlock)"
        }
    }

    // MARK: - Helpers

    private static func cleanOptional(_ value: String?) -> String? {
        let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines)
        return (trimmed?.isEmpty == false) ? trimmed : nil
    }

    private static func truncateCleanly(_ text: String, maxLength: Int) -> String {
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard clean.count > maxLength, maxLength > 1 else { return clean }
        return String(clean.prefix(maxLength - 1)).trimmingCharacters(in: .whitespacesAndNewlines) + "…"
    }
}
