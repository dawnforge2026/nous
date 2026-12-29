import { useState } from "react";
import { Archive, CheckSquare, Tag, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import {
  bulkSessionsApi,
  type BulkSessionsAction,
  type BulkSessionsResultDto,
  type BulkSessionSkipReason,
} from "../../lib/api.js";
import { useImeCompositionGuard } from "../../lib/ime.js";
import { useConfirm } from "../ConfirmDialog.js";

const SKIP_REASON_LABEL: Record<BulkSessionSkipReason, string> = {
  ACTIVE_RUN: "运行中",
  PENDING_APPROVAL: "待审批/决策",
  NOT_FOUND: "不存在",
};

export function formatBulkResultSummary(result: BulkSessionsResultDto): {
  level: "success" | "warning";
  message: string;
} {
  const actionLabel: Record<BulkSessionsAction, string> = {
    archive: "归档",
    unarchive: "取消归档",
    delete: "删除",
    add_tag: "添加标签",
    remove_tag: "移除标签",
  };
  const verb = actionLabel[result.action];
  const okCount = result.succeededIds.length;
  const skippedCount = result.skipped.length;

  if (skippedCount === 0) {
    return {
      level: "success",
      message: `已${verb} ${okCount} 个会话`,
    };
  }

  const countsByReason = new Map<BulkSessionSkipReason, number>();
  for (const s of result.skipped) {
    countsByReason.set(s.reason, (countsByReason.get(s.reason) ?? 0) + 1);
  }
  const detail = [...countsByReason.entries()]
    .map(([reason, count]) => `${count} 个${SKIP_REASON_LABEL[reason]}`)
    .join("、");

  return {
    level: "warning",
    message:
      okCount > 0
        ? `已${verb} ${okCount} 个会话，跳过 ${skippedCount} 个（${detail}）`
        : `未${verb}任何会话，跳过 ${skippedCount} 个（${detail}）`,
  };
}

export interface SessionBulkActionBarProps {
  hubUrl: string;
  selectedIds: readonly string[];
  totalSelectableCount: number;
  onSelectAll: () => void;
  onClearSelection: () => void;
  onExitBulkMode: () => void;
  onCompleted: (result: BulkSessionsResultDto) => Promise<void> | void;
  /** Optional custom bulk executor for deterministic unit tests. */
  executeBulk?: (
    action: BulkSessionsAction,
    opts?: { tag?: string; cancelPendingWakeups?: boolean },
  ) => Promise<BulkSessionsResultDto>;
}

export function SessionBulkActionBar({
  hubUrl,
  selectedIds,
  totalSelectableCount,
  onSelectAll,
  onClearSelection,
  onExitBulkMode,
  onCompleted,
  executeBulk,
}: SessionBulkActionBarProps) {
  const confirm = useConfirm();
  const tagIme = useImeCompositionGuard();
  const [busyAction, setBusyAction] = useState<BulkSessionsAction | null>(null);
  const [tagInputOpen, setTagInputOpen] = useState(false);
  const [tagDraft, setTagDraft] = useState("");

  const count = selectedIds.length;
  const allSelected = totalSelectableCount > 0 && count >= totalSelectableCount;

  const runAction = async (
    action: BulkSessionsAction,
    opts?: { tag?: string; cancelPendingWakeups?: boolean },
  ) => {
    if (count === 0 || busyAction) return;

    if (action === "archive") {
      const ok = await confirm({
        title: `批量归档 ${count} 个会话？`,
        description: "运行中或存在待审批/待决策项的会话将被自动跳过，其余空闲会话将归档并取消未触发的定时唤醒。",
        confirmLabel: "确认归档",
        variant: "default",
      });
      if (!ok) return;
    } else if (action === "delete") {
      const ok = await confirm({
        title: `永久删除 ${count} 个会话？`,
        description: "删除后会话历史不可恢复；运行中或存在待审批/待决策项的会话将被自动跳过。",
        confirmLabel: "永久删除",
        variant: "danger",
      });
      if (!ok) return;
    }

    setBusyAction(action);
    try {
      const result = executeBulk
        ? await executeBulk(action, opts)
        : await bulkSessionsApi(hubUrl, {
            sessionIds: [...selectedIds],
            action,
            ...(opts?.tag ? { tag: opts.tag } : {}),
            ...(opts?.cancelPendingWakeups !== undefined
              ? { cancelPendingWakeups: opts.cancelPendingWakeups }
              : {}),
          });
      const summary = formatBulkResultSummary(result);
      if (summary.level === "success") {
        toast.success(summary.message);
      } else {
        toast.warning(summary.message);
      }
      if (action === "add_tag") {
        setTagDraft("");
        setTagInputOpen(false);
      }
      await onCompleted(result);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "批量操作失败");
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div
      data-testid="session-bulk-action-bar"
      style={{
        flexShrink: 0,
        borderTop: "1px solid var(--border-subtle)",
        background: "var(--bg-surface)",
        padding: "8px 10px",
        display: "flex",
        flexDirection: "column",
        gap: 6,
        boxShadow: "0 -4px 12px color-mix(in srgb, var(--shadow-color, #000) 8%, transparent)",
      }}
    >
      {/* Top row: Selected count + Select All / Clear + Exit */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
        }}
      >
        <span
          data-testid="bulk-selected-count"
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 5,
            fontSize: 11.5,
            fontWeight: 600,
            color: "var(--text-primary)",
          }}
        >
          <CheckSquare size={12.5} color="var(--accent-primary)" />
          <span>已选 {count} 项</span>
        </span>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
          <button
            type="button"
            data-testid="bulk-select-all-btn"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            style={{ height: 22, padding: "0 6px", fontSize: 11 }}
            disabled={totalSelectableCount === 0 || Boolean(busyAction)}
            onClick={allSelected ? onClearSelection : onSelectAll}
          >
            {allSelected ? "取消全选" : "全选"}
          </button>
          <button
            type="button"
            data-testid="bulk-exit-btn"
            className="nous-icon-btn"
            style={{ width: 22, height: 22, minWidth: 22, minHeight: 22 }}
            onClick={onExitBulkMode}
            title="退出多选管理"
            aria-label="退出多选管理"
          >
            <X size={12.5} />
          </button>
        </div>
      </div>

      {/* Inline Add-Tag Input */}
      {tagInputOpen && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (tagIme.isRecentlyComposing()) return;
            const clean = tagDraft.trim();
            if (!clean) return;
            void runAction("add_tag", { tag: clean });
          }}
          style={{ display: "flex", alignItems: "center", gap: 4 }}
        >
          <input
            type="text"
            autoFocus
            data-testid="bulk-tag-input"
            className="ui-input"
            placeholder="输入标签名（如 release）"
            value={tagDraft}
            maxLength={32}
            onChange={(e) => setTagDraft(e.target.value)}
            {...tagIme.compositionProps}
            onKeyDown={(e) => {
              if (tagIme.blockPostCompositionFormEnter(e)) return;
              if (e.key === "Escape") {
                e.stopPropagation();
                setTagInputOpen(false);
              }
            }}
            style={{ flex: 1, height: 26, fontSize: 11.5, padding: "0 7px" }}
          />
          <button
            type="submit"
            data-testid="bulk-tag-apply-btn"
            className="ui-btn ui-btn-primary ui-btn-xs"
            disabled={!tagDraft.trim() || count === 0 || Boolean(busyAction)}
            style={{ height: 26, padding: "0 8px", fontSize: 11 }}
          >
            应用
          </button>
        </form>
      )}

      {/* Action Buttons Row */}
      <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
        <button
          type="button"
          data-testid="bulk-add-tag-btn"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          disabled={count === 0 || Boolean(busyAction)}
          onClick={() => setTagInputOpen((v) => !v)}
          style={{
            flex: 1,
            height: 26,
            fontSize: 11,
            gap: 4,
            border: "1px solid var(--border-hairline)",
          }}
        >
          <Tag size={11.5} />
          <span>加标签</span>
        </button>
        <button
          type="button"
          data-testid="bulk-archive-btn"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          disabled={count === 0 || Boolean(busyAction)}
          onClick={() => void runAction("archive", { cancelPendingWakeups: true })}
          style={{
            flex: 1,
            height: 26,
            fontSize: 11,
            gap: 4,
            border: "1px solid var(--border-hairline)",
          }}
        >
          <Archive size={11.5} />
          <span>归档</span>
        </button>
        <button
          type="button"
          data-testid="bulk-delete-btn"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          disabled={count === 0 || Boolean(busyAction)}
          onClick={() => void runAction("delete")}
          style={{
            flex: 1,
            height: 26,
            fontSize: 11,
            gap: 4,
            color: count > 0 ? "var(--status-danger)" : undefined,
            border: "1px solid var(--border-hairline)",
          }}
        >
          <Trash2 size={11.5} />
          <span>删除</span>
        </button>
      </div>
    </div>
  );
}
