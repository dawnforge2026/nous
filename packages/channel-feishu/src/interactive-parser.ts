const DEFAULT_MAX_INTERACTIVE_CHARS = 8_000;
const DEFAULT_MAX_INTERACTIVE_DEPTH = 12;
const MAX_VISITED_NODES = 500;

export interface ExtractInteractiveCardOptions {
  /** Hard cap on extracted text characters (default 8000). */
  maxChars?: number;
  /** Maximum recursion depth for nested card containers (default 12). */
  maxDepth?: number;
}

function sanitizeTextFragment(raw: string): string {
  // Strip ASCII control chars except \t (0x09), \n (0x0A), \r (0x0D)
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .trim();
}

function sanitizeSafeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function extractTextObject(val: unknown): string {
  if (typeof val === "string") {
    return sanitizeTextFragment(val);
  }
  if (!val || typeof val !== "object" || Array.isArray(val)) {
    return "";
  }
  const rec = val as Record<string, unknown>;
  if (typeof rec.content === "string") {
    return sanitizeTextFragment(rec.content);
  }
  if (typeof rec.text === "string") {
    return sanitizeTextFragment(rec.text);
  }
  if (rec.text && typeof rec.text === "object") {
    return extractTextObject(rec.text);
  }
  if (rec.i18n && typeof rec.i18n === "object" && !Array.isArray(rec.i18n)) {
    const i18n = rec.i18n as Record<string, unknown>;
    for (const key of ["zh_cn", "en_us", "ja_jp"]) {
      if (typeof i18n[key] === "string" && i18n[key]!.trim()) {
        return sanitizeTextFragment(i18n[key]!);
      }
    }
    for (const v of Object.values(i18n)) {
      if (typeof v === "string" && v.trim()) {
        return sanitizeTextFragment(v);
      }
    }
  }
  return "";
}

function extractLinkUrlFromButton(node: Record<string, unknown>): string | undefined {
  const direct = sanitizeSafeHttpUrl(node.url);
  if (direct) return direct;
  if (node.multi_url && typeof node.multi_url === "object" && !Array.isArray(node.multi_url)) {
    const mu = node.multi_url as Record<string, unknown>;
    const multiUrl =
      sanitizeSafeHttpUrl(mu.url) ??
      sanitizeSafeHttpUrl(mu.pc_url) ??
      sanitizeSafeHttpUrl(mu.android_url) ??
      sanitizeSafeHttpUrl(mu.ios_url);
    if (multiUrl) return multiUrl;
  }
  if (Array.isArray(node.behaviors)) {
    for (const b of node.behaviors) {
      if (b && typeof b === "object" && !Array.isArray(b)) {
        const br = b as Record<string, unknown>;
        if (br.type === "open_url") {
          const url = sanitizeSafeHttpUrl(br.default_url ?? br.url);
          if (url) return url;
        }
      }
    }
  }
  return undefined;
}

interface WalkState {
  lines: string[];
  visitedNodes: number;
  maxDepth: number;
}

function pushLine(state: WalkState, raw: string): void {
  const clean = sanitizeTextFragment(raw);
  if (clean) {
    state.lines.push(clean);
  }
}

function extractInlineNode(node: Record<string, unknown>): string {
  const tag = typeof node.tag === "string" ? node.tag.trim().toLowerCase() : "";
  if (tag === "a") {
    const label = extractTextObject(node.text ?? node.content);
    const href = sanitizeSafeHttpUrl(node.href ?? node.url);
    if (label && href && label !== href) {
      return `${label} (${href})`;
    }
    return label || href || "";
  }
  if (tag === "at") {
    const userName =
      typeof node.user_name === "string" && node.user_name.trim()
        ? `@${sanitizeTextFragment(node.user_name)}`
        : extractTextObject(node.text ?? node.content);
    return userName;
  }
  if (tag === "button") {
    const label = extractTextObject(node.text ?? node.content);
    const url = extractLinkUrlFromButton(node);
    if (label && url && label !== url) {
      return `[${label}](${url})`;
    }
    return label;
  }
  if (tag === "text" || tag === "plain_text" || tag === "lark_md" || tag === "markdown") {
    return extractTextObject(node.content ?? node.text);
  }
  if (typeof node.content === "string") {
    return sanitizeTextFragment(node.content);
  }
  if (typeof node.text === "string") {
    return sanitizeTextFragment(node.text);
  }
  return "";
}

function walkElement(rawNode: unknown, depth: number, state: WalkState): void {
  if (depth > state.maxDepth || state.visitedNodes >= MAX_VISITED_NODES) {
    return;
  }
  if (!rawNode) return;
  state.visitedNodes += 1;

  if (typeof rawNode === "string") {
    pushLine(state, rawNode);
    return;
  }

  // Feishu inbound `im.message.receive_v1` flattened interactive card rows: `elements: [[{ tag: "text", ... }, { tag: "a", ... }]]`
  if (Array.isArray(rawNode)) {
    const inlineParts: string[] = [];
    for (const item of rawNode) {
      if (state.visitedNodes >= MAX_VISITED_NODES) break;
      if (Array.isArray(item)) {
        walkElement(item, depth + 1, state);
      } else if (item && typeof item === "object") {
        state.visitedNodes += 1;
        const rec = item as Record<string, unknown>;
        const tag = typeof rec.tag === "string" ? rec.tag.trim().toLowerCase() : "";
        if (
          tag === "div" ||
          tag === "column_set" ||
          tag === "column" ||
          tag === "note" ||
          tag === "form" ||
          tag === "collapsible_panel" ||
          tag === "action"
        ) {
          walkElement(rec, depth + 1, state);
        } else {
          const piece = extractInlineNode(rec);
          if (piece) inlineParts.push(piece);
        }
      } else if (typeof item === "string") {
        const piece = sanitizeTextFragment(item);
        if (piece) inlineParts.push(piece);
      }
    }
    if (inlineParts.length > 0) {
      pushLine(state, inlineParts.join(" "));
    }
    return;
  }

  if (typeof rawNode !== "object") return;
  const node = rawNode as Record<string, unknown>;
  const tag = typeof node.tag === "string" ? node.tag.trim().toLowerCase() : "";

  if (tag === "hr" || tag === "img" || tag === "chart") {
    return;
  }

  if (tag === "markdown" || tag === "lark_md" || tag === "plain_text" || tag === "text") {
    pushLine(state, extractTextObject(node.content ?? node.text));
    return;
  }

  if (tag === "a" || tag === "at") {
    pushLine(state, extractInlineNode(node));
    return;
  }

  if (tag === "div") {
    const mainText = extractTextObject(node.text);
    if (mainText) pushLine(state, mainText);
    if (Array.isArray(node.fields)) {
      for (const field of node.fields) {
        if (field && typeof field === "object" && !Array.isArray(field)) {
          const ft = extractTextObject((field as Record<string, unknown>).text);
          if (ft) pushLine(state, ft);
        }
      }
    }
    if (node.extra && typeof node.extra === "object") {
      walkElement(node.extra, depth + 1, state);
    }
    return;
  }

  if (tag === "note") {
    if (Array.isArray(node.elements)) {
      const noteParts: string[] = [];
      for (const el of node.elements) {
        if (el && typeof el === "object" && !Array.isArray(el)) {
          const piece = extractInlineNode(el as Record<string, unknown>);
          if (piece) noteParts.push(piece);
        }
      }
      if (noteParts.length > 0) {
        pushLine(state, noteParts.join(" "));
      }
    }
    return;
  }

  if (tag === "action") {
    if (Array.isArray(node.actions)) {
      for (const act of node.actions) {
        if (act && typeof act === "object" && !Array.isArray(act)) {
          const rec = act as Record<string, unknown>;
          const url = extractLinkUrlFromButton(rec);
          if (url) {
            const label = extractTextObject(rec.text ?? rec.content);
            pushLine(state, label ? `${label} (${url})` : url);
          }
        }
      }
    }
    return;
  }

  if (tag === "button") {
    const url = extractLinkUrlFromButton(node);
    if (url) {
      const label = extractTextObject(node.text ?? node.content);
      pushLine(state, label ? `${label} (${url})` : url);
    }
    return;
  }

  if (tag === "column_set") {
    if (Array.isArray(node.columns)) {
      for (const col of node.columns) {
        walkElement(col, depth + 1, state);
      }
    }
    return;
  }

  if (
    tag === "column" ||
    tag === "form" ||
    tag === "collapsible_panel" ||
    tag === "interactive_container"
  ) {
    if (node.header && typeof node.header === "object" && !Array.isArray(node.header)) {
      const panelTitle = extractTextObject((node.header as Record<string, unknown>).title);
      if (panelTitle) pushLine(state, panelTitle);
    }
    if (Array.isArray(node.elements)) {
      for (const child of node.elements) {
        walkElement(child, depth + 1, state);
      }
    }
    return;
  }

  // Generic container fallback (unknown element tags that still hold text/content/elements)
  const fallbackText = extractTextObject(node.content ?? node.text);
  if (fallbackText) {
    pushLine(state, fallbackText);
  }
  if (Array.isArray(node.elements)) {
    for (const child of node.elements) {
      walkElement(child, depth + 1, state);
    }
  }
}

/**
 * Safely parses inbound Feishu `interactive` message JSON (both Card 1.0 `header.title` + `elements`,
 * Card 2.0 `header.title` + `body.elements`, and flattened inbound `elements[][]` rows) into
 * clean, bounded, sanitized plain/markdown text for `envelope.text`.
 *
 * Returns `"[interactive]"` gracefully on malformed JSON or empty cards.
 */
export function extractInteractiveCardText(
  raw: Record<string, unknown> | string,
  opts: ExtractInteractiveCardOptions = {},
): string {
  const maxChars = Math.max(64, Math.trunc(opts.maxChars ?? DEFAULT_MAX_INTERACTIVE_CHARS));
  const maxDepth = Math.max(1, Math.trunc(opts.maxDepth ?? DEFAULT_MAX_INTERACTIVE_DEPTH));

  let parsed: Record<string, unknown>;
  if (typeof raw === "string") {
    try {
      const json = JSON.parse(raw) as unknown;
      if (!json || typeof json !== "object" || Array.isArray(json)) {
        return "[interactive]";
      }
      parsed = json as Record<string, unknown>;
    } catch {
      return "[interactive]";
    }
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    parsed = raw;
  } else {
    return "[interactive]";
  }

  let title = "";
  let subtitle = "";

  if (parsed.header && typeof parsed.header === "object" && !Array.isArray(parsed.header)) {
    const header = parsed.header as Record<string, unknown>;
    title = extractTextObject(header.title);
    subtitle = extractTextObject(header.subtitle);
  }
  if (!title && typeof parsed.title === "string") {
    title = sanitizeTextFragment(parsed.title);
  }

  const state: WalkState = {
    lines: [],
    visitedNodes: 0,
    maxDepth,
  };

  // Card 2.0: `body.elements`
  if (parsed.body && typeof parsed.body === "object" && !Array.isArray(parsed.body)) {
    const body = parsed.body as Record<string, unknown>;
    if (Array.isArray(body.elements)) {
      for (const el of body.elements) {
        walkElement(el, 0, state);
      }
    }
  }

  // Card 1.0 or flattened inbound format: top-level `elements`
  if (Array.isArray(parsed.elements)) {
    for (const el of parsed.elements) {
      walkElement(el, 0, state);
    }
  }

  // Fallback for card wrappers carrying `card` nested object
  if (
    !title &&
    state.lines.length === 0 &&
    parsed.card &&
    typeof parsed.card === "object" &&
    !Array.isArray(parsed.card)
  ) {
    return extractInteractiveCardText(parsed.card as Record<string, unknown>, opts);
  }

  const headerLine = title
    ? subtitle
      ? `[Card: ${title} — ${subtitle}]`
      : `[Card: ${title}]`
    : "";

  const parts: string[] = [];
  if (headerLine) parts.push(headerLine);
  if (state.lines.length > 0) parts.push(state.lines.join("\n"));

  const combined = parts.join("\n").trim();
  if (!combined) {
    return "[interactive]";
  }
  if (combined.length > maxChars) {
    return `${combined.slice(0, maxChars - 1).trimEnd()}…`;
  }
  return combined;
}
