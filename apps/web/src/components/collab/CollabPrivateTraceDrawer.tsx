import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  Bot,
  Brain,
  ExternalLink,
  Loader2,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import {
  fetchSessionEvents,
  type DurableEventRecord,
  type ResolvedTheme,
} from "../../lib/api.js";
import type {
  CollabMemberRecord,
  CollabPrivateTraceRef,
} from "../../lib/collab-room-api.js";
import type { NativeSubagentLane } from "../../lib/chat-stream.js";
import { formatDurationHuman } from "../../lib/chat-stream.js";
import { formatTokenCompact } from "../../lib/rollover-chains.js";
import { SubagentDetailDrawer } from "../conversation/SubagentDetailDrawer.js";

export interface CollabPrivateTraceTarget {
  member: CollabMemberRecord | null;
  traceRef?: CollabPrivateTraceRef | null;
  title?: string;
}

export interface CollabPrivateTraceDrawerProps {
  hubUrl: string;
  theme: ResolvedTheme;
  target: CollabPrivateTraceTarget | null;
  onClose: () => void;
  onOpenSession?: (sessionId: string) => void;
}

function summarizePayload(payload: Record<string, unknown>): string {
  if (typeof payload.finalText === "string" && payload.finalText.trim()) {
    return payload.finalText.trim();
  }
  if (typeof payload.text === "string" && payload.text.trim()) {
    return payload.text.trim();
  }
  if (typeof payload.thinking === "string" && payload.thinking.trim()) {
    return payload.thinking.trim();
  }
  if (typeof payload.output === "string" && payload.output.trim()) {
    return payload.output.trim();
  }
  if (typeof payload.summary === "string" && payload.summary.trim()) {
    return payload.summary.trim();
  }
  if (typeof payload.command === "string" && payload.command.trim()) {
    return payload.command.trim();
  }
  try {
    return JSON.stringify(payload, null, 2).slice(0, 1200);
  } catch {
    return "";
  }
}

export function CollabPrivateTraceDrawer({
  hubUrl,
  theme,
  target,
  onClose,
  onOpenSession,
}: CollabPrivateTraceDrawerProps) {
  const [events, setEvents] = useState<DurableEventRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sessionId =
    target?.traceRef?.sessionId ?? target?.member?.privateSessionId ?? null;
  const subagentId = target?.traceRef?.subagentId ?? null;

  useEffect(() => {
    if (!target || subagentId || !sessionId || !hubUrl) {
      setEvents([]);
      setLoading(false);
      setError(null);
      return;
    }
    const ctrl = new AbortController();
    setLoading(true);
    setError(null);
    void fetchSessionEvents(hubUrl, sessionId, { tail: 80, signal: ctrl.signal })
      .then((res) => {
        if (!ctrl.signal.aborted) {
          setEvents(res.events ?? []);
        }
      })
      .catch((err) => {
        if (!ctrl.signal.aborted) {
          setError(err instanceof Error ? err.message : "加载私有执行轨迹失败");
        }
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [hubUrl, sessionId, subagentId, target]);

  useEffect(() => {
    if (!target || subagentId || typeof window === "undefined") return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [target, subagentId, onClose]);

  if (!target) return null;

  // Delegate directly to existing SubagentDetailDrawer whenever a subagentId is attached
  if (subagentId && sessionId) {
    const syntheticLane: NativeSubagentLane = {
      subagentId,
      role: target.member?.displayName || target.title || subagentId,
      status:
        target.member?.state === "working"
          ? "running"
          : target.member?.state === "error"
            ? "error"
            : "done",
      startedAt: target.member?.lastActivityAt ?? Date.now(),
      tools: [],
      stepCount: target.traceRef?.stepCount ?? 0,
      durationMs: target.traceRef?.durationMs,
    };
    return (
      <SubagentDetailDrawer
        lane={syntheticLane}
        cleanRole={target.member ? `@${target.member.handle} · ${target.member.displayName}` : (target.title ?? subagentId)}
        sessionId={sessionId}
        hubUrl={hubUrl}
        theme={theme}
        onClose={onClose}
      />
    );
  }

  const member = target.member;
  const heading = member
    ? `@${member.handle} · ${member.displayName}`
    : target.title || "私有执行轨迹";
  const totalTokens =
    (member?.usage?.inputTokens ?? 0) + (member?.usage?.outputTokens ?? 0);

  const drawerNode = (
    <div
      className="collab-trace-drawer-backdrop"
      data-testid="collab-private-trace-drawer-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        className="collab-trace-drawer"
        role="dialog"
        aria-label={`${heading} 私有轨迹`}
        data-testid="collab-private-trace-drawer"
      >
        <div className="collab-trace-drawer-header">
          <div style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0 }}>
              <Bot size={15} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
              <span
                style={{
                  fontSize: 14,
                  fontWeight: 650,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {heading}
              </span>
              {member && (
                <span className="ui-badge" style={{ fontSize: 10 }}>
                  {member.role} · {member.state}
                </span>
              )}
            </div>
            <div
              className="mono"
              style={{
                fontSize: 11,
                color: "var(--text-muted)",
                display: "flex",
                alignItems: "center",
                gap: 8,
                flexWrap: "wrap",
              }}
            >
              {member?.provider && (
                <span>
                  {member.provider}
                  {member.model ? ` / ${member.model}` : ""}
                </span>
              )}
              {typeof target.traceRef?.stepCount === "number" && (
                <span>{target.traceRef.stepCount} steps</span>
              )}
              {typeof target.traceRef?.durationMs === "number" && (
                <span>{formatDurationHuman(target.traceRef.durationMs)}</span>
              )}
              {totalTokens > 0 && <span>{formatTokenCompact(totalTokens)} tok</span>}
            </div>
          </div>

          <div style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
            {sessionId && onOpenSession && (
              <button
                type="button"
                data-testid="collab-trace-open-session-btn"
                className="ui-btn ui-btn-subtle ui-btn-xs"
                onClick={() => {
                  onClose();
                  onOpenSession(sessionId);
                }}
              >
                <ExternalLink size={12} />
                <span>打开会话</span>
              </button>
            )}
            <button
              type="button"
              data-testid="collab-trace-close-btn"
              className="nous-icon-btn"
              aria-label="关闭私有轨迹抽屉"
              onClick={onClose}
            >
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="collab-trace-drawer-body">
          {!sessionId ? (
            <div
              data-testid="collab-trace-empty"
              style={{
                padding: "24px 14px",
                textAlign: "center",
                color: "var(--text-muted)",
                fontSize: 12.5,
              }}
            >
              该成员尚未产生私有工具执行轨迹（所有私有思考与工具调用均隔离在成员私有通道内，不会污染公共看板）。
            </div>
          ) : loading ? (
            <div
              style={{
                padding: 24,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                gap: 8,
                color: "var(--text-muted)",
              }}
            >
              <Loader2 size={15} className="nous-spin" />
              <span>正在加载私有通道轨迹...</span>
            </div>
          ) : error ? (
            <div style={{ color: "var(--status-danger)", fontSize: 12.5 }}>{error}</div>
          ) : events.length === 0 ? (
            <div
              data-testid="collab-trace-empty"
              style={{
                padding: "24px 14px",
                textAlign: "center",
                color: "var(--text-muted)",
                fontSize: 12.5,
              }}
            >
              私有通道 ({sessionId}) 暂无持久化工具事件。
            </div>
          ) : (
            events.map((ev) => {
              const payload = (ev.payload ?? {}) as Record<string, unknown>;
              const isTool = ev.kind === "tool_call" || ev.kind === "tool_result";
              const isThinking = ev.kind.includes("think");
              const toolName =
                typeof payload.toolName === "string"
                  ? payload.toolName
                  : typeof payload.name === "string"
                    ? payload.name
                    : null;
              const body = summarizePayload(payload);
              return (
                <div
                  key={`${ev.seq}-${ev.eventId}`}
                  className="collab-trace-step-card"
                  data-testid="collab-trace-event-row"
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                    }}
                  >
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 5,
                        fontWeight: 600,
                        fontSize: 11.5,
                      }}
                    >
                      {isTool ? (
                        <Wrench size={12} color="var(--accent-primary)" />
                      ) : isThinking ? (
                        <Brain size={12} color="var(--accent-delegation)" />
                      ) : (
                        <Terminal size={12} color="var(--text-muted)" />
                      )}
                      <span>{toolName ? `${ev.kind} · ${toolName}` : ev.kind}</span>
                    </span>
                    <span className="mono" style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                      #{ev.seq} · T{ev.turnIndex}
                    </span>
                  </div>
                  {body && (
                    <pre
                      className="mono"
                      style={{
                        margin: 0,
                        whiteSpace: "pre-wrap",
                        fontSize: 11.5,
                        color: "var(--text-secondary)",
                        maxHeight: 220,
                        overflowY: "auto",
                      }}
                    >
                      {body}
                    </pre>
                  )}
                </div>
              );
            })
          )}
        </div>
      </aside>
    </div>
  );

  if (typeof document !== "undefined" && document.body) {
    return createPortal(drawerNode, document.body);
  }
  return drawerNode;
}
