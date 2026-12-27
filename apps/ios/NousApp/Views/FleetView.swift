import NousCore
import SwiftUI

struct FleetView: View {
    @Bindable var store: MultiHubStore
    let onOpenSettings: () -> Void
    let onVoiceForBot: (BotSummary) -> Void

    private func latestSession(for bot: BotSummary) -> SessionSummary? {
        store.snapshot.sessions
            .filter { $0.botId == bot.id && !$0.archived && $0.rolledOverTo == nil }
            .sorted(by: { $0.updatedAt > $1.updatedAt })
            .first
    }

    var body: some View {
        List {
            Section {
                if store.snapshot.bots.isEmpty {
                    Text("No Bots loaded. Pair a Hub or pull to refresh.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                } else {
                    ForEach(store.snapshot.bots) { bot in
                        let active = latestSession(for: bot)
                        let node = store.snapshot.nodes.first(where: { $0.id == bot.defaultNodeId })
                        VStack(alignment: .leading, spacing: 6) {
                            HStack {
                                Text(bot.name)
                                    .font(.headline)
                                Text("@\(bot.slug)")
                                    .font(.caption.monospaced())
                                    .foregroundStyle(.secondary)
                                Spacer()
                                SessionStateBadge(state: active?.effectiveDerivedState ?? .idle)
                            }

                            HStack(spacing: 8) {
                                Label(node?.name ?? bot.defaultNodeId, systemImage: "server.rack")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                Spacer()
                                Text("\(bot.defaultModel)\(bot.defaultEffort.map { " · \($0)" } ?? "")")
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(.secondary)
                            }

                            if let preview = active?.lastMessagePreview ?? active?.displayTitle {
                                Text(preview)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }

                            Text("Tap to open · Long-press for Voice Dispatch")
                                .font(.caption2)
                                .foregroundStyle(.tertiary)
                        }
                        .padding(.vertical, 4)
                        .contentShape(Rectangle())
                        .onTapGesture {
                            Task {
                                if let existing = active {
                                    store.selectedTab = .sessions
                                    await store.openSession(existing.id)
                                } else {
                                    await store.startNewSession(botId: bot.id)
                                }
                            }
                        }
                        .onLongPressGesture {
                            onVoiceForBot(bot)
                        }
                    }
                }
            } header: {
                Text("Bots (\(store.snapshot.bots.count))")
            }

            Section("Execution Nodes (\(store.snapshot.nodes.count))") {
                ForEach(store.snapshot.nodes) { node in
                    HStack(spacing: 10) {
                        Circle()
                            .fill(node.status == "online" ? .green : .red)
                            .frame(width: 9, height: 9)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(node.name)
                                .font(.subheadline.weight(.medium))
                            Text("\(node.platform)/\(node.arch) · v\(node.agentVersion ?? "?")")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        if let cpu = node.cpuLoadPct {
                            Text(String(format: "CPU %.0f%%", cpu))
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                    }
                }
            }

            Section("Hubs & Security") {
                Button {
                    onOpenSettings()
                } label: {
                    Label("Multi-Hub, QR Pairing, Storage & Push Settings", systemImage: "gearshape.fill")
                }
            }
        }
        .navigationTitle("军团")
        .refreshable {
            await store.refreshActiveHub()
        }
    }
}
