import { useState, type ReactNode } from "react";
import { AlertTriangle, ChevronDown, ChevronRight, Columns2, EyeOff, Swords } from "lucide-react";
import type { SessionRaceRecord, SessionSummary } from "../../lib/api.js";
import {
  dispatchOpenRaceArena,
  isRaceBlindHidden,
  stripLegacyRaceTitlePrefix,
} from "./race-events.js";

export interface SidebarRaceGroupProps {
  raceId: string;
  race?: SessionRaceRecord | null;
  sessions: SessionSummary[];
  activeSessionId: string | null;
  escalatedApprovalsCount: number;
  onNavigateSession: (sessionId: string) => void;
  children?: ReactNode;
}

function deriveGroupTitle(
  race: SessionRaceRecord | null | undefined,
  sessions: SessionSummary[],
): string {
  if (race?.title?.trim()) {
    return stripLegacyRaceTitlePrefix(race.title) || "多路赛马";
  }
  const firstTitle = sessions[0]?.title?.trim() ?? "";
  const stripped = stripLegacyRaceTitlePrefix(firstTitle).split("·")[0]?.trim();
  return stripped || "多路赛马";
}

export function SidebarRaceGroup({
  raceId,
  race = null,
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
  const blindHidden = Boolean(race && isRaceBlindHidden(race));
  const title = deriveGroupTitle(race, sessions);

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
          {blindHidden && (
            <span
              data-testid={`sidebar-race-blind-badge-${raceId}`}
              title="盲测模式（揭晓前隐藏模型）"
              style={{
                display: "inline-flex",
                alignItems: "center",
                color: "var(--status-warn)",
                flexShrink: 0,
              }}
            >
              <EyeOff size={10} />
            </span>
          )}
          {anyRunning && (
            <span
              className="status-dot online"
              style={{ width: 6, height: 6, flexShrink: 0 }}
              title="赛马运行中"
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
          title="在双栏竞技场打开此赛马"
          aria-label="在双栏竞技场打开此赛马"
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
