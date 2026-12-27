import SwiftUI

/// Crisp native SwiftUI Prism Facet vector emblem derived directly from `apps/web/public/icon.svg`.
struct PrismFacetMark: View {
    var size: CGFloat = 64
    var showTileBackground: Bool = true
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        ZStack {
            if showTileBackground {
                RoundedRectangle(cornerRadius: size * 0.24, style: .continuous)
                    .fill(
                        LinearGradient(
                            colors: colorScheme == .dark
                                ? [Color(red: 0.094, green: 0.106, blue: 0.145), Color(red: 0.055, green: 0.063, blue: 0.086)]
                                : [Color.white, Color(red: 0.922, green: 0.941, blue: 0.980)],
                            startPoint: .top,
                            endPoint: .bottom
                        )
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: size * 0.24, style: .continuous)
                            .strokeBorder(
                                colorScheme == .dark
                                    ? Color.white.opacity(0.12)
                                    : Color(red: 0.847, green: 0.882, blue: 0.941),
                                lineWidth: max(1, size * 0.014)
                            )
                    )
                    .shadow(
                        color: Color(red: 0.145, green: 0.388, blue: 0.922).opacity(colorScheme == .dark ? 0.22 : 0.10),
                        radius: size * 0.16,
                        y: size * 0.06
                    )
            }

            Canvas { ctx, canvasSize in
                let sx = canvasSize.width / 120.0
                let sy = canvasSize.height / 120.0
                func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
                    CGPoint(x: x * sx, y: y * sy)
                }

                // Ground glow ellipse
                let shadowRect = CGRect(x: 36 * sx, y: 94 * sy, width: 48 * sx, height: 10 * sy)
                ctx.fill(
                    Path(ellipseIn: shadowRect),
                    with: .color(Color(red: 0.231, green: 0.510, blue: 0.965).opacity(colorScheme == .dark ? 0.22 : 0.14))
                )

                // Top facet
                var topPath = Path()
                topPath.move(to: pt(60, 21))
                topPath.addLine(to: pt(91, 41))
                topPath.addLine(to: pt(60, 57))
                topPath.addLine(to: pt(29, 41))
                topPath.closeSubpath()
                ctx.fill(
                    topPath,
                    with: .linearGradient(
                        Gradient(colors: [
                            Color(red: 0.404, green: 0.910, blue: 0.976),
                            Color(red: 0.220, green: 0.741, blue: 0.973),
                        ]),
                        startPoint: pt(60, 20),
                        endPoint: pt(60, 58)
                    )
                )

                // Left facet
                var leftPath = Path()
                leftPath.move(to: pt(29, 41))
                leftPath.addLine(to: pt(60, 57))
                leftPath.addLine(to: pt(60, 95))
                leftPath.addLine(to: pt(29, 75))
                leftPath.closeSubpath()
                ctx.fill(
                    leftPath,
                    with: .linearGradient(
                        Gradient(colors: [
                            Color(red: 0.231, green: 0.510, blue: 0.965),
                            Color(red: 0.114, green: 0.306, blue: 0.847),
                        ]),
                        startPoint: pt(26, 42),
                        endPoint: pt(60, 96)
                    )
                )

                // Right facet
                var rightPath = Path()
                rightPath.move(to: pt(91, 41))
                rightPath.addLine(to: pt(91, 75))
                rightPath.addLine(to: pt(60, 95))
                rightPath.addLine(to: pt(60, 57))
                rightPath.closeSubpath()
                ctx.fill(
                    rightPath,
                    with: .linearGradient(
                        Gradient(colors: [
                            Color(red: 0.506, green: 0.549, blue: 0.973),
                            Color(red: 0.263, green: 0.220, blue: 0.792),
                        ]),
                        startPoint: pt(94, 42),
                        endPoint: pt(60, 98)
                    )
                )

                // Inner luminous diamond
                var innerPath = Path()
                innerPath.move(to: pt(60, 41))
                innerPath.addLine(to: pt(74, 57))
                innerPath.addLine(to: pt(60, 74))
                innerPath.addLine(to: pt(46, 57))
                innerPath.closeSubpath()
                ctx.fill(
                    innerPath,
                    with: .linearGradient(
                        Gradient(colors: [
                            Color.white.opacity(0.94),
                            Color(red: 0.859, green: 0.918, blue: 0.996).opacity(0.92),
                        ]),
                        startPoint: pt(46, 42),
                        endPoint: pt(74, 76)
                    )
                )

                // Crisp seam highlight lines
                var seams = Path()
                seams.move(to: pt(29, 41))
                seams.addLine(to: pt(60, 57))
                seams.addLine(to: pt(91, 41))
                seams.move(to: pt(60, 57))
                seams.addLine(to: pt(60, 95))
                ctx.stroke(
                    seams,
                    with: .color(Color.white.opacity(0.55)),
                    style: StrokeStyle(lineWidth: max(0.8, 1.6 * sx), lineCap: .round, lineJoin: .round)
                )
            }
            .padding(showTileBackground ? size * 0.04 : 0)
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// Deterministic Calm Precision monogram avatar for Bots.
/// Supports `invertedOnAccent` for high-contrast rendering inside filled accent capsules.
struct BotMonogramAvatar: View {
    let name: String
    let seed: String
    var size: CGFloat = 32
    var invertedOnAccent: Bool = false

    private var initials: String {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "N" }
        let parts = trimmed.split(whereSeparator: { $0.isWhitespace || $0 == "-" || $0 == "_" })
        if parts.count >= 2, let a = parts[0].first, let b = parts[1].first, a.isASCII && b.isASCII {
            return String([a, b]).uppercased()
        }
        return String(trimmed.prefix(1)).uppercased()
    }

    private var tint: Color {
        NousTheme.avatarTint(for: seed.isEmpty ? name : seed)
    }

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: size * 0.30, style: .continuous)
                .fill(invertedOnAccent ? Color.white.opacity(0.22) : tint.opacity(0.15))
                .overlay(
                    RoundedRectangle(cornerRadius: size * 0.30, style: .continuous)
                        .strokeBorder(invertedOnAccent ? Color.white.opacity(0.38) : tint.opacity(0.28), lineWidth: 1)
                )
            Text(initials)
                .font(.system(size: size * 0.44, weight: .semibold, design: .rounded))
                .foregroundStyle(invertedOnAccent ? Color.white : tint)
        }
        .frame(width: size, height: size)
    }
}

/// Floating Calm Precision dismissible error toast surfacing `store.lastErrorMessage`.
struct ErrorToastBanner: View {
    let message: String
    let onDismiss: () -> Void

    var body: some View {
        HStack(alignment: .center, spacing: 10) {
            Image(systemName: "exclamationmark.circle.fill")
                .font(.subheadline)
                .foregroundStyle(NousTheme.danger)
            Text(message)
                .font(.footnote.weight(.medium))
                .foregroundStyle(NousTheme.inkPrimary)
                .lineLimit(3)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button {
                Haptics.light()
                onDismiss()
            } label: {
                Image(systemName: "xmark")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.inkSecondary)
                    .padding(6)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L10n.t("Dismiss error", "关闭错误提示"))
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(NousTheme.danger.opacity(0.35), lineWidth: 1)
        )
        .shadow(color: Color.black.opacity(0.12), radius: 14, y: 6)
        .padding(.horizontal, 16)
        .accessibilityIdentifier("global-error-toast")
    }
}
