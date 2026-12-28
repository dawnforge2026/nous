export type SvgBackdropMode = "auto" | "checkerboard" | "light" | "dark";

export interface SanitizedSvgSuccess {
  ok: true;
  svg: string;
  width: number | null;
  height: number | null;
  strippedFeatures: string[];
}

export interface SanitizedSvgFailure {
  ok: false;
  error: string;
}

export type SanitizedSvgResult = SanitizedSvgSuccess | SanitizedSvgFailure;

const DANGEROUS_PAIRED_TAG_RE =
  /<(script|foreignObject|iframe|object|embed|applet|audio|video|portal|meta|base|link|handler|listener)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;

const DANGEROUS_SELF_CLOSING_TAG_RE =
  /<(script|foreignObject|iframe|object|embed|applet|audio|video|portal|meta|base|link|handler|listener)\b[^>]*\/?>/gi;

// Match <use ...> elements so we can strip any external href / xlink:href while preserving safe internal `#id` refs
const USE_TAG_RE = /<use\b([^>]*)(?:\/>|>([\s\S]*?)<\/use\s*>)/gi;

const EVENT_HANDLER_ATTR_RE =
  /\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;

const DANGEROUS_URI_ATTR_RE =
  /\s+((?:xlink:)?href|src|action|formaction|poster|data)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;

const STYLE_BLOCK_RE = /<style\b([^>]*)>([\s\S]*?)<\/style\s*>/gi;
const INLINE_STYLE_ATTR_RE = /\s+style\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;

const SVG_OPEN_TAG_RE = /<svg\b([^>]*)>/i;

export function normalizeSvgSource(raw: string): string {
  return raw
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .trim();
}

/**
 * Returns `true` for fenced ```` ```svg ```` blocks, or ```` ```xml ```` blocks whose
 * trimmed markup starts with `<svg` or an XML declaration/comment/DOCTYPE followed by `<svg`.
 */
export function isSvgCodeBlock(language: string | null | undefined, source: string): boolean {
  const lang = (language ?? "").trim().toLowerCase();
  if (lang === "svg") return true;
  if (lang === "xml") {
    const stripped = normalizeSvgSource(source)
      .replace(/^(?:<\?xml[\s\S]*?\?>|<!DOCTYPE[\s\S]*?>|<!--[\s\S]*?-->|\s)+/i, "");
    return /^<svg(?:\s|>|\/)/i.test(stripped);
  }
  return false;
}

/**
 * Returns `true` when a workspace file preview record represents an `.svg` file.
 */
export function isSvgFilePreview(preview: {
  mimeType?: string | null;
  ext?: string | null;
  path?: string | null;
  name?: string | null;
}): boolean {
  const mime = (preview.mimeType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime === "image/svg+xml") return true;
  const ext = (preview.ext ?? "").trim().toLowerCase();
  if (ext === ".svg" || ext === "svg") return true;
  const candidate = (preview.name || preview.path || "").trim().toLowerCase();
  return candidate.endsWith(".svg");
}

/**
 * Detects whether raw (un-stabilized) streaming Markdown currently ends inside an unclosed
 * fenced `svg` block (or `xml` block starting with `<svg` / `<?xml`).
 */
export function extractUnclosedTrailingSvgSource(rawMarkdown: string): string | null {
  if (!rawMarkdown) return null;
  const lines = rawMarkdown.replace(/\r\n/g, "\n").split("\n");
  let openFenceChar: string | null = null;
  let openFenceLen = 0;
  let openLang = "";
  let blockLines: string[] = [];

  for (const line of lines) {
    const trimmedStart = line.replace(/^[ \t]{0,3}/, "");
    if (!openFenceChar) {
      const openMatch = /^(`{3,}|~{3,})[ \t]*([^\s`~]*)/.exec(trimmedStart);
      if (openMatch) {
        openFenceChar = openMatch[1]![0]!;
        openFenceLen = openMatch[1]!.length;
        openLang = (openMatch[2] ?? "").trim().toLowerCase();
        blockLines = [];
      }
    } else {
      const closeRe = new RegExp(`^${openFenceChar === "`" ? "`" : "~"}{${openFenceLen},}[ \\t]*$`);
      if (closeRe.test(trimmedStart)) {
        openFenceChar = null;
        openFenceLen = 0;
        openLang = "";
        blockLines = [];
      } else {
        blockLines.push(line);
      }
    }
  }

  if (!openFenceChar) return null;
  const content = normalizeSvgSource(blockLines.join("\n"));
  if (openLang === "svg") return content;
  if (openLang === "xml") {
    const stripped = content.replace(/^(?:<\?xml[\s\S]*?\?>|<!DOCTYPE[\s\S]*?>|<!--[\s\S]*?-->|\s)+/i, "");
    if (/^<svg(?:\s|>|\/|$)/i.test(stripped) || /^<\?xml/i.test(content)) {
      return content;
    }
  }
  return null;
}

function isSafeLocalFragmentRef(rawValue: string): boolean {
  const trimmed = rawValue.trim();
  if (!trimmed) return false;
  return /^#[a-zA-Z_][a-zA-Z0-9_.:-]*$/.test(trimmed);
}

function isAllowedSvgUri(rawValue: string): boolean {
  const trimmed = rawValue.trim();
  if (!trimmed) return true;
  if (isSafeLocalFragmentRef(trimmed)) return true;
  // Strictly allow only safe inline raster data URIs (never SVG/HTML/JS/external URLs)
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[a-z0-9+/=\s]+$/i.test(trimmed)) {
    return true;
  }
  return false;
}

function sanitizeCssText(css: string, stripped: Set<string>): string {
  let out = css;
  if (/@import\b/i.test(out)) {
    stripped.add("@import");
    out = out.replace(/@import\b[^;]*(?:;|$)/gi, "");
  }
  if (/expression\s*\(/i.test(out)) {
    stripped.add("css-expression");
    out = out.replace(/expression\s*\([^)]*\)/gi, "none");
  }
  // Allow only local `url(#id)` references inside SVG CSS; strip external/data/js url(...)
  out = out.replace(/url\(\s*(['"]?)([^)'"]*)\1\s*\)/gi, (full, _q, inner: string) => {
    const val = inner.trim();
    if (val.startsWith("#")) return full;
    stripped.add("external-css-url");
    return "none";
  });
  return out;
}

function parseLengthAttr(attrs: string, name: "width" | "height"): number | null {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([\\d.]+)(?:px)?"|'([\\d.]+)(?:px)?')`, "i");
  const match = re.exec(attrs);
  const raw = match?.[1] ?? match?.[2];
  if (!raw) return null;
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? Math.ceil(num) : null;
}

function parseViewBoxDims(attrs: string): { width: number; height: number } | null {
  const match = /\bviewBox\s*=\s*(?:"\s*[-+]?[\d.]+[\s,]+[-+]?[\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*"|'\s*[-+]?[\d.]+[\s,]+[-+]?[\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*')/i.exec(
    attrs,
  );
  const w = Number(match?.[1] ?? match?.[3]);
  const h = Number(match?.[2] ?? match?.[4]);
  if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
    return { width: Math.ceil(w), height: Math.ceil(h) };
  }
  return null;
}

/**
 * Defense-in-depth zero-network SVG sanitizer:
 * - Strips active/embedded tags (`<script>`, `<foreignObject>`, `<iframe>`, `<object>`, `<embed>`, etc.)
 * - Strips external `<use>` references while preserving safe local `#id` fragments
 * - Strips all `on*` event handler attributes
 * - Blocks `javascript:`, `vbscript:`, external `http(s):`, and `data:text/html` URIs
 * - Neutralizes CSS `@import`, `expression()`, and external `url(...)` inside `<style>` / `style="..."`
 * - Ensures `xmlns="http://www.w3.org/2000/svg"` and valid `viewBox` / dimensions for `<img>` Blob rendering
 */
export function sanitizeSvgMarkup(raw: string): SanitizedSvgResult {
  const normalized = normalizeSvgSource(raw);
  if (!normalized) {
    return { ok: false, error: "SVG 内容为空" };
  }

  // Strip XML prolog, DOCTYPE, and comments before inspecting root element
  let markup = normalized
    .replace(/<\?xml[\s\S]*?\?>/gi, "")
    .replace(/<!DOCTYPE[\s\S]*?>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim();

  const openMatch = SVG_OPEN_TAG_RE.exec(markup);
  if (!openMatch) {
    return { ok: false, error: "未检测到有效的 <svg> 根元素" };
  }

  const startIdx = openMatch.index;
  const closeIdx = markup.toLowerCase().lastIndexOf("</svg>");
  if (closeIdx < startIdx) {
    return { ok: false, error: "SVG 缺少闭合的 </svg> 标签" };
  }

  markup = markup.slice(startIdx, closeIdx + "</svg>".length);

  const stripped = new Set<string>();

  // 1. Strip dangerous paired & self-closing tags
  markup = markup.replace(DANGEROUS_PAIRED_TAG_RE, (_m, tag: string) => {
    stripped.add(tag.toLowerCase());
    return "";
  });
  markup = markup.replace(DANGEROUS_SELF_CLOSING_TAG_RE, (_m, tag: string) => {
    stripped.add(tag.toLowerCase());
    return "";
  });

  // 2. Strip <use> with external / non-fragment hrefs
  markup = markup.replace(USE_TAG_RE, (full, attrs: string) => {
    const hrefMatch = /\b(?:xlink:)?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    const val = hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? "";
    if (val && !isSafeLocalFragmentRef(val)) {
      stripped.add("external-use");
      return "";
    }
    return full;
  });

  // 3. Strip all inline event handler attributes (onload, onerror, onclick, ...)
  markup = markup.replace(EVENT_HANDLER_ATTR_RE, () => {
    stripped.add("event-handler");
    return "";
  });

  // 4. Strip dangerous or external URIs on href / xlink:href / src / action / data
  markup = markup.replace(
    DANGEROUS_URI_ATTR_RE,
    (full, _attrName: string, dq?: string, sq?: string, bare?: string) => {
      const value = dq ?? sq ?? bare ?? "";
      if (isAllowedSvgUri(value)) {
        return full;
      }
      stripped.add("disallowed-uri");
      return "";
    },
  );

  // 5. Sanitize <style> blocks and inline style="..." attributes
  markup = markup.replace(STYLE_BLOCK_RE, (_m, attrs: string, cssBody: string) => {
    const cleanCss = sanitizeCssText(cssBody, stripped);
    return `<style${attrs}>${cleanCss}</style>`;
  });
  markup = markup.replace(INLINE_STYLE_ATTR_RE, (_m, dq?: string, sq?: string) => {
    const rawCss = dq ?? sq ?? "";
    const cleanCss = sanitizeCssText(rawCss, stripped);
    return ` style="${cleanCss.replace(/"/g, "&quot;")}"`;
  });

  // 6. Ensure root <svg> has xmlns, optional xmlns:xlink, and valid dimensions/viewBox
  const refreshedOpen = SVG_OPEN_TAG_RE.exec(markup);
  if (!refreshedOpen) {
    return { ok: false, error: "SVG 根节点解析失败" };
  }
  let rootAttrs = refreshedOpen[1] ?? "";
  if (!/\bxmlns\s*=/i.test(rootAttrs)) {
    rootAttrs = ` xmlns="http://www.w3.org/2000/svg"${rootAttrs}`;
  }
  if (/\bxlink:/i.test(markup) && !/\bxmlns:xlink\s*=/i.test(rootAttrs)) {
    rootAttrs = `${rootAttrs} xmlns:xlink="http://www.w3.org/1999/xlink"`;
  }

  const vbDims = parseViewBoxDims(rootAttrs);
  const attrW = parseLengthAttr(rootAttrs, "width");
  const attrH = parseLengthAttr(rootAttrs, "height");
  const width = attrW ?? vbDims?.width ?? null;
  const height = attrH ?? vbDims?.height ?? null;

  if (!vbDims && attrW && attrH) {
    rootAttrs = `${rootAttrs} viewBox="0 0 ${attrW} ${attrH}"`;
  }
  if (!attrW && vbDims) {
    rootAttrs = `${rootAttrs} width="${vbDims.width}"`;
  }
  if (!attrH && vbDims) {
    rootAttrs = `${rootAttrs} height="${vbDims.height}"`;
  }

  markup = `<svg${rootAttrs}>${markup.slice(refreshedOpen.index + refreshedOpen[0].length)}`;

  // 7. When DOMParser is available (browser runtime), verify well-formed XML
  if (typeof DOMParser !== "undefined") {
    try {
      const doc = new DOMParser().parseFromString(markup, "image/svg+xml");
      const parseErr = doc.querySelector("parsererror");
      if (parseErr) {
        const detail = (parseErr.textContent ?? "SVG XML 语法错误").trim().slice(0, 260);
        return { ok: false, error: detail || "SVG XML 语法错误" };
      }
      if (!doc.documentElement || doc.documentElement.tagName.toLowerCase() !== "svg") {
        return { ok: false, error: "SVG 根节点不是有效的 <svg> 元素" };
      }
    } catch {
      return { ok: false, error: "SVG XML 解析异常" };
    }
  }

  return {
    ok: true,
    svg: markup,
    width,
    height,
    strippedFeatures: Array.from(stripped),
  };
}
