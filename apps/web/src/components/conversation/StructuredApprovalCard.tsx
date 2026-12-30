import { useMemo, useState } from "react";
import { BookmarkPlus, Check, ChevronDown, ChevronRight, Copy, ShieldAlert, ShieldCheck } from "lucide-react";
import type { ApprovalDecision } from "../../lib/api.js";
import type { TurnApprovalItem } from "../../lib/chat-stream.js";
import { copyTextToClipboard } from "../../lib/platform.js";
import { highlightApprovalCommandLines } from "./helpers.js";
import "../../styles/stage-composer-craft3.css";

const GENERIC_SHELL_TITLE_PREFIX_RE =
  /^(?:run\s+shell|execute|command|bash|sh|zsh|powershell|pwsh|cmd|shell)\s*[:：-]?\s*$/i;
const LEADING_SHELL_TITLE_PREFIX_RE =
  /^(?:run\s+shell|execute|command|bash|sh|zsh|powershell|pwsh|cmd|shell)\s*[:：]\s*/i;

/**
 * Returns true when `grantScopeHint` adds real scope specificity beyond `matchedRule`
 * (e.g. branch, repo, path, appId, lane). Suppresses redundant badges where
 * `grantScopeHint` merely repeats `matchedRule` or `rule:<matchedRule>`.
 */
export function shouldShowGrantScopeHint(
  matchedRule: string | undefined | null,
  grantScopeHint: string | undefined | null,
): boolean {
  const hint = grantScopeHint?.trim() ?? "";
  if (!hint) return false;
  const rule = matchedRule?.trim() ?? "";
  if (!rule) return true;
  const normHint = hint.toLowerCase();
  const normRule = rule.toLowerCase();
  if (normHint === normRule || normHint === `rule:${normRule}`) {
    return false;
  }
  return true;
}

function defaultApprovalSummary(toolName: string): string {
  return `请求执行敏感操作（${toolName}），请核对下方命令后确认`;
}

function stripOuterMarkdownFence(text: string): string {
  const trimmed = text.trim();
  const m = /^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n```$/.exec(trimmed);
  return m ? m[1]!.trim() : trimmed;
}

/**
 * Unifies `approval.summary` and `approval.commandPreview` / `approval.matchedSnippet` so:
 * - When `commandPreview` was truncated (e.g. `.slice(0, 400)`) while `summary` carries the
 *   full multi-line or long command, the fuller command is promoted into the single collapsible
 *   line-numbered viewer and `summaryText` becomes a clean 1-line description (NEVER splitting
 *   one script in half across plain text + code viewer!).
 * - When `summary` is a clean human-readable description separate from the command, both are
 *   preserved cleanly without duplication.
 */
export function resolveApprovalCardDisplay(approval: Pick<
  TurnApprovalItem,
  "toolName" | "summary" | "commandPreview" | "matchedSnippet"
>): { summaryText: string; commandText: string } {
  const fallbackSummary = defaultApprovalSummary(approval.toolName);
  const rawCmd = (approval.commandPreview ?? approval.matchedSnippet ?? "")
    .replace(/\r\n/g, "\n")
    .trim();
  const rawSummary = (approval.summary ?? "").replace(/\r\n/g, "\n").trim();
  const cleanSummary = stripOuterMarkdownFence(rawSummary);
  const snippet = (approval.matchedSnippet ?? "").replace(/\r\n/g, "\n").trim();

  if (!rawCmd) {
    return { summaryText: cleanSummary, commandText: "" };
  }
  if (!cleanSummary) {
    return { summaryText: "", commandText: rawCmd };
  }

  // 1. Exact equality: show command once inside the code viewer
  if (cleanSummary === rawCmd) {
    return { summaryText: fallbackSummary, commandText: rawCmd };
  }

  // 2. `cleanSummary` contains `rawCmd` verbatim (covers both truncated 400-char commandPreview
  //    prefixes and summaries embedding the full command with a leading prefix/preamble)
  const rawIdx = cleanSummary.indexOf(rawCmd);
  if (rawIdx >= 0) {
    const rawBefore = cleanSummary.slice(0, rawIdx);
    const rawAfter = cleanSummary.slice(rawIdx + rawCmd.length);
    const trimmedAfter = rawAfter.trim();
    const cleanedBefore = rawBefore
      .replace(/[`'"]+$/g, "")
      .replace(/[:：\-\s]+$/g, "")
      .trim();
    const isBeforeGenericOrEmpty =
      !cleanedBefore || GENERIC_SHELL_TITLE_PREFIX_RE.test(cleanedBefore);

    // If `rawCmd` matched mid-script (multiple lines precede it, e.g. `commandPreview` absent
    // and `rawCmd` fell back to a mid-script `matchedSnippet`), keep the ENTIRE script!
    if (cleanedBefore.includes("\n")) {
      const fullScript = cleanSummary.replace(LEADING_SHELL_TITLE_PREFIX_RE, "").trim();
      return {
        summaryText: fallbackSummary,
        commandText: fullScript || rawCmd,
      };
    }

    // If substantial command text continues after `rawCmd` (e.g. 400-char truncated commandPreview),
    // promote the ENTIRE command starting at `rawIdx` into the single code viewer!
    if (trimmedAfter.length > 0) {
      let fullCmd = cleanSummary.slice(rawIdx).trim();
      if (rawBefore.trimEnd().endsWith("`") && fullCmd.endsWith("`")) {
        fullCmd = fullCmd.slice(0, -1).trim();
      }
      const nextSummary =
        !isBeforeGenericOrEmpty && !cleanedBefore.includes("\n")
          ? cleanedBefore
          : fallbackSummary;
      return { summaryText: nextSummary, commandText: fullCmd };
    }

    // Nothing follows `rawCmd`; keep clean non-generic preamble if present
    const nextSummary =
      !isBeforeGenericOrEmpty && !cleanedBefore.includes("\n")
        ? cleanedBefore
        : fallbackSummary;
    return { summaryText: nextSummary, commandText: rawCmd };
  }

  // 3. Partial / multi-line script overlap (e.g., `rawCmd` differs slightly from `cleanSummary`,
  //    or `commandPreview` was absent and `rawCmd` fell back to mid-script `matchedSnippet`)
  const summaryLines = cleanSummary.split("\n");
  const isSummaryMultiline = summaryLines.length > 1;
  const firstCmdLine = rawCmd.split("\n")[0]?.trim() ?? "";
  const firstSnippetLine = snippet.split("\n")[0]?.trim() ?? "";
  const rawCmdPrefix = rawCmd.length >= 48 ? rawCmd.slice(0, 48) : "";

  const firstCmdIdx =
    firstCmdLine.length >= 12 ? cleanSummary.indexOf(firstCmdLine) : -1;
  const prefixIdx = rawCmdPrefix ? cleanSummary.indexOf(rawCmdPrefix) : -1;
  const snippetIdx =
    firstSnippetLine.length >= 8 ? cleanSummary.indexOf(firstSnippetLine) : -1;

  const overlapsScript =
    firstCmdIdx >= 0 ||
    prefixIdx >= 0 ||
    (isSummaryMultiline && snippetIdx >= 0);

  if (overlapsScript) {
    // Check if cleanSummary actually contains a fuller script than rawCmd
    const rawCmdLineCount = rawCmd.split("\n").length;
    const summaryIsFuller =
      cleanSummary.length > rawCmd.length || summaryLines.length > rawCmdLineCount;

    if (summaryIsFuller) {
      // If a single non-code prose header line precedes the start of the script, preserve it
      const anchorIdx = firstCmdIdx >= 0 ? firstCmdIdx : prefixIdx;
      if (anchorIdx > 0) {
        const before = cleanSummary
          .slice(0, anchorIdx)
          .replace(/[`'"]+$/g, "")
          .replace(/[:：\-\s]+$/g, "")
          .trim();
        const candidateCmd = cleanSummary.slice(anchorIdx).trim();
        const isGeneric = !before || GENERIC_SHELL_TITLE_PREFIX_RE.test(before);
        if (!before.includes("\n")) {
          return {
            summaryText: isGeneric ? fallbackSummary : before,
            commandText: candidateCmd,
          };
        }
      }
      // Otherwise the whole cleanSummary (minus any leading `Run shell:` label) IS the full script
      const fullScript = cleanSummary.replace(LEADING_SHELL_TITLE_PREFIX_RE, "").trim();
      return {
        summaryText: fallbackSummary,
        commandText: fullScript || rawCmd,
      };
    }

    // `rawCmd` is already fuller than `cleanSummary`; strip overlapping command fragment from summary
    const cutIdx = firstCmdIdx >= 0 ? firstCmdIdx : prefixIdx >= 0 ? prefixIdx : snippetIdx;
    const before =
      cutIdx > 0
        ? cleanSummary.slice(0, cutIdx).replace(/[:：\-\s]+$/g, "").trim()
        : "";
    const isGeneric = !before || GENERIC_SHELL_TITLE_PREFIX_RE.test(before);
    return {
      summaryText: !isGeneric && !before.includes("\n") ? before : fallbackSummary,
      commandText: rawCmd,
    };
  }

  return { summaryText: cleanSummary, commandText: rawCmd };
}

/**
 * Structured L2 Approval Card (PR-B-3 #5, P2, Wave A1, Wave 3.7):
 * - Risk tier badge (`高危必审` vs `常规审批`), `matchedRule` badge, and non-redundant scoped `grantScopeHint`
 * - Syntax-highlighted monospace command viewer (collapsible > 10 lines) highlighting `matchedSnippet` line with `▶`
 * - Hard L2 (`denyAllowSession`) shows only `仅本次允许` + `拒绝`; Soft L2 adds `本会话允许同类（<rule>）` + `本任务树允许`
 */
export function StructuredApprovalCard({
  approval,
  isCancelled,
  onResolve,
  onQuickCapture,
  onViewActiveGrants,
}: {
  approval: TurnApprovalItem;
  isCancelled: boolean;
  onResolve: (approvalId: string, decision: ApprovalDecision) => void;
  onQuickCapture?: (approval: TurnApprovalItem, opts?: { rejected?: boolean }) => void;
  onViewActiveGrants?: () => void;
}) {
  const isPending = !approval.resolvedDecision && !isCancelled;
  const isHardL2 = Boolean(approval.denyAllowSession === true || approval.riskTier === "hard_l2");
  const showScopeHint = shouldShowGrantScopeHint(approval.matchedRule, approval.grantScopeHint);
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
    const { summaryText: resolvedSummary, commandText } = resolveApprovalCardDisplay(approval);

    const lines = commandText ? commandText.split("\n") : [];
    const highlighted = commandText ? highlightApprovalCommandLines(commandText, approval.toolName) : [];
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
      summaryText: resolvedSummary,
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
    // When collapsed, center an 8-line window around matchedSnippet line so culprit line is immediately visible
    if (firstMatchedIdx >= 0) {
      const tentativeStart = Math.max(0, firstMatchedIdx - 3);
      const end = Math.min(commandLines.length, tentativeStart + 8);
      const start = Math.max(0, end - 8);
      return { start, end };
    }
    return { start: 0, end: Math.min(commandLines.length, 8) };
  }, [cmdExpanded, isLongCommand, commandLines.length, firstMatchedIdx]);

  return (
    <div
      data-testid="approval-card"
      data-approval-id={approval.approvalId}
      data-cancelled={isCancelled ? "true" : "false"}
      data-risk-tier={isHardL2 ? "hard_l2" : "soft_l2"}
      className={`nous-hitl-card ${
        isPending
          ? isHardL2
            ? "nous-hitl-card--danger"
            : "nous-hitl-card--warn"
          : "nous-hitl-card--resolved"
      }`}
      style={{
        opacity: isCancelled ? 0.72 : 1,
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
          {showScopeHint && approval.grantScopeHint && (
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
          data-testid="approval-summary-text"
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
          data-testid="approval-command-viewer"
          data-total-lines={commandLines.length}
          data-expanded={cmdExpanded ? "true" : "false"}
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
              data-testid="approval-command-toggle"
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
            <span>仅本次允许</span>
            <kbd className="nous-hitl-kbd">Y</kbd>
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
                <kbd className="nous-hitl-kbd">A</kbd>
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
            <span>拒绝</span>
            <kbd className="nous-hitl-kbd">N</kbd>
          </button>
          {onQuickCapture && (
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-sm"
              data-testid="approval-quick-capture-btn"
              title="将此审批规则沉淀为现态记忆卡片或运行时硬红线草案"
              onClick={() => onQuickCapture(approval, { rejected: false })}
            >
              <BookmarkPlus size={12} />
              <span>沉淀规则 / 记忆</span>
            </button>
          )}
          {onViewActiveGrants && (
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-sm"
              data-testid="approval-view-grants-btn"
              title="在右侧检查器查看并管理当前生效的 L2 授权"
              onClick={onViewActiveGrants}
            >
              <ShieldCheck size={12} />
              <span>查看生效授权</span>
            </button>
          )}
          {isHardL2 && (
            <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
              高危操作仅支持单次确认，不可跨次授权
            </span>
          )}
        </div>
      )}
      {!isPending && !isCancelled && approval.resolvedDecision === "reject" && onQuickCapture && (
        <div
          data-testid="approval-post-reject-capture-bar"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexWrap: "wrap",
            paddingTop: 2,
          }}
        >
          <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
            已拒绝该操作，可一键沉淀为避坑记忆或运行时硬红线
          </span>
          <button
            type="button"
            className="ui-btn ui-btn-sm"
            data-testid="approval-post-reject-capture-btn"
            onClick={() => onQuickCapture(approval, { rejected: true })}
          >
            <BookmarkPlus size={12} />
            <span>沉淀规则 / 记忆</span>
          </button>
        </div>
      )}
    </div>
  );
}
