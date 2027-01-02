import NousCore
import SwiftUI

/// Settings sub-view configuring Cross-App Quick Forward:
/// Default Hub, Default Bot (per-Hub cached/refreshed without switching active Hub),
/// Default Action, Session Strategy, Auto-Send from Share Sheet, and a collapsible
/// 20-second Zero-Switch Shortcuts / Back Tap guide.
struct QuickForwardSettingsView: View {
    @Bindable var store: MultiHubStore

    @State private var selectedHubId: String
    @State private var selectedBotId: String
    @State private var botsForSelectedHub: [BotSummary] = []
    @State private var isLoadingBots = false
    @State private var isGuideExpanded = false

    init(store: MultiHubStore) {
        self.store = store
        let prefs = store.quickForwardPreferences
        self._selectedHubId = State(initialValue: prefs.defaultHubId ?? "")
        self._selectedBotId = State(initialValue: prefs.defaultBotId ?? "")
    }

    private var selectedHub: HubProfile? {
        guard !selectedHubId.isEmpty else { return nil }
        return store.hubs.first(where: { $0.id == selectedHubId })
    }

    private var selectedBot: BotSummary? {
        guard !selectedBotId.isEmpty else { return nil }
        return botsForSelectedHub.first(where: { $0.id == selectedBotId })
    }

    var body: some View {
        Form {
            // 1. Default Target (Hub + Bot)
            Section {
                if store.hubs.isEmpty {
                    Text(L10n.t(
                        "Pair a Nous Hub first to choose a default Quick Forward target.",
                        "请先配对至少一个 Nous Hub，再设置默认转发目标。"
                    ))
                    .font(.caption)
                    .foregroundStyle(NousTheme.inkSecondary)
                } else {
                    Picker(L10n.t("Default Hub", "默认 Hub"), selection: $selectedHubId) {
                        Text(L10n.t("Not Configured (Ask Each Time)", "未设置（每次询问）"))
                            .tag("")
                        ForEach(store.hubs) { hub in
                            HStack(spacing: 6) {
                                Text(hub.cleanDisplayName)
                                if !hub.profileName.isEmpty && hub.profileName.lowercased() != hub.cleanDisplayName.lowercased() {
                                    Text("· \(hub.profileName)")
                                        .foregroundStyle(NousTheme.inkSecondary)
                                }
                            }
                            .tag(hub.id)
                        }
                    }
                    .accessibilityIdentifier("qf-default-hub-picker")

                    if let hub = selectedHub {
                        HStack(spacing: 8) {
                            NetworkBoundaryBadge(boundary: hub.networkBoundary)
                            if hub.id == store.activeHubId {
                                Text(L10n.t("Active", "当前活跃"))
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(NousTheme.accent)
                                    .padding(.horizontal, 7)
                                    .padding(.vertical, 2)
                                    .background(NousTheme.accentSoft, in: Capsule())
                            } else {
                                Text(L10n.t("Background Cross-Hub", "后台跨 Hub 直发"))
                                    .font(.caption2.weight(.medium))
                                    .foregroundStyle(NousTheme.delegation)
                                    .padding(.horizontal, 7)
                                    .padding(.vertical, 2)
                                    .background(NousTheme.delegation.opacity(0.12), in: Capsule())
                            }
                            Spacer()
                        }

                        if isLoadingBots && botsForSelectedHub.isEmpty {
                            HStack(spacing: 8) {
                                ProgressView().controlSize(.small)
                                Text(L10n.t("Loading Bots from \(hub.cleanDisplayName)…", "正在从 \(hub.cleanDisplayName) 加载智能体…"))
                                    .font(.caption)
                                    .foregroundStyle(NousTheme.inkSecondary)
                            }
                        } else if botsForSelectedHub.isEmpty {
                            HStack {
                                Text(L10n.t("No cached Bots for this Hub yet.", "该 Hub 暂无缓存的智能体列表。"))
                                    .font(.caption)
                                    .foregroundStyle(NousTheme.inkSecondary)
                                Spacer()
                                Button {
                                    Task { await loadBots(for: hub.id, forceRefresh: true) }
                                } label: {
                                    Label(L10n.t("Refresh", "刷新"), systemImage: "arrow.clockwise")
                                        .font(.caption.weight(.semibold))
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                                .accessibilityIdentifier("qf-refresh-bots-button")
                            }
                        } else {
                            Picker(L10n.t("Default Bot", "默认智能体"), selection: $selectedBotId) {
                                Text(L10n.t("Not Selected", "未选择")).tag("")
                                ForEach(botsForSelectedHub) { bot in
                                    Text(bot.name).tag(bot.id)
                                }
                            }
                            .accessibilityIdentifier("qf-default-bot-picker")

                            Button {
                                Haptics.light()
                                Task { await loadBots(for: hub.id, forceRefresh: true) }
                            } label: {
                                HStack(spacing: 6) {
                                    if isLoadingBots {
                                        ProgressView().controlSize(.mini)
                                    } else {
                                        Image(systemName: "arrow.clockwise")
                                            .font(.caption)
                                    }
                                    Text(L10n.t("Refresh Bot List for \(hub.cleanDisplayName)", "刷新 \(hub.cleanDisplayName) 智能体列表"))
                                        .font(.caption.weight(.medium))
                                    Spacer()
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .contentShape(Rectangle())
                                .foregroundStyle(NousTheme.accent)
                            }
                            .buttonStyle(.plain)
                            .disabled(isLoadingBots)
                            .accessibilityIdentifier("qf-refresh-bots-button")
                        }
                    }
                }
            } header: {
                Text(L10n.t("Default Target", "默认转发目标"))
            } footer: {
                Text(L10n.t(
                    "Forwards always go to this Hub & Bot without switching your currently open Hub or session.",
                    "跨 App 转发将直接发送至此处指定的 Hub 与智能体，绝不会打断或覆盖你当前正在浏览的 Hub 或会话。"
                ))
            }
            .listRowBackground(NousTheme.cardBackground)

            // 2. Default Action & Session Strategy
            Section {
                Picker(L10n.t("Default Action", "默认处理动作"), selection: Binding(
                    get: { store.quickForwardPreferences.defaultAction },
                    set: { next in
                        Haptics.selection()
                        store.updateQuickForwardPreferences { $0.defaultAction = next }
                    }
                )) {
                    ForEach(QuickForwardAction.allCases) { action in
                        Text("\(action.badgeEmoji) \(action.fullLabel(isChinese: L10n.isChinese))")
                            .tag(action)
                    }
                }
                .accessibilityIdentifier("qf-default-action-picker")

                Picker(L10n.t("Session Strategy", "会话分配策略"), selection: Binding(
                    get: { store.quickForwardPreferences.sessionStrategy },
                    set: { next in
                        Haptics.selection()
                        store.updateQuickForwardPreferences { $0.sessionStrategy = next }
                    }
                )) {
                    ForEach(QuickForwardSessionStrategy.allCases) { strategy in
                        Text(L10n.isChinese ? strategy.labelZh : strategy.labelEn)
                            .tag(strategy)
                    }
                }
                .accessibilityIdentifier("qf-session-strategy-picker")

                Toggle(
                    L10n.t("Auto-Send from Share Sheet", "分享菜单一键直发"),
                    isOn: Binding(
                        get: { store.quickForwardPreferences.autoSendFromShare },
                        set: { next in
                            Haptics.selection()
                            store.updateQuickForwardPreferences { $0.autoSendFromShare = next }
                        }
                    )
                )
                .accessibilityIdentifier("qf-autosend-toggle")
            } header: {
                Text(L10n.t("Behavior", "转发行为"))
            } footer: {
                Text(L10n.isChinese
                     ? store.quickForwardPreferences.sessionStrategy.descriptionZh
                     : store.quickForwardPreferences.sessionStrategy.descriptionEn)
            }
            .listRowBackground(NousTheme.cardBackground)

            // 3. Collapsible 20-Second Zero-Switch Setup Guide
            Section {
                DisclosureGroup(isExpanded: $isGuideExpanded) {
                    VStack(alignment: .leading, spacing: 12) {
                        guideStepRow(
                            number: "1",
                            title: L10n.t("Zero-Switch Share Sheet (Shortcuts)", "零切 App 系统分享（快捷指令）"),
                            detail: L10n.t(
                                "In Apple Shortcuts, create a 1-step shortcut using \"Forward to Nous\" and enable \"Show in Share Sheet\". Works completely in the background without leaving X, Safari, or Bilibili.",
                                "在「快捷指令」中新建单步指令，添加「Forward to Nous / 转发给 Nous」并开启「在共享表单中显示」。在 X、小红书、B站分享时可零切换 App 后台直发。"
                            )
                        )
                        guideStepRow(
                            number: "2",
                            title: L10n.t("WeChat / Xiaohongshu Copy Link → Back Tap", "微信 / 小红书复制链接 → 轻点背面"),
                            detail: L10n.t(
                                "Go to iOS Settings → Accessibility → Touch → Back Tap → Double Tap and bind \"Forward Clipboard to Nous\" (or bind it to the Action Button). Copy any link, double-tap the back of your iPhone — done!",
                                "前往 iOS 设置 → 辅助功能 → 触控 → 轻点背面 → 轻点两下，绑定「转发剪贴板给 Nous」（或绑定操作按钮）。复制任意帖子链接后双击手机背面即可后台送达。"
                            )
                        )
                        guideStepRow(
                            number: "3",
                            title: L10n.t("In-App Smart Clipboard Pill", "应用内无弹窗剪贴板智能胶囊"),
                            detail: L10n.t(
                                "When you copy a URL and open Nous, a subtle floating Paste capsule appears automatically with zero iOS paste permission alerts.",
                                "复制链接后切回 Nous，底部自动浮现无系统弹窗的原生粘贴胶囊，一键清理追踪参数并发送给默认智能体。"
                            )
                        )
                    }
                    .padding(.vertical, 6)
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "bolt.horizontal.circle.fill")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(NousTheme.accent)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(L10n.t("Zero-Switch Setup (20s)", "零切 App 快捷配置（20 秒）"))
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(NousTheme.inkPrimary)
                            Text(L10n.t("Share Sheet, Back Tap & Action Button tips", "系统分享、轻点背面与操作按钮配置指南"))
                                .font(.caption2)
                                .foregroundStyle(NousTheme.inkSecondary)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .accessibilityIdentifier("qf-zero-switch-guide")
            }
            .listRowBackground(NousTheme.cardBackground)

            if store.quickForwardPreferences.hasDefaultTarget {
                Section {
                    Button(role: .destructive) {
                        Haptics.warning()
                        selectedHubId = ""
                        selectedBotId = ""
                        botsForSelectedHub = []
                        store.updateQuickForwardPreferences {
                            $0.defaultHubId = nil
                            $0.defaultBotId = nil
                        }
                    } label: {
                        Label(
                            L10n.t("Clear Default Target", "清除默认转发目标"),
                            systemImage: "xmark.circle"
                        )
                        .foregroundStyle(NousTheme.danger)
                    }
                    .accessibilityIdentifier("qf-clear-default-button")
                }
                .listRowBackground(NousTheme.cardBackground)
            }
        }
        .nousGroupedFormStyle()
        .navigationTitle(L10n.t("Quick Forward", "跨 App 快捷转发"))
        .navigationBarTitleDisplayMode(.inline)
        .accessibilityIdentifier("settings-quick-forward-view")
        .task {
            if !selectedHubId.isEmpty {
                await loadBots(for: selectedHubId, forceRefresh: false)
            }
        }
        .onChange(of: selectedHubId) { _, nextHubId in
            Haptics.selection()
            if nextHubId.isEmpty {
                selectedBotId = ""
                botsForSelectedHub = []
                store.updateQuickForwardPreferences {
                    $0.defaultHubId = nil
                    $0.defaultBotId = nil
                }
            } else {
                store.updateQuickForwardPreferences {
                    $0.defaultHubId = nextHubId
                    if $0.defaultHubId != nextHubId {
                        $0.defaultBotId = nil
                    }
                }
                Task { await loadBots(for: nextHubId, forceRefresh: false) }
            }
        }
        .onChange(of: selectedBotId) { _, nextBotId in
            guard !selectedHubId.isEmpty else { return }
            store.updateQuickForwardPreferences {
                $0.defaultHubId = selectedHubId
                $0.defaultBotId = nextBotId.isEmpty ? nil : nextBotId
            }
        }
    }

    private func loadBots(for hubId: String, forceRefresh: Bool) async {
        isLoadingBots = true
        defer { isLoadingBots = false }

        let cached = await store.cachedBots(forHubId: hubId)
        if !cached.isEmpty {
            botsForSelectedHub = cached
            reconcileSelectedBot(with: cached, forHubId: hubId)
        }
        if forceRefresh || cached.isEmpty {
            let refreshed = await store.refreshBots(forHubId: hubId)
            botsForSelectedHub = refreshed
            reconcileSelectedBot(with: refreshed, forHubId: hubId)
        }
    }

    private func reconcileSelectedBot(with bots: [BotSummary], forHubId hubId: String) {
        if !selectedBotId.isEmpty, bots.contains(where: { $0.id == selectedBotId }) {
            store.updateQuickForwardPreferences {
                $0.defaultHubId = hubId
                $0.defaultBotId = selectedBotId
            }
            return
        }
        if let first = bots.first {
            selectedBotId = first.id
            store.updateQuickForwardPreferences {
                $0.defaultHubId = hubId
                $0.defaultBotId = first.id
            }
        } else {
            selectedBotId = ""
            store.updateQuickForwardPreferences {
                $0.defaultHubId = hubId
                $0.defaultBotId = nil
            }
        }
    }

    private func guideStepRow(number: String, title: String, detail: String) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Text(number)
                .font(.caption2.monospacedDigit().weight(.bold))
                .foregroundStyle(.white)
                .frame(width: 20, height: 20)
                .background(NousTheme.accent, in: Circle())
            VStack(alignment: .leading, spacing: 3) {
                Text(title)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)
                Text(detail)
                    .font(.caption2)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}
