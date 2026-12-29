import { useMemo, useState } from "react";
import { ArrowUpRight, Bot, Check, CheckSquare, HelpCircle, Send, Sparkles, Square, X } from "lucide-react";
import type { DecisionOption, DecisionStatus } from "../lib/api.js";
import { formatRelativeTime } from "../lib/api.js";
import { useImeCompositionGuard } from "../lib/ime.js";
import { MarkdownRenderer } from "./MarkdownRenderer.js";

export interface DecisionCardData {
  id: string;
  sessionId?: string;
  botLabel?: string;
  sessionTitle?: string | null;
  title: string;
  contextMd?: string | null;
  question: string;
  options: DecisionOption[];
  multiSelect: boolean;
  allowCustomText: boolean;
  status: DecisionStatus;
  selectedOptionIds?: string[] | null;
  selectedLabels?: string[];
  customText?: string | null;
  answeredBy?: string | null;
  createdAt: number;
  answeredAt?: number | null;
}

export interface DecisionCardProps {
  decision: DecisionCardData;
  theme?: "light" | "dark";
  busy?: boolean;
  /** Optional jump-to-session button shown when rendered inside Needs You Inbox. */
  onOpenSession?: (sessionId: string) => void;
  onAnswer: (
    decisionId: string,
    payload: { selectedOptionIds?: string[]; customText?: string },
  ) => void | Promise<void>;
  onDismiss: (decisionId: string) => void | Promise<void>;
}

function getDecisionStatusBadge(status: DecisionStatus): { label: string; badgeClass: string } {
  switch (status) {
    case "pending":
      return { label: "待你决策", badgeClass: "ui-badge-accent" };
    case "answered":
      return { label: "已回答", badgeClass: "ui-badge-ok" };
    case "dismissed":
      return { label: "已忽略", badgeClass: "" };
    case "superseded":
      return { label: "已失效", badgeClass: "" };
  }
}

/**
 * Interactive Structured Decision Card rendered both inline in ConversationStage and
 * inside the unified Needs You Inbox (`nous_ask_decision`).
 */
export function DecisionCard({
  decision,
  theme = "light",
  busy = false,
  onOpenSession,
  onAnswer,
  onDismiss,
}: DecisionCardProps) {
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [customText, setCustomText] = useState("");
  const customIme = useImeCompositionGuard();

  const isPending = decision.status === "pending";
  const statusMeta = getDecisionStatusBadge(decision.status);
  const optionById = useMemo(
    () => new Map(decision.options.map((opt) => [opt.id, opt])),
    [decision.options],
  );

  const resolvedLabels = useMemo(() => {
    if (decision.selectedLabels && decision.selectedLabels.length > 0) {
      return decision.selectedLabels;
    }
    return (decision.selectedOptionIds ?? []).map((id) => optionById.get(id)?.label ?? id);
  }, [decision.selectedLabels, decision.selectedOptionIds, optionById]);

  function handleOptionClick(optId: string) {
    if (!isPending || busy) return;
    if (!decision.multiSelect) {
      // 1-click answer in single-select mode when custom text is empty; otherwise select option for combined submit
      if (!customText.trim()) {
        void onAnswer(decision.id, { selectedOptionIds: [optId] });
      } else {
        setSelectedIds([optId]);
      }
      return;
    }
    setSelectedIds((prev) =>
      prev.includes(optId) ? prev.filter((id) => id !== optId) : [...prev, optId],
    );
  }

  function handleSubmit() {
    if (!isPending || busy) return;
    const trimmedText = customText.trim();
    if (selectedIds.length === 0 && !trimmedText) return;
    void onAnswer(decision.id, {
      ...(selectedIds.length > 0 ? { selectedOptionIds: selectedIds } : {}),
      ...(trimmedText ? { customText: trimmedText } : {}),
    });
  }

  const canSubmit = selectedIds.length > 0 || customText.trim().length > 0;

  return (
    <div
      data-testid="decision-card"
      data-decision-id={decision.id}
      data-status={decision.status}
      style={{
        border: `1px solid ${isPending ? "var(--accent-primary)" : "var(--border-hairline)"}`,
        borderRadius: "var(--radius-md, 10px)",
        padding: "13px 15px",
        background: isPending ? "var(--bg-surface)" : "var(--bg-subtle)",
        boxShadow: isPending ? "var(--shadow-xs)" : undefined,
        opacity: decision.status === "dismissed" || decision.status === "superseded" ? 0.78 : 1,
        display: "flex",
        flexDirection: "column",
        gap: 10,
      }}
    >
      {/* Header */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap", minWidth: 0 }}>
          <HelpCircle
            size={15}
            color={isPending ? "var(--accent-primary)" : "var(--text-muted)"}
            style={{ flexShrink: 0 }}
          />
          <strong style={{ fontSize: 13.5, fontWeight: 650 }}>{decision.title}</strong>
          <span className={`ui-badge ${statusMeta.badgeClass}`.trim()}>{statusMeta.label}</span>
          {decision.multiSelect && isPending && (
            <span className="ui-badge" style={{ fontSize: 10.5 }}>
              多选
            </span>
          )}
          {decision.botLabel && (
            <span className="ui-badge">
              <Bot size={11} />
              <span>{decision.botLabel}</span>
            </span>
          )}
          <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
            {formatRelativeTime(decision.createdAt)}
          </span>
        </div>

        <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          {onOpenSession && decision.sessionId && (
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              onClick={() => onOpenSession(decision.sessionId!)}
            >
              <span>进入会话</span>
              <ArrowUpRight size={12} />
            </button>
          )}
        </div>
      </div>

      {/* Optional Markdown context */}
      {decision.contextMd && decision.contextMd.trim() && (
        <div
          style={{
            fontSize: 12.5,
            color: "var(--text-secondary)",
            padding: "8px 10px",
            borderRadius: "var(--radius-sm, 6px)",
            background: "var(--bg-subtle)",
            border: "1px solid var(--border-hairline)",
          }}
        >
          <MarkdownRenderer content={decision.contextMd} eventId={`decision_ctx_${decision.id}`} theme={theme} />
        </div>
      )}

      {/* Question */}
      <div style={{ fontSize: 13.5, fontWeight: 550, lineHeight: 1.5, color: "var(--text-primary)" }}>
        {decision.question}
      </div>

      {/* Pending interactive options */}
      {isPending ? (
        <>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {decision.options.map((opt) => {
              const checked = selectedIds.includes(opt.id);
              return (
                <button
                  key={opt.id}
                  type="button"
                  data-testid="decision-option-btn"
                  data-option-id={opt.id}
                  disabled={busy}
                  onClick={() => handleOptionClick(opt.id)}
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    justifyContent: "space-between",
                    gap: 10,
                    width: "100%",
                    textAlign: "left",
                    padding: "9px 12px",
                    borderRadius: "var(--radius-sm, 8px)",
                    border: `1px solid ${
                      checked
                        ? "var(--accent-primary)"
                        : opt.recommended
                          ? "var(--accent-primary)"
                          : "var(--border-hairline)"
                    }`,
                    background: checked
                      ? "var(--accent-soft)"
                      : opt.recommended
                        ? "var(--bg-subtle)"
                        : "var(--bg-canvas)",
                    cursor: busy ? "not-allowed" : "pointer",
                    color: "var(--text-primary)",
                    transition: "border-color 120ms ease, background-color 120ms ease",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "flex-start", gap: 8, minWidth: 0, flex: 1 }}>
                    {decision.multiSelect ? (
                      checked ? (
                        <CheckSquare
                          size={15}
                          color="var(--accent-primary)"
                          style={{ marginTop: 2, flexShrink: 0 }}
                        />
                      ) : (
                        <Square
                          size={15}
                          color="var(--text-muted)"
                          style={{ marginTop: 2, flexShrink: 0 }}
                        />
                      )
                    ) : (
                      <span
                        style={{
                          width: 15,
                          height: 15,
                          marginTop: 2,
                          borderRadius: "50%",
                          border: `1.5px solid ${checked ? "var(--accent-primary)" : "var(--text-muted)"}`,
                          background: checked ? "var(--accent-primary)" : "transparent",
                          display: "inline-flex",
                          alignItems: "center",
                          justifyContent: "center",
                          flexShrink: 0,
                        }}
                      >
                        {checked && <Check size={10} color="var(--accent-primary-fg)" />}
                      </span>
                    )}
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <span style={{ fontSize: 13, fontWeight: 600 }}>{opt.label}</span>
                        {opt.recommended && (
                          <span
                            className="ui-badge ui-badge-accent"
                            style={{ fontSize: 10, padding: "1px 6px", gap: 3 }}
                          >
                            <Sparkles size={9} />
                            <span>推荐</span>
                          </span>
                        )}
                      </div>
                      {opt.description && (
                        <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2, lineHeight: 1.45 }}>
                          {opt.description}
                        </div>
                      )}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>

          {/* Optional Custom Text Input + Submit / Dismiss actions */}
          <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 2 }}>
            {decision.allowCustomText && (
              <textarea
                rows={2}
                className="ui-textarea"
                data-testid="decision-custom-input"
                placeholder={
                  decision.multiSelect
                    ? "可选补充说明或自定义方案（Enter 换行，⌘/Ctrl+Enter 提交）..."
                    : "或者输入自定义回复（Enter 换行，⌘/Ctrl+Enter 或点击按钮提交）..."
                }
                value={customText}
                disabled={busy}
                onChange={(e) => setCustomText(e.target.value)}
                {...customIme.compositionProps}
                onKeyDown={(e) => {
                  if (customIme.isImeEnterOrComposing(e)) return;
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && canSubmit) {
                    e.preventDefault();
                    handleSubmit();
                  }
                }}
                style={{
                  width: "100%",
                  resize: "vertical",
                  minHeight: 56,
                  maxHeight: 220,
                  lineHeight: 1.5,
                  fontSize: 13,
                  fontFamily: "inherit",
                }}
              />
            )}

            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                flexWrap: "wrap",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                {(decision.multiSelect || customText.trim().length > 0 || selectedIds.length > 0) && (
                  <button
                    type="button"
                    className="ui-btn ui-btn-primary ui-btn-sm"
                    data-testid="decision-submit-btn"
                    disabled={busy || !canSubmit}
                    onClick={handleSubmit}
                  >
                    <Send size={13} />
                    <span>
                      {busy
                        ? "提交中..."
                        : decision.multiSelect && selectedIds.length > 0
                          ? `提交选择 (${selectedIds.length})`
                          : "提交回复"}
                    </span>
                  </button>
                )}
                {!decision.multiSelect && !customText.trim() && selectedIds.length === 0 && (
                  <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                    点击上方任一选项即可一键答复并自动恢复执行
                  </span>
                )}
              </div>

              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                data-testid="decision-dismiss-btn"
                disabled={busy}
                onClick={() => void onDismiss(decision.id)}
              >
                <X size={12} />
                <span>忽略</span>
              </button>
            </div>
          </div>
        </>
      ) : (
        /* Resolved read-only state */
        <div
          data-testid="decision-resolved-summary"
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 4,
            fontSize: 12.5,
            color: "var(--text-secondary)",
            padding: "8px 10px",
            borderRadius: "var(--radius-sm, 6px)",
            background: "var(--bg-surface)",
            border: "1px solid var(--border-hairline)",
          }}
        >
          {decision.status === "answered" ? (
            <>
              {resolvedLabels.length > 0 && (
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <Check size={13} color="var(--status-ok)" style={{ flexShrink: 0 }} />
                  <span style={{ fontWeight: 600 }}>已选择：</span>
                  {resolvedLabels.map((lbl, idx) => (
                    <span key={`${lbl}_${idx}`} className="ui-badge ui-badge-ok">
                      {lbl}
                    </span>
                  ))}
                </div>
              )}
              {decision.customText && (
                <div style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                  <span style={{ fontWeight: 600 }}>补充说明：</span>
                  {decision.customText}
                </div>
              )}
            </>
          ) : (
            <div style={{ color: "var(--text-muted)" }}>
              {decision.status === "dismissed" ? "已忽略此决策卡片（未自动恢复会话）。" : "该决策请求已随会话状态变更而失效。"}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
