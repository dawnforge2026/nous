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
  GitBranch,
  Loader2,
  Maximize2,
  MoreHorizontal,
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import "../styles/stage-composer-craft3.css";
import {
  detectMermaidDiagramType,
  getCachedMermaidSvg,
  normalizeMermaidSource,
  renderMermaidDiagram,
  type MermaidThemeMode,
  type RenderedMermaidDiagram,
} from "../lib/mermaid-renderer.js";
import { copyTextToClipboard } from "../lib/platform.js";

export interface MermaidDiagramCardProps {
  source: string;
  streaming?: boolean;
  /** True when this specific Mermaid block is still unclosed while streaming. */
  streamingIncomplete?: boolean;
  theme?: MermaidThemeMode;
}

const INLINE_MIN_ZOOM = 0.5;
const INLINE_MAX_ZOOM = 2.5;
const INLINE_ZOOM_STEP = 0.25;

const LIGHTBOX_MIN_ZOOM = 0.25;
const LIGHTBOX_MAX_ZOOM = 4.0;
const LIGHTBOX_ZOOM_STEP = 0.25;

function readDocumentTheme(): MermaidThemeMode {
  if (typeof document === "undefined") return "light";
  return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function triggerSvgDownload(svg: string, fileStem: string): void {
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

interface LightboxModalProps {
  diagram: RenderedMermaidDiagram;
  source: string;
  titleLabel: string;
  fileStem: string;
  theme: MermaidThemeMode;
  onClose: () => void;
}

function MermaidDiagramLightboxModal({
  diagram,
  source,
  titleLabel,
  fileStem,
  theme,
  onClose,
}: LightboxModalProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [viewMode, setViewMode] = useState<"diagram" | "source">("diagram");
  const [zoom, setZoom] = useState<number>(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [copied, setCopied] = useState(false);

  const dragStartRef = useRef<{ pointerId: number; x: number; y: number; originX: number; originY: number } | null>(
    null,
  );
  const pinchStartRef = useRef<{ distance: number; zoom: number } | null>(null);

  const computeFitZoom = useCallback((): number => {
    const el = stageRef.current;
    if (!el || !diagram.width || !diagram.height) return 1;
    const availW = Math.max(240, el.clientWidth - 48);
    const availH = Math.max(200, el.clientHeight - 48);
    const scaleX = availW / diagram.width;
    const scaleY = availH / diagram.height;
    return clamp(Math.round(Math.min(scaleX, scaleY, 2.0) * 100) / 100, LIGHTBOX_MIN_ZOOM, LIGHTBOX_MAX_ZOOM);
  }, [diagram.width, diagram.height]);

  const applyFit = useCallback(() => {
    setZoom(computeFitZoom());
    setPan({ x: 0, y: 0 });
  }, [computeFitZoom]);

  const applyOneToOne = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  useEffect(() => {
    if (viewMode !== "diagram") return;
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
        viewMode === "diagram" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        (e.key === "+" || e.key === "=")
      ) {
        e.preventDefault();
        setZoom((z) => clamp(Math.round((z + LIGHTBOX_ZOOM_STEP) * 100) / 100, LIGHTBOX_MIN_ZOOM, LIGHTBOX_MAX_ZOOM));
      } else if (
        viewMode === "diagram" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        e.key === "-"
      ) {
        e.preventDefault();
        setZoom((z) => clamp(Math.round((z - LIGHTBOX_ZOOM_STEP) * 100) / 100, LIGHTBOX_MIN_ZOOM, LIGHTBOX_MAX_ZOOM));
      } else if (
        viewMode === "diagram" &&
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
    if (viewMode !== "diagram") return;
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
      if (e.pointerType === "touch") return;
      if (e.button !== 0) return;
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

  const touchPanRef = useRef<{ x: number; y: number; originX: number; originY: number } | null>(null);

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

  const handleCopySource = useCallback(async () => {
    const ok = await copyTextToClipboard(source);
    if (ok) {
      setCopied(true);
      toast.success("已复制 Mermaid 源码");
      window.setTimeout(() => setCopied(false), 1600);
    } else {
      toast.error("复制失败");
    }
  }, [source]);

  const scaledWidth = diagram.width ? Math.round(diagram.width * zoom) : undefined;
  const scaledHeight = diagram.height ? Math.round(diagram.height * zoom) : undefined;

  return createPortal(
    <div
      className="nous-mermaid-lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      data-state="open"
      aria-label={`${titleLabel} 全屏预览`}
      data-testid="mermaid-lightbox"
      data-theme={theme}
      data-allow-pinch-zoom="true"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="nous-mermaid-lightbox-shell" onClick={(e) => e.stopPropagation()}>
        <div className="nous-mermaid-lightbox-header">
          <div className="nous-mermaid-lightbox-title">
            <GitBranch size={14} className="nous-mermaid-icon" />
            <span>{titleLabel}</span>
          </div>

          <div className="nous-mermaid-lightbox-controls">
            <div className="nous-mermaid-segmented" role="tablist" aria-label="视图切换">
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "diagram"}
                className="nous-mermaid-seg-btn"
                data-active={viewMode === "diagram" ? "true" : "false"}
                data-testid="mermaid-lightbox-tab-diagram"
                onClick={() => setViewMode("diagram")}
              >
                <Eye size={12} />
                <span>图表</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "source"}
                className="nous-mermaid-seg-btn"
                data-active={viewMode === "source" ? "true" : "false"}
                data-testid="mermaid-lightbox-tab-source"
                onClick={() => setViewMode("source")}
              >
                <Code2 size={12} />
                <span>源码</span>
              </button>
            </div>

            {viewMode === "diagram" && (
              <div className="nous-mermaid-zoom-group" aria-label="缩放控制">
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs nous-mermaid-action-btn"
                  data-testid="mermaid-lightbox-zoom-out"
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
                <span className="nous-mermaid-zoom-pct mono" data-testid="mermaid-lightbox-zoom-pct">
                  {Math.round(zoom * 100)}%
                </span>
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs nous-mermaid-action-btn"
                  data-testid="mermaid-lightbox-zoom-in"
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
                  data-testid="mermaid-lightbox-fit"
                  title="适应窗口 (0)"
                  onClick={applyFit}
                >
                  <span>适应</span>
                </button>
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs nous-mermaid-action-btn"
                  data-testid="mermaid-lightbox-reset"
                  title="原始比例 1:1"
                  onClick={applyOneToOne}
                >
                  <RotateCcw size={12} />
                  <span>1:1</span>
                </button>
              </div>
            )}

            <div className="nous-mermaid-btn-group">
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs nous-mermaid-action-btn"
                data-testid="mermaid-lightbox-copy"
                onClick={() => void handleCopySource()}
                title="复制 Mermaid 源码"
              >
                {copied ? <Check size={13} /> : <Copy size={13} />}
                <span className="nous-mermaid-btn-label">{copied ? "已复制" : "复制"}</span>
              </button>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs nous-mermaid-action-btn"
                data-testid="mermaid-lightbox-download"
                onClick={() => triggerSvgDownload(diagram.svg, fileStem)}
                title="下载 SVG"
              >
                <Download size={13} />
                <span className="nous-mermaid-btn-label">SVG</span>
              </button>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs nous-mermaid-action-btn"
                data-testid="mermaid-lightbox-close"
                onClick={onClose}
                title="关闭 (Esc)"
                aria-label="关闭全屏预览"
              >
                <X size={15} />
              </button>
            </div>
          </div>
        </div>

        {viewMode === "diagram" ? (
          <div
            ref={stageRef}
            className="nous-mermaid-lightbox-stage"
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
              if (Math.abs(zoom - 1) < 0.08) {
                setZoom(1.75);
              } else {
                applyFit();
              }
            }}
          >
            <div
              className="nous-mermaid-lightbox-canvas"
              style={{
                transform: `translate3d(${pan.x}px, ${pan.y}px, 0)`,
                width: scaledWidth ? `${scaledWidth}px` : undefined,
                height: scaledHeight ? `${scaledHeight}px` : undefined,
              }}
              dangerouslySetInnerHTML={{ __html: diagram.svg }}
            />
          </div>
        ) : (
          <div className="nous-mermaid-lightbox-source-wrap">
            <pre className="nous-mermaid-source-pre">
              <code>{source}</code>
            </pre>
          </div>
        )}

        <div className="nous-mermaid-lightbox-hint">
          {viewMode === "diagram"
            ? "滚轮 / 双指缩放 · 拖拽平移 · 双击切换比例 · Esc 关闭"
            : "Mermaid 源码视图 · Esc 关闭"}
        </div>
      </div>
    </div>,
    document.body,
  );
}

function MermaidDiagramCardInner({
  source,
  streaming = false,
  streamingIncomplete = false,
  theme,
}: MermaidDiagramCardProps) {
  const normalizedSource = useMemo(() => normalizeMermaidSource(source), [source]);
  const typeInfo = useMemo(() => detectMermaidDiagramType(normalizedSource), [normalizedSource]);
  const [observedTheme, setObservedTheme] = useState<MermaidThemeMode>(readDocumentTheme);

  useEffect(() => {
    if (theme || typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const obs = new MutationObserver(() => setObservedTheme(readDocumentTheme()));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => obs.disconnect();
  }, [theme]);

  const effectiveTheme: MermaidThemeMode = theme ?? observedTheme;
  const initialCached = getCachedMermaidSvg(normalizedSource, effectiveTheme);

  const [rendered, setRendered] = useState<RenderedMermaidDiagram | null>(initialCached);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [rendering, setRendering] = useState<boolean>(!streamingIncomplete && !initialCached);
  const [viewMode, setViewMode] = useState<"diagram" | "source">("diagram");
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

  useEffect(() => {
    if (streamingIncomplete) {
      setRendering(false);
      setRenderError(null);
      return;
    }

    const hit = getCachedMermaidSvg(normalizedSource, effectiveTheme);
    if (hit) {
      setRendered(hit);
      setRenderError(null);
      setRendering(false);
      return;
    }

    let cancelled = false;
    setRendering(true);
    setRenderError(null);

    void renderMermaidDiagram(normalizedSource, effectiveTheme)
      .then((diagram) => {
        if (cancelled) return;
        setRendered(diagram);
        setRenderError(null);
        setRendering(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setRendering(false);
        if (streaming) {
          // Never flash red errors while the turn is still streaming
          setRenderError(null);
          return;
        }
        const message = err instanceof Error ? err.message : "Mermaid 语法暂无法渲染";
        setRenderError(message);
      });

    return () => {
      cancelled = true;
    };
  }, [normalizedSource, effectiveTheme, streaming, streamingIncomplete]);

  const handleCopy = useCallback(async () => {
    const ok = await copyTextToClipboard(normalizedSource);
    if (ok) {
      setCopied(true);
      toast.success("已复制 Mermaid 源码");
      window.setTimeout(() => setCopied(false), 1600);
    } else {
      toast.error("复制失败，请手动选中复制");
    }
  }, [normalizedSource]);

  const isStreamingPlaceholder = streamingIncomplete || (streaming && !rendered);
  const hasFinalError = !isStreamingPlaceholder && Boolean(renderError) && !rendered;
  const canShowDiagram = !isStreamingPlaceholder && !hasFinalError && Boolean(rendered);

  const inlineSvgStyle =
    inlineZoomMode === "custom" && rendered?.width
      ? { width: `${Math.round(rendered.width * inlineZoom)}px`, minWidth: `${Math.round(rendered.width * inlineZoom)}px` }
      : rendered?.width
        ? { width: `min(100%, ${rendered.width}px)` }
        : undefined;

  return (
    <div
      className="nous-mermaid-card"
      data-testid="mermaid-diagram-card"
      data-mermaid-kind={typeInfo.kind}
      data-mermaid-theme={effectiveTheme}
      data-mermaid-state={
        isStreamingPlaceholder
          ? "streaming"
          : hasFinalError
            ? "error"
            : rendering
              ? "loading"
              : "ready"
      }
    >
      <div className="nous-mermaid-header">
        <div className="nous-mermaid-header-left">
          <GitBranch size={13} className="nous-mermaid-icon" />
          <span className="nous-mermaid-badge" data-testid="mermaid-diagram-type">
            <span className="nous-mermaid-badge-full">{typeInfo.label}</span>
            <span className="nous-mermaid-badge-short">{typeInfo.shortLabel}</span>
          </span>
          {isStreamingPlaceholder && (
            <span className="nous-mermaid-streaming-pill" data-testid="mermaid-streaming-pill">
              <Loader2 size={11} className="nous-spin" />
              <span>图表生成中…</span>
            </span>
          )}
        </div>

        <div className="nous-mermaid-header-actions">
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs nous-mermaid-action-btn"
            data-testid="mermaid-btn-copy"
            onClick={() => void handleCopy()}
            title="复制 Mermaid 源码"
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
            <span className="nous-mermaid-btn-label">{copied ? "已复制" : "复制"}</span>
          </button>

          {canShowDiagram && (
            <>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs nous-mermaid-action-btn"
                data-testid="mermaid-btn-fullscreen"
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
                  data-testid="mermaid-overflow-btn"
                  aria-haspopup="menu"
                  aria-expanded={overflowOpen}
                  aria-label="更多图表操作"
                  title="视图切换、缩放与下载"
                  onClick={() => setOverflowOpen((v) => !v)}
                >
                  <MoreHorizontal size={13} />
                </button>
                <div
                  className="nous-diagram-overflow-menu"
                  data-testid="mermaid-overflow-menu"
                  hidden={!overflowOpen}
                  style={{ display: overflowOpen ? "flex" : "none" }}
                >
                  <div className="nous-diagram-overflow-section-label">视图</div>
                  <div className="nous-mermaid-segmented" role="tablist" aria-label="图表与源码切换">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={viewMode === "diagram"}
                      className="nous-mermaid-seg-btn"
                      data-active={viewMode === "diagram" ? "true" : "false"}
                      data-testid="mermaid-tab-diagram"
                      onClick={() => {
                        setViewMode("diagram");
                        setOverflowOpen(false);
                      }}
                    >
                      <span>图表</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={viewMode === "source"}
                      className="nous-mermaid-seg-btn"
                      data-active={viewMode === "source" ? "true" : "false"}
                      data-testid="mermaid-tab-source"
                      onClick={() => {
                        setViewMode("source");
                        setOverflowOpen(false);
                      }}
                    >
                      <span>源码</span>
                    </button>
                  </div>

                  {viewMode === "diagram" && (
                    <>
                      <div className="nous-diagram-overflow-section-label">缩放</div>
                      <div className="nous-mermaid-inline-zoom" aria-label="缩放">
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs nous-mermaid-action-btn"
                          data-testid="mermaid-inline-zoom-out"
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
                          data-testid="mermaid-inline-zoom-fit"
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
                          data-testid="mermaid-inline-zoom-in"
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
                    data-testid="mermaid-btn-download"
                    style={{ justifyContent: "flex-start" }}
                    onClick={() => {
                      if (rendered) triggerSvgDownload(rendered.svg, typeInfo.fileStem);
                      setOverflowOpen(false);
                    }}
                    title="下载 SVG"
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
        <div className="nous-mermaid-streaming-body" data-testid="mermaid-streaming-state">
          <pre className="nous-mermaid-source-pre">
            <code>{normalizedSource || "…"}</code>
          </pre>
        </div>
      ) : hasFinalError ? (
        <div className="nous-mermaid-error-body" data-testid="mermaid-error-fallback">
          <div className="nous-mermaid-warning-bar">
            <button
              type="button"
              className="nous-mermaid-warning-toggle"
              data-testid="mermaid-error-toggle"
              onClick={() => setErrorExpanded((v) => !v)}
            >
              <AlertTriangle size={13} className="nous-mermaid-warning-icon" />
              <span>Mermaid 语法暂无法渲染，已自动降级为源码</span>
              {errorExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            </button>
            {errorExpanded && renderError && (
              <pre className="nous-mermaid-error-details" data-testid="mermaid-error-details">
                {renderError}
              </pre>
            )}
          </div>
          <pre className="nous-mermaid-source-pre">
            <code>{normalizedSource}</code>
          </pre>
        </div>
      ) : rendering && !rendered ? (
        <div className="nous-mermaid-loading" data-testid="mermaid-loading-state">
          <Loader2 size={15} className="nous-spin" />
          <span>正在渲染 {typeInfo.shortLabel}…</span>
        </div>
      ) : viewMode === "source" ? (
        <div className="nous-mermaid-source-wrap" data-testid="mermaid-source-view">
          <pre className="nous-mermaid-source-pre">
            <code>{normalizedSource}</code>
          </pre>
        </div>
      ) : rendered ? (
        <div
          className="nous-mermaid-stage"
          data-testid="mermaid-svg-stage"
          data-zoom-mode={inlineZoomMode}
          onClick={(e) => {
            if (window.getSelection()?.toString()) return;
            if ((e.target as HTMLElement | null)?.closest("a, button")) return;
            setLightboxOpen(true);
          }}
          title="点击全屏查看并缩放"
        >
          <div
            className="nous-mermaid-svg-inner"
            style={inlineSvgStyle}
            dangerouslySetInnerHTML={{ __html: rendered.svg }}
          />
        </div>
      ) : null}

      {lightboxOpen && rendered && typeof document !== "undefined" && (
        <MermaidDiagramLightboxModal
          diagram={rendered}
          source={normalizedSource}
          titleLabel={typeInfo.label}
          fileStem={typeInfo.fileStem}
          theme={effectiveTheme}
          onClose={() => setLightboxOpen(false)}
        />
      )}
    </div>
  );
}

export const MermaidDiagramCard = memo(MermaidDiagramCardInner);
