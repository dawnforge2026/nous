import { useCallback, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  ArrowUpRight,
  BookMarked,
  Check,
  Copy,
  Download,
  FileCode2,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  Layers,
  Package,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import {
  hubFetch,
  type DurableEventRecord,
  type SessionSummary,
  type WorkstreamDoc,
  type WorkstreamSummary,
} from "../../lib/api.js";
import { copyTextToClipboard } from "../../lib/platform.js";
import { InlineVisualCard } from "../InlineVisualCard.js";
import { MarkdownRenderer } from "../MarkdownRenderer.js";
import { MermaidDiagramCard } from "../MermaidDiagramCard.js";
import { SvgDiagramCard } from "../SvgDiagramCard.js";
import {
  dispatchJumpToSessionTurn,
  suggestDeliverableDocSlug,
  useSessionDeliverables,
  type DeliverableKind,
  type SessionDeliverable,
} from "./deliverables-extractor.js";

const WORKSTREAM_DOC_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

type FilterKey = "all" | DeliverableKind;

export interface InspectorDeliverablesPaneProps {
  active: boolean;
  hubUrl: string;
  theme: "light" | "dark";
  session: SessionSummary | null;
  workstreams?: WorkstreamSummary[];
  overrideEvents?: readonly DurableEventRecord[];
  onOpenFile?: (filePath: string) => void;
  onJumpToTurn?: (turnIndex: number, targetSessionId?: string) => void;
  onRefresh?: () => void;
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function downloadTextBlob(content: string, filename: string, mime = "text/plain;charset=utf-8"): void {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4_000);
}

function safeFileStem(title: string): string {
  const cleaned = title
    .replace(/[^a-zA-Z0-9\u4e00-\u9fa5._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return cleaned || "deliverable";
}

function getKindMeta(kind: DeliverableKind): { label: string; badgeClass: string } {
  switch (kind) {
    case "visual":
      return { label: "图表/可视化", badgeClass: "ui-badge-accent" };
    case "media":
      return { label: "媒体", badgeClass: "" };
    case "file":
      return { label: "文件", badgeClass: "ui-badge-ok" };
    case "report":
      return { label: "报告", badgeClass: "ui-badge-warn" };
  }
}

export function InspectorDeliverablesPane({
  active,
  hubUrl,
  theme,
  session,
  workstreams = [],
  overrideEvents,
  onOpenFile,
  onJumpToTurn,
  onRefresh,
}: InspectorDeliverablesPaneProps) {
  const deliverables = useSessionDeliverables(session?.id, hubUrl, overrideEvents);
  const [filter, setFilter] = useState<FilterKey>("all");
  const [query, setQuery] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [savingCardId, setSavingCardId] = useState<string | null>(null);
  const [slugDraft, setSlugDraft] = useState("");
  const [titleDraft, setTitleDraft] = useState("");
  const [submittingDoc, setSubmittingDoc] = useState(false);

  const activeWorkstream = useMemo(() => {
    if (!session?.workstreamId) return null;
    return workstreams.find((w) => w.id === session.workstreamId) ?? null;
  }, [session?.workstreamId, workstreams]);

  const canSaveToWorkstream = Boolean(
    session?.workstreamId && (!activeWorkstream || activeWorkstream.status !== "archived"),
  );

  const counts = useMemo(() => {
    const c: Record<FilterKey, number> = {
      all: deliverables.length,
      visual: 0,
      media: 0,
      file: 0,
      report: 0,
    };
    for (const item of deliverables) {
      c[item.kind] += 1;
    }
    return c;
  }, [deliverables]);

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    return deliverables.filter((item) => {
      if (filter !== "all" && item.kind !== filter) return false;
      if (!q) return true;
      if (item.title.toLowerCase().includes(q)) return true;
      if (item.kind === "file" && item.filePath.toLowerCase().includes(q)) return true;
      if (item.kind === "visual" && (item.language.includes(q) || item.source.toLowerCase().includes(q))) {
        return true;
      }
      if (item.kind === "report" && (item.previewSnippet.toLowerCase().includes(q) || item.markdown.toLowerCase().includes(q))) {
        return true;
      }
      if (item.kind === "media" && (item.filename.toLowerCase().includes(q) || item.mime.toLowerCase().includes(q))) {
        return true;
      }
      return false;
    });
  }, [deliverables, filter, query]);

  const handleCopy = useCallback(async (id: string, text: string, label: string) => {
    const ok = await copyTextToClipboard(text);
    if (ok) {
      setCopiedId(id);
      toast.success(`已复制${label}`);
      setTimeout(() => {
        setCopiedId((cur) => (cur === id ? null : cur));
      }, 1500);
    } else {
      toast.error("复制失败");
    }
  }, []);

  const handleJump = useCallback(
    (item: SessionDeliverable) => {
      if (onJumpToTurn) {
        onJumpToTurn(item.turnIndex, item.sessionId);
        return;
      }
      if (!session) return;
      dispatchJumpToSessionTurn({
        sessionId: session.id,
        targetSessionId: item.sessionId,
        turnIndex: item.turnIndex,
      });
    },
    [onJumpToTurn, session],
  );

  const handleDownload = useCallback((item: SessionDeliverable) => {
    if (item.kind === "visual") {
      const ext = item.language === "mermaid" ? "mmd" : item.language === "svg" ? "svg" : "html";
      const mime =
        item.language === "svg"
          ? "image/svg+xml;charset=utf-8"
          : item.language === "nous-visual"
            ? "text/html;charset=utf-8"
            : "text/plain;charset=utf-8";
      downloadTextBlob(item.source, `${safeFileStem(item.title)}.${ext}`, mime);
      toast.success(`已下载 ${safeFileStem(item.title)}.${ext}`);
      return;
    }
    if (item.kind === "report") {
      downloadTextBlob(item.markdown, `${safeFileStem(item.title)}.md`, "text/markdown;charset=utf-8");
      toast.success(`已下载 ${safeFileStem(item.title)}.md`);
      return;
    }
    if (item.kind === "media" && item.downloadUrl && typeof window !== "undefined") {
      const a = document.createElement("a");
      a.href = item.downloadUrl;
      a.download = item.filename;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
  }, []);

  const openSaveDocForm = useCallback((item: SessionDeliverable) => {
    setSavingCardId(item.id);
    setTitleDraft(item.title);
    setSlugDraft(suggestDeliverableDocSlug(item.title));
  }, []);

  const handleConfirmSaveDoc = useCallback(
    async (item: SessionDeliverable) => {
      if (!session?.workstreamId || submittingDoc) return;
      if (item.kind !== "report" && item.kind !== "visual") return;
      const cleanTitle = titleDraft.trim() || item.title;
      const cleanSlug = slugDraft.trim().toLowerCase();
      if (!WORKSTREAM_DOC_SLUG_RE.test(cleanSlug)) {
        toast.error("文档标识仅支持小写字母、数字、中划线与下划线，且需以字母或数字开头");
        return;
      }
      const contentMd = item.kind === "report" ? item.markdown : item.markdownPayload;
      setSubmittingDoc(true);
      try {
        const res = await hubFetch<{ doc: WorkstreamDoc }>(
          hubUrl,
          `/api/v1/workstreams/${encodeURIComponent(session.workstreamId)}/docs/${encodeURIComponent(cleanSlug)}`,
          {
            method: "PUT",
            body: JSON.stringify({
              title: cleanTitle,
              contentMd,
            }),
          },
        );
        toast.success(`已存入需求文档「${res.doc.title}」(${res.doc.slug})`);
        setSavingCardId(null);
        onRefresh?.();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "存入需求文档失败");
      } finally {
        setSubmittingDoc(false);
      }
    },
    [hubUrl, onRefresh, session?.workstreamId, slugDraft, submittingDoc, titleDraft],
  );

  if (!active) return null;

  const filterPills: Array<{ key: FilterKey; label: string }> = [
    { key: "all", label: "全部" },
    { key: "visual", label: "图表/可视化" },
    { key: "media", label: "媒体" },
    { key: "file", label: "文件" },
    { key: "report", label: "报告" },
  ];

  return (
    <div
      data-testid="deliverables-pane"
      style={{
        flex: 1,
        minHeight: 0,
        display: "flex",
        flexDirection: "column",
        background: "var(--bg-canvas)",
        color: "var(--text-primary)",
      }}
    >
      {/* Compact Search & Filter Header (no redundant title bar — Row 1 already says 产物) */}
      <div
        style={{
          padding: "var(--space-2, 8px) var(--inspector-bar-pad-x, 10px)",
          borderBottom: "1px solid var(--border-hairline)",
          background: "var(--bg-surface)",
          display: "flex",
          flexDirection: "column",
          gap: 7,
          flexShrink: 0,
        }}
      >
        {/* Instant Keyword Search + optional Workstream pill */}
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <div style={{ position: "relative", display: "flex", alignItems: "center", flex: 1, minWidth: 0 }}>
            <Search
              size={13}
              color="var(--text-muted)"
              style={{ position: "absolute", left: 9, pointerEvents: "none" }}
            />
            <input
              type="text"
              data-testid="deliverables-search-input"
              className="ui-input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="筛选图表、文件、媒体或报告..."
              aria-label="筛选会话产物"
              style={{
                height: 28,
                width: "100%",
                paddingLeft: 28,
                paddingRight: query ? 26 : 10,
                fontSize: 12,
              }}
            />
            {query && (
              <button
                type="button"
                className="nous-icon-btn"
                aria-label="清除筛选关键词"
                onClick={() => setQuery("")}
                style={{ position: "absolute", right: 3, width: 22, height: 22 }}
              >
                <X size={12} />
              </button>
            )}
          </div>
          {activeWorkstream && (
            <span
              className="ui-badge ui-badge-accent"
              style={{
                fontSize: 10.5,
                maxWidth: 130,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                flexShrink: 0,
              }}
              title={`已关联需求：${activeWorkstream.title}`}
            >
              <Layers size={10} style={{ marginRight: 3, flexShrink: 0 }} />
              {activeWorkstream.title}
            </span>
          )}
        </div>

        {/* Filter Pill Bar (soft .ui-btn-selected active state) */}
        <div
          role="tablist"
          aria-label="产物分类筛选"
          style={{ display: "flex", flexWrap: "wrap", gap: 4 }}
        >
          {filterPills.map((pill) => {
            const isSelected = filter === pill.key;
            const count = counts[pill.key];
            return (
              <button
                key={pill.key}
                type="button"
                role="tab"
                data-testid={`deliverables-filter-${pill.key}`}
                aria-selected={isSelected}
                data-active={isSelected ? "true" : "false"}
                className={`ui-btn ui-btn-xs ${isSelected ? "ui-btn-selected" : "ui-btn-ghost"}`}
                onClick={() => setFilter(pill.key)}
                style={{
                  height: 24,
                  padding: "0 8px",
                  fontSize: 11.5,
                  gap: 4,
                  border: isSelected ? undefined : "1px solid var(--border-hairline)",
                }}
              >
                <span>{pill.label}</span>
                <span className="mono" style={{ fontSize: 10.5, opacity: isSelected ? 0.92 : 0.72 }}>
                  {count}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Deliverables Card Stream */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          padding: 12,
          display: "flex",
          flexDirection: "column",
          gap: 10,
        }}
      >
        {!session ? (
          <div
            data-testid="deliverables-empty-state"
            style={{
              padding: "32px 18px",
              textAlign: "center",
              color: "var(--text-muted)",
              fontSize: 12.5,
              lineHeight: 1.65,
            }}
          >
            请先选择一个会话以自动聚合其中的图表、媒体、改动文件与结构化报告。
          </div>
        ) : filteredItems.length === 0 ? (
          <div
            data-testid="deliverables-empty-state"
            style={{
              padding: "36px 18px",
              textAlign: "center",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: 8,
              borderRadius: "var(--radius-md)",
              border: "1px dashed var(--border-strong)",
              background: "var(--bg-surface)",
            }}
          >
            <Package size={24} color="var(--text-muted)" />
            <div style={{ fontSize: 13, fontWeight: 600, color: "var(--text-primary)" }}>
              {deliverables.length === 0 ? "当前会话暂无结构化产物" : "没有匹配的产物"}
            </div>
            <div style={{ fontSize: 12, color: "var(--text-muted)", maxWidth: 260, lineHeight: 1.55 }}>
              {deliverables.length === 0
                ? "对话中生成的图表、媒体、改动文件或结构化报告会自动汇聚于此。"
                : "尝试切换分类筛选或清空搜索关键词。"}
            </div>
            {(filter !== "all" || query) && (
              <button
                type="button"
                className="ui-btn ui-btn-xs"
                onClick={() => {
                  setFilter("all");
                  setQuery("");
                }}
              >
                重置筛选
              </button>
            )}
          </div>
        ) : (
          filteredItems.map((item, idx) => {
            const meta = getKindMeta(item.kind);
            const isExpanded = Boolean(expandedIds[item.id]);
            const isSavingHere = savingCardId === item.id;

            return (
              <article
                key={item.id}
                data-testid={`deliverable-card-${item.kind}-${idx}`}
                data-deliverable-id={item.id}
                data-deliverable-kind={item.kind}
                data-turn-index={item.turnIndex}
                style={{
                  borderRadius: "var(--radius-md)",
                  border: "1px solid var(--border-hairline)",
                  background: "var(--bg-surface)",
                  padding: "10px 12px",
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                }}
              >
                {/* Card Header */}
                <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 8 }}>
                  <div style={{ minWidth: 0, flex: 1, display: "flex", flexDirection: "column", gap: 3 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <span className={`ui-badge ${meta.badgeClass}`} style={{ fontSize: 10.5, padding: "1px 6px" }}>
                        {item.kind === "visual" ? (
                          <Sparkles size={10} style={{ marginRight: 3 }} />
                        ) : item.kind === "media" ? (
                          <ImageIcon size={10} style={{ marginRight: 3 }} />
                        ) : item.kind === "file" ? (
                          <FileCode2 size={10} style={{ marginRight: 3 }} />
                        ) : (
                          <FileText size={10} style={{ marginRight: 3 }} />
                        )}
                        {meta.label}
                      </span>
                      {item.kind === "visual" && (
                        <span className="ui-badge mono" style={{ fontSize: 10, padding: "1px 5px" }}>
                          {item.language}
                        </span>
                      )}
                      {item.kind === "file" && (
                        <span className="ui-badge mono" style={{ fontSize: 10, padding: "1px 5px" }}>
                          {item.opCount} 次改动
                        </span>
                      )}
                      {item.kind === "report" && (
                        <span className="ui-badge mono" style={{ fontSize: 10, padding: "1px 5px" }}>
                          {item.lineCount} 行 · {item.headingCount} 章节
                        </span>
                      )}
                      {item.kind === "media" && (
                        <span className="ui-badge mono" style={{ fontSize: 10, padding: "1px 5px" }}>
                          {item.mediaType.toUpperCase()} · {formatByteSize(item.byteSize)}
                        </span>
                      )}
                    </div>
                    <div
                      title={item.kind === "file" ? item.filePath : item.title}
                      style={{
                        fontSize: 13,
                        fontWeight: 650,
                        color: "var(--text-primary)",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {item.title}
                    </div>
                  </div>
                  <span
                    className="ui-badge mono"
                    style={{ fontSize: 10.5, padding: "1px 6px", flexShrink: 0 }}
                    title={`位于第 ${item.turnIndex} 轮对话`}
                  >
                    T{item.turnIndex}
                  </span>
                </div>

                {/* Card Body Preview */}
                {item.kind === "file" && (
                  <div
                    className="mono"
                    style={{
                      fontSize: 11.5,
                      color: "var(--text-secondary)",
                      background: "var(--bg-subtle)",
                      border: "1px solid var(--border-hairline)",
                      borderRadius: "var(--radius-sm)",
                      padding: "5px 8px",
                      wordBreak: "break-all",
                    }}
                  >
                    {item.filePath}
                  </div>
                )}

                {item.kind === "media" && item.mediaType === "image" && item.downloadUrl && (
                  <div
                    style={{
                      borderRadius: "var(--radius-sm)",
                      overflow: "hidden",
                      border: "1px solid var(--border-hairline)",
                      background: "var(--bg-subtle)",
                      maxHeight: 168,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <img
                      src={item.downloadUrl}
                      alt={item.filename}
                      loading="lazy"
                      style={{ maxWidth: "100%", maxHeight: 168, objectFit: "contain", display: "block" }}
                    />
                  </div>
                )}

                {item.kind === "visual" && (
                  item.language === "mermaid" ? (
                    <div data-testid={`deliverable-visual-mermaid-${idx}`}>
                      <MermaidDiagramCard source={item.source} theme={theme} />
                    </div>
                  ) : item.language === "svg" ? (
                    <div data-testid={`deliverable-visual-svg-${idx}`}>
                      <SvgDiagramCard source={item.source} theme={theme} />
                    </div>
                  ) : item.language === "nous-visual" && isExpanded ? (
                    <InlineVisualCard
                      id={`deliv_${item.id}`}
                      title={item.title}
                      html={item.source}
                      theme={theme}
                    />
                  ) : (
                    <pre
                      className="mono"
                      style={{
                        margin: 0,
                        padding: "7px 9px",
                        borderRadius: "var(--radius-sm)",
                        background: "var(--bg-subtle)",
                        border: "1px solid var(--border-hairline)",
                        color: "var(--text-secondary)",
                        fontSize: 11,
                        lineHeight: 1.45,
                        maxHeight: isExpanded ? 260 : 88,
                        overflow: "auto",
                        whiteSpace: "pre-wrap",
                        wordBreak: "break-word",
                      }}
                    >
                      {isExpanded ? item.source : item.source.slice(0, 260) + (item.source.length > 260 ? "…" : "")}
                    </pre>
                  )
                )}

                {item.kind === "report" && (
                  isExpanded ? (
                    <div
                      data-testid={`deliverable-report-rendered-${idx}`}
                      style={{
                        background: "var(--bg-canvas)",
                        border: "1px solid var(--border-hairline)",
                        borderRadius: "var(--radius-sm)",
                        padding: "10px 12px",
                        maxHeight: 340,
                        overflowY: "auto",
                        fontSize: 12.5,
                      }}
                    >
                      <MarkdownRenderer
                        content={item.markdown}
                        eventId={`deliv_report_${item.id}`}
                        theme={theme}
                        onFileClick={onOpenFile}
                      />
                    </div>
                  ) : (
                    <div
                      style={{
                        fontSize: 12,
                        color: "var(--text-secondary)",
                        lineHeight: 1.55,
                        background: "var(--bg-subtle)",
                        border: "1px solid var(--border-hairline)",
                        borderRadius: "var(--radius-sm)",
                        padding: "7px 9px",
                      }}
                    >
                      {item.previewSnippet}
                    </div>
                  )
                )}

                {/* Card Actions */}
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", paddingTop: 2 }}>
                  <button
                    type="button"
                    data-testid={`deliverable-jump-${item.kind}-${idx}`}
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    onClick={() => handleJump(item)}
                    title={`跳转到第 ${item.turnIndex} 轮`}
                  >
                    <ArrowUpRight size={12} />
                    <span>跳转 T{item.turnIndex}</span>
                  </button>

                  {item.kind === "file" && onOpenFile && (
                    <button
                      type="button"
                      data-testid={`deliverable-open-file-${idx}`}
                      className="ui-btn ui-btn-xs"
                      onClick={() => onOpenFile(item.filePath)}
                    >
                      <FolderOpen size={12} />
                      <span>打开文件</span>
                    </button>
                  )}

                  {((item.kind === "visual" && item.language === "nous-visual") || item.kind === "report") && (
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      onClick={() =>
                        setExpandedIds((prev) => ({ ...prev, [item.id]: !prev[item.id] }))
                      }
                    >
                      <span>{isExpanded ? "收起预览" : item.kind === "visual" ? "渲染预览" : "展开阅读"}</span>
                    </button>
                  )}

                  {(item.kind === "visual" || item.kind === "report" || item.kind === "file") && (
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      onClick={() =>
                        void handleCopy(
                          item.id,
                          item.kind === "visual"
                            ? item.source
                            : item.kind === "report"
                              ? item.markdown
                              : item.filePath,
                          item.kind === "file" ? "文件路径" : "源码",
                        )
                      }
                    >
                      {copiedId === item.id ? <Check size={12} color="var(--status-ok)" /> : <Copy size={12} />}
                      <span>{copiedId === item.id ? "已复制" : item.kind === "file" ? "复制路径" : "复制源码"}</span>
                    </button>
                  )}

                  {(item.kind === "visual" || item.kind === "report" || (item.kind === "media" && Boolean(item.downloadUrl))) && (
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      onClick={() => handleDownload(item)}
                    >
                      <Download size={12} />
                      <span>下载</span>
                    </button>
                  )}

                  {canSaveToWorkstream && (item.kind === "report" || item.kind === "visual") && (
                    <button
                      type="button"
                      data-testid={`deliverable-save-doc-${item.kind}-${idx}`}
                      className="ui-btn ui-btn-xs"
                      onClick={() => (isSavingHere ? setSavingCardId(null) : openSaveDocForm(item))}
                    >
                      <BookMarked size={12} />
                      <span>存入 Workstream 文档</span>
                    </button>
                  )}
                </div>

                {/* Inline Workstream Doc Save Form */}
                {isSavingHere && canSaveToWorkstream && (
                  <div
                    data-testid="deliverable-save-doc-form"
                    style={{
                      marginTop: 4,
                      padding: "9px 10px",
                      borderRadius: "var(--radius-sm)",
                      background: "var(--bg-subtle)",
                      border: "1px solid var(--border-strong)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 7,
                    }}
                  >
                    <div style={{ fontSize: 11.5, fontWeight: 650, color: "var(--text-primary)" }}>
                      保存到需求按需文档
                    </div>
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
                      <input
                        type="text"
                        data-testid="deliverable-doc-slug-input"
                        className="ui-input mono"
                        value={slugDraft}
                        onChange={(e) => setSlugDraft(e.target.value)}
                        placeholder="doc-slug"
                        aria-label="文档 Slug"
                        style={{ height: 28, fontSize: 11.5 }}
                      />
                      <input
                        type="text"
                        data-testid="deliverable-doc-title-input"
                        className="ui-input"
                        value={titleDraft}
                        onChange={(e) => setTitleDraft(e.target.value)}
                        placeholder="文档标题"
                        aria-label="文档标题"
                        style={{ height: 28, fontSize: 11.5 }}
                      />
                    </div>
                    <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-xs"
                        disabled={submittingDoc}
                        onClick={() => setSavingCardId(null)}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        data-testid="deliverable-doc-save-confirm"
                        className="ui-btn ui-btn-primary ui-btn-xs"
                        disabled={submittingDoc}
                        onClick={() => void handleConfirmSaveDoc(item)}
                      >
                        {submittingDoc ? "保存中..." : "确认存入"}
                      </button>
                    </div>
                  </div>
                )}
              </article>
            );
          })
        )}
      </div>
    </div>
  );
}
