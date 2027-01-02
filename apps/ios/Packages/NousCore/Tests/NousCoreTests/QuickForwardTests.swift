import Foundation
import XCTest
@testable import NousCore

private final class QuickForwardMockTransport: HubTransport, @unchecked Sendable {
    let transportKind: ConnectionBadge = .directLan
    let endpointDescription: String

    private let lock = NSLock()
    private var _requests: [(method: String, path: String, body: String?)] = []
    private var _uploads: [(filename: String?, mimeType: String, sessionId: String?, byteCount: Int)] = []
    private var _closeCount: Int = 0
    private let handler: @Sendable (String, String, Data?) throws -> HubHttpResponse

    var requests: [(method: String, path: String, body: String?)] {
        lock.withLock { _requests }
    }

    var uploads: [(filename: String?, mimeType: String, sessionId: String?, byteCount: Int)] {
        lock.withLock { _uploads }
    }

    var closeCount: Int {
        lock.withLock { _closeCount }
    }

    init(
        endpointDescription: String = "http://127.0.0.1:8787",
        handler: @escaping @Sendable (String, String, Data?) throws -> HubHttpResponse
    ) {
        self.endpointDescription = endpointDescription
        self.handler = handler
    }

    func request(
        method: String,
        path: String,
        headers: [String: String],
        body: Data?,
        timeoutSeconds: TimeInterval
    ) async throws -> HubHttpResponse {
        let bodyText = body.flatMap { String(data: $0, encoding: .utf8) }
        lock.withLock {
            _requests.append((method, path, bodyText))
        }
        return try handler(method, path, body)
    }

    func openUiEventStream(
        activeSessionId: String?,
        ephemeralMode: UiWsEphemeralMode,
        onFrame: @escaping @Sendable (UiWsFrame) -> Void,
        onClose: @escaping @Sendable (Int, String) -> Void
    ) async throws -> UiEventStreamHandle {
        UiEventStreamHandle(updateSubscription: { _, _ in }, close: {})
    }

    func uploadArtifact(
        data: Data,
        mimeType: String,
        sessionId: String?,
        filename: String?
    ) async throws -> ArtifactUploadResponse {
        lock.withLock {
            _uploads.append((filename, mimeType, sessionId, data.count))
        }
        let artifactId = "art_\(UUID().uuidString.prefix(8))"
        let artifact = ArtifactMeta(
            id: artifactId,
            mimeType: mimeType,
            byteSize: data.count,
            sha256: "deadbeef",
            sessionId: sessionId,
            createdAt: 1000
        )
        return ArtifactUploadResponse(
            artifact: artifact,
            token: "tok_art",
            downloadUrl: "/api/v1/artifacts/\(artifactId)"
        )
    }

    func ping(timeoutSeconds: TimeInterval) async throws -> Int { 4 }

    func close() async {
        lock.withLock { _closeCount += 1 }
    }
}

final class QuickForwardTests: XCTestCase {

    // MARK: - 1. SharedPostNormalizer Tests

    func testXiaohongshuNormalizerPreservesXsecTokensAndStripsWrapper() {
        let raw = """
        一篇讲透本地 AI Agent OS 架构的实战笔记 https://www.xiaohongshu.com/explore/67a1234567890abcdef12345?xsec_token=ABcDeF%2B123%2F456%3D&xsec_source=pc_feed&utm_source=share&xhsshare=CopyLink&appuid=999 复制本条信息，打开【小红书】App查看精彩内容！
        """
        let post = SharedPostNormalizer.normalize(rawText: raw, userNote: "看看安全模型")
        XCTAssertEqual(post.platform, .xiaohongshu)
        XCTAssertNotNil(post.canonicalURL)
        XCTAssertTrue(post.canonicalURL?.contains("xsec_token=ABcDeF%2B123%2F456%3D") == true)
        XCTAssertTrue(post.canonicalURL?.contains("xsec_source=pc_feed") == true)
        XCTAssertFalse(post.canonicalURL?.contains("utm_source") == true)
        XCTAssertFalse(post.canonicalURL?.contains("xhsshare") == true)
        XCTAssertFalse(post.canonicalURL?.contains("appuid") == true)
        XCTAssertEqual(post.title, "一篇讲透本地 AI Agent OS 架构的实战笔记")
        XCTAssertFalse(post.title.contains("复制本条信息"))
        XCTAssertEqual(post.userNote, "看看安全模型")
        XCTAssertTrue(post.sessionTitle.hasPrefix("[Xiaohongshu] "))
        XCTAssertLessThanOrEqual(post.sessionTitle.count, 64)
    }

    func testXiaohongshuShortlinkAndEmojiBoilerplate() {
        let raw = "89 架构师发布了一篇小红书笔记，快来看吧！ 😆 Ab12Cd34Ef 😆 http://xhslink.com/a/Xyz98765，复制本条信息，打开【小红书】App查看精彩内容！"
        let post = SharedPostNormalizer.normalize(rawText: raw)
        XCTAssertEqual(post.platform, .xiaohongshu)
        XCTAssertEqual(post.canonicalURL, "http://xhslink.com/a/Xyz98765")
        XCTAssertFalse(post.title.contains("复制本条信息"))
        XCTAssertFalse(post.title.contains("😆"))
    }

    func testBilibiliStripsTrackingAndPreservesTimestamp() {
        let raw = "【深度拆解 Rust 异步运行时】 https://b23.tv/abc123?spm_id_from=333.1007.0.0&vd_source=deadbeef&t=125&p=2 -哔哩哔哩"
        let post = SharedPostNormalizer.normalize(rawText: raw)
        XCTAssertEqual(post.platform, .bilibili)
        XCTAssertEqual(post.canonicalURL, "https://b23.tv/abc123?t=125&p=2")
        XCTAssertEqual(post.title, "深度拆解 Rust 异步运行时")
        XCTAssertTrue(post.sessionTitle.hasPrefix("[Bilibili] "))
    }

    func testXStripsTrackingParams() {
        let post = SharedPostNormalizer.normalize(
            rawURL: "https://x.com/karpathy/status/1899999999?s=20&t=AbCdEf123456&utm_source=twitter&ref_src=twsrc",
            rawText: "Great thread on LLM evals"
        )
        XCTAssertEqual(post.platform, .x)
        XCTAssertEqual(post.canonicalURL, "https://x.com/karpathy/status/1899999999")
        XCTAssertEqual(post.title, "Great thread on LLM evals")
        XCTAssertEqual(post.sessionTitle, "[X] Great thread on LLM evals")
    }

    func testWeChatPreservesFunctionalParamsAndStripsTracking() {
        let rawURL = "https://mp.weixin.qq.com/s?__biz=MzA1&mid=2650&idx=1&sn=abcd1234&chksm=999&scene=21&mpshare=1&srcid=0102&sharer_shareinfo=xyz#rd"
        let post = SharedPostNormalizer.normalize(rawURL: rawURL, rawText: "深度复盘文章")
        XCTAssertEqual(post.platform, .wechat)
        XCTAssertEqual(post.canonicalURL, "https://mp.weixin.qq.com/s?__biz=MzA1&mid=2650&idx=1&sn=abcd1234")
        XCTAssertEqual(post.title, "深度复盘文章")
    }

    func testYouTubeRedditGitHubHackerNewsArXivAndGenericWeb() {
        let yt = SharedPostNormalizer.normalize(
            rawURL: "https://youtu.be/dQw4w9WgXcQ?si=shareId123&t=92&utm_medium=social&feature=shared"
        )
        XCTAssertEqual(yt.platform, .youtube)
        XCTAssertEqual(yt.canonicalURL, "https://youtu.be/dQw4w9WgXcQ?t=92")

        let reddit = SharedPostNormalizer.normalize(
            rawURL: "https://www.reddit.com/r/LocalLLaMA/comments/1abc23/quantization_benchmarks/?utm_source=share&share_id=xyz"
        )
        XCTAssertEqual(reddit.platform, .reddit)
        XCTAssertEqual(reddit.canonicalURL, "https://www.reddit.com/r/LocalLLaMA/comments/1abc23/quantization_benchmarks/")

        let gh = SharedPostNormalizer.normalize(
            rawURL: "https://github.com/dawnforge2026/nous?utm_campaign=launch&fbclid=12345"
        )
        XCTAssertEqual(gh.platform, .github)
        XCTAssertEqual(gh.canonicalURL, "https://github.com/dawnforge2026/nous")
        XCTAssertEqual(gh.title, "dawnforge2026/nous")

        let hn = SharedPostNormalizer.normalize(
            rawURL: "https://news.ycombinator.com/item?id=42000001&utm_source=rss"
        )
        XCTAssertEqual(hn.platform, .hackerNews)
        XCTAssertEqual(hn.canonicalURL, "https://news.ycombinator.com/item?id=42000001")

        let arxiv = SharedPostNormalizer.normalize(
            rawURL: "https://arxiv.org/abs/2601.01234?utm_source=feed"
        )
        XCTAssertEqual(arxiv.platform, .arxiv)
        XCTAssertEqual(arxiv.canonicalURL, "https://arxiv.org/abs/2601.01234")
        XCTAssertEqual(arxiv.title, "arXiv:2601.01234")

        let web = SharedPostNormalizer.normalize(
            rawURL: "https://example.org/blog/swift-6-concurrency?fbclid=abc&igshid=def&share_token=ghi&page=2"
        )
        XCTAssertEqual(web.platform, .web)
        XCTAssertEqual(web.canonicalURL, "https://example.org/blog/swift-6-concurrency?page=2")
    }

    func testMalformedAndEmptyInputsNeverCrash() {
        let empty = SharedPostNormalizer.normalize(rawURL: "   ", rawText: "\n\t", userNote: nil)
        XCTAssertTrue(empty.isEmpty)
        XCTAssertNil(empty.canonicalURL)

        let broken = SharedPostNormalizer.normalize(rawURL: "http://", rawText: "https://[invalid-host just plain text")
        XCTAssertFalse(broken.isEmpty)
        XCTAssertNil(broken.canonicalURL)
        XCTAssertEqual(broken.platform, .web)

        let longTitle = String(repeating: "A", count: 120)
        let bounded = SharedPostNormalizer.formatSessionTitle(platform: .github, title: longTitle)
        XCTAssertLessThanOrEqual(bounded.count, 64)
        XCTAssertTrue(bounded.hasPrefix("[GitHub] "))
    }

    func testPromptTemplatesForAllActionsBilingual() {
        let post = SharedPostNormalizer.normalize(
            rawURL: "https://x.com/user/status/42?s=20",
            rawText: "Agent memory architecture tradeoffs",
            userNote: "Focus on SQLite WAL"
        )

        let summaryEn = SharedPostNormalizer.composePrompt(post: post, action: .quickSummary, isChinese: false)
        XCTAssertTrue(summaryEn.contains("3-line TL;DR"))
        XCTAssertTrue(summaryEn.contains("Epistemic Confidence"))
        XCTAssertTrue(summaryEn.contains("https://x.com/user/status/42"))
        XCTAssertTrue(summaryEn.contains("Focus on SQLite WAL"))

        let deepDiveZh = SharedPostNormalizer.composePrompt(post: post, action: .deepDive, isChinese: true)
        XCTAssertTrue(deepDiveZh.contains("多源深挖"))
        XCTAssertTrue(deepDiveZh.contains("15 分钟"))

        let devilEn = SharedPostNormalizer.composePrompt(post: post, action: .devilsAdvocate, isChinese: false)
        XCTAssertTrue(devilEn.contains("2 weakest implicit assumptions"))

        let saveZh = SharedPostNormalizer.composePrompt(post: post, action: .saveOnly, isChinese: true)
        XCTAssertTrue(saveZh.contains("2 句话"))

        let raw = SharedPostNormalizer.composePrompt(post: post, action: .raw, isChinese: false)
        XCTAssertTrue(raw.contains("https://x.com/user/status/42"))
        XCTAssertTrue(raw.contains("Focus on SQLite WAL"))
        XCTAssertFalse(raw.contains("3-line TL;DR"))
    }

    // MARK: - 2. QuickForwardPreferences Persistence & Defaults

    func testQuickForwardPreferencesDefaultsPersistenceAndAppGroupMirror() throws {
        let primarySuite = "QuickForwardPrefsPrimary.\(UUID().uuidString)"
        let sharedSuite = "QuickForwardPrefsShared.\(UUID().uuidString)"
        let primaryDefaults = try XCTUnwrap(UserDefaults(suiteName: primarySuite))
        let sharedDefaults = try XCTUnwrap(UserDefaults(suiteName: sharedSuite))
        defer {
            primaryDefaults.removePersistentDomain(forName: primarySuite)
            sharedDefaults.removePersistentDomain(forName: sharedSuite)
        }

        // Fresh defaults match spec: quickSummary, smart, autoSendFromShare = true
        let initial = QuickForwardPreferencesStore.load(defaults: primaryDefaults, sharedDefaults: nil)
        XCTAssertEqual(initial.defaultAction, .quickSummary)
        XCTAssertEqual(initial.sessionStrategy, .smart)
        XCTAssertTrue(initial.autoSendFromShare)
        XCTAssertFalse(initial.hasDefaultTarget)

        // Works cleanly without App Group (`sharedDefaults: nil`)
        let noGroupPrefs = QuickForwardPreferences(
            defaultHubId: "hub_home",
            defaultBotId: "bot_reader",
            defaultAction: .deepDive,
            sessionStrategy: .alwaysNew,
            autoSendFromShare: false
        )
        QuickForwardPreferencesStore.save(noGroupPrefs, defaults: primaryDefaults, sharedDefaults: nil)
        XCTAssertEqual(
            QuickForwardPreferencesStore.load(defaults: primaryDefaults, sharedDefaults: nil),
            noGroupPrefs
        )
        XCTAssertEqual(
            QuickForwardPreferencesStore.loadMirroredOrDefault(sharedDefaults: nil).defaultAction,
            .quickSummary
        )

        // Mirrors cleanly when optional App Group sharedDefaults IS configured
        QuickForwardPreferencesStore.save(noGroupPrefs, defaults: primaryDefaults, sharedDefaults: sharedDefaults)
        XCTAssertEqual(
            QuickForwardPreferencesStore.loadMirroredOrDefault(sharedDefaults: sharedDefaults),
            noGroupPrefs
        )
    }

    // MARK: - 3. Deep Link Round-Trip & Backward Compatibility

    func testShareDeepLinkExtendedQueryParamsAndLegacyCompatibility() throws {
        let url = NousDeepLink.shareURL(
            text: "Interesting post",
            url: "https://x.com/user/status/99",
            note: "Check benchmarks",
            handoffId: "ho_123",
            hubId: "hub_home",
            botId: "bot_research",
            action: .devilsAdvocate,
            autoSend: true,
            source: "clipboard"
        )
        guard case .share(let route) = NousDeepLink.parse(url) else {
            return XCTFail("Expected .share deep link")
        }
        XCTAssertEqual(route.text, "Interesting post")
        XCTAssertEqual(route.url, "https://x.com/user/status/99")
        XCTAssertEqual(route.note, "Check benchmarks")
        XCTAssertEqual(route.handoffId, "ho_123")
        XCTAssertEqual(route.hubId, "hub_home")
        XCTAssertEqual(route.botId, "bot_research")
        XCTAssertEqual(route.action, .devilsAdvocate)
        XCTAssertEqual(route.autoSend, true)
        XCTAssertEqual(route.source, "clipboard")

        // Legacy URL without new parameters still parses cleanly
        let legacyUrl = try XCTUnwrap(URL(string: "nous://share?url=https://example.org/doc&note=Read&hub=hub_1"))
        guard case .share(let legacyRoute) = NousDeepLink.parse(legacyUrl) else {
            return XCTFail("Expected legacy .share route")
        }
        XCTAssertEqual(legacyRoute.url, "https://example.org/doc")
        XCTAssertEqual(legacyRoute.note, "Read")
        XCTAssertEqual(legacyRoute.hubId, "hub_1")
        XCTAssertNil(legacyRoute.botId)
        XCTAssertNil(legacyRoute.action)
        XCTAssertNil(legacyRoute.autoSend)
        XCTAssertNil(legacyRoute.source)
    }

    // MARK: - 4. MultiHubStore.dispatchQuickForward Cross-Hub & Smart Session Strategy

    @MainActor
    func testCrossHubDispatchDoesNotClobberActiveHubAndSmartSessionReusesDailyInbox() async throws {
        let suiteName = "QuickForwardMultiHub.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("nous-qf-test-\(UUID().uuidString)", isDirectory: true)
        let cache = EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain)
        let outbox = EncryptedOfflineOutbox(baseDirectory: tmpDir, keychain: keychain)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let hubWork = HubProfile(
            id: "hub_work",
            name: "Work Hub",
            profileName: "work",
            networkBoundary: .lan,
            directUrls: ["http://127.0.0.1:8787"],
            relay: nil,
            deviceId: "dev_work",
            deviceFingerprint: "fp_work",
            hubFingerprint: "hfp_work",
            storagePolicy: .memoryOnly
        )
        let hubHome = HubProfile(
            id: "hub_home",
            name: "Home Hub",
            profileName: "home",
            networkBoundary: .lan,
            directUrls: ["http://127.0.0.1:8788"],
            relay: nil,
            deviceId: "dev_home",
            deviceFingerprint: "fp_home",
            hubFingerprint: "hfp_home",
            storagePolicy: .memoryOnly
        )

        // Seed two paired Hubs in UserDefaults; active Hub is `hub_work`.
        defaults.set(try JSONEncoder().encode([hubWork, hubHome]), forKey: "nous.ios.hubs.v1")
        defaults.set(hubWork.id, forKey: "nous.ios.activeHubId.v1")
        try keychain.saveDeviceToken("tok_work", hubId: hubWork.id)
        try keychain.saveDeviceToken("tok_home", hubId: hubHome.id)

        let fixedDate = Date(timeIntervalSince1970: 1_798_848_000) // Deterministic day
        let expectedInboxTitle = SharedPostNormalizer.dailyInboxTitle(for: fixedDate)

        // Seed Home Hub cache with bot + existing active daily inbox session + archived duplicate
        let homeBot = BotSummary(id: "bot_home_reader", name: "Reader Bot", slug: "reader")
        let archivedInbox = SessionSummary(
            id: "sess_inbox_archived",
            botId: homeBot.id,
            nodeId: "node_home",
            title: expectedInboxTitle,
            archived: true,
            updatedAt: 2000
        )
        let activeInbox = SessionSummary(
            id: "sess_inbox_today",
            botId: homeBot.id,
            nodeId: "node_home",
            title: expectedInboxTitle,
            archived: false,
            updatedAt: 1000
        )
        let homeBootstrapJSON = """
        {
          "latestSyncSeq": 10,
          "bots": [{ "id": "bot_home_reader", "slug": "reader", "name": "Reader Bot" }],
          "nodes": [],
          "projects": [],
          "workstreams": [],
          "sessions": [
            {
              "id": "sess_inbox_archived",
              "botId": "bot_home_reader",
              "nodeId": "node_home",
              "rootSessionId": "sess_inbox_archived",
              "title": "\(expectedInboxTitle)",
              "provider": "codex-acp",
              "model": "gpt-5.4",
              "generation": 1,
              "status": "idle",
              "turnCount": 1,
              "stepCount": 1,
              "totalInputTokens": 10,
              "totalCachedTokens": 0,
              "totalOutputTokens": 10,
              "archived": true,
              "pinned": false,
              "createdAt": 1000,
              "updatedAt": 2000
            },
            {
              "id": "sess_inbox_today",
              "botId": "bot_home_reader",
              "nodeId": "node_home",
              "rootSessionId": "sess_inbox_today",
              "title": "\(expectedInboxTitle)",
              "provider": "codex-acp",
              "model": "gpt-5.4",
              "generation": 1,
              "status": "idle",
              "turnCount": 1,
              "stepCount": 1,
              "totalInputTokens": 10,
              "totalCachedTokens": 0,
              "totalOutputTokens": 10,
              "archived": false,
              "pinned": false,
              "createdAt": 1000,
              "updatedAt": 1000
            }
          ],
          "inbox": { "pendingApprovals": [], "pendingDecisions": [], "failedJobs": [], "offlineNodes": [] }
        }
        """

        try await cache.saveSnapshot(
            CachedHubSnapshot(latestSyncSeq: 10, bots: [homeBot], sessions: [archivedInbox, activeInbox]),
            hubId: hubHome.id,
            policy: .memoryOnly
        )

        let homeTransport = QuickForwardMockTransport(endpointDescription: "http://127.0.0.1:8788") { method, path, body in
            if method == "GET" && path == "/api/v1/bootstrap?view=mobile" {
                return HubHttpResponse(status: 200, headers: [:], body: Data(homeBootstrapJSON.utf8))
            }
            if method == "POST" && path == "/api/v1/sessions" {
                let title = (try? JSONSerialization.jsonObject(with: body ?? Data()) as? [String: Any])?["title"] as? String ?? "New"
                let json = """
                {
                  "session": {
                    "id": "sess_home_new_1",
                    "botId": "bot_home_reader",
                    "nodeId": "node_home",
                    "rootSessionId": "sess_home_new_1",
                    "title": \(String(data: try JSONEncoder().encode(title), encoding: .utf8)!),
                    "provider": "codex-acp",
                    "model": "gpt-5.4",
                    "generation": 1,
                    "status": "idle",
                    "turnCount": 0,
                    "stepCount": 0,
                    "totalInputTokens": 0,
                    "totalCachedTokens": 0,
                    "totalOutputTokens": 0,
                    "archived": false,
                    "pinned": false,
                    "createdAt": 3000,
                    "updatedAt": 3000
                  }
                }
                """
                return HubHttpResponse(status: 200, headers: [:], body: Data(json.utf8))
            }
            if method == "PATCH" && path.hasPrefix("/api/v1/sessions/") {
                let json = """
                {
                  "session": {
                    "id": "sess_home_new_1",
                    "botId": "bot_home_reader",
                    "nodeId": "node_home",
                    "rootSessionId": "sess_home_new_1",
                    "title": "[X] Benchmark thread",
                    "provider": "codex-acp",
                    "model": "gpt-5.4",
                    "generation": 1,
                    "status": "idle",
                    "turnCount": 0,
                    "stepCount": 0,
                    "totalInputTokens": 0,
                    "totalCachedTokens": 0,
                    "totalOutputTokens": 0,
                    "archived": false,
                    "pinned": false,
                    "createdAt": 3000,
                    "updatedAt": 3000
                  }
                }
                """
                return HubHttpResponse(status: 200, headers: [:], body: Data(json.utf8))
            }
            if method == "POST" && path.hasSuffix("/turns") {
                let sid = path.split(separator: "/").dropLast().last.map(String.init) ?? "sess_home_new_1"
                let json = """
                {
                  "deduplicated": false,
                  "sessionId": "\(sid)",
                  "rolledOverFrom": null,
                  "runId": "run_1",
                  "jobId": "job_1",
                  "turnIndex": 1,
                  "generation": 1
                }
                """
                return HubHttpResponse(status: 200, headers: [:], body: Data(json.utf8))
            }
            return HubHttpResponse(status: 404, headers: [:], body: Data())
        }

        let store = MultiHubStore(
            keychain: keychain,
            cacheStore: cache,
            offlineOutbox: outbox,
            userDefaults: defaults
        )
        store.selectedSessionId = "sess_work_foreground"
        store.selectedTab = .sessions
        store.quickForwardPreferences = QuickForwardPreferences(
            defaultHubId: hubHome.id,
            defaultBotId: homeBot.id,
            defaultAction: .quickSummary,
            sessionStrategy: .smart,
            autoSendFromShare: true
        )
        store.transientTransportFactory = { hub, _, _ in
            XCTAssertEqual(hub.id, hubHome.id)
            return (homeTransport, { await homeTransport.close() })
        }

        // Case A: `.quickSummary` under `.smart` creates a dedicated `[X]` session + tags `shared-capture`,
        // uploads attachment, and tears down transient transport without clobbering `hub_work` or `sess_work_foreground`.
        let fakeJpeg = Data([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10])
        let summaryOutcome = await store.dispatchQuickForward(
            QuickForwardInput(
                rawURL: "https://x.com/karpathy/status/42?s=20&t=track",
                rawText: "Benchmark thread",
                attachments: [QuickForwardAttachment(data: fakeJpeg, filename: "shot.jpg", mimeType: "image/jpeg")],
                action: .quickSummary,
                now: fixedDate
            ),
            isChinese: false
        )

        guard case .dispatched(let hubId, let hubName, let botId, let botName, let sid, let reused, let platform, let action, let title) = summaryOutcome else {
            return XCTFail("Expected .dispatched, got \(summaryOutcome)")
        }
        XCTAssertEqual(hubId, hubHome.id)
        XCTAssertEqual(hubName, "Home Hub")
        XCTAssertEqual(botId, homeBot.id)
        XCTAssertEqual(botName, "Reader Bot")
        XCTAssertEqual(sid, "sess_home_new_1")
        XCTAssertFalse(reused)
        XCTAssertEqual(platform, .x)
        XCTAssertEqual(action, .quickSummary)
        XCTAssertEqual(title, "[X] Benchmark thread")

        // Foreground Hub & open session MUST remain completely untouched!
        XCTAssertEqual(store.activeHubId, hubWork.id)
        XCTAssertEqual(store.selectedSessionId, "sess_work_foreground")
        XCTAssertEqual(homeTransport.closeCount, 1)
        XCTAssertEqual(homeTransport.uploads.count, 1)
        XCTAssertTrue(homeTransport.requests.contains(where: { $0.method == "PATCH" && $0.path == "/api/v1/sessions/sess_home_new_1" && ($0.body?.contains("shared-capture") == true) }))

        // Case B: `.saveOnly` under `.smart` reuses today's active `Inbox · YYYY-MM-DD` session (ignoring archived one).
        let saveOutcome = await store.dispatchQuickForward(
            QuickForwardInput(
                rawURL: "https://github.com/dawnforge2026/nous?utm_source=x",
                action: .saveOnly,
                now: fixedDate
            ),
            isChinese: true
        )
        guard case .dispatched(_, _, _, _, let saveSid, let saveReused, let savePlatform, let saveAction, let saveTitle) = saveOutcome else {
            return XCTFail("Expected .dispatched for saveOnly, got \(saveOutcome)")
        }
        XCTAssertEqual(saveSid, "sess_inbox_today")
        XCTAssertTrue(saveReused)
        XCTAssertEqual(savePlatform, .github)
        XCTAssertEqual(saveAction, .saveOnly)
        XCTAssertEqual(saveTitle, expectedInboxTitle)
        XCTAssertEqual(store.activeHubId, hubWork.id)
        XCTAssertEqual(store.selectedSessionId, "sess_work_foreground")
        XCTAssertEqual(homeTransport.closeCount, 2)
        XCTAssertTrue(homeTransport.requests.contains(where: { $0.method == "POST" && $0.path == "/api/v1/sessions/sess_inbox_today/turns" }))

        // Case C: Per-Hub bot lookup works on non-active Hub without switching `activeHubId`
        let cached = await store.cachedBots(forHubId: hubHome.id)
        XCTAssertEqual(cached.map(\.id), [homeBot.id])
        let refreshed = await store.refreshBots(forHubId: hubHome.id)
        XCTAssertEqual(refreshed.map(\.id), [homeBot.id])
        XCTAssertEqual(store.activeHubId, hubWork.id)
    }

    @MainActor
    func testDispatchQuickForwardOfflineQueuesIntoOutboxWhenReusingCachedDailyInbox() async throws {
        let suiteName = "QuickForwardOffline.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("nous-qf-offline-\(UUID().uuidString)", isDirectory: true)
        let cache = EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain)
        let outbox = EncryptedOfflineOutbox(baseDirectory: tmpDir, keychain: keychain)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let hubA = HubProfile(
            id: "hub_a", name: "Hub A", profileName: "a", networkBoundary: .lan,
            directUrls: ["http://127.0.0.1:8787"], relay: nil,
            deviceId: "dev_a", deviceFingerprint: "fp_a", hubFingerprint: "hfp_a", storagePolicy: .memoryOnly
        )
        let hubB = HubProfile(
            id: "hub_b", name: "Hub B", profileName: "b", networkBoundary: .lan,
            directUrls: ["http://127.0.0.1:8788"], relay: nil,
            deviceId: "dev_b", deviceFingerprint: "fp_b", hubFingerprint: "hfp_b", storagePolicy: .memoryOnly
        )
        defaults.set(try JSONEncoder().encode([hubA, hubB]), forKey: "nous.ios.hubs.v1")
        defaults.set(hubA.id, forKey: "nous.ios.activeHubId.v1")

        let fixedDate = Date(timeIntervalSince1970: 1_798_848_000)
        let inboxTitle = SharedPostNormalizer.dailyInboxTitle(for: fixedDate)
        let botB = BotSummary(id: "bot_b", name: "Reader", slug: "reader")
        let inboxSession = SessionSummary(
            id: "sess_b_inbox",
            botId: botB.id,
            nodeId: "node_b",
            title: inboxTitle,
            archived: false,
            updatedAt: 5000
        )
        try await cache.saveSnapshot(
            CachedHubSnapshot(latestSyncSeq: 1, bots: [botB], sessions: [inboxSession]),
            hubId: hubB.id,
            policy: .memoryOnly
        )

        let store = MultiHubStore(
            keychain: keychain,
            cacheStore: cache,
            offlineOutbox: outbox,
            userDefaults: defaults
        )
        store.quickForwardPreferences = QuickForwardPreferences(
            defaultHubId: hubB.id,
            defaultBotId: botB.id,
            defaultAction: .saveOnly,
            sessionStrategy: .smart
        )
        store.transientTransportFactory = { _, _, _ in
            throw HubTransportError.disconnected("Target Hub unreachable")
        }

        let outcome = await store.dispatchQuickForward(
            QuickForwardInput(rawURL: "https://example.org/article", action: .saveOnly, now: fixedDate)
        )
        guard case .queuedOffline(let queuedHubId, _, let botName, let sid, _, _) = outcome else {
            return XCTFail("Expected .queuedOffline, got \(outcome)")
        }
        XCTAssertEqual(queuedHubId, hubB.id)
        XCTAssertEqual(botName, "Reader")
        XCTAssertEqual(sid, "sess_b_inbox")

        let pending = try await outbox.list(hubId: hubB.id, policy: .memoryOnly)
        XCTAssertEqual(pending.count, 1)
        XCTAssertEqual(pending.first?.sessionId, "sess_b_inbox")
    }

    @MainActor
    func testDispatchQuickForwardNeverDumpsToUnrelatedActiveHubWhenTargetNotConfigured() async throws {
        let suiteName = "QuickForwardNoFallback.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let hubA = HubProfile(
            id: "hub_a", name: "Hub A", profileName: "a", networkBoundary: .lan,
            directUrls: ["http://127.0.0.1:8787"], relay: nil,
            deviceId: "dev_a", deviceFingerprint: "fp_a", hubFingerprint: "hfp_a", storagePolicy: .memoryOnly
        )
        defaults.set(try JSONEncoder().encode([hubA]), forKey: "nous.ios.hubs.v1")
        defaults.set(hubA.id, forKey: "nous.ios.activeHubId.v1")

        let store = MultiHubStore(
            keychain: KeychainStore(backing: InMemoryKeychainBacking()),
            userDefaults: defaults
        )

        // When `requireConfiguredTarget = true` and no default Hub/Bot is saved, return `.targetNotConfigured`.
        let outcome = await store.dispatchQuickForward(
            QuickForwardInput(rawURL: "https://example.org/test", requireConfiguredTarget: true)
        )
        XCTAssertEqual(outcome, .targetNotConfigured)

        // When a defaultHubId points to a non-existent/deleted Hub, NEVER fall back to activeHub!
        store.quickForwardPreferences = QuickForwardPreferences(
            defaultHubId: "hub_deleted",
            defaultBotId: "bot_deleted"
        )
        let missingDefaultOutcome = await store.dispatchQuickForward(
            QuickForwardInput(rawURL: "https://example.org/test", requireConfiguredTarget: false)
        )
        XCTAssertEqual(missingDefaultOutcome, .targetNotConfigured)
    }

    // MARK: - 5. Share Extension openHostApp ABI & Responder-Chain Safety Guard

    func testShareExtensionOpenHostAppDistinguishesUIApplicationAndUISceneSafely() throws {
        // QuickForwardTests.swift -> NousCoreTests -> Tests -> NousCore -> Packages -> apps/ios
        let iosRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let vcURL = iosRoot
            .appendingPathComponent("NousShareExtension")
            .appendingPathComponent("NousShareViewController.swift")
        let source = try String(contentsOf: vcURL, encoding: .utf8)

        // 1. Must explicitly separate Pass 1 (UIApplication + NSDictionary) and Pass 2 (UIScene + UIScene.OpenExternalURLOptions)
        let appPassRange = try XCTUnwrap(source.range(of: "if current is UIApplication"))
        let scenePassRange = try XCTUnwrap(source.range(of: "if current is UIScene"))
        XCTAssertLessThan(
            appPassRange.lowerBound,
            scenePassRange.lowerBound,
            "openHostApp must prefer UIApplication responder before falling back to UIScene"
        )
        XCTAssertTrue(source.contains("typealias AppOpenURLFunc = @convention(c)"))
        XCTAssertTrue(source.contains("NSDictionary,"))
        XCTAssertTrue(source.contains("NSDictionary()"))
        XCTAssertTrue(source.contains("typealias SceneOpenURLFunc = @convention(c)"))
        XCTAssertTrue(source.contains("UIScene.OpenExternalURLOptions"))
        XCTAssertTrue(source.contains("UIScene.OpenExternalURLOptions()"))

        // 2. ObjC block ABI safety: completion parameter must be @convention(block), never a raw Swift closure
        XCTAssertTrue(source.contains("(@convention(block) (Bool) -> Void)?"))
        XCTAssertFalse(
            source.contains("NSDictionary, ((Bool) -> Void)?"),
            "Passing a raw Swift closure to @convention(c) ObjC openURL:options:completionHandler: is ABI-unsafe"
        )

        // 3. No premature synchronous completeRequest race & double-submit guard
        XCTAssertTrue(source.contains("onOpenAndComplete"))
        XCTAssertTrue(source.contains("isSubmitting"))
        XCTAssertFalse(
            source.contains("onOpenURL(deepLink)\n        onComplete()"),
            "completeRequest must wait for openHostApp completion instead of firing synchronously"
        )

        // 4. Swift 6 @MainActor callback trap prevention: ObjC block created in nonisolated helper
        XCTAssertTrue(source.contains("nonisolated static func makeObjCCompletionBlock"))
        XCTAssertTrue(source.contains("nonisolated static func makeBoolCompletionHandler"))
    }
}
