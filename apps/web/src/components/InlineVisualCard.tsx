import { useEffect, useMemo, useRef, useState } from "react";
import { Code2, ShieldCheck } from "lucide-react";
import {
  buildSandboxedVisualSrcDoc,
  INLINE_VISUAL_SANDBOX,
} from "../lib/inline-visuals.js";
import {
  isTauriDesktop,
  registerInlineVisual,
  unregisterInlineVisual,
} from "../lib/tauri-bridge.js";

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

  return (
    <div className="visual-card" data-testid="inline-visual-card">
      <div className="visual-card-header">
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <ShieldCheck size={14} color="var(--status-ok)" />
          <strong style={{ fontSize: 12.5 }}>{title}</strong>
          <span
            className="ui-badge ui-badge-ok"
            title="sandbox='allow-scripts' without allow-same-origin; zero-network CSP"
          >
            沙箱 · 零网络
          </span>
        </div>
        <button
          type="button"
          className="ui-btn ui-btn-xs"
          onClick={() => setShowSource((s) => !s)}
        >
          <Code2 size={12} /> {showSource ? "预览" : "HTML"}
        </button>
      </div>

      {showSource ? (
        <pre
          className="mono"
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
      ) : !desktopReady ? (
        <div
          className="visual-card-iframe"
          style={{
            height,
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
          ref={iframeRef}
          title={title}
          className="visual-card-iframe"
          style={{ height }}
          sandbox={INLINE_VISUAL_SANDBOX}
          referrerPolicy="no-referrer"
          src={desktopUrl}
        />
      ) : (
        <iframe
          ref={iframeRef}
          title={title}
          className="visual-card-iframe"
          style={{ height }}
          sandbox={INLINE_VISUAL_SANDBOX}
          referrerPolicy="no-referrer"
          srcDoc={srcDoc}
        />
      )}
    </div>
  );
}
