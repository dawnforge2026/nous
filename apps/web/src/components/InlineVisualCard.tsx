import { useEffect, useMemo, useRef, useState } from "react";
import { Code2, ShieldCheck } from "lucide-react";
import {
  buildSandboxedVisualSrcDoc,
  INLINE_VISUAL_SANDBOX,
} from "../lib/inline-visuals.js";

interface InlineVisualCardProps {
  id: string;
  title: string;
  html: string;
}

const MIN_HEIGHT = 120;
const MAX_HEIGHT = 680;

/**
 * Sandboxed Inline Visual card inside Sessions view.
 * Security invariant: strictly `sandbox="allow-scripts"` (NEVER `allow-same-origin`) + zero-network CSP.
 */
export function InlineVisualCard({ id, title, html }: InlineVisualCardProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [height, setHeight] = useState(220);
  const [showSource, setShowSource] = useState(false);

  const srcDoc = useMemo(() => buildSandboxedVisualSrcDoc(html, id), [html, id]);

  useEffect(() => {
    const onMessage = (evt: MessageEvent) => {
      if (!iframeRef.current || evt.source !== iframeRef.current.contentWindow) return;
      const data = evt.data as { type?: string; id?: string; height?: number } | null;
      if (data?.type === "nous-visual-resize" && data.id === id && typeof data.height === "number") {
        const clamped = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.ceil(data.height) + 12));
        setHeight(clamped);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [id]);

  return (
    <div className="visual-card" data-testid="inline-visual-card">
      <div className="visual-card-header">
        <div className="row-flex">
          <ShieldCheck size={14} color="var(--status-ok)" />
          <strong style={{ fontSize: 12.5 }}>{title}</strong>
          <span className="tag ok" title="sandbox='allow-scripts' without allow-same-origin; zero-network CSP">
            sandbox · zero-net
          </span>
        </div>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => setShowSource((s) => !s)}
        >
          <Code2 size={13} /> {showSource ? "Preview" : "HTML"}
        </button>
      </div>

      {showSource ? (
        <pre className="visual-card-source mono">{html}</pre>
      ) : (
        <iframe
          ref={iframeRef}
          title={title}
          className="visual-card-frame"
          style={{ height }}
          sandbox={INLINE_VISUAL_SANDBOX}
          referrerPolicy="no-referrer"
          srcDoc={srcDoc}
        />
      )}
    </div>
  );
}
