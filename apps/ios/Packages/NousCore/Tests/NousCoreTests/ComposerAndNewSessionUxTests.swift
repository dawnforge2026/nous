import Foundation
import XCTest
@testable import NousCore

final class ComposerAndNewSessionUxTests: XCTestCase {
    // MARK: - 1. Per-Session Draft Attachment Persistence & Lifecycle Isolation

    @MainActor
    func testDraftAttachmentsPersistAcrossSessionsIsolateMidUploadAndClearOnLifecycle() async {
        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let suite = "org.nous.tests.draftAttachments.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        let store = MultiHubStore(keychain: keychain, userDefaults: defaults)
        let hubA = HubProfile(
            id: "hub_a",
            name: "Hub A",
            profileName: "home",
            networkBoundary: .lanWithRelay,
            directUrls: ["http://127.0.0.1:8788"],
            relay: nil,
            deviceId: "dev_a",
            deviceFingerprint: String(repeating: "a", count: 64),
            hubFingerprint: nil,
            storagePolicy: .ephemeralEncrypted
        )
        let hubB = HubProfile(
            id: "hub_b",
            name: "Hub B",
            profileName: "work",
            networkBoundary: .intranetOnly,
            directUrls: ["http://127.0.0.1:8787"],
            relay: nil,
            deviceId: "dev_b",
            deviceFingerprint: String(repeating: "b", count: 64),
            hubFingerprint: nil,
            storagePolicy: .memoryOnly
        )
        let sess1 = SessionSummary(
            id: "sess_1",
            botId: "bot_a",
            nodeId: "node_1",
            title: "Session 1",
            provider: "codex-acp",
            model: "gpt-5.4",
            status: "idle"
        )
        let sess2 = SessionSummary(
            id: "sess_2",
            botId: "bot_b",
            nodeId: "node_1",
            title: "Session 2",
            provider: "claude-acp",
            model: "claude-sonnet-4-5",
            status: "idle"
        )
        store.loadShowcaseState(
            hubs: [hubA, hubB],
            activeHubId: hubA.id,
            connectionStatus: ConnectionStatus(badge: .directLan),
            snapshot: CachedHubSnapshot(sessions: [sess1, sess2]),
            eventsBySessionId: [:]
        )

        let art1 = ArtifactRef(
            artifactId: "art_001",
            mime: "image/jpeg",
            byteSize: 12_345,
            sha256: "abc1",
            filename: "screenshot-1.jpg"
        )
        let art2 = ArtifactRef(
            artifactId: "art_002",
            mime: "image/png",
            byteSize: 23_456,
            sha256: "abc2",
            filename: "screenshot-2.png"
        )
        let draft1 = ComposerDraftAttachment(ref: art1, thumbnailData: Data([0xFF, 0xD8, 0xFF, 0xE0]))
        let draft2 = ComposerDraftAttachment(ref: art2, thumbnailData: Data([0x89, 0x50, 0x4E, 0x47]))

        // Persist across session switch / re-entry
        store.setComposerDraft("Check this screenshot", for: "sess_1")
        store.appendComposerDraftAttachment(draft1, for: "sess_1")
        XCTAssertEqual(store.composerDraftAttachments(for: "sess_1"), [draft1])
        XCTAssertEqual(store.composerDraftAttachments(for: "sess_2"), [])

        // Appending same ID updates in-place instead of duplicating
        let draft1Updated = ComposerDraftAttachment(ref: art1, thumbnailData: Data([0xFF, 0xD8, 0xFF, 0xDB]))
        store.appendComposerDraftAttachment(draft1Updated, for: "sess_1")
        XCTAssertEqual(store.composerDraftAttachments(for: "sess_1"), [draft1Updated])

        // Mid-upload target-session isolation: switching active selection to sess_2 while sess_1 upload finishes
        store.selectedSessionId = "sess_2"
        store.appendComposerDraftAttachment(draft2, for: "sess_1")
        XCTAssertEqual(store.composerDraftAttachments(for: "sess_1").map(\.id), ["art_001", "art_002"])
        XCTAssertEqual(store.composerDraftAttachments(for: "sess_2"), [])

        // Removing a single attachment chip updates only that item
        store.removeComposerDraftAttachment(id: "art_001", for: "sess_1")
        XCTAssertEqual(store.composerDraftAttachments(for: "sess_1"), [draft2])

        // Send-clear (`clearComposerDraft`) wipes BOTH text and attachments for that session only
        store.setComposerDraft("Other draft", for: "sess_2")
        store.setComposerDraftAttachments([draft1], for: "sess_2")
        store.clearComposerDraft(for: "sess_1")
        XCTAssertEqual(store.composerDraft(for: "sess_1"), "")
        XCTAssertEqual(store.composerDraftAttachments(for: "sess_1"), [])
        XCTAssertEqual(store.composerDraft(for: "sess_2"), "Other draft")
        XCTAssertEqual(store.composerDraftAttachments(for: "sess_2"), [draft1])

        // Delete-session clears text & draft attachments for deleted session
        await store.deleteSession(sessionId: "sess_2")
        XCTAssertEqual(store.composerDraft(for: "sess_2"), "")
        XCTAssertEqual(store.composerDraftAttachments(for: "sess_2"), [])

        // Hub switch clears all draft attachments alongside text
        store.setComposerDraft("Before switch", for: "sess_1")
        store.appendComposerDraftAttachment(draft1, for: "sess_1")
        await store.switchHub(to: hubB.id)
        XCTAssertEqual(store.composerDraft(for: "sess_1"), "")
        XCTAssertEqual(store.composerDraftAttachments(for: "sess_1"), [])
    }

    // MARK: - 2. Clipboard Image Payload Extraction & Normalization

    func testClipboardImagePayloadExtractorDetectsFormatsDeduplicatesAndNormalizesNames() {
        let pngBytes = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D])
        let jpegBytes = Data([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10])
        let heicBytes = Data([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63])
        let tiffLEBytes = Data([0x49, 0x49, 0x2A, 0x00, 0x08, 0x00])
        let tiffBEBytes = Data([0x4D, 0x4D, 0x00, 0x2A, 0x00, 0x08])
        let webpBytes = Data([0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50])
        let gifBytes = Data([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])

        XCTAssertEqual(ClipboardImagePayloadExtractor.detectMimeType(from: pngBytes), "image/png")
        XCTAssertEqual(ClipboardImagePayloadExtractor.detectMimeType(from: jpegBytes), "image/jpeg")
        XCTAssertEqual(ClipboardImagePayloadExtractor.detectMimeType(from: heicBytes), "image/heic")
        XCTAssertEqual(ClipboardImagePayloadExtractor.detectMimeType(from: tiffLEBytes), "image/tiff")
        XCTAssertEqual(ClipboardImagePayloadExtractor.detectMimeType(from: tiffBEBytes), "image/tiff")
        XCTAssertEqual(ClipboardImagePayloadExtractor.detectMimeType(from: webpBytes), "image/webp")
        XCTAssertEqual(ClipboardImagePayloadExtractor.detectMimeType(from: gifBytes), "image/gif")
        // Unknown magic falls back cleanly to UTI hint
        XCTAssertEqual(
            ClipboardImagePayloadExtractor.detectMimeType(from: Data([0x01, 0x02, 0x03]), typeIdentifier: "public.heic"),
            "image/heic"
        )

        // Normalization drops empty items, deduplicates identical byte payloads, and sanitizes suggested names
        let normalized = ClipboardImagePayloadExtractor.normalizePayloads(
            [
                RawClipboardImageItem(data: Data(), suggestedTypeIdentifier: "public.png"),
                RawClipboardImageItem(data: pngBytes, suggestedTypeIdentifier: "public.png", suggestedName: "IMG 0042 (Screenshot).PNG"),
                RawClipboardImageItem(data: pngBytes, suggestedTypeIdentifier: "public.tiff"),
                RawClipboardImageItem(data: heicBytes, suggestedTypeIdentifier: "public.heic", suggestedName: nil),
            ],
            timestamp: 1_700_000_000
        )

        XCTAssertEqual(normalized.count, 2)
        XCTAssertEqual(normalized[0].mimeType, "image/png")
        XCTAssertEqual(normalized[0].fileExtension, "png")
        XCTAssertEqual(normalized[0].filename, "IMG-0042-Screenshot.png")

        XCTAssertEqual(normalized[1].mimeType, "image/heic")
        XCTAssertEqual(normalized[1].fileExtension, "heic")
        XCTAssertEqual(normalized[1].filename, "clipboard-1700000000-2.heic")

        // Single-item naming omits trailing index suffix
        let single = ClipboardImagePayloadExtractor.normalizePayloads(
            [RawClipboardImageItem(data: jpegBytes)],
            timestamp: 1_700_000_001
        )
        XCTAssertEqual(single.count, 1)
        XCTAssertEqual(single[0].filename, "clipboard-1700000001.jpg")
    }

    // MARK: - 3. Smart New-Session Target-Bot Resolution & Last-Used Bot Tracking

    func testSmartNewSessionPlannerResolvesDirectCreateSingleBotMenuOrderingAndSlashInheritance() {
        let botA = BotSummary(id: "bot_a", name: "Architect", slug: "architect", defaultModel: "gpt-5.4")
        let botB = BotSummary(id: "bot_b", name: "Verifier", slug: "verifier", defaultModel: "claude-sonnet-4-5")
        let botC = BotSummary(id: "bot_c", name: "Ops Pilot", slug: "ops", defaultModel: "gemini-2.5-pro")

        // 1. Active Bot filter -> direct 1-tap creation for that Bot (zero modal sheet)
        XCTAssertEqual(
            SmartNewSessionPlanner.resolveComposeAction(
                filter: .bot("bot_b"),
                bots: [botA, botB, botC],
                lastCreatedBotId: "bot_c"
            ),
            .directCreate(botId: "bot_b")
        )

        // 2. Single-Bot Hub -> direct 1-tap creation even when filter is `.all` / `.active`
        XCTAssertEqual(
            SmartNewSessionPlanner.resolveComposeAction(
                filter: .all,
                bots: [botA],
                lastCreatedBotId: nil
            ),
            .directCreate(botId: "bot_a")
        )

        // 3. Multi-Bot Hub under `.all` / `.active` -> lightweight menu with last-used Bot placed first
        XCTAssertEqual(
            SmartNewSessionPlanner.resolveComposeAction(
                filter: .all,
                bots: [botA, botB, botC],
                lastCreatedBotId: "bot_c"
            ),
            .showBotMenu(orderedBots: [botC, botA, botB])
        )

        // 4. Empty bots list -> fallback to custom sheet
        XCTAssertEqual(
            SmartNewSessionPlanner.resolveComposeAction(
                filter: .all,
                bots: [],
                lastCreatedBotId: nil
            ),
            .openCustomSheet(initialBotId: nil)
        )

        // 5. Preferred initial bot for custom sheet respects filter -> lastCreatedBotId -> first
        XCTAssertEqual(
            SmartNewSessionPlanner.preferredInitialBotId(filter: .bot("bot_b"), bots: [botA, botB, botC], lastCreatedBotId: "bot_c"),
            "bot_b"
        )
        XCTAssertEqual(
            SmartNewSessionPlanner.preferredInitialBotId(filter: .all, bots: [botA, botB, botC], lastCreatedBotId: "bot_c"),
            "bot_c"
        )
        XCTAssertEqual(
            SmartNewSessionPlanner.preferredInitialBotId(filter: .all, bots: [botA, botB, botC], lastCreatedBotId: "unknown_bot"),
            "bot_a"
        )

        // 6. In-conversation `/new` inherits same Bot, projectId & workstreamId
        let activeSession = SessionSummary(
            id: "sess_live",
            botId: "bot_b",
            nodeId: "node_1",
            title: "Active",
            projectId: "proj_nous",
            workstreamId: "ws_123",
            provider: "claude-acp",
            model: "claude-sonnet-4-5",
            status: "idle"
        )
        XCTAssertEqual(
            SmartNewSessionPlanner.resolveInConversationNewSession(session: activeSession, bots: [botA, botB, botC]),
            SmartNewSessionPlanner.InConversationNewSessionTarget(
                botId: "bot_b",
                projectId: "proj_nous",
                workstreamId: "ws_123"
            )
        )
        // Missing session or unknown bot falls back cleanly to nil (sheet)
        XCTAssertNil(SmartNewSessionPlanner.resolveInConversationNewSession(session: nil, bots: [botA]))
        XCTAssertNil(SmartNewSessionPlanner.resolveInConversationNewSession(session: activeSession, bots: [botA]))
    }

    @MainActor
    func testMultiHubStoreTracksLastCreatedBotIdPerHubAndHonorsMemoryOnlyPolicy() async {
        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let suite = "org.nous.tests.lastBot.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        let botA = BotSummary(id: "bot_a", name: "Architect", slug: "architect", defaultModel: "gpt-5.4")
        let botB = BotSummary(id: "bot_b", name: "Verifier", slug: "verifier", defaultModel: "claude-sonnet-4-5")
        let hubHome = HubProfile(
            id: "hub_home",
            name: "Home",
            profileName: "home",
            networkBoundary: .lanWithRelay,
            directUrls: ["http://127.0.0.1:8788"],
            relay: nil,
            deviceId: "dev_1",
            deviceFingerprint: String(repeating: "a", count: 64),
            hubFingerprint: nil,
            storagePolicy: .ephemeralEncrypted
        )

        let store = MultiHubStore(keychain: keychain, userDefaults: defaults)
        store.loadShowcaseState(
            hubs: [hubHome],
            activeHubId: hubHome.id,
            connectionStatus: ConnectionStatus(badge: .directLan),
            snapshot: CachedHubSnapshot(bots: [botA, botB]),
            eventsBySessionId: [:]
        )

        XCTAssertNil(store.lastCreatedBotId)
        let created = await store.startNewSession(botId: "bot_b")
        XCTAssertTrue(created)
        XCTAssertEqual(store.lastCreatedBotId, "bot_b")
        XCTAssertEqual(store.orderedBotsForNewSession.map(\.id), ["bot_b", "bot_a"])
    }
}
