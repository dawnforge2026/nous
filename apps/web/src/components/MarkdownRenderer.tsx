import { isValidElement, useMemo, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import { toast } from "sonner";
import { Check, Copy, Send } from "lucide-react";
import { extractMessageSegments } from "../lib/inline-visuals.js";
import {
  extractOutboundDrafts,
  stabilizeStreamingMarkdown,
  type OutboundDraftItem,
} from "../lib/chat-stream.js";
import { copyTextToClipboard } from "../lib/platform.js";
import { isTauriDesktop, openExternalUrl } from "../lib/tauri-bridge.js";
import { InlineVisualCard } from "./InlineVisualCard.js";

export interface MarkdownRendererProps {
  content: string;
  eventId: string;
  streaming?: boolean;
  theme?: "light" | "dark";
  /** Optional click handler for repository file-like paths in links or inline code (PR-C-4). */
  onFileClick?: (filePath: string) => void;
}

const KNOWN_ROOT_FILENAMES = new Set([
  "package.json",
  "tsconfig.json",
  "cargo.toml",
  "cargo.lock",
  "readme.md",
  "agents.md",
  "dockerfile",
  "makefile",
  "pnpm-workspace.yaml",
  "pnpm-lock.yaml",
  ".gitignore",
  ".env.example",
  "vite.config.ts",
  "vitest.config.ts",
]);

const FILE_EXT_PATH_RE =
  /^(?:\.?\/)?(?:[a-zA-Z0-9._@-]+\/)+[a-zA-Z0-9._@-]+\.[a-zA-Z0-9]{1,10}$/;

/**
 * Extracts a safe repository-relative file path from a link `href` or inline code span,
 * stripping optional `:line(:col)` or `#L12(-L34)` suffixes.
 * Rejects URLs (`http:`, `mailto:`, `javascript:`, `data:`), traversal (`..`), and spaces.
 */
export function extractClickableFilePath(
  raw: string,
  opts?: { allowBareKnownFiles?: boolean },
): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 260 || /\s/.test(trimmed)) return null;
  if (/^(?:https?|mailto|javascript|data|blob|tel|nous-visual):/i.test(trimmed)) {
    return null;
  }
  if (trimmed.startsWith("#")) return null;

  let candidate = trimmed;
  if (candidate.startsWith("file://")) {
    // Reject absolute OS file URLs with drive/root escape unless handled safely; strip only relative prefix
    return null;
  }
  // Strip `#L12-L34` or `:123:45` suffixes
  candidate = candidate.replace(/#L\d+(?:-L?\d+)?$/i, "").replace(/:\d+(?::\d+)?$/, "");
  // Strip leading `./`
  candidate = candidate.replace(/^\.\//, "");
  if (!candidate || candidate.startsWith("/") || candidate.startsWith("\\")) return null;
  if (candidate.includes("..") || candidate.includes("\\")) return null;

  if (FILE_EXT_PATH_RE.test(candidate)) {
    return candidate;
  }
  if (opts?.allowBareKnownFiles !== false && KNOWN_ROOT_FILENAMES.has(candidate.toLowerCase())) {
    return candidate;
  }
  return null;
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
                  const filePath = extractClickableFilePath(children);
                  if (filePath) {
                    return (
                      <code
                        {...rest}
                        className="nous-file-ref"
                        role="button"
                        tabIndex={0}
                        title={`在右侧「文件」面板查看 ${filePath}`}
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          onFileClick(filePath);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            onFileClick(filePath);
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
                const clickablePath =
                  onFileClick && href ? extractClickableFilePath(href, { allowBareKnownFiles: true }) : null;
                if (clickablePath && onFileClick) {
                  return (
                    <a
                      href={href}
                      title={`在右侧「文件」面板查看 ${clickablePath}`}
                      onClick={(e) => {
                        e.preventDefault();
                        onFileClick(clickablePath);
                      }}
                    >
                      {children}
                    </a>
                  );
                }
                return (
                  <a
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={(e) => {
                      if (!href) return;
                      if (isTauriDesktop() && /^https?:\/\//i.test(href)) {
                        e.preventDefault();
                        void openExternalUrl(href);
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
