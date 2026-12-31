import NousCore
import SwiftUI

private enum OnboardingSheet: Identifiable {
    case qr(initialInput: String?)
    case manual

    var id: String {
        switch self {
        case .qr(let input): return "qr:\(input ?? "")"
        case .manual: return "manual"
        }
    }
}

/// Dedicated full-screen Calm Precision first-run onboarding when zero Hubs are paired.
struct OnboardingView: View {
    @Bindable var store: MultiHubStore
    @State private var activeSheet: OnboardingSheet? = nil

    var body: some View {
        ZStack {
            NousTheme.canvas.ignoresSafeArea()

            GeometryReader { proxy in
                ScrollView(.vertical, showsIndicators: false) {
                    VStack(spacing: 0) {
                        Spacer(minLength: 24)

                        // Hero Brand Mark & Calm Precision Copy
                        VStack(spacing: 18) {
                            PrismFacetMark(size: 88, showTileBackground: true)
                                .accessibilityIdentifier("onboarding-brand-mark")

                            VStack(spacing: 8) {
                                Text("Nous")
                                    .font(.system(size: 34, weight: .bold, design: .rounded))
                                    .foregroundStyle(NousTheme.inkPrimary)

                                Text(L10n.t(
                                    "Your calm mobile cockpit for local-first AI agents.",
                                    "本地优先 AI Agent 军团的极简移动控制台。"
                                ))
                                .font(.subheadline)
                                .foregroundStyle(NousTheme.inkSecondary)
                                .multilineTextAlignment(.center)
                                .fixedSize(horizontal: false, vertical: true)
                                .padding(.horizontal, 28)
                            }
                        }

                        Spacer(minLength: 22)

                        // Capability Highlights Card
                        VStack(alignment: .leading, spacing: 14) {
                            featureRow(
                                icon: "lock.shield.fill",
                                tint: NousTheme.accent,
                                title: L10n.t("Direct LAN & E2EE Relay", "局域网直连与端到端中继"),
                                subtitle: L10n.t(
                                    "Zero-trust X25519 + Ed25519 encrypted tunnel with automatic LAN hot-switch.",
                                    "零信任 X25519 + Ed25519 加密隧道，局域网自动无感切回直连。"
                                )
                            )
                            Divider().overlay(NousTheme.hairline)
                            featureRow(
                                icon: "faceid",
                                tint: NousTheme.danger,
                                title: L10n.t("Biometric Security Redlines", "生物识别安全红线"),
                                subtitle: L10n.t(
                                    "Inspect full command diffs and authorize security redline actions with Face ID.",
                                    "完整预览操作上下文，使用面容 ID 精准授权单次安全红线执行。"
                                )
                            )
                            Divider().overlay(NousTheme.hairline)
                            featureRow(
                                icon: "waveform",
                                tint: NousTheme.ok,
                                title: L10n.t("On-Device Voice Dispatch", "端侧语音直达派单"),
                                subtitle: L10n.t(
                                    "Speak to any Bot with private on-device recognition and instant routing.",
                                    "本地语音识别自动匹配目标 Bot，随时随地发起或介入任务。"
                                )
                            )
                        }
                        .padding(18)
                        .calmCard(cornerRadius: 20, fill: NousTheme.surface, border: NousTheme.hairline)
                        .padding(.horizontal, 22)

                        Spacer(minLength: 24)

                        // Primary & Secondary Pairing CTAs
                        VStack(spacing: 12) {
                            Button {
                                Haptics.medium()
                                activeSheet = .qr(initialInput: store.pendingPairingUri)
                            } label: {
                                HStack(spacing: 8) {
                                    Image(systemName: "qrcode.viewfinder")
                                        .font(.body.weight(.semibold))
                                    Text(L10n.t("Scan Hub QR", "扫码配对 Hub"))
                                        .font(.body.weight(.semibold))
                                }
                                .foregroundStyle(NousTheme.primaryButtonFg)
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 14)
                                .background(NousTheme.primaryButtonBg, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                            }
                            .buttonStyle(CalmPressButtonStyle())
                            .accessibilityIdentifier("onboarding-scan-qr-button")

                            Button {
                                Haptics.light()
                                activeSheet = .manual
                            } label: {
                                HStack(spacing: 8) {
                                    Image(systemName: "doc.on.clipboard")
                                        .font(.subheadline.weight(.medium))
                                    Text(L10n.t("Paste Link / Manual Connect", "粘贴链接 / 手动连接"))
                                        .font(.subheadline.weight(.semibold))
                                }
                                .foregroundStyle(NousTheme.inkPrimary)
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 13)
                                .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                                        .strokeBorder(NousTheme.hairline, lineWidth: 1)
                                )
                            }
                            .buttonStyle(CalmPressButtonStyle())
                            .accessibilityIdentifier("onboarding-manual-connect-button")

                            Text(L10n.t(
                                "Open Nous Desktop → Settings → Mobile Pairing to generate a 60s QR ticket.",
                                "打开 Nous 桌面端 → 设置 → 移动端配对，生成 60 秒一次性配对码。"
                            ))
                            .font(.caption)
                            .foregroundStyle(NousTheme.inkTertiary)
                            .multilineTextAlignment(.center)
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.top, 4)
                            .padding(.horizontal, 12)
                        }
                        .padding(.horizontal, 22)
                        .padding(.bottom, 24)
                    }
                    .frame(maxWidth: 520)
                    .frame(maxWidth: .infinity, minHeight: proxy.size.height)
                }
                .scrollBounceBehavior(.basedOnSize)
            }
        }
        .onAppear {
            presentPendingPairingUriIfNeeded()
        }
        .onChange(of: store.pendingPairingUri) { _, _ in
            presentPendingPairingUriIfNeeded()
        }
        .sheet(item: $activeSheet, onDismiss: {
            if store.pendingPairingUri != nil {
                store.pendingPairingUri = nil
            }
        }) { sheet in
            switch sheet {
            case .qr(let initialInput):
                QRScannerSheetView(
                    store: store,
                    initialInput: initialInput ?? store.pendingPairingUri,
                    startInManualMode: false
                )
            case .manual:
                QRScannerSheetView(
                    store: store,
                    initialInput: nil,
                    startInManualMode: true
                )
            }
        }
    }

    private func presentPendingPairingUriIfNeeded() {
        guard let uri = store.pendingPairingUri?.trimmingCharacters(in: .whitespacesAndNewlines),
              !uri.isEmpty else { return }
        if case .qr = activeSheet { return }
        activeSheet = .qr(initialInput: uri)
    }

    private func featureRow(icon: String, tint: Color, title: String, subtitle: String) -> some View {
        HStack(alignment: .top, spacing: 12) {
            ZStack {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(tint.opacity(0.13))
                    .frame(width: 34, height: 34)
                Image(systemName: icon)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(tint)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)
                Text(subtitle)
                    .font(.caption)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}
