import Foundation
import Observation
import SwiftUI

// MARK: - Isolated Conversation Scroll Controller (Zero Parent @State Mutation on 20Hz Streaming & Resize)

/// Reference-type `@MainActor @Observable` scroll coordinator owned outside `ConversationDetailView`'s
/// timeline body. Streaming bottom-pin commands and scroll geometry telemetry update `@ObservationIgnored`
/// storage directly without mutating any SwiftUI `@State`/`@Binding`, preventing AttributeGraph feedback
/// loops on container height changes (composer multi-line growth, find bar toggle, keyboard show/hide).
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
    @ObservationIgnored var lastContainerHeight: CGFloat = 0
    @ObservationIgnored var currentOffsetY: CGFloat = 0
    @ObservationIgnored var lastDistanceFromBottom: CGFloat = 0
    @ObservationIgnored var isUserScrolling: Bool = false
    @ObservationIgnored var isUserScrollingDown: Bool = false
    @ObservationIgnored var isStreamingActive: Bool = false
    @ObservationIgnored var lastTriggerAt: Date = .distantPast
    @ObservationIgnored var lastLegacyPaginateAt: Date = .distantPast
    @ObservationIgnored var lastExplicitScrollToBottomAt: Date = .distantPast
    @ObservationIgnored var settleBottomTask: Task<Void, Never>? = nil
    @ObservationIgnored var prependCleanupTask: Task<Void, Never>? = nil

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
        prependCleanupTask?.cancel()
        prependCleanupTask = nil
    }

    func cancelPendingTasks() {
        settleBottomTask?.cancel()
        settleBottomTask = nil
        prependCleanupTask?.cancel()
        prependCleanupTask = nil
    }

    func resetForSession(startAtTop: Bool, hasHighlightTurn: Bool) {
        hasSettledInitialScroll = false
        cancelPendingTasks()
        cancelPrependRestore()
        lastContentHeight = 0
        lastContainerHeight = 0
        currentOffsetY = 0
        lastDistanceFromBottom = 0
        isUserScrolling = false
        isUserScrollingDown = false
        isStreamingActive = false
        lastTriggerAt = .distantPast
        lastExplicitScrollToBottomAt = .distantPast
        let shouldPin = !(startAtTop || hasHighlightTurn)
        if isPinnedToBottom != shouldPin {
            isPinnedToBottom = shouldPin
        }
    }

    func requestScrollToBottom(animated: Bool) {
        cancelPrependRestore()
        lastExplicitScrollToBottomAt = Date()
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
            .padding(.bottom, 14)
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
    let proxy: ScrollViewProxy
    let bottomAnchorId: String
    let scrollController: ConversationScrollController
    let canLoadMore: Bool
    let isLoadingMore: Bool
    let onTriggerLoadMore: () -> Void
    @ViewBuilder let content: () -> Content

    init(
        sessionId: String,
        initialAnchor: UnitPoint,
        proxy: ScrollViewProxy,
        bottomAnchorId: String = "conversation-bottom-anchor",
        scrollController: ConversationScrollController,
        canLoadMore: Bool,
        isLoadingMore: Bool,
        onTriggerLoadMore: @escaping () -> Void,
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.sessionId = sessionId
        self.initialAnchor = initialAnchor
        self.proxy = proxy
        self.bottomAnchorId = bottomAnchorId
        self.scrollController = scrollController
        self.canLoadMore = canLoadMore
        self.isLoadingMore = isLoadingMore
        self.onTriggerLoadMore = onTriggerLoadMore
        self.content = content
    }

    var body: some View {
        ScrollView {
            content()
        }
        .defaultScrollAnchor(initialAnchor, for: .initialOffset)
        .contentMargins(.bottom, 18, for: .scrollContent)
        .modifier(IOS18ScrollGeometryModifier(
            scrollController: scrollController,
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
            scrollController.cancelPendingTasks()
            scrollController.cancelPrependRestore()
            scrollController.performScrollToBottom = { animated in
                executeScrollToBottom(animated: animated)
            }
        }
        .onDisappear {
            scrollController.cancelPendingTasks()
            scrollController.performScrollToBottom = nil
        }
    }

    /// Deterministic anchor-based scroll-to-bottom using `ScrollViewProxy.scrollTo(bottomAnchorId, anchor: .bottom)`.
    /// Unlike `ScrollPosition.scrollTo(edge: .bottom)`, targeting a concrete trailing anchor view inside
    /// `LazyVStack` never overshoots past real content height into an empty blank canvas.
    private func executeScrollToBottom(animated: Bool) {
        scrollController.settleBottomTask?.cancel()
        scrollController.settleBottomTask = nil
        scrollController.cancelPrependRestore()
        scrollController.lastExplicitScrollToBottomAt = Date()
        if !scrollController.isPinnedToBottom {
            scrollController.isPinnedToBottom = true
        }

        if animated {
            withAnimation(.easeOut(duration: 0.22)) {
                proxy.scrollTo(bottomAnchorId, anchor: .bottom)
            }
        } else {
            var txn = Transaction()
            txn.disablesAnimations = true
            withTransaction(txn) {
                proxy.scrollTo(bottomAnchorId, anchor: .bottom)
            }
        }

        // Two-stage non-animated settle re-alignment after LazyVStack materializes tail rows
        // (catches both undershoot > 4pt and overshoot < -4pt).
        let firstDelayMs = animated ? 240 : 60
        let targetAnchor = bottomAnchorId
        scrollController.settleBottomTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(firstDelayMs))
            guard !Task.isCancelled, scrollController.isPinnedToBottom, !scrollController.isUserScrolling else { return }
            if abs(scrollController.lastDistanceFromBottom) > 4 {
                scrollController.lastExplicitScrollToBottomAt = Date()
                var txn = Transaction()
                txn.disablesAnimations = true
                withTransaction(txn) {
                    proxy.scrollTo(targetAnchor, anchor: .bottom)
                }
            }

            try? await Task.sleep(for: .milliseconds(140))
            guard !Task.isCancelled, scrollController.isPinnedToBottom, !scrollController.isUserScrolling else { return }
            if abs(scrollController.lastDistanceFromBottom) > 4 {
                scrollController.lastExplicitScrollToBottomAt = Date()
                var txn = Transaction()
                txn.disablesAnimations = true
                withTransaction(txn) {
                    proxy.scrollTo(targetAnchor, anchor: .bottom)
                }
            }
        }
    }
}

@available(iOS 18.0, *)
private struct IOS18ScrollGeometryModifier: ViewModifier {
    let scrollController: ConversationScrollController
    let canLoadMore: Bool
    let isLoadingMore: Bool
    let onTriggerLoadMore: () -> Void

    private struct ScrollMetrics: Equatable {
        let offsetY: CGFloat
        let contentHeight: CGFloat
        let containerHeight: CGFloat
        let topInset: CGFloat
        let bottomInset: CGFloat
    }

    func body(content: Content) -> some View {
        content
            .onScrollPhaseChange { _, newPhase in
                let scrolling = (newPhase == .interacting || newPhase == .decelerating)
                scrollController.isUserScrolling = scrolling
                if !scrolling {
                    scrollController.isUserScrollingDown = false
                }
            }
            .onScrollGeometryChange(for: ScrollMetrics.self) { geo in
                ScrollMetrics(
                    offsetY: geo.contentOffset.y + geo.contentInsets.top,
                    contentHeight: geo.contentSize.height,
                    containerHeight: geo.containerSize.height,
                    topInset: geo.contentInsets.top,
                    bottomInset: geo.contentInsets.bottom
                )
            } action: { old, new in
                // All ephemeral geometry writes go exclusively to @ObservationIgnored properties
                // on scrollController — ZERO @State/@Binding mutations so container height changes
                // can never trigger an AttributeGraph re-layout feedback loop.
                let shortNow = new.containerHeight > 0 && new.containerHeight < 240
                if scrollController.isViewportShort != shortNow {
                    scrollController.isViewportShort = shortNow
                }

                let viewportHeight = max(0, new.containerHeight - new.topInset)
                let scrollableHeight = new.contentHeight + new.bottomInset
                let maxOffsetY = max(0, scrollableHeight - viewportHeight)
                let distanceFromBottom = maxOffsetY - new.offsetY
                scrollController.lastDistanceFromBottom = distanceFromBottom

                let userScrolling = scrollController.isUserScrolling
                let isUserUpwardScroll = userScrolling && (new.offsetY < old.offsetY - 0.5)
                // Only treat positive-offset downward travel as downward scrolling so rubber-band
                // snap-back from negative overscroll at the top never falsely cancels top pagination.
                let isUserDownwardScroll = userScrolling && (new.offsetY > old.offsetY + 1) && (new.offsetY > 0)
                scrollController.currentOffsetY = new.offsetY
                scrollController.lastContentHeight = new.contentHeight
                scrollController.lastContainerHeight = new.containerHeight
                scrollController.isUserScrollingDown = isUserDownwardScroll

                // Immediately clear prepend capture whenever the user scrolls downward so LazyVStack
                // materialization during downward flings can NEVER trigger a stale jump.
                if isUserDownwardScroll {
                    if scrollController.heightBeforePrepend != nil
                        || scrollController.offsetBeforePrepend != nil
                        || scrollController.pendingPrependAnchorId != nil
                        || scrollController.prependReadyForRestore {
                        scrollController.cancelPrependRestore()
                    }
                }

                // Hysteresis bottom-pin tracking:
                // - Never unpin on keyboard/composer containerHeight shrink or live streaming growth.
                // - Unpin on genuine user upward scroll (>80pt) OR when a large collapsible card near
                //   the bottom expands in an idle session (leaving >120pt below the viewport).
                if scrollableHeight <= viewportHeight + 1 {
                    if !scrollController.isPinnedToBottom { scrollController.isPinnedToBottom = true }
                } else if scrollController.isPinnedToBottom {
                    let contentExpandedSignificantly = (new.contentHeight - old.contentHeight) > 80
                    let containerStable = abs(new.containerHeight - old.containerHeight) < 2
                    let notRecentScrollCommand = Date().timeIntervalSince(scrollController.lastExplicitScrollToBottomAt) > 0.45
                    let expandedCardPushedBottomDown =
                        scrollController.hasSettledInitialScroll
                        && !userScrolling
                        && !scrollController.isStreamingActive
                        && contentExpandedSignificantly
                        && containerStable
                        && notRecentScrollCommand
                        && distanceFromBottom > 120

                    if (isUserUpwardScroll && distanceFromBottom > 80) || expandedCardPushedBottomDown {
                        scrollController.isPinnedToBottom = false
                    }
                } else {
                    if distanceFromBottom < 40 && distanceFromBottom > -40 {
                        scrollController.isPinnedToBottom = true
                    }
                }

                if scrollController.isPinnedToBottom,
                   (scrollController.heightBeforePrepend != nil
                    || scrollController.offsetBeforePrepend != nil
                    || scrollController.prependReadyForRestore) {
                    scrollController.cancelPrependRestore()
                }

                // WeChat-style automatic scroll-to-top pagination with 800ms cooldown.
                // Allow rubber-band pull-down at top (`offsetY < -10`) to trigger even if offset
                // previously rested at 0 during the cooldown window.
                let isPullingOrScrollingUpNearTop = (new.offsetY < old.offsetY) || (new.offsetY < -10)
                if scrollController.hasSettledInitialScroll,
                   canLoadMore,
                   !isLoadingMore,
                   !isUserDownwardScroll,
                   new.offsetY < 240,
                   isPullingOrScrollingUpNearTop,
                   Date().timeIntervalSince(scrollController.lastTriggerAt) >= 0.8 {
                    scrollController.lastTriggerAt = Date()
                    scrollController.prependCleanupTask?.cancel()
                    scrollController.prependCleanupTask = nil
                    scrollController.heightBeforePrepend = new.contentHeight
                    scrollController.offsetBeforePrepend = new.offsetY
                    onTriggerLoadMore()
                }
            }
            .onChange(of: isLoadingMore) { wasLoading, nowLoading in
                if !wasLoading && nowLoading {
                    scrollController.prependCleanupTask?.cancel()
                    scrollController.prependCleanupTask = nil
                    if scrollController.heightBeforePrepend == nil && scrollController.lastContentHeight > 0 {
                        scrollController.heightBeforePrepend = scrollController.lastContentHeight
                        scrollController.offsetBeforePrepend = scrollController.currentOffsetY
                    }
                } else if wasLoading && !nowLoading {
                    scrollController.prependCleanupTask?.cancel()
                    let token = scrollController.prependToken
                    scrollController.prependCleanupTask = Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(400))
                        guard !Task.isCancelled, !isLoadingMore, scrollController.prependToken == token else { return }
                        scrollController.cancelPrependRestore()
                    }
                }
            }
            .onDisappear {
                scrollController.prependCleanupTask?.cancel()
                scrollController.prependCleanupTask = nil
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
                      Date().timeIntervalSince(scrollController.lastLegacyPaginateAt) >= 0.8 else {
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
