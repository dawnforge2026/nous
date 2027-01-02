import { useMemo, useRef, useState } from "react";
import {
  Hash,
  Loader2,
  Pause,
  Play,
  Scale,
  Send,
  Zap,
} from "lucide-react";
import type {
  CollabBoardPostKind,
  CollabMemberRecord,
  CollabRoomRecord,
} from "../../lib/collab-room-api.js";
import { useImeCompositionGuard } from "../../lib/ime.js";

export interface ActiveRoomMentionMatch {
  start: number;
  end: number;
  query: string;
}

/**
 * Pure helper detecting an active `@query` token directly before the caret in the Room composer.
 */
export function detectRoomMentionAtCaret(
  value: string,
  caretPos: number,
): ActiveRoomMentionMatch | null {
  const before = value.slice(0, Math.max(0, caretPos));
  const match = /(?:^|[\s([{"'，。、；：（])@([a-z0-9_-]{0,32})$/i.exec(before);
  if (!match) return null;
  const query = match[1] ?? "";
  const atOffset = before.length - query.length - 1;
  return {
    start: atOffset,
    end: caretPos,
    query: query.toLowerCase(),
  };
}

export function applyRoomMentionCompletion(
  value: string,
  match: ActiveRoomMentionMatch,
  handle: string,
): { nextValue: string; nextCaret: number } {
  const inserted = `@${handle} `;
  const nextValue = value.slice(0, match.start) + inserted + value.slice(match.end);
  return {
    nextValue,
    nextCaret: match.start + inserted.length,
  };
}

export interface CollabComposerProps {
  room: CollabRoomRecord;
  members: CollabMemberRecord[];
  activeChannel: string;
  sending: boolean;
  readyTasksCount: number;
  onSend: (params: { content: string; kind: CollabBoardPostKind }) => Promise<void>;
  onTogglePause: () => Promise<void>;
  onQuickCouncilAdvance?: () => Promise<void>;
  onQuickDispatchTasks?: () => Promise<void>;
}

export function CollabComposer({
  room,
  members,
  activeChannel,
  sending,
  readyTasksCount,
  onSend,
  onTogglePause,
  onQuickCouncilAdvance,
  onQuickDispatchTasks,
}: CollabComposerProps) {
  const [content, setContent] = useState("");
  const [postKind, setPostKind] = useState<CollabBoardPostKind>("chat");
  const [caretPos, setCaretPos] = useState(0);
  const [mentionIndex, setMentionIndex] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const ime = useImeCompositionGuard();

  const mentionableMembers = useMemo(
    () => members.filter((m) => m.state !== "killed" && m.role !== "owner"),
    [members],
  );

  const mentionMatch = useMemo(
    () => detectRoomMentionAtCaret(content, caretPos),
    [content, caretPos],
  );

  const matchedMembers = useMemo(() => {
    if (!mentionMatch) return [];
    const q = mentionMatch.query;
    return mentionableMembers.filter(
      (m) =>
        m.handle.toLowerCase().includes(q) ||
        m.displayName.toLowerCase().includes(q) ||
        m.role.toLowerCase().includes(q),
    );
  }, [mentionMatch, mentionableMembers]);

  const showMentionPopover = Boolean(mentionMatch && matchedMembers.length > 0);
  const clampedMentionIdx =
    matchedMembers.length > 0 ? Math.min(mentionIndex, matchedMembers.length - 1) : 0;

  function selectMention(handle: string) {
    if (!mentionMatch) return;
    const { nextValue, nextCaret } = applyRoomMentionCompletion(
      content,
      mentionMatch,
      handle,
    );
    setContent(nextValue);
    setCaretPos(nextCaret);
    setMentionIndex(0);
    window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCaret, nextCaret);
      }
    });
  }

  async function handleSubmit() {
    const trimmed = content.trim();
    if (!trimmed || sending || room.status === "archived") return;
    if (ime.isRecentlyComposing()) return;
    setContent("");
    setCaretPos(0);
    try {
      await onSend({ content: trimmed, kind: postKind });
    } catch {
      // Restore draft if post failed
      setContent(trimmed);
    }
  }

  const isPaused = room.status === "paused";
  const isArchived = room.status === "archived";

  const councilAdvanceLabel =
    room.floorPolicy === "council" || room.kind === "council"
      ? room.councilStage === "idle"
        ? "Start Blind"
        : room.councilStage === "blind"
          ? "Reveal & Critique"
          : room.councilStage === "critique"
            ? "Synthesize"
            : room.councilStage === "synthesis"
              ? "Decide"
              : null
      : null;

  return (
    <div className="collab-composer-shell" data-testid="collab-composer">
      <div className="collab-composer-inner">
        {/* Quick Floor Control Action Chips */}
        <div className="collab-composer-quick-row">
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <button
              type="button"
              data-testid="collab-quick-pause-chip"
              className="ui-btn ui-btn-subtle ui-btn-xs"
              disabled={isArchived}
              onClick={() => void onTogglePause()}
            >
              {isPaused ? <Play size={11} /> : <Pause size={11} />}
              <span>{isPaused ? "Resume Room" : "Pause Room"}</span>
            </button>

            {councilAdvanceLabel && onQuickCouncilAdvance && !isArchived && (
              <button
                type="button"
                data-testid="collab-quick-council-chip"
                className="ui-btn ui-btn-subtle ui-btn-xs"
                onClick={() => void onQuickCouncilAdvance()}
              >
                <Scale size={11} color="var(--accent-delegation)" />
                <span>{councilAdvanceLabel}</span>
              </button>
            )}

            {readyTasksCount > 0 && onQuickDispatchTasks && room.status === "active" && (
              <button
                type="button"
                data-testid="collab-quick-dispatch-chip"
                className="ui-btn ui-btn-subtle ui-btn-xs"
                onClick={() => void onQuickDispatchTasks()}
              >
                <Zap size={11} color="var(--accent-primary)" />
                <span>Dispatch Tasks ({readyTasksCount})</span>
              </button>
            )}
          </div>

          <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
            输入 <code className="mono">@</code> 点名成员 · Enter 发送 / Shift+Enter 换行
          </span>
        </div>

        {/* @mention Autocomplete Dropdown */}
        {showMentionPopover && (
          <div
            className="collab-mention-popover"
            role="listbox"
            aria-label="提及成员自动补全"
            data-testid="collab-mention-popover"
          >
            {matchedMembers.map((member, idx) => (
              <button
                key={member.memberId}
                type="button"
                role="option"
                aria-selected={idx === clampedMentionIdx}
                data-active={idx === clampedMentionIdx ? "true" : "false"}
                data-testid={`collab-mention-option-${member.handle}`}
                className="collab-mention-option"
                onMouseDown={(e) => {
                  e.preventDefault();
                  selectMention(member.handle);
                }}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                  <span style={{ fontWeight: 650 }}>@{member.handle}</span>
                  <span style={{ color: "var(--text-muted)", fontSize: 11.5 }}>
                    {member.displayName}
                  </span>
                </span>
                <span className="ui-badge" style={{ fontSize: 10 }}>
                  {member.role}
                </span>
              </button>
            ))}
          </div>
        )}

        {/* Composer Input Box */}
        <div className="collab-composer-box">
          <textarea
            ref={textareaRef}
            className="collab-composer-textarea"
            data-testid="collab-composer-input"
            disabled={isArchived}
            rows={2}
            placeholder={
              isArchived
                ? "该协作室已归档（只读）"
                : room.floorPolicy === "directed"
                  ? `在 #${activeChannel} 发言，使用 @handle 唤醒指定成员...`
                  : `在 #${activeChannel} 发言...`
            }
            value={content}
            onChange={(e) => {
              setContent(e.target.value);
              setCaretPos(e.target.selectionStart ?? e.target.value.length);
              setMentionIndex(0);
            }}
            onClick={(e) => setCaretPos(e.currentTarget.selectionStart ?? content.length)}
            onKeyUp={(e) => setCaretPos(e.currentTarget.selectionStart ?? content.length)}
            {...ime.compositionProps}
            onKeyDown={(e) => {
              if (ime.isImeEnterOrComposing(e)) {
                return;
              }
              if (showMentionPopover) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setMentionIndex((i) => (i + 1) % matchedMembers.length);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setMentionIndex(
                    (i) => (i - 1 + matchedMembers.length) % matchedMembers.length,
                  );
                  return;
                }
                if (e.key === "Enter" || e.key === "Tab") {
                  e.preventDefault();
                  const chosen = matchedMembers[clampedMentionIdx];
                  if (chosen) selectMention(chosen.handle);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setCaretPos(-1);
                  return;
                }
              }
              if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
                e.preventDefault();
                void handleSubmit();
              }
            }}
          />

          <div className="collab-composer-footer">
            <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <span
                className="ui-badge"
                style={{ display: "inline-flex", alignItems: "center", gap: 3, fontSize: 11 }}
              >
                <Hash size={10} />
                <span>{activeChannel}</span>
              </span>
              <select
                className="ui-select"
                aria-label="消息类型"
                data-testid="collab-composer-kind-select"
                value={postKind}
                onChange={(e) => setPostKind(e.target.value as CollabBoardPostKind)}
                style={{ width: "auto", height: 26, fontSize: 11.5, paddingRight: 22 }}
              >
                <option value="chat">Chat</option>
                <option value="brief">Brief</option>
                <option value="decision">Decision</option>
                <option value="finding">Finding</option>
                <option value="critique">Critique</option>
                <option value="synthesis">Synthesis</option>
              </select>
            </div>

            <button
              type="button"
              data-testid="collab-composer-send"
              className="ui-btn ui-btn-primary ui-btn-xs"
              disabled={sending || !content.trim() || isArchived}
              onClick={() => void handleSubmit()}
            >
              {sending ? <Loader2 size={12} className="nous-spin" /> : <Send size={12} />}
              <span>发送</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
