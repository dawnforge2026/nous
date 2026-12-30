import { memo, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  FileText,
  Globe,
  Layers,
  OctagonX,
  Sparkles,
  Terminal,
  Wrench,
} from "lucide-react";
import {
  clusterRepeatedToolErrors,
  formatDurationHuman,
  formatToolPayload,
  groupSubagentToolSteps,
  isHighErrorRate,
  type ClusteredToolTraceItem,
  type NativeSubagentLane,
  type ToolExecutionStep,
} from "../../lib/chat-stream.js";
import { cleanToolDisplayPath } from "./helpers.js";
import { SubagentSwimlanes } from "./SubagentSwimlanes.js";
import "../../styles/stage-composer-craft3.css";
export { SubagentSwimlanes } from "./SubagentSwimlanes.js";
export { clusterRepeatedToolErrors, type ClusteredToolTraceItem };
export {
  AcpExtensionChipList,
  ProviderFailoverBanner,
  formatAcpExtensionChipMeta,
  formatFailoverBannerMeta,
  formatFailoverErrorClassLabel,
} from "./FailoverExtensionBadge.js";

/**
 * Formats tool steps into concise, honest human-readable activity phrasing
 * (e.g. `读取 7 个文件 · 编辑 3 处 · 执行 2 条命令 · 10 次扩展调用`).
 * Failed attempts are NEVER counted as successful actions; they are surfaced
 * separately as `N 次失败`.
 */
export function formatHumanToolSummary(tools: readonly ToolExecutionStep[]): string {
  let read = 0;
  let edit = 0;
  let exec = 0;
  let delegate = 0;
  let subagent = 0;
  let browser = 0;
  let computer = 0;
  let knowledge = 0;
  let mcp = 0;
  let other = 0;
  let failed = 0;

  for (const step of tools) {
    if (step.status === "error" || Boolean(step.isError)) {
      failed += 1;
      continue;
    }
    switch (step.category) {
      case "read":
        read += 1;
        break;
      case "edit":
        edit += 1;
        break;
      case "exec":
        exec += 1;
        break;
      case "delegate":
        delegate += 1;
        break;
      case "subagent":
        subagent += 1;
        break;
      case "browser":
        browser += 1;
        break;
      case "computer":
        computer += 1;
        break;
      case "knowledge":
        knowledge += 1;
        break;
      default: {
        const lower = step.name.toLowerCase();
        if (lower.startsWith("mcp") || lower.startsWith("nous_") || lower.includes("__")) {
          mcp += 1;
        } else {
          other += 1;
        }
        break;
      }
    }
  }

  const parts: string[] = [];
  if (read > 0) parts.push(`读取 ${read} 个文件`);
  if (edit > 0) parts.push(`编辑 ${edit} 处`);
  if (exec > 0) parts.push(`执行 ${exec} 条命令`);
  if (subagent > 0) parts.push(`编排 ${subagent} 次子代理`);
  if (delegate > 0) parts.push(`委派 ${delegate} 项任务`);
  if (browser > 0) parts.push(`浏览器 ${browser} 次操作`);
  if (computer > 0) parts.push(`桌面 ${computer} 次操作`);
  if (knowledge > 0) parts.push(`检索 ${knowledge} 次知识`);
  if (mcp > 0) parts.push(`${mcp} 次扩展调用`);
  if (other > 0) parts.push(`${other} 次工具调用`);
  if (failed > 0) parts.push(`${failed} 次失败`);
  return parts.join(" · ");
}

export interface ToolTimelineErrorClassification {
  severity: "none" | "recovered" | "warning" | "fatal";
  errorCount: number;
  recoveredCount: number;
  errorRate: number;
  maxConsecutiveErrors: number;
}

/**
 * Classifies tool timeline errors honestly:
 * - `"none"`: zero errors
 * - `"recovered"`: strictly low-rate transient failures (< 30% error rate AND < 5 consecutive errors)
 *   where subsequent steps succeeded
 * - `"warning"`: high-error-rate (>= 30% OR >= 5 consecutive errors) loops even if a later step
 *   succeeded — NEVER whitewashed as calm `"recovered"`
 * - `"fatal"`: trailing completed step failed (blocking failure)
 */
export function classifyToolTimelineErrors(
  tools: readonly ToolExecutionStep[],
): ToolTimelineErrorClassification {
  let errorCount = 0;
  let lastErrorIdx = -1;
  let lastSuccessIdx = -1;
  let curConsecutive = 0;
  let maxConsecutiveErrors = 0;

  for (let i = 0; i < tools.length; i++) {
    const step = tools[i]!;
    const errored = step.status === "error" || Boolean(step.isError);
    if (errored) {
      errorCount += 1;
      lastErrorIdx = i;
      curConsecutive += 1;
      if (curConsecutive > maxConsecutiveErrors) {
        maxConsecutiveErrors = curConsecutive;
      }
    } else {
      curConsecutive = 0;
      if (step.status === "done") {
        lastSuccessIdx = i;
      }
    }
  }

  const errorRate = tools.length > 0 ? errorCount / tools.length : 0;

  if (errorCount === 0) {
    return {
      severity: "none",
      errorCount: 0,
      recoveredCount: 0,
      errorRate: 0,
      maxConsecutiveErrors: 0,
    };
  }

  const highRate = isHighErrorRate(tools.length, errorCount, maxConsecutiveErrors);

  if (lastSuccessIdx > lastErrorIdx) {
    if (highRate) {
      return {
        severity: "warning",
        errorCount,
        recoveredCount: 0,
        errorRate,
        maxConsecutiveErrors,
      };
    }
    return {
      severity: "recovered",
      errorCount,
      recoveredCount: errorCount,
      errorRate,
      maxConsecutiveErrors,
    };
  }

  return {
    severity: "fatal",
    errorCount,
    recoveredCount: 0,
    errorRate,
    maxConsecutiveErrors,
  };
}

export function ToolCategoryIcon({ category }: { category: ToolExecutionStep["category"] }) {
  switch (category) {
    case "read":
    case "edit":
      return <FileText size={13} style={{ flexShrink: 0 }} />;
    case "exec":
      return <Terminal size={13} style={{ flexShrink: 0 }} />;
    case "subagent":
      return <Layers size={13} style={{ flexShrink: 0 }} />;
    case "delegate":
      return <Sparkles size={13} style={{ flexShrink: 0 }} />;
    case "browser":
      return <Globe size={13} style={{ flexShrink: 0 }} />;
    case "knowledge":
      return <Brain size={13} style={{ flexShrink: 0 }} />;
    default:
      return <Wrench size={13} style={{ flexShrink: 0 }} />;
  }
}

export interface ToolMiniDiffLine {
  kind: "add" | "del" | "hunk" | "ctx";
  text: string;
}

export interface ToolMiniDiffData {
  filePath?: string;
  additions: number;
  deletions: number;
  lines: ToolMiniDiffLine[];
  truncated: boolean;
}

const EDIT_TOOL_NAME_RE =
  /(?:edit|patch|replace|write_file|apply_patch|str_replace|multi_replace|update_file)/i;
const MAX_MINI_DIFF_LINES = 80;

function parseUnifiedDiffText(raw: string): ToolMiniDiffData | null {
  const normalized = raw.replace(/\r\n/g, "\n");
  const rawLines = normalized.split("\n");
  const hasDiffMarkers = rawLines.some(
    (l) =>
      l.startsWith("@@") ||
      l.startsWith("+++ ") ||
      l.startsWith("--- ") ||
      l.startsWith("*** Update File:") ||
      l.startsWith("*** Add File:"),
  );
  if (!hasDiffMarkers) return null;
  let filePath: string | undefined;
  let additions = 0;
  let deletions = 0;
  const lines: ToolMiniDiffLine[] = [];
  let truncated = false;

  for (const line of rawLines) {
    if (line.startsWith("+++ ")) {
      const candidate = line.slice(4).trim().replace(/^b\//, "");
      if (candidate && candidate !== "/dev/null") filePath = candidate;
      continue;
    }
    if (line.startsWith("--- ") || line.startsWith("diff --git ") || line.startsWith("index ")) {
      continue;
    }
    if (line.startsWith("*** Update File: ") || line.startsWith("*** Add File: ")) {
      filePath = line.replace(/^\*\*\* (?:Update|Add) File:\s*/, "").trim();
      continue;
    }
    if (line.startsWith("*** ")) continue;

    let entry: ToolMiniDiffLine | null = null;
    if (line.startsWith("@@")) {
      entry = { kind: "hunk", text: line };
    } else if (line.startsWith("+")) {
      additions += 1;
      entry = { kind: "add", text: line.slice(1) };
    } else if (line.startsWith("-")) {
      deletions += 1;
      entry = { kind: "del", text: line.slice(1) };
    } else if (line.startsWith(" ")) {
      entry = { kind: "ctx", text: line.slice(1) };
    }
    if (!entry) continue;
    if (lines.length < MAX_MINI_DIFF_LINES) {
      lines.push(entry);
    } else {
      truncated = true;
    }
  }

  if (additions === 0 && deletions === 0) return null;
  return { ...(filePath ? { filePath } : {}), additions, deletions, lines, truncated };
}

function buildMiniDiffFromPairs(
  pairs: ReadonlyArray<{ oldText: string; newText: string }>,
  filePath?: string,
): ToolMiniDiffData | null {
  let additions = 0;
  let deletions = 0;
  const lines: ToolMiniDiffLine[] = [];
  let truncated = false;
  const pushLine = (entry: ToolMiniDiffLine) => {
    if (lines.length < MAX_MINI_DIFF_LINES) lines.push(entry);
    else truncated = true;
  };

  pairs.forEach((pair, idx) => {
    if (pairs.length > 1) {
      pushLine({ kind: "hunk", text: `@@ 变更 #${idx + 1} @@` });
    }
    const oldLines = pair.oldText ? pair.oldText.replace(/\r\n/g, "\n").split("\n") : [];
    const newLines = pair.newText ? pair.newText.replace(/\r\n/g, "\n").split("\n") : [];
    for (const l of oldLines) {
      deletions += 1;
      pushLine({ kind: "del", text: l });
    }
    for (const l of newLines) {
      additions += 1;
      pushLine({ kind: "add", text: l });
    }
  });

  if (additions === 0 && deletions === 0) return null;
  return { ...(filePath ? { filePath } : {}), additions, deletions, lines, truncated };
}

/**
 * Extracts a compact inline Mini-Diff from `edit_file` / `apply_patch` / file-edit tool steps
 * (supporting unified diffs, `old_string`/`new_string`, `Target`/`Replacement`, or `edits[]`).
 */
export function extractToolStepMiniDiff(step: ToolExecutionStep): ToolMiniDiffData | null {
  const isEditStep =
    step.category === "edit" || EDIT_TOOL_NAME_RE.test(step.name) || EDIT_TOOL_NAME_RE.test(step.label);
  if (!isEditStep) return null;

  const inputObj =
    step.input && typeof step.input === "object" && !Array.isArray(step.input)
      ? (step.input as Record<string, unknown>)
      : null;

  const rawFilePath =
    (typeof inputObj?.path === "string" && inputObj.path) ||
    (typeof inputObj?.Path === "string" && inputObj.Path) ||
    (typeof inputObj?.file_path === "string" && inputObj.file_path) ||
    (typeof inputObj?.filePath === "string" && inputObj.filePath) ||
    (typeof inputObj?.target_file === "string" && inputObj.target_file) ||
    step.detail ||
    undefined;
  const filePath = rawFilePath ? cleanToolDisplayPath(rawFilePath) : undefined;

  // 1. Unified diff / apply_patch string in input or output
  const diffCandidates: unknown[] = [
    inputObj?.patch,
    inputObj?.diff,
    inputObj?.unifiedDiff,
    typeof step.input === "string" ? step.input : null,
    typeof step.output === "string" ? step.output : null,
  ];
  for (const cand of diffCandidates) {
    if (typeof cand === "string" && cand.trim()) {
      const parsed = parseUnifiedDiffText(cand);
      if (parsed) {
        return { ...parsed, filePath: parsed.filePath ?? filePath };
      }
    }
  }

  if (!inputObj) return null;

  // 2. Single old/new replacement pair
  const oldCand =
    inputObj.old_string ??
    inputObj.oldString ??
    inputObj.old_str ??
    inputObj.oldText ??
    inputObj.Target ??
    inputObj.target ??
    inputObj.before;
  const newCand =
    inputObj.new_string ??
    inputObj.newString ??
    inputObj.new_str ??
    inputObj.newText ??
    inputObj.Replacement ??
    inputObj.replacement ??
    inputObj.after;
  if (typeof oldCand === "string" || typeof newCand === "string") {
    return buildMiniDiffFromPairs(
      [{ oldText: typeof oldCand === "string" ? oldCand : "", newText: typeof newCand === "string" ? newCand : "" }],
      filePath,
    );
  }

  // 3. Batch edits[] array
  const editsArr = inputObj.edits ?? inputObj.Edits ?? inputObj.chunks;
  if (Array.isArray(editsArr) && editsArr.length > 0) {
    const pairs: Array<{ oldText: string; newText: string }> = [];
    for (const item of editsArr) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const o = rec.old_string ?? rec.oldString ?? rec.oldText ?? rec.Target ?? rec.target ?? rec.TargetContent;
      const n =
        rec.new_string ?? rec.newString ?? rec.newText ?? rec.Replacement ?? rec.replacement ?? rec.ReplacementContent;
      if (typeof o === "string" || typeof n === "string") {
        pairs.push({ oldText: typeof o === "string" ? o : "", newText: typeof n === "string" ? n : "" });
      }
    }
    if (pairs.length > 0) {
      return buildMiniDiffFromPairs(pairs, filePath);
    }
  }

  return null;
}

export const ToolTimelineGroup = memo(function ToolTimelineGroup({
  tools,
  explicitLanes,
  suppressInlineSubagents = false,
  sessionId,
  hubUrl,
  theme,
  summaryTestId = "tool-group-toggle",
}: {
  tools: ToolExecutionStep[];
  explicitLanes?: readonly NativeSubagentLane[];
  suppressInlineSubagents?: boolean;
  sessionId?: string;
  hubUrl?: string;
  theme?: "light" | "dark";
  summaryTestId?: string;
}) {
  const [groupOpen, setGroupOpen] = useState(false);
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>({});

  if (tools.length === 0 && (!explicitLanes || explicitLanes.length === 0)) return null;

  const { parentTools, lanes: subagentLanes } = groupSubagentToolSteps(tools, explicitLanes);
  const renderSubagentLanes = suppressInlineSubagents ? [] : subagentLanes;
  if (parentTools.length === 0 && renderSubagentLanes.length === 0) return null;

  const totalMs = parentTools.reduce((acc, t) => acc + (t.durationMs ?? 0), 0);
  const runningStep = parentTools.find((t) => t.status === "running");
  const cancelledCount = parentTools.filter((t) => t.status === "cancelled").length;
  const errorInfo = classifyToolTimelineErrors(parentTools);
  const humanSummary = formatHumanToolSummary(parentTools);

  const parentGroupEl =
    parentTools.length > 0 ? (
      <div
        className="nous-tool-group"
        data-testid="tool-timeline-group"
        data-error-severity={errorInfo.severity}
      >
        <button
          type="button"
          data-testid={summaryTestId}
          data-tool-group-toggle="true"
          onClick={() => setGroupOpen((v) => !v)}
          style={{
            width: "100%",
            minWidth: 0,
            border: "none",
            background: "transparent",
            padding: "7px 11px",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            cursor: "pointer",
            color: "var(--text-secondary)",
            fontSize: 12.5,
            textAlign: "left",
          }}
        >
          <span
            style={{
              display: "flex",
              alignItems: "center",
              gap: 7,
              minWidth: 0,
              flex: 1,
              overflow: "hidden",
            }}
          >
            {runningStep ? (
              <span className="status-dot running" style={{ flexShrink: 0 }} />
            ) : cancelledCount > 0 ? (
              <OctagonX size={13} color="var(--text-muted)" style={{ flexShrink: 0 }} />
            ) : errorInfo.severity === "fatal" ? (
              <AlertTriangle size={13} color="var(--status-danger)" style={{ flexShrink: 0 }} />
            ) : errorInfo.severity === "warning" ? (
              <AlertTriangle size={13} color="var(--status-warn)" style={{ flexShrink: 0 }} />
            ) : (
              <Check
                size={13}
                color={errorInfo.severity === "recovered" ? "var(--status-warn)" : "var(--status-ok)"}
                style={{ flexShrink: 0 }}
              />
            )}
            <span
              style={{
                fontWeight: 500,
                color: cancelledCount > 0 && !runningStep ? "var(--text-muted)" : "var(--text-primary)",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                minWidth: 0,
              }}
              title={humanSummary}
            >
              {runningStep
                ? `执行中 · ${cleanToolDisplayPath(runningStep.label)}`
                : cancelledCount > 0
                  ? `已中止 (${parentTools.length} 步)`
                  : humanSummary || `${parentTools.length} 步工具`}
            </span>
            {!runningStep && totalMs > 0 && (
              <span
                className="mono"
                style={{
                  fontSize: 11,
                  color: "var(--text-faint)",
                  flexShrink: 0,
                  whiteSpace: "nowrap",
                  fontVariantNumeric: "tabular-nums",
                }}
              >
                {formatDurationHuman(totalMs)}
              </span>
            )}
            {errorInfo.severity === "recovered" && (
              <span
                className="nous-tool-recovered-note"
                data-testid="tool-recovered-note"
                title={`执行过程中有 ${errorInfo.recoveredCount} 处中间报错，后续步骤已自动恢复`}
              >
                · {errorInfo.recoveredCount} 处重试已恢复
              </span>
            )}
            {errorInfo.severity === "warning" && (
              <span
                className="ui-badge ui-badge-warn"
                data-testid="tool-warning-badge"
                style={{ flexShrink: 0, whiteSpace: "nowrap" }}
                title={`高错误率告警：${errorInfo.errorCount}/${parentTools.length} 步失败 (${Math.round(errorInfo.errorRate * 100)}%)`}
              >
                ⚠ {errorInfo.errorCount} 次失败 ({Math.round(errorInfo.errorRate * 100)}%)
              </span>
            )}
            {errorInfo.severity === "fatal" && (
              <span
                className="ui-badge ui-badge-danger"
                data-testid="tool-fatal-badge"
                style={{ flexShrink: 0, whiteSpace: "nowrap" }}
              >
                {errorInfo.errorCount} 报错
              </span>
            )}
            {cancelledCount > 0 && !runningStep && (
              <span className="ui-badge" style={{ flexShrink: 0, whiteSpace: "nowrap" }}>
                已中止
              </span>
            )}
          </span>
          {groupOpen ? (
            <ChevronDown size={14} style={{ flexShrink: 0 }} />
          ) : (
            <ChevronRight size={14} style={{ flexShrink: 0 }} />
          )}
        </button>

        {groupOpen && (
          <div
            style={{
              borderTop: "1px solid var(--border-hairline)",
              background: "var(--bg-surface)",
              display: "flex",
              flexDirection: "column",
            }}
          >
            {parentTools.map((step, idx) => {
              const open = Boolean(expandedSteps[step.id]);
              const isCancelled = step.status === "cancelled";
              const isStepError = step.status === "error" || Boolean(step.isError);
              const isRecoveredStepError =
                isStepError &&
                errorInfo.severity === "recovered" &&
                idx < parentTools.length - 1;
              const formattedInput = step.input !== undefined ? formatToolPayload(step.input) : "";
              const formattedOutput = step.output !== undefined ? formatToolPayload(step.output) : "";
              const cleanDetail = step.detail ? cleanToolDisplayPath(step.detail) : "";
              const miniDiff = extractToolStepMiniDiff(step);
              return (
                <div
                  key={step.id}
                  data-testid={`tool-step-${step.callId}`}
                  data-status={isStepError ? "error" : step.status}
                  style={{
                    borderBottom: "1px solid var(--border-hairline)",
                    opacity: isCancelled ? 0.72 : 1,
                    minWidth: 0,
                  }}
                >
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedSteps((prev) => ({ ...prev, [step.id]: !prev[step.id] }))
                    }
                    style={{
                      width: "100%",
                      minWidth: 0,
                      border: "none",
                      background: "transparent",
                      padding: "7px 12px",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      cursor: "pointer",
                      fontSize: 12,
                      color: isCancelled ? "var(--text-muted)" : "var(--text-primary)",
                      textAlign: "left",
                    }}
                  >
                    <span
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 7,
                        minWidth: 0,
                        flex: 1,
                        overflow: "hidden",
                      }}
                    >
                      <ToolCategoryIcon category={step.category} />
                      <span
                        style={{
                          fontWeight: 500,
                          flexShrink: cleanDetail ? 0 : 1,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                          maxWidth: cleanDetail ? "55%" : "100%",
                        }}
                      >
                        {cleanToolDisplayPath(step.label)}
                      </span>
                      {cleanDetail && (
                        <span
                          className="mono"
                          title={step.detail}
                          style={{
                            fontSize: 11,
                            color: "var(--text-muted)",
                            flex: 1,
                            minWidth: 0,
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {cleanDetail}
                        </span>
                      )}
                    </span>
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 6,
                        flexShrink: 0,
                        whiteSpace: "nowrap",
                      }}
                    >
                      {miniDiff && (
                        <span
                          className="nous-mini-diff-stats mono"
                          data-testid="tool-step-diff-stat"
                          style={{ fontSize: 10.5 }}
                        >
                          {miniDiff.additions > 0 && (
                            <span className="nous-mini-diff-add-stat">+{miniDiff.additions}</span>
                          )}
                          {miniDiff.deletions > 0 && (
                            <span className="nous-mini-diff-del-stat">-{miniDiff.deletions}</span>
                          )}
                        </span>
                      )}
                      {step.durationMs !== undefined && step.durationMs > 0 && (
                        <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          {formatDurationHuman(step.durationMs)}
                        </span>
                      )}
                      {step.status === "running" && <span className="status-dot running" />}
                      {isCancelled && <span className="ui-badge">已中止</span>}
                      {isRecoveredStepError ? (
                        <span className="ui-badge ui-badge-warn">已恢复</span>
                      ) : isStepError ? (
                        <span className="ui-badge ui-badge-danger">error</span>
                      ) : null}
                      {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    </span>
                  </button>
                  {open && (
                    <div style={{ padding: "0 12px 10px", display: "flex", flexDirection: "column", gap: 8 }}>
                      {miniDiff && (
                        <div className="nous-mini-diff mono" data-testid="tool-inline-mini-diff">
                          <div className="nous-mini-diff-header">
                            <span
                              style={{
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                                minWidth: 0,
                              }}
                              title={miniDiff.filePath}
                            >
                              {miniDiff.filePath || "变更预览"}
                            </span>
                            <span className="nous-mini-diff-stats">
                              <span className="nous-mini-diff-add-stat">+{miniDiff.additions}</span>
                              <span className="nous-mini-diff-del-stat">-{miniDiff.deletions}</span>
                            </span>
                          </div>
                          <div className="nous-mini-diff-body">
                            {miniDiff.lines.map((dl, lineIdx) => (
                              <div
                                key={lineIdx}
                                className={`nous-mini-diff-line nous-mini-diff-line--${dl.kind}`}
                                data-diff-kind={dl.kind}
                              >
                                <span className="nous-mini-diff-sign" aria-hidden="true">
                                  {dl.kind === "add" ? "+" : dl.kind === "del" ? "-" : dl.kind === "hunk" ? "" : " "}
                                </span>
                                <span style={{ flex: 1, minWidth: 0 }}>{dl.text || " "}</span>
                              </div>
                            ))}
                            {miniDiff.truncated && (
                              <div
                                style={{
                                  padding: "3px 10px",
                                  fontSize: 10.5,
                                  color: "var(--text-faint)",
                                }}
                              >
                                … 仅预览前 {MAX_MINI_DIFF_LINES} 行变更 …
                              </div>
                            )}
                          </div>
                        </div>
                      )}
                      {formattedInput && (
                        <div>
                          <div style={{ fontSize: 11, color: "var(--text-muted)", marginBottom: 3 }}>入参</div>
                          <pre
                            className="mono"
                            style={{
                              margin: 0,
                              padding: 8,
                              borderRadius: 7,
                              background: "var(--bg-code)",
                              fontSize: 11.5,
                              overflowX: "auto",
                              maxHeight: 220,
                              whiteSpace: "pre-wrap",
                              wordBreak: "break-word",
                            }}
                          >
                            {formattedInput.length > 4000
                              ? `${formattedInput.slice(0, 4000)}\n…(已截断)`
                              : formattedInput}
                          </pre>
                        </div>
                      )}
                      {formattedOutput && (
                        <div>
                          <div style={{ fontSize: 11, color: "var(--text-muted)", marginBottom: 3 }}>输出</div>
                          <pre
                            className="mono"
                            style={{
                              margin: 0,
                              padding: 8,
                              borderRadius: 7,
                              background: isRecoveredStepError
                                ? "var(--status-warn-bg)"
                                : isStepError
                                  ? "var(--status-danger-bg)"
                                  : "var(--bg-code)",
                              color: isRecoveredStepError
                                ? "var(--status-warn)"
                                : isStepError
                                  ? "var(--status-danger)"
                                  : "var(--text-primary)",
                              fontSize: 11.5,
                              overflowX: "auto",
                              maxHeight: 260,
                              whiteSpace: "pre-wrap",
                              wordBreak: "break-word",
                            }}
                          >
                            {formattedOutput.length > 4000
                              ? `${formattedOutput.slice(0, 4000)}\n…(已截断)`
                              : formattedOutput}
                          </pre>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    ) : null;

  if (renderSubagentLanes.length === 0) {
    return parentGroupEl;
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {parentGroupEl}
      <SubagentSwimlanes
        lanes={renderSubagentLanes}
        sessionId={sessionId}
        hubUrl={hubUrl}
        theme={theme}
      />
    </div>
  );
});

/**
 * Extracts a clean single-line preview fragment from the latest non-empty line of a
 * streaming thinking buffer so the collapsed ThinkingBlock header stays single-row.
 */
export function extractLatestThinkingFragment(text: string, maxChars = 96): string {
  if (!text) return "";
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const cleaned = lines[i]!
      .replace(/^[\s>#*\-•`]+/, "")
      .replace(/[*_`]+/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned) {
      return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned;
    }
  }
  return "";
}

export function ThinkingBlock({
  text,
  durationMs,
  live = false,
}: {
  text: string;
  durationMs?: number;
  live?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const expandedBodyRef = useRef<HTMLDivElement | null>(null);

  // Preserve manual expand state when `live` transitions from true -> false (never force-collapse).
  // When expanded while live, smoothly follow the latest thinking output inside the scrollable body.
  useEffect(() => {
    if (live && expanded && expandedBodyRef.current) {
      expandedBodyRef.current.scrollTop = expandedBodyRef.current.scrollHeight;
    }
  }, [text, live, expanded]);

  const livePreview = live && !expanded ? extractLatestThinkingFragment(text) : "";
  const completedLabel =
    durationMs && durationMs > 0
      ? `已深度思考 · ${formatDurationHuman(durationMs)}`
      : "已深度思考";

  return (
    <div
      className="nous-thinking-block"
      data-testid="thinking-block"
      data-live={live ? "true" : "false"}
      data-expanded={expanded ? "true" : "false"}
    >
      <button
        type="button"
        data-testid="thinking-toggle"
        className="nous-thinking-header"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <span className="nous-thinking-header-main">
          <Brain
            size={13.5}
            className={live ? "nous-thinking-brain-live" : "nous-thinking-brain-idle"}
            style={{ flexShrink: 0 }}
          />
          <span className="nous-thinking-header-label">
            {live ? "正在深度思考…" : completedLabel}
          </span>
          {livePreview && (
            <span
              className="nous-thinking-inline-preview"
              data-testid="thinking-inline-preview"
              title={livePreview}
            >
              {livePreview}
            </span>
          )}
        </span>
        <span className="nous-thinking-header-chevron">
          <span>{expanded ? "收起" : "展开"}</span>
          {expanded ? (
            <ChevronDown size={13} style={{ flexShrink: 0 }} />
          ) : (
            <ChevronRight size={13} style={{ flexShrink: 0 }} />
          )}
        </span>
      </button>

      {expanded && (
        <div
          ref={expandedBodyRef}
          className="nous-thinking-expanded-body"
          data-testid="thinking-expanded-body"
        >
          {text}
        </div>
      )}
    </div>
  );
}
