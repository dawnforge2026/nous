import { useMemo, useState } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { toast } from "sonner";
import {
  Archive,
  Check,
  ChevronDown,
  Copy,
  Layers,
  Loader2,
  MoreHorizontal,
  Pause,
  Pencil,
  Play,
  Scale,
  Sparkles,
  Users,
} from "lucide-react";
import "../../styles/collab-room.css";
import type {
  BotSummary,
  NodeSummary,
  ResolvedTheme,
  WorkstreamSummary,
} from "../../lib/api.js";
import {
  advanceCollabRoomCouncil,
  archiveCollabRoom,
  dispatchCollabRoomTasks,
  pauseCollabRoom,
  postCollabRoomBoard,
  resumeCollabRoom,
  updateCollabRoom,
  type CollabBoardPostKind,
  type CollabFloorPolicy,
  type CollabMemberRecord,
  type CollabPrivateTraceRef,
} from "../../lib/collab-room-api.js";
import {
  formatCollabFloorLabel,
  formatCollabKindLabel,
  useCollabRoomDetail,
} from "../../lib/collab-room-store.js";
import { useImeCompositionGuard } from "../../lib/ime.js";
import { copyTextToClipboard } from "../../lib/platform.js";
import { CollabBoardStream } from "./CollabBoardStream.js";
import { CollabComposer } from "./CollabComposer.js";
import { CollabGoalBlackboard, computeReadyTaskIds } from "./CollabGoalBlackboard.js";
import {
  CollabPrivateTraceDrawer,
  type CollabPrivateTraceTarget,
} from "./CollabPrivateTraceDrawer.js";
import { CollabRosterStrip } from "./CollabRosterStrip.js";

export interface CollabRoomStageProps {
  hubUrl: string;
  roomId: string;
  theme: ResolvedTheme;
  bots: BotSummary[];
  nodeById: ReadonlyMap<string, NodeSummary>;
  workstreams: WorkstreamSummary[];
  reconnectTick?: number;
  onOpenSession?: (sessionId: string) => void;
  onOpenWorkstream?: (workstreamId: string) => void;
  onRoomArchived?: () => void;
}

const FLOOR_POLICY_OPTIONS: readonly {
  id: CollabFloorPolicy;
  label: string;
  desc: string;
}[] = [
  { id: "directed", label: "Directed", desc: "默认 · 仅唤醒被 @mention 的成员" },
  { id: "council", label: "Council", desc: "盲投 → 揭晓交叉评审 → 共识综合" },
  { id: "open", label: "Open", desc: "开放自由讨论（含防重与退避机制）" },
];

export function CollabRoomStage({
  hubUrl,
  roomId,
  theme,
  bots,
  nodeById,
  workstreams,
  reconnectTick = 0,
  onOpenSession,
  onOpenWorkstream,
  onRoomArchived,
}: CollabRoomStageProps) {
  const { detail, loading, error, refresh } = useCollabRoomDetail(
    hubUrl,
    roomId,
    reconnectTick,
  );
  const [activeChannel, setActiveChannel] = useState("main");
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [traceTarget, setTraceTarget] = useState<CollabPrivateTraceTarget | null>(null);
  const titleIme = useImeCompositionGuard();

  const activeWorkstreams = useMemo(
    () => workstreams.filter((w) => w.status === "active"),
    [workstreams],
  );

  if (loading && !detail) {
    return (
      <div
        className="collab-room-stage"
        data-testid="collab-room-loading"
        style={{ alignItems: "center", justifyContent: "center", gap: 8 }}
      >
        <Loader2 size={18} className="nous-spin" color="var(--accent-primary)" />
        <span style={{ fontSize: 13, color: "var(--text-muted)" }}>正在加载协作室...</span>
      </div>
    );
  }

  if (error || !detail) {
    return (
      <div
        className="collab-room-stage"
        data-testid="collab-room-error"
        style={{ alignItems: "center", justifyContent: "center", gap: 10, padding: 24 }}
      >
        <div style={{ fontSize: 14, fontWeight: 600 }}>无法加载协作室</div>
        <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
          {error || `未找到协作室 ${roomId}`}
        </div>
        <button
          type="button"
          className="ui-btn ui-btn-subtle ui-btn-sm"
          onClick={() => void refresh()}
        >
          重试
        </button>
      </div>
    );
  }

  const { room, members, posts, tasks } = detail;
  const effectiveTasks = tasks.length > 0 ? tasks : room.goal.tasks;
  const readyTaskIds = computeReadyTaskIds(effectiveTasks);
  const linkedWorkstream = room.workstreamId
    ? workstreams.find((w) => w.id === room.workstreamId) ?? null
    : null;
  const isPaused = room.status === "paused";
  const isArchived = room.status === "archived";

  async function handleSaveTitle() {
    const trimmed = titleDraft.trim();
    setEditingTitle(false);
    if (!trimmed || trimmed === room.title) return;
    try {
      await updateCollabRoom(hubUrl, room.id, { title: trimmed });
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "更新标题失败");
    }
  }

  async function handleChangeFloorPolicy(nextPolicy: CollabFloorPolicy) {
    if (nextPolicy === room.floorPolicy) return;
    try {
      await updateCollabRoom(hubUrl, room.id, { floorPolicy: nextPolicy });
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "切换模式失败");
    }
  }

  async function handleTogglePause() {
    try {
      if (isPaused) {
        await resumeCollabRoom(hubUrl, room.id);
      } else {
        await pauseCollabRoom(hubUrl, room.id);
      }
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "操作失败");
    }
  }

  async function handleLinkWorkstream(workstreamId: string | null) {
    try {
      await updateCollabRoom(hubUrl, room.id, { workstreamId });
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "更新需求关联失败");
    }
  }

  async function handleArchiveRoom() {
    try {
      await archiveCollabRoom(hubUrl, room.id, "archived_from_web");
      toast.success("已归档协作室", { id: "collab-room-status", duration: 1800 });
      await refresh();
      onRoomArchived?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "归档协作室失败");
    }
  }

  async function handleSendPost(params: { content: string; kind: CollabBoardPostKind }) {
    setSending(true);
    try {
      await postCollabRoomBoard(hubUrl, room.id, {
        channel: activeChannel,
        kind: params.kind,
        content: params.content,
      });
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "发送消息失败");
      throw err;
    } finally {
      setSending(false);
    }
  }

  async function handleQuickCouncilAdvance() {
    const nonOwners = members.filter((m) => m.role !== "owner" && m.state !== "killed");
    try {
      if (room.councilStage === "idle") {
        await advanceCollabRoomCouncil(hubUrl, room.id, {
          action: "start_blind",
          roundId: `round_${Date.now().toString(36)}`,
          participantHandles: nonOwners.map((m) => m.handle),
        });
      } else if (room.councilStage === "blind") {
        await advanceCollabRoomCouncil(hubUrl, room.id, {
          action: "reveal",
          ...(room.activeBlindRoundId ? { roundId: room.activeBlindRoundId } : {}),
        });
      } else if (room.councilStage === "critique") {
        await advanceCollabRoomCouncil(hubUrl, room.id, {
          action: "start_synthesis",
          chairHandle:
            nonOwners.find((m) => m.role === "coordinator")?.handle ?? nonOwners[0]?.handle,
        });
      } else if (room.councilStage === "synthesis") {
        await advanceCollabRoomCouncil(hubUrl, room.id, { action: "decide" });
      }
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "推进圆桌阶段失败");
    }
  }

  async function handleQuickDispatchTasks() {
    try {
      const res = await dispatchCollabRoomTasks(hubUrl, room.id);
      if (res.dispatched.length > 0) {
        toast.success(`已派发 ${res.dispatched.length} 个就绪任务`, {
          id: "collab-room-status",
          duration: 1800,
        });
      } else {
        toast.info("暂无可派发的就绪任务", { id: "collab-room-status", duration: 1800 });
      }
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "派发任务失败");
    }
  }

  function handleInspectMember(member: CollabMemberRecord) {
    setTraceTarget({
      member,
      traceRef: member.privateSessionId ? { sessionId: member.privateSessionId } : null,
      title: `@${member.handle}`,
    });
  }

  function handleInspectPostTrace(
    member: CollabMemberRecord | null,
    traceRef?: CollabPrivateTraceRef | null,
    title?: string,
  ) {
    setTraceTarget({ member, traceRef, title });
  }

  return (
    <div className="collab-room-stage" data-testid="collab-room-stage" data-room-id={room.id}>
      {/* Top Header */}
      <header className="collab-room-header" data-testid="collab-room-header">
        <div className="collab-room-header-left">
          <span
            className="collab-kind-badge"
            data-kind={room.kind}
            data-testid="collab-room-kind-badge"
          >
            {room.kind === "council" ? (
              <Scale size={11} />
            ) : room.kind === "swarm" ? (
              <Sparkles size={11} />
            ) : (
              <Users size={11} />
            )}
            <span>{formatCollabKindLabel(room.kind)}</span>
          </span>

          {editingTitle ? (
            <input
              type="text"
              className="collab-room-title-input"
              data-testid="collab-room-title-input"
              autoFocus
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={() => void handleSaveTitle()}
              {...titleIme.compositionProps}
              onKeyDown={(e) => {
                if (titleIme.isImeEnterOrComposing(e)) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  void handleSaveTitle();
                } else if (e.key === "Escape") {
                  setEditingTitle(false);
                }
              }}
            />
          ) : (
            <button
              type="button"
              className="collab-room-title-btn"
              data-testid="collab-room-title"
              title="点击编辑协作室标题"
              onClick={() => {
                setTitleDraft(room.title);
                setEditingTitle(true);
              }}
            >
              <span className="collab-room-title-text">{room.title}</span>
              <Pencil size={11} color="var(--text-muted)" style={{ flexShrink: 0 }} />
            </button>
          )}

          {linkedWorkstream && (
            <button
              type="button"
              data-testid="collab-room-workstream-pill"
              className="ui-btn ui-btn-ghost ui-btn-xs collab-room-workstream-pill"
              style={{
                color: "var(--accent-primary)",
                flexShrink: 1,
                minWidth: 0,
                maxWidth: 150,
                overflow: "hidden",
              }}
              onClick={() => onOpenWorkstream?.(linkedWorkstream.id)}
              title={`所属需求：${linkedWorkstream.title}`}
            >
              <Layers size={11} style={{ flexShrink: 0 }} />
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {linkedWorkstream.title}
              </span>
            </button>
          )}

          {room.status !== "active" && (
            <span
              className={`ui-badge ${room.status === "paused" ? "ui-badge-warn" : ""}`}
              data-testid="collab-room-status-badge"
              style={{ fontSize: 10.5, flexShrink: 0 }}
            >
              {room.status}
            </span>
          )}
        </div>

        <div className="collab-room-header-right">
          {/* Live Floor Mode Pill Switcher */}
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <button
                type="button"
                data-testid="collab-floor-policy-trigger"
                data-floor-policy={room.floorPolicy}
                className="ui-btn ui-btn-subtle ui-btn-xs"
                disabled={isArchived}
                title="切换协作室发言模式"
              >
                <span>{formatCollabFloorLabel(room.floorPolicy)}</span>
                <ChevronDown size={11} />
              </button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content
                className="radix-menu"
                data-testid="collab-floor-policy-menu"
                align="end"
                sideOffset={6}
              >
                {FLOOR_POLICY_OPTIONS.map((opt) => (
                  <DropdownMenu.Item
                    key={opt.id}
                    data-testid={`collab-floor-option-${opt.id}`}
                    className="radix-menu-item"
                    onSelect={() => void handleChangeFloorPolicy(opt.id)}
                    style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10 }}
                  >
                    <div style={{ display: "flex", flexDirection: "column", gap: 1 }}>
                      <span style={{ fontWeight: room.floorPolicy === opt.id ? 650 : 500 }}>
                        {opt.label}
                      </span>
                      <span style={{ fontSize: 11, color: "var(--text-muted)" }}>{opt.desc}</span>
                    </div>
                    {room.floorPolicy === opt.id && (
                      <Check size={12} style={{ marginTop: 2, flexShrink: 0 }} />
                    )}
                  </DropdownMenu.Item>
                ))}
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>

          {/* Pause / Resume Toggle */}
          <button
            type="button"
            data-testid="collab-room-pause-toggle"
            className={`ui-btn ui-btn-xs ${isPaused ? "ui-btn-selected" : "ui-btn-ghost"}`}
            disabled={isArchived}
            onClick={() => void handleTogglePause()}
            title={isPaused ? "恢复协作室" : "暂停协作室"}
          >
            {isPaused ? <Play size={12} /> : <Pause size={12} />}
            <span className="collab-header-label-desktop">
              {isPaused ? "Resume" : "Pause"}
            </span>
          </button>

          {/* Archive & Link Workstream Menu */}
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <button
                type="button"
                data-testid="collab-room-more-menu"
                className="nous-icon-btn"
                aria-label="更多协作室操作"
                title="更多协作室操作"
              >
                <MoreHorizontal size={15} />
              </button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content className="radix-menu" align="end" sideOffset={6}>
                <DropdownMenu.Item
                  className="radix-menu-item"
                  onSelect={() => {
                    void copyTextToClipboard(room.id).then(() =>
                      toast.success("已复制 Room ID", {
                        id: "collab-room-status",
                        duration: 1600,
                      }),
                    );
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                    <Copy size={12.5} /> 复制 Room ID
                  </span>
                </DropdownMenu.Item>

                <DropdownMenu.Separator
                  style={{ height: 1, background: "var(--border-hairline)", margin: "4px 0" }}
                />

                <div
                  style={{
                    padding: "3px 10px",
                    fontSize: 10.5,
                    fontWeight: 600,
                    color: "var(--text-muted)",
                  }}
                >
                  关联需求 (Link Workstream)
                </div>
                {room.workstreamId && (
                  <DropdownMenu.Item
                    className="radix-menu-item"
                    onSelect={() => void handleLinkWorkstream(null)}
                  >
                    取消关联当前需求
                  </DropdownMenu.Item>
                )}
                {activeWorkstreams.slice(0, 8).map((ws) => (
                  <DropdownMenu.Item
                    key={ws.id}
                    className="radix-menu-item"
                    onSelect={() => void handleLinkWorkstream(ws.id)}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <Layers size={12} />
                      <span>{ws.title}</span>
                      {room.workstreamId === ws.id && <Check size={11} />}
                    </span>
                  </DropdownMenu.Item>
                ))}
                {activeWorkstreams.length === 0 && (
                  <div style={{ padding: "4px 10px", fontSize: 11.5, color: "var(--text-muted)" }}>
                    暂无活跃需求
                  </div>
                )}

                {!isArchived && (
                  <>
                    <DropdownMenu.Separator
                      style={{ height: 1, background: "var(--border-hairline)", margin: "4px 0" }}
                    />
                    <DropdownMenu.Item
                      data-testid="collab-room-archive-btn"
                      className="radix-menu-item"
                      style={{ color: "var(--status-danger)" }}
                      onSelect={() => void handleArchiveRoom()}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                        <Archive size={12.5} /> 归档协作室
                      </span>
                    </DropdownMenu.Item>
                  </>
                )}
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        </div>
      </header>

      {/* Zone 1 · Collapsible Shared Goal Blackboard */}
      <CollabGoalBlackboard
        hubUrl={hubUrl}
        room={room}
        members={members}
        tasks={effectiveTasks}
        onRefresh={refresh}
        onOpenExecutionSession={onOpenSession}
      />

      {/* Zone 2 · Roster Strip */}
      <CollabRosterStrip
        hubUrl={hubUrl}
        roomId={room.id}
        members={members}
        bots={bots}
        nodeById={nodeById}
        selectedMemberId={traceTarget?.member?.memberId ?? null}
        onSelectMember={handleInspectMember}
        onRefresh={refresh}
      />

      {/* Zone 3 · Clean Board Stream */}
      <CollabBoardStream
        hubUrl={hubUrl}
        theme={theme}
        room={room}
        members={members}
        posts={posts}
        activeChannel={activeChannel}
        onChangeChannel={setActiveChannel}
        onInspectTrace={handleInspectPostTrace}
        onRefresh={refresh}
      />

      {/* Bottom Owner Floor Control Composer */}
      <CollabComposer
        room={room}
        members={members}
        activeChannel={activeChannel}
        sending={sending}
        readyTasksCount={readyTaskIds.size}
        onSend={handleSendPost}
        onTogglePause={handleTogglePause}
        onQuickCouncilAdvance={handleQuickCouncilAdvance}
        onQuickDispatchTasks={handleQuickDispatchTasks}
      />

      {/* Private Trace Drill-Down Drawer */}
      <CollabPrivateTraceDrawer
        hubUrl={hubUrl}
        theme={theme}
        target={traceTarget}
        onClose={() => setTraceTarget(null)}
        onOpenSession={onOpenSession}
      />
    </div>
  );
}
