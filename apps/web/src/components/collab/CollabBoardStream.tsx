import { Fragment, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  CheckCircle2,
  Eye,
  EyeOff,
  Filter,
  Hash,
  Loader2,
  Search,
  Sparkles,
  Scale,
} from "lucide-react";
import type { ResolvedTheme } from "../../lib/api.js";
import {
  advanceCollabRoomCouncil,
  type CollabBoardPost,
  type CollabBoardPostKind,
  type CollabMemberRecord,
  type CollabPrivateTraceRef,
  type CollabRoomRecord,
} from "../../lib/collab-room-api.js";
import { formatDurationHuman } from "../../lib/chat-stream.js";
import { formatRelativeTime } from "../../lib/rollover-chains.js";
import { MarkdownRenderer } from "../MarkdownRenderer.js";

export type CollabBoardFilter = "all" | "decisions_findings" | "critiques_synthesis";

export interface CollabBoardStreamProps {
  hubUrl: string;
  theme: ResolvedTheme;
  room: CollabRoomRecord;
  members: CollabMemberRecord[];
  posts: CollabBoardPost[];
  activeChannel: string;
  onChangeChannel: (ch: string) => void;
  onInspectTrace: (member: CollabMemberRecord | null, traceRef?: CollabPrivateTraceRef | null, title?: string) => void;
  onRefresh: () => Promise<void>;
}

const POST_KIND_LABELS: Record<CollabBoardPostKind, string> = {
  chat: "Chat",
  brief: "Brief",
  finding: "Finding",
  critique: "Critique",
  decision: "Decision",
  handoff: "Handoff",
  synthesis: "Synthesis",
  task_report: "Task Report",
  stall_nudge: "Stall Nudge",
  system: "System",
};

const FILTER_OPTIONS: readonly { id: CollabBoardFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "decisions_findings", label: "Decisions & Findings" },
  { id: "critiques_synthesis", label: "Critiques & Synthesis" },
];

export function filterBoardPosts(
  posts: readonly CollabBoardPost[],
  channel: string,
  filter: CollabBoardFilter,
): CollabBoardPost[] {
  return posts.filter((p) => {
    if (p.channel !== channel) return false;
    if (filter === "decisions_findings") {
      return p.kind === "decision" || p.kind === "finding" || p.kind === "task_report";
    }
    if (filter === "critiques_synthesis") {
      return p.kind === "critique" || p.kind === "synthesis";
    }
    return true;
  });
}

function renderInlineMentionLine(text: string): React.ReactNode {
  const parts = text.split(/(@[a-z0-9][a-z0-9_-]{0,31})/gi);
  if (parts.length <= 1) return text;
  return parts.map((part, idx) => {
    if (/^@[a-z0-9][a-z0-9_-]{0,31}$/i.test(part)) {
      const handle = part.slice(1).toLowerCase();
      return (
        <span
          key={idx}
          className="collab-mention-chip"
          data-testid={`collab-post-mention-${handle}`}
        >
          {part}
        </span>
      );
    }
    return <Fragment key={idx}>{part}</Fragment>;
  });
}

function hasMarkdownFormatting(text: string): boolean {
  return /(?:^|\n)(?:#{1,6}\s|[-*+]\s|\d+\.\s|```|>\s|\|.+?\|)|(\*\*|__|\[.+?\]\(.+?\)|`[^`]+`)/.test(
    text,
  );
}

export function CollabBoardStream({
  hubUrl,
  theme,
  room,
  members,
  posts,
  activeChannel,
  onChangeChannel,
  onInspectTrace,
  onRefresh,
}: CollabBoardStreamProps) {
  const [quickFilter, setQuickFilter] = useState<CollabBoardFilter>("all");
  const [advancingCouncil, setAdvancingCouncil] = useState(false);

  const memberById = useMemo(
    () => new Map(members.map((m) => [m.memberId, m])),
    [members],
  );
  const memberByHandle = useMemo(
    () => new Map(members.map((m) => [m.handle.toLowerCase(), m])),
    [members],
  );

  const channels = useMemo(() => {
    const set = new Set<string>(["main"]);
    for (const m of members) {
      for (const ch of m.channels ?? []) set.add(ch);
    }
    for (const p of posts) {
      if (p.channel) set.add(p.channel);
    }
    return [...set];
  }, [members, posts]);

  const unrevealedBlindPosts = useMemo(
    () =>
      posts.filter(
        (p) =>
          !p.revealed &&
          (!room.activeBlindRoundId || p.blindRoundId === room.activeBlindRoundId),
      ),
    [posts, room.activeBlindRoundId],
  );

  const visiblePosts = useMemo(() => {
    const base = filterBoardPosts(posts, activeChannel, quickFilter);
    // Keep unrevealed blind posts masked inside the Council Blind cards instead of leaking content
    if (room.councilStage === "blind") {
      return base.filter((p) => p.revealed);
    }
    return base;
  }, [posts, activeChannel, quickFilter, room.councilStage]);

  const nonOwnerMembers = useMemo(
    () => members.filter((m) => m.role !== "owner" && m.state !== "killed"),
    [members],
  );

  async function handleCouncilAction(
    action: "start_blind" | "reveal" | "start_synthesis" | "decide",
  ) {
    if (advancingCouncil) return;
    setAdvancingCouncil(true);
    try {
      const payload =
        action === "start_blind"
          ? {
              action,
              roundId: `round_${Date.now().toString(36)}`,
              participantHandles: nonOwnerMembers.map((m) => m.handle),
            }
          : action === "reveal"
            ? {
                action,
                ...(room.activeBlindRoundId ? { roundId: room.activeBlindRoundId } : {}),
              }
            : action === "start_synthesis"
              ? {
                  action,
                  chairHandle:
                    nonOwnerMembers.find((m) => m.role === "coordinator")?.handle ??
                    nonOwnerMembers[0]?.handle,
                }
              : { action };
      await advanceCollabRoomCouncil(hubUrl, room.id, payload);
      const msg =
        action === "start_blind"
          ? "已开启盲投阶段 (Blind Round)"
          : action === "reveal"
            ? "已揭晓盲投并进入交叉评审 (Critique)"
            : action === "start_synthesis"
              ? "已进入共识综合阶段 (Synthesis)"
              : "已标记圆桌决议达成 (Decided)";
      toast.success(msg);
      await onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "推进圆桌阶段失败");
    } finally {
      setAdvancingCouncil(false);
    }
  }

  const showCouncilBanner =
    room.floorPolicy === "council" ||
    room.kind === "council" ||
    room.councilStage !== "idle";

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0, minWidth: 0 }}>
      {/* Channel & Quick Filter Bar */}
      <div className="collab-board-toolbar" data-testid="collab-board-toolbar">
        <div className="collab-channel-list" role="tablist" aria-label="频道切换">
          {channels.map((ch) => (
            <button
              key={ch}
              type="button"
              role="tab"
              aria-selected={activeChannel === ch}
              data-testid={`collab-channel-${ch}`}
              className={`ui-btn ui-btn-xs ${activeChannel === ch ? "ui-btn-selected" : "ui-btn-ghost"}`}
              onClick={() => onChangeChannel(ch)}
            >
              <Hash size={11} />
              <span>{ch}</span>
            </button>
          ))}
        </div>

        <div className="collab-filter-list" role="group" aria-label="看板消息筛选">
          <Filter size={11} color="var(--text-muted)" style={{ marginRight: 2 }} />
          {FILTER_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              data-testid={`collab-filter-${opt.id}`}
              className={`ui-btn ui-btn-xs ${quickFilter === opt.id ? "ui-btn-selected" : "ui-btn-ghost"}`}
              onClick={() => setQuickFilter(opt.id)}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Main Board Stream */}
      <div className="collab-board-scroll" data-testid="collab-board-stream">
        <div className="collab-board-inner">
          {/* Council Mode Stage Control Banner */}
          {showCouncilBanner && (
            <div
              className="collab-council-banner"
              data-testid="collab-council-banner"
              data-council-stage={room.councilStage}
            >
              <div className="collab-council-banner-top">
                <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <Scale size={15} color="var(--accent-delegation)" />
                  <span style={{ fontSize: 13, fontWeight: 650 }}>
                    Council Stage ·{" "}
                    <span style={{ textTransform: "capitalize" }}>{room.councilStage}</span>
                  </span>
                  {room.activeBlindRoundId && room.councilStage === "blind" && (
                    <span className="ui-badge mono" style={{ fontSize: 10.5 }}>
                      {room.activeBlindRoundId}
                    </span>
                  )}
                </div>

                <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  {room.councilStage === "idle" && (
                    <button
                      type="button"
                      data-testid="collab-council-start-blind-btn"
                      className="ui-btn ui-btn-primary ui-btn-xs"
                      disabled={advancingCouncil || nonOwnerMembers.length === 0}
                      onClick={() => void handleCouncilAction("start_blind")}
                    >
                      {advancingCouncil ? <Loader2 size={12} className="nous-spin" /> : <EyeOff size={12} />}
                      <span>Start Blind Round</span>
                    </button>
                  )}

                  {room.councilStage === "blind" && (
                    <button
                      type="button"
                      data-testid="collab-council-reveal-btn"
                      className="ui-btn ui-btn-primary ui-btn-xs"
                      disabled={advancingCouncil}
                      onClick={() => void handleCouncilAction("reveal")}
                    >
                      {advancingCouncil ? <Loader2 size={12} className="nous-spin" /> : <Eye size={12} />}
                      <span>Reveal & Cross-Critique</span>
                    </button>
                  )}

                  {room.councilStage === "critique" && (
                    <button
                      type="button"
                      data-testid="collab-council-synthesize-btn"
                      className="ui-btn ui-btn-primary ui-btn-xs"
                      disabled={advancingCouncil || nonOwnerMembers.length === 0}
                      onClick={() => void handleCouncilAction("start_synthesis")}
                    >
                      {advancingCouncil ? <Loader2 size={12} className="nous-spin" /> : <Sparkles size={12} />}
                      <span>Synthesize Consensus & Divergences</span>
                    </button>
                  )}

                  {room.councilStage === "synthesis" && (
                    <button
                      type="button"
                      data-testid="collab-council-decide-btn"
                      className="ui-btn ui-btn-primary ui-btn-xs"
                      disabled={advancingCouncil}
                      onClick={() => void handleCouncilAction("decide")}
                    >
                      {advancingCouncil ? <Loader2 size={12} className="nous-spin" /> : <CheckCircle2 size={12} />}
                      <span>Mark Decided</span>
                    </button>
                  )}
                </div>
              </div>

              {room.councilStage === "blind" && (
                <div className="collab-council-blind-grid" data-testid="collab-council-blind-grid">
                  {(unrevealedBlindPosts.length > 0
                    ? unrevealedBlindPosts.map((p, idx) => ({
                        key: `blind-${p.seq}`,
                        label: `Candidate ${String.fromCharCode(65 + (idx % 26))}`,
                        submitted: true,
                        seq: p.seq,
                      }))
                    : nonOwnerMembers.map((m, idx) => ({
                        key: `pending-${m.memberId}`,
                        label: `Candidate ${String.fromCharCode(65 + (idx % 26))}`,
                        submitted: false,
                        seq: null,
                      }))
                  ).map((card) => (
                    <div
                      key={card.key}
                      className="collab-council-blind-card"
                      data-testid="collab-council-blind-card"
                    >
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                        <span style={{ fontSize: 12.5, fontWeight: 650 }}>{card.label}</span>
                        <span
                          className={`ui-badge ${card.submitted ? "ui-badge-ok" : ""}`}
                          style={{ fontSize: 10 }}
                        >
                          {card.submitted ? "Submitted" : "Thinking"}
                        </span>
                      </div>
                      <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                        {card.submitted
                          ? `hidden until reveal (#${card.seq})`
                          : "awaiting blind response — isolated from peers"}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Board Posts */}
          {visiblePosts.length === 0 ? (
            <div
              data-testid="collab-board-empty"
              style={{
                padding: "36px 16px",
                textAlign: "center",
                color: "var(--text-muted)",
                fontSize: 13,
              }}
            >
              #{activeChannel} 看板暂无消息。输入内容并用 @handle 点名成员即可协作。
            </div>
          ) : (
            visiblePosts.map((post) => {
              const authorMember =
                memberById.get(post.authorId) ??
                memberByHandle.get(post.authorHandle.toLowerCase()) ??
                null;
              const isOwner = authorMember?.role === "owner" || post.authorHandle === "owner";
              const kindLabel = POST_KIND_LABELS[post.kind] ?? post.kind;
              const initials = (post.authorDisplayName || post.authorHandle).slice(0, 2);
              const traceRef = post.privateTraceRef;
              const hasPrivateTrace = Boolean(
                traceRef && (traceRef.sessionId || traceRef.subagentId || traceRef.stepCount),
              );

              return (
                <article
                  key={post.seq}
                  className="collab-post-card"
                  data-testid="collab-board-post"
                  data-post-seq={post.seq}
                  data-post-kind={post.kind}
                >
                  <header className="collab-post-header">
                    <div className="collab-post-author-group">
                      <span className="collab-post-seq">#{post.seq}</span>
                      <span
                        className="collab-post-avatar"
                        data-role={isOwner ? "owner" : "member"}
                        aria-hidden="true"
                      >
                        {initials}
                      </span>
                      <span style={{ fontWeight: 650, fontSize: 13 }}>@{post.authorHandle}</span>
                      {post.authorDisplayName &&
                        post.authorDisplayName.toLowerCase() !== post.authorHandle.toLowerCase() && (
                          <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                            {post.authorDisplayName}
                          </span>
                        )}
                      {post.authorModelBadge && (
                        <span className="ui-badge mono" style={{ fontSize: 10.5 }}>
                          {post.authorModelBadge}
                        </span>
                      )}
                      <span className="collab-post-kind-pill" data-kind={post.kind}>
                        {kindLabel}
                      </span>
                    </div>

                    <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                      {formatRelativeTime(post.createdAt)}
                    </span>
                  </header>

                  {post.mentions.length > 0 &&
                    hasMarkdownFormatting(post.content) && (
                      <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
                        {post.mentions.map((h) => (
                          <span
                            key={h}
                            className="collab-mention-chip"
                            data-testid={`collab-post-mention-${h}`}
                          >
                            @{h}
                          </span>
                        ))}
                      </div>
                    )}

                  <div className="collab-post-body">
                    {hasMarkdownFormatting(post.content) ? (
                      <MarkdownRenderer
                        eventId={`collab-post-${room.id}-${post.seq}`}
                        content={post.content}
                        theme={theme}
                      />
                    ) : (
                      <div style={{ whiteSpace: "pre-wrap" }}>
                        {renderInlineMentionLine(post.content)}
                      </div>
                    )}
                  </div>

                  {hasPrivateTrace && traceRef && (
                    <footer className="collab-post-footer">
                      <button
                        type="button"
                        className="collab-trace-pill-btn"
                        data-testid="collab-post-trace-btn"
                        onClick={() =>
                          onInspectTrace(
                            authorMember,
                            traceRef,
                            `#${post.seq} @${post.authorHandle}`,
                          )
                        }
                      >
                        <Search size={11} />
                        <span>
                          {typeof traceRef.stepCount === "number"
                            ? `${traceRef.stepCount} private steps`
                            : "View private trace"}
                          {typeof traceRef.durationMs === "number"
                            ? ` · ${formatDurationHuman(traceRef.durationMs)}`
                            : ""}
                        </span>
                      </button>
                    </footer>
                  )}
                </article>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
