import AVFoundation
import Foundation
import Observation
import os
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
            // Use Unicode-safe anchored case-insensitive range lookup instead of lowercased index offset
            // (avoids Swift out-of-bounds fatalError on characters like "İ" / combining diacritics).
            guard let matchRange = withoutLeadingAt.range(
                of: token,
                options: [.anchored, .caseInsensitive]
            ) else {
                continue
            }
            let afterIdx = matchRange.upperBound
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

/// Lock-based CoreAudio realtime throttle preventing audio tap callbacks from flooding the main actor.
private final class VoiceAudioLevelThrottle: Sendable {
    private let state = OSAllocatedUnfairLock<UInt64>(initialState: 0)
    private let minIntervalNs: UInt64

    init(minIntervalNs: UInt64 = 66_000_000) {
        self.minIntervalNs = minIntervalNs
    }

    func shouldEmit(nowNs: UInt64 = DispatchTime.now().uptimeNanoseconds) -> Bool {
        state.withLock { lastNs in
            if lastNs == 0 || nowNs >= lastNs &+ minIntervalNs {
                lastNs = nowNs
                return true
            }
            return false
        }
    }

    func reset() {
        state.withLock { $0 = 0 }
    }
}

/// Thread-safe teardown container so `deinit` (nonisolated under Swift 6) can unconditionally
/// release `AVAudioEngine` taps, recognition tasks, and NotificationCenter observers.
private final class VoiceTeardownBox: @unchecked Sendable {
    private let lock = NSLock()
    private var audioEngine: AVAudioEngine?
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var recognitionTaskId: UInt64 = 0
    private var observers: [NSObjectProtocol] = []

    func setAudioEngine(_ engine: AVAudioEngine?) {
        lock.lock()
        audioEngine = engine
        lock.unlock()
    }

    func setRecognitionRequest(_ request: SFSpeechAudioBufferRecognitionRequest?) {
        lock.lock()
        recognitionRequest = request
        lock.unlock()
    }

    func setRecognitionTask(_ task: SFSpeechRecognitionTask?, id: UInt64) {
        lock.lock()
        recognitionTask = task
        recognitionTaskId = task == nil ? 0 : id
        lock.unlock()
    }

    func getRecognitionTask() -> (task: SFSpeechRecognitionTask, id: UInt64)? {
        lock.lock()
        defer { lock.unlock() }
        guard let task = recognitionTask else { return nil }
        return (task, recognitionTaskId)
    }

    func isCurrentRecognitionTask(id: UInt64) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return recognitionTask != nil && recognitionTaskId == id
    }

    func clearRecognitionTaskIfSame(id: UInt64) {
        lock.lock()
        if recognitionTaskId == id {
            recognitionTask = nil
            recognitionTaskId = 0
        }
        lock.unlock()
    }

    func replaceObservers(_ next: [NSObjectProtocol]) {
        lock.lock()
        let old = observers
        observers = next
        lock.unlock()
        for obs in old {
            NotificationCenter.default.removeObserver(obs)
        }
    }

    func stopAudioEngineAndObservers() {
        lock.lock()
        let engine = audioEngine
        audioEngine = nil
        let oldObservers = observers
        observers = []
        lock.unlock()
        for obs in oldObservers {
            NotificationCenter.default.removeObserver(obs)
        }
        if let engine {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
            engine.reset()
        }
    }

    func endRecognitionRequest() {
        lock.lock()
        let req = recognitionRequest
        recognitionRequest = nil
        lock.unlock()
        req?.endAudio()
    }

    func teardownAll() {
        stopAudioEngineAndObservers()
        endRecognitionRequest()
        lock.lock()
        let task = recognitionTask
        recognitionTask = nil
        recognitionTaskId = 0
        lock.unlock()
        task?.cancel()
        #if os(iOS)
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        #endif
    }
}

/// Option A · On-Device Voice-to-Task Dispatcher using Apple `SFSpeechRecognizer` + `AVAudioEngine`.
/// Prefers `requiresOnDeviceRecognition = true` whenever supported by the device locale.
/// All Apple Obj-C framework callback blocks are registered via `private nonisolated static` helpers
/// so Swift 6 `@MainActor` isolation checks NEVER trap (`SIGTRAP`) when invoked on background queues.
@MainActor
@Observable
public final class VoiceDispatcher {
    public private(set) var isListening: Bool = false
    public private(set) var partialTranscript: String = ""
    public private(set) var routedResult: VoiceRoutingResult?
    public private(set) var usingOnDeviceRecognition: Bool = false
    public private(set) var audioLevel: Float = 0
    public private(set) var errorMessage: String?
    public private(set) var permissionDenied: Bool = false

    private let teardownBox = VoiceTeardownBox()
    private let levelThrottle = VoiceAudioLevelThrottle(minIntervalNs: 66_000_000)
    private var activeBots: [BotSummary] = []
    private var preferredBot: BotSummary?
    /// Monotonic generation token preventing Hold-to-Speak quick-release & locale-toggle races.
    public private(set) var listenGeneration: UInt64 = 0
    /// Generation currently in the brief trailing-word finalization grace window (if any).
    private var finalizingGeneration: UInt64?
    private var nextTaskId: UInt64 = 0
    private var pendingFinalizeTask: Task<Void, Never>?

    public init() {}

    deinit {
        teardownBox.teardownAll()
    }

    /// Guard helper preventing `AVAudioEngine.installTap` ObjC exceptions when no audio input device exists (e.g. Simulator).
    public nonisolated static func isValidAudioInputFormat(channelCount: UInt32, sampleRate: Double) -> Bool {
        channelCount > 0 && sampleRate > 0 && sampleRate.isFinite
    }

    /// Computes a normalized `[0, 1]` perceptual audio level from a PCM buffer for waveform rendering.
    public nonisolated static func computeNormalizedLevel(from samples: UnsafeBufferPointer<Float>) -> Float {
        guard !samples.isEmpty else { return 0 }
        var sumSquares: Float = 0
        for sample in samples {
            sumSquares += sample * sample
        }
        let rms = sqrt(sumSquares / Float(samples.count))
        guard rms.isFinite && rms > 0 else { return 0 }
        // Map roughly -52 dBFS .. -6 dBFS into 0.0 ... 1.0
        let db = 20 * log10(max(rms, 1e-6))
        let normalized = (db + 52) / 46
        return min(1, max(0, normalized))
    }

    // MARK: - Nonisolated Apple Framework Callback Bridges (Zero @MainActor Isolation Traps)

    private nonisolated static func requestSpeechAuthorization() async -> SFSpeechRecognizerAuthorizationStatus {
        await withCheckedContinuation { cont in
            SFSpeechRecognizer.requestAuthorization { status in
                cont.resume(returning: status)
            }
        }
    }

    private nonisolated static func installAudioTap(
        on inputNode: AVAudioInputNode,
        bufferSize: AVAudioFrameCount,
        request: SFSpeechAudioBufferRecognitionRequest,
        levelStorage: VoiceAudioLevelThrottle,
        onLevelThrottled: @escaping @Sendable (Float) -> Void
    ) {
        inputNode.removeTap(onBus: 0)
        inputNode.installTap(onBus: 0, bufferSize: bufferSize, format: nil) { buffer, _ in
            request.append(buffer)
            guard levelStorage.shouldEmit() else { return }
            if let channelData = buffer.floatChannelData?[0] {
                let frameLength = Int(buffer.frameLength)
                let level = VoiceDispatcher.computeNormalizedLevel(
                    from: UnsafeBufferPointer(start: channelData, count: frameLength)
                )
                onLevelThrottled(level)
            }
        }
    }

    private nonisolated static func startRecognitionTask(
        recognizer: SFSpeechRecognizer,
        request: SFSpeechAudioBufferRecognitionRequest,
        onUpdate: @escaping @Sendable (String?, Error?) -> Void
    ) -> SFSpeechRecognitionTask {
        recognizer.recognitionTask(with: request) { result, error in
            let transcript = result?.bestTranscription.formattedString
            onUpdate(transcript, error)
        }
    }

    public func startListening(
        bots: [BotSummary],
        projects: [ProjectSummary],
        preferredBot: BotSummary? = nil,
        locale: Locale = .current
    ) async {
        // Tear down any previous session and advance generation token
        teardownRecognitionImmediate()
        listenGeneration &+= 1
        let myGen = listenGeneration

        self.activeBots = bots
        self.preferredBot = preferredBot
        self.partialTranscript = ""
        self.routedResult = nil
        self.audioLevel = 0
        self.errorMessage = nil
        self.permissionDenied = false
        self.levelThrottle.reset()

        // 1. Request Microphone permission alongside Speech Recognition authorization
        let micGranted = await AVAudioApplication.requestRecordPermission()
        guard myGen == listenGeneration else { return }
        guard micGranted else {
            self.permissionDenied = true
            self.errorMessage = "Microphone permission is required for voice dispatch."
            return
        }

        let authStatus = await Self.requestSpeechAuthorization()
        guard myGen == listenGeneration else { return }
        guard authStatus == .authorized else {
            self.permissionDenied = true
            self.errorMessage = "Speech recognition permission is required."
            return
        }

        // Fallback to system default recognizer when regional locale (e.g. en_CN) is unsupported
        guard let recognizer = SFSpeechRecognizer(locale: locale) ?? SFSpeechRecognizer(),
              recognizer.isAvailable else {
            self.errorMessage = "Speech recognizer is unavailable for the current locale."
            return
        }

        #if os(iOS)
        do {
            let audioSession = AVAudioSession.sharedInstance()
            try audioSession.setCategory(
                .playAndRecord,
                mode: .measurement,
                options: [.duckOthers, .defaultToSpeaker, .allowBluetooth]
            )
            try audioSession.setActive(true, options: .notifyOthersOnDeactivation)
        } catch {
            self.errorMessage = "Audio session failed: \(error.localizedDescription)"
            return
        }
        #endif

        guard myGen == listenGeneration else {
            deactivateAudioSession()
            return
        }

        // Instantiate AVAudioEngine fresh AFTER AVAudioSession is active so hardware bus formats are valid
        let engine = AVAudioEngine()
        teardownBox.setAudioEngine(engine)

        let inputNode = engine.inputNode
        let hwInputFormat = inputNode.inputFormat(forBus: 0)
        let busOutputFormat = inputNode.outputFormat(forBus: 0)
        guard Self.isValidAudioInputFormat(channelCount: hwInputFormat.channelCount, sampleRate: hwInputFormat.sampleRate),
              Self.isValidAudioInputFormat(channelCount: busOutputFormat.channelCount, sampleRate: busOutputFormat.sampleRate) else {
            teardownRecognitionImmediate()
            self.errorMessage = "Audio input device is unavailable in this environment."
            return
        }

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.contextualStrings = VoiceHotwordRouter.buildContextualHotwords(bots: bots, projects: projects)
        if recognizer.supportsOnDeviceRecognition {
            request.requiresOnDeviceRecognition = true
            self.usingOnDeviceRecognition = true
        } else {
            self.usingOnDeviceRecognition = false
        }
        teardownBox.setRecognitionRequest(request)

        installLifecycleObservers(for: engine, generation: myGen)

        Self.installAudioTap(
            on: inputNode,
            bufferSize: 1024,
            request: request,
            levelStorage: levelThrottle
        ) { [weak self] level in
            Task { @MainActor [weak self] in
                guard let self, self.isListening, self.listenGeneration == myGen else { return }
                self.audioLevel = self.audioLevel * 0.45 + level * 0.55
            }
        }

        engine.prepare()
        do {
            try engine.start()
            guard myGen == listenGeneration else {
                teardownRecognitionImmediate()
                return
            }
            self.isListening = true
        } catch {
            teardownRecognitionImmediate()
            self.errorMessage = "Could not start microphone: \(error.localizedDescription)"
            return
        }

        nextTaskId &+= 1
        let taskId = nextTaskId
        let task = Self.startRecognitionTask(recognizer: recognizer, request: request) { [weak self] transcript, error in
            Task { @MainActor [weak self] in
                guard let self else { return }
                let taskMatchesCurrent = self.teardownBox.isCurrentRecognitionTask(id: taskId)
                self.handleRecognitionUpdate(
                    generation: myGen,
                    transcript: transcript,
                    error: error,
                    taskMatchesCurrent: taskMatchesCurrent
                )
            }
        }
        teardownBox.setRecognitionTask(task, id: taskId)
    }

    /// Fenced recognition update handler ensuring stale callbacks from cancelled or superseded
    /// generations never overwrite `partialTranscript` or terminate a newer live session.
    internal func handleRecognitionUpdate(
        generation myGen: UInt64,
        transcript: String?,
        error: Error?,
        taskMatchesCurrent: Bool = true
    ) {
        let isActiveGen = (self.listenGeneration == myGen && self.isListening && taskMatchesCurrent)
        let isFinalizingGen = (self.finalizingGeneration == myGen && taskMatchesCurrent)
        guard isActiveGen || isFinalizingGen else {
            return
        }
        if let transcript {
            self.partialTranscript = transcript
            self.routedResult = VoiceHotwordRouter.route(
                transcript: transcript,
                bots: self.activeBots,
                defaultBot: self.preferredBot
            )
        }
        if let error, isActiveGen {
            self.errorMessage = error.localizedDescription
            _ = self.stopListening()
        }
    }

    /// Internal test hook to simulate an active listening generation without hardware audio capture.
    internal func beginSimulatedListeningForTesting(
        bots: [BotSummary],
        preferredBot: BotSummary? = nil
    ) -> UInt64 {
        teardownRecognitionImmediate()
        listenGeneration &+= 1
        self.activeBots = bots
        self.preferredBot = preferredBot
        self.partialTranscript = ""
        self.routedResult = nil
        self.audioLevel = 0
        self.errorMessage = nil
        self.permissionDenied = false
        self.isListening = true
        return listenGeneration
    }

    /// Stops audio capture immediately and allows a brief (~300ms) recognition finalization window
    /// before tearing down `recognitionTask` so trailing spoken words are never clipped.
    @discardableResult
    public func stopListening(finalizationGraceMs: UInt64 = 300) -> VoiceRoutingResult? {
        let previousGen = listenGeneration
        let wasListening = isListening
        listenGeneration &+= 1
        let stopGen = listenGeneration
        stopAudioEngineOnly()
        teardownBox.endRecognitionRequest()
        isListening = false
        audioLevel = 0

        let taskEntry = teardownBox.getRecognitionTask()
        pendingFinalizeTask?.cancel()
        if let taskEntry, finalizationGraceMs > 0 {
            finalizingGeneration = wasListening ? previousGen : nil
            pendingFinalizeTask = Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: finalizationGraceMs * 1_000_000)
                guard let self, self.listenGeneration == stopGen else { return }
                self.finalizingGeneration = nil
                taskEntry.task.cancel()
                self.teardownBox.clearRecognitionTaskIfSame(id: taskEntry.id)
                self.deactivateAudioSession()
            }
        } else {
            finalizingGeneration = nil
            taskEntry?.task.cancel()
            teardownBox.setRecognitionTask(nil, id: 0)
            deactivateAudioSession()
        }

        return currentRoutedResult()
    }

    /// Async stop variant awaiting brief trailing-word finalization before returning final routed result.
    public func stopListeningAndFinalize(finalizationGraceMs: UInt64 = 300) async -> VoiceRoutingResult? {
        let previousGen = listenGeneration
        let wasListening = isListening
        listenGeneration &+= 1
        let stopGen = listenGeneration
        stopAudioEngineOnly()
        teardownBox.endRecognitionRequest()
        isListening = false
        audioLevel = 0

        let taskEntry = teardownBox.getRecognitionTask()
        let shouldWaitForFinalize = (taskEntry != nil || wasListening) && finalizationGraceMs > 0
        if shouldWaitForFinalize {
            finalizingGeneration = wasListening ? previousGen : nil
            try? await Task.sleep(nanoseconds: finalizationGraceMs * 1_000_000)
        }
        guard stopGen == listenGeneration else {
            return currentRoutedResult()
        }
        finalizingGeneration = nil
        if let taskEntry {
            taskEntry.task.cancel()
            teardownBox.clearRecognitionTaskIfSame(id: taskEntry.id)
        } else {
            teardownBox.setRecognitionTask(nil, id: 0)
        }
        deactivateAudioSession()
        return currentRoutedResult()
    }

    public func cancel() {
        listenGeneration &+= 1
        teardownRecognitionImmediate()
        partialTranscript = ""
        routedResult = nil
        audioLevel = 0
        errorMessage = nil
        permissionDenied = false
    }

    private func installLifecycleObservers(for engine: AVAudioEngine, generation: UInt64) {
        var tokens: [NSObjectProtocol] = []

        let configObs = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: engine,
            queue: nil
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.isListening, self.listenGeneration == generation else { return }
                _ = self.stopListening(finalizationGraceMs: 0)
            }
        }
        tokens.append(configObs)

        #if os(iOS)
        let interruptionObs = NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            queue: nil
        ) { [weak self] notification in
            let typeRaw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
            let isBegan = typeRaw == AVAudioSession.InterruptionType.began.rawValue
            guard isBegan else { return }
            Task { @MainActor [weak self] in
                guard let self, self.isListening, self.listenGeneration == generation else { return }
                _ = self.stopListening(finalizationGraceMs: 0)
            }
        }
        tokens.append(interruptionObs)
        #endif

        teardownBox.replaceObservers(tokens)
    }

    private func currentRoutedResult() -> VoiceRoutingResult? {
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

    private func stopAudioEngineOnly() {
        teardownBox.stopAudioEngineAndObservers()
    }

    private func deactivateAudioSession() {
        #if os(iOS)
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        #endif
    }

    private func teardownRecognitionImmediate() {
        finalizingGeneration = nil
        pendingFinalizeTask?.cancel()
        pendingFinalizeTask = nil
        teardownBox.teardownAll()
        isListening = false
        audioLevel = 0
    }
}
