import { memo, useMemo, useRef, useState } from "react";
import CodeMirror from "@uiw/react-codemirror";
import { markdown } from "@codemirror/lang-markdown";
import { RangeSetBuilder } from "@codemirror/state";
import { oneDark } from "@codemirror/theme-one-dark";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import { Eye, Pencil } from "lucide-react";
import { MarkdownRenderer } from "../../components/MarkdownRenderer.js";
import { formatShortcut } from "../../lib/platform.js";

const cmBaseTheme = EditorView.theme({
  "&": {
    height: "100%",
  },
  ".cm-scroller": {
    overflow: "auto",
  },
  ".cm-content": {
    padding: "10px 4px",
  },
  ".cm-content span": {
    textDecoration: "none",
  },
});

const cmLightTheme = EditorView.theme(
  {
    "&": {
      backgroundColor: "#ffffff",
      color: "#1e293b",
    },
    ".cm-content": {
      caretColor: "#1d4ed8",
    },
    ".cm-cursor, .cm-dropCursor": {
      borderLeftColor: "#1d4ed8",
    },
    "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
      {
        backgroundColor: "rgba(37, 99, 235, 0.16)",
      },
    ".cm-activeLine": {
      backgroundColor: "rgba(15, 23, 42, 0.035)",
    },
    ".cm-gutters": {
      backgroundColor: "#f8fafc",
      color: "#94a3b8",
      borderRight: "1px solid #e2e8f0",
    },
    ".cm-activeLineGutter": {
      backgroundColor: "#f1f5f9",
      color: "#475569",
    },
    ".cm-md-heading": {
      color: "#1d4ed8",
      fontWeight: "650",
      textDecoration: "none",
    },
    ".cm-md-fm-fence": {
      color: "#64748b",
      fontWeight: "600",
      textDecoration: "none",
    },
    ".cm-md-fm-key": {
      color: "#0369a1",
      fontWeight: "600",
      textDecoration: "none",
    },
    ".cm-md-fm-val": {
      color: "#0f766e",
      textDecoration: "none",
    },
    ".cm-md-code-fence": {
      color: "#64748b",
      fontWeight: "600",
    },
    ".cm-md-code-block": {
      color: "#0f766e",
    },
    ".cm-md-code": {
      color: "#be185d",
      backgroundColor: "rgba(15, 23, 42, 0.045)",
      borderRadius: "3px",
    },
    ".cm-md-bold": {
      color: "#0f172a",
      fontWeight: "700",
    },
    ".cm-md-link": {
      color: "#2563eb",
      textDecoration: "none",
    },
    ".cm-md-quote": {
      color: "#64748b",
      fontStyle: "italic",
    },
    ".cm-md-list": {
      color: "#7c3aed",
      fontWeight: "600",
    },
    ".cm-md-comment": {
      color: "#64748b",
      fontStyle: "italic",
    },
  },
  { dark: false },
);

const decoHeading = Decoration.mark({ class: "cm-md-heading" });
const decoFmFence = Decoration.mark({ class: "cm-md-fm-fence" });
const decoFmKey = Decoration.mark({ class: "cm-md-fm-key" });
const decoFmVal = Decoration.mark({ class: "cm-md-fm-val" });
const decoCodeFence = Decoration.mark({ class: "cm-md-code-fence" });
const decoCodeBlock = Decoration.mark({ class: "cm-md-code-block" });
const decoInlineCode = Decoration.mark({ class: "cm-md-code" });
const decoBold = Decoration.mark({ class: "cm-md-bold" });
const decoLink = Decoration.mark({ class: "cm-md-link" });
const decoQuote = Decoration.mark({ class: "cm-md-quote" });
const decoList = Decoration.mark({ class: "cm-md-list" });
const decoComment = Decoration.mark({ class: "cm-md-comment" });

function buildMarkdownLightDecorations(view: EditorView): DecorationSet {
  const doc = view.state.doc;
  const builder = new RangeSetBuilder<Decoration>();
  if (doc.lines === 0) return builder.finish();

  let fmEndLine = 0;
  if (doc.lines >= 3 && doc.line(1).text.trim() === "---") {
    const scanMax = Math.min(doc.lines, 80);
    for (let ln = 2; ln <= scanMax; ln++) {
      const t = doc.line(ln).text.trim();
      if (t === "---" || t === "...") {
        fmEndLine = ln;
        break;
      }
    }
  }

  let maxVisibleLine = 0;
  const visibleLineNums = new Set<number>();
  for (const range of view.visibleRanges) {
    const startLn = doc.lineAt(range.from).number;
    const endLn = doc.lineAt(range.to).number;
    if (endLn > maxVisibleLine) maxVisibleLine = endLn;
    for (let ln = startLn; ln <= endLn; ln++) {
      visibleLineNums.add(ln);
    }
  }
  if (maxVisibleLine === 0) return builder.finish();

  const marks: Array<{ from: number; to: number; deco: Decoration }> = [];
  let inCodeFence = false;

  for (let ln = 1; ln <= maxVisibleLine; ln++) {
    const line = doc.line(ln);
    const text = line.text;
    const visible = visibleLineNums.has(ln);

    if (fmEndLine > 0 && ln <= fmEndLine) {
      if (visible && line.from < line.to) {
        if (ln === 1 || ln === fmEndLine) {
          marks.push({ from: line.from, to: line.to, deco: decoFmFence });
        } else {
          const kv = /^(\s*[A-Za-z0-9_.-]+\s*:)(\s*)(.*)$/.exec(text);
          if (kv) {
            const keyEnd = line.from + kv[1]!.length;
            marks.push({ from: line.from, to: keyEnd, deco: decoFmKey });
            const valStart = keyEnd + kv[2]!.length;
            if (kv[3] && valStart < line.to) {
              marks.push({ from: valStart, to: line.to, deco: decoFmVal });
            }
          } else {
            marks.push({ from: line.from, to: line.to, deco: decoFmVal });
          }
        }
      }
      continue;
    }

    if (/^\s*(?:```|~~~)/.test(text)) {
      inCodeFence = !inCodeFence;
      if (visible && line.from < line.to) {
        marks.push({ from: line.from, to: line.to, deco: decoCodeFence });
      }
      continue;
    }

    if (!visible || line.from >= line.to) continue;

    if (inCodeFence) {
      marks.push({ from: line.from, to: line.to, deco: decoCodeBlock });
      continue;
    }

    if (/^\s*#{1,6}\s+/.test(text)) {
      marks.push({ from: line.from, to: line.to, deco: decoHeading });
      continue;
    }

    if (/^\s*>\s?/.test(text)) {
      marks.push({ from: line.from, to: line.to, deco: decoQuote });
      continue;
    }

    const lineMarks: Array<{ from: number; to: number; deco: Decoration }> = [];
    const listMatch = /^(\s*(?:[-*+]|\d+\.)\s)/.exec(text);
    if (listMatch) {
      lineMarks.push({ from: line.from, to: line.from + listMatch[1]!.length, deco: decoList });
    }

    const inlinePatterns: Array<[RegExp, Decoration]> = [
      [/<!--[\s\S]*?-->/g, decoComment],
      [/`[^`\n]+`/g, decoInlineCode],
      [/\*\*[^*\n]+\*\*/g, decoBold],
      [/\[[^\]\n]+\]\([^)\n]+\)/g, decoLink],
    ];
    for (const [re, deco] of inlinePatterns) {
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        const from = line.from + m.index;
        const to = from + m[0].length;
        if (from < to) lineMarks.push({ from, to, deco });
      }
    }

    lineMarks.sort((a, b) => a.from - b.from || a.to - b.to);
    let cursor = line.from;
    for (const item of lineMarks) {
      if (item.from >= cursor && item.from < item.to) {
        marks.push(item);
        cursor = item.to;
      }
    }
  }

  for (const m of marks) {
    builder.add(m.from, m.to, m.deco);
  }
  return builder.finish();
}

const markdownLightHighlighter = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildMarkdownLightDecorations(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged) {
        this.decorations = buildMarkdownLightDecorations(update.view);
      }
    }
  },
  {
    decorations: (v) => v.decorations,
  },
);

export interface WorkstreamMarkdownEditorProps {
  value: string;
  onChange: (value: string) => void;
  theme: "light" | "dark";
  readOnly?: boolean;
  placeholder?: string;
  /** Controlled preview toggle. When omitted, component manages Edit/Preview state internally. */
  previewMode?: boolean;
  onPreviewModeChange?: (preview: boolean) => void;
  defaultPreviewMode?: boolean;
  /** Shows a compact built-in Edit/Preview toggle + shortcut hint bar above the editor. */
  showToolbar?: boolean;
  height?: number;
  minPreviewHeight?: number;
  maxPreviewHeight?: number;
  previewEventId: string;
  previewEmptyText?: string;
  onSave?: () => void;
}

/**
 * Shared CodeMirror 6 Markdown editor + live preview component for Workstream Brief & Docs (PR-B-2).
 * Matches `BotKnowledgeEditor` light/dark syntax theming, keeps CodeMirror mounted during preview
 * toggles to preserve undo history, and supports `Cmd/Ctrl+S` save via `EditorView.domEventHandlers`
 * + container keydown without depending on `@codemirror/commands`.
 */
export const WorkstreamMarkdownEditor = memo(function WorkstreamMarkdownEditor({
  value,
  onChange,
  theme,
  readOnly = false,
  placeholder,
  previewMode,
  onPreviewModeChange,
  defaultPreviewMode = false,
  showToolbar = false,
  height = 280,
  minPreviewHeight = 220,
  maxPreviewHeight = 460,
  previewEventId,
  previewEmptyText = "暂无内容。",
  onSave,
}: WorkstreamMarkdownEditorProps) {
  const [internalPreview, setInternalPreview] = useState(defaultPreviewMode);
  const isPreview = previewMode !== undefined ? previewMode : internalPreview;
  const setPreview = (next: boolean) => {
    if (onPreviewModeChange) {
      onPreviewModeChange(next);
    } else {
      setInternalPreview(next);
    }
  };

  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;

  const extensions = useMemo(() => {
    const saveShortcutHandler = EditorView.domEventHandlers({
      keydown(event) {
        if (
          !event.defaultPrevented &&
          (event.metaKey || event.ctrlKey) &&
          !event.altKey &&
          event.key.toLowerCase() === "s"
        ) {
          event.preventDefault();
          event.stopPropagation();
          if (!readOnlyRef.current && onSaveRef.current) {
            onSaveRef.current();
          }
          return true;
        }
        return false;
      },
    });
    const exts = [markdown(), cmBaseTheme, EditorView.lineWrapping, saveShortcutHandler];
    if (theme === "light") {
      exts.push(markdownLightHighlighter);
    }
    return exts;
  }, [theme]);

  const handleContainerKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (
      !e.defaultPrevented &&
      (e.metaKey || e.ctrlKey) &&
      !e.altKey &&
      e.key.toLowerCase() === "s"
    ) {
      e.preventDefault();
      e.stopPropagation();
      if (!readOnly && onSave) {
        onSave();
      }
    }
  };

  return (
    <div onKeyDown={handleContainerKeyDown} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      {showToolbar && (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <div className="nous-segmented">
            <button
              type="button"
              className="nous-segmented-item"
              data-active={!isPreview}
              style={{ height: 24, padding: "0 8px", fontSize: 11.5 }}
              onClick={() => setPreview(false)}
            >
              <Pencil size={11} /> 编辑
            </button>
            <button
              type="button"
              className="nous-segmented-item"
              data-active={isPreview}
              style={{ height: 24, padding: "0 8px", fontSize: 11.5 }}
              onClick={() => setPreview(true)}
            >
              <Eye size={11} /> 预览
            </button>
          </div>
          {!readOnly && onSave && (
            <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
              {formatShortcut("S")} 保存
            </span>
          )}
        </div>
      )}

      {/* Keep CodeMirror mounted while previewing so undo history & scroll position are preserved */}
      <div
        className="nous-cm-wrap"
        style={{
          display: isPreview ? "none" : "block",
          height,
          borderRadius: "var(--radius-sm, 6px)",
          border: "1px solid var(--border-hairline)",
          overflow: "hidden",
          background: theme === "dark" ? "#282c34" : "#ffffff",
        }}
      >
        <CodeMirror
          value={value}
          height="100%"
          extensions={extensions}
          theme={theme === "dark" ? oneDark : cmLightTheme}
          readOnly={readOnly}
          editable={!readOnly}
          placeholder={placeholder}
          onChange={(val) => {
            if (!readOnly) onChange(val);
          }}
          basicSetup={{
            lineNumbers: true,
            foldGutter: false,
            highlightActiveLine: !readOnly,
            syntaxHighlighting: theme === "dark",
          }}
        />
      </div>

      {isPreview && (
        <div
          style={{
            minHeight: minPreviewHeight,
            maxHeight: maxPreviewHeight,
            overflowY: "auto",
            padding: 12,
            borderRadius: "var(--radius-sm, 6px)",
            border: "1px solid var(--border-hairline)",
            background: "var(--bg-subtle)",
          }}
        >
          {value.trim() ? (
            <MarkdownRenderer content={value} eventId={previewEventId} theme={theme} />
          ) : (
            <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>{previewEmptyText}</div>
          )}
        </div>
      )}
    </div>
  );
});
