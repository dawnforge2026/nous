import { useEffect, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { toast } from "sonner";
import { Loader2, UserPlus, Users } from "lucide-react";
import { hubFetch, type BotSummary, type SessionSummary } from "../../lib/api.js";
import {
  promoteSessionToCollabRoom,
  type CollabFloorPolicy,
} from "../../lib/collab-room-api.js";
import { dispatchOpenCollabRoom } from "../../lib/collab-room-store.js";
import { useImeCompositionGuard } from "../../lib/ime.js";

export interface PromoteToRoomPopoverProps {
  hubUrl: string;
  session: SessionSummary;
  currentBotId?: string;
}

export function PromoteToRoomPopover({
  hubUrl,
  session,
  currentBotId,
}: PromoteToRoomPopoverProps) {
  const [open, setOpen] = useState(false);
  const [bots, setBots] = useState<BotSummary[]>([]);
  const [loadingBots, setLoadingBots] = useState(false);
  const [selectedBotIds, setSelectedBotIds] = useState<string[]>([]);
  const [floorPolicy, setFloorPolicy] = useState<CollabFloorPolicy>("directed");
  const [titleDraft, setTitleDraft] = useState("");
  const [briefNote, setBriefNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const ime = useImeCompositionGuard();

  useEffect(() => {
    if (!open || !hubUrl) return;
    const ctrl = new AbortController();
    setLoadingBots(true);
    void hubFetch<{ bots: BotSummary[] }>(hubUrl, "/api/v1/bots", { signal: ctrl.signal })
      .then((res) => {
        if (ctrl.signal.aborted) return;
        const list = res.bots ?? [];
        setBots(list);
        const others = list.filter((b: BotSummary) => b.id !== (currentBotId ?? session.botId));
        if (others.length > 0) {
          setSelectedBotIds([others[0]!.id]);
        } else {
          setSelectedBotIds([]);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (!ctrl.signal.aborted) setLoadingBots(false);
      });
    return () => ctrl.abort();
  }, [open, hubUrl, currentBotId, session.botId]);

  function toggleBot(botId: string) {
    setSelectedBotIds((prev) =>
      prev.includes(botId) ? prev.filter((id) => id !== botId) : [...prev, botId],
    );
  }

  async function handlePromote() {
    if (submitting) return;
    setSubmitting(true);
    try {
      const res = await promoteSessionToCollabRoom(hubUrl, session.id, {
        kind: floorPolicy === "council" ? "council" : "group",
        floorPolicy,
        ...(titleDraft.trim() ? { title: titleDraft.trim() } : {}),
        ...(selectedBotIds.length > 0 ? { bots: selectedBotIds } : {}),
        ...(briefNote.trim() ? { briefNote: briefNote.trim() } : {}),
      });
      toast.success(`已创建协作室「${res.room.title}」`);
      setOpen(false);
      setTitleDraft("");
      setBriefNote("");
      dispatchOpenCollabRoom(res.room.id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "拉人建群失败");
    } finally {
      setSubmitting(false);
    }
  }

  const otherBots = bots.filter((b) => b.id !== (currentBotId ?? session.botId));

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          data-testid="header-promote-to-room-btn"
          className="ui-btn ui-btn-ghost ui-btn-sm nous-touch-target"
          aria-label="拉人建群 / 升级为协作室"
          title="拉人建群 (Promote to CollabRoom)"
          style={{
            height: 28,
            padding: "0 8px",
            borderRadius: 7,
            color: "var(--text-secondary)",
          }}
        >
          <UserPlus size={14} />
          <span className="nous-chat-topbar-btn-label">建群</span>
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="radix-menu nous-popover"
          data-testid="promote-to-room-popover"
          align="end"
          sideOffset={6}
          collisionPadding={{ top: 44, right: 12, bottom: 12, left: 12 }}
          style={{
            width: "min(330px, calc(100vw - 24px))",
            padding: 12,
            display: "flex",
            flexDirection: "column",
            gap: 10,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, fontWeight: 650 }}>
            <Users size={14} color="var(--accent-primary)" />
            <span>原地拉人建群 (Promote to CollabRoom)</span>
          </div>
          <div style={{ fontSize: 11.5, color: "var(--text-muted)", lineHeight: 1.45 }}>
            保留当前 1v1 对话并自动生成脱敏摘要，邀请更多 Bot 进入多智能体协作室。
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-secondary)" }}>
              邀请加入的 Bot
            </span>
            {loadingBots ? (
              <div style={{ fontSize: 12, color: "var(--text-muted)", display: "flex", alignItems: "center", gap: 6 }}>
                <Loader2 size={12} className="nous-spin" />
                <span>加载 Bot 列表...</span>
              </div>
            ) : otherBots.length === 0 ? (
              <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                暂无其他 Bot（仍可将当前会话升级为协作室后再邀请成员）
              </div>
            ) : (
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 4,
                  maxHeight: 140,
                  overflowY: "auto",
                }}
              >
                {otherBots.map((b) => {
                  const checked = selectedBotIds.includes(b.id);
                  return (
                    <label
                      key={b.id}
                      data-testid={`promote-bot-option-${b.id}`}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        padding: "5px 8px",
                        borderRadius: "var(--radius-sm)",
                        border: checked
                          ? "1px solid var(--accent-primary)"
                          : "1px solid var(--border-hairline)",
                        background: checked ? "var(--accent-soft)" : "var(--bg-canvas)",
                        cursor: "pointer",
                        fontSize: 12,
                      }}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleBot(b.id)}
                        />
                        <span style={{ fontWeight: 550, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {b.name}
                        </span>
                      </span>
                      <span className="mono" style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                        {b.defaultModel}
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-secondary)" }}>
              发言模式
            </span>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 4 }}>
              {(["directed", "council", "open"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  data-testid={`promote-floor-${mode}`}
                  className={`ui-btn ui-btn-xs ${floorPolicy === mode ? "ui-btn-selected" : "ui-btn-ghost"}`}
                  onClick={() => setFloorPolicy(mode)}
                >
                  {mode === "directed" ? "Directed" : mode === "council" ? "Council" : "Open"}
                </button>
              ))}
            </div>
          </div>

          <input
            type="text"
            className="ui-input"
            data-testid="promote-room-title-input"
            placeholder="协作室标题（可选，默认沿用会话标题）"
            value={titleDraft}
            onChange={(e) => setTitleDraft(e.target.value)}
            {...ime.compositionProps}
          />

          <input
            type="text"
            className="ui-input"
            data-testid="promote-room-note-input"
            placeholder="给新成员的补充说明（可选）"
            value={briefNote}
            onChange={(e) => setBriefNote(e.target.value)}
            {...ime.compositionProps}
          />

          <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              onClick={() => setOpen(false)}
            >
              取消
            </button>
            <button
              type="button"
              data-testid="promote-to-room-submit-btn"
              className="ui-btn ui-btn-primary ui-btn-xs"
              disabled={submitting}
              onClick={() => void handlePromote()}
            >
              {submitting ? <Loader2 size={12} className="nous-spin" /> : <UserPlus size={12} />}
              <span>创建并切换</span>
            </button>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
