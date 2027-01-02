import { ArrowUpRight, Scale, Sparkles, Users } from "lucide-react";
import {
  formatCollabKindLabel,
  useParentSessionCollabRooms,
} from "../../lib/collab-room-store.js";

export interface SessionSwarmRoomBannerProps {
  hubUrl: string;
  sessionId: string;
  onOpenRoom: (roomId: string) => void;
}

/**
 * Crisp inline card displayed in a 1v1 session whenever it has projected Swarm
 * (or promoted) CollabRoom(s), offering 1-click switch into the unified CollabRoomStage.
 */
export function SessionSwarmRoomBanner({
  hubUrl,
  sessionId,
  onOpenRoom,
}: SessionSwarmRoomBannerProps) {
  const { rooms } = useParentSessionCollabRooms(hubUrl, sessionId);
  if (rooms.length === 0) return null;

  return (
    <div
      data-testid="session-swarm-room-list"
      style={{ display: "flex", flexDirection: "column", gap: 6, flexShrink: 0 }}
    >
      {rooms.slice(0, 3).map((room) => (
        <div
          key={room.id}
          data-testid="session-swarm-room-card"
          data-room-id={room.id}
          style={{
            margin: "0 14px 6px",
            padding: "8px 12px",
            borderRadius: "var(--radius-md)",
            border: "1px solid color-mix(in srgb, var(--accent-primary) 30%, var(--border-hairline))",
            background: "color-mix(in srgb, var(--accent-primary) 6%, var(--bg-surface))",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
            <span
              className={`status-dot ${room.status === "active" ? "running" : "warn"}`}
              style={{ width: 6.5, height: 6.5, flexShrink: 0 }}
            />
            {room.kind === "council" ? (
              <Scale size={13} color="var(--accent-delegation)" style={{ flexShrink: 0 }} />
            ) : room.kind === "swarm" ? (
              <Sparkles size={13} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
            ) : (
              <Users size={13} color="var(--accent-teal)" style={{ flexShrink: 0 }} />
            )}
            <span
              style={{
                fontSize: 12.5,
                fontWeight: 600,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                maxWidth: 260,
              }}
            >
              {room.title}
            </span>
            <span className="ui-badge" style={{ fontSize: 10 }}>
              {formatCollabKindLabel(room.kind)} · {room.memberCount} 成员 · {room.postCount} 动态
            </span>
          </div>

          <button
            type="button"
            data-testid="session-swarm-room-open-btn"
            className="ui-btn ui-btn-subtle ui-btn-xs"
            onClick={() => onOpenRoom(room.id)}
          >
            <span>进入协作室</span>
            <ArrowUpRight size={12} />
          </button>
        </div>
      ))}
    </div>
  );
}
