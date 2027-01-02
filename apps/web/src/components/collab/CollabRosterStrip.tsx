import { useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { toast } from "sonner";
import { GitBranch, Loader2, Plus, UserPlus } from "lucide-react";
import type { BotSummary, NodeSummary } from "../../lib/api.js";
import {
  addCollabRoomMember,
  type CollabMemberRecord,
  type CollabMemberRole,
} from "../../lib/collab-room-api.js";
import { formatTokenCompact } from "../../lib/rollover-chains.js";

export interface CollabRosterStripProps {
  hubUrl: string;
  roomId: string;
  members: CollabMemberRecord[];
  bots: BotSummary[];
  nodeById: ReadonlyMap<string, NodeSummary>;
  selectedMemberId?: string | null;
  onSelectMember: (member: CollabMemberRecord) => void;
  onRefresh: () => Promise<void>;
}

function getMemberDotClass(state: CollabMemberRecord["state"]): string {
  switch (state) {
    case "working":
      return "running";
    case "waiting":
      return "warn";
    case "blocked":
    case "error":
      return "danger";
    case "done":
    case "idle":
    default:
      return "online";
  }
}

function sanitizeClientHandle(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 32);
  return cleaned || "member";
}

export function CollabRosterStrip({
  hubUrl,
  roomId,
  members,
  bots,
  nodeById,
  selectedMemberId,
  onSelectMember,
  onRefresh,
}: CollabRosterStripProps) {
  const [inviteOpen, setInviteOpen] = useState(false);
  const [selectedBotId, setSelectedBotId] = useState("");
  const [handleDraft, setHandleDraft] = useState("");
  const [roleDraft, setRoleDraft] = useState<CollabMemberRole>("specialist");
  const [inviting, setInviting] = useState(false);

  const activeMembers = members.filter((m) => m.state !== "killed");

  async function handleInvite() {
    const bot = bots.find((b) => b.id === selectedBotId) ?? bots[0];
    if (!bot || inviting) return;
    const baseHandle = sanitizeClientHandle(handleDraft || bot.slug || bot.name);
    const usedHandles = new Set(activeMembers.map((m) => m.handle.toLowerCase()));
    let uniqueHandle = baseHandle;
    let idx = 2;
    while (usedHandles.has(uniqueHandle)) {
      uniqueHandle = `${baseHandle.slice(0, 28)}_${idx}`;
      idx += 1;
    }
    setInviting(true);
    try {
      await addCollabRoomMember(hubUrl, roomId, {
        handle: uniqueHandle,
        displayName: bot.name,
        role: roleDraft,
        runtimeKind: "nous_bot",
        botId: bot.id,
        nodeId: bot.defaultNodeId,
        provider: bot.defaultProvider,
        model: bot.defaultModel,
      });
      toast.success(`已邀请 @${uniqueHandle} 加入协作室`);
      setInviteOpen(false);
      setHandleDraft("");
      await onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "邀请成员失败");
    } finally {
      setInviting(false);
    }
  }

  return (
    <div
      className="collab-roster-strip"
      data-testid="collab-roster-strip"
      role="region"
      aria-label="协作室成员花名册"
    >
      {activeMembers.map((member) => {
        const dotClass = getMemberDotClass(member.state);
        const totalTokens =
          (member.usage?.inputTokens ?? 0) + (member.usage?.outputTokens ?? 0);
        const modelLabel = member.model || member.provider || "";
        const showDisplayName =
          Boolean(member.displayName) &&
          member.displayName.toLowerCase() !== member.handle.toLowerCase() &&
          !member.displayName.toLowerCase().startsWith(`${member.handle.toLowerCase()} `);
        const nodeName = member.nodeId ? nodeById.get(member.nodeId)?.name : undefined;
        const isSelected = selectedMemberId === member.memberId;

        return (
          <button
            key={member.memberId}
            type="button"
            className="collab-member-pill"
            data-testid={`collab-member-pill-${member.handle}`}
            data-member-state={member.state}
            data-selected={isSelected ? "true" : "false"}
            onClick={() => onSelectMember(member)}
            title={`查看 @${member.handle} (${member.displayName}) 私有思维链与工具轨迹 · 状态: ${member.state}`}
          >
            <span
              className={`status-dot ${dotClass}`}
              style={{ width: 6.5, height: 6.5, flexShrink: 0 }}
            />
            <span className="collab-member-handle">@{member.handle}</span>
            {showDisplayName && (
              <span
                style={{
                  color: "var(--text-secondary)",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  maxWidth: 96,
                }}
              >
                {member.displayName}
              </span>
            )}
            {modelLabel && <span className="collab-member-model">{modelLabel}</span>}
            {member.worktreeBranch && (
              <span
                className="collab-member-stat"
                style={{ display: "inline-flex", alignItems: "center", gap: 3 }}
                title={`Worktree: ${member.worktreeBranch}`}
              >
                <GitBranch size={10} />
                <span>{member.worktreeBranch}</span>
              </span>
            )}
            {!member.worktreeBranch && nodeName && (
              <span className="collab-member-stat">{nodeName}</span>
            )}
            {totalTokens > 0 && (
              <span className="collab-member-stat">{formatTokenCompact(totalTokens)}</span>
            )}
          </button>
        );
      })}

      <Popover.Root
        open={inviteOpen}
        onOpenChange={(next) => {
          if (next && !selectedBotId && bots[0]) {
            setSelectedBotId(bots[0].id);
          }
          setInviteOpen(next);
        }}
      >
        <Popover.Trigger asChild>
          <button
            type="button"
            data-testid="collab-invite-member-btn"
            className="ui-btn ui-btn-subtle ui-btn-xs"
            style={{ borderRadius: 999, flexShrink: 0 }}
          >
            <Plus size={12} />
            <span>Invite</span>
          </button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            className="radix-menu nous-popover"
            data-testid="collab-invite-popover"
            align="start"
            sideOffset={6}
            style={{
              width: "min(300px, calc(100vw - 24px))",
              padding: 12,
              display: "flex",
              flexDirection: "column",
              gap: 9,
            }}
          >
            <div style={{ fontSize: 13, fontWeight: 650, display: "flex", alignItems: "center", gap: 6 }}>
              <UserPlus size={14} color="var(--accent-primary)" />
              <span>邀请成员加入协作室</span>
            </div>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              <span style={{ color: "var(--text-muted)" }}>选择 Bot</span>
              <select
                className="ui-select"
                data-testid="collab-invite-bot-select"
                value={selectedBotId}
                onChange={(e) => setSelectedBotId(e.target.value)}
              >
                {bots.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name} ({b.defaultProvider}/{b.defaultModel})
                  </option>
                ))}
              </select>
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              <span style={{ color: "var(--text-muted)" }}>角色</span>
              <select
                className="ui-select"
                data-testid="collab-invite-role-select"
                value={roleDraft}
                onChange={(e) => setRoleDraft(e.target.value as CollabMemberRole)}
              >
                <option value="specialist">Specialist</option>
                <option value="coder">Coder</option>
                <option value="researcher">Researcher</option>
                <option value="reviewer">Reviewer</option>
                <option value="coordinator">Coordinator</option>
                <option value="bot">Bot</option>
              </select>
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              <span style={{ color: "var(--text-muted)" }}>自定义 @handle (可选)</span>
              <input
                type="text"
                className="ui-input"
                data-testid="collab-invite-handle-input"
                placeholder="例如: reviewer-sec"
                value={handleDraft}
                onChange={(e) => setHandleDraft(e.target.value)}
              />
            </label>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                onClick={() => setInviteOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                data-testid="collab-invite-confirm-btn"
                className="ui-btn ui-btn-primary ui-btn-xs"
                disabled={inviting || bots.length === 0}
                onClick={() => void handleInvite()}
              >
                {inviting ? <Loader2 size={12} className="nous-spin" /> : <UserPlus size={12} />}
                <span>确认邀请</span>
              </button>
            </div>
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    </div>
  );
}
