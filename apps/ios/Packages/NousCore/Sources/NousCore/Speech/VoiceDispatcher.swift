import AVFoundation
import Foundation
import Observation
import Speech

public struct VoiceRoutingResult: Sendable, Equatable {
    public let targetBot: BotSummary?
    public let prompt: String
    public let matchedPrefix: Bool

    public init(targetBot: BotSummary?, prompt: String, matchedPrefix: Bool) {
        self.targetBot = targetBot
        self.prompt = prompt
        self.matchedPrefix = matchedPrefix
    }
}

/// Pure, deterministic hotword injection and Bot-prefix routing logic for Option A on-device voice dispatch.
public enum VoiceHotwordRouter {
    /// Builds deduplicated `SFSpeechRecognitionRequest.contextualStrings` from active Hub's Bot names/slugs & Project names.
    public static func buildContextualHotwords(
        bots: [BotSummary],
        projects: [ProjectSummary],
        extraDomainTerms: [String] = ["Nous", "worktree", "PR", "E2E", "CI"]
    ) -> [String] {
        var seen = Set<String>()
        var result: [String] = []

        func add(_ raw: String) {
            let clean = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !clean.isEmpty else { return }
            let key = clean.lowercased()
            if seen.insert(key).inserted {
                result.append(clean)
            }
        }

        for bot in bots {
            add(bot.name)
            add(bot.slug)
        }
        for project in projects {
            add(project.name)
        }
        for term in extraDomainTerms {
            add(term)
        }
        return result
    }

    /// Matches a leading Bot name or slug (e.g. `"Builder, run tests"` or `"@builder check status"`),
    /// strips the prefix and delimiter punctuation, and selects that Bot as target.
    /// Falls back to `defaultBot` (or first Bot) when no prefix matches.
    public static func route(
        transcript: String,
        bots: [BotSummary],
        defaultBot: BotSummary? = nil
    ) -> VoiceRoutingResult {
        let trimmed = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return VoiceRoutingResult(targetBot: defaultBot ?? bots.first, prompt: "", matchedPrefix: false)
        }

        let withoutLeadingAt = trimmed.hasPrefix("@")
            ? String(trimmed.dropFirst()).trimmingCharacters(in: .whitespaces)
            : trimmed
        let lowerCandidate = withoutLeadingAt.lowercased()

        // Sort candidates longest-first so more specific Bot names take precedence
        var patterns: [(token: String, bot: BotSummary)] = []
        for bot in bots {
            let name = bot.name.trimmingCharacters(in: .whitespacesAndNewlines)
            if !name.isEmpty { patterns.append((name, bot)) }
            let slug = bot.slug.trimmingCharacters(in: .whitespacesAndNewlines)
            if !slug.isEmpty && slug.lowercased() != name.lowercased() {
                patterns.append((slug, bot))
            }
        }
        patterns.sort(by: { $0.token.count > $1.token.count })

        let delimiters = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ",，:：;；!！?？-—"))

        for (token, bot) in patterns {
            let lowerToken = token.lowercased()
            guard lowerCandidate.hasPrefix(lowerToken) else { continue }
            let afterIdx = withoutLeadingAt.index(withoutLeadingAt.startIndex, offsetBy: token.count)
            if afterIdx == withoutLeadingAt.endIndex {
                return VoiceRoutingResult(targetBot: bot, prompt: "", matchedPrefix: true)
            }
            let nextScalar = withoutLeadingAt[afterIdx].unicodeScalars.first
            // Require a word boundary for ASCII tokens; CJK Bot names may be followed directly by CJK text
            let tokenIsAscii = token.unicodeScalars.allSatisfy { $0.isASCII }
            let hasDelimiter = nextScalar.map { delimiters.contains($0) } ?? false
            if tokenIsAscii && !hasDelimiter {
                continue
            }
            let remainder = String(withoutLeadingAt[afterIdx...])
                .trimmingCharacters(in: delimiters)
            return VoiceRoutingResult(targetBot: bot, prompt: remainder, matchedPrefix: true)
        }

        return VoiceRoutingResult(
            targetBot: defaultBot ?? bots.first,
            prompt: trimmed,
            matchedPrefix: false
        )
    }
}

/// Option A · On-Device Voice-to-Task Dispatcher using Apple `SFSpeechRecognizer` + `AVAudioEngine`.
/// Prefers `requiresOnDeviceRecognition = true` whenever supported by the device locale.
@MainActor
@Observable
public final class VoiceDispatcher {
    public private(set) var isListening: Bool = false
    public private(set) var partialTranscript: String = ""
    public private(set) var routedResult: VoiceRoutingResult?
    public private(set) var usingOnDeviceRecognition: Bool = false
    public private(set) var errorMessage: String?

    private let audioEngine = AVAudioEngine()
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var activeBots: [BotSummary] = []
    private var preferredBot: BotSummary?

    public init() {}

    public func startListening(
        bots: [BotSummary],
        projects: [ProjectSummary],
        preferredBot: BotSummary? = nil,
        locale: Locale = .current
    ) async {
        stopListening()
        self.activeBots = bots
        self.preferredBot = preferredBot
        self.partialTranscript = ""
        self.routedResult = nil
        self.errorMessage = nil

        let authStatus = await withCheckedContinuation { cont in
            SFSpeechRecognizer.requestAuthorization { status in
                cont.resume(returning: status)
            }
        }
        guard authStatus == .authorized else {
            self.errorMessage = "Speech recognition permission is required."
            return
        }

        guard let recognizer = SFSpeechRecognizer(locale: locale), recognizer.isAvailable else {
            self.errorMessage = "Speech recognizer is unavailable for the current locale."
            return
        }

        #if os(iOS)
        do {
            let audioSession = AVAudioSession.sharedInstance()
            try audioSession.setCategory(.record, mode: .measurement, options: .duckOthers)
            try audioSession.setActive(true, options: .notifyOthersOnDeactivation)
        } catch {
            self.errorMessage = "Audio session failed: \(error.localizedDescription)"
            return
        }
        #endif

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.contextualStrings = VoiceHotwordRouter.buildContextualHotwords(bots: bots, projects: projects)
        if recognizer.supportsOnDeviceRecognition {
            request.requiresOnDeviceRecognition = true
            self.usingOnDeviceRecognition = true
        } else {
            self.usingOnDeviceRecognition = false
        }
        self.recognitionRequest = request

        let inputNode = audioEngine.inputNode
        let format = inputNode.outputFormat(forBus: 0)
        inputNode.removeTap(onBus: 0)
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
            request.append(buffer)
        }

        audioEngine.prepare()
        do {
            try audioEngine.start()
            self.isListening = true
        } catch {
            self.errorMessage = "Could not start microphone: \(error.localizedDescription)"
            return
        }

        self.recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
            Task { @MainActor in
                guard let self else { return }
                if let result {
                    let text = result.bestTranscription.formattedString
                    self.partialTranscript = text
                    self.routedResult = VoiceHotwordRouter.route(
                        transcript: text,
                        bots: self.activeBots,
                        defaultBot: self.preferredBot
                    )
                }
                if let error, self.isListening {
                    self.errorMessage = error.localizedDescription
                    self.stopListening()
                }
            }
        }
    }

    @discardableResult
    public func stopListening() -> VoiceRoutingResult? {
        if audioEngine.isRunning {
            audioEngine.stop()
            audioEngine.inputNode.removeTap(onBus: 0)
        }
        recognitionRequest?.endAudio()
        recognitionRequest = nil
        recognitionTask?.cancel()
        recognitionTask = nil
        isListening = false

        #if os(iOS)
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        #endif

        if !partialTranscript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let final = VoiceHotwordRouter.route(
                transcript: partialTranscript,
                bots: activeBots,
                defaultBot: preferredBot
            )
            routedResult = final
            return final
        }
        return routedResult
    }

    public func cancel() {
        _ = stopListening()
        partialTranscript = ""
        routedResult = nil
        errorMessage = nil
    }
}
