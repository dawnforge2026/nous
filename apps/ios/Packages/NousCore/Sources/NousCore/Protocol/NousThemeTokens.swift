import Foundation

/// Single source of truth for Calm Precision v2 color hex tokens (used by `NousTheme` in `NousApp`
/// and verified for WCAG AA >= 4.5:1 contrast in `NousCoreTests`).
public enum NousThemeTokens {
    public struct AdaptiveHex: Sendable, Equatable {
        public let light: UInt32
        public let dark: UInt32
        public let lightAlpha: Double
        public let darkAlpha: Double

        public init(
            light: UInt32,
            dark: UInt32,
            lightAlpha: Double = 1.0,
            darkAlpha: Double = 1.0
        ) {
            self.light = light
            self.dark = dark
            self.lightAlpha = lightAlpha
            self.darkAlpha = darkAlpha
        }
    }

    // Brand & Accent
    public static let accent = AdaptiveHex(light: 0x2563EB, dark: 0x60A5FA)
    public static let accentSoft = AdaptiveHex(light: 0x2563EB, dark: 0x60A5FA, lightAlpha: 0.11, darkAlpha: 0.18)
    public static let primaryButtonBg = AdaptiveHex(light: 0x2563EB, dark: 0x2563EB)
    public static let okButtonBg = AdaptiveHex(light: 0x0F766E, dark: 0x0F766E)
    public static let warnButtonBg = AdaptiveHex(light: 0xB45309, dark: 0xB45309)
    public static let delegationButtonBg = AdaptiveHex(light: 0x7C3AED, dark: 0x6D28D9)
    public static let dangerButtonFill = AdaptiveHex(light: 0xB91C1C, dark: 0xDC2626)

    // Surfaces (True 4-Step Elevation Ramp in Light & Dark Modes)
    // Light: surfaceSubtle (#EBEBEF) < surface (#F2F2F7) < surfaceElevated/cardBackground (#FFFFFF)
    // Dark:  canvas (#0E0F12) < surface (#131519) < surfaceElevated/cardBackground (#181A20) < surfaceSubtle (#1E2128)
    public static let canvas = AdaptiveHex(light: 0xFFFFFF, dark: 0x0E0F12)
    public static let surface = AdaptiveHex(light: 0xF2F2F7, dark: 0x131519)
    public static let surfaceElevated = AdaptiveHex(light: 0xFFFFFF, dark: 0x181A20)
    public static let surfaceSubtle = AdaptiveHex(light: 0xEBEBEF, dark: 0x1E2128)
    public static let cardBackground = AdaptiveHex(light: 0xFFFFFF, dark: 0x181A20)
    public static let codeBackground = AdaptiveHex(light: 0xF7F7F8, dark: 0x131519)
    public static let codeHeaderBackground = AdaptiveHex(light: 0xEBEBEF, dark: 0x1E2128)

    // Typography Ink (Light inkTertiary darkened to #57606F for >= 5.3:1 WCAG AA on surfaceSubtle/surface/canvas)
    public static let inkPrimary = AdaptiveHex(light: 0x111827, dark: 0xF3F4F6)
    public static let inkSecondary = AdaptiveHex(light: 0x4B5563, dark: 0x9CA3AF)
    public static let inkTertiary = AdaptiveHex(light: 0x57606F, dark: 0x8B93A1)
    public static let inkMuted = AdaptiveHex(light: 0x5B6472, dark: 0x949BA8, lightAlpha: 1.0, darkAlpha: 0.85)

    // Semantic Status Tokens
    public static let ok = AdaptiveHex(light: 0x0F766E, dark: 0x2DD4BF)
    public static let warn = AdaptiveHex(light: 0xB45309, dark: 0xF59E0B)
    public static let danger = AdaptiveHex(light: 0xB91C1C, dark: 0xF87171)
    public static let wakeup = AdaptiveHex(light: 0x0369A1, dark: 0x38BDF8)
    public static let delegation = AdaptiveHex(light: 0x7C3AED, dark: 0xC4B5FD)

    public static let white: UInt32 = 0xFFFFFF

    // MARK: - WCAG 2.1 Relative Luminance & Contrast Ratio

    public static func wcagContrastRatio(
        foregroundHex: UInt32,
        foregroundAlpha: Double = 1.0,
        backgroundHex: UInt32
    ) -> Double {
        let fgR = Double((foregroundHex >> 16) & 0xFF) / 255.0
        let fgG = Double((foregroundHex >> 8) & 0xFF) / 255.0
        let fgB = Double(foregroundHex & 0xFF) / 255.0

        let bgR = Double((backgroundHex >> 16) & 0xFF) / 255.0
        let bgG = Double((backgroundHex >> 8) & 0xFF) / 255.0
        let bgB = Double(backgroundHex & 0xFF) / 255.0

        let alpha = min(1.0, max(0.0, foregroundAlpha))
        let compR = fgR * alpha + bgR * (1.0 - alpha)
        let compG = fgG * alpha + bgG * (1.0 - alpha)
        let compB = fgB * alpha + bgB * (1.0 - alpha)

        let l1 = relativeLuminance(r: compR, g: compG, b: compB)
        let l2 = relativeLuminance(r: bgR, g: bgG, b: bgB)
        let lighter = max(l1, l2)
        let darker = min(l1, l2)
        return (lighter + 0.05) / (darker + 0.05)
    }

    public static func relativeLuminance(hex: UInt32) -> Double {
        let r = Double((hex >> 16) & 0xFF) / 255.0
        let g = Double((hex >> 8) & 0xFF) / 255.0
        let b = Double(hex & 0xFF) / 255.0
        return relativeLuminance(r: r, g: g, b: b)
    }

    private static func relativeLuminance(r: Double, g: Double, b: Double) -> Double {
        func linearize(_ c: Double) -> Double {
            c <= 0.04045 ? (c / 12.92) : pow((c + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b)
    }
}
