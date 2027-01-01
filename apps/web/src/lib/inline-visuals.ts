/**
 * Strict security constants for Inline Visuals:
 * - iframe MUST ONLY have `sandbox="allow-scripts"` (NEVER `allow-same-origin`!)
 * - Zero-network Content-Security-Policy completely blocks fetch/XHR/WebSocket/external assets
 *   and prevents any access to parent Hub tokens or localStorage.
 */
export const INLINE_VISUAL_SANDBOX = "allow-scripts" as const;

export const INLINE_VISUAL_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:;" as const;

export type MessageSegment =
  | { kind: "text"; content: string }
  | { kind: "visual"; id: string; title: string; html: string };

const VISUAL_FENCE_RE = /```(?:nous-visual|html-visual)(?:[ \t]+([^\r\n]*))?\r?\n([\s\S]*?)```/g;

/**
 * Splits assistant markdown text into plain text segments and sandboxed Inline Visual HTML blocks.
 */
export function extractMessageSegments(markdown: string, keyPrefix = "vis"): MessageSegment[] {
  const segments: MessageSegment[] = [];
  let lastIdx = 0;
  let cardIdx = 0;

  for (const match of markdown.matchAll(VISUAL_FENCE_RE)) {
    const start = match.index ?? 0;
    if (start > lastIdx) {
      const before = markdown.slice(lastIdx, start).trim();
      if (before) segments.push({ kind: "text", content: before });
    }
    const rawTitle = (match[1] ?? "").trim();
    const html = (match[2] ?? "").trim();
    cardIdx += 1;
    segments.push({
      kind: "visual",
      id: `${keyPrefix}_${cardIdx}`,
      title: rawTitle || `Interactive Visual #${cardIdx}`,
      html,
    });
    lastIdx = start + match[0].length;
  }

  if (lastIdx < markdown.length) {
    const tail = markdown.slice(lastIdx).trim();
    if (tail) segments.push({ kind: "text", content: tail });
  }

  if (segments.length === 0 && markdown.trim()) {
    segments.push({ kind: "text", content: markdown });
  }

  return segments;
}

/**
 * Strips any attacker-supplied CSP override `<meta>` or `<base>` tags and wraps HTML
 * inside an isolated zero-network `srcDoc` document with bounded auto-resize reporting
 * and app-theme-synchronized color variables (prevents invisible light text on light bg in P2-3).
 */
export function buildSandboxedVisualSrcDoc(
  rawHtml: string,
  cardId: string,
  theme: "light" | "dark" = "light",
): string {
  // Neutralize any attempt to inject another CSP meta tag or base tag
  const sanitized = rawHtml
    .replace(/<meta[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi, "")
    .replace(/<base\b[^>]*>/gi, "");

  const isDark = theme === "dark";
  const bg = isDark ? "#13161c" : "#ffffff";
  const fg = isDark ? "#eceef2" : "#111827";
  const muted = isDark ? "#a1a8b8" : "#4b5563";
  const border = isDark ? "rgba(255, 255, 255, 0.12)" : "#e5e7eb";
  const surface = isDark ? "#181c24" : "#f8fafc";
  const accent = isDark ? "#60a5fa" : "#1d4ed8";

  const safeIdJson = JSON.stringify(cardId).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en" data-theme="${theme}">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${INLINE_VISUAL_CSP}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <style>
    :root {
      color-scheme: ${theme};
      --bg: ${bg};
      --bg-surface: ${surface};
      --fg: ${fg};
      --muted: ${muted};
      --border: ${border};
      --accent: ${accent};
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      height: auto;
      min-height: 0;
      background: var(--bg);
      color: var(--fg);
    }
    body {
      display: flow-root;
      padding: 14px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif;
      font-size: 13px;
      line-height: 1.5;
      overflow-x: auto;
    }
  </style>
</head>
<body>
${sanitized}
<script>
(function(){
  var id = ${safeIdJson};
  function report(){
    var rect = document.body ? document.body.getBoundingClientRect() : null;
    var h = rect ? Math.ceil(rect.height) : 0;
    if (h > 0) {
      window.parent.postMessage({ type: "nous-visual-resize", id: id, height: h }, "*");
    }
  }
  window.addEventListener("load", report);
  if (typeof ResizeObserver !== "undefined" && document.body) {
    new ResizeObserver(report).observe(document.body);
  }
  setTimeout(report, 60);
})();
</script>
</body>
</html>`;
}
