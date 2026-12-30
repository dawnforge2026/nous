import SwiftUI
import WidgetKit

@main
struct NousWidgetsBundle: WidgetBundle {
    var body: some Widget {
        NousCommanderWidget()
        #if canImport(ActivityKit) && os(iOS)
        NousTurnLiveActivity()
        #endif
    }
}
