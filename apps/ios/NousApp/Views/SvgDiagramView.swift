import NousCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

// MARK: - Inline SVG Diagram Card (Zero-Network Sanitized + Backdrop Switcher + Lightbox)

struct SvgDiagramCard: View {
    let code: String
    var isStreaming: Bool = false
    var streamingIncomplete: Bool = false

    @Environment(\.colorScheme) private var colorScheme

    #if canImport(UIKit)
    @State private var renderedImage: UIImage? = nil
    #endif
    @State private var isLoading: Bool = false
    @State private var renderError: String? = nil
    @State private var showSource: Bool = false
    @State private var showErrorDetail: Bool = false
    @State private var backdrop: SvgBackdropMode = .auto
    @State private var copied: Bool = false
    @State private var isLightboxPresented: Bool = false

    private var normalizedCode: String {
        SvgDiagramHelper.normalizeSource(code)
    }

    private var renderTheme: MermaidRenderTheme {
        colorScheme == .dark ? .dark : .light
    }

    private var surfaceFill: Color {
        switch backdrop {
        case .light: return Color.white
        case .dark: return Color(red: 0x13 / 255.0, green: 0x15 / 255.0, blue: 0x19 / 255.0)
        case .auto:
            return colorScheme == .dark
                ? Color(red: 0x13 / 255.0, green: 0x15 / 255.0, blue: 0x19 / 255.0)
                : Color.white
        case .checkerboard:
            return colorScheme == .dark
                ? Color(red: 0x1A / 255.0, green: 0x1D / 255.0, blue: 0x24 / 255.0)
                : Color(red: 0xF3 / 255.0, green: 0xF4 / 255.0, blue: 0xF6 / 255.0)
        }
    }

    private var isStreamingPlaceholder: Bool {
        #if canImport(UIKit)
        return streamingIncomplete || (isStreaming && renderedImage == nil)
        #else
        return streamingIncomplete || isStreaming
        #endif
    }

    private var hasFinalError: Bool {
        #if canImport(UIKit)
        return !isStreamingPlaceholder && renderError != nil && renderedImage == nil
        #else
        return !isStreamingPlaceholder && renderError != nil
        #endif
    }

    private var canShowDiagram: Bool {
        #if canImport(UIKit)
        return !isStreamingPlaceholder && !hasFinalError && renderedImage != nil
        #else
        return false
        #endif
    }

    private var renderTaskKey: String {
        "\(renderTheme.rawValue)\u{0}\(backdrop.rawValue)\u{0}\(streamingIncomplete ? "1" : "0")\u{0}\(isStreaming ? "1" : "0")\u{0}\(normalizedCode)"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            headerBar

            if canShowDiagram && !showSource {
                backdropStrip
            }

            if isStreamingPlaceholder {
                streamingPlaceholderBody
            } else if hasFinalError {
                fallbackErrorBody
            } else if showSource {
                sourceCodeBody
            } else {
                diagramPreviewBody
            }
        }
        .background(showSource || isStreamingPlaceholder || hasFinalError ? NousTheme.codeBackground : surfaceFill)
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(NousTheme.hairline, lineWidth: 1)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("svg-diagram-card")
        .task(id: renderTaskKey) {
            await loadSvgIfReady()
        }
        .sheet(isPresented: $isLightboxPresented) {
            #if canImport(UIKit)
            SvgDiagramLightboxSheet(
                code: normalizedCode,
                backdrop: $backdrop,
                initialImage: renderedImage
            )
            #endif
        }
    }

    private var headerBar: some View {
        let badgePill = HStack(spacing: 4) {
            Image(systemName: "square.on.circle")
                .font(.caption2.weight(.semibold))
            Text(L10n.t("SVG Vector", "SVG · 矢量图"))
                .font(.caption2.weight(.semibold))
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
        }
        .foregroundStyle(NousTheme.accent)
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(NousTheme.accentSoft, in: Capsule())

        let modeToggle = HStack(spacing: 2) {
            modeButton(
                title: L10n.t("Preview", "图表"),
                active: !showSource,
                identifier: "svg-tab-preview",
                action: { showSource = false }
            )
            modeButton(
                title: L10n.t("Code", "源码"),
                active: showSource,
                identifier: "svg-tab-source",
                action: { showSource = true }
            )
        }
        .padding(2)
        .background(NousTheme.cardBackground.opacity(0.9), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 7, style: .continuous)
                .strokeBorder(NousTheme.hairline, lineWidth: 1)
        )

        let fullscreenButton = Button {
            Haptics.light()
            isLightboxPresented = true
        } label: {
            Image(systemName: "arrow.up.left.and.arrow.down.right")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(NousTheme.inkSecondary)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(L10n.t("Fullscreen SVG", "全屏查看 SVG"))
        .accessibilityIdentifier("svg-btn-fullscreen")

        let copyButton = Button {
            Haptics.light()
            #if canImport(UIKit)
            UIPasteboard.general.string = normalizedCode
            #endif
            copied = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { copied = false }
        } label: {
            Image(systemName: copied ? "checkmark" : "doc.on.doc")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(copied ? NousTheme.ok : NousTheme.inkSecondary)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(copied ? L10n.t("Copied", "已复制") : L10n.t("Copy SVG source", "复制 SVG 源码"))
        .accessibilityIdentifier("svg-btn-copy")

        return ViewThatFits(in: .horizontal) {
            HStack(spacing: 6) {
                badgePill
                if isStreamingPlaceholder {
                    HStack(spacing: 4) {
                        ProgressView()
                            .controlSize(.mini)
                        Text(L10n.t("Generating…", "SVG 生成中…"))
                            .font(.caption2.weight(.medium))
                            .fixedSize(horizontal: true, vertical: false)
                    }
                    .foregroundStyle(NousTheme.inkSecondary)
                }
                Spacer(minLength: 4)
                if canShowDiagram {
                    modeToggle
                    fullscreenButton
                }
                copyButton
            }

            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    badgePill
                    if isStreamingPlaceholder {
                        HStack(spacing: 4) {
                            ProgressView()
                                .controlSize(.mini)
                            Text(L10n.t("Generating…", "SVG 生成中…"))
                                .font(.caption2.weight(.medium))
                        }
                        .foregroundStyle(NousTheme.inkSecondary)
                    }
                    Spacer(minLength: 4)
                    if canShowDiagram {
                        fullscreenButton
                    }
                    copyButton
                }
                if canShowDiagram {
                    modeToggle
                }
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 2)
        .background(NousTheme.codeHeaderBackground)
    }

    private var backdropStrip: some View {
        let modeButtons = ForEach(SvgBackdropMode.allCases, id: \.self) { mode in
            Button {
                Haptics.selection()
                backdrop = mode
            } label: {
                Text(L10n.t(mode.englishLabel, mode.chineseLabel))
                    .font(.caption2.weight(backdrop == mode ? .semibold : .regular))
                    .foregroundStyle(backdrop == mode ? NousTheme.inkPrimary : NousTheme.inkSecondary)
                    .fixedSize(horizontal: true, vertical: false)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(
                        backdrop == mode ? NousTheme.surfaceSubtle : Color.clear,
                        in: RoundedRectangle(cornerRadius: 5, style: .continuous)
                    )
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("svg-bg-\(mode.rawValue)")
        }

        return ViewThatFits(in: .horizontal) {
            HStack(spacing: 6) {
                Text(L10n.t("Background", "背景"))
                    .font(.caption2)
                    .foregroundStyle(NousTheme.inkTertiary)
                    .fixedSize(horizontal: true, vertical: false)
                Spacer(minLength: 4)
                HStack(spacing: 3) {
                    modeButtons
                }
            }

            VStack(alignment: .leading, spacing: 4) {
                Text(L10n.t("Background", "背景"))
                    .font(.caption2)
                    .foregroundStyle(NousTheme.inkTertiary)
                FlowPillLayout(spacing: 4) {
                    modeButtons
                }
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(NousTheme.codeHeaderBackground.opacity(0.65))
        .overlay(alignment: .bottom) {
            Divider().overlay(NousTheme.hairline)
        }
    }

    private func modeButton(
        title: String,
        active: Bool,
        identifier: String,
        action: @escaping () -> Void
    ) -> some View {
        Button {
            Haptics.selection()
            action()
        } label: {
            Text(title)
                .font(.caption2.weight(active ? .semibold : .medium))
                .foregroundStyle(active ? NousTheme.inkPrimary : NousTheme.inkSecondary)
                .fixedSize(horizontal: true, vertical: false)
                .padding(.horizontal, 9)
                .frame(minWidth: 44, minHeight: 36)
                .background(
                    active ? NousTheme.surfaceSubtle : Color.clear,
                    in: RoundedRectangle(cornerRadius: 6, style: .continuous)
                )
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(identifier)
    }

    private var streamingPlaceholderBody: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            Text(normalizedCode.isEmpty ? "…" : normalizedCode)
                .font(.system(.caption, design: .monospaced))
                .foregroundStyle(NousTheme.inkSecondary)
                .fixedSize(horizontal: true, vertical: true)
                .padding(12)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityIdentifier("svg-streaming-state")
    }

    private var fallbackErrorBody: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 6) {
                Button {
                    Haptics.selection()
                    withAnimation(.easeInOut(duration: 0.16)) { showErrorDetail.toggle() }
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(.caption2)
                            .foregroundStyle(NousTheme.warn)
                        Text(L10n.t("SVG could not be rendered — showing source", "SVG 暂无法渲染，已自动降级为源码"))
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(NousTheme.warn)
                            .multilineTextAlignment(.leading)
                        Spacer(minLength: 4)
                        Image(systemName: showErrorDetail ? "chevron.up" : "chevron.down")
                            .font(.caption2)
                            .foregroundStyle(NousTheme.warn)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                if showErrorDetail, let renderError, !renderError.isEmpty {
                    Text(renderError)
                        .font(.system(.caption2, design: .monospaced))
                        .foregroundStyle(NousTheme.inkSecondary)
                        .padding(.horizontal, 10)
                        .padding(.bottom, 8)
                        .textSelection(.enabled)
                }
            }
            .background(NousTheme.warn.opacity(0.10))

            Divider().overlay(NousTheme.hairline)

            SyntaxCodeBlockCard(language: "xml", code: normalizedCode)
                .padding(8)
        }
        .accessibilityIdentifier("svg-error-fallback")
    }

    private var sourceCodeBody: some View {
        ScrollView(.horizontal, showsIndicators: true) {
            Text(CodeHighlightCache.highlighted(code: normalizedCode, language: "xml"))
                .textSelection(.enabled)
                .fixedSize(horizontal: true, vertical: true)
                .padding(12)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityIdentifier("svg-source-view")
    }

    @ViewBuilder
    private var diagramPreviewBody: some View {
        #if canImport(UIKit)
        if let image = renderedImage {
            ZStack(alignment: .bottomTrailing) {
                Image(uiImage: image)
                    .resizable()
                    .interpolation(.high)
                    .aspectRatio(contentMode: .fit)
                    .frame(maxWidth: .infinity, maxHeight: 380)
                    .padding(10)

                HStack(spacing: 4) {
                    Image(systemName: "arrow.up.left.and.arrow.down.right")
                        .font(.system(size: 9.5, weight: .semibold))
                    Text(L10n.t("Tap to zoom", "点击缩放"))
                        .font(.caption2.weight(.medium))
                }
                .foregroundStyle(NousTheme.inkSecondary)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(NousTheme.surface.opacity(0.92), in: Capsule())
                .overlay(Capsule().strokeBorder(NousTheme.hairline, lineWidth: 1))
                .padding(8)
                .allowsHitTesting(false)
            }
            .frame(maxWidth: .infinity)
            .background(surfaceFill)
            .contentShape(Rectangle())
            .onTapGesture {
                Haptics.light()
                isLightboxPresented = true
            }
            .accessibilityIdentifier("svg-diagram-image")
        } else {
            HStack(spacing: 8) {
                ProgressView()
                    .controlSize(.small)
                Text(L10n.t("Rendering SVG…", "正在渲染 SVG…"))
                    .font(.caption)
                    .foregroundStyle(NousTheme.inkSecondary)
            }
            .frame(maxWidth: .infinity, minHeight: 110)
            .padding(16)
            .background(surfaceFill)
        }
        #else
        sourceCodeBody
        #endif
    }

    @MainActor
    private func loadSvgIfReady() async {
        #if canImport(UIKit)
        guard !streamingIncomplete else {
            isLoading = false
            renderError = nil
            return
        }

        let targetWidth: CGFloat = 540
        let bucket = MermaidDiagramHelper.widthBucket(for: Double(targetWidth))
        if let cached = MermaidDiagramRenderer.shared.cachedSvgImage(
            source: normalizedCode,
            backdrop: backdrop,
            theme: renderTheme,
            widthBucket: bucket
        ) {
            renderedImage = cached
            renderError = nil
            isLoading = false
            return
        }

        isLoading = true
        renderError = nil

        do {
            let image = try await MermaidDiagramRenderer.shared.renderSvg(
                source: normalizedCode,
                backdrop: backdrop,
                theme: renderTheme,
                targetWidth: targetWidth
            )
            guard !Task.isCancelled else { return }
            renderedImage = image
            renderError = nil
            isLoading = false
        } catch {
            guard !Task.isCancelled else { return }
            isLoading = false
            if isStreaming {
                renderError = nil
            } else {
                renderError = error.localizedDescription
            }
        }
        #endif
    }
}

// MARK: - Fullscreen SVG Lightbox Sheet

#if canImport(UIKit)
struct SvgDiagramLightboxSheet: View {
    let code: String
    @Binding var backdrop: SvgBackdropMode
    let initialImage: UIImage?

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    @State private var hiResImage: UIImage? = nil
    @State private var showSource = false
    @State private var copied = false
    @State private var committedScale: CGFloat = 1.0
    @State private var liveMagnification: CGFloat = 1.0
    @State private var committedOffset: CGSize = .zero
    @State private var liveDrag: CGSize = .zero

    private var displayImage: UIImage? {
        hiResImage ?? initialImage
    }

    private var renderTheme: MermaidRenderTheme {
        colorScheme == .dark ? .dark : .light
    }

    private var canvasBackground: Color {
        switch backdrop {
        case .light: return Color.white
        case .dark: return Color(red: 0x13 / 255.0, green: 0x15 / 255.0, blue: 0x19 / 255.0)
        case .auto:
            return colorScheme == .dark
                ? Color(red: 0x13 / 255.0, green: 0x15 / 255.0, blue: 0x19 / 255.0)
                : Color.white
        case .checkerboard:
            return colorScheme == .dark
                ? Color(red: 0x1A / 255.0, green: 0x1D / 255.0, blue: 0x24 / 255.0)
                : Color(red: 0xF3 / 255.0, green: 0xF4 / 255.0, blue: 0xF6 / 255.0)
        }
    }

    private var effectiveScale: CGFloat {
        min(5.0, max(1.0, committedScale * liveMagnification))
    }

    private func clampedOffset(_ proposed: CGSize, scale: CGFloat, in container: CGSize) -> CGSize {
        LightboxZoomClamp.clamp(offset: proposed, scale: scale, containerSize: container)
    }

    private func panGesture(in containerSize: CGSize) -> some Gesture {
        DragGesture()
            .onChanged { value in liveDrag = value.translation }
            .onEnded { value in
                let proposed = CGSize(
                    width: committedOffset.width + value.translation.width,
                    height: committedOffset.height + value.translation.height
                )
                committedOffset = clampedOffset(proposed, scale: committedScale, in: containerSize)
                liveDrag = .zero
            }
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                VStack(spacing: 8) {
                    Picker("", selection: $showSource) {
                        Text(L10n.t("Preview", "图表")).tag(false)
                        Text(L10n.t("Code", "源码")).tag(true)
                    }
                    .pickerStyle(.segmented)

                    if !showSource {
                        ViewThatFits(in: .horizontal) {
                            HStack(spacing: 6) {
                                Text(L10n.t("Background", "背景"))
                                    .font(.caption2)
                                    .foregroundStyle(NousTheme.inkTertiary)
                                    .fixedSize(horizontal: true, vertical: false)
                                Spacer(minLength: 4)
                                Picker("", selection: $backdrop) {
                                    ForEach(SvgBackdropMode.allCases, id: \.self) { mode in
                                        Text(L10n.t(mode.englishLabel, mode.chineseLabel)).tag(mode)
                                    }
                                }
                                .pickerStyle(.segmented)
                                .frame(maxWidth: 260)
                            }

                            VStack(alignment: .leading, spacing: 4) {
                                Text(L10n.t("Background", "背景"))
                                    .font(.caption2)
                                    .foregroundStyle(NousTheme.inkTertiary)
                                Picker("", selection: $backdrop) {
                                    ForEach(SvgBackdropMode.allCases, id: \.self) { mode in
                                        Text(L10n.t(mode.englishLabel, mode.chineseLabel)).tag(mode)
                                    }
                                }
                                .pickerStyle(.segmented)
                            }
                        }
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(NousTheme.surface)
                .overlay(alignment: .bottom) { Divider().overlay(NousTheme.hairline) }

                GeometryReader { proxy in
                    ZStack {
                        (showSource ? NousTheme.codeBackground : canvasBackground)
                            .ignoresSafeArea()

                        if showSource {
                            ScrollView([.vertical, .horizontal], showsIndicators: true) {
                                Text(CodeHighlightCache.highlighted(code: code, language: "xml"))
                                    .textSelection(.enabled)
                                    .fixedSize(horizontal: true, vertical: true)
                                    .padding(16)
                            }
                            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                        } else if let image = displayImage {
                            let proposed = CGSize(
                                width: committedOffset.width + liveDrag.width,
                                height: committedOffset.height + liveDrag.height
                            )
                            let boundedOffset = clampedOffset(proposed, scale: effectiveScale, in: proxy.size)

                            Image(uiImage: image)
                                .resizable()
                                .interpolation(.high)
                                .scaledToFit()
                                .padding(16)
                                .frame(maxWidth: .infinity, maxHeight: .infinity)
                                .scaleEffect(effectiveScale)
                                .offset(effectiveScale > 1.01 ? boundedOffset : .zero)
                                .gesture(
                                    MagnifyGesture()
                                        .onChanged { value in liveMagnification = value.magnification }
                                        .onEnded { value in
                                            committedScale = min(5.0, max(1.0, committedScale * value.magnification))
                                            liveMagnification = 1.0
                                            if committedScale <= 1.02 {
                                                withAnimation(.spring(response: 0.25)) {
                                                    committedScale = 1.0
                                                    committedOffset = .zero
                                                }
                                            } else {
                                                withAnimation(.easeOut(duration: 0.16)) {
                                                    committedOffset = clampedOffset(committedOffset, scale: committedScale, in: proxy.size)
                                                }
                                            }
                                        }
                                )
                                .gesture(panGesture(in: proxy.size), including: committedScale > 1.01 ? .all : .none)
                                .onTapGesture(count: 2) {
                                    Haptics.light()
                                    withAnimation(.spring(response: 0.28, dampingFraction: 0.8)) {
                                        if committedScale > 1.2 {
                                            committedScale = 1.0
                                            committedOffset = .zero
                                        } else {
                                            committedScale = 2.5
                                            committedOffset = clampedOffset(committedOffset, scale: 2.5, in: proxy.size)
                                        }
                                    }
                                }
                        } else {
                            ProgressView()
                        }
                    }
                }
            }
            .navigationTitle(L10n.t("SVG Vector", "SVG · 矢量图"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItemGroup(placement: .topBarLeading) {
                    if let image = displayImage {
                        ShareLink(
                            item: Image(uiImage: image),
                            preview: SharePreview("nous-vector.png", image: Image(uiImage: image))
                        ) {
                            Image(systemName: "square.and.arrow.up")
                        }
                    }

                    Button {
                        Haptics.light()
                        UIPasteboard.general.string = code
                        copied = true
                        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { copied = false }
                    } label: {
                        Image(systemName: copied ? "checkmark" : "doc.on.doc")
                    }
                    .accessibilityLabel(L10n.t("Copy SVG source", "复制 SVG 源码"))
                }

                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Done", "完成")) { dismiss() }
                        .accessibilityIdentifier("svg-lightbox-done")
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("svg-lightbox-sheet")
            .task(id: "\(renderTheme.rawValue)|\(backdrop.rawValue)") {
                if let crisp = try? await MermaidDiagramRenderer.shared.renderSvg(
                    source: code,
                    backdrop: backdrop,
                    theme: renderTheme,
                    targetWidth: 960
                ) {
                    hiResImage = crisp
                }
            }
        }
    }
}
#endif
