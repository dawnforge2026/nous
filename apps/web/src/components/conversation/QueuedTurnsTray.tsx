import { useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  ListOrdered,
  Paperclip,
  Pencil,
  Play,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import type { SessionQueueState } from "../../lib/api.js";
import { useImeCompositionGuard } from "../../lib/ime.js";

export interface QueuedTurnsTrayProps {
  queue: SessionQueueState;
  isRunning: boolean;
  busyItemId?: string | null;
  resuming?: boolean;
  clearing?: boolean;
  onEditItem: (itemId: string, userPrompt: string) => Promise<void>;
  onMoveItem: (itemId: string, nextPosition: number) => Promise<void>;
  onDeleteItem: (itemId: string) => Promise<void>;
  onClearQueue: () => Promise<void>;
  onResumeQueue: () => Promise<void>;
  onPromoteToSteer: (itemId: string) => Promise<void>;
}

export function QueuedTurnsTray({
  queue,
  isRunning,
  busyItemId = null,
  resuming = false,
  clearing = false,
  onEditItem,
  onMoveItem,
  onDeleteItem,
  onClearQueue,
  onResumeQueue,
  onPromoteToSteer,
}: QueuedTurnsTrayProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const editIme = useImeCompositionGuard();

  if (queue.items.length === 0 && !queue.paused) {
    return null;
  }

  const startEdit = (itemId: string, currentText: string) => {
    setEditingId(itemId);
    setEditDraft(currentText);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditDraft("");
  };

  const commitEdit = async (itemId: string) => {
    const clean = editDraft.trim();
    if (!clean) return;
    await onEditItem(itemId, clean);
    setEditingId(null);
    setEditDraft("");
  };

  return (
    <div className="nous-queue-tray-wrap">
      <section
        className="nous-queue-tray"
        data-testid="queued-turns-tray"
        data-paused={queue.paused ? "true" : "false"}
        aria-label="待发跟进指令队列"
      >
        {/* Header bar */}
        <div className="nous-queue-tray-header">
          <button
            type="button"
            className="nous-queue-tray-toggle"
            data-testid="queued-turns-collapse-toggle"
            aria-expanded={!collapsed}
            aria-label={collapsed ? "展开待发队列" : "折叠待发队列"}
            onClick={() => setCollapsed((c) => !c)}
          >
            {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
            <ListOrdered size={13} color="var(--accent-primary)" />
            <span className="nous-queue-tray-title">
              待发队列 · {queue.items.length} 条
            </span>
            {queue.paused && (
              <span className="nous-queue-paused-pill" data-testid="queued-turns-paused-pill">
                已暂停
              </span>
            )}
          </button>

          <div className="nous-queue-tray-header-actions">
            {queue.paused && (
              <button
                type="button"
                className="ui-btn ui-btn-primary ui-btn-xs"
                data-testid="queued-turn-resume-header-btn"
                disabled={resuming || clearing}
                onClick={() => void onResumeQueue()}
                title="取消暂停并立即按序执行下一条排队指令"
              >
                <Play size={11} />
                <span>继续执行</span>
              </button>
            )}
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              data-testid="queued-turns-clear-btn"
              disabled={clearing || resuming}
              onClick={() => void onClearQueue()}
              aria-label="清空全部排队指令"
              title="清空全部排队指令"
            >
              <Trash2 size={11.5} />
              <span>清空</span>
            </button>
          </div>
        </div>

        {/* Calm amber notice banner when queue is safety-paused after error/cancel/budget */}
        {queue.paused && (
          <div
            className="nous-queue-paused-banner"
            data-testid="queued-turns-paused-banner"
            role="status"
          >
            <div className="nous-queue-paused-banner-text">
              <AlertTriangle size={13.5} style={{ flexShrink: 0 }} />
              <span>
                因上轮异常/取消已暂停队列
                {queue.pauseReason ? `：${queue.pauseReason}` : ""}
              </span>
            </div>
            <div className="nous-queue-paused-banner-actions">
              <button
                type="button"
                className="ui-btn ui-btn-primary ui-btn-xs"
                data-testid="queued-turn-resume-btn"
                disabled={resuming || clearing}
                onClick={() => void onResumeQueue()}
              >
                <Play size={11} />
                <span>{resuming ? "恢复中..." : "继续执行队列"}</span>
              </button>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                data-testid="queued-turn-paused-clear-btn"
                disabled={clearing || resuming}
                onClick={() => void onClearQueue()}
              >
                清空
              </button>
            </div>
          </div>
        )}

        {/* Ordered FIFO list */}
        {!collapsed && queue.items.length > 0 && (
          <ul className="nous-queue-list">
            {queue.items.map((item, idx) => {
              const isEditing = editingId === item.id;
              const isItemBusy = busyItemId === item.id || clearing || resuming;
              return (
                <li
                  key={item.id}
                  className="nous-queue-row"
                  data-testid={`queued-turn-item-${item.id}`}
                  data-position={item.position}
                >
                  <span className="nous-queue-index mono">#{idx + 1}</span>

                  {isEditing ? (
                    <div className="nous-queue-edit-wrap">
                      <input
                        type="text"
                        className="ui-input nous-queue-edit-input"
                        data-testid={`queued-turn-edit-input-${item.id}`}
                        aria-label={`编辑第 ${idx + 1} 条排队指令`}
                        value={editDraft}
                        autoFocus
                        onChange={(e) => setEditDraft(e.target.value)}
                        {...editIme.compositionProps}
                        onKeyDown={(e) => {
                          if (editIme.isImeEnterOrComposing(e)) return;
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void commitEdit(item.id);
                          } else if (e.key === "Escape") {
                            e.preventDefault();
                            cancelEdit();
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="ui-btn ui-btn-primary ui-btn-xs"
                        data-testid={`queued-turn-edit-save-${item.id}`}
                        aria-label="保存修改"
                        disabled={isItemBusy || !editDraft.trim()}
                        onClick={() => void commitEdit(item.id)}
                      >
                        <Check size={12} />
                      </button>
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-xs"
                        data-testid={`queued-turn-edit-cancel-${item.id}`}
                        aria-label="取消编辑"
                        onClick={cancelEdit}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  ) : (
                    <>
                      <div className="nous-queue-prompt" title={item.userPrompt}>
                        <span className="nous-queue-prompt-text">{item.userPrompt}</span>
                        {item.artifacts.length > 0 && (
                          <span className="nous-queue-artifact-badge">
                            <Paperclip size={10.5} />
                            <span>{item.artifacts.length}</span>
                          </span>
                        )}
                      </div>

                      <div className="nous-queue-row-actions">
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          data-testid={`queued-turn-edit-${item.id}`}
                          aria-label={`编辑第 ${idx + 1} 条排队指令`}
                          title="编辑指令"
                          disabled={isItemBusy}
                          onClick={() => startEdit(item.id, item.userPrompt)}
                        >
                          <Pencil size={11.5} />
                        </button>
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          data-testid={`queued-turn-up-${item.id}`}
                          aria-label={`上移第 ${idx + 1} 条排队指令`}
                          title="上移"
                          disabled={isItemBusy || idx === 0}
                          onClick={() => void onMoveItem(item.id, idx - 1)}
                        >
                          <ArrowUp size={11.5} />
                        </button>
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          data-testid={`queued-turn-down-${item.id}`}
                          aria-label={`下移第 ${idx + 1} 条排队指令`}
                          title="下移"
                          disabled={isItemBusy || idx === queue.items.length - 1}
                          onClick={() => void onMoveItem(item.id, idx + 1)}
                        >
                          <ArrowDown size={11.5} />
                        </button>
                        {isRunning && (
                          <button
                            type="button"
                            className="ui-btn ui-btn-ghost ui-btn-xs nous-queue-promote-btn"
                            data-testid={`queued-turn-promote-${item.id}`}
                            aria-label={`立即插话发送第 ${idx + 1} 条排队指令`}
                            title="立即插话注入当前运行中的轮次 (Promote to Steer)"
                            disabled={isItemBusy}
                            onClick={() => void onPromoteToSteer(item.id)}
                          >
                            <Zap size={11} />
                            <span>立即插话</span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          data-testid={`queued-turn-delete-${item.id}`}
                          aria-label={`移除第 ${idx + 1} 条排队指令`}
                          title="移除"
                          disabled={isItemBusy}
                          onClick={() => void onDeleteItem(item.id)}
                        >
                          <X size={12} />
                        </button>
                      </div>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
