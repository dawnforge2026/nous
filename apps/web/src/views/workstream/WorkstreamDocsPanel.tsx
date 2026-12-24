import { memo, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { FilePlus2, FileText, Save, Trash2, X } from "lucide-react";
import {
  formatByteSize,
  formatRelativeTime,
  hubFetch,
  suggestDocSlug,
  utf8ByteLength,
  WORKSTREAM_DOC_MAX_BYTES,
  WORKSTREAM_DOC_SLUG_RE,
  type WorkstreamDoc,
  type WorkstreamDocSummary,
} from "../../lib/api.js";
import { useConfirm } from "../../components/ConfirmDialog.js";
import { MarkdownRenderer } from "../../components/MarkdownRenderer.js";
import { byteMeterColor } from "./helpers.js";

export interface WorkstreamDocsPanelProps {
  hubUrl: string;
  workstreamId: string;
  docs: WorkstreamDocSummary[];
  isArchived: boolean;
  theme: "light" | "dark";
  onDocSaved: (doc: WorkstreamDoc) => void;
  onDocDeleted: (slug: string) => void;
  onDocDirtyChange?: (dirty: boolean) => void;
}

interface LoadedDocBaseline {
  slug: string;
  title: string;
  contentMd: string;
}

export const WorkstreamDocsPanel = memo(function WorkstreamDocsPanel({
  hubUrl,
  workstreamId,
  docs,
  isArchived,
  theme,
  onDocSaved,
  onDocDeleted,
  onDocDirtyChange,
}: WorkstreamDocsPanelProps) {
  const confirm = useConfirm();

  const [selectedDocSlug, setSelectedDocSlug] = useState<string | null>(null);
  const [creatingNewDoc, setCreatingNewDoc] = useState(false);
  const [loadingDoc, setLoadingDoc] = useState(false);
  const [docSlugInput, setDocSlugInput] = useState("");
  const [docTitleInput, setDocTitleInput] = useState("");
  const [docContentInput, setDocContentInput] = useState("");
  const [loadedDocBaseline, setLoadedDocBaseline] = useState<LoadedDocBaseline | null>(null);
  const [docPreviewMode, setDocPreviewMode] = useState(isArchived);
  const [savingDoc, setSavingDoc] = useState(false);
  const [deletingDocSlug, setDeletingDocSlug] = useState<string | null>(null);

  const docReqSeqRef = useRef(0);
  const lastReportedDirtyRef = useRef(false);

  const docBytes = useMemo(() => utf8ByteLength(docContentInput), [docContentInput]);

  const docDirty = useMemo(() => {
    if (isArchived) return false;
    if (creatingNewDoc) {
      return docSlugInput.length > 0 || docTitleInput.length > 0 || docContentInput.length > 0;
    }
    if (selectedDocSlug && !loadingDoc && loadedDocBaseline && loadedDocBaseline.slug === selectedDocSlug) {
      return (
        docTitleInput !== loadedDocBaseline.title ||
        docContentInput !== loadedDocBaseline.contentMd
      );
    }
    return false;
  }, [
    isArchived,
    creatingNewDoc,
    docSlugInput,
    docTitleInput,
    docContentInput,
    selectedDocSlug,
    loadingDoc,
    loadedDocBaseline,
  ]);

  // Report boolean dirty transitions to parent ref (zero parent re-renders while typing)
  useEffect(() => {
    if (lastReportedDirtyRef.current !== docDirty) {
      lastReportedDirtyRef.current = docDirty;
      onDocDirtyChange?.(docDirty);
    }
  }, [docDirty, onDocDirtyChange]);

  useEffect(() => {
    return () => {
      if (lastReportedDirtyRef.current) {
        lastReportedDirtyRef.current = false;
        onDocDirtyChange?.(false);
      }
    };
  }, [onDocDirtyChange]);

  // Reset cleanly if workstreamId changes
  useEffect(() => {
    docReqSeqRef.current += 1;
    setSelectedDocSlug(null);
    setCreatingNewDoc(false);
    setLoadingDoc(false);
    setDocSlugInput("");
    setDocTitleInput("");
    setDocContentInput("");
    setLoadedDocBaseline(null);
    setDocPreviewMode(isArchived);
    setDeletingDocSlug(null);
  }, [workstreamId, isArchived]);

  async function confirmDiscardDocChanges(actionLabel: string): Promise<boolean> {
    if (!docDirty) return true;
    return confirm({
      title: "放弃当前按需文档的未保存修改？",
      description: `当前文档有尚未保存的编辑内容，${actionLabel}将丢失这些修改。`,
      detail: creatingNewDoc
        ? docTitleInput.trim() || docSlugInput.trim() || "新建按需文档"
        : selectedDocSlug ?? undefined,
      confirmLabel: "放弃修改并继续",
      cancelLabel: "继续编辑",
      variant: "danger",
    });
  }

  async function handleOpenDoc(docSummary: WorkstreamDocSummary) {
    if (!creatingNewDoc && selectedDocSlug === docSummary.slug) {
      return;
    }
    const ok = await confirmDiscardDocChanges(`切换到文档「${docSummary.title}」`);
    if (!ok) return;

    const seq = ++docReqSeqRef.current;
    setCreatingNewDoc(false);
    setSelectedDocSlug(docSummary.slug);
    setDocSlugInput(docSummary.slug);
    setDocTitleInput(docSummary.title);
    setDocContentInput("");
    setLoadedDocBaseline(null);
    setDocPreviewMode(isArchived);
    setLoadingDoc(true);
    try {
      const res = await hubFetch<{ doc: WorkstreamDoc }>(
        hubUrl,
        `/api/v1/workstreams/${encodeURIComponent(workstreamId)}/docs/${encodeURIComponent(docSummary.slug)}`,
      );
      if (seq !== docReqSeqRef.current) return;
      setDocSlugInput(res.doc.slug);
      setDocTitleInput(res.doc.title);
      setDocContentInput(res.doc.contentMd);
      setLoadedDocBaseline({
        slug: res.doc.slug,
        title: res.doc.title,
        contentMd: res.doc.contentMd,
      });
    } catch (err) {
      if (seq !== docReqSeqRef.current) return;
      toast.error(err instanceof Error ? err.message : "读取文档失败");
    } finally {
      if (seq === docReqSeqRef.current) {
        setLoadingDoc(false);
      }
    }
  }

  async function handleStartNewDoc() {
    if (creatingNewDoc && !docDirty) return;
    const ok = await confirmDiscardDocChanges("新建按需文档");
    if (!ok) return;

    docReqSeqRef.current += 1;
    setLoadingDoc(false);
    setSelectedDocSlug(null);
    setCreatingNewDoc(true);
    setDocSlugInput("");
    setDocTitleInput("");
    setDocContentInput("");
    setLoadedDocBaseline(null);
    setDocPreviewMode(false);
  }

  async function handleCloseDocEditor() {
    const ok = await confirmDiscardDocChanges("关闭文档编辑器");
    if (!ok) return;

    docReqSeqRef.current += 1;
    setLoadingDoc(false);
    setCreatingNewDoc(false);
    setSelectedDocSlug(null);
    setDocSlugInput("");
    setDocTitleInput("");
    setDocContentInput("");
    setLoadedDocBaseline(null);
  }

  async function handleSaveDoc(e: React.FormEvent) {
    e.preventDefault();
    if (isArchived) return;
    const title = docTitleInput.trim();
    if (!title) {
      toast.error("请填写文档标题");
      return;
    }
    const slug = (creatingNewDoc ? docSlugInput.trim() || suggestDocSlug(title) : selectedDocSlug ?? "").toLowerCase();
    if (!WORKSTREAM_DOC_SLUG_RE.test(slug)) {
      toast.error("文档 Slug 仅支持小写字母、数字、中划线与下划线，且需以字母或数字开头");
      return;
    }
    if (docBytes > WORKSTREAM_DOC_MAX_BYTES) {
      toast.error(`按需文档超过 ${WORKSTREAM_DOC_MAX_BYTES} B (64 KB) 上限`);
      return;
    }

    setSavingDoc(true);
    try {
      const res = await hubFetch<{ doc: WorkstreamDoc }>(
        hubUrl,
        `/api/v1/workstreams/${encodeURIComponent(workstreamId)}/docs/${encodeURIComponent(slug)}`,
        {
          method: "PUT",
          body: JSON.stringify({
            title,
            contentMd: docContentInput,
          }),
        },
      );
      toast.success(`已保存文档「${res.doc.title}」`);
      setCreatingNewDoc(false);
      setSelectedDocSlug(res.doc.slug);
      setDocSlugInput(res.doc.slug);
      setDocTitleInput(res.doc.title);
      setDocContentInput(res.doc.contentMd);
      setLoadedDocBaseline({
        slug: res.doc.slug,
        title: res.doc.title,
        contentMd: res.doc.contentMd,
      });
      onDocSaved(res.doc);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "保存文档失败");
    } finally {
      setSavingDoc(false);
    }
  }

  async function handleDeleteDoc(docSummary: WorkstreamDocSummary) {
    const ok = await confirm({
      title: `删除按需文档「${docSummary.title}」？`,
      description: "删除后该文档将从本事项中永久移除，不可撤销。",
      detail: `slug: ${docSummary.slug} · ${formatByteSize(docSummary.byteSize)}`,
      confirmLabel: "确认删除",
      variant: "danger",
    });
    if (!ok) return;

    setDeletingDocSlug(docSummary.slug);
    try {
      await hubFetch<{ deleted: boolean }>(
        hubUrl,
        `/api/v1/workstreams/${encodeURIComponent(workstreamId)}/docs/${encodeURIComponent(docSummary.slug)}`,
        { method: "DELETE" },
      );
      toast.success(`已删除文档「${docSummary.title}」`);
      if (selectedDocSlug === docSummary.slug) {
        docReqSeqRef.current += 1;
        setLoadingDoc(false);
        setSelectedDocSlug(null);
        setCreatingNewDoc(false);
        setDocSlugInput("");
        setDocTitleInput("");
        setDocContentInput("");
        setLoadedDocBaseline(null);
      }
      onDocDeleted(docSummary.slug);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "删除文档失败");
    } finally {
      setDeletingDocSlug(null);
    }
  }

  return (
    <div
      style={{
        border: "1px solid var(--border-hairline)",
        borderRadius: 12,
        padding: 16,
        background: "var(--bg-surface)",
        display: "flex",
        flexDirection: "column",
        gap: 12,
        minWidth: 0,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
          <FileText size={15} color="var(--accent-teal)" />
          <strong style={{ fontSize: 14 }}>按需文档 ({docs.length})</strong>
          {docDirty && <span className="ui-badge ui-badge-warn">未保存</span>}
        </div>
        {!isArchived && (
          <button type="button" className="ui-btn ui-btn-sm" onClick={() => void handleStartNewDoc()}>
            <FilePlus2 size={13} />
            <span>新建文档</span>
          </button>
        )}
      </div>

      <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
        按需文档仅向会话暴露目录（slug / title / 大小），Bot 通过 <code className="mono">nous_workstream_read_doc</code> 按需读取，避免膨胀 Prompt。单篇上限 64 KB。
      </div>

      {/* Docs List */}
      {docs.length === 0 ? (
        <div
          style={{
            padding: "20px 14px",
            borderRadius: 10,
            border: "1px dashed var(--border-strong)",
            textAlign: "center",
            fontSize: 12.5,
            color: "var(--text-muted)",
          }}
        >
          暂无按需文档（可用于存放方案设计、API 契约、排查日志等大段材料）。
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {docs.map((doc) => {
            const isSelected = !creatingNewDoc && selectedDocSlug === doc.slug;
            return (
              <div
                key={doc.id}
                style={{
                  border: `1px solid ${isSelected ? "var(--accent-primary)" : "var(--border-hairline)"}`,
                  borderRadius: 9,
                  background: isSelected ? "var(--bg-active)" : "var(--bg-subtle)",
                  padding: "8px 10px",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                }}
              >
                <button
                  type="button"
                  onClick={() => void handleOpenDoc(doc)}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    border: "none",
                    background: "transparent",
                    padding: 0,
                    textAlign: "left",
                    cursor: "pointer",
                    color: "var(--text-primary)",
                  }}
                >
                  <div style={{ fontSize: 13, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {doc.title}
                  </div>
                  <div style={{ fontSize: 11.5, color: "var(--text-muted)", display: "flex", alignItems: "center", gap: 6, marginTop: 2, flexWrap: "wrap" }}>
                    <span className="mono">{doc.slug}</span>
                    <span>·</span>
                    <span className="mono">{formatByteSize(doc.byteSize)}</span>
                    <span>·</span>
                    <span>{formatRelativeTime(doc.updatedAt)}</span>
                  </div>
                </button>
                {!isArchived && (
                  <button
                    type="button"
                    className="ui-btn ui-btn-danger ui-btn-xs"
                    disabled={deletingDocSlug === doc.slug}
                    onClick={() => void handleDeleteDoc(doc)}
                    title="删除文档"
                    aria-label={`删除文档 ${doc.title}`}
                  >
                    <Trash2 size={12} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Inline Doc Editor */}
      {(creatingNewDoc || selectedDocSlug) && (
        <form
          onSubmit={(e) => void handleSaveDoc(e)}
          style={{
            borderTop: "1px solid var(--border-hairline)",
            paddingTop: 12,
            display: "flex",
            flexDirection: "column",
            gap: 10,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <strong style={{ fontSize: 13 }}>
              {creatingNewDoc ? "新建按需文档" : `编辑文档：${selectedDocSlug}`}
            </strong>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <div className="nous-segmented">
                <button
                  type="button"
                  className="nous-segmented-item"
                  data-active={!docPreviewMode}
                  style={{ height: 22, padding: "0 7px", fontSize: 11 }}
                  onClick={() => setDocPreviewMode(false)}
                >
                  编辑
                </button>
                <button
                  type="button"
                  className="nous-segmented-item"
                  data-active={docPreviewMode}
                  style={{ height: 22, padding: "0 7px", fontSize: 11 }}
                  onClick={() => setDocPreviewMode(true)}
                >
                  预览
                </button>
              </div>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                onClick={() => void handleCloseDocEditor()}
                aria-label="关闭文档编辑器"
              >
                <X size={13} />
              </button>
            </div>
          </div>

          {loadingDoc ? (
            <div className="nous-skeleton" style={{ height: 180 }} />
          ) : (
            <>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 160px), 1fr))", gap: 8 }}>
                <div>
                  <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>文档标题</label>
                  <input
                    className="ui-input"
                    disabled={isArchived}
                    placeholder="如：接口协议草案"
                    value={docTitleInput}
                    onChange={(e) => setDocTitleInput(e.target.value)}
                    required
                  />
                </div>
                <div>
                  <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                    文档 Slug (唯一标识)
                  </label>
                  <input
                    className="ui-input mono"
                    disabled={!creatingNewDoc || isArchived}
                    placeholder="如：api-contract（留空自动生成）"
                    value={docSlugInput}
                    onChange={(e) => setDocSlugInput(e.target.value.toLowerCase())}
                  />
                </div>
              </div>

              <div>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 4 }}>
                  <label style={{ fontSize: 11.5, fontWeight: 600 }}>文档正文 (Markdown)</label>
                  <span
                    className="mono"
                    style={{
                      fontSize: 11.5,
                      fontWeight: 600,
                      color: byteMeterColor(docBytes, WORKSTREAM_DOC_MAX_BYTES),
                    }}
                  >
                    {docBytes} / {WORKSTREAM_DOC_MAX_BYTES} B ({formatByteSize(docBytes)} / 64 KB)
                  </span>
                </div>
                <div
                  style={{
                    height: 4,
                    borderRadius: 999,
                    background: "var(--bg-subtle)",
                    overflow: "hidden",
                    marginBottom: 8,
                  }}
                >
                  <div
                    style={{
                      height: "100%",
                      width: `${Math.min(100, Math.round((docBytes / WORKSTREAM_DOC_MAX_BYTES) * 100))}%`,
                      background: byteMeterColor(docBytes, WORKSTREAM_DOC_MAX_BYTES),
                    }}
                  />
                </div>

                {docPreviewMode ? (
                  <div
                    style={{
                      minHeight: 180,
                      maxHeight: 380,
                      overflowY: "auto",
                      padding: 12,
                      borderRadius: 9,
                      border: "1px solid var(--border-hairline)",
                      background: "var(--bg-subtle)",
                    }}
                  >
                    <MarkdownRenderer
                      content={docContentInput || "*暂无内容*"}
                      eventId={`ws_doc_${selectedDocSlug ?? "new"}`}
                      theme={theme}
                    />
                  </div>
                ) : (
                  <textarea
                    className="ui-textarea mono"
                    rows={10}
                    disabled={isArchived}
                    value={docContentInput}
                    onChange={(e) => setDocContentInput(e.target.value)}
                    placeholder="输入详细设计文档、需求说明、接口定义或评审清单..."
                    style={{ fontSize: 12.5, lineHeight: 1.55, resize: "vertical" }}
                  />
                )}
              </div>

              {!isArchived && (
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                  <button
                    type="submit"
                    className="ui-btn ui-btn-primary ui-btn-sm"
                    disabled={savingDoc || docBytes > WORKSTREAM_DOC_MAX_BYTES || (!creatingNewDoc && !docDirty)}
                  >
                    <Save size={13} />
                    <span>{savingDoc ? "保存中..." : "保存文档"}</span>
                  </button>
                </div>
              )}
            </>
          )}
        </form>
      )}
    </div>
  );
});
