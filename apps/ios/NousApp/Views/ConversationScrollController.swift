import Foundation
import NousCore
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
    @ObservationIgnored var dispatchGuard = ConversationScrollDispatchGuard()
    @ObservationIgnored private var pendingScrollOnAttachAnimated: Bool? = nil
    @ObservationIgnored var deferredScrollTask: Task<Void, Never>? = nil
    @ObservationIgnored var settleBottomTask: Task<Void, Never>? = nil
    @ObservationIgnored var prependCleanupTask: Task<Void, Never>? = nil
    @ObservationIgnored var initialSettleTask: Task<Void, Never>? = nil
    @ObservationIgnored var highlightScrollTask: Task<Void, Never>? = nil
    @ObservationIgnored var findScrollTask: Task<Void, Never>? = nil
    @ObservationIgnored var prependSettleTask: Task<Void, Never>? = nil
    @ObservationIgnored var keyboardFocusScrollTask: Task<Void, Never>? = nil

    /// Imperative scroll handler registered by `ConversationListScrollContainer`.
    /// Marked `@ObservationIgnored` so calling `requestScrollToBottom` at 20Hz NEVER invalidates any SwiftUI view body.
    @ObservationIgnored var performScrollToBottom: (@MainActor (Bool, ConversationScrollDispatchGuard.Ticket) -> Void)? = nil

    var isAttached: Bool {
        dispatchGuard.isAttached
    }

    var currentGeneration: UInt64 {
        dispatchGuard.generation
    }

    var activeSessionKey: String? {
        dispatchGuard.activeSessionKey
    }

    func attach(
        sessionKey: String,
        performScrollToBottom: @escaping @MainActor (Bool, ConversationScrollDispatchGuard.Ticket) -> Void
    ) {
        let pendingAnimated = pendingScrollOnAttachAnimated
        cancelPendingTasks()
        cancelPrependRestore()
        dispatchGuard.attach(sessionKey: sessionKey)
        self.performScrollToBottom = performScrollToBottom
        if let pendingAnimated {
            requestScrollToBottom(animated: pendingAnimated, expectedSessionKey: sessionKey)
        }
    }

    func detach() {
        pendingScrollOnAttachAnimated = nil
        dispatchGuard.detach()
        cancelPendingTasks()
        cancelPrependRestore()
        performScrollToBottom = nil
    }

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
        prependSettleTask?.cancel()
        prependSettleTask = nil
    }

    func cancelPendingTasks() {
        pendingScrollOnAttachAnimated = nil
        deferredScrollTask?.cancel()
        deferredScrollTask = nil
        settleBottomTask?.cancel()
        settleBottomTask = nil
        prependCleanupTask?.cancel()
        prependCleanupTask = nil
        initialSettleTask?.cancel()
        initialSettleTask = nil
        highlightScrollTask?.cancel()
        highlightScrollTask = nil
        findScrollTask?.cancel()
        findScrollTask = nil
        prependSettleTask?.cancel()
        prependSettleTask = nil
        keyboardFocusScrollTask?.cancel()
        keyboardFocusScrollTask = nil
    }

    func resetForSession(startAtTop: Bool, hasHighlightTurn: Bool) {
        hasSettledInitialScroll = false
        dispatchGuard.invalidatePending()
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

    func requestScrollToBottom(animated: Bool, expectedSessionKey: String? = nil) {
        guard let ticket = dispatchGuard.issueTicket(expectedSessionKey: expectedSessionKey) else {
            if dispatchGuard.shouldDeferUntilInitialAttach {
                pendingScrollOnAttachAnimated = animated
                if !isPinnedToBottom {
                    isPinnedToBottom = true
                }
            }
            return
        }

        cancelPrependRestore()
        lastExplicitScrollToBottomAt = Date()
        if !isPinnedToBottom {
            isPinnedToBottom = true
        }

        deferredScrollTask?.cancel()
        deferredScrollTask = nil
        settleBottomTask?.cancel()
        settleBottomTask = nil

        // Coalesce and yield past the current SwiftUI `Update.dispatchActions()` / layout transaction
        // so `UICollectionView` commits all structural diff updates before `proxy.scrollTo(...)` runs.
        deferredScrollTask = Task { @MainActor [weak self] in
            await Task.yield()
            guard let self,
                  !Task.isCancelled,
                  self.dispatchGuard.canExecute(ticket, expectedSessionKey: expectedSessionKey) else {
                return
            }
            self.performScrollToBottom?(animated, ticket)
        }
    }

    func requestScrollToBottomIfPinned(animated: Bool, expectedSessionKey: String? = nil) {
        guard isPinnedToBottom else { return }
        requestScrollToBottom(animated: animated, expectedSessionKey: expectedSessionKey)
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

// MARK: - Plain List Row Styling Helper (Zero LazyVStack / Zero _LazyLayoutViewCache)

extension View {
    /// Applies clean canvas-integrated styling to a top-level `List` row in conversation timelines,
    /// eliminating default UIKit cell separators, backgrounds, and insets while preserving exact
    /// Calm Precision spacing.
    func conversationListRow(
        horizontalPadding: CGFloat = 16,
        verticalPadding: CGFloat = 7
    ) -> some View {
        self
            .listRowInsets(EdgeInsets(
                top: verticalPadding,
                leading: horizontalPadding,
                bottom: verticalPadding,
                trailing: horizontalPadding
            ))
            .listRowSeparator(.hidden)
            .listRowBackground(Color.clear)
    }
}

// MARK: - UIKit-Backed List Scroll Container (Hysteresis Bottom-Pin & Infinite History Pagination)

/// UIKit `UICollectionView`-backed `List` scroll container replacing `ScrollView { LazyVStack }`.
/// Structurally eliminates Apple SwiftUI's `SwiftUICore._LazyLayoutViewCache` prefetch oscillation
/// loop (`LazySubviewPlacements` -> `signalPrefetch` -> `AllItemsPhaseMutation` 100% CPU freeze)
/// when scrolling tall heterogeneous Markdown conversations on iOS 18–26+.
struct ConversationListScrollContainer<Content: View>: View {
    let sessionId: String
    let initialAnchor: UnitPoint
    let proxy: ScrollViewProxy
    let bottomAnchorId: String
    let scrollController: ConversationScrollController
    let canLoadMore: Bool
    let isLoadingMore: Bool
    var topContentMargin: CGFloat = 7
    var bottomContentMargin: CGFloat = 25
    var accessibilityId: String = "conversation-scroll-view"
    var onBackgroundTapDismiss: (() -> Void)? = nil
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
        topContentMargin: CGFloat = 7,
        bottomContentMargin: CGFloat = 25,
        accessibilityId: String = "conversation-scroll-view",
        onBackgroundTapDismiss: (() -> Void)? = nil,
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
        self.topContentMargin = topContentMargin
        self.bottomContentMargin = bottomContentMargin
        self.accessibilityId = accessibilityId
        self.onBackgroundTapDismiss = onBackgroundTapDismiss
        self.onTriggerLoadMore = onTriggerLoadMore
        self.content = content
    }

    var body: some View {
        // NOTE: Do NOT attach `.defaultScrollAnchor(.bottom, ...)` to a UIKit `UICollectionView`-backed
        // `List`. Combining `.defaultScrollAnchor` with dynamic row updates / Hub switching triggers
        // `UICollectionView._validateScrollingTargetIndexPath:` `NSInternalInconsistencyException` inside
        // SwiftUI's `UpdateCoalescingCollectionView.updateContent()`. Initial bottom positioning is
        // handled exclusively by the deferred, generation-guarded `ConversationScrollController`.
        if #available(iOS 18.0, *) {
            baseList
                .modifier(IOS18ScrollGeometryModifier(
                    scrollController: scrollController,
                    canLoadMore: canLoadMore,
                    isLoadingMore: isLoadingMore,
                    onTriggerLoadMore: onTriggerLoadMore
                ))
        } else {
            baseList
        }
    }

    private var baseList: some View {
        List {
            content()
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(NousTheme.canvas)
        .environment(\.defaultMinListRowHeight, 1)
        .buttonStyle(.borderless)
        .contentMargins(.top, topContentMargin, for: .scrollContent)
        .contentMargins(.bottom, bottomContentMargin, for: .scrollContent)
        .scrollBounceBehavior(.always, axes: .vertical)
        .scrollDismissesKeyboard(.interactively)
        .simultaneousGesture(
            TapGesture().onEnded {
                onBackgroundTapDismiss?()
            }
        )
        .accessibilityIdentifier(accessibilityId)
        .onAppear {
            scrollController.attach(sessionKey: sessionId) { animated, ticket in
                executeScrollToBottom(animated: animated, ticket: ticket)
            }
            if initialAnchor == .bottom && scrollController.isPinnedToBottom && !scrollController.hasSettledInitialScroll {
                scrollController.requestScrollToBottom(animated: false, expectedSessionKey: sessionId)
            }
        }
        .onChange(of: sessionId) { _, nextSessionId in
            scrollController.attach(sessionKey: nextSessionId) { animated, ticket in
                executeScrollToBottom(animated: animated, ticket: ticket)
            }
            if initialAnchor == .bottom && scrollController.isPinnedToBottom && !scrollController.hasSettledInitialScroll {
                scrollController.requestScrollToBottom(animated: false, expectedSessionKey: nextSessionId)
            }
        }
        .onDisappear {
            scrollController.detach()
        }
    }

    /// Deterministic anchor-based scroll-to-bottom using `ScrollViewProxy.scrollTo(bottomAnchorId, anchor: .bottom)`.
    /// Always runs after yielding past SwiftUI's current `Update` pass and verifies the generation/ticket guard
    /// before touching `proxy.scrollTo(...)`, plus two-stage guarded settle passes for self-sizing tail cells.
    private func executeScrollToBottom(animated: Bool, ticket: ConversationScrollDispatchGuard.Ticket) {
        let targetSessionId = sessionId
        guard scrollController.dispatchGuard.canExecute(ticket, expectedSessionKey: targetSessionId) else {
            return
        }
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

        let firstDelayMs = animated ? 240 : 60
        let targetAnchor = bottomAnchorId
        scrollController.settleBottomTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(firstDelayMs))
            guard !Task.isCancelled,
                  scrollController.dispatchGuard.canExecute(ticket, expectedSessionKey: targetSessionId),
                  scrollController.isPinnedToBottom,
                  !scrollController.isUserScrolling else { return }
            if abs(scrollController.lastDistanceFromBottom) > 4 {
                scrollController.lastExplicitScrollToBottomAt = Date()
                var txn = Transaction()
                txn.disablesAnimations = true
                withTransaction(txn) {
                    proxy.scrollTo(targetAnchor, anchor: .bottom)
                }
            }

            try? await Task.sleep(for: .milliseconds(140))
            guard !Task.isCancelled,
                  scrollController.dispatchGuard.canExecute(ticket, expectedSessionKey: targetSessionId),
                  scrollController.isPinnedToBottom,
                  !scrollController.isUserScrolling else { return }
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

    func body(content: Content) -> some View {
        content
            .onScrollPhaseChange { _, newPhase in
                let scrolling = (newPhase == .interacting || newPhase == .decelerating)
                scrollController.isUserScrolling = scrolling
                if !scrolling {
                    scrollController.isUserScrollingDown = false
                }
            }
            .onScrollGeometryChange(for: ConversationScrollMetrics.self) { geo in
                ConversationScrollMetrics(
                    offsetY: Double(geo.contentOffset.y + geo.contentInsets.top),
                    contentHeight: Double(geo.contentSize.height),
                    containerHeight: Double(geo.containerSize.height),
                    topInset: Double(geo.contentInsets.top),
                    bottomInset: Double(geo.contentInsets.bottom)
                )
            } action: { old, new in
                // All ephemeral geometry writes go exclusively to @ObservationIgnored properties
                // on scrollController — ZERO @State/@Binding mutations so container height changes
                // can never trigger an AttributeGraph re-layout feedback loop.
                let now = Date()
                let decision = ConversationScrollPolicy.evaluate(
                    old: old,
                    new: new,
                    isUserScrolling: scrollController.isUserScrolling,
                    wasPinnedToBottom: scrollController.isPinnedToBottom,
                    hasSettledInitialScroll: scrollController.hasSettledInitialScroll,
                    isStreamingActive: scrollController.isStreamingActive,
                    secondsSinceLastExplicitScrollToBottom: now.timeIntervalSince(scrollController.lastExplicitScrollToBottomAt),
                    canLoadMore: canLoadMore,
                    isLoadingMore: isLoadingMore,
                    secondsSinceLastPaginationTrigger: now.timeIntervalSince(scrollController.lastTriggerAt)
                )

                if scrollController.isViewportShort != decision.isViewportShort {
                    scrollController.isViewportShort = decision.isViewportShort
                }

                scrollController.lastDistanceFromBottom = CGFloat(decision.distanceFromBottom)
                scrollController.currentOffsetY = CGFloat(new.offsetY)
                scrollController.lastContentHeight = CGFloat(new.contentHeight)
                scrollController.lastContainerHeight = CGFloat(new.containerHeight)
                scrollController.isUserScrollingDown = decision.isUserDownwardScroll

                if scrollController.isPinnedToBottom != decision.nextPinnedToBottom {
                    scrollController.isPinnedToBottom = decision.nextPinnedToBottom
                }

                if decision.shouldCancelPrepend,
                   (scrollController.heightBeforePrepend != nil
                    || scrollController.offsetBeforePrepend != nil
                    || scrollController.pendingPrependAnchorId != nil
                    || scrollController.prependReadyForRestore) {
                    scrollController.cancelPrependRestore()
                }

                if decision.shouldTriggerLoadMore {
                    scrollController.lastTriggerAt = now
                    scrollController.prependCleanupTask?.cancel()
                    scrollController.prependCleanupTask = nil
                    scrollController.heightBeforePrepend = CGFloat(new.contentHeight)
                    scrollController.offsetBeforePrepend = CGFloat(new.offsetY)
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
