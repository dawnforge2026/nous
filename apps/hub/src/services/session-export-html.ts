import type { TokenQuadrant } from "@nous/protocol";
import type { ExportedAuditEvent, ExportedSessionMetadata } from "./session-export.js";

/**
 * Strict zero-network Content-Security-Policy embedded into every exported HTML replay.
 * Blocks all external scripts, stylesheets, fonts, XHR/fetch, WebSockets, and remote images.
 */
export const HTML_REPORT_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;" as const;

export interface RenderSessionHtmlReportInput {
  sessions: ExportedSessionMetadata[];
  events: ExportedAuditEvent[];
  tokenSummary: TokenQuadrant;
  estimatedCostUsd: number | null;
  exportedAt: number;
  redactText: (value: string | null | undefined) => string;
}

/**
 * Strictly escapes untrusted text for safe insertion into HTML text nodes and attributes.
 */
export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatNumber(n: number): string {
  return Number.isFinite(n) ? Math.max(0, Math.round(n)).toLocaleString("en-US") : "0";
}

function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min < 60) return sec > 0 ? `${min}m ${sec}s` : `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hr}h ${remMin}m` : `${hr}h`;
}

function computeCacheHitPct(tokens: TokenQuadrant): number {
  if (tokens.grossInput <= 0 || tokens.cachedInput <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((tokens.cachedInput / tokens.grossInput) * 100)));
}

function formatUsd(usd: number | null): string {
  if (usd === null) return "N/A";
  if (usd === 0) return "$0.00";
  if (usd < 0.01) return `$${usd.toFixed(6)}`;
  return `$${usd.toFixed(4)}`;
}

function formatTimestamp(ms: number): string {
  try {
    return new Date(ms).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
  } catch {
    return "";
  }
}

function isSafeHttpUrl(url: string): boolean {
  const trimmed = url.trim();
  return /^https?:\/\/[^\s"'<>]+$/i.test(trimmed);
}

/**
 * Renders inline Markdown safely AFTER HTML-escaping the entire line so zero raw HTML,
 * event handlers (`onerror=`), or `javascript:` URLs can ever execute.
 */
function renderInlineMarkdownSafe(rawLine: string): string {
  const tokens: string[] = [];
  const stash = (html: string): string => {
    const idx = tokens.length;
    tokens.push(html);
    return `\u0000TOK${idx}\u0000`;
  };

  // 1. Escape everything first so raw HTML tags are completely neutralized
  let text = escapeHtml(rawLine);

  // 2. Inline code spans (protect from bold/italic/link transforms)
  text = text.replace(/`([^`\n]+)`/g, (_m, code: string) => stash(`<code>${code}</code>`));

  // 3. Markdown images: never emit remote <img src="http..."> (zero-network CSP!)
  text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_m, alt: string, rawUrl: string) => {
    const label = alt || "image";
    if (/^data:image\/(?:png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=]+$/i.test(rawUrl)) {
      return stash(`<img class="inline-img" src="${rawUrl}" alt="${label}">`);
    }
    return stash(`<span class="ext-img-badge">[Image: ${label}]</span>`);
  });

  // 4. Safe links (http/https only; javascript:/data: rendered as plain text)
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, rawUrl: string) => {
    const unescapedAmp = rawUrl.replace(/&amp;/g, "&");
    if (isSafeHttpUrl(unescapedAmp)) {
      return stash(
        `<a href="${escapeHtml(unescapedAmp)}" target="_blank" rel="noopener noreferrer">${label}</a>`,
      );
    }
    return `${label} (${rawUrl})`;
  });

  // 5. Bold, italic, strikethrough
  text = text.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/__([^_]+)__/g, "<strong>$1</strong>");
  text = text.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "<em>$1</em>");
  text = text.replace(/~~([^~]+)~~/g, "<del>$1</del>");

  // 6. Restore stashed safe tokens
  return text.replace(/\u0000TOK(\d+)\u0000/g, (_m, idxStr: string) => tokens[Number(idxStr)] ?? "");
}

/**
 * Pure, dependency-free, strictly XSS-safe Markdown-to-HTML renderer supporting:
 * fenced code blocks, headings, GFM tables, lists, blockquotes, horizontal rules, and paragraphs.
 */
export function renderMarkdownToSafeHtml(rawMarkdown: string): string {
  const normalized = rawMarkdown.replace(/\r\n/g, "\n").trim();
  if (!normalized) return `<p class="muted">(empty)</p>`;

  const lines = normalized.split("\n");
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = /^(`{3,}|~{3,})([^\n]*)$/.exec(trimmed);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1]![0]!;
      const fenceLen = fenceMatch[1]!.length;
      const lang = (fenceMatch[2] ?? "").trim().split(/\s+/)[0] ?? "";
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const closeLine = lines[i]!.trim();
        if (
          closeLine.startsWith(fenceChar.repeat(fenceLen)) &&
          new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`).test(closeLine)
        ) {
          i += 1;
          break;
        }
        codeLines.push(lines[i]!);
        i += 1;
      }
      const safeLang = escapeHtml(lang || "text");
      const safeCode = escapeHtml(codeLines.join("\n"));
      out.push(
        `<div class="code-wrap"><div class="code-head"><span class="code-lang">${safeLang}</span><button type="button" class="copy-code-btn">Copy</button></div><pre><code>${safeCode}</code></pre></div>`,
      );
      continue;
    }

    // Heading
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = Math.min(6, Math.max(2, headingMatch[1]!.length + 1));
      out.push(`<h${level} class="md-h">${renderInlineMarkdownSafe(headingMatch[2]!)}</h${level}>`);
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) {
      out.push("<hr>");
      i += 1;
      continue;
    }

    // GFM Table
    if (
      trimmed.includes("|") &&
      i + 1 < lines.length &&
      /^\s*\|?\s*:?-{3,}:?(?:\s*\|\s*:?-{3,}:?)+\s*\|?\s*$/.test(lines[i + 1]!)
    ) {
      const splitCells = (row: string): string[] =>
        row
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => c.trim());
      const headers = splitCells(line);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i]!.trim().includes("|") && lines[i]!.trim() !== "") {
        bodyRows.push(splitCells(lines[i]!));
        i += 1;
      }
      const thead = headers.map((h) => `<th>${renderInlineMarkdownSafe(h)}</th>`).join("");
      const tbody = bodyRows
        .map(
          (row) =>
            `<tr>${headers
              .map((_, idx) => `<td>${renderInlineMarkdownSafe(row[idx] ?? "")}</td>`)
              .join("")}</tr>`,
        )
        .join("");
      out.push(
        `<div class="table-wrap"><table><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table></div>`,
      );
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith(">")) {
        quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ""));
        i += 1;
      }
      out.push(
        `<blockquote>${quoteLines.map((ql) => `<p>${renderInlineMarkdownSafe(ql)}</p>`).join("")}</blockquote>`,
      );
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*[-*+]\s+/, ""));
        i += 1;
      }
      out.push(
        `<ul>${items.map((item) => `<li>${renderInlineMarkdownSafe(item)}</li>`).join("")}</ul>`,
      );
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*\d+\.\s+/, ""));
        i += 1;
      }
      out.push(
        `<ol>${items.map((item) => `<li>${renderInlineMarkdownSafe(item)}</li>`).join("")}</ol>`,
      );
      continue;
    }

    // Paragraph (coalesce contiguous plain lines)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() !== "" &&
      !/^(`{3,}|~{3,})/.test(lines[i]!.trim()) &&
      !/^#{1,6}\s+/.test(lines[i]!.trim()) &&
      !/^>\s?/.test(lines[i]!.trim()) &&
      !/^[-*+]\s+/.test(lines[i]!.trim()) &&
      !/^\d+\.\s+/.test(lines[i]!.trim()) &&
      !/^(?:[-*_]\s*){3,}$/.test(lines[i]!.trim())
    ) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    out.push(`<p>${paraLines.map((pl) => renderInlineMarkdownSafe(pl)).join("<br>")}</p>`);
  }

  return out.join("\n");
}

interface TurnBucket {
  turnIndex: number;
  generationIndex: number;
  sessionId: string;
  anchorId: string;
  firstAt: number;
  lastAt: number;
  events: ExportedAuditEvent[];
  preview: string;
  hasFinal: boolean;
  hasError: boolean;
  toolCount: number;
}

function extractPreviewLine(text: string): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (!single) return "(empty)";
  return single.length > 56 ? `${single.slice(0, 55)}…` : single;
}

function safeJsonPretty(value: unknown, redactText: (s: string | null | undefined) => string): string {
  try {
    const serialized = typeof value === "string" ? value : JSON.stringify(value ?? {}, null, 2);
    return redactText(serialized).slice(0, 6000);
  } catch {
    return redactText(String(value ?? "")).slice(0, 6000);
  }
}

const STATIC_REPLAY_CSS = `
:root, [data-theme="light"] {
  color-scheme: light;
  --bg: #f8fafc;
  --surface: #ffffff;
  --surface-subtle: #f1f5f9;
  --surface-code: #0f172a;
  --fg-code: #e2e8f0;
  --fg: #0f172a;
  --fg-secondary: #334155;
  --fg-muted: #64748b;
  --border: #e2e8f0;
  --border-strong: #cbd5e1;
  --accent: #2563eb;
  --accent-soft: #eff6ff;
  --ok: #15803d;
  --ok-soft: #dcfce7;
  --err: #b91c1c;
  --err-soft: #fee2e2;
  --warn: #b45309;
  --warn-soft: #fef3c7;
  --user-bg: #eff6ff;
  --user-border: #bfdbfe;
  --shadow: 0 1px 2px rgba(15, 23, 42, 0.05);
}
[data-theme="dark"] {
  color-scheme: dark;
  --bg: #0b0f17;
  --surface: #131926;
  --surface-subtle: #1a2233;
  --surface-code: #090d14;
  --fg-code: #e2e8f0;
  --fg: #f1f5f9;
  --fg-secondary: #cbd5e1;
  --fg-muted: #94a3b8;
  --border: #243045;
  --border-strong: #334155;
  --accent: #60a5fa;
  --accent-soft: rgba(59, 130, 246, 0.16);
  --ok: #4ade80;
  --ok-soft: rgba(34, 197, 94, 0.16);
  --err: #f87171;
  --err-soft: rgba(239, 68, 68, 0.16);
  --warn: #fbbf24;
  --warn-soft: rgba(245, 158, 11, 0.16);
  --user-bg: rgba(37, 99, 235, 0.14);
  --user-border: rgba(96, 165, 250, 0.35);
  --shadow: 0 1px 3px rgba(0, 0, 0, 0.35);
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: var(--bg);
  color: var(--fg);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", Roboto, sans-serif;
  font-size: 14px;
  line-height: 1.65;
  -webkit-font-smoothing: antialiased;
}
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace; }
.topbar {
  position: sticky;
  top: 0;
  z-index: 20;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
  padding: 12px 20px;
  box-shadow: var(--shadow);
}
.topbar-row {
  max-width: 1260px;
  margin: 0 auto;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}
.title-wrap { min-width: 0; flex: 1 1 360px; }
.title-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--accent);
  background: var(--accent-soft);
  padding: 2px 8px;
  border-radius: 999px;
  margin-bottom: 5px;
}
h1.session-title {
  margin: 0;
  font-size: 19px;
  line-height: 1.3;
  font-weight: 700;
  color: var(--fg);
  word-break: break-word;
}
.topbar-controls { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
.btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 11px;
  border-radius: 8px;
  border: 1px solid var(--border-strong);
  background: var(--surface-subtle);
  color: var(--fg);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.btn:hover { border-color: var(--accent); color: var(--accent); }
.telemetry-strip {
  max-width: 1260px;
  margin: 10px auto 0;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(132px, 1fr));
  gap: 8px;
}
.metric-pill {
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 6px 10px;
  min-width: 0;
}
.metric-label { font-size: 11px; color: var(--fg-muted); display: block; }
.metric-value {
  font-size: 12.5px;
  font-weight: 650;
  color: var(--fg);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  display: block;
}
.layout {
  max-width: 1260px;
  margin: 18px auto 48px;
  padding: 0 20px;
  display: grid;
  grid-template-columns: 270px minmax(0, 1fr);
  gap: 20px;
  align-items: start;
}
.toc-panel {
  position: sticky;
  top: 138px;
  max-height: calc(100vh - 156px);
  overflow-y: auto;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 12px;
  box-shadow: var(--shadow);
}
.toc-details > summary {
  list-style: none;
  cursor: pointer;
  font-size: 12.5px;
  font-weight: 700;
  color: var(--fg);
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--border);
}
.toc-filters {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 0;
  border-bottom: 1px solid var(--border);
  font-size: 12px;
  color: var(--fg-secondary);
}
.toc-filters label { display: flex; align-items: center; gap: 7px; cursor: pointer; user-select: none; }
.toc-list {
  list-style: none;
  margin: 10px 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.toc-link {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 7px;
  border-radius: 6px;
  color: var(--fg-secondary);
  text-decoration: none;
  font-size: 12px;
  line-height: 1.35;
}
.toc-link:hover { background: var(--surface-subtle); color: var(--accent); }
.toc-turn-tag {
  font-size: 10.5px;
  font-weight: 700;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--surface-subtle);
  color: var(--fg-muted);
  flex-shrink: 0;
}
.toc-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.stream { min-width: 0; display: flex; flex-direction: column; gap: 16px; }
.gen-banner {
  background: var(--surface);
  border: 1px solid var(--border-strong);
  border-left: 4px solid var(--accent);
  border-radius: 10px;
  padding: 12px 14px;
}
.gen-banner h2 { margin: 0 0 4px; font-size: 14px; }
.gen-meta { font-size: 12px; color: var(--fg-muted); }
.continuity-brief {
  margin-top: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--surface-subtle);
  font-size: 12.5px;
}
.turn-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 14px 16px;
  box-shadow: var(--shadow);
  scroll-margin-top: 140px;
}
.turn-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 10px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--border);
  font-size: 12px;
  color: var(--fg-muted);
}
.turn-badge {
  font-weight: 700;
  color: var(--fg);
  background: var(--surface-subtle);
  padding: 2px 8px;
  border-radius: 6px;
}
.msg-block { margin: 10px 0; }
.msg-block.user-msg {
  background: var(--user-bg);
  border: 1px solid var(--user-border);
  border-radius: 10px;
  padding: 10px 13px;
}
.msg-role {
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--fg-muted);
  margin-bottom: 5px;
}
.tool-card {
  margin: 8px 0;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface-subtle);
  overflow: hidden;
}
.tool-card > summary {
  cursor: pointer;
  padding: 7px 11px;
  font-size: 12px;
  font-weight: 600;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  user-select: none;
}
.tool-card-body {
  padding: 8px 11px 10px;
  border-top: 1px solid var(--border);
  background: var(--surface);
}
.tool-card pre {
  margin: 0;
  padding: 10px;
  border-radius: 6px;
  background: var(--surface-code);
  color: var(--fg-code);
  font-size: 12px;
  overflow-x: auto;
  white-space: pre-wrap;
  word-break: break-word;
}
.status-pill {
  font-size: 10.5px;
  font-weight: 700;
  padding: 1px 7px;
  border-radius: 999px;
}
.status-ok { background: var(--ok-soft); color: var(--ok); }
.status-err { background: var(--err-soft); color: var(--err); }
.status-call { background: var(--accent-soft); color: var(--accent); }
.checkpoint-pill {
  margin: 8px 0;
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px dashed var(--border-strong);
  font-size: 12px;
  color: var(--fg-secondary);
  background: var(--surface-subtle);
}
.error-card {
  margin: 8px 0;
  padding: 9px 12px;
  border-radius: 8px;
  border: 1px solid var(--err);
  background: var(--err-soft);
  color: var(--err);
  font-size: 12.5px;
}
.md-body p { margin: 0 0 9px; }
.md-body p:last-child { margin-bottom: 0; }
.md-body .md-h { margin: 14px 0 6px; font-weight: 700; line-height: 1.35; }
.md-body ul, .md-body ol { margin: 6px 0 10px; padding-left: 22px; }
.md-body li { margin: 3px 0; }
.md-body blockquote {
  margin: 8px 0;
  padding: 6px 12px;
  border-left: 3px solid var(--accent);
  background: var(--surface-subtle);
  border-radius: 0 6px 6px 0;
  color: var(--fg-secondary);
}
.md-body code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.9em;
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 1px 5px;
}
.md-body a { color: var(--accent); text-decoration: underline; }
.code-wrap {
  margin: 8px 0;
  border-radius: 8px;
  overflow: hidden;
  border: 1px solid var(--border);
}
.code-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 10px;
  background: #1e293b;
  color: #cbd5e1;
  font-size: 11px;
}
.copy-code-btn {
  border: 1px solid rgba(255,255,255,0.2);
  background: transparent;
  color: #e2e8f0;
  font-size: 10.5px;
  padding: 2px 7px;
  border-radius: 4px;
  cursor: pointer;
}
.code-wrap pre {
  margin: 0;
  padding: 11px 12px;
  background: var(--surface-code);
  color: var(--fg-code);
  font-size: 12px;
  line-height: 1.5;
  overflow-x: auto;
}
.code-wrap pre code { background: transparent; border: none; padding: 0; color: inherit; }
.table-wrap { overflow-x: auto; margin: 10px 0; }
table { border-collapse: collapse; width: 100%; font-size: 12.5px; }
th, td { border: 1px solid var(--border); padding: 6px 9px; text-align: left; }
th { background: var(--surface-subtle); font-weight: 650; }
.inline-img { max-width: 100%; height: auto; border-radius: 8px; border: 1px solid var(--border); }
.ext-img-badge {
  display: inline-block;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  font-size: 11.5px;
  color: var(--fg-muted);
}
.muted { color: var(--fg-muted); }
body.hide-tools .tool-card { display: none !important; }
body.only-final .user-msg,
body.only-final .tool-card,
body.only-final .checkpoint-pill { display: none !important; }
body.only-final .turn-card[data-has-final="false"] { display: none !important; }
@media (max-width: 900px) {
  .layout { grid-template-columns: 1fr; }
  .toc-panel { position: static; max-height: none; }
}
@media print {
  :root, [data-theme="dark"], [data-theme="light"] {
    --bg: #ffffff;
    --surface: #ffffff;
    --surface-subtle: #f8fafc;
    --fg: #111827;
    --fg-secondary: #374151;
    --fg-muted: #6b7280;
    --border: #d1d5db;
    --border-strong: #9ca3af;
    --shadow: none;
  }
  .topbar { position: static; box-shadow: none; }
  .topbar-controls, .toc-panel, .copy-code-btn { display: none !important; }
  .layout { display: block; padding: 0; margin: 12px 0; }
  .turn-card, .gen-banner { break-inside: avoid; page-break-inside: avoid; margin-bottom: 12px; }
}
`;

// 100% static script with ZERO interpolated user/session data -> structurally immune to script injection
const STATIC_REPLAY_JS = `
(function () {
  var root = document.documentElement;
  var themeBtn = document.getElementById("replay-theme-toggle");
  var showToolsCb = document.getElementById("filter-show-tools");
  var onlyFinalCb = document.getElementById("filter-only-final");
  var expandToolsCb = document.getElementById("filter-expand-tools");

  function applyTheme(next) {
    var mode = next === "dark" ? "dark" : "light";
    root.setAttribute("data-theme", mode);
    if (themeBtn) {
      themeBtn.setAttribute("aria-pressed", mode === "dark" ? "true" : "false");
      themeBtn.textContent = mode === "dark" ? "Light Mode" : "Dark Mode";
    }
  }

  if (themeBtn) {
    themeBtn.addEventListener("click", function () {
      var cur = root.getAttribute("data-theme") === "dark" ? "dark" : "light";
      applyTheme(cur === "dark" ? "light" : "dark");
    });
  }

  if (showToolsCb) {
    showToolsCb.addEventListener("change", function () {
      document.body.classList.toggle("hide-tools", !showToolsCb.checked);
    });
  }

  if (onlyFinalCb) {
    onlyFinalCb.addEventListener("change", function () {
      document.body.classList.toggle("only-final", onlyFinalCb.checked);
    });
  }

  if (expandToolsCb) {
    expandToolsCb.addEventListener("change", function () {
      var cards = document.querySelectorAll("details.tool-card");
      for (var i = 0; i < cards.length; i++) {
        cards[i].open = expandToolsCb.checked;
      }
    });
  }

  var copyBtns = document.querySelectorAll(".copy-code-btn");
  for (var j = 0; j < copyBtns.length; j++) {
    copyBtns[j].addEventListener("click", function (evt) {
      var btn = evt.currentTarget;
      var wrap = btn && btn.closest ? btn.closest(".code-wrap") : null;
      var codeEl = wrap ? wrap.querySelector("pre code") : null;
      var text = codeEl ? codeEl.textContent || "" : "";
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () {
          btn.textContent = "Copied";
          setTimeout(function () { btn.textContent = "Copy"; }, 1400);
        }).catch(function () {});
      }
    });
  }
})();
`;

/**
 * Renders a self-contained, zero-network, strictly XSS-safe, secret-redacted
 * interactive HTML5 session replay report.
 */
export function renderSessionHtmlReport(input: RenderSessionHtmlReportInput): string {
  const { sessions, events, tokenSummary, estimatedCostUsd, exportedAt, redactText } = input;
  const primary = sessions[sessions.length - 1] ?? sessions[0]!;
  const safeTitle = redactText(primary.title ?? primary.sessionId) || primary.sessionId;
  const safeBotName = redactText(primary.botName || primary.botId);
  const safeProvider = redactText(primary.provider);
  const safeModel = redactText(primary.model);
  const safeBranch = primary.branchName ? redactText(primary.branchName) : null;
  const totalTurns = sessions.reduce((acc, s) => acc + s.turnCount, 0);
  const cacheHitPct = computeCacheHitPct(tokenSummary);

  // Compute total duration from event timestamps or session bounds
  const timestamps = events.map((e) => e.createdAt).filter((n) => Number.isFinite(n) && n > 0);
  const minTs = timestamps.length > 0 ? Math.min(...timestamps) : (sessions[0]?.createdAt ?? 0);
  const maxTs = timestamps.length > 0 ? Math.max(...timestamps) : primary.updatedAt;
  const durationMs = minTs > 0 && maxTs >= minTs ? maxTs - minTs : null;

  // Group events by session -> turnIndex preserving chronological order
  const eventsBySession = new Map<string, ExportedAuditEvent[]>();
  for (const ev of events) {
    const list = eventsBySession.get(ev.sessionId) ?? [];
    list.push(ev);
    eventsBySession.set(ev.sessionId, list);
  }

  const allTurnBuckets: TurnBucket[] = [];
  const sectionsHtml: string[] = [];

  for (const sm of sessions) {
    if (sessions.length > 1) {
      const genReason = sm.rolloverReason ? ` · Rollover: ${escapeHtml(redactText(sm.rolloverReason))}` : "";
      const briefHtml = sm.continuityBrief
        ? `<div class="continuity-brief md-body"><strong>Continuity Brief</strong>${renderMarkdownToSafeHtml(redactText(sm.continuityBrief))}</div>`
        : "";
      sectionsHtml.push(
        `<section class="gen-banner" data-generation="${sm.generationIndex}"><h2>Generation ${sm.generationIndex} — <span class="mono">${escapeHtml(redactText(sm.sessionId))}</span></h2><div class="gen-meta">${escapeHtml(redactText(sm.provider))} / ${escapeHtml(redactText(sm.model))} · ${sm.turnCount} turns${genReason}</div>${briefHtml}</section>`,
      );
    }

    const sessEvents = eventsBySession.get(sm.sessionId) ?? [];
    const bucketsByTurn = new Map<number, TurnBucket>();
    const orderedBuckets: TurnBucket[] = [];

    for (const ev of sessEvents) {
      if (
        ev.kind !== "user_msg" &&
        ev.kind !== "child_report" &&
        ev.kind !== "tool_call" &&
        ev.kind !== "tool_result" &&
        ev.kind !== "assistant_final" &&
        ev.kind !== "checkpoint" &&
        ev.kind !== "error"
      ) {
        continue;
      }
      let bucket = bucketsByTurn.get(ev.turnIndex);
      if (!bucket) {
        bucket = {
          turnIndex: ev.turnIndex,
          generationIndex: sm.generationIndex,
          sessionId: sm.sessionId,
          anchorId: `turn-g${sm.generationIndex}-t${ev.turnIndex}`,
          firstAt: ev.createdAt,
          lastAt: ev.createdAt,
          events: [],
          preview: `Turn #${ev.turnIndex}`,
          hasFinal: false,
          hasError: false,
          toolCount: 0,
        };
        bucketsByTurn.set(ev.turnIndex, bucket);
        orderedBuckets.push(bucket);
      }
      bucket.events.push(ev);
      if (ev.createdAt < bucket.firstAt) bucket.firstAt = ev.createdAt;
      if (ev.createdAt > bucket.lastAt) bucket.lastAt = ev.createdAt;
      const p =
        ev.payload && typeof ev.payload === "object" && !Array.isArray(ev.payload)
          ? (ev.payload as Record<string, unknown>)
          : {};
      if (ev.kind === "user_msg" && typeof p.text === "string" && p.text.trim()) {
        bucket.preview = extractPreviewLine(redactText(p.text));
      } else if (ev.kind === "child_report" && bucket.preview === `Turn #${ev.turnIndex}`) {
        const txt = typeof p.text === "string" ? p.text : "";
        bucket.preview = txt ? extractPreviewLine(redactText(txt)) : `Child Report #${ev.turnIndex}`;
      } else if (ev.kind === "assistant_final") {
        bucket.hasFinal = true;
      } else if (ev.kind === "error") {
        bucket.hasError = true;
      } else if (ev.kind === "tool_call" || ev.kind === "tool_result") {
        bucket.toolCount += 1;
      }
    }

    const toolNamesByCallId = new Map<string, string>();
    for (const bucket of orderedBuckets) {
      allTurnBuckets.push(bucket);
      const turnBlocks: string[] = [];
      for (const ev of bucket.events) {
        const p =
          ev.payload && typeof ev.payload === "object" && !Array.isArray(ev.payload)
            ? (ev.payload as Record<string, unknown>)
            : {};
        if (ev.kind === "user_msg" || ev.kind === "child_report") {
          const roleLabel = ev.kind === "child_report" ? "Child Report" : "User";
          const rawText = typeof p.text === "string" ? p.text : JSON.stringify(p);
          const safeMd = renderMarkdownToSafeHtml(redactText(rawText));
          turnBlocks.push(
            `<div class="msg-block user-msg"><div class="msg-role">${roleLabel}</div><div class="md-body">${safeMd}</div></div>`,
          );
        } else if (ev.kind === "tool_call") {
          const callId = typeof p.callId === "string" ? p.callId : "";
          const toolName = redactText(typeof p.name === "string" ? p.name : "tool");
          if (callId) toolNamesByCallId.set(callId, toolName);
          const argsText = safeJsonPretty(p.input, redactText);
          turnBlocks.push(
            `<details class="tool-card" data-tool-kind="call"><summary><span>Tool Call: <code class="mono">${escapeHtml(toolName)}</code></span><span class="status-pill status-call">CALL</span></summary><div class="tool-card-body"><pre class="mono">${escapeHtml(argsText)}</pre></div></details>`,
          );
        } else if (ev.kind === "tool_result") {
          const callId = typeof p.callId === "string" ? p.callId : "";
          const toolName = redactText((callId ? toolNamesByCallId.get(callId) : undefined) ?? (typeof p.name === "string" ? p.name : "tool"));
          const isError = Boolean(p.isError);
          const dur = ev.durationMs ?? (typeof p.durationMs === "number" ? p.durationMs : null);
          const durLabel = dur !== null ? ` · ${formatDuration(dur)}` : "";
          const outText =
            typeof p.output === "string"
              ? redactText(p.output).slice(0, 8000)
              : safeJsonPretty(p.output, redactText);
          turnBlocks.push(
            `<details class="tool-card" data-tool-kind="result"><summary><span>Tool Result: <code class="mono">${escapeHtml(toolName)}</code>${escapeHtml(durLabel)}</span><span class="status-pill ${isError ? "status-err" : "status-ok"}">${isError ? "ERROR" : "OK"}</span></summary><div class="tool-card-body"><pre class="mono">${escapeHtml(outText || "(empty)")}</pre></div></details>`,
          );
        } else if (ev.kind === "assistant_final") {
          const rawText = typeof p.finalText === "string" ? p.finalText : "";
          const safeMd = renderMarkdownToSafeHtml(redactText(rawText));
          turnBlocks.push(
            `<div class="msg-block assistant-msg"><div class="msg-role">Assistant</div><div class="md-body">${safeMd}</div></div>`,
          );
        } else if (ev.kind === "checkpoint") {
          const oid = redactText(typeof p.commitOid === "string" ? p.commitOid.slice(0, 12) : "");
          const files = typeof p.filesChanged === "number" ? ` · ${p.filesChanged} files changed` : "";
          turnBlocks.push(
            `<div class="checkpoint-pill mono">Checkpoint Turn ${ev.turnIndex}: ${escapeHtml(oid)}${escapeHtml(files)}</div>`,
          );
        } else if (ev.kind === "error") {
          const code = redactText(typeof p.code === "string" ? p.code : "ERROR");
          const msg = redactText(typeof p.message === "string" ? p.message : "");
          turnBlocks.push(
            `<div class="error-card"><strong>Error (${escapeHtml(code)}):</strong> ${escapeHtml(msg)}</div>`,
          );
        }
      }

      const turnDur = bucket.lastAt > bucket.firstAt ? formatDuration(bucket.lastAt - bucket.firstAt) : null;
      const turnMeta = [
        formatTimestamp(bucket.firstAt),
        turnDur ? `Duration ${turnDur}` : null,
        bucket.toolCount > 0 ? `${bucket.toolCount} tool events` : null,
      ]
        .filter(Boolean)
        .join(" · ");

      sectionsHtml.push(
        `<article class="turn-card" id="${escapeHtml(bucket.anchorId)}" data-turn-index="${bucket.turnIndex}" data-generation="${bucket.generationIndex}" data-has-final="${bucket.hasFinal ? "true" : "false"}"><header class="turn-header"><span class="turn-badge mono">${sessions.length > 1 ? `G${bucket.generationIndex} · ` : ""}Turn #${bucket.turnIndex}</span><span>${escapeHtml(turnMeta)}</span></header>${turnBlocks.join("\n")}</article>`,
      );
    }
  }

  const tocItemsHtml =
    allTurnBuckets.length > 0
      ? allTurnBuckets
          .map(
            (b) =>
              `<li><a class="toc-link" href="#${escapeHtml(b.anchorId)}"><span class="toc-turn-tag mono">${sessions.length > 1 ? `G${b.generationIndex}·` : ""}T${b.turnIndex}</span><span class="toc-text">${escapeHtml(b.preview)}</span></a></li>`,
          )
          .join("\n")
      : `<li class="muted" style="font-size:12px;padding:4px 6px;">No recorded turns</li>`;

  const emptyStreamHtml =
    sectionsHtml.length > 0
      ? sectionsHtml.join("\n")
      : `<div class="turn-card"><p class="muted">This session has no persisted conversation events yet.</p></div>`;

  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="light">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${HTML_REPORT_CSP}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(safeTitle)} — Nous Session Replay</title>
  <style>${STATIC_REPLAY_CSS}</style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-row">
      <div class="title-wrap">
        <div class="title-badge">Nous Offline Replay · Zero-Network · Redacted</div>
        <h1 class="session-title">${escapeHtml(safeTitle)}</h1>
      </div>
      <div class="topbar-controls">
        <button type="button" id="replay-theme-toggle" data-testid="replay-theme-toggle" class="btn" aria-pressed="false">Dark Mode</button>
      </div>
    </div>
    <section class="telemetry-strip" aria-label="Session telemetry">
      <div class="metric-pill">
        <span class="metric-label">Bot</span>
        <span class="metric-value" title="${escapeHtml(safeBotName)}">${escapeHtml(safeBotName)}</span>
      </div>
      <div class="metric-pill">
        <span class="metric-label">Provider / Model</span>
        <span class="metric-value mono" title="${escapeHtml(`${safeProvider} / ${safeModel}`)}">${escapeHtml(`${safeProvider} / ${safeModel}`)}</span>
      </div>
      <div class="metric-pill">
        <span class="metric-label">Turns / Generations</span>
        <span class="metric-value mono">${Math.max(totalTurns, allTurnBuckets.length)} turns · ${sessions.length} gen</span>
      </div>
      <div class="metric-pill">
        <span class="metric-label">Tokens (In / Cached / Out)</span>
        <span class="metric-value mono">${formatNumber(tokenSummary.grossInput)} / ${formatNumber(tokenSummary.cachedInput)} / ${formatNumber(tokenSummary.output)}</span>
      </div>
      <div class="metric-pill">
        <span class="metric-label">Cache Hit Ratio</span>
        <span class="metric-value mono">${cacheHitPct}%</span>
      </div>
      <div class="metric-pill">
        <span class="metric-label">Duration / Est. Cost</span>
        <span class="metric-value mono">${escapeHtml(formatDuration(durationMs))} · ${escapeHtml(formatUsd(estimatedCostUsd))}</span>
      </div>
      ${
        safeBranch
          ? `<div class="metric-pill"><span class="metric-label">Branch</span><span class="metric-value mono" title="${escapeHtml(safeBranch)}">${escapeHtml(safeBranch)}</span></div>`
          : ""
      }
      <div class="metric-pill">
        <span class="metric-label">Exported At</span>
        <span class="metric-value mono">${escapeHtml(formatTimestamp(exportedAt))}</span>
      </div>
    </section>
  </header>

  <div class="layout">
    <aside class="toc-panel" aria-label="Table of contents and filters">
      <details class="toc-details" open>
        <summary>目录与筛选 (${allTurnBuckets.length})</summary>
        <div class="toc-filters">
          <label><input type="checkbox" id="filter-show-tools" checked> 显示工具调用</label>
          <label><input type="checkbox" id="filter-only-final"> 仅看最终回复</label>
          <label><input type="checkbox" id="filter-expand-tools"> 展开全部工具</label>
        </div>
        <ul class="toc-list">
          ${tocItemsHtml}
        </ul>
      </details>
    </aside>

    <main class="stream" id="replay-stream">
      ${emptyStreamHtml}
    </main>
  </div>

  <script>${STATIC_REPLAY_JS}</script>
</body>
</html>
`;
}
