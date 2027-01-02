import AVFoundation
import AVKit
import NousCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

// MARK: - In-Conversation Video Attachment Strip & Card

struct VideoAttachmentStrip: View {
    let artifacts: [ArtifactRef]
    var store: MultiHubStore?
    let onTap: (ArtifactRef) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(artifacts) { artifact in
                VideoAttachmentCard(artifact: artifact) {
                    Haptics.light()
                    onTap(artifact)
                }
            }
        }
    }
}

struct VideoAttachmentCard: View {
    let artifact: ArtifactRef
    let onTap: () -> Void

    private var displayName: String {
        if let name = artifact.filename?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
            return name
        }
        return L10n.t("Video Clip", "视频片段") + ".\(artifact.videoFileExtension)"
    }

    private var formattedSize: String? {
        guard artifact.byteSize > 0 else { return nil }
        return ByteCountFormatter.string(fromByteCount: Int64(artifact.byteSize), countStyle: .file)
    }

    var body: some View {
        Button(action: onTap) {
            VStack(spacing: 0) {
                ZStack {
                    LinearGradient(
                        colors: [
                            Color.black.opacity(0.78),
                            NousTheme.accent.opacity(0.32),
                            Color.black.opacity(0.86),
                        ],
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    )

                    VStack(spacing: 6) {
                        ZStack {
                            Circle()
                                .fill(.ultraThinMaterial)
                                .frame(width: 48, height: 48)
                                .overlay(
                                    Circle()
                                        .strokeBorder(Color.white.opacity(0.32), lineWidth: 1)
                                )
                            Image(systemName: "play.fill")
                                .font(.system(size: 18, weight: .bold))
                                .foregroundStyle(.white)
                                .offset(x: 1.5)
                        }

                        Text(L10n.t("Tap to play video", "点击播放视频"))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.white.opacity(0.88))
                    }

                    VStack {
                        HStack {
                            Spacer()
                            Text(artifact.videoFileExtension.uppercased())
                                .font(.system(size: 10, weight: .bold, design: .monospaced))
                                .foregroundStyle(.white.opacity(0.92))
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(Color.black.opacity(0.55), in: Capsule())
                        }
                        Spacer()
                    }
                    .padding(8)
                }
                .frame(height: 118)
                .frame(maxWidth: .infinity)

                HStack(spacing: 8) {
                    Image(systemName: "video.fill")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.accent)
                    Text(displayName)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    if let formattedSize {
                        Text(formattedSize)
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(NousTheme.inkTertiary)
                            .fixedSize()
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(NousTheme.surface)
            }
            .frame(minWidth: 210, maxWidth: 270)
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(NousTheme.hairline, lineWidth: 1)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(L10n.t("Play video \(displayName)", "播放视频 \(displayName)"))
        .accessibilityIdentifier("video-attachment-card-\(artifact.artifactId)")
    }
}

// MARK: - Native AVPlayer Video Lightbox Sheet (Direct LAN Range Streaming + E2EE Relay Local Download)

struct VideoLightboxSheet: View {
    let artifact: ArtifactRef
    var store: MultiHubStore?

    @Environment(\.dismiss) private var dismiss

    @State private var player: AVPlayer? = nil
    @State private var isLoading = true
    @State private var statusMessage: String = ""
    @State private var errorMessage: String? = nil
    @State private var localTempFileURL: URL? = nil
    @State private var isPreparingShare = false
    @State private var presentedShareURL: IdentifiableShareURL? = nil
    @State private var reloadToken = 0

    private var displayName: String {
        if let name = artifact.filename?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
            return name
        }
        return "nous-video-\(artifact.artifactId.prefix(8)).\(artifact.videoFileExtension)"
    }

    var body: some View {
        NavigationStack {
            ZStack {
                Color.black.ignoresSafeArea()

                if let player {
                    VideoPlayer(player: player)
                        .ignoresSafeArea(edges: .bottom)
                        .accessibilityIdentifier("video-lightbox-player")
                } else if let errorMessage {
                    VStack(spacing: 14) {
                        Image(systemName: "video.slash.fill")
                            .font(.largeTitle)
                            .foregroundStyle(.white.opacity(0.75))
                        Text(L10n.t("Unable to play video", "无法播放视频"))
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.white)
                        Text(errorMessage)
                            .font(.caption)
                            .foregroundStyle(.white.opacity(0.72))
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 24)
                        Button {
                            Haptics.light()
                            reloadToken += 1
                        } label: {
                            Label(L10n.t("Retry", "重试"), systemImage: "arrow.clockwise")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 18)
                                .padding(.vertical, 9)
                                .background(Color.white.opacity(0.18), in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("video-lightbox-retry-button")
                    }
                    .padding()
                } else if isLoading {
                    VStack(spacing: 12) {
                        ProgressView()
                            .tint(.white)
                            .controlSize(.large)
                        if !statusMessage.isEmpty {
                            Text(statusMessage)
                                .font(.caption.weight(.medium))
                                .foregroundStyle(.white.opacity(0.82))
                        }
                        if artifact.byteSize > 0 {
                            Text(ByteCountFormatter.string(fromByteCount: Int64(artifact.byteSize), countStyle: .file))
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(.white.opacity(0.58))
                        }
                    }
                    .padding()
                }
            }
            .navigationTitle(displayName)
            .navigationBarTitleDisplayMode(.inline)
            .toolbarColorScheme(.dark, for: .navigationBar)
            .toolbarBackground(.visible, for: .navigationBar)
            .toolbarBackground(Color.black.opacity(0.85), for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    if let localURL = localTempFileURL {
                        ShareLink(
                            item: localURL,
                            preview: SharePreview(displayName)
                        ) {
                            Image(systemName: "square.and.arrow.up")
                                .foregroundStyle(.white)
                        }
                        .accessibilityLabel(L10n.t("Share or Save Video", "分享或保存视频"))
                        .accessibilityIdentifier("video-lightbox-share-button")
                    } else {
                        Button {
                            Task { await prepareAndPresentShareSheet() }
                        } label: {
                            if isPreparingShare {
                                ProgressView()
                                    .controlSize(.small)
                                    .tint(.white)
                            } else {
                                Image(systemName: "square.and.arrow.up")
                                    .foregroundStyle(.white)
                            }
                        }
                        .disabled(isPreparingShare || isLoading)
                        .accessibilityLabel(L10n.t("Share or Save Video", "分享或保存视频"))
                        .accessibilityIdentifier("video-lightbox-share-button")
                    }
                }

                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Done", "完成")) {
                        dismiss()
                    }
                    .fontWeight(.semibold)
                    .foregroundStyle(.white)
                    .accessibilityIdentifier("video-lightbox-done-button")
                }
            }
        }
        #if canImport(UIKit)
        .sheet(item: $presentedShareURL) { item in
            VideoFileShareSheet(url: item.url)
        }
        #endif
        .task(id: "\(artifact.artifactId)-\(reloadToken)") {
            await loadVideoForPlayback()
        }
        .onDisappear {
            teardownPlaybackAndCleanup()
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("video-lightbox-sheet")
    }

    private func loadVideoForPlayback() async {
        player?.pause()
        player = nil
        errorMessage = nil
        isLoading = true

        let isRelay = store?.connectionStatus.badge == .e2eeRelay

        // 1. Direct LAN/VPN fast path: request a fresh signed URL and stream via Range-capable AVPlayer.
        if !isRelay, let store {
            statusMessage = L10n.t("Loading video stream…", "正在加载视频流…")
            if let signedURL = await store.resolveDirectSignedArtifactUrl(artifactId: artifact.artifactId) {
                if Task.isCancelled { return }
                let remoteAsset = AVURLAsset(url: signedURL)
                if let playable = try? await remoteAsset.load(.isPlayable), playable {
                    if Task.isCancelled { return }
                    let avPlayer = AVPlayer(playerItem: AVPlayerItem(asset: remoteAsset))
                    self.player = avPlayer
                    self.isLoading = false
                    avPlayer.play()
                    return
                }
            }
        }

        // 2. E2EE Relay (or Direct fallback): fetch bytes through SyncEngine into a scoped temp file
        // with the right extension (.mp4/.mov/.webm) so AVPlayer plays natively without dialing Relay directly.
        statusMessage = isRelay
            ? L10n.t("Downloading video over E2EE Relay…", "正在通过加密中继下载视频…")
            : L10n.t("Downloading video…", "正在下载视频…")

        do {
            let fileURL = try await downloadToScopedTempFile()
            if Task.isCancelled {
                cleanupPlaybackTempFile(fileURL)
                return
            }
            if let previous = localTempFileURL, previous != fileURL {
                cleanupPlaybackTempFile(previous)
            }
            localTempFileURL = fileURL
            let avPlayer = AVPlayer(url: fileURL)
            self.player = avPlayer
            self.isLoading = false
            avPlayer.play()
        } catch is CancellationError {
            return
        } catch {
            self.isLoading = false
            self.errorMessage = error.localizedDescription
        }
    }

    private func downloadToScopedTempFile() async throws -> URL {
        if let existing = localTempFileURL, FileManager.default.fileExists(atPath: existing.path) {
            return existing
        }
        let rawData: Data
        if let store {
            rawData = try await store.fetchArtifactData(
                artifactId: artifact.artifactId,
                downloadUrl: artifact.downloadUrl,
                expectedByteSize: artifact.byteSize > 0 ? artifact.byteSize : nil
            )
        } else if let rawUrl = artifact.downloadUrl, let url = URL(string: rawUrl) {
            let (data, _) = try await URLSession.shared.data(from: url)
            rawData = data
        } else {
            throw HubTransportError.disconnected("No active Hub connection")
        }

        guard !rawData.isEmpty else {
            throw VideoPreparationError.unreadableVideo
        }

        let dir = Self.playbackTempDirectory()
        let ext = artifact.videoFileExtension
        let safeStem = (displayName as NSString).deletingPathExtension
            .replacingOccurrences(of: #"[^A-Za-z0-9._\-\u{4E00}-\u{9FFF}]+"#, with: "-", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: ".-_ "))
        let stem = safeStem.isEmpty ? "nous-video" : String(safeStem.prefix(40))
        let fileURL = dir.appendingPathComponent("\(stem)-\(UUID().uuidString.prefix(8)).\(ext)")
        try rawData.write(to: fileURL, options: [.atomic])
        return fileURL
    }

    private func prepareAndPresentShareSheet() async {
        guard !isPreparingShare else { return }
        isPreparingShare = true
        defer { isPreparingShare = false }
        do {
            let url = try await downloadToScopedTempFile()
            localTempFileURL = url
            presentedShareURL = IdentifiableShareURL(url: url)
        } catch {
            Haptics.error()
        }
    }

    private func teardownPlaybackAndCleanup() {
        player?.pause()
        player = nil
        if let url = localTempFileURL {
            cleanupPlaybackTempFile(url)
            localTempFileURL = nil
        }
    }

    private static func playbackTempDirectory() -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("nous-video-playback", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private func cleanupPlaybackTempFile(_ url: URL) {
        let root = Self.playbackTempDirectory().standardizedFileURL.path
        guard url.standardizedFileURL.path.hasPrefix(root) else { return }
        try? FileManager.default.removeItem(at: url)
    }
}

private struct IdentifiableShareURL: Identifiable {
    let id = UUID()
    let url: URL
}

#if canImport(UIKit)
private struct VideoFileShareSheet: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [url], applicationActivities: nil)
    }

    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}
#endif
