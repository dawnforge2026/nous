import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, Bot, Eye, Lock, Pencil, Plus, Save, Sparkles, X } from "lucide-react";
import "../../styles/views-v2.css";
import {
  formatByteSize,
  formatRelativeTime,
  hubFetch,
  parseWorkstreamTags,
  utf8ByteLength,
  WORKSTREAM_BRIEF_MAX_BYTES,
  type BotSummary,
  type WorkstreamRecord,
} from "../../lib/api.js";
import { useImeCompositionGuard } from "../../lib/ime.js";
import { formatShortcut } from "../../lib/platform.js";
import {
  briefFieldsFromWorkstream,
  isBriefDraftDirty,
  resolveBriefSyncAction,
  type BriefDraftFields,
} from "./helpers.js";
import { WorkstreamMarkdownEditor } from "./WorkstreamMarkdownEditor.js";

export interface WorkstreamBriefTabProps {
  hubUrl: string;
  workstream: WorkstreamRecord;
  bots: BotSummary[];
  theme: "light" | "dark";
  /**
   * Incremented by WorkstreamView only when `loadDetail({ preserveBriefDraft: false })`
   * explicitly requests discarding any local draft (e.g. after archive/reopen).
   */
  forceResetSeq: number;
  onWorkstreamSaved: (updated: WorkstreamRecord) => void;
  onBriefDirtyChange?: (dirty: boolean) => void;
}

const BRIEF_WARN_THRESHOLD = Math.floor(WORKSTREAM_BRIEF_MAX_BYTES * 0.8);

export const WorkstreamBriefTab = memo(function WorkstreamBriefTab({
  hubUrl,
  workstream,
  bots,
  theme,
  forceResetSeq,
  onWorkstreamSaved,
  onBriefDirtyChange,
}: WorkstreamBriefTabProps) {
  const isArchived = workstream.status === "archived";
  const initialFields = briefFieldsFromWorkstream(workstream);

  const [syncedBaseline, setSyncedBaseline] = useState<BriefDraftFields>(initialFields);
  const [editTitle, setEditTitle] = useState(initialFields.title);
  const [editCoordinatorBotId, setEditCoordinatorBotId] = useState(initialFields.coordinatorBotId);
  const [editTagsText, setEditTagsText] = useState(initialFields.tagsText);
  const [tagInputDraft, setTagInputDraft] = useState("");
  const [editBriefMd, setEditBriefMd] = useState(initialFields.briefMd);
  // Notion / Linear reading-first default: render clean Markdown reading view by default
  const [briefPreviewMode, setBriefPreviewMode] = useState<boolean>(true);
  const [savingBrief, setSavingBrief] = useState(false);

  const tagIme = useImeCompositionGuard();

  const syncedWorkstreamIdRef = useRef<string>(workstream.id);
  const workstreamIdRef = useRef<string>(workstream.id);
  const prevStatusRef = useRef(workstream.status);
  const prevForceResetSeqRef = useRef(forceResetSeq);
  const lastReportedDirtyRef = useRef<boolean>(false);
  const editTitleRef = useRef(editTitle);
  const editCoordinatorBotIdRef = useRef(editCoordinatorBotId);
  const editTagsTextRef = useRef(editTagsText);
  const editBriefMdRef = useRef(editBriefMd);
  workstreamIdRef.current = workstream.id;
  editTitleRef.current = editTitle;
  editCoordinatorBotIdRef.current = editCoordinatorBotId;
  editTagsTextRef.current = editTagsText;
  editBriefMdRef.current = editBriefMd;

  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const briefBytes = useMemo(() => utf8ByteLength(editBriefMd), [editBriefMd]);
  const isOverLimit = briefBytes > WORKSTREAM_BRIEF_MAX_BYTES;
  const isNearLimit = !isOverLimit && briefBytes >= BRIEF_WARN_THRESHOLD;

  const tagList = useMemo(() => parseWorkstreamTags(editTagsText), [editTagsText]);

  const commitTagsList = useCallback((nextTags: string[]) => {
    setEditTagsText(nextTags.join(", "));
  }, []);

  const addTagChip = useCallback(
    (raw: string) => {
      const additions = parseWorkstreamTags(raw);
      if (additions.length === 0) return;
      const merged = [...tagList];
      for (const item of additions) {
        if (!merged.includes(item)) merged.push(item);
      }
      commitTagsList(merged);
      setTagInputDraft("");
    },
    [tagList, commitTagsList],
  );

  const removeTagChip = useCallback(
    (tag: string) => {
      commitTagsList(tagList.filter((t) => t !== tag));
    },
    [tagList, commitTagsList],
  );

  const briefDirty = useMemo(() => {
    if (isArchived) return false;
    return (
      Boolean(tagInputDraft.trim()) ||
      isBriefDraftDirty(syncedBaseline, {
        title: editTitle,
        coordinatorBotId: editCoordinatorBotId,
        tagsText: editTagsText,
        briefMd: editBriefMd,
      })
    );
  }, [isArchived, tagInputDraft, syncedBaseline, editTitle, editCoordinatorBotId, editTagsText, editBriefMd]);

  // Keep parent ref updated ONLY when boolean dirty state flips (zero parent re-renders while typing)
  useEffect(() => {
    if (lastReportedDirtyRef.current !== briefDirty) {
      lastReportedDirtyRef.current = briefDirty;
      onBriefDirtyChange?.(briefDirty);
    }
  }, [briefDirty, onBriefDirtyChange]);

  useEffect(() => {
    return () => {
      if (lastReportedDirtyRef.current) {
        lastReportedDirtyRef.current = false;
        onBriefDirtyChange?.(false);
      }
    };
  }, [onBriefDirtyChange]);

  const syncedBaselineRef = useRef<BriefDraftFields>(syncedBaseline);
  syncedBaselineRef.current = syncedBaseline;

  // Sync incoming server workstream updates without ever clobbering an unsaved draft
  useEffect(() => {
    const workstreamSwitched = syncedWorkstreamIdRef.current !== workstream.id;
    const forceResetChanged = prevForceResetSeqRef.current !== forceResetSeq;
    const statusChanged = prevStatusRef.current !== workstream.status;
    const action = resolveBriefSyncAction({
      prevWorkstreamId: syncedWorkstreamIdRef.current,
      nextWorkstreamId: workstream.id,
      briefDirty,
      preserveBriefDraft: !forceResetChanged,
    });

    if (workstreamSwitched || statusChanged) {
      setBriefPreviewMode(true);
      setTagInputDraft("");
    }

    syncedWorkstreamIdRef.current = workstream.id;
    prevStatusRef.current = workstream.status;
    prevForceResetSeqRef.current = forceResetSeq;

    if (action === "replace") {
      const next = briefFieldsFromWorkstream(workstream);
      if (workstreamSwitched || forceResetChanged || isBriefDraftDirty(syncedBaselineRef.current, next)) {
        setSyncedBaseline(next);
        setEditTitle(next.title);
        setEditCoordinatorBotId(next.coordinatorBotId);
        setEditTagsText(next.tagsText);
        setEditBriefMd(next.briefMd);
      }
    }
  }, [
    workstream.id,
    workstream.status,
    workstream.title,
    workstream.coordinatorBotId,
    workstream.briefMd,
    workstream.updatedAt,
    workstream.tags,
    forceResetSeq,
    briefDirty,
  ]);

  const handleSaveBrief = useCallback(
    async (e?: React.FormEvent) => {
      e?.preventDefault();
      if (isArchived || savingBrief) return;
      if (!editTitle.trim()) {
        toast.error("需求标题不能为空");
        return;
      }
      if (briefBytes > WORKSTREAM_BRIEF_MAX_BYTES) {
        toast.error("需求共享背景篇幅超出 8 KB 上限，请将长文档拆分至右侧按需文档");
        return;
      }
      // Flush any uncommitted inline tag input before saving
      let finalTags = tagList;
      if (tagInputDraft.trim()) {
        const extra = parseWorkstreamTags(tagInputDraft);
        finalTags = [...tagList];
        for (const t of extra) {
          if (!finalTags.includes(t)) finalTags.push(t);
        }
        setEditTagsText(finalTags.join(", "));
        setTagInputDraft("");
      }
      const nextTagsText = finalTags.join(", ");
      const effectiveDirty = isBriefDraftDirty(syncedBaseline, {
        title: editTitle,
        coordinatorBotId: editCoordinatorBotId,
        tagsText: nextTagsText,
        briefMd: editBriefMd,
      });
      if (!effectiveDirty) return;
      const submittedWorkstreamId = workstream.id;
      const submittedTitle = editTitle;
      const submittedCoordinatorBotId = editCoordinatorBotId;
      const submittedTagsText = nextTagsText;
      const submittedBriefMd = editBriefMd;
      setSavingBrief(true);
      try {
        const res = await hubFetch<{ workstream: WorkstreamRecord }>(
          hubUrl,
          `/api/v1/workstreams/${encodeURIComponent(submittedWorkstreamId)}`,
          {
            method: "PATCH",
            body: JSON.stringify({
              title: submittedTitle.trim(),
              coordinatorBotId: submittedCoordinatorBotId || null,
              briefMd: submittedBriefMd,
              tags: finalTags,
            }),
          },
        );
        const savedFields = briefFieldsFromWorkstream(res.workstream);
        if (workstreamIdRef.current === submittedWorkstreamId) {
          setSyncedBaseline(savedFields);
          if (editTitleRef.current === submittedTitle) {
            setEditTitle(savedFields.title);
          }
          if (editCoordinatorBotIdRef.current === submittedCoordinatorBotId) {
            setEditCoordinatorBotId(savedFields.coordinatorBotId);
          }
          if (editTagsTextRef.current === submittedTagsText) {
            setEditTagsText(savedFields.tagsText);
          }
          if (editBriefMdRef.current === submittedBriefMd) {
            setEditBriefMd(savedFields.briefMd);
          }
        }
        toast.success("已保存需求共享背景与约束");
        onWorkstreamSaved(res.workstream);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "保存需求背景失败");
      } finally {
        setSavingBrief(false);
      }
    },
    [
      isArchived,
      savingBrief,
      editTitle,
      briefBytes,
      tagList,
      tagInputDraft,
      syncedBaseline,
      hubUrl,
      workstream.id,
      editCoordinatorBotId,
      editBriefMd,
      onWorkstreamSaved,
    ],
  );

  const handleShortcutSave = useCallback(() => {
    void handleSaveBrief();
  }, [handleSaveBrief]);

  const coordinatorBot = editCoordinatorBotId ? botById.get(editCoordinatorBotId) ?? null : null;

  return (
    <form
      onSubmit={(e) => void handleSaveBrief(e)}
      className="v2-ws-brief-card"
      data-testid="workstream-brief-tab"
      data-mode={briefPreviewMode ? "reading" : "editing"}
    >
      {/* Top Header Strip */}
      <div className="v2-ws-reading-header">
        <div style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0, flex: 1 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
            <Sparkles size={15} color="var(--accent-primary)" />
            <strong style={{ fontSize: 14 }}>需求共享背景与约束</strong>
            {briefDirty && <span className="ui-badge ui-badge-warn">未保存</span>}
            {coordinatorBot && (
              <span className="ui-badge ui-badge-accent">
                <Bot size={11} />
                <span>负责人 · {coordinatorBot.name}</span>
              </span>
            )}
          </div>
          {briefPreviewMode && editTitle && (
            <h2 className="v2-ws-reading-title">{editTitle}</h2>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          {!isArchived && briefPreviewMode ? (
            <button
              type="button"
              data-testid="workstream-brief-edit-btn"
              className="ui-btn ui-btn-sm"
              onClick={() => setBriefPreviewMode(false)}
            >
              <Pencil size={12} />
              <span>编辑</span>
            </button>
          ) : !isArchived ? (
            <div className="nous-segmented">
              <button
                type="button"
                data-testid="workstream-brief-edit-btn"
                className="nous-segmented-item"
                data-active={!briefPreviewMode}
                style={{ height: 26, padding: "0 9px", fontSize: 12 }}
                onClick={() => setBriefPreviewMode(false)}
              >
                <Pencil size={11} /> 编辑
              </button>
              <button
                type="button"
                data-testid="workstream-brief-preview-btn"
                className="nous-segmented-item"
                data-active={briefPreviewMode}
                style={{ height: 26, padding: "0 9px", fontSize: 12 }}
                onClick={() => setBriefPreviewMode(true)}
              >
                <Eye size={11} /> 阅读
              </button>
            </div>
          ) : (
            <span className="ui-badge">已归档 · 只读</span>
          )}
        </div>
      </div>

      {/* Reading Mode: Interactive Tag Chips + Clean Rendered Markdown (Double-Click to Edit) */}
      {briefPreviewMode ? (
        <>
          {tagList.length > 0 && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }} data-testid="workstream-tag-chips">
              {tagList.map((tag) => (
                <span key={tag} className="v2-tag-chip">
                  <span>#{tag}</span>
                </span>
              ))}
            </div>
          )}

          <div
            data-testid="workstream-brief-reading-surface"
            onDoubleClick={() => {
              if (!isArchived) setBriefPreviewMode(false);
            }}
            title={!isArchived ? "双击正文进入编辑模式" : undefined}
          >
            <WorkstreamMarkdownEditor
              value={editBriefMd}
              onChange={setEditBriefMd}
              theme={theme}
              readOnly={isArchived}
              previewMode={true}
              onPreviewModeChange={setBriefPreviewMode}
              height={290}
              minPreviewHeight={220}
              maxPreviewHeight={540}
              previewEventId={`ws_brief_${workstream.id}`}
              previewEmptyText="暂无需求共享背景与约束内容，点击右上角「编辑」或双击此处开始撰写。"
              placeholder="记录本需求的背景目标、核心接口约定与非目标边界..."
              onSave={handleShortcutSave}
            />
          </div>

          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              flexWrap: "wrap",
              fontSize: 11.5,
              color: "var(--text-muted)",
            }}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
              <Lock size={12} />
              <span>
                {coordinatorBot
                  ? `由负责人 Bot（${coordinatorBot.name}）或你统一维护 · 每轮自动同步给活跃会话`
                  : "所有活跃会话将自动同步读取本共享背景"}
              </span>
            </span>
            <span>更新于 {formatRelativeTime(workstream.updatedAt)}</span>
          </div>
        </>
      ) : (
        <>
          {/* Coordination notice */}
          <div
            style={{
              padding: "7px 10px",
              borderRadius: "var(--radius-sm, 6px)",
              background: editCoordinatorBotId ? "var(--accent-teal-soft)" : "var(--bg-subtle)",
              color: editCoordinatorBotId ? "var(--accent-teal)" : "var(--text-secondary)",
              fontSize: 12,
              display: "flex",
              alignItems: "center",
              gap: 7,
              lineHeight: 1.45,
            }}
          >
            <Lock size={13} style={{ flexShrink: 0 }} />
            <span>
              {editCoordinatorBotId
                ? `由负责人 Bot（${botById.get(editCoordinatorBotId)?.name ?? editCoordinatorBotId}）或你统一维护；本需求下所有会话将自动同步读取。`
                : "未指定负责人 Bot：你与参与本需求的可读写 Bot 均可协同维护。"}
            </span>
          </div>

          {/* Compact Metadata Controls */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 170px), 1fr))", gap: 10 }}>
            <div>
              <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>需求标题</label>
              <input
                className="ui-input"
                value={editTitle}
                disabled={isArchived}
                onChange={(e) => setEditTitle(e.target.value)}
              />
            </div>
            <div>
              <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>负责人 Bot</label>
              <select
                className="ui-select"
                value={editCoordinatorBotId}
                disabled={isArchived}
                onChange={(e) => setEditCoordinatorBotId(e.target.value)}
              >
                <option value="">不指定（自由协同）</option>
                {bots.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Interactive Removable Tag Chips + Inline Enter-to-Add */}
          <div>
            <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
              标签（回车添加）
            </label>
            <div className="v2-tag-chips-box" data-testid="workstream-tag-chips-editor">
              {tagList.map((tag) => (
                <span key={tag} className="v2-tag-chip" data-testid={`workstream-tag-chip-${tag}`}>
                  <span>#{tag}</span>
                  {!isArchived && (
                    <button
                      type="button"
                      className="v2-tag-chip-remove"
                      aria-label={`移除标签 ${tag}`}
                      onClick={() => removeTagChip(tag)}
                    >
                      <X size={11} />
                    </button>
                  )}
                </span>
              ))}
              {!isArchived && (
                <input
                  type="text"
                  data-testid="workstream-tag-input"
                  className="v2-tag-inline-input"
                  value={tagInputDraft}
                  placeholder={tagList.length === 0 ? "输入标签后按 Enter（如 release, ui）" : "添加标签…"}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (val.includes(",") || val.includes("，")) {
                      addTagChip(val);
                    } else {
                      setTagInputDraft(val);
                    }
                  }}
                  onBlur={() => {
                    if (tagInputDraft.trim()) addTagChip(tagInputDraft);
                  }}
                  {...tagIme.compositionProps}
                  onKeyDown={(e) => {
                    if (tagIme.isImeEnterOrComposing(e)) return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      addTagChip(tagInputDraft);
                    } else if (e.key === "Backspace" && !tagInputDraft && tagList.length > 0) {
                      e.preventDefault();
                      commitTagsList(tagList.slice(0, -1));
                    }
                  }}
                />
              )}
              {!isArchived && tagInputDraft.trim() && (
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  onClick={() => addTagChip(tagInputDraft)}
                >
                  <Plus size={11} />
                  <span>添加</span>
                </button>
              )}
            </div>
          </div>

          {/* CodeMirror Markdown Editor */}
          <div>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 6 }}>
              <label style={{ fontSize: 11.5, fontWeight: 600 }}>背景与约束正文（每轮自动同步给活跃会话）</label>
              <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                {formatShortcut("S")} 保存
              </span>
            </div>

            <WorkstreamMarkdownEditor
              value={editBriefMd}
              onChange={setEditBriefMd}
              theme={theme}
              readOnly={isArchived}
              previewMode={false}
              onPreviewModeChange={setBriefPreviewMode}
              height={290}
              minPreviewHeight={240}
              maxPreviewHeight={460}
              previewEventId={`ws_brief_${workstream.id}`}
              previewEmptyText="暂无需求共享背景与约束内容。"
              placeholder="记录本需求的背景目标、核心接口约定与非目标边界（较长方案可拆分至右侧按需文档）..."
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
                <span>
                  篇幅接近 8 KB 建议上限（当前 {formatByteSize(briefBytes)}），较长资料建议放入右侧按需文档。
                </span>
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
                <span>
                  已超出 8 KB 上限（当前 {formatByteSize(briefBytes)}），请精简或将详细方案移入右侧按需文档。
                </span>
              </div>
            )}
          </div>

          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
              更新于 {formatRelativeTime(workstream.updatedAt)}
            </span>
            <button
              type="submit"
              className="ui-btn ui-btn-primary ui-btn-sm"
              disabled={savingBrief || isOverLimit || (!briefDirty && !tagInputDraft.trim())}
              title={`保存需求共享背景 (${formatShortcut("S")})`}
            >
              <Save size={13} />
              <span>{savingBrief ? "保存中..." : "保存背景与约束"}</span>
            </button>
          </div>
        </>
      )}
    </form>
  );
});
