import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Film,
  ImageOff,
  Maximize2,
  Paperclip,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { refreshArtifactDownloadUrl, type UploadedArtifactRef } from "../../lib/api.js";

const RASTER_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "image/avif",
  "image/bmp",
]);

const INLINE_VIDEO_MIMES = new Set([
  "video/mp4",
  "video/webm",
  "video/quicktime",
]);

const RASTER_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|avif|bmp)$/i;
const VIDEO_EXT_RE = /\.(?:mp4|webm|mov|m4v)$/i;
const SVG_EXT_RE = /\.svg$/i;

export const LIGHTBOX_MIN_ZOOM = 1;
export const LIGHTBOX_MAX_ZOOM = 3;
export const LIGHTBOX_ZOOM_STEP = 0.5;

export interface LightboxState {
  openIndex: number | null;
  zoom: number;
}

export type LightboxAction =
  | { type: "open"; index: number; total: number }
  | { type: "close" }
  | { type: "next"; total: number }
  | { type: "prev"; total: number }
  | { type: "zoomIn" }
  | { type: "zoomOut" }
  | { type: "toggleZoom" }
  | { type: "resetZoom" };

export const INITIAL_LIGHTBOX_STATE: LightboxState = {
  openIndex: null,
  zoom: 1,
};

/**
 * Pure state machine for the ArtifactGallery full-screen Lightbox modal.
 * Keeps index bounds, wrap-around navigation, and zoom clamping deterministic and unit-testable.
 */
export function lightboxReducer(state: LightboxState, action: LightboxAction): LightboxState {
  switch (action.type) {
    case "open": {
      if (action.total <= 0) return INITIAL_LIGHTBOX_STATE;
      const clamped = Math.max(0, Math.min(action.total - 1, Math.trunc(action.index)));
      return { openIndex: clamped, zoom: 1 };
    }
    case "close":
      return INITIAL_LIGHTBOX_STATE;
    case "next": {
      if (state.openIndex === null || action.total <= 1) return state;
      return { openIndex: (state.openIndex + 1) % action.total, zoom: 1 };
    }
    case "prev": {
      if (state.openIndex === null || action.total <= 1) return state;
      return { openIndex: (state.openIndex - 1 + action.total) % action.total, zoom: 1 };
    }
    case "zoomIn": {
      if (state.openIndex === null) return state;
      const nextZoom = Math.min(
        LIGHTBOX_MAX_ZOOM,
        Math.round((state.zoom + LIGHTBOX_ZOOM_STEP) * 100) / 100,
      );
      return { ...state, zoom: nextZoom };
    }
    case "zoomOut": {
      if (state.openIndex === null) return state;
      const nextZoom = Math.max(
        LIGHTBOX_MIN_ZOOM,
        Math.round((state.zoom - LIGHTBOX_ZOOM_STEP) * 100) / 100,
      );
      return { ...state, zoom: nextZoom };
    }
    case "toggleZoom": {
      if (state.openIndex === null) return state;
      return { ...state, zoom: state.zoom > 1 ? 1 : 2 };
    }
    case "resetZoom": {
      if (state.openIndex === null) return state;
      return { ...state, zoom: 1 };
    }
  }
}

/**
 * Classifies whether an artifact should render as an inline raster image preview.
 * Explicitly keeps `image/svg+xml` / `.svg` as downloadable file chips to match Hub's
 * anti-XSS raster-only inline serving policy.
 */
export function isImageArtifact(
  art: Pick<UploadedArtifactRef, "mime" | "filename">,
): boolean {
  const baseMime = (art.mime || "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (baseMime === "image/svg+xml") return false;
  if (RASTER_IMAGE_MIMES.has(baseMime)) return true;
  const filename = (art.filename || "").trim();
  if (SVG_EXT_RE.test(filename)) return false;
  if ((!baseMime || baseMime === "application/octet-stream") && RASTER_IMAGE_EXT_RE.test(filename)) {
    return true;
  }
  return false;
}

export function isVideoArtifact(
  art: Pick<UploadedArtifactRef, "mime" | "filename">,
): boolean {
  const baseMime = (art.mime || "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (INLINE_VIDEO_MIMES.has(baseMime)) return true;
  const filename = (art.filename || "").trim();
  if ((!baseMime || baseMime === "application/octet-stream") && VIDEO_EXT_RE.test(filename)) {
    return true;
  }
  return false;
}

export function appendDownloadQueryParam(url: string, filename?: string): string {
  const sep = url.includes("?") ? "&" : "?";
  let out = /[?&]download=1(?:&|$)/.test(url) ? url : `${url}${sep}download=1`;
  if (filename?.trim() && !/[?&]filename=/.test(out)) {
    out = `${out}&filename=${encodeURIComponent(filename.trim())}`;
  }
  return out;
}

/**
 * Appends `#t=0.001` media fragment when a video URL has no hash fragment so WKWebView and
 * Chromium paint the actual first video frame instead of a black rectangle before play.
 */
export function appendVideoFirstFrameFragment(url: string): string {
  const trimmed = url.trim();
  if (!trimmed || trimmed.includes("#")) return trimmed;
  return `${trimmed}#t=0.001`;
}

/**
 * Returns true when two artifact download URLs point to the same resource and differ ONLY
 * by their ephemeral `?token=` signature query param, so `<video>` / `<img>` elements never
 * reload or flash black across event polls.
 */
export function isSameArtifactUrlIgnoringToken(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    const ua = new URL(a, "http://nous.local");
    const ub = new URL(b, "http://nous.local");
    if (ua.origin !== ub.origin || ua.pathname !== ub.pathname || ua.hash !== ub.hash) {
      return false;
    }
    ua.searchParams.delete("token");
    ub.searchParams.delete("token");
    return ua.searchParams.toString() === ub.searchParams.toString();
  } catch {
    return a.split("?")[0] === b.split("?")[0];
  }
}

export function resolveArtifactDownloadUrl(
  art: Pick<UploadedArtifactRef, "artifactId" | "downloadUrl">,
  hubUrl?: string,
): string | null {
  const raw = art.downloadUrl?.trim();
  if (!raw) return null;
  if (/^(?:https?:|blob:|data:)/i.test(raw)) {
    return raw;
  }
  if (raw.startsWith("/") && hubUrl?.trim()) {
    return `${hubUrl.trim().replace(/\/+$/, "")}${raw}`;
  }
  return raw;
}

export function partitionArtifacts(artifacts: readonly UploadedArtifactRef[]): {
  images: UploadedArtifactRef[];
  videos: UploadedArtifactRef[];
  files: UploadedArtifactRef[];
} {
  const images: UploadedArtifactRef[] = [];
  const videos: UploadedArtifactRef[] = [];
  const files: UploadedArtifactRef[] = [];
  for (const art of artifacts) {
    if (isImageArtifact(art)) {
      images.push(art);
    } else if (isVideoArtifact(art)) {
      videos.push(art);
    } else {
      files.push(art);
    }
  }
  return { images, videos, files };
}

export function formatArtifactByteSize(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.trunc(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface ArtifactGalleryProps {
  artifacts: readonly UploadedArtifactRef[];
  hubUrl?: string;
  align?: "start" | "end";
  compact?: boolean;
}

function ArtifactGalleryInner({
  artifacts,
  hubUrl,
  align = "start",
  compact = false,
}: ArtifactGalleryProps) {
  const { images, videos, files } = useMemo(() => partitionArtifacts(artifacts), [artifacts]);
  const [failedIds, setFailedIds] = useState<Record<string, boolean>>({});
  const [failedVideoIds, setFailedVideoIds] = useState<Record<string, boolean>>({});
  const [refreshedUrls, setRefreshedUrls] = useState<Record<string, string>>({});
  const [videoAspectRatios, setVideoAspectRatios] = useState<Record<string, string>>({});
  const pinnedUrlsRef = useRef<Map<string, string>>(new Map());
  const refreshAttemptedRef = useRef<Set<string>>(new Set());
  const videoElementsRef = useRef<Map<string, HTMLVideoElement>>(new Map());
  const [lightbox, setLightbox] = useState<LightboxState>(INITIAL_LIGHTBOX_STATE);

  const releaseArtifactVideoEl = useCallback((el: HTMLVideoElement | null | undefined) => {
    if (!el) return;
    try {
      if (!el.paused && typeof el.pause === "function") {
        el.pause();
      }
    } catch {
      // Ignore pause errors in headless/JSDOM environments
    }
    try {
      el.removeAttribute("src");
      if (typeof el.load === "function") {
        el.load();
      }
    } catch {
      // Ignore reset errors in headless/JSDOM environments
    }
  }, []);

  useEffect(() => {
    const map = videoElementsRef.current;
    return () => {
      for (const el of map.values()) {
        releaseArtifactVideoEl(el);
      }
      map.clear();
    };
  }, [releaseArtifactVideoEl]);
  const lightboxRef = useRef<HTMLDivElement | null>(null);
  const lightboxOpenerRef = useRef<HTMLElement | null>(null);
  const wasLightboxOpenRef = useRef(false);

  const resolveStableMediaUrl = useCallback(
    (art: Pick<UploadedArtifactRef, "artifactId" | "downloadUrl">): string | null => {
      const explicitFresh = refreshedUrls[art.artifactId];
      if (explicitFresh) {
        pinnedUrlsRef.current.set(art.artifactId, explicitFresh);
        return explicitFresh;
      }
      const incoming = resolveArtifactDownloadUrl(art, hubUrl);
      if (!incoming) return null;
      const pinned = pinnedUrlsRef.current.get(art.artifactId);
      if (pinned && isSameArtifactUrlIgnoringToken(pinned, incoming)) {
        return pinned;
      }
      pinnedUrlsRef.current.set(art.artifactId, incoming);
      return incoming;
    },
    [hubUrl, refreshedUrls],
  );

  const openLightbox = useCallback(
    (index: number) => {
      lightboxOpenerRef.current =
        typeof document !== "undefined" && document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      setLightbox((prev) => lightboxReducer(prev, { type: "open", index, total: images.length }));
    },
    [images.length],
  );

  const tryRefreshMediaUrl = useCallback(
    (artifactId: string, onStillFailed: () => void) => {
      if (!hubUrl?.trim() || refreshAttemptedRef.current.has(artifactId)) {
        onStillFailed();
        return;
      }
      refreshAttemptedRef.current.add(artifactId);
      void refreshArtifactDownloadUrl(hubUrl, artifactId).then((fresh) => {
        if (fresh) {
          setRefreshedUrls((prev) => ({ ...prev, [artifactId]: fresh }));
        } else {
          onStillFailed();
        }
      });
    },
    [hubUrl],
  );

  const imageCount = images.length;
  const activeImage =
    lightbox.openIndex !== null && lightbox.openIndex >= 0 && lightbox.openIndex < imageCount
      ? images[lightbox.openIndex]!
      : null;

  const closeLightbox = useCallback(() => {
    setLightbox((prev) => lightboxReducer(prev, { type: "close" }));
  }, []);

  const showPrev = useCallback(() => {
    setLightbox((prev) => lightboxReducer(prev, { type: "prev", total: imageCount }));
  }, [imageCount]);

  const showNext = useCallback(() => {
    setLightbox((prev) => lightboxReducer(prev, { type: "next", total: imageCount }));
  }, [imageCount]);

  // Focus management for Lightbox: pull focus inside dialog on open and restore opener focus on close
  useEffect(() => {
    const isOpen = lightbox.openIndex !== null;
    if (isOpen && !wasLightboxOpenRef.current) {
      wasLightboxOpenRef.current = true;
      const rafId = window.requestAnimationFrame(() => {
        const dialog = lightboxRef.current;
        if (!dialog) return;
        const closeBtn = dialog.querySelector<HTMLElement>('[data-testid="artifact-lightbox-close"]');
        if (closeBtn) {
          closeBtn.focus();
        } else {
          dialog.focus();
        }
      });
      return () => window.cancelAnimationFrame(rafId);
    }
    if (!isOpen && wasLightboxOpenRef.current) {
      wasLightboxOpenRef.current = false;
      const opener = lightboxOpenerRef.current;
      lightboxOpenerRef.current = null;
      if (opener && opener.isConnected) {
        window.requestAnimationFrame(() => {
          if (opener.isConnected) opener.focus();
        });
      }
    }
    return undefined;
  }, [lightbox.openIndex]);

  useEffect(() => {
    if (lightbox.openIndex === null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeLightbox();
      } else if (e.key === "Tab" && lightboxRef.current) {
        const focusables = Array.from(
          lightboxRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), a[href], input:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        );
        if (focusables.length === 0) {
          e.preventDefault();
          lightboxRef.current.focus();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement;
        if (e.shiftKey) {
          if (active === first || !lightboxRef.current.contains(active)) {
            e.preventDefault();
            e.stopPropagation();
            last.focus();
          }
        } else if (active === last || !lightboxRef.current.contains(active)) {
          e.preventDefault();
          e.stopPropagation();
          first.focus();
        }
      } else if (e.key === "ArrowLeft" && imageCount > 1) {
        e.preventDefault();
        e.stopPropagation();
        showPrev();
      } else if (e.key === "ArrowRight" && imageCount > 1) {
        e.preventDefault();
        e.stopPropagation();
        showNext();
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        e.stopPropagation();
        setLightbox((prev) => lightboxReducer(prev, { type: "zoomIn" }));
      } else if (e.key === "-") {
        e.preventDefault();
        e.stopPropagation();
        setLightbox((prev) => lightboxReducer(prev, { type: "zoomOut" }));
      } else if (e.key === "0") {
        e.preventDefault();
        e.stopPropagation();
        setLightbox((prev) => lightboxReducer(prev, { type: "resetZoom" }));
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [lightbox.openIndex, imageCount, closeLightbox, showPrev, showNext]);

  // Keep lightbox index valid if artifacts array shrinks
  useEffect(() => {
    if (lightbox.openIndex !== null && lightbox.openIndex >= imageCount) {
      setLightbox(INITIAL_LIGHTBOX_STATE);
    }
  }, [lightbox.openIndex, imageCount]);

  if (artifacts.length === 0) return null;

  const justifyContent = align === "end" ? "flex-end" : "flex-start";
  const activeImageUrl = activeImage ? resolveStableMediaUrl(activeImage) : null;
  const activeImageFailed = activeImage ? Boolean(failedIds[activeImage.artifactId]) : false;
  const activeImageLabel = activeImage?.filename || activeImage?.artifactId || "image";
  const activeImageDownloadUrl =
    activeImage && activeImageUrl
      ? appendDownloadQueryParam(activeImageUrl, activeImage.filename || activeImage.artifactId)
      : null;
  const activeSizeLabel = activeImage ? formatArtifactByteSize(activeImage.byteSize) : "";

  const lightboxModal =
    activeImage && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={lightboxRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            data-state="open"
            aria-label={`图片预览：${activeImageLabel}`}
            data-testid="artifact-lightbox"
            data-allow-pinch-zoom="true"
            onClick={(e) => {
              if (e.target === e.currentTarget) {
                closeLightbox();
              }
            }}
            style={{
              position: "fixed",
              inset: 0,
              zIndex: "var(--z-lightbox, 1200)",
              background: "rgba(10, 12, 16, 0.88)",
              backdropFilter: "blur(6px)",
              display: "flex",
              flexDirection: "column",
              color: "#f8fafc",
              outline: "none",
            }}
          >
            {/* Top Toolbar */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                padding: "12px 16px",
                background: "linear-gradient(to bottom, rgba(0,0,0,0.45), transparent)",
                flexShrink: 0,
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                <span
                  style={{
                    fontSize: 13,
                    fontWeight: 600,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    maxWidth: "42vw",
                  }}
                  title={activeImageLabel}
                >
                  {activeImageLabel}
                </span>
                {imageCount > 1 && lightbox.openIndex !== null && (
                  <span
                    className="mono"
                    data-testid="artifact-lightbox-counter"
                    style={{
                      fontSize: 11.5,
                      padding: "2px 7px",
                      borderRadius: 999,
                      background: "rgba(255,255,255,0.12)",
                      color: "#e2e8f0",
                    }}
                  >
                    {lightbox.openIndex + 1} / {imageCount}
                  </span>
                )}
                {activeSizeLabel && (
                  <span className="mono" style={{ fontSize: 11, color: "rgba(226,232,240,0.75)" }}>
                    {activeSizeLabel}
                  </span>
                )}
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                <button
                  type="button"
                  data-testid="artifact-lightbox-zoom-out"
                  disabled={lightbox.zoom <= LIGHTBOX_MIN_ZOOM}
                  onClick={() => setLightbox((prev) => lightboxReducer(prev, { type: "zoomOut" }))}
                  title="缩小 (-)"
                  style={lightboxIconBtnStyle(lightbox.zoom <= LIGHTBOX_MIN_ZOOM)}
                >
                  <ZoomOut size={15} />
                </button>
                <button
                  type="button"
                  data-testid="artifact-lightbox-zoom-reset"
                  onClick={() => setLightbox((prev) => lightboxReducer(prev, { type: "toggleZoom" }))}
                  title="切换适配 / 放大 (0)"
                  style={{
                    ...lightboxIconBtnStyle(false),
                    padding: "0 9px",
                    minWidth: 52,
                    fontSize: 11.5,
                  }}
                  className="mono"
                >
                  {Math.round(lightbox.zoom * 100)}%
                </button>
                <button
                  type="button"
                  data-testid="artifact-lightbox-zoom-in"
                  disabled={lightbox.zoom >= LIGHTBOX_MAX_ZOOM}
                  onClick={() => setLightbox((prev) => lightboxReducer(prev, { type: "zoomIn" }))}
                  title="放大 (+)"
                  style={lightboxIconBtnStyle(lightbox.zoom >= LIGHTBOX_MAX_ZOOM)}
                >
                  <ZoomIn size={15} />
                </button>
                {activeImageDownloadUrl && (
                  <a
                    href={activeImageDownloadUrl}
                    download={activeImageLabel}
                    target="_blank"
                    rel="noopener noreferrer"
                    data-testid="artifact-lightbox-download"
                    title="下载原图"
                    style={{ ...lightboxIconBtnStyle(false), textDecoration: "none" }}
                  >
                    <Download size={15} />
                  </a>
                )}
                <button
                  type="button"
                  data-testid="artifact-lightbox-close"
                  onClick={closeLightbox}
                  title="关闭 (Esc)"
                  aria-label="关闭图片预览"
                  style={lightboxIconBtnStyle(false)}
                >
                  <X size={16} />
                </button>
              </div>
            </div>

            {/* Main Viewport */}
            <div
              onClick={(e) => {
                if (e.target === e.currentTarget) {
                  closeLightbox();
                }
              }}
              style={{
                flex: 1,
                minHeight: 0,
                position: "relative",
                display: "flex",
                overflow: "auto",
                padding: "12px 56px 24px",
              }}
            >
              {imageCount > 1 && (
                <button
                  type="button"
                  data-testid="artifact-lightbox-prev"
                  onClick={(e) => {
                    e.stopPropagation();
                    showPrev();
                  }}
                  aria-label="上一张"
                  title="上一张 (←)"
                  style={{
                    ...lightboxNavBtnStyle,
                    position: "fixed",
                    left: 16,
                  }}
                >
                  <ChevronLeft size={22} />
                </button>
              )}

              {activeImageUrl && !activeImageFailed ? (
                <img
                  src={activeImageUrl}
                  alt={activeImageLabel}
                  onError={() => {
                    tryRefreshMediaUrl(activeImage.artifactId, () =>
                      setFailedIds((prev) => ({ ...prev, [activeImage.artifactId]: true })),
                    );
                  }}
                  onClick={(e) => {
                    e.stopPropagation();
                    setLightbox((prev) => lightboxReducer(prev, { type: "toggleZoom" }));
                  }}
                  style={{
                    margin: "auto",
                    flexShrink: 0,
                    display: "block",
                    width: lightbox.zoom > 1 ? `${Math.round(lightbox.zoom * 100)}%` : "auto",
                    maxWidth: lightbox.zoom > 1 ? "none" : "100%",
                    maxHeight: lightbox.zoom > 1 ? "none" : "calc(var(--nous-vh, 100vh) - 110px)",
                    height: "auto",
                    objectFit: "contain",
                    borderRadius: 8,
                    boxShadow: "0 18px 48px rgba(0, 0, 0, 0.55)",
                    cursor: lightbox.zoom > 1 ? "zoom-out" : "zoom-in",
                  }}
                />
              ) : (
                <div
                  data-testid="artifact-lightbox-error"
                  style={{
                    margin: "auto",
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    gap: 8,
                    color: "rgba(226,232,240,0.8)",
                    fontSize: 13,
                  }}
                >
                  <ImageOff size={28} />
                  <span>无法加载图片预览（链接不可用）</span>
                </div>
              )}

              {imageCount > 1 && (
                <button
                  type="button"
                  data-testid="artifact-lightbox-next"
                  onClick={(e) => {
                    e.stopPropagation();
                    showNext();
                  }}
                  aria-label="下一张"
                  title="下一张 (→)"
                  style={{
                    ...lightboxNavBtnStyle,
                    position: "fixed",
                    right: 16,
                  }}
                >
                  <ChevronRight size={22} />
                </button>
              )}
            </div>
          </div>,
          document.body,
        )
      : null;

  return (
    <div
      data-testid="artifact-gallery"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 6,
        marginTop: compact ? 6 : 8,
      }}
    >
      {images.length > 0 && (
        <div
          data-testid="artifact-image-grid"
          data-layout={
            compact
              ? "compact"
              : images.length === 1
                ? "single"
                : images.length <= 3
                  ? "strip"
                  : "grid"
          }
          style={
            !compact && images.length >= 4
              ? {
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fill, minmax(112px, 1fr))",
                  gap: 8,
                  width: "100%",
                  maxWidth: 480,
                  alignSelf: align === "end" ? "flex-end" : "flex-start",
                }
              : {
                  display: "flex",
                  flexWrap: "wrap",
                  gap: 8,
                  justifyContent,
                }
          }
        >
          {images.map((art, idx) => {
            const url = resolveStableMediaUrl(art);
            const label = art.filename || art.mime || "image";
            const failed = Boolean(failedIds[art.artifactId]) || !url;
            const isSingle = images.length === 1 && !compact;
            const isStrip = images.length >= 2 && images.length <= 3 && !compact;
            const isGrid = images.length >= 4 && !compact;

            if (failed) {
              return (
                <div
                  key={art.artifactId}
                  data-testid="artifact-image-fallback"
                  title={`${label}（图片加载失败或已过期）`}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    padding: "6px 10px",
                    borderRadius: 10,
                    border: "1px dashed var(--border-hairline)",
                    background: "var(--bg-surface)",
                    color: "var(--text-muted)",
                    fontSize: 11.5,
                    maxWidth: 240,
                  }}
                >
                  <ImageOff size={13} style={{ flexShrink: 0 }} />
                  <span
                    style={{
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {label}
                  </span>
                </div>
              );
            }

            return (
              <button
                key={art.artifactId}
                type="button"
                className="nous-gallery-thumb"
                data-testid="artifact-image-thumb"
                onClick={() => openLightbox(idx)}
                title={`点击放大预览：${label}`}
                style={{
                  position: "relative",
                  padding: 0,
                  border: "1px solid var(--border-hairline)",
                  borderRadius: 10,
                  overflow: "hidden",
                  background: "var(--bg-subtle, var(--bg-surface))",
                  cursor: "zoom-in",
                  display: "block",
                  ...(isSingle
                    ? {
                        width: "fit-content",
                        maxWidth: "min(360px, 100%)",
                        maxHeight: 260,
                      }
                    : isStrip
                      ? {
                          width: 168,
                          height: 136,
                          maxWidth: "100%",
                        }
                      : isGrid
                        ? {
                            width: "100%",
                            height: 112,
                          }
                        : {
                            width: 76,
                            height: 76,
                            maxWidth: "100%",
                          }),
                  boxShadow: "var(--shadow-xs)",
                }}
              >
                <img
                  src={url}
                  alt={label}
                  loading="lazy"
                  decoding="async"
                  onError={() =>
                    tryRefreshMediaUrl(art.artifactId, () =>
                      setFailedIds((prev) =>
                        prev[art.artifactId] ? prev : { ...prev, [art.artifactId]: true },
                      ),
                    )
                  }
                  style={
                    isSingle
                      ? {
                          display: "block",
                          width: "auto",
                          height: "auto",
                          maxWidth: "min(360px, 100%)",
                          maxHeight: 260,
                          objectFit: "contain",
                        }
                      : {
                          display: "block",
                          width: "100%",
                          height: "100%",
                          objectFit: "cover",
                        }
                  }
                />
                <span
                  aria-hidden="true"
                  className="nous-gallery-zoom-badge"
                  style={{
                    position: "absolute",
                    right: 6,
                    bottom: 6,
                    width: 22,
                    height: 22,
                    borderRadius: 6,
                    background: "rgba(15, 23, 42, 0.68)",
                    color: "#f8fafc",
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    pointerEvents: "none",
                  }}
                >
                  <Maximize2 size={11} />
                </span>
              </button>
            );
          })}
        </div>
      )}

      {videos.length > 0 && (
        <div
          data-testid="artifact-video-list"
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: 8,
            justifyContent,
          }}
        >
          {videos.map((art) => {
            const url = resolveStableMediaUrl(art);
            const label = art.filename || art.mime || art.artifactId;
            const sizeText = formatArtifactByteSize(art.byteSize);
            const downloadHref = url ? appendDownloadQueryParam(url, art.filename) : null;
            const playbackSrc = url ? appendVideoFirstFrameFragment(url) : null;
            const failed = Boolean(failedVideoIds[art.artifactId]) || !playbackSrc;
            const lockedAspectRatio = videoAspectRatios[art.artifactId];

            if (failed) {
              return (
                <div
                  key={art.artifactId}
                  data-testid="artifact-video-fallback"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 8,
                    padding: "7px 10px",
                    borderRadius: 10,
                    border: "1px dashed var(--border-hairline)",
                    background: "var(--bg-surface)",
                    color: "var(--text-secondary)",
                    fontSize: 11.5,
                    maxWidth: 440,
                  }}
                >
                  <Film size={13} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div
                      style={{
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        fontWeight: 500,
                      }}
                      title={label}
                    >
                      {label}
                    </div>
                    <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                      当前浏览器不支持直接解码该视频，请下载查看{sizeText ? ` · ${sizeText}` : ""}
                    </div>
                  </div>
                  {downloadHref && (
                    <a
                      href={downloadHref}
                      download={art.filename || art.artifactId}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-testid="artifact-video-download"
                      className="ui-btn ui-btn-xs"
                      style={{ textDecoration: "none", flexShrink: 0 }}
                    >
                      <Download size={11} />
                      <span>下载</span>
                    </a>
                  )}
                </div>
              );
            }

            return (
              <div
                key={art.artifactId}
                data-testid="artifact-video-card"
                style={{
                  width: "100%",
                  maxWidth: 440,
                  borderRadius: 10,
                  overflow: "hidden",
                  border: "1px solid var(--border-hairline)",
                  background: "var(--bg-surface)",
                  boxShadow: "var(--shadow-xs)",
                }}
              >
                <video
                  ref={(el) => {
                    const prev = videoElementsRef.current.get(art.artifactId);
                    if (prev && prev !== el) {
                      releaseArtifactVideoEl(prev);
                    }
                    if (el) {
                      videoElementsRef.current.set(art.artifactId, el);
                    } else {
                      videoElementsRef.current.delete(art.artifactId);
                    }
                  }}
                  controls
                  preload="metadata"
                  playsInline
                  src={playbackSrc}
                  onLoadedMetadata={(e) => {
                    const v = e.currentTarget;
                    if (v.videoWidth > 0 && v.videoHeight > 0) {
                      const ratio = `${v.videoWidth} / ${v.videoHeight}`;
                      setVideoAspectRatios((prev) =>
                        prev[art.artifactId] === ratio ? prev : { ...prev, [art.artifactId]: ratio },
                      );
                    }
                    if (v.currentTime === 0 && Number.isFinite(v.duration) && v.duration > 0) {
                      try {
                        v.currentTime = Math.min(0.05, v.duration * 0.05);
                      } catch {
                        // Ignore seek errors on unbuffered streams
                      }
                    }
                  }}
                  onError={(e) => {
                    const el = e.currentTarget;
                    if (!el.getAttribute("src") || el.error?.code === 1) {
                      return;
                    }
                    tryRefreshMediaUrl(art.artifactId, () =>
                      setFailedVideoIds((prev) =>
                        prev[art.artifactId] ? prev : { ...prev, [art.artifactId]: true },
                      ),
                    );
                  }}
                  style={{
                    width: "100%",
                    maxHeight: 260,
                    display: "block",
                    background: "#090b10",
                    ...(lockedAspectRatio
                      ? { aspectRatio: lockedAspectRatio, objectFit: "contain" as const }
                      : {}),
                  }}
                />
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    padding: "6px 10px",
                    borderTop: "1px solid var(--border-hairline)",
                    fontSize: 11.5,
                    color: "var(--text-secondary)",
                  }}
                >
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1 }}>
                    <Film size={12} style={{ flexShrink: 0, color: "var(--accent-primary)" }} />
                    <span
                      style={{
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        color: "var(--text-primary)",
                        fontWeight: 500,
                      }}
                      title={label}
                    >
                      {label}
                    </span>
                    {sizeText && (
                      <span className="mono" style={{ fontSize: 10.5, color: "var(--text-faint)", flexShrink: 0 }}>
                        {sizeText}
                      </span>
                    )}
                  </div>
                  {downloadHref && (
                    <a
                      href={downloadHref}
                      download={art.filename || art.artifactId}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-testid="artifact-video-download"
                      title={`下载视频：${label}`}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 4,
                        textDecoration: "none",
                        color: "var(--text-muted)",
                        fontSize: 11,
                        flexShrink: 0,
                      }}
                    >
                      <Download size={11.5} />
                      <span>下载</span>
                    </a>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {files.length > 0 && (
        <div
          data-testid="artifact-file-list"
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: 6,
            justifyContent,
          }}
        >
          {files.map((art) => {
            const rawUrl = resolveArtifactDownloadUrl(art, hubUrl);
            const url = rawUrl
              ? appendDownloadQueryParam(rawUrl, art.filename || art.artifactId)
              : null;
            const label = art.filename || art.mime || art.artifactId;
            const sizeText = formatArtifactByteSize(art.byteSize);
            if (url) {
              return (
                <a
                  key={art.artifactId}
                  href={url}
                  download={art.filename || art.artifactId}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid="artifact-file-chip"
                  className="ui-badge"
                  title={`下载附件：${label}${sizeText ? ` (${sizeText})` : ""}`}
                  style={{
                    textDecoration: "none",
                    color: "var(--text-primary)",
                    cursor: "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                    maxWidth: 260,
                  }}
                >
                  <Paperclip size={11} style={{ flexShrink: 0 }} />
                  <span
                    style={{
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {label}
                  </span>
                  {sizeText && (
                    <span className="mono" style={{ fontSize: 10, color: "var(--text-faint)", flexShrink: 0 }}>
                      {sizeText}
                    </span>
                  )}
                  <Download size={10} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                </a>
              );
            }
            return (
              <span
                key={art.artifactId}
                data-testid="artifact-file-chip"
                className="ui-badge"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 5,
                  maxWidth: 260,
                }}
              >
                <Paperclip size={11} style={{ flexShrink: 0 }} />
                <span
                  style={{
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {label}
                </span>
                {sizeText && (
                  <span className="mono" style={{ fontSize: 10, color: "var(--text-faint)", flexShrink: 0 }}>
                    {sizeText}
                  </span>
                )}
              </span>
            );
          })}
        </div>
      )}

      {lightboxModal}
    </div>
  );
}

export const ArtifactGallery = memo(ArtifactGalleryInner);

function lightboxIconBtnStyle(disabled: boolean): React.CSSProperties {
  return {
    height: 30,
    minWidth: 30,
    padding: "0 7px",
    borderRadius: 7,
    border: "1px solid rgba(255,255,255,0.16)",
    background: "rgba(255,255,255,0.08)",
    color: disabled ? "rgba(255,255,255,0.35)" : "#f8fafc",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    cursor: disabled ? "not-allowed" : "pointer",
  };
}

const lightboxNavBtnStyle: React.CSSProperties = {
  position: "absolute",
  top: "50%",
  transform: "translateY(-50%)",
  width: 38,
  height: 38,
  borderRadius: 999,
  border: "1px solid rgba(255,255,255,0.2)",
  background: "rgba(15, 23, 42, 0.72)",
  color: "#f8fafc",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  cursor: "pointer",
  zIndex: 2,
};
