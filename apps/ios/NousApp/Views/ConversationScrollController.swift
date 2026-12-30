import Foundation
import Observation
import SwiftUI

// MARK: - Isolated Conversation Scroll Controller (Zero Parent @State Mutation on 20Hz Streaming)

/// Reference-type `@MainActor @Observable` scroll coordinator owned outside `ConversationDetailView`'s
/// timeline body. Streaming bottom-pin commands invoke `performScrollToBottom` directly without
/// mutating any `@State` on `ConversationDetailView`, eliminating 20Hz full-tree re-evaluations.
@MainActor
@Observable
final class ConversationScrollController {
    var isPinnedToBottom: Bool = true
    var isViewportShort: Bool = false
    var hasSettledInitialScroll: Bool = false

    @ObservationIgnored var heightBeforePrepend: CGFloat? = nil
    @ObservationIgnored var offsetBeforePrepend: CGFloat? = nil
    @ObservationIgnored var pendingPrependAnchorId: String? = nil
    @ObservationIgnored var prependReadyForRestore: Bool = false
    @ObservationIgnored var prependToken: Int = 0
    @ObservationIgnored var lastContentHeight: CGFloat = 0
    @ObservationIgnored var currentOffsetY: CGFloat = 0
    @ObservationIgnored var isUserScrollingDown: Bool = false
    @ObservationIgnored var lastLegacyPaginateAt: Date = .distantPast

    /// Imperative scroll handler registered by `IOS18ConversationScrollContainer` (or legacy `ScrollViewProxy`).
    /// Marked `@ObservationIgnored` so calling `requestScrollToBottom` at 20Hz NEVER invalidates any SwiftUI view body.
    @ObservationIgnored var performScrollToBottom: ((Bool) -> Void)? = nil

    @discardableResult
    func beginPrependCapture(anchorId: String?) -> Int {
        prependToken &+= 1
        pendingPrependAnchorId = anchorId
        prependReadyForRestore = false
        if heightBeforePrepend == nil && lastContentHeight > 0 {
            heightBeforePrepend = lastContentHeight
            offsetBeforePrepend = currentOffsetY
        }
        return prependToken
    }

    func cancelPrependRestore() {
        prependToken &+= 1
        heightBeforePrepend = nil
        offsetBeforePrepend = nil
        pendingPrependAnchorId = nil
        prependReadyForRestore = false
    }

    func resetForSession(startAtTop: Bool, hasHighlightTurn: Bool) {
        hasSettledInitialScroll = false
        cancelPrependRestore()
        lastContentHeight = 0
        currentOffsetY = 0
        isUserScrollingDown = false
        let shouldPin = !(startAtTop || hasHighlightTurn)
        if isPinnedToBottom != shouldPin {
            isPinnedToBottom = shouldPin
        }
    }

    func requestScrollToBottom(animated: Bool) {
        cancelPrependRestore()
        if !isPinnedToBottom {
            isPinnedToBottom = true
        }
        performScrollToBottom?(animated)
    }

    func requestScrollToBottomIfPinned(animated: Bool) {
        guard isPinnedToBottom else { return }
        requestScrollToBottom(animated: animated)
    }
}

/// Tiny leaf view that observes ONLY `scrollController.isPinnedToBottom` and `scrollController.isViewportShort`
/// so showing/hiding the scroll-to-bottom pill NEVER re-evaluates `ConversationDetailView.body`.
struct ScrollToBottomFloatingButton: View {
    let scrollController: ConversationScrollController
    let onTap: () -> Void

    var body: some View {
        if !scrollController.isPinnedToBottom && !scrollController.isViewportShort {
            Button {
                Haptics.light()
                onTap()
            } label: {
                Image(systemName: "arrow.down")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)
                    .frame(width: 38, height: 38)
                    .background(.regularMaterial, in: Circle())
                    .overlay(Circle().strokeBorder(NousTheme.hairline, lineWidth: 1))
                    .shadow(color: Color.black.opacity(0.14), radius: 8, y: 4)
            }
            .buttonStyle(CalmPressButtonStyle())
            .padding(.trailing, 16)
            .padding(.bottom, 12)
            .transition(.scale.combined(with: .opacity))
            .accessibilityLabel(L10n.t("Scroll to bottom", "回到底部"))
            .accessibilityIdentifier("conversation-scroll-bottom-button")
        }
    }
}

// MARK: - Hysteresis Bottom-Pin & WeChat-Style Infinite History Scroll Geometry

@available(iOS 18.0, *)
struct IOS18ConversationScrollContainer<Content: View>: View {
    let sessionId: String
    let initialAnchor: UnitPoint
    let scrollController: ConversationScrollController
    let canLoadMore: Bool
    let isLoadingMore: Bool
    let onTriggerLoadMore: () -> Void
    @ViewBuilder let content: () -> Content

    @State private var scrollPosition: ScrollPosition
    @State private var isUserScrolling = false
    @State private var lastDistanceFromBottom: CGFloat = 0
    @State private var settleBottomTask: Task<Void, Never>? = nil

    init(
        sessionId: String,
        initialAnchor: UnitPoint,
        scrollController: ConversationScrollController,
        canLoadMore: Bool,
        isLoadingMore: Bool,
        onTriggerLoadMore: @escaping () -> Void,
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.sessionId = sessionId
        self.initialAnchor = initialAnchor
        self.scrollController = scrollController
        self.canLoadMore = canLoadMore
        self.isLoadingMore = isLoadingMore
        self.onTriggerLoadMore = onTriggerLoadMore
        self.content = content
        self._scrollPosition = State(initialValue: ScrollPosition(edge: initialAnchor == .top ? .top : .bottom))
    }

    var body: some View {
        ScrollView {
            content()
        }
        .defaultScrollAnchor(initialAnchor, for: .initialOffset)
        .contentMargins(.bottom, 16, for: .scrollContent)
        .modifier(IOS18ScrollGeometryModifier(
            scrollPosition: $scrollPosition,
            scrollController: scrollController,
            isUserScrolling: $isUserScrolling,
            lastDistanceFromBottom: $lastDistanceFromBottom,
            canLoadMore: canLoadMore,
            isLoadingMore: isLoadingMore,
            onTriggerLoadMore: onTriggerLoadMore
        ))
        .background(NousTheme.canvas)
        .scrollDismissesKeyboard(.interactively)
        .accessibilityIdentifier("conversation-scroll-view")
        .onAppear {
            scrollController.performScrollToBottom = { animated in
                executeScrollToBottom(animated: animated)
            }
        }
        .onChange(of: sessionId) { _, _ in
            settleBottomTask?.cancel()
            settleBottomTask = nil
            scrollController.cancelPrependRestore()
            scrollPosition = ScrollPosition(edge: initialAnchor == .top ? .top : .bottom)
            scrollController.performScrollToBottom = { animated in
                executeScrollToBottom(animated: animated)
            }
        }
        .onDisappear {
            settleBottomTask?.cancel()
            settleBottomTask = nil
            scrollController.performScrollToBottom = nil
        }
    }

    private func executeScrollToBottom(animated: Bool) {
        settleBottomTask?.cancel()
        scrollController.cancelPrependRestore()
        if !scrollController.isPinnedToBottom {
            scrollController.isPinnedToBottom = true
        }

        if animated {
            withAnimation(.easeOut(duration: 0.22)) {
                scrollPosition.scrollTo(edge: .bottom)
            }
        } else {
            var txn = Transaction()
            txn.disablesAnimations = true
            withTransaction(txn) {
                scrollPosition.scrollTo(edge: .bottom)
            }
        }

        // After LazyVStack materializes tail rows on long jumps, re-align if estimated heights shifted
        let settleDelayMs = animated ? 250 : 60
        settleBottomTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(settleDelayMs))
            guard !Task.isCancelled, scrollController.isPinnedToBottom, !isUserScrolling else { return }
            if lastDistanceFromBottom > 6 {
                var txn = Transaction()
                txn.disablesAnimations = true
                withTransaction(txn) {
                    scrollPosition.scrollTo(edge: .bottom)
                }
            }
        }
    }
}

@available(iOS 18.0, *)
private struct IOS18ScrollGeometryModifier: ViewModifier {
    @Binding var scrollPosition: ScrollPosition
    let scrollController: ConversationScrollController
    @Binding var isUserScrolling: Bool
    @Binding var lastDistanceFromBottom: CGFloat
    let canLoadMore: Bool
    let isLoadingMore: Bool
    let onTriggerLoadMore: () -> Void

    @State private var lastContentHeight: CGFloat = 0
    @State private var lastOffsetY: CGFloat = 0
    @State private var lastTriggerAt: Date = .distantPast
    @State private var prependCleanupTask: Task<Void, Never>? = nil

    private struct ScrollMetrics: Equatable {
        let offsetY: CGFloat
        let contentHeight: CGFloat
        let containerHeight: CGFloat
    }

    func body(content: Content) -> some View {
        content
            .scrollPosition($scrollPosition)
            .onScrollPhaseChange { _, newPhase in
                isUserScrolling = (newPhase == .interacting || newPhase == .decelerating)
                if !isUserScrolling {
                    scrollController.isUserScrollingDown = false
                }
            }
            .onScrollGeometryChange(for: ScrollMetrics.self) { geo in
                ScrollMetrics(
                    offsetY: geo.contentOffset.y + geo.contentInsets.top,
                    contentHeight: geo.contentSize.height,
                    containerHeight: geo.containerSize.height
                )
            } action: { old, new in
                // Hide scroll-to-bottom pill on cramped viewports (<240pt)
                let shortNow = new.containerHeight > 0 && new.containerHeight < 240
                if scrollController.isViewportShort != shortNow {
                    scrollController.isViewportShort = shortNow
                }

                // Hysteresis bottom-pin tracking:
                // Only unpin on genuine user upward scroll (NEVER on keyboard containerHeight shrink
                // or >180pt streaming chunk contentHeight growth).
                let maxY = new.offsetY + new.containerHeight
                let distanceFromBottom = new.contentHeight - maxY
                lastDistanceFromBottom = distanceFromBottom

                let isUserUpwardScroll = isUserScrolling && (new.offsetY < old.offsetY - 0.5)
                // Only treat positive-offset downward travel as downward scrolling so rubber-band
                // snap-back from negative overscroll at the top never falsely cancels top pagination.
                let isUserDownwardScroll = isUserScrolling && (new.offsetY > old.offsetY + 1) && (new.offsetY > 0)
                scrollController.currentOffsetY = new.offsetY
                scrollController.lastContentHeight = new.contentHeight
                scrollController.isUserScrollingDown = isUserDownwardScroll

                // Immediately clear prepend capture whenever the user scrolls downward so LazyVStack
                // materialization during downward flings can NEVER trigger a stale scrollTo(y:) jump.
                if isUserDownwardScroll {
                    if scrollController.heightBeforePrepend != nil
                        || scrollController.offsetBeforePrepend != nil
                        || scrollController.pendingPrependAnchorId != nil
                        || scrollController.prependReadyForRestore {
                        prependCleanupTask?.cancel()
                        prependCleanupTask = nil
                        scrollController.cancelPrependRestore()
                    }
                }

                if new.contentHeight <= new.containerHeight + 1 {
                    if !scrollController.isPinnedToBottom { scrollController.isPinnedToBottom = true }
                } else if scrollController.isPinnedToBottom {
                    if isUserUpwardScroll && distanceFromBottom > 80 {
                        scrollController.isPinnedToBottom = false
                    }
                } else {
                    if distanceFromBottom < 40 {
                        scrollController.isPinnedToBottom = true
                    }
                }

                if scrollController.isPinnedToBottom,
                   (scrollController.heightBeforePrepend != nil
                    || scrollController.offsetBeforePrepend != nil
                    || scrollController.prependReadyForRestore) {
                    prependCleanupTask?.cancel()
                    prependCleanupTask = nil
                    scrollController.cancelPrependRestore()
                }

                // Fallback strictly-clamped offset preservation when an actual history prepend completed
                // without a view-ID anchor AND the user is still near the top (never while scrolling down).
                if scrollController.prependReadyForRestore,
                   scrollController.pendingPrependAnchorId == nil,
                   !isUserDownwardScroll,
                   !scrollController.isPinnedToBottom,
                   new.offsetY < 320,
                   let prevH = scrollController.heightBeforePrepend,
                   let prevY = scrollController.offsetBeforePrepend,
                   new.contentHeight > prevH + 4 {
                    let maxScrollY = max(0, new.contentHeight - new.containerHeight)
                    let delta = new.contentHeight - prevH
                    let targetY = min(maxScrollY, max(0, prevY + delta))
                    prependCleanupTask?.cancel()
                    prependCleanupTask = nil
                    scrollController.cancelPrependRestore()
                    var txn = Transaction()
                    txn.disablesAnimations = true
                    withTransaction(txn) {
                        scrollPosition.scrollTo(y: targetY)
                    }
                }

                lastContentHeight = new.contentHeight
                lastOffsetY = new.offsetY

                // WeChat-style automatic scroll-to-top pagination with 600ms cooldown.
                // Allow rubber-band pull-down at top (`offsetY < -10`) to trigger even if offset
                // previously rested at 0 during the cooldown window.
                let isPullingOrScrollingUpNearTop = (new.offsetY < old.offsetY) || (new.offsetY < -10)
                if scrollController.hasSettledInitialScroll,
                   canLoadMore,
                   !isLoadingMore,
                   !isUserDownwardScroll,
                   new.offsetY < 260,
                   isPullingOrScrollingUpNearTop,
                   Date().timeIntervalSince(lastTriggerAt) >= 0.6 {
                    lastTriggerAt = Date()
                    prependCleanupTask?.cancel()
                    prependCleanupTask = nil
                    scrollController.heightBeforePrepend = new.contentHeight
                    scrollController.offsetBeforePrepend = new.offsetY
                    onTriggerLoadMore()
                }
            }
            .onChange(of: isLoadingMore) { wasLoading, nowLoading in
                if !wasLoading && nowLoading {
                    prependCleanupTask?.cancel()
                    prependCleanupTask = nil
                    if scrollController.heightBeforePrepend == nil && lastContentHeight > 0 {
                        scrollController.heightBeforePrepend = lastContentHeight
                        scrollController.offsetBeforePrepend = lastOffsetY
                    }
                } else if wasLoading && !nowLoading {
                    prependCleanupTask?.cancel()
                    let token = scrollController.prependToken
                    prependCleanupTask = Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(400))
                        guard !Task.isCancelled, !isLoadingMore, scrollController.prependToken == token else { return }
                        scrollController.cancelPrependRestore()
                    }
                }
            }
            .onDisappear {
                prependCleanupTask?.cancel()
                prependCleanupTask = nil
            }
    }
}

struct LegacyTopPaginationSentinelModifier: ViewModifier {
    let scrollController: ConversationScrollController
    let canLoadMore: Bool
    let isLoadingMore: Bool
    let onTrigger: () -> Void

    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content
        } else {
            content.onAppear {
                guard scrollController.hasSettledInitialScroll,
                      canLoadMore,
                      !isLoadingMore,
                      Date().timeIntervalSince(scrollController.lastLegacyPaginateAt) >= 0.6 else {
                    return
                }
                scrollController.lastLegacyPaginateAt = Date()
                onTrigger()
            }
        }
    }
}

struct LegacyBottomPinFallbackModifier: ViewModifier {
    let scrollController: ConversationScrollController

    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content
        } else {
            content
                .onAppear {
                    if !scrollController.isPinnedToBottom { scrollController.isPinnedToBottom = true }
                }
                .onDisappear {
                    if scrollController.isPinnedToBottom { scrollController.isPinnedToBottom = false }
                }
        }
    }
}
