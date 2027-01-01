import NousCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

/// Compact, non-crowded top navigation Hub Switcher pill with chevron opening a 1-tap `Menu` or `HubSwitcherSheet`.
struct ConnectionBadgeCapsule: View {
    let hubName: String
    let status: ConnectionStatus
    var pendingCount: Int = 0
    var inNativeToolbar: Bool = true

    private var tintColor: Color {
        switch status.badge {
        case .directLan: return NousTheme.ok
        case .directVpn: return NousTheme.accent
        case .e2eeRelay: return NousTheme.delegation
        case .connecting: return NousTheme.warn
        case .offline: return NousTheme.inkTertiary
        }
    }

    private var labelContent: some View {
        HStack(spacing: 5) {
            PulsingStatusDot(color: tintColor, isPulsing: status.badge == .connecting)
            Text(hubName)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(NousTheme.inkPrimary)
                .lineLimit(1)
                .truncationMode(.tail)
            if let rtt = status.rttMs, status.badge != .offline && status.badge != .connecting {
                Text("\(rtt)ms")
                    .font(.caption2.monospacedDigit().weight(.medium))
                    .foregroundStyle(NousTheme.inkSecondary)
                    .fixedSize()
            }
            if pendingCount > 0 {
                Text("\(pendingCount)")
                    .font(.caption2.monospacedDigit().weight(.bold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .background(NousTheme.warnButtonBg, in: Capsule())
                    .fixedSize()
            }
            Image(systemName: "chevron.down")
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(NousTheme.inkTertiary)
        }
        .frame(maxWidth: 215)
    }

    @ViewBuilder
    var body: some View {
        if inNativeToolbar, #available(iOS 26.0, *) {
            // Native Liquid Glass toolbar provides the pill chrome — omit inner material + stroke
            // so iOS 26 never renders a pill-inside-pill artifact.
            labelContent
                .padding(.horizontal, 6)
                .padding(.vertical, 4)
        } else {
            labelContent
                .padding(.horizontal, 11)
                .padding(.vertical, 6)
                .background(.ultraThinMaterial, in: Capsule())
                .overlay(
                    Capsule()
                        .strokeBorder(NousTheme.hairline, lineWidth: 1)
                )
        }
    }
}

struct PulsingStatusDot: View {
    let color: Color
    var isPulsing: Bool = false
    var size: CGFloat = 7
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var pulse = false

    private var shouldAnimatePulse: Bool {
        isPulsing && !reduceMotion
    }

    var body: some View {
        ZStack {
            if shouldAnimatePulse {
                Circle()
                    .fill(color.opacity(0.32))
                    .frame(width: size * 1.9, height: size * 1.9)
                    .scaleEffect(pulse ? 1.12 : 0.72)
                    .opacity(pulse ? 0.15 : 0.75)
                    .animation(.easeInOut(duration: 1.15).repeatForever(autoreverses: true), value: pulse)
            }
            Circle()
                .fill(color)
                .frame(width: size, height: size)
        }
        .frame(width: size * 2.2, height: size * 2.2)
        .clipped()
        .onAppear {
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("-nous-disable-animations") {
                return
            }
            #endif
            if shouldAnimatePulse { pulse = true }
        }
        .onChange(of: shouldAnimatePulse) { _, active in
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("-nous-disable-animations") {
                pulse = false
                return
            }
            #endif
            pulse = active
        }
    }
}

struct TransportBadgePill: View {
    let status: ConnectionStatus

    private var color: Color {
        switch status.badge {
        case .directLan: return NousTheme.ok
        case .directVpn: return NousTheme.accent
        case .e2eeRelay: return NousTheme.delegation
        case .connecting: return NousTheme.warn
        case .offline: return NousTheme.inkTertiary
        }
    }

    private var iconName: String {
        switch status.badge {
        case .directLan: return "wifi"
        case .directVpn: return "network.badge.shield.half.filled"
        case .e2eeRelay: return "lock.icloud"
        case .connecting: return "arrow.triangle.2.circlepath"
        case .offline: return "wifi.slash"
        }
    }

    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: iconName)
                .font(.caption2)
            Text(L10n.connectionBadge(status.badge))
                .font(.caption2.weight(.semibold))
                .lineLimit(1)
            if let rtt = status.rttMs {
                Text("· \(rtt)ms")
                    .font(.caption2.monospacedDigit())
                    .opacity(0.85)
                    .lineLimit(1)
            }
        }
        .lineLimit(1)
        .foregroundStyle(color)
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(color.opacity(0.13), in: Capsule())
        .fixedSize(horizontal: true, vertical: false)
        .layoutPriority(1)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("transport-badge-pill")
    }
}

struct NetworkBoundaryBadge: View {
    let boundary: NetworkBoundary

    private var color: Color {
        switch boundary {
        case .intranetOnly: return NousTheme.warn
        case .localOnly: return NousTheme.inkSecondary
        case .lan: return NousTheme.ok
        case .lanWithRelay: return NousTheme.delegation
        }
    }

    private var icon: String {
        switch boundary {
        case .intranetOnly: return "lock.shield"
        case .localOnly: return "laptopcomputer"
        case .lan: return "wifi"
        case .lanWithRelay: return "lock.icloud"
        }
    }

    var body: some View {
        Label(L10n.networkBoundary(boundary), systemImage: icon)
            .font(.caption2.weight(.medium))
            .lineLimit(1)
            .foregroundStyle(color)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(color.opacity(0.12), in: Capsule())
            .fixedSize(horizontal: true, vertical: false)
            .layoutPriority(1)
            .accessibilityIdentifier("network-boundary-badge")
    }
}

struct SessionStateBadge: View {
    let state: SessionDerivedState

    private var color: Color {
        switch state {
        case .running: return NousTheme.accent
        case .needsYou: return NousTheme.warn
        case .waitingWakeup: return NousTheme.wakeup
        case .waitingDelegation: return NousTheme.delegation
        case .idle: return NousTheme.inkTertiary
        case .error: return NousTheme.danger
        case .closed: return NousTheme.inkTertiary
        }
    }

    var body: some View {
        HStack(spacing: 5) {
            if state == .running {
                PulsingStatusDot(color: color, isPulsing: true, size: 6)
            } else if state == .needsYou || state == .error {
                Circle()
                    .fill(color)
                    .frame(width: 6, height: 6)
            }
            Text(L10n.sessionState(state))
                .font(.caption2.weight(.semibold))
                .lineLimit(1)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(color.opacity(0.13), in: Capsule())
        .clipShape(Capsule())
        .foregroundStyle(color)
        .fixedSize(horizontal: true, vertical: false)
    }
}

/// Reusable 1-tap native SwiftUI `Menu` for switching paired Hubs immediately with zero modal sheet,
/// plus direct shortcuts for Pair New Hub, Manage Hubs (full sheet), and Hub & Security Settings.
struct HubSwitcherMenu<LabelContent: View>: View {
    @Bindable var store: MultiHubStore
    let onOpenPair: () -> Void
    let onOpenManageHubs: () -> Void
    let onOpenSettings: () -> Void
    let accessibilityId: String
    @ViewBuilder let label: () -> LabelContent

    private static func boundaryIcon(for boundary: NetworkBoundary) -> String {
        switch boundary {
        case .intranetOnly: return "lock.shield"
        case .localOnly: return "laptopcomputer"
        case .lan: return "wifi"
        case .lanWithRelay: return "lock.icloud"
        }
    }

    var body: some View {
        let orderedHubs = HubSwitcherHelper.orderedHubs(store.hubs, activeHubId: store.activeHub?.id)
        Menu {
            if !orderedHubs.isEmpty {
                Section(L10n.t("Switch Hub", "切换 Hub")) {
                    ForEach(orderedHubs) { hub in
                        let isActive = hub.id == store.activeHub?.id
                        let subtitle = HubSwitcherHelper.subtitle(
                            for: hub,
                            boundaryLabel: L10n.networkBoundary(hub.networkBoundary)
                        )
                        Button {
                            let action = HubSwitcherHelper.resolveHubSelection(
                                targetHubId: hub.id,
                                activeHubId: store.activeHub?.id,
                                availableHubs: store.hubs
                            )
                            switch action {
                            case .noopAlreadyActive:
                                Haptics.light()
                            case .switchToHub(let hubId):
                                Haptics.selection()
                                Task { await store.switchHub(to: hubId) }
                            }
                        } label: {
                            Text(hub.cleanDisplayName)
                            if !subtitle.isEmpty {
                                Text(subtitle)
                            }
                            Image(systemName: isActive ? "checkmark" : Self.boundaryIcon(for: hub.networkBoundary))
                        }
                        .accessibilityIdentifier("hub-switcher-menu-hub-\(hub.id)")
                    }
                }
                Divider()
            }

            Button {
                Haptics.light()
                onOpenPair()
            } label: {
                Label(L10n.t("Pair New Hub…", "配对新 Hub…"), systemImage: "qrcode.viewfinder")
            }
            .accessibilityIdentifier("hub-switcher-pair-new")

            Button {
                Haptics.light()
                onOpenManageHubs()
            } label: {
                Label(L10n.t("Manage Hubs…", "管理 Hub…"), systemImage: "server.rack")
            }
            .accessibilityIdentifier("hub-switcher-manage-hubs")

            Button {
                Haptics.light()
                onOpenSettings()
            } label: {
                Label(L10n.t("Hub & Security Settings", "Hub 与安全设置"), systemImage: "gearshape")
            }
            .accessibilityIdentifier("hub-switcher-settings")
        } label: {
            label()
        }
        .accessibilityLabel(L10n.t(
            "Switch Hub: \(store.activeHub?.cleanDisplayName ?? "Pair Hub")",
            "切换 Hub：\(store.activeHub?.cleanDisplayName ?? "配对 Hub")"
        ))
        .accessibilityIdentifier(accessibilityId)
    }
}

/// Clean Calm Precision Hub Switcher sheet showing boundary badge, transport status, RTT, and pending count per Hub.
struct HubSwitcherSheet: View {
    @Bindable var store: MultiHubStore
    let onOpenPair: () -> Void
    let onOpenSettings: () -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Section(L10n.t("Connected Hubs", "已配对的 Hub")) {
                    ForEach(store.hubs) { hub in
                        let isActive = hub.id == store.activeHub?.id
                        Button {
                            Haptics.selection()
                            dismiss()
                            if !isActive {
                                Task { await store.switchHub(to: hub.id) }
                            }
                        } label: {
                            VStack(alignment: .leading, spacing: 8) {
                                HStack(spacing: 10) {
                                    PrismFacetMark(size: 32, showTileBackground: true)
                                    VStack(alignment: .leading, spacing: 2) {
                                        HStack(spacing: 6) {
                                            Text(hub.cleanDisplayName)
                                                .font(.subheadline.weight(.semibold))
                                                .foregroundStyle(NousTheme.inkPrimary)
                                            Text(hub.profileName)
                                                .font(.caption2.monospaced())
                                                .foregroundStyle(NousTheme.inkSecondary)
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 2)
                                                .background(NousTheme.surfaceSubtle, in: Capsule())
                                        }
                                        if let endpoint = hub.directUrls.first {
                                            Text(endpoint)
                                                .font(.caption2.monospaced())
                                                .foregroundStyle(NousTheme.inkTertiary)
                                                .lineLimit(1)
                                        }
                                    }
                                    Spacer()
                                    if isActive {
                                        if store.snapshot.inbox.actionableCount > 0 {
                                            Text("\(store.snapshot.inbox.actionableCount)")
                                                .font(.caption2.monospacedDigit().weight(.bold))
                                                .foregroundStyle(.white)
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 2)
                                                .background(NousTheme.warnButtonBg, in: Capsule())
                                        }
                                        Image(systemName: "checkmark.circle.fill")
                                            .foregroundStyle(NousTheme.accent)
                                    }
                                }

                                HStack(spacing: 6) {
                                    NetworkBoundaryBadge(boundary: hub.networkBoundary)
                                    if isActive {
                                        TransportBadgePill(status: store.connectionStatus)
                                    }
                                }
                            }
                            .padding(.vertical, 4)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("hub-switcher-sheet-row-\(hub.id)")
                    }
                }

                Section {
                    Button {
                        Haptics.light()
                        onOpenPair()
                    } label: {
                        Label(L10n.t("Pair New Hub", "配对新 Hub"), systemImage: "qrcode.viewfinder")
                            .foregroundStyle(NousTheme.accent)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .accessibilityIdentifier("hub-switcher-pair-new")

                    Button {
                        Haptics.light()
                        onOpenSettings()
                    } label: {
                        Label(L10n.t("Hub & Security Settings", "Hub 与安全设置"), systemImage: "gearshape")
                            .foregroundStyle(NousTheme.inkPrimary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .accessibilityIdentifier("hub-switcher-settings")
                }
            }
            .navigationTitle(L10n.t("Switch Hub", "切换 Hub"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Done", "完成")) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

/// Compact, non-intrusive Calm Precision offline reconnect strip rendered below the top bar
/// whenever a paired Hub's `connectionStatus.badge == .offline`.
struct OfflineReconnectBanner: View {
    @Bindable var store: MultiHubStore
    @State private var isReconnecting = false

    var body: some View {
        HStack(spacing: 8) {
            if isReconnecting || store.isSyncing {
                ProgressView()
                    .controlSize(.mini)
                    .tint(NousTheme.warn)
            } else {
                Image(systemName: "wifi.slash")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.warn)
            }

            Text(
                (isReconnecting || store.isSyncing)
                    ? L10n.t("Reconnecting to \(store.activeHub?.cleanDisplayName ?? "Hub")…", "正在重连 \(store.activeHub?.cleanDisplayName ?? "Hub")…")
                    : L10n.t("\(store.activeHub?.cleanDisplayName ?? "Hub") is offline", "\(store.activeHub?.cleanDisplayName ?? "Hub") 已离线")
            )
            .font(.caption.weight(.medium))
            .foregroundStyle(NousTheme.inkPrimary)
            .lineLimit(1)

            Spacer(minLength: 4)

            Button {
                guard !isReconnecting else { return }
                Haptics.medium()
                isReconnecting = true
                Task {
                    await store.reconnectActiveHub()
                    isReconnecting = false
                }
            } label: {
                Text(L10n.t("Reconnect", "立即重连"))
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(NousTheme.warn)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 4)
                    .background(NousTheme.warn.opacity(0.14), in: Capsule())
            }
            .buttonStyle(.plain)
            .disabled(isReconnecting || store.isSyncing)
            .accessibilityIdentifier("offline-reconnect-button")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(.regularMaterial, in: Capsule())
        .overlay(
            Capsule()
                .strokeBorder(NousTheme.warn.opacity(0.32), lineWidth: 1)
        )
        .padding(.horizontal, 14)
        .padding(.vertical, 6)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("offline-reconnect-banner")
    }
}

private struct OfflineReconnectInsetModifier: ViewModifier {
    @Bindable var store: MultiHubStore

    private var shouldShow: Bool {
        !store.hubs.isEmpty && store.connectionStatus.badge == .offline
    }

    func body(content: Content) -> some View {
        content
            .safeAreaInset(edge: .top, spacing: 0) {
                if shouldShow {
                    OfflineReconnectBanner(store: store)
                        .transition(.move(edge: .top).combined(with: .opacity))
                }
            }
            .animation(.easeInOut(duration: 0.2), value: shouldShow)
    }
}

extension View {
    func offlineReconnectInset(store: MultiHubStore) -> some View {
        modifier(OfflineReconnectInsetModifier(store: store))
    }
}

/// Payload prepared lazily on user tap so SwiftUI body/contextMenu rendering NEVER runs
/// synchronous Markdown export or secret-redaction regexes on the main thread.
struct LazySharePayload: Identifiable {
    let id = UUID()
    let subject: String
    let text: String
}

#if canImport(UIKit)
/// Lightweight native UIKit share sheet presented only when the user explicitly taps Share.
struct ActivityShareSheet: UIViewControllerRepresentable {
    let payload: LazySharePayload

    func makeUIViewController(context: Context) -> UIActivityViewController {
        let vc = UIActivityViewController(activityItems: [payload.text], applicationActivities: nil)
        vc.setValue(payload.subject, forKey: "subject")
        return vc
    }

    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}
#else
struct ActivityShareSheet: View {
    let payload: LazySharePayload
    var body: some View {
        Text(payload.text)
    }
}
#endif
