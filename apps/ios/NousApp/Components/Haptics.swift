import Foundation
#if canImport(UIKit)
import UIKit
#endif

/// Tasteful, zero-noise haptic feedback helper for key control-plane interactions.
@MainActor
enum Haptics {
    #if canImport(UIKit)
    private static let lightImpact = UIImpactFeedbackGenerator(style: .light)
    private static let mediumImpact = UIImpactFeedbackGenerator(style: .medium)
    private static let selectionGenerator = UISelectionFeedbackGenerator()
    private static let notificationGenerator = UINotificationFeedbackGenerator()
    #endif

    static func light() {
        #if canImport(UIKit)
        lightImpact.prepare()
        lightImpact.impactOccurred()
        #endif
    }

    static func medium() {
        #if canImport(UIKit)
        mediumImpact.prepare()
        mediumImpact.impactOccurred()
        #endif
    }

    static func selection() {
        #if canImport(UIKit)
        selectionGenerator.prepare()
        selectionGenerator.selectionChanged()
        #endif
    }

    static func success() {
        #if canImport(UIKit)
        notificationGenerator.prepare()
        notificationGenerator.notificationOccurred(.success)
        #endif
    }

    static func warning() {
        #if canImport(UIKit)
        notificationGenerator.prepare()
        notificationGenerator.notificationOccurred(.warning)
        #endif
    }

    static func error() {
        #if canImport(UIKit)
        notificationGenerator.prepare()
        notificationGenerator.notificationOccurred(.error)
        #endif
    }
}
