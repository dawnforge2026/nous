import NousCore
import SwiftUI

// MARK: - Embedded Active L2 Approval Grants Section (SessionInspectorSheetView)

struct ActiveApprovalGrantsSectionView: View {
    @Bindable var store: MultiHubStore
    let sessionId: String
    let botId: String?

    @State private var grants: [ApprovalGrantRecord] = []
    @State private var isLoading = false
    @State private var revokingGrantId: String? = nil
    @State private var confirmRevokeGrant: ApprovalGrantRecord? = nil

    var body: some View {
        Section {
            if isLoading && grants.isEmpty {
                HStack(spacing: 8) {
                    ProgressView()
                        .controlSize(.small)
                    Text(L10n.t("Loading L2 grants…", "正在加载 L2 持久授权…"))
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                }
                .listRowBackground(NousTheme.cardBackground)
            } else if grants.isEmpty {
                HStack(spacing: 8) {
                    Image(systemName: "checkmark.shield")
                        .font(.subheadline)
                        .foregroundStyle(NousTheme.ok)
                    Text(L10n.t(
                        "No standing L2 approval grants active for this session.",
                        "当前会话没有生效中的 L2 持久授权。"
                    ))
                    .font(.caption)
                    .foregroundStyle(NousTheme.inkSecondary)
                }
                .padding(.vertical, 2)
                .listRowBackground(NousTheme.cardBackground)
                .accessibilityIdentifier("inspector-approval-grants-empty")
            } else {
                ForEach(grants) { grant in
                    ApprovalGrantRowCard(
                        grant: grant,
                        isRevoking: revokingGrantId == grant.id,
                        onRequestRevoke: {
                            Haptics.warning()
                            confirmRevokeGrant = grant
                        }
                    )
                    .listRowBackground(NousTheme.cardBackground)
                    .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                        Button(role: .destructive) {
                            Haptics.warning()
                            confirmRevokeGrant = grant
                        } label: {
                            Label(L10n.t("Revoke", "撤销"), systemImage: "xmark.shield")
                        }
                    }
                }
            }
        } header: {
            HStack(spacing: 6) {
                Text(L10n.t("Active L2 Approval Grants", "生效中的 L2 授权"))
                if !grants.isEmpty {
                    Text("(\(grants.count))")
                        .monospacedDigit()
                }
            }
            .accessibilityIdentifier("inspector-approval-grants-header")
        }
        .task(id: sessionId) {
            await loadGrants()
        }
        .confirmationDialog(
            L10n.t("Revoke L2 Approval Grant?", "撤销此 L2 持久授权？"),
            isPresented: Binding(
                get: { confirmRevokeGrant != nil },
                set: { if !$0 { confirmRevokeGrant = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let target = confirmRevokeGrant {
                Button(L10n.t("Revoke Grant", "确认撤销"), role: .destructive) {
                    Task { await performRevoke(target) }
                    confirmRevokeGrant = nil
                }
            }
            Button(L10n.t("Cancel", "取消"), role: .cancel) {
                confirmRevokeGrant = nil
            }
        } message: {
            if let target = confirmRevokeGrant {
                Text(L10n.t(
                    "Future invocations matching \"\(target.matchedRule)\" will require manual L2 confirmation again.",
                    "撤销后，后续命中“\(target.matchedRule)”的操作将重新需要手动 L2 审批。"
                ))
            }
        }
    }

    private func loadGrants() async {
        isLoading = true
        defer { isLoading = false }
        let fetched = await store.fetchApprovalGrants(sessionId: sessionId, botId: botId)
        grants = fetched.filter { !$0.isExpired() }
    }

    private func performRevoke(_ grant: ApprovalGrantRecord) async {
        revokingGrantId = grant.id
        defer { revokingGrantId = nil }
        let ok = await store.revokeApprovalGrant(grantId: grant.id)
        if ok {
            Haptics.success()
            grants.removeAll(where: { $0.id == grant.id })
        } else {
            Haptics.error()
        }
    }
}

// MARK: - Settings Navigation Link & Full Hub Approval Grants Manager

struct SettingsApprovalGrantsLinkRow: View {
    @Bindable var store: MultiHubStore

    private var activeCount: Int {
        store.activeApprovalGrants.filter { !$0.isExpired() }.count
    }

    var body: some View {
        NavigationLink {
            AllApprovalGrantsListView(store: store)
        } label: {
            HStack(spacing: 10) {
                Image(systemName: "checkmark.shield.fill")
                    .font(.body)
                    .foregroundStyle(activeCount > 0 ? NousTheme.warn : NousTheme.ok)
                VStack(alignment: .leading, spacing: 2) {
                    Text(L10n.t("Active L2 Approval Grants", "生效中的 L2 持久授权"))
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(NousTheme.inkPrimary)
                    Text(
                        activeCount > 0
                            ? L10n.t(
                                "\(activeCount) standing grant\(activeCount == 1 ? "" : "s") active on this Hub",
                                "当前 Hub 有 \(activeCount) 条生效中的持久授权"
                            )
                            : L10n.t("Review or revoke standing L2 tool grants", "查看或撤销持久 L2 工具授权")
                    )
                    .font(.caption2)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .lineLimit(1)
                }
                Spacer(minLength: 6)
                if activeCount > 0 {
                    Text("\(activeCount)")
                        .font(.caption2.monospacedDigit().weight(.bold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(NousTheme.warnButtonBg, in: Capsule())
                }
            }
            .padding(.vertical, 2)
        }
        .accessibilityIdentifier("settings-approval-grants-row")
        .task(id: store.activeHub?.id) {
            _ = await store.fetchApprovalGrants()
        }
    }
}

struct AllApprovalGrantsListView: View {
    @Bindable var store: MultiHubStore

    @State private var grants: [ApprovalGrantRecord] = []
    @State private var selectedScope: String = "all"
    @State private var isLoading = false
    @State private var revokingGrantId: String? = nil
    @State private var confirmRevokeGrant: ApprovalGrantRecord? = nil

    private var filteredGrants: [ApprovalGrantRecord] {
        grants.filter { grant in
            guard !grant.isExpired() else { return false }
            if selectedScope == "all" { return true }
            return grant.scopeKind.rawValue == selectedScope
        }
    }

    var body: some View {
        List {
            Section {
                Picker(L10n.t("Scope", "作用域"), selection: $selectedScope) {
                    Text(L10n.t("All", "全部")).tag("all")
                    Text(L10n.t("Lane", "泳道")).tag("lane")
                    Text(L10n.t("Tree", "任务树")).tag("tree")
                    Text(L10n.t("Bot", "机器人")).tag("bot")
                }
                .pickerStyle(.segmented)
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0))
                .accessibilityIdentifier("all-grants-scope-picker")
            }

            if isLoading && grants.isEmpty {
                Section {
                    HStack(spacing: 10) {
                        ProgressView()
                            .controlSize(.small)
                        Text(L10n.t("Loading approval grants…", "正在加载持久授权…"))
                            .font(.subheadline)
                            .foregroundStyle(NousTheme.inkSecondary)
                    }
                    .listRowBackground(NousTheme.cardBackground)
                }
            } else if filteredGrants.isEmpty {
                Section {
                    ContentUnavailableView(
                        L10n.t("No Active L2 Grants", "暂无生效中的 L2 授权"),
                        systemImage: "checkmark.shield",
                        description: Text(L10n.t(
                            "Standing Soft L2 approvals granted via Allow Session, Allow Tree, or Bot policy appear here.",
                            "通过“本会话允许”“任务树允许”或机器人策略创建的持久 L2 授权会在此展示，可随时一键撤销。"
                        ))
                    )
                    .listRowBackground(Color.clear)
                }
            } else {
                Section(L10n.t("Standing Grants (\(filteredGrants.count))", "生效授权 (\(filteredGrants.count))")) {
                    ForEach(filteredGrants) { grant in
                        ApprovalGrantRowCard(
                            grant: grant,
                            isRevoking: revokingGrantId == grant.id,
                            onRequestRevoke: {
                                Haptics.warning()
                                confirmRevokeGrant = grant
                            }
                        )
                        .listRowBackground(NousTheme.cardBackground)
                        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                            Button(role: .destructive) {
                                Haptics.warning()
                                confirmRevokeGrant = grant
                            } label: {
                                Label(L10n.t("Revoke", "撤销"), systemImage: "xmark.shield")
                            }
                        }
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(NousTheme.surface)
        .navigationTitle(L10n.t("L2 Approval Grants", "L2 持久授权管理"))
        .navigationBarTitleDisplayMode(.inline)
        .refreshable {
            await reloadGrants()
        }
        .task {
            await reloadGrants()
        }
        .confirmationDialog(
            L10n.t("Revoke L2 Approval Grant?", "撤销此 L2 持久授权？"),
            isPresented: Binding(
                get: { confirmRevokeGrant != nil },
                set: { if !$0 { confirmRevokeGrant = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let target = confirmRevokeGrant {
                Button(L10n.t("Revoke Grant", "确认撤销"), role: .destructive) {
                    Task { await performRevoke(target) }
                    confirmRevokeGrant = nil
                }
            }
            Button(L10n.t("Cancel", "取消"), role: .cancel) {
                confirmRevokeGrant = nil
            }
        } message: {
            if let target = confirmRevokeGrant {
                Text(L10n.t(
                    "Future invocations matching \"\(target.matchedRule)\" will require manual L2 confirmation again.",
                    "撤销后，后续命中“\(target.matchedRule)”的操作将重新需要手动 L2 审批。"
                ))
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("all-approval-grants-view")
    }

    private func reloadGrants() async {
        isLoading = true
        defer { isLoading = false }
        grants = await store.fetchApprovalGrants()
    }

    private func performRevoke(_ grant: ApprovalGrantRecord) async {
        revokingGrantId = grant.id
        defer { revokingGrantId = nil }
        let ok = await store.revokeApprovalGrant(grantId: grant.id)
        if ok {
            Haptics.success()
            grants.removeAll(where: { $0.id == grant.id })
        } else {
            Haptics.error()
        }
    }
}

// MARK: - Shared Grant Row Card

private struct ApprovalGrantRowCard: View {
    let grant: ApprovalGrantRecord
    let isRevoking: Bool
    let onRequestRevoke: () -> Void

    private var scopeTint: Color {
        switch grant.scopeKind {
        case .lane: return NousTheme.accent
        case .tree: return NousTheme.delegation
        case .bot: return NousTheme.warn
        case .unknown: return NousTheme.inkSecondary
        }
    }

    private var scopeLabel: String {
        switch grant.scopeKind {
        case .lane: return L10n.t("Lane", "泳道")
        case .tree: return L10n.t("Tree", "任务树")
        case .bot: return L10n.t("Bot", "机器人")
        case .unknown(let raw): return raw
        }
    }

    private var ttlText: String {
        guard let remaining = grant.remainingSeconds() else {
            return L10n.t("Until revoked", "持续有效直至撤销")
        }
        if remaining <= 0 {
            return L10n.t("Expired", "已过期")
        }
        if remaining < 60 {
            return L10n.t("Expires in \(remaining)s", "剩余 \(remaining) 秒")
        }
        let mins = remaining / 60
        if mins < 60 {
            return L10n.t("Expires in \(mins)m", "剩余 \(mins) 分钟")
        }
        let hours = mins / 60
        let remMins = mins % 60
        if remMins > 0 {
            return L10n.t("Expires in \(hours)h \(remMins)m", "剩余 \(hours) 小时 \(remMins) 分钟")
        }
        return L10n.t("Expires in \(hours)h", "剩余 \(hours) 小时")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Text(scopeLabel)
                            .font(.caption2.weight(.bold))
                            .foregroundStyle(scopeTint)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(scopeTint.opacity(0.14), in: Capsule())

                        Text(grant.matchedRule)
                            .font(.subheadline.monospaced().weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }

                    if grant.targetScope != "*" && !grant.targetScope.isEmpty {
                        Text(L10n.t("Pattern: \(grant.targetScope)", "匹配模式：\(grant.targetScope)"))
                            .font(.caption2.monospaced())
                            .foregroundStyle(NousTheme.inkSecondary)
                            .lineLimit(2)
                    }
                }

                Spacer(minLength: 6)

                Button {
                    onRequestRevoke()
                } label: {
                    if isRevoking {
                        ProgressView()
                            .controlSize(.mini)
                    } else {
                        Text(L10n.t("Revoke", "撤销"))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NousTheme.danger)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(NousTheme.danger.opacity(0.12), in: Capsule())
                    }
                }
                .buttonStyle(.plain)
                .disabled(isRevoking)
                .accessibilityIdentifier("approval-grant-revoke-\(grant.id)")
            }

            HStack(spacing: 10) {
                Label(ttlText, systemImage: "clock")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(NousTheme.inkSecondary)

                if let count = grant.usageCount {
                    Label(
                        L10n.t("\(count) use\(count == 1 ? "" : "s")", "已命中 \(count) 次"),
                        systemImage: "number"
                    )
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(NousTheme.inkSecondary)
                }

                Spacer(minLength: 4)

                Text(String(grant.scopeId.prefix(12)))
                    .font(.caption2.monospaced())
                    .foregroundStyle(NousTheme.inkTertiary)
                    .lineLimit(1)
            }
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("approval-grant-row-\(grant.id)")
    }
}
