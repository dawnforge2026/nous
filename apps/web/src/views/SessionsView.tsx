import { useEffect, useMemo, useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  OctagonX,
  Plus,
  Search,
  Send,
  ShieldAlert,
  Sparkles,
} from "lucide-react";
import {
  hubFetch,
  type BotSummary,
  type DurableEventRecord,
  type SessionSummary,
} from "../lib/api.js";
import { InlineVisualCard } from "../components/InlineVisualCard.js";
import { extractMessageSegments } from "../lib/inline-visuals.js";
import { subscribeNativeFileDrop } from "../lib/tauri-bridge.js";

interface SessionsViewProps {
  hubUrl: string;
  bots: BotSummary[];
  sessions: SessionSummary[];
  selectedSessionId: string | null;
  onSelectSession: (id: string) => void;
  onRefresh: () => void;
  liveTextBySession: Record<string, string>;
  liveThinkingBySession: Record<string, string>;
  eventTick: number;
}

export function SessionsView({
  hubUrl,
  bots,
  sessions,
  selectedSessionId,
  onSelectSession,
  onRefresh,
  liveTextBySession,
  liveThinkingBySession,
  eventTick,
}: SessionsViewProps) {
  const [events, setEvents] = useState<DurableEventRecord[]>([]);
  const [prompt, setPrompt] = useState("");
  const [cwd, setCwd] = useState("/tmp");
  const [newBotId, setNewBotId] = useState(bots[0]?.id ?? "");
  const [switchModelVal, setSwitchModelVal] = useState("");
  const [switchEffortVal, setSwitchEffortVal] = useState("medium");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<Array<{ sessionId: string; role: string; content: string }>>([]);
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  useEffect(() => {
    return subscribeNativeFileDrop((paths) => {
      setPrompt((prev) => {
        const joined = paths.join("\n");
        return prev.trim() ? `${prev.trimEnd()}\n${joined}` : joined;
      });
      setStatusMsg(`已附加本地真实绝对路径 (${paths.length})`);
    });
  }, []);

  useEffect(() => {
    if (!newBotId && bots[0]) {
      setNewBotId(bots[0].id);
      setCwd(bots[0].homeDir || "/tmp");
    }
  }, [bots, newBotId]);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === selectedSessionId) ?? null,
    [sessions, selectedSessionId],
  );

  useEffect(() => {
    if (!activeSession) {
      setEvents([]);
      return;
    }
    setSwitchModelVal(activeSession.model);
    setSwitchEffortVal(activeSession.effort);
    const bot = bots.find((b) => b.id === activeSession.botId);
    if (bot?.homeDir) setCwd(bot.homeDir);

    void hubFetch<{ events: DurableEventRecord[] }>(
      hubUrl,
      `/api/v1/sessions/${encodeURIComponent(activeSession.id)}/events?tail=200`,
    )
      .then((res) => setEvents(res.events))
      .catch(() => undefined);
  }, [hubUrl, activeSession?.id, eventTick]);

  // Identify any pending L2 approval request that has not yet been resolved
  const pendingApprovals = useMemo(() => {
    const resolvedIds = new Set(
      events
        .filter((e) => e.kind === "approval_res")
        .map((e) => String(e.payload.approvalId ?? "")),
    );
    return events
      .filter((e) => e.kind === "approval_req")
      .map((e) => e.payload)
      .filter((p) => !resolvedIds.has(String(p.approvalId ?? "")));
  }, [events]);

  async function handleCreateSession() {
    if (!newBotId) return;
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await hubFetch<{ session: SessionSummary }>(hubUrl, "/api/v1/sessions", {
        method: "POST",
        body: JSON.stringify({ botId: newBotId }),
      });
      onRefresh();
      onSelectSession(res.session.id);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleSendTurn() {
    if (!activeSession || !prompt.trim()) return;
    setBusy(true);
    setStatusMsg(null);
    try {
      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(activeSession.id)}/turns`, {
        method: "POST",
        headers: {
          "x-caller-id": "web-pwa",
          "idempotency-key": `web_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        },
        body: JSON.stringify({ userPrompt: prompt.trim(), cwd }),
      });
      setPrompt("");
      onRefresh();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleResolveApproval(approvalId: string, decision: "allow_once" | "allow_session" | "reject") {
    if (!activeSession) return;
    setBusy(true);
    try {
      await hubFetch(hubUrl, `/api/v1/approvals/${encodeURIComponent(approvalId)}/resolve`, {
        method: "POST",
        body: JSON.stringify({
          sessionId: activeSession.id,
          decision,
          resolvedBy: "owner-web",
        }),
      });
      onRefresh();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleSwitchModel() {
    if (!activeSession || !switchModelVal.trim()) return;
    setBusy(true);
    try {
      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(activeSession.id)}/switch-model`, {
        method: "POST",
        body: JSON.stringify({ model: switchModelVal.trim(), effort: switchEffortVal }),
      });
      setStatusMsg(`Switched model to ${switchModelVal} (${switchEffortVal})`);
      onRefresh();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleCancel() {
    if (!activeSession) return;
    await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(activeSession.id)}/cancel`, {
      method: "POST",
      body: JSON.stringify({ reason: "web_user_cancelled" }),
    });
    onRefresh();
  }

  async function handleSearch() {
    if (!searchQuery.trim()) {
      setSearchHits([]);
      return;
    }
    const res = await hubFetch<{ hits: Array<{ sessionId: string; role: string; content: string }> }>(
      hubUrl,
      `/api/v1/search?q=${encodeURIComponent(searchQuery.trim())}&limit=10`,
    );
    setSearchHits(res.hits);
  }

  const liveStream = activeSession ? liveTextBySession[activeSession.id] : "";
  const liveThink = activeSession ? liveThinkingBySession[activeSession.id] : "";

  return (
    <div className="split-grid">
      {/* Left Rail: Sessions + Bilingual FTS5 Search */}
      <div className="panel" style={{ display: "flex", flexDirection: "column", minHeight: 0 }}>
        <div className="panel-header">
          <h2 className="panel-title">Sessions ({sessions.length})</h2>
        </div>
        <div className="panel-body" style={{ display: "flex", flexDirection: "column", gap: 12, flex: 1, minHeight: 0 }}>
          <div className="row-flex">
            <select
              id="new-session-bot-select"
              className="select"
              style={{ flex: 1 }}
              value={newBotId}
              onChange={(e) => setNewBotId(e.target.value)}
            >
              {bots.length === 0 && <option value="">No bots registered</option>}
              {bots.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name} ({b.defaultModel})
                </option>
              ))}
            </select>
            <button
              id="create-session-btn"
              className="btn btn-primary btn-sm"
              onClick={handleCreateSession}
              disabled={busy || !newBotId}
            >
              <Plus size={14} /> New
            </button>
          </div>

          <div className="row-flex">
            <input
              id="fts-search-input"
              className="input"
              style={{ flex: 1 }}
              placeholder="FTS5 中文 / 代码检索..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && void handleSearch()}
            />
            <button id="fts-search-btn" className="btn btn-sm" onClick={() => void handleSearch()}>
              <Search size={14} />
            </button>
          </div>

          {searchHits.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 160, overflowY: "auto" }}>
              <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                FTS5 Hits ({searchHits.length})
              </div>
              {searchHits.map((h, i) => (
                <button
                  key={`${h.sessionId}-${i}`}
                  className="session-row"
                  onClick={() => onSelectSession(h.sessionId)}
                >
                  <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                    {h.sessionId} · {h.role}
                  </span>
                  <span style={{ fontSize: 12 }}>{h.content.slice(0, 90)}</span>
                </button>
              ))}
            </div>
          )}

          <div className="session-list">
            {sessions.map((s) => (
              <button
                key={s.id}
                className={`session-row ${s.id === activeSession?.id ? "selected" : ""}`}
                onClick={() => onSelectSession(s.id)}
              >
                <div className="row-flex" style={{ justifyContent: "space-between", width: "100%" }}>
                  <span className={s.title ? "" : "mono"} style={{ fontSize: 12, fontWeight: 600 }}>
                    {s.title || s.id}
                  </span>
                  <span
                    className={`tag ${
                      s.status === "awaiting_approval"
                        ? "warn"
                        : s.status === "running"
                          ? "ok"
                          : ""
                    }`}
                  >
                    {s.status}
                  </span>
                </div>
                <div style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>
                  {s.title ? <span className="mono">{s.id} · </span> : null}
                  {s.model} · {s.effort} · turn {s.turnCount}
                </div>
              </button>
            ))}
            {sessions.length === 0 && (
              <p style={{ fontSize: 12.5, color: "var(--text-muted)", margin: "8px 0" }}>
                暂无会话。选择 Bot 后点击 New 创建独立隔离会话。
              </p>
            )}
          </div>
        </div>
      </div>

      {/* Right Pane: Live Conversation, Hot Model Switch, L2 Approvals */}
      <div className="panel" style={{ display: "flex", flexDirection: "column", minHeight: 0 }}>
        <div className="panel-header">
          <div className="row-flex">
            <h2 className={`panel-title ${activeSession?.title ? "" : "mono"}`}>
              {activeSession ? activeSession.title || activeSession.id : "Select a Session"}
            </h2>
            {activeSession && (
              <span className="tag">
                {activeSession.title ? `${activeSession.id} · ` : ""}
                node:{activeSession.nodeId} · gen:{activeSession.generation}
              </span>
            )}
          </div>
          {activeSession && (
            <div className="row-flex">
              <input
                aria-label="Model name"
                className="input mono"
                style={{ width: 150 }}
                value={switchModelVal}
                onChange={(e) => setSwitchModelVal(e.target.value)}
              />
              <select
                aria-label="Effort level"
                className="select"
                style={{ width: 96 }}
                value={switchEffortVal}
                onChange={(e) => setSwitchEffortVal(e.target.value)}
              >
                <option value="low">low</option>
                <option value="medium">medium</option>
                <option value="high">high</option>
                <option value="xhigh">xhigh</option>
              </select>
              <button className="btn btn-sm" onClick={handleSwitchModel} disabled={busy}>
                <Sparkles size={13} /> Switch
              </button>
              <button className="btn btn-danger btn-sm" onClick={handleCancel}>
                <OctagonX size={13} /> Cancel
              </button>
            </div>
          )}
        </div>

        <div className="panel-body" style={{ display: "flex", flexDirection: "column", gap: 12, flex: 1, minHeight: 0 }}>
          {statusMsg && (
            <div className="tag warn" style={{ alignSelf: "flex-start" }}>
              {statusMsg}
            </div>
          )}

          {/* L2 Synchronous Approval Strip */}
          {pendingApprovals.map((req) => {
            const approvalId = String(req.approvalId ?? "");
            return (
              <div key={approvalId} className="approval-banner" data-testid="l2-approval-banner">
                <div className="row-flex" style={{ justifyContent: "space-between" }}>
                  <div className="row-flex">
                    <ShieldAlert size={16} color="var(--status-warn)" />
                    <strong>
                      L2 Approval Required · <span className="mono">{String(req.toolName ?? "tool")}</span>
                    </strong>
                    <span className="tag">{String(req.source ?? "")}</span>
                  </div>
                  <span className="mono" style={{ fontSize: 11 }}>
                    {approvalId}
                  </span>
                </div>
                <div style={{ fontSize: 13 }}>{String(req.summary ?? "")}</div>
                {typeof req.commandPreview === "string" && req.commandPreview && (
                  <pre className="mono" style={{ margin: 0, padding: 8, background: "var(--bg-surface)", borderRadius: 6, fontSize: 12, overflowX: "auto" }}>
                    {req.commandPreview}
                  </pre>
                )}
                <div className="row-flex">
                  <button
                    className="btn btn-primary btn-sm"
                    onClick={() => void handleResolveApproval(approvalId, "allow_once")}
                    disabled={busy}
                  >
                    <CheckCircle2 size={13} /> Allow Once
                  </button>
                  <button
                    className="btn btn-sm"
                    onClick={() => void handleResolveApproval(approvalId, "allow_session")}
                    disabled={busy}
                  >
                    Allow Session
                  </button>
                  <button
                    className="btn btn-danger btn-sm"
                    onClick={() => void handleResolveApproval(approvalId, "reject")}
                    disabled={busy}
                  >
                    Reject
                  </button>
                </div>
              </div>
            );
          })}

          {/* Event Stream & Collapsible Tool Timeline */}
          <div className="transcript-stack" style={{ flex: 1 }}>
            {events.map((evt) => {
              if (evt.kind === "user_msg") {
                return (
                  <div key={evt.eventId} className="msg-block user">
                    <div className="msg-meta">
                      <span>Owner · Turn {evt.turnIndex}</span>
                      <span className="mono">{String(evt.payload.permissionLevel ?? "L1")}</span>
                    </div>
                    <p className="msg-content">{String(evt.payload.text ?? "")}</p>
                  </div>
                );
              }
              if (evt.kind === "assistant_final") {
                const rawText = String(evt.payload.finalText ?? "");
                const segments = extractMessageSegments(rawText, evt.eventId);
                return (
                  <div key={evt.eventId} className="msg-block assistant">
                    <div className="msg-meta">
                      <span>Assistant · Turn {evt.turnIndex}</span>
                      <span className="mono">seq #{evt.seq}</span>
                    </div>
                    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                      {segments.map((seg, idx) =>
                        seg.kind === "visual" ? (
                          <InlineVisualCard
                            key={seg.id}
                            id={seg.id}
                            title={seg.title}
                            html={seg.html}
                          />
                        ) : (
                          <p key={`${evt.eventId}_txt_${idx}`} className="msg-content">
                            {seg.content}
                          </p>
                        ),
                      )}
                    </div>
                  </div>
                );
              }
              if (evt.kind === "tool_call" || evt.kind === "tool_result") {
                const isOpen = Boolean(expandedTools[evt.eventId]);
                return (
                  <div key={evt.eventId} className="msg-block" style={{ padding: "8px 12px" }}>
                    <button
                      className="row-flex"
                      style={{
                        background: "none",
                        border: "none",
                        padding: 0,
                        width: "100%",
                        cursor: "pointer",
                        color: "var(--text-secondary)",
                        font: "inherit",
                      }}
                      onClick={() =>
                        setExpandedTools((prev) => ({ ...prev, [evt.eventId]: !prev[evt.eventId] }))
                      }
                    >
                      {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                      <span className="mono" style={{ fontSize: 12 }}>
                        {evt.kind === "tool_call"
                          ? `tool_call: ${String(evt.payload.name ?? "tool")}`
                          : `tool_result (${String(evt.payload.durationMs ?? 0)}ms)`}
                      </span>
                      {evt.kind === "tool_result" && Boolean(evt.payload.isError) && (
                        <span className="tag danger">error</span>
                      )}
                    </button>
                    {isOpen && (
                      <pre
                        className="mono"
                        style={{ margin: "8px 0 0", fontSize: 11.5, whiteSpace: "pre-wrap", overflowX: "auto" }}
                      >
                        {JSON.stringify(evt.payload, null, 2)}
                      </pre>
                    )}
                  </div>
                );
              }
              if (evt.kind === "checkpoint") {
                return (
                  <div key={evt.eventId} className="tag ok" style={{ alignSelf: "flex-start" }}>
                    Checkpoint Turn {String(evt.payload.turnIndex ?? "")} ·{" "}
                    {String(evt.payload.commitOid ?? "").slice(0, 8)}
                  </div>
                );
              }
              return null;
            })}

            {(liveThink || liveStream) && (
              <div className="msg-block assistant" style={{ borderColor: "var(--accent-primary)" }}>
                <div className="msg-meta">
                  <span>Streaming live via /ws/ui</span>
                  <span className="tag ok">live</span>
                </div>
                {liveThink && (
                  <p className="msg-content" style={{ color: "var(--text-muted)", fontStyle: "italic", marginBottom: 6 }}>
                    {liveThink}
                  </p>
                )}
                {liveStream && <p className="msg-content">{liveStream}</p>}
              </div>
            )}
          </div>

          {/* Composer */}
          {activeSession && (
            <div style={{ display: "flex", flexDirection: "column", gap: 8, paddingTop: 8, borderTop: "1px solid var(--border-hairline)" }}>
              <div className="row-flex">
                <span className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                  cwd:
                </span>
                <input
                  id="turn-cwd-input"
                  className="input mono"
                  style={{ flex: 1, fontSize: 12 }}
                  value={cwd}
                  onChange={(e) => setCwd(e.target.value)}
                />
              </div>
              <div className="row-flex">
                <textarea
                  id="turn-prompt-input"
                  className="textarea"
                  rows={2}
                  style={{ flex: 1, resize: "vertical" }}
                  placeholder="向当前会话发送指令（Ctrl/Cmd + Enter 发送）..."
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                      void handleSendTurn();
                    }
                  }}
                />
                <button
                  id="send-turn-btn"
                  className="btn btn-primary"
                  style={{ height: 56 }}
                  onClick={() => void handleSendTurn()}
                  disabled={busy || !prompt.trim()}
                >
                  <Send size={15} /> Send
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
