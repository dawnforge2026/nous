import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import { Check, Code2, Copy, Eye, Maximize2, ShieldCheck, X } from "lucide-react";
import {
  buildSandboxedVisualSrcDoc,
  INLINE_VISUAL_SANDBOX,
} from "../lib/inline-visuals.js";
import { copyTextToClipboard } from "../lib/platform.js";
import {
  isTauriDesktop,
  registerInlineVisual,
  unregisterInlineVisual,
} from "../lib/tauri-bridge.js";
import { Tooltip } from "./ui/Tooltip.js";
import "../styles/stage-composer-craft3.css";

export interface InlineVisualCardProps {
  id: string;
  title: string;
  html: string;
  theme?: "light" | "dark";
}

const MIN_HEIGHT = 80;
const MAX_HEIGHT = 680;

function readDocumentTheme(): "light" | "dark" {
  if (typeof document === "undefined") return "light";
  return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
}

/**
 * Sandboxed Inline Visual card inside Sessions view.
 * Security invariant: strictly `sandbox="allow-scripts"` (NEVER `allow-same-origin`) + zero-network CSP.
 * On Tauri desktop, registers the sandboxed document under the isolated `nous-visual` custom protocol
 * (`nous-visual://localhost/<token>` / `http://nous-visual.localhost/<token>`) so its inline script
 * executes under its own zero-network CSP without inheriting the parent Tauri `script-src 'self'` CSP.
 */
export function InlineVisualCard({ id, title, html, theme }: InlineVisualCardProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [height, setHeight] = useState(120);
  const [showSource, setShowSource] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [lightboxShowSource, setLightboxShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [observedTheme, setObservedTheme] = useState<"light" | "dark">(readDocumentTheme);
  const isDesktop = isTauriDesktop();
  const [desktopUrl, setDesktopUrl] = useState<string | null>(null);
  const [desktopReady, setDesktopReady] = useState(!isDesktop);

  useEffect(() => {
    if (theme || typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const obs = new MutationObserver(() => setObservedTheme(readDocumentTheme()));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => obs.disconnect();
  }, [theme]);

  const effectiveTheme = theme ?? observedTheme;

  const srcDoc = useMemo(
    () => buildSandboxedVisualSrcDoc(html, id, effectiveTheme),
    [html, id, effectiveTheme],
  );

  // Register inline visual HTML with Tauri's isolated `nous-visual` protocol on Desktop (PR-A-P0-7)
  useEffect(() => {
    if (!isDesktop) {
      setDesktopUrl(null);
      setDesktopReady(true);
      return undefined;
    }

    let cancelled = false;
    let registeredUrl: string | null = null;
    setDesktopReady(false);

    void registerInlineVisual(srcDoc)
      .then((url) => {
        if (cancelled) {
          if (url) void unregisterInlineVisual(url);
          return;
        }
        registeredUrl = url;
        setDesktopUrl(url);
        setDesktopReady(true);
      })
      .catch(() => {
        if (!cancelled) {
          setDesktopUrl(null);
          setDesktopReady(true);
        }
      });

    return () => {
      cancelled = true;
      if (registeredUrl) {
        const toRelease = registeredUrl;
        registeredUrl = null;
        void unregisterInlineVisual(toRelease);
      }
    };
  }, [isDesktop, srcDoc]);

  useEffect(() => {
    const onMessage = (evt: MessageEvent) => {
      if (!iframeRef.current || evt.source !== iframeRef.current.contentWindow) return;
      const data = evt.data as { type?: string; id?: string; height?: number } | null;
      if (
        data?.type === "nous-visual-resize" &&
        data.id === id &&
        typeof data.height === "number" &&
        Number.isFinite(data.height) &&
        data.height > 0
      ) {
        const clamped = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.ceil(data.height) + 2));
        setHeight((prev) => (prev === clamped ? prev : clamped));
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [id]);

  useEffect(() => {
    if (!lightboxOpen || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setLightboxOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [lightboxOpen]);

  const handleCopyHtml = useCallback(async () => {
    const ok = await copyTextToClipboard(html);
    if (ok) {
      setCopied(true);
      toast.success("已复制 HTML 源码");
      window.setTimeout(() => setCopied(false), 1600);
    } else {
      toast.error("复制失败");
    }
  }, [html]);

  const renderSandboxedFrame = (className: string, style?: React.CSSProperties, attachRef?: boolean) =>
    !desktopReady ? (
      <div
        className={className}
        style={{
          ...style,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          color: "var(--text-muted)",
          fontSize: 12,
        }}
      >
        正在初始化沙箱视图…
      </div>
    ) : desktopUrl ? (
      <iframe
        ref={attachRef ? iframeRef : undefined}
        title={title}
        className={className}
        style={style}
        sandbox={INLINE_VISUAL_SANDBOX}
        referrerPolicy="no-referrer"
        src={desktopUrl}
      />
    ) : (
      <iframe
        ref={attachRef ? iframeRef : undefined}
        title={title}
        className={className}
        style={style}
        sandbox={INLINE_VISUAL_SANDBOX}
        referrerPolicy="no-referrer"
        srcDoc={srcDoc}
      />
    );

  return (
    <div className="visual-card" data-testid="inline-visual-card">
      <div className="visual-card-header">
        <div className="visual-card-header-left">
          <Tooltip content="安全沙箱 · 零网络 (sandbox='allow-scripts'，无 allow-same-origin)">
            <span
              className="nous-visual-shield-icon"
              data-testid="inline-visual-sandbox-shield"
              aria-label="安全沙箱 · 零网络"
              title="安全沙箱 · 零网络 (sandbox='allow-scripts', zero-network CSP)"
            >
              <ShieldCheck size={13.5} />
            </span>
          </Tooltip>
          <strong className="visual-card-title">{title}</strong>
        </div>
        <div className="visual-card-header-actions">
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs nous-mermaid-action-btn"
            data-testid="inline-visual-source-btn"
            onClick={() => setShowSource((s) => !s)}
            title={showSource ? "切换到沙箱预览" : "查看 HTML 源码"}
          >
            {showSource ? <Eye size={12} /> : <Code2 size={12} />}
            <span className="nous-mermaid-btn-label">{showSource ? "预览" : "HTML"}</span>
          </button>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs nous-mermaid-action-btn"
            data-testid="inline-visual-copy-btn"
            onClick={() => void handleCopyHtml()}
            title="复制 HTML 源码"
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
            <span className="nous-mermaid-btn-label">{copied ? "已复制" : "复制"}</span>
          </button>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs nous-mermaid-action-btn"
            data-testid="inline-visual-fullscreen-btn"
            onClick={() => {
              setLightboxShowSource(false);
              setLightboxOpen(true);
            }}
            title="全屏查看"
          >
            <Maximize2 size={12} />
            <span className="nous-mermaid-btn-label">全屏</span>
          </button>
        </div>
      </div>

      {showSource ? (
        <pre
          className="mono"
          data-testid="inline-visual-source"
          style={{
            margin: 0,
            padding: 12,
            fontSize: 12,
            overflowX: "auto",
            background: "var(--bg-code)",
            color: "var(--text-secondary)",
          }}
        >
          {html}
        </pre>
      ) : (
        renderSandboxedFrame("visual-card-iframe", { height }, true)
      )}

      {lightboxOpen &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            className="nous-mermaid-lightbox-backdrop"
            role="dialog"
            aria-modal="true"
            data-state="open"
            aria-label={`${title} 全屏沙箱预览`}
            data-testid="inline-visual-lightbox"
            data-theme={effectiveTheme}
            onClick={(e) => {
              if (e.target === e.currentTarget) setLightboxOpen(false);
            }}
          >
            <div className="nous-mermaid-lightbox-shell" onClick={(e) => e.stopPropagation()}>
              <div className="nous-mermaid-lightbox-header">
                <div className="nous-mermaid-lightbox-title">
                  <Tooltip content="安全沙箱 · 零网络 (sandbox='allow-scripts'，无 allow-same-origin)">
                    <span
                      className="nous-visual-shield-icon"
                      aria-label="安全沙箱 · 零网络"
                      title="安全沙箱 · 零网络 (sandbox='allow-scripts', zero-network CSP)"
                    >
                      <ShieldCheck size={14} />
                    </span>
                  </Tooltip>
                  <span>{title}</span>
                </div>
                <div className="nous-mermaid-lightbox-controls">
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs nous-mermaid-action-btn"
                    data-testid="inline-visual-lightbox-source-btn"
                    onClick={() => setLightboxShowSource((s) => !s)}
                  >
                    {lightboxShowSource ? <Eye size={12} /> : <Code2 size={12} />}
                    <span>{lightboxShowSource ? "预览" : "HTML"}</span>
                  </button>
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs nous-mermaid-action-btn"
                    data-testid="inline-visual-lightbox-copy-btn"
                    onClick={() => void handleCopyHtml()}
                  >
                    {copied ? <Check size={12} /> : <Copy size={12} />}
                    <span>{copied ? "已复制" : "复制"}</span>
                  </button>
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs nous-mermaid-action-btn"
                    data-testid="inline-visual-lightbox-close"
                    aria-label="关闭全屏预览"
                    onClick={() => setLightboxOpen(false)}
                  >
                    <X size={15} />
                  </button>
                </div>
              </div>

              {lightboxShowSource ? (
                <div className="nous-mermaid-lightbox-source-wrap">
                  <pre className="nous-mermaid-source-pre">
                    <code>{html}</code>
                  </pre>
                </div>
              ) : (
                <div className="visual-lightbox-frame-wrap">
                  {renderSandboxedFrame("visual-lightbox-iframe")}
                </div>
              )}
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
