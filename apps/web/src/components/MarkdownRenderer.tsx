import { isValidElement, useMemo, useState, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import { toast } from "sonner";
import { Check, Copy, ExternalLink, Globe, Send } from "lucide-react";
import { extractMessageSegments } from "../lib/inline-visuals.js";
import {
  extractOutboundDrafts,
  stabilizeStreamingMarkdown,
  type OutboundDraftItem,
} from "../lib/chat-stream.js";
import { copyTextToClipboard } from "../lib/platform.js";
import { isTauriDesktop, openExternalUrl } from "../lib/tauri-bridge.js";
import { InlineVisualCard } from "./InlineVisualCard.js";

export interface ClickableFileRef {
  /** Normalized filesystem path (`file://` stripped, Windows drive preserved, `./` stripped for relative). */
  path: string;
  /** True when `path` is an absolute POSIX (`/foo/...`) or Windows (`C:/foo/...`) path. */
  isAbsolute: boolean;
  /** Optional 1-indexed start line number (`#L12`, `#L12-L34`, `:42`). */
  startLine?: number;
  /** Optional 1-indexed end line number (`#L12-L34`, `#L12-34`). */
  endLine?: number;
}

export interface MarkdownRendererProps {
  content: string;
  eventId: string;
  streaming?: boolean;
  theme?: "light" | "dark";
  /** Optional click handler for repository or local file paths in links or inline code. */
  onFileClick?: (filePath: string) => void;
  /** Optional click handler for opening `http(s)://` URLs directly in the Inspector Web Preview tab. */
  onWebPreviewClick?: (url: string) => void;
}

export const WEB_PREVIEW_DISPATCH_PREFIX = "nous-web-preview:";

const KNOWN_ROOT_FILENAMES = new Set([
  "package.json",
  "tsconfig.json",
  "cargo.toml",
  "cargo.lock",
  "readme.md",
  "agents.md",
  "dockerfile",
  "makefile",
  "license",
  "pnpm-workspace.yaml",
  "pnpm-lock.yaml",
  ".gitignore",
  ".env.example",
  "vite.config.ts",
  "vitest.config.ts",
]);

const RELATIVE_FILE_EXT_PATH_RE =
  /^(?:\.?\/)?(?:[a-zA-Z0-9._@-]+\/)+[a-zA-Z0-9._@-]+\.[a-zA-Z0-9]{1,12}$/;

const DISALLOWED_SCHEMES_RE =
  /^(?:https?|mailto|javascript|data|vbscript|blob|tel|nous-visual|nous-app|tauri|about|ftp):/i;

const INTERNAL_PSEUDO_HOSTS = new Set([
  "tauri.localhost",
  "nous-visual.localhost",
  "nous-app.localhost",
]);

function isInternalPseudoHost(host: string): boolean {
  const lower = host.toLowerCase();
  if (INTERNAL_PSEUDO_HOSTS.has(lower)) return true;
  return (
    lower.endsWith(".tauri.localhost") ||
    lower.endsWith(".nous-visual.localhost") ||
    lower.endsWith(".nous-app.localhost")
  );
}

/**
 * Validates that `raw` is a safe `http://` or `https://` URL (rejecting `javascript:`, `data:`,
 * `vbscript:`, `file:`, and internal Tauri/custom-scheme pseudo-hosts).
 */
export function isPreviewableHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096 || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname || isInternalPseudoHost(parsed.hostname)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Returns `true` for local loopback preview URLs (`http://localhost:*`, `http://127.0.0.1:*`, `http://[::1]:*`)
 * that should open smoothly inside the built-in Inspector Webpage Preview tab on a single click.
 */
export function isLocalDevPreviewUrl(raw: string): boolean {
  const valid = isPreviewableHttpUrl(raw);
  if (!valid) return false;
  try {
    const parsed = new URL(valid);
    const host = parsed.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
  } catch {
    return false;
  }
}

export function encodeWebPreviewDispatch(url: string): string | null {
  const valid = isPreviewableHttpUrl(url);
  return valid ? `${WEB_PREVIEW_DISPATCH_PREFIX}${valid}` : null;
}

export function decodeWebPreviewDispatch(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith(WEB_PREVIEW_DISPATCH_PREFIX)) return null;
  return isPreviewableHttpUrl(trimmed.slice(WEB_PREVIEW_DISPATCH_PREFIX.length));
}

function parseLineRangeSuffix(input: string): {
  base: string;
  startLine?: number;
  endLine?: number;
} {
  let base = input;
  let startLine: number | undefined;
  let endLine: number | undefined;

  // Match `#L12`, `#L12-L34`, `#L12-34`
  const hashLineMatch = /#L(\d+)(?:-L?(\d+))?$/i.exec(base);
  if (hashLineMatch) {
    const s = Number(hashLineMatch[1]);
    const e = hashLineMatch[2] ? Number(hashLineMatch[2]) : undefined;
    if (Number.isFinite(s) && s >= 1) {
      startLine = Math.trunc(s);
      if (e !== undefined && Number.isFinite(e) && e >= 1) {
        endLine = Math.max(startLine, Math.trunc(e));
      }
    }
    base = base.slice(0, hashLineMatch.index);
    return {
      base,
      ...(startLine !== undefined ? { startLine } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
    };
  }

  // Strip non-line hash fragment on `file://` URLs (e.g. `file:///docs/a.md#section`)
  const hashIdx = base.indexOf("#");
  if (hashIdx > 0 && /^file:\/\//i.test(base)) {
    base = base.slice(0, hashIdx);
  }

  // Match `:42`, `:42:10`, or `:42-50` while preserving Windows drive letter `C:`
  const colonMatch = /:(\d+)(?:(?:-(\d+))|(?::\d+))?$/.exec(base);
  if (colonMatch && colonMatch.index > 1) {
    const s = Number(colonMatch[1]);
    const e = colonMatch[2] ? Number(colonMatch[2]) : undefined;
    if (Number.isFinite(s) && s >= 1) {
      startLine = Math.trunc(s);
      if (e !== undefined && Number.isFinite(e) && e >= 1) {
        endLine = Math.max(startLine, Math.trunc(e));
      }
    }
    base = base.slice(0, colonMatch.index);
  }

  return {
    base,
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
  };
}

function hasFileLikeBasename(filePath: string, allowBareKnownFiles: boolean): boolean {
  const clean = filePath.replace(/[\\/]+$/, "");
  const sepIdx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  const name = sepIdx >= 0 ? clean.slice(sepIdx + 1) : clean;
  if (!name || name === "." || name === "..") return false;
  if (/\.[a-zA-Z0-9]{1,12}$/.test(name)) return true;
  if (allowBareKnownFiles && KNOWN_ROOT_FILENAMES.has(name.toLowerCase())) return true;
  return false;
}

/**
 * Parses a clickable file reference from Markdown `href` or inline code span.
 * Supports:
 * - `file:///abs/path/to/file.md#L12-L34` (POSIX, Windows `file:///C:/...`, and percent-encoded paths)
 * - Absolute POSIX paths (`/path/to/file.ts:42`, `/path/to/file.ts#L10-L20`)
 * - Absolute Windows paths (`C:/path/to/file.ts#L10`, `C:\path\to\file.ts:42`)
 * - Repository-relative workspace paths (`apps/web/src/App.tsx#L50`, `./pkg/a.ts:12`, `Cargo.toml`)
 * Strictly rejects `javascript:`, `data:`, `vbscript:`, `http(s):`, `..` traversal, and protocol-relative `//host`.
 */
export function parseClickableFileRef(
  raw: string,
  opts?: { allowBareKnownFiles?: boolean },
): ClickableFileRef | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1024 || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  if (trimmed.startsWith("#")) return null;
  if (DISALLOWED_SCHEMES_RE.test(trimmed)) return null;

  const allowBareKnownFiles = opts?.allowBareKnownFiles !== false;
  const { base, startLine, endLine } = parseLineRangeSuffix(trimmed);
  if (!base) return null;

  // 1. `file://` URL (POSIX `/abs/...`, `file://localhost/...`, Windows `file:///C:/...`)
  if (/^file:\/\//i.test(base)) {
    // Strip optional query string before decoding pathname
    const withoutQuery = base.split("?")[0] ?? base;
    let rawRest = withoutQuery.replace(/^file:\/\//i, "");
    if (rawRest.toLowerCase().startsWith("localhost/")) {
      rawRest = rawRest.slice("localhost".length);
    } else if (!rawRest.startsWith("/")) {
      // Reject remote/UNC hostnames like `file://evil.example.com/share/a.txt`
      return null;
    }

    let decoded: string;
    try {
      decoded = decodeURIComponent(rawRest);
    } catch {
      return null;
    }
    if (!decoded || /[\x00-\x1f\x7f]/.test(decoded)) return null;
    decoded = decoded.replace(/\\/g, "/");

    // Windows drive URL: `file:///C:/Users/dev/file.md` -> `C:/Users/dev/file.md`
    let normalizedPath = decoded;
    if (/^\/[a-zA-Z]:\//.test(normalizedPath)) {
      normalizedPath = normalizedPath.slice(1);
    }
    // Collapse redundant slashes while preserving leading `/` on POSIX
    normalizedPath = normalizedPath.startsWith("/")
      ? `/${normalizedPath.replace(/^\/+/, "").replace(/\/+/g, "/")}`
      : normalizedPath.replace(/\/+/g, "/");
    normalizedPath = normalizedPath.replace(/\/+$/, "");

    if (!normalizedPath || normalizedPath === "/" || /^[a-zA-Z]:$/.test(normalizedPath)) {
      return null;
    }
    const segments = normalizedPath.split("/").filter(Boolean);
    if (segments.some((seg) => seg === ".." || seg === ".")) return null;

    return {
      path: normalizedPath,
      isAbsolute: true,
      ...(startLine !== undefined ? { startLine } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
    };
  }

  // Reject any other unknown URI scheme (e.g. `custom:payload`), preserving Windows drive `C:\` / `C:/`
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(base) && !/^[a-zA-Z]:[\\/]/.test(base)) {
    return null;
  }

  // Reject whitespace in non-`file://` bare strings so prose isn't misclassified
  if (/\s/.test(base)) return null;

  // Reject protocol-relative URLs like `//cdn.example.com/app.js`
  if (base.startsWith("//") || base.startsWith("\\\\")) return null;

  // 2. Absolute Windows path (`C:/path/to/file.ts` or `C:\path\to\file.ts`)
  if (/^[a-zA-Z]:[\\/]/.test(base)) {
    const normWin = base.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/+$/, "");
    const segments = normWin.slice(3).split("/").filter(Boolean);
    if (segments.length === 0 || segments.some((seg) => seg === ".." || seg === ".")) {
      return null;
    }
    if (!hasFileLikeBasename(normWin, allowBareKnownFiles)) return null;
    return {
      path: normWin,
      isAbsolute: true,
      ...(startLine !== undefined ? { startLine } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
    };
  }

  // 3. Absolute POSIX path (`/path/to/file.ts`)
  if (base.startsWith("/")) {
    if (base.includes("\\")) return null;
    const normPosix = `/${base.replace(/^\/+/, "").replace(/\/+/g, "/")}`.replace(/\/+$/, "");
    const segments = normPosix.split("/").filter(Boolean);
    if (segments.length < 2 || segments.some((seg) => seg === ".." || seg === ".")) {
      return null;
    }
    if (!hasFileLikeBasename(normPosix, allowBareKnownFiles)) return null;
    return {
      path: normPosix,
      isAbsolute: true,
      ...(startLine !== undefined ? { startLine } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
    };
  }

  // 4. Repository-relative workspace path (`apps/web/src/App.tsx`, `./pkg/a.ts`, `Cargo.toml`)
  const relCandidate = base.replace(/^\.\//, "");
  if (!relCandidate || relCandidate.startsWith("\\") || relCandidate.includes("..") || relCandidate.includes("\\")) {
    return null;
  }
  if (
    RELATIVE_FILE_EXT_PATH_RE.test(relCandidate) ||
    (allowBareKnownFiles && KNOWN_ROOT_FILENAMES.has(relCandidate.toLowerCase()))
  ) {
    return {
      path: relCandidate,
      isAbsolute: false,
      ...(startLine !== undefined ? { startLine } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
    };
  }
  return null;
}

/**
 * Formats a parsed `ClickableFileRef` back into a string preserving `#Lstart-Lend` suffixes.
 */
export function formatClickableFileRef(
  ref: Pick<ClickableFileRef, "path" | "startLine" | "endLine">,
): string {
  if (ref.startLine && ref.endLine && ref.endLine !== ref.startLine) {
    return `${ref.path}#L${ref.startLine}-L${ref.endLine}`;
  }
  if (ref.startLine) {
    return `${ref.path}#L${ref.startLine}`;
  }
  return ref.path;
}

/**
 * Extracts a clickable file path (repo-relative, absolute POSIX/Windows, or `file://`)
 * from a link `href` or inline code span, stripping optional `:line(:col)` or `#L12(-L34)` suffixes.
 * Rejects dangerous schemes (`javascript:`, `data:`, `vbscript:`), HTTP URLs, and traversal (`..`).
 */
export function extractClickableFilePath(
  raw: string,
  opts?: { allowBareKnownFiles?: boolean },
): string | null {
  return parseClickableFileRef(raw, opts)?.path ?? null;
}

/**
 * Custom `react-markdown` URL transform that preserves validated clickable local/repo file link
 * references (`file://...`, `/abs/...`, `C:/...`, relative workspace paths) on `href` attributes
 * while delegating all other URLs (including `<img src>` and dangerous schemes like `javascript:`,
 * `data:`, `vbscript:`) to `react-markdown`'s strict `defaultUrlTransform`.
 */
export function markdownUrlTransform(url: string, key?: string): string {
  if ((!key || key === "href") && parseClickableFileRef(url, { allowBareKnownFiles: true })) {
    return url.trim();
  }
  return defaultUrlTransform(url);
}

/**
 * Removes accidental leading blank lines at the start of fenced code blocks (PR-B-3 #6).
 */
export function stripLeadingCodeBlankLines(text: string): string {
  return text.replace(/^(?:[ \t]*\r?\n)+/, "");
}

interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

function rehypeStripLeadingCodeBlankLines() {
  const visit = (node: HastNode) => {
    if (node.type === "element" && node.tagName === "pre" && Array.isArray(node.children)) {
      for (const child of node.children) {
        if (child.type === "element" && child.tagName === "code" && Array.isArray(child.children)) {
          const first = child.children[0];
          if (first && first.type === "text" && typeof first.value === "string") {
            first.value = stripLeadingCodeBlankLines(first.value);
          }
        }
      }
      return;
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        visit(child);
      }
    }
  };
  return (tree: HastNode) => {
    visit(tree);
  };
}

function createStreamCursorHastNode(): HastNode {
  return {
    type: "element",
    tagName: "span",
    properties: {
      className: ["nous-stream-cursor"],
      ariaHidden: "true",
    },
    children: [],
  };
}

function findLastNonWhitespaceChild(children?: HastNode[]): HastNode | null {
  if (!Array.isArray(children)) return null;
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i]!;
    if (child.type === "text" && (!child.value || !child.value.trim())) continue;
    return child;
  }
  return null;
}

function trimTrailingSingleNewline(node: HastNode): void {
  if (!Array.isArray(node.children) || node.children.length === 0) return;
  const last = node.children[node.children.length - 1]!;
  if (last.type === "text" && typeof last.value === "string") {
    last.value = last.value.replace(/\r?\n$/, "");
  } else if (last.type === "element") {
    trimTrailingSingleNewline(last);
  }
}

/**
 * Appends `.nous-stream-cursor` directly inside the deepest trailing inline-capable block
 * (`p`, `li`, `h1`-`h6`, `td`, `th`, `pre > code`) so the blinking cursor sits flush after
 * the last streamed character instead of dangling on a new line below block elements (PR-B-3 #6).
 */
function rehypeInlineStreamCursor() {
  const CONTAINER_DESCEND = new Set(["blockquote", "ul", "ol", "table", "tbody", "thead", "tr"]);
  const INLINE_TARGETS = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "td", "th", "code"]);

  const attachCursor = (container: HastNode): boolean => {
    const last = findLastNonWhitespaceChild(container.children);
    if (!last) {
      container.children = [...(container.children ?? []), createStreamCursorHastNode()];
      return true;
    }
    if (last.type === "element" && last.tagName) {
      const tag = last.tagName.toLowerCase();
      if (tag === "pre") {
        const codeChild = last.children?.find((c) => c.type === "element" && c.tagName === "code");
        if (codeChild) {
          trimTrailingSingleNewline(codeChild);
          codeChild.children = [...(codeChild.children ?? []), createStreamCursorHastNode()];
          return true;
        }
      }
      if (tag === "li") {
        const liLast = findLastNonWhitespaceChild(last.children);
        if (liLast && liLast.type === "element" && liLast.tagName) {
          const liTag = liLast.tagName.toLowerCase();
          if (INLINE_TARGETS.has(liTag) || CONTAINER_DESCEND.has(liTag) || liTag === "pre") {
            return attachCursor(last);
          }
        }
        last.children = [...(last.children ?? []), createStreamCursorHastNode()];
        return true;
      }
      if (CONTAINER_DESCEND.has(tag)) {
        return attachCursor(last);
      }
      if (INLINE_TARGETS.has(tag)) {
        last.children = [...(last.children ?? []), createStreamCursorHastNode()];
        return true;
      }
    }
    container.children = [...(container.children ?? []), createStreamCursorHastNode()];
    return true;
  };

  return (tree: HastNode) => {
    const last = findLastNonWhitespaceChild(tree.children);
    if (!last) {
      tree.children = [
        {
          type: "element",
          tagName: "p",
          properties: {},
          children: [createStreamCursorHastNode()],
        },
      ];
      return;
    }
    attachCursor(tree);
  };
}

function extractPlainText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractPlainText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractPlainText(node.props.children);
  }
  return "";
}

function CodeBlockPre({ children }: { children?: ReactNode }) {
  const [copied, setCopied] = useState(false);

  let language = "text";
  let codeText = "";
  if (isValidElement<{ className?: string; children?: ReactNode }>(children)) {
    const cls = children.props.className ?? "";
    const match = /language-([a-zA-Z0-9_-]+)/.exec(cls);
    if (match?.[1]) language = match[1];
    codeText = stripLeadingCodeBlankLines(extractPlainText(children.props.children)).replace(/\n$/, "");
  } else {
    codeText = stripLeadingCodeBlankLines(extractPlainText(children)).replace(/\n$/, "");
  }

  async function handleCopy() {
    const ok = await copyTextToClipboard(codeText);
    if (ok) {
      setCopied(true);
      toast.success("已复制代码");
      window.setTimeout(() => setCopied(false), 1600);
    } else {
      toast.error("复制失败，请手动选中复制");
    }
  }

  return (
    <div className="nous-codeblock">
      <div className="nous-codeblock-header">
        <span className="mono">{language}</span>
        <button
          type="button"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          onClick={() => void handleCopy()}
          title="复制代码"
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span>{copied ? "已复制" : "复制"}</span>
        </button>
      </div>
      <pre>{children}</pre>
    </div>
  );
}

function OutboundDraftCard({ draft }: { draft: OutboundDraftItem }) {
  const [copied, setCopied] = useState(false);
  const copyPayload = draft.content || JSON.stringify(draft.data, null, 2);

  async function handleCopyDraft() {
    const ok = await copyTextToClipboard(copyPayload);
    if (ok) {
      setCopied(true);
      toast.success("已复制代发草稿内容");
      window.setTimeout(() => setCopied(false), 1600);
    } else {
      toast.error("复制失败");
    }
  }

  return (
    <div className="nous-outbound-draft-card" data-testid="outbound-draft-card">
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
          <Send size={13} style={{ color: "var(--accent-teal)", flexShrink: 0 }} />
          <strong style={{ fontSize: 12 }}>外发消息草稿</strong>
          {draft.channel && <span className="ui-badge">{draft.channel}</span>}
          {draft.target && (
            <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis" }}>
              → {draft.target}
            </span>
          )}
        </div>
        <button
          type="button"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          onClick={() => void handleCopyDraft()}
        >
          {copied ? <Check size={11} /> : <Copy size={11} />}
          <span>{copied ? "已复制" : "复制草稿"}</span>
        </button>
      </div>
      {draft.title && (
        <div style={{ fontWeight: 600, fontSize: 12, color: "var(--text-primary)" }}>{draft.title}</div>
      )}
      {draft.content && (
        <div
          style={{
            whiteSpace: "pre-wrap",
            color: "var(--text-secondary)",
            background: "var(--bg-surface)",
            border: "1px solid var(--border-hairline)",
            borderRadius: "var(--radius-sm)",
            padding: "7px 10px",
            fontSize: 12,
            lineHeight: 1.55,
          }}
        >
          {draft.content}
        </div>
      )}
    </div>
  );
}

const REMARK_PLUGINS = [remarkGfm];
const REHYPE_PLUGINS_STATIC = [
  rehypeStripLeadingCodeBlankLines,
  [rehypeHighlight, { detect: true, ignoreMissing: true }],
] as never;
const REHYPE_PLUGINS_STREAMING = [
  rehypeStripLeadingCodeBlankLines,
  [rehypeHighlight, { detect: true, ignoreMissing: true }],
  rehypeInlineStreamCursor,
] as never;

export function MarkdownRenderer({
  content,
  eventId,
  streaming = false,
  theme,
  onFileClick,
  onWebPreviewClick,
}: MarkdownRendererProps) {
  const { cleanMarkdown, drafts } = useMemo(
    () => extractOutboundDrafts(content),
    [content],
  );

  const segments = useMemo(() => {
    if (streaming) {
      return [{ kind: "text" as const, content: stabilizeStreamingMarkdown(cleanMarkdown) }];
    }
    return extractMessageSegments(cleanMarkdown, eventId);
  }, [cleanMarkdown, eventId, streaming]);

  const canOpenWebPreview = Boolean(onWebPreviewClick || onFileClick);
  const triggerWebPreview = (url: string) => {
    if (onWebPreviewClick) {
      onWebPreviewClick(url);
      return;
    }
    if (onFileClick) {
      const encoded = encodeWebPreviewDispatch(url);
      if (encoded) {
        onFileClick(encoded);
        return;
      }
    }
    void openExternalUrl(url);
  };

  return (
    <div className="nous-markdown">
      {segments.map((seg, idx) =>
        seg.kind === "visual" ? (
          <InlineVisualCard
            key={seg.id}
            id={seg.id}
            title={seg.title}
            html={seg.html}
            theme={theme}
          />
        ) : (
          <ReactMarkdown
            key={`${eventId}_md_${idx}`}
            remarkPlugins={REMARK_PLUGINS}
            urlTransform={markdownUrlTransform}
            rehypePlugins={
              streaming && idx === segments.length - 1
                ? REHYPE_PLUGINS_STREAMING
                : REHYPE_PLUGINS_STATIC
            }
            components={{
              pre: ({ children }) => <CodeBlockPre>{children}</CodeBlockPre>,
              table: ({ children }) => (
                <div className="md-table-wrap">
                  <table>{children}</table>
                </div>
              ),
              code: ({ className, children, ...rest }) => {
                // Fenced code blocks always have a language-* or hljs class (or live inside <pre>)
                const isBlockCode = Boolean(className && /\b(?:language-|hljs)\b/.test(className));
                if (!isBlockCode && onFileClick && typeof children === "string") {
                  const fileRef = parseClickableFileRef(children);
                  if (fileRef) {
                    const formattedRef = formatClickableFileRef(fileRef);
                    return (
                      <code
                        {...rest}
                        className="nous-file-ref"
                        role="button"
                        tabIndex={0}
                        title={`在右侧「文件」面板预览 ${formattedRef}`}
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          onFileClick(formattedRef);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            onFileClick(formattedRef);
                          }
                        }}
                      >
                        {children}
                      </code>
                    );
                  }
                }
                return (
                  <code className={className} {...rest}>
                    {children}
                  </code>
                );
              },
              a: ({ href, children }) => {
                const fileRef = href
                  ? parseClickableFileRef(href, { allowBareKnownFiles: true })
                  : null;
                if (fileRef) {
                  const formattedRef = formatClickableFileRef(fileRef);
                  return (
                    <a
                      href={href}
                      data-file-preview={formattedRef}
                      title={`在右侧「文件」面板预览 ${formattedRef}`}
                      onClick={(e) => {
                        e.preventDefault();
                        if (onFileClick) {
                          onFileClick(formattedRef);
                        } else {
                          void copyTextToClipboard(fileRef.path).then((ok) => {
                            if (ok) toast.info(`已复制文件路径：${fileRef.path}`);
                          });
                        }
                      }}
                    >
                      {children}
                    </a>
                  );
                }

                const validHttpUrl = href ? isPreviewableHttpUrl(href) : null;
                if (validHttpUrl) {
                  const isLocalDev = isLocalDevPreviewUrl(validHttpUrl);
                  return (
                    <>
                      <a
                        href={validHttpUrl}
                        target={isLocalDev && canOpenWebPreview ? undefined : "_blank"}
                        rel={isLocalDev && canOpenWebPreview ? undefined : "noopener noreferrer"}
                        title={
                          isLocalDev && canOpenWebPreview
                            ? `在右侧「网页预览」中打开 ${validHttpUrl}`
                            : validHttpUrl
                        }
                        onClick={(e) => {
                          if (isLocalDev && canOpenWebPreview) {
                            e.preventDefault();
                            triggerWebPreview(validHttpUrl);
                            return;
                          }
                          if (isTauriDesktop()) {
                            e.preventDefault();
                            void openExternalUrl(validHttpUrl);
                          }
                        }}
                      >
                        {children}
                      </a>
                      {canOpenWebPreview &&
                        (isLocalDev ? (
                          <button
                            type="button"
                            data-testid="md-open-external-btn"
                            title="在外部浏览器打开"
                            aria-label={`在外部浏览器打开 ${validHttpUrl}`}
                            onClick={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              void openExternalUrl(validHttpUrl);
                            }}
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              justifyContent: "center",
                              verticalAlign: "middle",
                              marginLeft: 3,
                              padding: "1px 3px",
                              border: "1px solid var(--border-hairline)",
                              borderRadius: 4,
                              background: "var(--bg-subtle)",
                              color: "var(--text-muted)",
                              cursor: "pointer",
                              lineHeight: 1,
                            }}
                          >
                            <ExternalLink size={10} />
                          </button>
                        ) : (
                          <button
                            type="button"
                            data-testid="md-web-preview-btn"
                            title="在右侧「网页预览」标签页中打开"
                            aria-label={`在应用内预览 ${validHttpUrl}`}
                            onClick={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              triggerWebPreview(validHttpUrl);
                            }}
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              justifyContent: "center",
                              verticalAlign: "middle",
                              marginLeft: 3,
                              padding: "1px 3px",
                              border: "1px solid var(--border-hairline)",
                              borderRadius: 4,
                              background: "var(--bg-subtle)",
                              color: "var(--text-muted)",
                              cursor: "pointer",
                              lineHeight: 1,
                            }}
                          >
                            <Globe size={10} />
                          </button>
                        ))}
                    </>
                  );
                }

                // Safe fallback for non-file, non-http links (reject dangerous schemes silently)
                const isSafeHref = Boolean(href && !/^(?:javascript|data|vbscript):/i.test(href.trim()));
                return (
                  <a
                    href={isSafeHref ? href : undefined}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={(e) => {
                      if (!isSafeHref) {
                        e.preventDefault();
                      }
                    }}
                  >
                    {children}
                  </a>
                );
              },
            }}
          >
            {seg.content}
          </ReactMarkdown>
        ),
      )}

      {!streaming &&
        drafts.map((draft, i) => (
          <OutboundDraftCard key={`${eventId}_draft_${i}`} draft={draft} />
        ))}
    </div>
  );
}
