import NousCore
import SwiftUI

// MARK: - Subtle Global Amber Hub Drain Mode Ribbon (RootCockpitView)

struct HubDrainModeRibbonView: View {
    let status: HubDrainStatus
    let onOpenMaintenance: () -> Void

    private var activeCount: Int {
        status.activeSessionCount
    }

    private var ribbonText: String {
        if activeCount > 0 {
            return L10n.t(
                "Hub draining · \(activeCount) active session\(activeCount == 1 ? "" : "s") remaining",
                "Hub 正在排空维护 · 剩余 \(activeCount) 个活跃会话"
            )
        }
        return L10n.t(
            "Hub draining · Drained & ready for maintenance",
            "Hub 正在排空维护 · 已清空可重启"
        )
    }

    var body: some View {
        Button {
            Haptics.light()
            onOpenMaintenance()
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "pause.circle.fill")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(NousTheme.warn)

                Text(ribbonText)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)

                Spacer(minLength: 4)

                Text(L10n.t("Manage", "维护"))
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(NousTheme.warnButtonBg, in: Capsule())
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(.regularMaterial, in: Capsule())
            .overlay(
                Capsule()
                    .strokeBorder(NousTheme.warn.opacity(0.45), lineWidth: 1)
            )
            .shadow(color: Color.black.opacity(0.08), radius: 6, y: 2)
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 14)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("hub-drain-mode-ribbon")
    }
}

private struct HubDrainRibbonInsetModifier: ViewModifier {
    @Bindable var store: MultiHubStore
    let onOpenMaintenance: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var activeDrainStatus: HubDrainStatus? {
        guard let status = store.hubDrainStatus, status.draining else { return nil }
        return status
    }

    func body(content: Content) -> some View {
        content
            .safeAreaInset(edge: .top, spacing: 0) {
                if let status = activeDrainStatus {
                    HubDrainModeRibbonView(status: status, onOpenMaintenance: onOpenMaintenance)
                        .padding(.vertical, 6)
                        .transition(reduceMotion ? .opacity : .move(edge: .top).combined(with: .opacity))
                }
            }
            .animation(reduceMotion ? nil : .easeInOut(duration: 0.2), value: activeDrainStatus?.draining ?? false)
    }
}

extension View {
    func hubDrainRibbonInset(
        store: MultiHubStore,
        onOpenMaintenance: @escaping () -> Void
    ) -> some View {
        modifier(HubDrainRibbonInsetModifier(store: store, onOpenMaintenance: onOpenMaintenance))
    }
}

// MARK: - Pushed Full-Screen Hub Maintenance View

struct HubMaintenanceView: View {
    @Bindable var store: MultiHubStore

    var body: some View {
        Form {
            HubMaintenanceSectionView(store: store)
        }
        .nousGroupedFormStyle()
        .navigationTitle(L10n.t("Hub Maintenance", "Hub 维护与排空"))
        .navigationBarTitleDisplayMode(.inline)
        .refreshable {
            await store.fetchHubDrainStatus()
            await store.fetchLifecycleStatus()
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("hub-maintenance-view")
    }
}

// MARK: - Face-ID-Gated Hub Maintenance Section

private enum HubMaintenanceBusyAction: Equatable {
    case enterDrain
    case exitDrain
    case safeRestart
    case forceRestart
}

struct HubMaintenanceSectionView: View {
    @Bindable var store: MultiHubStore

    @State private var drainReasonDraft: String = ""
    @State private var busyAction: HubMaintenanceBusyAction? = nil
    @State private var statusBanner: String? = nil
    @State private var statusIsError = false
    @State private var blockingActiveSessions: [HubBlockingActiveSession] = []

    @State private var showEnterDrainConfirm = false
    @State private var showExitDrainConfirm = false
    @State private var showSafeRestartConfirm = false
    @State private var showForceRestartConfirm = false

    private var isAnyActionBusy: Bool {
        busyAction != nil
    }

    private var drainStatus: HubDrainStatus? {
        store.hubDrainStatus
    }

    private var isDraining: Bool {
        drainStatus?.draining == true
    }

    var body: some View {
        Section {
            if store.isLifecycleUnsupported && drainStatus == nil {
                HStack(spacing: 8) {
                    Image(systemName: "info.circle")
                        .foregroundStyle(NousTheme.inkTertiary)
                    Text(L10n.t(
                        "Remote drain & safe restart controls require a newer Hub version.",
                        "此 Hub 版本暂不支持远程排空与安全重启控制。"
                    ))
                    .font(.caption)
                    .foregroundStyle(NousTheme.inkSecondary)
                }
                .accessibilityIdentifier("hub-maintenance-unsupported-row")
            } else {
                // Status summary row
                HStack(spacing: 10) {
                    Image(systemName: isDraining ? "pause.circle.fill" : "checkmark.circle.fill")
                        .font(.title3)
                        .foregroundStyle(isDraining ? NousTheme.warn : NousTheme.ok)

                    VStack(alignment: .leading, spacing: 2) {
                        Text(
                            isDraining
                                ? L10n.t("Drain Mode Active", "排空维护中")
                                : L10n.t("Normal Operation", "正常运行")
                        )
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                        .accessibilityIdentifier("hub-maintenance-state-label")

                        Text(statusSubtitle)
                            .font(.caption2)
                            .foregroundStyle(NousTheme.inkSecondary)
                            .lineLimit(2)
                    }

                    Spacer(minLength: 4)

                    if let version = store.hubLifecycleStatus?.currentVersion, !version.isEmpty {
                        Text("v\(version)")
                            .font(.caption2.monospaced().weight(.medium))
                            .foregroundStyle(NousTheme.inkSecondary)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(NousTheme.surfaceSubtle, in: Capsule())
                    }
                }
                .padding(.vertical, 2)

                // Active in-flight jobs blocking drain
                if let jobs = drainStatus?.activeJobs, !jobs.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(L10n.t(
                            "In-Flight Active Sessions (\(drainStatus?.activeSessionCount ?? jobs.count))",
                            "正在运行的活跃会话 (\(drainStatus?.activeSessionCount ?? jobs.count))"
                        ))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.warn)

                        ForEach(jobs.prefix(5)) { job in
                            HStack(spacing: 6) {
                                Circle()
                                    .fill(NousTheme.warn)
                                    .frame(width: 6, height: 6)
                                Text(job.sessionTitle?.isEmpty == false ? job.sessionTitle! : job.sessionId)
                                    .font(.caption)
                                    .foregroundStyle(NousTheme.inkPrimary)
                                    .lineLimit(1)
                                Spacer(minLength: 4)
                                Text(job.state)
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(NousTheme.inkSecondary)
                            }
                        }
                    }
                    .padding(.vertical, 4)
                    .accessibilityIdentifier("hub-maintenance-active-jobs")
                }

                // HTTP 409 ACTIVE_SESSIONS_RUNNING blocking alert card
                if !blockingActiveSessions.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 6) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .font(.caption.weight(.bold))
                                .foregroundStyle(NousTheme.warn)
                            Text(L10n.t(
                                "Safe Restart Blocked · \(blockingActiveSessions.count) Active Session\(blockingActiveSessions.count == 1 ? "" : "s")",
                                "安全重启已拦截 · \(blockingActiveSessions.count) 个活跃会话仍在运行"
                            ))
                            .font(.caption.weight(.bold))
                            .foregroundStyle(NousTheme.inkPrimary)
                        }

                        ForEach(blockingActiveSessions.prefix(5)) { sess in
                            HStack(spacing: 6) {
                                Text("•")
                                    .foregroundStyle(NousTheme.warn)
                                Text(sess.title?.isEmpty == false ? sess.title! : sess.id)
                                    .font(.caption2)
                                    .foregroundStyle(NousTheme.inkPrimary)
                                    .lineLimit(1)
                                Spacer()
                                Text(sess.status)
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(NousTheme.inkSecondary)
                            }
                        }

                        Button(role: .destructive) {
                            Haptics.warning()
                            showForceRestartConfirm = true
                        } label: {
                            HStack(spacing: 6) {
                                if busyAction == .forceRestart {
                                    ProgressView()
                                        .controlSize(.mini)
                                        .tint(.white)
                                } else {
                                    Image(systemName: "faceid")
                                }
                                Text(L10n.t("Force Restart Anyway (Face ID)", "强制重启（需面容 ID 验证）"))
                            }
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.white)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 8)
                            .background(NousTheme.dangerButtonFill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        }
                        .buttonStyle(.plain)
                        .disabled(isAnyActionBusy)
                        .accessibilityIdentifier("hub-maintenance-force-restart-button")
                    }
                    .padding(10)
                    .calmCard(
                        cornerRadius: 12,
                        fill: NousTheme.warn.opacity(0.08),
                        border: NousTheme.warn.opacity(0.35)
                    )
                    .accessibilityIdentifier("hub-maintenance-409-blocking-card")
                }

                // Optional Drain Reason field when not draining
                if !isDraining {
                    TextField(
                        L10n.t("Drain reason (optional, e.g. upgrade)", "排空原因（可选，如升级维护）"),
                        text: $drainReasonDraft
                    )
                    .font(.subheadline)
                    .autocorrectionDisabled()
                    .accessibilityIdentifier("hub-maintenance-drain-reason-field")
                }

                // Primary Face-ID-gated Drain / Undrain Button
                if isDraining {
                    Button {
                        Haptics.medium()
                        showExitDrainConfirm = true
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "play.circle.fill")
                                .font(.subheadline.weight(.semibold))
                            Text(L10n.t("Exit Drain Mode (Undrain)", "取消排空维护 (Undrain)"))
                                .font(.subheadline.weight(.semibold))
                            Spacer()
                            if busyAction == .exitDrain {
                                ProgressView()
                                    .controlSize(.small)
                            }
                        }
                        .foregroundStyle(NousTheme.ok)
                    }
                    .disabled(isAnyActionBusy)
                    .accessibilityIdentifier("hub-maintenance-undrain-button")
                } else {
                    Button {
                        Haptics.medium()
                        showEnterDrainConfirm = true
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "faceid")
                                .font(.subheadline.weight(.semibold))
                            Text(L10n.t("Enter Drain Mode (Face ID)", "进入排空维护（面容 ID）"))
                                .font(.subheadline.weight(.semibold))
                            Spacer()
                            if busyAction == .enterDrain {
                                ProgressView()
                                    .controlSize(.small)
                            }
                        }
                        .foregroundStyle(NousTheme.warn)
                    }
                    .disabled(isAnyActionBusy)
                    .accessibilityIdentifier("hub-maintenance-drain-button")
                }

                // Face-ID-gated Safe Restart Button
                Button(role: .destructive) {
                    Haptics.warning()
                    showSafeRestartConfirm = true
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "arrow.clockwise.circle.fill")
                            .font(.subheadline.weight(.semibold))
                        Text(L10n.t("Safe Restart Hub (Face ID)", "安全重启 Hub（面容 ID）"))
                            .font(.subheadline.weight(.semibold))
                        Spacer()
                        if busyAction == .safeRestart {
                            ProgressView()
                                .controlSize(.small)
                        }
                    }
                    .foregroundStyle(NousTheme.danger)
                }
                .disabled(isAnyActionBusy)
                .accessibilityIdentifier("hub-maintenance-safe-restart-button")

                // Feedback message
                if let msg = statusBanner, !msg.isEmpty {
                    Text(msg)
                        .font(.caption)
                        .foregroundStyle(statusIsError ? NousTheme.danger : NousTheme.ok)
                        .accessibilityIdentifier("hub-maintenance-feedback-text")
                }
            }
        } header: {
            Text(L10n.t("Hub Maintenance & Drain Mode", "Hub 维护与排空模式"))
        } footer: {
            Text(L10n.t(
                "Drain Mode pauses dispatching new turns so active sessions can finish cleanly before restarting the Hub. Destructive actions require Face ID / device passcode.",
                "排空模式将暂停派发新轮次，等待活跃会话平滑结束后再重启 Hub。高危维护操作需通过面容 ID 或设备密码验证。"
            ))
        }
        .listRowBackground(NousTheme.cardBackground)
        .task(id: store.activeHub?.id) {
            await store.fetchHubDrainStatus()
            await store.fetchLifecycleStatus()
        }
        .confirmationDialog(
            L10n.t("Enter Hub Drain Mode?", "进入 Hub 排空维护模式？"),
            isPresented: $showEnterDrainConfirm,
            titleVisibility: .visible
        ) {
            Button(L10n.t("Authenticate & Enter Drain Mode", "验证并进入排空模式"), role: .destructive) {
                Task { await performEnterDrain() }
            }
            Button(L10n.t("Cancel", "取消"), role: .cancel) {}
        } message: {
            Text(L10n.t(
                "New turns will queue safely while currently running sessions finish. Face ID / passcode confirmation is required.",
                "新任务将安全排队，不会中断当前运行中的会话。需要面容 ID / 设备密码确认。"
            ))
        }
        .confirmationDialog(
            L10n.t("Exit Drain Mode?", "取消 Hub 排空维护？"),
            isPresented: $showExitDrainConfirm,
            titleVisibility: .visible
        ) {
            Button(L10n.t("Resume Normal Dispatch", "恢复正常派单")) {
                Task { await performExitDrain() }
            }
            Button(L10n.t("Cancel", "取消"), role: .cancel) {}
        } message: {
            Text(L10n.t(
                "Any queued turns will resume dispatching immediately.",
                "排队中的轮次将立即恢复派发。"
            ))
        }
        .confirmationDialog(
            L10n.t("Safe Restart Hub?", "确认安全重启 Hub？"),
            isPresented: $showSafeRestartConfirm,
            titleVisibility: .visible
        ) {
            Button(L10n.t("Authenticate & Safe Restart", "验证并安全重启"), role: .destructive) {
                Task { await performRestart(force: false) }
            }
            Button(L10n.t("Cancel", "取消"), role: .cancel) {}
        } message: {
            Text(L10n.t(
                "Hub will verify that no sibling sessions are actively running before restarting. Face ID / passcode confirmation is required.",
                "Hub 将检查是否存在运行中的活跃会话后再执行安全重启。需要面容 ID / 设备密码确认。"
            ))
        }
        .confirmationDialog(
            L10n.t("Force Restart Hub?", "强制重启 Hub？"),
            isPresented: $showForceRestartConfirm,
            titleVisibility: .visible
        ) {
            Button(L10n.t("Authenticate & Force Restart", "验证并强制重启"), role: .destructive) {
                Task { await performRestart(force: true) }
            }
            Button(L10n.t("Cancel", "取消"), role: .cancel) {}
        } message: {
            Text(L10n.t(
                "This bypasses the active-sessions safeguard and restarts the Hub immediately. Active turns may be interrupted.",
                "强制重启将绕过活跃会话保护并立即重启 Hub，可能导致正在运行的轮次中断。"
            ))
        }
    }

    // MARK: - Subtitles

    private var statusSubtitle: String {
        guard let d = drainStatus else {
            return L10n.t("Ready · Tap actions below to manage maintenance", "就绪 · 可执行排空或安全重启")
        }
        if d.draining {
            var parts: [String] = []
            if let reason = d.reason, !reason.isEmpty {
                parts.append(reason)
            }
            parts.append(L10n.t(
                "\(d.activeSessionCount) active · \(d.queuedTurns) queued",
                "\(d.activeSessionCount) 活跃 · \(d.queuedTurns) 排队"
            ))
            return parts.joined(separator: " · ")
        }
        if d.activeSessionCount > 0 {
            return L10n.t(
                "\(d.activeSessionCount) active session\(d.activeSessionCount == 1 ? "" : "s") running",
                "当前有 \(d.activeSessionCount) 个活跃会话正在执行"
            )
        }
        return L10n.t("All clear · 0 active jobs", "空闲无阻塞 · 0 个活跃任务")
    }

    // MARK: - Actions

    private func performEnterDrain() async {
        guard !isAnyActionBusy else { return }
        busyAction = .enterDrain
        defer { busyAction = nil }
        statusBanner = nil
        blockingActiveSessions = []
        do {
            let updated = try await store.enterHubDrainMode(reason: drainReasonDraft)
            Haptics.success()
            statusIsError = false
            statusBanner = L10n.t(
                "Drain Mode enabled (\(updated.activeSessionCount) active session(s) remaining).",
                "已进入排空维护模式（剩余 \(updated.activeSessionCount) 个活跃会话）。"
            )
        } catch let err as HubMaintenanceError {
            Haptics.error()
            statusIsError = true
            statusBanner = err.localizedDescription
        } catch {
            Haptics.error()
            statusIsError = true
            statusBanner = error.localizedDescription
        }
    }

    private func performExitDrain() async {
        guard !isAnyActionBusy else { return }
        busyAction = .exitDrain
        defer { busyAction = nil }
        statusBanner = nil
        blockingActiveSessions = []
        do {
            let res = try await store.exitHubDrainMode()
            Haptics.success()
            statusIsError = false
            statusBanner = L10n.t(
                "Drain Mode exited (\(res.resumedQueuedTurns) queued turn(s) resumed).",
                "已退出排空维护（恢复了 \(res.resumedQueuedTurns) 个排队轮次）。"
            )
        } catch {
            Haptics.error()
            statusIsError = true
            statusBanner = error.localizedDescription
        }
    }

    private func performRestart(force: Bool) async {
        guard !isAnyActionBusy else { return }
        busyAction = force ? .forceRestart : .safeRestart
        defer { busyAction = nil }
        statusBanner = nil
        blockingActiveSessions = []
        do {
            let receipt = try await store.triggerHubRestart(force: force)
            Haptics.success()
            statusIsError = false
            statusBanner = L10n.t(
                "Hub restart scheduled (op: \(receipt.operationId)). Reconnecting automatically…",
                "已下发 Hub 重启指令（操作号：\(receipt.operationId)），将自动重连…"
            )
        } catch HubMaintenanceError.activeSessionsRunning(let message, let sessions) {
            Haptics.warning()
            blockingActiveSessions = sessions
            statusIsError = true
            statusBanner = sessions.isEmpty
                ? message
                : L10n.t(
                    "Safe restart blocked: \(sessions.count) active session(s) are still running. Wait for Drain Mode to clear or Force Restart.",
                    "安全重启已拦截：仍有 \(sessions.count) 个活跃会话运行中。请等待排空完成或选择强制重启。"
                )
        } catch let err as HubMaintenanceError {
            Haptics.error()
            statusIsError = true
            statusBanner = err.localizedDescription
        } catch {
            Haptics.error()
            statusIsError = true
            statusBanner = error.localizedDescription
        }
    }
}
