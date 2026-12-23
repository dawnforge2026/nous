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
          <strong style={{ fontSize: 12.5 }}>外发消息草稿</strong>
          {draft.channel && <span className="ui-badge">{draft.channel}</span>}
          {draft.target && (
            <span className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis" }}>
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
        <div style={{ fontWeight: 600, fontSize: 12.5, color: "var(--text-primary)" }}>{draft.title}</div>
      )}
      {draft.content && (
        <div
          style={{
            whiteSpace: "pre-wrap",
            color: "var(--text-secondary)",
            background: "var(--bg-surface)",
            border: "1px solid var(--border-hairline)",
            borderRadius: 7,
            padding: "7px 10px",
            fontSize: 12.5,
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
const REHYPE_PLUGINS = [[rehypeHighlight, { detect: true, ignoreMissing: true }]] as never;

export function MarkdownRenderer({
  content,
  eventId,
  streaming = false,
  theme,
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
            rehypePlugins={REHYPE_PLUGINS}
            components={{
              pre: ({ children }) => <CodeBlockPre>{children}</CodeBlockPre>,
              table: ({ children }) => (
                <div className="md-table-wrap">
                  <table>{children}</table>
                </div>
              ),
              a: ({ href, children }) => (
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
              ),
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

      {streaming && <span className="nous-stream-cursor" aria-hidden="true" />}
    </div>
  );
}
