import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type TouchEvent as ReactTouchEvent,
} from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Download,
  Eye,
  Grid2x2,
  Loader2,
  Maximize2,
  Moon,
  MoreHorizontal,
  RotateCcw,
  Shapes,
  Sun,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import "../styles/stage-composer-craft3.css";
import {
  normalizeSvgSource,
  sanitizeSvgMarkup,
  type SanitizedSvgSuccess,
  type SvgBackdropMode,
} from "../lib/svg-renderer.js";
import { copyTextToClipboard } from "../lib/platform.js";

export interface SvgDiagramCardProps {
  source: string;
  streaming?: boolean;
  streamingIncomplete?: boolean;
  theme?: "light" | "dark";
}

const INLINE_MIN_ZOOM = 0.5;
const INLINE_MAX_ZOOM = 2.5;
const INLINE_ZOOM_STEP = 0.25;

const LIGHTBOX_MIN_ZOOM = 0.25;
const LIGHTBOX_MAX_ZOOM = 4.0;
const LIGHTBOX_ZOOM_STEP = 0.25;

function readDocumentTheme(): "light" | "dark" {
  if (typeof document === "undefined") return "light";
  return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function triggerSvgFileDownload(svg: string, fileStem = "diagram"): void {
  if (typeof document === "undefined" || typeof URL === "undefined") return;
  try {
    const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = `${fileStem}.svg`;
    link.style.display = "none";
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);
    toast.success(`已下载 ${fileStem}.svg`);
  } catch {
    toast.error("下载 SVG 失败");
  }
}

function BackdropSelector({
  backdrop,
  onChange,
  testIdPrefix,
}: {
  backdrop: SvgBackdropMode;
  onChange: (next: SvgBackdropMode) => void;
  testIdPrefix: string;
}) {
  return (
    <div className="nous-svg-backdrop-group" role="group" aria-label="背景切换">
      <button
        type="button"
        className="nous-svg-bg-btn"
        data-active={backdrop === "auto" ? "true" : "false"}
        data-testid={`${testIdPrefix}-bg-auto`}
        title="自动背景（跟随主题）"
        onClick={() => onChange("auto")}
      >
        <span>自动</span>
      </button>
      <button
        type="button"
        className="nous-svg-bg-btn"
        data-active={backdrop === "checkerboard" ? "true" : "false"}
        data-testid={`${testIdPrefix}-bg-checkerboard`}
        title="透明棋盘格背景"
        aria-label="透明棋盘格背景"
        onClick={() => onChange("checkerboard")}
      >
        <Grid2x2 size={11} />
      </button>
      <button
        type="button"
        className="nous-svg-bg-btn"
        data-active={backdrop === "light" ? "true" : "false"}
        data-testid={`${testIdPrefix}-bg-light`}
        title="浅色背景"
        aria-label="浅色背景"
        onClick={() => onChange("light")}
      >
        <Sun size={11} />
      </button>
      <button
        type="button"
        className="nous-svg-bg-btn"
        data-active={backdrop === "dark" ? "true" : "false"}
        data-testid={`${testIdPrefix}-bg-dark`}
        title="深色背景"
        aria-label="深色背景"
        onClick={() => onChange("dark")}
      >
        <Moon size={11} />
      </button>
    </div>
  );
}

interface SvgLightboxProps {
  blobUrl: string;
  sanitized: SanitizedSvgSuccess;
  source: string;
  theme: "light" | "dark";
  backdrop: SvgBackdropMode;
  onBackdropChange: (next: SvgBackdropMode) => void;
  onClose: () => void;
}

function SvgDiagramLightboxModal({
  blobUrl,
  sanitized,
  source,
  theme,
  backdrop,
  onBackdropChange,
  onClose,
}: SvgLightboxProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [viewMode, setViewMode] = useState<"preview" | "source">("preview");
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(
    sanitized.width && sanitized.height ? { width: sanitized.width, height: sanitized.height } : null,
  );
  const [zoom, setZoom] = useState<number>(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [copied, setCopied] = useState(false);

  const dragStartRef = useRef<{ pointerId: number; x: number; y: number; originX: number; originY: number } | null>(
    null,
  );
  const pinchStartRef = useRef<{ distance: number; zoom: number } | null>(null);
  const touchPanRef = useRef<{ x: number; y: number; originX: number; originY: number } | null>(null);

  const computeFitZoom = useCallback((): number => {
    const el = stageRef.current;
    if (!el || !naturalSize || naturalSize.width <= 0 || naturalSize.height <= 0) return 1;
    const availW = Math.max(240, el.clientWidth - 56);
    const availH = Math.max(200, el.clientHeight - 56);
    const scaleX = availW / naturalSize.width;
    const scaleY = availH / naturalSize.height;
    return clamp(Math.round(Math.min(scaleX, scaleY, 2.0) * 100) / 100, LIGHTBOX_MIN_ZOOM, LIGHTBOX_MAX_ZOOM);
  }, [naturalSize]);

  const applyFit = useCallback(() => {
    setZoom(computeFitZoom());
    setPan({ x: 0, y: 0 });
  }, [computeFitZoom]);

  const applyOneToOne = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  useEffect(() => {
    if (viewMode !== "preview") return;
    const id = window.requestAnimationFrame(() => {
      setZoom(computeFitZoom());
      setPan({ x: 0, y: 0 });
    });
    return () => window.cancelAnimationFrame(id);
  }, [computeFitZoom, viewMode]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (
        viewMode === "preview" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        (e.key === "+" || e.key === "=")
      ) {
        e.preventDefault();
        setZoom((z) => clamp(Math.round((z + LIGHTBOX_ZOOM_STEP) * 100) / 100, LIGHTBOX_MIN_ZOOM, LIGHTBOX_MAX_ZOOM));
      } else if (
        viewMode === "preview" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        e.key === "-"
      ) {
        e.preventDefault();
        setZoom((z) => clamp(Math.round((z - LIGHTBOX_ZOOM_STEP) * 100) / 100, LIGHTBOX_MIN_ZOOM, LIGHTBOX_MAX_ZOOM));
      } else if (
        viewMode === "preview" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        e.key === "0"
      ) {
        e.preventDefault();
        applyFit();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [applyFit, onClose, viewMode]);

  useEffect(() => {
    if (viewMode !== "preview") return;
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      setZoom((prev) => clamp(Math.round(prev * factor * 100) / 100, LIGHTBOX_MIN_ZOOM, LIGHTBOX_MAX_ZOOM));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [viewMode]);

  const handlePointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.pointerType === "touch" || e.button !== 0) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      dragStartRef.current = {
        pointerId: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        originX: pan.x,
        originY: pan.y,
      };
      setDragging(true);
    },
    [pan.x, pan.y],
  );

  const handlePointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const start = dragStartRef.current;
    if (!start || start.pointerId !== e.pointerId) return;
    setPan({
      x: start.originX + (e.clientX - start.x),
      y: start.originY + (e.clientY - start.y),
    });
  }, []);

  const handlePointerUp = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const start = dragStartRef.current;
    if (!start || start.pointerId !== e.pointerId) return;
    dragStartRef.current = null;
    setDragging(false);
  }, []);

  const handleTouchStart = useCallback(
    (e: ReactTouchEvent<HTMLDivElement>) => {
      if (e.touches.length === 2) {
        const t0 = e.touches[0]!;
        const t1 = e.touches[1]!;
        const dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
        pinchStartRef.current = { distance: Math.max(dist, 1), zoom };
        touchPanRef.current = null;
      } else if (e.touches.length === 1) {
        const t = e.touches[0]!;
        touchPanRef.current = { x: t.clientX, y: t.clientY, originX: pan.x, originY: pan.y };
        pinchStartRef.current = null;
      }
    },
    [pan.x, pan.y, zoom],
  );

  const handleTouchMove = useCallback((e: ReactTouchEvent<HTMLDivElement>) => {
    if (e.touches.length === 2 && pinchStartRef.current) {
      e.preventDefault();
      const t0 = e.touches[0]!;
      const t1 = e.touches[1]!;
      const dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
      const ratio = dist / pinchStartRef.current.distance;
      setZoom(clamp(Math.round(pinchStartRef.current.zoom * ratio * 100) / 100, LIGHTBOX_MIN_ZOOM, LIGHTBOX_MAX_ZOOM));
    } else if (e.touches.length === 1 && touchPanRef.current) {
      const t = e.touches[0]!;
      setPan({
        x: touchPanRef.current.originX + (t.clientX - touchPanRef.current.x),
        y: touchPanRef.current.originY + (t.clientY - touchPanRef.current.y),
      });
    }
  }, []);

  const handleTouchEnd = useCallback(() => {
    pinchStartRef.current = null;
    touchPanRef.current = null;
  }, []);

  const handleCopy = useCallback(async () => {
    const ok = await copyTextToClipboard(source);
    if (ok) {
      setCopied(true);
      toast.success("已复制 SVG 源码");
      window.setTimeout(() => setCopied(false), 1600);
    } else {
      toast.error("复制失败");
    }
  }, [source]);

  const scaledW = naturalSize ? Math.round(naturalSize.width * zoom) : undefined;
  const scaledH = naturalSize ? Math.round(naturalSize.height * zoom) : undefined;

  return createPortal(
    <div
      className="nous-mermaid-lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      data-state="open"
      aria-label="SVG 矢量图全屏预览"
      data-testid="svg-lightbox"
      data-theme={theme}
      data-allow-pinch-zoom="true"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="nous-mermaid-lightbox-shell" onClick={(e) => e.stopPropagation()}>
        <div className="nous-mermaid-lightbox-header">
          <div className="nous-mermaid-lightbox-title">
            <Shapes size={14} className="nous-mermaid-icon" />
            <span>SVG · 矢量图</span>
          </div>

          <div className="nous-mermaid-lightbox-controls">
            <div className="nous-mermaid-segmented" role="tablist" aria-label="视图切换">
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "preview"}
                className="nous-mermaid-seg-btn"
                data-active={viewMode === "preview" ? "true" : "false"}
                data-testid="svg-lightbox-tab-preview"
                onClick={() => setViewMode("preview")}
              >
                <Eye size={12} />
                <span>预览</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "source"}
                className="nous-mermaid-seg-btn"
                data-active={viewMode === "source" ? "true" : "false"}
                data-testid="svg-lightbox-tab-source"
                onClick={() => setViewMode("source")}
              >
                <Code2 size={12} />
                <span>源码</span>
              </button>
            </div>

            {viewMode === "preview" && (
              <>
                <BackdropSelector
                  backdrop={backdrop}
                  onChange={onBackdropChange}
                  testIdPrefix="svg-lightbox"
                />

                <div className="nous-mermaid-zoom-group" aria-label="缩放控制">
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs nous-mermaid-action-btn"
                    data-testid="svg-lightbox-zoom-out"
                    title="缩小 (-)"
                    disabled={zoom <= LIGHTBOX_MIN_ZOOM}
                    onClick={() =>
                      setZoom((z) =>
                        clamp(Math.round((z - LIGHTBOX_ZOOM_STEP) * 100) / 100, LIGHTBOX_MIN_ZOOM, LIGHTBOX_MAX_ZOOM),
                      )
                    }
                  >
                    <ZoomOut size={13} />
                  </button>
                  <span className="nous-mermaid-zoom-pct mono" data-testid="svg-lightbox-zoom-pct">
                    {Math.round(zoom * 100)}%
                  </span>
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs nous-mermaid-action-btn"
                    data-testid="svg-lightbox-zoom-in"
                    title="放大 (+)"
                    disabled={zoom >= LIGHTBOX_MAX_ZOOM}
                    onClick={() =>
                      setZoom((z) =>
                        clamp(Math.round((z + LIGHTBOX_ZOOM_STEP) * 100) / 100, LIGHTBOX_MIN_ZOOM, LIGHTBOX_MAX_ZOOM),
                      )
                    }
                  >
                    <ZoomIn size={13} />
                  </button>
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs nous-mermaid-action-btn"
                    data-testid="svg-lightbox-fit"
                    title="适应窗口 (0)"
                    onClick={applyFit}
                  >
                    <span>适应</span>
                  </button>
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs nous-mermaid-action-btn"
                    data-testid="svg-lightbox-reset"
                    title="原始比例 1:1"
                    onClick={applyOneToOne}
                  >
                    <RotateCcw size={12} />
                    <span>1:1</span>
                  </button>
                </div>
              </>
            )}

            <div className="nous-mermaid-btn-group">
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs nous-mermaid-action-btn"
                data-testid="svg-lightbox-copy"
                onClick={() => void handleCopy()}
                title="复制 SVG 源码"
              >
                {copied ? <Check size={13} /> : <Copy size={13} />}
                <span className="nous-mermaid-btn-label">{copied ? "已复制" : "复制"}</span>
              </button>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs nous-mermaid-action-btn"
                data-testid="svg-lightbox-download"
                onClick={() => triggerSvgFileDownload(sanitized.svg, "nous-vector")}
                title="下载 .svg"
              >
                <Download size={13} />
                <span className="nous-mermaid-btn-label">SVG</span>
              </button>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs nous-mermaid-action-btn"
                data-testid="svg-lightbox-close"
                onClick={onClose}
                title="关闭 (Esc)"
                aria-label="关闭全屏预览"
              >
                <X size={15} />
              </button>
            </div>
          </div>
        </div>

        {viewMode === "preview" ? (
          <div
            ref={stageRef}
            className="nous-mermaid-lightbox-stage nous-svg-backdrop-surface"
            data-svg-backdrop={backdrop}
            data-dragging={dragging ? "true" : "false"}
            data-allow-pinch-zoom="true"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            onTouchStart={handleTouchStart}
            onTouchMove={handleTouchMove}
            onTouchEnd={handleTouchEnd}
            onDoubleClick={() => {
              if (Math.abs(zoom - 1) < 0.08) setZoom(1.75);
              else applyFit();
            }}
          >
            <div
              className="nous-mermaid-lightbox-canvas"
              style={{
                transform: `translate3d(${pan.x}px, ${pan.y}px, 0)`,
                width: scaledW ? `${scaledW}px` : undefined,
                height: scaledH ? `${scaledH}px` : undefined,
              }}
            >
              <img
                src={blobUrl}
                alt="SVG 矢量图"
                draggable={false}
                className="nous-svg-lightbox-img"
                onLoad={(e) => {
                  if (!naturalSize && e.currentTarget.naturalWidth > 0 && e.currentTarget.naturalHeight > 0) {
                    setNaturalSize({
                      width: e.currentTarget.naturalWidth,
                      height: e.currentTarget.naturalHeight,
                    });
                  }
                }}
              />
            </div>
          </div>
        ) : (
          <div className="nous-mermaid-lightbox-source-wrap">
            <pre className="nous-mermaid-source-pre">
              <code>{source}</code>
            </pre>
          </div>
        )}

        <div className="nous-mermaid-lightbox-hint">
          {viewMode === "preview"
            ? "滚轮 / 双指缩放 · 拖拽平移 · 顶部切换背景 · Esc 关闭"
            : "SVG 源码视图 · Esc 关闭"}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * Sandboxed inline SVG diagram card rendered strictly via Blob URL inside `<img>`
 * (zero script execution, zero CSS/`#id` leakage into host DOM, 100% Tauri strict CSP compliant).
 */
function SvgDiagramCardInner({
  source,
  streaming = false,
  streamingIncomplete = false,
  theme,
}: SvgDiagramCardProps) {
  const normalizedSource = useMemo(() => normalizeSvgSource(source), [source]);
  const [observedTheme, setObservedTheme] = useState<"light" | "dark">(readDocumentTheme);

  useEffect(() => {
    if (theme || typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const obs = new MutationObserver(() => setObservedTheme(readDocumentTheme()));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => obs.disconnect();
  }, [theme]);

  const effectiveTheme = theme ?? observedTheme;

  const sanitized = useMemo(() => {
    if (streamingIncomplete) return null;
    return sanitizeSvgMarkup(normalizedSource);
  }, [normalizedSource, streamingIncomplete]);

  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [imgLoadFailed, setImgLoadFailed] = useState(false);
  const [viewMode, setViewMode] = useState<"preview" | "source">("preview");
  const [backdrop, setBackdrop] = useState<SvgBackdropMode>("auto");
  const [inlineZoomMode, setInlineZoomMode] = useState<"fit" | "custom">("fit");
  const [inlineZoom, setInlineZoom] = useState<number>(1);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const overflowRef = useRef<HTMLDivElement | null>(null);
  const [copied, setCopied] = useState(false);
  const [errorExpanded, setErrorExpanded] = useState(false);

  useEffect(() => {
    if (!overflowOpen || typeof document === "undefined") return;
    const onDocClick = (e: MouseEvent) => {
      if (overflowRef.current && !overflowRef.current.contains(e.target as Node)) {
        setOverflowOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [overflowOpen]);

  const sanitizedSvgText = sanitized?.ok ? sanitized.svg : null;

  useEffect(() => {
    setImgLoadFailed(false);
    if (!sanitizedSvgText || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
      setBlobUrl(null);
      return undefined;
    }
    const blob = new Blob([sanitizedSvgText], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    setBlobUrl(url);
    return () => {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore already-revoked object URLs
      }
    };
  }, [sanitizedSvgText]);

  const handleCopy = useCallback(async () => {
    const ok = await copyTextToClipboard(normalizedSource);
    if (ok) {
      setCopied(true);
      toast.success("已复制 SVG 源码");
      window.setTimeout(() => setCopied(false), 1600);
    } else {
      toast.error("复制失败，请手动选中复制");
    }
  }, [normalizedSource]);

  const isStreamingPlaceholder = streamingIncomplete || (streaming && (!sanitized || !sanitized.ok));
  const errorMessage =
    !isStreamingPlaceholder && sanitized && !sanitized.ok
      ? sanitized.error
      : imgLoadFailed
        ? "浏览器无法解码此 SVG 图像，已自动降级为源码"
        : null;
  const hasFinalError = !isStreamingPlaceholder && Boolean(errorMessage);
  const readyResult = !isStreamingPlaceholder && !hasFinalError && sanitized?.ok ? sanitized : null;

  const naturalWidth = readyResult?.width ?? null;
  const inlineImgStyle =
    inlineZoomMode === "custom" && naturalWidth
      ? { width: `${Math.round(naturalWidth * inlineZoom)}px`, maxWidth: "none" as const }
      : naturalWidth
        ? { width: `min(100%, ${naturalWidth}px)` }
        : { maxWidth: "100%" };

  return (
    <div
      className="nous-mermaid-card nous-svg-card"
      data-testid="svg-diagram-card"
      data-svg-theme={effectiveTheme}
      data-svg-backdrop={backdrop}
      data-svg-state={isStreamingPlaceholder ? "streaming" : hasFinalError ? "error" : "ready"}
    >
      <div className="nous-mermaid-header">
        <div className="nous-mermaid-header-left">
          <Shapes size={13} className="nous-mermaid-icon" />
          <span className="nous-mermaid-badge" data-testid="svg-diagram-badge">
            <span className="nous-mermaid-badge-full">SVG · 矢量图</span>
            <span className="nous-mermaid-badge-short">SVG</span>
          </span>
          {isStreamingPlaceholder && (
            <span className="nous-mermaid-streaming-pill" data-testid="svg-streaming-pill">
              <Loader2 size={11} className="nous-spin" />
              <span>SVG 生成中…</span>
            </span>
          )}
        </div>

        <div className="nous-mermaid-header-actions">
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs nous-mermaid-action-btn"
            data-testid="svg-btn-copy"
            onClick={() => void handleCopy()}
            title="复制 SVG 源码"
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
            <span className="nous-mermaid-btn-label">{copied ? "已复制" : "复制"}</span>
          </button>

          {readyResult && (
            <>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs nous-mermaid-action-btn"
                data-testid="svg-btn-fullscreen"
                onClick={() => setLightboxOpen(true)}
                title="全屏查看与缩放"
              >
                <Maximize2 size={12} />
                <span className="nous-mermaid-btn-label">全屏</span>
              </button>

              <div ref={overflowRef} className="nous-diagram-overflow-wrap">
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs nous-mermaid-action-btn"
                  data-testid="svg-overflow-btn"
                  aria-haspopup="menu"
                  aria-expanded={overflowOpen}
                  aria-label="更多 SVG 操作"
                  title="视图、背景、缩放与下载"
                  onClick={() => setOverflowOpen((v) => !v)}
                >
                  <MoreHorizontal size={13} />
                </button>
                <div
                  className="nous-diagram-overflow-menu"
                  data-testid="svg-overflow-menu"
                  hidden={!overflowOpen}
                  style={{ display: overflowOpen ? "flex" : "none" }}
                >
                  <div className="nous-diagram-overflow-section-label">视图</div>
                  <div className="nous-mermaid-segmented" role="tablist" aria-label="SVG 预览与源码切换">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={viewMode === "preview"}
                      className="nous-mermaid-seg-btn"
                      data-active={viewMode === "preview" ? "true" : "false"}
                      data-testid="svg-tab-preview"
                      onClick={() => {
                        setViewMode("preview");
                        setOverflowOpen(false);
                      }}
                    >
                      <span>预览</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={viewMode === "source"}
                      className="nous-mermaid-seg-btn"
                      data-active={viewMode === "source" ? "true" : "false"}
                      data-testid="svg-tab-source"
                      onClick={() => {
                        setViewMode("source");
                        setOverflowOpen(false);
                      }}
                    >
                      <span>源码</span>
                    </button>
                  </div>

                  {viewMode === "preview" && (
                    <>
                      <div className="nous-diagram-overflow-section-label">画布背景</div>
                      <BackdropSelector
                        backdrop={backdrop}
                        onChange={setBackdrop}
                        testIdPrefix="svg"
                      />

                      <div className="nous-diagram-overflow-section-label">缩放</div>
                      <div className="nous-mermaid-inline-zoom" aria-label="缩放">
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs nous-mermaid-action-btn"
                          data-testid="svg-inline-zoom-out"
                          title="缩小"
                          disabled={inlineZoomMode === "custom" && inlineZoom <= INLINE_MIN_ZOOM}
                          onClick={() => {
                            const base = inlineZoomMode === "fit" ? 1 : inlineZoom;
                            setInlineZoomMode("custom");
                            setInlineZoom(clamp(Math.round((base - INLINE_ZOOM_STEP) * 100) / 100, INLINE_MIN_ZOOM, INLINE_MAX_ZOOM));
                          }}
                        >
                          <ZoomOut size={12} />
                        </button>
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs nous-mermaid-zoom-fit-btn"
                          data-testid="svg-inline-zoom-fit"
                          title="适应宽度"
                          onClick={() => {
                            setInlineZoomMode("fit");
                            setInlineZoom(1);
                          }}
                        >
                          {inlineZoomMode === "fit" ? "适应" : `${Math.round(inlineZoom * 100)}%`}
                        </button>
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs nous-mermaid-action-btn"
                          data-testid="svg-inline-zoom-in"
                          title="放大"
                          disabled={inlineZoomMode === "custom" && inlineZoom >= INLINE_MAX_ZOOM}
                          onClick={() => {
                            const base = inlineZoomMode === "fit" ? 1 : inlineZoom;
                            setInlineZoomMode("custom");
                            setInlineZoom(clamp(Math.round((base + INLINE_ZOOM_STEP) * 100) / 100, INLINE_MIN_ZOOM, INLINE_MAX_ZOOM));
                          }}
                        >
                          <ZoomIn size={12} />
                        </button>
                      </div>
                    </>
                  )}

                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    data-testid="svg-btn-download"
                    style={{ justifyContent: "flex-start" }}
                    onClick={() => {
                      triggerSvgFileDownload(readyResult.svg, "nous-vector");
                      setOverflowOpen(false);
                    }}
                    title="下载 .svg"
                  >
                    <Download size={12} />
                    <span>下载 SVG</span>
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      {isStreamingPlaceholder ? (
        <div className="nous-mermaid-streaming-body" data-testid="svg-streaming-state">
          <pre className="nous-mermaid-source-pre">
            <code>{normalizedSource || "…"}</code>
          </pre>
        </div>
      ) : hasFinalError ? (
        <div className="nous-mermaid-error-body" data-testid="svg-error-fallback">
          <div className="nous-mermaid-warning-bar">
            <button
              type="button"
              className="nous-mermaid-warning-toggle"
              data-testid="svg-error-toggle"
              onClick={() => setErrorExpanded((v) => !v)}
            >
              <AlertTriangle size={13} className="nous-mermaid-warning-icon" />
              <span>SVG 暂无法渲染，已自动降级为源码</span>
              {errorExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            </button>
            {errorExpanded && errorMessage && (
              <pre className="nous-mermaid-error-details" data-testid="svg-error-details">
                {errorMessage}
              </pre>
            )}
          </div>
          <pre className="nous-mermaid-source-pre">
            <code>{normalizedSource}</code>
          </pre>
        </div>
      ) : viewMode === "source" ? (
        <div className="nous-mermaid-source-wrap" data-testid="svg-source-view">
          <pre className="nous-mermaid-source-pre">
            <code>{normalizedSource}</code>
          </pre>
        </div>
      ) : readyResult ? (
        <div
          className="nous-mermaid-stage nous-svg-backdrop-surface"
          data-testid="svg-preview-stage"
          data-svg-backdrop={backdrop}
          data-zoom-mode={inlineZoomMode}
          onClick={() => {
            if (blobUrl) setLightboxOpen(true);
          }}
          title="点击全屏查看并缩放"
        >
          {blobUrl ? (
            <img
              src={blobUrl}
              alt="SVG 矢量图"
              className="nous-svg-preview-img"
              data-testid="svg-preview-img"
              style={inlineImgStyle}
              onError={() => setImgLoadFailed(true)}
            />
          ) : (
            <div className="nous-mermaid-loading">
              <Loader2 size={14} className="nous-spin" />
              <span>正在准备 SVG 预览…</span>
            </div>
          )}
        </div>
      ) : null}

      {lightboxOpen && readyResult && blobUrl && typeof document !== "undefined" && (
        <SvgDiagramLightboxModal
          blobUrl={blobUrl}
          sanitized={readyResult}
          source={normalizedSource}
          theme={effectiveTheme}
          backdrop={backdrop}
          onBackdropChange={setBackdrop}
          onClose={() => setLightboxOpen(false)}
        />
      )}
    </div>
  );
}

export const SvgDiagramCard = memo(SvgDiagramCardInner);
