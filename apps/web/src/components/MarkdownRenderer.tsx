import { isValidElement, useMemo, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import { Check, Copy } from "lucide-react";
import { extractMessageSegments } from "../lib/inline-visuals.js";
import { stabilizeStreamingMarkdown } from "../lib/chat-stream.js";
import { InlineVisualCard } from "./InlineVisualCard.js";

interface MarkdownRendererProps {
  content: string;
  eventId: string;
  streaming?: boolean;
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
    codeText = extractPlainText(children.props.children).replace(/\n$/, "");
  } else {
    codeText = extractPlainText(children).replace(/\n$/, "");
  }

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(codeText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // clipboard unavailable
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

const REMARK_PLUGINS = [remarkGfm];
const REHYPE_PLUGINS = [[rehypeHighlight, { detect: true, ignoreMissing: true }]] as never;

export function MarkdownRenderer({ content, eventId, streaming = false }: MarkdownRendererProps) {
  const segments = useMemo(() => {
    if (streaming) {
      return [{ kind: "text" as const, content: stabilizeStreamingMarkdown(content) }];
    }
    return extractMessageSegments(content, eventId);
  }, [content, eventId, streaming]);

  return (
    <div className="nous-markdown">
      {segments.map((seg, idx) =>
        seg.kind === "visual" ? (
          <InlineVisualCard key={seg.id} id={seg.id} title={seg.title} html={seg.html} />
        ) : (
          <ReactMarkdown
            key={`${eventId}_md_${idx}`}
            remarkPlugins={REMARK_PLUGINS}
            rehypePlugins={REHYPE_PLUGINS}
            components={{
              pre: ({ children }) => <CodeBlockPre>{children}</CodeBlockPre>,
              table: ({ children }) => (
                <div className="md-table-wrap">
                  <table>{children}</table>
                </div>
              ),
              a: ({ href, children }) => (
                <a href={href} target="_blank" rel="noopener noreferrer">
                  {children}
                </a>
              ),
            }}
          >
            {seg.content}
          </ReactMarkdown>
        ),
      )}
      {streaming && <span className="nous-stream-cursor" aria-hidden="true" />}
    </div>
  );
}
