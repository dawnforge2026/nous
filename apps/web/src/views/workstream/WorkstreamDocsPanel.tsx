import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, Bot, Eye, FilePlus2, FileText, Pencil, RefreshCw, Save, Trash2, User, X } from "lucide-react";
import {
  formatByteSize,
  formatRelativeTime,
  hubFetch,
  suggestDocSlug,
  utf8ByteLength,
  WORKSTREAM_DOC_MAX_BYTES,
  WORKSTREAM_DOC_SLUG_RE,
  type BotSummary,
  type WorkstreamDoc,
  type WorkstreamDocSummary,
} from "../../lib/api.js";
import { formatShortcut } from "../../lib/platform.js";
import { useConfirm } from "../../components/ConfirmDialog.js";
import { resolveDocAuthorLabel } from "./helpers.js";
import { WorkstreamMarkdownEditor } from "./WorkstreamMarkdownEditor.js";

export interface WorkstreamDocsPanelProps {
  hubUrl: string;
  workstreamId: string;
  docs: WorkstreamDocSummary[];
  /** Optional bot directory for resolving `doc.authorBotId` into human-readable attribution badges. */
  bots?: BotSummary[];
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
  authorBotId?: string | null;
}

const DOC_WARN_THRESHOLD = Math.floor(WORKSTREAM_DOC_MAX_BYTES * 0.8);

export const WorkstreamDocsPanel = memo(function WorkstreamDocsPanel({
  hubUrl,
  workstreamId,
  docs,
  bots = [],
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
  const [loadDocError, setLoadDocError] = useState<string | null>(null);
  const [docSlugInput, setDocSlugInput] = useState("");
  const [docTitleInput, setDocTitleInput] = useState("");
  const [docContentInput, setDocContentInput] = useState("");
  const [loadedDocBaseline, setLoadedDocBaseline] = useState<LoadedDocBaseline | null>(null);
  const [docPreviewMode, setDocPreviewMode] = useState(isArchived);
  const [savingDoc, setSavingDoc] = useState(false);
  const [deletingDocSlug, setDeletingDocSlug] = useState<string | null>(null);

  const docReqSeqRef = useRef(0);
  const lastReportedDirtyRef = useRef(false);
  const selectedDocSlugRef = useRef<string | null>(selectedDocSlug);
  const creatingNewDocRef = useRef(creatingNewDoc);
  const docTitleInputRef = useRef(docTitleInput);
  const docContentInputRef = useRef(docContentInput);
  selectedDocSlugRef.current = selectedDocSlug;
  creatingNewDocRef.current = creatingNewDoc;
  docTitleInputRef.current = docTitleInput;
  docContentInputRef.current = docContentInput;

  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const docBytes = useMemo(() => utf8ByteLength(docContentInput), [docContentInput]);
  const isOverLimit = docBytes > WORKSTREAM_DOC_MAX_BYTES;
  const isNearLimit = !isOverLimit && docBytes >= DOC_WARN_THRESHOLD;

  const selectedDocSummary = useMemo(
    () => (selectedDocSlug ? docs.find((d) => d.slug === selectedDocSlug) ?? null : null),
    [docs, selectedDocSlug],
  );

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

  // Reset cleanly if workstreamId or archive status changes
  useEffect(() => {
    docReqSeqRef.current += 1;
    setSelectedDocSlug(null);
    setCreatingNewDoc(false);
    setLoadingDoc(false);
    setLoadDocError(null);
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
      title: "当前按需文档有未保存修改",
      description: `当前文档有尚未保存的编辑内容，${actionLabel}将放弃这些修改。`,
      detail: creatingNewDoc
        ? docTitleInput.trim() || docSlugInput.trim() || "新建按需文档"
        : selectedDocSlug ?? undefined,
      confirmLabel: "放弃修改并切换",
      cancelLabel: "留在当前页",
      variant: "danger",
    });
  }

  async function handleOpenDoc(docSummary: WorkstreamDocSummary) {
    if (
      !creatingNewDoc &&
      selectedDocSlug === docSummary.slug &&
      loadDocError === null &&
      (loadingDoc || loadedDocBaseline?.slug === docSummary.slug)
    ) {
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
    setLoadDocError(null);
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
      setLoadDocError(null);
      setLoadedDocBaseline({
        slug: res.doc.slug,
        title: res.doc.title,
        contentMd: res.doc.contentMd,
        authorBotId: res.doc.authorBotId ?? null,
      });
    } catch (err) {
      if (seq !== docReqSeqRef.current) return;
      const msg = err instanceof Error ? err.message : "读取文档失败";
      setLoadDocError(msg);
      toast.error(msg);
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
    setLoadDocError(null);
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
    setLoadDocError(null);
    setCreatingNewDoc(false);
    setSelectedDocSlug(null);
    setDocSlugInput("");
    setDocTitleInput("");
    setDocContentInput("");
    setLoadedDocBaseline(null);
  }

  const handleSaveDoc = useCallback(
    async (e?: React.FormEvent) => {
      e?.preventDefault();
      if (isArchived || savingDoc || loadingDoc) return;
      if (!creatingNewDoc && !docDirty) return;
      const title = docTitleInput.trim();
      if (!title) {
        toast.error("请填写文档标题");
        return;
      }
      const slug = (
        creatingNewDoc ? docSlugInput.trim() || suggestDocSlug(title) : selectedDocSlug ?? ""
      ).toLowerCase();
      if (!WORKSTREAM_DOC_SLUG_RE.test(slug)) {
        toast.error("文档标识仅支持小写字母、数字、中划线与下划线，且需以字母或数字开头");
        return;
      }
      if (docBytes > WORKSTREAM_DOC_MAX_BYTES) {
        toast.error("按需文档超出 64 KB 上限");
        return;
      }

      const saveSeq = docReqSeqRef.current;
      const wasCreatingNew = creatingNewDoc;
      const submittedTitle = docTitleInput;
      const submittedContent = docContentInput;

      setSavingDoc(true);
      try {
        const res = await hubFetch<{ doc: WorkstreamDoc }>(
          hubUrl,
          `/api/v1/workstreams/${encodeURIComponent(workstreamId)}/docs/${encodeURIComponent(slug)}`,
          {
            method: "PUT",
            body: JSON.stringify({
              title,
              contentMd: submittedContent,
            }),
          },
        );
        toast.success(`已保存文档「${res.doc.title}」`);
        const stillOnSavedDoc =
          saveSeq === docReqSeqRef.current &&
          (wasCreatingNew
            ? creatingNewDocRef.current
            : selectedDocSlugRef.current === slug);
        if (stillOnSavedDoc) {
          setCreatingNewDoc(false);
          setSelectedDocSlug(res.doc.slug);
          setDocSlugInput(res.doc.slug);
          setLoadDocError(null);
          setLoadedDocBaseline({
            slug: res.doc.slug,
            title: res.doc.title,
            contentMd: res.doc.contentMd,
            authorBotId: res.doc.authorBotId ?? null,
          });
          if (docTitleInputRef.current === submittedTitle) {
            setDocTitleInput(res.doc.title);
          }
          if (docContentInputRef.current === submittedContent) {
            setDocContentInput(res.doc.contentMd);
          }
        }
        onDocSaved(res.doc);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "保存文档失败");
      } finally {
        setSavingDoc(false);
      }
    },
    [
      isArchived,
      savingDoc,
      loadingDoc,
      creatingNewDoc,
      docDirty,
      docTitleInput,
      docSlugInput,
      selectedDocSlug,
      docBytes,
      hubUrl,
      workstreamId,
      docContentInput,
      onDocSaved,
    ],
  );

  const handleShortcutSave = useCallback(() => {
    void handleSaveDoc();
  }, [handleSaveDoc]);

  async function handleDeleteDoc(docSummary: WorkstreamDocSummary) {
    const ok = await confirm({
      title: `删除按需文档「${docSummary.title}」？`,
      description: "删除后该文档将从本需求中永久移除，不可撤销。",
      detail: `${docSummary.slug} · ${formatByteSize(docSummary.byteSize)}`,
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
        setLoadDocError(null);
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

  const activeDocAuthor = useMemo(() => {
    if (creatingNewDoc) return null;
    const botId = loadedDocBaseline?.authorBotId ?? selectedDocSummary?.authorBotId;
    return resolveDocAuthorLabel(botId, botById);
  }, [creatingNewDoc, loadedDocBaseline?.authorBotId, selectedDocSummary?.authorBotId, botById]);

  return (
    <div
      style={{
        border: "1px solid var(--border-hairline)",
        borderRadius: "var(--radius-md, 10px)",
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
        用于存放详细方案、接口约定、验收清单等长文档；参与本需求的 Bot 可协同维护并按需调阅，且自动纳入全文检索。
      </div>

      {/* Docs List */}
      {docs.length === 0 ? (
        <div
          style={{
            padding: "20px 14px",
            borderRadius: "var(--radius-md, 10px)",
            border: "1px dashed var(--border-strong)",
            textAlign: "center",
            fontSize: 12.5,
            color: "var(--text-muted)",
          }}
        >
          暂无按需文档（可用于存放方案设计、接口约定、排查日志等详细材料）。
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {docs.map((doc) => {
            const isSelected = !creatingNewDoc && selectedDocSlug === doc.slug;
            const author = resolveDocAuthorLabel(doc.authorBotId, botById);
            return (
              <div
                key={doc.id}
                style={{
                  border: `1px solid ${isSelected ? "var(--accent-primary)" : "var(--border-hairline)"}`,
                  borderRadius: "var(--radius-sm, 6px)",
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
                  <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, flexWrap: "wrap" }}>
                    <span
                      style={{
                        fontSize: 13,
                        fontWeight: 600,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {doc.title}
                    </span>
                    <span className={`ui-badge ${author.isBot ? "ui-badge-accent" : ""}`}>
                      {author.isBot ? <Bot size={10} /> : <User size={10} />}
                      <span>{author.label}</span>
                    </span>
                  </div>
                  <div
                    style={{
                      fontSize: 11.5,
                      color: "var(--text-muted)",
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      marginTop: 3,
                      flexWrap: "wrap",
                    }}
                  >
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
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    disabled={deletingDocSlug === doc.slug}
                    onClick={() => void handleDeleteDoc(doc)}
                    title="删除文档"
                    aria-label={`删除文档 ${doc.title}`}
                    style={{ color: "var(--text-muted)" }}
                  >
                    <Trash2 size={12} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Inline CodeMirror Doc Editor */}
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
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, flexWrap: "wrap" }}>
              <strong style={{ fontSize: 13 }}>
                {creatingNewDoc ? "新建按需文档" : `文档：${selectedDocSlug}`}
              </strong>
              {activeDocAuthor && (
                <span className={`ui-badge ${activeDocAuthor.isBot ? "ui-badge-accent" : ""}`}>
                  {activeDocAuthor.isBot ? <Bot size={10} /> : <User size={10} />}
                  <span>{activeDocAuthor.label}</span>
                </span>
              )}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <div className="nous-segmented">
                <button
                  type="button"
                  className="nous-segmented-item"
                  data-active={!docPreviewMode}
                  style={{ height: 22, padding: "0 7px", fontSize: 11 }}
                  onClick={() => setDocPreviewMode(false)}
                >
                  <Pencil size={10} /> 编辑
                </button>
                <button
                  type="button"
                  className="nous-segmented-item"
                  data-active={docPreviewMode}
                  style={{ height: 22, padding: "0 7px", fontSize: 11 }}
                  onClick={() => setDocPreviewMode(true)}
                >
                  <Eye size={10} /> 预览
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
            <div className="nous-skeleton" style={{ height: 220 }} />
          ) : !creatingNewDoc && loadDocError ? (
            <div
              data-testid="workstream-doc-load-error"
              role="alert"
              style={{
                padding: "20px 14px",
                borderRadius: "var(--radius-sm, 6px)",
                border: "1px solid var(--status-danger)",
                background: "var(--status-danger-bg)",
                color: "var(--status-danger)",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: 8,
                textAlign: "center",
                fontSize: 12.5,
              }}
            >
              <AlertTriangle size={18} />
              <div style={{ fontWeight: 600 }}>加载按需文档失败</div>
              <div style={{ color: "var(--text-secondary)", fontSize: 12 }}>{loadDocError}</div>
              <button
                type="button"
                data-testid="workstream-doc-retry-btn"
                className="ui-btn ui-btn-sm"
                onClick={() => {
                  if (!selectedDocSlug) return;
                  const fallbackSummary: WorkstreamDocSummary = selectedDocSummary ?? {
                    id: selectedDocSlug,
                    workstreamId,
                    slug: selectedDocSlug,
                    title: docTitleInput || selectedDocSlug,
                    byteSize: 0,
                    updatedAt: Date.now(),
                  };
                  void handleOpenDoc(fallbackSummary);
                }}
              >
                <RefreshCw size={12} />
                <span>重试</span>
              </button>
            </div>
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
                    aria-invalid={!isArchived && docTitleInput.trim().length === 0}
                    required
                  />
                  {!isArchived && docTitleInput.trim().length === 0 && (
                    <div style={{ fontSize: 11, color: "var(--status-warn)", marginTop: 3 }}>
                      请先填写文档标题后再保存
                    </div>
                  )}
                </div>
                <div>
                  <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                    文档标识（Slug）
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
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 6 }}>
                  <label style={{ fontSize: 11.5, fontWeight: 600 }}>文档正文 (Markdown)</label>
                  {!isArchived && (
                    <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                      {formatShortcut("S")} 保存
                    </span>
                  )}
                </div>

                <WorkstreamMarkdownEditor
                  key={creatingNewDoc ? "__new_doc__" : selectedDocSlug ?? "__doc__"}
                  value={docContentInput}
                  onChange={setDocContentInput}
                  theme={theme}
                  readOnly={isArchived}
                  previewMode={docPreviewMode}
                  onPreviewModeChange={setDocPreviewMode}
                  height={260}
                  minPreviewHeight={180}
                  maxPreviewHeight={380}
                  previewEventId={`ws_doc_${selectedDocSlug ?? "new"}`}
                  previewEmptyText="暂无文档内容。"
                  placeholder="输入详细设计文档、需求说明、接口定义或评审清单..."
                  onSave={handleShortcutSave}
                />

                {isNearLimit && (
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 5,
                      fontSize: 11.5,
                      color: "var(--status-warn)",
                      marginTop: 6,
                    }}
                  >
                    <AlertTriangle size={12} style={{ flexShrink: 0 }} />
                    <span>篇幅接近 64 KB 上限（当前 {formatByteSize(docBytes)}）。</span>
                  </div>
                )}
                {isOverLimit && (
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 5,
                      fontSize: 11.5,
                      color: "var(--status-danger)",
                      marginTop: 6,
                    }}
                  >
                    <AlertTriangle size={12} style={{ flexShrink: 0 }} />
                    <span>已超出 64 KB 上限（当前 {formatByteSize(docBytes)}），请精简或拆分为多篇文档。</span>
                  </div>
                )}
              </div>

              {!isArchived && (
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                  <span style={{ fontSize: 11.5, color: "var(--status-warn)" }}>
                    {docTitleInput.trim().length === 0 ? "需填写文档标题后才可保存。" : ""}
                  </span>
                  <button
                    type="submit"
                    className="ui-btn ui-btn-primary ui-btn-sm"
                    disabled={savingDoc || isOverLimit || docTitleInput.trim().length === 0 || (!creatingNewDoc && !docDirty)}
                    title={docTitleInput.trim().length === 0 ? "请先填写文档标题" : `保存按需文档 (${formatShortcut("S")})`}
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

