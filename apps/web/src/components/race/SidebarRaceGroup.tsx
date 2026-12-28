import { useState, type ReactNode } from "react";
import { AlertTriangle, ChevronDown, ChevronRight, Columns2, Swords } from "lucide-react";
import type { SessionSummary } from "../../lib/api.js";
import { dispatchOpenRaceArena } from "./race-events.js";

export interface SidebarRaceGroupProps {
  raceId: string;
  sessions: SessionSummary[];
  activeSessionId: string | null;
  escalatedApprovalsCount: number;
  onNavigateSession: (sessionId: string) => void;
  children?: ReactNode;
}

function deriveGroupTitle(sessions: SessionSummary[]): string {
  const firstTitle = sessions[0]?.title?.trim() ?? "";
  const stripped = firstTitle
    .replace(/^\[(?:Race|对比)\]\s*/i, "")
    .split("·")[0]
    ?.trim();
  return stripped || "多路并发竞赛";
}

export function SidebarRaceGroup({
  raceId,
  sessions,
  activeSessionId,
  escalatedApprovalsCount,
  onNavigateSession,
  children,
}: SidebarRaceGroupProps) {
  const hasActiveMember = Boolean(
    activeSessionId && sessions.some((s) => s.id === activeSessionId),
  );
  const [expanded, setExpanded] = useState<boolean>(hasActiveMember);
  const anyRunning = sessions.some(
    (s) => s.status === "running" || s.status === "checkpointing",
  );
  const title = deriveGroupTitle(sessions);

  return (
    <div
      data-testid={`sidebar-race-group-${raceId}`}
      style={{
        borderRadius: "var(--radius-sm)",
        border: hasActiveMember
          ? "1px solid color-mix(in srgb, var(--accent-primary) 30%, transparent)"
          : "1px solid var(--border-hairline)",
        background: "color-mix(in srgb, var(--accent-primary) 3%, transparent)",
        padding: "2px 0",
        margin: "2px 0",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 4,
          padding: "4px 6px",
        }}
      >
        <button
          type="button"
          data-testid={`sidebar-race-toggle-${raceId}`}
          onClick={() => setExpanded((v) => !v)}
          style={{
            all: "unset",
            cursor: "pointer",
            display: "flex",
            alignItems: "center",
            gap: 5,
            flex: 1,
            minWidth: 0,
            fontSize: 12,
            fontWeight: 600,
            color: "var(--text-primary)",
          }}
        >
          {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <Swords size={12} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
          <span
            style={{
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              flex: 1,
            }}
            title={title}
          >
            {title}
          </span>
          {anyRunning && (
            <span
              className="status-dot online"
              style={{ width: 6, height: 6, flexShrink: 0 }}
              title="竞赛运行中"
            />
          )}
          <span className="mono" style={{ fontSize: 10.5, color: "var(--text-faint)", flexShrink: 0 }}>
            {sessions.length}路
          </span>
          {escalatedApprovalsCount > 0 && (
            <span
              data-testid={`sidebar-race-approval-badge-${raceId}`}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 2,
                fontSize: 10,
                padding: "0 4px",
                borderRadius: 4,
                background: "color-mix(in srgb, var(--status-warn) 16%, transparent)",
                color: "var(--status-warn)",
                flexShrink: 0,
              }}
              title={`${escalatedApprovalsCount} 条待审批`}
            >
              <AlertTriangle size={9} />
              <span>{escalatedApprovalsCount}</span>
            </span>
          )}
        </button>

        <button
          type="button"
          data-testid={`sidebar-race-open-arena-${raceId}`}
          className="ui-btn ui-btn-ghost ui-btn-xs"
          style={{ height: 20, width: 20, padding: 0, flexShrink: 0 }}
          title="在双栏竞技场打开此竞赛"
          aria-label="在双栏竞技场打开此竞赛"
          onClick={() => {
            const first = sessions[0];
            const second = sessions[1];
            if (!first) return;
            onNavigateSession(first.id);
            dispatchOpenRaceArena({
              raceId,
              primarySessionId: first.id,
              splitSessionId: second?.id ?? null,
              viewMode: "live",
            });
          }}
        >
          <Columns2 size={11} />
        </button>
      </div>

      {expanded && (
        <div style={{ paddingLeft: 10, display: "flex", flexDirection: "column", gap: 1 }}>
          {children}
        </div>
      )}
    </div>
  );
}
