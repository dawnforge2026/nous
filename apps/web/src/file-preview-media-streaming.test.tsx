// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildFilePreviewMediaUrl,
  type FilePreviewResponse,
} from "./lib/api.js";
import {
  FILE_PREVIEW_VIDEO_FRAME_STEP_SECONDS,
  appendDownloadQueryToMediaUrl,
  clampVideoFrameStepTime,
  formatMediaDuration,
  resolveAudioFormatBadge,
} from "./components/inspector/file-preview-helpers.js";
import { clearInspectorPaneStates } from "./lib/ui-prefs.js";

const mockFetchFilePreview = vi.fn();
const mockFetchFilePreviewRawBlob = vi.fn();
const mockOpenFileInExternalApp = vi.fn();

vi.mock("./lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./lib/api.js")>();
  return {
    ...actual,
    fetchFilePreview: (...args: unknown[]) => mockFetchFilePreview(...args),
    fetchFilePreviewRawBlob: (...args: unknown[]) => mockFetchFilePreviewRawBlob(...args),
    openFileInExternalApp: (...args: unknown[]) => mockOpenFileInExternalApp(...args),
  };
});

import {
  InspectorFilesPane,
  isMediaElementAbortError,
  releaseMediaElement,
} from "./components/inspector/InspectorFilesPane.js";

function makeVideoPreview(overrides: Partial<FilePreviewResponse> = {}): FilePreviewResponse {
  return {
    nodeId: "node_1",
    path: "/workspace/demo/recording.mp4",
    name: "recording.mp4",
    ext: ".mp4",
    kind: "video",
    mimeType: "video/mp4",
    size: 15 * 1024 * 1024,
    truncated: false,
    tooLarge: false,
    maxBytes: 512 * 1024 * 1024,
    streamable: true,
    streamUrl: "/api/v1/nodes/node_1/files/raw?path=%2Fworkspace%2Fdemo%2Frecording.mp4&mediaToken=tok_v1",
    rawUrl: "/api/v1/nodes/node_1/files/raw?path=%2Fworkspace%2Fdemo%2Frecording.mp4",
    ...overrides,
  };
}

function makeAudioPreview(overrides: Partial<FilePreviewResponse> = {}): FilePreviewResponse {
  return {
    nodeId: "node_1",
    path: "/workspace/audio/podcast.flac",
    name: "podcast.flac",
    ext: ".flac",
    kind: "audio",
    mimeType: "audio/flac",
    size: 24 * 1024 * 1024,
    truncated: false,
    tooLarge: false,
    maxBytes: 512 * 1024 * 1024,
    streamable: true,
    streamUrl: "/api/v1/nodes/node_1/files/raw?path=%2Fworkspace%2Faudio%2Fpodcast.flac&mediaToken=tok_a1",
    rawUrl: "/api/v1/nodes/node_1/files/raw?path=%2Fworkspace%2Faudio%2Fpodcast.flac",
    ...overrides,
  };
}

beforeEach(() => {
  mockFetchFilePreview.mockReset();
  mockFetchFilePreviewRawBlob.mockReset();
  mockOpenFileInExternalApp.mockReset();
  clearInspectorPaneStates();
});

afterEach(() => {
  cleanup();
  clearInspectorPaneStates();
  vi.restoreAllMocks();
});

describe("buildFilePreviewMediaUrl & media preview helpers", () => {
  it("resolves relative and absolute URLs and appends #t=0.001 only when requested and absent", () => {
    expect(
      buildFilePreviewMediaUrl(
        "http://127.0.0.1:8787/",
        "/api/v1/nodes/n1/files/raw?path=a.mp4&mediaToken=abc",
        { appendVideoPosterFragment: true },
      ),
    ).toBe("http://127.0.0.1:8787/api/v1/nodes/n1/files/raw?path=a.mp4&mediaToken=abc#t=0.001");

    expect(
      buildFilePreviewMediaUrl(
        "http://127.0.0.1:8787",
        "/api/v1/nodes/n1/files/raw?path=a.mp3&mediaToken=abc",
      ),
    ).toBe("http://127.0.0.1:8787/api/v1/nodes/n1/files/raw?path=a.mp3&mediaToken=abc");

    expect(
      buildFilePreviewMediaUrl(
        "http://127.0.0.1:8787",
        "https://media.example.com/clip.mp4",
        { appendVideoPosterFragment: true },
      ),
    ).toBe("https://media.example.com/clip.mp4#t=0.001");

    expect(
      buildFilePreviewMediaUrl(
        "http://127.0.0.1:8787",
        "https://media.example.com/clip.mp4#t=4.5",
        { appendVideoPosterFragment: true },
      ),
    ).toBe("https://media.example.com/clip.mp4#t=4.5");

    expect(buildFilePreviewMediaUrl("http://127.0.0.1:8787", null)).toBeNull();
    expect(buildFilePreviewMediaUrl("http://127.0.0.1:8787", "   ")).toBeNull();
  });

  it("formats media durations into mm:ss and hh:mm:ss cleanly", () => {
    expect(formatMediaDuration(0)).toBe("00:00");
    expect(formatMediaDuration(5.8)).toBe("00:05");
    expect(formatMediaDuration(65)).toBe("01:05");
    expect(formatMediaDuration(3661)).toBe("01:01:01");
    expect(formatMediaDuration(null)).toBe("--:--");
    expect(formatMediaDuration(undefined)).toBe("--:--");
    expect(formatMediaDuration(Number.NaN)).toBe("--:--");
    expect(formatMediaDuration(Number.POSITIVE_INFINITY)).toBe("--:--");
    expect(formatMediaDuration(-3)).toBe("--:--");
  });

  it("clamps frame-step seek times strictly within [0, duration]", () => {
    const step = FILE_PREVIEW_VIDEO_FRAME_STEP_SECONDS;
    expect(clampVideoFrameStepTime(0.01, -step, 10)).toBe(0);
    expect(clampVideoFrameStepTime(1, step, 10)).toBeCloseTo(1 + step, 6);
    expect(clampVideoFrameStepTime(9.99, step, 10)).toBe(10);
    expect(clampVideoFrameStepTime(2, -step, null)).toBeCloseTo(2 - step, 6);
    expect(clampVideoFrameStepTime(Number.NaN, step, 10)).toBeCloseTo(step, 6);
  });

  it("resolves uppercase audio format badges and appends download=1 idempotently", () => {
    expect(resolveAudioFormatBadge(".mp3", "audio/mpeg", "track.mp3")).toBe("MP3");
    expect(resolveAudioFormatBadge("", "audio/x-wav", "clip.wav")).toBe("WAV");
    expect(resolveAudioFormatBadge("", "audio/mpeg", "noext")).toBe("MP3");
    expect(resolveAudioFormatBadge("", "", "")).toBe("AUDIO");

    expect(
      appendDownloadQueryToMediaUrl("http://127.0.0.1:8787/api/v1/nodes/n1/files/raw?path=a.mp4&mediaToken=t#t=0.001"),
    ).toBe("http://127.0.0.1:8787/api/v1/nodes/n1/files/raw?path=a.mp4&mediaToken=t&download=1#t=0.001");
    expect(
      appendDownloadQueryToMediaUrl("http://127.0.0.1:8787/raw?download=1"),
    ).toBe("http://127.0.0.1:8787/raw?download=1");
  });
});

describe("InspectorFilesPane video & audio streaming preview", () => {
  it("renders <video> directly with #t=0.001, metadata toolbar, playback rate, frame step, lightbox, and direct download without fetchFilePreviewRawBlob", async () => {
    const preview = makeVideoPreview();
    mockFetchFilePreview.mockResolvedValueOnce(preview);

    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});

    render(
      <InspectorFilesPane
        hubUrl="http://127.0.0.1:8787"
        sessionId="sess_vid_1"
        nodeId="node_1"
        cwd={null}
        maximized={false}
        active={true}
        requestedFilePath="/workspace/demo/recording.mp4"
        onConsumedRequestedFilePath={() => {}}
      />,
    );

    const video = (await screen.findByTestId("file-preview-video-player")) as HTMLVideoElement;
    expect(video.tagName).toBe("VIDEO");
    expect(video.getAttribute("src")).toBe(
      "http://127.0.0.1:8787/api/v1/nodes/node_1/files/raw?path=%2Fworkspace%2Fdemo%2Frecording.mp4&mediaToken=tok_v1#t=0.001",
    );
    expect(video.hasAttribute("controls")).toBe(true);
    expect(video.hasAttribute("playsinline")).toBe(true);
    expect(video.getAttribute("preload")).toBe("metadata");
    expect(mockFetchFilePreviewRawBlob).not.toHaveBeenCalled();

    // Simulate loadedmetadata with resolution & duration
    Object.defineProperty(video, "videoWidth", { value: 1920, configurable: true });
    Object.defineProperty(video, "videoHeight", { value: 1080, configurable: true });
    Object.defineProperty(video, "duration", { value: 125, configurable: true });
    fireEvent.loadedMetadata(video);

    expect(screen.getByTestId("file-preview-video-toolbar")).toBeTruthy();
    expect(screen.getByTestId("file-preview-video-resolution").textContent).toBe("1920 × 1080");
    expect(screen.getByTestId("file-preview-video-duration").textContent).toBe("02:05");

    // Playback rate controls
    fireEvent.click(screen.getByTestId("file-preview-video-rate-1.5"));
    expect(video.playbackRate).toBe(1.5);
    expect(screen.getByTestId("file-preview-video-rate-1.5").getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(screen.getByTestId("file-preview-video-rate-2"));
    expect(video.playbackRate).toBe(2);

    // Frame step buttons pause playing video and step currentTime by +/- 1/30s clamped to [0, duration]
    const pauseSpy = vi.fn();
    Object.defineProperty(video, "paused", { value: false, configurable: true });
    Object.defineProperty(video, "pause", { value: pauseSpy, configurable: true });
    video.currentTime = 1;

    fireEvent.click(screen.getByTestId("file-preview-video-step-forward"));
    expect(pauseSpy).toHaveBeenCalledTimes(1);
    expect(video.currentTime).toBeCloseTo(1 + FILE_PREVIEW_VIDEO_FRAME_STEP_SECONDS, 5);

    video.currentTime = 0.01;
    fireEvent.click(screen.getByTestId("file-preview-video-step-back"));
    expect(video.currentTime).toBe(0);

    video.currentTime = 124.99;
    fireEvent.click(screen.getByTestId("file-preview-video-step-forward"));
    expect(video.currentTime).toBe(125);

    // Lightbox modal opens and closes on Escape
    fireEvent.click(screen.getByTestId("file-preview-video-lightbox-btn"));
    const lightbox = await screen.findByTestId("file-preview-video-lightbox");
    const lightboxVideo = lightbox.querySelector("video");
    expect(lightboxVideo).toBeTruthy();
    expect(lightboxVideo?.hasAttribute("autoplay")).toBe(true);
    expect(lightboxVideo?.hasAttribute("controls")).toBe(true);

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("file-preview-video-lightbox")).toBeNull();
    });

    // Direct streaming download appends download=1 and does NOT call fetchFilePreviewRawBlob
    const createdAnchors: HTMLAnchorElement[] = [];
    const origAppend = document.body.appendChild.bind(document.body);
    vi.spyOn(document.body, "appendChild").mockImplementation((node) => {
      if (node instanceof HTMLAnchorElement) {
        createdAnchors.push(node);
      }
      return origAppend(node);
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId("file-preview-video-download-btn"));
    });
    expect(anchorClickSpy).toHaveBeenCalled();
    expect(createdAnchors.some((a) => a.href.includes("mediaToken=tok_v1") && a.href.includes("download=1"))).toBe(true);
    expect(mockFetchFilePreviewRawBlob).not.toHaveBeenCalled();
  });

  it("renders audio player card with <audio>, format badge, duration, rate buttons, and direct download without fetchFilePreviewRawBlob", async () => {
    const preview = makeAudioPreview();
    mockFetchFilePreview.mockResolvedValueOnce(preview);

    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});

    render(
      <InspectorFilesPane
        hubUrl="http://127.0.0.1:8787"
        sessionId="sess_aud_1"
        nodeId="node_1"
        cwd={null}
        maximized={false}
        active={true}
        requestedFilePath="/workspace/audio/podcast.flac"
        onConsumedRequestedFilePath={() => {}}
      />,
    );

    expect(await screen.findByTestId("file-preview-audio-card")).toBeTruthy();
    const audio = screen.getByTestId("file-preview-audio-player") as HTMLAudioElement;
    expect(audio.tagName).toBe("AUDIO");
    expect(audio.getAttribute("src")).toBe(
      "http://127.0.0.1:8787/api/v1/nodes/node_1/files/raw?path=%2Fworkspace%2Faudio%2Fpodcast.flac&mediaToken=tok_a1",
    );
    expect(audio.getAttribute("src")).not.toContain("#t=0.001");
    expect(audio.hasAttribute("controls")).toBe(true);
    expect(audio.getAttribute("preload")).toBe("metadata");
    expect(screen.getByTestId("file-preview-audio-format-badge").textContent).toBe("FLAC");
    expect(mockFetchFilePreviewRawBlob).not.toHaveBeenCalled();

    Object.defineProperty(audio, "duration", { value: 3725, configurable: true });
    fireEvent.loadedMetadata(audio);
    expect(screen.getByTestId("file-preview-audio-duration").textContent).toBe("01:02:05");

    fireEvent.click(screen.getByTestId("file-preview-audio-rate-0.5"));
    expect(audio.playbackRate).toBe(0.5);
    fireEvent.click(screen.getByTestId("file-preview-audio-rate-2"));
    expect(audio.playbackRate).toBe(2);

    await act(async () => {
      fireEvent.click(screen.getByTestId("file-preview-audio-download-btn"));
    });
    expect(anchorClickSpy).toHaveBeenCalled();
    expect(mockFetchFilePreviewRawBlob).not.toHaveBeenCalled();
  });

  it("auto-refreshes mediaToken ONCE on video onError and shows graceful fallback UI on persistent failure", async () => {
    const first = makeVideoPreview({
      path: "/workspace/demo/movie.mkv",
      name: "movie.mkv",
      ext: ".mkv",
      streamUrl: "/api/v1/nodes/node_1/files/raw?path=%2Fworkspace%2Fdemo%2Fmovie.mkv&mediaToken=expired_1",
    });
    const refreshed = makeVideoPreview({
      path: "/workspace/demo/movie.mkv",
      name: "movie.mkv",
      ext: ".mkv",
      streamUrl: "/api/v1/nodes/node_1/files/raw?path=%2Fworkspace%2Fdemo%2Fmovie.mkv&mediaToken=fresh_2",
    });
    const manualRetry = makeVideoPreview({
      path: "/workspace/demo/movie.mkv",
      name: "movie.mkv",
      ext: ".mkv",
      streamUrl: "/api/v1/nodes/node_1/files/raw?path=%2Fworkspace%2Fdemo%2Fmovie.mkv&mediaToken=manual_3",
    });

    mockFetchFilePreview
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(refreshed)
      .mockResolvedValueOnce(manualRetry);

    render(
      <InspectorFilesPane
        hubUrl="http://127.0.0.1:8787"
        sessionId="sess_err_v"
        nodeId="node_1"
        cwd={null}
        maximized={false}
        active={true}
        requestedFilePath="/workspace/demo/movie.mkv"
        onConsumedRequestedFilePath={() => {}}
      />,
    );

    const video = (await screen.findByTestId("file-preview-video-player")) as HTMLVideoElement;
    expect(video.getAttribute("src")).toContain("mediaToken=expired_1#t=0.001");
    expect(mockFetchFilePreview).toHaveBeenCalledTimes(1);

    // 1st error -> triggers one-time token refresh
    await act(async () => {
      fireEvent.error(video);
    });

    await waitFor(() => {
      expect(mockFetchFilePreview).toHaveBeenCalledTimes(2);
      expect(
        screen.getByTestId("file-preview-video-player").getAttribute("src"),
      ).toContain("mediaToken=fresh_2#t=0.001");
    });
    expect(screen.queryByTestId("file-preview-media-error")).toBeNull();

    // 2nd error -> does NOT loop fetchFilePreview; renders graceful fallback
    await act(async () => {
      fireEvent.error(screen.getByTestId("file-preview-video-player"));
    });

    expect(await screen.findByTestId("file-preview-media-error")).toBeTruthy();
    expect(mockFetchFilePreview).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("file-preview-media-retry-btn")).toBeTruthy();
    expect(screen.getByTestId("file-preview-media-error-download-btn")).toBeTruthy();
    expect(screen.getByTestId("file-preview-media-error-open-btn")).toBeTruthy();

    // Clicking Retry resets state and fetches again
    await act(async () => {
      fireEvent.click(screen.getByTestId("file-preview-media-retry-btn"));
    });
    await waitFor(() => {
      expect(mockFetchFilePreview).toHaveBeenCalledTimes(3);
      expect(
        screen.getByTestId("file-preview-video-player").getAttribute("src"),
      ).toContain("mediaToken=manual_3#t=0.001");
    });
  });

  it("auto-refreshes mediaToken ONCE on audio onError and shows graceful fallback UI on persistent failure", async () => {
    const first = makeAudioPreview({
      streamUrl: "/api/v1/nodes/node_1/files/raw?path=%2Fworkspace%2Faudio%2Fpodcast.flac&mediaToken=aud_old",
    });
    const refreshed = makeAudioPreview({
      streamUrl: "/api/v1/nodes/node_1/files/raw?path=%2Fworkspace%2Faudio%2Fpodcast.flac&mediaToken=aud_new",
    });

    mockFetchFilePreview
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(refreshed);

    render(
      <InspectorFilesPane
        hubUrl="http://127.0.0.1:8787"
        sessionId="sess_err_a"
        nodeId="node_1"
        cwd={null}
        maximized={false}
        active={true}
        requestedFilePath="/workspace/audio/podcast.flac"
        onConsumedRequestedFilePath={() => {}}
      />,
    );

    const audio = (await screen.findByTestId("file-preview-audio-player")) as HTMLAudioElement;
    expect(audio.getAttribute("src")).toContain("mediaToken=aud_old");

    await act(async () => {
      fireEvent.error(audio);
    });

    await waitFor(() => {
      expect(mockFetchFilePreview).toHaveBeenCalledTimes(2);
      expect(
        screen.getByTestId("file-preview-audio-player").getAttribute("src"),
      ).toContain("mediaToken=aud_new");
    });

    await act(async () => {
      fireEvent.error(screen.getByTestId("file-preview-audio-player"));
    });

    expect(await screen.findByTestId("file-preview-media-error")).toBeTruthy();
    expect(mockFetchFilePreview).toHaveBeenCalledTimes(2);
  });

  it("releases video src cleanly on unmount and ignores MEDIA_ERR_ABORTED without triggering token refresh storms", async () => {
    const first = makeVideoPreview({
      streamUrl: "/api/v1/nodes/node_1/files/raw?path=%2Fworkspace%2Fdemo%2Fclip.mp4&mediaToken=tok_clean",
    });
    mockFetchFilePreview.mockResolvedValueOnce(first);

    const { unmount } = render(
      <InspectorFilesPane
        hubUrl="http://127.0.0.1:8787"
        sessionId="sess_abort_guard"
        nodeId="node_1"
        cwd={null}
        maximized={false}
        active={true}
        requestedFilePath="/workspace/demo/clip.mp4"
        onConsumedRequestedFilePath={() => {}}
      />,
    );

    const video = (await screen.findByTestId("file-preview-video-player")) as HTMLVideoElement;
    const pauseSpy = vi.spyOn(video, "pause").mockImplementation(() => {});
    const loadSpy = vi.spyOn(video, "load").mockImplementation(() => {});
    Object.defineProperty(video, "paused", { configurable: true, get: () => false });

    // MEDIA_ERR_ABORTED (code 1) must be ignored without calling fetchFilePreview or setting mediaError
    Object.defineProperty(video, "error", {
      configurable: true,
      get: () => ({ code: 1 }),
    });
    expect(isMediaElementAbortError(video)).toBe(true);
    await act(async () => {
      fireEvent.error(video);
    });
    expect(mockFetchFilePreview).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("file-preview-media-error")).toBeNull();

    // Unmounting releases the <video> element (pause + removeAttribute("src") + load())
    unmount();
    expect(pauseSpy).toHaveBeenCalledTimes(1);
    expect(video.getAttribute("src")).toBeNull();
    expect(loadSpy).toHaveBeenCalledTimes(1);

    // Direct helper safety check on null
    expect(() => releaseMediaElement(null)).not.toThrow();
    expect(isMediaElementAbortError(null)).toBe(true);
  });
});
