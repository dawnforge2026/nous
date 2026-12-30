import Foundation

// MARK: - Channel & Delegation User Message Parser (1:1 Parity with apps/web/src/lib/chat-stream.ts)

public enum UserMessageSource: Sendable, Equatable {
    case human
    case channel(label: String, sender: String?, chatType: String?)
    case delegation(fromBot: String)
}

public struct QuotedChannelBlock: Sendable, Equatable, Identifiable {
    public let id: Int
    public let header: String?
    public let title: String?
    public let subtitle: String?
    public let body: String

    public init(
        id: Int = 0,
        header: String? = nil,
        title: String? = nil,
        subtitle: String? = nil,
        body: String
    ) {
        self.id = id
        self.header = header
        self.title = title
        self.subtitle = subtitle
        self.body = body
    }
}

public struct ParsedUserMessage: Sendable, Equatable {
    public let source: UserMessageSource
    public let body: String
    public let quotedBlocks: [QuotedChannelBlock]
    public let bridgeInstructions: String?
    public let rawText: String
    public let hasMarkdownSyntax: Bool

    public init(
        source: UserMessageSource,
        body: String,
        quotedBlocks: [QuotedChannelBlock] = [],
        bridgeInstructions: String? = nil,
        rawText: String,
        hasMarkdownSyntax: Bool
    ) {
        self.source = source
        self.body = body
        self.quotedBlocks = quotedBlocks
        self.bridgeInstructions = bridgeInstructions
        self.rawText = rawText
        self.hasMarkdownSyntax = hasMarkdownSyntax
    }
}

/// Strips & structures channel-bridge prefixes (`[TIER:*]`, `[turn:*]`, `[NON-OWNER READ-ONLY L0 CONTEXT ...]`,
/// `【来自...】`), `<card>` / `<forwarded_message>` wrappers, quoted replies, trailing execution notes,
/// and legacy `[Nous Cross-Provider Handoff Context ...]` envelopes.
public enum ChannelMessageParser {
    public static func parse(
        _ rawText: String,
        sessionSource: String? = nil,
        isDelegationSession: Bool = false
    ) -> ParsedUserMessage {
        let normalized = rawText
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let trimmed = normalized.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return ParsedUserMessage(
                source: .human,
                body: "",
                quotedBlocks: [],
                bridgeInstructions: nil,
                rawText: rawText,
                hasMarkdownSyntax: false
            )
        }

        var working = trimmed
        var contextParts: [String] = []
        var quotedBlocks: [QuotedChannelBlock] = []
        var channelLabel: String?
        var senderInfo: String?
        var chatType: String?
        var delegationFromBot: String?
        var isWrapped = false

        // 1. Legacy `[Nous Cross-Provider Handoff Context ...]` wrapper
        if working.hasPrefix("[Nous Cross-Provider Handoff Context") {
            isWrapped = true
            if let reqRange = firstMatchRange(#"(?:^|\n)###\s+Current User Request\s*\n"#, in: working, options: [.caseInsensitive]) {
                let handoffHeader = String(working[..<reqRange.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
                if !handoffHeader.isEmpty {
                    contextParts.append(handoffHeader)
                }
                working = String(working[reqRange.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
            } else if let closeIdx = working.firstIndex(of: "]") {
                let tag = String(working[...closeIdx])
                contextParts.append(tag)
                working = String(working[working.index(after: closeIdx)...]).trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }

        // 2. Repeated leading machine prefixes: `[TIER:*]`, `[turn:*]`, `[NON-OWNER ...]`, `[DELEGATED/From Bot]`, `【来自...】`
        for _ in 0..<8 {
            if let r = firstMatchRange(#"^\[TIER:[^\]]+\]\s*"#, in: working, options: [.caseInsensitive]) {
                contextParts.append(String(working[r]).trimmingCharacters(in: .whitespacesAndNewlines))
                working = String(working[r.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
                isWrapped = true
                continue
            }
            if let r = firstMatchRange(#"^\[turn:[^\]]+\]\s*"#, in: working, options: [.caseInsensitive]) {
                contextParts.append(String(working[r]).trimmingCharacters(in: .whitespacesAndNewlines))
                working = String(working[r.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
                isWrapped = true
                continue
            }
            if let caps = captureGroups(#"^\[NON-OWNER READ-ONLY L0 CONTEXT from ([^\]]+)\]\s*"#, in: working, options: [.caseInsensitive]) {
                let sender = caps[1].trimmingCharacters(in: .whitespaces)
                contextParts.append(caps[0].trimmingCharacters(in: .whitespacesAndNewlines))
                working = String(working.dropFirst(caps[0].count)).trimmingCharacters(in: .whitespacesAndNewlines)
                channelLabel = channelLabel ?? "访客只读 · \(sender)"
                senderInfo = senderInfo ?? sender
                chatType = chatType ?? "readonly"
                isWrapped = true
                continue
            }
            if let caps = captureGroups(
                #"^\[(?:DELEGAT(?:ED|ION)\s+(?:from|by)|From\s+Bot)\s+([^\]]+)\]\s*"#,
                in: working,
                options: [.caseInsensitive]
            ) {
                let bot = caps[1].trimmingCharacters(in: .whitespaces)
                contextParts.append(caps[0].trimmingCharacters(in: .whitespacesAndNewlines))
                working = String(working.dropFirst(caps[0].count)).trimmingCharacters(in: .whitespacesAndNewlines)
                if delegationFromBot == nil && !bot.isEmpty {
                    delegationFromBot = bot
                }
                isWrapped = true
                continue
            }
            if let caps = captureGroups(#"^【(来自[^】]{1,120})】\s*\n?"#, in: working) {
                isWrapped = true
                let headerContent = caps[1].trimmingCharacters(in: .whitespaces)
                contextParts.append("【\(headerContent)】")
                working = String(working.dropFirst(caps[0].count)).trimmingCharacters(in: .whitespacesAndNewlines)
                senderInfo = headerContent

                if headerContent.contains("飞书") {
                    let isGroup = headerContent.contains("群")
                    channelLabel = isGroup ? "飞书群聊" : "飞书私聊"
                    chatType = isGroup ? "group" : "dm"
                } else if headerContent.range(of: "telegram", options: .caseInsensitive) != nil {
                    channelLabel = "Telegram"
                    chatType = headerContent.contains("群") ? "group" : "dm"
                } else if headerContent.range(of: "webhook", options: .caseInsensitive) != nil {
                    channelLabel = "Webhook"
                    chatType = "webhook"
                } else if let delBot = extractDelegationBotName(from: headerContent) {
                    delegationFromBot = delBot
                } else {
                    let stripped = headerContent.replacingOccurrences(of: #"^来自\s*"#, with: "", options: .regularExpression)
                    let short = String(stripped.prefix(18)).trimmingCharacters(in: .whitespaces)
                    channelLabel = short.isEmpty ? "外部通道" : short
                }
                continue
            }
            break
        }

        // 3. Extract trailing bridge execution instruction block `（执行说明：...）` / `【执行说明】...`
        if let instrRange = firstMatchRange(
            #"(?:\n\s*|\s+)(?:[（(](?:执行说明|系统说明|桥接说明|回复规范)[:：][\s\S]*?[）)]|【(?:执行说明|系统说明|桥接说明)】[\s\S]*)$"#,
            in: working
        ) {
            isWrapped = true
            let instrText = String(working[instrRange]).trimmingCharacters(in: .whitespacesAndNewlines)
            if !instrText.isEmpty {
                contextParts.append(instrText)
            }
            working = String(working[..<instrRange.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
        }

        // 4. Strip optional "消息内容：" / "用户消息：" and nested `[turn:...]` / `[TIER:...]`
        if isWrapped {
            if let r = firstMatchRange(#"^(?:消息内容|用户消息|正文)[:：]\s*"#, in: working) {
                working = String(working[r.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
            }
            if let r = firstMatchRange(#"^\[(?:turn|TIER):[^\]]+\]\s*"#, in: working, options: [.caseInsensitive]) {
                contextParts.append(String(working[r]).trimmingCharacters(in: .whitespacesAndNewlines))
                working = String(working[r.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }

        // 5. Extract `<forwarded_message ...>...</forwarded_message>` blocks
        let forwardedResult = extractForwardedMessages(working, startingId: quotedBlocks.count)
        if !forwardedResult.blocks.isEmpty {
            isWrapped = true
            quotedBlocks.append(contentsOf: forwardedResult.blocks)
            working = forwardedResult.remainingBody
        }

        // 6. Extract leading quoted-reply block (`【...引用...】`, `<card>`, or `> Quoted (sender):`)
        let quoteResult = extractLeadingQuotedBlock(working, blockId: quotedBlocks.count)
        if let qb = quoteResult.quotedBlock {
            quotedBlocks.append(qb)
            working = quoteResult.remainingBody
            if let r = firstMatchRange(#"^\[(?:turn|TIER):[^\]]+\]\s*"#, in: working, options: [.caseInsensitive]) {
                contextParts.append(String(working[r]).trimmingCharacters(in: .whitespacesAndNewlines))
                working = String(working[r.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }

        // 7. Clean any standalone remaining `<card ...>...</card>` tags inside body
        if working.range(of: "<card", options: .caseInsensitive) != nil {
            let card = stripRawCardTags(working)
            if let title = card.title, !title.isEmpty, !card.cleanBody.isEmpty {
                working = "**\(title)**\n\(card.cleanBody)"
            } else if !card.cleanBody.isEmpty {
                working = card.cleanBody
            }
        }

        // 8. Resolve final UserMessageSource
        let finalSource = resolveSource(
            channelLabel: channelLabel,
            senderInfo: senderInfo,
            chatType: chatType,
            delegationFromBot: delegationFromBot,
            sessionSource: sessionSource,
            isDelegationSession: isDelegationSession,
            isWrapped: isWrapped
        )

        let finalBody = working.isEmpty ? (quotedBlocks.first?.body ?? trimmed) : working
        let bridgeInstructions = contextParts.isEmpty ? nil : contextParts.joined(separator: "\n\n")

        return ParsedUserMessage(
            source: finalSource,
            body: finalBody,
            quotedBlocks: quotedBlocks,
            bridgeInstructions: bridgeInstructions,
            rawText: rawText,
            hasMarkdownSyntax: detectMarkdownSyntax(finalBody)
        )
    }

    // MARK: - Helpers

    public static func detectMarkdownSyntax(_ text: String) -> Bool {
        guard !text.isEmpty else { return false }
        let patterns = [
            #"(?m)^#{1,6}\s+\S"#,
            #"(?m)^```"#,
            #"(?m)^~~~"#,
            #"(?m)^>\s+\S"#,
            #"(?m)^\s*(?:[-*+]|\d+\.)\s+\S"#,
            #"\*\*[^*\n]+\*\*"#,
            #"`[^`\n]+`"#,
            #"\[[^\]\n]+\]\([^\)\n]+\)"#,
            #"(?m)^\|.+\|\s*\n\|[\s:\-|]+\|"#,
        ]
        for pat in patterns {
            if firstMatchRange(pat, in: text) != nil {
                return true
            }
        }
        return false
    }

    private static func resolveSource(
        channelLabel: String?,
        senderInfo: String?,
        chatType: String?,
        delegationFromBot: String?,
        sessionSource: String?,
        isDelegationSession: Bool,
        isWrapped: Bool
    ) -> UserMessageSource {
        if let bot = delegationFromBot, !bot.isEmpty {
            return .delegation(fromBot: bot)
        }
        let lowerSessionSrc = (sessionSource ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if let label = channelLabel, !label.isEmpty {
            return .channel(label: label, sender: senderInfo, chatType: chatType)
        }
        if lowerSessionSrc.contains("feishu") || lowerSessionSrc.contains("lark") {
            return .channel(label: "飞书", sender: senderInfo, chatType: chatType)
        }
        if lowerSessionSrc.contains("telegram") {
            return .channel(label: "Telegram", sender: senderInfo, chatType: chatType)
        }
        if lowerSessionSrc.contains("webhook") {
            return .channel(label: "Webhook", sender: senderInfo, chatType: "webhook")
        }
        // Explicit interactive human/UI origins must never be misclassified as bot delegations
        // even inside a delegated child session.
        let humanInteractiveSources: Set<String> = [
            "human", "user", "web", "ios", "mobile", "cli", "desktop", "ui", "sidechat", "steer", "voice"
        ]
        if humanInteractiveSources.contains(lowerSessionSrc) {
            return .human
        }
        if isDelegationSession
            || lowerSessionSrc == "delegation"
            || lowerSessionSrc == "bot_delegation"
            || lowerSessionSrc == "subagent"
            || lowerSessionSrc.hasPrefix("delegate") {
            let botName = senderInfo
                .map {
                    $0.replacingOccurrences(of: #"^来自\s*"#, with: "", options: .regularExpression)
                        .replacingOccurrences(of: #"\s*(?:的委派|委派|转交).*$"#, with: "", options: .regularExpression)
                        .trimmingCharacters(in: .whitespaces)
                }
                .flatMap { $0.isEmpty || $0.contains("主人") || $0.contains("用户") ? nil : $0 }
                ?? "主控 Bot"
            return .delegation(fromBot: botName)
        }
        if isWrapped, let sender = senderInfo, !sender.isEmpty {
            return .channel(label: "通道桥接", sender: sender, chatType: chatType)
        }
        return .human
    }

    private static func extractDelegationBotName(from headerContent: String) -> String? {
        guard let caps = captureGroups(
            #"^来自\s*(?:Bot\s*)?([^·•（(\n]+?)\s*(?:[·•]\s*)?(?:的委派|委派|转交|（Bot）|\(Bot\))$"#,
            in: headerContent,
            options: [.caseInsensitive]
        ) else {
            return nil
        }
        let clean = caps[1]
            .replacingOccurrences(of: #"^(?:Bot|机器人)\s*"#, with: "", options: [.regularExpression, .caseInsensitive])
            .trimmingCharacters(in: .whitespaces)
        guard !clean.isEmpty,
              !clean.contains("主人"),
              !clean.contains("用户"),
              clean.range(of: "owner", options: .caseInsensitive) == nil else {
            return nil
        }
        return clean
    }

    private static func stripRawCardTags(_ text: String) -> (title: String?, subtitle: String?, cleanBody: String) {
        var title: String?
        var subtitle: String?
        var working = text

        if let regex = try? NSRegularExpression(pattern: #"<card\b([^>]*)>"#, options: [.caseInsensitive]) {
            let ns = working as NSString
            let matches = regex.matches(in: working, range: NSRange(location: 0, length: ns.length))
            for m in matches where m.numberOfRanges >= 2 {
                let attrs = ns.substring(with: m.range(at: 1))
                if title == nil, let t = extractXmlAttr("title", in: attrs) {
                    title = t
                }
                if subtitle == nil, let s = extractXmlAttr("subtitle", in: attrs) {
                    subtitle = s
                }
            }
            working = regex.stringByReplacingMatches(
                in: working,
                range: NSRange(location: 0, length: ns.length),
                withTemplate: ""
            )
        }

        working = working.replacingOccurrences(of: #"</card>"#, with: "", options: [.regularExpression, .caseInsensitive])
        working = working.replacingOccurrences(of: #"(?m)^\s*(?:---+|\*\*\*+|───+)\s*$"#, with: "", options: .regularExpression)
        working = working.replacingOccurrences(of: #"\n{3,}"#, with: "\n\n", options: .regularExpression)
        working = working.trimmingCharacters(in: .whitespacesAndNewlines)

        return (title, subtitle, working)
    }

    private static func extractForwardedMessages(
        _ working: String,
        startingId: Int
    ) -> (blocks: [QuotedChannelBlock], remainingBody: String) {
        guard working.range(of: "<forwarded_message", options: .caseInsensitive) != nil else {
            return ([], working)
        }
        guard let regex = try? NSRegularExpression(
            pattern: #"<forwarded_message\b([^>]*)>([\s\S]*?)</forwarded_message>"#,
            options: [.caseInsensitive]
        ) else {
            return ([], working)
        }

        let ns = working as NSString
        let matches = regex.matches(in: working, range: NSRange(location: 0, length: ns.length))
        guard !matches.isEmpty else {
            // Self-closing `<forwarded_message ... />`
            let cleaned = working
                .replacingOccurrences(of: #"<forwarded_message\b[^>]*/>"#, with: "", options: [.regularExpression, .caseInsensitive])
                .trimmingCharacters(in: .whitespacesAndNewlines)
            return ([], cleaned)
        }

        var blocks: [QuotedChannelBlock] = []
        for (offset, m) in matches.enumerated() where m.numberOfRanges >= 3 {
            let attrs = ns.substring(with: m.range(at: 1))
            let innerRaw = ns.substring(with: m.range(at: 2)).trimmingCharacters(in: .whitespacesAndNewlines)
            let fromVal = extractXmlAttr("from", in: attrs) ?? extractXmlAttr("sender", in: attrs)
            let titleVal = extractXmlAttr("title", in: attrs)
            let card = stripRawCardTags(innerRaw)
            let header = fromVal.map { "转发自 \($0)" } ?? "转发消息"
            blocks.append(
                QuotedChannelBlock(
                    id: startingId + offset,
                    header: header,
                    title: titleVal ?? card.title,
                    subtitle: card.subtitle,
                    body: card.cleanBody
                )
            )
        }

        let stripped = regex.stringByReplacingMatches(
            in: working,
            range: NSRange(location: 0, length: ns.length),
            withTemplate: ""
        )
        .replacingOccurrences(of: #"\n{3,}"#, with: "\n\n", options: .regularExpression)
        .trimmingCharacters(in: .whitespacesAndNewlines)

        // If the entire message was solely a single forwarded message with no extra commentary,
        // promote the inner text to `body` while still retaining the block metadata.
        if stripped.isEmpty, let first = blocks.first {
            return (blocks, first.body)
        }
        return (blocks, stripped)
    }

    private static func extractLeadingQuotedBlock(
        _ working: String,
        blockId: Int
    ) -> (quotedBlock: QuotedChannelBlock?, remainingBody: String) {
        let normalized = working.trimmingCharacters(in: .whitespacesAndNewlines)

        // Case 1: Chinese channel-bridge quoted header `【...引用...】`
        if let quoteHeaderCaps = captureGroups(#"^【([^】]*引用[^】]*)】\s*\n?"#, in: normalized) {
            let header = quoteHeaderCaps[1].trimmingCharacters(in: .whitespaces)
            let afterHeader = String(normalized.dropFirst(quoteHeaderCaps[0].count))
                .trimmingCharacters(in: .whitespacesAndNewlines)

            // 1a. Embedded `<card ...>...</card>` inside quoted preamble
            if let closeRange = afterHeader.range(of: "</card>", options: [.caseInsensitive, .backwards]) {
                let rawQuoted = String(afterHeader[..<closeRange.upperBound])
                var trailing = String(afterHeader[closeRange.upperBound...])
                trailing = trailing.replacingOccurrences(
                    of: #"^\s*(?:---+|\*\*\*+|───+|===+)\s*(?:\n|$)"#,
                    with: "",
                    options: .regularExpression
                )
                trailing = trailing.replacingOccurrences(
                    of: #"^\s*(?:【(?:用户回复|当前消息|用户消息|回复内容|新消息)】|(?:用户回复|当前消息|回复内容|回复)[:：])\s*"#,
                    with: "",
                    options: .regularExpression
                ).trimmingCharacters(in: .whitespacesAndNewlines)

                if !trailing.isEmpty {
                    let card = stripRawCardTags(rawQuoted)
                    return (
                        QuotedChannelBlock(id: blockId, header: header, title: card.title, subtitle: card.subtitle, body: card.cleanBody),
                        trailing
                    )
                }
            }

            // 1b. Explicit reply marker `【用户回复】` / `【当前消息】`
            if let markerRange = firstMatchRange(
                #"\n\s*(?:【(?:用户回复|当前消息|用户消息|回复内容|新消息)】|(?:用户回复|当前消息|回复内容)[:：])\s*"#,
                in: afterHeader
            ), markerRange.lowerBound > afterHeader.startIndex {
                let rawQuoted = String(afterHeader[..<markerRange.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
                let trailing = String(afterHeader[markerRange.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
                if !trailing.isEmpty {
                    let card = stripRawCardTags(rawQuoted)
                    return (
                        QuotedChannelBlock(id: blockId, header: header, title: card.title, subtitle: card.subtitle, body: card.cleanBody),
                        trailing
                    )
                }
            }

            // 1c. Explicit horizontal rule separator `---` / `───`
            if let sepRegex = try? NSRegularExpression(pattern: #"\n[ \t]*(?:---+|\*\*\*+|───+|===+)[ \t]*\n"#) {
                let ns = afterHeader as NSString
                let matches = sepRegex.matches(in: afterHeader, range: NSRange(location: 0, length: ns.length))
                if let last = matches.last, let swiftRange = Range(last.range, in: afterHeader) {
                    let rawQuoted = String(afterHeader[..<swiftRange.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
                    let trailing = String(afterHeader[swiftRange.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
                    if !rawQuoted.isEmpty && !trailing.isEmpty {
                        let card = stripRawCardTags(rawQuoted)
                        return (
                            QuotedChannelBlock(id: blockId, header: header, title: card.title, subtitle: card.subtitle, body: card.cleanBody),
                            trailing
                        )
                    }
                }
            }

            // 1d. Blank-line separation
            if let dblRange = afterHeader.range(of: "\n\n", options: .backwards) {
                let rawQuoted = String(afterHeader[..<dblRange.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
                let trailing = String(afterHeader[dblRange.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
                if !rawQuoted.isEmpty && !trailing.isEmpty {
                    let card = stripRawCardTags(rawQuoted)
                    return (
                        QuotedChannelBlock(id: blockId, header: header, title: card.title, subtitle: card.subtitle, body: card.cleanBody),
                        trailing
                    )
                }
            }
        }

        // Case 2: Leading `<card ...>...</card>` block directly before user reply
        if firstMatchRange(#"^<card\b"#, in: normalized, options: [.caseInsensitive]) != nil,
           let closeRange = normalized.range(of: "</card>", options: [.caseInsensitive, .backwards]) {
            let rawQuoted = String(normalized[..<closeRange.upperBound])
            let trailing = String(normalized[closeRange.upperBound...])
                .replacingOccurrences(of: #"^\s*(?:---+|\*\*\*+|───+|===+)\s*(?:\n|$)"#, with: "", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !trailing.isEmpty {
                let card = stripRawCardTags(rawQuoted)
                return (
                    QuotedChannelBlock(id: blockId, header: "引用上一条消息", title: card.title, subtitle: card.subtitle, body: card.cleanBody),
                    trailing
                )
            }
        }

        // Case 3: ChannelGateway `> Quoted (sender): ...` prefix followed by user message
        if let gwCaps = captureGroups(#"^>\s*Quoted\s*\(([^)]*)\):\s*(.+)\n+([\s\S]+)$"#, in: normalized, options: [.caseInsensitive]) {
            let sender = gwCaps[1].trimmingCharacters(in: .whitespaces)
            let quotedText = gwCaps[2].trimmingCharacters(in: .whitespaces)
            let trailing = gwCaps[3].trimmingCharacters(in: .whitespacesAndNewlines)
            if !trailing.isEmpty {
                let card = stripRawCardTags(quotedText)
                return (
                    QuotedChannelBlock(
                        id: blockId,
                        header: sender.isEmpty ? "引用上一条消息" : "引用 \(sender) 的消息",
                        title: card.title,
                        subtitle: card.subtitle,
                        body: card.cleanBody
                    ),
                    trailing
                )
            }
        }

        return (nil, working)
    }

    private static func extractXmlAttr(_ name: String, in attrs: String) -> String? {
        guard let caps = captureGroups(
            #"\b\#(name)\s*=\s*(?:"([^"]*)"|'([^']*)')"#,
            in: attrs,
            options: [.caseInsensitive]
        ) else {
            return nil
        }
        let val = (!caps[1].isEmpty ? caps[1] : (caps.count > 2 ? caps[2] : "")).trimmingCharacters(in: .whitespaces)
        return val.isEmpty ? nil : val
    }

    private static func firstMatchRange(
        _ pattern: String,
        in text: String,
        options: NSRegularExpression.Options = []
    ) -> Range<String.Index>? {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: options),
              let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) else {
            return nil
        }
        return Range(match.range, in: text)
    }

    private static func captureGroups(
        _ pattern: String,
        in text: String,
        options: NSRegularExpression.Options = []
    ) -> [String]? {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: options),
              let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) else {
            return nil
        }
        var results: [String] = []
        for idx in 0..<match.numberOfRanges {
            let r = match.range(at: idx)
            if r.location == NSNotFound {
                results.append("")
            } else if let swiftRange = Range(r, in: text) {
                results.append(String(text[swiftRange]))
            } else {
                results.append("")
            }
        }
        return results
    }
}
