import {
  createContext,
  isValidElement,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import hljsBash from "highlight.js/lib/languages/bash";
import hljsC from "highlight.js/lib/languages/c";
import hljsCpp from "highlight.js/lib/languages/cpp";
import hljsCss from "highlight.js/lib/languages/css";
import hljsDiff from "highlight.js/lib/languages/diff";
import hljsDockerfile from "highlight.js/lib/languages/dockerfile";
import hljsGo from "highlight.js/lib/languages/go";
import hljsGraphql from "highlight.js/lib/languages/graphql";
import hljsIni from "highlight.js/lib/languages/ini";
import hljsJava from "highlight.js/lib/languages/java";
import hljsJavascript from "highlight.js/lib/languages/javascript";
import hljsJson from "highlight.js/lib/languages/json";
import hljsKotlin from "highlight.js/lib/languages/kotlin";
import hljsMakefile from "highlight.js/lib/languages/makefile";
import hljsMarkdown from "highlight.js/lib/languages/markdown";
import hljsPhp from "highlight.js/lib/languages/php";
import hljsPlaintext from "highlight.js/lib/languages/plaintext";
import hljsPowershell from "highlight.js/lib/languages/powershell";
import hljsPython from "highlight.js/lib/languages/python";
import hljsRuby from "highlight.js/lib/languages/ruby";
import hljsRust from "highlight.js/lib/languages/rust";
import hljsScss from "highlight.js/lib/languages/scss";
import hljsSql from "highlight.js/lib/languages/sql";
import hljsSwift from "highlight.js/lib/languages/swift";
import hljsTypescript from "highlight.js/lib/languages/typescript";
import hljsXml from "highlight.js/lib/languages/xml";
import hljsYaml from "highlight.js/lib/languages/yaml";
import { toast } from "sonner";
import { Check, Copy, ExternalLink, FileSpreadsheet, Globe, Send } from "lucide-react";
import { extractMessageSegments } from "../lib/inline-visuals.js";
import {
  extractOutboundDrafts,
  stabilizeStreamingMarkdown,
  stripCliSwarmBoardHints,
  type OutboundDraftItem,
} from "../lib/chat-stream.js";
import {
  decideLinkOpenTarget,
  openResolvedLinkInSystemBrowser,
  resolveAgentLinkUrl,
  useActiveLinkContext,
  useLinkOpenPolicy,
  type ActiveLinkContext,
  type LinkOpenPolicy,
} from "../lib/link-policy.js";
import { copyTextToClipboard } from "../lib/platform.js";
import { isTauriDesktop, openExternalUrl } from "../lib/tauri-bridge.js";
import { InlineVisualCard } from "./InlineVisualCard.js";
import { MermaidDiagramCard } from "./MermaidDiagramCard.js";
import { SvgDiagramCard } from "./SvgDiagramCard.js";
import {
  extractUnclosedTrailingMermaidSource,
  isMermaidLanguage,
  normalizeMermaidSource,
} from "../lib/mermaid-renderer.js";
import {
  extractUnclosedTrailingSvgSource,
  isSvgCodeBlock,
  normalizeSvgSource,
} from "../lib/svg-renderer.js";
import {
  areUserMentionContextsEqual,
  UserMentionText,
  type UserMentionRenderContext,
} from "./conversation/UserMentionText.js";
import "../styles/conversation-v2.css";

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
  /** Optional override for cloud-agent link resolution context (defaults to active session context). */
  linkContext?: ActiveLinkContext;
  /** Optional override for link open policy (defaults to persisted user preference). */
  linkOpenPolicy?: LinkOpenPolicy;
  /** Optional instrumentation hook invoked when a streaming Markdown block renders (used in perf tests). */
  onStreamingBlockRender?: (info: { blockIndex: number; isActiveBlock: boolean }) => void;
  /**
   * Explicit opt-in inline `@mention` rendering for user message bubbles.
   * Omitted/null by default so assistant replies are never modified.
   */
  userMentionContext?: UserMentionRenderContext | null;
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

const CodeBlockPreContext = createContext(false);

function StandardCodeBlock({
  language,
  codeText,
  children,
}: {
  language: string;
  codeText: string;
  children?: ReactNode;
}) {
  const [copied, setCopied] = useState(false);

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
      <CodeBlockPreContext.Provider value={true}>
        <pre>{children}</pre>
      </CodeBlockPreContext.Provider>
    </div>
  );
}

interface TrailingIncompleteDiagramValue {
  mermaidSource: string | null;
  svgSource: string | null;
}

const EMPTY_TRAILING_INCOMPLETE_DIAGRAM: TrailingIncompleteDiagramValue = Object.freeze({
  mermaidSource: null,
  svgSource: null,
});

const TrailingIncompleteDiagramContext = createContext<TrailingIncompleteDiagramValue>(
  EMPTY_TRAILING_INCOMPLETE_DIAGRAM,
);

function CodeBlockPre({ children }: { children?: ReactNode }) {
  const { streaming, theme } = useContext(MarkdownRenderContext);
  const { mermaidSource: streamingIncompleteMermaidSource, svgSource: streamingIncompleteSvgSource } =
    useContext(TrailingIncompleteDiagramContext);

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

  if (isMermaidLanguage(language)) {
    const normalized = normalizeMermaidSource(codeText);
    const streamingIncomplete = Boolean(
      streaming &&
        streamingIncompleteMermaidSource !== null &&
        normalized === streamingIncompleteMermaidSource,
    );
    return (
      <MermaidDiagramCard
        source={codeText}
        streaming={streaming}
        streamingIncomplete={streamingIncomplete}
        theme={theme}
      />
    );
  }

  if (isSvgCodeBlock(language, codeText)) {
    const normalized = normalizeSvgSource(codeText);
    const streamingIncomplete = Boolean(
      streaming &&
        streamingIncompleteSvgSource !== null &&
        normalized === streamingIncompleteSvgSource,
    );
    return (
      <SvgDiagramCard
        source={codeText}
        streaming={streaming}
        streamingIncomplete={streamingIncomplete}
        theme={theme}
      />
    );
  }

  return (
    <StandardCodeBlock language={language} codeText={codeText}>
      {children}
    </StandardCodeBlock>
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

interface MdastNode {
  type: string;
  value?: string;
  children?: MdastNode[];
}

const STANDALONE_BR_HTML_RE = /^(?:\s*<br\s*\/?>\s*)+$/i;
const SINGLE_BR_TOKEN_RE = /<br\s*\/?>/gi;

/**
 * Safe custom remark plugin (ZERO `rehype-raw`!) that transforms standalone HTML `<br>`, `<br/>`,
 * and `<br />` tokens in GFM table cells and normal prose into MDAST `break` nodes (which
 * `remark-rehype` renders as real `<br />` HAST elements). Never descends into `code` or
 * `inlineCode`, and leaves all other raw HTML tags (`<script>`, `<img onerror>`, etc.) untouched
 * so XSS protection remains 100% airtight.
 */
export function remarkSafeLineBreaks() {
  const visit = (node: MdastNode) => {
    if (!node || node.type === "code" || node.type === "inlineCode") return;
    if (!Array.isArray(node.children)) return;
    const nextChildren: MdastNode[] = [];
    let mutated = false;
    for (const child of node.children) {
      if (
        child.type === "html" &&
        typeof child.value === "string" &&
        STANDALONE_BR_HTML_RE.test(child.value)
      ) {
        const matches = child.value.match(SINGLE_BR_TOKEN_RE);
        const count = matches ? matches.length : 1;
        for (let i = 0; i < count; i++) {
          nextChildren.push({ type: "break" });
        }
        mutated = true;
      } else {
        visit(child);
        nextChildren.push(child);
      }
    }
    if (mutated) {
      node.children = nextChildren;
    }
  };

  return (tree: MdastNode) => {
    visit(tree);
  };
}

/**
 * Serializes extracted table rows (`string[][]`, row 0 = header) into a clean GFM Markdown table.
 */
export function serializeTableToMarkdown(rows: readonly (readonly string[])[]): string {
  if (rows.length === 0) return "";
  const colCount = Math.max(...rows.map((r) => r.length), 0);
  if (colCount === 0) return "";
  const escapeCell = (raw: string) =>
    raw
      .replace(/\r\n/g, "\n")
      .trim()
      .replace(/\|/g, "\\|")
      .replace(/\n+/g, "<br>");
  const formatRow = (row: readonly string[]) => {
    const cells: string[] = [];
    for (let i = 0; i < colCount; i++) {
      cells.push(escapeCell(row[i] ?? ""));
    }
    return `| ${cells.join(" | ")} |`;
  };
  const header = formatRow(rows[0]!);
  const sep = `| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`;
  const body = rows.slice(1).map(formatRow);
  return [header, sep, ...body].join("\n");
}

const CSV_FORMULA_TRIGGER_RE = /^[\s\x00-\x1f]*[=+\-@]|^[\t\r]/;

/**
 * Serializes extracted table rows (`string[][]`) into RFC 4180 CSV with
 * spreadsheet formula-injection neutralization (`=`, `+`, `-`, `@`, `\t`, `\r`,
 * including leading whitespace/control-char bypasses).
 */
export function serializeTableToCsv(rows: readonly (readonly string[])[]): string {
  if (rows.length === 0) return "";
  const escapeCsvCell = (raw: string) => {
    const normalized = raw.replace(/\r\n/g, "\n");
    const clean = /^[\t\r]/.test(normalized) ? normalized : normalized.trim();
    const neutralized = CSV_FORMULA_TRIGGER_RE.test(clean) ? `'${clean}` : clean;
    if (/[,"\n\r]/.test(neutralized)) {
      return `"${neutralized.replace(/"/g, '""')}"`;
    }
    return neutralized;
  };
  return rows.map((row) => row.map(escapeCsvCell).join(",")).join("\n");
}

function extractRowsFromHtmlTable(table: HTMLTableElement): string[][] {
  const rows: string[][] = [];
  for (const tr of Array.from(table.querySelectorAll("tr"))) {
    const cells = Array.from(tr.children)
      .filter((el) => el.tagName === "TH" || el.tagName === "TD")
      .map((cell) => {
        const clone = cell.cloneNode(true) as HTMLElement;
        for (const br of Array.from(clone.querySelectorAll("br"))) {
          br.replaceWith("\n");
        }
        return (clone.textContent ?? "").replace(/[ \t]+\n/g, "\n").replace(/\n[ \t]+/g, "\n").trim();
      });
    if (cells.length > 0) rows.push(cells);
  }
  return rows;
}

function MarkdownTableWithToolbar({ children }: { children?: ReactNode }) {
  const tableRef = useRef<HTMLTableElement | null>(null);
  const [copiedMode, setCopiedMode] = useState<"md" | "csv" | null>(null);

  async function handleCopyTable(mode: "md" | "csv") {
    const el = tableRef.current;
    if (!el) return;
    const rows = extractRowsFromHtmlTable(el);
    const payload = mode === "md" ? serializeTableToMarkdown(rows) : serializeTableToCsv(rows);
    if (!payload) return;
    const ok = await copyTextToClipboard(payload);
    if (ok) {
      setCopiedMode(mode);
      toast.success(mode === "md" ? "已复制 Markdown 表格" : "已复制 CSV 表格");
      window.setTimeout(() => setCopiedMode((prev) => (prev === mode ? null : prev)), 1600);
    } else {
      toast.error("复制表格失败");
    }
  }

  return (
    <div className="md-table-wrap" data-testid="md-table-wrap">
      <div className="nous-table-toolbar" data-testid="md-table-toolbar">
        <span style={{ fontSize: 11, fontWeight: 500, color: "var(--text-muted)" }}>表格</span>
        <div className="nous-table-toolbar-actions">
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            onClick={() => void handleCopyTable("md")}
            title="复制为 Markdown 表格"
          >
            {copiedMode === "md" ? <Check size={11} /> : <Copy size={11} />}
            <span>{copiedMode === "md" ? "已复制" : "Markdown"}</span>
          </button>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            onClick={() => void handleCopyTable("csv")}
            title="复制为 CSV"
          >
            {copiedMode === "csv" ? <Check size={11} /> : <FileSpreadsheet size={11} />}
            <span>{copiedMode === "csv" ? "已复制" : "CSV"}</span>
          </button>
        </div>
      </div>
      <div className="md-table-scroll">
        <table ref={tableRef}>{children}</table>
      </div>
    </div>
  );
}

/**
 * Explicit curated highlight.js language subset (~27 common engineering languages) passed to
 * `rehypeHighlight` so obscure grammars (mathematica/coq/fortran/brainfuck/isbl/etc.) are
 * never bundled into the Markdown chunk. Matches `file-preview-helpers.ts` discipline.
 */
export const MARKDOWN_HIGHLIGHT_LANGUAGES = Object.freeze({
  bash: hljsBash,
  c: hljsC,
  cpp: hljsCpp,
  css: hljsCss,
  diff: hljsDiff,
  dockerfile: hljsDockerfile,
  go: hljsGo,
  graphql: hljsGraphql,
  ini: hljsIni,
  java: hljsJava,
  javascript: hljsJavascript,
  json: hljsJson,
  kotlin: hljsKotlin,
  makefile: hljsMakefile,
  markdown: hljsMarkdown,
  php: hljsPhp,
  plaintext: hljsPlaintext,
  powershell: hljsPowershell,
  python: hljsPython,
  ruby: hljsRuby,
  rust: hljsRust,
  scss: hljsScss,
  sql: hljsSql,
  swift: hljsSwift,
  typescript: hljsTypescript,
  xml: hljsXml,
  yaml: hljsYaml,
});

const MARKDOWN_HIGHLIGHT_ALIASES = Object.freeze({
  bash: ["sh", "zsh", "shell"],
  ini: ["toml"],
  xml: ["html", "htm", "svg"],
  plaintext: ["text", "txt"],
  typescript: ["ts", "tsx", "mts", "cts"],
  javascript: ["js", "jsx", "mjs", "cjs"],
  yaml: ["yml"],
  python: ["py"],
  rust: ["rs"],
  markdown: ["md"],
  kotlin: ["kt", "kts"],
  graphql: ["gql"],
});

const REMARK_PLUGINS = [remarkGfm, remarkSafeLineBreaks];
const REHYPE_PLUGINS_STATIC = [
  rehypeStripLeadingCodeBlankLines,
  [
    rehypeHighlight,
    {
      languages: MARKDOWN_HIGHLIGHT_LANGUAGES,
      aliases: MARKDOWN_HIGHLIGHT_ALIASES,
      detect: false,
      ignoreMissing: true,
    },
  ],
] as never;
const REHYPE_PLUGINS_STREAMING = [
  rehypeStripLeadingCodeBlankLines,
  [
    rehypeHighlight,
    {
      languages: MARKDOWN_HIGHLIGHT_LANGUAGES,
      aliases: MARKDOWN_HIGHLIGHT_ALIASES,
      detect: false,
      ignoreMissing: true,
    },
  ],
  rehypeInlineStreamCursor,
] as never;

interface LinkContextMenuState {
  url: string;
  resolvedUrl: string;
  isRemoteProxied: boolean;
  remoteLabel?: string;
  x: number;
  y: number;
}

interface MarkdownRenderContextValue {
  onFileClick?: (filePath: string) => void;
  canOpenWebPreview: boolean;
  linkContext: ActiveLinkContext;
  linkPolicy: LinkOpenPolicy;
  streaming: boolean;
  theme?: "light" | "dark";
  userMentionContext?: UserMentionRenderContext | null;
  triggerWebPreview: (rawUrl: string) => void;
  triggerSystemBrowser: (rawUrl: string) => void;
  openContextMenu: (menu: LinkContextMenuState) => void;
}

const InsideMarkdownLinkContext = createContext(false);

const DEFAULT_MARKDOWN_LINK_CONTEXT: ActiveLinkContext = {
  hubUrl: "",
  activeNodeId: null,
  activeNodeName: null,
  isLocalNode: true,
};

const MarkdownRenderContext = createContext<MarkdownRenderContextValue>({
  canOpenWebPreview: false,
  linkContext: DEFAULT_MARKDOWN_LINK_CONTEXT,
  linkPolicy: "system_browser",
  streaming: false,
  theme: undefined,
  triggerWebPreview: () => {},
  triggerSystemBrowser: () => {},
  openContextMenu: () => {},
});

type MarkdownCodeProps = ComponentPropsWithoutRef<"code"> & { node?: unknown };
type MarkdownAnchorProps = ComponentPropsWithoutRef<"a"> & { node?: unknown };

function MarkdownCodeElement({ className, children, node: _node, ...rest }: MarkdownCodeProps) {
  const { onFileClick } = useContext(MarkdownRenderContext);
  const isInsidePre = useContext(CodeBlockPreContext);
  // Fenced code blocks live inside <pre> (CodeBlockPreContext) or carry a language-*/hljs class
  const isBlockCode =
    isInsidePre || Boolean(className && /\b(?:language-|hljs)\b/.test(className));
  if (
    !isBlockCode &&
    onFileClick &&
    typeof children === "string" &&
    !/[\r\n]/.test(children)
  ) {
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
}

/**
 * Classifies fallback Markdown `<a href>` targets using an explicit safe-scheme allowlist
 * (`http:`, `https:`, `mailto:`, `#` fragments, and relative paths without scheme),
 * omitting `target="_blank"` for in-page `#` anchors and `mailto:` links.
 */
export function classifyFallbackMarkdownHref(rawHref: string | undefined): {
  safeHref: string | undefined;
  openInNewTab: boolean;
} {
  if (!rawHref) return { safeHref: undefined, openInNewTab: false };
  const trimmed = rawHref.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) {
    return { safeHref: undefined, openInNewTab: false };
  }
  if (trimmed.startsWith("#")) {
    return { safeHref: trimmed, openInNewTab: false };
  }
  if (/^mailto:/i.test(trimmed)) {
    return { safeHref: trimmed, openInNewTab: false };
  }
  if (/^https?:\/\//i.test(trimmed)) {
    const valid = isPreviewableHttpUrl(trimmed);
    return valid
      ? { safeHref: valid, openInNewTab: true }
      : { safeHref: undefined, openInNewTab: false };
  }
  // Reject protocol-relative URLs and any non-allowlisted URI scheme (javascript:, data:, vbscript:, etc.)
  if (trimmed.startsWith("//") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return { safeHref: undefined, openInNewTab: false };
  }
  // Relative path without scheme
  return { safeHref: trimmed, openInNewTab: false };
}

function MarkdownAnchorElement({ href, children }: MarkdownAnchorProps) {
  const {
    onFileClick,
    canOpenWebPreview,
    linkContext: effectiveLinkContext,
    linkPolicy: effectiveLinkPolicy,
    triggerWebPreview,
    triggerSystemBrowser,
    openContextMenu,
  } = useContext(MarkdownRenderContext);

  const wrappedChildren = (
    <InsideMarkdownLinkContext.Provider value={true}>
      {children}
    </InsideMarkdownLinkContext.Provider>
  );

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
        {wrappedChildren}
      </a>
    );
  }

  const validHttpUrl = href ? isPreviewableHttpUrl(href) : null;
  if (validHttpUrl) {
    const resolved = resolveAgentLinkUrl(validHttpUrl, effectiveLinkContext);
    const openTarget = decideLinkOpenTarget(validHttpUrl, effectiveLinkPolicy);
    const shouldUseBuiltin = openTarget === "builtin_preview" && canOpenWebPreview;
    const tooltip = buildMarkdownLinkTooltip(
      validHttpUrl,
      effectiveLinkContext,
      effectiveLinkPolicy,
    );
    return (
      <a
        href={resolved.targetUrl}
        target={shouldUseBuiltin ? undefined : "_blank"}
        rel={shouldUseBuiltin ? undefined : "noopener noreferrer"}
        data-link-policy={effectiveLinkPolicy}
        data-remote-proxy={resolved.isRemoteProxied ? "true" : "false"}
        title={tooltip}
        onClick={(e) => {
          if (shouldUseBuiltin) {
            e.preventDefault();
            triggerWebPreview(validHttpUrl);
            return;
          }
          if (resolved.isRemoteProxied || isTauriDesktop()) {
            e.preventDefault();
            triggerSystemBrowser(validHttpUrl);
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          const vw = typeof window !== "undefined" ? window.innerWidth : 1024;
          const vh = typeof window !== "undefined" ? window.innerHeight : 768;
          const menuW = 224;
          const menuH = canOpenWebPreview ? 124 : 88;
          const x = Math.max(8, Math.min(e.clientX, vw - menuW - 8));
          const y = Math.max(8, Math.min(e.clientY, vh - menuH - 8));
          openContextMenu({
            url: validHttpUrl,
            resolvedUrl: resolved.targetUrl,
            isRemoteProxied: resolved.isRemoteProxied,
            ...(resolved.isRemoteProxied && resolved.proxyPort
              ? {
                  remoteLabel: `${resolved.proxyNodeName || resolved.proxyNodeId || "远端节点"}:${resolved.proxyPort}`,
                }
              : {}),
            x,
            y,
          });
        }}
      >
        {wrappedChildren}
      </a>
    );
  }

  // Safe fallback for non-file, non-http links using explicit safe-scheme allowlist
  const { safeHref, openInNewTab } = classifyFallbackMarkdownHref(href);
  return (
    <a
      href={safeHref}
      target={openInNewTab ? "_blank" : undefined}
      rel={openInNewTab ? "noopener noreferrer" : undefined}
      onClick={(e) => {
        if (!safeHref) {
          e.preventDefault();
        }
      }}
    >
      {wrappedChildren}
    </a>
  );
}

function renderMarkdownChildrenWithMentions(
  children: ReactNode,
  mentionCtx: UserMentionRenderContext,
  fallbackOnOpenFile?: (filePath: string) => void,
): ReactNode {
  const effectiveOnOpenFile = mentionCtx.onOpenFile ?? fallbackOnOpenFile;
  if (typeof children === "string") {
    if (!children.includes("@")) return children;
    return (
      <UserMentionText
        text={children}
        bots={mentionCtx.bots}
        nodeById={mentionCtx.nodeById}
        onOpenFile={effectiveOnOpenFile}
        protectCodeSpans={false}
      />
    );
  }
  if (Array.isArray(children)) {
    let changed = false;
    const mapped = children.map((child, idx) => {
      if (typeof child === "string" && child.includes("@")) {
        changed = true;
        return (
          <UserMentionText
            key={`mention_${idx}`}
            text={child}
            bots={mentionCtx.bots}
            nodeById={mentionCtx.nodeById}
            onOpenFile={effectiveOnOpenFile}
            protectCodeSpans={false}
          />
        );
      }
      return child;
    });
    return changed ? mapped : children;
  }
  return children;
}

type MentionableTag =
  | "p"
  | "li"
  | "blockquote"
  | "strong"
  | "em"
  | "del"
  | "h1"
  | "h2"
  | "h3"
  | "h4"
  | "h5"
  | "h6"
  | "td"
  | "th";

function createMentionMarkdownElement<T extends MentionableTag>(Tag: T) {
  return function MentionMarkdownElement({
    children,
    node: _node,
    ...rest
  }: ComponentPropsWithoutRef<T> & { node?: unknown }) {
    const { userMentionContext, onFileClick } = useContext(MarkdownRenderContext);
    const isInsideLink = useContext(InsideMarkdownLinkContext);
    const nextChildren =
      userMentionContext && !isInsideLink
        ? renderMarkdownChildrenWithMentions(children, userMentionContext, onFileClick)
        : children;
    const ElementTag = Tag as unknown as "p";
    return <ElementTag {...(rest as ComponentPropsWithoutRef<"p">)}>{nextChildren}</ElementTag>;
  };
}

/**
 * Module-level constant component map for `<ReactMarkdown components={...} />`.
 * Keeps 100% stable React element type identity across renders so `<pre>`, `<table>`,
 * `<code>`, and `<a>` DOM nodes are NEVER unmounted/remounted during parent re-renders
 * (prevents scrollHeight collapse and upward scroll jumps).
 */
export const MARKDOWN_COMPONENTS: Components = Object.freeze({
  pre: CodeBlockPre,
  table: MarkdownTableWithToolbar,
  code: MarkdownCodeElement,
  a: MarkdownAnchorElement,
});

/**
 * Module-level frozen component map used strictly when `userMentionContext` is opted in
 * (user message bubbles). Leaves `<code>`, `<pre>`, and `<a>` untouched.
 */
const MARKDOWN_COMPONENTS_WITH_MENTIONS: Components = Object.freeze({
  ...MARKDOWN_COMPONENTS,
  p: createMentionMarkdownElement("p"),
  li: createMentionMarkdownElement("li"),
  blockquote: createMentionMarkdownElement("blockquote"),
  strong: createMentionMarkdownElement("strong"),
  em: createMentionMarkdownElement("em"),
  del: createMentionMarkdownElement("del"),
  h1: createMentionMarkdownElement("h1"),
  h2: createMentionMarkdownElement("h2"),
  h3: createMentionMarkdownElement("h3"),
  h4: createMentionMarkdownElement("h4"),
  h5: createMentionMarkdownElement("h5"),
  h6: createMentionMarkdownElement("h6"),
  td: createMentionMarkdownElement("td"),
  th: createMentionMarkdownElement("th"),
});

export function areActiveLinkContextsEqual(
  a?: ActiveLinkContext,
  b?: ActiveLinkContext,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.hubUrl === b.hubUrl &&
    a.activeNodeId === b.activeNodeId &&
    (a.activeNodeName ?? null) === (b.activeNodeName ?? null) &&
    a.isLocalNode === b.isLocalNode
  );
}

export function areMarkdownRendererPropsEqual(
  prev: MarkdownRendererProps,
  next: MarkdownRendererProps,
): boolean {
  return (
    prev.content === next.content &&
    prev.eventId === next.eventId &&
    Boolean(prev.streaming) === Boolean(next.streaming) &&
    prev.theme === next.theme &&
    prev.linkOpenPolicy === next.linkOpenPolicy &&
    prev.onFileClick === next.onFileClick &&
    prev.onWebPreviewClick === next.onWebPreviewClick &&
    prev.onStreamingBlockRender === next.onStreamingBlockRender &&
    areActiveLinkContextsEqual(prev.linkContext, next.linkContext) &&
    areUserMentionContextsEqual(prev.userMentionContext, next.userMentionContext)
  );
}

const FENCE_OPEN_RE = /^([ ]{0,3})(`{3,}|~{3,})(.*)$/;
const LIST_ITEM_START_RE = /^[ ]{0,3}(?:[-+*]|\d{1,9}[.)])\s+/;
const INDENTED_CONTINUATION_RE = /^(?: {2,}|\t)/;

export interface StreamingMarkdownBlockSplit {
  completedBlocks: string[];
  activeBlock: string;
}

function hashMarkdownBlockKey(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function isLineMatchingFenceClose(
  line: string,
  fence: { char: "`" | "~"; length: number },
): boolean {
  const trimmed = line.replace(/^[ ]{0,3}/, "").replace(/[ \t]+$/, "");
  if (trimmed.length < fence.length) return false;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== fence.char) return false;
  }
  return true;
}

function matchFenceOpen(line: string): { indent: number; char: "`" | "~"; length: number } | null {
  const match = FENCE_OPEN_RE.exec(line);
  if (!match) return null;
  const indent = match[1]!.length;
  const fenceStr = match[2]!;
  const info = match[3] ?? "";
  const char = fenceStr[0] as "`" | "~";
  // CommonMark: backtick fence info string cannot contain backticks
  if (char === "`" && info.includes("`")) return null;
  return { indent, char, length: fenceStr.length };
}

/**
 * Splits streaming Markdown in a single O(N) pass into immutable completed top-level blocks
 * (paragraphs, finished fenced code/diagram blocks, tables, lists, blockquotes) and a single
 * active trailing block so completed blocks are parsed & syntax-highlighted strictly ONCE.
 */
export function splitStreamingMarkdownBlocks(rawMarkdown: string): StreamingMarkdownBlockSplit {
  if (!rawMarkdown) {
    return { completedBlocks: [], activeBlock: "" };
  }
  const normalized = rawMarkdown.includes("\r") ? rawMarkdown.replace(/\r\n?/g, "\n") : rawMarkdown;
  const lines = normalized.split("\n");
  const totalLines = lines.length;
  const completedBlocks: string[] = [];

  let blockStart = 0;
  while (blockStart < totalLines && lines[blockStart]!.trim() === "") {
    blockStart += 1;
  }
  if (blockStart >= totalLines) {
    return { completedBlocks: [], activeBlock: normalized };
  }

  let inFence: { char: "`" | "~"; length: number } | null = null;
  let blockIsList = false;

  const findNextNonBlank = (fromIdx: number): number => {
    for (let j = fromIdx; j < totalLines; j++) {
      if (lines[j]!.trim() !== "") return j;
    }
    return -1;
  };

  for (let i = blockStart; i < totalLines; i++) {
    const line = lines[i]!;

    if (inFence) {
      if (isLineMatchingFenceClose(line, inFence)) {
        inFence = null;
        // Once a top-level fenced code/diagram block closes and subsequent content exists,
        // immediately seal it as a completed prefix block (never re-highlighted again).
        if (!blockIsList && i < totalLines - 1) {
          const nextNonBlank = findNextNonBlank(i + 1);
          if (nextNonBlank !== -1) {
            const blockText = lines.slice(blockStart, i + 1).join("\n");
            if (blockText.trim().length > 0) {
              completedBlocks.push(blockText);
            }
            blockStart = nextNonBlank;
            blockIsList = false;
            i = nextNonBlank - 1;
          }
        }
      }
      continue;
    }

    if (i === blockStart) {
      blockIsList = LIST_ITEM_START_RE.test(line);
    }

    const fenceOpen = matchFenceOpen(line);
    if (fenceOpen) {
      // Flush preceding non-list, non-blockquote prose directly before a top-level code fence
      // so the code fence stands as its own isolated memoized block once closed.
      if (i > blockStart && fenceOpen.indent === 0 && !blockIsList) {
        const prevBlockText = lines.slice(blockStart, i).join("\n");
        const startsAsBlockquote = /^[ ]{0,3}>/.test(lines[blockStart]!);
        if (!startsAsBlockquote && prevBlockText.trim().length > 0) {
          completedBlocks.push(prevBlockText);
          blockStart = i;
          blockIsList = false;
        }
      }
      inFence = { char: fenceOpen.char, length: fenceOpen.length };
      continue;
    }

    if (line.trim() === "" && i > blockStart) {
      const nextNonBlank = findNextNonBlank(i + 1);
      if (nextNonBlank === -1) {
        // Keep trailing block active until non-blank content of the next block actually starts,
        // keeping the inline blinking cursor flush at the end of the visible text.
        break;
      }
      if (blockIsList) {
        const nextLine = lines[nextNonBlank]!;
        if (LIST_ITEM_START_RE.test(nextLine) || INDENTED_CONTINUATION_RE.test(nextLine)) {
          // Loose list continuation: keep together so ordered list numbering remains continuous
          continue;
        }
      }
      const blockText = lines.slice(blockStart, i).join("\n");
      if (blockText.trim().length > 0) {
        completedBlocks.push(blockText);
      }
      blockStart = nextNonBlank;
      blockIsList = false;
      i = nextNonBlank - 1;
    }
  }

  const activeBlock = lines.slice(blockStart).join("\n");
  return { completedBlocks, activeBlock };
}

interface CompletedMarkdownBlockProps {
  blockIndex: number;
  content: string;
  onRender?: (info: { blockIndex: number; isActiveBlock: boolean }) => void;
}

const CompletedMarkdownBlock = memo(function CompletedMarkdownBlock({
  blockIndex,
  content,
  onRender,
}: CompletedMarkdownBlockProps) {
  onRender?.({ blockIndex, isActiveBlock: false });
  return (
    <ReactMarkdown
      remarkPlugins={REMARK_PLUGINS}
      urlTransform={markdownUrlTransform}
      rehypePlugins={REHYPE_PLUGINS_STATIC}
      components={MARKDOWN_COMPONENTS}
    >
      {content}
    </ReactMarkdown>
  );
});

interface ActiveStreamingMarkdownBlockProps {
  blockIndex: number;
  rawContent: string;
  onRender?: (info: { blockIndex: number; isActiveBlock: boolean }) => void;
}

const ActiveStreamingMarkdownBlock = memo(function ActiveStreamingMarkdownBlock({
  blockIndex,
  rawContent,
  onRender,
}: ActiveStreamingMarkdownBlockProps) {
  onRender?.({ blockIndex, isActiveBlock: true });
  const stabilized = useMemo(() => stabilizeStreamingMarkdown(rawContent), [rawContent]);
  const mermaidSource = useMemo(
    () => extractUnclosedTrailingMermaidSource(rawContent),
    [rawContent],
  );
  const svgSource = useMemo(
    () => extractUnclosedTrailingSvgSource(rawContent),
    [rawContent],
  );
  const trailingDiagramValue = useMemo<TrailingIncompleteDiagramValue>(
    () =>
      mermaidSource === null && svgSource === null
        ? EMPTY_TRAILING_INCOMPLETE_DIAGRAM
        : { mermaidSource, svgSource },
    [mermaidSource, svgSource],
  );

  return (
    <TrailingIncompleteDiagramContext.Provider value={trailingDiagramValue}>
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        urlTransform={markdownUrlTransform}
        rehypePlugins={REHYPE_PLUGINS_STREAMING}
        components={MARKDOWN_COMPONENTS}
      >
        {stabilized}
      </ReactMarkdown>
    </TrailingIncompleteDiagramContext.Provider>
  );
});

export function buildMarkdownLinkTooltip(
  validHttpUrl: string,
  linkCtx: ActiveLinkContext,
  policy: LinkOpenPolicy,
): string {
  const resolved = resolveAgentLinkUrl(validHttpUrl, linkCtx);
  if (resolved.isRemoteProxied && resolved.proxyPort) {
    const label = `${resolved.proxyNodeName || resolved.proxyNodeId || "远端节点"}:${resolved.proxyPort}`;
    return policy === "builtin_for_dev_preview"
      ? `通过 Hub 代理在右侧内置预览打开远端服务 (${label})`
      : `通过 Hub 代理在浏览器打开远端服务 (${label})`;
  }
  const openTarget = decideLinkOpenTarget(validHttpUrl, policy);
  if (openTarget === "builtin_preview") {
    return `在右侧内置预览打开 (${validHttpUrl})`;
  }
  return `在系统浏览器打开 (${validHttpUrl})`;
}

function MarkdownRendererInner({
  content,
  eventId,
  streaming = false,
  theme,
  onFileClick,
  onWebPreviewClick,
  linkContext,
  linkOpenPolicy,
  onStreamingBlockRender,
  userMentionContext = null,
}: MarkdownRendererProps) {
  const globalLinkContext = useActiveLinkContext();
  const globalLinkPolicy = useLinkOpenPolicy();
  const effectiveLinkContext = linkContext ?? globalLinkContext;
  const effectiveLinkPolicy = linkOpenPolicy ?? globalLinkPolicy;
  const [contextMenu, setContextMenu] = useState<LinkContextMenuState | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const runtimeRef = useRef({
    onFileClick,
    onWebPreviewClick,
    effectiveLinkContext,
  });
  runtimeRef.current = {
    onFileClick,
    onWebPreviewClick,
    effectiveLinkContext,
  };

  useEffect(() => {
    if (!contextMenu || typeof window === "undefined") return;
    const closeMenu = () => setContextMenu(null);
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) {
        return;
      }
      closeMenu();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeMenu();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", closeMenu, true);
    window.addEventListener("resize", closeMenu);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", closeMenu, true);
      window.removeEventListener("resize", closeMenu);
    };
  }, [contextMenu]);

  const sanitizedContent = useMemo(() => stripCliSwarmBoardHints(content), [content]);

  const { cleanMarkdown, drafts } = useMemo(
    () =>
      streaming && !sanitizedContent.includes("OUTBOUND_DRAFT")
        ? { cleanMarkdown: sanitizedContent, drafts: [] }
        : extractOutboundDrafts(sanitizedContent),
    [sanitizedContent, streaming],
  );

  const streamingBlocks = useMemo(
    () => (streaming ? splitStreamingMarkdownBlocks(cleanMarkdown) : null),
    [cleanMarkdown, streaming],
  );

  const staticSegments = useMemo(
    () => (streaming ? null : extractMessageSegments(cleanMarkdown, eventId)),
    [cleanMarkdown, eventId, streaming],
  );

  const canOpenWebPreview = Boolean(onWebPreviewClick || onFileClick);

  const triggerWebPreview = useCallback((rawUrl: string) => {
    const {
      effectiveLinkContext: latestLinkCtx,
      onWebPreviewClick: latestWebPreview,
      onFileClick: latestFileClick,
    } = runtimeRef.current;
    const resolved = resolveAgentLinkUrl(rawUrl, latestLinkCtx);
    const previewUrl = resolved.targetUrl;
    if (latestWebPreview) {
      latestWebPreview(previewUrl);
      return;
    }
    if (latestFileClick) {
      const encoded = encodeWebPreviewDispatch(previewUrl);
      if (encoded) {
        latestFileClick(encoded);
        return;
      }
    }
    void openResolvedLinkInSystemBrowser(rawUrl, latestLinkCtx);
  }, []);

  const triggerSystemBrowser = useCallback((rawUrl: string) => {
    void openResolvedLinkInSystemBrowser(rawUrl, runtimeRef.current.effectiveLinkContext);
  }, []);

  const openContextMenu = useCallback((menu: LinkContextMenuState) => {
    setContextMenu(menu);
  }, []);

  const renderContextValue = useMemo<MarkdownRenderContextValue>(
    () => ({
      onFileClick,
      canOpenWebPreview,
      linkContext: effectiveLinkContext,
      linkPolicy: effectiveLinkPolicy,
      streaming,
      theme,
      userMentionContext,
      triggerWebPreview,
      triggerSystemBrowser,
      openContextMenu,
    }),
    [
      onFileClick,
      canOpenWebPreview,
      effectiveLinkContext,
      effectiveLinkPolicy,
      streaming,
      theme,
      userMentionContext,
      triggerWebPreview,
      triggerSystemBrowser,
      openContextMenu,
    ],
  );
  const activeMarkdownComponents = userMentionContext
    ? MARKDOWN_COMPONENTS_WITH_MENTIONS
    : MARKDOWN_COMPONENTS;

  return (
    <MarkdownRenderContext.Provider value={renderContextValue}>
      <div className="nous-markdown">
        {streaming && streamingBlocks ? (
          <>
            {streamingBlocks.completedBlocks.map((blockContent, idx) => (
              <CompletedMarkdownBlock
                key={`md_done_${idx}_${blockContent.length}_${hashMarkdownBlockKey(blockContent)}`}
                blockIndex={idx}
                content={blockContent}
                onRender={onStreamingBlockRender}
              />
            ))}
            <ActiveStreamingMarkdownBlock
              key={`md_active_${streamingBlocks.completedBlocks.length}`}
              blockIndex={streamingBlocks.completedBlocks.length}
              rawContent={streamingBlocks.activeBlock}
              onRender={onStreamingBlockRender}
            />
          </>
        ) : (
          (staticSegments ?? []).map((seg, idx) =>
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
                key={`md_${idx}`}
                remarkPlugins={REMARK_PLUGINS}
                urlTransform={markdownUrlTransform}
                rehypePlugins={REHYPE_PLUGINS_STATIC}
                components={activeMarkdownComponents}
              >
                {seg.content}
              </ReactMarkdown>
            ),
          )
        )}

        {!streaming &&
          drafts.map((draft, i) => (
            <OutboundDraftCard key={`${eventId}_draft_${i}`} draft={draft} />
          ))}

        {contextMenu &&
          typeof document !== "undefined" &&
          createPortal(
            <div
              ref={menuRef}
              role="menu"
              data-testid="md-link-context-menu"
              aria-label="链接操作菜单"
              style={{
                position: "fixed",
                left: contextMenu.x,
                top: contextMenu.y,
                zIndex: 1200,
                minWidth: 210,
                maxWidth: 280,
                padding: 4,
                borderRadius: "var(--radius-md)",
                background: "var(--bg-surface)",
                border: "1px solid var(--border-strong)",
                boxShadow: "var(--shadow-md)",
                display: "flex",
                flexDirection: "column",
                gap: 2,
              }}
            >
              {contextMenu.remoteLabel && (
                <div
                  className="mono"
                  style={{
                    padding: "4px 8px",
                    fontSize: 10.5,
                    color: "var(--text-muted)",
                    borderBottom: "1px solid var(--border-hairline)",
                    marginBottom: 2,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  Hub 代理 · {contextMenu.remoteLabel}
                </div>
              )}
              <button
                type="button"
                role="menuitem"
                data-testid="md-link-menu-system-browser"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                style={{ width: "100%", justifyContent: "flex-start", height: 28, padding: "0 8px", fontSize: 12 }}
                onClick={() => {
                  const targetUrl = contextMenu.url;
                  setContextMenu(null);
                  triggerSystemBrowser(targetUrl);
                }}
              >
                <ExternalLink size={13} />
                <span>在系统浏览器打开</span>
              </button>
              {canOpenWebPreview && (
                <button
                  type="button"
                  role="menuitem"
                  data-testid="md-link-menu-builtin-preview"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  style={{ width: "100%", justifyContent: "flex-start", height: 28, padding: "0 8px", fontSize: 12 }}
                  onClick={() => {
                    const targetUrl = contextMenu.url;
                    setContextMenu(null);
                    triggerWebPreview(targetUrl);
                  }}
                >
                  <Globe size={13} />
                  <span>在右侧内置预览打开</span>
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                data-testid="md-link-menu-copy"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                style={{ width: "100%", justifyContent: "flex-start", height: 28, padding: "0 8px", fontSize: 12 }}
                onClick={() => {
                  const copyUrl = contextMenu.isRemoteProxied ? contextMenu.resolvedUrl : contextMenu.url;
                  setContextMenu(null);
                  void copyTextToClipboard(copyUrl).then((ok) => {
                    if (ok) toast.success("已复制链接");
                    else toast.error("复制链接失败");
                  });
                }}
              >
                <Copy size={13} />
                <span>复制链接</span>
              </button>
            </div>,
            document.body,
          )}
      </div>
    </MarkdownRenderContext.Provider>
  );
}

export const MarkdownRenderer = memo(MarkdownRendererInner, areMarkdownRendererPropsEqual);
