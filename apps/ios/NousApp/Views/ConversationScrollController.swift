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
    @ObservationIgnored var lastLegacyPaginateAt: Date = .distantPast

    /// Imperative scroll handler registered by `IOS18ConversationScrollContainer` (or legacy `ScrollViewProxy`).
    /// Marked `@ObservationIgnored` so calling `requestScrollToBottom` at 20Hz NEVER invalidates any SwiftUI view body.
    @ObservationIgnored var performScrollToBottom: ((Bool) -> Void)? = nil

    func resetForSession(startAtTop: Bool, hasHighlightTurn: Bool) {
        hasSettledInitialScroll = false
        heightBeforePrepend = nil
        offsetBeforePrepend = nil
        pendingPrependAnchorId = nil
        let shouldPin = !(startAtTop || hasHighlightTurn)
        if isPinnedToBottom != shouldPin {
            isPinnedToBottom = shouldPin
        }
    }

    func requestScrollToBottom(animated: Bool) {
        heightBeforePrepend = nil
        offsetBeforePrepend = nil
        pendingPrependAnchorId = nil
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
            scrollController.heightBeforePrepend = nil
            scrollController.offsetBeforePrepend = nil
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
        scrollController.heightBeforePrepend = nil
        scrollController.offsetBeforePrepend = nil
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

                // Preserve exact reading offset when prepended history grows contentHeight
                if let prevH = scrollController.heightBeforePrepend,
                   let prevY = scrollController.offsetBeforePrepend,
                   new.contentHeight > prevH + 4 {
                    let delta = new.contentHeight - prevH
                    scrollController.heightBeforePrepend = nil
                    scrollController.offsetBeforePrepend = nil
                    let targetY = max(0, prevY + delta)
                    var txn = Transaction()
                    txn.disablesAnimations = true
                    withTransaction(txn) {
                        scrollPosition.scrollTo(y: targetY)
                    }
                }

                lastContentHeight = new.contentHeight
                lastOffsetY = new.offsetY

                // WeChat-style automatic scroll-to-top pagination with 600ms cooldown
                if scrollController.hasSettledInitialScroll,
                   canLoadMore,
                   !isLoadingMore,
                   new.offsetY < 220,
                   new.offsetY < old.offsetY,
                   Date().timeIntervalSince(lastTriggerAt) >= 0.6 {
                    lastTriggerAt = Date()
                    scrollController.heightBeforePrepend = new.contentHeight
                    scrollController.offsetBeforePrepend = new.offsetY
                    onTriggerLoadMore()
                }
            }
            .onChange(of: isLoadingMore) { wasLoading, nowLoading in
                if !wasLoading && nowLoading {
                    if scrollController.heightBeforePrepend == nil && lastContentHeight > 0 {
                        scrollController.heightBeforePrepend = lastContentHeight
                        scrollController.offsetBeforePrepend = lastOffsetY
                    }
                } else if wasLoading && !nowLoading {
                    Task { @MainActor in
                        try? await Task.sleep(nanoseconds: 400_000_000)
                        if !isLoadingMore {
                            scrollController.heightBeforePrepend = nil
                            scrollController.offsetBeforePrepend = nil
                        }
                    }
                }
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
