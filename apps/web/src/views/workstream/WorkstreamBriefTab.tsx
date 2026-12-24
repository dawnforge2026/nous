import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, Eye, Lock, Pencil, Save, Sparkles } from "lucide-react";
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
  const [editBriefMd, setEditBriefMd] = useState(initialFields.briefMd);
  // Default archived workstreams to Preview mode instead of Edit mode
  const [briefPreviewMode, setBriefPreviewMode] = useState<boolean>(isArchived);
  const [savingBrief, setSavingBrief] = useState(false);

  const syncedWorkstreamIdRef = useRef<string>(workstream.id);
  const prevStatusRef = useRef(workstream.status);
  const prevForceResetSeqRef = useRef(forceResetSeq);
  const lastReportedDirtyRef = useRef<boolean>(false);

  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const briefBytes = useMemo(() => utf8ByteLength(editBriefMd), [editBriefMd]);
  const isOverLimit = briefBytes > WORKSTREAM_BRIEF_MAX_BYTES;
  const isNearLimit = !isOverLimit && briefBytes >= BRIEF_WARN_THRESHOLD;

  const briefDirty = useMemo(() => {
    if (isArchived) return false;
    return isBriefDraftDirty(syncedBaseline, {
      title: editTitle,
      coordinatorBotId: editCoordinatorBotId,
      tagsText: editTagsText,
      briefMd: editBriefMd,
    });
  }, [isArchived, syncedBaseline, editTitle, editCoordinatorBotId, editTagsText, editBriefMd]);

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
      setBriefPreviewMode(workstream.status === "archived");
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
      if (!briefDirty) return;
      setSavingBrief(true);
      try {
        const res = await hubFetch<{ workstream: WorkstreamRecord }>(
          hubUrl,
          `/api/v1/workstreams/${encodeURIComponent(workstream.id)}`,
          {
            method: "PATCH",
            body: JSON.stringify({
              title: editTitle.trim(),
              coordinatorBotId: editCoordinatorBotId || null,
              briefMd: editBriefMd,
              tags: parseWorkstreamTags(editTagsText),
            }),
          },
        );
        const savedFields = briefFieldsFromWorkstream(res.workstream);
        setSyncedBaseline(savedFields);
        setEditTitle(savedFields.title);
        setEditCoordinatorBotId(savedFields.coordinatorBotId);
        setEditTagsText(savedFields.tagsText);
        setEditBriefMd(savedFields.briefMd);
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
      briefDirty,
      hubUrl,
      workstream.id,
      editCoordinatorBotId,
      editBriefMd,
      editTagsText,
      onWorkstreamSaved,
    ],
  );

  const handleShortcutSave = useCallback(() => {
    void handleSaveBrief();
  }, [handleSaveBrief]);

  return (
    <form
      onSubmit={(e) => void handleSaveBrief(e)}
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
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
          <Sparkles size={15} color="var(--accent-primary)" />
          <strong style={{ fontSize: 14 }}>需求共享背景与约束</strong>
          {briefDirty && <span className="ui-badge ui-badge-warn">未保存</span>}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <div className="nous-segmented">
            <button
              type="button"
              className="nous-segmented-item"
              data-active={!briefPreviewMode}
              style={{ height: 24, padding: "0 8px", fontSize: 11.5 }}
              onClick={() => setBriefPreviewMode(false)}
            >
              <Pencil size={11} /> 编辑
            </button>
            <button
              type="button"
              className="nous-segmented-item"
              data-active={briefPreviewMode}
              style={{ height: 24, padding: "0 8px", fontSize: 11.5 }}
              onClick={() => setBriefPreviewMode(true)}
            >
              <Eye size={11} /> 预览
            </button>
          </div>
        </div>
      </div>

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

      <div>
        <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
          标签（逗号分隔，可选）
        </label>
        <input
          className="ui-input"
          value={editTagsText}
          disabled={isArchived}
          placeholder="例如：architecture, release, perf"
          onChange={(e) => setEditTagsText(e.target.value)}
        />
      </div>

      {/* CodeMirror Markdown Editor / Preview */}
      <div>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 6 }}>
          <label style={{ fontSize: 11.5, fontWeight: 600 }}>背景与约束正文（每轮自动同步给活跃会话）</label>
          {!isArchived && (
            <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
              {formatShortcut("S")} 保存
            </span>
          )}
        </div>

        <WorkstreamMarkdownEditor
          value={editBriefMd}
          onChange={setEditBriefMd}
          theme={theme}
          readOnly={isArchived}
          previewMode={briefPreviewMode}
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
        {!isArchived && (
          <button
            type="submit"
            className="ui-btn ui-btn-primary ui-btn-sm"
            disabled={savingBrief || isOverLimit || !briefDirty}
            title={`保存需求共享背景 (${formatShortcut("S")})`}
          >
            <Save size={13} />
            <span>{savingBrief ? "保存中..." : "保存背景与约束"}</span>
          </button>
        )}
      </div>
    </form>
  );
});

