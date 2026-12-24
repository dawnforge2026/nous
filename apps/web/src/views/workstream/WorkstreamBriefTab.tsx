import { memo, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Eye, Lock, Pencil, Save, Sparkles } from "lucide-react";
import {
  formatRelativeTime,
  hubFetch,
  parseWorkstreamTags,
  utf8ByteLength,
  WORKSTREAM_BRIEF_MAX_BYTES,
  type BotSummary,
  type WorkstreamRecord,
} from "../../lib/api.js";
import { MarkdownRenderer } from "../../components/MarkdownRenderer.js";
import {
  briefFieldsFromWorkstream,
  byteMeterColor,
  isBriefDraftDirty,
  resolveBriefSyncAction,
  type BriefDraftFields,
} from "./helpers.js";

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

  async function handleSaveBrief(e?: React.FormEvent) {
    e?.preventDefault();
    if (isArchived) return;
    if (!editTitle.trim()) {
      toast.error("事项标题不能为空");
      return;
    }
    if (briefBytes > WORKSTREAM_BRIEF_MAX_BYTES) {
      toast.error(`共享契约超过 ${WORKSTREAM_BRIEF_MAX_BYTES} B 上限，请将长文档移入右侧按需文档`);
      return;
    }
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
      toast.success("已保存事项共享契约与配置");
      onWorkstreamSaved(res.workstream);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "保存事项契约失败");
    } finally {
      setSavingBrief(false);
    }
  }

  return (
    <form
      onSubmit={(e) => void handleSaveBrief(e)}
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
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
          <Sparkles size={15} color="var(--accent-primary)" />
          <strong style={{ fontSize: 14 }}>共享契约 (brief_md)</strong>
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

      {/* Single-Writer Governance Banner */}
      <div
        style={{
          padding: "7px 10px",
          borderRadius: 8,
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
            ? `权威写者：仅主控 Bot（${botById.get(editCoordinatorBotId)?.name ?? editCoordinatorBotId}）或你可编辑`
            : "未指定主控 Bot：你与任意 L1 可读写 Bot 均可更新此契约与文档（L0 只读 Bot 禁止写入）"}
        </span>
      </div>

      {/* Compact Metadata Controls */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 170px), 1fr))", gap: 10 }}>
        <div>
          <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>事项标题</label>
          <input
            className="ui-input"
            value={editTitle}
            disabled={isArchived}
            onChange={(e) => setEditTitle(e.target.value)}
          />
        </div>
        <div>
          <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>主控 Bot（单写者）</label>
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

      {/* Brief Editor / Preview */}
      <div>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 5 }}>
          <label style={{ fontSize: 11.5, fontWeight: 600 }}>契约正文（每轮自动注入活跃会话）</label>
          <span
            className="mono"
            style={{
              fontSize: 11.5,
              fontWeight: 600,
              color: byteMeterColor(briefBytes, WORKSTREAM_BRIEF_MAX_BYTES),
            }}
          >
            {briefBytes} / {WORKSTREAM_BRIEF_MAX_BYTES} B
          </span>
        </div>
        {/* Live UTF-8 capacity meter */}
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
              width: `${Math.min(100, Math.round((briefBytes / WORKSTREAM_BRIEF_MAX_BYTES) * 100))}%`,
              background: byteMeterColor(briefBytes, WORKSTREAM_BRIEF_MAX_BYTES),
              transition: "width 120ms ease",
            }}
          />
        </div>

        {briefPreviewMode ? (
          <div
            style={{
              minHeight: 240,
              maxHeight: 460,
              overflowY: "auto",
              padding: 12,
              borderRadius: 9,
              border: "1px solid var(--border-hairline)",
              background: "var(--bg-subtle)",
            }}
          >
            {editBriefMd.trim() ? (
              <MarkdownRenderer content={editBriefMd} eventId={`ws_brief_${workstream.id}`} theme={theme} />
            ) : (
              <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>暂无共享契约内容。</div>
            )}
          </div>
        ) : (
          <textarea
            className="ui-textarea mono"
            rows={12}
            disabled={isArchived}
            value={editBriefMd}
            onChange={(e) => setEditBriefMd(e.target.value)}
            placeholder="记录本事项的单一事实目标、关键接口契约与非目标边界（硬上限 8 KB，长文档请放右侧按需文档）..."
            style={{ fontSize: 12.5, lineHeight: 1.55, resize: "vertical" }}
          />
        )}
        {briefBytes > WORKSTREAM_BRIEF_MAX_BYTES && (
          <div style={{ fontSize: 11.5, color: "var(--status-danger)", marginTop: 4 }}>
            已超出 8192 B 上限（超出 {briefBytes - WORKSTREAM_BRIEF_MAX_BYTES} B），请精简或拆分至按需文档。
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
            disabled={savingBrief || briefBytes > WORKSTREAM_BRIEF_MAX_BYTES || !briefDirty}
          >
            <Save size={13} />
            <span>{savingBrief ? "保存中..." : "保存契约"}</span>
          </button>
        )}
      </div>
    </form>
  );
});
