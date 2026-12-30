import NousCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

/// Centralized Calm Precision v3 adaptive design tokens matching Nous Web & Desktop UI.
/// Light Elevation Ramp (`#EBEBEF` subtle < `#F2F2F7` surface < `#FFFFFF` elevated/card)
/// & Dark Obsidian Neutral (`#0E0F12`, `#131519`, `#181A20`, `#1E2128`), harmonized with iOS 17–26+ native materials.
enum NousTheme {
    // MARK: - Adaptive Color Helper

    static func adaptive(light: UInt32, dark: UInt32, lightAlpha: CGFloat = 1.0, darkAlpha: CGFloat = 1.0) -> Color {
        #if canImport(UIKit)
        return Color(UIColor { traits in
            if traits.userInterfaceStyle == .dark {
                return UIColor(hex: dark, alpha: darkAlpha)
            }
            return UIColor(hex: light, alpha: lightAlpha)
        })
        #else
        return Color(hex: light, alpha: lightAlpha)
        #endif
    }

    static func adaptive(_ token: NousThemeTokens.AdaptiveHex) -> Color {
        adaptive(
            light: token.light,
            dark: token.dark,
            lightAlpha: CGFloat(token.lightAlpha),
            darkAlpha: CGFloat(token.darkAlpha)
        )
    }

    // MARK: - Brand & Accent

    static let accent = adaptive(NousThemeTokens.accent)
    static let accentSoft = adaptive(NousThemeTokens.accentSoft)
    /// Dedicated solid primary CTA fill maintaining WCAG AA+ (>5.1:1) contrast with white text in BOTH Light & Dark modes.
    static let primaryButtonBg = adaptive(NousThemeTokens.primaryButtonBg)
    static let primaryButtonFg = Color.white
    /// High-contrast solid Teal fill (5.47:1 with white) for prominent confirm/dispatch buttons in BOTH Light & Dark modes.
    static let okButtonBg = adaptive(NousThemeTokens.okButtonBg)
    /// High-contrast solid Amber fill (5.02:1 with white) for prominent warning badges/CTAs in BOTH Light & Dark modes.
    static let warnButtonBg = adaptive(NousThemeTokens.warnButtonBg)
    /// High-contrast solid Violet fill for prominent delegation/relay pills with white text in BOTH Light & Dark modes.
    static let delegationButtonBg = adaptive(NousThemeTokens.delegationButtonBg)

    // MARK: - Surfaces & Hairlines

    static let canvas = adaptive(NousThemeTokens.canvas)
    static let surface = adaptive(NousThemeTokens.surface)
    static let surfaceElevated = adaptive(NousThemeTokens.surfaceElevated)
    static let surfaceSubtle = adaptive(NousThemeTokens.surfaceSubtle)
    static let cardBackground = adaptive(NousThemeTokens.cardBackground)
    static let codeBackground = adaptive(NousThemeTokens.codeBackground)
    static let codeHeaderBackground = adaptive(NousThemeTokens.codeHeaderBackground)
    static let hairline = adaptive(light: 0x111827, dark: 0xFFFFFF, lightAlpha: 0.08, darkAlpha: 0.09)
    static let strongHairline = adaptive(light: 0x111827, dark: 0xFFFFFF, lightAlpha: 0.14, darkAlpha: 0.15)

    // MARK: - Typography Ink

    static let inkPrimary = adaptive(NousThemeTokens.inkPrimary)
    static let inkSecondary = adaptive(NousThemeTokens.inkSecondary)
    static let inkTertiary = adaptive(NousThemeTokens.inkTertiary)
    static let inkMuted = adaptive(NousThemeTokens.inkMuted)

    // MARK: - Semantic Status Tokens

    /// OK / Online / Completed — Calm Teal
    static let ok = adaptive(NousThemeTokens.ok)
    /// Warn / Needs You Soft L2 / Pending — Amber
    static let warn = adaptive(NousThemeTokens.warn)
    /// Danger / Hard L2 / Error — Crimson
    static let danger = adaptive(NousThemeTokens.danger)
    /// High-contrast solid Crimson fill for prominent destructive CTAs with white labels in both Light & Dark modes.
    static let dangerButtonFill = adaptive(NousThemeTokens.dangerButtonFill)
    /// Wakeup / Scheduled — Sky (5.93:1 in Light)
    static let wakeup = adaptive(NousThemeTokens.wakeup)
    /// Delegation / Relay E2EE — Violet
    static let delegation = adaptive(NousThemeTokens.delegation)

    // MARK: - Syntax Highlighting Tokens

    static let syntaxKeyword = adaptive(light: 0x7C3AED, dark: 0xC4B5FD)
    static let syntaxString = adaptive(light: 0x0F766E, dark: 0x5EEAD4)
    static let syntaxComment = adaptive(light: 0x6B7280, dark: 0x8B949E)
    static let syntaxNumber = adaptive(light: 0xB45309, dark: 0xFBBF24)
    static let syntaxType = adaptive(light: 0x2563EB, dark: 0x60A5FA)
    static let syntaxProperty = adaptive(light: 0x0369A1, dark: 0x38BDF8)

    // MARK: - Radii & Spacing

    static let radiusSmall: CGFloat = 8
    static let radiusMedium: CGFloat = 12
    static let radiusLarge: CGFloat = 16
    static let radiusBubble: CGFloat = 18

    // MARK: - Deterministic Avatar Tint

    static let avatarPalette: [(light: UInt32, dark: UInt32)] = [
        (0x2563EB, 0x60A5FA), // Calm Sapphire
        (0x0F766E, 0x2DD4BF), // Calm Teal
        (0x7C3AED, 0xC4B5FD), // Delegation Violet
        (0x0284C7, 0x38BDF8), // Wakeup Sky
        (0xB45309, 0xF59E0B), // Warm Amber
        (0x4F46E5, 0x818CF8), // Prism Indigo
    ]

    static func avatarTint(for seed: String) -> Color {
        var hash: UInt64 = 14_695_981_039_346_656_037
        for byte in seed.utf8 {
            hash ^= UInt64(byte)
            hash &*= 1_099_511_628_211
        }
        let pair = avatarPalette[Int(hash % UInt64(avatarPalette.count))]
        return adaptive(light: pair.light, dark: pair.dark)
    }
}

#if canImport(UIKit)
private extension UIColor {
    convenience init(hex: UInt32, alpha: CGFloat = 1.0) {
        let r = CGFloat((hex >> 16) & 0xFF) / 255.0
        let g = CGFloat((hex >> 8) & 0xFF) / 255.0
        let b = CGFloat(hex & 0xFF) / 255.0
        self.init(red: r, green: g, blue: b, alpha: alpha)
    }
}
#endif

private extension Color {
    init(hex: UInt32, alpha: Double = 1.0) {
        let r = Double((hex >> 16) & 0xFF) / 255.0
        let g = Double((hex >> 8) & 0xFF) / 255.0
        let b = Double(hex & 0xFF) / 255.0
        self.init(.sRGB, red: r, green: g, blue: b, opacity: alpha)
    }
}

/// Subtle Calm Precision card container modifier with Light-Mode-only ambient elevation shadow
/// and crisp Dark-Mode hairline border.
struct CalmCardModifier: ViewModifier {
    var cornerRadius: CGFloat = NousTheme.radiusLarge
    var fill: Color = NousTheme.cardBackground
    var border: Color = NousTheme.hairline

    @Environment(\.colorScheme) private var colorScheme

    func body(content: Content) -> some View {
        content
            .background(fill, in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .strokeBorder(border, lineWidth: 1)
            )
            .shadow(
                color: colorScheme == .light ? Color.black.opacity(0.045) : .clear,
                radius: 6,
                x: 0,
                y: 2
            )
    }
}

/// Reusable grouped Form/List container theming matching Calm Precision v3 surface elevation.
struct NousGroupedFormStyleModifier: ViewModifier {
    func body(content: Content) -> some View {
        content
            .scrollContentBackground(.hidden)
            .background(NousTheme.surface.ignoresSafeArea())
    }
}

extension View {
    func calmCard(
        cornerRadius: CGFloat = NousTheme.radiusLarge,
        fill: Color = NousTheme.cardBackground,
        border: Color = NousTheme.hairline
    ) -> some View {
        modifier(CalmCardModifier(cornerRadius: cornerRadius, fill: fill, border: border))
    }

    func nousGroupedFormStyle() -> some View {
        modifier(NousGroupedFormStyleModifier())
    }
}

/// Tactile, subtle press feedback for custom plain buttons and interactive cards.
struct CalmPressButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.97 : 1.0)
            .opacity(configuration.isPressed ? 0.82 : 1.0)
            .animation(.easeOut(duration: 0.14), value: configuration.isPressed)
    }
}
