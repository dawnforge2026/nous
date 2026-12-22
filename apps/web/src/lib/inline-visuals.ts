/**
 * Strict security constants for Inline Visuals (v2 Design Spec §4.2 & Red Line §3.2):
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
 * inside an isolated zero-network `srcDoc` document with bounded auto-resize reporting.
 */
export function buildSandboxedVisualSrcDoc(rawHtml: string, cardId: string): string {
  // Neutralize any attempt to inject another CSP meta tag or base tag
  const sanitized = rawHtml
    .replace(/<meta[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi, "")
    .replace(/<base\b[^>]*>/gi, "");

  const safeIdJson = JSON.stringify(cardId);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${INLINE_VISUAL_CSP}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 14px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      font-size: 13px;
      line-height: 1.5;
      background: transparent;
      color: #1c1917;
      overflow-x: auto;
    }
    @media (prefers-color-scheme: dark) {
      body { color: #e7e5e4; }
    }
  </style>
</head>
<body>
${sanitized}
<script>
(function(){
  var id = ${safeIdJson};
  function report(){
    var h = Math.max(document.documentElement.scrollHeight || 0, document.body.scrollHeight || 0);
    window.parent.postMessage({ type: "nous-visual-resize", id: id, height: h }, "*");
  }
  window.addEventListener("load", report);
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(report).observe(document.body);
  }
  setTimeout(report, 60);
})();
</script>
</body>
</html>`;
}
