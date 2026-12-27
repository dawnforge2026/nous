import { useMemo, useState } from "react";
import { Check, ChevronDown, ChevronRight, Copy, ShieldAlert } from "lucide-react";
import type { ApprovalDecision } from "../../lib/api.js";
import type { TurnApprovalItem } from "../../lib/chat-stream.js";
import { copyTextToClipboard } from "../../lib/platform.js";
import { highlightApprovalCommandLines } from "./helpers.js";

/**
 * Structured L2 Approval Card (PR-B-3 #5, P2, Wave A1):
 * - Risk tier badge (`高危必审` vs `常规审批`), `matchedRule` badge, and scoped `grantScopeHint`
 * - Syntax-highlighted monospace command viewer (collapsible > 10 lines) highlighting `matchedSnippet` line with `▶`
 * - Hard L2 (`denyAllowSession`) shows only `仅本次允许` + `拒绝`; Soft L2 adds `本会话允许同类（<rule>）` + `本任务树允许`
 */
export function StructuredApprovalCard({
  approval,
  isCancelled,
  onResolve,
}: {
  approval: TurnApprovalItem;
  isCancelled: boolean;
  onResolve: (approvalId: string, decision: ApprovalDecision) => void;
}) {
  const isPending = !approval.resolvedDecision && !isCancelled;
  const isHardL2 = Boolean(approval.denyAllowSession === true || approval.riskTier === "hard_l2");
  const decisionLabel = isCancelled
    ? "已中止（失效）"
    : approval.resolvedDecision === "allow_once"
      ? "已允许（本次）"
      : approval.resolvedDecision === "allow_session"
        ? "已允许（本会话）"
        : approval.resolvedDecision === "allow_tree"
          ? "已允许（本任务树）"
          : approval.resolvedDecision === "reject"
            ? "已拒绝"
            : approval.resolvedDecision;

  const { summaryText, commandLines, highlightedLines, matchedLineSet, firstMatchedIdx } = useMemo(() => {
    const rawCmd = (approval.commandPreview ?? approval.matchedSnippet ?? "").replace(/\r\n/g, "\n").trim();
    let cleanSummary = (approval.summary ?? "").replace(/\r\n/g, "\n").trim();

    // Remove duplicate command content embedded in summary so command is shown strictly once
    if (rawCmd && cleanSummary) {
      if (cleanSummary === rawCmd) {
        cleanSummary = `请求执行高危操作（${approval.toolName}），请确认后放行。`;
      } else if (cleanSummary.includes(rawCmd)) {
        const stripped = cleanSummary.replace(rawCmd, "").replace(/[:：\-\s]+$/g, "").trim();
        cleanSummary = stripped || `请求执行高危操作（${approval.toolName}），请确认后放行。`;
      } else {
        const firstCmdLine = rawCmd.split("\n")[0]?.trim() ?? "";
        if (firstCmdLine.length >= 16 && cleanSummary.includes(firstCmdLine)) {
          const idx = cleanSummary.indexOf(firstCmdLine);
          const before = cleanSummary.slice(0, idx).replace(/[:：\-\s]+$/g, "").trim();
          cleanSummary = before || `请求执行高危操作（${approval.toolName}），请确认后放行。`;
        }
      }
    }

    const lines = rawCmd ? rawCmd.split("\n") : [];
    const highlighted = rawCmd ? highlightApprovalCommandLines(rawCmd, approval.toolName) : [];
    const snippet = (approval.matchedSnippet ?? "").trim();
    const matched = new Set<number>();
    if (snippet && lines.length > 0) {
      const snippetLines = snippet.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const lowerSnippet = snippet.toLowerCase();
      lines.forEach((line, idx) => {
        const lowerLine = line.toLowerCase();
        if (
          lowerLine.includes(lowerSnippet) ||
          snippetLines.some((sl) => sl.length >= 3 && lowerLine.includes(sl.toLowerCase()))
        ) {
          matched.add(idx);
        }
      });
    }
    const firstMatched = matched.size > 0 ? Math.min(...matched) : -1;
    return {
      summaryText: cleanSummary,
      commandLines: lines,
      highlightedLines: highlighted,
      matchedLineSet: matched,
      firstMatchedIdx: firstMatched,
    };
  }, [approval.commandPreview, approval.summary, approval.matchedSnippet, approval.toolName]);

  const isLongCommand = commandLines.length > 10;
  const [cmdExpanded, setCmdExpanded] = useState(!isLongCommand);
  const [copiedBadgeKey, setCopiedBadgeKey] = useState<string | null>(null);

  const handleCopyBadge = async (key: string, value: string) => {
    const ok = await copyTextToClipboard(value);
    if (ok) {
      setCopiedBadgeKey(key);
      window.setTimeout(() => {
        setCopiedBadgeKey((curr) => (curr === key ? null : curr));
      }, 1400);
    }
  };

  const visibleRange = useMemo(() => {
    if (cmdExpanded || !isLongCommand) {
      return { start: 0, end: commandLines.length };
    }
    // When collapsed, center window around matchedSnippet line so culprit line is immediately visible
    if (firstMatchedIdx >= 0) {
      const start = Math.max(0, firstMatchedIdx - 3);
      const end = Math.min(commandLines.length, start + 8);
      return { start, end };
    }
    return { start: 0, end: 8 };
  }, [cmdExpanded, isLongCommand, commandLines.length, firstMatchedIdx]);

  return (
    <div
      data-testid="approval-card"
      data-cancelled={isCancelled ? "true" : "false"}
      style={{
        border: `1px solid ${isPending ? "var(--status-warn)" : "var(--border-hairline)"}`,
        borderRadius: 10,
        padding: "11px 14px",
        background: isPending ? "var(--status-warn-bg)" : "var(--bg-subtle)",
        opacity: isCancelled ? 0.72 : 1,
        display: "flex",
        flexDirection: "column",
        gap: 8,
        minWidth: 0,
        maxWidth: "100%",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
          minWidth: 0,
        }}
      >
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 7,
            fontWeight: 600,
            fontSize: 13,
            flexWrap: "wrap",
            minWidth: 0,
            maxWidth: "100%",
            flex: "1 1 220px",
          }}
        >
          <ShieldAlert
            size={15}
            color={isPending ? (isHardL2 ? "var(--status-danger)" : "var(--status-warn)") : "var(--text-muted)"}
            style={{ flexShrink: 0 }}
          />
          <span style={{ overflowWrap: "anywhere" }}>L2 人工审批 · {approval.toolName}</span>
          <span
            className={`ui-badge ${isHardL2 ? "ui-badge-danger" : "ui-badge-warn"}`}
            data-testid="approval-risk-tier"
            style={{ flexShrink: 0 }}
            title={
              isHardL2
                ? "高危必审（Hard L2）：不支持会话/任务树免审缓存，每次执行必须人工确认"
                : "常规审批（Soft L2）：可按规则/分支作用域授权本会话或本任务树复用"
            }
          >
            {isHardL2 ? "高危必审" : "常规审批"}
          </span>
          {approval.matchedRule && (
            <button
              type="button"
              className="ui-badge ui-badge-warn mono"
              data-testid="approval-matched-rule"
              title={`命中的安全策略规则（点击复制）：${approval.matchedRule}`}
              aria-label={`复制安全策略规则 ${approval.matchedRule}`}
              onClick={() => void handleCopyBadge("rule", approval.matchedRule!)}
              style={{
                maxWidth: "100%",
                minWidth: 0,
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                overflow: "hidden",
                cursor: "pointer",
                border: "none",
                verticalAlign: "middle",
              }}
            >
              <span
                style={{
                  minWidth: 0,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {approval.matchedRule}
              </span>
              {copiedBadgeKey === "rule" ? (
                <Check size={10} style={{ flexShrink: 0 }} />
              ) : (
                <Copy size={10} style={{ flexShrink: 0, opacity: 0.72 }} />
              )}
            </button>
          )}
          {approval.grantScopeHint && (
            <button
              type="button"
              className="ui-badge mono"
              data-testid="approval-scope-hint"
              title={`授权作用域提示（点击复制）：${approval.grantScopeHint}`}
              aria-label={`复制授权作用域提示 ${approval.grantScopeHint}`}
              onClick={() => void handleCopyBadge("scope", approval.grantScopeHint!)}
              style={{
                fontSize: 10.5,
                maxWidth: "100%",
                minWidth: 0,
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                overflow: "hidden",
                cursor: "pointer",
                border: "none",
                verticalAlign: "middle",
              }}
            >
              <span
                style={{
                  minWidth: 0,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {approval.grantScopeHint}
              </span>
              {copiedBadgeKey === "scope" ? (
                <Check size={10} style={{ flexShrink: 0 }} />
              ) : (
                <Copy size={10} style={{ flexShrink: 0, opacity: 0.72 }} />
              )}
            </button>
          )}
        </span>
        {isPending ? (
          <span className={`ui-badge ${isHardL2 ? "ui-badge-danger" : "ui-badge-warn"}`} style={{ flexShrink: 0 }}>
            等待确认
          </span>
        ) : (
          <span className="ui-badge" style={{ flexShrink: 0 }}>
            {decisionLabel}
          </span>
        )}
      </div>

      {summaryText && (
        <div
          style={{
            fontSize: 12.5,
            lineHeight: 1.55,
            color: isCancelled ? "var(--text-muted)" : "var(--text-primary)",
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
          }}
        >
          {summaryText}
        </div>
      )}

      {commandLines.length > 0 && (
        <div
          style={{
            borderRadius: 8,
            background: "var(--bg-surface)",
            border: "1px solid var(--border-hairline)",
            overflow: "hidden",
          }}
        >
          {visibleRange.start > 0 && (
            <div
              className="mono"
              style={{
                padding: "3px 10px",
                fontSize: 11,
                color: "var(--text-faint)",
                borderBottom: "1px solid var(--border-hairline)",
                background: "var(--bg-subtle)",
              }}
            >
              … 已折叠前 {visibleRange.start} 行 …
            </div>
          )}
          <div
            className="mono hljs"
            style={{
              padding: "6px 0",
              fontSize: 12,
              lineHeight: 1.55,
              overflowX: "auto",
              background: "transparent",
            }}
          >
            {commandLines.slice(visibleRange.start, visibleRange.end).map((line, offset) => {
              const lineIdx = visibleRange.start + offset;
              const isHit = matchedLineSet.has(lineIdx);
              const tokens = highlightedLines[lineIdx];
              return (
                <div
                  key={lineIdx}
                  data-matched-snippet={isHit ? "true" : undefined}
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    padding: "1px 10px",
                    background: isHit ? "color-mix(in srgb, var(--status-danger) 14%, transparent)" : undefined,
                    borderLeft: isHit ? "3px solid var(--status-danger)" : "3px solid transparent",
                  }}
                >
                  <span
                    style={{
                      width: 16,
                      flexShrink: 0,
                      color: isHit ? "var(--status-danger)" : "transparent",
                      fontWeight: 700,
                      userSelect: "none",
                    }}
                  >
                    {isHit ? "▶" : " "}
                  </span>
                  <span
                    style={{
                      width: 28,
                      flexShrink: 0,
                      color: isHit ? "var(--status-danger)" : "var(--text-faint)",
                      fontSize: 11,
                      textAlign: "right",
                      paddingRight: 10,
                      userSelect: "none",
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    {lineIdx + 1}
                  </span>
                  <span
                    style={{
                      whiteSpace: "pre-wrap",
                      wordBreak: "break-all",
                      color: isHit ? "var(--text-primary)" : "var(--hljs-text, var(--text-secondary))",
                      fontWeight: isHit ? 600 : 400,
                      flex: 1,
                    }}
                  >
                    {tokens && tokens.length > 0
                      ? tokens.map((tok, tokIdx) =>
                          tok.className ? (
                            <span key={tokIdx} className={tok.className}>
                              {tok.text}
                            </span>
                          ) : (
                            tok.text
                          ),
                        )
                      : line || " "}
                  </span>
                </div>
              );
            })}
          </div>
          {isLongCommand && (
            <button
              type="button"
              onClick={() => setCmdExpanded((v) => !v)}
              style={{
                width: "100%",
                border: "none",
                borderTop: "1px solid var(--border-hairline)",
                background: "var(--bg-subtle)",
                padding: "5px 10px",
                cursor: "pointer",
                fontSize: 11.5,
                color: "var(--text-secondary)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                gap: 5,
              }}
            >
              {cmdExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <span>{cmdExpanded ? "收起命令" : `展开完整命令 (共 ${commandLines.length} 行)`}</span>
            </button>
          )}
        </div>
      )}

      {isPending && (
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <button
            type="button"
            className="ui-btn ui-btn-primary ui-btn-sm"
            onClick={() => onResolve(approval.approvalId, "allow_once")}
          >
            仅本次允许
          </button>
          {!isHardL2 && (
            <>
              <button
                type="button"
                className="ui-btn ui-btn-sm"
                data-testid="approval-allow-session-btn"
                title={
                  approval.matchedRule
                    ? `本会话允许同类（${approval.matchedRule}）`
                    : "本会话允许同类"
                }
                style={{ maxWidth: "100%", overflow: "hidden" }}
                onClick={() => onResolve(approval.approvalId, "allow_session")}
              >
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {approval.matchedRule
                    ? `本会话允许同类（${approval.matchedRule}）`
                    : "本会话允许同类"}
                </span>
              </button>
              <button
                type="button"
                className="ui-btn ui-btn-sm"
                data-testid="approval-allow-tree-btn"
                onClick={() => onResolve(approval.approvalId, "allow_tree")}
              >
                本任务树允许
              </button>
            </>
          )}
          <button
            type="button"
            className="ui-btn ui-btn-danger ui-btn-sm"
            onClick={() => onResolve(approval.approvalId, "reject")}
          >
            拒绝
          </button>
          {isHardL2 && (
            <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
              高危操作仅支持单次确认，不可跨次授权
            </span>
          )}
        </div>
      )}
    </div>
  );
}
