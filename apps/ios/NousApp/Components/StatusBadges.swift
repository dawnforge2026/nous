import NousCore
import SwiftUI

struct ConnectionBadgeCapsule: View {
    let hubName: String
    let status: ConnectionStatus

    private var tintColor: Color {
        switch status.badge {
        case .directLan: return .green
        case .directVpn: return .blue
        case .e2eeRelay: return .purple
        case .connecting: return .orange
        case .offline: return .secondary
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
        HStack(spacing: 6) {
            Circle()
                .fill(tintColor)
                .frame(width: 8, height: 8)
            Text(hubName)
                .font(.subheadline.weight(.semibold))
                .lineLimit(1)
            Image(systemName: iconName)
                .font(.caption2)
                .foregroundStyle(tintColor)
            Text(status.badge.label)
                .font(.caption2.weight(.medium))
                .foregroundStyle(tintColor)
            if let rtt = status.rttMs {
                Text("\(rtt)ms")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(.thinMaterial, in: Capsule())
    }
}

struct SessionStateBadge: View {
    let state: SessionDerivedState

    private var title: String {
        switch state {
        case .running: return "Running"
        case .needsYou: return "Needs You"
        case .waitingWakeup: return "Waiting"
        case .waitingDelegation: return "Delegating"
        case .idle: return "Idle"
        case .error: return "Error"
        case .closed: return "Closed"
        }
    }

    private var color: Color {
        switch state {
        case .running: return .blue
        case .needsYou: return .red
        case .waitingWakeup, .waitingDelegation: return .orange
        case .idle: return .secondary
        case .error: return .red
        case .closed: return .gray
        }
    }

    var body: some View {
        Text(title)
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(color.opacity(0.14), in: Capsule())
            .foregroundStyle(color)
    }
}
