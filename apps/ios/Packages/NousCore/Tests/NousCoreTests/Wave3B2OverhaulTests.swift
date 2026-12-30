import Foundation
import XCTest
@testable import NousCore

final class Wave3B2OverhaulTests: XCTestCase {
    // MARK: - 1. Visual Cron Expression Builder & Parser Round-Trips

    func testVisualCronDailyWeekdaysAndWeeklyRoundTrips() {
        let daily = VisualCronSchedule(frequency: .daily, hour: 9, minute: 0)
        XCTAssertEqual(daily.toCronExpression(), "0 9 * * *")
        let parsedDaily = VisualCronSchedule.parse(from: daily.toCronExpression())
        XCTAssertEqual(parsedDaily?.frequency, .daily)
        XCTAssertEqual(parsedDaily?.hour, 9)
        XCTAssertEqual(parsedDaily?.minute, 0)

        let weekdays = VisualCronSchedule(frequency: .weekdays, hour: 9, minute: 30)
        XCTAssertEqual(weekdays.toCronExpression(), "30 9 * * 1-5")
        let parsedWeekdays = VisualCronSchedule.parse(from: "30 9 * * 1-5")
        XCTAssertEqual(parsedWeekdays?.frequency, .weekdays)
        XCTAssertEqual(parsedWeekdays?.hour, 9)
        XCTAssertEqual(parsedWeekdays?.minute, 30)
        XCTAssertEqual(parsedWeekdays?.weekdays, CronWeekday.weekdaySet)

        let weekly = VisualCronSchedule(
            frequency: .weekly,
            hour: 18,
            minute: 15,
            weekdays: [.monday, .wednesday, .friday]
        )
        XCTAssertEqual(weekly.toCronExpression(), "15 18 * * 1,3,5")
        let parsedWeekly = VisualCronSchedule.parse(from: weekly.toCronExpression())
        XCTAssertEqual(parsedWeekly, weekly)

        // Sunday normalization (0 and 7 and SUN all map to .sunday)
        let sundayZero = VisualCronSchedule.parse(from: "0 20 * * 0")
        let sundaySeven = VisualCronSchedule.parse(from: "0 20 * * 7")
        let sundayName = VisualCronSchedule.parse(from: "0 20 * * SUN")
        XCTAssertEqual(sundayZero?.weekdays, [.sunday])
        XCTAssertEqual(sundaySeven?.weekdays, [.sunday])
        XCTAssertEqual(sundayName?.weekdays, [.sunday])
        XCTAssertEqual(sundayZero?.toCronExpression(), "0 20 * * 0")

        // Named weekday range MON-FRI
        let monFri = VisualCronSchedule.parse(from: "45 8 * * MON-FRI")
        XCTAssertEqual(monFri?.frequency, .weekdays)
        XCTAssertEqual(monFri?.toCronExpression(), "45 8 * * 1-5")

        // Selecting all 7 days in weekly collapses cleanly to daily '*'
        let allDays = VisualCronSchedule(frequency: .weekly, hour: 7, minute: 0, weekdays: CronWeekday.allWeekdaysSet)
        XCTAssertEqual(allDays.toCronExpression(), "0 7 * * *")
    }

    func testVisualCronRejectsComplexExpressionsForAdvancedFallback() {
        XCTAssertNil(VisualCronSchedule.parse(from: "*/15 * * * *"))
        XCTAssertNil(VisualCronSchedule.parse(from: "0 */2 * * *"))
        XCTAssertNil(VisualCronSchedule.parse(from: "0 9 1 * *"))
        XCTAssertNil(VisualCronSchedule.parse(from: "0 9 * 1 1"))
        XCTAssertNil(VisualCronSchedule.parse(from: "0 9 * * 1-5/2"))
        XCTAssertNil(VisualCronSchedule.parse(from: "61 9 * * *"))
        XCTAssertNil(VisualCronSchedule.parse(from: "0 25 * * *"))
        XCTAssertNil(VisualCronSchedule.parse(from: "invalid"))
    }

    func testVisualCronHumanSummaryBilingual() {
        let sched = VisualCronSchedule(frequency: .weekly, hour: 18, minute: 5, weekdays: [.friday, .monday])
        XCTAssertEqual(sched.humanSummary(chinese: false), "Weekly (Mon, Fri) at 18:05")
        XCTAssertEqual(sched.humanSummary(chinese: true), "每周一、周五 18:05")
    }

    // MARK: - 2. Compact iPhone Diff Gutter & Hunk Navigation Helpers

    func testCompactDiffGutterFormattingAndBreakpoints() {
        XCTAssertTrue(CompactDiffGutterFormatter.shouldUseCompactGutter(viewportWidth: 375))
        XCTAssertTrue(CompactDiffGutterFormatter.shouldUseCompactGutter(viewportWidth: 393))
        XCTAssertFalse(CompactDiffGutterFormatter.shouldUseCompactGutter(viewportWidth: 430))
        XCTAssertFalse(CompactDiffGutterFormatter.shouldUseCompactGutter(viewportWidth: 834))

        XCTAssertTrue(CompactDiffGutterFormatter.defaultWrapCodeLines(viewportWidth: 393))
        XCTAssertFalse(CompactDiffGutterFormatter.defaultWrapCodeLines(viewportWidth: 768))

        let added = SessionDiffLine(id: "1", kind: .addition, text: "+let x = 42", oldLineNumber: nil, newLineNumber: 12)
        let addedFormatted = CompactDiffGutterFormatter.format(line: added)
        XCTAssertEqual(addedFormatted.lineNumberText, "12")
        XCTAssertEqual(addedFormatted.railSymbol, "+")
        XCTAssertEqual(addedFormatted.displayCodeText, "let x = 42")

        let deleted = SessionDiffLine(id: "2", kind: .deletion, text: "-let x = 10", oldLineNumber: 11, newLineNumber: nil)
        let deletedFormatted = CompactDiffGutterFormatter.format(line: deleted)
        XCTAssertEqual(deletedFormatted.lineNumberText, "11")
        XCTAssertEqual(deletedFormatted.railSymbol, "-")
        XCTAssertEqual(deletedFormatted.displayCodeText, "let x = 10")

        let context = SessionDiffLine(id: "3", kind: .context, text: " return x", oldLineNumber: 12, newLineNumber: 13)
        let contextFormatted = CompactDiffGutterFormatter.format(line: context)
        XCTAssertEqual(contextFormatted.lineNumberText, "13")
        XCTAssertEqual(contextFormatted.railSymbol, " ")
        XCTAssertEqual(contextFormatted.displayCodeText, "return x")

        let meta = SessionDiffLine(id: "4", kind: .meta, text: "\\ No newline at end of file", oldLineNumber: nil, newLineNumber: nil)
        let metaFormatted = CompactDiffGutterFormatter.format(line: meta)
        XCTAssertEqual(metaFormatted.lineNumberText, "")
        XCTAssertEqual(metaFormatted.railSymbol, "")
        XCTAssertEqual(metaFormatted.displayCodeText, "\\ No newline at end of file")
    }

    func testFlattenHunkTargetsAcrossMultiFileDiff() {
        let diff = """
        diff --git a/Sources/A.swift b/Sources/A.swift
        --- a/Sources/A.swift
        +++ b/Sources/A.swift
        @@ -1,3 +1,4 @@
         import Foundation
        +let a = 1
        @@ -20,2 +21,3 @@
         func run() {
        +    print(a)
         }
        diff --git a/Sources/B.swift b/Sources/B.swift
        --- a/Sources/B.swift
        +++ b/Sources/B.swift
        @@ -5,2 +5,3 @@
         struct B {
        +    let id = 1
         }
        """
        let files = UnifiedDiffParser.parseFiles(from: diff)
        let targets = CompactDiffGutterFormatter.flattenHunkTargets(files: files)
        XCTAssertEqual(targets.count, 3)
        XCTAssertEqual(targets[0].filePath, "Sources/A.swift")
        XCTAssertEqual(targets[0].fileIndex, 0)
        XCTAssertEqual(targets[0].hunkIndex, 0)
        XCTAssertEqual(targets[1].filePath, "Sources/A.swift")
        XCTAssertEqual(targets[1].hunkIndex, 1)
        XCTAssertEqual(targets[2].filePath, "Sources/B.swift")
        XCTAssertEqual(targets[2].fileIndex, 1)
        XCTAssertEqual(targets[2].hunkIndex, 0)
    }

    // MARK: - 3. Race Arena Overview Matrix Helpers (Blind Mode Safety & Highlights)

    func testRaceOverviewMatrixBlindModeSafetyAndHighlights() {
        let laneA = SessionRaceLaneRecord(
            raceId: "race_1",
            laneId: "lane_a",
            laneIndex: 0,
            label: "Claude Sonnet",
            blindAlias: "Lane A",
            botId: "bot_1",
            sessionId: "sess_a",
            provider: "claude",
            model: "claude-sonnet-4-5",
            status: .active,
            elapsedMs: 12_000,
            totalInputTokens: 4000,
            totalOutputTokens: 1000,
            filesChanged: 3,
            additions: 45,
            deletions: 12
        )
        let laneB = SessionRaceLaneRecord(
            raceId: "race_1",
            laneId: "lane_b",
            laneIndex: 1,
            label: "Codex",
            blindAlias: "Lane B",
            botId: "bot_2",
            sessionId: "sess_b",
            provider: "codex",
            model: "gpt-5.4",
            status: .active,
            elapsedMs: 8_000,
            totalInputTokens: 6000,
            totalOutputTokens: 2000,
            filesChanged: 2,
            additions: 30,
            deletions: 5
        )

        // Blind & unrevealed: MUST anonymize labels & hide modelSummary
        let blindRace = SessionRaceRecord(
            id: "race_1",
            title: "Compare Swift refactor",
            initialPrompt: "Refactor views",
            isolationMode: .autoIsolated,
            blindMode: true,
            blindRevealedAt: nil,
            status: .running,
            lanes: [laneB, laneA]
        )

        let blindRows = RaceOverviewMatrixBuilder.build(for: blindRace)
        XCTAssertEqual(blindRows.map { $0.laneId }, ["lane_a", "lane_b"])
        XCTAssertEqual(blindRows[0].displayLabel, "Lane A")
        XCTAssertNil(blindRows[0].modelSummary)
        XCTAssertEqual(blindRows[1].displayLabel, "Lane B")
        XCTAssertNil(blindRows[1].modelSummary)
        // Lane A has fewer tokens (5000 vs 8000); Lane B is faster (8s vs 12s)
        XCTAssertFalse(blindRows[0].isFastest)
        XCTAssertTrue(blindRows[0].isMostTokenEfficient)
        XCTAssertTrue(blindRows[1].isFastest)
        XCTAssertFalse(blindRows[1].isMostTokenEfficient)
        XCTAssertEqual(blindRows[0].changesFormatted, "3f +45/-12")
        XCTAssertEqual(blindRows[1].changesFormatted, "2f +30/-5")

        // Revealed race: real labels & model summaries appear
        let revealedRace = SessionRaceRecord(
            id: "race_1",
            title: "Compare Swift refactor",
            initialPrompt: "Refactor views",
            isolationMode: .autoIsolated,
            blindMode: true,
            blindRevealedAt: 1_770_000_000_000,
            status: .completed,
            lanes: [laneA, laneB]
        )
        let revealedRows = RaceOverviewMatrixBuilder.build(for: revealedRace)
        XCTAssertEqual(revealedRows[0].displayLabel, "Claude Sonnet")
        XCTAssertNotNil(revealedRows[0].modelSummary)
        XCTAssertTrue(revealedRows[0].modelSummary?.contains("claude") == true)
    }

    // MARK: - 4. Memory Card Auto-Slug & Tag Parsing Helpers

    func testMemoryCardSlugGenerationAndTagParsing() {
        let key1 = MemoryCardSlugHelper.generateKey(from: "Verify Dark Mode Contrast", category: .pitfall)
        XCTAssertEqual(key1, "pitfall.verify-dark-mode-contrast")
        XCTAssertTrue(MemoryCardSummary.isValidKey(key1))

        let key2 = MemoryCardSlugHelper.generateKey(from: "Build iOS Verify")
        XCTAssertEqual(key2, "build.ios-verify")
        XCTAssertTrue(MemoryCardSummary.isValidKey(key2))

        let tags = MemoryCardSlugHelper.parseTags(from: "#iOS, #QA  dev #ios #review #a #b #c #d #e #f")
        XCTAssertEqual(tags.count, 8, "Hub schema caps stageTags at 8 items")
        XCTAssertEqual(Array(tags.prefix(4)), ["ios", "qa", "dev", "review"])
    }

    // MARK: - 5. Non-Force Worktree Commit & Push Guards

    @MainActor
    func testWorktreeCommitAndPushRejectsForceRefspecAndEmptyMessage() async throws {
        let suiteName = "Wave3B2OverhaulTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let store = MultiHubStore(
            keychain: KeychainStore(backing: InMemoryKeychainBacking()),
            biometricGuard: BiometricGuard { _ in .authenticated },
            userDefaults: defaults
        )
        store.loadShowcaseState(
            hubs: [],
            activeHubId: nil,
            connectionStatus: ConnectionStatus(badge: .offline),
            snapshot: CachedHubSnapshot(),
            eventsBySessionId: [:]
        )

        do {
            _ = try await store.commitAndPushWorktree(
                nodeId: "node_mac_studio",
                worktreePath: "/workspace/nous",
                message: "   ",
                branch: "feat/test"
            )
            XCTFail("Expected emptyCommitMessage error")
        } catch let err as WorktreeShipError {
            XCTAssertEqual(err, .emptyCommitMessage)
        }

        do {
            _ = try await store.commitAndPushWorktree(
                nodeId: "node_mac_studio",
                worktreePath: "/workspace/nous",
                message: "feat: valid message",
                branch: "+main"
            )
            XCTFail("Expected forcePushForbidden error for + refspec")
        } catch let err as WorktreeShipError {
            XCTAssertEqual(err, .forcePushForbidden)
        }

        // Showcase non-force commit & push succeeds cleanly
        let res = try await store.commitAndPushWorktree(
            nodeId: "node_mac_studio",
            worktreePath: "/workspace/nous",
            message: "feat(ios): polish readers",
            branch: "feat/ios-wave3b2-overhaul"
        )
        XCTAssertEqual(res.commit.branch, "feat/ios-wave3b2-overhaul")
        XCTAssertEqual(res.push.remote, "origin")
        XCTAssertEqual(res.push.branch, "feat/ios-wave3b2-overhaul")
    }

    @MainActor
    func testWorktreeCommitAndPushRejectsWhenBiometricGuardCancelsOrFails() async {
        let suiteName = "Wave3B2OverhaulTests.bio.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let cancelledStore = MultiHubStore(
            keychain: KeychainStore(backing: InMemoryKeychainBacking()),
            biometricGuard: BiometricGuard { _ in .cancelled },
            userDefaults: defaults
        )
        cancelledStore.loadShowcaseState(
            hubs: [],
            activeHubId: nil,
            connectionStatus: ConnectionStatus(badge: .directLan),
            snapshot: CachedHubSnapshot(),
            eventsBySessionId: [:]
        )
        XCTAssertTrue(cancelledStore.requireFaceIdForHardL2)

        do {
            _ = try await cancelledStore.commitAndPushWorktree(
                nodeId: "node_mac_studio",
                worktreePath: "/workspace/nous",
                message: "feat(ios): guarded commit",
                branch: "feat/ios-biometric-guard"
            )
            XCTFail("Expected WorktreeShipError.biometricCancelled when BiometricGuard cancels")
        } catch let err as WorktreeShipError {
            if case .biometricCancelled(let detail) = err {
                XCTAssertFalse(detail.isEmpty)
            } else {
                XCTFail("Expected .biometricCancelled, got \(err)")
            }
        } catch {
            XCTFail("Unexpected error: \(error)")
        }

        let failedStore = MultiHubStore(
            keychain: KeychainStore(backing: InMemoryKeychainBacking()),
            biometricGuard: BiometricGuard { _ in .failed("Biometry locked out") },
            userDefaults: defaults
        )
        failedStore.loadShowcaseState(
            hubs: [],
            activeHubId: nil,
            connectionStatus: ConnectionStatus(badge: .directLan),
            snapshot: CachedHubSnapshot(),
            eventsBySessionId: [:]
        )

        do {
            _ = try await failedStore.commitAndPushWorktree(
                nodeId: "node_mac_studio",
                worktreePath: "/workspace/nous",
                message: "feat(ios): guarded commit",
                branch: "feat/ios-biometric-guard"
            )
            XCTFail("Expected WorktreeShipError.biometricCancelled when BiometricGuard fails")
        } catch let err as WorktreeShipError {
            XCTAssertEqual(err, .biometricCancelled("Biometry locked out"))
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
    }
}
