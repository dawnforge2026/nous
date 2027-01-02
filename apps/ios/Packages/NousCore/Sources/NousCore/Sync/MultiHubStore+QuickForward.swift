import Foundation

// MARK: - MultiHubStore Quick Forward Preferences, Per-Hub Bot Lookup & Cross-Hub Background Dispatch

extension MultiHubStore {
    internal func persistQuickForwardPreferences() {
        #if DEBUG
        guard !isShowcaseMode else { return }
        #endif
        QuickForwardPreferencesStore.save(quickForwardPreferences, defaults: userDefaults)
    }

    public func updateQuickForwardPreferences(_ transform: (inout QuickForwardPreferences) -> Void) {
        var next = quickForwardPreferences
        transform(&next)
        quickForwardPreferences = next
    }

    public func clearQuickForwardToast() {
        pendingQuickForwardToast = nil
    }

    /// Returns cached Bots for ANY paired Hub without switching `activeHubId` or foreground UI.
    public func cachedBots(forHubId hubId: String) async -> [BotSummary] {
        if hubId == activeHubId && !snapshot.bots.isEmpty {
            return snapshot.bots
        }
        guard let hub = hubs.first(where: { $0.id == hubId }) else {
            return []
        }
        #if DEBUG
        if isShowcaseMode {
            return snapshot.bots
        }
        #endif
        if let cached = try? await cacheStore.loadSnapshot(
            hubId: hub.id,
            policy: hub.storagePolicy,
            ttlDays: hub.cacheTtlDays
        ), !cached.bots.isEmpty {
            return cached.bots
        }
        return []
    }

    /// Refreshes the Bot list for ANY paired Hub. When `hubId != activeHubId`, uses a short-lived
    /// transient `SmartRouter` and tears it down cleanly without mutating foreground Hub state.
    public func refreshBots(forHubId hubId: String) async -> [BotSummary] {
        guard let hub = hubs.first(where: { $0.id == hubId }) else {
            return []
        }
        #if DEBUG
        if isShowcaseMode {
            return snapshot.bots
        }
        #endif
        if hub.id == activeHubId {
            if activeEngine == nil || connectionStatus.badge == .offline {
                await connectActiveHub()
            } else {
                await refreshActiveHub()
            }
            return snapshot.bots
        }

        do {
            let (transport, cleanup) = try await openTransientTransport(for: hub)
            defer {
                Task { await cleanup() }
            }
            let boot = try await transport.getJSON(
                path: "/api/v1/bootstrap?view=mobile",
                as: MobileBootstrapResponse.self
            )
            let updatedSnapshot = CachedHubSnapshot(
                latestSyncSeq: boot.latestSyncSeq,
                bots: boot.bots,
                nodes: boot.nodes,
                projects: boot.projects,
                workstreams: boot.workstreams,
                sessions: boot.sessions.filter { !$0.isSidechatSession },
                inbox: boot.inbox,
                isSessionListCapped: false
            )
            try? await cacheStore.saveSnapshot(
                updatedSnapshot,
                hubId: hub.id,
                policy: hub.storagePolicy
            )
            return boot.bots
        } catch {
            return await cachedBots(forHubId: hubId)
        }
    }

    /// Resolves a paired Hub matching an ID, profile name, display name, or fingerprint prefix.
    public func resolveHub(id explicitId: String? = nil, name explicitName: String? = nil) -> HubProfile? {
        if let id = explicitId?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty {
            if let exact = hubs.first(where: {
                $0.id == id ||
                $0.profileName == id ||
                ($0.hubFingerprint?.hasPrefix(id) == true)
            }) {
                return exact
            }
            return nil
        }
        if let name = explicitName?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
            let lower = name.lowercased()
            if let exact = hubs.first(where: { hub in
                if hub.cleanDisplayName.lowercased() == lower { return true }
                if hub.name.lowercased() == lower { return true }
                if hub.profileName.lowercased() == lower { return true }
                return hub.id.lowercased() == lower
            }) {
                return exact
            }
            return hubs.first(where: { hub in
                hub.cleanDisplayName.lowercased().contains(lower)
                    || hub.name.lowercased().contains(lower)
            })
        }
        return nil
    }

    /// Non-disruptive Cross-Hub Quick Forward dispatch engine.
    ///
    /// - Never silently dumps into an unrelated active Hub or active session when a default Hub/Bot is configured.
    /// - When targeting the active Hub, reuses `activeEngine` without clobbering `selectedSessionId` or `selectedTab`.
    /// - When targeting a non-active Hub, opens a short-lived transient `SmartRouter` using stored Keychain credentials,
    ///   dispatches session creation/reuse + optional attachments + turn send + best-effort `shared-capture` tag,
    ///   and tears down the transient transport cleanly without touching foreground UI state.
    public func dispatchQuickForward(
        _ input: QuickForwardInput,
        isChinese: Bool = false
    ) async -> QuickForwardOutcome {
        guard !hubs.isEmpty else {
            return .noHubPaired
        }

        let normalized = SharedPostNormalizer.normalize(
            rawURL: input.rawURL,
            rawText: input.rawText,
            userNote: input.userNote
        )
        guard !normalized.isEmpty || !input.attachments.isEmpty else {
            return .emptyContent
        }

        let prefs = quickForwardPreferences
        let action = input.action ?? prefs.defaultAction
        let strategy = input.sessionStrategy ?? prefs.sessionStrategy

        // 1. Resolve target Hub strictly without silently dumping into an unrelated active Hub.
        let targetHub: HubProfile
        let hasExplicitHub = (input.hubId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            || (input.hubName?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)

        if hasExplicitHub {
            guard let matched = resolveHub(id: input.hubId, name: input.hubName) else {
                return .hubNotFound(query: input.hubName ?? input.hubId ?? "")
            }
            targetHub = matched
        } else if let defaultHubId = prefs.defaultHubId {
            guard let matched = hubs.first(where: { $0.id == defaultHubId }) else {
                return .targetNotConfigured
            }
            targetHub = matched
        } else if input.requireConfiguredTarget {
            return .targetNotConfigured
        } else if let active = activeHub {
            targetHub = active
        } else {
            return .noHubPaired
        }

        let explicitBotId = input.botId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let explicitBotName = input.botName?.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasExplicitBot = (explicitBotId?.isEmpty == false) || (explicitBotName?.isEmpty == false)

        let configuredDefaultBotId: String? = {
            guard let defaultBotId = prefs.defaultBotId else { return nil }
            // Only apply defaultBotId when targeting the default Hub (or when no defaultHubId was pinned).
            if prefs.defaultHubId == nil || prefs.defaultHubId == targetHub.id {
                return defaultBotId
            }
            return nil
        }()

        if input.requireConfiguredTarget && !hasExplicitBot && configuredDefaultBotId == nil {
            return .targetNotConfigured
        }

        let composedPrompt: String = {
            let prompt = SharedPostNormalizer.composePrompt(
                post: normalized,
                action: action,
                isChinese: isChinese
            ).trimmingCharacters(in: .whitespacesAndNewlines)
            if !prompt.isEmpty {
                return prompt
            }
            return isChinese ? "[已转发附件]" : "[Shared attachment]"
        }()

        let shouldReuseDailyInbox = strategy.shouldReuseDailyInbox(for: action)
        let dailyInboxTitle = SharedPostNormalizer.dailyInboxTitle(for: input.now)
        let targetSessionTitle = shouldReuseDailyInbox ? dailyInboxTitle : normalized.sessionTitle

        #if DEBUG
        if isShowcaseMode {
            let bot = resolveTargetBot(
                in: snapshot.bots,
                explicitBotId: explicitBotId,
                explicitBotName: explicitBotName,
                configuredDefaultBotId: configuredDefaultBotId
            )
            guard let bot else {
                return .botNotFound(hubName: targetHub.cleanDisplayName, query: explicitBotName ?? explicitBotId ?? configuredDefaultBotId)
            }
            if shouldReuseDailyInbox,
               let existing = findActiveDailyInboxSession(
                   in: snapshot.sessions,
                   botId: bot.id,
                   dailyInboxTitle: dailyInboxTitle
               ) {
                return .dispatched(
                    hubId: targetHub.id,
                    hubName: targetHub.cleanDisplayName,
                    botId: bot.id,
                    botName: bot.name,
                    sessionId: existing.id,
                    reusedDailyInbox: true,
                    platform: normalized.platform,
                    action: action,
                    title: dailyInboxTitle
                )
            }
            let newId = "sess_qf_\(UUID().uuidString.prefix(8))"
            return .dispatched(
                hubId: targetHub.id,
                hubName: targetHub.cleanDisplayName,
                botId: bot.id,
                botName: bot.name,
                sessionId: newId,
                reusedDailyInbox: false,
                platform: normalized.platform,
                action: action,
                title: targetSessionTitle
            )
        }
        #endif

        let isTargetingActiveHub = (targetHub.id == activeHubId)

        if isTargetingActiveHub {
            return await dispatchOnActiveHub(
                targetHub: targetHub,
                explicitBotId: explicitBotId,
                explicitBotName: explicitBotName,
                configuredDefaultBotId: configuredDefaultBotId,
                shouldReuseDailyInbox: shouldReuseDailyInbox,
                dailyInboxTitle: dailyInboxTitle,
                targetSessionTitle: targetSessionTitle,
                composedPrompt: composedPrompt,
                attachments: input.attachments,
                platform: normalized.platform,
                action: action
            )
        } else {
            return await dispatchOnTransientCrossHub(
                targetHub: targetHub,
                explicitBotId: explicitBotId,
                explicitBotName: explicitBotName,
                configuredDefaultBotId: configuredDefaultBotId,
                shouldReuseDailyInbox: shouldReuseDailyInbox,
                dailyInboxTitle: dailyInboxTitle,
                targetSessionTitle: targetSessionTitle,
                composedPrompt: composedPrompt,
                attachments: input.attachments,
                platform: normalized.platform,
                action: action
            )
        }
    }

    // MARK: - Same-Hub Dispatch (Non-Disruptive: Reuses activeEngine Without Switching Foreground Session)

    private func dispatchOnActiveHub(
        targetHub: HubProfile,
        explicitBotId: String?,
        explicitBotName: String?,
        configuredDefaultBotId: String?,
        shouldReuseDailyInbox: Bool,
        dailyInboxTitle: String,
        targetSessionTitle: String,
        composedPrompt: String,
        attachments: [QuickForwardAttachment],
        platform: SharedPostPlatform,
        action: QuickForwardAction
    ) async -> QuickForwardOutcome {
        if activeEngine == nil || connectionStatus.badge == .offline {
            await connectActiveHub()
        } else if snapshot.bots.isEmpty {
            await refreshActiveHub()
        }

        let cachedSnapshot = try? await cacheStore.loadSnapshot(
            hubId: targetHub.id,
            policy: targetHub.storagePolicy,
            ttlDays: targetHub.cacheTtlDays
        )
        let candidateBots = snapshot.bots.isEmpty ? (cachedSnapshot?.bots ?? []) : snapshot.bots
        let candidateSessions = snapshot.sessions.isEmpty ? (cachedSnapshot?.sessions ?? []) : snapshot.sessions

        guard let bot = resolveTargetBot(
            in: candidateBots,
            explicitBotId: explicitBotId,
            explicitBotName: explicitBotName,
            configuredDefaultBotId: configuredDefaultBotId
        ) else {
            if connectionStatus.badge == .offline {
                return .offline(
                    hubName: targetHub.cleanDisplayName,
                    message: "\(targetHub.cleanDisplayName) is currently unreachable."
                )
            }
            return .botNotFound(
                hubName: targetHub.cleanDisplayName,
                query: explicitBotName ?? explicitBotId ?? configuredDefaultBotId
            )
        }

        let existingInboxSession = shouldReuseDailyInbox
            ? findActiveDailyInboxSession(in: candidateSessions, botId: bot.id, dailyInboxTitle: dailyInboxTitle)
            : nil

        guard let engine = activeEngine, connectionStatus.badge != .offline else {
            return await queueOfflineFallbackIfPossible(
                hub: targetHub,
                bot: bot,
                existingSessionId: existingInboxSession?.id,
                prompt: composedPrompt,
                hasAttachments: !attachments.isEmpty,
                platform: platform,
                action: action,
                errorMessage: "\(targetHub.cleanDisplayName) is currently unreachable."
            )
        }

        do {
            let sessionId: String
            let reusedDailyInbox: Bool
            if let existing = existingInboxSession {
                sessionId = existing.id
                reusedDailyInbox = true
            } else {
                let created = try await engine.createSession(
                    botId: bot.id,
                    title: targetSessionTitle,
                    projectId: bot.defaultProjectId,
                    model: nil,
                    effort: nil
                )
                sessionId = created.id
                reusedDailyInbox = false
                // Best-effort session tag (`shared-capture`) without failing dispatch on older Hubs.
                _ = try? await engine.updateSession(sessionId: sessionId, tags: ["shared-capture"])
            }

            var uploadedRefs: [ArtifactRef] = []
            for attachment in attachments {
                let uploadRes = try await engine.uploadAttachment(
                    data: attachment.data,
                    mimeType: attachment.mimeType,
                    sessionId: sessionId,
                    filename: attachment.filename
                )
                uploadedRefs.append(ArtifactRef(
                    artifactId: uploadRes.artifact.id,
                    mime: uploadRes.artifact.mimeType,
                    byteSize: uploadRes.artifact.byteSize,
                    sha256: uploadRes.artifact.sha256,
                    filename: attachment.filename,
                    downloadUrl: uploadRes.downloadUrl
                ))
            }

            _ = try await engine.submitTurn(
                sessionId: sessionId,
                prompt: composedPrompt,
                artifacts: uploadedRefs
            )
            try? await engine.refreshDelta()

            return .dispatched(
                hubId: targetHub.id,
                hubName: targetHub.cleanDisplayName,
                botId: bot.id,
                botName: bot.name,
                sessionId: sessionId,
                reusedDailyInbox: reusedDailyInbox,
                platform: platform,
                action: action,
                title: targetSessionTitle
            )
        } catch {
            if isLikelyOfflineError(error) {
                return await queueOfflineFallbackIfPossible(
                    hub: targetHub,
                    bot: bot,
                    existingSessionId: existingInboxSession?.id,
                    prompt: composedPrompt,
                    hasAttachments: !attachments.isEmpty,
                    platform: platform,
                    action: action,
                    errorMessage: error.localizedDescription
                )
            }
            return .failed(hubName: targetHub.cleanDisplayName, message: error.localizedDescription)
        }
    }

    // MARK: - Cross-Hub Transient Dispatch (Zero Foreground Hub/Session Disruption)

    private func dispatchOnTransientCrossHub(
        targetHub: HubProfile,
        explicitBotId: String?,
        explicitBotName: String?,
        configuredDefaultBotId: String?,
        shouldReuseDailyInbox: Bool,
        dailyInboxTitle: String,
        targetSessionTitle: String,
        composedPrompt: String,
        attachments: [QuickForwardAttachment],
        platform: SharedPostPlatform,
        action: QuickForwardAction
    ) async -> QuickForwardOutcome {
        let cachedSnapshot = try? await cacheStore.loadSnapshot(
            hubId: targetHub.id,
            policy: targetHub.storagePolicy,
            ttlDays: targetHub.cacheTtlDays
        )
        let cachedBots = cachedSnapshot?.bots ?? []
        let cachedSessions = cachedSnapshot?.sessions ?? []

        let transportHandle: (transport: any HubTransport, cleanup: @Sendable () async -> Void)
        do {
            transportHandle = try await openTransientTransport(for: targetHub)
        } catch {
            let fallbackBot = resolveTargetBot(
                in: cachedBots,
                explicitBotId: explicitBotId,
                explicitBotName: explicitBotName,
                configuredDefaultBotId: configuredDefaultBotId
            )
            let fallbackInbox = shouldReuseDailyInbox
                ? fallbackBot.flatMap { findActiveDailyInboxSession(in: cachedSessions, botId: $0.id, dailyInboxTitle: dailyInboxTitle) }
                : nil
            return await queueOfflineFallbackIfPossible(
                hub: targetHub,
                bot: fallbackBot,
                existingSessionId: fallbackInbox?.id,
                prompt: composedPrompt,
                hasAttachments: !attachments.isEmpty,
                platform: platform,
                action: action,
                errorMessage: error.localizedDescription
            )
        }

        let transport = transportHandle.transport
        let cleanup = transportHandle.cleanup

        // Always tear down the transient SmartRouter / transport cleanly after dispatch finishes.
        let outcome: QuickForwardOutcome = await {
            do {
                var liveBots = cachedBots
                var liveSessions = cachedSessions

                let needsRemoteLookup = shouldReuseDailyInbox
                    || resolveTargetBot(
                        in: liveBots,
                        explicitBotId: explicitBotId,
                        explicitBotName: explicitBotName,
                        configuredDefaultBotId: configuredDefaultBotId
                    ) == nil

                if needsRemoteLookup {
                    let boot = try await transport.getJSON(
                        path: "/api/v1/bootstrap?view=mobile",
                        as: MobileBootstrapResponse.self
                    )
                    liveBots = boot.bots
                    liveSessions = boot.sessions.filter { !$0.isSidechatSession }
                    let refreshed = CachedHubSnapshot(
                        latestSyncSeq: boot.latestSyncSeq,
                        bots: liveBots,
                        nodes: boot.nodes,
                        projects: boot.projects,
                        workstreams: boot.workstreams,
                        sessions: liveSessions,
                        inbox: boot.inbox,
                        isSessionListCapped: false
                    )
                    try? await cacheStore.saveSnapshot(
                        refreshed,
                        hubId: targetHub.id,
                        policy: targetHub.storagePolicy
                    )
                }

                guard let bot = resolveTargetBot(
                    in: liveBots,
                    explicitBotId: explicitBotId,
                    explicitBotName: explicitBotName,
                    configuredDefaultBotId: configuredDefaultBotId
                ) else {
                    return .botNotFound(
                        hubName: targetHub.cleanDisplayName,
                        query: explicitBotName ?? explicitBotId ?? configuredDefaultBotId
                    )
                }

                let existingInboxSession = shouldReuseDailyInbox
                    ? findActiveDailyInboxSession(in: liveSessions, botId: bot.id, dailyInboxTitle: dailyInboxTitle)
                    : nil

                let sessionId: String
                let reusedDailyInbox: Bool
                if let existing = existingInboxSession {
                    sessionId = existing.id
                    reusedDailyInbox = true
                } else {
                    struct CreateBody: Encodable {
                        let botId: String
                        let title: String?
                        let projectId: String?
                        let source: String
                    }
                    let createdRes = try await transport.requestJSON(
                        method: "POST",
                        path: "/api/v1/sessions",
                        body: CreateBody(
                            botId: bot.id,
                            title: targetSessionTitle,
                            projectId: bot.defaultProjectId,
                            source: "ios"
                        ),
                        idempotencyKey: UUID().uuidString,
                        as: CreateSessionResponse.self
                    )
                    sessionId = createdRes.session.id
                    reusedDailyInbox = false

                    // Best-effort session tag (`shared-capture`) on newly created capture session.
                    struct TagPatchBody: Encodable {
                        let tags: [String]
                    }
                    struct TagPatchRes: Decodable {
                        let session: SessionSummary?
                    }
                    _ = try? await transport.requestJSON(
                        method: "PATCH",
                        path: "/api/v1/sessions/\(quickForwardUrlEscape(sessionId))",
                        body: TagPatchBody(tags: ["shared-capture"]),
                        as: TagPatchRes.self
                    )
                }

                var uploadedRefs: [ArtifactRef] = []
                for attachment in attachments {
                    let uploadRes = try await transport.uploadArtifact(
                        data: attachment.data,
                        mimeType: attachment.mimeType,
                        sessionId: sessionId,
                        filename: attachment.filename
                    )
                    uploadedRefs.append(ArtifactRef(
                        artifactId: uploadRes.artifact.id,
                        mime: uploadRes.artifact.mimeType,
                        byteSize: uploadRes.artifact.byteSize,
                        sha256: uploadRes.artifact.sha256,
                        filename: attachment.filename,
                        downloadUrl: uploadRes.downloadUrl
                    ))
                }

                struct TurnBody: Encodable {
                    let userPrompt: String
                    let artifacts: [ArtifactRef]?
                }
                _ = try await transport.requestJSON(
                    method: "POST",
                    path: "/api/v1/sessions/\(quickForwardUrlEscape(sessionId))/turns",
                    body: TurnBody(
                        userPrompt: composedPrompt,
                        artifacts: uploadedRefs.isEmpty ? nil : uploadedRefs
                    ),
                    idempotencyKey: UUID().uuidString,
                    as: SubmitTurnResponse.self
                )

                return .dispatched(
                    hubId: targetHub.id,
                    hubName: targetHub.cleanDisplayName,
                    botId: bot.id,
                    botName: bot.name,
                    sessionId: sessionId,
                    reusedDailyInbox: reusedDailyInbox,
                    platform: platform,
                    action: action,
                    title: targetSessionTitle
                )
            } catch {
                if isLikelyOfflineError(error) {
                    let fallbackBot = resolveTargetBot(
                        in: cachedBots,
                        explicitBotId: explicitBotId,
                        explicitBotName: explicitBotName,
                        configuredDefaultBotId: configuredDefaultBotId
                    )
                    let fallbackInbox = shouldReuseDailyInbox
                        ? fallbackBot.flatMap { findActiveDailyInboxSession(in: cachedSessions, botId: $0.id, dailyInboxTitle: dailyInboxTitle) }
                        : nil
                    return await queueOfflineFallbackIfPossible(
                        hub: targetHub,
                        bot: fallbackBot,
                        existingSessionId: fallbackInbox?.id,
                        prompt: composedPrompt,
                        hasAttachments: !attachments.isEmpty,
                        platform: platform,
                        action: action,
                        errorMessage: error.localizedDescription
                    )
                }
                return .failed(hubName: targetHub.cleanDisplayName, message: error.localizedDescription)
            }
        }()

        await cleanup()
        return outcome
    }

    // MARK: - Private Helpers

    private func openTransientTransport(
        for hub: HubProfile
    ) async throws -> (transport: any HubTransport, cleanup: @Sendable () async -> Void) {
        let token = (try? keychain.loadDeviceToken(hubId: hub.id)) ?? ""
        let identity = try? keychain.loadIdentity(hubId: hub.id)
        if let factory = transientTransportFactory {
            return try await factory(hub, token, identity)
        }
        let router = SmartRouter(
            hub: hub,
            deviceToken: token,
            identity: identity,
            enablePathMonitor: false
        )
        do {
            let transport = try await router.resolveTransport()
            return (transport, { await router.stop() })
        } catch {
            await router.stop()
            throw error
        }
    }

    private func resolveTargetBot(
        in bots: [BotSummary],
        explicitBotId: String?,
        explicitBotName: String?,
        configuredDefaultBotId: String?
    ) -> BotSummary? {
        if let explicitBotId, !explicitBotId.isEmpty {
            return bots.first(where: { $0.id == explicitBotId || $0.slug.lowercased() == explicitBotId.lowercased() })
        }
        if let explicitBotName, !explicitBotName.isEmpty {
            return NousIntentBotResolver.matchBot(query: explicitBotName, in: bots)
        }
        if let configuredDefaultBotId, !configuredDefaultBotId.isEmpty {
            // Strictly respect configured default Bot; never silently dump to another Bot.
            return bots.first(where: { $0.id == configuredDefaultBotId })
        }
        return bots.first
    }

    private func findActiveDailyInboxSession(
        in sessions: [SessionSummary],
        botId: String,
        dailyInboxTitle: String
    ) -> SessionSummary? {
        sessions
            .filter { session in
                session.botId == botId
                    && !session.archived
                    && session.status != "closed"
                    && !session.isSidechatSession
                    && (session.title?.trimmingCharacters(in: .whitespacesAndNewlines) == dailyInboxTitle)
            }
            .sorted(by: { $0.updatedAt > $1.updatedAt })
            .first
    }

    private func queueOfflineFallbackIfPossible(
        hub: HubProfile,
        bot: BotSummary?,
        existingSessionId: String?,
        prompt: String,
        hasAttachments: Bool,
        platform: SharedPostPlatform,
        action: QuickForwardAction,
        errorMessage: String
    ) async -> QuickForwardOutcome {
        if let existingSessionId, let bot, !hasAttachments {
            let mutation = OfflineQueuedMutation(
                hubId: hub.id,
                kind: .sendTurn(sessionId: existingSessionId, text: prompt)
            )
            if (try? await offlineOutbox.enqueue(mutation, policy: hub.storagePolicy)) != nil {
                if hub.id == activeHubId {
                    await reloadPendingOfflineMutations()
                }
                return .queuedOffline(
                    hubId: hub.id,
                    hubName: hub.cleanDisplayName,
                    botName: bot.name,
                    sessionId: existingSessionId,
                    platform: platform,
                    action: action
                )
            }
        }
        return .offline(hubName: hub.cleanDisplayName, message: errorMessage)
    }

    private func isLikelyOfflineError(_ error: Error) -> Bool {
        if let transportError = error as? HubTransportError {
            switch transportError {
            case .timeout, .disconnected, .handshakeFailed, .relayForbiddenByBoundary:
                return true
            default:
                return false
            }
        }
        let nsError = error as NSError
        return nsError.domain == NSURLErrorDomain
    }

    private func quickForwardUrlEscape(_ segment: String) -> String {
        segment.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? segment
    }
}
